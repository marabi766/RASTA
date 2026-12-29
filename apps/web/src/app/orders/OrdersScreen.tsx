import Link from 'next/link';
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
} from '@/ui';
import { IRR, formatJalaliDateLong, formatMoney, toPersianDigits } from '@/lib/format';
import {
  BRANCH_STATUSES,
  COMMAND_LABELS,
  ORDER_LIST_ROLES,
  ORDER_LIST_ROLE_LABELS,
  ORDER_SPINE,
  orderStatusLabel,
  type OrderCommand,
  type OrderListRole,
} from '@/lib/order-fields';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { MONEY_EFFECTS, mayOffer, type DemoMode } from '@/lib/demo-mode';
import {
  PICKING_GROUP_PATTERN,
  PRODUCT_ID_PATTERN,
  shipmentStatusLabel,
} from '@/lib/inventory-commands';
import { formatQuantity } from '@/lib/inventory-fields';
import { contextTagFor } from '@/server/context-tag';
import { currentSession } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import { readPickingStock, type OrderShipments } from '@/server/inventory';
import { inventoryReadAccess } from '@/server/inventory-access';
import type { Order, OrderListQuery, OrderPage, ReadResult } from '@/server/orders';
import { pageContext, type PageParams } from '@/server/page-context';
import { hasSellerRole } from '@/server/portal-nav';
import { provincePageEnabled } from '@/server/province';
import { open, seal, type WebSession } from '@/server/session';
import { sessionAuthority } from '@/server/session-organization';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { contextHref, type InContext } from '@/lib/page-context';
import { OrderLookup } from './OrderLookup';

/**
 * The order list (docs/16 § ۱۶٫۶, `/orders`).
 *
 * A pure function of what the server read, like `DriversScreen`: every state
 * is renderable in a test. Side, status and paging live in the URL, so no
 * JavaScript is involved and a filtered list is a link somebody can send.
 *
 * ## Two lists, not one
 *
 * An organization is a buyer in one order and a seller in the next, and
 * marketplace-service asks which side you mean rather than guessing from the
 * role (`listOrdersQuerySchema.role`). So the screen asks too: a tab per side.
 * Merging them into one list would put "orders we must pay for" beside "orders
 * we must deliver" with nothing but a column to tell them apart.
 */

export interface OrdersScreenProps {
  readonly result: ReadResult<OrderPage>;
  readonly query: InContext<OrderListQuery>;
  /** What the provider says (`fetchDemoMode`, Q-14): «حالت نمایشی», nothing, or that it is unknown. */
  readonly demoMode: DemoMode;
  readonly shipments?: ReadonlyMap<string, OrderShipments> | null;
}

function hrefWith(query: InContext<OrderListQuery>, changes: Partial<OrderListQuery>): string {
  const { role, status, cursor } = { ...query, ...changes };
  return contextHref(query.context, '/orders', { role, status, cursor });
}

/**
 * An amount, formatted from the string it arrived as.
 *
 * Only IRR has a known format today. Any other currency is shown as its
 * digits and its code rather than labelled as rials — a wrong unit on an
 * amount is worse than an unformatted one.
 */
export function formatOrderAmount(minorUnits: string, currency: string): string {
  if (currency === IRR.code) return formatMoney(minorUnits, IRR);
  return `${toPersianDigits(minorUnits)} ${currency}`;
}

export function OrderAmountNotice({ mode }: { readonly mode: DemoMode }): React.JSX.Element | null {
  if (mode !== 'UNKNOWN') return null;
  return (
    <Alert tone="warning" title="وضعیت درگاه پرداخت معلوم نیست" className="mb-3">
      مشخص نیست پرداخت‌ها واقعی‌اند یا شبیه‌سازی‌شده. نمایش مبلغ به معنی تأیید پرداخت نیست.
    </Alert>
  );
}

function SideTabs({ query }: { query: InContext<OrderListQuery> }) {
  return (
    <nav aria-label="سمت سفارش" className="flex flex-wrap gap-2">
      {ORDER_LIST_ROLES.map((role: OrderListRole) => (
        <Link
          key={role}
          href={hrefWith(query, { role, cursor: undefined, status: undefined })}
          aria-current={role === query.role ? 'page' : undefined}
          className={
            role === query.role
              ? 'rounded-md border border-border-strong bg-surface-raised px-3 py-2 text-sm font-medium'
              : 'rounded-md border border-border px-3 py-2 text-sm text-content-muted'
          }
        >
          {ORDER_LIST_ROLE_LABELS[role]}
        </Link>
      ))}
    </nav>
  );
}

const ORDER_STAGES = [...ORDER_SPINE, ...BRANCH_STATUSES] as const;
const STATUS_FILTERS = [undefined, ...ORDER_STAGES] as const;

function statusFilterHref(
  query: OrdersScreenProps['query'],
  status: (typeof STATUS_FILTERS)[number],
): string {
  return hrefWith(query, { status, cursor: undefined });
}

// Marketplace pages by the preceding order ID. A single ID keeps its old URL.
// Longer positions carry only bounded, distinct IDs, oldest first, in this queue.
const MAX_CURSOR_LENGTH = 64;
const MAX_QUEUE_CURSORS = 16;
const TRUNCATED_HISTORY = '~';
const orderCursor = z
  .string()
  .max(MAX_CURSOR_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/);
const cursorHistory = z
  .array(orderCursor)
  .min(1)
  .max(MAX_QUEUE_CURSORS)
  .refine((ids) => new Set(ids).size === ids.length);

interface OrderQueuePosition {
  readonly query: OrderListQuery;
  readonly cursors: readonly string[];
  readonly truncated: boolean;
}

function queuePrefix({ role, status }: OrderListQuery): string {
  return `${role}.${status ?? 'all'}.`;
}

export function orderQueuePosition(
  { role, status, cursor }: PageParams | OrderListQuery,
  side: OrderListRole,
): OrderQueuePosition | null {
  if (role !== side) return null;
  const filter = STATUS_FILTERS.find((known) => known === status);
  if (filter !== status) return null;
  if (cursor !== undefined && typeof cursor !== 'string') return null;
  const query = { role, status: filter, cursor };
  if (cursor === undefined) return { query, cursors: [], truncated: false };
  const prefix = queuePrefix(query);
  if (cursor.length > prefix.length + MAX_QUEUE_CURSORS * (MAX_CURSOR_LENGTH + 1)) return null;
  if (orderCursor.safeParse(cursor).success) return { query, cursors: [cursor], truncated: false };
  if (!cursor.startsWith(prefix)) return null;
  const truncated = cursor.startsWith(TRUNCATED_HISTORY, prefix.length);
  const ids = cursor.slice(prefix.length + (truncated ? TRUNCATED_HISTORY.length : 0));
  const history = cursorHistory.safeParse(ids.split('.', MAX_QUEUE_CURSORS + 1));
  if (!history.success || (!truncated && history.data.length === 1)) return null;
  return { query, cursors: history.data, truncated };
}

export function orderQueueParams(
  params: PageParams | OrderListQuery,
  side: OrderListRole,
): OrderListQuery | null {
  return orderQueuePosition(params, side)?.query ?? null;
}

function OrderPagination({
  query,
  position: { cursors, truncated },
  page: { items, nextCursor },
}: {
  query: OrdersScreenProps['query'];
  position: OrderQueuePosition;
  page: OrderPage;
}): React.JSX.Element | null {
  function pageHref(ids: readonly string[]): string {
    if (!ids.length || (ids.length === 1 && !truncated)) return hrefWith(query, { cursor: ids[0] });
    const marker = truncated || ids.length > MAX_QUEUE_CURSORS ? TRUNCATED_HISTORY : '';
    const cursor = queuePrefix(query) + marker + ids.slice(-MAX_QUEUE_CURSORS).join('.');
    return hrefWith(query, { cursor });
  }

  // At the oldest retained page only the first page is known. EmptyOrders already links there.
  const firstOnly = truncated && cursors.length === 1;
  const previous =
    cursors.length && (!firstOnly || items.length) ? pageHref(cursors.slice(0, -1)) : undefined;
  const next =
    nextCursor && orderCursor.safeParse(nextCursor).success && !cursors.includes(nextCursor)
      ? pageHref([...cursors, nextCursor])
      : undefined;
  if (!previous && !next) return null;
  return (
    <nav aria-label="صفحه‌بندی سفارش‌ها" dir="rtl" className="mt-4 flex flex-wrap gap-2">
      {previous ? (
        <ButtonLink href={previous} tone="secondary">
          {firstOnly ? 'بازگشت به صفحهٔ اول' : 'صفحهٔ قبل'}
        </ButtonLink>
      ) : null}
      {next ? (
        <ButtonLink href={next} tone="secondary">
          صفحهٔ بعد
        </ButtonLink>
      ) : null}
    </nav>
  );
}

function filterLabel(status: (typeof STATUS_FILTERS)[number]): string {
  switch (status) {
    case undefined:
      return 'همهٔ وضعیت‌ها';
    case 'FUNDS_HELD':
      return 'در انتظار تأیید فروشنده';
    case 'AWAITING_RECEIPT_CONFIRMATION':
      return 'در انتظار تأیید دریافت از سوی خریدار';
    default:
      return orderStatusLabel(status);
  }
}

function StatusFilters({ query }: Pick<OrdersScreenProps, 'query'>): React.JSX.Element {
  return (
    <nav aria-label="فیلتر وضعیت سفارش" className="flex flex-wrap gap-2">
      {STATUS_FILTERS.map((status) => {
        const selected = query.status === status;
        return (
          <ButtonLink
            key={status ?? 'all'}
            href={statusFilterHref(query, status)}
            aria-current={selected ? true : undefined}
            tone={selected ? 'primary' : 'secondary'}
            className="px-3"
          >
            {filterLabel(status)}
          </ButtonLink>
        );
      })}
    </nav>
  );
}

const SHORTCUT_SIDE: Partial<Record<OrderCommand, OrderListRole>> = {
  CONFIRM: 'SUPPLIER',
  FULFILL: 'SUPPLIER',
  CONFIRM_RECEIPT: 'BUYER',
};

const ITEM_REVIEWS = [
  { command: 'CONFIRM', title: 'بررسی اقلام پیش از پذیرش سفارش' },
  { command: 'FULFILL', title: 'فهرست اقلام برای ارسال' },
  { command: 'CONFIRM_RECEIPT', title: 'مقایسهٔ اقلام دریافتی با سفارش' },
] as const;

type ItemIdentity = Pick<Order['lines'][number], 'productId' | 'offerId' | 'productName'>;

function ItemIds({ item }: { item: ItemIdentity }): React.JSX.Element {
  return (
    <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-content-muted">
      <span>
        شناسهٔ محصول <Identifier>{item.productId}</Identifier>
      </span>
      <span>
        شناسهٔ پیشنهاد <Identifier>{item.offerId}</Identifier>
      </span>
    </div>
  );
}

interface PickingGroup extends ItemIdentity {
  total: number;
  orders: Map<string, number>;
}

interface PickingStock {
  readonly available: ReadonlyMap<string, number>;
  readonly inventoryLink: (group: PickingGroup) => { href: string; id?: string } | null;
}

const PICKING_PURPOSE = 'seller-picking-stock';
const PICKING_SECONDS = 55 * 60;
const pickingFocus = z.strictObject({
  productId: z.string().regex(PRODUCT_ID_PATTERN),
  group: z.string().regex(PICKING_GROUP_PATTERN),
  status: z.string().optional(),
  cursor: z.string().optional(),
});

function pickingSeller(session: WebSession, context: string): string | null {
  const authority = sessionAuthority(session);
  return authority?.organizationId &&
    pageContext(session) === context &&
    hasSellerRole(authority.roles) &&
    provincePageEnabled('/orders') &&
    provincePageEnabled('/inventory') &&
    inventoryReadAccess(authority.roles, webServerEnv()).origin
    ? authority.organizationId
    : null;
}

function pickingLinks(
  session: WebSession,
  query: InContext<OrderListQuery>,
): PickingStock['inventoryLink'] {
  const queue = orderQueueParams(query, 'SUPPLIER');
  const secret = webServerEnv().WEB_SESSION_SECRET;
  return ({ productId, offerId }) => {
    if (!PRODUCT_ID_PATTERN.test(productId)) return null;
    if (!queue) return { href: contextHref(query.context, '/inventory', { productId }) };

    // Offers share a balance. Target the original row even if the groups reorder.
    // Keep offer IDs and the order history out of inventory URLs and DOM IDs.
    const { status, cursor } = queue;
    const key = JSON.stringify([
      PICKING_PURPOSE,
      query.context,
      status,
      cursor,
      productId,
      offerId,
    ]);
    const id = `pick-${contextTagFor(secret, key)}`;
    const sealed = seal({ productId, group: id, status, cursor }, secret);
    const token = signPayload(session, PICKING_PURPOSE, { sealed }, PICKING_SECONDS);
    return {
      id,
      href: contextHref(query.context, '/inventory', { productId, pickingFocus: token }),
    };
  };
}

/** Rebuild a local seller queue only. The order page reads permissions and picks afresh. */
export function pickingReturnHref(
  session: WebSession,
  {
    context,
    productId,
    pickingFocus: token,
  }: InContext<{ productId?: string; pickingFocus?: string }>,
): string | null {
  if (!token || !productId || !pickingSeller(session, context)) return null;
  const payload = verifyPayload(session, PICKING_PURPOSE, token, z.object({ sealed: z.string() }));
  if (!payload) return null;
  const focus = open(payload.sealed, webServerEnv().WEB_SESSION_SECRET, pickingFocus);
  if (!focus || focus.productId !== productId) return null;
  const queue = orderQueueParams(
    { role: 'SUPPLIER', status: focus.status, cursor: focus.cursor },
    'SUPPLIER',
  );
  return queue ? `${hrefWith({ ...queue, context }, {})}#${focus.group}` : null;
}

function pickingOrders({ result, query, demoMode }: OrdersScreenProps): Order[] {
  if (result.kind !== 'OK' || query.role !== 'SUPPLIER') return [];
  return result.data.items.filter((order) =>
    queueActions(order, query.role, demoMode).shortcuts.includes('FULFILL'),
  );
}

function orderTitleId(id: string): string {
  return `order-${encodeURIComponent(id)}`;
}

function PickingSummary({
  orders,
  stock,
}: {
  orders: Order[];
  stock?: PickingStock;
}): React.JSX.Element | null {
  const groups = new Map<string, PickingGroup>();
  // Offers have separate picking rows but draw on the same product balance.
  const demand = new Map<string, { firstKey: string; required: number }>();
  for (const order of orders) {
    for (const { productId, offerId, productName, quantity } of order.lines) {
      const key = JSON.stringify([productId, offerId]);
      const product = demand.get(productId);
      if (product) product.required += quantity;
      else demand.set(productId, { firstKey: key, required: quantity });
      let group = groups.get(key);
      if (!group) {
        group = { productId, offerId, productName, total: 0, orders: new Map() };
        groups.set(key, group);
      }
      group.total += quantity;
      group.orders.set(order.id, (group.orders.get(order.id) ?? 0) + quantity);
    }
  }
  if (!groups.size) return null;

  function preview(key: string, productId: string): React.JSX.Element | null {
    const product = demand.get(productId);
    if (product?.firstKey !== key) return null;
    const available = stock?.available.get(productId);
    return (
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        <span>نیاز کل محصول: {formatQuantity(product.required)}</span>
        {available === undefined ? (
          <span>موجودی و کسری نامشخص است</span>
        ) : (
          <>
            <span>موجودی قابل استفاده: {formatQuantity(available)}</span>
            <strong>کسری: {formatQuantity(Math.max(0, product.required - available))}</strong>
          </>
        )}
      </div>
    );
  }

  return (
    <details className="mb-3 rounded-lg border border-border bg-surface-raised px-4">
      <summary className="cursor-pointer py-3 font-medium text-accent-on-surface">
        جمع اقلام برای ارسال در این صفحه
      </summary>
      <p className="pb-2 text-sm text-content-muted">
        موجودی قابل استفاده در همهٔ انبارهای سازمان با نیاز کل هر محصول در این صفحه مقایسه می‌شود.
        این پیش‌نمایش موجودی را رزرو نمی‌کند.
      </p>
      <ul className="text-sm">
        {Array.from(groups, ([key, group]) => {
          const inventory = stock?.inventoryLink(group);
          return (
            <li
              key={key}
              id={inventory?.id}
              tabIndex={inventory?.id ? -1 : undefined}
              className="scroll-mt-4 border-t border-border py-3 wrap-anywhere target:bg-surface target:outline-2 target:outline-accent-on-surface"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2 font-medium">
                <IsolatedText>{group.productName}</IsolatedText>
                <span>تعداد کل: {toPersianDigits(String(group.total))}</span>
              </div>
              <ItemIds item={group} />
              {preview(key, group.productId)}
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-2">
                {inventory ? (
                  <Link
                    className="font-medium text-accent-on-surface underline"
                    href={inventory.href}
                    prefetch={false}
                    referrerPolicy="no-referrer"
                  >
                    بررسی موجودی محصول در انبار
                  </Link>
                ) : null}
                {Array.from(group.orders, ([id, quantity]) => (
                  <a key={id} href={`#${orderTitleId(id)}`} className="underline">
                    سفارش <Identifier>{id}</Identifier>، تعداد: {toPersianDigits(String(quantity))}
                  </a>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

function OrderItems({
  lines,
  titleId,
  review,
}: {
  lines: Order['lines'];
  titleId: string;
  review: (typeof ITEM_REVIEWS)[number];
}): React.JSX.Element {
  return (
    <details
      open={review.command !== 'FULFILL'}
      className="mt-3 rounded-md border border-border px-3 text-sm"
    >
      <summary
        className="cursor-pointer py-3 font-medium text-accent-on-surface"
        aria-describedby={titleId}
      >
        {review.title}
      </summary>
      <ul>
        {lines.map((line) => (
          <li key={line.offerId} className="border-t border-border py-3 wrap-anywhere">
            <div className="flex flex-wrap items-baseline justify-between gap-2 font-medium">
              <IsolatedText>{line.productName}</IsolatedText>
              <span className="whitespace-nowrap">
                تعداد: {toPersianDigits(String(line.quantity))}
              </span>
              {review.command === 'CONFIRM' ? (
                <span>
                  مبلغ ردیف:{' '}
                  <IsolatedText>
                    {formatOrderAmount(line.lineTotalMinor, line.currency)}
                  </IsolatedText>
                </span>
              ) : null}
            </div>
            <ItemIds item={line} />
          </li>
        ))}
      </ul>
    </details>
  );
}

function queueActions(
  order: Order,
  role: OrderListRole,
  demoMode: DemoMode,
): { offered: OrderCommand[]; shortcuts: OrderCommand[] } {
  const offered = order.availableActions.filter((command) =>
    mayOffer(demoMode, MONEY_EFFECTS.order[command]),
  );
  const shortcuts = offered.filter(
    (command) =>
      SHORTCUT_SIDE[command] === role &&
      (command !== 'CONFIRM' || order.status === 'FUNDS_HELD') &&
      (command !== 'FULFILL' || order.status === 'CONFIRMED') &&
      (command !== 'CONFIRM_RECEIPT' ||
        (order.status === 'AWAITING_RECEIPT_CONFIRMATION' &&
          order.openDisputeId === null &&
          order.receiptConfirmedAt === null)),
  );
  return { offered, shortcuts };
}

export function receiptQueueOrders(page: OrderPage, mode: DemoMode): Order[] {
  return page.items.filter((order) =>
    queueActions(order, 'BUYER', mode).shortcuts.includes('CONFIRM_RECEIPT'),
  );
}

function ReceiptShipments({ complete, items }: OrderShipments): React.JSX.Element {
  return (
    <div className="mt-2 text-sm">
      {!complete ? (
        <Alert tone="warning">فهرست محموله‌ها کامل نیست.</Alert>
      ) : items.length === 0 ? (
        <p>در فهرست قابل مشاهده، محموله‌ای با این شمارهٔ سفارش پیدا نشد.</p>
      ) : null}
      {items.length > 0 && (
        <>
          <ul className="divide-y divide-border">
            {items.map(({ id, status, href }) => (
              <li key={id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <ButtonLink href={href} tone="quiet" referrerPolicy="no-referrer">
                  رهگیری محموله <Identifier>{id}</Identifier>
                </ButtonLink>
                <StatusBadge status={status} label={shipmentStatusLabel(status)} />
              </li>
            ))}
          </ul>
          <p className="text-content-muted">
            وضعیت محموله در انبار ثبت شده و به معنی تأیید دریافت کل سفارش نیست.
          </p>
        </>
      )}
    </div>
  );
}

const BUYER_PERFORMANCE_SECTION = {
  id: 'order-supplier-performance',
  label: 'عملکرد تأمین‌کننده',
} as const;

// Only the detail route resolves supplier access and evidence for the selected order.
export function buyerPerformanceSection(order: Order): typeof BUYER_PERFORMANCE_SECTION | null {
  return order.buyerOrganizationId !== order.supplierOrganizationId &&
    provincePageEnabled('/suppliers')
    ? BUYER_PERFORMANCE_SECTION
    : null;
}

function OrderRow({
  order,
  query,
  actions,
  shipments,
}: {
  order: Order;
  query: InContext<OrderListQuery>;
  actions: ReturnType<typeof queueActions>;
  shipments: OrderShipments | undefined;
}): React.JSX.Element {
  const { context, ...queue } = query;
  const { role } = queue;
  const detailHref = contextHref(context, `/orders/${encodeURIComponent(order.id)}`, queue);
  const titleId = orderTitleId(order.id);
  const performance = role === 'BUYER' ? buyerPerformanceSection(order) : null;
  const { offered, shortcuts } = actions;
  const review = ITEM_REVIEWS.find(({ command }) => shortcuts.includes(command));
  const forReceipt = review?.command === 'CONFIRM_RECEIPT';
  const canDispute = forReceipt && offered.includes('RAISE_DISPUTE');
  const links: OrderCommand[] = canDispute ? [...shortcuts, 'RAISE_DISPUTE'] : shortcuts;
  const others = offered.filter((command) =>
    command === 'RAISE_DISPUTE'
      ? role === 'BUYER' && !canDispute
      : SHORTCUT_SIDE[command] === undefined,
  );

  return (
    <li className="rounded-lg border border-border bg-surface-raised p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Link
          id={titleId}
          href={detailHref}
          prefetch={performance ? false : undefined}
          className="font-medium underline"
        >
          سفارش <Identifier>{order.id}</Identifier>
        </Link>
        <StatusBadge status={order.status} label={orderStatusLabel(order.status)} />
      </div>
      <p className="mt-2 text-sm">
        مبلغ کل:{' '}
        <span className="font-medium">
          {formatOrderAmount(order.totalAmountMinor, order.currency)}
        </span>
      </p>
      <p className="mt-1 text-sm text-content-muted">
        {toPersianDigits(String(order.lines.length))} قلم · ثبت در{' '}
        {formatJalaliDateLong(order.createdAt)}
      </p>
      {review ? <OrderItems lines={order.lines} titleId={titleId} review={review} /> : null}
      {forReceipt && shipments ? <ReceiptShipments {...shipments} /> : null}
      {forReceipt ? (
        <p className="mt-2 text-sm text-content-muted">
          پیش از تأیید دریافت، کالاها و تعداد آن‌ها را با سفارش مقایسه کنید.
          {canDispute ? ' اگر سفارش نرسیده یا مغایرتی دارد، اختلاف ثبت کنید.' : null}
        </p>
      ) : null}
      {links.length > 0 || performance ? (
        // Full navigation lets the detail route recheck actions and disclosure before rendering a form.
        <div className="mt-3 flex flex-wrap gap-2">
          {links.map((command) => (
            <ButtonLink
              key={command}
              tone="secondary"
              href={`${detailHref}#command-${command}`}
              aria-describedby={titleId}
            >
              {COMMAND_LABELS[command]}
            </ButtonLink>
          ))}
          {performance && (
            <ButtonLink
              tone="quiet"
              href={`${detailHref}#${performance.id}`}
              aria-describedby={titleId}
              referrerPolicy="no-referrer"
            >
              {performance.label}
            </ButtonLink>
          )}
        </div>
      ) : null}
      {others.length > 0 ? (
        <p className="mt-2 text-sm">
          در جزئیات سفارش: {others.map((command) => COMMAND_LABELS[command]).join('، ')}
        </p>
      ) : null}
    </li>
  );
}

export function OrdersScreen(
  props: OrdersScreenProps,
): React.JSX.Element | Promise<React.JSX.Element> {
  if (
    typeof window === 'undefined' &&
    props.query.role === 'SUPPLIER' &&
    props.result.kind === 'OK' &&
    props.result.data.items.length > 0
  ) {
    return currentSession().then((session) => ordersView(props, session));
  }
  return renderOrders(props, pickingOrders(props));
}

export async function ordersView(
  props: OrdersScreenProps,
  session: WebSession | null,
): Promise<React.JSX.Element> {
  // Fulfilment and consignee shipment access grant no warehouse read permission.
  const { query } = props;
  const orders = pickingOrders(props);
  if (!session || !orders.length) return renderOrders(props, orders);
  const seller = pickingSeller(session, query.context);
  const canCheckStock =
    seller &&
    orders.every(
      (order) => order.supplierOrganizationId === seller && order.buyerOrganizationId !== seller,
    );
  if (!canCheckStock) return renderOrders(props, orders);
  const available = await readPickingStock(
    session,
    orders.flatMap((order) => order.lines.map((line) => line.productId)),
  );
  return renderOrders(props, orders, { available, inventoryLink: pickingLinks(session, query) });
}

function renderOrders(
  { result, query, demoMode, shipments }: OrdersScreenProps,
  picks: Order[],
  stock?: PickingStock,
): React.JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <DemoModeNotice mode={demoMode} />
      <SideTabs query={query} />
      <OrdersBody
        result={result}
        query={query}
        demoMode={demoMode}
        shipments={shipments}
        picks={picks}
        stock={stock}
      />
    </div>
  );
}

function EmptyOrders({ query }: Pick<OrdersScreenProps, 'query'>): React.JSX.Element {
  if (query.cursor) {
    return (
      <EmptyState
        title="در این صفحه سفارشی نیست"
        action={
          <ButtonLink href={hrefWith(query, { cursor: undefined })} tone="secondary">
            بازگشت به صفحهٔ اول
          </ButtonLink>
        }
      />
    );
  }

  if (query.status) {
    return (
      <EmptyState
        title="سفارشی با این وضعیت پیدا نشد"
        action={
          <ButtonLink href={hrefWith(query, { status: undefined })} tone="secondary">
            حذف فیلتر وضعیت
          </ButtonLink>
        }
      />
    );
  }

  return (
    <EmptyState
      title="سفارشی نیست"
      description={
        query.role === 'SUPPLIER'
          ? 'هنوز سفارشی به این سازمان داده نشده است.'
          : 'این سازمان هنوز سفارشی ثبت نکرده است.'
      }
    />
  );
}

function OrderStageSummary({
  orders,
  query,
}: {
  orders: readonly Order[];
  query: OrdersScreenProps['query'];
}): React.JSX.Element {
  const statuses = [...ORDER_STAGES, undefined] as const;
  const counts = new Map<string | undefined, number>();
  for (const order of orders) {
    const status = statuses.find((known) => known === order.status);
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }

  return (
    <section aria-labelledby="order-stage-summary" dir="rtl">
      <h3 id="order-stage-summary" className="text-sm font-medium">
        تعداد سفارش‌ها در این صفحه به تفکیک وضعیت
      </h3>
      <dl className="mt-2 flex flex-wrap gap-2 text-sm">
        {statuses.map((status) => {
          const count = counts.get(status);
          if (!count) return null;
          const label = status ? orderStatusLabel(status) : 'وضعیت ناشناخته';
          const total = `${toPersianDigits(String(count))} سفارش`;

          return (
            <div
              key={status ?? 'unknown'}
              className="flex flex-wrap gap-x-2 rounded-lg border border-border px-3 py-1"
            >
              <dt>{label}</dt>
              <dd className="font-medium">
                {status === undefined ? (
                  total
                ) : (
                  <Link
                    href={statusFilterHref(query, status)}
                    aria-label={`${total} در این صفحه، نمایش سفارش‌های با وضعیت «${label}»`}
                    className="underline"
                  >
                    {total}
                  </Link>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}

const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_SERVER_ERROR_MAX = 599;

function OrdersBody({
  result,
  query,
  demoMode,
  shipments,
  picks,
  stock,
}: OrdersScreenProps & { picks: Order[]; stock?: PickingStock }): React.JSX.Element {
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="فهرست سفارش‌های این سازمان در اختیار شما نیست." />;
  }

  if (result.kind === 'NOT_FOUND') {
    return <EmptyState title="سفارشی یافت نشد" description="این نشست سازمان فعالی ندارد." />;
  }

  const position = orderQueuePosition(query, query.role);
  const detailQuery = {
    ...(position?.query ?? { role: query.role }),
    context: query.context,
  };
  const lookup = <OrderLookup key={query.context} query={detailQuery} />;

  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    const error = (
      <ErrorState
        description="فهرست سفارش‌ها خوانده نشد. کمی بعد دوباره تلاش کنید."
        correlationId={result.correlationId}
      />
    );
    // UNAVAILABLE includes 401, and MALFORMED can signal a tenant mismatch.
    if (
      result.kind === 'UNAVAILABLE' &&
      result.status >= HTTP_SERVER_ERROR_MIN &&
      result.status <= HTTP_SERVER_ERROR_MAX
    ) {
      return (
        <Section headingId="orders" title={ORDER_LIST_ROLE_LABELS[query.role]}>
          {error}
          {lookup}
        </Section>
      );
    }
    return error;
  }

  const page = result.data;
  const rows = page.items.map((order) => ({
    order,
    actions: queueActions(order, query.role, demoMode),
  }));
  return (
    <Section headingId="orders" title={ORDER_LIST_ROLE_LABELS[query.role]}>
      <StatusFilters query={query} />
      {lookup}
      {page.items.length > 0 ? <OrderAmountNotice mode={demoMode} /> : null}
      <PickingSummary orders={picks} stock={stock} />
      {rows.length > 0 ? <OrderStageSummary orders={page.items} query={query} /> : null}
      {page.items.length === 0 ? (
        <EmptyOrders query={query} />
      ) : (
        <ul className="flex flex-col gap-3">
          {rows.map(({ order, actions }) => (
            <OrderRow
              key={order.id}
              order={order}
              query={detailQuery}
              actions={actions}
              shipments={shipments?.get(order.id)}
            />
          ))}
        </ul>
      )}

      {position ? <OrderPagination query={query} position={position} page={page} /> : null}
    </Section>
  );
}
