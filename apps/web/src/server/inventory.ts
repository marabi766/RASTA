import { z } from 'zod';

import {
  PRODUCT_ID_PATTERN,
  STOCK_ITEM_ID_PATTERN,
  SYSTEM_MOVEMENT_ACTOR,
} from '@/lib/inventory-commands';
import { isWarehouseId, MAX_STOCK_QUANTITY } from '@/lib/inventory-fields';

import { callGateway, GatewayOutcomeUnknownError, GatewayRequestError } from './gateway';
import {
  NoActingOrganization,
  sessionAuthority,
  sessionRoles,
  tenantCredential,
  UnresolvedSessionOrganization,
} from './session-organization';
import { inventoryReadAccess } from './inventory-access';
import { webServerEnv } from './env';
import { utcInstant } from './instant';
import { ORDERS_PER_PAGE, type Order } from './orders';
import { pageHref } from './page-context';
import { moduleEnabled, provincePageEnabled } from './province';
import { RETURN_ORDER_ID_PATTERN, sideOf } from './returns';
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
 * as whole, non-negative numbers within that bound. The picking preview sums
 * only the service's available figures across distinct warehouses.
 */

const quantity = z.number().int().min(0).max(MAX_STOCK_QUANTITY);

/** What the warehouse list renders. Timestamps are valid UTC instants (`instant.ts`). */
const warehouseSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  createdAt: utcInstant,
});

export type WarehouseSummary = z.infer<typeof warehouseSchema>;

// Check ownership before the display schema strips organizationId. A single
// unverified row invalidates the page, including its cursor and search links.
const warehouseIdentity = warehouseSchema.pick({ id: true }).extend({
  organizationId: z.string().min(1),
});
const warehousePageIdentity = z.object({ items: z.array(warehouseIdentity) });

const stockItemSchema = z.object({
  id: z.string().min(1),
  warehouseId: z.string().min(1),
  productId: z.string().min(1),
  onHandQuantity: quantity,
  reservedQuantity: quantity,
  availableQuantity: quantity,
  updatedAt: utcInstant,
});

export type StockItemSummary = z.infer<typeof stockItemSchema>;

const stockIdentity = stockItemSchema.pick({ warehouseId: true }).extend({
  organizationId: warehouseIdentity.shape.organizationId,
});
const stockPageIdentity = z.object({
  items: z.array(stockIdentity.extend({ productId: stockItemSchema.shape.productId })),
});
// MovementView carries the warehouse but omits its owner. Reject a conflicting
// owner if supplied, and never expose either field in the ledger projection.
const movementPageIdentity = z.object({
  items: z.array(stockIdentity.partial({ organizationId: true })),
});

const signedQuantity = z.number().int().min(-MAX_STOCK_QUANTITY).max(MAX_STOCK_QUANTITY);

/**
 * One line of the append-only ledger. `createdBy` is a platform user id (or the
 * service's own name for an expiry): it is reduced to whether the service wrote
 * it, and the id never travels into the page.
 */
const movementSchema = z
  .object({
    id: z.string().min(1),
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
  .transform(({ createdBy, ...movement }) => ({
    ...movement,
    bySystem: createdBy === SYSTEM_MOVEMENT_ACTOR,
  }));

export type MovementSummary = z.infer<typeof movementSchema>;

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

const shipmentSides = ['consignee', 'origin'] as const;
const shipmentSideSchema = z.enum(shipmentSides);
export type ShipmentSide = z.infer<typeof shipmentSideSchema>;
type ShipmentVisibility = Readonly<Record<ShipmentSide, boolean>>;

function shipmentVisibility(
  roles: readonly string[] | null,
  side?: ShipmentSide,
): ShipmentVisibility {
  const access = inventoryReadAccess(roles ?? [], webServerEnv());
  return {
    origin: access.origin && (side === undefined || side === 'origin'),
    consignee: access.consignee && (side === undefined || side === 'consignee'),
  };
}

/** Only an omitted side means all permitted shipments. Never widen a rejected filter. */
export function shipmentFilter(
  session: WebSession,
  requested: unknown,
): {
  readonly sides: readonly ShipmentSide[];
  readonly side: ShipmentSide | undefined | null;
} {
  const authority = sessionAuthority(session);
  const visibility = shipmentVisibility(authority?.organizationId ? authority.roles : null);
  const sides = shipmentSides.filter((side) => visibility[side]);
  const parsed = shipmentSideSchema.optional().safeParse(requested);
  if (!parsed.success || !sides.length || (parsed.data && !visibility[parsed.data])) {
    return { sides, side: null };
  }
  return { sides, side: parsed.data };
}

const shipmentIdentity = shipmentSchema.pick({
  id: true,
  organizationId: true,
  consigneeOrganizationId: true,
});
const shipmentPageIdentity = z.object({ items: z.array(shipmentIdentity) });

function matchesShipmentSide(
  shipment: Pick<ShipmentSummary, 'organizationId' | 'consigneeOrganizationId'>,
  tenant: string | null,
  visibility: ShipmentVisibility,
): boolean {
  return (
    (visibility.origin && shipment.organizationId === tenant) ||
    (visibility.consignee && shipment.consigneeOrganizationId === tenant)
  );
}

function matchesShipmentIdentity(
  shipment: z.infer<typeof shipmentIdentity>,
  shipmentId: string,
  tenant: string | null,
  visibility: ShipmentVisibility,
): boolean {
  return shipment.id === shipmentId && matchesShipmentSide(shipment, tenant, visibility);
}

/** Recheck the page's detail before using it for tracking or offering a move. */
export function matchesShipmentRequest(
  session: WebSession,
  shipmentId: string,
  shipment: unknown,
): boolean {
  const authority = sessionAuthority(session);
  if (!authority?.organizationId) return false;
  const detail = shipmentSchema.safeParse(shipment);
  return (
    detail.success &&
    matchesShipmentIdentity(
      detail.data,
      shipmentId,
      authority.organizationId,
      shipmentVisibility(authority.roles),
    )
  );
}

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

// ADR-056 TrackingView names both endpoints but normally omits the owner.
// Bind every tracking response to the shipment, including consignee reads.
const trackingIdentity = shipmentSchema
  .pick({
    originWarehouseId: true,
    consigneeOrganizationId: true,
  })
  .extend({
    shipmentId: trackingSchema.shape.shipmentId,
    organizationId: shipmentSchema.shape.organizationId.optional(),
  });

function pageSchema<S extends z.ZodTypeAny>(item: S) {
  return z.object({
    items: z.array(item),
    nextCursor: z.string().nullable().prefault(null),
    hasMore: z.boolean().prefault(false),
  });
}

const warehousePageSchema = pageSchema(warehouseSchema);
const stockPageSchema = pageSchema(stockItemSchema);
const movementPageSchema = pageSchema(movementSchema);
const shipmentPageSchema = pageSchema(shipmentSchema);

export type WarehousePage = z.infer<typeof warehousePageSchema>;
export type StockPage = z.infer<typeof stockPageSchema>;
export type MovementPage = z.infer<typeof movementPageSchema>;
export type ShipmentPage = z.infer<typeof shipmentPageSchema>;

export const WAREHOUSES_PER_PAGE = 20;
export const STOCK_PER_PAGE = 20;
export const MOVEMENTS_PER_PAGE = 20;
export const SHIPMENTS_PER_PAGE = 20;

async function read<S extends z.ZodTypeAny>(
  scope: 'warehouse' | 'shipment',
  session: WebSession,
  path: string,
  schema: S,
  matchesRequest: (body: unknown, organizationId: string | null) => boolean,
): Promise<ReadResult<z.infer<S>>> {
  try {
    const settings = webServerEnv();
    // A consignee may see an inbound shipment without access to the warehouse.
    if (scope === 'warehouse') {
      const authority = sessionAuthority(session);
      if (!authority) throw new UnresolvedSessionOrganization();
      if (authority.organizationId === null) throw new NoActingOrganization();
      if (!inventoryReadAccess(authority.roles, settings).origin) return { kind: 'FORBIDDEN' };
    }
    const credential = tenantCredential(session);
    const response = await callGateway<unknown>({
      baseUrl: settings.API_GATEWAY_URL,
      path,
      credential,
    });

    if (!matchesRequest(response.data, credential.organizationId)) {
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    }
    const parsed = schema.safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (error instanceof GatewayOutcomeUnknownError && error.reason === 'UNREADABLE_BODY') {
      return { kind: 'MALFORMED', correlationId: error.correlationId };
    }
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
  return read(
    'warehouse',
    session,
    `/v1/warehouses?${search.toString()}`,
    warehousePageSchema,
    (body, tenant) => {
      const page = warehousePageIdentity.safeParse(body);
      return page.success && page.data.items.every((item) => item.organizationId === tenant);
    },
  );
}

export function fetchWarehouse(
  session: WebSession,
  warehouseId: string,
): Promise<ReadResult<WarehouseSummary>> {
  return read(
    'warehouse',
    session,
    `/v1/warehouses/${encodeURIComponent(warehouseId)}`,
    warehouseSchema,
    (body, tenant) => {
      const item = warehouseIdentity.safeParse(body);
      return item.success && item.data.organizationId === tenant && item.data.id === warehouseId;
    },
  );
}

/** The stock items of one warehouse, newest first. */
export function fetchStock(
  session: WebSession,
  warehouseId: string,
  cursor?: string,
  productId?: string,
): Promise<ReadResult<StockPage>> {
  const search = new URLSearchParams({ limit: String(STOCK_PER_PAGE), warehouseId });
  // One balance per warehouse and product. Never seek past it with a list cursor.
  if (productId !== undefined) search.set('productId', productId);
  else if (cursor) search.set('cursor', cursor);
  const path = `/v1/stock?${search.toString()}`;
  return read('warehouse', session, path, stockPageSchema, (body, tenant) => {
    const page = stockPageIdentity.safeParse(body);
    return (
      page.success &&
      page.data.items.every(
        (item) =>
          item.organizationId === tenant &&
          item.warehouseId === warehouseId &&
          (productId === undefined || item.productId === productId),
      )
    );
  });
}

// The product-only filter covers all warehouses of the pinned organization.
// Never apply the list screen's pagination defaults to a stock total.
const pickingStockItem = stockItemSchema
  .extend({
    id: z.string().regex(STOCK_ITEM_ID_PATTERN),
    warehouseId: z.string().refine(isWarehouseId),
  })
  .refine((item) => item.availableQuantity === item.onHandQuantity - item.reservedQuantity);
const pickingStockPage = stockPageSchema.extend({
  items: z
    .array(pickingStockItem)
    .min(1)
    .max(STOCK_PER_PAGE)
    .refine(
      (items) =>
        new Set(items.map((item) => item.warehouseId)).size === items.length &&
        new Set(items.map((item) => item.id)).size === items.length,
    ),
  hasMore: z.literal(false),
  nextCursor: z.null(),
});
const PICKING_READ_BATCH = 4;
const PICKING_PRODUCT_LIMIT = 20;

/** Bound gateway work independently of the number of lines. Omitted products are unknown. */
export async function readPickingStock(
  session: WebSession,
  productIds: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  const pinned = { ...session };
  const ids = [...new Set(productIds)]
    .filter((id) => PRODUCT_ID_PATTERN.test(id))
    .slice(0, PICKING_PRODUCT_LIMIT);
  const totals = new Map<string, number>();
  for (let i = 0; i < ids.length; i += PICKING_READ_BATCH) {
    const batch = await Promise.all(
      ids.slice(i, i + PICKING_READ_BATCH).map(async (productId) => {
        const search = new URLSearchParams({ limit: String(STOCK_PER_PAGE), productId });
        const result = await read(
          'warehouse',
          pinned,
          `/v1/stock?${search.toString()}`,
          pickingStockPage,
          (body, tenant) => {
            const page = stockPageIdentity.safeParse(body);
            return (
              page.success &&
              page.data.items.every(
                (item) => item.organizationId === tenant && item.productId === productId,
              )
            );
          },
        ).catch(() => null);
        return { productId, result };
      }),
    );
    for (const { productId, result } of batch) {
      // Discard all balances on loss of access, even those read in an earlier batch.
      if (
        !result ||
        result.kind === 'FORBIDDEN' ||
        result.kind === 'NOT_FOUND' ||
        (result.kind === 'UNAVAILABLE' && result.status === 401)
      )
        return new Map();
      if (result.kind !== 'OK') continue;
      const { items } = result.data;
      totals.set(
        productId,
        items.reduce((sum, item) => sum + item.availableQuantity, 0),
      );
    }
    if (batch.every(({ result }) => result?.kind === 'UNAVAILABLE')) break;
  }
  return totals;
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
    'warehouse',
    session,
    `/v1/stock/movements?${search.toString()}`,
    movementPageSchema,
    (body, tenant) => {
      const page = movementPageIdentity.safeParse(body);
      return (
        page.success &&
        page.data.items.every(
          (item) =>
            item.warehouseId === warehouseId &&
            (item.organizationId === undefined || item.organizationId === tenant),
        )
      );
    },
  );
}

/**
 * The shipments the viewer's roles open, newest first: those leaving the
 * organization's warehouses (`origin`) and those sent to it (`consignee`).
 */
export function fetchShipments(
  session: WebSession,
  options: { readonly side?: ShipmentSide; readonly cursor?: string } = {},
): Promise<ReadResult<ShipmentPage>> {
  return readShipmentPage(session, options.side, options.cursor, shipmentPageSchema);
}

function readShipmentPage(
  session: WebSession,
  side: ShipmentSide | undefined,
  cursor: string | undefined,
  schema: z.ZodType<ShipmentPage>,
  orderReference?: string,
): Promise<ReadResult<ShipmentPage>> {
  const visibility = shipmentVisibility(sessionRoles(session), side);
  const search = new URLSearchParams({ limit: String(SHIPMENTS_PER_PAGE) });
  if (side) search.set('side', side);
  if (orderReference !== undefined) search.set('orderReference', orderReference);
  if (cursor) search.set('cursor', cursor);
  const path = `/v1/shipments?${search.toString()}`;
  return read('shipment', session, path, schema, (body, tenant) => {
    const page = shipmentPageIdentity.safeParse(body);
    return (
      (visibility.origin || visibility.consignee) &&
      page.success &&
      page.data.items.every((item) => matchesShipmentSide(item, tenant, visibility))
    );
  });
}

// Even one reference can span many shipments. Require explicit pagination
// evidence before describing a bounded read as complete.
const ORDER_SHIPMENT_PAGE_LIMIT = 5;
const orderShipmentPage = shipmentPageSchema.extend({
  items: z.array(shipmentSchema).max(SHIPMENTS_PER_PAGE),
  hasMore: z.boolean(),
  nextCursor: z.string().min(1).nullable(),
});
const SHIPMENT_ID_PATTERN = /^SHP_[0-9A-HJKMNP-TV-Z]{26}$/;

export interface OrderShipments {
  readonly complete: boolean;
  readonly items: readonly {
    readonly id: string;
    readonly status: string;
    readonly href: string;
  }[];
}

type ShipmentOrder = Pick<Order, 'id' | 'buyerOrganizationId' | 'supplierOrganizationId'>;

export async function readOrderShipments(
  session: WebSession,
  order: ShipmentOrder,
): Promise<OrderShipments | null> {
  const authority = sessionAuthority(session);
  if (!authority?.organizationId) return null;
  const party = sideOf(authority, order);
  if (!party) return null;
  const { id } = order;
  const side = party === 'BUYER' ? 'consignee' : 'origin';
  const matches = await readMatchingShipments(session, [order], side, id);
  return matches?.get(id) ?? null;
}

/** Share one bounded scan across the orders on a list page. */
export function readOrderShipmentBatch(
  session: WebSession,
  orders: readonly ShipmentOrder[],
  side: ShipmentSide,
): Promise<ReadonlyMap<string, OrderShipments> | null> {
  return readMatchingShipments(session, orders, side);
}

/** A supplier's opaque reference narrows the read. Always match both parties too (ADR-056 §2). */
async function readMatchingShipments(
  session: WebSession,
  orders: readonly ShipmentOrder[],
  side: ShipmentSide,
  orderReference?: string,
): Promise<ReadonlyMap<string, OrderShipments> | null> {
  if (!orders.length || orders.length > ORDERS_PER_PAGE) return null;
  const pinned = { ...session };
  const authority = sessionAuthority(pinned);
  if (!authority?.organizationId) return null;
  const party = side === 'consignee' ? 'BUYER' : 'SUPPLIER';
  const targets = new Map<
    string,
    { order: ShipmentOrder; items: OrderShipments['items'][number][] }
  >();
  for (const order of orders) {
    if (
      !RETURN_ORDER_ID_PATTERN.test(order.id) ||
      targets.has(order.id) ||
      order.supplierOrganizationId === order.buyerOrganizationId ||
      sideOf(authority, order) !== party
    )
      return null;
    const { id, buyerOrganizationId, supplierOrganizationId } = order;
    targets.set(id, { order: { id, buyerOrganizationId, supplierOrganizationId }, items: [] });
  }
  if (
    !moduleEnabled('parts') ||
    !provincePageEnabled('/inventory/shipments') ||
    !shipmentVisibility(authority.roles, side)[side]
  )
    return null;

  function finish(state: 'complete' | 'partial' | 'invalid'): ReadonlyMap<string, OrderShipments> {
    return new Map(
      Array.from(targets, ([id, { items }]) => [
        id,
        { complete: state === 'complete', items: state === 'invalid' ? [] : items },
      ]),
    );
  }
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < ORDER_SHIPMENT_PAGE_LIMIT; page++) {
    const result = await readShipmentPage(
      pinned,
      side,
      cursor,
      orderShipmentPage,
      orderReference,
    ).catch(() => null);
    if (!result) return finish('invalid');
    if (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND') return null;
    if (result.kind !== 'OK') return finish('invalid');
    for (const shipment of result.data.items) {
      if (seen.has(shipment.id)) return finish('invalid');
      seen.add(shipment.id);
      const target = shipment.orderReference && targets.get(shipment.orderReference);
      if (
        !target ||
        shipment.organizationId !== target.order.supplierOrganizationId ||
        shipment.consigneeOrganizationId !== target.order.buyerOrganizationId
      )
        continue;
      const { id: key, status, dispatchedAt, deliveredAt } = shipment;
      if (
        !SHIPMENT_ID_PATTERN.test(key) ||
        !['CREATED', 'DISPATCHED', 'DELIVERED'].includes(status) ||
        (status === 'DELIVERED') !== (deliveredAt !== null) ||
        (status !== 'CREATED') !== (dispatchedAt !== null)
      )
        return finish('invalid');
      target.items.push({
        id: key,
        status,
        // A nonempty query keeps the acting organization's context on the shipment link.
        href: pageHref(pinned, `/inventory/shipments/${encodeURIComponent(key)}`, {
          from: 'order',
        }),
      });
    }
    const { hasMore, nextCursor } = result.data;
    if (!hasMore) return finish(nextCursor === null ? 'complete' : 'partial');
    if (!nextCursor || cursors.has(nextCursor)) break;
    cursors.add(nextCursor);
    cursor = nextCursor;
  }
  return finish('partial');
}

export function fetchShipment(
  session: WebSession,
  shipmentId: string,
): Promise<ReadResult<ShipmentSummary>> {
  const visibility = shipmentVisibility(sessionRoles(session));
  return read(
    'shipment',
    session,
    `/v1/shipments/${encodeURIComponent(shipmentId)}`,
    shipmentSchema,
    (body, tenant) => {
      const item = shipmentIdentity.safeParse(body);
      return item.success && matchesShipmentIdentity(item.data, shipmentId, tenant, visibility);
    },
  );
}

export async function fetchShipmentTracking(
  session: WebSession,
  shipmentId: string,
  shipment?: Readonly<z.input<typeof shipmentSchema>>,
): Promise<ReadResult<ShipmentTracking>> {
  // Bind both reads to one credential and check detail before requesting tracking.
  const pinned = { ...session };
  const credential = tenantCredential(pinned);
  let detail: ShipmentSummary;
  if (shipment === undefined) {
    const result = await fetchShipment(pinned, shipmentId);
    if (result.kind !== 'OK') return result;
    detail = result.data;
  } else {
    // Snapshot the supplied detail. Never replace a rejected result with another lookup.
    const supplied = shipmentSchema.safeParse(shipment);
    if (!supplied.success || !matchesShipmentRequest(pinned, shipmentId, supplied.data)) {
      return { kind: 'NOT_FOUND' };
    }
    detail = supplied.data;
  }

  const path = `/v1/shipments/${encodeURIComponent(shipmentId)}/tracking`;
  return read('shipment', pinned, path, trackingSchema, (body, tenant) => {
    const item = trackingIdentity.safeParse(body);
    if (!item.success || item.data.shipmentId !== shipmentId) return false;
    const { organizationId, consigneeOrganizationId, originWarehouseId } = item.data;
    return (
      tenant === credential.organizationId &&
      (organizationId === undefined || organizationId === detail.organizationId) &&
      detail.originWarehouseId === originWarehouseId &&
      detail.consigneeOrganizationId === consigneeOrganizationId
    );
  });
}
