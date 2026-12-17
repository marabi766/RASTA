import { getOrganizationId } from '@rasta/nest-common';
import type { ProvinceProfileInput } from '../config/province-profile';
import type { Prisma } from '../generated/prisma';
import {
  decidePurchasePoints,
  type PurchasePointsDecision,
  type PurchasePointsReader,
} from './purchase-points';
import { purchaseSettlementReader } from './purchase-settlement';
import { purchaseSnapshotReader } from './purchase-snapshot';

interface PreviewDependencies {
  db: Pick<Prisma.TransactionClient, '$queryRaw'>;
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
  { db, marketplace, profile }: PreviewDependencies,
  asOf: Date,
): Promise<PurchasePointsDecision> {
  const reader: PurchasePointsReader = {
    async order(organizationId, orderId) {
      // Check the caller before asking the owner to disclose any order evidence.
      if (getOrganizationId() !== organizationId) return null;
      return marketplace.order(organizationId, orderId);
    },
    settlement: purchaseSettlementReader(db),
    snapshot: purchaseSnapshotReader(db),
  };
  return decidePurchasePoints(event, profile, reader, asOf);
}
