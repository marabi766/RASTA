import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { EconomicEnv } from '../config/env';
import { moduleSelected } from '../config/province-profile';
import {
  type RewardFixtureRecovery,
  retainedSignals,
  storedSignals,
  tenantScope,
} from './fixture-recovery';
import { matchesCompletion } from './purchase-dispatcher';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';

/** Trusted temporary fixture storage only. One pending record per tenant.
 * Writes must be atomic. Replace and remove compare the exact original
 * bytes. The local adapter lives in test/reward-pending-store.fixture.ts.
 * Never attach a production store or accept external input. */
export interface PendingFixtureStore {
  read(organizationId: string): string | null;
  create(organizationId: string, record: string): boolean;
  replace(organizationId: string, expected: string, record: string): boolean;
  remove(organizationId: string, expected: string): boolean;
}

type FixtureEnv = Pick<EconomicEnv, 'NODE_ENV' | 'RASTA_PROVINCE_PROFILE'>;
type Signals = z.infer<typeof retainedSignals>;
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
});

// Detect accidental corruption, including well-formed changes to the cutoff.
// This checksum does not authenticate a store.
function encode(body: string): string {
  return createHash('sha256').update(body).digest('hex') + '\n' + body;
}

function admitted(batch: Signals, profile: FixtureEnv['RASTA_PROVINCE_PROFILE']): boolean {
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

  /** No owner reads or awards until the caller resumes a saved batch. */
  stage(input: unknown, asOf: Date): boolean {
    const cutoff = z.date().safeParse(asOf).data?.getTime();
    const batch = retainedSignals.safeParse(input).data;
    const profile = this.env.RASTA_PROVINCE_PROFILE;
    if (
      cutoff === undefined ||
      !batch ||
      !this.#allowed(batch.organizationId) ||
      !admitted(batch, profile)
    )
      return false;
    const record = encode(
      JSON.stringify({
        version,
        deliveryId: randomUUID(),
        provinceId: profile.provinceId,
        cutoff,
        batch,
      }),
    );
    if (Buffer.byteLength(record) > maxPendingFixtureBytes) return false;
    try {
      return this.store.create(batch.organizationId, record);
    } catch {
      return false;
    }
  }

  async resume(
    scope: unknown,
    recovery: RewardFixtureRecovery,
  ): Promise<(Replay & { acknowledged: boolean }) | null> {
    const tenant = tenantScope.safeParse(scope).data;
    if (!tenant || !this.#allowed(tenant.organizationId)) return null;
    const { organizationId } = tenant;
    try {
      const record = this.store.read(organizationId);
      if (!record || Buffer.byteLength(record) > maxPendingFixtureBytes) return null;
      const body = record.slice(record.indexOf('\n') + 1);
      if (encode(body) !== record) return null;
      const saved = pending.safeParse(JSON.parse(body)).data;
      const profile = this.env.RASTA_PROVINCE_PROFILE;
      if (
        !saved ||
        saved.provinceId !== profile.provinceId ||
        saved.batch.organizationId !== organizationId
      )
        return null;

      const batch = retainedSignals.safeParse({
        ...saved.batch,
        purchases: saved.batch.purchases.map((record) => ({
          ...record,
          createdAt: new Date(record.createdAt),
        })),
      }).data;
      if (!batch || !admitted(batch, profile)) return null;
      const result = await recovery.replayRetained(batch, new Date(saved.cutoff), this.env);
      if (!result || !this.#allowed(organizationId)) return null;
      const acknowledged = !result.retry && this.store.remove(organizationId, record);
      return { ...result, acknowledged };
    } catch {
      // Storage and parse errors can contain private fixture data. Leave pending.
      return null;
    }
  }
}
