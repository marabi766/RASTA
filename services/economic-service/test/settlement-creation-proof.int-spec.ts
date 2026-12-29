import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { Prisma, PrismaClient } from '../src/generated/prisma';
import type { PrismaService } from '../src/prisma/prisma.service';
import type { HoldPurpose } from '../src/wallet/wallet.repository';
import {
  plantPaymentIntent,
  asActor,
  cleanup,
  coverByHand,
  databaseUrl,
  fundWallet,
  newPrisma,
  ownerDatabaseUrl,
  ORDER_HOLD_DEADLINE,
  PLATFORM_ORGANIZATION_ID,
  tenants,
  wire,
  type Wiring,
} from './helpers';

/**
 * A settlement proves it happened when it is written (FU-097; #721 r2, F3;
 * migration 20261105120000_settlement_creation_proof).
 *
 * Every forgery here goes straight at the database as the service's own runtime
 * role, and differs by exactly one thing from {@link write}'s hand-written whole
 * settlement, which itself commits: so each refusal is that one difference's. The
 * owner connection only plants what no runtime write can any more.
 */
jest.setTimeout(120_000);

type Tx = Pick<Prisma.TransactionClient, '$executeRawUnsafe' | '$queryRawUnsafe'>;
type Row = Record<string, unknown>;

const GROSS = 10_000n;
const REVENUE = 1_000n;
const NET = GROSS - REVENUE;

const PARTIES = /exactly the parties of its transaction/;
const FIGURES = /exactly the figures of its transaction/;
const COMMISSION = /exactly what its settlement states/;
const TOGETHER = /written together, by one transaction/;
const UNSETTLED = /moves its transaction to SETTLED/;
const JOURNAL = /SETTLEMENT journal its own transaction posted/;
const LEGS = /legs of a settlement journal are exactly the settlement/;
const HOLD = /debits escrow exactly when its journal released the hold/;
const NEVER_DELETED = /never deleted: nothing else ever answers to its id/;
const IDENTITY = /Who pays whom, how much/;
const HOLD_WALLET = /on a wallet of its own organization/;
const HOLD_TRANSACTION = /names a transaction of its own organization/;
const HOLD_PURPOSE = /for anything else names no transaction/;
const HOLD_FIXED = /Whose a hold is and what it is for never changes/;
const HOLD_BOUND = 'trg_wallet_hold_reference_bound';
const HOLD_FUNDED = 'trg_wallet_hold_inserted_only_funded';
/** FU-182: refuses at commit a resolved hold, or one naming a journal, that nothing funded. */
const HOLD_FUNDED_AT_COMMIT = 'trg_wallet_hold_funded_at_commit';

interface Leg {
  accountId: string;
  organizationId: string;
  direction: 'DEBIT' | 'CREDIT';
  amount: bigint;
  currency?: string;
}

interface Accounts {
  payerWallet: string;
  payerEscrow: string;
  payeeWallet: string;
  revenue: string;
}

/** One difference from the whole, correct settlement {@link write} otherwise writes. */
interface Forgery {
  settlement?: Row;
  commission?: Row | null;
  /** Replaces the columns of the journal, or names an existing one and posts none. */
  journal?: Row;
  journalId?: string;
  legs?: (accounts: Accounts) => Leg[];
  /** `false`: the transaction is not moved to SETTLED. */
  move?: boolean;
  /** Writes a hold released by this journal. */
  hold?: (journalId: string, tx: Tx) => Promise<unknown>;
  /** The same, after the transaction has moved: the order `settle()` does not use. */
  lateHold?: (journalId: string, tx: Tx) => Promise<unknown>;
}

describe('the proof of a settlement at its creation (real database, runtime role)', () => {
  let prisma: PrismaService;
  let wiring: Wiring;
  let runtime: PrismaClient;
  let owner: PrismaClient;
  const org = tenants();
  const payer = `${org.a}-FU97`;
  const payee = `${org.b}-FU97`;
  const chargedPayee = `${org.b}-FU97-CHARGED`;
  const allTakenPayee = `${org.b}-FU97-ALL`;
  const stranger = `${org.c}-FU97`;
  let accounts: Accounts;

  it('keeps a legacy logistics obligation outside this provincial settlement flow', async () => {
    await expect(
      asActor({ organizationId: payer }, () =>
        wiring.transactions.create({
          transactionType: 'LOGISTICS',
          counterpartyOrganizationId: chargedPayee,
          grossAmountMinor: GROSS.toString(),
          currency: 'IRR',
          holdFunds: false,
        }),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  const rule = (organizationId: string, rateBasisPoints: number) =>
    asActor({ organizationId: payer, roles: ['SYSTEM_ADMIN'] }, () =>
      wiring.commissions.createRule({
        organizationId,
        businessLine: 'PARTS',
        transactionType: 'MARKETPLACE_ORDER',
        rateBasisPoints,
        status: 'ACTIVE',
        label: 'itest',
      }),
    );

  const accountOf = async (organizationId: string, purpose: string, currency = 'IRR') => {
    const [row] = await owner.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM ledger_account
        WHERE organization_id = $1 AND purpose = $2::"AccountPurpose" AND currency = $3`,
      organizationId,
      purpose,
      currency,
    );
    return row!.id;
  };

  const newAccount = async (
    organizationId: string,
    purpose: string,
    type: string,
    currency = 'IRR',
  ) => {
    const id = `ACC_${ulid()}`;
    await runtime.$executeRawUnsafe(
      `INSERT INTO ledger_account (id, organization_id, account_type, account_code, purpose, currency, created_by)
       VALUES ($1, $2, $3::"AccountType", $4, $5::"AccountPurpose", $6, 'itest')`,
      id,
      organizationId,
      type,
      `ITEST-${id}`,
      purpose,
      currency,
    );
    return id;
  };

  // Marketplace alone originates an ORDER. The unmodified runtime role below still
  // performs the settlement, so its transaction, parties and journals are real.
  const asOrderOwner = <T>(work: () => Promise<T>) =>
    runWithContext(
      createSystemContext({
        organizationId: payer,
        callerService: 'marketplace-service',
        correlationId: ulid(),
      }),
      work,
    );

  /** An authorised transaction, through the service: ready to settle, nothing else true yet. */
  async function pending(
    options: {
      to?: string;
      holdFunds?: boolean;
      line?: boolean;
      authorised?: boolean;
    } = {},
  ) {
    const { to = chargedPayee, holdFunds = false, line = true, authorised = true } = options;
    const orderId = 'ORD_' + ulid();
    const transaction = await asOrderOwner(() =>
      wiring.transactions.create({
        transactionType: 'MARKETPLACE_ORDER',
        sourceType: 'ORDER',
        sourceReference: orderId,
        idempotencyKey: 'order:' + orderId + ':create',
        ...(holdFunds ? { holdNotAfter: ORDER_HOLD_DEADLINE } : {}),
        ...(line ? { businessLine: 'PARTS' as const } : {}),
        counterpartyOrganizationId: to,
        grossAmountMinor: GROSS.toString(),
        currency: 'IRR',
        holdFunds,
      }),
    );
    if (authorised) {
      await asActor({ organizationId: payer }, () =>
        wiring.transactions.authoriseSettlement(transaction.id),
      );
    }
    return transaction.id;
  }

  const settleForReal = (transactionId: string) =>
    asActor({ organizationId: payer }, () => wiring.settlements.settle(transactionId, 'USR-ITEST'));

  const rowsOf = async (transactionId: string) => {
    const [row] = await owner.$queryRawUnsafe<
      { settlements: bigint; commissions: bigint; status: string }[]
    >(
      `SELECT (SELECT count(*) FROM settlement WHERE transaction_id = t.id) AS settlements,
              (SELECT count(*) FROM commission WHERE transaction_id = t.id) AS commissions,
              t.status::text AS status
         FROM "transaction" t WHERE t.id = $1`,
      transactionId,
    );
    return row!;
  };

  const INSERT_ROW = (table: string) =>
    `INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table}, $1::jsonb)`;

  const insertRow = (tx: Pick<Tx, '$executeRawUnsafe'>, table: string, row: Row) =>
    tx.$executeRawUnsafe(INSERT_ROW(table), JSON.stringify(row));

  const insertJournal = async (tx: Tx, transactionId: string, overrides: Row = {}) => {
    const id = (overrides.id as string | undefined) ?? `JRN_${ulid()}`;
    const now = new Date();
    await insertRow(tx, 'journal', {
      id,
      organization_id: payer,
      transaction_id: transactionId,
      journal_type: 'SETTLEMENT',
      description: 'itest',
      posted_at: now,
      posted_by: 'itest',
      correlation_id: 'itest',
      created_at: now,
      ...overrides,
    });
    return id;
  };

  const insertLegs = async (tx: Tx, journalId: string, legs: Leg[]) => {
    for (const leg of legs) {
      await tx.$executeRawUnsafe(
        `INSERT INTO ledger_entry (id, journal_id, account_id, organization_id, direction,
                                   amount_minor, currency, posted_at)
         VALUES ($1, $2, $3, $4, $5::"EntryDirection", $6::bigint, $7, now())`,
        `ENT_${ulid()}`,
        journalId,
        leg.accountId,
        leg.organizationId,
        leg.direction,
        leg.amount,
        leg.currency ?? 'IRR',
      );
    }
  };

  const walletLegs = (from: Accounts): Leg[] => [
    { accountId: from.payerWallet, organizationId: payer, direction: 'DEBIT', amount: GROSS },
    { accountId: from.payeeWallet, organizationId: chargedPayee, direction: 'CREDIT', amount: NET },
    {
      accountId: from.revenue,
      organizationId: PLATFORM_ORGANIZATION_ID,
      direction: 'CREDIT',
      amount: REVENUE,
    },
  ];

  /** What `settle()` would write for this file's 10,000 with 1,000 commission to {@link chargedPayee}. */
  const settlementRow = (transactionId: string, journalId: string, at = new Date()): Row => ({
    id: `STL_${ulid()}`,
    organization_id: payer,
    transaction_id: transactionId,
    journal_id: journalId,
    payer_organization_id: payer,
    payee_organization_id: chargedPayee,
    gross_amount_minor: Number(GROSS),
    commission_amount_minor: Number(REVENUE),
    net_amount_minor: Number(NET),
    currency: 'IRR',
    settled_at: at,
    settled_by: 'itest',
  });

  const commissionRow = (
    transactionId: string,
    journalId: string | null,
    at = new Date(),
  ): Row => ({
    id: `CMS_${ulid()}`,
    organization_id: chargedPayee,
    transaction_id: transactionId,
    rule_id: chargedRule,
    business_line: 'PARTS',
    outcome: 'RULE_APPLIED',
    rate_basis_points: 1_000,
    gross_amount_minor: Number(GROSS),
    amount_minor: Number(REVENUE),
    currency: 'IRR',
    journal_id: journalId,
    applied_at: at,
  });

  /** `act` with one trigger lifted, in one owner transaction, which restores it on every exit path. */
  const lifted = (table: string, trigger: string, act: (tx: Tx) => Promise<unknown>) =>
    owner.$transaction(async (tx) => {
      // ISOLATION-ALLOW-UNBOUNDED: DDL cannot carry a WHERE; bounded by this owner transaction.
      await tx.$executeRawUnsafe(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
      await act(tx);
      // ISOLATION-ALLOW-UNBOUNDED: as above.
      await tx.$executeRawUnsafe(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
    });

  /** A real journal of the payer's, posted long ago, of no settlement. */
  const topUpJournal = async () => {
    const [found] = await owner.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM journal WHERE journal_type = 'WALLET_TOP_UP' AND organization_id = $1 LIMIT 1`,
      payer,
    );
    return found!.id;
  };

  /**
   * The whole settlement by hand, in `settle()`'s own order: journal, legs, hold,
   * commission, settlement, transaction. Commits as it stands: everything below
   * refused is refused for its one difference.
   */
  const stage = async (tx: Tx, transactionId: string, forgery: Forgery): Promise<void> => {
    const settledAt = new Date();
    const journalId =
      forgery.journalId ??
      (await insertJournal(tx, transactionId, {
        posted_at: settledAt,
        ...forgery.journal,
      }));
    if (!forgery.journalId) {
      await insertLegs(tx, journalId, forgery.legs?.(accounts) ?? walletLegs(accounts));
    }
    await forgery.hold?.(journalId, tx);
    if (forgery.commission !== null) {
      await insertRow(tx, 'commission', {
        ...commissionRow(transactionId, journalId, settledAt),
        ...forgery.commission,
      });
    }
    await insertRow(tx, 'settlement', {
      ...settlementRow(transactionId, journalId, settledAt),
      ...forgery.settlement,
    });
    if (forgery.move !== false) {
      await tx.$executeRawUnsafe(
        `UPDATE "transaction"
              SET status = 'SETTLED', settled_at = $2::timestamp(3), commission_amount_minor = $3::bigint,
                  net_amount_minor = gross_amount_minor - $3::bigint
            WHERE id = $1 AND organization_id = $4`,
        transactionId,
        settledAt,
        REVENUE,
        payer,
      );
    }
    await forgery.lateHold?.(journalId, tx);
  };

  const write = (transactionId: string, forgery: Forgery = {}) =>
    runtime.$transaction((tx) => stage(tx, transactionId, forgery));

  /** Refused, and nothing of it stayed: the real settlement still finds the transaction free. */
  const refused = async (transactionId: string, forgery: Forgery, because: RegExp | string) => {
    await expect(write(transactionId, forgery)).rejects.toThrow(because);
    await expect(rowsOf(transactionId)).resolves.toMatchObject({
      settlements: 0n,
      commissions: 0n,
      status: 'PENDING_SETTLEMENT',
    });
  };

  let chargedRule: string;

  beforeAll(async () => {
    prisma = newPrisma();
    wiring = wire(prisma);
    runtime = new PrismaClient({ datasources: { db: { url: databaseUrl() } } });
    owner = new PrismaClient({ datasources: { db: { url: ownerDatabaseUrl() } } });
    await fundWallet(wiring, payer, 100_000_000n);
    for (const to of [payee, chargedPayee, allTakenPayee, stranger])
      await fundWallet(wiring, to, 0n);
    chargedRule = (await rule(chargedPayee, 1_000)).id;
    await rule(allTakenPayee, 10_000);
    // One real settlement opens the platform's revenue account and the escrow, as the first of a day would.
    await settleForReal(await pending({ holdFunds: true }));
    accounts = {
      payerWallet: await accountOf(payer, 'WALLET'),
      payerEscrow: await accountOf(payer, 'ESCROW'),
      payeeWallet: await accountOf(chargedPayee, 'WALLET'),
      revenue: await accountOf(PLATFORM_ORGANIZATION_ID, 'COMMISSION_REVENUE'),
    };
  });

  afterAll(async () => {
    await cleanup(prisma, [org.a, org.b, org.c]);
    await prisma.stop();
    await runtime.$disconnect();
    await owner.$disconnect();
  });

  // Both readers see the staged rows on the same connection. Check writes before
  // rolling back, so even an effect erased by the fixture's rollback would fail.
  const inspectPosting = async (
    transactionId: string,
    forgery: Forgery,
    valid = false,
  ): Promise<void> => {
    const id = `STL_${ulid()}`;
    const rollback = new Error('roll back the settlement detail fixture');
    await expect(
      asActor({ organizationId: payer }, () =>
        prisma.transaction(async (tx) => {
          await stage(tx, transactionId, {
            ...forgery,
            settlement: { acting_organization_id: payer, ...forgery.settlement, id },
          });
          const writes = async (): Promise<bigint> => {
            const [row] = await tx.$queryRaw<{ count: bigint }[]>`
              SELECT sum(n_tup_ins + n_tup_upd + n_tup_del)::bigint AS count
                FROM pg_catalog.pg_stat_xact_user_tables
            `;
            return row!.count;
          };
          const before = await writes();
          expect(before).toBeGreaterThan(0n);
          const snapshot = Object.create(prisma, { client: { value: tx } }) as PrismaService;
          const { settlements, transactionRepository } = wire(snapshot);
          for (const organizationId of [payer, chargedPayee]) {
            const read = asActor({ organizationId }, () => settlements.get(organizationId, id));
            if (valid) await expect(read).resolves.toMatchObject({ id, transactionId });
            else await expect(read).rejects.toMatchObject({ code: 'NOT_FOUND' });
          }
          const transaction = await transactionRepository.findByIdForParty(transactionId);
          expect(transaction).toMatchObject({
            organizationId: payer,
            settlement: { id, actingOrganizationId: payer },
          });
          const replay = settlements.replayEvidence(transactionId, transaction!);
          if (valid)
            await expect(replay).resolves.toMatchObject({
              settlementId: id,
              transactionId,
              grossAmountMinor: GROSS,
              currency: 'IRR',
            });
          else await expect(replay).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
          expect(await writes()).toBe(before);
          throw rollback;
        }),
      ),
    ).rejects.toBe(rollback);
  };

  describe('settlement detail before the deferred creation checks', () => {
    const inspect = async (forgery: Forgery, valid = false): Promise<void> =>
      inspectPosting(await pending(), forgery, valid);

    it('reads the exact posting as a control', () => inspect({}, true));

    it.each([
      ['unsettled transaction', { move: false }],
      ['absent commission', { commission: null }],
      ['different commission', { commission: { amount_minor: Number(REVENUE - 1n) } }],
      ['wrong journal type', { journal: { journal_type: 'FUNDS_HELD' } }],
      ['foreign journal', { journal: { organization_id: stranger } }],
      ['journal without a transaction', { journal: { transaction_id: null } }],
      ['missing entries', { legs: () => [] }],
      ['missing commission credit', { legs: (from) => walletLegs(from).slice(0, 2) }],
      [
        'balanced but misallocated credits',
        {
          legs: (from) =>
            walletLegs(from).map((leg) => {
              if (leg.direction === 'DEBIT') return leg;
              return {
                ...leg,
                amount: leg.organizationId === chargedPayee ? NET - 1n : REVENUE + 1n,
              };
            }),
        },
      ],
    ] satisfies [string, Forgery][])('hides a settlement with %s', async (_label, forgery) =>
      inspect(forgery),
    );

    it('rejects a journal posted against a different transaction', async () => {
      await inspect({ journal: { transaction_id: await pending() } });
    });

    it('rejects a balanced posting to another tenant’s wallet', async () => {
      const elsewhere = await accountOf(stranger, 'WALLET');
      await inspect({
        legs: (from) =>
          walletLegs(from).map((leg) =>
            leg.organizationId === chargedPayee
              ? { ...leg, accountId: elsewhere, organizationId: stranger }
              : leg,
          ),
      });
    });
  });

  describe('settle() keeps working, in its current write order', () => {
    it.each([
      ['held, charged', true, () => chargedPayee, true, 1_000n],
      ['paid from the wallet, charged', false, () => chargedPayee, true, 1_000n],
      ['held, charged nothing', true, () => payee, false, 0n],
      ['paid from the wallet, charged nothing', false, () => payee, false, 0n],
      ['held, charged everything: no leg to the payee', true, () => allTakenPayee, true, 10_000n],
    ] as const)('%s', async (_label, holdFunds, to, line, commission) => {
      const transactionId = await pending({ holdFunds, to: to(), line });
      const result = await settleForReal(transactionId);
      expect(result.commissionAmountMinor).toBe(commission);
      for (const organizationId of [payer, to()]) {
        await expect(
          asActor({ organizationId }, () =>
            wiring.settlements.get(organizationId, result.settlementId),
          ),
        ).resolves.toMatchObject({
          id: result.settlementId,
          journalId: result.journalId,
          transactionId,
          organizationId: payer,
          payerOrganizationId: payer,
          payeeOrganizationId: to(),
          currency: 'IRR',
          grossAmountMinor: GROSS,
          netAmountMinor: GROSS - commission,
          commissionAmountMinor: commission,
          settledAt: result.settledAt,
          settledBy: 'USR-ITEST',
        });
      }
      await expect(
        asActor({ organizationId: stranger }, () =>
          wiring.settlements.get(stranger, result.settlementId),
        ),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await rowsOf(transactionId)).toMatchObject({
        settlements: 1n,
        commissions: 1n,
        status: 'SETTLED',
      });
    });

    it('and so does the whole of it written by hand: the control every forgery below differs from', async () => {
      const transactionId = await pending();
      await write(transactionId);
      expect(await rowsOf(transactionId)).toMatchObject({ settlements: 1n, status: 'SETTLED' });
    });
  });

  describe('reserving a transaction, the row alone', () => {
    it('a settlement alone, on an unsettled transaction, is refused, and the real settlement still goes through', async () => {
      const transactionId = await pending();
      const id = await topUpJournal();
      await expect(
        insertRow(runtime, 'settlement', settlementRow(transactionId, id)),
      ).rejects.toThrow(TOGETHER);
      await settleForReal(transactionId);
      expect(await rowsOf(transactionId)).toMatchObject({ settlements: 1n, status: 'SETTLED' });
    });

    it('a commission alone, on an unsettled transaction, is refused, and the real settlement still goes through', async () => {
      const transactionId = await pending();
      await expect(
        insertRow(runtime, 'commission', commissionRow(transactionId, null)),
      ).rejects.toThrow(TOGETHER);
      await settleForReal(transactionId);
      expect(await rowsOf(transactionId)).toMatchObject({ commissions: 1n, status: 'SETTLED' });
    });

    it('a forgery in flight delays the settlement behind it, and then does not stop it', async () => {
      const transactionId = await pending();
      const id = await topUpJournal();
      let commit!: () => void;
      const gate = new Promise<void>((resolve) => {
        commit = resolve;
      });
      let inserted!: () => void;
      const reserved = new Promise<void>((resolve) => {
        inserted = resolve;
      });
      const forged = runtime.$transaction(
        async (tx) => {
          await insertRow(tx, 'settlement', settlementRow(transactionId, id));
          inserted();
          await gate;
        },
        { timeout: 30_000 },
      );
      await reserved;
      const real = settleForReal(transactionId);
      // The settlement reaches the unique key the forgery holds, and waits on it.
      await expect(
        Promise.race([real, new Promise((resolve) => setTimeout(() => resolve('waiting'), 500))]),
      ).resolves.toBe('waiting');
      commit();
      await expect(forged).rejects.toThrow(TOGETHER);
      await real;
      expect(await rowsOf(transactionId)).toMatchObject({ settlements: 1n, status: 'SETTLED' });
    });

    it('asking for the check at once only fails it sooner', async () => {
      const transactionId = await pending();
      await expect(
        runtime.$transaction(async (tx) => {
          await tx.$executeRawUnsafe('SET CONSTRAINTS trg_settlement_creation_proven IMMEDIATE');
          const journalId = await insertJournal(tx, transactionId);
          await insertLegs(tx, journalId, walletLegs(accounts));
          await tx.$executeRawUnsafe(
            INSERT_ROW('settlement'),
            JSON.stringify(settlementRow(transactionId, journalId)),
          );
        }),
      ).rejects.toThrow(TOGETHER);
    });
  });

  describe('the unsettled transaction', () => {
    it('never moved to SETTLED', async () => {
      await refused(await pending(), { move: false }, UNSETTLED);
    });

    it('written to by this database transaction, but not moved to SETTLED', async () => {
      await refused(
        await pending(),
        {
          move: false,
          hold: (_journalId, tx) =>
            tx.$executeRawUnsafe(
              `UPDATE "transaction" SET updated_at = now() WHERE organization_id = $1 AND status = 'PENDING_SETTLEMENT'`,
              payer,
            ),
        },
        UNSETTLED,
      );
    });

    it('SETTLED already, by someone else: a top-up with no settlement', async () => {
      const transactionId = `TXN_${ulid()}`;
      await runtime.$executeRawUnsafe(
        `INSERT INTO "transaction" (id, organization_id, counterparty_organization_id, transaction_type, status,
                                    gross_amount_minor, commission_amount_minor, net_amount_minor, occurred_at,
                                    settled_at, correlation_id, updated_at, created_by, business_line)
         VALUES ($1, $2, $3, 'MARKETPLACE_ORDER', 'SETTLED', $4::bigint, $5::bigint, $6::bigint, now(), now(),
                 'COR-FU97', now(), 'itest', 'PARTS')`,
        transactionId,
        payer,
        chargedPayee,
        GROSS,
        REVENUE,
        NET,
      );
      await expect(write(transactionId, { move: false })).rejects.toThrow(UNSETTLED);
    });
  });

  describe('reserving a transaction by rewriting it around the proof', () => {
    const update = (
      transactionId: string,
      assignment: string,
      client: Pick<Tx, '$executeRawUnsafe'> = runtime,
    ) =>
      client.$executeRawUnsafe(
        `UPDATE "transaction" SET ${assignment} WHERE id = $1`,
        transactionId,
      );

    it.each([
      ['its gross', 'gross_amount_minor = 1'],
      ['its payee', `counterparty_organization_id = 'ORG-ELSEWHERE'`],
      ['its payee, to none', 'counterparty_organization_id = NULL'],
      ['its payer', `organization_id = 'ORG-ELSEWHERE'`],
      ['its currency', `currency = 'USD'`],
      ['its line', `business_line = 'LOGISTICS'`],
      ['its id', `id = 'TXN_SHADOW'`],
    ])('%s never changes', async (_label, assignment) => {
      const transactionId = await pending();
      await expect(update(transactionId, assignment)).rejects.toThrow(IDENTITY);
    });

    it('moved to SETTLED alone, nothing else written, it is refused at commit', async () => {
      const transactionId = await pending();
      await expect(
        update(
          transactionId,
          `status = 'SETTLED', settled_at = now(), net_amount_minor = gross_amount_minor`,
        ),
      ).rejects.toThrow(TOGETHER);
      await settleForReal(transactionId);
    });

    it.each([
      // Having been HELD, it answers first that it has no funded hold of its own (FU-164).
      ['HELD', /settles only from a funded hold/],
      ['CANCELLED', /settled only from PENDING_SETTLEMENT/],
    ])('a whole settlement by hand from %s is refused at the move', async (status, refusal) => {
      const transactionId = await pending();
      await update(transactionId, `status = '${status}'`, owner);
      await expect(write(transactionId)).rejects.toThrow(refusal);
    });

    it('once settled it does not go back to be settled again', async () => {
      const transactionId = await pending();
      await settleForReal(transactionId);
      for (const status of ['PENDING_SETTLEMENT', 'REFUNDED', 'CANCELLED']) {
        await expect(update(transactionId, `status = '${status}'`)).rejects.toThrow(
          /only by its reversal/,
        );
      }
    });

    it.each([
      ['commission and net', 'commission_amount_minor = 500, net_amount_minor = 9500'],
      ['the instant', `settled_at = '2020-01-01'`],
    ])('once settled, %s stay what it settled at', async (_label, assignment) => {
      const transactionId = await pending();
      await settleForReal(transactionId);
      await expect(update(transactionId, assignment)).rejects.toThrow(/settled at never changes/);
    });
  });

  /**
   * #762 r1, F1. The proof compares a settlement with the row under its id, so that row
   * is what must not be replaced. Replayed whole: on a schema without the freeze each
   * of these commits, and the forged settlement is accepted.
   */
  describe('replacing a transaction under its original id', () => {
    const rowOf = async (transactionId: string) => {
      const [found] = await owner.$queryRawUnsafe<{ row: Row }[]>(
        `SELECT to_jsonb(t) AS row FROM "transaction" t WHERE id = $1`,
        transactionId,
      );
      return found!.row;
    };

    /** The forgery that agrees with a replacement of this payee and gross, and nothing else. */
    const settlementOf = async (to: string, gross: bigint): Promise<Forgery> => {
      const net = gross - REVENUE;
      const payeeWallet = await accountOf(to, 'WALLET');
      return {
        settlement: {
          payee_organization_id: to,
          gross_amount_minor: Number(gross),
          net_amount_minor: Number(net),
        },
        commission: { organization_id: to, gross_amount_minor: Number(gross) },
        legs: (from) => [
          { accountId: from.payerWallet, organizationId: payer, direction: 'DEBIT', amount: gross },
          { accountId: payeeWallet, organizationId: to, direction: 'CREDIT', amount: net },
          {
            accountId: from.revenue,
            organizationId: PLATFORM_ORGANIZATION_ID,
            direction: 'CREDIT',
            amount: REVENUE,
          },
        ],
      };
    };

    const REPLACEMENTS = [
      ['another payee', () => stranger, GROSS],
      ['a lower gross', () => chargedPayee, 2_000n],
    ] as const;

    /** The real settlement afterwards still pays whom the original said, what it said. */
    const stillTheOriginal = async (transactionId: string, original: Row) => {
      expect(await rowOf(transactionId)).toEqual(original);
      await settleForReal(transactionId);
      const [settled] = await owner.$queryRawUnsafe<{ payee: string; gross: bigint }[]>(
        `SELECT payee_organization_id AS payee, gross_amount_minor AS gross
           FROM settlement WHERE transaction_id = $1`,
        transactionId,
      );
      expect(settled).toEqual({ payee: chargedPayee, gross: GROSS });
    };

    it.each(REPLACEMENTS)(
      'its legs and row deleted, written again with %s, then settled by hand',
      async (_label, to, gross) => {
        const transactionId = await pending();
        const original = await rowOf(transactionId);
        const forgery = await settlementOf(to(), gross);
        const replayed = (async () => {
          await runtime.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(
              'DELETE FROM transaction_leg WHERE transaction_id = $1',
              transactionId,
            );
            await tx.$executeRawUnsafe('DELETE FROM "transaction" WHERE id = $1', transactionId);
            await insertRow(tx, '"transaction"', {
              ...original,
              counterparty_organization_id: to(),
              gross_amount_minor: Number(gross),
            });
          });
          await write(transactionId, forgery);
        })();
        await expect(replayed).rejects.toThrow(NEVER_DELETED);
        await stillTheOriginal(transactionId, original);
      },
    );

    it.each(REPLACEMENTS)(
      'renamed, its id reused with %s, then settled by hand',
      async (_label, to, gross) => {
        const transactionId = await pending();
        const original = await rowOf(transactionId);
        const forgery = await settlementOf(to(), gross);
        const replayed = (async () => {
          await runtime.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(
              `UPDATE "transaction" SET id = $2, idempotency_key = NULL, source_reference = NULL
                WHERE id = $1`,
              transactionId,
              `${transactionId}-SHADOW`,
            );
            await insertRow(tx, '"transaction"', {
              ...original,
              counterparty_organization_id: to(),
              gross_amount_minor: Number(gross),
            });
          });
          await write(transactionId, forgery);
        })();
        await expect(replayed).rejects.toThrow(IDENTITY);
        await stillTheOriginal(transactionId, original);
      },
    );

    it('renamed, its id reused by a row already SETTLED, which reserved it', async () => {
      const transactionId = await pending();
      const original = await rowOf(transactionId);
      const replayed = runtime.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(
          `UPDATE "transaction" SET id = $2, idempotency_key = NULL, source_reference = NULL
            WHERE id = $1`,
          transactionId,
          `${transactionId}-SHADOW`,
        );
        await insertRow(tx, '"transaction"', {
          ...original,
          counterparty_organization_id: stranger,
          gross_amount_minor: 1,
          commission_amount_minor: 0,
          net_amount_minor: 1,
          status: 'SETTLED',
          settled_at: new Date(),
        });
      });
      await expect(replayed).rejects.toThrow(IDENTITY);
      await stillTheOriginal(transactionId, original);
    });

    it('an upsert on its id is the same update', async () => {
      const transactionId = await pending();
      const original = await rowOf(transactionId);
      await expect(
        runtime.$executeRawUnsafe(
          `INSERT INTO "transaction" SELECT * FROM jsonb_populate_record(NULL::"transaction", $1::jsonb)
           ON CONFLICT (id) DO UPDATE SET counterparty_organization_id = 'ORG-ELSEWHERE'`,
          JSON.stringify(original),
        ),
      ).rejects.toThrow(IDENTITY);
    });

    it('no kind of obligation is deleted, by the runtime role or the owner', async () => {
      const kinds = await owner.$queryRawUnsafe<{ kind: string }[]>(
        `SELECT unnest(enum_range(NULL::"TransactionType"))::text AS kind`,
      );
      expect(kinds.length).toBeGreaterThanOrEqual(6);
      for (const { kind } of kinds) {
        const transactionId = `TXN_${ulid()}`;
        await runtime.$executeRawUnsafe(
          `INSERT INTO "transaction" (id, organization_id, transaction_type, status, gross_amount_minor,
                                      occurred_at, correlation_id, updated_at, created_by)
           VALUES ($1, $2, $3::"TransactionType", 'CREATED', 1, now(), 'itest', now(), 'itest')`,
          transactionId,
          payer,
          kind,
        );
        for (const client of [runtime, owner]) {
          await expect(
            client.$executeRawUnsafe('DELETE FROM "transaction" WHERE id = $1', transactionId),
          ).rejects.toThrow(NEVER_DELETED);
        }
      }
    });

    it.each([
      ['transaction', '"transaction" CASCADE'],
      ['wallet_hold', 'wallet_hold'],
    ])('%s is not emptied', async (table, target) => {
      await expect(
        // ISOLATION-ALLOW-UNBOUNDED: refused by the trigger under test, in a transaction rolled back below.
        owner.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`TRUNCATE ${target}`);
          throw new Error('rolled back: it was not refused');
        }),
      ).rejects.toThrow(`${table} records what is owed and held`);
    });
  });

  describe('the wrong party', () => {
    it.each([
      ['a payer that is not the transaction’s', { payer_organization_id: 'ORG-ELSEWHERE' }],
      [
        'books and payer of another organization',
        { organization_id: 'ORG-ELSEWHERE', payer_organization_id: 'ORG-ELSEWHERE' },
      ],
      ['a payee that is not the transaction’s', { payee_organization_id: 'ORG-ELSEWHERE' }],
    ])('%s', async (_label, settlement) => {
      await refused(await pending(), { settlement }, PARTIES);
    });
  });

  describe('the wrong amount', () => {
    it.each([
      ['gross', { gross_amount_minor: 20_000, net_amount_minor: 19_000 }],
      [
        'the split of commission and net',
        { commission_amount_minor: 500, net_amount_minor: 9_500 },
      ],
      ['the currency', { currency: 'USD' }],
      ['the instant', { settled_at: new Date(0) }],
    ])('%s', async (_label, settlement) => {
      await refused(await pending(), { settlement }, FIGURES);
    });
  });

  describe('the commission row', () => {
    it('missing', async () => {
      await refused(await pending(), { commission: null }, TOGETHER);
    });

    it.each([
      ['charged to someone other than the payee', { organization_id: 'ORG-ELSEWHERE' }],
      ['on another gross', { gross_amount_minor: 20_000 }],
      ['for another amount', { amount_minor: 500 }],
      ['in another currency', { currency: 'USD' }],
      ['with no journal', { journal_id: null }],
      ['at another instant', { applied_at: new Date(0) }],
      ['on another line', { business_line: 'LOGISTICS' }],
    ])('%s', async (_label, commission) => {
      await refused(await pending(), { commission }, COMMISSION);
    });

    it('naming a journal other than the settlement’s', async () => {
      const id = await topUpJournal();
      await refused(await pending(), { commission: { journal_id: id } }, COMMISSION);
    });

    it('added later to a settlement that committed without one', async () => {
      const transactionId = await pending();
      const journalId = await planted(transactionId);
      await expect(
        insertRow(runtime, 'commission', commissionRow(transactionId, journalId)),
      ).rejects.toThrow(TOGETHER);
    });

    it('written before the settlement, by another transaction', async () => {
      const transactionId = await pending();
      await lifted('commission', 'trg_commission_creation_proven', (tx) =>
        insertRow(tx, 'commission', commissionRow(transactionId, null)),
      );
      await expect(write(transactionId, { commission: null })).rejects.toThrow(TOGETHER);
    });
  });

  /** A settlement committed past the proof, with a journal of its own and no commission. */
  async function planted(transactionId: string) {
    const journalId = await runtime.$transaction(async (tx) => {
      const id = await insertJournal(tx, transactionId);
      await insertLegs(tx, id, walletLegs(accounts));
      return id;
    });
    await lifted('settlement', 'trg_settlement_creation_proven', (tx) =>
      insertRow(tx, 'settlement', settlementRow(transactionId, journalId)),
    );
    return journalId;
  }

  describe('the missing or foreign journal', () => {
    it('no such journal: the foreign key', async () => {
      await refused(
        await pending(),
        { journalId: `JRN_${ulid()}`, commission: null },
        /settlement_journal_id_fkey|Foreign key constraint/,
      );
    });

    it('a commission naming no such journal: its foreign key', async () => {
      const transactionId = await pending();
      await expect(
        insertRow(runtime, 'commission', commissionRow(transactionId, `JRN_${ulid()}`)),
      ).rejects.toThrow(/commission_journal_id_fkey|Foreign key constraint/);
    });

    it('a journal a settlement names cannot be deleted, even with its own guard lifted', async () => {
      const transactionId = await pending();
      await settleForReal(transactionId);
      const [{ journal_id: journalId }] = await owner.$queryRawUnsafe<{ journal_id: string }[]>(
        'SELECT journal_id FROM settlement WHERE transaction_id = $1',
        transactionId,
      );
      await owner
        .$transaction(async (tx) => {
          // ISOLATION-ALLOW-UNBOUNDED: DDL cannot carry a WHERE; bounded by this owner transaction.
          await tx.$executeRawUnsafe('ALTER TABLE journal DISABLE TRIGGER trg_journal_immutable');
          await expect(
            tx.$executeRawUnsafe('DELETE FROM journal WHERE id = $1', journalId),
          ).rejects.toThrow(/foreign key|violates|Foreign key/i);
          throw new Error('rolled back: the probe keeps nothing');
        })
        .catch((error: Error) => {
          // Postgres aborted the transaction at the refusal; either way nothing stayed.
          expect(error.message).toMatch(/rolled back|current transaction is aborted/);
        });
    });

    it('a journal of the transaction, posted earlier by another database transaction', async () => {
      const transactionId = await pending();
      const journalId = await runtime.$transaction(async (tx) => {
        const id = await insertJournal(tx, transactionId);
        await insertLegs(tx, id, walletLegs(accounts));
        return id;
      });
      await refused(transactionId, { journalId }, JOURNAL);
    });

    it.each([
      ['of another type', { journal_type: 'FUNDS_HELD' }, JOURNAL],
      ['on the books of another organization', { organization_id: 'ORG-ELSEWHERE' }, JOURNAL],
      ['of no transaction', { transaction_id: null }, JOURNAL],
    ])('a journal %s', async (_label, journal, because) => {
      await refused(await pending(), { journal }, because);
    });

    it('a journal of another transaction, posted in this one', async () => {
      const other = await pending();
      await refused(await pending(), { journal: { transaction_id: other } }, JOURNAL);
    });
  });

  describe('legs that are not the settlement', () => {
    const debit = (amount: bigint, from = 'payerWallet' as keyof Accounts, org2 = payer): Leg => ({
      accountId: accounts[from],
      organizationId: org2,
      direction: 'DEBIT',
      amount,
    });
    const toPayee = (amount: bigint): Leg => ({
      accountId: accounts.payeeWallet,
      organizationId: chargedPayee,
      direction: 'CREDIT',
      amount,
    });
    const toRevenue = (amount: bigint): Leg => ({
      accountId: accounts.revenue,
      organizationId: PLATFORM_ORGANIZATION_ID,
      direction: 'CREDIT',
      amount,
    });

    it('less gross than it says, balanced', async () => {
      const legs = () => [debit(GROSS - 1n), toPayee(NET - 1n), toRevenue(REVENUE)];
      await refused(await pending(), { legs }, LEGS);
    });

    it('more net than it says, the commission short', async () => {
      const legs = () => [debit(GROSS), toPayee(NET + 1n), toRevenue(REVENUE - 1n)];
      await refused(await pending(), { legs }, LEGS);
    });

    it('two debits', async () => {
      const legs = () => [debit(GROSS - 1n), debit(1n), toPayee(NET), toRevenue(REVENUE)];
      await refused(await pending(), { legs }, LEGS);
    });

    it('two credits to the payee', async () => {
      const legs = () => [debit(GROSS), toPayee(NET - 1n), toPayee(1n), toRevenue(REVENUE)];
      await refused(await pending(), { legs }, LEGS);
    });

    it('two credits to revenue', async () => {
      const legs = () => [debit(GROSS), toPayee(NET), toRevenue(REVENUE - 1n), toRevenue(1n)];
      await refused(await pending(), { legs }, LEGS);
    });

    it('debited from a wallet that is not the payer’s', async () => {
      const elsewhere = await accountOf(payee, 'WALLET');
      const legs = (): Leg[] => [
        { accountId: elsewhere, organizationId: payee, direction: 'DEBIT', amount: GROSS },
        toPayee(NET),
        toRevenue(REVENUE),
      ];
      await refused(await pending(), { legs }, LEGS);
    });

    it('credited to a wallet that is not the payee’s', async () => {
      const elsewhere = await accountOf(stranger, 'WALLET');
      const legs = (): Leg[] => [
        debit(GROSS),
        { accountId: elsewhere, organizationId: stranger, direction: 'CREDIT', amount: NET },
        toRevenue(REVENUE),
      ];
      await refused(await pending(), { legs }, LEGS);
    });

    it('a credit to revenue that is a liability under the label', async () => {
      const owner2 = `${org.c}-FU97-${ulid()}`;
      const relabelled = await newAccount(owner2, 'COMMISSION_REVENUE', 'LIABILITY');
      const legs = (): Leg[] => [
        debit(GROSS),
        toPayee(NET),
        { accountId: relabelled, organizationId: owner2, direction: 'CREDIT', amount: REVENUE },
      ];
      await refused(await pending(), { legs }, LEGS);
    });

    it('a leg of a purpose that belongs to none of it', async () => {
      const clearing = await newAccount(payer, 'PAYMENT_CLEARING', 'ASSET');
      const legs = (): Leg[] => [
        { accountId: clearing, organizationId: payer, direction: 'DEBIT', amount: GROSS },
        toPayee(NET),
        toRevenue(REVENUE),
      ];
      await refused(await pending(), { legs }, LEGS);
    });

    it('every leg in another currency than the settlement’s, balanced', async () => {
      const usd = {
        payer: await newAccount(payer, 'WALLET', 'LIABILITY', 'USD'),
        payee: await newAccount(chargedPayee, 'WALLET', 'LIABILITY', 'USD'),
        revenue: await newAccount(
          `${org.c}-FU97-${ulid()}`,
          'COMMISSION_REVENUE',
          'REVENUE',
          'USD',
        ),
      };
      const [{ organization_id: revenueOwner }] = await owner.$queryRawUnsafe<
        { organization_id: string }[]
      >('SELECT organization_id FROM ledger_account WHERE id = $1', usd.revenue);
      const legs = (): Leg[] => [
        {
          accountId: usd.payer,
          organizationId: payer,
          direction: 'DEBIT',
          amount: GROSS,
          currency: 'USD',
        },
        {
          accountId: usd.payee,
          organizationId: chargedPayee,
          direction: 'CREDIT',
          amount: NET,
          currency: 'USD',
        },
        {
          accountId: usd.revenue,
          organizationId: revenueOwner,
          direction: 'CREDIT',
          amount: REVENUE,
          currency: 'USD',
        },
      ];
      // The wallet it debits holds the money first (FU-228): the shape is what is refused.
      await coverByHand(usd.payer, GROSS);
      await refused(await pending(), { legs }, LEGS);
    });
  });

  describe('escrow and its hold', () => {
    const escrowLegs = (from: Accounts): Leg[] => [
      { accountId: from.payerEscrow, organizationId: payer, direction: 'DEBIT', amount: GROSS },
      ...walletLegs(from).slice(1),
    ];

    const releaseHold = (transactionId: string) => (journalId: string, tx: Tx) =>
      tx.$executeRawUnsafe(
        `UPDATE wallet_hold SET status = 'RELEASED', resolved_journal_id = $2, resolved_at = now(), resolved_by = 'itest'
          WHERE reference = $1 AND status = 'ACTIVE'`,
        transactionId,
        journalId,
      );

    const heldHere = async () => pending({ holdFunds: true });

    it('the hold released by this journal, and the escrow debited: the control', async () => {
      const transactionId = await heldHere();
      await write(transactionId, { legs: escrowLegs, hold: releaseHold(transactionId) });
      expect(await rowsOf(transactionId)).toMatchObject({ settlements: 1n, status: 'SETTLED' });
    });

    it('a hold left ACTIVE', async () => {
      await refused(await heldHere(), { legs: escrowLegs }, HOLD);
    });

    it('a hold left ACTIVE, the wallet debited instead', async () => {
      await refused(await heldHere(), {}, HOLD);
    });

    it('the hold released, the wallet debited instead', async () => {
      const transactionId = await heldHere();
      await refused(transactionId, { hold: releaseHold(transactionId) }, HOLD);
    });

    it('escrow debited with no hold at all', async () => {
      await refused(await pending(), { legs: escrowLegs }, HOLD);
    });

    /**
     * The commit proof on its own. Written after the move, so `trg_transaction_settlement_authority`
     * has seen no hold, and funded, so `trg_wallet_hold_inserted_only_funded` lets it in: only the
     * proof is left to tell these from the control, which commits.
     */
    describe('a funded hold written after the move', () => {
      const fundingJournal = async (transactionId: string, amount: bigint, currency: string) => {
        const account = async (purpose: string, type: string) => {
          const [found] = await owner.$queryRawUnsafe<{ id: string }[]>(
            `SELECT id FROM ledger_account
              WHERE organization_id = $1 AND purpose = $2::"AccountPurpose" AND currency = $3`,
            payer,
            purpose,
            currency,
          );
          return found?.id ?? newAccount(payer, purpose, type, currency);
        };
        const legs: Leg[] = [
          {
            accountId: await account('WALLET', 'LIABILITY'),
            organizationId: payer,
            direction: 'DEBIT',
            amount,
            currency,
          },
          {
            accountId: await account('ESCROW', 'LIABILITY'),
            organizationId: payer,
            direction: 'CREDIT',
            amount,
            currency,
          },
        ];
        // The wallet it debits holds the money first (FU-228).
        await coverByHand(legs[0]!.accountId, amount);
        return runtime.$transaction(async (tx) => {
          const id = await insertJournal(tx, transactionId, { journal_type: 'FUNDS_HELD' });
          await insertLegs(tx, id, legs);
          return id;
        });
      };

      interface HoldTerms {
        amount: bigint;
        currency: string;
        changes: (journalId: string) => Row;
      }

      const lateHold = async (
        transactionId: string,
        terms: HoldTerms,
      ): Promise<Required<Pick<Forgery, 'legs' | 'lateHold'>>> => {
        const funding = await fundingJournal(transactionId, terms.amount, terms.currency);
        const wallet = await asActor({ organizationId: payer }, () =>
          wiring.wallets.getOrOpen(terms.currency),
        );
        const holdId = `HLD_${ulid()}`;
        const now = new Date();
        return {
          legs: escrowLegs,
          lateHold: async (journalId, tx) => {
            await insertRow(tx, 'wallet_hold', {
              id: holdId,
              organization_id: payer,
              wallet_id: wallet.id,
              amount_minor: Number(terms.amount),
              currency: terms.currency,
              status: 'RELEASED',
              reference: transactionId,
              reference_type: 'TRANSACTION',
              placed_journal_id: funding,
              resolved_journal_id: journalId,
              placed_at: now,
              placed_by: 'itest',
              resolved_at: now,
              ...terms.changes(journalId),
            });
            const [row] = await tx.$queryRawUnsafe<{ funded: boolean }[]>(
              'SELECT wallet_hold_funded($1) AS funded',
              holdId,
            );
            expect(row!.funded).toBe(true);
          },
        };
      };

      const IN_TERMS: HoldTerms = { amount: GROSS, currency: 'IRR', changes: () => ({}) };
      const wrongAmount = { ...IN_TERMS, amount: GROSS - 1n };
      const wrongCurrency = { ...IN_TERMS, currency: 'USD' };
      const refunded = { ...IN_TERMS, changes: () => ({ status: 'REFUNDED' }) };
      const anotherJournal: HoldTerms = {
        ...IN_TERMS,
        changes: (id) => ({ resolved_journal_id: `${id}X` }),
      };

      it.each<[string, 'WALLET' | 'ESCROW', HoldTerms[], boolean]>([
        ['one exact release', 'ESCROW', [IN_TERMS], true],
        ['a release by another journal', 'WALLET', [anotherJournal], true],
        ['one exact release', 'WALLET', [IN_TERMS], false],
        ['another amount', 'WALLET', [wrongAmount], false],
        ['another currency', 'WALLET', [wrongCurrency], false],
        ['a refund', 'WALLET', [refunded], false],
        ['two conflicting releases', 'WALLET', [wrongAmount, wrongCurrency], false],
        ['two exact releases', 'ESCROW', [IN_TERMS, IN_TERMS], false],
        ['a second amount', 'ESCROW', [IN_TERMS, wrongAmount], false],
        ['a second currency', 'ESCROW', [wrongCurrency, IN_TERMS], false],
      ])(
        'detail and replay leave no writes for %s on a %s debit',
        async (_label, debit, terms, valid) => {
          const transactionId = await pending();
          const resolutions: NonNullable<Forgery['lateHold']>[] = [];
          for (const term of terms)
            resolutions.push((await lateHold(transactionId, term)).lateHold);
          await inspectPosting(
            transactionId,
            {
              legs: debit === 'WALLET' ? walletLegs : escrowLegs,
              lateHold: async (journalId, tx) => {
                for (const resolve of resolutions) await resolve(journalId, tx);
              },
            },
            valid,
          );
        },
      );

      it('released by this journal, for these terms: the control', async () => {
        const transactionId = await pending();
        await write(transactionId, await lateHold(transactionId, IN_TERMS));
        expect(await rowsOf(transactionId)).toMatchObject({ settlements: 1n, status: 'SETTLED' });
      });

      it.each<[string, HoldTerms]>([
        ['released by another journal', anotherJournal],
        ['for another amount', { ...IN_TERMS, amount: 1n }],
        ['in another currency', { ...IN_TERMS, currency: 'USD' }],
        [
          'refunded by this journal, not released',
          { ...IN_TERMS, changes: () => ({ status: 'REFUNDED' }) },
        ],
      ])('a hold %s', async (_label, terms) => {
        const transactionId = await pending();
        await refused(transactionId, await lateHold(transactionId, terms), HOLD);
      });

      it('and one no journal funded is refused as it is written, before the proof', async () => {
        const transactionId = await pending();
        const forgery = await lateHold(transactionId, {
          ...IN_TERMS,
          changes: () => ({ placed_journal_id: null }),
        });
        await refused(transactionId, forgery, /A hold never funded moves no money/);
      });
    });
  });

  /**
   * #762 r1, F2. Two tenants: the payer's transaction, and {@link stranger}'s rows
   * naming its id. `lifted` plants what the guard now refuses: a row from before it.
   */
  describe('whose hold counts', () => {
    const walletOf = async (organizationId: string) => {
      const [wallet] = await owner.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM wallet WHERE organization_id = $1 AND currency = 'IRR'`,
        organizationId,
      );
      return wallet!.id;
    };

    const holdRow = async (transactionId: string, overrides: Row & { of?: string }) => {
      const { of = payer, ...rest } = overrides;
      return {
        id: `HLD_${ulid()}`,
        organization_id: of,
        wallet_id: await walletOf(of),
        amount_minor: Number(GROSS),
        currency: 'IRR',
        status: 'ACTIVE',
        reference: transactionId,
        reference_type: 'TRANSACTION',
        placed_at: new Date(),
        placed_by: 'itest',
        ...rest,
      };
    };

    const planted = async (transactionId: string, overrides: Row & { of?: string }) => {
      const row = await holdRow(transactionId, overrides);
      await lifted('wallet_hold', HOLD_BOUND, async (tx) => {
        // Both lifted before the write: one leaving a deferred event pending blocks the ALTERs.
        for (const trigger of [HOLD_FUNDED, HOLD_FUNDED_AT_COMMIT]) {
          // ISOLATION-ALLOW-UNBOUNDED: DDL cannot carry a WHERE; bounded by this owner transaction.
          await tx.$executeRawUnsafe(`ALTER TABLE wallet_hold DISABLE TRIGGER ${trigger}`);
        }
        await insertRow(tx, 'wallet_hold', row);
        for (const trigger of [HOLD_FUNDED, HOLD_FUNDED_AT_COMMIT]) {
          // ISOLATION-ALLOW-UNBOUNDED: as above.
          await tx.$executeRawUnsafe(`ALTER TABLE wallet_hold ENABLE TRIGGER ${trigger}`);
        }
      });
      return row.id;
    };

    const written = async (transactionId: string, overrides: Row & { of?: string }) =>
      insertRow(runtime, 'wallet_hold', await holdRow(transactionId, overrides));

    describe('a new hold names what is its own', () => {
      it.each([
        [
          'another organization’s, for this transaction',
          () => ({ of: stranger }),
          HOLD_TRANSACTION,
        ],
        [
          'another organization’s, for anything else',
          () => ({ of: stranger, reference_type: 'OTHER' }),
          HOLD_PURPOSE,
        ],
        ['its own, for anything else', () => ({ reference_type: 'OTHER' }), HOLD_PURPOSE],
        [
          'claiming the payer, on another organization’s wallet',
          () => ({ of: stranger, organization_id: payer }),
          HOLD_WALLET,
        ],
        [
          'for a transaction that is not there',
          () => ({ reference: 'TXN_NONE' }),
          HOLD_TRANSACTION,
        ],
      ])('%s is refused', async (_label, overrides, because) => {
        const transactionId = await pending();
        await expect(written(transactionId, overrides())).rejects.toThrow(because);
      });

      it('anything else, naming no transaction, is not this guard’s', async () => {
        await written(`RESTORE-${ulid()}`, { reference_type: 'OTHER' });
      });
    });

    /** Both orders: the guard on the hold's insert, its reciprocal on the transaction's. */
    describe('no transaction takes an id a hold already names', () => {
      const CLAIMED = /takes no id a hold has already named/;

      const insertTransaction = (client: Pick<Tx, '$executeRawUnsafe'>, id: string) =>
        client.$executeRawUnsafe(
          `INSERT INTO "transaction" (id, organization_id, counterparty_organization_id, transaction_type,
             gross_amount_minor, occurred_at, correlation_id, updated_at, created_by)
           VALUES ($1, $2, $3, 'LOGISTICS', 1000, now(), 'itest', now(), 'itest')`,
          id,
          payer,
          chargedPayee,
        );

      // The reviewer's probe: an OTHER hold naming an absent id, then the transaction under it.
      it('a hold for anything else, written first by the runtime role', async () => {
        const id = `TXN_${ulid()}`;
        await written(id, { reference_type: 'OTHER' });
        await expect(insertTransaction(runtime, id)).rejects.toThrow(CLAIMED);
      });

      it.each([
        ['another organization’s, for a transaction', () => ({ of: stranger })],
        ['its own, for a transaction', () => ({})],
      ] as const)('a row from before the guard: %s', async (_label, row) => {
        const id = `TXN_${ulid()}`;
        await planted(id, row());
        await expect(insertTransaction(runtime, id)).rejects.toThrow(CLAIMED);
      });

      it('an id no hold names is taken as ever', async () => {
        await expect(insertTransaction(runtime, `TXN_${ulid()}`)).resolves.toBe(1);
      });

      /** `first` stays open while `second` starts: returns whether it waited, and how it ended. */
      const race = async (
        first: (tx: Tx) => Promise<unknown>,
        second: (client: PrismaClient) => Promise<unknown>,
        end: 'COMMIT' | 'ROLLBACK',
      ) => {
        let begun!: () => void;
        let finish!: () => void;
        const started = new Promise<void>((resolve) => (begun = resolve));
        const finishing = new Promise<void>((resolve) => (finish = resolve));
        const firstDone = runtime
          .$transaction(
            async (tx) => {
              await first(tx);
              begun();
              await finishing;
              if (end === 'ROLLBACK') throw new Error('rolled back by the suite');
            },
            { timeout: 30_000 },
          )
          .catch((error: Error) => {
            if (!error.message.includes('rolled back by the suite')) throw error;
          });
        await started;
        let waited = true;
        const secondDone = second(runtime).then(
          () => {
            waited = false;
            return null;
          },
          (error: Error) => {
            waited = false;
            return error;
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 750));
        const stillWaiting = waited;
        finish();
        await firstDone;
        return { stillWaiting, outcome: await secondDone };
      };

      const holdFor = (id: string) => async (client: Pick<Tx, '$executeRawUnsafe'>) =>
        insertRow(client, 'wallet_hold', await holdRow(id, { reference_type: 'OTHER' }));

      it('in flight, the hold first: the transaction waits, and is refused', async () => {
        const id = `TXN_${ulid()}`;
        const { stillWaiting, outcome } = await race(
          holdFor(id),
          (client) => insertTransaction(client, id),
          'COMMIT',
        );
        expect(stillWaiting).toBe(true);
        expect(outcome?.message).toMatch(CLAIMED);
      });

      it('in flight, the transaction first: the hold waits, and is refused', async () => {
        const id = `TXN_${ulid()}`;
        const { stillWaiting, outcome } = await race(
          (tx) => insertTransaction(tx, id),
          holdFor(id),
          'COMMIT',
        );
        expect(stillWaiting).toBe(true);
        expect(outcome?.message).toMatch(HOLD_PURPOSE);
      });

      it('in flight and rolled back: nobody is refused for what never happened', async () => {
        const id = `TXN_${ulid()}`;
        const { outcome } = await race(
          holdFor(id),
          (client) => insertTransaction(client, id),
          'ROLLBACK',
        );
        expect(outcome).toBeNull();
      });
    });

    describe('a hold cannot step out of the answer', () => {
      it.each([
        ['what it names', `reference = 'ELSEWHERE'`],
        ['its purpose', `reference_type = 'OTHER'`],
        ['its organization', `organization_id = 'ORG-ELSEWHERE'`],
        ['its wallet', `wallet_id = 'WLT_ELSEWHERE'`],
        ['its id', `id = 'HLD_ELSEWHERE'`],
      ])('%s never changes', async (_label, assignment) => {
        const transactionId = await pending({ holdFunds: true });
        await expect(
          runtime.$executeRawUnsafe(
            `UPDATE wallet_hold SET ${assignment} WHERE reference = $1`,
            transactionId,
          ),
        ).rejects.toThrow(HOLD_FIXED);
      });

      it.each([
        ['to another organization', `organization_id = 'ORG-ELSEWHERE'`],
        ['under another id', `id = 'WLT_ELSEWHERE'`],
      ])('and the wallet under it does not move %s', async (_label, assignment) => {
        await expect(
          runtime.$executeRawUnsafe(
            `UPDATE wallet SET ${assignment} WHERE id = $1`,
            await walletOf(stranger),
          ),
        ).rejects.toThrow(/A wallet never changes hands/);
      });

      it('and it is never deleted, by the runtime role or the owner', async () => {
        const transactionId = await pending({ holdFunds: true });
        for (const client of [runtime, owner]) {
          await expect(
            client.$executeRawUnsafe('DELETE FROM wallet_hold WHERE reference = $1', transactionId),
          ).rejects.toThrow(/A hold is never deleted/);
        }
      });
    });

    describe('a row from before the guard does not count', () => {
      const FOREIGN = [
        ['another organization’s, for this transaction', () => ({ of: stranger })],
        [
          'another organization’s, for anything else',
          () => ({ of: stranger, reference_type: 'OTHER' }),
        ],
      ] as const;
      const UNBOUND = [
        ...FOREIGN,
        [
          'claiming the payer, on another organization’s wallet',
          () => ({ of: stranger, organization_id: payer }),
        ],
        ['its own, for anything else', () => ({ reference_type: 'OTHER' })],
      ] as const;

      it.each(FOREIGN)('%s, ACTIVE, does not veto the real settlement', async (_label, row) => {
        const transactionId = await pending();
        await planted(transactionId, row());
        await settleForReal(transactionId);
        expect(await rowsOf(transactionId)).toMatchObject({ settlements: 1n, status: 'SETTLED' });
      });

      const NOT_THIS_OBLIGATIONS = [
        ...FOREIGN,
        ['its own, for anything else', () => ({ reference_type: 'OTHER' })],
        [
          'another organization’s, on the payer’s wallet',
          async () => ({ of: stranger, wallet_id: await walletOf(payer) }),
        ],
      ] as const;

      /** PENDING_SETTLEMENT with nothing recorded, as a resolved dispute leaves it. */
      const unauthorisedPending = async (options: Parameters<typeof pending>[0] = {}) => {
        const transactionId = await pending({ ...options, authorised: false });
        await runtime.$executeRawUnsafe(
          `UPDATE "transaction" SET status = 'PENDING_SETTLEMENT' WHERE id = $1`,
          transactionId,
        );
        return transactionId;
      };

      const holdsOf = (transactionId: string) =>
        owner.$queryRawUnsafe<{ id: string; status: string }[]>(
          `SELECT id, status::text AS status FROM wallet_hold WHERE reference = $1`,
          transactionId,
        );

      const journalsOf = async (transactionId: string) => {
        const rows = await owner.$queryRawUnsafe<{ type: string }[]>(
          `SELECT journal_type::text AS type FROM journal WHERE transaction_id = $1`,
          transactionId,
        );
        return rows.map((row) => row.type);
      };

      const balancesOf = async (organizationId: string) => {
        const [wallet] = await owner.$queryRawUnsafe<{ available: bigint; pending: bigint }[]>(
          `SELECT available_balance_minor AS available, pending_balance_minor AS pending
             FROM wallet WHERE organization_id = $1 AND currency = 'IRR'`,
          organizationId,
        );
        return wallet!;
      };

      const refundByPayee = (transactionId: string) =>
        asActor({ organizationId: chargedPayee }, () =>
          wiring.transactions.refund(transactionId, 'itest'),
        );

      /** The row a refund hold answers to, in this file's amount. */
      const capturedIntent = async () => {
        const reference = `PAY_${ulid()}`;
        const transactionId = `TOP_${ulid()}`;
        // Captured on a transaction this file does not record: planted (#1017 r1 F1).
        await plantPaymentIntent(
          `INSERT INTO payment_intent (id, organization_id, wallet_id, transaction_id, amount_minor,
                                       currency, provider, idempotency_key, correlation_id, created_by)
           VALUES ($1, $2, $3, $4, $5, 'IRR', 'itest', $1, 'itest', 'itest')`,
          reference,
          payer,
          walletId,
          transactionId,
          GROSS,
        );
        return { reference, transactionId };
      };

      const placeHoldFor = (
        reference: string,
        referenceType: HoldPurpose,
        transactionId = reference,
      ) =>
        asActor({ organizationId: payer }, () =>
          wiring.prisma.transaction(async (tx) => {
            const [locked] = await wiring.walletRepository.lock(tx, [walletId]);
            return wiring.wallets.placeHold(tx, {
              wallet: locked!,
              amountMinor: GROSS,
              reference,
              referenceType,
              transactionId,
              placedBy: 'itest',
            });
          }),
        );

      let walletId: string;
      beforeAll(async () => {
        walletId = await walletOf(payer);
      });

      describe.each(NOT_THIS_OBLIGATIONS)('%s, ACTIVE', (_label, row) => {
        // The reviewer's probe: `repository.fundsHeld=1, transaction_holds=0`.
        it('is not funds held, as `transaction_holds` says', async () => {
          const transactionId = await unauthorisedPending();
          await planted(transactionId, await row());
          const locked = await wiring.prisma.transaction((tx) =>
            wiring.transactionRepository.lockForUpdate(tx, transactionId),
          );
          expect(locked).toMatchObject({ fundsHeld: false, settlementAuthorised: false });
        });

        // `assertSettlementReady=INVALID_STATE_TRANSITION`: a valid settlement was vetoed.
        it('vetoes no settlement, and is left as it is', async () => {
          const transactionId = await unauthorisedPending();
          const hold = await planted(transactionId, await row());
          const before = await balancesOf(payer);
          await settleForReal(transactionId);
          expect(await rowsOf(transactionId)).toMatchObject({ settlements: 1n, status: 'SETTLED' });
          expect(await holdsOf(transactionId)).toEqual([{ id: hold, status: 'ACTIVE' }]);
          expect((await balancesOf(payer)).available).toBe(before.available - GROSS);
          expect((await balancesOf(payer)).pending).toBe(before.pending);
        });

        // `resolveDispute target=HELD`, which the database then refused.
        it('sends no resolved dispute back to HELD', async () => {
          const transactionId = await unauthorisedPending({ line: false });
          await planted(transactionId, await row());
          // Only the signed owner can dispute an order. The rejected direct call must not move it.
          await expect(
            asActor({ organizationId: payer }, () =>
              wiring.transactions.dispute(transactionId, { reason: 'itest' }),
            ),
          ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION', status: 422 });
          expect(await rowsOf(transactionId)).toMatchObject({
            settlements: 0n,
            status: 'PENDING_SETTLEMENT',
          });
          const disputed = await asOrderOwner(() =>
            wiring.transactions.dispute(transactionId, { reason: 'itest' }),
          );
          const resolved = await asOrderOwner(() =>
            wiring.transactions.resolveDispute(transactionId, {
              resolution: 'itest',
              disputeId: disputed.disputeId!,
            }),
          );
          expect(resolved.status).toBe('PENDING_SETTLEMENT');
        });

        // `refund selected OTHER hold: FUNDS_REFUNDED, ESCROW -> WALLET, 100`.
        it('builds no refund journal, and moves nothing of its owner’s', async () => {
          const transactionId = await unauthorisedPending();
          const hold = await planted(transactionId, await row());
          const before = await balancesOf(payer);
          const refunded = await refundByPayee(transactionId);
          expect(refunded.status).toBe('REFUNDED');
          expect(await journalsOf(transactionId)).toEqual([]);
          expect(await holdsOf(transactionId)).toEqual([{ id: hold, status: 'ACTIVE' }]);
          expect(await balancesOf(payer)).toEqual(before);
        });
      });

      describe.each([
        ['another organization’s', () => ({ of: stranger })],
        ['its own for anything else', () => ({ reference_type: 'OTHER' })],
      ] as const)('the real hold, beside %s', (_label, row) => {
        it('only the real one is settled', async () => {
          const transactionId = await pending({ holdFunds: true });
          const beside = await planted(transactionId, row());
          await settleForReal(transactionId);
          const holds = await holdsOf(transactionId);
          expect(holds).toHaveLength(2);
          expect(holds.find((hold) => hold.id === beside)?.status).toBe('ACTIVE');
          expect(holds.find((hold) => hold.id !== beside)?.status).toBe('RELEASED');
        });

        it('only the real one is refunded', async () => {
          const transactionId = await pending({ holdFunds: true, authorised: false });
          const beside = await planted(transactionId, row());
          const before = await balancesOf(payer);
          await refundByPayee(transactionId);
          const holds = await holdsOf(transactionId);
          expect(holds.find((hold) => hold.id === beside)?.status).toBe('ACTIVE');
          expect(holds.find((hold) => hold.id !== beside)?.status).toBe('REFUNDED');
          expect((await balancesOf(payer)).available).toBe(before.available + GROSS);
        });
      });

      it('its own, on another wallet of the payer: refused, no escrow stranded', async () => {
        const other = await asActor({ organizationId: payer }, () =>
          wiring.wallets.getOrOpen('USD'),
        );
        const transactionId = await unauthorisedPending();
        const hold = await planted(transactionId, { wallet_id: other.id, currency: 'USD' });
        await expect(refundByPayee(transactionId)).rejects.toMatchObject({
          code: 'BUSINESS_RULE_VIOLATION',
          message: expect.stringMatching(/not on this transaction’s wallet/),
        });
        expect(await rowsOf(transactionId)).toMatchObject({ status: 'PENDING_SETTLEMENT' });
        expect(await holdsOf(transactionId)).toEqual([{ id: hold, status: 'ACTIVE' }]);
      });

      describe('the reader of one obligation’s hold', () => {
        const read = (key: {
          walletId: string;
          organizationId: string;
          reference: string;
          referenceType: HoldPurpose;
        }) => wiring.prisma.transaction((tx) => wiring.walletRepository.findActiveHold(tx, key));

        // The reviewer's probe: `findActiveHold for transaction T selected: OTHER`.
        it('does not select a hold for anything else', async () => {
          const reference = `TXN_${ulid()}`;
          await planted(reference, { reference_type: 'OTHER' });
          await expect(
            read({ walletId, organizationId: payer, reference, referenceType: 'TRANSACTION' }),
          ).resolves.toBeNull();
        });

        it('does not take a transaction’s hold for a payment refund’s', async () => {
          const reference = `PIN_${ulid()}`;
          await planted(reference, {});
          await expect(
            read({ walletId, organizationId: payer, reference, referenceType: 'PAYMENT_REFUND' }),
          ).resolves.toBeNull();
        });

        it.each([
          ['another organization’s, on this wallet', 'TRANSACTION'],
          ['another organization’s, on this wallet, for a payment refund', 'PAYMENT_REFUND'],
        ] as const)('does not select a hold %s', async (_label, referenceType) => {
          const reference = `REF_${ulid()}`;
          await planted(reference, {
            of: stranger,
            wallet_id: walletId,
            reference_type: referenceType,
          });
          await expect(
            read({ walletId, organizationId: payer, reference, referenceType }),
          ).resolves.toBeNull();
        });

        it('does not select one claiming the organization on another’s wallet', async () => {
          const reference = `REF_${ulid()}`;
          await planted(reference, { of: stranger, organization_id: payer });
          await expect(
            read({
              walletId: await walletOf(stranger),
              organizationId: payer,
              reference,
              referenceType: 'TRANSACTION',
            }),
          ).resolves.toBeNull();
        });

        it('selects the obligation’s own', async () => {
          const reference = `REF_${ulid()}`;
          const own = await planted(reference, { reference_type: 'PAYMENT_REFUND' });
          await expect(
            read({ walletId, organizationId: payer, reference, referenceType: 'PAYMENT_REFUND' }),
          ).resolves.toMatchObject({ id: own });
        });
      });

      describe('a hold placed beside one that is not this obligation’s', () => {
        const liveHolds = (reference: string) =>
          owner.$queryRawUnsafe<{ id: string; purpose: string }[]>(
            `SELECT id, reference_type AS purpose FROM wallet_hold
              WHERE reference = $1 AND status = 'ACTIVE'`,
            reference,
          );

        // The reviewer's probe: `{"replayed":true,"holdId":"H","actualPurpose":"OTHER"}`.
        it.each([
          ['its own, for anything else', { reference_type: 'OTHER' }],
          ['its own, for a payment refund', { reference_type: 'PAYMENT_REFUND' }],
          ['another organization’s, for a transaction', { of: stranger }],
        ] as const)(
          'a transaction’s over %s: placed, no replay, neither vetoed',
          async (_l, row) => {
            const transactionId = await pending();
            const other = await planted(transactionId, { ...row, wallet_id: walletId });
            const before = await balancesOf(payer);
            const placed = await placeHoldFor(transactionId, 'TRANSACTION');
            expect(placed.replayed).toBe(false);
            expect(placed.holdId).not.toBe(other);
            expect((await liveHolds(transactionId)).map((hold) => hold.id).sort()).toEqual(
              [other, placed.holdId].sort(),
            );
            expect((await balancesOf(payer)).available).toBe(before.available - GROSS);
          },
        );

        it.each([
          ['its own, for a transaction', {}],
          [
            'another organization’s, for a payment refund',
            { of: stranger, reference_type: 'PAYMENT_REFUND' },
          ],
        ] as const)('a payment refund’s over %s: placed, no replay', async (_l, row) => {
          // A real intent's top-up: a refund hold of no intent is refused at commit (FU-182).
          const { reference, transactionId } = await capturedIntent();
          const other = await planted(reference, { ...row, wallet_id: walletId });
          const placed = await placeHoldFor(reference, 'PAYMENT_REFUND', transactionId);
          expect(placed.replayed).toBe(false);
          expect(placed.holdId).not.toBe(other);
        });

        it('its own, for the same purpose and amount, is still a replay', async () => {
          // A refund hold is funded for a real intent's top-up (`wallet_hold_funded`).
          const { reference, transactionId } = await capturedIntent();
          const own = await placeHoldFor(reference, 'PAYMENT_REFUND', transactionId);
          expect(own.replayed).toBe(false);
          await expect(
            placeHoldFor(reference, 'PAYMENT_REFUND', transactionId),
          ).resolves.toMatchObject({
            holdId: own.holdId,
            replayed: true,
          });
        });

        it('one obligation still has one live hold', async () => {
          const reference = `REF_${ulid()}`;
          await planted(reference, { reference_type: 'PAYMENT_REFUND' });
          await expect(planted(reference, { reference_type: 'PAYMENT_REFUND' })).rejects.toThrow(
            /23505/,
          );
        });
      });

      describe('a refund told a hold that is not what it refunds', () => {
        const refundOf = (holdId: string, transactionId: string) =>
          asActor({ organizationId: payer }, () =>
            wiring.prisma.transaction(async (tx) => {
              const [locked] = await wiring.walletRepository.lock(tx, [walletId]);
              return wiring.wallets.refundHold(tx, {
                wallet: locked!,
                holdId,
                referenceType: 'TRANSACTION',
                transactionId,
                grossAmountMinor: GROSS,
                note: 'itest',
                resolvedBy: 'itest',
              });
            }),
          );

        it.each([
          ['of another purpose', () => ({ reference_type: 'OTHER' }), 'INTERNAL_ERROR'],
          [
            'of another organization, on this wallet',
            () => ({ of: stranger, wallet_id: walletId }),
            'NOT_FOUND',
          ],
          ['on another wallet', () => ({ of: stranger }), 'NOT_FOUND'],
          [
            'claiming this organization, on another wallet',
            () => ({ of: stranger, organization_id: payer }),
            'INTERNAL_ERROR',
          ],
        ] as const)('%s: refused, and nothing is built', async (_label, row, code) => {
          const reference = `REF_${ulid()}`;
          const hold = await planted(reference, row());
          const before = await balancesOf(payer);
          await expect(refundOf(hold, reference)).rejects.toMatchObject({
            code,
          });
          expect(await holdsOf(reference)).toEqual([{ id: hold, status: 'ACTIVE' }]);
          expect(await balancesOf(payer)).toEqual(before);
        });
      });

      it.each(UNBOUND)('%s, ACTIVE, is no hold left active', async (_label, row) => {
        const transactionId = await pending();
        await planted(transactionId, row());
        await write(transactionId);
        expect(await rowsOf(transactionId)).toMatchObject({ settlements: 1n, status: 'SETTLED' });
      });

      it.each(UNBOUND)(
        '%s, RELEASED by this journal, is not the hold escrow was released from',
        async (_label, row) => {
          const transactionId = await pending();
          const journalId = `JRN_${ulid()}`;
          await planted(transactionId, {
            ...row(),
            status: 'RELEASED',
            resolved_journal_id: journalId,
            resolved_at: new Date(),
          });
          await refused(
            transactionId,
            {
              journal: { id: journalId },
              legs: (from) => [
                {
                  accountId: from.payerEscrow,
                  organizationId: payer,
                  direction: 'DEBIT',
                  amount: GROSS,
                },
                ...walletLegs(from).slice(1),
              ],
            },
            HOLD,
          );
        },
      );

      it.each(UNBOUND)(
        '%s, is no held funds a settlement needs authority for',
        async (_label, row) => {
          const transactionId = await pending({ authorised: false });
          await runtime.$executeRawUnsafe(
            `UPDATE "transaction" SET status = 'PENDING_SETTLEMENT' WHERE id = $1`,
            transactionId,
          );
          await planted(transactionId, row());
          await write(transactionId);
          expect(await rowsOf(transactionId)).toMatchObject({ settlements: 1n, status: 'SETTLED' });
        },
      );

      it.each([FOREIGN[0], UNBOUND[2]])(
        '%s, is not released on the authority of the transaction it names',
        async (_label, row) => {
          // The payer's real hold stands beside it: being one of this transaction's is the point.
          const transactionId = await pending({ holdFunds: true });
          const id = await planted(transactionId, row());
          await expect(
            runtime.$executeRawUnsafe(
              `UPDATE wallet_hold SET status = 'RELEASED', resolved_journal_id = 'JRN_X', resolved_at = now(),
                                      resolved_by = 'itest'
                WHERE id = $1`,
              id,
            ),
          ).rejects.toThrow(/released to the payee only/);
        },
      );

      it.each(UNBOUND)('%s, does not send a resolved dispute back to HELD', async (_label, row) => {
        const transactionId = await pending({ authorised: false });
        await planted(transactionId, row());
        await runtime.$executeRawUnsafe(
          `UPDATE "transaction" SET status = 'DISPUTED', disputed_at = now(), dispute_reason = 'itest'
              WHERE id = $1`,
          transactionId,
        );
        await runtime.$executeRawUnsafe(
          `UPDATE "transaction" SET status = 'PENDING_SETTLEMENT', dispute_resolved_at = now()
              WHERE id = $1`,
          transactionId,
        );
        expect(await rowsOf(transactionId)).toMatchObject({ status: 'PENDING_SETTLEMENT' });
      });
    });

    it('the payer’s own hold still counts everywhere: the control', async () => {
      const held = await pending({ holdFunds: true, authorised: false });
      await expect(
        runtime.$executeRawUnsafe(
          `UPDATE wallet_hold SET status = 'RELEASED', resolved_journal_id = 'JRN_X', resolved_at = now(),
                                  resolved_by = 'itest'
            WHERE reference = $1`,
          held,
        ),
      ).rejects.toThrow(/released to the payee only/);
      await expect(
        runtime.$executeRawUnsafe(
          `UPDATE "transaction" SET status = 'PENDING_SETTLEMENT' WHERE id = $1`,
          held,
        ),
      ).resolves.toBeDefined();
      await expect(write(held)).rejects.toThrow(/settles only once its settlement is authorised/);
    });

    it('and it still sends a resolved dispute back to HELD: the control', async () => {
      const held = await pending({ holdFunds: true, authorised: false });
      await runtime.$executeRawUnsafe(
        `UPDATE "transaction" SET status = 'DISPUTED', disputed_at = now(), dispute_reason = 'itest'
          WHERE id = $1`,
        held,
      );
      await expect(
        runtime.$executeRawUnsafe(
          `UPDATE "transaction" SET status = 'PENDING_SETTLEMENT', dispute_resolved_at = now()
            WHERE id = $1`,
          held,
        ),
      ).rejects.toThrow(/where its settlement authority stands/);
    });
  });

  describe('what the migration found stays out of a reversal', () => {
    const frozen = /fixed by its migration/;

    const FROZEN = 'trg_settlement_creation_quarantine_frozen';

    const quarantined = (transactionId: string, table: string, rowId: string) =>
      lifted('settlement_creation_quarantine', FROZEN, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO settlement_creation_quarantine (source_table, row_id, transaction_id, reason)
           VALUES ($1, $2, $3, 'LEGS_DISAGREE')`,
          table,
          rowId,
          transactionId,
        ),
      );

    const unquarantined = (transactionId: string) =>
      lifted('settlement_creation_quarantine', FROZEN, (tx) =>
        tx.$executeRawUnsafe(
          'DELETE FROM settlement_creation_quarantine WHERE transaction_id = $1',
          transactionId,
        ),
      );

    const openCase = (transactionId: string, settlementId: string, caseId = `SRV_${ulid()}`) =>
      owner.$executeRawUnsafe(
        `INSERT INTO settlement_reversal (id, organization_id, transaction_id, settlement_id, source_type, source_reference)
         VALUES ($1, $2, $3, $4, 'MANUAL', $5)`,
        caseId,
        payer,
        transactionId,
        settlementId,
        `RTR_${ulid()}`,
      );

    const settledHere = async () => {
      const transactionId = await pending();
      const result = await settleForReal(transactionId);
      return { transactionId, settlementId: result.settlementId };
    };

    it.each(['settlement', 'commission'])(
      'a case does not open on a quarantined %s',
      async (table) => {
        const { transactionId, settlementId } = await settledHere();
        await quarantined(transactionId, table, settlementId);
        try {
          await expect(openCase(transactionId, settlementId)).rejects.toThrow(
            /could not be proven/,
          );
        } finally {
          await unquarantined(transactionId);
        }
      },
    );

    it('a case already open only ends in a rejection; the rejection itself still goes through', async () => {
      const { transactionId, settlementId } = await settledHere();
      const caseId = `SRV_${ulid()}`;
      await openCase(transactionId, settlementId, caseId);
      await quarantined(transactionId, 'settlement', settlementId);
      try {
        await expect(
          runtime.$executeRawUnsafe(
            `UPDATE settlement_reversal
                SET status = 'PROPOSED', version = version + 1, gross_minor = 1, commission_minor = 0, net_minor = 1,
                    reason = 'the goods came back', evidence_reference = 'TICKET-1', proposed_by = 'a',
                    proposed_by_issuer = 'i', proposed_by_subject = 's', proposed_at = now()
              WHERE id = $1`,
            caseId,
          ),
        ).rejects.toThrow(/could not be proven/);
        await runtime.$executeRawUnsafe(
          `UPDATE settlement_reversal
              SET status = 'REJECTED', version = version + 1, rejected_by = 'r', rejected_by_issuer = 'i',
                  rejected_by_subject = 'q', rejected_at = now(), rejection_reason = 'nothing to reverse'
            WHERE id = $1`,
          caseId,
        );
      } finally {
        await unquarantined(transactionId);
        await lifted('settlement_reversal', 'trg_settlement_reversal_no_delete', (tx) =>
          tx.$executeRawUnsafe('DELETE FROM settlement_reversal WHERE id = $1', caseId),
        );
      }
    });

    it('the quarantine is frozen, whoever asks', async () => {
      const row = `('settlement', 'STL_X', 'TXN_X', 'LEGS_DISAGREE')`;
      const insert = `INSERT INTO settlement_creation_quarantine (source_table, row_id, transaction_id, reason) VALUES ${row}`;
      await expect(runtime.$executeRawUnsafe(insert)).rejects.toThrow(frozen);
      await expect(owner.$executeRawUnsafe(insert)).rejects.toThrow(frozen);
      await expect(
        // ISOLATION-ALLOW-UNBOUNDED: refused by the trigger under test, and the table is this migration's own.
        owner.$executeRawUnsafe('TRUNCATE settlement_creation_quarantine'),
      ).rejects.toThrow(frozen);
    });

    it('a commission table is not emptied, which its row-level guard never answered', async () => {
      await expect(
        // ISOLATION-ALLOW-UNBOUNDED: refused by the trigger under test, in a transaction rolled back below.
        owner.$transaction(async (tx) => {
          await tx.$executeRawUnsafe('TRUNCATE commission');
          throw new Error('rolled back: it was not refused');
        }),
      ).rejects.toThrow(/append-only/);
    });
  });
});
