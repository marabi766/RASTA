import { groupDigits, toPersianDigits } from '@/lib/format';
import type { IssuanceHistory, IssuanceNavigation } from '@/server/rewards';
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
  // Only an unfiltered, complete response can supply counts for every mode.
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
          {showCounts && ' (' + toPersianDigits(String(count)) + ')'}
          {value === 'retained' && ' — بررسی صفحه‌به‌صفحه'}
        </ButtonLink>
      ))}
    </nav>
  );
}

export function IssuancePoints(
  props:
    | { values: IssuanceHistory['summary'] | IssuanceHistory['history'][number] }
    | { originalPoints: number },
): React.JSX.Element {
  const original = 'values' in props ? props.values.originalPoints : props.originalPoints;
  const compensation = 'values' in props ? String(props.values.compensationPoints) : null;
  const unavailable = 'در دسترس نیست';
  return (
    <dl className="grid gap-3 tabular-nums sm:grid-cols-3">
      <div>
        <dt className="text-sm text-content-muted">امتیاز اولیه</dt>
        <dd>{toPersianDigits(groupDigits(String(original)))}</dd>
      </div>
      <div>
        <dt className="text-sm text-content-muted">اصلاح بابت ابطال</dt>
        <dd>
          {compensation === null ? (
            unavailable
          ) : (
            <bdi dir="ltr">
              {compensation === '0'
                ? '۰'
                : '−' + toPersianDigits(groupDigits(compensation.slice(1)))}
            </bdi>
          )}
        </dd>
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
