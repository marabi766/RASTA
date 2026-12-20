import { groupDigits, toPersianDigits } from '@/lib/format';
import type { IssuanceHistory } from '@/server/rewards';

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
