import Link from 'next/link';
import { demandStatusLabel } from '@/lib/labels';
import { contextHref } from '@/lib/page-context';
import type { DemandPage, ReadResult } from '@/server/demands';
import { ButtonLink, EmptyState, Identifier, NoAccessState, Section, StatusBadge } from '@/ui';
import { formatCount } from '../../../ProcurementFacts';
import { ProcurementReadError } from '../../../ProcurementReadError';

export function Contributions({
  aggregationId,
  context,
  result,
  hasCursor,
}: {
  aggregationId: string;
  context: string;
  result: ReadResult<DemandPage> | null;
  hasCursor: boolean;
}): React.JSX.Element {
  const path = `/procurement/discovery/aggregations/${encodeURIComponent(aggregationId)}#contributions`;
  const href = (cursor?: string): string =>
    contextHref(context, path, { contributions: '1', cursor });
  if (!result) {
    return (
      <div className="mt-4">
        <ButtonLink tone="secondary" href={href()}>
          مشاهده نیازهای این تجمیع
        </ButtonLink>
      </div>
    );
  }
  if (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND') {
    return <NoAccessState description="نیازهای این تجمیع در دسترس شما نیست." />;
  }
  if (result.kind !== 'OK') {
    return (
      <ProcurementReadError
        description="فهرست نیازهای این تجمیع خوانده نشد."
        correlationId={result.correlationId}
      />
    );
  }
  const { items, nextCursor } = result.data;
  return (
    <Section
      headingId="contributions"
      title="نیازهای این تجمیع"
      description="نیازهای پس‌گرفته‌شده در این فهرست و جمع مقدار محاسبه نمی‌شوند."
    >
      {items.length > 0 ? (
        <ul className="space-y-2">
          {items.map((demand) => (
            <li
              key={demand.id}
              className="flex flex-wrap items-baseline justify-between gap-2 rounded-lg border border-border bg-surface-raised p-4 wrap-anywhere"
            >
              <Link
                className="font-medium underline"
                href={`/procurement/demands/${encodeURIComponent(demand.id)}`}
              >
                نیاز <Identifier>{demand.id}</Identifier>
              </Link>
              <span>مقدار {formatCount(demand.quantity)}</span>
              <StatusBadge status={demand.status} label={demandStatusLabel(demand.status)} />
            </li>
          ))}
        </ul>
      ) : nextCursor ? (
        <p>در این صفحه نیازی نمایش داده نمی‌شود. صفحه بعد را بررسی کنید.</p>
      ) : (
        <EmptyState title="در این صفحه نیازی برای نمایش نیست" />
      )}
      {(hasCursor || nextCursor) && (
        <nav className="mt-4 flex flex-wrap gap-3" aria-label="صفحه‌بندی نیازهای این تجمیع">
          {hasCursor && (
            <ButtonLink tone="quiet" href={href()}>
              صفحه اول نیازها
            </ButtonLink>
          )}
          {nextCursor && (
            <ButtonLink tone="secondary" href={href(nextCursor)}>
              صفحه بعد نیازها
            </ButtonLink>
          )}
        </nav>
      )}
    </Section>
  );
}
