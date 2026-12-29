'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { formatJalaliDateTime } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { PurchaseEvaluationItem } from '@/server/rewards';
import { Button } from '@/ui';
import {
  type PurchaseEvaluationsActionResult,
  submitPurchaseEvaluations,
  submitPurchaseStatementRefresh,
} from './actions';
import { fixtureNotice, PointTotals } from './PurchaseLookup';
import { points } from './PurchasePointsOverview';
import { AppliedReversal } from './ReviewedPurchases';

type Row = {
  reference: string | undefined;
  evaluatedAt: string;
  summary: React.ReactNode;
  recheck: React.ReactNode;
};
type View = {
  selected: number[];
  result?: PurchaseEvaluationsActionResult | { kind: 'loading' };
};
const errors = {
  invalid: 'انتخاب‌ها معتبر نیستند یا زمان بررسی گذشته است. صفحه را دوباره باز کنید.',
  forbidden: 'دسترسی به ارزیابی‌های خرید تأیید نشد. صفحه را دوباره باز کنید.',
  unavailable: 'دریافت نتیجهٔ ارزیابی‌ها ممکن نشد. کمی بعد دوباره تلاش کنید.',
};

function requiresReload(result: View['result']): boolean {
  return (
    result?.kind === 'invalid' ||
    result?.kind === 'forbidden' ||
    (result?.kind === 'REFUSED' && result.reason !== 'SESSION_UNAVAILABLE')
  );
}

function Outcome({ item }: { item: PurchaseEvaluationItem }): React.JSX.Element {
  if (item.kind === 'missing')
    return <p>نتیجه‌ای برای این ارزیابی پیدا نشد. وضعیت امتیاز مشخص نیست.</p>;
  if (item.kind === 'posted') {
    const { reversal } = item;
    return (
      <>
        <p>برای این خرید امتیاز ثبت شده است.</p>
        {reversal?.status === 'PENDING' ? (
          <p>درخواست برگشت در دست بررسی است.</p>
        ) : reversal?.status === 'REJECTED' ? (
          <p>درخواست برگشت رد شده است.</p>
        ) : reversal ? (
          <AppliedReversal reversal={reversal} />
        ) : null}
        {item.statementUnavailable && (
          <p role="alert">
            صورت‌حساب این خرید در دسترس نیست. کمی بعد ارزیابی را دوباره بررسی کنید.
          </p>
        )}
      </>
    );
  }
  const { evaluation, outstandingRuleCount, outstandingPoints, reversal } = item.notice;
  if (evaluation === 'NO_RULE') return <p>برای این خرید قاعدهٔ امتیازدهی اعمال نشده است.</p>;
  return (
    <>
      <p>
        {outstandingRuleCount === undefined
          ? 'خرید ارزیابی شده و هنوز امتیازی برای آن ثبت نشده است.'
          : `برای ${points(outstandingRuleCount)} قاعده هنوز امتیازی ثبت نشده است.`}
        {outstandingPoints !== undefined &&
          ` ${points(outstandingPoints)} امتیاز رزرو شده و در موجودی شما لحاظ نشده است.`}
      </p>
      {reversal && <AppliedReversal reversal={reversal} />}
    </>
  );
}

function EvaluationStatement({
  csrf,
  submission,
  evaluationHandle,
  statementHandle,
  onBlocked,
}: {
  csrf: string;
  submission: string;
  evaluationHandle: string;
  statementHandle: string;
  onBlocked: (result: PurchaseEvaluationsActionResult) => void;
}): React.JSX.Element {
  type Result = Awaited<ReturnType<typeof submitPurchaseStatementRefresh>>;
  const [result, setResult] = useState<Result | { kind: 'loading' }>();
  const loading = result?.kind === 'loading';
  async function openStatement(): Promise<void> {
    if (loading) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    form.set('evaluationHandle', evaluationHandle);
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
    } else if (response.kind === 'REFUSED' && requiresReload(response)) {
      onBlocked(response);
    } else {
      setResult(response);
    }
  }
  if (result?.kind === 'missing')
    return <p role="status">صورت‌حساب این خرید پیدا نشد. ارزیابی را دوباره بررسی کنید.</p>;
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

export function PurchaseEvaluations({
  csrf,
  submission,
  limit,
  rows,
}: {
  csrf: string;
  submission: string | undefined;
  limit: number;
  rows: Row[];
}): React.JSX.Element {
  const [view, setView] = useState<View>({ selected: [] });
  const { selected, result } = view;
  const loading = result?.kind === 'loading';
  const retry =
    result?.kind === 'unavailable' ||
    (result?.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE');
  const blocked = requiresReload(result);
  const canSelect = submission && rows.some((row) => row.reference);

  async function check(): Promise<void> {
    if (!submission || loading || blocked || !selected.length || selected.length > limit) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    for (const index of selected) {
      const reference = rows[index]?.reference;
      if (!reference) return;
      form.append('evaluationHandle', reference);
    }
    const request: View = { selected, result: { kind: 'loading' } };
    setView(request);
    let response: PurchaseEvaluationsActionResult;
    try {
      response = await submitPurchaseEvaluations(form);
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    setView((current) => {
      if (current !== request) return current;
      if (requiresReload(response)) return { selected: [], result: response };
      if (response.kind === 'batch' && response.items.length !== selected.length)
        return { selected, result: { kind: 'unavailable' } };
      return { selected, result: response };
    });
  }

  return (
    <>
      {canSelect && (
        <p className="mt-3 text-sm text-content-muted">
          برای بررسی دوباره، حداکثر {points(limit)} ارزیابی بدون امتیاز ثبت‌شده را انتخاب کنید. این
          بررسی موجودی را تغییر نمی‌دهد. ثبت برگشت هم به معنی کسر امتیاز نیست.
        </p>
      )}
      <ol className="mt-2 divide-y divide-border" aria-busy={loading}>
        {rows.map((row, index) => {
          const position = selected.indexOf(index);
          const label = `انتخاب ارزیابی ${points(index + 1)}`;
          const item = result?.kind === 'batch' ? result.items[position] : undefined;
          return (
            <li key={index} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <time dateTime={row.evaluatedAt}>{formatJalaliDateTime(row.evaluatedAt)}</time>
              {canSelect && row.reference && (
                <Label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    aria-label={label}
                    className="size-5 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    checked={position >= 0}
                    disabled={loading || blocked || (position < 0 && selected.length >= limit)}
                    onChange={() =>
                      setView({
                        // Keep page order even for identical timestamps or out-of-order clicks.
                        selected:
                          position < 0
                            ? [...selected, index].sort((a, b) => a - b)
                            : selected.filter((value) => value !== index),
                      })
                    }
                  />
                  {label}
                </Label>
              )}
              {item ? (
                <div className="rounded-lg bg-surface-sunken p-3">
                  <strong>نتیجهٔ بررسی دوباره</strong>
                  <Outcome item={item} />
                  {item.kind === 'posted' &&
                    item.statementHandle &&
                    row.reference &&
                    submission && (
                      <EvaluationStatement
                        key={item.statementHandle}
                        csrf={csrf}
                        submission={submission}
                        evaluationHandle={row.reference}
                        statementHandle={item.statementHandle}
                        onBlocked={(failure) =>
                          setView((current) =>
                            current === view ? { selected: [], result: failure } : current,
                          )
                        }
                      />
                    )}
                </div>
              ) : (
                row.summary
              )}
              {row.recheck}
            </li>
          );
        })}
      </ol>
      {canSelect && (
        <div className="my-3 flex flex-wrap items-center gap-3">
          <Button
            type="button"
            tone="secondary"
            disabled={loading || blocked || !selected.length}
            onClick={check}
          >
            {retry ? 'تلاش دوباره برای بررسی ارزیابی‌ها' : 'بررسی ارزیابی‌های انتخاب‌شده'}
          </Button>
          {result && result.kind !== 'loading' && result.kind !== 'batch' ? (
            <p role="alert">
              {result.kind === 'REFUSED'
                ? SESSION_REFUSAL_MESSAGES[result.reason]
                : errors[result.kind]}
            </p>
          ) : (
            <p role="status">
              {loading
                ? 'در حال بررسی ارزیابی‌ها…'
                : result?.kind === 'batch'
                  ? `نتیجهٔ ${points(selected.length)} ارزیابی در ردیف‌های انتخاب‌شده نمایش داده شد.`
                  : `${points(selected.length)} ارزیابی انتخاب شده است.`}
            </p>
          )}
        </div>
      )}
    </>
  );
}
