'use client';

import { unstable_rethrow } from 'next/navigation';
import { useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { groupDigits, MINUS_SIGN, toPersianDigits } from '@/lib/format';
import type { PurchaseHistoryResult } from '@/server/rewards';
import { Button } from '@/ui/action/Button';

const messages = {
  forbidden: 'دسترسی به سابقهٔ آزمایشی خرید ممکن نیست. صفحه را تازه کنید.',
  stale: 'ادامهٔ این فهرست معتبر نیست. از ابتدا شروع کنید.',
  unavailable: 'دریافت این صفحه از سابقهٔ خرید انجام نشد.',
};

function points(value: string): string {
  return value.startsWith('-')
    ? MINUS_SIGN + toPersianDigits(groupDigits(value.slice(1)))
    : toPersianDigits(groupDigits(value));
}

export function PurchaseHistory({
  csrf,
  submission,
  loadAction,
}: {
  csrf: string;
  submission: string;
  loadAction: (form: FormData) => Promise<PurchaseHistoryResult>;
}): React.JSX.Element {
  const [result, setResult] = useState<PurchaseHistoryResult | 'loading' | null>(null);
  const [retry, setRetry] = useState<string>();

  async function load(continuation?: string): Promise<void> {
    setResult('loading');
    setRetry(continuation);
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    if (continuation) form.set('continuation', continuation);
    try {
      setResult(await loadAction(form));
    } catch (error) {
      unstable_rethrow(error);
      setResult({ kind: 'unavailable' });
    }
  }

  const page = result && result !== 'loading' && result.kind === 'page' ? result : null;
  const error = result && result !== 'loading' && result.kind !== 'page' ? result.kind : null;
  return (
    <section
      dir="rtl"
      aria-label="سابقهٔ آزمایشی خریدهای من"
      className="mb-4 space-y-3 rounded-lg bg-surface-sunken p-4 text-sm"
    >
      <h3 className="font-bold">سابقهٔ آزمایشی خریدهای من</h3>
      <p>
        سفارش‌های آزمایشی شما به ترتیب ثبت و بدون فیلترهای بالا نمایش داده می‌شوند. این امتیازها به
        موجودی پاداش شما اضافه نمی‌شوند و قابل خرج کردن نیستند.
      </p>

      {result === 'loading' && <p role="status">در حال دریافت سابقهٔ خرید…</p>}
      {error && <p role="alert">{messages[error]}</p>}
      {page && (
        <>
          <p role="status">
            {page.items.length
              ? `${toPersianDigits(String(page.items.length))} سفارش در این صفحه`
              : 'سفارش آزمایشی ثبت نشده است.'}
          </p>
          <ol className="space-y-3">
            {page.items.map(({ suffix, originalPoints, compensationPoints, netPoints }, index) => (
              <li key={index} className="space-y-2 border-t pt-2">
                <strong>
                  پایان شناسهٔ سفارش <bdi dir="ltr">{suffix}</bdi>
                </strong>
                <dl className="grid gap-2 tabular-nums sm:grid-cols-3">
                  <div>
                    <dt>امتیاز اولیه</dt>
                    <dd>{points(originalPoints)}</dd>
                  </div>
                  <div>
                    <dt>اصلاح امتیاز</dt>
                    <dd>
                      <bdi dir="ltr">{points(compensationPoints)}</bdi>
                    </dd>
                  </div>
                  <div>
                    <dt>امتیاز خالص</dt>
                    <dd className="font-bold">{points(netPoints)}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ol>
        </>
      )}
      {result !== 'loading' && error !== 'forbidden' && (
        <div className="flex flex-wrap gap-2">
          {page?.next && (
            <Button type="button" className="min-h-11" onClick={() => void load(page.next)}>
              صفحهٔ بعدی خریدها
            </Button>
          )}
          {error === 'unavailable' && (
            <Button type="button" className="min-h-11" onClick={() => void load(retry)}>
              تلاش دوباره
            </Button>
          )}
          {(error !== 'unavailable' || retry) && (
            <Button type="button" tone="secondary" className="min-h-11" onClick={() => void load()}>
              {result ? 'نمایش از ابتدا' : 'نمایش سابقهٔ آزمایشی خرید'}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
