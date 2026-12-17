import type { Prisma } from '../generated/prisma';
import { type PurchaseReversalStatus, readPurchaseReversalGrants } from './purchase-reversal';

type MemberImpact = { userId: string; points: bigint };
type PurchaseReversalImpact = {
  status: PurchaseReversalStatus;
  members: MemberImpact[];
  awaitingGrants: { userId: string; ruleId: string }[];
};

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
  settlementId: string,
): Promise<PurchaseReversalImpact | null> {
  const snapshot = await readPurchaseReversalGrants(db, organizationId, orderId, settlementId);
  if (!snapshot) return null;

  // There is one evaluation per tenant, trigger and order. Only its subject's
  // own grant can discharge each rule, even when other members have points.
  const { evaluation } = snapshot;
  if (evaluation && (!evaluation.userId.trim() || evaluation.ruleIds.some((id) => !id.trim())))
    return null;
  const outstanding = new Set(evaluation?.ruleIds);
  const totals = new Map<string, bigint>();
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
    totals.set(userId, (totals.get(userId) ?? 0n) + BigInt(points));
  }
  const members = [...totals]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([userId, points]) => ({ userId, points }));
  const awaitingGrants = evaluation
    ? [...outstanding].map((ruleId) => ({ userId: evaluation.userId, ruleId }))
    : [];
  return { status: snapshot.status, members, awaitingGrants };
}
