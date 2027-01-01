import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Logger, VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AllExceptionsFilter, RolesGuard } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import request from 'supertest';
import { z } from 'zod';
import { AssetController } from '../src/asset/asset.controller';
import { AssetRepository } from '../src/asset/asset.repository';
import { AssetService } from '../src/asset/asset.service';
import { hashRequest, IdempotencyStore } from '../src/asset/idempotency';
import { ClaimService } from '../src/insurance/claim.service';
import { LocalFixtureAcknowledgements } from '../src/insurance/fixture-acknowledgements';
import { saleAdapterBinding } from '../src/insurance/insurance-quote-comparison';
import { createInsuranceService, InsuranceService } from '../src/insurance/insurance.service';
import { NewSaleAttemptStore } from '../src/insurance/new-sale-attempt-store';
import {
  FixtureNewSaleProvider,
  InMemoryFixtureAcknowledgements,
  maxReceiptChoices,
  NewSaleIssuanceAdapter,
  type FixtureDispatchScenario,
} from '../src/insurance/new-sale-issuance';
import {
  fixtureOffers,
  fixtureSaleWindow,
  insuranceQuoteResponseSchema,
} from '../src/insurance/insurance-quotes';
import { asActor, id, newPrisma, tenants } from './helpers';
import { recoveryHistorySize, seedRecoveryHistory } from './insurance-attempt-store';
import { connectInsurancePortal, portal, portalSession } from './insurance-portal';
import { recordTestContext } from './record-context';
import { clearingOwners } from './transfer-clearance.fake';

const comparison = {
  source: 'FIXTURE',
  window: fixtureSaleWindow(new Date('2028-02-28T12:00:00Z')),
  offers: fixtureOffers,
} as const;
const fixtureOwnership = 'a'.repeat(43);
const saleBindings = {
  sampleA: saleAdapterBinding(fixtureOwnership, 'sampleA', undefined),
  sampleB: saleAdapterBinding(fixtureOwnership, 'sampleB', undefined),
};
const insurance = {
  newSaleStatusAccess: async () => ({
    ownershipBinding: fixtureOwnership,
    ownershipGeneration: 0,
    saleBindings,
  }),
  compareQuotes: async (
    _assetId: string,
    _policyId?: string,
    _reviewed?: number | string,
    includeOverlap?: boolean,
    bindOwnership?: boolean,
  ) => ({
    ...comparison,
    ...(includeOverlap && { saleBindings }),
    ...(bindOwnership && { ownershipBinding: fixtureOwnership }),
  }),
};
const selection = {
  kind: 'REVIEWED',
  sample: 'sampleA',
  window: comparison.window,
  offer: comparison.offers.sampleA,
};
const timeoutMs = 100;

function saleServices(
  client: ReturnType<typeof newPrisma>,
  fixture?: Parameters<typeof createInsuranceService>[3],
  quotes?: Parameters<typeof createInsuranceService>[6],
) {
  const repository = new AssetRepository(client);
  const assets = new AssetService(repository, undefined, clearingOwners());
  const service = createInsuranceService(
    repository,
    assets,
    {
      EXPIRY_WARNING_DAYS: 30,
      RASTA_PROVINCE_PROFILE: { provinceId: 'sample', modules: ['insurance'] },
    },
    fixture,
    undefined,
    undefined,
    quotes,
  );
  return { service, repository, assets };
}

async function saleApp(
  client: ReturnType<typeof newPrisma>,
  fixture?: Parameters<typeof createInsuranceService>[3],
): Promise<INestApplication> {
  const { service, repository, assets } = saleServices(client, fixture);
  const moduleRef = await Test.createTestingModule({
    controllers: [AssetController],
    providers: [
      { provide: AssetRepository, useValue: repository },
      { provide: AssetService, useValue: assets },
      { provide: InsuranceService, useValue: service },
      { provide: ClaimService, useValue: {} },
      { provide: IdempotencyStore, useValue: {} },
    ],
  }).compile();
  const app = moduleRef.createNestApplication();
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  app.use(recordTestContext);
  app.useGlobalGuards(new RolesGuard(new Reflector()));
  const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
  app.useGlobalFilters(new AllExceptionsFilter(logger as never));
  return app.init();
}

function saleReplica(client: ReturnType<typeof newPrisma>) {
  const { service, repository, assets } = saleServices(client);
  const provider = new FixtureNewSaleProvider();
  return {
    service,
    repository,
    assets,
    adapter: new NewSaleIssuanceAdapter(
      service,
      provider,
      timeoutMs,
      new NewSaleAttemptStore(client),
    ),
    simulate: jest.spyOn(provider, 'simulate'),
    lookup: jest.spyOn(provider, 'lookup'),
  };
}

describe('durable fixture issuance', () => {
  const first = newPrisma();
  const second = newPrisma();
  const restarted = newPrisma();
  afterAll(async () => {
    await Promise.all([first.stop(), second.stop(), restarted.stop()]);
  });

  async function seedSale() {
    const org = tenants();
    const actor = { organizationId: org.a, userId: id('USR'), roles: ['FLEET_MANAGER'] };
    const where = { organizationId: org.a };
    const assetId = id('AST');
    await asActor(actor, () =>
      first.client.asset.create({
        data: {
          ...where,
          id: assetId,
          name: 'لودر آزمون',
          type: 'LOADER',
          status: 'ACTIVE',
          createdBy: actor.userId,
          updatedBy: actor.userId,
        },
      }),
    );

    const expectNoPolicyEffects = async (): Promise<void> => {
      await asActor(actor, async () => {
        await expect(restarted.client.insurancePolicy.count({ where })).resolves.toBe(0);
        await expect(restarted.client.insuranceClaim.count({ where })).resolves.toBe(0);
        await expect(restarted.client.assetTimelineEntry.count({ where })).resolves.toBe(0);
        await expect(restarted.client.outboxMessage.count({ where })).resolves.toBe(0);
      });
    };
    const transferAndReturn = async ({
      repository,
      assets,
    }: Pick<ReturnType<typeof saleServices>, 'repository' | 'assets'>): Promise<void> => {
      for (const [from, to] of [
        [org.a, org.b],
        [org.b, org.a],
      ] as const) {
        await repository.upsertOrganizationRef({
          id: to,
          name: 'سازمان آزمون',
          type: 'DEHYARI',
          status: 'ACTIVE',
          sourceEvent: 'itest',
        });
        await asActor({ ...actor, organizationId: from, roles: ['ORGANIZATION_ADMIN'] }, () =>
          assets.transfer(assetId, { toOrganizationId: to, reason: 'آزمون انتقال' }),
        );
      }
    };
    return { org, actor, where, assetId, expectNoPolicyEffects, transferAndReturn };
  }

  // Keep review and first dispatch on the same UTC day without freezing database I/O.
  function freezeReviewDate(): void {
    jest.useFakeTimers({
      now: new Date('2028-02-28T12:00:00Z'),
      doNotFake: [
        'hrtime',
        'performance',
        'nextTick',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'setInterval',
        'clearInterval',
      ],
    });
  }

  it('binds the authorized second quote to one durable simulation without issuing a policy', async () => {
    const { org, actor, where, assetId, expectNoPolicyEffects, transferAndReturn } =
      await seedSale();
    const live = saleReplica(first);
    freezeReviewDate();
    try {
      const { window, offers, ownershipBinding } = await asActor(actor, () =>
        live.service.compareQuotes(assetId, undefined, undefined, false, true),
      );
      expect(ownershipBinding).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const offer = offers.sampleB;
      if (offer.status !== 'AVAILABLE' || offers.sampleA.status !== 'AVAILABLE') {
        throw new Error('Expected two available fixture quotes');
      }
      const reviewed = { kind: 'REVIEWED', sample: 'sampleB', window, offer };
      const command = { assetId, idempotencyKey: randomUUID(), selection: reviewed };
      const changes = [
        { sample: 'sampleA' },
        { offer: { ...offer, premiumMinor: offers.sampleA.premiumMinor } },
        { offer: { ...offer, deductibleMinor: offers.sampleA.deductibleMinor } },
        { window: fixtureSaleWindow(new Date(window.validFrom)) },
      ];
      await asActor(actor, async () => {
        for (const change of changes) {
          await expect(
            live.adapter.issue({ ...command, selection: { ...reviewed, ...change } }),
          ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
        }
        await expect(first.client.idempotencyKey.count({ where })).resolves.toBe(0);
      });
      expect(live.simulate).not.toHaveBeenCalled();

      const result = await asActor(actor, () => live.adapter.issue(command));
      const key = hashRequest({ ...where, key: command.idempotencyKey });
      const requestHash = hashRequest({
        scope: key,
        userId: actor.userId,
        assetId,
        selection: reviewed,
        ownershipBinding,
      });
      expect(live.simulate.mock.calls).toEqual([[requestHash]]);
      expect(result).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
      expect(live.lookup).not.toHaveBeenCalled();

      // The next day's quote has changed. Only the exact original review can replay.
      jest.setSystemTime(new Date(window.validFrom));
      const cold = saleReplica(restarted);
      for (const operation of ['issue', 'status'] as const) {
        const replay = () => cold.adapter[operation](command);
        await expect(asActor({ ...actor, roles: ['DRIVER'] }, replay)).rejects.toMatchObject({
          status: 403,
        });
        await expect(asActor({ ...actor, organizationId: org.b }, replay)).rejects.toMatchObject({
          status: 404,
        });
        await expect(asActor(actor, replay)).resolves.toEqual(result);
      }
      await asActor(actor, async () => {
        for (const change of changes) {
          await expect(
            cold.adapter.issue({ ...command, selection: { ...reviewed, ...change } }),
          ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
        }
        await expect(
          restarted.client.idempotencyKey.findMany({
            where,
            select: {
              endpoint: true,
              key: true,
              requestHash: true,
              state: true,
              responseBody: true,
            },
          }),
        ).resolves.toEqual([
          {
            endpoint: 'insurance:new-sale:fixture:v1',
            key,
            requestHash,
            state: 'COMPLETED',
            responseBody: result,
          },
        ]);
      });
      await expectNoPolicyEffects();
      await transferAndReturn(live);
      for (const operation of ['issue', 'status'] as const) {
        await expect(asActor(actor, () => cold.adapter[operation](command))).rejects.toMatchObject({
          code: 'IDEMPOTENCY_KEY_REUSED',
        });
      }
      await expect(asActor(actor, () => cold.adapter.recover(assetId))).resolves.toEqual({
        status: 'UNVERIFIED',
      });
      expect(cold.simulate).not.toHaveBeenCalled();
      expect(cold.lookup).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  async function reviewLocalSale(scenario: FixtureDispatchScenario) {
    const seed = await seedSale();
    freezeReviewDate();
    const acknowledgements = new InMemoryFixtureAcknowledgements();
    const accepted = jest.spyOn(acknowledgements, 'recordIfAbsent');
    const provider = new FixtureNewSaleProvider(acknowledgements, scenario);
    const offer = {
      ...fixtureOffers.sampleB,
      premiumMinor: '9007199254740993',
      deductibleMinor: '3456789',
    };
    const adapter = (adapterId: string) => ({
      adapterId,
      quote: jest.fn(async () => ({ window: comparison.window, offer })),
      simulate: jest.fn(provider.simulate.bind(provider)),
      lookup: jest.fn(provider.lookup.bind(provider)),
    });
    const quotes = { sampleA: adapter('offline-a'), sampleB: adapter('offline-b') };
    const live = saleServices(first, undefined, quotes).service;
    const { window, offers, ownershipBinding, saleBindings } = await asActor(seed.actor, () =>
      live.compareQuotes(seed.assetId, undefined, undefined, true, true),
    );
    if (
      !saleBindings ||
      !ownershipBinding ||
      offers.sampleA.status !== 'AVAILABLE' ||
      offers.sampleB.status !== 'AVAILABLE'
    ) {
      throw new Error('Missing bound local offer');
    }
    // Both quotes start at the same price. Only the reviewed adapter may receive the sale.
    expect(offers.sampleA).toEqual(offer);
    expect(offers.sampleB).toEqual(offer);
    const reviewed = {
      kind: 'REVIEWED',
      sample: 'sampleB',
      window,
      offer: offers.sampleB,
      adapterBinding: saleBindings.sampleB,
    } as const;
    const alternative = {
      ...reviewed,
      sample: 'sampleA',
      offer: offers.sampleA,
      adapterBinding: saleBindings.sampleA,
    } as const;
    return {
      seed,
      live,
      quotes,
      accepted,
      acknowledgements,
      reviewed,
      alternative,
      ownershipBinding,
    };
  }

  it('persists only the still-authorized selection after one adapter switches to comparison only', async () => {
    const { seed, quotes, accepted, reviewed, alternative, ownershipBinding } =
      await reviewLocalSale('ACKNOWLEDGE');
    const { actor, where, assetId, expectNoPolicyEffects } = seed;
    const { sampleA, sampleB } = quotes;
    const mixed = {
      sampleA: {
        adapterId: sampleA.adapterId,
        quote: sampleA.quote,
        capability: 'COMPARISON_ONLY' as const,
      },
      sampleB,
    };
    const live = saleServices(first, undefined, mixed).service;
    const key = randomUUID();
    const current = await asActor(actor, () =>
      live.compareQuotes(assetId, undefined, undefined, true),
    );
    expect(current.offers).toEqual({ sampleA: alternative.offer, sampleB: reviewed.offer });
    expect(current.saleBindings).toEqual({
      sampleA: 'COMPARISON_ONLY',
      sampleB: reviewed.adapterBinding,
    });
    await expect(
      asActor(actor, () => live.simulateNewSale(assetId, key, alternative)),
    ).rejects.toMatchObject({
      status: 422,
    });
    await expect(asActor(actor, () => first.client.idempotencyKey.count({ where }))).resolves.toBe(
      0,
    );
    expect(accepted).not.toHaveBeenCalled();

    const result = await asActor(actor, () => live.simulateNewSale(assetId, key, reviewed));
    expect(accepted).toHaveBeenCalledTimes(1);
    const [{ reference }] = accepted.mock.calls[0]!;
    expect(result).toEqual({ status: 'SIMULATED', reference: 'SIM-' + reference });

    jest.setSystemTime(new Date(reviewed.window.validFrom));
    const replica = saleServices(restarted, undefined, mixed).service;
    await expect(
      asActor(actor, () => replica.simulateNewSale(assetId, randomUUID(), reviewed)),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      asActor(actor, () => replica.simulateNewSale(assetId, key, reviewed)),
    ).resolves.toEqual(result);
    await expect(asActor(actor, () => replica.recoverNewSale(assetId))).resolves.toEqual({
      status: 'RECOVERED',
      reference: 'SIM-' + reference,
      selection: reviewed,
      ownershipBinding,
    });
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(accepted).toHaveBeenCalledTimes(1);
    const attempts = await asActor(actor, () =>
      restarted.client.idempotencyKey.findMany({ where }),
    );
    expect(attempts).toMatchObject([
      { key: hashRequest({ ...where, key }), state: 'COMPLETED', responseBody: result },
    ]);
    expectNotDisclosed(attempts, [
      key,
      reviewed.offer.premiumMinor,
      reviewed.offer.deductibleMinor,
      reviewed.adapterBinding,
    ]);
    await expectNoPolicyEffects();
  });

  it('replays only the authorized local sale when the unselected quote fails during repricing', async () => {
    const { seed, live, quotes, accepted, reviewed, ownershipBinding } =
      await reviewLocalSale('ACKNOWLEDGE');
    const { actor, org, where, assetId, expectNoPolicyEffects } = seed;
    const { sampleA, sampleB } = quotes;
    sampleA.quote.mockClear().mockRejectedValue(new Error('Pricing is offline'));
    sampleB.quote.mockClear();
    const key = randomUUID();
    const result = await asActor(actor, () => live.simulateNewSale(assetId, key, reviewed));
    const requestHash = hashRequest({
      scope: hashRequest({ ...where, key }),
      userId: actor.userId,
      assetId,
      selection: reviewed,
      ownershipBinding,
    });
    expect(sampleA.quote).toHaveBeenCalledTimes(2);
    expect(sampleB.quote).toHaveBeenCalledTimes(2);
    expect(accepted).toHaveBeenCalledTimes(1);
    const [{ reference }] = accepted.mock.calls[0]!;
    const receipt = { status: 'SIMULATED', reference: 'SIM-' + reference };
    expect(result).toEqual(receipt);

    jest.setSystemTime(new Date(reviewed.window.validFrom));
    sampleB.quote.mockRejectedValue(new Error('Pricing is offline'));
    const replica = saleServices(restarted, undefined, quotes).service;
    const replay = () => replica.simulateNewSale(assetId, key, reviewed);
    await expect(asActor({ ...actor, roles: ['DRIVER'] }, replay)).rejects.toMatchObject({
      status: 403,
    });
    await expect(asActor({ ...actor, organizationId: org.b }, replay)).rejects.toMatchObject({
      status: 404,
    });
    await expect(asActor(actor, replay)).resolves.toEqual(result);
    await expect(
      asActor(actor, () => replica.simulateNewSale(assetId, key, reviewed, 'NEW_SALE_STATUS')),
    ).resolves.toEqual(result);
    await expect(asActor(actor, () => replica.recoverNewSale(assetId))).resolves.toEqual({
      status: 'RECOVERED',
      reference: receipt.reference,
      selection: reviewed,
      ownershipBinding,
    });
    const retired = saleServices(restarted, undefined, {
      sampleA,
      sampleB: { ...sampleB, adapterId: 'replacement-b' },
    }).service;
    const review = { selection: reviewed, attemptReference: hashRequest({ ...where, key }) };
    const readSaved = () => retired.recoverNewSale(assetId, review);
    await expect(
      asActor(actor, () => retired.recoverNewSale(assetId, { selection: reviewed })),
    ).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(asActor({ ...actor, organizationId: org.b }, readSaved)).rejects.toMatchObject({
      status: 404,
    });
    await expect(asActor(actor, readSaved)).resolves.toEqual({
      status: 'RECOVERED',
      reference: receipt.reference,
      selection: reviewed,
      ownershipBinding,
    });
    await expect(
      asActor(actor, () => retired.simulateNewSale(assetId, key, reviewed)),
    ).rejects.toMatchObject({ status: 422 });
    const comparisonOnly = saleServices(restarted, undefined, {
      sampleA,
      sampleB: {
        adapterId: sampleB.adapterId,
        quote: sampleB.quote,
        capability: 'COMPARISON_ONLY',
      },
    }).service;
    const status = () => comparisonOnly.simulateNewSale(assetId, key, reviewed, 'NEW_SALE_STATUS');
    const otherActor = { ...actor, userId: id('USR') };
    await expect(asActor(otherActor, status)).rejects.toMatchObject({ status: 422 });
    const repriced = {
      ...reviewed,
      offer: { ...reviewed.offer, premiumMinor: '9007199254740992' },
    };
    await expect(
      asActor(actor, () => comparisonOnly.simulateNewSale(assetId, key, repriced)),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      asActor(actor, () => comparisonOnly.simulateNewSale(assetId, randomUUID(), reviewed)),
    ).rejects.toMatchObject({ status: 422 });
    await expect(asActor(actor, status)).resolves.toEqual(receipt);
    await expect(
      asActor(actor, () => comparisonOnly.simulateNewSale(assetId, key, reviewed)),
    ).resolves.toEqual(receipt);
    const recover = (target = review) => comparisonOnly.recoverNewSale(assetId, target);
    const unknown = { status: 'UNVERIFIED' };
    await expect(asActor(otherActor, () => recover())).resolves.toEqual(unknown);
    await expect(
      asActor(actor, () => recover({ ...review, selection: repriced })),
    ).resolves.toEqual(unknown);
    await expect(
      asActor(actor, () => comparisonOnly.recoverNewSale(assetId, { selection: repriced })),
    ).resolves.toEqual(unknown);
    await expect(
      asActor(actor, () =>
        recover({ ...review, attemptReference: hashRequest({ ...where, key: randomUUID() }) }),
      ),
    ).resolves.toEqual(unknown);
    await expect(asActor(actor, () => recover())).resolves.toEqual({
      status: 'RECOVERED',
      reference: receipt.reference,
      selection: reviewed,
      ownershipBinding,
    });
    expect(sampleB.simulate.mock.calls).toEqual([[requestHash]]);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    for (const local of [sampleA, sampleB]) {
      expect(local.quote).toHaveBeenCalledTimes(2);
      expect(local.lookup).not.toHaveBeenCalled();
    }
    const attempts = await asActor(actor, () =>
      restarted.client.idempotencyKey.findMany({ where }),
    );
    expect(attempts).toMatchObject([{ requestHash, state: 'COMPLETED', responseBody: result }]);
    expectNotDisclosed(attempts, [
      reviewed.offer.premiumMinor,
      reviewed.offer.deductibleMinor,
      reviewed.adapterBinding,
    ]);
    await expectNoPolicyEffects();
  });

  it('recovers only the owner’s sealed sale after rollover beside a different unresolved deductible', async () => {
    const { seed, live, quotes, acknowledgements, reviewed, ownershipBinding } =
      await reviewLocalSale('ACKNOWLEDGE');
    const { actor, org, where, assetId, expectNoPolicyEffects, transferAndReturn } = seed;
    const { sampleA, sampleB } = quotes;
    const sealed = await asActor(actor, () =>
      live.simulateNewSale(assetId, randomUUID(), reviewed),
    );
    expect(sealed).toMatchObject({ status: 'SIMULATED' });

    // Same UTC day, adapter and premium. Only the original deductible differs.
    const initial = await asActor(actor, () =>
      live.recoverNewSale(assetId, undefined, undefined, true, true),
    );
    if (initial.status !== 'CHOICES') throw new Error('Missing initial sale choice');
    expect(initial.unresolved).toBe(false);
    const offer = { ...reviewed.offer, deductibleMinor: '3456790' };
    sampleB.quote.mockResolvedValue({ window: reviewed.window, offer });
    const lost = new FixtureNewSaleProvider(acknowledgements, 'LOSE_REPLY_AFTER_ACCEPTANCE');
    sampleB.simulate.mockImplementationOnce(lost.simulate.bind(lost));
    const cold = saleServices(second, undefined, quotes).service;
    const key = randomUUID();
    const refused = { status: 'UNVERIFIED' };
    await expect(
      asActor(actor, () => cold.simulateNewSale(assetId, key, { ...reviewed, offer })),
    ).resolves.toEqual(refused);
    const attempts = () =>
      asActor(actor, () =>
        restarted.client.idempotencyKey.findMany({
          where: { ...where, endpoint: 'insurance:new-sale:fixture:v1' },
          orderBy: { key: 'asc' },
        }),
      );
    const before = await attempts();
    expect(before).toHaveLength(2);
    const pendingKey = hashRequest({ ...where, key });
    expect(before.find((row) => row.key === pendingKey)?.responseBody).toEqual({
      status: 'TIMED_OUT',
    });

    jest.setSystemTime(new Date(reviewed.window.validFrom));
    sampleA.quote.mockClear();
    sampleB.quote.mockClear();
    const replica = saleServices(restarted, undefined, quotes).service;
    const recover = () => replica.recoverNewSale(assetId, { selection: reviewed });
    await expect(asActor({ ...actor, roles: ['DRIVER'] }, recover)).rejects.toMatchObject({
      status: 403,
    });
    await expect(asActor({ ...actor, organizationId: org.b }, recover)).rejects.toMatchObject({
      status: 404,
    });
    await expect(asActor({ ...actor, userId: id('USR') }, recover)).resolves.toEqual(refused);
    await expect(asActor(actor, () => replica.recoverNewSale(assetId))).resolves.toEqual(refused);
    await expect(
      asActor(actor, () => replica.recoverNewSale(assetId, undefined, undefined, true)),
    ).resolves.toEqual(refused);
    const saved = await asActor(actor, () =>
      replica.recoverNewSale(assetId, undefined, undefined, true, true),
    );
    if (saved.status !== 'CHOICES') throw new Error('Missing saved sale');
    expect(saved).toEqual({
      status: 'CHOICES',
      choices: [expect.stringMatching(/^sc1_/)],
      unresolved: true,
    });
    const selectSaved = () => live.recoverNewSale(assetId, undefined, saved.choices[0], true, true);
    const inspect = { action: 'INSPECT', choice: saved.choices[0]! } as const;
    const selection = {
      kind: reviewed.kind,
      sample: reviewed.sample,
      window: reviewed.window,
      offer,
    };
    const reconcile = { ...inspect, action: 'RECONCILE', selection, ownershipBinding } as const;
    const readPending = (request: typeof inspect | typeof reconcile) =>
      replica.recoverNewSale(assetId, undefined, undefined, true, undefined, request);
    await expect(asActor(actor, () => readPending(inspect))).resolves.toEqual({
      status: 'PENDING_REVIEW',
      selection: { ...reviewed, offer },
      ownershipBinding,
    });
    for (const request of [inspect, reconcile]) {
      const read = () => readPending(request);
      await expect(asActor({ ...actor, roles: ['DRIVER'] }, read)).rejects.toMatchObject({
        status: 403,
      });
      await expect(asActor({ ...actor, organizationId: org.b }, read)).rejects.toMatchObject({
        status: 404,
      });
      await expect(asActor({ ...actor, userId: id('USR') }, read)).resolves.toEqual(refused);
      await expect(
        asActor(actor, () => readPending({ ...request, choice: initial.choices[0]! })),
      ).resolves.toEqual(refused);
    }
    await expect(
      asActor(actor, () =>
        readPending({ ...reconcile, selection: { ...selection, offer: reviewed.offer } }),
      ),
    ).resolves.toEqual(refused);
    await expect(
      asActor(actor, () => cold.recoverNewSale(assetId, undefined, initial.choices[0], true, true)),
    ).resolves.toEqual(refused);
    await expect(asActor({ ...actor, roles: ['DRIVER'] }, selectSaved)).rejects.toMatchObject({
      status: 403,
    });
    await expect(asActor({ ...actor, organizationId: org.b }, selectSaved)).rejects.toMatchObject({
      status: 404,
    });
    await expect(asActor({ ...actor, userId: id('USR') }, selectSaved)).resolves.toEqual(refused);
    await expect(asActor(actor, selectSaved)).resolves.toEqual({
      ...sealed,
      status: 'RECOVERED',
      selection: reviewed,
      ownershipBinding,
    });
    await expect(
      asActor(actor, () =>
        replica.recoverNewSale(assetId, { selection: reviewed, attemptReference: pendingKey }),
      ),
    ).resolves.toEqual(refused);
    await expect(asActor(actor, recover)).resolves.toEqual({
      ...sealed,
      status: 'RECOVERED',
      selection: reviewed,
      ownershipBinding,
    });
    const retired = saleServices(restarted, undefined, {
      sampleA,
      sampleB: {
        adapterId: sampleB.adapterId,
        quote: sampleB.quote,
        capability: 'COMPARISON_ONLY',
      },
    }).service;
    const recoverRetired = () => retired.recoverNewSale(assetId, { selection: reviewed });
    await expect(asActor(actor, recoverRetired)).resolves.toEqual({
      ...sealed,
      status: 'RECOVERED',
      selection: reviewed,
      ownershipBinding,
    });
    await expect(
      asActor(actor, () => retired.recoverNewSale(assetId, { selection: { ...reviewed, offer } })),
    ).resolves.toEqual(refused);
    await expect(attempts()).resolves.toEqual(before);
    await expectNoPolicyEffects();
    await transferAndReturn(saleServices(first));
    await expect(asActor(actor, recover)).resolves.toEqual(refused);
    await expect(asActor(actor, recoverRetired)).resolves.toEqual(refused);
    await expect(asActor(actor, selectSaved)).resolves.toEqual(refused);
    await expect(asActor(actor, () => readPending(inspect))).resolves.toEqual(refused);
    await expect(asActor(actor, () => readPending(reconcile))).resolves.toEqual(refused);
    await expect(attempts()).resolves.toEqual(before);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(sampleB.simulate).toHaveBeenCalledTimes(2);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(sampleA.quote).not.toHaveBeenCalled();
    expect(sampleB.quote).not.toHaveBeenCalled();
  });

  it('checks the exact persisted timeout across replicas without reselling or issuing a policy', async () => {
    const { seed, live, quotes, accepted, acknowledgements, reviewed, ownershipBinding } =
      await reviewLocalSale('ACKNOWLEDGE');
    const { actor, assetId, expectNoPolicyEffects } = seed;
    const { sampleA, sampleB } = quotes;
    const saved = await asActor(actor, () => live.simulateNewSale(assetId, randomUUID(), reviewed));
    expect(saved).toMatchObject({ status: 'SIMULATED' });
    const offer = { ...reviewed.offer, premiumMinor: '9007199254740994' };
    sampleB.quote.mockResolvedValue({ window: reviewed.window, offer });
    const lost = new FixtureNewSaleProvider(acknowledgements, 'LOSE_REPLY_AFTER_ACCEPTANCE');
    sampleB.simulate.mockImplementationOnce(lost.simulate.bind(lost));
    await expect(
      asActor(actor, () => live.simulateNewSale(assetId, randomUUID(), { ...reviewed, offer })),
    ).resolves.toEqual({ status: 'UNVERIFIED' });
    const [{ binding, reference }] = accepted.mock.calls[1]!;
    jest.setSystemTime(new Date(reviewed.window.validFrom));
    sampleA.quote.mockClear();
    sampleB.quote.mockClear();
    const reader = saleServices(second, undefined, quotes).service;
    const replica = saleServices(restarted, undefined, quotes).service;
    const choices = () =>
      asActor(actor, () => reader.recoverNewSale(assetId, undefined, undefined, true, true));
    const mixed = await choices();
    if (mixed.status !== 'CHOICES' || !mixed.unresolved || !mixed.choices[0])
      throw new Error('Missing mixed sale');
    const choice = mixed.choices[0];
    const pending = await asActor(actor, () =>
      reader.recoverNewSale(assetId, undefined, undefined, true, undefined, {
        action: 'INSPECT',
        choice,
      }),
    );
    expect(pending).toEqual({
      status: 'PENDING_REVIEW',
      selection: { ...reviewed, offer },
      ownershipBinding,
    });
    expect(sampleB.lookup).not.toHaveBeenCalled();
    const check = () =>
      asActor(actor, () =>
        replica.recoverNewSale(assetId, undefined, undefined, true, undefined, {
          action: 'RECONCILE',
          choice,
          ownershipBinding,
          selection: {
            kind: reviewed.kind,
            sample: reviewed.sample,
            window: reviewed.window,
            offer,
          },
        }),
      );
    await expect(check()).resolves.toEqual({
      status: 'RECOVERED',
      selection: { ...reviewed, offer },
      ownershipBinding,
      reference: `SIM-${reference}`,
    });
    await expect(check()).resolves.toEqual({ status: 'UNVERIFIED' });
    const updated = await choices();
    if (updated.status !== 'CHOICES') throw new Error('Missing saved sales');
    expect(updated.unresolved).toBe(false);
    expect(updated.choices).toHaveLength(2);
    expect(updated.choices).not.toContain(choice);
    expect(sampleB.lookup.mock.calls).toEqual([[binding]]);
    expect(sampleB.simulate).toHaveBeenCalledTimes(2);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(sampleA.quote).not.toHaveBeenCalled();
    expect(sampleB.quote).not.toHaveBeenCalled();
    await expectNoPolicyEffects();
  });

  it('blocks changed selected terms on either side of the claim while the other quote is offline', async () => {
    const { seed, live, quotes, accepted, reviewed, ownershipBinding } =
      await reviewLocalSale('ACKNOWLEDGE');
    const { actor, where, assetId, expectNoPolicyEffects } = seed;
    const { sampleA, sampleB } = quotes;
    const { window, offer } = reviewed;
    const key = randomUUID();
    const confirm = () => asActor(actor, () => live.simulateNewSale(assetId, key, reviewed));
    const replica = saleServices(restarted, undefined, quotes).service;
    const status = (selection = reviewed) =>
      asActor(actor, () => replica.simulateNewSale(assetId, key, selection, 'NEW_SALE_STATUS'));
    const attempts = () =>
      asActor(actor, () => restarted.client.idempotencyKey.findMany({ where }));
    const unverified = { status: 'UNVERIFIED' };
    const changed = { status: 422, code: 'BUSINESS_RULE_VIOLATION' };
    sampleA.quote.mockRejectedValue(new Error('Pricing is offline'));
    // These premiums differ by one rial but collapse to the same JavaScript Number.
    sampleB.quote.mockResolvedValueOnce({
      window,
      offer: { ...offer, premiumMinor: '9007199254740992' },
    });
    await expect(confirm()).rejects.toMatchObject(changed);
    await expect(attempts()).resolves.toEqual([]);
    await expect(status()).resolves.toEqual(unverified);
    await expect(attempts()).resolves.toEqual([]);

    const repriced = { ...reviewed, offer: { ...offer, deductibleMinor: '3456790' } };
    sampleB.quote
      .mockResolvedValueOnce({ window, offer })
      .mockResolvedValueOnce({ window, offer: repriced.offer });
    await expect(confirm()).rejects.toMatchObject(changed);
    const refused = await attempts();
    const scope = hashRequest({ ...where, key });
    expect(refused).toMatchObject([
      {
        endpoint: 'insurance:new-sale:fixture:v1',
        key: scope,
        requestHash: hashRequest({
          scope,
          userId: actor.userId,
          assetId,
          selection: reviewed,
          ownershipBinding,
        }),
        state: 'COMPLETED',
        responseStatus: 200,
        claimToken: expect.stringMatching(/^v3\.[a-f0-9]{64}\.[A-Za-z0-9_-]{59}\.[a-f0-9]{64}$/),
      },
    ]);
    expect(refused[0]?.responseBody).toEqual(unverified);
    expectNotDisclosed(refused, [
      key,
      offer.premiumMinor,
      offer.deductibleMinor,
      reviewed.adapterBinding,
    ]);
    // Only the exact status request can prove that the claimed sale never dispatched.
    await expect(status(repriced)).rejects.toMatchObject({
      status: 409,
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    await expect(
      asActor(actor, () => replica.simulateNewSale(assetId, key, reviewed)),
    ).resolves.toEqual(unverified);
    await expect(status()).resolves.toEqual({ status: 'PRE_DISPATCH_REFUSED' });
    await expect(asActor(actor, () => replica.recoverNewSale(assetId))).resolves.toEqual(
      unverified,
    );
    await expect(attempts()).resolves.toEqual(refused);
    expect(accepted).not.toHaveBeenCalled();
    for (const local of [sampleA, sampleB]) {
      expect(local.simulate).not.toHaveBeenCalled();
      expect(local.lookup).not.toHaveBeenCalled();
    }
    await expectNoPolicyEffects();
  });

  it('recovers the separately selected adapter after a durable refusal and lost reply', async () => {
    const { seed, live, quotes, accepted, reviewed, alternative, ownershipBinding } =
      await reviewLocalSale('LOSE_REPLY_AFTER_ACCEPTANCE');
    const { actor, org, where, assetId, expectNoPolicyEffects } = seed;
    const { sampleA, sampleB } = quotes;
    const { window, offer } = reviewed;
    const key = randomUUID();
    sampleB.quote
      .mockResolvedValueOnce({ window, offer })
      .mockRejectedValue(new Error('Pricing is offline'));
    await expect(
      asActor(actor, () => live.simulateNewSale(assetId, key, reviewed)),
    ).rejects.toMatchObject({ status: 422, code: 'BUSINESS_RULE_VIOLATION' });
    expect(accepted).not.toHaveBeenCalled();

    const cold = saleServices(second, undefined, quotes).service;
    await expect(
      asActor(actor, () => cold.simulateNewSale(assetId, key, reviewed, 'NEW_SALE_STATUS')),
    ).resolves.toEqual({ status: 'PRE_DISPATCH_REFUSED' });
    await expect(
      asActor(actor, () => cold.simulateNewSale(assetId, key, alternative)),
    ).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    const lostKey = randomUUID();
    await expect(
      asActor(actor, () => cold.simulateNewSale(assetId, lostKey, alternative)),
    ).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(accepted).toHaveBeenCalledTimes(1);
    const [{ binding, reference }] = accepted.mock.calls[0]!;
    jest.setSystemTime(new Date(window.validFrom));
    const replica = saleServices(restarted, undefined, quotes).service;
    await expect(
      asActor(actor, () => replica.simulateNewSale(assetId, lostKey, alternative)),
    ).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(sampleA.lookup).not.toHaveBeenCalled();
    const lostAttempt = () =>
      asActor(actor, () =>
        restarted.client.idempotencyKey.findFirst({
          where: {
            ...where,
            endpoint: 'insurance:new-sale:fixture:v1',
            key: hashRequest({ ...where, key: lostKey }),
          },
        }),
      );
    const lost = await lostAttempt();
    expect(lost?.requestHash).toBe(binding);
    expect(lost?.responseBody).toEqual({ status: 'TIMED_OUT' });
    await expect(
      asActor(actor, () => replica.simulateNewSale(assetId, key, reviewed, 'NEW_SALE_STATUS')),
    ).resolves.toEqual({ status: 'PRE_DISPATCH_REFUSED' });
    const lostStatus = () =>
      asActor(actor, () =>
        replica.simulateNewSale(assetId, lostKey, alternative, 'NEW_SALE_STATUS'),
      );
    sampleA.lookup.mockRejectedValueOnce(new Error('Fixture unavailable'));
    await expect(lostStatus()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(lostAttempt()).resolves.toEqual(lost);
    expect(sampleA.lookup.mock.calls).toEqual([[binding]]);
    const recover = () => replica.recoverNewSale(assetId);
    await expect(asActor({ ...actor, organizationId: org.b }, recover)).rejects.toMatchObject({
      status: 404,
    });
    await expect(asActor({ ...actor, roles: ['DRIVER'] }, recover)).rejects.toMatchObject({
      status: 403,
    });
    await expect(asActor({ ...actor, userId: id('USR') }, recover)).resolves.toEqual({
      status: 'UNVERIFIED',
    });
    expect(sampleA.lookup.mock.calls).toEqual([[binding]]);
    await expect(asActor(actor, recover)).resolves.toEqual({
      status: 'RECOVERED',
      reference: 'SIM-' + reference,
      selection: alternative,
      ownershipBinding,
    });
    const receipt = { status: 'SIMULATED', reference: 'SIM-' + reference };
    await expect(lostStatus()).resolves.toEqual(receipt);
    expect((await lostAttempt())?.responseBody).toEqual(receipt);
    expect(sampleA.simulate.mock.calls).toEqual([[binding]]);
    expect(sampleA.lookup.mock.calls).toEqual([[binding], [binding]]);
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    const attempts = await asActor(actor, () =>
      restarted.client.idempotencyKey.findMany({ where }),
    );
    expect(attempts).toHaveLength(2);
    expectNotDisclosed(attempts, [
      key,
      lostKey,
      offer.premiumMinor,
      offer.deductibleMinor,
      reviewed.adapterBinding,
      alternative.adapterBinding,
    ]);
    await expectNoPolicyEffects();
  });

  it.each([1, 2])(
    'recovers only a unique accepted local quote after reply loss and expiry (%i attempts)',
    async (attemptCount) => {
      const { seed, live, quotes, accepted, reviewed, ownershipBinding } = await reviewLocalSale(
        'LOSE_REPLY_AFTER_ACCEPTANCE',
      );
      const { actor, where, assetId, expectNoPolicyEffects } = seed;
      const { sampleA, sampleB } = quotes;
      const { window, offer } = reviewed;
      const uncertain = { status: 'UNVERIFIED' };
      for (let attempt = 0; attempt < attemptCount; attempt++) {
        await expect(
          asActor(actor, () => live.simulateNewSale(assetId, randomUUID(), reviewed)),
        ).resolves.toEqual(uncertain);
      }
      expect(accepted).toHaveBeenCalledTimes(attemptCount);
      const [{ binding, reference }] = accepted.mock.calls[0]!;
      for (const local of [sampleA, sampleB]) {
        local.quote.mockClear().mockRejectedValue(new Error('Pricing is offline'));
      }
      jest.setSystemTime(new Date(window.validFrom));
      const replica = saleServices(restarted, undefined, quotes).service;
      const recover = () => asActor(actor, () => replica.recoverNewSale(assetId));
      const expected =
        attemptCount === 1
          ? {
              status: 'RECOVERED',
              reference: 'SIM-' + reference,
              selection: reviewed,
              ownershipBinding,
            }
          : uncertain;
      await expect(recover()).resolves.toEqual(expected);
      await expect(recover()).resolves.toEqual(expected);
      expect(sampleB.lookup.mock.calls).toEqual(attemptCount === 1 ? [[binding]] : []);
      expect(sampleB.simulate).toHaveBeenCalledTimes(attemptCount);
      expect(sampleA.simulate).not.toHaveBeenCalled();
      expect(sampleA.lookup).not.toHaveBeenCalled();
      expect(sampleA.quote).not.toHaveBeenCalled();
      expect(sampleB.quote).not.toHaveBeenCalled();
      const attempts = await asActor(actor, () =>
        restarted.client.idempotencyKey.findMany({ where }),
      );
      expect(attempts).toHaveLength(attemptCount);
      expectNotDisclosed(attempts, [
        offer.premiumMinor,
        offer.deductibleMinor,
        reviewed.adapterBinding,
      ]);
      await expectNoPolicyEffects();
    },
  );

  it('selects a persisted receipt by UTC quote day after an overflowing day and restart', async () => {
    const { seed, live, quotes, reviewed, ownershipBinding } = await reviewLocalSale('ACKNOWLEDGE');
    const { actor, assetId, expectNoPolicyEffects } = seed;
    const { sampleA, sampleB } = quotes;
    const simulate = (selection: typeof reviewed) =>
      asActor(actor, () => live.simulateNewSale(assetId, randomUUID(), selection));
    for (let i = 0; i <= maxReceiptChoices; i++) {
      await expect(simulate(reviewed)).resolves.toMatchObject({ status: 'SIMULATED' });
    }
    jest.setSystemTime(new Date(reviewed.window.validFrom));
    const window = fixtureSaleWindow(new Date());
    const offer = { ...reviewed.offer, premiumMinor: '9007199254740994' };
    sampleA.quote.mockResolvedValue({ window, offer });
    sampleB.quote.mockResolvedValue({ window, offer });
    const selection = { ...reviewed, window, offer };
    const receipt = await simulate(selection);
    if (receipt.status !== 'SIMULATED') throw new Error('Missing second-day receipt');

    jest.setSystemTime(new Date(window.validTo));
    sampleA.quote.mockClear();
    sampleB.quote.mockClear();
    const replica = saleServices(restarted, undefined, quotes).service;
    const read = (day?: string, choice?: string) =>
      replica.recoverNewSale(assetId, undefined, choice, true, true, undefined, day);
    const refused = { status: 'UNVERIFIED' };
    await expect(asActor(actor, () => read())).resolves.toEqual(refused);
    await expect(asActor(actor, () => read('2028-02-28'))).resolves.toEqual(refused);
    const quoteDay = '2028-02-29';
    const saved = await asActor(actor, () => read(quoteDay));
    if (saved.status !== 'CHOICES' || !saved.choices[0]) throw new Error('Missing dated choice');
    expect(saved.choices).toHaveLength(1);
    const select = () => read(quoteDay, saved.choices[0]);
    await expect(asActor({ ...actor, userId: id('USR') }, select)).resolves.toEqual(refused);
    await expect(asActor(actor, select)).resolves.toEqual({
      status: 'RECOVERED',
      reference: receipt.reference,
      selection,
      ownershipBinding,
    });
    expect(sampleB.simulate).toHaveBeenCalledTimes(maxReceiptChoices + 2);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    for (const adapter of [sampleA, sampleB]) {
      expect(adapter.quote).not.toHaveBeenCalled();
      expect(adapter.lookup).not.toHaveBeenCalled();
    }
    await expectNoPolicyEffects();
  });

  it('recovers the signed review after a lost completion write, restart and UTC rollover', async () => {
    const { org, actor, where, assetId, expectNoPolicyEffects } = await seedSale();
    const session = { ...portalSession(org.a), subject: actor.userId };
    const attempts = () =>
      asActor(actor, () => restarted.client.idempotencyKey.findMany({ where }));
    const posts: { key: string | null; body: unknown; status: number; result: unknown }[] = [];
    const directory = await mkdtemp(join(process.cwd(), '.insurance-test-'));
    let app: INestApplication | undefined;
    const currentApp = (): INestApplication => {
      if (!app) throw new Error('Missing sale fixture');
      return app;
    };
    try {
      freezeReviewDate();
      jest.setSystemTime(new Date('2028-02-28T23:59:30Z'));
      const simulate = jest.spyOn(FixtureNewSaleProvider.prototype, 'simulate');
      const lookup = jest.spyOn(FixtureNewSaleProvider.prototype, 'lookup');
      const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      app = await saleApp(first, { directory });
      connectInsurancePortal(session, assetId, currentApp, {
        onSimulation: (response, key, body) => {
          posts.push({ key, body, status: response.status, result: response.body });
          return response.text;
        },
      });

      const comparisonPage = z.object({
        kind: z.literal('OK'),
        review: z.object({
          tokens: z.object({ sampleB: z.string() }),
          selections: z.object({ sampleB: z.string().regex(/^[\w-]{43}$/) }),
        }),
      });
      const load = async () =>
        comparisonPage.parse(await portal.fetchInsuranceQuotes(session, assetId)).review;
      // Reload retains only this opaque choice. Even a matching choice cannot dispatch.
      const savedChoice = (await load()).selections.sampleB;
      const review = await load();
      expect(review.selections.sampleB).toBe(savedChoice);
      await expect(
        portal.confirmInsuranceSimulation(session, assetId, null, savedChoice),
      ).resolves.toBeUndefined();
      const reviewed = await portal.reviewInsuranceQuote(
        session,
        assetId,
        null,
        review.tokens.sampleB,
      );
      const terms = { sample: 'sampleB', window: comparison.window, offer: fixtureOffers.sampleB };
      expect(reviewed).toEqual({
        kind: 'REVIEWED',
        ...terms,
        confirmation: expect.any(String),
        recoveryReference: expect.any(String),
      });
      const { confirmation, recoveryReference } = z
        .object({ confirmation: z.string().min(1), recoveryReference: z.string().min(1) })
        .parse(reviewed);
      expect(posts).toHaveLength(0);
      await expect(attempts()).resolves.toEqual([]);
      const { ownershipBinding, saleBindings } = await asActor(actor, () =>
        currentApp().get(InsuranceService).newSaleStatusAccess(assetId),
      );
      const selection = { kind: 'REVIEWED', ...terms, adapterBinding: saleBindings.sampleB };
      const sale = { selection, receipt: 'BOUND_V1' };
      const confirm = () => portal.confirmInsuranceSimulation(session, assetId, null, confirmation);
      const status = (owner = session) =>
        portal.confirmInsuranceSimulation(
          owner,
          assetId,
          null,
          recoveryReference,
          'NEW_SALE_STATUS',
        );
      expect(simulate).not.toHaveBeenCalled();

      // Only lose the completion write. The claim and fixture acknowledgement must survive.
      const finish = jest
        .spyOn(NewSaleAttemptStore.prototype, 'finish')
        .mockRejectedValueOnce(new Error('private completion detail'));
      await expect(confirm()).resolves.toEqual({ kind: 'RETRY', confirmation });
      const key = z.uuid().parse(posts[0]?.key);
      expect(posts).toEqual([{ key, body: sale, status: 500, result: expect.any(Object) }]);
      const scope = hashRequest({ ...where, key });
      const binding = hashRequest({
        scope,
        userId: actor.userId,
        assetId,
        selection,
        ownershipBinding,
      });
      expect(simulate.mock.calls).toEqual([[binding]]);
      const accepted = await new LocalFixtureAcknowledgements(directory).lookup(binding);
      if (!accepted) throw new Error('Missing fixture acceptance before completion loss');
      const result = { status: 'SIMULATED', reference: 'SIM-' + accepted.reference };
      expect(finish).toHaveBeenCalledTimes(1);
      expect(finish.mock.calls[0]?.[2]).toEqual(result);
      const pending = await attempts();
      expect(pending).toEqual([
        expect.objectContaining({
          endpoint: 'insurance:new-sale:fixture:v1',
          key: scope,
          requestHash: binding,
          claimToken: finish.mock.calls[0]?.[1],
          state: 'IN_PROGRESS',
          responseStatus: null,
          responseBody: null,
        }),
      ]);
      await expectNoPolicyEffects();
      await app.close();

      app = await saleApp(restarted, { directory });
      await expect(confirm()).resolves.toEqual({ kind: 'UNVERIFIED', confirmation });
      expect(posts[1]).toEqual({ key, body: sale, status: 200, result: { status: 'UNVERIFIED' } });
      jest.setSystemTime(new Date('2028-02-29T00:00:01Z'));
      await expect(confirm()).resolves.toEqual({ kind: 'CHANGED' });
      const reads = jest.mocked(fetch).mock.calls.length;
      const foreign = {
        ...portalSession(org.b),
        subject: actor.userId,
        csrfToken: session.csrfToken,
      };
      const otherUser = { ...session, subject: id('USR') };
      const driver = {
        ...portalSession(org.a, 'DRIVER'),
        subject: actor.userId,
        csrfToken: session.csrfToken,
      };
      for (const owner of [foreign, otherUser, driver, { ...session, csrfToken: randomUUID() }]) {
        await expect(status(owner)).resolves.toBeUndefined();
      }
      await expect(
        portal.confirmInsuranceSimulation(session, assetId, null, recoveryReference),
      ).resolves.toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(reads);
      expect(posts).toHaveLength(2);

      const check = { ...sale, operation: 'NEW_SALE_STATUS' };
      const directStatus = (owner: typeof session, requestKey = key): request.Test =>
        request(currentApp().getHttpServer())
          .post(`/v1/assets/${assetId}/insurance-simulations`)
          .set({
            'test-org': owner.organizationId,
            'test-user': owner.subject,
            'test-role': owner.role,
            Authorization: 'Bearer ' + owner.accessToken,
            'Idempotency-Key': requestKey,
          })
          .send(check);
      const denied = [
        await directStatus(foreign).expect(404),
        await directStatus(driver).expect(403),
      ];
      // Adapter bindings include the reviewing user. A different user must be
      // refused before lookup, whether the idempotency key exists or not.
      for (const requestKey of [key, randomUUID()]) {
        const refusal = await directStatus(otherUser, requestKey).expect(422);
        expect(refusal.body).toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
        denied.push(refusal);
      }
      expect(lookup).not.toHaveBeenCalled();
      await expect(attempts()).resolves.toEqual(pending);
      await asActor({ ...actor, organizationId: org.b }, async () => {
        await expect(
          restarted.client.idempotencyKey.count({ where: { organizationId: org.b } }),
        ).resolves.toBe(0);
      });

      // The encrypted reference carries the original terms without reading tomorrow's quote.
      const recovered = { kind: 'SIMULATED', ...terms, policyLookup: expect.any(String) };
      await expect(status()).resolves.toEqual(recovered);
      const sealed = await attempts();
      expect(sealed).toEqual([
        {
          ...pending[0],
          claimToken: expect.stringMatching(/^v2\.[a-f0-9]{64}\.[a-f0-9]{64}$/),
          state: 'COMPLETED',
          responseStatus: 200,
          responseBody: result,
        },
      ]);
      await app.close();
      app = await saleApp(second);
      await expect(status()).resolves.toEqual(recovered);
      const receipt = { ...result, receiptProof: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) };
      const statusPost = { key, body: check, status: 200, result: receipt };
      expect(posts.slice(2)).toEqual([statusPost, statusPost]);
      expect(fetch).toHaveBeenCalledTimes(reads + 2);
      expect(simulate.mock.calls).toEqual([[binding]]);
      expect(lookup.mock.calls).toEqual([[binding]]);
      expect(finish).toHaveBeenCalledTimes(2);
      expect(finish.mock.calls[1]?.slice(1)).toEqual([pending[0]?.claimToken, result]);
      await expect(attempts()).resolves.toEqual(sealed);
      for (const [operation, status] of [
        ['NEW_SALE_SIMULATION', 'FAILED'],
        ['NEW_SALE_SIMULATION', 'UNVERIFIED'],
        ['NEW_SALE_STATUS', 'SIMULATED'],
      ]) {
        expect(audit).toHaveBeenCalledWith({
          action: 'insurance.new-sale.simulation',
          operation,
          ...where,
          userId: actor.userId,
          assetId,
          requestId: 'req-sample',
          correlationId: 'corr-sample',
          status,
        });
      }
      expectNotDisclosed(
        [posts[0]?.result, ...denied.map((response) => response.body), audit.mock.calls],
        [
          'private completion detail',
          session.accessToken,
          session.csrfToken,
          foreign.accessToken,
          driver.accessToken,
          key,
          binding,
          ownershipBinding,
          saleBindings.sampleB,
          savedChoice,
          confirmation,
          recoveryReference,
          result.reference,
          terms.offer.premiumMinor,
          terms.offer.deductibleMinor,
        ],
      );
      await expectNoPolicyEffects();
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
      await app?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('recovers the authorized HTTP sale beyond 1,024 claims only with complete, unique evidence', async () => {
    const { org, actor, where, assetId, expectNoPolicyEffects } = await seedSale();
    const key = randomUUID();
    const path = `/v1/assets/${assetId}`;
    const headers = {
      'test-org': org.a,
      'test-user': actor.userId,
      'test-role': 'FLEET_MANAGER',
      Authorization: 'Bearer fixture-sale-token',
    };
    const post = (app: INestApplication): request.Test =>
      request(app.getHttpServer())
        .post(path + '/insurance-simulations')
        .set(headers)
        .set('Idempotency-Key', key);
    const attempts = () =>
      asActor(actor, () => restarted.client.idempotencyKey.findMany({ where }));
    const directory = await mkdtemp(join(process.cwd(), '.insurance-test-'));
    let app: INestApplication | undefined;
    try {
      freezeReviewDate();
      const simulate = jest.spyOn(FixtureNewSaleProvider.prototype, 'simulate');
      const lookup = jest.spyOn(FixtureNewSaleProvider.prototype, 'lookup');
      const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      app = await saleApp(first, { directory, scenario: 'LOSE_REPLY_AFTER_ACCEPTANCE' });
      const quotes = await request(app.getHttpServer())
        .get(path + '/insurance-quotes')
        .set(headers)
        .expect('Cache-Control', 'private, no-store')
        .expect(200);
      const { window, offers } = insuranceQuoteResponseSchema.parse(quotes.body);
      expect(offers.sampleA.status).toBe('AVAILABLE');
      expect(offers.sampleB.status).toBe('AVAILABLE');
      const reviewed = { kind: 'REVIEWED', sample: 'sampleB', window, offer: offers.sampleB };
      const sale = { selection: reviewed, receipt: 'BOUND_V1' };
      const status = { ...sale, operation: 'NEW_SALE_STATUS' };
      const other = { ...reviewed, sample: 'sampleA', offer: offers.sampleA };
      const uncertain = { status: 'UNVERIFIED' };
      const insurance = app.get(InsuranceService);
      const { ownershipBinding } = await asActor(actor, () =>
        insurance.compareQuotes(assetId, undefined, undefined, false, true),
      );
      expect(ownershipBinding).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const scope = hashRequest({ ...where, key });
      const binding = hashRequest({
        scope,
        userId: actor.userId,
        assetId,
        selection: reviewed,
        ownershipBinding,
      });
      await post(app)
        .send(sale)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, uncertain);
      expect(simulate.mock.calls).toEqual([[binding]]);
      const accepted = await new LocalFixtureAcknowledgements(directory).lookup(binding);
      if (!accepted) throw new Error('Missing local acceptance before reply loss');
      const original = await attempts();
      expect(original).toEqual([
        expect.objectContaining({
          endpoint: 'insurance:new-sale:fixture:v1',
          key: scope,
          requestHash: binding,
          state: 'COMPLETED',
          responseStatus: 200,
          responseBody: { status: 'TIMED_OUT' },
        }),
      ]);
      await app.close();

      // The new service sees the committed attempt but has no provider evidence.
      app = await saleApp(second);
      for (const body of [sale, status]) {
        await post(app).unset('Authorization').send(body).expect(401);
        await post(app).set('test-role', 'DRIVER').send(body).expect(403);
        await post(app).set('test-org', org.b).send(body).expect(404);
        await post(app).set('test-user', id('USR')).send(body).expect(409);
        const conflict = await post(app)
          .send({ ...body, selection: other })
          .expect(409);
        expect(conflict.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      }
      await post(app).send(sale).expect(200, uncertain);
      expect(lookup).not.toHaveBeenCalled();
      await post(app)
        .send(status)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, uncertain);
      expect(lookup.mock.calls).toEqual([[binding]]);
      await expect(attempts()).resolves.toEqual(original);
      await expectNoPolicyEffects();
      for (const operation of ['NEW_SALE_SIMULATION', 'NEW_SALE_STATUS']) {
        expect(audit).toHaveBeenCalledWith({
          action: 'insurance.new-sale.simulation',
          operation,
          ...where,
          userId: actor.userId,
          assetId,
          requestId: 'req-sample',
          correlationId: 'corr-sample',
          status: 'UNVERIFIED',
        });
      }
      await app.close();

      // Reconnecting the original fixture must not turn a retry into a status lookup.
      app = await saleApp(restarted, { directory });
      await post(app).send(sale).expect(200, uncertain);
      expect(lookup).toHaveBeenCalledTimes(1);
      const receipt = await post(app).send(status).expect(200);
      const result = { status: 'SIMULATED', reference: 'SIM-' + accepted.reference };
      expect(receipt.body).toEqual({
        ...result,
        receiptProof: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      });
      await post(app).send(sale).expect(200, receipt.body);
      await post(app).send(status).expect(200, receipt.body);
      const sealed = await attempts();
      expect(sealed).toEqual([
        {
          ...original[0],
          claimToken: expect.stringMatching(/^v2\.[a-f0-9]{64}\.[a-f0-9]{64}$/),
          responseBody: result,
        },
      ]);
      // A fresh challenge after storage loss resolves the same durable row.
      // Neither the old submission key nor the selection is sent by the caller.
      jest.setSystemTime(new Date('2028-03-02T00:00:00Z'));
      const recovery = { operation: 'NEW_SALE_RECOVERY', receipt: 'BOUND_V1' };
      await post(app)
        .set('test-org', org.b)
        .set('Idempotency-Key', randomUUID())
        .send(recovery)
        .expect(404);
      await post(app)
        .set('test-user', id('USR'))
        .set('Idempotency-Key', randomUUID())
        .send(recovery)
        .expect(200, uncertain);
      const { incomplete, conflict } = await asActor(actor, () =>
        seedRecoveryHistory(first.client, org.a, 'insurance:new-sale:fixture:v1', scope),
      );
      const partial = new NewSaleIssuanceAdapter(
        app.get(InsuranceService),
        new FixtureNewSaleProvider(),
        timeoutMs,
        incomplete,
      );
      await expect(asActor(actor, () => partial.recover(assetId))).resolves.toEqual(uncertain);
      const recovered = await post(app)
        .set('Idempotency-Key', randomUUID())
        .send(recovery)
        .expect(200);
      expect(recovered.body).toEqual({
        status: 'RECOVERED',
        reference: result.reference,
        selection: reviewed,
        ownershipBinding,
        receiptProof: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      });
      await asActor(actor, () =>
        first.client.idempotencyKey.createMany({
          data: {
            ...conflict,
            createdAt: original[0]!.createdAt,
            requestHash: hashRequest({
              scope: conflict.key,
              userId: actor.userId,
              assetId,
              selection: reviewed,
              ownershipBinding,
            }),
          },
        }),
      );
      await post(app).set('Idempotency-Key', randomUUID()).send(recovery).expect(200, uncertain);
      expect(simulate.mock.calls).toEqual([[binding]]);
      expect(lookup.mock.calls).toEqual([[binding], [binding]]);
      await asActor(actor, async () => {
        const scopeFilter = { ...where, endpoint: conflict.endpoint };
        await expect(restarted.client.idempotencyKey.count({ where: scopeFilter })).resolves.toBe(
          recoveryHistorySize + 2,
        );
        await expect(
          restarted.client.idempotencyKey.findFirst({ where: { ...scopeFilter, key: scope } }),
        ).resolves.toEqual(sealed[0]);
      });
      await expectNoPolicyEffects();
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
      await app?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  function setup() {
    // These direct clients use the same fixed quote as the HTTP review.
    freezeReviewDate();
    const org = tenants();
    const actor = { organizationId: org.a, userId: 'USR-ITEST-MANAGER' };
    const command = { assetId: 'AST-ITEST', idempotencyKey: randomUUID(), selection };
    const provider = new FixtureNewSaleProvider();
    const acknowledge = provider.simulate.bind(provider);
    const simulate = jest.spyOn(provider, 'simulate');
    const stores = [first, second, restarted].map((client) => new NewSaleAttemptStore(client));
    const adapters = stores.map(
      (store) => new NewSaleIssuanceAdapter(insurance, provider, timeoutMs, store),
    );
    return { org, actor, command, provider, acknowledge, simulate, stores, adapters };
  }

  it('refuses a stale first claim before writing or dispatching on the following UTC day', async () => {
    const { actor, command, simulate, stores, adapters } = setup();
    const claim = jest.spyOn(stores[0], 'claim');
    jest.setSystemTime(new Date('2028-02-29T00:00:00Z'));
    await asActor(actor, async () => {
      await expect(adapters[0].issue(command)).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
      });
      expect(claim).not.toHaveBeenCalled();
      expect(simulate).not.toHaveBeenCalled();
      await expect(
        restarted.client.idempotencyKey.count({ where: { organizationId: actor.organizationId } }),
      ).resolves.toBe(0);
    });
  });

  it('races two clients on the unique insert, replays after restart and isolates tenant and input', async () => {
    const { org, actor, command, simulate, stores, adapters } = setup();
    // Force both readers past the initial miss before either can insert.
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    let count = 0;
    for (const store of stores.slice(0, 2)) {
      const claim = store.claim.bind(store);
      jest.spyOn(store, 'claim').mockImplementationOnce(async (request) => {
        if (++count === 2) release();
        await ready;
        return claim(request);
      });
    }
    const [result, retry] = await Promise.all(
      adapters.slice(0, 2).map((adapter) => asActor(actor, () => adapter.issue(command))),
    );
    expect(result).toMatchObject({ status: 'SIMULATED' });
    expect(retry).toEqual(result);
    const cold = new FixtureNewSaleProvider();
    const dispatch = jest.spyOn(cold, 'simulate');
    const lookup = jest.spyOn(cold, 'lookup');
    const replay = new NewSaleIssuanceAdapter(
      insurance,
      cold,
      timeoutMs,
      new NewSaleAttemptStore(restarted),
    );
    await expect(asActor(actor, () => replay.issue(command))).resolves.toEqual(result);
    await expect(asActor(actor, () => replay.status(command))).resolves.toEqual(result);
    const conflict = { code: 'IDEMPOTENCY_KEY_REUSED' };
    await expect(
      asActor(actor, () => replay.issue({ ...command, assetId: 'AST-OTHER' })),
    ).rejects.toMatchObject(conflict);
    await expect(
      asActor({ ...actor, userId: 'USR-OTHER' }, () => replay.status(command)),
    ).rejects.toMatchObject(conflict);
    expect(dispatch).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(1);
    const other = { ...actor, organizationId: org.b };
    await expect(asActor(other, () => replay.status(command))).resolves.toEqual({
      status: 'UNVERIFIED',
    });
    await expect(asActor(other, () => replay.issue(command))).resolves.not.toEqual(result);
    await expect(asActor(actor, () => replay.issue(command))).resolves.toEqual(result);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const where = { organizationId: org.a };
    const rows = await asActor(actor, async () => first.client.idempotencyKey.findMany({ where }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      state: 'COMPLETED',
      responseBody: result,
      expiresAt: new Date('9999-12-31T23:59:59.999Z'),
    });
    for (const value of [command.idempotencyKey, command.assetId, actor.userId, 'premiumMinor']) {
      expect(JSON.stringify(rows)).not.toContain(value);
    }
    // A valid-looking replacement reference must not redirect a replay.
    await asActor(actor, async () =>
      first.client.idempotencyKey.updateMany({
        where: { ...where, endpoint: rows[0].endpoint, key: rows[0].key },
        data: { responseBody: { status: 'SIMULATED', reference: 'SIM-' + randomUUID() } },
      }),
    );
    await expect(asActor(actor, () => replay.issue(command))).rejects.toMatchObject({
      status: 500,
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it.each(['lost', 'malformed'])('reconciles a %s sale reply across clients', async (failure) => {
    const { actor, command, provider, acknowledge, simulate, adapters } = setup();
    const lookup = jest.spyOn(provider, 'lookup');
    let reference: string | undefined;
    simulate.mockImplementationOnce(async (binding) => {
      reference = (await acknowledge(binding)).reference;
      if (failure === 'malformed') return { source: 'FIXTURE', binding, reference: 'invalid' };
      throw new Error('fixture disconnected after recording');
    });

    const uncertain = { status: 'UNVERIFIED' };
    await expect(asActor(actor, () => adapters[0].issue(command))).resolves.toEqual(uncertain);
    const cold = adapters[2];
    await expect(
      asActor({ ...actor, userId: id('USR') }, () => cold.status(command)),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    await asActor(actor, async () => {
      const where = { organizationId: actor.organizationId };
      const attempts = () =>
        restarted.client.idempotencyKey.findMany({
          where,
          select: { state: true, responseBody: true },
        });
      await expect(Promise.all([cold.issue(command), adapters[1].issue(command)])).resolves.toEqual(
        [uncertain, uncertain],
      );
      expect(lookup).not.toHaveBeenCalled();
      lookup.mockResolvedValueOnce({
        source: 'FIXTURE',
        binding: 'other',
        reference: randomUUID(),
      });
      await expect(cold.status(command)).resolves.toEqual(uncertain);
      await expect(attempts()).resolves.toEqual([
        { state: 'COMPLETED', responseBody: { status: 'TIMED_OUT' } },
      ]);
      const receipt = { status: 'SIMULATED', reference: `SIM-${reference}` };
      await expect(cold.status(command)).resolves.toEqual(receipt);
      await expect(adapters[1].issue(command)).resolves.toEqual(receipt);
      await expect(attempts()).resolves.toEqual([{ state: 'COMPLETED', responseBody: receipt }]);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls).toEqual([simulate.mock.calls[0], simulate.mock.calls[0]]);
      await expect(restarted.client.insurancePolicy.count({ where })).resolves.toBe(0);
      await expect(restarted.client.assetTimelineEntry.count({ where })).resolves.toBe(0);
      await expect(restarted.client.outboxMessage.count({ where })).resolves.toBe(0);
    });
  });

  it('requires explicit lookup after timeout and persists verified late evidence', async () => {
    const { actor, command, provider, simulate, stores, adapters } = setup();
    const lookup = jest.spyOn(provider, 'lookup');
    simulate.mockImplementationOnce(() => new Promise(() => {}));
    await asActor(actor, async () => {
      const uncertain = { status: 'UNVERIFIED' };
      await expect(adapters[0].issue(command)).resolves.toEqual(uncertain);
      await expect(adapters[2].issue(command)).resolves.toEqual(uncertain);
      expect(lookup).not.toHaveBeenCalled();
      const reference = randomUUID();
      // A stale lookup on another replica cannot overwrite the first verified response.
      lookup.mockImplementationOnce(async (binding) => ({
        source: 'FIXTURE',
        binding,
        reference: randomUUID(),
      }));
      lookup.mockImplementationOnce(async (binding) => ({ source: 'FIXTURE', binding, reference }));
      const finish = stores[2].finish.bind(stores[2]);
      jest.spyOn(stores[2], 'finish').mockImplementationOnce(async (...args) => {
        await expect(adapters[1].status(command)).resolves.toEqual({
          status: 'SIMULATED',
          reference: 'SIM-' + reference,
        });
        return finish(...args);
      });
      const result = await adapters[2].status(command);
      expect(result).toEqual({ status: 'SIMULATED', reference: 'SIM-' + reference });
      await expect(adapters[1].issue(command)).resolves.toEqual(result);
      expect(simulate).toHaveBeenCalledTimes(1);
    });
  });

  it('never dispatches on an ambiguous insert, even if a different client retries', async () => {
    const { actor, command, simulate, stores, adapters } = setup();
    const claim = stores[0].claim.bind(stores[0]);
    jest.spyOn(stores[0], 'claim').mockImplementationOnce(async (...args) => {
      await claim(...args);
      throw new Error('confidential');
    });
    await asActor(actor, async () => {
      await expect(adapters[0].issue(command)).rejects.toMatchObject({
        message: 'Insurance simulation store unavailable',
      });
      const offer = { ...selection.offer, premiumMinor: '1' };
      await expect(
        adapters[1].issue({ ...command, selection: { ...selection, offer } }),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      await expect(adapters[2].issue(command)).resolves.toEqual({ status: 'UNVERIFIED' });
      expect(simulate).not.toHaveBeenCalled();
    });
  });

  it('retains the claim if the process loses the completion write', async () => {
    const { actor, command, simulate, stores, adapters } = setup();
    jest.spyOn(stores[0], 'finish').mockRejectedValueOnce(new Error('confidential'));
    await asActor(actor, async () => {
      await expect(adapters[0].issue(command)).rejects.toMatchObject({
        message: 'Insurance simulation store unavailable',
      });
      await expect(adapters[2].issue(command)).resolves.toEqual({ status: 'UNVERIFIED' });
      expect(simulate).toHaveBeenCalledTimes(1);
    });
  });
});
