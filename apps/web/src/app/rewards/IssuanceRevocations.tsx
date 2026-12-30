'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button, ButtonLink } from '@/ui/action/Button';
import {
  type IssuanceRevocationsActionResult,
  type IssuanceStatementsActionResult,
  submitIssuanceReceipt,
  submitIssuanceRevocations,
  submitIssuanceStatements,
} from './actions';
import { IssuanceLookup, type IssuanceReview } from './IssuanceLookup';
import { IssuanceBatchFeedback, useIssuanceRefreshPending } from './IssuanceRefresh';
import { points } from './PurchasePointsOverview';

const lists = [
  {
    view: 'outcomes',
    id: 'issuance-outcomes',
    title: 'همهٔ نتایج صدور بیمه‌نامه',
    description:
      'امتیازهای باقی‌مانده و ابطال‌های پیش و پس از ثبت امتیاز را یکجا ببینید. این امتیازها آزمایشی‌اند و قابل خرج یا تبدیل به اعتبار نیستند.',
    open: 'نمایش همهٔ نتایج صدور',
    empty: 'برای شما نتیجه‌ای از صدور بیمه‌نامه ثبت نشده است.',
  },
  {
    view: 'all',
    id: 'issuance-revoked-outcomes',
    title: 'همهٔ ابطال‌های صدور بیمه‌نامه',
    description:
      'ابطال‌های پیش و پس از ثبت امتیاز را یکجا ببینید. این امتیازها آزمایشی‌اند و قابل خرج یا تبدیل به اعتبار نیستند.',
    open: 'نمایش همهٔ ابطال‌های صدور',
    empty: 'برای شما ابطال صدوری ثبت نشده است.',
  },
  {
    view: 'preAward',
    id: 'issuance-revocations',
    title: 'ابطال‌های پیش از ثبت امتیاز صدور',
    description:
      'در این نوع ابطال امتیازی اضافه نمی‌شود. اصلاح امتیاز فقط برای صدوری است که پیش‌تر امتیاز گرفته است.',
    open: 'نمایش ابطال‌ها بدون شناسهٔ صدور',
    empty: 'برای شما ابطالی پیش از ثبت امتیاز صدور ثبت نشده است.',
  },
] as const;
type List = (typeof lists)[number];
type Position = { token: string; offset: number };
type Result = IssuanceRevocationsActionResult | { kind: 'loading' };
type View = { list: List; pages: Position[]; result: Result };
type ListedRow = Extract<Result, { kind: 'found' }>['revocations'][number];
type ReviewedRow = ListedRow & {
  selected?: boolean;
  pending?: boolean;
  review?: IssuanceReview;
  pinnedReceipt?: string;
};
type PageFailure = Exclude<IssuanceRevocationsActionResult, { kind: 'found' }>;
type CheckMode = 'receipts' | 'statements';
type Check =
  | { kind: 'idle' }
  | { kind: 'loading' | 'unavailable'; mode: CheckMode }
  | Extract<IssuanceStatementsActionResult, { kind: 'statements' }>;

function selectableStatus({
  outcome,
  review,
}: ReviewedRow): NonNullable<ListedRow['outcome']>['status'] | undefined {
  if (!outcome) return undefined;
  if (!review) return outcome.status;
  if (review.kind === 'revokedBeforeAward') return 'REVOKED_BEFORE_AWARD';
  if (review.kind === 'found' || review.kind === 'receiptConfirmed') return review.points.status;
  if (review.kind === 'receiptMissing' && outcome.status === 'COMPENSATED') return outcome.status;
  return undefined;
}

function canCheckReceipt(row: ReviewedRow): boolean {
  return selectableStatus(row) === 'COMPENSATED';
}

function updateReview(row: ReviewedRow, review: IssuanceReview | 'pending'): ReviewedRow {
  if (review === 'pending') return { ...row, pending: true };
  // An absent receipt is retryable using the last verified reference, including its receipt binding.
  const updated = {
    ...row,
    pending: false,
    review:
      review.kind === 'receiptConfirmed' && row.review?.offsetChanged !== undefined
        ? { ...review, offsetChanged: row.review.offsetChanged }
        : review,
    ...('recheckRef' in review && { recheckRef: review.recheckRef }),
    ...(review.kind === 'receiptConfirmed' && { pinnedReceipt: review.receiptRef }),
    ...((review.kind === 'found' || review.kind === 'receiptConfirmed') && {
      outcome: review.points,
    }),
  };
  // A statement selection must never opt into receipt review after a later compensation.
  const status = selectableStatus(updated);
  return status && status === selectableStatus(row) ? updated : { ...updated, selected: false };
}

function ReviewedRows({
  csrf,
  submission,
  revocations,
  offset,
  allIssuances,
  receiptLimit,
  onFailure,
}: {
  csrf: string;
  submission: string;
  revocations: ListedRow[];
  offset: number;
  allIssuances: boolean;
  receiptLimit: number;
  onFailure: (failure: PageFailure) => void;
}): React.JSX.Element {
  // Navigation unmounts the whole review, including the selection and any in-flight results.
  const [rows, setRows] = useState<ReviewedRow[]>(revocations);
  const [check, setCheck] = useState<Check>({ kind: 'idle' });
  const selected = rows.filter((row) => row.selected && selectableStatus(row));
  const receipts = selected.filter(canCheckReceipt);
  const pending = rows.some((row) => row.pending);

  function updateRow(index: number, update: (row: ReviewedRow) => ReviewedRow): void {
    setRows((current) => current.map((row, i) => (i === index ? update(row) : row)));
  }

  async function checkSelected(mode: CheckMode): Promise<void> {
    const targets = mode === 'statements' ? selected : receipts;
    if (pending || check.kind === 'loading' || !targets.length || selected.length > receiptLimit)
      return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    for (const row of targets) form.append('recheckRef', row.recheckRef);
    setCheck({ kind: 'loading', mode });
    try {
      const response =
        mode === 'statements'
          ? await submitIssuanceStatements(form)
          : await submitIssuanceReceipt(form, 'reviewed');
      if (response.kind === 'REFUSED') return onFailure(response);
      if (response.kind === 'forbidden') return onFailure({ kind: 'forbidden' });
      if (response.kind === 'invalid') return onFailure({ kind: 'stale' });
      if (response.kind === 'statements' && response.statements.length === targets.length)
        return setCheck(response);
      if (response.kind !== 'batch' || response.receipts.length !== targets.length)
        return setCheck({ kind: 'unavailable', mode });
      const updated = rows.map((row) => {
        const index = targets.indexOf(row);
        const receipt = response.receipts[index];
        return receipt ? updateReview(row, receipt) : row;
      });
      setRows(updated);
      setCheck({ kind: 'idle' });
    } catch (error) {
      unstable_rethrow(error);
      setCheck({ kind: 'unavailable', mode });
    }
  }

  // Never leave previous amounts or receipt identities beside a new owner read.
  if (check.kind === 'statements' || ('mode' in check && check.mode === 'statements'))
    return (
      <>
        <IssuanceBatchFeedback
          review
          mode="statements"
          result={check}
          targets={selected.map((row) => ({ number: points(offset + rows.indexOf(row) + 1) }))}
        />
        {check.kind !== 'loading' && (
          <Button type="button" tone="secondary" onClick={() => void checkSelected('statements')}>
            {check.kind === 'unavailable'
              ? 'تلاش دوباره برای دریافت صورت‌حساب‌ها'
              : 'به‌روزرسانی صورت‌حساب‌ها'}
          </Button>
        )}
      </>
    );
  if (check.kind === 'loading') return <p role="status">در حال بررسی رسیدهای کسر امتیاز…</p>;
  if (check.kind === 'unavailable')
    return (
      <>
        <p role="alert">بررسی رسیدهای کسر امتیاز ممکن نشد. کمی بعد دوباره تلاش کنید.</p>
        <Button type="button" tone="secondary" onClick={() => void checkSelected('receipts')}>
          تلاش دوباره برای بررسی رسیدها
        </Button>
      </>
    );
  // A later missing receipt does not free its identity for use on another row.
  const receiptRefs = rows.flatMap(({ pinnedReceipt }) => (pinnedReceipt ? [pinnedReceipt] : []));
  if (new Set(receiptRefs).size !== receiptRefs.length)
    return (
      <p role="alert">
        یک رسید برای چند ردیف دریافت شد. برای بررسی دوباره، فهرست را به‌روزرسانی کنید.
      </p>
    );
  return (
    <>
      {rows.some(selectableStatus) && (
        <div className="space-y-2">
          <p className="text-sm text-content-muted">
            برای مشاهدهٔ صورت‌حساب، حداکثر {points(receiptLimit)} ردیف را انتخاب کنید. بررسی رسید
            فقط برای ردیف‌های دارای کسر امتیاز آزمایشی انجام می‌شود.
          </p>
          <div className="flex flex-wrap gap-2">
            {rows.some(canCheckReceipt) && (
              <Button
                type="button"
                tone="secondary"
                disabled={pending || !receipts.length}
                onClick={() => void checkSelected('receipts')}
              >
                بررسی رسیدهای انتخاب‌شده
              </Button>
            )}
            <Button
              type="button"
              tone="secondary"
              disabled={pending || !selected.length}
              onClick={() => void checkSelected('statements')}
            >
              مشاهدهٔ صورت‌حساب صدورهای انتخاب‌شده
            </Button>
          </div>
        </div>
      )}
      <ol className="space-y-2">
        {rows.map((row, index) => {
          const { recheckRef, outcome } = row;
          const status = selectableStatus(row);
          const number = points(offset + index + 1);
          const selectionLabel = `انتخاب رسید کسر امتیاز ردیف ${number}`;
          const disabled = pending || (!row.selected && selected.length >= receiptLimit);
          const toggle = (): void =>
            updateRow(index, (current) => ({ ...current, selected: !current.selected }));
          return (
            <li
              key={revocations[index]?.recheckRef}
              className="space-y-2 rounded-lg bg-surface-base p-3"
            >
              {(status === 'POSTED' || status === 'REVOKED_BEFORE_AWARD') && (
                <Button
                  type="button"
                  tone="quiet"
                  aria-pressed={!!row.selected}
                  disabled={disabled}
                  onClick={toggle}
                >
                  {row.selected ? 'لغو انتخاب' : 'انتخاب'} ردیف {number} برای صورت‌حساب
                </Button>
              )}
              {status === 'COMPENSATED' && (
                <Label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    aria-label={selectionLabel}
                    className="size-5 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    checked={!!row.selected}
                    disabled={disabled}
                    onChange={toggle}
                  />
                  {selectionLabel}
                </Label>
              )}
              <IssuanceLookup
                csrf={csrf}
                submission={submission}
                initialResult={row.review}
                row={{
                  number,
                  recheckRef,
                  ...(outcome &&
                    'compensationPoints' in outcome && {
                      compensationPoints: outcome.compensationPoints,
                    }),
                  listing: {
                    allIssuances,
                    outcome,
                    onFailure,
                    ...(outcome && {
                      onReview: (review: IssuanceReview | 'pending') =>
                        updateRow(index, (current) => updateReview(current, review)),
                    }),
                  },
                }}
              />
            </li>
          );
        })}
      </ol>
    </>
  );
}

function canRetry(result: IssuanceRevocationsActionResult): boolean {
  return (
    result.kind === 'unavailable' ||
    result.kind === 'malformed' ||
    (result.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE')
  );
}

export function IssuanceRevocations({
  csrf,
  submission,
  scope,
  restartHref,
  receiptLimit,
}: {
  csrf: string;
  submission: string;
  scope: string;
  restartHref: string;
  receiptLimit: number;
}): React.JSX.Element | null {
  // Keep only sealed positions for previous pages. Always reread their rows from the owner.
  const [view, setView] = useState<View | null>(null);
  const allIssuances = view?.list.view === 'outcomes';
  const label = allIssuances ? 'نتایج صدور' : 'ابطال‌ها';
  const messages = {
    forbidden: `دسترسی به فهرست ${label} تأیید نشد. پس از بررسی دسترسی، فهرست را از صفحهٔ اول باز کنید.`,
    stale: `این صفحه از فهرست ${label} دیگر معتبر نیست. از صفحهٔ اول شروع کنید.`,
    unavailable: `دریافت فهرست ${label} ممکن نشد. کمی بعد دوباره تلاش کنید.`,
    malformed: `پاسخ فهرست ${label} معتبر نبود. کمی بعد دوباره تلاش کنید.`,
  };
  const pages = view?.pages ?? [];
  const result = view?.result;
  const refreshing = useIssuanceRefreshPending();
  const loading = result?.kind === 'loading';

  function rowFailure(failure: PageFailure): void {
    // A row's recheck can finish after this page has been closed or replaced.
    setView((current) =>
      current && current === view
        ? { list: current.list, pages: canRetry(failure) ? pages : [], result: failure }
        : current,
    );
  }

  async function load(positions: Position[], list = view?.list): Promise<void> {
    if (!list || refreshing || loading) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    form.set('issuanceScope', scope);
    if (list.view !== 'preAward') form.set('revocationView', list.view);
    const position = positions.at(-1);
    if (position) form.set('revocationPage', position.token);
    setView({ list, pages: positions, result: { kind: 'loading' } });
    try {
      const response = await submitIssuanceRevocations(form);
      const keepPositions = response.kind === 'found' || canRetry(response);
      setView({ list, pages: keepPositions ? positions : [], result: response });
    } catch (error) {
      unstable_rethrow(error);
      setView({ list, pages: positions, result: { kind: 'unavailable' } });
    }
  }

  if (refreshing) return null;
  const offset = pages.at(-1)?.offset ?? 0;
  const next =
    result?.kind === 'found' && result.nextPage
      ? { token: result.nextPage, offset: offset + result.revocations.length }
      : null;
  const previous = pages.length > 0 && (
    <Button type="button" tone="secondary" onClick={() => void load(pages.slice(0, -1))}>
      صفحهٔ قبلی {label}
    </Button>
  );
  const list =
    !view || !result ? null : result.kind === 'loading' ? (
      <p role="status">در حال دریافت فهرست {label}…</p>
    ) : result.kind === 'found' ? (
      <>
        <p role="status">
          {result.revocations.length
            ? `صفحهٔ ${points(pages.length + 1)} از فهرست ${label}`
            : view.list.empty}
        </p>
        {result.revocations.length > 0 && (
          <ReviewedRows
            csrf={csrf}
            submission={submission}
            revocations={result.revocations}
            offset={offset}
            allIssuances={allIssuances}
            receiptLimit={receiptLimit}
            onFailure={rowFailure}
          />
        )}
        <div className="flex flex-wrap gap-2">
          {previous}
          {next && (
            <Button type="button" tone="secondary" onClick={() => void load([...pages, next])}>
              صفحهٔ بعدی {label}
            </Button>
          )}
          <Button type="button" tone="quiet" onClick={() => void load(pages)}>
            به‌روزرسانی فهرست {label}
          </Button>
          <Button type="button" tone="quiet" onClick={() => setView(null)}>
            بستن فهرست {label}
          </Button>
        </div>
      </>
    ) : (
      <>
        <p role="alert">
          {result.kind === 'REFUSED'
            ? SESSION_REFUSAL_MESSAGES[result.reason]
            : messages[result.kind]}
        </p>
        {canRetry(result) && (
          <div className="flex flex-wrap gap-2">
            <Button type="button" tone="secondary" onClick={() => void load(pages)}>
              دریافت دوبارهٔ فهرست {label}
            </Button>
            {previous}
          </div>
        )}
        {result.kind === 'stale' && (
          <Button type="button" tone="secondary" onClick={() => void load([])}>
            صفحهٔ اول {label}
          </Button>
        )}
        {canRetry(result) || result.kind === 'stale' ? (
          <Button type="button" tone="quiet" onClick={() => setView(null)}>
            بستن فهرست {label}
          </Button>
        ) : (
          <ButtonLink href={restartHref} tone="secondary">
            شروع دوباره از صفحهٔ پاداش‌ها
          </ButtonLink>
        )}
      </>
    );
  return (
    <div dir="rtl" className="space-y-3 rounded-lg bg-surface-sunken p-4">
      {lists.map((option) =>
        view && view.list.view !== option.view ? null : (
          <div
            key={option.view}
            role="region"
            aria-labelledby={option.id}
            dir="rtl"
            className="space-y-3"
          >
            <h3 id={option.id} className="font-bold">
              {option.title}
            </h3>
            <p className="text-sm text-content-muted">{option.description}</p>
            {view ? (
              list
            ) : (
              <Button type="button" tone="secondary" onClick={() => void load([], option)}>
                {option.open}
              </Button>
            )}
          </div>
        ),
      )}
    </div>
  );
}
