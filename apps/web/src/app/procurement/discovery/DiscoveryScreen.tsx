import { ownText } from '@/lib/own-key';
import type { DiscoveryView as View } from '@/server/rfq-navigation';
import Link from 'next/link';
import { AggregationLink, rfqHref } from '../ProcurementLinks';
import { ButtonLink, EmptyState, Identifier, NoAccessState, Section, StatusBadge } from '@/ui';
import { formatCount, ProcurementTime } from '../ProcurementFacts';
import { ProcurementReadError } from '../ProcurementReadError';
import { aggregationStatusLabel } from '@/lib/labels';
import { contextHref } from '@/lib/page-context';
import type { ReadResult } from '@/server/assets';
import type { AggregationDiscoveryPage } from '@/server/aggregations';
import type { RfqDiscoveryPage } from '@/server/rfqs';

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

export function discoveryHref(context: string, view: View, cursor?: string): string {
  return contextHref(context, '/procurement/discovery', { view, cursor });
}
const rfqLabels: Record<string, string> = {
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
export function DiscoveryScreen({
  views,
  view,
  context,
  cursor,
  result,
}: {
  views: readonly View[];
  view: View;
  context: string;
  cursor?: string;
  result: ReadResult<AggregationDiscoveryPage | RfqDiscoveryPage>;
}): React.JSX.Element {
  if (
    !views.includes(view) ||
    (result.kind === 'OK' &&
      result.data.items.some((row) => 'demandCount' in row !== (view === 'aggregations')))
  )
    return <NoAccessState description="این فهرست در دسترس نیست." />;
  return (
    <div className="flex flex-col gap-4">
      <nav aria-label="بخش تدارکات" className="flex flex-wrap gap-2">
        {views.map((key) => (
          <Link
            className="rounded-md border border-border px-3 py-2 aria-[current=page]:bg-surface-sunken aria-[current=page]:font-bold aria-[current=page]:underline aria-[current=page]:underline-offset-4"
            aria-current={view === key ? 'page' : undefined}
            key={key}
            href={discoveryHref(context, key)}
          >
            {viewLabels[key]}
          </Link>
        ))}
      </nav>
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
                        <AggregationLink id={row.id} />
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
                      {views.includes('buyer') && row.rfqId ? (
                        <Link className="underline" href={rfqHref(context, row.rfqId, 'BUYER')}>
                          مشاهده استعلام <Identifier>{row.rfqId}</Identifier>
                        </Link>
                      ) : null}
                    </>
                  ) : (
                    <>
                      <Link
                        className="font-medium underline"
                        href={rfqHref(context, row.id, view === 'supplier' ? 'SUPPLIER' : 'BUYER')}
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
                      {view === 'buyer' && views.includes('aggregations') && row.aggregationId ? (
                        <AggregationLink id={row.aggregationId} />
                      ) : null}
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
          {result.data.nextCursor ? (
            <div className="mt-4">
              <ButtonLink
                tone="secondary"
                href={discoveryHref(context, view, result.data.nextCursor)}
              >
                صفحه بعد
              </ButtonLink>
            </div>
          ) : null}
        </Section>
      )}
      {cursor && result.kind !== 'FORBIDDEN' && result.kind !== 'NOT_FOUND' ? (
        <div>
          <ButtonLink tone="quiet" href={discoveryHref(context, view)}>
            از ابتدای فهرست
          </ButtonLink>
        </div>
      ) : null}
    </div>
  );
}
