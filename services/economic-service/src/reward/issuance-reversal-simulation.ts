import { isoDateTime, organizationIdSchema, userIdSchema } from '@rasta/contracts';
import { assertRolesAdmitted, tryGetContext } from '@rasta/nest-common';
import { z } from 'zod';
import { moduleSelected } from '../config/province-profile';
import { createRewardRuleSchema } from './dto';
import type { previewIssuancePoints } from './issuance-preview';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';

type Owner = Pick<Parameters<typeof previewIssuancePoints>[1], 'profile' | 'readIssuance'>;
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
// Refuse sub-millisecond evidence that Date.parse would silently truncate.
const instant = z
  .string()
  .check(isoDateTime())
  .regex(/^[^.]+(?:\.\d{1,3})?Z$/);
export const issuanceReversalScope = z.strictObject({
  organizationId: organizationIdSchema,
  issuanceId: identifier,
  beneficiaryUserId: userIdSchema,
});
const command = issuanceReversalScope.extend({ action: z.enum(['REVOKE', 'REPLAY_AWARD']) });
const identity = issuanceReversalScope.extend({
  kind: z.enum(['NEW_SALE', 'RENEWAL']),
  issuedAt: instant,
});
const award = identity.extend({
  source: z.literal('FIXTURE'),
  ruleId: identifier,
  frozenPoints: createRewardRuleSchema.shape.points,
});
const confirmed = identity.extend({ verified: z.literal(true), simulated: z.literal(false) });
const evidence = z.discriminatedUnion('status', [
  confirmed.extend({ status: z.literal('REVOKED'), revokedAt: instant }),
  confirmed.extend({ status: z.literal('ISSUED'), revokedAt: z.null() }),
]);

type Scope = z.infer<typeof issuanceReversalScope>;
type Offset = { issuanceId: string; ruleId: string; revokedAt: string; points: number };
type Entry = { original: z.infer<typeof award>; offset?: Offset };
type Result =
  | { status: 'REFUSED'; reason: 'SOURCE_UNCONFIRMED' | 'UPSTREAM_UNAVAILABLE' }
  | { status: 'SIMULATED' | 'REPLAY'; addedPoints: number };
const refused = Object.freeze({ status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' } as const);
const replay = Object.freeze({ status: 'REPLAY', addedPoints: 0 } as const);

function enabled(owner: Owner): boolean {
  return moduleSelected(owner.profile, 'insurance') && moduleSelected(owner.profile, 'rewards');
}

export const issuanceReaderRoles = [
  'SYSTEM_ADMIN',
  'UNION_ADMIN',
  'ORGANIZATION_ADMIN',
  'FLEET_MANAGER',
  'OPERATOR',
  'DRIVER',
] as const;

/** Only the points projection is readable by a beneficiary. Never assume a service identity. */
export function canReadIssuanceHistory(owner: Owner, scope: Omit<Scope, 'issuanceId'>): boolean {
  if (!enabled(owner)) return false;
  if (canAccessPurchaseReservation(scope.organizationId)) return true;
  const caller = tryGetContext();
  if (
    caller?.authType !== 'USER' ||
    caller.platformUserId !== true ||
    caller.organizationId !== scope.organizationId ||
    caller.userId !== scope.beneficiaryUserId
  )
    return false;
  assertRolesAdmitted(caller.roles, { required: issuanceReaderRoles });
  return true;
}

/** Use the same owner identity and time checks before and after the first award. */
export function parseIssuanceEvidence(
  input: unknown,
  scope: Scope,
  cutoff: number,
): z.infer<typeof evidence> | undefined {
  const record = evidence.safeParse(input).data;
  if (
    !record ||
    record.organizationId !== scope.organizationId ||
    record.issuanceId !== scope.issuanceId ||
    record.beneficiaryUserId !== scope.beneficiaryUserId
  )
    return;
  const issuedAt = Date.parse(record.issuedAt);
  if (!(issuedAt <= cutoff)) return;
  if (record.status === 'REVOKED') {
    const revokedAt = Date.parse(record.revokedAt);
    if (!(issuedAt <= revokedAt && revokedAt <= cutoff)) return;
  }
  return record;
}

/** One tenant's frozen posting fixtures. No cap release, credit or ledger writes.
 * The injected owner double models the authenticated lookup in ADR-061. */
export class IssuanceReversalSimulation {
  private constructor(
    private readonly owner: Owner,
    private readonly entries: ReadonlyMap<string, Entry>,
  ) {}

  static seed(owner: Owner, fixtures: unknown): IssuanceReversalSimulation | null {
    const rows = award.array().nonempty().safeParse(fixtures).data;
    if (!rows || !enabled(owner)) return null;
    const entries = new Map<string, Entry>();
    for (const original of rows) {
      if (
        !canAccessPurchaseReservation(original.organizationId) ||
        entries.has(original.issuanceId)
      )
        return null;
      entries.set(original.issuanceId, { original });
    }
    return new IssuanceReversalSimulation(owner, entries);
  }

  private lookup(scope: Scope): Entry | undefined {
    if (!canAccessPurchaseReservation(scope.organizationId) || !enabled(this.owner)) return;
    return this.match(scope);
  }

  private match({ organizationId, issuanceId, beneficiaryUserId }: Scope): Entry | undefined {
    const entry = this.entries.get(issuanceId);
    if (
      entry?.original.organizationId === organizationId &&
      entry.original.beneficiaryUserId === beneficiaryUserId
    )
      return entry;
  }

  compensationPoints(input: unknown): number | null {
    const scope = issuanceReversalScope.safeParse(input).data;
    if (!scope || !canReadIssuanceHistory(this.owner, scope)) return null;
    const entry = this.match(scope);
    return entry ? (entry.offset?.points ?? 0) : null;
  }

  balance(input: unknown): { netPoints: number; offsets: Offset[] } | null {
    const request = issuanceReversalScope.safeParse(input).data;
    const entry = request && this.lookup(request);
    if (!entry) return null;
    return {
      netPoints: entry.original.frozenPoints + (entry.offset?.points ?? 0),
      offsets: entry.offset ? [{ ...entry.offset }] : [],
    };
  }

  async simulate(input: unknown, asOf: Date): Promise<Result> {
    const request = command.safeParse(input).data;
    if (!request) return refused;
    const entry = this.lookup(request);
    if (!entry) return refused;
    const { organizationId, issuanceId, kind, issuedAt, ruleId, frozenPoints } = entry.original;
    const cutoff = asOf.getTime();
    const issuedAtMs = Date.parse(issuedAt);
    if (!(issuedAtMs <= cutoff)) return refused;
    let record: z.infer<typeof evidence> | undefined;
    try {
      record = parseIssuanceEvidence(
        await this.owner.readIssuance(organizationId, issuanceId),
        request,
        cutoff,
      );
    } catch {
      return { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };
    }
    if (!record || record.kind !== kind || Date.parse(record.issuedAt) !== issuedAtMs)
      return refused;

    // Recheck access and terminal state after the owner read, with no await through the offset.
    // A delayed ISSUED response cannot reopen the original award.
    if (this.lookup(request) !== entry) return refused;
    if (request.action === 'REPLAY_AWARD')
      return record.status === 'ISSUED' && !entry.offset ? replay : refused;
    if (record.status !== 'REVOKED') return refused;
    const { revokedAt } = record;
    const revokedAtMs = Date.parse(revokedAt);
    if (entry.offset) return Date.parse(entry.offset.revokedAt) === revokedAtMs ? replay : refused;
    entry.offset = { issuanceId, ruleId, revokedAt, points: -frozenPoints };
    return { status: 'SIMULATED', addedPoints: -frozenPoints };
  }
}
