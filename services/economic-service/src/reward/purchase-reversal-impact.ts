import type { Prisma } from '../generated/prisma';
import { type PurchaseReversalStatus, readPurchaseReversalGrants } from './purchase-reversal';

type MemberImpact = { userId: string; points: bigint };
type PurchaseReversalImpact = {
  status: PurchaseReversalStatus;
  members: MemberImpact[];
  awaitingGrants: { userId: string; ruleId: string }[];
};
type Attribution = {
  frozenMatchedGrossPoints: bigint;
  unattributedGrossPoints: bigint;
  reservationPointMismatchCount: number;
  reservationExcessPoints: bigint;
  reservationShortfallPoints: bigint;
  missingReservationDetailCount: number;
  outstandingFrozenGrantCount: number;
  knownOutstandingFrozenPoints: bigint;
  missingOutstandingReservationDetailCount: number;
};
type GrossPoints = Attribution & { matchedGrossPoints: bigint };
type PurchaseReversalSummary = GrossPoints & {
  status: PurchaseReversalStatus;
  hasPendingCase: boolean;
  affectedMemberCount: number;
};
type RuleImpact = GrossPoints & { ruleId: string };
type Review = {
  impact: PurchaseReversalImpact;
  hasPendingCase: boolean;
  pointsByRule: Map<string, Attribution>;
};

/**
 * All three views accept an order alone only when its settlement is unambiguous
 * in the same authorized snapshot. Count only members with
 * matched grants. Even after partial application, gross points are the original
 * grant values, with no allocation or debit. Outstanding rules contribute
 * their known clipped points only to a separate subtotal. Count missing
 * details separately for outstanding rules and posted grants.
 * Only grants for both the frozen subject and one of their frozen rules are
 * attributed. Legacy grants without that evidence still count toward gross.
 * Compare each attributed grant to its original clipped points. Sum points
 * above and below the reservation separately so discrepancies never cancel.
 * A missing detail is unknown, never a zero reservation or a discrepancy.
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

function emptyAttribution(): Attribution {
  return {
    frozenMatchedGrossPoints: 0n,
    unattributedGrossPoints: 0n,
    reservationPointMismatchCount: 0,
    reservationExcessPoints: 0n,
    reservationShortfallPoints: 0n,
    missingReservationDetailCount: 0,
    outstandingFrozenGrantCount: 0,
    knownOutstandingFrozenPoints: 0n,
    missingOutstandingReservationDetailCount: 0,
  };
}

function grossPoints(points: Attribution): GrossPoints {
  return {
    matchedGrossPoints: points.frozenMatchedGrossPoints + points.unattributedGrossPoints,
    ...points,
  };
}

function summarize({ impact, hasPendingCase, pointsByRule }: Review): PurchaseReversalSummary {
  const total = emptyAttribution();
  for (const points of pointsByRule.values()) {
    total.frozenMatchedGrossPoints += points.frozenMatchedGrossPoints;
    total.unattributedGrossPoints += points.unattributedGrossPoints;
    total.reservationPointMismatchCount += points.reservationPointMismatchCount;
    total.reservationExcessPoints += points.reservationExcessPoints;
    total.reservationShortfallPoints += points.reservationShortfallPoints;
    total.missingReservationDetailCount += points.missingReservationDetailCount;
    total.outstandingFrozenGrantCount += points.outstandingFrozenGrantCount;
    total.knownOutstandingFrozenPoints += points.knownOutstandingFrozenPoints;
    total.missingOutstandingReservationDetailCount +=
      points.missingOutstandingReservationDetailCount;
  }
  return {
    status: impact.status,
    hasPendingCase,
    ...grossPoints(total),
    affectedMemberCount: impact.members.length,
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

  const rules = [...review.pointsByRule]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([ruleId, points]) => ({ ruleId, ...grossPoints(points) }));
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
  if (evaluation && (!evaluation.userId?.trim() || !Array.isArray(evaluation.rules))) return null;
  const frozenRules = new Map<string, number | null>();
  for (const { ruleId, reservedPoints } of evaluation?.rules ?? []) {
    if (
      !ruleId?.trim() ||
      (reservedPoints !== null && (!Number.isSafeInteger(reservedPoints) || reservedPoints <= 0)) ||
      (frozenRules.has(ruleId) && frozenRules.get(ruleId) !== reservedPoints)
    )
      return null;
    frozenRules.set(ruleId, reservedPoints);
  }
  const outstanding = new Map(frozenRules);
  const totals = new Map<string, bigint>();
  const pointsByRule = new Map<string, Attribution>();
  for (const { userId, ruleId, points } of snapshot.grants) {
    if (
      !userId?.trim() ||
      !ruleId?.trim() ||
      points === undefined ||
      !Number.isSafeInteger(points) ||
      points <= 0
    )
      return null;
    const gross = BigInt(points);
    totals.set(userId, (totals.get(userId) ?? 0n) + gross);
    const attribution = pointsByRule.get(ruleId) ?? emptyAttribution();
    // Classification depends on the frozen pair, never on posting order or
    // whether an earlier grant has already cleared the outstanding rule.
    const reservedPoints = frozenRules.get(ruleId);
    if (userId === evaluation?.userId && reservedPoints !== undefined) {
      attribution.frozenMatchedGrossPoints += gross;
      if (reservedPoints === null) {
        attribution.missingReservationDetailCount++;
      } else if (points !== reservedPoints) {
        const difference = gross - BigInt(reservedPoints);
        attribution.reservationPointMismatchCount++;
        if (difference > 0n) attribution.reservationExcessPoints += difference;
        else attribution.reservationShortfallPoints -= difference;
      }
      outstanding.delete(ruleId);
    } else {
      attribution.unattributedGrossPoints += gross;
    }
    pointsByRule.set(ruleId, attribution);
  }
  const members = [...totals]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([userId, points]) => ({ userId, points }));
  const awaitingGrants: PurchaseReversalImpact['awaitingGrants'] = [];
  if (evaluation) {
    // A different member's grant can already contribute gross points to this rule.
    for (const [ruleId, reservedPoints] of outstanding) {
      const attribution = pointsByRule.get(ruleId) ?? emptyAttribution();
      attribution.outstandingFrozenGrantCount = 1;
      if (reservedPoints === null) attribution.missingOutstandingReservationDetailCount = 1;
      else attribution.knownOutstandingFrozenPoints = BigInt(reservedPoints);
      pointsByRule.set(ruleId, attribution);
      awaitingGrants.push({ userId: evaluation.userId, ruleId });
    }
  }
  return {
    impact: { status: snapshot.status, members, awaitingGrants },
    hasPendingCase: snapshot.hasPendingCase,
    pointsByRule,
  };
}
