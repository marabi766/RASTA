import { z } from 'zod';

import {
  shipmentOperatorOrganization,
  shipmentOrderEligible,
} from '@/app/orders/[id]/OrderDetailScreen';
import { PRODUCT_ID_PATTERN, STOCK_ITEM_ID_PATTERN } from '@/lib/inventory-commands';
import { isWarehouseId } from '@/lib/inventory-fields';
import { fetchShipment, fetchWarehouse, type ShipmentSummary } from '@/server/inventory';
import { SHIPMENT_MOVE_FROM } from '@/server/inventory-commands';
import { inventoryReplayWindowSeconds } from '@/server/inventory-replay';
import { fetchActiveReservations, type StockReservation } from '@/server/inventory-reservations';
import type { OrderDetail } from '@/server/orders';
import { provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { signPayload } from '@/server/signed-payload';

import { readShipmentStock, reservationOrderTag } from '../../shipment-stock';

export const SHIPMENT_SELECTION = 'shipment-reservation-select/v1';
const SHIPMENT_ID = /^SHP_[0-9A-HJKMNP-TV-Z]{26}$/;
const HOLD_READ_BATCH = 4;
// Bound work for busy stock items. Never offer a hold from a truncated search.
const MAX_HOLD_PAGES = 5;

export const shipmentSource = z.object({
  id: z.string().regex(SHIPMENT_ID),
  version: z.number().int().positive(),
  productId: z.string().regex(PRODUCT_ID_PATTERN),
});
type ShipmentSource = z.infer<typeof shipmentSource>;
export type ShipmentHold = Pick<StockReservation, 'id' | 'quantity'> & {
  name: string;
  select: string;
};

// A selection permits review only. The issue submission is minted after a fresh read.
export function signSelection(
  session: WebSession,
  hold: StockReservation,
  orderTag: string,
  shipment?: ShipmentSource,
): string {
  const { id, stockItemId, quantity, createdAt, expiresAt, version, orderReference, warehouseId } =
    hold;
  return signPayload(
    session,
    SHIPMENT_SELECTION,
    {
      id,
      stockItemId,
      quantity,
      createdAt,
      expiresAt,
      version,
      orderId: orderReference,
      warehouseId,
      orderTag,
      shipment,
    },
    inventoryReplayWindowSeconds(),
  );
}

function canResume(session: WebSession, shipment: ShipmentSummary, order: OrderDetail): boolean {
  return (
    shipment.status === SHIPMENT_MOVE_FROM.DISPATCH_SHIPMENT &&
    shipment.dispatchedAt === null &&
    shipment.deliveredAt === null &&
    SHIPMENT_ID.test(shipment.id) &&
    isWarehouseId(shipment.originWarehouseId) &&
    shipment.orderReference === order.id &&
    shipment.organizationId === order.supplierOrganizationId &&
    shipment.consigneeOrganizationId === order.buyerOrganizationId &&
    provincePageEnabled('/orders') &&
    shipmentOrderEligible(order) &&
    shipmentOperatorOrganization(session) === shipment.organizationId
  );
}

// Count all holds for this order on the balance, including differently sized ones.
// Null means no unique match. An unreadable page invalidates the batch.
async function uniqueHold(
  session: WebSession,
  stockItemId: string,
  warehouseId: string,
  orderId: string,
  required: number,
): Promise<StockReservation | null | undefined> {
  let match: StockReservation | null = null;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_HOLD_PAGES; page++) {
    const result = await fetchActiveReservations(session, stockItemId, cursor);
    if (result.kind !== 'OK') return undefined;
    for (const row of result.data.items) {
      if (row.warehouseId !== warehouseId) return null;
      if (row.orderReference !== orderId) continue;
      if (match || row.quantity !== required) return null;
      match = row;
    }
    if (!result.data.hasMore) return result.data.nextCursor === null ? match : null;
    if (!result.data.nextCursor) return null;
    cursor = result.data.nextCursor;
  }
  return null;
}

type Match = { productId: string; name: string; hold: StockReservation };

async function matches(
  session: WebSession,
  order: OrderDetail,
  warehouseId: string,
  selectedProduct?: string,
): Promise<Match[]> {
  const lines = selectedProduct
    ? order.lines.filter((line) => line.productId === selectedProduct)
    : order.lines;
  const products = await readShipmentStock(session, warehouseId, lines);
  if (!products) return [];
  const stockIds = new Set<string>();
  const candidates = [];
  for (const [productId, { name, required, balance }] of products) {
    if (!balance) continue;
    if (
      balance.productId !== productId ||
      balance.warehouseId !== warehouseId ||
      !STOCK_ITEM_ID_PATTERN.test(balance.id) ||
      stockIds.has(balance.id) ||
      balance.onHandQuantity - balance.reservedQuantity !== balance.availableQuantity
    )
      return [];
    stockIds.add(balance.id);
    if (balance.reservedQuantity >= required)
      candidates.push({ productId, name, required, stockItemId: balance.id });
  }
  const found = new Map<string, Match>();
  for (let i = 0; i < candidates.length; i += HOLD_READ_BATCH) {
    const batch = candidates.slice(i, i + HOLD_READ_BATCH);
    const results = await Promise.all(
      batch.map(async ({ productId, name, required, stockItemId }) => ({
        productId,
        name,
        hold: await uniqueHold(session, stockItemId, warehouseId, order.id, required),
      })),
    );
    for (const { productId, name, hold } of results) {
      // Discard earlier rows on access loss, or if one ID identifies two balances.
      if (hold === undefined || (hold && found.has(hold.id))) return [];
      if (hold) found.set(hold.id, { productId, name, hold });
    }
  }
  return [...found.values()];
}

export async function readShipmentHolds(
  session: WebSession,
  shipment: ShipmentSummary,
  order: OrderDetail,
): Promise<ShipmentHold[] | null> {
  if (!canResume(session, shipment, order)) return null;
  const warehouse = await fetchWarehouse(session, shipment.originWarehouseId);
  if (warehouse.kind !== 'OK' || warehouse.data.id !== shipment.originWarehouseId) return [];
  const rows = await matches(session, order, warehouse.data.id);
  const tag = reservationOrderTag(order);
  return rows.map(({ productId, name, hold }) => ({
    id: hold.id,
    quantity: hold.quantity,
    name,
    select: signSelection(session, hold, tag, {
      id: shipment.id,
      version: shipment.version,
      productId,
    }),
  }));
}

export async function matchesReopenedShipment(
  session: WebSession,
  order: OrderDetail,
  source: ShipmentSource,
  row: StockReservation,
): Promise<boolean> {
  const shipment = await fetchShipment(session, source.id);
  if (
    shipment.kind !== 'OK' ||
    shipment.data.id !== source.id ||
    shipment.data.version !== source.version ||
    shipment.data.originWarehouseId !== row.warehouseId ||
    !canResume(session, shipment.data, order)
  )
    return false;
  // Only a retry can reach this point with a consumed row. It is no longer listed.
  if (row.status === 'CONSUMED') return true;
  const [match] = await matches(session, order, row.warehouseId, source.productId);
  return (
    match?.hold.id === row.id &&
    match.hold.stockItemId === row.stockItemId &&
    match.hold.quantity === row.quantity &&
    match.hold.version === row.version &&
    match.hold.createdAt === row.createdAt &&
    match.hold.expiresAt === row.expiresAt
  );
}
