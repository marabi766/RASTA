import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { Test, type TestingModule } from '@nestjs/testing';
import { ulid } from 'ulid';
import { runUnscoped, runWithContext, type EventConsumer } from '@rasta/nest-common';
import type { EventEnvelope } from '@rasta/contracts';
import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { RewardTriggerConsumer } from '../src/consumers/reward-trigger.consumer';
import { LedgerService } from '../src/ledger/ledger.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { recordCutoverIfMissing } from '../src/reward/evaluation-cutover';
import { RewardFixtureJournal } from '../src/reward/fixture-journal';
import { recoverPendingFixtures, RewardFixtureRecovery } from '../src/reward/fixture-recovery';
import {
  createPendingFixtureDirectory,
  openPendingFixtureStore,
} from '../src/reward/fixture-store';
import { LocalIssuanceDispatcher } from '../src/reward/issuance-dispatcher';
import { recoverPostedIssuanceRevocation } from '../src/reward/issuance-fixture-recovery';
import {
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
} from '../src/reward/issuance-posting-simulation';
import { PurchasePostingFixtureStore } from '../src/reward/purchase-posting-simulation';
import { RewardService } from '../src/reward/reward.service';
import { ENV } from '../src/tokens';
import { WalletService } from '../src/wallet/wallet.service';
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
  backlog,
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

// Use the original posted lines as an independent expectation. The fixtures
// already list grants in ID order. A reserved-only rule cannot enter the receipt.
function expectedCompensationRef(
  purchase: (typeof rows)[number]['purchase'],
  grants: readonly { id: string; ruleId: string; points: number }[],
): string {
  const lines = grants.map(({ id, ruleId, points: amount }) => [
    id,
    ruleId,
    String(amount),
    String(-amount),
  ]);
  return createHash('sha256')
    .update(
      JSON.stringify([
        'purchase-compensation-v1',
        purchase.organizationId,
        purchase.userId,
        purchase.orderId,
        purchase.settlementId,
        lines,
      ]),
    )
    .digest('hex');
}

function settledPurchases(
  fixture = missedAwards(),
  sources = rows,
): ReturnType<typeof missedAwards> {
  // Reconciliation requires both an empty reversal list and a confirmed settlement.
  for (const { purchase } of sources) {
    fixture.query.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: purchase.settlementId,
        organizationId,
        payerOrganizationId: organizationId,
        sourceType: 'ORDER',
        grossAmountMinor: 100n,
        netAmountMinor: 100n,
        commissionAmountMinor: 0n,
        legCount: 2n,
        payerLegs: 1n,
        payeeLegs: 1n,
        commissionLegs: 0n,
        sourceReference: purchase.orderId,
        transactionType: 'MARKETPLACE_ORDER',
        businessLine: 'PARTS',
        status: 'SETTLED',
      },
    ]);
  }
  return fixture;
}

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

  it('blocks a scan during the initial save and invalidates a refused cursor', () =>
    runWithContext(system, async () => {
      const { batch, recovery, query } = missedAwards();
      let proposed: unknown;
      let early: ReturnType<RewardFixtureRecovery['reconcileTenant']> | undefined;
      const result = await recovery.runRetained(batch, asOf, 1, fixtureEnv, (next) => {
        proposed = next;
        early = recovery.reconcileTenant(next, asOf);
        return false;
      });
      expect(result).toBeNull();
      expect(proposed).toMatchObject({ purchases: { limit: 1 } });
      expect(await early).toBeNull();
      expect(recovery.checkpoint(proposed)).toBeNull();
      expect(await recovery.runTenant(proposed, asOf, 1)).toBeNull();
      expect(query).not.toHaveBeenCalled();
    }));

  it('resumes after a durable second offset loses its cursor and rejects a conflicting replay', () =>
    runWithContext(system, async () => {
      const worker = () => missedAwards(new Set(), backlog);
      const initial = worker();
      const [first, second, last] = backlog.map(({ purchase }) => purchase);
      const scope = { organizationId };
      const store = open();
      const journal = new RewardFixtureJournal(store, fixtureEnv);
      expect(journal.stage({ ...initial.batch, issuances: [] }, asOf)).toBe(true);
      const saved = await journal.run(scope, initial.recovery, 1);
      expect(saved?.scan).toMatchObject({
        stopReason: 'BUDGET_EXHAUSTED',
        pages: [{ purchases: [{ orderId: first.orderId, compensatedGrants: 1 }] }],
        next: { purchases: { cursor: first.orderId, limit: 1 }, issuances: null },
      });
      const pending = store.read(organizationId);
      expect(pending).toEqual(expect.any(String));

      // Lose the worker after writing the second offset, with the cursor still on page one.
      const checkpoint = jest.spyOn(initial.recovery, 'checkpoint');
      const interrupted = new RewardFixtureJournal(
        {
          ...store,
          savePostings(id, expected, { purchases, issuances, replacePending }) {
            if (!replacePending || !store.savePostings(id, expected, { purchases, issuances }))
              return false;
            throw new Error('Interrupted before saving progress');
          },
        },
        fixtureEnv,
      );
      expect(await initial.recovery.runJournal(interrupted, organizationId, 2)).toBe('FAILED');
      expect(open().read(organizationId)).toBe(pending);
      const proposed = checkpoint.mock.calls[0][0];
      checkpoint.mockRestore();
      expect(proposed).toMatchObject({ purchases: { cursor: second.orderId, limit: 1 } });
      expect(initial.recovery.checkpoint(saved?.scan?.next)).not.toBeNull();
      expect(initial.recovery.checkpoint(proposed)).toBeNull();
      expect(await initial.recovery.runTenant(proposed, asOf, 1)).toBeNull();

      const reopen = () => {
        const fixture = worker();
        const journal = new RewardFixtureJournal(open(), fixtureEnv);
        const postings = fixture.reopenPurchases(journal);
        const recovery = new RewardFixtureRecovery(fixture.purchases, fixture.issuances);
        return {
          fixture,
          postings,
          records: () => backlog.map(({ purchase }) => postings.checkpoint(purchase)),
          resume: () => journal.run(scope, recovery, 2),
        };
      };
      const restarted = reopen();
      const { fixture: fresh } = restarted;
      const before = restarted.records();
      expect(before.map((record) => record?.offsets.length)).toEqual([1, 1, 0]);
      expect(before.map((record) => Boolean(record?.compensationRef))).toEqual([true, true, false]);
      const settled = fresh.batch.purchases[1].payload;
      expect(
        await fresh.purchases.deliver({
          ...settled,
          payload: { ...settled.payload, commissionAmountMinor: '2', netAmountMinor: '98' },
        }),
      ).toBeNull();
      expect(fresh.resolveSettlement).toHaveBeenCalledWith(organizationId, second.settlementId);
      expect(restarted.records()).toStrictEqual(before);

      // Even a durable offset must be rechecked. A reversal for another order
      // cannot acknowledge this page or let the last purchase run ahead.
      const { reversalId } = backlog[1];
      fresh.query.mockResolvedValueOnce([{ reversalId, grossMinor: 100n }]).mockResolvedValueOnce([
        {
          reversalId,
          orderId: last.orderId,
          settlementId: second.settlementId,
          status: 'APPLIED',
        },
      ]);
      expect((await restarted.resume())?.scan).toMatchObject({
        stopReason: 'RETRY',
        pages: [{ purchases: [{ orderId: second.orderId, status: 'UNRESOLVED' }] }],
        next: { purchases: { cursor: first.orderId, limit: 1 } },
      });
      expect(fresh.db.$executeRaw).not.toHaveBeenCalled();

      const retry = reopen();
      expect(retry.records()).toStrictEqual(before);
      const completed = await retry.resume();
      expect(completed?.delivery).toBeNull();
      expect(completed?.scan).toStrictEqual({
        stopReason: 'EXHAUSTED',
        next: null,
        pages: [
          {
            purchases: [
              { orderId: second.orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 },
            ],
            issuances: null,
          },
          {
            purchases: [{ orderId: last.orderId, status: 'COMPENSATED', compensatedGrants: 1 }],
            issuances: null,
          },
        ],
      });
      expect(open().read(organizationId)).toBeNull();
      expect(retry.fixture.db.$executeRaw).not.toHaveBeenCalled();

      const { fixture: reader, postings: final } = reopen();
      const totals = {
        originalPoints: String(points),
        compensationPoints: String(-points),
        netPoints: '0',
      };
      for (const [index, { purchase }] of backlog.entries()) {
        const prior = before[index];
        if (!prior) throw new Error('Missing original purchase checkpoint');
        const compensationRef = expectedCompensationRef(purchase, prior.grants);
        if (prior.offsets.length) expect(prior.compensationRef).toBe(compensationRef);
        expect(final.checkpoint(purchase)).toStrictEqual({
          ...prior,
          offsets: [{ grantId: prior.grants[0].id, points: String(-points) }],
          compensationRef,
        });
        const statement = () => reader.purchases.myStatement(purchase.orderId);
        expect(runWithContext(owner, statement)).toStrictEqual(totals);
        expect(runWithContext({ ...owner, userId: 'USR-OTHER' }, statement)).toBeNull();
        expect(runWithContext({ ...owner, organizationId: 'ORG-OTHER' }, statement)).toBeNull();
      }
      expect(reader.histories().orders).toStrictEqual(
        backlog.map(({ purchase: { orderId } }) => ({ orderId, ...totals })),
      );
      const { ruleId, periodKey } = reader.detail;
      expect(final.usedPoints({ organizationId, userId, ruleId, periodKey })).toBe(
        BigInt(points * backlog.length),
      );
    }));

  it.each(['early', 'late'])('offsets only committed grants for %s full refunds', (timing) =>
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
      const compensated = {
        ...checkpoint,
        offsets,
        compensationRef: expectedCompensationRef(purchase, grants),
      };
      if (timing === 'early') {
        // Lose the worker after delivery, before it can persist the offsets.
        expect(await initial.purchases.deliver(refund)).toEqual({ compensatedGrants: 2 });
        expect(opening.checkpoint(purchase)).toStrictEqual(compensated);
      }
      expect(journal.restorePurchases(tenant, initial.db)?.checkpoint(purchase)).toStrictEqual(
        checkpoint,
      );
      expect(initial.db.$executeRaw).not.toHaveBeenCalled();

      const restarted = worker();
      // The pinned page still sees a settled purchase. Only a fresh pass
      // from page one can see the newly applied refund.
      if (timing === 'late') settledPurchases(restarted, [rows[0]]);
      const fresh = { asOf: new Date('2026-04-03T00:00:00Z'), purchaseLimit: 2, issuanceLimit: 2 };
      const scans = jest.spyOn(restarted.issuances, 'reconcileTenant');
      const result = await recoverPendingFixtures(open(), {
        ...options,
        ...(timing === 'late' && { maxPagesPerScope: 2, scan: fresh }),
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
      expect(scans.mock.calls).toEqual([
        [{ organizationId, limit: start.issuanceLimit }, asOf],
        ...(timing === 'late'
          ? [[{ organizationId, limit: fresh.issuanceLimit }, fresh.asOf]]
          : []),
      ]);
      expect(restarted.resolveSettlement).not.toHaveBeenCalled();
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
      expect(store.checkpoint(purchase)).toStrictEqual(compensated);
      // A stale clearance on a fresh worker must never complete the missing rule.
      expect(await replay.purchases.deliver(settled)).toEqual({ addedPoints: 0 });
      const duplicate = () => replay.purchases.deliver(refund);
      expect(await Promise.all([duplicate(), duplicate()])).toEqual([
        { compensatedGrants: 0 },
        { compensatedGrants: 0 },
      ]);
      expect(store.checkpoint(purchase)).toStrictEqual(compensated);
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
    }),
  );

  it.each([
    { reason: 'unresolved', mismatch: null },
    { reason: 'wrong buyer', mismatch: { userId: 'USR-OTHER' } },
    { reason: 'wrong tenant', mismatch: { organizationId: 'ORG-OTHER' } },
  ])('keeps the settlement claim pending ahead of fresh compensation ($reason)', ({ mismatch }) =>
    runWithContext(system, async () => {
      await interrupt('after removal');
      const fixture = missedAwards();
      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      fixture.reopenPurchases(journal);
      const evidence = open().readPurchases(organizationId);
      const batch = {
        ...fixture.batch,
        purchases: fixture.batch.purchases.slice(1),
        issuances: [],
      };
      expect(journal.stage(batch, asOf)).toBe(true);
      const { journalId, settledAt } = batch.purchases[0].payload.payload;
      fixture.resolveSettlement.mockResolvedValueOnce(
        mismatch && { ...rows[1].purchase, journalId, settledAt, ...mismatch },
      );
      const result = await recoverPendingFixtures(open(), {
        ...options,
        maxPagesPerScope: 3,
        scan: { asOf },
        restore: () => new RewardFixtureRecovery(fixture.purchases, fixture.issuances),
      });
      expect(result).toMatchObject({
        scopes: [{ stopReason: 'RETRY', streams: { purchases: 'RETRY', issuances: 'PENDING' } }],
        unavailable: 0,
      });
      expect(fixture.resolveSettlement).toHaveBeenCalledTimes(1);
      expect(fixture.query).not.toHaveBeenCalled();
      expect(open().read(organizationId)).toEqual(expect.any(String));
      expect(open().readPurchases(organizationId)).toBe(evidence);
      expect(fixture.purchases.statement(rows[1].purchase)).toBeNull();
    }),
  );

  it.each(['grant', 'evaluation'])(
    'pins a late refund for retry when the %s belongs to a different buyer',
    (source) =>
      runWithContext(system, async () => {
        await interrupt('after checkpoint');
        const { purchase, reversalId } = rows[0];
        const { orderId, settlementId } = purchase;
        const fixture = settledPurchases(missedAwards(), [rows[0]]);
        const before = open().readPurchases(organizationId);
        const store = fixture.reopenPurchases(new RewardFixtureJournal(open(), fixtureEnv));
        const grants = store.checkpoint(purchase)?.grants;
        expect(grants).toHaveLength(1);
        fixture.query
          .mockResolvedValueOnce([{ reversalId, grossMinor: 100n }])
          .mockResolvedValueOnce([{ reversalId, orderId, settlementId, status: 'APPLIED' }])
          .mockResolvedValueOnce([
            {
              status: 'REVERSED',
              cases: ['APPLIED'],
              fullyReversed: true,
              grants: grants?.map((grant) => ({
                ...grant,
                userId: source === 'grant' ? 'USR-OTHER' : userId,
              })),
              evaluation: {
                userId: source === 'evaluation' ? 'USR-OTHER' : userId,
                rules: [{ ruleId: detail.ruleId, reservedPoints: points }],
              },
            },
          ]);
        const recovery = new RewardFixtureRecovery(fixture.purchases, fixture.issuances);
        const restore = () => recovery;
        const result = await recoverPendingFixtures(open(), {
          ...options,
          maxPagesPerScope: 3,
          scan: { asOf },
          restore,
        });
        expect(result).toMatchObject({
          scopes: [
            { stopReason: 'RETRY', streams: { purchases: 'RETRY', issuances: 'EXHAUSTED' } },
          ],
          unavailable: 0,
        });
        expect(open().read(organizationId)).toEqual(expect.any(String));
        expect(open().readPurchases(organizationId)).toBe(before);
        expect(store.checkpoint(purchase)?.offsets).toEqual([]);
        // Only a matching source on a subsequent retry can release the pinned page.
        expect(await recoverPendingFixtures(open(), { ...options, restore })).toMatchObject({
          scopes: [{ stopReason: 'EXHAUSTED' }],
        });
        expect(store.checkpoint(purchase)?.offsets).toHaveLength(1);
        expect(fixture.resolveSettlement).not.toHaveBeenCalled();
      }),
  );

  it('retains the refusal when a drained delivery leaves no grant to scan', () =>
    runWithContext(system, async () => {
      const fixture = missedAwards();
      fixture.readIssuance.mockResolvedValueOnce(null);
      const batch = {
        organizationId,
        purchases: [],
        issuances: fixture.batch.issuances.slice(0, 1),
      };
      expect(new RewardFixtureJournal(open(), fixtureEnv).stage(batch, asOf)).toBe(true);
      const result = await recoverPendingFixtures(open(), {
        ...options,
        maxPagesPerScope: 2,
        scan: { asOf },
        restore: () => fixture.recovery,
      });
      expect(result).toMatchObject({
        scopes: [
          { stopReason: 'EXHAUSTED', streams: { purchases: 'EXHAUSTED', issuances: 'REJECTED' } },
        ],
        unavailable: 0,
      });
      expect(open().read(organizationId)).toBeNull();
    }));

  it('shares the page budget across queued deliveries and the fresh pass', () =>
    runWithContext(system, async () => {
      // One page for the first order, then two for both orders in the second batch.
      const fixture = settledPurchases(missedAwards(), [rows[0], ...rows]);
      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      const { purchases, issuances } = fixture.batch;
      fixture.readIssuance.mockResolvedValueOnce(null);
      for (const [index, purchase] of purchases.entries()) {
        const batch = {
          ...start,
          purchases: [purchase],
          issuances: index === 0 ? issuances.slice(0, 1) : [],
        };
        expect(journal.stage(batch, asOf)).toBe(true);
      }
      const restore = jest.fn(() => fixture.recovery);
      const result = await recoverPendingFixtures(open(), {
        ...options,
        maxPagesPerScope: 4,
        scan: { asOf, purchaseLimit: 1 },
        restore,
      });
      expect(result).toMatchObject({
        scopes: [
          {
            stopReason: 'BUDGET_EXHAUSTED',
            streams: { purchases: 'BUDGET_EXHAUSTED', issuances: 'REJECTED' },
          },
        ],
        unavailable: 0,
      });
      expect(restore).toHaveBeenCalledTimes(1);
      expect(open().read(organizationId)).toEqual(expect.any(String));
      const net = () =>
        rows.map(({ purchase }) => fixture.purchases.statement(purchase)?.netPoints);
      expect(net()).toEqual([0n, BigInt(points)]);
      expect(await recoverPendingFixtures(open(), { ...options, restore })).toMatchObject({
        scopes: [{ stopReason: 'EXHAUSTED' }],
        unavailable: 0,
      });
      expect(net()).toEqual([0n, 0n]);
      expect(open().read(organizationId)).toBeNull();
      expect(fixture.resolveSettlement).toHaveBeenCalledTimes(purchases.length);
    }));

  it('leaves a delivery that wins the empty slot before the fresh scan untouched', () =>
    runWithContext(system, async () => {
      await interrupt('after checkpoint');
      const fixture = settledPurchases(missedAwards(), [rows[0]]);
      const before = open().readPurchases(organizationId);
      let replacement: string | null = null;
      const result = await recoverPendingFixtures(open(), {
        ...options,
        maxPagesPerScope: 2,
        scan: { asOf },
        restore(_id, journal) {
          fixture.reopenPurchases(journal);
          const claim = journal.startScan.bind(journal);
          jest.spyOn(journal, 'startScan').mockImplementationOnce((...args) => {
            const other = open();
            const batch = {
              ...fixture.batch,
              purchases: fixture.batch.purchases.slice(1),
              issuances: [],
            };
            if (new RewardFixtureJournal(other, fixtureEnv).stage(batch, asOf))
              replacement = other.read(organizationId);
            return claim(...args);
          });
          return new RewardFixtureRecovery(fixture.purchases, fixture.issuances);
        },
      });
      expect(replacement).toEqual(expect.any(String));
      expect(result).toMatchObject({ scopes: [{ stopReason: 'FAILED' }], unavailable: 0 });
      expect(open().read(organizationId)).toBe(replacement);
      expect(open().readPurchases(organizationId)).toBe(before);
      expect(fixture.resolveSettlement).not.toHaveBeenCalled();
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

describe('issuance checkpoint recovery', () => {
  let directory: string;
  const open = () => openPendingFixtureStore(directory);
  const { award } = rows[0];
  const { issuanceId } = award;
  const other = 'ORG-OTHER';
  const tenant = { organizationId };
  const signal = { organizationId, issuanceId, status: 'ISSUED' } as const;
  const active = {
    ...award,
    status: 'ISSUED',
    verified: true,
    simulated: false,
    kind: 'NEW_SALE',
    issuedAt: '2026-03-31T23:59:59.000Z',
    revokedAt: null,
  } as const;
  const revoked = { ...active, status: 'REVOKED', revokedAt: '2026-04-01T00:00:00Z' } as const;
  type Reader = IssuancePostingFixtureStore['owner']['readIssuance'];
  const source = (readIssuance: Reader) => ({
    profile: fixtureEnv.RASTA_PROVINCE_PROFILE,
    readIssuance,
  });
  beforeEach(() => {
    directory = createPendingFixtureDirectory();
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  const issuanceTerms = (id: string, ruleId: string) => ({
    rule: {
      organizationId: id,
      ruleId,
      source: 'FIXTURE',
      status: 'ACTIVE',
      kind: active.kind,
      validFrom: active.issuedAt,
      validTo: null,
      points,
      periodType: 'MONTH',
      periodCap: points * rows.length,
    },
    usage: {
      organizationId: id,
      beneficiaryUserId: userId,
      ruleId,
      periodKey: detail.periodKey,
      usedPoints: 0,
    },
  });

  function worker(
    journal: RewardFixtureJournal,
    id: string,
    read: Reader,
    purchases = missedAwards().purchases,
  ): RewardFixtureRecovery {
    const resolve = () => issuanceTerms(id, detail.ruleId);
    const store =
      journal.restoreIssuances({ organizationId: id }, source(read), asOf, resolve) ??
      new IssuancePostingFixtureStore(source(read), resolve);
    return new RewardFixtureRecovery(purchases, new IssuancePostingSimulation(store));
  }

  function stage(id: string, count = 1): RewardFixtureJournal {
    const journal = new RewardFixtureJournal(open(), fixtureEnv);
    const issuances = rows.slice(0, count).map(({ award }) => ({
      ...signal,
      organizationId: id,
      issuanceId: award.issuanceId,
    }));
    const batch = { organizationId: id, purchases: [], issuances };
    expect(journal.stage(batch, asOf)).toBe(true);
    return journal;
  }

  function seed(id: string, count = 1): Promise<string> {
    return runWithContext({ ...system, organizationId: id }, async () => {
      const journal = stage(id, count);
      const initial = worker(journal, id, async (organizationId, issuanceId) => ({
        ...active,
        organizationId,
        issuanceId,
      }));
      expect(await initial.runJournal(journal, id, 1)).toBe('EXHAUSTED');
      const bytes = open().readIssuances(id);
      if (!bytes) throw new Error('Missing issuance checkpoint');
      return bytes;
    });
  }

  function recover(
    read: Reader,
    fixture?: ReturnType<typeof missedAwards>,
  ): ReturnType<typeof recoverPendingFixtures> {
    return recoverPendingFixtures(open(), {
      permitted: [{ organizationId, env: fixtureEnv }],
      maxPagesPerScope: 1,
      scan: { purchaseLimit: 1, issuanceLimit: 1, asOf },
      inScope: (_id, operation) => operation(),
      restore: (id, journal) => {
        fixture?.reopenPurchases(journal);
        return worker(journal, id, read, fixture?.purchases);
      },
    });
  }

  async function whileReading<T>(
    last: Awaited<ReturnType<Reader>>,
    run: () => Promise<T>,
    fixture?: ReturnType<typeof missedAwards>,
  ): Promise<T> {
    // Independent handles and simulations start from the same durable head.
    let entered!: () => void;
    const reading = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = jest.fn(async () => {
      entered();
      await held;
      return last;
    });
    const pending = recover(slow, fixture);
    await Promise.race([reading, pending]);
    expect(slow).toHaveBeenCalledWith(organizationId, issuanceId);
    const result = await run().finally(release);
    expect((await pending)?.scopes[0].stopReason).toBe('FAILED');
    return result;
  }

  const [row] = rows;
  const { purchase, reversalId } = row;
  const { orderId } = purchase;
  // Different frozen amounts make a cross-source debit visible even in the total.
  const issuanceOpening = 2;
  const earned = points - issuanceOpening;

  async function postMixedAwards(): Promise<{
    delivery: Pick<
      ReturnType<typeof missedAwards>['batch'],
      'organizationId' | 'purchases' | 'issuances'
    >;
    posted: NonNullable<ReturnType<PurchasePostingFixtureStore['checkpoint']>>;
    issued: string;
    beforeRefund: Date;
  }> {
    const initial = missedAwards(new Set(), [row], undefined, issuanceOpening);
    initial.readIssuance.mockResolvedValue(active);
    const { purchases, issuances } = initial.batch;
    const settled = purchases[0].payload;
    const delivery = { organizationId, purchases, issuances };
    const beforeRefund = new Date(settled.payload.settledAt);
    const journal = new RewardFixtureJournal(open(), fixtureEnv);
    expect(journal.stage(delivery, beforeRefund)).toBe(true);
    expect(await journal.resume(tenant, initial.recovery)).toMatchObject({
      acknowledged: true,
      retry: false,
      purchases: [{ addedPoints: points }],
      issuances: [{ addedPoints: earned }],
    });
    expect(initial.resolveSettlement).toHaveBeenCalledWith(organizationId, purchase.settlementId);
    expect(initial.readIssuance).toHaveBeenCalledWith(organizationId, issuanceId);
    expect(open().read(organizationId)).toBeNull();
    const issued = open().readIssuances(organizationId);
    expect(issued).toEqual(expect.any(String));
    const posted = journal.restorePurchases(tenant, initial.db)?.checkpoint(purchase);
    if (!posted) throw new Error('Missing posted purchase');
    expect(posted.grants).toHaveLength(1);
    expect(posted.offsets).toStrictEqual([]);
    if (!issued) throw new Error('Missing posted issuance');
    return { delivery, posted, issued, beforeRefund };
  }

  function statementModule(recovery: RewardFixtureRecovery): Promise<TestingModule> {
    return Test.createTestingModule({
      providers: [
        RewardService,
        { provide: ENV, useValue: fixtureEnv },
        { provide: PrismaService, useValue: {} },
        { provide: LedgerService, useValue: {} },
        { provide: WalletService, useValue: {} },
        { provide: RewardFixtureRecovery, useValue: recovery },
      ],
    }).compile();
  }

  function checkStatements(
    service: RewardService,
    compensation?: { source: 'purchase' | 'issuance'; receiptRef: string },
  ): void {
    const refunded = compensation?.source === 'purchase';
    const cancelled = compensation?.source === 'issuance';
    const order = () => service.myPurchaseStatement(orderId);
    const receipt = () => service.myPurchaseCompensationReceipt(orderId);
    const issuance = () => service.myIssuanceStatement(issuanceId);
    const cancellation = () => service.myIssuanceCompensationReceipt(issuanceId);
    runWithContext(owner, () => {
      const totals = {
        originalPoints: String(points),
        compensationPoints: refunded ? String(-points) : '0',
        netPoints: refunded ? '0' : String(points),
      };
      const parts = order();
      const insurance = issuance();
      expect(parts).toStrictEqual(totals);
      const issuanceTotals = {
        originalPoints: String(earned),
        compensationPoints: cancelled ? String(-earned) : '0',
        remainingPoints: cancelled ? '0' : String(earned),
      };
      expect(insurance).toStrictEqual(issuanceTotals);
      if (!parts || !insurance) throw new Error('Missing owner statement');
      expect(BigInt(parts.netPoints) + BigInt(insurance.remainingPoints)).toBe(
        (cancelled ? 0n : BigInt(earned)) + (refunded ? 0n : BigInt(points)),
      );
      expect(receipt()).toStrictEqual(
        refunded
          ? {
              ...totals,
              status: 'COMPENSATED',
              receiptRef: compensation.receiptRef,
              lines: [{ ...totals, lineRef: expect.any(String) }],
            }
          : null,
      );
      expect(cancellation()).toStrictEqual(
        cancelled
          ? {
              ...issuanceTotals,
              status: 'COMPENSATED',
              grantPoints: String(points),
              capReductionPoints: String(issuanceOpening),
              receiptRef: compensation.receiptRef,
            }
          : null,
      );
    });
    const reads = [order, receipt, issuance, cancellation];
    runWithContext({ ...owner, userId: 'USR-OTHER' }, () => {
      for (const read of reads) expect(read()).toBeNull();
    });
    runWithContext({ ...owner, organizationId: other }, () => {
      for (const read of reads)
        expect(read).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }));
    });
  }

  it('retains the same owner’s issuance while a split purchase refund completes across restarts', () =>
    runWithContext(system, async () => {
      const { delivery, posted, issued, beforeRefund } = await postMixedAwards();
      const settled = delivery.purchases[0].payload;
      const receiptRef = expectedCompensationRef(purchase, posted.grants);
      expect(posted.partialRefunds).toBeUndefined();
      let expected = posted;
      let previous = open().readPurchases(organizationId);

      const phases = ['partial', 'duplicate', 'unavailable', 'foreign', 'confirmed', 'replay'];
      for (const phase of phases) {
        // Discovery always returns the original 40 of 100. Only the aggregate
        // can confirm the remaining refund. Rebuild both stores from disk.
        const partial = new Set([orderId]);
        const fresh = missedAwards(partial, [row], undefined, issuanceOpening);
        if (phase !== 'partial' && phase !== 'duplicate') partial.clear();
        fresh.readIssuance.mockResolvedValue(active);
        if (phase === 'unavailable') fresh.query.mockRejectedValueOnce(new Error('Unavailable'));
        if (phase === 'foreign') {
          fresh.query
            .mockResolvedValueOnce([{ reversalId, grossMinor: 40n }])
            .mockResolvedValueOnce([
              {
                reversalId,
                orderId: rows[1].purchase.orderId,
                settlementId: purchase.settlementId,
                status: 'APPLIED',
              },
            ]);
        }
        const reopened = new RewardFixtureJournal(open(), fixtureEnv);
        const store = fresh.reopenPurchases(reopened);
        expect(store.checkpoint(purchase)).toStrictEqual(expected);
        const { owner: reader } = fresh.issuanceStore;
        const saved = reopened.restoreIssuances(tenant, reader, asOf, fresh.resolveFixture);
        if (!saved) throw new Error('Missing posted issuance');
        const recovery = new RewardFixtureRecovery(
          fresh.purchases,
          new IssuancePostingSimulation(saved),
        );
        const module = await statementModule(recovery);
        try {
          const service = module.get(RewardService);
          expect(service.grantsEnabled).toBe(false);
          expect(service.purchasePostingAvailable).toBe(false);
          expect(
            await service.grantFor({
              organizationId,
              userId,
              triggerEvent: 'ORDER_COMPLETED',
              sourceReference: rows[1].purchase.orderId,
              occurredAt: beforeRefund,
              payload: {},
            }),
          ).toStrictEqual([]);
          if (phase === 'replay') {
            // Both completed sources are already in the durable histories.
            expect(reopened.stage(delivery, beforeRefund)).toBe(false);
            expect(open().read(organizationId)).toBeNull();
            expect(await fresh.purchases.deliver(settled)).toStrictEqual({ addedPoints: 0 });
          }
          if (phase === 'duplicate' || phase === 'replay') {
            const refund = {
              ...settled,
              eventId: 'test-split-refund',
              eventName: 'SETTLEMENT_REVERSAL_APPLIED',
              aggregateType: 'SettlementReversal',
              aggregateId: reversalId,
              payload: { reversalId, status: 'APPLIED' },
            };
            const duplicate = () => fresh.purchases.deliver(refund);
            const reply = phase === 'duplicate' ? null : { compensatedGrants: 0 };
            expect(await Promise.all([duplicate(), duplicate()])).toStrictEqual([reply, reply]);
            expect(store.checkpoint(purchase)).toStrictEqual(expected);
            fresh.query.mockClear();
          }
          const result = await service.restartLocalFixtures(
            open(),
            1,
            { asOf, purchaseLimit: 1, issuanceLimit: 1 },
            { purchases: fresh.db, issuances: { owner: reader, asOf } },
          );
          const refunded = phase === 'confirmed' || phase === 'replay';
          const stopReason = refunded ? 'EXHAUSTED' : 'RETRY';
          expect(result).toStrictEqual({
            scopes: [
              {
                organizationId,
                provinceId: fixtureEnv.RASTA_PROVINCE_PROFILE.provinceId,
                stopReason,
                streams: { purchases: stopReason, issuances: 'EXHAUSTED' },
              },
            ],
            unavailable: 0,
          });
          expect(fresh.query).toHaveBeenCalled();
          if (phase === 'foreign') expect(fresh.query).toHaveBeenCalledTimes(2);
          expect(fresh.db.$executeRaw).not.toHaveBeenCalled();
          expect(open().read(organizationId)).toEqual(refunded ? null : expect.any(String));
          const current = store.checkpoint(purchase);
          if (phase === 'partial') {
            const reference = current?.partialRefunds?.[0].receiptRef;
            if (!reference) throw new Error('Missing verified partial refund receipt');
            expect(reference).toMatch(/^[a-f0-9]{64}$/);
            expected = { ...posted, partialRefunds: [{ reversalId, receiptRef: reference }] };
          } else if (phase === 'confirmed') {
            expected = {
              ...expected,
              offsets: [{ grantId: posted.grants[0].id, points: String(-points) }],
              compensationRef: receiptRef,
            };
          }
          expect(current).toStrictEqual(expected);
          const durable = new RewardFixtureJournal(open(), fixtureEnv);
          expect(durable.restorePurchases(tenant, fresh.db)?.checkpoint(purchase)).toStrictEqual(
            expected,
          );
          const persisted = open().readPurchases(organizationId);
          if (phase === 'partial' || phase === 'confirmed') expect(persisted).not.toBe(previous);
          else expect(persisted).toBe(previous);
          previous = persisted;
          expect(open().readIssuances(organizationId)).toBe(issued);
          checkStatements(service, refunded ? { source: 'purchase', receiptRef } : undefined);
        } finally {
          await module.close();
        }
      }
    }));

  it('offsets only the durable grant when a two-rule issuance run stops before its second write', () =>
    runWithContext(system, async () => {
      // Insurance permits one grant per issuance. Use distinct issuances for the two rules.
      const second = { ...active, ...rows[1].award };
      const next = { ...signal, issuanceId: second.issuanceId };
      const read = jest
        .fn<ReturnType<Reader>, Parameters<Reader>>()
        .mockResolvedValueOnce(active)
        .mockResolvedValueOnce(second);
      const reader = source(read);
      const secondRule = `RWR_${'2'.repeat(26)}`;
      const resolveFixture = jest.fn((evidence: { issuanceId: string }) =>
        issuanceTerms(
          organizationId,
          evidence.issuanceId === issuanceId ? detail.ruleId : secondRule,
        ),
      );
      const initial = { owner: reader, resolveFixture };
      const journal = () => new RewardFixtureJournal(open(), fixtureEnv);
      const snapshot = () => open().readIssuances(organizationId);
      expect(await journal().dispatchIssuance(signal, asOf, initial)).toStrictEqual({
        status: 'SIMULATED',
        addedPoints: points,
        frozenPoints: points,
      });
      const posted = snapshot();
      expect(posted).not.toBeNull();
      const interrupt = jest.fn(() => {
        throw new Error('interrupted before commit');
      });
      const interrupted = new RewardFixtureJournal(
        { ...open(), saveIssuance: interrupt },
        fixtureEnv,
      );
      expect(await interrupted.dispatchIssuance(next, asOf, initial)).toBeNull();
      expect(interrupt).toHaveBeenCalledTimes(1);
      expect(resolveFixture).toHaveLastReturnedWith(issuanceTerms(organizationId, secondRule));
      expect(snapshot()).toBe(posted);

      read.mockResolvedValue(revoked);
      const disabled = jest.fn(() => null);
      const deliver = (input: unknown) =>
        journal().dispatchIssuance(input, asOf, { owner: reader, resolveFixture: disabled });
      const cancel = { ...signal, status: 'REVOKED' };
      const unconfirmed = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
      read.mockRejectedValueOnce(new Error('unavailable'));
      expect(await deliver(cancel)).toStrictEqual({
        status: 'REFUSED',
        reason: 'UPSTREAM_UNAVAILABLE',
      });
      expect(snapshot()).toBe(posted);
      read.mockResolvedValueOnce({ ...revoked, organizationId: other });
      expect(await deliver(cancel)).toStrictEqual(unconfirmed);
      expect(snapshot()).toBe(posted);
      expect(await deliver(cancel)).toStrictEqual({ status: 'SIMULATED', addedPoints: -points });
      const compensated = snapshot();
      expect(await deliver(cancel)).toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
      expect(await deliver(signal)).toStrictEqual(unconfirmed);
      expect(snapshot()).toBe(compensated);
      expect(disabled).not.toHaveBeenCalled();
      read.mockResolvedValue(second);
      const excluded = { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' };
      expect(await deliver(next)).toStrictEqual(excluded);
      const closed = snapshot();
      expect(await deliver(next)).toStrictEqual(excluded);
      expect(disabled).toHaveBeenCalledTimes(1);
      expect(disabled).toHaveBeenCalledWith(second);
      expect(snapshot()).toBe(closed);

      const saved = journal().restoreIssuances(tenant, reader, asOf);
      if (!saved) throw new Error('Missing issuance checkpoint');
      expect(saved.reversal(award)?.balance(award)).toStrictEqual({
        netPoints: 0,
        offsets: [
          { issuanceId, ruleId: detail.ruleId, points: -points, revokedAt: revoked.revokedAt },
        ],
      });
      expect(saved.reversal(rows[1].award)).toBeNull();
      const totals = {
        originalPoints: String(points),
        compensationPoints: String(-points),
        remainingPoints: '0',
      };
      const history = () => saved.myOutcomeHistory({});
      runWithContext(owner, () => {
        expect(saved.myStatement(issuanceId)).toStrictEqual(totals);
        expect(saved.myOutcome(second.issuanceId)).toBeNull();
        expect(history()).toStrictEqual({
          items: [
            {
              issuanceId,
              outcome: {
                ...totals,
                status: 'COMPENSATED',
                grantPoints: String(points),
                capReductionPoints: '0',
              },
            },
          ],
        });
      });
      for (const foreign of [
        { ...owner, userId: 'USR-OTHER' },
        { ...owner, organizationId: other },
      ]) {
        runWithContext(foreign, () => {
          expect(saved.myStatement(issuanceId)).toBeNull();
          expect(history()).toStrictEqual({ items: [] });
        });
      }
    }));

  it.each(['before commit', 'after commit'] as const)(
    'keeps the purchase credit when issuance revocation is interrupted %s and redelivered',
    (phase) =>
      runWithContext(system, async () => {
        const untouched = await seed(other);
        const { posted, issued } = await postMixedAwards();
        const purchases = open().readPurchases(organizationId);
        const read = jest.fn<ReturnType<Reader>, Parameters<Reader>>().mockResolvedValue(revoked);
        const reader = source(read);
        const retry = (store = open(), scope = award) =>
          recoverPostedIssuanceRevocation(
            new RewardFixtureJournal(store, fixtureEnv),
            reader,
            scope,
            asOf,
          );

        // A recovery request must identify a posted award in this worker's tenant.
        expect(await runWithContext(owner, () => retry())).toBeNull();
        expect(await retry(open(), { ...award, organizationId: other })).toBeNull();
        expect(await retry(open(), { ...award, beneficiaryUserId: 'USR-OTHER' })).toBeNull();
        expect(await retry(open(), rows[1].award)).toBeNull();
        expect(read).not.toHaveBeenCalled();

        const checkOwnerReads = (count: number): void => {
          expect(read.mock.calls).toStrictEqual(Array(count).fill([organizationId, issuanceId]));
          read.mockClear();
        };
        const durable = open();
        const saveIssuance = jest.fn(
          (...args: Parameters<NonNullable<typeof durable.saveIssuance>>) => {
            if (phase === 'after commit' && !durable.saveIssuance?.(...args)) return false;
            throw new Error('Interrupted before acknowledgment');
          },
        );
        expect(await retry({ ...durable, saveIssuance })).toBeNull();
        expect(saveIssuance).toHaveBeenCalledTimes(1);
        expect(saveIssuance.mock.results[0].type).toBe('throw');
        checkOwnerReads(1);
        const interrupted = open().readIssuances(organizationId);
        if (phase === 'before commit') expect(interrupted).toBe(issued);
        else expect(interrupted).not.toBe(issued);
        expect(open().readPurchases(organizationId)).toBe(purchases);

        // Derive the owner's receipt independently from the original capped award.
        const compensation = {
          source: 'issuance',
          receiptRef: createHash('sha256')
            .update(
              JSON.stringify([
                'issuance-compensation-v1',
                organizationId,
                userId,
                issuanceId,
                detail.ruleId,
                active.kind,
                Date.parse(active.issuedAt),
                earned,
                Date.parse(revoked.revokedAt),
              ]),
            )
            .digest('hex'),
        } as const;
        const fresh = missedAwards();
        const module = await statementModule(fresh.recovery);
        try {
          const service = module.get(RewardService);
          expect(service.grantsEnabled).toBe(false);
          expect(
            await service.startLocalFixtures(open(), 1, {
              purchases: fresh.db,
              issuances: { owner: reader, asOf },
            }),
          ).toStrictEqual({ scopes: [], unavailable: 0 });
          checkStatements(service, phase === 'after commit' ? compensation : undefined);
          expect(read).not.toHaveBeenCalled();

          // A lost acknowledgment does not exempt a replay from fresh owner confirmation.
          read.mockRejectedValueOnce(new Error('Unavailable'));
          expect(await retry()).toStrictEqual({
            status: 'REFUSED',
            reason: 'UPSTREAM_UNAVAILABLE',
          });
          checkOwnerReads(1);
          const refused = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
          for (const evidence of [
            { ...revoked, organizationId: other },
            { ...revoked, beneficiaryUserId: 'USR-OTHER' },
            { ...revoked, revokedAt: '2026-04-03T00:00:00Z' },
            active,
          ]) {
            read.mockResolvedValueOnce(evidence);
            expect(await retry()).toStrictEqual(refused);
            checkOwnerReads(1);
          }
          expect(open().readIssuances(organizationId)).toBe(interrupted);
          expect(open().readPurchases(organizationId)).toBe(purchases);

          // Both workers reopen the interrupted head. Only a winning write can
          // acknowledge the debit. A stale writer must retry against that commit.
          const replay = { status: 'REPLAY', addedPoints: 0 };
          const deliveries = await Promise.all([retry(), retry()]);
          checkOwnerReads(2);
          if (phase === 'before commit') {
            expect(deliveries).toContainEqual({ status: 'SIMULATED', addedPoints: -earned });
            expect(deliveries).toContain(null);
          } else expect(deliveries).toStrictEqual([replay, replay]);
          const committed = open().readIssuances(organizationId);
          if (phase === 'after commit') expect(committed).toBe(interrupted);
          expect(await Promise.all([retry(), retry()])).toStrictEqual([replay, replay]);
          checkOwnerReads(2);
          const resolveFixture = jest.fn();
          const journal = new RewardFixtureJournal(open(), fixtureEnv);
          expect(
            await journal.dispatchIssuance(signal, asOf, { owner: reader, resolveFixture }),
          ).toStrictEqual(refused);
          expect(resolveFixture).not.toHaveBeenCalled();
          checkOwnerReads(1);
          expect(open().readIssuances(organizationId)).toBe(committed);
          expect(open().readPurchases(organizationId)).toBe(purchases);
          expect(journal.restorePurchases(tenant, fresh.db)?.checkpoint(purchase)).toStrictEqual(
            posted,
          );
          const restored = journal.restoreIssuances(tenant, reader, asOf);
          expect(restored?.reversal(award)?.balance(award)).toStrictEqual({
            netPoints: 0,
            offsets: [
              { issuanceId, ruleId: detail.ruleId, points: -earned, revokedAt: revoked.revokedAt },
            ],
          });
          checkStatements(service, compensation);
          expect(read).not.toHaveBeenCalled();
          runWithContext({ ...system, organizationId: other }, () => {
            expect(open().readIssuances(other)).toBe(untouched);
          });
        } finally {
          await module.close();
        }
      }),
  );

  it('uses the committed purchase offsets when binding a revocation to a mixed page', () =>
    runWithContext(system, async () => {
      const fixture = settledPurchases();
      fixture.readIssuance.mockImplementation(async (id: string, ref: string) => ({
        ...active,
        organizationId: id,
        issuanceId: ref,
      }));
      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      expect(journal.stage(fixture.batch, asOf)).toBe(true);
      expect(await fixture.recovery.runJournal(journal, organizationId, rows.length)).toBe(
        'EXHAUSTED',
      );
      const original = open().readPurchases(organizationId);
      const committed = await whileReading(
        revoked,
        async () => {
          const winner = await recover(async () => active, missedAwards());
          expect(winner?.scopes[0].stopReason).toBe('BUDGET_EXHAUSTED');
          return open().readPurchases(organizationId);
        },
        settledPurchases(),
      );
      expect(committed).not.toBe(original);
      expect(open().readPurchases(organizationId)).toBe(committed);
      const saved = journal.restoreIssuances(tenant, source(jest.fn()), asOf);
      expect(saved?.reversal(award)?.balance(award)).toEqual({
        netPoints: 0,
        offsets: [expect.objectContaining({ points: -points })],
      });
      const next = jest.fn(async () => ({ ...active, ...rows[1].award }));
      expect((await recover(next, missedAwards()))?.scopes[0].stopReason).toBe('EXHAUSTED');
      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith(organizationId, rows[1].award.issuanceId);
    }));

  it('leaves a conflicting beneficiary’s grant untouched during the first delivery', () =>
    runWithContext(system, async () => {
      stage(organizationId);
      const conflicting = { ...revoked, beneficiaryUserId: 'USR-OTHER' };
      const winner = await whileReading(conflicting, () => recover(async () => active));
      expect(winner?.scopes[0].stopReason).toBe('EXHAUSTED');
      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      const saved = journal.restoreIssuances(tenant, source(jest.fn()), asOf);
      expect(saved?.reversal(award)?.balance(award)).toEqual({ netPoints: points, offsets: [] });
    }));

  it('keeps a revocation before the first posting when another delivery is queued', () =>
    runWithContext(system, async () => {
      stage(organizationId);
      const queued = await whileReading(revoked, async () => {
        stage(organizationId, rows.length);
        return open().read(organizationId);
      });
      expect(queued).toBeTruthy();
      expect(open().read(organizationId)).toBe(queued);
      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      const saved = journal.restoreIssuances(tenant, source(jest.fn()), asOf);
      expect(saved?.checkpoint(tenant)).toEqual({
        organizationId,
        awards: [],
        retained: [revoked],
      });
      const read: Reader = async (organizationId, issuanceId) => ({
        ...active,
        organizationId,
        issuanceId,
      });
      expect((await recover(read))?.scopes[0].stopReason).toBe('BUDGET_EXHAUSTED');
      expect((await recover(read))?.scopes[0].stopReason).toBe('EXHAUSTED');
      const restarted = new RewardFixtureJournal(open(), fixtureEnv).restoreIssuances(
        tenant,
        source(read),
        asOf,
      );
      expect(restarted?.reversal(award)).toBeNull();
      const second = rows[1].award;
      expect(restarted?.reversal(second)?.balance(second)).toEqual({
        netPoints: points,
        offsets: [],
      });
    }));

  it.each([
    { phase: 'scan', first: active, last: revoked },
    { phase: 'scan', first: revoked, last: active },
    { phase: 'scan', first: revoked, last: revoked },
    { phase: 'paged scan', first: active, last: revoked },
    { phase: 'delivery', first: active, last: revoked },
    { phase: 'delivery', first: revoked, last: active },
  ])(
    'preserves the revocation when $first.status commits before $last.status during $phase',
    async ({ phase, first, last }) => {
      const untouched = await seed(other);
      const paged = phase === 'paged scan';
      if (phase === 'delivery') runWithContext(system, () => stage(organizationId));
      else await seed(organizationId, paged ? rows.length : 1);
      await runWithContext(system, async () => {
        const fast = jest.fn(async () => first);
        const winner = await whileReading(last, () => recover(fast));
        expect(fast).toHaveBeenCalledWith(organizationId, issuanceId);
        expect(winner?.scopes[0].stopReason).toBe(paged ? 'BUDGET_EXHAUSTED' : 'EXHAUSTED');
        if (paged) {
          const second = rows[1].award;
          const next = jest.fn(async () => ({ ...active, ...second }));
          expect((await recover(next))?.scopes[0].stopReason).toBe('EXHAUSTED');
          expect(next).toHaveBeenCalledTimes(1);
          expect(next).toHaveBeenCalledWith(organizationId, second.issuanceId);
        }
        expect(open().read(organizationId)).toBeNull();

        const restarted = new RewardFixtureJournal(open(), fixtureEnv);
        const read = jest.fn().mockResolvedValueOnce(active).mockResolvedValue(revoked);
        expect(
          restarted.restoreIssuances({ organizationId: other }, source(read), asOf),
        ).toBeNull();
        const resolve = jest.fn();
        const saved = restarted.restoreIssuances(tenant, source(read), asOf, resolve);
        if (!saved) throw new Error('Missing restored award');
        const balance = () => saved.reversal(award)?.balance(award);
        const compensated =
          phase === 'delivery' && first === revoked
            ? undefined
            : {
                netPoints: 0,
                offsets: [
                  {
                    issuanceId,
                    ruleId: detail.ruleId,
                    revokedAt: revoked.revokedAt,
                    points: -points,
                  },
                ],
              };
        expect(balance()).toEqual(compensated);
        const outcome = () => saved.myOutcome(issuanceId);
        const expectedOutcome = compensated
          ? {
              status: 'COMPENSATED',
              grantPoints: String(points),
              capReductionPoints: '0',
              originalPoints: String(points),
              compensationPoints: String(-points),
              remainingPoints: '0',
            }
          : { status: 'REVOKED_BEFORE_AWARD', addedPoints: '0' };
        expect(runWithContext(owner, outcome)).toStrictEqual(expectedOutcome);
        expect(runWithContext({ ...owner, userId: 'USR-OTHER' }, outcome)).toBeNull();
        expect(runWithContext({ ...owner, organizationId: other }, outcome)).toBeNull();
        expect(read).not.toHaveBeenCalled();
        if (paged) {
          const second = rows[1].award;
          expect(saved.reversal(second)?.balance(second)).toEqual({
            netPoints: points,
            offsets: [],
          });
        }
        const dispatcher = new LocalIssuanceDispatcher(
          new IssuancePostingSimulation(saved),
          fixtureEnv,
        );
        expect(await dispatcher.dispatch(signal, asOf)).toEqual({
          status: 'REFUSED',
          reason: 'SOURCE_UNCONFIRMED',
        });
        expect(await dispatcher.dispatch({ ...signal, status: 'REVOKED' }, asOf)).toEqual({
          status: 'REPLAY',
          addedPoints: 0,
        });
        expect(resolve).not.toHaveBeenCalled();
        expect(balance()).toEqual(compensated);
        expect(runWithContext(owner, outcome)).toStrictEqual(expectedOutcome);
        expect(read).toHaveBeenCalledTimes(2);
      });
      runWithContext({ ...system, organizationId: other }, () => {
        expect(open().readIssuances(other)).toBe(untouched);
        const journal = new RewardFixtureJournal(open(), fixtureEnv);
        const saved = journal.restoreIssuances({ organizationId: other }, source(jest.fn()), asOf);
        const matching = { ...award, organizationId: other };
        expect(saved?.reversal(matching)?.balance(matching)).toEqual({
          netPoints: points,
          offsets: [],
        });
        expect(
          runWithContext({ ...owner, organizationId: other }, () => saved?.myOutcome(issuanceId)),
        ).toStrictEqual({
          status: 'POSTED',
          grantPoints: String(points),
          capReductionPoints: '0',
          originalPoints: String(points),
          compensationPoints: '0',
          remainingPoints: String(points),
        });
      });
    },
  );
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
