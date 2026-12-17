import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { type Prisma, PrismaClient, type TransactionStatus } from '../src/generated/prisma';
import { readPurchaseReversal } from '../src/reward/purchase-reversal';
import { readPurchaseReversalImpact } from '../src/reward/purchase-reversal-impact';
import { asActor, id, ownerDatabaseUrl, tenants } from './helpers';

type Tx = Prisma.TransactionClient;
const { a: buyer, b: supplier, c: foreign } = tenants();
const order = id('ORD');
const transaction = id('TXN');
const settlement = id('STL');
const gross = 9007199254740993n;
const rewardIds = [id('RWD'), id('RWD')].sort();

describe('purchase reversal review boundary', () => {
  it('refuses another tenant or incomplete keys before reading', async () => {
    const db = { $queryRaw: jest.fn() };
    await asActor({ organizationId: foreign }, async () => {
      await expect(readPurchaseReversal(db, buyer, order, settlement)).resolves.toBeNull();
      await expect(readPurchaseReversal(db, foreign, '', settlement)).resolves.toBeNull();
      await expect(readPurchaseReversal(db, foreign, order, '')).resolves.toBeNull();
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
async function seed(tx: Tx, status: TransactionStatus): Promise<void> {
  await tx.$executeRaw`CREATE TEMP TABLE "transaction" ON COMMIT DROP AS TABLE public."transaction" WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement ON COMMIT DROP AS TABLE public.settlement WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement_reversal ON COMMIT DROP AS TABLE public.settlement_reversal WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE settlement_creation_quarantine ON COMMIT DROP AS TABLE public.settlement_creation_quarantine WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE journal ON COMMIT DROP AS TABLE public.journal WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward ON COMMIT DROP AS TABLE public.reward WITH NO DATA`;
  await tx.$executeRaw`CREATE TEMP TABLE reward_rule ON COMMIT DROP AS TABLE public.reward_rule WITH NO DATA`;
  await tx.$executeRaw`
    INSERT INTO pg_temp."transaction" (id, organization_id, counterparty_organization_id, source_type,
      source_reference, transaction_type, business_line, status, gross_amount_minor,
      commission_amount_minor, net_amount_minor, currency)
    VALUES (${transaction}, ${buyer}, ${supplier}, 'ORDER', ${order}, 'MARKETPLACE_ORDER', 'PARTS',
            ${status}::"TransactionStatus", ${gross}, 1, ${gross - 1n}, 'IRR')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement (id, organization_id, transaction_id, payer_organization_id,
      payee_organization_id, gross_amount_minor, commission_amount_minor, net_amount_minor, currency)
    VALUES (${settlement}, ${buyer}, ${transaction}, ${buyer}, ${supplier}, ${gross}, 1, ${gross - 1n}, 'IRR')
  `;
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

function impact(tx: Tx, organizationId = buyer): ReturnType<typeof readPurchaseReversalImpact> {
  const caller = createSystemContext({
    organizationId,
    callerService: 'economic-service',
    correlationId: 'test-reversal-impact',
  });
  return runWithContext(caller, () =>
    readPurchaseReversalImpact(tx, organizationId, order, settlement),
  );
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

async function applied(tx: Tx, amount: bigint, fee: bigint, owner = buyer): Promise<void> {
  const journal = id('JRN');
  await tx.$executeRaw`
    INSERT INTO pg_temp.journal (id, organization_id, transaction_id, journal_type)
    VALUES (${journal}, ${owner}, ${transaction}, 'SETTLEMENT_REVERSAL')
  `;
  await tx.$executeRaw`
    INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status,
      gross_minor, commission_minor, net_minor, journal_id)
    VALUES (${buyer}, ${transaction}, ${settlement}, 'APPLIED', ${amount}, ${fee}, ${amount - fee}, ${journal})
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

  function check(status: TransactionStatus, run: (tx: Tx) => Promise<void>): Promise<void> {
    return asActor({ organizationId: buyer }, () =>
      db.$transaction(async (tx) => {
        await seed(tx, status);
        await run(tx);
      }),
    );
  }

  it('reveals no members for rejection and counts each pending grant once for the buyer', async () => {
    await check('SETTLED', async (tx) => {
      await seedMemberAndReplay(tx);
      await expect(impact(tx)).resolves.toBeNull();
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'REJECTED')
      `;
      const rejected = await writes(tx);
      await expect(impact(tx)).resolves.toStrictEqual({ status: 'REJECTED', members: [] });
      expect(await writes(tx)).toBe(rejected);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id, status)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'OPEN'),
               (${buyer}, ${transaction}, ${settlement}, 'PROPOSED')
      `;
      const pending = await writes(tx);
      await expect(impact(tx)).resolves.toStrictEqual({ status: 'PENDING', members });
      await expect(impact(tx, foreign)).resolves.toBeNull();
      expect(await writes(tx)).toBe(pending);
    });
  });

  it('reports the original grants after partial application and rejects a reused journal', async () => {
    await check('PARTIALLY_REVERSED', async (tx) => {
      await applied(tx, 1n, 0n);
      const before = await writes(tx);
      await expect(impact(tx)).resolves.toStrictEqual({
        status: 'PARTIALLY_APPLIED',
        members: [members[0]],
      });
      expect(await writes(tx)).toBe(before);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal SELECT * FROM pg_temp.settlement_reversal
        WHERE organization_id = ${buyer} AND status = 'APPLIED'
      `;
      await expect(impact(tx)).resolves.toBeNull();
    });
  });

  it('requires full coverage for a reversed order and replays exact member totals without writes', async () => {
    await check('REVERSED', async (tx) => {
      await seedMemberAndReplay(tx);
      await applied(tx, gross - 1n, 1n);
      await expect(impact(tx)).resolves.toBeNull();
      await applied(tx, 1n, 0n);
      const before = await writes(tx);
      await expect(impact(tx)).resolves.toStrictEqual({ status: 'APPLIED', members });
      await expect(impact(tx)).resolves.toStrictEqual({ status: 'APPLIED', members });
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

  it('prioritizes a verified partial reversal over a pending proposal', async () => {
    await check('PARTIALLY_REVERSED', async (tx) => {
      await applied(tx, gross - 1n, 1n);
      await tx.$executeRaw`
        INSERT INTO pg_temp.settlement_reversal (organization_id, transaction_id, settlement_id,
          status, gross_minor, commission_minor, net_minor)
        VALUES (${buyer}, ${transaction}, ${settlement}, 'PROPOSED', 1, 0, 1)
      `;
      await expect(readPurchaseReversal(tx, buyer, order, settlement)).resolves.toStrictEqual({
        status: 'APPLIED',
        rewardIds,
      });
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
      await applied(tx, gross, 1n, foreign);
      await expect(readPurchaseReversal(tx, buyer, order, settlement)).resolves.toBeNull();
    });
  });
});
