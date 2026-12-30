import { Inject, Injectable, Logger } from '@nestjs/common';
import { ulid } from 'ulid';
import { BUSINESS_LINES, ERROR_CODES, type BusinessLine } from '@rasta/contracts';
import { RastaError, getOrganizationId, runUnscoped } from '@rasta/nest-common';
import { withFinancialSpan } from '@rasta/observability';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { PURPOSE_TYPE } from '../ledger/accounts';
import { LedgerService } from '../ledger/ledger.service';
import { HOLD_NOT_FUNDED, WalletService } from '../wallet/wallet.service';
import { WalletRepository } from '../wallet/wallet.repository';
import {
  TransactionRepository,
  type LockedTransaction,
} from '../transaction/transaction.repository';
import type { ReplayTransaction } from '../transaction/transaction.service';
import { CommissionService } from '../commission/commission.service';
import type { CommissionDecision, CommissionOutcome } from '../commission/rule-engine';
import { assertSufficient, balancesFrom } from '../wallet/balances';
import { assertSettlementReady, nextStatus } from '../transaction/state-machine';
import { ECONOMIC_EVENTS } from '../events/events';
import { formatMinor } from '../shared/money';
import { after, resolveCursor } from '../shared/cursor';
import { databaseNow } from '../shared/database-clock';
import type { Prisma } from '../generated/prisma';
import {
  financialTransactionDuration,
  settlementFailuresTotal,
  settlementsCompletedTotal,
} from '../observability/metrics';
import { SERVICE_NAME, type EconomicEnv } from '../config/env';
import { visibleHistoryDimensions } from '../config/province-profile';
import { transactionHistoryScope } from '../shared/history';
import {
  readReturnReversal,
  type PostingReader,
  type ReversalPosting,
  type ReversalPostings,
} from './return-reversal';
import type { ReturnReversal } from './dto';
import { ENV, PAYMENT_PROVIDER } from '../tokens';
import {
  assertOrderCommand,
  type OrderDimensions,
  type ProviderMode,
} from '../transaction/order-provider';
import type { DraftEntry } from '../ledger/journal';
import type { IdempotentAnswer } from '../shared/idempotency';
import {
  recordFinancialCommand,
  reconfirmFinancialAuthority,
  settlementBooks,
  type FinancialAuthority,
  type SettlementBooks,
} from '../access/access';
import { OrganizationHierarchy } from '../organization/organization-hierarchy';

const settlementTransactionSelect = {
  id: true,
  organizationId: true,
  counterpartyOrganizationId: true,
  status: true,
  settledAt: true,
  businessLine: true,
  currency: true,
  grossAmountMinor: true,
  netAmountMinor: true,
  commissionAmountMinor: true,
  commission: {
    select: {
      organizationId: true,
      transactionId: true,
      journalId: true,
      appliedAt: true,
      currency: true,
      businessLine: true,
      grossAmountMinor: true,
      amountMinor: true,
      ruleId: true,
      outcome: true,
    },
  },
} satisfies Prisma.TransactionSelect;

type SettlementTransaction = Prisma.TransactionGetPayload<{
  select: typeof settlementTransactionSelect;
}>;

const settlementJournalSelect = {
  id: true,
  organizationId: true,
  transactionId: true,
  journalType: true,
  reversesId: true,
  postedBy: true,
  postedAt: true,
  entries: {
    select: {
      organizationId: true,
      direction: true,
      amountMinor: true,
      currency: true,
      account: {
        select: { purpose: true, accountType: true, organizationId: true, currency: true },
      },
    },
  },
} satisfies Prisma.JournalSelect;

type SettlementJournal = Prisma.JournalGetPayload<{ select: typeof settlementJournalSelect }>;
type PostingLeg = SettlementJournal['entries'][number];

function hasLeg(
  entries: readonly PostingLeg[],
  currency: string,
  direction: 'DEBIT' | 'CREDIT',
  purpose: 'ESCROW' | 'WALLET' | 'COMMISSION_REVENUE',
  owner: string,
  amount: bigint,
): boolean {
  return entries.some(
    (entry) =>
      entry.direction === direction &&
      entry.account?.purpose === purpose &&
      entry.account.accountType === PURPOSE_TYPE[purpose] &&
      entry.account.organizationId === owner &&
      entry.account.currency === currency &&
      entry.organizationId === owner &&
      entry.amountMinor === amount &&
      entry.currency === currency,
  );
}

const settlementHoldSelect = {
  id: true,
  organizationId: true,
  reference: true,
  referenceType: true,
  walletId: true,
  wallet: { select: { id: true, organizationId: true, currency: true } },
  status: true,
  placedJournalId: true,
  resolvedJournalId: true,
  amountMinor: true,
  currency: true,
} satisfies Prisma.WalletHoldSelect;

type SettlementHold = Prisma.WalletHoldGetPayload<{ select: typeof settlementHoldSelect }>;
type LockedSettlementHold = Pick<SettlementHold, 'id' | 'walletId' | 'placedJournalId'>;
type SettlementPosting = {
  row: SettlementRow;
  journal: SettlementJournal;
  holds: SettlementHold[];
};

const FUNDING_LEG_COUNT = 2;

function settlementTransactionWhere(row: SettlementRow): Prisma.TransactionWhereInput {
  return {
    id: row.transactionId,
    organizationId: row.organizationId,
    counterpartyOrganizationId: row.payeeOrganizationId,
  };
}

function settlementJournalWhere(row: SettlementRow): Prisma.JournalWhereInput {
  return {
    id: row.journalId,
    organizationId: row.organizationId,
    transactionId: row.transactionId,
    journalType: 'SETTLEMENT',
  };
}

// Keep transaction_holds' payer and wallet scope. Even after reversal, only
// resolutions by the original journal determine how the settlement was funded.
function settlementHoldWhere(row: SettlementRow): Prisma.WalletHoldWhereInput {
  return {
    organizationId: row.organizationId,
    wallet: { organizationId: row.organizationId },
    reference: row.transactionId,
    referenceType: 'TRANSACTION',
    OR: [{ status: 'ACTIVE' }, { resolvedJournalId: row.journalId }],
  };
}

/**
 * Settlement — the one operation this whole service is arranged around
 * (docs/10 § 10.10, ADR-031).
 *
 * ## It is one ACID transaction, not a saga
 *
 * docs/10 § 10.10 describes a six-step Temporal workflow and then adds the
 * constraint that changes its shape: **steps 3 and 4 are in one database
 * transaction, and after step 3 there is no automatic compensation.** A
 * process with an atomic core and no compensation is not a saga; orchestrating
 * it would add coordination to something that cannot be coordinated apart.
 *
 * So everything that must be consistent happens between one BEGIN and one
 * COMMIT:
 *
 * ```
 *   lock the transaction row                       ← one settlement, not two
 *   check the state machine                        ← never from DISPUTED
 *   lock both wallets, in ascending id order       ← no deadlock, ever
 *   charge the pricing recorded with the fact      ← not at today's rate
 *     (none recorded, and a line: the rule in force now, or refuse — Q-29)
 *   post ONE balanced journal                      ← escrow → payee + revenue
 *   release the hold                               ← no second journal
 *   recompute both balances from the ledger        ← never incremented
 *   record the commission and the settlement
 *   move the transaction to SETTLED
 *   verify the stored settlement, credits and funding against the locked terms
 *   write SETTLEMENT_COMPLETED to the outbox
 * ```
 *
 * If any step throws, none of them happened. That is what makes "no automatic
 * compensation" safe rather than reckless: there is nothing to compensate.
 *
 * ## Failure leaves the money where it was
 *
 * A failed settlement does **not** refund the hold. docs/08 § 8.6 and docs/10
 * § 10.10 both say so, and the reasoning is that moving money automatically in
 * response to an unexplained failure is a larger risk than the failure. The
 * funds stay in escrow, `rasta_economic_settlement_failures_total` rises, and
 * a person decides.
 *
 * ## No rule for the line: refused, not settled at zero (docs/24 Q-29)
 *
 * With `ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE` on — the default outside
 * development and test — a transaction whose business line no active rule
 * prices is not settled: `422 NO_ACTIVE_RULE`, nothing written, the funds where
 * they were, `rasta_economic_settlement_failures_total{reason="no_active_rule"}`
 * and a `SETTLEMENT_REFUSED` record of who tried and why — committed before
 * the 422 is answered, in the same transaction rolled back to its savepoint.
 * Settling it again once a rule for the line is in force succeeds at that
 * rule — a 0% rule included, which is how the pilot runs (Q-08). Every line
 * bears commission until docs/24 Q-130 says otherwise
 * ({@link COMMISSION_BEARING_LINES}). Off —
 * development and test unless turned on — it settles at zero, recorded
 * `NO_ACTIVE_RULE`, as it always has.
 *
 * ## The reward step is deliberately outside
 *
 * docs/10 § 10.10: if the reward step fails, the settlement stays valid.
 * Keeping it in a different transaction is what makes that structural rather
 * than aspirational. The controller runs it after this commits; it is not
 * retried there (see `SettlementController.grantSettlementRewards`).
 */
@Injectable()
export class SettlementService {
  private readonly logger = new Logger(SettlementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly wallets: WalletService,
    private readonly walletRepository: WalletRepository,
    private readonly transactions: TransactionRepository,
    private readonly commissions: CommissionService,
    private readonly hierarchy: OrganizationHierarchy,
    @Inject(ENV) private readonly env: EconomicEnv,
    @Inject(PAYMENT_PROVIDER) private readonly provider: ProviderMode,
  ) {}

  assertSettlementEnabled(transaction: OrderDimensions): void {
    assertOrderCommand(transaction, this.provider, this.env.RASTA_PROVINCE_PROFILE);
  }

  /** Reconstruct the original result, even after reversals. Never reprice a retry. */
  async replayEvidence(
    transactionId: string,
    transaction: ReplayTransaction,
  ): Promise<SettlementResult & { settledBy: string }> {
    this.assertSettlementEnabled(transaction);
    const { settlement } = transaction;
    const invalid = () => RastaError.internal('Inconsistent settlement evidence');
    if (
      transaction.id !== transactionId ||
      !settlement ||
      settlement.actingOrganizationId !== getOrganizationId()
    )
      throw invalid();

    const { commission, counterpartyOrganizationId, settledAt } = this.verifySettlementTransaction(
      settlement,
      transaction,
      invalid,
    );
    await this.verifySettlementJournal(settlement, () =>
      RastaError.internal('Inconsistent settlement journal'),
    );
    return {
      settlementId: settlement.id,
      transactionId,
      transactionType: transaction.transactionType,
      journalId: settlement.journalId,
      grossAmountMinor: settlement.grossAmountMinor,
      netAmountMinor: settlement.netAmountMinor,
      commissionAmountMinor: settlement.commissionAmountMinor,
      currency: settlement.currency,
      commissionMatched: commission.outcome === 'RULE_APPLIED',
      commissionOutcome: commission.outcome,
      businessLine: transaction.businessLine,
      payeeOrganizationId: counterpartyOrganizationId,
      settledAt,
      settledBy: settlement.settledBy,
    };
  }

  /** Both parties can read the original posting. Only a command retry must match its actor. */
  private verifySettlementTransaction(
    settlement: SettlementRow,
    transaction: SettlementTransaction,
    invalid: () => RastaError,
  ): {
    commission: NonNullable<SettlementTransaction['commission']>;
    counterpartyOrganizationId: string;
    settledAt: Date;
  } {
    const {
      id: transactionId,
      commission,
      organizationId,
      counterpartyOrganizationId,
      settledAt,
    } = transaction;
    if (
      !['SETTLED', 'PARTIALLY_REVERSED', 'REVERSED'].includes(transaction.status) ||
      !counterpartyOrganizationId ||
      !settledAt ||
      !settlement.id ||
      !settlement.journalId ||
      !settlement.settledBy ||
      settlement.transactionId !== transactionId ||
      settlement.organizationId !== organizationId ||
      settlement.payerOrganizationId !== organizationId ||
      settlement.payeeOrganizationId !== counterpartyOrganizationId ||
      settlement.settledAt?.getTime() !== settledAt.getTime() ||
      settlement.currency !== transaction.currency ||
      settlement.grossAmountMinor !== transaction.grossAmountMinor ||
      settlement.netAmountMinor !== transaction.netAmountMinor ||
      settlement.commissionAmountMinor !== transaction.commissionAmountMinor ||
      settlement.grossAmountMinor <= 0n ||
      settlement.netAmountMinor < 0n ||
      settlement.commissionAmountMinor < 0n ||
      settlement.grossAmountMinor !== settlement.netAmountMinor + settlement.commissionAmountMinor
    )
      throw invalid();

    if (
      !commission ||
      commission.organizationId !== counterpartyOrganizationId ||
      commission.transactionId !== transactionId ||
      commission.journalId !== settlement.journalId ||
      commission.appliedAt?.getTime() !== settledAt.getTime() ||
      commission.currency !== transaction.currency ||
      commission.businessLine !== transaction.businessLine ||
      commission.grossAmountMinor !== settlement.grossAmountMinor ||
      commission.amountMinor !== settlement.commissionAmountMinor ||
      (commission.ruleId === null
        ? commission.outcome !== 'NO_ACTIVE_RULE' || commission.amountMinor !== 0n
        : !commission.ruleId || commission.outcome !== 'RULE_APPLIED')
    )
      throw invalid();

    return { commission, counterpartyOrganizationId, settledAt };
  }

  private verifySettlementJournal(
    settlement: SettlementRow,
    invalid: () => RastaError,
  ): Promise<void> {
    // The caller can be a delegate. Read only the authorised payer's original journal,
    // including the payee and platform legs that a single tenant cannot see alone.
    return runUnscoped('verify the authorised settlement across its counterparties', () =>
      this.verifyOriginalPosting(this.prisma.client, settlement, invalid),
    );
  }

  private async verifyOriginalPosting(
    db: PostingReader,
    settlement: SettlementRow,
    invalid: () => RastaError,
    lockedHold?: LockedSettlementHold | null,
  ): Promise<void> {
    const posting = await db.journal.findFirst({
      where: settlementJournalWhere(settlement),
      select: settlementJournalSelect,
    });
    const journal = this.requireSettlementJournal(settlement, posting, invalid);
    const holds = await db.walletHold.findMany({
      where: settlementHoldWhere(settlement),
      select: settlementHoldSelect,
    });
    // At creation we also know which hold was locked (null for a direct debit).
    // Historical reads can only establish the funding from the posting itself.
    if (lockedHold !== undefined) {
      const release = holds.find((hold) => hold.resolvedJournalId === journal.id);
      if (
        release?.id !== lockedHold?.id ||
        release?.walletId !== lockedHold?.walletId ||
        release?.placedJournalId !== lockedHold?.placedJournalId
      )
        throw invalid();
    }
    await this.verifySettlementPostings(db, [{ row: settlement, journal, holds }], invalid);
  }

  private requireSettlementJournal(
    settlement: SettlementRow,
    journal: SettlementJournal | null | undefined,
    invalid: () => RastaError,
  ): SettlementJournal {
    if (
      !journal ||
      journal.id !== settlement.journalId ||
      journal.organizationId !== settlement.organizationId ||
      journal.transactionId !== settlement.transactionId ||
      journal.journalType !== 'SETTLEMENT' ||
      journal.reversesId !== null ||
      journal.postedBy !== settlement.settledBy ||
      journal.postedAt?.getTime() !== settlement.settledAt.getTime()
    )
      throw invalid();
    return journal;
  }

  /** A release proves where escrow went. Its own placement must also prove
   * where the full amount came from, even after a later settlement reversal. */
  private async verifySettlementPostings(
    db: PostingReader,
    postings: Iterable<SettlementPosting>,
    invalid: () => RastaError,
  ): Promise<void> {
    const funding = new Map<string, { row: SettlementRow; entries: PostingLeg[] }>();
    for (const { row, journal, holds } of postings) {
      const release = this.verifySettlementEntries(row, journal, holds, invalid);
      if (!release) continue;
      const id = release.placedJournalId;
      if (!id || id === journal.id || funding.has(id)) throw invalid();
      funding.set(id, { row, entries: [] });
    }
    if (!funding.size) return;

    // Load only the payer's legs for the exact placements on this page. Count
    // all legs on each journal so the payer filter cannot mask an extra leg.
    const entries = await db.ledgerEntry.findMany({
      where: {
        OR: Array.from(funding, ([journalId, { row }]) => ({
          journalId,
          organizationId: row.organizationId,
          journal: {
            organizationId: row.organizationId,
            transactionId: row.transactionId,
            journalType: 'FUNDS_HELD' as const,
          },
        })),
      },
      take: FUNDING_LEG_COUNT * funding.size + 1,
      select: {
        ...settlementJournalSelect.entries.select,
        journal: {
          select: {
            id: true,
            organizationId: true,
            transactionId: true,
            journalType: true,
            reversesId: true,
            reversedBy: { select: { id: true } },
            _count: { select: { entries: true } },
          },
        },
      },
    });
    for (const entry of entries) {
      const { journal } = entry;
      const placement = funding.get(journal.id);
      if (
        !placement ||
        journal.organizationId !== placement.row.organizationId ||
        journal.transactionId !== placement.row.transactionId ||
        journal.journalType !== 'FUNDS_HELD' ||
        journal.reversesId !== null ||
        journal.reversedBy !== null ||
        journal._count.entries !== FUNDING_LEG_COUNT
      )
        throw invalid();
      placement.entries.push(entry);
    }
    for (const { row, entries: legs } of funding.values()) {
      const { organizationId, currency, grossAmountMinor } = row;
      if (
        legs.length !== FUNDING_LEG_COUNT ||
        !hasLeg(legs, currency, 'DEBIT', 'WALLET', organizationId, grossAmountMinor) ||
        !hasLeg(legs, currency, 'CREDIT', 'ESCROW', organizationId, grossAmountMinor)
      )
        throw invalid();
    }
  }

  private verifySettlementEntries(
    settlement: SettlementRow,
    journal: SettlementJournal,
    holds: readonly SettlementHold[],
    invalid: () => RastaError,
  ): SettlementHold | undefined {
    const { organizationId, grossAmountMinor, currency } = settlement;
    // A direct debit requires no resolution. A conflicting or second resolution
    // invalidates the posting even when another hold matches the exact terms.
    const resolutions = holds.filter((hold) => hold.resolvedJournalId === journal.id);
    const [release] = resolutions;
    if (
      holds.some((hold) => hold.status === 'ACTIVE') ||
      resolutions.length > 1 ||
      (release &&
        (release.status !== 'RELEASED' ||
          release.organizationId !== organizationId ||
          release.referenceType !== 'TRANSACTION' ||
          release.reference !== settlement.transactionId ||
          !release.walletId ||
          release.wallet?.id !== release.walletId ||
          release.wallet.organizationId !== organizationId ||
          release.wallet.currency !== currency ||
          release.amountMinor !== grossAmountMinor ||
          release.currency !== currency))
    )
      throw invalid();

    this.verifyPostingLegs(
      settlement,
      journal.entries,
      { type: 'SETTLEMENT', debit: release ? 'ESCROW' : 'WALLET' },
      invalid,
    );
    return release;
  }

  private verifyPostingLegs(
    settlement: SettlementRow,
    entries: readonly PostingLeg[],
    posting:
      | { type: 'SETTLEMENT'; debit: 'WALLET' | 'ESCROW' }
      | ({ type: 'SETTLEMENT_REVERSAL' } & ReversalPosting),
    invalid: () => RastaError,
  ): void {
    const { organizationId, payeeOrganizationId, currency } = settlement;
    const reversal = posting.type === 'SETTLEMENT_REVERSAL';
    const grossAmountMinor = reversal ? posting.grossMinor : settlement.grossAmountMinor;
    const netAmountMinor = reversal ? posting.netMinor : settlement.netAmountMinor;
    const commissionAmountMinor = reversal
      ? posting.commissionMinor
      : settlement.commissionAmountMinor;
    const counterpartyDirection = reversal ? 'DEBIT' : 'CREDIT';
    // Escrow has already been released. A return always restores the payer's wallet.
    const expectedCount = 1 + Number(netAmountMinor > 0n) + Number(commissionAmountMinor > 0n);
    if (
      entries?.length !== expectedCount ||
      !hasLeg(
        entries,
        currency,
        reversal ? 'CREDIT' : 'DEBIT',
        reversal ? 'WALLET' : posting.debit,
        organizationId,
        grossAmountMinor,
      ) ||
      (netAmountMinor > 0n &&
        !hasLeg(
          entries,
          currency,
          counterpartyDirection,
          'WALLET',
          payeeOrganizationId,
          netAmountMinor,
        )) ||
      (commissionAmountMinor > 0n &&
        !hasLeg(
          entries,
          currency,
          counterpartyDirection,
          'COMMISSION_REVENUE',
          this.ledger.ownerOf('COMMISSION_REVENUE', organizationId),
          commissionAmountMinor,
        ))
    )
      throw invalid();
  }

  private async verifyReturnPostings(
    tx: PostingReader,
    settlement: SettlementRow,
    postings: ReversalPostings,
    invalid: () => RastaError,
  ): Promise<void> {
    const expected = new Map(postings.map((posting) => [posting.journalId, posting]));
    if (expected.size !== postings.length) throw invalid();
    // Returns are payer-only. Keep the tenant guard on for every read in this snapshot.
    await this.verifyOriginalPosting(tx, settlement, invalid);
    const { organizationId, transactionId } = settlement;
    const where = { organizationId, transactionId, journalType: 'SETTLEMENT_REVERSAL' } as const;
    const select = { ...settlementJournalSelect, reversedBy: { select: { id: true } } } as const;
    const journals =
      postings.length === 1
        ? [await tx.journal.findFirst({ where: { ...where, id: postings[0].journalId }, select })]
        : await tx.journal.findMany({
            where: { ...where, id: { in: [...expected.keys()] } },
            select,
          });
    // Match by ID, never by amount or query order. Each journal proves one case.
    for (const journal of journals) {
      if (!journal) throw invalid();
      const posting = expected.get(journal.id);
      if (
        !posting ||
        journal.organizationId !== organizationId ||
        journal.transactionId !== transactionId ||
        journal.journalType !== 'SETTLEMENT_REVERSAL' ||
        journal.reversesId !== null ||
        journal.reversedBy !== null
      )
        throw invalid();
      this.verifyPostingLegs(
        settlement,
        journal.entries,
        { type: 'SETTLEMENT_REVERSAL', ...posting },
        invalid,
      );
      expected.delete(journal.id);
    }
    if (expected.size !== 0) throw invalid();
  }

  returnReversal(
    organizationId: string,
    settlementId: string,
    returnRequestId: string,
  ): Promise<ReturnReversal> {
    return readReturnReversal(
      this.prisma.client,
      this.provider,
      this.env.RASTA_PROVINCE_PROFILE,
      organizationId,
      settlementId,
      returnRequestId,
      this.verifyReturnPostings.bind(this),
    );
  }

  /**
   * Settles one transaction.
   *
   * `settledBy` is the acting user; the caller has already established that
   * they may commit this organization (`access.ts`). `answer`, for an
   * idempotent request, is stored as its key's answer in the settlement's own
   * transaction, so the money movement and the completed key commit together.
   */
  async settle(
    transactionId: string,
    settledBy: string,
    answer?: IdempotentAnswer<SettlementResult>,
  ): Promise<SettlementResult> {
    const stop = financialTransactionDuration.startTimer({
      service: SERVICE_NAME,
      operation: 'settle',
    });

    try {
      const { settled: result, authority } = await withFinancialSpan(
        'economic.settle',
        async () => {
          const outcome = await this.prisma.transaction(async (tx) => {
            let within: Awaited<ReturnType<SettlementService['settleWithin']>>;
            try {
              within = await this.settleWithin(tx, transactionId, settledBy);
            } catch (error) {
              if (!(error instanceof NoActiveRuleRefusal)) throw error;
              // Undo everything the settlement wrote before it was refused
              // (`settleWithin`'s savepoint), and commit the refusal's record
              // in its place (docs/24 Q-29; review of #364 round 1, F2).
              await tx.$executeRaw`ROLLBACK TO SAVEPOINT settlement_priced`;
              await this.recordRefusal(tx, error, settledBy);
              return { refused: error };
            }
            await answer?.respond(tx, within.settled);
            return within;
          });
          // Only once the refusal's record has committed: no 422 without it.
          if ('refused' in outcome) throw outcome.refused;
          return outcome;
        },
      );
      settlementsCompletedTotal.inc({ service: SERVICE_NAME, type: result.transactionType });
      recordFinancialCommand(transactionId, authority);
      return result;
    } catch (error) {
      settlementFailuresTotal.inc({ service: SERVICE_NAME, reason: reasonOf(error) });
      // No amounts, no counterparties — the correlation id is the handle, and
      // the detail is in the transaction row (AGENTS.md S-09).
      this.logger.warn(`Settlement of ${transactionId} failed (${reasonOf(error)})`);
      throw error;
    } finally {
      stop();
    }
  }

  private async settleWithin(
    tx: ExtendedPrismaClient,
    transactionId: string,
    settledBy: string,
  ): Promise<{ settled: SettlementResult; authority: FinancialAuthority }> {
    // Until the commission is decided, a refusal for want of a rule
    // (`NoActiveRuleRefusal`, Q-29) rolls back to here and `settle` records it
    // in this same transaction; past it, the savepoint is released below.
    await tx.$executeRaw`SAVEPOINT settlement_priced`;
    const transaction = await this.transactions.lockForUpdate(tx, transactionId);
    if (!transaction) throw RastaError.notFound('Transaction', transactionId);
    if (transaction.id !== transactionId)
      throw RastaError.internal('Inconsistent settlement evidence');

    // Whose books the journal goes on, when that is not the organization the
    // request acts for: a system administrator acting for another one, or a
    // union administrator for an organization of its union's subtree
    // (docs/23 D-054, docs/24 Q-136). Decided here, under the row lock — the
    // hierarchy question included — against the payer the journal will name;
    // anyone else is refused before anything is written.
    const { authority: lockedRowAuthority, books } = await settlementBooks(
      transaction.organizationId,
      this.hierarchy,
    );

    this.assertSettlementEnabled(transaction);

    // The state machine is the gate. `PENDING_SETTLEMENT` is only reachable
    // once the authorising fact arrived, and `DISPUTED` has no edge to
    // `SETTLED` at all (docs/10 § 10.5, § 10.12).
    const target = nextStatus(transactionId, transaction.status, 'SETTLE');

    // Hoisted to a local so the narrowing survives the awaits below. A
    // top-up has no counterparty and never reaches settlement; anything else
    // that got here without one is a defect, not a user error.
    const payeeOrganizationId = transaction.counterpartyOrganizationId;
    if (!payeeOrganizationId) {
      throw RastaError.businessRule('This transaction has no counterparty to settle to', {
        transactionId,
      });
    }

    const payerWallet = await this.requireWallet(
      tx,
      transaction.organizationId,
      transaction.currency,
    );
    const payeeWallet = await this.wallets.resolveCounterpartyWallet(
      tx,
      payeeOrganizationId,
      transaction.currency,
    );

    // Ascending id order — the deadlock control (ADR-031).
    const locked = await this.walletRepository.lock(tx, [payerWallet.id, payeeWallet.id]);
    const payer = locked.find((wallet) => wallet.id === payerWallet.id);
    const payee = locked.find((wallet) => wallet.id === payeeWallet.id);
    if (!payer || !payee) throw RastaError.internal('A wallet vanished while locking it');

    const hold = await this.walletRepository.findActiveHold(tx, {
      walletId: payer.id,
      organizationId: transaction.organizationId,
      reference: transaction.id,
      referenceType: 'TRANSACTION',
    });

    // Escrowed money moves only on a recorded authorisation, whatever the
    // status says: an older release's resolution left escrowed, never
    // authorised rows in PENDING_SETTLEMENT (D-083; #623 round 1, F1). Read
    // under the row lock, before any journal or hold release; the database
    // refuses the same (`trg_wallet_hold_release_settlement_authority`).
    assertSettlementReady(
      transactionId,
      {
        settlementAuthorised: transaction.settlementAuthorised,
        fundsHeld: transaction.fundsHeld || hold !== null,
        settlementBarred: transaction.settlementBarred,
      },
      transaction.sourceType,
    );

    // fundsHeld covers the transaction across the payer's wallets. Falling
    // back to a wallet debit here would strand the escrow and charge twice.
    if (transaction.fundsHeld && !hold) {
      throw RastaError.businessRule('The held funds are not on this transaction’s wallet', {
        transactionId,
        walletId: payer.id,
      });
    }

    // With no escrow behind it — the maintenance obligation of ADR-032 — the
    // payer's spendable balance has to cover it now. Checked under the lock,
    // so the answer is still true when the journal posts.
    if (!hold) {
      // A new debit, so only from an ACTIVE wallet: FROZEN means "no new
      // debits or holds", and CLOSED takes none either (schema.prisma,
      // `WalletStatus`; economic audit F2). Read from the row locked above, so
      // a freeze that committed first is the status seen here. Settling an
      // existing hold, below, is the allowance the schema names — money
      // already committed to escrow still resolves. The payee's credit is not
      // gated: a freeze stops money leaving a wallet, not arriving in it.
      if (payer.status !== 'ACTIVE') {
        throw RastaError.businessRule(
          'The paying wallet is not active; a settlement with no funds held cannot debit it',
          { transactionId, walletId: payer.id, walletStatus: payer.status },
        );
      }
      assertSufficient(
        payer.id,
        balancesFrom(payer.availableBalanceMinor, payer.pendingBalanceMinor),
        transaction.grossAmountMinor,
      );
    } else if (hold.amountMinor !== transaction.grossAmountMinor) {
      throw RastaError.businessRule(
        'The held amount does not match the transaction amount; settle it manually',
        { transactionId, holdId: hold.id },
      );
    } else if (hold.currency !== transaction.currency) {
      throw RastaError.businessRule('The held currency does not match the transaction currency', {
        transactionId,
      });
    } else if (!(await this.walletRepository.isHoldFunded(tx, hold.id))) {
      // Other holds can account for the entire escrow balance (D-130).
      throw RastaError.businessRule(HOLD_NOT_FUNDED, { holdId: hold.id });
    }

    // What was decided when the source fact was recorded (docs/23 D-057);
    // decided now, at `occurredAt`, only for an obligation older than that —
    // and, failing closed where that found no rule, the rule in force now or a
    // refusal (`charge`, docs/24 Q-29).
    const decision = await this.charge(tx, transaction, payeeOrganizationId);
    // Priced: nothing below is refused and recorded, so the savepoint goes.
    // It has to — a journal must be opened by the transaction that posts its
    // entries, read from the journal row's xmin (`trg_journal_has_entries`),
    // and a row inserted under a savepoint carries the subtransaction's.
    await tx.$executeRaw`RELEASE SAVEPOINT settlement_priced`;

    const netAmountMinor = transaction.grossAmountMinor - decision.amountMinor;
    if (netAmountMinor < 0n) {
      throw RastaError.businessRule('Commission exceeds the transaction amount', { transactionId });
    }

    // Every lock this settlement takes is held, and nothing below waits on
    // another: ask the hierarchy again, so a union administrator's authority
    // is the one confirmed after the wallet wait above, immediately before the
    // journal posts (docs/23 D-054; Codex on #314 round 3, F2).
    const authority = await reconfirmFinancialAuthority(lockedRowAuthority, this.hierarchy);

    const settledAt = new Date();
    const journal = await this.postSettlementJournal(tx, {
      transaction,
      payeeOrganizationId,
      payerHasEscrow: hold !== null,
      commissionMinor: decision.amountMinor,
      netAmountMinor,
      settledBy,
      settledAt,
      books,
    });

    if (hold) {
      await this.wallets.markHoldReleased(tx, {
        hold: {
          id: hold.id,
          walletId: hold.walletId,
          organizationId: hold.organizationId,
          amountMinor: hold.amountMinor,
          currency: hold.currency,
          reference: hold.reference,
        },
        settlementJournalId: journal.id,
        transactionId: transaction.id,
        resolvedBy: settledBy,
      });
    }

    await this.walletRepository.recomputeFromLedger(tx, payer);
    await this.walletRepository.recomputeFromLedger(tx, payee);

    await this.commissions.record(tx, {
      transactionId: transaction.id,
      organizationId: payeeOrganizationId,
      transactionType: transaction.transactionType,
      businessLine: transaction.businessLine,
      decision,
      grossAmountMinor: transaction.grossAmountMinor,
      currency: transaction.currency,
      journalId: journal.id,
      appliedAt: settledAt,
    });

    const settlementId = `STL_${ulid()}`;
    const created = await runUnscoped('a settlement names both counterparties by design', () =>
      tx.settlement.create({
        data: {
          id: settlementId,
          organizationId: transaction.organizationId,
          transactionId: transaction.id,
          journalId: journal.id,
          payerOrganizationId: transaction.organizationId,
          payeeOrganizationId,
          grossAmountMinor: transaction.grossAmountMinor,
          commissionAmountMinor: decision.amountMinor,
          netAmountMinor,
          currency: transaction.currency,
          settledAt: new Date(settledAt),
          settledBy,
          // Who acted is `settledBy`; this is whom for. The payer itself, or
          // the organization a platform administrator acted for (D-054, Q-136).
          actingOrganizationId: authority.actingOrganizationId,
        },
      }),
    );

    // Compare the returned row with the locked terms and reconfirmed authority
    // before advancing the state machine. A mismatch aborts the whole transaction.
    if (
      !created ||
      created.id !== settlementId ||
      created.transactionId !== transactionId ||
      created.journalId !== journal.id ||
      created.organizationId !== transaction.organizationId ||
      created.payerOrganizationId !== transaction.organizationId ||
      created.payeeOrganizationId !== payeeOrganizationId ||
      created.actingOrganizationId !== authority.actingOrganizationId ||
      created.settledBy !== settledBy ||
      created.currency !== transaction.currency ||
      created.grossAmountMinor !== transaction.grossAmountMinor ||
      created.commissionAmountMinor !== decision.amountMinor ||
      created.netAmountMinor !== netAmountMinor ||
      !(created.settledAt instanceof Date) ||
      created.settledAt.getTime() !== settledAt.getTime()
    ) {
      throw RastaError.internal('Inconsistent settlement evidence');
    }

    const moved = await this.transactions.transition(
      tx,
      transaction.id,
      transaction.status,
      target,
      {
        commissionAmountMinor: decision.amountMinor,
        netAmountMinor,
        settledAt,
      },
    );
    if (moved === 0) {
      // Belt and braces under the row lock. If it ever fires, two settlements
      // reached the same transaction and rolling back is the only safe answer.
      throw RastaError.optimisticLockFailed('Transaction', transaction.id);
    }

    await this.verifyWrittenSettlement(tx, created, transaction, decision, hold);
    await this.ledger.enqueue(tx, {
      eventName: ECONOMIC_EVENTS.SETTLEMENT_COMPLETED,
      aggregateId: settlementId,
      organizationId: transaction.organizationId,
      payload: {
        settlementId,
        transactionId: transaction.id,
        organizationId: transaction.organizationId,
        payerOrganizationId: transaction.organizationId,
        payeeOrganizationId,
        journalId: journal.id,
        grossAmountMinor: formatMinor(transaction.grossAmountMinor),
        commissionAmountMinor: formatMinor(decision.amountMinor),
        netAmountMinor: formatMinor(netAmountMinor),
        currency: transaction.currency,
        settledAt: settledAt.toISOString(),
      },
    });

    return {
      settled: {
        settlementId,
        transactionId: transaction.id,
        transactionType: transaction.transactionType,
        journalId: journal.id,
        grossAmountMinor: transaction.grossAmountMinor,
        commissionAmountMinor: decision.amountMinor,
        netAmountMinor,
        currency: transaction.currency,
        commissionMatched: decision.matched,
        commissionOutcome: decision.outcome,
        businessLine: transaction.businessLine,
        payeeOrganizationId,
        settledAt,
      },
      authority,
    };
  }

  /** Read our own writes while a failed proof can still roll back the release. */
  private verifyWrittenSettlement(
    tx: ExtendedPrismaClient,
    settlement: SettlementRow,
    locked: LockedTransaction,
    decision: CommissionDecision,
    hold: LockedSettlementHold | null,
  ): Promise<void> {
    return runUnscoped(
      'verify the authorised settlement across its counterparties before commit',
      async () => {
        const stored = await tx.transaction.findFirst({
          where: {
            ...settlementTransactionWhere(settlement),
            transactionType: locked.transactionType,
            settlement: { is: { id: settlement.id, organizationId: settlement.organizationId } },
          },
          select: settlementTransactionSelect,
        });
        const invalid = () => RastaError.internal('Inconsistent settlement evidence');
        if (!stored || stored.status !== 'SETTLED' || stored.businessLine !== locked.businessLine)
          throw invalid();
        const { commission } = this.verifySettlementTransaction(settlement, stored, invalid);
        if (commission.ruleId !== decision.ruleId || commission.outcome !== decision.outcome)
          throw invalid();
        await this.verifyOriginalPosting(
          tx,
          settlement,
          () => RastaError.internal('Inconsistent settlement journal'),
          hold,
        );
      },
    );
  }

  /**
   * The commission this settlement charges, or the fail-closed refusal
   * (docs/24 Q-29).
   *
   * The pricing recorded with the fact decides (docs/23 D-057). When it found
   * no rule, the transaction has a line and the policy is on, the rule in
   * force for the line now decides instead ({@link CommissionService.decideAtSettlement}),
   * in this transaction and under the pricing lock — and with none, nothing is
   * settled. A transaction recorded without a line is not refused: no rule can
   * be written for one any more (D-057), so it could never settle.
   */
  private async charge(
    tx: ExtendedPrismaClient,
    transaction: LockedTransaction,
    payeeOrganizationId: string,
  ): Promise<CommissionDecision> {
    const recorded = await this.commissions.chargeFor(tx, {
      organizationId: payeeOrganizationId,
      transactionType: transaction.transactionType,
      businessLine: transaction.businessLine,
      occurredAt: transaction.occurredAt,
      grossAmountMinor: transaction.grossAmountMinor,
      currency: transaction.currency,
      pricingOutcome: transaction.pricingOutcome,
      pricingRuleId: transaction.pricingRuleId,
    });
    const line = transaction.businessLine;
    if (recorded.matched || !this.requiresRule(line)) return recorded;

    const now = await this.commissions.decideAtSettlement(tx, {
      organizationId: payeeOrganizationId,
      transactionType: transaction.transactionType,
      businessLine: line,
      grossAmountMinor: transaction.grossAmountMinor,
      currency: transaction.currency,
    });
    if (now.matched) return now;
    throw new NoActiveRuleRefusal({
      transactionId: transaction.id,
      organizationId: transaction.organizationId,
      payeeOrganizationId,
      transactionType: transaction.transactionType,
      businessLine: line,
    });
  }

  /** Whether a settlement of this line must find a rule (Q-29): the policy is on and the line bears commission. */
  private requiresRule(line: BusinessLine | null): line is BusinessLine {
    return (
      this.env.ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE &&
      line !== null &&
      COMMISSION_BEARING_LINES.has(line)
    );
  }

  /**
   * The audit record of a refused settlement (`SETTLEMENT_REFUSED`), written
   * in the settlement's own transaction once everything the settlement wrote
   * has been rolled back to its savepoint — so the record and the refusal are
   * one commit. The 422 is answered only after that commit: a record that
   * cannot be written (the outbox, the connection, the process) fails the
   * whole request with a 5xx and nothing at all committed, and the settlement
   * can be retried under the same key — the refusal was never stored as its
   * answer. Each committed record is one refused attempt; nothing here
   * retries, so none is written twice (review of #364 round 1, F2).
   */
  private async recordRefusal(
    tx: ExtendedPrismaClient,
    refusal: NoActiveRuleRefusal,
    refusedBy: string,
  ): Promise<void> {
    const { subject } = refusal;
    const refusedAt = await databaseNow(tx);
    await this.ledger.enqueue(tx, {
      eventName: ECONOMIC_EVENTS.SETTLEMENT_REFUSED,
      aggregateId: subject.transactionId,
      organizationId: subject.organizationId,
      payload: {
        transactionId: subject.transactionId,
        organizationId: subject.organizationId,
        payerOrganizationId: subject.organizationId,
        payeeOrganizationId: subject.payeeOrganizationId,
        transactionType: subject.transactionType,
        businessLine: subject.businessLine,
        reason: 'NO_ACTIVE_RULE',
        refusedBy,
        refusedAt: refusedAt.toISOString(),
      },
    });
  }

  /**
   * The settlement journal — one journal, two or three legs.
   *
   * ```
   *   DEBIT   payer ESCROW  (or payer WALLET, with no escrow)   gross
   *   CREDIT  payee WALLET                                      net
   *   CREDIT  platform COMMISSION_REVENUE                       commission
   * ```
   *
   * The commission leg is **omitted entirely when the commission is zero**,
   * rather than posted as a zero. A zero entry breaks
   * `ck_ledger_entry_amount_positive`, and it would assert nothing: "no rule
   * matched" is recorded on the `commission` row, which is where an auditor
   * looks for it.
   *
   * Debiting the wallet directly when there is no escrow is what lets an
   * approved maintenance obligation settle without ever having been held
   * (ADR-032) — the work was done and the amount is owed, so the payer pays it
   * from what they have.
   */
  private async postSettlementJournal(
    tx: ExtendedPrismaClient,
    input: {
      transaction: LockedTransaction;
      payeeOrganizationId: string;
      payerHasEscrow: boolean;
      commissionMinor: bigint;
      netAmountMinor: bigint;
      settledBy: string;
      settledAt: Date;
      books: SettlementBooks | undefined;
    },
  ) {
    const { transaction } = input;
    const currency = transaction.currency;

    const source = await this.ledger.resolveAccount(
      tx,
      input.payerHasEscrow ? 'ESCROW' : 'WALLET',
      transaction.organizationId,
      currency,
      input.settledBy,
    );
    const payeeAccount = await this.ledger.resolveAccount(
      tx,
      'WALLET',
      input.payeeOrganizationId,
      currency,
      input.settledBy,
    );

    const entries: DraftEntry[] = [
      {
        accountId: source.id,
        organizationId: source.organizationId,
        direction: 'DEBIT',
        amountMinor: transaction.grossAmountMinor,
        currency,
      },
    ];

    if (input.netAmountMinor > 0n) {
      entries.push({
        accountId: payeeAccount.id,
        organizationId: payeeAccount.organizationId,
        direction: 'CREDIT',
        amountMinor: input.netAmountMinor,
        currency,
      });
    }

    if (input.commissionMinor > 0n) {
      const revenue = await this.ledger.resolveAccount(
        tx,
        'COMMISSION_REVENUE',
        transaction.organizationId,
        currency,
        input.settledBy,
      );
      entries.push({
        accountId: revenue.id,
        organizationId: revenue.organizationId,
        direction: 'CREDIT',
        amountMinor: input.commissionMinor,
        currency,
      });
    }

    return this.ledger.post(
      tx,
      {
        journalType: 'SETTLEMENT',
        description: `Settlement of ${transaction.id}`,
        organizationId: transaction.organizationId,
        transactionId: transaction.id,
        entries,
        postedAt: input.settledAt,
      },
      input.settledBy,
      input.books,
    );
  }

  private async requireWallet(tx: ExtendedPrismaClient, organizationId: string, currency: string) {
    const wallet = await this.walletRepository.findByOrganizationUnscoped(
      tx,
      organizationId,
      currency,
    );
    if (!wallet) {
      throw RastaError.businessRule('The paying organization has no wallet in this currency', {
        organizationId,
        currency,
      });
    }
    return wallet;
  }

  /** Apply the linked transaction's visibility before reading amounts or resolving cursors. */
  private transactionScope(): { transaction: Prisma.TransactionWhereInput } {
    return {
      transaction: transactionHistoryScope(
        visibleHistoryDimensions(this.env.RASTA_PROVINCE_PROFILE),
      ),
    };
  }

  async get(organizationId: string, id: string): Promise<SettlementRow> {
    const scope = this.transactionScope();
    const absent = () => RastaError.notFound('Settlement', id);
    const row = await runUnscoped(
      'settlement detail is limited to the caller as payer or payee within the deployment profile',
      async () =>
        this.prisma.client.settlement.findFirst({
          where: {
            id,
            OR: [{ organizationId }, { payeeOrganizationId: organizationId }],
            ...scope,
          },
        }),
    );
    // Absent, hidden, foreign and unsubstantiated settlements have the same response (docs/09).
    if (
      !row ||
      row.id !== id ||
      row.organizationId !== row.payerOrganizationId ||
      (row.organizationId !== organizationId && row.payeeOrganizationId !== organizationId)
    )
      throw absent();

    const transaction = await runUnscoped(
      'verify the exact transaction and commission of the authorised settlement for either party',
      () =>
        this.prisma.client.transaction.findFirst({
          where: { ...scope.transaction, ...settlementTransactionWhere(row) },
          select: settlementTransactionSelect,
        }),
    );
    if (!transaction) throw absent();
    this.verifySettlementTransaction(row, transaction, absent);
    await this.verifySettlementJournal(row, absent);
    return row;
  }

  /** Verify a bounded page in batches. Each OR branch binds one exact posting
   * to its own parties, even when the payee received funds from many payers. */
  private async verifySettlementPage(
    rows: readonly SettlementRow[],
    transactionScope: Prisma.TransactionWhereInput,
    invalid: () => RastaError,
  ): Promise<void> {
    const transactions = await this.prisma.client.transaction.findMany({
      where: { AND: [transactionScope, { OR: rows.map(settlementTransactionWhere) }] },
      select: settlementTransactionSelect,
    });
    const byTransaction = new Map(transactions.map((tx) => [tx.id, tx]));
    for (const row of rows) {
      const transaction = byTransaction.get(row.transactionId);
      if (!transaction) throw invalid();
      this.verifySettlementTransaction(row, transaction, invalid);
    }

    const journals = await this.prisma.client.journal.findMany({
      where: { OR: rows.map(settlementJournalWhere) },
      select: settlementJournalSelect,
    });
    const byJournal = new Map(journals.map((journal) => [journal.id, journal]));
    const postings = new Map<string, SettlementPosting>();
    for (const row of rows) {
      if (postings.has(row.transactionId)) throw invalid();
      const journal = this.requireSettlementJournal(row, byJournal.get(row.journalId), invalid);
      postings.set(row.transactionId, { row, journal, holds: [] });
    }

    const holds = await this.prisma.client.walletHold.findMany({
      where: { OR: rows.map(settlementHoldWhere) },
      select: settlementHoldSelect,
    });
    for (const hold of holds) {
      const posting = postings.get(hold.reference);
      if (!posting || hold.organizationId !== posting.row.organizationId) throw invalid();
      posting.holds.push(hold);
    }
    await this.verifySettlementPostings(this.prisma.client, postings.values(), invalid);
  }

  /**
   * One page of the settlements this organization paid, or — `incoming` — was
   * paid, newest first.
   *
   * `settlement.organization_id` is the **payer**, so the tenant guard alone
   * answers only "what did I pay". The payee view has to cross it — ANDing
   * the guard's filter with a payee filter would ask for a settlement whose
   * payer and payee are the same organization, which
   * `ck_settlement_distinct_parties` makes impossible, so it would always
   * return nothing. The crossing is narrowed to exactly the caller's own id on
   * the payee column, so it can only ever return settlements the caller was
   * party to.
   *
   * The cursor is resolved with that **same** scope before the page is read
   * (`shared/cursor.ts`): a settlement of another organization, one that does
   * not exist, and the caller's own settlement from the other view are all
   * refused alike, rather than the first returning older rows and the second
   * none.
   */
  async list(
    organizationId: string,
    params: { incoming: boolean; limit: number; cursor?: string },
  ): Promise<SettlementRow[]> {
    const { transaction } = this.transactionScope();
    const scope: Prisma.SettlementWhereInput = {
      ...(params.incoming ? { payeeOrganizationId: organizationId } : { organizationId }),
      transaction,
    };

    const read = async (): Promise<SettlementRow[]> => {
      const boundary = await resolveCursor(params.cursor, (id) =>
        this.prisma.client.settlement
          .findFirst({ where: { AND: [scope, { id }] }, select: { id: true, settledAt: true } })
          .then((row) => (row ? { at: row.settledAt, id: row.id } : null)),
      );
      const rows = await this.prisma.client.settlement.findMany({
        where: boundary ? { AND: [scope, after('settledAt', boundary)] } : scope,
        orderBy: [{ settledAt: 'desc' }, { id: 'desc' }],
        take: params.limit,
      });
      if (!rows.length) return rows;

      // Fail the whole page before disclosing amounts. Silently dropping a row
      // could truncate keyset pagination and hide subsequent valid settlements.
      const invalid = () => RastaError.internal('Inconsistent settlement evidence');
      for (const row of rows) {
        const party = params.incoming ? row.payeeOrganizationId : row.payerOrganizationId;
        if (
          !row.transactionId ||
          !row.organizationId ||
          !row.payeeOrganizationId ||
          row.organizationId === row.payeeOrganizationId ||
          row.organizationId !== row.payerOrganizationId ||
          party !== organizationId
        )
          throw invalid();
      }
      await this.verifySettlementPage(rows, transaction, invalid);
      return rows;
    };

    return params.incoming
      ? runUnscoped(
          'a payee reads its own settlements and verifies evidence bound to each exact payer and transaction',
          read,
        )
      : read();
  }
}

export type SettlementRow = Prisma.SettlementGetPayload<Record<string, never>>;

export interface SettlementResult {
  settlementId: string;
  transactionId: string;
  transactionType: string;
  journalId: string;
  grossAmountMinor: bigint;
  commissionAmountMinor: bigint;
  netAmountMinor: bigint;
  currency: string;
  commissionMatched: boolean;
  /** `RULE_APPLIED`, or `NO_ACTIVE_RULE` (ADR-045 § 2). */
  commissionOutcome: CommissionOutcome;
  businessLine: string | null;
  payeeOrganizationId: string;
  settledAt: Date;
}

/**
 * The business lines that bear commission, so that settling one without an
 * active rule is refused (docs/24 Q-29): **all of them**, until docs/24 Q-130
 * says which do not. Answering it is narrowing this set — and the docs/24 entry
 * of each line taken out.
 */
export const COMMISSION_BEARING_LINES: ReadonlySet<BusinessLine> = new Set(BUSINESS_LINES);

/** The fixed text of the refusal; nothing of the request is in it (S-09). */
export const NO_ACTIVE_RULE_MESSAGE =
  'No active commission rule covers this transaction’s business line, so it was not settled and nothing moved. ' +
  'Settle it again once a rule for the line — a 0% rule included — is in force';

/**
 * A settlement refused for want of a rule (docs/24 Q-29): `422 NO_ACTIVE_RULE`.
 * Carries whose transaction and which line, for the refusal's audit record;
 * the client sees the fixed message only.
 */
export class NoActiveRuleRefusal extends RastaError {
  constructor(
    readonly subject: {
      transactionId: string;
      organizationId: string;
      payeeOrganizationId: string;
      transactionType: string;
      businessLine: BusinessLine;
    },
  ) {
    super(ERROR_CODES.NO_ACTIVE_RULE, NO_ACTIVE_RULE_MESSAGE, {
      internalContext: {
        transactionId: subject.transactionId,
        businessLine: subject.businessLine,
        transactionType: subject.transactionType,
      },
    });
  }
}

/**
 * A small closed set of failure reasons, for the metric label.
 *
 * Bounded deliberately: a label taken from an error message would have
 * unbounded cardinality and would put amounts and identifiers into Prometheus.
 */
function reasonOf(error: unknown): string {
  const code = (error as { code?: string } | null)?.code;
  switch (code) {
    case 'INSUFFICIENT_BALANCE':
      return 'insufficient_balance';
    case 'INVALID_STATE_TRANSITION':
      return 'invalid_state';
    case 'NOT_FOUND':
      return 'not_found';
    case 'BUSINESS_RULE_VIOLATION':
      return 'business_rule';
    case 'LEDGER_UNBALANCED':
      return 'unbalanced';
    case 'NO_ACTIVE_RULE':
      return 'no_active_rule';
    case 'OPTIMISTIC_LOCK_FAILED':
      return 'concurrent_settlement';
    default:
      return 'internal';
  }
}
