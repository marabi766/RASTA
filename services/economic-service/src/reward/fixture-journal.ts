import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { EconomicEnv } from '../config/env';
import { moduleSelected } from '../config/province-profile';
import {
  admitted,
  recoveryCheckpoint,
  remainingSignals,
  type RecoveryRun,
  type RewardFixtureRecovery,
  type SaveProgress,
  stagedSignals,
  storedSignals,
  tenantScope,
} from './fixture-recovery';
import { IssuancePostingFixtureStore } from './issuance-posting-simulation';
import { PurchasePostingFixtureStore } from './purchase-posting-simulation';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import type { ReversalReader } from './purchase-reversal-simulation';

type PostingChange = { expected: string | null; record: string | null };

/** Trusted temporary fixture storage only. One pending record per tenant.
 * Writes must be atomic. Replace and remove compare the exact original
 * bytes. Opt in locally with openPendingFixtureStore from ./fixture-store.
 * Never attach a production store or accept external input. */
export interface PendingFixtureStore {
  read(organizationId: string): string | null;
  create(organizationId: string, record: string): boolean;
  replace(organizationId: string, expected: string, record: string): boolean;
  remove(organizationId: string, expected: string): boolean;
  /** null means no history. An unreadable store returns undefined. */
  readPurchases(organizationId: string): string | null | undefined;
  readIssuances(organizationId: string): string | null | undefined;
  /** Compare the pending revision and all enabled histories in one write.
   * Omit disabled streams. A null record can only confirm an empty history.
   * Partial deliveries and scan restarts replace pending in that same write. */
  savePostings(
    organizationId: string,
    pending: string,
    changes: { purchases?: PostingChange; issuances?: PostingChange; replacePending?: string },
  ): boolean;
}

type FixtureEnv = Pick<EconomicEnv, 'NODE_ENV' | 'RASTA_PROVINCE_PROFILE'>;
type Replay = NonNullable<Awaited<ReturnType<RewardFixtureRecovery['replayRetained']>>>;
const version = 1;
export const maxPendingFixtureBytes = 1024 * 1024;
const pending = z.strictObject({
  version: z.literal(version),
  deliveryId: z.uuidv4(),
  provinceId: z.string().min(1),
  cutoff: z
    .number()
    .int()
    .refine((value) => Number.isFinite(new Date(value).getTime())),
  batch: storedSignals,
  evidence: recoveryCheckpoint.shape.evidence.optional(),
});
// The scan record has no delivery payload. A fresh revision distinguishes
// repeated retries at an identical cursor from an older writer's snapshot.
const scanning = z.strictObject({
  version: z.literal(version),
  revisionId: z.uuidv4(),
  provinceId: z.string().min(1),
  checkpoint: recoveryCheckpoint,
});
const savedRecord = z.union([pending, scanning]);
const completedPurchases = z.strictObject({
  version: z.literal(version),
  provinceId: z.string().min(1),
  checkpoint: tenantScope.extend({ postings: z.array(z.unknown()).nonempty() }),
});
const completedIssuances = completedPurchases.extend({
  checkpoint: tenantScope
    .extend({ awards: z.array(z.unknown()), retained: z.array(z.unknown()) })
    .refine(({ awards, retained }) => awards.length > 0 || retained.length > 0),
});
type PendingDelivery = {
  batch: z.infer<typeof stagedSignals>;
  cutoff: number;
  evidence?: z.infer<typeof recoveryCheckpoint>['evidence'] | undefined;
};
type Persist = (pending: string, replacePending?: string) => boolean;
type Saved = { record: string; provinceId: string } & (
  PendingDelivery | { checkpoint: z.infer<typeof recoveryCheckpoint> }
);
type JournalRun =
  { delivery: Replay; scan: RecoveryRun | null } | { delivery: null; scan: RecoveryRun };

// Detect accidental corruption, including well-formed changes to the cutoff.
// This checksum does not authenticate a store.
function encode(body: string): string {
  return createHash('sha256').update(body).digest('hex') + '\n' + body;
}

function deliveryRecord(
  provinceId: string,
  { batch, cutoff, evidence }: PendingDelivery,
): string | null {
  const record = encode(
    JSON.stringify({ version, deliveryId: randomUUID(), provinceId, cutoff, batch, evidence }),
  );
  return Buffer.byteLength(record) <= maxPendingFixtureBytes ? record : null;
}

function scanRecord(
  provinceId: string,
  checkpoint: z.infer<typeof recoveryCheckpoint>,
): string | null {
  const record = encode(
    JSON.stringify({ version, revisionId: randomUUID(), provinceId, checkpoint }),
  );
  return Buffer.byteLength(record) <= maxPendingFixtureBytes ? record : null;
}

function decode(record: string): unknown {
  if (!record || Buffer.byteLength(record) > maxPendingFixtureBytes) return null;
  const body = record.slice(record.indexOf('\n') + 1);
  return encode(body) === record ? JSON.parse(body) : null;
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

  /** Rebuild privately with the caller's owner and cutoff, even after acknowledgement. */
  restoreIssuances(
    scope: unknown,
    owner: IssuancePostingFixtureStore['owner'],
    asOf: Date,
    resolveFixture?: ConstructorParameters<typeof IssuancePostingFixtureStore>[1],
  ): IssuancePostingFixtureStore | null {
    try {
      const tenant = tenantScope.safeParse(scope).data;
      const profile = this.env.RASTA_PROVINCE_PROFILE;
      if (!tenant || !this.#allowed(tenant.organizationId) || !moduleSelected(profile, 'insurance'))
        return null;
      const record = this.store.readIssuances(tenant.organizationId);
      if (!record) return null;
      const saved = completedIssuances.safeParse(decode(record)).data;
      if (!saved || saved.provinceId !== profile.provinceId) return null;
      const restored = IssuancePostingFixtureStore.restore(
        owner,
        tenant,
        saved.checkpoint,
        asOf,
        resolveFixture,
      );
      return restored?.matchesProvince(profile.provinceId) ? restored : null;
    } catch {
      return null;
    }
  }

  /** Refuse an empty or stale live store before dispatch. Commit both
   * histories together before advancing or clearing pending work. */
  #preparePostings(saved: Saved, recovery: RewardFixtureRecovery): Persist | null {
    const { provinceId } = saved;
    const { organizationId } = 'batch' in saved ? saved.batch : saved.checkpoint;
    const minimum = 'batch' in saved ? saved.evidence : saved.checkpoint.evidence;
    const scope = { organizationId };
    const parts = moduleSelected(this.env.RASTA_PROVINCE_PROFILE, 'parts');
    const insurance = moduleSelected(this.env.RASTA_PROVINCE_PROFILE, 'insurance');
    const purchaseBytes = parts ? this.store.readPurchases(organizationId) : null;
    const issuanceBytes = insurance ? this.store.readIssuances(organizationId) : null;
    if (purchaseBytes === undefined || issuanceBytes === undefined) return null;
    const purchases =
      purchaseBytes === null ? null : completedPurchases.parse(decode(purchaseBytes));
    const issuances =
      issuanceBytes === null ? null : completedIssuances.parse(decode(issuanceBytes));
    if (
      (purchases && purchases.provinceId !== provinceId) ||
      (issuances && issuances.provinceId !== provinceId) ||
      (purchases?.checkpoint.postings.length ?? 0) < (minimum?.purchases ?? 0) ||
      (issuances?.checkpoint.awards.length ?? 0) < (minimum?.issuances ?? 0)
    )
      return null;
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
    const serialize = (checkpoint: unknown) =>
      encode(JSON.stringify({ version, provinceId, checkpoint }));
    return (pending, replacePending) => {
      const profile = this.env.RASTA_PROVINCE_PROFILE;
      if (
        !this.#allowed(organizationId) ||
        profile.provinceId !== provinceId ||
        moduleSelected(profile, 'parts') !== parts ||
        moduleSelected(profile, 'insurance') !== insurance
      )
        return false;
      const current = collect();
      if (!current) return false;
      const { purchase, issuance } = current;
      const purchaseRecord = purchase?.postings.length ? serialize(purchase) : null;
      const issuanceRecord =
        issuance && (issuance.awards.length || issuance.retained.length)
          ? serialize(issuance)
          : null;
      if (
        (purchaseRecord && Buffer.byteLength(purchaseRecord) > maxPendingFixtureBytes) ||
        (issuanceRecord && Buffer.byteLength(issuanceRecord) > maxPendingFixtureBytes) ||
        !this.store.savePostings(organizationId, pending, {
          ...(replacePending !== undefined && { replacePending }),
          ...(parts && { purchases: { expected: expectedPurchases, record: purchaseRecord } }),
          ...(insurance && { issuances: { expected: expectedIssuances, record: issuanceRecord } }),
        })
      )
        return false;
      previousPurchases = purchase;
      previousIssuances = issuance;
      expectedPurchases = purchaseRecord;
      expectedIssuances = issuanceRecord;
      return true;
    };
  }

  /** No owner reads or awards until the caller resumes a saved batch. */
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
    const record = deliveryRecord(profile.provinceId, { batch, cutoff });
    if (!record) return false;
    try {
      return this.store.create(batch.organizationId, record);
    } catch {
      return false;
    }
  }

  #load(scope: unknown): Saved | null {
    const tenant = tenantScope.safeParse(scope).data;
    if (!tenant || !this.#allowed(tenant.organizationId)) return null;
    const { organizationId } = tenant;
    const record = this.store.read(organizationId);
    if (!record) return null;
    const saved = savedRecord.safeParse(decode(record)).data;
    const profile = this.env.RASTA_PROVINCE_PROFILE;
    if (!saved || saved.provinceId !== profile.provinceId) return null;
    if ('checkpoint' in saved) {
      const checkpoint = saved.checkpoint;
      if (
        checkpoint.organizationId !== organizationId ||
        (checkpoint.evidence.purchases !== null && !moduleSelected(profile, 'parts')) ||
        (checkpoint.evidence.issuances !== null && !moduleSelected(profile, 'insurance'))
      )
        return null;
      return { ...saved, record };
    }
    if (saved.batch.organizationId !== organizationId) return null;
    const batch = stagedSignals.safeParse({
      ...saved.batch,
      purchases: saved.batch.purchases.map((purchase) => ({
        ...purchase,
        createdAt: new Date(purchase.createdAt),
      })),
    }).data;
    if (!batch || !admitted(batch, profile)) return null;
    return { ...saved, batch, record };
  }

  /** Advance the two streams together with the postings that justify the
   * advance. Keep the original revision if neither stream made progress. */
  #persistDelivery(
    saved: Saved & PendingDelivery,
    delivery: Replay,
    recovery: RewardFixtureRecovery,
    persist: Persist,
  ): boolean {
    if (!delivery.retry) return persist(saved.record);
    const batch = remainingSignals(saved.batch, delivery);
    if (
      batch.purchases.length === saved.batch.purchases.length &&
      batch.issuances.length === saved.batch.issuances.length
    )
      return persist(saved.record);
    const { cutoff, provinceId } = saved;
    const evidence = recovery.deliveryEvidence(batch, cutoff, this.env);
    if (!evidence) return false;
    const record = deliveryRecord(provinceId, { batch, cutoff, evidence });
    return !!record && persist(saved.record, record);
  }

  /** Delivery-only compatibility path. Explicit scan limits require run(). */
  async resume(
    scope: unknown,
    recovery: RewardFixtureRecovery,
  ): Promise<(Replay & { acknowledged: boolean }) | null> {
    try {
      const saved = this.#load(scope);
      if (!saved || !('batch' in saved)) return null;
      const { batch, cutoff, record } = saved;
      if (batch.purchaseLimit !== undefined || batch.issuanceLimit !== undefined) return null;
      const persist = this.#preparePostings(saved, recovery);
      if (!persist) return null;
      const result = await recovery.replayRetained(batch, new Date(cutoff), this.env);
      if (!result || !this.#allowed(batch.organizationId)) return null;
      const acknowledged =
        this.#persistDelivery(saved, result, recovery, persist) &&
        !result.retry &&
        this.store.remove(batch.organizationId, record);
      return { ...result, acknowledged };
    } catch {
      // Storage and parse errors can contain private fixture data. Leave pending.
      return null;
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
      const record = scanRecord(saved.provinceId, checkpoint);
      return !!record && persist(saved.record, record);
    } catch {
      // Keep the previous revision private and available for a later retry.
      return false;
    }
  }

  /** Deliver a staged batch, then scan at most maxPages. A resume reads
   * only the remaining streams at the original cutoff. Keep the last
   * committed record on errors, and clear it only after exhaustion. */
  async run(
    scope: unknown,
    recovery: RewardFixtureRecovery,
    maxPages: number,
  ): Promise<JournalRun | null> {
    try {
      const saved = this.#load(scope);
      if (!saved) return null;
      const { provinceId } = saved;
      const { organizationId } = 'batch' in saved ? saved.batch : saved.checkpoint;
      const persist = this.#preparePostings(saved, recovery);
      if (!persist) return null;
      let expected = saved.record;
      const save: SaveProgress = (next) => {
        if (
          !this.#allowed(organizationId) ||
          this.env.RASTA_PROVINCE_PROFILE.provinceId !== provinceId
        )
          return false;
        if (!next) return persist(expected) && this.store.remove(organizationId, expected);
        const checkpoint = recovery.checkpoint(next);
        if (!checkpoint || checkpoint.organizationId !== organizationId) return false;
        const record = scanRecord(provinceId, checkpoint);
        if (!record || !persist(expected) || !this.store.replace(organizationId, expected, record))
          return false;
        expected = record;
        return true;
      };
      if ('batch' in saved) {
        const result = await recovery.runRetained(
          saved.batch,
          new Date(saved.cutoff),
          maxPages,
          this.env,
          save,
        );
        if (
          result?.delivery.retry &&
          !this.#persistDelivery(saved, result.delivery, recovery, persist)
        )
          return null;
        return result;
      }

      const next = recovery.restore({ organizationId }, saved.checkpoint);
      if (!next) return null;
      const scan = await recovery.runTenant(
        next,
        new Date(saved.checkpoint.cutoff),
        maxPages,
        save,
      );
      return scan && { delivery: null, scan };
    } catch {
      // Retain the last durable position without exposing storage or owner details.
      return null;
    }
  }
}
