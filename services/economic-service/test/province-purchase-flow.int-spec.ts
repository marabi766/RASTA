import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AUTH_OPTIONS,
  type AuthGuardOptions,
  createSystemContext,
  OutboxPurgeScheduler,
  OutboxRelay,
  runWithContext,
} from '@rasta/nest-common';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { loadEconomicEnv, SERVICE_NAME } from '../src/config/env';
import { LedgerService } from '../src/ledger/ledger.service';
import { EconomicGaugeSampler } from '../src/observability/gauge-sampler';
import { KafkaEventPublisher } from '../src/outbox/kafka.publisher';
import { PaymentReconciliationSweeper } from '../src/payment/payment-reconciliation.sweeper';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  purchasePostingFixtureProvider,
  PurchasePostingSimulation,
} from '../src/reward/purchase-posting-simulation';
import { RewardService } from '../src/reward/reward.service';
import { LOGGER } from '../src/tokens';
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

function purchaseFixture() {
  const source = {
    organizationId,
    triggerEvent: 'ORDER_COMPLETED' as const,
    sourceReference: orderId,
  };
  const details = [{ ruleId, points, periodKey: '2026-03' }];
  const query = jest.fn();
  const provider = purchasePostingFixtureProvider({
    readFixture: async () => ({
      settlementId,
      decision: { eligible: true, source, userId, candidates: details },
      evaluation: {
        ...source,
        origin: 'EVENT',
        outcome: 'EVALUATED',
        subjectUserId: userId,
        ruleIds: [ruleId],
      },
      details,
    }),
    readReversal: (purchase) => ({
      ...purchase,
      status: 'SETTLED',
      cases: [],
      fullyReversed: false,
    }),
    reversalDb: { $queryRaw: query },
  });
  return { provider, query };
}

// Append the optional provider to this application only. Keep the actual controllers,
// context middleware, global guards and exception filter from AppModule.forRoot.
async function start(provider?: ReturnType<typeof purchasePostingFixtureProvider>) {
  const env = loadEconomicEnv({
    ...ECONOMIC_TEST_SOURCE,
    NODE_ENV: 'test',
    KAFKA_ALLOW_PLAINTEXT: 'true',
    RASTA_PROVINCE_PROFILE: provinceJson('parts', 'rewards'),
    MAINTENANCE_SERVICE_URL: undefined,
    CONTRACT_SERVICE_URL: undefined,
    FLEET_SERVICE_URL: undefined,
  });
  const root = AppModule.forRoot(env);
  if (provider) root.providers = [...(root.providers ?? []), provider];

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
  jest.spyOn(moduleRef.get(LedgerService), 'ensurePlatformAccounts').mockResolvedValue(undefined);
  jest
    .spyOn(moduleRef.get<AuthGuardOptions>(AUTH_OPTIONS).tokenVerifier, 'verifyUserToken')
    .mockImplementation(apiTokenVerifier(env).verifyUserToken);
  const app = moduleRef.createNestApplication();
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.init();
  return { app, databaseAccess };
}

function post(app: INestApplication, token = reader()): request.Test {
  return request(app.getHttpServer()).post(path).auth(token, { type: 'bearer' });
}

describe('provincial purchase statement through AppModule', () => {
  let harness: Awaited<ReturnType<typeof start>> | undefined;

  afterEach(async () => {
    if (!harness) return;
    const { app, databaseAccess } = harness;
    harness = undefined;
    await app.close();
    expect(databaseAccess).not.toHaveBeenCalled();
  });

  it('keeps the default application closed even with parts and rewards selected', async () => {
    harness = await start();
    const { app } = harness;
    expect(app.get(RewardService).moduleEnabled).toBe(true);
    expect(app.get(RewardService).grantsAvailable).toBe(false);
    await post(app).send({ orderId }).expect(403);
  });

  it('rejects unauthorized requests and caller-supplied scope before looking up points', async () => {
    const { provider } = purchaseFixture();
    harness = await start(provider);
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

  it('offsets only verified grants once and keeps the statement private across replay', async () => {
    const { provider, query } = purchaseFixture();
    harness = await start(provider);
    const { app } = harness;
    const simulation = app.get(PurchasePostingSimulation);
    const system = createSystemContext({
      organizationId,
      callerService: SERVICE_NAME,
      correlationId: 'test-purchase-flow',
    });
    const purchase = { ...scope, settlementId };
    const otherTenant = { ...system, organizationId: foreign };
    await runWithContext(otherTenant, async () => {
      expect(await simulation.simulate(scope)).toBeNull();
      expect(await simulation.compensate(organizationId, reversalId)).toBeNull();
    });
    expect(query).not.toHaveBeenCalled();
    const grants = await runWithContext(system, async () => {
      expect(await simulation.simulate(scope)).toBe(points);
      expect(await simulation.simulate(scope)).toBe(0);
      return simulation.reversal(purchase)?.postedGrants(purchase);
    });
    if (!grants || grants.length !== 1) throw new Error('Expected one seeded purchase grant');

    const checkStatement = async (compensationPoints: string, netPoints: string): Promise<void> => {
      const reads = query.mock.calls.length;
      await post(app)
        .send({ orderId })
        .expect('Cache-Control', 'private, no-store')
        .expect(200, {
          source: 'FIXTURE',
          statement: { originalPoints: '5', compensationPoints, netPoints },
        });
      for (const [token, id] of [
        [reader(), 'ORD_00000000000000000000000002'],
        [reader(organizationId, 'USR-PEER'), orderId],
        [reader(foreign), orderId],
      ] as const) {
        await post(app, token)
          .send({ orderId: id })
          .expect('Cache-Control', 'private, no-store')
          .expect(200, { source: 'FIXTURE', statement: null });
      }
      expect(query).toHaveBeenCalledTimes(reads);
    };
    await checkStatement('0', '5');

    // Reusing a provider definition must not let one app read another's postings.
    const isolated = await Test.createTestingModule({ providers: [provider] }).compile();
    try {
      const second = isolated.get(PurchasePostingSimulation);
      expect(runWithContext(system, () => second.postedPoints(scope, ruleId))).toBeUndefined();
    } finally {
      await isolated.close();
    }

    const target = { reversalId, orderId, settlementId, status: 'APPLIED' };
    const caseScope = expect.objectContaining({
      values: expect.arrayContaining([organizationId, reversalId]),
    });
    const grantScope = expect.objectContaining({
      values: expect.arrayContaining([organizationId, orderId, settlementId]),
    });
    // A case alone cannot authorize an offset. Exercise the real reconciliation
    // with synthetic case, grant and frozen reservation rows, including a mismatch.
    for (const [reservedPoints, added] of [
      [points + 1, null],
      [points, 1],
      [points, 0],
    ] as const) {
      query
        .mockClear()
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([target])
        .mockResolvedValueOnce([
          {
            status: 'REVERSED',
            cases: ['APPLIED'],
            fullyReversed: true,
            grants: grants.map((grant) => ({ ...grant, userId })),
            evaluation: { userId, rules: [{ ruleId, reservedPoints }] },
          },
        ]);
      const result = await runWithContext(system, () =>
        simulation.compensate(organizationId, reversalId),
      );
      expect(result).toBe(added);
      // Both case resolution and grant verification must run again on replay.
      expect(query.mock.calls.map(([, selection]) => selection)).toEqual([
        caseScope,
        caseScope,
        grantScope,
      ]);
      if (added === null) await checkStatement('0', '5');
      else await checkStatement('-5', '0');
    }

    // Even a late duplicate with stale SETTLED evidence cannot reopen the award.
    await runWithContext(system, async () => {
      expect(await simulation.simulate(scope)).toBe(0);
      expect(simulation.reversal(purchase)?.postedGrants(purchase)).toEqual(grants);
    });
    await checkStatement('-5', '0');
  });
});
