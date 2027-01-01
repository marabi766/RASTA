import { z } from 'zod';

import {
  INVENTORY_REFUSAL_TEXT as TEXT,
  ORDER_REFERENCE_PATTERN,
  STOCK_ITEM_ID_PATTERN,
} from '@/lib/inventory-commands';
import { isWarehouseId, MAX_STOCK_QUANTITY } from '@/lib/inventory-fields';

import { webServerEnv } from './env';
import { callGateway, GatewayOutcomeUnknownError, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import type { ReadResult } from './inventory';
import { inventoryReadAccess } from './inventory-access';
import { inventoryCallerOf, mayOperateInventory } from './inventory-commands';
import { inventoryReplayWindowSeconds } from './inventory-replay';
import type { WebSession } from './session';
import {
  NoActingOrganization,
  sessionAuthority,
  tenantCredential,
  UnresolvedSessionOrganization,
} from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { mintSubmissionId } from './submission';
import { writeThroughGateway, type FieldMapping, type WriteResult } from './write';

// ADR-056 §3. Only the acting warehouse owner can hold stock (Q-104).
const PATH = '/v1/stock/reservations';
export const RESERVATIONS_PER_PAGE = 20;
const MAX_LINES = 50;
const INITIAL_VERSION = 1;
const MS_PER_SECOND = 1000;
const reservationId = z.string().regex(/^SRV_[0-9A-HJKMNP-TV-Z]{26}$/);
const orderReferenceSchema = z.string().regex(ORDER_REFERENCE_PATTERN);
const line = z.strictObject({
  stockItemId: z.string().regex(STOCK_ITEM_ID_PATTERN),
  quantity: z.number().int().positive().max(MAX_STOCK_QUANTITY),
});
const request = z
  .strictObject({
    lines: z
      .array(line)
      .min(1)
      .max(MAX_LINES)
      .refine((lines) => new Set(lines.map((item) => item.stockItemId)).size === lines.length),
    orderReference: orderReferenceSchema.optional(),
    requireUnreservedOrder: z.literal(true).optional(),
    expiresAt: utcInstant.optional(),
  })
  .refine((value) => !value.requireUnreservedOrder || value.orderReference !== undefined);
export type ReserveStockInput = z.input<typeof request>;

// Project away actors and extra fields before returning a view or signing a form.
const reservation = z
  .object({
    ...line.shape,
    id: reservationId,
    organizationId: z.string().min(1),
    holderOrganizationId: z.string().min(1),
    warehouseId: z.string().refine(isWarehouseId),
    orderReference: orderReferenceSchema.nullable(),
    status: z.enum(['ACTIVE', 'CONSUMED', 'RELEASED', 'EXPIRED']),
    expiresAt: utcInstant.nullable(),
    createdAt: utcInstant,
    endedAt: utcInstant.nullable(),
    version: z.number().int(),
  })
  .refine((row) => {
    const created = Date.parse(row.createdAt);
    const expiry = row.expiresAt === null ? Infinity : Date.parse(row.expiresAt);
    if (row.holderOrganizationId !== row.organizationId || expiry <= created) return false;
    if (row.status === 'ACTIVE') return row.version === INITIAL_VERSION && row.endedAt === null;
    if (row.endedAt === null || row.version !== INITIAL_VERSION + 1) return false;
    const ended = Date.parse(row.endedAt);
    const due = ended >= expiry;
    return ended >= created && due === (row.status === 'EXPIRED');
  });
export type StockReservation = z.infer<typeof reservation>;

const activeFilter = z.strictObject({
  stockItemId: line.shape.stockItemId,
  cursor: reservationId.optional(),
  orderReference: orderReferenceSchema.optional(),
});
const reservationPage = z
  .object({
    items: z.array(reservation).max(RESERVATIONS_PER_PAGE),
    nextCursor: reservationId.nullable(),
    hasMore: z.boolean(),
  })
  .refine(({ items, nextCursor, hasMore }) =>
    hasMore
      ? items.length === RESERVATIONS_PER_PAGE && nextCursor === items.at(-1)?.id
      : nextCursor === null,
  );
export type ReservationPage = z.infer<typeof reservationPage>;

function activeForOwner(row: StockReservation, owner: string | null, now: number): boolean {
  return (
    row.organizationId === owner &&
    row.status === 'ACTIVE' &&
    (row.expiresAt === null || Date.parse(row.expiresAt) > now)
  );
}

async function readReservations<T>(
  session: WebSession,
  path: string | null,
  schema: z.ZodType<T>,
  matches: (data: T, owner: string | null) => boolean,
): Promise<ReadResult<T>> {
  const authority = sessionAuthority(session);
  if (!authority) throw new UnresolvedSessionOrganization();
  if (authority.organizationId === null) throw new NoActingOrganization();
  const settings = webServerEnv();
  if (!inventoryReadAccess(authority.roles, settings).origin) return { kind: 'FORBIDDEN' };
  if (path === null) return { kind: 'NOT_FOUND' };
  const credential = tenantCredential(session);
  try {
    const response = await callGateway<unknown>({
      baseUrl: settings.API_GATEWAY_URL,
      path,
      credential,
    });
    const parsed = schema.safeParse(response.data);
    if (!parsed.success || !matches(parsed.data, credential.organizationId)) {
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    }
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (error instanceof GatewayOutcomeUnknownError && error.reason === 'UNREADABLE_BODY') {
      return { kind: 'MALFORMED', correlationId: error.correlationId };
    }
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}

export function fetchReservation(
  session: WebSession,
  id: string,
): Promise<ReadResult<StockReservation>> {
  const path = reservationId.safeParse(id).success ? `${PATH}/${id}` : null;
  return readReservations(
    session,
    path,
    reservation,
    (row, owner) => row.id === id && row.organizationId === owner,
  );
}

/** Recover active holds for one item, optionally for an exact order. Keep every matching hold. */
export function fetchActiveReservations(
  session: WebSession,
  stockItemId: string,
  cursor?: string,
  orderReference?: string,
): Promise<ReadResult<ReservationPage>> {
  let path: string | null = null;
  if (activeFilter.safeParse({ stockItemId, cursor, orderReference }).success) {
    const search = new URLSearchParams({
      status: 'ACTIVE',
      stockItemId,
      limit: String(RESERVATIONS_PER_PAGE),
    });
    if (cursor !== undefined) search.set('cursor', cursor);
    if (orderReference !== undefined) search.set('orderReference', orderReference);
    path = `${PATH}?${search.toString()}`;
  }
  return readReservations(session, path, reservationPage, ({ items }, owner) => {
    const now = Date.now();
    // The service seeks strictly below the last ID, newest first.
    let before = cursor;
    for (const row of items) {
      if (
        !activeForOwner(row, owner, now) ||
        row.stockItemId !== stockItemId ||
        (orderReference !== undefined && row.orderReference !== orderReference) ||
        row.warehouseId !== items[0]?.warehouseId ||
        (before !== undefined && row.id >= before)
      ) {
        return false;
      }
      before = row.id;
    }
    return true;
  });
}

const PURPOSE = 'inventory-reservation';
const target = z.union([
  z.strictObject({ action: z.literal('reserve') }),
  z.strictObject({ action: z.enum(['issue', 'release']), reservation }),
]);
const submission = z.object({
  target,
  submissionId: z.string().min(1).max(200),
  issuedAt: z.number().int().nonnegative(),
  until: z.number().int().positive(),
});

/** Mint once per form. Keep this token and the same inputs for every retry. */
export function mintReservationSubmission(
  session: WebSession,
  intent: z.input<typeof target>,
): string | null {
  const caller = inventoryCallerOf(session);
  if (!mayOperateInventory(caller)) return null;
  const parsed = target.safeParse(intent);
  if (!parsed.success) return null;
  const issuedAt = Date.now();
  if (
    parsed.data.action !== 'reserve' &&
    !activeForOwner(parsed.data.reservation, caller.organizationId, issuedAt)
  ) {
    return null;
  }
  const windowSeconds = inventoryReplayWindowSeconds();
  const until = (Math.floor(issuedAt / MS_PER_SECOND) + windowSeconds) * MS_PER_SECOND;
  return signPayload(
    session,
    PURPOSE,
    {
      target: parsed.data,
      submissionId: mintSubmissionId(session),
      issuedAt,
      until,
    },
    windowSeconds,
    issuedAt,
  );
}

export const inventoryReservationMapping: FieldMapping<string> = {
  paths: {},
  byCode: {
    VALIDATION_FAILED: TEXT.VALIDATION,
    BUSINESS_RULE_VIOLATION: TEXT.OTHER_RULE,
    INVALID_STATE_TRANSITION: TEXT.WRONG_STATE,
    OPTIMISTIC_LOCK_FAILED: TEXT.CHANGED,
    IDEMPOTENCY_KEY_REUSED: TEXT.KEY_REUSED,
    CONFLICT: TEXT.ALREADY_FILED,
  },
  byDetailCode: {
    INSUFFICIENT_AVAILABLE_STOCK: 'موجودی آزاد برای رزرو همهٔ اقلام کافی نیست.',
    LINES_SPAN_WAREHOUSES: 'همهٔ اقلام رزرو باید از یک انبار باشند.',
    EXPIRY_OUT_OF_RANGE: 'زمان انقضای رزرو خارج از بازهٔ مجاز است.',
    ORDER_ALREADY_RESERVED: 'برای دست‌کم یکی از اقلام این سفارش رزرو فعال وجود دارد.',
    RESERVATION_NOT_ACTIVE: 'رزرو دیگر فعال نیست. وضعیت آن را دوباره بررسی کنید.',
  },
  fallback: TEXT.FALLBACK,
};

type ReservationWrite<T> =
  | WriteResult<T, string>
  | { kind: 'FORBIDDEN'; correlationId: null }
  | { kind: 'INVALID_SUBMISSION' }
  | { kind: 'INVALID_INPUT'; message: string };

function verifySubmission(session: WebSession, token: string) {
  const caller = inventoryCallerOf(session);
  if (!caller.organizationId || !mayOperateInventory(caller)) {
    return { kind: 'FORBIDDEN', correlationId: null } as const;
  }
  const now = Date.now();
  const stamp = verifyPayload(session, PURPOSE, token, submission, now);
  if (!stamp) return { kind: 'INVALID_SUBMISSION' } as const;
  // D-065. Let the service enforce the same deadline, even for delayed requests.
  const current = stamp.issuedAt + inventoryReplayWindowSeconds() * MS_PER_SECOND;
  const replayDeadline = Math.min(stamp.until, current);
  if (now > replayDeadline) return { kind: 'INVALID_SUBMISSION' } as const;
  return { kind: 'OK', ...stamp, owner: caller.organizationId, replayDeadline } as const;
}

/** A replay returns the original creation receipt. Read again for current status. */
export async function reserveStock(
  session: WebSession,
  input: ReserveStockInput,
  token: string,
): Promise<ReservationWrite<{ reservations: StockReservation[] }>> {
  const stamp = verifySubmission(session, token);
  if (stamp.kind !== 'OK') return stamp;
  if (stamp.target.action !== 'reserve') return { kind: 'INVALID_SUBMISSION' };
  const parsed = request.safeParse(input);
  if (!parsed.success) return { kind: 'INVALID_INPUT', message: TEXT.VALIDATION };
  const { lines, orderReference, expiresAt } = parsed.data;
  const schema = z
    .object({ reservations: z.array(reservation).length(lines.length) })
    .refine(
      ({ reservations }) =>
        new Set(reservations.map((row) => row.id)).size === lines.length &&
        reservations.every(
          (row, i) =>
            row.organizationId === stamp.owner &&
            row.warehouseId === reservations[0]?.warehouseId &&
            row.status === 'ACTIVE' &&
            row.stockItemId === lines[i]?.stockItemId &&
            row.quantity === lines[i]?.quantity &&
            row.orderReference === (orderReference ?? null) &&
            (expiresAt === undefined
              ? row.expiresAt === null
              : row.expiresAt !== null && Date.parse(row.expiresAt) === Date.parse(expiresAt)),
        ),
    );
  return writeThroughGateway(session, {
    path: PATH,
    body: { ...parsed.data, holderOrganizationId: stamp.owner },
    submissionId: stamp.submissionId,
    replayDeadline: stamp.replayDeadline,
    schema,
    mapping: inventoryReservationMapping,
  });
}

// No pre-read on resend. The service checks ownership before replay and expiry
// under lock on a new command. A prior commit may already have ended the hold.
async function endReservation(
  session: WebSession,
  action: 'issue' | 'release',
  token: string,
): Promise<ReservationWrite<StockReservation>> {
  const stamp = verifySubmission(session, token);
  if (stamp.kind !== 'OK') return stamp;
  if (stamp.target.action !== action) return { kind: 'INVALID_SUBMISSION' };
  const held = stamp.target.reservation;
  const schema = reservation.refine(
    (row) =>
      row.organizationId === stamp.owner &&
      row.id === held.id &&
      row.version === held.version + 1 &&
      row.status === (action === 'issue' ? 'CONSUMED' : 'RELEASED') &&
      row.stockItemId === held.stockItemId &&
      row.warehouseId === held.warehouseId &&
      row.quantity === held.quantity &&
      row.orderReference === held.orderReference &&
      row.expiresAt === held.expiresAt &&
      row.createdAt === held.createdAt,
  );
  return writeThroughGateway(session, {
    path: `${PATH}/${held.id}/${action}`,
    body: { expectedVersion: held.version },
    submissionId: stamp.submissionId,
    replayDeadline: stamp.replayDeadline,
    schema,
    mapping: inventoryReservationMapping,
  });
}

export function issueReservation(
  session: WebSession,
  token: string,
): Promise<ReservationWrite<StockReservation>> {
  return endReservation(session, 'issue', token);
}

export function releaseReservation(
  session: WebSession,
  token: string,
): Promise<ReservationWrite<StockReservation>> {
  return endReservation(session, 'release', token);
}
