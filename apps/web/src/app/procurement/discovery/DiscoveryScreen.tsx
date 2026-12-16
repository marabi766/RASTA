import { ownText } from '@/lib/own-key';
import type { DiscoveryView as View } from '@/server/rfq-navigation';
import Link from 'next/link';
import { AggregationLink, rfqHref } from '../ProcurementLinks';
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  Section,
  StatusBadge,
} from '@/ui';
import { ProcurementTime } from '../ProcurementFacts';
import { toPersianDigits } from '@/lib/format';
import { aggregationStatusLabel } from '@/lib/labels';
import { contextHref } from '@/lib/page-context';
import type { ReadResult } from '@/server/assets';
import type { AggregationDiscoveryPage } from '@/server/aggregations';
import type { RfqDiscoveryPage } from '@/server/rfqs';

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
  view,
  context,
  cursor,
  result,
}: {
  view: View;
  context: string;
  cursor?: string;
  result: ReadResult<AggregationDiscoveryPage | RfqDiscoveryPage>;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <nav aria-label="بخش تدارکات" className="flex flex-wrap gap-2">
        {(
          [
            ['aggregations', 'خریدهای تجمیعی'],
            ['buyer', 'استعلام‌های سازمان'],
            ['supplier', 'دعوت‌های تأمین‌کننده'],
          ] as const
        ).map(([key, label]) => (
          <Link
            className="rounded-md border border-border px-3 py-2"
            aria-current={view === key ? 'page' : undefined}
            key={key}
            href={discoveryHref(context, key)}
          >
            {label}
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
        <ErrorState
          description="فهرست خوانده نشد. صفحه را دوباره بارگذاری کنید."
          correlationId={result.correlationId}
        />
      ) : (
        <Section
          headingId="discovery-list"
          title={view === 'aggregations' ? 'خریدهای تجمیعی' : 'استعلام‌ها'}
        >
          {view === 'aggregations' ? (
            <p className="mb-3 text-sm text-content-muted">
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
                    : 'در این فهرست موردی یافت نشد.'
              }
            />
          ) : (
            <ul className="flex flex-col gap-3">
              {result.data.items.map((row) => (
                <li key={row.id} className="rounded-lg border border-border bg-surface-raised p-4">
                  {'demandCount' in row ? (
                    <>
                      <p>
                        <AggregationLink id={row.id} />
                      </p>
                      <StatusBadge status={row.status} label={aggregationStatusLabel(row.status)} />
                      <p>
                        کالا <Identifier>{row.productId}</Identifier> · مقدار{' '}
                        {toPersianDigits(String(row.totalQuantity))} · تعداد نیاز{' '}
                        {toPersianDigits(String(row.demandCount))}
                      </p>
                      <p>
                        آستانه: {toPersianDigits(String(row.setting.minQuantity))} · شمار تمدیدها:{' '}
                        {toPersianDigits(String(row.extensionCount))}
                      </p>
                      <p>
                        آغاز پنجره: <ProcurementTime value={row.openedAt} />
                      </p>
                      <p>
                        پایان پنجره: <ProcurementTime value={row.closesAt} />
                      </p>
                      {row.rfqId ? (
                        <Link className="underline" href={rfqHref(context, row.rfqId, 'BUYER')}>
                          مشاهده استعلام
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
                        {toPersianDigits(String(row.totalQuantity))}
                      </p>
                      <p>
                        مهلت پیشنهاد: <ProcurementTime value={row.quotationClosingAt} />
                      </p>
                      {view === 'buyer' ? <AggregationLink id={row.aggregationId} /> : null}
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
