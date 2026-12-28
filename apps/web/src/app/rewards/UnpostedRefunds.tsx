'use client';

import { unstable_rethrow } from 'next/navigation';
import { useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { formatJalaliDateTime } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button } from '@/ui/action/Button';
import { submitUnpostedRefund, type UnpostedRefundActionResult } from './actions';
import { points } from './PurchasePointsOverview';
import { AppliedReversal } from './ReviewedPurchases';

type Position = { token: string; offset: number };
type Request = {
  page: Position;
  previous: Position[];
  selection?: { token: string; number: number };
};
type View = { request: Request; result: UnpostedRefundActionResult | { kind: 'loading' } };

const messages = {
  forbidden: 'دسترسی به سابقهٔ خرید تأیید نشد. صفحهٔ پاداش‌ها را دوباره باز کنید.',
  stale: 'این فهرست دیگر معتبر نیست. صفحهٔ پاداش‌ها را دوباره باز کنید.',
  changed: 'اطلاعات خرید تغییر کرده است. فهرست برگشت‌ها را دوباره بررسی کنید.',
  malformed: 'اطلاعات برگشت‌ها قابل تأیید نیست. کمی بعد دوباره تلاش کنید.',
  unavailable: 'دریافت اطلاعات برگشت ممکن نشد. کمی بعد دوباره تلاش کنید.',
};

function EvaluationTime({ value }: { value: string }): React.JSX.Element {
  return (
    <p className="text-sm text-content-muted">
      زمان ارزیابی خرید <time dateTime={value}>{formatJalaliDateTime(value)}</time>
    </p>
  );
}

export function UnpostedRefunds({
  csrf,
  submission,
  start,
}: {
  csrf: string;
  submission: string;
  start: string;
}): React.JSX.Element {
  const [view, setView] = useState<View | null>(null);
  const first: Request = { page: { token: start, offset: 0 }, previous: [] };
  const { page, previous, selection } = view?.request ?? first;
  const prior = previous.at(-1);
  const result = view?.result;
  const loading = result?.kind === 'loading';
  const retryable =
    result?.kind === 'unavailable' ||
    result?.kind === 'malformed' ||
    (result?.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE');

  async function load(request: Request): Promise<void> {
    if (loading) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    form.set('refundRef', request.selection?.token ?? request.page.token);
    // Keep only sealed positions. Returning to a list must recheck its owner and rows.
    const pending: View = { request, result: { kind: 'loading' } };
    setView(pending);
    let response: UnpostedRefundActionResult;
    try {
      response = await submitUnpostedRefund(form);
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    setView((current) => (current === pending ? { request, result: response } : current));
  }

  const next =
    result?.kind === 'page' && result.nextPage
      ? { token: result.nextPage, offset: page.offset + result.items.length }
      : undefined;
  return (
    <section
      dir="rtl"
      aria-labelledby="unposted-refunds"
      aria-busy={loading}
      className="mb-4 space-y-3 rounded-lg bg-surface-sunken p-4 text-sm"
    >
      <h3 id="unposted-refunds" className="font-bold">
        برگشت‌های خرید پیش از ثبت امتیاز
      </h3>
      <p className="text-content-muted">
        این فهرست فقط خریدهایی را نشان می‌دهد که برگشت تسویه دارند و هنوز امتیازی برایشان ثبت نشده
        است. برگشت تسویه به معنی کسر امتیاز یا تغییر موجودی نیست.
      </p>
      {!result ? (
        <Button type="button" tone="secondary" onClick={() => void load(first)}>
          نمایش سابقهٔ برگشت‌ها
        </Button>
      ) : result.kind === 'loading' ? (
        <p role="status">در حال بررسی برگشت‌ها…</p>
      ) : result.kind === 'page' ? (
        <>
          {result.items.length === 0 ? (
            <p role="status">
              {prior
                ? 'در این صفحه برگشتی پیدا نشد.'
                : 'برگشتی برای خریدهای بدون امتیاز ثبت‌شده پیدا نشد.'}
            </p>
          ) : (
            <>
              <p role="status">صفحهٔ {points(previous.length + 1)}، از تازه‌ترین ارزیابی</p>
              <ol className="space-y-2">
                {result.items.map(({ evaluatedAt, reversal, lookupRef }, index) => {
                  const number = page.offset + index + 1;
                  return (
                    <li key={lookupRef} className="space-y-2 rounded-lg bg-surface-base p-3">
                      <EvaluationTime value={evaluatedAt} />
                      <AppliedReversal reversal={reversal} />
                      <Button
                        type="button"
                        tone="secondary"
                        onClick={() =>
                          void load({
                            page,
                            previous,
                            selection: { token: lookupRef, number },
                          })
                        }
                      >
                        بررسی خرید {points(number)}
                      </Button>
                    </li>
                  );
                })}
              </ol>
            </>
          )}
          <div className="flex flex-wrap gap-2">
            {prior && (
              <Button
                type="button"
                tone="secondary"
                onClick={() => void load({ page: prior, previous: previous.slice(0, -1) })}
              >
                صفحهٔ قبلی برگشت‌ها
              </Button>
            )}
            {next && (
              <Button
                type="button"
                tone="secondary"
                onClick={() => void load({ page: next, previous: [...previous, page] })}
              >
                صفحهٔ بعدی برگشت‌ها
              </Button>
            )}
            <Button type="button" tone="quiet" onClick={() => void load({ page, previous })}>
              به‌روزرسانی فهرست برگشت‌ها
            </Button>
          </div>
        </>
      ) : result.kind === 'detail' ? (
        <div role="status" className="space-y-2 rounded-lg bg-surface-base p-3">
          <h4 className="font-bold">بررسی خرید {selection && points(selection.number)}</h4>
          <EvaluationTime value={result.evaluatedAt} />
          <AppliedReversal reversal={result.reversal} />
          <p>
            برای این خرید {points(result.outstandingRuleCount)} قاعدهٔ امتیازدهی در نظر گرفته شده و
            هنوز امتیازی ثبت نشده است.
          </p>
          <p>
            {result.outstandingPoints === undefined
              ? 'مقدار امتیاز رزروشده نامشخص است.'
              : points(result.outstandingPoints) +
                ' امتیاز رزرو شده و در موجودی شما محاسبه نشده است.'}
          </p>
        </div>
      ) : (
        <p role="alert">
          {result.kind === 'REFUSED'
            ? SESSION_REFUSAL_MESSAGES[result.reason]
            : messages[result.kind]}
        </p>
      )}
      {view && (
        <div className="flex flex-wrap gap-2">
          {retryable && (
            <Button type="button" tone="secondary" onClick={() => void load(view.request)}>
              تلاش دوباره
            </Button>
          )}
          {selection && (result?.kind === 'detail' || result?.kind === 'changed' || retryable) && (
            <Button type="button" tone="secondary" onClick={() => void load({ page, previous })}>
              بازگشت به فهرست برگشت‌ها
            </Button>
          )}
          {prior && (result?.kind === 'stale' || retryable) && (
            <Button type="button" tone="secondary" onClick={() => void load(first)}>
              شروع از صفحهٔ اول
            </Button>
          )}
          <Button type="button" tone="quiet" onClick={() => setView(null)}>
            بستن سابقهٔ برگشت‌ها
          </Button>
        </div>
      )}
    </section>
  );
}
