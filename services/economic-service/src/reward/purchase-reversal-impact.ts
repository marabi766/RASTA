import type { Prisma } from '../generated/prisma';
import { type PurchaseReversalStatus, readPurchaseReversalGrants } from './purchase-reversal';

type MemberImpact = { userId: string; points: bigint };
type PurchaseReversalImpact = {
  status: PurchaseReversalStatus;
  members: MemberImpact[];
  awaitingGrants: { userId: string; ruleId: string }[];
};
type PurchaseReversalSummary = {
  status: PurchaseReversalStatus;
  hasPendingCase: boolean;
  matchedGrossPoints: bigint;
  affectedMemberCount: number;
  outstandingFrozenGrantCount: number;
};
type RuleImpact = {
  ruleId: string;
  matchedGrossPoints: bigint;
  outstandingFrozenGrantCount: number;
};
type Review = {
  impact: PurchaseReversalImpact;
  hasPendingCase: boolean;
  pointsByRule: Map<string, bigint>;
  outstanding: Set<string>;
};

/**
 * All three views accept an order alone only when its settlement is unambiguous
 * in the same authorized snapshot. Count only members with
 * matched grants. Even after partial application, gross points are the original
 * grant values, with no allocation, debit or valuation of outstanding rules.
 * A pending case can coexist with an applied reversal without changing its status.
 */
export async function readPurchaseReversalSummary(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  orderId: string,
  settlementId?: string,
): Promise<PurchaseReversalSummary | null> {
  const review = await readReview(db, organizationId, orderId, settlementId);
  return review && summarize(review);
}

function summarize({ impact, hasPendingCase }: Review): PurchaseReversalSummary {
  return {
    status: impact.status,
    hasPendingCase,
    matchedGrossPoints: impact.members.reduce((total, member) => total + member.points, 0n),
    affectedMemberCount: impact.members.length,
    outstandingFrozenGrantCount: impact.awaitingGrants.length,
  };
}

/** Rule rows and totals share one authorized snapshot. No member or grant IDs leave this view. */
export async function readPurchaseReversalRuleBreakdown(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  orderId: string,
  settlementId?: string,
): Promise<(PurchaseReversalSummary & { rules: RuleImpact[] }) | null> {
  const review = await readReview(db, organizationId, orderId, settlementId);
  if (!review) return null;

  const { pointsByRule, outstanding } = review;
  // One frozen subject per order. A grant for another member can contribute
  // gross points while the subject's grant for that same rule is still due.
  const ruleIds = new Set([...pointsByRule.keys(), ...outstanding]);
  const rules = [...ruleIds].sort().map((ruleId) => ({
    ruleId,
    matchedGrossPoints: pointsByRule.get(ruleId) ?? 0n,
    outstandingFrozenGrantCount: outstanding.has(ruleId) ? 1 : 0,
  }));
  return { ...summarize(review), rules };
}

/**
 * Internal review only. Points are the face value of the matched grants, never
 * a debit. Only APPLIED means the entire settlement was reversed. No partial
 * allocation policy is implied, and a rejection alone affects nobody.
 * Frozen rules without a matching grant carry no posted points.
 */
export async function readPurchaseReversalImpact(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  orderId: string,
  settlementId?: string,
): Promise<PurchaseReversalImpact | null> {
  const review = await readReview(db, organizationId, orderId, settlementId);
  return review?.impact ?? null;
}

async function readReview(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  orderId: string,
  settlementId?: string,
): Promise<Review | null> {
  const snapshot = await readPurchaseReversalGrants(db, organizationId, orderId, settlementId);
  if (!snapshot) return null;

  // There is one evaluation per tenant, trigger and order. Only its subject's
  // own grant can discharge each rule, even when other members have points.
  const { evaluation } = snapshot;
  if (evaluation && (!evaluation.userId.trim() || evaluation.ruleIds.some((id) => !id.trim())))
    return null;
  const outstanding = new Set(evaluation?.ruleIds);
  const totals = new Map<string, bigint>();
  const pointsByRule = new Map<string, bigint>();
  for (const { userId, ruleId, points } of snapshot.grants) {
    if (
      !userId?.trim() ||
      !ruleId?.trim() ||
      points === undefined ||
      !Number.isSafeInteger(points) ||
      points <= 0
    )
      return null;
    if (userId === evaluation?.userId) outstanding.delete(ruleId);
    const gross = BigInt(points);
    totals.set(userId, (totals.get(userId) ?? 0n) + gross);
    pointsByRule.set(ruleId, (pointsByRule.get(ruleId) ?? 0n) + gross);
  }
  const members = [...totals]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([userId, points]) => ({ userId, points }));
  const awaitingGrants = evaluation
    ? [...outstanding].map((ruleId) => ({ userId: evaluation.userId, ruleId }))
    : [];
  return {
    impact: { status: snapshot.status, members, awaitingGrants },
    hasPendingCase: snapshot.hasPendingCase,
    pointsByRule,
    outstanding,
  };
}
