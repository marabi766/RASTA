import type { ReactElement } from 'react';

import { formatJalaliDateLong, toPersianDigits } from '@/lib/format';
import {
  QUALIFICATION_STATES,
  SUPPLIER_CAPABILITIES,
  qualificationStateLabel,
  supplierCapabilityLabel,
  type QualificationState,
} from '@/lib/supplier-fields';
import type { SupplierReviewQueueResult } from '@/server/supplier-review-queue';
import {
  Alert,
  ButtonLink,
  EmptyState,
  IsolatedText,
  NoAccessState,
  Section,
  StatusBadge,
} from '@/ui';

import {
  reviewNavigation,
  reviewProfileHref,
  reviewsHref,
  type ReviewQuery,
} from './review-navigation';

function stateLabel(state: QualificationState): string {
  return state === 'SUBMITTED' ? 'در انتظار بررسی' : qualificationStateLabel(state);
}

function ReviewFilters({ context, query }: { context: string; query: ReviewQuery }): ReactElement {
  const { state, capability, limit } = query;
  return (
    <div className="flex flex-col gap-3">
      <nav aria-label="وضعیت درخواست" className="flex flex-wrap gap-2">
        {QUALIFICATION_STATES.map((value) => (
          <ButtonLink
            key={value}
            href={reviewsHref(context, { state: value, capability, limit })}
            referrerPolicy="no-referrer"
            tone={state === value ? 'primary' : 'secondary'}
            aria-current={state === value ? 'page' : undefined}
          >
            {stateLabel(value)}
          </ButtonLink>
        ))}
      </nav>
      <nav aria-label="دسته‌ی صلاحیت" className="flex flex-wrap gap-2">
        {[undefined, ...SUPPLIER_CAPABILITIES].map((value) => (
          <ButtonLink
            key={value ?? 'all'}
            href={reviewsHref(context, { state, capability: value, limit })}
            referrerPolicy="no-referrer"
            tone={capability === value ? 'primary' : 'secondary'}
            aria-current={capability === value ? 'page' : undefined}
          >
            {value ? supplierCapabilityLabel(value) : 'همه‌ی دسته‌ها'}
          </ButtonLink>
        ))}
      </nav>
    </div>
  );
}

export function SupplierReviewsScreen({
  context,
  query,
  result,
}: {
  context: string;
  query: ReviewQuery | undefined;
  result: SupplierReviewQueueResult;
}): ReactElement {
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="به صف بررسی صلاحیت‌ها دسترسی ندارید." />;
  }
  if (!query || result.kind === 'INVALID_QUERY') {
    return (
      <Alert tone="warning" className="mt-4">
        <p>این پیوند برای سازمان فعال یا فیلترهای صف معتبر نیست.</p>
        <ButtonLink href={reviewsHref(context)} tone="secondary" referrerPolicy="no-referrer">
          نمایش درخواست‌های در انتظار بررسی
        </ButtonLink>
      </Alert>
    );
  }
  if (result.kind === 'UNAVAILABLE') {
    return (
      <Alert tone="warning" className="mt-4">
        <p>صف بررسی صلاحیت‌ها خوانده نشد. کمی بعد دوباره تلاش کنید.</p>
        <ButtonLink
          href={reviewsHref(context, query)}
          tone="secondary"
          referrerPolicy="no-referrer"
        >
          تلاش دوباره
        </ButtonLink>
      </Alert>
    );
  }

  const { items, hasMore, nextCursor } = result.data;
  const { firstHref, previousHref, nextHref } = reviewNavigation(
    context,
    query,
    hasMore ? nextCursor : null,
  );
  return (
    <div dir="rtl" className="mt-4 flex min-w-0 flex-col gap-4">
      <ReviewFilters context={context} query={query} />
      <Section headingId="supplier-reviews" title={`درخواست‌های ${stateLabel(query.state)}`}>
        {items.length === 0 ? (
          <EmptyState
            title={query.cursor ? 'در این صفحه درخواستی نیست' : 'درخواستی با این فیلترها نیست'}
            description={
              previousHref
                ? 'برای دیدن درخواست‌های پیشین به صفحه‌ی قبل برگردید.'
                : firstHref
                  ? 'برای بررسی دوباره‌ی صف به صفحه‌ی نخست برگردید.'
                  : 'برای دیدن درخواست‌های دیگر، وضعیت یا دسته‌ی صلاحیت را تغییر دهید.'
            }
          />
        ) : (
          <ul className="flex min-w-0 flex-col gap-3">
            {items.map((item, index) => (
              <li
                key={item.id}
                className="flex min-w-0 flex-col gap-3 rounded-lg border border-border bg-surface-raised p-4 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="min-w-0 wrap-anywhere">
                  <h3 className="font-bold">
                    <IsolatedText>{item.supplierDisplayName}</IsolatedText>
                  </h3>
                  <p className="mt-1 text-sm">
                    {supplierCapabilityLabel(item.capability)} · تاریخ ارسال{' '}
                    <time dateTime={item.submittedAt}>
                      {formatJalaliDateLong(item.submittedAt)}
                    </time>
                  </p>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
                    <StatusBadge status={item.state} label={stateLabel(item.state)} />
                    {item.state === 'APPROVED' ? (
                      <span>{item.current ? 'در حال حاضر معتبر' : 'در حال حاضر معتبر نیست'}</span>
                    ) : null}
                  </div>
                </div>
                <ButtonLink
                  className="shrink-0"
                  href={reviewProfileHref(context, item.supplierId, {
                    ...query,
                    fromReview: item.id,
                  })}
                  tone="secondary"
                  referrerPolicy="no-referrer"
                >
                  مشاهده‌ی درخواست
                  <span className="sr-only">
                    {' '}
                    ردیف {toPersianDigits(String(index + 1))}،{' '}
                    <IsolatedText>{item.supplierDisplayName}</IsolatedText>،{' '}
                    {supplierCapabilityLabel(item.capability)}
                  </span>
                </ButtonLink>
              </li>
            ))}
          </ul>
        )}
        {firstHref || nextHref ? (
          <nav aria-label="صفحه‌های صف بررسی" className="mt-4 flex flex-wrap gap-2">
            {firstHref ? (
              <ButtonLink href={firstHref} tone="secondary" referrerPolicy="no-referrer">
                صفحه‌ی نخست
              </ButtonLink>
            ) : null}
            {previousHref ? (
              <ButtonLink href={previousHref} tone="secondary" referrerPolicy="no-referrer">
                صفحه‌ی قبل
              </ButtonLink>
            ) : null}
            {nextHref ? (
              <ButtonLink href={nextHref} tone="secondary" referrerPolicy="no-referrer">
                صفحه‌ی بعد
              </ButtonLink>
            ) : null}
          </nav>
        ) : null}
      </Section>
    </div>
  );
}
