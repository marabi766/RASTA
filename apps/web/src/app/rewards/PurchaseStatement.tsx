'use client';

import { unstable_rethrow } from 'next/navigation';
import { useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { groupDigits, MINUS_SIGN, toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import type { PurchasePoints } from '@/server/rewards';
import { Button } from '@/ui/action/Button';
import { submitPurchaseStatementRefresh } from './actions';

export const fixtureNotice =
  'این امتیازها به موجودی پاداش شما اضافه نمی‌شوند و قابل خرج یا تبدیل به اعتبار نیستند.';

export function statementPoints(value: string): string {
  return value.startsWith('-')
    ? MINUS_SIGN + toPersianDigits(groupDigits(value.slice(1)))
    : toPersianDigits(groupDigits(value));
}

export function PointTotals({
  totals,
  perGrant = false,
}: {
  totals: PurchasePoints;
  perGrant?: boolean;
}): React.JSX.Element {
  return (
    <dl className="grid gap-3 wrap-anywhere tabular-nums sm:grid-cols-3">
      <div>
        <dt>امتیاز اولیه</dt>
        <dd>
          <bdi dir="ltr">{statementPoints(totals.originalPoints)}</bdi>
        </dd>
      </div>
      <div>
        <dt>{perGrant ? 'امتیاز کسرشده' : 'اصلاح امتیاز'}</dt>
        <dd>
          {totals.compensationPoints === null ? (
            'کسری ثبت نشده است'
          ) : (
            <bdi dir="ltr">{statementPoints(totals.compensationPoints)}</bdi>
          )}
        </dd>
      </div>
      <div>
        <dt>{perGrant ? 'امتیاز باقی‌مانده' : 'امتیاز خالص'}</dt>
        <dd className="font-bold">
          <bdi dir="ltr">{statementPoints(totals.netPoints)}</bdi>
        </dd>
      </div>
    </dl>
  );
}

export function PurchaseStatementRefresh({
  csrf,
  submission,
  sourceField,
  sourceHandle,
  statementHandle,
  onBlocked,
}: {
  csrf: string;
  submission: string;
  sourceField: 'evaluationHandle' | 'grantHandle';
  sourceHandle: string;
  statementHandle: string;
  onBlocked: (
    result: { kind: 'invalid' | 'forbidden' } | { kind: 'REFUSED'; reason: SessionRefusal },
  ) => void;
}): React.JSX.Element {
  type Result = Awaited<ReturnType<typeof submitPurchaseStatementRefresh>>;
  const [result, setResult] = useState<Result | { kind: 'loading' }>();
  const loading = result?.kind === 'loading';
  async function openStatement(): Promise<void> {
    if (loading) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    form.set(sourceField, sourceHandle);
    form.set('statementHandle', statementHandle);
    setResult({ kind: 'loading' });
    let response: Result;
    try {
      response = await submitPurchaseStatementRefresh(form);
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    if (response.kind === 'invalid' || response.kind === 'forbidden') {
      onBlocked({ kind: response.kind });
    } else if (response.kind === 'REFUSED' && response.reason !== 'SESSION_UNAVAILABLE') {
      onBlocked(response);
    } else {
      setResult(response);
    }
  }
  if (result?.kind === 'missing')
    return (
      <p role="status">
        صورت‌حساب این خرید پیدا نشد. {sourceField === 'grantHandle' ? 'پاداش' : 'ارزیابی'} را دوباره
        بررسی کنید.
      </p>
    );
  return (
    <div className="mt-2 space-y-2" aria-busy={loading}>
      <Button type="button" tone="secondary" disabled={loading} onClick={openStatement}>
        {loading
          ? 'در حال دریافت صورت‌حساب…'
          : result?.kind === 'found'
            ? 'به‌روزرسانی صورت‌حساب این خرید'
            : 'مشاهدهٔ صورت‌حساب امتیاز این خرید'}
      </Button>
      {result?.kind === 'found' ? (
        <div role="status" className="space-y-2">
          <strong>صورت‌حساب امتیاز آزمایشی این خرید</strong>
          <p className="text-sm">{fixtureNotice}</p>
          <PointTotals totals={result.totals} />
        </div>
      ) : result?.kind === 'REFUSED' ? (
        <p role="alert">{SESSION_REFUSAL_MESSAGES[result.reason]}</p>
      ) : result?.kind === 'unavailable' ? (
        <p role="alert">دریافت صورت‌حساب ممکن نشد. کمی بعد دوباره تلاش کنید.</p>
      ) : null}
    </div>
  );
}
