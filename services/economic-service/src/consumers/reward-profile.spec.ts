import { randomBytes } from 'node:crypto';
import type { FactoryProvider, OnModuleInit } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { DLQ_REASONS, type EventEnvelope } from '@rasta/contracts';
import { EnvValidationError } from '@rasta/config';
import profiles from '@rasta/contracts/src/common/__tests__/procurement-profiles.json';
import {
  createSystemContext,
  EventConsumer,
  type HandlerOutcome,
  runWithContext,
} from '@rasta/nest-common';
import { LegacyRewardService } from '../../test/legacy-rewards.fixture';
import { DUPLICATE_PROFILE_KEYS } from '../../test/province';
import { FakeSourceFacts } from '../../test/source-facts.fake';
import { AppModule } from '../app.module';
import { type EconomicEnv, loadEconomicEnv } from '../config/env';
import { CONSUMED_EVENTS } from '../events/consumed';
import type { Reward, RewardSourceEvaluation } from '../generated/prisma';
import type { LedgerService } from '../ledger/ledger.service';
import { withCommitReporting } from '../prisma/commit-reporting';
import type { PrismaService } from '../prisma/prisma.service';
import { type RewardOwner, RewardService } from '../reward/reward.service';
import { SOURCE_FACTS } from '../tokens';
import type { WalletService } from '../wallet/wallet.service';
import { RewardTriggerConsumer } from './reward-trigger.consumer';
import { SettlementAuthorityConsumer } from './settlement-authority.consumer';
import { StatementSettlementConsumer } from './statement-settlement.consumer';

const usage = { organizationId: 'ORG_A', assetId: 'AST_1', usageRecordId: 'USG_1' };
const event = {
  eventId: 'evt-1',
  eventName: CONSUMED_EVENTS.USAGE_RECORDED,
  eventVersion: 1,
  occurredAt: '2026-10-03T10:00:00.000Z',
  producer: 'fleet-service',
  producerVersion: '1.0.0',
  aggregateType: 'UsageRecord',
  aggregateId: usage.usageRecordId,
  tenantId: usage.organizationId,
  correlationId: 'corr-reward-profile',
  payload: usage,
} as EventEnvelope;

function profile(...modules: string[]): string {
  return JSON.stringify({ provinceId: 'test', modules });
}

const legacyUrls = {
  MAINTENANCE_SERVICE_URL: 'http://localhost:3105',
  FLEET_SERVICE_URL: 'http://localhost:3104',
  CONTRACT_SERVICE_URL: 'http://localhost:3111',
};

function environment(raw?: string, urls: Partial<typeof legacyUrls> = legacyUrls): EconomicEnv {
  return loadEconomicEnv({
    DATABASE_URL: 'postgresql://localhost:5432/test',
    KAFKA_BROKERS: 'localhost:9092',
    KAFKA_SSL: 'true',
    KAFKA_SASL_PASSWORD: randomBytes(32).toString('hex'),
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/test',
    OIDC_JWKS_URI: 'http://localhost:8080/certs',
    OIDC_AUDIENCE: 'test-api',
    INTERNAL_TOKEN_SECRET: randomBytes(32).toString('hex'),
    ...urls,
    RASTA_PROVINCE_PROFILE: raw,
  });
}

function storage(cappedRules = false) {
  const marked = new Set<string>();
  const processedEvent = {
    findUnique: jest.fn(
      async ({ where }: { where: { eventId_consumerName: { eventId: string } } }) =>
        marked.has(where.eventId_consumerName.eventId) ? where.eventId_consumerName : null,
    ),
    create: jest.fn(async ({ data }: { data: { eventId: string } }) => marked.add(data.eventId)),
  };
  type Evaluation = Omit<RewardSourceEvaluation, 'evaluatedAt'>;
  type FactKey = Pick<Evaluation, 'organizationId' | 'triggerEvent' | 'sourceReference'>;
  const evaluations: Evaluation[] = [];
  const sameFact = (key: FactKey) => (row: FactKey) =>
    row.organizationId === key.organizationId &&
    row.triggerEvent === key.triggerEvent &&
    row.sourceReference === key.sourceReference;
  const rewardSourceEvaluation = {
    findUnique: jest.fn(
      async ({ where }: { where: { organizationId_triggerEvent_sourceReference: FactKey } }) =>
        evaluations.find(sameFact(where.organizationId_triggerEvent_sourceReference)) ?? null,
    ),
    createMany: jest.fn(async ({ data }: { data: Evaluation[] }) => {
      evaluations.push(...data);
      return { count: data.length };
    }),
  };
  const validFrom = new Date('2026-01-01T00:00:00Z');
  const rule = {
    id: 'rule-1',
    organizationId: usage.organizationId,
    triggerEvent: event.eventName,
    rewardType: 'POINTS',
    points: 5,
    condition: null,
    creditPerPointMinor: null,
    periodCap: cappedRules ? 6 : null,
    periodType: cappedRules ? 'MONTH' : null,
    validFrom,
    validTo: null,
    status: 'ACTIVE',
    statusHistory: [{ id: 1n, status: 'ACTIVE', effectiveAt: validFrom }],
  };
  const rules = [rule];
  if (cappedRules) rules.push({ ...rule, id: 'rule-2', points: 7, periodCap: 9 });
  const grants: Reward[] = [];
  const owned = (scope: RewardOwner) => (row: RewardOwner) =>
    row.organizationId === scope.organizationId && row.userId === scope.userId;
  const zero = { totalPoints: 0, levelId: null, lifetimeCreditMinor: 0n };
  let balance: (RewardOwner & typeof zero) | null = null;
  type BalanceKey = { organizationId_userId: RewardOwner };
  const client = {
    $executeRaw: async () => 1,
    $queryRaw: async () => [balance ?? zero],
    reward: {
      findUnique: async ({
        where,
      }: {
        where: {
          organizationId: string;
          ruleId_sourceReference: Pick<Reward, 'ruleId' | 'sourceReference'>;
        };
      }) => {
        const key = where.ruleId_sourceReference;
        return (
          grants.find(
            (row) =>
              row.organizationId === where.organizationId &&
              row.ruleId === key.ruleId &&
              row.sourceReference === key.sourceReference,
          ) ?? null
        );
      },
      findMany: async ({
        where,
      }: {
        where: RewardOwner | (FactKey & { ruleId: { in: string[] } });
      }) => {
        if ('userId' in where) return grants.filter(owned(where));
        return grants
          .filter(sameFact(where))
          .filter((row) => where.ruleId.in.includes(row.ruleId))
          .map((row) => ({
            ...row,
            rule: { periodType: rules.find((r) => r.id === row.ruleId)?.periodType },
          }));
      },
      aggregate: jest.fn(
        async ({ where }: { where: RewardOwner & Pick<Reward, 'ruleId' | 'periodKey'> }) => ({
          _sum: {
            points: grants
              .filter(owned(where))
              .filter((row) => row.ruleId === where.ruleId && row.periodKey === where.periodKey)
              .reduce((sum, row) => sum + row.points, 0),
          },
        }),
      ),
      create: jest.fn(async ({ data }: { data: Reward }) => {
        grants.push(data);
      }),
    },
    rewardBalance: {
      update: jest.fn(
        async ({ where, data }: { where: BalanceKey; data: { totalPoints: number } }) => {
          balance = { ...where.organizationId_userId, ...zero, totalPoints: data.totalPoints };
        },
      ),
      findUnique: async ({ where }: { where: BalanceKey }) =>
        balance && owned(where.organizationId_userId)(balance) ? balance : null,
    },
    rewardLevel: { findMany: async () => [] },
    processedEvent,
    rewardSourceEvaluation,
    rewardRule: { findMany: jest.fn(async () => rules) },
    rewardEvaluationCutover: { findUnique: async () => ({ cutoverAt: new Date(0) }) },
  };
  const managed = withCommitReporting({
    $transaction: async (work: (tx: typeof client) => Promise<unknown>) => work(client),
  });
  const prisma = {
    client: { ...client, $transaction: managed.$transaction },
    transaction: managed.$transaction,
  } as unknown as PrismaService;
  const enqueue = jest.fn();
  return { client, prisma, enqueue, marked, rules, evaluations, grants };
}

function fixture(
  raw?: string | EconomicEnv,
  state = storage(),
  Service: typeof RewardService = RewardService,
) {
  const env = typeof raw === 'object' ? raw : environment(raw);
  const { client, prisma, enqueue, marked } = state;
  const rewards = new Service(
    prisma,
    { enqueue } as unknown as LedgerService,
    {} as WalletService,
    env,
  );
  const grant = jest.spyOn(rewards, 'grantFor');
  const sources = new FakeSourceFacts();
  const start = jest.fn(async () => undefined);
  const stop = jest.fn(async () => undefined);
  const build = jest.fn(
    (_handler: (input: EventEnvelope) => Promise<HandlerOutcome>) =>
      ({ start, stop }) as unknown as EventConsumer,
  );
  const consumer = new RewardTriggerConsumer(build, prisma, rewards, sources);
  return {
    consumer,
    build,
    start,
    stop,
    rewards,
    grant,
    sources,
    client,
    enqueue,
    marked,
    env,
    prisma,
  };
}

describe('reward trigger redelivery after a partial grant', () => {
  const owner = { recordedBy: 'USR_OWNER', recordedAt: event.occurredAt };
  const history = (
    rewards: RewardService,
    organizationId = usage.organizationId,
    userId = owner.recordedBy,
  ) =>
    runWithContext(
      createSystemContext({
        correlationId: event.correlationId,
        organizationId,
        userId,
        callerService: 'economic-service',
      }),
      () => rewards.myRewards(10),
    );

  async function subscribe(state: ReturnType<typeof storage>) {
    const instance = fixture(profile('rewards'), state, LegacyRewardService);
    instance.sources.recorded(usage, owner);
    await instance.consumer.onModuleInit();
    const deliver = instance.build.mock.calls[0]?.[0];
    if (!deliver) throw new Error('Missing reward handler');
    return { ...instance, deliver };
  }

  async function interrupted() {
    const state = storage(true);
    const first = await subscribe(state);
    // The database need not return candidates in the saved selection order.
    state.rules.reverse();
    // Fail before the second rule writes. The integration test also fails after its writes.
    state.client.reward.aggregate
      .mockResolvedValueOnce({ _sum: { points: 0 } })
      .mockRejectedValueOnce(new Error('synthetic cap lookup interruption'));
    await expect(first.deliver(event)).rejects.toMatchObject({
      permanent: false,
      outcomes: [{ kind: 'GRANTED', ruleId: 'rule-1', points: 5 }],
      failures: [{ ruleId: 'rule-2' }],
    });
    expect(state.marked.size).toBe(0);
    const partial = await history(first.rewards);
    expect(partial).toMatchObject({
      balance: { totalPoints: 5 },
      rewards: [{ ruleId: 'rule-1', points: 5, periodKey: '2026-10' }],
    });
    await first.consumer.stop();
    state.rules.reverse();
    return { state, partial };
  }

  it('resumes only the saved rules and consumes both monthly caps exactly once across restarts', async () => {
    const { state, partial } = await interrupted();
    const resumed = await subscribe(state);
    const [firstRule] = state.rules;
    if (!firstRule) throw new Error('Missing first rule');
    state.rules.push({ ...firstRule, id: 'late-rule' });
    await expect(resumed.deliver(event)).resolves.toBeUndefined();
    expect(state.marked).toEqual(new Set([event.eventId]));
    const complete = await history(resumed.rewards);
    expect(complete).toMatchObject({
      balance: { totalPoints: 12, lifetimeCreditMinor: 0n },
      rewards: [partial.rewards[0], { ruleId: 'rule-2', points: 7, periodKey: '2026-10' }],
    });
    for (const other of [
      await history(resumed.rewards, 'ORG_B'),
      await history(resumed.rewards, usage.organizationId, 'USR_OTHER'),
    ]) {
      expect(other).toMatchObject({ balance: null, rewards: [] });
    }
    await resumed.consumer.stop();

    const replay = await subscribe(state);
    await expect(replay.deliver(event)).resolves.toBe('SKIPPED');
    await expect(replay.deliver({ ...event, eventId: 'new-envelope' })).resolves.toBe('SKIPPED');
    expect(await history(replay.rewards)).toEqual(complete);
    expect(state.client.reward.create).toHaveBeenCalledTimes(2);
    expect(state.client.rewardBalance.update).toHaveBeenCalledTimes(2);
    expect(state.enqueue).toHaveBeenCalledTimes(2);
    expect(state.client.rewardSourceEvaluation.createMany).toHaveBeenCalledTimes(1);
    expect(resumed.sources.calls).toHaveLength(1);
    expect(replay.sources.calls).toHaveLength(0);

    state.rules.pop();
    for (const id of ['next', 'exhausted']) {
      const payload = { ...usage, usageRecordId: id };
      replay.sources.recorded(payload, owner);
      await replay.deliver({ ...event, eventId: id, aggregateId: id, payload });
    }
    expect(await history(replay.rewards)).toMatchObject({
      balance: { totalPoints: 15 },
      rewards: [
        ...complete.rewards,
        { ruleId: 'rule-1', sourceReference: 'next', points: 1 },
        { ruleId: 'rule-2', sourceReference: 'next', points: 2 },
      ],
    });
    await replay.consumer.stop();
  });

  it.each([0, 1])(
    'does not acknowledge an incomplete lookup returning %i saved rules',
    async (count) => {
      const { state, partial } = await interrupted();
      const resumed = await subscribe(state);
      state.client.rewardRule.findMany.mockResolvedValueOnce(state.rules.slice(0, count));
      await expect(resumed.deliver(event)).rejects.toMatchObject({ permanent: false });
      expect(state.marked.size).toBe(0);
      expect(await history(resumed.rewards)).toEqual(partial);
      await expect(resumed.deliver(event)).resolves.toBeUndefined();
      expect((await history(resumed.rewards)).balance?.totalPoints).toBe(12);
      expect(state.enqueue).toHaveBeenCalledTimes(2);
      await resumed.consumer.stop();
    },
  );

  it('leaves an evaluated source with an empty selection unprocessed', async () => {
    const { state, partial } = await interrupted();
    const [evaluation] = state.evaluations;
    if (!evaluation) throw new Error('Missing evaluation');
    evaluation.ruleIds = [];
    const resumed = await subscribe(state);
    await expect(resumed.deliver(event)).rejects.toThrow('no recorded rules');
    expect(resumed.grant).not.toHaveBeenCalled();
    expect(state.marked.size).toBe(0);
    expect(await history(resumed.rewards)).toEqual(partial);
    await resumed.consumer.stop();
  });

  it('can finish an older evaluation with only a committed owner and month as evidence', async () => {
    const { state, partial } = await interrupted();
    const [evaluation] = state.evaluations;
    const [grant] = state.grants;
    if (!evaluation || !grant) throw new Error('Missing partial grant');
    evaluation.subjectUserId = null;
    evaluation.occurredAt = null;
    grant.occurredAt = null;
    const resumed = await subscribe(state);
    await expect(resumed.deliver(event)).resolves.toBeUndefined();
    expect(await history(resumed.rewards)).toMatchObject({
      balance: { totalPoints: 12 },
      rewards: [partial.rewards[0], { ruleId: 'rule-2', points: 7 }],
    });
    expect(state.enqueue).toHaveBeenCalledTimes(2);
    expect(state.marked).toEqual(new Set([event.eventId]));
    await resumed.consumer.stop();
  });

  it.each([
    { change: { recordedBy: 'USR_OTHER' }, legacy: false },
    { change: { recordedBy: 'SYSTEM' }, legacy: false },
    { change: { recordedAt: '2026-11-03T10:00:00.000Z' }, legacy: false },
    { change: { recordedBy: 'USR_OTHER' }, legacy: true },
    { change: { recordedAt: '2026-10-04T10:00:00.000Z' }, legacy: true },
    { change: { recordedAt: '2026-11-03T10:00:00.000Z' }, legacy: true, periodOnly: true },
  ])('refuses changed owner facts on redelivery (%#)', async ({ change, legacy, periodOnly }) => {
    const { state, partial } = await interrupted();
    if (legacy) {
      const [evaluation] = state.evaluations;
      if (!evaluation) throw new Error('Missing evaluation');
      evaluation.subjectUserId = null;
      evaluation.occurredAt = null;
    }
    if (periodOnly) {
      const [grant] = state.grants;
      if (!grant) throw new Error('Missing partial grant');
      grant.occurredAt = null;
    }
    const resumed = await subscribe(state);
    resumed.sources.recorded(usage, { ...owner, ...change });
    await expect(resumed.deliver(event)).rejects.toMatchObject({
      reason: DLQ_REASONS.SOURCE_UNCONFIRMED,
    });
    expect(resumed.grant).not.toHaveBeenCalled();
    expect(state.marked.size).toBe(0);
    expect(await history(resumed.rewards)).toEqual(partial);
    expect(state.enqueue).toHaveBeenCalledTimes(1);
    await resumed.consumer.stop();
  });
});

describe('provincial reward grants', () => {
  it.each([
    ...new Set([...DUPLICATE_PROFILE_KEYS, ...profiles.duplicateKeys]),
    undefined,
    '',
    '{',
    profile(),
    profile('inventory', 'rewards', 'inventory'),
    profile('inventory', 'rewards', 'rfq'),
    profile('inventory', 'return-shipments', 'rewards'),
    profile('parts', 'return-shipments', 'rewards'),
    profile('rfq', 'rewards'),
    profile('parts', 'rewards', 'insurance', 'rfq'),
    profile('rewards', 'unknown'),
    profile('rewards', 'rewards'),
    JSON.stringify({ provinceId: 'region:\u200b01', modules: ['rewards'] }),
    '{"provinceId":"test","modules":"rewards"}',
    '{"provinceId":"test","modules":["rewards"],"extra":true}',
  ])('rejects invalid profiles before starting consumers (%#)', (raw) => {
    expect(() => environment(raw)).toThrow(EnvValidationError);
  });

  it.each([
    profile('procurement', 'rfq'),
    profile('inventory'),
    profile('parts', 'inventory', 'return-shipments'),
    profile('insurance', 'parts', 'procurement', 'rfq'),
  ])('stays dormant without an explicit valid opt-in (%#)', async (raw) => {
    const { consumer, build, rewards, sources, grant, client, enqueue } = fixture(raw);
    await consumer.onModuleInit();
    expect(build).not.toHaveBeenCalled();
    await expect(consumer.handle(event)).resolves.toBe('SKIPPED');
    expect(sources.calls).toHaveLength(0);
    expect(client.processedEvent.findUnique).not.toHaveBeenCalled();
    expect(client.processedEvent.create).not.toHaveBeenCalled();
    expect(client.rewardSourceEvaluation.findUnique).not.toHaveBeenCalled();
    expect(client.rewardSourceEvaluation.createMany).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
    await expect(
      rewards.grantFor({
        organizationId: usage.organizationId,
        userId: 'USR_1',
        triggerEvent: 'SETTLEMENT_COMPLETED',
        sourceReference: 'TX_1',
        occurredAt: new Date(event.occurredAt),
        payload: { transactionId: 'TX_1' },
      }),
    ).resolves.toEqual([]);
    expect(client.rewardRule.findMany).not.toHaveBeenCalled();
    expect(client.reward.create).not.toHaveBeenCalled();
    expect(client.rewardBalance.update).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    await consumer.stop();
    await consumer.onApplicationShutdown();
  });

  it.each([
    { provinceId: '-', modules: ['rewards'] },
    { provinceId: 'region:01', modules: ['procurement', 'rfq', 'rewards'] },
    { provinceId: 'ir.yazd', modules: ['inventory', 'rewards'] },
    { provinceId: 'Zone_42', modules: ['return-shipments', 'rewards', 'inventory', 'parts'] },
    { provinceId: 'test', modules: ['parts', 'rewards'] },
    { provinceId: 'test', modules: ['rewards', 'insurance'] },
    { provinceId: 'آزمایشی', modules: ['rewards'] },
    { provinceId: 'test', modules: ['procurement', 'rfq', 'rewards'] },
  ])('keeps both excluded topics disconnected for the complete selection %j', async (selection) => {
    const { env, consumer, build, start, stop, rewards } = fixture(JSON.stringify(selection));
    expect(rewards.moduleEnabled).toBe(true);
    expect(rewards.grantsEnabled).toBe(false);
    expect(env.RASTA_PROVINCE_PROFILE).toEqual(selection);
    await consumer.onModuleInit();
    expect(build).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    await consumer.stop();
    expect(stop).not.toHaveBeenCalled();
  });

  it.each([
    [profile('parts'), {}],
    [profile('rewards'), {}],
    [profile('parts'), legacyUrls],
    [profile('rewards'), legacyUrls],
  ] as const)('leaves inbound workers and their source client inactive (%#)', async (raw, urls) => {
    const { env, prisma, rewards, sources } = fixture(environment(raw, urls));
    const providers: FactoryProvider<unknown>[] = Reflect.getMetadata(
      MODULE_METADATA.PROVIDERS,
      AppModule,
    );
    const source = providers.find((entry) => entry.provide === SOURCE_FACTS);
    expect(await source?.useFactory(env)).toBeNull();
    const start = jest.spyOn(EventConsumer.prototype, 'start').mockResolvedValue(undefined);
    try {
      // Even an injected source must not activate a worker without a selected owner.
      for (const token of [
        RewardTriggerConsumer,
        SettlementAuthorityConsumer,
        StatementSettlementConsumer,
      ]) {
        const provider = providers.find((entry) => entry.provide === token);
        const service = token === RewardTriggerConsumer ? rewards : {};
        expect(await provider?.useFactory(env, {}, prisma, service, sources)).toBeNull();
      }
      expect(start).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
    }
  });

  // No provincial profile enables the legacy engine. Inject its test control
  // and vary the owner URLs after validation to isolate the factory's guards.
  it.each([
    {
      owners: 'fleet',
      urls: { FLEET_SERVICE_URL: legacyUrls.FLEET_SERVICE_URL },
      topics: ['rasta.fleet.v1'],
    },
    {
      owners: 'maintenance',
      urls: { MAINTENANCE_SERVICE_URL: legacyUrls.MAINTENANCE_SERVICE_URL },
      topics: ['rasta.maintenance.v1'],
    },
    {
      owners: 'both',
      urls: legacyUrls,
      topics: ['rasta.fleet.v1', 'rasta.maintenance.v1'],
    },
    {
      owners: 'neither',
      urls: { CONTRACT_SERVICE_URL: legacyUrls.CONTRACT_SERVICE_URL },
      topics: [],
    },
  ])('limits the legacy reward group to configured owners ($owners)', async ({ urls, topics }) => {
    const { env, prisma, rewards, sources } = fixture(
      profile('rewards'),
      storage(),
      LegacyRewardService,
    );
    expect(rewards.grantsEnabled).toBe(true);
    const providers: FactoryProvider<RewardTriggerConsumer | null>[] = Reflect.getMetadata(
      MODULE_METADATA.PROVIDERS,
      AppModule,
    );
    const provider = providers.find((entry) => entry.provide === RewardTriggerConsumer);
    if (!provider) throw new Error('Missing reward consumer factory');
    const configured = { ...env, ...urls };
    const start = jest.spyOn(EventConsumer.prototype, 'start').mockResolvedValue(undefined);
    try {
      expect(await provider.useFactory(configured, {}, prisma, rewards, null)).toBeNull();
      const instance = await provider.useFactory(configured, {}, prisma, rewards, sources);
      if (topics.length === 0) {
        expect(instance).toBeNull();
        expect(start).not.toHaveBeenCalled();
        return;
      }
      await instance?.onModuleInit();
      expect(start).toHaveBeenCalledTimes(1);
      const worker = start.mock.contexts[0];
      expect(worker).toHaveProperty('options.groupId', RewardTriggerConsumer.CONSUMER_NAME);
      expect(worker).toHaveProperty('options.topics', topics);
    } finally {
      start.mockRestore();
    }
  });

  it.each([profile('parts'), profile('rewards')])(
    'starts only configured settlement providers (%#)',
    async (raw) => {
      const { env, prisma, rewards, sources } = fixture(raw);
      const owners = {
        ...env,
        MAINTENANCE_SERVICE_URL: 'http://127.0.0.1:9',
        FLEET_SERVICE_URL: 'http://127.0.0.1:9',
        CONTRACT_SERVICE_URL: 'http://127.0.0.1:9',
      };
      const providers: FactoryProvider<OnModuleInit | null>[] = Reflect.getMetadata(
        MODULE_METADATA.PROVIDERS,
        AppModule,
      );
      const start = jest.spyOn(EventConsumer.prototype, 'start').mockResolvedValue(undefined);
      try {
        for (const token of [
          RewardTriggerConsumer,
          SettlementAuthorityConsumer,
          StatementSettlementConsumer,
        ]) {
          const provider = providers.find((entry) => entry.provide === token);
          if (!provider) throw new Error(`Missing consumer factory for ${token.name}`);
          const service = token === RewardTriggerConsumer ? rewards : {};
          const instance = await provider.useFactory(owners, {}, prisma, service, sources);
          if (token === RewardTriggerConsumer) expect(instance).toBeNull();
          else expect(instance).not.toBeNull();
          await instance?.onModuleInit();
          expect(start).toHaveBeenCalledTimes(token === RewardTriggerConsumer ? 0 : 1);
          start.mockClear();
        }
      } finally {
        start.mockRestore();
      }
    },
  );

  it.each([
    event,
    {
      ...event,
      eventId: 'evt-purchase',
      eventName: 'ORDER_COMPLETED',
      producer: 'marketplace-service',
      aggregateType: 'Order',
      aggregateId: 'ORD_1',
      payload: { organizationId: usage.organizationId, orderId: 'ORD_1' },
    },
    {
      ...event,
      eventId: 'evt-maintenance',
      eventName: CONSUMED_EVENTS.MAINTENANCE_COMPLETED,
      producer: 'maintenance-service',
      aggregateType: 'MaintenanceRequest',
      aggregateId: 'REQ_1',
      payload: { organizationId: usage.organizationId, assetId: usage.assetId, requestId: 'REQ_1' },
    },
  ])('leaves retained $eventName untouched across restart and replay', async (retained) => {
    const state = storage();
    const { client, prisma, enqueue, marked } = state;
    const transaction = jest.spyOn(prisma, 'transaction');
    for (const raw of [
      profile('rewards'),
      profile(
        'parts',
        'insurance',
        'rfq',
        'procurement',
        'inventory',
        'return-shipments',
        'rewards',
      ),
    ]) {
      const { consumer, rewards, sources, grant, build } = fixture(raw, state);
      expect(rewards.moduleEnabled).toBe(true);
      expect(rewards.grantsAvailable).toBe(false);
      expect(rewards.purchaseTriggerAvailable).toBe(true);
      expect(rewards.orderRuleCreationAvailable).toBe(true);
      await consumer.onModuleInit();
      expect(build).not.toHaveBeenCalled();
      for (const delivery of [
        retained,
        retained,
        { ...retained, eventId: 're-emitted' },
        { ...retained, tenantId: 'ORG_B' },
      ]) {
        await expect(consumer.handle(delivery)).resolves.toBe('SKIPPED');
      }
      expect(sources.calls).toHaveLength(0);
      expect(grant).not.toHaveBeenCalled();
      await consumer.stop();

      const occurredAt = new Date(retained.occurredAt);
      const organizationId = usage.organizationId;
      await expect(
        rewards.applicableRuleIds(organizationId, retained.eventName, occurredAt),
      ).resolves.toEqual([]);
      for (const triggerEvent of [retained.eventName, 'SETTLEMENT_COMPLETED']) {
        await expect(
          rewards.grantFor({
            organizationId,
            triggerEvent,
            occurredAt,
            sourceReference: retained.aggregateId,
            userId: 'USR_OWNER',
            payload: {},
            onlyRuleIds: triggerEvent === retained.eventName ? ['RUL_1'] : undefined,
          }),
        ).resolves.toEqual([]);
      }
    }
    expect(transaction).not.toHaveBeenCalled();
    expect(marked.size).toBe(0);
    expect(client.processedEvent.findUnique).not.toHaveBeenCalled();
    expect(client.processedEvent.create).not.toHaveBeenCalled();
    expect(client.rewardSourceEvaluation.findUnique).not.toHaveBeenCalled();
    expect(client.rewardSourceEvaluation.createMany).not.toHaveBeenCalled();
    expect(client.rewardRule.findMany).not.toHaveBeenCalled();
    expect(client.reward.create).not.toHaveBeenCalled();
    expect(client.rewardBalance.update).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('legacy engine control grants one retained fact once after restart, redelivery and re-emission', async () => {
    const state = storage();
    const selection = {
      provinceId: 'ir.yazd',
      modules: ['parts', 'insurance', 'rfq', 'procurement', 'inventory', 'return-shipments'],
    };
    const disabled = fixture(JSON.stringify(selection), state);
    expect(disabled.env.RASTA_PROVINCE_PROFILE).toEqual(selection);
    await disabled.consumer.onModuleInit();
    expect(disabled.build).not.toHaveBeenCalled();
    await expect(disabled.consumer.handle(event)).resolves.toBe('SKIPPED');
    expect(disabled.sources.calls).toHaveLength(0);
    expect(state.marked.size).toBe(0);
    expect(state.client.rewardSourceEvaluation.createMany).not.toHaveBeenCalled();
    expect(state.enqueue).not.toHaveBeenCalled();
    await disabled.consumer.stop();

    const { consumer, build, start, stop, grant, sources, client, enqueue, marked } = fixture(
      JSON.stringify({ ...selection, modules: [...selection.modules, 'rewards'] }),
      state,
      LegacyRewardService,
    );
    sources.recorded(usage, { recordedBy: 'USR_OWNER', recordedAt: event.occurredAt });
    await consumer.onModuleInit();
    expect(start).toHaveBeenCalledTimes(1);
    const deliver = build.mock.calls[0]?.[0];
    if (!deliver) throw new Error('Missing reward handler');
    await expect(deliver(event)).resolves.toBeUndefined();
    expect(marked).toEqual(new Set([event.eventId]));
    expect(client.reward.create).toHaveBeenCalledTimes(1);
    await expect(deliver(event)).resolves.toBe('SKIPPED');
    await expect(deliver({ ...event, eventId: 'evt-2' })).resolves.toBe('SKIPPED');
    expect(sources.calls).toEqual([
      { owner: 'fleet', organizationId: usage.organizationId, id: usage.usageRecordId },
    ]);
    expect(client.rewardSourceEvaluation.createMany).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: usage.organizationId,
        userId: 'USR_OWNER',
        sourceReference: usage.usageRecordId,
        onlyRuleIds: ['rule-1'],
      }),
    );
    expect(client.reward.create).toHaveBeenCalledTimes(1);
    expect(client.rewardBalance.update).toHaveBeenCalledTimes(1);
    expect(client.rewardBalance.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId_userId: { organizationId: usage.organizationId, userId: 'USR_OWNER' },
        },
        data: expect.objectContaining({ totalPoints: 5 }),
      }),
    );
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      client,
      expect.objectContaining({
        eventName: 'REWARD_GRANTED',
        organizationId: usage.organizationId,
        payload: expect.objectContaining({ points: 5, creditAmountMinor: '0', monetised: false }),
      }),
    );
    expect(marked).toEqual(new Set(['evt-1', 'evt-2']));
    await consumer.stop();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('legacy engine control refuses another tenant or an unavailable owner without consuming the fact', async () => {
    const { consumer, grant, sources, client, marked } = fixture(
      profile('inventory', 'rewards'),
      storage(),
      LegacyRewardService,
    );
    sources.recorded({ ...usage, organizationId: 'ORG_B' });
    const refusal = { reason: DLQ_REASONS.SOURCE_UNCONFIRMED };
    await expect(consumer.handle({ ...event, tenantId: 'ORG_B' })).rejects.toMatchObject(refusal);
    expect(sources.calls).toHaveLength(0);
    expect(client.processedEvent.findUnique).not.toHaveBeenCalled();
    await expect(consumer.handle(event)).rejects.toMatchObject(refusal);
    expect(sources.calls[0]?.organizationId).toBe(usage.organizationId);
    sources.unavailable = true;
    await expect(consumer.handle(event)).rejects.toThrow();
    expect(grant).not.toHaveBeenCalled();
    expect(client.rewardSourceEvaluation.createMany).not.toHaveBeenCalled();
    expect(marked.size).toBe(0);
  });
});
