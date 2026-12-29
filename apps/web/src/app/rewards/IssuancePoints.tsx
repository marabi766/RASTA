import { groupDigits, toPersianDigits } from '@/lib/format';
import type { IssuanceBreakdown, IssuanceHistory, IssuanceNavigation } from '@/server/rewards';
import { ButtonLink } from '@/ui/action/Button';

type IssuanceFilter = IssuanceNavigation['issuance'];

export function IssuanceFilters({
  history,
  navigation: { issuance: filter, issuancePage: page },
  paged,
  href,
}: {
  history: IssuanceHistory['history'];
  navigation: IssuanceNavigation;
  paged: boolean;
  href: (issuance?: IssuanceFilter, issuancePage?: string) => string;
}): React.JSX.Element {
  // Only a complete, unfiltered response can supply status counts. History
  // rows do not carry the original grant needed to count capped awards.
  const showCounts = !paged && (!filter || filter === 'retained');
  const retained = history.filter((row) => row.compensationPoints === 0).length;
  const options = [
    { value: undefined, label: 'همه', count: history.length },
    { value: 'retainedOnly', label: 'دارای امتیاز باقی‌مانده در کل سابقه', count: retained },
    {
      value: 'compensated',
      label: 'باطل‌شده با کسر کامل امتیاز',
      count: history.length - retained,
    },
    { value: 'retained', label: 'با امتیاز باقی‌مانده', count: retained },
    { value: 'cappedOnly', label: 'کاهش‌یافته بابت سقف', count: undefined },
    { value: 'cappedRetained', label: 'مشمول سقف با امتیاز باقی‌مانده', count: undefined },
    { value: 'cappedCompensated', label: 'مشمول سقف با کسر کامل امتیاز', count: undefined },
  ] as const;
  return (
    <nav aria-label="فیلتر سابقهٔ صدور" className="flex flex-wrap gap-2">
      {options.map(({ value, label, count }) => (
        <ButtonLink
          key={value ?? 'all'}
          href={href(value, value === filter ? page : undefined)}
          tone={filter === value ? 'primary' : 'secondary'}
          aria-current={filter === value ? 'true' : undefined}
        >
          {label}
          {showCounts && count !== undefined && ' (' + toPersianDigits(String(count)) + ')'}
          {value === 'retained' && ' — بررسی صفحه‌به‌صفحه'}
        </ButtonLink>
      ))}
    </nav>
  );
}

function deduction(points: string): React.JSX.Element {
  // The cap is an unsigned reduction, whereas a reversal is already signed.
  const magnitude = points.replace(/^-/, '');
  return (
    <bdi dir="ltr">{magnitude === '0' ? '۰' : '−' + toPersianDigits(groupDigits(magnitude))}</bdi>
  );
}

export function IssuancePoints(
  props:
    | {
        values: IssuanceBreakdown | IssuanceHistory['summary'] | IssuanceHistory['history'][number];
        statement?: boolean;
      }
    | { originalPoints: number },
): React.JSX.Element {
  const breakdown = 'values' in props && 'grantPoints' in props.values ? props.values : null;
  const original = 'values' in props ? props.values.originalPoints : props.originalPoints;
  const compensation = 'values' in props ? String(props.values.compensationPoints) : null;
  const unavailable = 'در دسترس نیست';
  return (
    <dl
      className={
        breakdown
          ? 'grid gap-3 tabular-nums sm:grid-cols-2 lg:grid-cols-5'
          : 'grid gap-3 tabular-nums sm:grid-cols-3'
      }
    >
      {breakdown && (
        <>
          <div>
            <dt className="text-sm text-content-muted">امتیاز پیش از اعمال سقف</dt>
            <dd>{toPersianDigits(groupDigits(breakdown.grantPoints))}</dd>
          </div>
          <div>
            <dt className="text-sm text-content-muted">کاهش بابت سقف</dt>
            <dd>{deduction(breakdown.capReductionPoints)}</dd>
          </div>
        </>
      )}
      <div>
        <dt className="text-sm text-content-muted">
          {breakdown || ('values' in props && props.statement)
            ? 'امتیاز ثبت‌شده پس از اعمال سقف'
            : 'امتیاز اولیه'}
        </dt>
        <dd>{toPersianDigits(groupDigits(String(original)))}</dd>
      </div>
      <div>
        <dt className="text-sm text-content-muted">اصلاح بابت ابطال</dt>
        <dd>{compensation === null ? unavailable : deduction(compensation)}</dd>
      </div>
      <div>
        <dt className="text-sm text-content-muted">امتیاز باقی‌مانده</dt>
        <dd className="font-bold">
          {'values' in props
            ? toPersianDigits(groupDigits(String(props.values.remainingPoints)))
            : unavailable}
        </dd>
      </div>
    </dl>
  );
}

export function IssuanceSubtotal({
  rows,
  filtered,
  paged,
}: {
  rows: IssuanceHistory['history'];
  filtered: boolean;
  paged: boolean;
}): React.JSX.Element {
  let original = 0n;
  let compensation = 0n;
  for (const row of rows) {
    original += BigInt(row.originalPoints);
    compensation += BigInt(row.compensationPoints);
  }
  const count = toPersianDigits(groupDigits(String(rows.length)));
  return (
    <>
      <h3 className="font-semibold">
        جمع امتیازهای {count} مورد{filtered && ' انتخاب‌شده'}
        {paged && ' در این صفحه'}
      </h3>
      <IssuancePoints
        values={{
          originalPoints: original.toString(),
          compensationPoints: compensation.toString(),
          remainingPoints: (original + compensation).toString(),
        }}
      />
    </>
  );
}
