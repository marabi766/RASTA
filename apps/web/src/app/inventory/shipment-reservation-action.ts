'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { readShipmentOrder } from '@/app/orders/[id]/OrderDetailScreen';
import { CSRF_FIELD, REPLAY_FIELD } from '@/lib/form-fields';
import { isWarehouseId } from '@/lib/inventory-fields';
import { verifyCsrf } from '@/server/csrf';
import { currentSession } from '@/server/current-session';
import { fetchWarehouse } from '@/server/inventory';
import { reserveStock, type StockReservation } from '@/server/inventory-reservations';
import { RETURN_ORDER_ID_PATTERN } from '@/server/returns';
import { verifyPayload } from '@/server/signed-payload';

import type { ReservationResult } from './reservation-form-state';
import {
  readShipmentStock,
  reservationLines,
  reservationOrderTag,
  SHIPMENT_RESERVATION,
} from './shipment-stock';

const target = z.object({
  orderId: z.string().regex(RETURN_ORDER_ID_PATTERN),
  orderTag: z.string().min(1),
  warehouseId: z.string().refine(isWarehouseId),
  stockTag: z.string().min(1),
  submission: z.string().min(1),
});

export type ShipmentReservationResult =
  | Extract<ReservationResult, { kind: 'REFUSED' | 'UNCONFIRMED' }>
  | { kind: 'RECEIPT'; reservations: Pick<StockReservation, 'id' | 'stockItemId' | 'quantity'>[] };

const refused = {
  kind: 'REFUSED',
  message:
    'امکان رزرو نیست. صفحه را تازه کنید و دسترسی، سفارش و موجودی انبار را دوباره بررسی کنید.',
} as const;

/** Rebuild the entire request from authorized reads, including on replay. */
export async function submitShipmentReservation(
  form: FormData,
): Promise<ShipmentReservationResult> {
  const session = await currentSession();
  if (
    !session ||
    !(form instanceof FormData) ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(REPLAY_FIELD).length !== 1 ||
    Array.from(form.keys()).some((key) => key !== CSRF_FIELD && key !== REPLAY_FIELD)
  )
    return refused;

  const stamp = verifyPayload(session, SHIPMENT_RESERVATION, form.get(REPLAY_FIELD), target);
  if (!stamp) return refused;
  const order = await readShipmentOrder(session, stamp.orderId);
  if (!order || order.id !== stamp.orderId || reservationOrderTag(order) !== stamp.orderTag)
    return refused;

  const warehouse = await fetchWarehouse(session, stamp.warehouseId);
  if (warehouse.kind !== 'OK' || warehouse.data.id !== stamp.warehouseId) return refused;
  const products = await readShipmentStock(session, stamp.warehouseId, order.lines);
  const snapshot = reservationLines(stamp.warehouseId, products);
  if (!snapshot || snapshot.stockTag !== stamp.stockTag) return refused;

  // A single atomic inventory command. Never reserve a subset or create a shipment here.
  const result = await reserveStock(
    session,
    { orderReference: order.id, lines: snapshot.lines },
    stamp.submission,
  );
  switch (result.kind) {
    case 'CREATED': {
      const { reservations } = result.data;
      if (reservations.some((row) => row.warehouseId !== stamp.warehouseId))
        return { kind: 'UNCONFIRMED' };
      revalidatePath('/inventory');
      // Replays carry creation receipts. They cannot authorize issuing or releasing stock.
      return {
        kind: 'RECEIPT',
        reservations: reservations.map(({ id, stockItemId, quantity }) => ({
          id,
          stockItemId,
          quantity,
        })),
      };
    }
    case 'IN_PROGRESS':
      return { kind: 'UNCONFIRMED', retryAfterSeconds: result.retryAfterSeconds };
    case 'UNKNOWN_OUTCOME':
      return { kind: 'UNCONFIRMED' };
    case 'INVALID':
    case 'INVALID_INPUT':
      return { kind: 'REFUSED', message: result.message ?? refused.message };
    case 'INVALID_SUBMISSION':
    case 'FORBIDDEN':
    case 'NOT_FOUND':
    case 'UNAVAILABLE':
      return refused;
  }
}
