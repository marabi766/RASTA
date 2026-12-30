import { ID_PREFIXES, prefixedIdSchema, ULID_REGEX } from '@rasta/contracts';
import { getOrganizationId, RastaError, tryGetContext } from '@rasta/nest-common';
import { z } from 'zod';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import { SERVICE_NAME } from '../config/env';
import { Prisma, type SettlementReversalStatus, type TransactionStatus } from '../generated/prisma';
import { settlementIdSchema } from '../settlement/dto';
import { ORDER_SOURCE_TYPE } from '../transaction/recorded-sources';
import { createRewardRuleSchema, MAX_PURCHASE_REVERSALS } from './dto';

type PurchaseReview =
  { status: 'PENDING' | 'APPLIED'; rewardIds: string[] } | { status: 'REJECTED'; rewardIds: [] };

type Grant = { id: string; userId?: string; ruleId?: string; points?: number };
type Evaluation = {
  userId: string;
  rules: { ruleId: string; reservedPoints: number | null }[];
};
export const purchaseReversalStatuses = [
  'PENDING',
  'PARTIALLY_APPLIED',
  'APPLIED',
  'REJECTED',
] as const;
export type PurchaseReversalStatus = (typeof purchaseReversalStatuses)[number];
export type PurchaseReversal = {
  status: PurchaseReversalStatus;
  hasPendingCase: boolean;
};
type Snapshot = PurchaseReversal & {
  grants: Grant[];
  evaluation: Evaluation | null;
};
type SnapshotLookup =
  | { orderId: string; settlementId: string | undefined }
  | { orderId: string; settlementId: undefined; platformOrganizationId: string | null }
  | { grantId: string };

type ReversalEvidence = {
  status: TransactionStatus;
  cases: SettlementReversalStatus[];
  fullyReversed: boolean;
};
type Evidence = ReversalEvidence & {
  grants: Grant[];
  evaluation: Evaluation | null;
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
  // The ID-only reader has no service-only guard and always requires both keys.
  if (!settlementId) return null;
  const snapshot = await readPurchaseReversalSnapshot(
    db,
    organizationId,
    { orderId, settlementId },
    false,
  );
  if (!snapshot) return null;
  if (snapshot.status === 'REJECTED') return { status: 'REJECTED', rewardIds: [] };
  return {
    status: snapshot.status === 'PARTIALLY_APPLIED' ? 'APPLIED' : snapshot.status,
    rewardIds: snapshot.grants.map(({ id }) => id),
  };
}

/** A member breakdown is restricted to this service's tenant-bound system context. */
export async function readPurchaseReversalGrants(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  orderId: string,
  settlementId?: string,
): Promise<Snapshot | null> {
  if (!canReviewPurchases(organizationId)) return null;
  return readPurchaseReversalSnapshot(db, organizationId, { orderId, settlementId }, true);
}

/** A compensation must prove every refund posting in the same snapshot as
 * the grants. The platform owner comes from economic configuration only. */
export async function readPurchaseCompensationGrants(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  orderId: string,
  platformOrganizationId: string | undefined,
): Promise<Snapshot | null> {
  if (!canReviewPurchases(organizationId)) return null;
  return readPurchaseReversalSnapshot(
    db,
    organizationId,
    {
      orderId,
      settlementId: undefined,
      platformOrganizationId: platformOrganizationId?.trim() ? platformOrganizationId : null,
    },
    true,
  );
}

const grantIdSchema = prefixedIdSchema(ID_PREFIXES.reward);

/** Economic SYSTEM only. A shared order reference is insufficient: the requested
 * grant must itself survive the purchase filters and reversal verification. */
export async function readPurchaseReversalByGrant(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  grantId: string,
): Promise<Snapshot | null> {
  if (!canReviewPurchases(organizationId) || !grantIdSchema.safeParse(grantId).success) return null;
  const snapshot = await readPurchaseReversalSnapshot(db, organizationId, { grantId }, true);
  return snapshot?.grants.some(({ id }) => id === grantId) ? snapshot : null;
}

function canReviewPurchases(organizationId: string): boolean {
  const caller = tryGetContext();
  return (
    caller?.authType === 'SERVICE' &&
    caller.callerService === SERVICE_NAME &&
    caller.roles.includes('SYSTEM') &&
    !!organizationId?.trim() &&
    caller.organizationId === organizationId
  );
}

const worklistQuery = z.strictObject({
  limit: z.number().int().min(1).max(100).prefault(25),
  cursor: settlementIdSchema.optional(),
});
type WorklistItem = {
  orderId: string;
  settlementId: string;
  status: Exclude<PurchaseReversalStatus, 'REJECTED'>;
};
type PendingItem = WorklistItem & {
  openCaseCount: number;
  proposedCaseCount: number;
};
type AppliedItem = WorklistItem & {
  status: 'PARTIALLY_APPLIED' | 'APPLIED';
  hasPendingCase: boolean;
  appliedGrossMinor: bigint;
  appliedNetMinor: bigint;
  appliedCommissionMinor: bigint;
  remainingGrossMinor: bigint;
  remainingNetMinor: bigint;
  remainingCommissionMinor: bigint;
};
type Page<T> = { items: T[]; nextCursor?: string };

function settlementPage<T extends WorklistItem>(rows: T[], limit: number): Page<T> {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return rows.length > limit && last ? { items, nextCursor: last.settlementId } : { items };
}

const appliedCoverage = Prisma.sql`('APPLIED' = ANY(cases) AND
  ((status = 'REVERSED' AND "fullyReversed")
    OR (status = 'PARTIALLY_REVERSED' AND NOT "fullyReversed")))`;
const hasPendingSibling = Prisma.sql`('OPEN' = ANY(cases) OR 'PROPOSED' = ANY(cases))`;
const settledWithoutApplication = Prisma.sql`(status = 'SETTLED' AND NOT ('APPLIED' = ANY(cases)))`;
const settledOrApplied = Prisma.sql`${settledWithoutApplication} OR ${appliedCoverage}`;
const pendingOnly = Prisma.sql`${settledWithoutApplication} AND ${hasPendingSibling}`;

const pendingQuery = worklistQuery.extend({
  postedGrantsOnly: z.boolean().optional(),
  proposedOnly: z.boolean().optional(),
});

const applicationsQuery = worklistQuery.extend({
  pendingCaseOnly: z.boolean().optional(),
  outstandingOnly: z.boolean().optional(),
  reservationPointMismatchOnly: z.boolean().optional(),
  missingReservationDetailOnly: z.boolean().optional(),
  outsideFrozenSetOnly: z.boolean().optional(),
});

// Keep discovery and the per-settlement breakdown on the same evidence.
function purchaseEvaluation(organizationId: string): Prisma.Sql {
  return Prisma.sql`e.organization_id = ${organizationId} AND e.source_reference = t.source_reference
    AND e.trigger_event = 'ORDER_COMPLETED' AND e.origin = 'EVENT'
    AND e.outcome = 'EVALUATED' AND e.subject_user_id IS NOT NULL`;
}

function frozenRule(organizationId: string): Prisma.Sql {
  return Prisma.sql`rule.id = ANY(e.rule_ids)
    AND (rule.organization_id = ${organizationId} OR rule.organization_id IS NULL)
    AND rule.trigger_event = e.trigger_event
    AND rule.reward_type = 'POINTS' AND rule.credit_per_point_minor IS NULL`;
}

function purchaseGrant(organizationId: string): Prisma.Sql {
  return Prisma.sql`g.organization_id = ${organizationId}
    AND g.trigger_event = 'ORDER_COMPLETED' AND g.source_reference = t.source_reference
    AND g.points > 0 AND NOT g.monetised AND g.credit_amount_minor = 0
    AND g.journal_id IS NULL AND g.currency = t.currency`;
}

function purchaseGrantRule(organizationId: string): Prisma.Sql {
  return Prisma.sql`rule.id = g.rule_id
    AND (rule.organization_id = ${organizationId} OR rule.organization_id IS NULL)
    AND rule.trigger_event = g.trigger_event
    AND rule.reward_type = 'POINTS' AND rule.credit_per_point_minor IS NULL`;
}

// A frozen evaluation or a reservation alone is not a posted grant.
function hasPostedPurchaseGrant(organizationId: string): Prisma.Sql {
  return Prisma.sql`AND EXISTS (
    SELECT 1 FROM reward g
    JOIN reward_rule rule ON ${purchaseGrantRule(organizationId)}
    WHERE ${purchaseGrant(organizationId)}
  )`;
}

// Only an evaluated purchase establishes a frozen pair to compare against.
// Equal points or a separate matching grant cannot clear a substitution.
function grantOutsideFrozenSet(organizationId: string): Prisma.Sql {
  return Prisma.sql`AND EXISTS (
    SELECT 1 FROM reward g
    JOIN reward_rule rule ON ${purchaseGrantRule(organizationId)}
    JOIN reward_source_evaluation e ON ${purchaseEvaluation(organizationId)}
    WHERE ${purchaseGrant(organizationId)}
      AND btrim(e.subject_user_id) <> '' AND btrim(g.user_id) <> '' AND btrim(rule.id) <> ''
      AND (g.user_id <> e.subject_user_id OR rule.id <> ALL(e.rule_ids))
  )`;
}

const reservationDetailKey = Prisma.sql`d.organization_id = e.organization_id
  AND d.trigger_event = e.trigger_event AND d.source_reference = e.source_reference
  AND d.rule_id = rule.id`;

const ulidSuffix = ULID_REGEX.source.slice(1);
const frozenRulePattern = `^RWR_${ulidSuffix}`;
export const frozenRuleIdSchema = z.string().regex(new RegExp(frozenRulePattern));

/** One row per frozen purchase. The evaluation, reservation and grant are
 * keyed by source, so collapse verified settlements before joining them.
 * A grant to another subject cannot discharge this reservation.
 */
export function verifiedFrozenRulePurchases(
  organizationId: string,
  ruleId: string,
): Prisma.Sql | null {
  if (!canReviewPurchases(organizationId) || !frozenRuleIdSchema.safeParse(ruleId).success)
    return null;
  return Prisma.sql`
    ${verifiedPurchases(organizationId, { view: 'applied', cursor: undefined })}
    SELECT t.settlements, g.points AS posted_points, d.points AS reserved_points
    FROM (
      SELECT source_reference, currency, count(*) AS settlements
      FROM verified WHERE ${appliedCoverage}
      GROUP BY source_reference, currency
    ) t
    JOIN reward_source_evaluation e ON ${purchaseEvaluation(organizationId)}
    JOIN reward_rule rule ON rule.id = ${ruleId} AND ${frozenRule(organizationId)}
    LEFT JOIN reward_purchase_reservation_detail d ON ${reservationDetailKey}
    LEFT JOIN reward g ON ${purchaseGrant(organizationId)}
      AND g.rule_id = rule.id AND g.user_id = e.subject_user_id AND btrim(g.id) <> ''
    WHERE btrim(e.subject_user_id) <> ''
  `;
}

// Each filter can match a different rule on the same settlement. A posted
// grant closes its gap. Only a known reservation can establish a mismatch.
function frozenRuleIssue(
  organizationId: string,
  issue: 'outstanding' | 'mismatch' | 'missingDetail',
): Prisma.Sql {
  const grant = Prisma.sql`${purchaseGrant(organizationId)}
    AND g.rule_id = rule.id AND g.user_id = e.subject_user_id`;
  const condition =
    issue === 'outstanding'
      ? Prisma.sql`NOT EXISTS (SELECT 1 FROM reward g WHERE ${grant})`
      : Prisma.sql`EXISTS (
          SELECT 1 FROM reward g
          LEFT JOIN reward_purchase_reservation_detail d
            ON d.rule_id = g.rule_id AND ${reservationDetailKey}
          WHERE ${grant} AND ${
            issue === 'missingDetail'
              ? Prisma.sql`d.rule_id IS NULL`
              : Prisma.sql`d.points > 0 AND g.points <> d.points`
          }
        )`;
  return Prisma.sql`AND EXISTS (
    SELECT 1 FROM reward_source_evaluation e
    JOIN reward_rule rule ON ${frozenRule(organizationId)}
    WHERE ${purchaseEvaluation(organizationId)}
      AND btrim(e.subject_user_id) <> '' AND btrim(rule.id) <> ''
      AND ${condition}
  )`;
}

/** SYSTEM review of verified applications, including those with no pending
 * siblings. All IRR amounts use the same verified cases as the status.
 * Keep PostgreSQL's numeric sums exact until bounded by the bigint settlement.
 */
export async function readAppliedPurchaseReversals(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  query: z.input<typeof applicationsQuery> = {},
): Promise<Page<AppliedItem> | null> {
  if (!canReviewPurchases(organizationId)) return null;
  const parsed = applicationsQuery.safeParse(query);
  if (!parsed.success) return null;
  const {
    limit,
    cursor,
    pendingCaseOnly,
    outstandingOnly,
    reservationPointMismatchOnly,
    missingReservationDetailOnly,
    outsideFrozenSetOnly,
  } = parsed.data;
  const rows = await db.$queryRaw<AppliedItem[]>`
    ${verifiedPurchases(organizationId, { cursor, view: 'applied' })}
    SELECT source_reference AS "orderId", settlement_id AS "settlementId",
           CASE status WHEN 'REVERSED' THEN 'APPLIED' ELSE 'PARTIALLY_APPLIED' END AS status,
           ${hasPendingSibling} AS "hasPendingCase",
           applied_gross::bigint AS "appliedGrossMinor",
           applied_net::bigint AS "appliedNetMinor",
           applied_commission::bigint AS "appliedCommissionMinor",
           (gross_amount_minor - applied_gross)::bigint AS "remainingGrossMinor",
           (net_amount_minor - applied_net)::bigint AS "remainingNetMinor",
           (commission_amount_minor - applied_commission)::bigint AS "remainingCommissionMinor"
    FROM verified t
    WHERE ${appliedCoverage}
      ${pendingCaseOnly ? Prisma.sql`AND ${hasPendingSibling}` : Prisma.empty}
      ${outstandingOnly ? frozenRuleIssue(organizationId, 'outstanding') : Prisma.empty}
      ${reservationPointMismatchOnly ? frozenRuleIssue(organizationId, 'mismatch') : Prisma.empty}
      ${missingReservationDetailOnly ? frozenRuleIssue(organizationId, 'missingDetail') : Prisma.empty}
      ${outsideFrozenSetOnly ? grantOutsideFrozenSet(organizationId) : Prisma.empty}
    ORDER BY settlement_id ASC
    LIMIT ${limit + 1}
  `;
  return settlementPage(rows, limit);
}

/**
 * SYSTEM discovery only. proposedOnly selects settlements with at least one
 * proposal, retaining the counts of all pending siblings on each settlement.
 * Seek by immutable settlement ID, even if the previous case has since closed.
 * The optional grant check exposes no grant details, subjects or amounts.
 */
export async function readPurchaseReversalWorklist(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  query: z.input<typeof pendingQuery> = {},
): Promise<Page<PendingItem> | null> {
  if (!canReviewPurchases(organizationId)) return null;
  const parsed = pendingQuery.safeParse(query);
  if (!parsed.success) return null;
  const { limit, cursor, postedGrantsOnly, proposedOnly } = parsed.data;
  const rows = await db.$queryRaw<PendingItem[]>`
    ${verifiedPurchases(organizationId, { cursor, view: 'pending', postedGrantsOnly })}
    SELECT source_reference AS "orderId", settlement_id AS "settlementId",
           CASE status WHEN 'SETTLED' THEN 'PENDING'
                       WHEN 'REVERSED' THEN 'APPLIED'
                       ELSE 'PARTIALLY_APPLIED' END AS status,
           open_cases::int AS "openCaseCount", proposed_cases::int AS "proposedCaseCount"
    FROM verified
    WHERE (${settledOrApplied})
      ${proposedOnly ? Prisma.sql`AND proposed_cases > 0` : Prisma.empty}
    ORDER BY settlement_id ASC
    LIMIT ${limit + 1}
  `;
  return settlementPage(rows, limit);
}

const grantPattern = `^${ID_PREFIXES.reward}_${ulidSuffix}`;
const orderPattern = `^${ID_PREFIXES.order}_${ulidSuffix}`;
const settlementPattern = `^STL_${ulidSuffix}`;
const reversalPattern = `^SRV_${ulidSuffix}`;
const orderIdSchema = prefixedIdSchema(ID_PREFIXES.order);
export const reversalIdSchema = z.string().regex(new RegExp(reversalPattern));
const caseQuery = worklistQuery.extend({
  cursor: reversalIdSchema.optional(),
});
const caseLookup = z.strictObject({
  orderId: orderIdSchema,
  settlementId: settlementIdSchema,
  query: caseQuery,
});
type PendingCase = { reversalId: string; status: 'OPEN' | 'PROPOSED' };
type AppliedCase = {
  reversalId: string;
  grossMinor: bigint;
  commissionMinor: bigint;
  netMinor: bigint;
};

const caseReference = z.object({
  reversalId: reversalIdSchema,
  orderId: orderIdSchema,
  settlementId: settlementIdSchema,
  status: z.enum(['OPEN', 'PROPOSED', 'APPLIED']),
});

/** SYSTEM reconciliation by exact case ID. Status belongs to this case, even
 * when a sibling has already reversed part or all of the purchase. */
export async function readPurchaseReversalCase(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  reversalId: string,
): Promise<z.output<typeof caseReference> | null> {
  if (!canReviewPurchases(organizationId) || !reversalIdSchema.safeParse(reversalId).success)
    return null;
  const rows = await db.$queryRaw<unknown[]>`
    ${verifiedPurchases(organizationId, { reversalId })}
    SELECT reversal_id AS "reversalId", source_reference AS "orderId",
           settlement_id AS "settlementId", case_status AS status
    FROM verified
    WHERE ${settledOrApplied}
  `;
  if (rows.length !== 1) return null;
  const result = caseReference.safeParse(rows[0]);
  return result.success && result.data.reversalId === reversalId ? result.data : null;
}

/** SYSTEM only. A resolved case disappears even if it was the cursor.
 * A verified settlement with no remaining pending cases gives an empty page.
 * Proposal amounts and reasons are never part of this review.
 */
export async function readPendingPurchaseReversalCases(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  orderId: string,
  settlementId: string,
  query: z.input<typeof caseQuery> = {},
): Promise<Page<PendingCase> | null> {
  if (!canReviewPurchases(organizationId)) return null;
  const parsed = caseLookup.safeParse({ orderId, settlementId, query });
  if (!parsed.success) return null;
  const { limit, cursor } = parsed.data.query;
  const rows = await db.$queryRaw<(PendingCase | { reversalId: null })[]>`
    ${verifiedPurchases(organizationId, { orderId, settlementId, caseView: 'pending' })}
    SELECT r.id AS "reversalId", r.status::text AS status
    FROM (SELECT id, settlement_id FROM verified WHERE ${settledOrApplied}) v
    LEFT JOIN settlement_reversal r ON r.organization_id = ${organizationId}
     AND r.transaction_id = v.id AND r.settlement_id = v.settlement_id
     AND r.status IN ('OPEN', 'PROPOSED')
     ${cursor ? Prisma.sql`AND r.id > ${cursor}` : Prisma.empty}
    ORDER BY r.id ASC
    LIMIT ${limit + 1}
  `;
  return casePage(rows, limit, ({ reversalId, status }) => ({ reversalId, status }));
}

/** SYSTEM only. Verify the entire settlement before seeking by case ID, so a
 * reused journal across the page boundary invalidates every page. The left
 * join distinguishes an exhausted page from absent or inconsistent evidence.
 * No member, source reference, journal ID or free text leaves this read.
 */
export async function readAppliedPurchaseReversalCases(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  orderId: string,
  settlementId: string,
  query: z.input<typeof caseQuery> = {},
): Promise<Page<AppliedCase> | null> {
  if (!canReviewPurchases(organizationId)) return null;
  const parsed = caseLookup.safeParse({ orderId, settlementId, query });
  if (!parsed.success) return null;
  const { limit, cursor } = parsed.data.query;
  const rows = await db.$queryRaw<(AppliedCase | { reversalId: null })[]>`
    ${verifiedPurchases(organizationId, { orderId, settlementId, caseView: 'applied' })}
    SELECT r.id AS "reversalId", r.gross_minor AS "grossMinor",
           r.commission_minor AS "commissionMinor", r.net_minor AS "netMinor"
    FROM (SELECT id, settlement_id FROM verified WHERE ${appliedCoverage}) v
    LEFT JOIN settlement_reversal r ON r.organization_id = ${organizationId}
     AND r.transaction_id = v.id AND r.settlement_id = v.settlement_id
     AND r.status = 'APPLIED'
     ${cursor ? Prisma.sql`AND r.id > ${cursor}` : Prisma.empty}
    ORDER BY r.id ASC
    LIMIT ${limit + 1}
  `;
  return casePage(rows, limit, ({ reversalId, grossMinor, commissionMinor, netMinor }) => ({
    reversalId,
    grossMinor,
    commissionMinor,
    netMinor,
  }));
}

function casePage<T extends { reversalId: string }>(
  rows: (T | { reversalId: null })[],
  limit: number,
  project: (row: T) => T,
): Page<T> | null {
  if (!rows.length) return null;
  const items = rows
    .slice(0, limit)
    .flatMap((row) => (row.reversalId === null ? [] : [project(row)]));
  const last = items.at(-1);
  return rows.length > limit && last ? { items, nextCursor: last.reversalId } : { items };
}

// The transaction and settlement amounts must match in candidates. Validate
// every pending sibling in discovery just as we would an exact reference.
const validCaseAmounts = Prisma.sql`CASE r.status
  WHEN 'OPEN' THEN r.gross_minor IS NULL AND r.commission_minor IS NULL AND r.net_minor IS NULL
  WHEN 'PROPOSED' THEN r.gross_minor > 0 AND r.commission_minor >= 0 AND r.net_minor >= 0
    AND r.gross_minor = r.commission_minor::numeric + r.net_minor
    AND r.commission_minor <= t.commission_amount_minor AND r.net_minor <= t.net_amount_minor
  WHEN 'APPLIED' THEN TRUE
  ELSE FALSE END`;

/** Recheck the funding accepted by purchase-settlement against the original
 * posting, even when compensation is requested via a later reversal.
 */
function originalPurchaseFunding(organizationId: string): Prisma.Sql {
  return Prisma.sql`(
    -- A direct settlement has no hold history (including legacy
    -- reconciliation) and no payer escrow leg on its posting.
    (t.held_at IS NULL AND h.id IS NULL
     AND NOT EXISTS (
       SELECT 1 FROM transaction_hold_reconciliation c WHERE c.transaction_id = t.id
     )
     AND NOT EXISTS (
       SELECT 1 FROM ledger_entry e
       JOIN ledger_account a ON a.id = e.account_id AND a.organization_id = ${organizationId}
       WHERE e.organization_id = ${organizationId} AND e.journal_id = original.id
         AND a.purpose = 'ESCROW'
     ))
    OR
    (h.id <> '' AND h.status = 'RELEASED' AND h.resolved_journal_id = original.id AND h.wallet_id <> ''
     AND h.currency = t.currency AND h.amount_minor = t.gross_amount_minor
     AND h.placed_journal_id <> '' AND h.placed_journal_id <> original.id
     -- A previous refund to the payer may precede a fresh hold.
     AND NOT EXISTS (
       SELECT 1 FROM wallet_hold other
       WHERE other.organization_id = ${organizationId}
         AND other.reference_type = 'TRANSACTION' AND other.reference = t.id
         AND other.id <> h.id
         AND (other.status IS DISTINCT FROM 'REFUNDED' OR other.resolved_journal_id = original.id)
     )
     -- The wallet's funding proof binds the unreversed FUNDS_HELD
     -- journal to this transaction. Also require the exact payer legs
     -- and a debit from that same escrow account at settlement.
     AND wallet_hold_funded(h.id)
     AND EXISTS (
       SELECT 1 FROM wallet w
       JOIN journal placement ON placement.id = h.placed_journal_id
        AND placement.organization_id = ${organizationId} AND placement.reverses_id IS NULL
        AND placement.transaction_id = t.id AND placement.journal_type = 'FUNDS_HELD'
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
              AND COUNT(*) FILTER (WHERE e.currency = t.currency
                AND e.amount_minor = t.gross_amount_minor) = 2
           FROM ledger_entry e
           WHERE e.organization_id = ${organizationId} AND e.journal_id = placement.id
         )
         AND (
           SELECT COUNT(*) = 1 AND bool_and(e.account_id = escrow.id
              AND e.currency = t.currency AND e.amount_minor = t.gross_amount_minor)
           FROM ledger_entry e
           WHERE e.organization_id = ${organizationId} AND e.journal_id = original.id
             AND e.direction = 'DEBIT'
         )
     ))
  )`;
}

/** Count the entire buyer-owned journal, including unmatched entries. Refunds
 * credit the payer wallet even when the purchase was funded from escrow. */
function postedRefund(organizationId: string, platform: string | null): Prisma.Sql {
  return Prisma.sql`j.reverses_id IS NULL AND j.id <> '' AND (
    SELECT COUNT(*) = 1 + CASE WHEN r.net_minor > 0 THEN 1 ELSE 0 END
                        + CASE WHEN r.commission_minor > 0 THEN 1 ELSE 0 END
       AND COUNT(*) FILTER (
         WHERE e.direction = 'CREDIT' AND e.amount_minor = r.gross_minor
           AND a.organization_id = ${organizationId} AND a.purpose = 'WALLET'
           AND a.account_type = 'LIABILITY'
       ) = 1
       AND COUNT(*) FILTER (
         WHERE e.direction = 'DEBIT' AND e.amount_minor = r.net_minor
           AND a.organization_id = t.payee_organization_id AND a.purpose = 'WALLET'
           AND a.account_type = 'LIABILITY'
       ) = CASE WHEN r.net_minor > 0 THEN 1 ELSE 0 END
       AND COUNT(*) FILTER (
         WHERE e.direction = 'DEBIT' AND e.amount_minor = r.commission_minor
           AND a.organization_id = ${platform} AND a.purpose = 'COMMISSION_REVENUE'
           AND a.account_type = 'REVENUE'
       ) = CASE WHEN r.commission_minor > 0 THEN 1 ELSE 0 END
      FROM ledger_entry e
      LEFT JOIN ledger_account a ON a.id = e.account_id
       AND a.organization_id = e.organization_id
       AND a.organization_id IN (${organizationId}, t.payee_organization_id, ${platform})
       AND a.currency = e.currency AND e.currency = t.currency AND e.posted_at = j.posted_at
     WHERE e.journal_id = j.id AND j.organization_id = ${organizationId}
  )`;
}

/** Count ambiguity before filtering a detail lookup. For discovery, use a
 * semi-join so matching siblings never multiply settlements or applied sums.
 * Both paths check all sibling journals and exact amounts in the same snapshot.
 */
function verifiedPurchases(
  organizationId: string,
  lookup:
    | (SnapshotLookup & { caseView?: 'applied' | 'pending' })
    | { reservation: true; caseView: 'applied' | 'pending' }
    | { reversalId: string }
    | { cursor: string | undefined; view: 'applied' }
    | { cursor: string | undefined; view: 'pending'; postedGrantsOnly: boolean | undefined },
): Prisma.Sql {
  const detail = !('view' in lookup);
  const exact = 'reversalId' in lookup;
  // Grants and reservations identify an order, even when compensation starts
  // from a specific reversal. Only a pinned settlement can disambiguate a review.
  const reliesOnOrder =
    'reservation' in lookup ||
    'grantId' in lookup ||
    ('orderId' in lookup && lookup.settlementId === undefined);
  const caseScope =
    exact || (detail && lookup.caseView === 'pending')
      ? Prisma.sql`r.status IN ('APPLIED', 'OPEN', 'PROPOSED')`
      : Prisma.sql`r.status = 'APPLIED'`;
  // Count tenant-local matches before checking links or status. Restrict only
  // the candidate purchase, never the sibling evidence used to verify it.
  const target = exact
    ? Prisma.sql`JOIN (
        SELECT id, transaction_id, settlement_id, status, count(*) OVER () AS matches,
               gross_minor, commission_minor, net_minor
        FROM settlement_reversal
        WHERE organization_id = ${organizationId} AND id = ${lookup.reversalId}
      ) r ON r.transaction_id = t.id AND r.settlement_id = s.id
       AND r.matches = 1 AND ${validCaseAmounts}`
    : Prisma.empty;
  const validIds = Prisma.sql`AND t.source_reference ~ ${orderPattern} AND s.id ~ ${settlementPattern}`;
  let selection: Prisma.Sql;
  if (exact) {
    selection = validIds;
  } else if ('reservation' in lookup) {
    // The lateral lookup counts all candidate settlements for this evaluation.
    selection = Prisma.sql`AND t.source_reference = e.source_reference`;
  } else if ('grantId' in lookup) {
    // Count all tenant-local rows before eligibility checks. A duplicate ID
    // must not resolve even if only one of its orders has a reversal.
    selection = Prisma.sql`AND t.source_reference = (
      SELECT min(anchor.source_reference) FROM reward anchor
      WHERE anchor.organization_id = ${organizationId} AND anchor.id = ${lookup.grantId}
      HAVING count(*) = 1
    )`;
  } else if (detail) {
    selection = Prisma.sql`AND t.source_reference = ${lookup.orderId}
        AND (${lookup.settlementId === undefined} OR s.id = ${lookup.settlementId ?? null})`;
  } else {
    selection = Prisma.sql`${validIds}
        ${lookup.view === 'pending' && lookup.postedGrantsOnly ? hasPostedPurchaseGrant(organizationId) : Prisma.empty}
        ${lookup.cursor ? Prisma.sql`AND s.id > ${lookup.cursor}` : Prisma.empty}
        AND EXISTS (
          SELECT 1 FROM settlement_reversal sibling
          WHERE sibling.organization_id = ${organizationId}
            AND sibling.transaction_id = t.id AND sibling.settlement_id = s.id
            AND ${
              lookup.view === 'applied'
                ? Prisma.sql`sibling.status = 'APPLIED'`
                : Prisma.sql`sibling.status IN ('OPEN', 'PROPOSED')`
            }
        )`;
  }
  return Prisma.sql`
    WITH candidates AS (
      SELECT t.id, t.status, t.source_reference, t.currency, s.id AS settlement_id,
             -- Match purchase-settlement.ts without hiding ambiguous candidates from count(*).
             EXISTS (
               SELECT 1 FROM journal original
               -- Keep unresolved holds visible so they cannot qualify as direct payments.
               LEFT JOIN wallet_hold h ON h.organization_id = ${organizationId}
                AND h.reference_type = 'TRANSACTION' AND h.reference = original.transaction_id
                WHERE original.organization_id = ${organizationId} AND original.id = s.journal_id
                  AND original.transaction_id = t.id AND original.journal_type = 'SETTLEMENT'
                  AND original.reverses_id IS NULL AND original.id <> ''
                  AND original.posted_by = s.settled_by AND original.posted_by <> ''
                  AND original.posted_at = s.settled_at AND s.settled_at = t.settled_at
                  AND ${originalPurchaseFunding(organizationId)}
                  AND NOT EXISTS (
                    SELECT 1 FROM journal reversal
                     WHERE reversal.organization_id = ${organizationId} AND reversal.reverses_id = original.id
                  )
             ) AS original_posted,
             s.payee_organization_id, s.gross_amount_minor, s.commission_amount_minor, s.net_amount_minor
             ${exact ? Prisma.sql`, r.id AS reversal_id, r.status::text AS case_status` : Prisma.empty}
             ${detail ? Prisma.sql`, count(*) OVER () AS matches` : Prisma.empty}
      FROM "transaction" t
      JOIN settlement s ON s.transaction_id = t.id
       AND s.organization_id = ${organizationId} AND s.payer_organization_id = ${organizationId}
       AND s.payee_organization_id = t.counterparty_organization_id
       AND s.gross_amount_minor = t.gross_amount_minor
       AND s.commission_amount_minor = t.commission_amount_minor
       AND s.net_amount_minor = t.net_amount_minor AND s.currency = t.currency
      ${target}
      WHERE t.organization_id = ${organizationId} AND t.counterparty_organization_id <> ${organizationId}
        AND t.source_type = ${ORDER_SOURCE_TYPE}
        AND t.transaction_type = ${ORDER_OBLIGATION_TYPE}::"TransactionType"
        AND t.business_line = 'PARTS' AND t.currency = 'IRR' AND t.gross_amount_minor > 0
        AND t.gross_amount_minor = t.commission_amount_minor::numeric + t.net_amount_minor
        ${selection}
        AND NOT EXISTS (
          SELECT 1 FROM settlement_creation_quarantine q WHERE q.transaction_id = t.id
        )
    ), verified AS (
      SELECT t.*, evidence.cases, evidence.open_cases, evidence.proposed_cases,
             evidence.gross AS applied_gross,
             evidence.net AS applied_net, evidence.commission AS applied_commission,
             evidence.gross = t.gross_amount_minor AS "fullyReversed"
      FROM candidates t
      CROSS JOIN LATERAL (
        SELECT array_agg(DISTINCT r.status::text) AS cases,
               count(*) FILTER (WHERE r.status = 'OPEN') AS open_cases,
               count(*) FILTER (WHERE r.status = 'PROPOSED') AS proposed_cases,
               COALESCE(sum(r.gross_minor) FILTER (WHERE r.status = 'APPLIED'), 0) AS gross,
               COALESCE(sum(r.commission_minor) FILTER (WHERE r.status = 'APPLIED'), 0) AS commission,
               COALESCE(sum(r.net_minor) FILTER (WHERE r.status = 'APPLIED'), 0) AS net
          FROM settlement_reversal r
          LEFT JOIN journal j ON j.id = r.journal_id AND j.organization_id = ${organizationId}
           AND j.transaction_id = t.id AND j.journal_type = 'SETTLEMENT_REVERSAL'
           -- Keep a voided case in the aggregate so bool_and rejects the entire purchase.
           AND NOT EXISTS (
             SELECT 1 FROM journal reversal
              WHERE reversal.organization_id = ${organizationId} AND reversal.reverses_id = j.id
           )
         WHERE r.organization_id = ${organizationId}
           AND r.transaction_id = t.id AND r.settlement_id = t.settlement_id
        HAVING count(r.journal_id) = count(DISTINCT r.journal_id)
           ${
             'reservation' in lookup && lookup.caseView === 'pending'
               ? Prisma.sql`AND bool_and((r.status = 'REJECTED' OR ${validCaseAmounts}) IS TRUE)`
               : Prisma.empty
           }
           ${
             exact || (detail && lookup.caseView)
               ? Prisma.sql`AND count(*) FILTER (WHERE ${caseScope}) =
                   count(DISTINCT r.id) FILTER (WHERE ${caseScope} AND r.id ~ ${reversalPattern})`
               : Prisma.empty
           }
           AND bool_and((CASE WHEN r.status = 'APPLIED' THEN
                 j.id IS NOT NULL AND r.gross_minor > 0 AND r.commission_minor >= 0
                 AND r.net_minor >= 0 AND r.gross_minor = r.commission_minor::numeric + r.net_minor
                 ${
                   'platformOrganizationId' in lookup
                     ? Prisma.sql`AND ${postedRefund(organizationId, lookup.platformOrganizationId)}`
                     : Prisma.empty
                 }
               WHEN r.status IN ('OPEN', 'PROPOSED', 'REJECTED') THEN r.journal_id IS NULL
               ELSE FALSE END) IS TRUE)
      ) evidence
      WHERE ${detail ? Prisma.sql`t.matches = 1 AND` : Prisma.empty} btrim(t.settlement_id) <> ''
        AND t.original_posted
        ${reliesOnOrder ? Prisma.sql`AND ${noOtherSettlement(organizationId)}` : Prisma.empty}
        ${'grantId' in lookup ? Prisma.sql`AND t.source_reference ~ ${orderPattern} AND t.settlement_id ~ ${settlementPattern}` : Prisma.empty}
        AND evidence.gross <= t.gross_amount_minor AND evidence.net <= t.net_amount_minor
        AND evidence.commission <= t.commission_amount_minor
    )
  `;
}

const ownedAppliedReversal = z.object({
  organizationId: z.string(),
  userId: z.string(),
  fullyReversed: z.boolean(),
  hasPendingCase: z.boolean(),
});

const ownedReversalCase = ownedAppliedReversal.extend({
  reversalId: reversalIdSchema,
  caseStatus: caseReference.shape.status,
});

const ownedReversalGrant = ownedReversalCase.extend({
  grantCount: z.int().positive(),
  grantId: grantIdSchema,
  ruleId: frozenRuleIdSchema,
  points: createRewardRuleSchema.shape.points,
  compensationPoints: z.int().negative().nullable(),
});

const reservationRuleIds = z
  .array(frozenRuleIdSchema)
  .nonempty()
  .refine((ids) => new Set(ids).size === ids.length);

const ownedReversalReservation = ownedReversalCase.extend({
  ruleIds: reservationRuleIds,
  grantCount: z.null(),
  grantId: z.null(),
  ruleId: z.null(),
  points: z.null(),
  compensationPoints: z.null(),
});

export interface OwnedReversedPurchase {
  grantId: string;
  reversal: Pick<PurchaseReversal, 'hasPendingCase'> & { status: 'APPLIED' | 'PARTIALLY_APPLIED' };
  grants: { grantId: string; points: number; compensationPoints: number | null }[];
}

export type OwnedPurchaseByReversal =
  | OwnedReversedPurchase
  | { grantId: null; evaluation: 'EVALUATED'; reversal: OwnedReversedPurchase['reversal'] };

export type PendingPurchaseByReversal = {
  reversal: { status: 'PENDING'; hasPendingCase: true };
} & ({ grantId: string } | { grantId: null; evaluation: 'EVALUATED' });

function pendingPurchase(
  row: z.infer<typeof ownedReversalCase> & { grantId: string | null },
  includePending: boolean,
): PendingPurchaseByReversal | null {
  if (!includePending || !row.hasPendingCase) return null;
  const reversal = { status: 'PENDING', hasPendingCase: true } as const;
  return row.grantId === null
    ? { grantId: null, evaluation: 'EVALUATED', reversal }
    : { grantId: row.grantId, reversal };
}

function appliedReversal(
  row: z.infer<typeof ownedAppliedReversal>,
): OwnedReversedPurchase['reversal'] {
  return {
    status: row.fullyReversed ? 'APPLIED' : 'PARTIALLY_APPLIED',
    hasPendingCase: row.hasPendingCase,
  };
}

// Match purchase-settlement.ts. Count all tenant order links before checking
// transaction type, business line, amounts or posting evidence on the candidate.
function noOtherSettlement(organizationId: string): Prisma.Sql {
  return Prisma.sql`1 = (
    SELECT count(*) FROM "transaction" other
    JOIN settlement s ON s.organization_id = ${organizationId} AND s.transaction_id = other.id
    WHERE other.organization_id = ${organizationId} AND other.source_type = ${ORDER_SOURCE_TYPE}
      AND other.source_reference = t.source_reference
  )`;
}

// Check the entire source, including grants that fail the posted evidence joins.
// Neither a mismatched grant nor an orphan offset can fall back to a reservation.
function completeUnpostedReservation(organizationId: string): Prisma.Sql {
  return Prisma.sql`btrim(e.event_id) <> '' AND e.occurred_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM reward g
        WHERE g.organization_id = e.organization_id AND g.trigger_event = e.trigger_event
          AND g.source_reference = e.source_reference
      )
      AND NOT EXISTS (
        SELECT 1 FROM reward_purchase_reservation_compensation_detail c
        WHERE c.organization_id = e.organization_id AND c.trigger_event = e.trigger_event
          AND c.source_reference = e.source_reference
      )
      AND (SELECT count(*) = cardinality(e.rule_ids)
                  AND count(DISTINCT d.rule_id) = cardinality(e.rule_ids)
                  AND bool_and((rule.id COLLATE "C" ~ ${frozenRulePattern} AND btrim(d.period_key) <> ''
                       AND d.points BETWEEN 1 AND ${createRewardRuleSchema.shape.points.maxValue}) IS TRUE)
           FROM reward_purchase_reservation_detail d
           LEFT JOIN reward_rule rule ON rule.id = d.rule_id AND ${frozenRule(organizationId)}
           WHERE d.organization_id = e.organization_id AND d.trigger_event = e.trigger_event
             AND d.source_reference = e.source_reference)`;
}

// Both the exact case lookup and the posted list must prove the same grant set.
function postedPurchaseGrants(organizationId: string): Prisma.Sql {
  return Prisma.sql`
      SELECT g.id, g.rule_id, g.points, g.grant_count, g.granted_at, c.compensation_points
      FROM (
        -- Count all posted grants before the joins can hide a mismatched sibling.
        SELECT r.*, count(*) OVER ()::int AS grant_count
        FROM reward r
        WHERE r.organization_id = ${organizationId} AND r.trigger_event = e.trigger_event
          AND r.source_reference = t.source_reference
      ) g
      JOIN reward_rule rule ON ${purchaseGrantRule(organizationId)}
      JOIN reward_purchase_reservation_detail d ON ${reservationDetailKey}
        AND d.period_key = g.period_key AND btrim(d.period_key) <> '' AND d.points = g.points
      LEFT JOIN reward_purchase_reservation_compensation_detail c
        ON c.organization_id = d.organization_id AND c.trigger_event = d.trigger_event
        AND c.source_reference = d.source_reference AND c.rule_id = d.rule_id
      WHERE ${purchaseGrant(organizationId)}
        AND g.user_id = e.subject_user_id AND g.rule_id = ANY(e.rule_ids) AND g.occurred_at = e.occurred_at
        AND (c.rule_id IS NULL OR (c.reserved_points = d.points AND c.compensation_points < 0))
        AND (SELECT count(*) = cardinality(e.rule_ids)
                    AND count(DISTINCT sibling.rule_id) = cardinality(e.rule_ids)
                    AND bool_and((sibling.rule_id = ANY(e.rule_ids)) IS TRUE)
             FROM reward_purchase_reservation_detail sibling
             WHERE sibling.organization_id = e.organization_id AND sibling.trigger_event = e.trigger_event
               AND sibling.source_reference = e.source_reference)
  `;
}

// Collapse siblings before the page limit. An applied refund can have no
// recorded point offset, so eligibility never requires a compensation row.
function postedPurchaseEvidence(organizationId: string, view: 'posted' | 'pending'): Prisma.Sql {
  const projection =
    view === 'pending'
      ? Prisma.sql`(array_agg(g.id ORDER BY g.granted_at DESC, g.id DESC))[1] AS "grantId"`
      : Prisma.sql`jsonb_agg(jsonb_build_object(
             'grantId', g.id, 'points', g.points, 'compensationPoints', g.compensation_points
           ) ORDER BY g.granted_at DESC, g.id DESC) AS grants`;
  // Only a genuinely unposted source may return a null grant anchor.
  const beforePosting =
    view === 'pending'
      ? Prisma.sql`OR (count(*) = 0 AND ${completeUnpostedReservation(organizationId)})`
      : Prisma.empty;
  return Prisma.sql`CROSS JOIN LATERAL (
    SELECT ${projection}
    FROM (${postedPurchaseGrants(organizationId)}) g
    HAVING (count(*) = max(g.grant_count)
       AND count(DISTINCT g.rule_id) = count(*) AND count(DISTINCT g.id) = count(*)
       AND bool_and((g.id COLLATE "C" ~ ${grantPattern} AND g.rule_id COLLATE "C" ~ ${frozenRulePattern}
            AND g.points <= ${createRewardRuleSchema.shape.points.maxValue} AND g.granted_at IS NOT NULL
            AND (g.compensation_points IS NULL OR g.compensation_points >= -g.points)) IS TRUE))
       ${beforePosting}
  ) posted`;
}

type ReversalView = 'unposted' | 'posted' | 'pending';

// Evaluate the same complete order evidence for detail and discovery. Each
// source contributes at most one row, independent of rule and sibling counts.
function ownedEvaluationReversals(
  organizationId: string,
  userId: string,
  view: ReversalView,
): Prisma.Sql {
  const caseView = view === 'pending' ? 'pending' : 'applied';
  const fields = {
    pending: Prisma.sql`, posted."grantId"`,
    posted: Prisma.sql`, posted.grants`,
    unposted: Prisma.empty,
  };
  return Prisma.sql`
    SELECT e.organization_id AS "organizationId", e.subject_user_id AS "userId",
           e.source_reference AS "sourceReference", e.evaluated_at AS "evaluatedAt",
           t."fullyReversed", ${hasPendingSibling} AS "hasPendingCase"
           ${fields[view]}
    FROM reward_source_evaluation e
    CROSS JOIN LATERAL (
      ${verifiedPurchases(organizationId, { reservation: true, caseView })}
      SELECT * FROM verified WHERE ${view === 'pending' ? pendingOnly : appliedCoverage}
    ) t
    ${view === 'unposted' ? Prisma.empty : postedPurchaseEvidence(organizationId, view)}
    WHERE ${purchaseEvaluation(organizationId)} AND e.subject_user_id = ${userId}
      AND e.source_reference ~ ${orderPattern} AND t.settlement_id ~ ${settlementPattern}
      ${view === 'unposted' ? Prisma.sql`AND ${completeUnpostedReservation(organizationId)}` : Prisma.empty}
  `;
}

const ownedReservationRow = ownedAppliedReversal.extend({
  sourceReference: orderIdSchema,
  evaluatedAt: z.date(),
});

const ownedPendingRow = ownedReservationRow.extend({
  grantId: grantIdSchema.nullable(),
  fullyReversed: z.literal(false),
  hasPendingCase: z.literal(true),
});

const ownedPostedRow = ownedReservationRow.extend({
  grants: z
    .array(ownedReversalGrant.pick({ grantId: true, points: true, compensationPoints: true }))
    .nonempty()
    .refine(
      (grants) =>
        new Set(grants.map((grant) => grant.grantId)).size === grants.length &&
        grants.every((g) => g.compensationPoints === null || g.compensationPoints >= -g.points),
    ),
});

async function readOwnedReversalRows<T extends z.infer<typeof ownedReservationRow>>(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  limit: number,
  boundary: Prisma.Sql,
  view: ReversalView,
  schema: z.ZodType<T>,
): Promise<T[]> {
  const caller = tryGetContext();
  if (
    caller?.authType !== 'USER' ||
    caller.platformUserId !== true ||
    !caller.organizationId?.trim() ||
    !caller.userId?.trim() ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_PURCHASE_REVERSALS
  )
    throw RastaError.forbidden();

  const { organizationId, userId } = caller;
  const rows = await db.$queryRaw<unknown[]>(Prisma.sql`
    ${ownedEvaluationReversals(organizationId, userId, view)} ${boundary}
    ORDER BY e.evaluated_at DESC, e.source_reference DESC
    LIMIT ${limit + 1}
  `);
  const result = z
    .array(schema)
    .max(limit + 1)
    .safeParse(rows);
  if (
    !result.success ||
    result.data.some((row) => row.organizationId !== organizationId || row.userId !== userId)
  )
    throw RastaError.forbidden();
  return result.data;
}

export async function readOwnedPendingReversals(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  limit: number,
  boundary: Prisma.Sql,
): Promise<Pick<z.infer<typeof ownedPendingRow>, 'sourceReference' | 'evaluatedAt' | 'grantId'>[]> {
  const rows = await readOwnedReversalRows(db, limit, boundary, 'pending', ownedPendingRow);
  return rows.map(({ sourceReference, evaluatedAt, grantId }) => ({
    sourceReference,
    evaluatedAt,
    grantId,
  }));
}

export async function readOwnedReservationReversals(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  limit: number,
  boundary: Prisma.Sql,
): Promise<
  {
    sourceReference: string;
    evaluatedAt: Date;
    reversal: OwnedReversedPurchase['reversal'];
  }[]
> {
  const rows = await readOwnedReversalRows(db, limit, boundary, 'unposted', ownedReservationRow);
  return rows.map((row) => ({
    sourceReference: row.sourceReference,
    evaluatedAt: row.evaluatedAt,
    reversal: appliedReversal(row),
  }));
}

export async function readOwnedPostedReversals(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  limit: number,
  boundary: Prisma.Sql,
): Promise<(OwnedReversedPurchase & { sourceReference: string; evaluatedAt: Date })[]> {
  const rows = await readOwnedReversalRows(db, limit, boundary, 'posted', ownedPostedRow);
  return rows.map((row) => {
    const newest = row.grants[0];
    if (!newest) throw RastaError.forbidden();
    return {
      sourceReference: row.sourceReference,
      evaluatedAt: row.evaluatedAt,
      grantId: newest.grantId,
      grants: row.grants,
      reversal: appliedReversal(row),
    };
  });
}

/** Before posting, only a complete frozen reservation can establish ownership.
 * The reversal describes the settlement, never an award or a compensation. */
export async function readOwnedReservationReversal(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  orderId: string,
  ruleIds: readonly string[],
): Promise<OwnedReversedPurchase['reversal'] | null> {
  const caller = tryGetContext();
  if (
    caller?.authType !== 'USER' ||
    caller.platformUserId !== true ||
    !caller.organizationId?.trim() ||
    !caller.userId?.trim() ||
    !orderIdSchema.safeParse(orderId).success ||
    !reservationRuleIds.safeParse(ruleIds).success
  )
    return null;

  const { organizationId, userId } = caller;
  const rows = await db.$queryRaw<unknown[]>(Prisma.sql`
    ${ownedEvaluationReversals(organizationId, userId, 'unposted')}
      AND e.source_reference = ${orderId} AND e.rule_ids = ${ruleIds}::text[]
  `);
  const result = ownedAppliedReversal.safeParse(rows.length === 1 ? rows[0] : null);
  if (
    !result.success ||
    result.data.organizationId !== organizationId ||
    result.data.userId !== userId
  )
    return null;
  return appliedReversal(result.data);
}

/** The reference identifies one case. Only applied references expose the
 * purchase-wide offsets, even when a pending case has an applied sibling.
 * Read journals, owner, posted grants and any pre-grant evidence in one snapshot. */
export function readOwnedPurchaseByReversal(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  reversalId: string,
  includeUnposted?: false,
): Promise<OwnedReversedPurchase | null>;
export function readOwnedPurchaseByReversal(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  reversalId: string,
  includeUnposted: boolean,
): Promise<OwnedPurchaseByReversal | null>;
export function readOwnedPurchaseByReversal(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  reversalId: string,
  includeUnposted: boolean,
  includePending: boolean,
): Promise<OwnedPurchaseByReversal | PendingPurchaseByReversal | null>;
export async function readOwnedPurchaseByReversal(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  reversalId: string,
  includeUnposted = false,
  includePending = false,
): Promise<OwnedPurchaseByReversal | PendingPurchaseByReversal | null> {
  const caller = tryGetContext();
  if (
    caller?.authType !== 'USER' ||
    caller.platformUserId !== true ||
    !caller.organizationId?.trim() ||
    !caller.userId?.trim() ||
    !reversalIdSchema.safeParse(reversalId).success
  )
    return null;

  const { organizationId, userId } = caller;
  const coverage = includePending
    ? settledOrApplied
    : Prisma.sql`case_status = 'APPLIED' AND ${appliedCoverage}`;
  const rows = await db.$queryRaw<unknown[]>(Prisma.sql`
    ${verifiedPurchases(organizationId, { reversalId })}
    SELECT t.reversal_id AS "reversalId", t.case_status AS "caseStatus",
           t."fullyReversed", ${hasPendingSibling} AS "hasPendingCase",
           e.organization_id AS "organizationId", e.subject_user_id AS "userId",
           posted.id AS "grantId", posted.rule_id AS "ruleId", posted.points,
           posted.grant_count AS "grantCount", posted.compensation_points AS "compensationPoints",
           CASE WHEN posted.id IS NULL THEN e.rule_ids END AS "ruleIds"
    FROM (SELECT * FROM verified WHERE ${coverage}) t
    JOIN reward_source_evaluation e ON ${purchaseEvaluation(organizationId)}
      AND e.subject_user_id = ${userId}
    LEFT JOIN LATERAL (
      ${postedPurchaseGrants(organizationId)}
    ) posted ON TRUE
    WHERE ${noOtherSettlement(organizationId)}
      AND (posted.id IS NOT NULL
        ${includeUnposted ? Prisma.sql`OR (${completeUnpostedReservation(organizationId)})` : Prisma.empty})
    ORDER BY posted.granted_at DESC, posted.id DESC
  `);
  if (includeUnposted && rows.length === 1) {
    const reservation = ownedReversalReservation.safeParse(rows[0]);
    if (reservation.success) {
      const row = reservation.data;
      if (
        row.organizationId !== organizationId ||
        row.userId !== userId ||
        row.reversalId !== reversalId
      )
        return null;
      if (row.caseStatus !== 'APPLIED') return pendingPurchase(row, includePending);
      return { grantId: null, evaluation: 'EVALUATED', reversal: appliedReversal(row) };
    }
  }
  const parsed = z.array(ownedReversalGrant).safeParse(rows);
  if (!parsed.success) return null;
  const first = parsed.data[0];
  if (
    !first ||
    new Set(parsed.data.map((g) => g.grantId)).size !== rows.length ||
    new Set(parsed.data.map((g) => g.ruleId)).size !== rows.length ||
    parsed.data.some(
      (g) =>
        g.organizationId !== organizationId ||
        g.userId !== userId ||
        g.reversalId !== reversalId ||
        g.caseStatus !== first.caseStatus ||
        g.grantCount !== rows.length ||
        g.fullyReversed !== first.fullyReversed ||
        g.hasPendingCase !== first.hasPendingCase ||
        (g.compensationPoints !== null && g.compensationPoints < -g.points),
    )
  )
    return null;
  if (first.caseStatus !== 'APPLIED') return pendingPurchase(first, includePending);
  return {
    grantId: first.grantId,
    reversal: appliedReversal(first),
    grants: parsed.data.map(({ grantId, points, compensationPoints }) => ({
      grantId,
      points,
      compensationPoints,
    })),
  };
}

/** Only the buyer's own frozen grant can disclose settlement status. */
export async function readOwnedPurchaseReversal(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  grantId: string,
  orderId: string,
): Promise<PurchaseReversal | null> {
  const caller = tryGetContext();
  if (
    caller?.authType !== 'USER' ||
    !caller.organizationId?.trim() ||
    !caller.userId?.trim() ||
    !grantIdSchema.safeParse(grantId).success ||
    !orderIdSchema.safeParse(orderId).success
  )
    return null;

  const { organizationId, userId } = caller;
  const rows = await db.$queryRaw<ReversalEvidence[]>(Prisma.sql`
    ${verifiedPurchases(organizationId, { grantId })}
    SELECT t.status, t.cases, t."fullyReversed"
    FROM verified t
    JOIN reward g ON ${purchaseGrant(organizationId)}
    JOIN reward_rule rule ON ${purchaseGrantRule(organizationId)}
    JOIN reward_source_evaluation e ON ${purchaseEvaluation(organizationId)}
      AND e.subject_user_id = g.user_id AND g.rule_id = ANY(e.rule_ids)
    WHERE t.source_reference = ${orderId} AND g.id = ${grantId} AND g.user_id = ${userId}
  `);
  return rows.length === 1 && rows[0] ? reversalState(rows[0]) : null;
}

/** Keep status, frozen evaluation and grants in one statement snapshot. */
async function readPurchaseReversalSnapshot(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  lookup: SnapshotLookup,
  includeMembers: boolean,
): Promise<Snapshot | null> {
  if (
    !organizationId?.trim() ||
    ('orderId' in lookup &&
      (!lookup.orderId?.trim() ||
        (lookup.settlementId !== undefined && !lookup.settlementId?.trim()))) ||
    getOrganizationId() !== organizationId
  )
    return null;

  const rows = await db.$queryRaw<Evidence[]>`
    ${verifiedPurchases(organizationId, lookup)}
    SELECT t.status, t.cases, t."fullyReversed",
           (
             SELECT COALESCE(jsonb_agg(
                      CASE WHEN ${includeMembers}
                        THEN jsonb_build_object('id', g.id, 'userId', g.user_id,
                                                'ruleId', g.rule_id, 'points', g.points)
                        ELSE jsonb_build_object('id', g.id)
                      END ORDER BY g.id), '[]'::jsonb)
             FROM reward g
             JOIN reward_rule rule ON ${purchaseGrantRule(organizationId)}
             WHERE ${purchaseGrant(organizationId)}
           ) AS grants,
           CASE WHEN ${includeMembers} THEN (
             SELECT jsonb_build_object('userId', e.subject_user_id, 'rules', ARRAY(
               SELECT jsonb_build_object('ruleId', rule.id, 'reservedPoints', d.points)
                 FROM reward_rule rule
                 LEFT JOIN reward_purchase_reservation_detail d ON ${reservationDetailKey}
                WHERE ${frozenRule(organizationId)}
                ORDER BY rule.id
             ))
             FROM reward_source_evaluation e
             WHERE ${purchaseEvaluation(organizationId)}
           ) END AS evaluation
    FROM verified t
  `;
  const [row] = rows;
  if (!row || rows.length !== 1) return null;
  const state = reversalState(row);
  if (!state) return null;
  const byId = new Map<string, Grant>();
  for (const grant of row.grants) {
    if (!grant.id?.trim()) return null;
    const prior = byId.get(grant.id);
    if (
      prior &&
      (prior.userId !== grant.userId ||
        prior.ruleId !== grant.ruleId ||
        prior.points !== grant.points)
    )
      return null;
    byId.set(grant.id, grant);
  }
  if (state.status === 'REJECTED') return { ...state, grants: [], evaluation: null };
  return { ...state, grants: [...byId.values()], evaluation: row.evaluation };
}

function reversalState({
  status,
  cases,
  fullyReversed,
}: ReversalEvidence): PurchaseReversal | null {
  // An applied partial reversal still matters after another request is rejected
  // or while another proposal awaits approval. Never prorate or debit points.
  const hasPendingCase = cases.includes('OPEN') || cases.includes('PROPOSED');
  if (cases.includes('APPLIED')) {
    if (status !== (fullyReversed ? 'REVERSED' : 'PARTIALLY_REVERSED')) return null;
    return {
      status: fullyReversed ? 'APPLIED' : 'PARTIALLY_APPLIED',
      hasPendingCase,
    };
  }
  if (status !== 'SETTLED' || fullyReversed) return null;
  if (hasPendingCase) return { status: 'PENDING', hasPendingCase };
  if (cases.length === 1 && cases[0] === 'REJECTED') return { status: 'REJECTED', hasPendingCase };
  return null;
}
