import { getOrganizationId } from '@rasta/nest-common';
import type { ProvinceProfileInput } from '../config/province-profile';
import type { Prisma } from '../generated/prisma';
import {
  decidePurchasePoints,
  explainPurchasePoints,
  type PurchasePointsBreakdown,
  type PurchasePointsDecision,
  type PurchasePointsReader,
} from './purchase-points';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import { purchaseSettlementReader } from './purchase-settlement';
import { purchaseSnapshotReader } from './purchase-snapshot';

interface PreviewDependencies {
  db: Pick<Prisma.TransactionClient, '$queryRaw'>;
  platformOrganizationId: string;
  /** Authenticated owner read with signed tenant and explicit return clearance (ADR-061). */
  marketplace: Pick<PurchasePointsReader, 'order'>;
  profile: ProvinceProfileInput;
}

/**
 * Advisory only. Neither economic read locks the source or reserves points.
 * Never use a preview to authorize a grant (ADR-033).
 */
export function previewPurchasePoints(
  event: unknown,
  dependencies: PreviewDependencies,
  asOf: Date,
): Promise<PurchasePointsDecision> {
  const reader = previewReader(dependencies, (tenant) => getOrganizationId() === tenant);
  return decidePurchasePoints(event, dependencies.profile, reader, asOf);
}

/** Rule outcomes are internal to the buyer tenant's economic system principal. */
export function previewPurchasePointsBreakdown(
  event: unknown,
  dependencies: PreviewDependencies,
  asOf: Date,
): Promise<PurchasePointsBreakdown> {
  const reader = previewReader(dependencies, canAccessPurchaseReservation);
  return explainPurchasePoints(event, dependencies.profile, reader, asOf);
}

function previewReader(
  { db, marketplace, platformOrganizationId }: PreviewDependencies,
  canRead: (organizationId: string) => boolean,
): PurchasePointsReader {
  return {
    async order(organizationId, orderId) {
      // Check the caller before asking the owner to disclose any order evidence.
      if (!canRead(organizationId)) return null;
      return marketplace.order(organizationId, orderId);
    },
    settlement: purchaseSettlementReader(db, platformOrganizationId),
    snapshot: purchaseSnapshotReader(db),
  };
}
