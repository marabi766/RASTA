import { type Prisma, PrismaClient } from '../src/generated/prisma';
import {
  decidePurchasePoints,
  type PurchasePointsDecision,
  type PurchasePointsReader,
} from '../src/reward/purchase-points';
import { purchaseSnapshotReader } from '../src/reward/purchase-snapshot';
import { asActor, id, ITEST_ACTOR, ownerDatabaseUrl, tenants } from './helpers';

type Tx = Prisma.TransactionClient;
const { a: buyer, b: supplier, c: foreign } = tenants();
const profile = { provinceId: 'test', modules: ['parts', 'rewards'] };
const source = {
  organizationId: buyer,
  triggerEvent: 'ORDER_COMPLETED',
  sourceReference: id('ORD'),
} as const;
const march = new Date('2026-03-01T00:00:00Z');
const april = new Date('2026-04-01T00:00:00Z');

// Check DML in this transaction only, including updates and writes outside the reward tables.
async function writes(tx: Tx): Promise<bigint> {
  const [row] = await tx.$queryRaw<{ count: bigint }[]>`
    SELECT COALESCE(SUM(n_tup_ins + n_tup_upd + n_tup_del), 0)::bigint AS count
      FROM pg_stat_xact_user_tables
  `;
  return row!.count;
}

async function preview(
  tx: Tx,
  at: Date,
  orderId = source.sourceReference,
): Promise<PurchasePointsDecision> {
  const completedAt = at.toISOString();
  const transactionId = id('TXN');
  const settlementId = id('STL');
  const amounts = {
    organizationId: buyer,
    currency: 'IRR',
    grossAmountMinor: 9007199254740993n,
    netAmountMinor: 9007199254740992n,
    commissionAmountMinor: 1n,
  };
  const payload = {
    orderId,
    settlementId,
    buyerOrganizationId: buyer,
    supplierOrganizationId: supplier,
    totalAmountMinor: amounts.grossAmountMinor.toString(),
    commissionAmountMinor: amounts.commissionAmountMinor.toString(),
    netAmountMinor: amounts.netAmountMinor.toString(),
    currency: amounts.currency,
    completedAt,
  };
  const event = {
    eventId: id('EVT'),
    eventName: source.triggerEvent,
    eventVersion: 1,
    producer: 'marketplace-service',
    aggregateType: 'Order',
    aggregateId: orderId,
    tenantId: buyer,
    correlationId: id('COR'),
    occurredAt: completedAt,
    actor: { type: 'USER', id: 'USR-TEST-OTHER' },
    payload,
  };
  const reader: PurchasePointsReader = {
    order: async () => ({
      ...payload,
      id: orderId,
      placedBy: ITEST_ACTOR,
      economicTransactionId: transactionId,
      economicSettlementId: settlementId,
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
      payerOrganizationId: buyer,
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
    snapshot: purchaseSnapshotReader(tx),
  };
  const before = await writes(tx);
  const decision = await decidePurchasePoints(event, profile, reader, at);
  expect(await writes(tx)).toBe(before);
  return decision;
}

describe('purchase points snapshot', () => {
  // Only the owner can create TEMP tables. Copy types without data or triggers.
  const db = new PrismaClient({ datasources: { db: { url: ownerDatabaseUrl() } } });
  afterAll(async () => db.$disconnect());

  function fixture(check: (tx: Tx) => Promise<void>): Promise<void> {
    return asActor({ organizationId: buyer }, () =>
      db.$transaction(async (tx) => {
        await tx.$executeRaw`CREATE TEMP TABLE reward_evaluation_cutover ON COMMIT DROP AS TABLE public.reward_evaluation_cutover WITH NO DATA`;
        await tx.$executeRaw`CREATE TEMP TABLE reward_source_evaluation ON COMMIT DROP AS TABLE public.reward_source_evaluation WITH NO DATA`;
        await tx.$executeRaw`CREATE TEMP TABLE reward_rule ON COMMIT DROP AS TABLE public.reward_rule WITH NO DATA`;
        await tx.$executeRaw`CREATE TEMP TABLE reward_rule_status_history ON COMMIT DROP AS TABLE public.reward_rule_status_history WITH NO DATA`;
        await tx.$executeRaw`CREATE TEMP TABLE reward ON COMMIT DROP AS TABLE public.reward WITH NO DATA`;
        await check(tx);
      }),
    );
  }

  it('distinguishes missing cutover, pre-cutover and an empty rule set at cutover', () =>
    fixture(async (tx) => {
      expect(await purchaseSnapshotReader(tx)(source, ITEST_ACTOR, march)).toBeNull();
      expect(await preview(tx, march)).toEqual({ eligible: false, reason: 'UPSTREAM_UNAVAILABLE' });
      await tx.$executeRaw`INSERT INTO pg_temp.reward_evaluation_cutover (singleton, cutover_at) VALUES (true, ${april})`;
      expect(await preview(tx, march)).toEqual({ eligible: false, reason: 'OUTSIDE_WINDOW' });
      expect(await preview(tx, april)).toEqual({ eligible: false, reason: 'NO_ELIGIBLE_RULE' });
    }));

  it('exhausts only this buyer’s monthly cap and resolves status at completion, including ties', () =>
    fixture(async (tx) => {
      await tx.$executeRaw`INSERT INTO pg_temp.reward_evaluation_cutover (singleton, cutover_at) VALUES (true, ${march})`;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type, points,
          period_cap, period_type, valid_from, status) VALUES
          ('global', NULL, 'ORDER_COMPLETED', 'POINTS', 15, 20, 'MONTH', ${march}, 'INACTIVE'),
          ('other', ${foreign}, 'ORDER_COMPLETED', 'POINTS', 15, NULL, NULL, ${march}, 'ACTIVE'),
          ('late', ${buyer}, 'ORDER_COMPLETED', 'POINTS', 15, NULL, NULL, ${march}, 'ACTIVE')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_rule_status_history (id, rule_id, status, effective_at) VALUES
          (1, 'global', 'INACTIVE', ${march}), (2, 'global', 'ACTIVE', ${march}),
          (3, 'global', 'INACTIVE', '2026-05-01'), (4, 'other', 'ACTIVE', ${march}),
          (5, 'late', 'ACTIVE', '2026-05-01')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (organization_id, user_id, rule_id, points, period_key) VALUES
          (${buyer}, ${ITEST_ACTOR}, 'global', 7, '2026-03'),
          (${buyer}, ${ITEST_ACTOR}, 'global', 13, '2026-03'),
          (${buyer}, 'USR-TEST-OTHER', 'global', 20, '2026-04'),
          (${foreign}, ${ITEST_ACTOR}, 'global', 20, '2026-04')
      `;
      const next = id('ORD');
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_source_evaluation (organization_id, trigger_event, source_reference, outcome) VALUES
          (${foreign}, 'ORDER_COMPLETED', ${next}, 'NO_RULE'),
          (${buyer}, 'USAGE_RECORDED', ${next}, 'NO_RULE')
      `;
      const snapshot = purchaseSnapshotReader(tx);
      await asActor({ organizationId: foreign }, async () => {
        expect(await snapshot(source, ITEST_ACTOR, march)).toBeNull();
      });
      const state = await snapshot(source, ITEST_ACTOR, march);
      expect(state?.rules.map((rule) => rule.id)).toEqual(['global']);
      expect(state?.pointsInPeriod('global', '2026-03')).toBe(20);
      expect(await preview(tx, march)).toEqual({ eligible: false, reason: 'NO_ELIGIBLE_RULE' });
      expect(await preview(tx, april, next)).toEqual({
        eligible: true,
        source: { ...source, sourceReference: next },
        userId: ITEST_ACTOR,
        candidates: [{ ruleId: 'global', points: 15, periodKey: '2026-04' }],
      });
    }));

  it('refuses a replay after NO_RULE even when a buyer rule now qualifies', () =>
    fixture(async (tx) => {
      await tx.$executeRaw`INSERT INTO pg_temp.reward_evaluation_cutover (singleton, cutover_at) VALUES (true, ${march})`;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type, points,
          period_cap, period_type, valid_from, status)
        VALUES ('daily', ${buyer}, 'ORDER_COMPLETED', 'POINTS', 15, 20, 'DAY', ${march}, 'ACTIVE')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_rule_status_history (id, rule_id, status, effective_at)
        VALUES (1, 'daily', 'ACTIVE', ${march})
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (organization_id, user_id, rule_id, points, period_key)
        VALUES (${buyer}, ${ITEST_ACTOR}, 'daily', 12, '2026-03-01')
      `;
      expect(await preview(tx, march)).toEqual({
        eligible: true,
        source,
        userId: ITEST_ACTOR,
        candidates: [{ ruleId: 'daily', points: 8, periodKey: '2026-03-01' }],
      });
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_source_evaluation (organization_id, trigger_event, source_reference, origin, event_id, outcome)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${source.sourceReference}, 'EVENT', ${id('EVT')}, 'NO_RULE')
      `;
      expect(await preview(tx, march)).toEqual({ eligible: false, reason: 'ALREADY_EVALUATED' });
    }));

  it('uses UTC occurrence before ambiguous legacy keys across the ISO week-year boundary', () =>
    fixture(async (tx) => {
      const start = new Date('2018-12-31T00:00:00Z');
      await tx.$executeRaw`INSERT INTO pg_temp.reward_evaluation_cutover (singleton, cutover_at) VALUES (true, ${start})`;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type, points,
          period_cap, period_type, valid_from, status)
        VALUES ('weekly', ${buyer}, 'ORDER_COMPLETED', 'POINTS', 15, 20, 'WEEK', ${start}, 'ACTIVE')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_rule_status_history (id, rule_id, status, effective_at)
        VALUES (1, 'weekly', 'ACTIVE', ${start})
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_source_evaluation (organization_id, trigger_event, source_reference, occurred_at) VALUES
          (${buyer}, 'ORDER_COMPLETED', 'old', '2018-01-01'),
          (${foreign}, 'ORDER_COMPLETED', 'unknown', '2018-01-01')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (organization_id, user_id, rule_id, trigger_event, source_reference,
          points, period_key, occurred_at) VALUES
          (${buyer}, ${ITEST_ACTOR}, 'weekly', 'ORDER_COMPLETED', 'old', 20, '2018-W01', NULL),
          (${buyer}, ${ITEST_ACTOR}, 'weekly', 'ORDER_COMPLETED', 'unknown', 7, '2018-W01', NULL),
          (${buyer}, ${ITEST_ACTOR}, 'weekly', 'ORDER_COMPLETED', 'start', 5, '2019-W01', ${start}),
          (${buyer}, ${ITEST_ACTOR}, 'weekly', 'ORDER_COMPLETED', 'end', 20, '2019-W02', '2019-01-07')
      `;
      expect(await preview(tx, start)).toEqual({
        eligible: true,
        source,
        userId: ITEST_ACTOR,
        candidates: [{ ruleId: 'weekly', points: 8, periodKey: '2019-W01' }],
      });
    }));
});
