import { z } from 'zod';

import { SYSTEM_MOVEMENT_ACTOR } from '@/lib/inventory-commands';
import { MAX_STOCK_QUANTITY } from '@/lib/inventory-fields';

import { callGateway, GatewayRequestError } from './gateway';
import { actingOrganizationId, sessionAuthority, tenantCredential } from './session-organization';
import { webServerEnv } from './env';
import { utcInstant } from './instant';
import type { WebSession } from './session';
import type { ReadResult } from './assets';

export type { ReadResult };

/**
 * Reading warehouses and stock levels through the gateway (EXP-004 slice 3).
 *
 * Read-only: no command is issued from this module, so there is no
 * Idempotency-Key here (the commands are `inventory-commands.ts`). Reads follow
 * `projects.ts`.
 *
 * ## What is kept
 *
 * Only what a screen renders. A warehouse's coordinates, the organization id,
 * the ledger `version` and the actor ids are dropped: a React tree is
 * serialized into the page, and a value nobody reads should not travel with it.
 *
 * ## Quantities
 *
 * On hand, reserved and available are JSON integers in the API
 * (`z.number().int()`), bounded by what the service stores. They are validated
 * as whole, non-negative numbers within that bound and are never computed on
 * here: `available` is the service's figure, not on hand minus reserved.
 */

const quantity = z.number().int().min(0).max(MAX_STOCK_QUANTITY);

// Check each row before dropping its scope fields. One mismatch invalidates
// the whole response, including any cursor issued for a different scope.
function ownerSchema(session: WebSession): z.ZodString {
  const organizationId = actingOrganizationId(session);
  return z
    .string()
    .min(1)
    .refine((id) => id === organizationId);
}

function warehouseIdSchema(requestedId: string): z.ZodString {
  return z
    .string()
    .min(1)
    .refine((id) => id === requestedId);
}

const warehouseSchema = (session: WebSession, id: z.ZodString) =>
  z
    .object({
      id,
      organizationId: ownerSchema(session),
      name: z.string(),
      createdAt: utcInstant,
    })
    .transform(({ id, name, createdAt }) => ({ id, name, createdAt }));

export type WarehouseSummary = z.infer<ReturnType<typeof warehouseSchema>>;

const stockItemSchema = (session: WebSession, warehouseId: string) =>
  z
    .object({
      id: z.string().min(1),
      organizationId: ownerSchema(session),
      warehouseId: warehouseIdSchema(warehouseId),
      productId: z.string().min(1),
      onHandQuantity: quantity,
      reservedQuantity: quantity,
      availableQuantity: quantity,
      updatedAt: utcInstant,
    })
    .transform((item) => ({
      id: item.id,
      warehouseId: item.warehouseId,
      productId: item.productId,
      onHandQuantity: item.onHandQuantity,
      reservedQuantity: item.reservedQuantity,
      availableQuantity: item.availableQuantity,
      updatedAt: item.updatedAt,
    }));

export type StockItemSummary = z.infer<ReturnType<typeof stockItemSchema>>;

const signedQuantity = z.number().int().min(-MAX_STOCK_QUANTITY).max(MAX_STOCK_QUANTITY);

/**
 * One line of the append-only ledger. `createdBy` is a platform user id (or the
 * service's own name for an expiry): it is reduced to whether the service wrote
 * it, and the id never travels into the page. The movement API omits the
 * owner, so the page also requires a validated detail for this warehouse.
 */
const movementSchema = (session: WebSession, warehouseId: string) =>
  z
    .object({
      id: z.string().min(1),
      warehouseId: warehouseIdSchema(warehouseId),
      organizationId: ownerSchema(session).optional(),
      stockItemId: z.string().min(1),
      type: z.string().min(1),
      onHandDelta: signedQuantity,
      reservedDelta: signedQuantity,
      onHandAfter: quantity,
      reservedAfter: quantity,
      itemVersion: z.number().int().min(1),
      reservationId: z.string().min(1).nullable().prefault(null),
      sourceReference: z.string().min(1).nullable().prefault(null),
      createdAt: utcInstant,
      createdBy: z.string().min(1),
    })
    .transform((movement) => ({
      id: movement.id,
      stockItemId: movement.stockItemId,
      type: movement.type,
      onHandDelta: movement.onHandDelta,
      reservedDelta: movement.reservedDelta,
      onHandAfter: movement.onHandAfter,
      reservedAfter: movement.reservedAfter,
      itemVersion: movement.itemVersion,
      reservationId: movement.reservationId,
      sourceReference: movement.sourceReference,
      createdAt: movement.createdAt,
      bySystem: movement.createdBy === SYSTEM_MOVEMENT_ACTOR,
    }));

export type MovementSummary = z.infer<ReturnType<typeof movementSchema>>;

const nullableInstant = utcInstant.nullable().prefault(null);

const legSchema = z.object({
  sequence: z.number().int().min(1),
  carrierName: z.string(),
  carrierReference: z.string().nullable().prefault(null),
});

/**
 * A shipment as both its organizations read it. `organizationId` is the owner
 * of the origin warehouse: the portal compares it with the acting organization
 * to know which side the viewer is on (only the owner's operators move it).
 */
const shipmentSchema = z.object({
  id: z.string().min(1),
  organizationId: z.string().min(1),
  originWarehouseId: z.string().min(1),
  consigneeOrganizationId: z.string().min(1),
  orderReference: z.string().nullable().prefault(null),
  status: z.string().min(1),
  legs: z.array(legSchema).prefault([]),
  createdAt: utcInstant,
  dispatchedAt: nullableInstant,
  deliveredAt: nullableInstant,
  version: z.number().int().min(1),
});

export type ShipmentSummary = z.infer<typeof shipmentSchema>;

const trackingSchema = z.object({
  shipmentId: z.string().min(1),
  status: z.string().min(1),
  events: z.array(
    z.object({
      id: z.string().min(1),
      type: z.string().min(1),
      occurredAt: utcInstant,
      recordedAt: utcInstant,
    }),
  ),
});

export type ShipmentTracking = z.infer<typeof trackingSchema>;

function pageSchema<S extends z.ZodTypeAny>(item: S) {
  return z.object({
    items: z.array(item),
    nextCursor: z.string().nullable().prefault(null),
    hasMore: z.boolean().prefault(false),
  });
}

const warehousePageSchema = (session: WebSession) =>
  pageSchema(warehouseSchema(session, z.string().min(1)));
const stockPageSchema = (session: WebSession, warehouseId: string) =>
  pageSchema(stockItemSchema(session, warehouseId));
const movementPageSchema = (session: WebSession, warehouseId: string) =>
  pageSchema(movementSchema(session, warehouseId));
const shipmentPageSchema = pageSchema(shipmentSchema);

export type WarehousePage = z.infer<ReturnType<typeof warehousePageSchema>>;
export type StockPage = z.infer<ReturnType<typeof stockPageSchema>>;
export type MovementPage = z.infer<ReturnType<typeof movementPageSchema>>;
export type ShipmentPage = z.infer<typeof shipmentPageSchema>;

export const WAREHOUSES_PER_PAGE = 20;
export const STOCK_PER_PAGE = 20;
export const MOVEMENTS_PER_PAGE = 20;
export const SHIPMENTS_PER_PAGE = 20;

async function read<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  schema: S,
): Promise<ReadResult<z.infer<S>>> {
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: tenantCredential(session),
    });

    const parsed = schema.safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (error instanceof GatewayRequestError) {
      if (error.status === 403) return { kind: 'FORBIDDEN' };
      // inventory-service answers 404, never 403, for another organization's
      // warehouse, so its existence is not disclosed. It is rendered as absent.
      if (error.status === 404) return { kind: 'NOT_FOUND' };
      return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
    }
    throw error;
  }
}

export function fetchWarehouses(
  session: WebSession,
  cursor?: string,
): Promise<ReadResult<WarehousePage>> {
  const search = new URLSearchParams({ limit: String(WAREHOUSES_PER_PAGE) });
  if (cursor) search.set('cursor', cursor);
  return read(session, `/v1/warehouses?${search.toString()}`, warehousePageSchema(session));
}

export function fetchWarehouse(
  session: WebSession,
  warehouseId: string,
): Promise<ReadResult<WarehouseSummary>> {
  return read(
    session,
    `/v1/warehouses/${encodeURIComponent(warehouseId)}`,
    warehouseSchema(session, warehouseIdSchema(warehouseId)),
  );
}

/** The stock items of one warehouse, newest first. */
export function fetchStock(
  session: WebSession,
  warehouseId: string,
  cursor?: string,
): Promise<ReadResult<StockPage>> {
  const search = new URLSearchParams({ limit: String(STOCK_PER_PAGE), warehouseId });
  if (cursor) search.set('cursor', cursor);
  return read(session, `/v1/stock?${search.toString()}`, stockPageSchema(session, warehouseId));
}

/** The ledger of one warehouse, newest first (`GET /v1/stock/movements`). */
export function fetchMovements(
  session: WebSession,
  warehouseId: string,
  cursor?: string,
): Promise<ReadResult<MovementPage>> {
  const search = new URLSearchParams({ limit: String(MOVEMENTS_PER_PAGE), warehouseId });
  if (cursor) search.set('cursor', cursor);
  return read(
    session,
    `/v1/stock/movements?${search.toString()}`,
    movementPageSchema(session, warehouseId),
  );
}

type ShipmentSide = 'origin' | 'consignee';

// Mirror InventoryAccess.assertShipmentReader (ADR-056). The consignee grant
// is independent of warehouse access. Mirror the service setting on the web
// server too when overriding its default.
const DEFAULT_CONSIGNEE_READER = 'ORGANIZATION_ADMIN';
const REFUSED_SHIPMENT_ROLES = ['AUDITOR', 'SYSTEM_ADMIN'];

function shipmentReader(
  session: WebSession,
  side?: ShipmentSide,
): (shipment: ShipmentSummary) => boolean {
  const authority = sessionAuthority(session);
  if (!authority?.organizationId) return () => false;
  const { organizationId, roles } = authority;
  if (REFUSED_SHIPMENT_ROLES.some((role) => roles.includes(role))) return () => false;

  const env = webServerEnv();
  const consigneeRoles = (process.env.INVENTORY_CONSIGNEE_READER_ROLES ?? DEFAULT_CONSIGNEE_READER)
    .split(',')
    .map((role) => role.trim())
    .filter(Boolean);
  const asOrigin =
    side !== 'consignee' &&
    roles.some(
      (role) =>
        env.WEB_INVENTORY_ROLES.includes(role) || env.WEB_INVENTORY_READER_ROLES.includes(role),
    );
  const asConsignee = side !== 'origin' && roles.some((role) => consigneeRoles.includes(role));
  return (shipment) =>
    (asOrigin && shipment.organizationId === organizationId) ||
    (asConsignee && shipment.consigneeOrganizationId === organizationId);
}

export function matchesShipmentRequest(
  session: WebSession,
  shipmentId: string,
  shipment: ShipmentSummary,
): boolean {
  return shipment.id === shipmentId && shipmentReader(session)(shipment);
}

/**
 * The shipments the viewer's roles open, newest first: those leaving the
 * organization's warehouses (`origin`) and those sent to it (`consignee`).
 */
export function fetchShipments(
  session: WebSession,
  query: { readonly side?: ShipmentSide; readonly cursor?: string } = {},
): Promise<ReadResult<ShipmentPage>> {
  const search = new URLSearchParams({ limit: String(SHIPMENTS_PER_PAGE) });
  if (query.side) search.set('side', query.side);
  if (query.cursor) search.set('cursor', query.cursor);
  const visible = shipmentReader(session, query.side);
  return read(
    session,
    `/v1/shipments?${search.toString()}`,
    shipmentPageSchema.refine(({ items }) => items.every(visible)),
  );
}

export function fetchShipment(
  session: WebSession,
  shipmentId: string,
): Promise<ReadResult<ShipmentSummary>> {
  return read(
    session,
    `/v1/shipments/${encodeURIComponent(shipmentId)}`,
    shipmentSchema.refine((shipment) => matchesShipmentRequest(session, shipmentId, shipment)),
  );
}

export async function fetchShipmentTracking(
  session: WebSession,
  shipmentId: string,
  shipment?: ShipmentSummary,
): Promise<ReadResult<ShipmentTracking>> {
  // A standalone tracking read needs the same proof as the detail page.
  if (!shipment) {
    const detail = await fetchShipment(session, shipmentId);
    if (detail.kind !== 'OK') return detail;
    shipment = detail.data;
  } else if (!matchesShipmentRequest(session, shipmentId, shipment)) {
    return { kind: 'NOT_FOUND' };
  }
  // Tracking omits the origin organization. Bind its immutable endpoints to
  // the authorized detail, then discard them. Status may legitimately advance.
  return read(
    session,
    `/v1/shipments/${encodeURIComponent(shipmentId)}/tracking`,
    trackingSchema
      .extend({
        shipmentId: z.literal(shipmentId),
        originWarehouseId: z.literal(shipment.originWarehouseId),
        consigneeOrganizationId: z.literal(shipment.consigneeOrganizationId),
      })
      .transform(({ shipmentId, status, events }) => ({ shipmentId, status, events })),
  );
}
