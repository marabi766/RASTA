import { PRODUCT_ID_PATTERN, STOCK_ITEM_ID_PATTERN } from '@/lib/inventory-commands';
import { contextTagFor } from '@/server/context-tag';
import { webServerEnv } from '@/server/env';
import { fetchStock, type StockItemSummary } from '@/server/inventory';
import { inventoryReplayWindowSeconds } from '@/server/inventory-replay';
import {
  fetchActiveReservations,
  mintReservationSubmission,
  type ReserveStockInput,
  type StockReservation,
} from '@/server/inventory-reservations';
import type { OrderDetail } from '@/server/orders';
import type { WebSession } from '@/server/session';
import { signPayload } from '@/server/signed-payload';
import { shipmentOrderTag } from '@/app/orders/[id]/OrderDetailScreen';

export type ShipmentStock = Map<
  string,
  {
    name: string;
    required: number;
    // No record is distinct from an incomplete or unreadable response.
    balance?: StockItemSummary | null;
  }
>;

// An order can contain 50 distinct products. Limit concurrent gateway requests.
const STOCK_READ_BATCH = 4;

export async function readShipmentStock(
  session: WebSession,
  warehouseId: string,
  lines: OrderDetail['lines'],
): Promise<ShipmentStock | null> {
  const products: ShipmentStock = new Map();
  for (const { productId, productName, quantity } of lines) {
    const existing = products.get(productId);
    if (existing) existing.required += quantity;
    else products.set(productId, { name: productName, required: quantity });
  }

  const ids = [...products.keys()].filter((id) => PRODUCT_ID_PATTERN.test(id));
  for (let i = 0; i < ids.length; i += STOCK_READ_BATCH) {
    const batch = ids.slice(i, i + STOCK_READ_BATCH);
    const results = await Promise.all(
      batch.map(async (id) => ({
        id,
        stock: await fetchStock(session, warehouseId, undefined, id),
      })),
    );
    // Discard earlier balances if access to the warehouse is lost mid-read.
    for (const { id, stock } of results) {
      if (stock.kind === 'FORBIDDEN' || stock.kind === 'NOT_FOUND') {
        return null;
      }
      if (stock.kind !== 'OK') continue;
      const { items, hasMore, nextCursor } = stock.data;
      // Exactly one balance per product. A missing record is distinct from a recorded zero.
      if (hasMore || nextCursor !== null || items.length > 1) continue;
      const product = products.get(id);
      if (product) product.balance = items[0] ?? null;
    }
    // Avoid waiting through repeated gateway timeouts during an outage.
    if (results.every(({ stock }) => stock.kind === 'UNAVAILABLE')) break;
  }

  return products;
}

export const SHIPMENT_RESERVATION = 'shipment-reservation/v1';

// The token is readable. Bind every confirmed line (even when offers share a
// product) without exposing buyer, prices or a list of up to 50 lines in it.
export function reservationOrderTag(order: OrderDetail): string {
  return contextTagFor(
    webServerEnv().WEB_SESSION_SECRET,
    JSON.stringify([SHIPMENT_RESERVATION, shipmentOrderTag(order), order.lines]),
  );
}

type ReservationSnapshot = {
  entries: { balance: StockItemSummary; required: number }[];
  lines: ReserveStockInput['lines'];
  stockTag: string | null;
  balanceTag: string;
  heldTag: string;
};

export function reservationLines(
  warehouseId: string,
  products: ShipmentStock | null,
): ReservationSnapshot | null {
  if (!products?.size) return null;
  const balances = new Map<string, { balance: StockItemSummary; required: number }>();
  let sufficient = true;
  for (const [productId, { required, balance }] of products) {
    if (
      !balance ||
      balance.warehouseId !== warehouseId ||
      balance.productId !== productId ||
      !STOCK_ITEM_ID_PATTERN.test(balance.id) ||
      balances.has(balance.id) ||
      balance.onHandQuantity - balance.reservedQuantity !== balance.availableQuantity
    )
      return null;
    if (balance.availableQuantity < required) sufficient = false;
    balances.set(balance.id, { balance, required });
  }
  const entries = [...balances.values()];
  const tag = (values: unknown[]): string =>
    contextTagFor(
      webServerEnv().WEB_SESSION_SECRET,
      JSON.stringify([SHIPMENT_RESERVATION, warehouseId, ...values]),
    );
  // Only the write timestamp is unknowable after the hold. Bind each product
  // to its stock id, full request quantity and both independent balances.
  const projection = (held: boolean): string =>
    tag(
      entries.map(({ balance, required }) => [
        balance.productId,
        balance.id,
        required,
        balance.onHandQuantity,
        balance.reservedQuantity + (held ? required : 0),
      ]),
    );
  return {
    entries,
    lines: entries.map(({ balance, required }) => ({
      stockItemId: balance.id,
      quantity: required,
    })),
    stockTag: sufficient ? tag(entries.map(({ balance }) => balance)) : null,
    balanceTag: projection(false),
    heldTag: projection(true),
  };
}

// The adapter verifies tenant, holder, active status, stock item and order on every row.
// Only a fully empty read permits a new request. A partial or ambiguous set needs review.
export async function readOrderHolds(
  session: WebSession,
  orderId: string,
  { entries }: ReservationSnapshot,
): Promise<StockReservation[] | null> {
  const holds: StockReservation[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < entries.length; i += STOCK_READ_BATCH) {
    const batch = entries.slice(i, i + STOCK_READ_BATCH);
    const reads = await Promise.all(
      batch.map(async ({ balance, required }) => ({
        balance,
        required,
        result: await fetchActiveReservations(session, balance.id, undefined, orderId),
      })),
    );
    for (const { balance, required, result } of reads) {
      if (result.kind !== 'OK') return null;
      const { items, hasMore, nextCursor } = result.data;
      if (hasMore || nextCursor !== null || items.length > 1) return null;
      const [hold] = items;
      if (!hold) continue;
      // This form always reserves the full quantity without an expiry.
      if (
        hold.warehouseId !== balance.warehouseId ||
        hold.quantity !== required ||
        hold.expiresAt !== null ||
        balance.reservedQuantity < required ||
        seen.has(hold.id)
      )
        return null;
      seen.add(hold.id);
      holds.push(hold);
    }
  }
  return holds.length === 0 || holds.length === entries.length ? holds : null;
}

export function mintShipmentReservation(
  session: WebSession,
  order: OrderDetail,
  warehouseId: string,
  stockTag: string,
): string | null {
  const submission = mintReservationSubmission(session, { action: 'reserve' });
  if (!submission) return null;
  return signPayload(
    session,
    SHIPMENT_RESERVATION,
    {
      orderId: order.id,
      orderTag: reservationOrderTag(order),
      warehouseId,
      stockTag,
      submission,
    },
    inventoryReplayWindowSeconds(),
  );
}
