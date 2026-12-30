import { rmSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { RequestHandler } from 'express';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DLQ_REASONS, ERROR_CODES } from '@rasta/contracts';
import {
  AUTH_OPTIONS,
  type AuthGuardOptions,
  createSystemContext,
  envelopeHeaders,
  OutboxPurgeScheduler,
  OutboxRelay,
  runWithContext,
} from '@rasta/nest-common';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { loadEconomicEnv, SERVICE_NAME } from '../src/config/env';
import { RewardTriggerConsumer } from '../src/consumers/reward-trigger.consumer';
import { ECONOMIC_EVENTS } from '../src/events/events';
import { LedgerRepository } from '../src/ledger/ledger.repository';
import { LedgerService } from '../src/ledger/ledger.service';
import { LocalIntegrationModule, type LocalRewardAdapters } from '../src/local-integration.module';
import { EconomicGaugeSampler } from '../src/observability/gauge-sampler';
import { KafkaEventPublisher } from '../src/outbox/kafka.publisher';
import { PaymentReconciliationSweeper } from '../src/payment/payment-reconciliation.sweeper';
import { type ExtendedPrismaClient, PrismaService } from '../src/prisma/prisma.service';
import { RewardFixtureJournal } from '../src/reward/fixture-journal';
import { RewardFixtureRecovery } from '../src/reward/fixture-recovery';
import {
  createPendingFixtureDirectory,
  openPendingFixtureStore,
} from '../src/reward/fixture-store';
import { IssuancePostingSimulation } from '../src/reward/issuance-posting-simulation';
import {
  completionRecord as completionSchema,
  LocalPurchaseDispatcher,
  purchaseDelivery,
} from '../src/reward/purchase-dispatcher';
import {
  purchasePostingFixtureProvider,
  PurchasePostingSimulation,
  purchaseSettlementDelivery,
} from '../src/reward/purchase-posting-simulation';
import { reservePurchasePoints } from '../src/reward/purchase-reservation';
import { RewardService } from '../src/reward/reward.service';
import { ENV, LOGGER } from '../src/tokens';
import { LedgerBalanceAudit } from '../src/wallet/balance-audit';
import { apiTokenVerifier, bearer } from './api-helpers';
import { silentLogger } from './helpers';
import { ECONOMIC_TEST_SOURCE, provinceJson } from './province';

const path = '/v1/rewards/me/purchase/statement';
const organizationId = 'ORG-ALPHA';
const foreign = 'ORG-BETA';
const userId = 'USR-BUYER';
const orderId = 'ORD_00000000000000000000000001';
const settlementId = 'STL_00000000000000000000000001';
const reversalId = 'SRV_00000000000000000000000001';
const ruleId = 'RWR_00000000000000000000000001';
const scope = { organizationId, userId, orderId };
const points = 5;

function reader(tenant = organizationId, user = userId, role = 'DRIVER'): string {
  return bearer({
    sub: user,
    rastaUserId: user,
    organizationId: tenant,
    organizationIds: [tenant],
    roles: [role],
  });
}

const supplier = 'ORG-TEST-SUPPLIER';
const transactionId = 'TXN_00000000000000000000000001';
const completedAt = '2026-03-01T00:00:00.000Z';
const at = new Date(completedAt);
const system = createSystemContext({
  organizationId,
  callerService: SERVICE_NAME,
  correlationId: 'test-purchase-flow',
});
const payload = {
  orderId,
  settlementId,
  buyerOrganizationId: organizationId,
  supplierOrganizationId: supplier,
  totalAmountMinor: '100',
  commissionAmountMinor: '1',
  netAmountMinor: '99',
  currency: 'IRR',
  completedAt,
};
const event = {
  eventId: 'test-purchase-completed',
  eventName: 'ORDER_COMPLETED',
  eventVersion: 1,
  producer: 'marketplace-service',
  aggregateType: 'Order',
  aggregateId: orderId,
  tenantId: organizationId,
  correlationId: system.correlationId,
  occurredAt: completedAt,
  actor: { type: 'USER', id: 'USR-OTHER' },
  payload,
};
const journalId = 'JRN_00000000000000000000000001';
const settled = {
  ...event,
  producer: SERVICE_NAME,
  eventId: 'test-settlement',
  eventName: 'SETTLEMENT_COMPLETED',
  aggregateType: 'Settlement',
  aggregateId: settlementId,
  payload: {
    settlementId,
    transactionId,
    organizationId,
    payerOrganizationId: organizationId,
    payeeOrganizationId: supplier,
    journalId,
    grossAmountMinor: '100',
    commissionAmountMinor: '1',
    netAmountMinor: '99',
    currency: 'IRR',
    settledAt: completedAt,
  },
};
const applied = {
  ...settled,
  eventId: 'test-applied',
  eventName: 'SETTLEMENT_REVERSAL_APPLIED',
  aggregateType: 'SettlementReversal',
  aggregateId: reversalId,
  payload: { reversalId, status: 'APPLIED' },
};
const target = { reversalId, orderId, settlementId, status: 'APPLIED' };
const reversedBeforePosting = {
  status: 'REVERSED',
  cases: ['APPLIED'],
  fullyReversed: true,
  grants: [],
  evaluation: null,
};
const rule = {
  id: ruleId,
  organizationId,
  triggerEvent: event.eventName,
  rewardType: 'POINTS',
  points: 15,
  creditPerPointMinor: null,
  periodType: 'MONTH',
  periodCap: 20,
  condition: null,
  validFrom: at,
  validTo: null,
  historyId: 1n,
  effectiveAt: at,
  cutoverAt: at,
  evaluated: false,
  used: 15n,
  reservations: 0n,
};

interface FrozenPurchase {
  evaluation: { subjectUserId: string } & Record<string, unknown>;
  details: { ruleId: string; points: number; periodKey: string }[];
}

const issuanceId = 'test-issuance';
const issuanceKey = { organizationId, issuanceId };
const issuanceRuleId = 'test-issuance-rule';
const issued = {
  ...issuanceKey,
  beneficiaryUserId: userId,
  kind: 'NEW_SALE',
  issuedAt: completedAt,
  verified: true,
  simulated: false,
  status: 'ISSUED',
  revokedAt: null,
};
const revoked = { ...issued, status: 'REVOKED', revokedAt: '2026-03-02T00:00:00Z' };
const asOf = new Date('2026-03-03T00:00:00Z');

const resolveFixture: LocalRewardAdapters['resolveFixture'] = (record) => {
  if (
    record.organizationId !== organizationId ||
    record.issuanceId !== issuanceId ||
    record.beneficiaryUserId !== userId
  )
    return null;
  return {
    rule: {
      organizationId,
      ruleId: issuanceRuleId,
      source: 'FIXTURE',
      status: 'ACTIVE',
      kind: issued.kind,
      validFrom: completedAt,
      validTo: null,
      points: 50,
      periodType: 'MONTH',
      periodCap: 80,
    },
    usage: {
      organizationId,
      beneficiaryUserId: userId,
      ruleId: issuanceRuleId,
      periodKey: '2026-03',
      usedPoints: 0,
    },
  };
};

function rewardFixture() {
  const claim = { ...payload };
  const settlement = {
    id: settlementId,
    transactionId,
    organizationId,
    payerOrganizationId: organizationId,
    payeeOrganizationId: supplier,
    grossAmountMinor: 100n,
    commissionAmountMinor: 1n,
    legCount: 3n,
    payerLegs: 1n,
    payeeLegs: 1n,
    commissionLegs: 1n,
    netAmountMinor: 99n,
    currency: 'IRR',
    sourceType: 'ORDER',
    sourceReference: orderId,
    transactionType: 'MARKETPLACE_ORDER',
    businessLine: 'PARTS',
    status: 'SETTLED',
  };
  const order = jest.fn(async () => ({
    ...claim,
    id: orderId,
    placedBy: userId,
    economicSettlementId: claim.settlementId,
    economicTransactionId: transactionId,
    status: 'COMPLETED',
    confirmedAt: completedAt,
    receiptConfirmedAt: completedAt,
    cancelledAt: null,
    openDisputeId: null,
    returnClear: true,
  }));
  const query = jest.fn();
  const resolveSettlement = jest.fn(async (tenant: string, id: string) =>
    tenant === settlement.organizationId && id === settlement.id
      ? { ...scope, settlementId: id, journalId, settledAt: completedAt }
      : null,
  );
  const commits: FrozenPurchase[] = [];
  const faults = { evaluation: {}, detail: {} };
  const createPurchase: LocalRewardAdapters['createPurchase'] = () => {
    let frozen: FrozenPurchase | null = null;
    const db = {
      async transaction<T>(work: (client: ExtendedPrismaClient) => Promise<T>): Promise<T> {
        // Only publish the actual INSERT parameters after the reservation succeeds.
        const writes = jest.fn().mockResolvedValue(1);
        const tx = {
          $executeRaw: writes,
          $queryRaw: jest
            .fn()
            .mockResolvedValueOnce([]) // configuration lock
            .mockResolvedValueOnce([{ id: transactionId }])
            .mockResolvedValueOnce([{ ...settlement }])
            .mockResolvedValueOnce([{ user_id: userId }])
            .mockResolvedValueOnce([frozen ? { ...rule, id: null, evaluated: true } : rule]),
        };
        const result = await work(tx as unknown as ExtendedPrismaClient);
        expect(writes).toHaveBeenCalledTimes(3);
        const [balance, evaluation, details] = writes.mock.calls;
        expect(balance[0].join('')).toContain('INSERT INTO reward_balance');
        expect(evaluation[0].join('')).toContain('INSERT INTO reward_source_evaluation');
        expect(details[0].join('')).toContain('INSERT INTO reward_purchase_reservation_detail');
        const [
          ,
          tenant,
          triggerEvent,
          sourceReference,
          eventId,
          outcome,
          ruleIds,
          subjectUserId,
          occurredAt,
        ] = evaluation;
        const [, detailTenant, trigger, reference, ids, amounts, periods] = details;
        expect([detailTenant, trigger, reference]).toEqual([tenant, triggerEvent, sourceReference]);
        frozen = {
          evaluation: {
            organizationId: tenant,
            triggerEvent,
            sourceReference,
            eventId,
            origin: 'EVENT',
            outcome,
            ruleIds,
            subjectUserId,
            occurredAt,
          },
          details: ids.map((id: string, index: number) => ({
            ruleId: id,
            points: amounts[index],
            periodKey: periods[index],
          })),
        };
        commits.push(frozen);
        return result;
      },
    };
    return {
      reservation: {
        db,
        marketplace: { order },
      },
      resolveSettlement,
      readDelivery: async () => ({ event: { ...event, payload: claim }, asOf: at }),
      async readFrozen(key) {
        if (
          !frozen ||
          key.organizationId !== organizationId ||
          key.triggerEvent !== event.eventName ||
          key.sourceReference !== orderId
        )
          return null;
        return {
          evaluation: { ...frozen.evaluation, ...faults.evaluation },
          details: frozen.details.map((row) => ({ ...row, ...faults.detail })),
        };
      },
      readReversal: (purchase) => ({
        ...purchase,
        organizationId: settlement.organizationId,
        orderId: settlement.sourceReference,
        settlementId: settlement.id,
        status: 'SETTLED',
        cases: [],
        fullyReversed: false,
      }),
      reversalDb: {
        $queryRaw: query,
        platformOrganizationId: testEnvironment().ECONOMIC_PLATFORM_ORGANIZATION_ID,
      },
    };
  };
  const readIssuance = jest.fn<Promise<unknown>, [string, string]>();
  const adapters: LocalRewardAdapters = { createPurchase, readIssuance, resolveFixture };
  return {
    adapters,
    readIssuance,
    query,
    claim,
    settlement,
    order,
    faults,
    commits,
    resolveSettlement,
  };
}

function testEnvironment(profile = provinceJson('parts', 'insurance', 'rewards')) {
  return loadEconomicEnv({
    ...ECONOMIC_TEST_SOURCE,
    NODE_ENV: 'test',
    KAFKA_ALLOW_PLAINTEXT: 'true',
    RASTA_PROVINCE_PROFILE: profile,
    MAINTENANCE_SERVICE_URL: undefined,
    CONTRACT_SERVICE_URL: undefined,
    FLEET_SERVICE_URL: undefined,
  });
}

function disabledPurchaseEnvironments() {
  const purchase = testEnvironment(provinceJson('parts', 'rewards'));
  return [
    { ...testEnvironment(), NODE_ENV: 'production' as const },
    { ...testEnvironment(), NODE_ENV: 'development' as const },
    { ...purchase, NODE_ENV: 'production' as const },
    { ...purchase, NODE_ENV: 'development' as const },
    testEnvironment(provinceJson('parts')),
    testEnvironment(provinceJson('parts', 'insurance')),
    testEnvironment(provinceJson('insurance', 'rewards')),
  ];
}

// Exercise the real economic producer with an isolated transaction sink.
// The app's own financial writes and relay must remain untouched.
async function completionRecord(app: INestApplication) {
  const producer = new LedgerService(
    app.get(LedgerRepository),
    app.get(PrismaService),
    app.get(ENV),
    silentLogger,
  );
  const create = jest
    .fn<Promise<void>, [{ data: { payload: Record<string, unknown> } }]>()
    .mockResolvedValue(undefined);
  const tx = {
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ allocated: 1n }]),
    outboxMessage: { create },
  } as unknown as ExtendedPrismaClient;
  await runWithContext(system, () =>
    producer.enqueue(tx, {
      eventName: ECONOMIC_EVENTS.SETTLEMENT_COMPLETED,
      aggregateId: settlementId,
      organizationId,
      payload: settled.payload,
    }),
  );
  expect(create).toHaveBeenCalledTimes(1);
  return create.mock.calls[0][0].data;
}

// Keep the real controllers, context middleware, guards and exception filter.
async function start(
  adapters?: LocalRewardAdapters,
  portal?: RequestHandler,
  env = testEnvironment(),
) {
  const root = adapters ? AppModule.forLocalIntegration(env, adapters) : AppModule.forRoot(env);

  const databaseAccess = jest.fn((): never => {
    throw new Error('Statement fixture must not access the financial database');
  });
  const builder = Test.createTestingModule({ imports: [root] })
    .overrideProvider(LOGGER)
    .useValue(silentLogger)
    .overrideProvider(PrismaService)
    .useValue({
      assertRuntimeRole: jest.fn(),
      stop: jest.fn().mockResolvedValue(undefined),
      transaction: databaseAccess,
      get client(): never {
        return databaseAccess();
      },
    });
  for (const worker of [
    OutboxRelay,
    OutboxPurgeScheduler,
    PaymentReconciliationSweeper,
    LedgerBalanceAudit,
    EconomicGaugeSampler,
    KafkaEventPublisher,
  ]) {
    builder
      .overrideProvider(worker)
      .useValue({ start: jest.fn(), stop: jest.fn().mockResolvedValue(undefined) });
  }
  const moduleRef = await builder.compile();
  // No platform account bootstrap or external identity provider in this isolated app.
  const ledger = moduleRef.get(LedgerService);
  jest.spyOn(ledger, 'ensurePlatformAccounts').mockResolvedValue(undefined);
  const postJournal = jest.spyOn(ledger, 'post');
  const enqueue = jest.spyOn(ledger, 'enqueue');
  jest
    .spyOn(moduleRef.get<AuthGuardOptions>(AUTH_OPTIONS).tokenVerifier, 'verifyUserToken')
    .mockImplementation(apiTokenVerifier(env).verifyUserToken);
  const app = moduleRef.createNestApplication();
  if (portal) app.use(portal);
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.init();
  return { app, databaseAccess, postJournal, enqueue };
}

function post(app: INestApplication, token = reader()): request.Test {
  return request(app.getHttpServer()).post(path).auth(token, { type: 'bearer' });
}

function issuanceStatement(app: INestApplication, token = reader()): request.Test {
  return request(app.getHttpServer())
    .post('/v1/rewards/me/issuance/statement')
    .auth(token, { type: 'bearer' })
    .send({ issuanceId });
}

// A single synthetic subject in two organizations. Both the portal and the
// existing API test verifier read the same bearer. No identity provider.
function portalMember(tenant: string): { organizationId: string; accessToken: string } {
  const roles = ['ORGANIZATION_ADMIN'];
  const claims = {
    sub: userId,
    rastaUserId: userId,
    organizationId: tenant,
    organizationIds: [tenant],
    roles,
    rasta_uid: userId,
    org_id: tenant,
    org_ids: [tenant],
    org_roles: roles.map((role) => tenant + ':' + role),
  };
  return { organizationId: tenant, accessToken: bearer(claims) };
}

function statementPortal() {
  const members = [portalMember(organizationId), portalMember(foreign)];
  const reads: string[] = [];
  const guard: RequestHandler = (req, res, next) => {
    const member = members.find(
      ({ accessToken, organizationId }) =>
        req.headers.authorization === 'Bearer ' + accessToken &&
        req.headers['x-organization-id'] === organizationId,
    );
    if (!member) return res.sendStatus(401);
    if (req.method === 'POST' && req.url === path) {
      reads.push(member.organizationId);
      return next(); // Real controller, guards and personal statement lookup.
    }
    // Only the empty persisted history needed to open the lookup form.
    if (
      req.method === 'GET' &&
      req.path === '/v1/rewards/me' &&
      req.query.triggerEvent === event.eventName
    ) {
      return res.json({
        balance: null,
        rewards: [],
        purchaseSummary: {
          organizationId: member.organizationId,
          userId,
          triggerEvent: event.eventName,
          grossPoints: 0,
          orderCount: 0,
          byRule: [],
        },
      });
    }
    return res.sendStatus(404);
  };
  // Only the parent test can advance the event source, never an HTTP request.
  const input = createInterface({ input: process.stdin });
  const commands = input[Symbol.asyncIterator]();
  return {
    guard,
    close: () => input.close(),
    async observe(app: INestApplication, phase: string): Promise<void> {
      writeSync(
        3,
        JSON.stringify({ phase, url: await app.getUrl(), members, userId, orderId }) + '\n',
      );
      expect((await commands.next()).value).toBe(phase);
      expect(reads.splice(0)).toEqual([organizationId, foreign]);
    },
  };
}

function statementChecks(app: INestApplication, query: jest.Mock, foreignStatus: 200 | 403 = 200) {
  const checkStatement = async (
    ...balance: [] | [compensationPoints: string, netPoints: string]
  ): Promise<void> => {
    const reads = query.mock.calls.length;
    await post(app)
      .send({ orderId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        statement: balance.length
          ? { originalPoints: '5', compensationPoints: balance[0], netPoints: balance[1] }
          : null,
      });
    for (const [token, id] of [
      [reader(), 'ORD_00000000000000000000000002'],
      [reader(organizationId, 'USR-PEER'), orderId],
    ] as const) {
      await post(app, token)
        .send({ orderId: id })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { source: 'FIXTURE', statement: null });
    }
    const otherTenant = post(app, reader(foreign)).send({ orderId });
    if (foreignStatus === 403) await otherTenant.expect(403);
    else
      await otherTenant
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { source: 'FIXTURE', statement: null });
    expect(query).toHaveBeenCalledTimes(reads);
  };
  const checkIssuance = async (
    compensationPoints: string,
    remainingPoints: string,
  ): Promise<void> => {
    await issuanceStatement(app)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        source: 'FIXTURE',
        statement: { originalPoints: '50', compensationPoints, remainingPoints },
      });
    for (const token of [reader(foreign), reader(organizationId, 'USR-PEER')]) {
      await issuanceStatement(app, token)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { source: 'FIXTURE', statement: null });
    }
  };
  return { checkStatement, checkIssuance };
}

// Keep only the synthetic owner records across restarts. Each worker reopens
// the private checkpoint and binds a fresh service to its own statement reader.
async function purchaseConsumerFixture() {
  const env = testEnvironment(provinceJson('parts', 'rewards'));
  const { adapters, commits, resolveSettlement, query, settlement } = rewardFixture();
  const { reservation, readReversal: readOwnerReversal, reversalDb } = adapters.createPurchase();
  const readReversal = jest.fn(readOwnerReversal);
  const decision = await runWithContext(system, () =>
    reservePurchasePoints(
      event,
      {
        ...reservation,
        platformOrganizationId: env.ECONOMIC_PLATFORM_ORGANIZATION_ID,
        profile: env.RASTA_PROVINCE_PROFILE,
      },
      at,
    ),
  );
  expect(decision.eligible).toBe(true);
  expect(commits).toHaveLength(1);
  const { evaluation: frozen, details } = commits[0];
  const { eventId, occurredAt, ...evaluation } = frozen;
  expect({ eventId, occurredAt }).toEqual({ eventId: event.eventId, occurredAt: at });
  const readFixture = jest.fn(async (source: typeof scope) =>
    source.organizationId === organizationId &&
    source.userId === userId &&
    source.orderId === orderId
      ? {
          settlementId,
          orderOrigin: { eventId: event.eventId, completedAt },
          decision,
          evaluation,
          details,
        }
      : null,
  );
  const claim = purchaseSettlementDelivery.parse(settled).payload;
  const unexpected = jest.fn((): never => {
    throw new Error('Unexpected legacy reward access');
  });
  async function open(app: INestApplication, directory: string) {
    const store = openPendingFixtureStore(directory);
    const savePurchase = jest.spyOn(store, 'savePurchase');
    const journal = new RewardFixtureJournal(store, env);
    const rewards = app.get(RewardService);
    expect(rewards.grantsEnabled).toBe(false);
    const consumer = new RewardTriggerConsumer(
      unexpected,
      app.get(PrismaService),
      rewards,
      { maintenanceRequest: unexpected, usageRecord: unexpected, statement: unexpected },
      undefined,
      {
        journal,
        readFixture,
        readReversal,
        reversalDb,
        async resolveSettlement(tenant, id) {
          const source = await resolveSettlement(tenant, id);
          return source && { ...source, claim };
        },
      },
    );
    await consumer.onModuleInit();
    runWithContext(system, () =>
      rewards.restoreFixtureStatements(store, { purchases: reversalDb }),
    );
    return {
      consumer,
      store,
      savePurchase,
      deliver: (input: unknown) => runWithContext(system, () => consumer.handlePurchase(input)),
      history: () =>
        runWithContext(system, () =>
          journal
            .restorePurchases({ organizationId }, reversalDb)
            ?.checkpointTenant({ organizationId }),
        ),
      checkpoint: () => runWithContext(system, () => store.readIdlePostings?.(organizationId)),
      ...statementChecks(app, query, 403),
    };
  }
  return {
    env,
    query,
    settlement,
    resolveSettlement,
    readFixture,
    readReversal,
    unexpected,
    open,
    evaluation,
    details,
  };
}

describe('provincial reward statements through AppModule', () => {
  const caseScope = expect.objectContaining({
    values: expect.arrayContaining([organizationId, reversalId]),
  });
  const grantScope = expect.objectContaining({
    values: expect.arrayContaining([organizationId, orderId, settlementId]),
  });
  // Local SETTLED evidence can lag the posted compensation. A late completion
  // is a verified no-op only after the owner confirms the case and grant.
  async function checkLateCompletion(
    { query, settlement }: Pick<ReturnType<typeof rewardFixture>, 'query' | 'settlement'>,
    snapshot: { grants: unknown[]; evaluation: object },
    deliver: () => Promise<unknown>,
  ) {
    query.mockClear().mockRejectedValueOnce(new Error('owner unavailable'));
    expect(await deliver()).toBeNull();
    expect(query.mock.calls.map(([, selection]) => selection)).toEqual([grantScope]);
    query
      .mockClear()
      .mockResolvedValueOnce([{ reversalId, grossMinor: settlement.grossAmountMinor }])
      .mockResolvedValueOnce([target])
      .mockResolvedValueOnce([snapshot]);
    expect(await deliver()).toEqual({ addedPoints: 0 });
    expect(query.mock.calls.map(([, selection]) => selection)).toEqual([
      grantScope,
      caseScope,
      grantScope,
    ]);
  }

  let harness: Awaited<ReturnType<typeof start>> | undefined;

  async function closeHarness(): Promise<void> {
    if (!harness) return;
    const { app, databaseAccess, postJournal, enqueue } = harness;
    harness = undefined;
    await app.close();
    expect(databaseAccess).not.toHaveBeenCalled();
    expect(postJournal).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  }

  afterEach(closeHarness);

  it('rejects local integration outside test or without both sources and rewards', () => {
    const { adapters } = rewardFixture();
    for (const env of [
      ...disabledPurchaseEnvironments(),
      testEnvironment(provinceJson('parts', 'rewards')),
    ]) {
      expect(() => AppModule.forLocalIntegration(env, adapters)).toThrow(
        'Local reward integration',
      );
    }
  });

  it('keeps both simulations closed by default even with all three modules selected', async () => {
    harness = await start();
    const { app } = harness;
    expect(app.get(RewardService).moduleEnabled).toBe(true);
    expect(app.get(RewardService).grantsAvailable).toBe(false);
    expect(() => app.get(PurchasePostingSimulation)).toThrow();
    expect(() => app.get(IssuancePostingSimulation)).toThrow();
    expect(() => app.get(RewardFixtureRecovery)).toThrow();
    await post(app).send({ orderId }).expect(403);
    await issuanceStatement(app).expect(403);
  });

  it('rejects unauthorized requests and caller-supplied scope before looking up points', async () => {
    const { adapters } = rewardFixture();
    harness = await start(adapters);
    const { app } = harness;
    const read = jest.spyOn(app.get(PurchasePostingSimulation), 'myStatement');
    await request(app.getHttpServer()).post(path).send({ orderId }).expect(401);
    await post(app, reader(organizationId, userId, 'SUPPLIER'))
      .send({ orderId })
      .expect(403);
    await post(app, reader(foreign))
      .set('X-Organization-Id', organizationId)
      .send({ orderId })
      .expect(403);
    await post(app)
      .send({ ...scope })
      .expect(400);
    await post(app).query({ userId }).send({ orderId }).expect(400);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([0n, 1n])(
    'shows points once only after the supplier and %s fee are confirmed',
    async (fee) => {
      const { adapters, claim, settlement, commits, order, query } = rewardFixture();
      harness = await start(adapters);
      const { app } = harness;
      const simulation = app.get(PurchasePostingSimulation);
      const deliver = () => runWithContext(system, () => simulation.simulate(scope));
      const { checkStatement } = statementChecks(app, query);
      settlement.commissionAmountMinor = fee;
      settlement.netAmountMinor = settlement.grossAmountMinor - fee;
      settlement.commissionLegs = fee > 0n ? 1n : 0n;
      settlement.legCount = 2n + settlement.commissionLegs;
      claim.commissionAmountMinor = String(fee);
      claim.netAmountMinor = String(settlement.netAmountMinor);

      settlement.payeeLegs = 0n;
      await expect(deliver()).resolves.toBeNull();
      await expect(deliver()).resolves.toBeNull();
      expect(commits).toHaveLength(0);
      await checkStatement();

      settlement.payeeLegs = 1n;
      await expect(deliver()).resolves.toBe(points);
      await expect(deliver()).resolves.toBe(0);
      await checkStatement('0', String(points));
      settlement.legCount -= 1n;
      await expect(deliver()).resolves.toBeNull();
      expect(order).toHaveBeenCalledTimes(5);
      expect(commits).toHaveLength(1);
      await checkStatement('0', String(points));
    },
  );

  it('requires matching settlement and committed reservation evidence even on retry', async () => {
    const { adapters, claim, settlement, order, commits, faults } = rewardFixture();
    harness = await start(adapters);
    const { app } = harness;
    const simulation = app.get(PurchasePostingSimulation);
    const deliver = () => runWithContext(system, () => simulation.simulate(scope));
    const absent = async (): Promise<void> => {
      expect(await deliver()).toBeNull();
      await post(app).send({ orderId }).expect(200, { source: 'FIXTURE', statement: null });
    };

    await runWithContext(system, async () => {
      expect(
        await simulation.simulate({ ...scope, orderId: 'ORD_00000000000000000000000002' }),
      ).toBeNull();
      expect(order).not.toHaveBeenCalled();
      expect(await simulation.simulate({ ...scope, userId: 'USR-PEER' })).toBeNull();
    });
    settlement.netAmountMinor = 98n;
    await absent();
    expect(commits).toHaveLength(0);

    settlement.netAmountMinor = 99n;
    for (const mismatch of [
      { organizationId: foreign },
      { eventId: 'test-unrelated' },
      { occurredAt: new Date(0) },
    ]) {
      faults.evaluation = mismatch;
      await absent();
      expect(commits).toHaveLength(1);
    }
    faults.evaluation = {};
    faults.detail = { points: points + 1 };
    await absent();
    faults.detail = { periodKey: '2026-04' };
    await absent();
    faults.detail = {};
    // Even if both owners agree, a replacement settlement cannot claim the frozen award.
    settlement.id = 'STL_00000000000000000000000002';
    claim.settlementId = settlement.id;
    await absent();
    claim.settlementId = settlementId;
    settlement.id = settlementId;
    expect(await deliver()).toBe(points);
    settlement.id = 'STL_00000000000000000000000002';
    expect(await deliver()).toBeNull();
    settlement.id = settlementId;
    expect(await deliver()).toBe(0);
    expect(commits).toHaveLength(1);
  });

  it('rejects forged deliveries and rechecks owner evidence before accepting a replay', async () => {
    const { adapters, resolveSettlement, settlement, order, commits, query } = rewardFixture();
    harness = await start(adapters);
    const { app } = harness;
    const simulation = app.get(PurchasePostingSimulation);
    expect(await simulation.deliver(settled)).toBeNull();
    await runWithContext(system, async () => {
      for (const invalid of [
        { ...settled, tenantId: foreign },
        { ...settled, producer: event.producer },
        { ...settled, aggregateId: orderId },
        { ...settled, payload: { ...settled.payload, organizationId: foreign } },
        { ...applied, eventVersion: 2 },
        { ...applied, aggregateId: settlementId },
        { ...applied, payload: { ...applied.payload, userId } },
        { ...applied, payload: { reversalId, status: 'OPEN' } },
      ])
        expect(await simulation.deliver(invalid)).toBeNull();
      expect(resolveSettlement).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      for (const mismatch of [
        { journalId: 'JRN_00000000000000000000000002' },
        { settledAt: '2026-03-02T00:00:00.000Z' },
        { payeeOrganizationId: foreign },
        { commissionAmountMinor: '2', netAmountMinor: '98' },
        { grossAmountMinor: '110', netAmountMinor: '109' },
      ]) {
        expect(
          await simulation.deliver({ ...settled, payload: { ...settled.payload, ...mismatch } }),
        ).toBeNull();
      }
      expect(order).not.toHaveBeenCalled();
      expect(
        await simulation.deliver({
          ...settled,
          payload: { ...settled.payload, transactionId: 'TXN_00000000000000000000000002' },
        }),
      ).toBeNull();
      expect(commits).toHaveLength(0);
      // An unconfirmed reversal must not suppress a later verified award.
      query.mockResolvedValueOnce([{ ...target, status: 'PROPOSED' }]);
      expect(await simulation.deliver(applied)).toBeNull();
      query
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([{ ...reversedBeforePosting, cases: ['APPLIED', 'OPEN'] }]);
      expect(await simulation.deliver(applied)).toBeNull();
      expect(query).toHaveBeenCalledTimes(3);
      expect(await simulation.deliver(settled)).toEqual({ addedPoints: points });
      settlement.netAmountMinor = 98n;
      expect(await simulation.deliver(settled)).toBeNull();
      expect(commits).toHaveLength(1);
    });
  });

  it('retains a verified reversal before settlement and exposes no award on either replay', async () => {
    const { adapters, query, commits } = rewardFixture();
    harness = await start(adapters);
    const { app } = harness;
    const simulation = app.get(PurchasePostingSimulation);
    await runWithContext(system, async () => {
      for (let delivery = 0; delivery < 2; delivery++) {
        query.mockResolvedValueOnce([target]).mockResolvedValueOnce([reversedBeforePosting]);
        expect(await simulation.deliver(applied)).toEqual({ compensatedGrants: 0 });
        // Even stale clear snapshots from both owners must not resurrect the grant.
        expect(await simulation.deliver(settled)).toEqual({ addedPoints: 0 });
        expect(simulation.postedPoints(scope, ruleId)).toBeUndefined();
        expect(simulation.reversal({ ...scope, settlementId })).toBeNull();
      }
    });
    expect(commits).toHaveLength(1);
    expect(query).toHaveBeenCalledTimes(4);
    await post(app)
      .send({ orderId })
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { source: 'FIXTURE', statement: null });
  });

  it('recovers both missed reversals once after an owner outage', async () => {
    const { adapters, readIssuance, query, commits, settlement } = rewardFixture();
    harness = await start(adapters);
    const { app } = harness;
    const purchases = app.get(PurchasePostingSimulation);
    const issuances = app.get(IssuancePostingSimulation);
    const recovery = app.get(RewardFixtureRecovery);
    const { checkStatement, checkIssuance } = statementChecks(app, query);
    const purchase = { ...scope, settlementId };
    readIssuance.mockResolvedValueOnce(issued);
    const grants = await runWithContext(system, async () => {
      expect(await purchases.deliver(settled)).toEqual({ addedPoints: points });
      expect(await issuances.deliverIssuance(issuanceKey, asOf)).toEqual({
        status: 'SIMULATED',
        addedPoints: 50,
        frozenPoints: 50,
      });
      return purchases.reversal(purchase)?.postedGrants(purchase);
    });
    const [reservation] = commits;
    if (!reservation || grants?.length !== 1) throw new Error('Expected one reserved grant');
    await checkStatement('0', '5');
    await checkIssuance('0', '50');

    // Neither reversal is delivered. Recovery must re-read both owners before offsetting.
    const initial = { organizationId, purchaseLimit: 1, issuanceLimit: 1 };
    const run = (input: unknown) => recovery.runTenant(input, asOf, 1);
    query.mockRejectedValueOnce(new Error('unavailable'));
    readIssuance.mockClear().mockRejectedValueOnce(new Error('unavailable'));
    const paused = await runWithContext(system, () => run(initial));
    expect(paused?.stopReason).toBe('RETRY');
    expect(paused?.pages).toEqual([
      {
        purchases: [{ orderId, status: 'UNRESOLVED', compensatedGrants: null }],
        issuances: [{ issuanceId, status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' }],
      },
    ]);
    await checkStatement('0', '5');
    await checkIssuance('0', '50');
    await expect(
      runWithContext({ ...system, organizationId: foreign }, () => run(paused?.next)),
    ).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
    expect(readIssuance).toHaveBeenCalledTimes(1);

    readIssuance.mockResolvedValue(revoked);
    for (const [input, purchaseStatus, issuanceStatus, compensatedGrants, addedPoints] of [
      [paused?.next, 'COMPENSATED', 'SIMULATED', 1, -50],
      [initial, 'ALREADY_COMPENSATED', 'REPLAY', 0, 0],
    ] as const) {
      query
        .mockClear()
        .mockResolvedValueOnce([{ reversalId, grossMinor: settlement.grossAmountMinor }])
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([
          {
            ...reversedBeforePosting,
            grants: grants.map((grant) => ({ ...grant, userId })),
            evaluation: {
              userId: reservation.evaluation.subjectUserId,
              rules: reservation.details.map((row) => ({
                ruleId: row.ruleId,
                reservedPoints: row.points,
              })),
            },
          },
        ]);
      expect(await runWithContext(system, () => run(input))).toEqual({
        stopReason: 'EXHAUSTED',
        next: null,
        pages: [
          {
            purchases: [{ orderId, status: purchaseStatus, compensatedGrants }],
            issuances: [{ issuanceId, status: issuanceStatus, addedPoints }],
          },
        ],
      });
      expect(query.mock.calls.map(([, selection]) => selection)).toEqual([
        grantScope,
        caseScope,
        grantScope,
      ]);
      await checkStatement('-5', '0');
      await checkIssuance('-50', '0');
    }
    expect(readIssuance.mock.calls).toEqual(Array(3).fill([organizationId, issuanceId]));
    expect(commits).toHaveLength(1);
  });

  it('isolates purchase statements across partial and full reversal replay', async () => {
    const { adapters, query, commits } = rewardFixture();
    const portal = process.env.RASTA_STATEMENT_PORTAL_TEST === 'true' ? statementPortal() : null;
    try {
      harness = await start(adapters, portal?.guard);
      const { app } = harness;
      if (portal) await app.listen(0, '127.0.0.1');
      const simulation = app.get(PurchasePostingSimulation);
      const purchase = { ...scope, settlementId };
      const grants = await runWithContext(system, async () => {
        expect(await simulation.deliver(settled)).toEqual({ addedPoints: points });
        return simulation.reversal(purchase)?.postedGrants(purchase);
      });
      const [reservation] = commits;
      if (!reservation || grants?.length !== 1) throw new Error('Expected one reserved grant');
      const { checkStatement } = statementChecks(app, query);
      if (portal) await portal.observe(app, 'posted');
      else await checkStatement('0', '5');

      // The pinned simulation refuses partial coverage. Only the second
      // applied case completes the purchase and permits a grant offset.
      const remaining = 'SRV_00000000000000000000000002';
      const completion = {
        ...applied,
        eventId: 'test-remaining',
        aggregateId: remaining,
        payload: { ...applied.payload, reversalId: remaining },
      };
      for (const [phase, delivery, result] of [
        ['partial', applied, null],
        ['partial-replay', applied, null],
        ['full', completion, { compensatedGrants: 1 }],
        ['full-replay', completion, { compensatedGrants: 0 }],
      ] as const) {
        const fullyReversed = delivery.aggregateId === remaining;
        const current = { ...target, reversalId: delivery.aggregateId };
        const selection = expect.objectContaining({
          values: expect.arrayContaining([organizationId, current.reversalId]),
        });
        query
          .mockClear()
          .mockResolvedValueOnce([current])
          .mockResolvedValueOnce([current])
          .mockResolvedValueOnce([
            {
              status: fullyReversed ? 'REVERSED' : 'PARTIALLY_REVERSED',
              cases: ['APPLIED'],
              fullyReversed,
              grants: grants.map((grant) => ({ ...grant, userId })),
              evaluation: {
                userId: reservation.evaluation.subjectUserId,
                rules: reservation.details.map((row) => ({
                  ruleId: row.ruleId,
                  reservedPoints: row.points,
                })),
              },
            },
          ]);
        expect(await runWithContext(system, () => simulation.deliver(delivery))).toEqual(result);
        expect(query.mock.calls.map(([, selection]) => selection)).toEqual([
          selection,
          selection,
          grantScope,
        ]);
        if (portal) await portal.observe(app, phase);
        else if (fullyReversed) await checkStatement('-5', '0');
        else await checkStatement('0', '5');
      }
      expect(commits).toHaveLength(1);
    } finally {
      portal?.close();
    }
  }, 90_000);

  it('awards and fully reverses a purchase once on redelivery without insurance', async () => {
    const env = testEnvironment(provinceJson('parts', 'rewards'));
    harness = await start(undefined, undefined, env);
    const record = await completionRecord(harness.app);
    const { adapters, query, commits, readIssuance, settlement } = rewardFixture();
    // The combined integration module also requires issuance. Use only the purchase provider.
    const simulation = await purchasePostingFixtureProvider(() => {
      const fixture = adapters.createPurchase();
      return {
        ...fixture,
        reservation: { ...fixture.reservation, profile: env.RASTA_PROVINCE_PROFILE },
      };
    }).useFactory();
    const dispatcher = new LocalPurchaseDispatcher(simulation, env);
    const purchase = { ...scope, settlementId };
    await runWithContext(system, async () => {
      expect(await dispatcher.dispatch(record)).toEqual({ addedPoints: points });
      expect(await dispatcher.dispatch(record)).toEqual({ addedPoints: 0 });
      const grants = simulation.reversal(purchase)?.postedGrants(purchase);
      const [reservation] = commits;
      if (!reservation || grants?.length !== 1) throw new Error('Expected one reserved grant');
      const full = {
        ...reversedBeforePosting,
        grants: grants.map((grant) => ({ ...grant, userId })),
        evaluation: {
          userId: reservation.evaluation.subjectUserId,
          rules: reservation.details.map((row) => ({
            ruleId: row.ruleId,
            reservedPoints: row.points,
          })),
        },
      };
      for (const compensatedGrants of [1, 0]) {
        query
          .mockClear()
          .mockResolvedValueOnce([target])
          .mockResolvedValueOnce([target])
          .mockResolvedValueOnce([full]);
        expect(await dispatcher.dispatch(applied)).toEqual({ compensatedGrants });
        expect(query.mock.calls.map(([, selection]) => selection)).toEqual([
          caseScope,
          caseScope,
          grantScope,
        ]);
      }
      await checkLateCompletion({ query, settlement }, full, () => dispatcher.dispatch(record));
      expect(simulation.statement(purchase)).toMatchObject({
        awardedPoints: BigInt(points),
        compensationPoints: -BigInt(points),
        netPoints: 0n,
        lines: [{ grantId: grants[0].id, ruleId }],
      });
    });
    expect(commits).toHaveLength(1);
    expect(readIssuance).not.toHaveBeenCalled();
  });

  it.each(['REVERSED', 'SETTLED'] as const)(
    'keeps a refund before settlement excluded across cold restarts with %s evidence',
    async (status) => {
      const fixture = await purchaseConsumerFixture();
      const { env, query, readReversal } = fixture;
      const directory = createPendingFixtureDirectory();
      const purchase = { ...scope, settlementId };
      let active: RewardTriggerConsumer | undefined;
      async function restart() {
        await active?.stop();
        await closeHarness();
        harness = await start(undefined, undefined, env);
        const worker = await fixture.open(harness.app, directory);
        active = worker.consumer;
        return worker;
      }

      try {
        harness = await start(undefined, undefined, env);
        const record = completionSchema.parse(await completionRecord(harness.app));
        const first = await fixture.open(harness.app, directory);
        active = first.consumer;
        async function refund(worker: typeof first, early: boolean): Promise<void> {
          query
            .mockClear()
            .mockResolvedValueOnce([target])
            .mockResolvedValueOnce([reversedBeforePosting]);
          const delivery = worker.deliver(applied);
          if (early)
            await expect(delivery).rejects.toMatchObject({
              code: ERROR_CODES.INTERNAL_ERROR,
              message: 'Purchase delivery was not committed',
            });
          else await expect(delivery).resolves.toBe('SKIPPED');
          expect(query.mock.calls.map(([, selection]) => selection)).toEqual([
            caseScope,
            grantScope,
          ]);
        }

        // No completion claim yet. The consumer must leave the refund retryable.
        await refund(first, true);
        expect(first.checkpoint()).toEqual({
          purchases: null,
          issuances: null,
          refunds: expect.any(String),
        });
        expect(first.savePurchase).not.toHaveBeenCalled();
        // With no committed history the reader is closed, including for the owner.
        await post(harness.app).send({ orderId }).expect(403);

        const late = await restart();
        if (status === 'REVERSED') {
          readReversal.mockReturnValueOnce({
            ...purchase,
            status,
            cases: ['APPLIED'],
            fullyReversed: true,
          });
        }
        await expect(late.deliver(record)).resolves.toBe('SKIPPED');
        expect(readReversal).toHaveBeenLastCalledWith(purchase);
        expect(late.savePurchase).toHaveBeenCalledTimes(1);
        const saved = late.checkpoint();
        expect(saved).toEqual({ purchases: expect.any(String), issuances: null });
        const history = late.history();
        expect(history).toMatchObject({
          postings: [],
          excluded: [{ purchase, afterPostings: 0, status: 'REVERSED_BEFORE_AWARD' }],
        });
        await late.checkStatement();

        const replay = await restart();
        await replay.checkStatement();
        const unavailable = { code: ERROR_CODES.UPSTREAM_UNAVAILABLE };
        readReversal.mockImplementationOnce(() => {
          throw new Error('owner unavailable');
        });
        await expect(replay.deliver(record)).rejects.toMatchObject(unavailable);
        query.mockClear().mockRejectedValueOnce(new Error('owner unavailable'));
        await expect(replay.deliver(applied)).rejects.toMatchObject(unavailable);
        expect(query.mock.calls.map(([, selection]) => selection)).toEqual([caseScope]);
        readReversal.mockReturnValueOnce({
          ...purchase,
          organizationId: foreign,
          status: 'SETTLED',
          cases: [],
          fullyReversed: false,
        });
        await expect(replay.deliver(record)).rejects.toMatchObject({
          reason: DLQ_REASONS.SOURCE_UNCONFIRMED,
        });
        // Both owners now report stale clearance. Replay the completion before
        // any duplicate refund could re-establish the exclusion in memory.
        await expect(replay.deliver(record)).resolves.toBe('SKIPPED');
        await refund(replay, false);
        await refund(replay, false);
        await expect(replay.deliver(record)).resolves.toBe('SKIPPED');
        expect(replay.history()).toStrictEqual(history);
        expect(replay.checkpoint()).toEqual(saved);
        expect(replay.savePurchase).not.toHaveBeenCalled();
        expect(fixture.unexpected).not.toHaveBeenCalled();
        await replay.checkStatement();
      } finally {
        await active?.stop();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('keeps one settled refund across a consumer restart, late deliveries and a conflicting completion', async () => {
    const fixture = await purchaseConsumerFixture();
    const { env, query, resolveSettlement } = fixture;
    const directory = createPendingFixtureDirectory();
    let active: RewardTriggerConsumer | undefined;
    try {
      harness = await start(undefined, undefined, env);
      const record = completionSchema.parse(await completionRecord(harness.app));
      const first = await fixture.open(harness.app, directory);
      active = first.consumer;
      await expect(first.deliver(record)).resolves.toBeUndefined();
      await first.checkStatement('0', String(points));
      const [posting] = first.history()?.postings ?? [];
      const purchase = { ...scope, settlementId };
      expect(posting).toMatchObject({ purchase, grants: [{ ruleId, points }], offsets: [] });
      const [grant] = posting.grants;
      const full = {
        ...reversedBeforePosting,
        grants: [{ ...grant, userId }],
        evaluation: {
          userId: fixture.evaluation.subjectUserId,
          rules: fixture.details.map((row) => ({ ruleId: row.ruleId, reservedPoints: row.points })),
        },
      };
      async function refund(worker: typeof first, outcome: 'SKIPPED' | undefined): Promise<void> {
        query
          .mockClear()
          .mockResolvedValueOnce([target])
          .mockResolvedValueOnce([target])
          .mockResolvedValueOnce([full]);
        await expect(worker.deliver(applied)).resolves.toBe(outcome);
        expect(query.mock.calls.map(([, selection]) => selection)).toEqual([
          caseScope,
          caseScope,
          grantScope,
        ]);
      }
      await refund(first, undefined);
      await first.checkStatement(String(-points), '0');
      const saved = first.checkpoint();
      expect(saved).toEqual({ purchases: expect.any(String), issuances: null });
      const compensated = first.history()?.postings;
      expect(first.savePurchase).toHaveBeenCalledTimes(2);
      expect(compensated).toMatchObject([
        { purchase, grants: [grant], offsets: [{ grantId: grant.id, points: String(-points) }] },
      ]);
      await first.consumer.stop();
      await closeHarness();

      harness = await start(undefined, undefined, env);
      const replay = await fixture.open(harness.app, directory);
      active = replay.consumer;
      await replay.checkStatement(String(-points), '0');
      expect(replay.checkpoint()).toEqual(saved);
      query.mockClear();
      resolveSettlement.mockClear();
      // Reusing the producer event ID for a different settlement must fail
      // against the durable binding, before resolving the new settlement.
      const other = 'STL_00000000000000000000000002';
      const changed = {
        ...record.payload,
        aggregateId: other,
        payload: { ...record.payload.payload, settlementId: other },
      };
      const conflict = purchaseDelivery.parse({
        ...record,
        aggregateId: other,
        payload: changed,
        headers: envelopeHeaders(changed),
      });
      const unconfirmed = { reason: DLQ_REASONS.SOURCE_UNCONFIRMED };
      await expect(replay.deliver(conflict)).rejects.toMatchObject(unconfirmed);
      await runWithContext({ ...system, organizationId: foreign }, async () => {
        for (const signal of [record, applied]) {
          await expect(replay.consumer.handlePurchase(signal)).rejects.toMatchObject(unconfirmed);
        }
        expect(replay.store.readPurchases(foreign)).toBeNull();
      });
      expect(resolveSettlement).not.toHaveBeenCalled();
      resolveSettlement.mockResolvedValueOnce({
        ...scope,
        organizationId: foreign,
        settlementId,
        journalId,
        settledAt: completedAt,
      });
      await expect(replay.deliver(record)).rejects.toMatchObject(unconfirmed);
      expect(resolveSettlement).toHaveBeenLastCalledWith(organizationId, settlementId);
      expect(query).not.toHaveBeenCalled();

      for (const [signal, expectedScope] of [
        [record, grantScope],
        [applied, caseScope],
      ] as const) {
        query.mockClear().mockRejectedValueOnce(new Error('owner unavailable'));
        await expect(replay.deliver(signal)).rejects.toMatchObject({
          code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
        });
        expect(query.mock.calls.map(([, selection]) => selection)).toEqual([expectedScope]);
        expect(replay.checkpoint()).toEqual(saved);
      }
      await replay.checkStatement(String(-points), '0');
      query
        .mockClear()
        .mockResolvedValueOnce([{ reversalId, grossMinor: fixture.settlement.grossAmountMinor }])
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([full]);
      await expect(replay.deliver(record)).resolves.toBe('SKIPPED');
      expect(query.mock.calls.map(([, selection]) => selection)).toEqual([
        grantScope,
        caseScope,
        grantScope,
      ]);
      await refund(replay, 'SKIPPED');
      await replay.checkStatement(String(-points), '0');
      expect(replay.checkpoint()).toEqual(saved);
      expect(replay.history()?.postings).toStrictEqual(compensated);
      expect(resolveSettlement).toHaveBeenCalledTimes(3);
      expect(replay.savePurchase).not.toHaveBeenCalled();
      expect(fixture.readFixture).toHaveBeenCalledTimes(1);
      expect(fixture.unexpected).not.toHaveBeenCalled();
    } finally {
      await active?.stop();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects disabled, unauthorized and forged source deliveries before posting', async () => {
    const { adapters, resolveSettlement, query, order, commits } = rewardFixture();
    harness = await start(adapters);
    const { app } = harness;
    const simulation = app.get(PurchasePostingSimulation);
    const record = await completionRecord(app);
    const dispatcher = new LocalPurchaseDispatcher(simulation, testEnvironment());
    const rejectBoth = async (local: LocalPurchaseDispatcher): Promise<void> => {
      expect(await local.dispatch(record)).toBeNull();
      expect(await local.dispatch(applied)).toBeNull();
    };

    await rejectBoth(dispatcher);
    await runWithContext({ ...system, roles: [] }, () => rejectBoth(dispatcher));
    await runWithContext({ ...system, callerService: 'marketplace-service' }, () =>
      rejectBoth(dispatcher),
    );
    await runWithContext(system, async () => {
      const deliver = jest.spyOn(simulation, 'deliver');
      for (const env of disabledPurchaseEnvironments()) {
        await rejectBoth(new LocalPurchaseDispatcher(simulation, env));
      }
      expect(deliver).not.toHaveBeenCalled();
      deliver.mockRestore();
      const envelope = record.payload;
      const wrongStream = 'TXN_00000000000000000000000002';
      for (const bad of [
        envelope,
        { ...record, topic: 'unrelated' },
        { ...record, organizationId: foreign },
        { ...record, headers: {} },
        { ...record, streamSeq: 2 },
        { ...record, id: '00000000000000000000000001' },
        { ...record, aggregateId: 'STL_00000000000000000000000002' },
        { ...record, partitionKey: wrongStream, payload: { ...envelope, streamKey: wrongStream } },
        { ...record, payload: { ...envelope, producer: 'marketplace-service' } },
        { ...record, payload: { ...envelope, payload: { ...settled.payload, userId } } },
        { ...applied, tenantId: foreign },
        { ...applied, aggregateId: settlementId },
        { ...applied, payload: { reversalId, status: 'PENDING' } },
        { ...applied, payload: { ...applied.payload, userId } },
      ]) {
        expect(await dispatcher.dispatch(bad)).toBeNull();
      }
      expect(resolveSettlement).not.toHaveBeenCalled();
      expect(order).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();

      // A structurally valid delivery is still only a claim about the owner's facts.
      const inflated = { ...settled.payload, grossAmountMinor: '110', netAmountMinor: '109' };
      expect(
        await dispatcher.dispatch({ ...record, payload: { ...envelope, payload: inflated } }),
      ).toBeNull();
      expect(resolveSettlement).toHaveBeenCalledWith(organizationId, settlementId);
      query.mockResolvedValueOnce([{ ...target, status: 'OPEN' }]);
      expect(await dispatcher.dispatch(applied)).toBeNull();
      expect(query).toHaveBeenCalledTimes(1);
    });
    expect(commits).toHaveLength(0);
    await post(app).send({ orderId }).expect(200, { source: 'FIXTURE', statement: null });
  });

  it('posts and reverses both verified sources independently once in one app', async () => {
    const { adapters, readIssuance, query, order, commits, settlement } = rewardFixture();
    harness = await start(adapters);
    const { app } = harness;
    const simulation = app.get(PurchasePostingSimulation);
    const dispatcher = new LocalPurchaseDispatcher(simulation, testEnvironment());
    const record = await completionRecord(app);
    const purchase = { ...scope, settlementId };
    const otherTenant = { ...system, organizationId: foreign };
    await runWithContext(otherTenant, async () => {
      expect(await dispatcher.dispatch(record)).toBeNull();
      expect(await dispatcher.dispatch(applied)).toBeNull();
    });
    expect(query).not.toHaveBeenCalled();
    expect(order).not.toHaveBeenCalled();
    const grants = await runWithContext(system, async () => {
      expect(await dispatcher.dispatch(record)).toEqual({ addedPoints: points });
      expect(await dispatcher.dispatch(record)).toEqual({ addedPoints: 0 });
      return simulation.reversal(purchase)?.postedGrants(purchase);
    });
    expect(order).toHaveBeenCalledWith(organizationId, orderId);
    expect(order).toHaveBeenCalledTimes(2);
    expect(commits).toHaveLength(1);
    const [reservation] = commits;
    expect(reservation).toEqual({
      evaluation: {
        organizationId,
        triggerEvent: event.eventName,
        sourceReference: orderId,
        eventId: event.eventId,
        origin: 'EVENT',
        outcome: 'EVALUATED',
        ruleIds: [ruleId],
        subjectUserId: userId,
        occurredAt: at,
      },
      details: [{ ruleId, points, periodKey: '2026-03' }],
    });
    if (!reservation || grants?.length !== 1) throw new Error('Expected one reserved grant');

    const { checkStatement, checkIssuance } = statementChecks(app, query);
    await checkStatement('0', '5');

    const issuance = app.get(IssuancePostingSimulation);
    const deliver = () => issuance.deliverIssuance(issuanceKey, asOf);
    const refused = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
    await expect(runWithContext(otherTenant, deliver)).resolves.toEqual(refused);
    expect(readIssuance).not.toHaveBeenCalled();
    readIssuance.mockResolvedValueOnce({ ...issued, verified: false }).mockResolvedValue(issued);
    await runWithContext(system, async () => {
      expect(await deliver()).toEqual(refused);
      expect(await deliver()).toEqual({ status: 'SIMULATED', addedPoints: 50, frozenPoints: 50 });
      expect(await deliver()).toEqual({ status: 'REPLAY', addedPoints: 0, frozenPoints: 50 });
    });
    await checkIssuance('0', '50');

    // Reusing the adapters must not let one app read another's postings.
    const isolated = await Test.createTestingModule({
      imports: [LocalIntegrationModule.register(testEnvironment(), adapters)],
    }).compile();
    try {
      const second = isolated.get(PurchasePostingSimulation);
      const otherIssuance = isolated.get(IssuancePostingSimulation);
      expect(
        runWithContext(system, () =>
          otherIssuance.history({ organizationId, beneficiaryUserId: userId }),
        ),
      ).toEqual([]);
      expect(runWithContext(system, () => second.postedPoints(scope, ruleId))).toBeUndefined();
    } finally {
      await isolated.close();
    }

    // A case alone cannot authorize an offset. Exercise the real reconciliation
    // with synthetic case, grant and frozen reservation rows, including a mismatch.
    const reversedSnapshot = (delta: number) => ({
      ...reversedBeforePosting,
      grants: grants.map((grant) => ({ ...grant, userId })),
      evaluation: {
        userId: reservation.evaluation.subjectUserId,
        rules: reservation.details.map((row) => ({
          ruleId: row.ruleId,
          reservedPoints: row.points + delta,
        })),
      },
    });
    for (const [delta, added] of [
      [1, null],
      [0, 1],
      [0, 0],
    ] as const) {
      query
        .mockClear()
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([reversedSnapshot(delta)]);
      const result = await runWithContext(system, () => dispatcher.dispatch(applied));
      expect(result).toEqual(added === null ? null : { compensatedGrants: added });
      // Both case resolution and grant verification must run again on replay.
      expect(query.mock.calls.map(([, selection]) => selection)).toEqual([
        caseScope,
        caseScope,
        grantScope,
      ]);
      if (added === null) await checkStatement('0', '5');
      else await checkStatement('-5', '0');
    }

    await checkIssuance('0', '50');
    readIssuance.mockResolvedValue(revoked);
    await runWithContext(system, async () => {
      const revoke = () => issuance.deliverRevocation(issuanceKey, asOf);
      expect(await revoke()).toEqual({ status: 'SIMULATED', addedPoints: -50 });
      expect(await revoke()).toEqual({ status: 'REPLAY', addedPoints: 0 });
    });
    await checkIssuance('-50', '0');
    expect(readIssuance.mock.calls).toEqual(Array(5).fill([organizationId, issuanceId]));

    // Even a late duplicate with stale SETTLED evidence cannot reopen the award.
    await runWithContext(system, async () => {
      await checkLateCompletion({ query, settlement }, reversedSnapshot(0), () =>
        dispatcher.dispatch(record),
      );
      expect(simulation.reversal(purchase)?.postedGrants(purchase)).toEqual(grants);
    });
    expect(commits).toHaveLength(1);
    await checkStatement('-5', '0');
  });
});
