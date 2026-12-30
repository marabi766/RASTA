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
import {
  formatGregorianUtc,
  formatJalaliDateLong,
  formatJalaliDateTime,
  formatMoney,
  IRR,
  toPersianDigits,
} from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import { contextTagFor } from '@/server/context-tag';
import { webServerEnv } from '@/server/env';
import { utcInstant } from '@/server/instant';
import { CONSIGNEE_PATTERN, shipmentStatusLabel } from '@/lib/inventory-commands';
import type { OrderShipments } from '@/server/inventory';
import type { OrderFinance } from '@/server/order-finance';
import { RETURN_ORDER_ID_PATTERN, type OrderReturnRequests } from '@/server/returns';
import {
  BRANCH_EXPLANATIONS,
  COMMAND_LABELS,
  orderStatusLabel,
  stepperFor,
  type OrderCommand,
  type StepperOrder,
  type StepState,
} from '@/lib/order-fields';
import { DemoModeNotice, MoneyActionWithheld } from '@/app/DemoModeNotice';
import { MONEY_EFFECTS, mayOffer, type DemoMode } from '@/lib/demo-mode';
import { inventoryCallerOf, mayOperateInventory } from '@/server/inventory-commands';
import { moduleEnabled, provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import {
  fetchOrder,
  type Order,
  type OrderDetail,
  type OrderListQuery,
  type ReadResult,
} from '@/server/orders';

import { OrderAmountNotice, buyerPerformanceSection, formatOrderAmount } from '../OrdersScreen';
import { OrderCommandForm } from './OrderCommandForm';
import { OrderReference } from './OrderReference';
import { OrderReturns, type OrderReturnsProps } from './OrderReturns';
import { ownValue } from '@/lib/own-key';

export async function ReturnCreditCoverage({
  finance,
  requests,
  readHref,
}: {
  finance: Extract<OrderFinance, { kind: 'VERIFIED' }>;
  requests: OrderReturnRequests;
  readHref?: string;
}): Promise<React.JSX.Element | null> {
  const coverage = await finance.readCoverage(requests);
  if (coverage.kind === 'INCONSISTENT') {
    return (
      <Alert tone="warning" className="mt-2">
        <p dir="rtl">
          وضعیت تراکنش با مجموع اعتبارهای ثبت‌شدهٔ بازگشت کالا هم‌خوان نیست. جزئیات تراکنش و
          اعتبارهای بازگشت را بررسی کنید.
        </p>
      </Alert>
    );
  }
  if (coverage.kind === 'UNVERIFIED') {
    if (finance.status === 'SETTLED') return null;
    return (
      <div dir="rtl" className="mt-2 flex flex-col items-start gap-2">
        <p className="text-sm text-content-muted">
          اطلاعات کافی برای تطبیق وضعیت تراکنش با اعتبارهای بازگشت کالا در دسترس نیست.
        </p>
        {readHref && requests.complete && provincePageEnabled('/settlements') && (
          <ButtonLink href={readHref} tone="quiet" referrerPolicy="no-referrer">
            بررسی دوبارهٔ پوشش اعتبار بازگشت کالا
          </ButtonLink>
        )}
      </div>
    );
  }
  return (
    <div dir="rtl" className="mt-2 flex flex-col gap-3 text-sm">
      <p>
        {coverage.kind === 'FULL'
          ? 'اعتبارهای ثبت‌شدهٔ بازگشت کالا کل مبلغ اولیهٔ سفارش را پوشش می‌دهند.'
          : 'اعتبارهای ثبت‌شدهٔ بازگشت کالا بخشی از مبلغ اولیهٔ سفارش را پوشش می‌دهند.'}
      </p>
      <dl aria-label="پوشش مبلغ تراکنش با اعتبار بازگشت کالا" className="grid gap-3 sm:grid-cols-2">
        <div>
          <dt className="text-content-muted">مجموع اعتبار بازگشت ثبت‌شده در کیف پول خریدار</dt>
          <dd className="font-semibold">
            <bdi>{formatMoney(coverage.appliedMinor, IRR)}</bdi>
          </dd>
        </div>
        <div>
          <dt className="text-content-muted">
            مبلغ ناخالص سفارش خارج از پوشش اعتبارهای بازگشت کالا
          </dt>
          <dd className="font-semibold">
            <bdi>{formatMoney(coverage.grossOutsideReturnCreditsMinor, IRR)}</bdi>
          </dd>
        </div>
      </dl>
      <p className="text-content-muted">
        سایر اصلاحات تراکنش در این محاسبه لحاظ نشده‌اند. این مبلغ به معنی تعهد به بازپرداخت نیست.
        تسویه نمایشی است و هیچ انتقال بانکی واقعی انجام نشده است.
      </p>
    </div>
  );
}

/**
 * One order: where it is, what it contains, and what **this viewer** may do
 * next (docs/16 § ۱۶٫۶ «جزئیات سفارش + Stepper»).
 *
 * ## The stepper shows where the order is; the forms show what you may do
 *
 * They are two different questions and they come from two different places.
 * Where the order is comes from its status and timestamps (`stepperFor`). What
 * the viewer may do comes from `availableActions`, which marketplace-service
 * computed **for this caller** — so the same order, at the same moment, shows
 * its supplier "accept" and its buyer nothing but the wait. Nothing here maps
 * a status to a button; that mapping is the one a client gets wrong.
 *
 * The page mints submission ids bound to the signed-in session. Revisiting
 * the marketplace is only navigation and never needs a submission id.
 */

export interface OrderDetailScreenProps {
  readonly result: ReadResult<OrderDetail>;
  readonly retry?: {
    readonly id: string;
    readonly context: string;
    readonly queue: OrderListQuery | null;
  };
  /** The active organization is the buyer. Selects buyer information and links only. */
  readonly isBuyer?: boolean;
  /** Omitted unless this party can read the relevant supplier record. */
  readonly supplierPerformance?:
    | { readonly kind: 'MATCHED'; readonly name: string; readonly href: string }
    | { readonly kind: 'UNMATCHED' }
    | { readonly kind: 'UNAVAILABLE'; readonly retryHref?: string };
  readonly purchaseRewards?: {
    readonly lookup: React.JSX.Element;
    readonly historyHref: string;
  };
  readonly finance?: OrderFinance | null;
  readonly shipments?: OrderShipments | null;
  readonly canPrepareShipment?: boolean;
  readonly offerLinks?: ReadonlyMap<string, string>;
  readonly csrfToken: string;
  readonly queueToken?: string;
  /** One fresh id per form — `submission.ts`: one per form, never shared. */
  readonly mintSubmissionId: () => string;
  /** The command that just succeeded, from the redirect's query flag. */
  readonly done?: OrderCommand;
  /** The order was just placed from the offers page (its signed flash, `server/flash.ts`). */
  readonly placed?: boolean;
  /** What the provider says (`fetchDemoMode`, Q-14): «حالت نمایشی», nothing, or that it is unknown. */
  readonly demoMode: DemoMode;
  /** Its return requests and the request form (EXP-003); null for a viewer who is neither party. */
  readonly returns?: Omit<OrderReturnsProps, 'orderId' | 'csrfToken'> | null;
}

const STEP_CLASSES: Readonly<Record<StepState, string>> = {
  done: 'border-success text-content',
  current: 'border-focus font-medium text-content',
  upcoming: 'border-border text-content-muted',
  'not-reached': 'border-border text-content-muted line-through',
};

/** What a screen reader says for each step's state — the colour alone is not an answer. */
const STEP_STATE_LABELS: Readonly<Record<StepState, string>> = {
  done: 'انجام‌شده',
  current: 'مرحلهٔ کنونی',
  upcoming: 'پیش رو',
  'not-reached': 'به آن نرسید',
};

// Off the normal path the stepper treats every non-null timestamp as evidence.
// Use the same validated instants for those steps and the buyer's time labels.
function recordedTime(value: string | null): string | null {
  return utcInstant.safeParse(value).data ?? null;
}

function OrderTimes({ order }: { order: StepperOrder }) {
  const times = [
    ['ثبت ارسال یا تحویل توسط فروشنده', order.fulfilledAt],
    ['تأیید دریافت توسط خریدار', order.receiptConfirmedAt],
    ['تکمیل سفارش', order.completedAt],
  ] as const;

  return (
    <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-3">
      {times.map(([label, instant]) => (
        <div key={label}>
          <dt className="text-content-muted">{label}</dt>
          <dd className="mt-1">
            {instant ? (
              <time dir="ltr" dateTime={instant} title={formatGregorianUtc(instant)}>
                {formatJalaliDateTime(instant)}
              </time>
            ) : (
              'نامشخص'
            )}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function Stepper({ order }: { order: StepperOrder }) {
  const steps = stepperFor(order);
  return (
    <ol aria-label="مراحل سفارش" className="flex flex-wrap gap-2">
      {steps.map((step, index) => (
        <li
          key={step.status}
          aria-current={step.state === 'current' ? 'step' : undefined}
          className={`rounded-md border-2 px-3 py-2 text-sm ${STEP_CLASSES[step.state]}`}
        >
          <span aria-hidden="true">{toPersianDigits(String(index + 1))}. </span>
          {step.label}
          <span className="sr-only"> — {STEP_STATE_LABELS[step.state]}</span>
        </li>
      ))}
    </ol>
  );
}

// A historical line is readable even when its id cannot name a catalogue route.
const PRODUCT_SEGMENT = /^PRD[_-][A-Za-z0-9_-]{1,60}$/;

const LINE_LINK_CLASS =
  'mt-1 inline-block text-accent-on-surface underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus';

function Lines({
  order,
  comparisonContext,
  offerLinks,
}: {
  order: Order;
  comparisonContext: string | null;
  offerLinks?: ReadonlyMap<string, string>;
}) {
  return (
    <TableScroll label="اقلام سفارش">
      <table className="w-full text-sm [&_td]:whitespace-nowrap [&_td]:p-2 [&_th]:px-2">
        <caption className="sr-only">اقلام سفارش</caption>
        <thead>
          <tr className="text-content-muted">
            <th scope="col" className="py-2 text-start font-normal">
              کالا یا خدمت
            </th>
            <th scope="col" className="py-2 text-start font-normal">
              تعداد
            </th>
            <th scope="col" className="py-2 text-start font-normal">
              بهای واحد
            </th>
            <th scope="col" className="py-2 text-start font-normal">
              جمع
            </th>
          </tr>
        </thead>
        <tbody>
          {order.lines.map((line) => (
            <tr key={line.offerId} className="border-t border-border">
              <th scope="row" className="min-w-32 wrap-anywhere py-2 text-start font-normal">
                <IsolatedText>{line.productName}</IsolatedText>
                <span className="block text-xs text-content-muted">
                  شناسهٔ محصول <Identifier>{line.productId}</Identifier>
                </span>
                <span className="block text-xs text-content-muted">
                  شناسهٔ پیشنهاد <Identifier>{line.offerId}</Identifier>
                </span>
                {offerLinks?.has(line.offerId) ? (
                  <a
                    className={LINE_LINK_CLASS}
                    href={offerLinks.get(line.offerId)}
                    referrerPolicy="no-referrer"
                  >
                    جست‌وجو در پیشنهادهای من
                    <span className="sr-only">
                      {' '}
                      با شناسهٔ <Identifier>{line.offerId}</Identifier>
                    </span>
                  </a>
                ) : null}
                {comparisonContext && PRODUCT_SEGMENT.test(line.productId) ? (
                  <a
                    className={LINE_LINK_CLASS}
                    href={contextHref(
                      comparisonContext,
                      `/marketplace/${encodeURIComponent(line.productId)}`,
                      { sort: 'PRICE_ASC', quantity: String(line.quantity) },
                    )}
                    referrerPolicy="no-referrer"
                  >
                    مقایسهٔ پیشنهادهای فعلی
                    <span className="sr-only">
                      {' '}
                      برای <IsolatedText>{line.productName}</IsolatedText>{' '}
                      <Identifier>{line.productId}</Identifier>
                    </span>
                  </a>
                ) : null}
              </th>
              <td>{toPersianDigits(String(line.quantity))}</td>
              <td>
                <IsolatedText>{formatOrderAmount(line.unitPriceMinor, line.currency)}</IsolatedText>
              </td>
              <td>
                <IsolatedText>{formatOrderAmount(line.lineTotalMinor, line.currency)}</IsolatedText>
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t-2 border-border-strong font-medium">
            <th scope="row" colSpan={3} className="py-2 text-start">
              مبلغ کل
            </th>
            <td>
              <IsolatedText>
                {formatOrderAmount(order.totalAmountMinor, order.currency)}
              </IsolatedText>
            </td>
          </tr>
        </tfoot>
      </table>
    </TableScroll>
  );
}

function buyerGuidance(status: string, offered: readonly OrderCommand[]): string {
  switch (status) {
    case 'PENDING':
      return 'منتظر نتیجهٔ نگه‌داشت وجه در کیف پول سازمان بمانید. سفارش را دوباره ثبت نکنید.';
    case 'FUNDS_HELD':
      return 'منتظر پذیرش سفارش از سوی فروشنده بمانید.';
    case 'CONFIRMED':
      return 'فروشنده سفارش را پذیرفته است. منتظر ارسال کالا یا انجام خدمت و ثبت تحویل بمانید.';
    case 'AWAITING_RECEIPT_CONFIRMATION': {
      const receipt = offered.includes('CONFIRM_RECEIPT')
        ? 'فروشنده تحویل را ثبت کرده است. فقط پس از دریافت و بررسی اقلام، دریافت را تأیید کنید.'
        : 'فروشنده تحویل را ثبت کرده است. سفارش در انتظار تأیید دریافت از سوی خریدار است.';
      return offered.includes('RAISE_DISPUTE')
        ? `${receipt} اگر سفارش نرسیده یا مغایرتی دارد، می‌توانید اختلاف ثبت کنید.`
        : receipt;
    }
    case 'RECEIPT_CONFIRMED':
      return 'تأیید دریافت به‌معنای تسویه نیست. وضعیت تسویه را از همین صفحه پیگیری کنید.';
    case 'SETTLING':
      return 'تسویه در جریان است. منتظر نتیجهٔ آن بمانید.';
    case 'DISPUTED':
      return 'منتظر تصمیم اپراتور پلتفرم دربارهٔ اختلاف بمانید. وضعیت سفارش را از همین صفحه پیگیری کنید.';
    case 'CANCELLING':
      return 'لغو هنوز نهایی نشده است. وضعیت سفارش را دوباره بررسی کنید.';
    case 'CANCELLED':
      return 'سفارش لغو شده است و دیگر در انتظار تحویل نیست.';
    case 'FAILED':
      return 'سفارش ناموفق بود. دیگر لازم نیست منتظر تحویل بمانید.';
    case 'COMPLETED':
      return offered.includes('REVIEW')
        ? 'سفارش تکمیل شده است. می‌توانید دربارهٔ آن نظر بدهید.'
        : 'سفارش تکمیل شده است و پیگیری دیگری لازم نیست.';
    default:
      return 'راهنمای این مرحله در دسترس نیست.';
  }
}

function WhatNext({
  order,
  offered,
  isBuyer,
  csrfToken,
  queueToken,
  mintSubmissionId,
  demoMode,
}: {
  order: Order;
  offered: readonly OrderCommand[];
  isBuyer: boolean;
  csrfToken: string;
  queueToken?: string;
  mintSubmissionId: () => string;
  demoMode: DemoMode;
}) {
  if (!isBuyer && order.availableActions.length === 0) {
    // An empty action list can simply mean it is another party's turn.
    return <p className="text-sm text-content-muted">در این مرحله اقدامی از سوی شما لازم نیست.</p>;
  }

  return (
    <div className="flex flex-col gap-4">
      {isBuyer ? <p className="text-sm">{buyerGuidance(order.status, offered)}</p> : null}
      {isBuyer && offered.length > 0 ? (
        <nav aria-label="رفتن به فرم اقدام" className="flex flex-wrap gap-4 text-sm">
          {offered.map((command) => (
            <a key={command} href={`#command-${command}`} className="underline">
              {COMMAND_LABELS[command]}
            </a>
          ))}
        </nav>
      ) : null}
      {offered.length < order.availableActions.length ? (
        demoMode === 'REAL' ? (
          <Alert tone="warning" title="اقدام‌های مالی این سفارش اکنون در دسترس نیست">
            اقدام‌های مالی سفارش فقط در حالت نمایشی مجاز است.
          </Alert>
        ) : (
          <MoneyActionWithheld title="اقدام‌های مالی این سفارش اکنون در دسترس نیست" />
        )
      ) : null}
      {offered.map((command) => (
        <OrderCommandForm
          key={command}
          orderId={order.id}
          command={command}
          csrfToken={csrfToken}
          queueToken={queueToken}
          submissionId={mintSubmissionId()}
          disputeId={order.openDisputeId}
        />
      ))}
    </div>
  );
}

/** The supplier action comes from marketplace. Inventory checks its own operator role. */
export function shipmentOrderEligible(order: Order): boolean {
  return (
    RETURN_ORDER_ID_PATTERN.test(order.id) &&
    CONSIGNEE_PATTERN.test(order.buyerOrganizationId) &&
    order.buyerOrganizationId !== order.supplierOrganizationId &&
    order.status === 'CONFIRMED' &&
    order.availableActions.includes('FULFILL') &&
    recordedTime(order.confirmedAt) !== null &&
    order.fulfilledAt === null &&
    order.receiptConfirmedAt === null &&
    order.completedAt === null &&
    order.cancelledAt === null &&
    order.openDisputeId === null
  );
}

/** Only a complete scan can identify a single shipment. Its page rechecks the allowed move. */
function shipmentContinuation(shipments: OrderShipments): { href: string; label: string } | null {
  const [shipment] = shipments.items;
  if (!shipments.complete || shipments.items.length !== 1 || !shipment) return null;
  switch (shipment.status) {
    case 'CREATED':
      return { href: `${shipment.href}#shipment-next`, label: 'ادامه برای ثبت ارسال محموله' };
    case 'DISPATCHED':
      return { href: `${shipment.href}#shipment-next`, label: 'ادامه برای ثبت تحویل محموله' };
    case 'DELIVERED':
      return { href: `${shipment.href}#shipment-tracking`, label: 'بررسی محمولهٔ تحویل‌شده' };
    default:
      return null;
  }
}

/** Bind navigation to the original confirmation without putting buyer data in a URL. */
export function shipmentOrderTag(order: Order): string {
  return contextTagFor(
    webServerEnv().WEB_SESSION_SECRET,
    JSON.stringify([
      'shipment-order',
      order.id,
      order.supplierOrganizationId,
      order.buyerOrganizationId,
      order.confirmedAt,
    ]),
  );
}

/** Tracking access alone never authorizes preparing an order shipment. */
export function shipmentOperatorOrganization(session: WebSession): string | null {
  if (!moduleEnabled('parts') || !provincePageEnabled('/inventory/shipments')) return null;
  const caller = inventoryCallerOf(session);
  return mayOperateInventory(caller) ? caller.organizationId : null;
}

/** Resolve both parties afresh at selection, submission and retry. Never trust URL parties. */
export async function readShipmentOrder(
  session: WebSession,
  id: unknown,
): Promise<OrderDetail | null> {
  if (typeof id !== 'string' || !RETURN_ORDER_ID_PATTERN.test(id)) return null;
  const organizationId = shipmentOperatorOrganization(session);
  if (!organizationId) return null;

  const result = await fetchOrder(session, id);
  return result.kind === 'OK' &&
    result.data.supplierOrganizationId === organizationId &&
    shipmentOrderEligible(result.data)
    ? result.data
    : null;
}

// A signed flash proves a past command. The order can already be at a later
// stage when the buyer visits that URL again.
const DONE_MESSAGES: Readonly<Record<OrderCommand, string>> = {
  CONFIRM: 'سفارش پذیرفته شد.',
  FULFILL: 'تحویل ثبت شد.',
  CONFIRM_RECEIPT: 'دریافت تأیید شد.',
  RAISE_DISPUTE: 'اختلاف ثبت شد.',
  RESOLVE_DISPUTE: 'تصمیم دربارهٔ اختلاف ثبت شد.',
  CANCEL: 'درخواست لغو ثبت شد.',
  REVIEW: 'نظر شما ثبت شد.',
};

export function OrderDetailScreen({
  result,
  retry,
  isBuyer = false,
  supplierPerformance,
  purchaseRewards,
  finance,
  shipments,
  canPrepareShipment = false,
  offerLinks,
  csrfToken,
  queueToken,
  mintSubmissionId,
  done,
  placed,
  demoMode,
  returns = null,
}: OrderDetailScreenProps) {
  if (result.kind === 'NOT_FOUND') {
    // One message for "does not exist" and "not yours": marketplace-service
    // answers 404 for both precisely so nobody can learn an order exists by
    // asking for it, and this screen must not undo that by wording them apart.
    return (
      <EmptyState
        title="سفارشی با این شناسه یافت نشد"
        description="یا این سفارش وجود ندارد، یا سازمان شما طرف آن نیست."
      />
    );
  }

  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="دسترسی به سفارش‌ها در اختیار شما نیست." />;
  }

  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    const retryHref =
      result.kind === 'UNAVAILABLE' && retry && RETURN_ORDER_ID_PATTERN.test(retry.id)
        ? contextHref(retry.context, `/orders/${retry.id}`, { ...retry.queue }, { bindPath: true })
        : null;
    return (
      <div dir="rtl" className="flex flex-col items-center gap-3">
        <ErrorState
          className="w-full"
          description="این سفارش خوانده نشد. کمی بعد دوباره تلاش کنید."
          correlationId={result.correlationId}
        />
        {retryHref && (
          <ButtonLink href={retryHref} tone="secondary" referrerPolicy="no-referrer">
            تلاش دوباره برای مشاهدهٔ سفارش
          </ButtonLink>
        )}
      </div>
    );
  }

  const order = result.data;
  const performance = isBuyer ? buyerPerformanceSection(order) : null;
  // Finance shortcuts must target only forms offered by the order workflow.
  const offered = order.availableActions.filter((command) =>
    mayOffer(demoMode, MONEY_EFFECTS.order[command]),
  );
  const dispute = offered.find(
    (command) => command === 'RAISE_DISPUTE' || command === 'RESOLVE_DISPUTE',
  );
  const progress: StepperOrder = {
    status: order.status,
    confirmedAt: recordedTime(order.confirmedAt),
    fulfilledAt: recordedTime(order.fulfilledAt),
    receiptConfirmedAt: recordedTime(order.receiptConfirmedAt),
    completedAt: recordedTime(order.completedAt),
  };
  const branch = ownValue(BRANCH_EXPLANATIONS, order.status);
  const canPrepare = !isBuyer && canPrepareShipment && shipmentOrderEligible(order);
  const continuation = canPrepare && shipments ? shipmentContinuation(shipments) : null;
  // The bounded order scan has no continuation token. Start the same party's
  // inventory list at its first page, without suggesting it is filtered by order.
  const shipmentListHref =
    shipments && !shipments.complete && provincePageEnabled('/inventory')
      ? contextHref(
          contextTagFor(
            webServerEnv().WEB_SESSION_SECRET,
            isBuyer ? order.buyerOrganizationId : order.supplierOrganizationId,
          ),
          '/inventory#shipments',
          { side: isBuyer ? 'consignee' : 'origin' },
        )
      : null;
  // The page checks the active organization against this buyer before setting isBuyer.
  const comparisonContext =
    isBuyer &&
    (order.status === 'COMPLETED' || order.status === 'CANCELLED') &&
    order.lines.some((line) => PRODUCT_SEGMENT.test(line.productId))
      ? contextTagFor(webServerEnv().WEB_SESSION_SECRET, order.buyerOrganizationId)
      : null;

  return (
    <div className="flex flex-col gap-4">
      <DemoModeNotice mode={demoMode} />
      {done ? <Alert tone="success">{DONE_MESSAGES[done]}</Alert> : null}
      {placed ? (
        <Alert tone="success">
          سفارش ثبت شد.{' '}
          {order.status === 'PENDING' || order.status === 'FUNDS_HELD'
            ? 'سفارش هنوز قطعی نیست.'
            : null}
        </Alert>
      ) : null}

      <Section headingId="order-summary" title="وضعیت سفارش">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="min-w-0 wrap-anywhere text-sm">
            سفارش <Identifier>{order.id}</Identifier> · ثبت در{' '}
            {formatJalaliDateLong(order.createdAt)}
          </p>
          <StatusBadge status={order.status} label={orderStatusLabel(order.status)} />
        </div>

        {!isBuyer && supplierPerformance !== undefined && (
          <p dir="rtl" className="mt-3 text-sm text-content-muted">
            {supplierPerformance.kind === 'MATCHED' ? (
              <ButtonLink
                href={supplierPerformance.href}
                tone="secondary"
                target="_blank"
                rel="noopener noreferrer"
                referrerPolicy="no-referrer"
              >
                مشاهدهٔ عملکرد تأمین‌کننده <span className="text-xs">(زبانهٔ جدید)</span>
              </ButtonLink>
            ) : (
              'گزارش عملکرد تأمین‌کننده در دسترس نیست.'
            )}
          </p>
        )}
        {performance && (
          <section
            id={performance.id}
            aria-label={performance.label}
            tabIndex={-1}
            dir="rtl"
            className="mt-3 flex flex-wrap items-center gap-2 text-sm"
          >
            {supplierPerformance === undefined && (
              <p className="text-content-muted">
                اطلاعات عملکرد تأمین‌کننده برای این سفارش در دسترس نیست.
              </p>
            )}
            {supplierPerformance?.kind === 'MATCHED' && (
              <>
                <p className="min-w-0 wrap-anywhere">
                  تأمین‌کنندهٔ سفارش: <IsolatedText>{supplierPerformance.name}</IsolatedText>
                </p>
                <ButtonLink
                  href={supplierPerformance.href}
                  tone="quiet"
                  referrerPolicy="no-referrer"
                >
                  بخش عملکرد تأمین‌کننده
                </ButtonLink>
              </>
            )}
            {supplierPerformance?.kind === 'UNMATCHED' && (
              <p className="text-content-muted">پیوند بخش عملکرد تأمین‌کننده در دسترس نیست.</p>
            )}
            {supplierPerformance?.kind === 'UNAVAILABLE' && (
              <>
                <p className="text-content-muted">دریافت اطلاعات تأمین‌کنندهٔ سفارش ممکن نشد.</p>
                {supplierPerformance.retryHref && (
                  <ButtonLink
                    href={supplierPerformance.retryHref}
                    tone="quiet"
                    referrerPolicy="no-referrer"
                  >
                    تلاش دوباره برای دریافت اطلاعات تأمین‌کننده
                  </ButtonLink>
                )}
              </>
            )}
          </section>
        )}
        {branch ? (
          <Alert tone="warning" className="mt-3">
            {branch}
          </Alert>
        ) : null}
        {isBuyer && progress.fulfilledAt && (
          <h3 className="mt-3 font-semibold">اعلام تأمین‌کننده</h3>
        )}
        {order.trackingReference ? (
          <p className="mt-2 wrap-anywhere text-sm">
            کد رهگیری ارسال: <IsolatedText>{order.trackingReference}</IsolatedText>
            {isBuyer ? ' این کد به‌معنای تأیید دریافت نیست.' : null}
          </p>
        ) : null}
        {isBuyer ? <OrderTimes order={progress} /> : null}
        {order.cancellationReason ? (
          <p className="mt-2 wrap-anywhere text-sm">
            دلیل لغو: <IsolatedText>{order.cancellationReason}</IsolatedText>
          </p>
        ) : null}
        {order.failureReason ? (
          // The reason is economic-service's English refusal text (the saga
          // stores it as sent): never rendered. The cause that matters to a
          // buyer is the wallet, and the correlation of the failure is the
          // order id.
          <p className="mt-2 text-sm">
            دلیل ناکامی: نگه‌داشت وجه برای این سفارش انجام نشد؛ معمولاً به‌دلیل ناکافی بودن موجودی
            کیف پول.
          </p>
        ) : null}

        <div className="mt-4">
          <Stepper order={progress} />
        </div>
      </Section>

      {shipments && (
        <Section headingId="order-shipments" title="رهگیری محموله فیزیکی">
          <p className="text-sm">
            این فهرست بر اساس شمارهٔ سفارش ثبت‌شده در انبار است. تغییر وضعیت محموله، وضعیت سفارش را
            تغییر نمی‌دهد.
          </p>
          {!isBuyer && !continuation && shipments.items.length > 0 && (
            <p className="mt-2 text-sm">
              برای ثبت ارسال یا تحویل، محمولهٔ مورد نظر را از فهرست انتخاب کنید. گزینه‌های هر محموله
              به وضعیت آن و مجوز شما بستگی دارد.
            </p>
          )}
          {!shipments.complete ? (
            <>
              <Alert tone="warning" className="mt-2">
                فهرست محموله‌ها کامل نیست. از این فهرست نمی‌توان تحویل کل سفارش را نتیجه گرفت.
              </Alert>
              {shipmentListHref && (
                <div>
                  <ButtonLink href={shipmentListHref} tone="secondary" referrerPolicy="no-referrer">
                    {isBuyer
                      ? 'مشاهدهٔ فهرست محموله‌های ورودی سازمان'
                      : 'مشاهدهٔ فهرست محموله‌های خروجی سازمان'}
                  </ButtonLink>
                </div>
              )}
            </>
          ) : shipments.items.length === 0 ? (
            <p className="mt-2 text-sm">
              در فهرست قابل مشاهده، محموله‌ای با این شمارهٔ سفارش پیدا نشد.
            </p>
          ) : null}
          {shipments.items.length > 0 && (
            <ul className="mt-3 divide-y divide-border">
              {shipments.items.map(({ id, status, href }) => (
                <li key={id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <ButtonLink href={href} tone="quiet" referrerPolicy="no-referrer">
                    رهگیری محموله <Identifier>{id}</Identifier>
                  </ButtonLink>
                  <StatusBadge status={status} label={shipmentStatusLabel(status)} />
                </li>
              ))}
            </ul>
          )}
          {canPrepare && (
            <div className="mt-3 flex flex-wrap gap-2">
              {continuation && (
                <ButtonLink href={continuation.href} referrerPolicy="no-referrer">
                  {continuation.label}
                </ButtonLink>
              )}
              <ButtonLink
                href={contextHref(
                  contextTagFor(webServerEnv().WEB_SESSION_SECRET, order.supplierOrganizationId),
                  '/inventory',
                  { shipmentOrder: order.id, shipmentContext: shipmentOrderTag(order) },
                )}
                tone={shipments.complete && shipments.items.length === 0 ? 'primary' : 'secondary'}
                referrerPolicy="no-referrer"
              >
                {shipments.items.length > 0
                  ? 'انتخاب انبار برای ایجاد محمولهٔ دیگر'
                  : 'انتخاب انبار برای ایجاد محموله'}
              </ButtonLink>
            </div>
          )}
          {shipments.items.some(({ status }) =>
            progress.receiptConfirmedAt
              ? status !== 'DELIVERED'
              : progress.fulfilledAt && status === 'CREATED',
          ) && (
            <p className="mt-2 text-sm text-content-muted">
              وضعیت ثبت‌شده برای سفارش و دست‌کم یک محموله هم‌خوان نیست. جزئیات رهگیری را بررسی کنید.
            </p>
          )}
        </Section>
      )}

      {isBuyer && finance && (
        <Section headingId="order-finance" title="وضعیت تراکنش">
          {finance.kind === 'VERIFIED' ? (
            <>
              <StatusBadge status={finance.status} label={finance.label} />
              {(finance.status === 'PARTIALLY_REVERSED' || finance.status === 'REVERSED') && (
                <p className="mt-2 text-sm text-content-muted">
                  {finance.status === 'REVERSED'
                    ? 'تراکنش به‌طور کامل برگشت خورده است.'
                    : 'بخشی از تراکنش برگشت خورده است.'}{' '}
                  وضعیت تراکنش به‌تنهایی مبلغ اعتبار بازگشت کالا را مشخص نمی‌کند.
                </p>
              )}
              {returns?.requests?.kind === 'OK' &&
                returns.requests.data.items.some((request) => request.status === 'RESOLVED') &&
                (finance.status === 'SETTLED' ||
                  finance.status === 'PARTIALLY_REVERSED' ||
                  finance.status === 'REVERSED') && (
                  <ReturnCreditCoverage
                    finance={finance}
                    requests={returns.requests.data}
                    readHref={returns.readHref}
                  />
                )}
              <div className="mt-2 flex flex-wrap gap-2">
                <ButtonLink
                  href={finance.transactionHref}
                  tone="quiet"
                  referrerPolicy="no-referrer"
                >
                  مشاهدهٔ جزئیات تراکنش و راهنمای اعتراض
                </ButtonLink>
                {dispute && (
                  <ButtonLink href={`#command-${dispute}`} tone="quiet">
                    رفتن به فرم {COMMAND_LABELS[dispute]}
                  </ButtonLink>
                )}
              </div>
            </>
          ) : (
            <div dir="rtl" className="flex flex-col items-start gap-2">
              <p>وضعیت تراکنش قابل تأیید نیست.</p>
              {returns?.readHref && (
                <ButtonLink href={returns.readHref} tone="quiet" referrerPolicy="no-referrer">
                  بررسی دوبارهٔ تراکنش
                </ButtonLink>
              )}
            </div>
          )}
        </Section>
      )}

      <Section headingId="order-next" title="اقدام بعدی شما">
        <WhatNext
          order={order}
          offered={offered}
          isBuyer={isBuyer}
          csrfToken={csrfToken}
          queueToken={queueToken}
          mintSubmissionId={mintSubmissionId}
          demoMode={demoMode}
        />
      </Section>

      {isBuyer &&
        order.status === 'COMPLETED' &&
        purchaseRewards &&
        RETURN_ORDER_ID_PATTERN.test(order.id) && (
          <Section headingId="order-purchase-rewards" title="پیگیری امتیاز خرید">
            <div className="space-y-3">
              {purchaseRewards.lookup}
              <details className="space-y-3">
                <summary className="cursor-pointer py-3 font-medium text-accent-on-surface">
                  جست‌وجوی دستی در صفحهٔ پاداش‌ها
                </summary>
                <p className="text-sm text-content-muted">
                  شناسهٔ زیر را کپی کنید و در صفحهٔ پاداش‌ها در کادر «شناسهٔ سفارش» وارد کنید.
                </p>
                <OrderReference key={order.id} orderId={order.id} />
                <ButtonLink
                  href={purchaseRewards.historyHref}
                  tone="secondary"
                  referrerPolicy="no-referrer"
                >
                  جست‌وجوی امتیاز خرید
                </ButtonLink>
              </details>
            </div>
          </Section>
        )}

      <Section headingId="order-lines" title="اقلام و مبلغ">
        <OrderAmountNotice mode={demoMode} />
        {comparisonContext ? (
          <p className="my-2 text-sm text-content-muted">
            قیمت و موجودی ممکن است تغییر کرده باشد. پیشنهادهای فعلی را با تعداد همین ردیف مقایسه
            کنید.{' '}
            {order.status === 'CANCELLED'
              ? 'برای خرید دوباره باید پیشنهاد را انتخاب و سفارش تازه‌ای ثبت کنید.'
              : 'پیش از ثبت سفارش تازه می‌توانید تعداد را تغییر دهید.'}
          </p>
        ) : null}
        <Lines order={order} comparisonContext={comparisonContext} offerLinks={offerLinks} />
      </Section>

      {returns ? (
        <Section headingId="order-returns" title="بازگشت کالا">
          <OrderReturns {...returns} orderId={order.id} csrfToken={csrfToken} />
        </Section>
      ) : null}
    </div>
  );
}
