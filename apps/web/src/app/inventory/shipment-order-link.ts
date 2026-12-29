import { z } from 'zod';

import { ORDER_LIST_ROLES, type OrderListRole } from '@/lib/order-fields';
import { webServerEnv } from '@/server/env';
import {
  fetchShipment,
  matchesShipmentRequest,
  shipmentFilter,
  type OrderShipments,
  type ShipmentSummary,
} from '@/server/inventory';
import type { OrderDetail } from '@/server/orders';
import { pageHref, type PageParams } from '@/server/page-context';
import { moduleEnabled, provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { signPayload, verifyPayload } from '@/server/signed-payload';

import { shipmentIdSchema, shipmentPosition, type ShipmentPosition } from './shipment-navigation';

const reviewQuery = z.strictObject({ role: z.enum(ORDER_LIST_ROLES), fromShipment: z.string() });
const originSchema = z.strictObject({
  shipmentId: shipmentIdSchema,
  side: z.string().optional(),
  scursor: z.string().optional(),
});

// Bind both parties and the order without putting their identifiers in the return token.
function reviewPurpose(orderId: string, supplier: string, buyer: string): string {
  return `shipment-review:${JSON.stringify([orderId, supplier, buyer])}`;
}

export function shipmentOrderOrigin(
  session: WebSession,
  shipment: ShipmentSummary,
  position: ShipmentPosition,
): string | undefined {
  const { id, orderReference, organizationId, consigneeOrganizationId } = shipment;
  if (!orderReference || !shipmentIdSchema.safeParse(id).success) return undefined;
  return signPayload(
    session,
    reviewPurpose(orderReference, organizationId, consigneeOrganizationId),
    { shipmentId: id, side: position.side, scursor: position.scursor },
    webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
  );
}

export async function verifiedShipmentHref(
  session: WebSession,
  query: PageParams,
  order: OrderDetail,
  role: OrderListRole,
  shipments: OrderShipments,
): Promise<string | undefined> {
  if (query.fromShipment === undefined) return undefined;
  const review = reviewQuery.safeParse(query).data;
  if (
    !review ||
    review.role !== role ||
    !moduleEnabled('parts') ||
    !provincePageEnabled('/inventory/shipments')
  )
    return undefined;
  const origin = verifyPayload(
    session,
    reviewPurpose(order.id, order.supplierOrganizationId, order.buyerOrganizationId),
    review.fromShipment,
    originSchema,
  );
  if (!origin) return undefined;
  const { side, sides } = shipmentFilter(session, origin.side);
  const requiredSide = role === 'BUYER' ? 'consignee' : 'origin';
  if (!sides.includes(requiredSide) || (side !== undefined && side !== requiredSide))
    return undefined;
  const position = shipmentPosition(side, origin.scursor);
  if (!position) return undefined;

  // A bounded scan can miss later pages. Respect a complete negative result,
  // then recheck the actual destination in case access or the record changed.
  const { shipmentId } = origin;
  if (shipments.complete && !shipments.items.some((item) => item.id === shipmentId))
    return undefined;
  const detail = await fetchShipment(session, shipmentId).catch(() => null);
  if (
    detail?.kind !== 'OK' ||
    !matchesShipmentRequest(session, shipmentId, detail.data) ||
    detail.data.orderReference !== order.id ||
    detail.data.organizationId !== order.supplierOrganizationId ||
    detail.data.consigneeOrganizationId !== order.buyerOrganizationId
  )
    return undefined;
  return pageHref(session, `/inventory/shipments/${encodeURIComponent(shipmentId)}`, position);
}
