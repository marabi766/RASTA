'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { ContextField } from '@/app/ContextField';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button } from '@/ui';
import { controlClassName } from '@/ui/form/Field';
import {
  submitPurchaseReversalLookup,
  type PurchaseReversalLookupActionResult as Lookup,
} from './actions';
import { PointTotals } from './PurchaseLookup';

type LookupState = Lookup | { kind: 'loading' } | null;
const lookupMessages = {
  invalid: 'شناسهٔ کامل برگشت تسویه را با حروف بزرگ لاتین و ارقام انگلیسی وارد کنید.',
  missing: 'برای این شناسه در خریدهای شما برگشت تأییدشده‌ای پیدا نشد.',
  forbidden: 'دسترسی به سابقهٔ خرید تأیید نشد. صفحه را دوباره باز کنید.',
  unavailable: 'دریافت اطلاعات برگشت ممکن نشد. کمی بعد دوباره تلاش کنید.',
};

function lookupLabel(result: LookupState): string {
  switch (result?.kind) {
    case 'loading':
      return 'در حال بررسی…';
    case 'unavailable':
      return 'تلاش دوباره برای بررسی برگشت';
    case 'pending':
    case 'unposted':
    case 'found':
      return 'بررسی دوبارهٔ برگشت';
    default:
      return 'بررسی امتیاز خرید با شناسهٔ برگشت';
  }
}

export function AppliedReversal({
  reversal,
}: {
  reversal: Extract<Lookup, { kind: 'unposted' }>['reversal'];
}): React.JSX.Element {
  return (
    <p>
      {reversal.status === 'APPLIED'
        ? 'برگشت کل مبلغ تسویه ثبت شده است.'
        : 'برگشت بخشی از مبلغ تسویه ثبت شده است.'}
      {reversal.hasPendingCase && ' درخواست دیگری هم در دست بررسی است.'}
    </p>
  );
}

export function RefundPoints({
  totals,
  lines,
}: Pick<Extract<Lookup, { kind: 'found' }>, 'totals' | 'lines'>): React.JSX.Element {
  return (
    <>
      <PointTotals totals={totals} perGrant />
      {lines.length > 1 && (
        <ol className="space-y-3">
          {lines.map((line, index) => (
            <li key={index} className="space-y-1">
              <strong>پاداش {toPersianDigits(String(index + 1))}</strong>
              <PointTotals totals={line} perGrant />
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

export function ReversalResult({
  result,
  totalsHeading: TotalsHeading = 'h3',
}: {
  result: Lookup;
  totalsHeading?: 'h3' | 'h4';
}): React.JSX.Element {
  if (result.kind !== 'found' && result.kind !== 'unposted' && result.kind !== 'pending') {
    return (
      <p role="alert">
        {result.kind === 'REFUSED'
          ? SESSION_REFUSAL_MESSAGES[result.reason]
          : lookupMessages[result.kind]}
      </p>
    );
  }
  return (
    <div role="status" className="space-y-3 rounded-lg bg-surface-sunken p-4 text-sm">
      {result.kind === 'pending' ? (
        <p>درخواست برگشت با این شناسه در دست بررسی است.</p>
      ) : (
        <AppliedReversal reversal={result.reversal} />
      )}
      {result.kind === 'found' ? (
        <>
          <TotalsHeading className="font-bold">جمع امتیاز همین خرید</TotalsHeading>
          <p>
            این جمع همهٔ برگشت‌های این خرید را پوشش می‌دهد. هر کسر ثبت‌شده فقط یک بار در آن حساب
            می‌شود.
          </p>
          <RefundPoints totals={result.totals} lines={result.lines} />
        </>
      ) : (
        <p>
          {result.kind === 'pending' && result.hasGrant
            ? 'برای این خرید امتیاز ثبت شده است.'
            : 'این خرید ارزیابی شده است. هنوز امتیازی برای آن ثبت نشده است.'}
        </p>
      )}
    </div>
  );
}

export function PurchaseReversalLookup({
  csrf,
  submission,
}: {
  csrf: string;
  submission: string;
}): React.JSX.Element {
  const [result, setResult] = useState<LookupState>(null);
  const reference = useRef<HTMLInputElement>(null);
  const busy = result?.kind === 'loading';

  // The signed form can become stale in another tab before the page remounts.
  useEffect(() => {
    if (
      reference.current &&
      (result?.kind === 'forbidden' ||
        (result?.kind === 'REFUSED' && result.reason !== 'SESSION_UNAVAILABLE'))
    ) {
      reference.current.value = '';
    }
  }, [result]);

  async function lookup(form: HTMLFormElement): Promise<void> {
    if (busy) return;
    const request = { kind: 'loading' } as const;
    setResult(request);
    let response: Lookup;
    try {
      response = await submitPurchaseReversalLookup(new FormData(form));
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    // An edit, reset or newer request retires this snapshot, even for the same ID.
    setResult((current) => (current === request ? response : current));
  }

  return (
    <form
      method="post"
      dir="rtl"
      aria-busy={busy}
      className="mb-4 space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        void lookup(event.currentTarget);
      }}
      onReset={() => setResult(null)}
    >
      <input type="hidden" name={CSRF_FIELD} value={csrf} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submission} />
      <Label id="reversal-label" htmlFor="reversalId">
        شناسهٔ برگشت تسویه
      </Label>
      <p className="text-sm text-content-muted" id="reversal-hint">
        شناسهٔ کامل برگشت تسویه را وارد کنید. وضعیت برگشت را حتی پیش از ثبت امتیاز خرید می‌توانید
        بررسی کنید.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          ref={reference}
          id="reversalId"
          name="reversalId"
          aria-labelledby="reversal-label"
          aria-describedby="reversal-hint"
          dir="ltr"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          required
          onChange={() => setResult(null)}
          className={controlClassName}
        />
        <Button type="submit" disabled={busy}>
          {lookupLabel(result)}
        </Button>
        <Button type="reset" tone="quiet">
          پاک کردن شناسه و نتیجه
        </Button>
      </div>
      {result && result.kind !== 'loading' && <ReversalResult result={result} />}
    </form>
  );
}

export function ReviewedPurchases({
  heading,
  context,
  refreshFields,
  pageSummary,
  options,
  navigation,
  children,
}: {
  heading: React.ReactNode;
  context: string;
  refreshFields: React.ReactNode;
  pageSummary: string;
  options: { label: string; indices: number[]; summary: string }[];
  navigation: React.ReactNode;
  children: React.ReactElement[];
}): React.JSX.Element {
  const [selected, setSelected] = useState<number | null>(null);
  const active = selected === null ? undefined : options[selected];
  const visible = active ? children.filter((_, index) => active.indices.includes(index)) : children;

  return (
    <>
      <section className="mb-3 space-y-3 rounded-lg bg-surface-sunken p-4 text-sm">
        {heading}
        {refreshFields && (
          <form
            method="get"
            action="/rewards#recent-grants"
            className="flex flex-wrap items-center gap-2"
          >
            <ContextField context={context} />
            {refreshFields}
            <Button type="submit" tone="secondary" className="min-h-11">
              بررسی دوبارهٔ همین خریدها
            </Button>
            <span className="text-content-muted">
              وضعیت برگشت همهٔ خریدهای این نوبت با بررسی قبلی مقایسه می‌شود.
            </span>
          </form>
        )}
        <div
          role="group"
          aria-label="نمایش خریدها بر اساس وضعیت برگشت"
          className="flex flex-wrap gap-2"
        >
          <Button
            type="button"
            tone={active ? 'secondary' : 'primary'}
            className="min-h-11"
            aria-pressed={!active}
            onClick={() => setSelected(null)}
          >
            همهٔ خریدهای این صفحه
          </Button>
          {options.map(({ label }, index) => (
            <Button
              key={label}
              type="button"
              tone={selected === index ? 'primary' : 'secondary'}
              className="min-h-11 tabular-nums"
              aria-pressed={selected === index}
              onClick={() => setSelected(index)}
            >
              {label}
            </Button>
          ))}
        </div>
        <p role="status" aria-atomic="true">
          <strong className="block tabular-nums">{active?.summary ?? pageSummary}</strong>
          {active && !visible.length && (
            <span>در این نوبت بررسی، خریدی با این وضعیت پیدا نشد.</span>
          )}
        </p>
        <p className="text-content-muted">
          این جمع فقط شامل امتیازهای ثبت‌شدهٔ همین فهرست است و موجودی حساب یا میزان کسر امتیاز را
          نشان نمی‌دهد. یک خرید ممکن است هم برگشت ثبت‌شده و هم درخواست در دست بررسی داشته باشد. این
          وضعیت به معنی کسر امتیاز نیست.
        </p>
        {navigation}
      </section>
      {visible.length > 0 && <ol className="space-y-3">{visible}</ol>}
    </>
  );
}
