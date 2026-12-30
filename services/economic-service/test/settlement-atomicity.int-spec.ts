import { createSystemContext, runUnscoped, runWithContext } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { ECONOMIC_EVENTS } from '../src/events/events';
import { PrismaClient } from '../src/generated/prisma';
import { HOLD_NOT_FUNDED } from '../src/wallet/wallet.service';
import {
  asActor,
  cleanup,
  fundWallet,
  newPrisma,
  ORDER_HOLD_DEADLINE,
  ownerDatabaseUrl,
  PLATFORM_ORGANIZATION_ID,
  readBalances,
  tenants,
  wire,
  type Wiring,
} from './helpers';
import type { PrismaService } from '../src/prisma/prisma.service';

/**
 * Settlement atomicity (ADR-031, docs/08 § 8.6, docs/10 § 10.10).
 *
 * The claim being tested is the one that lets this platform have **no
 * automatic financial compensation**:
 *
 * > If any step of a settlement throws, none of them happened.
 *
 * That is what makes "the funds stay held and a human decides" a safe policy
 * rather than a reckless one — there is nothing half-done to compensate for.
 *
 * The failure is injected *after* the journal is posted and the wallets are
 * recomputed, which is the only interesting place: a failure before anything
 * moved proves nothing.
 */
describe('settlement atomicity (real database)', () => {
  let prisma: PrismaService;
  let wiring: Wiring;
  const org = tenants();

  beforeAll(async () => {
    prisma = newPrisma();
    wiring = wire(prisma);

    // The payee's wallet is opened up front, with no balance.
    //
    // Not incidental: `settle` opens a counterparty wallet inside its own
    // transaction, so a settlement that rolls back leaves the payee with no
    // wallet at all — correct behaviour, and it would make "compare the payee
    // balance before and after" impossible to write. Opening it first is what
    // lets the assertion below be about money rather than about existence.
    await fundWallet(wiring, org.b, 0n);
  });

  afterAll(async () => {
    await cleanup(prisma, [org.a, org.b, org.c]);
    await prisma.stop();
  });

  /** A held, authorised transaction ready to settle. */
  async function readyToSettle(payer: string, amountMinor: string, payee = org.b) {
    await fundWallet(wiring, payer, BigInt(amountMinor));

    const orderId = 'ORD_' + ulid();
    const transaction = await runWithContext(
      createSystemContext({
        organizationId: payer,
        callerService: 'marketplace-service',
        correlationId: ulid(),
      }),
      () =>
        wiring.transactions.create({
          transactionType: 'MARKETPLACE_ORDER',
          sourceType: 'ORDER',
          sourceReference: orderId,
          idempotencyKey: 'order:' + orderId + ':create',
          businessLine: 'PARTS',
          counterpartyOrganizationId: payee,
          grossAmountMinor: amountMinor,
          currency: 'IRR',
          holdFunds: true,
          holdNotAfter: ORDER_HOLD_DEADLINE,
        }),
    );
    await asActor({ organizationId: payer }, () =>
      wiring.transactions.authoriseSettlement(transaction.id),
    );
    return transaction;
  }

  async function walletId(organizationId: string): Promise<string> {
    const wallet = await runUnscoped('the atomicity audit reads both counterparties', () =>
      prisma.client.wallet.findUnique({
        where: { organizationId_currency: { organizationId, currency: 'IRR' } },
      }),
    );
    if (!wallet) throw new Error(`no wallet for ${organizationId}`);
    return wallet.id;
  }

  it('leaves no journal, no balance change and no commission when a late step fails', async () => {
    const payer = `${org.a}-ATOMIC`;
    const transaction = await readyToSettle(payer, '3000000');

    const payerWallet = await walletId(payer);
    const payeeWallet = await walletId(org.b);
    const payerBefore = await readBalances(prisma, payerWallet);
    const payeeBefore = await readBalances(prisma, payeeWallet);

    // Fail *after* the journal has been written and both balances recomputed.
    // Everything up to that point has already touched the database inside the
    // transaction, so a rollback is the only thing that can undo it.
    const record = jest
      .spyOn(wiring.commissions, 'record')
      .mockRejectedValueOnce(new Error('injected failure after the journal was posted'));

    await expect(
      asActor({ organizationId: payer }, () =>
        wiring.settlements.settle(transaction.id, 'USR-ITEST'),
      ),
    ).rejects.toThrow('injected failure');

    record.mockRestore();

    // Nothing moved.
    expect(await readBalances(prisma, payerWallet)).toEqual(payerBefore);
    expect(await readBalances(prisma, payeeWallet)).toEqual(payeeBefore);

    // No journal.
    const journals = await runUnscoped('the atomicity audit counts journals per transaction', () =>
      prisma.client.journal.findMany({
        where: { transactionId: transaction.id, journalType: 'SETTLEMENT' },
      }),
    );
    expect(journals).toEqual([]);

    // No commission, and no settlement record.
    const commission = await runUnscoped('the atomicity audit reads the payee commission', () =>
      prisma.client.commission.findUnique({ where: { transactionId: transaction.id } }),
    );
    expect(commission).toBeNull();

    const settlement = await runUnscoped('the atomicity audit reads the settlement', () =>
      prisma.client.settlement.findUnique({ where: { transactionId: transaction.id } }),
    );
    expect(settlement).toBeNull();

    await cleanup(prisma, [payer]);
  });

  it('leaves the funds held rather than refunding them automatically', async () => {
    // docs/08 § 8.6 and docs/10 § 10.10: no automatic compensation after a
    // failed settlement. Returning money in response to an undiagnosed failure
    // is a larger risk than the failure.
    const payer = `${org.a}-HELD`;
    const transaction = await readyToSettle(payer, '2000000');

    const record = jest
      .spyOn(wiring.commissions, 'record')
      .mockRejectedValueOnce(new Error('injected failure'));

    await expect(
      asActor({ organizationId: payer }, () =>
        wiring.settlements.settle(transaction.id, 'USR-ITEST'),
      ),
    ).rejects.toThrow('injected failure');

    record.mockRestore();

    const balances = await readBalances(prisma, await walletId(payer));
    expect(balances.pending).toBe(2_000_000n);
    expect(balances.available).toBe(0n);

    const hold = await runUnscoped('the atomicity audit reads the hold', () =>
      prisma.client.walletHold.findFirst({ where: { reference: transaction.id } }),
    );
    expect(hold?.status).toBe('ACTIVE');

    await cleanup(prisma, [payer]);
  });

  it('leaves the transaction settleable, so a retry works once the fault is fixed', async () => {
    const payer = `${org.a}-RETRY`;
    const transaction = await readyToSettle(payer, '1500000');

    const record = jest
      .spyOn(wiring.commissions, 'record')
      .mockRejectedValueOnce(new Error('transient failure'));

    await expect(
      asActor({ organizationId: payer }, () =>
        wiring.settlements.settle(transaction.id, 'USR-ITEST'),
      ),
    ).rejects.toThrow('transient failure');

    record.mockRestore();

    // Still PENDING_SETTLEMENT — the status change is part of the same
    // transaction, so a failed attempt does not consume the transaction.
    const after = await asActor({ organizationId: payer }, () =>
      wiring.transactions.get(transaction.id),
    );
    expect(after.status).toBe('PENDING_SETTLEMENT');

    const settlement = await asActor({ organizationId: payer }, () =>
      wiring.settlements.settle(transaction.id, 'USR-ITEST'),
    );
    expect(settlement.settlementId).toBeTruthy();

    await cleanup(prisma, [payer]);
  });

  async function escrowScenario(payer: string, payee: string, transactionId: string) {
    const payerWallet = await walletId(payer);
    const settle = () =>
      asActor({ organizationId: payer }, () =>
        wiring.settlements.settle(transactionId, 'USR-ITEST'),
      );
    const balances = (organizationId: string) =>
      asActor({ organizationId }, () =>
        prisma.client.wallet.findFirstOrThrow({
          where: { organizationId, currency: 'IRR' },
          select: {
            id: true,
            availableBalanceMinor: true,
            pendingBalanceMinor: true,
            ledgerBalanceMinor: true,
          },
        }),
      );
    const snapshot = () =>
      asActor({ organizationId: payer }, async () => ({
        payer: await balances(payer),
        payee: await balances(payee),
        transaction: await prisma.client.transaction.findFirstOrThrow({
          where: { organizationId: payer, id: transactionId },
          select: { status: true },
        }),
        hold: await prisma.client.walletHold.findFirstOrThrow({
          where: {
            organizationId: payer,
            walletId: payerWallet,
            referenceType: 'TRANSACTION',
            reference: transactionId,
          },
          select: { id: true, status: true, resolvedJournalId: true },
        }),
        journals: await prisma.client.journal.count({ where: { organizationId: payer } }),
        settlements: await prisma.client.settlement.count({
          where: { organizationId: payer, transactionId },
        }),
        commissions: await asActor({ organizationId: payee }, () =>
          prisma.client.commission.findMany({
            where: { organizationId: payee, transactionId },
            select: { amountMinor: true, journalId: true, ruleId: true },
          }),
        ),
        events: await runUnscoped(
          'compare the two parties’ outboxes across an attempted settlement',
          () =>
            prisma.client.outboxMessage.findMany({
              where: { organizationId: { in: [payer, payee] } },
              select: { id: true, eventName: true, aggregateId: true },
              orderBy: { id: 'asc' },
            }),
        ),
      }));

    const before = await snapshot();
    expect(before.transaction.status).toBe('PENDING_SETTLEMENT');
    expect(before.hold.status).toBe('ACTIVE');
    expect(before.settlements).toBe(0);
    expect(before.commissions).toEqual([]);
    return { before, settle, snapshot };
  }

  it('keeps escrow intact on a lookup miss, currency mismatch or unproven funding and settles once', async () => {
    const payer = `${org.a}-ESCROW`;
    const gross = 1_000_000n;
    const transaction = await readyToSettle(payer, gross.toString());
    const { walletId: payerWallet } = await fundWallet(wiring, payer, 2n * gross);
    const scenario = await escrowScenario(payer, org.b, transaction.id);
    const { before, settle, snapshot } = scenario;
    expect(before.payer).toMatchObject({
      id: payerWallet,
      availableBalanceMinor: 2n * gross,
      pendingBalanceMinor: gross,
    });

    const held = await asActor({ organizationId: payer }, () =>
      prisma.client.walletHold.findFirstOrThrow({
        where: { organizationId: payer, id: before.hold.id },
      }),
    );
    expect(held.amountMinor).toBe(gross);
    expect(held.currency).toBe('IRR');

    // Vary only the locked payer wallet lookup. The funded hold and journal stay intact.
    const lookup = jest
      .spyOn(wiring.walletRepository, 'findActiveHold')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...held, currency: 'USD' })
      .mockResolvedValueOnce({ ...held, id: `${held.id}-missing` });
    try {
      await expect(settle()).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        message: 'The held funds are not on this transaction’s wallet',
      });
      expect(await snapshot()).toEqual(before);
      await expect(settle()).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        message: 'The held currency does not match the transaction currency',
      });
      expect(await snapshot()).toEqual(before);
      // Matching terms and sufficient escrow cannot fund a different hold ID.
      await expect(settle()).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        message: HOLD_NOT_FUNDED,
      });
    } finally {
      lookup.mockRestore();
    }
    expect(await snapshot()).toEqual(before);
    await expectSettlesOnce(scenario, gross);
    await cleanup(prisma, [payer]);
  });

  async function expectSettlesOnce(
    { before, settle, snapshot }: Awaited<ReturnType<typeof escrowScenario>>,
    gross: bigint,
  ) {
    const result = await settle();
    const after = await snapshot();
    expect(after.transaction.status).toBe('SETTLED');
    expect(after.payer).toEqual({
      ...before.payer,
      ledgerBalanceMinor: before.payer.ledgerBalanceMinor - gross,
      pendingBalanceMinor: 0n,
    });
    expect(after.payee).toEqual({
      ...before.payee,
      ledgerBalanceMinor: before.payee.ledgerBalanceMinor + result.netAmountMinor,
      availableBalanceMinor: before.payee.availableBalanceMinor + result.netAmountMinor,
    });
    expect(after.hold).toEqual({
      id: before.hold.id,
      status: 'RELEASED',
      resolvedJournalId: result.journalId,
    });
    expect(after.journals).toBe(before.journals + 1);
    expect(after.settlements).toBe(1);
    expect(after.commissions).toHaveLength(1);
    expect(
      after.events.filter(
        (event) =>
          event.aggregateId === before.hold.id &&
          event.eventName === ECONOMIC_EVENTS.FUNDS_RELEASED,
      ),
    ).toHaveLength(1);
    expect(after.events.filter((event) => event.aggregateId === result.settlementId)).toEqual([
      expect.objectContaining({ eventName: ECONOMIC_EVENTS.SETTLEMENT_COMPLETED }),
    ]);

    await expect(settle()).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });
    expect(await snapshot()).toEqual(after);
    return { result, after };
  }

  it('rolls back a balanced but misallocated credit and posts the correct three legs exactly once', async () => {
    const payer = `${org.a}-CREDITS`;
    const payee = `${org.b}-CREDITS`;
    const gross = 4_000_000n;
    const commission = 100_000n;
    const net = gross - commission;
    await fundWallet(wiring, payee, 0n);
    const rule = await asActor({ organizationId: payer, roles: ['SYSTEM_ADMIN'] }, () =>
      wiring.commissions.createRule({
        organizationId: payee,
        businessLine: 'PARTS',
        transactionType: 'MARKETPLACE_ORDER',
        rateBasisPoints: 250,
        status: 'ACTIVE',
        label: 'itest',
      }),
    );
    const transaction = await readyToSettle(payer, gross.toString(), payee);
    const scenario = await escrowScenario(payer, payee, transaction.id);
    const { before, settle, snapshot } = scenario;
    expect(before.payer.pendingBalanceMinor).toBe(gross);
    expect(before.hold.resolvedJournalId).toBeNull();

    // Shift one rial before posting. The real ledger still balances and no posted entry changes.
    const post = wiring.ledger.post.bind(wiring.ledger);
    const altered = jest
      .spyOn(wiring.ledger, 'post')
      .mockImplementationOnce((tx, draft, actor, books) =>
        post(
          tx,
          {
            ...draft,
            entries: draft.entries.map((entry) =>
              entry.direction === 'CREDIT'
                ? {
                    ...entry,
                    amountMinor: entry.amountMinor + (entry.organizationId === payee ? -1n : 1n),
                  }
                : entry,
            ),
          },
          actor,
          books,
        ),
      );
    const release = jest.spyOn(wiring.wallets, 'markHoldReleased');
    try {
      await expect(settle()).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Inconsistent settlement journal',
      });
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      release.mockRestore();
      altered.mockRestore();
    }
    expect(await snapshot()).toEqual(before);

    const { result, after } = await expectSettlesOnce(scenario, gross);
    expect(result).toMatchObject({
      grossAmountMinor: gross,
      netAmountMinor: net,
      commissionAmountMinor: commission,
    });
    expect(after.commissions).toEqual([
      { amountMinor: commission, journalId: result.journalId, ruleId: rule.id },
    ]);
    const journal = await runUnscoped(
      'inspect the payer, payee and platform legs of this settlement',
      () =>
        prisma.client.journal.findFirstOrThrow({
          where: {
            organizationId: payer,
            id: result.journalId,
            transactionId: transaction.id,
            journalType: 'SETTLEMENT',
          },
          select: {
            entries: {
              select: {
                organizationId: true,
                direction: true,
                amountMinor: true,
                currency: true,
                account: {
                  select: {
                    organizationId: true,
                    purpose: true,
                    accountType: true,
                    currency: true,
                  },
                },
              },
            },
          },
        }),
    );
    expect(journal.entries).toHaveLength(3);
    expect(journal.entries).toEqual(
      expect.arrayContaining([
        {
          organizationId: payer,
          direction: 'DEBIT',
          amountMinor: gross,
          currency: 'IRR',
          account: {
            organizationId: payer,
            purpose: 'ESCROW',
            accountType: 'LIABILITY',
            currency: 'IRR',
          },
        },
        {
          organizationId: payee,
          direction: 'CREDIT',
          amountMinor: net,
          currency: 'IRR',
          account: {
            organizationId: payee,
            purpose: 'WALLET',
            accountType: 'LIABILITY',
            currency: 'IRR',
          },
        },
        {
          organizationId: PLATFORM_ORGANIZATION_ID,
          direction: 'CREDIT',
          amountMinor: commission,
          currency: 'IRR',
          account: {
            organizationId: PLATFORM_ORGANIZATION_ID,
            purpose: 'COMMISSION_REVENUE',
            accountType: 'REVENUE',
            currency: 'IRR',
          },
        },
      ]),
    );
    await cleanup(prisma, [payer, payee]);
  });

  it('refuses to settle when the held amount does not match the obligation', async () => {
    // A mismatch means somebody changed one of the two out of band. Settling
    // either figure would be a guess about which is right, so it is refused
    // and left for a person: a hold above or below what its journal moved, and
    // below the terms, is no funded hold of its own (`wallet_hold_funded`).
    const payer = `${org.a}-MISMATCH`;
    const transaction = await readyToSettle(payer, '1000000');

    const corrupt = `UPDATE wallet_hold SET amount_minor = 999999 WHERE reference = '${transaction.id}'`;
    await expect(
      runUnscoped('the runtime role tries to corrupt a hold', () =>
        prisma.client.$executeRawUnsafe(corrupt),
      ),
    ).rejects.toThrow(/never change/);
    // A row from before `trg_wallet_hold_terms_fixed`, and `trg_wallet_hold_funded_at_commit`
    // (FU-182): both lifted before the write, which leaves no deferred event to block the ALTER.
    const lifted = ['trg_wallet_hold_terms_fixed', 'trg_wallet_hold_funded_at_commit'];
    const owner = new PrismaClient({ datasources: { db: { url: ownerDatabaseUrl() } } });
    await owner.$transaction(async (tx) => {
      for (const trigger of lifted) {
        // ISOLATION-ALLOW-UNBOUNDED: DDL cannot carry a WHERE; bounded by this owner transaction.
        await tx.$executeRawUnsafe(`ALTER TABLE wallet_hold DISABLE TRIGGER ${trigger}`);
      }
      await tx.$executeRawUnsafe(corrupt);
      for (const trigger of lifted) {
        // ISOLATION-ALLOW-UNBOUNDED: as above.
        await tx.$executeRawUnsafe(`ALTER TABLE wallet_hold ENABLE TRIGGER ${trigger}`);
      }
    });
    await owner.$disconnect();

    await expect(
      asActor({ organizationId: payer }, () =>
        wiring.settlements.settle(transaction.id, 'USR-ITEST'),
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'INVALID_STATE_TRANSITION' }));

    await cleanup(prisma, [payer]);
  });

  it('settles an obligation that was never held, from the spendable balance', async () => {
    // The maintenance case (ADR-032): the work is done and the amount is owed,
    // so there is no escrow behind it and the payer pays from what they have.
    const payer = `${org.c}-NOHOLD`;
    await fundWallet(wiring, payer, 4_000_000n);

    const obligation = await asActor({ organizationId: payer }, () =>
      prisma.transaction((tx) =>
        wiring.transactions.recordAuthorisedObligation(tx, {
          organizationId: payer,
          counterpartyOrganizationId: org.b,
          transactionType: 'MAINTENANCE_SERVICE',
          businessLine: 'MAINTENANCE',
          grossAmountMinor: 1_200_000n,
          currency: 'IRR',
          occurredAt: new Date(),
          sourceType: 'MAINTENANCE_REQUEST',
          sourceReference: `MNT_ITEST_${Date.now()}`,
          causationId: `EVT_ITEST_${Date.now()}`,
        }),
      ),
    );

    // Recorded, and nothing moved yet — that is the whole point of ADR-032.
    const beforeSettle = await readBalances(prisma, await walletId(payer));
    expect(beforeSettle.available).toBe(4_000_000n);
    expect(beforeSettle.pending).toBe(0n);

    const settlement = await asActor({ organizationId: payer }, () =>
      wiring.settlements.settle(obligation.id, 'USR-ITEST'),
    );

    expect(settlement.netAmountMinor).toBe(1_200_000n);

    const after = await readBalances(prisma, await walletId(payer));
    expect(after.available).toBe(2_800_000n);
    expect(after.pending).toBe(0n);

    await cleanup(prisma, [payer]);
  });

  it('refuses an unheld obligation the payer cannot afford, and changes nothing', async () => {
    const payer = `${org.c}-POOR`;
    await fundWallet(wiring, payer, 100n);

    const obligation = await asActor({ organizationId: payer }, () =>
      prisma.transaction((tx) =>
        wiring.transactions.recordAuthorisedObligation(tx, {
          organizationId: payer,
          counterpartyOrganizationId: org.b,
          transactionType: 'MAINTENANCE_SERVICE',
          businessLine: 'MAINTENANCE',
          grossAmountMinor: 5_000_000n,
          currency: 'IRR',
          occurredAt: new Date(),
          sourceType: 'MAINTENANCE_REQUEST',
          sourceReference: `MNT_ITEST_POOR_${Date.now()}`,
          causationId: `EVT_ITEST_POOR_${Date.now()}`,
        }),
      ),
    );

    await expect(
      asActor({ organizationId: payer }, () =>
        wiring.settlements.settle(obligation.id, 'USR-ITEST'),
      ),
    ).rejects.toThrow(expect.objectContaining({ code: 'INSUFFICIENT_BALANCE' }));

    // The obligation survives — it is still owed, and still visible in the
    // pending-settlement queue. That is the outcome ADR-032 chose over
    // dead-lettering an approval.
    const after = await asActor({ organizationId: payer }, () =>
      wiring.transactions.get(obligation.id),
    );
    expect(after.status).toBe('PENDING_SETTLEMENT');
    expect((await readBalances(prisma, await walletId(payer))).available).toBe(100n);

    await cleanup(prisma, [payer]);
  });
});
