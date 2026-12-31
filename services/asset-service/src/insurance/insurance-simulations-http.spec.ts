import { createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Logger, VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AllExceptionsFilter, getContext, RolesGuard, runWithContext } from '@rasta/nest-common';
import { ERROR_CODES } from '@rasta/contracts';
import { insuranceComparisonSchema } from '@rasta/contracts/dist/common/insurance-quotes';
import { expectNotDisclosed } from '@rasta/testing';
import * as policyWire from '../../../../packages/contracts/testing/insurance-policy.json';
import {
  attemptDelegate,
  recoveryHistory,
  recoveryHistorySize,
} from '../../test/insurance-attempt-store';
import { recordTestContext } from '../../test/record-context';
import { AssetController } from '../asset/asset.controller';
import { AssetRepository } from '../asset/asset.repository';
import { AssetService } from '../asset/asset.service';
import { hashRequest, IdempotencyStore } from '../asset/idempotency';
import { assetEnvSchema } from '../config/env';
import { IN_FLIGHT_WAIT_MS } from '../config/operation-budgets';
import { ClaimService } from './claim.service';
import { LocalFixtureAcknowledgements } from './fixture-acknowledgements';
import * as renewalWire from './insurance-renewal-receipt.fixture.json';
import type { LocalInsuranceQuoteAdapters } from './insurance-quote-comparison';
import {
  fixtureOffers as offers,
  fixtureSaleWindow,
  insuranceQuoteResponseSchema,
} from './insurance-quotes';
import { createInsuranceService, InsuranceService } from './insurance.service';
import { NewSaleAttemptStore, recoveryTag } from './new-sale-attempt-store';
import {
  FixtureNewSaleProvider,
  InMemoryFixtureAcknowledgements,
  type FixtureDispatchScenario,
  type NewSaleProvider,
} from './new-sale-issuance';
import { countsForCurrentOwner, DEFAULT_TRANSFER_INSURANCE_POLICY } from './ownership';
import {
  simulationResponseSchema,
  type RenewalIssuanceProvider,
  type SimulationRequest,
} from './renewal-issuance';

const assetId = 'AST_01J00000000000000000000000';
const path = `/v1/assets/${assetId}/insurance-simulations`;
const key = 'sample-simulation-key';
const now = new Date('2028-02-28T15:00:00Z');
const window = fixtureSaleWindow(now);
const selection = { kind: 'REVIEWED', sample: 'sampleA', window, offer: offers.sampleA } as const;
const overlappingPolicy = {
  organizationId: 'org-a',
  assetId,
  ownershipGeneration: 0,
  deletedAt: null,
  status: 'ACTIVE',
  coverage: window.coverage,
  validFrom: new Date(window.validFrom),
  validTo: new Date(window.validTo),
};
const enabled = assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(
  '{"provinceId":"sample","modules":["insurance"]}',
);

function expectedProof(token: string, reference: string, body: SimulationRequest): string {
  if (!('selection' in body)) throw new Error('Expected a reviewed selection');
  const { sample, window, offer } = body.selection;
  return createHmac('sha256', token)
    .update(
      JSON.stringify([
        'rasta:insurance-simulation:v1',
        'org-a',
        assetId,
        key,
        reference,
        sample,
        window.coverage,
        window.validFrom,
        window.validTo,
        offer.currency,
        offer.premiumMinor,
        offer.deductibleMinor,
        ...('coverageOverlap' in body.selection && body.selection.coverageOverlap
          ? [body.selection.coverageOverlap]
          : []),
        ...('adapterBinding' in body.selection && body.selection.adapterBinding
          ? [body.selection.adapterBinding]
          : []),
        ...('ownershipBinding' in body ? [body.renewalPolicyId, body.ownershipBinding] : []),
      ]),
    )
    .digest('base64url');
}

describe('POST insurance-simulations', () => {
  let app: INestApplication;
  let insurance: InsuranceService;
  let attempts: ReturnType<typeof attemptDelegate>;
  let salePolicies: (typeof overlappingPolicy)[];
  const findFirst = jest.fn();
  const writePolicy = jest.fn();
  const publish = jest.fn();
  const transaction = jest.fn();
  const repository = {
    get client() {
      return {
        asset: { findFirst },
        idempotencyKey: attempts,
        insurancePolicy: { create: writePolicy },
        outboxMessage: { create: publish },
      };
    },
    transaction,
    enqueueEvent: publish,
  } as unknown as AssetRepository;
  const { simulate: recordReply, lookup: readReply } = FixtureNewSaleProvider.prototype;
  const lookup = jest.spyOn(FixtureNewSaleProvider.prototype, 'lookup');
  const simulate = jest.spyOn(FixtureNewSaleProvider.prototype, 'simulate');
  const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

  function service(
    profile: typeof enabled,
    fixture?: Parameters<typeof createInsuranceService>[3],
    providers: {
      newSale?: NewSaleProvider;
      renewal?: RenewalIssuanceProvider;
      quotes?: LocalInsuranceQuoteAdapters;
    } = {},
  ): InsuranceService {
    return createInsuranceService(
      repository,
      {
        policyCountsForCurrentOwner: (
          generation: number,
          row: Parameters<typeof countsForCurrentOwner>[0],
        ) => countsForCurrentOwner(row, generation, DEFAULT_TRANSFER_INSURANCE_POLICY),
      } as unknown as AssetService,
      {
        EXPIRY_WARNING_DAYS: 30,
        RASTA_PROVINCE_PROFILE: profile,
      },
      fixture,
      providers.newSale,
      providers.renewal,
      providers.quotes,
    );
  }

  function post(): request.Test {
    return request(app.getHttpServer()).post(path).set('Idempotency-Key', key);
  }

  async function start(instance: InsuranceService): Promise<void> {
    insurance = instance;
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

  async function restart(instance: InsuranceService): Promise<void> {
    await app.close();
    await start(instance);
  }

  async function seedHistory(
    endpoint: Parameters<typeof recoveryHistory>[1],
    prefix?: string,
  ): Promise<void> {
    const data = recoveryHistory('org-a', endpoint, prefix);
    await expect(attempts.createMany({ data })).resolves.toEqual({ count: data.length });
    jest.mocked(attempts.createMany).mockClear();
  }

  beforeEach(async () => {
    jest.clearAllMocks();
    simulate.mockReset().mockImplementation(recordReply);
    lookup.mockReset().mockImplementation(readReply);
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
    salePolicies = [];
    findFirst.mockImplementation(({ where }) =>
      where.organizationId === 'org-a' && where.id === assetId && where.deletedAt === null
        ? {
            organizationId: 'org-a',
            status: 'ACTIVE',
            ownershipGeneration: 0,
            transfers: [],
            policies: salePolicies,
          }
        : null,
    );
    attempts = attemptDelegate();
    jest.spyOn(attempts, 'count');
    jest.spyOn(attempts, 'findMany');
    jest.spyOn(attempts, 'findFirst');
    jest.spyOn(attempts, 'createMany');
    jest.spyOn(attempts, 'updateMany');
    await start(service(enabled));
  });

  afterEach(async () => {
    await app.close();
    jest.useRealTimers();
    expect(transaction).not.toHaveBeenCalled();
    expect(writePolicy).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  async function checkStatusRecovery(body: SimulationRequest, token: string): Promise<void> {
    const shared = new InMemoryFixtureAcknowledgements('FAIL_FIRST_LOOKUP_AFTER_ACCEPTANCE');
    const acknowledge = jest.spyOn(shared, 'recordIfAbsent');
    const provider = new FixtureNewSaleProvider(shared, 'LOSE_REPLY_AFTER_ACCEPTANCE');
    const renewal = 'ownershipBinding' in body;
    await restart(
      service(enabled, undefined, renewal ? { renewal: provider } : { newSale: provider }),
    );
    const recordPolicy = jest.spyOn(insurance, 'recordPolicy');
    const operation = renewal ? 'RENEWAL_STATUS' : 'NEW_SALE_STATUS';
    const status = { ...body, operation };
    const caller = (): request.Test => post().set('Authorization', `Bearer ${token}`);
    const uncertain = { status: 'UNVERIFIED' };
    await caller().send(body).expect(200, uncertain);
    expect(acknowledge).toHaveBeenCalledTimes(1);
    const [original] = acknowledge.mock.calls[0]!;
    const reference = `SIM-${original.reference}`;
    const receiptProof = expectedProof(token, reference, body);
    expect(simulate.mock.calls).toEqual([[original.binding]]);
    expect(lookup).not.toHaveBeenCalled();

    async function denyForeignAccess(): Promise<void> {
      const denied = [
        await post().send(status).expect(401),
        await caller().set('test-role', 'DRIVER').send(status).expect(403),
        await caller().set('test-org', 'org-b').send(status).expect(404),
        await caller()
          .set('test-user', 'another')
          .send(status)
          .expect(renewal ? 404 : 409),
      ];
      for (const response of denied) {
        expect(response.text).not.toContain(original.reference);
        expect(response.text).not.toContain(receiptProof);
        if (renewal) expect(response.text).not.toContain(body.ownershipBinding);
      }
    }

    await denyForeignAccess();
    expect(lookup).not.toHaveBeenCalled();
    await caller().send(status).expect(200, uncertain);
    expect(lookup.mock.calls).toEqual([[original.binding]]);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ operation, status: 'UNVERIFIED', userId: 'user-sample' }),
    );
    expect(attempts.updateMany).toHaveBeenCalledTimes(1);
    expect(attempts.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ responseBody: { status: 'TIMED_OUT' } }),
      }),
    );

    const receipt = { status: 'SIMULATED', reference, receiptProof };
    await caller().send(status).expect('Cache-Control', 'private, no-store').expect(200, receipt);
    expect(lookup).toHaveBeenCalledTimes(2);
    await denyForeignAccess();
    await caller().send(status).expect(200, receipt);
    await caller().send(body).expect(200, receipt);
    expect(lookup.mock.calls).toEqual([[original.binding], [original.binding]]);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(recordPolicy).not.toHaveBeenCalled();
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(attempts.updateMany).toHaveBeenCalledTimes(2);
    expect(attempts.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ responseBody: { status: 'SIMULATED', reference } }),
      }),
    );
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        operation,
        status: 'SIMULATED',
        organizationId: 'org-a',
        userId: 'user-sample',
      }),
    );
    const logs = JSON.stringify(audit.mock.calls);
    expect(logs).not.toContain(original.reference);
    expect(logs).not.toContain(receiptProof);
    expect(logs).not.toContain(token);
    if (renewal) expect(logs).not.toContain(body.ownershipBinding);
  }

  it('recovers one bound new-sale receipt only by status after disconnect and a lookup outage', async () => {
    await checkStatusRecovery({ selection, receipt: 'BOUND_V1' }, 'sample-credential');
  });

  it('keeps the reviewed overlap bound through disconnect and status recovery', async () => {
    salePolicies = [overlappingPolicy];
    const disclosed = {
      selection: { ...selection, coverageOverlap: true },
      receipt: 'BOUND_V1',
    } as const;
    await checkStatusRecovery(disclosed, 'sample-credential');
    salePolicies = [];
    jest.setSystemTime(new Date(window.validFrom));
    const compare = jest.spyOn(insurance, 'compareQuotes');
    const replay = await authorized().send(disclosed).expect(200);
    expect(replay.body).toMatchObject({ status: 'SIMULATED' });
    await authorized()
      .send({ ...disclosed, operation: 'NEW_SALE_STATUS' })
      .expect(200, replay.body);
    await authorized().send(statusRequest).expect(409);
    expect(compare).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  async function checkLocalRecovery(body: SimulationRequest, token: string): Promise<void> {
    const directory = await mkdtemp(join(process.cwd(), '.insurance-test-'));
    const snapshot = join(directory, 'acknowledgements.json');
    const renewal = 'ownershipBinding' in body;
    const operation = renewal ? 'RENEWAL_STATUS' : 'NEW_SALE_STATUS';
    const status = { ...body, operation };
    const caller = (): request.Test => post().set('Authorization', 'Bearer ' + token);
    const uncertain = { status: 'UNVERIFIED' };
    try {
      await restart(service(enabled, { directory, scenario: 'LOSE_REPLY_AFTER_ACCEPTANCE' }));
      await caller().send(body).expect(200, uncertain);
      const raw = await readFile(snapshot, 'utf8');
      expect(simulate).toHaveBeenCalledTimes(1);
      const [binding] = simulate.mock.calls[0]!;
      const evidence = await new LocalFixtureAcknowledgements(directory).lookup(binding);
      if (!evidence) throw new Error('Missing fixture acknowledgement');
      const accepted = evidence.reference;
      const reference = 'SIM-' + accepted;
      const receiptProof = expectedProof(token, reference, body);
      const receipt = { status: 'SIMULATED', reference, receiptProof };

      // Only the attempt delegate and private directory survive replacement.
      await restart(service(enabled));
      await caller().send(status).expect(200, uncertain);

      // Neither a valid unrelated reply nor a misplaced copy can confirm this request.
      const foreign = await mkdtemp(join(directory, 'foreign-'));
      await new LocalFixtureAcknowledgements(foreign).recordIfAbsent({
        source: 'FIXTURE',
        binding: hashRequest({ organizationId: 'org-b', key }),
        reference: randomUUID(),
      });
      await restart(service(enabled, { directory: foreign }));
      await caller().send(status).expect(200, uncertain);
      await writeFile(join(foreign, 'acknowledgements.json'), raw);
      await caller().send(status).expect(200, uncertain);

      await restart(service(enabled, { directory }));
      await caller().send(body).expect(200, uncertain);
      await caller().set('test-role', 'DRIVER').send(status).expect(403);
      await caller().set('test-org', 'org-b').send(status).expect(404);
      await caller()
        .set('test-user', 'another')
        .send(status)
        .expect(renewal ? 404 : 409);
      expect(lookup).toHaveBeenCalledTimes(3);

      // A structurally valid but altered reference cannot complete the attempt.
      const damaged = raw.replace(accepted, randomUUID());
      await writeFile(snapshot, damaged);
      await caller().send(status).expect(200, uncertain);
      expect(await readFile(snapshot, 'utf8')).toBe(damaged);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      await writeFile(snapshot, raw);
      await caller().send(status).expect('Cache-Control', 'private, no-store').expect(200, receipt);
      await caller().send(body).expect(200, receipt);
      await caller().send(status).expect(200, receipt);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(5);
      for (const call of lookup.mock.calls) expect(call).toEqual([binding]);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(2);
      const logs = JSON.stringify(audit.mock.calls);
      for (const value of [directory, accepted, receiptProof, token]) {
        expect(logs).not.toContain(value);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  it('recovers the original bound sale from private evidence after rebuilding the app', async () => {
    await checkLocalRecovery({ selection, receipt: 'BOUND_V1' }, 'sample-credential');
  });

  async function checkInterruptedCompletion(body: SimulationRequest, token: string): Promise<void> {
    const directory = await mkdtemp(join(process.cwd(), '.insurance-test-'));
    const snapshot = join(directory, 'acknowledgements.json');
    const renewal = 'ownershipBinding' in body;
    const operation = renewal ? 'RENEWAL_STATUS' : 'NEW_SALE_STATUS';
    const status = { ...body, operation };
    const caller = (): request.Test => post().set('Authorization', `Bearer ${token}`);
    const uncertain = { status: 'UNVERIFIED' };
    const finish = jest.spyOn(NewSaleAttemptStore.prototype, 'finish');
    const conflicting = { status: 'SIMULATED', reference: `SIM-${randomUUID()}` } as const;
    let staleWrite: (() => Promise<boolean>) | undefined;
    try {
      await restart(service(enabled, { directory }));
      // Interrupt after a validated reply, before even a timeout seal can be written.
      // Keep the original writer's scope and claim for a conflicting late completion.
      finish.mockImplementationOnce(async function (this: NewSaleAttemptStore, request, claim) {
        const context = getContext();
        staleWrite = () => runWithContext(context, () => this.finish(request, claim, conflicting));
        throw new Error('Interrupted attempt completion');
      });
      const failed = await caller().send(body).expect(500);
      expect(simulate).toHaveBeenCalledTimes(1);
      const [binding] = simulate.mock.calls[0]!;
      const evidence = await new LocalFixtureAcknowledgements(directory).lookup(binding);
      if (!evidence || !staleWrite) throw new Error('Missing interrupted acknowledgement');
      const reference = `SIM-${evidence.reference}`;
      const outcome = { status: 'SIMULATED', reference };
      const receipt = { ...outcome, receiptProof: expectedProof(token, reference, body) };
      expect(finish).toHaveBeenCalledTimes(1);
      expect(finish.mock.calls[0]![2]).toEqual(outcome);
      expect(attempts.updateMany).not.toHaveBeenCalled();

      await restart(service(enabled, { directory }));
      await caller().set('test-role', 'DRIVER').send(status).expect(403);
      await caller().set('test-org', 'org-b').send(status).expect(404);
      await caller()
        .set('test-user', 'another')
        .send(status)
        .expect(renewal ? 404 : 409);
      await caller().send(body).expect(200, uncertain);
      expect(lookup).not.toHaveBeenCalled();

      const raw = await readFile(snapshot, 'utf8');
      await writeFile(snapshot, raw.replace(evidence.reference, randomUUID()));
      await caller()
        .send(status)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, uncertain);
      expect(attempts.updateMany).not.toHaveBeenCalled();
      await writeFile(snapshot, raw);
      await caller().send(status).expect('Cache-Control', 'private, no-store').expect(200, receipt);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      await expect(staleWrite()).resolves.toBe(false);
      expect(attempts.updateMany).toHaveBeenCalledTimes(2);
      const originalClaim = expect.objectContaining({
        organizationId: 'org-a',
        key: hashRequest({ organizationId: 'org-a', key }),
        requestHash: binding,
        claimToken: finish.mock.calls[0]![1],
        state: 'IN_PROGRESS',
      });
      expect(attempts.updateMany).toHaveBeenNthCalledWith(1, {
        where: originalClaim,
        data: expect.objectContaining({ responseBody: outcome }),
      });
      expect(attempts.updateMany).toHaveBeenNthCalledWith(2, {
        where: originalClaim,
        data: expect.objectContaining({ responseBody: conflicting }),
      });

      await restart(service(enabled));
      await caller().send(status).expect(200, receipt);
      await caller().send(body).expect(200, receipt);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls).toEqual([[binding], [binding]]);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ operation, status: 'SIMULATED', organizationId: 'org-a' }),
      );
      const disclosures = JSON.stringify([failed.body, audit.mock.calls]);
      if (renewal) expect(disclosures).not.toContain(body.ownershipBinding);
      for (const value of [directory, evidence.reference, receipt.receiptProof, token, binding]) {
        expect(disclosures).not.toContain(value);
      }
    } finally {
      finish.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  }

  it('recovers an acknowledged sale left in progress and fences its stale writer', async () => {
    await checkInterruptedCompletion({ selection, receipt: 'BOUND_V1' }, 'sample-credential');
  });

  describe('bound renewal', () => {
    const renewalPolicyId = 'INS_01J0000000000000000000000A';
    const token = 'fixture-caller';
    const asset = {
      organizationId: 'org-a',
      status: 'ACTIVE',
      ownershipGeneration: 7,
      transfers: Array.from({ length: 7 }, (_, index) => ({ id: `private-transfer-${index}` })),
      policies: [
        {
          id: renewalPolicyId,
          assetId,
          organizationId: 'org-a',
          ownershipGeneration: 7,
          insurerName: 'بیمه نمونه',
          policyNumber: 'SEED-POL-0001',
          status: 'ACTIVE',
          coverage: 'THIRD_PARTY',
          deletedAt: null,
          validFrom: new Date('2027-03-01T00:00:00Z'),
          validTo: new Date('2028-03-01T00:00:00Z'),
        },
      ],
    };
    const returned = {
      ...asset,
      ownershipGeneration: 9,
      transfers: [...asset.transfers, { id: 'moved' }, { id: 'returned' }],
    };
    const expiredPolicies = asset.policies.map((policy) => ({ ...policy, status: 'EXPIRED' }));
    const quotePath = `/v1/assets/${assetId}/insurance-quotes`;
    const submit = () => post().set('Authorization', `Bearer ${token}`);
    const recovery = { operation: 'RENEWAL_RECOVERY', receipt: 'BOUND_V1', renewalPolicyId };
    const recover = (nonce = randomUUID()) => submit().set('Idempotency-Key', nonce);

    async function review(sample: keyof typeof offers = 'sampleA') {
      findFirst.mockImplementation(({ where }) =>
        where.organizationId === asset.organizationId &&
        where.id === assetId &&
        where.deletedAt === null
          ? asset
          : null,
      );
      const response = await request(app.getHttpServer())
        .get(quotePath)
        .set('Authorization', `Bearer ${token}`)
        .query({ renewalPolicyId, bindOwnership: 'true' })
        .expect(200);
      const quote = insuranceQuoteResponseSchema.parse(response.body);
      const offer = quote.offers[sample];
      if (!quote.ownershipBinding || offer.status !== 'AVAILABLE') {
        throw new Error('Missing bound renewal offer');
      }
      expect(quote.ownershipBinding).toMatch(/^[\w-]{43}$/);
      expect(response.body).not.toHaveProperty('ownershipGeneration');
      expect(response.body).not.toHaveProperty('saleBindings');
      expect(response.text).not.toContain('private-transfer');
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            transfers: {
              where: { organizationId: 'org-a', assetId },
              select: { id: true },
              orderBy: { id: 'asc' },
            },
          }),
        }),
      );
      return {
        operation: 'RENEWAL_SIMULATION',
        receipt: 'BOUND_V1',
        renewalPolicyId,
        ownershipBinding: quote.ownershipBinding,
        selection: { ...selection, sample, window: quote.window, offer },
      } as const;
    }

    function recoverReview({ ownershipBinding, selection }: Awaited<ReturnType<typeof review>>) {
      return {
        ...recovery,
        operation: 'RENEWAL_REVIEW_RECOVERY',
        review: { ownershipBinding, selection },
      };
    }

    async function loseReceipt() {
      const shared = new InMemoryFixtureAcknowledgements();
      const renewal = new FixtureNewSaleProvider(shared, 'LOSE_REPLY_AFTER_ACCEPTANCE');
      await restart(service(enabled, undefined, { renewal }));
      const body = await review();
      await submit().send(body).expect(200, { status: 'UNVERIFIED' });
      await restart(service(enabled, undefined, { renewal: new FixtureNewSaleProvider(shared) }));
      return body;
    }

    it('replays the portal’s bound receipt after restart, quote withdrawal and bearer rotation', async () => {
      // Only the fixture reference is deterministic. The API computes both proofs.
      const { submissionId, original, rotated } = renewalWire;
      const replies = new InMemoryFixtureAcknowledgements();
      const renewal = new FixtureNewSaleProvider({
        recordIfAbsent: (reply) =>
          replies.recordIfAbsent({ ...reply, reference: original.reference.slice('SIM-'.length) }),
        lookup: (binding) => replies.lookup(binding),
      });
      const offer = {
        ...offers.sampleA,
        premiumMinor: renewalWire.request.selection.offer.premiumMinor,
      };
      const quotes: LocalInsuranceQuoteAdapters = {
        sampleA: { quote: (window) => ({ window, offer }) },
        sampleB: { quote: (window) => ({ window, offer: offers.sampleB }) },
      };
      const call = (bearer = policyWire.rotated.bearer) =>
        post().set('Authorization', `Bearer ${bearer}`).set('Idempotency-Key', submissionId);
      await restart(service(enabled, undefined, { quotes, renewal }));
      const body = await review();
      expect(body).toEqual(renewalWire.request);
      await call(policyWire.original.bearer).send(body).expect(200, original);

      // Keep only the attempt store. Neither a live quote nor a provider reply survives.
      const withdrawn = { quote: () => Promise.reject(new Error('withdrawn')) };
      await restart(service(enabled, undefined, { quotes: { ...quotes, sampleA: withdrawn } }));
      const current = await request(app.getHttpServer())
        .get(quotePath)
        .set('Authorization', `Bearer ${policyWire.rotated.bearer}`)
        .query({ renewalPolicyId, bindOwnership: 'true' })
        .expect(200);
      expect(insuranceQuoteResponseSchema.parse(current.body).offers.sampleA).toEqual({
        status: 'UNAVAILABLE',
      });
      const compare = jest.spyOn(insurance, 'compareQuotes');
      const status = { ...body, operation: 'RENEWAL_STATUS' };
      const unknown = { status: 'UNVERIFIED' };
      await call().set('Idempotency-Key', randomUUID()).send(status).expect(200, unknown);
      await recover().send(recovery).expect(200, unknown);
      await call().send(status).expect('Cache-Control', 'private, no-store').expect(200, rotated);
      expect(rotated.reference).toBe(original.reference);
      expect(rotated.receiptProof).not.toBe(original.receiptProof);
      await call()
        .send({ ...status, selection: { ...body.selection, offer: offers.sampleA } })
        .expect(409);
      await call().set('test-role', 'DRIVER').send(status).expect(403);
      await call().set('test-org', 'org-b').send(status).expect(404);
      await call().set('test-user', 'another').send(status).expect(404);
      const other = 'INS_01J0000000000000000000000B';
      findFirst.mockResolvedValueOnce({
        ...asset,
        policies: [{ ...asset.policies[0], id: other }],
      });
      await call()
        .send({ ...status, renewalPolicyId: other })
        .expect(404);
      findFirst.mockResolvedValueOnce(returned);
      await call().send(status).expect(404);
      jest.setSystemTime(asset.policies[0]!.validTo);
      findFirst.mockResolvedValue({ ...asset, policies: expiredPolicies });
      await call().send(status).expect(200, rotated);
      expect(compare).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      expectNotDisclosed(audit.mock.calls, [
        policyWire.original.bearer,
        policyWire.rotated.bearer,
        submissionId,
        body.ownershipBinding,
        offer.premiumMinor,
        original.reference,
        original.receiptProof,
        rotated.receiptProof,
      ]);
    });

    it('replays a generation-bound renewal at its reviewed local price after withdrawal', async () => {
      const offer = { ...offers.sampleA, premiumMinor: '12000001' };
      const quotes: LocalInsuranceQuoteAdapters = {
        sampleA: { quote: (window) => ({ window, offer }) },
        sampleB: { quote: (window) => ({ window, offer: offers.sampleB }) },
      };
      await restart(service(enabled, undefined, { quotes }));
      const { operation, selection } = await review();
      const body = {
        operation,
        renewalPolicyId,
        selection,
        ownershipGeneration: asset.ownershipGeneration,
      };
      const { body: saved } = await submit().send(body).expect(200);
      expect(saved.status).toBe('SIMULATED');

      const compare = jest
        .spyOn(insurance, 'compareQuotes')
        .mockRejectedValue(new Error('offline'));
      await submit().send(body).expect(200, saved);
      await submit()
        .send({ ...body, operation: 'RENEWAL_STATUS' })
        .expect(200, saved);
      await submit()
        .send({ ...body, selection: { ...selection, offer: offers.sampleA } })
        .expect(409);
      expect(compare).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('refuses renewal recovery across mixed prices without redispatch', async () => {
      let offer = offers.sampleA;
      const quotes: LocalInsuranceQuoteAdapters = {
        sampleA: { quote: (window) => ({ window, offer }) },
        sampleB: { quote: (window) => ({ window, offer: offers.sampleB }) },
      };
      await restart(service(enabled, undefined, { quotes }));
      const original = await review();
      const first = await submit().send(original).expect(200);
      expect(first.body.status).toBe('SIMULATED');
      offer = { ...offer, premiumMinor: '12000001' };
      const changed = await review();
      await submit().send(original).expect(200, first.body);
      await submit().send(changed).expect(409);
      const second = await submit()
        .set('Idempotency-Key', 'second-renewal-key')
        .send(changed)
        .expect(200);
      expect(second.body.status).toBe('SIMULATED');

      await restart(service(enabled, undefined, { quotes }));
      offer = offers.sampleA;
      await submit()
        .set('Idempotency-Key', 'second-renewal-key')
        .send(changed)
        .expect(200, second.body);
      await recover().send(recovery).expect(200, { status: 'UNVERIFIED' });
      // The scoped quote-only sibling has no protected price to authenticate.
      await recover().send(recoverReview(original)).expect(200, { status: 'UNVERIFIED' });
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(lookup).not.toHaveBeenCalled();
      expect(attempts.createMany).toHaveBeenCalledTimes(2);
    });

    it('recovers a unique renewal beyond 1,024 claims without redispatch', async () => {
      await seedHistory('insurance:renewal:fixture:v1');
      const body = await loseReceipt();
      const result = await recover().send(recovery).expect(200);
      expect(result.body).toEqual({
        status: 'RECOVERED',
        reference: expect.stringMatching(/^SIM-/),
        selection: body.selection,
        ownershipBinding: body.ownershipBinding,
        receiptProof: expect.any(String),
      });
      expect(attempts.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: 'org-a',
          endpoint: 'insurance:renewal:fixture:v1',
          key: { gt: expect.any(String) },
        },
        orderBy: { key: 'asc' },
        select: { key: true, requestHash: true, claimToken: true, createdAt: false },
        take: 2,
      });
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    });

    it('recovers the unique reviewed renewal across restart without a browser key or a fresh quote', async () => {
      const body = await loseReceipt();
      const compare = jest.spyOn(insurance, 'compareQuotes');
      const nonce = randomUUID();
      const result = await recover(nonce).send(recovery).expect(200);
      const receipt = simulationResponseSchema.parse(result.body);
      if (receipt.status !== 'RECOVERED') throw new Error('Missing recovered receipt');
      const { sample, window, offer } = body.selection;
      const proof = createHmac('sha256', token)
        .update(
          JSON.stringify([
            'rasta:insurance-renewal-recovery:v1',
            'org-a',
            'user-sample',
            assetId,
            renewalPolicyId,
            nonce,
            receipt.reference,
            body.ownershipBinding,
            sample,
            window.coverage,
            window.validFrom,
            window.validTo,
            offer.currency,
            offer.premiumMinor,
            offer.deductibleMinor,
          ]),
        )
        .digest('base64url');
      expect(receipt).toEqual({
        status: 'RECOVERED',
        reference: expect.stringMatching(/^SIM-/),
        selection: body.selection,
        ownershipBinding: body.ownershipBinding,
        receiptProof: proof,
      });
      expect(result.headers['cache-control']).toContain('no-store');
      expect(result.text).not.toContain(key);
      expect(attempts.findMany).toHaveBeenCalledWith({
        where: { organizationId: 'org-a', endpoint: 'insurance:renewal:fixture:v1' },
        orderBy: { key: 'asc' },
        select: { key: true, requestHash: true, claimToken: true, createdAt: false },
        take: 1,
      });
      await recover(nonce).send(recovery).expect(200, receipt);
      jest.setSystemTime(new Date('2028-03-02T00:00:00Z'));
      const replay = await recover().send(recovery).expect(200);
      expect(replay.body).toEqual({ ...receipt, receiptProof: expect.not.stringMatching(proof) });
      expect(compare).not.toHaveBeenCalled();
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'RENEWAL_RECOVERY', status: 'RECOVERED' }),
      );
      expectNotDisclosed(audit.mock.calls, [
        token,
        proof,
        key,
        body.ownershipBinding,
        receipt.reference,
      ]);
    });

    it('does not expose a pending attempt to another actor, tenant, policy or owner', async () => {
      const body = await loseReceipt();
      await post().send(recovery).expect(401);
      await recover().set('test-role', 'DRIVER').send(recovery).expect(403);
      await recover().set('test-org', 'org-b').send(recovery).expect(404);
      await recover()
        .send({ ...recovery, ownershipBinding: body.ownershipBinding })
        .expect(400);
      await recover()
        .send({ ...recovery, selection: body.selection })
        .expect(400);
      await recover()
        .send({ ...recovery, receipt: undefined })
        .expect(400);
      await recover()
        .send({ ...recovery, renewalPolicyId: 'INS_01J0000000000000000000000B' })
        .expect(404);
      expect(attempts.findMany).not.toHaveBeenCalled();
      await recover()
        .set('test-user', 'another')
        .send(recovery)
        .expect(200, { status: 'UNVERIFIED' });
      findFirst.mockResolvedValueOnce(returned);
      // Q-66 lets the policy follow the vehicle, but the original receipt
      // never follows it. A changed history looks like any missing attempt.
      await recover().send(recovery).expect(200, { status: 'UNVERIFIED' });
      findFirst.mockResolvedValueOnce({
        ...asset,
        transfers: [...asset.transfers.slice(1), { id: 'different-transfer' }],
      });
      await recover().send(recovery).expect(200, { status: 'UNVERIFIED' });
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    });

    it('requires an exact scoped review before reconciling just the matching lost reply', async () => {
      const body = await loseReceipt();
      const target = recoverReview(body);
      const { selection, ownershipBinding } = target.review;
      const { offer, window } = selection;
      const unknown = { status: 'UNVERIFIED' };
      await post().send(target).expect(401);
      await recover().set('test-role', 'DRIVER').send(target).expect(403);
      await recover().set('test-org', 'org-b').send(target).expect(404);
      await recover()
        .send({ ...target, renewalPolicyId: 'INS_01J0000000000000000000000B' })
        .expect(404);
      await recover().query({ operation: 'RENEWAL_SIMULATION' }).send(target).expect(400);
      for (const invalid of [
        { ...target, review: undefined },
        { ...target, receipt: undefined },
        { ...target, organizationId: 'org-b' },
        { ...target, review: { selection } },
        { ...target, review: { ownershipBinding } },
        { ...target, review: { ...target.review, ownershipGeneration: 1 } },
        {
          ...target,
          review: { ownershipBinding, selection: { ...selection, coverageOverlap: true } },
        },
        {
          ...target,
          review: {
            ownershipBinding,
            selection: {
              ...selection,
              window: { ...window, validFrom: '2026-01-01T00:01:00.000Z' },
            },
          },
        },
      ])
        await recover().send(invalid).expect(400);
      expect(attempts.findMany).not.toHaveBeenCalled();
      await recover().set('test-user', 'another').send(target).expect(200, unknown);
      findFirst.mockResolvedValueOnce(returned);
      await recover().send(target).expect(200, unknown);
      await recover()
        .send({ ...target, review: { ownershipBinding: 'x'.repeat(43), selection } })
        .expect(200, unknown);
      for (const altered of [
        { ...selection, sample: 'sampleB' },
        { ...selection, offer: { ...offer, premiumMinor: '9999999999' } },
        { ...selection, offer: { ...offer, deductibleMinor: '12345' } },
      ])
        await recover()
          .send({ ...target, review: { ownershipBinding, selection: altered } })
          .expect(200, unknown);
      expect(lookup).not.toHaveBeenCalled();
      const other = await review('sampleB');
      await submit().set('Idempotency-Key', 'another-review').send(other).expect(200);
      await recover().send(recovery).expect(200, unknown);
      const nonce = randomUUID();
      const result = await recover(nonce).send(target).expect(200);
      const receipt = simulationResponseSchema.parse(result.body);
      if (receipt.status !== 'RECOVERED') throw new Error('Missing reviewed receipt');
      expect(receipt).toMatchObject(target.review);
      await recover(nonce).send(target).expect(200, receipt);
      await recover().send(recovery).expect(200, unknown);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledWith(simulate.mock.calls[0]![0]);
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(attempts.createMany).toHaveBeenCalledTimes(2);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ operation: target.operation, status: 'RECOVERED' }),
      );
      expectNotDisclosed(audit.mock.calls, [
        token,
        nonce,
        receipt.reference,
        receipt.receiptProof,
        ownershipBinding,
        offer.premiumMinor,
      ]);
    });

    it('never chooses between matches on different pages or dispatches when none exists', async () => {
      const body = await review();
      await recover().send(recovery).expect(200, { status: 'UNVERIFIED' });
      expect(attempts.createMany).not.toHaveBeenCalled();
      await seedHistory('insurance:renewal:fixture:v1', '8');
      await loseReceipt();
      await submit().set('Idempotency-Key', 'another-simulation-key').send(body).expect(200);
      await recover().send(recovery).expect(200, { status: 'UNVERIFIED' });
      await recover().send(recovery).expect(200, { status: 'UNVERIFIED' });
      await recover().send(recoverReview(body)).expect(200, { status: 'UNVERIFIED' });
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(attempts.createMany).toHaveBeenCalledTimes(2);
    });

    it('binds explicit renewal choices to the complete sealed set, policy and current owner', async () => {
      const body = await review();
      const target = recoverReview(body);
      const list = { ...target, includeChoices: true };
      const unknown = { status: 'UNVERIFIED' };
      const references: string[] = [];
      for (const seconds of [0, 1]) {
        jest.setSystemTime(new Date(now.getTime() + seconds * 1000));
        const reply = await recover().send(body).expect(200);
        const receipt = simulationResponseSchema.parse(reply.body);
        if (receipt.status !== 'SIMULATED') throw new Error('Missing receipt');
        references.push(receipt.reference);
      }
      await recover().send(target).expect(200, unknown);
      const reply = await recover()
        .send(list)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      const listing = simulationResponseSchema.parse(reply.body);
      if (listing.status !== 'CHOICES') throw new Error('Missing renewal choices');
      expect(new Set(listing.choices).size).toBe(2);
      expectNotDisclosed(reply.body, [...references, body.ownershipBinding]);
      for (const [index, choice] of listing.choices.entries()) {
        expect(choice).toMatch(/^rc1_[a-f0-9]{64}$/);
        const result = await recover()
          .send({ ...target, choice })
          .expect(200);
        expect(result.body).toEqual({
          status: 'RECOVERED',
          reference: references[index],
          ...target.review,
          receiptProof: expect.any(String),
        });
      }
      const select = { ...target, choice: listing.choices[0] };
      await post().send(select).expect(401);
      await recover().set('test-role', 'DRIVER').send(select).expect(403);
      await recover().set('test-org', 'org-b').send(select).expect(404);
      await recover().set('test-user', 'another').send(select).expect(200, unknown);
      await recover()
        .send({ ...select, renewalPolicyId: 'INS_01J0000000000000000000000B' })
        .expect(404);
      await recover()
        .send({ ...target, choice: 'rc1_' + '0'.repeat(64) })
        .expect(200, unknown);
      const exact = {
        ...target.review,
        attemptReference: hashRequest({ organizationId: 'org-a', key }),
      };
      for (const invalid of [
        { ...select, includeChoices: true },
        { ...select, review: exact },
        { ...list, review: exact },
        { ...select, choice: 'sc1_' + '0'.repeat(64) },
        { ...select, choice: key },
        { ...body, choice: select.choice },
        { ...recovery, includeChoices: true },
        { ...recovery, choice: select.choice },
      ])
        await recover().send(invalid).expect(400);
      findFirst.mockResolvedValueOnce(returned);
      await recover().send(select).expect(200, unknown);
      findFirst.mockResolvedValueOnce(asset).mockResolvedValueOnce(returned);
      await recover().send(select).expect(404);
      // Neither a smaller candidate set nor a newly sealed sibling can authorize the old choice.
      jest.mocked(attempts.count).mockResolvedValueOnce(1).mockResolvedValueOnce(1);
      await recover().send(select).expect(200, unknown);
      await recover().send(body).expect(200);
      await recover().send(select).expect(200, unknown);
      jest.mocked(attempts.count).mockResolvedValueOnce(2).mockResolvedValueOnce(2);
      await recover().send(list).expect(200, unknown);
      expect(simulate).toHaveBeenCalledTimes(3);
      expect(lookup).not.toHaveBeenCalled();
      expect(attempts.createMany).toHaveBeenCalledTimes(3);
      expect(attempts.updateMany).toHaveBeenCalledTimes(3);
      expectNotDisclosed(audit.mock.calls, [
        ...listing.choices,
        ...references,
        body.ownershipBinding,
      ]);
    });

    it('lists only sealed renewals beside one timeout without lookup, replay or disclosure', async () => {
      const body = await loseReceipt();
      const target = recoverReview(body);
      const list = { ...target, includeChoices: true, savedOnly: true };
      const unknown = { status: 'UNVERIFIED' };
      await recover().send(list).expect(200, unknown);
      jest.setSystemTime(new Date(now.getTime() + 1000));
      const saved = simulationResponseSchema.parse((await recover().send(body).expect(200)).body);
      if (saved.status !== 'SIMULATED') throw new Error('Missing sealed sibling');
      await post().send(list).expect(401);
      await recover().set('test-role', 'DRIVER').send(list).expect(403);
      await recover().set('test-org', 'org-b').send(list).expect(404);
      await recover().set('test-user', 'another').send(list).expect(200, unknown);
      const reply = await recover()
        .send(list)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      const listing = simulationResponseSchema.parse(reply.body);
      if (listing.status !== 'CHOICES') throw new Error('Missing saved renewal choices');
      expect(listing).toEqual({
        status: 'CHOICES',
        choices: [expect.stringMatching(/^rc1_/)],
        unresolved: true,
        choicesProof: expect.any(String),
      });
      expectNotDisclosed(reply.body, [
        saved.reference,
        body.ownershipBinding,
        body.selection.offer.premiumMinor,
        body.selection.offer.deductibleMinor,
      ]);
      const choice = listing.choices[0];
      for (const invalid of [
        { ...target, savedOnly: true },
        { ...list, reconcileUnresolved: true },
        { ...list, savedOnly: false },
        { ...list, choice },
        {
          ...list,
          review: {
            ...target.review,
            attemptReference: hashRequest({ organizationId: 'org-a', key }),
          },
        },
        { ...recovery, savedOnly: true },
        { ...body, savedOnly: true },
      ])
        await recover().send(invalid).expect(400);
      const selected = { ...target, savedOnly: true, choice };
      await recover()
        .send({ ...target, choice })
        .expect(200, unknown);
      const { selection } = target.review;
      for (const offer of [
        { ...selection.offer, premiumMinor: '9999999999' },
        { ...selection.offer, deductibleMinor: '12345' },
      ])
        await recover()
          .send({ ...selected, review: { ...target.review, selection: { ...selection, offer } } })
          .expect(200, unknown);
      findFirst.mockResolvedValueOnce(returned);
      await recover().send(selected).expect(200, unknown);
      const result = await recover().send(selected).expect(200);
      expect(result.body).toEqual({
        status: 'RECOVERED',
        reference: saved.reference,
        ...target.review,
        receiptProof: expect.any(String),
      });
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(attempts.createMany).toHaveBeenCalledTimes(2);
      expect(attempts.updateMany).toHaveBeenCalledTimes(2);
      expectNotDisclosed(audit.mock.calls, [
        ...listing.choices,
        saved.reference,
        body.ownershipBinding,
      ]);
    });

    it('reconciles one timed-out renewal only for the explicit, scoped group lookup', async () => {
      const body = await loseReceipt();
      const target = recoverReview(body);
      const group = { ...target, includeChoices: true, reconcileUnresolved: true };
      const unknown = { status: 'UNVERIFIED' };
      await recover().send(group).expect(200, unknown);
      jest.setSystemTime(new Date(now.getTime() + 1000));
      const saved = simulationResponseSchema.parse((await recover().send(body).expect(200)).body);
      if (saved.status !== 'SIMULATED') throw new Error('Missing sealed sibling');
      const [binding] = simulate.mock.calls[0]!;
      await post().send(group).expect(401);
      await recover().set('test-role', 'DRIVER').send(group).expect(403);
      await recover().set('test-org', 'org-b').send(group).expect(404);
      await recover().set('test-user', 'another').send(group).expect(200, unknown);
      for (const invalid of [
        { ...target, reconcileUnresolved: true },
        { ...group, reconcileUnresolved: false },
        { ...group, choice: 'rc1_' + '0'.repeat(64) },
        {
          ...group,
          review: {
            ...target.review,
            attemptReference: hashRequest({ organizationId: 'org-a', key }),
          },
        },
        { ...recovery, reconcileUnresolved: true },
        { ...body, reconcileUnresolved: true },
      ])
        await recover().send(invalid).expect(400);
      expect(lookup).not.toHaveBeenCalled();
      const savedOnly = { ...target, includeChoices: true, savedOnly: true };
      const before = simulationResponseSchema.parse(
        (await recover().send(savedOnly).expect(200)).body,
      );
      if (before.status !== 'CHOICES') throw new Error('Missing saved renewal list');
      expect(before).toMatchObject({ unresolved: true, choices: [expect.any(String)] });
      lookup.mockRejectedValueOnce(new Error('private lookup outage'));
      await recover().send(group).expect(200, unknown);
      lookup.mockResolvedValueOnce({
        binding: simulate.mock.calls[1]![0],
        reference: randomUUID(),
      });
      await recover().send(group).expect(200, unknown);
      expect(attempts.updateMany).toHaveBeenCalledTimes(2);
      const reply = await recover()
        .send(group)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      const list = simulationResponseSchema.parse(reply.body);
      if (list.status !== 'CHOICES') throw new Error('Missing complete renewal choices');
      expect(new Set(list.choices).size).toBe(2);
      // Reconciliation changes the set, even though the saved receipt still exists.
      await recover()
        .send({ ...target, savedOnly: true, choice: before.choices[0] })
        .expect(200, unknown);
      const fresh = simulationResponseSchema.parse(
        (await recover().send(savedOnly).expect(200)).body,
      );
      if (fresh.status !== 'CHOICES') throw new Error('Missing refreshed saved renewal list');
      expect(fresh).toMatchObject({
        unresolved: false,
        choices: [expect.any(String), expect.any(String)],
      });
      await recover()
        .send({ ...target, choice: fresh.choices[0] })
        .expect(200, unknown);
      const replay = await recover().send(group).expect(200);
      expect(replay.body).toMatchObject({ status: 'CHOICES', choices: list.choices });
      const resolved = await submit()
        .send({ ...body, operation: 'RENEWAL_STATUS' })
        .expect(200);
      const receipt = simulationResponseSchema.parse(resolved.body);
      if (receipt.status !== 'SIMULATED') throw new Error('Missing reconciled receipt');
      expect(receipt.reference).not.toBe(saved.reference);
      for (const [index, choice] of list.choices.entries()) {
        const selected = await recover()
          .send({ ...target, choice })
          .expect(200);
        expect(selected.body).toEqual({
          status: 'RECOVERED',
          reference: [receipt.reference, saved.reference][index],
          ...target.review,
          receiptProof: expect.any(String),
        });
      }
      expect(lookup.mock.calls).toEqual([[binding], [binding], [binding]]);
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(attempts.createMany).toHaveBeenCalledTimes(2);
      expect(attempts.updateMany).toHaveBeenCalledTimes(3);
      const hidden = [key, binding, saved.reference, receipt.reference, body.ownershipBinding];
      expectNotDisclosed(reply.body, hidden);
      expectNotDisclosed(audit.mock.calls, [...hidden, ...list.choices, 'private lookup outage']);
    });

    it('withholds the whole group on transfer during lookup without sealing the lost reply', async () => {
      const body = await loseReceipt();
      await recover().send(body).expect(200);
      const group = { ...recoverReview(body), includeChoices: true, reconcileUnresolved: true };
      lookup.mockImplementationOnce(async function (this: FixtureNewSaleProvider, binding: string) {
        const reply = await readReply.call(this, binding);
        findFirst.mockResolvedValue(returned);
        return reply;
      });
      await recover().send(group).expect(404);
      await recover().send(group).expect(200, { status: 'UNVERIFIED' });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(attempts.createMany).toHaveBeenCalledTimes(2);
      expect(attempts.updateMany).toHaveBeenCalledTimes(2);
    });

    it('refuses to guess between multiple unanswered renewals even with a sealed sibling', async () => {
      const body = await loseReceipt();
      const renewal = new FixtureNewSaleProvider(
        new InMemoryFixtureAcknowledgements(),
        'LOSE_REPLY_AFTER_ACCEPTANCE',
      );
      await restart(service(enabled, undefined, { renewal }));
      await recover().send(body).expect(200, { status: 'UNVERIFIED' });
      await restart(service(enabled));
      const saved = await recover().send(body).expect(200);
      expect(saved.body).toMatchObject({ status: 'SIMULATED' });
      const group = { ...recoverReview(body), includeChoices: true, reconcileUnresolved: true };
      await recover().send(group).expect(200, { status: 'UNVERIFIED' });
      await recover()
        .send({ ...recoverReview(body), includeChoices: true, savedOnly: true })
        .expect(200, { status: 'UNVERIFIED' });
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(3);
      expect(attempts.createMany).toHaveBeenCalledTimes(3);
      expect(attempts.updateMany).toHaveBeenCalledTimes(3);
    });

    it('withholds stale choices if another matching renewal arrives during lookup', async () => {
      const body = await loseReceipt();
      await recover().send(body).expect(200);
      const group = { ...recoverReview(body), includeChoices: true, reconcileUnresolved: true };
      lookup.mockImplementationOnce(async function (this: FixtureNewSaleProvider, binding: string) {
        const reply = await readReply.call(this, binding);
        const added = await recover().send(body).expect(200);
        expect(added.body).toMatchObject({ status: 'SIMULATED' });
        return reply;
      });
      await recover().send(group).expect(200, { status: 'UNVERIFIED' });
      const refreshed = simulationResponseSchema.parse(
        (await recover().send(group).expect(200)).body,
      );
      if (refreshed.status !== 'CHOICES') throw new Error('Missing refreshed choices');
      expect(refreshed.choices).toHaveLength(3);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(3);
      expect(attempts.createMany).toHaveBeenCalledTimes(3);
    });

    it('reads only the selected sealed renewal when an uncertain attempt has identical terms', async () => {
      const body = await loseReceipt();
      const savedKey = randomUUID();
      const saved = await submit().set('Idempotency-Key', savedKey).send(body).expect(200);
      const receipt = simulationResponseSchema.parse(saved.body);
      if (receipt.status !== 'SIMULATED') throw new Error('Missing receipt');
      const target = recoverReview(body);
      const select = (attemptKey: string) => ({
        ...target,
        review: {
          ...target.review,
          attemptReference: hashRequest({ organizationId: 'org-a', key: attemptKey }),
        },
      });
      const exact = select(savedKey);
      const unknown = { status: 'UNVERIFIED' };
      await recover().send(target).expect(200, unknown);
      await recover()
        .send({ ...target, includeChoices: true })
        .expect(200, unknown);
      jest.mocked(attempts.findMany).mockClear();
      await recover().send(select(key)).expect(200, unknown);
      await recover().send(select(randomUUID())).expect(200, unknown);
      await recover()
        .send({ ...target, review: { ...target.review, attemptReference: savedKey } })
        .expect(400);
      await recover().set('test-role', 'DRIVER').send(exact).expect(403);
      await recover().set('test-org', 'org-b').send(exact).expect(404);
      await recover().set('test-user', 'another').send(exact).expect(200, unknown);
      const { selection } = exact.review;
      for (const offer of [
        { ...selection.offer, premiumMinor: '9999999999' },
        { ...selection.offer, deductibleMinor: '12345' },
      ])
        await recover()
          .send({ ...exact, review: { ...exact.review, selection: { ...selection, offer } } })
          .expect(200, unknown);
      findFirst.mockResolvedValueOnce(returned);
      await recover().send(exact).expect(200, unknown);
      const result = await recover().send(exact).expect(200);
      expect(result.body).toEqual({
        status: 'RECOVERED',
        reference: receipt.reference,
        ...target.review,
        receiptProof: expect.any(String),
      });
      expect(attempts.findMany).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(attempts.createMany).toHaveBeenCalledTimes(2);
      expectNotDisclosed(audit.mock.calls, [
        savedKey,
        exact.review.attemptReference,
        receipt.reference,
      ]);
    });

    it('withholds a substituted saved receipt or an ownership change during its read', async () => {
      const body = await review();
      await submit().send(body).expect(200);
      const target = recoverReview(body);
      const attemptReference = hashRequest({ organizationId: 'org-a', key });
      const exact = { ...target, review: { ...target.review, attemptReference } };
      const [row] = await attempts.findMany({
        where: { organizationId: 'org-a', endpoint: 'insurance:renewal:fixture:v1' },
        orderBy: { key: 'asc' },
        take: 1,
      });
      if (!row) throw new Error('Missing saved renewal');
      const reads = jest.mocked(attempts.findFirst);
      const reference = `SIM-${randomUUID()}`;
      reads.mockResolvedValueOnce({ ...row, responseBody: { status: 'SIMULATED', reference } });
      const failed = await recover().send(exact).expect(500);
      expectNotDisclosed(failed.body, [attemptReference, row.claimToken, reference]);
      reads.mockClear();
      findFirst.mockImplementation(() => (reads.mock.calls.length ? returned : asset));
      await recover().send(exact).expect(404);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
    });

    it('withholds a first-page renewal on a short or failed later read', async () => {
      await seedHistory('insurance:renewal:fixture:v1', 'f');
      await loseReceipt();
      const candidates = jest.mocked(attempts.findMany);
      const rows = await attempts.findMany({
        where: { organizationId: 'org-a', endpoint: 'insurance:renewal:fixture:v1' },
        orderBy: { key: 'asc' },
        take: 256,
      });
      expect(rows[0]!.key).toBe(hashRequest({ organizationId: 'org-a', key }));
      candidates.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
      await recover().send(recovery).expect(200, { status: 'UNVERIFIED' });
      candidates
        .mockResolvedValueOnce(rows)
        .mockRejectedValueOnce(new Error('private database detail'));
      const error = await recover().send(recovery).expect(500);
      expectNotDisclosed(error.body, [
        'private database detail',
        rows[0]!.key,
        rows[0]!.requestHash,
      ]);
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    });

    it('refuses to reconcile expired pending terms or disclose a changed window', async () => {
      await loseReceipt();
      findFirst.mockResolvedValueOnce({
        ...asset,
        policies: asset.policies.map((policy) => ({
          ...policy,
          validTo: new Date('2028-03-03T00:00:00Z'),
        })),
      });
      await recover().send(recovery).expect(200, { status: 'UNVERIFIED' });
      jest.setSystemTime(new Date('2028-03-02T00:00:00Z'));
      await recover().send(recovery).expect(422);
      await recover().send(recovery).expect(422);
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
    });

    it('checks ownership again during a recovery lookup before sealing or disclosing the receipt', async () => {
      await seedHistory('insurance:renewal:fixture:v1');
      await loseReceipt();
      lookup.mockImplementationOnce(async function (this: FixtureNewSaleProvider, binding: string) {
        const reply = await readReply.call(this, binding);
        findFirst.mockResolvedValue(returned);
        return reply;
      });
      await recover().send(recovery).expect(404);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
    });

    it.each(['new sale', 'renewal'] as const)(
      'isolates a saved %s receipt from the opposite status operation',
      async (savedOperation) => {
        const renewal = await review();
        const response = await request(app.getHttpServer())
          .get(quotePath)
          .set('Authorization', `Bearer ${token}`)
          .query({ includeOverlap: 'true' })
          .expect(200);
        const { saleBindings, coverageOverlap } = insuranceQuoteResponseSchema.parse(response.body);
        if (!saleBindings || !coverageOverlap) throw new Error('Missing reviewed sale terms');
        expect(response.text).not.toContain('private-transfer');
        const sale = {
          selection: { ...selection, coverageOverlap, adapterBinding: saleBindings.sampleA },
          receipt: 'BOUND_V1',
        } as const;
        const saleStatus = { ...sale, operation: 'NEW_SALE_STATUS' } as const;
        const renewalStatus = { ...renewal, operation: 'RENEWAL_STATUS' } as const;
        const savedBody = savedOperation === 'new sale' ? sale : renewal;
        const [originalStatus, oppositeStatus] =
          savedOperation === 'new sale' ? [saleStatus, renewalStatus] : [renewalStatus, saleStatus];

        const saved = await submit().send(savedBody).expect(200);
        const receipt = simulationResponseSchema.parse(saved.body);
        if (receipt.status !== 'SIMULATED') throw new Error('Missing receipt');
        expect(saved.body).toEqual({
          status: 'SIMULATED',
          reference: receipt.reference,
          receiptProof: expectedProof(token, receipt.reference, savedBody),
        });

        await submit().send(oppositeStatus).expect(200, { status: 'UNVERIFIED' });
        await submit()
          .send(originalStatus)
          .expect('Cache-Control', 'private, no-store')
          .expect(200, saved.body);
        expect(simulate).toHaveBeenCalledTimes(1);
        expect(lookup).not.toHaveBeenCalled();
        expect(attempts.createMany).toHaveBeenCalledTimes(1);
      },
    );

    describe('paired local renewal providers', () => {
      function offline(
        sample: keyof typeof offers,
        adapterId = `renewal-${sample}`,
        scenario: FixtureDispatchScenario = 'LOSE_REPLY_AFTER_ACCEPTANCE',
      ) {
        const evidence = new InMemoryFixtureAcknowledgements();
        const reference = randomUUID();
        return {
          adapterId,
          reference,
          quote: jest.fn(async (terms: typeof window) => ({
            window: terms,
            offer: offers[sample],
          })),
          simulate: jest.fn(async (binding: string) => {
            const reply = await evidence.recordIfAbsent({ source: 'FIXTURE', binding, reference });
            if (scenario === 'LOSE_REPLY_AFTER_ACCEPTANCE') throw new Error('Lost local response');
            return reply;
          }),
          lookup: jest.fn((binding: string) => evidence.lookup(binding)),
        };
      }

      const pair = () => ({ sampleA: offline('sampleA'), sampleB: offline('sampleB') });

      it('does not present different providers as repricings of the same renewal', async () => {
        const quotes = {
          sampleA: offline('sampleA', 'original-a', 'ACKNOWLEDGE'),
          sampleB: offline('sampleB', 'original-b', 'ACKNOWLEDGE'),
        };
        await restart(service(enabled, undefined, { quotes }));
        for (const sample of ['sampleA', 'sampleB'] as const) {
          const issued = await recover()
            .send(await review(sample))
            .expect(200);
          expect(issued.body.status).toBe('SIMULATED');
        }
        await recover()
          .send({ ...recovery, includePriceChoices: true })
          .expect(200, { status: 'UNVERIFIED' });
        for (const adapter of Object.values(quotes)) {
          expect(adapter.simulate).toHaveBeenCalledTimes(1);
          expect(adapter.lookup).not.toHaveBeenCalled();
        }
      });

      it('restricts a price list and each selection to the owner of the complete sealed evidence', async () => {
        const list = { ...recovery, includePriceChoices: true };
        const unknown = { status: 'UNVERIFIED' };
        const references = [];
        for (const premiumMinor of ['9007199254740992', '9007199254740993']) {
          const sampleA = offline('sampleA', 'original-a', 'ACKNOWLEDGE');
          const offer = { ...offers.sampleA, premiumMinor };
          sampleA.quote.mockImplementation(async (terms) => ({ window: terms, offer }));
          await restart(service(enabled, undefined, { quotes: { ...pair(), sampleA } }));
          const body = await review();
          await recover().send(body).expect(200);
          references.push(`SIM-${sampleA.reference}`);
          jest.setSystemTime(new Date(Date.now() + 1000));
        }
        const quotes = { ...pair(), sampleA: offline('sampleA', 'original-a') };
        await restart(service(enabled, undefined, { quotes }));
        await recover().send(recovery).expect(200, unknown);
        const reply = await recover()
          .send(list)
          .expect(200)
          .expect('Cache-Control', 'private, no-store');
        const listing = simulationResponseSchema.parse(reply.body);
        if (listing.status !== 'CHOICES') throw new Error('Missing sealed price choices');
        expect(listing.choices).toHaveLength(2);
        expectNotDisclosed(reply.body, [...references, '9007199254740992', '9007199254740993']);
        const select = { ...list, choice: listing.choices[1] };
        for (const request of [list, select]) {
          await post().send(request).expect(401);
          await recover().set('test-role', 'DRIVER').send(request).expect(403);
          await recover().set('test-org', 'org-b').send(request).expect(404);
          await recover().set('test-user', 'another').send(request).expect(200, unknown);
        }
        for (const invalid of [
          { ...select, choice: 'sc1_' + '0'.repeat(64) },
          { ...select, includePriceChoices: false },
          { ...select, includeChoices: true },
          { ...select, reconcileUnresolved: true },
        ])
          await recover().send(invalid).expect(400);
        const nonce = randomUUID();
        const picked = await recover(nonce).send(select).expect(200);
        expect(picked.body).toMatchObject({
          status: 'RECOVERED',
          reference: references[1],
          selection: { offer: { premiumMinor: '9007199254740993' } },
        });
        await recover(nonce).send(select).expect(200, picked.body);
        const rows = await attempts.findMany({
          where: { organizationId: 'org-a', endpoint: 'insurance:renewal:fixture:v1' },
          take: 2,
        });
        expect(rows).toHaveLength(2);
        const [first, second] = rows;
        if (!first || !second) throw new Error('Missing renewal attempts');
        // A shrinking set cannot turn an explicit request into automatic recovery.
        for (const request of [select, list]) {
          jest.mocked(attempts.findMany).mockResolvedValueOnce([second]);
          await recover().send(request).expect(200, unknown);
        }
        // A corrupt sibling must not leave the other receipt selectable.
        jest
          .mocked(attempts.findMany)
          .mockResolvedValueOnce([{ ...first, requestHash: second.requestHash }, second]);
        await recover().send(select).expect(200, unknown);
        for (const adapter of Object.values(quotes)) expect(adapter.quote).not.toHaveBeenCalled();
        await retireFirst(quotes);
        await recover().send(select).expect(200, unknown);
        await recover().send(list).expect(200, unknown);
        for (const adapter of Object.values(quotes)) {
          expect(adapter.simulate).not.toHaveBeenCalled();
          expect(adapter.lookup).not.toHaveBeenCalled();
          expect(adapter.quote).not.toHaveBeenCalled();
        }
        expect(attempts.createMany).toHaveBeenCalledTimes(2);
        expect(attempts.updateMany).toHaveBeenCalledTimes(2);
        expectNotDisclosed(audit.mock.calls, [
          ...references,
          ...listing.choices,
          '9007199254740993',
        ]);
      });

      async function retireFirst({ sampleA, sampleB }: ReturnType<typeof pair>): Promise<void> {
        sampleA.quote.mockClear();
        sampleB.quote.mockClear();
        await restart(
          service(enabled, undefined, {
            quotes: {
              sampleA: {
                adapterId: sampleA.adapterId,
                quote: sampleA.quote,
                capability: 'COMPARISON_ONLY',
              },
              sampleB,
            },
          }),
        );
      }

      it('requires the original protected review and sealed outcome for a retired renewal', async () => {
        const sampleA = offline('sampleA', 'original-a', 'ACKNOWLEDGE');
        const quotes = { sampleA, sampleB: offline('sampleB') };
        const offer = { ...offers.sampleA, premiumMinor: '9007199254740993' };
        sampleA.quote.mockImplementation(async (terms) => ({ window: terms, offer }));
        await restart(service(enabled, undefined, { quotes }));
        const body = await review();
        await submit().send(body).expect(200);
        const target = recoverReview(body);
        const unknown = { status: 'UNVERIFIED' };
        const [row] = await attempts.findMany({
          where: { organizationId: 'org-a', endpoint: 'insurance:renewal:fixture:v1' },
          take: 1,
        });
        if (!row) throw new Error('Missing renewal attempt');
        await retireFirst(quotes);
        const reads = jest.mocked(attempts.findFirst).mockClear();
        await recover().set('test-role', 'DRIVER').send(target).expect(403);
        await recover().set('test-org', 'org-b').send(target).expect(404);
        await recover().set('test-user', 'another').send(target).expect(200, unknown);
        for (const changed of [
          { ownershipBinding: 'x'.repeat(43) },
          { selection: { ...body.selection, sample: 'sampleB' } },
          {
            selection: { ...body.selection, offer: { ...offer, premiumMinor: '9007199254740992' } },
          },
        ]) {
          await recover()
            .send({ ...target, review: { ...target.review, ...changed } })
            .expect(200, unknown);
        }
        const parts = row.claimToken.split('.');
        const price = parts[2];
        if (parts[0] !== 'v3' || !price) throw new Error('Missing protected renewal price');
        parts[2] = (price.startsWith('A') ? 'B' : 'A') + price.slice(1);
        const damaged = { ...row, claimToken: parts.join('.') };
        const mismatched = { ...row, requestHash: hashRequest({ altered: true }) };
        for (const invalid of [damaged, mismatched]) {
          jest.mocked(attempts.findMany).mockResolvedValueOnce([invalid]);
          await recover().send(target).expect(200, unknown);
        }
        expect(reads).not.toHaveBeenCalled();
        for (const invalid of [damaged, mismatched]) {
          reads.mockResolvedValueOnce(invalid);
          await recover().send(target).expect(200, unknown);
        }
        reads.mockResolvedValueOnce({
          ...row,
          responseBody: { status: 'SIMULATED', reference: `SIM-${randomUUID()}` },
        });
        const error = await recover().send(target).expect(500);
        expectNotDisclosed(error.body, [row.claimToken, offer.premiumMinor, sampleA.reference]);
        const recovered = await recover()
          .send(target)
          .expect('Cache-Control', 'private, no-store')
          .expect(200);
        expect(recovered.body).toMatchObject({
          status: 'RECOVERED',
          reference: `SIM-${sampleA.reference}`,
          ...target.review,
        });
        expect(attempts.createMany).toHaveBeenCalledTimes(1);
        expect(attempts.updateMany).toHaveBeenCalledTimes(1);
        expect(sampleA.simulate).toHaveBeenCalledTimes(1);
        expect(quotes.sampleB.simulate).not.toHaveBeenCalled();
        for (const provider of Object.values(quotes)) {
          expect(provider.quote).not.toHaveBeenCalled();
          expect(provider.lookup).not.toHaveBeenCalled();
        }
        expect(simulate).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
      });

      it('withholds identical retired renewals even when the second appears during the read', async () => {
        const quotes = {
          sampleA: offline('sampleA', 'original-a', 'ACKNOWLEDGE'),
          sampleB: offline('sampleB'),
        };
        await restart(service(enabled, undefined, { quotes }));
        const body = await review();
        await submit().send(body).expect(200);
        await submit().set('Idempotency-Key', randomUUID()).send(body).expect(200);
        await retireFirst(quotes);
        const reads = jest.mocked(attempts.findFirst).mockClear();
        const target = recoverReview(body);
        const unknown = { status: 'UNVERIFIED' };
        await recover().send(target).expect(200, unknown);
        expect(reads).not.toHaveBeenCalled();
        // The first complete scan sees one row. Both exist at the disclosure check.
        jest.mocked(attempts.count).mockResolvedValueOnce(1).mockResolvedValueOnce(1);
        await recover().send(target).expect(200, unknown);
        expect(reads).toHaveBeenCalledTimes(1);
        // This provider reused one reference for both attempts. It cannot identify either one.
        await recover()
          .send({ ...target, includeChoices: true })
          .expect(200, unknown);
        expect(quotes.sampleA.simulate).toHaveBeenCalledTimes(2);
        expect(quotes.sampleA.lookup).not.toHaveBeenCalled();
        expect(attempts.updateMany).toHaveBeenCalledTimes(2);
      });

      it.each(['timed out', 'interrupted'])(
        'never reconciles a %s renewal after its simulator becomes comparison-only',
        async (completion) => {
          const quotes = pair();
          await restart(service(enabled, undefined, { quotes }));
          const body = await review();
          const unknown = { status: 'UNVERIFIED' };
          if (completion === 'interrupted') {
            jest.mocked(attempts.updateMany).mockRejectedValueOnce(new Error('Lost completion'));
            await submit().send(body).expect(500);
          } else {
            await submit().send(body).expect(200, unknown);
          }
          await retireFirst(quotes);
          await recover().send(recoverReview(body)).expect(200, unknown);
          expect(attempts.createMany).toHaveBeenCalledTimes(1);
          expect(attempts.updateMany).toHaveBeenCalledTimes(1);
          expect(quotes.sampleA.simulate).toHaveBeenCalledTimes(1);
          expect(quotes.sampleB.simulate).not.toHaveBeenCalled();
          for (const provider of Object.values(quotes)) {
            expect(provider.quote).not.toHaveBeenCalled();
            expect(provider.lookup).not.toHaveBeenCalled();
          }
          expect(simulate).not.toHaveBeenCalled();
          expect(lookup).not.toHaveBeenCalled();
        },
      );

      it('keeps a comparison-only renewal visible and recovers only the selected simulator', async () => {
        const { sampleA, sampleB } = pair();
        const quotes = {
          sampleA: {
            adapterId: sampleA.adapterId,
            quote: sampleA.quote,
            capability: 'COMPARISON_ONLY' as const,
          },
          sampleB,
        };
        await restart(service(enabled, undefined, { quotes }));
        const disabled = await review('sampleA');
        await submit().send(disabled).expect(422);
        await submit()
          .send({ ...disabled, operation: 'RENEWAL_STATUS' })
          .expect(422);
        expect(attempts.createMany).not.toHaveBeenCalled();

        const active = await review('sampleB');
        await submit().send(active).expect(200, { status: 'UNVERIFIED' });
        const { body } = await submit()
          .send({ ...active, operation: 'RENEWAL_STATUS' })
          .expect(200);
        expect(body).toMatchObject({ status: 'SIMULATED', reference: `SIM-${sampleB.reference}` });
        expect(sampleB.simulate).toHaveBeenCalledTimes(1);
        expect(sampleB.lookup).toHaveBeenCalledTimes(1);
        expect(simulate).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
        expect(writePolicy).not.toHaveBeenCalled();
      });

      it.each(['timed out', 'interrupted'])(
        'authenticates custom terms after renewal dispatch was %s',
        async (completion) => {
          const quotes = pair();
          const { sampleA, sampleB } = quotes;
          const offer = {
            ...offers.sampleA,
            premiumMinor: '1300003100009',
            deductibleMinor: '90003700001',
          };
          sampleA.quote.mockImplementation(async (terms) => ({ window: terms, offer }));
          await restart(service(enabled, undefined, { quotes }));
          const body = await review();
          const unknown = { status: 'UNVERIFIED' };
          if (completion === 'interrupted') {
            jest.mocked(attempts.updateMany).mockRejectedValueOnce(new Error('Lost completion'));
            await submit().send(body).expect(500);
          } else {
            await submit().send(body).expect(200, unknown);
          }
          await restart(service(enabled, undefined, { quotes }));
          sampleA.quote.mockClear().mockImplementation(async (terms) => ({
            window: terms,
            offer: offers.sampleA,
          }));
          await recover().set('test-role', 'DRIVER').send(recovery).expect(403);
          await recover().set('test-org', 'org-b').send(recovery).expect(404);
          await recover().set('test-user', 'another').send(recovery).expect(200, unknown);
          const status = { ...body, operation: 'RENEWAL_STATUS' };
          await submit()
            .send({ ...status, selection: { ...body.selection, offer: offers.sampleA } })
            .expect(409);
          const [claim] = await attempts.findMany({
            where: { organizationId: 'org-a', endpoint: 'insurance:renewal:fixture:v1' },
            take: 1,
          });
          expectNotDisclosed(claim, [
            body.ownershipBinding,
            offer.premiumMinor,
            offer.deductibleMinor,
          ]);
          const parts = claim!.claimToken.split('.');
          expect(parts[0]).toBe('v3');
          parts[2] = (parts[2]!.startsWith('A') ? 'B' : 'A') + parts[2]!.slice(1);
          const altered = { ...claim!, claimToken: parts.join('.') };
          jest.mocked(attempts.findMany).mockResolvedValueOnce([altered]);
          await recover().send(recovery).expect(200, unknown);
          jest.mocked(attempts.findFirst).mockResolvedValueOnce(altered);
          const error = await submit().send(status).expect(500);
          expectNotDisclosed(error.body, [
            altered.claimToken,
            offer.premiumMinor,
            offer.deductibleMinor,
          ]);
          expect(sampleA.lookup).not.toHaveBeenCalled();

          const nonce = randomUUID();
          const result = await recover(nonce).send(recovery).expect(200);
          expect(result.body).toMatchObject({
            status: 'RECOVERED',
            reference: `SIM-${sampleA.reference}`,
            selection: body.selection,
            ownershipBinding: body.ownershipBinding,
            receiptProof: expect.any(String),
          });
          await recover(nonce).send(recovery).expect(200, result.body);
          expect(sampleA.quote).not.toHaveBeenCalled();
          expect(sampleA.simulate).toHaveBeenCalledTimes(1);
          expect(sampleA.lookup.mock.calls).toEqual(sampleA.simulate.mock.calls);
          expect(sampleB.simulate).not.toHaveBeenCalled();
          expect(sampleB.lookup).not.toHaveBeenCalled();
          expect(attempts.createMany).toHaveBeenCalledTimes(1);
          expectNotDisclosed(audit.mock.calls, [
            claim!.claimToken,
            offer.premiumMinor,
            offer.deductibleMinor,
          ]);
        },
      );

      it('requires intact ownership and price evidence after removing both renewal adapters', async () => {
        const sampleA = offline('sampleA', 'retired-a', 'ACKNOWLEDGE');
        const priced = { ...offers.sampleA, premiumMinor: '9007199254740993' };
        sampleA.quote.mockImplementation(async (terms) => ({ window: terms, offer: priced }));
        await restart(
          service(enabled, undefined, { quotes: { sampleA, sampleB: offline('sampleB') } }),
        );
        const body = await review();
        await submit().send(body).expect(200);
        const target = recoverReview(body);
        const where = { organizationId: 'org-a', endpoint: 'insurance:renewal:fixture:v1' };
        const [row] = await attempts.findMany({ where, orderBy: { key: 'asc' }, take: 1 });
        if (!row) throw new Error('Missing saved renewal');
        const exact = { ...target, review: { ...target.review, attemptReference: row.key } };
        const [version, tag, price] = row.claimToken.split('.');
        expect(version).toBe('v3');
        if (!price || !tag) throw new Error('Missing protected renewal price');

        // Even a valid outcome seal cannot replace missing ownership or price evidence.
        const sealed = (binding: string, offer?: string) => {
          const seal = hashRequest({
            ...where,
            key: row.key,
            requestHash: row.requestHash,
            recoveryTag: binding,
            ...(offer && { offer }),
            renewal: true,
            responseStatus: 200,
            outcome: row.responseBody,
          });
          return {
            ...row,
            claimToken: offer ? `v3.${binding}.${offer}.${seal}` : `v2.${binding}.${seal}`,
          };
        };
        const legacy = sealed(
          recoveryTag(row.key, 'user-sample', assetId, body.ownershipBinding, renewalPolicyId),
          price,
        );
        const reads = jest.mocked(attempts.findFirst);
        reads.mockResolvedValueOnce(legacy);
        const receipt = {
          status: 'RECOVERED',
          reference: `SIM-${sampleA.reference}`,
          selection: body.selection,
        };
        expect((await recover().send(exact).expect(200)).body).toMatchObject(receipt);

        await restart(service(enabled));
        const unknown = { status: 'UNVERIFIED' };
        for (const damaged of [legacy, sealed(tag)]) {
          reads.mockResolvedValueOnce(damaged);
          await recover().send(exact).expect(200, unknown);
        }
        const altered = {
          ...body.selection,
          offer: { ...priced, premiumMinor: '9007199254740992' },
        };
        await recover()
          .send({ ...exact, review: { ...exact.review, selection: altered } })
          .expect(200, unknown);
        expect((await recover().send(exact).expect(200)).body).toMatchObject(receipt);
        expect(sampleA.simulate).toHaveBeenCalledTimes(1);
        expect(sampleA.lookup).not.toHaveBeenCalled();
        expect(simulate).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
        expect(attempts.createMany).toHaveBeenCalledTimes(1);
      });

      it('keeps an acknowledged receipt readable after expiry with the same provider IDs', async () => {
        const sampleA = offline('sampleA', 'renewal-sampleA', 'ACKNOWLEDGE');
        const sampleB = offline('sampleB');
        await restart(service(enabled, undefined, { quotes: { sampleA, sampleB } }));
        const body = await review('sampleA');
        const reference = `SIM-${sampleA.reference}`;
        const receipt = {
          status: 'SIMULATED',
          reference,
          receiptProof: expectedProof(token, reference, body),
        };
        await submit().send(body).expect(200, receipt);
        expect(sampleA.simulate).toHaveBeenCalledTimes(1);
        expect(sampleB.simulate).not.toHaveBeenCalled();

        const fresh = pair();
        await restart(service(enabled, undefined, { quotes: fresh }));
        findFirst.mockResolvedValue({ ...asset, policies: expiredPolicies });
        await submit().send(body).expect(422);
        await submit()
          .send({ ...body, operation: 'RENEWAL_STATUS' })
          .expect(200, receipt);
        const recovered = await recover().send(recovery).expect(200);
        expect(recovered.body).toMatchObject({
          status: 'RECOVERED',
          reference,
          selection: body.selection,
          ownershipBinding: body.ownershipBinding,
        });
        for (const adapter of Object.values(fresh)) {
          expect(adapter.simulate).not.toHaveBeenCalled();
          expect(adapter.lookup).not.toHaveBeenCalled();
          expect(adapter.quote).not.toHaveBeenCalled();
        }
        expect(attempts.createMany).toHaveBeenCalledTimes(1);
      });

      it.each(['sampleA', 'sampleB'] as const)(
        'reconciles %s only through its reviewed provider and replays without requoting',
        async (sample) => {
          const quotes = pair();
          const selected = quotes[sample];
          const other = quotes[sample === 'sampleA' ? 'sampleB' : 'sampleA'];
          const renewal = { simulate: jest.fn(), lookup: jest.fn() };
          await restart(service(enabled, undefined, { quotes, renewal }));
          const body = await review(sample);
          const status = { ...body, operation: 'RENEWAL_STATUS' };
          const uncertain = { status: 'UNVERIFIED' };
          await submit().send(status).expect(200, uncertain);
          await submit().send(body).expect(200, uncertain);
          await submit().send(body).expect(200, uncertain);
          expect(selected.simulate.mock.calls).toEqual([[expect.stringMatching(/^[a-f0-9]{64}$/)]]);
          expect(selected.lookup).not.toHaveBeenCalled();
          const [binding] = selected.simulate.mock.calls[0]!;

          await restart(service(enabled, undefined, { quotes, renewal }));
          selected.quote.mockClear().mockRejectedValue(new Error('private quote outage'));
          selected.lookup.mockRejectedValueOnce(new Error('private lookup outage'));
          await submit().send(status).expect(200, uncertain);
          const reference = `SIM-${selected.reference}`;
          const receipt = {
            status: 'SIMULATED',
            reference,
            receiptProof: expectedProof(token, reference, body),
          };
          await submit()
            .send(status)
            .expect('Cache-Control', 'private, no-store')
            .expect(200, receipt);
          await submit().send(body).expect(200, receipt);
          await submit().send(status).expect(200, receipt);
          expect(selected.quote).not.toHaveBeenCalled();
          expect(selected.lookup.mock.calls).toEqual([[binding], [binding]]);
          expect(selected.simulate).toHaveBeenCalledTimes(1);
          expect(other.simulate).not.toHaveBeenCalled();
          expect(other.lookup).not.toHaveBeenCalled();
          expect(renewal.simulate).not.toHaveBeenCalled();
          expect(renewal.lookup).not.toHaveBeenCalled();
          expect(attempts.createMany).toHaveBeenCalledTimes(1);
          expectNotDisclosed(audit.mock.calls, [
            token,
            reference,
            binding,
            selected.adapterId,
            body.ownershipBinding,
            body.selection.offer.premiumMinor,
            'private lookup outage',
          ]);
        },
      );

      it('refuses another policy, owner, sample or same-price replacement before lookup', async () => {
        const quotes = pair();
        const replaced = { ...quotes, sampleB: offline('sampleB', 'replacement-b') };
        await restart(service(enabled, undefined, { quotes }));
        const body = await review('sampleB');
        const status = { ...body, operation: 'RENEWAL_STATUS' };
        await restart(service(enabled, undefined, { quotes: replaced }));
        await submit().send(body).expect(404);
        expect(attempts.createMany).not.toHaveBeenCalled();

        await restart(service(enabled, undefined, { quotes }));
        await submit().send(body).expect(200, { status: 'UNVERIFIED' });
        await submit().set('test-role', 'DRIVER').send(status).expect(403);
        await submit().set('test-org', 'org-b').send(status).expect(404);
        await submit().set('test-user', 'another').send(status).expect(404);
        const other = 'INS_01J0000000000000000000000B';
        findFirst.mockResolvedValueOnce({
          ...asset,
          policies: [{ ...asset.policies[0], id: other }],
        });
        await submit()
          .send({ ...status, renewalPolicyId: other })
          .expect(404);
        findFirst.mockResolvedValueOnce(returned);
        await submit().send(status).expect(404);
        await submit()
          .send({ ...status, selection: (await review('sampleA')).selection })
          .expect(409);
        expect(quotes.sampleB.lookup).not.toHaveBeenCalled();

        await restart(service(enabled, undefined, { quotes: replaced }));
        await submit().send(status).expect(404);
        await recover().send(recovery).expect(200, { status: 'UNVERIFIED' });
        await submit()
          .send(await review('sampleB'))
          .expect(409);
        expect(replaced.sampleB.simulate).not.toHaveBeenCalled();
        expect(replaced.sampleB.lookup).not.toHaveBeenCalled();
        expect(quotes.sampleA.simulate).not.toHaveBeenCalled();
        expect(quotes.sampleA.lookup).not.toHaveBeenCalled();

        await restart(service(enabled, undefined, { quotes }));
        const recovered = await recover().send(recovery).expect(200);
        expect(recovered.body).toMatchObject({
          status: 'RECOVERED',
          selection: body.selection,
          ownershipBinding: body.ownershipBinding,
          reference: `SIM-${quotes.sampleB.reference}`,
        });
        expect(quotes.sampleB.simulate).toHaveBeenCalledTimes(1);
        expect(quotes.sampleB.lookup.mock.calls).toEqual(quotes.sampleB.simulate.mock.calls);
        expect(attempts.createMany).toHaveBeenCalledTimes(1);
      });

      it('refuses an unavailable or repriced selected offer before claiming', async () => {
        const quotes = pair();
        await restart(service(enabled, undefined, { quotes }));
        const body = await review('sampleB');
        quotes.sampleB.quote.mockRejectedValueOnce(new Error('private quote outage'));
        const unavailable = await submit().send(body).expect(422);
        expectNotDisclosed(unavailable.body, ['private quote outage', quotes.sampleB.adapterId]);
        expect(unavailable.text).not.toContain('RENEWAL_REPRICED_BEFORE_CLAIM');
        quotes.sampleB.quote.mockImplementationOnce(async (terms) => ({
          window: terms,
          offer: { ...offers.sampleB, premiumMinor: '14000001' },
        }));
        const repriced = await submit().send(body).expect(422);
        expect(repriced.body).toMatchObject({
          code: ERROR_CODES.BUSINESS_RULE_VIOLATION,
          details: [{ path: 'selection.offer', code: 'RENEWAL_REPRICED_BEFORE_CLAIM' }],
        });
        expectNotDisclosed(repriced.body, [
          '14000001',
          offers.sampleB.premiumMinor,
          quotes.sampleB.adapterId,
        ]);
        expect(attempts.createMany).not.toHaveBeenCalled();
        expect(quotes.sampleB.simulate).not.toHaveBeenCalled();
        expect(quotes.sampleA.simulate).not.toHaveBeenCalled();
      });

      it('pins generation-only attempts to the provider that received the first dispatch', async () => {
        const quotes = pair();
        await restart(service(enabled, undefined, { quotes }));
        const { operation, selection } = await review('sampleB');
        const body = {
          operation,
          selection,
          renewalPolicyId,
          ownershipGeneration: asset.ownershipGeneration,
        };
        const status = { ...body, operation: 'RENEWAL_STATUS' };
        await submit().send(body).expect(200, { status: 'UNVERIFIED' });
        const replacement = offline('sampleB', 'replacement-b');
        await restart(service(enabled, undefined, { quotes: { ...quotes, sampleB: replacement } }));
        await submit().send(status).expect(409);
        await submit().send(body).expect(409);
        expect(replacement.lookup).not.toHaveBeenCalled();
        expect(replacement.simulate).not.toHaveBeenCalled();
        await restart(service(enabled));
        await submit().send(status).expect(409);
        expect(lookup).not.toHaveBeenCalled();
        await restart(service(enabled, undefined, { quotes }));
        await submit()
          .send(status)
          .expect(200, {
            status: 'SIMULATED',
            reference: `SIM-${quotes.sampleB.reference}`,
          });
        expect(quotes.sampleB.simulate).toHaveBeenCalledTimes(1);
        expect(quotes.sampleB.lookup.mock.calls).toEqual(quotes.sampleB.simulate.mock.calls);
        expect(attempts.createMany).toHaveBeenCalledTimes(1);
      });
    });

    it('uses only the opted-in renewal provider and replays its bound receipt', async () => {
      const body = await review();
      const status = { ...body, operation: 'RENEWAL_STATUS' };
      const accepted = randomUUID();
      const renewal = {
        simulate: jest.fn(async (binding: string) => ({
          source: 'FIXTURE',
          binding,
          reference: accepted,
        })),
        lookup: jest.fn(),
      };
      const providers = { newSale: new FixtureNewSaleProvider(), renewal };
      await restart(service(undefined, undefined, providers));
      await submit().send(body).expect(403);
      await submit().send(status).expect(403);
      expect(attempts.findFirst).not.toHaveBeenCalled();
      expect(renewal.simulate).not.toHaveBeenCalled();

      await restart(service(enabled, undefined, providers));
      const reference = `SIM-${accepted}`;
      const receipt = {
        status: 'SIMULATED',
        reference,
        receiptProof: expectedProof(token, reference, body),
      };
      await submit().send(body).expect('Cache-Control', 'private, no-store').expect(200, receipt);
      await submit().send(status).expect(200, receipt);
      await submit().send(body).expect(200, receipt);
      expect(renewal.simulate.mock.calls).toEqual([[expect.stringMatching(/^[a-f0-9]{64}$/)]]);
      expect(renewal.lookup).not.toHaveBeenCalled();
      expect(simulate).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
    });

    it('recovers one bound renewal receipt only by status after disconnect and a lookup outage', async () => {
      await checkStatusRecovery(await review(), token);
    });

    it('recovers one lost reply from the injected renewal provider across an app restart', async () => {
      const evidence = new InMemoryFixtureAcknowledgements();
      const accepted = randomUUID();
      const provider = {
        simulate: jest.fn(async (binding: string) => {
          await evidence.recordIfAbsent({ source: 'FIXTURE', binding, reference: accepted });
          throw new Error('Lost fixture response');
        }),
        lookup: jest.fn((binding: string) => evidence.lookup(binding)),
      };
      await restart(service(enabled, undefined, { renewal: provider }));
      const body = await review();
      const status = { ...body, operation: 'RENEWAL_STATUS' };
      const uncertain = { status: 'UNVERIFIED' };
      await post().send(body).expect(401);
      await submit().set('test-role', 'DRIVER').send(body).expect(403);
      await submit().set('test-org', 'org-b').send(body).expect(404);
      expect(provider.simulate).not.toHaveBeenCalled();
      await submit().send(body).expect(200, uncertain);
      const [binding] = provider.simulate.mock.calls[0]!;
      expect(binding).toMatch(/^[a-f0-9]{64}$/);
      expect(attempts.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ organizationId: 'org-a', requestHash: binding }),
        }),
      );

      await restart(service(enabled, undefined, { renewal: provider }));
      await submit().send(body).expect(200, uncertain);
      await post().send(status).expect(401);
      await submit().set('test-org', 'org-b').send(status).expect(404);
      await submit().set('test-user', 'another').send(status).expect(404);
      await submit().set('test-role', 'DRIVER').send(status).expect(403);
      expect(provider.lookup).not.toHaveBeenCalled();
      const reference = `SIM-${accepted}`;
      const receipt = {
        status: 'SIMULATED',
        reference,
        receiptProof: expectedProof(token, reference, body),
      };
      await submit().send(status).expect('Cache-Control', 'private, no-store').expect(200, receipt);
      await submit().send(status).expect(200, receipt);
      await submit().send(body).expect(200, receipt);
      expect(provider.simulate.mock.calls).toEqual([[binding]]);
      expect(provider.lookup.mock.calls).toEqual([[binding]]);
      expect(simulate).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(2);
    });

    it.each(['malformed', 'foreign'] as const)(
      'keeps %s provider acknowledgements unverified on renewal dispatch and status',
      async (kind) => {
        const reference = randomUUID();
        const reply = async (binding: string): Promise<unknown> => ({
          source: 'FIXTURE',
          binding: kind === 'foreign' ? hashRequest({ organizationId: 'org-b', key }) : binding,
          reference,
          ...(kind === 'malformed' ? { unexpected: 'private-provider-data' } : {}),
        });
        const provider = { simulate: jest.fn(reply), lookup: jest.fn(reply) };
        await restart(service(enabled, undefined, { renewal: provider }));
        const body = await review();
        const status = { ...body, operation: 'RENEWAL_STATUS' };
        for (const command of [body, status, body]) {
          await submit().send(command).expect(200, { status: 'UNVERIFIED' });
        }
        expect(provider.simulate).toHaveBeenCalledTimes(1);
        expect(provider.lookup.mock.calls).toEqual(provider.simulate.mock.calls);
        expect(attempts.createMany).toHaveBeenCalledTimes(1);
        expect(attempts.updateMany).toHaveBeenCalledTimes(1);
        expect(attempts.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({ responseBody: { status: 'TIMED_OUT' } }),
          }),
        );
        const logs = JSON.stringify(audit.mock.calls);
        expect(logs).not.toContain(reference);
        expect(logs).not.toContain('private-provider-data');
      },
    );

    it('recovers the original bound renewal from private evidence after rebuilding the app', async () => {
      await checkLocalRecovery(await review(), token);
    });

    it('recovers an acknowledged renewal left in progress and fences its stale writer', async () => {
      await checkInterruptedCompletion(await review(), token);
    });

    it('rechecks the scoped quote and returns one bound receipt on retry and status', async () => {
      const body = await review();
      await restart(service(enabled));
      const result = simulationResponseSchema.parse((await submit().send(body).expect(200)).body);
      if (result.status !== 'SIMULATED') throw new Error('Missing receipt');
      expect(result).toEqual({
        status: 'SIMULATED',
        reference: result.reference,
        receiptProof: expectedProof(token, result.reference, body),
      });
      await submit().send(body).expect(200, result);
      await submit()
        .send({ ...body, operation: 'RENEWAL_STATUS' })
        .expect(200, result);
      findFirst.mockResolvedValue(returned);
      await submit().send(body).expect(404);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(audit.mock.calls)).not.toContain(body.ownershipBinding);
    });

    it('replays only the exact completed renewal after restart and quote withdrawal', async () => {
      const body = await review();
      const saved = simulationResponseSchema.parse((await submit().send(body).expect(200)).body);
      expect(saved).toMatchObject({ status: 'SIMULATED', receiptProof: expect.any(String) });
      await restart(service(enabled));
      const compare = jest.spyOn(insurance, 'compareQuotes').mockResolvedValue({
        source: 'FIXTURE',
        window: body.selection.window,
        offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: offers.sampleB },
      });

      await submit().send(body).expect('Cache-Control', 'private, no-store').expect(200, saved);
      await submit().set('test-role', 'DRIVER').send(body).expect(403);
      await submit().set('test-org', 'org-b').send(body).expect(404);
      await submit().set('test-user', 'another').send(body).expect(404);
      await submit()
        .send({ ...body, selection: undefined })
        .expect(400);
      await submit()
        .send({ ...body, renewalPolicyId: undefined })
        .expect(400);
      await submit()
        .send({ ...body, renewalPolicyId: 'INS_01J0000000000000000000000B' })
        .expect(404);
      const { selection } = body;
      for (const replacement of [
        { sample: 'sampleB', offer: offers.sampleB },
        { offer: { ...selection.offer, premiumMinor: '1' } },
        { offer: { ...selection.offer, deductibleMinor: '0' } },
      ]) {
        await submit()
          .send({ ...body, selection: { ...selection, ...replacement } })
          .expect(409);
      }
      expect(compare).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
    });

    it('prefers a concurrently saved bound receipt to a pre-claim price change', async () => {
      const body = await review();
      const receipt = simulationResponseSchema.parse((await submit().send(body).expect(200)).body);
      expect(receipt.status).toBe('SIMULATED');
      // The exact attempt becomes visible between the initial read and the
      // failed price check. A competing writer has already issued a receipt.
      jest.mocked(attempts.findFirst).mockResolvedValueOnce(null);
      const compare = jest.spyOn(insurance, 'compareQuotes').mockResolvedValueOnce({
        source: 'FIXTURE',
        window: body.selection.window,
        offers: { ...offers, sampleA: { ...offers.sampleA, deductibleMinor: '1' } },
      });
      await submit().send(body).expect(200, receipt);
      expect(compare).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('recovers a lost bound reply after withdrawal without accepting a stale confirmation', async () => {
      const body = await review();
      const status = { ...body, operation: 'RENEWAL_STATUS' };
      await submit().send(status).expect(200, { status: 'UNVERIFIED' });
      expect(attempts.createMany).not.toHaveBeenCalled();
      let reference: string | undefined;
      simulate.mockImplementationOnce(async function (
        this: FixtureNewSaleProvider,
        binding: string,
      ) {
        const reply = await recordReply.call(this, binding);
        reference = 'SIM-' + reply.reference;
        throw new Error('lost fixture reply');
      });
      await submit().send(body).expect(200, { status: 'UNVERIFIED' });
      const compare = jest.spyOn(insurance, 'compareQuotes').mockResolvedValue({
        source: 'FIXTURE',
        window: body.selection.window,
        offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: offers.sampleB },
      });
      await submit().send(body).expect(422);
      compare.mockResolvedValueOnce({
        source: 'FIXTURE',
        window: body.selection.window,
        offers: { ...offers, sampleA: { ...offers.sampleA, premiumMinor: '1' } },
      });
      const replay = await submit().send(body).expect(422);
      expect(replay.text).not.toContain('RENEWAL_REPRICED_BEFORE_CLAIM');
      compare.mockClear();
      await submit().set('test-role', 'DRIVER').send(status).expect(403);
      await submit().set('test-org', 'org-b').send(status).expect(404);
      await submit().set('test-user', 'another').send(status).expect(404);
      await submit()
        .send({
          ...status,
          selection: { ...body.selection, offer: { ...body.selection.offer, premiumMinor: '1' } },
        })
        .expect(409);
      expect(lookup).not.toHaveBeenCalled();

      const result = simulationResponseSchema.parse((await submit().send(status).expect(200)).body);
      expect(result).toEqual({ status: 'SIMULATED', reference, receiptProof: expect.any(String) });
      await submit().send(body).expect(200, result);
      expect(compare).not.toHaveBeenCalled();
      await restart(service(enabled));
      await submit().send(status).expect(200, result);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'RENEWAL_STATUS', status: 'SIMULATED' }),
      );
    });

    it('reads the same bound receipt after expiry only for its owner and original window', async () => {
      const body = await review();
      const status = { ...body, operation: 'RENEWAL_STATUS' };
      const saved = simulationResponseSchema.parse((await submit().send(body).expect(200)).body);
      expect(saved.status).toBe('SIMULATED');
      jest.setSystemTime(new Date('2028-03-02T00:00:00Z'));
      await submit().send(body).expect(422);
      await submit().set('test-role', 'DRIVER').send(status).expect(403);
      await submit().set('test-org', 'org-b').send(status).expect(404);
      await submit().set('test-user', 'another').send(status).expect(404);
      findFirst.mockResolvedValueOnce(returned);
      await submit().send(status).expect(404);
      findFirst.mockResolvedValueOnce({
        ...asset,
        policies: asset.policies.map((policy) => ({
          ...policy,
          validTo: new Date('2028-03-02T00:00:00Z'),
        })),
      });
      await submit().send(status).expect(422);
      findFirst.mockResolvedValueOnce(asset).mockResolvedValueOnce(returned);
      await submit().send(status).expect(404);
      await submit().send(status).expect(200, saved);
      await restart(service(enabled));
      await submit().send(status).expect(200, saved);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
    });

    it('recovers only the recorded receipt when the original policy changes to EXPIRED', async () => {
      const body = await review();
      const saved = simulationResponseSchema.parse((await submit().send(body).expect(200)).body);
      if (saved.status !== 'SIMULATED' || !('receiptProof' in saved))
        throw new Error('Missing bound fixture receipt');
      const status = { ...body, operation: 'RENEWAL_STATUS' };
      // The reply was lost after completion. Change the stored status independently of validTo.
      await restart(service(enabled));
      findFirst.mockResolvedValue({ ...asset, policies: expiredPolicies });
      await submit().send(body).expect(422);
      await submit().send(status).expect(200, saved);
      const replay = await recover().send(recovery).expect(200);
      expect(replay.body).toMatchObject({
        status: 'RECOVERED',
        reference: saved.reference,
        selection: body.selection,
        ownershipBinding: body.ownershipBinding,
      });

      findFirst.mockResolvedValue({ ...returned, policies: expiredPolicies });
      await submit().send(status).expect(404);
      await recover().send(recovery).expect(200, { status: 'UNVERIFIED' });
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expectNotDisclosed(audit.mock.calls, [
        saved.reference,
        saved.receiptProof,
        body.ownershipBinding,
      ]);
    });

    it('leaves a lost provider reply unresolved when the policy changes to EXPIRED', async () => {
      const body = await loseReceipt();
      findFirst.mockResolvedValue({ ...asset, policies: expiredPolicies });
      await submit()
        .send({ ...body, operation: 'RENEWAL_STATUS' })
        .expect(422);
      await recover().send(recovery).expect(422);
      await submit().send(body).expect(422);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
    });

    it('does not reconcile an unresolved renewal after expiry', async () => {
      const body = await review();
      simulate.mockRejectedValueOnce(new Error('lost fixture reply'));
      await submit().send(body).expect(200, { status: 'UNVERIFIED' });
      jest.setSystemTime(new Date('2028-03-02T00:00:00Z'));
      const status = { ...body, operation: 'RENEWAL_STATUS' };
      await submit().send(status).expect(422);
      await submit().send(status).expect(422);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
    });

    it('never completes a bound attempt when eligibility expires during lookup', async () => {
      const body = await review();
      const status = { ...body, operation: 'RENEWAL_STATUS' };
      simulate.mockImplementationOnce(async function (
        this: FixtureNewSaleProvider,
        binding: string,
      ) {
        await recordReply.call(this, binding);
        throw new Error('lost fixture reply');
      });
      await submit().send(body).expect(200, { status: 'UNVERIFIED' });
      lookup.mockImplementationOnce(async function (this: FixtureNewSaleProvider, binding: string) {
        const reply = await readReply.call(this, binding);
        jest.setSystemTime(new Date('2028-03-02T00:00:00Z'));
        return reply;
      });
      await submit().send(status).expect(422);
      await submit().send(status).expect(422);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(1);
    });

    it('rejects mixed, unscoped or stale commands before dispatch', async () => {
      const body = await review();
      await request(app.getHttpServer())
        .get(quotePath)
        .query({ bindOwnership: 'true' })
        .expect(400);
      await post().send(body).expect(401);
      await submit().set('test-role', 'DRIVER').send(body).expect(403);
      await submit().set('test-org', 'org-b').send(body).expect(404);
      await submit().set('test-user', 'another').send(body).expect(404);
      await submit()
        .send({ ...body, ownershipGeneration: 7 })
        .expect(400);
      await submit()
        .send({ ...body, receipt: undefined })
        .expect(400);
      await submit()
        .send({ ...body, selection: { ...body.selection, coverageOverlap: true } })
        .expect(400);
      await submit()
        .send({
          ...body,
          selection: { ...body.selection, offer: { ...body.selection.offer, premiumMinor: '1' } },
        })
        .expect(422);
      expect(attempts.createMany).not.toHaveBeenCalled();
      findFirst.mockResolvedValueOnce({ ...asset, ownershipGeneration: 9 });
      await submit().send(body).expect(404);
      findFirst.mockResolvedValueOnce(asset).mockResolvedValue(returned);
      await submit().send(body).expect(404);
      expect(simulate).not.toHaveBeenCalled();
    });
  });

  it('rechecks the selected local price and binds the reviewed offer to the simulation receipt', async () => {
    const first = { ...offers.sampleA, premiumMinor: '9007199254740992' };
    const second = { ...offers.sampleB, premiumMinor: '9007199254740993' };
    const sampleA = { quote: jest.fn(() => ({ window, offer: first })) };
    const sampleB = { quote: jest.fn(async () => ({ window, offer: second })) };
    await restart(service(enabled, undefined, { quotes: { sampleA, sampleB } }));
    const getQuotes = () =>
      request(app.getHttpServer()).get(`/v1/assets/${assetId}/insurance-quotes`);
    await getQuotes().set('test-role', 'DRIVER').expect(403);
    await getQuotes().set('test-org', 'org-b').expect(404);
    expect(sampleA.quote).not.toHaveBeenCalled();
    expect(sampleB.quote).not.toHaveBeenCalled();

    const response = await getQuotes().expect(200).expect('Cache-Control', 'private, no-store');
    const comparison = insuranceComparisonSchema.parse(response.body);
    expect(comparison).toEqual({
      source: 'FIXTURE',
      window,
      offers: { sampleA: first, sampleB: second },
    });
    expect(sampleA.quote).toHaveBeenCalledWith(window);
    expect(sampleB.quote).toHaveBeenCalledWith(window);
    const offer = comparison.offers.sampleB;
    if (offer.status !== 'AVAILABLE') throw new Error('Expected available sample B');
    const reviewed = { ...selection, sample: 'sampleB', window: comparison.window, offer } as const;
    const token = 'sample-credential';
    const submit = () =>
      post()
        .set('Authorization', `Bearer ${token}`)
        .send({ selection: reviewed, receipt: 'BOUND_V1' });
    await post().send({ selection }).expect(422);
    sampleB.quote.mockResolvedValueOnce({
      window,
      offer: { ...second, premiumMinor: first.premiumMinor },
    });
    const stale = await submit().expect(422);
    expect(stale.text).not.toContain(second.premiumMinor);
    expect(attempts.createMany).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();

    const result = simulationResponseSchema.parse((await submit().expect(200)).body);
    if (result.status !== 'SIMULATED') throw new Error('Missing fixture result');
    expect(result).toHaveProperty(
      'receiptProof',
      expectedProof(token, result.reference, { selection: reviewed }),
    );
    await submit().expect(200, result);
    await post()
      .send({ selection: { ...selection, offer: first } })
      .expect(409);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  describe('sales through the selected offline quote adapter', () => {
    const first = { ...offers.sampleA, premiumMinor: '9007199254740992' };
    const second = { ...first, premiumMinor: '9007199254740993' };
    const token = 'sample-credential';
    const outage = 'private sibling outage';
    const caller = () => post().set('Authorization', `Bearer ${token}`);
    const reply = async (binding: string): Promise<unknown> => ({
      source: 'FIXTURE',
      binding,
      reference: randomUUID(),
    });
    const offline = (adapterId: string) => ({
      adapterId,
      quote: jest.fn(async () => ({ window, offer: first })),
      simulate: jest.fn(reply),
      lookup: jest.fn(reply),
    });

    const quoteRequest = (): request.Test =>
      request(app.getHttpServer()).get(`/v1/assets/${assetId}/insurance-quotes`);

    async function compare(query = quoteRequest()) {
      const { body } = await query.expect(200).expect('Cache-Control', 'private, no-store');
      const result = insuranceQuoteResponseSchema.parse(body);
      if (!result.saleBindings) throw new Error('Missing sale bindings');
      expect(result.saleBindings.sampleA).not.toEqual(result.saleBindings.sampleB);
      expect(body).not.toHaveProperty('ownershipBinding');
      return { ...result, bindings: result.saleBindings };
    }

    const compareForSale = () =>
      compare(
        quoteRequest().set('Authorization', `Bearer ${token}`).query({ includeOverlap: 'true' }),
      );

    function reviewedBody(
      review: Awaited<ReturnType<typeof compare>>,
      sample: 'sampleA' | 'sampleB',
    ) {
      const offer = review.offers[sample];
      if (offer.status !== 'AVAILABLE') throw new Error('Missing reviewed offer');
      return {
        selection: {
          kind: 'REVIEWED',
          sample,
          window: review.window,
          offer,
          coverageOverlap: review.coverageOverlap,
          adapterBinding: review.bindings[sample],
        },
        receipt: 'BOUND_V1',
      } as const;
    }

    async function reviewSale(sample: 'sampleA' | 'sampleB', siblingFails: boolean) {
      const quotes = { sampleA: offline('offline-a'), sampleB: offline('offline-b') };
      salePolicies = [overlappingPolicy];
      await restart(service(enabled, undefined, { quotes }));
      const review = await compareForSale();
      // An identical sibling price must never authorize switching adapters.
      expect(review.offers).toEqual({ sampleA: first, sampleB: first });
      expect(review.coverageOverlap).toBe(true);
      const body = reviewedBody(review, sample);
      const sibling = sample === 'sampleA' ? quotes.sampleB : quotes.sampleA;
      if (siblingFails) {
        sibling.quote
          .mockResolvedValueOnce({ window, offer: first })
          .mockRejectedValue(new Error(outage));
      }
      return { body, selected: quotes[sample], sibling };
    }

    function replaceWhilePricing(selected: ReturnType<typeof offline>): ReturnType<typeof offline> {
      const quotes = insurance['quotes'];
      const pinned = quotes?.newSaleAdapters;
      if (!quotes || !pinned) throw new Error('Missing fixture quotes');
      const replacement = offline(selected.adapterId);
      selected.quote.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        jest.replaceProperty(quotes, 'newSaleAdapters', { ...pinned, sampleB: replacement });
        return { window, offer: first };
      });
      return replacement;
    }

    function expectSaleAudit(status: 'SIMULATED' | 'FAILED'): void {
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'insurance.new-sale.simulation',
          operation: 'NEW_SALE_SIMULATION',
          organizationId: 'org-a',
          userId: 'user-sample',
          assetId,
          status,
        }),
      );
    }

    function expectRevalidation(
      { body, selected, sibling }: Awaited<ReturnType<typeof reviewSale>>,
      response: unknown,
      ...changedTerms: string[]
    ): void {
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      const [claim] = jest.mocked(attempts.createMany).mock.invocationCallOrder;
      for (const adapter of [selected, sibling]) {
        expect(adapter.quote).toHaveBeenCalledTimes(3);
        const [, beforeClaim, beforeDispatch] = adapter.quote.mock.invocationCallOrder;
        expect(beforeClaim).toBeLessThan(claim!);
        expect(beforeDispatch).toBeGreaterThan(claim!);
        expect(adapter.lookup).not.toHaveBeenCalled();
      }
      expect(sibling.simulate).not.toHaveBeenCalled();
      expect(simulate).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expectNotDisclosed(
        [
          audit.mock.calls,
          jest.mocked(attempts.createMany).mock.calls,
          jest.mocked(attempts.updateMany).mock.calls,
          response,
        ],
        [
          token,
          key,
          outage,
          sibling.adapterId,
          selected.adapterId,
          body.selection.adapterBinding,
          first.premiumMinor,
          first.deductibleMinor,
          ...changedTerms,
        ],
      );
    }

    it.each(['sampleA', 'sampleB'] as const)(
      'compares identical prices but only simulates the authorized %s',
      async (active) => {
        const disabled = active === 'sampleA' ? 'sampleB' : 'sampleA';
        const selected = { ...offline('local-simulator'), capability: 'SIMULATION' as const };
        const comparison = {
          adapterId: 'local-pricing',
          quote: jest.fn(async () => ({ window, offer: first })),
          capability: 'COMPARISON_ONLY' as const,
        };
        const quotes =
          active === 'sampleA'
            ? { sampleA: selected, sampleB: comparison }
            : { sampleA: comparison, sampleB: selected };
        await restart(service(enabled, undefined, { quotes }));
        const review = await compareForSale();
        expect(review.offers).toEqual({ sampleA: first, sampleB: first });
        expect(review.saleCapabilities).toEqual({
          [disabled]: 'COMPARISON_ONLY',
          [active]: 'SIMULATION',
        });
        expect(review.bindings[disabled]).toBe('COMPARISON_ONLY');
        expect(review.bindings[active]).toHaveLength(43);
        const body = reviewedBody(review, active);
        const forged = { ...body, selection: { ...body.selection, sample: disabled } };
        await caller().send(forged).expect(422);
        await caller()
          .send({ ...forged, operation: 'NEW_SALE_STATUS' })
          .expect(422);
        await caller()
          .send({ ...forged, selection: { ...forged.selection, adapterBinding: undefined } })
          .expect(422);
        await caller().send(reviewedBody(review, disabled)).expect(400);
        await caller().set('test-role', 'DRIVER').send(body).expect(403);
        await caller().set('test-org', 'org-b').send(body).expect(404);
        expect(attempts.createMany).not.toHaveBeenCalled();
        expect(selected.simulate).not.toHaveBeenCalled();

        const response = await caller().send(body).expect(200);
        expect(response.body).toMatchObject({ status: 'SIMULATED' });
        await caller().send(body).expect(200, response.body);
        expectSaleAudit('SIMULATED');
        expect(attempts.createMany).toHaveBeenCalledTimes(1);
        expect(selected.simulate).toHaveBeenCalledTimes(1);
        expect(simulate).not.toHaveBeenCalled();
        expect(lookup).not.toHaveBeenCalled();
        expect(writePolicy).not.toHaveBeenCalled();
        expect(publish).not.toHaveBeenCalled();
        expectNotDisclosed(
          [response.body, audit.mock.calls],
          [
            first.premiumMinor,
            first.deductibleMinor,
            token,
            review.bindings[active],
            selected.adapterId,
            comparison.adapterId,
          ],
        );
      },
    );

    it('issues one local receipt only for a freshly selected price after both adapters were unavailable', async () => {
      const sampleA = offline('offline-a');
      const sampleB = offline('offline-b');
      sampleA.quote.mockRejectedValue(new Error(outage));
      sampleB.quote.mockRejectedValueOnce(new Error(outage));
      await restart(service(enabled, undefined, { quotes: { sampleA, sampleB } }));
      const initial = await compareForSale();
      expect(initial.offers).toEqual({
        sampleA: { status: 'UNAVAILABLE' },
        sampleB: { status: 'UNAVAILABLE' },
      });
      expectNotDisclosed(initial, [outage, sampleA.adapterId, sampleB.adapterId]);

      const recovered = await compareForSale();
      expect(recovered.window).toEqual(initial.window);
      expect(recovered.offers).toEqual({ sampleA: { status: 'UNAVAILABLE' }, sampleB: first });
      const stale = reviewedBody(recovered, 'sampleB');
      sampleB.quote.mockResolvedValue({ window, offer: second });
      const refused = await caller().send(stale).expect(422);
      expect(refused.body).toHaveProperty('code', ERROR_CODES.BUSINESS_RULE_VIOLATION);
      expectSaleAudit('FAILED');

      sampleA.quote.mockClear();
      sampleB.quote.mockClear();
      const body = reviewedBody(await compareForSale(), 'sampleB');
      expect(body.selection.offer).toEqual(second);
      await caller().set('test-role', 'DRIVER').send(body).expect(403);
      await caller().set('test-org', 'org-b').send(body).expect(404);
      expect(attempts.createMany).not.toHaveBeenCalled();
      expect(sampleB.simulate).not.toHaveBeenCalled();

      const response = await caller()
        .send(body)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      const receipt = simulationResponseSchema.parse(response.body);
      if (receipt.status !== 'SIMULATED') throw new Error('Missing fixture receipt');
      expect(receipt).toHaveProperty('receiptProof', expectedProof(token, receipt.reference, body));
      expectSaleAudit('SIMULATED');
      await caller().send(body).expect(200, receipt);
      await caller()
        .send({ ...body, operation: 'NEW_SALE_STATUS' })
        .expect(200, receipt);
      expectRevalidation(
        { body, selected: sampleB, sibling: sampleA },
        [refused.body, receipt],
        second.premiumMinor,
      );
      expect(sampleB.simulate).toHaveBeenCalledTimes(1);
      expect(writePolicy).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it('withholds a same-ID replacement during pricing until a fresh authorized sale review', async () => {
      const { body, selected, sibling } = await reviewSale('sampleB', false);
      const replacement = replaceWhilePricing(selected);
      const interrupted = await compareForSale();
      expect(interrupted.bindings.sampleB).toBe(body.selection.adapterBinding);
      expect(interrupted.offers).toEqual({ sampleA: first, sampleB: { status: 'UNAVAILABLE' } });
      const refused = await caller().send(body).expect(422);
      expect(refused.body).toHaveProperty('code', ERROR_CODES.BUSINESS_RULE_VIOLATION);
      expect(refused.body).toHaveProperty('message', 'Insurance offer changed or unavailable');
      expectSaleAudit('FAILED');
      expect(attempts.createMany).not.toHaveBeenCalled();
      expect(replacement.quote).not.toHaveBeenCalled();
      expectNotDisclosed(refused.body, [selected.adapterId, first.premiumMinor, token, key]);

      // Install a coherent pricing and dispatch pair. The new price differs by one rial.
      replacement.quote.mockResolvedValue({ window, offer: second });
      const quotes = { sampleA: sibling, sampleB: replacement };
      await restart(service(enabled, undefined, { quotes }));
      await caller().send(body).expect(422);
      sibling.quote.mockClear();
      replacement.quote.mockClear();
      const fresh = reviewedBody(await compareForSale(), 'sampleB');
      expect(fresh.selection.offer).toEqual(second);
      await caller().set('test-role', 'DRIVER').send(fresh).expect(403);
      await caller().set('test-org', 'org-b').send(fresh).expect(404);
      expect(attempts.createMany).not.toHaveBeenCalled();
      const response = await caller()
        .send(fresh)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      const receipt = simulationResponseSchema.parse(response.body);
      if (receipt.status !== 'SIMULATED') throw new Error('Missing fixture receipt');
      expect(receipt).toHaveProperty(
        'receiptProof',
        expectedProof(token, receipt.reference, fresh),
      );
      expectSaleAudit('SIMULATED');

      jest.setSystemTime(new Date(window.validFrom));
      await restart(service(enabled, undefined, { quotes }));
      await caller()
        .send({ ...fresh, operation: 'NEW_SALE_STATUS' })
        .expect(200, receipt);
      await caller().send(fresh).expect(200, receipt);
      expectRevalidation(
        { body: fresh, selected: replacement, sibling },
        receipt,
        second.premiumMinor,
      );
      await caller().set('Idempotency-Key', randomUUID()).send(fresh).expect(422);
      expect(selected.simulate).not.toHaveBeenCalled();
      expect(replacement.simulate).toHaveBeenCalledTimes(1);
      await expect(
        attempts.findMany({
          where: { organizationId: 'org-a', endpoint: 'insurance:new-sale:fixture:v1' },
          take: 2,
        }),
      ).resolves.toMatchObject([
        { state: 'COMPLETED', responseBody: { status: 'SIMULATED', reference: receipt.reference } },
      ]);
    });

    it('stops dispatch if the same-ID replacement happens while repricing after the claim', async () => {
      const sale = await reviewSale('sampleB', false);
      sale.selected.quote.mockResolvedValueOnce({ window, offer: first });
      const replacement = replaceWhilePricing(sale.selected);
      const refused = await caller().send(sale.body).expect(422);
      expectSaleAudit('FAILED');
      await caller().send(sale.body).expect(200, { status: 'UNVERIFIED' });
      expectRevalidation(sale, refused.body);
      expect(sale.selected.simulate).not.toHaveBeenCalled();
      expect(replacement.simulate).not.toHaveBeenCalled();
    });

    it('distinguishes a withheld receipt from a stale offer and recovers it without another sale', async () => {
      const sale = await reviewSale('sampleB', false);
      const { body, selected, sibling } = sale;
      const quotes = insurance['quotes'];
      const pinned = quotes?.newSaleAdapters;
      if (!quotes || !pinned) throw new Error('Missing fixture quotes');
      const replacement = offline('offline-c');
      const reference = randomUUID();
      selected.simulate.mockImplementationOnce(async (binding) => {
        jest.replaceProperty(quotes, 'newSaleAdapters', { ...pinned, sampleB: replacement });
        return { source: 'FIXTURE', binding, reference };
      });

      const withheld = await caller().send(body).expect(422);
      expect(withheld.body).toMatchObject({
        code: ERROR_CODES.BUSINESS_RULE_VIOLATION,
        message: 'Insurance sale receipt unavailable',
      });
      expectSaleAudit('FAILED');
      expectNotDisclosed([withheld.body, audit.mock.calls], [reference, replacement.adapterId]);

      await restart(
        service(enabled, undefined, { quotes: { sampleA: sibling, sampleB: selected } }),
      );
      const recovered = await caller()
        .send({ ...body, operation: 'NEW_SALE_STATUS' })
        .expect(200);
      expect(recovered.body).toMatchObject({
        status: 'SIMULATED',
        reference: `SIM-${reference}`,
        receiptProof: expectedProof(token, `SIM-${reference}`, body),
      });
      expectRevalidation(sale, withheld.body);
      expect(selected.simulate).toHaveBeenCalledTimes(1);
      expect(replacement.simulate).not.toHaveBeenCalled();
      expect(writePolicy).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it.each(['sampleA', 'sampleB'] as const)(
      'dispatches only the signed %s terms when the sibling fails after the claim',
      async (sample) => {
        const sale = await reviewSale(sample, true);
        const { body, selected } = sale;
        await post().send(body).expect(401);
        await caller().set('test-role', 'DRIVER').send(body).expect(403);
        await caller().set('test-org', 'org-b').send(body).expect(404);
        await caller().set('test-user', 'another').send(body).expect(422);
        expect(attempts.createMany).not.toHaveBeenCalled();

        // The rejected sibling settles first, even when the selected adapter is sampleA.
        selected.quote.mockImplementation(async () => {
          await new Promise<void>((resolve) => setImmediate(resolve));
          return { window, offer: first };
        });
        const response = await caller()
          .send(body)
          .expect(200)
          .expect('Cache-Control', 'private, no-store');
        const receipt = simulationResponseSchema.parse(response.body);
        if (receipt.status !== 'SIMULATED') throw new Error('Missing fixture receipt');
        const proof = expectedProof(token, receipt.reference, body);
        expect(receipt).toHaveProperty('receiptProof', proof);
        expectSaleAudit('SIMULATED');
        await caller().send(body).expect(200, receipt);
        await caller()
          .send({ ...body, operation: 'NEW_SALE_STATUS' })
          .expect(200, receipt);
        expectRevalidation(sale, response.body);
        expect(selected.simulate).toHaveBeenCalledTimes(1);
        expect(selected.simulate.mock.invocationCallOrder[0]).toBeGreaterThan(
          selected.quote.mock.invocationCallOrder[2]!,
        );
        expect(attempts.createMany).toHaveBeenCalledWith({
          data: expect.objectContaining({
            organizationId: 'org-a',
            key: hashRequest({ organizationId: 'org-a', key }),
            requestHash: selected.simulate.mock.calls[0]?.[0],
          }),
          skipDuplicates: true,
        });
        expectNotDisclosed(audit.mock.calls, [receipt.reference, proof]);
        expectNotDisclosed(jest.mocked(attempts.updateMany).mock.calls, [proof]);
      },
    );

    it.each([
      { sample: 'sampleA', field: 'premium', changed: second, siblingFails: false },
      {
        sample: 'sampleB',
        field: 'deductible',
        changed: { ...first, deductibleMinor: offers.sampleB.deductibleMinor },
        siblingFails: false,
      },
      { sample: 'sampleA', field: 'premium', changed: second, siblingFails: true },
    ] as const)(
      'stops dispatch when the signed $field changes after the claim (sibling fails: $siblingFails)',
      async ({ sample, changed, siblingFails }) => {
        const sale = await reviewSale(sample, siblingFails);
        const { body, selected } = sale;
        selected.quote
          .mockResolvedValueOnce({ window, offer: first })
          .mockResolvedValue({ window, offer: changed });
        const rejected = await caller().send(body).expect(422);
        expect(rejected.body).toHaveProperty('code', ERROR_CODES.BUSINESS_RULE_VIOLATION);
        expect(rejected.body).toHaveProperty('message', 'Insurance offer changed or unavailable');
        expectSaleAudit('FAILED');
        const outcome = { status: 'UNVERIFIED' };
        expect(attempts.updateMany).toHaveBeenCalledWith({
          where: expect.objectContaining({ organizationId: 'org-a', state: 'IN_PROGRESS' }),
          data: expect.objectContaining({ state: 'COMPLETED', responseBody: outcome }),
        });

        selected.quote.mockResolvedValue({ window, offer: first });
        await caller()
          .send({ ...body, operation: 'NEW_SALE_STATUS' })
          .expect(200, outcome);
        const pending = { ...body, operation: 'NEW_SALE_STATUS', includeRefusal: true };
        await post().send(pending).expect(401);
        await caller().set('test-role', 'DRIVER').send(pending).expect(403);
        await caller().set('test-org', 'org-b').send(pending).expect(404);
        await caller().set('test-user', 'another').send(pending).expect(422);
        await caller().set('Idempotency-Key', randomUUID()).send(pending).expect(200, outcome);
        await caller()
          .send({ ...body, includeRefusal: true })
          .expect(400);
        const status = await caller()
          .send(pending)
          .expect(200)
          .expect('Cache-Control', 'private, no-store');
        expect(status.body).toEqual({
          status: 'PRE_DISPATCH_REFUSED',
          refusalProof: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
        });
        expect(audit).toHaveBeenCalledWith(
          expect.objectContaining({
            action: 'insurance.new-sale.simulation',
            operation: 'NEW_SALE_STATUS',
            organizationId: 'org-a',
            userId: 'user-sample',
            assetId,
            status: 'PRE_DISPATCH_REFUSED',
          }),
        );
        expectNotDisclosed(
          [audit.mock.calls, jest.mocked(attempts.updateMany).mock.calls],
          [status.body.refusalProof],
        );
        await caller().send(body).expect(200, outcome);
        await caller()
          .send({ ...body, selection: { ...body.selection, offer: changed } })
          .expect(409);
        expectRevalidation(sale, rejected.body, changed.premiumMinor, changed.deductibleMinor);
        expect(selected.simulate).not.toHaveBeenCalled();
      },
    );

    it.each(['timed out', 'interrupted', 'ambiguous'])(
      'recovers only a unique accepted adapter price after UTC rollover without repricing (%s)',
      async (completion) => {
        const { body, selected, sibling } = await reviewSale('sampleB', false);
        const shared = new InMemoryFixtureAcknowledgements();
        const accepted = jest.spyOn(shared, 'recordIfAbsent');
        const provider = new FixtureNewSaleProvider(shared, 'LOSE_REPLY_AFTER_ACCEPTANCE');
        selected.simulate.mockImplementation(provider.simulate.bind(provider));
        selected.lookup.mockImplementation(provider.lookup.bind(provider));
        const uncertain = { status: 'UNVERIFIED' };
        if (completion === 'interrupted') {
          jest.mocked(attempts.updateMany).mockRejectedValueOnce(new Error('Lost completion'));
          await caller().send(body).expect(500);
        } else {
          await caller().send(body).expect(200, uncertain);
        }
        await caller().send(savedSale(body.selection)).expect(200, uncertain);
        expect(selected.lookup).not.toHaveBeenCalled();
        if (completion === 'ambiguous') {
          await caller().set('Idempotency-Key', randomUUID()).send(body).expect(200, uncertain);
        }
        expect(accepted).toHaveBeenCalledTimes(completion === 'ambiguous' ? 2 : 1);
        const [{ reference }] = accepted.mock.calls[0]!;
        for (const adapter of [selected, sibling]) {
          adapter.quote.mockClear().mockRejectedValue(new Error(outage));
        }
        jest.setSystemTime(new Date(window.validFrom));
        salePolicies = [];
        await restart(
          service(enabled, undefined, { quotes: { sampleA: sibling, sampleB: selected } }),
        );
        const recovery = { operation: 'NEW_SALE_RECOVERY', receipt: 'BOUND_V1' };
        const reviewedRecovery = {
          ...recovery,
          operation: 'NEW_SALE_REVIEW_RECOVERY',
          review: { selection: body.selection },
        };
        if (completion === 'ambiguous') {
          await caller().send(recovery).expect(200, uncertain);
          await caller().send(reviewedRecovery).expect(200, uncertain);
          expect(selected.lookup).not.toHaveBeenCalled();
          expect(selected.simulate).toHaveBeenCalledTimes(2);
          expect(sibling.lookup).not.toHaveBeenCalled();
          expect(sibling.simulate).not.toHaveBeenCalled();
          expect(selected.quote).not.toHaveBeenCalled();
          expect(sibling.quote).not.toHaveBeenCalled();
          return;
        }
        await caller().set('test-user', 'another').send(recovery).expect(200, uncertain);
        await caller().set('test-org', 'org-b').send(recovery).expect(404);
        const [claim] = await attempts.findMany({
          where: { organizationId: 'org-a', endpoint: 'insurance:new-sale:fixture:v1' },
          take: 1,
        });
        const parts = claim!.claimToken.split('.');
        expect(parts[0]).toBe('v3');
        parts[2] = (parts[2]!.startsWith('A') ? 'B' : 'A') + parts[2]!.slice(1);
        jest
          .mocked(attempts.findMany)
          .mockResolvedValueOnce([{ ...claim!, claimToken: parts.join('.') }]);
        await caller().send(recovery).expect(200, uncertain);
        expect(selected.lookup).not.toHaveBeenCalled();

        const { adapterBinding, coverageOverlap, ...selection } = body.selection;
        expect(coverageOverlap).toBe(true);
        const recover = (command = recovery) =>
          caller().set('Idempotency-Key', randomUUID()).send(command).expect(200);
        for (const response of [
          await recover(reviewedRecovery),
          await recover(),
          await recover(),
        ]) {
          expect(response.body).toMatchObject({
            status: 'RECOVERED',
            reference: 'SIM-' + reference,
            saleAdapterProof: expect.any(String),
            receiptProof: expect.any(String),
          });
          expect(response.body.selection).toEqual(selection);
          expectNotDisclosed(response.body, [adapterBinding, selected.adapterId, outage]);
        }
        expect(selected.lookup.mock.calls).toEqual(selected.simulate.mock.calls);
        expect(selected.simulate).toHaveBeenCalledTimes(1);
        expect(attempts.createMany).toHaveBeenCalledTimes(1);
        expect(sibling.lookup).not.toHaveBeenCalled();
        expect(sibling.simulate).not.toHaveBeenCalled();
        expect(selected.quote).not.toHaveBeenCalled();
        expect(sibling.quote).not.toHaveBeenCalled();
        expectNotDisclosed(
          [
            audit.mock.calls,
            jest.mocked(attempts.createMany).mock.calls,
            jest.mocked(attempts.updateMany).mock.calls,
          ],
          [
            token,
            key,
            adapterBinding,
            selected.adapterId,
            first.premiumMinor,
            first.deductibleMinor,
          ],
        );
      },
    );

    it('requires an authenticated, strictly bound sale review scoped to the current actor and owner', async () => {
      const { body, selected, sibling } = await reviewSale('sampleB', false);
      await caller().send(body).expect(200);
      const { selection } = body;
      const command = {
        operation: 'NEW_SALE_REVIEW_RECOVERY',
        receipt: 'BOUND_V1',
        review: { selection },
      };
      await post().send(command).expect(401);
      await caller().set('test-role', 'DRIVER').send(command).expect(403);
      for (const invalid of [
        { ...command, receipt: undefined },
        { ...command, review: undefined },
        { ...command, selection },
        { ...command, operation: 'NEW_SALE_RECOVERY' },
        { ...command, renewalPolicyId: 'INS_01J0000000000000000000000A' },
        { ...command, review: { selection, ownershipBinding: selection.adapterBinding } },
        { ...command, review: { selection: { ...selection, adapterBinding: undefined } } },
        { ...command, review: { selection: { ...selection, coverageOverlap: false } } },
        {
          ...command,
          review: { selection: { ...selection, offer: { ...first, premiumMinor: 1 } } },
        },
      ]) {
        await caller().send(invalid).expect(400);
      }
      await caller().set('test-org', 'org-b').send(command).expect(404);
      const uncertain = { status: 'UNVERIFIED' };
      await caller().set('test-user', 'another').send(command).expect(200, uncertain);
      expect(attempts.findMany).not.toHaveBeenCalled();
      await caller()
        .send({ ...command, review: { selection: { ...selection, offer: second } } })
        .expect(200, uncertain);
      findFirst.mockResolvedValue({
        organizationId: 'org-a',
        status: 'ACTIVE',
        ownershipGeneration: 2,
        transfers: [{ id: 'moved' }, { id: 'returned' }],
      });
      await caller().send(command).expect(200, uncertain);
      expect(selected.lookup).not.toHaveBeenCalled();
      expect(selected.simulate).toHaveBeenCalledTimes(1);
      expect(sibling.simulate).not.toHaveBeenCalled();
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    });

    function savedSale(selection: ReturnType<typeof reviewedBody>['selection']) {
      return {
        operation: 'NEW_SALE_REVIEW_RECOVERY',
        receipt: 'BOUND_V1',
        review: { selection, attemptReference: hashRequest({ organizationId: 'org-a', key }) },
      } as const;
    }

    it('offers only opaque choices for completed identical sales and returns the selected receipt', async () => {
      const { body, selected, sibling } = await reviewSale('sampleB', false);
      const secondKey = randomUUID();
      const issue = async (id: string) => {
        const response = await caller().set('Idempotency-Key', id).send(body).expect(200);
        const receipt = simulationResponseSchema.parse(response.body);
        if (receipt.status !== 'SIMULATED') throw new Error('Missing receipt');
        return receipt.reference;
      };
      const original = [await issue(key), await issue(secondKey)];
      expect(new Set(original).size).toBe(2);
      selected.quote.mockClear();
      sibling.quote.mockClear();
      await restart(
        service(enabled, undefined, { quotes: { sampleA: sibling, sampleB: selected } }),
      );
      const recover = () => caller().set('Idempotency-Key', randomUUID());
      const automatic = { operation: 'NEW_SALE_RECOVERY', receipt: 'BOUND_V1' };
      const reviewed = {
        ...automatic,
        operation: 'NEW_SALE_REVIEW_RECOVERY',
        review: { selection: body.selection },
      };
      const list = async (query: typeof automatic) => {
        const response = await recover()
          .send(query)
          .expect(200)
          .expect('Cache-Control', 'private, no-store');
        const result = simulationResponseSchema.parse(response.body);
        if (result.status !== 'CHOICES') throw new Error('Missing choices');
        expect(result.choices).toHaveLength(2);
        expect(new Set(result.choices).size).toBe(2);
        expectNotDisclosed(response.body, [
          ...original,
          token,
          key,
          secondKey,
          savedSale(body.selection).review.attemptReference,
          body.selection.adapterBinding,
          first.premiumMinor,
          selected.adapterId,
        ]);
        return result;
      };
      const available = await list(automatic);
      const repeated = await list(automatic);
      expect(repeated.choices).toEqual(available.choices);
      expect(repeated.choicesProof).not.toEqual(available.choicesProof);
      const matching = await list(reviewed);
      expect(matching.choices).not.toEqual(available.choices);
      const [choice] = available.choices;
      const selectedQuery = { ...automatic, choice };
      const uncertain = { status: 'UNVERIFIED' };
      await post().send(selectedQuery).expect(401);
      await recover().set('test-role', 'DRIVER').send(selectedQuery).expect(403);
      await recover().set('test-org', 'org-b').send(selectedQuery).expect(404);
      await recover().set('test-user', 'another').send(selectedQuery).expect(200, uncertain);
      await recover()
        .send({ ...reviewed, choice })
        .expect(200, uncertain);
      await recover()
        .send({ ...automatic, choice: 'sc1_' + 'f'.repeat(64) })
        .expect(200, uncertain);
      await recover()
        .send({ ...automatic, choice: key })
        .expect(400);
      await recover()
        .send({ ...savedSale(body.selection), choice })
        .expect(400);
      await recover()
        .send({ ...body, choice })
        .expect(400);
      const received: string[] = [];
      for (const handle of available.choices) {
        const response = await recover()
          .send({ ...automatic, choice: handle })
          .expect(200);
        const result = simulationResponseSchema.parse(response.body);
        if (result.status !== 'RECOVERED') throw new Error('Missing chosen receipt');
        expect(result).toMatchObject({
          receiptProof: expect.any(String),
          saleAdapterProof: expect.any(String),
        });
        received.push(result.reference);
      }
      expect(received.sort()).toEqual(original.sort());
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ operation: automatic.operation, status: 'CHOICES' }),
      );
      expectNotDisclosed(audit.mock.calls, [
        ...available.choices,
        available.choicesProof,
        ...original,
        token,
        key,
        secondKey,
        first.premiumMinor,
      ]);
      expect(attempts.createMany).toHaveBeenCalledTimes(2);
      expect(attempts.updateMany).toHaveBeenCalledTimes(2);
      for (const adapter of [selected, sibling]) {
        expect(adapter.quote).not.toHaveBeenCalled();
        expect(adapter.lookup).not.toHaveBeenCalled();
        expect(adapter.simulate).toHaveBeenCalledTimes(adapter === selected ? 2 : 0);
      }
    });

    it('returns the original bound receipt when a simulator becomes comparison-only', async () => {
      const { body, selected, sibling } = await reviewSale('sampleB', false);
      const issued = simulationResponseSchema.parse((await caller().send(body).expect(200)).body);
      if (issued.status !== 'SIMULATED') throw new Error('Missing sale receipt');
      jest.setSystemTime(new Date(window.validFrom));
      salePolicies = [];
      selected.quote.mockClear();
      sibling.quote.mockClear();
      const quotes = {
        sampleA: sibling,
        sampleB: {
          adapterId: selected.adapterId,
          quote: selected.quote,
          capability: 'COMPARISON_ONLY' as const,
        },
      };
      await restart(service(enabled, undefined, { quotes }));
      audit.mockClear();
      const status = { ...body, operation: 'NEW_SALE_STATUS' };
      await post().send(status).expect(401);
      await caller().set('test-role', 'DRIVER').send(status).expect(403);
      await caller().set('test-org', 'org-b').send(status).expect(404);
      await caller().set('test-user', 'another').send(status).expect(422);
      await caller().set('Idempotency-Key', randomUUID()).send(body).expect(422);
      await caller()
        .send({ ...status, selection: { ...body.selection, offer: second } })
        .expect(422);
      expectSaleAudit('FAILED');
      for (const command of [status, body]) {
        await caller()
          .send(command)
          .expect('Cache-Control', 'private, no-store')
          .expect(200, issued);
      }
      expectSaleAudit('SIMULATED');
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'NEW_SALE_STATUS', status: 'SIMULATED' }),
      );
      expectNotDisclosed(
        [issued, audit.mock.calls],
        [
          key,
          token,
          body.selection.adapterBinding,
          first.premiumMinor,
          first.deductibleMinor,
          second.premiumMinor,
          selected.adapterId,
        ],
      );
      expectNotDisclosed(audit.mock.calls, [issued.reference]);
      expect(attempts.findMany).not.toHaveBeenCalled();
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      for (const adapter of [selected, sibling]) {
        expect(adapter.quote).not.toHaveBeenCalled();
        expect(adapter.lookup).not.toHaveBeenCalled();
        expect(adapter.simulate).toHaveBeenCalledTimes(adapter === selected ? 1 : 0);
      }
      expect(simulate).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expect(writePolicy).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    it('reads only the authenticated saved sale after UTC rollover and adapter retirement', async () => {
      const { body, selected, sibling } = await reviewSale('sampleB', false);
      const issued = simulationResponseSchema.parse((await caller().send(body).expect(200)).body);
      if (issued.status !== 'SIMULATED') throw new Error('Missing sale receipt');
      const command = savedSale(body.selection);
      const { attemptReference, selection } = command.review;
      const { adapterBinding, coverageOverlap, ...original } = selection;
      expect(coverageOverlap).toBe(true);
      const replacement = offline('offline-c');
      jest.setSystemTime(new Date(window.validFrom));
      salePolicies = [];
      selected.quote.mockClear();
      sibling.quote.mockClear();
      await restart(
        service(enabled, undefined, { quotes: { sampleA: sibling, sampleB: replacement } }),
      );
      const recover = () => caller().set('Idempotency-Key', randomUUID());
      await post().send(command).expect(401);
      await recover().set('test-role', 'DRIVER').send(command).expect(403);
      await recover().set('test-org', 'org-b').send(command).expect(404);
      const uncertain = { status: 'UNVERIFIED' };
      await recover().set('test-user', 'another').send(command).expect(200, uncertain);
      for (const invalid of [
        { attemptReference },
        { selection, attemptReference: key },
        { selection: { ...selection, adapterBinding: undefined }, attemptReference },
      ]) {
        await recover()
          .send({ ...command, review: invalid })
          .expect(400);
      }
      for (const changed of [
        { ...command.review, attemptReference: '0'.repeat(64) },
        { ...command.review, selection: { ...selection, offer: second } },
        { ...command.review, selection: { ...selection, adapterBinding: 'a'.repeat(43) } },
        { ...command.review, selection: { ...selection, coverageOverlap: undefined } },
        { ...command.review, selection: { ...selection, window: fixtureSaleWindow(new Date()) } },
        { selection },
      ]) {
        await recover()
          .send({ ...command, review: changed })
          .expect(200, uncertain);
      }
      await caller().send(body).expect(422);
      await caller()
        .send({ ...body, operation: 'NEW_SALE_STATUS' })
        .expect(422);
      for (const response of [
        await recover().send(command).expect(200),
        await recover().send(command).expect(200),
      ]) {
        expect(response.body).toMatchObject({
          status: 'RECOVERED',
          reference: issued.reference,
          saleAdapterProof: expect.any(String),
          receiptProof: expect.any(String),
        });
        expect(response.body.selection).toEqual(original);
        expectNotDisclosed(response.body, [
          attemptReference,
          adapterBinding,
          selected.adapterId,
          key,
        ]);
      }
      expect(attempts.findFirst).toHaveBeenLastCalledWith({
        where: {
          organizationId: 'org-a',
          endpoint: 'insurance:new-sale:fixture:v1',
          key: attemptReference,
          requestHash: expect.any(String),
        },
      });
      expect(attempts.findMany).not.toHaveBeenCalled();
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
      for (const adapter of [selected, sibling, replacement]) {
        expect(adapter.quote).not.toHaveBeenCalled();
        expect(adapter.lookup).not.toHaveBeenCalled();
        expect(adapter.simulate).toHaveBeenCalledTimes(adapter === selected ? 1 : 0);
      }
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({ operation: command.operation, status: 'RECOVERED' }),
      );
      expectNotDisclosed(audit.mock.calls, [
        token,
        key,
        attemptReference,
        issued.reference,
        adapterBinding,
        first.premiumMinor,
      ]);
    });

    it('withholds incomplete or substituted sale evidence and rechecks ownership after the read', async () => {
      const { body, selected } = await reviewSale('sampleB', false);
      await caller().send(body).expect(200);
      const command = savedSale(body.selection);
      const [row] = await attempts.findMany({
        where: { organizationId: 'org-a', endpoint: 'insurance:new-sale:fixture:v1' },
        take: 1,
      });
      if (!row) throw new Error('Missing saved sale');
      const reads = jest.mocked(attempts.findFirst);
      const [, tag, , seal] = row.claimToken.split('.');
      for (const changed of [
        { organizationId: 'org-b' },
        { endpoint: 'insurance:renewal:fixture:v1' },
        { key: '0'.repeat(64) },
        { createdAt: new Date(window.validFrom) },
        { claimToken: `v2.${tag}.${seal}` },
        { claimToken: seal! },
      ]) {
        reads.mockResolvedValueOnce({ ...row, ...changed });
        await caller().send(command).expect(200, { status: 'UNVERIFIED' });
      }
      const reference = `SIM-${randomUUID()}`;
      reads.mockResolvedValueOnce({ ...row, responseBody: { status: 'SIMULATED', reference } });
      const failed = await caller().send(command).expect(500);
      expectNotDisclosed(failed.body, [row.key, row.claimToken, reference, first.premiumMinor]);
      reads.mockClear();
      findFirst.mockImplementation(() => ({
        organizationId: 'org-a',
        status: 'ACTIVE',
        ownershipGeneration: reads.mock.calls.length ? 2 : 0,
        transfers: reads.mock.calls.length ? [{ id: 'moved' }, { id: 'returned' }] : [],
      }));
      await caller().send(command).expect(404);
      expect(reads).toHaveBeenCalledTimes(1);
      await caller().send(command).expect(200, { status: 'UNVERIFIED' });
      expect(selected.lookup).not.toHaveBeenCalled();
      expect(selected.simulate).toHaveBeenCalledTimes(1);
      expect(attempts.updateMany).toHaveBeenCalledTimes(1);
    });

    it.each(['completed', 'interrupted'])(
      'refuses new-sale recovery across mixed prices without redispatch (%s)',
      async (completion) => {
        const sampleA = offline('offline-a');
        const quotes = { sampleA, sampleB: offline('offline-b') };
        sampleA.quote.mockResolvedValue({ window, offer: offers.sampleA });
        await restart(service(enabled, undefined, { quotes }));
        const { selection: original } = reviewedBody(await compare(), 'sampleA');
        const first = await caller().send({ selection: original }).expect(200);
        expect(first.body.status).toBe('SIMULATED');
        const offer = { ...offers.sampleA, premiumMinor: '12000001' };
        sampleA.quote.mockResolvedValue({ window, offer });
        if (completion === 'interrupted') {
          jest
            .mocked(attempts.updateMany)
            .mockRejectedValueOnce(new Error('Interrupted completion'));
        }
        const second = await caller()
          .set('Idempotency-Key', 'second-sale-key')
          .send({ selection: { ...original, offer } })
          .expect(completion === 'interrupted' ? 500 : 200);
        if (completion === 'completed') expect(second.body.status).toBe('SIMULATED');

        await restart(service(enabled, undefined, { quotes }));
        await caller()
          .set('Idempotency-Key', 'sale-recovery-key')
          .send({ operation: 'NEW_SALE_RECOVERY', receipt: 'BOUND_V1' })
          .expect(200, { status: 'UNVERIFIED' });
        const requestPrices = {
          operation: 'NEW_SALE_RECOVERY',
          receipt: 'BOUND_V1',
          includePriceChoices: true,
        };
        const recover = () => caller().set('Idempotency-Key', randomUUID());
        await recover()
          .send({ ...requestPrices, includePriceChoices: false })
          .expect(400);
        await recover()
          .send({ ...savedSale(original), includePriceChoices: true })
          .expect(400);
        sampleA.quote.mockClear();
        const list = await recover()
          .send(requestPrices)
          .expect(200)
          .expect('Cache-Control', 'private, no-store');
        const result = simulationResponseSchema.parse(list.body);
        if (completion === 'interrupted') {
          expect(result).toEqual({ status: 'UNVERIFIED' });
        } else {
          if (result.status !== 'CHOICES') throw new Error('Missing sealed price choices');
          expect(result.choices).toHaveLength(2);
          expect(new Set(result.choices).size).toBe(2);
          const privateValues = [
            first.body.reference,
            second.body.reference,
            original.offer.premiumMinor,
            offer.premiumMinor,
            original.adapterBinding,
            token,
          ];
          expectNotDisclosed(list.body, privateValues);
          const selected = { ...requestPrices, choice: result.choices[0] };
          await post().send(selected).expect(401);
          await recover().set('test-role', 'DRIVER').send(selected).expect(403);
          await recover().set('test-org', 'org-b').send(selected).expect(404);
          await recover()
            .set('test-user', 'another')
            .send(selected)
            .expect(200, { status: 'UNVERIFIED' });
          const receipts = [];
          for (const choice of result.choices) {
            const response = await recover()
              .send({ ...requestPrices, choice })
              .expect(200);
            const receipt = simulationResponseSchema.parse(response.body);
            if (receipt.status !== 'RECOVERED') throw new Error('Missing sealed sale receipt');
            receipts.push({ reference: receipt.reference, selection: receipt.selection });
          }
          expect(receipts).toEqual(
            expect.arrayContaining([
              { reference: first.body.reference, selection },
              { reference: second.body.reference, selection: { ...selection, offer } },
            ]),
          );
          expectNotDisclosed(audit.mock.calls, [
            ...privateValues,
            ...result.choices,
            result.choicesProof,
          ]);
        }
        expect(sampleA.quote).not.toHaveBeenCalled();
        expect(writePolicy).not.toHaveBeenCalled();
        expect(sampleA.simulate).toHaveBeenCalledTimes(2);
        expect(sampleA.lookup).not.toHaveBeenCalled();
        expect(attempts.createMany).toHaveBeenCalledTimes(2);
      },
    );

    it('recovers the exact original adapter without fetching a quote or disclosing its binding', async () => {
      const sampleA = offline('offline-a');
      const sampleB = offline('offline-b');
      sampleA.quote.mockResolvedValue({ window, offer: offers.sampleA });
      await restart(service(enabled, undefined, { quotes: { sampleA, sampleB } }));
      const { bindings } = await compare();
      const issued = await caller()
        .send({ selection: { ...selection, adapterBinding: bindings.sampleA } })
        .expect(200);
      sampleA.quote.mockClear().mockRejectedValue(new Error('private outage'));
      jest.setSystemTime(new Date(window.validFrom));
      const recovery = { operation: 'NEW_SALE_RECOVERY', receipt: 'BOUND_V1' };
      const nonce = randomUUID();
      const result = await caller().set('Idempotency-Key', nonce).send(recovery).expect(200);
      expect(result.body).toMatchObject({ status: 'RECOVERED', selection });
      const receipt = simulationResponseSchema.parse(result.body);
      if (receipt.status !== 'RECOVERED') throw new Error('Missing recovered sale');
      const { reference, ownershipBinding } = receipt;
      expect(issued.body).toEqual({ status: 'SIMULATED', reference });
      const saleAdapterProof = createHmac('sha256', token)
        .update(
          JSON.stringify([
            'rasta:insurance-new-sale-adapter:v1',
            nonce,
            reference,
            bindings.sampleA,
          ]),
        )
        .digest('base64url');
      const receiptProof = createHmac('sha256', token)
        .update(
          JSON.stringify([
            'rasta:insurance-new-sale-recovery:v1',
            'org-a',
            'user-sample',
            assetId,
            nonce,
            reference,
            ownershipBinding,
            selection.sample,
            window.coverage,
            window.validFrom,
            window.validTo,
            selection.offer.currency,
            selection.offer.premiumMinor,
            selection.offer.deductibleMinor,
            saleAdapterProof,
          ]),
        )
        .digest('base64url');
      expect(receipt).toMatchObject({ saleAdapterProof, receiptProof });
      await caller().set('Idempotency-Key', nonce).send(recovery).expect(200, result.body);
      const again = await caller().set('Idempotency-Key', randomUUID()).send(recovery).expect(200);
      expect(again.body).toEqual({
        ...receipt,
        saleAdapterProof: expect.not.stringMatching(saleAdapterProof),
        receiptProof: expect.not.stringMatching(receiptProof),
      });
      expectNotDisclosed(result.body, [bindings.sampleA, sampleA.adapterId, 'private outage']);
      expectNotDisclosed(audit.mock.calls, [
        bindings.sampleA,
        saleAdapterProof,
        receiptProof,
        token,
      ]);
      expect(sampleA.quote).not.toHaveBeenCalled();
      expect(sampleA.lookup).not.toHaveBeenCalled();

      const replacement = offline('offline-c');
      replacement.quote.mockResolvedValue({ window, offer: offers.sampleA });
      await restart(service(enabled, undefined, { quotes: { sampleA: replacement, sampleB } }));
      await caller().send(recovery).expect(200, { status: 'UNVERIFIED' });
      expect(replacement.quote).not.toHaveBeenCalled();
      expect(replacement.lookup).not.toHaveBeenCalled();
      expect(replacement.simulate).not.toHaveBeenCalled();
      expect(sampleA.simulate).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    });

    it('requires fresh acceptance after recovery and claims only the selected B price and adapter', async () => {
      const sampleA = offline('offline-a');
      const sampleB = offline('offline-b');
      await restart(service(enabled, undefined, { quotes: { sampleA, sampleB } }));
      const { bindings } = await compare();
      const reviewed = {
        ...selection,
        sample: 'sampleB',
        offer: first,
        adapterBinding: bindings.sampleB,
      } as const;
      await post()
        .send({ selection: { ...selection, offer: first } })
        .expect(422);
      await post()
        .send({ selection: { ...reviewed, sample: 'sampleA' } })
        .expect(422);
      await post().set('test-role', 'DRIVER').send({ selection: reviewed }).expect(403);
      await post().set('test-org', 'org-b').send({ selection: reviewed }).expect(404);
      await post().set('test-user', 'another').send({ selection: reviewed }).expect(422);

      sampleB.quote.mockRejectedValue(new Error('private outage'));
      expect((await compare()).offers).toEqual({
        sampleA: first,
        sampleB: { status: 'UNAVAILABLE' },
      });
      await post().send({ selection: reviewed }).expect(422);
      sampleA.quote.mockRejectedValue(new Error('private outage'));
      sampleB.quote.mockResolvedValue({ window, offer: second });
      const recovered = await compare();
      expect(recovered.offers).toEqual({ sampleA: { status: 'UNAVAILABLE' }, sampleB: second });
      await post().send({ selection: reviewed }).expect(422);
      expect(attempts.createMany).not.toHaveBeenCalled();

      const accepted = { ...reviewed, offer: second, adapterBinding: recovered.bindings.sampleB };
      const body = { selection: accepted, receipt: 'BOUND_V1' } as const;
      const result = simulationResponseSchema.parse((await caller().send(body).expect(200)).body);
      if (result.status !== 'SIMULATED') throw new Error('Missing fixture receipt');
      expect(result).toHaveProperty('receiptProof', expectedProof(token, result.reference, body));
      await caller().send(body).expect(200, result);
      await post().send({ selection: reviewed }).expect(409);
      expect(sampleB.simulate).toHaveBeenCalledTimes(1);
      expect(sampleB.simulate).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/));
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: 'org-a',
          endpoint: 'insurance:new-sale:fixture:v1',
          key: hashRequest({ organizationId: 'org-a', key }),
          requestHash: sampleB.simulate.mock.calls[0]?.[0],
        }),
        skipDuplicates: true,
      });
      expect(sampleA.simulate).not.toHaveBeenCalled();
      expect(simulate).not.toHaveBeenCalled();
      expectNotDisclosed(
        [audit.mock.calls, jest.mocked(attempts.createMany).mock.calls, result],
        [
          sampleA.adapterId,
          sampleB.adapterId,
          accepted.adapterBinding,
          second.premiumMinor,
          'private outage',
        ],
      );
    });

    it('refuses same-price substitution and reconciles a timeout only with the original adapter', async () => {
      jest.useFakeTimers({
        now,
        doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'queueMicrotask'],
      });
      const sampleA = offline('offline-a');
      const sampleB = offline('offline-b');
      const replacement = offline('offline-c');
      const startWith = (adapter: typeof sampleA) =>
        restart(service(enabled, undefined, { quotes: { sampleA: adapter, sampleB } }));
      await startWith(sampleA);
      const { bindings } = await compare();
      const accepted = { ...selection, offer: first, adapterBinding: bindings.sampleA };
      const body = { selection: accepted, receipt: 'BOUND_V1' } as const;
      const status = { ...body, operation: 'NEW_SALE_STATUS' };
      await startWith(replacement);
      await caller().send(body).expect(422);
      expect(attempts.createMany).not.toHaveBeenCalled();

      let dispatched!: () => void;
      const started = new Promise<void>((resolve) => {
        dispatched = resolve;
      });
      sampleA.simulate.mockImplementation(() => {
        dispatched();
        return new Promise<never>(() => undefined);
      });
      await startWith(sampleA);
      const pending = caller().send(body).expect(200, { status: 'UNVERIFIED' }).then();
      await started;
      await jest.advanceTimersByTimeAsync(IN_FLIGHT_WAIT_MS);
      await pending;
      await caller().send(body).expect(200, { status: 'UNVERIFIED' });
      await startWith(replacement);
      replacement.quote.mockClear();
      sampleB.quote.mockClear();
      await caller().send(status).expect(422);
      expect(replacement.quote).not.toHaveBeenCalled();
      expect(sampleB.quote).not.toHaveBeenCalled();
      const other = (await compare()).bindings.sampleA;
      await caller()
        .send({ ...status, selection: { ...accepted, adapterBinding: other } })
        .expect(409);
      expect(replacement.lookup).not.toHaveBeenCalled();
      expect(replacement.simulate).not.toHaveBeenCalled();

      sampleA.quote.mockResolvedValue({ window, offer: second });
      await startWith(sampleA);
      sampleA.quote.mockClear();
      sampleB.quote.mockClear();
      await caller()
        .send({ ...status, selection: { ...accepted, offer: second } })
        .expect(409);
      expect(sampleA.lookup).not.toHaveBeenCalled();
      sampleA.lookup.mockResolvedValueOnce(await reply('wrong-attempt'));
      await caller().send(status).expect(200, { status: 'UNVERIFIED' });
      jest.setSystemTime(new Date('2028-03-02T00:00:00Z'));
      sampleA.quote.mockRejectedValueOnce(new Error('offline'));
      const recovered = simulationResponseSchema.parse(
        (await caller().send(status).expect(200)).body,
      );
      if (recovered.status !== 'SIMULATED') throw new Error('Missing original receipt');
      expect(recovered).toHaveProperty(
        'receiptProof',
        expectedProof(token, recovered.reference, body),
      );
      expect(sampleA.quote).not.toHaveBeenCalled();
      expect(sampleB.quote).not.toHaveBeenCalled();
      await caller().send(body).expect(200, recovered);
      await caller().send(status).expect(200, recovered);
      expect(sampleA.lookup.mock.calls).toEqual([
        ...sampleA.simulate.mock.calls,
        ...sampleA.simulate.mock.calls,
      ]);
      expect(sampleA.simulate).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(sampleB.simulate).not.toHaveBeenCalled();
      expect(sampleB.lookup).not.toHaveBeenCalled();
      expect(simulate).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
    });
  });

  it('replays one receipt across concurrent requests and a restart without policy or payment effects', async () => {
    const response = await request(app.getHttpServer())
      .get(`/v1/assets/${assetId}/insurance-quotes`)
      .expect(200);
    const comparison = insuranceComparisonSchema.parse(response.body);
    const body = {
      selection: { ...selection, window: comparison.window, offer: comparison.offers.sampleA },
    };
    const submit = () => post().send(body).expect(200).expect('Cache-Control', 'private, no-store');
    const [first, retry] = await Promise.all([submit(), submit()]);
    expect(first.body).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
    expect(retry.body).toEqual(first.body);
    await restart(service(enabled));
    expect((await submit()).body).toEqual(first.body);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(attempts.updateMany).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith({
      action: 'insurance.new-sale.simulation',
      operation: 'NEW_SALE_SIMULATION',
      userId: 'user-sample',
      organizationId: 'org-a',
      assetId,
      requestId: 'req-sample',
      correlationId: 'corr-sample',
      status: 'SIMULATED',
    });
  });

  it.each(['sampleA', 'sampleB'] as const)(
    'binds a confirmed %s receipt to the authenticated request on replay',
    async (sample) => {
      const offer = offers[sample];
      if (offer.status !== 'AVAILABLE') throw new Error('Expected available fixture');
      const reviewed = { ...selection, sample, offer };
      const body = { selection: reviewed, receipt: 'BOUND_V1' };
      const token = 'sample-credential';
      const submit = () => post().set('Authorization', `Bearer ${token}`).send(body).expect(200);
      await post().send(body).expect(401);
      await post()
        .set('Authorization', `Bearer ${token}`)
        .set('test-org', 'org-b')
        .send(body)
        .expect(404);
      expect(simulate).not.toHaveBeenCalled();
      const result = simulationResponseSchema.parse((await submit()).body);
      if (result.status !== 'SIMULATED') throw new Error('Missing fixture result');
      expect(result).toHaveProperty(
        'receiptProof',
        expectedProof(token, result.reference, { selection: reviewed }),
      );
      expect((await submit()).body).toEqual(result);
      await post()
        .send({ selection: reviewed })
        .expect(200, { status: result.status, reference: result.reference });
      expect(simulate).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects altered prices and expired windows without consuming the key', async () => {
    const offer = { ...selection.offer, premiumMinor: '9999999999' };
    const stale = fixtureSaleWindow(new Date('2028-02-27T15:00:00Z'));
    const changed = await post()
      .send({ selection: { ...selection, offer } })
      .expect(422);
    expect(changed.text).not.toContain(offer.premiumMinor);
    await post()
      .send({ selection: { ...selection, coverageOverlap: true } })
      .expect(422);
    await post()
      .send({ selection: { ...selection, window: stale } })
      .expect(422);
    expect(attempts.createMany).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    await post().send({ selection }).expect(200);
  });

  it('requires a valid key and only the reviewed new-sale terms', async () => {
    await request(app.getHttpServer()).post(path).send({ selection }).expect(400);
    await post().set('Idempotency-Key', 'short').send({ selection }).expect(400);
    await post().set('Idempotency-Key', 'x'.repeat(256)).send({ selection }).expect(400);
    await post()
      .send({ selection: { ...selection, kind: 'AUTO' } })
      .expect(400);
    await post().send({ selection, organizationId: 'org-b' }).expect(400);
    for (const coverageOverlap of [false, null, 'true', { id: 'private' }]) {
      await post()
        .send({ selection: { ...selection, coverageOverlap } })
        .expect(400);
    }
    await authorized()
      .send({ selection, ownershipBinding: 'x'.repeat(43) })
      .expect(400);
    await post().query({ renewalPolicyId: 'other' }).send({ selection }).expect(400);
    const offer = { ...selection.offer, premiumMinor: 123 };
    await post()
      .send({ selection: { ...selection, offer } })
      .expect(400);
    expect(findFirst).not.toHaveBeenCalled();
    expect(attempts.findFirst).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
  });

  it('checks role, module and current organization before any receipt lookup', async () => {
    await post().set('test-role', 'DRIVER').send({ selection }).expect(403);
    await restart(service(undefined));
    await post().send({ selection }).expect(403);
    expect(findFirst).not.toHaveBeenCalled();
    await restart(service(enabled));
    await post().set('test-org', 'org-b').send({ selection }).expect(404);
    expect(attempts.findFirst).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    await post().send({ selection }).expect(200);
    jest.mocked(attempts.findFirst).mockClear();
    findFirst.mockResolvedValue(null);
    await post().send({ selection }).expect(404);
    expect(attempts.findFirst).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('binds a key to the actor and exact offer', async () => {
    await post().send({ selection }).expect(200);
    await post().set('test-user', 'another').send({ selection }).expect(409);
    await post()
      .send({ selection: { ...selection, sample: 'sampleB', offer: offers.sampleB } })
      .expect(409);
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  const statusRequest = { selection, receipt: 'BOUND_V1', operation: 'NEW_SALE_STATUS' };
  const authorized = () => post().set('Authorization', 'Bearer sample-credential');

  describe('lost new-sale receipt', () => {
    const recovery = { operation: 'NEW_SALE_RECOVERY', receipt: 'BOUND_V1' };
    const recover = (nonce = randomUUID()): request.Test =>
      authorized().set('Idempotency-Key', nonce).send(recovery);
    const returned = {
      organizationId: 'org-a',
      status: 'ACTIVE',
      ownershipGeneration: 2,
      transfers: [{ id: 'moved' }, { id: 'returned' }],
    };

    async function loseReceipt(): Promise<void> {
      const shared = new InMemoryFixtureAcknowledgements();
      await restart(
        service(enabled, undefined, {
          newSale: new FixtureNewSaleProvider(shared, 'LOSE_REPLY_AFTER_ACCEPTANCE'),
        }),
      );
      await authorized()
        .send({ selection, receipt: 'BOUND_V1' })
        .expect(200, { status: 'UNVERIFIED' });
      await restart(service(enabled, undefined, { newSale: new FixtureNewSaleProvider(shared) }));
    }

    it('recovers an exact untagged v1 receipt alongside another actor’s tagged sale', async () => {
      const first = await authorized().send({ selection }).expect(200);
      const where = {
        organizationId: 'org-a',
        endpoint: 'insurance:new-sale:fixture:v1',
        key: hashRequest({ organizationId: 'org-a', key }),
      };
      const current = await attempts.findFirst({ where });
      if (!current) throw new Error('Missing fixture claim');
      const { requestHash, claimToken, state } = current;
      const outcome = { status: 'SIMULATED', reference: first.body.reference };
      const legacySeal = hashRequest({ ...where, requestHash, responseStatus: 200, outcome });
      await expect(
        attempts.updateMany({
          where: { ...where, requestHash, claimToken, state },
          data: { claimToken: legacySeal },
        }),
      ).resolves.toEqual({ count: 1 });
      await authorized()
        .set('test-user', 'another')
        .set('Idempotency-Key', 'other-actor-key')
        .send({ selection })
        .expect(200);
      await restart(service(enabled));
      const result = await recover().expect(200);
      expect(result.body).toMatchObject({
        status: 'RECOVERED',
        reference: outcome.reference,
        selection,
      });
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('recovers a unique sale beyond 1,024 claims without redispatch', async () => {
      await seedHistory('insurance:new-sale:fixture:v1');
      await loseReceipt();
      jest.setSystemTime(new Date('2028-03-02T00:00:00Z'));
      const result = await recover().expect(200);
      expect(result.body).toEqual({
        status: 'RECOVERED',
        reference: expect.stringMatching(/^SIM-/),
        selection,
        ownershipBinding: expect.any(String),
        receiptProof: expect.any(String),
      });
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    });

    it('retries only the original lookup after restart, lost storage and a date change', async () => {
      await loseReceipt();
      const compare = jest.spyOn(insurance, 'compareQuotes');
      jest.setSystemTime(new Date('2028-03-02T00:00:00Z'));
      lookup.mockRejectedValueOnce(new Error('private lookup error'));
      const nonce = randomUUID();
      await recover(nonce).expect(200, { status: 'UNVERIFIED' });
      const response = await recover(nonce)
        .expect('Cache-Control', /no-store/)
        .expect(200);
      const receipt = simulationResponseSchema.parse(response.body);
      if (receipt.status !== 'RECOVERED') throw new Error('Missing receipt');
      const { reference, ownershipBinding } = receipt;
      const proof = createHmac('sha256', 'sample-credential')
        .update(
          JSON.stringify([
            'rasta:insurance-new-sale-recovery:v1',
            'org-a',
            'user-sample',
            assetId,
            nonce,
            reference,
            ownershipBinding,
            selection.sample,
            window.coverage,
            window.validFrom,
            window.validTo,
            selection.offer.currency,
            selection.offer.premiumMinor,
            selection.offer.deductibleMinor,
          ]),
        )
        .digest('base64url');
      expect(response.body).toEqual({
        status: 'RECOVERED',
        reference,
        ownershipBinding,
        selection,
        receiptProof: proof,
      });
      await recover(nonce).expect(200, response.body);
      const again = await recover().expect(200);
      expect(again.body).toEqual({ ...receipt, receiptProof: expect.not.stringMatching(proof) });
      expect(compare).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'NEW_SALE_RECOVERY',
          status: 'RECOVERED',
        }),
      );
      expectNotDisclosed(audit.mock.calls, [
        'sample-credential',
        'private lookup error',
        nonce,
        proof,
        reference,
        ownershipBinding,
        selection.offer.premiumMinor,
        selection.offer.deductibleMinor,
      ]);
    });

    it('rejects unbound or mixed commands and never reveals another tenant, actor or owner’s receipt', async () => {
      await loseReceipt();
      await post().send(recovery).expect(401);
      await authorized().set('test-role', 'DRIVER').send(recovery).expect(403);
      await authorized().send({ operation: recovery.operation }).expect(400);
      await authorized()
        .send({ ...recovery, selection })
        .expect(400);
      await authorized()
        .send({ ...recovery, renewalPolicyId: 'INS_01J0000000000000000000000A' })
        .expect(400);
      await authorized().set('test-org', 'org-b').send(recovery).expect(404);
      expect(attempts.findMany).not.toHaveBeenCalled();
      await authorized()
        .set('test-user', 'another')
        .send(recovery)
        .expect(200, { status: 'UNVERIFIED' });
      findFirst.mockResolvedValue(returned);
      await recover().expect(200, { status: 'UNVERIFIED' });
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    });

    it('discloses nothing when ownership changes during the lookup', async () => {
      await seedHistory('insurance:new-sale:fixture:v1');
      await loseReceipt();
      lookup.mockImplementationOnce(async function (this: FixtureNewSaleProvider, binding: string) {
        const reply = await readReply.call(this, binding);
        findFirst.mockResolvedValue(returned);
        return reply;
      });
      await recover().expect(404);
      await recover().expect(200, { status: 'UNVERIFIED' });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(1);
    });

    it('does not guess between pending and completed sales on different pages', async () => {
      await recover().expect(200, { status: 'UNVERIFIED' });
      expect(attempts.createMany).not.toHaveBeenCalled();
      await seedHistory('insurance:new-sale:fixture:v1', '8');
      await loseReceipt();
      await authorized()
        .set('Idempotency-Key', 'another-simulation-key')
        .send({ selection: { ...selection, sample: 'sampleB', offer: offers.sampleB } })
        .expect(200);
      await recover().expect(200, { status: 'UNVERIFIED' });
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(attempts.createMany).toHaveBeenCalledTimes(2);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('rechecks uniqueness if a second attempt arrives during lookup', async () => {
      await loseReceipt();
      lookup.mockImplementationOnce(async function (this: FixtureNewSaleProvider, binding: string) {
        const reply = await readReply.call(this, binding);
        await authorized().set('Idempotency-Key', randomUUID()).send({ selection }).expect(200);
        return reply;
      });
      await recover().expect(200, { status: 'UNVERIFIED' });
      await recover().expect(200, { status: 'UNVERIFIED' });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(attempts.createMany).toHaveBeenCalledTimes(2);
    });

    it('withholds the receipt on a short recheck after lookup, then reads the same sealed claim', async () => {
      await seedHistory('insurance:new-sale:fixture:v1');
      await loseReceipt();
      lookup.mockImplementationOnce(async function (this: FixtureNewSaleProvider, binding: string) {
        const reply = await readReply.call(this, binding);
        jest.mocked(attempts.findMany).mockResolvedValueOnce([]);
        return reply;
      });
      await recover().expect(200, { status: 'UNVERIFIED' });
      const verified = await recover().expect(200);
      expect(verified.body).toMatchObject({ status: 'RECOVERED', selection });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    });

    it('rejects repeated pages and count changes and keeps storage failures private', async () => {
      await seedHistory('insurance:new-sale:fixture:v1', 'f');
      await loseReceipt();
      const candidates = jest.mocked(attempts.findMany);
      const query = {
        where: { organizationId: 'org-a', endpoint: 'insurance:new-sale:fixture:v1' },
        orderBy: { key: 'asc' },
        take: 256,
      } as const;
      const rows = await attempts.findMany(query);
      expect(rows[0]!.key).toBe(hashRequest({ organizationId: 'org-a', key }));
      candidates.mockClear();
      candidates.mockResolvedValueOnce(rows).mockResolvedValueOnce(rows);
      await recover().expect(200, { status: 'UNVERIFIED' });
      expect(candidates).toHaveBeenCalledWith({
        ...query,
        select: { key: true, requestHash: true, claimToken: true, createdAt: true },
      });
      jest.mocked(attempts.count).mockResolvedValueOnce(recoveryHistorySize);
      await recover().expect(200, { status: 'UNVERIFIED' });
      candidates
        .mockResolvedValueOnce(rows)
        .mockRejectedValueOnce(new Error('private database detail'));
      const error = await recover().expect(500);
      expectNotDisclosed(
        [error.body, audit.mock.calls],
        ['private database detail', rows[0]!.key, rows[0]!.requestHash],
      );
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(attempts.createMany).toHaveBeenCalledTimes(1);
    });
  });

  it('never claims a missing attempt or treats an invalid status request as a sale', async () => {
    await post().send(statusRequest).expect(401);
    await authorized().send({ selection, operation: statusRequest.operation }).expect(400);
    await authorized()
      .send({ ...statusRequest, renewalPolicyId: 'INS_01J0000000000000000000000A' })
      .expect(400);
    await authorized().send(statusRequest).expect(200, { status: 'UNVERIFIED' });
    expect(attempts.createMany).not.toHaveBeenCalled();
    expect(attempts.updateMany).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('withholds the receipt and proof on A→B→A replay', async () => {
    const body = { selection, receipt: 'BOUND_V1' };
    const original = (await authorized().send(body).expect(200)).body;
    expect(original).toMatchObject({
      status: 'SIMULATED',
      reference: expect.any(String),
      receiptProof: expect.any(String),
    });
    findFirst.mockResolvedValue({
      organizationId: 'org-a',
      status: 'ACTIVE',
      ownershipGeneration: 2,
      transfers: [{ id: 'private-outbound' }, { id: 'private-return' }],
    });
    for (const payload of [statusRequest, body]) {
      const response = await authorized().send(payload).expect(409);
      expect(response.text).not.toContain(original.reference);
      expect(response.text).not.toContain(original.receiptProof);
      expect(response.text).not.toMatch(/ownershipBinding|private-outbound|private-return/);
    }
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('recovers a lost reply from the injected provider only for the reviewed sale and owner', async () => {
    const accepted = new InMemoryFixtureAcknowledgements();
    const id = randomUUID();
    const provider = {
      simulate: jest.fn(async (binding: string) => {
        await accepted.recordIfAbsent({ source: 'FIXTURE', binding, reference: id });
        throw new Error('private dispatch detail');
      }),
      lookup: jest.fn((binding: string) => accepted.lookup(binding)),
    } satisfies NewSaleProvider;
    await restart(service(enabled, undefined, { newSale: provider }));

    const response = await request(app.getHttpServer())
      .get(`/v1/assets/${assetId}/insurance-quotes`)
      .expect(200);
    const { window, offers } = insuranceComparisonSchema.parse(response.body);
    const offer = offers.sampleA;
    if (offer.status !== 'AVAILABLE') throw new Error('Missing new-sale offer');
    const reviewed = { ...selection, window, offer };
    const sale = { selection: reviewed, receipt: 'BOUND_V1' } as const;
    const status = { ...sale, operation: 'NEW_SALE_STATUS' };
    const premiumMinor = (BigInt(offer.premiumMinor) + 1n).toString();
    const changed = { ...reviewed, offer: { ...offer, premiumMinor } };
    await authorized()
      .send({ ...sale, selection: changed })
      .expect(422);
    await authorized().set('test-org', 'org-b').send(sale).expect(404);
    expect(attempts.createMany).not.toHaveBeenCalled();
    expect(provider.simulate).not.toHaveBeenCalled();

    const uncertain = { status: 'UNVERIFIED' };
    await authorized().send(sale).expect(200, uncertain);
    const [binding] = provider.simulate.mock.calls[0]!;
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    expect(attempts.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ organizationId: 'org-a', requestHash: binding }),
      }),
    );

    await restart(service(enabled, undefined, { newSale: provider }));
    await authorized().send(sale).expect(200, uncertain);
    for (const command of [sale, status]) {
      await post().send(command).expect(401);
      await authorized().set('test-role', 'DRIVER').send(command).expect(403);
      await authorized()
        .send({ ...command, selection: changed })
        .expect(409);
      await authorized().set('test-org', 'org-b').send(command).expect(404);
      await authorized().set('test-user', 'another').send(command).expect(409);
    }
    expect(provider.lookup).not.toHaveBeenCalled();

    const reference = `SIM-${id}`;
    const receipt = {
      status: 'SIMULATED',
      reference,
      receiptProof: expectedProof('sample-credential', reference, sale),
    };
    await authorized()
      .send(status)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, receipt);
    await authorized().send(status).expect(200, receipt);
    await authorized().send(sale).expect(200, receipt);
    expect(provider.simulate.mock.calls).toEqual([[binding]]);
    expect(provider.lookup.mock.calls).toEqual([[binding]]);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(attempts.updateMany).toHaveBeenCalledTimes(2);
    expect(simulate).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expectNotDisclosed(audit.mock.calls, [
      'private dispatch detail',
      offer.premiumMinor,
      premiumMinor,
      binding,
      reference,
      receipt.receiptProof,
    ]);
  });

  it('recovers the stored new-sale reply only for the original caller and selection', async () => {
    let reference: string | undefined;
    simulate.mockImplementationOnce(async function (this: FixtureNewSaleProvider, binding: string) {
      const reply = await recordReply.call(this, binding);
      reference = 'SIM-' + reply.reference;
      throw new Error('lost fixture reply');
    });
    await authorized()
      .send({ selection, receipt: 'BOUND_V1' })
      .expect(200, { status: 'UNVERIFIED' });
    await authorized().set('test-role', 'DRIVER').send(statusRequest).expect(403);
    await authorized().set('test-org', 'org-b').send(statusRequest).expect(404);
    await authorized().set('test-user', 'another').send(statusRequest).expect(409);
    await authorized()
      .send({
        ...statusRequest,
        selection: { ...selection, sample: 'sampleB', offer: offers.sampleB },
      })
      .expect(409);
    expect(lookup).not.toHaveBeenCalled();

    const result = (await authorized().send(statusRequest).expect(200)).body;
    expect(result).toEqual({ status: 'SIMULATED', reference, receiptProof: expect.any(String) });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'NEW_SALE_STATUS',
        status: 'SIMULATED',
        organizationId: 'org-a',
        userId: 'user-sample',
      }),
    );
    expect(JSON.stringify(audit.mock.calls)).not.toContain('sample-credential');
    await restart(service(enabled));
    await authorized().send(statusRequest).expect(200, result);
    await authorized().send({ selection, receipt: 'BOUND_V1' }).expect(200, result);
    expect(attempts.createMany).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('keeps an uncertain dispatch unverified and never sends it again', async () => {
    simulate.mockRejectedValueOnce(new Error('private fixture detail'));
    await post()
      .set('Authorization', 'Bearer sample-credential')
      .send({ selection, receipt: 'BOUND_V1' })
      .expect(200, { status: 'UNVERIFIED' });
    await authorized().send(statusRequest).expect(200, { status: 'UNVERIFIED' });
    await post().send({ selection }).expect(200, { status: 'UNVERIFIED' });
    expect(simulate).toHaveBeenCalledTimes(1);
  });
});
