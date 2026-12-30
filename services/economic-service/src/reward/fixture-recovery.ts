import { createHash } from 'node:crypto';
import { parseProvinceProfile } from '@rasta/config';
import {
  insuranceIssuanceSignalSchema,
  organizationIdSchema,
  userIdSchema,
} from '@rasta/contracts';
import { z } from 'zod';
import { type EconomicEnv, moduleSelected } from '../config/env';
import type {
  PostedPurchaseConfirmation,
  PostedPurchaseReversalConfirmation,
  RewardFixtureJournal,
} from './fixture-journal';
import type { LocalPendingFixtureStore } from './fixture-store';
import { LocalIssuanceDispatcher } from './issuance-dispatcher';
import {
  issuanceHistoryDefaultLimit,
  issuanceHistoryRequest,
  issuanceHistoryMaxLimit,
  IssuancePostingSimulation,
} from './issuance-posting-simulation';
import {
  completionRecord,
  LocalPurchaseDispatcher,
  matchesCompletion,
  type PurchaseFixture,
} from './purchase-dispatcher';
import {
  earlyRefund,
  type EarlyRefund,
  type PurchaseCompletionResult,
  purchaseHistoryRequest,
  purchaseHistoryMaxLimit,
  PurchasePostingSimulation,
} from './purchase-posting-simulation';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import { trackPartialPurchases, withPurchaseDeferrals } from './purchase-reversal-simulation';

type Purchases = Pick<PurchasePostingSimulation, 'reconcileTenant' | 'postingEvidence'>;
type Issuances = Pick<IssuancePostingSimulation, 'reconcileTenant' | 'postingEvidence'>;
type PurchaseResult = NonNullable<Awaited<ReturnType<Purchases['reconcileTenant']>>>;
type IssuanceResult = NonNullable<Awaited<ReturnType<Issuances['reconcileTenant']>>>;

// Bound both evidence reads and retained results, even as new fixtures arrive.
const maxPagesPerRun = 10;
export const pageBudget = z.number().int().min(1).max(maxPagesPerRun);
const start = z.strictObject({
  organizationId: organizationIdSchema,
  purchaseLimit: purchaseHistoryRequest.shape.limit,
  issuanceLimit: issuanceHistoryRequest.shape.limit.unwrap().prefault(issuanceHistoryDefaultLimit),
});
export const tenantScope = start.pick({ organizationId: true });

export const postedPurchaseScope = earlyRefund
  .omit({ status: true })
  .extend({ userId: userIdSchema });
export type PostedPurchaseOwner = Pick<
  PurchaseFixture,
  'resolveSettlement' | 'readReversal' | 'reversalDb'
>;

function postedRequest(input: unknown): z.infer<typeof postedPurchaseScope> | null {
  const scope = postedPurchaseScope.safeParse(input).data;
  if (
    process.env.NODE_ENV !== 'test' ||
    !scope ||
    !canAccessPurchaseReservation(scope.organizationId)
  )
    return null;
  return scope;
}

/** Reopen after an uncertain acknowledgment. No delivery, grant evaluation or
 * rule resolver is available here, even when the original write never landed. */
export async function recoverPostedPurchaseAward(
  journal: RewardFixtureJournal,
  owner: PostedPurchaseOwner,
  input: unknown,
): Promise<PostedPurchaseConfirmation | null> {
  const scope = postedRequest(input);
  return scope && journal.confirmPostedPurchase(scope, owner);
}

/** A full compensation belongs to the purchase, even across split refunds.
 * The owner supplies the applied case, never the caller. */
export async function recoverPostedPurchaseReversal(
  journal: RewardFixtureJournal,
  owner: PostedPurchaseOwner,
  input: unknown,
): Promise<PostedPurchaseReversalConfirmation | null> {
  const scope = postedRequest(input);
  return scope && journal.confirmPostedPurchaseReversal(scope, owner);
}

// Check length before Zod walks the array, including sparse or invalid batches.
function boundedSignals<T extends z.ZodType>(limit: number, signal: T) {
  return z
    .custom<unknown[]>((value) => Array.isArray(value) && value.length <= limit)
    .pipe(z.array(signal));
}
const retained = tenantScope.extend({
  purchases: boundedSignals(purchaseHistoryMaxLimit, completionRecord),
  issuances: boundedSignals(
    issuanceHistoryMaxLimit,
    insuranceIssuanceSignalSchema.extend({
      status: z.literal('ISSUED'),
    }),
  ),
});

/** Event identity survives removal of a delivered batch. A settlement may
 * be reissued, but an event must never move to another settlement. */
export function bindPurchaseEvents(
  known: Readonly<Record<string, string>>,
  purchases: readonly Pick<z.infer<typeof completionRecord>, 'id' | 'aggregateId'>[],
): Record<string, string> | null {
  const bindings = { ...known };
  for (const { id, aggregateId } of purchases) {
    if (Object.hasOwn(bindings, id) && bindings[id] !== aggregateId) return null;
    bindings[id] = aggregateId;
  }
  return bindings;
}

export const retainedSignals = retained.refine(
  ({ organizationId, purchases, issuances }) =>
    bindPurchaseEvents({}, purchases) !== null &&
    purchases.every(
      ({ organizationId: tenant, payload: event }) =>
        tenant === organizationId &&
        event.tenantId === organizationId &&
        event.payload.organizationId === organizationId &&
        event.payload.payerOrganizationId === organizationId,
    ) &&
    issuances.every((signal) => signal.organizationId === organizationId),
);
const scanLimits = {
  purchaseLimit: start.shape.purchaseLimit.unwrap().optional(),
  issuanceLimit: start.shape.issuanceLimit.unwrap().optional(),
};
export const stagedSignals = retainedSignals.safeExtend(scanLimits);
// Only the trusted journal wire format converts JSON strings into dates.
export const storedSignals = retained.extend({
  ...scanLimits,
  purchases: boundedSignals(
    purchaseHistoryMaxLimit,
    completionRecord.extend({
      createdAt: z.iso.datetime({ precision: 3 }),
    }),
  ),
});

type Batch = z.infer<typeof stagedSignals>;

/** Count actual signals, including duplicates already pinned for a retry. */
export function withinSignalLimits(batches: readonly Batch[]): boolean {
  return (
    batches.reduce((count, batch) => count + batch.purchases.length, 0) <=
      purchaseHistoryMaxLimit &&
    batches.reduce((count, batch) => count + batch.issuances.length, 0) <= issuanceHistoryMaxLimit
  );
}

/** Filter only the new arrival. Never rewrite a previously admitted stream,
 * including an uncertain dispatch that may already have posted. */
export function distinctSignals(
  incoming: Batch,
  pending: readonly Batch[],
  completed: { purchases: string[]; issuances: string[]; bindings: Record<string, string> },
): Batch | null {
  if (
    !bindPurchaseEvents(completed.bindings, [
      ...pending.flatMap((batch) => batch.purchases),
      ...incoming.purchases,
    ])
  )
    return null;
  const settlements = new Set(completed.purchases);
  const issuances = new Set(completed.issuances);
  for (const batch of pending) {
    for (const { aggregateId } of batch.purchases) settlements.add(aggregateId);
    for (const { issuanceId } of batch.issuances) issuances.add(issuanceId);
  }
  const fresh: Batch = { ...incoming, purchases: [], issuances: [] };
  for (const purchase of incoming.purchases) {
    const { aggregateId } = purchase;
    if (settlements.has(aggregateId)) continue;
    settlements.add(aggregateId);
    fresh.purchases.push(purchase);
  }
  for (const issuance of incoming.issuances) {
    if (issuances.has(issuance.issuanceId)) continue;
    issuances.add(issuance.issuanceId);
    fresh.issuances.push(issuance);
  }
  if (!fresh.purchases.length && !fresh.issuances.length) return null;
  return withinSignalLimits([...pending, fresh]) ? fresh : null;
}

const retainedStart = retainedSignals.safeExtend({
  purchaseLimit: start.shape.purchaseLimit,
  issuanceLimit: start.shape.issuanceLimit,
});
export type FixtureEnv = Pick<EconomicEnv, 'NODE_ENV' | 'RASTA_PROVINCE_PROFILE'>;
export function admitted(
  batch: z.infer<typeof retainedSignals>,
  profile: FixtureEnv['RASTA_PROVINCE_PROFILE'],
): boolean {
  return (
    (batch.purchases.length > 0 || batch.issuances.length > 0) &&
    (!batch.purchases.length || moduleSelected(profile, 'parts')) &&
    (!batch.issuances.length || moduleSelected(profile, 'insurance')) &&
    batch.purchases.every((record) => {
      const claim = record.payload.payload;
      return (
        matchesCompletion(record) &&
        record.aggregateId === claim.settlementId &&
        BigInt(claim.grossAmountMinor) ===
          BigInt(claim.commissionAmountMinor) + BigInt(claim.netAmountMinor)
      );
    })
  );
}

type ReplayResult = {
  purchases: PurchaseCompletionResult[];
  issuances: Awaited<ReturnType<LocalIssuanceDispatcher['dispatch']>>[];
  retry: boolean;
};
type Delivery = ReplayResult['purchases'][number] | ReplayResult['issuances'][number];

function needsRetry(delivery: Delivery): boolean {
  return (
    !delivery ||
    ('status' in delivery &&
      delivery.status === 'REFUSED' &&
      (delivery.reason === 'UPSTREAM_UNAVAILABLE' || delivery.reason === 'RULE_UNAVAILABLE'))
  );
}

/** Each stream stops at its first uncertain result. Keep that delivery and
 * the untouched suffix, including duplicates, in their original order. */
export function remainingSignals(
  batch: z.infer<typeof stagedSignals>,
  result: ReplayResult,
): z.infer<typeof stagedSignals> {
  function settled(deliveries: readonly Delivery[]): number {
    const first = deliveries.findIndex(needsRetry);
    return first < 0 ? deliveries.length : first;
  }
  return {
    ...batch,
    purchases: batch.purchases.slice(settled(result.purchases)),
    issuances: batch.issuances.slice(settled(result.issuances)),
  };
}

// A delivery or scan may throw after posting. Keep the outcome unknown so
// replay can verify that stream without exposing private error details.
async function attemptOrNull<T>(operation: () => Promise<T>): Promise<T | null> {
  try {
    return await operation();
  } catch {
    return null;
  }
}

const checkpointVersion = 2;
// An exhausted stream no longer carries its original page limit.
const reopenedPageLimit = 1;
// Null means disabled. Exhausted streams still have a history to verify.
const postingCount = z.number().int().nonnegative().nullable();
// Stored limits are mandatory. Applying a default could widen a pinned retry.
const purchasePage = purchaseHistoryRequest.extend({
  limit: purchaseHistoryRequest.shape.limit.unwrap(),
});
export const recoveryCheckpoint = z
  .strictObject({
    version: z.literal(checkpointVersion),
    evidence: z.strictObject({
      purchases: postingCount,
      issuances: postingCount,
      digest: z.string().regex(/^[a-f0-9]{64}$/),
    }),
    organizationId: organizationIdSchema,
    cutoff: z
      .number()
      .int()
      .refine((ms) => Number.isFinite(new Date(ms).getTime())),
    purchases: purchasePage.nullable(),
    deferredPurchases: purchasePage.optional(),
    issuances: issuanceHistoryRequest
      .extend({ limit: issuanceHistoryRequest.shape.limit.unwrap() })
      .nullable(),
  })
  .refine(({ purchases, issuances }) => purchases !== null || issuances !== null);
type RecoveryCheckpoint = z.infer<typeof recoveryCheckpoint>;
export const storedDelivery = z.strictObject({
  cutoff: recoveryCheckpoint.shape.cutoff,
  batch: storedSignals,
});
export const queuedDeliveries = boundedSignals(
  purchaseHistoryMaxLimit + issuanceHistoryMaxLimit,
  storedDelivery,
).refine((deliveries) => deliveries.length > 0);
type Page = Readonly<{ cursor?: string; limit: number }>;
type Continuation = Readonly<{
  organizationId: string;
  purchases: Page | null;
  deferredPurchases?: Page;
  issuances: Page | null;
}>;
export type SaveProgress = (
  next: Continuation | null,
  deferredOnly?: boolean,
) => boolean | 'TRANSFERRED';
type Streams = Readonly<{ purchases: boolean; issuances: boolean }>;
type RecoveryRequest = Readonly<{ position: Continuation; cutoff: number; streams: Streams }>;
type PageItems = {
  purchases: PurchaseResult['items'] | null;
  issuances: IssuanceResult['items'] | null;
};
type Recovery = PageItems & { next: Continuation | null };
export type RecoveryRun = { pages: PageItems[] } & (
  | { stopReason: 'EXHAUSTED'; next: null }
  | { stopReason: 'RETRY'; next: Continuation; retry: Streams }
  | { stopReason: 'BUDGET_EXHAUSTED'; next: Continuation }
);
export type RetainedRun = { delivery: ReplayResult; scan: RecoveryRun | null };

// Charge every permitted key against the limit, including empty and denied rows.
// The local caller can submit further disjoint batches in its own stable order.
const maxScopesPerRun = 10;
const permittedScopes = boundedSignals(
  maxScopesPerRun,
  tenantScope.extend({
    env: z.object({
      NODE_ENV: z.literal('test'),
      RASTA_PROVINCE_PROFILE: z.unknown(),
    }),
  }),
).refine(
  (scopes) => new Set(scopes.map(({ organizationId }) => organizationId)).size === scopes.length,
);

const historyScan = start.omit({ organizationId: true }).extend({ asOf: z.date() }).optional();
export type FixtureHistoryScan = NonNullable<z.input<typeof historyScan>>;

export interface LocalFixtureWorker {
  permitted: readonly { organizationId: string; env: FixtureEnv }[];
  maxPagesPerScope: number;
  /** The trusted fixture harness supplies its existing tenant context. */
  inScope(organizationId: string, operation: () => Promise<void>): Promise<void>;
  restore(organizationId: string, journal: RewardFixtureJournal): RewardFixtureRecovery | null;
}

interface LocalRecoveryOptions extends LocalFixtureWorker {
  /** Opt in to one fresh compensation pass with any budget left after pending work. */
  scan?: FixtureHistoryScan;
}

function validateScopes(input: unknown): LocalRecoveryOptions['permitted'] | null {
  try {
    return permittedScopes.parse(input).map(({ organizationId, env }) => ({
      organizationId,
      env: {
        NODE_ENV: env.NODE_ENV,
        RASTA_PROVINCE_PROFILE: parseProvinceProfile(env.RASTA_PROVINCE_PROFILE),
      },
    }));
  } catch {
    return null;
  }
}

type JournalRun = NonNullable<Awaited<ReturnType<RewardFixtureJournal['run']>>>;
type ClaimFreshScan = () => 'CLAIMED' | 'EMPTY' | 'FAILED';
type StopReason = RecoveryRun['stopReason'] | 'FAILED';
type StreamOutcome = StopReason | 'PENDING' | 'REJECTED' | 'DISABLED';
type RunOutcome = { stopReason: StopReason; streams: Record<keyof Streams, StreamOutcome> };
type ScopeOutcome = RunOutcome & {
  organizationId: string;
  provinceId: string;
};

export type LocalRecoveryResult = { scopes: ScopeOutcome[]; unavailable: number };

function blocked(stopReason: 'FAILED' | 'RETRY'): RunOutcome {
  const state = stopReason === 'FAILED' ? 'FAILED' : 'PENDING';
  return { stopReason, streams: { purchases: state, issuances: state } };
}

function pagesUsed({ scan, completed = [] }: JournalRun): number {
  return completed.reduce((count, head) => count + head.scan.pages.length, scan?.pages.length ?? 0);
}

/** Project only closed status codes. A live cursor can mean a pinned retry
 * or ordinary pagination. Every queued batch still needs its enabled scans. */
function summarizeRun(result: JournalRun, maxPages: number): RunOutcome {
  const { scan, delivery, queued, completed = [] } = result;
  const heads = [...completed, result];
  const pages = pagesUsed(result);
  const reason = scan?.stopReason ?? 'RETRY';
  const stopReason = reason === 'EXHAUSTED' && queued ? 'BUDGET_EXHAUSTED' : reason;

  function stream(key: keyof Streams): StreamOutcome {
    if (!scan) return delivery?.[key].some(needsRetry) ? 'RETRY' : 'PENDING';
    if (scan.stopReason === 'RETRY' && scan.retry[key]) return 'RETRY';
    if (scan.next?.[key] || (key === 'purchases' && scan.next?.deferredPurchases) || queued)
      return pages >= maxPages ? 'BUDGET_EXHAUSTED' : 'PENDING';
    const refused = heads.some(
      (head) =>
        head.delivery?.[key].some(
          (item) => item && 'status' in item && item.status === 'REFUSED' && !needsRetry(item),
        ) ||
        (key === 'issuances' &&
          head.scan?.pages.some((page) =>
            page.issuances?.some((item) => item.status === 'REFUSED'),
          )),
    );
    return refused ? 'REJECTED' : 'EXHAUSTED';
  }

  return {
    stopReason,
    streams: { purchases: stream('purchases'), issuances: stream('issuances') },
  };
}

function scopeOutcome(organizationId: string, env: FixtureEnv, run: RunOutcome): ScopeOutcome {
  const profile = env.RASTA_PROVINCE_PROFILE;
  return {
    organizationId,
    provinceId: profile.provinceId,
    stopReason: run.stopReason,
    streams: {
      purchases: moduleSelected(profile, 'parts') ? run.streams.purchases : 'DISABLED',
      issuances: moduleSelected(profile, 'insurance') ? run.streams.issuances : 'DISABLED',
    },
  };
}

/** Look up permitted keys only. A saved head takes precedence over a fresh
 * scan. An incompatible head contributes only to the anonymous unavailable count. */
export async function recoverPendingFixtures(
  store: LocalPendingFixtureStore,
  { permitted, maxPagesPerScope, scan, inScope, restore }: LocalRecoveryOptions,
): Promise<LocalRecoveryResult | null> {
  if (process.env.NODE_ENV !== 'test') return null;
  const budget = pageBudget.safeParse(maxPagesPerScope).data;
  const allowed = validateScopes(permitted);
  const request = historyScan.safeParse(scan);
  if (!budget || !allowed || !request.success) return null;
  const { asOf, ...limits } = request.data ?? {};
  const cutoff = asOf?.getTime();
  const scopes: ScopeOutcome[] = [];
  let unavailable = 0;
  for (const { organizationId, env } of allowed) {
    if (!moduleSelected(env.RASTA_PROVINCE_PROFILE, 'rewards')) continue;
    let attempted = false;
    let outcome: ScopeOutcome | null | undefined;
    try {
      await inScope(organizationId, async () => {
        // A retrying context wrapper must not renew this scope's page budget.
        if (attempted) return;
        attempted = true;
        const candidate = store.recoveryCandidate(organizationId, env, cutoff !== undefined);
        if (candidate === null || candidate === undefined) {
          outcome = candidate;
          return;
        }
        const { journal, kind } = candidate;
        outcome = scopeOutcome(organizationId, env, blocked('FAILED'));
        const recovery = restore(organizationId, journal);
        if (!recovery) return;
        // Claim against the exact histories and an empty pending slot. A
        // concurrent delivery or conflicting restore must survive untouched.
        const claim = (): boolean =>
          cutoff !== undefined &&
          journal.startScan({ organizationId, ...limits }, new Date(cutoff), recovery);
        if (kind === 'postings' && !claim()) return;
        const afterDrain: ClaimFreshScan = () => {
          // A refused delivery may leave no grants. Never adopt a replacement
          // head or restore a second worker between the two passes.
          const next = store.recoveryCandidate(organizationId, env, true);
          if (next === null) return 'EMPTY';
          return next?.kind === 'postings' && claim() ? 'CLAIMED' : 'FAILED';
        };
        const run = await recovery.runJournalOutcome(
          journal,
          organizationId,
          budget,
          kind === 'pending' && cutoff !== undefined ? afterDrain : undefined,
        );
        outcome = scopeOutcome(organizationId, env, run);
      });
    } catch {
      // Only a verified candidate can report FAILED. Keep other failures anonymous.
    }
    if (outcome === undefined) unavailable++;
    else if (outcome !== null) scopes.push(outcome);
  }
  return { scopes, unavailable };
}

async function scanPage<T extends PurchaseResult | IssuanceResult>(
  page: Page | null,
  read: (page: Page) => Promise<T | null>,
): Promise<{
  items: T['items'] | null;
  next: Page | null;
  retry: boolean;
  following?: Page | null;
}> {
  if (!page) return { items: null, next: null, retry: false };
  const result = await attemptOrNull(() => read(page));
  if (!result) return { items: null, next: page, retry: true };
  const { items, retryPage, nextCursor } = result;
  const next = nextCursor === undefined ? null : { cursor: nextCursor, limit: page.limit };
  if (retryPage) return { items, next: { ...retryPage }, retry: true, following: next };
  return { items, next, retry: false };
}

function initialScan(
  batch: z.infer<typeof start>,
  cutoff: number,
  profile: FixtureEnv['RASTA_PROVINCE_PROFILE'],
): RecoveryRequest {
  const streams = {
    purchases: moduleSelected(profile, 'parts'),
    issuances: moduleSelected(profile, 'insurance'),
  };
  return {
    cutoff,
    streams,
    position: {
      organizationId: batch.organizationId,
      purchases: streams.purchases ? { limit: batch.purchaseLimit } : null,
      issuances: streams.issuances ? { limit: batch.issuanceLimit } : null,
    },
  };
}

/** Local points fixtures only. Pass next back unchanged to this instance
 * or checkpoint it for an explicit restart against the same fixture data.
 * Both cursors resume the original scan. Only a fresh start sets a new cutoff.
 * Null items with a live cursor mean the page must be retried. A null cursor
 * means the stream is exhausted or disabled. If neither scan returns a page,
 * the caller retains the original input. */
export class RewardFixtureRecovery {
  // Validate both positions before either store can offset points. Frozen local
  // continuations cannot be spliced across tenants or unrelated fixture stores.
  readonly #continuations = new WeakMap<object, RecoveryRequest>();
  readonly #saving = new WeakSet<object>();
  readonly #resuming = new Set<string>();

  constructor(
    private readonly purchases: Purchases,
    private readonly issuances: Issuances,
  ) {}

  /** Startup and subsequent passes share these simulations. Only one pass
   * can dispatch a tenant's head before the journal checkpoints its work. */
  async runJournal(
    journal: RewardFixtureJournal,
    organizationId: string,
    maxPages: number,
  ): Promise<ScopeOutcome['stopReason']> {
    return (await this.runJournalOutcome(journal, organizationId, maxPages)).stopReason;
  }

  async runJournalOutcome(
    journal: RewardFixtureJournal,
    organizationId: string,
    maxPages: number,
    afterDrain?: ClaimFreshScan,
  ): Promise<RunOutcome> {
    if (process.env.NODE_ENV !== 'test' || !canAccessPurchaseReservation(organizationId))
      return blocked('FAILED');
    if (this.#resuming.has(organizationId)) return blocked('RETRY');
    this.#resuming.add(organizationId);
    const run = (budget: number) =>
      withPurchaseDeferrals(organizationId, () => journal.run({ organizationId }, this, budget));
    try {
      const result = await run(maxPages);
      if (!result) return blocked('FAILED');
      const { delivery, scan, completed = [], queued } = result;
      if (!afterDrain || scan?.stopReason !== 'EXHAUSTED' || queued)
        return summarizeRun(result, maxPages);
      const remaining = maxPages - pagesUsed(result);
      if (remaining <= 0) return summarizeRun(result, maxPages);

      const claim = afterDrain();
      if (claim === 'EMPTY') return summarizeRun(result, maxPages);
      if (claim === 'FAILED') return blocked('FAILED');
      const fresh = await run(remaining);
      if (!fresh) return blocked('FAILED');
      // Include earlier pages and terminal refusals in the same scope outcome.
      return summarizeRun(
        { ...fresh, completed: [...completed, { delivery, scan }, ...(fresh.completed ?? [])] },
        maxPages,
      );
    } finally {
      this.#resuming.delete(organizationId);
    }
  }

  restoreRefunds(organizationId: string, refunds: readonly EarlyRefund[]): boolean {
    return (
      this.purchases instanceof PurchasePostingSimulation &&
      this.purchases.restoreRefunds(organizationId, refunds)
    );
  }

  purchaseCheckpoint(
    scope: unknown,
    previous?: unknown,
  ): ReturnType<PurchasePostingSimulation['checkpointTenant']> {
    return this.purchases instanceof PurchasePostingSimulation
      ? this.purchases.checkpointTenant(scope, previous)
      : null;
  }

  issuanceCheckpoint(
    scope: unknown,
    provinceId: string,
    previous?: unknown,
  ): ReturnType<IssuancePostingSimulation['checkpointTenant']> {
    return this.issuances instanceof IssuancePostingSimulation
      ? this.issuances.checkpointTenant(scope, provinceId, previous)
      : null;
  }

  reconcileRevocations(
    scope: unknown,
    provinceId: string,
    previous: unknown,
    latest: unknown,
    asOf: Date,
    scan?: RecoveryCheckpoint,
    purchaseCheckpoint?: unknown,
  ): {
    issuances: NonNullable<ReturnType<IssuancePostingSimulation['checkpointTenant']>>;
    scan?: RecoveryCheckpoint;
  } | null {
    if (!(this.issuances instanceof IssuancePostingSimulation)) return null;
    const merged = this.issuances.reconcileRevocations(scope, provinceId, previous, latest, asOf);
    if (!merged) return null;
    if (!scan) return { issuances: merged.checkpoint };
    // Offsets on consumed rows participate in the digest. Verify the winner
    // before rebinding the same cursors and counts to the compensated history.
    // The competing worker may have observed different settlement reversals.
    // Both checks must use its committed purchase history, never our pending offsets.
    const purchases =
      purchaseCheckpoint === undefined
        ? this.purchases
        : this.purchases instanceof PurchasePostingSimulation
          ? this.purchases.restoreForEvidence(scope, purchaseCheckpoint)
          : null;
    if (!purchases) return null;
    const before = new RewardFixtureRecovery(purchases, merged.before);
    const verified = before.#verifyScan(scope, scan, 'resume');
    if (!verified) return null;
    const { saved, streams } = verified;
    const after = new RewardFixtureRecovery(purchases, merged.after);
    const evidence = after.#evidence(
      { position: saved, cutoff: saved.cutoff, streams },
      saved.evidence,
    );
    return evidence ? { issuances: merged.checkpoint, scan: { ...saved, evidence } } : null;
  }

  /** Replay one caller-retained batch against these same local stores, including
   * sources with no posted history. Results follow input order. Pause each
   * stream on uncertainty so later awards cannot consume its cap first.
   * Retry at the original cutoff. No payloads enter checkpoints. */
  async replayRetained(input: unknown, asOf: Date, env: FixtureEnv): Promise<ReplayResult | null> {
    const cutoff = z.date().safeParse(asOf).data?.getTime();
    const batch = retainedSignals.safeParse(input).data;
    if (cutoff === undefined || !batch) return null;
    return this.#replay(batch, cutoff, env);
  }

  /** On uncertainty the journal retains the unresolved deliveries. It
   * must commit the initial scan position before any compensation reads.
   * A failed save stops the run at its last durable position. */
  async runRetained(
    input: unknown,
    asOf: Date,
    maxPages: number,
    env: FixtureEnv,
    save?: SaveProgress,
  ): Promise<RetainedRun | null> {
    const cutoff = z.date().safeParse(asOf).data?.getTime();
    const budget = pageBudget.safeParse(maxPages).data;
    const profile = env.RASTA_PROVINCE_PROFILE;
    if (
      cutoff === undefined ||
      !budget ||
      env.NODE_ENV !== 'test' ||
      !moduleSelected(profile, 'rewards')
    )
      return null;
    const batch = retainedStart.safeParse(input).data;
    if (!batch || !admitted(batch, profile)) return null;

    const delivery = await this.#replay(batch, cutoff, env);
    if (!delivery) return null;
    if (delivery.retry) return { delivery, scan: null };
    const { position: first, streams } = initialScan(batch, cutoff, profile);
    const position = this.#remember(first, cutoff, streams);
    if (!this.#saveProgress(save, position)) return null;
    const scan = await this.#run({ position, cutoff, streams }, budget, save);
    return scan && { delivery, scan };
  }

  async #replay(
    batch: z.infer<typeof retainedSignals>,
    cutoff: number,
    env: FixtureEnv,
  ): Promise<ReplayResult | null> {
    if (
      !canAccessPurchaseReservation(batch.organizationId) ||
      !(this.purchases instanceof PurchasePostingSimulation) ||
      !(this.issuances instanceof IssuancePostingSimulation)
    )
      return null;
    const { organizationId } = batch;
    const purchases = new LocalPurchaseDispatcher(this.purchases, env);
    const issuances = new LocalIssuanceDispatcher(this.issuances, env);
    const result: ReplayResult = { purchases: [], issuances: [], retry: false };
    for (const record of batch.purchases) {
      const delivery = await attemptOrNull(() => purchases.dispatchCompletion(record));
      if (!canAccessPurchaseReservation(organizationId)) return null;
      result.purchases.push(delivery);
      // Only a verified posting, replay or frozen refusal advances purchase order.
      if (needsRetry(delivery)) {
        result.retry = true;
        break;
      }
    }
    for (const signal of batch.issuances) {
      const delivery = await attemptOrNull(() => issuances.dispatch(signal, new Date(cutoff)));
      if (!canAccessPurchaseReservation(organizationId)) return null;
      result.issuances.push(delivery);
      // Preserve order within a shared period cap until both lookups are conclusive.
      if (needsRetry(delivery)) {
        result.retry = true;
        break;
      }
    }
    return result;
  }

  /** Bind a shortened queue to both ordered histories. No page is consumed
   * yet. A retry can append awards or confirm revocations before handoff. */
  deliveryEvidence(
    input: unknown,
    cutoff: number,
    env: FixtureEnv,
    prior?: RecoveryCheckpoint['evidence'],
  ): RecoveryCheckpoint['evidence'] | null {
    const batch = retainedStart.safeParse(input).data;
    const profile = env.RASTA_PROVINCE_PROFILE;
    if (
      !batch ||
      !canAccessPurchaseReservation(batch.organizationId) ||
      env.NODE_ENV !== 'test' ||
      !moduleSelected(profile, 'rewards') ||
      !admitted(batch, profile)
    )
      return null;
    return this.#evidence(initialScan(batch, cutoff, profile), prior);
  }

  /** Bind both streams to one tenant and scan. Only counts and a digest leave the stores. */
  #evidence(
    {
      position: { organizationId, purchases, issuances, deferredPurchases },
      cutoff,
      streams,
    }: RecoveryRequest,
    prior?: Pick<RecoveryCheckpoint['evidence'], 'purchases' | 'issuances'>,
  ): RecoveryCheckpoint['evidence'] | null {
    const scope = { organizationId };
    const orders = streams.purchases
      ? this.purchases.postingEvidence(scope, {
          page: purchases,
          count: prior?.purchases ?? undefined,
        })
      : null;
    const awards = streams.issuances
      ? this.issuances.postingEvidence(scope, {
          page: issuances,
          count: prior?.issuances ?? undefined,
        })
      : null;
    if ((streams.purchases && !orders) || (streams.issuances && !awards)) return null;
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          checkpointVersion,
          organizationId,
          cutoff,
          purchases && [purchases.cursor, purchases.limit],
          issuances && [issuances.cursor, issuances.limit],
          orders,
          awards,
          // Keep the digest of pre-deferral checkpoints unchanged.
          ...(deferredPurchases ? [[deferredPurchases.cursor, deferredPurchases.limit]] : []),
        ]),
      )
      .digest('hex');
    return { purchases: orders?.count ?? null, issuances: awards?.count ?? null, digest };
  }

  /** Detached JSON for trusted fixture storage only. Never accept event or API data. */
  checkpoint(input: unknown): RecoveryCheckpoint | null {
    if (!input || typeof input !== 'object') return null;
    const saved = this.#continuations.get(input);
    if (!saved || !canAccessPurchaseReservation(saved.position.organizationId)) return null;
    return (
      recoveryCheckpoint.safeParse({
        version: checkpointVersion,
        evidence: this.#evidence(saved),
        cutoff: saved.cutoff,
        ...saved.position,
      }).data ?? null
    );
  }

  #verifyScan(
    scope: unknown,
    checkpoint: unknown,
    mode: 'resume' | 'restart',
  ): { saved: RecoveryCheckpoint; streams: Streams } | null {
    const tenant = tenantScope.safeParse(scope).data;
    if (!tenant || !canAccessPurchaseReservation(tenant.organizationId)) return null;
    const saved = recoveryCheckpoint.safeParse(checkpoint).data;
    if (!saved || saved.organizationId !== tenant.organizationId) return null;
    const streams = {
      purchases: saved.evidence.purchases !== null,
      issuances: saved.evidence.issuances !== null,
    };
    if (
      ((saved.purchases || saved.deferredPurchases) && !streams.purchases) ||
      (saved.issuances && !streams.issuances)
    )
      return null;
    // An unfinished stream can reach appended rows. An exhausted one cannot,
    // so only an explicit restart may verify just its original prefix.
    const { purchases, issuances, digest } = saved.evidence;
    const current = this.#evidence(
      { position: saved, cutoff: saved.cutoff, streams },
      {
        purchases:
          saved.purchases || saved.deferredPurchases || mode === 'restart' ? purchases : null,
        issuances: saved.issuances || mode === 'restart' ? issuances : null,
      },
    );
    if (
      current?.digest !== digest ||
      current.purchases !== purchases ||
      current.issuances !== issuances
    )
      return null;
    return { saved, streams };
  }

  /** Supply the expected tenant independently. Restore the backing fixture
   * stores in their original posting order before resuming the scan. */
  restore(scope: unknown, checkpoint: unknown): Continuation | null {
    const verified = this.#verifyScan(scope, checkpoint, 'resume');
    if (!verified) return null;
    const { saved, streams } = verified;
    return this.#remember(saved, saved.cutoff, streams);
  }

  /** Pin a fresh cutoff and first pages for existing awards. The journal
   * must match the saved histories before the first compensation read. */
  startScan(input: unknown, asOf: Date, env: FixtureEnv): RecoveryCheckpoint | null {
    const request = start.safeParse(input).data;
    const cutoff = z.date().safeParse(asOf).data?.getTime();
    const profile = env.RASTA_PROVINCE_PROFILE;
    if (
      !request ||
      cutoff === undefined ||
      env.NODE_ENV !== 'test' ||
      !moduleSelected(profile, 'rewards') ||
      !canAccessPurchaseReservation(request.organizationId)
    )
      return null;
    const { position, streams } = initialScan(request, cutoff, profile);
    const checkpoint = this.checkpoint(this.#remember(position, cutoff, streams));
    if (!checkpoint?.evidence.purchases && !checkpoint?.evidence.issuances) return null;
    return checkpoint;
  }

  /** Rewind both original streams after a verified append. Pin fresh evidence
   * at the original cutoff without reading owners or applying compensation. */
  restartScan(scope: unknown, checkpoint: unknown): RecoveryCheckpoint | null {
    const verified = this.#verifyScan(scope, checkpoint, 'restart');
    if (!verified) return null;
    const { saved, streams } = verified;
    const position = {
      organizationId: saved.organizationId,
      purchases: streams.purchases ? { limit: saved.purchases?.limit ?? reopenedPageLimit } : null,
      issuances: streams.issuances ? { limit: saved.issuances?.limit ?? reopenedPageLimit } : null,
    };
    const fresh = this.checkpoint(this.#remember(position, saved.cutoff, streams));
    if (!fresh) return null;
    const before = saved.evidence;
    const after = fresh.evidence;
    return (after.purchases ?? 0) > (before.purchases ?? 0) ||
      (after.issuances ?? 0) > (before.issuances ?? 0)
      ? fresh
      : null;
  }

  #remember(
    { organizationId, purchases, issuances, deferredPurchases }: Continuation,
    cutoff: number,
    streams: Streams,
  ): Continuation {
    const position = Object.freeze({
      organizationId,
      purchases: purchases && Object.freeze(purchases),
      issuances: issuances && Object.freeze(issuances),
      ...(deferredPurchases && { deferredPurchases: Object.freeze(deferredPurchases) }),
    });
    this.#continuations.set(position, { position, cutoff, streams });
    return position;
  }

  /** The journal can serialize a proposed cursor during the save. Only an
   * acknowledgement makes it resumable. On either side of a lost commit,
   * restart from the journal's durable checkpoint, even on the last page. */
  #saveProgress(
    save: SaveProgress | undefined,
    next: Continuation | null,
    deferredOnly = false,
  ): boolean | 'TRANSFERRED' {
    if (!save) return true;
    if (next) this.#saving.add(next);
    let acknowledged: boolean | 'TRANSFERRED' = false;
    try {
      const saved = deferredOnly ? save(next, true) : save(next);
      acknowledged = deferredOnly && saved === 'TRANSFERRED' ? saved : saved === true;
    } catch {
      // The write may have committed before the caller lost its acknowledgement.
    }
    if (next) {
      this.#saving.delete(next);
      if (acknowledged !== true) this.#continuations.delete(next);
    }
    return acknowledged;
  }

  #request(input: unknown, asOf: Date): RecoveryRequest | null {
    if (!input || typeof input !== 'object' || this.#saving.has(input)) return null;
    const cutoff = z.date().safeParse(asOf).data?.getTime();
    if (cutoff === undefined) return null;
    const saved = this.#continuations.get(input);
    if (saved) return saved;
    const initial = start.safeParse(input).data;
    if (!initial) return null;
    return {
      cutoff,
      streams: { purchases: true, issuances: true },
      position: {
        organizationId: initial.organizationId,
        purchases: { limit: initial.purchaseLimit },
        issuances: { limit: initial.issuanceLimit },
      },
    };
  }

  async reconcileTenant(input: unknown, asOf: Date): Promise<Recovery | null> {
    const request = this.#request(input, asOf);
    if (!request) return null;
    const result = await this.#reconcilePage(request);
    return result?.page ?? null;
  }

  /** One budget unit covers one page of each unfinished stream. A retry
   * ends the run immediately, even when it also consumes the last unit. */
  async runTenant(
    input: unknown,
    asOf: Date,
    maxPages: number,
    save?: SaveProgress,
  ): Promise<RecoveryRun | null> {
    const budget = pageBudget.safeParse(maxPages).data;
    const request = this.#request(input, asOf);
    if (!budget || !request) return null;
    return this.#run(request, budget, save);
  }

  async #run(
    request: RecoveryRequest,
    budget: number,
    save?: SaveProgress,
  ): Promise<RecoveryRun | null> {
    const pages: PageItems[] = [];
    let position = request.position;
    while (pages.length < budget) {
      const result = await this.#reconcilePage({ ...request, position });
      if (!result) return null;
      const { next, ...items } = result.page;
      const saved = this.#saveProgress(save, next, result.deferredOnly);
      if (!saved) return null;
      pages.push(items);
      if (!next || saved === 'TRANSFERRED') return { pages, stopReason: 'EXHAUSTED', next: null };
      if (result.retry.purchases || result.retry.issuances)
        return { pages, stopReason: 'RETRY', next, retry: result.retry };
      position = next;
    }
    return { pages, stopReason: 'BUDGET_EXHAUSTED', next: position };
  }

  async #reconcilePage({
    position: request,
    cutoff,
    streams,
  }: RecoveryRequest): Promise<{ page: Recovery; retry: Streams; deferredOnly: boolean } | null> {
    const { organizationId, purchases, issuances } = request;
    if (!canAccessPurchaseReservation(organizationId)) return null;
    const partial = new Set<string>();
    const [orders, awards] = await Promise.all([
      scanPage(purchases, (page) =>
        trackPartialPurchases(organizationId, partial, () =>
          this.purchases.reconcileTenant({ organizationId, ...page }),
        ),
      ),
      scanPage(issuances, (page) =>
        this.issuances.reconcileTenant({ organizationId, ...page }, new Date(cutoff)),
      ),
    ]);
    if (!canAccessPurchaseReservation(organizationId) || (!orders.items && !awards.items))
      return null;

    // One rewind point covers every partial in this pass. Never skip an
    // uncertain owner, a pending sibling or conflicting posting evidence.
    let { deferredPurchases } = request;
    if (
      orders.retry &&
      orders.next &&
      partial.size &&
      orders.items?.every((item) => item.status !== 'UNRESOLVED' || partial.has(item.orderId))
    ) {
      deferredPurchases ??= orders.next;
      orders.next = orders.following ?? null;
      orders.retry = false;
    }
    const deferredOnly = !!deferredPurchases && !orders.next && !awards.next;
    if (deferredOnly && deferredPurchases) {
      orders.next = deferredPurchases;
      orders.retry = true;
      deferredPurchases = undefined;
    }
    const next =
      orders.next || awards.next
        ? this.#remember(
            { organizationId, purchases: orders.next, issuances: awards.next, deferredPurchases },
            cutoff,
            streams,
          )
        : null;
    return {
      page: { purchases: orders.items, issuances: awards.items, next },
      retry: { purchases: orders.retry, issuances: awards.retry },
      deferredOnly,
    };
  }
}
