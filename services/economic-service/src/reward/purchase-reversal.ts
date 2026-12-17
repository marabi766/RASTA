import { getOrganizationId } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import type { Prisma, SettlementReversalStatus, TransactionStatus } from '../generated/prisma';
import { ORDER_SOURCE_TYPE } from '../transaction/recorded-sources';

type PurchaseReview =
  { status: 'PENDING' | 'APPLIED'; rewardIds: string[] } | { status: 'REJECTED'; rewardIds: [] };

type Evidence = {
  status: TransactionStatus;
  cases: SettlementReversalStatus[];
  fullyReversed: boolean;
  rewardIds: string[];
};

/**
 * Internal review only. Resolve the buyer's order from economic records, never
 * from a return event or a reversal's source reference. No reversal or
 * inconsistent evidence yields null. A rejected case alone affects no grants.
 */
export async function readPurchaseReversal(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  orderId: string,
  settlementId: string,
): Promise<PurchaseReview | null> {
  if (!organizationId || !orderId || !settlementId || getOrganizationId() !== organizationId)
    return null;

  // Aggregate cases separately so multiple rules never multiply reversed sums.
  // PostgreSQL sums bigint as numeric. No amounts or subjects leave this read.
  const rows = await db.$queryRaw<Evidence[]>`
    SELECT t.status, evidence.cases,
           evidence.gross = s.gross_amount_minor AS "fullyReversed",
           ARRAY(
             SELECT DISTINCT g.id
             FROM reward g
             JOIN reward_rule rule ON rule.id = g.rule_id
              AND (rule.organization_id = ${organizationId} OR rule.organization_id IS NULL)
              AND rule.trigger_event = g.trigger_event
              AND rule.reward_type = 'POINTS' AND rule.credit_per_point_minor IS NULL
             WHERE g.organization_id = ${organizationId}
               AND g.trigger_event = 'ORDER_COMPLETED' AND g.source_reference = t.source_reference
               AND g.points > 0 AND NOT g.monetised AND g.credit_amount_minor = 0
               AND g.journal_id IS NULL AND g.currency = t.currency
             ORDER BY g.id
           ) AS "rewardIds"
    FROM "transaction" t
    JOIN settlement s ON s.transaction_id = t.id AND s.id = ${settlementId}
     AND s.organization_id = ${organizationId} AND s.payer_organization_id = ${organizationId}
     AND s.payee_organization_id = t.counterparty_organization_id
     AND s.gross_amount_minor = t.gross_amount_minor
     AND s.commission_amount_minor = t.commission_amount_minor
     AND s.net_amount_minor = t.net_amount_minor AND s.currency = t.currency
    CROSS JOIN LATERAL (
      SELECT array_agg(DISTINCT r.status::text) AS cases,
             COALESCE(sum(r.gross_minor) FILTER (WHERE r.status = 'APPLIED'), 0) AS gross,
             COALESCE(sum(r.commission_minor) FILTER (WHERE r.status = 'APPLIED'), 0) AS commission,
             COALESCE(sum(r.net_minor) FILTER (WHERE r.status = 'APPLIED'), 0) AS net
        FROM settlement_reversal r
        LEFT JOIN journal j ON j.id = r.journal_id AND j.organization_id = ${organizationId}
         AND j.transaction_id = t.id AND j.journal_type = 'SETTLEMENT_REVERSAL'
       WHERE r.organization_id = ${organizationId}
         AND r.transaction_id = t.id AND r.settlement_id = s.id
      HAVING bool_and((CASE WHEN r.status = 'APPLIED' THEN
               j.id IS NOT NULL AND r.gross_minor > 0 AND r.commission_minor >= 0
               AND r.net_minor >= 0 AND r.gross_minor = r.commission_minor::numeric + r.net_minor
             WHEN r.status IN ('OPEN', 'PROPOSED', 'REJECTED') THEN r.journal_id IS NULL
             ELSE FALSE END) IS TRUE)
    ) evidence
    WHERE t.organization_id = ${organizationId} AND t.counterparty_organization_id <> ${organizationId}
      AND t.source_type = ${ORDER_SOURCE_TYPE} AND t.source_reference = ${orderId}
      AND t.transaction_type = ${ORDER_OBLIGATION_TYPE}::"TransactionType"
      AND t.business_line = 'PARTS' AND t.currency = 'IRR' AND t.gross_amount_minor > 0
      AND t.gross_amount_minor = t.commission_amount_minor::numeric + t.net_amount_minor
      AND evidence.gross <= s.gross_amount_minor AND evidence.net <= s.net_amount_minor
      AND evidence.commission <= s.commission_amount_minor
      AND NOT EXISTS (
        SELECT 1 FROM settlement_creation_quarantine q WHERE q.transaction_id = t.id
      )
  `;
  const [row] = rows;
  if (!row || rows.length !== 1) return null;
  const { status, cases, fullyReversed, rewardIds } = row;

  // An applied partial reversal still matters after another request is rejected
  // or while another proposal awaits approval. Never prorate or debit points.
  if (cases.includes('APPLIED')) {
    if (status !== (fullyReversed ? 'REVERSED' : 'PARTIALLY_REVERSED')) return null;
    return { status: 'APPLIED', rewardIds };
  }
  if (status !== 'SETTLED') return null;
  if (cases.includes('OPEN') || cases.includes('PROPOSED')) return { status: 'PENDING', rewardIds };
  if (cases.length === 1 && cases[0] === 'REJECTED') return { status: 'REJECTED', rewardIds: [] };
  return null;
}
