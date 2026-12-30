import { Label } from '@radix-ui/react-label';
import { notFound, redirect } from 'next/navigation';
import { ContextField } from '@/app/ContextField';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { formatJalaliDateTime, jalaliOfCalendarDay, toPersianDigits } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { pageContext, pageHref, pageParamsWithContext } from '@/server/page-context';
import {
  EXPANDED_GRANT_LIMIT,
  EXPANDED_PARTICIPATION_LIMIT,
  ISSUANCE_OUTCOME_LIMIT,
  PURCHASE_DETAIL_LIMIT,
  PURCHASE_EVALUATION_LIMIT,
  PURCHASE_HISTORY,
  type IssuanceHistory,
  type IssuanceNavigation,
  type OutstandingStatus,
  type PurchaseComparison,
  type PurchaseDiscrepancy,
  type PurchaseGroup,
  type ReversalReview,
  RECENT_GRANT_LIMIT,
  RECENT_PARTICIPATION_LIMIT,
  comparisonRange,
  fetchMyIssuance,
  fetchMyParticipation,
  fetchMyRecognition,
  fetchMyRewards,
  issuanceNavigation,
  issuanceRefresh,
  isIssuanceVisible,
  isOutstandingStatus,
  isPurchaseDiscrepancy,
  lookupIssuance,
  purchaseDiscrepancies,
  purchaseReversalLookupEnabled,
  purchaseStatementsEnabled,
  readPurchaseEvaluation,
  readPurchaseHistoryResume,
  readPurchaseReturn,
  rewardsEnabled,
  signPurchaseReturn,
  startPendingRefunds,
  startPostedRefunds,
  startUnpostedRefunds,
} from '@/server/rewards';
import { canReadRewardRules, fetchPurchasePostingAvailability } from '@/server/rewards-rules';
import type { WebSession } from '@/server/session';
import { actingScope, sessionOrganization } from '@/server/session-organization';
import { mintSubmissionId } from '@/server/submission';
import {
  AppShell,
  Button,
  ButtonLink,
  controlClassName,
  JalaliDateInput,
  EmptyState,
  ErrorState,
  PageHeader,
  Section,
  TopBar,
} from '@/ui';
import { GrantFacts } from './GrantFacts';
import { IssuanceLookup } from './IssuanceLookup';
import { IssuanceRevocations } from './IssuanceRevocations';
import { IssuanceFilters, IssuancePoints, IssuanceSubtotal } from './IssuancePoints';
import { IssuanceRefresh, IssuanceRowAction, IssuanceSelection } from './IssuanceRefresh';
import {
  PurchaseReversalLookup,
  ReviewedPurchaseReceipt,
  ReviewedPurchases,
  type ReviewedReceiptsRequest,
} from './ReviewedPurchases';
import {
  PendingRefunds,
  PostedRefunds,
  PurchaseReversalLookups,
  UnpostedRefunds,
} from './UnpostedRefunds';
import { PurchaseHistory as PersonalPurchaseHistory } from './PurchaseHistory';
import { PurchaseEvaluations } from './PurchaseEvaluations';
import { PurchaseGrantChoice, PurchaseGrantDetails } from './PurchaseGrantDetails';
import { points, PurchasePointsOverview, PurchaseTotals } from './PurchasePointsOverview';
import { PurchaseDetailLookup, PurchaseLookup } from './PurchaseLookup';
import { findPurchasePoints, purchaseHistoryAction } from './actions';

export const dynamic = 'force-dynamic';

const lookupMessages = new Map([
  ['invalid', 'شناسهٔ کامل سفارش را با حروف بزرگ لاتین و ارقام انگلیسی وارد کنید.'],
  ['missing', 'برای این شناسه در سابقهٔ خریدهای شما امتیازی پیدا نشد.'],
  ['stale', 'فرم جست‌وجو معتبر نیست. دوباره تلاش کنید.'],
  ['unavailable', 'جست‌وجوی امتیاز خرید انجام نشد. کمی بعد دوباره تلاش کنید.'],
]);

const activity = {
  USAGE_RECORDED: 'ثبت کارکرد',
  MAINTENANCE_COMPLETED: 'تکمیل تعمیر و نگهداری',
};
const grantLabel = { ...activity, ORDER_COMPLETED: 'امتیاز خرید' };
const reversalLabels = {
  PENDING: 'درخواست برگشت در دست بررسی است.',
  REJECTED: 'درخواست برگشت رد شده است.',
  PARTIALLY_APPLIED: 'برگشت بخشی از مبلغ تسویه ثبت شده است.',
  APPLIED: 'برگشت کل مبلغ تسویه ثبت شده است.',
};
const invalidHistoryLink = 'پیوند سابقه امتیازها معتبر نیست';
const oldestRecheckFormId = 'oldest-outstanding-recheck';
const discrepancyLabels = {
  points: {
    show: 'فقط خریدهای دارای مغایرت امتیاز',
    clear: 'حذف فیلتر مغایرت امتیاز',
    total: 'امتیاز خریدهای دارای مغایرت',
    description:
      'فقط خریدهایی نمایش داده می‌شوند که امتیاز ثبت‌شدهٔ دست‌کم یک پاداش با مقدار رزروشده تفاوت دارد.',
  },
  shortfall: {
    show: 'فقط خریدهای دارای کسری امتیاز',
    clear: 'حذف فیلتر کسری امتیاز',
    total: 'امتیاز خریدهای دارای کسری امتیاز',
    description:
      'در هر خرید، امتیاز ثبت‌شدهٔ دست‌کم یک پاداش کمتر از مقدار رزروشده برای همان پاداش است.',
  },
  excess: {
    show: 'فقط خریدهای دارای مازاد امتیاز',
    clear: 'حذف فیلتر مازاد امتیاز',
    total: 'امتیاز خریدهای دارای مازاد امتیاز',
    description:
      'در هر خرید، امتیاز ثبت‌شدهٔ دست‌کم یک پاداش بیشتر از مقدار رزروشده برای همان پاداش است.',
  },
  evaluation: {
    show: 'فقط خریدهای دارای پاداش خارج از قواعد ارزیابی',
    clear: 'حذف فیلتر پاداش خارج از ارزیابی',
    total: 'امتیاز خریدهای دارای پاداش خارج از ارزیابی',
    description:
      'در هر خرید دست‌کم یک پاداش خارج از قواعد ارزیابی اولیه ثبت شده است. خریدهایی که وضعیت تطبیق آن‌ها نامشخص است نمایش داده نمی‌شوند.',
  },
} satisfies Record<PurchaseDiscrepancy, Record<'show' | 'clear' | 'total' | 'description', string>>;
const grantFilterLabels = {
  unmatched: 'فقط پاداش‌های خارج از قواعد ارزیابی اولیه',
  excess: 'فقط پاداش‌های دارای مازاد امتیاز',
  shortfall: 'فقط پاداش‌های دارای کسری امتیاز',
  incomplete: 'فقط پاداش‌های با مقدار رزرو نامشخص',
};
type GrantFilter = keyof typeof grantFilterLabels;

function isGrantFilter(value: unknown): value is GrantFilter {
  return typeof value === 'string' && Object.hasOwn(grantFilterLabels, value);
}

const summaryOrderLimit = 1;
const millisecondsPerDay = 86_400_000;

function periodLabel(from: string, through: string): string {
  // Count inclusive calendar days, independent of changes in Tehran's UTC offset.
  const days = (Date.parse(through) - Date.parse(from)) / millisecondsPerDay + 1;
  const day = (value: string): string => jalaliOfCalendarDay(value) ?? toPersianDigits(value);
  return `${day(from)} تا ${day(through)} (${points(days)} روز)`;
}

function RuleSubtotals({
  rows,
  ruleHref,
  period,
}: {
  rows: readonly { ruleToken: string; grossPoints: number; grantCount: number }[];
  ruleHref: (token: string) => string;
  period?: 'اول' | 'دوم';
}): React.JSX.Element | null {
  if (!rows.length) {
    return period ? (
      <p className="text-sm text-content-muted">
        در بازهٔ {period} پاداشی با این فیلترها ثبت نشده است.
      </p>
    ) : null;
  }
  const Heading = period ? 'h5' : 'h3';
  const suffix = period ? ` در بازهٔ ${period}` : '';
  return (
    <>
      <Heading className="mt-4 font-semibold">
        امتیاز ناخالص و تعداد پاداش به تفکیک قاعده{suffix}
      </Heading>
      <p className="mt-1 text-sm text-content-muted">
        شمارهٔ هر قاعده رتبهٔ آن بر اساس مجموع امتیاز در همین فهرست است.
      </p>
      <dl className="mt-2 divide-y divide-border">
        {rows.map(({ grossPoints, grantCount, ruleToken }, index) => (
          <div key={ruleToken} className="flex flex-wrap items-center justify-between gap-2 py-2">
            <dt className="font-medium">{`قاعدهٔ ${points(index + 1)}`}</dt>
            <dd className="flex flex-wrap items-center gap-x-4 tabular-nums">
              <strong>{`${points(grossPoints)} امتیاز`}</strong>
              <span className="text-content-muted">{`${points(grantCount)} پاداش`}</span>
              <ButtonLink
                tone="quiet"
                href={ruleHref(ruleToken)}
              >{`نمایش خریدهای قاعدهٔ ${points(index + 1)}${suffix}`}</ButtonLink>
            </dd>
          </div>
        ))}
      </dl>
    </>
  );
}

interface GrantView {
  visible: PurchaseGroup['grants'];
  active?: GrantFilter;
  href: (filter?: GrantFilter) => string;
  unmatchedPoints: number;
  postedWithoutAmount: number;
  mismatchesWithoutAmount: number;
  matched: number;
  compared: number;
  excess: number;
  shortfall: number;
}

function purchaseGrantView(
  grants: PurchaseGroup['grants'],
  filter: GrantFilter | undefined,
  href: GrantView['href'],
): GrantView {
  const selected: PurchaseGroup['grants'] = [];
  let unmatchedPoints = 0;
  let postedWithoutAmount = 0;
  let mismatchesWithoutAmount = 0;
  let matched = 0;
  let compared = 0;
  let excess = 0;
  let shortfall = 0;
  for (const grant of grants) {
    if (grant.matchesEvaluation === false) {
      if (filter === 'unmatched') selected.push(grant);
      unmatchedPoints += grant.points;
    }
    if (grant.matchesEvaluation !== true) continue;
    matched++;
    if (grant.reservedPoints === undefined) {
      if (filter === 'incomplete') selected.push(grant);
      postedWithoutAmount += grant.points;
      if (grant.matchesReservationPoints === false) mismatchesWithoutAmount++;
      continue;
    }
    compared++;
    const difference = grant.points - grant.reservedPoints;
    if (difference > 0) {
      if (filter === 'excess') selected.push(grant);
      excess += difference;
    } else if (difference < 0) {
      if (filter === 'shortfall') selected.push(grant);
      shortfall -= difference;
    }
  }

  // Stale filters and legacy replies must leave the complete detail accessible.
  const active = selected.length ? filter : undefined;
  return {
    visible: active ? selected : grants,
    active,
    href,
    unmatchedPoints,
    postedWithoutAmount,
    mismatchesWithoutAmount,
    matched,
    compared,
    excess,
    shortfall,
  };
}

function ReservationTotals({ view }: { view: GrantView }): React.JSX.Element | null {
  const { matched, compared } = view;
  if (!matched) return null;
  if (!compared) {
    return (
      <p className="mt-3 text-sm text-content-muted">
        مازاد و کسری امتیاز نامشخص است چون مقدار رزرو در دسترس نیست.
      </p>
    );
  }
  return (
    <div className="mt-3 space-y-1 text-sm">
      <p>مقایسه با رزرو برای پاداش‌های مطابق با قواعد ارزیابی اولیهٔ این خرید</p>
      {compared < matched && (
        <p className="font-medium">
          جمع‌ها ناقص‌اند. مقدار رزرو فقط برای {points(compared)} از {points(matched)} پاداش مشخص
          است.
        </p>
      )}
      <dl className="flex flex-wrap gap-x-6 gap-y-1 tabular-nums">
        {(['excess', 'shortfall'] as const).map((direction) => (
          <div key={direction}>
            <dt className="text-xs text-content-muted">
              {direction === 'excess' ? 'جمع امتیاز مازاد' : 'جمع کسری امتیاز'}
            </dt>
            <dd>{points(view[direction])} امتیاز</dd>
            {view[direction] > 0 && view.active !== direction && (
              <dd>
                <ButtonLink tone="quiet" href={view.href(direction)}>
                  {grantFilterLabels[direction]}
                </ButtonLink>
              </dd>
            )}
          </div>
        ))}
      </dl>
    </div>
  );
}

type ReviewItem = NonNullable<ReversalReview['evidence']>[number];
type PageReview = ReversalReview & { receipts?: ReviewedReceiptsRequest };

function reversalChange(current?: ReviewItem, prior?: ReviewItem): 'changed' | 'same' | 'unknown' {
  if (typeof current !== 'object' || typeof prior !== 'object') return 'unknown';
  return prior.status !== current.status || prior.hasPendingCase !== current.hasPendingCase
    ? 'changed'
    : 'same';
}

function PurchaseList({
  review,
  context,
  refreshFields,
  groups,
  children,
  href,
}: {
  review: PageReview | undefined;
  context: string;
  refreshFields: React.ReactNode;
  groups: PurchaseGroup[];
  children: React.ReactElement[];
  href: (token?: string) => string;
}): React.JSX.Element {
  const count = children.length;
  if (!review?.evidence)
    return (
      <>
        {review && (
          <div className="mb-3 flex flex-wrap items-center gap-2 text-sm text-content-muted">
            <ButtonLink tone="secondary" href={href(review.token)}>
              بررسی برگشت تسویهٔ خریدهای این صفحه
            </ButtonLink>
            {review.size < count && (
              <span>
                هر بار تا {points(review.size)} خرید از {points(count)} خرید این صفحه
              </span>
            )}
          </div>
        )}
        <ol className="space-y-3">{children}</ol>
      </>
    );

  const { start, size, token, previous, next, evidence, priorEvidence } = review;
  // Detail reads can include grants outside this page. Only sum the displayed purchase rows.
  const summary = (rows: PurchaseGroup[]): string => {
    const gross = rows.reduce((sum, row) => sum + row.subtotal, 0);
    return `${points(rows.length)} خرید متمایز در فهرست فعلی، ${points(gross)} امتیاز ناخالص`;
  };
  const option = (label: string, matches: (item: ReviewItem, offset: number) => boolean) => {
    const indices = evidence.flatMap((item, offset) =>
      matches(item, offset) ? [start + offset] : [],
    );
    return {
      label: `${label} (${points(indices.length)})`,
      indices,
      summary: summary(groups.filter((_, index) => indices.includes(index))),
    };
  };
  return (
    <ReviewedPurchases
      key={review.receipts?.submission ?? review.refreshRef ?? token}
      receipts={review.receipts}
      context={context}
      refreshFields={refreshFields}
      pageSummary={summary(groups)}
      options={[
        ...(priorEvidence
          ? [
              option(
                'وضعیت تغییر کرده',
                (item, offset) => reversalChange(item, priorEvidence[offset]) === 'changed',
              ),
              option(
                'مقایسه ممکن نیست',
                (item, offset) => reversalChange(item, priorEvidence[offset]) === 'unknown',
              ),
            ]
          : []),
        option('در دست بررسی', (item) => typeof item !== 'string' && item.hasPendingCase),
        option(
          'برگشت ثبت‌شده',
          (item) =>
            typeof item !== 'string' &&
            (item.status === 'APPLIED' || item.status === 'PARTIALLY_APPLIED'),
        ),
        option('درخواست ردشده', (item) => typeof item !== 'string' && item.status === 'REJECTED'),
        option('وضعیت گزارش‌نشده', (item) => item === 'MISSING'),
        option('جزئیات در دسترس نیست', (item) => item === 'UNAVAILABLE'),
      ]}
      heading={
        <h3 className="font-medium">
          بررسی برگشت تسویه برای{' '}
          {size === 1
            ? `خرید ${points(start + 1)}`
            : `خریدهای ${points(start + 1)} تا ${points(start + size)}`}{' '}
          از {points(count)} خرید این صفحه
        </h3>
      }
      navigation={
        <div className="flex flex-wrap gap-2">
          {previous && (
            <ButtonLink href={href(previous)} tone="secondary">
              بررسی خریدهای قبلی
            </ButtonLink>
          )}
          {next && (
            <ButtonLink href={href(next)} tone="secondary">
              بررسی خریدهای بعدی
            </ButtonLink>
          )}
          <ButtonLink href={href()} tone="quiet">
            بستن بررسی
          </ButtonLink>
        </div>
      }
    >
      {children}
    </ReviewedPurchases>
  );
}

function ReversalStatus({
  evidence,
  previous,
  explanation = 'این وضعیت به معنی کسر امتیاز نیست.',
}: {
  evidence: ReviewItem | undefined;
  previous?: ReviewItem | undefined;
  explanation?: string;
}): React.JSX.Element {
  if (!evidence && !previous)
    return <p className="mt-2 text-sm text-content-muted">در این نوبت بررسی نشده است.</p>;
  const current = typeof evidence === 'object' ? evidence : undefined;
  const change = reversalChange(current, previous);
  const changed = change === 'changed';
  return (
    <div className="mt-3 space-y-1 rounded-md bg-surface-sunken p-3 text-sm">
      <h4 className="font-medium">وضعیت برگشت تسویه</h4>
      {previous && (
        <p role="status" className="font-medium">
          {previous === 'UNAVAILABLE' && current
            ? 'جزئیات خرید دوباره در دسترس است. مقایسه با بررسی قبلی ممکن نیست.'
            : change === 'unknown'
              ? 'مقایسه با بررسی قبلی ممکن نیست.'
              : changed
                ? 'وضعیت برگشت نسبت به بررسی قبلی تغییر کرده است.'
                : 'وضعیت برگشت نسبت به بررسی قبلی تغییری نکرده است.'}
        </p>
      )}
      {changed && typeof previous === 'object' && (
        <p className="text-content-muted">
          <strong>بررسی قبلی</strong> — {reversalLabels[previous.status]}
          {previous.hasPendingCase &&
            previous.status !== 'PENDING' &&
            ' درخواست دیگری هم در دست بررسی است.'}
        </p>
      )}
      {!current ? (
        <p>
          {evidence === 'UNAVAILABLE'
            ? 'جزئیات این خرید در دسترس نیست.'
            : 'وضعیت برگشت برای این خرید گزارش نشده است.'}
        </p>
      ) : (
        <>
          <p>
            {changed && <strong>بررسی کنونی — </strong>}
            {reversalLabels[current.status]}
          </p>
          {current.hasPendingCase && current.status !== 'PENDING' && (
            <p>درخواست دیگری هم در دست بررسی است.</p>
          )}
          <p className="text-content-muted">{explanation}</p>
        </>
      )}
    </div>
  );
}

function matchedReservations(detail: PurchaseGroup): number | undefined {
  let total = 0;
  for (const grant of detail.grants) {
    if (grant.matchesEvaluation === false) continue;
    if (grant.reservedPoints === undefined) return undefined;
    total += grant.reservedPoints;
  }
  return total > 0 && Number.isSafeInteger(total) ? total : undefined;
}

function historyFields(fields: Record<string, string | string[] | undefined>): React.JSX.Element[] {
  return Object.entries(fields).flatMap(([name, value]) => {
    if (value === undefined) return [];
    return (Array.isArray(value) ? value : [value]).map((entry, position) => (
      <input key={name + position} type="hidden" name={name} value={entry} />
    ));
  });
}

function ComparePurchases({
  comparison: { options, selected },
  groups,
  context,
  filters,
}: {
  comparison: PurchaseComparison;
  groups: PurchaseGroup[];
  context: string;
  filters: Record<string, string | undefined>;
}): React.JSX.Element {
  const columns = selected === 'DUPLICATE' ? undefined : selected;
  const rows = [
    ['جمع ناخالص امتیازهای ثبت‌شده', (detail: PurchaseGroup) => detail.subtotal],
    ['امتیاز رزروشده برای پاداش‌های منطبق', matchedReservations],
    ['امتیاز رزروشده در انتظار ثبت', (detail: PurchaseGroup) => detail.outstandingPoints],
  ] as const;
  return (
    <div id="purchase-comparison" className="mb-4 space-y-3 rounded-lg border border-border p-4">
      <form method="get" action="/rewards#purchase-comparison" className="space-y-3">
        <ContextField context={context} />
        {historyFields(filters)}
        <fieldset className="min-w-0 space-y-2">
          <legend className="font-medium">مقایسهٔ دو خرید</legend>
          <p className="text-sm text-content-muted">
            دو خرید متفاوت از این صفحه انتخاب کنید. فهرست، امتیازهای فیلترشده را نشان می‌دهد. مقایسه
            بر اساس جزئیات کامل هر خرید است.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {['خرید اول', 'خرید دوم'].map((label, position) => {
              const index = columns?.[position]?.index;
              const id = `purchase-choice-${position}`;
              return (
                <label key={label} htmlFor={id} className="min-w-0 space-y-1">
                  <span>{label}</span>
                  <select
                    id={id}
                    name="pair"
                    required
                    className={controlClassName}
                    defaultValue={index === undefined ? '' : options[index]}
                  >
                    <option value="" disabled>
                      انتخاب خرید
                    </option>
                    {options.map((token, i) => {
                      const group = groups[i];
                      const latest = group?.grants[0];
                      return group && latest ? (
                        <option key={token} value={token}>
                          {`خرید ${points(i + 1)} — ${formatJalaliDateTime(latest.grantedAt)} — ${points(group.subtotal)} امتیاز`}
                        </option>
                      ) : null;
                    })}
                  </select>
                </label>
              );
            })}
          </div>
        </fieldset>
        {selected === 'DUPLICATE' && <p role="alert">برای مقایسه دو خرید متفاوت انتخاب کنید.</p>}
        <Button type="submit" tone="secondary">
          مقایسهٔ خریدها
        </Button>
      </form>
      {columns && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-3 text-center font-medium">
            {columns.map(({ index }) => (
              <h3 key={index}>خرید {points(index + 1)}</h3>
            ))}
          </div>
          <dl className="divide-y divide-border text-center text-sm">
            {rows.map(([label, amount]) => (
              <div key={label} className="grid grid-cols-2 gap-2 py-2">
                <dt className="col-span-2 text-content-muted">{label}</dt>
                {columns.map(({ index, detail }) => {
                  const value = detail && amount(detail);
                  return (
                    <dd key={index} className="font-medium tabular-nums">
                      <span className="sr-only">خرید {points(index + 1)}، </span>
                      {value === undefined ? 'نامشخص' : `${points(value)} امتیاز`}
                    </dd>
                  );
                })}
              </div>
            ))}
          </dl>
          <div className="grid grid-cols-2 gap-3">
            {columns.map(({ index, detail }) => (
              <div key={index} className="min-w-0">
                <span className="sr-only">خرید {points(index + 1)}</span>
                <ReversalStatus
                  evidence={detail ? (detail.reversal ?? 'MISSING') : 'UNAVAILABLE'}
                />
                {detail && (
                  <details className="mt-2 rounded-md border border-border px-2 text-sm">
                    <summary className="cursor-pointer py-3 font-medium text-accent-on-surface">
                      پاداش‌های خرید {points(index + 1)} ({points(detail.grants.length)})
                    </summary>
                    <ul className="divide-y divide-border border-t border-border">
                      {detail.grants.map((grant, position) => (
                        <li key={position} className="space-y-1 py-2">
                          <GrantFacts grant={grant} detail />
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            ))}
          </div>
          <p className="text-sm text-content-muted">
            امتیازهای در انتظار ثبت در جمع ناخالص محاسبه نشده‌اند. اگر اطلاعات رزرو کامل نباشد، جمع
            آن نامشخص است.
          </p>
        </div>
      )}
    </div>
  );
}

function PurchaseHistory({
  groups,
  review,
  context,
  refreshFields,
  reviewHref,
  detail,
  grantView,
  ruleFiltered,
  detailHref,
  ruleHref,
}: {
  groups: PurchaseGroup[];
  review: PageReview | undefined;
  context: string;
  refreshFields: React.ReactNode;
  reviewHref: (token?: string) => string;
  detail: boolean;
  grantView?: GrantView;
  ruleFiltered: boolean;
  detailHref: (token: string) => string;
  ruleHref: (token: string) => string;
}): React.JSX.Element {
  return (
    <>
      <p className="mb-3 text-sm text-content-muted">
        {detail
          ? 'امتیازهای در انتظار ثبت در جمع این خرید و موجودی فعلی شما محاسبه نشده‌اند.'
          : ruleFiltered
            ? 'هر خرید یک‌بار نمایش داده می‌شود. فقط امتیاز قاعدهٔ انتخابی برای هر خرید محاسبه شده است.'
            : 'هر خرید یک‌بار نمایش داده می‌شود. جمع هر خرید شامل همهٔ پاداش‌های آن در بازهٔ انتخابی است.'}
      </p>
      <PurchaseList
        review={review}
        groups={groups}
        href={reviewHref}
        context={context}
        refreshFields={refreshFields}
      >
        {groups.map(({ subtotal, grants, detailToken, reversal, ...pending }, index) => (
          <li key={index} className="rounded-lg border border-border bg-surface-base p-4">
            <h3 className="flex flex-wrap items-center justify-between gap-2 font-medium">
              <span>
                {!detail && !review?.evidence && groups.length > 1 && (
                  <span className="me-2 rounded-md bg-surface-sunken px-2 py-1 text-sm">
                    خرید {points(index + 1)}
                  </span>
                )}
                {detail
                  ? 'جمع ناخالص امتیازهای این خرید'
                  : review?.evidence
                    ? `جمع امتیازهای خرید ${points(index + 1)}`
                    : 'جمع امتیازهای این خرید'}
                {!detail && ruleFiltered && ' از قاعدهٔ انتخابی'}
              </span>
              <strong className="tabular-nums">{points(subtotal)} امتیاز</strong>
            </h3>
            {detail && pending.selectedRulePoints !== undefined && (
              <p className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>سهم قاعدهٔ انتخابی از امتیازهای ثبت‌شده</span>
                <strong className="tabular-nums">
                  {points(pending.selectedRulePoints)} از {points(subtotal)} امتیاز
                </strong>
              </p>
            )}
            {detail && (reversal || pending.previousReversal) && (
              <ReversalStatus evidence={reversal} previous={pending.previousReversal} />
            )}
            {review?.evidence && (
              <ReversalStatus
                evidence={review.evidence[index - review.start]}
                previous={review.priorEvidence?.[index - review.start]}
              />
            )}
            {review?.receipts && <ReviewedPurchaseReceipt offset={index - review.start} />}
            {detail && pending.outstandingRuleCount !== undefined && (
              <p className="mt-2 flex items-center justify-between gap-2 text-sm text-content-muted">
                <span>تعداد قواعدی که هنوز امتیازشان ثبت نشده است</span>
                <strong className="tabular-nums">{points(pending.outstandingRuleCount)}</strong>
              </p>
            )}
            {detail && (
              <p className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm text-content-muted">
                <span>امتیاز رزروشده در انتظار ثبت</span>
                <strong className="tabular-nums">
                  {pending.outstandingPoints === undefined
                    ? 'نامشخص'
                    : `${points(pending.outstandingPoints)} امتیاز`}
                </strong>
              </p>
            )}
            {grantView && <ReservationTotals view={grantView} />}
            {grantView && grantView.postedWithoutAmount > 0 && (
              <div className="mt-3 space-y-2 rounded-md bg-surface-sunken p-3 text-sm">
                <p>
                  {points(grantView.matched - grantView.compared)} پاداش با مقدار رزرو نامشخص
                  <strong className="block tabular-nums">
                    {points(grantView.postedWithoutAmount)} از {points(subtotal)} امتیاز ثبت‌شده
                  </strong>
                </p>
                {grantView.mismatchesWithoutAmount > 0 && (
                  <p>
                    در {points(grantView.mismatchesWithoutAmount)} مورد مغایرت تأیید شده، اما مقدار
                    و جهت اختلاف مشخص نیست.
                  </p>
                )}
                {grantView.active !== 'incomplete' && grantView.postedWithoutAmount < subtotal && (
                  <ButtonLink
                    href={grantView.href('incomplete')}
                    tone="secondary"
                    className="min-h-11 w-full text-center sm:w-auto"
                  >
                    {grantFilterLabels.incomplete}
                  </ButtonLink>
                )}
              </div>
            )}
            {grantView && grantView.unmatchedPoints > 0 && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
                <p>
                  جمع پاداش‌های خارج از قواعد ارزیابی اولیه{' '}
                  <strong className="tabular-nums">
                    {points(grantView.unmatchedPoints)} از {points(subtotal)} امتیاز
                  </strong>
                </p>
                {grantView.active !== 'unmatched' && (
                  <ButtonLink tone="quiet" href={grantView.href('unmatched')}>
                    {grantFilterLabels.unmatched}
                  </ButtonLink>
                )}
              </div>
            )}
            {grantView?.active && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm">
                <strong>{grantFilterLabels[grantView.active]}</strong>
                <ButtonLink tone="quiet" className="min-h-11" href={grantView.href()}>
                  نمایش همهٔ پاداش‌های این خرید
                </ButtonLink>
              </div>
            )}
            <ul className="mt-3 divide-y divide-border border-t border-border">
              {(grantView?.visible ?? grants).map((grant, component) => (
                <li
                  key={component}
                  className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
                >
                  <GrantFacts grant={grant} detail={detail} />
                  {grant.inspectionRef && (
                    <PurchaseGrantChoice
                      reference={grant.inspectionRef}
                      purchaseNumber={index + 1}
                      grantNumber={component + 1}
                    />
                  )}
                  {detail && grant.ruleToken && (
                    <ButtonLink
                      tone="quiet"
                      href={ruleHref(grant.ruleToken)}
                      aria-label={`خریدهای مشمول همین قاعده برای پاداش ${points(component + 1)}`}
                    >
                      خریدهای مشمول همین قاعده
                    </ButtonLink>
                  )}
                </li>
              ))}
            </ul>
            {detailToken && (
              <ButtonLink href={detailHref(detailToken)} tone="quiet">
                همهٔ پاداش‌های این خرید
              </ButtonLink>
            )}
          </li>
        ))}
      </PurchaseList>
    </>
  );
}

const retryableHistoryClientErrors = new Set([408, 429]);
const firstServerError = 500;

function isHistoryOutage(status: number): boolean {
  return status >= firstServerError || retryableHistoryClientErrors.has(status);
}

type IssuanceDisplayRow = {
  row: IssuanceHistory['history'][number];
  number: number;
  visible: boolean;
};

function issuanceRows(
  { history, offset = 0 }: IssuanceHistory,
  filter: IssuanceNavigation['issuance'],
): IssuanceDisplayRow[] {
  return history.map((row, index) => ({
    row,
    number: offset + index + 1,
    // Only the page-local comparison keeps other rows for refresh matching.
    visible: isIssuanceVisible(filter, row.compensationPoints),
  }));
}

function IssuanceDetails({
  session,
  result,
  navigation,
  rows,
}: {
  session: WebSession;
  result: NonNullable<Awaited<ReturnType<typeof fetchMyIssuance>>>;
  navigation: IssuanceNavigation;
  rows: readonly IssuanceDisplayRow[];
}): React.JSX.Element {
  const { issuance: filter, issuancePage: page } = navigation;
  const href = (issuance?: IssuanceNavigation['issuance'], issuancePage?: string): string =>
    pageHref(session, '/rewards#issuance', { issuance, issuancePage });
  if (result.kind === 'ORIGINAL_ONLY')
    return (
      <>
        <p>در این فهرست فقط امتیاز اولیهٔ هر صدور در دسترس است. وضعیت ابطال مشخص نیست.</p>
        <ol className="divide-y divide-border">
          {result.history.map(({ originalPoints }, index) => (
            <li key={index} className="space-y-2 py-3">
              <h4 className="font-medium">صدور {points(index + 1)}</h4>
              <IssuancePoints originalPoints={originalPoints} />
            </li>
          ))}
        </ol>
      </>
    );
  if (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND')
    return <p>سابقهٔ شبیه‌سازی در دسترس نیست.</p>;
  if (result.kind !== 'OK')
    return (
      <>
        {result.kind === 'STALE' ? (
          <p>پیوند این صفحه معتبر نیست. سابقه را از صفحهٔ اول ببینید.</p>
        ) : (
          <ErrorState
            title="دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد"
            correlationId={result.correlationId}
          />
        )}
        {(page || result.kind === 'STALE') && (
          <ButtonLink href={href(filter)} tone="secondary">
            صفحهٔ اول سابقهٔ صدور
          </ButtonLink>
        )}
      </>
    );
  const { history, summary, offset = 0, previousPage, nextPage } = result.data;
  if (!history.length && summary.originalPoints === '0')
    return <p>هنوز امتیازی برای صدور بیمه‌نامه ثبت نشده است.</p>;
  const matches = rows.filter(({ visible }) => visible);
  const paged = offset > 0 || !!nextPage;
  return (
    <>
      <h3 className="font-semibold">جمع امتیازهای صدور در کل سابقه</h3>
      <IssuancePoints values={summary} />
      <IssuanceFilters history={history} navigation={navigation} paged={paged} href={href} />
      {paged && (
        <p className="text-sm text-content-muted">
          با تغییر فیلتر، نمایش از صفحهٔ اول شروع می‌شود.
        </p>
      )}
      {(filter || paged) && (
        <IssuanceSubtotal rows={matches.map(({ row }) => row)} filtered={!!filter} paged={paged} />
      )}
      {matches.length === 0 ? (
        <p>
          {paged
            ? 'در این صفحه موردی با این فیلتر پیدا نشد.'
            : 'موردی با این فیلتر پیدا نشد. برای دیدن کل سابقه «همه» را انتخاب کنید.'}
        </p>
      ) : (
        <details open={!!filter || paged}>
          <summary className="cursor-pointer">جزئیات {points(matches.length)} مورد صدور</summary>
          <IssuanceSelection />
          <ol className="divide-y divide-border">
            {matches.map(({ row, number }) => (
              <li key={row.matchKey} value={number} className="space-y-2 py-3">
                <h4 className="font-medium">
                  صدور {points(number)}
                  {row.compensationPoints < 0 && ' (باطل‌شده)'}
                </h4>
                <IssuancePoints values={row} />
                <IssuanceRowAction matchKey={row.matchKey} />
              </li>
            ))}
          </ol>
        </details>
      )}
      {paged && (
        <nav aria-label="صفحه‌های سابقهٔ صدور" className="flex flex-wrap gap-2">
          {offset > 0 && (
            <ButtonLink href={href(filter)} tone="secondary">
              صفحهٔ اول سابقهٔ صدور
            </ButtonLink>
          )}
          {previousPage && (
            <ButtonLink href={href(filter, previousPage)} tone="secondary">
              صفحهٔ قبلی سابقهٔ صدور
            </ButtonLink>
          )}
          {nextPage && (
            <ButtonLink href={href(filter, nextPage)}>صفحهٔ بعدی سابقهٔ صدور</ButtonLink>
          )}
        </nav>
      )}
    </>
  );
}

function ParticipationDetails({
  result,
  expanded,
  toggleHref,
  retryHref,
}: {
  result: Awaited<ReturnType<typeof fetchMyParticipation>>;
  expanded: boolean;
  toggleHref: string;
  retryHref: string;
}): React.JSX.Element {
  if (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND')
    return <p>شاخص مشارکت در دسترس نیست.</p>;
  if (result.kind !== 'OK')
    return (
      <div className="space-y-3">
        <ErrorState title="دریافت شاخص مشارکت ممکن نشد" correlationId={result.correlationId} />
        <ButtonLink href={retryHref} tone="quiet">
          تلاش دوباره
        </ButtonLink>
      </div>
    );
  if (result.data.status === 'NO_RULE')
    return <EmptyState title="هنوز قاعده‌ای برای محاسبهٔ شاخص مشارکت تعریف نشده است" />;

  const { score, window, breakdown, recentFacts } = result.data;
  const totalFacts = breakdown.reduce((sum, row) => sum + row.facts, 0);

  function outcome(fact: (typeof recentFacts)[number]): string {
    if (fact.counted) return 'محاسبه شد';
    const row = breakdown.find((item) => item.triggerEvent === fact.triggerEvent);
    if (
      row &&
      row.maxPerWindow !== null &&
      row.counted === row.maxPerWindow &&
      row.facts > row.counted
    )
      return 'محاسبه نشد (سقف بازه)';
    return 'محاسبه نشد (دلیل در دسترس نیست)';
  }

  function renderHistory(items: typeof recentFacts, label?: string): React.JSX.Element {
    return (
      <ol
        aria-label={label}
        aria-labelledby={label ? undefined : 'recent-activities'}
        className="divide-y divide-border"
      >
        {items.map((fact, index) => (
          <li key={index} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div>
              {!label && <p className="font-medium">{activity[fact.triggerEvent]}</p>}
              <time className="text-sm text-content-muted" dir="ltr" dateTime={fact.occurredAt}>
                {formatJalaliDateTime(fact.occurredAt)}
              </time>
            </div>
            <div className="text-end">
              <p className="tabular-nums">
                اثر بر شاخص <strong>{points(fact.effect)}</strong>
              </p>
              <p className="text-sm text-content-muted">{outcome(fact)}</p>
            </div>
          </li>
        ))}
      </ol>
    );
  }

  function renderDrillDown(triggerEvent: keyof typeof activity, facts: number): React.JSX.Element {
    if (facts === 0)
      return (
        <p className="basis-full text-sm text-content-muted">
          در این بازه فعالیتی از این نوع ثبت نشده است.
        </p>
      );

    // The recent list is limited across all activity types, independently of the scoring cap.
    const items = recentFacts.filter((fact) => fact.triggerEvent === triggerEvent);
    const counted = items.filter((fact) => fact.counted).length;
    const label = `جزئیات فعالیت‌های اخیر «${activity[triggerEvent]}»`;
    return (
      <details className="basis-full rounded-md bg-surface-sunken px-3">
        <summary className="cursor-pointer py-3 text-sm font-medium text-accent-on-surface">
          {label}
        </summary>
        {items.length === 0 ? (
          <p className="pb-3 text-sm text-content-muted">
            هیچ‌یک از {points(facts)} فعالیت این نوع در فهرست اخیر نیست.
          </p>
        ) : (
          <>
            <p className="text-sm text-content-muted">
              نمایش {points(items.length)} مورد از {points(facts)} فعالیت این نوع در بازه. از این
              میان، {points(counted)} مورد محاسبه شد و {points(items.length - counted)} مورد محاسبه
              نشد.
            </p>
            {renderHistory(items, label)}
          </>
        )}
      </details>
    );
  }

  return (
    <>
      <dl className="flex flex-wrap items-center gap-x-8 gap-y-3">
        <div>
          <dt className="text-sm text-content-muted">مجموع مشارکت در این بازه</dt>
          <dd className="text-2xl font-bold tabular-nums">{points(score)}</dd>
        </div>
        <div>
          <dt className="text-sm text-content-muted">بازهٔ محاسبه به وقت تهران</dt>
          <dd>
            از{' '}
            <time dir="ltr" dateTime={window.from}>
              {formatJalaliDateTime(window.from)}
            </time>
            {' تا '}
            <time dir="ltr" dateTime={window.to}>
              {formatJalaliDateTime(window.to)}
            </time>
          </dd>
        </div>
      </dl>
      <ul className="divide-y divide-border">
        {breakdown.map(({ triggerEvent, facts, counted, weight, contribution, maxPerWindow }) => (
          <li key={triggerEvent} className="flex flex-wrap items-center justify-between gap-3 py-3">
            <div>
              <p className="font-medium">{activity[triggerEvent]}</p>
              <p className="text-sm text-content-muted">
                {points(counted)} مورد از {points(facts)} مورد تأییدشده محاسبه شد
                {maxPerWindow !== null && ` (سقف بازه ${points(maxPerWindow)} مورد)`}
              </p>
            </div>
            <p className="tabular-nums">
              وزن {points(weight)}، سهم از شاخص <strong>{points(contribution)}</strong>
            </p>
            {renderDrillDown(triggerEvent, facts)}
          </li>
        ))}
      </ul>
      <h3 id="recent-activities" className="mt-5 font-semibold">
        فعالیت‌های اخیر من
      </h3>
      {totalFacts > RECENT_PARTICIPATION_LIMIT && (
        <div className="my-2">
          <ButtonLink href={toggleHref} tone="quiet">
            نمایش تا {points(expanded ? RECENT_PARTICIPATION_LIMIT : EXPANDED_PARTICIPATION_LIMIT)}{' '}
            فعالیت اخیر
          </ButtonLink>
        </div>
      )}
      {recentFacts.length === 0 ? (
        <EmptyState
          title={
            totalFacts === 0
              ? 'فعالیت اخیری برای نمایش وجود ندارد'
              : 'جزئیات فعالیت‌های این بازه در دسترس نیست'
          }
        />
      ) : (
        <>
          {recentFacts.length < totalFacts && (
            <p className="text-sm text-content-muted">
              نمایش {points(recentFacts.length)} فعالیت اخیر از {points(totalFacts)} فعالیت این بازه
              {expanded && totalFacts > EXPANDED_PARTICIPATION_LIMIT && (
                <>. حداکثر {points(EXPANDED_PARTICIPATION_LIMIT)} فعالیت اخیر قابل نمایش است.</>
              )}
            </p>
          )}
          {renderHistory(recentFacts)}
        </>
      )}
    </>
  );
}

function RecognitionDetails({
  result,
  retryHref,
}: {
  result: Awaited<ReturnType<typeof fetchMyRecognition>>;
  retryHref: string;
}): React.JSX.Element {
  if (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND')
    return <p>سطح و نشان‌ها در دسترس نیستند.</p>;
  if (result.kind !== 'OK')
    return (
      <div className="space-y-3">
        <ErrorState title="دریافت سطح و نشان‌ها ممکن نشد" correlationId={result.correlationId} />
        <ButtonLink href={retryHref} tone="quiet">
          تلاش دوباره
        </ButtonLink>
      </div>
    );
  if (result.data.status === 'NO_RULE')
    return <EmptyState title="برای سطح و نشان‌ها قاعده‌ای تعریف نشده است" />;
  if (result.data.status === 'NO_BASIS')
    return (
      <EmptyState title="برای تعیین سطح و نشان‌ها به شاخص مشارکت نیاز است و قاعدهٔ آن هنوز تعریف نشده است" />
    );

  const { asOf, basis, version, level, badges } = result.data;
  return (
    <div className="space-y-3">
      <p>
        مبنای ارزیابی،{' '}
        {basis.kind === 'PARTICIPATION_SCORE' ? 'شاخص مشارکت' : 'مجموع امتیازهای پاداش'} با مقدار{' '}
        <strong className="tabular-nums">{points(basis.value)}</strong>
      </p>
      {level && (
        <p className="break-words">
          سطح فعلی شما{' '}
          <strong>
            <bdi>{level.name}</bdi>
          </strong>{' '}
          (حد نصاب {points(level.threshold)})
        </p>
      )}
      {badges.length > 0 && (
        <ul className="divide-y divide-border" aria-label="نشان‌های من">
          {badges.map(({ name, threshold }, index) => (
            <li key={index} className="flex flex-wrap justify-between gap-2 py-2">
              <strong className="break-words min-w-0">
                <bdi>{name}</bdi>
              </strong>
              <span className="text-content-muted">حد نصاب {points(threshold)}</span>
            </li>
          ))}
        </ul>
      )}
      {!level && !badges.length && <p>در این ارزیابی سطح یا نشانی ندارید.</p>}
      <p className="text-sm text-content-muted">
        نسخهٔ قاعدهٔ سطح و نشان‌ها {points(version)}
        {basis.participationRuleVersion !== null &&
          `، نسخهٔ قاعدهٔ مشارکت ${points(basis.participationRuleVersion)}`}
        {' · '}
        <time dir="ltr" dateTime={asOf}>
          {formatJalaliDateTime(asOf)}
        </time>{' '}
        به وقت تهران
      </p>
    </div>
  );
}

export default async function RewardsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  if (!rewardsEnabled()) notFound();
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/rewards');
  if (!sessionOrganization(session)) notFound();
  const { kind: context, params } = await pageParamsWithContext(session, searchParams);
  const purchases = params.history === PURCHASE_HISTORY;
  const discrepancy =
    purchases && isPurchaseDiscrepancy(params.discrepancy) ? params.discrepancy : undefined;
  const pageLimit =
    typeof params.limit === 'string' &&
    (params.limit === String(EXPANDED_GRANT_LIMIT) ||
      (purchases &&
        /^[1-9]\d*$/.test(params.limit) &&
        Number(params.limit) <= EXPANDED_GRANT_LIMIT))
      ? Number(params.limit)
      : undefined;
  const expanded = pageLimit !== undefined;
  const participationLimit =
    params.participationLimit === String(EXPANDED_PARTICIPATION_LIMIT)
      ? EXPANDED_PARTICIPATION_LIMIT
      : undefined;
  const detail = params.detail !== undefined;
  const purchaseReturn =
    typeof params.purchaseReturn === 'string' ? params.purchaseReturn : undefined;
  const returnHref = purchaseReturn ? readPurchaseReturn(session, purchaseReturn) : undefined;
  if (params.purchaseReturn !== undefined && (!purchases || !returnHref)) notFound();
  if (detail && (params.lookup !== undefined || params.evaluation !== undefined)) notFound();
  const lookupOnly = !!returnHref && !detail;
  const lookupMessage = typeof params.lookup === 'string' && lookupMessages.get(params.lookup);
  const notice =
    purchases && !detail && params.lookup === undefined
      ? readPurchaseEvaluation(session, params.evaluation)
      : undefined;
  // Empty native date controls represent open ends. Keep repeated parameters
  // intact for validation before using any date in a link or form.
  const range = {
    grantedFrom: params.grantedFrom || undefined,
    grantedThrough: params.grantedThrough || undefined,
  };
  const grantedFrom = typeof range.grantedFrom === 'string' ? range.grantedFrom : undefined;
  const grantedThrough =
    typeof range.grantedThrough === 'string' ? range.grantedThrough : undefined;
  const comparisonInput = purchases
    ? comparisonRange(params.compareFrom, params.compareThrough)
    : undefined;
  // Keep the editable second period, but only carry an active comparison into a link.
  const inputDates = comparisonInput === 'INVALID' ? undefined : comparisonInput;
  const requestedComparison =
    comparisonInput && (!grantedFrom || !grantedThrough) ? 'INVALID' : comparisonInput;
  // A missed lookup must not repopulate the result with the previous purchase
  // from page one. The owner can explicitly return to their original history.
  const [result, participationRead, recognitionRead, issuanceRead] = lookupOnly
    ? ([{ kind: 'LOOKUP' }, null, null, null] as const)
    : await Promise.all([
        fetchMyRewards(
          session,
          pageLimit,
          params.cursor,
          params.history,
          params.detail,
          range,
          params.rule,
          params.outstandingCursor,
          params.discrepancy,
          params.outstandingStatus,
          requestedComparison,
          params.review,
          params.reversalRef,
          params.pair,
          params.reviewRef,
        ),
        fetchMyParticipation(session, participationLimit),
        fetchMyRecognition(session),
        fetchMyIssuance(session, params.issuancePage, params.issuance),
      ]);
  const purchaseOutage = result.kind === 'UNAVAILABLE' && isHistoryOutage(result.status);
  const retrySelection = purchaseOutage ? result.retrySelection : undefined;
  // During an outage, show only reads verified for the member in this page context.
  const scopedPurchaseOutage = purchaseOutage && context !== 'rejected';
  const participation =
    result.kind === 'OK' || (scopedPurchaseOutage && participationRead?.kind === 'OK')
      ? participationRead
      : null;
  const recognition =
    result.kind === 'OK' || (scopedPurchaseOutage && recognitionRead?.kind === 'OK')
      ? recognitionRead
      : null;
  const historyOutage =
    issuanceRead?.kind === 'UNAVAILABLE' && isHistoryOutage(issuanceRead.status);
  // Two transient failures still allow a separately authenticated statement in this context.
  const issuance =
    result.kind === 'OK' ||
    (scopedPurchaseOutage &&
      (issuanceRead?.kind === 'OK' || issuanceRead?.kind === 'ORIGINAL_ONLY' || historyOutage))
      ? issuanceRead
      : null;
  const refresh = issuance && issuanceRefresh(session, issuance);
  const navigation = issuanceNavigation(session, issuance, params);
  const awards = issuance?.kind === 'OK' ? issuanceRows(issuance.data, navigation.issuance) : [];
  // An original posting proves no reversal. Only a separate owner lookup may offer its receipt.
  const originalOnly = issuance?.kind === 'ORIGINAL_ONLY';
  const revocationRead = issuance?.kind === 'OK' || historyOutage ? refresh : null;
  const lookupRead = originalOnly ? refresh : revocationRead;
  const issuanceDetail =
    lookupRead && params.issuanceRef !== undefined
      ? await lookupIssuance(session, { recheckRef: params.issuanceRef })
      : undefined;
  const issuanceDetails = issuance && (
    <IssuanceDetails session={session} result={issuance} navigation={navigation} rows={awards} />
  );
  const refreshHref =
    issuance?.kind === 'OK' && issuance.data.refreshPage
      ? pageHref(session, '/rewards#issuance', {
          issuance: navigation.issuance,
          issuancePage: issuance.data.refreshPage,
          issuanceRef:
            issuanceDetail && 'recheckRef' in issuanceDetail
              ? issuanceDetail.recheckRef
              : undefined,
        })
      : undefined;
  const rule =
    (result.kind === 'OK' || result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') &&
    typeof params.rule === 'string'
      ? params.rule
      : undefined;
  // Invalid history can mean the rule belongs to a previous tenant. Never
  // replay that comparison without its rule via the recovery link.
  const comparison = result.kind === 'INVALID_HISTORY' ? undefined : requestedComparison;
  const dates = comparison === 'INVALID' ? undefined : comparison;
  // Reuse the validated history read, including the signed rule and discrepancy.
  // Only the all-page summary matters here. Never forward primary cursors or detail.
  const compared =
    result.kind === 'OK' && result.data.purchaseSummary && dates && grantedFrom && grantedThrough
      ? await fetchMyRewards(
          session,
          summaryOrderLimit,
          undefined,
          PURCHASE_HISTORY,
          undefined,
          { grantedFrom: dates.compareFrom, grantedThrough: dates.compareThrough },
          rule,
          undefined,
          discrepancy,
        )
      : undefined;
  if (compared?.kind === 'FORBIDDEN' || compared?.kind === 'NOT_FOUND') notFound();
  const purchasePostingAvailable =
    purchases && result.kind === 'OK' ? await fetchPurchasePostingAvailability(session) : undefined;
  const showBreakdown =
    !!compared || (!rule && result.kind === 'OK' && !!result.data.purchaseSummary?.byRule.length);
  const totalsLabel = discrepancy
    ? discrepancyLabels[discrepancy].total
    : rule
      ? 'امتیاز خرید از قاعدهٔ انتخابی'
      : 'کل امتیازهای کسب‌شده از خرید';
  const clearDatesHref = pageHref(session, '/rewards#recent-grants', {
    history: PURCHASE_HISTORY,
    rule,
    discrepancy,
    limit: (rule || discrepancy) && expanded ? String(pageLimit) : undefined,
  });
  const returnCursor = typeof params.cursor === 'string' ? params.cursor : undefined;
  const outstandingStatus = isOutstandingStatus(params.outstandingStatus)
    ? params.outstandingStatus
    : undefined;
  const outstanding = result.kind === 'OK' ? result.data.outstandingPurchases : undefined;
  const earliest = Math.min(
    ...(outstanding ?? []).map(({ evaluatedAt }) => Date.parse(evaluatedAt)),
  );
  // Keep server order for ties, preferring a usable action over a legacy read-only row.
  const tied = outstanding?.filter(({ evaluatedAt }) => Date.parse(evaluatedAt) === earliest);
  const oldest = tied?.find((row) => row.detailToken || row.recheckToken) ?? tied?.[0];
  const outstandingCursor =
    (result.kind === 'OK' || result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') &&
    typeof params.outstandingCursor === 'string'
      ? params.outstandingCursor
      : undefined;
  const outstandingHref = (status?: OutstandingStatus, token?: string): string =>
    pageHref(session, '/rewards#outstanding-purchases', {
      history: PURCHASE_HISTORY,
      limit: expanded ? String(pageLimit) : undefined,
      outstandingStatus: status,
      outstandingCursor: token,
    });
  // Carry the original signed batch only into purchase detail and back.
  // Pagination, comparisons and filter changes start a new review.
  const review = typeof params.review === 'string' ? params.review : undefined;
  const historyParams = (
    expand: boolean,
    cursor?: string,
    token?: string,
    grants?: GrantFilter,
    reversalRef?: string,
  ): Record<string, string | undefined> => ({
    history: purchases ? PURCHASE_HISTORY : undefined,
    limit: expand ? String(pageLimit ?? EXPANDED_GRANT_LIMIT) : undefined,
    grantedFrom,
    grantedThrough,
    ...dates,
    rule,
    discrepancy,
    cursor,
    outstandingStatus: cursor ? undefined : outstandingStatus,
    outstandingCursor: cursor ? undefined : outstandingCursor,
    review: token || detail ? review : undefined,
    detail: token,
    purchaseReturn: token ? purchaseReturn : undefined,
    grants,
    reversalRef,
  });
  const historyHref = (...args: Parameters<typeof historyParams>): string =>
    pageHref(session, '/rewards#recent-grants', historyParams(...args));
  const backHref = returnHref ?? historyHref(expanded, returnCursor);
  const detailToken = typeof params.detail === 'string' ? params.detail : undefined;
  const grantFilter = detailToken && isGrantFilter(params.grants) ? params.grants : undefined;
  const participationHistory = historyParams(expanded, returnCursor, detailToken, grantFilter);
  // Only resume a verified issuance page. Vary the query on fragment links so
  // another 503 can be retried without just scrolling back to the error.
  const retryIssuance =
    purchaseOutage && issuance?.kind === 'OK' && (navigation.issuance || navigation.issuancePage)
      ? {
          issuance: navigation.issuance,
          issuancePage: navigation.issuancePage,
          issuanceRetry: expanded || purchases ? refresh?.readId : undefined,
        }
      : {};
  const retryHistoryHref = (): string => {
    if (!expanded && !purchases) return pageHref(session, '/rewards', retryIssuance);
    return pageHref(session, '/rewards#recent-grants', {
      ...historyParams(
        expanded,
        returnCursor,
        detailToken,
        grantFilter,
        typeof params.reversalRef === 'string' ? params.reversalRef : undefined,
      ),
      ...retryIssuance,
    });
  };
  // A verified purchase detail contains one group. Never narrow the history response.
  const detailGrants = result.kind === 'OK' && result.data.purchaseGroups?.[0]?.grants;
  const grantView =
    detailToken && detailGrants
      ? purchaseGrantView(detailGrants, grantFilter, (filter) =>
          historyHref(expanded, returnCursor, detailToken, filter),
        )
      : undefined;
  const toggleHistoryHref = pageHref(session, '/rewards#recent-grants', {
    history: purchases ? undefined : PURCHASE_HISTORY,
  });
  const purchaseFilterHref = (
    token?: string,
    difference?: typeof discrepancy,
    periods = { grantedFrom, grantedThrough, ...dates },
  ): string =>
    pageHref(session, '/rewards#recent-grants', {
      history: PURCHASE_HISTORY,
      limit: expanded ? String(pageLimit) : undefined,
      ...periods,
      rule: token,
      discrepancy: difference,
    });
  const ruleHref = (token?: string): string => purchaseFilterHref(token, discrepancy);
  // Only the primary period owns the purchase list. Swap both ranges without
  // carrying a cursor, detail or review from the previous list.
  const swapPeriodsHref =
    dates && grantedFrom && grantedThrough
      ? (token?: string): string =>
          purchaseFilterHref(token, discrepancy, {
            grantedFrom: dates.compareFrom,
            grantedThrough: dates.compareThrough,
            compareFrom: grantedFrom,
            compareThrough: grantedThrough,
          })
      : undefined;
  if (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND') notFound();

  const lookupSubmission =
    purchases && (!detail || purchaseOutage) ? mintSubmissionId(session) : undefined;
  const statements = !!lookupSubmission && !lookupOnly && purchaseStatementsEnabled(session);
  const detailReturn = (): string => purchaseReturn ?? signPurchaseReturn(session, backHref);
  const personalHistory = !detail && statements && lookupSubmission && (
    <PersonalPurchaseHistory
      key={lookupSubmission}
      csrf={session.csrfToken}
      submission={lookupSubmission}
      loadAction={purchaseHistoryAction}
      resume={
        params.personalPage === undefined
          ? undefined
          : readPurchaseHistoryResume(session, params.personalPage)
      }
      filterHint={
        purchaseOutage
          ? 'هنگام اختلال در دریافت پاداش‌ها هم می‌توانید خریدهای دارای کسر امتیاز را در کل سابقهٔ آزمایشی خود جست‌وجو کنید.'
          : 'این گزینه خریدهایی را پیدا می‌کند که بخشی یا تمام امتیازشان کسر شده است. فیلترهای بالا روی این فهرست اثری ندارند.'
      }
    />
  );
  const reversals = !!lookupSubmission && !lookupOnly && purchaseReversalLookupEnabled(session);
  const pendingStart = reversals && !detail && startPendingRefunds(session);
  const postedStart = reversals && !detail && startPostedRefunds(session);
  const unpostedStart = reversals && !detail && startUnpostedRefunds(session);
  const reversalLookup = lookupSubmission && reversals && (
    <>
      <PurchaseReversalLookup
        key={'reversal-' + lookupSubmission}
        csrf={session.csrfToken}
        submission={lookupSubmission}
        receipts={statements}
      />
      <PurchaseReversalLookups
        key={'reversals-' + lookupSubmission}
        csrf={session.csrfToken}
        submission={lookupSubmission}
        statements={statements}
      />
      {pendingStart && (
        <PendingRefunds
          key={pendingStart}
          start={pendingStart}
          csrf={session.csrfToken}
          submission={lookupSubmission}
        />
      )}
      {postedStart && (
        <PostedRefunds
          key={postedStart}
          start={postedStart}
          csrf={session.csrfToken}
          submission={lookupSubmission}
        />
      )}
      {unpostedStart && (
        <UnpostedRefunds
          key={unpostedStart}
          start={unpostedStart}
          csrf={session.csrfToken}
          submission={lookupSubmission}
        />
      )}
    </>
  );
  const orderLookup = lookupSubmission && (
    <form action={findPurchasePoints} className="mb-4 space-y-2">
      <input type="hidden" name={CSRF_FIELD} value={session.csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={lookupSubmission} />
      <PurchaseLookup
        key={lookupSubmission}
        statements={statements}
        purchaseReturn={detail ? detailReturn() : purchaseReturn}
      >
        {lookupMessage && <p role="alert">{lookupMessage}</p>}
        {notice?.evaluation === 'NO_RULE' && (
          <p role="status">هنگام بررسی این سفارش، هیچ قاعدهٔ امتیازدهی به آن اعمال نشد.</p>
        )}
        {notice?.evaluation === 'EVALUATED' && (
          <p role="status">
            {notice.outstandingRuleCount === undefined
              ? 'این سفارش بررسی شد. در زمان جست‌وجو، امتیازی برای آن ثبت نشده بود.'
              : `برای این سفارش، ${points(notice.outstandingRuleCount)} قاعدهٔ امتیازدهی در نظر گرفته شد. در زمان جست‌وجو، امتیازی برای آن ثبت نشده بود.`}
            {notice.outstandingPoints !== undefined &&
              ` ${points(notice.outstandingPoints)} امتیاز رزرو شده بود و در موجودی شما لحاظ نشده بود.`}
          </p>
        )}
        {notice?.reversal && (
          <div role="status">
            <ReversalStatus
              evidence={notice.reversal}
              explanation="این برگشت به معنی کسر امتیاز، قابل پرداخت بودن پاداش یا تغییر موجودی نیست."
            />
          </div>
        )}
      </PurchaseLookup>
    </form>
  );

  const reviewed = result.kind === 'OK' ? result.data.review : undefined;
  const historyRows = result.kind === 'OK' && result.data.purchaseGroups && (
    <PurchaseHistory
      groups={result.data.purchaseGroups}
      review={
        statements && lookupSubmission && reviewed?.receiptsHandle
          ? {
              ...reviewed,
              receipts: {
                csrf: session.csrfToken,
                submission: lookupSubmission,
                handle: reviewed.receiptsHandle,
                visibleGrants: result.data.purchaseGroups
                  .slice(reviewed.start, reviewed.start + reviewed.size)
                  .map(({ grants }) => grants.map(({ points }) => points)),
              },
            }
          : reviewed
      }
      context={pageContext(session)}
      refreshFields={
        result.data.review?.refreshRef &&
        historyFields({
          ...historyParams(expanded, returnCursor),
          review: result.data.review.token,
          reviewRef: result.data.review.refreshRef,
        })
      }
      reviewHref={(review) =>
        pageHref(session, '/rewards#recent-grants', {
          ...historyParams(expanded, returnCursor),
          review,
        })
      }
      detail={detail}
      grantView={grantView}
      ruleFiltered={!!rule}
      detailHref={(token) => historyHref(expanded, returnCursor, token)}
      ruleHref={ruleHref}
    />
  );
  const inspectionSubmission =
    result.kind === 'OK' && result.data.purchaseGroups?.[0]?.grants[0]?.inspectionRef
      ? mintSubmissionId(session)
      : undefined;
  const rows = inspectionSubmission ? (
    <PurchaseGrantDetails
      key={inspectionSubmission}
      csrf={session.csrfToken}
      submission={inspectionSubmission}
      limit={PURCHASE_DETAIL_LIMIT}
    >
      {historyRows}
    </PurchaseGrantDetails>
  ) : (
    historyRows
  );
  const detailSubmission = detail && rows ? mintSubmissionId(session) : undefined;
  const purchaseRows =
    detailSubmission && result.kind === 'OK' ? (
      <PurchaseDetailLookup
        key={detailSubmission}
        csrf={session.csrfToken}
        submission={detailSubmission}
        purchaseReturn={detailReturn()}
        statements={purchaseStatementsEnabled(session)}
      >
        {rule && (
          <p className="mb-2 text-sm text-content-muted">
            جمع ناخالص این خرید شامل پاداش‌های همهٔ قواعد است.
          </p>
        )}
        {(grantedFrom || grantedThrough) && (
          <p className="mb-2 text-sm text-content-muted">
            جمع ناخالص این خرید شامل پاداش‌های خارج از بازهٔ انتخابی هم می‌شود.
          </p>
        )}
        <form className="mb-3" method="get" action="/rewards#recent-grants">
          <ContextField context={pageContext(session)} />
          {Object.entries(
            historyParams(
              expanded,
              returnCursor,
              detailToken,
              grantView?.active,
              result.data.reversalRef,
            ),
          ).map(([name, value]) =>
            value === undefined ? null : (
              <input key={name} type="hidden" name={name} value={value} />
            ),
          )}
          <Button type="submit" tone="secondary" className="min-h-11">
            بررسی دوبارهٔ این خرید
          </Button>
        </form>
        {rows}
      </PurchaseDetailLookup>
    ) : (
      rows
    );

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/rewards" />}
    >
      <div dir="rtl" className="space-y-6">
        <PageHeader
          title="امتیازهای من"
          actions={
            canReadRewardRules(session) && (
              <ButtonLink href="/rewards/rules" tone="quiet">
                قواعد پاداش
              </ButtonLink>
            )
          }
          description="اینجا امتیازهای خود را در سازمان فعال می‌بینید. این امتیازها موجودی کیف پول نیستند."
        />
        {result.kind === 'OK' && result.data.balance !== null && (
          <dl className="rounded-lg border border-border bg-surface-base p-5">
            <dt className="text-sm text-content-muted">موجودی فعلی امتیازهای من</dt>
            <dd className="mt-2 text-3xl font-bold tabular-nums">{points(result.data.balance)}</dd>
            {purchases && (
              <dd className="mt-2 text-sm text-content-muted">
                این موجودی همهٔ امتیازهای شما در سازمان فعال را در بر می‌گیرد.
              </dd>
            )}
          </dl>
        )}
        {scopedPurchaseOutage && (
          <p className="text-sm text-content-muted">موجودی امتیازها در حال حاضر در دسترس نیست.</p>
        )}
        {participation && (
          <Section
            headingId="participation"
            title="شاخص مشارکت من"
            description="این شاخص جدا از امتیازهای پاداش است و قابل خرج یا تبدیل به اعتبار نیست."
          >
            <ParticipationDetails
              result={participation}
              expanded={participationLimit !== undefined}
              toggleHref={pageHref(session, '/rewards#recent-activities', {
                ...participationHistory,
                participationLimit: participationLimit
                  ? undefined
                  : String(EXPANDED_PARTICIPATION_LIMIT),
              })}
              retryHref={pageHref(session, '/rewards', {
                ...participationHistory,
                participationLimit: participationLimit?.toString(),
              })}
            />
          </Section>
        )}
        {recognition && (
          <Section headingId="recognition" title="سطح و نشان‌های من">
            <RecognitionDetails
              result={recognition}
              retryHref={pageHref(session, '/rewards', {
                ...historyParams(expanded, returnCursor),
                review: undefined,
              })}
            />
          </Section>
        )}
        {issuance && (
          <Section
            headingId="issuance"
            title="امتیازهای من از صدور بیمه‌نامه (شبیه‌سازی)"
            description="این امتیازها آزمایشی‌اند و جدا از امتیاز خرید نمایش داده می‌شوند. قابل خرج یا تبدیل به اعتبار نیستند."
          >
            {refresh ? (
              <IssuanceRefresh
                key={originalOnly ? refresh.readId : refresh.scope}
                readId={refresh.readId}
                summary={refresh.summary}
                cappedOnly={navigation.cappedOnly}
                selection={{
                  csrf: session.csrfToken,
                  submission: mintSubmissionId(session),
                  limit: ISSUANCE_OUTCOME_LIMIT,
                }}
                rows={awards.map(({ row, number, visible }) => ({
                  matchKey: row.matchKey,
                  ...(visible && { recheckRef: row.recheckRef }),
                  number: points(number),
                  compensationPoints: row.compensationPoints,
                  visible,
                  action: (
                    <IssuanceLookup
                      key={row.recheckRef}
                      navigation={navigation}
                      csrf={session.csrfToken}
                      submission={mintSubmissionId(session)}
                      row={{
                        number: points(number),
                        recheckRef: row.recheckRef,
                        compensationPoints: String(row.compensationPoints),
                      }}
                    />
                  ),
                }))}
                refreshHref={refreshHref}
              >
                {revocationRead && (
                  <IssuanceRevocations
                    key={`revocations-${revocationRead.readId}`}
                    scope={revocationRead.scope}
                    restartHref={pageHref(session, '/rewards#issuance', {
                      issuanceRetry: revocationRead.readId,
                    })}
                    receiptLimit={ISSUANCE_OUTCOME_LIMIT}
                    csrf={session.csrfToken}
                    submission={mintSubmissionId(session)}
                  />
                )}
                {lookupRead && (
                  <IssuanceLookup
                    key={lookupRead.readId}
                    initialResult={issuanceDetail}
                    navigation={navigation}
                    historyRetry={historyOutage || originalOnly ? lookupRead.readId : undefined}
                    csrf={session.csrfToken}
                    submission={mintSubmissionId(session)}
                  />
                )}
                {issuanceDetails}
              </IssuanceRefresh>
            ) : (
              issuanceDetails
            )}
          </Section>
        )}
        {result.kind === 'LOOKUP' ? (
          <Section
            headingId="recent-grants"
            title="بررسی خرید دیگر"
            actions={
              <ButtonLink href={backHref} tone="quiet">
                بازگشت به سابقهٔ خریدها
              </ButtonLink>
            }
          >
            {orderLookup}
          </Section>
        ) : result.kind === 'OK' ? (
          <>
            <Section
              headingId="recent-grants"
              title={
                detail
                  ? 'جزئیات امتیازهای خرید'
                  : purchases
                    ? 'امتیاز خریدهای تکمیل‌شده'
                    : params.cursor
                      ? 'امتیازهای پیشین'
                      : 'امتیازهای اخیر'
              }
              actions={
                <div className="flex flex-wrap gap-2">
                  {detail ? (
                    <ButtonLink href={backHref} tone="quiet">
                      بازگشت به سابقهٔ خریدها
                    </ButtonLink>
                  ) : (
                    <>
                      <ButtonLink href={toggleHistoryHref} tone="quiet">
                        {purchases ? 'نمایش همهٔ امتیازها' : 'فقط خریدهای تکمیل‌شده'}
                      </ButtonLink>
                      {expanded ? (
                        <ButtonLink href={historyHref(false)} tone="quiet">
                          {purchases ? (
                            'بازگشت به خریدهای اخیر'
                          ) : (
                            <>نمایش فقط {points(RECENT_GRANT_LIMIT)} مورد اخیر</>
                          )}
                        </ButtonLink>
                      ) : result.data.nextCursor ? (
                        <ButtonLink href={historyHref(true)} tone="quiet">
                          نمایش تا {points(EXPANDED_GRANT_LIMIT)} مورد اخیر
                        </ButtonLink>
                      ) : null}
                    </>
                  )}
                </div>
              }
            >
              {purchases && (
                <PurchasePointsOverview
                  purchasePostingAvailable={purchasePostingAvailable}
                  posted={result.data.purchaseSummary}
                  reserved={result.data.outstandingSummary}
                  label={totalsLabel}
                  comparing={!!compared}
                />
              )}
              {purchases && !detail && (
                <form method="get" action="/rewards#recent-grants" className="mb-4 space-y-3">
                  <ContextField context={pageContext(session)} />
                  <input type="hidden" name="history" value={PURCHASE_HISTORY} />
                  {discrepancy && <input type="hidden" name="discrepancy" value={discrepancy} />}
                  {rule && <input type="hidden" name="rule" value={rule} />}
                  {expanded && <input type="hidden" name="limit" value={pageLimit} />}
                  <fieldset className="min-w-0 space-y-2">
                    <legend className="font-medium">تاریخ دریافت امتیاز خرید</legend>
                    <p className="text-sm text-content-muted">
                      روز آغاز و پایان به وقت تهران در بازه حساب می‌شوند. برای مقایسه، هر چهار تاریخ
                      را وارد کنید. برای فیلتر ساده می‌توانید یکی از تاریخ‌های بازهٔ اول را خالی
                      بگذارید.
                    </p>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      {(
                        [
                          ['grantedFrom', 'آغاز بازهٔ اول', grantedFrom],
                          ['grantedThrough', 'پایان بازهٔ اول', grantedThrough],
                          ['compareFrom', 'آغاز بازهٔ دوم (اختیاری)', inputDates?.compareFrom],
                          [
                            'compareThrough',
                            'پایان بازهٔ دوم (اختیاری)',
                            inputDates?.compareThrough,
                          ],
                        ] as const
                      ).map(([name, label, value]) => (
                        <div key={name} className="min-w-0 space-y-1">
                          <Label htmlFor={name}>{label}</Label>
                          <JalaliDateInput
                            type="date"
                            id={name}
                            name={name}
                            defaultValue={value}
                            className={controlClassName}
                          />
                        </div>
                      ))}
                    </div>
                    {comparison && !compared && (
                      <p role="alert">
                        برای مقایسه دو بازهٔ کامل وارد کنید. پایان هر بازه باید برابر یا پس از آغاز
                        آن باشد.
                      </p>
                    )}
                  </fieldset>
                  <div className="flex flex-wrap gap-2">
                    <Button type="submit">اعمال بازه یا مقایسه</Button>
                    {comparison && (
                      <ButtonLink
                        tone="quiet"
                        href={pageHref(session, '/rewards#recent-grants', {
                          ...historyParams(expanded, returnCursor),
                          compareFrom: undefined,
                          compareThrough: undefined,
                        })}
                      >
                        حذف مقایسه
                      </ButtonLink>
                    )}
                    {purchaseDiscrepancies.map((kind) => (
                      <ButtonLink
                        key={kind}
                        tone="quiet"
                        href={purchaseFilterHref(rule, discrepancy === kind ? undefined : kind)}
                      >
                        {discrepancyLabels[kind][discrepancy === kind ? 'clear' : 'show']}
                      </ButtonLink>
                    ))}
                    {(grantedFrom || grantedThrough) && (
                      <ButtonLink tone="quiet" href={clearDatesHref}>
                        پاک کردن بازه
                      </ButtonLink>
                    )}
                  </div>
                  {discrepancy && (
                    <p className="text-sm text-content-muted">
                      {discrepancyLabels[discrepancy].description}{' '}
                      {(discrepancy === 'shortfall' || discrepancy === 'excess') &&
                        'خریدی که هم کسری و هم مازاد دارد در هر دو فهرست دیده می‌شود. '}
                      جمع امتیاز هر خرید همهٔ پاداش‌های آن را در بازه و قاعدهٔ انتخابی در بر
                      می‌گیرد.
                    </p>
                  )}
                </form>
              )}
              {personalHistory}
              {orderLookup}
              {reversalLookup}
              {rule && !detail && (
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  <strong>فقط پاداش‌های قاعدهٔ انتخابی</strong>
                  <ButtonLink tone="quiet" href={ruleHref()}>
                    نمایش همهٔ قواعد
                  </ButtonLink>
                </div>
              )}
              {outstanding &&
                (outstanding.length > 0 || outstandingCursor || outstandingStatus) && (
                  <div
                    id="outstanding-purchases"
                    className="mb-4 rounded-lg border border-border bg-surface-base p-4"
                  >
                    <h3 className="font-semibold">ارزیابی‌های اخیر خرید با امتیاز ثبت‌نشده</h3>
                    <p className="mt-1 text-sm text-content-muted">
                      هنگام باز شدن این صفحه، برای این قواعد هنوز امتیازی به موجودی شما اضافه نشده
                      بود. دریافت امتیاز قطعی نیست.
                    </p>
                    <nav
                      aria-label="وضعیت ثبت امتیاز خرید"
                      className="mt-3 flex flex-wrap items-center gap-2"
                    >
                      {(
                        [
                          [undefined, 'همهٔ خریدهای در انتظار'],
                          ['unposted', 'بدون امتیاز ثبت‌شده'],
                          ['partial', 'ثبت بخشی از امتیازها'],
                        ] as const
                      ).map(([status, label]) =>
                        status === outstandingStatus ? (
                          <span
                            key={status ?? 'all'}
                            aria-current="true"
                            className="px-3 text-sm font-semibold"
                          >
                            {label}
                          </span>
                        ) : (
                          <ButtonLink
                            key={status ?? 'all'}
                            tone="quiet"
                            href={outstandingHref(status)}
                          >
                            {label}
                          </ButtonLink>
                        ),
                      )}
                    </nav>
                    {oldest ? (
                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-surface-sunken p-3">
                        <div>
                          <h4 className="font-semibold">قدیمی‌ترین ارزیابی خرید در این صفحه</h4>
                          <p className="text-sm text-content-muted">
                            <time dateTime={oldest.evaluatedAt} dir="ltr">
                              {formatJalaliDateTime(oldest.evaluatedAt)}
                            </time>{' '}
                            به وقت تهران
                          </p>
                        </div>
                        {oldest.detailToken ? (
                          <ButtonLink
                            tone="secondary"
                            href={historyHref(expanded, returnCursor, oldest.detailToken)}
                          >
                            مشاهدهٔ امتیازهای ثبت‌شدهٔ این خرید
                          </ButtonLink>
                        ) : oldest.recheckToken ? (
                          <Button type="submit" form={oldestRecheckFormId} tone="secondary">
                            بررسی دوبارهٔ این خرید
                          </Button>
                        ) : (
                          <span className="text-sm text-content-muted">
                            بررسی دوباره برای این خرید در دسترس نیست.
                          </span>
                        )}
                      </div>
                    ) : (
                      <p className="mt-2">
                        {outstandingStatus
                          ? 'در این صفحه خریدی با وضعیت انتخاب‌شده وجود ندارد.'
                          : 'خرید دیگری با امتیاز ثبت‌نشده باقی نمانده است.'}
                      </p>
                    )}
                    <PurchaseEvaluations
                      key={lookupSubmission}
                      csrf={session.csrfToken}
                      submission={lookupSubmission}
                      limit={PURCHASE_EVALUATION_LIMIT}
                      rows={outstanding.map(
                        (
                          {
                            evaluatedAt,
                            outstandingRuleCount,
                            detailToken,
                            recheckToken,
                            lookupRef,
                          },
                          index,
                        ) => ({
                          evaluatedAt,
                          reference: lookupRef,
                          summary: (
                            <>
                              <strong>{`${points(outstandingRuleCount)} قاعده بدون امتیاز ثبت‌شده`}</strong>
                              {detailToken ? (
                                <ButtonLink
                                  tone="quiet"
                                  href={historyHref(expanded, returnCursor, detailToken)}
                                >
                                  امتیازهای ثبت‌شدهٔ این خرید
                                </ButtonLink>
                              ) : (
                                <span className="text-sm text-content-muted">
                                  برای این ارزیابی هنوز امتیازی ثبت نشده است.
                                </span>
                              )}
                            </>
                          ),
                          recheck: recheckToken && (
                            <form
                              id={
                                !detailToken && outstanding[index] === oldest
                                  ? oldestRecheckFormId
                                  : undefined
                              }
                              action={findPurchasePoints}
                            >
                              <input type="hidden" name={CSRF_FIELD} value={session.csrfToken} />
                              <input
                                type="hidden"
                                name={SUBMISSION_FIELD}
                                value={mintSubmissionId(session)}
                              />
                              <input type="hidden" name="recheck" value={recheckToken} />
                              <Button type="submit" tone="quiet">
                                بررسی دوبارهٔ امتیاز این خرید
                              </Button>
                            </form>
                          ),
                        }),
                      )}
                    />
                    <div className="flex flex-wrap gap-2">
                      {result.data.nextOutstandingCursor && (
                        <ButtonLink
                          tone="quiet"
                          href={outstandingHref(
                            outstandingStatus,
                            result.data.nextOutstandingCursor,
                          )}
                        >
                          ارزیابی‌های قدیمی‌تر
                        </ButtonLink>
                      )}
                      {outstandingCursor && (
                        <ButtonLink tone="quiet" href={outstandingHref(outstandingStatus)}>
                          بازگشت به تازه‌ترین ارزیابی‌ها
                        </ButtonLink>
                      )}
                    </div>
                  </div>
                )}
              {result.data.purchaseSummary && showBreakdown && (
                <div className="mb-4 rounded-lg border border-border bg-surface-base p-4">
                  {compared && dates && grantedFrom && grantedThrough && swapPeriodsHref && (
                    <section
                      aria-label="مقایسهٔ امتیاز خرید"
                      id="purchase-periods"
                      className="space-y-3"
                    >
                      <h3 className="font-semibold">مقایسهٔ امتیاز خرید</h3>
                      <p className="text-sm text-content-muted">
                        امتیاز ناخالص و تعداد سفارش‌های یکتا برای هر بازه جداگانه محاسبه شده‌اند.
                        موجودی فعلی جداگانه نمایش داده می‌شود. فهرست خریدها و جزئیات آن مربوط به
                        بازهٔ اول است. با انتخاب خریدهای بازهٔ دوم، جای دو بازه عوض می‌شود.
                      </p>
                      {compared.kind === 'OK' && compared.data.purchaseSummary && (
                        <ButtonLink tone="quiet" href={swapPeriodsHref(rule)}>
                          جابه‌جایی بازه‌ها
                        </ButtonLink>
                      )}
                      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                        <div className="min-w-0 space-y-2">
                          <h4 className="font-medium">
                            بازهٔ اول از {periodLabel(grantedFrom, grantedThrough)}
                          </h4>
                          <PurchaseTotals
                            label={totalsLabel}
                            summary={result.data.purchaseSummary}
                          />
                          {!rule && (
                            <RuleSubtotals
                              rows={result.data.purchaseSummary.byRule}
                              ruleHref={ruleHref}
                              period="اول"
                            />
                          )}
                        </div>
                        <div className="min-w-0 space-y-2">
                          <h4 className="font-medium">
                            بازهٔ دوم از {periodLabel(dates.compareFrom, dates.compareThrough)}
                          </h4>
                          {compared.kind === 'OK' && compared.data.purchaseSummary ? (
                            <>
                              <PurchaseTotals
                                label={totalsLabel}
                                summary={compared.data.purchaseSummary}
                              />
                              {!rule && (
                                <RuleSubtotals
                                  rows={compared.data.purchaseSummary.byRule}
                                  ruleHref={swapPeriodsHref}
                                  period="دوم"
                                />
                              )}
                            </>
                          ) : (
                            <div role="alert">
                              <p>دریافت آمار بازهٔ دوم ممکن نشد.</p>
                              <ButtonLink tone="quiet" href={historyHref(expanded, returnCursor)}>
                                تلاش دوباره
                              </ButtonLink>
                            </div>
                          )}
                        </div>
                      </div>
                    </section>
                  )}
                  {!compared && !rule && (
                    <RuleSubtotals rows={result.data.purchaseSummary.byRule} ruleHref={ruleHref} />
                  )}
                </div>
              )}
              {result.data.purchaseComparison && result.data.purchaseGroups && (
                <ComparePurchases
                  comparison={result.data.purchaseComparison}
                  groups={result.data.purchaseGroups}
                  context={pageContext(session)}
                  filters={historyParams(expanded, returnCursor)}
                />
              )}
              {result.data.rewards.length === 0 ? (
                <EmptyState title="در این فهرست امتیازی برای نمایش وجود ندارد" />
              ) : result.data.purchaseGroups ? (
                purchaseRows
              ) : (
                <ol className="divide-y divide-border">
                  {result.data.rewards.map(({ points: value, grantedAt, triggerEvent }, index) => (
                    <li
                      key={index}
                      className="flex flex-wrap items-center justify-between gap-3 py-3"
                    >
                      <div>
                        <p className="font-medium">{grantLabel[triggerEvent]}</p>
                        <time className="text-sm text-content-muted" dateTime={grantedAt}>
                          {formatJalaliDateTime(grantedAt)}
                        </time>
                      </div>
                      <strong className="tabular-nums">{points(value)} امتیاز</strong>
                    </li>
                  ))}
                </ol>
              )}
              {expanded && (result.data.previousCursor !== undefined || result.data.nextCursor) && (
                <nav aria-label="صفحه‌های سابقهٔ امتیازها" className="flex flex-wrap gap-2">
                  {result.data.previousCursor !== undefined && (
                    <ButtonLink
                      href={historyHref(true, result.data.previousCursor ?? undefined)}
                      tone="quiet"
                    >
                      نمایش امتیازهای جدیدتر
                    </ButtonLink>
                  )}
                  {result.data.nextCursor && (
                    <ButtonLink href={historyHref(true, result.data.nextCursor)} tone="quiet">
                      نمایش امتیازهای قدیمی‌تر
                    </ButtonLink>
                  )}
                </nav>
              )}
            </Section>
          </>
        ) : result.kind === 'INVALID_RANGE' ? (
          <div className="space-y-3">
            <p role="alert">
              بازهٔ تاریخ دریافت امتیاز خرید معتبر نیست. تاریخ پایان باید برابر یا پس از تاریخ آغاز
              باشد.
            </p>
            <ButtonLink href={clearDatesHref} tone="quiet">
              بازگشت به سابقهٔ خریدها
            </ButtonLink>
          </div>
        ) : result.kind === 'INVALID_HISTORY' ? (
          <div className="space-y-3">
            {result.correlationId ? (
              <ErrorState
                title={invalidHistoryLink}
                correlationId={result.correlationId}
                description="امتیازهای اخیر را دوباره باز کنید."
              />
            ) : (
              <p role="alert">{invalidHistoryLink}</p>
            )}
            <ButtonLink
              href={
                returnHref ??
                (detail || params.rule !== undefined
                  ? '/rewards#recent-grants'
                  : historyHref(false))
              }
              tone="quiet"
            >
              {returnHref ? 'بازگشت به سابقهٔ خریدها' : 'بازگشت به امتیازهای اخیر'}
            </ButtonLink>
          </div>
        ) : (
          <div id="recent-grants" className="space-y-3">
            <ErrorState title="دریافت امتیازها ممکن نشد" correlationId={result.correlationId} />
            {detail && (purchaseOutage || rule || review || returnHref) && (
              <>
                {rule && (
                  <p className="text-sm text-content-muted">
                    جزئیات کامل این خرید در دسترس نیست. در سابقه فقط سهم قاعدهٔ انتخابی نمایش داده
                    می‌شود.
                  </p>
                )}
                <ButtonLink href={backHref} tone="quiet">
                  بازگشت به سابقهٔ خریدها
                </ButtonLink>
              </>
            )}
            {retrySelection ? (
              <form
                method="get"
                action={
                  'pair' in retrySelection
                    ? '/rewards#purchase-comparison'
                    : '/rewards#recent-grants'
                }
              >
                <ContextField context={pageContext(session)} />
                {historyFields({
                  ...historyParams(expanded, returnCursor),
                  ...retrySelection,
                  ...retryIssuance,
                })}
                <Button type="submit" tone="quiet">
                  تلاش دوباره
                </Button>
              </form>
            ) : (
              <ButtonLink href={retryHistoryHref()} tone="quiet">
                تلاش دوباره
              </ButtonLink>
            )}
            {orderLookup && purchaseOutage && (
              <Section headingId="order-lookup" title="جست‌وجوی امتیاز یک سفارش">
                {personalHistory}
                {orderLookup}
                {reversalLookup}
              </Section>
            )}
          </div>
        )}
      </div>
    </AppShell>
  );
}
