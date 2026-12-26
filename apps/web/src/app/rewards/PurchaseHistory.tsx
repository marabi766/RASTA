'use client';

import { unstable_rethrow } from 'next/navigation';
import { useId, useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { groupDigits, MINUS_SIGN, toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import type { PurchaseHistoryResult, PurchaseStatementResult } from '@/server/rewards';
import { Button } from '@/ui/action/Button';
import { submitPurchaseStatementRefresh } from './actions';

const messages = {
  ...SESSION_REFUSAL_MESSAGES,
  forbidden: 'دسترسی به سابقهٔ آزمایشی خرید ممکن نیست. صفحه را تازه کنید.',
  stale: 'این سابقه دیگر معتبر نیست. از ابتدا شروع کنید.',
  unavailable: 'دریافت این صفحه از سابقهٔ خرید انجام نشد.',
};

function points(value: string): string {
  return value.startsWith('-')
    ? MINUS_SIGN + toPersianDigits(groupDigits(value.slice(1)))
    : toPersianDigits(groupDigits(value));
}

type HistoryPage = Extract<PurchaseHistoryResult, { kind: 'page' }>;
type HistoryItem = HistoryPage['items'][number];
type HistoryState =
  | (HistoryPage & { trail: readonly string[] })
  | { kind: 'unavailable'; trail: readonly string[] }
  | { kind: 'loading' | 'stale' | 'forbidden' | SessionRefusal };
type Totals = Extract<PurchaseStatementResult, { kind: 'found' }>['totals'];

const fields = [
  ['originalPoints', 'امتیاز اولیه'],
  ['compensationPoints', 'اصلاح امتیاز'],
  ['netPoints', 'امتیاز خالص'],
] as const;

function StatementPoints({
  totals,
  previous,
}: {
  totals: Totals;
  previous: Totals | null;
}): React.JSX.Element {
  const heading = useId();
  const changes =
    previous &&
    fields.map(([field, label]) => ({
      label,
      change: BigInt(totals[field]) - BigInt(previous[field]),
    }));
  return (
    <>
      <dl aria-label="امتیازهای فعلی سفارش" className="grid gap-2 tabular-nums sm:grid-cols-3">
        {fields.map(([field, label]) => (
          <div key={field}>
            <dt>{label}</dt>
            <dd className={field === 'netPoints' ? 'font-bold' : undefined}>
              <bdi dir="ltr">{points(totals[field])}</bdi>
            </dd>
          </div>
        ))}
      </dl>
      {changes && (
        <div className="mt-2 space-y-1">
          <p id={heading} className="font-bold">
            تغییر امتیازها از آخرین دریافت موفق
          </p>
          {changes.every(({ change }) => change === 0n) && (
            <p>امتیازهای این سفارش تغییری نکرده‌اند.</p>
          )}
          <dl aria-labelledby={heading} className="grid gap-2 tabular-nums sm:grid-cols-3">
            {changes.map(({ label, change }) => (
              <div key={label}>
                <dt className="text-content-muted">{label}</dt>
                <dd>
                  <bdi dir="ltr">
                    {change > 0n ? '+' : ''}
                    {points(String(change))}
                  </bdi>
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </>
  );
}

function HistoryRow({
  item,
  position,
  busy,
  refresh,
}: {
  item: HistoryItem;
  position: number;
  busy: boolean;
  refresh: (ref: string) => Promise<PurchaseStatementResult>;
}): React.JSX.Element {
  const [statement, setStatement] = useState<PurchaseStatementResult | 'loading'>({
    kind: 'found',
    totals: item,
  });
  const [previous, setPrevious] = useState<Totals | null>(null);

  async function update(): Promise<void> {
    // The initial row is the first successful read. Retries keep the last successful totals.
    if (statement !== 'loading' && statement.kind === 'found') setPrevious(statement.totals);
    setStatement('loading');
    setStatement(await refresh(item.refreshRef));
  }

  const label =
    statement !== 'loading' && statement.kind === 'unavailable'
      ? 'تلاش دوباره'
      : 'به‌روزرسانی صورت‌حساب';
  return (
    <li className="space-y-2 border-t pt-2">
      <strong>
        پایان شناسهٔ سفارش <bdi dir="ltr">{item.suffix}</bdi>
      </strong>
      <div role="status" aria-atomic="true">
        {statement === 'loading' ? (
          'در حال دریافت صورت‌حساب…'
        ) : statement.kind === 'found' ? (
          <StatementPoints totals={statement.totals} previous={previous} />
        ) : statement.kind === 'missing' ? (
          'صورت‌حساب آزمایشی این سفارش پیدا نشد.'
        ) : (
          'دریافت صورت‌حساب انجام نشد.'
        )}
      </div>
      <Button
        type="button"
        tone="secondary"
        className="min-h-11"
        disabled={busy}
        aria-label={label + ' برای سفارش ردیف ' + toPersianDigits(String(position))}
        onClick={() => void update()}
      >
        {label}
      </Button>
    </li>
  );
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
  const [result, setResult] = useState<HistoryState | null>(null);
  const [busy, setBusy] = useState(false);

  function historyForm(): FormData {
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    return form;
  }

  async function refresh(ref: string): Promise<PurchaseStatementResult> {
    setBusy(true);
    const form = historyForm();
    form.set('refreshRef', ref);
    try {
      const statement = await submitPurchaseStatementRefresh(form);
      if (statement.kind === 'REFUSED') {
        setResult({ kind: statement.reason });
        return { kind: 'forbidden' };
      }
      if (statement.kind === 'forbidden') setResult({ kind: 'forbidden' });
      if (statement.kind === 'invalid') setResult({ kind: 'stale' });
      return statement;
    } catch (error) {
      unstable_rethrow(error);
      return { kind: 'unavailable' };
    } finally {
      setBusy(false);
    }
  }

  // Each step holds only the opaque continuation into that page. Page one has no steps.
  async function load(trail: readonly string[] = []): Promise<void> {
    setResult({ kind: 'loading' });
    const continuation = trail.at(-1);
    const form = historyForm();
    if (continuation) form.set('continuation', continuation);
    let response: PurchaseHistoryResult;
    try {
      response = await loadAction(form);
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    if (response.kind === 'page') setResult({ ...response, trail });
    else if (response.kind === 'unavailable') setResult({ kind: 'unavailable', trail });
    else setResult({ kind: response.kind });
  }

  const page = result?.kind === 'page' ? result : null;
  const next = page?.next;
  const currentTrail = result?.kind === 'unavailable' ? result.trail : page?.trail;
  const error = result && result.kind !== 'loading' && result.kind !== 'page' ? result.kind : null;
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

      {result?.kind === 'loading' && <p role="status">در حال دریافت سابقهٔ خرید…</p>}
      {error && <p role="alert">{messages[error]}</p>}
      {page && (
        <>
          <p role="status">
            {page.items.length
              ? `${toPersianDigits(String(page.items.length))} سفارش در این صفحه`
              : 'سفارش آزمایشی ثبت نشده است.'}
          </p>
          <ol className="space-y-3">
            {page.items.map((item, index) => (
              <HistoryRow
                key={item.refreshRef}
                item={item}
                position={index + 1}
                busy={busy}
                refresh={refresh}
              />
            ))}
          </ol>
        </>
      )}
      {result?.kind !== 'loading' &&
        (!error ||
          error === 'stale' ||
          error === 'unavailable' ||
          error === 'SESSION_UNAVAILABLE') && (
          <div className="flex flex-wrap gap-2">
            {page && page.trail.length > 0 && (
              <Button
                type="button"
                tone="secondary"
                className="min-h-11"
                disabled={busy}
                onClick={() => void load(page.trail.slice(0, -1))}
              >
                صفحهٔ قبلی خریدها
              </Button>
            )}
            {page && next && (
              <Button
                type="button"
                className="min-h-11"
                disabled={busy}
                onClick={() => void load([...page.trail, next])}
              >
                صفحهٔ بعدی خریدها
              </Button>
            )}
            {currentTrail && (
              <Button
                type="button"
                tone={page ? 'secondary' : 'primary'}
                className="min-h-11"
                disabled={busy}
                onClick={() => void load(currentTrail)}
              >
                {page ? 'به‌روزرسانی خریدهای این صفحه' : 'تلاش دوباره'}
              </Button>
            )}
            {(!currentTrail || currentTrail.length > 0) && (
              <Button
                type="button"
                tone="secondary"
                className="min-h-11"
                disabled={busy}
                onClick={() => void load()}
              >
                {result ? 'نمایش از ابتدا' : 'نمایش سابقهٔ آزمایشی خرید'}
              </Button>
            )}
          </div>
        )}
    </section>
  );
}
