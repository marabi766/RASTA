'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { createContext, useContext, useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button } from '@/ui';
import { ReceiptIdentifier } from '@/ui/text/Identifier';
import {
  type PurchaseDetailsActionResult,
  type PurchaseReceiptActionResult,
  submitPurchaseDetails,
  submitPurchaseReceipt,
} from './actions';
import { GrantFacts } from './GrantFacts';
import { points } from './PurchasePointsOverview';
import { PurchaseStatementRefresh } from './PurchaseStatement';

type View = {
  selected: string[];
  result?: PurchaseDetailsActionResult | { kind: 'loading' };
};

const Selection = createContext<{
  selected: readonly string[];
  disabled: boolean;
  limit: number;
  toggle: (reference: string) => void;
} | null>(null);

const errors = {
  invalid: 'یک یا چند پاداش قابل بررسی نیست. صفحه را تازه کنید و دوباره انتخاب کنید.',
  forbidden: 'دسترسی به پاداش‌های انتخاب‌شده تأیید نشد. صفحه را دوباره باز کنید.',
  unavailable: 'جزئیات پاداش‌ها در دسترس نیست. دوباره تلاش کنید.',
};

function requiresReload(result: View['result'] | PurchaseReceiptActionResult): boolean {
  return (
    result?.kind === 'invalid' ||
    result?.kind === 'forbidden' ||
    (result?.kind === 'REFUSED' && result.reason !== 'SESSION_UNAVAILABLE')
  );
}

type ReceiptView = {
  handle: string;
  result?: PurchaseReceiptActionResult | { kind: 'loading' };
};

export const receiptSearchMessage =
  'هنوز همهٔ خریدهای شما بررسی نشده‌اند. برای تطبیق رسید، بررسی را ادامه دهید.';
const receiptMessages = {
  loading: 'در حال بررسی رسید کسر امتیاز…',
  more: receiptSearchMessage,
  missing: 'برای این خرید رسید تأییدشده‌ای پیدا نشد. کمی بعد دوباره بررسی کنید.',
  unavailable: 'تطبیق رسید با ریز پاداش‌های این خرید ممکن نشد. دوباره تلاش کنید.',
  invalid: 'مهلت بررسی یا اعتبار درخواست پایان یافته است. ریز پاداش‌ها را دوباره بگیرید.',
  forbidden: 'دسترسی به رسید این خرید تأیید نشد. صفحه را دوباره باز کنید.',
};

export function ReceiptConfirmation({
  receiptRef,
  children,
}: {
  receiptRef: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div role="status" className="space-y-1 rounded-md border border-border p-3">
      <h3 className="font-bold">رسید آزمایشی کسر امتیاز بابت برگشت خرید</h3>
      {children}
      <p className="text-sm">
        شناسهٔ رسید <ReceiptIdentifier value={receiptRef} />
      </p>
    </div>
  );
}

export function PurchaseCompensationReceipt({
  reference,
  children,
  postedRefund = false,
  renderStatement,
}: {
  reference: string;
  children: React.ReactNode;
  postedRefund?: boolean;
  renderStatement?: (onPending: (pending: boolean) => void) => React.ReactNode;
}): React.JSX.Element {
  const [view, setView] = useState<ReceiptView>({ handle: reference });
  const [readingStatement, setReadingStatement] = useState(false);
  const { handle, result } = view;
  const blocked = requiresReload(result);
  const loading = result?.kind === 'loading';

  function statementPending(pending: boolean): void {
    // Drop stale confirmation but keep the pinned receipt for its next independent check.
    if (pending) setView((current) => ({ handle: current.handle }));
    setReadingStatement(pending);
  }

  async function check(source: HTMLFormElement): Promise<void> {
    if (blocked || loading || readingStatement) return;
    const lookup = new FormData(source);
    const form = new FormData();
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD])
      for (const value of lookup.getAll(field)) form.append(field, value);
    form.set('receiptHandle', handle);
    const request: ReceiptView = { handle, result: { kind: 'loading' } };
    setView(request);
    let response: PurchaseReceiptActionResult;
    try {
      response = await submitPurchaseReceipt(form);
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    setView((current) =>
      current === request
        ? { handle: 'recheckRef' in response ? response.recheckRef : handle, result: response }
        : current,
    );
  }

  return (
    <section aria-label="بررسی رسید کسر امتیاز خرید" className="space-y-3">
      {!blocked && children}
      {!blocked && !loading && renderStatement?.(statementPending)}
      {result?.kind === 'confirmed' ? (
        <ReceiptConfirmation receiptRef={result.receiptRef}>
          <p>
            {postedRefund
              ? 'کسر کامل امتیازهای این خرید با ریز پاداش‌ها، رسید و نتیجهٔ ثبت‌شدهٔ خرید تطبیق دارد.'
              : 'جمع امتیازهای کسرشده و همهٔ ردیف‌های بالا با رسید این خرید تطبیق دارند.'}
          </p>
        </ReceiptConfirmation>
      ) : result ? (
        <p
          role={loading || result.kind === 'missing' || result.kind === 'more' ? 'status' : 'alert'}
        >
          {result.kind === 'REFUSED'
            ? SESSION_REFUSAL_MESSAGES[result.reason]
            : receiptMessages[result.kind]}
        </p>
      ) : null}
      {!blocked && (
        <Button
          type="button"
          tone="secondary"
          disabled={loading || readingStatement}
          onClick={(event) => {
            const form = event.currentTarget.form;
            if (form) void check(form);
          }}
        >
          {result || handle !== reference
            ? 'بررسی دوبارهٔ رسید کسر امتیاز'
            : postedRefund
              ? 'بررسی رسید کسر امتیاز'
              : 'مشاهدهٔ رسید کسر امتیاز'}
        </Button>
      )}
    </section>
  );
}

export function PurchaseGrantChoice({
  reference,
  purchaseNumber,
  grantNumber,
}: {
  reference: string;
  purchaseNumber: number;
  grantNumber: number;
}): React.JSX.Element | null {
  const selection = useContext(Selection);
  if (!selection) return null;
  const { selected, limit, disabled, toggle } = selection;
  const position = selected.indexOf(reference);
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-5 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          aria-label={`انتخاب پاداش ${points(grantNumber)} از خرید ${points(purchaseNumber)}`}
          checked={position >= 0}
          disabled={disabled || (position < 0 && selected.length >= limit)}
          onChange={() => toggle(reference)}
        />
        انتخاب پاداش {points(grantNumber)}
      </Label>
      {position >= 0 && (
        <a className="underline" href="#selected-grants">
          انتخاب {points(position + 1)} از {points(selected.length)}، رفتن به بررسی
        </a>
      )}
    </div>
  );
}

function Details({
  result,
  statement,
}: {
  result: Extract<PurchaseDetailsActionResult, { kind: 'batch' }>;
  statement: (index: number, handle: string) => React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="mt-3 space-y-3 border-t border-border pt-3">
      <p className="font-medium tabular-nums">موجودی هنگام بررسی {points(result.balance)} امتیاز</p>
      <p className="text-sm text-content-muted">
        جمع هر خرید شامل همهٔ پاداش‌های ثبت‌شدهٔ آن است. امتیازهای در انتظار ثبت در این جمع و موجودی
        نیامده‌اند.
      </p>
      <ul className="grid gap-2 sm:grid-cols-2" aria-label="جمع هر خرید">
        {result.purchases.map(({ purchaseNumber, grossPoints, outstandingPoints }) => (
          <li key={purchaseNumber} className="rounded-md bg-surface-base p-3 text-sm tabular-nums">
            <h4 className="font-medium">خرید {points(purchaseNumber)}</h4>
            <p>جمع ناخالص ثبت‌شده {points(grossPoints)} امتیاز</p>
            <p>
              در انتظار ثبت{' '}
              {outstandingPoints === undefined ? 'نامشخص' : `${points(outstandingPoints)} امتیاز`}
            </p>
          </li>
        ))}
      </ul>
      <ol aria-label="جزئیات پاداش‌ها به ترتیب انتخاب" className="divide-y divide-border">
        {result.items.map((grant, index) => (
          <li
            key={`${grant.purchaseNumber}-${grant.grantNumber}`}
            className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm"
          >
            <h4 className="font-medium">
              پاداش {points(grant.grantNumber)} از خرید {points(grant.purchaseNumber)}
            </h4>
            <GrantFacts grant={grant} detail />
            {grant.statementHandle && statement(index, grant.statementHandle)}
          </li>
        ))}
      </ol>
    </div>
  );
}

export function PurchaseGrantDetails({
  csrf,
  submission,
  limit,
  children,
}: {
  csrf: string;
  submission: string;
  limit: number;
  children: React.ReactNode;
}): React.JSX.Element {
  const [view, setView] = useState<View>({ selected: [] });
  const { selected, result } = view;
  const loading = result?.kind === 'loading';
  const disabled = loading || requiresReload(result);
  const retry =
    result?.kind === 'unavailable' ||
    (result?.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE');

  function toggle(reference: string): void {
    if (disabled) return;
    if (selected.includes(reference))
      setView({ selected: selected.filter((value) => value !== reference) });
    else if (selected.length < limit) setView({ selected: [...selected, reference] });
  }

  async function check(): Promise<void> {
    if (disabled || !selected.length || selected.length > limit) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    for (const reference of selected) form.append('grantHandle', reference);
    const request: View = { selected, result: { kind: 'loading' } };
    setView(request);
    let response: PurchaseDetailsActionResult;
    try {
      response = await submitPurchaseDetails(form);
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
    <Selection.Provider value={{ selected, limit, disabled, toggle }}>
      <section
        id="selected-grants"
        aria-labelledby="selected-grants-heading"
        className="mb-4 scroll-mt-4 rounded-lg bg-surface-sunken p-4"
      >
        <h3 id="selected-grants-heading" className="font-medium">
          بررسی امتیازهای ثبت‌شده و رزروشده
        </h3>
        <p className="mt-1 text-sm text-content-muted">
          از فهرست زیر تا {points(limit)} پاداش انتخاب کنید. جزئیات به ترتیب انتخاب نمایش داده
          می‌شود.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <Button
            type="button"
            tone="secondary"
            disabled={disabled || !selected.length}
            onClick={check}
          >
            {retry ? 'تلاش دوباره برای بررسی پاداش‌ها' : 'بررسی پاداش‌های انتخاب‌شده'}
          </Button>
          {!!selected.length && (
            <Button
              type="button"
              tone="quiet"
              disabled={disabled}
              onClick={() => setView({ selected: [] })}
            >
              پاک کردن انتخاب‌ها
            </Button>
          )}
          {result && result.kind !== 'loading' && result.kind !== 'batch' ? (
            <p role="alert">
              {result.kind === 'REFUSED'
                ? SESSION_REFUSAL_MESSAGES[result.reason]
                : errors[result.kind]}
            </p>
          ) : (
            <p role="status">
              {loading
                ? 'در حال بررسی پاداش‌ها…'
                : result?.kind === 'batch'
                  ? `جزئیات ${points(selected.length)} پاداش نمایش داده شد.`
                  : `${points(selected.length)} پاداش انتخاب شده است.`}
            </p>
          )}
        </div>
        {result?.kind === 'batch' && (
          <Details
            result={result}
            statement={(index, handle) => {
              const reference = selected[index];
              return (
                reference && (
                  <PurchaseStatementRefresh
                    key={handle}
                    csrf={csrf}
                    submission={submission}
                    sourceField="grantHandle"
                    sourceHandle={reference}
                    statementHandle={handle}
                    onBlocked={(failure) =>
                      setView((current) =>
                        current === view ? { selected: [], result: failure } : current,
                      )
                    }
                  />
                )
              );
            }}
          />
        )}
      </section>
      {children}
    </Selection.Provider>
  );
}
