import { formatJalaliDateTime } from '@/lib/format';
import type { PurchaseGroup } from '@/server/rewards';
import { points } from './PurchasePointsOverview';

function signedPoints(value: number): string {
  const sign = value > 0 ? '+' : value < 0 ? '−' : '';
  return sign + points(Math.abs(value));
}

function GrantPoints({
  posted,
  reserved,
}: {
  posted: number;
  reserved?: number;
}): React.JSX.Element {
  const amount = <span className="tabular-nums">{points(posted)} امتیاز</span>;
  if (reserved === undefined) return amount;
  return (
    <dl className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
      <div>
        <dt className="text-xs text-content-muted">ثبت‌شده</dt>
        <dd>{amount}</dd>
      </div>
      <div>
        <dt className="text-xs text-content-muted">امتیاز رزروشده</dt>
        <dd>{points(reserved)}</dd>
      </div>
      <div>
        <dt className="text-xs text-content-muted">اختلاف با رزرو</dt>
        <dd>
          <bdi dir="ltr">{signedPoints(posted - reserved)}</bdi> امتیاز
        </dd>
      </div>
    </dl>
  );
}

function evaluationLabel(matches: boolean | undefined): string {
  if (matches === undefined) return 'تطبیق با ارزیابی اولیه نامشخص است';
  return matches ? 'مطابق با قواعد ارزیابی اولیه' : 'خارج از قواعد ارزیابی اولیه';
}

function reservationLabel(matches: boolean | undefined): string {
  if (matches === undefined) return 'تطبیق امتیاز با مقدار رزروشده نامشخص است';
  return matches
    ? 'امتیاز ثبت‌شده با مقدار رزروشده برابر است'
    : 'امتیاز ثبت‌شده با مقدار رزروشده مغایرت دارد';
}

export function GrantFacts({
  grant,
  detail,
}: {
  grant: PurchaseGroup['grants'][number];
  detail: boolean;
}): React.JSX.Element {
  const { grantedAt, matchesEvaluation, matchesReservationPoints, reservedPoints } = grant;
  const reserved = detail && matchesEvaluation ? reservedPoints : undefined;
  return (
    <>
      <time className="text-content-muted" dateTime={grantedAt}>
        {formatJalaliDateTime(grantedAt)}
      </time>
      <div>
        {detail && reserved === undefined && (
          <span className="text-xs text-content-muted">ثبت‌شده </span>
        )}
        <GrantPoints posted={grant.points} reserved={reserved} />
        {detail && (
          <p className="text-xs text-content-muted">{evaluationLabel(matchesEvaluation)}</p>
        )}
        {detail && matchesEvaluation && (
          <>
            {reserved === undefined && (
              <p className="text-xs text-content-muted">مقدار امتیاز رزروشده نامشخص است</p>
            )}
            <p
              className={
                matchesReservationPoints === false
                  ? 'text-xs font-medium'
                  : 'text-xs text-content-muted'
              }
            >
              {reservationLabel(matchesReservationPoints)}
            </p>
          </>
        )}
      </div>
    </>
  );
}
