import { randomUUID } from 'node:crypto';
import { AUDIT_EVENT_RECORDED } from '@rasta/contracts';
import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { Prisma, PrismaClient, type TransactionStatus } from '../src/generated/prisma';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  PurchasePostingFixtureStore,
  PurchasePostingSimulation,
} from '../src/reward/purchase-posting-simulation';
import { PurchaseReservationRepository } from '../src/reward/purchase-reservation.repository';
import {
  readAppliedPurchaseReversalCases,
  readAppliedPurchaseReversals,
  readOwnedPendingReversals,
  readOwnedPurchaseByReversal,
  readOwnedPurchaseReversal,
  readOwnedPostedReversals,
  readOwnedReservationReversals,
  readPendingPurchaseReversalCases,
  readPurchaseReversal,
  readPurchaseReversalByGrant,
  readPurchaseReversalCase,
  readPurchaseReversalWorklist,
} from '../src/reward/purchase-reversal';
import {
  readPurchaseReversalImpact,
  readPurchaseReversalRuleBreakdown,
  readPurchaseReversalRuleReport,
  readPurchaseReversalSummary,
} from '../src/reward/purchase-reversal-impact';
import {
  asActor,
  id,
  ITEST_ACTOR,
  ownerDatabaseUrl,
  PLATFORM_ORGANIZATION_ID,
  tenants,
  testEnv,
  wire,
} from './helpers';
import { insertRefundPosting } from './reward-purchase-posting.fixture';

type Tx = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;
const { a: buyer, b: supplier, c: foreign } = tenants();
const order = id('ORD');
const transaction = id('TXN');
const settlement = id('STL');
const gross = 9007199254740993n;
const defaultCommission = 1n;
const settledAt = '2026-03-01T00:00:00.000Z';
const rewardIds = [id('RWD'), id('RWD')].sort();

describe('purchase reversal review boundary', () => {
  it('requires economic SYSTEM, the same tenant and an exact reward ID before reading', async () => {
    const db = { $queryRaw: jest.fn() };
    const principal = reviewer(buyer);
    const read = () => readPurchaseReversalByGrant(db, buyer, rewardIds[0]!);
    await expect(read()).resolves.toBeNull();
    for (const caller of [
      { ...principal, authType: 'USER' as const },
      { ...principal, roles: [] },
      { ...principal, callerService: 'marketplace-service' },
      reviewer(foreign),
    ]) {
      await expect(runWithContext(caller, read)).resolves.toBeNull();
    }
    await runWithContext(principal, async () => {
      for (const key of ['', order, 'RWD_invalid', ` ${rewardIds[0]}`]) {
        await expect(readPurchaseReversalByGrant(db, buyer, key)).resolves.toBeNull();
      }
    });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('requires the requested grant in one verified snapshot and preserves failures', async () => {
    const grant = { id: rewardIds[0]!, userId: 'member-a', ruleId: 'global', points: 3 };
    const evidence = {
      status: 'PARTIALLY_REVERSED',
      cases: ['APPLIED', 'OPEN'],
      fullyReversed: false,
      grants: [grant],
      evaluation: null,
    };
    const db = { $queryRaw: jest.fn().mockResolvedValue([evidence]) };
    const read = () => readPurchaseReversalByGrant(db, buyer, grant.id);
    await runWithContext(reviewer(buyer), async () => {
      await expect(read()).resolves.toStrictEqual({
        status: 'PARTIALLY_APPLIED',
        hasPendingCase: true,
        grants: [grant],
        evaluation: null,
      });
      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
      await expect(readPurchaseReversalByGrant(db, buyer, rewardIds[1]!)).resolves.toBeNull();
      db.$queryRaw.mockResolvedValueOnce([evidence, evidence]);
      await expect(read()).resolves.toBeNull();
      db.$queryRaw.mockResolvedValueOnce([{ ...evidence, fullyReversed: true }]);
      await expect(read()).resolves.toBeNull();
      db.$queryRaw.mockResolvedValueOnce([{ ...evidence, status: 'SETTLED', cases: ['REJECTED'] }]);
      await expect(read()).resolves.toBeNull();
      db.$queryRaw.mockRejectedValueOnce(new Error('unavailable'));
      await expect(read()).rejects.toThrow('unavailable');
    });
  });

  it.each([
    { query: { pendingCaseOnly: true }, invalid: { pendingCaseOnly: 'false' } },
    { query: { outstandingOnly: true }, invalid: { outstandingOnly: 'false' } },
    { query: { outsideFrozenSetOnly: true }, invalid: { outsideFrozenSetOnly: 'false' } },
    {
      query: { reservationPointMismatchOnly: true },
      invalid: { reservationPointMismatchOnly: 'false' },
    },
    {
      query: { missingReservationDetailOnly: true },
      invalid: { missingReservationDetailOnly: 'false' },
    },
  ])('restricts $query to tenant SYSTEM review', async ({ query, invalid }) => {
    const db = { $queryRaw: jest.fn().mockResolvedValue([]) };
    await asActor({ organizationId: buyer }, async () => {
      await expect(readAppliedPurchaseReversals(db, buyer, query)).resolves.toBeNull();
    });
    await runWithContext(reviewer(buyer), async () => {
      await expect(readAppliedPurchaseReversals(db, foreign, query)).resolves.toBeNull();
      await expect(
        // @ts-expect-error Reject string flags at the runtime boundary too.
        readAppliedPurchaseReversals(db, buyer, invalid),
      ).resolves.toBeNull();
      await expect(
        readPurchaseReversalWorklist(db, buyer, { ...query, limit: 1 }),
      ).resolves.toBeNull();
      expect(db.$queryRaw).not.toHaveBeenCalled();
      await expect(readAppliedPurchaseReversals(db, buyer, query)).resolves.toStrictEqual({
        items: [],
      });
      expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses another tenant or incomplete keys before reading', async () => {
    const db = { $queryRaw: jest.fn() };
    await asActor({ organizationId: foreign }, async () => {
      await expect(readPurchaseReversal(db, buyer, order, settlement)).resolves.toBeNull();
      await expect(readPurchaseReversal(db, foreign, '', settlement)).resolves.toBeNull();
      await expect(readPurchaseReversal(db, foreign, order, '')).resolves.toBeNull();
      // @ts-expect-error A caller omitting the required key must not gain order-only access.
      await expect(readPurchaseReversal(db, foreign, order)).resolves.toBeNull();
    });
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('propagates unavailable evidence instead of reporting a rejection', async () => {
    const db = { $queryRaw: jest.fn().mockRejectedValue(new Error('unavailable')) };
    await expect(
      asActor({ organizationId: buyer }, () => readPurchaseReversal(db, buyer, order, settlement)),
    ).rejects.toThrow('unavailable');
  });

  it.each([
    ['SETTLED', ['REJECTED'], false, { status: 'REJECTED', rewardIds: [] }],
    ['SETTLED', ['PROPOSED', 'REJECTED'], false, { status: 'PENDING', rewardIds }],
    ['PARTIALLY_REVERSED', ['OPEN', 'APPLIED'], false, { status: 'APPLIED', rewardIds }],
    ['REVERSED', ['APPLIED', 'REJECTED'], true, { status: 'APPLIED', rewardIds }],
    ['PARTIALLY_REVERSED', ['APPLIED'], true, null],
    ['REVERSED', ['APPLIED'], false, null],
    ['SETTLED', ['APPLIED'], false, null],
    ['HELD', ['OPEN'], false, null],
  ])(
    'checks %s against %j with full reversal %s',
    async (status, cases, fullyReversed, expected) => {
      const db = {
        $queryRaw: jest
          .fn()
          .mockResolvedValue([
            { status, cases, fullyReversed, grants: rewardIds.map((id) => ({ id })) },
          ]),
      };
      await expect(
        asActor({ organizationId: buyer }, () =>
          readPurchaseReversal(db, buyer, order, settlement),
        ),
      ).resolves.toStrictEqual(expected);
    },
  );
});

// Shadow only this session's relations. No production triggers or posted records are modified.
async function seedEvidenceTables(tx: Tx): Promise<void> {
  await tx.$executeRaw`CREATE TEMP TABLE "transaction" ON COMMIT DROP AS TABLE public."transaction" WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement ON COMMIT DROP AS TABLE public.settlement WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement_reversal ON COMMIT DROP AS TABLE public.settlement_reversal WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement_creation_quarantine ON COMMIT DROP AS TABLE public.settlement_creation_quarantine WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE journal ON COMMIT DROP AS TABLE public.journal WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward ON COMMIT DROP AS TABLE public.reward WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward_source_evaluation ON COMMIT DROP AS TABLE public.reward_source_evaluation WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward_purchase_reservation_detail ON COMMIT DROP AS TABLE public.reward_purchase_reservation_detail WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward_rule ON COMMIT DROP AS TABLE public.reward_rule WITH NO DATA`;
}

async function seed(
  tx: Tx,
  status: TransactionStatus,
  purchaseGross: bigint,
  commission: bigint,
): Promise<void> {
  await seedEvidenceTables(tx);
  await tx.$executeRaw`CREATE TEMP TABLE reward_balance ON COMMIT DROP AS TABLE public.reward_balance WITH NO DATA`;
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward_balance (organization_id, user_id, total_points, lifetime_credit_minor)
    VALUES (${buyer}, 'member-a', 101, 42), (${buyer}, 'member-b', 32, 0),
           (${foreign}, 'member-a', 87, 11)
  `;
  await seedPurchase(tx, status, buyer, order, transaction, settlement, purchaseGross, commission);
  // Matching only one side of the link, or both in another tenant, cannot create a case.
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
    VALUES (${foreign}, ${transaction}, ${settlement}, 'OPEN'),
           (${buyer}, ${id('TXN')}, ${settlement}, 'OPEN'),
           (${buyer}, ${transaction}, ${id('STL')}, 'OPEN')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type, credit_per_point_minor)
    VALUES ('local', ${buyer}, 'ORDER_COMPLETED', 'POINTS', NULL),
           ('global', NULL, 'ORDER_COMPLETED', 'POINTS', NULL),
           ('foreign', ${foreign}, 'ORDER_COMPLETED', 'POINTS', NULL),
           ('cash', ${buyer}, 'ORDER_COMPLETED', 'CASHBACK', NULL),
           ('credit', ${buyer}, 'ORDER_COMPLETED', 'POINTS', 1)
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
      points, monetised, credit_amount_minor, journal_id, currency, user_id)
    VALUES (${rewardIds[1]}, ${buyer}, 'local', 'ORDER_COMPLETED', ${order}, 5, false, 0, NULL, 'IRR', 'member-a'),
           (${rewardIds[0]}, ${buyer}, 'global', 'ORDER_COMPLETED', ${order}, 3, false, 0, NULL, 'IRR', 'member-a')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
      points, monetised, credit_amount_minor, journal_id, currency)
    VALUES ('other', ${buyer}, 'local', 'ORDER_COMPLETED', ${id('ORD')}, 5, false, 0, NULL, 'IRR'),
           ('tenant', ${foreign}, 'global', 'ORDER_COMPLETED', ${order}, 3, false, 0, NULL, 'IRR'),
           ('rule', ${buyer}, 'foreign', 'ORDER_COMPLETED', ${order}, 3, false, 0, NULL, 'IRR'),
           ('event', ${buyer}, 'local', 'USAGE_RECORDED', ${order}, 5, false, 0, NULL, 'IRR'),
           ('cash', ${buyer}, 'cash', 'ORDER_COMPLETED', ${order}, 1, false, 0, NULL, 'IRR'),
           ('credit', ${buyer}, 'credit', 'ORDER_COMPLETED', ${order}, 1, false, 0, NULL, 'IRR'),
           ('journal', ${buyer}, 'local', 'ORDER_COMPLETED', ${order}, 1, false, 0, 'linked', 'IRR'),
           ('amount', ${buyer}, 'local', 'ORDER_COMPLETED', ${order}, 1, false, 1, NULL, 'IRR'),
           ('money', ${buyer}, 'local', 'ORDER_COMPLETED', ${order}, 1, true, 0, NULL, 'IRR')
  `;
}

async function seedPurchase(
  tx: Tx,
  status: TransactionStatus,
  owner: string,
  orderId: string,
  transactionId: string,
  settlementId: string,
  purchaseGross = gross,
  commission = defaultCommission,
  journalId = id('JRN'),
): Promise<void> {
  const postedAt = new Date(settledAt);
  await tx.$executeRaw`
    INSERT INTO pg_temp."transaction" (id, organization_id, counterparty_organization_id, source_type,
      source_reference, transaction_type, business_line, status, gross_amount_minor,
      commission_amount_minor, net_amount_minor, currency, settled_at)
    VALUES (${transactionId}, ${owner}, ${supplier}, 'ORDER', ${orderId}, 'MARKETPLACE_ORDER', 'PARTS',
            ${status}::"TransactionStatus", ${purchaseGross}, ${commission}, ${purchaseGross - commission}, 'IRR', ${postedAt})
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement (id, organization_id, transaction_id, payer_organization_id,
      payee_organization_id, gross_amount_minor, commission_amount_minor, net_amount_minor, currency,
      journal_id, settled_by, settled_at)
    VALUES (${settlementId}, ${owner}, ${transactionId}, ${owner}, ${supplier}, ${purchaseGross}, ${commission},
            ${purchaseGross - commission}, 'IRR', ${journalId}, ${ITEST_ACTOR}, ${postedAt})
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type, posted_by, posted_at)
    VALUES (${journalId}, ${owner}, ${transactionId}, 'SETTLEMENT', ${ITEST_ACTOR}, ${postedAt})
  `;
}

async function seedWorklistPurchase(
  tx: Tx,
  digit: string,
  status: TransactionStatus,
  organizationId = buyer,
  orderId = id('ORD'),
): Promise<{
  organizationId: string;
  orderId: string;
  transactionId: string;
  settlementId: string;
}> {
  const transactionId = id('TXN');
  const settlementId = `STL_${digit.repeat(26)}`;
  await seedPurchase(tx, status, organizationId, orderId, transactionId, settlementId);
  return { organizationId, orderId, transactionId, settlementId };
}

function worklist(
  tx: Tx,
  organizationId = buyer,
  query: Parameters<typeof readPurchaseReversalWorklist>[2] = {},
): ReturnType<typeof readPurchaseReversalWorklist> {
  return runWithContext(reviewer(organizationId), () =>
    readPurchaseReversalWorklist(tx, organizationId, query),
  );
}

function applications(
  tx: Tx,
  organizationId = buyer,
  query: Parameters<typeof readAppliedPurchaseReversals>[2] = {},
): ReturnType<typeof readAppliedPurchaseReversals> {
  return runWithContext(reviewer(organizationId), () =>
    readAppliedPurchaseReversals(tx, organizationId, query),
  );
}

function expectedAmounts(
  appliedGrossMinor: bigint,
  appliedCommissionMinor: bigint,
): {
  appliedGrossMinor: bigint;
  appliedNetMinor: bigint;
  appliedCommissionMinor: bigint;
  remainingGrossMinor: bigint;
  remainingNetMinor: bigint;
  remainingCommissionMinor: bigint;
} {
  const appliedNetMinor = appliedGrossMinor - appliedCommissionMinor;
  return {
    appliedGrossMinor,
    appliedNetMinor,
    appliedCommissionMinor,
    remainingGrossMinor: gross - appliedGrossMinor,
    remainingNetMinor: gross - defaultCommission - appliedNetMinor,
    remainingCommissionMinor: defaultCommission - appliedCommissionMinor,
  };
}

function reviewer(organizationId: string): ReturnType<typeof createSystemContext> {
  return createSystemContext({
    organizationId,
    callerService: 'economic-service',
    correlationId: 'test-reversal-impact',
  });
}

function byGrant(
  tx: Tx,
  grantId: string,
  organizationId = buyer,
): ReturnType<typeof readPurchaseReversalByGrant> {
  return runWithContext(reviewer(organizationId), () =>
    readPurchaseReversalByGrant(tx, organizationId, grantId),
  );
}

function resolveCase(
  tx: Tx,
  reversalId: string,
  organizationId = buyer,
): ReturnType<typeof readPurchaseReversalCase> {
  return runWithContext(reviewer(organizationId), () =>
    readPurchaseReversalCase(tx, organizationId, reversalId),
  );
}

function impact(tx: Tx, organizationId = buyer): ReturnType<typeof readPurchaseReversalImpact> {
  return runWithContext(reviewer(organizationId), () =>
    readPurchaseReversalImpact(tx, organizationId, order, settlement),
  );
}

function summary(tx: Tx, organizationId = buyer): ReturnType<typeof readPurchaseReversalSummary> {
  return runWithContext(reviewer(organizationId), () =>
    readPurchaseReversalSummary(tx, organizationId, order, settlement),
  );
}

function breakdown(
  tx: Tx,
  organizationId = buyer,
  settlementId = settlement,
): ReturnType<typeof readPurchaseReversalRuleBreakdown> {
  return runWithContext(reviewer(organizationId), () =>
    readPurchaseReversalRuleBreakdown(tx, organizationId, order, settlementId),
  );
}

const noOutstanding = {
  outstandingFrozenGrantCount: 0,
  knownOutstandingFrozenPoints: 0n,
  missingOutstandingReservationDetailCount: 0,
};
const noReservationIssues = {
  reservationPointMismatchCount: 0,
  reservationExcessPoints: 0n,
  reservationShortfallPoints: 0n,
  missingReservationDetailCount: 0,
};
const globalRule = {
  ruleId: 'global',
  matchedGrossPoints: 3n,
  frozenMatchedGrossPoints: 0n,
  unattributedGrossPoints: 3n,
  ...noReservationIssues,
  ...noOutstanding,
};
const localRule = {
  ruleId: 'local',
  matchedGrossPoints: 5n,
  frozenMatchedGrossPoints: 0n,
  unattributedGrossPoints: 5n,
  ...noReservationIssues,
  ...noOutstanding,
};
const legacyRules = [globalRule, localRule];

function balances(tx: Tx, organizationId: string): Promise<unknown[]> {
  return tx.$queryRaw`
    SELECT user_id, total_points, lifetime_credit_minor FROM pg_temp.reward_balance
    WHERE organization_id = ${organizationId} ORDER BY user_id
  `;
}

const members = [
  { userId: 'member-a', points: 8n },
  { userId: 'member-b', points: 7n },
];

async function seedMemberAndReplay(tx: Tx): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type)
    VALUES ('second', ${buyer}, 'ORDER_COMPLETED', 'POINTS')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
      points, monetised, credit_amount_minor, journal_id, currency, user_id)
    VALUES (${id('RWD')}, ${buyer}, 'second', 'ORDER_COMPLETED', ${order}, 7, false, 0, NULL, 'IRR', 'member-b')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.reward SELECT * FROM pg_temp.reward
    WHERE organization_id = ${buyer} AND id = ${rewardIds[0]}
  `;
}

async function applied(
  tx: Tx,
  amount: bigint,
  fee: bigint,
  {
    organizationId = buyer,
    transactionId = transaction,
    settlementId = settlement,
    journalOwner = organizationId,
    reversalId = id('SRV'),
    journalId: journal = id('JRN'),
  }: {
    organizationId?: string;
    transactionId?: string;
    settlementId?: string;
    journalOwner?: string;
    reversalId?: string;
    journalId?: string;
  } = {},
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type, posted_by, posted_at)
    VALUES (${journal}, ${journalOwner}, ${transactionId}, 'SETTLEMENT_REVERSAL', ${ITEST_ACTOR}, ${new Date(settledAt)})
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement_reversal (id, organization_id, transaction_id, settlement_id, status,
      gross_minor, commission_minor, net_minor, journal_id)
    VALUES (${reversalId}, ${organizationId}, ${transactionId}, ${settlementId}, 'APPLIED', ${amount}, ${fee}, ${amount - fee}, ${journal})
  `;
}

async function writes(tx: Tx): Promise<bigint> {
  const [row] = await tx.$queryRaw<{ count: bigint }[]>`
    SELECT COALESCE(sum(n_tup_ins + n_tup_upd + n_tup_del), 0)::bigint AS count
    FROM pg_stat_xact_user_tables
  `;
  return row!.count;
}

describe('purchase reversal evidence (PostgreSQL)', () => {
  let db: PrismaClient;
  beforeAll(() => {
    db = new PrismaClient({ datasources: { db: { url: ownerDatabaseUrl() } } });
  });
  afterAll(async () => db?.$disconnect());

  function check(
    status: TransactionStatus,
    run: (tx: Tx) => Promise<void>,
    purchaseGross = gross,
    commission = defaultCommission,
  ): Promise<void> {
    return asActor({ organizationId: buyer }, () =>
      db.$transaction(async (tx) => {
        await seed(tx, status, purchaseGross, commission);
        const buyerBefore = await balances(tx, buyer);
        const foreignBefore = await balances(tx, foreign);
        await run(tx);
        expect(await balances(tx, buyer)).toStrictEqual(buyerBefore);
        expect(await balances(tx, foreign)).toStrictEqual(foreignBefore);
      }),
    );
  }

  it('refuses voided refunds and offsets once on replay of valid cumulative refunds', async () => {
    const orderId = id('ORD');
    const transactionId = id('TXN');
    const settlementId = id('STL');
    const journalId = id('JRN');
    const otherOrderCase = id('SRV');
    const ruleId = id('RWR');
    const userId = 'USR-TEST-BUYER';
    const purchase = { organizationId: buyer, userId, orderId, settlementId };
    const source = {
      organizationId: buyer,
      triggerEvent: 'ORDER_COMPLETED' as const,
      sourceReference: orderId,
    };
    const candidates = [{ ruleId, points: 5, periodKey: '2026-03' }];
    const principal = reviewer(buyer);
    const settled = {
      eventId: id('EVT'),
      eventName: 'SETTLEMENT_COMPLETED',
      eventVersion: 1,
      producer: 'economic-service',
      aggregateType: 'Settlement',
      aggregateId: settlementId,
      tenantId: buyer,
      correlationId: principal.correlationId,
      occurredAt: settledAt,
      actor: { type: 'USER', id: userId },
      payload: {
        organizationId: buyer,
        settlementId,
        transactionId,
        journalId,
        settledAt,
        payerOrganizationId: buyer,
        payeeOrganizationId: supplier,
        grossAmountMinor: gross.toString(),
        commissionAmountMinor: defaultCommission.toString(),
        netAmountMinor: (gross - defaultCommission).toString(),
        currency: 'IRR',
      },
    };
    const resolve = async () => ({ ...purchase, journalId, settledAt });
    const replay = { ...settled, eventId: id('EVT') };
    const refund = (amount: bigint, fee: bigint) => {
      const reversalId = id('SRV');
      const event = {
        ...settled,
        eventId: id('EVT'),
        eventName: 'SETTLEMENT_REVERSAL_APPLIED',
        aggregateType: 'SettlementReversal',
        aggregateId: reversalId,
        payload: { reversalId, status: 'APPLIED' },
      };
      return { reversalId, journalId: id('JRN'), amount, fee, event };
    };
    const first = refund(1n, 0n);
    const second = refund(gross - 2n, defaultCommission);
    const last = refund(1n, 0n);
    const excess = refund(1n, 0n);

    async function seedReservation(
      tx: Tx,
      status: TransactionStatus,
    ): Promise<PurchaseReservationRepository> {
      await seedPurchase(
        tx,
        status,
        buyer,
        orderId,
        transactionId,
        settlementId,
        gross,
        defaultCommission,
        journalId,
      );
      await tx.$executeRaw`CREATE UNIQUE INDEX ON pg_temp.reward_source_evaluation
        (organization_id, trigger_event, source_reference)`;
      const repo = new PurchaseReservationRepository(tx);
      expect(
        await repo.insert([source, userId, new Date(settledAt)], settled.eventId, candidates),
      ).toBe(true);
      await tx.$executeRaw`INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type)
        VALUES (${ruleId}, ${buyer}, 'ORDER_COMPLETED', 'POINTS')`;
      return repo;
    }

    // Only the simulation checkpoint crosses transactions. Never put a negative
    // amount in an immutable reservation or write to a financial journal.
    const schema = Prisma.raw('recovery_' + randomUUID().replaceAll('-', ''));
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`CREATE SCHEMA ${schema}`;
      await tx.$executeRaw`
        CREATE TABLE ${schema}.fixture (
          organization_id text, order_id text, grant_id text, snapshot jsonb NOT NULL,
          PRIMARY KEY (organization_id, order_id, grant_id)
        )
      `;
    });
    try {
      await check('SETTLED', (tx) =>
        runWithContext(principal, async () => {
          const repo = await seedReservation(tx, 'SETTLED');
          const read = jest.fn(async () => ({
            settlementId,
            decision: { eligible: true as const, source, userId, candidates },
            evaluation: {
              ...source,
              origin: 'EVENT',
              outcome: 'EVALUATED',
              subjectUserId: userId,
              ruleIds: [ruleId],
            },
            details: await repo.read(source),
          }));
          const store = new PurchasePostingFixtureStore(tx);
          const original = new PurchasePostingSimulation(
            read,
            () => ({
              ...purchase,
              status: 'SETTLED',
              cases: [],
              fullyReversed: false,
            }),
            store,
            resolve,
          );
          expect(await original.deliver(settled)).toEqual({ addedPoints: 5 });
          const prior = store.checkpoint(purchase);
          const grant = prior?.grants[0];
          if (!grant) throw new Error('Expected a seeded purchase grant');
          expect(read).toHaveBeenCalledTimes(1);
          await tx.$executeRaw`INSERT INTO ${schema}.fixture (organization_id, order_id, grant_id, snapshot)
            VALUES (${buyer}, ${orderId}, ${grant.id}, ${JSON.stringify(prior)}::jsonb)`;
        }),
      );

      // Rebuild only the synthetic owner evidence. Each delivery group starts
      // with the JSONB checkpoint committed by the preceding transaction.
      const receipts: { reversalId: string; receiptRef: string }[] = [];
      async function recover(
        status: 'PARTIALLY_REVERSED' | 'REVERSED',
        history: readonly (typeof first & { counterEntryOwner?: string })[],
        verify: (
          handler: PurchasePostingSimulation,
          store: PurchasePostingFixtureStore,
        ) => Promise<void>,
      ): Promise<void> {
        await check('REVERSED', (tx) =>
          runWithContext(principal, async () => {
            const repo = await seedReservation(tx, status);
            const rows = await tx.$queryRaw<{ grantId: string; snapshot: unknown }[]>`
              SELECT grant_id AS "grantId", snapshot FROM ${schema}.fixture
              WHERE organization_id = ${buyer} AND order_id = ${orderId}
            `;
            expect(rows).toHaveLength(1);
            const { grantId, snapshot } = rows[0]!;
            const store = PurchasePostingFixtureStore.restore(tx, purchase, snapshot);
            if (!store) throw new Error('Expected a recoverable posting');
            const restored = store.checkpoint(purchase);
            expect(restored).toStrictEqual(snapshot);
            expect(restored?.partialRefunds).toStrictEqual(receipts.length ? receipts : undefined);
            await tx.$executeRaw`
              INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
                points, monetised, credit_amount_minor, journal_id, currency, user_id)
              VALUES (${grantId}, ${buyer}, ${ruleId}, 'ORDER_COMPLETED', ${orderId},
                ${candidates[0]!.points}, false, 0, NULL, 'IRR', ${userId})
            `;
            await applied(tx, gross, defaultCommission, { reversalId: otherOrderCase });
            await applied(tx, gross, defaultCommission, {
              transactionId,
              settlementId,
              organizationId: foreign,
            });
            for (const { reversalId, journalId, amount, fee, counterEntryOwner } of history) {
              await applied(tx, amount, fee, {
                transactionId,
                settlementId,
                reversalId,
                journalId,
              });
              if (counterEntryOwner) {
                await tx.$executeRaw`
                  INSERT INTO pg_temp.journal (id, organization_id, journal_type, reverses_id)
                  VALUES (${id('JRN')}, ${counterEntryOwner}, 'REVERSAL', ${journalId})
                `;
              }
            }

            const read = jest.fn(async () => null);
            const handler = new PurchasePostingSimulation(
              read,
              () => ({
                ...purchase,
                status,
                cases: ['APPLIED'],
                fullyReversed: status === 'REVERSED',
              }),
              store,
              resolve,
            );
            const before = await writes(tx);
            expect(await readPurchaseReversalCase(tx, buyer, otherOrderCase)).toMatchObject({
              orderId: order,
              settlementId: settlement,
              status: 'APPLIED',
            });
            expect(await store.reversal(purchase)?.simulate(purchase, otherOrderCase)).toBeNull();
            expect(store.checkpoint(purchase)).toStrictEqual(snapshot);
            if (status === 'PARTIALLY_REVERSED') {
              const cases = await readAppliedPurchaseReversalCases(
                tx,
                buyer,
                orderId,
                settlementId,
              );
              expect(cases?.items).toHaveLength(history.length);
              expect(cases?.items).toEqual(
                expect.arrayContaining(
                  history.map(({ reversalId, amount, fee }) => ({
                    reversalId,
                    grossMinor: amount,
                    commissionMinor: fee,
                    netMinor: amount - fee,
                  })),
                ),
              );
            }
            await verify(handler, store);
            expect(read).not.toHaveBeenCalled();
            expect(await repo.read(source)).toStrictEqual(candidates);
            expect(await writes(tx)).toBe(before);
            const saved = store.checkpoint(purchase);
            expect(saved?.grants).toEqual([{ id: grantId, ruleId, points: 5 }]);
            expect(saved?.partialRefunds).toStrictEqual(receipts.length ? receipts : undefined);
            expect(
              await tx.$executeRaw`UPDATE ${schema}.fixture SET snapshot = ${JSON.stringify(saved)}::jsonb
              WHERE organization_id = ${buyer} AND order_id = ${orderId} AND grant_id = ${grantId}`,
            ).toBe(1);
          }),
        );
      }

      const opening = { netPoints: 5n, compensations: [] };
      await recover('REVERSED', [], async (handler, store) => {
        expect(await handler.deliver(replay)).toBeNull();
        expect(store.reversal(purchase)?.balance(purchase)).toEqual(opening);
      });
      for (const { history, deliveries } of [
        { history: [first], deliveries: [first, first] },
        { history: [first, second], deliveries: [second, first, second] },
      ]) {
        await recover('PARTIALLY_REVERSED', history, async (handler, store) => {
          const reversal = store.reversal(purchase);
          const prior = store.checkpoint(purchase);
          for (const { event, reversalId } of deliveries) {
            expect(await handler.deliver(event)).toBeNull();
            expect(reversal?.balance(purchase)).toEqual(opening);
            const current = store.checkpoint(purchase);
            // Pin the first verified reference for each case across duplicate
            // deliveries, transaction boundaries and eventual compensation.
            if (!receipts.some((receipt) => receipt.reversalId === reversalId)) {
              const reference = current?.partialRefunds?.[receipts.length]?.receiptRef;
              if (!reference) throw new Error('Missing verified partial refund receipt');
              expect(reference).toMatch(/^[a-f0-9]{64}$/);
              expect(receipts.map((receipt) => receipt.receiptRef)).not.toContain(reference);
              receipts.push({ reversalId, receiptRef: reference });
            }
            expect(current).toStrictEqual({ ...prior, partialRefunds: receipts });
          }
          expect(await handler.deliver(replay)).toBeNull();
          expect(await reversal?.reconcile(purchase)).toEqual({
            status: 'UNRESOLVED',
            compensatedGrants: null,
          });
          expect(reversal?.balance(purchase)).toEqual(opening);
          expect(store.checkpoint(purchase)).toStrictEqual({ ...prior, partialRefunds: receipts });
        });
      }

      const complete = [first, second, last];
      const voided = [first, { ...second, counterEntryOwner: buyer }, last];
      // Even if dropping the voided case would leave exact coverage, the evidence is inconsistent.
      for (const history of [voided, [...complete, { ...excess, counterEntryOwner: buyer }]]) {
        await recover('REVERSED', history, async (handler, store) => {
          const prior = store.checkpoint(purchase);
          expect(prior?.offsets).toEqual([]);
          for (const { event } of [last, second, last]) {
            expect(await handler.deliver(event)).toBeNull();
          }
          expect(await handler.deliver(replay)).toBeNull();
          expect(store.reversal(purchase)?.balance(purchase)).toEqual(opening);
          expect(store.checkpoint(purchase)).toStrictEqual(prior);
        });
      }

      const foreignCounter = [first, { ...second, counterEntryOwner: foreign }, last];
      await recover('REVERSED', foreignCounter, async (handler, store) => {
        expect(store.reversal(purchase)?.balance(purchase)).toEqual(opening);
        const prior = store.checkpoint(purchase);
        // The last case is documented, but its event has not arrived yet.
        expect(await handler.deliver(replay)).toEqual({ addedPoints: 0 });
        const saved = store.checkpoint(purchase);
        expect(saved).toStrictEqual({
          ...prior,
          compensationRef: expect.stringMatching(/^[a-f0-9]{64}$/),
          offsets: [{ grantId: prior?.grants[0].id, points: '-5' }],
        });
        expect(await handler.deliver(settled)).toEqual({ addedPoints: 0 });
        expect(await handler.compensate(buyer, first.reversalId)).toBe(0);
        expect(store.checkpoint(purchase)).toStrictEqual(saved);
      });
      await recover('REVERSED', voided, async (handler, store) => {
        const saved = store.checkpoint(purchase);
        expect(saved?.offsets).toHaveLength(1);
        expect(await handler.deliver(first.event)).toBeNull();
        expect(await handler.deliver(replay)).toBeNull();
        expect(store.checkpoint(purchase)).toStrictEqual(saved);
      });
      await recover('REVERSED', complete, async (handler, store) => {
        const saved = store.checkpoint(purchase);
        const closing = {
          netPoints: 0n,
          compensations: [{ grantId: saved?.grants[0]?.id, points: -5n }],
        };
        expect(store.reversal(purchase)?.balance(purchase)).toEqual(closing);
        for (const { event } of [second, last, first, last]) {
          expect(await handler.deliver(event)).toEqual({ compensatedGrants: 0 });
          expect(store.reversal(purchase)?.balance(purchase)).toEqual(closing);
        }
        expect(store.checkpoint(purchase)).toStrictEqual(saved);
      });
      await recover('REVERSED', [...complete, excess], async (handler, store) => {
        const saved = store.checkpoint(purchase);
        expect(await handler.deliver(excess.event)).toBeNull();
        expect(await handler.deliver(first.event)).toBeNull();
        expect(store.checkpoint(purchase)).toStrictEqual(saved);
      });
    } finally {
      // ISOLATION-ALLOW-UNBOUNDED: both drops target only this run’s UUID-named fixture schema, without CASCADE.
      await db.$executeRaw`DROP TABLE ${schema}.fixture`;
      await db.$executeRaw`DROP SCHEMA ${schema}`;
    }
  });

  async function seedReversalLookup(
    tx: Tx,
    { postGrants = true, withAppliedSibling = true, recipient = 'member-a' } = {},
  ) {
    const orderId = id('ORD');
    const transactionId = id('TXN');
    const settlementId = id('STL');
    const journalId = id('JRN');
    const first = id('SRV');
    const firstJournalId = id('JRN');
    const last = id('SRV');
    const rule = id('RWR');
    const globalRule = id('RWR');
    const grants = [id('RWD'), id('RWD')].sort();
    const at = new Date('2026-03-01T00:00:00Z');
    const source = {
      organizationId: buyer,
      triggerEvent: 'ORDER_COMPLETED' as const,
      sourceReference: orderId,
    };
    await seedPurchase(
      tx,
      withAppliedSibling ? 'PARTIALLY_REVERSED' : 'SETTLED',
      buyer,
      orderId,
      transactionId,
      settlementId,
      gross,
      defaultCommission,
      journalId,
    );
    if (withAppliedSibling)
      await applied(tx, 1n, 0n, {
        transactionId,
        settlementId,
        reversalId: first,
        journalId: firstJournalId,
      });
    await tx.$executeRaw`CREATE TEMP TABLE reward_purchase_reservation_compensation_detail
      ON COMMIT DROP AS TABLE public.reward_purchase_reservation_compensation_detail WITH NO DATA`;
    await tx.$executeRaw`CREATE UNIQUE INDEX ON pg_temp.reward_source_evaluation
      (organization_id, trigger_event, source_reference)`;
    await runWithContext(reviewer(buyer), () =>
      new PurchaseReservationRepository(tx).insert([source, recipient, at], id('EVT'), [
        { ruleId: rule, points: 6, periodKey: '2026-03' },
        { ruleId: globalRule, points: 5, periodKey: '2026-03' },
      ]),
    );
    await tx.$executeRaw`INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type)
      VALUES (${rule}, ${buyer}, 'ORDER_COMPLETED', 'POINTS'), (${globalRule}, NULL, 'ORDER_COMPLETED', 'POINTS')`;
    if (postGrants) {
      await tx.$executeRaw`INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
        points, monetised, credit_amount_minor, currency, user_id, occurred_at, granted_at, period_key)
      SELECT CASE WHEN rule_id = ${rule} THEN ${grants[1]} ELSE ${grants[0]} END,
        organization_id, rule_id, trigger_event, source_reference, points, false, 0, 'IRR', ${recipient}, ${at}, ${at}, period_key
      FROM pg_temp.reward_purchase_reservation_detail WHERE organization_id = ${buyer} AND source_reference = ${orderId}`;
    }
    // The temporary evaluation table has no timestamp default.
    await tx.$executeRaw`UPDATE pg_temp.reward_source_evaluation SET evaluated_at = ${at}
      WHERE organization_id = ${buyer} AND source_reference = ${orderId}
        AND trigger_event = 'ORDER_COMPLETED' AND subject_user_id = ${recipient}`;
    const lookup =
      (includeUnposted: boolean, includePending = false) =>
      (
        reversalId: string,
        userId = 'member-a',
        organizationId = buyer,
      ): ReturnType<typeof readOwnedPurchaseByReversal> =>
        asActor({ organizationId, userId, subject: 'buyer-subject' }, () =>
          readOwnedPurchaseByReversal(tx, reversalId, includeUnposted, includePending),
        );
    return {
      orderId,
      transactionId,
      settlementId,
      journalId,
      firstJournalId,
      first,
      last,
      grants,
      evaluatedAt: at,
      pendingPage: (
        userId = 'member-a',
        organizationId = buyer,
      ): ReturnType<typeof readOwnedPendingReversals> =>
        asActor({ organizationId, userId, subject: 'buyer-subject' }, () =>
          readOwnedPendingReversals(tx, 1, Prisma.empty),
        ),
      page: (
        userId = 'member-a',
        organizationId = buyer,
      ): ReturnType<typeof readOwnedPostedReversals> =>
        asActor({ organizationId, userId, subject: 'buyer-subject' }, () =>
          readOwnedPostedReversals(tx, 1, Prisma.empty),
        ),
      read: lookup(false),
      readWithReservation: lookup(true),
      readPending: lookup(false, true),
      readPendingWithReservation: lookup(true, true),
    };
  }

  const fundingCases = [
    'funded',
    'direct payment',
    'missing hold',
    'foreign hold',
    'unreleased hold',
    'different release journal',
    'wrong hold amount',
    'voided placement',
    'foreign payer debit',
    'missing placement credit',
    'foreign placement credit',
    'foreign escrow account',
    'missing settlement debit',
    'foreign settlement debit',
    'short settlement debit',
    'wallet settlement debit',
    'orphan escrow debit',
  ] as const;

  async function seedFunding(
    tx: Tx,
    transactionId: string,
    journalId: string,
    scenario: (typeof fundingCases)[number],
  ): Promise<void> {
    const wallet = id('WLT');
    const cash = id('ACC');
    const escrow = id('ACC');
    const placement = id('JRN');
    const at = new Date(settledAt);
    const direct = scenario === 'direct payment';
    const heldAt = direct || scenario === 'orphan escrow debit' ? null : at;
    // Missing hold evidence must not turn a previously held order into a direct payment.
    const debit =
      direct || scenario === 'missing hold' || scenario === 'wallet settlement debit'
        ? cash
        : escrow;
    await tx.$executeRaw`CREATE TEMP TABLE wallet ON COMMIT DROP AS TABLE public.wallet WITH NO DATA`;
    await tx.$executeRaw`CREATE TEMP TABLE wallet_hold ON COMMIT DROP AS TABLE public.wallet_hold WITH NO DATA`;
    await tx.$executeRaw`CREATE TEMP TABLE ledger_account ON COMMIT DROP AS TABLE public.ledger_account WITH NO DATA`;
    await tx.$executeRaw`CREATE TEMP TABLE ledger_entry ON COMMIT DROP AS TABLE public.ledger_entry WITH NO DATA`;
    await tx.$executeRaw`
      UPDATE pg_temp."transaction" SET status = 'REVERSED', held_at = ${heldAt}
      WHERE organization_id = ${buyer} AND id = ${transactionId}
    `;
    await tx.$executeRaw`
      INSERT INTO pg_temp.wallet (id, organization_id, ledger_account_id, currency)
      VALUES (${wallet}, ${buyer}, ${cash}, 'IRR')
    `;
    if (heldAt && scenario !== 'missing hold') {
      await tx.$executeRaw`
        INSERT INTO pg_temp.wallet_hold (id, organization_id, wallet_id, amount_minor, currency, status,
          reference, reference_type, placed_journal_id, resolved_journal_id, placed_at, placed_by,
          resolved_at, resolved_by)
        VALUES (${id('HLD')}, ${scenario === 'foreign hold' ? foreign : buyer}, ${wallet},
          ${scenario === 'wrong hold amount' ? gross - 1n : gross}, 'IRR',
          ${scenario === 'unreleased hold' ? 'ACTIVE' : 'RELEASED'}::"HoldStatus", ${transactionId},
          'TRANSACTION', ${placement}, ${scenario === 'different release journal' ? id('JRN') : journalId},
          ${at}, ${ITEST_ACTOR}, ${at}, ${ITEST_ACTOR})
      `;
    }
    const supplierCash = id('ACC');
    const revenue = id('ACC');
    await tx.$executeRaw`
      INSERT INTO pg_temp.ledger_account (id, organization_id, purpose, account_type, currency) VALUES
        (${cash}, ${buyer}, 'WALLET', 'LIABILITY', 'IRR'),
        (${escrow}, ${scenario === 'foreign escrow account' ? foreign : buyer}, 'ESCROW', 'LIABILITY', 'IRR'),
        (${supplierCash}, ${supplier}, 'WALLET', 'LIABILITY', 'IRR'),
        (${revenue}, ${PLATFORM_ORGANIZATION_ID}, 'COMMISSION_REVENUE', 'REVENUE', 'IRR')
    `;
    await tx.$executeRaw`
      INSERT INTO pg_temp.ledger_entry (id, journal_id, account_id, organization_id, direction, amount_minor, currency, posted_at) VALUES
        (${id('ENT')}, ${journalId}, ${supplierCash}, ${supplier}, 'CREDIT', ${gross - defaultCommission}, 'IRR', ${at}),
        (${id('ENT')}, ${journalId}, ${revenue}, ${PLATFORM_ORGANIZATION_ID}, 'CREDIT', ${defaultCommission}, 'IRR', ${at})
    `;
    if (scenario !== 'missing settlement debit') {
      await tx.$executeRaw`
        INSERT INTO pg_temp.ledger_entry (id, journal_id, account_id, organization_id, direction, amount_minor, currency, posted_at)
        VALUES (${id('ENT')}, ${journalId}, ${debit}, ${scenario === 'foreign settlement debit' ? foreign : buyer},
          'DEBIT', ${scenario === 'short settlement debit' ? gross - 1n : gross}, 'IRR', ${at})
      `;
    }
    if (direct) return;
    await tx.$executeRaw`
      INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type, posted_by, posted_at)
      VALUES (${placement}, ${buyer}, ${transactionId}, 'FUNDS_HELD', ${ITEST_ACTOR}, ${at})
    `;
    if (scenario === 'voided placement') {
      await tx.$executeRaw`
        INSERT INTO pg_temp.journal (id, organization_id, journal_type, reverses_id)
        VALUES (${id('JRN')}, ${buyer}, 'REVERSAL', ${placement})
      `;
    }
    await tx.$executeRaw`
      INSERT INTO pg_temp.ledger_entry (id, journal_id, account_id, organization_id, direction, amount_minor, currency, posted_at)
      VALUES (${id('ENT')}, ${placement}, ${cash}, ${scenario === 'foreign payer debit' ? foreign : buyer},
        'DEBIT', ${gross}, 'IRR', ${at})
    `;
    if (scenario !== 'missing placement credit') {
      await tx.$executeRaw`
        INSERT INTO pg_temp.ledger_entry (id, journal_id, account_id, organization_id, direction, amount_minor, currency, posted_at)
        VALUES (${id('ENT')}, ${placement}, ${escrow}, ${scenario === 'foreign placement credit' ? foreign : buyer},
          'CREDIT', ${gross}, 'IRR', ${at})
      `;
    }
  }

  describe('original payer funding', () => {
    let service: PrismaService;
    beforeAll(() => {
      service = new PrismaService(ownerDatabaseUrl());
    });
    afterAll(async () => service?.stop());

    it.each(fundingCases)(
      'checks %s before compensating on delivery and replay',
      async (scenario) => {
        const { rewards } = wire(service, {
          ...testEnv(['parts', 'rewards']),
          MARKETPLACE_SERVICE_URL: 'http://127.0.0.1:9',
          ECONOMIC_PURCHASE_REWARD_MODE: 'POINTS',
        });
        const caller = { ...reviewer(buyer), correlationId: randomUUID() };
        const rollback = new Error('rollback compensation fixture');
        await expect(
          runWithContext(caller, () =>
            service.transaction(async (tx) => {
              // Only source evidence is temporary. Use the service's balance and audit
              // writes in the same transaction, then roll everything back.
              await seedEvidenceTables(tx);
              const {
                orderId,
                settlementId,
                transactionId,
                journalId,
                firstJournalId,
                first,
                last,
              } = await seedReversalLookup(tx, { recipient: ITEST_ACTOR });
              await tx.$executeRaw`
                CREATE UNIQUE INDEX ON pg_temp.reward_purchase_reservation_compensation_detail
                  (organization_id, trigger_event, source_reference, rule_id)
              `;
              const lastJournalId = id('JRN');
              await applied(tx, gross - 1n, defaultCommission, {
                transactionId,
                settlementId,
                reversalId: last,
                journalId: lastJournalId,
              });
              await seedFunding(tx, transactionId, journalId, scenario);
              const parties = { buyer, supplier, at: new Date(settledAt) };
              await insertRefundPosting(tx, {
                ...parties,
                journalId: firstJournalId,
                gross: 1n,
                commission: 0n,
              });
              await insertRefundPosting(tx, {
                ...parties,
                journalId: lastJournalId,
                gross: gross - 1n,
                commission: defaultCommission,
              });
              await tx.$executeRaw`
                INSERT INTO reward_balance (organization_id, user_id, total_points, lifetime_credit_minor, updated_at)
                VALUES (${buyer}, ${ITEST_ACTOR}, 11, 42, now()), (${foreign}, ${ITEST_ACTOR}, 87, 11, now())
              `;
              const apply = (reversalId: string) =>
                rewards.reconcilePurchaseReversalInTransaction(tx, {
                  organizationId: buyer,
                  reversalId,
                });
              const funded = scenario === 'funded' || scenario === 'direct payment';
              await expect(apply(last)).resolves.toBe(
                funded ? 'COMPENSATED' : 'SOURCE_UNCONFIRMED',
              );
              for (const replay of [last, first]) {
                await expect(apply(replay)).resolves.toBe(
                  funded ? 'ALREADY_COMPENSATED' : 'SOURCE_UNCONFIRMED',
                );
              }
              const balance = (organizationId: string): Promise<unknown[]> => tx.$queryRaw`
                SELECT total_points, lifetime_credit_minor FROM reward_balance
                WHERE organization_id = ${organizationId} AND user_id = ${ITEST_ACTOR}
              `;
              expect(await balance(buyer)).toEqual([
                { total_points: funded ? 0 : 11, lifetime_credit_minor: 42n },
              ]);
              expect(await balance(foreign)).toEqual([
                { total_points: 87, lifetime_credit_minor: 11n },
              ]);
              expect(
                await tx.$queryRaw`
                  SELECT compensation_points FROM pg_temp.reward_purchase_reservation_compensation_detail
                  WHERE organization_id = ${buyer} AND trigger_event = 'ORDER_COMPLETED' AND source_reference = ${orderId}
                  ORDER BY compensation_points
                `,
              ).toEqual(funded ? [{ compensation_points: -6 }, { compensation_points: -5 }] : []);
              expect(
                await tx.outboxMessage.count({
                  where: {
                    organizationId: buyer,
                    correlationId: caller.correlationId,
                    eventName: AUDIT_EVENT_RECORDED,
                  },
                }),
              ).toBe(funded ? 1 : 0);
              throw rollback;
            }),
          ),
        ).rejects.toBe(rollback);
      },
    );
  });

  async function seedUnappliedCases(
    tx: Tx,
    transactionId: string,
    settlementId: string,
    proposedNet = 1n,
  ): Promise<{ open: string; proposed: string; rejected: string }> {
    const open = id('SRV');
    const proposed = id('SRV');
    const rejected = id('SRV');
    await tx.$executeRaw`INSERT INTO pg_temp.settlement_reversal
      (id, organization_id, transaction_id, settlement_id, status, gross_minor, commission_minor, net_minor)
      VALUES (${open}, ${buyer}, ${transactionId}, ${settlementId}, 'OPEN', NULL, NULL, NULL),
             (${proposed}, ${buyer}, ${transactionId}, ${settlementId}, 'PROPOSED', 1, 0, ${proposedNet}),
             (${rejected}, ${buyer}, ${transactionId}, ${settlementId}, 'REJECTED', NULL, NULL, NULL)`;
    return { open, proposed, rejected };
  }

  it('counts conflicting reversal references only within the buyer’s tenant before posting', async () => {
    await check('SETTLED', async (tx) => {
      const { first, readWithReservation } = await seedReversalLookup(tx, { postGrants: false });
      // Even a disconnected second case must make a tenant-local reference ambiguous.
      const conflict = async (organizationId: string): Promise<void> => {
        await tx.$executeRaw`INSERT INTO pg_temp.settlement_reversal
          (id, organization_id, transaction_id, settlement_id, status)
          VALUES (${first}, ${organizationId}, ${id('TXN')}, ${id('STL')}, 'REJECTED')`;
      };
      await conflict(foreign);
      const before = await writes(tx);
      expect(await readWithReservation(first)).toStrictEqual({
        grantId: null,
        evaluation: 'EVALUATED',
        reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: false },
      });
      expect(await readWithReservation(first, 'member-a', foreign)).toBeNull();
      expect(await writes(tx)).toBe(before);
      await conflict(buyer);
      const ambiguous = await writes(tx);
      expect(await readWithReservation(first)).toBeNull();
      expect(await writes(tx)).toBe(ambiguous);
    });
  });

  it('lists applied siblings once and withholds the purchase on incomplete or foreign evidence', async () => {
    await check('SETTLED', async (tx) => {
      const { orderId, transactionId, settlementId, last, readWithReservation, evaluatedAt, page } =
        await seedReversalLookup(tx, { postGrants: false });
      await seedUnappliedCases(tx, transactionId, settlementId);
      await applied(tx, 1n, 0n, { transactionId, settlementId, reversalId: last });
      const read = (): ReturnType<typeof readOwnedReservationReversals> =>
        asActor({ organizationId: buyer, userId: 'member-a', subject: 'buyer-subject' }, () =>
          readOwnedReservationReversals(tx, 1, Prisma.empty),
        );
      const before = await writes(tx);
      const reversal = { status: 'PARTIALLY_APPLIED', hasPendingCase: true };
      const expected = [{ sourceReference: orderId, evaluatedAt, reversal }];
      expect(await read()).toStrictEqual(expected);
      expect(await page()).toStrictEqual([]);
      expect(await readWithReservation(last)).toStrictEqual({
        grantId: null,
        evaluation: 'EVALUATED',
        reversal,
      });
      expect(await read()).toStrictEqual(expected);
      expect(await writes(tx)).toBe(before);

      await tx.$executeRaw`UPDATE pg_temp.reward_purchase_reservation_detail SET period_key = ''
        WHERE organization_id = ${buyer} AND source_reference = ${orderId} AND points = 5`;
      expect(await read()).toStrictEqual([]);
      await tx.$executeRaw`UPDATE pg_temp.reward_purchase_reservation_detail SET period_key = '2026-03'
        WHERE organization_id = ${buyer} AND source_reference = ${orderId} AND points = 5`;
      expect(await read()).toStrictEqual(expected);
      await applied(tx, 1n, 0n, { transactionId, settlementId, journalOwner: foreign });
      expect(await read()).toStrictEqual([]);
    });
  });

  it('withholds discovery when a malformed proposal accompanies a valid open case', async () => {
    await check('SETTLED', async (tx) => {
      const { transactionId, settlementId, pendingPage } = await seedReversalLookup(tx, {
        withAppliedSibling: false,
        postGrants: false,
      });
      await seedUnappliedCases(tx, transactionId, settlementId, 2n);
      expect(await pendingPage()).toStrictEqual([]);
    });
  });

  it('counts only the buyer’s settlements for a pending purchase before grants post', async () => {
    await check('SETTLED', async (tx) => {
      const { orderId, evaluatedAt, transactionId, settlementId, pendingPage } =
        await seedReversalLookup(tx, { withAppliedSibling: false, postGrants: false });
      await seedUnappliedCases(tx, transactionId, settlementId);
      await seedPurchase(tx, 'SETTLED', foreign, orderId, id('TXN'), id('STL'));
      expect(await pendingPage()).toStrictEqual([
        { sourceReference: orderId, evaluatedAt, grantId: null },
      ]);
      expect(await pendingPage('member-a', foreign)).toStrictEqual([]);
      await seedPurchase(tx, 'SETTLED', buyer, orderId, id('TXN'), id('STL'));
      expect(await pendingPage()).toStrictEqual([]);
    });
  });

  it('recovers the exact proposal after application while its open sibling stays pending', async () => {
    await check('SETTLED', async (tx) => {
      const {
        orderId,
        evaluatedAt,
        transactionId,
        settlementId,
        grants,
        read,
        readPending,
        page,
        pendingPage,
      } = await seedReversalLookup(tx, { withAppliedSibling: false });
      expect(await pendingPage()).toStrictEqual([]);
      const { open, proposed, rejected } = await seedUnappliedCases(
        tx,
        transactionId,
        settlementId,
      );
      const pending = {
        grantId: grants[1],
        reversal: { status: 'PENDING', hasPendingCase: true },
      };
      const before = await writes(tx);
      const discovery = [{ sourceReference: orderId, evaluatedAt, grantId: grants[1] }];
      expect(await pendingPage()).toStrictEqual(discovery);
      expect(await pendingPage()).toStrictEqual(discovery);
      expect(await pendingPage('member-b')).toStrictEqual([]);
      expect(await pendingPage('member-a', foreign)).toStrictEqual([]);
      for (const reference of [open, proposed]) {
        expect(await read(reference)).toBeNull();
        expect(await readPending(reference)).toStrictEqual(pending);
        expect(await readPending(reference, 'member-b')).toBeNull();
        expect(await readPending(reference, 'member-a', foreign)).toBeNull();
      }
      expect(await readPending(rejected)).toBeNull();
      expect(await page()).toStrictEqual([]);
      expect(await writes(tx)).toBe(before);

      const journal = id('JRN');
      await tx.$executeRaw`INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type)
        VALUES (${journal}, ${buyer}, ${transactionId}, 'SETTLEMENT_REVERSAL')`;
      await tx.$executeRaw`UPDATE pg_temp.settlement_reversal SET status = 'APPLIED', journal_id = ${journal}
        WHERE organization_id = ${buyer} AND transaction_id = ${transactionId}
          AND settlement_id = ${settlementId} AND id = ${proposed} AND status = 'PROPOSED'`;
      // Inconsistent transaction coverage must hide both cases.
      expect(await pendingPage()).toStrictEqual([]);
      expect(await readPending(proposed)).toBeNull();
      expect(await readPending(open)).toBeNull();
      await tx.$executeRaw`UPDATE pg_temp."transaction" SET status = 'PARTIALLY_REVERSED'
        WHERE organization_id = ${buyer} AND id = ${transactionId} AND status = 'SETTLED'`;
      const after = await writes(tx);
      const recovered = {
        grantId: grants[1],
        reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
        grants: [
          { grantId: grants[1], points: 6, compensationPoints: null },
          { grantId: grants[0], points: 5, compensationPoints: null },
        ],
      };
      expect(await readPending(proposed)).toStrictEqual(recovered);
      expect(await pendingPage()).toStrictEqual([]);
      expect(await page()).toStrictEqual([{ sourceReference: orderId, evaluatedAt, ...recovered }]);
      expect(await read(proposed)).toStrictEqual(recovered);
      expect(await readPending(open)).toStrictEqual(pending);
      expect(await read(open)).toBeNull();
      expect(await readPending(rejected)).toBeNull();
      expect(await writes(tx)).toBe(after);
    });
  });

  it('requires an exact eligible case and every frozen rule before disclosing a reservation', async () => {
    await check('SETTLED', async (tx) => {
      const {
        orderId,
        transactionId,
        settlementId,
        first,
        read,
        readWithReservation,
        readPending,
        readPendingWithReservation,
      } = await seedReversalLookup(tx, { postGrants: false });
      const { open, proposed, rejected } = await seedUnappliedCases(
        tx,
        transactionId,
        settlementId,
      );
      const before = await writes(tx);
      expect(await read(first)).toBeNull();
      expect(await readWithReservation(first)).toStrictEqual({
        grantId: null,
        evaluation: 'EVALUATED',
        reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
      });
      for (const reference of [open, proposed, rejected, id('SRV')])
        expect(await readWithReservation(reference)).toBeNull();
      for (const reference of [open, proposed]) {
        expect(await readPending(reference)).toBeNull();
        expect(await readPendingWithReservation(reference)).toStrictEqual({
          grantId: null,
          evaluation: 'EVALUATED',
          reversal: { status: 'PENDING', hasPendingCase: true },
        });
      }
      expect(await readPendingWithReservation(rejected)).toBeNull();
      expect(await readPendingWithReservation(open, 'member-b')).toBeNull();
      expect(await readPendingWithReservation(proposed, 'member-a', foreign)).toBeNull();
      expect(await readWithReservation(first, 'member-b')).toBeNull();
      expect(await readWithReservation(first, 'member-a', foreign)).toBeNull();
      expect(await writes(tx)).toBe(before);

      await tx.$executeRaw`UPDATE pg_temp.reward_purchase_reservation_detail SET period_key = ''
        WHERE organization_id = ${buyer} AND source_reference = ${orderId} AND points = 5`;
      expect(await readWithReservation(first)).toBeNull();
      expect(await readPendingWithReservation(open)).toBeNull();
      await tx.$executeRaw`UPDATE pg_temp.reward_purchase_reservation_detail SET period_key = '2026-03',
        organization_id = ${foreign}
        WHERE organization_id = ${buyer} AND source_reference = ${orderId} AND points = 5`;
      const incomplete = await writes(tx);
      expect(await readWithReservation(first)).toBeNull();
      expect(await readPendingWithReservation(proposed)).toBeNull();
      expect(await writes(tx)).toBe(incomplete);
    });
  });

  it('resolves only the buyer’s applied cases to the same purchase and offsets on replay without writes', async () => {
    await check('SETTLED', async (tx) => {
      const {
        orderId,
        transactionId,
        settlementId,
        first,
        last,
        grants,
        read,
        readPending,
        evaluatedAt,
        page,
      } = await seedReversalLookup(tx);
      const { open, proposed, rejected } = await seedUnappliedCases(
        tx,
        transactionId,
        settlementId,
      );
      const before = await writes(tx);
      expect(await read(first)).toStrictEqual({
        grantId: grants[1],
        reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
        grants: [
          { grantId: grants[1], points: 6, compensationPoints: null },
          { grantId: grants[0], points: 5, compensationPoints: null },
        ],
      });
      const expected = [{ sourceReference: orderId, evaluatedAt, ...(await read(first)) }];
      expect(await page()).toStrictEqual(expected);
      expect(await page()).toStrictEqual(expected);
      expect(await page('member-b')).toStrictEqual([]);
      expect(await page('member-a', foreign)).toStrictEqual([]);
      for (const reference of [open, proposed, rejected, id('SRV')])
        expect(await read(reference)).toBeNull();
      expect(await read(first, 'member-b')).toBeNull();
      expect(await read(first, 'member-a', foreign)).toBeNull();
      expect(await writes(tx)).toBe(before);

      await tx.$executeRaw`UPDATE pg_temp.settlement_reversal SET status = 'REJECTED'
        WHERE organization_id = ${buyer} AND settlement_id = ${settlementId} AND id IN (${open}, ${proposed})`;
      await applied(tx, gross - 1n, defaultCommission, {
        transactionId,
        settlementId,
        reversalId: last,
      });
      await tx.$executeRaw`UPDATE pg_temp."transaction" SET status = 'REVERSED'
        WHERE organization_id = ${buyer} AND id = ${transactionId}`;
      await tx.$executeRaw`INSERT INTO pg_temp.reward_purchase_reservation_compensation_detail
        (organization_id, trigger_event, source_reference, rule_id, reserved_points, compensation_points)
        SELECT organization_id, trigger_event, source_reference, rule_id, points, -points
        FROM pg_temp.reward_purchase_reservation_detail WHERE organization_id = ${buyer} AND source_reference = ${orderId}`;
      const compensated = await writes(tx);
      for (const reference of [last, first, last]) {
        expect(await read(reference)).toStrictEqual({
          grantId: grants[1],
          reversal: { status: 'APPLIED', hasPendingCase: false },
          grants: [
            { grantId: grants[1], points: 6, compensationPoints: -6 },
            { grantId: grants[0], points: 5, compensationPoints: -5 },
          ],
        });
      }
      expect(await page()).toStrictEqual([
        { sourceReference: orderId, evaluatedAt, ...(await read(last)) },
      ]);
      expect(await read(last, 'member-b')).toBeNull();
      expect(await read(last, 'member-a', foreign)).toBeNull();
      expect(await read(id('SRV'))).toBeNull();
      expect(await readPending(proposed)).toBeNull();
      expect(await writes(tx)).toBe(compensated);

      const sibling = await seedUnappliedCases(tx, transactionId, settlementId);
      const beforePending = await writes(tx);
      expect(await readPending(sibling.open)).toStrictEqual({
        grantId: grants[1],
        reversal: { status: 'PENDING', hasPendingCase: true },
      });
      expect(await readPending(sibling.rejected)).toBeNull();
      expect(await writes(tx)).toBe(beforePending);
    });
  });

  it('withholds both grants when one reservation period or a sibling journal is unverified', async () => {
    await check('SETTLED', async (tx) => {
      const {
        transactionId,
        settlementId,
        first,
        grants,
        read,
        readWithReservation,
        readPending,
        page,
      } = await seedReversalLookup(tx);
      const { open } = await seedUnappliedCases(tx, transactionId, settlementId);
      await tx.$executeRaw`UPDATE pg_temp.reward SET period_key = '2026-02'
        WHERE organization_id = ${buyer} AND id = ${grants[0]}`;
      expect(await read(first)).toBeNull();
      expect(await readWithReservation(first)).toBeNull();
      expect(await readPending(open)).toBeNull();
      expect(await page()).toStrictEqual([]);
      await tx.$executeRaw`UPDATE pg_temp.reward SET period_key = '2026-02'
        WHERE organization_id = ${buyer} AND id = ${grants[1]}`;
      expect(await readWithReservation(first)).toBeNull();
      expect(await page()).toStrictEqual([]);
      await tx.$executeRaw`UPDATE pg_temp.reward SET period_key = '2026-03'
        WHERE organization_id = ${buyer} AND id IN (${grants[0]}, ${grants[1]})`;
      expect(await read(first)).not.toBeNull();
      await applied(tx, 1n, 0n, { transactionId, settlementId, journalOwner: foreign });
      const before = await writes(tx);
      expect(await read(first)).toBeNull();
      expect(await readWithReservation(first)).toBeNull();
      expect(await readPending(open)).toBeNull();
      expect(await page()).toStrictEqual([]);
      expect(await writes(tx)).toBe(before);
    });
  });

  it('hides a mismatched compensation record even when the other grant is intact', async () => {
    await check('SETTLED', async (tx) => {
      const { orderId, first, read, page } = await seedReversalLookup(tx);
      await tx.$executeRaw`INSERT INTO pg_temp.reward_purchase_reservation_compensation_detail
        (organization_id, trigger_event, source_reference, rule_id, reserved_points, compensation_points)
        SELECT organization_id, trigger_event, source_reference, rule_id, points + 1, -points
        FROM pg_temp.reward_purchase_reservation_detail
        WHERE organization_id = ${buyer} AND source_reference = ${orderId} AND points = 5`;
      const before = await writes(tx);
      expect(await read(first)).toBeNull();
      expect(await page()).toStrictEqual([]);
      expect(await writes(tx)).toBe(before);
    });
  });

  it('cannot attribute order grants to one of two eligible settlements', async () => {
    await check('SETTLED', async (tx) => {
      const { orderId, first, read, page } = await seedReversalLookup(tx);
      await seedPurchase(tx, 'SETTLED', buyer, orderId, id('TXN'), id('STL'));
      const before = await writes(tx);
      expect(await read(first)).toBeNull();
      expect(await page()).toStrictEqual([]);
      expect(await writes(tx)).toBe(before);
    });
  });

  it('restricts replayable settlement status to the evaluated buyer and withholds ambiguous coverage', async () => {
    await check('SETTLED', async (tx) => {
      const read = (
        userId = 'member-a',
        organizationId = buyer,
        grantId = rewardIds[0]!,
      ): ReturnType<typeof readOwnedPurchaseReversal> =>
        asActor({ organizationId, userId }, () => readOwnedPurchaseReversal(tx, grantId, order));
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'OPEN')
      `;
      expect(await read()).toBeNull();
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_source_evaluation
          (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids, subject_user_id)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${order}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY['global'], 'member-a')
      `;
      const beforePending = await writes(tx);
      const pending = { status: 'PENDING', hasPendingCase: true };
      expect(await read()).toStrictEqual(pending);
      expect(await read()).toStrictEqual(pending);
      expect(await read('member-b')).toBeNull();
      expect(await read('member-a', foreign)).toBeNull();
      expect(await read('member-a', buyer, rewardIds[1])).toBeNull();
      expect(await writes(tx)).toBe(beforePending);

      await applied(tx, 1n, 0n);
      await tx.$executeRaw`
        UPDATE pg_temp."transaction" SET status = 'PARTIALLY_REVERSED'
        WHERE organization_id = ${buyer} AND id = ${transaction}
      `;
      const before = await writes(tx);
      const partial = { status: 'PARTIALLY_APPLIED', hasPendingCase: true };
      expect(await read()).toStrictEqual(partial);
      expect(await read()).toStrictEqual(partial);
      expect(await read('member-b')).toBeNull();
      expect(await read('member-a', foreign)).toBeNull();
      expect(await read('member-a', buyer, rewardIds[1])).toBeNull();
      expect(await writes(tx)).toBe(before);

      await applied(tx, gross - 1n, defaultCommission);
      expect(await read()).toBeNull();
      await tx.$executeRaw`
        UPDATE pg_temp."transaction" SET status = 'REVERSED'
        WHERE organization_id = ${buyer} AND id = ${transaction}
      `;
      const full = { status: 'APPLIED', hasPendingCase: true };
      expect(await read()).toStrictEqual(full);
      expect(await read()).toStrictEqual(full);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement
        SELECT * FROM pg_temp.settlement WHERE organization_id = ${buyer} AND id = ${settlement}
      `;
      expect(await read()).toBeNull();
    });
  });

  it('counts one frozen grant per purchase across verified applications without disclosing members or writing', async () => {
    await check('PARTIALLY_REVERSED', async (tx) => {
      const ruleId = id('RWR');
      const localRuleId = id('RWR');
      const other = await seedWorklistPurchase(tx, '2', 'PARTIALLY_REVERSED');
      const invalid = await seedWorklistPurchase(tx, '3', 'PARTIALLY_REVERSED');
      const outside = await seedWorklistPurchase(tx, '4', 'REVERSED', foreign);
      await applied(tx, 5n, 1n);
      await applied(tx, 7n, 0n);
      await applied(tx, 8n, 0n, other);
      await applied(tx, 8n, 0n, { ...invalid, journalOwner: foreign });
      await applied(tx, gross, 1n, outside);
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type)
        VALUES (${ruleId}, NULL, 'ORDER_COMPLETED', 'POINTS'),
               (${localRuleId}, ${buyer}, 'ORDER_COMPLETED', 'POINTS')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_source_evaluation
          (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids, subject_user_id)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${order}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY[${ruleId}, ${ruleId}, ${localRuleId}, 'local'], 'member-a'),
               (${buyer}, 'ORDER_COMPLETED', ${other.orderId}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY[${ruleId}, ${localRuleId}], 'member-b'),
               (${buyer}, 'ORDER_COMPLETED', ${invalid.orderId}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY[${ruleId}], 'member-a'),
               (${foreign}, 'ORDER_COMPLETED', ${outside.orderId}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY[${ruleId}], 'member-a')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${id('RWD')}, ${buyer}, ${ruleId}, 'ORDER_COMPLETED', ${order}, 5, false, 0, NULL, 'IRR', 'member-a'),
               (${id('RWD')}, ${buyer}, ${localRuleId}, 'ORDER_COMPLETED', ${order}, 6, false, 0, NULL, 'IRR', 'member-a'),
               (${id('RWD')}, ${buyer}, ${localRuleId}, 'ORDER_COMPLETED', ${other.orderId}, 6, false, 0, NULL, 'IRR', 'member-b'),
               (${id('RWD')}, ${foreign}, ${ruleId}, 'ORDER_COMPLETED', ${other.orderId}, 9, false, 0, NULL, 'IRR', 'member-b')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_purchase_reservation_detail
          (organization_id, trigger_event, source_reference, rule_id, points, period_key)
        VALUES (${foreign}, 'ORDER_COMPLETED', ${other.orderId}, ${ruleId}, 9, '2026-01')
      `;
      const report = () =>
        runWithContext(reviewer(buyer), () => readPurchaseReversalRuleReport(tx, buyer, ruleId));
      const expected = {
        ruleId,
        settlementCount: 2,
        purchaseCount: 2,
        postedGrantCount: 1,
        postedGrossPoints: 5n,
        missingReservationDetailCount: 1,
        outstandingFrozenGrantCount: 1,
        knownOutstandingFrozenPoints: 0n,
        missingOutstandingReservationDetailCount: 1,
      };
      const before = await writes(tx);
      await expect(report()).resolves.toStrictEqual(expected);
      await expect(report()).resolves.toStrictEqual(expected);
      // Equal point values from distinct purchases are two grants.
      await expect(
        runWithContext(reviewer(buyer), () =>
          readPurchaseReversalRuleReport(tx, buyer, localRuleId),
        ),
      ).resolves.toStrictEqual({
        ...expected,
        ruleId: localRuleId,
        postedGrantCount: 2,
        postedGrossPoints: 12n,
        missingReservationDetailCount: 2,
        ...noOutstanding,
      });
      expect(await writes(tx)).toBe(before);

      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_purchase_reservation_detail
          (organization_id, trigger_event, source_reference, rule_id, points, period_key)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${other.orderId}, ${ruleId}, 7, '2026-01')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${id('RWD')}, ${buyer}, ${ruleId}, 'ORDER_COMPLETED', ${other.orderId}, 7, false, 0, NULL, 'IRR', 'member-a')
      `;
      await expect(report()).resolves.toStrictEqual({
        ...expected,
        knownOutstandingFrozenPoints: 7n,
        missingOutstandingReservationDetailCount: 0,
      });

      // Another settlement for the same source must not multiply its posted points.
      const repeated = await seedWorklistPurchase(tx, '5', 'REVERSED', buyer, order);
      await applied(tx, gross, 1n, repeated);
      await expect(report()).resolves.toStrictEqual({
        ...expected,
        settlementCount: 3,
        knownOutstandingFrozenPoints: 7n,
        missingOutstandingReservationDetailCount: 0,
      });
    });
  });

  it('keeps opposite discrepancies separate from outstanding points on partial replay and late posting', async () => {
    await check('PARTIALLY_REVERSED', async (tx) => {
      await applied(tx, 5n, 1n);
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type)
        VALUES ('unknown', ${buyer}, 'ORDER_COMPLETED', 'POINTS'),
               ('waiting', NULL, 'ORDER_COMPLETED', 'POINTS')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_source_evaluation
          (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids, subject_user_id)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${order}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY['local', 'global', 'unknown', 'waiting', 'waiting'], 'member-a')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_purchase_reservation_detail
          (organization_id, trigger_event, source_reference, rule_id, points, period_key)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${order}, 'local', 3, '2026-01'),
               (${buyer}, 'ORDER_COMPLETED', ${order}, 'waiting', 4, '2026-01'),
               (${foreign}, 'ORDER_COMPLETED', ${order}, 'unknown', 9, '2026-01'),
               (${foreign}, 'ORDER_COMPLETED', ${order}, 'global', 3, '2026-01')
      `;
      const totals = {
        status: 'PARTIALLY_APPLIED',
        hasPendingCase: false,
        matchedGrossPoints: 8n,
        frozenMatchedGrossPoints: 8n,
        unattributedGrossPoints: 0n,
        affectedMemberCount: 1,
        outstandingFrozenGrantCount: 2,
        knownOutstandingFrozenPoints: 4n,
        missingOutstandingReservationDetailCount: 1,
        reservationPointMismatchCount: 2,
        reservationExcessPoints: 2n,
        reservationShortfallPoints: 2n,
        missingReservationDetailCount: 0,
      };
      const unknown = {
        ruleId: 'unknown',
        matchedGrossPoints: 0n,
        frozenMatchedGrossPoints: 0n,
        unattributedGrossPoints: 0n,
        ...noReservationIssues,
        outstandingFrozenGrantCount: 1,
        knownOutstandingFrozenPoints: 0n,
        missingOutstandingReservationDetailCount: 1,
      };
      const waiting = {
        ...unknown,
        ruleId: 'waiting',
        knownOutstandingFrozenPoints: 4n,
        missingOutstandingReservationDetailCount: 0,
      };
      const expected = {
        ...totals,
        rules: [
          {
            ...globalRule,
            frozenMatchedGrossPoints: 3n,
            unattributedGrossPoints: 0n,
            reservationPointMismatchCount: 1,
            reservationShortfallPoints: 2n,
          },
          {
            ...localRule,
            frozenMatchedGrossPoints: 5n,
            unattributedGrossPoints: 0n,
            reservationPointMismatchCount: 1,
            reservationExcessPoints: 2n,
          },
          unknown,
          waiting,
        ],
      };
      const filter = { reservationPointMismatchOnly: true, limit: 1 };
      const page = {
        items: [
          {
            orderId: order,
            settlementId: settlement,
            status: 'PARTIALLY_APPLIED',
            hasPendingCase: false,
            ...expectedAmounts(5n, 1n),
          },
        ],
      };
      // The local rule differs. Only the foreign tenant has global detail.
      const both = { ...filter, missingReservationDetailOnly: true };
      const beforeRepair = await writes(tx);
      await expect(applications(tx, buyer, { outsideFrozenSetOnly: true })).resolves.toStrictEqual({
        items: [],
      });
      await expect(applications(tx, buyer, both)).resolves.toStrictEqual(page);
      expect(await writes(tx)).toBe(beforeRepair);
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_purchase_reservation_detail
          (organization_id, trigger_event, source_reference, rule_id, points, period_key)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${order}, 'global', 5, '2026-01')
      `;
      const before = await writes(tx);
      await expect(applications(tx, buyer, both)).resolves.toStrictEqual({ items: [] });
      await expect(applications(tx, buyer, filter)).resolves.toStrictEqual(page);
      await expect(applications(tx, foreign, filter)).resolves.toStrictEqual({ items: [] });
      await expect(applications(tx, buyer, filter)).resolves.toStrictEqual(page);
      await expect(summary(tx)).resolves.toStrictEqual(totals);
      await expect(breakdown(tx)).resolves.toStrictEqual(expected);
      await expect(summary(tx, foreign)).resolves.toBeNull();
      await expect(breakdown(tx, foreign)).resolves.toBeNull();
      await expect(breakdown(tx)).resolves.toStrictEqual(expected);
      expect(await writes(tx)).toBe(before);

      const late = id('RWD');
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${late}, ${buyer}, 'waiting', 'ORDER_COMPLETED', ${order}, 4, false, 0, NULL, 'IRR', 'member-a'),
               (${late}, ${buyer}, 'waiting', 'ORDER_COMPLETED', ${order}, 4, false, 0, NULL, 'IRR', 'member-a')
      `;
      const after = await writes(tx);
      const posted = {
        ...totals,
        matchedGrossPoints: 12n,
        frozenMatchedGrossPoints: 12n,
        outstandingFrozenGrantCount: 1,
        knownOutstandingFrozenPoints: 0n,
      };
      const postedByRule = {
        ...posted,
        rules: [
          ...expected.rules.slice(0, -1),
          { ...waiting, ...noOutstanding, matchedGrossPoints: 4n, frozenMatchedGrossPoints: 4n },
        ],
      };
      await expect(summary(tx)).resolves.toStrictEqual(posted);
      await expect(breakdown(tx)).resolves.toStrictEqual(postedByRule);
      await expect(breakdown(tx)).resolves.toStrictEqual(postedByRule);
      expect(await writes(tx)).toBe(after);
    });
  });

  it.each([
    { label: 'matching', points: 5, issues: noReservationIssues },
    {
      label: 'mismatched',
      points: 6,
      issues: {
        ...noReservationIssues,
        reservationPointMismatchCount: 1,
        reservationShortfallPoints: 1n,
      },
    },
    {
      label: 'legacy',
      points: null,
      issues: { ...noReservationIssues, missingReservationDetailCount: 1 },
    },
  ])('replays $label reservations across partial, full and late posting', async (scenario) => {
    await check('PARTIALLY_REVERSED', async (tx) => {
      await applied(tx, gross - 1n, 1n);
      const otherGrant = id('RWD');
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_rule (id, organization_id, trigger_event, reward_type)
        VALUES ('waiting', NULL, 'ORDER_COMPLETED', 'POINTS'),
               ('usage', ${buyer}, 'USAGE_RECORDED', 'POINTS')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_source_evaluation
          (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids, subject_user_id)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${order}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY['local', 'waiting', 'waiting', 'foreign', 'cash', 'credit', 'usage'], 'member-a'),
               (${foreign}, 'ORDER_COMPLETED', ${order}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY['waiting'], 'foreign-member'),
               (${buyer}, 'ORDER_COMPLETED', ${id('ORD')}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY['waiting'], 'other-order'),
               (${buyer}, 'USAGE_RECORDED', ${order}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY['usage'], 'other-trigger')
      `;
      // Neither a different tenant, order or trigger nor an unfrozen rule supplies evidence.
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_purchase_reservation_detail
          (organization_id, trigger_event, source_reference, rule_id, points, period_key)
        VALUES (${foreign}, 'ORDER_COMPLETED', ${order}, 'local', 8, '2026-01'),
               (${buyer}, 'ORDER_COMPLETED', ${id('ORD')}, 'local', 8, '2026-01'),
               (${buyer}, 'USAGE_RECORDED', ${order}, 'local', 8, '2026-01')
      `;
      if (scenario.points !== null) {
        await tx.$executeRaw`
          INSERT INTO pg_temp.reward_purchase_reservation_detail
            (organization_id, trigger_event, source_reference, rule_id, points, period_key)
          VALUES (${buyer}, 'ORDER_COMPLETED', ${order}, 'local', ${scenario.points}, '2026-01'),
                 (${buyer}, 'ORDER_COMPLETED', ${order}, 'waiting', 4, '2026-01'),
                 (${buyer}, 'ORDER_COMPLETED', ${order}, 'global', 9, '2026-01')
        `;
      }
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES ('wrong-tenant', ${foreign}, 'waiting', 'ORDER_COMPLETED', ${order}, 7, false, 0, NULL, 'IRR', 'member-a'),
               ('wrong-order', ${buyer}, 'waiting', 'ORDER_COMPLETED', ${id('ORD')}, 7, false, 0, NULL, 'IRR', 'member-a'),
               (${otherGrant}, ${buyer}, 'waiting', 'ORDER_COMPLETED', ${order}, 7, false, 0, NULL, 'IRR', 'member-b')
      `;
      const evaluatedRules = [
        globalRule,
        {
          ...localRule,
          frozenMatchedGrossPoints: 5n,
          unattributedGrossPoints: 0n,
          ...scenario.issues,
        },
      ];
      const waitingDetails = {
        knownOutstandingFrozenPoints: scenario.points === null ? 0n : 4n,
        missingOutstandingReservationDetailCount: scenario.points === null ? 1 : 0,
      };
      const review = {
        status: 'APPLIED',
        hasPendingCase: false,
        matchedGrossPoints: 15n,
        frozenMatchedGrossPoints: 5n,
        unattributedGrossPoints: 10n,
        affectedMemberCount: 2,
        ...scenario.issues,
        outstandingFrozenGrantCount: 1,
        ...waitingDetails,
      };
      const byRule = {
        ...review,
        rules: [
          ...evaluatedRules,
          {
            ruleId: 'waiting',
            matchedGrossPoints: 7n,
            frozenMatchedGrossPoints: 0n,
            unattributedGrossPoints: 7n,
            ...noReservationIssues,
            outstandingFrozenGrantCount: 1,
            ...waitingDetails,
          },
        ],
      };
      const partial = { ...byRule, status: 'PARTIALLY_APPLIED' };
      const filter = { outstandingOnly: true, limit: 1 };
      const application = {
        orderId: order,
        settlementId: settlement,
        status: partial.status,
        hasPendingCase: false,
        ...expectedAmounts(gross - 1n, 1n),
      };
      const beforePartial = await writes(tx);
      const mismatch = { reservationPointMismatchOnly: true };
      const mismatched = scenario.label === 'mismatched';
      const missing = { missingReservationDetailOnly: true };
      await expect(
        applications(tx, buyer, { ...filter, ...missing, outsideFrozenSetOnly: true }),
      ).resolves.toStrictEqual({ items: scenario.points === null ? [application] : [] });
      await expect(applications(tx, buyer, missing)).resolves.toStrictEqual({
        items: scenario.points === null ? [application] : [],
      });
      await expect(applications(tx, buyer, mismatch)).resolves.toStrictEqual({
        items: mismatched ? [application] : [],
      });
      await expect(applications(tx, buyer, { ...filter, ...mismatch })).resolves.toStrictEqual({
        items: mismatched ? [application] : [],
      });
      await expect(applications(tx, buyer, filter)).resolves.toStrictEqual({
        items: [application],
      });
      await expect(applications(tx, buyer, filter)).resolves.toStrictEqual({
        items: [application],
      });
      await expect(applications(tx, foreign, filter)).resolves.toStrictEqual({ items: [] });
      await expect(summary(tx)).resolves.toStrictEqual({ ...review, status: partial.status });
      await expect(breakdown(tx, foreign)).resolves.toBeNull();
      await expect(breakdown(tx)).resolves.toStrictEqual(partial);
      await expect(breakdown(tx)).resolves.toStrictEqual(partial);
      expect(await writes(tx)).toBe(beforePartial);

      await applied(tx, 1n, 0n);
      await tx.$executeRaw`
        UPDATE pg_temp."transaction" SET status = 'REVERSED'
        WHERE organization_id = ${buyer} AND id = ${transaction}
      `;
      const before = await writes(tx);
      const full = {
        ...application,
        status: 'APPLIED',
        ...expectedAmounts(gross, 1n),
      };
      await expect(applications(tx, buyer, filter)).resolves.toStrictEqual({ items: [full] });
      const outstanding = {
        status: 'APPLIED',
        members,
        awaitingGrants: [{ userId: 'member-a', ruleId: 'waiting' }],
      };
      await expect(impact(tx)).resolves.toStrictEqual(outstanding);
      await expect(impact(tx)).resolves.toStrictEqual(outstanding);
      await expect(summary(tx)).resolves.toStrictEqual(review);
      await expect(summary(tx, foreign)).resolves.toBeNull();
      await expect(summary(tx)).resolves.toStrictEqual(review);
      await expect(breakdown(tx)).resolves.toStrictEqual(byRule);
      await expect(breakdown(tx, foreign)).resolves.toBeNull();
      await expect(breakdown(tx)).resolves.toStrictEqual(byRule);
      await expect(readPurchaseReversal(tx, buyer, order, settlement)).resolves.toStrictEqual({
        status: 'APPLIED',
        rewardIds: [...rewardIds, otherGrant].sort(),
      });
      expect(await writes(tx)).toBe(before);

      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${id('RWD')}, ${buyer}, 'waiting', 'ORDER_COMPLETED', ${order}, 4, false, 0, NULL, 'IRR', 'member-a')
      `;
      const after = await writes(tx);
      await expect(applications(tx, buyer, filter)).resolves.toStrictEqual({ items: [] });
      await expect(applications(tx, buyer, missing)).resolves.toStrictEqual({
        items: scenario.points === null ? [full] : [],
      });
      await expect(applications(tx, buyer, mismatch)).resolves.toStrictEqual({
        items: mismatched ? [full] : [],
      });
      await expect(applications(tx, buyer, { ...filter, ...mismatch })).resolves.toStrictEqual({
        items: [],
      });
      await expect(applications(tx, buyer, { outstandingOnly: false })).resolves.toStrictEqual({
        items: [full],
      });
      const posted = {
        status: 'APPLIED',
        members: [{ userId: 'member-a', points: 12n }, members[1]],
        awaitingGrants: [],
      };
      await expect(impact(tx)).resolves.toStrictEqual(posted);
      await expect(impact(tx)).resolves.toStrictEqual(posted);
      const afterPosting = {
        ...review,
        matchedGrossPoints: 19n,
        frozenMatchedGrossPoints: 9n,
        missingReservationDetailCount: scenario.points === null ? 2 : 0,
        ...noOutstanding,
      };
      await expect(summary(tx)).resolves.toStrictEqual(afterPosting);
      const postedByRule = {
        ...afterPosting,
        rules: [
          ...evaluatedRules,
          {
            ruleId: 'waiting',
            matchedGrossPoints: 11n,
            frozenMatchedGrossPoints: 4n,
            unattributedGrossPoints: 7n,
            ...noReservationIssues,
            missingReservationDetailCount: scenario.points === null ? 1 : 0,
            ...noOutstanding,
          },
        ],
      };
      await expect(breakdown(tx)).resolves.toStrictEqual(postedByRule);
      await expect(breakdown(tx)).resolves.toStrictEqual(postedByRule);
      expect(await writes(tx)).toBe(after);
    });
  });

  it('does not disclose a NO_RULE subject even with stray rule IDs', async () => {
    await check('SETTLED', async (tx) => {
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'OPEN')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_source_evaluation
          (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids, subject_user_id)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${order}, 'EVENT', ${id('EVT')}, 'NO_RULE',
                ARRAY['local'], 'no-rule-member')
      `;
      const before = await writes(tx);
      await expect(impact(tx)).resolves.toStrictEqual({
        status: 'PENDING',
        members: [members[0]],
        awaitingGrants: [],
      });
      expect(await writes(tx)).toBe(before);
    });
  });

  it('excludes a foreign settlement even with matching order, amounts and reversal', async () => {
    await check('SETTLED', async (tx) => {
      const foreignSettlement = id('STL');
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement (id, organization_id, transaction_id, payer_organization_id,
          payee_organization_id, gross_amount_minor, commission_amount_minor, net_amount_minor, currency)
        VALUES (${foreignSettlement}, ${foreign}, ${transaction}, ${buyer}, ${supplier},
                ${gross}, 1, ${gross - 1n}, 'IRR')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${foreignSettlement}, 'OPEN')
      `;
      const before = await writes(tx);
      await expect(breakdown(tx, buyer, foreignSettlement)).resolves.toBeNull();
      await expect(breakdown(tx)).resolves.toBeNull();
      await runWithContext(reviewer(buyer), async () => {
        await expect(readPurchaseReversalImpact(tx, buyer, order)).resolves.toBeNull();
      });
      expect(await writes(tx)).toBe(before);

      // The foreign row must not make the buyer's own settlement ambiguous.
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'OPEN')
      `;
      await runWithContext(reviewer(buyer), async () => {
        await expect(readPurchaseReversalImpact(tx, buyer, order)).resolves.toMatchObject({
          status: 'PENDING',
        });
      });
    });
  });

  it.each([
    ['PARTIALLY_REVERSED', 'PARTIALLY_APPLIED'],
    ['REVERSED', 'APPLIED'],
  ] as const)(
    'replays the exact grant snapshot for %s without writes',
    async (status, expected) => {
      await check(status, async (tx) => {
        await applied(tx, 1n, 0n);
        if (status === 'REVERSED') await applied(tx, gross - 1n, defaultCommission);
        await tx.$executeRaw`
          INSERT INTO pg_temp.reward_source_evaluation
            (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids, subject_user_id)
          VALUES (${buyer}, 'ORDER_COMPLETED', ${order}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                  ARRAY['global'], 'member-a')
        `;
        const snapshot = {
          status: expected,
          hasPendingCase: false,
          grants: [
            { id: rewardIds[0], userId: 'member-a', ruleId: 'global', points: 3 },
            { id: rewardIds[1], userId: 'member-a', ruleId: 'local', points: 5 },
          ],
          evaluation: { userId: 'member-a', rules: [{ ruleId: 'global', reservedPoints: null }] },
        };
        const grants = () => tx.$queryRaw`
          SELECT * FROM pg_temp.reward WHERE organization_id = ${buyer} ORDER BY id
        `;
        const original = await grants();
        const before = await writes(tx);
        for (const grantId of rewardIds) {
          await expect(byGrant(tx, grantId)).resolves.toStrictEqual(snapshot);
          await expect(byGrant(tx, grantId)).resolves.toStrictEqual(snapshot);
        }
        expect(await grants()).toStrictEqual(original);
        expect(await writes(tx)).toBe(before);
      });
    },
  );

  it('excludes unrelated and foreign grants even with a matching purchase reference', async () => {
    await check('REVERSED', async (tx) => {
      await applied(tx, gross, defaultCommission);
      const remote = await seedWorklistPurchase(tx, '5', 'REVERSED', foreign, order);
      await applied(tx, gross, defaultCommission, remote);
      const other = id('RWD');
      const monetised = id('RWD');
      const outside = id('RWD');
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${other}, ${buyer}, 'local', 'ORDER_COMPLETED', ${id('ORD')}, 5, false, 0, NULL, 'IRR', 'member-a'),
               (${monetised}, ${buyer}, 'local', 'ORDER_COMPLETED', ${order}, 5, true, 0, NULL, 'IRR', 'member-a'),
               (${outside}, ${foreign}, 'global', 'ORDER_COMPLETED', ${order}, 3, false, 0, NULL, 'IRR', 'member-b')
      `;
      const before = await writes(tx);
      await expect(byGrant(tx, rewardIds[0]!)).resolves.toMatchObject({ status: 'APPLIED' });
      await expect(byGrant(tx, outside, foreign)).resolves.toMatchObject({ status: 'APPLIED' });
      await expect(byGrant(tx, rewardIds[0]!, foreign)).resolves.toBeNull();
      for (const key of [other, monetised, outside, id('RWD')]) {
        await expect(byGrant(tx, key)).resolves.toBeNull();
      }
      expect(await writes(tx)).toBe(before);
    });
  });

  it('rejects an ambiguous grant ID before filtering by order or trigger', async () => {
    await check('PARTIALLY_REVERSED', async (tx) => {
      await applied(tx, 1n, 0n);
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, trigger_event, source_reference)
        VALUES (${rewardIds[0]}, ${buyer}, 'USAGE_RECORDED', ${id('ORD')})
      `;
      const before = await writes(tx);
      await expect(byGrant(tx, rewardIds[0]!)).resolves.toBeNull();
      await expect(byGrant(tx, rewardIds[1]!)).resolves.toMatchObject({
        status: 'PARTIALLY_APPLIED',
      });
      expect(await writes(tx)).toBe(before);
    });
  });

  it('rejects ambiguous order lookup even if only one settlement has a case', async () => {
    await check('PARTIALLY_REVERSED', async (tx) => {
      await applied(tx, 1n, 0n);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement (id, organization_id, transaction_id, payer_organization_id,
          payee_organization_id, gross_amount_minor, commission_amount_minor, net_amount_minor, currency)
        VALUES (${id('STL')}, ${buyer}, ${transaction}, ${buyer}, ${supplier},
                ${gross}, 1, ${gross - 1n}, 'IRR')
      `;
      const before = await writes(tx);
      await expect(impact(tx)).resolves.toMatchObject({ status: 'PARTIALLY_APPLIED' });
      await expect(byGrant(tx, rewardIds[0]!)).resolves.toBeNull();
      await runWithContext(reviewer(buyer), async () => {
        await expect(readPurchaseReversalImpact(tx, buyer, order)).resolves.toBeNull();
        await expect(readPurchaseReversalSummary(tx, buyer, order)).resolves.toBeNull();
        await expect(readPurchaseReversalRuleBreakdown(tx, buyer, order)).resolves.toBeNull();
      });
      expect(await writes(tx)).toBe(before);
    });
  });

  it.each([
    ['PARTIALLY_REVERSED', 'PARTIALLY_APPLIED'],
    ['REVERSED', 'APPLIED'],
  ] as const)(
    'replays %s by order exactly like the pinned settlement',
    async (status, expected) => {
      await check(status, async (tx) => {
        await seedMemberAndReplay(tx);
        await applied(tx, gross - 1n, 1n);
        if (status === 'REVERSED') await applied(tx, 1n, 0n);
        const before = await writes(tx);
        await runWithContext(reviewer(buyer), async () => {
          for (const review of [
            readPurchaseReversalImpact,
            readPurchaseReversalSummary,
            readPurchaseReversalRuleBreakdown,
          ]) {
            const explicit = await review(tx, buyer, order, settlement);
            expect(explicit?.status).toBe(expected);
            await expect(review(tx, buyer, order)).resolves.toStrictEqual(explicit);
            await expect(review(tx, buyer, order)).resolves.toStrictEqual(explicit);
            await expect(review(tx, buyer, order, id('STL'))).resolves.toBeNull();
          }
        });
        await runWithContext(reviewer(foreign), async () => {
          await expect(readPurchaseReversalImpact(tx, foreign, order)).resolves.toBeNull();
        });
        expect(await writes(tx)).toBe(before);
      });
    },
  );

  it('reveals no members for rejection and counts each pending grant once for the buyer', async () => {
    await check('SETTLED', async (tx) => {
      await seedMemberAndReplay(tx);
      await expect(impact(tx)).resolves.toBeNull();
      await expect(summary(tx)).resolves.toBeNull();
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'REJECTED')
      `;
      const rejected = await writes(tx);
      const review = {
        status: 'REJECTED',
        hasPendingCase: false,
        matchedGrossPoints: 0n,
        frozenMatchedGrossPoints: 0n,
        unattributedGrossPoints: 0n,
        affectedMemberCount: 0,
        ...noReservationIssues,
        ...noOutstanding,
      };
      await expect(summary(tx)).resolves.toStrictEqual(review);
      await expect(breakdown(tx)).resolves.toStrictEqual({ ...review, rules: [] });
      await expect(impact(tx)).resolves.toStrictEqual({
        status: 'REJECTED',
        members: [],
        awaitingGrants: [],
      });
      expect(await writes(tx)).toBe(rejected);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'OPEN'),
               (${buyer}, ${transaction}, ${settlement}, 'PROPOSED')
      `;
      const pending = await writes(tx);
      await expect(summary(tx)).resolves.toStrictEqual({
        status: 'PENDING',
        hasPendingCase: true,
        matchedGrossPoints: 15n,
        frozenMatchedGrossPoints: 0n,
        unattributedGrossPoints: 15n,
        affectedMemberCount: 2,
        ...noReservationIssues,
        ...noOutstanding,
      });
      await expect(impact(tx)).resolves.toStrictEqual({
        status: 'PENDING',
        members,
        awaitingGrants: [],
      });
      await expect(impact(tx, foreign)).resolves.toBeNull();
      expect(await writes(tx)).toBe(pending);
    });
  });

  it('reports the original grants after partial application and rejects a reused journal', async () => {
    await check('PARTIALLY_REVERSED', async (tx) => {
      await applied(tx, 1n, 0n);
      const before = await writes(tx);
      const review = {
        status: 'PARTIALLY_APPLIED',
        hasPendingCase: false,
        matchedGrossPoints: 8n,
        frozenMatchedGrossPoints: 0n,
        unattributedGrossPoints: 8n,
        affectedMemberCount: 1,
        ...noReservationIssues,
        ...noOutstanding,
      };
      await expect(summary(tx)).resolves.toStrictEqual(review);
      await expect(breakdown(tx)).resolves.toStrictEqual({ ...review, rules: legacyRules });
      await expect(impact(tx)).resolves.toStrictEqual({
        status: 'PARTIALLY_APPLIED',
        members: [members[0]],
        awaitingGrants: [],
      });
      expect(await writes(tx)).toBe(before);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal SELECT * FROM pg_temp.settlement_reversal
        WHERE organization_id = ${buyer} AND status = 'APPLIED'
      `;
      await expect(impact(tx)).resolves.toBeNull();
      await expect(breakdown(tx)).resolves.toBeNull();
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'OPEN')
      `;
      await expect(worklist(tx)).resolves.toStrictEqual({ items: [] });
    });
  });

  it('requires full coverage for a reversed order and replays exact member totals without writes', async () => {
    await check('REVERSED', async (tx) => {
      await seedMemberAndReplay(tx);
      await applied(tx, gross - 1n, 1n);
      await expect(impact(tx)).resolves.toBeNull();
      await expect(summary(tx)).resolves.toBeNull();
      await expect(applications(tx)).resolves.toStrictEqual({ items: [] });
      await applied(tx, 1n, 0n);
      const before = await writes(tx);
      const review = {
        status: 'APPLIED',
        hasPendingCase: false,
        matchedGrossPoints: 15n,
        frozenMatchedGrossPoints: 0n,
        unattributedGrossPoints: 15n,
        affectedMemberCount: 2,
        ...noReservationIssues,
        ...noOutstanding,
      };
      await expect(summary(tx)).resolves.toStrictEqual(review);
      await expect(summary(tx)).resolves.toStrictEqual(review);
      await expect(impact(tx)).resolves.toStrictEqual({
        status: 'APPLIED',
        members,
        awaitingGrants: [],
      });
      await expect(impact(tx)).resolves.toStrictEqual({
        status: 'APPLIED',
        members,
        awaitingGrants: [],
      });
      expect(await writes(tx)).toBe(before);
    });
  });

  it.each(['OPEN', 'PROPOSED'])(
    'distinguishes no case, rejected and %s without exposing unrelated grants',
    async (pending) => {
      await check('SETTLED', async (tx) => {
        const read = () => readPurchaseReversal(tx, buyer, order, settlement);
        await expect(read()).resolves.toBeNull();
        await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'REJECTED')
      `;
        await expect(read()).resolves.toStrictEqual({ status: 'REJECTED', rewardIds: [] });
        await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, ${pending}::"SettlementReversalStatus")
      `;
        await expect(read()).resolves.toStrictEqual({ status: 'PENDING', rewardIds });
        await expect(readPurchaseReversal(tx, buyer, id('ORD'), settlement)).resolves.toBeNull();
        await expect(readPurchaseReversal(tx, buyer, order, id('STL'))).resolves.toBeNull();
        await asActor({ organizationId: foreign }, async () => {
          await expect(readPurchaseReversal(tx, foreign, order, settlement)).resolves.toBeNull();
        });
        await tx.$executeRaw`INSERT INTO pg_temp.settlement_creation_quarantine (transaction_id) VALUES (${transaction})`;
        await expect(read()).resolves.toBeNull();
      });
    },
  );

  it('pages distinct pending settlements across resolution without leaking a foreign order match', async () => {
    await check('SETTLED', async (tx) => {
      const first = `STL_${'1'.repeat(26)}`;
      const other = `STL_${'2'.repeat(26)}`;
      const last = `STL_${'3'.repeat(26)}`;
      const firstTx = id('TXN');
      const otherTx = id('TXN');
      const lastTx = id('TXN');
      const firstOrder = id('ORD');
      const lastOrder = id('ORD');
      await seedPurchase(tx, 'SETTLED', buyer, lastOrder, lastTx, last);
      await seedPurchase(tx, 'SETTLED', foreign, firstOrder, otherTx, other);
      await seedPurchase(tx, 'SETTLED', buyer, firstOrder, firstTx, first);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${lastTx}, ${last}, 'PROPOSED'),
               (${foreign}, ${otherTx}, ${other}, 'OPEN'),
               (${buyer}, ${firstTx}, ${first}, 'OPEN'),
               (${buyer}, ${firstTx}, ${first}, 'OPEN')
      `;
      const head = {
        orderId: firstOrder,
        settlementId: first,
        status: 'PENDING',
        openCaseCount: 2,
        proposedCaseCount: 0,
      };
      const tail = {
        orderId: lastOrder,
        settlementId: last,
        status: 'PENDING',
        openCaseCount: 0,
        proposedCaseCount: 1,
      };
      const page = { items: [head], nextCursor: first };
      const before = await writes(tx);
      await expect(worklist(tx, buyer, { limit: 1 })).resolves.toStrictEqual(page);
      await expect(worklist(tx, buyer, { limit: 1 })).resolves.toStrictEqual(page);
      await expect(worklist(tx)).resolves.toStrictEqual({ items: [head, tail] });
      await expect(worklist(tx, foreign)).resolves.toStrictEqual({
        items: [{ ...head, settlementId: other, openCaseCount: 1 }],
      });
      await expect(worklist(tx, buyer, { proposedOnly: true, limit: 1 })).resolves.toStrictEqual({
        items: [tail],
      });
      expect(await writes(tx)).toBe(before);

      await tx.$executeRaw`
        UPDATE pg_temp.settlement_reversal SET status = 'REJECTED'
        WHERE organization_id = ${buyer} AND transaction_id = ${firstTx} AND settlement_id = ${first}
      `;
      const after = await writes(tx);
      await expect(worklist(tx, buyer, { limit: 1, cursor: first })).resolves.toStrictEqual({
        items: [tail],
      });
      await expect(worklist(tx)).resolves.toStrictEqual({ items: [tail] });
      await expect(worklist(tx, buyer, { cursor: last })).resolves.toStrictEqual({ items: [] });
      expect(await writes(tx)).toBe(after);
    });
  });

  it('pages verified proposals with posted buyer grants until the last proposal closes', async () => {
    await check('SETTLED', async (tx) => {
      const reserved = await seedWorklistPurchase(tx, '1', 'SETTLED');
      const proposed = await seedWorklistPurchase(tx, '2', 'SETTLED');
      const foreignOnly = await seedWorklistPurchase(tx, '3', 'PARTIALLY_REVERSED');
      const partial = await seedWorklistPurchase(tx, '4', 'PARTIALLY_REVERSED');
      const invalid = await seedWorklistPurchase(tx, '5', 'PARTIALLY_REVERSED');
      const other = await seedWorklistPurchase(tx, '6', 'SETTLED', foreign, proposed.orderId);
      await applied(tx, 1n, 0n, foreignOnly);
      await applied(tx, 5n, 1n, partial);
      await applied(tx, 1n, 0n, { ...invalid, journalOwner: foreign });
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'REJECTED'),
               (${buyer}, ${reserved.transactionId}, ${reserved.settlementId}, 'PROPOSED'),
               (${buyer}, ${proposed.transactionId}, ${proposed.settlementId}, 'OPEN'),
               (${buyer}, ${foreignOnly.transactionId}, ${foreignOnly.settlementId}, 'PROPOSED'),
               (${buyer}, ${partial.transactionId}, ${partial.settlementId}, 'OPEN'),
               (${buyer}, ${partial.transactionId}, ${partial.settlementId}, 'OPEN'),
               (${buyer}, ${partial.transactionId}, ${partial.settlementId}, 'PROPOSED'),
               (${buyer}, ${invalid.transactionId}, ${invalid.settlementId}, 'PROPOSED'),
               (${foreign}, ${other.transactionId}, ${other.settlementId}, 'PROPOSED'),
               (${foreign}, ${proposed.transactionId}, ${proposed.settlementId}, 'PROPOSED')
      `;
      const proposals = [id('SRV'), id('SRV')];
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (id, organization_id, transaction_id, settlement_id,
          status, gross_minor, commission_minor, net_minor)
        VALUES (${proposals[0]}, ${buyer}, ${proposed.transactionId}, ${proposed.settlementId}, 'PROPOSED', 1, 0, 1),
               (${proposals[1]}, ${buyer}, ${proposed.transactionId}, ${proposed.settlementId}, 'PROPOSED', 2, 0, 2)
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_source_evaluation
          (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids, subject_user_id)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${reserved.orderId}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                ARRAY['local'], 'member-a')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_purchase_reservation_detail
          (organization_id, trigger_event, source_reference, rule_id, points, period_key)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${reserved.orderId}, 'local', 5, '2026-01')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${id('RWD')}, ${buyer}, 'global', 'ORDER_COMPLETED', ${proposed.orderId}, 3, false, 0, NULL, 'IRR', 'member-a'),
               (${id('RWD')}, ${foreign}, 'global', 'ORDER_COMPLETED', ${foreignOnly.orderId}, 3, false, 0, NULL, 'IRR', 'member-a'),
               (${id('RWD')}, ${buyer}, 'foreign', 'ORDER_COMPLETED', ${foreignOnly.orderId}, 3, false, 0, NULL, 'IRR', 'member-a'),
               (${id('RWD')}, ${buyer}, 'local', 'ORDER_COMPLETED', ${partial.orderId}, 5, false, 0, NULL, 'IRR', 'member-a'),
               (${id('RWD')}, ${buyer}, 'global', 'ORDER_COMPLETED', ${partial.orderId}, 3, false, 0, NULL, 'IRR', 'member-b'),
               (${id('RWD')}, ${buyer}, 'local', 'ORDER_COMPLETED', ${invalid.orderId}, 5, false, 0, NULL, 'IRR', 'member-a')
      `;

      const first = {
        orderId: proposed.orderId,
        settlementId: proposed.settlementId,
        status: 'PENDING',
        openCaseCount: 1,
        proposedCaseCount: 2,
      };
      const last = {
        orderId: partial.orderId,
        settlementId: partial.settlementId,
        status: 'PARTIALLY_APPLIED',
        openCaseCount: 2,
        proposedCaseCount: 1,
      };
      const posted = { postedGrantsOnly: true };
      const filter = { ...posted, proposedOnly: true };
      const before = await writes(tx);
      const all = await worklist(tx);
      expect(all?.items.map((item) => item.orderId)).toStrictEqual([
        reserved.orderId,
        proposed.orderId,
        foreignOnly.orderId,
        partial.orderId,
      ]);
      await expect(worklist(tx, buyer, { postedGrantsOnly: false })).resolves.toStrictEqual(all);
      await expect(worklist(tx, buyer, posted)).resolves.toStrictEqual({ items: [first, last] });
      await expect(worklist(tx, buyer, { proposedOnly: true })).resolves.toStrictEqual(all);
      await expect(worklist(tx, buyer, filter)).resolves.toStrictEqual({ items: [first, last] });
      await expect(worklist(tx, foreign, filter)).resolves.toStrictEqual({ items: [] });
      await expect(worklist(tx, foreign, { proposedOnly: true })).resolves.toStrictEqual({
        items: [
          { ...first, settlementId: other.settlementId, openCaseCount: 0, proposedCaseCount: 1 },
        ],
      });
      const page = await worklist(tx, buyer, { ...filter, limit: 1 });
      expect(page).toStrictEqual({ items: [first], nextCursor: proposed.settlementId });
      const next = { ...filter, limit: 1, cursor: page?.nextCursor };
      await expect(worklist(tx, buyer, next)).resolves.toStrictEqual({ items: [last] });
      await expect(worklist(tx, buyer, next)).resolves.toStrictEqual({ items: [last] });
      expect(await writes(tx)).toBe(before);

      for (const [index, reversalId] of proposals.entries()) {
        await tx.$executeRaw`
          UPDATE pg_temp.settlement_reversal SET status = 'REJECTED'
          WHERE organization_id = ${buyer} AND transaction_id = ${proposed.transactionId}
            AND settlement_id = ${proposed.settlementId} AND id = ${reversalId} AND status = 'PROPOSED'
        `;
        const after = await writes(tx);
        const remaining = { ...first, proposedCaseCount: proposals.length - index - 1 };
        await expect(
          worklist(tx, buyer, { ...posted, proposedOnly: false }),
        ).resolves.toStrictEqual({
          items: [remaining, last],
        });
        await expect(worklist(tx, buyer, filter)).resolves.toStrictEqual({
          items: remaining.proposedCaseCount ? [remaining, last] : [last],
        });
        await expect(worklist(tx, buyer, next)).resolves.toStrictEqual({ items: [last] });
        expect(await writes(tx)).toBe(after);
      }
    });
  });

  it('pages equal-point beneficiary and rule substitutions independently of reservation gaps', async () => {
    await check('SETTLED', async (tx) => {
      async function reviewedPurchase(
        digit: string,
        userId: string,
        ruleId: string,
        organizationId = buyer,
        orderId = id('ORD'),
      ): Promise<NonNullable<Awaited<ReturnType<typeof applications>>>['items'][number]> {
        const transactionId = id('TXN');
        const settlementId = `STL_${digit.repeat(26)}`;
        const subject = organizationId === buyer ? 'member-a' : 'member-c';
        await seedPurchase(tx, 'REVERSED', organizationId, orderId, transactionId, settlementId);
        await applied(tx, gross, 1n, { organizationId, transactionId, settlementId });
        await tx.$executeRaw`
          INSERT INTO pg_temp.reward_source_evaluation
            (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids, subject_user_id)
          VALUES (${organizationId}, 'ORDER_COMPLETED', ${orderId}, 'EVENT', ${id('EVT')}, 'EVALUATED',
                  ARRAY['global'], ${subject})
        `;
        await tx.$executeRaw`
          INSERT INTO pg_temp.reward_purchase_reservation_detail
            (organization_id, trigger_event, source_reference, rule_id, points, period_key)
          VALUES (${organizationId}, 'ORDER_COMPLETED', ${orderId}, 'global', 3, '2026-01')
        `;
        await tx.$executeRaw`
          INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
            points, monetised, credit_amount_minor, journal_id, currency, user_id)
          VALUES (${id('RWD')}, ${organizationId}, ${ruleId}, 'ORDER_COMPLETED', ${orderId}, 3, false, 0, NULL, 'IRR', ${userId})
        `;
        return {
          orderId,
          settlementId,
          status: 'APPLIED',
          hasPendingCase: false,
          ...expectedAmounts(gross, 1n),
        };
      }

      const valid = await reviewedPurchase('1', 'member-a', 'global');
      const other = await reviewedPurchase('2', 'member-b', 'global', foreign, valid.orderId);
      const wrongMember = await reviewedPurchase('3', 'member-b', 'global');
      const wrongRule = await reviewedPurchase('4', 'member-a', 'local');
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${id('RWD')}, ${buyer}, 'foreign', 'ORDER_COMPLETED', ${valid.orderId}, 3, false, 0, NULL, 'IRR', 'member-b'),
               (${id('RWD')}, ${buyer}, 'local', 'ORDER_COMPLETED', ${valid.orderId}, 3, true, 1, NULL, 'IRR', 'member-b')
      `;
      const filter = { outsideFrozenSetOnly: true };
      const before = await writes(tx);
      await expect(applications(tx, buyer, { outsideFrozenSetOnly: false })).resolves.toStrictEqual(
        {
          items: [valid, wrongMember, wrongRule],
        },
      );
      await expect(applications(tx, foreign, filter)).resolves.toStrictEqual({ items: [other] });
      await expect(applications(tx, buyer, { ...filter, limit: 1 })).resolves.toStrictEqual({
        items: [wrongMember],
        nextCursor: wrongMember.settlementId,
      });
      await expect(
        applications(tx, buyer, { ...filter, limit: 1, cursor: wrongMember.settlementId }),
      ).resolves.toStrictEqual({ items: [wrongRule] });
      const mismatched = { ...filter, reservationPointMismatchOnly: true };
      await expect(applications(tx, buyer, mismatched)).resolves.toStrictEqual({ items: [] });
      expect(await writes(tx)).toBe(before);

      // Posting the expected pair closes its gap but leaves the extra grant visible.
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${id('RWD')}, ${buyer}, 'global', 'ORDER_COMPLETED', ${wrongRule.orderId}, 4, false, 0, NULL, 'IRR', 'member-a')
      `;
      const after = await writes(tx);
      await expect(
        applications(tx, buyer, { ...filter, outstandingOnly: true }),
      ).resolves.toStrictEqual({
        items: [wrongMember],
      });
      await expect(applications(tx, buyer, mismatched)).resolves.toStrictEqual({
        items: [wrongRule],
      });
      await expect(
        applications(tx, buyer, { ...filter, missingReservationDetailOnly: true }),
      ).resolves.toStrictEqual({
        items: [],
      });
      expect(await writes(tx)).toBe(after);
    });
  });

  it('pages verified applications with pending siblings until the last sibling closes', async () => {
    await check('SETTLED', async (tx) => {
      const closed = await seedWorklistPurchase(tx, '1', 'REVERSED');
      const mixed = await seedWorklistPurchase(tx, '2', 'PARTIALLY_REVERSED');
      const invalid = await seedWorklistPurchase(tx, '3', 'PARTIALLY_REVERSED');
      const full = await seedWorklistPurchase(tx, '4', 'REVERSED');
      await applied(tx, gross, 1n, closed);
      await applied(tx, 7n, 1n, mixed);
      await applied(tx, 3n, 0n, mixed);
      await applied(tx, 1n, 0n, invalid);
      await applied(tx, 2n, 0n, { ...invalid, journalOwner: foreign });
      await applied(tx, gross, 1n, full);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal
          (organization_id, transaction_id, settlement_id, status, gross_minor, commission_minor, net_minor)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'OPEN', 5, 0, 5),
               (${buyer}, ${closed.transactionId}, ${closed.settlementId}, 'REJECTED', 8, 0, 8),
               (${foreign}, ${closed.transactionId}, ${closed.settlementId}, 'OPEN', 9, 0, 9),
               (${buyer}, ${mixed.transactionId}, ${mixed.settlementId}, 'OPEN', 11, 0, 11),
               (${buyer}, ${mixed.transactionId}, ${mixed.settlementId}, 'PROPOSED', 12, 0, 12),
               (${buyer}, ${invalid.transactionId}, ${invalid.settlementId}, 'OPEN', 13, 0, 13),
               (${buyer}, ${full.transactionId}, ${full.settlementId}, 'OPEN', 14, 0, 14)
      `;

      const first = {
        orderId: mixed.orderId,
        settlementId: mixed.settlementId,
        status: 'PARTIALLY_APPLIED',
        hasPendingCase: true,
        ...expectedAmounts(10n, 1n),
      };
      const last = {
        orderId: full.orderId,
        settlementId: full.settlementId,
        status: 'APPLIED',
        hasPendingCase: true,
        ...expectedAmounts(gross, 1n),
      };
      const filter = { pendingCaseOnly: true, limit: 1 };
      const before = await writes(tx);
      const page = await applications(tx, buyer, filter);
      expect(page).toStrictEqual({ items: [first], nextCursor: mixed.settlementId });
      const continuation = { ...filter, cursor: page?.nextCursor };
      await expect(applications(tx, buyer, continuation)).resolves.toStrictEqual({ items: [last] });
      await expect(applications(tx, buyer, { pendingCaseOnly: true })).resolves.toStrictEqual({
        items: [first, last],
      });
      await expect(applications(tx, foreign, filter)).resolves.toStrictEqual({ items: [] });
      await expect(applications(tx, buyer, { pendingCaseOnly: false })).resolves.toStrictEqual(
        await applications(tx),
      );
      expect(await writes(tx)).toBe(before);

      await tx.$executeRaw`
        UPDATE pg_temp.settlement_reversal SET status = 'REJECTED'
        WHERE organization_id = ${buyer} AND transaction_id = ${mixed.transactionId}
          AND settlement_id = ${mixed.settlementId} AND status = 'OPEN'
      `;
      await expect(applications(tx, buyer, filter)).resolves.toStrictEqual(page);
      await tx.$executeRaw`
        UPDATE pg_temp.settlement_reversal SET status = 'REJECTED'
        WHERE organization_id = ${buyer} AND transaction_id = ${mixed.transactionId}
          AND settlement_id = ${mixed.settlementId} AND status = 'PROPOSED'
      `;
      const after = await writes(tx);
      await expect(applications(tx, buyer, filter)).resolves.toStrictEqual({ items: [last] });
      await expect(applications(tx, buyer, continuation)).resolves.toStrictEqual({ items: [last] });
      await expect(applications(tx, buyer, { cursor: closed.settlementId })).resolves.toStrictEqual(
        {
          items: [{ ...first, hasPendingCase: false }, last],
        },
      );
      expect(await writes(tx)).toBe(after);
    });
  });

  it('pages only verified applications once per settlement across partial, full and mixed cases', async () => {
    await check('SETTLED', async (tx) => {
      const mixed = await seedWorklistPurchase(tx, '5', 'PARTIALLY_REVERSED');
      const full = await seedWorklistPurchase(tx, '4', 'REVERSED');
      const invalid = await seedWorklistPurchase(tx, '3', 'REVERSED');
      const partial = await seedWorklistPurchase(tx, '1', 'PARTIALLY_REVERSED');
      const other = await seedWorklistPurchase(tx, '2', 'REVERSED', foreign, partial.orderId);
      await applied(tx, 1n, 0n, partial);
      await applied(tx, gross, 1n, other);
      await applied(tx, gross, 1n, invalid);
      await tx.$executeRaw`INSERT INTO pg_temp.settlement_creation_quarantine (transaction_id) VALUES (${invalid.transactionId})`;
      await applied(tx, gross - 1n, 1n, full);
      await applied(tx, 1n, 0n, full);
      await applied(tx, 1n, 0n, mixed);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'REJECTED'),
               (${buyer}, ${mixed.transactionId}, ${mixed.settlementId}, 'OPEN'),
               (${buyer}, ${mixed.transactionId}, ${mixed.settlementId}, 'PROPOSED'),
               (${buyer}, ${mixed.transactionId}, ${mixed.settlementId}, 'REJECTED')
      `;

      const first = {
        orderId: partial.orderId,
        settlementId: partial.settlementId,
        status: 'PARTIALLY_APPLIED',
        hasPendingCase: false,
        ...expectedAmounts(1n, 0n),
      };
      const second = {
        orderId: full.orderId,
        settlementId: full.settlementId,
        status: 'APPLIED',
        hasPendingCase: false,
        ...expectedAmounts(gross, 1n),
      };
      const last = {
        orderId: mixed.orderId,
        settlementId: mixed.settlementId,
        status: 'PARTIALLY_APPLIED',
        hasPendingCase: true,
        ...expectedAmounts(1n, 0n),
      };
      const page = { items: [first, second], nextCursor: full.settlementId };
      const before = await writes(tx);
      await expect(applications(tx, buyer, { limit: 2 })).resolves.toStrictEqual(page);
      await expect(applications(tx, buyer, { limit: 2 })).resolves.toStrictEqual(page);
      await expect(
        applications(tx, buyer, { limit: 2, cursor: page.nextCursor }),
      ).resolves.toStrictEqual({ items: [last] });
      await expect(applications(tx, buyer, { cursor: mixed.settlementId })).resolves.toStrictEqual({
        items: [],
      });
      await expect(applications(tx)).resolves.toStrictEqual({ items: [first, second, last] });
      await expect(applications(tx, foreign)).resolves.toStrictEqual({
        items: [{ ...second, orderId: partial.orderId, settlementId: other.settlementId }],
      });
      expect(await writes(tx)).toBe(before);

      // The first verified purchase has no eligible evaluation. The quarantined
      // purchase does, and the next verified purchase has two distinct gaps.
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_source_evaluation
          (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids, subject_user_id)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${partial.orderId}, 'EVENT', ${id('EVT')}, 'NO_RULE', ARRAY['local'], 'member-a'),
               (${foreign}, 'ORDER_COMPLETED', ${partial.orderId}, 'EVENT', ${id('EVT')}, 'EVALUATED', ARRAY['global'], 'member-a'),
               (${buyer}, 'ORDER_COMPLETED', ${invalid.orderId}, 'EVENT', ${id('EVT')}, 'EVALUATED', ARRAY['local'], 'member-a'),
               (${buyer}, 'ORDER_COMPLETED', ${full.orderId}, 'EVENT', ${id('EVT')}, 'EVALUATED', ARRAY['global', 'local'], 'member-a'),
               (${buyer}, 'ORDER_COMPLETED', ${mixed.orderId}, 'EVENT', ${id('EVT')}, 'EVALUATED', ARRAY['global'], 'member-a')
      `;
      const filter = { outstandingOnly: true, limit: 1 };
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${id('RWD')}, ${buyer}, 'global', 'ORDER_COMPLETED', ${partial.orderId}, 3, false, 0, NULL, 'IRR', 'member-b')
      `;
      const beforeFilter = await writes(tx);
      await expect(applications(tx, buyer, { outsideFrozenSetOnly: true })).resolves.toStrictEqual({
        items: [],
      });
      await expect(applications(tx, buyer, filter)).resolves.toStrictEqual({
        items: [second],
        nextCursor: full.settlementId,
      });
      await expect(
        applications(tx, buyer, { ...filter, pendingCaseOnly: true }),
      ).resolves.toStrictEqual({ items: [last] });
      await expect(
        applications(tx, buyer, { ...filter, cursor: full.settlementId }),
      ).resolves.toStrictEqual({
        items: [last],
      });
      await expect(applications(tx, foreign, filter)).resolves.toStrictEqual({
        items: [{ ...second, orderId: partial.orderId, settlementId: other.settlementId }],
      });
      expect(await writes(tx)).toBe(beforeFilter);

      // Replaying the same grant cannot cover a second rule. An ineligible
      // grant for the partial reversal must not remove it from the next page.
      const replayId = id('RWD');
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${replayId}, ${buyer}, 'global', 'ORDER_COMPLETED', ${full.orderId}, 3, false, 0, NULL, 'IRR', 'member-a'),
               (${id('RWD')}, ${buyer}, 'global', 'ORDER_COMPLETED', ${mixed.orderId}, 3, true, 1, NULL, 'IRR', 'member-a')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward SELECT * FROM pg_temp.reward
        WHERE organization_id = ${buyer} AND id = ${replayId}
      `;
      const afterReplay = await writes(tx);
      const missing = { missingReservationDetailOnly: true, limit: 1 };
      await expect(applications(tx, buyer, missing)).resolves.toStrictEqual({ items: [second] });
      await expect(applications(tx, buyer, { outstandingOnly: true })).resolves.toStrictEqual({
        items: [second, last],
      });
      expect(await writes(tx)).toBe(afterReplay);

      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${id('RWD')}, ${buyer}, 'global', 'ORDER_COMPLETED', ${mixed.orderId}, 3, false, 0, NULL, 'IRR', 'member-a')
      `;
      const afterGrant = await writes(tx);
      const missingPage = { items: [second], nextCursor: full.settlementId };
      const nextMissing = { ...missing, cursor: full.settlementId };
      await expect(applications(tx, buyer, missing)).resolves.toStrictEqual(missingPage);
      await expect(applications(tx, buyer, nextMissing)).resolves.toStrictEqual({ items: [last] });
      await expect(applications(tx, buyer, missing)).resolves.toStrictEqual(missingPage);
      await expect(applications(tx, buyer, { ...missing, ...filter })).resolves.toStrictEqual({
        items: [second],
      });
      await expect(applications(tx, foreign, missing)).resolves.toStrictEqual({ items: [] });
      await expect(applications(tx, buyer, filter)).resolves.toStrictEqual({ items: [second] });
      const mismatches = { reservationPointMismatchOnly: true, limit: 1 };
      await expect(applications(tx, buyer, mismatches)).resolves.toStrictEqual({ items: [] });
      expect(await writes(tx)).toBe(afterGrant);

      // The first buyer purchase shares its order ID with a foreign mismatch.
      // Replayed grants and multiple applied cases still occupy just one slot.
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward (id, organization_id, rule_id, trigger_event, source_reference,
          points, monetised, credit_amount_minor, journal_id, currency, user_id)
        VALUES (${id('RWD')}, ${foreign}, 'global', 'ORDER_COMPLETED', ${partial.orderId}, 3, false, 0, NULL, 'IRR', 'member-a')
      `;
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_purchase_reservation_detail
          (organization_id, trigger_event, source_reference, rule_id, points, period_key)
        VALUES (${foreign}, 'ORDER_COMPLETED', ${partial.orderId}, 'global', 4, '2026-01'),
               (${buyer}, 'ORDER_COMPLETED', ${full.orderId}, 'global', 2, '2026-01')
      `;
      // Supplying detail removes the full reversal even when the points differ.
      // Its cursor can still advance to the partial reversal.
      const afterDetail = await writes(tx);
      await expect(applications(tx, buyer, missing)).resolves.toStrictEqual({ items: [last] });
      await expect(applications(tx, buyer, nextMissing)).resolves.toStrictEqual({ items: [last] });
      await expect(applications(tx, buyer, mismatches)).resolves.toStrictEqual({ items: [second] });
      await expect(applications(tx, buyer, { ...missing, ...mismatches })).resolves.toStrictEqual({
        items: [],
      });
      expect(await writes(tx)).toBe(afterDetail);
      await tx.$executeRaw`
        INSERT INTO pg_temp.reward_purchase_reservation_detail
          (organization_id, trigger_event, source_reference, rule_id, points, period_key)
        VALUES (${buyer}, 'ORDER_COMPLETED', ${mixed.orderId}, 'global', 4, '2026-01')
      `;
      const beforePages = await writes(tx);
      await expect(applications(tx, buyer, missing)).resolves.toStrictEqual({ items: [] });
      await expect(
        applications(tx, buyer, { missingReservationDetailOnly: false }),
      ).resolves.toStrictEqual({
        items: [first, second, last],
      });
      await expect(applications(tx, buyer, mismatches)).resolves.toStrictEqual({
        items: [second],
        nextCursor: full.settlementId,
      });
      await expect(
        applications(tx, buyer, { ...mismatches, cursor: full.settlementId }),
      ).resolves.toStrictEqual({ items: [last] });
      await expect(
        applications(tx, buyer, { reservationPointMismatchOnly: false }),
      ).resolves.toStrictEqual({
        items: [first, second, last],
      });
      await expect(applications(tx, foreign, mismatches)).resolves.toStrictEqual({
        items: [{ ...second, orderId: partial.orderId, settlementId: other.settlementId }],
      });
      expect(await writes(tx)).toBe(beforePages);
    });
  });

  it('resolves only the exact tenant and both purchase links, refusing ambiguous or malformed cases', async () => {
    await check('SETTLED', async (tx) => {
      const other = await seedWorklistPurchase(tx, '4', 'SETTLED');
      const external = await seedWorklistPurchase(tx, '5', 'SETTLED', foreign);
      const local = id('SRV');
      const remote = id('SRV');
      const crossed = id('SRV');
      const malformed = id('SRV');
      const premature = id('SRV');
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (id, organization_id, transaction_id, settlement_id,
          status, gross_minor, commission_minor, net_minor, source_reference)
        VALUES (${local}, ${buyer}, ${other.transactionId}, ${other.settlementId}, 'OPEN', NULL, NULL, NULL, ${order}),
               (${remote}, ${foreign}, ${external.transactionId}, ${external.settlementId}, 'OPEN', NULL, NULL, NULL, ${order}),
               (${crossed}, ${buyer}, ${transaction}, ${other.settlementId}, 'OPEN', NULL, NULL, NULL, ${order}),
               (${premature}, ${buyer}, ${transaction}, ${settlement}, 'OPEN', 3, 0, 3, ${order}),
               (${malformed}, ${buyer}, ${transaction}, ${settlement}, 'PROPOSED', 3, 0, 2, ${order})
      `;
      const before = await writes(tx);
      await expect(resolveCase(tx, local)).resolves.toStrictEqual({
        reversalId: local,
        orderId: other.orderId,
        settlementId: other.settlementId,
        status: 'OPEN',
      });
      await expect(resolveCase(tx, remote, foreign)).resolves.toStrictEqual({
        reversalId: remote,
        orderId: external.orderId,
        settlementId: external.settlementId,
        status: 'OPEN',
      });
      for (const key of [remote, crossed, premature, malformed, id('SRV')]) {
        await expect(resolveCase(tx, key)).resolves.toBeNull();
      }
      expect(await writes(tx)).toBe(before);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (id, organization_id, transaction_id, settlement_id, status)
        VALUES (${local}, ${buyer}, ${transaction}, ${settlement}, 'REJECTED')
      `;
      await expect(resolveCase(tx, local)).resolves.toBeNull();
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_creation_quarantine (transaction_id) VALUES (${external.transactionId})
      `;
      await expect(resolveCase(tx, remote, foreign)).resolves.toBeNull();
    });
  });

  it('withholds both references if the purchase status contradicts the applied amount', async () => {
    await check('REVERSED', async (tx) => {
      const pending = id('SRV');
      const posted = id('SRV');
      await applied(tx, gross - 1n, 1n, { reversalId: posted });
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (id, organization_id, transaction_id, settlement_id, status)
        VALUES (${pending}, ${buyer}, ${transaction}, ${settlement}, 'OPEN')
      `;
      const before = await writes(tx);
      await expect(resolveCase(tx, pending)).resolves.toBeNull();
      await expect(resolveCase(tx, posted)).resolves.toBeNull();
      expect(await writes(tx)).toBe(before);
    });
  });

  it.each([
    ['SETTLED', 0n],
    ['PARTIALLY_REVERSED', gross - 1n],
    ['REVERSED', gross],
  ] as const)(
    'pages only pending siblings through resolution and replay for %s',
    async (status, amount) => {
      await check(status, async (tx) => {
        const open = `SRV_${'1'.repeat(26)}`;
        const proposed = `SRV_${'3'.repeat(26)}`;
        const posted = `SRV_${'2'.repeat(26)}`;
        if (amount) await applied(tx, amount, 1n, { reversalId: posted });
        await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (id, organization_id, transaction_id, settlement_id,
          status, gross_minor, commission_minor, net_minor)
        VALUES (${proposed}, ${buyer}, ${transaction}, ${settlement}, 'PROPOSED', 1, 0, 1),
               (${id('SRV')}, ${buyer}, ${transaction}, ${settlement}, 'REJECTED', NULL, NULL, NULL),
               (${open}, ${buyer}, ${transaction}, ${settlement}, 'OPEN', NULL, NULL, NULL),
               (${id('SRV')}, ${foreign}, ${transaction}, ${settlement}, 'OPEN', NULL, NULL, NULL)
      `;
        const read = (cursor?: string, tenant = buyer) =>
          runWithContext(reviewer(tenant), () =>
            readPendingPurchaseReversalCases(tx, tenant, order, settlement, { limit: 1, cursor }),
          );
        const first = { items: [{ reversalId: open, status: 'OPEN' }], nextCursor: open };
        const last = { items: [{ reversalId: proposed, status: 'PROPOSED' }] };
        const totals = (hasPendingCase: boolean) => ({
          items: amount
            ? [
                {
                  orderId: order,
                  settlementId: settlement,
                  hasPendingCase,
                  status: amount === gross ? 'APPLIED' : 'PARTIALLY_APPLIED',
                  ...expectedAmounts(amount, 1n),
                },
              ]
            : [],
        });
        const before = await writes(tx);
        const grants = () => tx.$queryRaw`
          SELECT id, points, monetised, credit_amount_minor FROM pg_temp.reward
          WHERE organization_id = ${buyer} AND source_reference = ${order} ORDER BY id
        `;
        const original = await grants();
        const key = { orderId: order, settlementId: settlement };
        for (const [reversalId, caseStatus] of [
          [open, 'OPEN'],
          [proposed, 'PROPOSED'],
          [posted, amount ? 'APPLIED' : null],
        ] as const) {
          const reference = caseStatus ? { ...key, reversalId, status: caseStatus } : null;
          await expect(resolveCase(tx, reversalId)).resolves.toStrictEqual(reference);
          await expect(resolveCase(tx, reversalId)).resolves.toStrictEqual(reference);
          await expect(resolveCase(tx, reversalId, foreign)).resolves.toBeNull();
        }
        expect(await grants()).toStrictEqual(original);
        await expect(applications(tx)).resolves.toStrictEqual(totals(true));
        await expect(read()).resolves.toStrictEqual(first);
        await expect(read(open)).resolves.toStrictEqual(last);
        await expect(read()).resolves.toStrictEqual(first);
        await expect(read(open)).resolves.toStrictEqual(last);
        await expect(read(proposed)).resolves.toStrictEqual({ items: [] });
        await expect(read(undefined, foreign)).resolves.toBeNull();
        await runWithContext(reviewer(buyer), async () => {
          await expect(
            readPendingPurchaseReversalCases(tx, buyer, order, id('STL')),
          ).resolves.toBeNull();
          await expect(
            readPendingPurchaseReversalCases(tx, buyer, id('ORD'), settlement),
          ).resolves.toBeNull();
        });
        await expect(applications(tx)).resolves.toStrictEqual(totals(true));
        expect(await writes(tx)).toBe(before);

        for (const resolved of [open, proposed]) {
          await tx.$executeRaw`
          UPDATE pg_temp.settlement_reversal SET status = 'REJECTED'
          WHERE organization_id = ${buyer} AND transaction_id = ${transaction}
            AND settlement_id = ${settlement} AND id = ${resolved}
        `;
          const after = await writes(tx);
          const remaining = resolved === open ? last : { items: [] };
          await expect(resolveCase(tx, resolved)).resolves.toBeNull();
          await expect(read(open)).resolves.toStrictEqual(remaining);
          await expect(read()).resolves.toStrictEqual(remaining);
          await expect(applications(tx)).resolves.toStrictEqual(totals(resolved === open));
          expect(await writes(tx)).toBe(after);
        }
      });
    },
  );

  it('rejects invalid pending IDs even before the cursor', async () => {
    await check('SETTLED', async (tx) => {
      const cursor = `SRV_${'1'.repeat(26)}`;
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (id, organization_id, transaction_id, settlement_id, status)
        VALUES ('SRV_0', ${buyer}, ${transaction}, ${settlement}, 'OPEN'),
               (${id('SRV')}, ${buyer}, ${transaction}, ${settlement}, 'PROPOSED')
      `;
      await runWithContext(reviewer(buyer), async () => {
        await expect(
          readPendingPurchaseReversalCases(tx, buyer, order, settlement, { cursor }),
        ).resolves.toBeNull();
      });
    });
  });

  it('reconciles partial cases in ID order across replayed pages without identities or writes', async () => {
    const purchaseGross = gross + 30n;
    await check(
      'PARTIALLY_REVERSED',
      async (tx) => {
        const [a, b] = [id('SRV'), id('SRV')].sort();
        await applied(tx, 9n, 0n, { reversalId: b! });
        await applied(tx, gross, 1n, { reversalId: a! });
        await applied(tx, 7n, 0n, { organizationId: foreign });
        await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (id, organization_id, transaction_id, settlement_id,
          status, gross_minor, commission_minor, net_minor)
        VALUES (${id('SRV')}, ${buyer}, ${transaction}, ${settlement}, 'PROPOSED', 21, 0, 21)
      `;
        const before = await writes(tx);
        const read = (cursor?: string, tenant = buyer) =>
          runWithContext(reviewer(tenant), () =>
            readAppliedPurchaseReversalCases(tx, tenant, order, settlement, { limit: 1, cursor }),
          );
        const first = await read();
        expect(first).toStrictEqual({
          items: [{ reversalId: a, grossMinor: gross, commissionMinor: 1n, netMinor: gross - 1n }],
          nextCursor: a,
        });
        const last = await read(first?.nextCursor);
        expect(last).toStrictEqual({
          items: [{ reversalId: b, grossMinor: 9n, commissionMinor: 0n, netMinor: 9n }],
        });
        await expect(read()).resolves.toStrictEqual(first);
        await expect(read(first?.nextCursor)).resolves.toStrictEqual(last);
        await expect(read(b)).resolves.toStrictEqual({ items: [] });
        const cases = [...first!.items, ...last!.items];
        for (const { reversalId } of cases) {
          await expect(resolveCase(tx, reversalId)).resolves.toStrictEqual({
            reversalId,
            orderId: order,
            settlementId: settlement,
            status: 'APPLIED',
          });
        }
        const appliedGross = cases.reduce((sum, item) => sum + item.grossMinor, 0n);
        expect(cases.reduce((sum, item) => sum + item.netMinor + item.commissionMinor, 0n)).toBe(
          appliedGross,
        );
        await expect(applications(tx)).resolves.toMatchObject({
          items: [
            {
              appliedGrossMinor: appliedGross,
              appliedNetMinor: cases.reduce((sum, item) => sum + item.netMinor, 0n),
              appliedCommissionMinor: cases.reduce((sum, item) => sum + item.commissionMinor, 0n),
              remainingGrossMinor: purchaseGross - appliedGross,
              remainingNetMinor: 21n,
              remainingCommissionMinor: 0n,
            },
          ],
        });
        await expect(read(undefined, foreign)).resolves.toBeNull();
        await runWithContext(reviewer(buyer), async () => {
          await expect(
            readAppliedPurchaseReversalCases(tx, buyer, order, id('STL')),
          ).resolves.toBeNull();
          await expect(
            readAppliedPurchaseReversalCases(tx, buyer, id('ORD'), settlement),
          ).resolves.toBeNull();
        });
        expect(await writes(tx)).toBe(before);
      },
      purchaseGross,
    );
  });

  it('rejects a journal reused by a different case even across the cursor', async () => {
    await check('PARTIALLY_REVERSED', async (tx) => {
      const [a, b] = [id('SRV'), id('SRV')].sort();
      await applied(tx, 2n, 0n, { reversalId: a! });
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (id, organization_id, transaction_id, settlement_id,
          status, gross_minor, commission_minor, net_minor, journal_id)
        SELECT ${b}, organization_id, transaction_id, settlement_id, status,
               gross_minor, commission_minor, net_minor, journal_id
        FROM pg_temp.settlement_reversal WHERE organization_id = ${buyer} AND id = ${a}
      `;
      const before = await writes(tx);
      await runWithContext(reviewer(buyer), async () => {
        await expect(readPurchaseReversalCase(tx, buyer, a!)).resolves.toBeNull();
        for (const cursor of [undefined, a]) {
          await expect(
            readAppliedPurchaseReversalCases(tx, buyer, order, settlement, { limit: 1, cursor }),
          ).resolves.toBeNull();
          await expect(
            readPendingPurchaseReversalCases(tx, buyer, order, settlement, { limit: 1, cursor }),
          ).resolves.toBeNull();
        }
      });
      expect(await writes(tx)).toBe(before);
    });
  });

  it.each([
    { component: 'net', fee: 0n },
    { component: 'commission', fee: 2n },
  ])('withholds matching gross when applied $component exceeds the settlement', async ({ fee }) => {
    await check('REVERSED', async (tx) => {
      await applied(tx, gross, fee);
      const before = await writes(tx);
      await expect(applications(tx)).resolves.toStrictEqual({ items: [] });
      expect(await writes(tx)).toBe(before);
    });
  });

  it('reconciles applied and remaining IRR on partial and full replay without writes', async () => {
    await check(
      'PARTIALLY_REVERSED',
      async (tx) => {
        await applied(tx, 20n, 2n);
        await applied(tx, 35n, 3n);
        await applied(tx, 7n, 0n, { organizationId: foreign });
        await tx.$executeRaw`
          INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id,
            status, gross_minor, commission_minor, net_minor)
          VALUES (${buyer}, ${transaction}, ${settlement}, 'PROPOSED', 45, 4, 41)
        `;

        async function verify(completed: boolean): Promise<void> {
          const before = await writes(tx);
          const page = {
            items: [
              {
                orderId: order,
                settlementId: settlement,
                status: completed ? 'APPLIED' : 'PARTIALLY_APPLIED',
                hasPendingCase: !completed,
                appliedGrossMinor: completed ? 100n : 55n,
                appliedNetMinor: completed ? 91n : 50n,
                appliedCommissionMinor: completed ? 9n : 5n,
                remainingGrossMinor: completed ? 0n : 45n,
                remainingNetMinor: completed ? 0n : 41n,
                remainingCommissionMinor: completed ? 0n : 4n,
              },
            ],
          };
          const result = await applications(tx);
          expect(result).toStrictEqual(page);
          const item = result!.items[0]!;
          expect(item.appliedGrossMinor).toBe(item.appliedNetMinor + item.appliedCommissionMinor);
          expect(item.remainingGrossMinor).toBe(
            item.remainingNetMinor + item.remainingCommissionMinor,
          );
          await expect(applications(tx)).resolves.toStrictEqual(result);
          await expect(applications(tx, foreign)).resolves.toStrictEqual({ items: [] });
          await runWithContext(reviewer(foreign), async () => {
            await expect(readAppliedPurchaseReversals(tx, buyer)).resolves.toBeNull();
          });
          await expect(summary(tx)).resolves.toMatchObject({ matchedGrossPoints: 8n });
          expect(await writes(tx)).toBe(before);
        }

        await verify(false);
        const journal = id('JRN');
        await tx.$executeRaw`
          INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type)
          VALUES (${journal}, ${buyer}, ${transaction}, 'SETTLEMENT_REVERSAL')
        `;
        await tx.$executeRaw`
          UPDATE pg_temp.settlement_reversal SET status = 'APPLIED', journal_id = ${journal}
          WHERE organization_id = ${buyer} AND transaction_id = ${transaction}
            AND settlement_id = ${settlement} AND status = 'PROPOSED'
        `;
        await expect(applications(tx)).resolves.toStrictEqual({ items: [] });
        await tx.$executeRaw`
          UPDATE pg_temp."transaction" SET status = 'REVERSED'
          WHERE organization_id = ${buyer} AND id = ${transaction}
        `;
        await verify(true);
      },
      100n,
      9n,
    );
  });

  it('lists a fully applied settlement only with a pending sibling and valid journals', async () => {
    await check('REVERSED', async (tx) => {
      await applied(tx, gross, 1n);
      await expect(worklist(tx)).resolves.toStrictEqual({ items: [] });
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'OPEN')
      `;
      const before = await writes(tx);
      await expect(worklist(tx)).resolves.toStrictEqual({
        items: [
          {
            orderId: order,
            settlementId: settlement,
            status: 'APPLIED',
            openCaseCount: 1,
            proposedCaseCount: 0,
          },
        ],
      });
      await expect(worklist(tx, buyer, { proposedOnly: true })).resolves.toStrictEqual({
        items: [],
      });
      await expect(applications(tx)).resolves.toStrictEqual({
        items: [
          {
            orderId: order,
            settlementId: settlement,
            status: 'APPLIED',
            hasPendingCase: true,
            ...expectedAmounts(gross, 1n),
          },
        ],
      });
      expect(await writes(tx)).toBe(before);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal SELECT * FROM pg_temp.settlement_reversal
        WHERE organization_id = ${buyer} AND status = 'APPLIED'
      `;
      await expect(worklist(tx)).resolves.toStrictEqual({ items: [] });
      await expect(applications(tx)).resolves.toStrictEqual({ items: [] });
    });
  });

  it('keeps partial totals on replay while a proposal is pending and after rejection', async () => {
    await check('PARTIALLY_REVERSED', async (tx) => {
      await applied(tx, gross - 1n, 1n);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id,
          status, gross_minor, commission_minor, net_minor)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'PROPOSED', 1, 0, 1)
      `;
      async function verify(hasPendingCase: boolean): Promise<void> {
        const before = await writes(tx);
        const review = {
          status: 'PARTIALLY_APPLIED',
          hasPendingCase,
          matchedGrossPoints: 8n,
          frozenMatchedGrossPoints: 0n,
          unattributedGrossPoints: 8n,
          affectedMemberCount: 1,
          ...noReservationIssues,
          ...noOutstanding,
        };
        await expect(worklist(tx)).resolves.toStrictEqual({
          items: hasPendingCase
            ? [
                {
                  orderId: order,
                  settlementId: settlement,
                  status: 'PARTIALLY_APPLIED',
                  openCaseCount: 0,
                  proposedCaseCount: 1,
                },
              ]
            : [],
        });
        await expect(applications(tx)).resolves.toStrictEqual({
          items: [
            {
              orderId: order,
              settlementId: settlement,
              status: 'PARTIALLY_APPLIED',
              hasPendingCase,
              ...expectedAmounts(gross - 1n, 1n),
            },
          ],
        });
        await expect(summary(tx)).resolves.toStrictEqual(review);
        await expect(summary(tx, foreign)).resolves.toBeNull();
        await expect(summary(tx)).resolves.toStrictEqual(review);
        await expect(breakdown(tx)).resolves.toStrictEqual({ ...review, rules: legacyRules });
        await expect(readPurchaseReversal(tx, buyer, order, settlement)).resolves.toStrictEqual({
          status: 'APPLIED',
          rewardIds,
        });
        expect(await writes(tx)).toBe(before);
      }

      await verify(true);
      await tx.$executeRaw`
        UPDATE pg_temp.settlement_reversal SET status = 'REJECTED'
        WHERE organization_id = ${buyer} AND transaction_id = ${transaction}
          AND settlement_id = ${settlement} AND status = 'PROPOSED'
      `;
      await verify(false);
    });
  });

  it('returns each grant once across multiple applications and replay, without writes', async () => {
    await check('REVERSED', async (tx) => {
      const read = () => readPurchaseReversal(tx, buyer, order, settlement);
      await applied(tx, gross - 1n, 1n);
      await expect(read()).resolves.toBeNull();
      await applied(tx, 1n, 0n);
      const before = await writes(tx);
      await expect(read()).resolves.toStrictEqual({ status: 'APPLIED', rewardIds });
      await expect(read()).resolves.toStrictEqual({ status: 'APPLIED', rewardIds });
      expect(await writes(tx)).toBe(before);
      await applied(tx, 1n, 0n);
      await expect(read()).resolves.toBeNull();
    });
  });

  it('refuses an applied case backed by a foreign journal', async () => {
    await check('REVERSED', async (tx) => {
      const posted = id('SRV');
      await applied(tx, gross - 1n, 1n, { reversalId: posted });
      await applied(tx, 1n, 0n, { journalOwner: foreign });
      await expect(resolveCase(tx, posted)).resolves.toBeNull();
      await expect(
        runWithContext(reviewer(buyer), () =>
          readAppliedPurchaseReversalCases(tx, buyer, order, settlement, { limit: 1 }),
        ),
      ).resolves.toBeNull();
      await expect(applications(tx)).resolves.toStrictEqual({ items: [] });
      await expect(readPurchaseReversal(tx, buyer, order, settlement)).resolves.toBeNull();
      await expect(summary(tx)).resolves.toBeNull();
    });
  });
});
