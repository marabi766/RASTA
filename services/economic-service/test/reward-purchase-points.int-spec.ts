import { createSystemContext, getContext, runWithContext } from '@rasta/nest-common';
import { type Prisma, PrismaClient, type SettlementReversalStatus } from '../src/generated/prisma';
import { decidePurchasePoints, type PurchasePointsReader } from '../src/reward/purchase-points';
import { previewPurchasePoints } from '../src/reward/purchase-preview';
import { purchaseSettlementReader } from '../src/reward/purchase-settlement';
import { asActor, id, ITEST_ACTOR, ownerDatabaseUrl, tenants } from './helpers';

const { a: buyer, b: supplier, c: foreign } = tenants();
const orderId = id('ORD');
const transactionId = id('TXN');
const settlementId = id('STL');
const at = new Date('2026-03-01T00:00:00.000Z');
const completedAt = at.toISOString();
const gross = 9007199254740993n;
const event = {
  eventId: id('EVT'),
  eventName: 'ORDER_COMPLETED',
  eventVersion: 1,
  producer: 'marketplace-service',
  aggregateType: 'Order',
  aggregateId: orderId,
  tenantId: buyer,
  correlationId: id('COR'),
  occurredAt: completedAt,
  actor: { type: 'USER', id: 'USR-TEST-OTHER' },
  payload: {
    orderId,
    settlementId,
    buyerOrganizationId: buyer,
    supplierOrganizationId: supplier,
    totalAmountMinor: gross.toString(),
    commissionAmountMinor: '1',
    netAmountMinor: (gross - 1n).toString(),
    currency: 'IRR',
    completedAt,
  },
};

const profile = { provinceId: 'test', modules: ['parts', 'rewards'] };
const ownerOrder = {
  id: orderId,
  buyerOrganizationId: buyer,
  supplierOrganizationId: supplier,
  placedBy: ITEST_ACTOR,
  totalAmountMinor: gross.toString(),
  currency: 'IRR',
  economicTransactionId: transactionId,
  economicSettlementId: settlementId,
  status: 'COMPLETED',
  confirmedAt: completedAt,
  receiptConfirmedAt: completedAt,
  completedAt,
  cancelledAt: null,
  openDisputeId: null,
  returnClear: true,
};

function preview(tx: Prisma.TransactionClient) {
  const snapshot = jest.fn().mockResolvedValue({
    cutoverAt: at,
    evaluated: false,
    rules: [
      {
        id: 'rule',
        organizationId: buyer,
        triggerEvent: event.eventName,
        rewardType: 'POINTS',
        points: 15,
        creditPerPointMinor: null,
        periodType: null,
        periodCap: null,
        condition: null,
        validFrom: at,
        validTo: null,
        status: 'ACTIVE',
        statusHistory: [{ id: 1n, status: 'ACTIVE', effectiveAt: at }],
      },
    ],
    pointsInPeriod: () => 0,
  });
  const reader: PurchasePointsReader = {
    order: async () => ownerOrder,
    settlement: purchaseSettlementReader(tx),
    snapshot,
  };
  return { reader, snapshot, decide: () => decidePurchasePoints(event, profile, reader, at) };
}

interface Seed {
  transactionOwner?: string;
  settlementOwner?: string;
  payer?: string;
  payee?: string;
  reference?: string;
  sourceType?: string;
  transactionType?: string;
  businessLine?: string;
  status?: string;
  linkedTransaction?: string;
  settlement?: string;
  transactionGross?: bigint;
  settlementGross?: bigint;
  commission?: bigint;
  reversal?: SettlementReversalStatus;
  quarantine?: { table: 'settlement' | 'commission'; rowId: string; reason: string };
}

// Clone only column types in the test session. This permits inconsistent evidence
// without writing posted records, creating journals or disabling a single trigger.
async function seed(tx: Prisma.TransactionClient, change: Seed): Promise<void> {
  await tx.$executeRaw`CREATE TEMP TABLE "transaction" ON COMMIT DROP AS TABLE public."transaction" WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement ON COMMIT DROP AS TABLE public.settlement WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement_reversal ON COMMIT DROP AS TABLE public.settlement_reversal WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement_creation_quarantine ON COMMIT DROP AS TABLE public.settlement_creation_quarantine WITH NO DATA`;

  const transactionGross = change.transactionGross ?? gross;
  const settlementGross = change.settlementGross ?? gross;
  const commission = change.commission ?? 1n;
  await tx.$executeRaw`
    INSERT INTO pg_temp."transaction" (id, organization_id, counterparty_organization_id,
      source_type, source_reference, transaction_type, business_line, status,
      gross_amount_minor, commission_amount_minor, net_amount_minor, currency)
    VALUES (${transactionId}, ${change.transactionOwner ?? buyer}, ${supplier},
      ${change.sourceType ?? 'ORDER'}, ${change.reference ?? orderId},
      ${change.transactionType ?? 'MARKETPLACE_ORDER'}::"TransactionType",
      ${change.businessLine ?? 'PARTS'}::"BusinessLine",
      ${change.status ?? 'SETTLED'}::"TransactionStatus",
      ${transactionGross}, 1, ${transactionGross - 1n}, 'IRR')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement (id, organization_id, transaction_id,
      payer_organization_id, payee_organization_id,
      gross_amount_minor, commission_amount_minor, net_amount_minor, currency)
    VALUES (${change.settlement ?? settlementId}, ${change.settlementOwner ?? buyer},
      ${change.linkedTransaction ?? transactionId}, ${change.payer ?? buyer},
      ${change.payee ?? supplier}, ${settlementGross}, ${commission},
      ${settlementGross - commission}, 'IRR')
  `;
  // By default only an unrelated transaction is quarantined.
  const { table, rowId, reason } = change.quarantine ?? {
    table: 'settlement',
    rowId: id('STL'),
    reason: 'JOURNAL_MISSING',
  };
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement_creation_quarantine (source_table, row_id, transaction_id, reason)
    VALUES (${table}, ${rowId}, ${change.quarantine ? transactionId : id('TXN')}, ${reason})
  `;
  // Unrelated cases must never veto this order. A rejection cannot mask a later case.
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
    VALUES (${foreign}, ${transactionId}, ${settlementId}, 'OPEN'),
           (${buyer}, ${id('TXN')}, ${id('STL')}, 'APPLIED')
  `;
  if (change.reversal) {
    await tx.$executeRaw`
      INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
      VALUES (${buyer}, ${transactionId}, ${settlementId}, 'REJECTED'),
             (${buyer}, ${transactionId}, ${settlementId}, ${change.reversal}::"SettlementReversalStatus")
    `;
  }
}

async function seedMonthlyRule(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`CREATE TEMP TABLE reward_evaluation_cutover ON COMMIT DROP AS TABLE public.reward_evaluation_cutover WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward_source_evaluation ON COMMIT DROP AS TABLE public.reward_source_evaluation WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward_rule ON COMMIT DROP AS TABLE public.reward_rule WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward_rule_status_history ON COMMIT DROP AS TABLE public.reward_rule_status_history WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward ON COMMIT DROP AS TABLE public.reward WITH NO DATA`;
  await tx.$executeRaw`INSERT INTO pg_temp.reward_evaluation_cutover (singleton, cutover_at) VALUES (true, ${at})`;
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type, points,
      period_cap, period_type, valid_from, status)
    VALUES ('monthly', ${buyer}, 'ORDER_COMPLETED', 'POINTS', 15, 20, 'MONTH', ${at}, 'ACTIVE')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward_rule_status_history (id, rule_id, status, effective_at)
    VALUES (1, 'monthly', 'ACTIVE', ${at})
  `;
  // The same user's purchases in another tenant must not consume this cap.
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward (organization_id, user_id, rule_id, points, period_key)
    VALUES (${foreign}, ${ITEST_ACTOR}, 'monthly', 20, '2026-03')
  `;
}

async function writes(tx: Prisma.TransactionClient): Promise<bigint> {
  const [row] = await tx.$queryRaw<{ count: bigint }[]>`
    SELECT COALESCE(SUM(n_tup_ins + n_tup_upd + n_tup_del), 0)::bigint AS count
      FROM pg_stat_xact_user_tables
  `;
  return row!.count;
}

describe('purchase points settlement evidence (PostgreSQL)', () => {
  // The runtime role cannot create temporary tables.
  const db = new PrismaClient({ datasources: { db: { url: ownerDatabaseUrl() } } });
  afterAll(async () => db.$disconnect());

  it.each([
    ['eligible', null],
    ['capped', 'NO_ELIGIBLE_RULE'],
    ['returned', 'SOURCE_UNCONFIRMED'],
    ['quarantined', 'SOURCE_UNCONFIRMED'],
    ['replayed', 'ALREADY_EVALUATED'],
  ])('composes a read-only preview for a %s purchase', async (scenario, reason) => {
    const caller = createSystemContext({
      organizationId: buyer,
      callerService: 'economic-service',
      correlationId: event.correlationId,
    });
    const order = jest.fn(async (tenant: string, key: string) => {
      const principal = getContext();
      if (
        principal.authType !== 'SERVICE' ||
        principal.callerService !== 'economic-service' ||
        principal.organizationId !== tenant ||
        tenant !== buyer ||
        key !== orderId
      )
        return null;
      return { ...ownerOrder, returnClear: scenario !== 'returned' };
    });
    await runWithContext(caller, () =>
      db.$transaction(async (tx) => {
        await seed(
          tx,
          scenario === 'quarantined'
            ? {
                quarantine: { table: 'settlement', rowId: settlementId, reason: 'JOURNAL_MISSING' },
              }
            : {},
        );
        await seedMonthlyRule(tx);
        if (scenario === 'capped') {
          await tx.$executeRaw`
            INSERT INTO pg_temp.reward (organization_id, user_id, rule_id, points, period_key)
            VALUES (${buyer}, ${ITEST_ACTOR}, 'monthly', 20, '2026-03')
          `;
        }
        if (scenario === 'replayed') {
          await tx.$executeRaw`
            INSERT INTO pg_temp.reward_source_evaluation
              (organization_id, trigger_event, source_reference, origin, event_id, outcome)
            VALUES (${buyer}, 'ORDER_COMPLETED', ${orderId}, 'EVENT', ${id('EVT')}, 'NO_RULE')
          `;
        }

        const before = await writes(tx);
        const result = await previewPurchasePoints(
          event,
          { db: tx, marketplace: { order }, profile },
          at,
        );
        expect(await writes(tx)).toBe(before);
        expect(order).toHaveBeenCalledWith(buyer, orderId);
        expect(result).toStrictEqual(
          reason
            ? { eligible: false, reason }
            : {
                eligible: true,
                source: {
                  organizationId: buyer,
                  triggerEvent: event.eventName,
                  sourceReference: orderId,
                },
                userId: ITEST_ACTOR,
                candidates: [{ ruleId: 'monthly', points: 15, periodKey: '2026-03' }],
              },
        );
      }),
    );
  });

  function withEvidence(
    change: Seed,
    check: (fixture: ReturnType<typeof preview>) => Promise<void>,
  ): Promise<void> {
    return asActor({ organizationId: buyer }, () =>
      db.$transaction(async (tx) => {
        await seed(tx, change);
        await check(preview(tx));
      }),
    );
  }

  it.each<Seed>([{}, { reversal: 'REJECTED' }])('previews exact points with %j', async (change) => {
    await withEvidence(change, async ({ reader, decide }) => {
      const expected = {
        eligible: true,
        source: { organizationId: buyer, triggerEvent: event.eventName, sourceReference: orderId },
        userId: ITEST_ACTOR,
        candidates: [{ ruleId: 'rule', points: 15, periodKey: 'ALL' }],
      };
      await expect(decide()).resolves.toStrictEqual(expected);
      await expect(decide()).resolves.toStrictEqual(expected);
      await asActor({ organizationId: foreign }, async () => {
        await expect(reader.settlement(buyer, orderId)).resolves.toBeNull();
        await expect(decide()).resolves.toStrictEqual({
          eligible: false,
          reason: 'SOURCE_UNCONFIRMED',
        });
      });
    });
  });

  it.each<Seed>([
    { quarantine: { table: 'settlement', rowId: settlementId, reason: 'JOURNAL_MISSING' } },
    { quarantine: { table: 'commission', rowId: id('COM'), reason: 'SETTLEMENT_DISAGREES' } },
    { transactionOwner: foreign },
    { settlementOwner: foreign },
    { payer: foreign },
    { payee: foreign },
    { reference: id('ORD') },
    { sourceType: 'OTHER' },
    { transactionType: 'PROCUREMENT_ORDER' },
    { businessLine: 'INSURANCE' },
    { status: 'HELD' },
    { linkedTransaction: id('TXN') },
    { transactionGross: gross - 1n },
    { settlementGross: gross - 1n },
    { commission: 2n },
    { reversal: 'OPEN' },
    { reversal: 'PROPOSED' },
    { reversal: 'APPLIED' },
  ])('refuses inconsistent or contested records %#', async (change) => {
    await withEvidence(change, async ({ reader, decide, snapshot }) => {
      await expect(reader.settlement(buyer, orderId)).resolves.toBeNull();
      await expect(decide()).resolves.toStrictEqual({
        eligible: false,
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(snapshot).not.toHaveBeenCalled();
    });
  });

  it.each<Seed>([
    { settlement: id('STL') },
    { transactionGross: gross - 1n, settlementGross: gross - 1n },
  ])('checks internally consistent records against the owner claim %#', async (change) => {
    await withEvidence(change, async ({ decide, snapshot }) => {
      await expect(decide()).resolves.toStrictEqual({
        eligible: false,
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(snapshot).not.toHaveBeenCalled();
    });
  });
});
