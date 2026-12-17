import { createHash, createHmac } from 'node:crypto';
import { orderPlacementMessage } from '@rasta/contracts';

import type { PlaceOrderRequest } from '@/server/place-order';
import type { WebSession } from '@/server/session';

function placementProof(key: string, buyer: string, orderId: string): string {
  return createHmac('sha256', key)
    .update(JSON.stringify(['POST /v1/orders', buyer, orderId]))
    .digest('hex');
}

// The controller binds the order to the submission. The HTTP interceptor
// signs the canonical completion again with the bearer on each delivery.
export function signedPlacement<T extends { id: string }>(
  session: WebSession,
  key: string,
  request: PlaceOrderRequest,
  view: T,
): T & { placementProof: string; receiptProof: string } {
  const buyer = session.organizationId;
  if (!buyer) throw new Error('Missing test buyer');
  const message = orderPlacementMessage(buyer, key, request, 201, view);
  if (!message) throw new Error('Invalid placement fixture');
  const binding = createHash('sha256').update(message).digest('hex');
  return {
    ...view,
    placementProof: placementProof(key, buyer, view.id),
    receiptProof: createHmac('sha256', session.accessToken).update(binding).digest('base64url'),
  };
}
