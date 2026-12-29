import { OrganizationReference } from '@/app/OrganizationReference';
import { readStockFocus } from '@/app/marketplace/offers/stock-focus';
import { SELLER_OFFERS } from '@/app/nav';
import { pickingReturnHref } from '@/app/orders/OrdersScreen';
import { supplierRecordHref, supplierRecordScope } from '@/app/suppliers/supplier-record-link';
import { cursorPaginationSchema, organizationIdSchema } from '@rasta/contracts';
import Link from 'next/link';
import type { ReactElement } from 'react';
import { z } from 'zod';

import {
  Alert,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  IsolatedText,
  NoAccessState,
  Section,
  StatusBadge,
  TableScroll,
} from '@/ui';
import { formatJalaliDateLong, toPersianDigits } from '@/lib/format';
import {
  INVENTORY_DONE_MESSAGES,
  INVENTORY_NO_STOCK_FOR_ADJUSTMENT,
  INVENTORY_READ_ONLY_NOTE,
  PRODUCT_ID_PATTERN,
  STOCK_ITEM_ID_PATTERN,
  movementTypeLabel,
  shipmentStatusLabel,
  type InventoryCommand,
  type InventoryScope,
} from '@/lib/inventory-commands';
import { formatQuantity, isWarehouseId } from '@/lib/inventory-fields';
import { contextHref, withContext, type InContext } from '@/lib/page-context';
import type { Binding } from '@/lib/unresolved-order';
import { currentSession } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import { inventoryReadAccess } from '@/server/inventory-access';
import { inventoryReplayWindowSeconds } from '@/server/inventory-replay';
import { mintReservationSubmission } from '@/server/inventory-reservations';
import { pageContext, type PageParams } from '@/server/page-context';
import { hasSellerRole } from '@/server/portal-nav';
import { provincePageEnabled } from '@/server/province';
import { OVERSIGHT_ROLE } from '@/server/roles-guard';
import { sellerProductFilter } from '@/server/seller-offers';
import { open, seal, type WebSession } from '@/server/session';
import { sessionWriteRoles } from '@/server/session-organization';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { canActAsSupplier, supplierActor } from '@/server/supplier-commands';
import { fetchSuppliers } from '@/server/suppliers';
import type {
  MovementPage,
  ReadResult,
  ShipmentPage,
  ShipmentSide,
  StockPage,
  WarehousePage,
  WarehouseSummary,
} from '@/server/inventory';

import type { AdjustableItem } from './InventoryCommandForm';
import { InventoryCommands, type OfferedInventoryCommand } from './InventoryCommands';
import { ReservationPanel, type ReservationPanelForms } from './ReservationPanel';
import { RESERVATION_TARGET } from './reservation-form-state';
import { shipmentNavigation, shipmentPosition } from './shipment-navigation';

/**
 * Warehouses, their stock levels, the ledger and the shipments (docs/16
 * § ۱۶٫۶, `/inventory`), and — when `write` is given — the operator commands
 * of inventory-service (`InventoryCommands`).
 *
 * The chosen warehouse, shipment direction and cursors live in the
 * URL, so no JavaScript is involved and a view is a link somebody can send.
 *
 * Quantities are the service's own whole numbers, shown as given; "available"
 * is not recomputed here. The product is shown by its opaque id — inventory
 * does not resolve it (Q-105) and neither does the portal.
 */

export interface InventoryQuery {
  /** The chosen warehouse, already checked to be shaped like a warehouse id. */
  readonly warehouse?: string;
  /** One shared stock balance across all offers for this product. */
  readonly productId?: string;
  /** Opaque seller selection, checked against this session and product by the page. */
  readonly stockFocus?: string;
  /** Opaque seller picking row, valid only for the originating product and session. */
  readonly pickingFocus?: string;
  /** Paging of the warehouse list. */
  readonly warehouseCursor?: string;
  /** Previous discovery cursors belong to the list, independent of the selected warehouse. */
  readonly warehouseHistory?: readonly string[];
  /** Paging of the stock of the chosen warehouse. */
  readonly cursor?: string;
  /** Previous unfiltered stock positions, oldest visit first. Kept in the page URL only. */
  readonly stockHistory?: readonly string[];
  /** Paging of the ledger of the chosen warehouse. */
  readonly movementCursor?: string;
  /** Previous ledger positions, oldest visit first. Never sent to inventory-service. */
  readonly movementHistory?: readonly string[];
  /** Omit to show all shipments visible to this viewer. */
  readonly shipmentSide?: ShipmentSide;
  /** Local shipment history for the selected direction, never sent to the service. */
  readonly shipmentCursor?: string;
}

/** The chosen warehouse and what was read for it. Absent when none is chosen. */
export interface InventorySelection {
  readonly warehouse: ReadResult<WarehouseSummary>;
  /** `null` when the warehouse itself could not be read, so stock was not asked for. */
  readonly stock: ReadResult<StockPage> | null;
  /** The warehouse's ledger, newest first; absent where it was not asked for. */
  readonly movements?: ReadResult<MovementPage> | null;
}

/**
 * What the commands need, all of it chosen by the server: whether this viewer
 * is an operator (`mayOperateInventory`), the forms the page offers each with
 * a fresh submission, and the browser-side binding. Absent: no command UI.
 */
export interface InventoryWriteView {
  readonly canOperate: boolean;
  readonly csrfToken: string;
  readonly binding: Binding;
  readonly sessionMaxAgeSeconds: number;
  /** A new warehouse. */
  readonly warehouseForms: readonly OfferedInventoryCommand[];
  /** A receipt, an adjustment and a new shipment of the chosen warehouse. */
  readonly selectionForms: readonly OfferedInventoryCommand[];
  /** The command a signed flash confirms just happened, if any. */
  readonly notice?: InventoryCommand;
  readonly pageHref: string;
}

export interface InventoryScreenProps {
  readonly warehouses: ReadResult<WarehousePage>;
  readonly selection: InventorySelection | null;
  readonly query: InContext<InventoryQuery>;
  readonly shipments?: ReadResult<ShipmentPage> | null;
  readonly shipmentSides?: readonly ShipmentSide[];
  readonly write?: InventoryWriteView;
}

export const WAREHOUSE_LIST_SCOPE = 'warehouses';
const MAX_WAREHOUSE_HISTORY = 16;
const MAX_WAREHOUSE_HISTORY_LENGTH = 1024;
const warehouseCursorSchema = cursorPaginationSchema.shape.cursor.unwrap().regex(/^[!-~]+$/);
const warehouseHistorySchema = warehouseCursorSchema
  .array()
  .min(2)
  .max(MAX_WAREHOUSE_HISTORY + 1);

/** Keep legacy single cursors opaque. Reject a broken or foreign history as a unit. */
export function warehousePosition(
  scope: string | undefined,
  cursor: unknown,
  history: unknown,
): { cursor?: string; history?: readonly string[] } {
  const current = warehouseCursorSchema.safeParse(cursor);
  if (!scope || !current.success) return {};
  if (history === undefined) return { cursor: current.data };
  if (typeof history !== 'string' || history.length > MAX_WAREHOUSE_HISTORY_LENGTH) return {};
  let decoded: unknown;
  try {
    decoded = JSON.parse(history);
  } catch {
    return {};
  }
  const parsed = warehouseHistorySchema.safeParse(decoded);
  if (!parsed.success) return {};
  const [owner, ...previous] = parsed.data;
  if (owner !== scope || new Set([...previous, current.data]).size !== previous.length + 1) {
    return {};
  }
  return { cursor: current.data, history: previous };
}

function warehouseHistoryParam(scope: string, previous: readonly string[]): string | undefined {
  // Keep the most recent visits even when opaque cursors use most of the URL budget.
  const recent = previous.slice(-MAX_WAREHOUSE_HISTORY);
  while (recent.length) {
    const history = JSON.stringify([scope, ...recent]);
    if (history.length <= MAX_WAREHOUSE_HISTORY_LENGTH) return history;
    recent.shift();
  }
  return undefined;
}

export function inventoryHref(
  query: InContext<InventoryQuery>,
  changes: Partial<InventoryQuery>,
): string {
  const merged = { ...query, ...changes };
  // The stock and ledger cursors are positions in one warehouse's rows: another
  // warehouse never inherits them, whoever builds the link.
  if ('warehouse' in changes && changes.warehouse !== query.warehouse) {
    merged.cursor = undefined;
    merged.stockHistory = undefined;
    merged.movementCursor = changes.movementCursor;
    merged.movementHistory = undefined;
  }
  if (merged.shipmentSide !== query.shipmentSide) merged.shipmentCursor = undefined;
  const params = new URLSearchParams();
  if (merged.warehouse) params.set('warehouse', merged.warehouse);
  if (merged.productId) params.set('productId', merged.productId);
  if (merged.stockFocus && merged.productId && merged.productId === query.productId) {
    params.set('stockFocus', merged.stockFocus);
  }
  if (
    merged.pickingFocus &&
    !merged.stockFocus &&
    merged.productId &&
    merged.productId === query.productId
  ) {
    params.set('pickingFocus', merged.pickingFocus);
  }
  if (merged.warehouseCursor) {
    params.set('wcursor', merged.warehouseCursor);
    if (merged.warehouseHistory) {
      const history = warehouseHistoryParam(WAREHOUSE_LIST_SCOPE, merged.warehouseHistory);
      if (history) params.set('whistory', history);
    }
  }
  if (merged.warehouse && merged.cursor && !merged.productId && !query.productId) {
    params.set('cursor', merged.cursor);
    if (merged.stockHistory) {
      const history = warehouseHistoryParam(merged.warehouse, merged.stockHistory);
      if (history) params.set('history', history);
    }
  }
  if (merged.movementCursor) {
    params.set('mcursor', merged.movementCursor);
    if (merged.warehouse && merged.movementHistory) {
      const history = warehouseHistoryParam(merged.warehouse, merged.movementHistory);
      if (history) params.set('mhistory', history);
    }
  }
  if (merged.shipmentSide) params.set('side', merged.shipmentSide);
  if (merged.shipmentCursor) params.set('scursor', merged.shipmentCursor);
  const text = params.toString();
  // Returning to page one can remove the last query parameter. Keep this
  // navigation bound to the same organization even in the unfiltered view.
  if (!text && (query.warehouseCursor || query.shipmentCursor)) {
    return contextHref(query.context, '/inventory', {}, { bindPath: true });
  }
  return withContext(query.context, text ? `/inventory?${text}` : '/inventory');
}

const RETRYABLE_CLIENT_STATUSES = new Set([408, 429]);
const SERVER_ERROR_RANGE = { min: 500, max: 599 } as const;
const HTTP_UNAUTHORIZED = 401;

function accessDenied(result?: ReadResult<unknown> | null): boolean {
  return (
    result?.kind === 'FORBIDDEN' ||
    (result?.kind === 'UNAVAILABLE' && result.status === HTTP_UNAUTHORIZED)
  );
}

function isTransientWarehouseFailure(result: ReadResult<unknown>): boolean {
  return (
    result.kind === 'UNAVAILABLE' &&
    (RETRYABLE_CLIENT_STATUSES.has(result.status) ||
      (result.status >= SERVER_ERROR_RANGE.min && result.status <= SERVER_ERROR_RANGE.max))
  );
}

function visibleSelection({
  warehouses,
  selection,
}: InventoryScreenProps): InventorySelection | null {
  // The reads run in parallel. Keep an independent selection during an outage,
  // but never pair a rejected or malformed list with stock or commands.
  return warehouses.kind === 'OK' || isTransientWarehouseFailure(warehouses) ? selection : null;
}

const STOCK_FRAGMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
type StockTarget = { readonly rowId: string; readonly productId: string };
type StockTargets = ReadonlyMap<string, StockTarget | null>;

const stockReview = z
  .strictObject({
    warehouse: z.string().refine(isWarehouseId),
    productId: z.string().regex(PRODUCT_ID_PATTERN),
    stockItemId: z.string().regex(STOCK_FRAGMENT_ID),
    stockFocus: z.string().optional(),
    pickingFocus: z.string().optional(),
  })
  .refine(({ stockFocus, pickingFocus }) => stockFocus === undefined || pickingFocus === undefined);
type StockReview = z.infer<typeof stockReview>;

// The performance action belongs to the whole table. Only a complete, filtered
// balance identifies a particular stock row, even when the ledger is unavailable.
function reviewedStock(
  selection: InventorySelection | null,
  query: InventoryQuery,
): StockReview | undefined {
  if (
    !query.productId ||
    selection?.warehouse.kind !== 'OK' ||
    selection.warehouse.data.id !== query.warehouse ||
    selection.stock?.kind !== 'OK'
  )
    return undefined;
  const { items, hasMore, nextCursor } = selection.stock.data;
  const [item] = items;
  if (
    hasMore ||
    nextCursor !== null ||
    items.length !== 1 ||
    !item ||
    item.warehouseId !== query.warehouse ||
    item.productId !== query.productId
  )
    return undefined;
  return stockReview.safeParse({
    warehouse: query.warehouse,
    productId: query.productId,
    stockItemId: item.id,
    stockFocus: query.stockFocus,
    pickingFocus: query.pickingFocus,
  }).data;
}

function stockRowId(id: string): string {
  return `stock-row-${id}`;
}

/** Both tables use the same targets, scoped to this warehouse and this stock page. */
function visibleStockTargets(
  selection: InventorySelection | null,
  query: InventoryQuery,
  review: StockReview | undefined,
): StockTargets {
  const targets = new Map<string, StockTarget | null>();
  if (review) {
    targets.set(review.stockItemId, {
      rowId: stockRowId(review.stockItemId),
      productId: review.productId,
    });
    return targets;
  }
  if (
    selection?.warehouse.kind !== 'OK' ||
    selection.stock?.kind !== 'OK' ||
    selection.movements?.kind !== 'OK' ||
    !isWarehouseId(query.warehouse) ||
    selection.warehouse.data.id !== query.warehouse
  )
    return targets;

  const referenced = new Set(
    selection.movements.data.items.map((movement) => movement.stockItemId),
  );
  for (const item of selection.stock.data.items) {
    if (!referenced.has(item.id) || !STOCK_FRAGMENT_ID.test(item.id)) continue;
    // Keep an ambiguous ID blocked even if a later row looks valid.
    if (
      targets.has(item.id) ||
      item.warehouseId !== query.warehouse ||
      (query.productId !== undefined && item.productId !== query.productId)
    ) {
      targets.set(item.id, null);
    } else {
      targets.set(item.id, { rowId: stockRowId(item.id), productId: item.productId });
    }
  }
  return targets;
}

// A filtered read can succeed before the warehouse has its first balance.
function hasOfferTarget(selection: InventorySelection | null, productId?: string): boolean {
  if (selection?.warehouse.kind !== 'OK' || selection.stock?.kind !== 'OK') return false;
  return productId === undefined
    ? selection.stock.data.items.length > 0
    : PRODUCT_ID_PATTERN.test(productId);
}

function OfferManagementLink({
  context,
  productId,
  stockFocus,
}: InContext<{ productId: string; stockFocus?: string }>): ReactElement | null {
  if (!sellerProductFilter.safeParse(productId).success) return null;
  return (
    <Link
      className="mt-1 block w-fit font-medium underline"
      href={contextHref(context, SELLER_OFFERS, stockFocus ? { stockFocus } : { productId })}
      aria-label={stockFocus ? undefined : `مدیریت پیشنهادهای فروش برای ${productId}`}
      prefetch={false}
      referrerPolicy="no-referrer"
    >
      {stockFocus ? 'بازگشت به پیشنهاد انتخاب‌شده' : 'مدیریت پیشنهادهای فروش'}
    </Link>
  );
}

const SUPPLIER_SEGMENT = /^SUP[_-][A-Za-z0-9_-]{1,60}$/;
const SUPPLIER_MATCH_LIMIT = 2;
const STOCK_REVIEW_SECONDS = 55 * 60;
const stockOrigin = z.strictObject({ fromStock: z.string() });

function stockSupplierOrganization(session: WebSession): string | null {
  if (
    !provincePageEnabled('/suppliers') ||
    !provincePageEnabled('/inventory') ||
    !provincePageEnabled(SELLER_OFFERS)
  )
    return null;
  const actor = supplierActor(session);
  const organizationId = actor?.organizationId;
  if (
    !actor ||
    !organizationId ||
    !hasSellerRole(actor.roles) ||
    !canActAsSupplier(actor, organizationId) ||
    !organizationIdSchema.safeParse(organizationId).success ||
    !inventoryReadAccess(actor.roles, webServerEnv()).origin
  )
    return null;
  return organizationId;
}

function stockReviewPurpose(supplierId: string): string {
  return `supplier-stock-review:${supplierId}`;
}

// The signature binds the opaque selection to this login, acting organization
// and supplier. Recheck the nested offer or picking link before carrying it back.
export function supplierStockReturn(
  session: WebSession,
  query: PageParams,
  supplier: { readonly id: string; readonly organizationId: string },
): { href: string; origin: z.infer<typeof stockOrigin> } | undefined {
  const origin = stockOrigin.safeParse(query).data;
  if (!origin || stockSupplierOrganization(session) !== supplier.organizationId) return undefined;
  const payload = verifyPayload(
    session,
    stockReviewPurpose(supplier.id),
    origin.fromStock,
    z.object({ sealed: z.string() }),
  );
  const review = payload && open(payload.sealed, webServerEnv().WEB_SESSION_SECRET, stockReview);
  if (!review) return undefined;
  const selection = { ...review, context: pageContext(session) };
  if (
    (review.stockFocus !== undefined &&
      readStockFocus(session, review.stockFocus)?.productId !== review.productId) ||
    (review.pickingFocus !== undefined && !pickingReturnHref(session, selection))
  )
    return undefined;
  return {
    href: `${inventoryHref(selection, {})}#${stockRowId(review.stockItemId)}`,
    origin,
  };
}

function stockSupplierPerformance(
  session: WebSession,
  review: StockReview | undefined,
): Promise<ReactElement> | null {
  const organizationId = stockSupplierOrganization(session);
  const scope = supplierRecordScope(session);
  if (!scope || !organizationId) return null;

  // A second record or an incomplete directory page cannot establish one owner.
  // Leave the private measurement to the supplier page, which rechecks ownership.
  return fetchSuppliers(session, {
    organizationIds: [organizationId],
    limit: SUPPLIER_MATCH_LIMIT,
  })
    .catch(() => undefined)
    .then((result) => {
      const page = result?.kind === 'OK' ? result.data : null;
      const supplier =
        page && !page.hasMore && page.nextCursor === null && page.items.length === 1
          ? page.items[0]
          : undefined;
      const path =
        supplier?.organizationId === organizationId &&
        supplier.displayName.trim() &&
        SUPPLIER_SEGMENT.test(supplier.id)
          ? supplierRecordHref(scope, supplier)
          : null;
      if (!path || !supplier) {
        return (
          <p dir="rtl" className="text-sm text-content-muted">
            گزارش عملکرد تأمین‌کننده در دسترس نیست.
          </p>
        );
      }
      const fromStock = review
        ? signPayload(
            session,
            stockReviewPurpose(supplier.id),
            { sealed: seal(review, webServerEnv().WEB_SESSION_SECRET) },
            STOCK_REVIEW_SECONDS,
          )
        : undefined;
      return (
        <ButtonLink
          dir="rtl"
          href={contextHref(
            pageContext(session),
            `${path}#supplier-performance`,
            { fromStock },
            { bindPath: true },
          )}
          tone="secondary"
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
        >
          مشاهدهٔ عملکرد تأمین‌کننده <span className="text-xs">(زبانهٔ جدید)</span>
        </ButtonLink>
      );
    });
}

// One submission per form, whichever row the operator chooses. Bind each option
// to the displayed availability and warehouse. Only the service can allocate it.
function reservationForms(
  session: WebSession,
  warehouseId: string,
  page: StockPage,
): ReservationPanelForms | null {
  const submission = mintReservationSubmission(session, { action: 'reserve' });
  if (!submission || !isWarehouseId(warehouseId)) return null;
  const ttl = inventoryReplayWindowSeconds();
  const items = page.items.filter(
    (item) =>
      item.warehouseId === warehouseId &&
      STOCK_ITEM_ID_PATTERN.test(item.id) &&
      PRODUCT_ID_PATTERN.test(item.productId) &&
      item.reservedQuantity + item.availableQuantity === item.onHandQuantity,
  );
  return {
    lookup: signPayload(session, RESERVATION_TARGET, { warehouseId }, ttl),
    activeChoices: items
      .filter((item) => item.reservedQuantity > 0)
      .map(({ id: stockItemId, productId, reservedQuantity }) => ({
        stockItemId,
        productId,
        reservedQuantity,
        token: signPayload(session, RESERVATION_TARGET, { warehouseId, stockItemId }, ttl),
      })),
    choices: items
      .filter((item) => item.availableQuantity > 0)
      .map(({ id: stockItemId, productId, availableQuantity }) => ({
        stockItemId,
        productId,
        availableQuantity,
        token: signPayload(
          session,
          RESERVATION_TARGET,
          { warehouseId, stock: { stockItemId, availableQuantity, submission } },
          ttl,
        ),
      })),
  };
}

// Resolve seller access and reservation authority on the server for the whole stock page.
export function InventoryScreen(props: InventoryScreenProps): ReactElement | Promise<ReactElement> {
  if (
    typeof window === 'undefined' &&
    (props.query.stockFocus !== undefined ||
      props.query.pickingFocus !== undefined ||
      (props.write?.canOperate && props.query.warehouse !== undefined) ||
      hasOfferTarget(visibleSelection(props), props.query.productId))
  ) {
    return currentSession().then((session) => inventoryView(props, session));
  }
  return inventoryView(props, null);
}

export function inventoryView(
  props: InventoryScreenProps,
  session: WebSession | null,
): ReactElement | Promise<ReactElement> {
  const { warehouses, query: requested, shipments = null, shipmentSides = [], write } = props;
  const denied =
    accessDenied(warehouses) ||
    accessDenied(props.selection?.warehouse) ||
    accessDenied(props.selection?.stock);
  if (
    requested.stockFocus !== undefined &&
    (!session ||
      pageContext(session) !== requested.context ||
      !requested.productId ||
      readStockFocus(session, requested.stockFocus)?.productId !== requested.productId ||
      denied)
  )
    return <NoAccessState />;
  // Picking is optional navigation. Discard invalid context before building any links.
  const pickingReturn =
    session && !requested.stockFocus && !denied ? pickingReturnHref(session, requested) : null;
  const query = pickingReturn ? requested : { ...requested, pickingFocus: undefined };
  const selection = visibleSelection(props);
  const reservations =
    session &&
    write?.canOperate &&
    !denied &&
    pageContext(session) === query.context &&
    selection?.warehouse.kind === 'OK' &&
    selection.warehouse.data.id === query.warehouse &&
    selection.stock?.kind === 'OK'
      ? reservationForms(session, selection.warehouse.data.id, selection.stock.data)
      : null;
  const review = reviewedStock(selection, query);
  const stockTargets = visibleStockTargets(selection, query, review);
  const roles = session && sessionWriteRoles(session);
  const choosingWarehouse = query.stockFocus && !query.warehouse && warehouses.kind === 'OK';
  const canManageOffers = Boolean(
    session &&
    (choosingWarehouse || hasOfferTarget(selection, query.productId)) &&
    roles &&
    !roles.includes(OVERSIGHT_ROLE) &&
    hasSellerRole(roles) &&
    provincePageEnabled(SELLER_OFFERS) &&
    pageContext(session) === query.context,
  );
  const renderView = (supplierPerformance: ReactElement | null): ReactElement => (
    <div className="flex flex-col gap-6">
      {write?.notice ? <Alert tone="success">{INVENTORY_DONE_MESSAGES[write.notice]}</Alert> : null}
      {query.productId && (warehouses.kind === 'OK' || selection?.warehouse.kind === 'OK') ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface-raised p-4 text-sm">
          <div className="min-w-0 wrap-anywhere">
            <p className="font-medium">
              بررسی موجودی محصول <Identifier>{query.productId}</Identifier>
            </p>
            <p className="mt-1 text-content-muted">
              {query.warehouse
                ? 'این فیلتر فقط روی جدول موجودی اعمال می‌شود.'
                : 'انبار را انتخاب کنید.'}{' '}
              موجودی محصول بین همهٔ پیشنهادهای فروش آن مشترک است.
            </p>
            {pickingReturn ? (
              // Native fragment navigation reveals the row inside the collapsed picking summary.
              <a
                className="mt-1 block w-fit font-medium underline"
                href={pickingReturn}
                referrerPolicy="no-referrer"
              >
                بازگشت به جمع اقلام سفارش‌ها
              </a>
            ) : null}
            {canManageOffers ? (
              <OfferManagementLink
                context={query.context}
                productId={query.productId}
                stockFocus={query.stockFocus}
              />
            ) : null}
          </div>
          <ButtonLink tone="secondary" href={inventoryHref(query, { productId: undefined })}>
            حذف فیلتر محصول
          </ButtonLink>
        </div>
      ) : null}
      <WarehousesSection result={warehouses} query={query} write={write} />
      {selection ? (
        <StockSection
          selection={selection}
          reservations={reservations}
          stockTargets={stockTargets}
          query={query}
          write={write}
          canManageOffers={canManageOffers && query.productId === undefined}
          supplierPerformance={supplierPerformance}
        />
      ) : null}
      {selection?.warehouse.kind === 'OK' && selection.movements ? (
        <MovementsSection result={selection.movements} query={query} stockTargets={stockTargets} />
      ) : null}
      {shipments ? (
        <ShipmentsSection
          result={shipments}
          query={{ ...query, stockFocus: undefined, pickingFocus: undefined }}
          sides={shipmentSides}
        />
      ) : null}
    </div>
  );
  const performance =
    session &&
    canManageOffers &&
    selection?.warehouse.kind === 'OK' &&
    selection.warehouse.data.id === query.warehouse
      ? stockSupplierPerformance(session, review)
      : null;
  return performance ? performance.then(renderView) : renderView(null);
}

function WarehouseReadError({
  failure,
  query: {
    context,
    warehouse,
    productId,
    stockFocus,
    pickingFocus,
    warehouseCursor,
    warehouseHistory,
    shipmentSide,
  },
  scope,
}: {
  failure: Extract<ReadResult<unknown>, { kind: 'UNAVAILABLE' | 'MALFORMED' }>;
  query: InContext<InventoryQuery>;
  scope: 'list' | 'selected';
}): ReactElement {
  const selected = scope === 'selected';
  const error = (
    <ErrorState
      description={selected ? 'انبار خوانده نشد.' : 'فهرست انبارها خوانده نشد.'}
      correlationId={failure.correlationId}
    />
  );
  if (!isTransientWarehouseFailure(failure)) return error;
  if (selected && !isWarehouseId(warehouse)) return error;
  if (productId !== undefined && !PRODUCT_ID_PATTERN.test(productId)) return error;

  // Retry only this read's selection, without stale row cursors or command state.
  const href = inventoryHref(
    {
      context,
      productId,
      stockFocus,
      pickingFocus,
      warehouseCursor,
      warehouseHistory,
      shipmentSide,
    },
    { warehouse: selected ? warehouse : undefined },
  );
  return (
    <div className="flex flex-col gap-3">
      {error}
      <ButtonLink href={href} tone="secondary" referrerPolicy="no-referrer" className="self-center">
        {selected
          ? 'تلاش دوباره برای خواندن انبار انتخاب‌شده'
          : 'تلاش دوباره برای خواندن فهرست انبارها'}
      </ButtonLink>
    </div>
  );
}

function WarehousesSection({
  result,
  query,
  write,
}: {
  result: ReadResult<WarehousePage>;
  query: InContext<InventoryQuery>;
  write?: InventoryWriteView;
}) {
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="انبارهای این سازمان در اختیار شما نیست." />;
  }

  if (result.kind === 'NOT_FOUND') {
    return <EmptyState title="انباری یافت نشد" description="این نشست سازمان فعالی ندارد." />;
  }

  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    return <WarehouseReadError failure={result} query={query} scope="list" />;
  }

  const page = result.data;

  return (
    <Section headingId="warehouses" title="انبارها">
      {write ? (
        <div className="mb-4">
          <CommandsOrNote
            write={write}
            scope={{ kind: 'WAREHOUSES' }}
            offered={write.warehouseForms}
          />
        </div>
      ) : null}
      {page.items.length === 0 ? (
        query.warehouseCursor || page.hasMore || page.nextCursor ? (
          <EmptyState
            title="در این صفحه انباری پیدا نشد"
            description="این نتیجه فقط به صفحهٔ فعلی فهرست انبارها مربوط است."
          />
        ) : (
          <EmptyState title="انباری نیست" description="این سازمان هنوز انباری ثبت نکرده است." />
        )
      ) : (
        <>
          <p className="mb-3 text-sm text-content-muted">
            {toPersianDigits(String(page.items.length))} انبار در این صفحه
          </p>
          <ul className="flex flex-col gap-3">
            {page.items.map((warehouse) => (
              <li
                key={warehouse.id}
                className="rounded-lg border border-border bg-surface-raised p-4"
              >
                <Link
                  href={inventoryHref(query, {
                    warehouse: warehouse.id,
                    cursor: undefined,
                    movementCursor: undefined,
                  })}
                  aria-current={warehouse.id === query.warehouse ? 'page' : undefined}
                  referrerPolicy="no-referrer"
                  prefetch={false}
                  className="font-medium underline"
                >
                  <IsolatedText>{warehouse.name}</IsolatedText>
                </Link>
                <p className="mt-1 text-sm text-content-muted">
                  شناسه <Identifier>{warehouse.id}</Identifier> · ثبت‌شده در{' '}
                  {formatJalaliDateLong(warehouse.createdAt)}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}

      <WarehousePagination section="warehouses" query={query} nextCursor={page.nextCursor} />
    </Section>
  );
}

function isEmptyWarehouse(page: StockPage, query: InventoryQuery): boolean {
  return (
    page.items.length === 0 &&
    !query.productId &&
    !query.cursor &&
    !page.hasMore &&
    !page.nextCursor
  );
}

function StockSection({
  selection,
  reservations,
  stockTargets,
  query,
  write,
  canManageOffers,
  supplierPerformance,
}: {
  selection: InventorySelection;
  reservations: ReservationPanelForms | null;
  stockTargets: StockTargets;
  query: InContext<InventoryQuery>;
  write?: InventoryWriteView;
  canManageOffers: boolean;
  supplierPerformance: ReactElement | null;
}) {
  const { warehouse, stock } = selection;

  if (warehouse.kind === 'FORBIDDEN') {
    return <NoAccessState description="موجودی این انبار در اختیار شما نیست." />;
  }

  if (warehouse.kind === 'NOT_FOUND') {
    return <EmptyState title="انبار یافت نشد" description="انبار درخواستی در این سازمان نیست." />;
  }

  if (warehouse.kind === 'UNAVAILABLE' || warehouse.kind === 'MALFORMED') {
    return <WarehouseReadError failure={warehouse} query={query} scope="selected" />;
  }

  const title = <IsolatedText>{warehouse.data.name}</IsolatedText>;
  // The forms are drawn only for a warehouse and a stock list the service answered:
  // with the service degraded, or the list refused, nothing is offered.
  const page = stock?.kind === 'OK' ? stock.data : null;
  const items = page?.items;

  return (
    <Section headingId="stock" title={<>موجودی انبار {title}</>} actions={supplierPerformance}>
      {write && page ? (
        <div className="mb-4 flex flex-col gap-2">
          {isEmptyWarehouse(page, query) && write.canOperate ? (
            <p className="text-sm text-content-muted">{INVENTORY_NO_STOCK_FOR_ADJUSTMENT}</p>
          ) : null}
          <CommandsOrNote
            write={write}
            scope={{ kind: 'WAREHOUSE', warehouseId: warehouse.data.id }}
            offered={write.selectionForms}
            items={page.items}
          />
          {reservations ? (
            <ReservationPanel
              key={[write.binding.owner, write.binding.session, warehouse.data.id].join('/')}
              csrfToken={write.csrfToken}
              forms={reservations}
            />
          ) : null}
        </div>
      ) : null}
      {items ? (
        <div dir="rtl" className="mb-4 text-sm">
          <p className="font-medium">شمار ردیف‌های موجودی در این صفحه</p>
          <ul className="mt-1 flex flex-wrap gap-x-6 gap-y-1">
            <li>
              بدون موجودی قابل‌استفاده:{' '}
              {formatQuantity(items.filter((item) => item.availableQuantity === 0).length)}
            </li>
            <li>
              دارای موجودی قابل‌استفاده:{' '}
              {formatQuantity(items.filter((item) => item.availableQuantity > 0).length)}
            </li>
            <li>
              دارای رزرو: {formatQuantity(items.filter((item) => item.reservedQuantity > 0).length)}
            </li>
            <li>
              بدون موجودی فیزیکی:{' '}
              {formatQuantity(
                items.filter((item) => item.availableQuantity === 0 && item.onHandQuantity === 0)
                  .length,
              )}
            </li>
            <li>
              تمام موجودی رزروشده:{' '}
              {formatQuantity(
                items.filter(
                  (item) =>
                    item.availableQuantity === 0 &&
                    item.onHandQuantity > 0 &&
                    item.reservedQuantity === item.onHandQuantity,
                ).length,
              )}
            </li>
          </ul>
        </div>
      ) : null}
      <StockBody
        stock={stock}
        stockTargets={stockTargets}
        query={query}
        canManageOffers={canManageOffers}
      />
    </Section>
  );
}

/** The forms of a slot, or the fixed note to a viewer the service would refuse. */
function CommandsOrNote({
  write,
  scope,
  offered,
  items,
}: {
  write: InventoryWriteView;
  scope: InventoryScope;
  offered: readonly OfferedInventoryCommand[];
  items?: readonly AdjustableItem[];
}) {
  if (!write.canOperate) {
    return <p className="text-sm text-content-muted">{INVENTORY_READ_ONLY_NOTE}</p>;
  }
  return (
    <InventoryCommands
      scope={scope}
      offered={offered}
      csrfToken={write.csrfToken}
      binding={write.binding}
      sessionMaxAgeSeconds={write.sessionMaxAgeSeconds}
      items={items}
      pageHref={write.pageHref}
    />
  );
}

const WAREHOUSE_PAGES = {
  warehouses: {
    label: 'انبارها',
    back: 'انبارهای قبلی',
    forward: 'انبارهای بعدی',
    cursor: 'warehouseCursor',
    history: 'warehouseHistory',
  },
  stock: {
    label: 'موجودی انبار',
    back: 'صفحهٔ قبل',
    forward: 'صفحهٔ بعد',
    cursor: 'cursor',
    history: 'stockHistory',
  },
  movements: {
    label: 'دفتر حرکت موجودی',
    back: 'حرکت‌های جدیدتر',
    forward: 'حرکت‌های قدیمی‌تر',
    cursor: 'movementCursor',
    history: 'movementHistory',
  },
} as const;

function WarehousePagination({
  section,
  query,
  nextCursor,
}: {
  section: keyof typeof WAREHOUSE_PAGES;
  query: InContext<InventoryQuery>;
  nextCursor?: string | null;
}): ReactElement | null {
  const page = WAREHOUSE_PAGES[section];
  const cursor = query[page.cursor];
  const history = query[page.history] ?? [];
  const visited = cursor ? [...history, cursor] : [];
  const next = warehouseCursorSchema.safeParse(nextCursor);
  const canAdvance = next.success && !visited.includes(next.data);
  if (!cursor && !canAdvance) return null;
  const previous = history.at(-1);
  const href = (position: string | undefined, prior: readonly string[]): string =>
    inventoryHref(query, { [page.cursor]: position, [page.history]: prior });
  return (
    <nav dir="rtl" aria-label={`صفحه‌های ${page.label}`} className="mt-4 flex flex-wrap gap-2">
      {cursor && section === 'warehouses' ? (
        <ButtonLink
          href={`${href(undefined, [])}#${section}`}
          referrerPolicy="no-referrer"
          tone="secondary"
        >
          بازگشت به صفحهٔ اول انبارها
        </ButtonLink>
      ) : null}
      {cursor && (previous || section !== 'warehouses') ? (
        <ButtonLink
          href={`${href(previous, history.slice(0, -1))}#${section}`}
          title={previous ? undefined : `بازگشت به نخستین صفحهٔ ${page.label}`}
          referrerPolicy="no-referrer"
          tone="secondary"
        >
          {page.back}
        </ButtonLink>
      ) : null}
      {canAdvance ? (
        <ButtonLink href={href(next.data, visited)} referrerPolicy="no-referrer" tone="secondary">
          {page.forward}
        </ButtonLink>
      ) : null}
    </nav>
  );
}

function MovementStockLink({
  target,
}: {
  target: StockTarget | null | undefined;
}): ReactElement | null {
  if (!target) return null;
  // A native fragment keeps both pagination histories and the current read context intact.
  return (
    <a
      className="mt-1 block w-fit font-medium underline"
      href={`#${target.rowId}`}
      referrerPolicy="no-referrer"
    >
      مشاهدهٔ موجودی محصول <Identifier>{target.productId}</Identifier>
    </a>
  );
}

function MovementsSection({
  result,
  query,
  stockTargets,
}: {
  result: ReadResult<MovementPage>;
  query: InContext<InventoryQuery>;
  stockTargets: StockTargets;
}) {
  if (
    result.kind === 'FORBIDDEN' ||
    (result.kind === 'UNAVAILABLE' && result.status === HTTP_UNAUTHORIZED)
  ) {
    return (
      <Section headingId="movements" title="دفتر حرکت موجودی">
        <NoAccessState description="دفتر حرکت موجودی این انبار در اختیار شما نیست." />
      </Section>
    );
  }
  if (result.kind === 'NOT_FOUND') return null;
  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    return (
      <Section headingId="movements" title="دفتر حرکت موجودی">
        <div className="flex flex-col gap-3">
          <ErrorState
            description="دفتر حرکت موجودی خوانده نشد. کمی بعد دوباره تلاش کنید."
            correlationId={result.correlationId}
          />
          <ButtonLink
            href={inventoryHref(query, {})}
            referrerPolicy="no-referrer"
            tone="secondary"
            className="self-center"
          >
            تلاش دوباره برای خواندن دفتر حرکت موجودی
          </ButtonLink>
        </div>
        <WarehousePagination section="movements" query={query} />
      </Section>
    );
  }

  const page = result.data;
  return (
    <Section headingId="movements" title="دفتر حرکت موجودی">
      {page.items.length === 0 ? (
        query.movementCursor || page.hasMore || page.nextCursor ? (
          <EmptyState
            title="در این صفحه حرکتی پیدا نشد"
            description="این نتیجه فقط به صفحهٔ فعلی دفتر حرکت موجودی مربوط است."
          />
        ) : (
          <EmptyState
            title="حرکتی ثبت نشده"
            description="هنوز موجودی این انبار تغییری نکرده است."
          />
        )
      ) : (
        <>
          <p className="mb-3 text-sm text-content-muted">
            دفتر فقط افزوده می‌شود: هر حرکت مقدار تغییر و موجودی پس از آن را نشان می‌دهد، تازه‌ترین
            بالا.
          </p>
          <TableScroll label="حرکت‌های موجودی انبار">
            <table className="w-full border-collapse text-sm">
              <caption className="sr-only">حرکت‌های موجودی انبار</caption>
              <thead>
                <tr className="border-b border-border text-start text-content-muted">
                  <th scope="col" className="p-3 text-start font-medium">
                    نوع
                  </th>
                  <th scope="col" className="p-3 text-start font-medium">
                    کالا
                  </th>
                  <th scope="col" className="p-3 text-start font-medium">
                    تغییر موجودی
                  </th>
                  <th scope="col" className="p-3 text-start font-medium">
                    موجودی پس از آن
                  </th>
                  <th scope="col" className="p-3 text-start font-medium">
                    مرجع
                  </th>
                  <th scope="col" className="p-3 text-start font-medium">
                    زمان
                  </th>
                </tr>
              </thead>
              <tbody>
                {page.items.map((movement) => (
                  <tr key={movement.id} className="border-b border-border">
                    <td className="p-3">
                      {movementTypeLabel(movement.type)}
                      {movement.bySystem ? (
                        <span className="text-content-muted"> (خودکار)</span>
                      ) : null}
                    </td>
                    <td className="p-3">
                      <Identifier>{movement.stockItemId}</Identifier>
                      <MovementStockLink target={stockTargets.get(movement.stockItemId)} />
                    </td>
                    <td className="p-3">{formatDelta(movement.onHandDelta)}</td>
                    <td className="p-3">{formatQuantity(movement.onHandAfter)}</td>
                    <td className="p-3">
                      {movement.sourceReference ? (
                        <Identifier>{movement.sourceReference}</Identifier>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="p-3 text-content-muted">
                      {formatJalaliDateLong(movement.createdAt)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </>
      )}
      <WarehousePagination section="movements" query={query} nextCursor={page.nextCursor} />
    </Section>
  );
}

/** A signed change as Persian digits with an explicit sign: «+۵» or «−۵». */
function formatDelta(delta: number): string {
  if (delta === 0) return formatQuantity(0);
  return `${delta > 0 ? '+' : '−'}${formatQuantity(Math.abs(delta))}`;
}

const shipmentSideLabels: Record<ShipmentSide, string> = {
  consignee: 'ورودی',
  origin: 'خروجی',
};

function ShipmentsSection({
  result,
  query,
  sides,
}: {
  result: ReadResult<ShipmentPage>;
  query: InContext<InventoryQuery>;
  sides: readonly ShipmentSide[];
}) {
  if (result.kind === 'NOT_FOUND') return null;
  return (
    <Section headingId="shipments" title="محموله‌ها">
      {sides.length > 0 ? (
        <nav aria-label="جهت محموله‌ها" className="mb-4 flex flex-wrap gap-2">
          {[undefined, ...sides].map((side) => {
            const active = result.kind !== 'FORBIDDEN' && query.shipmentSide === side;
            return (
              <ButtonLink
                key={side ?? 'all'}
                href={inventoryHref(query, { shipmentSide: side, shipmentCursor: undefined })}
                referrerPolicy="no-referrer"
                tone={active ? 'primary' : 'secondary'}
                aria-current={active ? 'page' : undefined}
              >
                {side ? shipmentSideLabels[side] : 'همهٔ محموله‌ها'}
              </ButtonLink>
            );
          })}
        </nav>
      ) : null}
      {result.kind === 'FORBIDDEN' ? (
        <NoAccessState
          description={
            sides.length
              ? 'این جهت برای نمایش محموله‌ها در دسترس نیست.'
              : 'محموله‌های این سازمان در اختیار شما نیست.'
          }
        />
      ) : result.kind === 'OK' ? (
        <ShipmentList page={result.data} query={query} />
      ) : (
        <div className="flex flex-col gap-3">
          <ErrorState
            description="فهرست محموله‌ها خوانده نشد. کمی بعد دوباره تلاش کنید."
            correlationId={result.correlationId}
          />
          <ButtonLink
            href={inventoryHref(query, {})}
            referrerPolicy="no-referrer"
            tone="secondary"
            className="self-center"
          >
            تلاش دوباره برای خواندن فهرست محموله‌ها
          </ButtonLink>
        </div>
      )}
    </Section>
  );
}

function ShipmentList({ page, query }: { page: ShipmentPage; query: InContext<InventoryQuery> }) {
  const statusLabels = page.items.map((shipment) => shipmentStatusLabel(shipment.status));
  const position = shipmentPosition(query.shipmentSide, query.shipmentCursor);
  const { cursor, previous, next } = shipmentNavigation(
    query.shipmentSide,
    query.shipmentCursor,
    page.nextCursor,
  );

  return (
    <>
      <div dir="rtl" className="mb-4 text-sm">
        <p className="font-medium">شمار محموله‌های این صفحه: {formatQuantity(page.items.length)}</p>
        {statusLabels.length > 0 ? (
          <ul
            aria-label="وضعیت محموله‌های این صفحه"
            className="mt-1 flex flex-wrap gap-x-6 gap-y-1"
          >
            {[...new Set(statusLabels)].map((label) => (
              <li key={label}>
                <bdi>{label}</bdi>:{' '}
                {formatQuantity(statusLabels.filter((status) => status === label).length)}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {page.items.length === 0 ? (
        <EmptyState
          title={cursor || next ? 'صفحهٔ خالی' : 'محموله‌ای نیست'}
          description="در این صفحه محموله‌ای برای نمایش وجود ندارد."
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {page.items.map((shipment) => (
            <li
              key={shipment.id}
              className="flex flex-wrap items-baseline justify-between gap-2 rounded-lg border border-border bg-surface-raised p-4"
            >
              <div className="min-w-0 wrap-anywhere">
                <Link
                  href={contextHref(
                    query.context,
                    `/inventory/shipments/${encodeURIComponent(shipment.id)}`,
                    position,
                    { bindPath: true },
                  )}
                  referrerPolicy="no-referrer"
                  className="font-medium underline"
                >
                  <Identifier>{shipment.id}</Identifier>
                </Link>
                <p className="mt-1 text-sm text-content-muted">
                  از انبار <Identifier>{shipment.originWarehouseId}</Identifier> به سازمان{' '}
                  <OrganizationReference id={shipment.consigneeOrganizationId} /> · ایجاد در{' '}
                  {formatJalaliDateLong(shipment.createdAt)}
                </p>
              </div>
              <StatusBadge status={shipment.status} label={shipmentStatusLabel(shipment.status)} />
            </li>
          ))}
        </ul>
      )}
      {cursor || next ? (
        <nav dir="rtl" aria-label="صفحه‌های محموله‌ها" className="mt-4 flex flex-wrap gap-2">
          {cursor ? (
            <ButtonLink
              href={`${inventoryHref(query, { shipmentCursor: previous })}#shipments`}
              title={previous ? undefined : 'بازگشت به نخستین صفحهٔ محموله‌ها'}
              referrerPolicy="no-referrer"
              tone="secondary"
            >
              محموله‌های قبلی
            </ButtonLink>
          ) : null}
          {next ? (
            <ButtonLink
              href={inventoryHref(query, { shipmentCursor: next })}
              referrerPolicy="no-referrer"
              tone="secondary"
            >
              محموله‌های بعدی
            </ButtonLink>
          ) : null}
        </nav>
      ) : null}
    </>
  );
}

function StockRecoveryLink({
  query: { context, warehouse, productId, stockFocus, pickingFocus, shipmentSide },
  action,
}: {
  query: InContext<InventoryQuery>;
  action: 'retry' | 'change-warehouse';
}): ReactElement | null {
  if (!isWarehouseId(warehouse)) return null;
  if (productId !== undefined && !PRODUCT_ID_PATTERN.test(productId)) return null;
  if (action === 'change-warehouse' && !productId) return null;

  // Start a fresh GET without replaying paging positions or a command confirmation.
  const href = inventoryHref(
    { context, productId, stockFocus, pickingFocus, shipmentSide },
    { warehouse: action === 'retry' ? warehouse : undefined },
  );
  return (
    <ButtonLink href={href} tone="secondary" referrerPolicy="no-referrer" className="self-center">
      {action === 'retry' ? 'تلاش دوباره برای خواندن موجودی' : 'انتخاب انبار دیگر'}
    </ButtonLink>
  );
}

function StockBody({
  stock,
  stockTargets,
  query,
  canManageOffers,
}: {
  stock: ReadResult<StockPage> | null;
  stockTargets: StockTargets;
  query: InContext<InventoryQuery>;
  canManageOffers: boolean;
}) {
  if (stock === null) return null;

  if (stock.kind === 'FORBIDDEN') {
    return <NoAccessState description="موجودی این انبار در اختیار شما نیست." />;
  }

  if (stock.kind === 'NOT_FOUND') {
    return <EmptyState title="موجودی یافت نشد" description="انبار درخواستی در این سازمان نیست." />;
  }

  if (stock.kind === 'UNAVAILABLE' || stock.kind === 'MALFORMED') {
    return (
      <div className="flex flex-col gap-3">
        <ErrorState
          description="موجودی انبار خوانده نشد. کمی بعد دوباره تلاش کنید."
          correlationId={stock.correlationId}
        />
        <StockRecoveryLink query={query} action="retry" />
      </div>
    );
  }

  const page = stock.data;
  const pagination = query.productId ? null : (
    <WarehousePagination section="stock" query={query} nextCursor={page.nextCursor} />
  );

  if (page.items.length === 0) {
    if (query.productId) {
      return (
        <EmptyState
          title="موجودی این محصول ثبت نشده است"
          description="برای این محصول در انبار انتخاب‌شده رکوردی وجود ندارد. انبار دیگری را بررسی کنید."
          action={<StockRecoveryLink query={query} action="change-warehouse" />}
        />
      );
    }
    return isEmptyWarehouse(page, query) ? (
      <EmptyState title="موجودی‌ای نیست" description="در این انبار هنوز کالایی ثبت نشده است." />
    ) : (
      <>
        <EmptyState
          title="در این صفحه کالایی پیدا نشد"
          description="این نتیجه فقط به صفحهٔ فعلی موجودی انبار مربوط است."
        />
        {pagination}
      </>
    );
  }

  return (
    <>
      <TableScroll label="موجودی کالاها در انبار">
        <table className="w-full border-collapse text-sm">
          <caption className="sr-only">موجودی کالاها در انبار</caption>
          <thead>
            <tr className="border-b border-border text-start text-content-muted">
              <th scope="col" className="p-3 text-start font-medium">
                کالا
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                موجود
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                رزروشده
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                قابل‌استفاده
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                آخرین تغییر
              </th>
            </tr>
          </thead>
          <tbody>
            {page.items.map((item, index) => (
              <tr
                key={`${item.id}:${index}`}
                id={stockTargets.get(item.id)?.rowId}
                tabIndex={stockTargets.get(item.id) ? -1 : undefined}
                className="scroll-mt-24 border-b border-border -outline-offset-2 outline-focus target:outline-2"
              >
                <td className="p-3">
                  <Identifier>{item.productId}</Identifier>
                  {canManageOffers ? (
                    <OfferManagementLink context={query.context} productId={item.productId} />
                  ) : null}
                </td>
                <td className="p-3">{formatQuantity(item.onHandQuantity)}</td>
                <td className="p-3">{formatQuantity(item.reservedQuantity)}</td>
                <td className="p-3 font-medium">{formatQuantity(item.availableQuantity)}</td>
                <td className="p-3 text-content-muted">{formatJalaliDateLong(item.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>

      {pagination}
    </>
  );
}
