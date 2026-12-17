import type { Prisma } from '../generated/prisma';
import { type PurchaseReversalStatus, readPurchaseReversalGrants } from './purchase-reversal';

type MemberImpact = { userId: string; points: bigint };
type PurchaseReversalImpact = {
  status: PurchaseReversalStatus;
  members: MemberImpact[];
};

/**
 * Internal review only. Points are the face value of the matched grants, never
 * a debit. Only APPLIED means the entire settlement was reversed. No partial
 * allocation policy is implied, and a rejection alone affects nobody.
 */
export async function readPurchaseReversalImpact(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  organizationId: string,
  orderId: string,
  settlementId: string,
): Promise<PurchaseReversalImpact | null> {
  const snapshot = await readPurchaseReversalGrants(db, organizationId, orderId, settlementId);
  if (!snapshot) return null;

  const totals = new Map<string, bigint>();
  for (const { userId, points } of snapshot.grants) {
    if (!userId?.trim() || points === undefined || !Number.isSafeInteger(points) || points <= 0)
      return null;
    totals.set(userId, (totals.get(userId) ?? 0n) + BigInt(points));
  }
  const members = [...totals]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([userId, points]) => ({ userId, points }));
  return { status: snapshot.status, members };
}
