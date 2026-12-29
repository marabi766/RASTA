import Link from 'next/link';

import {
  Alert,
  Button,
  ButtonLink,
  cn,
  controlClassName,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  Section,
  StatusBadge,
} from '@/ui';
import { formatJalaliDateLong, formatMoney, IRR, toPersianDigits } from '@/lib/format';
import {
  RETURN_LIST_SIDES,
  RETURN_LIST_SIDE_LABELS,
  RETURN_STATUSES,
  returnStatusLabel,
  type ReturnListSide,
} from '@/lib/return-fields';
import type { ReadResult } from '@/server/assets';
import type { ListRefund } from '@/server/return-list-refunds';
import { ContextField } from '@/app/ContextField';
import {
  RETURN_ID_PATTERN,
  RETURN_ORDER_ID_PATTERN,
  type ReturnListQuery,
  type ReturnPage,
  type ReturnRequest,
} from '@/server/returns';
import { CONTEXT_PARAM, withContext, type InContext } from '@/lib/page-context';

/**
 * The return requests of this organization (EXP-003, `/returns`), on either
 * side: the ones it asked for as a buyer, and the ones asked of it as a
 * supplier — marketplace-service asks which side is meant (`role`), as for
 * orders, so the screen asks too: a tab per side.
 *
 * A pure function of what the server read: every state is renderable in a
 * test. Side, order, status and paging live in the URL, so a filtered list is a link
 * somebody can send. The buyer's refund filter only narrows the rows
 * already on this page and resets on navigation.
 */

export interface ReturnsScreenProps {
  readonly result: ReadResult<ReturnPage>;
  readonly query: InContext<ReturnListQuery>;
  /** The requests on which this viewer has a command to issue now (`returnCommandsFor`). */
  readonly actionable: ReadonlySet<string>;
  readonly refunds?: ReadonlyMap<string, ListRefund>;
  readonly queueTickets?: ReadonlyMap<string, string>;
}

function listParams(query: ReturnListQuery): URLSearchParams {
  const params = new URLSearchParams({ role: query.side });
  if (query.status) params.set('status', query.status);
  if (query.orderId) params.set('orderId', query.orderId);
  if (query.cursor) params.set('cursor', query.cursor);
  return params;
}

function hrefWith(query: InContext<ReturnListQuery>, changes: Partial<ReturnListQuery>): string {
  const params = listParams({ ...query, ...changes });
  return withContext(query.context, `/returns?${params.toString()}`);
}

// A native GET re-reads this page even when its URL is unchanged. Submit only
// the applied filters, current cursor and acting context, never the search draft.
function ReloadReturnsForm({
  query,
  label,
}: {
  query: InContext<ReturnListQuery>;
  label: string;
}): React.JSX.Element {
  return (
    <form method="get" action="/returns" rel="noreferrer">
      <ContextField context={query.context} />
      {Array.from(listParams(query), ([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      <Button type="submit" tone="secondary">
        {label}
      </Button>
    </form>
  );
}

function SideTabs({ query }: { query: InContext<ReturnListQuery> }) {
  return (
    <nav aria-label="سمت درخواست بازگشت" className="flex flex-wrap gap-2">
      {RETURN_LIST_SIDES.map((side: ReturnListSide) => (
        <Link
          key={side}
          href={hrefWith(query, { side, cursor: undefined })}
          aria-current={side === query.side ? 'page' : undefined}
          className={
            side === query.side
              ? 'rounded-md border border-border-strong bg-surface-raised px-3 py-2 text-sm font-medium'
              : 'rounded-md border border-border px-3 py-2 text-sm text-content-muted'
          }
        >
          {RETURN_LIST_SIDE_LABELS[side]}
        </Link>
      ))}
    </nav>
  );
}

function OrderFilter({ query }: { query: InContext<ReturnListQuery> }): React.JSX.Element {
  return (
    <form
      action="/returns"
      method="get"
      aria-label="جست‌وجوی بازگشت کالا بر اساس سفارش"
      className="flex flex-wrap items-end gap-2"
    >
      <ContextField context={query.context} />
      <input type="hidden" name="role" value={query.side} />
      {query.status && <input type="hidden" name="status" value={query.status} />}
      <label htmlFor="return-order" className="flex w-full max-w-sm flex-col gap-1">
        <span id="return-order-label" className="text-sm font-medium">
          شناسهٔ سفارش
        </span>
        <span id="return-order-hint" className="text-sm text-content-muted">
          شناسهٔ کامل سفارش را با پیشوند <bdi dir="ltr">ORD_</bdi> وارد کنید.
        </span>
        <input
          key={query.orderId ?? ''}
          id="return-order"
          name="orderId"
          className={controlClassName}
          aria-labelledby="return-order-label"
          aria-describedby="return-order-hint"
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          defaultValue={query.orderId}
          pattern={RETURN_ORDER_ID_PATTERN.source}
          required
        />
      </label>
      <Button type="submit">جست‌وجو</Button>
      {query.orderId && (
        <ButtonLink
          tone="secondary"
          href={hrefWith(query, { orderId: undefined, cursor: undefined })}
        >
          پاک کردن فیلتر سفارش
        </ButtonLink>
      )}
    </form>
  );
}

function StatusFilter({ query }: { query: InContext<ReturnListQuery> }) {
  return (
    <nav aria-label="وضعیت درخواست بازگشت" className="flex flex-wrap gap-2 text-sm">
      <Link
        href={hrefWith(query, { status: undefined, cursor: undefined })}
        aria-current={query.status === undefined ? 'page' : undefined}
        className={query.status === undefined ? 'font-medium underline' : 'text-content-muted'}
      >
        همه
      </Link>
      {RETURN_STATUSES.map((status) => (
        <Link
          key={status}
          href={hrefWith(query, { status, cursor: undefined })}
          aria-current={query.status === status ? 'page' : undefined}
          className={query.status === status ? 'font-medium underline' : 'text-content-muted'}
        >
          {returnStatusLabel(status)}
        </Link>
      ))}
    </nav>
  );
}

function units(request: ReturnRequest): number {
  return request.lines.reduce((sum, line) => sum + line.quantity, 0);
}

/** Both parties can read the same path. Keep the tag even without any filters. */
export function returnDetailHref(id: string, context: string, queueTicket?: string): string {
  const query = new URLSearchParams({ [CONTEXT_PARAM]: context });
  if (queueTicket) query.set('returnQueue', queueTicket);
  return `/returns/${encodeURIComponent(id)}?${query.toString()}`;
}

function RefundNotice({
  refund,
  detailHref,
}: {
  refund: ListRefund;
  detailHref: string;
}): React.JSX.Element {
  const messages = {
    PENDING: 'بازپرداخت در انتظار تصمیم است.',
    REJECTED: 'بازپرداخت رد شده است.',
    UNLINKED: 'برای این بازگشت پروندهٔ بازپرداختی در تسویه ثبت نشده است.',
    UNVERIFIED: 'وضعیت بازپرداخت قابل تأیید نیست.',
  };
  const transactionHref = refund.status === 'APPLIED' ? refund.transactionHref : undefined;
  const settlementHref =
    refund.status === 'PENDING' || (refund.status === 'APPLIED' && refund.belowReceivedValue)
      ? refund.settlementHref
      : undefined;
  return (
    <Alert
      tone={refund.status === 'UNVERIFIED' ? 'warning' : 'info'}
      className="mt-2"
      actions={
        refund.status === 'UNVERIFIED' ? (
          <ButtonLink href={detailHref} tone="secondary" referrerPolicy="no-referrer">
            بررسی دوبارهٔ وضعیت بازپرداخت
          </ButtonLink>
        ) : transactionHref || settlementHref ? (
          <>
            {transactionHref && (
              <ButtonLink href={transactionHref} tone="secondary" referrerPolicy="no-referrer">
                مشاهدهٔ تراکنش بازپرداخت
              </ButtonLink>
            )}
            {settlementHref && (
              <ButtonLink href={settlementHref} tone="quiet" referrerPolicy="no-referrer">
                بررسی بازپرداخت در تسویه
              </ButtonLink>
            )}
          </>
        ) : null
      }
    >
      {refund.status === 'APPLIED' ? (
        <>
          در تسویهٔ نمایشی، مبلغ <bdi>{formatMoney(refund.grossMinor, IRR)}</bdi> به کیف پول خریدار
          برگشت. هیچ انتقال بانکی واقعی انجام نشده است.
          {refund.belowReceivedValue && (
            <p className="mt-2">مبلغ بازپرداخت از ارزش اقلام دریافت‌شده به قیمت خرید کمتر است.</p>
          )}
        </>
      ) : (
        messages[refund.status]
      )}
    </Alert>
  );
}

function needsFollowUp(refund: ListRefund | undefined): boolean {
  // Absence can mean no settlement access. Only explicit evidence counts.
  return refund !== undefined && refund.status !== 'APPLIED';
}

function belowReceivedValue(refund: ListRefund | undefined): boolean {
  return refund?.status === 'APPLIED' && refund.belowReceivedValue === true;
}

function RefundFilter({
  id,
  label,
  exclusive,
}: {
  id: 'return-all' | 'return-follow-up' | 'return-unverified' | 'return-below-received';
  label: string;
  exclusive: boolean;
}): React.JSX.Element {
  return (
    <label htmlFor={id} className="flex cursor-pointer items-center gap-2 text-sm font-medium">
      <input
        type={exclusive ? 'radio' : 'checkbox'}
        name={exclusive ? 'return-refund-filter' : undefined}
        id={id}
        aria-labelledby={`${id}-label`}
        defaultChecked={id === 'return-all'}
        autoComplete="off"
        className="size-4"
      />
      <span id={`${id}-label`}>{label}</span>
    </label>
  );
}

function ReturnRow({
  request,
  actionable,
  refund,
  context,
  queueTicket,
}: InContext<{
  request: ReturnRequest;
  actionable: boolean;
  refund: ListRefund | undefined;
  queueTicket: string | undefined;
}>): React.JSX.Element {
  const detailHref = returnDetailHref(request.id, context, queueTicket);
  return (
    <li
      data-follow-up={needsFollowUp(refund) ? '' : undefined}
      data-unverified={refund?.status === 'UNVERIFIED' ? '' : undefined}
      data-below-received={belowReceivedValue(refund) ? '' : undefined}
      className="rounded-lg border border-border bg-surface-raised p-4"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Link href={detailHref} referrerPolicy="no-referrer" className="font-medium underline">
          درخواست بازگشت <Identifier>{request.id}</Identifier>
        </Link>
        <StatusBadge status={request.status} label={returnStatusLabel(request.status)} />
      </div>
      <p className="mt-2 text-sm">
        سفارش <Identifier>{request.orderId}</Identifier>
      </p>
      <p className="mt-1 text-sm text-content-muted">
        {toPersianDigits(String(request.lines.length))} ردیف ·{' '}
        {toPersianDigits(String(units(request)))} واحد · ثبت در{' '}
        {formatJalaliDateLong(request.requestedAt)}
      </p>
      {refund ? <RefundNotice refund={refund} detailHref={detailHref} /> : null}
      {actionable ? (
        // A cue, not the action: it is taken on the request's own page.
        <p className="mt-2 text-sm font-medium">اقدامی از سوی شما لازم است</p>
      ) : null}
    </li>
  );
}

const HTTP_UNAUTHORIZED = 401;

export function ReturnsScreen({ query, result, ...props }: ReturnsScreenProps): React.JSX.Element {
  // The reader reports 401 as unavailable. Never replay a refused query or
  // echo its order ID in the search field and filter links.
  if (result.kind === 'UNAVAILABLE' && result.status === HTTP_UNAUTHORIZED) {
    return (
      <NoAccessState
        description="برای دیدن درخواست‌های بازگشت دوباره وارد شوید."
        correlationId={result.correlationId}
      />
    );
  }
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="درخواست‌های بازگشت این سازمان در اختیار نقش شما نیست." />;
  }
  if (result.kind === 'NOT_FOUND') {
    return <EmptyState title="درخواستی یافت نشد" description="این نشست سازمان فعالی ندارد." />;
  }
  const page = result.kind === 'OK' ? result.data : null;
  const next = page?.nextCursor;
  const invalidNext =
    next && (!page?.items.length || next === query.cursor || !RETURN_ID_PATTERN.test(next));
  return (
    <div className="flex flex-col gap-4">
      <SideTabs query={query} />
      <StatusFilter query={query} />
      <OrderFilter query={query} />
      {result.kind === 'OK' ? (
        <ReturnsBody {...props} query={query} page={result.data} />
      ) : (
        <div className="flex flex-col gap-3">
          <ErrorState
            description="فهرست درخواست‌های بازگشت خوانده نشد. کمی بعد دوباره تلاش کنید."
            correlationId={result.correlationId}
          />
          {result.kind === 'UNAVAILABLE' && (
            <ReloadReturnsForm query={query} label="تلاش دوباره برای خواندن فهرست بازگشت‌ها" />
          )}
        </div>
      )}
      {invalidNext ? (
        <Alert tone="warning">نشانی صفحهٔ بعد معتبر نیست.</Alert>
      ) : next ? (
        <div>
          <ButtonLink
            href={hrefWith(query, { cursor: next })}
            tone="secondary"
            referrerPolicy="no-referrer"
          >
            صفحهٔ بعد
          </ButtonLink>
        </div>
      ) : null}
      {query.cursor && (!page?.items.length || invalidNext) && (
        <ButtonLink
          href={hrefWith(query, { cursor: undefined })}
          tone="secondary"
          referrerPolicy="no-referrer"
        >
          صفحهٔ اول با همین فیلترها
        </ButtonLink>
      )}
    </div>
  );
}

function ReturnsBody({
  page,
  query,
  actionable,
  refunds,
  queueTickets,
}: Omit<ReturnsScreenProps, 'result'> & { readonly page: ReturnPage }): React.JSX.Element {
  const rows = page.items.map((request) => ({
    request,
    refund:
      query.side === 'BUYER' && request.status === 'RESOLVED'
        ? refunds?.get(request.id)
        : undefined,
  }));
  const followUpCount = rows.filter(({ refund }) => needsFollowUp(refund)).length;
  const unverifiedCount = rows.filter(({ refund }) => refund?.status === 'UNVERIFIED').length;
  const belowCount = rows.filter(({ refund }) => belowReceivedValue(refund)).length;
  // Unverified refunds also need follow-up. Omit the broader choice if it has the same rows.
  const showFollowUp = followUpCount > unverifiedCount;
  const showUnverified = unverifiedCount > 0;
  const showBelow = belowCount > 0;
  const exclusive = [showFollowUp, showUnverified, showBelow].filter(Boolean).length > 1;
  return (
    <Section headingId="returns" title={RETURN_LIST_SIDE_LABELS[query.side]}>
      {page.items.length === 0 ? (
        <EmptyState
          title={query.cursor ? 'در این صفحه درخواستی نیست' : 'درخواست بازگشتی نیست'}
          description={
            query.cursor
              ? 'برای بررسی دوباره، صفحهٔ اول را با همین فیلترها ببینید.'
              : query.orderId || query.status
                ? 'درخواستی با این فیلترها پیدا نشد.'
                : query.side === 'SUPPLIER'
                  ? 'هنوز درخواست بازگشتی به این سازمان داده نشده است.'
                  : 'این سازمان هنوز درخواست بازگشتی ثبت نکرده است. بازگشت کالا از صفحهٔ سفارش تکمیل‌شده درخواست می‌شود.'
          }
        />
      ) : (
        <div
          key={`${hrefWith(query, {})}:${showFollowUp}:${showUnverified}:${showBelow}`}
          className={cn(
            'flex flex-col gap-3',
            showFollowUp && '[&:has(#return-follow-up:checked)_li:not([data-follow-up])]:hidden',
            showUnverified &&
              '[&:has(#return-unverified:checked)_li:not([data-unverified])]:hidden',
            showBelow &&
              '[&:has(#return-below-received:checked)_li:not([data-below-received])]:hidden',
          )}
        >
          {exclusive && <RefundFilter id="return-all" label="همهٔ بازگشت‌های این صفحه" exclusive />}
          {showFollowUp && (
            <RefundFilter
              id="return-follow-up"
              label={`فقط بازگشت‌های نیازمند پیگیری بازپرداخت در این صفحه (${toPersianDigits(String(followUpCount))})`}
              exclusive={exclusive}
            />
          )}
          {showUnverified && (
            <RefundFilter
              id="return-unverified"
              label={`فقط بازگشت‌های این صفحه که وضعیت بازپرداخت آن‌ها قابل تأیید نیست (${toPersianDigits(String(unverifiedCount))})`}
              exclusive={exclusive}
            />
          )}
          {followUpCount === 0 && !showBelow && rows.some(({ refund }) => refund) && (
            <p className="text-sm text-content-muted">
              در میان بازپرداخت‌های بررسی‌شدهٔ این صفحه موردی برای پیگیری نیست.
            </p>
          )}
          {showBelow && (
            <RefundFilter
              id="return-below-received"
              label={`فقط بازگشت‌های این صفحه با اعتبار کمتر از ارزش کالای دریافت‌شده (${toPersianDigits(String(belowCount))})`}
              exclusive={exclusive}
            />
          )}
          {showUnverified && (
            <ReloadReturnsForm query={query} label="بررسی دوبارهٔ وضعیت بازپرداخت‌های این صفحه" />
          )}
          <ul className="flex flex-col gap-3">
            {rows.map(({ request, refund }) => (
              <ReturnRow
                key={request.id}
                request={request}
                actionable={actionable.has(request.id)}
                refund={refund}
                context={query.context}
                queueTicket={queueTickets?.get(request.id)}
              />
            ))}
          </ul>
        </div>
      )}
    </Section>
  );
}
