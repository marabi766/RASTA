import { z } from 'zod';
import { moduleSelected } from '../config/province-profile';
import type { PostedIssuanceConfirmation, RewardFixtureJournal } from './fixture-journal';
import type { IssuanceDelivery } from './issuance-dispatcher';
import {
  frozenIssuanceGrantSchema,
  IssuancePostingFixtureStore,
} from './issuance-posting-simulation';
import {
  issuanceDeliveryRefusal,
  issuanceReversalScope,
  type IssuanceReversalSimulation,
} from './issuance-reversal-simulation';

const reference = issuanceReversalScope.extend({
  grantId: issuanceReversalScope.shape.issuanceId,
  ruleId: frozenIssuanceGrantSchema.shape.ruleId,
});
const storedGrant = reference.extend({
  triggerEvent: z.string(),
  periodKey: z.string(),
  occurredAt: z.date(),
  grantedAt: z.date(),
  frozenPoints: frozenIssuanceGrantSchema.shape.points,
  monetised: z.literal(false),
  creditAmountMinor: z.literal(0n),
  journalId: z.null(),
  terms: frozenIssuanceGrantSchema,
});

type Scope = z.infer<typeof issuanceReversalScope>;
type Checkpoint = NonNullable<ReturnType<IssuancePostingFixtureStore['checkpoint']>>;
type Offset = Checkpoint['awards'][number]['evidence']['offsets'][number];
type Append = (offset: Readonly<Offset>) => Promise<void>;
type Result = Awaited<ReturnType<IssuanceReversalSimulation['reconcile']>>;

function postedRequest(input: unknown, asOf: Date): { scope: Scope; cutoff: Date } | null {
  const scope = issuanceReversalScope.safeParse(input).data;
  const cutoff = z.date().safeParse(asOf).data;
  if (
    process.env.NODE_ENV !== 'test' ||
    !scope ||
    !cutoff ||
    issuanceDeliveryRefusal(scope.organizationId)
  )
    return null;
  return { scope, cutoff };
}

/** Confirm a lost ISSUED acknowledgment against reopened history. No rule
 * resolver is available here, even if the original delivery never committed. */
export async function recoverPostedIssuanceAward(
  journal: RewardFixtureJournal,
  owner: IssuancePostingFixtureStore['owner'],
  input: unknown,
  asOf: Date,
): Promise<PostedIssuanceConfirmation | null> {
  const request = postedRequest(input, asOf);
  return request ? journal.confirmPostedIssuance(request.scope, request.cutoff, owner) : null;
}

/** Confirm a durable offset against the owner before retrying a missed write.
 * Unreadable history or unconfirmed evidence must never trigger dispatch. */
export async function recoverPostedIssuanceRevocation(
  journal: RewardFixtureJournal,
  owner: IssuancePostingFixtureStore['owner'],
  input: unknown,
  asOf: Date,
): Promise<IssuanceDelivery | null> {
  const request = postedRequest(input, asOf);
  if (!request) return null;
  const { scope, cutoff } = request;
  const confirmation = await journal.confirmPostedIssuanceRevocation(scope, cutoff, owner);
  if (confirmation?.status !== 'UNCOMPENSATED') return confirmation;
  const { organizationId, issuanceId } = scope;
  return journal.dispatchIssuance({ organizationId, issuanceId, status: 'REVOKED' }, cutoff, {
    owner,
    postedBeneficiaryUserId: scope.beneficiaryUserId,
  });
}

/** Lock the tenant's grant before reading its offsets. Keep that lock through
 * the visit and commit any append in the same transaction before returning. */
export interface IssuanceFixtureStorage {
  withLockedGrant<T>(
    key: Readonly<z.infer<typeof reference>>,
    visit: (row: unknown, offsets: readonly unknown[], append: Append) => Promise<T>,
  ): Promise<T | null>;
}

/** Reopen a single committed points-only grant. Never supply a rule resolver
 * or accept a caller's checkpoint as authority to grant or reverse points. */
export class IssuanceFixtureRecovery {
  constructor(
    private readonly owner: IssuancePostingFixtureStore['owner'],
    private readonly storage: IssuanceFixtureStorage,
  ) {}

  async reconcile(input: unknown, asOf: Date): Promise<Result> {
    const result = await this.withGrant(input, asOf, async (store, scope, cutoff, append) => {
      const reversal = store.reversal(scope);
      if (!reversal) return null;
      const outcome = await reversal.reconcile(scope, cutoff);
      if (outcome.status === 'SIMULATED') {
        const offset = reversal.checkpoint(scope)?.offsets[0];
        if (!offset) return null;
        await append(offset);
      }
      return outcome;
    });
    return result ?? { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
  }

  checkpoint(input: unknown, asOf: Date): Promise<Checkpoint | null> {
    return this.withGrant(input, asOf, (store, { organizationId }) =>
      store.checkpoint({ organizationId }),
    );
  }

  private async withGrant<T>(
    input: unknown,
    asOf: Date,
    run: (
      store: IssuancePostingFixtureStore,
      scope: Scope,
      cutoff: Date,
      append: Append,
    ) => T | null | Promise<T | null>,
  ): Promise<T | null> {
    const key = reference.safeParse(input).data;
    const time = asOf instanceof Date ? asOf.getTime() : NaN;
    if (
      process.env.NODE_ENV !== 'test' ||
      !key ||
      !Number.isFinite(time) ||
      issuanceDeliveryRefusal(key.organizationId) ||
      !moduleSelected(this.owner.profile, 'insurance') ||
      !moduleSelected(this.owner.profile, 'rewards')
    )
      return null;
    const { grantId, ruleId, ...scope } = key;
    const cutoff = new Date(time);
    return this.storage.withLockedGrant(Object.freeze(key), async (row, offsets, append) => {
      const saved = storedGrant.safeParse(row).data;
      if (
        !saved ||
        saved.grantId !== grantId ||
        saved.ruleId !== ruleId ||
        saved.organizationId !== scope.organizationId ||
        saved.beneficiaryUserId !== scope.beneficiaryUserId ||
        saved.issuanceId !== scope.issuanceId ||
        saved.triggerEvent !== `FIXTURE_ISSUANCE_${saved.terms.kind}` ||
        saved.periodKey !== saved.terms.periodKey ||
        saved.occurredAt.getTime() !== Date.parse(saved.terms.issuedAt) ||
        saved.occurredAt > saved.grantedAt ||
        saved.grantedAt > cutoff
      )
        return null;
      const { terms: grant, frozenPoints } = saved;
      const original = {
        ...scope,
        ruleId,
        frozenPoints,
        source: 'FIXTURE',
        kind: grant.kind,
        issuedAt: grant.issuedAt,
      };
      // Restore checks the frozen cap calculation and the exact offset link.
      const partition = { organizationId: scope.organizationId };
      const store = IssuancePostingFixtureStore.restore(
        this.owner,
        partition,
        { ...partition, retained: [], awards: [{ grant, evidence: { original, offsets } }] },
        cutoff,
      );
      return store ? run(store, scope, cutoff, append) : null;
    });
  }
}
