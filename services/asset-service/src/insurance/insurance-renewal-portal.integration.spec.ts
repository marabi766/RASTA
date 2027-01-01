import { randomUUID } from 'node:crypto';
import { Logger, type INestApplication } from '@nestjs/common';
import request from 'supertest';
import { z } from 'zod';
import type { InsuranceWindow } from '@rasta/contracts/dist/common/insurance-quotes';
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
import { AssetService } from '../asset/asset.service';
import type { LocalQuoteAdapter } from './insurance-quote-comparison';
import { fixtureOffers, fixtureSaleWindow, insuranceQuoteResponseSchema } from './insurance-quotes';
import { createInsuranceService } from './insurance.service';
import { FixtureNewSaleProvider } from './new-sale-issuance';

const session = portalSession('ORG_1');
const assetId = 'AST-SEED-0001';
const now = new Date('2028-02-28T23:59:30Z');
const window = fixtureSaleWindow(now);
const scope = { organizationId: session.organizationId, assetId, deletedAt: null };
const selected = {
  ...scope,
  id: 'INS-SEED-0001',
  ownershipGeneration: 0,
  policyNumber: 'SEED-POL-0001',
  insurerName: 'بیمه نمونه',
  coverage: window.coverage,
  validFrom: new Date('2027-03-01T00:00:00Z'),
  validTo: new Date(window.validFrom),
  status: 'ACTIVE',
  premiumMinor: 12000000n,
  insuredValueMinor: null,
  documentId: null,
};
const sibling = { ...selected, id: 'INS-SEED-0009', policyNumber: 'SEED-POL-0009' };
const offer = fixtureOffers.sampleB;
const terms = { sample: 'sampleB', window, offer };
const simulated = { kind: 'SIMULATED', ...terms, policyLookup: expect.any(String) };
const signedReceiptSchema = z.strictObject({
  status: z.literal('SIMULATED'),
  reference: z.string(),
  receiptProof: z.string(),
});
const simulationAudit = {
  action: 'insurance.renewal.simulation',
  operation: 'RENEWAL_SIMULATION',
  assetId,
  organizationId: session.organizationId,
  userId: session.subject,
  correlationId: 'corr-sample',
};

function adapter(adapterId: string, price: typeof offer) {
  const provider = new FixtureNewSaleProvider();
  return {
    adapterId,
    quote: jest.fn(async (window: InsuranceWindow) => ({ window, offer: price })),
    simulate: jest.fn(provider.simulate.bind(provider)),
    lookup: jest.fn(provider.lookup.bind(provider)),
  };
}
type Adapter = ReturnType<typeof adapter>;

function submission(ownershipBinding: string, renewalPolicyId = selected.id) {
  return {
    operation: 'RENEWAL_SIMULATION',
    renewalPolicyId,
    ownershipBinding,
    selection: { kind: 'REVIEWED', ...terms },
    receipt: 'BOUND_V1',
  };
}

describe('insurance renewal through the portal and asset HTTP API', () => {
  let app: INestApplication;
  let repository: AssetRepository;
  let insurance: ReturnType<typeof createInsuranceService>;
  let attempts: ReturnType<typeof attemptDelegate>;
  let sampleA: Adapter;
  let sampleB: Adapter;
  let policies: (typeof selected)[];
  let transferOnPost: boolean;
  const transfers: { id: string }[] = [];
  const bindings: string[] = [];
  const posts: { key: string | null; body: unknown; status: number }[] = [];
  const replies: unknown[] = [];

  function transferAwayAndBack(): void {
    // The policy stays with the asset. Only the ownership history changes.
    transfers.push({ id: 'private-outbound' }, { id: 'private-return' });
  }

  async function startApp(selectedAdapter: LocalQuoteAdapter = sampleB): Promise<void> {
    insurance = createInsuranceService(
      repository,
      new AssetService(repository),
      { EXPIRY_WARNING_DAYS: 30, RASTA_PROVINCE_PROFILE: profile },
      undefined,
      undefined,
      undefined,
      { sampleA, sampleB: selectedAdapter },
    );
    app = await createInsurancePortalApp(repository, insurance);
  }

  beforeEach(async () => {
    freezePortalTime(now);
    transfers.length = bindings.length = posts.length = replies.length = 0;
    transferOnPost = false;
    // Both rows are eligible. A first-match lookup by terms would choose the wrong one.
    policies = [sibling, selected];
    sampleA = adapter('offline-a', fixtureOffers.sampleA);
    sampleB = adapter('offline-b', offer);
    attempts = attemptDelegate();
    jest.spyOn(attempts, 'createMany');
    const asset = () => ({
      id: assetId,
      organizationId: session.organizationId,
      ownershipGeneration: transfers.length,
      status: 'ACTIVE',
      deletedAt: null,
    });
    repository = {
      findById: (id: string) => (id === assetId ? asset() : null),
      client: {
        insurancePolicy: {
          findMany: ({ where }: { where: typeof scope }) => {
            expect(where).toEqual(scope);
            return [...policies];
          },
        },
        asset: {
          findFirst: (query: unknown) => {
            expect(query).toMatchObject({
              where: { id: assetId, organizationId: session.organizationId, deletedAt: null },
              select: {
                ownershipGeneration: true,
                policies: {
                  where: scope,
                  select: { insurerName: true, policyNumber: true },
                },
                transfers: {
                  where: { organizationId: session.organizationId, assetId },
                  select: { id: true },
                  orderBy: { id: 'asc' },
                },
              },
            });
            return { ...asset(), transfers: [...transfers], policies: [...policies] };
          },
        },
        idempotencyKey: attempts,
      },
    } as unknown as AssetRepository;
    await startApp();
    connectInsurancePortal(session, assetId, () => app, {
      renewalPolicyIds: [selected.id, sibling.id],
      beforePost: async () => {
        if (transferOnPost) transferAwayAndBack();
      },
      onPolicies: (response) => expect(response.headers['cache-control']).toBe('private, no-store'),
      onQuote: (response) => {
        const { ownershipBinding } = insuranceQuoteResponseSchema.parse(response.body);
        bindings.push(z.string().parse(ownershipBinding));
      },
      onSimulation: (response, key, body) => {
        posts.push({ key, body, status: response.status });
        replies.push(response.body);
        return response.text;
      },
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    await app?.close();
  });

  async function review(id = selected.id, expected = offer) {
    const { data } = z
      .object({
        kind: z.literal('OK'),
        data: z.array(z.looseObject({ id: z.string(), renewalEligible: z.literal(true) })),
      })
      .parse(await portal.fetchInsurancePolicies(session, assetId));
    const renewal = data.find((policy) => policy.id === id);
    expect(renewal).toBeDefined();
    const quote = await portal.fetchInsuranceQuotes(session, assetId, renewal);
    expect(quote).toMatchObject({
      kind: 'OK',
      data: {
        source: 'FIXTURE',
        window,
        offers: { sampleA: fixtureOffers.sampleA, sampleB: expected },
      },
      review: { assetId, renewalPolicyId: id, csrfToken: session.csrfToken },
    });
    const { review: form } = z
      .object({
        review: z.object({ tokens: z.object({ sampleB: z.string() }), recoveryKey: z.string() }),
      })
      .parse(quote);
    const token = form.tokens.sampleB;
    const reviewed = await portal.reviewInsuranceQuote(session, assetId, id, token);
    expect(reviewed).toEqual({
      kind: 'REVIEWED',
      ...terms,
      offer: expected,
      confirmation: expect.any(String),
      recoveryReference: expect.any(String),
    });
    const references = z
      .object({ confirmation: z.string(), recoveryReference: z.string() })
      .parse(reviewed);
    const binding = z.string().parse(bindings.at(-1));
    expectNotDisclosed(
      [quote, reviewed],
      [
        binding,
        sampleA.adapterId,
        sampleB.adapterId,
        session.accessToken,
        ...transfers.map(({ id }) => id),
      ],
    );
    return { ...references, token, binding, recoveryKey: form.recoveryKey };
  }

  function confirm(token: string, id = selected.id): Promise<unknown> {
    return portal.confirmInsuranceSimulation(session, assetId, id, token);
  }

  function status(reference: string, id = selected.id): Promise<unknown> {
    return portal.confirmInsuranceSimulation(session, assetId, id, reference, 'RENEWAL_STATUS');
  }

  function submit(binding: string, id: string, key: string, actor = session): request.Test {
    return request(app.getHttpServer())
      .post(`/v1/assets/${assetId}/insurance-simulations`)
      .set('authorization', `Bearer ${actor.accessToken}`)
      .set('test-org', actor.organizationId)
      .set('test-user', actor.subject)
      .set('test-role', actor.role)
      .set('idempotency-key', key)
      .send(submission(binding, id));
  }

  function expectDispatches(count: 0 | 1, lookups = 0): void {
    expect(attempts.createMany).toHaveBeenCalledTimes(count);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expect(sampleB.simulate).toHaveBeenCalledTimes(count);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(sampleB.lookup).toHaveBeenCalledTimes(lookups);
  }

  async function expectScopedSuccessor(recovered: unknown, premiumMinor: string): Promise<void> {
    const successor = {
      ...selected,
      id: 'INS-SEED-0007',
      policyNumber: 'SEED-POL-0007',
      validFrom: new Date(window.validFrom),
      validTo: new Date(window.validTo),
      premiumMinor: BigInt(premiumMinor),
    };
    policies.unshift(successor);
    const { policyLookup } = z.object({ policyLookup: z.string() }).parse(recovered);
    await expect(
      portal.fetchReceiptPolicies(session, assetId, sibling.id, policyLookup),
    ).resolves.toBeUndefined();
    await expect(
      portal.fetchReceiptPolicies(session, assetId, selected.id, policyLookup),
    ).resolves.toMatchObject({
      kind: 'POLICIES',
      policies: [
        {
          policyNumber: successor.policyNumber,
          period: { kind: 'EXACT' },
          verificationRefresh: { policyId: successor.id },
          issuance: 'UNAVAILABLE',
        },
      ],
    });
  }

  async function expectIdempotentRenewal(confirmation: string, binding: string): Promise<string> {
    expectDispatches(0);
    const first = await confirm(confirmation);
    expect(first).toEqual(simulated);
    expectDispatches(1);
    await expect(confirm(confirmation)).resolves.toEqual(first);
    const key = z.uuid().parse(posts[0]?.key);
    const post = { key, body: submission(binding), status: 200 };
    expect(posts).toEqual([post, post]);
    const receipt = signedReceiptSchema.parse(replies[0]);
    expect(replies).toEqual([receipt, receipt]);
    expectDispatches(1);
    expect(sampleB.simulate).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/));
    return key;
  }

  it('replays the reviewed policy and exact rial terms with one claim and one selected dispatch', async () => {
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const { confirmation, binding, recoveryReference } = await review();
    const key = await expectIdempotentRenewal(confirmation, binding);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ ...simulationAudit, status: 'SIMULATED' }),
    );
    expectNotDisclosed(audit.mock.calls, [
      key,
      binding,
      confirmation,
      recoveryReference,
      session.accessToken,
      session.csrfToken,
      sampleA.adapterId,
      sampleB.adapterId,
      selected.policyNumber,
      sibling.policyNumber,
      offer.premiumMinor,
      offer.deductibleMinor,
    ]);
  });

  it.each([{ insurerName: ' ' }, { policyNumber: '\t' }])(
    'rejects the saved review before claim access when its source loses identity %j',
    async (missing) => {
      const { confirmation, binding, recoveryReference } = await review();
      const reads = jest.spyOn(attempts, 'findFirst');
      policies = [sibling, { ...selected, ...missing }];
      sampleA.quote.mockClear();
      sampleB.quote.mockClear();

      await expect(confirm(confirmation)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      await expect(status(recoveryReference)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      expect(posts).toHaveLength(0);
      await submit(binding, selected.id, randomUUID()).expect(404);
      expect(reads).not.toHaveBeenCalled();
      expect(sampleA.quote).not.toHaveBeenCalled();
      expect(sampleB.quote).not.toHaveBeenCalled();
      expectDispatches(0);
    },
  );

  it.each([
    { validFrom: new Date('2027-03-01T00:00:00.001Z') },
    { insurerName: 'بیمه اصلاحی' },
    { policyNumber: 'SEED-POL-CORRECTED' },
  ])(
    'requires a fresh renewal when only one source policy field changes %#',
    async (correction) => {
      const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const record = jest.spyOn(insurance, 'recordPolicy');
      const old = await review();
      const reads = jest.spyOn(attempts, 'findFirst');
      const amended = { ...selected, ...correction };
      const identifiers = [
        selected.insurerName,
        selected.policyNumber,
        amended.insurerName,
        amended.policyNumber,
      ];
      policies = [sibling, amended];

      // Exercise the API directly so the portal's own source check cannot mask a stale review.
      const rejected = await submit(old.binding, selected.id, randomUUID()).expect(404);
      expectNotDisclosed(rejected.body, [
        old.binding,
        ...identifiers,
        offer.premiumMinor,
        amended.validFrom.toISOString(),
      ]);
      expect(reads).not.toHaveBeenCalled();
      expectDispatches(0);

      const fresh = await review();
      expect(fresh.binding).not.toBe(old.binding);
      const key = await expectIdempotentRenewal(fresh.confirmation, fresh.binding);
      jest.setSystemTime(new Date(window.validFrom));
      await expect(status(fresh.recoveryReference)).resolves.toEqual(simulated);
      expect(posts[2]).toEqual({
        key,
        body: { ...submission(fresh.binding), operation: 'RENEWAL_STATUS' },
        status: 200,
      });
      expect(replies[2]).toEqual(replies[0]);
      await expect(portal.recoverInsuranceRenewal(session, assetId, selected.id)).resolves.toEqual(
        simulated,
      );

      // Restoring the original source must not attach the amended policy's receipt to it.
      policies = [sibling, selected];
      await expect(status(fresh.recoveryReference)).resolves.toEqual({
        kind: 'STATUS_TERMS_CHANGED',
        confirmation: fresh.recoveryReference,
      });
      reads.mockClear();
      const denied = await submit(fresh.binding, selected.id, key)
        .send({ operation: 'RENEWAL_STATUS' })
        .expect(404);
      const { reference, receiptProof } = signedReceiptSchema.parse(replies[0]);
      expectNotDisclosed(denied.body, [
        key,
        reference,
        receiptProof,
        fresh.binding,
        ...identifiers,
      ]);
      expect(reads).not.toHaveBeenCalled();
      await expect(portal.recoverInsuranceRenewal(session, assetId, selected.id)).resolves.toEqual({
        kind: 'UNVERIFIED',
      });
      expectDispatches(1);
      expect(record).not.toHaveBeenCalled();
      expectNotDisclosed(
        [audit.mock.calls, posts, replies, sampleB.simulate.mock.calls],
        identifiers,
      );
    },
  );

  it('requires a fresh signed renewal after a transfer away and back with identical terms', async () => {
    const old = await review();
    transferAwayAndBack();
    await expect(confirm(old.confirmation)).resolves.toEqual({ kind: 'CHANGED' });
    await expect(
      portal.reviewInsuranceQuote(session, assetId, selected.id, old.token),
    ).resolves.toEqual({ kind: 'CHANGED' });
    expect(posts).toHaveLength(0);
    expectDispatches(0);

    const fresh = await review();
    expect(fresh.binding).not.toBe(old.binding);
    await expectIdempotentRenewal(fresh.confirmation, fresh.binding);
  });

  it('rejects the renewal before claim access if the asset returns between quote and POST', async () => {
    const old = await review();
    const reads = jest.spyOn(attempts, 'findFirst');
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    transferOnPost = true;
    await expect(confirm(old.confirmation)).resolves.toBeUndefined();
    const key = z.uuid().parse(posts[0]?.key);
    expect(posts).toEqual([{ key, body: submission(old.binding), status: 404 }]);
    expect(reads).not.toHaveBeenCalled();
    expectDispatches(0);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ ...simulationAudit, status: 'FAILED' }),
    );
    expectNotDisclosed(
      [replies, audit.mock.calls],
      [
        key,
        old.binding,
        old.confirmation,
        session.accessToken,
        session.csrfToken,
        selected.policyNumber,
        offer.premiumMinor,
        offer.deductibleMinor,
        ...transfers.map(({ id }) => id),
      ],
    );
  });

  it('keeps the earlier renewal receipt private after the asset returns', async () => {
    const old = await review();
    await expect(confirm(old.confirmation)).resolves.toEqual(simulated);
    const key = z.uuid().parse(posts[0]?.key);
    const { reference, receiptProof } = signedReceiptSchema.parse(replies[0]);
    transferAwayAndBack();
    // Even an exact replay of the completed request must recheck ownership.
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const replay = await submit(old.binding, selected.id, key).expect(404);
    await expect(status(old.recoveryReference)).resolves.toBeUndefined();
    expect(posts.at(-1)).toMatchObject({
      body: { ...submission(old.binding), operation: 'RENEWAL_STATUS' },
      status: 404,
    });
    await expect(portal.recoverInsuranceRenewal(session, assetId, selected.id)).resolves.toEqual({
      kind: 'UNVERIFIED',
    });
    expectNotDisclosed(
      [audit.mock.calls, replay.body, ...replies.slice(1)],
      [
        key,
        reference,
        receiptProof,
        old.binding,
        old.recoveryReference,
        selected.policyNumber,
        offer.premiumMinor,
        offer.deductibleMinor,
      ],
    );
    expectDispatches(1);
  });

  it('recovers a lost renewal completion only by signed status after an unavailable lookup', async () => {
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const { confirmation, binding, recoveryReference } = await review();
    const writeFailure = new Error('receipt write interrupted');
    const lookupFailure = new Error('fixture lookup unavailable');
    const writes = jest.spyOn(attempts, 'updateMany').mockRejectedValueOnce(writeFailure);
    sampleB.lookup.mockRejectedValueOnce(lookupFailure);

    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'RETRY', confirmation });
    const [failure] = replies;
    expectDispatches(1);
    const [dispatch] = sampleB.simulate.mock.results;
    if (dispatch?.type !== 'return') throw new Error('Missing fixture acknowledgement');
    const { binding: requestHash, reference } = await dispatch.value;
    const receipt = { status: 'SIMULATED', reference: `SIM-${reference}` };
    expect(writes).toHaveBeenCalledTimes(1);
    const [completion] = writes.mock.calls[0]!;
    expect(completion).toMatchObject({
      where: { organizationId: session.organizationId, requestHash, state: 'IN_PROGRESS' },
      data: { state: 'COMPLETED', responseBody: receipt },
    });

    await expect(status(confirmation)).resolves.toEqual({ kind: 'UNVERIFIED', confirmation });
    expectDispatches(1, 1);
    expect(sampleB.lookup).toHaveBeenCalledWith(requestHash);
    expect(writes).toHaveBeenCalledTimes(1);
    await expect(status(confirmation, sibling.id)).resolves.toBeUndefined();

    const recovered = await status(confirmation);
    expect(recovered).toEqual(simulated);
    expect(sampleB.lookup).toHaveBeenNthCalledWith(2, requestHash);
    expect(writes.mock.calls).toEqual([[completion], [completion]]);
    const { receiptProof } = z.object({ receiptProof: z.string() }).parse(replies.at(-1));
    await expect(status(recoveryReference)).resolves.toEqual(recovered);
    const key = z.uuid().parse(posts[0]?.key);
    const body = submission(binding);
    const lookup = { key, body: { ...body, operation: 'RENEWAL_STATUS' }, status: 200 };
    expect(posts).toEqual([{ key, body, status: 500 }, lookup, lookup, lookup]);
    await expect(portal.recoverInsuranceRenewal(session, assetId, sibling.id)).resolves.toEqual({
      kind: 'UNVERIFIED',
    });
    const unresolved = { status: 'UNVERIFIED' };
    const signedReceipt = { ...receipt, receiptProof };
    expect(replies).toEqual([failure, unresolved, signedReceipt, signedReceipt, unresolved]);
    expectDispatches(1, 2);
    expect(writes).toHaveBeenCalledTimes(2);

    for (const [operation, outcome] of [
      ['RENEWAL_SIMULATION', 'FAILED'],
      ['RENEWAL_STATUS', 'UNVERIFIED'],
      ['RENEWAL_STATUS', 'SIMULATED'],
    ]) {
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'insurance.renewal.simulation',
          operation,
          status: outcome,
        }),
      );
    }
    expectNotDisclosed(
      [audit.mock.calls, failure],
      [
        writeFailure.message,
        lookupFailure.message,
        key,
        confirmation,
        recoveryReference,
        binding,
        requestHash,
        reference,
        receiptProof,
        session.accessToken,
        session.csrfToken,
        selected.policyNumber,
        sibling.policyNumber,
        offer.premiumMinor,
        offer.deductibleMinor,
      ],
    );
  });

  it.each(['different', 'same'])(
    'withholds the receipt on adapter replacement during signed lookup (%s ID) and recovers once',
    async (id) => {
      const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const { confirmation, binding, recoveryReference } = await review();
      const fixture = new FixtureNewSaleProvider(undefined, 'LOSE_REPLY_AFTER_ACCEPTANCE');
      sampleB.simulate.mockImplementationOnce(fixture.simulate.bind(fixture));
      sampleB.lookup.mockImplementation(fixture.lookup.bind(fixture));
      await expect(confirm(confirmation)).resolves.toEqual({ kind: 'UNVERIFIED', confirmation });
      const [requestHash] = sampleB.simulate.mock.calls[0]!;
      const writes = jest.spyOn(attempts, 'updateMany');
      const original = insurance.renewalAdapters!;
      const replacement = adapter(id === 'same' ? sampleB.adapterId : 'replacement-b', offer);
      const adapters = jest.replaceProperty(insurance, 'renewalAdapters', original);
      sampleB.lookup.mockImplementationOnce(async (hash) => {
        const reply = await fixture.lookup(hash);
        adapters.replaceValue({ ...original, sampleB: replacement });
        return reply;
      });

      await expect(status(recoveryReference)).resolves.toBeUndefined();
      expectDispatches(1, 1);
      expect(writes).not.toHaveBeenCalled();
      expect(posts.at(-1)?.status).toBe(404);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          ...simulationAudit,
          operation: 'RENEWAL_STATUS',
          status: 'FAILED',
        }),
      );
      expect(audit).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'SIMULATED' }));
      const denied = replies.at(-1);
      const { reference } = z
        .object({ reference: z.string() })
        .parse(await sampleB.lookup.mock.results[0]!.value);

      adapters.restore();
      const recovered = await status(recoveryReference);
      expect(recovered).toEqual(simulated);
      const receipt = signedReceiptSchema.parse(replies.at(-1));
      expect(receipt.reference).toBe(`SIM-${reference}`);
      await expect(status(recoveryReference)).resolves.toEqual(recovered);
      expect(replies.at(-1)).toEqual(receipt);
      expectDispatches(1, 2);
      expect(sampleB.lookup.mock.calls).toEqual([[requestHash], [requestHash]]);
      expect(writes).toHaveBeenCalledTimes(1);
      expect(writes.mock.calls[0]?.[0]).toMatchObject({
        where: { organizationId: session.organizationId, requestHash, state: 'COMPLETED' },
        data: {
          state: 'COMPLETED',
          responseBody: { status: receipt.status, reference: receipt.reference },
        },
      });
      expect(replacement.simulate).not.toHaveBeenCalled();
      expect(replacement.lookup).not.toHaveBeenCalled();
      expect(replacement.quote).not.toHaveBeenCalled();
      const { policyLookup } = z.object({ policyLookup: z.string() }).parse(recovered);
      await expect(
        portal.fetchReceiptPolicies(session, assetId, sibling.id, policyLookup),
      ).resolves.toBeUndefined();
      await expect(
        portal.fetchReceiptPolicies(session, assetId, selected.id, policyLookup),
      ).resolves.toMatchObject({ kind: 'POLICIES', policies: [] });
      expectNotDisclosed(
        [denied, audit.mock.calls],
        [
          z.uuid().parse(posts[0]?.key),
          confirmation,
          binding,
          requestHash,
          reference,
          receipt.receiptProof,
          recoveryReference,
          sampleB.adapterId,
          replacement.adapterId,
          session.accessToken,
          session.csrfToken,
          selected.policyNumber,
          sibling.policyNumber,
          offer.premiumMinor,
          offer.deductibleMinor,
        ],
      );
    },
  );

  it('withholds a saved receipt when the selected adapter is replaced during replay', async () => {
    const { confirmation, recoveryReference } = await review();
    await expect(confirm(confirmation)).resolves.toEqual(simulated);
    const original = insurance.renewalAdapters!;
    const adapters = jest.replaceProperty(insurance, 'renewalAdapters', original);
    const read = attempts.findFirst.bind(attempts);
    jest.spyOn(attempts, 'findFirst').mockImplementationOnce((query) => {
      adapters.replaceValue({ ...original, sampleB: adapter(sampleB.adapterId, offer) });
      return read(query);
    });

    await expect(status(recoveryReference)).resolves.toBeUndefined();
    expect(posts.at(-1)?.status).toBe(404);
    adapters.restore();
    await expect(status(recoveryReference)).resolves.toEqual(simulated);
    expect(replies.at(-1)).toEqual(replies[0]);
    expectDispatches(1);
  });

  it('rejects a sibling with identical terms before even reading or submitting the substituted policy', async () => {
    const original = await review();
    const other = await review(sibling.id);
    expect(other.binding).not.toBe(original.binding);
    expect(other.recoveryKey).not.toBe(original.recoveryKey);
    const calls = jest.mocked(globalThis.fetch).mock.calls.length;
    await expect(
      portal.reviewInsuranceQuote(session, assetId, sibling.id, original.token),
    ).resolves.toBeUndefined();
    await expect(confirm(original.confirmation, sibling.id)).resolves.toBeUndefined();
    await expect(confirm(other.confirmation)).resolves.toBeUndefined();
    await expect(status(original.recoveryReference, sibling.id)).resolves.toBeUndefined();
    expect(globalThis.fetch).toHaveBeenCalledTimes(calls);
    expect(posts).toHaveLength(0);
    expectDispatches(0);
  });

  it('also rejects the sibling at the asset API with the original binding and a fresh key', async () => {
    const { binding } = await review();
    const response = await submit(binding, sibling.id, randomUUID()).expect(404);
    expectNotDisclosed(response.body, [binding, selected.policyNumber, sibling.policyNumber]);
    expectDispatches(0);
  });

  it('refuses to reuse the original receipt key with a valid review of the sibling', async () => {
    const original = await review();
    const other = await review(sibling.id);
    await expect(confirm(original.confirmation)).resolves.toEqual(simulated);
    const key = z.uuid().parse(posts[0]?.key);
    const response = await submit(other.binding, sibling.id, key).expect(409);
    expect(response.body).toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expectNotDisclosed(response.body, [key, original.binding, other.binding, offer.premiumMinor]);
    await expect(status(original.recoveryReference)).resolves.toEqual(simulated);
    expectDispatches(1);
  });

  it('denies a driver at the asset API even with a valid policy binding', async () => {
    const { binding } = await review();
    const driver = portalSession(session.organizationId, 'DRIVER');
    const response = await submit(binding, selected.id, randomUUID(), driver).expect(403);
    expectNotDisclosed(response.body, [binding, selected.policyNumber, offer.premiumMinor]);
    expectDispatches(0);
  });

  it('recovers only the original receipt after expiry and links it to matching policy history', async () => {
    const { confirmation, recoveryReference } = await review();
    await expect(confirm(confirmation)).resolves.toEqual(simulated);
    jest.setSystemTime(new Date(window.validFrom));
    await expect(portal.fetchInsurancePolicies(session, assetId)).resolves.toMatchObject({
      kind: 'OK',
      data: expect.arrayContaining([
        expect.objectContaining({ id: selected.id, renewalUnavailableReason: 'EXPIRED' }),
      ]),
    });
    await expect(confirm(confirmation)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    expect(posts).toHaveLength(1);
    await expect(status(recoveryReference)).resolves.toEqual(simulated);
    expect(posts[1]).toMatchObject({
      key: posts[0]?.key,
      body: { operation: 'RENEWAL_STATUS', renewalPolicyId: selected.id },
    });
    await expect(portal.recoverInsuranceRenewal(session, assetId, sibling.id)).resolves.toEqual({
      kind: 'UNVERIFIED',
    });
    const recovered = await portal.recoverInsuranceRenewal(session, assetId, selected.id);
    expect(recovered).toEqual(simulated);
    const { policyLookup } = z.object({ policyLookup: z.string() }).parse(recovered);
    const successor = {
      ...selected,
      id: 'INS-SEED-0007',
      policyNumber: 'SEED-POL-0007',
      validFrom: new Date(window.validFrom),
      validTo: new Date(window.validTo),
    };
    policies.unshift(successor);
    await expect(
      portal.fetchReceiptPolicies(session, assetId, sibling.id, policyLookup),
    ).resolves.toBeUndefined();
    await expect(
      portal.fetchReceiptPolicies(session, assetId, selected.id, policyLookup),
    ).resolves.toMatchObject({
      kind: 'POLICIES',
      policies: [
        {
          policyNumber: successor.policyNumber,
          period: { kind: 'EXACT' },
          verificationRefresh: { policyId: successor.id },
          issuance: 'UNAVAILABLE',
        },
      ],
    });
    expectDispatches(1);
  });

  it('rebuilds the whole ordered receipt list around an interrupted save after restart', async () => {
    const original = { ...offer, premiumMinor: '9007199254740993' };
    sampleB.quote.mockResolvedValue({ window, offer: original });
    const writes = jest.spyOn(attempts, 'updateMany');
    const references: string[] = [];
    for (const index of [0, 1, 2]) {
      jest.setSystemTime(now.getTime() + index);
      const { confirmation } = await review(selected.id, original);
      if (index === 1) {
        writes.mockRejectedValueOnce(new Error('interrupted'));
        await expect(confirm(confirmation)).resolves.toEqual({ kind: 'RETRY', confirmation });
      } else {
        await expect(confirm(confirmation)).resolves.toEqual({ ...simulated, offer: original });
      }
      const dispatch = sampleB.simulate.mock.results[index];
      if (dispatch?.type !== 'return') throw new Error('Missing fixture acknowledgement');
      references.push(`SIM-${(await dispatch.value).reference}`);
    }
    const fresh = await review(selected.id, original);
    await app.close();
    await startApp();
    sampleB.quote.mockClear().mockRejectedValue(new Error('Quotes unavailable'));
    const group = () =>
      portal.recoverReviewedInsuranceRenewal(
        session,
        assetId,
        selected.id,
        fresh.recoveryReference,
        'RECONCILE_WITH_CHOICES',
      );
    const unknown = { kind: 'UNVERIFIED' };
    // An interrupted write has no sealed timeout. Never present it as one.
    await expect(
      portal.recoverReviewedInsuranceRenewal(
        session,
        assetId,
        selected.id,
        fresh.recoveryReference,
        'SAVED_CHOICES',
      ),
    ).resolves.toEqual(unknown);
    await expect(
      portal.recoverReviewedInsuranceRenewal(
        session,
        assetId,
        selected.id,
        fresh.recoveryReference,
        'REVIEW_WITH_CHOICES',
      ),
    ).resolves.toEqual(unknown);
    expect(sampleB.lookup).not.toHaveBeenCalled();
    sampleB.lookup.mockRejectedValueOnce(new Error('Lookup unavailable'));
    await expect(group()).resolves.toEqual(unknown);
    expect(writes).toHaveBeenCalledTimes(3);

    const list = await group();
    const { choices } = z
      .strictObject({
        kind: z.literal('CHOICES'),
        choices: z.tuple([z.string(), z.string(), z.string()]),
      })
      .parse(list);
    expectNotDisclosed(list, references);
    expect(posts.at(-1)?.body).toMatchObject({
      operation: 'RENEWAL_REVIEW_RECOVERY',
      includeChoices: true,
      reconcileUnresolved: true,
    });
    for (const [index, choice] of choices.entries()) {
      const picked = await portal.recoverReviewedInsuranceRenewal(
        session,
        assetId,
        selected.id,
        fresh.recoveryReference,
        { choice },
      );
      expect(picked).toEqual({ ...simulated, offer: original });
      expect(replies.at(-1)).toMatchObject({ status: 'RECOVERED', reference: references[index] });
      expectNotDisclosed(picked, [...references, choice]);
    }
    expect(sampleB.lookup.mock.calls).toEqual([
      sampleB.simulate.mock.calls[1],
      sampleB.simulate.mock.calls[1],
    ]);
    expect(sampleB.simulate).toHaveBeenCalledTimes(3);
    expect(attempts.createMany).toHaveBeenCalledTimes(3);
    expect(writes).toHaveBeenCalledTimes(4);
    expect(writes.mock.calls[3]).toEqual(writes.mock.calls[1]);
    expect(sampleB.quote).not.toHaveBeenCalled();
  });

  it('finds only the reviewed price after a lost reply and keeps the successor scoped across rollover', async () => {
    const first = { ...offer, premiumMinor: '9007199254740992' };
    const second = { ...offer, premiumMinor: '9007199254740993' };
    sampleB.quote.mockResolvedValue({ window, offer: first });
    const earlier = await review(selected.id, first);
    await expect(confirm(earlier.confirmation)).resolves.toEqual({ ...simulated, offer: first });
    const firstReceipt = signedReceiptSchema.parse(replies[0]);

    sampleB.quote.mockResolvedValue({ window, offer: second });
    const lost = await review(selected.id, second);
    const writes = jest
      .spyOn(attempts, 'updateMany')
      .mockRejectedValueOnce(new Error('interrupted'));
    await expect(confirm(lost.confirmation)).resolves.toEqual({
      kind: 'RETRY',
      confirmation: lost.confirmation,
    });
    const dispatch = sampleB.simulate.mock.results[1];
    if (dispatch?.type !== 'return') throw new Error('Missing fixture acknowledgement');
    const { binding, reference } = await dispatch.value;
    const secondReference = `SIM-${reference}`;
    expect(secondReference).not.toBe(firstReceipt.reference);
    const fresh = await review(selected.id, second);
    expect(fresh.recoveryReference).not.toBe(lost.recoveryReference);
    const recover = (token: string, id = selected.id) =>
      portal.recoverReviewedInsuranceRenewal(session, assetId, id, token);
    const unknown = { kind: 'UNVERIFIED' };
    await expect(portal.recoverInsuranceRenewal(session, assetId, selected.id)).resolves.toEqual(
      unknown,
    );
    // A reference-free list cannot expose a partial set or reconcile a pending dispatch.
    await expect(
      portal.recoverInsuranceRenewal(session, assetId, selected.id, 'PRICE_CHOICES'),
    ).resolves.toEqual(unknown);
    await expect(recover(fresh.recoveryReference, sibling.id)).resolves.toEqual(unknown);
    await expect(recover(earlier.recoveryReference)).resolves.toEqual({
      ...simulated,
      offer: first,
    });
    expect(replies.at(-1)).toMatchObject({
      status: 'RECOVERED',
      reference: firstReceipt.reference,
    });
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(writes).toHaveBeenCalledTimes(1);

    const recovered = await recover(fresh.recoveryReference);
    expect(recovered).toEqual({ ...simulated, offer: second });
    expect(replies.at(-1)).toMatchObject({ status: 'RECOVERED', reference: secondReference });
    expect(sampleB.lookup).toHaveBeenCalledTimes(1);
    expect(sampleB.lookup).toHaveBeenCalledWith(binding);
    expect(writes).toHaveBeenCalledTimes(2);
    expect(writes.mock.calls[1]).toEqual(writes.mock.calls[0]);
    expect(sampleB.simulate).toHaveBeenCalledTimes(2);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    expectNotDisclosed(recovered, [
      first.premiumMinor,
      firstReceipt.reference,
      secondReference,
      binding,
      fresh.binding,
    ]);

    await app.close();
    sampleB = adapter(sampleB.adapterId, offer);
    await startApp();
    jest.setSystemTime(new Date(window.validFrom));
    await expect(recover(fresh.recoveryReference)).resolves.toEqual({
      ...simulated,
      offer: second,
    });
    expect(replies.at(-1)).toMatchObject({ status: 'RECOVERED', reference: secondReference });
    await expectScopedSuccessor(recovered, second.premiumMinor);
    transferAwayAndBack();
    await expect(recover(fresh.recoveryReference)).resolves.toEqual(unknown);
    expect(attempts.createMany).toHaveBeenCalledTimes(2);
    expect(sampleB.quote).not.toHaveBeenCalled();
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
  });

  async function saveRepricedRenewals() {
    const saved = [];
    for (const [index, original] of [
      { ...offer, premiumMinor: '9223372036854775806', deductibleMinor: '9007199254740992' },
      { ...offer, premiumMinor: '9223372036854775807', deductibleMinor: '9007199254740993' },
    ].entries()) {
      jest.setSystemTime(now.getTime() + index);
      sampleB.quote.mockResolvedValue({ window, offer: original });
      const { confirmation, recoveryReference } = await review(selected.id, original);
      await expect(confirm(confirmation)).resolves.toEqual({ ...simulated, offer: original });
      const { reference } = signedReceiptSchema.parse(replies.at(-1));
      saved.push({ original, reference, recoveryReference });
    }
    expect(sampleB.simulate).toHaveBeenCalledTimes(2);
    expect(new Set(saved.map(({ reference }) => reference)).size).toBe(2);
    await app.close();
    sampleA.quote.mockClear();
    sampleB = adapter(sampleB.adapterId, offer);
    await startApp();
    return saved;
  }

  const listRenewals = () =>
    portal.recoverInsuranceRenewal(session, assetId, selected.id, 'PRICE_CHOICES');
  const chooseRenewal = (choice: string, id = selected.id) =>
    portal.recoverInsuranceRenewal(session, assetId, id, { choice });
  const twoChoices = z.strictObject({
    kind: z.literal('CHOICES'),
    choices: z.tuple([z.string(), z.string()]),
  });

  async function lostRepricedReview() {
    const saved = await saveRepricedRenewals();
    // Keep an authentic choice for the same owner, policy and sealed receipts
    // from just before the unresolved attempt joined the set.
    await portal.recoverInsuranceRenewal(session, assetId, selected.id, 'SAVED_CHOICES');
    const priorList = z
      .object({ choices: twoChoices.shape.choices, unresolved: z.literal(false) })
      .parse(replies.at(-1));
    jest.setSystemTime(now.getTime() + saved.length);
    const original = {
      ...offer,
      premiumMinor: '9223372036854775805',
      deductibleMinor: '9007199254740991',
    };
    const store = new FixtureNewSaleProvider(undefined, 'LOSE_REPLY_AFTER_ACCEPTANCE');
    sampleB.quote.mockResolvedValue({ window, offer: original });
    sampleB.simulate.mockImplementation(store.simulate.bind(store));
    const lost = await review(selected.id, original);
    await expect(confirm(lost.confirmation)).resolves.toEqual({
      kind: 'UNVERIFIED',
      confirmation: lost.confirmation,
    });
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    const binding = z.string().parse(sampleB.simulate.mock.calls[0]?.[0]);
    const { reference } = z.object({ reference: z.string() }).parse(await store.lookup(binding));
    // Only the claim store and the original local simulator survive the restart.
    await app.close();
    sampleB = adapter(sampleB.adapterId, offer);
    sampleB.lookup.mockImplementation(store.lookup.bind(store));
    sampleA.quote.mockClear();
    await startApp();
    const writes = jest.spyOn(attempts, 'updateMany');
    const list = await portal.recoverInsuranceRenewal(
      session,
      assetId,
      selected.id,
      'SAVED_CHOICES',
    );
    const { choices } = twoChoices.extend({ unresolved: z.literal(true) }).parse(list);
    const raw = z.object({ choices: twoChoices.shape.choices }).parse(replies.at(-1));
    expectNotDisclosed(
      [list, replies.at(-1)],
      [
        original.premiumMinor,
        original.deductibleMinor,
        binding,
        reference,
        lost.binding,
        ...saved.map(({ reference }) => reference),
      ],
    );
    const inspect = () =>
      portal.recoverInsuranceRenewal(session, assetId, selected.id, { inspectPending: choices[0] });
    const inspected = await inspect();
    expect(inspected).toEqual({
      kind: 'PENDING_REVIEW',
      ...terms,
      offer: original,
      reference: expect.any(String),
    });
    const { reference: token } = z.object({ reference: z.string() }).parse(inspected);
    expectNotDisclosed(inspected, [
      ...raw.choices,
      ...saved.flatMap(({ reference, original }) => [
        reference,
        original.premiumMinor,
        original.deductibleMinor,
      ]),
      lost.binding,
      binding,
      reference,
      lost.confirmation,
      lost.recoveryReference,
    ]);
    const base = {
      operation: 'RENEWAL_RECOVERY',
      renewalPolicyId: selected.id,
      includePriceChoices: true,
      receipt: 'BOUND_V1',
    };
    expect(posts.at(-1)?.body).toEqual({
      ...base,
      pendingReview: { action: 'INSPECT', choice: raw.choices[0] },
    });
    expect(writes).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    const body = {
      ...base,
      pendingReview: {
        action: 'RECONCILE',
        choice: raw.choices[0],
        ownershipBinding: lost.binding,
        selection: { kind: 'REVIEWED', ...terms, offer: original },
      },
    };
    const reconcile = () =>
      portal.recoverInsuranceRenewal(session, assetId, selected.id, { reconcilePending: token });
    return {
      inspect,
      reconcile,
      saved,
      choices,
      token,
      body,
      original,
      binding,
      reference,
      writes,
      staleChoice: priorList.choices[0],
    };
  }

  it('recovers the stored timeout review after repricing and links the confirmed receipt across rollover', async () => {
    const { inspect, reconcile, token, choices, body, original, binding, reference, writes } =
      await lostRepricedReview();
    const unknown = { kind: 'UNVERIFIED' };
    const before = posts.length;
    await expect(chooseRenewal(token)).resolves.toEqual(unknown);
    await expect(
      portal.recoverInsuranceRenewal(session, assetId, selected.id, {
        reconcilePending: choices[0],
      }),
    ).resolves.toEqual(unknown);
    await expect(
      portal.recoverInsuranceRenewal(session, assetId, sibling.id, {
        reconcilePending: token,
      }),
    ).resolves.toEqual(unknown);
    for (const actor of [
      { ...session, subject: 'USR_2' },
      { ...portalSession('ORG_2'), csrfToken: session.csrfToken },
      { ...session, csrfToken: randomUUID() },
    ]) {
      await expect(
        portal.recoverInsuranceRenewal(actor, assetId, selected.id, {
          reconcilePending: token,
        }),
      ).resolves.toEqual(unknown);
    }
    policies = [sibling, { ...selected, premiumMinor: selected.premiumMinor + 1n }];
    await expect(reconcile()).resolves.toEqual({ kind: 'TERMS_CHANGED' });
    expect(posts).toHaveLength(before);
    policies = [sibling, selected];
    const receipt = await reconcile();
    expect(posts.at(-1)).toMatchObject({ body, status: 200 });
    expect(replies.at(-1)).toMatchObject({
      status: 'RECOVERED',
      reference: `SIM-${reference}`,
      selection: body.pendingReview.selection,
    });
    expect(receipt).toEqual({ ...simulated, offer: original });
    await expect(reconcile()).resolves.toEqual(unknown);
    await expect(inspect()).resolves.toEqual(unknown);
    await expect(chooseRenewal(choices[1])).resolves.toEqual(unknown);
    jest.setSystemTime(new Date(window.validFrom));
    await expectScopedSuccessor(receipt, original.premiumMinor);
    expect(sampleB.lookup).toHaveBeenCalledTimes(1);
    expect(sampleB.lookup).toHaveBeenCalledWith(binding);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(attempts.createMany).toHaveBeenCalledTimes(3);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    for (const current of [sampleA, sampleB]) {
      expect(current.quote).not.toHaveBeenCalled();
      expect(current.simulate).not.toHaveBeenCalled();
    }
  });

  it('keeps the original timeout review usable after an inconclusive status check', async () => {
    const { reconcile, inspect, original, binding, writes } = await lostRepricedReview();
    sampleB.lookup.mockRejectedValueOnce(new Error('Lookup unavailable'));
    await expect(reconcile()).resolves.toEqual({ kind: 'UNVERIFIED' });
    await expect(inspect()).resolves.toMatchObject({ kind: 'PENDING_REVIEW', offer: original });
    expect(writes).not.toHaveBeenCalled();
    expect(sampleB.lookup).toHaveBeenCalledTimes(1);
    await expect(reconcile()).resolves.toEqual({ ...simulated, offer: original });
    expect(sampleB.lookup.mock.calls).toEqual([[binding], [binding]]);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(attempts.createMany).toHaveBeenCalledTimes(3);
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(sampleB.quote).not.toHaveBeenCalled();
  });

  it('retains the saved receipts but blocks timeout reconciliation in a closed renewal window', async () => {
    const { inspect, reconcile, choices, writes } = await lostRepricedReview();
    jest.setSystemTime(new Date(window.validFrom));
    await expect(inspect()).resolves.toMatchObject({ kind: 'PENDING_REVIEW' });
    await expect(reconcile()).resolves.toEqual({ kind: 'UNAVAILABLE' });
    expect(posts.at(-1)?.status).toBe(422);
    await expect(chooseRenewal(choices[0])).resolves.toMatchObject({
      kind: 'SIMULATED',
      unresolved: true,
    });
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
  });

  it('shows a closed review and reads only the chosen owner receipt across rollover without reconciliation', async () => {
    const { inspect, saved, original, writes, body } = await lostRepricedReview();
    const before = posts.length;
    jest.setSystemTime(new Date(window.validFrom));
    await expect(inspect()).resolves.toEqual({
      kind: 'PENDING_REVIEW',
      ...terms,
      offer: original,
      renewalWindowClosed: true,
    });
    expect(replies.at(-1)).toMatchObject({
      status: 'PENDING_REVIEW',
      renewalWindowClosed: true,
      reviewProof: expect.stringMatching(/^[\w-]{43}$/),
    });
    const listSaved = () =>
      portal.recoverInsuranceRenewal(session, assetId, selected.id, 'SAVED_CHOICES');
    const list = await listSaved();
    const { choices } = twoChoices.extend({ unresolved: z.literal(true) }).parse(list);
    const raw = z.object({ choices: twoChoices.shape.choices }).parse(replies.at(-1));
    expectNotDisclosed(list, [
      ...raw.choices,
      original.premiumMinor,
      original.deductibleMinor,
      ...saved.flatMap(({ reference, original }) => [
        reference,
        original.premiumMinor,
        original.deductibleMinor,
      ]),
    ]);
    const unknown = { kind: 'UNVERIFIED' };
    await expect(chooseRenewal(choices[1], sibling.id)).resolves.toEqual(unknown);
    const chosen = saved[1]!;
    const picked = await chooseRenewal(choices[1]);
    expect(picked).toEqual({ ...simulated, offer: chosen.original, unresolved: true });
    expect(replies.at(-1)).toMatchObject({
      status: 'RECOVERED',
      reference: chosen.reference,
      selection: { ...terms, offer: chosen.original },
    });
    await expectScopedSuccessor(picked, chosen.original.premiumMinor);
    policies.shift();

    transferAwayAndBack();
    await expect(inspect()).resolves.toEqual(unknown);
    await expect(chooseRenewal(choices[1])).resolves.toEqual(unknown);
    await expect(listSaved()).resolves.toEqual(unknown);
    const { pendingReview, ...base } = body;
    const inspection = {
      ...base,
      pendingReview: { action: 'INSPECT', choice: pendingReview.choice },
    };
    const listing = { ...base, savedOnly: true };
    const selection = { ...listing, choice: raw.choices[1] };
    expect(posts.slice(before).map(({ body }) => body)).toEqual([
      inspection,
      listing,
      selection,
      inspection,
      selection,
      listing,
    ]);
    expect(writes).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(3);
    for (const current of [sampleA, sampleB]) {
      expect(current.lookup).not.toHaveBeenCalled();
      expect(current.quote).not.toHaveBeenCalled();
      expect(current.simulate).not.toHaveBeenCalled();
    }
  });

  it('refuses substituted timeout terms, a different actor and returned ownership before lookup', async () => {
    const { inspect, reconcile, body, staleChoice, writes } = await lostRepricedReview();
    const { pendingReview } = body;
    const { selection } = pendingReview;
    const raw = (pending: unknown, subject = session.subject, role = session.role) =>
      request(app.getHttpServer())
        .post(`/v1/assets/${assetId}/insurance-simulations`)
        .set('authorization', `Bearer ${session.accessToken}`)
        .set('test-org', session.organizationId)
        .set('test-user', subject)
        .set('test-role', role)
        .set('idempotency-key', randomUUID())
        .send({ ...body, pendingReview: pending });
    const unknown = { status: 'UNVERIFIED' };
    const inspection = { action: 'INSPECT', choice: pendingReview.choice };
    await raw({ ...inspection, selection }).expect(400);
    await raw({ ...inspection, action: 'RECONCILE' }).expect(400);
    await raw(inspection, session.subject, 'DRIVER').expect(403);
    await raw(pendingReview, session.subject, 'DRIVER').expect(403);
    await raw({ ...inspection, choice: staleChoice }).expect(200, unknown);
    await raw({ ...pendingReview, choice: staleChoice }).expect(200, unknown);
    await raw({ ...pendingReview, choice: `rc1_${'0'.repeat(64)}` }).expect(200, unknown);
    await raw({ ...pendingReview, ownershipBinding: 'X'.repeat(43) }).expect(200, unknown);
    for (const changed of [
      { ...selection, offer: { ...selection.offer, premiumMinor: '9223372036854775806' } },
      { ...selection, offer: { ...selection.offer, deductibleMinor: '9007199254740992' } },
      { ...selection, window: fixtureSaleWindow(new Date(window.validFrom)) },
      { ...selection, sample: 'sampleA' },
    ]) {
      await raw({ ...pendingReview, selection: changed }).expect(200, unknown);
    }
    await raw(pendingReview, 'USR_2').expect(200, unknown);
    await raw(inspection, 'USR_2').expect(200, unknown);
    transferAwayAndBack();
    await expect(inspect()).resolves.toEqual({ kind: 'UNVERIFIED' });
    await expect(reconcile()).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(writes).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(3);
    for (const current of [sampleA, sampleB]) {
      expect(current.lookup).not.toHaveBeenCalled();
      expect(current.quote).not.toHaveBeenCalled();
      expect(current.simulate).not.toHaveBeenCalled();
    }
  });

  it('keeps a timeout separate from the saved prices and their successor policies after restart', async () => {
    const saved = await saveRepricedRenewals();
    const first = saved[0]!;
    jest.setSystemTime(now.getTime() + 2);
    sampleB.quote.mockResolvedValue({ window, offer: first.original });
    const lost = await review(selected.id, first.original);
    sampleB.simulate.mockRejectedValueOnce(new Error('Fixture timed out'));
    await expect(confirm(lost.confirmation)).resolves.toEqual({
      kind: 'UNVERIFIED',
      confirmation: lost.confirmation,
    });
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    await app.close();
    sampleB = adapter(sampleB.adapterId, offer);
    sampleA.quote.mockClear();
    await startApp();
    const writes = jest.spyOn(attempts, 'updateMany');
    const unknown = { kind: 'UNVERIFIED' };
    const listSaved = () =>
      portal.recoverInsuranceRenewal(session, assetId, selected.id, 'SAVED_CHOICES');
    const reviewed = (token: string, choice?: string) =>
      portal.recoverReviewedInsuranceRenewal(
        session,
        assetId,
        selected.id,
        token,
        choice ? { choice } : 'SAVED_CHOICES',
      );
    await expect(listRenewals()).resolves.toEqual(unknown);
    const list = await listSaved();
    const { choices } = twoChoices.extend({ unresolved: z.literal(true) }).parse(list);
    const raw = z.object({ choices: twoChoices.shape.choices }).parse(replies.at(-1));
    expectNotDisclosed(list, [
      ...raw.choices,
      ...saved.flatMap(({ original, reference }) => [
        original.premiumMinor,
        original.deductibleMinor,
        reference,
      ]),
    ]);
    const matching = await reviewed(lost.recoveryReference);
    const {
      choices: [choice],
    } = z
      .strictObject({
        kind: z.literal('CHOICES'),
        choices: z.tuple([z.string()]),
        unresolved: z.literal(true),
      })
      .parse(matching);
    const before = posts.length;
    await expect(chooseRenewal(choices[0], sibling.id)).resolves.toEqual(unknown);
    await expect(chooseRenewal(choice)).resolves.toEqual(unknown);
    await expect(reviewed(saved[1]!.recoveryReference, choice)).resolves.toEqual(unknown);
    policies = [sibling, { ...selected, validTo: new Date('2028-03-01T00:00:00Z') }];
    await expect(chooseRenewal(choices[1])).resolves.toEqual({ kind: 'TERMS_CHANGED' });
    await expect(reviewed(lost.recoveryReference, choice)).resolves.toEqual({
      kind: 'TERMS_CHANGED',
    });
    expect(posts).toHaveLength(before);
    policies = [sibling, selected];
    await expect(reviewed(lost.recoveryReference, choice)).resolves.toEqual({
      ...simulated,
      offer: first.original,
      unresolved: true,
    });
    expect(replies.at(-1)).toMatchObject({ status: 'RECOVERED', reference: first.reference });
    jest.setSystemTime(new Date(window.validFrom));
    for (const [index, { original, reference }] of saved.entries()) {
      const picked = await chooseRenewal(choices[index]!);
      expect(picked).toEqual({ ...simulated, offer: original, unresolved: true });
      expect(posts.at(-1)?.body).toEqual({
        operation: 'RENEWAL_RECOVERY',
        renewalPolicyId: selected.id,
        receipt: 'BOUND_V1',
        includePriceChoices: true,
        savedOnly: true,
        choice: raw.choices[index],
      });
      expect(replies.at(-1)).toMatchObject({
        status: 'RECOVERED',
        reference,
        selection: { ...terms, offer: original },
      });
      await expectScopedSuccessor(picked, original.premiumMinor);
      policies.shift();
    }
    transferAwayAndBack();
    await expect(chooseRenewal(choices[0])).resolves.toEqual(unknown);
    await expect(listSaved()).resolves.toEqual(unknown);
    expect(writes).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(3);
    for (const current of [sampleA, sampleB]) {
      expect(current.quote).not.toHaveBeenCalled();
      expect(current.lookup).not.toHaveBeenCalled();
      expect(current.simulate).not.toHaveBeenCalled();
    }
  });

  it('pairs each lost renewal with its own sealed price across restart and rollover', async () => {
    const saved = await saveRepricedRenewals();
    const writes = jest.spyOn(attempts, 'updateMany');
    const unknown = { kind: 'UNVERIFIED' };
    await expect(portal.recoverInsuranceRenewal(session, assetId, selected.id)).resolves.toEqual(
      unknown,
    );
    const list = await listRenewals();
    const { choices } = twoChoices.parse(list);
    const raw = z.object({ choices: twoChoices.shape.choices }).parse(replies.at(-1));
    expect(posts.at(-1)?.body).toEqual({
      operation: 'RENEWAL_RECOVERY',
      renewalPolicyId: selected.id,
      includePriceChoices: true,
      receipt: 'BOUND_V1',
    });
    expectNotDisclosed(list, [
      ...raw.choices,
      ...saved.flatMap(({ original, reference, recoveryReference }) => [
        original.premiumMinor,
        original.deductibleMinor,
        reference,
        recoveryReference,
      ]),
    ]);
    const before = posts.length;
    await expect(chooseRenewal(choices[0], sibling.id)).resolves.toEqual(unknown);
    await expect(chooseRenewal(raw.choices[0])).resolves.toEqual(unknown);
    await expect(
      portal.recoverReviewedInsuranceRenewal(
        session,
        assetId,
        selected.id,
        saved[0]!.recoveryReference,
        {
          choice: choices[0],
        },
      ),
    ).resolves.toEqual(unknown);
    expect(posts).toHaveLength(before);

    jest.setSystemTime(new Date(window.validFrom));
    for (const [index, { original, reference }] of saved.entries()) {
      const picked = await chooseRenewal(choices[index]!);
      expect(picked).toEqual({ ...simulated, offer: original });
      expect(posts.at(-1)?.body).toEqual({
        operation: 'RENEWAL_RECOVERY',
        renewalPolicyId: selected.id,
        receipt: 'BOUND_V1',
        includePriceChoices: true,
        choice: raw.choices[index],
      });
      expect(replies.at(-1)).toMatchObject({
        status: 'RECOVERED',
        reference,
        selection: { ...terms, offer: original },
      });
      expectNotDisclosed(picked, [reference, raw.choices[index]!, choices[index]!]);
      await expectScopedSuccessor(picked, original.premiumMinor);
      policies.shift();
    }
    expect(writes).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(2);
    for (const current of [sampleA, sampleB]) {
      expect(current.quote).not.toHaveBeenCalled();
      expect(current.lookup).not.toHaveBeenCalled();
      expect(current.simulate).not.toHaveBeenCalled();
    }
  });

  it('invalidates price choices on a changed source window, ownership history or receipt set', async () => {
    await saveRepricedRenewals();
    const { choices } = twoChoices.parse(await listRenewals());
    const before = posts.length;
    policies = [sibling, { ...selected, validTo: new Date('2028-03-01T00:00:00Z') }];
    await expect(chooseRenewal(choices[1])).resolves.toEqual({ kind: 'TERMS_CHANGED' });
    expect(posts).toHaveLength(before);
    await expect(listRenewals()).resolves.toEqual({ kind: 'UNVERIFIED' });
    policies = [sibling, selected];
    const third = await review();
    await expect(confirm(third.confirmation)).resolves.toEqual(simulated);
    await expect(chooseRenewal(choices[1])).resolves.toEqual({ kind: 'UNVERIFIED' });
    const refreshed = z
      .object({ choices: z.array(z.string()).length(3) })
      .parse(await listRenewals());
    const read = attempts.findFirst.bind(attempts);
    jest.spyOn(attempts, 'findFirst').mockImplementationOnce((query) => {
      transferAwayAndBack();
      return read(query);
    });
    await expect(chooseRenewal(refreshed.choices[0]!)).resolves.toEqual({ kind: 'DENIED' });
    await expect(listRenewals()).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(attempts.createMany).toHaveBeenCalledTimes(3);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(sampleB.lookup).not.toHaveBeenCalled();
  });

  it('selects either sealed renewal with identical terms after restart, repricing and rollover', async () => {
    const original = { ...offer, premiumMinor: '9007199254740993' };
    sampleB.quote.mockResolvedValue({ window, offer: original });
    const saved = [];
    for (let index = 0; index < 2; index++) {
      jest.setSystemTime(now.getTime() + index);
      const { confirmation, recoveryReference } = await review(selected.id, original);
      await expect(confirm(confirmation)).resolves.toEqual({ ...simulated, offer: original });
      const { reference } = signedReceiptSchema.parse(replies.at(-1));
      saved.push({ recoveryReference, reference });
    }
    expect(new Set(saved.map((entry) => entry.reference)).size).toBe(2);
    const fresh = await review(selected.id, original);
    expect(sampleB.simulate).toHaveBeenCalledTimes(2);
    await app.close();
    sampleB = adapter(sampleB.adapterId, offer);
    await startApp();
    jest.setSystemTime(new Date(window.validFrom));

    const exact = (token: string, id = selected.id) =>
      portal.recoverReviewedInsuranceRenewal(session, assetId, id, token, 'SAVED');
    const unknown = { kind: 'UNVERIFIED' };
    await expect(
      portal.recoverReviewedInsuranceRenewal(
        session,
        assetId,
        selected.id,
        fresh.recoveryReference,
      ),
    ).resolves.toEqual(unknown);
    await expect(exact(fresh.recoveryReference)).resolves.toEqual(unknown);
    const list = await portal.recoverReviewedInsuranceRenewal(
      session,
      assetId,
      selected.id,
      fresh.recoveryReference,
      'REVIEW_WITH_CHOICES',
    );
    const { choices } = z
      .strictObject({
        kind: z.literal('CHOICES'),
        choices: z.tuple([z.string(), z.string()]),
      })
      .parse(list);
    expectNotDisclosed(
      list,
      saved.map(({ reference }) => reference),
    );
    const choose = (choice: string, id = selected.id) =>
      portal.recoverReviewedInsuranceRenewal(session, assetId, id, fresh.recoveryReference, {
        choice,
      });
    await expect(choose(choices[0], sibling.id)).resolves.toEqual(unknown);
    // Even an exact receipt cannot choose between two independent policies
    // for the same period or establish that either one has been issued.
    const successors = ['0007', '0008'].map((suffix) => ({
      ...selected,
      id: `INS-SEED-${suffix}`,
      policyNumber: `SEED-POL-${suffix}`,
      validFrom: new Date(window.validFrom),
      validTo: new Date(window.validTo),
      premiumMinor: BigInt(original.premiumMinor),
    }));
    policies.unshift(...successors);
    for (const [index, { recoveryReference, reference }] of saved.entries()) {
      await expect(exact(recoveryReference, sibling.id)).resolves.toEqual(unknown);
      const recovered = await exact(recoveryReference);
      expect(recovered).toEqual({ ...simulated, offer: original });
      expect(replies.at(-1)).toMatchObject({ status: 'RECOVERED', reference });
      expectNotDisclosed(recovered, [recoveryReference, reference]);
      const picked = await choose(choices[index]!);
      expect(picked).toEqual({ ...simulated, offer: original });
      expect(replies.at(-1)).toMatchObject({ status: 'RECOVERED', reference });
      expectNotDisclosed(picked, [recoveryReference, reference, choices[index]!]);
      const pickedLookup = z.object({ policyLookup: z.string() }).parse(picked).policyLookup;
      await expect(
        portal.fetchReceiptPolicies(session, assetId, sibling.id, pickedLookup),
      ).resolves.toBeUndefined();
      await expect(
        portal.fetchReceiptPolicies(session, assetId, selected.id, pickedLookup),
      ).resolves.toMatchObject({
        kind: 'POLICIES',
        policies: expect.arrayContaining(
          successors.map(({ id }) =>
            expect.objectContaining({
              verificationRefresh: expect.objectContaining({ policyId: id }),
              issuance: 'UNAVAILABLE',
            }),
          ),
        ),
      });
      const { policyLookup } = z.object({ policyLookup: z.string() }).parse(recovered);
      await expect(
        portal.fetchReceiptPolicies(session, assetId, sibling.id, policyLookup),
      ).resolves.toBeUndefined();
      const history = await portal.fetchReceiptPolicies(
        session,
        assetId,
        selected.id,
        policyLookup,
      );
      expect(history).not.toHaveProperty('canResume');
      expect(history).toMatchObject({
        kind: 'POLICIES',
        policies: expect.arrayContaining(
          successors.map(({ id }) =>
            expect.objectContaining({
              verificationRefresh: expect.objectContaining({ policyId: id }),
              issuance: 'UNAVAILABLE',
            }),
          ),
        ),
      });
    }
    transferAwayAndBack();
    await expect(choose(choices[0])).resolves.toEqual(unknown);
    for (const { recoveryReference } of saved)
      await expect(exact(recoveryReference)).resolves.toEqual(unknown);
    expect(attempts.createMany).toHaveBeenCalledTimes(2);
    expect(sampleB.quote).not.toHaveBeenCalled();
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
  });

  it('recovers the signed renewal without its attempt reference after retirement and rollover', async () => {
    const original = { ...offer, premiumMinor: '9007199254740993' };
    sampleB.quote.mockResolvedValue({ window, offer: original });
    const submitted = await review(selected.id, original);
    const expected = { ...simulated, offer: original };
    await expect(confirm(submitted.confirmation)).resolves.toEqual(expected);
    const { reference } = signedReceiptSchema.parse(replies[0]);
    // A separate signed review has the same terms but no link to the submitted key.
    const { recoveryReference, binding } = await review(selected.id, original);
    expect(recoveryReference).not.toBe(submitted.recoveryReference);
    await app.close();
    await startApp({
      adapterId: sampleB.adapterId,
      quote: sampleB.quote,
      capability: 'COMPARISON_ONLY',
    });
    jest.setSystemTime(new Date(window.validFrom));
    sampleA.quote.mockClear();
    sampleB.quote.mockClear();

    const recover = (id = selected.id) =>
      portal.recoverReviewedInsuranceRenewal(session, assetId, id, recoveryReference);
    const unknown = { kind: 'UNVERIFIED' };
    await expect(recover(sibling.id)).resolves.toEqual(unknown);
    await expect(portal.recoverInsuranceRenewal(session, assetId, selected.id)).resolves.toEqual(
      unknown,
    );
    const recovered = await recover();
    expect(recovered).toEqual(expected);
    expect(posts.at(-1)?.body).toEqual({
      operation: 'RENEWAL_REVIEW_RECOVERY',
      renewalPolicyId: selected.id,
      receipt: 'BOUND_V1',
      review: {
        selection: { kind: 'REVIEWED', ...terms, offer: original },
        ownershipBinding: binding,
      },
    });
    expect(replies.at(-1)).toMatchObject({
      status: 'RECOVERED',
      reference,
      ownershipBinding: binding,
    });
    expectNotDisclosed(recovered, [recoveryReference, reference, binding, sampleB.adapterId]);
    await expectScopedSuccessor(recovered, original.premiumMinor);

    const read = attempts.findFirst.bind(attempts);
    jest.spyOn(attempts, 'findFirst').mockImplementationOnce((query) => {
      transferAwayAndBack();
      return read(query);
    });
    await expect(recover()).resolves.toEqual({ kind: 'DENIED' });
    await expect(recover()).resolves.toEqual(unknown);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    expect(sampleA.simulate).not.toHaveBeenCalled();
    for (const current of [sampleA, sampleB]) {
      expect(current.quote).not.toHaveBeenCalled();
      expect(current.lookup).not.toHaveBeenCalled();
    }
  });

  it('reads the saved renewal from owner storage after adapter retirement and rollover', async () => {
    const original = { ...offer, premiumMinor: '9007199254740993' };
    sampleB.quote.mockResolvedValue({ window, offer: original });
    const { confirmation, recoveryReference, binding } = await review(selected.id, original);
    const expected = { ...simulated, offer: original };
    await expect(confirm(confirmation)).resolves.toEqual(expected);
    const { reference } = signedReceiptSchema.parse(replies[0]);
    const retired = sampleB;
    await app.close();
    sampleB = adapter('replacement-b', offer);
    await startApp();
    jest.setSystemTime(new Date(window.validFrom));
    sampleA.quote.mockClear();
    retired.quote.mockClear();

    const read = attempts.findFirst.bind(attempts);
    const reads = jest.spyOn(attempts, 'findFirst');
    const scan = jest.spyOn(attempts, 'findMany');
    const saved = () =>
      portal.recoverReviewedInsuranceRenewal(
        session,
        assetId,
        selected.id,
        recoveryReference,
        'SAVED',
      );
    const recovered = await saved();
    expect(recovered).toEqual(expected);
    expect(replies.at(-1)).toMatchObject({
      status: 'RECOVERED',
      reference,
      ownershipBinding: binding,
    });
    expectNotDisclosed(recovered, [recoveryReference, reference, binding, retired.adapterId]);
    await expectScopedSuccessor(recovered, original.premiumMinor);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(reads).toHaveBeenCalledWith({
      where: {
        organizationId: session.organizationId,
        endpoint: 'insurance:renewal:fixture:v1',
        key: expect.stringMatching(/^[a-f0-9]{64}$/),
        requestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    reads.mockImplementationOnce((query) => {
      transferAwayAndBack();
      return read(query);
    });
    await expect(saved()).resolves.toEqual({ kind: 'DENIED' });
    await expect(saved()).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(scan).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(retired.simulate).toHaveBeenCalledTimes(1);
    expect(retired.lookup).not.toHaveBeenCalled();
    expect(retired.quote).not.toHaveBeenCalled();
    for (const current of [sampleA, sampleB]) {
      expect(current.quote).not.toHaveBeenCalled();
      expect(current.simulate).not.toHaveBeenCalled();
      expect(current.lookup).not.toHaveBeenCalled();
    }
  });

  it('recovers the exact adapter renewal after restart, repricing and rollover', async () => {
    const original = {
      ...offer,
      premiumMinor: '9223372036854775807',
      deductibleMinor: '9007199254740993',
    };
    sampleB.quote.mockResolvedValue({ window, offer: original });
    const { confirmation, recoveryReference, binding } = await review(selected.id, original);
    const expected = { ...simulated, offer: original };
    await expect(confirm(confirmation)).resolves.toEqual(expected);
    const { reference } = signedReceiptSchema.parse(replies[0]);
    expectDispatches(1);

    await app.close();
    sampleB = adapter(sampleB.adapterId, {
      ...offer,
      premiumMinor: '9223372036854775806',
      deductibleMinor: '9007199254740992',
    });
    await startApp();
    const recover = (id = selected.id) => portal.recoverInsuranceRenewal(session, assetId, id);
    await expect(recover(sibling.id)).resolves.toEqual({ kind: 'UNVERIFIED' });
    await expect(recover()).resolves.toEqual(expected);
    jest.setSystemTime(new Date(window.validFrom));
    await expect(status(recoveryReference)).resolves.toEqual(expected);
    await expect(recover()).resolves.toEqual(expected);
    expect(replies.at(-1)).toMatchObject({
      status: 'RECOVERED',
      reference,
      selection: { kind: 'REVIEWED', ...terms, offer: original },
      ownershipBinding: binding,
    });
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(sampleB.quote).not.toHaveBeenCalled();
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    transferAwayAndBack();
    await expect(recover()).resolves.toEqual({ kind: 'UNVERIFIED' });
  });

  it('reconfirms owner repricing once and recovers only that policy after a lost acknowledgement', async () => {
    const original = { ...offer, premiumMinor: '9007199254740992' };
    const fresh = { ...original, premiumMinor: '9007199254740993' };
    sampleB.quote.mockResolvedValue({ window, offer: original });
    const first = await review(selected.id, original);
    // The portal's final read still agrees. Only the owner sees the increase.
    sampleB.quote
      .mockResolvedValueOnce({ window, offer: original })
      .mockResolvedValue({ window, offer: fresh });
    const changed = await portal.confirmInsuranceSimulation(
      session,
      assetId,
      selected.id,
      first.confirmation,
      'CONFIRM',
    );
    expect(changed).toMatchObject({
      kind: 'CHANGED',
      replacement: { kind: 'COMPARISON', quote: { window, offers: { sampleB: fresh } } },
    });
    expect(posts).toMatchObject([{ status: 422, body: { operation: 'RENEWAL_SIMULATION' } }]);
    expectNotDisclosed(changed, [first.binding, first.confirmation, sampleB.adapterId]);
    const { replacement } = z
      .object({ replacement: z.object({ tokens: z.object({ sampleB: z.string() }) }) })
      .parse(changed);
    expect(replacement.tokens.sampleB).not.toBe(first.token);
    const reviewed = await portal.reviewInsuranceQuote(
      session,
      assetId,
      selected.id,
      replacement.tokens.sampleB,
    );
    expect(reviewed).toMatchObject({ kind: 'REVIEWED', ...terms, offer: fresh });
    const { confirmation, recoveryReference } = z
      .object({ confirmation: z.string(), recoveryReference: z.string() })
      .parse(reviewed);
    expect(posts).toHaveLength(1);
    expectDispatches(0);

    jest
      .spyOn(attempts, 'updateMany')
      .mockRejectedValueOnce(new Error('receipt write interrupted'));
    await expect(
      portal.confirmInsuranceSimulation(session, assetId, selected.id, confirmation, 'CONFIRM'),
    ).resolves.toEqual({ kind: 'RETRY', confirmation });
    expectDispatches(1);
    expect(posts[1]?.key).not.toBe(posts[0]?.key);
    await expect(status(recoveryReference, sibling.id)).resolves.toBeUndefined();
    const recovered = await status(recoveryReference);
    expect(recovered).toEqual({ ...simulated, offer: fresh });
    expect(posts.slice(1)).toMatchObject([
      { body: { operation: 'RENEWAL_SIMULATION', selection: { offer: fresh } } },
      {
        key: posts[1]?.key,
        status: 200,
        body: { operation: 'RENEWAL_STATUS', selection: { offer: fresh } },
      },
    ]);

    jest.setSystemTime(new Date(window.validFrom));
    const successor = {
      ...selected,
      id: 'INS-SEED-0007',
      policyNumber: 'SEED-POL-0007',
      validFrom: new Date(window.validFrom),
      validTo: new Date(window.validTo),
      premiumMinor: BigInt(fresh.premiumMinor),
    };
    policies.unshift(successor);
    const { policyLookup } = z.object({ policyLookup: z.string() }).parse(recovered);
    await expect(
      portal.fetchReceiptPolicies(session, assetId, sibling.id, policyLookup),
    ).resolves.toBeUndefined();
    await expect(
      portal.fetchReceiptPolicies(session, assetId, selected.id, policyLookup),
    ).resolves.toMatchObject({
      kind: 'POLICIES',
      policies: [
        {
          policyNumber: successor.policyNumber,
          period: { kind: 'EXACT' },
          verificationRefresh: { policyId: successor.id },
        },
      ],
    });
    expectDispatches(1, 1);
  });

  it('keeps the original status reference when prices change after provider dispatch', async () => {
    const { confirmation, recoveryReference } = await review();
    const simulate = sampleB.simulate.getMockImplementation()!;
    sampleB.simulate.mockImplementationOnce(async (key) => {
      const receipt = await simulate(key);
      sampleB.quote.mockResolvedValue({
        window,
        offer: { ...offer, deductibleMinor: '9007199254740993' },
      });
      return receipt;
    });
    await expect(
      portal.confirmInsuranceSimulation(session, assetId, selected.id, confirmation, 'CONFIRM'),
    ).resolves.toEqual({ kind: 'RETRY', confirmation });
    expect(posts).toMatchObject([{ status: 422 }]);
    expectNotDisclosed(replies.at(-1), ['RENEWAL_REPRICED_BEFORE_CLAIM', '9007199254740993']);
    await expect(status(recoveryReference)).resolves.toEqual(simulated);
    expect(posts[1]).toMatchObject({
      key: posts[0]?.key,
      body: { operation: 'RENEWAL_STATUS', selection: { offer } },
    });
    expectDispatches(1, 1);
  });

  it('requires a new review for a one-rial increase beyond safe integer precision', async () => {
    const original = { ...offer, premiumMinor: '9007199254740992' };
    sampleB.quote.mockResolvedValue({ window, offer: original });
    const { confirmation } = await review(selected.id, original);
    const fresh = { ...offer, premiumMinor: (BigInt(original.premiumMinor) + 1n).toString() };
    sampleB.quote.mockResolvedValue({ window, offer: fresh });
    await expect(confirm(confirmation)).resolves.toEqual({
      kind: 'CHANGED',
      repricing: {
        sample: terms.sample,
        original: {
          premiumMinor: original.premiumMinor,
          deductibleMinor: original.deductibleMinor,
        },
        fresh: { premiumMinor: fresh.premiumMinor, deductibleMinor: fresh.deductibleMinor },
      },
      restartToken: expect.any(String),
    });
    expect(posts).toHaveLength(0);
    expectDispatches(0);
  });

  it('refuses other tenants, roles, actors, CSRF sessions, status-only references and expired forms', async () => {
    const { confirmation, recoveryReference } = await review();
    const calls = jest.mocked(globalThis.fetch).mock.calls.length;
    for (const actor of [
      { ...portalSession('ORG_2'), csrfToken: session.csrfToken },
      { ...portalSession(session.organizationId, 'DRIVER'), csrfToken: session.csrfToken },
      { ...session, subject: 'USR_2' },
      { ...session, csrfToken: randomUUID() },
    ]) {
      await expect(
        portal.confirmInsuranceSimulation(actor, assetId, selected.id, confirmation),
      ).resolves.toBeUndefined();
    }
    await expect(confirm(recoveryReference)).resolves.toBeUndefined();
    jest.setSystemTime(now.getTime() + (env.WEB_SESSION_MAX_AGE_SECONDS + 1) * 1000);
    await expect(confirm(confirmation)).resolves.toBeUndefined();
    expect(globalThis.fetch).toHaveBeenCalledTimes(calls);
    expectDispatches(0);
  });
});
