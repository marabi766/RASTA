import { groupDigits, toPersianDigits } from '@/lib/format';
import type { IssuanceHistory } from '@/server/rewards';

export function IssuancePoints({
  values,
}: {
  values: IssuanceHistory['summary'] | IssuanceHistory['history'][number];
}): React.JSX.Element {
  const compensation = String(values.compensationPoints);
  return (
    <dl className="grid gap-3 tabular-nums sm:grid-cols-3">
      <div>
        <dt className="text-sm text-content-muted">امتیاز اولیه</dt>
        <dd>{toPersianDigits(groupDigits(String(values.originalPoints)))}</dd>
      </div>
      <div>
        <dt className="text-sm text-content-muted">اصلاح بابت ابطال</dt>
        <dd>
          <bdi dir="ltr">
            {compensation === '0' ? '۰' : '−' + toPersianDigits(groupDigits(compensation.slice(1)))}
          </bdi>
        </dd>
      </div>
      <div>
        <dt className="text-sm text-content-muted">امتیاز باقی‌مانده</dt>
        <dd className="font-bold">
          {toPersianDigits(groupDigits(String(values.remainingPoints)))}
        </dd>
      </div>
    </dl>
  );
}
