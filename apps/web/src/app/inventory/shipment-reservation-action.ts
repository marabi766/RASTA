'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { readShipmentOrder } from '@/app/orders/[id]/OrderDetailScreen';
import { CSRF_FIELD, REPLAY_FIELD } from '@/lib/form-fields';
import { STOCK_ITEM_ID_PATTERN } from '@/lib/inventory-commands';
import { isWarehouseId, MAX_STOCK_QUANTITY } from '@/lib/inventory-fields';
import { verifyCsrf } from '@/server/csrf';
import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { fetchWarehouse } from '@/server/inventory';
import { inventoryReplayWindowSeconds } from '@/server/inventory-replay';
import {
  fetchReservation,
  issueReservation,
  mintReservationSubmission,
  reserveStock,
  type StockReservation,
} from '@/server/inventory-reservations';
import type { OrderDetail } from '@/server/orders';
import { RETURN_ORDER_ID_PATTERN } from '@/server/returns';
import type { WebSession } from '@/server/session';
import { signPayload, verifyPayload } from '@/server/signed-payload';

import type { ReservationResult } from './reservation-form-state';
import { shipmentReservationRetry } from './shipment-reservation-retry';
import {
  matchesReopenedShipment,
  SHIPMENT_SELECTION,
  shipmentSource,
  signSelection,
} from './shipments/[id]/shipment-holds';
import {
  readOrderHolds,
  readShipmentStock,
  reservationLines,
  reservationOrderTag,
  SHIPMENT_RESERVATION,
} from './shipment-stock';

const SHIPMENT_ISSUE = 'shipment-reservation-issue/v1';

const origin = z.object({
  orderId: z.string().regex(RETURN_ORDER_ID_PATTERN),
  orderTag: z.string().min(1),
  warehouseId: z.string().refine(isWarehouseId),
});
const target = origin.extend({
  stockTag: z.string().min(1),
  submission: z.string().min(1),
});
const selection = origin.extend({
  shipment: shipmentSource.optional(),
  id: z.string().min(1),
  stockItemId: z.string().regex(STOCK_ITEM_ID_PATTERN),
  quantity: z.number().int().positive().max(MAX_STOCK_QUANTITY),
  createdAt: z.string().min(1),
  expiresAt: z.string().min(1).nullable(),
  version: z.number().int().positive(),
});
const issue = selection.extend({ submission: z.string().min(1) });

type Failure = Extract<ReservationResult, { kind: 'REFUSED' | 'UNCONFIRMED' }>;
export type ReceiptRow = Pick<StockReservation, 'id' | 'stockItemId' | 'quantity'> & {
  select?: string;
};
export type ShipmentReservationResult = Failure | { kind: 'RECEIPT'; reservations: ReceiptRow[] };
export type ShipmentIssueResult = Failure | { kind: 'READY'; replay: string } | { kind: 'ISSUED' };

const refused = {
  kind: 'REFUSED',
  message:
    'امکان رزرو نیست. صفحه را تازه کنید و دسترسی، سفارش و موجودی انبار را دوباره بررسی کنید.',
} as const;
const issueRefused = {
  kind: 'REFUSED',
  message: 'امکان تأیید خروج این رزرو نیست. دسترسی، سفارش و وضعیت رزرو را در انبار بررسی کنید.',
} as const;

function sessionRefused(reason: SessionRefusal) {
  return { kind: 'REFUSED', reason, message: SESSION_REFUSAL_MESSAGES[reason] } as const;
}

async function formSession(form: FormData): Promise<WebSession | SessionRefusal | null> {
  const session = await currentSession();
  if (!session) return missingSessionReason();
  if (
    !(form instanceof FormData) ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(REPLAY_FIELD).length !== 1 ||
    Array.from(form.keys()).some((key) => key !== CSRF_FIELD && key !== REPLAY_FIELD)
  )
    return null;
  return session;
}

async function readOrigin(
  session: WebSession,
  stamp: z.infer<typeof origin>,
): Promise<OrderDetail | null> {
  const order = await readShipmentOrder(session, stamp.orderId);
  if (!order || order.id !== stamp.orderId || reservationOrderTag(order) !== stamp.orderTag)
    return null;
  const warehouse = await fetchWarehouse(session, stamp.warehouseId);
  return warehouse.kind === 'OK' && warehouse.data.id === stamp.warehouseId ? order : null;
}

/** Rebuild the entire request from authorized reads, including on replay. */
export async function submitShipmentReservation(
  form: FormData,
  receipt: 'summary' | 'selectable' = 'summary',
): Promise<ShipmentReservationResult> {
  const session = await formSession(form);
  if (typeof session === 'string') return sessionRefused(session);
  if (!session || (receipt !== 'summary' && receipt !== 'selectable')) return refused;
  const replay = form.get(REPLAY_FIELD);
  if (typeof replay !== 'string') return refused;
  const stamp = verifyPayload(session, SHIPMENT_RESERVATION, replay, target);
  if (!stamp) return refused;
  const order = await readOrigin(session, stamp);
  if (!order) return refused;
  const retry = await shipmentReservationRetry(session, order.id, stamp.warehouseId);
  const { pending } = retry;
  if (pending && pending.replay !== replay) return refused;
  if (pending?.retryAfterSeconds)
    return { kind: 'UNCONFIRMED', retryAfterSeconds: pending.retryAfterSeconds };
  const products = await readShipmentStock(session, stamp.warehouseId, order.lines);
  const snapshot = reservationLines(stamp.warehouseId, products);
  if (
    !snapshot ||
    (snapshot.stockTag !== stamp.stockTag && snapshot.balanceTag !== pending?.heldTag)
  )
    return refused;

  // Only the signed replay can recover an ambiguous write with its original key.
  // Two fresh requests can still read an empty set concurrently. Exclusion belongs at write time.
  if (!pending && (await readOrderHolds(session, order.id, snapshot))?.length !== 0) return refused;

  // A single atomic inventory command. Never reserve a subset or create a shipment here.
  const result = await reserveStock(
    session,
    { orderReference: order.id, requireUnreservedOrder: true, lines: snapshot.lines },
    stamp.submission,
  ).catch(() => null);
  if (
    result?.kind !== 'CREATED' ||
    result.data.reservations.some((row) => row.warehouseId !== stamp.warehouseId)
  ) {
    const outcome: Failure =
      !result || result.kind === 'CREATED' ? { kind: 'UNCONFIRMED' } : failure(result, refused);
    if (outcome.kind === 'UNCONFIRMED')
      retry.remember(replay, pending?.heldTag ?? snapshot.heldTag, outcome.retryAfterSeconds);
    return outcome;
  }
  if (pending) retry.clear();
  const { reservations } = result.data;
  revalidatePath('/inventory');
  // Even a replayed creation receipt may select a row for a read. It never authorizes a write.
  return {
    kind: 'RECEIPT',
    reservations: reservations.map((hold) => {
      const { id, stockItemId, quantity } = hold;
      const row = { id, stockItemId, quantity };
      if (receipt === 'summary') return row;
      return { ...row, select: signSelection(session, hold, stamp.orderTag) };
    }),
  };
}

// Free stock changes when the order is reserved, so compare the hold with its signed receipt.
async function matchingSelection(
  session: WebSession,
  stamp: z.infer<typeof selection>,
  step: 'review' | 'issue' | 'retry',
): Promise<StockReservation | null> {
  const order = await readOrigin(session, stamp);
  if (!order) return null;
  const current = await fetchReservation(session, stamp.id);
  if (current.kind !== 'OK') return null;
  const row = current.data;
  const active = row.status === 'ACTIVE' && row.version === stamp.version;
  const consumed =
    step === 'retry' && row.status === 'CONSUMED' && row.version === stamp.version + 1;
  if (
    (!active && !consumed) ||
    row.orderReference !== stamp.orderId ||
    row.warehouseId !== stamp.warehouseId ||
    row.stockItemId !== stamp.stockItemId ||
    row.quantity !== stamp.quantity ||
    row.createdAt !== stamp.createdAt ||
    row.expiresAt !== stamp.expiresAt
  )
    return null;
  if (stamp.shipment && !(await matchesReopenedShipment(session, order, stamp.shipment, row)))
    return null;
  return row;
}

export async function reviewShipmentReservation(form: FormData): Promise<ShipmentIssueResult> {
  const session = await formSession(form);
  if (typeof session === 'string') return sessionRefused(session);
  if (!session) return issueRefused;
  const stamp = verifyPayload(session, SHIPMENT_SELECTION, form.get(REPLAY_FIELD), selection);
  if (!stamp) return issueRefused;
  const reservation = await matchingSelection(session, stamp, 'review');
  if (!reservation) return issueRefused;
  const submission = mintReservationSubmission(session, { action: 'issue', reservation });
  if (!submission) return issueRefused;
  return {
    kind: 'READY',
    replay: signPayload(
      session,
      SHIPMENT_ISSUE,
      { ...stamp, submission },
      inventoryReplayWindowSeconds(),
    ),
  };
}

export async function issueShipmentReservation(
  form: FormData,
  step: 'issue' | 'retry' = 'issue',
): Promise<ShipmentIssueResult> {
  const session = await formSession(form);
  if (typeof session === 'string') return sessionRefused(session);
  if (!session || (step !== 'issue' && step !== 'retry')) return issueRefused;
  const stamp = verifyPayload(session, SHIPMENT_ISSUE, form.get(REPLAY_FIELD), issue);
  if (!stamp) return issueRefused;
  const reservation = await matchingSelection(session, stamp, step);
  if (!reservation) return issueRefused;
  // A consumed hold could belong to another command. Only the original signed
  // submission can retrieve its own receipt from the idempotent issue endpoint.
  const result = await issueReservation(session, stamp.submission);
  if (result.kind !== 'CREATED') return failure(result, issueRefused);
  if (reservation.status === 'CONSUMED' && result.data.endedAt !== reservation.endedAt)
    return { kind: 'UNCONFIRMED' };
  revalidatePath('/inventory');
  return { kind: 'ISSUED' };
}

function failure(
  result: Exclude<Awaited<ReturnType<typeof issueReservation>>, { kind: 'CREATED' }>,
  fallback: Extract<Failure, { kind: 'REFUSED' }>,
): Failure {
  switch (result.kind) {
    case 'IN_PROGRESS':
      return { kind: 'UNCONFIRMED', retryAfterSeconds: result.retryAfterSeconds };
    case 'UNKNOWN_OUTCOME':
      return { kind: 'UNCONFIRMED' };
    case 'INVALID':
    case 'INVALID_INPUT':
      return { kind: 'REFUSED', message: result.message ?? fallback.message };
    case 'INVALID_SUBMISSION':
    case 'FORBIDDEN':
    case 'NOT_FOUND':
    case 'UNAVAILABLE':
      return fallback;
  }
}
