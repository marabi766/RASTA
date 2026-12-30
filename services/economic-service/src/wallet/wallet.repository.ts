import { Injectable } from '@nestjs/common';
import type { HistoryDimensions } from '../config/province-profile';
import { Prisma, type WalletHold } from '../generated/prisma';
import { transactionHistorySql } from '../shared/history';
import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { RastaError, runUnscoped } from '@rasta/nest-common';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { balancesFrom, type Balances } from './balances';
import type { HoldRow } from '../shared/views';
import type { ListHoldsQuery } from './dto';

const HOLD_LIST_LIMIT = 100;

/**
 * What a hold this service places is for: `wallet_hold.reference_type`. The
 * reference is a transaction's id for one, a payment intent's for the other.
 */
export type HoldPurpose = 'TRANSACTION' | 'PAYMENT_REFUND';

/**
 * Wallet persistence, and the concurrency control the whole domain rests on.
 *
 * Two methods here are the reason this file exists rather than the queries
 * living in the service: {@link lock} and {@link recomputeFromLedger}. Both are
 * raw SQL, and both are raw SQL for reasons that are not about performance.
 */
@Injectable()
export class WalletRepository {
  constructor(private readonly prisma: PrismaService) {}

  get client(): ExtendedPrismaClient {
    return this.prisma.client;
  }

  // ==========================================================================
  // Locking
  // ==========================================================================

  /**
   * Takes a row lock on each wallet, in ascending id order.
   *
   * **Ascending id order is the deadlock control** (ADR-031). A settlement
   * locks the payer's wallet and the payee's; two settlements in opposite
   * directions between the same pair would, if each locked "mine first", each
   * hold what the other needs. Sorting by id means every transaction in the
   * system requests the same pair in the same sequence, which makes that cycle
   * *structurally impossible* rather than merely unlikely.
   *
   * Raw SQL because Prisma has no expression for `FOR UPDATE`, and the
   * correctness of every balance change rests on it: without the lock, two
   * concurrent holds both read the same available balance, both find it
   * sufficient, and both succeed — which is the overspend the mandatory
   * concurrency test in docs/10 § 10.12 exists to catch.
   *
   * Single-tenant payments bind the organization directly in the raw SQL.
   * Settlements can lock two organizations' wallets after checking both ids.
   */
  async lock(
    tx: ExtendedPrismaClient,
    walletIds: readonly string[],
    organizationId?: string,
  ): Promise<LockedWallet[]> {
    if (walletIds.length === 0) return [];
    const ordered = [...new Set(walletIds)].sort();

    const scope =
      organizationId === undefined
        ? Prisma.empty
        : Prisma.sql`AND organization_id = ${organizationId}`;
    return runUnscoped(
      organizationId === undefined
        ? 'a settlement locks the payer and payee wallets, which belong to two organizations'
        : 'the wallet lock explicitly filters by the requesting organization',
      () =>
        tx.$queryRaw<LockedWallet[]>`
          SELECT id,
                 organization_id       AS "organizationId",
                 currency,
                 ledger_account_id     AS "ledgerAccountId",
                 status,
                 ledger_balance_minor    AS "ledgerBalanceMinor",
                 pending_balance_minor   AS "pendingBalanceMinor",
                 available_balance_minor AS "availableBalanceMinor"
          FROM wallet
          WHERE id = ANY(${ordered}) ${scope}
          ORDER BY id
          FOR UPDATE
        `,
    );
  }

  // ==========================================================================
  // Balances
  // ==========================================================================

  /**
   * Recomputes the three balances from the ledger and stores them.
   *
   * **Recomputed, never incremented** (ADR-034). `balance = balance + amount`
   * is a read-modify-write: two concurrent writers read the same value and one
   * update is lost. Recomputation makes the stored figure a function of the
   * ledger and nothing else.
   *
   * **The caller must hold the wallet's row lock ({@link lock}) from before it
   * posted.** Recomputation alone does not remove the race. Under READ
   * COMMITTED the sum below is read from the statement's snapshot; a second
   * writer that blocks on the first one's row lock re-checks only the `WHERE`
   * when it wakes, not the sum, so it writes a total that lacks the first
   * writer's entries. Locking before posting serialises the writers, and each
   * one's statement then starts after the other committed (economic batch 2,
   * item a).
   *
   * One statement rather than read-then-write, so there is no window between
   * the two, and it deliberately reads `ledger_entry` rather than trusting any
   * previous value.
   *
   * The `available` figure it computes is what `ck_wallet_balances` then
   * validates. A negative result — a wallet that somehow spent more than it
   * had — fails the constraint and rolls the whole transaction back rather
   * than being stored.
   *
   * A result past `BIGINT` is refused as a business rule, not left to the
   * database (Codex review of PR #121, finding 1). Each amount is capped on
   * the way in, but a balance is a sum: an empty wallet topped up by 2^63 − 1
   * and then by 1 wrote 2^63 into `BIGINT`, failed as a numeric overflow and
   * reached the caller as a 500 — or, in the reward consumer, as a transient
   * retry that could never succeed. The sums are compared in `numeric`, where
   * they cannot overflow, and a wallet that would pass the bound is not
   * updated at all.
   */
  async recomputeFromLedger(
    tx: ExtendedPrismaClient,
    wallet: { id: string; organizationId: string; currency: string },
  ): Promise<Balances> {
    const rows = await runUnscoped(
      'a settlement recomputes both counterparties balances inside one transaction',
      () =>
        tx.$queryRaw<RawBalances[]>`
          UPDATE wallet w
             SET available_balance_minor = b.wallet_balance,
                 pending_balance_minor   = b.escrow_balance,
                 ledger_balance_minor    = b.wallet_balance + b.escrow_balance,
                 updated_at              = (now() AT TIME ZONE 'UTC')
            FROM (
              SELECT
                COALESCE(SUM(CASE WHEN a.purpose = 'WALLET' THEN s.balance ELSE 0 END), 0)
                  AS wallet_balance,
                COALESCE(SUM(CASE WHEN a.purpose = 'ESCROW' THEN s.balance ELSE 0 END), 0)
                  AS escrow_balance
              FROM ledger_account a
              LEFT JOIN LATERAL (
                SELECT COALESCE(SUM(
                         CASE WHEN e.direction = 'CREDIT' THEN e.amount_minor
                              ELSE -e.amount_minor END), 0) AS balance
                  FROM ledger_entry e
                 WHERE e.account_id = a.id
              ) s ON TRUE
             WHERE a.organization_id = ${wallet.organizationId}
               AND a.currency        = ${wallet.currency}
               AND a.purpose IN ('WALLET', 'ESCROW')
            ) b
           WHERE w.id = ${wallet.id}
             AND b.wallet_balance + b.escrow_balance <= ${MAX_BALANCE}::numeric
             AND b.wallet_balance <= ${MAX_BALANCE}::numeric
             AND b.escrow_balance <= ${MAX_BALANCE}::numeric
        RETURNING w.available_balance_minor AS "availableBalanceMinor",
                  w.pending_balance_minor   AS "pendingBalanceMinor",
                  w.ledger_balance_minor    AS "ledgerBalanceMinor"
        `,
    );

    const row = rows[0];
    if (!row) {
      const exists = await runUnscoped('the recompute tells a missing wallet from a full one', () =>
        tx.wallet.count({ where: { id: wallet.id } }),
      );
      if (exists === 0) {
        throw new Error(`Wallet ${wallet.id} disappeared while recomputing its balances`);
      }
      throw walletBalanceLimit(wallet.id);
    }
    return balancesFrom(BigInt(row.availableBalanceMinor), BigInt(row.pendingBalanceMinor));
  }

  // ==========================================================================
  // Wallets
  // ==========================================================================

  findByOrganization(organizationId: string, currency: string) {
    return this.client.wallet.findUnique({
      where: { organizationId_currency: { organizationId, currency } },
    });
  }

  /**
   * Finds a counterparty's wallet without a tenant scope.
   *
   * A settlement credits the payee, who is by definition another organization.
   * The reason is written out because this is one of the few places on the
   * platform where reading another tenant's row is correct — and the *only*
   * thing done with it is to credit it.
   */
  findByOrganizationUnscoped(tx: ExtendedPrismaClient, organizationId: string, currency: string) {
    return runUnscoped(
      'a settlement must credit the payee wallet, which belongs to the counterparty organization',
      () =>
        tx.wallet.findUnique({
          where: { organizationId_currency: { organizationId, currency } },
        }),
    );
  }

  findById(id: string) {
    return this.client.wallet.findUnique({ where: { id } });
  }

  create(
    tx: ExtendedPrismaClient,
    data: {
      id: string;
      organizationId: string;
      currency: string;
      ledgerAccountId: string;
    },
  ) {
    return runUnscoped(
      'a wallet may be opened for a counterparty organization during settlement',
      () => tx.wallet.create({ data }),
    );
  }

  countActive() {
    return runUnscoped('operational gauge spanning tenants; no tenant ever sees it', () =>
      this.client.wallet.count({ where: { status: 'ACTIVE' } }),
    );
  }

  /** A page of wallets for the reconciliation to check. */
  pageForAudit(
    skip: number,
    take: number,
    client: Pick<ExtendedPrismaClient, 'wallet'> = this.client,
  ) {
    return runUnscoped('the wallet/ledger reconciliation is a platform-wide integrity check', () =>
      client.wallet.findMany({
        orderBy: { id: 'asc' },
        skip,
        take,
        select: {
          id: true,
          organizationId: true,
          currency: true,
          ledgerAccountId: true,
          ledgerBalanceMinor: true,
          pendingBalanceMinor: true,
          availableBalanceMinor: true,
        },
      }),
    );
  }

  // ==========================================================================
  // Holds
  // ==========================================================================

  createHold(
    tx: ExtendedPrismaClient,
    data: {
      id: string;
      organizationId: string;
      walletId: string;
      amountMinor: bigint;
      currency: string;
      reference: string;
      referenceType: string;
      placedJournalId: string;
      placedAt: Date;
      placedBy: string;
    },
  ) {
    return runUnscoped(
      'a hold is placed on the payer wallet during a cross-tenant settlement',
      () => tx.walletHold.create({ data }),
    );
  }

  /**
   * Resolves a hold, but only while it is still ACTIVE.
   *
   * The `status: 'ACTIVE'` in the filter is the whole point: `updateMany`
   * reports how many rows it changed, so two concurrent attempts to release the
   * same hold produce one success and one zero-row result. Without it, both
   * would "succeed" and the second would post a second journal releasing money
   * that had already moved.
   */
  async resolveHold(
    tx: ExtendedPrismaClient,
    hold: Pick<
      WalletHold,
      | 'id'
      | 'walletId'
      | 'organizationId'
      | 'reference'
      | 'referenceType'
      | 'amountMinor'
      | 'currency'
    >,
    data: {
      status: 'RELEASED' | 'REFUNDED';
      resolvedJournalId: string;
      resolvedAt: Date;
      resolvedBy: string;
      resolutionNote?: string | null;
    },
  ): Promise<number> {
    const result = await runUnscoped(
      'a hold is resolved during a settlement that spans two organizations',
      () =>
        tx.walletHold.updateMany({
          where: {
            id: hold.id,
            organizationId: hold.organizationId,
            walletId: hold.walletId,
            reference: hold.reference,
            referenceType: hold.referenceType,
            amountMinor: hold.amountMinor,
            currency: hold.currency,
            status: 'ACTIVE',
          },
          data,
        }),
    );
    return result.count;
  }

  /**
   * The ACTIVE hold of one obligation: for this purpose, this organization's,
   * on a wallet of its own, as `transaction_holds` asks in SQL. `reference` is
   * free text and unique only per wallet, so a hold for something else or of
   * someone else may name the same id; it is not this obligation's, and neither
   * settles, refunds nor replays as it (#762 r2, F2). Every part is required, so
   * no caller can ask a looser question.
   */
  findActiveHold(
    tx: ExtendedPrismaClient,
    key: {
      walletId: string;
      organizationId: string;
      reference: string;
      referenceType: HoldPurpose;
    },
  ) {
    const { walletId, organizationId, reference, referenceType } = key;
    return runUnscoped('a hold lookup happens inside a cross-tenant settlement', () =>
      tx.walletHold.findFirst({
        where: {
          walletId,
          organizationId,
          reference,
          referenceType,
          status: 'ACTIVE',
          wallet: { organizationId },
        },
      }),
    );
  }

  findHoldById(
    tx: ExtendedPrismaClient,
    id: string,
    organizationId: string,
  ): Promise<WalletHold | null> {
    return runUnscoped('a hold lookup happens inside a cross-tenant settlement', () =>
      tx.walletHold.findUnique({ where: { id, organizationId } }),
    );
  }

  /** Whether a journal really moved this hold's amount into escrow (`wallet_hold_funded`). */
  async isHoldFunded(tx: ExtendedPrismaClient, holdId: string): Promise<boolean> {
    const rows = await runUnscoped(
      'a hold is resolved on the authority of either party, and this asks only about that hold',
      () => tx.$queryRaw<{ funded: boolean }[]>`SELECT wallet_hold_funded(${holdId}) AS funded`,
    );
    return rows[0]?.funded === true;
  }

  /** The hold a `FUNDS_HELD` journal placed, in the caller's organization. */
  findHoldPlacedBy(journalId: string) {
    return this.client.walletHold.findFirst({ where: { placedJournalId: journalId } });
  }

  /** Public history only. Escrow accounting and recovery must see every hold. */
  listHolds(
    organizationId: string,
    walletId: string,
    status: ListHoldsQuery['status'],
    dimensions: HistoryDimensions,
  ): Promise<HoldRow[]> {
    // Prove the transaction belongs to this tenant and a selected domain before limiting.
    const visibility = Prisma.sql`AND (
          h.reference_type = 'PAYMENT_REFUND' OR (
            h.reference_type = 'TRANSACTION' AND EXISTS (
              SELECT 1 FROM "transaction" t
              WHERE t.organization_id = h.organization_id AND t.id = h.reference
                AND ${transactionHistorySql(dimensions)}
            )
          )
        )`;
    return this.client.$queryRaw<HoldRow[]>(Prisma.sql`
      SELECT h.id, h.wallet_id AS "walletId", h.amount_minor AS "amountMinor",
             h.currency, h.status, h.reference, h.reference_type AS "referenceType",
             h.placed_at AS "placedAt", h.placed_by AS "placedBy",
             h.resolved_at AS "resolvedAt", h.resolution_note AS "resolutionNote"
      FROM wallet_hold h
      WHERE h.organization_id = ${organizationId} AND h.wallet_id = ${walletId}
        ${status ? Prisma.sql`AND h.status = ${status}::"HoldStatus"` : Prisma.empty}
        ${visibility}
      ORDER BY h.placed_at DESC, h.id DESC
      LIMIT ${HOLD_LIST_LIMIT}
    `);
  }

  /**
   * A wallet owner's escrow account, if it has one — read only.
   *
   * For the reconciliation, which must compare `pendingBalance` with it
   * (relation 2) and must never create an account while doing so, as
   * `LedgerService.resolveAccount` would.
   */
  findEscrowAccount(
    organizationId: string,
    currency: string,
    client: Pick<ExtendedPrismaClient, 'ledgerAccount'> = this.client,
  ) {
    return runUnscoped('the wallet/ledger reconciliation is a platform-wide integrity check', () =>
      client.ledgerAccount.findUnique({
        where: {
          organizationId_purpose_currency: { organizationId, purpose: 'ESCROW', currency },
        },
        select: { id: true },
      }),
    );
  }

  /**
   * All active holds count towards pending, including payment refunds. A
   * transaction hold also needs its own unreversed funding journal and the
   * payer's exact obligation. Keep a failed match in the sum and flag it:
   * filtering it out could hide a bad reference or two offsetting errors.
   * The transaction id is unique, so the join cannot multiply a hold.
   */
  async auditActiveHolds(
    wallet: Pick<LockedWallet, 'id' | 'organizationId'>,
    snapshot: Pick<ExtendedPrismaClient, '$queryRaw'>,
  ): Promise<HoldAudit | undefined> {
    const [result] = await runUnscoped(
      'the reconciliation checks one payer wallet from the read-only audit page',
      () => snapshot.$queryRaw<HoldAudit[]>`
        SELECT COALESCE(SUM(h.amount_minor), 0) = w.pending_balance_minor AS "totalMatches",
               COUNT(*) FILTER (WHERE h.reference_type = 'TRANSACTION'
                                  AND wallet_hold_funded(h.id) IS NOT TRUE) = 0 AS funded,
               COUNT(*) FILTER (WHERE h.reference_type = 'TRANSACTION'
                                  AND t.id IS NULL) = 0 AS "termsMatch"
          FROM wallet w
          LEFT JOIN wallet_hold h ON h.wallet_id = w.id AND h.status = 'ACTIVE'
          LEFT JOIN "transaction" t ON h.reference_type = 'TRANSACTION'
                                   AND t.id = h.reference
                                   AND t.organization_id = w.organization_id
                                   AND h.organization_id = w.organization_id
                                   AND t.currency = w.currency AND h.currency = w.currency
                                   AND t.gross_amount_minor = h.amount_minor AND h.amount_minor > 0
         WHERE w.id = ${wallet.id} AND w.organization_id = ${wallet.organizationId}
         GROUP BY w.id, w.pending_balance_minor
      `,
    );
    return result;
  }

  /** Σ of active holds on a wallet — the cross-check for `pendingBalance`. */
  async activeHoldTotal(
    walletId: string,
    client: Pick<ExtendedPrismaClient, 'walletHold'> = this.client,
  ): Promise<bigint> {
    const result = await runUnscoped(
      'the wallet/ledger reconciliation is a platform-wide integrity check',
      () =>
        client.walletHold.aggregate({
          where: { walletId, status: 'ACTIVE' },
          _sum: { amountMinor: true },
        }),
    );
    return result._sum.amountMinor ?? 0n;
  }

  countActiveHolds() {
    return runUnscoped('operational gauge spanning tenants; no tenant ever sees it', () =>
      this.client.walletHold.count({ where: { status: 'ACTIVE' } }),
    );
  }
}

/** `BIGINT`'s bound as the decimal text a `numeric` comparison takes. */
const MAX_BALANCE = MAX_AMOUNT_MINOR.toString();

/**
 * A movement that would take a wallet past what `BIGINT` stores. A verdict,
 * not a fault: the same movement fails the same way every time, so a consumer
 * dead-letters it rather than retrying it.
 */
export function walletBalanceLimit(walletId: string): RastaError {
  return RastaError.businessRule(
    'This movement would take the wallet past the largest balance it can hold',
    { walletId, reason: WALLET_BALANCE_LIMIT },
  );
}

export const WALLET_BALANCE_LIMIT = 'WALLET_BALANCE_LIMIT';

export function isWalletBalanceLimit(error: unknown): boolean {
  return error instanceof RastaError && error.internalContext?.reason === WALLET_BALANCE_LIMIT;
}

export interface LockedWallet {
  id: string;
  organizationId: string;
  currency: string;
  ledgerAccountId: string;
  status: string;
  ledgerBalanceMinor: bigint;
  pendingBalanceMinor: bigint;
  availableBalanceMinor: bigint;
}

interface HoldAudit {
  totalMatches: boolean;
  funded: boolean;
  termsMatch: boolean;
}

interface RawBalances {
  availableBalanceMinor: bigint;
  pendingBalanceMinor: bigint;
  ledgerBalanceMinor: bigint;
}
