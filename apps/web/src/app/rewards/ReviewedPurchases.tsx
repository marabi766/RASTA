'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ContextField } from '@/app/ContextField';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button } from '@/ui';
import { controlClassName } from '@/ui/form/Field';
import {
  submitPurchaseReceipts,
  submitPurchaseReversalDetails,
  submitPurchaseReversalLookup,
  type PurchaseReceiptsActionResult,
  type PurchaseReversalDetailsActionResult as Details,
  type PurchaseReversalLookupActionResult as Lookup,
  type PurchaseReversalStatementActionResult as Statement,
  type PurchaseReversalsActionResult,
} from './actions';
import { GrantFacts } from './GrantFacts';
import { ReceiptConfirmation } from './PurchaseGrantDetails';
import {
  fixtureNotice,
  PointTotals,
  readReversalReceipt,
  ReversalReceiptResult,
  type ReversalReceipt,
} from './PurchaseLookup';
import { points } from './PurchasePointsOverview';

type LookupState = Lookup | ReversalReceipt | { kind: 'loading'; byReceipt: boolean } | null;
const lookupMessages = {
  invalid: 'شناسهٔ کامل برگشت تسویه را با حروف بزرگ لاتین و ارقام انگلیسی وارد کنید.',
  missing: 'برای این شناسه در خریدهای شما برگشت تأییدشده‌ای پیدا نشد.',
  forbidden: 'دسترسی به سابقهٔ خرید تأیید نشد. صفحه را دوباره باز کنید.',
  unavailable: 'دریافت اطلاعات برگشت ممکن نشد. کمی بعد دوباره تلاش کنید.',
};

function lookupLabel(result: LookupState): string {
  switch (result?.kind) {
    case 'loading':
      return result.byReceipt ? 'بررسی امتیاز خرید با شناسهٔ برگشت' : 'در حال بررسی…';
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

function receiptLabel(result: LookupState): string {
  if (result?.kind === 'loading' && result.byReceipt) return 'در حال بررسی رسید…';
  if (result?.kind !== 'receipt') return 'بررسی رسید کسر امتیاز با شناسهٔ برگشت';
  return result.result.kind === 'more'
    ? 'ادامهٔ بررسی رسید کسر امتیاز'
    : 'بررسی دوبارهٔ رسید کسر امتیاز';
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

function ReversalResult({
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

type Batch = Extract<PurchaseReversalsActionResult, { kind: 'batch' }>;
type DetailItem = Extract<Details, { kind: 'batch' }>['items'][number];
type SelectionRead = {
  source: Lookup | Batch;
  receiptHandle: string | undefined;
  result?: Details | { kind: 'loading' };
  receipts?: PurchaseReceiptsActionResult | { kind: 'loading' };
  statement?: { index: number; result: Statement | { kind: 'loading' }; continuation?: string };
};

function RefundStatement({
  result,
  heading: Heading,
  busy,
  onRead,
}: {
  result?: Statement | { kind: 'loading' };
  heading: 'h3' | 'h4';
  busy: boolean;
  onRead: () => void;
}): React.JSX.Element {
  return (
    <div className="space-y-2">
      {result?.kind === 'found' && (
        <div role="status" className="space-y-2 rounded-lg bg-surface-sunken p-4 text-sm">
          <Heading className="font-bold">صورت‌حساب آزمایشی امتیاز همین خرید</Heading>
          <PointTotals totals={result.totals} perGrant />
          <p>کسرهای ثبت‌شدهٔ همهٔ برگشت‌های این خرید در این جمع آمده است.</p>
          <p className="text-content-muted">{fixtureNotice}</p>
        </div>
      )}
      {result && result.kind !== 'found' && result.kind !== 'loading' && (
        <p role={result.kind === 'more' ? 'status' : 'alert'}>
          {result.kind === 'REFUSED'
            ? SESSION_REFUSAL_MESSAGES[result.reason]
            : result.kind === 'invalid'
              ? 'این انتخاب دیگر معتبر نیست. برگشت را دوباره بررسی کنید.'
              : result.kind === 'more'
                ? 'برای تطبیق این خرید باید بررسی پاداش‌های پیشین را ادامه دهید.'
                : result.kind === 'missing'
                  ? 'صورت‌حساب امتیاز این خرید تأیید نشد.'
                  : 'دریافت صورت‌حساب امتیاز این خرید ممکن نشد. دوباره تلاش کنید.'}
        </p>
      )}
      {result?.kind !== 'invalid' && (
        <Button type="button" tone="secondary" disabled={busy} onClick={onRead}>
          {result?.kind === 'loading'
            ? 'در حال بررسی صورت‌حساب…'
            : result?.kind === 'more'
              ? 'ادامهٔ بررسی صورت‌حساب این خرید'
              : result?.kind === 'found'
                ? 'به‌روزرسانی صورت‌حساب این خرید'
                : result
                  ? 'تلاش دوباره برای دریافت صورت‌حساب این خرید'
                  : 'مشاهدهٔ صورت‌حساب امتیاز این خرید'}
        </Button>
      )}
    </div>
  );
}

function AwardDetails({
  item,
  numbers,
  heading: Heading,
}: {
  item: DetailItem;
  numbers: number[];
  heading: 'h3' | 'h4';
}): React.JSX.Element {
  if (item.kind === 'missing')
    return <p role="status">در این بررسی پاداشی برای این برگشت تأیید نشد.</p>;
  if (item.kind === 'same')
    return <p>این خرید و کسرهای آن در نتیجهٔ برگشت {points(numbers[item.index]!)} آمده است.</p>;
  return (
    <div className="space-y-3 rounded-lg bg-surface-sunken p-4 text-sm">
      <AppliedReversal reversal={item.reversal} />
      <Heading className="font-bold">جمع امتیاز همین خرید</Heading>
      <PointTotals totals={item.totals} perGrant />
      <p className="text-content-muted">
        {item.outstandingRuleCount === 0
          ? 'پاداشی در انتظار ثبت نیست.'
          : item.outstandingPoints === undefined
            ? `پاداش ${points(item.outstandingRuleCount)} قاعده در انتظار ثبت است. مقدار امتیاز رزروشده نامشخص است.`
            : `${points(item.outstandingPoints)} امتیاز برای ${points(item.outstandingRuleCount)} قاعده رزرو شده و هنوز به موجودی اضافه نشده است.`}
      </p>
      <ol className="space-y-3">
        {item.grants.map((grant, index) => (
          <li key={index} className="space-y-2 rounded-md bg-surface-base p-3">
            <strong>پاداش {points(index + 1)}</strong>
            <GrantFacts grant={grant} detail />
            <PointTotals totals={grant.line} perGrant />
          </li>
        ))}
      </ol>
    </div>
  );
}

export function ReversalResults({
  source,
  csrf,
  submission,
  numbers,
  statements,
  onDenied,
}: {
  source: Lookup | Batch;
  csrf: string;
  submission: string;
  numbers?: number[];
  statements: boolean;
  onDenied: (failure: { kind: 'forbidden' } | Extract<Details, { kind: 'REFUSED' }>) => void;
}): React.JSX.Element {
  const [read, setRead] = useState<SelectionRead>();
  const active = read?.source === source ? read : undefined;
  const result = active?.result;
  const receipts = active?.receipts;
  const statement = active?.statement;
  const receiptHandle = active
    ? active.receiptHandle
    : source.kind === 'batch' || source.kind === 'found'
      ? source.receiptHandle
      : undefined;
  const rows = source.kind === 'batch' ? source.items : [source];
  // Only settled rows have a detail reference. Preserve their original input numbers across gaps.
  const selected = rows.flatMap((row, index) =>
    row.kind === 'found'
      ? [{ index, reference: row.detailRef, number: numbers?.[index] ?? 1 }]
      : [],
  );
  const receiptRows = rows.flatMap((row, index) =>
    row.kind === 'found' && row.reversal.status === 'APPLIED' && !row.reversal.hasPendingCase
      ? [index]
      : [],
  );
  const busy =
    result?.kind === 'loading' ||
    receipts?.kind === 'loading' ||
    statement?.result.kind === 'loading';

  async function checkStatement(index: number): Promise<void> {
    const row = rows[index];
    if (busy || !statements || row?.kind !== 'found') return;
    const continuation = statement?.index === index ? statement.continuation : undefined;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    form.set('reversalDetailRef', row.detailRef);
    if (continuation) form.set('statementContinuation', continuation);
    const request: SelectionRead = {
      source,
      receiptHandle,
      statement: { index, result: { kind: 'loading' } },
    };
    setRead(request);
    let response: Statement;
    try {
      response = await submitPurchaseReversalDetails(form, 'statement');
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    if (response.kind === 'forbidden') return onDenied({ kind: 'forbidden' });
    if (response.kind === 'REFUSED' && response.reason !== 'SESSION_UNAVAILABLE')
      return onDenied(response);
    const next =
      response.kind === 'more'
        ? response.recheckRef
        : response.kind === 'unavailable' || response.kind === 'REFUSED'
          ? continuation
          : undefined;
    setRead((current) =>
      current === request
        ? { ...request, statement: { index, result: response, continuation: next } }
        : current,
    );
  }

  async function load(): Promise<void> {
    if (busy || !selected.length) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    for (const row of selected) form.append('reversalDetailRef', row.reference);
    const request: SelectionRead = { source, receiptHandle, result: { kind: 'loading' } };
    setRead(request);
    let response: Details;
    try {
      response = await submitPurchaseReversalDetails(form);
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    if (response.kind === 'forbidden') return onDenied({ kind: 'forbidden' });
    if (response.kind === 'REFUSED' && response.reason !== 'SESSION_UNAVAILABLE')
      return onDenied(response);
    if (response.kind === 'batch' && response.items.length !== selected.length)
      response = { kind: 'unavailable' };
    setRead((current) => (current === request ? { ...request, result: response } : current));
  }

  async function checkReceipts(): Promise<void> {
    if (busy || !receiptHandle || !receiptRows.length) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    form.set('receiptHandle', receiptHandle);
    const request: SelectionRead = { source, receiptHandle, receipts: { kind: 'loading' } };
    setRead(request);
    let response: PurchaseReceiptsActionResult;
    try {
      response = await submitPurchaseReceipts(form, 'reversals');
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    if (response.kind === 'forbidden') return onDenied({ kind: 'forbidden' });
    if (response.kind === 'REFUSED' && response.reason !== 'SESSION_UNAVAILABLE')
      return onDenied(response);
    if (response.kind === 'batch' && response.receipts.length !== receiptRows.length)
      response = { kind: 'unavailable' };
    const nextHandle =
      response.kind === 'batch' || response.kind === 'more'
        ? response.recheckRef
        : response.kind === 'invalid'
          ? undefined
          : receiptHandle;
    setRead((current) =>
      current === request ? { source, receiptHandle: nextHandle, receipts: response } : current,
    );
  }

  function renderRow(row: Lookup, index: number): React.JSX.Element | null {
    const heading = numbers ? 'h4' : 'h3';
    const slot = receiptRows.indexOf(index);
    if (receipts && slot >= 0) {
      if (receipts.kind !== 'batch') return null;
      const receipt = receipts.receipts[slot];
      return receipt ? (
        <ReceiptConfirmation receiptRef={receipt}>
          <p className="text-sm">
            کسر کامل امتیازهای این خرید با ریز پاداش‌ها و نتیجهٔ خرید تطبیق داده شد.
          </p>
        </ReceiptConfirmation>
      ) : (
        <p role="status">برای این برگشت رسید کسر کامل امتیاز تأیید نشد.</p>
      );
    }
    if (row.kind !== 'found') return <ReversalResult result={row} totalsHeading={heading} />;
    // Replace the previous selection, including any balance or sibling offsets
    // from the same purchase. A failed refresh must not restore old points.
    if (statement && statement.index !== index) return null;
    // A detail read replaces the earlier snapshot, including on an unknown result or outage.
    if (result && result.kind !== 'batch') return null;
    const position = selected.findIndex((entry) => entry.index === index);
    const item = result?.items[position];
    if (result && !item) return null;
    return (
      <div className="space-y-2">
        {!statement &&
          (item ? (
            <AwardDetails
              item={item}
              numbers={selected.map((entry) => entry.number)}
              heading={heading}
            />
          ) : (
            <ReversalResult result={row} totalsHeading={heading} />
          ))}
        {statements && !receipts && (!item || item.kind === 'found') && (
          <RefundStatement
            result={statement?.result}
            heading={heading}
            busy={busy}
            onRead={() => void checkStatement(index)}
          />
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3" aria-busy={busy}>
      {selected.length > 0 && result?.kind !== 'invalid' && (
        <Button type="button" disabled={busy} onClick={() => void load()}>
          {result?.kind === 'loading'
            ? 'در حال دریافت جزئیات پاداش…'
            : result?.kind === 'batch'
              ? 'بررسی دوبارهٔ جزئیات پاداش خرید'
              : result
                ? 'تلاش دوباره برای دریافت جزئیات پاداش خرید'
                : 'نمایش جزئیات پاداش خرید'}
        </Button>
      )}
      {receiptHandle && receiptRows.length > 0 && (
        <div className="space-y-1">
          <Button type="button" disabled={busy} onClick={() => void checkReceipts()}>
            {receipts?.kind === 'loading'
              ? 'در حال بررسی رسید برگشت‌ها…'
              : receipts?.kind === 'more'
                ? 'ادامهٔ بررسی رسید برگشت‌ها'
                : receipts
                  ? 'بررسی دوبارهٔ رسید برگشت‌ها'
                  : 'بررسی رسید کسر امتیاز برگشت‌ها'}
          </Button>
          <p className="text-sm text-content-muted">
            فقط رسید آزمایشی برگشت‌های کامل و بدون پروندهٔ باز بررسی می‌شود. این بررسی امتیازی را
            تغییر نمی‌دهد.
          </p>
        </div>
      )}
      {receipts && receipts.kind !== 'batch' && receipts.kind !== 'loading' && (
        <p role={receipts.kind === 'more' ? 'status' : 'alert'}>
          {receipts.kind === 'REFUSED'
            ? SESSION_REFUSAL_MESSAGES[receipts.reason]
            : receipts.kind === 'invalid'
              ? 'این انتخاب دیگر معتبر نیست. برگشت را دوباره بررسی کنید.'
              : receiptMessages[receipts.kind]}
        </p>
      )}
      {result?.kind === 'batch' && result.balance !== undefined && (
        <div role="status" className="space-y-1">
          <p className="font-medium tabular-nums">
            موجودی هنگام بررسی {points(result.balance)} امتیاز
          </p>
          <p className="text-sm text-content-muted">
            امتیاز رزروشده جداگانه به موجودی اضافه نمی‌شود. امتیاز باقی‌مانده از امتیاز ثبت‌شده پس
            از کسرهای ثبت‌شدهٔ همهٔ برگشت‌های همان خرید به دست می‌آید.
          </p>
        </div>
      )}
      {result && result.kind !== 'loading' && result.kind !== 'batch' && (
        <p role="alert">
          {result.kind === 'REFUSED'
            ? SESSION_REFUSAL_MESSAGES[result.reason]
            : result.kind === 'invalid'
              ? 'این انتخاب دیگر معتبر نیست. برگشت را دوباره بررسی کنید.'
              : 'دریافت جزئیات پاداش خرید ممکن نشد. دوباره تلاش کنید.'}
        </p>
      )}
      {numbers ? (
        <ol className="space-y-3">
          {rows.map((row, index) => {
            const content = renderRow(row, index);
            return (
              content && (
                <li key={index}>
                  <h3 className="font-bold">نتیجهٔ برگشت {points(numbers[index]!)}</h3>
                  {content}
                </li>
              )
            );
          })}
        </ol>
      ) : (
        renderRow(rows[0]!, 0)
      )}
    </div>
  );
}

export function PurchaseReversalLookup({
  csrf,
  submission,
  receipts = false,
}: {
  csrf: string;
  submission: string;
  receipts?: boolean;
}): React.JSX.Element {
  const [result, setResult] = useState<LookupState>(null);
  const reference = useRef<HTMLInputElement>(null);
  const busy = result?.kind === 'loading';
  const evidence = result?.kind === 'receipt' ? result.result : result;
  const denied =
    evidence?.kind === 'forbidden' ||
    (evidence?.kind === 'REFUSED' && evidence.reason !== 'SESSION_UNAVAILABLE');
  const invalidReceipt = result?.kind === 'receipt' && result.result.kind === 'invalid';

  // The signed form can become stale in another tab before the page remounts.
  useEffect(() => {
    if (reference.current && denied) reference.current.value = '';
  }, [denied]);

  async function lookup(form: HTMLFormElement, byReceipt = false): Promise<void> {
    if (busy) return;
    const request = { kind: 'loading', byReceipt } as const;
    setResult(request);
    let response: Lookup | ReversalReceipt;
    try {
      response = byReceipt
        ? await readReversalReceipt(
            new FormData(form),
            result?.kind === 'receipt' ? result.handle : undefined,
          )
        : await submitPurchaseReversalLookup(new FormData(form));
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
        {receipts && ' برای بررسی رسید آزمایشی کسر کامل امتیاز، شناسهٔ سفارش لازم نیست.'}
      </p>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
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
        {receipts &&
          !denied &&
          !invalidReceipt &&
          !(result?.kind === 'found' && result.receiptHandle) && (
            <Button
              type="button"
              tone="secondary"
              disabled={busy}
              onClick={(event) => {
                const form = event.currentTarget.form;
                if (form?.reportValidity()) void lookup(form, true);
              }}
            >
              {receiptLabel(result)}
            </Button>
          )}
        <Button type="reset" tone="quiet">
          پاک کردن شناسه و نتیجه
        </Button>
      </div>
      {result?.kind === 'receipt'
        ? receipts && <ReversalReceiptResult {...result} />
        : result &&
          result.kind !== 'loading' && (
            <ReversalResults
              source={result}
              statements={receipts}
              csrf={csrf}
              submission={submission}
              onDenied={(failure) =>
                setResult((current) => (current === result ? failure : current))
              }
            />
          )}
    </form>
  );
}

export type ReviewedReceiptsRequest = {
  csrf: string;
  submission: string;
  handle: string;
  visibleGrants: number[][];
};

const ReviewedReceipts = createContext<readonly (string | null)[]>([]);
const receiptMessages = {
  loading: 'در حال تطبیق رسیدهای کسر امتیاز…',
  more: 'برای تطبیق رسیدها، بررسی سابقهٔ خرید را ادامه دهید.',
  invalid: 'اعتبار این درخواست پایان یافته است. خریدها را دوباره بررسی کنید.',
  forbidden: 'دسترسی به رسیدهای این خریدها تأیید نشد. صفحه را دوباره باز کنید.',
  unavailable: 'تطبیق رسیدهای این نوبت ممکن نشد. دوباره تلاش کنید.',
};

export function ReviewedPurchaseReceipt({ offset }: { offset: number }): React.JSX.Element | null {
  // Use the original review position even when a reversal filter hides other rows.
  const receipt = useContext(ReviewedReceipts)[offset];
  if (receipt === undefined) return null;
  return receipt === null ? (
    <p className="mt-2 text-sm text-content-muted">برای این خرید رسید تأییدشده‌ای پیدا نشد.</p>
  ) : (
    <ReceiptConfirmation receiptRef={receipt}>
      <p className="text-sm">
        کسر کامل امتیازهای این خرید با ریز پاداش‌ها و نتیجهٔ خرید تطبیق داده شد.
      </p>
    </ReceiptConfirmation>
  );
}

export function ReviewedPurchases({
  heading,
  context,
  refreshFields,
  receipts,
  pageSummary,
  options,
  navigation,
  children,
}: {
  heading: React.ReactNode;
  context: string;
  refreshFields: React.ReactNode;
  receipts?: ReviewedReceiptsRequest;
  pageSummary: string;
  options: { label: string; indices: number[]; summary: string }[];
  navigation: React.ReactNode;
  children: React.ReactElement[];
}): React.JSX.Element {
  const [selected, setSelected] = useState<number | null>(null);
  const active = selected === null ? undefined : options[selected];
  const visible = active ? children.filter((_, index) => active.indices.includes(index)) : children;
  const [result, setResult] = useState<PurchaseReceiptsActionResult | { kind: 'loading' }>();
  const handle = useRef(receipts?.handle);
  const busy = result?.kind === 'loading';
  const blocked =
    result?.kind === 'invalid' ||
    result?.kind === 'forbidden' ||
    (result?.kind === 'REFUSED' && result.reason !== 'SESSION_UNAVAILABLE');

  async function checkReceipts(): Promise<void> {
    if (!receipts || !handle.current || busy || blocked) return;
    const form = new FormData();
    form.set(CSRF_FIELD, receipts.csrf);
    form.set(SUBMISSION_FIELD, receipts.submission);
    form.set('receiptHandle', handle.current);
    setResult({ kind: 'loading' });
    try {
      const response = await submitPurchaseReceipts(form, receipts.visibleGrants);
      if (response.kind === 'batch') {
        if (response.receipts.length !== receipts.visibleGrants.length) {
          setResult({ kind: 'unavailable' });
          return;
        }
        handle.current = response.recheckRef;
      }
      setResult(response);
    } catch (error) {
      unstable_rethrow(error);
      setResult({ kind: 'unavailable' });
    }
  }

  return (
    <>
      <section className="mb-3 space-y-3 rounded-lg bg-surface-sunken p-4 text-sm">
        {heading}
        {receipts && (
          <div dir="rtl" className="space-y-2" aria-busy={busy}>
            <Button
              type="button"
              tone="secondary"
              className="min-h-11"
              disabled={busy || blocked}
              onClick={() => void checkReceipts()}
            >
              {result ? 'بررسی دوبارهٔ رسیدهای کسر امتیاز' : 'دریافت رسیدهای کسر امتیاز این نوبت'}
            </Button>
            <p className="text-content-muted">
              رسیدهای آزمایشی همهٔ خریدهای این نوبت، حتی خریدهای پنهان‌شده با فیلتر، بررسی می‌شوند.
              این بررسی امتیازی ثبت یا کسر نمی‌کند و اعتبار قابل‌خرج ایجاد نمی‌کند.
            </p>
            {result && (
              <p role="status" aria-atomic="true">
                {result.kind === 'batch'
                  ? `برای ${points(result.receipts.filter(Boolean).length)} خرید از ${points(receipts.visibleGrants.length)} خرید این نوبت رسید تأییدشده پیدا شد.`
                  : result.kind === 'REFUSED'
                    ? SESSION_REFUSAL_MESSAGES[result.reason]
                    : receiptMessages[result.kind]}
              </p>
            )}
          </div>
        )}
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
      <ReviewedReceipts.Provider value={result?.kind === 'batch' ? result.receipts : []}>
        {visible.length > 0 && <ol className="space-y-3">{visible}</ol>}
      </ReviewedReceipts.Provider>
    </>
  );
}
