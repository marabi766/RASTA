'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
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

type Totals = Extract<PurchaseStatementResult, { kind: 'found' }>['totals'];
type Statement = { result: PurchaseStatementResult | { kind: 'loading' }; previous: Totals | null };

function statementLabel(statement: Statement | null): string {
  switch (statement?.result.kind) {
    case 'loading':
      return 'در حال دریافت…';
    case 'unavailable':
      return 'تلاش دوباره برای دریافت صورت‌حساب';
    case 'found':
      return 'بررسی دوبارهٔ صورت‌حساب همین سفارش';
    default:
      return 'صورت‌حساب امتیاز آزمایشی';
  }
}

function comparison(previous: Totals, current: Totals): string {
  const offset = BigInt(previous.compensationPoints) - BigInt(current.compensationPoints);
  if (offset > 0n)
    return `از آخرین بررسی موفق، ${points(offset.toString())} امتیاز آزمایشی بابت اصلاح این سفارش کسر شده است.`;
  if (offset === 0n && previous.originalPoints === current.originalPoints)
    return 'امتیازهای این سفارش از آخرین بررسی موفق تغییری نکرده‌اند.';
  return 'صورت‌حساب این سفارش از آخرین بررسی موفق تغییر کرده است.';
}

function PurchaseStatement({ result, previous }: Statement): React.JSX.Element | null {
  if (result.kind === 'loading') return null;
  if (result.kind !== 'found')
    return <p role={result.kind === 'missing' ? 'status' : 'alert'}>{messages[result.kind]}</p>;
  const { originalPoints, compensationPoints, netPoints } = result.totals;
  return (
    <div role="status" className="space-y-2 rounded-md bg-surface-sunken p-3">
      <h3 className="font-bold">صورت‌حساب امتیاز آزمایشی این سفارش</h3>
      <p className="text-sm">
        این امتیازها به موجودی پاداش شما اضافه نمی‌شوند و قابل خرج یا تبدیل به اعتبار نیستند.
      </p>
      {previous && <p className="font-bold">{comparison(previous, result.totals)}</p>}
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
  children?: ReactNode;
}): React.JSX.Element {
  const { pending } = useFormStatus();
  const [edited, setEdited] = useState(false);
  const [statement, setStatement] = useState<Statement | null>(null);
  const busy = statement?.result.kind === 'loading' || pending;

  async function readStatement(form: FormData): Promise<void> {
    if (busy) return;
    const previous =
      statement?.result.kind === 'found' ? statement.result.totals : (statement?.previous ?? null);
    const request: Statement = { result: { kind: 'loading' }, previous };
    setStatement(request);
    setEdited(true);
    let result: PurchaseStatementResult;
    try {
      result = await findPurchasePoints(form, 'statement');
    } catch (error) {
      unstable_rethrow(error);
      result = { kind: 'unavailable' };
    }
    // Only a transient failure can carry the last successful read into a retry.
    const baseline = result.kind === 'found' || result.kind === 'unavailable' ? previous : null;
    setStatement((current) => (current === request ? { result, previous: baseline } : current));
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
            setStatement(null);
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
            {statementLabel(statement)}
          </Button>
        )}
      </div>

      {!edited && children}
      {statements && !busy && statement && <PurchaseStatement {...statement} />}
    </>
  );
}

export function PurchaseDetailLookup({
  csrf,
  submission,
  purchaseReturn,
  children,
}: {
  csrf: string;
  submission: string;
  purchaseReturn: string;
  children: ReactNode;
}): React.JSX.Element {
  const [edited, setEdited] = useState(false);
  const clearDetail = (): void => setEdited(true);

  // The detail includes its own refresh form, so keep it outside the lookup form.
  return (
    <>
      <form
        action={findPurchasePoints}
        className="mb-4 space-y-2"
        onChange={clearDetail}
        onSubmit={clearDetail}
      >
        <input type="hidden" name={CSRF_FIELD} value={csrf} />
        <input type="hidden" name={SUBMISSION_FIELD} value={submission} />
        <input type="hidden" name="purchaseReturn" value={purchaseReturn} />
        <p className="font-bold">بررسی خرید دیگر</p>
        <PurchaseLookup statements={false} />
      </form>
      {!edited && children}
    </>
  );
}
