import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { DLQ_REASONS, ERROR_CODES } from '@rasta/contracts';
import { runWithContext, WorkerAbandonedError, WorkerBoundary } from '@rasta/nest-common';
import {
  asOf,
  detail,
  fixtureEnv,
  missedAwards,
  organizationId,
  owner,
  points,
  retainedRecord,
  rows,
  system,
} from '../../test/reward-fixture-recovery.fixture';
import type { EconomicEnv } from '../config/env';
import type { LedgerService } from '../ledger/ledger.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { SourceFacts } from '../provenance/source-facts.client';
import { RewardFixtureJournal } from '../reward/fixture-journal';
import {
  recoverPostedPurchaseAward,
  recoverPostedPurchaseReversal,
} from '../reward/fixture-recovery';
import { createPendingFixtureDirectory, openPendingFixtureStore } from '../reward/fixture-store';
import { RewardService } from '../reward/reward.service';
import type { WalletService } from '../wallet/wallet.service';
import { RewardTriggerConsumer } from './reward-trigger.consumer';

const { purchase, reversalId } = rows[0];
const { orderId, settlementId } = purchase;
const completed = retainedRecord(purchase);
const sibling = retainedRecord(rows[1].purchase);
const refund = {
  ...completed.payload,
  aggregateType: 'SettlementReversal',
  aggregateId: reversalId,
  eventName: 'SETTLEMENT_REVERSAL_APPLIED',
  payload: { reversalId, status: 'APPLIED' },
};
const credited = {
  originalPoints: String(points),
  compensationPoints: '0',
  netPoints: String(points),
};
const offset = { ...credited, compensationPoints: String(-points), netPoints: '0' };
const otherTenant = 'ORG-OTHER';
const otherUser = 'USR-OTHER';
const privateValue = 'private-fixture-value';
const unconfirmed = { reason: DLQ_REASONS.SOURCE_UNCONFIRMED };
const forbidden = expect.objectContaining({ code: ERROR_CODES.FORBIDDEN });
const uncommitted = {
  code: ERROR_CODES.INTERNAL_ERROR,
  message: 'Purchase delivery was not committed',
};

function fixture(directory: string, facts = missedAwards()) {
  const { purchaseFixture } = facts;
  const resolveSettlement = jest.fn(purchaseFixture.resolveSettlement);
  const readFixture = jest.fn(purchaseFixture.readFixture);
  const postedOwner = {
    resolveSettlement,
    readReversal: jest.fn(purchaseFixture.readReversal),
    reversalDb: facts.db,
  };
  const broker = jest.fn(() => {
    throw new Error('Unexpected legacy subscription');
  });
  function restart(config: ConstructorParameters<typeof RewardFixtureJournal>[1] = fixtureEnv) {
    const store = openPendingFixtureStore(directory);
    const journal = new RewardFixtureJournal(store, config);
    const prisma = {} as PrismaService;
    const rewards = new RewardService(
      prisma,
      {} as LedgerService,
      {} as WalletService,
      config as EconomicEnv,
    );
    const consumer = new RewardTriggerConsumer(
      broker,
      prisma,
      rewards,
      {} as SourceFacts,
      undefined,
      { ...purchaseFixture, resolveSettlement, readFixture, journal },
    );
    return { consumer, store, journal, rewards };
  }
  function withStatements() {
    const worker = restart();
    worker.rewards.restoreFixtureStatements(worker.store, { purchases: facts.db });
    return worker;
  }
  function restored() {
    return facts.reopenPurchases(restart().journal);
  }
  function raceInsurancePosting(): void {
    const { batch, readIssuance, resolveFixture } = facts;
    readFixture.mockImplementationOnce(async (...args) => {
      await restart().journal.dispatchIssuance(batch.issuances[0], asOf, {
        owner: { profile: fixtureEnv.RASTA_PROVINCE_PROFILE, readIssuance },
        resolveFixture,
      });
      return purchaseFixture.readFixture(...args);
    });
  }
  async function interrupt(signal: unknown, afterCommit: boolean): Promise<void> {
    const { consumer, store } = restart();
    const save = store.savePurchase;
    if (!save) throw new Error('Missing fixture writer');
    store.savePurchase = (...args) => {
      if (afterCommit && !save(...args)) return false;
      throw new Error(privateValue);
    };
    await expect(consumer.handlePurchase(signal)).rejects.toMatchObject(uncommitted);
    await consumer.stop();
    await expect(consumer.handlePurchase(signal)).rejects.toBeInstanceOf(WorkerAbandonedError);
  }
  return {
    facts,
    resolveSettlement,
    readFixture,
    broker,
    restart,
    withStatements,
    restored,
    postedOwner,
    raceInsurancePosting,
    interrupt,
  };
}

function expectNoExternalWrites(f: ReturnType<typeof fixture>): void {
  expect(f.facts.db.$executeRaw).not.toHaveBeenCalled();
  expect(f.broker).not.toHaveBeenCalled();
}

// Supply the owner query's evidence independently of the journal's compensation.
function receiptEvidence(grant: { id: string; ruleId: string; points: number }) {
  return {
    organizationId,
    userId: purchase.userId,
    reversalId,
    caseStatus: 'APPLIED',
    fullyReversed: true,
    hasPendingCase: false,
    grantCount: 1,
    grantId: grant.id,
    ruleId: grant.ruleId,
    points: grant.points,
    compensationPoints: null,
  };
}

function reversalLookup(query: jest.Mock, grant: { id: string; ruleId: string; points: number }) {
  const applied = receiptEvidence(grant);
  return async function lookup(
    rewards: RewardService,
    overrides: Partial<typeof applied> = {},
    reader = owner,
  ): ReturnType<RewardService['myPurchaseCompensationReceiptByReversal']> {
    const calls = query.mock.calls.length;
    query.mockResolvedValueOnce([{ ...applied, ...overrides }]);
    const receipt = await runWithContext(reader, () =>
      rewards.myPurchaseCompensationReceiptByReversal(reversalId),
    );
    expect(query).toHaveBeenCalledTimes(calls + 1);
    expect(query).toHaveBeenLastCalledWith(
      expect.objectContaining({
        values: expect.arrayContaining([reader.organizationId, reader.userId, reversalId]),
      }),
    );
    return receipt;
  };
}

describe('reward trigger local purchase delivery', () => {
  let directory: string;
  beforeEach(() => {
    directory = createPendingFixtureDirectory();
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('confirms only a committed award after a lost acknowledgement and rule retirement', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      await f.interrupt(completed, false);
      f.resolveSettlement.mockClear();
      await expect(
        recoverPostedPurchaseAward(f.restart().journal, f.postedOwner, purchase),
      ).resolves.toBeNull();
      expect(f.resolveSettlement).not.toHaveBeenCalled();

      await f.interrupt(completed, true);
      const saved = f.restored().checkpoint(purchase);
      expect(saved).toMatchObject({
        purchase,
        grants: [{ ruleId: detail.ruleId, points }],
        offsets: [],
      });
      const { store } = f.restart();
      const before = store.readIdlePostings?.(organizationId);
      f.readFixture.mockClear().mockRejectedValue(new Error('Retired rule'));
      const retired = { ...f.postedOwner, readFixture: f.readFixture };
      f.resolveSettlement.mockClear();
      for (const worker of [f.restart(), f.restart()]) {
        const save = jest.spyOn(worker.store, 'savePurchase');
        await expect(
          recoverPostedPurchaseAward(worker.journal, retired, purchase),
        ).resolves.toStrictEqual({ status: 'REPLAY', addedPoints: 0, frozenPoints: points });
        expect(save).not.toHaveBeenCalled();
      }
      expect(f.resolveSettlement.mock.calls).toEqual([
        [organizationId, settlementId],
        [organizationId, settlementId],
      ]);
      expect(f.postedOwner.readReversal.mock.calls).toEqual([[purchase], [purchase]]);
      expect(f.readFixture).not.toHaveBeenCalled();
      expect(store.readIdlePostings?.(organizationId)).toStrictEqual(before);
      const restored = f.restored();
      expect(restored.checkpoint(purchase)).toStrictEqual(saved);
      expect(runWithContext(owner, () => restored.myStatement(orderId))).toStrictEqual(credited);
    }));

  it('cannot confirm a partial posting even with an intact journal checksum', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      await f.interrupt(completed, true);
      const { journal, store } = f.restart();
      const before = store.readIdlePostings?.(organizationId);
      if (!before?.purchases) throw new Error('Missing posting');
      const record = JSON.parse(before.purchases.slice(before.purchases.indexOf('\n') + 1)) as {
        checkpoint: { postings: { details: (typeof detail)[] }[] };
      };
      record.checkpoint.postings[0].details.push({
        ...detail,
        ruleId: 'RWR_00000000000000000000000002',
      });
      const body = JSON.stringify(record);
      const purchases = createHash('sha256').update(body).digest('hex') + '\n' + body;
      jest.spyOn(store, 'readIdlePostings').mockReturnValue({ ...before, purchases });
      f.resolveSettlement.mockClear();
      await expect(
        recoverPostedPurchaseAward(journal, f.postedOwner, purchase),
      ).resolves.toBeNull();
      expect(f.resolveSettlement).not.toHaveBeenCalled();
      expect(f.restart().store.readIdlePostings?.(organizationId)).toStrictEqual(before);
    }));

  it('refuses changed owner facts and unavailable evidence without disclosing or rewriting them', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      await f.interrupt(completed, true);
      const source = await f.facts.purchaseFixture.resolveSettlement(organizationId, settlementId);
      if (!source) throw new Error('Missing settlement');
      const { store, journal } = f.restart();
      const before = store.readIdlePostings?.(organizationId);
      const recover = () => recoverPostedPurchaseAward(journal, f.postedOwner, purchase);
      const refused = { status: 'REFUSED', ...unconfirmed };
      const unavailable = { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };
      for (const changed of [
        null,
        { ...source, userId: otherUser },
        { ...source, organizationId: otherTenant },
        { ...source, orderId: rows[1].purchase.orderId },
        { ...source, journalId: sibling.payload.payload.journalId },
        { ...source, settledAt: '2026-04-04T00:00:00Z' },
        { ...source, claim: { ...source.claim, commissionAmountMinor: '2', netAmountMinor: '98' } },
      ]) {
        f.resolveSettlement.mockResolvedValueOnce(changed);
        await expect(recover()).resolves.toStrictEqual(refused);
      }
      f.resolveSettlement.mockRejectedValueOnce(new Error(privateValue));
      await expect(recover()).resolves.toStrictEqual(unavailable);
      expect(f.postedOwner.readReversal).not.toHaveBeenCalled();
      for (const changed of [
        null,
        { ...purchase, userId: otherUser, status: 'SETTLED', fullyReversed: false, cases: [] },
        { ...purchase, status: 'PARTIALLY_REVERSED', fullyReversed: false, cases: ['APPLIED'] },
        { ...purchase, status: 'REVERSED', fullyReversed: true, cases: ['APPLIED'] },
      ] as const) {
        f.postedOwner.readReversal.mockReturnValueOnce(changed);
        await expect(recover()).resolves.toStrictEqual(refused);
      }
      f.postedOwner.readReversal.mockImplementationOnce(() => {
        throw new Error(privateValue);
      });
      await expect(recover()).resolves.toStrictEqual(unavailable);
      await expect(recover()).resolves.toStrictEqual({
        status: 'REPLAY',
        addedPoints: 0,
        frozenPoints: points,
      });
      expect(store.readIdlePostings?.(organizationId)).toStrictEqual(before);
    }));

  it('rejects foreign scopes and malformed recovery requests before consulting the owner', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      await f.interrupt(completed, true);
      const { store, journal } = f.restart();
      const before = store.readIdlePostings?.(organizationId);
      const recover = (input: unknown = purchase) =>
        recoverPostedPurchaseAward(journal, f.postedOwner, input);
      f.resolveSettlement.mockClear();
      await expect(runWithContext(owner, () => recover())).resolves.toBeNull();
      await expect(
        runWithContext({ ...system, organizationId: otherTenant }, () => recover()),
      ).resolves.toBeNull();
      await expect(recover({ ...purchase, userId: otherUser })).resolves.toBeNull();
      await expect(
        recover({ ...purchase, settlementId: rows[1].purchase.settlementId }),
      ).resolves.toBeNull();
      await expect(recover({ ...purchase, points })).resolves.toBeNull();
      expect(f.resolveSettlement).not.toHaveBeenCalled();
      expect(f.postedOwner.readReversal).not.toHaveBeenCalled();
      expect(store.readIdlePostings?.(organizationId)).toStrictEqual(before);
    }));

  it('discards a delayed confirmation when a refund wins and never reopens an offset award', () =>
    runWithContext(system, async () => {
      const current = fixture(directory);
      await current.interrupt(completed, true);
      expect(current.restored().checkpoint(purchase)?.offsets).toEqual([]);
      const delayed = fixture(directory);
      const { store, journal } = delayed.restart();
      const before = store.readPurchases(organizationId);
      delayed.resolveSettlement.mockImplementationOnce(async (...args) => {
        const old = await delayed.facts.purchaseFixture.resolveSettlement(...args);
        await current.restart().consumer.handlePurchase(refund);
        return old;
      });
      await expect(
        recoverPostedPurchaseAward(journal, delayed.postedOwner, purchase),
      ).resolves.toBeNull();
      expect(delayed.postedOwner.readReversal).toHaveBeenCalledWith(purchase);
      const committed = store.readPurchases(organizationId);
      expect(committed).not.toBe(before);
      await expect(
        recoverPostedPurchaseAward(delayed.restart().journal, delayed.postedOwner, purchase),
      ).resolves.toBeNull();
      expect(delayed.resolveSettlement).toHaveBeenCalledTimes(1);
      expect(store.readPurchases(organizationId)).toBe(committed);
      const after = current.restored();
      expect(runWithContext(owner, () => after.myStatement(orderId))).toStrictEqual(offset);
    }));

  async function lostRefund() {
    const frozen: NonNullable<Parameters<typeof missedAwards>[2]> = {
      details: [
        detail,
        { ...detail, ruleId: 'RWR_00000000000000000000000002', points: points + 1 },
      ],
      grants: [],
    };
    const f = fixture(directory, missedAwards(new Set(), rows, frozen));
    await f.restart().consumer.handlePurchase(completed);
    const clearance = f.facts.purchaseFixture.readReversal(purchase);
    const opening = f.restored().checkpoint(purchase);
    if (opening?.grants.length !== 2) throw new Error('Missing posted grants');
    frozen.grants = opening.grants;
    await f.interrupt(refund, true);
    const saved = f.restored().checkpoint(purchase);
    if (!saved?.compensationRef) throw new Error('Missing compensation');
    const worker = f.restart();
    const save = jest.spyOn(worker.store, 'savePurchase');
    const before = worker.store.readIdlePostings?.(organizationId);
    f.facts.query.mockClear();
    f.resolveSettlement.mockClear();
    f.readFixture.mockClear().mockRejectedValue(new Error('Retired rules'));
    const recover = (input: unknown = purchase) =>
      recoverPostedPurchaseReversal(worker.journal, f.postedOwner, input);
    const unchanged = () => {
      expect(save).not.toHaveBeenCalled();
      expect(f.readFixture).not.toHaveBeenCalled();
      expectNoExternalWrites(f);
      expect(f.restart().store.readIdlePostings?.(organizationId)).toStrictEqual(before);
    };
    return { f, saved, worker, before, clearance, recover, unchanged };
  }

  it('replays the original full compensation after a lost refund acknowledgement across restarts', () =>
    runWithContext(system, async () => {
      const { f, saved, recover, clearance, unchanged } = await lostRefund();
      expect(saved.offsets).toStrictEqual(
        saved.grants.map(({ id, points }) => ({ grantId: id, points: String(-points) })),
      );
      const receipt = {
        status: 'REPLAY',
        compensatedGrants: 0,
        receiptRef: saved.compensationRef,
        compensationPoints: String(-(points * 2 + 1)),
      };
      await expect(recover()).resolves.toStrictEqual(receipt);
      // The provincial adapter may still see the pre-refund settlement.
      expect(clearance?.status).toBe('SETTLED');
      f.postedOwner.readReversal.mockReturnValueOnce(clearance);
      await expect(
        recoverPostedPurchaseReversal(f.restart().journal, f.postedOwner, purchase),
      ).resolves.toStrictEqual(receipt);
      const grantScope = expect.objectContaining({
        values: expect.arrayContaining([organizationId, orderId, settlementId]),
      });
      const caseScope = expect.objectContaining({
        values: expect.arrayContaining([organizationId, reversalId]),
      });
      const proof = [grantScope, caseScope, grantScope];
      expect(f.facts.query.mock.calls.map(([, selection]) => selection)).toEqual([
        ...proof,
        ...proof,
      ]);
      expect(f.resolveSettlement.mock.calls).toEqual([
        [organizationId, settlementId],
        [organizationId, settlementId],
      ]);
      expect(f.postedOwner.readReversal.mock.calls).toEqual([[purchase], [purchase]]);
      await expect(f.restart().consumer.handlePurchase(refund)).resolves.toBe('SKIPPED');
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
      unchanged();
      const restored = f.restored();
      expect(restored.checkpoint(purchase)).toStrictEqual(saved);
      expect(runWithContext(owner, () => restored.myCompensationReceipt(orderId))).toMatchObject({
        receiptRef: receipt.receiptRef,
        compensationPoints: receipt.compensationPoints,
        netPoints: '0',
      });
    }));

  it('cannot post a missing refund or repair incomplete, mismatched or unreceipted offsets', () =>
    runWithContext(system, async () => {
      const { f, worker, before, saved, recover, unchanged } = await lostRefund();
      if (!before?.purchases) throw new Error('Missing purchase journal');
      const record = JSON.parse(before.purchases.slice(before.purchases.indexOf('\n') + 1)) as {
        checkpoint: { postings: (typeof saved)[] };
      };
      const [first, second] = saved.offsets;
      const read = jest.spyOn(worker.store, 'readIdlePostings');
      for (const changed of [
        { offsets: [], compensationRef: undefined },
        { offsets: [first] },
        { offsets: [first, first] },
        { offsets: [first, { ...second, points: first.points }] },
        {
          offsets: [
            { ...first, points: second.points },
            { ...second, points: first.points },
          ],
        },
        { compensationRef: undefined },
        { compensationRef: '0'.repeat(64) },
      ]) {
        record.checkpoint.postings[0] = { ...saved, ...changed };
        const body = JSON.stringify(record);
        const purchases = createHash('sha256').update(body).digest('hex') + '\n' + body;
        read.mockReturnValue({ ...before, purchases });
        await expect(recover()).resolves.toBeNull();
      }
      expect(f.resolveSettlement).not.toHaveBeenCalled();
      expect(f.facts.query).not.toHaveBeenCalled();
      unchanged();
    }));

  it('refuses foreign, partial or conflicting settlement and grant evidence without another offset', () =>
    runWithContext(system, async () => {
      const { f, saved, recover, clearance, unchanged } = await lostRefund();
      await expect(runWithContext(owner, () => recover())).resolves.toBeNull();
      await expect(
        runWithContext({ ...system, organizationId: otherTenant }, () => recover()),
      ).resolves.toBeNull();
      await expect(recover({ ...purchase, userId: otherUser })).resolves.toBeNull();
      await expect(recover({ ...purchase, reversalId })).resolves.toBeNull();
      expect(f.resolveSettlement).not.toHaveBeenCalled();
      const source = await f.facts.purchaseFixture.resolveSettlement(organizationId, settlementId);
      if (!source) throw new Error('Missing settlement');
      const refused = { status: 'REFUSED', ...unconfirmed };
      const unavailable = { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };
      for (const changed of [
        null,
        { ...source, organizationId: otherTenant },
        { ...source, userId: otherUser },
        { ...source, claim: { ...source.claim, commissionAmountMinor: '2', netAmountMinor: '98' } },
        { ...source, claim: { ...source.claim, grossAmountMinor: '101', netAmountMinor: '100' } },
      ]) {
        f.resolveSettlement.mockResolvedValueOnce(changed);
        await expect(recover()).resolves.toStrictEqual(refused);
      }
      f.resolveSettlement.mockRejectedValueOnce(new Error(privateValue));
      await expect(recover()).resolves.toStrictEqual(unavailable);
      expect(f.postedOwner.readReversal).not.toHaveBeenCalled();
      const reversed = {
        ...purchase,
        status: 'REVERSED',
        fullyReversed: true,
        cases: ['APPLIED'],
      } as const;
      for (const changed of [
        null,
        { ...reversed, userId: otherUser },
        { ...reversed, cases: ['APPLIED', 'OPEN'] },
        { ...reversed, status: 'PARTIALLY_REVERSED', fullyReversed: false },
        { ...reversed, status: 'SETTLED', fullyReversed: false },
      ] as const) {
        f.postedOwner.readReversal.mockReturnValueOnce(changed);
        await expect(recover()).resolves.toStrictEqual(refused);
      }
      f.postedOwner.readReversal.mockImplementationOnce(() => {
        throw new Error(privateValue);
      });
      await expect(recover()).resolves.toStrictEqual(unavailable);
      expect(f.facts.query).not.toHaveBeenCalled();
      const { query } = f.facts;
      f.postedOwner.readReversal.mockReturnValueOnce(clearance);
      query.mockResolvedValueOnce([]);
      await expect(recover()).resolves.toStrictEqual(refused);
      const applied = [{ reversalId, grossMinor: 100n }];
      const target = { orderId, settlementId, reversalId, status: 'APPLIED' };
      query
        .mockResolvedValueOnce(applied)
        .mockResolvedValueOnce([{ ...target, settlementId: rows[1].purchase.settlementId }]);
      await expect(recover()).resolves.toStrictEqual(refused);
      const grants = saved.grants.map((grant) => ({ ...grant, userId: purchase.userId }));
      const rules = grants.map(({ ruleId, points }) => ({ ruleId, reservedPoints: points }));
      const snapshot = {
        status: 'REVERSED',
        fullyReversed: true,
        cases: ['APPLIED'],
        grants,
        evaluation: { userId: purchase.userId, rules },
      };
      for (const changed of [
        { status: 'PARTIALLY_REVERSED', fullyReversed: false },
        { cases: ['APPLIED', 'OPEN'] },
        { grants: [grants[0], { ...grants[1], userId: otherUser }] },
        { grants: [grants[0], { ...grants[1], points: grants[1].points + 1 }] },
      ]) {
        query
          .mockResolvedValueOnce(applied)
          .mockResolvedValueOnce([target])
          .mockResolvedValueOnce([{ ...snapshot, ...changed }]);
        await expect(recover()).resolves.toStrictEqual(refused);
      }
      f.postedOwner.readReversal.mockReturnValueOnce(clearance);
      query.mockRejectedValueOnce(new Error(privateValue));
      await expect(recover()).resolves.toStrictEqual(unavailable);
      query
        .mockResolvedValueOnce(applied)
        .mockResolvedValueOnce([target])
        .mockRejectedValueOnce(new Error(privateValue));
      await expect(recover()).resolves.toStrictEqual(unavailable);
      await expect(recover()).resolves.toMatchObject({
        status: 'REPLAY',
        receiptRef: saved.compensationRef,
      });
      unchanged();
    }));

  it('discards a delayed reversal confirmation when the journal changes mid-read', () =>
    runWithContext(system, async () => {
      const { f, recover, saved } = await lostRefund();
      f.resolveSettlement.mockImplementationOnce(async (...args) => {
        const source = await f.facts.purchaseFixture.resolveSettlement(...args);
        await fixture(directory).restart().consumer.handlePurchase(sibling);
        return source;
      });
      await expect(recover()).resolves.toBeNull();
      const restored = f.restored();
      expect(restored.checkpoint(rows[1].purchase)).not.toBeNull();
      expect(restored.checkpoint(purchase)).toStrictEqual(saved);
    }));

  it('recovers the same owner receipt by reversal ID after refund and duplicate delivery', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const first = f.withStatements();
      await expect(first.consumer.handlePurchase(completed)).resolves.toBeUndefined();
      await first.consumer.stop();
      const opening = f.restored().checkpoint(purchase);
      expect(opening).toMatchObject({
        purchase,
        grants: [{ ruleId: detail.ruleId, points }],
        offsets: [],
      });
      const grant = opening?.grants[0];
      if (!grant) throw new Error('Missing frozen purchase grant');
      const lookup = reversalLookup(f.facts.query, grant);

      runWithContext(owner, () => {
        expect(first.rewards.myPurchaseStatement(orderId)).toStrictEqual(credited);
        expect(first.rewards.myPurchaseCompensationReceipt(orderId)).toBeNull();
      });
      // Even confirmed reversal evidence cannot manufacture a missing journal offset.
      await expect(lookup(first.rewards)).resolves.toBeNull();
      const refundWorker = f.restart();
      await expect(refundWorker.consumer.handlePurchase(refund)).resolves.toBeUndefined();
      await refundWorker.consumer.stop();
      const committed = first.store.readPurchases(organizationId);
      const receipt = await lookup(first.rewards);
      expect(receipt).toStrictEqual({
        ...offset,
        status: 'COMPENSATED',
        receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/),
        lines: [{ ...offset, lineRef: expect.stringMatching(/^[a-f0-9]{64}$/) }],
      });

      const replay = f.withStatements();
      const save = jest.spyOn(replay.store, 'savePurchase');
      await expect(replay.consumer.handlePurchase(refund)).resolves.toBe('SKIPPED');
      await expect(replay.consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
      expect(f.restored().checkpointTenant({ organizationId })?.postings).toMatchObject([
        { purchase, grants: [grant], offsets: [{ grantId: grant.id, points: String(-points) }] },
      ]);
      for (const rewards of [first.rewards, replay.rewards]) {
        runWithContext(owner, () => {
          expect(rewards.myPurchaseStatement(orderId)).toStrictEqual(offset);
          expect(rewards.myPurchaseCompensationReceipt(orderId)).toStrictEqual(receipt);
        });
      }
      for (const mismatch of [
        { organizationId: otherTenant },
        { userId: otherUser },
        { reversalId: rows[1].reversalId },
        { grantId: `RWD_${'3'.repeat(26)}` },
        { grantCount: 2 },
        { fullyReversed: false },
        { hasPendingCase: true },
        { points: points + 1 },
      ]) {
        await expect(lookup(replay.rewards, mismatch)).resolves.toBeNull();
      }
      const stranger = { ...owner, userId: otherUser };
      await expect(lookup(replay.rewards, {}, stranger)).resolves.toBeNull();
      expect(
        runWithContext(stranger, () => replay.rewards.myPurchaseStatement(orderId)),
      ).toBeNull();
      const calls = f.facts.query.mock.calls.length;
      for (const { reader, code } of [
        { reader: { ...owner, organizationId: otherTenant }, code: ERROR_CODES.FORBIDDEN },
        { reader: { ...owner, roles: [] }, code: ERROR_CODES.INSUFFICIENT_ROLE },
      ]) {
        runWithContext(reader, () => {
          const denied = expect.objectContaining({ code });
          expect(() => replay.rewards.myPurchaseStatement(orderId)).toThrow(denied);
          expect(() => replay.rewards.myPurchaseCompensationReceiptByReversal(reversalId)).toThrow(
            denied,
          );
        });
      }
      expect(f.facts.query).toHaveBeenCalledTimes(calls);
      await expect(lookup(replay.rewards)).resolves.toStrictEqual(receipt);
      expect(save).not.toHaveBeenCalled();
      expect(replay.store.readPurchases(organizationId)).toBe(committed);
    }));

  it('restarts after failed writes and lost replies with one frozen grant and one offset', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      await expect(consumer.handlePurchase(sibling)).resolves.toBeUndefined();
      const before = store.readPurchases(organizationId);
      f.resolveSettlement.mockClear();
      f.readFixture.mockClear();
      await f.interrupt(completed, false);
      expect(store.readPurchases(organizationId)).toBe(before);
      await f.interrupt(completed, true);
      const grant = f.restored();
      expect(runWithContext(owner, () => grant.myStatement(orderId))).toEqual(credited);
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');

      const afterGrant = store.readPurchases(organizationId);
      await f.interrupt(refund, false);
      expect(store.readPurchases(organizationId)).toBe(afterGrant);
      expect(runWithContext(owner, () => grant.myCompensationReceipt(orderId))).toBeNull();
      await f.interrupt(refund, true);
      const saved = f.restored();
      const receipt = runWithContext(owner, () => saved.myCompensationReceipt(orderId));
      expect(receipt).toMatchObject({ ...offset, status: 'COMPENSATED', lines: [offset] });
      const committed = store.readPurchases(organizationId);
      await expect(f.restart().consumer.handlePurchase(refund)).resolves.toBe('SKIPPED');
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
      expect(store.readPurchases(organizationId)).toBe(committed);
      const replay = f.restored();
      const postings = replay.checkpointTenant({ organizationId })?.postings;
      expect(
        postings?.map((row) => [row.purchase.orderId, row.grants.length, row.offsets.length]),
      ).toEqual([
        [rows[1].purchase.orderId, 1, 0],
        [orderId, 1, 1],
      ]);
      expect(runWithContext(owner, () => replay.myStatement(orderId))).toEqual(offset);
      expect(runWithContext(owner, () => replay.myStatement(rows[1].purchase.orderId))).toEqual(
        credited,
      );
      expect(runWithContext(owner, () => replay.myCompensationReceipt(orderId))).toEqual(receipt);
      for (const stranger of [
        { ...owner, userId: 'USR-OTHER' },
        { ...owner, organizationId: otherTenant },
      ]) {
        expect(runWithContext(stranger, () => replay.myStatement(orderId))).toBeNull();
        expect(runWithContext(stranger, () => replay.myCompensationReceipt(orderId))).toBeNull();
      }
      expect(f.resolveSettlement.mock.calls).toEqual(Array(4).fill([organizationId, settlementId]));
      expect(f.readFixture.mock.calls.map(([scope]) => scope.orderId)).toEqual([
        orderId,
        orderId,
        orderId,
      ]);
      for (const [, { values }] of f.facts.query.mock.calls) {
        expect(values).toContain(organizationId);
        expect(values).not.toContain(rows[1].purchase.orderId);
      }
      expectNoExternalWrites(f);
    }));

  it('rejects foreign tenants, untrusted callers and malformed records before any lookup', async () => {
    const f = fixture(directory);
    const { consumer, store } = f.restart();
    const read = jest.spyOn(store, 'read');
    await expect(consumer.handlePurchase(completed)).rejects.toMatchObject(unconfirmed);
    for (const caller of [
      owner,
      { ...system, roles: [] },
      { ...system, callerService: 'asset-service' },
      { ...system, organizationId: otherTenant },
    ]) {
      await runWithContext(caller, async () => {
        await expect(consumer.handlePurchase(completed)).rejects.toMatchObject(unconfirmed);
        await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(unconfirmed);
      });
    }
    await runWithContext(system, async () => {
      for (const signal of [
        { ...completed, partitionKey: privateValue },
        { ...refund, payload: { ...refund.payload, orderId } },
        { ...refund, aggregateId: rows[1].reversalId },
      ]) {
        await expect(consumer.handlePurchase(signal)).rejects.toMatchObject({
          reason: DLQ_REASONS.VALIDATION_FAILED,
          message: 'Invalid purchase delivery',
        });
      }
      const profile = fixtureEnv.RASTA_PROVINCE_PROFILE;
      for (const config of [
        { ...fixtureEnv, NODE_ENV: 'production' as const },
        { ...fixtureEnv, RASTA_PROVINCE_PROFILE: { ...profile, modules: ['rewards'] as const } },
        { ...fixtureEnv, RASTA_PROVINCE_PROFILE: { ...profile, modules: ['parts'] as const } },
      ]) {
        const disabled = f.restart(config);
        const readPurchases = jest.spyOn(disabled.store, 'readPurchases');
        await expect(disabled.consumer.handlePurchase(completed)).rejects.toMatchObject(
          uncommitted,
        );
        expect(disabled.journal.restorePurchases({ organizationId }, f.facts.db)).toBeNull();
        expect(readPurchases).not.toHaveBeenCalled();
        expect(disabled.store.readPurchases(organizationId)).toBeNull();
        expect(disabled.rewards.purchasePostingAvailable).toBe(false);
        expect(() =>
          runWithContext(owner, () => disabled.rewards.myPurchaseStatement(orderId)),
        ).toThrow(forbidden);
      }
    });
    expect(read).not.toHaveBeenCalled();
    expect(f.resolveSettlement).not.toHaveBeenCalled();
    expect(f.facts.query).not.toHaveBeenCalled();
  });

  it('requires the complete owner claim, fails closed on outages and retries only the target', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      const source = await f.facts.purchaseFixture.resolveSettlement(organizationId, settlementId);
      if (!source) throw new Error('Missing synthetic settlement');
      f.resolveSettlement
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...source, organizationId: otherTenant })
        .mockResolvedValueOnce({
          ...source,
          claim: { ...completed.payload.payload, payeeOrganizationId: otherTenant },
        })
        .mockRejectedValueOnce(new Error(privateValue));
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject(unconfirmed);
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject(unconfirmed);
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject(unconfirmed);
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject({
        code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
      });
      expect(f.readFixture).not.toHaveBeenCalled();
      f.readFixture.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error(privateValue));
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject(unconfirmed);
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject({
        code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
      });
      expect(store.readPurchases(organizationId)).toBeNull();
      await expect(consumer.handlePurchase(completed)).resolves.toBeUndefined();
      f.restored();
      const before = store.readPurchases(organizationId);
      f.facts.query
        .mockResolvedValueOnce([
          { orderId, settlementId, reversalId: rows[1].reversalId, status: 'APPLIED' },
        ])
        .mockResolvedValueOnce([
          { orderId, settlementId: rows[1].purchase.settlementId, reversalId, status: 'APPLIED' },
        ])
        .mockRejectedValueOnce(new Error(privateValue));
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(unconfirmed);
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(unconfirmed);
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject({
        code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
      });
      expect(store.readPurchases(organizationId)).toBe(before);
      await expect(f.restart().consumer.handlePurchase(refund)).resolves.toBeUndefined();
      const restored = f.restored();
      expect(runWithContext(owner, () => restored.myStatement(orderId))).toEqual(offset);
    }));

  it('refuses another beneficiary’s frozen evidence even for the correct settlement', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store, rewards } = f.withStatements();
      const frozen = await f.facts.purchaseFixture.readFixture(purchase, completed.payload.payload);
      if (!frozen?.decision.eligible) throw new Error('Missing synthetic award');
      f.readFixture.mockResolvedValueOnce({
        ...frozen,
        decision: { ...frozen.decision, userId: otherUser },
      });
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject(unconfirmed);
      expect(store.readPurchases(organizationId)).toBeNull();
      await expect(consumer.handlePurchase(sibling)).resolves.toBeUndefined();
      runWithContext(owner, () => {
        expect(rewards.myPurchaseStatement(orderId)).toBeNull();
        expect(rewards.myPurchaseStatement(rows[1].purchase.orderId)).toStrictEqual(credited);
      });
    }));

  it('rejects a foreign reversal snapshot and retries a failed clearance lookup', () =>
    runWithContext(system, async () => {
      const facts = missedAwards();
      const clearance = jest.spyOn(facts.purchaseFixture, 'readReversal');
      clearance
        .mockReturnValueOnce({
          ...purchase,
          organizationId: otherTenant,
          status: 'SETTLED',
          cases: [],
          fullyReversed: false,
        })
        .mockImplementationOnce(() => {
          throw new Error(privateValue);
        });
      const { consumer, store } = fixture(directory, facts).restart();
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject(unconfirmed);
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject({
        code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
      });
      expect(store.readPurchases(organizationId)).toBeNull();
      await expect(consumer.handlePurchase(completed)).resolves.toBeUndefined();
    }));

  it('distinguishes an outage from missing grant evidence without a provisional offset', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      await consumer.handlePurchase(completed);
      f.restored();
      const before = store.readPurchases(organizationId);
      const applied = [{ orderId, settlementId, reversalId, status: 'APPLIED' }];
      f.facts.query
        .mockResolvedValueOnce(applied)
        .mockResolvedValueOnce(applied)
        .mockRejectedValueOnce(new Error(privateValue));
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject({
        code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
      });
      f.facts.query
        .mockResolvedValueOnce(applied)
        .mockResolvedValueOnce(applied)
        .mockResolvedValueOnce([]);
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(unconfirmed);
      expect(store.readPurchases(organizationId)).toBe(before);
      await expect(f.restart().consumer.handlePurchase(refund)).resolves.toBeUndefined();
    }));

  it('persists no-rule evidence without evaluating or enabling awards', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      f.readFixture.mockResolvedValue({
        settlementId,
        decision: { eligible: false, reason: 'NO_ELIGIBLE_RULE' },
        evaluation: {
          organizationId,
          triggerEvent: 'ORDER_COMPLETED',
          sourceReference: orderId,
          origin: 'EVENT',
          outcome: 'NO_RULE',
          subjectUserId: purchase.userId,
          ruleIds: [],
        },
        details: [],
      });
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
      const { consumer, store, rewards } = f.withStatements();
      const save = jest.spyOn(store, 'savePurchase');
      await expect(consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
      expect(save).not.toHaveBeenCalled();
      const saved = f.restored();
      expect(saved.checkpointTenant({ organizationId })).toMatchObject({
        postings: [],
        excluded: [{ purchase, status: 'NO_ELIGIBLE_RULE' }],
      });
      expect(runWithContext(owner, () => saved.myStatement(orderId))).toBeNull();
      runWithContext(owner, () => {
        expect(rewards.myPurchaseStatement(orderId)).toBeNull();
        expect(rewards.myPurchaseCompensationReceipt(orderId)).toBeNull();
      });
    }));

  it('leaves a delayed duplicate unacknowledged when a refund commits first', () =>
    runWithContext(system, async () => {
      const current = fixture(directory);
      await current.restart().consumer.handlePurchase(completed);
      expect(current.restored().checkpoint(purchase)?.offsets).toEqual([]);
      // This reader still has the pre-refund settlement and clearance.
      const delayed = fixture(directory);
      const { consumer, store } = delayed.restart();
      const save = jest.spyOn(store, 'savePurchase');
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      delayed.resolveSettlement.mockImplementationOnce(async (...args) => {
        const earlier = await delayed.facts.purchaseFixture.resolveSettlement(...args);
        await held;
        return earlier;
      });
      const replay = consumer.handlePurchase(completed);
      expect(delayed.resolveSettlement).toHaveBeenCalledTimes(1);
      await expect(current.restart().consumer.handlePurchase(refund)).resolves.toBeUndefined();
      const committed = store.readPurchases(organizationId);
      release();
      await expect(replay).rejects.toMatchObject(uncommitted);
      expect(save).not.toHaveBeenCalled();

      const retry = current.restart();
      const write = jest.spyOn(retry.store, 'savePurchase');
      await expect(retry.consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
      await expect(retry.consumer.handlePurchase(refund)).resolves.toBe('SKIPPED');
      expect(write).not.toHaveBeenCalled();
      expect(store.readPurchases(organizationId)).toBe(committed);
      const saved = current.restored();
      expect(saved.checkpointTenant({ organizationId })?.postings).toMatchObject([
        { purchase, offsets: [{ points: String(-points) }] },
      ]);
      expect(runWithContext(owner, () => saved.myStatement(orderId))).toEqual(offset);
    }));

  it('refuses an unchanged purchase checkpoint after the worker loses ownership', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, journal, store } = f.restart();
      await consumer.handlePurchase(completed);
      const worker = new WorkerBoundary(jest.fn());
      const save = jest.spyOn(store, 'savePurchase');
      const source = f.facts.purchaseFixture;
      f.readFixture.mockImplementationOnce(async (...args) => {
        const earlier = await source.readFixture(...args);
        worker.abandon();
        return earlier;
      });
      await expect(
        worker.run(() =>
          journal.dispatchPurchase(completed, { ...source, readFixture: f.readFixture }),
        ),
      ).resolves.toBeNull();
      expect(worker.abandoned).toBe(true);
      expect(save).not.toHaveBeenCalled();
    }));

  it('preserves a concurrent sibling and leaves pending recovery in control', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      f.readFixture.mockImplementationOnce(async (...args) => {
        await f.restart().consumer.handlePurchase(sibling);
        return f.facts.purchaseFixture.readFixture(...args);
      });
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject(uncommitted);
      const winner = f.restored().checkpointTenant({ organizationId });
      expect(winner?.postings.map((row) => row.purchase.orderId)).toEqual([
        rows[1].purchase.orderId,
      ]);
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBeUndefined();
      const before = store.readPurchases(organizationId);
      expect(store.create(organizationId, privateValue)).toBe(true);
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      expect(f.facts.query).not.toHaveBeenCalled();
      expect(store.read(organizationId)).toBe(privateValue);
      expect(store.readPurchases(organizationId)).toBe(before);
    }));

  it('retries on a concurrent insurance write without rechecking or replacing that award', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      const { readIssuance } = f.facts;
      f.raceInsurancePosting();
      await expect(consumer.handlePurchase(completed)).rejects.toMatchObject(uncommitted);
      const saved = store.readIssuances(organizationId);
      expect(saved).not.toBeNull();
      expect(store.readPurchases(organizationId)).toBeNull();
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBeUndefined();
      f.restored();
      await expect(f.restart().consumer.handlePurchase(refund)).resolves.toBeUndefined();
      expect(store.readIssuances(organizationId)).toBe(saved);
      expect(readIssuance).toHaveBeenCalledTimes(1);
    }));

  it.each([true, false])(
    'compares the insurance history on purchase replay only when enabled (insurance %s)',
    (insurance) =>
      runWithContext(system, async () => {
        const f = fixture(directory);
        const profile = fixtureEnv.RASTA_PROVINCE_PROFILE;
        const { consumer, store } = f.restart({
          ...fixtureEnv,
          RASTA_PROVINCE_PROFILE: insurance
            ? profile
            : { ...profile, modules: ['parts', 'rewards'] },
        });
        await consumer.handlePurchase(completed);
        const before = store.readPurchases(organizationId);
        const save = jest.spyOn(store, 'savePurchase');
        f.raceInsurancePosting();
        const duplicate = consumer.handlePurchase(completed);
        if (insurance) await expect(duplicate).rejects.toMatchObject(uncommitted);
        else await expect(duplicate).resolves.toBe('SKIPPED');
        const saved = store.readIssuances(organizationId);
        expect(saved).toEqual(expect.any(String));
        await expect(consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
        expect(save).not.toHaveBeenCalled();
        expect(store.readPurchases(organizationId)).toBe(before);
        expect(store.readIssuances(organizationId)).toBe(saved);
        expect(f.facts.readIssuance).toHaveBeenCalledTimes(1);
      }),
  );

  it('abandons an in-flight owner lookup on shutdown before any commit', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const { consumer, store } = f.restart();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.resolveSettlement.mockImplementationOnce(async (...args) => {
        await held;
        return f.facts.purchaseFixture.resolveSettlement(...args);
      });
      const delivery = consumer.handlePurchase(completed);
      expect(f.resolveSettlement).toHaveBeenCalledTimes(1);
      await consumer.stop({ deadlineAt: 0 });
      release();
      await expect(delivery).rejects.toBeInstanceOf(WorkerAbandonedError);
      expect(store.readPurchases(organizationId)).toBeNull();
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBeUndefined();
    }));

  it('rejects a stale settlement writer without blocking a sibling after an early refund', () =>
    runWithContext(system, async () => {
      const f = fixture(
        directory,
        missedAwards(undefined, undefined, { grants: [], details: [detail] }),
      );
      const read = f.facts.purchaseFixture.readReversal;
      const stale = read(purchase);
      expect(stale?.status).toBe('SETTLED');
      jest
        .spyOn(f.facts.purchaseFixture, 'readReversal')
        .mockImplementation((scope) => (scope.orderId === orderId ? stale : read(scope)));
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.resolveSettlement.mockImplementationOnce(async (...args) => {
        const source = await f.facts.purchaseFixture.resolveSettlement(...args);
        await held;
        return source;
      });
      const staleWorker = f.restart();
      const staleWrite = jest.spyOn(staleWorker.store, 'savePurchase');
      const delayed = staleWorker.consumer.handlePurchase(completed);
      const winner = f.restart();
      await Promise.all([
        expect(winner.consumer.handlePurchase(refund).finally(release)).rejects.toMatchObject(
          uncommitted,
        ),
        expect(delayed).rejects.toMatchObject(uncommitted),
      ]);
      expect(staleWrite).toHaveReturnedWith(false);
      const before = winner.store.readRefunds?.(organizationId);
      expect(before).toEqual(expect.any(String));
      expect(winner.store.readPurchases(organizationId)).toBeNull();
      const retry = f.restart();
      const save = jest.spyOn(retry.store, 'saveRefunds');
      await expect(retry.consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      expect(save).not.toHaveBeenCalled();
      await expect(f.restart().consumer.handlePurchase(sibling)).resolves.toBeUndefined();
      expect(winner.store.readRefunds?.(organizationId)).toBe(before);
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
      expect(winner.store.readRefunds?.(organizationId)).toBeNull();
      const saved = f.restored();
      expect(saved.checkpointTenant({ organizationId })).toMatchObject({
        postings: [{ purchase: rows[1].purchase }],
        excluded: [{ purchase, status: 'REVERSED_BEFORE_AWARD' }],
      });
      expect(runWithContext(owner, () => saved.myStatement(orderId))).toBeNull();
    }));

  it('replaces only the matching refund when two settlements arrive in reverse order', () =>
    runWithContext(system, async () => {
      const source = fixture(
        directory,
        missedAwards(undefined, undefined, { grants: [], details: [detail] }),
      );
      const other = rows[1];
      const siblingRefund = {
        ...refund,
        eventId: sibling.payload.eventId,
        streamKey: sibling.payload.streamKey,
        aggregateId: other.reversalId,
        payload: { reversalId: other.reversalId, status: 'APPLIED' },
      };
      const { consumer, store } = source.restart();
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      const first = store.readRefunds?.(organizationId);
      expect(first).toEqual(expect.any(String));
      await expect(source.restart().consumer.handlePurchase(siblingRefund)).rejects.toMatchObject(
        uncommitted,
      );
      expect(store.readRefunds?.(organizationId)).not.toBe(first);

      // Both owner projections still say SETTLED on this fresh worker.
      const cold = fixture(directory);
      await expect(cold.restart().consumer.handlePurchase(sibling)).resolves.toBe('SKIPPED');
      expect(store.readRefunds?.(organizationId)).toBe(first);
      await expect(cold.restart().consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
      expect(store.readRefunds?.(organizationId)).toBeNull();
      expect(cold.restored().checkpointTenant({ organizationId })).toMatchObject({
        postings: [],
        excluded: [
          { purchase: other.purchase, status: 'REVERSED_BEFORE_AWARD' },
          { purchase, status: 'REVERSED_BEFORE_AWARD' },
        ],
      });
    }));

  it('rejects a changed order or settlement while the verified refund is the only evidence', () =>
    runWithContext(system, async () => {
      const f = fixture(
        directory,
        missedAwards(undefined, undefined, { grants: [], details: [detail] }),
      );
      const { consumer, store } = f.restart();
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      const before = store.readRefunds?.(organizationId);
      expect(before).toEqual(expect.any(String));
      // Even if both current projections agree, they cannot rebind the saved pair.
      f.readFixture.mockImplementation(async (scope, claim) => {
        const evidence = await f.facts.purchaseFixture.readFixture(scope, claim);
        return evidence && claim ? { ...evidence, settlementId: claim.settlementId } : null;
      });
      for (const [signal, changedOrder] of [
        [completed, rows[1].purchase.orderId],
        [sibling, orderId],
      ] as const) {
        const id = signal.payload.payload.settlementId;
        const source = await f.facts.purchaseFixture.resolveSettlement(organizationId, id);
        if (!source) throw new Error('Missing synthetic settlement');
        f.resolveSettlement.mockResolvedValueOnce({ ...source, orderId: changedOrder });
        await expect(f.restart().consumer.handlePurchase(signal)).rejects.toMatchObject(
          unconfirmed,
        );
        expect(f.readFixture).not.toHaveBeenCalled();
        expect(store.readRefunds?.(organizationId)).toBe(before);
        expect(store.readPurchases(organizationId)).toBeNull();
      }
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
    }));

  it('keeps a missing original grant unresolved across cold starts even if clearance is stale', () =>
    runWithContext(system, async () => {
      const grant = { id: `RWD_${'5'.repeat(26)}`, ruleId: detail.ruleId, points };
      const f = fixture(
        directory,
        missedAwards(undefined, undefined, { grants: [grant], details: [detail] }),
      );
      const stale = f.facts.purchaseFixture.readReversal(purchase);
      expect(stale?.status).toBe('SETTLED');
      jest.spyOn(f.facts.purchaseFixture, 'readReversal').mockReturnValue(stale);
      const { consumer, store } = f.restart();
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      const before = store.readRefunds?.(organizationId);
      expect(before).toEqual(expect.any(String));
      for (const signal of [completed, refund, completed]) {
        await expect(f.restart().consumer.handlePurchase(signal)).rejects.toMatchObject(
          uncommitted,
        );
        expect(store.readRefunds?.(organizationId)).toBe(before);
        expect(store.readPurchases(organizationId)).toBeNull();
      }
    }));

  it('retries an interrupted refund write and refuses unreadable or foreign holds', () =>
    runWithContext(system, async () => {
      const f = fixture(
        directory,
        missedAwards(undefined, undefined, { grants: [], details: [detail] }),
      );
      const { store, consumer } = f.restart();
      jest.spyOn(store, 'saveRefunds').mockImplementationOnce(() => {
        throw new Error(privateValue);
      });
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      expect(store.readRefunds?.(organizationId)).toBeNull();
      await expect(f.restart().consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      const held = store.readRefunds?.(organizationId);
      expect(held).toEqual(expect.any(String));

      const unreadable = f.restart();
      jest.spyOn(unreadable.store, 'readRefunds').mockReturnValueOnce(undefined);
      await expect(unreadable.consumer.handlePurchase(completed)).rejects.toMatchObject(
        uncommitted,
      );
      const foreign = f.restart({
        ...fixtureEnv,
        RASTA_PROVINCE_PROFILE: { ...fixtureEnv.RASTA_PROVINCE_PROFILE, provinceId: 'other' },
      });
      await expect(foreign.consumer.handlePurchase(completed)).rejects.toMatchObject(uncommitted);
      expect(f.resolveSettlement).not.toHaveBeenCalled();
      expect(store.readRefunds?.(organizationId)).toBe(held);
      expect(store.readPurchases(organizationId)).toBeNull();
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
    }));

  it('keeps an early refund tenant-private when recovery claims a late settlement', () =>
    runWithContext(system, async () => {
      const f = fixture(
        directory,
        missedAwards(undefined, undefined, { grants: [], details: [detail] }),
      );
      await expect(f.restart().consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      const { journal, store } = f.restart();
      const held = store.readRefunds?.(organizationId);
      if (!held) throw new Error('Missing verified refund');
      runWithContext({ ...system, organizationId: otherTenant }, () => {
        expect(store.readRefunds?.(organizationId)).toBeUndefined();
        expect(store.saveRefunds?.(organizationId, () => held)).toBe(false);
        expect(store.readRefunds?.(otherTenant)).toBeNull();
      });
      expect(store.readRefunds?.(organizationId)).toBe(held);
      const fresh = missedAwards();
      expect(fresh.purchaseFixture.readReversal(purchase)?.status).toBe('SETTLED');
      expect(journal.stage({ organizationId, purchases: [completed], issuances: [] }, asOf)).toBe(
        true,
      );
      await expect(
        f.restart().journal.resume({ organizationId }, fresh.recovery),
      ).resolves.toMatchObject({
        acknowledged: true,
      });
      expect(store.readRefunds?.(organizationId)).toBeNull();
      const saved = f.restored();
      expect(saved.checkpointTenant({ organizationId })).toMatchObject({
        postings: [],
        excluded: [{ purchase, status: 'REVERSED_BEFORE_AWARD' }],
      });
      expect(runWithContext(owner, () => saved.myStatement(orderId))).toBeNull();
    }));

  it('retries an early refund until the verified non-award survives restart', () =>
    runWithContext(system, async () => {
      const f = fixture(
        directory,
        missedAwards(undefined, undefined, { grants: [], details: [detail] }),
      );
      const { consumer, store } = f.restart();
      await consumer.handlePurchase(sibling);
      const before = store.readPurchases(organizationId);
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      expect(store.readPurchases(organizationId)).toBe(before);
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
      await expect(f.restart().consumer.handlePurchase(refund)).resolves.toBe('SKIPPED');
      const saved = f.restored();
      expect(saved.checkpointTenant({ organizationId })?.excluded).toMatchObject([
        { purchase, status: 'REVERSED_BEFORE_AWARD' },
      ]);
      expect(runWithContext(owner, () => saved.myStatement(orderId))).toBeNull();
    }));

  it('keeps the original credit until the owner confirms the full split refund', () =>
    runWithContext(system, async () => {
      const partial = new Set([orderId]);
      const f = fixture(directory, missedAwards(partial));
      const { consumer, store } = f.restart();
      await consumer.handlePurchase(completed);
      const before = f.restored().checkpoint(purchase);
      await expect(consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      const pending = f.restored();
      expect(pending.checkpoint(purchase)).toStrictEqual({
        ...before,
        partialRefunds: [{ reversalId, receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/) }],
      });
      const observed = store.readPurchases(organizationId);
      await expect(f.restart().consumer.handlePurchase(refund)).rejects.toMatchObject(uncommitted);
      expect(store.readPurchases(organizationId)).toBe(observed);
      expect(runWithContext(owner, () => pending.myStatement(orderId))).toEqual(credited);
      expect(runWithContext(owner, () => pending.myCompensationReceipt(orderId))).toBeNull();
      const recover = () =>
        recoverPostedPurchaseReversal(f.restart().journal, f.postedOwner, purchase);
      await expect(recover()).resolves.toBeNull();
      partial.clear();
      await expect(f.restart().consumer.handlePurchase(refund)).resolves.toBeUndefined();
      const saved = f.restored();
      expect(saved.checkpoint(purchase)?.partialRefunds).toStrictEqual(
        pending.checkpoint(purchase)?.partialRefunds,
      );
      expect(runWithContext(owner, () => saved.myStatement(orderId))).toEqual(offset);
      await expect(recover()).resolves.toStrictEqual({
        status: 'REPLAY',
        compensatedGrants: 0,
        receiptRef: saved.checkpoint(purchase)?.compensationRef,
        compensationPoints: offset.compensationPoints,
      });
    }));

  it.each(['refund', 'completion'])(
    'reconciles a stale partial refund when the %s commits first across restarts',
    (first) =>
      runWithContext(system, async () => {
        const partial = new Set([orderId]);
        const eventId = '4'.repeat(26);
        const finalId = `SRV_${eventId}`;
        const finalRefund = {
          ...refund,
          eventId,
          aggregateId: finalId,
          payload: { ...refund.payload, reversalId: finalId },
        };
        const cases = [rows[0], { ...rows[0], reversalId: finalId }];
        const f = fixture(directory, missedAwards(partial, cases));
        const initial = f.withStatements();
        await initial.consumer.handlePurchase(completed);
        await initial.consumer.stop();
        const grant = f.restored().checkpoint(purchase)?.grants[0];
        if (!grant) throw new Error('Missing frozen purchase grant');
        await expect(f.restart().consumer.handlePurchase(refund)).rejects.toMatchObject(
          uncommitted,
        );
        const opening = initial.store.readPurchases(organizationId);
        const partialRefunds = f.restored().checkpoint(purchase)?.partialRefunds;
        expect(partialRefunds).toStrictEqual([
          { reversalId, receiptRef: expect.stringMatching(/^[a-f0-9]{64}$/) },
        ]);
        const stale = f.facts.purchaseFixture.readReversal(purchase);
        expect(stale?.status).toBe('PARTIALLY_REVERSED');
        jest.spyOn(f.facts.purchaseFixture, 'readReversal').mockReturnValue(stale);
        await expect(f.restart().consumer.handlePurchase(completed)).rejects.toMatchObject(
          uncommitted,
        );
        expect(initial.store.readPurchases(organizationId)).toBe(opening);
        runWithContext(owner, () => {
          expect(initial.rewards.myPurchaseStatement(orderId)).toStrictEqual(credited);
          expect(initial.rewards.myPurchaseCompensationReceipt(orderId)).toBeNull();
        });

        // Both workers start from the credit. Only the aggregate now shows full coverage.
        partial.clear();
        const refundFirst = first === 'refund';
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        if (refundFirst) {
          f.resolveSettlement.mockImplementationOnce(async (...args) => {
            const source = await f.facts.purchaseFixture.resolveSettlement(...args);
            await held;
            return source;
          });
        } else {
          f.facts.query.mockImplementationOnce(async () => {
            await held;
            return [{ orderId, settlementId, reversalId: finalId, status: 'APPLIED' }];
          });
        }
        const staleWorker = f.restart();
        const staleWrite = jest.spyOn(staleWorker.store, 'savePurchase');
        const delayed = staleWorker.consumer.handlePurchase(refundFirst ? completed : finalRefund);
        const winner = f.restart().consumer.handlePurchase(refundFirst ? finalRefund : completed);
        await Promise.all([
          expect(winner.finally(release)).resolves.toBe(refundFirst ? undefined : 'SKIPPED'),
          expect(delayed).rejects.toMatchObject(uncommitted),
        ]);
        expect(staleWrite).toHaveBeenCalledTimes(1);
        expect(staleWrite).toHaveReturnedWith(false);
        const committed = initial.store.readPurchases(organizationId);
        expect(committed).not.toBe(opening);
        const retry = f.withStatements();
        const save = jest.spyOn(retry.store, 'savePurchase');
        for (const signal of [completed, finalRefund, refund]) {
          await expect(retry.consumer.handlePurchase(signal)).resolves.toBe('SKIPPED');
        }
        expect(save).not.toHaveBeenCalled();
        expect(f.readFixture).toHaveBeenCalledTimes(1);
        expect(initial.store.readPurchases(organizationId)).toBe(committed);
        expect(f.restored().checkpointTenant({ organizationId })?.postings).toMatchObject([
          {
            purchase,
            grants: [grant],
            partialRefunds,
            offsets: [{ grantId: grant.id, points: String(-points) }],
          },
        ]);

        const other = rows[1].purchase.orderId;
        const applied = receiptEvidence(grant);
        await runWithContext(owner, async () => {
          const receipt = initial.rewards.myPurchaseCompensationReceipt(orderId);
          expect(receipt).toMatchObject({ ...offset, status: 'COMPENSATED' });
          for (const rewards of [initial.rewards, retry.rewards]) {
            expect(rewards.myPurchaseStatement(orderId)).toStrictEqual(offset);
            expect(rewards.myPurchaseStatements([other, orderId])).toStrictEqual([
              { orderId: other, statement: null },
              { orderId, statement: offset },
            ]);
            expect(rewards.myPurchaseCompensationReceipts([orderId, other])).toStrictEqual([
              { orderId, receipt },
              { orderId: other, receipt: null },
            ]);
            f.facts.query
              .mockResolvedValueOnce([{ ...applied, reversalId: finalId }])
              .mockResolvedValueOnce([applied]);
            await expect(
              rewards.myPurchaseCompensationReceiptsByReversal([finalId, reversalId]),
            ).resolves.toStrictEqual([{ receipt }, { receipt }]);
          }
        });
      }),
  );

  it('keeps a posted order isolated from foreign, disabled and inconsistent replays', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const initial = f.withStatements();
      await initial.consumer.handlePurchase(completed);
      const opening = initial.store.readPurchases(organizationId);
      const disabled = f.restart({
        ...fixtureEnv,
        RASTA_PROVINCE_PROFILE: { ...fixtureEnv.RASTA_PROVINCE_PROFILE, modules: ['parts'] },
      });
      const foreign = f.restart();
      for (const signal of [completed, refund]) {
        await runWithContext({ ...system, organizationId: otherTenant }, async () => {
          await expect(foreign.consumer.handlePurchase(signal)).rejects.toMatchObject(unconfirmed);
        });
        await expect(disabled.consumer.handlePurchase(signal)).rejects.toMatchObject(uncommitted);
      }
      expect(f.resolveSettlement).toHaveBeenCalledTimes(1);
      const partial = {
        ...purchase,
        status: 'PARTIALLY_REVERSED',
        cases: ['APPLIED'],
        fullyReversed: false,
      } as const;
      const clearance = jest.spyOn(f.facts.purchaseFixture, 'readReversal');
      for (const invalid of [
        { ...partial, userId: otherUser },
        { ...partial, organizationId: otherTenant },
        { ...partial, cases: [] },
        { ...partial, fullyReversed: true },
      ]) {
        clearance.mockReturnValueOnce(invalid);
        await expect(f.restart().consumer.handlePurchase(completed)).rejects.toMatchObject(
          unconfirmed,
        );
      }
      expect(f.facts.query).not.toHaveBeenCalled();
      expect(f.readFixture).toHaveBeenCalledTimes(1);
      expect(initial.store.readPurchases(organizationId)).toBe(opening);
      runWithContext({ ...owner, userId: otherUser }, () => {
        expect(initial.rewards.myPurchaseStatements([orderId])).toStrictEqual([
          { orderId, statement: null },
        ]);
      });
      runWithContext({ ...owner, organizationId: otherTenant }, () => {
        expect(() => initial.rewards.myPurchaseStatements([orderId])).toThrow(forbidden);
      });
      runWithContext(owner, () => {
        expect(() => disabled.rewards.myPurchaseStatements([orderId])).toThrow(forbidden);
        expect(initial.rewards.myPurchaseStatement(orderId)).toStrictEqual(credited);
      });
    }));

  it('rechecks a durable offset when a restarted worker still sees a settled purchase', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      const clear = f.facts.purchaseFixture.readReversal(purchase);
      const initial = f.withStatements();
      await initial.consumer.handlePurchase(completed);
      f.restored();
      await f.restart().consumer.handlePurchase(refund);
      const committed = initial.store.readPurchases(organizationId);
      jest.spyOn(f.facts.purchaseFixture, 'readReversal').mockReturnValue(clear);
      const replay = () => f.restart().consumer.handlePurchase(completed);
      f.facts.query.mockRejectedValueOnce(new Error(privateValue));
      await expect(replay()).rejects.toMatchObject({ code: ERROR_CODES.UPSTREAM_UNAVAILABLE });
      f.facts.query
        .mockResolvedValueOnce([{ reversalId, grossMinor: 100n }])
        .mockResolvedValueOnce([
          { orderId, settlementId: rows[1].purchase.settlementId, reversalId, status: 'APPLIED' },
        ]);
      await expect(replay()).rejects.toMatchObject(unconfirmed);
      expect(initial.store.readPurchases(organizationId)).toBe(committed);
      await expect(replay()).resolves.toBe('SKIPPED');
      expect(f.readFixture).toHaveBeenCalledTimes(1);
      expect(initial.store.readPurchases(organizationId)).toBe(committed);
      expect(
        runWithContext(owner, () => initial.rewards.myPurchaseStatement(orderId)),
      ).toStrictEqual(offset);
    }));

  it('saves an offset discovered on late completion after a failed refund write', () =>
    runWithContext(system, async () => {
      const f = fixture(directory);
      await f.restart().consumer.handlePurchase(completed);
      f.restored();
      await f.interrupt(refund, false);
      await expect(f.restart().consumer.handlePurchase(completed)).resolves.toBe('SKIPPED');
      const saved = f.restored();
      expect(runWithContext(owner, () => saved.myStatement(orderId))).toEqual(offset);
      await expect(f.restart().consumer.handlePurchase(refund)).resolves.toBe('SKIPPED');
    }));
});
