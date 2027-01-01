import { redirect } from 'next/navigation';

import {
  Alert,
  AppShell,
  ButtonLink,
  ErrorState,
  Identifier,
  IsolatedText,
  PageHeader,
  Section,
  StatusBadge,
  TableScroll,
  TopBar,
} from '@/ui';
import { FLASH_PARAM } from '@/lib/form-fields';
import { contextHref } from '@/lib/page-context';
import {
  INVENTORY_COMMANDS,
  PRODUCT_ID_PATTERN,
  shipmentStatusLabel,
  type InventoryScope,
} from '@/lib/inventory-commands';
import { formatQuantity, isWarehouseId } from '@/lib/inventory-fields';
import { currentSession } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import { readFlash } from '@/server/flash';
import { mintInventorySubmission } from '@/server/inventory-replay';
import { inventoryCallerOf, mayOperateInventory } from '@/server/inventory-commands';
import type { WebSession } from '@/server/session';
import {
  fetchMovements,
  fetchShipments,
  fetchStock,
  fetchWarehouse,
  fetchWarehouses,
  shipmentFilter,
  type ReadResult,
} from '@/server/inventory';
import { submissionBinding } from '@/server/submission';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import { readStockFocus } from '@/app/marketplace/offers/stock-focus';
import { readShipmentOrder, shipmentOrderTag } from '@/app/orders/[id]/OrderDetailScreen';
import { InventoryCommands, type OfferedInventoryCommand } from './InventoryCommands';
import {
  InventoryScreen,
  WAREHOUSE_LIST_SCOPE,
  warehousePosition,
  type InventoryQuery,
  type InventorySelection,
  type InventoryWriteView,
} from './InventoryScreen';
import { ShipmentReservation } from './ShipmentReservation';
import { mintPreparedShipment, readShipmentPreparation } from './shipment-preparation';
import { shipmentReservationRetry } from './shipment-reservation-retry';
import { signSelection } from './shipments/[id]/shipment-holds';
import {
  mintShipmentReservation,
  readOrderHolds,
  readShipmentStock,
  reservationLines,
  reservationOrderTag,
  type ShipmentStock,
} from './shipment-stock';
import { shipmentNavigation } from './shipment-navigation';
import { actingScope } from '@/server/session-organization';
import {
  pageContext,
  pageHref,
  pageParamsWithContext,
  type PageParams,
} from '@/server/page-context';

/**
 * The `/inventory` route — انبار (docs/16 § ۱۶٫۶): warehouses, stock, the
 * ledger and the shipments, with the operator commands of inventory-service
 * (a warehouse, a receipt, an adjustment, a new shipment) for a viewer whose
 * token roles the service would accept (`mayOperateInventory`, a copy of its
 * check — UX only; the service decides again on every request).
 *
 * The overview limits shipment filters to the viewer's roles. Inventory-service decides
 * who may read (configured roles; the oversight role and the platform
 * administrator are always refused) and a refusal is rendered as an outcome
 * (`docs/16` § ۱۶٫۱۱).
 */
export const dynamic = 'force-dynamic';

function one(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export default async function InventoryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/inventory');

  const { kind, params } = await pageParamsWithContext(session, searchParams);
  const preparing = params.shipmentOrder !== undefined;
  const { stockFocus } = params;
  const rejected =
    kind === 'rejected' ||
    (stockFocus !== undefined &&
      (preparing ||
        typeof stockFocus !== 'string' ||
        typeof params.productId !== 'string' ||
        readStockFocus(session, stockFocus)?.productId !== params.productId));
  let description: string;
  let content: React.JSX.Element;
  if (rejected) {
    // A rejected link must never fall through to the active organization's reads or forms.
    description =
      kind === 'rejected'
        ? 'این پیوند برای سازمان فعلی معتبر نیست. فهرست انبارهای سازمان فعلی را دوباره باز کنید.'
        : 'پیوند بررسی موجودی معتبر نیست. از فهرست پیشنهادهای فروش دوباره شروع کنید.';
    content = (
      <InventoryScreen
        warehouses={{ kind: 'FORBIDDEN' }}
        selection={null}
        query={{ context: pageContext(session) }}
      />
    );
  } else if (preparing) {
    description = 'ایجاد محموله به‌تنهایی وضعیت سفارش یا موجودی انبار را تغییر نمی‌دهد.';
    content = await prepareShipment(session, params);
  } else {
    description = 'انبارهای این سازمان و موجودی هر کالا: موجود، رزروشده و قابل‌استفاده.';
    content = await inventoryOverview(session, params, stockFocus);
  }
  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/inventory" />}
    >
      <PageHeader
        title={preparing && !rejected ? 'آماده‌سازی محموله' : 'انبار'}
        description={description}
        actions={
          rejected && (
            <ButtonLink href="/inventory" tone="quiet">
              بازگشت به فهرست انبارها
            </ButtonLink>
          )
        }
      />
      <div className="mt-4">{content}</div>
    </AppShell>
  );
}

const HTTP_SERVER_ERROR_MIN = 500;

async function prepareShipment(
  session: WebSession,
  params: PageParams,
): Promise<React.JSX.Element> {
  const unavailable = (
    <Alert tone="warning">
      آماده‌سازی محموله ممکن نیست. دسترسی و وضعیت سفارش و انبار را دوباره بررسی کنید.
    </Alert>
  );
  const order = await readShipmentOrder(session, params.shipmentOrder);
  const { shipmentContext } = params;
  if (!order || shipmentContext !== shipmentOrderTag(order)) return unavailable;
  const href = (warehouse?: string, wcursor?: string, additionalShipment?: string): string =>
    pageHref(session, '/inventory', {
      shipmentOrder: order.id,
      shipmentContext,
      warehouse,
      wcursor,
      additionalShipment,
    });
  const summary = (
    <p className="text-sm">
      سفارش <Identifier>{order.id}</Identifier> برای خریدار{' '}
      <Identifier>{order.buyerOrganizationId}</Identifier>
    </p>
  );
  const chosen = params.warehouse;
  const originFailure = (
    result: Exclude<ReadResult<unknown>, { kind: 'OK' }>,
    retryHref: string,
  ): React.JSX.Element => {
    if (result.kind !== 'UNAVAILABLE' || result.status < HTTP_SERVER_ERROR_MIN) return unavailable;
    return (
      <div dir="rtl" className="flex flex-col items-center gap-3">
        <ErrorState
          className="w-full"
          description={
            chosen
              ? 'اطلاعات انبار مبدأ خوانده نشد. کمی بعد دوباره تلاش کنید.'
              : 'فهرست انبارهای مبدأ خوانده نشد. کمی بعد دوباره تلاش کنید.'
          }
          correlationId={result.correlationId}
        />
        <ButtonLink href={retryHref} tone="secondary" referrerPolicy="no-referrer">
          {chosen ? 'تلاش دوباره برای خواندن انبار مبدأ' : 'تلاش دوباره برای خواندن فهرست انبارها'}
        </ButtonLink>
      </div>
    );
  };
  if (chosen === undefined) {
    const cursor = one(params.wcursor);
    const warehouses = await fetchWarehouses(session, cursor);
    if (warehouses.kind !== 'OK') return originFailure(warehouses, href(undefined, cursor));
    if (warehouses.data.items.some(({ id }) => !isWarehouseId(id))) return unavailable;
    const { items, nextCursor } = warehouses.data;
    return (
      <Section title="انتخاب انبار مبدأ" headingId="shipment-origin">
        {summary}
        {items.length === 0 && <p>انباری برای انتخاب یافت نشد.</p>}
        <ul className="mt-3 divide-y divide-border">
          {items.map(({ id, name }) => (
            <li key={id} className="py-2">
              <ButtonLink href={href(id)} referrerPolicy="no-referrer">
                <IsolatedText>{name}</IsolatedText> <Identifier>{id}</Identifier>
              </ButtonLink>
            </li>
          ))}
        </ul>
        {nextCursor && (
          <ButtonLink tone="quiet" href={href(undefined, nextCursor)} referrerPolicy="no-referrer">
            انبارهای بعدی
          </ButtonLink>
        )}
      </Section>
    );
  }

  if (typeof chosen !== 'string' || !isWarehouseId(chosen)) return unavailable;
  const warehouse = await fetchWarehouse(session, chosen);
  if (warehouse.kind !== 'OK') return originFailure(warehouse, href(chosen));

  const origin = (
    <>
      {summary}
      <div className="my-3 flex flex-wrap items-center gap-2">
        <IsolatedText>{warehouse.data.name}</IsolatedText> <Identifier>{chosen}</Identifier>
        <ButtonLink tone="quiet" href={href()} referrerPolicy="no-referrer">
          تغییر انبار
        </ButtonLink>
      </div>
    </>
  );
  const preparation = await readShipmentPreparation(session, order, chosen);
  if (!preparation || (params.additionalShipment !== undefined && !preparation.additional)) {
    return (
      <Section title="انبار مبدأ" headingId="shipment-origin">
        {origin}
        <Alert tone="warning">
          فهرست محموله‌های سفارش تغییر کرده یا بررسی کامل آن ممکن نیست. پیش از ایجاد محموله دوباره
          بررسی کنید.
        </Alert>
        <ButtonLink href={href(chosen)} referrerPolicy="no-referrer">
          بررسی دوبارهٔ محموله‌های سفارش
        </ButtonLink>
      </Section>
    );
  }
  const { items, additional } = preparation;
  if (additional && params.additionalShipment !== additional) {
    return (
      <Section title="انبار مبدأ" headingId="shipment-origin">
        {origin}
        <Alert tone="warning">
          برای این سفارش قبلاً محموله ثبت شده است. برای ادامه، محمولهٔ مورد نظر را انتخاب کنید.
        </Alert>
        <ul className="my-3 divide-y divide-border">
          {items.map(({ id, status, href: shipmentHref }) => (
            <li key={id} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <ButtonLink
                href={`${shipmentHref}#${status === 'DELIVERED' ? 'shipment-tracking' : 'shipment-next'}`}
                referrerPolicy="no-referrer"
              >
                {status === 'DELIVERED' ? 'بررسی محموله' : 'ادامهٔ محموله'}{' '}
                <Identifier>{id}</Identifier>
              </ButtonLink>
              <StatusBadge status={status} label={shipmentStatusLabel(status)} />
            </li>
          ))}
        </ul>
        <ButtonLink
          tone="secondary"
          href={href(chosen, undefined, additional)}
          referrerPolicy="no-referrer"
        >
          آماده‌سازی محمولهٔ دیگر
        </ButtonLink>
      </Section>
    );
  }

  const products = await readShipmentStock(session, chosen, order.lines);
  const { pending, marker } = await shipmentReservationRetry(session, order.id, chosen);
  const snapshot = reservationLines(chosen, products);
  const holds =
    !pending && snapshot ? await readOrderHolds(session, order.id, snapshot) : undefined;
  const reservation =
    pending?.replay ??
    (holds?.length === 0 && snapshot?.stockTag
      ? mintShipmentReservation(session, order, chosen, snapshot.stockTag)
      : null);
  const orderTag = reservationOrderTag(order);
  const binding = submissionBinding(session);
  const scope = { kind: 'WAREHOUSE', warehouseId: chosen } as const;
  const shipmentOrder = {
    orderReference: order.id,
    consigneeOrganizationId: order.buyerOrganizationId,
    warehouseHref: pageHref(session, '/inventory', { warehouse: chosen }),
  };
  const submission = mintPreparedShipment(session, scope, order, additional);
  return (
    <Section title="انبار مبدأ" headingId="shipment-origin">
      {origin}
      {additional && (
        <Alert tone="warning">
          در حال آماده‌سازی محمولهٔ دیگری برای همین سفارش هستید.{' '}
          <a href={href(chosen)} referrerPolicy="no-referrer" className="underline">
            بازگشت به محموله‌های سفارش
          </a>
        </Alert>
      )}
      {shipmentStockPreview(products)}
      <InventoryCommands
        key={binding.session}
        shipmentReservation={
          <ShipmentReservation
            key={`${order.id}.${chosen}.${shipmentContext}`}
            csrfToken={session.csrfToken}
            marker={marker}
            replay={reservation}
            existing={
              holds === null
                ? null
                : holds?.map((hold) => ({
                    id: hold.id,
                    stockItemId: hold.stockItemId,
                    quantity: hold.quantity,
                    select: signSelection(session, hold, orderTag),
                  }))
            }
            retryAfterSeconds={pending?.retryAfterSeconds}
            warehouseHref={shipmentOrder.warehouseHref}
          />
        }
        scope={scope}
        offered={[{ command: 'CREATE_SHIPMENT', submission, shipmentOrder }]}
        csrfToken={session.csrfToken}
        binding={binding}
        sessionMaxAgeSeconds={webServerEnv().WEB_SESSION_MAX_AGE_SECONDS}
        pageHref={href(chosen)}
      />
    </Section>
  );
}

function shipmentStockPreview(products: ShipmentStock | null): React.JSX.Element {
  if (!products) return <Alert tone="warning">موجودی این انبار در دسترس نیست.</Alert>;
  const title = 'مقایسهٔ موجودی انبار با سفارش';
  return (
    <div className="mb-4">
      <h3 className="font-medium">{title}</h3>
      <p className="my-2 text-sm text-content-muted">
        موجودی ممکن است تغییر کند. این پیش‌نمایش کالا را رزرو نمی‌کند و به معنی ارسال یا تحویل سفارش
        نیست.
      </p>
      <TableScroll label={title}>
        <table className="w-full border-collapse text-start text-sm">
          <thead>
            <tr>
              {['کالا', 'نیاز سفارش', 'قابل‌استفاده', 'نتیجهٔ مقایسه'].map((label) => (
                <th key={label} scope="col" className="whitespace-nowrap p-2 text-start">
                  {label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...products].map(([id, { name, required, balance: stock }]) => {
              const balance = stock === null ? null : stock?.availableQuantity;
              return (
                <tr key={id} className="border-t border-border">
                  <th scope="row" className="wrap-anywhere p-2 text-start font-normal">
                    <IsolatedText>{name}</IsolatedText>
                    <span className="block text-xs text-content-muted">
                      <Identifier>{id}</Identifier>
                    </span>
                  </th>
                  <td className="p-2">{formatQuantity(required)}</td>
                  <td className="p-2">{balance == null ? '—' : formatQuantity(balance)}</td>
                  <td className="whitespace-nowrap p-2">
                    {balance === undefined ? (
                      'موجودی خوانده نشد'
                    ) : balance === null ? (
                      'موجودی ثبت نشده است'
                    ) : balance < required ? (
                      <strong>کسری {formatQuantity(required - balance)}</strong>
                    ) : (
                      'موجودی کافی است'
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableScroll>
    </div>
  );
}

async function inventoryOverview(
  session: WebSession,
  params: PageParams,
  stockFocus?: string,
): Promise<React.JSX.Element> {
  const chosen = one(params.warehouse);
  const { side, sides } = shipmentFilter(session, params.side);
  const navigation = shipmentNavigation(side, params.scursor);
  const productId = params.productId;
  const invalidProduct =
    productId !== undefined &&
    (typeof productId !== 'string' || !PRODUCT_ID_PATTERN.test(productId));
  // A warehouse id the service could not have issued is dropped, not forwarded
  // to earn a refusal the person cannot act on.
  // A malformed or repeated product must never open unrelated stock.
  const warehouse = !invalidProduct && isWarehouseId(chosen) ? chosen : undefined;
  const discovery = warehousePosition(WAREHOUSE_LIST_SCOPE, params.wcursor, params.whistory);
  const stock =
    productId === undefined ? warehousePosition(warehouse, params.cursor, params.history) : {};
  const movements = warehousePosition(warehouse, params.mcursor, params.mhistory);
  const query: InventoryQuery = {
    warehouse,
    productId: invalidProduct ? undefined : productId,
    stockFocus,
    pickingFocus:
      !stockFocus && productId && !invalidProduct && typeof params.pickingFocus === 'string'
        ? params.pickingFocus
        : undefined,
    warehouseCursor: discovery.cursor,
    warehouseHistory: discovery.history,
    cursor: stock.cursor,
    stockHistory: stock.history,
    movementCursor: movements.cursor,
    movementHistory: movements.history,
    shipmentSide: side ?? undefined,
    shipmentCursor: navigation.scursor,
  };

  const [warehouses, selection, shipments] = await Promise.all([
    fetchWarehouses(session, query.warehouseCursor),
    readSelection(session, query),
    side === null
      ? ({ kind: 'FORBIDDEN' } as const)
      : fetchShipments(session, { side, cursor: navigation.cursor }),
  ]);

  const flash = params[FLASH_PARAM];
  const notice = readFlash(
    session,
    typeof flash === 'string' ? flash : undefined,
    // Every confirmation lands on the warehouse it touched or on the list: a created
    // warehouse is addressed by its own id, a receipt or adjustment by the chosen one.
    query.warehouse ?? '',
    INVENTORY_COMMANDS,
  );
  const write = writeView(session, query, selection, notice);

  return (
    <InventoryScreen
      warehouses={warehouses}
      selection={selection}
      query={{ ...query, context: pageContext(session) }}
      shipments={shipments}
      shipmentSides={sides}
      write={write}
    />
  );
}

async function readSelection(
  session: WebSession,
  query: InventoryQuery,
): Promise<InventorySelection | null> {
  if (!query.warehouse) return null;
  const [warehouse, stock, movements] = await Promise.all([
    fetchWarehouse(session, query.warehouse),
    fetchStock(session, query.warehouse, query.cursor, query.productId),
    fetchMovements(session, query.warehouse, query.movementCursor),
  ]);
  // The warehouse is the gate: another organization's is 404 there, and its
  // stock and ledger answers are not shown whatever they were.
  const open = warehouse.kind === 'OK';
  return { warehouse, stock: open ? stock : null, movements: open ? movements : null };
}

/**
 * What the forms need. A viewer the service would refuse (`mayOperateInventory`)
 * is drawn none and is told so in fixed words; everyone else gets a fresh
 * submission and stamp per form. The shipment form is bound to the chosen
 * warehouse.
 */
function writeView(
  session: WebSession,
  query: InventoryQuery,
  selection: InventorySelection | null,
  notice: InventoryWriteView['notice'],
): InventoryWriteView {
  const canOperate = mayOperateInventory(inventoryCallerOf(session));
  const chosen = selection?.warehouse.kind === 'OK' ? selection.warehouse.data.id : null;
  const hasStock = selection?.stock?.kind === 'OK' && selection.stock.data.items.length > 0;
  const offer = (
    command: OfferedInventoryCommand['command'],
    scope: InventoryScope,
  ): OfferedInventoryCommand => ({
    command,
    submission: mintInventorySubmission(session, { command, scope, expectedVersion: null }),
  });
  const warehouseForms: OfferedInventoryCommand[] = canOperate
    ? [offer('CREATE_WAREHOUSE', { kind: 'WAREHOUSES' })]
    : [];
  const selectionForms: OfferedInventoryCommand[] =
    canOperate && chosen
      ? [
          offer('RECEIVE_STOCK', { kind: 'WAREHOUSE', warehouseId: chosen }),
          ...(hasStock ? [offer('ADJUST_STOCK', { kind: 'WAREHOUSE', warehouseId: chosen })] : []),
          offer('CREATE_SHIPMENT', { kind: 'WAREHOUSE', warehouseId: chosen }),
        ]
      : [];
  return {
    canOperate,
    csrfToken: session.csrfToken,
    binding: submissionBinding(session),
    sessionMaxAgeSeconds: webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
    warehouseForms,
    selectionForms,
    notice,
    pageHref: contextHref(pageContext(session), '/inventory', {
      warehouse: query.warehouse,
      productId: query.productId,
    }),
  };
}
