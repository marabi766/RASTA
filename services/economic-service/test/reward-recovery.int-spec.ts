import { rmSync } from 'node:fs';
import { ulid } from 'ulid';
import { runUnscoped, runWithContext, type EventConsumer } from '@rasta/nest-common';
import type { EventEnvelope } from '@rasta/contracts';
import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { RewardTriggerConsumer } from '../src/consumers/reward-trigger.consumer';
import { recordCutoverIfMissing } from '../src/reward/evaluation-cutover';
import { RewardFixtureJournal } from '../src/reward/fixture-journal';
import { recoverPendingFixtures, RewardFixtureRecovery } from '../src/reward/fixture-recovery';
import {
  createPendingFixtureDirectory,
  openPendingFixtureStore,
} from '../src/reward/fixture-store';
import { PurchasePostingFixtureStore } from '../src/reward/purchase-posting-simulation';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { CreateRewardRuleDto } from '../src/reward/dto';
import {
  asActor,
  cleanup,
  newPrisma,
  readBalances,
  tenants,
  unanswered,
  wire,
  testEnv,
  type Wiring,
} from './helpers';
import { FakeSourceFacts } from './source-facts.fake';
import {
  asOf,
  detail,
  fixtureEnv,
  missedAwards,
  organizationId,
  owner,
  points,
  rows,
  start,
  system,
  userId,
} from './reward-fixture-recovery.fixture';

describe('purchase checkpoint recovery', () => {
  let directory: string;
  const open = () => openPendingFixtureStore(directory);
  const options = {
    permitted: [{ organizationId, env: fixtureEnv }],
    maxPagesPerScope: 1,
    inScope: (_id: string, operation: () => Promise<void>) => operation(),
  };
  beforeEach(() => {
    directory = createPendingFixtureDirectory();
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function settledPurchases(): ReturnType<typeof missedAwards> {
    const fixture = missedAwards();
    // Reconciliation requires both an empty reversal list and a confirmed settlement.
    for (const { purchase } of rows) {
      fixture.query.mockResolvedValueOnce([]).mockResolvedValueOnce([
        {
          id: purchase.settlementId,
          organizationId,
          payerOrganizationId: organizationId,
          sourceType: 'ORDER',
          sourceReference: purchase.orderId,
          transactionType: 'MARKETPLACE_ORDER',
          businessLine: 'PARTS',
          status: 'SETTLED',
        },
      ]);
    }
    return fixture;
  }

  const interruptions = ['after checkpoint', 'before removal', 'after removal'] as const;

  async function interrupt(timing: (typeof interruptions)[number]): Promise<void> {
    const fixture = settledPurchases();
    const store = open();
    const interrupted = jest.fn((...args: Parameters<typeof store.savePostings>): boolean => {
      const changes = args[2];
      const stop = timing === 'after checkpoint' ? changes.replacePending : changes.clearPending;
      if (!stop) return store.savePostings(...args);
      if (timing !== 'before removal' && !store.savePostings(...args)) return false;
      throw new Error('Interrupted fixture write');
    });
    const journal = new RewardFixtureJournal({ ...store, savePostings: interrupted }, fixtureEnv);
    const batch = {
      ...fixture.batch,
      purchases: fixture.batch.purchases.slice(0, 1),
      issuances: [],
    };
    expect(journal.stage(batch, asOf)).toBe(true);
    expect(await fixture.recovery.runJournal(journal, organizationId, 1)).toBe('FAILED');
    expect(interrupted).toHaveBeenLastCalledWith(
      organizationId,
      expect.any(String),
      expect.objectContaining(
        timing === 'after checkpoint'
          ? { replacePending: expect.any(String) }
          : { clearPending: true },
      ),
    );
    expect(interrupted.mock.results.at(-1)?.type).toBe('throw');
    expect(fixture.resolveSettlement).toHaveBeenCalledTimes(1);
  }

  it.each(interruptions)('restarts %s without a second credit', (timing) =>
    runWithContext(system, async () => {
      await interrupt(timing);
      const pending = timing !== 'after removal';
      const evidence = open().readPurchases(organizationId);
      expect(evidence).toEqual(expect.any(String));
      expect(open().read(organizationId)).toEqual(pending ? expect.any(String) : null);

      const restarted = settledPurchases();
      const restore = jest.fn((_id: string, journal: RewardFixtureJournal) => {
        restarted.reopenPurchases(journal);
        return new RewardFixtureRecovery(restarted.purchases, restarted.issuances);
      });
      expect(await recoverPendingFixtures(open(), { ...options, restore })).toMatchObject({
        scopes: pending ? [{ organizationId, stopReason: 'EXHAUSTED' }] : [],
        unavailable: 0,
      });
      expect(open().read(organizationId)).toBeNull();
      expect(await recoverPendingFixtures(open(), { ...options, restore })).toEqual({
        scopes: [],
        unavailable: 0,
      });
      expect(restore).toHaveBeenCalledTimes(pending ? 1 : 0);
      expect(restarted.resolveSettlement).not.toHaveBeenCalled();
      expect(open().readPurchases(organizationId)).toBe(evidence);

      const reader = settledPurchases();
      const postings = reader.reopenPurchases(new RewardFixtureJournal(open(), fixtureEnv));
      const { purchase } = rows[0];
      const { ruleId, periodKey } = reader.detail;
      expect(reader.purchases.reversal(purchase)?.postedGrants(purchase)).toHaveLength(1);
      expect(postings.usedPoints({ organizationId, userId, ruleId, periodKey })).toBe(
        BigInt(points),
      );
      const totals = {
        originalPoints: String(points),
        compensationPoints: '0',
        netPoints: String(points),
      };
      const statement = () => reader.purchases.myStatement(purchase.orderId);
      expect(runWithContext(owner, statement)).toStrictEqual(totals);
      expect(reader.histories().orders).toStrictEqual([{ orderId: purchase.orderId, ...totals }]);
      for (const other of [
        { ...owner, userId: 'USR-OTHER' },
        { ...owner, organizationId: 'ORG-TEST-OTHER' },
      ]) {
        expect(runWithContext(other, statement)).toBeNull();
        expect(reader.histories(other).orders).toEqual([]);
      }
    }),
  );

  it('offsets only committed grants when a full refund interrupts a multi-rule posting', () =>
    runWithContext(system, async () => {
      const { purchase, reversalId } = rows[0];
      const { orderId } = purchase;
      const scope = { organizationId, userId, orderId };
      const details = [
        detail,
        { ...detail, ruleId: `RWR_${'2'.repeat(26)}`, points: 7 },
        { ...detail, ruleId: `RWR_${'3'.repeat(26)}`, points: 11 },
      ];
      // The middle rule was reserved but never posted. Grant identity, not
      // position in the evaluation, determines which lines can be offset.
      const grants = [
        { id: `RWD_${'4'.repeat(26)}`, ruleId: details[0].ruleId, points },
        { id: `RWD_${'5'.repeat(26)}`, ruleId: details[2].ruleId, points: 11 },
      ];
      const worker = () =>
        missedAwards(new Set(), [rows[0]], { details, grants: [...grants].reverse() });
      const initial = worker();
      const settled = initial.batch.purchases[0].payload;
      const checkpoint = { purchase, claim: settled.payload, details, grants, offsets: [] };
      const opening = PurchasePostingFixtureStore.restore(initial.db, purchase, checkpoint);
      if (!opening) throw new Error('Rejected interrupted purchase');
      const usage = (store: PurchasePostingFixtureStore) =>
        details.map(({ ruleId, periodKey }) =>
          store.usedPoints({ organizationId, userId, ruleId, periodKey }),
        );
      expect(usage(opening)).toEqual([5n, 7n, 11n]);
      initial.reopenPurchases(opening);
      expect(initial.purchases.statement(purchase)?.netPoints).toBe(16n);
      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      const recovery = new RewardFixtureRecovery(initial.purchases, initial.issuances);
      const tenant = { organizationId };
      expect(
        journal.stage({ organizationId, purchases: initial.batch.purchases, issuances: [] }, asOf),
      ).toBe(true);
      expect(await journal.resume(tenant, recovery)).toMatchObject({
        purchases: [{ addedPoints: 0 }],
        retry: false,
        acknowledged: true,
      });
      expect(journal.startScan(start, asOf, recovery)).toBe(true);

      // Lose the worker after delivery, before it can persist the offsets.
      // Restart must recover from the last durable, partially posted award.
      const refund = {
        ...settled,
        eventId: 'test-interrupted-refund',
        eventName: 'SETTLEMENT_REVERSAL_APPLIED',
        aggregateType: 'SettlementReversal',
        aggregateId: reversalId,
        payload: { reversalId, status: 'APPLIED' },
      };
      const offsets = [
        { grantId: grants[0].id, points: '-5' },
        { grantId: grants[1].id, points: '-11' },
      ];
      expect(await initial.purchases.deliver(refund)).toEqual({ compensatedGrants: 2 });
      expect(opening.checkpoint(purchase)).toStrictEqual({ ...checkpoint, offsets });
      expect(journal.restorePurchases(tenant, initial.db)?.checkpoint(purchase)).toStrictEqual(
        checkpoint,
      );
      expect(initial.db.$executeRaw).not.toHaveBeenCalled();

      const restarted = worker();
      const result = await recoverPendingFixtures(open(), {
        ...options,
        restore(_id, saved) {
          restarted.reopenPurchases(saved);
          return new RewardFixtureRecovery(restarted.purchases, restarted.issuances);
        },
      });
      expect(result).toMatchObject({
        scopes: [{ organizationId, stopReason: 'EXHAUSTED' }],
        unavailable: 0,
      });
      expect(open().read(organizationId)).toBeNull();
      expect(restarted.purchases.statement(purchase)).toStrictEqual({
        orderId,
        settlementId: purchase.settlementId,
        awardedPoints: 16n,
        compensationPoints: -16n,
        netPoints: 0n,
        lines: grants.map(({ id: grantId, ruleId, points: amount }) => ({
          grantId,
          ruleId,
          awardedPoints: BigInt(amount),
          compensationPoints: -BigInt(amount),
          netPoints: 0n,
        })),
      });
      expect(restarted.db.$executeRaw).not.toHaveBeenCalled();

      const replay = worker();
      const store = replay.reopenPurchases(new RewardFixtureJournal(open(), fixtureEnv));
      expect(store.checkpoint(purchase)).toStrictEqual({ ...checkpoint, offsets });
      // A stale clearance on a fresh worker must never complete the missing rule.
      expect(await replay.purchases.deliver(settled)).toEqual({ addedPoints: 0 });
      const duplicate = () => replay.purchases.deliver(refund);
      expect(await Promise.all([duplicate(), duplicate()])).toEqual([
        { compensatedGrants: 0 },
        { compensatedGrants: 0 },
      ]);
      expect(store.checkpoint(purchase)).toStrictEqual({ ...checkpoint, offsets });
      expect(details.map(({ ruleId }) => store.postedPoints(scope, ruleId))).toEqual([
        points,
        undefined,
        11,
      ]);
      expect(usage(store)).toEqual([5n, 7n, 11n]);
      const totals = { originalPoints: '16', compensationPoints: '-16', netPoints: '0' };
      const statement = () => replay.purchases.myStatement(orderId);
      expect(runWithContext(owner, statement)).toStrictEqual(totals);
      expect(replay.histories().orders).toStrictEqual([{ orderId, ...totals }]);
      expect(runWithContext({ ...owner, userId: 'USR-OTHER' }, statement)).toBeNull();
      expect(runWithContext({ ...owner, organizationId: 'ORG-OTHER' }, statement)).toBeNull();
      expect(replay.db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('leaves a replacement delivery untouched when another worker finishes during restore', () =>
    runWithContext(system, async () => {
      await interrupt('before removal');
      const evidence = open().readPurchases(organizationId);
      const restarted = settledPurchases();
      let replacement: string | null = null;
      const result = await recoverPendingFixtures(open(), {
        ...options,
        restore(_id, journal) {
          restarted.reopenPurchases(journal);
          const other = open();
          const head = other.read(organizationId);
          const record = other.readPurchases(organizationId);
          const batch = {
            ...restarted.batch,
            purchases: restarted.batch.purchases.slice(1),
            issuances: [],
          };
          if (
            head &&
            record &&
            other.savePostings(organizationId, head, {
              purchases: { expected: record, record },
              clearPending: true,
            }) &&
            new RewardFixtureJournal(other, fixtureEnv).stage(batch, asOf)
          )
            replacement = other.read(organizationId);
          return new RewardFixtureRecovery(restarted.purchases, restarted.issuances);
        },
      });
      expect(replacement).toEqual(expect.any(String));
      expect(result).toMatchObject({ scopes: [{ stopReason: 'FAILED' }], unavailable: 0 });
      expect(restarted.resolveSettlement).not.toHaveBeenCalled();
      expect(open().read(organizationId)).toBe(replacement);
      expect(open().readPurchases(organizationId)).toBe(evidence);
    }));
});

describe('reward recovery R1–R2 (PostgreSQL)', () => {
  const org = tenants();
  let prisma: PrismaService;
  let wiring: Wiring;
  let consumer: RewardTriggerConsumer;
  const sources = new FakeSourceFacts();
  let env: ReturnType<typeof testEnv>;
  const user = `USR_${ulid()}`;
  const admin = <T>(fn: () => Promise<T>) =>
    asActor({ organizationId: org.a, roles: ['SYSTEM_ADMIN'] }, fn);

  function subscriber(services: Wiring): RewardTriggerConsumer {
    return new RewardTriggerConsumer(
      () =>
        ({ start: async () => undefined, stop: async () => undefined }) as unknown as EventConsumer,
      prisma,
      services.rewards,
      sources,
    );
  }

  beforeAll(async () => {
    env = testEnv();
    env.ECONOMIC_REWARD_CASHBACK_ENABLED = true;
    prisma = newPrisma();
    wiring = wire(prisma, env);
    consumer = subscriber(wiring);
    await runUnscoped('record the operator cutover for these verified fixtures', () =>
      recordCutoverIfMissing(prisma.client, new Date('2021-01-01T00:00:00Z')),
    );
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanup(prisma, [org.a, org.b, org.c]);
  });
  afterAll(async () => {
    await prisma.stop();
  });

  function rule(extra: Partial<CreateRewardRuleDto> = {}) {
    return admin(() =>
      wiring.rewards.createRule(
        {
          organizationId: org.a,
          triggerEvent: 'USAGE_RECORDED',
          rewardType: 'POINTS',
          status: 'ACTIVE',
          points: 10,
          validFrom: '2010-01-01T00:00:00Z',
          ...extra,
        },
        unanswered(),
      ),
    );
  }
  function event(recordedAt: string, subject = user): EventEnvelope {
    const payload = {
      usageRecordId: `USG_${ulid()}`,
      assetId: `AST_${ulid()}`,
      organizationId: org.a,
      hours: '8',
    };
    sources.recorded(payload, { recordedAt, recordedBy: subject });
    return {
      eventId: ulid(),
      eventName: 'USAGE_RECORDED',
      eventVersion: 1,
      occurredAt: new Date().toISOString(),
      producer: 'fleet-service',
      producerVersion: '0.1.0',
      aggregateType: 'UsageRecord',
      aggregateId: payload.usageRecordId,
      tenantId: org.a,
      correlationId: ulid(),
      payload,
    } as EventEnvelope;
  }
  const rows = () =>
    runUnscoped('read only the grants belonging to this test tenant', () =>
      prisma.client.reward.findMany({ where: { organizationId: org.a } }),
    );

  it('resumes a rolled-back second rule after restart with one credit and cap charge per grant', async () => {
    const monthly = { periodType: 'MONTH', creditPerPointMinor: '10' } as const;
    const five = await rule({ ...monthly, points: 5, periodCap: 6 });
    const seven = await rule({ ...monthly, points: 7, periodCap: 9 });
    const first = five.id < seven.id ? five : seven;
    const source = event('2090-03-01T10:00:00Z');
    const history = (services: Wiring, organizationId = org.a, userId = user) =>
      asActor({ organizationId, userId }, () => services.rewards.myRewards(10));
    const assertEffects = async (count: number, credit: bigint): Promise<void> => {
      expect(await admin(() => wiring.wallets.getOrOpen('IRR'))).toMatchObject({
        availableBalanceMinor: credit,
        ledgerBalanceMinor: credit,
      });
      await runUnscoped('count only the effects of this tenant’s reward grants', async () => {
        expect(await prisma.client.journal.count({ where: { organizationId: org.a } })).toBe(count);
        expect(
          await prisma.client.outboxMessage.count({
            where: { organizationId: org.a, eventName: 'REWARD_GRANTED' },
          }),
        ).toBe(count);
      });
    };

    // Fail after the second transaction has staged the journal, balance,
    // history and event. Only the first transaction may survive.
    const enqueue = wiring.ledger.enqueue.bind(wiring.ledger);
    let attempts = 0;
    const interrupt = jest.spyOn(wiring.ledger, 'enqueue').mockImplementation(async (...args) => {
      await enqueue(...args);
      if (args[1].eventName === 'REWARD_GRANTED' && ++attempts === 2) {
        throw new Error('synthetic interruption before commit');
      }
    });
    await expect(consumer.handle(source)).rejects.toMatchObject({
      permanent: false,
      outcomes: [{ kind: 'GRANTED', ruleId: first.id }],
      failures: [{ ruleId: first === five ? seven.id : five.id }],
    });
    interrupt.mockRestore();
    const partial = await history(wiring);
    expect(partial).toMatchObject({
      balance: { totalPoints: first.points, lifetimeCreditMinor: BigInt(first.points) * 10n },
      rewards: [{ ruleId: first.id, points: first.points, sourceReference: source.aggregateId }],
    });
    await assertEffects(1, BigInt(first.points) * 10n);

    const restarted = wire(prisma, env);
    const retry = subscriber(restarted);
    await expect(retry.handle(source)).resolves.toBeUndefined();
    const complete = await history(restarted);
    expect(complete.balance).toMatchObject({ totalPoints: 12, lifetimeCreditMinor: 120n });
    expect(complete.rewards).toHaveLength(2);
    expect(complete.rewards).toContainEqual(partial.rewards[0]);
    for (const selected of [five, seven]) {
      expect(complete.rewards).toContainEqual(
        expect.objectContaining({
          ruleId: selected.id,
          points: selected.points,
          creditAmountMinor: BigInt(selected.points) * 10n,
          sourceReference: source.aggregateId,
          periodKey: '2090-03',
        }),
      );
    }
    await expect(retry.handle(source)).resolves.toBe('SKIPPED');
    await expect(retry.handle({ ...source, eventId: ulid() })).resolves.toBe('SKIPPED');
    expect(await history(restarted)).toEqual(complete);
    await assertEffects(2, 120n);
    for (const other of [
      await history(restarted, org.b),
      await history(restarted, org.a, `USR_${ulid()}`),
    ]) {
      expect(other).toMatchObject({ balance: null, rewards: [] });
    }

    const next = event('2090-03-02T10:00:00Z');
    await retry.handle(next);
    await retry.handle(event('2090-03-03T10:00:00Z'));
    const capped = await history(restarted);
    expect(capped.balance).toMatchObject({ totalPoints: 15, lifetimeCreditMinor: 150n });
    expect(capped.rewards).toHaveLength(4);
    expect(capped.rewards).toEqual(
      expect.arrayContaining([
        ...complete.rewards,
        expect.objectContaining({ ruleId: five.id, points: 1, sourceReference: next.aggregateId }),
        expect.objectContaining({ ruleId: seven.id, points: 2, sourceReference: next.aggregateId }),
      ]),
    );
    await assertEffects(4, 150n);
  });

  it.each(['points', 'lifetime', 'wallet', 'period-cap', 'cashback-flag'] as const)(
    'R1: committed grant at %s boundary resumes without another financial effect',
    async (boundary) => {
      await rule({
        points: 1,
        creditPerPointMinor: '1',
        ...(boundary === 'period-cap' ? { periodCap: 1, periodType: 'DAY' } : {}),
        ...(boundary === 'cashback-flag' ? { rewardType: 'CASHBACK' } : {}),
      });
      await admin(() =>
        prisma.transaction(async (tx) => {
          await tx.rewardBalance.create({
            data: {
              organizationId: org.a,
              userId: user,
              totalPoints: boundary === 'points' ? 2147483646 : 0,
              lifetimeCreditMinor: boundary === 'lifetime' ? MAX_AMOUNT_MINOR - 1n : 0n,
            },
          });
          if (boundary === 'wallet') {
            const wallet = await wiring.wallets.resolveCounterpartyWallet(tx, org.a, 'IRR');
            await wiring.wallets.credit(tx, {
              wallet,
              amountMinor: MAX_AMOUNT_MINOR - 1n,
              counterpartPurpose: 'REWARD_EXPENSE',
              journalType: 'REWARD_GRANT',
              description: 'recovery capacity fixture',
              postedBy: 'itest',
            });
          }
        }),
      );
      const e = event(new Date().toISOString());
      // Crash AFTER grantFor committed, BEFORE processed_event is committed.
      const real = wiring.rewards.grantFor.bind(wiring.rewards);
      const crash = jest.spyOn(wiring.rewards, 'grantFor').mockImplementationOnce(async (input) => {
        await real(input);
        throw new Error('post-grant process loss');
      });
      await expect(consumer.handle(e)).rejects.toThrow('post-grant process loss');
      crash.mockRestore();
      const marker = () =>
        runUnscoped('inspect this recovery envelope marker', () =>
          prisma.client.processedEvent.findUnique({
            where: {
              eventId_consumerName: {
                eventId: e.eventId,
                consumerName: RewardTriggerConsumer.CONSUMER_NAME,
              },
            },
          }),
        );
      expect(await marker()).toBeNull();
      const before = await rows();
      expect(before).toHaveLength(1);
      const wallet = await admin(() => wiring.wallets.getOrOpen('IRR'));
      const balances = await readBalances(prisma, wallet.id);
      const journalCount = () =>
        runUnscoped('count this tenant financial effects', () =>
          prisma.client.journal.count({ where: { organizationId: org.a } }),
        );
      const journals = await journalCount();
      if (boundary === 'cashback-flag') env.ECONOMIC_REWARD_CASHBACK_ENABLED = false;
      const resume = jest.spyOn(wiring.rewards, 'grantFor');
      try {
        await expect(consumer.handle(e)).resolves.toBeUndefined();
        expect(await resume.mock.results[0]?.value).toEqual([
          expect.objectContaining({ kind: 'SKIPPED', reason: 'duplicate' }),
        ]);
        expect(await marker()).not.toBeNull();
        expect(await rows()).toEqual(before);
        expect(await readBalances(prisma, wallet.id)).toEqual(balances);
        expect(await journalCount()).toBe(journals);
      } finally {
        resume.mockRestore();
        env.ECONOMIC_REWARD_CASHBACK_ENABLED = true;
      }
    },
  );

  const schedules = (['deactivate', 'activate', 'create', 'close'] as const).flatMap((change) =>
    [false, true].flatMap((global) =>
      ['USAGE_RECORDED', 'MAINTENANCE_COMPLETED'].map(
        (trigger) => [change, global, trigger] as const,
      ),
    ),
  );
  it.each(schedules)(
    'R2: held %s writer (global %s, %s) fences selection and durable claim',
    async (change, global, trigger) => {
      const extra = {
        organizationId: global ? undefined : org.a,
        triggerEvent: trigger as CreateRewardRuleDto['triggerEvent'],
      };
      const r =
        change === 'create'
          ? null
          : await rule({ ...extra, status: change === 'activate' ? 'INACTIVE' : 'ACTIVE' });
      let entered!: () => void;
      let release!: () => void;
      const enteredWriter = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const heldWriter = new Promise<void>((resolve) => {
        release = resolve;
      });
      const enqueue = wiring.ledger.enqueue.bind(wiring.ledger);
      const hold = jest.spyOn(wiring.ledger, 'enqueue').mockImplementation(async (...args) => {
        await enqueue(...args);
        if (args[1].eventName === 'REWARD_RULE_CHANGED') {
          entered();
          await heldWriter;
        }
      });
      const writer =
        change === 'create'
          ? rule(extra)
          : admin(() =>
              wiring.rewards.updateRule(
                r!.id,
                change === 'close'
                  ? { validTo: '2089-01-01T00:00:00Z' }
                  : { status: change === 'activate' ? 'ACTIVE' : 'INACTIVE' },
                unanswered(),
              ),
            );
      await enteredWriter;
      const e = event('2090-01-01T00:00:00Z');
      if (trigger === 'MAINTENANCE_COMPLETED') {
        const payload = {
          requestId: `MNT_${ulid()}`,
          assetId: `AST_${ulid()}`,
          organizationId: org.a,
        };
        sources.completed(payload, { completedAt: '2090-01-01T00:00:00Z', completedBy: user });
        Object.assign(e, {
          eventName: trigger,
          producer: 'maintenance-service',
          aggregateType: 'MaintenanceRequest',
          aggregateId: payload.requestId,
          payload,
        });
      }
      let settled = false;
      const reader = consumer.handle(e).finally(() => {
        settled = true;
      });
      try {
        // Observe a real PostgreSQL advisory-lock wait, not a timing sleep.
        let blocked = false;
        const deadline = Date.now() + 5000;
        while (!settled && !blocked && Date.now() < deadline) {
          const [lock] = await prisma.client.$queryRaw<{ blocked: boolean }[]>`
            SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
              AND objid = 5451209 AND NOT granted) AS blocked`;
          blocked = lock?.blocked ?? false;
        }
        expect(blocked).toBe(true);
        expect(
          await runUnscoped('no premature evaluation for this tenant', () =>
            prisma.client.rewardSourceEvaluation.count({
              where: { organizationId: org.a, eventId: e.eventId },
            }),
          ),
        ).toBe(0);
      } finally {
        release();
        await writer;
        hold.mockRestore();
        await reader;
      }
      const evaluation = await runUnscoped('read this tenant durable selection', () =>
        prisma.client.rewardSourceEvaluation.findFirstOrThrow({
          where: { organizationId: org.a, eventId: e.eventId },
        }),
      );
      const pays = change === 'activate' || change === 'create';
      expect(evaluation.outcome).toBe(pays ? 'EVALUATED' : 'NO_RULE');
      expect(evaluation.ruleIds).toHaveLength(pays ? 1 : 0);
      expect(await rows()).toHaveLength(pays ? 1 : 0);
      await expect(consumer.handle(e)).resolves.toBe('SKIPPED');
    },
  );
  it('R2: a writer cannot pass selection until its durable claim commits; saved rules still pay', async () => {
    const r = await rule();
    const e = event('2090-01-01T00:00:00Z');
    let selected!: () => void;
    let release!: () => void;
    const selection = new Promise<void>((resolve) => {
      selected = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = wiring.rewards.applicableRuleIds.bind(wiring.rewards);
    const held = jest
      .spyOn(wiring.rewards, 'applicableRuleIds')
      .mockImplementation(async (...args) => {
        const ids = await real(...args);
        selected();
        await gate;
        return ids;
      });
    const reader = consumer.handle(e);
    await selection;
    let settled = false;
    const writer = admin(() =>
      wiring.rewards.updateRule(r.id, { status: 'INACTIVE' }, unanswered()),
    ).finally(() => {
      settled = true;
    });
    try {
      let blocked = false;
      const deadline = Date.now() + 5000;
      while (!settled && !blocked && Date.now() < deadline) {
        const [lock] = await prisma.client.$queryRaw<{ blocked: boolean }[]>`
          SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype = 'advisory'
            AND objid = 5451209 AND NOT granted) AS blocked`;
        blocked = lock?.blocked ?? false;
      }
      expect(blocked).toBe(true);
    } finally {
      release();
      await Promise.all([reader, writer]);
      held.mockRestore();
    }
    const evaluation = await runUnscoped('read only this claimed fact', () =>
      prisma.client.rewardSourceEvaluation.findFirstOrThrow({
        where: { organizationId: org.a, eventId: e.eventId },
      }),
    );
    expect(evaluation.ruleIds).toEqual([r.id]);
    expect(await rows()).toHaveLength(1);
    await expect(consumer.handle(e)).resolves.toBe('SKIPPED');
  });
});
