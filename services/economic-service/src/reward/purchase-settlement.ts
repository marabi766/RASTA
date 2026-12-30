import { getOrganizationId } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import type { Prisma, Settlement, Transaction } from '../generated/prisma';
import { ORDER_SOURCE_TYPE } from '../transaction/recorded-sources';
import type { PurchasePointsReader } from './purchase-points';

type PurchaseRow = Pick<
  Settlement,
  | 'id'
  | 'transactionId'
  | 'organizationId'
  | 'payerOrganizationId'
  | 'payeeOrganizationId'
  | 'grossAmountMinor'
  | 'commissionAmountMinor'
  | 'netAmountMinor'
  | 'currency'
> &
  Pick<
    Transaction,
    'sourceType' | 'sourceReference' | 'transactionType' | 'businessLine' | 'status'
  > & {
    legCount: bigint;
    payerLegs: bigint;
    payeeLegs: bigint;
    commissionLegs: bigint;
  };

/** Check purchase evidence and exclusions in one snapshot. */
export function purchaseSettlementReader(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  platformOrganizationId: string | undefined,
): PurchasePointsReader['settlement'] {
  const platform = platformOrganizationId?.trim() ? platformOrganizationId : null;
  return async (organizationId, orderId) => {
    // Raw SQL needs both the caller check and explicit scope on every relation.
    if (!organizationId || !orderId || getOrganizationId() !== organizationId) return null;

    const rows = await db.$queryRaw<PurchaseRow[]>`
      SELECT s.id, s.transaction_id AS "transactionId", s.organization_id AS "organizationId",
             s.payer_organization_id AS "payerOrganizationId",
             s.payee_organization_id AS "payeeOrganizationId",
             s.gross_amount_minor AS "grossAmountMinor",
             s.commission_amount_minor AS "commissionAmountMinor",
             s.net_amount_minor AS "netAmountMinor", s.currency,
             t.source_type AS "sourceType", t.source_reference AS "sourceReference",
             t.transaction_type AS "transactionType", t.business_line AS "businessLine", t.status,
             posting.*
        FROM "transaction" t
        JOIN settlement s ON s.transaction_id = t.id
         AND s.organization_id = ${organizationId}
         AND s.payer_organization_id = ${organizationId}
         AND s.payee_organization_id = t.counterparty_organization_id
         AND s.gross_amount_minor = t.gross_amount_minor
         AND s.commission_amount_minor = t.commission_amount_minor
         AND s.net_amount_minor = t.net_amount_minor
         AND s.currency = t.currency
         AND s.settled_at = t.settled_at
        JOIN journal j ON j.id = s.journal_id AND j.organization_id = ${organizationId}
         AND j.transaction_id = t.id AND j.journal_type = 'SETTLEMENT'
         AND j.reverses_id IS NULL AND j.id <> ''
         AND j.posted_by = s.settled_by AND j.posted_by <> ''
         AND j.posted_at = s.settled_at
        -- Keep even an invalid payer hold visible. Filtering on release here
        -- would let an unresolved hold fall through to the direct wallet path.
        LEFT JOIN wallet_hold h ON h.organization_id = ${organizationId}
         AND h.reference_type = 'TRANSACTION' AND h.reference = t.id
        -- Count the entire buyer-owned journal. A foreign or unmatched leg
        -- must still count against the exact posting, even if its account
        -- is outside the parties we can verify for this settlement.
        CROSS JOIN LATERAL (
          SELECT COUNT(*) AS "legCount",
                 COUNT(*) FILTER (
                   WHERE e.direction = 'DEBIT' AND e.amount_minor = t.gross_amount_minor
                     AND a.organization_id = ${organizationId} AND a.account_type = 'LIABILITY'
                     AND ((h.id IS NULL AND a.purpose = 'WALLET')
                       OR (h.id IS NOT NULL AND a.purpose = 'ESCROW'))
                 ) AS "payerLegs",
                 COUNT(*) FILTER (
                   WHERE e.direction = 'CREDIT' AND e.amount_minor = t.net_amount_minor
                     AND a.organization_id = s.payee_organization_id
                     AND a.purpose = 'WALLET' AND a.account_type = 'LIABILITY'
                 ) AS "payeeLegs",
                 COUNT(*) FILTER (
                   WHERE e.direction = 'CREDIT' AND e.amount_minor = t.commission_amount_minor
                     AND a.organization_id = ${platform}
                     AND a.purpose = 'COMMISSION_REVENUE' AND a.account_type = 'REVENUE'
                 ) AS "commissionLegs"
            FROM ledger_entry e
            LEFT JOIN ledger_account a ON a.id = e.account_id
             AND a.organization_id = e.organization_id
             AND a.organization_id IN (${organizationId}, s.payee_organization_id, ${platform})
             AND a.currency = e.currency AND e.currency = t.currency AND e.posted_at = j.posted_at
           WHERE e.journal_id = j.id AND j.organization_id = ${organizationId}
        ) posting
       WHERE t.organization_id = ${organizationId}
         AND t.source_type = ${ORDER_SOURCE_TYPE}
         AND t.source_reference = ${orderId}
         -- Match lockedPurchaseReader's full set of links. A reversed settlement
         -- still belongs to this order even when it fails the posting checks.
         AND 1 = (
           SELECT COUNT(*) FROM "transaction" candidate
           JOIN settlement linked ON linked.transaction_id = candidate.id
            AND linked.organization_id = ${organizationId}
           WHERE candidate.organization_id = ${organizationId}
             AND candidate.source_type = ${ORDER_SOURCE_TYPE}
             AND candidate.source_reference = ${orderId}
         )
         AND t.transaction_type = ${ORDER_OBLIGATION_TYPE}::"TransactionType"
         AND t.business_line = 'PARTS' AND t.status = 'SETTLED' AND t.currency = 'IRR'
         AND (
           -- A direct wallet debit must have no hold history.
           (t.held_at IS NULL AND h.id IS NULL
            AND NOT EXISTS (
              SELECT 1 FROM transaction_hold_reconciliation c WHERE c.transaction_id = t.id
            ))
           OR
           (h.status = 'RELEASED' AND h.resolved_journal_id = j.id AND h.wallet_id <> ''
            AND h.currency = t.currency AND h.amount_minor = t.gross_amount_minor
            AND h.placed_journal_id <> '' AND h.placed_journal_id <> j.id
            -- A previous refund to the payer may precede a fresh hold.
            AND NOT EXISTS (
              SELECT 1 FROM wallet_hold other
              WHERE other.organization_id = ${organizationId}
                AND other.reference_type = 'TRANSACTION' AND other.reference = t.id
                AND other.id <> h.id
                AND (other.status <> 'REFUNDED' OR other.resolved_journal_id = j.id)
            )
            -- The wallet's funding proof binds the unreversed FUNDS_HELD
            -- journal to this transaction. Also require the exact payer legs
            -- and a debit from that same escrow account at settlement.
            AND wallet_hold_funded(h.id)
            AND EXISTS (
              SELECT 1 FROM wallet w
              JOIN journal placement ON placement.id = h.placed_journal_id
               AND placement.organization_id = ${organizationId} AND placement.reverses_id IS NULL
              JOIN ledger_account cash ON cash.id = w.ledger_account_id
               AND cash.organization_id = ${organizationId} AND cash.currency = t.currency
               AND cash.account_type = 'LIABILITY' AND cash.purpose = 'WALLET'
              JOIN ledger_account escrow ON escrow.organization_id = ${organizationId}
               AND escrow.currency = t.currency AND escrow.account_type = 'LIABILITY'
               AND escrow.purpose = 'ESCROW'
              WHERE w.id = h.wallet_id AND w.organization_id = ${organizationId}
                AND w.currency = t.currency
                AND (
                  SELECT COUNT(*) = 2
                     AND COUNT(*) FILTER (WHERE e.direction = 'DEBIT' AND e.account_id = cash.id) = 1
                     AND COUNT(*) FILTER (WHERE e.direction = 'CREDIT' AND e.account_id = escrow.id) = 1
                     AND COUNT(*) FILTER (WHERE e.organization_id = ${organizationId}
                       AND e.currency = t.currency AND e.posted_at = placement.posted_at
                       AND e.amount_minor = t.gross_amount_minor) = 2
                  FROM ledger_entry e
                  WHERE placement.organization_id = ${organizationId} AND e.journal_id = placement.id
                )
                AND (
                  SELECT COUNT(*) = 1 AND bool_and(e.account_id = escrow.id
                     AND e.currency = t.currency AND e.amount_minor = t.gross_amount_minor)
                  FROM ledger_entry e
                  WHERE e.organization_id = ${organizationId} AND e.journal_id = j.id
                    AND e.direction = 'DEBIT'
                )
            ))
         )
         AND NOT EXISTS (
           SELECT 1 FROM journal reversal
            WHERE reversal.organization_id = ${organizationId} AND reversal.reverses_id = j.id
         )
         -- Legacy settlements can remain SETTLED with unproven settlement or commission rows.
         AND NOT EXISTS (
           SELECT 1 FROM settlement_creation_quarantine q
            WHERE q.transaction_id = t.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM settlement_reversal r
            WHERE r.organization_id = ${organizationId}
              AND (r.transaction_id = t.id OR r.settlement_id = s.id)
              -- Only a rejected, unposted case on this exact pair is harmless.
              AND (r.status IS DISTINCT FROM 'REJECTED' OR r.journal_id IS NOT NULL
                   OR r.transaction_id IS DISTINCT FROM t.id OR r.settlement_id IS DISTINCT FROM s.id)
         )
    `;
    const [row] = rows;
    if (!row || rows.length !== 1) return null;

    // The join proves the shared fields equal. Keep bigint values out of JSON.
    const {
      id,
      transactionId,
      payerOrganizationId,
      payeeOrganizationId,
      sourceType,
      sourceReference,
      transactionType,
      businessLine,
      status,
      legCount,
      payerLegs,
      payeeLegs,
      commissionLegs,
      ...money
    } = row;
    const { grossAmountMinor: gross, netAmountMinor: net, commissionAmountMinor: fee } = money;
    const expectedPayee = net > 0n ? 1n : 0n;
    const expectedCommission = fee > 0n ? 1n : 0n;
    if (
      gross <= 0n ||
      net < 0n ||
      fee < 0n ||
      gross !== net + fee ||
      (fee > 0n && !platform) ||
      payerLegs !== 1n ||
      payeeLegs !== expectedPayee ||
      commissionLegs !== expectedCommission ||
      legCount !== 1n + expectedPayee + expectedCommission
    )
      return null;

    return {
      ...money,
      id,
      transactionId,
      payerOrganizationId,
      payeeOrganizationId,
      reversalClear: true,
      transaction: {
        ...money,
        id: transactionId,
        counterpartyOrganizationId: payeeOrganizationId,
        sourceType,
        sourceReference,
        transactionType,
        businessLine,
        status,
      },
    };
  };
}
