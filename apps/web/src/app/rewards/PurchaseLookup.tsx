'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import { groupDigits, MINUS_SIGN, toPersianDigits } from '@/lib/format';
import type { PurchaseStatementResult } from '@/server/rewards';
import { Button } from '@/ui/action/Button';
import { controlClassName } from '@/ui/form/Field';
import { findPurchasePoints } from './actions';

const messages = {
  invalid: 'شناسهٔ کامل سفارش را با حروف بزرگ لاتین و ارقام انگلیسی وارد کنید.',
  missing: 'برای این شناسه در خریدهای شما صورت‌حساب آزمایشی پیدا نشد.',
  forbidden: 'به صورت‌حساب آزمایشی دسترسی ندارید.',
  unavailable: 'دریافت صورت‌حساب آزمایشی انجام نشد. کمی بعد دوباره تلاش کنید.',
};

function points(value: string): string {
  return value.startsWith('-')
    ? MINUS_SIGN + toPersianDigits(groupDigits(value.slice(1)))
    : toPersianDigits(groupDigits(value));
}

function PurchaseStatement({ result }: { result: PurchaseStatementResult }): React.JSX.Element {
  if (result.kind !== 'found')
    return <p role={result.kind === 'missing' ? 'status' : 'alert'}>{messages[result.kind]}</p>;
  const { originalPoints, compensationPoints, netPoints } = result.totals;
  return (
    <div role="status" className="space-y-2 rounded-md bg-surface-sunken p-3">
      <h3 className="font-bold">صورت‌حساب امتیاز آزمایشی این سفارش</h3>
      <p className="text-sm">
        این امتیازها به موجودی پاداش شما اضافه نمی‌شوند و قابل خرج یا تبدیل به اعتبار نیستند.
      </p>
      <dl className="grid gap-3 tabular-nums sm:grid-cols-3">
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
    </div>
  );
}

export function PurchaseLookup({
  statements,
  children,
}: {
  statements: boolean;
  children: ReactNode;
}): React.JSX.Element {
  const { pending } = useFormStatus();
  const [loading, setLoading] = useState(false);
  const [edited, setEdited] = useState(false);
  const [result, setResult] = useState<PurchaseStatementResult | null>(null);
  const busy = loading || pending;

  async function readStatement(form: FormData): Promise<void> {
    setLoading(true);
    setEdited(true);
    setResult(null);
    try {
      setResult(await findPurchasePoints(form, 'statement'));
    } catch (error) {
      unstable_rethrow(error);
      setResult({ kind: 'unavailable' });
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <Label id="order-label" htmlFor="orderId">
        شناسهٔ سفارش
      </Label>
      <p id="order-hint" className="text-sm text-content-muted">
        شناسهٔ کامل سفارش را وارد کنید. جست‌وجو همهٔ صفحه‌ها و تاریخ‌های خرید را در بر می‌گیرد.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          id="orderId"
          name="orderId"
          dir="ltr"
          required
          autoComplete="off"
          spellCheck={false}
          aria-labelledby="order-label"
          aria-describedby="order-hint"
          className={controlClassName}
          readOnly={busy}
          onChange={() => {
            setResult(null);
            setEdited(true);
          }}
        />
        <Button type="submit" disabled={busy}>
          جست‌وجوی امتیاز خرید
        </Button>
        {statements && (
          <Button
            type="button"
            tone="secondary"
            disabled={busy}
            onClick={(event) => {
              const form = event.currentTarget.form;
              if (form?.reportValidity()) void readStatement(new FormData(form));
            }}
          >
            {loading
              ? 'در حال دریافت…'
              : result?.kind === 'unavailable'
                ? 'تلاش دوباره برای دریافت صورت‌حساب'
                : 'صورت‌حساب امتیاز آزمایشی'}
          </Button>
        )}
      </div>

      {!edited && children}
      {statements && !busy && result && <PurchaseStatement result={result} />}
    </>
  );
}
