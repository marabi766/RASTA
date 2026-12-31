import { createHmac } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { Counter, registry } from '@rasta/observability';
import request from 'supertest';
import {
  AllExceptionsFilter,
  RolesGuard,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import {
  insuranceComparisonSchema,
  type InsuranceWindow,
} from '@rasta/contracts/dist/common/insurance-quotes';
import { AssetController } from '../asset/asset.controller';
import type { AssetRepository } from '../asset/asset.repository';
import { AssetService } from '../asset/asset.service';
import { IdempotencyStore } from '../asset/idempotency';
import { assetEnvSchema } from '../config/env';
import { ClaimService } from './claim.service';
import { createInsuranceService, InsuranceService } from './insurance.service';
import { beneficiaryReplySchema, type OfflinePolicyIssuanceSource } from './issuance-evidence';
import { insuranceSimulationBodySchema } from './new-sale-issuance';
import { insurancePolicyListSchema } from './policy-list';
import { fixtureVerification, type PolicyVerificationAdapter } from './policy-verification';
import {
  countsForCurrentOwner,
  DEFAULT_TRANSFER_INSURANCE_POLICY,
  type TransferInsurancePolicy,
} from './ownership';
import {
  FixtureInsuranceComparison,
  fixtureOffers,
  type InsuranceQuoteResponse,
  insuranceQuoteResponseSchema,
} from './insurance-quotes';
import {
  InsuranceQuoteComparison,
  type LocalInsuranceQuoteAdapters,
} from './insurance-quote-comparison';

const now = new Date('2028-02-28T23:59:59.999Z');
const expectedWindow: InsuranceWindow = {
  coverage: 'THIRD_PARTY',
  validFrom: '2028-02-29T00:00:00.000Z',
  validTo: '2029-02-28T00:00:00.000Z',
};
const unavailable = { status: 'UNAVAILABLE' };

describe('fixture comparison', () => {
  it('uses the same next UTC day and 365-day term for both samples', async () => {
    const fixtures = new FixtureInsuranceComparison();
    const result = insuranceComparisonSchema.parse(await fixtures.compare(now));
    expect(result.window).toEqual(expectedWindow);
    expect(result.offers.sampleA).toMatchObject({
      premiumMinor: '12000000',
      deductibleMinor: '2000000',
    });
    expect(result.offers.sampleB).toMatchObject({
      premiumMinor: '14000000',
      deductibleMinor: '1000000',
    });
    expect(await fixtures.compare(now)).toEqual(result);
  });

  it.each([
    { validFrom: '2028-03-01T00:00:00.000Z' },
    { validTo: '2029-03-01T00:00:00.000Z' },
    { coverage: 'LIABILITY' },
  ])('does not compare different coverage or terms %#', async (other) => {
    const quote = jest.fn(async (window: InsuranceWindow) => ({
      window: { ...window, ...other },
      offer: { status: 'AVAILABLE', currency: 'IRR', premiumMinor: '1', deductibleMinor: '0' },
    }));
    const result = await new FixtureInsuranceComparison({ quote }).compare(now);
    expect(quote).toHaveBeenCalledWith(expectedWindow);
    expect(result.offers.sampleA).toEqual(unavailable);
    expect(result.offers.sampleB.status).toBe('AVAILABLE');
  });

  it('never falls back to a price or exposes provider errors when both fail', async () => {
    const comparison = new FixtureInsuranceComparison(
      {
        quote: () => {
          throw new Error('confidential');
        },
      },
      {
        quote: (window) => ({
          window,
          offer: {
            status: 'AVAILABLE',
            currency: 'IRR',
            premiumMinor: '9223372036854775808',
            deductibleMinor: '0',
          },
        }),
      },
    );
    expect(await comparison.compare(now)).toEqual({
      source: 'FIXTURE',
      window: expectedWindow,
      offers: { sampleA: unavailable, sampleB: unavailable },
    });
  });
});

const actor: RequestContext = {
  requestId: 'req-test',
  correlationId: 'corr-test',
  startedAt: 0,
  authType: 'USER',
  userId: 'USR_A',
  roles: ['FLEET_MANAGER'],
  organizationId: 'ORG_A',
  organizationIds: ['ORG_A', 'ORG_B'],
};
const assetId = 'AST_01J00000000000000000000000';
const path = `/v1/assets/${assetId}/insurance-quotes`;
const overlapPath = path + '?includeOverlap=true';
const policy = {
  id: 'INS_01J00000000000000000000000',
  organizationId: 'ORG_A',
  assetId,
  policyNumber: 'SAMPLE-1',
  insurerName: 'نمونه',
  premiumMinor: null,
  insuredValueMinor: null,
  deletedAt: null,
  status: 'ACTIVE',
  ownershipGeneration: 2,
  coverage: 'THIRD_PARTY',
  validFrom: new Date('2027-03-01T00:00:00Z'),
  validTo: new Date('2028-03-01T00:00:00Z'),
};
const renewal = path + '?renewalPolicyId=' + policy.id;
const enabled = '{"provinceId":"sample","modules":["insurance"]}';
const findFirst = jest.fn();
const findMany = jest.fn();
function service(
  profile: string | undefined,
  warningDays = 30,
  transfer: TransferInsurancePolicy = { coveragesFollowingVehicle: [] },
  quotes?: InsuranceQuoteComparison,
  verification?: PolicyVerificationAdapter,
  issuance?: OfflinePolicyIssuanceSource,
): InsuranceService {
  const selection = assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(profile);
  const repository = {
    findById: findFirst,
    client: { asset: { findFirst }, insurancePolicy: { findMany } },
  } as unknown as AssetRepository;
  const assets = {
    policyCountsForCurrentOwner: (generation: number, row: typeof policy) =>
      countsForCurrentOwner(row, generation, transfer),
  } as unknown as AssetService;
  if (quotes)
    return new InsuranceService(repository, assets, warningDays, selection, quotes, verification);
  return createInsuranceService(
    repository,
    assets,
    { EXPIRY_WARNING_DAYS: warningDays, RASTA_PROVINCE_PROFILE: selection },
    undefined,
    undefined,
    undefined,
    undefined,
    verification,
    issuance,
  );
}

describe('asynchronous local comparisons', () => {
  const profile = assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(enabled);
  const metricName = 'rasta_asset_insurance_quote_outcomes_total';
  const timeoutMs = 100;
  const replyMs = timeoutMs - 1;
  const asset = {
    organizationId: actor.organizationId,
    status: 'ACTIVE',
    ownershipGeneration: policy.ownershipGeneration,
    policies: [policy],
    transfers: [{ id: 'first' }, { id: 'second' }],
  };
  const offer = {
    status: 'AVAILABLE',
    currency: 'IRR',
    premiumMinor: '9007199254740993',
    deductibleMinor: '0',
  };
  const renewalWindow = {
    ...expectedWindow,
    validFrom: policy.validTo.toISOString(),
    validTo: '2029-03-01T00:00:00.000Z',
  };
  const delayed = (window: InsuranceWindow): Promise<unknown> =>
    new Promise((resolve) => setTimeout(() => resolve({ window, offer }), replyMs));

  async function expectOutcomes(sampleA: string, sampleB: string): Promise<void> {
    const metric = await registry.getSingleMetric(metricName)?.get();
    expect(metric?.type).toBe('counter');
    expect(metric?.values).toHaveLength(2);
    expect(metric?.values).toContainEqual({
      labels: { slot: 'sampleA', reason: sampleA },
      value: 1,
    });
    expect(metric?.values).toContainEqual({
      labels: { slot: 'sampleB', reason: sampleB },
      value: 1,
    });
  }

  function compare(
    quotes: InsuranceQuoteComparison,
    policyId?: string,
    includeOverlap = false,
    bindOwnership = false,
  ): Promise<InsuranceQuoteResponse> {
    const insurance = service(enabled, 30, DEFAULT_TRANSFER_INSURANCE_POLICY, quotes);
    return runWithContext(actor, () =>
      insurance.compareQuotes(assetId, policyId, undefined, includeOverlap, bindOwnership),
    );
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2028-02-28T12:00:00Z') });
    registry.getSingleMetric(metricName)?.reset();
    findFirst.mockReset().mockResolvedValue(asset);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('requires both adapters when explicitly configured and respects the profile gate', () => {
    const sampleA = { quote: jest.fn() };
    // @ts-expect-error A server caller without type checks can omit a required slot.
    const incomplete: LocalInsuranceQuoteAdapters = { sampleA };
    expect(FixtureInsuranceComparison.forProfile(undefined, incomplete)).toBeUndefined();
    expect(() => FixtureInsuranceComparison.forProfile(profile, incomplete)).toThrow(
      'Invalid local quote adapter',
    );
    expect(() =>
      FixtureInsuranceComparison.forProfile(profile, { sampleA, sampleB: sampleA, timeoutMs: 0 }),
    ).toThrow('Invalid quote timeout');
    expect(sampleA.quote).not.toHaveBeenCalled();
  });

  it('binds the same adapter instance it validated even for a dynamic configuration', () => {
    const adapter = (adapterId: string) => ({
      adapterId,
      quote: jest.fn(),
      simulate: jest.fn(),
      lookup: jest.fn(),
    });
    const original = adapter('offline-a');
    let reads = 0;
    const comparison = FixtureInsuranceComparison.forProfile(profile, {
      get sampleA() {
        reads += 1;
        return reads === 1 ? original : adapter('replacement');
      },
      sampleB: adapter('offline-b'),
    });
    expect(reads).toBe(1);
    expect(comparison?.newSaleAdapters?.sampleA.adapterId).toBe(original.adapterId);
  });

  it('rejects duplicate, mixed and incomplete sale bindings before contacting any adapter', () => {
    const sampleA = {
      adapterId: 'offline-a',
      quote: jest.fn(),
      simulate: jest.fn(),
      lookup: jest.fn(),
    };
    for (const sampleB of [sampleA, { quote: jest.fn() }]) {
      expect(() => FixtureInsuranceComparison.forProfile(profile, { sampleA, sampleB })).toThrow(
        'Invalid local sale adapter pair',
      );
    }
    for (const sampleB of [
      { ...sampleA, adapterId: 'offline-b', lookup: undefined },
      { ...sampleA, adapterId: 'bad id' },
      { ...sampleA, adapterId: 'offline-b', capability: 'COMPARISON_ONLY' },
      { ...sampleA, adapterId: 'offline-b', capability: 'unknown' },
      { quote: jest.fn(), capability: 'COMPARISON_ONLY' },
      { adapterId: 'offline-b', quote: jest.fn(), capability: 'SIMULATION' },
    ]) {
      const invalid = { sampleA, sampleB } as unknown as LocalInsuranceQuoteAdapters;
      expect(() => FixtureInsuranceComparison.forProfile(profile, invalid)).toThrow(
        'Invalid local sale adapter',
      );
    }
    expect(sampleA.quote).not.toHaveBeenCalled();
    expect(sampleA.simulate).not.toHaveBeenCalled();
  });

  it('keeps the bound slots and isolates a timeout without substituting a fixed offer', async () => {
    const slow = jest.fn(() => new Promise<never>(() => undefined));
    const fast = jest.fn(delayed);
    const adapters = { sampleA: { quote: slow }, sampleB: { quote: fast }, timeoutMs };
    const comparison = FixtureInsuranceComparison.forProfile(profile, adapters);
    if (!comparison) throw new Error('Expected enabled comparison');
    adapters.sampleB.quote = jest.fn();
    const pending = compare(comparison);
    await jest.advanceTimersByTimeAsync(timeoutMs);
    await expect(pending).resolves.toEqual({
      source: 'FIXTURE',
      window: expectedWindow,
      offers: { sampleA: unavailable, sampleB: offer },
    });
    expect(slow).toHaveBeenCalledWith(expectedWindow);
    expect(fast).toHaveBeenCalledWith(expectedWindow);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('checks requested and returned windows on the explicitly bound path', async () => {
    const invalid = { ...expectedWindow, validTo: expectedWindow.validFrom };
    const malformed = jest.fn(() => ({ window: invalid, offer }));
    const shifted = jest.fn(() => ({ window: renewalWindow, offer }));
    const comparison = FixtureInsuranceComparison.forProfile(profile, {
      sampleA: { quote: malformed },
      sampleB: { quote: shifted },
    });
    if (!comparison) throw new Error('Expected enabled comparison');
    await expect(comparison.compareWindow(invalid)).rejects.toThrow('Invalid quote window');
    expect(malformed).not.toHaveBeenCalled();
    expect(shifted).not.toHaveBeenCalled();
    await expect(comparison.compareWindow(expectedWindow)).resolves.toEqual({
      source: 'FIXTURE',
      window: expectedWindow,
      offers: { sampleA: unavailable, sampleB: unavailable },
    });
    await expectOutcomes('malformed', 'window_mismatch');
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([0, -1, 1.5, Infinity, 2 ** 31])('rejects invalid timer budget %s', (budget) => {
    expect(() => new FixtureInsuranceComparison(undefined, undefined, budget)).toThrow(
      'Invalid quote timeout',
    );
  });

  it('rejects an invalid requested term before either provider sees it', async () => {
    const quote = jest.fn();
    const comparison = new FixtureInsuranceComparison({ quote }, { quote });
    await expect(
      comparison.compareWindow({ ...expectedWindow, validTo: expectedWindow.validFrom }),
    ).rejects.toThrow('Invalid quote window');
    expect(quote).not.toHaveBeenCalled();
    expect((await registry.getSingleMetric(metricName)?.get())?.values ?? []).toEqual([]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['resolve', 'reject'])(
    'counts an overdue %s as a timeout before the timer can run',
    async (outcome) => {
      const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
      const comparison = new FixtureInsuranceComparison(
        {
          quote: (window) => {
            clock.mockReturnValue(timeoutMs);
            if (outcome === 'reject') throw new Error('confidential');
            return { window, offer };
          },
        },
        { quote: (window) => ({ window, offer }) },
        timeoutMs,
      );
      try {
        await expect(comparison.compareWindow(expectedWindow)).resolves.toEqual({
          source: 'FIXTURE',
          window: expectedWindow,
          offers: { sampleA: unavailable, sampleB: offer },
        });
      } finally {
        clock.mockRestore();
      }
      await expectOutcomes('timeout', 'available');
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it.each(['valid', 'throwing'])(
    'isolates a %s quote that expires during reply validation',
    async (kind) => {
      const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
      const comparison = new FixtureInsuranceComparison(
        { quote: (window) => ({ window, offer }) },
        {
          quote: (window) => ({
            window,
            get offer(): typeof offer {
              clock.mockReturnValue(timeoutMs);
              if (kind === 'throwing') throw new Error('confidential');
              return offer;
            },
          }),
        },
        timeoutMs,
      );
      try {
        await expect(comparison.compareWindow(expectedWindow)).resolves.toEqual({
          source: 'FIXTURE',
          window: expectedWindow,
          offers: { sampleA: offer, sampleB: unavailable },
        });
      } finally {
        clock.mockRestore();
      }
      await expectOutcomes('available', 'timeout');
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('sends only frozen terms and preserves sample identities when replies arrive in reverse order', async () => {
    const request = { ...expectedWindow, assetId, organizationId: actor.organizationId };
    const otherOffer = { ...offer, premiumMinor: '9007199254740994' };
    const slow = jest.fn(delayed);
    const fast = jest.fn(async (window: InsuranceWindow) => ({ window, offer: otherOffer }));
    const comparison = new FixtureInsuranceComparison({ quote: slow }, { quote: fast }, timeoutMs);
    const pending = comparison.compareWindow(request);
    request.validTo = renewalWindow.validTo;
    for (const quote of [slow, fast]) {
      expect(quote).toHaveBeenCalledWith(expectedWindow);
      expect(Object.isFrozen(quote.mock.calls[0][0])).toBe(true);
    }
    await jest.advanceTimersByTimeAsync(replyMs);
    await expect(pending).resolves.toEqual({
      source: 'FIXTURE',
      window: expectedWindow,
      offers: { sampleA: offer, sampleB: otherOffer },
    });
    await expectOutcomes('available', 'available');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('keeps concurrent sale and renewal replies separate even when both terms are valid', async () => {
    const saleOnly = jest.fn(async () => ({ window: expectedWindow, offer }));
    const renewalOnly = jest.fn(async () => ({ window: renewalWindow, offer }));
    const comparison = new InsuranceQuoteComparison(
      'FIXTURE',
      { sampleA: { quote: saleOnly }, sampleB: { quote: renewalOnly } },
      timeoutMs,
    );
    const [sale, renewal] = await Promise.all([
      compare(comparison),
      compare(comparison, policy.id),
    ]);
    for (const quote of [saleOnly, renewalOnly]) {
      expect(quote).toHaveBeenCalledTimes(2);
      expect(quote).toHaveBeenCalledWith(expectedWindow);
      expect(quote).toHaveBeenCalledWith(renewalWindow);
    }
    expect(sale).toEqual({
      source: 'FIXTURE',
      window: expectedWindow,
      offers: { sampleA: offer, sampleB: unavailable },
    });
    expect(renewal).toEqual({
      source: 'FIXTURE',
      window: renewalWindow,
      offers: { sampleA: unavailable, sampleB: offer },
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each([
    ['explicit unavailability', { window: expectedWindow, offer: unavailable }],
    ['missing window', { offer }],
    ['missing end', { window: { ...expectedWindow, validTo: undefined }, offer }],
    [
      'missing deductible',
      { window: expectedWindow, offer: { ...offer, deductibleMinor: undefined } },
    ],
    ['private metadata', { window: expectedWindow, offer, note: 'confidential' }],
    [
      'throwing accessor',
      {
        window: expectedWindow,
        get offer(): never {
          throw new Error('confidential');
        },
      },
    ],
  ])('isolates %s alongside a delayed exact rial quote', async (_, reply) => {
    const comparison = new FixtureInsuranceComparison(
      { quote: async () => reply },
      { quote: delayed },
      timeoutMs,
    );
    const pending = compare(comparison);
    await jest.advanceTimersByTimeAsync(replyMs);
    await expect(pending).resolves.toEqual({
      source: 'FIXTURE',
      window: expectedWindow,
      offers: { sampleA: unavailable, sampleB: offer },
    });
    await expectOutcomes('malformed', 'available');
    expect(jest.getTimerCount()).toBe(0);
  });

  describe.each([
    { kind: 'sale', policyId: undefined, window: expectedWindow },
    { kind: 'renewal', policyId: policy.id, window: renewalWindow },
  ])('$kind', ({ policyId, window }) => {
    it('starts both providers together and ignores a late matching price', async () => {
      let finish!: () => void;
      const slow = jest.fn(
        (requested: InsuranceWindow) =>
          new Promise((resolve) => {
            finish = () => resolve({ window: requested, offer });
          }),
      );
      const good = jest.fn(delayed);
      const pending = compare(
        new FixtureInsuranceComparison({ quote: slow }, { quote: good }, timeoutMs),
        policyId,
      );
      await jest.advanceTimersByTimeAsync(0);
      expect(slow).toHaveBeenCalledWith(window);
      expect(good).toHaveBeenCalledWith(window);
      expect(Object.isFrozen(good.mock.calls[0]?.[0])).toBe(true);
      await jest.advanceTimersByTimeAsync(replyMs);
      expect(findFirst).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(timeoutMs - replyMs);
      const result = await pending;
      const expected = {
        source: 'FIXTURE',
        window,
        offers: { sampleA: unavailable, sampleB: offer },
      };
      expect(result).toEqual(expected);
      for (const sample of ['sampleA', 'sampleB'] as const) {
        const review = insuranceSimulationBodySchema.safeParse({
          selection: {
            kind: 'REVIEWED',
            sample,
            window: result.window,
            offer: result.offers[sample],
          },
        });
        expect(review.success).toBe(sample === 'sampleB');
      }
      await expectOutcomes('timeout', 'available');
      finish();
      await jest.advanceTimersByTimeAsync(0);
      expect(result).toEqual(expected);
      expect(slow).toHaveBeenCalledTimes(1);
      expect(good).toHaveBeenCalledTimes(1);
      await expectOutcomes('timeout', 'available');
      expect(jest.getTimerCount()).toBe(0);
    });

    it('keeps the delayed matching offer after a private rejection without waiting out the deadline', async () => {
      const pending = compare(
        new FixtureInsuranceComparison(
          { quote: delayed },
          {
            quote: async () => {
              throw new Error('confidential');
            },
          },
          timeoutMs,
        ),
        policyId,
      );
      await jest.advanceTimersByTimeAsync(replyMs);
      await expect(pending).resolves.toEqual({
        source: 'FIXTURE',
        window,
        offers: { sampleA: offer, sampleB: unavailable },
      });
      await expectOutcomes('available', 'rejected');
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([
      { reason: 'malformed', reply: undefined },
      { reason: 'malformed', reply: { window, offer, note: 'confidential' } },
      {
        reason: 'window_mismatch',
        reply: { window: policyId === undefined ? renewalWindow : expectedWindow, offer },
      },
    ])('isolates a $reason reply without retrying $#', async ({ reason, reply }) => {
      const good = jest.fn(() => ({ window, offer }));
      const invalid = jest.fn(async () => reply);
      const quotes = new FixtureInsuranceComparison({ quote: good }, { quote: invalid }, timeoutMs);
      await expect(compare(quotes, policyId)).resolves.toEqual({
        source: 'FIXTURE',
        window,
        offers: { sampleA: offer, sampleB: unavailable },
      });
      expect(good).toHaveBeenCalledTimes(1);
      expect(invalid).toHaveBeenCalledTimes(1);
      await expectOutcomes('available', reason);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('keeps both slots read-only when the counter fails on each observation', async () => {
      const simulate = jest.fn();
      const lookup = jest.fn();
      const good = jest.fn(() => ({ window, offer }));
      const rejected = jest.fn(() => {
        throw new Error('confidential');
      });
      const quotes = new InsuranceQuoteComparison(
        'FIXTURE',
        {
          sampleA: { adapterId: 'offline-a', quote: good, simulate, lookup },
          sampleB: { adapterId: 'offline-b', quote: rejected, simulate, lookup },
        },
        timeoutMs,
      );
      const counter = registry.getSingleMetric(metricName);
      if (!(counter instanceof Counter)) throw new Error('Missing insurance quote counter');
      const observe = jest.spyOn(counter, 'inc').mockImplementation(() => {
        throw new Error('Observer unavailable');
      });
      try {
        await expect(quotes.compareWindow(window)).resolves.toEqual({
          source: 'FIXTURE',
          window,
          offers: { sampleA: offer, sampleB: unavailable },
        });
        expect(observe.mock.calls).toStrictEqual([
          [{ slot: 'sampleA', reason: 'available' }],
          [{ slot: 'sampleB', reason: 'rejected' }],
        ]);
      } finally {
        observe.mockRestore();
      }
      expect(good).toHaveBeenCalledTimes(1);
      expect(rejected).toHaveBeenCalledTimes(1);
      expect(simulate).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it.each([null, { ...asset, organizationId: 'ORG_B' }, { ...asset, ownershipGeneration: 4 }])(
      'withholds both prices after a loss or return of ownership %#',
      async (changed) => {
        const pending = compare(new FixtureInsuranceComparison({ quote: delayed }), policyId);
        const denied = expect(pending).rejects.toMatchObject({ status: 404 });
        await jest.advanceTimersByTimeAsync(0);
        findFirst.mockResolvedValue(changed);
        await jest.advanceTimersByTimeAsync(replyMs);
        await denied;
        expect(findFirst).toHaveBeenLastCalledWith(
          expect.objectContaining({
            where: { id: assetId, organizationId: actor.organizationId, deletedAt: null },
          }),
        );
      },
    );
  });

  it.each([{ status: 'CANCELLED' }, { validTo: new Date('2028-03-02T00:00:00Z') }])(
    'refuses a renewal if the underlying policy changes mid-comparison %#',
    async (change) => {
      findFirst
        .mockResolvedValueOnce(asset)
        .mockResolvedValue({ ...asset, policies: [{ ...policy, ...change }] });
      const pending = compare(new FixtureInsuranceComparison({ quote: delayed }), policy.id);
      const stale = expect(pending).rejects.toMatchObject({ status: 422 });
      await jest.advanceTimersByTimeAsync(replyMs);
      await stale;
    },
  );

  it.each([
    { transfers: [{ id: 'first' }, { id: 'changed' }] },
    { policies: [{ ...policy, insurerName: 'بیمه اصلاحی' }] },
    { policies: [{ ...policy, policyNumber: 'SAMPLE-2' }] },
  ])('refuses a changed ownership binding before returning a renewal %#', async (change) => {
    findFirst.mockResolvedValueOnce(asset).mockResolvedValue({ ...asset, ...change });
    const pending = compare(
      new FixtureInsuranceComparison({ quote: delayed }),
      policy.id,
      false,
      true,
    );
    const denied = expect(pending).rejects.toMatchObject({ status: 404 });
    await jest.advanceTimersByTimeAsync(replyMs);
    await denied;
  });

  it.each([{ insurerName: ' ' }, { policyNumber: ' ' }])(
    'rejects an incomplete renewal source before requesting offers %#',
    async (missing) => {
      findFirst.mockResolvedValue({ ...asset, policies: [{ ...policy, ...missing }] });
      const quote = jest.fn();
      await expect(
        compare(new FixtureInsuranceComparison({ quote }), policy.id, false, true),
      ).rejects.toMatchObject({ status: 404 });
      expect(quote).not.toHaveBeenCalled();
    },
  );

  it('uses the latest overlap warning at disclosure', async () => {
    findFirst.mockResolvedValueOnce({ ...asset, policies: [] });
    const pending = compare(new FixtureInsuranceComparison({ quote: delayed }), undefined, true);
    await jest.advanceTimersByTimeAsync(replyMs);
    await expect(pending).resolves.toMatchObject({ coverageOverlap: true });
  });

  it('rejects a comparison that returned a different coverage end before disclosure', async () => {
    const quotes = new FixtureInsuranceComparison();
    jest.spyOn(quotes, 'compareWindow').mockImplementationOnce(async (window) => ({
      source: 'FIXTURE' as const,
      window: { ...window, validTo: '2029-03-01T00:00:00.000Z' },
      offers: fixtureOffers,
    }));
    await expect(compare(quotes, undefined, true)).rejects.toMatchObject({ status: 422 });
  });

  it('refuses a stale sale window across UTC midnight', async () => {
    jest.setSystemTime(now);
    const pending = compare(new FixtureInsuranceComparison({ quote: delayed }));
    const stale = expect(pending).rejects.toMatchObject({ status: 422 });
    await jest.advanceTimersByTimeAsync(replyMs);
    await stale;
  });
});

describe('GET insurance-quotes', () => {
  let app: INestApplication;
  let context: RequestContext;
  let insurance: InsuranceService;
  const compare = jest.spyOn(FixtureInsuranceComparison.prototype, 'compareWindow');
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AssetController],
      providers: [
        { provide: AssetService, useValue: {} },
        {
          provide: InsuranceService,
          useValue: {
            listPolicies: (id: string) => insurance.listPolicies(id),
            beneficiaryIssuance: (...args: Parameters<InsuranceService['beneficiaryIssuance']>) =>
              insurance.beneficiaryIssuance(...args),
            compareQuotes: (...args: Parameters<InsuranceService['compareQuotes']>) =>
              insurance.compareQuotes(...args),
          },
        },
        { provide: ClaimService, useValue: {} },
        { provide: IdempotencyStore, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.use((_req: unknown, _res: unknown, next: () => void) => runWithContext(context, next));
    app.useGlobalGuards(new RolesGuard(new Reflector()));
    const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
    app.useGlobalFilters(new AllExceptionsFilter(logger as never));
    await app.init();
  });

  beforeEach(() => {
    compare.mockClear();
    context = actor;
    insurance = service(enabled);
    findFirst
      .mockReset()
      .mockResolvedValue({ organizationId: 'ORG_A', status: 'ACTIVE', ownershipGeneration: 0 });
  });

  afterAll(async () => {
    compare.mockRestore();
    await app.close();
  });

  it.each(['FLEET_MANAGER', 'ORGANIZATION_ADMIN', 'UNION_ADMIN', RolesGuard.SUPER_ROLE])(
    'returns only non-cacheable sample prices to an owner with %s',
    async (role) => {
      context = { ...actor, roles: [role] };
      const response = await request(app.getHttpServer())
        .get(path)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      expect(findFirst).toHaveBeenCalledWith({
        where: { id: assetId, organizationId: 'ORG_A', deletedAt: null },
        select: { organizationId: true, status: true, ownershipGeneration: true, policies: false },
      });
      expect(insuranceComparisonSchema.parse(response.body).offers.sampleA.status).toBe(
        'AVAILABLE',
      );
    },
  );

  it.each([
    undefined,
    'invalid',
    '{"provinceId":"sample","modules":["parts"]}',
    '{"provinceId":"sample","modules":["insurance","insurance"]}',
  ])('fails closed before any lookup for disabled profile %#', async (profile) => {
    insurance = service(profile);
    await request(app.getHttpServer()).get(path).expect(403);
    await request(app.getHttpServer()).get(overlapPath).expect(403);
    await request(app.getHttpServer()).get(renewal).expect(403);
    expect(findFirst).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
  });

  it.each<Partial<RequestContext>>([
    { authType: 'SERVICE' },
    { roles: ['DRIVER'] },
    { roles: ['AUDITOR', 'FLEET_MANAGER'] },
    { organizationId: '' },
    { userId: '' },
  ])('requires an admitted user in an acting tenant %#', async (overrides) => {
    context = { ...actor, ...overrides };
    await request(app.getHttpServer()).get(path).expect(403);
    await request(app.getHttpServer()).get(overlapPath).expect(403);
    await request(app.getHttpServer()).get(renewal).expect(403);
    expect(findFirst).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { organizationId: 'ORG_B', status: 'ACTIVE' },
    { organizationId: 'ORG_A', status: 'DECOMMISSIONED' },
  ])('hides absent, foreign (even with dual membership) and retired assets %#', async (asset) => {
    findFirst.mockResolvedValue(asset);
    await request(app.getHttpServer()).get(renewal).expect(404);
    await request(app.getHttpServer()).get(overlapPath).expect(404);
    const response = await request(app.getHttpServer()).get(path).expect(404);
    expect(response.text).not.toMatch(/ORG_B|premiumMinor/);
    expect(compare).not.toHaveBeenCalled();
  });

  it('rejects invalid asset identifiers before lookup', async () => {
    await request(app.getHttpServer()).get('/v1/assets/invalid/insurance-quotes').expect(400);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each([
    '',
    'invalid',
    policy.id + '&renewalPolicyId=' + policy.id,
    policy.id + '&validFrom=2030',
  ])('rejects malformed or ambiguous renewal parameters %# before lookup', async (value) => {
    await request(app.getHttpServer())
      .get(path + '?renewalPolicyId=' + value)
      .expect(400);
    expect(findFirst).not.toHaveBeenCalled();
  });

  describe('read-only policy verification', () => {
    const scope = {
      organizationId: 'ORG-DEH-0001',
      assetId: 'AST-SEED-0001',
      id: 'INS-SEED-0001',
      ownershipGeneration: 0,
    };
    const sample = Object.freeze({
      ...policy,
      ...scope,
      insurerName: 'بیمه نمونه',
      policyNumber: 'SEED-POL-0001',
      status: 'CANCELLED',
      premiumMinor: 9007199254740993n,
    });
    const owner = {
      id: scope.assetId,
      organizationId: scope.organizationId,
      deletedAt: null,
      status: 'ACTIVE',
      ownershipGeneration: 0,
    };
    const url = `/v1/assets/${scope.assetId}/insurance-policies`;
    const lookup = jest.spyOn(fixtureVerification, 'lookup');

    beforeEach(() => {
      lookup.mockClear();
      insurance = service(enabled, undefined, undefined, undefined, fixtureVerification);
      context = {
        ...actor,
        organizationId: scope.organizationId,
        organizationIds: [scope.organizationId, 'ORG_B'],
      };
      findFirst.mockResolvedValue(owner);
      findMany.mockReset().mockResolvedValue([sample]);
    });
    afterAll(() => lookup.mockRestore());

    describe('independent policy issuance', () => {
      const { id: policyId, ...binding } = scope;
      const key = { ...binding, policyId };
      const proof = {
        organizationId: scope.organizationId,
        issuanceId: 'private-marker-issuance',
        beneficiaryUserId: 'USR-OTHER',
        kind: 'RENEWAL',
        issuedAt: '2024-01-02T00:00:00.000Z',
        revokedAt: null,
      };
      const record = { ...key, ...proof };
      const response = { ...proof, status: 'ISSUED', verified: true, simulated: false };
      const issued = { owner: binding, record, response };
      const revokedAt = '2024-01-03T00:00:00.000Z';
      const revoked = {
        owner: binding,
        record: { ...record, revokedAt },
        response: { ...response, status: 'REVOKED', revokedAt },
      };
      const lookupPolicy = jest.fn<
        Promise<unknown>,
        Parameters<OfflinePolicyIssuanceSource['lookupPolicy']>
      >();

      beforeEach(() => {
        lookupPolicy.mockReset().mockResolvedValue(issued);
        insurance = service(enabled, undefined, undefined, undefined, fixtureVerification, {
          lookupPolicy,
        });
      });

      describe('authenticated beneficiary lookup', () => {
        const path = url + '/issuance';
        const bearer = 'synthetic-owner-session';
        const checkId = '00000000-0000-4000-8000-000000000001';
        const digest = (fields: (string | null)[]): string =>
          createHmac('sha256', bearer).update(JSON.stringify(fields)).digest('base64url');
        const snapshot = digest([
          'rasta:insurance-policy:v1',
          scope.organizationId,
          scope.assetId,
          policyId,
          sample.status,
          sample.policyNumber,
          sample.insurerName,
          sample.coverage,
          sample.validFrom.toISOString(),
          sample.validTo.toISOString(),
          sample.premiumMinor.toString(),
          null,
        ]);
        const query = {
          checkId,
          issuanceCheck: digest(['rasta:insurance-issuance:v1', checkId, snapshot]),
        };
        const unavailable = { source: 'OFFLINE', status: 'UNAVAILABLE' };
        const read = (params: object = query, token = bearer): request.Test =>
          request(app.getHttpServer())
            .get(path)
            .set('Authorization', 'Bearer ' + token)
            .query(params);

        beforeEach(() => {
          context = { ...context, userId: proof.beneficiaryUserId, platformUserId: true };
          insurance = service(
            '{"provinceId":"sample","modules":["insurance","rewards"]}',
            undefined,
            undefined,
            undefined,
            fixtureVerification,
            { lookupPolicy },
          );
        });

        it.each([issued, revoked])(
          'returns only fresh, explicitly linked beneficiary evidence %#',
          async (entry) => {
            lookupPolicy.mockResolvedValueOnce(entry);
            findMany.mockResolvedValueOnce([{ ...sample, id: 'INS-OTHER' }, sample]);
            const result = await read().expect(200).expect('Cache-Control', 'private, no-store');
            expect(beneficiaryReplySchema.parse(result.body)).toStrictEqual({
              source: 'OFFLINE',
              checkId,
              policyId,
              assetId: scope.assetId,
              issuance: entry.response,
            });
            expect(lookupPolicy.mock.calls).toStrictEqual([[key]]);
            expect(findMany).toHaveBeenLastCalledWith(
              expect.objectContaining({
                where: {
                  assetId: scope.assetId,
                  organizationId: scope.organizationId,
                  deletedAt: null,
                  id: policyId,
                },
              }),
            );
            expect(lookup).not.toHaveBeenCalled();
            expect(result.text).not.toMatch(
              /premium|policyNumber|ownershipGeneration|synthetic-owner/,
            );
          },
        );

        it('suppresses a confirmed receipt for another beneficiary even inside the same tenant', async () => {
          context = { ...context, userId: 'USR-OTHER-MEMBER' };
          await read().expect(200, unavailable);
          expect(lookupPolicy.mock.calls).toStrictEqual([[key]]);
        });

        it.each([
          null,
          { ...issued, record: { ...record, policyId: 'INS-OTHER' } },
          { ...issued, record: { ...record, ownershipGeneration: 1 } },
          { ...issued, owner: { ...binding, organizationId: 'ORG-FOREIGN' } },
          { ...issued, response: { ...response, issuanceId: 'other' } },
          { ...issued, response: { ...response, verified: false } },
          { ...issued, response: { ...response, simulated: true } },
          { ...issued, response: { ...response, status: 'UNCONFIRMED' } },
        ])(
          'returns no identifying detail for missing or unconfirmed evidence %#',
          async (entry) => {
            lookupPolicy.mockResolvedValueOnce(entry);
            await read().expect(200, unavailable);
            expect(lookupPolicy).toHaveBeenCalledTimes(1);
          },
        );

        it.each<Partial<RequestContext>>([
          { authType: 'SERVICE' },
          { platformUserId: false },
          { userId: '' },
          { roles: ['DRIVER'] },
          { roles: ['FLEET_MANAGER', 'AUDITOR'] },
        ])('denies a non-beneficiary principal before any source read %#', async (override) => {
          context = { ...context, ...override };
          await read().expect(403);
          expect(findMany).not.toHaveBeenCalled();
          expect(lookupPolicy).not.toHaveBeenCalled();
        });

        it('requires both modules and a bearer, with no user or tenant override', async () => {
          await request(app.getHttpServer()).get(path).query(query).expect(401);
          for (const params of [
            {},
            { checkId },
            { ...query, beneficiaryUserId: 'USR-OTHER' },
            { ...query, organizationId: scope.organizationId },
            { ...query, policyId },
            { ...query, issuanceCheck: [query.issuanceCheck, query.issuanceCheck] },
          ]) {
            await read(params).expect(400);
          }
          insurance = service(enabled, undefined, undefined, undefined, fixtureVerification, {
            lookupPolicy,
          });
          await read().expect(403);
          expect(findMany).not.toHaveBeenCalled();
          expect(lookupPolicy).not.toHaveBeenCalled();
        });

        it('does not accept selectors for other sessions, fixture checks or earlier prices', async () => {
          await read(query, 'another-session').expect(200, unavailable);
          await read({
            checkId,
            issuanceCheck: digest(['rasta:insurance-verification:v1', checkId, snapshot]),
          }).expect(200, unavailable);
          findMany.mockResolvedValueOnce([{ ...sample, premiumMinor: sample.premiumMinor + 1n }]);
          await read().expect(200, unavailable);
          expect(lookupPolicy).not.toHaveBeenCalled();
        });

        it('keeps prior ownership, foreign assets and retired assets out of the source', async () => {
          findFirst
            .mockResolvedValueOnce({ ...owner, organizationId: 'ORG-FOREIGN' })
            .mockResolvedValueOnce({ ...owner, ownershipGeneration: 1 })
            .mockResolvedValueOnce({ ...owner, status: 'DECOMMISSIONED' });
          await read().expect(404);
          await read().expect(200, unavailable);
          await read().expect(200, unavailable);
          expect(lookupPolicy).not.toHaveBeenCalled();
        });

        it('withholds the reply after a transfer and return to the same organization', async () => {
          findFirst
            .mockResolvedValueOnce(owner)
            .mockResolvedValueOnce({ ...owner, ownershipGeneration: 2 });
          await read().expect(404);
          expect(lookupPolicy).toHaveBeenCalledTimes(1);
        });

        it.each(
          [
            [],
            [{ ...sample, insuredValueMinor: 5n }],
            [{ ...sample, premiumMinor: sample.premiumMinor + 1n }],
            [{ ...sample, validTo: sample.validFrom }],
            [{ ...sample, ownershipGeneration: 1 }],
          ].map((rows) => ({ rows })),
        )('rechecks the selected policy after the source reply %#', async ({ rows }) => {
          findMany.mockResolvedValueOnce([sample]).mockResolvedValueOnce(rows);
          await read().expect(200, unavailable);
          expect(lookupPolicy).toHaveBeenCalledTimes(1);
        });
      });

      async function readIssuance(status: 'ISSUED' | 'REVOKED' | 'UNAVAILABLE'): Promise<void> {
        const result = await request(app.getHttpServer())
          .get(url)
          .expect(200)
          .expect('Cache-Control', 'private, no-store');
        const [row] = insurancePolicyListSchema.parse(result.body);
        expect(row).toMatchObject({
          status: 'CANCELLED',
          renewalEligible: false,
          premiumMinor: '9007199254740993',
          verification: { result: 'MATCH', live: 'UNCONFIRMED' },
        });
        expect(row?.issuance).toStrictEqual({
          source: 'OFFLINE',
          status,
          ...(status === 'UNAVAILABLE'
            ? {}
            : { policyId, assetId: scope.assetId, verified: true, simulated: false }),
        });
        expect(result.text).not.toMatch(
          /organizationId|ownershipGeneration|beneficiary|issuanceId|issuedAt|revokedAt|private-marker|USR-OTHER/,
        );
      }

      it('reads the explicit policy link again on revocation and on loss of evidence', async () => {
        await readIssuance('ISSUED');
        lookupPolicy.mockResolvedValueOnce(revoked);
        await readIssuance('REVOKED');
        lookupPolicy.mockRejectedValueOnce(new Error('private-marker'));
        await readIssuance('UNAVAILABLE');
        expect(lookupPolicy.mock.calls).toStrictEqual([[key], [key], [key]]);
        for (const [requestKey] of lookupPolicy.mock.calls)
          expect(Object.isFrozen(requestKey)).toBe(true);
      });

      it('never promotes a matching fixture without an issuance source', async () => {
        insurance = service(enabled, undefined, undefined, undefined, fixtureVerification);
        await readIssuance('UNAVAILABLE');
        expect(lookupPolicy).not.toHaveBeenCalled();
      });

      it.each<[string, unknown]>([
        ['missing evidence', null],
        [
          'a simulated receipt',
          { status: 'SIMULATED', reference: 'SIM-00000000-0000-4000-8000-000000000001' },
        ],
        ['simulated issuance', { ...issued, response: { ...response, simulated: true } }],
        ['an unverified response', { ...issued, response: { ...response, verified: false } }],
        [
          'another beneficiary',
          { ...issued, response: { ...response, beneficiaryUserId: 'USR-THIRD' } },
        ],
        ['an unlinked record', { ...issued, record: { ...binding, ...proof } }],
        ['a sibling policy', { ...issued, record: { ...record, policyId: 'INS-SEED-0002' } }],
        ['a stale owner', { ...issued, owner: { ...binding, ownershipGeneration: 1 } }],
        ['an unrelated record', { ...issued, record: { ...record, assetId: 'AST-OTHER' } }],
        ['an outdated confirmation', { ...revoked, response }],
        [
          'a future revocation',
          {
            ...revoked,
            record: { ...record, revokedAt: '2999-01-01T00:00:00Z' },
            response: { ...revoked.response, revokedAt: '2999-01-01T00:00:00Z' },
          },
        ],
      ])('withholds confirmation for %s', async (_, invalid) => {
        lookupPolicy.mockResolvedValueOnce(invalid);
        await readIssuance('UNAVAILABLE');
      });

      it.each([
        { organizationId: 'ORG-OTHER' },
        { assetId: 'AST-OTHER' },
        { ownershipGeneration: 1 },
      ])(
        'rejects internally consistent evidence for a different ownership scope %#',
        async (other) => {
          lookupPolicy.mockResolvedValueOnce({
            owner: { ...binding, ...other },
            record: { ...record, ...other },
            response: {
              ...response,
              organizationId: other.organizationId ?? binding.organizationId,
            },
          });
          await readIssuance('UNAVAILABLE');
        },
      );

      it('does not promote a sibling policy in the same dossier', async () => {
        findMany.mockResolvedValue([sample, { ...sample, id: 'INS-SEED-0002' }]);
        const result = await request(app.getHttpServer()).get(url).expect(200);
        const rows = insurancePolicyListSchema.parse(result.body);
        expect(rows.map((row) => row.issuance?.status)).toEqual(['ISSUED', 'UNAVAILABLE']);
      });

      it.each([{ insurerName: 'بیمه اصلاحی' }, { policyNumber: 'SEED-POL-CORRECTED' }])(
        'withholds evidence if the policy identity changes during lookup %#',
        async (correction) => {
          findMany
            .mockResolvedValueOnce([sample])
            .mockResolvedValueOnce([{ ...sample, ...correction }]);
          const result = await request(app.getHttpServer()).get(url).expect(200);
          const [row] = insurancePolicyListSchema.parse(result.body);
          expect(row).toMatchObject({ id: policyId, renewalEligible: false });
          expect(row).not.toHaveProperty('issuance');
          expect(row).not.toHaveProperty('verification');
          expect(lookupPolicy).toHaveBeenCalledTimes(1);
        },
      );

      it('bounds a stalled source without blocking policy history', async () => {
        jest.useFakeTimers();
        try {
          lookupPolicy.mockReturnValueOnce(new Promise<never>(() => {}));
          const history = runWithContext(context, () => insurance.listPolicies(scope.assetId));
          await jest.advanceTimersByTimeAsync(1_000);
          await expect(history).resolves.toMatchObject([
            { id: policyId, issuance: { status: 'UNAVAILABLE' } },
          ]);
          expect(lookupPolicy).toHaveBeenCalledTimes(1);
        } finally {
          jest.useRealTimers();
        }
      });

      it.each<Partial<RequestContext>>([{ roles: ['DRIVER'] }, { authType: 'SERVICE' }])(
        'omits issuance and skips the source without comparison access %#',
        async (override) => {
          context = { ...context, ...override };
          const result = await request(app.getHttpServer()).get(url).expect(200);
          expect(result.body[0]).not.toHaveProperty('issuance');
          expect(lookupPolicy).not.toHaveBeenCalled();
        },
      );

      it.each([{ ownershipGeneration: 1 }, { status: 'DECOMMISSIONED' }])(
        'does not look up issuance for a prior owner or retired asset %#',
        async (change) => {
          findFirst.mockResolvedValue({ ...owner, ...change });
          const result = await request(app.getHttpServer()).get(url).expect(200);
          expect(result.body[0]).not.toHaveProperty('issuance');
          expect(lookupPolicy).not.toHaveBeenCalled();
        },
      );

      it('withholds the entire dossier after an ownership change during lookup', async () => {
        lookupPolicy.mockImplementationOnce(async () => {
          findFirst.mockResolvedValue({ ...owner, ownershipGeneration: 2 });
          return issued;
        });
        const result = await request(app.getHttpServer()).get(url).expect(404);
        expect(result.text).not.toMatch(/issuance|premiumMinor|verification/);
        expect(lookupPolicy).toHaveBeenCalledTimes(1);
      });
    });

    async function readVerification(
      result: 'MATCH' | 'MISMATCH' | 'UNAVAILABLE',
      mismatchedFields?: string[],
      comparisonScope: 'IDENTITY_ONLY' | 'IDENTITY_AND_PERIOD' = 'IDENTITY_ONLY',
    ): Promise<void> {
      const response = await request(app.getHttpServer())
        .get(url)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      expect(response.body[0]).toMatchObject({
        status: 'CANCELLED',
        renewalEligible: false,
        premiumMinor: '9007199254740993',
        issuance: { source: 'OFFLINE', status: 'UNAVAILABLE' },
      });
      expect(response.body[0].verification).toStrictEqual({
        source: 'FIXTURE',
        result,
        live: 'UNCONFIRMED',
        ...(result === 'UNAVAILABLE' ? {} : { scope: comparisonScope }),
        ...(mismatchedFields ? { mismatchedFields } : {}),
      });
      expect(response.text).not.toMatch(/organizationId|ownershipGeneration|private-marker|ORG_B/);
    }

    it('never checks a known seed without explicit opt-in through the factory or constructor', async () => {
      insurance = service(enabled);
      await readVerification('UNAVAILABLE');
      insurance = service(enabled, undefined, undefined, new FixtureInsuranceComparison());
      await readVerification('UNAVAILABLE');
      expect(lookup).not.toHaveBeenCalled();
    });

    it('does not fall back to a known seed when local evidence is missing', async () => {
      const missing = jest.fn().mockResolvedValue(undefined);
      insurance = service(enabled, undefined, undefined, undefined, { lookup: missing });
      await readVerification('UNAVAILABLE');
      expect(missing.mock.calls).toStrictEqual([[scope]]);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('repeats a scoped match without sending terms, money or changing cancellation', async () => {
      await readVerification('MATCH');
      await readVerification('MATCH');
      expect(lookup.mock.calls).toStrictEqual([[scope], [scope]]);
      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { assetId: scope.assetId, organizationId: scope.organizationId, deletedAt: null },
        }),
      );
    });

    it.each([{ policyNumber: 'OTHER' }, { insurerName: 'دیگر' }, { coverage: 'COMPREHENSIVE' }])(
      'reports a disagreement in recorded terms %#',
      async (change) => {
        findMany.mockResolvedValue([{ ...sample, ...change }]);
        await readVerification('MISMATCH', Object.keys(change));
      },
    );

    it('reports both matching boundaries without changing cancellation or claiming issuance', async () => {
      lookup.mockReturnValueOnce({
        ...scope,
        policyNumber: sample.policyNumber,
        insurerName: sample.insurerName,
        coverage: sample.coverage,
        validFrom: sample.validFrom.toISOString(),
        validTo: sample.validTo.toISOString(),
      });
      await readVerification('MATCH', undefined, 'IDENTITY_AND_PERIOD');
    });

    it('names only validTo when the fixture ends one day later', async () => {
      lookup.mockReturnValueOnce({
        ...scope,
        policyNumber: sample.policyNumber,
        insurerName: sample.insurerName,
        coverage: sample.coverage,
        validFrom: sample.validFrom.toISOString(),
        validTo: '2028-03-02T00:00:00Z',
      });
      await readVerification('MISMATCH', ['validTo'], 'IDENTITY_AND_PERIOD');
    });

    it('reports all differences without disclosing any reference values', async () => {
      lookup.mockReturnValueOnce({
        ...scope,
        policyNumber: 'private-marker-number',
        insurerName: 'private-marker-insurer',
        coverage: 'COMPREHENSIVE',
        validFrom: '2027-03-02T00:00:00Z',
        validTo: '2028-03-02T00:00:00Z',
      });
      await readVerification(
        'MISMATCH',
        ['policyNumber', 'insurerName', 'coverage', 'validFrom', 'validTo'],
        'IDENTITY_AND_PERIOD',
      );
    });

    it.each([
      { organizationId: 'ORG_B' },
      { assetId },
      { id: policy.id },
      { ownershipGeneration: 1 },
      { raw: 'private-marker' },
    ])('discards unrelated or malformed evidence %#', async (change) => {
      lookup.mockReturnValueOnce({
        ...scope,
        policyNumber: 'private-marker-number',
        insurerName: 'private-marker-insurer',
        coverage: 'COMPREHENSIVE',
        ...change,
      });
      await readVerification('UNAVAILABLE');
    });

    it('keeps the recorded policy readable when evidence is missing or the provider fails', async () => {
      lookup.mockImplementationOnce(() => {
        throw new Error('private-marker');
      });
      await readVerification('UNAVAILABLE');
      findMany.mockResolvedValue([{ ...sample, id: policy.id }]);
      await readVerification('UNAVAILABLE');
    });

    it('rejects a foreign asset before policy or fixture access even with dual membership', async () => {
      findFirst.mockResolvedValue({ ...owner, organizationId: 'ORG_B' });
      await request(app.getHttpServer()).get(url).expect(404);
      expect(findMany).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
    });

    it('rejects a mixed dossier before consulting the fixture for any row', async () => {
      findMany.mockResolvedValue([sample, { ...sample, organizationId: 'ORG_B' }]);
      const response = await request(app.getHttpServer()).get(url).expect(404);
      expect(response.text).not.toMatch(/premiumMinor|verification|ORG_B/);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('denies mixed auditor roles before reading the asset or fixture', async () => {
      context = { ...context, roles: ['FLEET_MANAGER', 'AUDITOR'] };
      await request(app.getHttpServer()).get(url).expect(403);
      expect(findFirst).not.toHaveBeenCalled();
      expect(findMany).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
    });

    it.each<Partial<RequestContext>>([{ roles: ['DRIVER'] }, { authType: 'SERVICE' }])(
      'omits verification outside comparison access %#',
      async (override) => {
        context = { ...context, ...override };
        const response = await request(app.getHttpServer()).get(url).expect(200);
        expect(response.body[0]).not.toHaveProperty('verification');
        expect(lookup).not.toHaveBeenCalled();
      },
    );

    it.each([{ ownershipGeneration: 1 }, { status: 'DECOMMISSIONED' }])(
      'does not check historical or retired records %#',
      async (change) => {
        findFirst.mockResolvedValue({ ...owner, ...change });
        const response = await request(app.getHttpServer()).get(url).expect(200);
        expect(response.body[0]).not.toHaveProperty('verification');
        expect(lookup).not.toHaveBeenCalled();
      },
    );
  });

  it.each([path + '?includeOverlap=yes', renewal + '&includeOverlap=true'])(
    'rejects malformed or mixed overlap requests before lookup %#',
    async (url) => {
      await request(app.getHttpServer()).get(url).expect(400);
      expect(findFirst).not.toHaveBeenCalled();
    },
  );

  describe('policy-aware comparison', () => {
    function withPolicies(...policies: unknown[]): void {
      findMany.mockResolvedValue(policies);
      findFirst.mockResolvedValue({
        id: assetId,
        deletedAt: null,
        organizationId: actor.organizationId,
        status: 'ACTIVE',
        ownershipGeneration: 2,
        transfers: [{ id: 'private-outbound' }, { id: 'private-return' }],
        policies,
      });
    }

    beforeEach(() => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] }).setSystemTime(now);
      withPolicies(policy);
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    describe('new-sale overlap warning', () => {
      const start = Date.parse(expectedWindow.validFrom);
      const end = Date.parse(expectedWindow.validTo);
      const futureEnd = new Date(end + 1);

      it.each([
        { validTo: new Date(start + 1) },
        { validFrom: new Date(end - 1), validTo: futureEnd },
        { validFrom: new Date(start), validTo: new Date(end) },
      ])(
        'adds the warning and review bindings without changing the offers %#',
        async (interval) => {
          withPolicies({ ...policy, ...interval });
          const legacy = await request(app.getHttpServer()).get(path).expect(200);
          const response = await request(app.getHttpServer())
            .get(overlapPath)
            .expect(200)
            .expect('Cache-Control', 'private, no-store');
          expect(response.body).toEqual({
            ...insuranceComparisonSchema.parse(legacy.body),
            coverageOverlap: true,
            saleBindings: { sampleA: expect.any(String), sampleB: expect.any(String) },
          });
          expect(findFirst).toHaveBeenLastCalledWith({
            where: { id: assetId, organizationId: 'ORG_A', deletedAt: null },
            select: expect.objectContaining({
              policies: expect.objectContaining({
                where: expect.objectContaining({
                  organizationId: 'ORG_A',
                  assetId,
                  deletedAt: null,
                }),
              }),
            }),
          });
        },
      );

      it.each([
        { validTo: new Date(start) },
        { validFrom: new Date(end), validTo: futureEnd },
        { coverage: 'COMPREHENSIVE' },
        { status: 'CANCELLED' },
        { status: 'EXPIRED' },
        { ownershipGeneration: 1 },
        { organizationId: 'ORG_B' },
        { assetId: 'AST-OTHER' },
        { deletedAt: now },
      ])('omits the warning for adjacent or unrelated coverage %j', async (override) => {
        // Even coverage that follows a vehicle for renewal belongs to a distinct generation.
        insurance = service(enabled, 30, DEFAULT_TRANSFER_INSURANCE_POLICY);
        withPolicies({ ...policy, ...override });
        const response = await request(app.getHttpServer()).get(overlapPath).expect(200);
        const { saleBindings, ...comparison } = insuranceQuoteResponseSchema.parse(response.body);
        expect(saleBindings).toBeDefined();
        expect(insuranceComparisonSchema.parse(comparison).window).toEqual(expectedWindow);
      });
    });

    async function expectEligibility(
      renewalEligible: boolean,
      reason?: string,
      opensAt?: string,
    ): Promise<void> {
      const response = await request(app.getHttpServer())
        .get(`/v1/assets/${assetId}/insurance-policies`)
        .expect(200);
      expect(response.body[0]).toMatchObject({ id: policy.id, renewalEligible });
      expect(response.body[0].renewalUnavailableReason).toBe(reason);
      if (opensAt || (!renewalEligible && !reason)) {
        expect(response.body[0].renewalOpensAt).toBe(opensAt);
      }
      expect(response.text).not.toMatch(/organizationId|ownershipGeneration|offers|window/);
      expect(compare).not.toHaveBeenCalled();
    }

    it('uses the configured warning period down to the millisecond', async () => {
      insurance = service(enabled, 1);
      const opening = '2028-02-29T00:00:00.000Z';
      await expectEligibility(false, 'TOO_EARLY', opening);
      await request(app.getHttpServer()).get(renewal).expect(422);
      jest.setSystemTime(new Date(opening));
      await expectEligibility(true, undefined, opening);
      await request(app.getHttpServer()).get(renewal).expect(200);
    });

    it('clips the opening to the policy start and closes at the exact expiry', async () => {
      const start = new Date(now.getTime() + 1);
      withPolicies({ ...policy, validFrom: start });
      await expectEligibility(false, 'NOT_STARTED', start.toISOString());
      jest.setSystemTime(start);
      await expectEligibility(true, undefined, start.toISOString());
      jest.setSystemTime(policy.validTo);
      await expectEligibility(false, 'EXPIRED');
      await request(app.getHttpServer()).get(renewal).expect(422);
    });

    it('keeps history visible and follows the configured transfer rule', async () => {
      withPolicies({ ...policy, ownershipGeneration: 1 });
      await expectEligibility(false);
      await request(app.getHttpServer()).get(renewal).expect(404);
      insurance = service(enabled, 30, DEFAULT_TRANSFER_INSURANCE_POLICY);
      await expectEligibility(true);
      await request(app.getHttpServer()).get(renewal).expect(200);
    });

    it('does not offer comparisons to a read-only driver', async () => {
      context = { ...actor, roles: ['DRIVER'] };
      await expectEligibility(false);
      await request(app.getHttpServer()).get(renewal).expect(403);
    });

    it('does not offer renewals on retired assets', async () => {
      findFirst.mockResolvedValue({
        id: assetId,
        deletedAt: null,
        organizationId: actor.organizationId,
        status: 'DECOMMISSIONED',
        ownershipGeneration: 2,
        policies: [policy],
      });
      await expectEligibility(false);
      await request(app.getHttpServer()).get(renewal).expect(404);
    });

    it('repeats a private, read-only sample without disclosing policy data', async () => {
      await expectEligibility(true);
      const first = await request(app.getHttpServer())
        .get(renewal)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      expect(findFirst).toHaveBeenCalledWith({
        where: { id: assetId, organizationId: 'ORG_A', deletedAt: null },
        select: expect.objectContaining({
          policies: expect.objectContaining({
            where: expect.objectContaining({ organizationId: 'ORG_A', assetId, deletedAt: null }),
          }),
        }),
      });
      const result = insuranceComparisonSchema.parse(first.body);
      expect(result.source).toBe('FIXTURE');
      expect(result.window).toEqual({
        coverage: 'THIRD_PARTY',
        validFrom: policy.validTo.toISOString(),
        validTo: '2029-03-01T00:00:00.000Z',
      });
      expect(result.offers.sampleA).toMatchObject({
        status: 'AVAILABLE',
        currency: 'IRR',
        premiumMinor: '12000000',
      });
      expect(first.text).not.toContain(policy.id);
      expect((await request(app.getHttpServer()).get(renewal).expect(200)).body).toEqual(result);
    });

    it.each([
      { id: 'INS-OTHER' },
      { organizationId: 'ORG_B' },
      { assetId: 'AST-OTHER' },
      { deletedAt: now },
      { ownershipGeneration: 1 },
    ])('conceals inaccessible source policies %#', async (override) => {
      withPolicies({ ...policy, ...override });
      const response = await request(app.getHttpServer()).get(renewal).expect(404);
      expect(response.text).not.toMatch(/ORG_B|INS_|premiumMinor/);
      expect(compare).not.toHaveBeenCalled();
    });

    it.each([
      [{ status: 'CANCELLED' }, 'INACTIVE'],
      [{ status: 'EXPIRED' }, 'EXPIRED'],
      [{ coverage: 'COMPREHENSIVE' }, 'UNSUPPORTED_COVERAGE'],
      [{ validFrom: new Date(now.getTime() + 1) }, 'NOT_STARTED'],
      [{ validTo: now }, 'EXPIRED'],
      [{ validTo: new Date(now.getTime() - 1) }, 'EXPIRED'],
      [{ validTo: new Date('2028-03-30T00:00:00Z') }, 'TOO_EARLY'],
    ] as const)(
      'rejects invalid or out-of-period policies before comparing %#',
      async (override, reason) => {
        withPolicies({ ...policy, ...override });
        await expectEligibility(false, reason);
        await request(app.getHttpServer()).get(renewal).expect(422);
        expect(compare).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['2028-02-29T00:00:00.000Z', '2028-02-29T00:00:00.000Z'],
      ['2028-02-29T20:30:00.000Z', '2028-03-01T00:00:00.000Z'],
      ['2028-03-29T23:59:59.999Z', '2028-03-30T00:00:00.000Z'],
    ])('includes both warning boundaries and never rounds back at %s', async (expiry, start) => {
      withPolicies({ ...policy, validFrom: now, validTo: new Date(expiry) });
      await expectEligibility(true);
      const response = await request(app.getHttpServer()).get(renewal).expect(200);
      expect(insuranceComparisonSchema.parse(response.body).window.validFrom).toBe(start);
    });

    const next = {
      ...policy,
      id: 'INS-NEXT',
      validFrom: policy.validTo,
      validTo: new Date('2030-01-01T00:00:00Z'),
    };
    const listPath = `/v1/assets/${assetId}/insurance-policies`;
    it.each([{ insurerName: ' \t ' }, { policyNumber: ' \t ' }])(
      'keeps incomplete history %j but compares only the eligible peer',
      async (missing) => {
        const peer = { ...policy, id: 'INS_01J00000000000000000000001', policyNumber: 'SAMPLE-2' };
        withPolicies({ ...policy, ...missing }, peer);
        const history = await request(app.getHttpServer()).get(listPath).expect(200);
        expect(history.body).toMatchObject([
          { id: policy.id, ...missing, renewalEligible: false },
          { id: peer.id, renewalEligible: true },
        ]);
        expect(history.body[0]).not.toHaveProperty('renewalOpensAt');
        expect(history.body[0]).not.toHaveProperty('renewalUnavailableReason');
        const denied = await request(app.getHttpServer()).get(renewal).expect(404);
        expect(denied.text).not.toMatch(/INS_|SAMPLE-|premiumMinor|offers/);
        expect(compare).not.toHaveBeenCalled();

        const response = await request(app.getHttpServer())
          .get(`${path}?renewalPolicyId=${peer.id}`)
          .expect(200);
        expect(insuranceComparisonSchema.parse(response.body).window.validFrom).toBe(
          peer.validTo.toISOString(),
        );
        expect(compare).toHaveBeenCalledTimes(1);
      },
    );

    it('still counts incomplete active coverage when checking for overlap', async () => {
      withPolicies(policy, { ...next, policyNumber: ' ' });
      await expectEligibility(false, 'OVERLAP');
      await request(app.getHttpServer()).get(renewal).expect(422);
      expect(compare).not.toHaveBeenCalled();
    });

    it('identifies only current-generation blockers in the authorized dossier', async () => {
      insurance = service(enabled, 30, DEFAULT_TRANSFER_INSURANCE_POLICY);
      const end = new Date('2029-03-01T00:00:00Z');
      const last = new Date(end.getTime() - 1);
      withPolicies(
        policy,
        { ...next, policyNumber: 'BLOCK-A' },
        { ...next, id: 'INS-LAST', policyNumber: 'BLOCK-B', validFrom: last },
        { ...policy, id: 'INS-BEFORE' },
        { ...next, id: 'INS-AFTER', validFrom: end },
        { ...next, id: 'INS-OLD', ownershipGeneration: 1 },
        { ...next, id: 'INS-CANCELLED', status: 'CANCELLED' },
        { ...next, id: 'INS-OTHER', coverage: 'COMPREHENSIVE' },
      );
      const response = await request(app.getHttpServer()).get(listPath).expect(200);
      expect(response.body[0]).toMatchObject({
        renewalEligible: false,
        renewalUnavailableReason: 'OVERLAP',
        renewalBlockingPolicyIds: [next.id, 'INS-LAST'],
      });
      expect(response.body.slice(1, 3)).toMatchObject([
        {
          id: next.id,
          policyNumber: 'BLOCK-A',
          validFrom: policy.validTo.toISOString(),
          validTo: next.validTo.toISOString(),
        },
        {
          id: 'INS-LAST',
          policyNumber: 'BLOCK-B',
          validFrom: last.toISOString(),
          validTo: next.validTo.toISOString(),
        },
      ]);
      const rejected = await request(app.getHttpServer()).get(renewal).expect(422);
      expect(rejected.text).not.toMatch(/BLOCK-|INS-NEXT|renewalBlockingPolicyIds/);
      expect(compare).not.toHaveBeenCalled();
    });

    it.each([
      [1, 2],
      [2, 1],
    ])(
      'keeps transferred coverage blocking without linking generations %i/%i',
      async (source, blocker) => {
        insurance = service(enabled, 30, DEFAULT_TRANSFER_INSURANCE_POLICY);
        withPolicies(
          { ...policy, ownershipGeneration: source },
          { ...next, ownershipGeneration: blocker },
        );
        await expectEligibility(false, 'OVERLAP');
        const response = await request(app.getHttpServer()).get(listPath).expect(200);
        expect(response.text).not.toContain('renewalBlockingPolicyIds');
        await request(app.getHttpServer()).get(renewal).expect(422);
      },
    );

    it('withholds blocker links from drivers and rejects mixed-tenant history', async () => {
      withPolicies(policy, next);
      context = { ...actor, roles: ['DRIVER'] };
      const history = await request(app.getHttpServer()).get(listPath).expect(200);
      expect(history.text).not.toMatch(/renewalBlockingPolicyIds|OVERLAP/);
      context = actor;
      withPolicies(policy, { ...next, organizationId: 'ORG_B' });
      const rejected = await request(app.getHttpServer()).get(listPath).expect(404);
      expect(rejected.text).not.toMatch(/INS-NEXT|renewalBlockingPolicyIds/);
    });

    it.each([policy.validTo, new Date('2029-02-28T23:59:59.999Z')])(
      'refuses duplicate coverage beginning at %s',
      async (validFrom) => {
        withPolicies(policy, { ...next, validFrom });
        await expectEligibility(false, 'OVERLAP', '2028-01-31T00:00:00.000Z');
        await request(app.getHttpServer()).get(renewal).expect(422);
        expect(compare).not.toHaveBeenCalled();
      },
    );

    it('rejects duplicate policy IDs before returning renewal decisions', async () => {
      withPolicies(policy, { ...policy, insurerName: ' ' });
      const rejected = await request(app.getHttpServer()).get(listPath).expect(404);
      expect(rejected.text).not.toMatch(/renewalEligible|SAMPLE-|premiumMinor/);
      expect(compare).not.toHaveBeenCalled();
    });

    it('allows adjacent, cancelled and unrelated coverage', async () => {
      withPolicies(
        policy,
        { ...policy, id: 'INS-PREV' },
        { ...next, validFrom: new Date('2029-03-01T00:00:00Z') },
        { ...next, id: 'INS-CANCELLED', status: 'CANCELLED' },
        { ...next, id: 'INS-COMPREHENSIVE', coverage: 'COMPREHENSIVE' },
        { ...next, id: 'INS-PRIOR', ownershipGeneration: 1 },
      );
      await expectEligibility(true);
      await request(app.getHttpServer()).get(renewal).expect(200);
    });
  });
});
