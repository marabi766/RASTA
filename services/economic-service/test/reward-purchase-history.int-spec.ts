import { rmSync } from 'node:fs';
import { Test, type TestingModule } from '@nestjs/testing';
import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { reverseEntries, type DraftEntry } from '../src/ledger/journal';
import { LedgerService } from '../src/ledger/ledger.service';
import { PrismaService, type ExtendedPrismaClient } from '../src/prisma/prisma.service';
import { RewardFixtureJournal } from '../src/reward/fixture-journal';
import { RewardFixtureRecovery } from '../src/reward/fixture-recovery';
import {
  createPendingFixtureDirectory,
  openPendingFixtureStore,
} from '../src/reward/fixture-store';
import { IssuancePostingSimulation } from '../src/reward/issuance-posting-simulation';
import { readPurchaseReversalCase } from '../src/reward/purchase-reversal';
import { PurchaseReversalSimulation } from '../src/reward/purchase-reversal-simulation';
import { assertOwnRewardStanding, RewardService } from '../src/reward/reward.service';
import { ENV } from '../src/tokens';
import { WalletService } from '../src/wallet/wallet.service';
import {
  asActor,
  fundWallet,
  id as fixtureId,
  ITEST_ACTOR,
  ITEST_ISSUER,
  newPrisma,
  PLATFORM_ORGANIZATION_ID,
  tenants,
  wire,
} from './helpers';
import * as recoveryFixture from './reward-fixture-recovery.fixture';

function purchaseHistoryModule(recovery?: RewardFixtureRecovery): Promise<TestingModule> {
  return Test.createTestingModule({
    providers: [
      RewardService,
      { provide: ENV, useValue: recoveryFixture.fixtureEnv },
      { provide: PrismaService, useValue: {} },
      { provide: LedgerService, useValue: {} },
      { provide: WalletService, useValue: {} },
      ...(recovery ? [{ provide: RewardFixtureRecovery, useValue: recovery }] : []),
    ],
  }).compile();
}

it('reads one durable purchase before recovery acknowledgement and after restart and replay', async () => {
  const { asOf, fixtureEnv, missedAwards, organizationId, owner, points, rows, system } =
    recoveryFixture;
  const [row] = rows;
  const { orderId, settlementId } = row.purchase;
  const settled = () => {
    const worker = missedAwards(new Set(), [row]);
    worker.query.mockResolvedValueOnce([]).mockResolvedValueOnce([
      {
        id: settlementId,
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
        sourceReference: orderId,
        transactionType: 'MARKETPLACE_ORDER',
        businessLine: 'PARTS',
        status: 'SETTLED',
      },
    ]);
    return worker;
  };
  const directory = createPendingFixtureDirectory();
  const open = () => openPendingFixtureStore(directory);
  const totals = {
    originalPoints: String(points),
    compensationPoints: '0',
    netPoints: String(points),
  };
  const forbidden = expect.objectContaining({ code: 'FORBIDDEN' });
  async function checkStatements(): Promise<void> {
    const reader = missedAwards();
    const module = await purchaseHistoryModule();
    try {
      const service = module.get(RewardService);
      const store = open();
      const readPurchases = jest.fn(store.readPurchases);
      service.restoreFixtureStatements({ ...store, readPurchases }, { purchases: reader.db });
      const lookup = () => service.myPurchaseStatement(orderId);
      const history = () => service.myPurchaseHistory({ limit: 1 });
      runWithContext(owner, () => {
        const interruptedRead = (): never => {
          throw new Error('Interrupted purchase read');
        };
        readPurchases
          .mockImplementationOnce(interruptedRead)
          .mockImplementationOnce(interruptedRead);
        expect(history).toThrow(forbidden);
        expect(lookup).toThrow(forbidden);
        expect(history()).toStrictEqual({ items: [{ orderId, ...totals }] });
        expect(lookup()).toStrictEqual(totals);
      });
      runWithContext({ ...owner, userId: 'USR-OTHER' }, () => {
        expect(history()).toStrictEqual({ items: [] });
        expect(lookup()).toBeNull();
      });
      runWithContext({ ...owner, organizationId: 'ORG-OTHER' }, () => {
        expect(history).toThrow(forbidden);
        expect(lookup).toThrow(forbidden);
      });
      expect(reader.query).not.toHaveBeenCalled();
      expect(reader.db.$executeRaw).not.toHaveBeenCalled();
    } finally {
      await module.close();
    }
  }
  try {
    await runWithContext(system, async () => {
      const worker = settled();
      const batch = { ...worker.batch, issuances: [] };
      const store = open();
      const interrupted = new RewardFixtureJournal(
        {
          ...store,
          savePostings: (...args) => {
            const saved = store.savePostings(...args);
            if (saved && args[2].replacePending) throw new Error('Lost checkpoint acknowledgement');
            return saved;
          },
        },
        fixtureEnv,
      );
      expect(interrupted.stage(batch, asOf)).toBe(true);
      expect(await worker.recovery.runJournal(interrupted, organizationId, 1)).toBe('FAILED');
      const pending = open().read(organizationId);
      const evidence = open().readPurchases(organizationId);
      expect(pending).toEqual(expect.any(String));
      expect(evidence).toEqual(expect.any(String));
      await checkStatements();
      expect(open().read(organizationId)).toBe(pending);

      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      const restarted = settled();
      restarted.reopenPurchases(journal);
      const recovery = new RewardFixtureRecovery(restarted.purchases, restarted.issuances);
      expect(await recovery.runJournal(journal, organizationId, 1)).toBe('EXHAUSTED');
      expect(open().read(organizationId)).toBeNull();
      await checkStatements();
      expect(restarted.resolveSettlement).not.toHaveBeenCalled();
      expect(journal.stage(batch, asOf)).toBe(false);
      const delivery = { organizationId, purchases: batch.purchases, issuances: [] };
      expect(await recovery.replayRetained(delivery, asOf, fixtureEnv)).toStrictEqual({
        purchases: [{ addedPoints: 0 }],
        issuances: [],
        retry: false,
      });
      expect(runWithContext(owner, () => restarted.purchases.myStatement(orderId))).toStrictEqual(
        totals,
      );
      expect(open().read(organizationId)).toBeNull();
      expect(open().readPurchases(organizationId)).toBe(evidence);
      await checkStatements();
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('keeps one refunded purchase visible to its owner across issuance outages, restart and replay', async () => {
  const { asOf, fixtureEnv, missedAwards, organizationId, owner, points, rows, system } =
    recoveryFixture;
  const [row] = rows;
  const { purchase, award, reversalId } = row;
  const { orderId, userId } = purchase;
  const directory = createPendingFixtureDirectory();
  const open = () => openPendingFixtureStore(directory);
  const initial = missedAwards(new Set(), [row]);
  const { purchases, issuances } = initial.batch;
  const settled = purchases[0].payload;
  const delivery = { organizationId, purchases, issuances: [] };
  const totals = {
    originalPoints: String(points),
    compensationPoints: String(-points),
    netPoints: '0',
  };

  function checkRefund(service: RewardService, receiptRef: string): void {
    const history = () => service.myPurchaseHistory({ limit: 1 });
    const statement = () => service.myPurchaseStatement(orderId);
    const receipt = () => service.myPurchaseCompensationReceipt(orderId);
    runWithContext(owner, () => {
      expect(history()).toStrictEqual({ items: [{ orderId, ...totals }] });
      expect(statement()).toStrictEqual(totals);
      expect(receipt()).toStrictEqual({
        ...totals,
        status: 'COMPENSATED',
        receiptRef,
        lines: [{ ...totals, lineRef: expect.any(String) }],
      });
    });
    runWithContext({ ...owner, userId: 'USR-OTHER' }, () => {
      expect(history()).toStrictEqual({ items: [] });
      expect(statement()).toBeNull();
      expect(receipt()).toBeNull();
    });
    runWithContext({ ...owner, organizationId: 'ORG-OTHER' }, () => {
      const forbidden = expect.objectContaining({ code: 'FORBIDDEN' });
      expect(history).toThrow(forbidden);
      expect(statement).toThrow(forbidden);
      expect(receipt).toThrow(forbidden);
    });
  }

  try {
    await runWithContext(system, async () => {
      const journal = new RewardFixtureJournal(open(), fixtureEnv);
      const { journalId, settledAt } = settled.payload;
      const beforeRefund = new Date(settledAt);
      initial.resolveSettlement.mockResolvedValueOnce({
        ...purchase,
        organizationId: 'ORG-OTHER',
        journalId,
        settledAt,
      });
      expect(
        await initial.recovery.replayRetained(delivery, beforeRefund, fixtureEnv),
      ).toStrictEqual({
        purchases: [null],
        issuances: [],
        retry: true,
      });
      expect(initial.histories().orders).toStrictEqual([]);

      // Both postings predate the refund. No delivery is pending when the source goes offline.
      expect(journal.stage({ organizationId, purchases, issuances }, beforeRefund)).toBe(true);
      expect(await journal.resume({ organizationId }, initial.recovery)).toMatchObject({
        acknowledged: true,
        retry: false,
        purchases: [{ addedPoints: points }],
        issuances: [{ addedPoints: points }],
      });
      expect(open().read(organizationId)).toBeNull();
      const posted = journal.restorePurchases({ organizationId }, initial.db)?.checkpoint(purchase);
      if (!posted) throw new Error('Missing posted purchase');
      expect(posted.grants).toHaveLength(1);
      const grantId = posted.grants[0].id;
      expect(posted.offsets).toStrictEqual([]);
      const postedIssuance = open().readIssuances(organizationId);
      expect(postedIssuance).toEqual(expect.any(String));
      expect(initial.histories().orders).toStrictEqual([
        {
          orderId,
          originalPoints: String(points),
          compensationPoints: '0',
          netPoints: String(points),
        },
      ]);

      async function restart(phase: 'refund' | 'retry' | 'resume'): Promise<void> {
        const fresh = missedAwards(new Set(), [row]);
        const reopened = new RewardFixtureJournal(open(), fixtureEnv);
        const store = fresh.reopenPurchases(reopened);
        const { owner: source } = fresh.issuanceStore;
        const saved = reopened.restoreIssuances({ organizationId }, source, asOf);
        if (!saved) throw new Error('Missing posted issuance');
        const recovery = new RewardFixtureRecovery(
          fresh.purchases,
          new IssuancePostingSimulation(saved),
        );
        const unavailable = phase !== 'resume';
        if (unavailable) fresh.readIssuance.mockRejectedValue(new Error('Issuance unavailable'));
        const module = await purchaseHistoryModule(recovery);
        try {
          const service = module.get(RewardService);
          expect(service.grantsEnabled).toBe(false);
          expect(service.purchasePostingAvailable).toBe(false);
          const result = await service.restartLocalFixtures(
            open(),
            1,
            { asOf, purchaseLimit: 1, issuanceLimit: 1 },
            { purchases: fresh.db, issuances: { owner: source, asOf } },
          );
          const stopReason = unavailable ? 'RETRY' : 'EXHAUSTED';
          expect(result).toStrictEqual({
            scopes: [
              {
                organizationId,
                provinceId: fixtureEnv.RASTA_PROVINCE_PROFILE.provinceId,
                stopReason,
                streams: { purchases: 'EXHAUSTED', issuances: stopReason },
              },
            ],
            unavailable: 0,
          });
          expect(open().read(organizationId)).toEqual(unavailable ? expect.any(String) : null);
          expect(fresh.resolveSettlement).not.toHaveBeenCalled();
          const compensated = store.checkpoint(purchase);
          if (!compensated?.compensationRef) throw new Error('Missing purchase compensation');
          expect(compensated).toStrictEqual({
            ...posted,
            offsets: [{ grantId, points: String(-points) }],
            compensationRef: expect.any(String),
          });
          checkRefund(service, compensated.compensationRef);
          expect(fresh.readIssuance.mock.calls).toEqual([[organizationId, award.issuanceId]]);
          if (phase === 'refund') expect(fresh.query).toHaveBeenCalled();
          else expect(fresh.query).not.toHaveBeenCalled();
          if (unavailable) expect(open().readIssuances(organizationId)).toBe(postedIssuance);
          if (phase !== 'resume') return;

          expect(
            await service.grantFor({
              organizationId,
              userId,
              triggerEvent: 'ORDER_COMPLETED',
              sourceReference: orderId,
              occurredAt: beforeRefund,
              payload: {},
            }),
          ).toStrictEqual([]);
          expect(await recovery.replayRetained(delivery, asOf, fixtureEnv)).toStrictEqual({
            purchases: [{ addedPoints: 0 }],
            issuances: [],
            retry: false,
          });
          expect(fresh.resolveSettlement).toHaveBeenCalledWith(
            organizationId,
            purchase.settlementId,
          );
          expect(
            await fresh.purchases.deliver({
              ...settled,
              eventId: 'test-refund-replay',
              eventName: 'SETTLEMENT_REVERSAL_APPLIED',
              aggregateType: 'SettlementReversal',
              aggregateId: reversalId,
              payload: { reversalId, status: 'APPLIED' },
            }),
          ).toStrictEqual({ compensatedGrants: 0 });
          expect(fresh.query).toHaveBeenCalled();
          expect(store.checkpoint(purchase)).toStrictEqual(compensated);
          checkRefund(service, compensated.compensationRef);
        } finally {
          await module.close();
        }
      }

      await restart('refund');
      const refunded = open().readPurchases(organizationId);
      await restart('retry');
      expect(open().readPurchases(organizationId)).toBe(refunded);
      await restart('resume');
      expect(open().readPurchases(organizationId)).toBe(refunded);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('rejects a zero purchase summary when the owner page contains a posted grant', () => {
  const { organizationId, userId, points, asOf, owner, rows } = recoveryFixture;
  const scope = { organizationId, userId };
  const triggerEvent = 'ORDER_COMPLETED' as const;
  const grant = {
    ...scope,
    id: `RWD_${ulid()}`,
    ruleId: `RWR_${ulid()}`,
    triggerEvent,
    sourceReference: rows[0].purchase.orderId,
    points,
    creditAmountMinor: 0n,
    currency: 'IRR',
    monetised: false,
    journalId: null,
    periodKey: '2026-04',
    occurredAt: asOf,
    grantedAt: asOf,
  };
  const snapshot = {
    balance: {
      ...scope,
      totalPoints: points,
      levelId: null,
      level: null,
      lifetimeCreditMinor: 0n,
      updatedAt: asOf,
    },
    rewards: [grant],
    hasMore: false,
    purchaseSummary: { ...scope, triggerEvent, grossPoints: 0, orderCount: 0, byRule: [] },
  };
  runWithContext(owner, () => {
    expect(() => assertOwnRewardStanding({ ...snapshot, rewards: [] }, triggerEvent)).not.toThrow();
    expect(() => assertOwnRewardStanding(snapshot, triggerEvent)).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
  });
});

it('lists only the latest owned purchase evaluations even before the first grant', async () => {
  const prisma = newPrisma();
  const { rewards } = wire(prisma);
  const org = tenants();
  const member = { organizationId: org.a, userId: ITEST_ACTOR };
  const foreign = { ...member, organizationId: org.b };
  const triggerEvent = 'ORDER_COMPLETED';
  const rule = `RWR_${ulid()}`;
  const instant = (day: number) => new Date(Date.UTC(2026, 0, day));
  const evaluation = (day: number) => ({
    organizationId: org.a,
    subjectUserId: member.userId,
    triggerEvent,
    sourceReference: `ORD_${ulid()}`,
    eventId: `EVT_${ulid()}`,
    origin: 'EVENT',
    outcome: 'EVALUATED',
    ruleIds: [rule, rule],
    occurredAt: instant(1),
    evaluatedAt: instant(day),
  });
  const noRule = { ...evaluation(7), outcome: 'NO_RULE' };
  try {
    await asActor(member, () =>
      prisma.client.rewardSourceEvaluation.createMany({
        data: [
          ...[1, 2, 3, 4, 5, 6].map(evaluation),
          noRule,
          { ...evaluation(8), subjectUserId: `${ITEST_ACTOR}-PEER` },
          { ...evaluation(9), ruleIds: [] },
          { ...evaluation(10), origin: 'BACKFILL', eventId: null },
          { ...evaluation(12), ruleIds: [rule, '\u00a0'] },
        ],
      }),
    );
    await asActor(foreign, () =>
      prisma.client.rewardSourceEvaluation.create({
        data: { ...evaluation(11), organizationId: org.b },
      }),
    );
    const page = await asActor(member, () =>
      rewards.myRewards(1, undefined, triggerEvent, { includeReservedPoints: 'true' }),
    );
    expect(page).toMatchObject({
      balance: null,
      outstandingSummary: { ...member, triggerEvent, orderCount: 6, outstandingPoints: null },
      rewards: [],
      purchaseSummary: { grossPoints: 0, orderCount: 0 },
    });
    expect(page.outstandingPurchases).toEqual(
      [6, 5, 4, 3, 2].map((day) => ({
        ...member,
        triggerEvent,
        outcome: 'EVALUATED',
        evaluatedAt: instant(day).toISOString(),
        outstandingRuleCount: 1,
        matchedGrantId: null,
        evaluationRef: expect.stringMatching(/^[a-f0-9]{64}$/),
      })),
    );
    const latest = page.outstandingPurchases?.[0];
    if (!latest?.evaluationRef) throw new Error('Expected recheck reference');
    const input = { evaluatedAt: latest.evaluatedAt, evaluationRef: latest.evaluationRef };
    expect(
      await asActor(member, () => rewards.lookupPurchase(noRule.sourceReference, true)),
    ).toEqual({
      ...member,
      grantId: null,
      evaluation: 'NO_RULE',
    });
    expect(await asActor(member, () => rewards.lookupPurchase(input))).toEqual({
      ...member,
      grantId: null,
      evaluation: 'EVALUATED',
      outstandingRuleCount: 1,
    });
    for (const actor of [foreign, { ...member, userId: ITEST_ACTOR + '-PEER' }]) {
      expect(await asActor(actor, () => rewards.lookupPurchase(input))).toEqual({
        ...actor,
        grantId: null,
      });
    }
  } finally {
    for (const actor of [member, foreign]) {
      await asActor(actor, () =>
        prisma.client.rewardSourceEvaluation.deleteMany({
          where: { organizationId: actor.organizationId, triggerEvent },
        }),
      );
    }
    await prisma.stop();
  }
});

// Reservation details are immutable. Keep history reads inside the fixture rollback.
function transactionHistory(
  prisma: ReturnType<typeof newPrisma>,
  tx: ReturnType<typeof newPrisma>['client'],
): ReturnType<typeof wire>['rewards'] {
  const scoped = new Proxy(prisma, {
    get(target, key, receiver): unknown {
      if (key !== 'client') return Reflect.get(target, key, receiver);
      return {
        $transaction: (read: (client: typeof tx) => Promise<unknown>) => read(tx),
      };
    },
  });
  return wire(scoped).rewards;
}

// Always roll back immutable rows, even on an early return.
async function withDetailFixture(
  fixture: PrismaService,
  run: (tx: ExtendedPrismaClient) => Promise<void>,
): Promise<void> {
  const rollback = new Error('rollback purchase detail fixture');
  await expect(
    fixture.transaction(async (tx) => {
      await run(tx);
      throw rollback;
    }),
  ).rejects.toBe(rollback);
}

async function seedAppliedReversal(
  prisma: PrismaService,
  tx: ExtendedPrismaClient,
  organizationId: string,
  supplier: string,
  orderId: string,
  beforeApplication?: () => Promise<void>,
): Promise<{ settlementId: string; reversalId: string }> {
  // All service calls must see the same uncommitted rows and roll back together.
  const wiring = wire(
    new Proxy(prisma, {
      get(target, key, receiver): unknown {
        if (key === 'transaction') return (run: (client: typeof tx) => Promise<unknown>) => run(tx);
        if (key === 'client') return tx;
        return Reflect.get(target, key, receiver);
      },
    }),
  );
  const gross = 10n;
  const { walletId: buyerWallet } = await fundWallet(wiring, organizationId, gross);
  const { walletId: supplierWallet } = await fundWallet(wiring, supplier, 0n);
  const transactionId = await runWithContext(
    createSystemContext({
      organizationId,
      callerService: 'marketplace-service',
      correlationId: fixtureId('COR'),
    }),
    async () => {
      const transaction = await wiring.transactions.create({
        transactionType: 'MARKETPLACE_ORDER',
        businessLine: 'PARTS',
        sourceType: 'ORDER',
        sourceReference: orderId,
        counterpartyOrganizationId: supplier,
        currency: 'IRR',
        grossAmountMinor: gross.toString(),
        idempotencyKey: fixtureId('KEY'),
        holdFunds: false,
      });
      await wiring.transactions.authoriseSettlement(transaction.id, undefined, fixtureId('KEY'));
      return transaction.id;
    },
  );
  const { settlementId, commissionAmountMinor, netAmountMinor, journalId } =
    await wiring.settlements.settle(transactionId, ITEST_ACTOR);
  // Check creation in SETTLED state before advancing the transaction.
  await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
  await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
  const reversalId = fixtureId('SRV');
  const reversal = { id: reversalId, organizationId, transactionId, settlementId };
  await tx.settlementReversal.create({
    data: { ...reversal, sourceType: 'MANUAL', sourceReference: fixtureId('RTR') },
  });
  expect(
    await tx.settlementReversal.updateMany({
      where: { ...reversal, status: 'OPEN', version: 1 },
      data: {
        status: 'PROPOSED',
        version: 2,
        grossMinor: gross,
        commissionMinor: commissionAmountMinor,
        netMinor: netAmountMinor,
        reason: 'Returned order',
        evidenceReference: fixtureId('DOC'),
        proposedBy: ITEST_ACTOR,
        proposedByIssuer: ITEST_ISSUER,
        proposedBySubject: ITEST_ACTOR,
        proposedAt: new Date(),
      },
    }),
  ).toEqual({ count: 1 });
  await beforeApplication?.();
  const wallets = await wiring.walletRepository.lock(tx, [buyerWallet, supplierWallet]);
  expect(wallets).toHaveLength(2);
  // Without escrow the original settlement legs reverse directly, including any fee.
  const entries = await tx.$queryRaw<DraftEntry[]>`
    SELECT e.account_id AS "accountId", e.organization_id AS "organizationId",
           e.direction, e.amount_minor AS "amountMinor", e.currency
    FROM ledger_entry e JOIN journal j ON j.id = e.journal_id
    WHERE j.organization_id = ${organizationId} AND j.transaction_id = ${transactionId}
      AND j.id = ${journalId} AND j.journal_type = 'SETTLEMENT'
      AND e.organization_id IN (${organizationId}, ${supplier}, ${PLATFORM_ORGANIZATION_ID})
  `;
  const approver = fixtureId('USR');
  const journal = await wiring.ledger.post(
    tx,
    {
      organizationId,
      transactionId,
      journalType: 'SETTLEMENT_REVERSAL',
      description: 'Reversal of returned order',
      entries: reverseEntries(entries),
    },
    approver,
  );
  expect(
    await tx.settlementReversal.updateMany({
      where: { ...reversal, status: 'PROPOSED', version: 2 },
      data: {
        status: 'APPLIED',
        version: 3,
        journalId: journal.id,
        approvedBy: approver,
        approvedByIssuer: ITEST_ISSUER,
        approvedBySubject: approver,
        approvedAt: new Date(),
      },
    }),
  ).toEqual({ count: 1 });
  expect(
    await tx.transaction.updateMany({
      where: { organizationId, id: transactionId, status: 'SETTLED' },
      data: { status: 'REVERSED' },
    }),
  ).toEqual({ count: 1 });
  for (const wallet of wallets) await wiring.walletRepository.recomputeFromLedger(tx, wallet);
  await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
  return { settlementId, reversalId };
}

it('pages only owned refunded reservations and keeps the cursor when a grant posts', async () => {
  const prisma = newPrisma();
  const org = tenants();
  const member = { organizationId: org.a, userId: ITEST_ACTOR };
  const actor = { ...member, subject: fixtureId('SUB') };
  const triggerEvent = 'ORDER_COMPLETED';
  const at = new Date('2026-01-15T00:00:00Z');
  const older = 'ORD_' + ulid(at.getTime());
  const newer = 'ORD_' + ulid(at.getTime() + 1000);
  const ruleIds = ['RWR_' + ulid(), 'RWR_' + ulid()];
  try {
    await asActor(actor, () =>
      withDetailFixture(prisma, async (tx) => {
        const history = transactionHistory(prisma, tx);
        const page = (cursor?: string) => history.listUnpostedPurchaseReversals(1, cursor);
        await tx.rewardRule.createMany({
          data: ruleIds.map((id) => ({
            id,
            organizationId: org.a,
            label: 'private-' + id,
            triggerEvent,
            points: 7,
            validFrom: at,
            createdBy: member.userId,
            updatedBy: member.userId,
          })),
        });
        await tx.rewardBalance.create({ data: { ...member, totalPoints: 0 } });
        await tx.rewardSourceEvaluation.createMany({
          data: [older, newer].map((sourceReference) => ({
            organizationId: org.a,
            subjectUserId: member.userId,
            triggerEvent,
            sourceReference,
            eventId: 'EVT_' + ulid(),
            origin: 'EVENT',
            outcome: 'EVALUATED',
            occurredAt: at,
            evaluatedAt: at,
            ruleIds,
          })),
        });
        await tx.$executeRaw`
          INSERT INTO reward_purchase_reservation_detail
            (organization_id, trigger_event, source_reference, rule_id, points, period_key)
          SELECT e.organization_id, e.trigger_event, e.source_reference, f.rule_id, 7, '2026-01'
          FROM reward_source_evaluation e
          CROSS JOIN LATERAL unnest(e.rule_ids) AS f(rule_id)
          WHERE e.organization_id = ${org.a} AND e.subject_user_id = ${member.userId}
            AND e.trigger_event = ${triggerEvent}
        `;
        const pending = (cursor?: string) => history.listPendingPurchaseReversals(1, cursor);
        const others = [
          { ...member, userId: fixtureId('USR') },
          { ...member, organizationId: org.b },
        ];
        expect(await page()).toEqual({ ...member, items: [] });
        expect(await pending()).toEqual({ ...member, items: [] });
        let pendingHead: Awaited<ReturnType<typeof pending>> | undefined;
        await seedAppliedReversal(prisma, tx, org.a, org.c, older, async () => {
          const tail = await pending();
          const item = {
            evaluatedAt: at.toISOString(),
            evaluationRef: expect.any(String),
            grantId: null,
            evaluation: 'EVALUATED',
            reversal: { status: 'PENDING', hasPendingCase: true },
          };
          expect(tail).toStrictEqual({ ...member, items: [item] });
          await seedAppliedReversal(prisma, tx, org.a, org.c, newer, async () => {
            const head = await pending();
            expect(head).toStrictEqual({
              ...member,
              items: [item],
              nextCursor: expect.any(String),
            });
            expect(head.items).not.toEqual(tail.items);
            pendingHead = head;
            const cursor = head.nextCursor;
            expect(await pending()).toStrictEqual(head);
            expect(await pending(cursor)).toStrictEqual(tail);
            expect(await page()).toStrictEqual({ ...member, items: [] });
            await expect(page(cursor)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
            for (const other of others) {
              await asActor({ ...other, subject: fixtureId('SUB') }, async () => {
                expect(await pending()).toStrictEqual({ ...other, items: [] });
                await expect(pending(cursor)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
              });
            }
          });
          // Applying the newer refund removes it without stranding its cursor.
          expect(await pending()).toStrictEqual(tail);
          expect(await pending(pendingHead?.nextCursor)).toStrictEqual(tail);
          await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
        });
        expect(await pending()).toStrictEqual({ ...member, items: [] });

        const first = await page();
        const summary = {
          grantId: null,
          evaluation: 'EVALUATED',
          reversal: { status: 'APPLIED', hasPendingCase: false },
        };
        expect(first).toEqual({
          ...member,
          items: [{ ...summary, evaluatedAt: at.toISOString(), evaluationRef: expect.any(String) }],
          nextCursor: expect.any(String),
        });
        expect(await page()).toEqual(first);
        const { evaluatedAt, evaluationRef } = first.items[0]!;
        const key = { evaluatedAt, evaluationRef };
        expect(pendingHead).toMatchObject({ items: [key] });
        await expect(pending(first.nextCursor)).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
        });
        expect(await history.lookupPurchase(key)).toEqual({
          ...member,
          ...summary,
          outstandingRuleCount: ruleIds.length,
        });
        const last = await page(first.nextCursor);
        expect(last).toEqual({
          ...member,
          items: [{ ...summary, evaluatedAt, evaluationRef: expect.any(String) }],
        });
        expect(last.items[0]!.evaluationRef).not.toBe(evaluationRef);
        expect(await page(first.nextCursor)).toEqual(last);
        for (const other of others) {
          await asActor({ ...other, subject: fixtureId('SUB') }, async () => {
            expect(await page()).toEqual({ ...other, items: [] });
            await expect(page(first.nextCursor)).rejects.toMatchObject({
              code: 'VALIDATION_FAILED',
            });
            expect(await history.lookupPurchase(key)).toEqual({ ...other, grantId: null });
          });
        }

        async function post(
          sourceReference: string,
          ruleId: string,
          grantedAt = at,
        ): Promise<string> {
          const id = 'RWD_' + ulid();
          await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
          await tx.reward.create({
            data: {
              ...member,
              id,
              ruleId,
              sourceReference,
              triggerEvent,
              points: 7,
              periodKey: '2026-01',
              occurredAt: at,
              grantedAt,
            },
          });
          await tx.rewardBalance.updateMany({
            where: member,
            data: { totalPoints: { increment: 7 } },
          });
          await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
          return id;
        }

        // The first of two grants removes the whole purchase, even mid-page.
        const posted = (cursor?: string) => history.listPostedPurchaseReversals(1, cursor);
        expect(await posted()).toEqual({ ...member, items: [] });
        const anchor = await post(newer, ruleIds[0]!);
        expect(await page(first.nextCursor)).toEqual(last);
        expect(await page()).toEqual(last);
        const tail = await post(older, ruleIds[0]!);
        expect(await page()).toEqual({ ...member, items: [] });

        const item = (grantId: string, ...siblings: string[]) => ({
          grantId,
          reversal: summary.reversal,
          grants: [grantId, ...siblings].map((id) => ({
            grantId: id,
            points: 7,
            compensationPoints: null,
          })),
        });
        // Both evaluations have the same timestamp. A later sibling changes
        // the detail anchor, but must not duplicate or move its purchase.
        const head = await posted();
        expect(head).toStrictEqual({
          ...member,
          items: [item(anchor)],
          nextCursor: expect.any(String),
        });
        expect(await posted()).toStrictEqual(head);
        const sibling = await post(newer, ruleIds[1]!, new Date(at.getTime() + 1000));
        const updated = await posted();
        expect(updated).toStrictEqual({ ...head, items: [item(sibling, anchor)] });
        const second = { ...member, items: [item(tail)] };
        expect(await posted(head.nextCursor)).toStrictEqual(second);
        expect(await posted(updated.nextCursor)).toStrictEqual(second);
        const detail = await history.myPurchase(updated.items[0]!.grantId);
        expect(detail).toMatchObject({ ...member, grossPoints: 14, reversal: summary.reversal });
        expect(detail.grants.map(({ id }) => id)).toEqual([sibling, anchor]);
        expect(await history.myPurchase(anchor)).toEqual(detail);
        expect((await history.myPurchase(tail)).grants.map(({ id }) => id)).toEqual([tail]);

        const grantIds = [tail, sibling, anchor];
        const recover = () => history.myPurchaseDetails(grantIds, true);
        const batch = await recover();
        const twoRules = await history.myPurchase(sibling, true);
        expect(twoRules).toMatchObject({
          totalPoints: 21,
          grossPoints: 14,
          outstandingPoints: 0,
          reversal: summary.reversal,
          grants: [{ reservedPoints: 7 }, { reservedPoints: 7 }],
        });
        const oneRule = await history.myPurchase(tail, true);
        expect(oneRule).toMatchObject({ totalPoints: 21, grossPoints: 7, outstandingPoints: 7 });
        expect(batch).toStrictEqual({
          ...member,
          items: [
            { grantId: tail, detail: oneRule },
            { grantId: sibling, detail: twoRules },
            { grantId: anchor, detail: twoRules },
          ],
        });
        await expect(history.myPurchaseDetails([anchor, tail, anchor])).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
        });
        expect(await recover()).toStrictEqual(batch);

        for (const other of [
          { ...member, userId: fixtureId('USR') },
          { ...member, organizationId: org.b },
        ]) {
          await asActor({ ...other, subject: fixtureId('SUB') }, async () => {
            expect(await posted()).toStrictEqual({ ...other, items: [] });
            await expect(posted(head.nextCursor)).rejects.toMatchObject({
              code: 'VALIDATION_FAILED',
            });
            await expect(history.myPurchase(sibling)).rejects.toMatchObject({
              code: 'VALIDATION_FAILED',
            });
            await expect(recover()).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
          });
        }
      }),
    );
  } finally {
    await prisma.stop();
  }
});

it('keeps six frozen purchases across both cursors and subtracts each posted rule once', async () => {
  const prisma = newPrisma();
  const org = tenants();
  const member = { organizationId: org.a, userId: ITEST_ACTOR };
  const { organizationId, userId } = member;
  const triggerEvent = 'ORDER_COMPLETED';
  const at = new Date('2026-01-15T00:00:00Z');
  const firstRule = 'RWR_' + ulid();
  const secondRule = 'RWR_' + ulid();
  const orders = Array.from({ length: 6 }, () => 'ORD_' + ulid());
  const oldest = orders[0]!;
  const rollback = new Error('rollback outstanding fixture');
  try {
    await expect(
      asActor(member, () =>
        prisma.transaction(async (tx) => {
          const history = transactionHistory(prisma, tx);
          await tx.rewardRule.createMany({
            data: [firstRule, secondRule].map((id) => ({
              id,
              organizationId,
              label: 'private-' + id,
              triggerEvent,
              points: 15,
              validFrom: at,
              createdBy: userId,
              updatedBy: userId,
            })),
          });
          await tx.rewardBalance.create({ data: { ...member, totalPoints: 0 } });
          const evaluation = (sourceReference: string, index: number) => ({
            organizationId,
            subjectUserId: userId,
            triggerEvent,
            sourceReference,
            eventId: 'EVT_' + ulid(),
            origin: 'EVENT',
            outcome: 'EVALUATED',
            occurredAt: at,
            evaluatedAt: new Date(at.getTime() + index * 1000),
            ruleIds: [firstRule, secondRule, firstRule],
          });
          await tx.rewardSourceEvaluation.createMany({ data: orders.map(evaluation) });
          // Only the sixth order, hidden on the next page, lacks one frozen amount.
          await tx.$executeRaw`
            INSERT INTO reward_purchase_reservation_detail
              (organization_id, trigger_event, source_reference, rule_id, points, period_key)
            SELECT e.organization_id, e.trigger_event, e.source_reference, f.rule_id, f.points, '2026-01'
            FROM reward_source_evaluation e
            CROSS JOIN (VALUES (${firstRule}::text, 7), (${secondRule}::text, 5)) AS f(rule_id, points)
            WHERE e.organization_id = ${organizationId} AND e.subject_user_id = ${userId}
              AND e.trigger_event = ${triggerEvent}
              AND (e.source_reference <> ${oldest} OR f.rule_id <> ${firstRule})
          `;
          const read = (outstandingCursor?: string) =>
            history.myRewards(1, undefined, triggerEvent, {
              includeReservedPoints: 'true',
              ...(outstandingCursor ? { outstandingCursor } : {}),
            });
          expect((await read()).outstandingSummary).toEqual({
            ...member,
            triggerEvent,
            orderCount: 6,
            outstandingPoints: null,
          });
          await tx.$executeRaw`
            INSERT INTO reward_purchase_reservation_detail
              (organization_id, trigger_event, source_reference, rule_id, points, period_key)
            VALUES (${organizationId}, ${triggerEvent}, ${oldest}, ${firstRule}, 7, '2026-01')
          `;
          const first = await read();
          expect(first.outstandingSummary).toEqual({
            ...member,
            triggerEvent,
            orderCount: 6,
            outstandingPoints: 72,
          });
          expect(first.outstandingPurchases).toHaveLength(5);
          expect(first.nextOutstandingCursor).toBeDefined();
          const tail = await read(first.nextOutstandingCursor);
          expect(tail.outstandingPurchases).toHaveLength(1);
          expect(tail.outstandingSummary).toEqual(first.outstandingSummary);

          async function post(
            sourceReference: string,
            ruleId: string,
            points: number,
          ): Promise<number> {
            const { count } = await tx.reward.createMany({
              data: [
                {
                  ...member,
                  id: 'RWD_' + ulid(),
                  ruleId,
                  sourceReference,
                  points,
                  triggerEvent,
                  periodKey: '2026-01',
                  occurredAt: at,
                  grantedAt: at,
                },
              ],
              skipDuplicates: true,
            });
            if (count)
              await tx.rewardBalance.updateMany({
                where: member,
                data: { totalPoints: { increment: points } },
              });
            return count;
          }
          expect(await post(oldest, firstRule, 7)).toBe(1);
          const partial = await read(first.nextOutstandingCursor);
          expect(partial).toMatchObject({
            balance: { totalPoints: 7 },
            outstandingSummary: { orderCount: 6, outstandingPoints: 65 },
            outstandingPurchases: [{ outstandingRuleCount: 1 }],
          });
          expect(await post(oldest, firstRule, 7)).toBe(0);
          expect(await read()).toMatchObject({
            balance: { totalPoints: 7 },
            outstandingSummary: partial.outstandingSummary,
          });
          expect(await post(oldest, secondRule, 5)).toBe(1);
          expect(await read()).toMatchObject({
            balance: { totalPoints: 12 },
            outstandingSummary: { orderCount: 5, outstandingPoints: 60 },
          });
          expect(await post(orders[1]!, firstRule, 7)).toBe(1);
          const grants = await read();
          expect(grants.nextCursor).toBeDefined();
          const next = await history.myRewards(1, grants.nextCursor, triggerEvent, {
            includeReservedPoints: 'true',
          });
          expect(next.outstandingSummary).toMatchObject({ orderCount: 5, outstandingPoints: 53 });
          expect(next.outstandingSummary).toEqual(grants.outstandingSummary);

          // Interleave six purchases per status. Order zero is already complete.
          const more = Array.from({ length: 7 }, () => 'ORD_' + ulid());
          await tx.rewardSourceEvaluation.createMany({
            data: more.map((id, i) => evaluation(id, orders.length + i)),
          });
          orders.push(...more);
          for (const index of [3, 5, 7, 9, 11])
            expect(await post(orders[index]!, firstRule, 7)).toBe(1);
          const page = async (
            outstandingStatus: 'partial' | 'unposted',
            indices: number[],
            outstandingCursor?: string,
          ): Promise<string | undefined> => {
            const result = await history.myRewards(1, undefined, triggerEvent, {
              outstandingStatus,
              outstandingCursor,
              includeReservedPoints: 'true',
            });
            expect(result.outstandingSummary).toMatchObject({
              orderCount: 12,
              outstandingPoints: null,
            });
            expect(result.outstandingPurchases).toMatchObject(
              indices.map((index) => ({
                evaluatedAt: new Date(at.getTime() + index * 1000).toISOString(),
                outstandingRuleCount: outstandingStatus === 'partial' ? 1 : 2,
                matchedGrantId: outstandingStatus === 'partial' ? expect.any(String) : null,
              })),
            );
            return result.nextOutstandingCursor;
          };
          const unpostedCursor = await page('unposted', [12, 10, 8, 6, 4]);
          const partialCursor = await page('partial', [11, 9, 7, 5, 3]);
          expect(unpostedCursor).toBeDefined();
          expect(partialCursor).toBeDefined();
          expect(await page('partial', [1], partialCursor)).toBeUndefined();
          // The boundary remains usable after its purchase moves into the other list.
          expect(await post(orders[4]!, firstRule, 7)).toBe(1);
          expect(await page('unposted', [2], unpostedCursor)).toBeUndefined();
          expect(await page('unposted', [12, 10, 8, 6, 2])).toBeUndefined();
          const moved = await page('partial', [11, 9, 7, 5, 4]);
          expect(await page('partial', [3, 1], moved)).toBeUndefined();

          const { settlementId, reversalId } = await seedAppliedReversal(
            prisma,
            tx,
            organizationId,
            org.c,
            oldest,
          );
          const scope = { ...member, orderId: oldest, settlementId };
          const posted = await tx.reward.findMany({
            where: { ...member, triggerEvent, sourceReference: oldest },
            select: { id: true, ruleId: true, points: true },
          });
          const reviewer = (tenant: string) =>
            createSystemContext({
              organizationId: tenant,
              callerService: 'economic-service',
              correlationId: fixtureId('COR'),
            });
          await runWithContext(reviewer(organizationId), async () => {
            const simulation = PurchaseReversalSimulation.seed(tx, scope, posted);
            if (!simulation) throw new Error('Invalid purchase compensation fixture');
            expect(simulation.statement(scope)?.netPoints).toBe(12n);
            expect(await simulation.simulate(scope, reversalId)).toBe(2);
            const applied = simulation.statement(scope);
            expect(applied).toMatchObject({
              awardedPoints: 12n,
              compensationPoints: -12n,
              netPoints: 0n,
            });
            expect(applied?.lines).toEqual(
              posted.map(({ id, ruleId, points }) => ({
                grantId: id,
                ruleId,
                awardedPoints: BigInt(points),
                compensationPoints: -BigInt(points),
                netPoints: 0n,
              })),
            );
            expect(await simulation.simulate(scope, reversalId)).toBe(0);
            expect(simulation.statement(scope)).toEqual(applied);
            await runWithContext(reviewer(org.b), async () => {
              const foreign = { ...scope, organizationId: org.b };
              expect(await readPurchaseReversalCase(tx, org.b, reversalId)).toBeNull();
              expect(simulation.statement(scope)).toBeNull();
              expect(simulation.statement(foreign)).toBeNull();
              expect(await simulation.simulate(foreign, reversalId)).toBeNull();
            });
            expect(simulation.statement(scope)).toEqual(applied);
          });
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  } finally {
    await prisma.stop();
  }
});

it('counts every purchase grant but each member order once across cursor pages', async () => {
  const prisma = newPrisma();
  const org = tenants();
  const member = { organizationId: org.a, userId: ITEST_ACTOR };
  const triggerEvent = 'ORDER_COMPLETED';
  const at = new Date('2026-01-15T00:00:00Z');
  const order = () => `ORD_${ulid()}`;
  const sharedOrder = order();

  async function createRule(
    owner: typeof member,
    points: number,
    trigger = triggerEvent,
  ): Promise<string> {
    const ruleId = `RWR_${ulid()}`;
    await asActor(owner, () =>
      prisma.client.rewardRule.create({
        data: {
          id: ruleId,
          label: `private-${ruleId}`,
          organizationId: owner.organizationId,
          triggerEvent: trigger,
          points,
          validFrom: at,
          createdBy: ITEST_ACTOR,
          updatedBy: ITEST_ACTOR,
        },
      }),
    );
    return ruleId;
  }

  async function seed(
    owner: typeof member,
    points: number,
    sourceReference = order(),
    trigger = triggerEvent,
    grantedAt = at,
    existingRuleId?: string,
    id = `RWD_${ulid()}`,
  ): Promise<string> {
    const ruleId = existingRuleId ?? (await createRule(owner, points, trigger));
    await asActor(owner, async () => {
      await prisma.client.reward.create({
        data: {
          ...owner,
          id,
          ruleId,
          triggerEvent: trigger,
          points,
          sourceReference,
          periodKey: '2026-01',
          occurredAt: at,
          grantedAt,
        },
      });
    });
    return id;
  }

  try {
    const { rewards } = wire(prisma);
    const start = new Date('2026-01-15T20:30:00Z');
    const end = new Date('2026-01-16T20:30:00Z');
    const foreign = { ...member, organizationId: org.b };
    const localRule = await createRule(member, 7);
    // Legacy references can point outside the reader's visible rules. Only
    // the member's saved grants are authoritative for historical points.
    const hiddenRule = await createRule(foreign, 11);
    const beforeRule = await createRule(member, 5);
    const earlier = new Date(start.getTime() - 1);
    const before = await seed(
      member,
      5,
      sharedOrder,
      triggerEvent,
      earlier,
      beforeRule,
      `RWD_${ulid(earlier.getTime())}`,
    );
    const sibling = await seed(
      member,
      7,
      sharedOrder,
      triggerEvent,
      start,
      localRule,
      `RWD_${ulid(start.getTime())}`,
    );
    const tied = new Date(end.getTime() - 1);
    const head = await seed(
      member,
      11,
      sharedOrder,
      triggerEvent,
      tied,
      hiddenRule,
      `RWD_${ulid(end.getTime())}`,
    );
    const unknownOrder = order();
    const after = await seed(member, 19, unknownOrder, triggerEvent, end, hiddenRule);
    const otherOrder = order();
    const other = await seed(
      member,
      13,
      otherOrder,
      triggerEvent,
      tied,
      localRule,
      `RWD_${ulid(tied.getTime())}`,
    );
    await seed(member, 17, `USG_${ulid()}`, 'USAGE_RECORDED', start);
    const peer = { ...member, userId: `${ITEST_ACTOR}-PEER` };
    const peerRule = await createRule(peer, 101);
    const peerId = await seed(peer, 101, sharedOrder, triggerEvent, start, peerRule);
    const foreignRule = await createRule(foreign, 103);
    const foreignId = await seed(foreign, 103, sharedOrder, triggerEvent, start, foreignRule);
    const peerOnly = order();
    const foreignOnly = order();
    await seed(peer, 101, peerOnly);
    await seed(foreign, 103, foreignOnly);
    await asActor(member, () =>
      prisma.client.rewardBalance.create({ data: { ...member, totalPoints: 72 } }),
    );

    const read = (cursor?: string) =>
      asActor(member, () => rewards.myRewards(1, cursor, triggerEvent));
    const first = await read();
    const second = await read(first.nextCursor);
    const last = await read(second.nextCursor);
    const pages = [first, second, last];
    expect(pages.map((page) => page.nextCursor)).toEqual([after, head, undefined]);
    expect(pages.map((page) => page.rewards.map((row) => row.points))).toEqual([
      [19],
      [11, 7, 5],
      [13],
    ]);
    expect(
      new Set(pages.flatMap((page) => page.rewards.map((row) => row.sourceReference))).size,
    ).toBe(3);
    const ordinary = (cursor?: string) => asActor(member, () => rewards.myRewards(1, cursor));
    const ordinaryFirst = await ordinary();
    const ordinarySecond = await ordinary(ordinaryFirst.nextCursor);
    const ordinaryThird = await ordinary(ordinarySecond.nextCursor);
    expect(
      [ordinaryFirst, ordinarySecond, ordinaryThird].map((page) =>
        page.rewards.map((row) => row.id),
      ),
    ).toEqual([[after], [head], [other]]);
    for (const page of pages) {
      expect(page.balance?.totalPoints).toBe(72);
      expect(page.purchaseSummary).toEqual({
        ...member,
        triggerEvent,
        grossPoints: 55,
        orderCount: 3,
        byRule: [
          { ruleGrantId: [head, after].sort()[0], grossPoints: 30, grantCount: 2 },
          { ruleGrantId: [other, sibling].sort()[0], grossPoints: 20, grantCount: 2 },
          { ruleGrantId: before, grossPoints: 5, grantCount: 1 },
        ],
      });
    }
    const range = { grantedFrom: '2026-01-16', grantedThrough: '2026-01-16' };
    const filtered = (cursor?: string) =>
      asActor(member, () => rewards.myRewards(1, cursor, triggerEvent, range));
    const newer = await filtered();
    const older = await filtered(newer.nextCursor);
    expect([newer, older].map((page) => page.rewards.map((row) => row.points))).toEqual([
      [11, 7],
      [13],
    ]);
    expect(newer.nextCursor).toBe(head);
    expect([newer.hasMore, older.hasMore]).toEqual([true, false]);
    for (const page of [newer, older]) {
      expect(page.balance?.totalPoints).toBe(72);
      expect(page.purchaseSummary).toEqual({
        ...member,
        triggerEvent,
        grossPoints: 31,
        orderCount: 2,
        byRule: [
          { ruleGrantId: [other, sibling].sort()[0], grossPoints: 20, grantCount: 2 },
          { ruleGrantId: head, grossPoints: 11, grantCount: 1 },
        ],
      });
    }
    for (const id of [before, after, sibling, peerId, foreignId]) {
      await expect(filtered(id)).rejects.toThrow();
    }
    const selected = newer.purchaseSummary?.byRule[0];
    if (!selected) throw new Error('Expected the highest purchase subtotal');
    const drill = (ruleGrantId: string, cursor?: string) =>
      asActor(member, () => rewards.myRewards(1, cursor, triggerEvent, { ...range, ruleGrantId }));
    const firstMatch = await drill(selected.ruleGrantId);
    expect(firstMatch.nextCursor).toBe(other);
    const lastMatch = await drill(selected.ruleGrantId, firstMatch.nextCursor);
    expect(lastMatch.nextCursor).toBeUndefined();
    expect([firstMatch, lastMatch].map((page) => page.rewards.map((row) => row.id))).toEqual([
      [other],
      [sibling],
    ]);
    for (const page of [firstMatch, lastMatch]) {
      expect(page.balance?.totalPoints).toBe(72);
      expect(page.purchaseSummary).toEqual({
        ...member,
        triggerEvent,
        grossPoints: 20,
        orderCount: 2,
        byRule: [selected],
      });
    }
    const narrowed = await drill(after);
    expect(narrowed.rewards.map((row) => row.id)).toEqual([head]);
    expect(narrowed.purchaseSummary).toMatchObject({
      grossPoints: 11,
      orderCount: 1,
      byRule: [{ ruleGrantId: after }],
    });
    expect((await drill(before)).purchaseSummary).toMatchObject({
      grossPoints: 0,
      orderCount: 0,
      byRule: [],
    });
    await expect(drill(selected.ruleGrantId, head)).rejects.toThrow();
    for (const id of [peerId, foreignId])
      await expect(drill(id)).rejects.toThrow('Invalid purchase grant');
    for (const actor of [peer, foreign]) {
      await expect(
        asActor(actor, () =>
          rewards.myRewards(1, undefined, triggerEvent, { ruleGrantId: selected.ruleGrantId }),
        ),
      ).rejects.toThrow('Invalid purchase grant');
    }
    const siblings = pages
      .flatMap((page) => page.rewards)
      .filter((row) => row.sourceReference === sharedOrder);
    expect(siblings).toHaveLength(3);
    const lookup = (orderId: string) => asActor(member, () => rewards.lookupPurchase(orderId));
    for (const orderId of [order(), peerOnly, foreignOnly]) {
      expect(await lookup(orderId)).toEqual({ ...member, grantId: null });
    }
    const legacy = await lookup(sharedOrder);
    expect(legacy).toEqual({ ...member, grantId: head });
    const { grantId } = legacy;
    expect(grantId).toBe(siblings[0]?.id);
    if (!grantId) throw new Error('Expected an owned purchase grant');
    const purchase = await asActor(member, () => rewards.myPurchase(grantId));
    expect(purchase.grants.map((row) => row.points)).toEqual([11, 7, 5]);
    for (const grant of purchase.grants) expect(grant).not.toHaveProperty('matchesEvaluation');
    expect(purchase).toMatchObject({ ...member, grossPoints: 23, totalPoints: 72 });
    const buyer = { ...member, subject: fixtureId('SUB') };
    for (const unavailable of [peerId, foreignId, 'RWD_' + ulid()]) {
      await expect(
        asActor(buyer, () => rewards.myPurchaseDetails([grantId, unavailable])),
      ).rejects.toThrow('Invalid purchase grant');
    }
    for (const { id } of siblings) {
      const detail = await asActor(member, () => rewards.myPurchase(id));
      expect(detail.grants.map((row) => row.id)).toEqual(siblings.map((row) => row.id));
      expect(detail.grossPoints).toBe(23);
      expect(detail.totalPoints).toBe(72);
      expect(JSON.stringify(detail)).not.toContain(sharedOrder);
      for (const actor of [peer, foreign]) {
        await expect(asActor(actor, () => rewards.myPurchase(id))).rejects.toThrow(
          'Invalid purchase grant',
        );
        await expect(asActor(actor, () => rewards.myPurchase(id, true))).rejects.toThrow(
          'Invalid purchase grant',
        );
      }
    }
    expect((await read()).balance?.totalPoints).toBe(72);

    // The peer's posted grant cannot satisfy this member's frozen rule.
    const sharedSource = {
      organizationId: member.organizationId,
      triggerEvent,
      sourceReference: sharedOrder,
    };
    await asActor(member, () =>
      prisma.client.rewardSourceEvaluation.create({
        data: {
          ...sharedSource,
          origin: 'EVENT',
          outcome: 'EVALUATED',
          eventId: `EVT_${ulid()}`,
          subjectUserId: member.userId,
          occurredAt: at,
          ruleIds: [beforeRule, localRule, peerRule],
        },
      }),
    );
    try {
      expect(await lookup(sharedOrder)).toEqual({ ...member, grantId: sibling });
      const mixed = await asActor(member, () => rewards.myPurchase(grantId));
      const reopened = wire(prisma).rewards;
      const page = await asActor(member, () =>
        reopened.myRewards(1, undefined, triggerEvent, { includeReservedPoints: 'true' }),
      );
      expect(page.outstandingPurchases).toMatchObject([
        { matchedGrantId: sibling, outstandingRuleCount: 1 },
      ]);
      expect(page.outstandingSummary).toMatchObject({ orderCount: 1, outstandingPoints: null });
      expect(await asActor(member, () => reopened.lookupPurchase(sharedOrder, true))).toEqual({
        ...member,
        grantId: sibling,
      });
      expect(await asActor(member, () => reopened.myPurchase(sibling, true))).toEqual(mixed);
      expect(mixed).toMatchObject({
        grossPoints: 23,
        totalPoints: 72,
        outstandingRuleCount: 1,
        grants: [
          { id: head, matchesEvaluation: false },
          { id: sibling, matchesEvaluation: true },
          { id: before, matchesEvaluation: true },
        ],
      });
      expect(mixed.grants[1]).not.toHaveProperty('matchesReservationPoints');
      expect(mixed).not.toHaveProperty('outstandingPoints');
      expect(await asActor(member, () => rewards.myPurchase(grantId, true))).toEqual(mixed);
      for (const privateId of [peerId, peerRule, localRule, beforeRule, hiddenRule, sharedOrder])
        expect(JSON.stringify(mixed)).not.toContain(privateId);
    } finally {
      await asActor(member, () =>
        prisma.client.rewardSourceEvaluation.deleteMany({ where: sharedSource }),
      );
    }

    const detail = () => asActor(member, () => rewards.myPurchase(other));
    expect(await detail()).not.toHaveProperty('outstandingRuleCount');
    const nextRule = await createRule(member, 15);
    const source = {
      organizationId: member.organizationId,
      triggerEvent,
      sourceReference: otherOrder,
    };
    await asActor(member, () =>
      prisma.client.rewardSourceEvaluation.create({
        data: {
          ...source,
          origin: 'EVENT',
          outcome: 'EVALUATED',
          eventId: `EVT_${ulid()}`,
          subjectUserId: member.userId,
          occurredAt: at,
          evaluatedAt: at,
          ruleIds: [localRule, nextRule],
        },
      }),
    );
    try {
      const partial = await detail();
      expect(await read()).toMatchObject({
        balance: { totalPoints: 72 },
        outstandingPurchases: [{ matchedGrantId: other, outstandingRuleCount: 1 }],
      });
      expect(partial).toMatchObject({ grossPoints: 13, totalPoints: 72, outstandingRuleCount: 1 });
      expect(await detail()).toEqual(partial);
      const next = await seed(member, 5, otherOrder, triggerEvent, end, nextRule);
      await asActor(member, () =>
        prisma.client.rewardBalance.update({
          where: { organizationId_userId: member },
          data: { totalPoints: { increment: 5 } },
        }),
      );
      const complete = await detail();
      expect(await read()).toMatchObject({
        balance: { totalPoints: 77 },
        outstandingPurchases: [],
      });
      expect(complete).toMatchObject({ grossPoints: 18, totalPoints: 77, outstandingRuleCount: 0 });
      expect(await asActor(member, () => rewards.myPurchase(next))).toEqual(complete);
      const differences = { discrepancy: 'points' } as const;
      // Even an evaluated purchase has no proven difference without frozen amounts.
      for (const discrepancy of ['points', 'shortfall', 'excess'] as const) {
        expect(
          await asActor(member, () =>
            rewards.myRewards(1, undefined, triggerEvent, { discrepancy }),
          ),
        ).toMatchObject({ rewards: [], purchaseSummary: { grossPoints: 0, orderCount: 0 } });
      }

      // Detail is immutable. Bind the read to the fixture transaction and roll it back.
      const outsideRule = await createRule(member, 3);
      const pendingOrder = order();
      const exercise = (fixture: typeof prisma) =>
        asActor(member, () =>
          withDetailFixture(fixture, async (tx) => {
            const matchingOrder = order();
            const shortOrder = order();
            const incompleteOrder = order();
            const pendingAt = new Date('2026-01-16T00:00:00Z');
            const malformedOrder = order();
            const matchingGrant = await tx.reward.create({
              data: {
                ...member,
                id: `RWD_${ulid()}`,
                triggerEvent,
                ruleId: localRule,
                sourceReference: matchingOrder,
                points: 7,
                periodKey: '2026-01',
                occurredAt: at,
                grantedAt: new Date(end.getTime() + 1000),
              },
            });
            // Same order key as the member, but different owners of the evidence.
            for (const [actor, sourceReference, ruleIds] of [
              [member, matchingOrder, [localRule, nextRule]],
              [member, shortOrder, [localRule]],
              [member, incompleteOrder, [localRule, nextRule, foreignRule]],
              [member, pendingOrder, [nextRule, localRule, nextRule]],
              [member, unknownOrder, []],
              [member, malformedOrder, [localRule, '\u00a0']],
              [peer, sharedOrder, [peerRule, localRule]],
              [foreign, sharedOrder, [foreignRule, hiddenRule]],
            ] as const) {
              await asActor(actor, () =>
                tx.rewardSourceEvaluation.create({
                  data: {
                    organizationId: actor.organizationId,
                    subjectUserId: actor.userId,
                    triggerEvent,
                    sourceReference,
                    ruleIds: [...ruleIds],
                    eventId: `EVT_${ulid()}`,
                    origin: 'EVENT',
                    outcome: 'EVALUATED',
                    occurredAt: at,
                    evaluatedAt: sourceReference === pendingOrder ? pendingAt : at,
                  },
                }),
              );
            }
            await tx.$executeRaw`
              INSERT INTO reward_purchase_reservation_detail
                (organization_id, trigger_event, source_reference, rule_id, points, period_key)
              VALUES
                (${org.a}, ${triggerEvent}, ${matchingOrder}, ${localRule}, 7, '2026-01'),
                (${org.a}, ${triggerEvent}, ${matchingOrder}, ${nextRule}, 5, '2026-01'),
                (${org.a}, ${triggerEvent}, ${shortOrder}, ${localRule}, 7, '2026-01'),
                (${org.a}, ${triggerEvent}, ${incompleteOrder}, ${nextRule}, 5, '2026-01'),
                (${org.a}, ${triggerEvent}, ${incompleteOrder}, ${foreignRule}, 1, '2026-01'),
                (${org.a}, ${triggerEvent}, ${pendingOrder}, ${nextRule}, 15, '2026-01'),
                (${org.a}, ${triggerEvent}, ${sharedOrder}, ${peerRule}, 1, '2026-01'),
                (${org.a}, ${triggerEvent}, ${sharedOrder}, ${localRule}, 1, '2026-01'),
                (${org.b}, ${triggerEvent}, ${sharedOrder}, ${foreignRule}, 1, '2026-01'),
                (${org.b}, ${triggerEvent}, ${sharedOrder}, ${hiddenRule}, 1, '2026-01'),
                (${org.a}, ${triggerEvent}, ${otherOrder}, ${localRule}, 7, '2026-01'),
                (${org.a}, ${triggerEvent}, ${otherOrder}, ${nextRule}, 5, '2026-01')
            `;
            const history = transactionHistory(fixture, tx);
            const before = await history.myRewards(1, undefined, triggerEvent);
            expect(before.balance?.totalPoints).toBe(77);
            const pending = before.outstandingPurchases?.find(
              (row) => row.evaluatedAt === pendingAt.toISOString(),
            );
            if (!pending?.evaluationRef) throw new Error('Expected pending purchase reference');
            const recheck = {
              evaluatedAt: pending.evaluatedAt,
              evaluationRef: pending.evaluationRef,
            };
            const counted = {
              ...member,
              grantId: null,
              evaluation: 'EVALUATED',
              outstandingRuleCount: 2,
            };
            expect(await history.lookupPurchase(pendingOrder, true)).toEqual(counted);
            expect(await history.lookupPurchase(recheck, true)).toEqual(counted);
            await tx.$executeRaw`
              INSERT INTO reward_purchase_reservation_detail
                (organization_id, trigger_event, source_reference, rule_id, points, period_key)
              VALUES (${org.a}, ${triggerEvent}, ${pendingOrder}, ${localRule}, 5, '2026-01')
            `;
            for (const input of [pendingOrder, recheck]) {
              expect(await history.lookupPurchase(input, true)).toEqual({
                ...counted,
                outstandingPoints: 20,
              });
              for (const actor of [peer, foreign]) {
                expect(await asActor(actor, () => history.lookupPurchase(input, true))).toEqual({
                  ...actor,
                  grantId: null,
                });
              }
            }
            expect(await history.myRewards(1, undefined, triggerEvent)).toEqual(before);
            // nextRule is configured for 15, but only 5 survived the cap at evaluation.
            expect(await history.myPurchase(matchingGrant.id, true)).toMatchObject({
              grossPoints: 7,
              totalPoints: 77,
              reservationShortfallPoints: 0,
              reservationExcessPoints: 0,
              outstandingRuleCount: 1,
              outstandingPoints: 5,
            });
            const filtered = await history.myRewards(1, undefined, triggerEvent, differences);
            expect(filtered.rewards.map(({ id }) => id)).toEqual([next, other]);
            expect(filtered.purchaseSummary).toMatchObject({ grossPoints: 18, orderCount: 1 });
            expect(filtered.nextCursor).toBeUndefined();
            expect(filtered).not.toHaveProperty('outstandingPurchases');
            const posted = await history.myPurchase(next);
            expect(posted).toEqual({
              ...complete,
              grants: complete.grants.map((grant) => ({
                ...grant,
                matchesReservationPoints: grant.id === next,
              })),
            });
            expect(await history.myPurchase(next, true)).toEqual({
              ...posted,
              reservationShortfallPoints: 0,
              reservationExcessPoints: 6,
              outstandingPoints: 0,
              grants: posted.grants.map((grant) => ({
                ...grant,
                reservedPoints: grant.id === next ? 5 : 7,
              })),
            });
            const extraGrant = (sourceReference: string) => ({
              ...member,
              id: `RWD_${ulid()}`,
              ruleId: outsideRule,
              triggerEvent,
              sourceReference,
              points: 3,
              periodKey: '2026-01',
              occurredAt: at,
              grantedAt: at,
            });
            await tx.reward.create({ data: extraGrant(malformedOrder) });
            // Foreign grants on an owned source must not qualify it either.
            for (const [actor, ruleId] of [
              [peer, peerRule],
              [foreign, foreignRule],
            ] as const) {
              await asActor(actor, () =>
                tx.reward.create({ data: { ...extraGrant(matchingOrder), ...actor, ruleId } }),
              );
            }
            const outside = { discrepancy: 'evaluation' } as const;
            const page = (cursor?: string) => history.myRewards(1, cursor, triggerEvent, outside);
            expect(await page()).toMatchObject({
              rewards: [],
              purchaseSummary: { grossPoints: 0, orderCount: 0 },
            });
            // Only older siblings fall outside the evaluation. Neither has a reservation.
            const oldest = extraGrant(otherOrder);
            await tx.reward.createMany({ data: [extraGrant(matchingOrder), oldest] });
            const first = await page();
            expect(first.rewards.map((row) => row.sourceReference)).toEqual([
              matchingOrder,
              matchingOrder,
            ]);
            expect(first.nextCursor).toBe(first.rewards[0]?.id);
            expect(first.purchaseSummary).toMatchObject({ grossPoints: 31, orderCount: 2 });
            const last = await page(first.nextCursor);
            expect(last.rewards.map((row) => row.id)).toEqual([next, other, oldest.id]);
            expect(last.nextCursor).toBeUndefined();
            expect(last.purchaseSummary).toEqual(first.purchaseSummary);
            expect(last.balance?.totalPoints).toBe(77);
            expect(await history.myPurchase(next)).toMatchObject({
              grossPoints: 21,
              totalPoints: 77,
              grants: [
                { id: next, matchesEvaluation: true },
                { id: other, matchesEvaluation: true },
                { id: oldest.id, matchesEvaluation: false },
              ],
            });
            const narrowed = await history.myRewards(1, undefined, triggerEvent, {
              ...outside,
              ruleGrantId: next,
            });
            expect(narrowed.rewards.map((row) => row.id)).toEqual([next]);
            expect(narrowed.purchaseSummary).toMatchObject({ grossPoints: 5, orderCount: 1 });

            // The owned grant lacks detail. Only another member and another tenant
            // have grants matching these frozen amounts, one below and one above.
            for (const [actor, ruleId] of [
              [member, localRule],
              [peer, nextRule],
              [foreign, foreignRule],
            ] as const) {
              await asActor(actor, () =>
                tx.reward.create({ data: { ...extraGrant(incompleteOrder), ...actor, ruleId } }),
              );
            }
            // The two grants offset exactly against the frozen 5 and 15 points.
            const above = { ...extraGrant(pendingOrder), ruleId: localRule, points: 10 };
            const below = { ...extraGrant(pendingOrder), ruleId: nextRule, points: 10 };
            const short = { ...extraGrant(shortOrder), ruleId: localRule, points: 4 };
            await tx.reward.createMany({
              data: [
                { ...above, grantedAt: new Date(end.getTime() + 2000) },
                { ...below, grantedAt: new Date(end.getTime() + 1000) },
                { ...short, grantedAt: new Date(end.getTime() + 3000) },
              ],
            });
            expect(await history.myPurchase(above.id, true)).toMatchObject({
              grossPoints: 20,
              totalPoints: 77,
              reservationShortfallPoints: 5,
              reservationExcessPoints: 5,
              outstandingPoints: 0,
            });
            for (const [discrepancy, firstIds, lastIds, grossPoints] of [
              ['shortfall', [short.id], [above.id, below.id], 24],
              ['excess', [above.id, below.id], [next, other, oldest.id], 41],
            ] as const) {
              const readPage = (cursor?: string) =>
                history.myRewards(1, cursor, triggerEvent, { discrepancy });
              const firstPage = await readPage();
              expect(firstPage.rewards.map(({ id }) => id)).toEqual(firstIds);
              expect(firstPage.nextCursor).toBe(firstIds[0]);
              expect(firstPage.purchaseSummary).toMatchObject({ grossPoints, orderCount: 2 });
              const lastPage = await readPage(firstPage.nextCursor);
              expect(lastPage.rewards.map(({ id }) => id)).toEqual(lastIds);
              expect(lastPage.nextCursor).toBeUndefined();
              expect(lastPage.purchaseSummary).toEqual(firstPage.purchaseSummary);
              expect(lastPage.balance?.totalPoints).toBe(77);
            }

            // A newer legacy grant must not mask the reversal of the newest frozen grant.
            await tx.reward.create({
              data: { ...extraGrant(pendingOrder), grantedAt: new Date(end.getTime() + 4000) },
            });
            for (const withReversal of [false, true]) {
              if (withReversal) await seedAppliedReversal(fixture, tx, org.a, org.c, pendingOrder);
              for (const input of [pendingOrder, recheck]) {
                const expected = {
                  ...member,
                  grantId: above.id,
                  ...(withReversal
                    ? { reversal: { status: 'APPLIED', hasPendingCase: false } }
                    : {}),
                };
                expect(await history.lookupPurchase(input)).toEqual(expected);
                expect(await history.lookupPurchase(input)).toEqual(expected);
                for (const actor of [peer, foreign]) {
                  expect(await asActor(actor, () => history.lookupPurchase(input))).toEqual({
                    ...actor,
                    grantId: null,
                  });
                }
              }
            }
          }),
        );
      await exercise(prisma);
      expect(await lookup(pendingOrder)).toEqual({ ...member, grantId: null });

      // Six grantless orders and one partially rewarded order tie with the
      // completed order above. Mirror their keys under the same user in B.
      const openOrders = [sharedOrder, ...Array.from({ length: 6 }, order)];
      try {
        for (const actor of [member, foreign]) {
          await asActor(actor, () =>
            prisma.client.rewardSourceEvaluation.createMany({
              data: openOrders.map((sourceReference) => ({
                organizationId: actor.organizationId,
                subjectUserId: actor.userId,
                triggerEvent,
                sourceReference,
                origin: 'EVENT',
                outcome: 'EVALUATED',
                eventId: `EVT_${ulid()}`,
                occurredAt: at,
                evaluatedAt: at,
                ruleIds: [localRule, nextRule],
              })),
            }),
          );
        }
        const recent = await read();
        expect(recent.outstandingPurchases).toHaveLength(5);
        const { nextOutstandingCursor: outstandingCursor } = recent;
        if (!outstandingCursor) throw new Error('Missing outstanding cursor');
        const more = (actor: typeof member) =>
          asActor(actor, () =>
            rewards.myRewards(1, undefined, triggerEvent, { outstandingCursor }),
          );
        const older = await more(member);
        expect(older.outstandingPurchases).toHaveLength(2);
        expect(older).not.toHaveProperty('nextOutstandingCursor');
        expect(older.nextCursor).toBe(recent.nextCursor);
        expect(older.purchaseSummary).toEqual(recent.purchaseSummary);
        const rows = [recent, older].flatMap((page) => page.outstandingPurchases ?? []);
        expect(rows.every((row) => row.evaluatedAt === at.toISOString())).toBe(true);
        expect(
          rows.filter((row) => row.matchedGrantId !== null).map((row) => row.matchedGrantId),
        ).toEqual([sibling]);
        const references = rows
          .filter((row) => row.matchedGrantId === null)
          .map((row) => row.evaluationRef);
        expect(references).not.toContain(undefined);
        expect(new Set(references).size).toBe(6);
        for (const actor of [foreign, peer]) {
          await expect(more(actor)).rejects.toThrow('Invalid outstanding purchase cursor');
        }
      } finally {
        for (const actor of [member, foreign]) {
          await asActor(actor, () =>
            prisma.client.rewardSourceEvaluation.deleteMany({
              where: {
                organizationId: actor.organizationId,
                triggerEvent,
                sourceReference: { in: openOrders },
              },
            }),
          );
        }
      }
    } finally {
      await asActor(member, () =>
        prisma.client.rewardSourceEvaluation.deleteMany({ where: source }),
      );
    }
  } finally {
    for (const organizationId of [org.a, org.b]) {
      await asActor({ organizationId }, async () => {
        await prisma.client.reward.deleteMany({ where: { organizationId } });
        await prisma.client.rewardBalance.deleteMany({ where: { organizationId } });
        await prisma.client.rewardRule.deleteMany({ where: { organizationId } });
      });
    }
    await prisma.stop();
  }
});
