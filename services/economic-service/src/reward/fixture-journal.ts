import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { insuranceIssuanceSignalSchema } from '@rasta/contracts';
import { assertWorkerActive } from '@rasta/nest-common';
import { z } from 'zod';
import { moduleSelected } from '../config/province-profile';
import { settlementIdSchema } from '../settlement/dto';
import {
  admitted,
  bindPurchaseEvents,
  distinctSignals,
  type FixtureEnv,
  pageBudget,
  type PostedPurchaseOwner,
  postedPurchaseScope,
  queuedDeliveries,
  recoveryCheckpoint,
  remainingSignals,
  type RecoveryRun,
  type RetainedRun,
  type RewardFixtureRecovery,
  type SaveProgress,
  stagedSignals,
  storedDelivery,
  tenantScope,
  withinSignalLimits,
} from './fixture-recovery';
import {
  type IssuanceDelivery,
  type IssuanceFixture,
  LocalIssuanceDispatcher,
} from './issuance-dispatcher';
import {
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
} from './issuance-posting-simulation';
import {
  issuanceDeliveryRefusal,
  issuanceReversalScope,
  type IssuanceReversalSimulation,
} from './issuance-reversal-simulation';
import {
  completionRecord,
  dispatchVerifiedPurchase,
  purchaseDelivery,
  type PurchaseDelivery,
  type PurchaseFixture,
} from './purchase-dispatcher';
import {
  earlyRefund,
  type EarlyRefund,
  purchaseHistoryDefaultLimit,
  PurchasePostingFixtureStore,
} from './purchase-posting-simulation';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import type { PurchaseRefusal, ReversalReader } from './purchase-reversal-simulation';

/** A fixed historical cutoff or a synchronous clock supplied by the local worker. */
export type IssuanceEvaluationTime = Date | (() => Date);

type PostedIssuanceRevocation = {
  owner: IssuanceFixture['owner'];
  postedBeneficiaryUserId: string;
};

type IssuanceRefusal = { status: 'REFUSED'; reason: 'SOURCE_UNCONFIRMED' | 'UPSTREAM_UNAVAILABLE' };

export type PostedIssuanceConfirmation =
  { status: 'REPLAY'; addedPoints: 0; frozenPoints: number } | IssuanceRefusal;

type PostedIssuanceRevocationConfirmation =
  { status: 'UNCOMPENSATED' } | { status: 'REPLAY'; addedPoints: 0 } | IssuanceRefusal;

export type PostedPurchaseConfirmation =
  { status: 'REPLAY'; addedPoints: 0; frozenPoints: number } | PurchaseRefusal;

export type PostedPurchaseReversalConfirmation =
  | { status: 'REPLAY'; compensatedGrants: 0; receiptRef: string; compensationPoints: string }
  | PurchaseRefusal;

type PostedPurchase = NonNullable<ReturnType<PurchasePostingFixtureStore['checkpoint']>>;

/** Recheck the entire settlement, including the independent route, before
 * checking the reversal state against the persisted posting. */
async function checkPurchaseOwner(
  owner: PostedPurchaseOwner,
  { purchase, claim, offsets }: PostedPurchase,
): Promise<PurchaseRefusal | null> {
  const unconfirmed: PurchaseRefusal = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
  const { organizationId, settlementId } = purchase;
  const { journalId, settledAt } = claim;
  try {
    const source = await owner.resolveSettlement(organizationId, settlementId);
    if (
      !canAccessPurchaseReservation(organizationId) ||
      !isDeepStrictEqual(source, { ...purchase, journalId, settledAt, claim })
    )
      return unconfirmed;
    assertWorkerActive();
    const reversal = owner.readReversal({ ...purchase });
    // The local SETTLED projection can lag an offset. Only reconciliation
    // against the applied case and grant snapshot can confirm that offset.
    if (offsets.length && reversal?.status === 'REVERSED') {
      const reversed = { ...purchase, status: 'REVERSED', fullyReversed: true };
      return isDeepStrictEqual(reversal, { ...reversed, cases: ['APPLIED'] }) ||
        isDeepStrictEqual(reversal, { ...reversed, cases: ['APPLIED', 'REJECTED'] }) ||
        isDeepStrictEqual(reversal, { ...reversed, cases: ['REJECTED', 'APPLIED'] })
        ? null
        : unconfirmed;
    }
    const settled = { ...purchase, status: 'SETTLED', fullyReversed: false };
    if (
      !isDeepStrictEqual(reversal, { ...settled, cases: [] }) &&
      !isDeepStrictEqual(reversal, { ...settled, cases: ['REJECTED'] })
    )
      return unconfirmed;
    return null;
  } catch {
    return { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };
  }
}

type PostingChange = { expected: string | null; record: string | null };
type ReconcileRevocations = (
  snapshot: PostingSnapshot,
  head: string | null,
) => { issuances: string; replacePending?: string } | null;
type PendingChange =
  | { replacePending?: string; clearPending?: never }
  | { clearPending: true; replacePending?: never };

/** Trusted temporary fixture storage only. One pending record per tenant.
 * Writes must be atomic. Replace and remove compare the exact original
 * bytes. Opt in locally with openPendingFixtureStore from ./fixture-store.
 * Never attach a production store or accept external input. */
export interface PendingFixtureStore {
  read(organizationId: string): string | null;
  /** A first delivery must still have no postings in the enabled streams. */
  create(
    organizationId: string,
    record: string,
    expectEmpty?: { purchases: boolean; issuances: boolean },
  ): boolean;
  replace(organizationId: string, expected: string, record: string): boolean;
  remove(organizationId: string, expected: string): boolean;
  /** null means no history. An unreadable store returns undefined. */
  readPurchases(organizationId: string): string | null | undefined;
  readRefunds?(organizationId: string): string | null | undefined;
  readIssuances(organizationId: string): string | null | undefined;
  /** Confirm a direct replay in one read. Pending, denied or unreadable means no snapshot. */
  readIdlePostings?(organizationId: string): PostingSnapshot | null;
  /** After an uncertain promotion, check the exact successor and its postings in one read. */
  confirmPromotion?(
    organizationId: string,
    previous: string,
    successor: string,
    matches: (snapshot: PostingSnapshot) => boolean,
  ): boolean;
  /** Apply a direct delivery against the current histories of an idle tenant. */
  savePurchase?(
    organizationId: string,
    advance: (snapshot: PostingSnapshot) => string | null,
    refunds?: string | null,
  ): boolean;
  /** A verified early refund is never a completed purchase or a statement. */
  saveRefunds?(
    organizationId: string,
    advance: (snapshot: PostingSnapshot) => string | null,
  ): boolean;
  saveIssuance?(
    organizationId: string,
    advance: (snapshot: PostingSnapshot) => string | null,
  ): boolean;
  /** Compare the pending revision and all enabled histories in one write.
   * Omit disabled streams. A null posting can only confirm an empty history.
   * Clear a refund hold only with its matching purchase exclusion.
   * Keep the pending revision unless replacing it or acknowledging it with
   * clearPending. With no pending revision, only install work over unchanged histories. */
  savePostings(
    organizationId: string,
    pending: string | null,
    changes: {
      purchases?: PostingChange;
      issuances?: PostingChange;
      refunds?: PostingChange;
    } & PendingChange,
  ): boolean;
  /** After a lost claim, append only verified revocations to the winning history. */
  saveRevocations?(
    organizationId: string,
    pending: string,
    reconcile: ReconcileRevocations,
  ): boolean;
}

type Replay = RetainedRun['delivery'];
const version = 1;
export const maxPendingFixtureBytes = 1024 * 1024;
// An append must leave room for the head's evidence and both pinned cursors
// even when the head contains just one small issuance signal.
const checkpointReserveBytes = 1024;
const revision = z.strictObject({
  version: z.literal(version),
  provinceId: z.string().min(1),
  queued: queuedDeliveries.optional(),
});
const pending = revision.extend({
  deliveryId: z.uuidv4(),
  ...storedDelivery.shape,
  evidence: recoveryCheckpoint.shape.evidence.optional(),
});
// Scans discard the delivered head. A fresh revision distinguishes repeated
// retries at an identical cursor from an older writer's snapshot.
const scanning = revision.extend({
  revisionId: z.uuidv4(),
  checkpoint: recoveryCheckpoint,
});
const savedRecord = z.union([pending, scanning]);
// Read the tenant-scoped keys for duplicate suppression, preserving all
// evidence for full validation by the posting stores before dispatch.
const purchaseKey = z.looseObject({ ...tenantScope.shape, settlementId: settlementIdSchema });
const purchaseRows = z.array(z.looseObject({ purchase: purchaseKey }));
const issuanceKey = z.looseObject({
  ...tenantScope.shape,
  issuanceId: insuranceIssuanceSignalSchema.shape.issuanceId,
});
const completed = z.strictObject({
  version: z.literal(version),
  provinceId: z.string().min(1),
});
const heldRefunds = completed.extend({ refunds: z.array(earlyRefund).nonempty() });
const purchaseCheckpoint = tenantScope
  .extend({ postings: purchaseRows, excluded: purchaseRows.nonempty().optional() })
  .refine(
    ({ organizationId, postings, excluded = [] }) =>
      (postings.length > 0 || excluded.length > 0) &&
      postings.every(({ purchase }) => purchase.organizationId === organizationId) &&
      excluded.every(({ purchase }) => purchase.organizationId === organizationId),
  );
function purchaseSettlements({
  postings,
  excluded = [],
}: z.infer<typeof purchaseCheckpoint>): string[] {
  return [...postings, ...excluded].map(({ purchase }) => purchase.settlementId);
}
const completedPurchases = completed
  .extend({
    checkpoint: purchaseCheckpoint,
    // Older checkpoints and seeded postings have no settlement event ID.
    bindings: z.record(completionRecord.shape.id, settlementIdSchema).optional(),
  })
  .refine(({ checkpoint, bindings = {} }) => {
    const settlements = new Set(purchaseSettlements(checkpoint));
    return Object.values(bindings).every((id) => settlements.has(id));
  });
const completedIssuances = completed.extend({
  checkpoint: tenantScope
    .extend({
      awards: z.array(z.looseObject({ grant: issuanceKey })),
      retained: z.array(issuanceKey),
      excluded: z.array(issuanceKey).nonempty().optional(),
    })
    .refine(
      ({ organizationId, awards, retained, excluded = [] }) =>
        (awards.length > 0 || retained.length > 0 || excluded.length > 0) &&
        awards.every(({ grant }) => grant.organizationId === organizationId) &&
        retained.every((signal) => signal.organizationId === organizationId) &&
        excluded.every((signal) => signal.organizationId === organizationId),
    ),
});
type Delivery = { batch: z.infer<typeof stagedSignals>; cutoff: number };
type PendingDelivery = Delivery & {
  evidence?: z.infer<typeof recoveryCheckpoint>['evidence'] | undefined;
};
type Persist = (
  pending: string | null,
  change?: PendingChange & { promotion?: true },
  confirmedPurchases?: number,
) => boolean;
type Head = PendingDelivery | { checkpoint: z.infer<typeof recoveryCheckpoint> };
type ScopedHead = Head & { provinceId: string };
type PostingSnapshot = { purchases: string | null; issuances: string | null; refunds?: string };
type Saved = ScopedHead & {
  record: string;
  queued: Delivery[];
};
type HeadRun = RetainedRun | { delivery: null; scan: RecoveryRun };
type CompletedHead = { delivery: Replay | null; scan: RecoveryRun & { stopReason: 'EXHAUSTED' } };
type JournalRun = HeadRun & { completed?: CompletedHead[]; queued?: number };

// Detect accidental corruption, including well-formed changes to the cutoff.
// This checksum does not authenticate a store.
function encode(body: string): string {
  return createHash('sha256').update(body).digest('hex') + '\n' + body;
}

function postingRecord(
  provinceId: string,
  checkpoint: unknown,
  bindings?: Record<string, string>,
): string {
  return encode(JSON.stringify({ version, provinceId, checkpoint, bindings }));
}

// Drop a hold only in the same commit as the durable non-award it protects.
function refundRecord(
  provinceId: string,
  held: readonly EarlyRefund[],
  excluded: readonly { purchase: Pick<EarlyRefund, 'orderId' | 'settlementId'> }[] = [],
): string | null {
  if (!held.length) return null;
  const excludedByOrder = new Map(
    excluded.map(({ purchase }) => [purchase.orderId, purchase.settlementId]),
  );
  const refunds = held.filter(
    ({ orderId, settlementId }) => excludedByOrder.get(orderId) !== settlementId,
  );
  return refunds.length ? encode(JSON.stringify({ version, provinceId, refunds })) : null;
}

function pendingRecord(
  provinceId: string,
  head: Head,
  queued: Saved['queued'] = [],
): string | null {
  const active =
    'checkpoint' in head
      ? { revisionId: randomUUID(), checkpoint: head.checkpoint }
      : {
          deliveryId: randomUUID(),
          batch: head.batch,
          cutoff: head.cutoff,
          evidence: head.evidence,
        };
  const record = encode(
    JSON.stringify({ version, provinceId, ...active, queued: queued.length ? queued : undefined }),
  );
  return Buffer.byteLength(record) <= maxPendingFixtureBytes ? record : null;
}

function decode(record: string): unknown {
  if (!record || Buffer.byteLength(record) > maxPendingFixtureBytes) return null;
  const body = record.slice(record.indexOf('\n') + 1);
  return encode(body) === record ? JSON.parse(body) : null;
}

function restoreDelivery({ batch, cutoff }: z.infer<typeof storedDelivery>): Delivery {
  const purchases = batch.purchases.map((purchase) => ({
    ...purchase,
    createdAt: new Date(purchase.createdAt),
  }));
  return { batch: stagedSignals.parse({ ...batch, purchases }), cutoff };
}

/** Local, explicitly injected test harness. Restore the matching posting
 * fixtures before resuming. No scheduler, publisher or storage default. */
export class RewardFixtureJournal {
  constructor(
    private readonly store: PendingFixtureStore,
    private readonly env: FixtureEnv,
  ) {}

  #allowed(organizationId: string): boolean {
    return (
      this.env.NODE_ENV === 'test' &&
      moduleSelected(this.env.RASTA_PROVINCE_PROFILE, 'rewards') &&
      canAccessPurchaseReservation(organizationId)
    );
  }

  /** Restore only this tenant's verified purchases, even after the delivery
   * has been cleared. The caller supplies a fresh read-only reversal source. */
  restorePurchases(scope: unknown, db: ReversalReader): PurchasePostingFixtureStore | null {
    try {
      const tenant = tenantScope.safeParse(scope).data;
      const profile = this.env.RASTA_PROVINCE_PROFILE;
      if (!tenant || !this.#allowed(tenant.organizationId) || !moduleSelected(profile, 'parts'))
        return null;
      const record = this.store.readPurchases(tenant.organizationId);
      if (!record) return null;
      const saved = completedPurchases.safeParse(decode(record)).data;
      if (!saved || saved.provinceId !== profile.provinceId) return null;
      return PurchasePostingFixtureStore.restoreTenant(db, tenant, saved.checkpoint);
    } catch {
      return null;
    }
  }

  /** Pin one instant for the entire restoration, including all retained revocations. */
  restoreIssuances(
    scope: unknown,
    owner: IssuancePostingFixtureStore['owner'],
    asOf: IssuanceEvaluationTime,
    resolveFixture?: ConstructorParameters<typeof IssuancePostingFixtureStore>[1],
  ): IssuancePostingFixtureStore | null {
    try {
      const tenant = tenantScope.safeParse(scope).data;
      const profile = this.env.RASTA_PROVINCE_PROFILE;
      if (!tenant || !this.#allowed(tenant.organizationId) || !moduleSelected(profile, 'insurance'))
        return null;
      const instant = typeof asOf === 'function' ? asOf() : asOf;
      const cutoff = z.date().safeParse(instant).data?.getTime();
      if (cutoff === undefined) return null;
      const record = this.store.readIssuances(tenant.organizationId);
      if (!record) return null;
      const saved = completedIssuances.safeParse(decode(record)).data;
      if (!saved || saved.provinceId !== profile.provinceId) return null;
      const restored = IssuancePostingFixtureStore.restore(
        owner,
        tenant,
        saved.checkpoint,
        new Date(cutoff),
        resolveFixture,
      );
      return restored?.matchesProvince(profile.provinceId) ? restored : null;
    } catch {
      return null;
    }
  }

  #purchaseScopeUnchanged(organizationId: string, provinceId: string, insurance: boolean): boolean {
    const current = this.env.RASTA_PROVINCE_PROFILE;
    return (
      this.#allowed(organizationId) &&
      current.provinceId === provinceId &&
      moduleSelected(current, 'parts') &&
      moduleSelected(current, 'insurance') === insurance
    );
  }

  /** Confirm only a complete, uncompensated posting. */
  async confirmPostedPurchase(
    input: unknown,
    owner: PostedPurchaseOwner,
  ): Promise<PostedPurchaseConfirmation | null> {
    return this.#confirmPostedPurchase<PostedPurchaseConfirmation>(
      input,
      owner,
      async (_store, posting, frozenPoints) => {
        if (posting.offsets.length) return null;
        const refusal = await checkPurchaseOwner(owner, posting);
        return refusal ?? { status: 'REPLAY', addedPoints: 0, frozenPoints };
      },
    );
  }

  async confirmPostedPurchaseReversal(
    input: unknown,
    owner: PostedPurchaseOwner,
  ): Promise<PostedPurchaseReversalConfirmation | null> {
    return this.#confirmPostedPurchase<PostedPurchaseReversalConfirmation>(
      input,
      owner,
      async (store, posting) => {
        const { purchase, compensationRef, offsets, grants } = posting;
        // Restore validates each offset against its grant. Never let reconciliation
        // fill a missing offset or mint a receipt for a legacy checkpoint.
        if (!compensationRef || offsets.length !== grants.length) return null;
        const refusal = await checkPurchaseOwner(owner, posting);
        if (refusal) return refusal;
        assertWorkerActive();
        const reversal = store.reversal(purchase);
        if (!reversal) return null;
        let reason: PurchaseRefusal['reason'] = 'SOURCE_UNCONFIRMED';
        const result = await reversal.reconcile(purchase, (failure) => {
          reason = failure;
        });
        if (result?.status !== 'ALREADY_COMPENSATED') return { status: 'REFUSED', reason };
        return {
          status: 'REPLAY',
          compensatedGrants: 0,
          receiptRef: compensationRef,
          compensationPoints: offsets.reduce((sum, row) => sum + BigInt(row.points), 0n).toString(),
        };
      },
    );
  }

  /** Check one detached posting and only answer if the tenant's complete
   * journal is still idle and unchanged after all owner reads. */
  async #confirmPostedPurchase<T>(
    input: unknown,
    owner: PostedPurchaseOwner,
    confirm: (
      store: PurchasePostingFixtureStore,
      posting: PostedPurchase,
      frozenPoints: number,
    ) => Promise<T | null>,
  ): Promise<T | null> {
    try {
      const scope = postedPurchaseScope.safeParse(input).data;
      if (process.env.NODE_ENV !== 'test' || !scope) return null;
      const { organizationId } = scope;
      const profile = this.env.RASTA_PROVINCE_PROFILE;
      if (!this.#allowed(organizationId) || !moduleSelected(profile, 'parts')) return null;
      const { provinceId } = profile;
      assertWorkerActive();
      const snapshot = this.store.readIdlePostings?.(organizationId);
      if (!snapshot) return null;
      const histories = this.#postingHistories(organizationId, provinceId, snapshot);
      if (!histories?.purchases) return null;
      const store = PurchasePostingFixtureStore.restoreTenant(
        owner.reversalDb,
        { organizationId },
        histories.purchases.checkpoint,
      );
      if (!store?.restoreRefunds(organizationId, histories.refunds)) return null;
      const posting = store.checkpoint(scope);
      if (!posting || posting.grants.length !== posting.details.length) return null;
      const { grossAmountMinor, commissionAmountMinor, netAmountMinor } = posting.claim;
      if (BigInt(grossAmountMinor) !== BigInt(commissionAmountMinor) + BigInt(netAmountMinor))
        return null;
      const frozenPoints = posting.grants.reduce((total, grant) => total + grant.points, 0);
      if (!Number.isSafeInteger(frozenPoints) || frozenPoints <= 0) return null;

      const result = await confirm(store, posting, frozenPoints);
      if (
        !result ||
        !this.#purchaseScopeUnchanged(organizationId, provinceId, histories.insurance) ||
        !this.#confirmReplay(organizationId, histories.matches)
      )
        return null;
      return result;
    } catch {
      return null;
    }
  }

  /** Stage one verified purchase or refund privately. Only the winning save
   * can expose it to statement readers. Never sweep siblings on delivery. */
  async dispatchPurchase(input: unknown, fixture: PurchaseFixture): Promise<PurchaseDelivery> {
    try {
      const signal = purchaseDelivery.safeParse(input).data;
      const profile = this.env.RASTA_PROVINCE_PROFILE;
      if (!signal || !this.store.savePurchase || !this.store.readRefunds || !this.store.saveRefunds)
        return null;
      const organizationId = 'organizationId' in signal ? signal.organizationId : signal.tenantId;
      if (!canAccessPurchaseReservation(organizationId))
        return { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
      if (!this.#allowed(organizationId) || !moduleSelected(profile, 'parts')) return null;
      const { provinceId } = profile;
      if (this.store.read(organizationId) !== null) return null;
      const histories = this.#postingHistories(organizationId, provinceId);
      if (!histories) return null;
      const { purchases, insurance, matches, refunds } = histories;
      const known = purchases?.bindings ?? {};
      const bindings = 'organizationId' in signal ? bindPurchaseEvents(known, [signal]) : known;
      if (!bindings) return { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
      const scope = { organizationId };
      const store = purchases
        ? PurchasePostingFixtureStore.restoreTenant(fixture.reversalDb, scope, purchases.checkpoint)
        : new PurchasePostingFixtureStore(fixture.reversalDb);
      if (!store || !store.restoreRefunds(organizationId, refunds)) return null;
      const result = await dispatchVerifiedPurchase(signal, store, fixture, this.env);
      if (!this.#purchaseScopeUnchanged(organizationId, provinceId, insurance)) return null;
      if (!result && !purchases) return null;
      if (result && 'status' in result && result.status === 'EARLY_REFUND') {
        const { refund } = result;
        const previous = refunds.find(
          (item) => item.orderId === refund.orderId && item.settlementId === refund.settlementId,
        );
        if (previous?.status === refund.status) return null;
        const record = refundRecord(provinceId, [
          ...refunds.filter((item) => item !== previous),
          refund,
        ]);
        assertWorkerActive();
        this.store.saveRefunds(organizationId, (snapshot) => (matches(snapshot) ? record : null));
        return null;
      }
      if (result && 'status' in result && result.reason !== 'NO_ELIGIBLE_RULE') return result;

      // A late completion can discover an offset even when it adds zero points.
      // Partial coverage stays unresolved. Only its verified audit receipt
      // may be appended, without acknowledging or binding a new event.
      const checkpoint = store.checkpointTenant(
        scope,
        purchases?.checkpoint,
        result ? 'postings' : 'partial-only',
      );
      if (!checkpoint || (!checkpoint.postings.length && !checkpoint.excluded?.length)) return null;
      const committedBindings = result ? bindings : known;
      if (
        purchases &&
        isDeepStrictEqual(known, committedBindings) &&
        isDeepStrictEqual(purchases.checkpoint, checkpoint)
      )
        return result && this.#confirmReplay(organizationId, matches) ? result : null;
      const record = postingRecord(provinceId, checkpoint, committedBindings);
      if (Buffer.byteLength(record) > maxPendingFixtureBytes) return null;
      assertWorkerActive();
      const saved = this.store.savePurchase(
        organizationId,
        (snapshot) => (matches(snapshot) ? record : null),
        refundRecord(provinceId, refunds, checkpoint.excluded),
      );
      return saved ? result : null;
    } catch {
      return null;
    }
  }

  #issuanceScopeUnchanged(organizationId: string, provinceId: string, parts: boolean): boolean {
    const current = this.env.RASTA_PROVINCE_PROFILE;
    return (
      this.#allowed(organizationId) &&
      current.provinceId === provinceId &&
      moduleSelected(current, 'insurance') &&
      moduleSelected(current, 'parts') === parts
    );
  }

  /** Confirm an existing award without dispatching a new grant or an offset. */
  async confirmPostedIssuance(
    input: unknown,
    asOf: Date,
    owner: IssuanceFixture['owner'],
  ): Promise<PostedIssuanceConfirmation | null> {
    return this.#confirmPostedIssuance<PostedIssuanceConfirmation>(
      input,
      asOf,
      owner,
      async (reversal, scope, cutoff) => {
        const result = await reversal.simulate({ ...scope, action: 'REPLAY_AWARD' }, cutoff);
        const award = reversal.checkpoint(scope);
        if (!award) return null;
        if (result.status === 'REFUSED') return result;
        if (result.status !== 'REPLAY' || award.offsets.length) return null;
        return { status: 'REPLAY', addedPoints: 0, frozenPoints: award.original.frozenPoints };
      },
    );
  }

  /** Only a frozen award with no offset can require a first dispatch. Check
   * for an existing offset before REVOKE can apply one to the local copy. */
  async confirmPostedIssuanceRevocation(
    input: unknown,
    asOf: Date,
    owner: IssuanceFixture['owner'],
  ): Promise<PostedIssuanceRevocationConfirmation | null> {
    return this.#confirmPostedIssuance<PostedIssuanceRevocationConfirmation>(
      input,
      asOf,
      owner,
      async (reversal, scope, cutoff) => {
        const award = reversal.checkpoint(scope);
        if (!award) return null;
        if (!award.offsets.length) return { status: 'UNCOMPENSATED' };
        const result = await reversal.simulate({ ...scope, action: 'REVOKE' }, cutoff);
        if (result.status === 'REFUSED') return result;
        return result.status === 'REPLAY' && result.addedPoints === 0
          ? { status: 'REPLAY', addedPoints: 0 }
          : null;
      },
    );
  }

  /** Bind the beneficiary lookup and the final idle check to the same history. */
  async #confirmPostedIssuance<T>(
    input: unknown,
    asOf: Date,
    owner: IssuanceFixture['owner'],
    confirm: (
      reversal: IssuanceReversalSimulation,
      scope: z.infer<typeof issuanceReversalScope>,
      cutoff: Date,
    ) => Promise<T | null>,
  ): Promise<T | null> {
    try {
      const scope = issuanceReversalScope.safeParse(input).data;
      const cutoff = z.date().safeParse(asOf).data;
      if (process.env.NODE_ENV !== 'test' || !scope || !cutoff) return null;
      const { organizationId } = scope;
      const profile = this.env.RASTA_PROVINCE_PROFILE;
      if (!this.#allowed(organizationId) || !moduleSelected(profile, 'insurance')) return null;
      const { provinceId } = profile;
      assertWorkerActive();
      const snapshot = this.store.readIdlePostings?.(organizationId);
      if (!snapshot) return null;
      const histories = this.#postingHistories(organizationId, provinceId, snapshot);
      if (!histories?.issuances) return null;
      const store = IssuancePostingFixtureStore.restore(
        owner,
        { organizationId },
        histories.issuances.checkpoint,
        cutoff,
      );
      if (!store?.matchesProvince(provinceId)) return null;
      const reversal = store.reversal(scope);
      if (!reversal) return null;

      const result = await confirm(reversal, scope, cutoff);
      if (
        !result ||
        !reversal.checkpoint(scope) ||
        !store.matchesProvince(provinceId) ||
        !this.#issuanceScopeUnchanged(organizationId, provinceId, histories.parts) ||
        !this.#confirmReplay(organizationId, histories.matches)
      )
        return null;
      return result;
    } catch {
      // Storage errors may include a private path or a posting.
      return null;
    }
  }

  /** A direct delivery owns its retry until this returns a committed result.
   * Never run a tenant-wide recovery scan or publish an uncommitted simulation. */
  async dispatchIssuance(
    input: unknown,
    asOf: Date,
    fixture: IssuanceFixture | PostedIssuanceRevocation,
  ): Promise<IssuanceDelivery | null> {
    try {
      const signal = insuranceIssuanceSignalSchema.safeParse(input).data;
      const cutoff = z.date().safeParse(asOf).data?.getTime();
      const profile = this.env.RASTA_PROVINCE_PROFILE;
      if (!signal || cutoff === undefined || !this.store.saveIssuance) return null;
      const { organizationId } = signal;
      const refusal = issuanceDeliveryRefusal(organizationId);
      if (refusal) return refusal;
      if (!this.#allowed(organizationId) || !moduleSelected(profile, 'insurance')) return null;
      const { provinceId } = profile;
      if (this.store.read(organizationId) !== null) return null;
      const histories = this.#postingHistories(organizationId, provinceId);
      if (!histories) return null;
      const { issuances, parts, matches } = histories;
      const { owner } = fixture;
      const postedOnly = 'postedBeneficiaryUserId' in fixture;
      const resolveFixture = postedOnly ? undefined : fixture.resolveFixture;
      const scope = { organizationId };
      const instant = new Date(cutoff);
      const store = issuances
        ? IssuancePostingFixtureStore.restore(
            owner,
            scope,
            issuances.checkpoint,
            instant,
            resolveFixture,
          )
        : new IssuancePostingFixtureStore(owner, resolveFixture);
      if (!store?.matchesProvince(provinceId)) return null;
      // Check the beneficiary on the snapshot used for the offset. A recovery
      // must never retain a cancellation for an issuance without a posted grant.
      if (
        postedOnly &&
        (signal.status !== 'REVOKED' ||
          !store.reversal({
            organizationId,
            issuanceId: signal.issuanceId,
            beneficiaryUserId: fixture.postedBeneficiaryUserId,
          }))
      )
        return null;
      const simulation = new IssuancePostingSimulation(store);
      const result = await new LocalIssuanceDispatcher(simulation, this.env).dispatch(
        signal,
        instant,
      );
      if (!result || !this.#issuanceScopeUnchanged(organizationId, provinceId, parts)) return null;

      // Even a stale ISSUED signal can discover an authenticated revocation.
      // Keep that offset before reporting the refusal to the caller.
      const checkpoint = simulation.checkpointTenant(scope, provinceId, issuances?.checkpoint);
      if (!checkpoint) return null;
      const empty = { organizationId, awards: [], retained: [] };
      const previous = issuances?.checkpoint ?? empty;
      if (isDeepStrictEqual(previous, checkpoint))
        return this.#confirmReplay(organizationId, matches) ? result : null;
      const serialize = (next: unknown): string | null => {
        const record = postingRecord(provinceId, next);
        return Buffer.byteLength(record) <= maxPendingFixtureBytes ? record : null;
      };
      assertWorkerActive();
      let claimed = false;
      const saved = this.store.saveIssuance(organizationId, (snapshot) => {
        claimed = matches(snapshot);
        if (claimed) return serialize(checkpoint);

        // A purchase can win before the first insurance posting. Reconcile
        // verified revocations even against an empty history, never a losing grant.
        const winner = this.#postingHistories(organizationId, provinceId, snapshot);
        if (!winner?.insurance) return null;
        const merged = simulation.reconcileRevocations(
          scope,
          provinceId,
          previous,
          winner.issuances?.checkpoint ?? empty,
          instant,
        );
        return merged ? serialize(merged.checkpoint) : null;
      });
      return saved && claimed ? result : null;
    } catch {
      // A store error may contain a private path or a posting. Leave it unacknowledged.
      return null;
    }
  }

  // Owner reads can outlive the worker or a competing commit. A replay needs
  // the same idle tenant and enabled histories as a write, without saving.
  #confirmReplay(organizationId: string, matches: (snapshot: PostingSnapshot) => boolean): boolean {
    assertWorkerActive();
    const current = this.store.readIdlePostings?.(organizationId);
    const unchanged = !!current && matches(current);
    assertWorkerActive();
    return unchanged;
  }

  #histories(saved: ScopedHead) {
    const { provinceId } = saved;
    const { organizationId } = 'batch' in saved ? saved.batch : saved.checkpoint;
    const minimum = 'batch' in saved ? saved.evidence : saved.checkpoint.evidence;
    const histories = this.#postingHistories(organizationId, provinceId);
    if (
      !histories ||
      (histories.purchases?.checkpoint.postings.length ?? 0) < (minimum?.purchases ?? 0) ||
      (histories.issuances?.checkpoint.awards.length ?? 0) < (minimum?.issuances ?? 0)
    )
      return null;
    return histories;
  }

  #postingHistories(organizationId: string, provinceId: string, snapshot?: PostingSnapshot) {
    const parts = moduleSelected(this.env.RASTA_PROVINCE_PROFILE, 'parts');
    const insurance = moduleSelected(this.env.RASTA_PROVINCE_PROFILE, 'insurance');
    const source = snapshot ?? {
      purchases: parts ? this.store.readPurchases(organizationId) : null,
      issuances: insurance ? this.store.readIssuances(organizationId) : null,
      refunds: parts && this.store.readRefunds ? this.store.readRefunds(organizationId) : null,
    };
    const purchaseBytes = parts ? source.purchases : null;
    const issuanceBytes = insurance ? source.issuances : null;
    const refundBytes = parts && 'refunds' in source ? source.refunds : null;
    if (purchaseBytes === undefined || issuanceBytes === undefined || refundBytes === undefined)
      return null;
    const held = refundBytes === null ? null : heldRefunds.parse(decode(refundBytes));
    if (
      held &&
      (held.provinceId !== provinceId ||
        held.refunds.some((refund) => refund.organizationId !== organizationId))
    )
      return null;
    const refunds = held?.refunds ?? [];
    const purchases =
      purchaseBytes === null ? null : completedPurchases.parse(decode(purchaseBytes));
    const issuances =
      issuanceBytes === null ? null : completedIssuances.parse(decode(issuanceBytes));
    if (
      (purchases &&
        (purchases.provinceId !== provinceId ||
          purchases.checkpoint.organizationId !== organizationId)) ||
      (issuances &&
        (issuances.provinceId !== provinceId ||
          issuances.checkpoint.organizationId !== organizationId))
    )
      return null;
    const matches = (current: PostingSnapshot): boolean =>
      (!parts ||
        (current.purchases === purchaseBytes && (current.refunds ?? null) === refundBytes)) &&
      (!insurance || current.issuances === issuanceBytes);
    return {
      parts,
      insurance,
      purchases,
      issuances,
      purchaseBytes,
      issuanceBytes,
      refunds,
      refundBytes,
      matches,
    };
  }

  /** Refuse an empty or stale live store before dispatch. Commit both
   * histories together with any change to pending work. */
  #preparePostings(saved: ScopedHead, recovery: RewardFixtureRecovery): Persist | null {
    const histories = this.#histories(saved);
    if (!histories) return null;
    const { parts, insurance, purchases, issuances, purchaseBytes, issuanceBytes } = histories;
    const arrivals = 'batch' in saved ? saved.batch.purchases : [];
    const known = purchases?.bindings ?? {};
    const bindings = bindPurchaseEvents(known, arrivals);
    if (!bindings) return null;
    const { provinceId } = saved;
    const { organizationId } = 'batch' in saved ? saved.batch : saved.checkpoint;
    const scope = { organizationId };
    const { refunds, refundBytes } = histories;
    if (refunds.length && !recovery.restoreRefunds(organizationId, refunds)) return null;
    let expectedRefunds = refundBytes;
    let previousPurchases: unknown = purchases?.checkpoint;
    let previousIssuances: unknown = issuances?.checkpoint;
    let expectedPurchases = purchaseBytes;
    let expectedIssuances = issuanceBytes;
    const collect = () => {
      const purchase = parts ? recovery.purchaseCheckpoint(scope, previousPurchases) : null;
      const issuance = insurance
        ? recovery.issuanceCheckpoint(scope, provinceId, previousIssuances)
        : null;
      if ((parts && !purchase) || (insurance && !issuance)) return null;
      return { purchase, issuance };
    };
    if (!collect()) return null;
    if (
      'batch' in saved &&
      saved.evidence &&
      recovery.deliveryEvidence(saved.batch, saved.cutoff, this.env, saved.evidence)?.digest !==
        saved.evidence.digest
    )
      return null;
    const serialize = (checkpoint: unknown) => postingRecord(provinceId, checkpoint);
    const reconcile =
      (claim: string): ReconcileRevocations =>
      (snapshot, head) => {
        const winner = this.#postingHistories(organizationId, provinceId, snapshot);
        if (!winner?.insurance) return null;
        const current = head && this.#parse(organizationId, head);
        if (head && !current) return null;
        // An arrival can replace the revision without consuming the page.
        // Leave both histories together for that same scan to retry.
        if (current && 'checkpoint' in current && winner.issuanceBytes === expectedIssuances) {
          const prior = this.#parse(organizationId, claim);
          if (
            prior &&
            'checkpoint' in prior &&
            prior.checkpoint.evidence.digest === current.checkpoint.evidence.digest &&
            current.queued.length > prior.queued.length
          )
            return null;
        }
        const merged = recovery.reconcileRevocations(
          scope,
          provinceId,
          previousIssuances,
          winner.issuances?.checkpoint ?? { organizationId, awards: [], retained: [] },
          new Date('batch' in saved ? saved.cutoff : saved.checkpoint.cutoff),
          current && 'checkpoint' in current ? current.checkpoint : undefined,
          winner.purchases?.checkpoint,
        );
        if (!merged) return null;
        const issuances = serialize(merged.issuances);
        if (!current || !merged.scan) return { issuances };
        const replacePending = pendingRecord(
          provinceId,
          { checkpoint: merged.scan },
          current.queued,
        );
        return replacePending ? { issuances, replacePending } : null;
      };
    const allowed = (): boolean => {
      const profile = this.env.RASTA_PROVINCE_PROFILE;
      return (
        this.#allowed(organizationId) &&
        profile.provinceId === provinceId &&
        moduleSelected(profile, 'parts') === parts &&
        moduleSelected(profile, 'insurance') === insurance
      );
    };
    return (pending, { promotion, ...change } = {}, confirmedPurchases = arrivals.length) => {
      if (!allowed()) return false;
      const current = collect();
      if (!current) return false;
      const { purchase, issuance } = current;
      // On a retry only the confirmed prefix leaves the pending record.
      const confirmed =
        confirmedPurchases === arrivals.length
          ? bindings
          : bindPurchaseEvents(known, arrivals.slice(0, confirmedPurchases));
      if (!confirmed) return false;
      const purchaseRecord =
        purchase && (purchase.postings.length || purchase.excluded?.length)
          ? postingRecord(provinceId, purchase, confirmed)
          : null;
      const nextRefunds = refundRecord(provinceId, refunds, purchase?.excluded);
      const issuanceRecord =
        issuance &&
        (issuance.awards.length || issuance.retained.length || issuance.excluded?.length)
          ? serialize(issuance)
          : null;
      if (
        (purchaseRecord && Buffer.byteLength(purchaseRecord) > maxPendingFixtureBytes) ||
        (issuanceRecord && Buffer.byteLength(issuanceRecord) > maxPendingFixtureBytes)
      )
        return false;
      // The promoted delivery has a fresh ID. Confirm its entire revision and
      // posting bytes before continuing without a second write.
      const confirmPromotion = (): boolean => {
        if (!promotion || !pending || !change.replacePending || !allowed()) return false;
        assertWorkerActive();
        const committed = this.store.confirmPromotion?.(
          organizationId,
          pending,
          change.replacePending,
          (snapshot) =>
            (!parts ||
              (snapshot.purchases === purchaseRecord &&
                ('refunds' in snapshot ? snapshot.refunds : null) === nextRefunds)) &&
            (!insurance || snapshot.issuances === issuanceRecord),
        );
        assertWorkerActive();
        return committed === true && allowed();
      };
      let written: boolean;
      try {
        written = this.store.savePostings(organizationId, pending, {
          ...change,
          ...(parts && { purchases: { expected: expectedPurchases, record: purchaseRecord } }),
          ...(parts &&
            this.store.readRefunds && {
              refunds: { expected: expectedRefunds, record: nextRefunds },
            }),
          ...(insurance && { issuances: { expected: expectedIssuances, record: issuanceRecord } }),
        });
      } catch (error) {
        if (!confirmPromotion()) throw error;
        written = true;
      }
      if (!written && !confirmPromotion()) {
        // A verified revocation outlives the lost claim. The worker must
        // still stop: it cannot acknowledge, promote or advance a stale head.
        if (pending && issuanceRecord && issuanceRecord !== expectedIssuances) {
          this.store.saveRevocations?.(organizationId, pending, reconcile(pending));
        }
        return false;
      }
      previousPurchases = purchase;
      expectedRefunds = nextRefunds;
      previousIssuances = issuance;
      expectedPurchases = purchaseRecord;
      expectedIssuances = issuanceRecord;
      return true;
    };
  }

  /** One atomic append per arrival. No owner reads or awards until resume. */
  stage(input: unknown, asOf: Date): boolean {
    const cutoff = z.date().safeParse(asOf).data?.getTime();
    const batch = stagedSignals.safeParse(input).data;
    const profile = this.env.RASTA_PROVINCE_PROFILE;
    if (
      cutoff === undefined ||
      !batch ||
      !this.#allowed(batch.organizationId) ||
      !admitted(batch, profile)
    )
      return false;
    const { organizationId } = batch;
    try {
      const current = this.store.read(organizationId);
      const saved = current === null ? undefined : this.#parse(organizationId, current);
      if (saved === null) return false;
      const { provinceId } = profile;
      const histories = this.#histories(saved ?? { provinceId, batch, cutoff });
      if (!histories) return false;
      const { parts, insurance, purchases, issuances, purchaseBytes, issuanceBytes } = histories;
      if (!saved && !purchases && !issuances) {
        // Preserve the initial delivery exactly, including pinned retries.
        const record = pendingRecord(provinceId, { batch, cutoff });
        return (
          !!record &&
          this.store.create(organizationId, record, { purchases: parts, issuances: insurance })
        );
      }
      const outstanding = saved?.queued.map((delivery) => delivery.batch) ?? [];
      if (saved && 'batch' in saved) outstanding.unshift(saved.batch);
      const fresh = distinctSignals(batch, outstanding, {
        bindings: purchases?.bindings ?? {},
        purchases: purchases ? purchaseSettlements(purchases.checkpoint) : [],
        issuances: issuances
          ? [
              ...issuances.checkpoint.awards.map(({ grant }) => grant.issuanceId),
              ...issuances.checkpoint.retained.map(({ issuanceId }) => issuanceId),
              ...(issuances.checkpoint.excluded ?? []).map(({ issuanceId }) => issuanceId),
            ]
          : [],
      });
      if (!fresh) return false;
      const delivery = { batch: fresh, cutoff };
      const record = saved
        ? pendingRecord(provinceId, saved, [...saved.queued, delivery])
        : pendingRecord(provinceId, delivery);
      if (
        !record ||
        (saved && Buffer.byteLength(record) + checkpointReserveBytes > maxPendingFixtureBytes)
      )
        return false;
      // Compare both histories even if another delivery has already drained
      // and the pending slot is idle again.
      return this.store.savePostings(organizationId, current, {
        replacePending: record,
        ...(parts && { purchases: { expected: purchaseBytes, record: purchaseBytes } }),
        ...(insurance && { issuances: { expected: issuanceBytes, record: issuanceBytes } }),
      });
    } catch {
      return false;
    }
  }

  #load(scope: unknown): Saved | null {
    const tenant = tenantScope.safeParse(scope).data;
    if (!tenant || !this.#allowed(tenant.organizationId)) return null;
    const { organizationId } = tenant;
    const record = this.store.read(organizationId);
    return record ? this.#parse(organizationId, record) : null;
  }

  /** Check a scoped storage snapshot without claiming, advancing or exposing its head.
   * run() still reads the current revision and verifies posting histories itself. */
  acceptsPending(organizationId: string, record: string): boolean {
    try {
      return this.#allowed(organizationId) && this.#parse(organizationId, record) !== null;
    } catch {
      return false;
    }
  }

  /** Exclusions and retained issuance signals alone have no grant to compensate. Validate
   * enabled histories from the same authorized row before calling restore. */
  acceptsPostings(organizationId: string, snapshot: PostingSnapshot): boolean {
    try {
      if (!this.#allowed(organizationId)) return false;
      const { provinceId } = this.env.RASTA_PROVINCE_PROFILE;
      const histories = this.#postingHistories(organizationId, provinceId, snapshot);
      return !!(
        histories?.purchases?.checkpoint.postings.length ||
        histories?.issuances?.checkpoint.awards.length
      );
    } catch {
      return false;
    }
  }

  #parse(organizationId: string, record: string): Saved | null {
    const saved = savedRecord.safeParse(decode(record)).data;
    const profile = this.env.RASTA_PROVINCE_PROFILE;
    if (!saved || saved.provinceId !== profile.provinceId) return null;
    const queued = (saved.queued ?? []).map(restoreDelivery);
    const head =
      'batch' in saved
        ? { ...restoreDelivery(saved), evidence: saved.evidence }
        : { checkpoint: saved.checkpoint };
    const batches = queued.map((delivery) => delivery.batch);
    if ('batch' in head) batches.unshift(head.batch);
    const { evidence } = 'batch' in saved ? saved : saved.checkpoint;
    if (
      ('checkpoint' in saved && saved.checkpoint.organizationId !== organizationId) ||
      (evidence && evidence.purchases !== null && !moduleSelected(profile, 'parts')) ||
      (evidence && evidence.issuances !== null && !moduleSelected(profile, 'insurance')) ||
      !withinSignalLimits(batches) ||
      batches.some((batch) => batch.organizationId !== organizationId || !admitted(batch, profile))
    )
      return null;
    return { ...head, provinceId: saved.provinceId, record, queued };
  }

  /** Advance the two streams together with the postings that justify the
   * advance. Keep the original revision if neither stream made progress. */
  #persistDelivery(
    saved: Saved & PendingDelivery,
    delivery: Replay,
    recovery: RewardFixtureRecovery,
    persist: Persist,
  ): boolean {
    const batch = remainingSignals(saved.batch, delivery);
    const confirmedPurchases = saved.batch.purchases.length - batch.purchases.length;
    if (!confirmedPurchases && batch.issuances.length === saved.batch.issuances.length)
      return persist(saved.record, undefined, confirmedPurchases);
    const { cutoff, provinceId } = saved;
    const evidence = recovery.deliveryEvidence(batch, cutoff, this.env);
    if (!evidence) return false;
    const record = pendingRecord(provinceId, { batch, cutoff, evidence }, saved.queued);
    return !!record && persist(saved.record, { replacePending: record }, confirmedPurchases);
  }

  /** Clear or promote the head in the same write as its final histories.
   * Only the exact committed successor may continue within the current run. */
  #finish(
    saved: Saved,
    expected: string,
    recovery: RewardFixtureRecovery,
    persist: Persist,
    transferPurchases = false,
  ): { promoted: string | null } | null {
    const [next, ...remaining] = saved.queued;
    if (!next)
      return !transferPurchases && persist(expected, { clearPending: true })
        ? { promoted: null }
        : null;
    // Every promoted head scans the tenant's complete purchase history.
    // Persist an explicit limit so delivery-only resume cannot drop that duty.
    const batch =
      transferPurchases && next.batch.purchaseLimit === undefined
        ? { ...next.batch, purchaseLimit: purchaseHistoryDefaultLimit }
        : next.batch;
    const evidence = recovery.deliveryEvidence(batch, next.cutoff, this.env);
    if (!evidence || (transferPurchases && evidence.purchases === null)) return null;
    const record = pendingRecord(saved.provinceId, { ...next, batch, evidence }, remaining);
    return record && persist(expected, { replacePending: record, promotion: true })
      ? { promoted: record }
      : null;
  }

  /** Delivery-only compatibility path. Explicit scan limits require run(). */
  async resume(
    scope: unknown,
    recovery: RewardFixtureRecovery,
  ): Promise<(Replay & { acknowledged: boolean; queued?: number }) | null> {
    try {
      const saved = this.#load(scope);
      if (!saved || !('batch' in saved)) return null;
      const { batch, cutoff, record } = saved;
      if (batch.purchaseLimit !== undefined || batch.issuanceLimit !== undefined) return null;
      const persist = this.#preparePostings(saved, recovery);
      if (!persist) return null;
      const result = await recovery.replayRetained(batch, new Date(cutoff), this.env);
      if (!result || !this.#allowed(batch.organizationId)) return null;
      const savedProgress = result.retry
        ? this.#persistDelivery(saved, result, recovery, persist)
        : this.#finish(saved, record, recovery, persist) !== null;
      return {
        ...result,
        acknowledged: savedProgress && !result.retry,
        ...(savedProgress && saved.queued.length && { queued: saved.queued.length }),
      };
    } catch {
      // A lost reply can follow a commit. Never infer success or expose private data.
      return null;
    }
  }

  /** After the queue drains, pin a new scan without replaying any grants.
   * A concurrent arrival or history change wins. Use run() for page budgets. */
  startScan(input: unknown, asOf: Date, recovery: RewardFixtureRecovery): boolean {
    try {
      const checkpoint = recovery.startScan(input, asOf, this.env);
      if (!checkpoint || !this.#allowed(checkpoint.organizationId)) return false;
      const { provinceId } = this.env.RASTA_PROVINCE_PROFILE;
      const record = pendingRecord(provinceId, { checkpoint });
      if (!record) return false;
      const persist = this.#preparePostings({ provinceId, checkpoint }, recovery);
      return !!persist && persist(null, { replacePending: record });
    } catch {
      return false;
    }
  }

  /** Explicit local recovery only. Replace the exact interrupted scan and
   * its histories together. The next run starts at page one without delivery. */
  restartScan(scope: unknown, recovery: RewardFixtureRecovery): boolean {
    try {
      const saved = this.#load(scope);
      if (!saved || !('checkpoint' in saved)) return false;
      const { organizationId } = saved.checkpoint;
      const persist = this.#preparePostings(saved, recovery);
      if (!persist) return false;
      const checkpoint = recovery.restartScan({ organizationId }, saved.checkpoint);
      if (!checkpoint || checkpoint.organizationId !== organizationId) return false;
      const record = pendingRecord(saved.provinceId, { checkpoint }, saved.queued);
      return !!record && persist(saved.record, { replacePending: record });
    } catch {
      // Keep the previous revision private and available for a later retry.
      return false;
    }
  }

  async #runHead(
    saved: Saved,
    recovery: RewardFixtureRecovery,
    remaining: number,
  ): Promise<{ result: HeadRun; promoted: string | null } | null> {
    const { provinceId, queued } = saved;
    const { organizationId } = 'batch' in saved ? saved.batch : saved.checkpoint;
    const persist = this.#preparePostings(saved, recovery);
    if (!persist) return null;
    let expected = saved.record;
    let promoted: string | null = null;
    const save: SaveProgress = (next, deferredOnly) => {
      if (
        !this.#allowed(organizationId) ||
        this.env.RASTA_PROVINCE_PROFILE.provinceId !== provinceId
      )
        return false;
      const transfer = deferredOnly === true && queued.length > 0;
      if (!next || transfer) {
        const finished = this.#finish(saved, expected, recovery, persist, transfer);
        if (!finished) return false;
        promoted = finished.promoted;
        return transfer ? 'TRANSFERRED' : true;
      }
      const checkpoint = recovery.checkpoint(next);
      if (!checkpoint || checkpoint.organizationId !== organizationId) return false;
      const record = pendingRecord(provinceId, { checkpoint }, queued);
      if (!record || !persist(expected, { replacePending: record })) return false;
      expected = record;
      return true;
    };
    if ('batch' in saved) {
      const result = await recovery.runRetained(
        saved.batch,
        new Date(saved.cutoff),
        remaining,
        this.env,
        save,
      );
      if (
        result?.delivery.retry &&
        !this.#persistDelivery(saved, result.delivery, recovery, persist)
      )
        return null;
      return result && { result, promoted };
    }

    const next = recovery.restore({ organizationId }, saved.checkpoint);
    if (!next) return null;
    const scan = await recovery.runTenant(next, new Date(saved.checkpoint.cutoff), remaining, save);
    return scan && { result: { delivery: null, scan }, promoted };
  }

  /** Share maxPages across the resumed scan and FIFO promotions. Each head
   * keeps its own cutoff and limits. Earlier results are in completed, the
   * last attempted head is at the top level and queued counts those after it,
   * including a promotion committed on the last available page. */
  async run(
    scope: unknown,
    recovery: RewardFixtureRecovery,
    maxPages: number,
  ): Promise<JournalRun | null> {
    try {
      let remaining = pageBudget.safeParse(maxPages).data;
      if (!remaining) return null;
      let saved = this.#load(scope);
      if (!saved) return null;
      const { organizationId } = 'batch' in saved ? saved.batch : saved.checkpoint;
      const completed: CompletedHead[] = [];
      for (;;) {
        const head = await this.#runHead(saved, recovery, remaining);
        if (!head) return null;
        const { result, promoted } = head;
        const { delivery, scan } = result;
        remaining -= scan?.pages.length ?? 0;
        if (!promoted || remaining <= 0 || scan?.stopReason !== 'EXHAUSTED') {
          return {
            ...result,
            ...(completed.length && { completed }),
            ...(saved.queued.length && { queued: saved.queued.length }),
          };
        }
        completed.push({ delivery, scan });
        saved = this.#load({ organizationId });
        if (saved?.record !== promoted) return null;
      }
    } catch {
      // Retain the last durable position without exposing storage or owner details.
      return null;
    }
  }
}
