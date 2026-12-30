import { shipmentOrderTag } from '@/app/orders/[id]/OrderDetailScreen';
import type { InventoryScope } from '@/lib/inventory-commands';
import type { InventorySubmission } from '@/lib/unresolved-inventory';
import { contextTagFor } from '@/server/context-tag';
import { webServerEnv } from '@/server/env';
import { readOrderShipments, type OrderShipments } from '@/server/inventory';
import {
  mintInventoryStamp,
  verifyInventoryStamp,
  type VerifiedInventoryStamp,
} from '@/server/inventory-replay';
import type { OrderDetail } from '@/server/orders';
import type { WebSession } from '@/server/session';
import { mintSubmissionId, submissionBinding } from '@/server/submission';

type Origin = Extract<InventoryScope, { kind: 'WAREHOUSE' }>;
// A context tag is 12 bytes in base64url. A signed inventory stamp cannot contain a colon.
const REVIEW_PREFIX = /^([A-Za-z0-9_-]{16}):/;

/** Match across the order, even when the seller selects a different origin. */
export async function readShipmentPreparation(
  session: WebSession,
  order: OrderDetail,
  warehouseId: string,
): Promise<{ items: OrderShipments['items']; additional: string | null } | null> {
  const shipments = await readOrderShipments(session, order);
  if (!shipments?.complete) return null;
  const { items } = shipments;
  if (!items.length) return { items, additional: null };
  // Keep the reviewed set out of the URL. Pagination order can change between reads.
  const additional = contextTagFor(
    webServerEnv().WEB_SESSION_SECRET,
    JSON.stringify([
      'additional-shipment',
      submissionBinding(session).session,
      shipmentOrderTag(order),
      warehouseId,
      items.map(({ id }) => id).sort(),
    ]),
  );
  return { items, additional };
}

/** Preserve first-shipment stamps on retry. Only a reviewed set authorizes another. */
function shipmentBinding(
  id: string,
  reference: string,
  buyer: string,
  additional: string | null,
): string {
  return JSON.stringify(
    additional === null ? [id, reference, buyer] : [id, reference, buyer, additional],
  );
}

export function mintPreparedShipment(
  session: WebSession,
  scope: Origin,
  order: OrderDetail,
  additional: string | null,
): InventorySubmission {
  const id = mintSubmissionId(session);
  const stamp = mintInventoryStamp(
    session,
    { scope, command: 'CREATE_SHIPMENT', expectedVersion: null },
    shipmentBinding(id, order.id, order.buyerOrganizationId, additional),
  );
  // Carry the review tag on unconfirmed retries. Only the original id goes to the gateway.
  const replay = additional ? { ...stamp, token: `${additional}:${stamp.token}` } : stamp;
  return { id, replay };
}

export function verifyPreparedShipment(
  session: WebSession,
  scope: Origin,
  token: string,
  id: string,
  reference: string,
  buyer: string,
): (VerifiedInventoryStamp & { additional: string | null }) | null {
  const prefix = REVIEW_PREFIX.exec(token);
  const additional = prefix?.[1] ?? null;
  const stamp = verifyInventoryStamp(
    session,
    prefix ? token.slice(prefix[0].length) : token,
    scope,
    shipmentBinding(id, reference, buyer, additional),
  );
  return stamp?.command === 'CREATE_SHIPMENT' ? { ...stamp, token, additional } : null;
}
