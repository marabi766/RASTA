import type { JSX } from 'react';
import { ContextField } from '@/app/ContextField';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { formatJalaliDateTime, formatMoney, IRR, toPersianDigits } from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import {
  canReadPaymentDetail,
  PAYMENT_RECHECK_FIELD,
  pendingRefund as pendingRefundProgress,
  type PaymentDetail,
  type PaymentRecheckForm,
  type PaymentHistoryFilter,
  type PaymentHistoryNavigation,
  type PaymentPage,
  type PaymentSelection,
} from '@/server/payment-intents';
import type { RefundPaymentFields } from '@/server/refund-reconciliation';
import type { WebSession } from '@/server/session';
import type { ReadResult, WalletTransactionQuery } from '@/server/wallet';
import type { WalletRefundReview } from '@/server/wallet-return';
import {
  Alert,
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  PageHeader,
  Section,
  TableScroll,
} from '@/ui';
import { PaymentIdField } from './PaymentIdField';
import { recheckTopUp } from './actions';
import {
  REVERSAL_VIEW,
  paymentHistoryParams,
  paymentSelectionHistory,
  paymentTransactionHref,
  walletListFields,
  walletReversalHref,
  type PaymentSource,
  type PostedPayment,
} from './transaction-navigation';

const HISTORY = '/wallet#payment-history';

export function OrderRefundReview({ review }: { review: WalletRefundReview | null }): JSX.Element {
  return (
    <>
      <PageHeader
        title="بررسی بازپرداخت سفارش"
        actions={
          <ButtonLink href="/wallet" tone="secondary" referrerPolicy="no-referrer">
            بازگشت به کیف پول
          </ButtonLink>
        }
      />
      {review ? <DemoModeNotice mode="SIMULATED" /> : null}
      <Section
        headingId="payment-history"
        title="وضعیت بازپرداخت به کیف پول"
        description="این بررسی درخواست بازپرداخت تازه‌ای ثبت نمی‌کند."
      >
        {review ? (
          <>
            <p>
              سفارش <Identifier>{review.orderId}</Identifier>
            </p>
            <p>
              تراکنش پرداخت <Identifier>{review.transactionId}</Identifier>
            </p>
            <ul className="mt-4 space-y-3">
              {review.rows.map((row) => (
                <li key={row.returnId} className="space-y-2 border-t border-border pt-3">
                  <p>
                    درخواست بازگشت کالا <Identifier>{row.returnId}</Identifier>
                  </p>
                  {row.postedMinor === null ? (
                    <Alert>
                      بازپرداخت در انتظار تصمیم است. مبلغ پس از تأیید سند برگشت در دفتر کل نمایش
                      داده می‌شود.
                    </Alert>
                  ) : (
                    <Alert tone="info">
                      ثبت سند برگشت در دفتر کل تأیید شد. مبلغ{' '}
                      <bdi>{formatMoney(row.postedMinor, IRR)}</bdi> به کیف پول خریدار برگشت.
                    </Alert>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <ButtonLink href={row.href} tone="secondary" referrerPolicy="no-referrer">
                      مشاهدهٔ جزئیات بازگشت کالا
                    </ButtonLink>
                    {row.postedMinor !== null && row.settlementHref && (
                      <ButtonLink
                        href={row.settlementHref}
                        tone="quiet"
                        referrerPolicy="no-referrer"
                      >
                        بررسی بازپرداخت در تسویه
                      </ButtonLink>
                    )}
                    {row.postedMinor !== null && row.transactionHref && (
                      <ButtonLink
                        href={row.transactionHref}
                        tone="secondary"
                        referrerPolicy="no-referrer"
                      >
                        مشاهدهٔ تراکنش بازپرداخت
                      </ButtonLink>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </>
        ) : (
          <Alert tone="warning">
            بازپرداختی برای این پرداخت قابل تأیید نیست. از فهرست تراکنش‌های کیف پول دوباره بررسی
            کنید.
          </Alert>
        )}
      </Section>
    </>
  );
}

type Progress = PaymentPage['items'][number]['progress'];
const labels: Record<Progress, string> = {
  CREATED: 'درخواست افزایش موجودی ثبت شد',
  AUTHORIZED: 'در انتظار تعیین نتیجهٔ پرداخت',
  CAPTURED: 'پرداخت تأیید شد',
  FAILED: 'افزایش موجودی ناموفق بود',
  REFUND_REQUESTED: 'درخواست بازپرداخت در حال بررسی است',
  REFUND_UNKNOWN: 'نتیجهٔ بازپرداخت هنوز مشخص نیست',
  REFUNDED_NOT_REVERSED: 'بازپرداخت تأیید شد، در انتظار ثبت سند برگشت در دفتر کل',
  REFUND_DECLINED_RELEASE_PENDING: 'بازپرداخت رد شد و مبلغ هنوز آزاد نشده است',
  REFUNDED: 'بازپرداخت در سامانه گزارش شده است',
};

function progressLabel(progress: Progress, journal?: PaymentDetail['refundJournal']): string {
  return progress === 'REFUNDED' && journal === 'POSTED' ? 'بازپرداخت تکمیل شد' : labels[progress];
}

export function selectedDetail(selection?: PaymentSelection): PaymentDetail | undefined {
  if (selection?.result.kind !== 'OK') return undefined;
  const detail = selection.result.data;
  return detail.id === selection.id ? detail : undefined;
}

// A verified callback or lookup may be the only case target during a list
// outage. Keep these targets separate from the visible rows and refund counts.
export function refundCaseTargets(
  history: ReadResult<PaymentPage>,
  direct?: PaymentDetail,
): { rows: PaymentPage['items']; offPageId?: string } | undefined {
  if (!canReadPaymentDetail(history)) return undefined;
  const rows = history.kind === 'OK' ? history.data.items : [];
  if (direct && !rows.some(({ id }) => id === direct.id)) {
    return { rows: [...rows, direct], offPageId: direct.id };
  }
  return rows.length ? { rows } : undefined;
}

// fetchPaymentSelection checks the later owner read against the original list.
// Only progress can change membership. Keep amounts from the list and journal
// evidence confined to the detail, even after it leaves the filtered page.
export function reconcilePaymentHistory(
  history: ReadResult<PaymentPage>,
  filter: PaymentHistoryFilter,
  selection?: PaymentSelection,
): ReadResult<PaymentPage> {
  const detail = selectedDetail(selection);
  if (history.kind !== 'OK' || !detail) return history;
  const { progress } = detail;
  const matches =
    filter === 'all' ||
    (filter === 'unresolved' && (progress === 'CREATED' || progress === 'AUTHORIZED')) ||
    pendingRefundProgress.safeParse(progress).success;
  const items = matches
    ? history.data.items.map((row) => (row.id === detail.id ? { ...row, progress } : row))
    : history.data.items.filter((row) => row.id !== detail.id);
  // The API rejects resolved cursors. Only offer another page when the list
  // had a lookahead, and start it after the last row still in the queue.
  const nextCursor = history.data.nextCursor ? items.at(-1)?.id : undefined;
  return { ...history, data: { ...history.data, items, nextCursor } };
}

function RefundSummary({ items }: Pick<PaymentPage, 'items'>): JSX.Element {
  function count(...states: Progress[]): number {
    return items.filter(({ progress }) => states.includes(progress)).length;
  }

  const groups = [
    // ADR-064: both states await a definitive provider outcome. Keep their row labels distinct.
    ['در انتظار نتیجهٔ قطعی از ارائه‌دهنده', count('REFUND_REQUESTED', 'REFUND_UNKNOWN')],
    ['در انتظار ثبت سند برگشت در دفتر کل', count('REFUNDED_NOT_REVERSED')],
    ['در انتظار آزادسازی مبلغ مسدودشده', count('REFUND_DECLINED_RELEASE_PENDING')],
  ] as const;

  return (
    <div dir="rtl" className="space-y-2">
      <h3 className="font-semibold">بازپرداخت‌های ناتمام این صفحه</h3>
      <p className="text-sm text-content-muted">
        این تعداد فقط مربوط به ردیف‌های همین صفحه است و کل سوابق کیف پول را پوشش نمی‌دهد.
      </p>
      <dl className="grid gap-2 text-sm lg:grid-cols-3">
        {groups.map(([label, total]) => (
          <div
            key={label}
            className="flex items-center justify-between gap-2 rounded-lg border border-border p-3"
          >
            <dt>{label}</dt>
            <dd className="font-semibold">{toPersianDigits(String(total))}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function RefundCaseLink({
  href,
  paymentId,
}: {
  href?: string;
  paymentId: string;
}): JSX.Element | null {
  if (!href) return null;
  return (
    <ButtonLink
      tone="secondary"
      href={href}
      referrerPolicy="no-referrer"
      aria-label={`مشاهدهٔ پروندهٔ بازپرداخت ${paymentId}`}
    >
      مشاهدهٔ پروندهٔ بازپرداخت
    </ButtonLink>
  );
}

function PaymentDetailView({
  result,
  recheck,
  reviewingHeldTopUp,
  caseHref,
  transactionHref,
  reversal,
}: {
  result: ReadResult<PaymentDetail>;
  recheck?: PaymentRecheckForm & { csrf: string };
  reviewingHeldTopUp: boolean;
  caseHref?: string;
  transactionHref: (payment: PostedPayment) => string;
  reversal?: { open: boolean; href: string };
}): JSX.Element {
  switch (result.kind) {
    case 'FORBIDDEN':
    case 'NOT_FOUND':
      return <Alert>اطلاعات این پرداخت در دسترس نیست.</Alert>;
    case 'MALFORMED':
      return (
        <ErrorState
          title="اطلاعات این پرداخت قابل تأیید نیست"
          code="CONTRACT_MISMATCH"
          correlationId={result.correlationId}
        />
      );
    case 'UNAVAILABLE':
      return (
        <>
          <ErrorState
            title="وضعیت فعلی پرداخت دریافت نشد"
            code={`UPSTREAM_${result.status}`}
            correlationId={result.correlationId}
          />
          <Alert tone="warning">
            نتیجهٔ پرداخت هنوز مشخص نیست. پیش از ثبت درخواست تازه، وضعیت همین پرداخت را دوباره بررسی
            کنید.
          </Alert>
        </>
      );
    case 'OK': {
      const row = result.data;
      return (
        <div dir="rtl" className="space-y-2 rounded-lg border border-border p-3">
          <h3 className="font-semibold">آخرین وضعیت پرداخت شبیه‌سازی‌شده</h3>
          <p>
            شناسهٔ پرداخت <Identifier>{row.id}</Identifier>
          </p>
          <p>زمان درخواست {formatJalaliDateTime(row.createdAt)}</p>
          {row.capturedAt && <p>زمان تأیید پرداخت {formatJalaliDateTime(row.capturedAt)}</p>}
          {row.refundJournal === 'POSTED' && row.refundedAt && (
            <p>زمان تکمیل بازپرداخت {formatJalaliDateTime(row.refundedAt)}</p>
          )}
          {row.refundJournal === 'UNVERIFIED' && row.refundedAt && (
            <p>زمان اعلام‌شده برای بازپرداخت {formatJalaliDateTime(row.refundedAt)}</p>
          )}
          <p>مبلغ {formatMoney(row.amountMinor)}</p>
          <p role="status" className="font-semibold">
            {progressLabel(row.progress, row.refundJournal)}
          </p>
          <RefundCaseLink href={caseHref} paymentId={row.id} />
          {row.progress === 'AUTHORIZED' && (
            <Alert tone="warning">
              <p>نتیجهٔ این پرداخت هنوز مشخص نیست. درخواست افزایش موجودی را دوباره ثبت نکنید.</p>
              {row.canRecheck && recheck && (
                <form action={recheckTopUp} className="mt-2 space-y-2">
                  <input type="hidden" name={CSRF_FIELD} value={recheck.csrf} />
                  <input type="hidden" name={SUBMISSION_FIELD} value={recheck.submissionId} />
                  <input type="hidden" name={PAYMENT_RECHECK_FIELD} value={recheck.ticket} />
                  <p id="payment-recheck-note">
                    با استعلام از درگاه شبیه‌سازی‌شده، در صورت تأیید پرداخت، مبلغ همین درخواست در
                    کیف پول ثبت می‌شود. پرداخت تازه‌ای انجام نمی‌شود.
                  </p>
                  <Button type="submit" tone="secondary" aria-describedby="payment-recheck-note">
                    استعلام نتیجهٔ همین پرداخت
                  </Button>
                </form>
              )}
            </Alert>
          )}
          {row.originalCredit === 'POSTED' && (
            <>
              <p>افزایش موجودی کیف پول بابت این پرداخت ثبت شد.</p>
              {row.refundJournal === 'POSTED' && <p>سند برگشت این پرداخت در دفتر کل ثبت شد.</p>}
              <div className="flex flex-wrap gap-2">
                <ButtonLink
                  tone="secondary"
                  href={transactionHref(row)}
                  referrerPolicy="no-referrer"
                >
                  مشاهدهٔ تراکنش اصلی افزایش موجودی
                </ButtonLink>
                {row.refundJournal === 'POSTED' && reversal && (
                  <ButtonLink tone="secondary" href={reversal.href} referrerPolicy="no-referrer">
                    {reversal.open ? 'بستن جزئیات سند برگشت' : 'مشاهدهٔ سند برگشت'}
                  </ButtonLink>
                )}
              </div>
            </>
          )}
          {row.originalCredit === 'UNVERIFIED' && (
            <Alert>ثبت مبلغ این پرداخت در کیف پول قابل تأیید نیست.</Alert>
          )}
          {row.refundJournal === 'POSTED' && reversal?.open && (
            <section
              id="payment-reversal"
              aria-labelledby="payment-reversal-title"
              tabIndex={-1}
              className="space-y-2 rounded-lg border border-border p-3"
            >
              <h4 id="payment-reversal-title" className="font-semibold">
                سند برگشت افزایش موجودی
              </h4>
              <dl className="grid gap-2 sm:grid-cols-2">
                <div>
                  <dt className="text-sm text-content-muted">زمان ثبت سند برگشت</dt>
                  <dd>{formatJalaliDateTime(row.refundJournalPostedAt)}</dd>
                </div>
                <div>
                  <dt className="text-sm text-content-muted">مبلغ کسرشده از کیف پول</dt>
                  <dd>{formatMoney(row.amountMinor)}</dd>
                </div>
              </dl>
              <p>
                این سند افزایش موجودی همین پرداخت را برگردانده است. تراکنش اصلی همچنان تسویه‌شده
                است.
              </p>
            </section>
          )}
          {row.refundJournal === 'UNVERIFIED' && (
            <Alert tone="warning">ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.</Alert>
          )}
          {reviewingHeldTopUp && (
            <Alert tone="info">
              <p>
                این پرداخت مربوط به درخواست پیشین افزایش موجودی شماست. رها کردن درخواست به تأیید
                جداگانهٔ شما نیاز دارد.
              </p>
              <ButtonLink tone="secondary" href="#top-up">
                بازگشت به هشدار افزایش موجودی
              </ButtonLink>
            </Alert>
          )}
        </div>
      );
    }
  }
}

function Rows({
  result,
  caseLinks,
  selected,
  openHref,
}: {
  result: ReadResult<PaymentPage>;
  caseLinks?: ReadonlyMap<string, string>;
  selected?: PaymentSelection;
  openHref: (id: string) => string;
}): JSX.Element {
  const detail = selectedDetail(selected);
  function caseHrefFor(id: string): string | undefined {
    // A listed row cannot substitute for a failed owner check on this selection.
    if (selected?.id === id && !detail) return undefined;
    return caseLinks?.get(id);
  }

  switch (result.kind) {
    case 'FORBIDDEN':
      return <NoAccessState />;
    case 'NOT_FOUND':
      return <EmptyState title="این صفحه از سوابق در دسترس نیست" />;
    case 'UNAVAILABLE':
    case 'MALFORMED':
      return (
        <ErrorState
          title="دریافت سوابق افزایش موجودی ممکن نشد"
          correlationId={result.correlationId}
          code={result.kind === 'MALFORMED' ? 'CONTRACT_MISMATCH' : `UPSTREAM_${result.status}`}
        />
      );
    case 'OK':
      if (!result.data.items.length) return <EmptyState title="درخواستی برای نمایش وجود ندارد" />;
      return (
        <TableScroll label="سوابق افزایش موجودی کیف پول">
          <table dir="rtl" className="w-full text-start text-sm">
            {result.data.items.some(({ id }) => caseHrefFor(id)) && (
              <caption className="p-3 text-start text-content-muted">
                برای باز کردن پروندهٔ بازپرداخت، شناسه و زمان درخواست را بررسی کنید و از پیوند همان
                ردیف استفاده کنید.
              </caption>
            )}
            <thead>
              <tr>
                {['شناسهٔ پرداخت', 'زمان درخواست', 'مبلغ', 'وضعیت در فهرست', 'پیگیری'].map(
                  (title) => (
                    <th scope="col" className="p-3 text-start" key={title}>
                      {title}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {result.data.items.map((row) => {
                const caseHref = caseHrefFor(row.id);
                return (
                  <tr key={row.id} className="border-t border-border">
                    <td className="p-3">
                      <Identifier>{row.id}</Identifier>
                    </td>
                    <td className="p-3">{formatJalaliDateTime(row.createdAt)}</td>
                    <td className="p-3">{formatMoney(row.amountMinor)}</td>
                    <td className="p-3">
                      {progressLabel(
                        row.progress,
                        detail?.id === row.id ? detail.refundJournal : undefined,
                      )}
                    </td>
                    <td className="p-3">
                      <div className="flex flex-wrap gap-2">
                        <ButtonLink
                          tone="secondary"
                          href={openHref(row.id)}
                          referrerPolicy="no-referrer"
                          aria-current={selected?.id === row.id ? 'true' : undefined}
                          aria-label={`مشاهدهٔ پرداخت ${row.id}`}
                        >
                          مشاهدهٔ پرداخت
                        </ButtonLink>
                        <RefundCaseLink href={caseHref} paymentId={row.id} />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
      );
  }
}

function historyFields(fields: Record<string, string | undefined>): JSX.Element {
  return (
    <>
      {Object.entries(fields).map(([name, value]) =>
        value ? <input key={name} type="hidden" name={name} value={value} /> : null,
      )}
    </>
  );
}

function postingRecheck(
  source: PaymentSource | undefined,
  detail: PaymentDetail | undefined,
  postingUnavailable?: boolean,
): { label: string; note: string; view?: typeof REVERSAL_VIEW } | undefined {
  if (!source) return undefined;
  if (detail?.refundJournal === 'UNVERIFIED') {
    return {
      label: 'بررسی دوبارهٔ ثبت سند برگشت در دفتر کل',
      note: 'وضعیت تراکنش اصلی و ثبت سند برگشت بررسی می‌شود. پرداخت یا بازپرداخت تازه‌ای انجام نمی‌شود.',
      view: REVERSAL_VIEW,
    };
  }
  if (
    (postingUnavailable && 'paymentTransactionId' in source) ||
    detail?.originalCredit === 'UNVERIFIED'
  ) {
    return {
      label: 'بررسی دوبارهٔ ثبت در دفتر کل',
      note: 'ثبت افزایش موجودی در دفتر کل دوباره بررسی می‌شود. پرداخت یا بازپرداخت تازه‌ای انجام نمی‌شود.',
    };
  }
  return undefined;
}

export function PaymentHistory({
  session,
  result,
  caseLinks,
  selectedCaseHref,
  offerLookup,
  selection,
  recheck,
  reviewingHeldTopUp,
  postingUnavailable,
  review,
  refreshSelection,
  navigation,
  transactions,
  context,
  mode,
  restarted,
  paymentRefresh,
  showReversal,
}: {
  session: WebSession;
  result: ReadResult<PaymentPage>;
  caseLinks?: ReadonlyMap<string, string>;
  selectedCaseHref?: string;
  offerLookup: boolean;
  selection?: PaymentSelection;
  recheck?: PaymentRecheckForm;
  reviewingHeldTopUp: boolean;
  postingUnavailable?: boolean;
  review?: { paymentId: string; fields: RefundPaymentFields; returnHref: string };
  refreshSelection?: PaymentSource;
  navigation: PaymentHistoryNavigation;
  transactions: WalletTransactionQuery;
  context: string;
  mode: PaymentHistoryFilter;
  restarted: boolean;
  paymentRefresh?: string;
  showReversal: boolean;
}): JSX.Element {
  const page = result.kind === 'OK' ? result.data : undefined;
  const filters = walletListFields(transactions);
  const unresolved = mode === 'unresolved';
  const pendingRefund = mode === 'pendingRefund';
  const filter = { ...filters, ...paymentHistoryParams(mode) };
  const current = { ...filter, ...navigation.current };
  const selectedHistory = paymentSelectionHistory(current, review?.fields);
  const detail = selectedDetail(selection);
  const recheckPosting = postingRecheck(refreshSelection, detail, postingUnavailable);
  const refreshLabel =
    recheckPosting?.label ??
    (refreshSelection && selection?.result.kind !== 'OK'
      ? 'تلاش دوباره برای دریافت وضعیت پرداخت'
      : 'به‌روزرسانی وضعیت');
  const reversal =
    refreshSelection && detail?.refundJournal === 'POSTED'
      ? {
          open: showReversal,
          href: showReversal
            ? contextHref(context, HISTORY, { ...selectedHistory, ...refreshSelection })
            : walletReversalHref(context, selectedHistory, refreshSelection),
        }
      : undefined;
  // An unverified credit withholds the selection but leaves a scoped transaction to recheck.
  const retryReversal =
    showReversal &&
    refreshSelection &&
    (selection?.result.kind === 'UNAVAILABLE' ||
      (!selection && postingUnavailable && 'paymentTransactionId' in refreshSelection));
  const refreshForm = (
    <form method="get" action={HISTORY} dir="rtl">
      <ContextField context={context} />
      {historyFields({
        ...selectedHistory,
        ...refreshSelection,
        // Request the receipt on the next owner read. Only a verified posting can open it.
        paymentView: reversal?.open || retryReversal ? REVERSAL_VIEW : recheckPosting?.view,
        paymentRefresh,
      })}
      <Button
        type="submit"
        tone="secondary"
        aria-describedby={recheckPosting ? 'payment-posting-note' : undefined}
      >
        {refreshLabel}
      </Button>
      {recheckPosting && (
        <p id="payment-posting-note" className="mt-2 text-sm text-content-muted">
          {recheckPosting.note}
        </p>
      )}
    </form>
  );
  return (
    <Section
      headingId="payment-history"
      title={
        pendingRefund
          ? 'بازپرداخت‌های ناتمام'
          : unresolved
            ? 'پرداخت‌ها و بازپرداخت‌های تعیین‌تکلیف‌نشده'
            : 'سوابق افزایش موجودی و بازپرداخت'
      }
      description="همهٔ پرداخت‌ها و بازپرداخت‌های این فهرست شبیه‌سازی شده‌اند و پول واقعی جابه‌جا نمی‌شود."
      actions={
        <div className="flex flex-wrap gap-2">
          {review && (
            <ButtonLink tone="secondary" href={review.returnHref} referrerPolicy="no-referrer">
              بازگشت به پروندهٔ بازپرداخت
            </ButtonLink>
          )}
          <ButtonLink
            tone="secondary"
            href={contextHref(context, HISTORY, {
              ...filters,
              unresolved: unresolved ? undefined : 'true',
            })}
          >
            {unresolved ? 'نمایش همهٔ سوابق' : 'فقط موارد تعیین‌تکلیف‌نشده'}
          </ButtonLink>
          <ButtonLink
            tone="secondary"
            href={contextHref(context, HISTORY, {
              ...filters,
              pendingRefund: pendingRefund ? undefined : 'true',
            })}
          >
            {pendingRefund ? 'نمایش همهٔ سوابق' : 'فقط بازپرداخت‌های ناتمام'}
          </ButtonLink>
          {!recheckPosting && refreshForm}
          {!page && review ? (
            <ButtonLink tone="secondary" href={HISTORY} referrerPolicy="no-referrer">
              نمایش سوابق از ابتدا
            </ButtonLink>
          ) : (
            (selection || recheckPosting) && (
              <ButtonLink tone="quiet" href={contextHref(context, HISTORY, current)}>
                بازگشت به فهرست پرداخت‌ها
              </ButtonLink>
            )
          )}
        </div>
      }
    >
      {restarted && <Alert>فهرست تغییر کرده است. صفحهٔ اول دوباره بارگذاری شد.</Alert>}
      {postingUnavailable && <Alert>اطلاعات پرداخت این تراکنش قابل تأیید نیست.</Alert>}
      {unresolved && offerLookup && (
        <Alert tone="warning">
          این فهرست مربوط به کل کیف پول است. یکسان بودن مبلغ یا خالی بودن فهرست، نتیجهٔ درخواست
          پیشین شما را مشخص نمی‌کند.
        </Alert>
      )}
      {offerLookup && (
        <form
          id="wallet-payment-lookup"
          method="get"
          action={HISTORY}
          dir="rtl"
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
        >
          <ContextField context={context} />
          {historyFields(current)}
          <PaymentIdField />
          <Button type="submit" tone="secondary">
            بررسی وضعیت پرداخت
          </Button>
        </form>
      )}
      {selection && (
        <PaymentDetailView
          recheck={recheck && { ...recheck, csrf: session.csrfToken }}
          result={selection.result}
          reviewingHeldTopUp={reviewingHeldTopUp}
          caseHref={selectedCaseHref}
          reversal={reversal}
          transactionHref={(row) =>
            paymentTransactionHref(
              session,
              context,
              selectedHistory,
              refreshSelection,
              row,
              !!reversal?.open,
            )
          }
        />
      )}
      {recheckPosting && refreshForm}
      {page && page.items.length > 0 && <RefundSummary items={page.items} />}
      <Rows
        result={result}
        caseLinks={caseLinks}
        selected={selection}
        openHref={(id) =>
          contextHref(
            context,
            HISTORY,
            review?.paymentId === id
              ? { ...selectedHistory, ...review.fields }
              : { ...current, paymentId: id },
          )
        }
      />
      {page?.cursor || navigation.previous || navigation.next ? (
        <nav className="flex flex-wrap gap-2" aria-label="صفحه‌های سوابق افزایش موجودی">
          {navigation.previous && (
            <ButtonLink
              tone="secondary"
              href={contextHref(context, HISTORY, { ...filter, ...navigation.previous })}
            >
              صفحهٔ قبلی پرداخت‌ها
            </ButtonLink>
          )}
          {page?.cursor && (
            <ButtonLink tone="secondary" href={contextHref(context, HISTORY, filter)}>
              جدیدترین پرداخت‌ها
            </ButtonLink>
          )}
          {navigation.next && (
            <ButtonLink
              tone="secondary"
              href={contextHref(context, HISTORY, { ...filter, ...navigation.next })}
            >
              پرداخت‌های قدیمی‌تر
            </ButtonLink>
          )}
        </nav>
      ) : null}
    </Section>
  );
}
