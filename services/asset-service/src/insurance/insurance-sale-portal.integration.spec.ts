import { randomUUID } from 'node:crypto';
import { Logger, type INestApplication } from '@nestjs/common';
import { z } from 'zod';
import type {
  InsuranceComparison,
  InsuranceWindow,
} from '@rasta/contracts/dist/common/insurance-quotes';
import { expectNotDisclosed } from '@rasta/testing';
import { attemptDelegate } from '../../test/insurance-attempt-store';
import {
  connectInsurancePortal,
  createInsurancePortalApp,
  env,
  freezePortalTime,
  portal,
  portalSession,
  profile,
} from '../../test/insurance-portal';
import type { AssetRepository } from '../asset/asset.repository';
import type { AssetService } from '../asset/asset.service';
import { hashRequest } from '../asset/idempotency';
import type { LocalQuoteAdapter } from './insurance-quote-comparison';
import { fixtureOffers, fixtureSaleWindow, insuranceQuoteResponseSchema } from './insurance-quotes';
import { createInsuranceService } from './insurance.service';
import { NewSaleAttemptStore } from './new-sale-attempt-store';
import { FixtureNewSaleProvider } from './new-sale-issuance';
import { simulationResponseSchema } from './renewal-issuance';

const session = portalSession('ORG_1');
const assetId = 'AST_01J00000000000000000000000';
const now = new Date('2028-02-28T23:59:30Z');
const tomorrow = new Date('2028-02-29T00:00:01Z');
const opaqueSelection = /^[\w-]{43}$/;
const sealedDraft = /^[\w-]+\.\.[\w-]+\.[\w-]+\.[\w-]+$/;
const pairedDrafts = {
  sampleA: expect.stringMatching(sealedDraft),
  sampleB: expect.stringMatching(sealedDraft),
};
const window = fixtureSaleWindow(now);
const policyScope = { organizationId: session.organizationId, assetId, deletedAt: null };
const saleAttemptScope = {
  organizationId: session.organizationId,
  endpoint: 'insurance:new-sale:fixture:v1',
};
const overlappingPolicy = {
  ...policyScope,
  id: 'INS_01J00000000000000000000000',
  ownershipGeneration: 0,
  status: 'ACTIVE',
  coverage: window.coverage,
  validFrom: new Date(window.validFrom),
  validTo: new Date(window.validTo),
};
const offer = fixtureOffers.sampleB;
const highPremium = { ...offer, premiumMinor: '9007199254740993' };
const terms = { sample: 'sampleB', window, offer };
const simulated = { kind: 'SIMULATED', ...terms, policyLookup: expect.any(String) };
const simulationAudit = expect.objectContaining({
  operation: 'NEW_SALE_SIMULATION',
  status: 'SIMULATED',
  assetId,
  organizationId: session.organizationId,
  userId: session.subject,
  correlationId: 'corr-sample',
});

function adapter(adapterId: string, provider = new FixtureNewSaleProvider()) {
  return {
    adapterId,
    quote: jest.fn(async (window: InsuranceWindow) => ({ window, offer })),
    simulate: jest.fn(provider.simulate.bind(provider)),
    lookup: jest.fn(provider.lookup.bind(provider)),
  };
}
type Adapter = ReturnType<typeof adapter>;

describe('new insurance sale through the portal and asset HTTP API', () => {
  let app: INestApplication;
  let attempts: ReturnType<typeof attemptDelegate>;
  let sampleA: Adapter;
  let sampleB: Adapter;
  let corruptProof: false | 'receiptProof' | 'saleAdapterProof' | 'refusalProof';
  let loseReply: boolean;
  let replaceOnPost: Adapter | undefined;
  let overlapOnPost: boolean;
  let transferOnPost: boolean;
  let fixtureQuotes: boolean;
  let policies: (typeof overlappingPolicy)[];
  const transfers: { id: string }[] = [];
  const firstBindings: string[] = [];
  const bindings: string[] = [];
  const posts: { key: string | null; body: unknown; status: number }[] = [];
  const replies: unknown[] = [];

  function transferAwayAndBack(): void {
    transfers.push({ id: 'private-outbound' }, { id: 'private-return' });
  }

  async function start(selected?: Adapter, first: LocalQuoteAdapter = sampleA): Promise<void> {
    fixtureQuotes = selected === undefined;
    const repository = {
      client: {
        asset: {
          findFirst: ({
            where,
            select,
          }: {
            where: { id: string; organizationId: string; deletedAt: null };
            select: {
              policies?: false | { where: typeof policyScope };
              transfers?: { where: Pick<typeof policyScope, 'organizationId' | 'assetId'> };
            };
          }) =>
            where.id === assetId &&
            where.organizationId === session.organizationId &&
            where.deletedAt === null
              ? {
                  organizationId: where.organizationId,
                  status: 'ACTIVE',
                  ownershipGeneration: transfers.length,
                  transfers:
                    select.transfers?.where.organizationId === where.organizationId &&
                    select.transfers.where.assetId === where.id
                      ? [...transfers]
                      : undefined,
                  policies:
                    select.policies &&
                    select.policies.where.organizationId === where.organizationId &&
                    select.policies.where.assetId === where.id &&
                    select.policies.where.deletedAt === null
                      ? [...policies]
                      : [],
                }
              : null,
        },
        idempotencyKey: attempts,
      },
    } as unknown as AssetRepository;
    const insurance = createInsuranceService(
      repository,
      {} as AssetService,
      { EXPIRY_WARNING_DAYS: 30, RASTA_PROVINCE_PROFILE: profile },
      undefined,
      selected ? undefined : { simulate: sampleB.simulate, lookup: sampleB.lookup },
      undefined,
      selected && { sampleA: first, sampleB: selected },
    );
    app = await createInsurancePortalApp(repository, insurance);
  }

  async function replace(selected?: Adapter, first: LocalQuoteAdapter = sampleA): Promise<void> {
    await app.close();
    await start(selected, first);
  }

  beforeEach(async () => {
    freezePortalTime(now);
    transfers.length = firstBindings.length = bindings.length = posts.length = replies.length = 0;
    policies = [];
    corruptProof = false;
    loseReply = false;
    replaceOnPost = undefined;
    overlapOnPost = false;
    transferOnPost = false;
    attempts = attemptDelegate();
    jest.spyOn(attempts, 'createMany');
    sampleA = adapter('offline-a');
    sampleA.quote.mockRejectedValue(new Error('private outage'));
    sampleB = adapter('selected-b');
    await start(sampleB);

    connectInsurancePortal(session, assetId, () => app, {
      beforePost: async () => {
        if (replaceOnPost) await replace(replaceOnPost);
        if (overlapOnPost) policies.push(overlappingPolicy);
        if (transferOnPost) transferAwayAndBack();
      },
      onQuote: (response) => {
        const { saleBindings } = insuranceQuoteResponseSchema.parse(response.body);
        if (!saleBindings) throw new Error('Missing adapter bindings');
        firstBindings.push(saleBindings.sampleA);
        bindings.push(saleBindings.sampleB);
      },
      onSimulation: (response, key, body) => {
        posts.push({ key, body, status: response.status });
        replies.push(response.body);
        if (loseReply) throw new Error('lost simulation reply');
        return corruptProof
          ? JSON.stringify({ ...response.body, [corruptProof]: 'x'.repeat(43) })
          : response.text;
      },
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    await app?.close();
  });

  async function comparison(
    offers: InsuranceComparison['offers'],
    disclosure: { coverageOverlap?: true } = {},
    expectedWindow = window,
  ) {
    const result = await portal.fetchInsuranceQuotes(session, assetId);
    expect(result).toEqual({
      kind: 'OK',
      data: { source: 'FIXTURE', window: expectedWindow, offers, ...disclosure },
      review: {
        assetId,
        renewalPolicyId: null,
        csrfToken: session.csrfToken,
        recoveryKey: expect.any(String),
        tokens: {
          ...(offers.sampleA.status === 'AVAILABLE' && { sampleA: expect.any(String) }),
          ...(offers.sampleB.status === 'AVAILABLE' && { sampleB: expect.any(String) }),
        },
        selections: {
          ...(offers.sampleA.status === 'AVAILABLE' && {
            sampleA: expect.stringMatching(opaqueSelection),
          }),
          ...(offers.sampleB.status === 'AVAILABLE' && {
            sampleB: expect.stringMatching(opaqueSelection),
          }),
        },
        ...(offers.sampleA.status === 'AVAILABLE' &&
          offers.sampleB.status === 'AVAILABLE' && {
            saleDrafts: pairedDrafts,
          }),
      },
    });
    expectNotDisclosed(result, [
      ...firstBindings,
      ...bindings,
      ...transfers.map(({ id }) => id),
      ...policies.map((policy) => policy.id),
      sampleA.adapterId,
      sampleB.adapterId,
      'private outage',
    ]);
    return z
      .object({
        review: z.object({
          recoveryKey: z.string(),
          tokens: z.record(z.string(), z.string().min(1)),
          selections: z.record(z.string(), z.string().regex(opaqueSelection)),
          saleDrafts: z.record(z.string(), z.string().regex(sealedDraft)).optional(),
        }),
      })
      .parse(result).review;
  }

  function quote(selected = offer, disclosure: { coverageOverlap?: true } = {}) {
    return comparison(
      {
        sampleA: fixtureQuotes ? fixtureOffers.sampleA : { status: 'UNAVAILABLE' },
        sampleB: selected,
      },
      disclosure,
    );
  }

  async function reviewToken(
    token: string,
    selected: typeof offer,
    sample: keyof InsuranceComparison['offers'] = 'sampleB',
    expectedWindow = window,
  ) {
    const result = await portal.reviewInsuranceQuote(session, assetId, null, token);
    expect(result).toEqual({
      kind: 'REVIEWED',
      sample,
      window: expectedWindow,
      offer: selected,
      confirmation: expect.any(String),
      recoveryReference: expect.any(String),
    });
    expectNotDisclosed(result, [
      ...firstBindings,
      ...bindings,
      sampleA.adapterId,
      sampleB.adapterId,
      session.accessToken,
    ]);
    return z
      .object({ confirmation: z.string().min(1), recoveryReference: z.string().min(1) })
      .parse(result);
  }

  async function review(selected = offer) {
    const choice = await quote(selected);
    return { ...choice, ...(await reviewToken(choice.tokens.sampleB, selected)) };
  }

  function confirm(token: string): Promise<unknown> {
    return portal.confirmInsuranceSimulation(session, assetId, null, token);
  }

  function status(reference: string): Promise<unknown> {
    return portal.confirmInsuranceSimulation(session, assetId, null, reference, 'NEW_SALE_STATUS');
  }

  function pendingStatus(reference: string): Promise<unknown> {
    return portal.confirmInsuranceSimulation(
      session,
      assetId,
      null,
      reference,
      'PENDING_SALE_STATUS',
    );
  }

  function submission(
    selected = offer,
    disclosure: { coverageOverlap?: true } = {},
    adapterBinding = bindings[0],
    sample: keyof InsuranceComparison['offers'] = 'sampleB',
  ) {
    return {
      selection: {
        kind: 'REVIEWED',
        sample,
        window,
        offer: selected,
        ...disclosure,
        adapterBinding,
      },
      receipt: 'BOUND_V1',
    };
  }

  function noDispatch(...other: Adapter[]): void {
    for (const provider of [sampleA, sampleB, ...other])
      expect(provider.simulate).not.toHaveBeenCalled();
    expect(attempts.createMany).not.toHaveBeenCalled();
  }

  async function expectIdempotentSimulation(
    confirmation: string,
    disclosure: { coverageOverlap?: true } = {},
    adapterBinding = bindings[0],
    selected = offer,
  ): Promise<void> {
    noDispatch();
    const receipt = { ...simulated, offer: selected };
    await expect(confirm(confirmation)).resolves.toEqual(receipt);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    await expect(confirm(confirmation)).resolves.toEqual(receipt);
    expect(posts).toHaveLength(2);
    expect(posts[0]).toEqual({
      key: expect.any(String),
      body: submission(selected, disclosure, adapterBinding),
      status: 200,
    });
    expect(z.uuid().safeParse(posts[0]?.key).success).toBe(true);
    expect(posts[1]).toEqual(posts[0]);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
  }

  it('reviews only the available offer and binds the simulated receipt to a single dispatch', async () => {
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const { confirmation, recoveryReference } = await review();
    expect(sampleA.quote).toHaveBeenCalled();
    expect(bindings).toHaveLength(2);
    await expectIdempotentSimulation(confirmation);
    expect(await attempts.findMany({ where: saleAttemptScope })).toMatchObject([
      { state: 'COMPLETED', responseBody: { status: 'SIMULATED' } },
    ]);
    await replace(sampleB);
    jest.setSystemTime(tomorrow);
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    await expect(status(recoveryReference)).resolves.toEqual(simulated);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(policies).toEqual([]);
    expect(audit).toHaveBeenCalledWith(simulationAudit);
    expectNotDisclosed(audit.mock.calls, [
      ...bindings,
      offer.premiumMinor,
      offer.deductibleMinor,
      session.accessToken,
      confirmation,
      recoveryReference,
    ]);
  });

  it('refuses stale and unsigned terms during a comparison-only outage and hands off only the recovered sale', async () => {
    sampleA.quote.mockResolvedValue({ window, offer: highPremium });
    sampleB.quote.mockRejectedValue(new Error('private outage'));
    const offers = { sampleA: highPremium, sampleB: { status: 'UNAVAILABLE' } } as const;
    const { tokens } = await comparison(offers);
    const { confirmation } = await reviewToken(tokens.sampleA, highPremium, 'sampleA');
    await replace(sampleB, {
      adapterId: sampleA.adapterId,
      quote: sampleA.quote,
      capability: 'COMPARISON_ONLY',
    });
    await expect(portal.fetchInsuranceQuotes(session, assetId)).resolves.toEqual({
      kind: 'OK',
      data: {
        source: 'FIXTURE',
        window,
        offers,
        saleCapabilities: { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' },
      },
      review: {
        assetId,
        renewalPolicyId: null,
        csrfToken: session.csrfToken,
        recoveryKey: expect.any(String),
        tokens: {},
      },
    });
    await expect(
      portal.reviewInsuranceQuote(session, assetId, null, tokens.sampleA),
    ).resolves.toEqual({
      kind: 'CHANGED',
    });
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    await expect(
      portal.reviewInsuranceQuote(session, assetId, null, JSON.stringify(highPremium)),
    ).resolves.toBeUndefined();
    expect(posts).toHaveLength(0);
    noDispatch();
    expect(await attempts.findMany({ where: saleAttemptScope })).toEqual([]);
    expect(policies).toEqual([]);

    sampleB.quote.mockResolvedValue({ window, offer });
    const recovered = await portal.fetchInsuranceQuotes(session, assetId);
    expect(recovered).toMatchObject({
      kind: 'OK',
      data: {
        window,
        offers: { sampleA: highPremium, sampleB: offer },
        saleCapabilities: { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' },
      },
    });
    const { tokens: fresh } = z
      .object({
        review: z.object({
          tokens: z.strictObject({ sampleB: z.string().min(1) }),
          selections: z.strictObject({ sampleB: z.string().regex(opaqueSelection) }),
        }),
      })
      .parse(recovered).review;
    const signed = await reviewToken(fresh.sampleB, offer);
    await expectIdempotentSimulation(signed.confirmation, {}, bindings.at(-1));
    expect(policies).toEqual([]);
  });

  it('keeps both prices across a capability change, retires the old review and recovers only the signed sale', async () => {
    sampleA.quote.mockResolvedValue({ window, offer: highPremium });
    const offers = { sampleA: highPremium, sampleB: offer };
    const previous = await comparison(offers);
    const stale = await reviewToken(previous.tokens.sampleA, highPremium, 'sampleA');
    const comparisonOnly = {
      adapterId: sampleA.adapterId,
      quote: sampleA.quote,
      capability: 'COMPARISON_ONLY' as const,
    };
    await replace(sampleB, comparisonOnly);
    await expect(
      portal.reviewInsuranceQuote(session, assetId, null, previous.tokens.sampleA),
    ).resolves.toEqual({ kind: 'CHANGED' });
    await expect(confirm(stale.confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    expect(posts).toHaveLength(0);
    noDispatch();

    const fresh = await portal.fetchInsuranceQuotes(session, assetId);
    expect(fresh).toEqual({
      kind: 'OK',
      data: {
        source: 'FIXTURE',
        window,
        offers,
        saleCapabilities: { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' },
      },
      review: {
        assetId,
        renewalPolicyId: null,
        csrfToken: session.csrfToken,
        recoveryKey: expect.any(String),
        tokens: { sampleB: expect.any(String) },
        selections: { sampleB: expect.stringMatching(opaqueSelection) },
        saleDrafts: { sampleB: expect.stringMatching(sealedDraft) },
      },
    });
    expectNotDisclosed(fresh, [
      sampleA.adapterId,
      sampleB.adapterId,
      ...bindings,
      session.accessToken,
    ]);
    const {
      review: { tokens, recoveryKey },
    } = z
      .object({
        review: z.object({
          tokens: z.strictObject({ sampleB: z.string().min(1) }),
          recoveryKey: z.string(),
        }),
      })
      .parse(fresh);
    const { confirmation, recoveryReference } = await reviewToken(tokens.sampleB, offer);
    await expectIdempotentSimulation(confirmation);

    jest.setSystemTime(tomorrow);
    await replace(sampleB, comparisonOnly);
    const beforeExpiryCheck = posts.length;
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    expect(posts).toHaveLength(beforeExpiryCheck);
    const reads = bindings.length;
    await expect(status(recoveryReference)).resolves.toEqual(simulated);
    await expect(portal.recoverInsuranceNewSale(session, assetId, recoveryKey)).resolves.toEqual(
      simulated,
    );
    expect(bindings).toHaveLength(reads);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
  });

  type SaleAlternative = { token: string; recoveryKey: string; adapterBinding: string };

  async function expectReconfirmedAlternative(
    choose: () => Promise<SaleAlternative>,
    selected: typeof offer,
  ): Promise<void> {
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const { token, recoveryKey, adapterBinding } = await choose();
    const fresh = await reviewToken(token, selected);
    expect(posts).toHaveLength(0);
    await expectIdempotentSimulation(fresh.confirmation, {}, adapterBinding, selected);
    expect(audit).toHaveBeenCalledWith(simulationAudit);
    const key = z.uuid().parse(posts[0]?.key);
    const { reference } = z.object({ reference: z.string().min(1) }).parse(replies[0]);
    const saved = await attempts.findMany({ where: saleAttemptScope });
    expect(saved).toMatchObject([
      { key: hashRequest({ organizationId: session.organizationId, key }), state: 'COMPLETED' },
    ]);
    expect(saved[0]?.responseBody).toEqual({ status: 'SIMULATED', reference });
    expectNotDisclosed(
      [saved, audit.mock.calls],
      [
        key,
        ...bindings,
        highPremium.premiumMinor,
        selected.premiumMinor,
        selected.deductibleMinor,
        session.accessToken,
        token,
        fresh.confirmation,
        fresh.recoveryReference,
      ],
    );
    jest.setSystemTime(tomorrow);
    await expect(confirm(fresh.confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    expect(posts).toHaveLength(2);
    const reads = bindings.length;
    const receipt = { ...simulated, offer: selected };
    await expect(status(fresh.recoveryReference)).resolves.toEqual(receipt);
    await expect(portal.recoverInsuranceNewSale(session, assetId, recoveryKey)).resolves.toEqual(
      receipt,
    );
    expect(bindings).toHaveLength(reads);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(policies).toEqual([]);
  }

  describe('selected sale becomes comparison-only', () => {
    async function alternative(stage: 'review' | 'confirmation'): Promise<SaleAlternative> {
      sampleA.quote.mockImplementation(async (window) => ({ window, offer: highPremium }));
      const offers = { sampleA: highPremium, sampleB: offer };
      const { tokens, recoveryKey } = await comparison(offers);
      const original =
        stage === 'review'
          ? tokens.sampleA
          : (await reviewToken(tokens.sampleA, highPremium, 'sampleA')).confirmation;
      await replace(sampleB, {
        adapterId: sampleA.adapterId,
        quote: sampleA.quote,
        capability: 'COMPARISON_ONLY',
      });
      const reads = bindings.length;
      const changed =
        stage === 'review'
          ? await portal.reviewInsuranceQuote(session, assetId, null, original, 'COMPARE')
          : await portal.confirmInsuranceSimulation(session, assetId, null, original, 'CONFIRM');
      expect(bindings).toHaveLength(reads + 1);
      expect(changed).toEqual({
        kind: 'CHANGED',
        replacement: {
          kind: 'COMPARISON',
          quote: {
            source: 'FIXTURE',
            window,
            offers,
            saleCapabilities: { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' },
          },
          tokens: { sampleB: expect.any(String) },
          selections: { sampleB: expect.stringMatching(opaqueSelection) },
          saleDrafts: { sampleB: expect.stringMatching(sealedDraft) },
        },
      });
      expectNotDisclosed(changed, [
        ...firstBindings.slice(0, reads),
        ...bindings,
        sampleA.adapterId,
        sampleB.adapterId,
        session.accessToken,
        original,
      ]);
      const { replacement } = z
        .object({
          replacement: z.object({ tokens: z.strictObject({ sampleB: z.string().min(1) }) }),
        })
        .parse(changed);
      const token = replacement.tokens.sampleB;
      const adapterBinding = z.string().min(1).parse(bindings.at(-1));
      await expect(confirm(token)).resolves.toBeUndefined();
      expect(posts).toHaveLength(0);
      noDispatch();
      return { token, recoveryKey, adapterBinding };
    }

    it.each(['review', 'confirmation'] as const)(
      'requires reselection after %s and stores only the reconfirmed local receipt',
      async (stage) => {
        await expectReconfirmedAlternative(() => alternative(stage), offer);
      },
    );

    it('rejects another tenant before reading or dispatching the alternative', async () => {
      const { token } = await alternative('review');
      const fresh = await reviewToken(token, offer);
      const foreign = { ...portalSession('ORG_2'), csrfToken: session.csrfToken };
      const reads = bindings.length;
      await expect(
        portal.reviewInsuranceQuote(foreign, assetId, null, token, 'COMPARE'),
      ).resolves.toBeUndefined();
      await expect(
        portal.confirmInsuranceSimulation(foreign, assetId, null, fresh.confirmation, 'CONFIRM'),
      ).resolves.toBeUndefined();
      expect(bindings).toHaveLength(reads);
      expect(posts).toHaveLength(0);
      noDispatch();
      expect(policies).toEqual([]);
    });

    it('refuses the replacement and its confirmation after an ownership change at the same price', async () => {
      const { token, adapterBinding } = await alternative('confirmation');
      const fresh = await reviewToken(token, offer);
      transferAwayAndBack();
      await expect(
        portal.reviewInsuranceQuote(session, assetId, null, token, 'COMPARE'),
      ).resolves.toEqual({ kind: 'CHANGED' });
      expect(bindings.at(-1)).not.toBe(adapterBinding);
      await expect(
        portal.confirmInsuranceSimulation(session, assetId, null, fresh.confirmation, 'CONFIRM'),
      ).resolves.toEqual({ kind: 'CHANGED' });
      expect(posts).toHaveLength(0);
      noDispatch();
      expect(await attempts.findMany({ where: saleAttemptScope })).toEqual([]);
      expect(policies).toEqual([]);
    });
  });

  describe('two available local sale offers', () => {
    const first = { ...fixtureOffers.sampleA, premiumMinor: '9007199254740992' };
    const second = { ...highPremium, deductibleMinor: '1000001' };
    const disclosure = { coverageOverlap: true } as const;

    it('resumes only a matching choice, then persists one attempt on fresh confirmation and replay', async () => {
      policies.push(overlappingPolicy);
      sampleA.quote.mockResolvedValue({ window, offer: first });
      sampleB.quote.mockResolvedValue({ window, offer: second });
      const offers = { sampleA: first, sampleB: second };
      const saved = await comparison(offers, disclosure);
      const original = await reviewToken(saved.tokens.sampleB, second);
      const key = saved.selections.sampleB;
      await expect(confirm(key)).resolves.toBeUndefined();
      const loaded = await comparison(offers, disclosure);
      expect(loaded.selections.sampleB).toBe(key);
      expect(loaded.selections.sampleA).not.toBe(key);
      expect(posts).toHaveLength(0);
      noDispatch();
      const { confirmation } = await reviewToken(loaded.tokens.sampleB, second);
      expect(confirmation).not.toBe(original.confirmation);
      await expectIdempotentSimulation(confirmation, disclosure, bindings[0], second);
      expect(await attempts.findMany({ where: saleAttemptScope })).toMatchObject([
        { state: 'COMPLETED', responseBody: { status: 'SIMULATED' } },
      ]);
    });

    it('reopens a repriced unsubmitted choice for comparison and dispatches only a freshly confirmed sale once', async () => {
      sampleA.quote.mockResolvedValue({ window, offer: first });
      sampleB.quote.mockResolvedValue({ window, offer: second });
      const saved = await comparison({ sampleA: first, sampleB: second });
      const draft = z.string().regex(sealedDraft).parse(saved.saleDrafts?.sampleB);
      const original = await reviewToken(saved.tokens.sampleB, second);
      const current = { ...second, premiumMinor: first.premiumMinor };
      sampleB.quote.mockResolvedValue({ window, offer: current });
      const offers = { sampleA: first, sampleB: current };
      const loaded = await comparison(offers);
      const reopened = await portal.freshInsuranceComparison(
        session,
        assetId,
        null,
        loaded.recoveryKey,
        draft,
      );
      expect(reopened).toEqual({
        kind: 'COMPARISON',
        previousSale: { sample: 'sampleB', window, offer: second },
        quote: { source: 'FIXTURE', window, offers },
        selections: loaded.selections,
        tokens: { sampleA: expect.any(String), sampleB: expect.any(String) },
        saleDrafts: pairedDrafts,
      });
      expectNotDisclosed(reopened, [
        draft,
        original.confirmation,
        ...firstBindings,
        ...bindings,
        session.accessToken,
      ]);
      const { tokens } = z
        .object({ tokens: z.object({ sampleB: z.string().min(1) }) })
        .parse(reopened);
      expect(tokens.sampleB).not.toBe(saved.tokens.sampleB);
      await expect(confirm(draft)).resolves.toBeUndefined();
      await expect(confirm(tokens.sampleB)).resolves.toBeUndefined();
      await expect(confirm(original.confirmation)).resolves.toMatchObject({ kind: 'CHANGED' });
      const fresh = await reviewToken(tokens.sampleB, current);
      expect(fresh.confirmation).not.toBe(original.confirmation);
      expect(posts).toHaveLength(0);
      noDispatch();
      expect(await attempts.findMany({ where: saleAttemptScope })).toEqual([]);
      await expectIdempotentSimulation(fresh.confirmation, {}, bindings[0], current);
      expect(await attempts.findMany({ where: saleAttemptScope })).toMatchObject([
        { state: 'COMPLETED', responseBody: { status: 'SIMULATED' } },
      ]);
      expect(policies).toEqual([]);
    });

    it.each(['price', 'expiry', 'ownership'])(
      'retires the saved choice after a change in %s without recording an attempt',
      async (change) => {
        sampleA.quote.mockImplementation(async (window) => ({ window, offer: first }));
        sampleB.quote.mockImplementation(async (window) => ({ window, offer: second }));
        const saved = await comparison({ sampleA: first, sampleB: second });
        const original = await reviewToken(saved.tokens.sampleB, second);
        const current =
          change === 'price' ? { ...second, premiumMinor: first.premiumMinor } : second;
        if (change === 'expiry') jest.setSystemTime(tomorrow);
        if (change === 'ownership') transferAwayAndBack();
        sampleB.quote.mockImplementation(async (window) => ({ window, offer: current }));
        const loaded = await comparison(
          { sampleA: first, sampleB: current },
          {},
          change === 'expiry' ? fixtureSaleWindow(tomorrow) : window,
        );
        expect(loaded.selections.sampleB).not.toBe(saved.selections.sampleB);
        const changed = await portal.reviewInsuranceQuote(
          session,
          assetId,
          null,
          saved.tokens.sampleB,
        );
        expect(changed).toMatchObject({ kind: 'CHANGED' });
        await expect(confirm(original.confirmation)).resolves.toMatchObject({ kind: 'CHANGED' });
        if (change === 'price') {
          expect(changed).toHaveProperty('restartSelection', loaded.selections.sampleB);
        } else {
          expect(changed).not.toHaveProperty('restartSelection');
          const draft = z.string().regex(sealedDraft).parse(saved.saleDrafts?.sampleB);
          sampleB.quote.mockImplementation(async (window) => ({
            window,
            offer: { ...second, premiumMinor: first.premiumMinor },
          }));
          await expect(
            portal.freshInsuranceComparison(session, assetId, null, loaded.recoveryKey, draft),
          ).resolves.toBeUndefined();
        }
        expect(posts).toHaveLength(0);
        noDispatch();
        expect(await attempts.findMany({ where: saleAttemptScope })).toEqual([]);
      },
    );

    async function reviewSecond() {
      policies.push(overlappingPolicy);
      sampleA.quote.mockResolvedValue({ window, offer: first });
      sampleB.quote.mockResolvedValue({ window, offer: second });
      const { tokens, recoveryKey } = await comparison(
        { sampleA: first, sampleB: second },
        disclosure,
      );
      expect(sampleA.quote).toHaveBeenCalledWith(window);
      expect(sampleB.quote).toHaveBeenCalledWith(window);
      expect(firstBindings[0]).not.toBe(bindings[0]);
      expect(tokens.sampleA).not.toBe(tokens.sampleB);
      const reviewed = await reviewToken(tokens.sampleB, second);
      return { tokens, recoveryKey, ...reviewed };
    }

    it('binds the second premium and overlap disclosure to one simulated dispatch on replay', async () => {
      const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const { tokens, confirmation, recoveryReference } = await reviewSecond();
      await expectIdempotentSimulation(confirmation, disclosure, bindings[0], second);
      expect(audit).toHaveBeenCalledWith(simulationAudit);
      expectNotDisclosed(audit.mock.calls, [
        ...firstBindings,
        ...bindings,
        sampleA.adapterId,
        sampleB.adapterId,
        first.premiumMinor,
        first.deductibleMinor,
        second.premiumMinor,
        second.deductibleMinor,
        overlappingPolicy.id,
        session.accessToken,
        tokens.sampleA,
        tokens.sampleB,
        confirmation,
        recoveryReference,
      ]);
    });

    it('rejects the other reviewed offer under the accepted key and replays the original receipt', async () => {
      const { tokens, confirmation, recoveryReference } = await reviewSecond();
      noDispatch();
      const original = await confirm(confirmation);
      expect(original).toEqual({ ...simulated, offer: second });
      expect(sampleB.simulate).toHaveBeenCalledTimes(1);
      const key = z.uuidv4().parse(posts[0]?.key);
      const receipt = simulationResponseSchema.parse(replies[0]);
      if (receipt.status !== 'SIMULATED' || !('receiptProof' in receipt))
        throw new Error('Missing signed sale receipt');
      const rewrites = jest.spyOn(attempts, 'updateMany');

      // Collide the submission IDs while the portal signs a genuine review of the other offer.
      const crypto = jest.requireActual<{ randomUUID: typeof randomUUID }>('node:crypto');
      const uuid = jest
        .spyOn(crypto, 'randomUUID')
        .mockReturnValue(key as ReturnType<typeof randomUUID>);
      const sibling = await reviewToken(tokens.sampleA, first, 'sampleA').finally(() =>
        uuid.mockRestore(),
      );
      const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const diagnostics = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(confirm(sibling.confirmation)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      expect(replies[1]).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'NEW_SALE_SIMULATION', status: 'FAILED' }),
      );
      expectNotDisclosed(
        [replies[1], audit.mock.calls, diagnostics.mock.calls],
        [
          key,
          receipt.reference,
          receipt.receiptProof,
          ...firstBindings,
          ...bindings,
          sampleA.adapterId,
          sampleB.adapterId,
          first.premiumMinor,
          first.deductibleMinor,
          second.premiumMinor,
          second.deductibleMinor,
          session.accessToken,
          confirmation,
          recoveryReference,
          sibling.confirmation,
          sibling.recoveryReference,
        ],
      );

      await expect(confirm(confirmation)).resolves.toEqual(original);
      const accepted = { key, body: submission(second, disclosure), status: 200 };
      expect(posts).toEqual([
        accepted,
        { key, body: submission(first, disclosure, firstBindings[0], 'sampleA'), status: 409 },
        accepted,
      ]);
      expect(replies[2]).toEqual(receipt);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(rewrites).not.toHaveBeenCalled();
      expect(sampleB.simulate).toHaveBeenCalledTimes(1);
      expect(sampleA.simulate).not.toHaveBeenCalled();
      expect(sampleA.lookup).not.toHaveBeenCalled();
      expect(sampleB.lookup).not.toHaveBeenCalled();
    });

    it('requires a fresh review when the second offer is withdrawn before confirmation', async () => {
      const { tokens, confirmation } = await reviewSecond();
      sampleB.quote.mockRejectedValue(new Error('private outage'));
      await expect(confirm(confirmation)).resolves.toEqual({ kind: 'CHANGED' });
      await expect(
        portal.reviewInsuranceQuote(session, assetId, null, tokens.sampleB),
      ).resolves.toEqual({ kind: 'UNAVAILABLE' });

      const fresh = await comparison(
        { sampleA: first, sampleB: { status: 'UNAVAILABLE' } },
        disclosure,
      );
      await expect(confirm(fresh.tokens.sampleA)).resolves.toBeUndefined();
      await reviewToken(fresh.tokens.sampleA, first, 'sampleA');
      expect(posts).toHaveLength(0);
      noDispatch();
    });

    it.each(['withdrawn', 'repriced'] as const)(
      'proves a lost refusal for a %s offer before a fresh review and one replacement receipt',
      async (change) => {
        const { confirmation, recoveryReference, recoveryKey } = await reviewSecond();
        const repriced = { ...second, premiumMinor: first.premiumMinor };
        // The portal and pre-claim reads still agree. Only the post-claim read changes.
        sampleB.quote
          .mockResolvedValueOnce({ window, offer: second })
          .mockResolvedValueOnce({ window, offer: second });
        if (change === 'withdrawn') sampleB.quote.mockRejectedValue(new Error('private outage'));
        else sampleB.quote.mockResolvedValue({ window, offer: repriced });
        loseReply = true;
        await expect(
          portal.confirmInsuranceSimulation(session, assetId, null, confirmation, 'CONFIRM'),
        ).resolves.toEqual({ kind: 'RETRY', confirmation });
        loseReply = false;
        expect(posts).toEqual([
          { key: expect.any(String), body: submission(second, disclosure), status: 422 },
        ]);
        const original = await attempts.findMany({ where: saleAttemptScope });
        expect(original).toMatchObject([
          { state: 'COMPLETED', responseBody: { status: 'UNVERIFIED' } },
        ]);
        await replace(sampleB);
        const reads = bindings.length;
        corruptProof = 'refusalProof';
        const retry = { kind: 'RETRY', confirmation: recoveryReference };
        await expect(pendingStatus(recoveryReference)).resolves.toEqual(retry);
        expect(bindings).toHaveLength(reads);
        corruptProof = false;
        // Repeating the original snapshot cannot restore the refused selection.
        sampleB.quote.mockResolvedValueOnce({ window, offer: second });
        await expect(pendingStatus(recoveryReference)).resolves.toEqual(retry);
        const withdrawn = change === 'withdrawn';
        if (withdrawn) jest.setSystemTime(tomorrow);
        const currentWindow = withdrawn ? fixtureSaleWindow(tomorrow) : window;
        sampleA.quote.mockResolvedValue({ window: currentWindow, offer: first });
        const result = await pendingStatus(recoveryReference);
        expect(result).toEqual({
          kind: 'PRE_DISPATCH_REFUSED',
          previousTerms: { sample: 'sampleB', window, offer: second },
          replacement: {
            kind: 'COMPARISON',
            quote: {
              source: 'FIXTURE',
              window: currentWindow,
              ...disclosure,
              offers: { sampleA: first, sampleB: withdrawn ? { status: 'UNAVAILABLE' } : repriced },
            },
            tokens: {
              sampleA: expect.any(String),
              ...(!withdrawn && { sampleB: expect.any(String) }),
            },
            selections: {
              sampleA: expect.stringMatching(opaqueSelection),
              ...(!withdrawn && { sampleB: expect.stringMatching(opaqueSelection) }),
            },
            ...(!withdrawn && { saleDrafts: pairedDrafts }),
          },
        });
        const proof = z
          .strictObject({
            status: z.literal('PRE_DISPATCH_REFUSED'),
            refusalProof: z.string().length(43),
          })
          .parse(replies.at(-1));
        expectNotDisclosed(result, [
          confirmation,
          recoveryReference,
          proof.refusalProof,
          ...firstBindings,
          ...bindings,
          sampleA.adapterId,
          sampleB.adapterId,
          session.accessToken,
          'private outage',
        ]);
        expect(posts.slice(1)).toEqual(
          Array(3).fill({
            key: posts[0]?.key,
            body: {
              ...submission(second, disclosure),
              operation: 'NEW_SALE_STATUS',
              includeRefusal: true,
            },
            status: 200,
          }),
        );
        const sample = withdrawn ? 'sampleA' : 'sampleB';
        const selected = withdrawn ? first : repriced;
        const token = z
          .object({ replacement: z.object({ tokens: z.record(z.string(), z.string()) }) })
          .parse(result).replacement.tokens[sample];
        await expect(confirm(token)).resolves.toBeUndefined();
        const fresh = await reviewToken(token, selected, sample, currentWindow);
        expect(fresh.confirmation).not.toBe(confirmation);
        expect(fresh.recoveryReference).not.toBe(recoveryReference);
        expect(await attempts.findMany({ where: saleAttemptScope })).toEqual(original);
        for (const provider of [sampleA, sampleB]) {
          expect(provider.simulate).not.toHaveBeenCalled();
          expect(provider.lookup).not.toHaveBeenCalled();
        }
        const receipt = { ...simulated, sample, window: currentWindow, offer: selected };
        await expect(
          portal.confirmInsuranceSimulation(session, assetId, null, fresh.confirmation, 'CONFIRM'),
        ).resolves.toEqual(receipt);
        const key = z.uuid().parse(posts.at(-1)?.key);
        expect(key).not.toBe(posts[0]?.key);
        const { reference } = z.object({ reference: z.string() }).parse(replies.at(-1));
        await replace(sampleB);
        await expect(confirm(fresh.confirmation)).resolves.toEqual(receipt);
        await expect(pendingStatus(fresh.recoveryReference)).resolves.toEqual(receipt);
        await expect(
          portal.recoverInsuranceNewSale(session, assetId, recoveryKey),
        ).resolves.toEqual(receipt);
        expect(attempts.createMany).toHaveBeenCalledTimes(2);
        expect(await attempts.findMany({ where: saleAttemptScope })).toEqual([
          original[0],
          expect.objectContaining({
            key: hashRequest({ organizationId: session.organizationId, key }),
            state: 'COMPLETED',
            responseBody: { status: 'SIMULATED', reference },
          }),
        ]);
        expect(sampleA.simulate).toHaveBeenCalledTimes(withdrawn ? 1 : 0);
        expect(sampleB.simulate).toHaveBeenCalledTimes(withdrawn ? 0 : 1);
        expect(policies).toEqual([overlappingPolicy]);
      },
    );

    it('keeps a lost acknowledgement blocked even if the selected offer disappears', async () => {
      const { confirmation, recoveryReference } = await reviewSecond();
      sampleB.simulate.mockRejectedValueOnce(new Error('private dispatch error'));
      loseReply = true;
      await expect(confirm(confirmation)).resolves.toEqual({ kind: 'RETRY', confirmation });
      loseReply = false;
      await replace(sampleB);
      sampleB.quote.mockRejectedValue(new Error('withdrawn'));
      sampleB.lookup.mockRejectedValueOnce(new Error('private lookup error'));
      jest.setSystemTime(tomorrow);
      const reads = bindings.length;
      await expect(pendingStatus(recoveryReference)).resolves.toEqual({
        kind: 'UNVERIFIED',
        confirmation: recoveryReference,
      });
      expect(replies.at(-1)).toEqual({ status: 'UNVERIFIED' });
      expect(bindings).toHaveLength(reads);
      expect(sampleA.simulate).not.toHaveBeenCalled();
      expect(sampleB.simulate).toHaveBeenCalledTimes(1);
      expect(sampleB.lookup.mock.calls).toEqual(sampleB.simulate.mock.calls);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(policies).toEqual([overlappingPolicy]);
    });

    it.each(['withdrawn', 'repriced'] as const)(
      'recovers the separately reviewed first offer after the claimed second offer is %s',
      async (change) => {
        const { tokens, confirmation, recoveryReference, recoveryKey } = await reviewSecond();
        const diagnostics = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        sampleB.quote
          .mockResolvedValueOnce({ window, offer: second })
          .mockResolvedValueOnce({ window, offer: second });
        if (change === 'withdrawn') sampleB.quote.mockRejectedValue(new Error('private outage'));
        else
          sampleB.quote.mockResolvedValue({
            window,
            offer: { ...second, premiumMinor: first.premiumMinor },
          });
        await expect(confirm(confirmation)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        expect(posts).toEqual([
          { key: expect.any(String), body: submission(second, disclosure), status: 422 },
        ]);
        expect(attempts.createMany).toHaveBeenCalledTimes(1);
        expect(sampleA.simulate).not.toHaveBeenCalled();
        expect(sampleB.simulate).not.toHaveBeenCalled();

        await replace(sampleB);
        const stale = await confirm(confirmation);
        const { premiumMinor, deductibleMinor } = second;
        expect(stale).toEqual(
          change === 'withdrawn'
            ? { kind: 'CHANGED' }
            : {
                kind: 'CHANGED',
                repricing: {
                  sample: 'sampleB',
                  original: { premiumMinor, deductibleMinor },
                  fresh: { premiumMinor: first.premiumMinor, deductibleMinor },
                },
                restartToken: expect.any(String),
                restartSelection: expect.stringMatching(opaqueSelection),
                restartDraft: expect.stringMatching(sealedDraft),
              },
        );
        expect(posts).toHaveLength(1);
        await expect(status(recoveryReference)).resolves.toEqual({
          kind: 'UNVERIFIED',
          confirmation: recoveryReference,
        });
        const sibling = await reviewToken(tokens.sampleA, first, 'sampleA');
        jest
          .spyOn(NewSaleAttemptStore.prototype, 'finish')
          .mockRejectedValueOnce(new Error('interrupted'));
        await expect(confirm(sibling.confirmation)).resolves.toEqual({
          kind: 'RETRY',
          confirmation: sibling.confirmation,
        });
        expect(posts.at(-1)).toEqual({
          key: expect.any(String),
          body: submission(first, disclosure, firstBindings[0], 'sampleA'),
          status: 500,
        });
        expect(posts.at(-1)?.key).not.toBe(posts[0]?.key);

        const currentB = change === 'withdrawn' ? adapter('replacement-b') : sampleB;
        await replace(currentB);
        jest.setSystemTime(tomorrow);
        sampleA.quote.mockClear().mockRejectedValue(new Error('expired'));
        const beforeExpiryCheck = posts.length;
        await expect(confirm(sibling.confirmation)).resolves.toEqual({ kind: 'CHANGED' });
        expect(posts).toHaveLength(beforeExpiryCheck);
        expect(sampleA.quote).toHaveBeenCalledWith(fixtureSaleWindow(tomorrow));
        expect(sampleA.lookup).not.toHaveBeenCalled();
        for (const local of [sampleA, sampleB, currentB]) local.quote.mockClear();
        const recover = () => portal.recoverInsuranceNewSale(session, assetId, recoveryKey);
        const receipt = { ...simulated, sample: 'sampleA', offer: first };
        await expect(recover()).resolves.toEqual(receipt);
        await expect(recover()).resolves.toEqual(receipt);
        expect(sampleA.quote).not.toHaveBeenCalled();
        expect(sampleA.simulate).toHaveBeenCalledTimes(1);
        expect(sampleA.lookup.mock.calls).toEqual(sampleA.simulate.mock.calls);
        for (const other of [sampleB, currentB]) {
          expect(other.quote).not.toHaveBeenCalled();
          expect(other.simulate).not.toHaveBeenCalled();
          expect(other.lookup).not.toHaveBeenCalled();
        }
        expect(attempts.createMany).toHaveBeenCalledTimes(2);
        expectNotDisclosed(diagnostics.mock.calls, [
          'private outage',
          ...firstBindings,
          ...bindings,
          first.premiumMinor,
          second.premiumMinor,
          session.accessToken,
          confirmation,
          sibling.confirmation,
          recoveryKey,
        ]);
      },
    );

    it('rejects withdrawal after the final portal read before claiming either offer', async () => {
      const { confirmation } = await reviewSecond();
      const diagnostics = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      sampleB.quote
        .mockResolvedValueOnce({ window, offer: second })
        .mockRejectedValue(new Error('private outage'));
      await expect(confirm(confirmation)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      expect(posts).toEqual([
        { key: expect.any(String), body: submission(second, disclosure), status: 422 },
      ]);
      expectNotDisclosed(diagnostics.mock.calls, [
        'private outage',
        ...firstBindings,
        ...bindings,
        second.premiumMinor,
        session.accessToken,
        confirmation,
      ]);
      noDispatch();
    });
  });

  describe.each(['paired', 'default'])('%s sale quotes', (mode) => {
    beforeEach(async () => {
      if (mode === 'default') await replace();
    });

    it('requires a fresh review after a transfer away and back at the same price', async () => {
      const old = await review();
      const previous = bindings.at(-1);
      transferAwayAndBack();
      await expect(confirm(old.confirmation)).resolves.toEqual({ kind: 'CHANGED' });
      await expect(
        portal.reviewInsuranceQuote(session, assetId, null, old.tokens.sampleB),
      ).resolves.toEqual({ kind: 'CHANGED' });
      expect(posts).toHaveLength(0);
      noDispatch();

      const fresh = await review();
      const current = bindings.at(-1);
      expect(current).toEqual(expect.any(String));
      expect(current).not.toBe(previous);
      await expectIdempotentSimulation(fresh.confirmation, {}, current);
      jest.setSystemTime(tomorrow);
      await expect(status(fresh.recoveryReference)).resolves.toEqual(simulated);
      await expect(
        portal.recoverInsuranceNewSale(session, assetId, fresh.recoveryKey),
      ).resolves.toEqual(simulated);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(sampleB.simulate).toHaveBeenCalledTimes(1);
      expect(sampleB.lookup).not.toHaveBeenCalled();
    });

    it('rejects a return between the final quote read and POST before claiming', async () => {
      const { confirmation } = await review();
      transferOnPost = true;
      await expect(confirm(confirmation)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      expect(posts).toEqual([{ key: expect.any(String), body: submission(), status: 422 }]);
      noDispatch();
      expect(sampleB.lookup).not.toHaveBeenCalled();
    });

    it('does not recover a receipt from an earlier ownership after the quote expires', async () => {
      const old = await review();
      await expect(confirm(old.confirmation)).resolves.toEqual(simulated);
      transferAwayAndBack();
      jest.setSystemTime(tomorrow);
      await expect(status(old.recoveryReference)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      await expect(
        portal.recoverInsuranceNewSale(session, assetId, old.recoveryKey),
      ).resolves.toEqual({ kind: 'UNVERIFIED' });
      expect(sampleB.lookup).not.toHaveBeenCalled();
      expect(sampleB.simulate).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses both review and confirmation after adapter substitution at the same price', async () => {
    const { tokens, confirmation } = await review();
    const replacement = adapter('replacement-b');
    await replace(replacement);
    await quote();
    expect(bindings.at(-1)).not.toBe(bindings[0]);
    await expect(
      portal.reviewInsuranceQuote(session, assetId, null, tokens.sampleB),
    ).resolves.toEqual({ kind: 'CHANGED' });
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    expect(posts).toHaveLength(0);
    noDispatch(replacement);
  });

  it('rejects a substitution between the final quote read and POST before dispatch', async () => {
    const { confirmation } = await review();
    const diagnostics = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    replaceOnPost = adapter('replacement-b');
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    expect(posts).toEqual([{ key: expect.any(String), body: submission(), status: 422 }]);
    expectNotDisclosed(diagnostics.mock.calls, [
      ...bindings,
      sampleB.adapterId,
      replaceOnPost.adapterId,
      session.accessToken,
      confirmation,
    ]);
    noDispatch(replaceOnPost);
    expect(replaceOnPost.quote).not.toHaveBeenCalled();
  });

  describe('withdrawal at initial sale review', () => {
    async function alternative() {
      sampleA.quote.mockResolvedValue({ window, offer: fixtureOffers.sampleA });
      sampleB.quote.mockRejectedValue(new Error('private outage'));
      const { tokens, recoveryKey } = await comparison({
        sampleA: fixtureOffers.sampleA,
        sampleB: { status: 'UNAVAILABLE' },
      });
      sampleA.quote.mockRejectedValue(new Error('private outage'));
      sampleB.quote.mockImplementation(async (window) => ({ window, offer: highPremium }));
      const reads = bindings.length;
      const changed = await portal.reviewInsuranceQuote(
        session,
        assetId,
        null,
        tokens.sampleA,
        'COMPARE',
      );
      expect(bindings).toHaveLength(reads + 1);
      expect(changed).toEqual({
        kind: 'CHANGED',
        replacement: {
          kind: 'COMPARISON',
          quote: {
            source: 'FIXTURE',
            window,
            offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: highPremium },
          },
          tokens: { sampleB: expect.any(String) },
          selections: { sampleB: expect.stringMatching(opaqueSelection) },
        },
      });
      expectNotDisclosed(changed, [
        ...firstBindings,
        ...bindings,
        sampleA.adapterId,
        sampleB.adapterId,
        session.accessToken,
        tokens.sampleA,
        'private outage',
      ]);
      const { replacement } = z
        .object({
          replacement: z.object({ tokens: z.strictObject({ sampleB: z.string().min(1) }) }),
        })
        .parse(changed);
      const token = replacement.tokens.sampleB;
      await expect(confirm(token)).resolves.toBeUndefined();
      expect(posts).toHaveLength(0);
      noDispatch();
      return { token, recoveryKey, adapterBinding: z.string().min(1).parse(bindings.at(-1)) };
    }

    it('persists only the explicitly reviewed and confirmed alternative and recovers it after UTC rollover', async () => {
      await expectReconfirmedAlternative(alternative, highPremium);
    });

    it('refuses another tenant or asset before reading the alternative', async () => {
      const { token } = await alternative();
      const foreign = { ...portalSession('ORG_2'), csrfToken: session.csrfToken };
      const reads = bindings.length;
      await expect(
        portal.reviewInsuranceQuote(foreign, assetId, null, token, 'COMPARE'),
      ).resolves.toBeUndefined();
      await expect(
        portal.reviewInsuranceQuote(
          session,
          'AST_01J00000000000000000000001',
          null,
          token,
          'COMPARE',
        ),
      ).resolves.toBeUndefined();
      expect(bindings).toHaveLength(reads);
      expect(posts).toHaveLength(0);
      noDispatch();
      expect(policies).toEqual([]);
    });

    it.each(['ownership', 'adapter', 'UTC window'] as const)(
      'refuses a stale alternative after a change of %s at the same price',
      async (change) => {
        const { token, adapterBinding } = await alternative();
        const fresh = await reviewToken(token, highPremium);
        const replacement = adapter('replacement-b');
        if (change === 'ownership') transferAwayAndBack();
        if (change === 'UTC window') jest.setSystemTime(tomorrow);
        if (change === 'adapter') {
          replacement.quote.mockImplementation(async (window) => ({ window, offer: highPremium }));
          await replace(replacement);
        }
        await expect(
          portal.reviewInsuranceQuote(session, assetId, null, token, 'COMPARE'),
        ).resolves.toEqual({ kind: 'CHANGED' });
        if (change === 'adapter') expect(bindings.at(-1)).not.toBe(adapterBinding);
        await expect(confirm(fresh.confirmation)).resolves.toEqual({ kind: 'CHANGED' });
        expect(posts).toHaveLength(0);
        noDispatch(replacement);
        expect(policies).toEqual([]);
      },
    );
  });

  it('replaces a withdrawn selection before dispatch and persists only the reconfirmed alternative', async () => {
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const { confirmation, recoveryReference, recoveryKey } = await review();
    sampleB.quote.mockRejectedValue(new Error('private outage'));
    sampleA.quote.mockImplementation(async (window) => ({ window, offer: highPremium }));
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    const reads = bindings.length;
    const changed = await portal.confirmInsuranceSimulation(
      session,
      assetId,
      null,
      confirmation,
      'CONFIRM',
    );
    expect(bindings).toHaveLength(reads + 1);
    expect(changed).toEqual({
      kind: 'CHANGED',
      replacement: {
        kind: 'COMPARISON',
        quote: {
          source: 'FIXTURE',
          window,
          offers: { sampleA: highPremium, sampleB: { status: 'UNAVAILABLE' } },
        },
        tokens: { sampleA: expect.any(String) },
        selections: { sampleA: expect.stringMatching(opaqueSelection) },
      },
    });
    expectNotDisclosed(changed, [
      ...firstBindings,
      ...bindings,
      sampleA.adapterId,
      sampleB.adapterId,
      session.accessToken,
      confirmation,
      recoveryReference,
      'private outage',
    ]);
    const { replacement } = z
      .object({ replacement: z.object({ tokens: z.strictObject({ sampleA: z.string().min(1) }) }) })
      .parse(changed);
    await expect(confirm(replacement.tokens.sampleA)).resolves.toBeUndefined();
    expect(posts).toHaveLength(0);
    noDispatch();
    const fresh = await reviewToken(replacement.tokens.sampleA, highPremium, 'sampleA');
    expect(fresh.confirmation).not.toBe(confirmation);
    expect(fresh.recoveryReference).not.toBe(recoveryReference);
    expect(posts).toHaveLength(0);
    noDispatch();

    const receipt = { ...simulated, sample: 'sampleA', offer: highPremium };
    await expect(
      portal.confirmInsuranceSimulation(session, assetId, null, fresh.confirmation, 'CONFIRM'),
    ).resolves.toEqual(receipt);
    expect(posts).toEqual([
      {
        key: expect.any(String),
        body: submission(highPremium, {}, firstBindings[0], 'sampleA'),
        status: 200,
      },
    ]);
    expect(audit).toHaveBeenCalledWith(simulationAudit);
    jest.setSystemTime(tomorrow);
    await expect(confirm(fresh.confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    await expect(status(fresh.recoveryReference)).resolves.toEqual(receipt);
    await expect(portal.recoverInsuranceNewSale(session, assetId, recoveryKey)).resolves.toEqual(
      receipt,
    );
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    const key = z.uuid().parse(posts[0]?.key);
    const { reference } = z.object({ reference: z.string().min(1) }).parse(replies[0]);
    const saved = await attempts.findMany({ where: saleAttemptScope });
    expect(saved).toMatchObject([
      { key: hashRequest({ organizationId: session.organizationId, key }), state: 'COMPLETED' },
    ]);
    expect(saved[0]?.responseBody).toEqual({ status: 'SIMULATED', reference });
    expectNotDisclosed(
      [saved, audit.mock.calls],
      [
        key,
        highPremium.premiumMinor,
        highPremium.deductibleMinor,
        ...firstBindings,
        ...bindings,
        fresh.confirmation,
        fresh.recoveryReference,
      ],
    );
    expect(sampleA.simulate).toHaveBeenCalledTimes(1);
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(policies).toEqual([]);
  });

  it('returns a comparison without sale tokens when only a quote-only alternative remains', async () => {
    const { tokens, confirmation } = await review();
    sampleB.quote.mockRejectedValue(new Error('private outage'));
    sampleA.quote.mockResolvedValue({ window, offer: highPremium });
    await replace(sampleB, {
      adapterId: sampleA.adapterId,
      quote: sampleA.quote,
      capability: 'COMPARISON_ONLY',
    });
    const expected = {
      kind: 'CHANGED',
      replacement: {
        kind: 'COMPARISON',
        quote: {
          source: 'FIXTURE',
          window,
          offers: { sampleA: highPremium, sampleB: { status: 'UNAVAILABLE' } },
          saleCapabilities: { sampleA: 'COMPARISON_ONLY', sampleB: 'SIMULATION' },
        },
        tokens: {},
      },
    };
    await expect(
      portal.reviewInsuranceQuote(session, assetId, null, tokens.sampleB, 'COMPARE'),
    ).resolves.toEqual(expected);
    await expect(
      portal.confirmInsuranceSimulation(session, assetId, null, confirmation, 'CONFIRM'),
    ).resolves.toEqual(expected);
    expect(posts).toHaveLength(0);
    noDispatch();
    expect(policies).toEqual([]);
  });

  it('lets the interactive review offer fresh terms after refusal without replaying the sale', async () => {
    const { tokens, confirmation } = await review();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    replaceOnPost = adapter('replacement-b');
    const result = await portal.confirmInsuranceSimulation(
      session,
      assetId,
      null,
      confirmation,
      'CONFIRM',
    );
    expect(result).toMatchObject({
      kind: 'CHANGED',
      replacement: { kind: 'COMPARISON', tokens: { sampleB: expect.any(String) } },
    });
    expectNotDisclosed(result, [
      ...bindings,
      sampleB.adapterId,
      replaceOnPost.adapterId,
      tokens.sampleB,
      confirmation,
    ]);
    expect(posts).toEqual([{ key: expect.any(String), body: submission(), status: 422 }]);
    expect(replaceOnPost.quote).toHaveBeenCalledTimes(1);
    noDispatch(replaceOnPost);
  });

  it('requires fresh review for a one-rial increase beyond the safe integer range', async () => {
    const original = { ...offer, premiumMinor: '9007199254740992' };
    sampleB.quote.mockImplementation(async (window) => ({ window, offer: original }));
    const { confirmation } = await review(original);
    sampleB.quote.mockImplementation(async (window) => ({ window, offer: highPremium }));
    const changed = await confirm(confirmation);
    expect(changed).toEqual({
      kind: 'CHANGED',
      repricing: {
        sample: 'sampleB',
        original: { premiumMinor: original.premiumMinor, deductibleMinor: offer.deductibleMinor },
        fresh: { premiumMinor: highPremium.premiumMinor, deductibleMinor: offer.deductibleMinor },
      },
      restartToken: expect.any(String),
      restartSelection: expect.stringMatching(opaqueSelection),
    });
    const { restartToken } = z.object({ restartToken: z.string().min(1) }).parse(changed);
    await expect(confirm(restartToken)).resolves.toBeUndefined();
    expect(posts).toHaveLength(0);
    noDispatch();
    const fresh = await reviewToken(restartToken, highPremium);
    await expect(confirm(fresh.confirmation)).resolves.toEqual({
      ...simulated,
      offer: highPremium,
    });
    expect(posts).toEqual([
      { key: expect.any(String), body: submission(highPremium), status: 200 },
    ]);
    expect(await attempts.findMany({ where: saleAttemptScope })).toMatchObject([
      { state: 'COMPLETED', responseBody: { status: 'SIMULATED' } },
    ]);
    await expect(status(fresh.recoveryReference)).resolves.toEqual({
      ...simulated,
      offer: highPremium,
    });
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(policies).toEqual([]);
  });

  it('rejects coverage added between the final quote read and POST before claiming', async () => {
    const { confirmation } = await review();
    const diagnostics = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    overlapOnPost = true;
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    expect(posts).toEqual([{ key: expect.any(String), body: submission(), status: 422 }]);
    expectNotDisclosed(diagnostics.mock.calls, [
      overlappingPolicy.id,
      ...bindings,
      offer.premiumMinor,
      session.accessToken,
      confirmation,
    ]);
    noDispatch();
  });

  it('requires fresh review when coverage starts overlapping at the same price and dates', async () => {
    const { tokens, confirmation } = await review();
    policies.push(overlappingPolicy);

    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    await expect(
      portal.reviewInsuranceQuote(session, assetId, null, tokens.sampleB),
    ).resolves.toEqual({ kind: 'CHANGED' });
    expect(posts).toHaveLength(0);
    noDispatch();

    const fresh = await quote(offer, { coverageOverlap: true });
    const reviewed = await reviewToken(fresh.tokens.sampleB, offer);
    expect(new Set(bindings).size).toBe(1);
    await expectIdempotentSimulation(reviewed.confirmation, { coverageOverlap: true });

    policies = [];
    jest.setSystemTime(tomorrow);
    await replace(sampleB);
    const reads = sampleB.quote.mock.calls.length;
    await expect(status(reviewed.recoveryReference)).resolves.toEqual(simulated);
    await expect(
      portal.recoverInsuranceNewSale(session, assetId, fresh.recoveryKey),
    ).resolves.toEqual(simulated);
    expect(sampleB.quote).toHaveBeenCalledTimes(reads);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
  });

  it('withholds a damaged recovery receipt after a lost completion write and replays the sealed result', async () => {
    const { confirmation, recoveryReference } = await review();
    jest
      .spyOn(NewSaleAttemptStore.prototype, 'finish')
      .mockRejectedValueOnce(new Error('private detail'));
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'RETRY', confirmation });
    expect(posts).toEqual([{ key: expect.any(String), body: submission(), status: 500 }]);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(sampleB.lookup).not.toHaveBeenCalled();

    await replace(sampleB);
    jest.setSystemTime(tomorrow);
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    corruptProof = 'receiptProof';
    await expect(status(recoveryReference)).resolves.toEqual({
      kind: 'RETRY',
      confirmation: recoveryReference,
    });
    expect(sampleB.lookup.mock.calls).toEqual(sampleB.simulate.mock.calls);
    corruptProof = false;
    await expect(status(recoveryReference)).resolves.toEqual(simulated);
    const statusPost = {
      key: posts[0]?.key,
      body: { ...submission(), operation: 'NEW_SALE_STATUS' },
      status: 200,
    };
    expect(posts.slice(1)).toEqual([statusPost, statusPost]);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(sampleB.lookup).toHaveBeenCalledTimes(1);
    expect(sampleA.simulate).not.toHaveBeenCalled();
  });

  it('requires a new review after the quoted UTC window rolls over', async () => {
    const { tokens, confirmation } = await review();
    jest.setSystemTime(tomorrow);
    await expect(
      portal.reviewInsuranceQuote(session, assetId, null, tokens.sampleB),
    ).resolves.toEqual({ kind: 'CHANGED' });
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    expect(posts).toHaveLength(0);
    noDispatch();
  });

  it('expires the signed forms and the encrypted status reference before any further HTTP call', async () => {
    const { tokens, confirmation, recoveryReference, recoveryKey } = await review();
    const reads = bindings.length;
    jest.setSystemTime(now.getTime() + (env.WEB_SESSION_MAX_AGE_SECONDS + 1) * 1000);
    await expect(
      portal.reviewInsuranceQuote(session, assetId, null, tokens.sampleB),
    ).resolves.toBeUndefined();
    await expect(confirm(confirmation)).resolves.toBeUndefined();
    await expect(status(recoveryReference)).resolves.toBeUndefined();
    await expect(
      portal.recoverReviewedInsuranceNewSale(session, assetId, recoveryKey, recoveryReference),
    ).resolves.toEqual({ kind: 'EXPIRED' });
    expect(fetch).toHaveBeenCalledTimes(reads);
    noDispatch();
  });

  it('refuses a substituted attempt, a stripped claim and a changed sale day before lookup', async () => {
    sampleB = adapter(
      'selected-b',
      new FixtureNewSaleProvider(undefined, 'LOSE_REPLY_AFTER_ACCEPTANCE'),
    );
    await replace(sampleB);
    const { confirmation, recoveryKey, recoveryReference } = await review();
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'UNVERIFIED', confirmation });
    const [row] = await attempts.findMany({ where: saleAttemptScope });
    if (!row) throw new Error('Missing sale attempt');
    const read = jest.spyOn(attempts, 'findFirst');
    const update = jest.spyOn(attempts, 'updateMany');
    const recover = () =>
      portal.recoverReviewedInsuranceNewSale(
        session,
        assetId,
        recoveryKey,
        recoveryReference,
        'ATTEMPT',
      );
    for (const changed of [
      { organizationId: 'ORG_2' },
      { key: 'a'.repeat(64) },
      { createdAt: tomorrow },
      { state: 'IN_PROGRESS', responseBody: null, responseStatus: null, claimToken: randomUUID() },
    ] as const) {
      read.mockResolvedValueOnce({ ...row, ...changed });
      await expect(recover()).resolves.toEqual({ kind: 'UNVERIFIED' });
    }
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    const lookup = sampleB.lookup.getMockImplementation()!;
    sampleB.lookup.mockImplementationOnce(async (binding) => {
      const evidence = await lookup(binding);
      // The exact claim must still belong to its original window at commit.
      row.createdAt = tomorrow;
      return evidence;
    });
    await expect(recover()).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(await attempts.findMany({ where: saleAttemptScope })).toEqual([row]);
    row.createdAt = now;
    corruptProof = 'receiptProof';
    await expect(recover()).resolves.toEqual({ kind: 'UNAVAILABLE' });
    corruptProof = false;
    await expect(recover()).resolves.toEqual(simulated);
    expect(sampleB.lookup).toHaveBeenCalledTimes(2);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(policies).toEqual([]);
  });

  it('recovers the chosen sealed price revision after losing the selection and crossing midnight', async () => {
    const first = await review();
    await expect(confirm(first.confirmation)).resolves.toEqual(simulated);
    jest.setSystemTime(new Date(now.getTime() + 1000));
    const revised = { ...highPremium, deductibleMinor: '1000001' };
    sampleB.quote.mockResolvedValue({ window, offer: revised });
    const second = await review(revised);
    await expect(confirm(second.confirmation)).resolves.toEqual({ ...simulated, offer: revised });
    const receipt = z.object({ reference: z.string().min(1) });
    const earlier = receipt.parse(replies[0]);
    const later = receipt.parse(replies[1]);
    expect(earlier).not.toEqual(later);
    const original = await attempts.findMany({ where: saleAttemptScope });
    expect(original).toHaveLength(2);
    const update = jest.spyOn(attempts, 'updateMany');
    sampleB.quote.mockClear();
    jest.setSystemTime(tomorrow);
    await replace(sampleB);

    const { recoveryKey } = first;
    const list = await portal.recoverInsuranceNewSale(session, assetId, recoveryKey);
    const { choices } = z
      .strictObject({ kind: z.literal('CHOICES'), choices: z.tuple([z.string(), z.string()]) })
      .parse(list);
    expectNotDisclosed(
      [list, replies.at(-1)],
      [
        earlier.reference,
        later.reference,
        offer.premiumMinor,
        offer.deductibleMinor,
        revised.premiumMinor,
        revised.deductibleMinor,
        ...bindings,
      ],
    );
    const choose = (choice: string) =>
      portal.recoverInsuranceSaleChoice(session, assetId, recoveryKey, choice, null);
    await expect(choose(choices[1])).resolves.toEqual({ ...simulated, offer: revised });
    expect(replies.at(-1)).toMatchObject({ ...later, selection: { window, offer: revised } });
    await expect(choose(choices[0])).resolves.toEqual(simulated);
    expect(replies.at(-1)).toMatchObject({ ...earlier, selection: { window, offer } });
    await expect(
      portal.recoverReviewedInsuranceNewSale(
        session,
        assetId,
        recoveryKey,
        first.recoveryReference,
      ),
    ).resolves.toEqual(simulated);
    transferOnPost = true;
    await expect(choose(choices[1])).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(sampleB.quote).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(sampleB.simulate).toHaveBeenCalledTimes(2);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
    expect(await attempts.findMany({ where: saleAttemptScope })).toEqual(original);
    expect(policies).toEqual([]);
  });

  it('opens only the chosen sealed receipt after both local references are lost', async () => {
    sampleB.quote.mockImplementation(async (window) => ({ window, offer: highPremium }));
    const first = await review(highPremium);
    const expected = { ...simulated, offer: highPremium };
    await expect(confirm(first.confirmation)).resolves.toEqual(expected);
    jest.setSystemTime(new Date(now.getTime() + 1000));
    const second = await review(highPremium);
    await expect(confirm(second.confirmation)).resolves.toEqual(expected);
    const receipt = z.object({ reference: z.string().min(1) });
    const earlier = receipt.parse(replies[0]);
    const later = receipt.parse(replies[1]);
    expect(earlier).not.toEqual(later);
    const original = await attempts.findMany({ where: saleAttemptScope });
    expect(original).toHaveLength(2);
    const update = jest.spyOn(attempts, 'updateMany');
    const reads = bindings.length;
    sampleB.quote.mockClear();
    jest.setSystemTime(tomorrow);
    await replace(sampleB);

    const { recoveryKey } = first;
    const list = await portal.recoverInsuranceNewSale(session, assetId, recoveryKey);
    const options = z.strictObject({
      kind: z.literal('CHOICES'),
      choices: z.tuple([z.string(), z.string()]),
    });
    const { choices } = options.parse(list);
    expectNotDisclosed(list, [
      earlier.reference,
      later.reference,
      highPremium.premiumMinor,
      ...posts.map(({ key }) => z.string().min(1).parse(key)),
      ...bindings,
    ]);
    const choose = (choice: string) =>
      portal.recoverInsuranceSaleChoice(session, assetId, recoveryKey, choice, null);
    await expect(choose(`x${choices[1]}`)).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(posts).toHaveLength(3);
    await expect(choose(choices[1])).resolves.toEqual(expected);
    expect(replies.at(-1)).toMatchObject(later);
    await expect(choose(choices[0])).resolves.toEqual(expected);
    expect(replies.at(-1)).toMatchObject(earlier);
    const reviewed = options.parse(
      await portal.recoverReviewedInsuranceNewSale(
        session,
        assetId,
        recoveryKey,
        first.recoveryReference,
      ),
    );
    await expect(choose(reviewed.choices[1])).resolves.toEqual({ kind: 'UNVERIFIED' });
    await expect(
      portal.recoverInsuranceSaleChoice(
        session,
        assetId,
        recoveryKey,
        reviewed.choices[1],
        first.recoveryReference,
      ),
    ).resolves.toEqual(expected);
    expect(replies.at(-1)).toMatchObject(later);
    transferOnPost = true;
    await expect(choose(choices[1])).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(bindings).toHaveLength(reads);
    expect(sampleB.quote).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(sampleB.simulate).toHaveBeenCalledTimes(2);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(2);
    expect(update).not.toHaveBeenCalled();
    expect(await attempts.findMany({ where: saleAttemptScope })).toEqual(original);
  });

  it('recovers a lost reply beside a sealed sale and opens the stored choices after rollover', async () => {
    sampleB.quote.mockImplementation(async (window) => ({ window, offer: highPremium }));
    const first = await review(highPremium);
    const expected = { ...simulated, offer: highPremium };
    await expect(confirm(first.confirmation)).resolves.toEqual(expected);
    jest.setSystemTime(new Date(now.getTime() + 1000));
    const second = await review(highPremium);
    const dropped = new FixtureNewSaleProvider(undefined, 'LOSE_REPLY_AFTER_ACCEPTANCE');
    sampleB.simulate.mockImplementationOnce(dropped.simulate.bind(dropped));
    sampleB.lookup.mockImplementation(dropped.lookup.bind(dropped));
    await expect(confirm(second.confirmation)).resolves.toEqual({
      kind: 'UNVERIFIED',
      confirmation: second.confirmation,
    });
    const binding = z.string().parse(sampleB.simulate.mock.calls[1]?.[0]);
    const accepted = z.object({ reference: z.uuid() }).parse(await dropped.lookup(binding));
    const reference = `SIM-${accepted.reference}`;
    const earlier = z.object({ reference: z.string().min(1) }).parse(replies[0]);
    const update = jest.spyOn(attempts, 'updateMany');
    const reads = bindings.length;
    sampleB.quote.mockClear();
    jest.setSystemTime(tomorrow);
    await replace(sampleB);

    const list = await portal.recoverInsuranceNewSale(session, assetId, first.recoveryKey);
    const { choices } = z
      .strictObject({
        kind: z.literal('CHOICES'),
        choices: z.tuple([z.string(), z.string()]),
      })
      .parse(list);
    expectNotDisclosed(list, [
      earlier.reference,
      reference,
      binding,
      highPremium.premiumMinor,
      highPremium.deductibleMinor,
      session.accessToken,
    ]);
    expect(await attempts.findMany({ where: saleAttemptScope })).toContainEqual(
      expect.objectContaining({
        requestHash: binding,
        responseBody: { status: 'SIMULATED', reference },
      }),
    );
    await replace(sampleB);
    const choose = (choice: string) =>
      portal.recoverInsuranceSaleChoice(session, assetId, first.recoveryKey, choice, null);
    await expect(choose(choices[1])).resolves.toEqual(expected);
    expect(replies.at(-1)).toMatchObject({ reference });
    await expect(choose(choices[0])).resolves.toEqual(expected);
    expect(replies.at(-1)).toMatchObject(earlier);
    await expect(status(second.recoveryReference)).resolves.toEqual(expected);
    expect(replies.at(-1)).toMatchObject({ reference });
    expect(sampleB.lookup.mock.calls).toEqual([[binding]]);
    expect(sampleB.simulate).toHaveBeenCalledTimes(2);
    expect(sampleB.quote).not.toHaveBeenCalled();
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenCalledTimes(1);
    expect(bindings).toHaveLength(reads);
    expect(policies).toEqual([]);
  });

  it('reconciles only the signed attempt after identical purchases lose both replies', async () => {
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    sampleB = adapter(
      'selected-b',
      new FixtureNewSaleProvider(undefined, 'LOSE_REPLY_AFTER_ACCEPTANCE'),
    );
    await replace(sampleB);
    sampleB.quote.mockImplementation(async (window) => ({ window, offer: highPremium }));
    const first = await review(highPremium);
    const second = await review(highPremium);
    for (const { confirmation } of [first, second]) {
      await expect(confirm(confirmation)).resolves.toEqual({ kind: 'UNVERIFIED', confirmation });
    }
    const original = await attempts.findMany({ where: saleAttemptScope });
    expect(original).toHaveLength(2);
    const firstBinding = z.string().parse(sampleB.simulate.mock.calls[0]?.[0]);
    const secondBinding = z.string().parse(sampleB.simulate.mock.calls[1]?.[0]);
    expect(firstBinding).not.toEqual(secondBinding);
    const lookup = sampleB.lookup.getMockImplementation()!;
    const accepted = z.object({ reference: z.uuid() }).parse(await lookup(secondBinding));
    const receipt = { status: 'SIMULATED', reference: `SIM-${accepted.reference}` };
    const reads = bindings.length;
    const update = jest.spyOn(attempts, 'updateMany');
    const recover = (reference: string, mode: 'REVIEW' | 'SAVED' | 'ATTEMPT' = 'ATTEMPT') =>
      portal.recoverReviewedInsuranceNewSale(session, assetId, first.recoveryKey, reference, mode);
    const unverified = { kind: 'UNVERIFIED' };
    const selected = second.recoveryReference;
    jest.setSystemTime(tomorrow);
    await replace(sampleB);
    await expect(recover(selected, 'REVIEW')).resolves.toEqual(unverified);
    await expect(recover(selected, 'SAVED')).resolves.toEqual(unverified);
    await expect(recover(`x${selected}`)).resolves.toEqual(unverified);
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(posts).toHaveLength(4);
    const replacement = adapter('replacement-b');
    await replace(replacement);
    await expect(recover(selected)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    expect(replacement.lookup).not.toHaveBeenCalled();
    expect(replacement.simulate).not.toHaveBeenCalled();
    await replace(sampleB);
    sampleB.lookup.mockImplementationOnce(() => lookup(firstBinding));
    await expect(recover(selected)).resolves.toEqual(unverified);
    sampleB.lookup.mockRejectedValueOnce(new Error('private outage'));
    await expect(recover(selected)).resolves.toEqual(unverified);
    expect(update).not.toHaveBeenCalled();
    expect(await attempts.findMany({ where: saleAttemptScope })).toEqual(original);

    const expected = { ...simulated, offer: highPremium };
    await expect(recover(selected)).resolves.toEqual(expected);
    expect(posts.at(-1)).toEqual({
      key: posts[1]?.key,
      body: { ...submission(highPremium), operation: 'NEW_SALE_STATUS' },
      status: 200,
    });
    expect(replies.at(-1)).toMatchObject(receipt);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ...saleAttemptScope,
          requestHash: secondBinding,
          createdAt: now,
        }),
        data: expect.objectContaining({ responseBody: receipt }),
      }),
    );
    await expect(recover(selected)).resolves.toEqual(expected);
    await expect(recover(selected, 'SAVED')).resolves.toEqual(expected);
    await expect(recover(first.recoveryReference, 'SAVED')).resolves.toEqual(unverified);
    await expect(recover(selected, 'REVIEW')).resolves.toEqual(unverified);
    expect(await attempts.findMany({ where: saleAttemptScope })).toEqual([
      original[0],
      expect.objectContaining({ requestHash: secondBinding, responseBody: receipt }),
    ]);
    expect(sampleB.lookup.mock.calls).toEqual([[secondBinding], [secondBinding], [secondBinding]]);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
    expect(bindings).toHaveLength(reads);
    expect(attempts.createMany).toHaveBeenCalledTimes(2);
    expect(sampleB.simulate).toHaveBeenCalledTimes(2);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(policies).toEqual([]);
    expectNotDisclosed(audit.mock.calls, [
      first.recoveryReference,
      selected,
      firstBinding,
      secondBinding,
      receipt.reference,
      session.accessToken,
      highPremium.premiumMinor,
      'private outage',
    ]);
  });

  it('recovers the selected lost receipt across two sale windows without a fresh quote or dispatch', async () => {
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const first = await review();
    corruptProof = 'receiptProof';
    await expect(confirm(first.confirmation)).resolves.toEqual({
      kind: 'RETRY',
      confirmation: first.confirmation,
    });
    corruptProof = false;
    jest.setSystemTime(tomorrow);
    const nextWindow = fixtureSaleWindow(tomorrow);
    const choice = await comparison(
      { sampleA: { status: 'UNAVAILABLE' }, sampleB: offer },
      {},
      nextWindow,
    );
    const second = await reviewToken(choice.tokens.sampleB, offer, 'sampleB', nextWindow);
    await expect(confirm(second.confirmation)).resolves.toEqual({
      ...simulated,
      window: nextWindow,
    });
    const reads = bindings.length;
    const receipt = z.object({ reference: z.string().min(1) });
    const original = receipt.parse(replies[0]);
    const subsequent = receipt.parse(replies[1]);
    expect(original).not.toEqual(subsequent);
    await expect(
      portal.recoverInsuranceNewSale(session, assetId, first.recoveryKey),
    ).resolves.toEqual({ kind: 'UNVERIFIED' });
    const recover = (reference: string) =>
      portal.recoverReviewedInsuranceNewSale(session, assetId, first.recoveryKey, reference);
    await expect(recover(first.recoveryReference)).resolves.toEqual(simulated);
    await expect(recover(second.recoveryReference)).resolves.toEqual({
      ...simulated,
      window: nextWindow,
    });
    expect(posts[3]?.body).toEqual({
      operation: 'NEW_SALE_REVIEW_RECOVERY',
      receipt: 'BOUND_V1',
      review: { selection: submission().selection },
    });
    expect(replies[3]).toMatchObject(original);
    expect(replies[4]).toMatchObject(subsequent);
    expect(new Set(posts.map(({ key }) => key)).size).toBe(5);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'NEW_SALE_REVIEW_RECOVERY',
        status: 'RECOVERED',
        assetId,
        organizationId: session.organizationId,
        userId: session.subject,
        correlationId: 'corr-sample',
      }),
    );
    expectNotDisclosed(audit.mock.calls, [
      first.recoveryReference,
      ...bindings,
      original.reference,
      subsequent.reference,
      session.accessToken,
      offer.premiumMinor,
    ]);
    expect(bindings).toHaveLength(reads);
    expect(attempts.createMany).toHaveBeenCalledTimes(2);
    expect(sampleB.simulate).toHaveBeenCalledTimes(2);
    expect(sampleA.simulate).not.toHaveBeenCalled();
  });

  it('requires the original disclosure, adapter, signed proofs and uninterrupted ownership', async () => {
    const unissued = await review();
    policies.push(overlappingPolicy);
    const choice = await quote(offer, { coverageOverlap: true });
    const issued = await reviewToken(choice.tokens.sampleB, offer);
    await expect(confirm(issued.confirmation)).resolves.toEqual(simulated);
    const recover = (reference = issued.recoveryReference) =>
      portal.recoverReviewedInsuranceNewSale(session, assetId, choice.recoveryKey, reference);
    await expect(recover(unissued.recoveryReference)).resolves.toEqual({ kind: 'UNVERIFIED' });
    await expect(recover()).resolves.toEqual(simulated);
    for (const proof of ['receiptProof', 'saleAdapterProof'] as const) {
      corruptProof = proof;
      await expect(recover()).resolves.toEqual({ kind: 'UNAVAILABLE' });
    }
    corruptProof = false;
    const replacement = adapter('same-price-replacement');
    await replace(replacement);
    await expect(recover()).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(replacement.lookup).not.toHaveBeenCalled();
    expect(replacement.simulate).not.toHaveBeenCalled();
    await replace(sampleB);
    transferOnPost = true;
    await expect(recover()).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(posts.slice(1).map(({ body }) => body)).toEqual(
      Array(6).fill(expect.objectContaining({ operation: 'NEW_SALE_REVIEW_RECOVERY' })),
    );
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(sampleA.simulate).not.toHaveBeenCalled();
  });

  it('never falls back to the sole stored receipt without authenticated review evidence', async () => {
    const { confirmation, recoveryReference, recoveryKey } = await review();
    await expect(confirm(confirmation)).resolves.toEqual(simulated);
    const calls = jest.mocked(fetch).mock.calls.length;
    for (const reference of [undefined, confirmation, recoveryReference + 'x', submission()]) {
      await expect(
        portal.recoverReviewedInsuranceNewSale(session, assetId, recoveryKey, reference),
      ).resolves.toEqual({ kind: 'UNVERIFIED' });
    }
    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
  });

  it('reads only the sealed sale after rollover and retirement, with both proofs bound to the review', async () => {
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    sampleB.quote.mockImplementation(async (window) => ({ window, offer: highPremium }));
    const { confirmation, recoveryKey, recoveryReference, tokens } = await review(highPremium);
    const unsubmitted = await reviewToken(tokens.sampleB, highPremium);
    const expected = { ...simulated, offer: highPremium };
    await expect(confirm(confirmation)).resolves.toEqual(expected);
    const original = z.object({ reference: z.string().min(1) }).parse(replies[0]);
    const attemptReference = hashRequest({
      organizationId: session.organizationId,
      key: posts[0]?.key,
    });
    const reads = bindings.length;
    sampleA.quote.mockClear();
    sampleB.quote.mockClear();
    jest.setSystemTime(tomorrow);
    const replacement = adapter('replacement-b');
    await replace(replacement);
    const recover = (reference = recoveryReference) =>
      portal.recoverReviewedInsuranceNewSale(session, assetId, recoveryKey, reference, 'SAVED');
    await expect(recover()).resolves.toEqual(expected);
    expect(posts[1]?.body).toEqual({
      operation: 'NEW_SALE_REVIEW_RECOVERY',
      receipt: 'BOUND_V1',
      review: { selection: submission(highPremium).selection, attemptReference },
    });
    expect(replies[1]).toMatchObject(original);
    await expect(recover(unsubmitted.recoveryReference)).resolves.toEqual({ kind: 'UNVERIFIED' });
    for (const proof of ['receiptProof', 'saleAdapterProof'] as const) {
      corruptProof = proof;
      await expect(recover()).resolves.toEqual({ kind: 'UNAVAILABLE' });
    }
    corruptProof = false;
    transferOnPost = true;
    await expect(recover()).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(new Set(posts.map(({ key }) => key)).size).toBe(6);
    expect(bindings).toHaveLength(reads);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(replacement.simulate).not.toHaveBeenCalled();
    for (const provider of [sampleA, sampleB, replacement]) {
      expect(provider.quote).not.toHaveBeenCalled();
      expect(provider.lookup).not.toHaveBeenCalled();
    }
    expectNotDisclosed(audit.mock.calls, [
      recoveryReference,
      unsubmitted.recoveryReference,
      attemptReference,
      original.reference,
      ...bindings,
      highPremium.premiumMinor,
    ]);
  });

  it('recovers the expired sale only with the original adapter and intact evidence', async () => {
    const { confirmation, recoveryKey } = await review();
    await expect(confirm(confirmation)).resolves.toEqual(simulated);
    const reads = bindings.length;
    const recover = () => portal.recoverInsuranceNewSale(session, assetId, recoveryKey);
    jest.setSystemTime(tomorrow);
    corruptProof = 'saleAdapterProof';
    await expect(recover()).resolves.toEqual({ kind: 'UNAVAILABLE' });
    corruptProof = false;

    const replacement = adapter('same-price-replacement');
    await replace(replacement);
    await expect(recover()).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(replacement.quote).not.toHaveBeenCalled();
    expect(replacement.lookup).not.toHaveBeenCalled();
    expect(replacement.simulate).not.toHaveBeenCalled();

    await replace(sampleB);
    await expect(recover()).resolves.toEqual(simulated);
    expect(bindings).toHaveLength(reads);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(sampleA.simulate).not.toHaveBeenCalled();
  });

  it.each([
    { price: 'fixture', selected: offer, recovery: simulated },
    {
      price: 'custom',
      selected: highPremium,
      recovery: { ...simulated, offer: highPremium },
    },
    {
      price: 'legacy custom',
      selected: highPremium,
      legacy: true,
      recovery: { kind: 'UNVERIFIED' },
    },
  ])(
    'withholds a bad proof and checks the original $price price after rollover without redispatch',
    async ({ selected, recovery, legacy }) => {
      sampleB.quote.mockImplementation(async (window) => ({ window, offer: selected }));
      const { confirmation, recoveryReference, recoveryKey } = await review(selected);
      if (legacy) {
        // Write a genuine v2 claim. Only the encrypted reference carried custom
        // amounts before the store started preserving them on the claim.
        const { claim } = NewSaleAttemptStore.prototype;
        jest.spyOn(NewSaleAttemptStore.prototype, 'claim').mockImplementationOnce(function (
          this: NewSaleAttemptStore,
          request,
          createdAt,
        ) {
          if (!('recheckNewSale' in request)) throw new Error('Expected a new sale');
          const { key, requestHash, recoveryTag, recheckNewSale } = request;
          return claim.call(this, { key, requestHash, recoveryTag, recheckNewSale }, createdAt);
        });
      }
      corruptProof = 'receiptProof';
      await expect(confirm(confirmation)).resolves.toEqual({ kind: 'RETRY', confirmation });
      const reads = bindings.length;
      corruptProof = false;
      jest.setSystemTime(tomorrow);
      await expect(status(recoveryReference)).resolves.toEqual({ ...simulated, offer: selected });
      await expect(portal.recoverInsuranceNewSale(session, assetId, recoveryKey)).resolves.toEqual(
        recovery,
      );
      expect(bindings).toHaveLength(reads);
      expect(posts).toHaveLength(3);
      expect(posts[0]).toEqual({
        key: expect.any(String),
        body: submission(selected),
        status: 200,
      });
      expect(posts[1]).toEqual({
        key: posts[0]?.key,
        body: { ...submission(selected), operation: 'NEW_SALE_STATUS' },
        status: 200,
      });
      expect(posts[2]?.key).not.toBe(posts[0]?.key);
      expect(posts[2]).toEqual({
        key: expect.any(String),
        body: { operation: 'NEW_SALE_RECOVERY', receipt: 'BOUND_V1', includePriceChoices: true },
        status: 200,
      });
      // The reference can disambiguate a stored offer but cannot supply a
      // missing custom price for a legacy claim.
      await expect(
        portal.recoverReviewedInsuranceNewSale(session, assetId, recoveryKey, recoveryReference),
      ).resolves.toEqual(recovery);
      expect(posts[3]?.body).toEqual({
        operation: 'NEW_SALE_REVIEW_RECOVERY',
        receipt: 'BOUND_V1',
        review: { selection: submission(selected).selection },
      });
      expect(bindings).toHaveLength(reads);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(sampleB.simulate).toHaveBeenCalledTimes(1);
      expect(sampleA.simulate).not.toHaveBeenCalled();
    },
  );

  it('binds forms and recovery to the authorized session and never dispatches a status reference', async () => {
    const { tokens, confirmation, recoveryReference, recoveryKey } = await review();
    const reads = bindings.length;
    for (const actor of [
      { ...portalSession('ORG_2'), csrfToken: session.csrfToken },
      { ...session, subject: 'USR_2' },
      { ...session, csrfToken: randomUUID() },
      { ...portalSession(session.organizationId, 'DRIVER'), csrfToken: session.csrfToken },
    ]) {
      await expect(
        portal.reviewInsuranceQuote(actor, assetId, null, tokens.sampleB),
      ).resolves.toBeUndefined();
      await expect(
        portal.confirmInsuranceSimulation(actor, assetId, null, confirmation),
      ).resolves.toBeUndefined();
      await expect(
        portal.confirmInsuranceSimulation(
          actor,
          assetId,
          null,
          recoveryReference,
          'NEW_SALE_STATUS',
        ),
      ).resolves.toBeUndefined();
      await expect(
        portal.recoverInsuranceNewSale(actor, assetId, recoveryKey),
      ).resolves.toBeUndefined();
      await expect(
        portal.recoverReviewedInsuranceNewSale(actor, assetId, recoveryKey, recoveryReference),
      ).resolves.toEqual({ kind: 'DENIED' });
      await expect(
        portal.recoverReviewedInsuranceNewSale(
          actor,
          assetId,
          recoveryKey,
          recoveryReference,
          'ATTEMPT',
        ),
      ).resolves.toEqual({ kind: 'DENIED' });
    }
    await expect(confirm(recoveryReference)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(reads);
    noDispatch();
  });
});
