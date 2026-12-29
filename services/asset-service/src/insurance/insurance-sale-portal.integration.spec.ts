import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Logger, VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { z } from 'zod';
import type { InsuranceWindow } from '@rasta/contracts/dist/common/insurance-quotes';
import { AllExceptionsFilter, RolesGuard } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import { attemptDelegate } from '../../test/insurance-attempt-store';
import { recordTestContext } from '../../test/record-context';
import { AssetController } from '../asset/asset.controller';
import { AssetRepository } from '../asset/asset.repository';
import { AssetService } from '../asset/asset.service';
import { IdempotencyStore } from '../asset/idempotency';
import { assetEnvSchema } from '../config/env';
import { ClaimService } from './claim.service';
import { fixtureOffers, fixtureSaleWindow, insuranceQuoteResponseSchema } from './insurance-quotes';
import { createInsuranceService, InsuranceService } from './insurance.service';
import { FixtureNewSaleProvider } from './new-sale-issuance';

// Resolve Next's source aliases inside this test only. Run the actual portal signing,
// gateway and receipt verification code without importing the web tree into the service build.
const web = join(__dirname, '../../../../apps/web/src');
for (const name of [
  'app/assets/[id]/insurance-form-fields',
  'lib/asset-fields',
  'lib/asset-form-fields',
  'lib/asset-record-fields',
  'lib/driver-fields',
  'lib/form-fields',
  'lib/form-issues',
  'lib/format',
  'lib/own-key',
  'lib/page-context',
  'lib/place-order-fields',
  'lib/release-messages',
  'lib/repair-order-fields',
  'lib/usage-fields',
]) {
  jest.doMock(`@/${name}`, () => jest.requireActual(join(web, name)), { virtual: true });
}
const env = {
  API_GATEWAY_URL: 'http://127.0.0.1:3100',
  WEB_SESSION_SECRET: randomUUID(),
  WEB_SESSION_MAX_AGE_SECONDS: 3600,
};
jest.doMock(join(web, 'server/env'), () => ({ webServerEnv: () => env }));
const { actingAccessToken } = jest.requireActual<{
  actingAccessToken: (organizationId: string, roles: readonly string[]) => string;
}>(join(web, 'test/session-token'));
const session = {
  subject: 'USR_1',
  username: 'manager',
  organizationId: 'ORG_1',
  accessToken: actingAccessToken('ORG_1', ['FLEET_MANAGER']),
  csrfToken: String(randomUUID()),
};
type PortalAction<Args extends unknown[]> = (
  actor: typeof session,
  id: string,
  ...args: Args
) => Promise<unknown>;
const portal = jest.requireActual<{
  fetchInsuranceQuotes: PortalAction<[]>;
  reviewInsuranceQuote: PortalAction<[null, string]>;
  confirmInsuranceSimulation: PortalAction<[null, string, 'NEW_SALE_STATUS'?]>;
  recoverInsuranceNewSale: PortalAction<[string]>;
}>(join(web, 'server/asset-records'));

const assetId = 'AST_01J00000000000000000000000';
const assetPath = `/v1/assets/${assetId}`;
const now = new Date('2028-02-28T23:59:30Z');
const tomorrow = new Date('2028-02-29T00:00:01Z');
const window = fixtureSaleWindow(now);
const policyScope = { organizationId: session.organizationId, assetId, deletedAt: null };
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
const profile = assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(
  '{"provinceId":"sample","modules":["insurance"]}',
);

function adapter(adapterId: string) {
  const provider = new FixtureNewSaleProvider();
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
  let corruptProof: false | 'receiptProof' | 'saleAdapterProof';
  let replaceOnPost: Adapter | undefined;
  let policies: (typeof overlappingPolicy)[];
  const bindings: string[] = [];
  const posts: { key: string | null; body: unknown; status: number }[] = [];

  async function start(selected: Adapter): Promise<void> {
    const repository = {
      client: {
        asset: {
          findFirst: ({
            where,
            select,
          }: {
            where: { id: string; organizationId: string; deletedAt: null };
            select: { policies?: false | { where: typeof policyScope } };
          }) =>
            where.id === assetId &&
            where.organizationId === session.organizationId &&
            where.deletedAt === null
              ? {
                  organizationId: where.organizationId,
                  status: 'ACTIVE',
                  ownershipGeneration: 0,
                  transfers: [],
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
      undefined,
      undefined,
      { sampleA, sampleB: selected },
    );
    const moduleRef = await Test.createTestingModule({
      controllers: [AssetController],
      providers: [
        { provide: AssetRepository, useValue: repository },
        { provide: AssetService, useValue: {} },
        { provide: InsuranceService, useValue: insurance },
        { provide: ClaimService, useValue: {} },
        { provide: IdempotencyStore, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.use(recordTestContext);
    app.useGlobalGuards(new RolesGuard(new Reflector()));
    const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
    app.useGlobalFilters(new AllExceptionsFilter(logger as never));
    await app.init();
  }

  async function replace(selected: Adapter): Promise<void> {
    await app.close();
    await start(selected);
  }

  beforeEach(async () => {
    jest.useFakeTimers({
      now,
      doNotFake: [
        'nextTick',
        'setImmediate',
        'clearImmediate',
        'setTimeout',
        'clearTimeout',
        'performance',
        'hrtime',
        'queueMicrotask',
      ],
    });
    bindings.length = posts.length = 0;
    policies = [];
    corruptProof = false;
    replaceOnPost = undefined;
    attempts = attemptDelegate();
    jest.spyOn(attempts, 'createMany');
    sampleA = adapter('offline-a');
    sampleA.quote.mockRejectedValue(new Error('private outage'));
    sampleB = adapter('selected-b');
    await start(sampleB);

    // Only the two authenticated routes below can reach the in-process HTTP fixture.
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname + url.search;
      const headers = new Headers(init?.headers);
      const method = init?.method ?? 'GET';
      const post = method === 'POST';
      if (
        url.origin !== env.API_GATEWAY_URL ||
        headers.get('authorization') !== `Bearer ${session.accessToken}` ||
        !init ||
        !('cache' in init) ||
        init.cache !== 'no-store' ||
        (post
          ? path !== `${assetPath}/insurance-simulations`
          : method !== 'GET' || path !== `${assetPath}/insurance-quotes?includeOverlap=true`)
      )
        throw new Error('Unexpected portal request');
      if (post && replaceOnPost) await replace(replaceOnPost);
      const http = request(app.getHttpServer());
      const req = post ? http.post(path) : http.get(path);
      req
        .set(Object.fromEntries(headers.entries()))
        .set('test-org', session.organizationId)
        .set('test-user', session.subject);
      if (typeof init?.body === 'string') req.send(init.body);
      const response = await req;
      if (post) {
        posts.push({
          key: headers.get('idempotency-key'),
          body: JSON.parse(String(init?.body)),
          status: response.status,
        });
      } else {
        const { saleBindings } = insuranceQuoteResponseSchema.parse(response.body);
        if (!saleBindings) throw new Error('Missing adapter bindings');
        bindings.push(saleBindings.sampleB);
      }
      const text =
        post && corruptProof
          ? JSON.stringify({ ...response.body, [corruptProof]: 'x'.repeat(43) })
          : response.text;
      return new Response(text, {
        status: response.status,
        headers: { 'Content-Type': 'application/json' },
      });
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    await app?.close();
  });

  async function quote(selected = offer, disclosure: { coverageOverlap?: true } = {}) {
    const result = await portal.fetchInsuranceQuotes(session, assetId);
    expect(result).toEqual({
      kind: 'OK',
      data: {
        source: 'FIXTURE',
        window,
        offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: selected },
        ...disclosure,
      },
      review: {
        assetId,
        renewalPolicyId: null,
        csrfToken: session.csrfToken,
        recoveryKey: expect.any(String),
        tokens: { sampleB: expect.any(String) },
      },
    });
    expectNotDisclosed(result, [
      ...bindings,
      ...policies.map((policy) => policy.id),
      sampleA.adapterId,
      sampleB.adapterId,
      'private outage',
    ]);
    return z
      .object({
        review: z.object({ recoveryKey: z.string(), tokens: z.object({ sampleB: z.string() }) }),
      })
      .parse(result).review;
  }

  async function reviewToken(token: string, selected: typeof offer) {
    const result = await portal.reviewInsuranceQuote(session, assetId, null, token);
    expect(result).toEqual({
      kind: 'REVIEWED',
      ...terms,
      offer: selected,
      confirmation: expect.any(String),
      recoveryReference: expect.any(String),
    });
    expectNotDisclosed(result, [...bindings, sampleB.adapterId, session.accessToken]);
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

  function submission(selected = offer) {
    return {
      selection: { kind: 'REVIEWED', ...terms, offer: selected, adapterBinding: bindings[0] },
      receipt: 'BOUND_V1',
    };
  }

  function noDispatch(...other: Adapter[]): void {
    for (const provider of [sampleA, sampleB, ...other])
      expect(provider.simulate).not.toHaveBeenCalled();
    expect(attempts.createMany).not.toHaveBeenCalled();
  }

  async function expectIdempotentSimulation(confirmation: string): Promise<void> {
    noDispatch();
    await expect(confirm(confirmation)).resolves.toEqual(simulated);
    await expect(confirm(confirmation)).resolves.toEqual(simulated);
    expect(posts).toHaveLength(2);
    expect(posts[0]).toEqual({ key: expect.any(String), body: submission(), status: 200 });
    expect(z.uuid().safeParse(posts[0]?.key).success).toBe(true);
    expect(posts[1]).toEqual(posts[0]);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
  }

  it('reviews only the available offer and binds the simulated receipt to a single dispatch', async () => {
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const { confirmation } = await review();
    expect(sampleA.quote).toHaveBeenCalled();
    expect(bindings).toHaveLength(2);
    await expectIdempotentSimulation(confirmation);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'NEW_SALE_SIMULATION',
        status: 'SIMULATED',
        assetId,
        organizationId: session.organizationId,
        userId: session.subject,
        correlationId: 'corr-sample',
      }),
    );
    expectNotDisclosed(audit.mock.calls, [
      ...bindings,
      offer.premiumMinor,
      offer.deductibleMinor,
      session.accessToken,
      confirmation,
    ]);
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
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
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
    await expectIdempotentSimulation(reviewed.confirmation);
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
    const { tokens, confirmation, recoveryReference } = await review();
    const reads = bindings.length;
    jest.setSystemTime(now.getTime() + (env.WEB_SESSION_MAX_AGE_SECONDS + 1) * 1000);
    await expect(
      portal.reviewInsuranceQuote(session, assetId, null, tokens.sampleB),
    ).resolves.toBeUndefined();
    await expect(confirm(confirmation)).resolves.toBeUndefined();
    await expect(status(recoveryReference)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(reads);
    noDispatch();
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

  // Only the encrypted reference carries nonstandard amounts. Key-only recovery
  // must reconstruct the exact fixture terms from the recorded attempt.
  it.each([
    { price: 'fixture', selected: offer, recovery: simulated },
    {
      price: 'custom',
      selected: highPremium,
      recovery: { kind: 'UNVERIFIED' },
    },
  ])(
    'withholds a bad proof and checks the original $price price after rollover without redispatch',
    async ({ selected, recovery }) => {
      sampleB.quote.mockImplementation(async (window) => ({ window, offer: selected }));
      const { confirmation, recoveryReference, recoveryKey } = await review(selected);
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
        body: { operation: 'NEW_SALE_RECOVERY', receipt: 'BOUND_V1' },
        status: 200,
      });
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(sampleB.simulate).toHaveBeenCalledTimes(1);
      expect(sampleA.simulate).not.toHaveBeenCalled();
    },
  );

  it('binds forms and recovery to the authorized session and never dispatches a status reference', async () => {
    const { tokens, confirmation, recoveryReference, recoveryKey } = await review();
    const reads = bindings.length;
    for (const actor of [
      {
        ...session,
        organizationId: 'ORG_2',
        accessToken: actingAccessToken('ORG_2', ['FLEET_MANAGER']),
      },
      { ...session, subject: 'USR_2' },
      { ...session, csrfToken: randomUUID() },
      { ...session, accessToken: actingAccessToken(session.organizationId, ['DRIVER']) },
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
    }
    await expect(confirm(recoveryReference)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(reads);
    noDispatch();
  });
});
