import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  insuranceIssuanceScopeSchema,
  insuranceIssuanceEvidenceSchema as evidence,
  insuranceIssuedEvidenceSchema,
} from '@rasta/contracts';
import { assertRolesAdmitted, tryGetContext } from '@rasta/nest-common';
import { z } from 'zod';
import { moduleSelected } from '../config/province-profile';
import { createRewardRuleSchema } from './dto';
import type { previewIssuancePoints } from './issuance-preview';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';

type Owner = Pick<Parameters<typeof previewIssuancePoints>[1], 'profile' | 'readIssuance'>;
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const instant = insuranceIssuedEvidenceSchema.shape.issuedAt;
export const issuanceReversalScope = insuranceIssuanceScopeSchema;
export const issuanceHistoryDefaultLimit = 25;
export const issuanceHistoryMaxLimit = 100;
const pageSize = z.number().int().min(1).max(issuanceHistoryMaxLimit);
export const issuanceHistoryRequest = z.strictObject({
  limit: pageSize.optional(),
  cursor: issuanceReversalScope.shape.issuanceId.optional(),
});
const reconciliationPage = issuanceReversalScope.omit({ issuanceId: true }).extend({
  ...issuanceHistoryRequest.shape,
  limit: pageSize.prefault(issuanceHistoryDefaultLimit),
});
const tenantReconciliationPage = reconciliationPage.omit({ beneficiaryUserId: true });
const command = issuanceReversalScope.extend({ action: z.enum(['REVOKE', 'REPLAY_AWARD']) });
const delivery = issuanceReversalScope.omit({ beneficiaryUserId: true });
const identity = insuranceIssuedEvidenceSchema.pick({
  organizationId: true,
  issuanceId: true,
  beneficiaryUserId: true,
  kind: true,
  issuedAt: true,
});
const award = identity.extend({
  source: z.literal('FIXTURE'),
  ruleId: identifier,
  frozenPoints: createRewardRuleSchema.shape.points,
});
const checkpoint = z.strictObject({
  original: award,
  offsets: z
    .array(
      issuanceReversalScope.extend({
        ruleId: identifier,
        revokedAt: instant,
        points: z.number().int().negative(),
      }),
    )
    .max(1),
});
type Scope = z.infer<typeof issuanceReversalScope>;
export type ConfirmedRevocation = Readonly<
  Extract<z.infer<typeof evidence>, { status: 'REVOKED' }>
>;
type Offset = { issuanceId: string; ruleId: string; revokedAt: string; points: number };
type Entry = { original: z.infer<typeof award>; tenantPosition: number; offset?: Offset };
type Result =
  | { status: 'REFUSED'; reason: 'SOURCE_UNCONFIRMED' | 'UPSTREAM_UNAVAILABLE' }
  | { status: 'SIMULATED' | 'REPLAY'; addedPoints: number };
type RevocationResult = Result | { status: 'RETAINED'; addedPoints: 0 };
export type ResolveRevocation = (
  record: ConfirmedRevocation,
) => IssuanceReversalSimulation | 'RETAINED' | 'REPLAY' | null;
type ReconciliationResult = Result | { status: 'ACTIVE'; addedPoints: 0 };
type ReconciliationItem = { issuanceId: string } & ReconciliationResult;
export interface IssuanceReconciliationPage {
  readonly items: readonly ReconciliationItem[];
  readonly nextCursor?: string;
  readonly retryPage?: Pick<z.infer<typeof reconciliationPage>, 'cursor' | 'limit'>;
}

interface IndexedIssuance<T> {
  readonly beneficiaryUserId: string;
  readonly tenantPosition: number;
  readonly beneficiaryPosition?: number;
  readonly reversal: T;
}

export type IndexedFixtureGrant = IndexedIssuance<{
  readonly fixtureOwner: Owner;
  reconcile(scope: Scope, asOf: Date): Promise<ReconciliationResult>;
}>;

interface PostedIndex {
  readonly ids: readonly string[];
  get(
    issuanceId: string,
  ): IndexedIssuance<IssuanceReversalSimulation> | IndexedFixtureGrant | undefined;
}

const refused = Object.freeze({ status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' } as const);
const replay = Object.freeze({ status: 'REPLAY', addedPoints: 0 } as const);
const compensationReferenceVersion = 'issuance-compensation-v1';

/** A signal cannot choose the tenant for a SYSTEM delivery or its retry. */
export function issuanceDeliveryRefusal(organizationId: string): typeof refused | null {
  return canAccessPurchaseReservation(organizationId) ? null : refused;
}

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
  const record = parseOwnerRecord(input, scope, cutoff);
  return record?.beneficiaryUserId === scope.beneficiaryUserId ? record : undefined;
}

function parseOwnerRecord(
  input: unknown,
  scope: z.infer<typeof delivery>,
  cutoff: number,
): z.infer<typeof evidence> | undefined {
  const record = evidence.safeParse(input).data;
  if (
    !record ||
    record.organizationId !== scope.organizationId ||
    record.issuanceId !== scope.issuanceId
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
    private readonly organizationId: string,
    private readonly entries: ReadonlyMap<string, Entry>,
    private readonly issuanceIds: readonly string[],
  ) {}

  static seed(owner: Owner, fixtures: unknown): IssuanceReversalSimulation | null {
    const rows = award.array().nonempty().safeParse(fixtures).data;
    if (!rows || !enabled(owner)) return null;
    const { organizationId } = rows[0];
    if (!canAccessPurchaseReservation(organizationId)) return null;
    const entries = new Map<string, Entry>();
    const issuanceIds: string[] = [];
    for (const original of rows) {
      if (original.organizationId !== organizationId || entries.has(original.issuanceId))
        return null;
      entries.set(original.issuanceId, { original, tenantPosition: issuanceIds.length });
      issuanceIds.push(original.issuanceId);
    }
    return new IssuanceReversalSimulation(owner, organizationId, entries, issuanceIds);
  }

  /** Detached points-only fixture for trusted storage. Never accept event data as a checkpoint. */
  checkpoint(input: unknown): z.infer<typeof checkpoint> | null {
    const scope = issuanceReversalScope.safeParse(input).data;
    if (!scope) return null;
    const entry = this.lookup(scope);
    if (!entry) return null;
    return {
      original: { ...entry.original },
      offsets: entry.offset ? [{ ...scope, ...entry.offset }] : [],
    };
  }

  /** Reopen one grant for reconciliation without reissuing it or recomputing its cap. */
  static restore(
    owner: Owner,
    input: unknown,
    snapshot: unknown,
    asOf: Date,
    retained?: ConfirmedRevocation,
  ): IssuanceReversalSimulation | null {
    const scope = issuanceReversalScope.safeParse(input).data;
    if (!scope || !canAccessPurchaseReservation(scope.organizationId)) return null;
    const saved = checkpoint.safeParse(snapshot).data;
    const cutoff = asOf instanceof Date ? asOf.getTime() : NaN;
    if (!saved || !(Date.parse(saved.original.issuedAt) <= cutoff)) return null;
    const simulation = this.seed(owner, [saved.original]);
    if (!simulation) return null;
    const entry = simulation.lookup(scope);
    if (!entry) return null;
    const [offset] = saved.offsets;
    if (offset) {
      const { organizationId, beneficiaryUserId, ...linked } = offset;
      const revokedAt = Date.parse(linked.revokedAt);
      if (
        organizationId !== scope.organizationId ||
        beneficiaryUserId !== scope.beneficiaryUserId ||
        linked.issuanceId !== scope.issuanceId ||
        linked.ruleId !== entry.original.ruleId ||
        linked.points !== -entry.original.frozenPoints ||
        !(Date.parse(entry.original.issuedAt) <= revokedAt && revokedAt <= cutoff)
      )
        return null;
      entry.offset = linked;
    }
    // A concurrent delivery may have posted the grant after another worker
    // verified and retained its revocation. Use only the winning frozen award.
    if (retained) {
      const record = parseIssuanceEvidence(retained, scope, cutoff);
      if (record?.status !== 'REVOKED' || simulation.#revoke(record).status === 'REFUSED')
        return null;
    }
    return simulation;
  }

  private lookup(scope: Scope): Entry | undefined {
    if (!canAccessPurchaseReservation(scope.organizationId) || !enabled(this.owner)) return;
    return this.match(scope);
  }

  private match({ organizationId, issuanceId, beneficiaryUserId }: Scope): Entry | undefined {
    if (organizationId !== this.organizationId) return;
    const entry = this.entries.get(issuanceId);
    if (
      entry?.original.organizationId === organizationId &&
      entry.original.beneficiaryUserId === beneficiaryUserId
    )
      return entry;
  }

  compensationPoints(input: unknown, expectedFrozenPoints?: number): number | null {
    const scope = issuanceReversalScope.safeParse(input).data;
    if (!scope || !canReadIssuanceHistory(this.owner, scope)) return null;
    const entry = this.match(scope);
    if (
      !entry ||
      (expectedFrozenPoints !== undefined && entry.original.frozenPoints !== expectedFrozenPoints)
    )
      return null;
    return entry.offset?.points ?? 0;
  }

  /** Link the frozen grant to its confirmed offset without returning the owner record. */
  compensationReference(input: unknown): string | null {
    const expected = award.safeParse(input).data;
    if (!expected || !canReadIssuanceHistory(this.owner, expected)) return null;
    const entry = this.match(expected);
    if (!entry?.offset || !isDeepStrictEqual(entry.original, expected)) return null;
    const { organizationId, beneficiaryUserId, issuanceId, ruleId, kind, issuedAt, frozenPoints } =
      entry.original;
    const { offset } = entry;
    const revokedAtMs = Date.parse(offset.revokedAt);
    if (
      offset.issuanceId !== issuanceId ||
      offset.ruleId !== ruleId ||
      offset.points !== -frozenPoints ||
      !(Date.parse(issuedAt) <= revokedAtMs)
    )
      return null;

    return createHash('sha256')
      .update(
        JSON.stringify([
          compensationReferenceVersion,
          organizationId,
          beneficiaryUserId,
          issuanceId,
          ruleId,
          kind,
          Date.parse(issuedAt),
          frozenPoints,
          revokedAtMs,
        ]),
      )
      .digest('hex');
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

  static async deliverRevocation(
    owner: Owner,
    input: unknown,
    asOf: Date,
    resolve: ResolveRevocation,
  ): Promise<RevocationResult> {
    const result = await this.resolveDelivery(owner, input, asOf, resolve);
    return result.status === 'ISSUED' ? refused : result;
  }

  /** One authenticated read for either delivery. Only this class can apply a
   * revocation, and only to a reversal seeded with the same owner. */
  static async resolveDelivery(
    owner: Owner,
    input: unknown,
    asOf: Date,
    resolve: ResolveRevocation,
  ): Promise<RevocationResult | Extract<z.infer<typeof evidence>, { status: 'ISSUED' }>> {
    const scope = delivery.safeParse(input).data;
    const cutoff = asOf instanceof Date ? asOf.getTime() : NaN;
    if (!scope || !Number.isFinite(cutoff)) return refused;
    const { organizationId, issuanceId } = scope;
    if (issuanceDeliveryRefusal(organizationId) || !enabled(owner)) return refused;
    let record: z.infer<typeof evidence> | undefined;
    try {
      record = parseOwnerRecord(
        await owner.readIssuance(organizationId, issuanceId),
        scope,
        cutoff,
      );
    } catch {
      return { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };
    }
    if (!record || issuanceDeliveryRefusal(organizationId) || !enabled(owner)) return refused;
    if (record.status === 'ISSUED') return record;

    const target = resolve(Object.freeze(record));
    if (target === 'RETAINED') return { status: 'RETAINED', addedPoints: 0 };
    if (target === 'REPLAY') return replay;
    return target?.owner === owner ? target.#revoke(record) : refused;
  }

  async simulate(input: unknown, asOf: Date): Promise<Result> {
    const request = command.safeParse(input).data;
    if (!request) return refused;
    const result = await this.#resolve(request, asOf, request.action);
    if (result.status !== 'ACTIVE') return result;
    return request.action === 'REPLAY_AWARD' ? replay : refused;
  }

  async reconcile(input: unknown, asOf: Date): Promise<ReconciliationResult> {
    const scope = issuanceReversalScope.safeParse(input).data;
    return scope ? this.#resolve(scope, asOf, 'RECONCILE') : refused;
  }

  /** Recheck posted awards even when no delivery survived. Only frozen entries
   * determine which issuance and beneficiary to ask the owner about. */
  reconcileTenant(input: unknown, asOf: Date): Promise<IssuanceReconciliationPage | null> {
    return IssuanceReversalSimulation.reconcilePostedPage(
      this.owner,
      'TENANT',
      input,
      asOf,
      ({ organizationId }) => {
        if (organizationId !== this.organizationId) return null;
        return {
          ids: this.issuanceIds,
          get: (id) => {
            const entry = this.entries.get(id);
            return (
              entry && {
                beneficiaryUserId: entry.original.beneficiaryUserId,
                tenantPosition: entry.tenantPosition,
                reversal: this,
              }
            );
          },
        };
      },
    );
  }

  /** Reopened posting stores, standalone fixtures and persisted grants share this scan.
   * A missing beneficiary on a personal request must never widen its scope. */
  static async reconcilePostedPage(
    owner: Owner,
    selection: 'TENANT' | 'BENEFICIARY',
    input: unknown,
    asOf: Date,
    indexFor: (
      scope: Pick<Scope, 'organizationId'> | Omit<Scope, 'issuanceId'>,
    ) => PostedIndex | null,
  ): Promise<IssuanceReconciliationPage | null> {
    const schema = selection === 'TENANT' ? tenantReconciliationPage : reconciliationPage;
    const page = schema.safeParse(input).data;
    if (
      !page ||
      issuanceDeliveryRefusal(page.organizationId) ||
      !enabled(owner) ||
      !(asOf instanceof Date)
    )
      return null;
    const cutoff = new Date(asOf.getTime());
    if (!Number.isFinite(cutoff.getTime())) return null;
    const index = indexFor(page);
    if (!index) return null;
    const { organizationId, cursor, limit } = page;
    const beneficiary = 'beneficiaryUserId' in page ? page : undefined;
    let start = 0;
    if (cursor !== undefined) {
      const previous = index.get(cursor);
      if (
        !previous ||
        (beneficiary && previous.beneficiaryUserId !== beneficiary.beneficiaryUserId)
      )
        return null;
      const position = beneficiary ? previous.beneficiaryPosition : previous.tenantPosition;
      if (position === undefined || index.ids[position] !== cursor) return null;
      start = position + 1;
    }

    // Snapshot the bounded range before the first await. Concurrent postings
    // cannot extend this pass, and concurrent retries share each stored reversal.
    const batch = index.ids.slice(start, start + limit);
    const hasMore = start + batch.length < index.ids.length;
    const items: ReconciliationItem[] = [];
    for (const issuanceId of batch) {
      const award = index.get(issuanceId);
      if (!award || (beneficiary && award.beneficiaryUserId !== beneficiary.beneficiaryUserId))
        return null;
      const { reversal } = award;
      const source =
        reversal instanceof IssuanceReversalSimulation ? reversal.owner : reversal.fixtureOwner;
      if (source !== owner) return null;
      const scope = { organizationId, beneficiaryUserId: award.beneficiaryUserId, issuanceId };
      const result = await reversal.reconcile(scope, cutoff);
      if (issuanceDeliveryRefusal(organizationId) || !enabled(owner)) return null;
      items.push({ issuanceId, ...result });
    }
    const last = batch.at(-1);
    const result = hasMore && last ? { items, nextCursor: last } : { items };
    if (items.some((item) => item.status === 'REFUSED' && item.reason === 'UPSTREAM_UNAVAILABLE')) {
      // Pin the original range even if new awards extend a short final page.
      const retryPage =
        cursor === undefined ? { limit: batch.length } : { cursor, limit: batch.length };
      return { ...result, retryPage };
    }
    return result;
  }

  async #resolve(
    request: Scope,
    asOf: Date,
    action: z.infer<typeof command>['action'] | 'RECONCILE',
  ): Promise<ReconciliationResult> {
    const entry = this.lookup(request);
    if (!entry || !(asOf instanceof Date)) return refused;
    const { organizationId, issuanceId, issuedAt } = entry.original;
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
    if (!record) return refused;
    if (record.status === 'REVOKED')
      return action === 'REPLAY_AWARD' ? refused : this.#revoke(record);
    const current = this.#confirmedEntry(record);
    return current && !current.offset ? { status: 'ACTIVE', addedPoints: 0 } : refused;
  }

  #confirmedEntry(record: z.infer<typeof evidence>): Entry | undefined {
    // Recheck access and terminal state after the owner read, with no await through the offset.
    const entry = this.lookup(record);
    if (
      !entry ||
      entry.original.kind !== record.kind ||
      Date.parse(entry.original.issuedAt) !== Date.parse(record.issuedAt)
    )
      return;
    return entry;
  }

  #revoke(record: ConfirmedRevocation): Result {
    const entry = this.#confirmedEntry(record);
    if (!entry) return refused;
    const { issuanceId, ruleId, frozenPoints } = entry.original;
    const { revokedAt } = record;
    const revokedAtMs = Date.parse(revokedAt);
    if (entry.offset) return Date.parse(entry.offset.revokedAt) === revokedAtMs ? replay : refused;
    entry.offset = { issuanceId, ruleId, revokedAt, points: -frozenPoints };
    return { status: 'SIMULATED', addedPoints: -frozenPoints };
  }
}
