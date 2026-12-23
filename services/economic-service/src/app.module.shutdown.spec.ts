import { PrismaService } from './prisma/prisma.service';
import 'reflect-metadata';
import {
  VersioningType,
  type FactoryProvider as NestFactoryProvider,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  OutboxPurgeScheduler,
  OutboxRelay,
  OutboxShutdown,
  EventConsumer,
  type OutboxStopOptions,
} from '@rasta/nest-common';
import { expectNotDisclosed, mintTestInternalToken } from '@rasta/testing';
import request from 'supertest';
import {
  ECONOMIC_TEST_SOURCE,
  provinceJson,
  PURCHASING_PROVINCE,
  TEST_PROVINCE,
} from '../test/province';
import { AppModule } from './app.module';
import { loadEconomicEnv, type EconomicEnv } from './config/env';
import { LedgerService } from './ledger/ledger.service';
import { EconomicGaugeSampler } from './observability/gauge-sampler';
import { PurchaseRewardConsumer } from './consumers/purchase-reward.consumer';
import { RewardTriggerConsumer } from './consumers/reward-trigger.consumer';
import { SettlementAuthorityConsumer } from './consumers/settlement-authority.consumer';
import { StatementSettlementConsumer } from './consumers/statement-settlement.consumer';
import { KafkaEventPublisher } from './outbox/kafka.publisher';
import { PaymentReconciliationSweeper } from './payment/payment-reconciliation.sweeper';
import { SourceFactsClient } from './provenance/source-facts.client';
import { RewardService } from './reward/reward.service';
import type { TransactionRowLike } from './shared/views';
import { ENV, LOGGER, SOURCE_FACTS } from './tokens';
import { TransactionService } from './transaction/transaction.service';
import { LedgerBalanceAudit } from './wallet/balance-audit';

// Check production shutdown wiring separately from the standalone consumer
// lifecycle tests below. Excluded owners must leave no active Kafka workers.
interface FactoryProvider {
  provide: unknown;
  inject?: unknown[];
  useFactory: (...args: unknown[]) => unknown;
}

function outboxShutdownProviders(): FactoryProvider[] {
  const providers = (Reflect.getMetadata('providers', AppModule) ?? []) as unknown[];
  return providers.filter(
    (provider): provider is FactoryProvider =>
      typeof provider === 'object' &&
      provider !== null &&
      (provider as { provide?: unknown }).provide === OutboxShutdown,
  );
}

function outboxShutdownProvider(): FactoryProvider {
  const [found] = outboxShutdownProviders();
  if (!found) throw new Error('AppModule provides no OutboxShutdown');
  return found;
}

/** Calls the factory with recording stand-ins; returns each token's stop calls. */
async function stopThroughFactory(): Promise<{
  inject: unknown[];
  stops: Map<unknown, (OutboxStopOptions | undefined)[]>;
}> {
  const provider = outboxShutdownProvider();
  const inject = provider.inject ?? [];
  const stops = new Map<unknown, (OutboxStopOptions | undefined)[]>();
  const args = inject.map((token) =>
    token === ENV
      ? { SHUTDOWN_TIMEOUT_MS: 25_000 }
      : {
          stop: async (options?: OutboxStopOptions) => {
            stops.set(token, [...(stops.get(token) ?? []), options]);
          },
        },
  );
  await (provider.useFactory(...args) as OutboxShutdown).stop();
  return { inject, stops };
}

type ConsumerStop = (options?: OutboxStopOptions) => Promise<void>;

/** The `build` a consumer takes: a stand-in `EventConsumer` whose `stop` is the one given. */
const buildOf = (stop: ConsumerStop) => () =>
  ({ start: async () => undefined, stop }) as unknown as EventConsumer;

function marketplaceToken(env: EconomicEnv, organizationId: string): Promise<string> {
  return mintTestInternalToken(
    {
      secret: env.INTERNAL_TOKEN_SECRET,
      issuer: env.INTERNAL_TOKEN_ISSUER,
      ttlSeconds: env.INTERNAL_TOKEN_TTL_SECONDS,
    },
    'marketplace-service',
    env.SERVICE_NAME,
    'SERVICE',
    organizationId,
  );
}

async function checkOrderAccess(
  app: INestApplication,
  env: EconomicEnv,
  reads: { findMany: jest.Mock; findUnique: jest.Mock },
  parts: boolean,
): Promise<void> {
  const payer = 'org-payer';
  const token = await marketplaceToken(env, payer);
  const api = request(app.getHttpServer());
  const path = '/v1/transactions';
  const lookup = {
    transactionType: 'MARKETPLACE_ORDER',
    sourceType: 'ORDER',
    sourceReference: 'test-order',
  };
  // Only an enabled deployment should reach validation of this incomplete command.
  await api
    .post(path)
    .set('X-Internal-Token', token)
    .send(lookup)
    .expect(parts ? 400 : 403);
  await api
    .get(path)
    .set('X-Internal-Token', token)
    .set('X-Organization-Id', 'org-other')
    .query(lookup)
    .expect(403);
  await api
    .get(path)
    .set('X-Internal-Token', token)
    .query({ ...lookup, transactionType: [lookup.transactionType, 'PROCUREMENT_ORDER'] })
    .expect(400);
  expect(reads.findMany).not.toHaveBeenCalled();

  // History is restricted to enabled order types and business lines, even for the payer.
  const occurredAt = new Date('2026-01-01T00:00:00Z');
  const row: TransactionRowLike = {
    ...lookup,
    id: 'existing-order-transaction',
    organizationId: payer,
    counterpartyOrganizationId: 'org-supplier',
    businessLine: null,
    status: 'CREATED',
    grossAmountMinor: 9_007_199_254_740_993n,
    commissionAmountMinor: 0n,
    netAmountMinor: 9_007_199_254_740_993n,
    currency: 'IRR',
    occurredAt,
    createdAt: occurredAt,
    createdBy: 'marketplace-service',
    disputedAt: null,
    disputedBy: null,
    disputeReason: null,
    disputeResolvedAt: null,
    disputeResolvedBy: null,
    disputeResolution: null,
    settledAt: null,
    failureReason: null,
  };
  const rfq = env.RASTA_PROVINCE_PROFILE.modules.includes('rfq');
  const types = [
    'WALLET_TOP_UP',
    ...(parts ? ['MARKETPLACE_ORDER'] : []),
    ...(rfq ? ['PROCUREMENT_ORDER'] : []),
  ];
  const lines = [...(parts ? ['PARTS'] : []), ...(rfq ? ['PROCUREMENT'] : [])];
  reads.findMany.mockResolvedValueOnce(parts ? [row] : []);
  const page = await api
    .get(path)
    .set('X-Internal-Token', token)
    .query({ ...lookup, limit: 1 })
    .expect(200);
  expect(reads.findMany).toHaveBeenCalledTimes(1);
  expect(reads.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        AND: [
          {
            organizationId: payer,
            AND: {
              transactionType: { in: types },
              OR: [{ businessLine: null }, { businessLine: { in: lines } }],
            },
          },
          lookup,
        ],
      },
      take: 2,
    }),
  );
  expect(page.body).toEqual({
    items: parts
      ? [
          {
            ...row,
            occurredAt: occurredAt.toISOString(),
            createdAt: occurredAt.toISOString(),
            grossAmountMinor: '9007199254740993',
            commissionAmountMinor: '0',
            netAmountMinor: '9007199254740993',
            heldProven: false,
          },
        ]
      : [],
    nextCursor: null,
    hasMore: false,
  });

  // A valid marketplace signature for a third organization confers no party access.
  reads.findUnique.mockResolvedValueOnce({ ...row, legs: [], commission: null, settlement: null });
  const denied = await api
    .get(`${path}/${row.id}`)
    .set('X-Internal-Token', await marketplaceToken(env, 'org-other'))
    .expect(404);
  expect(reads.findUnique).toHaveBeenCalledTimes(1);
  expectNotDisclosed(denied.body, [
    row.grossAmountMinor.toString(),
    payer,
    'org-supplier',
    lookup.sourceReference,
  ]);
}

describe('province order access and worker lifecycle', () => {
  afterEach(() => jest.restoreAllMocks());

  // Legacy source URLs must never activate provincial subscriptions.
  const maintenance = { MAINTENANCE_SERVICE_URL: 'http://maintenance.invalid' };
  const contract = { CONTRACT_SERVICE_URL: 'http://contract.invalid' };
  const fleet = { FLEET_SERVICE_URL: 'http://fleet.invalid' };
  const approval = {
    groupId: 'economic-service.settlement-authority',
    topics: ['rasta.maintenance.v1'],
  };
  const statement = {
    groupId: 'economic-service.statement-settlement',
    topics: ['rasta.contract.v1'],
  };

  it.each([
    { profile: provinceJson('parts'), owners: {}, groups: [] },
    { profile: provinceJson('procurement'), owners: {}, groups: [] },
    { profile: provinceJson('procurement', 'rfq'), owners: {}, groups: [] },
    { profile: provinceJson('inventory'), owners: {}, groups: [] },
    { profile: provinceJson('rewards'), owners: {}, groups: [] },
    { profile: PURCHASING_PROVINCE, owners: {}, groups: [] },
    { profile: TEST_PROVINCE, owners: {}, groups: [] },
    { profile: PURCHASING_PROVINCE, legacy: { ...maintenance, ...fleet }, owners: {}, groups: [] },
    { profile: TEST_PROVINCE, legacy: contract, owners: {}, groups: [] },
    { profile: TEST_PROVINCE, legacy: fleet, owners: {}, groups: [] },
    { profile: TEST_PROVINCE, legacy: maintenance, owners: {}, groups: [] },
    {
      profile: TEST_PROVINCE,
      legacy: { ...maintenance, ...contract, ...fleet },
      owners: {},
      groups: [],
    },
    // Exercise partial and full worker sets with synthetic owners after validation.
    { profile: PURCHASING_PROVINCE, owners: { ...maintenance, ...fleet }, groups: [approval] },
    { profile: TEST_PROVINCE, owners: contract, groups: [statement] },
    { profile: TEST_PROVINCE, owners: fleet, groups: [] },
    {
      profile: TEST_PROVINCE,
      owners: maintenance,
      groups: [approval],
    },
    {
      profile: TEST_PROVINCE,
      owners: { ...maintenance, ...contract, ...fleet },
      groups: [approval, statement],
    },
  ])(
    'checks order access and drains selected groups for $profile with $owners ($#)',
    async ({ profile, legacy, owners, groups }) => {
      const env = {
        ...loadEconomicEnv({
          ...ECONOMIC_TEST_SOURCE,
          MAINTENANCE_SERVICE_URL: undefined,
          CONTRACT_SERVICE_URL: undefined,
          FLEET_SERVICE_URL: undefined,
          ...legacy,
          NODE_ENV: 'test',
          KAFKA_ALLOW_PLAINTEXT: 'true',
          RASTA_PROVINCE_PROFILE: profile,
        }),
        ...owners,
      };
      const providers: NestFactoryProvider[] = Reflect.getMetadata('providers', AppModule);
      const tokens = new Set<unknown>([
        SOURCE_FACTS,
        SettlementAuthorityConsumer,
        StatementSettlementConsumer,
        RewardTriggerConsumer,
        PurchaseRewardConsumer,
        OutboxShutdown,
      ]);
      const factories = providers.filter((p) => tokens.has(p.provide));
      expect(factories).toHaveLength(tokens.size);
      const reads = { findMany: jest.fn(), findUnique: jest.fn() };
      const peers = [
        OutboxRelay,
        OutboxPurgeScheduler,
        PaymentReconciliationSweeper,
        LedgerBalanceAudit,
        EconomicGaugeSampler,
        KafkaEventPublisher,
        PrismaService,
      ].map((provide) => ({
        provide,
        useValue: {
          ...(provide === PrismaService ? { client: { transaction: reads } } : {}),
          stop: jest.fn().mockResolvedValue(undefined),
          start: jest.fn(),
          assertRuntimeRole: jest.fn().mockResolvedValue(undefined),
        },
      }));
      const start = jest.spyOn(EventConsumer.prototype, 'start').mockResolvedValue(undefined);
      const stop = jest.spyOn(EventConsumer.prototype, 'stop').mockResolvedValue(undefined);
      const ensureAccounts = jest
        .spyOn(LedgerService.prototype, 'ensurePlatformAccounts')
        .mockResolvedValue(undefined);
      const builder = Test.createTestingModule({ imports: [AppModule.forRoot(env)] })
        .overrideProvider(LOGGER)
        .useValue({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() });
      for (const peer of peers) builder.overrideProvider(peer.provide).useValue(peer.useValue);
      const module = await builder.compile();
      const app = module.createNestApplication();
      app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
      try {
        expect(module.get<EconomicEnv>(ENV)).toBe(env);
        expect(module.get(TransactionService)).toBeInstanceOf(TransactionService);
        expect(module.get(RewardService)).toBeInstanceOf(RewardService);
        await app.init();
        expect(ensureAccounts).toHaveBeenCalledTimes(1);
        expect(ensureAccounts.mock.contexts[0]).toBe(module.get(LedgerService));
        expect(start).toHaveBeenCalledTimes(groups.length);
        for (const group of groups) {
          expect(start.mock.contexts).toContainEqual(
            expect.objectContaining({ options: expect.objectContaining(group) }),
          );
        }
        expect(module.get(RewardTriggerConsumer)).toBeNull();
        if (Object.keys(owners).length) {
          expect(module.get(SOURCE_FACTS)).toBeInstanceOf(SourceFactsClient);
        } else {
          expect(module.get(SOURCE_FACTS)).toBeNull();
        }
        for (const [token, group] of [
          [SettlementAuthorityConsumer, approval],
          [StatementSettlementConsumer, statement],
        ] as const) {
          if (groups.some((selected) => selected.groupId === group.groupId)) {
            expect(module.get(token)).toBeInstanceOf(token);
          } else {
            expect(module.get(token)).toBeNull();
          }
        }
        const parts = [provinceJson('parts'), PURCHASING_PROVINCE, TEST_PROVINCE].includes(profile);
        await checkOrderAccess(app, env, reads, parts);
      } finally {
        await app.close();
      }
      const deadline = peers[0]?.useValue.stop.mock.calls[0]?.[0] as OutboxStopOptions;
      expect(deadline.deadlineAt).toEqual(expect.any(Number));
      for (const peer of peers) expect(peer.useValue.stop.mock.calls).toEqual([[deadline]]);
      expect(stop).toHaveBeenCalledTimes(groups.length);
      for (const started of start.mock.contexts) {
        expect(stop.mock.contexts.filter((worker) => worker === started)).toHaveLength(1);
      }
      for (const call of stop.mock.calls) expect(call).toEqual([deadline]);
    },
  );
});

describe('AppModule shutdown wiring (D-052)', () => {
  it('has one OutboxShutdown, holding the relay, the purge and every worker', async () => {
    // Two declarations would let the later replace the earlier, silently
    // dropping its workers (the #277/#279 merge).
    expect(outboxShutdownProviders()).toHaveLength(1);

    const { inject, stops } = await stopThroughFactory();

    const expected = [
      OutboxRelay,
      OutboxPurgeScheduler,
      PaymentReconciliationSweeper,
      SettlementAuthorityConsumer,
      StatementSettlementConsumer,
      RewardTriggerConsumer,
      PurchaseRewardConsumer,
      LedgerBalanceAudit,
      EconomicGaugeSampler,
      // Closed last, after the drain, by the same deadline (D-052 phase 4b):
      // app.module.publisher-close.spec.ts.
      KafkaEventPublisher,
      PrismaService,
    ];
    expect(new Set(inject)).toEqual(new Set([...expected, ENV]));
    expect(inject).toHaveLength(expected.length + 1);
    for (const token of expected) expect(stops.get(token)).toHaveLength(1);
    expect(stops.size).toBe(expected.length);
  });

  it('stops the relay and the balance audit together, by one deadline', async () => {
    const { inject, stops } = await stopThroughFactory();
    const deadlines = new Map([...stops].map(([token, calls]) => [token, calls[0]?.deadlineAt]));

    expect(inject).toEqual(
      expect.arrayContaining([OutboxRelay, LedgerBalanceAudit, KafkaEventPublisher]),
    );
    expect(deadlines.size).toBe(inject.length - 1);
    expect(new Set(deadlines.values()).size).toBe(1);
    expect(deadlines.get(LedgerBalanceAudit)).toBeGreaterThan(Date.now());
  });
});

describe('Worker deadlines (D-052)', () => {
  it('gives provincial workers the shutdown budget with the exit reserve', async () => {
    const before = Date.now();
    const { inject, stops } = await stopThroughFactory();

    expect(stops.size).toBe(inject.length - 1);
    expect(stops.get(PaymentReconciliationSweeper)).toHaveLength(1);
    expect(stops.get(SettlementAuthorityConsumer)).toHaveLength(1);
    expect(stops.get(StatementSettlementConsumer)).toHaveLength(1);
    expect(stops.get(RewardTriggerConsumer)).toHaveLength(1);
    const deadlines = new Set([...stops.values()].map((calls) => calls[0]?.deadlineAt));
    expect(deadlines.size).toBe(1);
    const [deadlineAt] = [...deadlines];
    expect(deadlineAt).toBeGreaterThanOrEqual(before + 23_000);
    expect(deadlineAt).toBeLessThanOrEqual(Date.now() + 23_000);
  });

  it.each([
    ['SettlementAuthorityConsumer', SettlementAuthorityConsumer],
    ['StatementSettlementConsumer', StatementSettlementConsumer],
    ['RewardTriggerConsumer', RewardTriggerConsumer],
  ] as const)(
    '%s passes the deadline to its EventConsumer; its own hook joins that stop',
    async (_name, Consumer) => {
      const consumerStop = jest.fn(async (_options?: OutboxStopOptions) => undefined);
      const consumer = new Consumer(
        buildOf(consumerStop),
        {} as never,
        { grantsEnabled: true } as never,
        {} as never,
        null as never,
      );

      await consumer.stop({ deadlineAt: 1234 });
      await consumer.onApplicationShutdown();

      const calls = [[{ deadlineAt: 1234 }]];
      expect(consumerStop.mock.calls).toHaveLength(calls.length);
      expect(consumerStop.mock.calls).toEqual(calls);
    },
  );
});
