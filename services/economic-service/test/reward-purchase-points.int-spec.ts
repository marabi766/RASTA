import { type Prisma, PrismaClient, type SettlementReversalStatus } from '../src/generated/prisma';
import { decidePurchasePoints, type PurchasePointsReader } from '../src/reward/purchase-points';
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
    order: async () => ({
      ...event.payload,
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
    settlement: purchaseSettlementReader(tx),
    snapshot,
  };
  const profile = { provinceId: 'test', modules: ['parts', 'rewards'] };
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

describe('purchase points settlement evidence (PostgreSQL)', () => {
  // The runtime role cannot create temporary tables.
  const db = new PrismaClient({ datasources: { db: { url: ownerDatabaseUrl() } } });
  afterAll(async () => db.$disconnect());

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
