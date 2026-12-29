import Link from 'next/link';
import type { ReactNode } from 'react';

import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  Section,
  StatusBadge,
} from '@/ui';
import { DEMAND_STATUSES, type DemandStatus } from '@/lib/demand-commands';
import { formatJalaliDateTime, toPersianDigits } from '@/lib/format';
import { demandStatusLabel } from '@/lib/labels';
import { contextHref, type InContext } from '@/lib/page-context';
import type { DemandListNavigation } from '@/server/demand-list-navigation';
import type { DemandPage, DemandRecord, ReadResult } from '@/server/demands';
import type { DiscoveryPagination } from '@/server/rfq-discovery-history';
import { formatCount } from '../ProcurementFacts';

const DEMANDS_PATH = '/procurement/demands';
const RETRYABLE_READ_STATUSES = new Set([408, 429]);
const SERVER_ERROR_MIN = 500;
const SERVER_ERROR_MAX = 599;

/**
 * The organization's demands (`/procurement/demands`), newest first. A pure
 * function of what the server read, like `SuppliersScreen`; the filter and the
 * cursor history live in the URL.
 *
 * An empty page is "none" only when it is the end of the list: a page that came
 * back empty with a `nextCursor`, after `DEMAND_LIST_MAX_PAGES` were followed,
 * says that more may exist and links on (checklist D 8). Nothing here counts a
 * total: the count shown is of this page.
 */

export interface DemandsScreenProps {
  readonly result: ReadResult<DemandPage>;
  readonly query: InContext<DemandListNavigation>;
  readonly pagination?: DiscoveryPagination;
  /** The create form with its notices, when the page found the person may submit. */
  readonly create?: ReactNode;
}

export function demandsHref(
  query: InContext<DemandListNavigation>,
  changes: Partial<DemandListNavigation> = {},
): string {
  return demandNavigationHref(DEMANDS_PATH, { ...query, ...changes });
}

function demandNavigationHref(
  path: string,
  { context, status, cursor, history }: InContext<DemandListNavigation>,
): string {
  return status || cursor ? contextHref(context, path, { status, cursor, history }) : path;
}

function StatusFilter({ query }: { query: InContext<DemandListNavigation> }) {
  const items: readonly (DemandStatus | undefined)[] = [undefined, ...DEMAND_STATUSES];
  return (
    <nav aria-label="وضعیت نیاز" className="flex flex-wrap gap-2">
      {items.map((status) => (
        <Link
          key={status ?? 'ALL'}
          href={demandsHref(query, { status, cursor: undefined, history: undefined })}
          aria-current={status === query.status ? 'page' : undefined}
          className={
            status === query.status
              ? 'rounded-md border border-border-strong bg-surface-raised px-3 py-2 text-sm font-medium'
              : 'rounded-md border border-border px-3 py-2 text-sm text-content-muted'
          }
        >
          {status ? demandStatusLabel(status) : 'همه وضعیت‌ها'}
        </Link>
      ))}
    </nav>
  );
}

function DemandRow({
  demand,
  query,
}: {
  demand: DemandRecord;
  query: InContext<DemandListNavigation>;
}): React.JSX.Element {
  return (
    <li className="rounded-lg border border-border bg-surface-raised p-4 wrap-anywhere">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <Link
          href={demandNavigationHref(`${DEMANDS_PATH}/${encodeURIComponent(demand.id)}`, query)}
          className="font-medium underline"
        >
          نیاز <Identifier>{demand.id}</Identifier>
        </Link>
        <StatusBadge status={demand.status} label={demandStatusLabel(demand.status)} />
      </div>
      <p className="mt-2 text-sm">
        کالا <Identifier>{demand.productId}</Identifier> · مقدار {formatCount(demand.quantity)}
      </p>
      {demand.note ? <p className="mt-2 text-sm text-content-muted">{demand.note}</p> : null}
      <p className="mt-1 text-sm text-content-muted">
        ثبت در {formatJalaliDateTime(demand.submittedAt)}
      </p>
    </li>
  );
}

export function DemandsScreen({
  result,
  query,
  pagination,
  create = null,
}: DemandsScreenProps): React.JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      {create ? (
        <Section headingId="demand-create" title="ثبت نیاز تازه">
          {create}
        </Section>
      ) : null}
      <StatusFilter query={query} />
      <DemandsBody result={result} query={query} pagination={pagination} />
    </div>
  );
}

function DemandsBody({
  result,
  query,
  pagination,
}: Pick<DemandsScreenProps, 'result' | 'query' | 'pagination'>) {
  if (result.kind === 'FORBIDDEN') {
    // A refusal is not an empty list: whether any demand exists is unknown here.
    return <NoAccessState description="نیازهای این سازمان برای نقش شما در دسترس نیست." />;
  }
  if (result.kind === 'NOT_FOUND') {
    return (
      <EmptyState title="نیازی نمایش داده نمی‌شود" description="این نشست سازمان فعالی ندارد." />
    );
  }
  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    // UNAVAILABLE also covers an expired session or a rejected cursor.
    const canRetry =
      result.kind === 'UNAVAILABLE' &&
      (RETRYABLE_READ_STATUSES.has(result.status) ||
        (result.status >= SERVER_ERROR_MIN && result.status <= SERVER_ERROR_MAX));
    return (
      <div className="flex flex-col items-center gap-3">
        <ErrorState
          className="w-full wrap-anywhere"
          description={
            canRetry
              ? 'فهرست نیازها خوانده نشد. کمی بعد دوباره تلاش کنید.'
              : 'فهرست نیازها خوانده نشد.'
          }
          correlationId={result.correlationId}
        />
        {canRetry && (
          <ButtonLink href={demandsHref(query)} tone="secondary">
            تلاش دوباره برای خواندن فهرست نیازها
          </ButtonLink>
        )}
      </div>
    );
  }

  const page = result.data;
  const previous = pagination?.previous;
  return (
    <Section headingId="demands" title="نیازهای سازمان">
      {page.items.length > 0 ? (
        <>
          <p className="mb-3 text-sm text-content-muted">
            {toPersianDigits(String(page.items.length))} نیاز در این صفحه
          </p>
          <ul className="flex flex-col gap-3">
            {page.items.map((demand) => (
              <DemandRow key={demand.id} demand={demand} query={query} />
            ))}
          </ul>
        </>
      ) : page.nextCursor ? (
        <EmptyState
          title="در صفحه‌های خوانده‌شده نیازی نبود"
          description="ممکن است در صفحه‌های بعد نیازی باشد؛ برای دیدن آن‌ها صفحه بعد را باز کنید."
        />
      ) : (
        <EmptyState
          title="نیازی نیست"
          description={
            query.cursor
              ? previous
                ? 'در این صفحه نیازی نیست. می‌توانید به صفحه قبل برگردید.'
                : 'در این صفحه نیازی نیست. فهرست را از ابتدا ببینید.'
              : query.status
                ? 'نیازی با این وضعیت ثبت نشده است.'
                : 'هنوز نیازی برای این سازمان ثبت نشده است.'
          }
        />
      )}

      {previous || query.cursor || page.nextCursor ? (
        <nav aria-label="صفحه‌های فهرست" className="mt-4 flex flex-wrap gap-2">
          {previous ? (
            <ButtonLink
              href={demandsHref(query, { cursor: previous.cursor, history: previous.history })}
              tone="secondary"
            >
              صفحه قبل
            </ButtonLink>
          ) : query.cursor ? (
            <ButtonLink
              href={demandsHref(query, { cursor: undefined, history: undefined })}
              tone="secondary"
            >
              از ابتدای فهرست
            </ButtonLink>
          ) : null}
          {page.nextCursor ? (
            <ButtonLink
              href={demandsHref(query, {
                cursor: page.nextCursor,
                history: pagination?.nextHistory,
              })}
              tone="secondary"
            >
              صفحه بعد
            </ButtonLink>
          ) : null}
        </nav>
      ) : null}
    </Section>
  );
}
