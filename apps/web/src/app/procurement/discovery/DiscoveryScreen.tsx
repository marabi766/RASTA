import { RFQ_STATES } from '@rasta/contracts';
import { ContextField } from '@/app/ContextField';
import { PRODUCT_ID_PATTERN } from '@/lib/demand-commands';
import { ownText } from '@/lib/own-key';
import { compareRfqInstants } from '@/server/rfq-instant';
import type { DiscoveryPagination } from '@/server/rfq-discovery-history';
import type { DiscoveryView as View } from '@/server/rfq-navigation';
import Link from 'next/link';
import {
  AggregationLink,
  type AggregationListState,
  IssuedRfqLink,
  rfqHref,
} from '../ProcurementLinks';
import {
  Button,
  ButtonLink,
  EmptyState,
  Identifier,
  NoAccessState,
  Section,
  StatusBadge,
} from '@/ui';
import { formatCount, ProcurementTime } from '../ProcurementFacts';
import { ProcurementReadError } from '../ProcurementReadError';
import { aggregationStatusLabel } from '@/lib/labels';
import { contextHref } from '@/lib/page-context';
import type { ReadResult } from '@/server/assets';
import type { AggregationDiscoveryPage } from '@/server/aggregations';
import type { RfqDiscovery, RfqDiscoveryPage } from '@/server/rfqs';
import { QuotationStatusCheck } from './QuotationStatusCheck';

type RfqStatus = RfqDiscovery['status'];
type DiscoveryStatus = RfqStatus | 'OPEN';
const discoveryPath = '/procurement/discovery';

const viewLabels: Record<View, string> = {
  aggregations: 'خریدهای تجمیعی',
  buyer: 'استعلام‌های سازمان',
  supplier: 'دعوت‌های تأمین‌کننده',
};
const emptyDescriptions: Record<View, string> = {
  aggregations: 'برای سازمان فعال پنجره تجمیعی یافت نشد.',
  buyer: 'برای سازمان فعال استعلامی یافت نشد.',
  supplier: 'دعوت‌نامه‌ای برای سازمان فعال یافت نشد.',
};

export function discoveryHref(
  context: string,
  view: View,
  cursor?: string,
  status?: DiscoveryStatus,
  history?: string,
): string {
  return contextHref(context, discoveryPath, { view, status, cursor, history });
}
const rfqLabels: Record<RfqStatus, string> = {
  PUBLISHED: 'منتشرشده',
  CLOSED: 'بسته‌شده',
  EVALUATING: 'در حال ارزیابی',
  EVALUATED: 'ارزیابی‌شده',
  CANCELLED: 'لغوشده',
  AWARDED: 'تعیین برنده‌شده',
};
export function rfqLabel(status: string): string {
  return ownText(rfqLabels, status) ?? 'وضعیت نامشخص';
}

function AggregationShortfall({
  row,
  at,
  buyer,
  context,
}: {
  row: AggregationDiscoveryPage['items'][number];
  at: string;
  buyer: boolean;
  context: string;
}): React.JSX.Element | null {
  const remaining = row.setting.minQuantity - row.totalQuantity;
  // OPEN may persist until the sweep. The demand page rechecks the full window.
  const active =
    row.status === 'OPEN' &&
    compareRfqInstants(row.openedAt, at) <= 0 &&
    compareRfqInstants(at, row.closesAt) < 0;
  if (!active || remaining <= 0) return null;

  return (
    <>
      <p className="font-medium">مقدار باقی‌مانده تا آستانه: {formatCount(remaining)}</p>
      {buyer && PRODUCT_ID_PATTERN.test(row.productId) ? (
        <ButtonLink
          tone="secondary"
          href={contextHref(context, '/procurement/demands#demand-create', {
            fromAggregation: row.id,
          })}
        >
          ثبت نیاز برای همین کالا
        </ButtonLink>
      ) : null}
    </>
  );
}

export function DiscoveryScreen({
  views,
  view,
  context,
  quotationCsrf,
  cursor,
  history,
  pagination,
  status,
  result,
}: {
  views: readonly View[];
  view: View;
  context: string;
  quotationCsrf?: string;
  cursor?: string;
  history?: string;
  pagination?: DiscoveryPagination;
  status?: DiscoveryStatus;
  result: ReadResult<AggregationDiscoveryPage | RfqDiscoveryPage>;
}): React.JSX.Element {
  if (
    !views.includes(view) ||
    (result.kind === 'UNAVAILABLE' && result.status === 401) ||
    (result.kind === 'OK' &&
      result.data.items.some((row) => 'demandCount' in row !== (view === 'aggregations')))
  )
    return <NoAccessState description="این فهرست در دسترس نیست." />;
  const canNavigate = result.kind !== 'FORBIDDEN' && result.kind !== 'NOT_FOUND';
  const navigationViews = canNavigate ? views : views.filter((key) => key !== view);
  const firstPage = discoveryHref(context, view, undefined, status);
  const previous = pagination?.previous;
  const listOrigin: AggregationListState = {
    status: status === 'OPEN' ? status : undefined,
    listCursor: cursor,
    history,
  };
  const rfqOrigin = { status: status === 'OPEN' ? undefined : status, cursor };
  const at = new Date().toISOString();
  return (
    <div className="flex flex-col gap-4">
      {navigationViews.length > 0 ? (
        <nav aria-label="بخش تدارکات" className="flex flex-wrap gap-2">
          {navigationViews.map((key) => (
            <Link
              className="rounded-md border border-border px-3 py-2 current-page:bg-surface-sunken current-page:font-bold current-page:underline current-page:underline-offset-4"
              aria-current={view === key ? 'page' : undefined}
              key={key}
              href={view === key ? firstPage : discoveryHref(context, key)}
            >
              {viewLabels[key]}
            </Link>
          ))}
        </nav>
      ) : null}
      {canNavigate ? (
        <form
          key={discoveryHref(context, view, cursor, status)}
          method="get"
          action={discoveryPath}
          aria-label={view === 'aggregations' ? 'پالایش خریدهای تجمیعی' : 'پالایش استعلام‌ها'}
          className="flex flex-wrap items-end gap-3"
        >
          <ContextField context={context} />
          <input type="hidden" name="view" value={view} />
          <label htmlFor="rfq-status" className="flex flex-col gap-1.5 text-sm font-medium">
            {view === 'aggregations' ? 'وضعیت پنجره تجمیع' : 'وضعیت استعلام'}
            <select
              // A retry can fail again at the same URL. Restore the applied status on each read.
              key={
                'correlationId' in result ? `${result.kind}:${result.correlationId}` : result.kind
              }
              id="rfq-status"
              name="status"
              defaultValue={status ?? ''}
              className="rounded-md border border-border-strong bg-surface-base px-3 py-2 text-content"
            >
              <option value="">همه وضعیت‌ها</option>
              {view === 'aggregations' ? (
                <option value="OPEN">فقط پنجره‌های باز</option>
              ) : (
                RFQ_STATES.map((state) => (
                  <option key={state} value={state}>
                    {rfqLabel(state)}
                  </option>
                ))
              )}
            </select>
          </label>
          <Button type="submit">اعمال</Button>
          {status ? (
            <ButtonLink tone="quiet" href={discoveryHref(context, view)}>
              پاک کردن فیلتر وضعیت
            </ButtonLink>
          ) : null}
        </form>
      ) : null}
      {result.kind === 'FORBIDDEN' ? (
        <NoAccessState description="این فهرست برای نقش شما در دسترس نیست." />
      ) : result.kind === 'NOT_FOUND' ? (
        <EmptyState
          title="فهرست در دسترس نیست"
          description="سازمان فعال یا فهرست در دسترس یافت نشد."
        />
      ) : result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED' ? (
        <ProcurementReadError
          description="فهرست خوانده نشد. کمی بعد دوباره تلاش کنید."
          correlationId={result.correlationId}
        />
      ) : (
        <Section
          headingId="discovery-list"
          title={viewLabels[view]}
          description={result.data.items.length > 0 ? 'زمان‌ها به وقت تهران هستند.' : undefined}
        >
          {view === 'aggregations' && result.data.items.length > 0 ? (
            <p className="text-sm text-content-muted">
              پس از پایان مهلت، ثبت وضعیت نهایی پنجره ممکن است کمی زمان ببرد. برای وضعیت تازه صفحه
              را دوباره بارگذاری کنید.
            </p>
          ) : null}
          {result.data.items.length === 0 ? (
            <EmptyState
              title="موردی در این صفحه نیست"
              description={
                result.data.nextCursor
                  ? 'ممکن است در صفحه بعد مواردی وجود داشته باشد.'
                  : cursor
                    ? 'فهرست ممکن است تغییر کرده باشد؛ از ابتدا آن را ببینید.'
                    : status === 'OPEN'
                      ? 'پنجره تجمیع باز برای این سازمان یافت نشد.'
                      : status
                        ? 'استعلامی با این وضعیت یافت نشد.'
                        : emptyDescriptions[view]
              }
            />
          ) : (
            <ul className="flex flex-col gap-3">
              {result.data.items.map((row) => (
                <li
                  key={row.id}
                  className="flex flex-col items-start gap-2 rounded-lg border border-border bg-surface-raised p-3 wrap-anywhere sm:p-4"
                >
                  {'demandCount' in row ? (
                    <>
                      <p>
                        <AggregationLink id={row.id} origin={{ context, ...listOrigin }} />
                      </p>
                      <StatusBadge status={row.status} label={aggregationStatusLabel(row.status)} />
                      <p>
                        کالا <Identifier>{row.productId}</Identifier> · مقدار{' '}
                        {formatCount(row.totalQuantity)} · تعداد نیاز {formatCount(row.demandCount)}
                      </p>
                      <p>
                        آستانه: {formatCount(row.setting.minQuantity)} · شمار تمدیدها:{' '}
                        {formatCount(row.extensionCount)}
                      </p>
                      <p>
                        آغاز پنجره: <ProcurementTime value={row.openedAt} />
                      </p>
                      <p>
                        پایان پنجره: <ProcurementTime value={row.closesAt} />
                      </p>
                      <AggregationShortfall
                        row={row}
                        at={at}
                        buyer={views.includes('buyer')}
                        context={context}
                      />
                      {views.includes('buyer') && row.rfqId ? (
                        <IssuedRfqLink id={row.rfqId} context={context} listOrigin={listOrigin} />
                      ) : null}
                    </>
                  ) : (
                    <>
                      <Link
                        className="font-medium underline"
                        prefetch={view === 'supplier' ? false : undefined}
                        href={rfqHref(context, row.id, view === 'supplier' ? 'SUPPLIER' : 'BUYER', {
                          ...rfqOrigin,
                          history,
                        })}
                      >
                        استعلام <Identifier>{row.id}</Identifier>
                      </Link>
                      <StatusBadge status={row.status} label={rfqLabel(row.status)} />
                      <p>
                        کالا <Identifier>{row.productId}</Identifier> · مقدار{' '}
                        {formatCount(row.totalQuantity)}
                      </p>
                      <p>
                        مهلت پیشنهاد: <ProcurementTime value={row.quotationClosingAt} />
                      </p>
                      {view === 'supplier' && quotationCsrf ? (
                        <QuotationStatusCheck
                          key={`${context}:${row.id}`}
                          rfqId={row.id}
                          context={context}
                          origin={rfqOrigin}
                          csrfToken={quotationCsrf}
                        />
                      ) : null}
                      {view === 'buyer' && views.includes('aggregations') && row.aggregationId ? (
                        <AggregationLink id={row.aggregationId} />
                      ) : null}
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          {previous || result.data.nextCursor ? (
            <nav aria-label="صفحه‌های فهرست" className="mt-4 flex flex-wrap gap-2">
              {previous ? (
                <ButtonLink
                  tone="secondary"
                  href={discoveryHref(context, view, previous.cursor, status, previous.history)}
                >
                  صفحه قبل
                </ButtonLink>
              ) : null}
              {result.data.nextCursor ? (
                <ButtonLink
                  tone="secondary"
                  href={discoveryHref(
                    context,
                    view,
                    result.data.nextCursor,
                    status,
                    pagination?.nextHistory,
                  )}
                >
                  صفحه بعد
                </ButtonLink>
              ) : null}
            </nav>
          ) : null}
        </Section>
      )}
      {cursor && canNavigate ? (
        <div>
          <ButtonLink tone="quiet" href={firstPage}>
            از ابتدای فهرست
          </ButtonLink>
        </div>
      ) : null}
    </div>
  );
}
