'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { useState, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { groupDigits, MINUS_SIGN, toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type {
  PurchaseLookupIntent,
  PurchaseLookupResult,
  PurchasePoints,
  PurchaseStatementResult,
} from '@/server/rewards';
import { Button } from '@/ui/action/Button';
import { controlClassName } from '@/ui/form/Field';
import {
  findPurchasePoints,
  submitPurchaseReceipt,
  type PurchaseReceiptActionResult,
} from './actions';
import {
  PurchaseCompensationReceipt,
  ReceiptConfirmation,
  receiptSearchMessage,
} from './PurchaseGrantDetails';

const messages = {
  invalid: 'شناسهٔ کامل سفارش را با حروف بزرگ لاتین و ارقام انگلیسی وارد کنید.',
  missing: 'برای این شناسه در خریدهای شما صورت‌حساب آزمایشی پیدا نشد.',
  forbidden: 'به صورت‌حساب آزمایشی دسترسی ندارید.',
  unavailable: 'دریافت صورت‌حساب آزمایشی انجام نشد. کمی بعد دوباره تلاش کنید.',
};
const outcomeMessages = {
  invalid: messages.invalid,
  missing: 'برای این شناسه در خریدهای شما نتیجهٔ آزمایشی پیدا نشد.',
  forbidden: 'به نتیجهٔ آزمایشی خرید دسترسی ندارید.',
  unavailable: 'دریافت نتیجهٔ آزمایشی خرید انجام نشد. کمی بعد دوباره تلاش کنید.',
};
const outcomeDescriptions = {
  POSTED: 'ثبت امتیاز این خرید تأیید شد.',
  COMPENSATED: 'کسر امتیاز این خرید تأیید شد.',
  NO_ELIGIBLE_RULE: 'هیچ قاعدهٔ امتیازدهی شامل این خرید نشد. امتیازی ثبت نشد.',
  REVERSED_BEFORE_AWARD: 'تسویهٔ این سفارش پیش از ثبت پاداش برگشت خورد. امتیازی ثبت نشد.',
};
export const fixtureNotice =
  'این امتیازها به موجودی پاداش شما اضافه نمی‌شوند و قابل خرج یا تبدیل به اعتبار نیستند.';

export type ReversalReceipt = {
  kind: 'receipt';
  result: PurchaseReceiptActionResult;
  handle?: string;
};

export async function readReversalReceipt(
  form: FormData,
  handle?: string,
): Promise<ReversalReceipt> {
  if (handle) {
    form.delete('reversalId');
    form.set('receiptHandle', handle);
  }
  let result: PurchaseReceiptActionResult;
  try {
    result = await submitPurchaseReceipt(form);
  } catch (error) {
    unstable_rethrow(error);
    result = { kind: 'unavailable' };
  }
  if ('recheckRef' in result) return { kind: 'receipt', result, handle: result.recheckRef };
  // A transient failure must never downgrade a pinned recheck to a new search.
  const retry =
    result.kind === 'missing' ||
    result.kind === 'unavailable' ||
    (result.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE');
  return { kind: 'receipt', result, ...(retry && handle && { handle }) };
}

const reversalReceiptMessages = {
  more: receiptSearchMessage,
  missing: 'برای این برگشت در خریدهای شما رسید تأییدشده‌ای پیدا نشد. کمی بعد دوباره بررسی کنید.',
  unavailable: 'تطبیق رسید با سفارش و ریز پاداش‌ها ممکن نشد. دوباره تلاش کنید.',
  invalid: 'شناسهٔ کامل برگشت تسویه را بررسی کنید. اگر مهلت بررسی تمام شده، صفحه را تازه کنید.',
  forbidden: 'دسترسی به رسید این خرید تأیید نشد. صفحه را دوباره باز کنید.',
};

export function ReversalReceiptResult({ result }: ReversalReceipt): React.JSX.Element {
  if (result.kind === 'confirmed')
    return (
      <ReceiptConfirmation receiptRef={result.receiptRef}>
        <p>کسر کامل امتیازهای خرید با نتیجهٔ سفارش و همهٔ ردیف‌های پاداش تطبیق دارد.</p>
        <p className="text-sm text-content-muted">{fixtureNotice}</p>
      </ReceiptConfirmation>
    );
  return (
    <p role={result.kind === 'missing' || result.kind === 'more' ? 'status' : 'alert'}>
      {result.kind === 'REFUSED'
        ? SESSION_REFUSAL_MESSAGES[result.reason]
        : reversalReceiptMessages[result.kind]}
    </p>
  );
}

function points(value: string): string {
  return value.startsWith('-')
    ? MINUS_SIGN + toPersianDigits(groupDigits(value.slice(1)))
    : toPersianDigits(groupDigits(value));
}

type FoundStatement = Extract<PurchaseStatementResult, { kind: 'found' }>;
type Totals = FoundStatement['totals'];
type Statement = {
  intent: PurchaseLookupIntent;
  result: PurchaseLookupResult | { kind: 'loading' };
  previous: FoundStatement | null;
};

function statementLabel(intent: PurchaseLookupIntent, statement: Statement | null): string {
  const breakdown = intent === 'breakdown';
  switch (statement?.intent === intent ? statement.result.kind : undefined) {
    case 'loading':
      return 'در حال دریافت…';
    case 'unavailable':
      if (intent === 'outcome') return 'تلاش دوباره برای دریافت نتیجهٔ خرید';
      return breakdown
        ? 'تلاش دوباره برای دریافت ریز پاداش‌ها'
        : 'تلاش دوباره برای دریافت صورت‌حساب';
    case 'found':
    case 'unposted':
      if (intent === 'outcome') return 'بررسی دوبارهٔ نتیجهٔ خرید';
      return breakdown ? 'بررسی دوبارهٔ ریز پاداش‌ها' : 'بررسی دوبارهٔ صورت‌حساب همین سفارش';
    default:
      if (intent === 'outcome') return 'نتیجهٔ آزمایشی خرید';
      return breakdown ? 'ریز پاداش‌های آزمایشی' : 'صورت‌حساب امتیاز آزمایشی';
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

function matchBreakdown(
  current: FoundStatement,
  previous: FoundStatement | null,
): PurchaseStatementResult {
  if (!current.lines?.length) return { kind: 'unavailable' };
  if (!previous) return current;
  if (previous.lines?.length !== current.lines.length) return { kind: 'unavailable' };

  // Keep the first posting order even when equal awards arrive in a different order.
  const byRef = new Map(current.lines.map((line) => [line.lineRef, line]));
  const lines: typeof current.lines = [];
  for (const original of previous.lines) {
    const line = byRef.get(original.lineRef);
    if (!line || line.originalPoints !== original.originalPoints) return { kind: 'unavailable' };
    lines.push(line);
  }
  return { ...current, lines };
}

function deductionChange(previous: Totals | undefined, current: Totals): string | null {
  if (!previous) return null;
  const offset = BigInt(previous.compensationPoints) - BigInt(current.compensationPoints);
  if (offset > 0n)
    return `از بررسی پیشین، ${points(offset.toString())} امتیاز آزمایشی دیگر از این پاداش کسر شده است.`;
  if (offset < 0n)
    return `کسری این پاداش نسبت به بررسی پیشین ${points((-offset).toString())} امتیاز آزمایشی کمتر شده است.`;
  return null;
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
          <bdi dir="ltr">{points(totals.originalPoints)}</bdi>
        </dd>
      </div>
      <div>
        <dt>{perGrant ? 'امتیاز کسرشده' : 'اصلاح امتیاز'}</dt>
        <dd>
          {totals.compensationPoints === null ? (
            'کسری ثبت نشده است'
          ) : (
            <bdi dir="ltr">{points(totals.compensationPoints)}</bdi>
          )}
        </dd>
      </div>
      <div>
        <dt>{perGrant ? 'امتیاز باقی‌مانده' : 'امتیاز خالص'}</dt>
        <dd className="font-bold">
          <bdi dir="ltr">{points(totals.netPoints)}</bdi>
        </dd>
      </div>
    </dl>
  );
}

export function PurchaseOutcomeSummary({
  result,
}: {
  result: Extract<PurchaseLookupResult, { status: string }>;
}): React.JSX.Element {
  return (
    <>
      <p>{outcomeDescriptions[result.status]}</p>
      {result.kind === 'found' && (
        <p>تعداد پاداش‌های ثبت‌شده: {points(String(result.grantCount))}</p>
      )}
    </>
  );
}

function PurchaseStatement({ intent, result, previous }: Statement): React.JSX.Element | null {
  if (result.kind === 'loading') return null;
  if ('status' in result)
    return (
      <div role="status" className="space-y-2 rounded-md bg-surface-sunken p-3">
        <h3 className="font-bold">نتیجهٔ آزمایشی این سفارش</h3>
        <PurchaseOutcomeSummary result={result} />
        {result.kind === 'found' && (
          <>
            <p className="text-sm">{fixtureNotice}</p>
            {previous && <p className="font-bold">{comparison(previous.totals, result.totals)}</p>}
            <PointTotals totals={result.totals} />
          </>
        )}
      </div>
    );
  if (result.kind !== 'found') {
    const errors = intent === 'outcome' ? outcomeMessages : messages;
    return <p role={result.kind === 'missing' ? 'status' : 'alert'}>{errors[result.kind]}</p>;
  }
  const previousLines = new Map(previous?.lines?.map((line) => [line.lineRef, line]));
  const details = (
    <div role="status" className="space-y-2 rounded-md bg-surface-sunken p-3">
      <h3 className="font-bold">صورت‌حساب امتیاز آزمایشی این سفارش</h3>
      <p className="text-sm">{fixtureNotice}</p>
      {previous && !result.lines && (
        <p className="font-bold">{comparison(previous.totals, result.totals)}</p>
      )}
      <PointTotals totals={result.totals} />
      {!result.lines && result.totals.netPoints === '0' && (
        <p className="text-sm">
          برای بررسی رسید کسر امتیاز، «ریز پاداش‌های آزمایشی» را انتخاب کنید.
        </p>
      )}
      {result.lines && (
        <ol aria-label="ریز پاداش‌ها به ترتیب ثبت" className="divide-y divide-border">
          {result.lines.map((line, index) => {
            const change = deductionChange(previousLines.get(line.lineRef), line);
            return (
              <li key={line.lineRef} className="space-y-1 py-2">
                <h4 className="font-bold">پاداش {points(String(index + 1))}</h4>
                {change && <p className="font-bold">{change}</p>}
                <PointTotals totals={line} perGrant />
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
  if (!result.lines || !result.receiptHandle) return details;
  return (
    <PurchaseCompensationReceipt key={result.receiptHandle} reference={result.receiptHandle}>
      {details}
    </PurchaseCompensationReceipt>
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

  async function readStatement(form: FormData, intent: PurchaseLookupIntent): Promise<void> {
    if (busy) return;
    const prior = statement?.intent === intent ? statement : null;
    const previous = prior?.result.kind === 'found' ? prior.result : (prior?.previous ?? null);
    const request: Statement = { intent, result: { kind: 'loading' }, previous };
    setStatement(request);
    setEdited(true);
    let result: PurchaseLookupResult;
    try {
      result = await findPurchasePoints(form, intent);
      if (intent === 'breakdown' && result.kind === 'found')
        result = matchBreakdown(result, previous);
    } catch (error) {
      unstable_rethrow(error);
      result = { kind: 'unavailable' };
    }
    // Only a transient failure can carry the last successful read into a retry.
    const baseline = result.kind === 'found' || result.kind === 'unavailable' ? previous : null;
    setStatement((current) =>
      current === request ? { intent, result, previous: baseline } : current,
    );
  }

  return (
    <>
      <Label id="order-label" htmlFor="orderId">
        شناسهٔ سفارش
      </Label>
      <p id="order-hint" className="text-sm text-content-muted">
        شناسهٔ کامل سفارش را وارد کنید. جست‌وجو همهٔ صفحه‌ها و تاریخ‌های خرید را در بر می‌گیرد.
      </p>
      <div className={statements ? 'grid gap-2 sm:grid-cols-2' : 'flex flex-col gap-2 sm:flex-row'}>
        <input
          id="orderId"
          name="orderId"
          dir="ltr"
          required
          autoComplete="off"
          spellCheck={false}
          aria-labelledby="order-label"
          aria-describedby="order-hint"
          className={`${controlClassName} col-span-full`}
          readOnly={busy}
          onChange={() => {
            setStatement(null);
            setEdited(true);
          }}
        />
        <Button type="submit" disabled={busy}>
          جست‌وجوی امتیاز خرید
        </Button>
        {statements &&
          (['outcome', 'statement', 'breakdown'] as const).map((intent) => (
            <Button
              key={intent}
              type="button"
              tone="secondary"
              disabled={busy}
              onClick={(event) => {
                const form = event.currentTarget.form;
                if (form?.reportValidity()) void readStatement(new FormData(form), intent);
              }}
            >
              {statementLabel(intent, statement)}
            </Button>
          ))}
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
