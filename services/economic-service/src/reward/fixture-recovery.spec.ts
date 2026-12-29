import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { envelopeHeaders, runWithContext, WorkerBoundary } from '@rasta/nest-common';
import {
  asOf,
  detail,
  fixtureEnv as env,
  missedAwards,
  organizationId,
  owner,
  points,
  rows,
  setup,
  start,
  system,
  userId,
} from '../../test/reward-fixture-recovery.fixture';
import { startPendingWriter } from '../../test/reward-pending-writer.fixture';
import { ECONOMIC_TOPIC, SERVICE_NAME } from '../config/env';
import { type PendingFixtureStore, RewardFixtureJournal } from './fixture-journal';
import { RewardFixtureRecovery } from './fixture-recovery';
import { createPendingFixtureDirectory, openPendingFixtureStore } from './fixture-store';
import { LocalIssuanceDispatcher } from './issuance-dispatcher';
import {
  IssuancePostingFixtureStore,
  IssuancePostingSimulation,
  issuanceHistoryMaxLimit,
} from './issuance-posting-simulation';
import { decidePurchasePoints, type PurchasePointsReader } from './purchase-points';
import {
  type PurchaseFixture,
  PurchasePostingFixtureStore,
  PurchasePostingSimulation,
  purchaseHistoryMaxLimit,
  purchasePostingFixtureProvider,
} from './purchase-posting-simulation';

describe('local reward fixture recovery', () => {
  it('pins both unavailable pages, then offsets each posting once under concurrent retries', () =>
    runWithContext(system, async () => {
      const { recovery, query, readIssuance, purchases, issuances } = await setup();
      const { purchase, award } = rows[0];
      const orderBalance = () => purchases.reversal(purchase)?.balance(purchase);
      const awardBalance = () => issuances.reversal(award)?.balance(award);
      query.mockRejectedValueOnce(new Error('unavailable'));
      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      const pending = await recovery.reconcileTenant(start, asOf);
      expect(pending).toStrictEqual({
        purchases: [{ orderId: purchase.orderId, status: 'UNRESOLVED', compensatedGrants: null }],
        issuances: [
          { issuanceId: award.issuanceId, status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' },
        ],
        next: { organizationId, purchases: { limit: 1 }, issuances: { limit: 1 } },
      });
      expect(orderBalance()).toEqual({ netPoints: BigInt(points), compensations: [] });
      expect(awardBalance()).toEqual({ netPoints: points, offsets: [] });

      const retry = () => recovery.reconcileTenant(pending?.next, asOf);
      const results = await Promise.all([retry(), retry()]);
      expect(results.map((r) => r?.purchases?.[0].compensatedGrants).sort()).toEqual([0, 1]);
      expect(results.map((r) => r?.issuances?.[0])).toEqual(
        expect.arrayContaining([
          { issuanceId: award.issuanceId, status: 'SIMULATED', addedPoints: -points },
          { issuanceId: award.issuanceId, status: 'REPLAY', addedPoints: 0 },
        ]),
      );
      expect(orderBalance()?.compensations).toHaveLength(1);
      expect(awardBalance()?.offsets).toHaveLength(1);
      expect(orderBalance()?.netPoints).toBe(0n);
      expect(awardBalance()?.netPoints).toBe(0);
      expect(results[0]?.next).toEqual({
        organizationId,
        purchases: { cursor: purchase.orderId, limit: 1 },
        issuances: { cursor: award.issuanceId, limit: 1 },
      });
      expect(await recovery.reconcileTenant(results[0]?.next, asOf)).toEqual({
        purchases: [
          { orderId: rows[1].purchase.orderId, status: 'COMPENSATED', compensatedGrants: 1 },
        ],
        issuances: [
          { issuanceId: rows[1].award.issuanceId, status: 'SIMULATED', addedPoints: -points },
        ],
        next: null,
      });
    }));

  it('advances purchases independently and never restarts an exhausted side', () =>
    runWithContext(system, async () => {
      const { recovery, query, readIssuance } = await setup();
      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      const first = await recovery.reconcileTenant(start, asOf);
      expect(first?.next).toEqual({
        organizationId,
        purchases: { cursor: rows[0].purchase.orderId, limit: 1 },
        issuances: { limit: 1 },
      });
      const second = await recovery.reconcileTenant(first?.next, asOf);
      expect(second?.next).toEqual({
        organizationId,
        purchases: null,
        issuances: { cursor: rows[0].award.issuanceId, limit: 1 },
      });
      query.mockClear();
      expect(await recovery.reconcileTenant(second?.next, asOf)).toEqual({
        purchases: null,
        issuances: [
          { issuanceId: rows[1].award.issuanceId, status: 'SIMULATED', addedPoints: -points },
        ],
        next: null,
      });
      expect(await recovery.reconcileTenant(second?.next, asOf)).toEqual({
        purchases: null,
        issuances: [{ issuanceId: rows[1].award.issuanceId, status: 'REPLAY', addedPoints: 0 }],
        next: null,
      });
      expect(query).not.toHaveBeenCalled();

      let rescan = await recovery.reconcileTenant(start, asOf);
      for (const [index, { purchase, award }] of rows.entries()) {
        expect(rescan).toEqual({
          purchases: [
            { orderId: purchase.orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 },
          ],
          issuances: [{ issuanceId: award.issuanceId, status: 'REPLAY', addedPoints: 0 }],
          next:
            index === rows.length - 1
              ? null
              : {
                  organizationId,
                  purchases: { cursor: purchase.orderId, limit: 1 },
                  issuances: { cursor: award.issuanceId, limit: 1 },
                },
        });
        if (rescan?.next) rescan = await recovery.reconcileTenant(rescan.next, asOf);
      }
    }));

  it('keeps the previous purchase cursor during an outage after issuances finish', () =>
    runWithContext(system, async () => {
      const { recovery, query, readIssuance } = await setup();
      const first = await recovery.reconcileTenant({ ...start, issuanceLimit: rows.length }, asOf);
      expect(first?.issuances).toHaveLength(rows.length);
      expect(first?.next).toEqual({
        organizationId,
        purchases: { cursor: rows[0].purchase.orderId, limit: 1 },
        issuances: null,
      });
      readIssuance.mockClear();
      query.mockRejectedValueOnce(new Error('unavailable'));
      const pending = await recovery.reconcileTenant(first?.next, asOf);
      const orderId = rows[1].purchase.orderId;
      expect(pending).toEqual({
        purchases: [{ orderId, status: 'UNRESOLVED', compensatedGrants: null }],
        issuances: null,
        next: first?.next,
      });
      expect(await recovery.reconcileTenant(pending?.next, asOf)).toEqual({
        purchases: [{ orderId, status: 'COMPENSATED', compensatedGrants: 1 }],
        issuances: null,
        next: null,
      });
      expect(await recovery.reconcileTenant(first?.next, asOf)).toEqual({
        purchases: [{ orderId, status: 'ALREADY_COMPENSATED', compensatedGrants: 0 }],
        issuances: null,
        next: null,
      });
      expect(readIssuance).not.toHaveBeenCalled();
    }));

  it('rejects foreign, forged and unauthorized continuations before either evidence read', async () => {
    const { recovery, query, readIssuance } = await runWithContext(system, setup);
    const next = await runWithContext(
      system,
      async () => (await recovery.reconcileTenant(start, asOf))?.next,
    );
    expect(next?.purchases?.cursor).toBe(rows[0].purchase.orderId);
    expect(next?.issuances?.cursor).toBe(rows[0].award.issuanceId);
    expect([next, next?.purchases, next?.issuances].every(Object.isFrozen)).toBe(true);
    query.mockClear();
    readIssuance.mockClear();
    const resume = () => recovery.reconcileTenant(next, asOf);
    expect(await resume()).toBeNull();
    const foreign = { ...system, organizationId: 'ORG-TEST-OTHER' };
    for (const actor of [
      foreign,
      { ...system, roles: [] },
      { ...system, callerService: 'insurance-service' },
      { ...system, authType: 'USER' as const, userId },
    ]) {
      expect(await runWithContext(actor, resume)).toBeNull();
    }
    await runWithContext(foreign, async () => {
      expect(
        await recovery.reconcileTenant({ ...next, organizationId: foreign.organizationId }, asOf),
      ).toBeNull();
    });
    await runWithContext(system, async () => {
      expect(await recovery.reconcileTenant({ ...next }, asOf)).toBeNull();
      for (const invalid of [
        { purchaseLimit: 0 },
        { issuanceLimit: 101 },
        { purchaseLimit: 1.5 },
        { userId },
        { purchases: next?.issuances },
        { issuances: next?.purchases },
      ]) {
        expect(await recovery.reconcileTenant({ ...start, ...invalid }, asOf)).toBeNull();
      }
      expect(await recovery.reconcileTenant(start, new Date(NaN))).toBeNull();
    });
    expect(query).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
    expect(await runWithContext(system, resume)).toMatchObject({ next: null });
  });
});

const settledAt = '2026-03-31T23:59:59.000Z';

function retainedRecord(
  { orderId, settlementId }: (typeof rows)[number]['purchase'],
  at = settledAt,
) {
  const journalId = orderId.replace('ORD_', 'JRN_');
  const transactionId = orderId.replace('ORD_', 'TXN_');
  const event = {
    eventId: orderId.slice(4),
    eventName: 'SETTLEMENT_COMPLETED',
    eventVersion: 1,
    producer: SERVICE_NAME,
    producerVersion: '1.0.0',
    aggregateType: 'Settlement',
    aggregateId: settlementId,
    tenantId: organizationId,
    correlationId: system.correlationId,
    occurredAt: at,
    streamKey: transactionId,
    streamSeq: 1,
    payload: {
      organizationId,
      settlementId,
      transactionId,
      journalId,
      settledAt: at,
      payerOrganizationId: organizationId,
      payeeOrganizationId: 'ORG-TEST-SUPPLIER',
      grossAmountMinor: '100',
      commissionAmountMinor: '1',
      netAmountMinor: '99',
      currency: 'IRR',
    },
  };
  return {
    id: event.eventId,
    aggregateType: event.aggregateType,
    aggregateId: settlementId,
    eventName: event.eventName,
    eventVersion: event.eventVersion,
    topic: ECONOMIC_TOPIC,
    partitionKey: event.streamKey,
    payload: event,
    headers: envelopeHeaders(event),
    organizationId,
    correlationId: event.correlationId,
    createdAt: new Date(at),
    streamSeq: 1,
  };
}

function excludedPurchase({ orderId, settlementId }: (typeof rows)[number]['purchase']) {
  return {
    settlementId,
    decision: { eligible: false, reason: 'NO_ELIGIBLE_RULE' },
    evaluation: {
      organizationId,
      triggerEvent: 'ORDER_COMPLETED',
      sourceReference: orderId,
      origin: 'EVENT',
      outcome: 'NO_RULE',
      subjectUserId: userId,
      ruleIds: [],
    },
    details: [],
  };
}

const retiredAt = new Date('2026-04-01T00:00:00.000Z');
const frozenDetails = [detail, { ...detail, ruleId: 'RWR_00000000000000000000000002', points: 7 }];

// The owner confirms each order and settlement independently of the delivery.
// Only the status changes at retirement. Neither rule expires or reaches its cap.
function confirmedPurchases(evaluatedAt: Date): PurchaseFixture {
  const { purchaseFixture } = missedAwards();
  const validFrom = new Date('2026-03-01T00:00:00.000Z');
  const active = { id: 1n, effectiveAt: validFrom, status: 'ACTIVE' } as const;
  const inactive = { id: 2n, effectiveAt: retiredAt, status: 'INACTIVE' } as const;
  const statusHistory = evaluatedAt < retiredAt ? [active] : [inactive, active];
  const completions = new Map([
    [rows[0].purchase.orderId, settledAt],
    [rows[1].purchase.orderId, retiredAt.toISOString()],
  ]);
  return {
    ...purchaseFixture,
    async resolveSettlement(tenant, id) {
      const source = await purchaseFixture.resolveSettlement(tenant, id);
      const at = source && completions.get(source.orderId);
      if (!source || !at) return null;
      return { ...source, settledAt: at, claim: { ...source.claim, settledAt: at } };
    },
    async readFixture(scope, claim) {
      const { orderId } = scope;
      const purchase = rows.find((row) => row.purchase.orderId === orderId)?.purchase;
      const completedAt = completions.get(orderId);
      if (
        !purchase ||
        !completedAt ||
        scope.organizationId !== organizationId ||
        scope.userId !== userId ||
        claim?.settlementId !== purchase.settlementId
      )
        return null;
      const { settlementId } = purchase;
      const eventId = 'completion-' + orderId;
      const supplier = 'ORG-TEST-SUPPLIER';
      const transactionId = orderId.replace('ORD_', 'TXN_');
      const payload = {
        orderId,
        settlementId,
        completedAt,
        buyerOrganizationId: organizationId,
        supplierOrganizationId: supplier,
        totalAmountMinor: '100',
        commissionAmountMinor: '1',
        netAmountMinor: '99',
        currency: 'IRR',
      };
      const event = {
        eventId,
        eventName: 'ORDER_COMPLETED',
        eventVersion: 1,
        producer: 'marketplace-service',
        aggregateType: 'Order',
        aggregateId: orderId,
        tenantId: organizationId,
        correlationId: system.correlationId,
        occurredAt: completedAt,
        payload,
      };
      const amounts = {
        organizationId,
        currency: 'IRR',
        grossAmountMinor: 100n,
        commissionAmountMinor: 1n,
        netAmountMinor: 99n,
      };
      const reader: PurchasePointsReader = {
        order: async () => ({
          ...payload,
          id: orderId,
          placedBy: userId,
          economicSettlementId: settlementId,
          economicTransactionId: transactionId,
          status: 'COMPLETED',
          confirmedAt: completedAt,
          receiptConfirmedAt: completedAt,
          cancelledAt: null,
          openDisputeId: null,
          returnClear: true,
        }),
        settlement: async () => ({
          ...amounts,
          id: settlementId,
          transactionId,
          payerOrganizationId: organizationId,
          payeeOrganizationId: supplier,
          reversalClear: true,
          transaction: {
            ...amounts,
            id: transactionId,
            counterpartyOrganizationId: supplier,
            sourceType: 'ORDER',
            sourceReference: orderId,
            transactionType: 'MARKETPLACE_ORDER',
            businessLine: 'PARTS',
            status: 'SETTLED',
          },
        }),
        snapshot: async () => ({
          cutoverAt: validFrom,
          evaluated: false,
          pointsInPeriod: () => 0,
          rules: frozenDetails.map(({ ruleId, points }) => ({
            id: ruleId,
            organizationId,
            triggerEvent: 'ORDER_COMPLETED',
            rewardType: 'POINTS',
            points,
            creditPerPointMinor: null,
            periodType: 'MONTH',
            periodCap: 20,
            condition: null,
            validFrom,
            validTo: null,
            status: statusHistory[0].status,
            statusHistory,
          })),
        }),
      };
      const decision = await decidePurchasePoints(
        event,
        env.RASTA_PROVINCE_PROFILE,
        reader,
        evaluatedAt,
      );
      const orderOrigin = { eventId, completedAt };
      if (!decision.eligible)
        return decision.reason === 'NO_ELIGIBLE_RULE'
          ? { ...excludedPurchase(purchase), orderOrigin, decision }
          : null;
      // The preview must match the independently frozen evaluation and details.
      return {
        settlementId,
        orderOrigin,
        decision,
        evaluation: {
          ...decision.source,
          origin: 'EVENT',
          outcome: 'EVALUATED',
          subjectUserId: userId,
          ruleIds: frozenDetails.map(({ ruleId }) => ruleId),
        },
        details: frozenDetails,
      };
    },
  };
}

function retainedFixture() {
  const { purchase, award } = rows[0];
  const { orderId, settlementId } = purchase;
  const record = retainedRecord(purchase);
  const { journalId } = record.payload.payload;
  const signal = { organizationId, issuanceId: award.issuanceId, status: 'ISSUED' };
  const batch = { organizationId, purchases: [record], issuances: [signal] };
  const route = { ...purchase, journalId, settledAt };
  const resolveSettlement = jest.fn().mockResolvedValue(route);
  const source = {
    organizationId,
    triggerEvent: 'ORDER_COMPLETED',
    sourceReference: orderId,
  } as const;
  const ruleId = 'RWR_00000000000000000000000001';
  const detail = { ruleId, points, periodKey: '2026-03' };
  const readReversal = jest
    .fn()
    .mockReturnValue({ ...purchase, status: 'SETTLED', cases: [], fullyReversed: false });
  const readFixture = jest.fn().mockResolvedValue({
    settlementId,
    decision: { eligible: true, source, userId, candidates: [detail] },
    evaluation: {
      ...source,
      origin: 'EVENT',
      outcome: 'EVALUATED',
      subjectUserId: userId,
      ruleIds: [ruleId],
    },
    details: [detail],
  });
  const db = { $queryRaw: jest.fn(), $executeRaw: jest.fn() };
  const purchases = new PurchasePostingSimulation(readFixture, readReversal, db, resolveSettlement);
  const issued = {
    ...award,
    kind: 'NEW_SALE',
    issuedAt: settledAt,
    verified: true,
    simulated: false,
    status: 'ISSUED',
    revokedAt: null,
  };
  const readIssuance = jest.fn().mockResolvedValue(issued);
  const resolveFixture = jest.fn().mockReturnValue({
    rule: {
      organizationId,
      ruleId,
      source: 'FIXTURE',
      status: 'ACTIVE',
      kind: issued.kind,
      validFrom: settledAt,
      validTo: null,
      points,
      periodType: 'MONTH',
      periodCap: points,
    },
    usage: {
      organizationId,
      beneficiaryUserId: userId,
      ruleId,
      periodKey: detail.periodKey,
      usedPoints: 0,
    },
  });
  const issuanceStore = new IssuancePostingFixtureStore(
    { profile: env.RASTA_PROVINCE_PROFILE, readIssuance },
    resolveFixture,
  );
  const issuances = new IssuancePostingSimulation(issuanceStore);
  const recovery = new RewardFixtureRecovery(purchases, issuances);
  const replay = () => recovery.replayRetained(batch, asOf, env);
  const balances = () => [
    purchases.reversal(purchase)?.balance(purchase)?.netPoints,
    issuances.reversal(award)?.balance(award)?.netPoints,
  ];
  return {
    recovery,
    replay,
    batch,
    detail,
    db,
    balances,
    purchases,
    issuances,
    readFixture,
    resolveSettlement,
    readReversal,
    readIssuance,
    resolveFixture,
    issuanceStore,
    route,
    issued,
  };
}

describe('retained initial reward signals', () => {
  it('skips rule lookup for a pre-award revocation after restart and retries only a new claim', () =>
    runWithContext(system, async () => {
      const { issuanceStore, readIssuance, issued } = retainedFixture();
      const scope = { organizationId };
      const key = { ...scope, issuanceId: issued.issuanceId };
      readIssuance.mockResolvedValueOnce({
        ...issued,
        status: 'REVOKED',
        revokedAt: '2026-04-01T00:00:00Z',
      });
      await expect(issuanceStore.deliverRevocation(key, asOf)).resolves.toStrictEqual({
        status: 'RETAINED',
        addedPoints: 0,
      });

      const saved: unknown = JSON.parse(JSON.stringify(issuanceStore.checkpoint(scope)));
      const fresh = retainedFixture();
      const restored = IssuancePostingFixtureStore.restore(
        fresh.issuanceStore.owner,
        scope,
        saved,
        asOf,
        fresh.resolveFixture,
      );
      if (!restored) throw new Error('Missing restored issuance fixture');
      const recovery = new RewardFixtureRecovery(
        fresh.purchases,
        new IssuancePostingSimulation(restored),
      );
      const next = rows[1].award;
      const issuances = [key, next].map(({ issuanceId }) => ({
        organizationId,
        issuanceId,
        status: 'ISSUED',
      }));
      const replay = () =>
        recovery.replayRetained({ ...scope, purchases: [], issuances }, asOf, env);
      fresh.readIssuance.mockImplementation(async (_tenant: string, issuanceId: string) => ({
        ...issued,
        issuanceId,
      }));
      fresh.resolveFixture.mockImplementationOnce(() => {
        throw new Error('private fixture detail');
      });
      const refused = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
      expect(await replay()).toStrictEqual({
        purchases: [],
        issuances: [refused, { status: 'REFUSED', reason: 'RULE_UNAVAILABLE' }],
        retry: true,
      });
      expect(await replay()).toStrictEqual({
        purchases: [],
        issuances: [refused, { status: 'SIMULATED', addedPoints: points, frozenPoints: points }],
        retry: false,
      });
      expect(fresh.readIssuance.mock.calls).toStrictEqual(
        [key, next, key, next].map(({ issuanceId }) => [organizationId, issuanceId]),
      );
      const nextRecord = { ...issued, ...next };
      expect(fresh.resolveFixture.mock.calls).toStrictEqual([[nextRecord], [nextRecord]]);
      expect(restored.reversal(rows[0].award)).toBeNull();
      expect(restored.reversal(next)?.balance(next)?.netPoints).toBe(points);
    }));

  it('finds missing awards outside posted history and rechecks duplicates without extra credit', () =>
    runWithContext(system, async () => {
      const { recovery, replay, balances, resolveSettlement, readIssuance } = retainedFixture();
      expect(await recovery.reconcileTenant(start, asOf)).toStrictEqual({
        purchases: [],
        issuances: [],
        next: null,
      });
      expect(await replay()).toStrictEqual({
        purchases: [{ addedPoints: points }],
        issuances: [{ status: 'SIMULATED', addedPoints: points, frozenPoints: points }],
        retry: false,
      });
      expect(await replay()).toStrictEqual({
        purchases: [{ addedPoints: 0 }],
        issuances: [{ status: 'REPLAY', addedPoints: 0, frozenPoints: points }],
        retry: false,
      });
      expect(balances()).toEqual([BigInt(points), points]);
      expect(resolveSettlement).toHaveBeenCalledTimes(2);
      expect(readIssuance).toHaveBeenCalledTimes(2);
    }));

  it('pauses purchases during an outage, then passes a frozen refusal and posts the next order once', () =>
    runWithContext(system, async () => {
      const { batch, replay, balances, purchases, resolveSettlement, readFixture } =
        retainedFixture();
      const refused = rows[1].purchase;
      const record = retainedRecord(refused);
      batch.purchases.unshift(record);
      const route = { ...refused, journalId: record.payload.payload.journalId, settledAt };
      const evidence = excludedPurchase(refused);
      resolveSettlement.mockResolvedValueOnce(route);
      readFixture.mockRejectedValueOnce(new Error('unavailable'));
      expect(await replay()).toMatchObject({
        purchases: [null],
        issuances: [{ addedPoints: points }],
        retry: true,
      });
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(balances()).toEqual([undefined, points]);

      // Empty rows cannot turn an unconfirmed decision into a final refusal.
      resolveSettlement.mockResolvedValueOnce(route);
      readFixture.mockResolvedValueOnce({
        ...evidence,
        decision: { eligible: false, reason: 'SOURCE_UNCONFIRMED' },
      });
      expect(await replay()).toMatchObject({
        purchases: [null],
        issuances: [{ status: 'REPLAY', addedPoints: 0 }],
        retry: true,
      });
      expect(resolveSettlement).toHaveBeenCalledTimes(2);

      for (const addedPoints of [points, 0]) {
        resolveSettlement.mockResolvedValueOnce(route);
        readFixture.mockResolvedValueOnce(evidence);
        expect(await replay()).toMatchObject({
          purchases: [{ status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' }, { addedPoints }],
          issuances: [{ status: 'REPLAY', addedPoints: 0 }],
          retry: false,
        });
        expect(purchases.reversal(refused)).toBeNull();
        expect(balances()).toEqual([BigInt(points), points]);
      }
    }));

  it('pauses each unavailable stream and safely retries the original batch', () =>
    runWithContext(system, async () => {
      const { batch, replay, balances, resolveSettlement, readIssuance } = retainedFixture();
      batch.purchases.push(batch.purchases[0]);
      batch.issuances.push(batch.issuances[0]);
      resolveSettlement.mockRejectedValueOnce(new Error('private owner error'));
      readIssuance.mockRejectedValueOnce(new Error('private owner error'));
      expect(await replay()).toStrictEqual({
        purchases: [null],
        issuances: [{ status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' }],
        retry: true,
      });
      expect(balances()).toEqual([undefined, undefined]);
      expect(await replay()).toMatchObject({
        purchases: [{ addedPoints: points }, { addedPoints: 0 }],
        issuances: [{ addedPoints: points }, { addedPoints: 0 }],
        retry: false,
      });
      expect(balances()).toEqual([BigInt(points), points]);
    }));

  it('keeps the healthy stream independent and credits only once across racing retries', () =>
    runWithContext(system, async () => {
      const { replay, balances, resolveSettlement } = retainedFixture();
      resolveSettlement.mockRejectedValueOnce(new Error('unavailable'));
      expect(await replay()).toMatchObject({
        purchases: [null],
        issuances: [{ addedPoints: points }],
        retry: true,
      });
      expect(balances()).toEqual([undefined, points]);
      const results = await Promise.all([replay(), replay()]);
      expect(results.map((result) => result?.purchases[0])).toEqual(
        expect.arrayContaining([{ addedPoints: 0 }, { addedPoints: points }]),
      );
      for (const result of results)
        expect(result).toMatchObject({
          issuances: [{ status: 'REPLAY', addedPoints: 0 }],
          retry: false,
        });
      expect(balances()).toEqual([BigInt(points), points]);
    }));

  it('preserves dispatcher profile and envelope checks before reading owners', () =>
    runWithContext(system, async () => {
      const { recovery, batch, resolveSettlement, readIssuance, balances } = retainedFixture();
      await recovery.replayRetained(batch, asOf, { ...env, NODE_ENV: 'production' });
      const forged = { ...batch.purchases[0], headers: {} };
      const result = await recovery.replayRetained(
        { organizationId, purchases: [forged], issuances: [] },
        asOf,
        env,
      );
      expect(result).toStrictEqual({ purchases: [null], issuances: [], retry: true });
      expect(resolveSettlement).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
      expect(balances()).toEqual([undefined, undefined]);
    }));

  it('rejects unauthorized, mixed, non-initial or over-limit batches before any delivery', async () => {
    const { recovery, replay, batch, resolveSettlement, readIssuance } = retainedFixture();
    const foreign = 'ORG-TEST-OTHER';
    expect(await runWithContext({ ...system, roles: [] }, replay)).toBeNull();
    expect(await runWithContext({ ...system, organizationId: foreign }, replay)).toBeNull();
    await runWithContext(system, async () => {
      const [record] = batch.purchases;
      const [signal] = batch.issuances;
      expect(await recovery.replayRetained(batch, new Date(NaN), env)).toBeNull();
      for (const invalid of [
        { purchases: [{ ...record, organizationId: foreign }] },
        { purchases: [{ ...record, payload: { ...record.payload, tenantId: foreign } }] },
        { issuances: [signal, { ...signal, organizationId: foreign }] },
        { issuances: [{ ...signal, status: 'REVOKED' }] },
        { purchases: Array.from({ length: purchaseHistoryMaxLimit + 1 }, () => record) },
        { issuances: Array.from({ length: issuanceHistoryMaxLimit + 1 }, () => signal) },
      ])
        expect(await recovery.replayRetained({ ...batch, ...invalid }, asOf, env)).toBeNull();
    });
    expect(resolveSettlement).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
  });

  it('never credits foreign owner evidence or already reversed and revoked sources', () =>
    runWithContext(system, async () => {
      const { replay, balances, resolveSettlement, readReversal, readIssuance, route, issued } =
        retainedFixture();
      const foreign = 'ORG-TEST-OTHER';
      resolveSettlement.mockResolvedValueOnce({ ...route, organizationId: foreign });
      readIssuance.mockResolvedValueOnce({ ...issued, organizationId: foreign });
      expect(await replay()).toMatchObject({
        purchases: [null],
        issuances: [{ status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' }],
      });
      expect(balances()).toEqual([undefined, undefined]);
      readReversal.mockReturnValue({
        ...rows[0].purchase,
        status: 'REVERSED',
        cases: ['APPLIED'],
        fullyReversed: true,
      });
      readIssuance.mockResolvedValue({
        ...issued,
        status: 'REVOKED',
        revokedAt: '2026-04-01T00:00:00Z',
      });
      expect(await replay()).toMatchObject({
        purchases: [{ addedPoints: 0 }],
        issuances: [{ status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' }],
      });
      expect(balances()).toEqual([undefined, undefined]);
    }));
});

describe('pending local reward deliveries', () => {
  const scope = { organizationId };
  let directory: string;
  beforeEach(() => {
    directory = createPendingFixtureDirectory();
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  function openStore(): PendingFixtureStore {
    return openPendingFixtureStore(directory);
  }

  async function expectInterruptedBetweenOffsets(work: () => Promise<unknown>): Promise<void> {
    // Let the first rule through, then expire the worker as the second offset starts.
    const worker = new WorkerBoundary(jest.fn());
    const active = worker.assertActive.bind(worker);
    jest
      .spyOn(worker, 'assertActive')
      .mockImplementationOnce(active)
      .mockImplementationOnce(() => {
        worker.abandon();
        active();
      });
    expect(await worker.run(work)).toBeNull();
    expect(worker.abandoned).toBe(true);
  }

  it.each([
    { delivery: 'before retirement', evaluatedAt: new Date(settledAt), retry: 'refund' },
    { delivery: 'after retirement', evaluatedAt: asOf, retry: 'refund' },
    { delivery: 'after retirement', evaluatedAt: asOf, retry: 'late settlement' },
  ])(
    'recovers via $retry when interrupted between offsets of grants delivered $delivery',
    ({ evaluatedAt, retry }) =>
      runWithContext(system, async () => {
        const { purchase, reversalId } = rows[0];
        const { orderId } = purchase;
        const later = rows[1].purchase;
        const record = retainedRecord(purchase);
        const journal = () => new RewardFixtureJournal(openStore(), env);
        const fixture = confirmedPurchases(evaluatedAt);
        expect(await journal().dispatchPurchase(record, fixture)).toStrictEqual({
          addedPoints: 12,
        });
        const before = journal().restorePurchases(scope, fixture.reversalDb);
        const frozen = before?.checkpoint(purchase);
        if (!before || !frozen) throw new Error('Missing purchase checkpoint');
        expect(frozen.details).toStrictEqual(frozenDetails);
        expect(frozen.grants).toHaveLength(2);
        expect(frozen.offsets).toStrictEqual([]);
        runWithContext(owner, () => {
          expect(before.myCompensationReceipt(orderId)).toBeNull();
          expect(before.myStatement(orderId)).toStrictEqual({
            originalPoints: '12',
            compensationPoints: '0',
            netPoints: '12',
          });
        });

        const retired = confirmedPurchases(asOf);
        const next = retainedRecord(later, retiredAt.toISOString());
        const noRule = { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' };
        expect(await journal().dispatchPurchase(next, retired)).toStrictEqual(noRule);

        // Reopen from disk with only the refund owner and the original frozen rows.
        const refund = missedAwards(new Set(), [rows[0]], frozen);
        const readFixture = jest.fn();
        const after = { ...refund.purchaseFixture, readFixture };
        const restored = () => refund.reopenPurchases(journal());
        const checkpoint = () => restored().checkpointTenant(scope);
        const reversal = {
          ...record.payload,
          eventId: 'test-reversal',
          eventName: 'SETTLEMENT_REVERSAL_APPLIED',
          aggregateType: 'SettlementReversal',
          aggregateId: reversalId,
          occurredAt: asOf.toISOString(),
          payload: { reversalId, status: 'APPLIED' },
        };
        const pending = checkpoint();
        expect(pending?.postings).toStrictEqual([frozen]);
        const unconfirmed = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
        expect(
          await journal().dispatchPurchase({ ...reversal, tenantId: 'ORG-TEST-OTHER' }, after),
        ).toStrictEqual(unconfirmed);
        expect(refund.query).not.toHaveBeenCalled();
        expect(checkpoint()).toStrictEqual(pending);

        const disk = openStore();
        const save = jest.spyOn(disk, 'savePurchase');
        const interrupted = new RewardFixtureJournal(disk, env);
        await expectInterruptedBetweenOffsets(() => interrupted.dispatchPurchase(reversal, after));
        expect(save).not.toHaveBeenCalled();
        expect(checkpoint()).toStrictEqual(pending);

        // A second interruption must also leave the live owner view unchanged,
        // even without the journal's final check before saving.
        const reopened = restored();
        await expectInterruptedBetweenOffsets(() =>
          reopened.compensate(organizationId, reversalId),
        );
        expect(reopened.checkpoint(purchase)).toStrictEqual(frozen);
        runWithContext(owner, () => {
          expect(reopened.myStatement(orderId)).toStrictEqual({
            originalPoints: '12',
            compensationPoints: '0',
            netPoints: '12',
          });
          expect(reopened.myCompensationReceipt(orderId)).toBeNull();
        });

        const foreignGrant = missedAwards(new Set(), [rows[0]], {
          details: frozen.details,
          grants: frozen.grants.map((grant, index) =>
            index === 1 ? { ...grant, id: `RWD_${'9'.repeat(26)}` } : grant,
          ),
        });
        const wrongGrant = { ...foreignGrant.purchaseFixture, readFixture };
        expect(await journal().dispatchPurchase(reversal, wrongGrant)).toStrictEqual(unconfirmed);
        expect(checkpoint()).toStrictEqual(pending);
        refund.query.mockRejectedValueOnce(new Error('private owner failure'));
        expect(await journal().dispatchPurchase(reversal, after)).toStrictEqual({
          status: 'REFUSED',
          reason: 'UPSTREAM_UNAVAILABLE',
        });
        expect(checkpoint()).toStrictEqual(pending);
        refund.query.mockResolvedValueOnce([
          { reversalId, orderId, settlementId: later.settlementId, status: 'APPLIED' },
        ]);
        expect(await journal().dispatchPurchase(reversal, after)).toStrictEqual(unconfirmed);
        expect(checkpoint()).toStrictEqual(pending);

        if (retry === 'late settlement') {
          expect(await journal().dispatchPurchase(record, after)).toStrictEqual({ addedPoints: 0 });
        } else {
          expect(await journal().dispatchPurchase(reversal, after)).toStrictEqual({
            compensatedGrants: 2,
          });
        }
        const saved = checkpoint();
        for (const delivery of [reversal, record]) {
          expect(await journal().dispatchPurchase(delivery, wrongGrant)).toStrictEqual(unconfirmed);
          expect(checkpoint()).toStrictEqual(saved);
          refund.query.mockRejectedValueOnce(new Error('private owner failure'));
          expect(await journal().dispatchPurchase(delivery, after)).toStrictEqual({
            status: 'REFUSED',
            reason: 'UPSTREAM_UNAVAILABLE',
          });
          expect(checkpoint()).toStrictEqual(saved);
        }
        expect(await journal().dispatchPurchase(reversal, after)).toStrictEqual({
          compensatedGrants: 0,
        });
        expect(await journal().dispatchPurchase(record, after)).toStrictEqual({ addedPoints: 0 });
        expect(readFixture).not.toHaveBeenCalled();
        expect(await journal().dispatchPurchase(next, retired)).toStrictEqual(noRule);
        expect(checkpoint()).toStrictEqual(saved);

        const store = restored();
        const result = store.checkpoint(purchase);
        expect(result?.compensationRef).toMatch(/^[a-f0-9]{64}$/);
        expect(result?.grants).toStrictEqual(frozen.grants);
        expect(result?.offsets).toStrictEqual(
          frozen.grants.map(({ id, points }) => ({
            grantId: id,
            points: String(-points),
          })),
        );
        for (const { ruleId, periodKey, points } of frozenDetails)
          expect(store.usedPoints({ organizationId, userId, ruleId, periodKey })).toBe(
            BigInt(points),
          );
        runWithContext(owner, () => {
          const totals = { originalPoints: '12', compensationPoints: '-12', netPoints: '0' };
          expect(store.myStatement(orderId)).toStrictEqual(totals);
          expect(store.myCompensationReceipt(orderId)).toMatchObject({
            status: 'COMPENSATED',
            receiptRef: result?.compensationRef,
            ...totals,
          });
          expect(store.myHistory({}).items).toStrictEqual([{ orderId, ...totals }]);
          expect(store.myBreakdown(orderId)).toStrictEqual({
            ...totals,
            lines: [
              { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
              { originalPoints: '7', compensationPoints: '-7', netPoints: '0' },
            ],
          });
          expect(store.myStatement(later.orderId)).toBeNull();
          expect(store.myOutcome(later.orderId)).toStrictEqual({
            eligible: false,
            status: 'NO_ELIGIBLE_RULE',
            addedPoints: '0',
          });
        });
        for (const foreign of [{ organizationId: 'ORG-TEST-OTHER' }, { userId: 'USR-TEST-OTHER' }])
          runWithContext({ ...owner, ...foreign }, () => {
            expect(store.myStatement(orderId)).toBeNull();
            expect(store.myCompensationReceipt(orderId)).toBeNull();
            expect(store.myOutcome(later.orderId)).toBeNull();
            expect(store.myHistory({}).items).toStrictEqual([]);
          });
      }),
  );

  it.each(['parts', 'rewards'] as const)(
    'cannot reopen or offset retained grants with only %s selected',
    (selected) =>
      runWithContext(system, async () => {
        const { purchase, reversalId } = rows[0];
        const { orderId } = purchase;
        const { purchaseFixture, db, query, reopenPurchases } = missedAwards();
        const journal = new RewardFixtureJournal(openStore(), env);
        const record = retainedRecord(purchase);
        expect(await journal.dispatchPurchase(record, purchaseFixture)).toEqual({
          addedPoints: points,
        });
        const store = reopenPurchases(journal);
        const saved = store.checkpointTenant(scope);
        const readDelivery = jest.fn();
        const disabled = await purchasePostingFixtureProvider(() => ({
          store,
          reservation: {
            profile: { provinceId: 'test', modules: [selected] },
            db: { transaction: jest.fn() },
            marketplace: { order: jest.fn() },
          },
          readDelivery,
          readFrozen: jest.fn(),
          readReversal: purchaseFixture.readReversal,
          resolveSettlement: purchaseFixture.resolveSettlement,
          reversalDb: db,
        })).useFactory();
        expect(await disabled.deliver(record.payload)).toBeNull();
        expect(await disabled.simulate({ organizationId, orderId, userId })).toBeNull();
        expect(await disabled.compensate(organizationId, reversalId)).toBeNull();
        expect(await disabled.reconcileTenant({ organizationId, limit: 1 })).toBeNull();
        expect(disabled.restoreForEvidence(scope, saved)).toBeNull();
        runWithContext(owner, () => {
          expect(disabled.myStatement(orderId)).toBeNull();
          expect(disabled.myHistory({}).items).toEqual([]);
          expect(store.myStatement(orderId)?.netPoints).toBe(String(points));
        });
        expect(readDelivery).not.toHaveBeenCalled();
        expect(query).not.toHaveBeenCalled();
        expect(store.checkpointTenant(scope)).toStrictEqual(saved);
      }),
  );

  function nextBatch(): ReturnType<typeof retainedFixture>['batch'] {
    const { purchase, award } = rows[1];
    return {
      organizationId,
      purchases: [retainedRecord(purchase)],
      issuances: [{ organizationId, issuanceId: award.issuanceId, status: 'ISSUED' }],
    };
  }

  it('retains a verified exclusion on its own without a grant or another delivery', () =>
    runWithContext(system, async () => {
      const { batch, recovery, readFixture, db } = retainedFixture();
      const { purchase } = rows[0];
      readFixture.mockResolvedValueOnce(excludedPurchase(purchase));
      const journal = new RewardFixtureJournal(openStore(), env);
      const delivery = { ...batch, issuances: [] };
      expect(journal.stage(delivery, asOf)).toBe(true);
      expect(await journal.resume(scope, recovery)).toMatchObject({
        purchases: [{ status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' }],
        retry: false,
        acknowledged: true,
      });
      const store = openStore();
      const reopened = new RewardFixtureJournal(store, env);
      expect(reopened.stage(delivery, asOf)).toBe(false);
      const [next] = nextBatch().purchases;
      const id = delivery.purchases[0].id;
      const payload = { ...next.payload, eventId: id };
      const conflict = { ...next, id, payload, headers: envelopeHeaders(payload) };
      expect(reopened.stage({ ...delivery, purchases: [conflict] }, asOf)).toBe(false);
      expect(store.read(organizationId)).toBeNull();
      const purchases = store.readPurchases(organizationId);
      if (!purchases) throw new Error('Missing purchase checkpoint');
      expect(reopened.acceptsPostings(organizationId, { purchases, issuances: null })).toBe(false);
      const saved = reopened.restorePurchases(scope, db);
      if (!saved) throw new Error('Missing exclusion');
      expect(saved.reversal(purchase)).toBeNull();
      const reader = {
        ...system,
        authType: 'USER' as const,
        platformUserId: true,
        roles: ['DRIVER'],
        userId,
      };
      runWithContext(reader, () => {
        expect(saved.myHistory({})).toStrictEqual({ items: [] });
        expect(saved.myOutcomeHistory({})).toStrictEqual({
          items: [
            {
              orderId: purchase.orderId,
              outcome: { eligible: false, status: 'NO_ELIGIBLE_RULE', addedPoints: '0' },
            },
          ],
        });
      });
      expect(readFixture).toHaveBeenCalledTimes(1);
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('recovers both signals after the staging process has exited', () =>
    runWithContext(system, async () => {
      const { batch, recovery, balances, resolveSettlement, readIssuance } = retainedFixture();
      const writer = startPendingWriter(directory, { kind: 'stage', batch });
      expect(await once(writer, 'exit')).toEqual([0, null]);
      const journal = new RewardFixtureJournal(openStore(), env);
      expect(journal.stage(batch, asOf)).toBe(false);
      expect(balances()).toEqual([undefined, undefined]);
      expect(await journal.resume(scope, recovery)).toMatchObject({
        purchases: [{ addedPoints: points }],
        issuances: [{ addedPoints: points }],
        retry: false,
        acknowledged: true,
      });
      expect(await new RewardFixtureJournal(openStore(), env).resume(scope, recovery)).toBeNull();
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(readIssuance).toHaveBeenCalledTimes(1);
      expect(balances()).toEqual([BigInt(points), points]);
    }));

  it('retains both histories without another delivery when the commit reply is lost', () =>
    runWithContext(system, async () => {
      const { batch, recovery, purchases, issuanceStore, db, resolveSettlement, readIssuance } =
        retainedFixture();
      const store = openStore();
      const interrupted = new RewardFixtureJournal(
        {
          ...store,
          savePostings(...args) {
            if (!store.savePostings(...args)) return false;
            throw new Error('Lost acknowledgement');
          },
        },
        env,
      );
      expect(interrupted.stage(batch, asOf)).toBe(true);
      expect(await interrupted.resume(scope, recovery)).toBeNull();
      const reopened = openStore();
      const journal = new RewardFixtureJournal(reopened, env);
      expect(reopened.read(organizationId)).toBeNull();
      expect(journal.restorePurchases(scope, db)?.checkpointTenant(scope)).toStrictEqual(
        purchases.checkpointTenant(scope),
      );
      expect(
        journal.restoreIssuances(scope, issuanceStore.owner, asOf)?.checkpoint(scope),
      ).toStrictEqual(issuanceStore.checkpoint(scope));
      expect(journal.stage(batch, asOf)).toBe(false);
      expect(await journal.resume(scope, recovery)).toBeNull();
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(readIssuance).toHaveBeenCalledTimes(1);
    }));

  it('replays a legacy pending delivery with saved histories, rechecking both owners without double credit', () =>
    runWithContext(system, async () => {
      const fixture = retainedFixture();
      const { batch, purchases, issuanceStore, resolveSettlement, readIssuance, db, detail } =
        fixture;
      const journal = new RewardFixtureJournal(openStore(), env);
      expect(journal.stage(batch, asOf)).toBe(true);
      batch.purchases[0].createdAt.setTime(0);
      batch.issuances.length = 0;
      expect(resolveSettlement).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();

      // Older writers could stop between saving both histories and removing pending.
      const legacy = openStore();
      const interrupted = new RewardFixtureJournal(
        {
          ...legacy,
          savePostings(id, pending, { clearPending, ...histories }) {
            if (clearPending) legacy.savePostings(id, pending, histories);
            return false;
          },
        },
        env,
      );
      expect(await interrupted.resume(scope, fixture.recovery)).toMatchObject({
        purchases: [{ addedPoints: points }],
        issuances: [{ addedPoints: points }],
        acknowledged: false,
      });
      const snapshot = purchases.checkpointTenant(scope);
      expect(snapshot?.postings).toMatchObject([{ details: [detail] }]);
      const resumed = new RewardFixtureJournal(openStore(), env);
      const store = resumed.restorePurchases(scope, db);
      if (!store) throw new Error('Missing completed purchases');
      expect(store.checkpointTenant(scope)).toStrictEqual(snapshot);
      const restored = new PurchasePostingSimulation(
        fixture.readFixture,
        fixture.readReversal,
        store,
        resolveSettlement,
      );
      const restart = () => {
        const awards = resumed.restoreIssuances(
          scope,
          issuanceStore.owner,
          asOf,
          fixture.resolveFixture,
        );
        if (!awards) throw new Error('Missing issuance fixture');
        return new RewardFixtureRecovery(restored, new IssuancePostingSimulation(awards));
      };
      const results = await Promise.all([
        resumed.resume(scope, restart()),
        resumed.resume(scope, restart()),
      ]);
      expect(results.map((result) => result?.acknowledged).sort()).toEqual([false, true]);
      for (const result of results)
        expect(result).toMatchObject({
          purchases: [{ addedPoints: 0 }],
          issuances: [{ status: 'REPLAY', addedPoints: 0 }],
          retry: false,
        });
      expect(await resumed.resume(scope, restart())).toBeNull();
      expect(resolveSettlement).toHaveBeenCalledTimes(3);
      expect(readIssuance).toHaveBeenCalledTimes(3);
      const reopened = new RewardFixtureJournal(openStore(), env).restorePurchases(scope, db);
      expect(reopened?.checkpointTenant(scope)).toStrictEqual(snapshot);
      expect(openStore().read(organizationId)).toBeNull();
      const usage = { ...scope, userId, ruleId: detail.ruleId, periodKey: detail.periodKey };
      expect(reopened?.usedPoints(usage)).toBe(BigInt(points));
      expect(reopened?.usedPoints({ ...usage, periodKey: '2026-04' })).toBe(0n);
      expect(reopened?.usedPoints({ ...usage, userId: 'USR-OTHER' })).toBe(0n);
      expect(fixture.balances()).toEqual([BigInt(points), points]);
    }));

  it('keeps the original delivery until both histories are durable', () =>
    runWithContext(system, async () => {
      const { batch, recovery, db, issuanceStore } = retainedFixture();
      const store = openStore();
      const savePostings = jest.fn(store.savePostings).mockReturnValue(false);
      const journal = new RewardFixtureJournal({ ...store, savePostings }, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      const pending = store.read(organizationId);
      expect(await journal.resume(scope, recovery)).toMatchObject({
        purchases: [{ addedPoints: points }],
        issuances: [{ addedPoints: points }],
        acknowledged: false,
      });
      expect(savePostings).toHaveBeenCalledTimes(1);
      expect(savePostings).toHaveBeenCalledWith(
        organizationId,
        pending,
        expect.objectContaining({ clearPending: true }),
      );
      expect(store.read(organizationId)).toBe(pending);
      expect(store.readPurchases(organizationId)).toBeNull();
      expect(store.readIssuances(organizationId)).toBeNull();
      const retry = new RewardFixtureJournal(openStore(), env);
      expect(await retry.resume(scope, recovery)).toMatchObject({
        purchases: [{ addedPoints: 0 }],
        issuances: [{ status: 'REPLAY', addedPoints: 0 }],
        acknowledged: true,
      });
      expect(
        retry.restoreIssuances(scope, issuanceStore.owner, asOf)?.checkpoint(scope),
      ).toStrictEqual(issuanceStore.checkpoint(scope));
      expect(retry.restorePurchases(scope, db)?.checkpoint(rows[0].purchase)).toMatchObject({
        purchase: rows[0].purchase,
      });
      expect(retry.stage(nextBatch(), asOf)).toBe(true);
      const empty = retainedFixture();
      expect(await retry.resume(scope, empty.recovery)).toBeNull();
      expect(empty.resolveSettlement).not.toHaveBeenCalled();
      expect(store.read(organizationId)).not.toBeNull();
    }));

  it('keeps a revocation alone, then a new award, across delivery removal and cold replay', () =>
    runWithContext(system, async () => {
      const { batch, recovery, readIssuance, issued } = retainedFixture();
      const [first, second] = rows.map(({ award }) => award);
      batch.purchases.length = 0;
      // The issuance signal is stale. Only the owner can confirm revocation.
      readIssuance.mockResolvedValueOnce({
        ...issued,
        status: 'REVOKED',
        revokedAt: '2026-04-01T00:00:00Z',
      });
      const journal = new RewardFixtureJournal(openStore(), env);
      expect(journal.stage(batch, asOf)).toBe(true);
      expect(await journal.resume(scope, recovery)).toMatchObject({
        issuances: [{ status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' }],
        acknowledged: true,
      });
      expect(openStore().read(organizationId)).toBeNull();
      expect(openStore().readPurchases(organizationId)).toBeNull();

      batch.issuances.push({ ...batch.issuances[0], issuanceId: second.issuanceId });
      const fresh = retainedFixture();
      const reopened = new RewardFixtureJournal(openStore(), env);
      expect(reopened.stage(batch, asOf)).toBe(true);
      expect(await reopened.resume(scope, fresh.recovery)).toBeNull();
      expect(fresh.readIssuance).not.toHaveBeenCalled();
      const restored = reopened.restoreIssuances(
        scope,
        fresh.issuanceStore.owner,
        asOf,
        fresh.resolveFixture,
      );
      if (!restored) throw new Error('Missing issuance checkpoint');
      const retained = restored.checkpoint(scope)?.retained;
      expect(retained).toHaveLength(1);
      const retry = new RewardFixtureRecovery(
        fresh.purchases,
        new IssuancePostingSimulation(restored),
      );
      fresh.readIssuance.mockResolvedValue({ ...issued, issuanceId: second.issuanceId });
      expect(await reopened.resume(scope, retry)).toStrictEqual({
        purchases: [],
        issuances: [{ status: 'SIMULATED', addedPoints: points, frozenPoints: points }],
        retry: false,
        acknowledged: true,
      });
      expect(fresh.readIssuance.mock.calls).toEqual([[organizationId, second.issuanceId]]);
      expect(fresh.resolveFixture).toHaveBeenCalledTimes(1);
      expect(restored.reversal(first)).toBeNull();
      expect(restored.reversal(second)?.balance(second)?.netPoints).toBe(points);
      const idle = new RewardFixtureJournal(openStore(), env);
      expect(idle.stage(batch, asOf)).toBe(false);
      expect(openStore().read(organizationId)).toBeNull();
      expect(
        idle.restoreIssuances(scope, fresh.issuanceStore.owner, asOf)?.checkpoint(scope)?.retained,
      ).toStrictEqual(retained);
    }));

  it('leaves pending, live and durable state untouched on invalid or foreign issuance history', () =>
    runWithContext(system, async () => {
      const { batch, recovery, issuanceStore, purchases, resolveSettlement, readIssuance } =
        retainedFixture();
      const { owner } = issuanceStore;
      const store = openStore();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      expect((await journal.resume(scope, recovery))?.acknowledged).toBe(true);
      const saved = store.readIssuances(organizationId);
      const snapshot = issuanceStore.checkpoint(scope);
      if (!saved || !snapshot) throw new Error('Missing issuance history');
      const orders = purchases.checkpointTenant(scope);
      const previous = store.readPurchases(organizationId);
      const foreign = { organizationId: 'ORG-TEST-OTHER' };
      const profile = { ...env.RASTA_PROVINCE_PROFILE, provinceId: 'other' };
      expect(journal.restoreIssuances(foreign, owner, asOf)).toBeNull();
      expect(journal.restoreIssuances(scope, { ...owner, profile }, asOf)).toBeNull();
      expect(journal.restoreIssuances(scope, owner, new Date(0))).toBeNull();
      const swapped = new RewardFixtureJournal({ ...store, readIssuances: () => saved }, env);
      runWithContext({ ...system, ...foreign }, () => {
        expect(store.readIssuances(organizationId)).toBeUndefined();
        expect(swapped.restoreIssuances(foreign, owner, asOf)).toBeNull();
      });
      const other = new RewardFixtureJournal(store, { ...env, RASTA_PROVINCE_PROFILE: profile });
      expect(other.stage(nextBatch(), asOf)).toBe(false);
      expect(store.read(organizationId)).toBeNull();
      expect(journal.stage(nextBatch(), asOf)).toBe(true);
      const pending = store.read(organizationId);
      const encode = (
        checkpoint: unknown,
        provinceId: string = env.RASTA_PROVINCE_PROFILE.provinceId,
      ) => {
        const body = JSON.stringify({ version: 1, provinceId, checkpoint });
        return createHash('sha256').update(body).digest('hex') + '\n' + body;
      };
      const [award] = snapshot.awards;
      const invalid = { ...award, grant: { ...award.grant, ...foreign } };
      for (const record of [
        undefined,
        saved + ' ',
        encode(snapshot, profile.provinceId),
        encode({ ...snapshot, ...foreign }),
        encode({ ...snapshot, awards: [award, invalid] }),
        encode({ ...snapshot, awards: [{ ...award, evidence: {} }] }),
      ]) {
        const corrupt = new RewardFixtureJournal({ ...store, readIssuances: () => record }, env);
        expect(corrupt.restoreIssuances(scope, owner, asOf)).toBeNull();
        expect(await corrupt.resume(scope, recovery)).toBeNull();
      }
      expect(readIssuance).toHaveBeenCalledTimes(1);
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(issuanceStore.checkpoint(scope)).toStrictEqual(snapshot);
      expect(purchases.checkpointTenant(scope)).toStrictEqual(orders);
      expect(store.read(organizationId)).toBe(pending);
      expect(store.readPurchases(organizationId)).toBe(previous);
      expect(store.readIssuances(organizationId)).toBe(saved);
      expect(journal.restoreIssuances(scope, owner, asOf)?.checkpoint(scope)).toStrictEqual(
        snapshot,
      );
    }));

  it('refuses corrupt, foreign and cross-profile purchase state before replay', () =>
    runWithContext(system, async () => {
      const { batch, recovery, purchases, db, resolveSettlement } = retainedFixture();
      const store = openStore();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      expect((await journal.resume(scope, recovery))?.acknowledged).toBe(true);
      const saved = store.readPurchases(organizationId);
      if (!saved) throw new Error('Missing purchase fixture');
      const snapshot = purchases.checkpointTenant(scope);
      const foreign = { organizationId: 'ORG-TEST-OTHER' };
      expect(journal.restorePurchases(foreign, db)).toBeNull();
      const other = new RewardFixtureJournal(store, {
        ...env,
        RASTA_PROVINCE_PROFILE: { ...env.RASTA_PROVINCE_PROFILE, provinceId: 'other' },
      });
      expect(other.restorePurchases(scope, db)).toBeNull();
      runWithContext({ ...system, ...foreign }, () => {
        expect(store.readPurchases(organizationId)).toBeUndefined();
        expect(journal.restorePurchases(scope, db)).toBeNull();
        const swapped = new RewardFixtureJournal({ ...store, readPurchases: () => saved }, env);
        expect(swapped.restorePurchases(foreign, db)).toBeNull();
        expect(
          PurchasePostingFixtureStore.restoreTenant(db, foreign, { ...snapshot, ...foreign }),
        ).toBeNull();
      });
      const corrupt = new RewardFixtureJournal({ ...store, readPurchases: () => saved + ' ' }, env);
      expect(other.stage(nextBatch(), asOf)).toBe(false);
      expect(corrupt.stage(nextBatch(), asOf)).toBe(false);
      expect(store.read(organizationId)).toBeNull();
      expect(journal.stage(nextBatch(), asOf)).toBe(true);
      expect(corrupt.restorePurchases(scope, db)).toBeNull();
      expect(await corrupt.resume(scope, recovery)).toBeNull();
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(store.readPurchases(organizationId)).toBe(saved);
    }));

  it('keeps purchases when issuance dispatch throws and retries the first claim on the cap', () =>
    runWithContext(system, async () => {
      const { batch, recovery, replay, db, balances, readIssuance, issued, issuances } =
        retainedFixture();
      const [first, second] = rows.map(({ award }) => award);
      batch.issuances.push({ ...batch.issuances[0], issuanceId: second.issuanceId });
      readIssuance.mockImplementation(async (_tenant: string, issuanceId: string) => ({
        ...issued,
        issuanceId,
      }));
      const store = openStore();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      const pending = store.read(organizationId);
      const dispatch = jest
        .spyOn(LocalIssuanceDispatcher.prototype, 'dispatch')
        .mockImplementationOnce(() => {
          throw new Error('private issuance dispatch details');
        });
      try {
        expect(await journal.resume(scope, recovery)).toStrictEqual({
          purchases: [{ addedPoints: points }],
          issuances: [null],
          retry: true,
          acknowledged: false,
        });
      } finally {
        dispatch.mockRestore();
      }
      expect(store.read(organizationId)).not.toBe(pending);
      expect(store.read(organizationId)).not.toContain(batch.purchases[0].aggregateId);
      expect(readIssuance).not.toHaveBeenCalled();
      expect(balances()).toEqual([BigInt(points), undefined]);

      const capped = { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' };
      const restarted = new RewardFixtureJournal(openStore(), env);
      expect(await restarted.resume(scope, recovery)).toStrictEqual({
        purchases: [],
        issuances: [{ status: 'SIMULATED', addedPoints: points, frozenPoints: points }, capped],
        retry: false,
        acknowledged: true,
      });
      expect(readIssuance.mock.calls).toEqual(
        [first, second].map(({ issuanceId }) => [organizationId, issuanceId]),
      );
      expect(store.read(organizationId)).toBeNull();
      expect(await replay()).toStrictEqual({
        purchases: [{ addedPoints: 0 }],
        issuances: [{ status: 'REPLAY', addedPoints: 0, frozenPoints: points }, capped],
        retry: false,
      });
      expect(balances()).toEqual([BigInt(points), points]);
      expect(issuances.reversal(second)).toBeNull();
      expect(db.$queryRaw).not.toHaveBeenCalled();
      expect(db.$executeRaw).not.toHaveBeenCalled();
    }));

  it('keeps a failed rule lookup pending, then restores the tenant and awards only once within the cap', () =>
    runWithContext(system, async () => {
      const {
        batch,
        recovery,
        purchases,
        resolveSettlement,
        issuanceStore,
        resolveFixture,
        readIssuance,
        issued,
      } = retainedFixture();
      const [first, second] = rows.map(({ award }) => award);
      batch.issuances.push({ ...batch.issuances[0], issuanceId: second.issuanceId });
      readIssuance.mockImplementation(async (_tenant: string, issuanceId: string) => ({
        ...issued,
        issuanceId,
      }));
      resolveFixture.mockImplementationOnce(() => {
        throw new Error('private resolver details');
      });
      const store = openStore();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      const pending = store.read(organizationId);
      expect(await journal.resume(scope, recovery)).toStrictEqual({
        purchases: [expect.objectContaining({ addedPoints: points })],
        issuances: [{ status: 'REFUSED', reason: 'RULE_UNAVAILABLE' }],
        retry: true,
        acknowledged: false,
      });
      expect(store.read(organizationId)).not.toBe(pending);
      expect(store.read(organizationId)).not.toContain(batch.purchases[0].aggregateId);
      const checkpoint = issuanceStore.checkpoint(scope);
      expect(checkpoint?.awards).toEqual([]);
      const restarted = new RewardFixtureJournal(openStore(), env);
      const foreign = { ...system, organizationId: 'ORG-TEST-OTHER' };
      await runWithContext(foreign, async () => {
        expect(await restarted.resume(scope, recovery)).toBeNull();
        expect(
          IssuancePostingFixtureStore.restore(
            issuanceStore.owner,
            scope,
            checkpoint,
            asOf,
            resolveFixture,
          ),
        ).toBeNull();
      });
      expect(readIssuance.mock.calls).toEqual([[organizationId, first.issuanceId]]);
      const restored = IssuancePostingFixtureStore.restore(
        issuanceStore.owner,
        scope,
        checkpoint,
        asOf,
        resolveFixture,
      );
      if (!restored) throw new Error('Missing restored issuance fixture');
      const resume = new RewardFixtureRecovery(purchases, new IssuancePostingSimulation(restored));
      const capped = { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' };
      const interrupted = new RewardFixtureJournal(
        { ...openStore(), savePostings: () => false },
        env,
      );
      expect(await interrupted.resume(scope, resume)).toMatchObject({
        purchases: [],
        issuances: [{ status: 'SIMULATED', addedPoints: points, frozenPoints: points }, capped],
        retry: false,
        acknowledged: false,
      });
      expect(await restarted.resume(scope, resume)).toMatchObject({
        purchases: [],
        issuances: [{ status: 'REPLAY', addedPoints: 0, frozenPoints: points }, capped],
        retry: false,
        acknowledged: true,
      });
      expect(readIssuance.mock.calls).toEqual(
        [first, first, second, first, second].map(({ issuanceId }) => [organizationId, issuanceId]),
      );
      expect(resolveSettlement).toHaveBeenCalledTimes(1);
      expect(restored.reversal(first)?.balance(first)?.netPoints).toBe(points);
      expect(restored.reversal(second)).toBeNull();
      expect(store.read(organizationId)).toBeNull();
    }));

  it('persists an exclusion-only batch across journal restart and direct redelivery', () =>
    runWithContext(system, async () => {
      const { batch, recovery, issued, issuanceStore, readIssuance, resolveFixture } =
        retainedFixture();
      const delivery = { ...batch, purchases: [] };
      const refusal = { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' };
      resolveFixture.mockReturnValueOnce(null);
      const journal = new RewardFixtureJournal(openStore(), env);
      expect(journal.stage(delivery, asOf)).toBe(true);
      expect(await journal.resume(scope, recovery)).toMatchObject({
        issuances: [refusal],
        retry: false,
        acknowledged: true,
      });

      const reopened = new RewardFixtureJournal(openStore(), env);
      const { owner } = issuanceStore;
      expect(
        reopened.restoreIssuances(scope, owner, asOf, resolveFixture)?.checkpoint(scope),
      ).toStrictEqual({ ...scope, awards: [], retained: [], excluded: [issued] });
      expect(reopened.stage(delivery, asOf)).toBe(false);
      await expect(
        reopened.dispatchIssuance(batch.issuances[0], asOf, { owner, resolveFixture }),
      ).resolves.toStrictEqual(refusal);
      expect(readIssuance).toHaveBeenCalledTimes(2);
      const revocation = { ...issued, status: 'REVOKED', revokedAt: '2026-04-01T00:00:00Z' };
      readIssuance.mockResolvedValueOnce(revocation);
      await expect(
        reopened.dispatchIssuance({ ...batch.issuances[0], status: 'REVOKED' }, asOf, {
          owner,
          resolveFixture,
        }),
      ).resolves.toStrictEqual({ status: 'RETAINED', addedPoints: 0 });
      expect(
        reopened.restoreIssuances(scope, owner, asOf, resolveFixture)?.checkpoint(scope),
      ).toStrictEqual({ ...scope, awards: [], retained: [revocation], excluded: [issued] });
      expect(resolveFixture).toHaveBeenCalledTimes(1);
    }));

  it('retries a direct resolver outage after restart and persists only the confirmed exclusion', () =>
    runWithContext(system, async () => {
      const { batch, issuanceStore, issued, resolveFixture } = retainedFixture();
      const { owner } = issuanceStore;
      const dispatch = () =>
        new RewardFixtureJournal(openStore(), env).dispatchIssuance(batch.issuances[0], asOf, {
          owner,
          resolveFixture,
        });
      resolveFixture
        .mockImplementationOnce(() => {
          throw new Error('private fixture error');
        })
        .mockReturnValueOnce(null);
      await expect(dispatch()).resolves.toStrictEqual({
        status: 'REFUSED',
        reason: 'RULE_UNAVAILABLE',
      });
      expect(openStore().readIssuances(organizationId)).toBeNull();
      const excluded = { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' };
      await expect(dispatch()).resolves.toStrictEqual(excluded);
      await expect(dispatch()).resolves.toStrictEqual(excluded);
      expect(resolveFixture).toHaveBeenCalledTimes(2);
      expect(
        new RewardFixtureJournal(openStore(), env)
          .restoreIssuances(scope, owner, asOf, resolveFixture)
          ?.checkpoint(scope),
      ).toStrictEqual({ ...scope, awards: [], retained: [], excluded: [issued] });
    }));

  it('advances past a confirmed missing rule without consuming the next issuance’s capacity', () =>
    runWithContext(system, async () => {
      const { batch, recovery, resolveFixture, readIssuance, issued, issuances } =
        retainedFixture();
      const second = rows[1].award;
      batch.issuances.push({ ...batch.issuances[0], issuanceId: second.issuanceId });
      readIssuance.mockResolvedValueOnce(issued).mockResolvedValueOnce({ ...issued, ...second });
      resolveFixture.mockReturnValueOnce(null);
      const journal = new RewardFixtureJournal(openStore(), env);
      expect(journal.stage(batch, asOf)).toBe(true);
      expect(await journal.resume(scope, recovery)).toMatchObject({
        issuances: [
          { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' },
          { status: 'SIMULATED', addedPoints: points, frozenPoints: points },
        ],
        retry: false,
        acknowledged: true,
      });
      expect(issuances.reversal(rows[0].award)).toBeNull();
      expect(issuances.reversal(second)?.balance(second)?.netPoints).toBe(points);
      expect(await journal.resume(scope, recovery)).toBeNull();
    }));

  it('cannot acknowledge a newly staged copy with a stale delivery', () =>
    runWithContext(system, async () => {
      const { batch, recovery, balances } = retainedFixture();
      const store = openStore();
      const journal = new RewardFixtureJournal(store, env);
      expect(journal.stage(batch, asOf)).toBe(true);
      const original = store.read(organizationId);
      if (!original) throw new Error('Missing staged delivery');
      const delayed = journal.resume(scope, recovery);
      expect(store.remove(organizationId, original)).toBe(true);
      expect(journal.stage(batch, asOf)).toBe(true);
      expect(await delayed).toMatchObject({ acknowledged: false });
      expect(await journal.resume(scope, recovery)).toMatchObject({ acknowledged: true });
      expect(balances()).toEqual([BigInt(points), points]);
    }));

  it('holds the original cutoff through an outage and refuses to replace a pending batch', () =>
    runWithContext(system, async () => {
      const { batch, recovery, balances, readIssuance } = retainedFixture();
      const cutoff = new Date(Date.parse(settledAt) - 1);
      const journal = new RewardFixtureJournal(openStore(), env);
      expect(journal.stage(batch, cutoff)).toBe(true);
      cutoff.setTime(asOf.getTime());
      readIssuance.mockRejectedValueOnce(new Error('unavailable'));
      expect(await journal.resume(scope, recovery)).toMatchObject({
        retry: true,
        acknowledged: false,
      });
      const restarted = new RewardFixtureJournal(openStore(), env);
      expect(restarted.stage(batch, asOf)).toBe(false);
      expect(await restarted.resume(scope, recovery)).toMatchObject({
        purchases: [],
        issuances: [{ status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' }],
        acknowledged: true,
      });
      expect(balances()).toEqual([BigInt(points), undefined]);
    }));

  it('rejects invalid siblings before saving and never dispatches damaged or foreign records', () =>
    runWithContext(system, async () => {
      const { batch, recovery, resolveSettlement, readIssuance, balances } = retainedFixture();
      const store = openStore();
      const journal = new RewardFixtureJournal(store, env);
      const record = batch.purchases[0];
      const foreign = 'ORG-TEST-OTHER';
      const changedClaim = (changes: Partial<typeof record.payload.payload>) => ({
        ...record,
        payload: { ...record.payload, payload: { ...record.payload.payload, ...changes } },
      });
      for (const invalid of [
        { purchases: [record, { ...record, headers: {} }] },
        { purchases: [changedClaim({ netAmountMinor: '98' })] },
        { purchases: [changedClaim({ payerOrganizationId: foreign })] },
        { purchases: [changedClaim({ settlementId: rows[1].purchase.settlementId })] },
        { issuances: [{ ...batch.issuances[0], organizationId: foreign }] },
        { issuances: [{ ...batch.issuances[0], status: 'REVOKED' }] },
        { purchases: [], issuances: [] },
      ])
        expect(journal.stage({ ...batch, ...invalid }, asOf)).toBe(false);
      expect(store.read(organizationId)).toBeNull();
      expect(journal.stage(batch, asOf)).toBe(true);
      const saved = store.read(organizationId);
      if (!saved) throw new Error('Missing staged delivery');
      const resume = () => journal.resume(scope, recovery);
      expect(await runWithContext({ ...system, roles: [] }, resume)).toBeNull();
      for (const profile of [
        { ...env.RASTA_PROVINCE_PROFILE, provinceId: 'other' },
        { provinceId: 'test', modules: ['parts', 'rewards'] as const },
      ]) {
        const other = new RewardFixtureJournal(store, { ...env, RASTA_PROVINCE_PROFILE: profile });
        expect(await other.resume(scope, recovery)).toBeNull();
      }
      expect(
        await runWithContext({ ...system, organizationId: foreign }, async () => {
          expect(store.create(foreign, saved)).toBe(true);
          return journal.resume({ organizationId: foreign }, recovery);
        }),
      ).toBeNull();
      expect(store.remove(organizationId, saved)).toBe(true);
      for (const corrupted of [saved.slice(0, -1), saved.replace(String(asOf.getTime()), '0')]) {
        expect(store.create(organizationId, corrupted)).toBe(true);
        expect(await resume()).toBeNull();
        expect(journal.stage(batch, asOf)).toBe(false);
        expect(openStore().read(organizationId)).toBe(corrupted);
        expect(store.remove(organizationId, corrupted)).toBe(true);
      }
      expect(resolveSettlement).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
      expect(balances()).toEqual([undefined, undefined]);
    }));

  it('keeps production and non-SYSTEM callers out of storage', async () => {
    const { batch, recovery, issuanceStore } = retainedFixture();
    const store = {
      read: jest.fn(),
      create: jest.fn(),
      replace: jest.fn(),
      remove: jest.fn(),
      readPurchases: jest.fn(),
      readIssuances: jest.fn(),
      savePostings: jest.fn(),
    };
    const denied = async (journal: RewardFixtureJournal) => {
      expect(journal.restoreIssuances(scope, issuanceStore.owner, asOf)).toBeNull();
      expect(journal.stage(batch, asOf)).toBe(false);
      expect(await journal.resume(scope, recovery)).toBeNull();
      expect(await journal.run(scope, recovery, 1)).toBeNull();
    };
    await denied(new RewardFixtureJournal(store, env));
    await runWithContext(system, () =>
      denied(new RewardFixtureJournal(store, { ...env, NODE_ENV: 'production' })),
    );
    expect(store.create).not.toHaveBeenCalled();
    expect(store.read).not.toHaveBeenCalled();
    expect(store.readPurchases).not.toHaveBeenCalled();
    expect(store.readIssuances).not.toHaveBeenCalled();
    expect(store.savePostings).not.toHaveBeenCalled();
    expect(store.replace).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
  });
});
