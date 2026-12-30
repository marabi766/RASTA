import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { AUDIT_EVENT_RECORDED, AUDIT_TRAIL_TOPIC, eventEnvelopeSchema } from '@rasta/contracts';
import {
  createSystemContext,
  type EventConsumer,
  getContext,
  InternalTokenService,
  runWithContext,
} from '@rasta/nest-common';
import { PurchaseRewardConsumer } from '../src/consumers/purchase-reward.consumer';
import { RewardTriggerConsumer } from '../src/consumers/reward-trigger.consumer';
import {
  type JournalType,
  Prisma,
  PrismaClient,
  type SettlementReversalStatus,
} from '../src/generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../src/prisma/prisma.service';
import { SourceFactsClient, type OrderPurchaseFact } from '../src/provenance/source-facts.client';
import { purchasePostingFixtureProvider } from '../src/reward/purchase-posting-simulation';
import { reservePurchasePoints } from '../src/reward/purchase-reservation';
import { inspectPurchaseReservationInTransaction } from '../src/reward/purchase-reservation-evidence';
import { PurchaseReservationRepository } from '../src/reward/purchase-reservation.repository';
import {
  decidePurchasePoints,
  type PurchasePointsDecision,
  type PurchasePointsReader,
} from '../src/reward/purchase-points';
import { previewPurchasePoints } from '../src/reward/purchase-preview';
import {
  readAppliedPurchaseReversals,
  readPurchaseReversalCase,
} from '../src/reward/purchase-reversal';
import { readPurchaseReversalImpact } from '../src/reward/purchase-reversal-impact';
import { purchaseSettlementReader } from '../src/reward/purchase-settlement';
import { purchaseSnapshotReader } from '../src/reward/purchase-snapshot';
import {
  PLATFORM_ORGANIZATION_ID as platformOrganizationId,
  asActor,
  id,
  ITEST_ACTOR,
  ownerDatabaseUrl,
  tenants,
  testEnv,
  wire,
} from './helpers';
import {
  createPurchaseLedger,
  insertPurchasePosting,
  insertRefundPosting,
} from './reward-purchase-posting.fixture';
import { openRewardMemberApi } from './reward-member-api.fixture';
import { FakeSourceFacts } from './source-facts.fake';

const { a: buyer, b: supplier, c: foreign } = tenants();
const orderId = id('ORD');
const transactionId = id('TXN');
const settlementId = id('STL');
const purchaseJournalId = id('JRN');
const placementJournalId = id('JRN');
const walletId = id('WLT');
const walletAccountId = id('ACC');
const escrowAccountId = id('ACC');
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
const monthlyPointsRule = {
  organizationId: buyer,
  triggerEvent: event.eventName,
  rewardType: 'POINTS',
  points: 15,
  periodCap: 20,
  periodType: 'MONTH',
  validFrom: at,
  status: 'ACTIVE',
  createdBy: ITEST_ACTOR,
  updatedBy: ITEST_ACTOR,
} as const;
const ownerOrder: OrderPurchaseFact = {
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
    settlement: purchaseSettlementReader(tx, platformOrganizationId),
    snapshot,
  };
  return { reader, snapshot, decide: () => decidePurchasePoints(event, profile, reader, at) };
}

interface Seed {
  transaction?: string;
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
  transactionSettledAt?: Date;
  settlementGross?: bigint;
  transactionCommission?: bigint;
  commission?: bigint;
  journal?: {
    id?: string;
    organizationId?: string;
    transactionId?: string;
    journalType?: JournalType;
    reversesId?: string;
    postedAt?: Date | null;
    postedBy?: string;
  } | null;
  journalReversalOwner?: string;
  reversal?: SettlementReversalStatus;
  quarantine?: { table: 'settlement' | 'commission'; rowId: string; reason: string };
}

const invalidPostings: Seed[] = [
  { journal: null },
  { journal: { id: id('JRN') } },
  { journal: { organizationId: foreign } },
  { journal: { transactionId: id('TXN') } },
  { journal: { journalType: 'SETTLEMENT_REVERSAL' } },
  { journal: { reversesId: id('JRN') } },
  { journal: { postedAt: null } },
  { journal: { postedAt: new Date(at.getTime() + 1) } },
  { journal: { postedBy: 'USR-TEST-OTHER' } },
  { transactionSettledAt: new Date(at.getTime() + 1) },
  { journalReversalOwner: buyer },
];

async function insertPosting(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  change: Seed,
  transactionId: string,
  journalId: string,
): Promise<void> {
  if (change.journal !== null) {
    const journal = { postedAt: at, ...change.journal };
    await tx.$executeRaw`
      INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type,
        reverses_id, posted_by, posted_at)
      VALUES (${journal.id ?? journalId}, ${journal.organizationId ?? buyer},
        ${journal.transactionId ?? transactionId}, ${journal.journalType ?? 'SETTLEMENT'}::"JournalType",
        ${journal.reversesId ?? null}, ${journal.postedBy ?? ITEST_ACTOR}, ${journal.postedAt})
    `;
    await insertPurchasePosting(tx, {
      journalId,
      buyer,
      supplier,
      gross,
      commission: change.transactionCommission ?? 1n,
      at,
      ...(journalId === purchaseJournalId && { walletAccountId }),
    });
  }
  if (change.journalReversalOwner) {
    await tx.$executeRaw`
      INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type, reverses_id)
      VALUES (${id('JRN')}, ${change.journalReversalOwner}, ${transactionId}, 'REVERSAL', ${journalId})
    `;
  }
}

// Point only the temporary settlement at alternate evidence after a real grant.
// Each replay starts from the same balances, reservation and applied cases.
async function checkInvalidPostings(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  check: () => Promise<void>,
): Promise<void> {
  await tx.$executeRaw`SAVEPOINT original_posting`;
  for (const change of invalidPostings) {
    const journalId = id('JRN');
    await tx.$executeRaw`
      UPDATE pg_temp.settlement SET journal_id = ${journalId}
        WHERE organization_id = ${buyer} AND id = ${settlementId}
    `;
    if (change.transactionSettledAt) {
      await tx.$executeRaw`
        UPDATE pg_temp."transaction" SET settled_at = ${change.transactionSettledAt}
          WHERE organization_id = ${buyer} AND id = ${transactionId}
      `;
    }
    await insertPosting(tx, change, transactionId, journalId);
    await check();
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT original_posting`;
  }
  await tx.$executeRaw`RELEASE SAVEPOINT original_posting`;
}

// Keep both journal headers and all reversal amounts intact. Corrupt only the
// temporary refund entries, including the sibling of the case being replayed.
async function checkInvalidRefundPostings(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  first: string,
  last: string,
  check: () => Promise<void>,
): Promise<void> {
  const foreignRevenue = id('ACC');
  await tx.$executeRaw`SAVEPOINT refund_accounts`;
  await tx.$executeRaw`
    INSERT INTO pg_temp.ledger_account (id, organization_id, purpose, account_type, currency) VALUES
      (${escrowAccountId}, ${buyer}, 'ESCROW', 'LIABILITY', 'IRR'),
      (${foreignRevenue}, ${foreign}, 'COMMISSION_REVENUE', 'REVENUE', 'IRR')
  `;
  await tx.$executeRaw`SAVEPOINT refund_posting`;
  const emptyJournal = Prisma.sql`DELETE FROM pg_temp.ledger_entry
    WHERE journal_id = ${first} AND organization_id IN (${buyer}, ${supplier})`;
  for (const mutation of [
    emptyJournal,
    ...[buyer, supplier, platformOrganizationId].map(
      (owner) => Prisma.sql`DELETE FROM pg_temp.ledger_entry
        WHERE journal_id = ${last} AND organization_id = ${owner}`,
    ),
    Prisma.sql`UPDATE pg_temp.ledger_entry SET account_id = ${escrowAccountId}
      WHERE journal_id = ${first} AND organization_id = ${buyer}`,
    Prisma.sql`UPDATE pg_temp.ledger_entry SET account_id = ${walletAccountId}, organization_id = ${buyer}
      WHERE journal_id = ${last} AND organization_id = ${supplier}`,
    Prisma.sql`UPDATE pg_temp.ledger_entry SET account_id = ${foreignRevenue}, organization_id = ${foreign}
      WHERE journal_id = ${last} AND organization_id = ${platformOrganizationId}`,
    Prisma.sql`UPDATE pg_temp.ledger_entry SET direction = 'CREDIT'
      WHERE journal_id = ${last} AND organization_id = ${supplier}`,
    Prisma.sql`UPDATE pg_temp.ledger_entry SET amount_minor = amount_minor + 1
      WHERE journal_id = ${last} AND organization_id = ${buyer}`,
    Prisma.sql`UPDATE pg_temp.ledger_entry SET posted_at = posted_at + interval '1 second'
      WHERE journal_id = ${first} AND organization_id = ${buyer}`,
    Prisma.sql`INSERT INTO pg_temp.ledger_entry
        (id, journal_id, account_id, organization_id, direction, amount_minor, currency, posted_at)
      VALUES (${id('ENT')}, ${first}, ${foreignRevenue}, ${foreign}, 'DEBIT', 1, 'IRR', ${at})`,
  ]) {
    expect(await tx.$executeRaw(mutation)).toBe(mutation === emptyJournal ? 2 : 1);
    await check();
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT refund_posting`;
  }
  await tx.$executeRaw`ROLLBACK TO SAVEPOINT refund_accounts`;
  await tx.$executeRaw`RELEASE SAVEPOINT refund_accounts`;
}

// Clone only column types in the test session. This permits inconsistent evidence
// without writing to the ledger or disabling a single trigger.
async function seed(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  change: Seed,
): Promise<void> {
  await tx.$executeRaw`CREATE TEMP TABLE "transaction" ON COMMIT DROP AS TABLE public."transaction" WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement ON COMMIT DROP AS TABLE public.settlement WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE journal ON COMMIT DROP AS TABLE public.journal WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement_reversal ON COMMIT DROP AS TABLE public.settlement_reversal WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement_creation_quarantine ON COMMIT DROP AS TABLE public.settlement_creation_quarantine WITH NO DATA`;
  await createPurchaseLedger(tx);
  await insertEvidence(tx, change);
}

async function insertEvidence(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  change: Seed,
): Promise<void> {
  const transactionId = change.transaction ?? ownerOrder.economicTransactionId;
  const settlementId = change.settlement ?? ownerOrder.economicSettlementId;
  const journalId =
    settlementId === ownerOrder.economicSettlementId ? purchaseJournalId : id('JRN');
  const transactionGross = change.transactionGross ?? gross;
  const settlementGross = change.settlementGross ?? gross;
  const transactionCommission = change.transactionCommission ?? 1n;
  const commission = change.commission ?? transactionCommission;
  await tx.$executeRaw`
    INSERT INTO pg_temp."transaction" (id, organization_id, counterparty_organization_id,
      source_type, source_reference, transaction_type, business_line, status,
      gross_amount_minor, commission_amount_minor, net_amount_minor, currency, settled_at)
    VALUES (${transactionId}, ${change.transactionOwner ?? buyer}, ${supplier},
      ${change.sourceType ?? 'ORDER'}, ${change.reference ?? orderId},
      ${change.transactionType ?? 'MARKETPLACE_ORDER'}::"TransactionType",
      ${change.businessLine ?? 'PARTS'}::"BusinessLine",
      ${change.status ?? 'SETTLED'}::"TransactionStatus",
      ${transactionGross}, ${transactionCommission}, ${transactionGross - transactionCommission}, 'IRR', ${change.transactionSettledAt ?? at})
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement (id, organization_id, transaction_id,
      payer_organization_id, payee_organization_id,
      gross_amount_minor, commission_amount_minor, net_amount_minor, currency, journal_id, settled_by, settled_at)
    VALUES (${settlementId}, ${change.settlementOwner ?? buyer},
      ${change.linkedTransaction ?? transactionId}, ${change.payer ?? buyer},
      ${change.payee ?? supplier}, ${settlementGross}, ${commission},
      ${settlementGross - commission}, 'IRR', ${journalId}, ${ITEST_ACTOR}, ${at})
  `;
  await insertPosting(tx, change, transactionId, journalId);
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

async function seedEscrow(tx: Pick<Prisma.TransactionClient, '$executeRaw'>): Promise<void> {
  await tx.$executeRaw`
    UPDATE pg_temp."transaction" SET held_at = ${at}
    WHERE organization_id = ${buyer} AND id = ${transactionId}
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.wallet (id, organization_id, ledger_account_id, currency)
    VALUES (${walletId}, ${buyer}, ${walletAccountId}, 'IRR')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.wallet_hold (id, organization_id, wallet_id, amount_minor, currency, status,
      reference, reference_type, placed_journal_id, resolved_journal_id, placed_at, placed_by,
      resolved_at, resolved_by)
    VALUES (${id('HLD')}, ${buyer}, ${walletId}, ${gross}, 'IRR', 'RELEASED', ${transactionId},
      'TRANSACTION', ${placementJournalId}, ${purchaseJournalId}, ${at}, ${ITEST_ACTOR}, ${at}, ${ITEST_ACTOR})
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type, posted_by, posted_at)
    VALUES (${placementJournalId}, ${buyer}, ${transactionId}, 'FUNDS_HELD', ${ITEST_ACTOR}, ${at})
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.ledger_account (id, organization_id, purpose, account_type, currency) VALUES
      (${escrowAccountId}, ${buyer}, 'ESCROW', 'LIABILITY', 'IRR')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.ledger_entry (id, journal_id, account_id, organization_id, direction,
      amount_minor, currency, posted_at) VALUES
      (${id('ENT')}, ${placementJournalId}, ${walletAccountId}, ${buyer}, 'DEBIT', ${gross}, 'IRR', ${at}),
      (${id('ENT')}, ${placementJournalId}, ${escrowAccountId}, ${buyer}, 'CREDIT', ${gross}, 'IRR', ${at})
  `;
  await tx.$executeRaw`
    UPDATE pg_temp.ledger_entry SET account_id = ${escrowAccountId}
    WHERE organization_id = ${buyer} AND journal_id = ${purchaseJournalId} AND direction = 'DEBIT'
  `;
}

async function seedCutover(tx: Pick<Prisma.TransactionClient, '$executeRaw'>): Promise<void> {
  await tx.$executeRaw`CREATE TEMP TABLE reward_evaluation_cutover ON COMMIT DROP AS TABLE public.reward_evaluation_cutover WITH NO DATA`;
  await tx.$executeRaw`INSERT INTO pg_temp.reward_evaluation_cutover (singleton, cutover_at) VALUES (true, ${at})`;
}

async function seedActiveHistory(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  ruleId: string,
): Promise<void> {
  await tx.$executeRaw`CREATE TEMP TABLE reward_rule_status_history ON COMMIT DROP AS TABLE public.reward_rule_status_history WITH NO DATA`;
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward_rule_status_history (id, rule_id, status, effective_at)
    VALUES (1, ${ruleId}, 'ACTIVE', ${at})
  `;
}

async function seedMonthlyRule(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  { sharedEvaluations = false, publicGrants = false, points = 15, cap = 20 } = {},
): Promise<void> {
  await seedCutover(tx);
  if (!sharedEvaluations)
    await tx.$executeRaw`CREATE TEMP TABLE reward_source_evaluation ON COMMIT DROP AS TABLE public.reward_source_evaluation WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward_rule ON COMMIT DROP AS TABLE public.reward_rule WITH NO DATA`;
  await seedActiveHistory(tx, 'monthly');
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type, points,
      period_cap, period_type, valid_from, status)
    VALUES ('monthly', ${buyer}, 'ORDER_COMPLETED', 'POINTS', ${points}, ${cap}, 'MONTH', ${at}, 'ACTIVE')
  `;
  if (publicGrants) return;
  await tx.$executeRaw`CREATE TEMP TABLE reward ON COMMIT DROP AS TABLE public.reward WITH NO DATA`;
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
          { db: tx, marketplace: { order }, profile, platformOrganizationId },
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

  it('counts a purchase once against the buyer’s monthly cap before and after grant', async () => {
    const caller = createSystemContext({
      organizationId: buyer,
      callerService: 'economic-service',
      correlationId: event.correlationId,
    });
    await runWithContext(caller, () =>
      db.$transaction(async (tx) => {
        await seed(tx, {});
        await seedMonthlyRule(tx, { points: 7, cap: 10 });
        const marketplace = { order: async () => ownerOrder };
        async function expectPreview(points: number): Promise<void> {
          const before = await writes(tx);
          await expect(
            previewPurchasePoints(
              event,
              { db: tx, marketplace, profile, platformOrganizationId },
              at,
            ),
          ).resolves.toMatchObject({
            eligible: true,
            userId: ITEST_ACTOR,
            candidates: [{ ruleId: 'monthly', points, periodKey: '2026-03' }],
          });
          expect(await writes(tx)).toBe(before);
        }

        async function evaluate(
          tenant: string,
          subject: string,
          occurredAt: Date,
        ): Promise<string> {
          const source = id('ORD');
          await tx.$executeRaw`
            INSERT INTO pg_temp.reward_source_evaluation
              (organization_id, trigger_event, source_reference, origin, event_id,
               outcome, rule_ids, subject_user_id, occurred_at)
            VALUES (${tenant}, 'ORDER_COMPLETED', ${source}, 'EVENT', ${id('EVT')},
                    'EVALUATED', ARRAY['monthly'], ${subject}, ${occurredAt})
          `;
          return source;
        }

        await evaluate(foreign, ITEST_ACTOR, at);
        await evaluate(buyer, 'USR-TEST-OTHER', at);
        await evaluate(buyer, ITEST_ACTOR, new Date('2026-02-28T23:59:59.999Z'));
        await evaluate(buyer, ITEST_ACTOR, new Date('2026-04-01T00:00:00.000Z'));
        await expectPreview(7);

        const reserved = await evaluate(buyer, ITEST_ACTOR, at);
        await expectPreview(3);
        await tx.$executeRaw`
          INSERT INTO pg_temp.reward
            (organization_id, user_id, rule_id, trigger_event, source_reference, points, period_key, occurred_at)
          VALUES (${buyer}, ${ITEST_ACTOR}, 'monthly', 'ORDER_COMPLETED', ${reserved}, 7, '2026-03', ${at})
        `;
        await expectPreview(3);
      }),
    );
  });

  function withEvidence(
    change: Seed,
    check: (fixture: ReturnType<typeof preview>, tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    return asActor({ organizationId: buyer }, () =>
      db.$transaction(async (tx) => {
        await seed(tx, change);
        await check(preview(tx), tx);
      }),
    );
  }

  it('refuses a previously held transaction even when the hold and all its legs are missing', async () => {
    await withEvidence({}, async ({ decide, snapshot }, tx) => {
      await tx.$executeRaw`
        UPDATE pg_temp."transaction" SET held_at = ${at}
        WHERE organization_id = ${buyer} AND id = ${transactionId}
      `;
      await expect(decide()).resolves.toStrictEqual({
        eligible: false,
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(snapshot).not.toHaveBeenCalled();
    });
  });

  it.each([
    [
      'wrong reference',
      Prisma.sql`UPDATE pg_temp.wallet_hold SET reference = ${id('TXN')} WHERE organization_id = ${buyer}`,
    ],
    [
      'foreign hold',
      Prisma.sql`UPDATE pg_temp.wallet_hold SET organization_id = ${foreign} WHERE organization_id = ${buyer}`,
    ],
    [
      'foreign wallet',
      Prisma.sql`UPDATE pg_temp.wallet SET organization_id = ${foreign} WHERE organization_id = ${buyer}`,
    ],
    [
      'wrong hold amount',
      Prisma.sql`UPDATE pg_temp.wallet_hold SET amount_minor = ${gross - 1n} WHERE organization_id = ${buyer}`,
    ],
    [
      'missing placement',
      Prisma.sql`UPDATE pg_temp.wallet_hold SET placed_journal_id = NULL WHERE organization_id = ${buyer}`,
    ],
    [
      'unfunded placement',
      Prisma.sql`UPDATE pg_temp.ledger_entry SET journal_id = ${id('JRN')} WHERE organization_id = ${buyer} AND journal_id = ${placementJournalId}`,
    ],
    [
      'wrong obligation',
      Prisma.sql`UPDATE pg_temp.journal SET transaction_id = ${id('TXN')} WHERE organization_id = ${buyer} AND id = ${placementJournalId}`,
    ],
    [
      'reversed placement',
      Prisma.sql`INSERT INTO pg_temp.journal (id, organization_id, reverses_id) VALUES (${id('JRN')}, ${buyer}, ${placementJournalId})`,
    ],
    [
      'foreign funding leg',
      Prisma.sql`UPDATE pg_temp.ledger_entry SET organization_id = ${foreign} WHERE organization_id = ${buyer} AND journal_id = ${placementJournalId} AND direction = 'CREDIT'`,
    ],
    [
      'short funding',
      Prisma.sql`UPDATE pg_temp.ledger_entry SET amount_minor = ${gross - 1n} WHERE organization_id = ${buyer} AND journal_id = ${placementJournalId}`,
    ],
    [
      'unreleased hold',
      Prisma.sql`UPDATE pg_temp.wallet_hold SET status = 'ACTIVE', resolved_journal_id = NULL WHERE organization_id = ${buyer}`,
    ],
    [
      'conflicting hold',
      Prisma.sql`INSERT INTO pg_temp.wallet_hold (id, organization_id, reference_type, reference, status)
        VALUES (${id('HLD')}, ${buyer}, 'TRANSACTION', ${transactionId}, 'ACTIVE')`,
    ],
    [
      'different release',
      Prisma.sql`UPDATE pg_temp.wallet_hold SET resolved_journal_id = ${id('JRN')} WHERE organization_id = ${buyer}`,
    ],
    [
      'wallet release',
      Prisma.sql`UPDATE pg_temp.ledger_entry SET account_id = ${walletAccountId} WHERE organization_id = ${buyer} AND journal_id = ${purchaseJournalId}`,
    ],
    [
      'short release',
      Prisma.sql`UPDATE pg_temp.ledger_entry SET amount_minor = ${gross - 1n} WHERE organization_id = ${buyer} AND journal_id = ${purchaseJournalId}`,
    ],
  ] as const)('rejects %s despite a matching settlement header', async (_name, mutation) => {
    await withEvidence({}, async ({ decide, snapshot }, tx) => {
      await seedEscrow(tx);
      await tx.$executeRaw(mutation);
      await expect(decide()).resolves.toStrictEqual({
        eligible: false,
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(snapshot).not.toHaveBeenCalled();
    });
  });

  it.each([
    [
      'balanced credits with the wrong split',
      Prisma.sql`UPDATE pg_temp.ledger_entry
        SET amount_minor = CASE WHEN organization_id = ${supplier} THEN ${gross - 2n} ELSE 2 END
        WHERE journal_id = ${purchaseJournalId} AND organization_id IN (${supplier}, ${platformOrganizationId})`,
    ],
    [
      'an unrecognized extra credit',
      Prisma.sql`INSERT INTO pg_temp.ledger_entry (id, journal_id, account_id, organization_id,
        direction, amount_minor, currency, posted_at)
        VALUES (${id('ENT')}, ${purchaseJournalId}, ${id('ACC')}, ${foreign}, 'CREDIT', 1, 'IRR', ${at})`,
    ],
    [
      'a missing buyer debit',
      Prisma.sql`UPDATE pg_temp.ledger_entry SET journal_id = ${id('JRN')}
        WHERE journal_id = ${purchaseJournalId} AND organization_id = ${buyer}`,
    ],
    [
      'a late supplier credit',
      Prisma.sql`UPDATE pg_temp.ledger_entry SET posted_at = ${new Date(at.getTime() + 1)}
        WHERE journal_id = ${purchaseJournalId} AND organization_id = ${supplier}`,
    ],
    [
      'a supplier debit',
      Prisma.sql`UPDATE pg_temp.ledger_entry SET direction = 'DEBIT'
        WHERE journal_id = ${purchaseJournalId} AND organization_id = ${supplier}`,
    ],
    [
      'a commission credited to a wallet',
      Prisma.sql`UPDATE pg_temp.ledger_account SET purpose = 'WALLET', account_type = 'LIABILITY'
        WHERE organization_id = ${platformOrganizationId}`,
    ],
    [
      'a supplier account in another currency',
      Prisma.sql`UPDATE pg_temp.ledger_account SET currency = 'USD' WHERE organization_id = ${supplier}`,
    ],
  ] as const)('rejects %s on direct settlement and replay', async (_name, mutation) => {
    await withEvidence({}, async ({ decide, snapshot }, tx) => {
      await tx.$executeRaw(mutation);
      const refusal = { eligible: false, reason: 'SOURCE_UNCONFIRMED' };
      await expect(decide()).resolves.toStrictEqual(refusal);
      await expect(decide()).resolves.toStrictEqual(refusal);
      expect(snapshot).not.toHaveBeenCalled();
    });
  });

  it('distinguishes an orphan escrow debit from a direct payer wallet debit', async () => {
    await withEvidence({}, async ({ decide, snapshot }, tx) => {
      await seedEscrow(tx);
      await tx.$executeRaw`UPDATE pg_temp."transaction" SET held_at = NULL WHERE organization_id = ${buyer}`;
      await tx.$executeRaw`UPDATE pg_temp.wallet_hold SET organization_id = ${foreign} WHERE organization_id = ${buyer}`;
      await expect(decide()).resolves.toStrictEqual({
        eligible: false,
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(snapshot).not.toHaveBeenCalled();
      await tx.$executeRaw`
        UPDATE pg_temp.ledger_entry SET account_id = ${walletAccountId}
        WHERE organization_id = ${buyer} AND journal_id = ${purchaseJournalId}
      `;
      await expect(decide()).resolves.toMatchObject({ eligible: true });
    });
  });

  it.each<Seed>([{}, { reversal: 'REJECTED' }, { journalReversalOwner: foreign }])(
    'previews exact points with %j',
    async (change) => {
      await withEvidence(change, async ({ reader, decide }) => {
        const expected = {
          eligible: true,
          source: {
            organizationId: buyer,
            triggerEvent: event.eventName,
            sourceReference: orderId,
          },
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
    },
  );

  it.each<Seed>([
    {},
    { status: 'REVERSED', reversal: 'APPLIED' },
    { status: 'PARTIALLY_REVERSED', reversal: 'APPLIED' },
    { reversal: 'APPLIED' },
    { reversal: 'OPEN' },
    { journalReversalOwner: buyer },
    { linkedTransaction: transactionId, journal: { transactionId }, journalReversalOwner: buyer },
  ])('refuses a second posting even when only it passes the evidence checks %#', async (change) => {
    const prior = { transaction: id('TXN'), settlement: id('STL'), ...change };
    await withEvidence(prior, async ({ reader, decide, snapshot }, tx) => {
      // The order owner and event both identify this second, fully posted settlement.
      await insertEvidence(tx, {});
      await expect(reader.settlement(buyer, orderId)).resolves.toBeNull();
      await expect(decide()).resolves.toStrictEqual({
        eligible: false,
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(snapshot).not.toHaveBeenCalled();
    });
  });

  it('counts links only for the buyer and order on each replay', async () => {
    await withEvidence({}, async ({ decide, snapshot }, tx) => {
      const unrelated: Seed[] = [
        {
          transactionOwner: foreign,
          settlementOwner: foreign,
          payer: foreign,
          journal: { organizationId: foreign },
          status: 'REVERSED',
        },
        { transactionOwner: foreign },
        { settlementOwner: foreign },
        { reference: id('ORD') },
        { sourceType: 'OTHER' },
      ];
      for (const other of unrelated) {
        await insertEvidence(tx, { transaction: id('TXN'), settlement: id('STL'), ...other });
      }
      await expect(decide()).resolves.toMatchObject({
        eligible: true,
        candidates: [{ ruleId: 'rule', points: 15, periodKey: 'ALL' }],
      });
      await insertEvidence(tx, {
        transaction: id('TXN'),
        settlement: id('STL'),
        status: 'REVERSED',
      });
      await expect(decide()).resolves.toStrictEqual({
        eligible: false,
        reason: 'SOURCE_UNCONFIRMED',
      });
      expect(snapshot).toHaveBeenCalledTimes(1);
    });
  });

  it.each<Seed>([
    ...invalidPostings,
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
    { status: 'PARTIALLY_REVERSED' },
    { status: 'REVERSED' },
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

describe('migrated purchase reservation details (PostgreSQL)', () => {
  const service = new PrismaService(ownerDatabaseUrl());
  afterAll(async () => {
    await service.stop();
  });

  it.each([0n, 1n])(
    'simulates a single funded award with commission %s only while both recipients are proven',
    async (commission) => {
      const delivery = {
        ...event,
        payload: {
          ...event.payload,
          commissionAmountMinor: String(commission),
          netAmountMinor: String(gross - commission),
        },
      };
      const caller = createSystemContext({
        organizationId: buyer,
        callerService: 'economic-service',
        correlationId: event.correlationId,
      });
      const rollback = new Error('rollback funded purchase');
      await expect(
        runWithContext(caller, () =>
          service.transaction(async (tx) => {
            await seed(tx, { transactionCommission: commission });
            await seedEscrow(tx);
            await seedCutover(tx);
            await tx.rewardRule.create({
              data: {
                id: id('RWR'),
                ...monthlyPointsRule,
                statusHistory: { create: { status: 'ACTIVE', effectiveAt: at } },
              },
            });
            const scope = { organizationId: buyer, userId: ITEST_ACTOR, orderId };
            const simulation = await purchasePostingFixtureProvider(() => ({
              reservation: {
                profile,
                marketplace: {
                  order: async (tenant, key) =>
                    tenant === buyer && key === orderId ? ownerOrder : null,
                },
                db: {
                  transaction<T>(run: (c: ExtendedPrismaClient) => Promise<T>): Promise<T> {
                    return run(tx);
                  },
                },
              },
              reversalDb: { $queryRaw: tx.$queryRaw.bind(tx), platformOrganizationId },
              readDelivery: async () => ({ event: delivery, asOf: at }),
              readFrozen: async (key) => ({
                evaluation: await tx.rewardSourceEvaluation.findFirst({
                  where: key,
                  select: {
                    organizationId: true,
                    triggerEvent: true,
                    sourceReference: true,
                    origin: true,
                    outcome: true,
                    subjectUserId: true,
                    ruleIds: true,
                    eventId: true,
                    occurredAt: true,
                  },
                }),
                details: await new PurchaseReservationRepository(tx).read(key),
              }),
              readReversal: (purchase) => ({
                ...purchase,
                status: 'SETTLED',
                cases: [],
                fullyReversed: false,
              }),
            })).useFactory();
            const recipients = commission > 0n ? [supplier, platformOrganizationId] : [supplier];
            const checkCredits = async (reserved: number): Promise<void> => {
              const where = { organizationId: buyer, sourceReference: orderId };
              const refusedTwice = async (): Promise<void> => {
                await expect(simulation.simulate(scope)).resolves.toBeNull();
                await expect(simulation.simulate(scope)).resolves.toBeNull();
                expect(await tx.rewardSourceEvaluation.count({ where })).toBe(reserved);
                expect(await tx.reward.count({ where })).toBe(0);
              };
              await tx.$executeRaw`SAVEPOINT correct_credits`;
              for (const recipient of recipients) {
                // Preserve the amount, purpose and agreement between entry and
                // account. Only the owner of the actual credit is different.
                expect(
                  await tx.$executeRaw`
                UPDATE pg_temp.ledger_account SET organization_id = ${foreign}
                WHERE organization_id = ${recipient}
              `,
                ).toBe(1);
                expect(
                  await tx.$executeRaw`
                UPDATE pg_temp.ledger_entry SET organization_id = ${foreign}
                WHERE journal_id = ${purchaseJournalId} AND organization_id = ${recipient}
                  AND direction = 'CREDIT'
              `,
                ).toBe(1);
                await refusedTwice();
                await tx.$executeRaw`ROLLBACK TO SAVEPOINT correct_credits`;
                expect(
                  await tx.$executeRaw`
                UPDATE pg_temp.ledger_entry SET journal_id = ${id('JRN')}
                WHERE journal_id = ${purchaseJournalId} AND organization_id = ${recipient}
                  AND direction = 'CREDIT'
              `,
                ).toBe(1);
                await refusedTwice();
                await tx.$executeRaw`ROLLBACK TO SAVEPOINT correct_credits`;
              }
              await tx.$executeRaw`RELEASE SAVEPOINT correct_credits`;
            };
            await checkCredits(0);
            await expect(simulation.simulate(scope)).resolves.toBe(15);
            await checkCredits(1);
            await expect(simulation.simulate(scope)).resolves.toBe(0);
            await tx.$executeRaw`
            UPDATE pg_temp.wallet_hold SET placed_journal_id = NULL WHERE organization_id = ${buyer}
          `;
            await expect(simulation.simulate(scope)).resolves.toBeNull();
            expect(
              await tx.reward.count({ where: { organizationId: buyer, sourceReference: orderId } }),
            ).toBe(0);
            throw rollback;
          }),
        ),
      ).rejects.toBe(rollback);
    },
  );

  it.each(['POINTS', 'RESERVE'] as const)(
    'reserves signed order evidence once without posting through the %s worker',
    async (mode) => {
      const env = testEnv(profile.modules);
      const tokens = new InternalTokenService(
        env.INTERNAL_TOKEN_SECRET,
        env.INTERNAL_TOKEN_ISSUER,
        env.INTERNAL_TOKEN_TTL_SECONDS,
      );
      const verified = jest.fn();
      const owner = createServer((req, res) => {
        const header = req.headers['x-internal-token'];
        if (
          req.method !== 'GET' ||
          req.url !== '/v1/internal/orders/' + orderId + '/purchase-evidence' ||
          typeof header !== 'string'
        ) {
          res.writeHead(400).end();
          return;
        }
        void tokens.verify(header, 'marketplace-service').then(
          (claim) => {
            if (
              claim.organizationId !== buyer ||
              claim.callerService !== 'economic-service' ||
              claim.purpose !== 'SERVICE'
            ) {
              res.writeHead(403).end();
              return;
            }
            verified();
            res
              .writeHead(200, { 'content-type': 'application/json' })
              .end(JSON.stringify(ownerOrder));
          },
          () => res.writeHead(401).end(),
        );
      });
      await new Promise<void>((resolve, reject) =>
        owner.once('error', reject).listen(0, '127.0.0.1', resolve),
      );
      try {
        const address = owner.address();
        if (!address || typeof address === 'string') throw new Error('test server not listening');
        const caller = createSystemContext({
          organizationId: buyer,
          callerService: 'economic-service',
          correlationId: event.correlationId,
        });
        const rollback = new Error('rollback signed purchase');
        await expect(
          runWithContext(caller, () =>
            service.transaction(async (tx) => {
              await seed(tx, {});
              await seedCutover(tx);
              // Use the migrated rule table to enforce the real foreign key.
              await tx.rewardRule.create({
                data: {
                  id: id('RRL'),
                  ...monthlyPointsRule,
                  statusHistory: { create: { status: 'ACTIVE', effectiveAt: at } },
                },
              });
              const scoped = Object.create(service) as PrismaService;
              Object.defineProperty(scoped, 'client', { value: tx });
              scoped.transaction = async <T>(fn: (c: ExtendedPrismaClient) => Promise<T>) => fn(tx);
              const { rewards } = wire(scoped, {
                ...env,
                MARKETPLACE_SERVICE_URL: 'http://127.0.0.1:' + address.port,
                ECONOMIC_PURCHASE_REWARD_MODE: mode,
              });
              expect(rewards.purchasePostingAvailable).toBe(false);
              expect(rewards.grantsAvailable).toBe(false);
              const worker = new PurchaseRewardConsumer(() => ({}) as EventConsumer, rewards);
              const parsed = { ...eventEnvelopeSchema.parse(event), payload: event.payload };
              await expect(rewards.previewOrderRewards(parsed)).resolves.toMatchObject({
                eligible: true,
                eligiblePoints: 15,
              });
              await expect(worker.handle(parsed)).resolves.toBeUndefined();
              expect(verified).toHaveBeenCalled();
              await expect(worker.handle({ ...parsed, eventId: id('EVT') })).resolves.toBe(
                'SKIPPED',
              );
              const where = { organizationId: buyer, userId: ITEST_ACTOR };
              const grants = await tx.reward.findMany({
                where: { ...where, sourceReference: orderId },
              });
              const balance = await tx.rewardBalance.findFirst({ where });
              expect(balance).toMatchObject({
                totalPoints: 0,
                levelId: null,
                lifetimeCreditMinor: 0n,
              });
              await expect(
                new PurchaseReservationRepository(tx).read({
                  organizationId: buyer,
                  triggerEvent: 'ORDER_COMPLETED',
                  sourceReference: orderId,
                }),
              ).resolves.toEqual([
                { ruleId: expect.any(String), periodKey: '2026-03', points: 15 },
              ]);
              const messages = await tx.outboxMessage.findMany({
                where: {
                  organizationId: buyer,
                  correlationId: event.correlationId,
                  eventName: { in: ['REWARD_GRANTED', 'REWARD_LEVEL_CHANGED'] },
                },
              });
              expect(grants).toHaveLength(0);
              expect(messages).toHaveLength(0);
              throw rollback;
            }),
          ),
        ).rejects.toBe(rollback);
        // A failed commit leaves no visible decision, balance, grant or outgoing event.
        await runWithContext(caller, () =>
          service.transaction(async (tx) => {
            const org = { organizationId: buyer };
            const source = { ...org, sourceReference: orderId };
            expect(await tx.rewardSourceEvaluation.count({ where: source })).toBe(0);
            expect(await tx.rewardBalance.count({ where: { ...org, userId: ITEST_ACTOR } })).toBe(
              0,
            );
            expect(await tx.reward.count({ where: source })).toBe(0);
            expect(
              await tx.outboxMessage.count({
                where: { ...org, correlationId: event.correlationId },
              }),
            ).toBe(0);
          }),
        );
      } finally {
        owner.closeAllConnections();
        await new Promise<void>((resolve) => owner.close(() => resolve()));
      }
    },
  );

  it('reconciles journaled refunds in the caller transaction, including audit rollback and tenant isolation', async () => {
    const caller = createSystemContext({
      organizationId: buyer,
      callerService: 'economic-service',
      correlationId: event.correlationId,
    });
    const rollback = new Error('rollback purchase compensation');
    await expect(
      runWithContext(caller, () =>
        service.transaction(async (tx) => {
          await seed(tx, { journalReversalOwner: foreign });
          await seedCutover(tx);
          const ruleId = id('RWR');
          await tx.rewardRule.create({
            data: {
              id: ruleId,
              ...monthlyPointsRule,
              statusHistory: { create: { status: 'ACTIVE', effectiveAt: at } },
            },
          });
          // Keep the worker, member API and owner evidence in one rollback-only snapshot.
          const scoped = Object.create(service) as PrismaService;
          scoped.transaction = async <T>(fn: (c: ExtendedPrismaClient) => Promise<T>) => fn(tx);
          Object.defineProperty(scoped, 'client', { value: { $transaction: scoped.transaction } });
          const { rewards } = wire(scoped, {
            ...testEnv(profile.modules),
            MARKETPLACE_SERVICE_URL: 'http://127.0.0.1:9',
            ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
          });
          await expect(
            reservePurchasePoints(
              event,
              {
                db: scoped,
                marketplace: { order: async () => ownerOrder },
                profile,
                platformOrganizationId,
              },
              at,
            ),
          ).resolves.toMatchObject({
            eligible: true,
            userId: ITEST_ACTOR,
            candidates: [{ ruleId, points: 15, periodKey: '2026-03' }],
          });

          const inspect = (claim = event, fact = ownerOrder) =>
            inspectPurchaseReservationInTransaction(
              tx,
              claim,
              ruleId,
              { profile, platformOrganizationId, marketplace: { order: async () => fact } },
              at,
            );
          await expect(inspect()).resolves.toMatchObject({
            status: 'RESERVATION_VERIFIED',
            eventId: event.eventId,
            ruleId,
            points: 15,
          });
          await expect(inspect({ ...event, eventId: id('EVT') })).resolves.toBe(
            'SOURCE_UNCONFIRMED',
          );
          await expect(inspect(event, { ...ownerOrder, placedBy: 'USR-TEST-OTHER' })).resolves.toBe(
            'SOURCE_UNCONFIRMED',
          );
          const apply = (reversalId: string) =>
            rewards.reconcilePurchaseReversalInTransaction(tx, {
              organizationId: buyer,
              reversalId,
            });
          async function appliedCase(
            organizationId: string,
            amount: bigint,
            commission: bigint,
            journalId = id('JRN'),
          ): Promise<string> {
            const reversalId = id('SRV');
            await tx.$executeRaw`
              INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type, posted_by, posted_at)
              VALUES (${journalId}, ${organizationId}, ${transactionId}, 'SETTLEMENT_REVERSAL', ${ITEST_ACTOR}, ${at})
            `;
            await tx.$executeRaw`
              INSERT INTO pg_temp.settlement_reversal
                (id, organization_id, transaction_id, settlement_id, status, gross_minor, commission_minor, net_minor, journal_id)
              VALUES (${reversalId}, ${organizationId}, ${transactionId}, ${settlementId}, 'APPLIED',
                      ${amount}, ${commission}, ${amount - commission}, ${journalId})
            `;
            if (organizationId === buyer) {
              await insertRefundPosting(tx, {
                journalId,
                buyer,
                supplier,
                gross: amount,
                commission,
                at,
              });
            }
            return reversalId;
          }

          await tx.$executeRaw`SAVEPOINT before_grant`;
          // Even a partial refund whose status has not propagated to the transaction blocks recovery.
          await appliedCase(buyer, 1n, 0n);
          await expect(inspect()).resolves.toBe('SOURCE_UNCONFIRMED');
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT before_grant`;
          await tx.$executeRaw`
            INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
            VALUES (${buyer}, ${id('TXN')}, ${settlementId}, 'REJECTED')
          `;
          await expect(inspect()).resolves.toBe('SOURCE_UNCONFIRMED');
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT before_grant`;
          await tx.$executeRaw`
            INSERT INTO pg_temp.settlement_reversal
              (organization_id, transaction_id, settlement_id, status, journal_id)
            VALUES (${buyer}, ${transactionId}, ${settlementId}, 'REJECTED', ${id('JRN')})
          `;
          await expect(inspect()).resolves.toBe('SOURCE_UNCONFIRMED');
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT before_grant`;
          await tx.$executeRaw`
            UPDATE pg_temp."transaction" SET status = 'REVERSED'
              WHERE organization_id = ${buyer} AND id = ${transactionId}
          `;
          await expect(apply(await appliedCase(buyer, gross, 1n))).resolves.toBe('NO_GRANTS');
          await expect(inspect()).resolves.toBe('SOURCE_UNCONFIRMED');
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT before_grant`;

          // One historical credit in the migrated tables, shared by every read and reversal.
          const grantId = id('RWD');
          const member = { organizationId: buyer, userId: ITEST_ACTOR };
          await tx.reward.create({
            data: {
              ...member,
              id: grantId,
              ruleId,
              triggerEvent: event.eventName,
              sourceReference: orderId,
              points: 15,
              periodKey: '2026-03',
              occurredAt: at,
              grantedAt: at,
            },
          });
          await expect(inspect()).resolves.toBe('ALREADY_GRANTED');
          const low = id('RWL');
          const high = id('RWL');
          for (const level of [
            { id: low, rank: 0, name: 'پایه', minPoints: 0 },
            { id: high, rank: 1, name: 'فعال', minPoints: 15 },
          ]) {
            await tx.rewardLevel.create({
              data: { ...level, organizationId: buyer, createdBy: ITEST_ACTOR },
            });
          }
          await tx.rewardBalance.update({
            where: { organizationId_userId: member },
            data: { totalPoints: 15, levelId: high },
          });

          const app = await openRewardMemberApi(rewards, { buyer, foreign, userId: ITEST_ACTOR });
          try {
            async function expectStanding(totalPoints: number, levelId: string): Promise<void> {
              expect(await app.me('buyer')).toMatchObject({
                balance: {
                  ...member,
                  totalPoints,
                  level: { id: levelId },
                  lifetimeCreditMinor: '0',
                },
                rewards: [{ id: grantId, points: 15, creditAmountMinor: '0', monetised: false }],
              });
              expect(await app.me('foreign')).toEqual({ balance: null, rewards: [] });
            }
            await expectStanding(15, high);
            const other = await appliedCase(foreign, gross, 1n);
            await expect(apply(other)).resolves.toBe('SOURCE_UNCONFIRMED');
            await tx.$executeRaw`
              UPDATE pg_temp."transaction" SET status = 'PARTIALLY_REVERSED'
                WHERE organization_id = ${buyer} AND id = ${transactionId}
            `;
            const partialJournal = id('JRN');
            const partial = await appliedCase(buyer, 1n, 0n, partialJournal);
            await expect(readAppliedPurchaseReversals(tx, buyer)).resolves.toMatchObject({
              items: [{ orderId, settlementId, status: 'PARTIALLY_APPLIED' }],
            });
            const scopedOutbox = { organizationId: buyer, correlationId: event.correlationId };
            const receiptKey = `${buyer}:PurchaseRewardPartialRefund:${partial}`;
            const partialStream = () =>
              tx.outboxStreamSequence.findUnique({
                where: {
                  topic_partitionKey: { topic: AUDIT_TRAIL_TOPIC, partitionKey: receiptKey },
                },
                select: { nextSeq: true },
              });
            await tx.$executeRaw`SAVEPOINT before_partial_receipt`;
            await expect(apply(partial)).resolves.toBe('PARTIALLY_APPLIED');
            await expect(partialStream()).resolves.toEqual({ nextSeq: 2n });
            expect(await tx.outboxMessage.count({ where: scopedOutbox })).toBe(1);
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT before_partial_receipt`;
            await expect(partialStream()).resolves.toBeNull();
            expect(await tx.outboxMessage.count({ where: scopedOutbox })).toBe(0);
            await expect(apply(partial)).resolves.toBe('PARTIALLY_APPLIED');
            await expect(apply(partial)).resolves.toBe('PARTIALLY_APPLIED');
            await expect(partialStream()).resolves.toEqual({ nextSeq: 2n });
            expect(await tx.outboxMessage.count({ where: scopedOutbox })).toBe(1);
            await expect(inspect()).resolves.toBe('SOURCE_UNCONFIRMED');
            await expectStanding(15, high);

            await tx.$executeRaw`
              UPDATE pg_temp."transaction" SET status = 'REVERSED'
                WHERE organization_id = ${buyer} AND id = ${transactionId}
            `;
            const fullJournal = id('JRN');
            const full = await appliedCase(buyer, gross - 1n, 1n, fullJournal);
            await expect(inspect()).resolves.toBe('SOURCE_UNCONFIRMED');
            await expect(readAppliedPurchaseReversals(tx, buyer)).resolves.toMatchObject({
              items: [{ orderId, settlementId, status: 'APPLIED' }],
            });
            const offsets = (): Promise<unknown[]> => tx.$queryRaw`
              SELECT rule_id, reserved_points, compensation_points FROM reward_purchase_reservation_compensation_detail
                WHERE organization_id = ${buyer} AND trigger_event = ${event.eventName} AND source_reference = ${orderId}
            `;
            await checkInvalidRefundPostings(tx, partialJournal, fullJournal, async () => {
              await expect(apply(full)).resolves.toBe('SOURCE_UNCONFIRMED');
              await expect(apply(partial)).resolves.toBe('SOURCE_UNCONFIRMED');
              await expect(apply(full)).resolves.toBe('SOURCE_UNCONFIRMED');
              expect(await offsets()).toEqual([]);
              await expectStanding(15, high);
              expect(await tx.outboxMessage.count({ where: scopedOutbox })).toBe(1);
            });
            await checkInvalidPostings(tx, async () => {
              await expect(readAppliedPurchaseReversals(tx, buyer)).resolves.toMatchObject({
                items: [],
              });
              await expect(readPurchaseReversalCase(tx, buyer, full)).resolves.toBeNull();
              await expect(apply(full)).resolves.toBe('SOURCE_UNCONFIRMED');
              await expect(apply(partial)).resolves.toBe('SOURCE_UNCONFIRMED');
              await expect(apply(full)).resolves.toBe('SOURCE_UNCONFIRMED');
              expect(await offsets()).toEqual([]);
              expect(
                await tx.rewardBalance.findUnique({ where: { organizationId_userId: member } }),
              ).toMatchObject({ totalPoints: 15, levelId: high });
              expect(await tx.outboxMessage.count({ where: scopedOutbox })).toBe(1);
            });
            const moneyRows = (): Promise<number[]> =>
              Promise.all([
                tx.wallet.count({ where: { organizationId: buyer } }),
                tx.journal.count({ where: { organizationId: buyer } }),
                tx.ledgerEntry.count({ where: { organizationId: buyer } }),
              ]);
            const moneyBefore = await moneyRows();
            await tx.$executeRaw`SAVEPOINT before_compensation`;
            // Fail stream allocation after the points and level writes. The owner
            // must roll back its transaction before retrying the same reversal.
            await tx.outboxStreamSequence.create({
              data: {
                topic: AUDIT_TRAIL_TOPIC,
                partitionKey: `${buyer}:${orderId}`,
                nextSeq: BigInt(Number.MAX_SAFE_INTEGER) + 1n,
              },
            });
            await expect(apply(full)).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
            await expectStanding(0, low);
            expect(await offsets()).toHaveLength(1);
            expect(await tx.outboxMessage.count({ where: scopedOutbox })).toBe(2);
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT before_compensation`;
            await expectStanding(15, high);
            expect(await offsets()).toEqual([]);
            expect(await tx.outboxMessage.count({ where: scopedOutbox })).toBe(1);

            await expect(apply(full)).resolves.toBe('COMPENSATED');
            await tx.$executeRaw`SAVEPOINT missing_refund_on_replay`;
            await tx.$executeRaw`DELETE FROM pg_temp.ledger_entry
              WHERE journal_id = ${partialJournal} AND organization_id = ${buyer}`;
            await expect(apply(full)).resolves.toBe('SOURCE_UNCONFIRMED');
            await expectStanding(0, low);
            expect(await offsets()).toHaveLength(1);
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT missing_refund_on_replay`;
            await expect(apply(full)).resolves.toBe('ALREADY_COMPENSATED');
            await expect(apply(partial)).resolves.toBe('ALREADY_COMPENSATED');
            await expectStanding(0, low);
            expect(await offsets()).toEqual([
              { rule_id: ruleId, reserved_points: 15, compensation_points: -15 },
            ]);
            expect(await moneyRows()).toEqual(moneyBefore);
            const messages = await tx.outboxMessage.findMany({
              where: scopedOutbox,
              select: { eventName: true, topic: true, partitionKey: true, payload: true },
            });
            expect(messages.map((row) => row.eventName).sort()).toEqual([
              AUDIT_EVENT_RECORDED,
              AUDIT_EVENT_RECORDED,
              'REWARD_LEVEL_CHANGED',
            ]);
            expect(messages.find((row) => row.partitionKey === receiptKey)).toMatchObject({
              eventName: AUDIT_EVENT_RECORDED,
              topic: AUDIT_TRAIL_TOPIC,
              payload: {
                tenantId: buyer,
                payload: {
                  action: 'reward.purchase.observe_partial_refund',
                  resourceId: partial,
                },
              },
            });
            expect(
              messages.find((row) => row.partitionKey === `${buyer}:${orderId}`),
            ).toMatchObject({
              eventName: AUDIT_EVENT_RECORDED,
              topic: AUDIT_TRAIL_TOPIC,
              payload: {
                tenantId: buyer,
                payload: {
                  resourceId: full,
                  changes: [
                    { field: 'totalPoints', from: 15, to: 0 },
                    { field: 'levelId', from: high, to: low },
                  ],
                },
              },
            });
          } finally {
            await app.close();
          }
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  });

  it('preserves a credited purchase and one partial reversal across duplicate deliveries', async () => {
    const caller = createSystemContext({
      organizationId: buyer,
      callerService: 'economic-service',
      correlationId: event.correlationId,
    });
    const { rewards } = wire(service, testEnv(profile.modules));
    const consumer = new RewardTriggerConsumer(
      () => {
        throw new Error('Provincial rewards must not subscribe to legacy grants');
      },
      service,
      rewards,
      new FakeSourceFacts(),
    );
    const order = jest.fn(async (tenant: string, key: string) =>
      tenant === buyer && key === orderId ? ownerOrder : null,
    );
    const source = {
      organizationId: buyer,
      triggerEvent: 'ORDER_COMPLETED',
      sourceReference: orderId,
    } as const;
    const detail = { ruleId: 'monthly', points: 15, periodKey: '2026-03' };
    const grantId = id('RWD');
    const journalId = id('JRN');
    const nextPurchase = { ...source, sourceReference: id('ORD') };
    const rollback = new Error('rollback credited purchase fixture');
    await expect(
      runWithContext(caller, () =>
        service.transaction(async (tx) => {
          await seed(tx, {});
          await seedMonthlyRule(tx, { sharedEvaluations: true });
          const db = {
            transaction<T>(run: (client: ExtendedPrismaClient) => Promise<T>): Promise<T> {
              return run(tx);
            },
          };
          const reserve = (claim: typeof event): Promise<PurchasePointsDecision> =>
            reservePurchasePoints(
              claim,
              { db, marketplace: { order }, profile, platformOrganizationId },
              at,
            );
          await expect(reserve(event)).resolves.toMatchObject({
            eligible: true,
            userId: ITEST_ACTOR,
            candidates: [detail],
          });

          // Model a historical points grant without enabling the grant writer.
          await tx.$executeRaw`
            INSERT INTO pg_temp.reward (id, organization_id, user_id, rule_id, trigger_event,
              source_reference, points, period_key, occurred_at, granted_at, monetised, credit_amount_minor,
              journal_id, currency)
            VALUES (${grantId}, ${buyer}, ${ITEST_ACTOR}, ${detail.ruleId}, 'ORDER_COMPLETED',
              ${orderId}, ${detail.points}, ${detail.periodKey}, ${at}, ${at}, false, 0, NULL, 'IRR')
          `;
          await tx.$executeRaw`
            UPDATE reward_balance SET total_points = ${detail.points}
             WHERE organization_id = ${buyer} AND user_id = ${ITEST_ACTOR}
          `;
          async function expectOriginalCredit(): Promise<void> {
            expect(
              await tx.$queryRaw`
              SELECT source_reference, event_id, origin, outcome, rule_ids, subject_user_id, occurred_at
                FROM reward_source_evaluation
               WHERE organization_id = ${buyer} AND trigger_event = ${source.triggerEvent}
            `,
            ).toEqual([
              {
                source_reference: orderId,
                event_id: event.eventId,
                origin: 'EVENT',
                outcome: 'EVALUATED',
                rule_ids: [detail.ruleId],
                subject_user_id: ITEST_ACTOR,
                occurred_at: at,
              },
            ]);
            await expect(new PurchaseReservationRepository(tx).read(source)).resolves.toEqual([
              detail,
            ]);
            expect(
              await tx.$queryRaw`
              SELECT id, user_id, source_reference, rule_id, points, period_key
                FROM pg_temp.reward WHERE organization_id = ${buyer}
              UNION ALL
              SELECT id, user_id, source_reference, rule_id, points, period_key
                FROM public.reward WHERE organization_id = ${buyer}
            `,
            ).toEqual([
              {
                id: grantId,
                user_id: ITEST_ACTOR,
                source_reference: orderId,
                rule_id: detail.ruleId,
                points: detail.points,
                period_key: detail.periodKey,
              },
            ]);
            expect(
              await tx.$queryRaw`
              SELECT user_id, total_points::bigint AS points, lifetime_credit_minor AS credit
                FROM reward_balance WHERE organization_id = ${buyer}
            `,
            ).toEqual([{ user_id: ITEST_ACTOR, points: 15n, credit: 0n }]);
            // The grant discharges the reservation. A new purchase must see it only once.
            const snapshot = await purchaseSnapshotReader(tx)(nextPurchase, ITEST_ACTOR, at);
            expect(snapshot?.pointsInPeriod(detail.ruleId, detail.periodKey)).toBe(detail.points);
          }
          await expectOriginalCredit();

          await tx.$executeRaw`
            UPDATE pg_temp."transaction" SET status = 'PARTIALLY_REVERSED'
             WHERE organization_id = ${buyer} AND id = ${transactionId}
          `;
          await tx.$executeRaw`
            INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type)
            VALUES (${journalId}, ${buyer}, ${transactionId}, 'SETTLEMENT_REVERSAL')
          `;
          await tx.$executeRaw`
            INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id,
              status, gross_minor, commission_minor, net_minor, journal_id)
            VALUES (${buyer}, ${transactionId}, ${settlementId}, 'APPLIED', 1, 0, 1, ${journalId})
          `;
          async function expectPartialImpact(): Promise<void> {
            expect(
              await tx.$queryRaw`
              SELECT journal_id, gross_minor, commission_minor, net_minor FROM settlement_reversal
               WHERE organization_id = ${buyer} AND transaction_id = ${transactionId}
                 AND settlement_id = ${settlementId} AND status = 'APPLIED'
            `,
            ).toEqual([
              { journal_id: journalId, gross_minor: 1n, commission_minor: 0n, net_minor: 1n },
            ]);
            await expect(
              readPurchaseReversalImpact(tx, buyer, orderId, settlementId),
            ).resolves.toEqual({
              status: 'PARTIALLY_APPLIED',
              members: [{ userId: ITEST_ACTOR, points: 15n }],
              awaitingGrants: [],
            });
          }
          await expectPartialImpact();
          const reissued = { ...event, eventId: id('EVT') };
          for (const claim of [event, event, reissued, reissued]) {
            // The legacy gate and the internal purchase handler are separate entry points.
            const envelope = { ...eventEnvelopeSchema.parse(claim), payload: claim.payload };
            await expect(consumer.handle(envelope)).resolves.toBe('SKIPPED');
            order.mockClear();
            await expect(reserve(claim)).resolves.toEqual({
              eligible: false,
              reason: 'SOURCE_UNCONFIRMED',
            });
            expect(order).toHaveBeenCalledWith(buyer, orderId);
            await expectOriginalCredit();
            await expectPartialImpact();
          }
          await expect(
            readPurchaseReversalImpact(tx, foreign, orderId, settlementId),
          ).resolves.toBeNull();
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  });

  it('reserves an immutable 15 + 5 under cap 20 without granting points on purchase or replay', async () => {
    const caller = createSystemContext({
      organizationId: buyer,
      callerService: 'economic-service',
      correlationId: event.correlationId,
    });
    const second = {
      ...ownerOrder,
      id: id('ORD'),
      economicTransactionId: id('TXN'),
      economicSettlementId: id('STL'),
    };
    const replay = {
      ...event,
      eventId: id('EVT'),
      aggregateId: second.id,
      payload: { ...event.payload, orderId: second.id, settlementId: second.economicSettlementId },
    };
    const order = jest.fn(async (tenant: string, key: string) =>
      tenant === buyer ? [ownerOrder, second].find((record) => record.id === key) : null,
    );

    // The migrated detail rows cannot be deleted for cleanup. Keep every call on
    // one real transaction and accept only our own rollback after all assertions.
    const rollback = new Error('rollback migrated reservation fixture');
    await expect(
      runWithContext(caller, () =>
        service.transaction(async (tx) => {
          await seed(tx, {});
          await insertEvidence(tx, {
            reference: second.id,
            transaction: second.economicTransactionId,
            settlement: second.economicSettlementId,
          });
          await seedMonthlyRule(tx, { sharedEvaluations: true, publicGrants: true });
          const db = {
            transaction<T>(run: (client: ExtendedPrismaClient) => Promise<T>): Promise<T> {
              return run(tx);
            },
          };
          const reserve = (claim: typeof event): Promise<PurchasePointsDecision> =>
            reservePurchasePoints(
              claim,
              { db, marketplace: { order }, profile, platformOrganizationId },
              at,
            );
          const full = { ruleId: 'monthly', points: 15, periodKey: '2026-03' };
          const clipped = { ...full, points: 5 };
          await expect(reserve(event)).resolves.toMatchObject({
            eligible: true,
            userId: ITEST_ACTOR,
            candidates: [full],
          });
          await expect(reserve(replay)).resolves.toMatchObject({
            eligible: true,
            userId: ITEST_ACTOR,
            candidates: [clipped],
          });
          await expect(reserve(replay)).resolves.toEqual({
            eligible: false,
            reason: 'ALREADY_EVALUATED',
          });
          expect(order.mock.calls).toEqual([
            [buyer, orderId],
            [buyer, second.id],
            [buyer, second.id],
          ]);

          const details = (): Promise<unknown[]> => tx.$queryRaw`
            SELECT source_reference AS source, rule_id AS "ruleId", points, period_key AS "periodKey"
              FROM public.reward_purchase_reservation_detail
             WHERE organization_id = ${buyer} AND trigger_event = ${event.eventName}
             ORDER BY points DESC
          `;
          const expected = [
            { source: orderId, ...full },
            { source: second.id, ...clipped },
          ];
          expect(await details()).toEqual(expected);
          const immutable = { code: 'P2010', meta: { code: '23001' } };
          await tx.$executeRaw`SAVEPOINT immutable_detail`;
          await expect(tx.$executeRaw`
            UPDATE public.reward_purchase_reservation_detail SET points = 15
             WHERE organization_id = ${buyer} AND trigger_event = ${event.eventName}
               AND source_reference = ${second.id} AND rule_id = ${clipped.ruleId}
          `).rejects.toMatchObject(immutable);
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT immutable_detail`;
          await expect(tx.$executeRaw`
            DELETE FROM public.reward_purchase_reservation_detail
             WHERE organization_id = ${buyer} AND trigger_event = ${event.eventName}
               AND source_reference = ${second.id} AND rule_id = ${clipped.ruleId}
          `).rejects.toMatchObject(immutable);
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT immutable_detail`;
          expect(await details()).toEqual(expected);
          expect(
            await tx.$queryRaw`
            SELECT 1 FROM public.reward WHERE organization_id = ${buyer}
          `,
          ).toEqual([]);
          expect(
            await tx.$queryRaw`
            SELECT user_id, total_points::bigint AS points, lifetime_credit_minor AS credit
              FROM public.reward_balance WHERE organization_id = ${buyer}
          `,
          ).toEqual([{ user_id: ITEST_ACTOR, points: 0n, credit: 0n }]);
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  });
});

describe('purchase entitlement reservation (PostgreSQL)', () => {
  const service = new PrismaService(ownerDatabaseUrl());
  // Share the fixture across independent transactions without creating a public table.
  // The only SQL identifier interpolated here is generated locally from hex digits.
  const schemaName = 'reservation_' + randomUUID().replaceAll('-', '');
  const schema = Prisma.raw(schemaName);
  async function useFixture(tx: ExtendedPrismaClient): Promise<void> {
    await tx.$queryRaw`SELECT set_config('search_path', ${schemaName + ', public'}, true)`;
  }
  beforeAll(async () => {
    await service.transaction(async (tx) => {
      await tx.$executeRaw`CREATE SCHEMA ${schema}`;
      await tx.$executeRaw`
        CREATE TABLE ${schema}.reward_purchase_reservation_detail (
          organization_id text NOT NULL,
          trigger_event text NOT NULL CHECK (trigger_event = 'ORDER_COMPLETED'),
          source_reference text NOT NULL,
          rule_id text NOT NULL,
          points integer NOT NULL CHECK (points > 0),
          period_key text NOT NULL CHECK (period_key <> ''),
          PRIMARY KEY (organization_id, trigger_event, source_reference, rule_id),
          FOREIGN KEY (organization_id, trigger_event, source_reference)
            REFERENCES public.reward_source_evaluation (organization_id, trigger_event, source_reference),
          CONSTRAINT reject_detail CHECK (current_setting('rewards_test.reject_detail', true) IS DISTINCT FROM 'on')
        )
      `;
    });
  });
  afterAll(async () => {
    try {
      await // ISOLATION-ALLOW-UNBOUNDED: both drops target only this run’s UUID-named fixture schema, without CASCADE.
      service.client.$executeRaw`DROP TABLE IF EXISTS ${schema}.reward_purchase_reservation_detail`;
      await service.client.$executeRaw`DROP SCHEMA IF EXISTS ${schema}`;
    } finally {
      await service.stop();
    }
  });
  afterEach(async () => {
    await service.client.$executeRaw`
      DELETE FROM ${schema}.reward_purchase_reservation_detail WHERE organization_id = ${buyer}
    `;
    await service.client.$executeRaw`
      DELETE FROM reward_source_evaluation
      WHERE organization_id = ${buyer} AND trigger_event = ${event.eventName}
    `;
    await service.client.$executeRaw`
      DELETE FROM reward_balance WHERE organization_id = ${buyer} AND user_id = ${ITEST_ACTOR}
    `;
  });

  // Independent connections share the actual subject lock and source PK.
  // Settlement evidence, rule history and prior grants are session fixtures.
  function reserve(
    key: string,
    {
      change = {},
      prior = 0,
      rollback = false,
      rejectDetail,
      eventId = id('EVT'),
      placedBy = ITEST_ACTOR,
    }: {
      change?: Seed;
      prior?: number;
      rollback?: boolean;
      rejectDetail?: (error: unknown) => void;
      eventId?: string;
      placedBy?: string;
    } = {},
  ): Promise<PurchasePointsDecision> {
    const transaction = change.transaction ?? transactionId;
    const settlement = change.settlement ?? settlementId;
    const claim = {
      ...event,
      eventId,
      aggregateId: key,
      payload: { ...event.payload, orderId: key, settlementId: settlement },
    };
    const db = {
      transaction<T>(run: (tx: ExtendedPrismaClient) => Promise<T>): Promise<T> {
        return service.transaction(async (tx) => {
          await useFixture(tx);
          await seed(tx, { ...change, reference: key });
          await seedMonthlyRule(tx, { sharedEvaluations: true });
          if (prior)
            await tx.$executeRaw`
            INSERT INTO pg_temp.reward (organization_id, user_id, rule_id, points, period_key)
            VALUES (${buyer}, ${ITEST_ACTOR}, 'monthly', ${prior}, '2026-03')
          `;
          if (rejectDetail) await tx.$executeRaw`SET LOCAL rewards_test.reject_detail = 'on'`;
          const result = await run(tx).catch((error: unknown) => {
            rejectDetail?.(error);
            throw error;
          });
          if (rollback) throw new Error('forced rollback');
          return result;
        });
      },
    };
    const marketplace = {
      order: async () => ({
        ...ownerOrder,
        id: key,
        placedBy,
        economicTransactionId: transaction,
        economicSettlementId: settlement,
      }),
    };
    return runWithContext(
      createSystemContext({
        organizationId: buyer,
        callerService: 'economic-service',
        correlationId: event.correlationId,
      }),
      () => reservePurchasePoints(claim, { db, profile, platformOrganizationId, marketplace }, at),
    );
  }

  function details(
    sourceReference: string,
    organizationId = buyer,
  ): ReturnType<PurchaseReservationRepository['read']> {
    return runWithContext(
      createSystemContext({
        organizationId,
        callerService: 'economic-service',
        correlationId: event.correlationId,
      }),
      () =>
        service.transaction(async (tx) => {
          await useFixture(tx);
          return new PurchaseReservationRepository(tx).read({
            organizationId,
            triggerEvent: 'ORDER_COMPLETED',
            sourceReference,
          });
        }),
    );
  }

  function reservations(): Promise<unknown[]> {
    return service.client.$queryRaw`
      SELECT source_reference, event_id, outcome, rule_ids, subject_user_id, occurred_at
      FROM reward_source_evaluation
      WHERE organization_id = ${buyer} AND trigger_event = ${event.eventName}
      ORDER BY outcome
    `;
  }

  function balances(): Promise<unknown[]> {
    return service.client.$queryRaw`
      SELECT total_points::bigint AS points, lifetime_credit_minor AS credit
      FROM reward_balance WHERE organization_id = ${buyer}
    `;
  }

  it('rolls back, then reserves once at the cap under contention even in POINTS', async () => {
    const member = { organizationId: buyer, userId: ITEST_ACTOR };
    const ruleId = id('RWR');
    const caller = createSystemContext({
      organizationId: buyer,
      callerService: 'economic-service',
      correlationId: event.correlationId,
    });
    const outbox = {
      organizationId: buyer,
      correlationId: event.correlationId,
      eventName: 'REWARD_GRANTED',
    };
    const rivals = Array.from({ length: 2 }, () => ({
      ...ownerOrder,
      id: id('ORD'),
      economicTransactionId: id('TXN'),
      economicSettlementId: id('STL'),
    }));
    const claims = rivals.map((order) => ({
      ...event,
      eventId: id('EVT'),
      aggregateId: order.id,
      payload: { ...event.payload, orderId: order.id, settlementId: order.economicSettlementId },
    }));
    const orders = [ownerOrder, ...rivals];
    const scoped = Object.create(service) as PrismaService;
    // Keep Prisma's real read isolation while resolving raw detail reads in the shared fixture.
    Object.defineProperty(scoped, 'client', {
      value: {
        $transaction: <T>(
          read: (tx: ExtendedPrismaClient) => Promise<T>,
          options: { isolationLevel: 'RepeatableRead' },
        ) =>
          service.client.$transaction(async (client) => {
            const tx = client as ExtendedPrismaClient;
            await useFixture(tx);
            return read(tx);
          }, options),
      },
    });
    let abort = true;
    let staged = 0;
    scoped.transaction = <T>(run: (tx: ExtendedPrismaClient) => Promise<T>): Promise<T> =>
      service.transaction(async (tx) => {
        await useFixture(tx);
        await seed(tx, {});
        for (const order of rivals) {
          await insertEvidence(tx, {
            reference: order.id,
            transaction: order.economicTransactionId,
            settlement: order.economicSettlementId,
          });
        }
        await seedCutover(tx);
        await seedActiveHistory(tx, ruleId);
        const result = await run(tx);
        if (abort) {
          staged = (
            await new PurchaseReservationRepository(tx).read({
              organizationId: buyer,
              triggerEvent: 'ORDER_COMPLETED',
              sourceReference: orderId,
            })
          ).length;
          throw new Error('rollback after reservation');
        }
        return result;
      });
    const { rewards } = wire(scoped, {
      ...testEnv(profile.modules),
      MARKETPLACE_SERVICE_URL: 'http://127.0.0.1:9',
      ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
    });
    const reserveAtGate = (claim: typeof event): Promise<PurchasePointsDecision> =>
      runWithContext(caller, () => rewards.processOrderRewards(claim));
    const grants = () =>
      asActor(member, () =>
        service.client.reward.findMany({
          where: { organizationId: buyer },
          orderBy: { points: 'desc' },
        }),
      );
    const messages = () =>
      asActor(member, () =>
        service.client.outboxMessage.findMany({
          where: outbox,
          select: { aggregateId: true },
        }),
      );
    const orderFacts = async (tenant: string, key: string): Promise<OrderPurchaseFact | null> =>
      tenant === buyer ? (orders.find((order) => order.id === key) ?? null) : null;
    const owner = jest.spyOn(SourceFactsClient.prototype, 'order').mockImplementation(orderFacts);
    // Both transactions must reach owner verification before either takes the purchase locks.
    function race(first: typeof event, second: typeof event): Promise<PurchasePointsDecision[]> {
      let release!: () => void;
      const ready = new Promise<void>((resolve) => {
        release = resolve;
      });
      owner
        .mockImplementationOnce(async (...args) => {
          await ready;
          return orderFacts(...args);
        })
        .mockImplementationOnce((...args) => {
          release();
          return orderFacts(...args);
        });
      return Promise.all([
        reserveAtGate(first).finally(release),
        reserveAtGate(second).finally(release),
      ]);
    }
    try {
      await asActor(member, () =>
        service.client.rewardRule.create({ data: { id: ruleId, ...monthlyPointsRule } }),
      );
      await expect(reserveAtGate(event)).resolves.toEqual({
        eligible: false,
        reason: 'UPSTREAM_UNAVAILABLE',
      });
      expect(staged).toBe(1);
      expect(await reservations()).toEqual([]);
      expect(await details(orderId)).toEqual([]);
      expect(await balances()).toEqual([]);
      expect(await grants()).toEqual([]);
      expect(await messages()).toEqual([]);
      abort = false;

      const replay = { eligible: false, reason: 'ALREADY_EVALUATED' };
      const full = { ruleId, points: 15, periodKey: '2026-03' };
      const clipped = { ...full, points: 5 };
      expect(await race(event, event)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ eligible: true, userId: ITEST_ACTOR, candidates: [full] }),
          replay,
        ]),
      );
      const results = await race(claims[0]!, claims[1]!);
      const winner = results.findIndex((r) => r.eligible);
      expect(results[winner]).toMatchObject({ eligible: true, candidates: [clipped] });
      expect(results[1 - winner]).toEqual({ eligible: false, reason: 'NO_ELIGIBLE_RULE' });
      const winning = claims[winner]!;
      const losing = claims[1 - winner]!;
      const inspect = (claim: typeof event) =>
        runWithContext(caller, () =>
          scoped.transaction((tx) =>
            inspectPurchaseReservationInTransaction(
              tx,
              claim,
              ruleId,
              { marketplace: { order: orderFacts }, profile, platformOrganizationId },
              at,
            ),
          ),
        );
      await expect(inspect(event)).resolves.toMatchObject({
        status: 'RESERVATION_VERIFIED',
        ...full,
      });
      await expect(inspect(winning)).resolves.toMatchObject({
        status: 'RESERVATION_VERIFIED',
        ...clipped,
      });
      await expect(inspect(losing)).resolves.toBe('SOURCE_UNCONFIRMED');
      for (const claim of [event, ...claims]) {
        await expect(reserveAtGate({ ...claim, eventId: id('EVT') })).resolves.toEqual(replay);
      }

      const decisions = await reservations();
      expect(decisions).toHaveLength(3);
      for (const claim of [event, ...claims]) {
        const skipped = claim === losing;
        expect(decisions).toContainEqual({
          source_reference: claim.aggregateId,
          event_id: claim.eventId,
          subject_user_id: ITEST_ACTOR,
          occurred_at: at,
          outcome: skipped ? 'NO_RULE' : 'EVALUATED',
          rule_ids: skipped ? [] : [ruleId],
        });
      }
      expect(await balances()).toEqual([{ points: 0n, credit: 0n }]);
      expect(await grants()).toHaveLength(0);
      expect(await messages()).toHaveLength(0);
      for (const [claim, detail] of [
        [event, full],
        [winning, clipped],
      ] as const) {
        const key = claim.aggregateId;
        expect(await details(key)).toEqual([detail]);
        const lookup = () => rewards.lookupPurchase(key, true);
        expect(await asActor(member, lookup)).toEqual({
          ...member,
          grantId: null,
          evaluation: 'EVALUATED',
          outstandingRuleCount: 1,
          outstandingPoints: detail.points,
        });
        for (const other of [
          { ...member, userId: event.actor.id },
          { ...member, organizationId: foreign },
        ]) {
          expect(await asActor(other, lookup)).toEqual({ ...other, grantId: null });
        }
      }
      expect(await details(losing.aggregateId)).toEqual([]);
      expect(await asActor(member, () => rewards.lookupPurchase(losing.aggregateId, true))).toEqual(
        {
          ...member,
          grantId: null,
          evaluation: 'NO_RULE',
        },
      );
    } finally {
      owner.mockRestore();
      await asActor(member, () =>
        service.transaction(async (tx) => {
          await tx.outboxMessage.deleteMany({ where: outbox });
          await tx.reward.deleteMany({ where: { ...member, ruleId } });
          await tx.rewardRule.deleteMany({ where: { organizationId: buyer, id: ruleId } });
        }),
      );
    }
  });

  it('requires fresh journal evidence on late delivery and every duplicate', async () => {
    const deliver = (change: Seed): Promise<PurchasePointsDecision> =>
      reserve(orderId, { change, eventId: event.eventId });
    const unconfirmed = { eligible: false, reason: 'SOURCE_UNCONFIRMED' };
    await expect(deliver({ journal: null })).resolves.toStrictEqual(unconfirmed);
    expect(await reservations()).toEqual([]);
    expect(await balances()).toEqual([]);

    await expect(deliver({})).resolves.toMatchObject({
      eligible: true,
      userId: ITEST_ACTOR,
      candidates: [{ ruleId: 'monthly', points: 15 }],
    });
    await expect(deliver({ journal: { transactionId: id('TXN') } })).resolves.toStrictEqual(
      unconfirmed,
    );
    await expect(deliver({})).resolves.toStrictEqual({
      eligible: false,
      reason: 'ALREADY_EVALUATED',
    });
    expect(await reservations()).toMatchObject([
      { source_reference: orderId, event_id: event.eventId },
    ]);
    expect(await details(orderId)).toEqual([
      { ruleId: 'monthly', points: 15, periodKey: '2026-03' },
    ]);
    expect(await balances()).toEqual([{ points: 0n, credit: 0n }]);
  });

  it('freezes the verified buyer and source across concurrent duplicates and a changed envelope', async () => {
    const duplicate = (): Promise<PurchasePointsDecision> =>
      reserve(orderId, { eventId: event.eventId });
    const results = await Promise.all([duplicate(), duplicate()]);
    const replay = { eligible: false, reason: 'ALREADY_EVALUATED' };
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ eligible: true, userId: ITEST_ACTOR }),
        replay,
      ]),
    );
    await expect(reserve(orderId, { placedBy: 'USR-TEST-OTHER' })).resolves.toEqual(replay);
    expect(await reservations()).toEqual([
      {
        source_reference: orderId,
        event_id: event.eventId,
        outcome: 'EVALUATED',
        rule_ids: ['monthly'],
        subject_user_id: ITEST_ACTOR,
        occurred_at: at,
      },
    ]);
    expect(await balances()).toEqual([{ points: 0n, credit: 0n }]);
  });

  it('serializes competing orders against grants and the outstanding winner', async () => {
    const other = id('ORD');
    const results = await Promise.all([
      reserve(orderId, { prior: 5 }),
      reserve(other, { prior: 5, change: { transaction: id('TXN'), settlement: id('STL') } }),
    ]);
    const winner = results.findIndex((r) => r.eligible);
    expect(results[winner]).toMatchObject({
      eligible: true,
      candidates: [{ ruleId: 'monthly', points: 15 }],
    });
    expect(results[1 - winner]).toEqual({ eligible: false, reason: 'NO_ELIGIBLE_RULE' });
    const keys = [orderId, other];
    expect(await reservations()).toMatchObject([
      { source_reference: keys[winner], outcome: 'EVALUATED', rule_ids: ['monthly'] },
      { source_reference: keys[1 - winner], outcome: 'NO_RULE', rule_ids: [] },
    ]);
    const { rewards } = wire(service);
    const member = { organizationId: buyer, userId: ITEST_ACTOR };
    for (const key of keys) {
      const lookup = () => rewards.lookupPurchase(key);
      expect(await asActor(member, lookup)).toEqual({
        ...member,
        grantId: null,
        ...(key === keys[winner]
          ? { evaluation: 'EVALUATED', outstandingRuleCount: 1 }
          : { evaluation: 'NO_RULE' }),
      });
      for (const actor of [
        { ...member, organizationId: foreign },
        { ...member, userId: 'USR-OTHER' },
      ]) {
        expect(await asActor(actor, lookup)).toEqual({ ...actor, grantId: null });
      }
    }
    expect(await balances()).toEqual([{ points: 0n, credit: 0n }]);
  });

  it('retains the exact 15 + 5 under cap 20 across rereads and replay', async () => {
    const second = id('ORD');
    const third = id('ORD');
    const next = (key: string): Promise<PurchasePointsDecision> =>
      reserve(key, {
        change: { transaction: id('TXN'), settlement: id('STL') },
      });
    const full = [{ ruleId: 'monthly', points: 15, periodKey: '2026-03' }];
    const clipped = [{ ...full[0], points: 5 }];
    await expect(reserve(orderId)).resolves.toMatchObject({ eligible: true, candidates: full });
    await expect(next(second)).resolves.toMatchObject({ eligible: true, candidates: clipped });
    expect(await details(orderId)).toEqual(full);
    expect(await details(second)).toEqual(clipped);
    expect(await details(second, foreign)).toEqual([]);
    await expect(next(second)).resolves.toEqual({ eligible: false, reason: 'ALREADY_EVALUATED' });
    await expect(next(third)).resolves.toEqual({ eligible: false, reason: 'NO_ELIGIBLE_RULE' });
    expect(await details(orderId)).toEqual(full);
    expect(await details(second)).toEqual(clipped);
    expect(await details(third)).toEqual([]);
    expect(await reservations()).toHaveLength(3);
  });

  it('rolls back the evaluation and subject lock row on a rejected detail insert', async () => {
    const rejectDetail = jest.fn();
    await expect(reserve(orderId, { rejectDetail })).resolves.toEqual({
      eligible: false,
      reason: 'UPSTREAM_UNAVAILABLE',
    });
    expect(rejectDetail).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'P2010',
        meta: expect.objectContaining({ code: '23514' }),
      }),
    );
    expect(await reservations()).toEqual([]);
    expect(await details(orderId)).toEqual([]);
    expect(await balances()).toEqual([]);
    await expect(reserve(orderId)).resolves.toMatchObject({ eligible: true });
    expect(await details(orderId)).toEqual([
      { ruleId: 'monthly', points: 15, periodKey: '2026-03' },
    ]);
  });

  it.each<Seed>([
    { payer: foreign },
    { journal: { organizationId: foreign } },
    { journal: { transactionId: id('TXN') } },
    { journalReversalOwner: buyer },
    { quarantine: { table: 'settlement', rowId: settlementId, reason: 'JOURNAL_MISSING' } },
    { reversal: 'OPEN' },
    { reversal: 'PROPOSED' },
    { reversal: 'APPLIED' },
    { settlementOwner: foreign },
    { transactionOwner: foreign },
    { commission: 2n },
  ])('refuses unsafe evidence without reserving (case %#)', async (change) => {
    await expect(reserve(orderId, { change })).resolves.toEqual({
      eligible: false,
      reason: 'SOURCE_UNCONFIRMED',
    });
    expect(await reservations()).toEqual([]);
    expect(await balances()).toEqual([]);
  });

  it('never reports a reservation when commit fails and permits a retry', async () => {
    await expect(reserve(orderId, { rollback: true })).resolves.toEqual({
      eligible: false,
      reason: 'UPSTREAM_UNAVAILABLE',
    });
    expect(await details(orderId)).toEqual([]);
    expect(await reservations()).toEqual([]);
    expect(await balances()).toEqual([]);
    await expect(reserve(orderId)).resolves.toMatchObject({ eligible: true });
  });
});
