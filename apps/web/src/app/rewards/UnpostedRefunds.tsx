'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { formatJalaliDateTime } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button } from '@/ui/action/Button';
import { controlClassName } from '@/ui/form/Field';
import {
  submitPendingRefund,
  submitPostedRefund,
  submitPurchaseReversalLookups,
  submitUnpostedRefund,
  type PendingRefundActionResult,
  type PostedRefundActionResult,
  type PurchaseReversalsActionResult,
  type UnpostedRefundActionResult,
} from './actions';
import { PurchaseCompensationReceipt } from './PurchaseGrantDetails';
import { points } from './PurchasePointsOverview';
import { PurchaseStatementRefresh } from './PurchaseStatement';
import { AppliedReversal, RefundPoints, ReversalResults } from './ReviewedPurchases';

type Position = { token: string; offset: number };
type Request = {
  page: Position;
  previous: Position[];
  selection?: { token: string; number: number };
};
type Result = PendingRefundActionResult | PostedRefundActionResult | UnpostedRefundActionResult;
type View = { request: Request; result: Result | { kind: 'loading' } };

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

function RefundStatus({
  reversal,
}: Pick<Extract<Result, { kind: 'detail' }>, 'reversal'>): React.JSX.Element {
  return reversal.status === 'PENDING' ? (
    <p>درخواست برگشت در دست بررسی است.</p>
  ) : (
    <AppliedReversal reversal={reversal} />
  );
}

const histories = {
  pending: {
    submit: submitPendingRefund,
    title: 'درخواست‌های برگشت در دست بررسی',
    description:
      'این فهرست خریدهایی را نشان می‌دهد که درخواست برگشت دارند و هنوز هیچ برگشتی برایشان ثبت نشده است. درخواست در دست بررسی به معنی کسر امتیاز نیست.',
    open: 'نمایش درخواست‌های در دست بررسی',
    empty: 'خریدی با درخواست در دست بررسی و بدون برگشت ثبت‌شده پیدا نشد.',
  },
  posted: {
    submit: submitPostedRefund,
    title: 'برگشت‌های خرید با امتیاز ثبت‌شده',
    description:
      'هر خرید با همهٔ برگشت‌هایش یک بار نمایش داده می‌شود. فقط کسرهای ثبت‌شده در امتیاز باقی‌مانده حساب می‌شوند.',
    open: 'نمایش برگشت‌های خریدهای امتیازدار',
    empty: 'برگشتی برای خریدهای دارای امتیاز ثبت‌شده پیدا نشد.',
  },
  unposted: {
    submit: submitUnpostedRefund,
    title: 'برگشت‌های خرید پیش از ثبت امتیاز',
    description:
      'این فهرست فقط خریدهایی را نشان می‌دهد که برگشت تسویه دارند و هنوز امتیازی برایشان ثبت نشده است. برگشت تسویه به معنی کسر امتیاز یا تغییر موجودی نیست.',
    open: 'نمایش سابقهٔ برگشت‌ها',
    empty: 'برگشتی برای خریدهای بدون امتیاز ثبت‌شده پیدا نشد.',
  },
};

type Props = {
  csrf: string;
  submission: string;
  start: string;
};

type BatchView = {
  rows: { reference: string; number: number; checked: boolean }[];
  result?: PurchaseReversalsActionResult | { kind: 'loading' | 'stale' };
};

const batchMessages = {
  forbidden: messages.forbidden,
  unavailable: messages.unavailable,
  invalid: 'شناسه‌های کامل و متفاوت را با حروف بزرگ لاتین و ارقام انگلیسی وارد کنید.',
  stale: 'این انتخاب‌ها دیگر معتبر نیستند. شناسه‌ها را دوباره وارد کنید.',
};

export function PurchaseReversalLookups({
  csrf,
  submission,
  statements = false,
}: Pick<Props, 'csrf' | 'submission'> & { statements?: boolean }): React.JSX.Element {
  const [view, setView] = useState<BatchView>({ rows: [] });
  const { rows, result } = view;
  const selected = rows.filter((row) => row.checked);
  const loading = result?.kind === 'loading';
  const retryable =
    result?.kind === 'unavailable' ||
    (result?.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE');
  const denied = result?.kind === 'forbidden' || (result?.kind === 'REFUSED' && !retryable);

  async function lookup(form: HTMLFormElement): Promise<void> {
    if (loading || denied || (rows.length && !selected.length)) return;
    const data = new FormData(form);
    for (const row of selected) data.append('reversalRef', row.reference);
    const request: BatchView = { rows, result: { kind: 'loading' } };
    setView(request);
    let response: PurchaseReversalsActionResult;
    try {
      response = await submitPurchaseReversalLookups(data);
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    // An edit, new selection or reset retires the whole snapshot, including late replies.
    setView((current) => {
      if (current !== request) return current;
      if (
        response.kind === 'forbidden' ||
        (response.kind === 'REFUSED' && response.reason !== 'SESSION_UNAVAILABLE')
      )
        return { rows: [], result: response };
      if (response.kind === 'invalid' && rows.length)
        return { rows: [], result: { kind: 'stale' } };
      const next =
        !rows.length && 'references' in response && response.references
          ? response.references.map((reference, index) => ({
              reference,
              number: index + 1,
              checked: true,
            }))
          : rows;
      if (
        response.kind === 'batch' &&
        response.items.length !== (rows.length ? selected.length : next.length)
      )
        return { rows, result: { kind: 'unavailable' } };
      return { rows: next, result: response };
    });
  }

  return (
    <details
      dir="rtl"
      className="mb-4 rounded-lg border border-border p-4 text-sm"
      onToggle={(event) => {
        if (!event.currentTarget.open) event.currentTarget.querySelector('form')?.reset();
      }}
    >
      <summary className="cursor-pointer font-bold">بررسی گروهی برگشت‌ها</summary>
      <p className="mt-2 text-content-muted">
        این بررسی فقط وضعیت برگشت و امتیاز خرید را نشان می‌دهد و به معنی پرداخت یا تغییر موجودی
        نیست.
      </p>
      <form
        method="post"
        aria-busy={loading}
        className="mt-3 space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void lookup(event.currentTarget);
        }}
        onReset={() => setView({ rows: [] })}
      >
        <input type="hidden" name={CSRF_FIELD} value={csrf} />
        <input type="hidden" name={SUBMISSION_FIELD} value={submission} />
        {!denied &&
          (rows.length ? (
            <fieldset>
              <legend>برگشت‌ها را به ترتیب سطرهای ورودی برای بررسی دوباره انتخاب کنید.</legend>
              <div className="flex flex-wrap gap-3">
                {rows.map((row) => (
                  <Label
                    key={row.number}
                    id={'reversal-label-' + row.number}
                    htmlFor={'reversal-choice-' + row.number}
                    className="flex items-center gap-2 py-2"
                  >
                    <input
                      id={'reversal-choice-' + row.number}
                      aria-labelledby={'reversal-label-' + row.number}
                      type="checkbox"
                      checked={row.checked}
                      onChange={() =>
                        setView({
                          rows: rows.map((item) =>
                            item === row ? { ...item, checked: !item.checked } : item,
                          ),
                        })
                      }
                    />
                    برگشت {points(row.number)}
                  </Label>
                ))}
              </div>
            </fieldset>
          ) : (
            <>
              <Label id="reversals-label" htmlFor="reversalIds">
                شناسه‌های برگشت تسویه
              </Label>
              <p id="reversals-hint" className="text-content-muted">
                تا ۵ شناسهٔ کامل و متفاوت، هر کدام را در یک سطر وارد کنید. شمارهٔ هر نتیجه همان
                شمارهٔ سطر است.
              </p>
              <textarea
                id="reversalIds"
                name="reversalIds"
                aria-labelledby="reversals-label"
                aria-describedby="reversals-hint"
                dir="ltr"
                rows={5}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                className={controlClassName}
                onChange={() => setView({ rows: [] })}
              />
            </>
          ))}
        <div className="flex flex-wrap gap-2">
          {!denied && (
            <Button type="submit" disabled={loading || (rows.length > 0 && !selected.length)}>
              {loading
                ? 'در حال بررسی برگشت‌ها…'
                : retryable
                  ? 'تلاش دوباره برای بررسی گروهی'
                  : rows.length
                    ? 'بررسی دوبارهٔ انتخاب‌ها'
                    : 'بررسی شناسه‌ها'}
            </Button>
          )}
          <Button type="reset" tone="quiet">
            پاک کردن شناسه‌ها و نتایج
          </Button>
        </div>
        {result?.kind === 'batch' ? (
          <>
            <p>چند برگشت ممکن است برای یک خرید باشند. امتیاز ردیف‌ها را با هم جمع نکنید.</p>
            <ReversalResults
              source={result}
              statements={statements}
              csrf={csrf}
              submission={submission}
              numbers={selected.map((row) => row.number)}
              onDenied={(failure) =>
                setView((current) => (current === view ? { rows: [], result: failure } : current))
              }
            />
          </>
        ) : (
          result &&
          result.kind !== 'loading' && (
            <p role="alert">
              {result.kind === 'REFUSED'
                ? SESSION_REFUSAL_MESSAGES[result.reason]
                : batchMessages[result.kind]}
            </p>
          )
        )}
      </form>
    </details>
  );
}

export function UnpostedRefunds(props: Props): React.JSX.Element {
  return <RefundHistory {...props} history="unposted" />;
}

export function PostedRefunds(props: Props): React.JSX.Element {
  return <RefundHistory {...props} history="posted" />;
}

export function PendingRefunds(props: Props): React.JSX.Element {
  return <RefundHistory {...props} history="pending" />;
}

function RefundDetail({
  result,
  selection,
  onBlocked,
  csrf,
  submission,
}: Pick<Props, 'csrf' | 'submission'> & {
  result: Extract<Result, { kind: 'detail' }>;
  selection: Request['selection'];
  onBlocked: React.ComponentProps<typeof PurchaseStatementRefresh>['onBlocked'];
}): React.JSX.Element {
  const number = selection?.number;
  const detail = (
    <div role="status" className="space-y-2 rounded-lg bg-surface-base p-3">
      <h4 className="font-bold">بررسی خرید {number !== undefined && points(number)}</h4>
      {'evaluatedAt' in result && <EvaluationTime value={result.evaluatedAt} />}
      <RefundStatus reversal={result.reversal} />
      {'grants' in result ? (
        <>
          <p>امتیازهای اولیه در زمان ثبت پاداش، پیش از هرگونه کسر</p>
          <ol className="divide-y divide-border">
            {result.grants.map(({ points: amount, grantedAt }, index) => (
              <li key={index} className="flex flex-wrap justify-between gap-2 py-2">
                <strong>{points(amount)} امتیاز</strong>
                <time dateTime={grantedAt}>{formatJalaliDateTime(grantedAt)}</time>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <>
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
        </>
      )}
    </div>
  );
  if (!('receiptHandle' in result) || !result.receiptHandle) return detail;
  const { statementHandle } = result;

  return (
    <form onSubmit={(event) => event.preventDefault()}>
      <input type="hidden" name={CSRF_FIELD} value={csrf} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submission} />
      <PurchaseCompensationReceipt
        key={result.receiptHandle}
        reference={result.receiptHandle}
        postedRefund
        renderStatement={
          selection && statementHandle
            ? (onPending) => (
                <PurchaseStatementRefresh
                  key={statementHandle}
                  csrf={csrf}
                  submission={submission}
                  sourceField="refundRef"
                  sourceHandle={selection.token}
                  statementHandle={statementHandle}
                  onBlocked={onBlocked}
                  onPending={onPending}
                />
              )
            : undefined
        }
      >
        {detail}
        <p>
          ثبت برگشت خرید به‌تنهایی کسر امتیاز را تأیید نمی‌کند. رسید آزمایشی باید با ریز پاداش‌ها و
          نتیجهٔ این خرید مطابقت داشته باشد.
        </p>
      </PurchaseCompensationReceipt>
    </form>
  );
}

function RefundHistory({
  csrf,
  submission,
  start,
  history,
}: Props & { history: keyof typeof histories }): React.JSX.Element {
  const heading = history + '-refunds';
  const { submit, title, description, open, empty } = histories[history];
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
    let response: Result;
    try {
      response = await submit(form);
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
      aria-labelledby={heading}
      aria-busy={loading}
      className="mb-4 space-y-3 rounded-lg bg-surface-sunken p-4 text-sm"
    >
      <h3 id={heading} className="font-bold">
        {title}
      </h3>
      <p className="text-content-muted">{description}</p>
      {!result ? (
        <Button type="button" tone="secondary" onClick={() => void load(first)}>
          {open}
        </Button>
      ) : result.kind === 'loading' ? (
        <p role="status">در حال بررسی برگشت‌ها…</p>
      ) : result.kind === 'page' ? (
        <>
          {result.items.length === 0 ? (
            <p role="status">{prior ? 'در این صفحه برگشتی پیدا نشد.' : empty}</p>
          ) : (
            <>
              <p role="status">صفحهٔ {points(previous.length + 1)}، از تازه‌ترین ارزیابی</p>
              <ol className="space-y-2">
                {result.items.map((item, index) => {
                  const { reversal, lookupRef } = item;
                  const number = page.offset + index + 1;
                  const evaluatedAt = 'evaluatedAt' in item ? item.evaluatedAt : undefined;
                  return (
                    <li key={lookupRef} className="space-y-2 rounded-lg bg-surface-base p-3">
                      {evaluatedAt ? (
                        <EvaluationTime value={evaluatedAt} />
                      ) : (
                        <h4 className="font-bold">خرید {points(number)}</h4>
                      )}
                      <RefundStatus reversal={reversal} />
                      {'totals' in item && <RefundPoints totals={item.totals} lines={item.lines} />}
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
                        {evaluatedAt ? 'بررسی خرید ' : 'جزئیات پاداش‌های خرید '}
                        {points(number)}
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
        <RefundDetail
          result={result}
          selection={selection}
          onBlocked={(failure) =>
            setView((current) =>
              current && current === view
                ? {
                    request: current.request,
                    result:
                      failure.kind === 'REFUSED'
                        ? failure
                        : { kind: failure.kind === 'invalid' ? 'stale' : 'forbidden' },
                  }
                : current,
            )
          }
          csrf={csrf}
          submission={submission}
        />
      ) : (
        <p role="alert">
          {result.kind === 'REFUSED'
            ? SESSION_REFUSAL_MESSAGES[result.reason]
            : result.kind === 'changed' && history === 'pending'
              ? 'وضعیت خرید تغییر کرده است. فهرست درخواست‌ها را تازه کنید. اگر برگشت ثبت شده باشد، آن را در سابقهٔ برگشت‌های خرید می‌بینید.'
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
