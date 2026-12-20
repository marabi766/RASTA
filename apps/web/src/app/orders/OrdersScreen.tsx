import Link from 'next/link';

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
import type { Order, OrderListQuery, OrderPage, ReadResult } from '@/server/orders';
import type { PageParams } from '@/server/page-context';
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

const STATUS_FILTERS = [undefined, ...ORDER_SPINE, ...BRANCH_STATUSES] as const;

// Marketplace pages by the preceding order ID. Never carry a URL, a second
// query, or a cursor detached from the side and filter that produced it.
const ORDER_CURSOR = /^[A-Za-z0-9_-]{1,64}$/;

export function orderQueueParams(
  { role, status, cursor }: PageParams | OrderListQuery,
  side: OrderListRole,
): OrderListQuery | null {
  if (role !== side) return null;
  const filter = STATUS_FILTERS.find((known) => known === status);
  if (filter !== status) return null;
  if (cursor !== undefined && (typeof cursor !== 'string' || !ORDER_CURSOR.test(cursor))) {
    return null;
  }
  return { role, status: filter, cursor };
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
            href={hrefWith(query, { status, cursor: undefined })}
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
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-content-muted">
              <span>
                شناسهٔ محصول <Identifier>{line.productId}</Identifier>
              </span>
              <span>
                شناسهٔ پیشنهاد <Identifier>{line.offerId}</Identifier>
              </span>
            </div>
          </li>
        ))}
      </ul>
    </details>
  );
}

function OrderRow({
  order,
  query,
  demoMode,
}: {
  order: Order;
  query: InContext<OrderListQuery>;
  demoMode: DemoMode;
}): React.JSX.Element {
  const encodedId = encodeURIComponent(order.id);
  const { context, ...queue } = query;
  const { role } = queue;
  const detailHref = contextHref(context, `/orders/${encodedId}`, queue);
  const titleId = `order-${encodedId}`;
  const offered = order.availableActions.filter((command) =>
    mayOffer(demoMode, MONEY_EFFECTS.order[command]),
  );
  const shortcuts = offered.filter(
    (command) =>
      SHORTCUT_SIDE[command] === role &&
      (command !== 'CONFIRM' || order.status === 'FUNDS_HELD') &&
      (command !== 'CONFIRM_RECEIPT' ||
        (order.status === 'AWAITING_RECEIPT_CONFIRMATION' &&
          order.openDisputeId === null &&
          order.receiptConfirmedAt === null)),
  );
  const review = ITEM_REVIEWS.find(({ command }) => shortcuts.includes(command));
  const forReceipt = review?.command === 'CONFIRM_RECEIPT';
  const canDispute = forReceipt && offered.includes('RAISE_DISPUTE');
  if (canDispute) shortcuts.push('RAISE_DISPUTE');
  const others = offered.filter((command) =>
    command === 'RAISE_DISPUTE'
      ? role === 'BUYER' && !canDispute
      : SHORTCUT_SIDE[command] === undefined,
  );

  return (
    <li className="rounded-lg border border-border bg-surface-raised p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Link id={titleId} href={detailHref} className="font-medium underline">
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
      {forReceipt ? (
        <p className="mt-2 text-sm text-content-muted">
          پیش از تأیید دریافت، کالاها و تعداد آن‌ها را با سفارش مقایسه کنید.
          {canDispute ? ' اگر سفارش نرسیده یا مغایرتی دارد، اختلاف ثبت کنید.' : null}
        </p>
      ) : null}
      {shortcuts.length > 0 ? (
        // Full navigation lets the detail route recheck actions and disclosure before rendering a form.
        <div className="mt-3 flex flex-wrap gap-2">
          {shortcuts.map((command) => (
            <ButtonLink
              key={command}
              tone="secondary"
              href={`${detailHref}#command-${command}`}
              aria-describedby={titleId}
            >
              {COMMAND_LABELS[command]}
            </ButtonLink>
          ))}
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

export function OrdersScreen({ result, query, demoMode }: OrdersScreenProps): React.JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <DemoModeNotice mode={demoMode} />
      <SideTabs query={query} />
      <OrdersBody result={result} query={query} demoMode={demoMode} />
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

function OrdersBody({ result, query, demoMode }: OrdersScreenProps): React.JSX.Element {
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="فهرست سفارش‌های این سازمان در اختیار شما نیست." />;
  }

  if (result.kind === 'NOT_FOUND') {
    return <EmptyState title="سفارشی یافت نشد" description="این نشست سازمان فعالی ندارد." />;
  }

  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    return (
      <ErrorState
        description="فهرست سفارش‌ها خوانده نشد. کمی بعد دوباره تلاش کنید."
        correlationId={result.correlationId}
      />
    );
  }

  const page = result.data;
  const detailQuery = {
    ...(orderQueueParams(query, query.role) ?? { role: query.role }),
    context: query.context,
  };

  return (
    <Section headingId="orders" title={ORDER_LIST_ROLE_LABELS[query.role]}>
      <StatusFilters query={query} />
      <OrderLookup key={query.context} query={detailQuery} />
      {page.items.length > 0 ? <OrderAmountNotice mode={demoMode} /> : null}
      {page.items.length === 0 ? (
        <EmptyOrders query={query} />
      ) : (
        <ul className="flex flex-col gap-3">
          {page.items.map((order) => (
            <OrderRow key={order.id} order={order} query={detailQuery} demoMode={demoMode} />
          ))}
        </ul>
      )}

      {page.nextCursor ? (
        <div className="mt-4">
          <ButtonLink href={hrefWith(query, { cursor: page.nextCursor })} tone="secondary">
            صفحهٔ بعد
          </ButtonLink>
        </div>
      ) : null}
    </Section>
  );
}
