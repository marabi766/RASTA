'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow, useRouter } from 'next/navigation';
import { createContext, useContext, useState, useTransition } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { groupDigits, toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { IssuanceHistory } from '@/server/rewards';
import { Button } from '@/ui';
import {
  type IssuanceOutcomesActionResult,
  type IssuanceStatementsActionResult,
  submitIssuanceOutcomes,
  submitIssuanceStatements,
} from './actions';
import { IssuancePoints } from './IssuancePoints';

type Summary = IssuanceHistory['summary'];
type Award = { number: string; compensationPoints: number };
type RefreshRow = Award & {
  matchKey: string;
  visible: boolean;
  recheckRef?: string;
  action: React.JSX.Element;
};
type BatchMode = 'outcomes' | 'statements';
type BatchResult = IssuanceOutcomesActionResult | IssuanceStatementsActionResult;
type RowStatement =
  { kind: 'loading' | 'unavailable' } | { kind: 'statement'; value: Summary | null };
type Batch = {
  keys: string[];
  mode?: BatchMode;
  result?: BatchResult | { kind: 'loading' };
  rowStatements?: ReadonlyMap<number, RowStatement>;
};
type Snapshot = { summary: Summary; visible: ReadonlyMap<string, Award> };
const RefreshAction = createContext<{
  pending: boolean;
  refresh: () => void;
  inline: ReadonlyMap<string, React.JSX.Element>;
  selection: React.JSX.Element | null;
} | null>(null);
// History compares posted totals only. Grants and cap reductions belong to individual reads.
const fields = [
  ['originalPoints', 'امتیاز ثبت‌شده پس از اعمال سقف'],
  ['compensationPoints', 'اصلاح بابت ابطال'],
  ['remainingPoints', 'امتیاز باقی‌مانده'],
] as const;

function signedPoints(change: bigint): string {
  if (change === 0n) return '۰';
  const magnitude = change < 0n ? -change : change;
  return (change < 0n ? '−' : '+') + toPersianDigits(groupDigits(String(magnitude)));
}

function snapshot(summary: Summary, rows: readonly RefreshRow[]): Snapshot {
  const visible = new Map<string, Award>();
  // Keep no sealed references or form proofs from the previous read.
  for (const row of rows) {
    if (row.visible)
      visible.set(row.matchKey, { number: row.number, compensationPoints: row.compensationPoints });
  }
  return { summary, visible };
}

export function IssuanceRowAction({ matchKey }: { matchKey: string }): React.JSX.Element | null {
  return useContext(RefreshAction)?.inline.get(matchKey) ?? null;
}

export function IssuanceSelection(): React.JSX.Element | null {
  return useContext(RefreshAction)?.selection ?? null;
}

export function IssuanceBatchFeedback({
  mode,
  result,
  targets,
  review = false,
  statementAction,
}: {
  mode: Batch['mode'];
  result: Batch['result'];
  targets: readonly { number: string; compensationPoints?: number }[];
  review?: boolean;
  statementAction?: {
    rows: Batch['rowStatements'];
    disabled: boolean;
    open: (index: number) => void;
  };
}): React.JSX.Element | null {
  if (!result) return null;
  const statements = mode === 'statements';
  if (result.kind === 'loading')
    return (
      <p role="status">
        {statements ? 'در حال دریافت صورت‌حساب‌ها…' : 'در حال بررسی صدورهای انتخاب‌شده…'}
      </p>
    );
  if (result.kind !== 'batch' && result.kind !== 'statements') {
    const messages = {
      invalid: 'انتخاب معتبر نیست یا زمان بررسی گذشته است. سابقهٔ صدور را به‌روز کنید.',
      forbidden: 'دسترسی به سابقهٔ صدور تأیید نشد. صفحه را دوباره باز کنید.',
      unavailable: statements
        ? 'صورت‌حساب صدورها تأیید نشد. دوباره تلاش کنید.'
        : 'نتیجهٔ بررسی گروهی تأیید نشد. دوباره تلاش کنید.',
    };
    return (
      <p role="alert">
        {result.kind === 'REFUSED'
          ? SESSION_REFUSAL_MESSAGES[result.reason]
          : messages[result.kind]}
      </p>
    );
  }
  return (
    <div role="status" className="space-y-2">
      {statements ? (
        <p>
          صورت‌حساب شبیه‌سازی‌شده فقط امتیاز ثبت‌شده و اصلاحات آن را نشان می‌دهد. واجد شرایط بودن
          به‌تنهایی به معنای ثبت امتیاز نیست. امتیازها قابل خرج یا تبدیل به اعتبار نیستند.
        </p>
      ) : (
        <p>نتیجهٔ بررسی گروهی (شبیه‌سازی)؛ امتیازها قابل خرج یا تبدیل به اعتبار نیستند.</p>
      )}
      <p>
        {review
          ? 'برای انتخاب دوباره، فهرست را به‌روزرسانی کنید.'
          : 'برای مشاهدهٔ تغییرات در فهرست و جمع امتیازها، سابقهٔ صدور را به‌روز کنید.'}
      </p>
      <ul
        aria-label={statements ? 'صورت‌حساب صدورهای انتخاب‌شده' : 'نتیجهٔ بررسی صدورهای انتخاب‌شده'}
        className="divide-y divide-border"
      >
        {targets.map(({ number, compensationPoints }, index) => {
          const row = result.kind === 'batch' ? statementAction?.rows?.get(index) : undefined;
          const entry =
            result.kind === 'statements' ? result.statements[index] : result.outcomes[index];
          const outcome = row?.kind === 'statement' ? row.value : entry;
          const showingStatement = statements || row?.kind === 'statement';
          return (
            <li key={number} className="space-y-2 py-3">
              <h4 className="font-medium">
                {row?.kind === 'statement' && 'صورت‌حساب '}
                {review ? 'ردیف' : 'صدور'} {number}
              </h4>
              {row?.kind === 'unavailable' ? (
                <p role="alert">دریافت صورت‌حساب این صدور ممکن نشد. دوباره تلاش کنید.</p>
              ) : row?.kind === 'loading' ? null : !outcome ? (
                <p>
                  {showingStatement
                    ? 'صورت‌حساب این صدور در سابقهٔ شما پیدا نشد.'
                    : 'نتیجه‌ای برای این صدور در سابقهٔ شما پیدا نشد.'}
                </p>
              ) : 'addedPoints' in outcome ? (
                <p>این صدور پیش از ثبت امتیاز باطل شد و امتیازی اضافه نشد.</p>
              ) : (
                <>
                  {compensationPoints !== undefined &&
                    outcome.compensationPoints !== String(compensationPoints) && (
                      <p>اصلاح بابت ابطال از زمان دریافت فهرست تغییر کرده است.</p>
                    )}
                  <IssuancePoints values={outcome} statement={showingStatement} />
                </>
              )}
              {statementAction && outcome && 'grantPoints' in outcome && (
                <Button
                  type="button"
                  tone="secondary"
                  className="min-h-11"
                  disabled={statementAction.disabled}
                  onClick={() => statementAction.open(index)}
                >
                  {row?.kind === 'loading'
                    ? 'در حال دریافت صورت‌حساب صدور '
                    : row?.kind === 'unavailable'
                      ? 'تلاش دوباره برای دریافت صورت‌حساب صدور '
                      : 'مشاهدهٔ صورت‌حساب صدور '}
                  {number}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function useIssuanceRefreshPending(): boolean {
  return useContext(RefreshAction)?.pending ?? false;
}

export function IssuanceRefreshButton(): React.JSX.Element | null {
  const action = useContext(RefreshAction);
  if (!action) return null;
  return (
    <Button
      type="button"
      tone="secondary"
      className="min-h-11"
      disabled={action.pending}
      onClick={action.refresh}
    >
      به‌روزرسانی سابقهٔ صدور
    </Button>
  );
}

export function IssuanceRefresh({
  readId,
  summary,
  cappedOnly,
  selection,
  rows,
  refreshHref,
  children,
}: {
  readId: string;
  summary: Summary | null;
  cappedOnly?: boolean;
  selection?: { csrf: string; submission: string; limit: number };
  rows: readonly RefreshRow[];
  refreshHref?: string | undefined;
  children?: React.ReactNode;
}): React.JSX.Element | null {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [batch, setBatch] = useState<Batch>({ keys: [] });
  const [read, setRead] = useState<{
    id: string;
    last: Snapshot | null;
    previous: Snapshot | null;
    requested: boolean;
  }>(() => ({
    id: readId,
    last: summary && snapshot(summary, rows),
    previous: null,
    requested: false,
  }));

  // Every successful read advances the baseline, including filter navigation.
  // Only an explicit refresh presents a comparison. Never treat errors as zero.
  if (read.id !== readId) {
    setBatch({ keys: [] });
    setRead({
      id: readId,
      last: summary ? snapshot(summary, rows) : read.last,
      previous: summary && read.requested ? read.last : null,
      requested: false,
    });
    return null;
  }

  // Resolve the current page in display order, never in the order of clicks.
  const targets = rows.flatMap(({ visible, recheckRef, matchKey, number, compensationPoints }) =>
    visible && recheckRef && batch.keys.includes(matchKey)
      ? [{ recheckRef, number, compensationPoints }]
      : [],
  );
  const { result } = batch;
  const retry =
    result?.kind === 'unavailable' ||
    (result?.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE');
  const blocked =
    pending ||
    targets.some((_, index) => batch.rowStatements?.get(index)?.kind === 'loading') ||
    (!!result && result.kind !== 'batch' && result.kind !== 'statements' && !retry);

  async function checkSelected(mode: BatchMode, index?: number): Promise<void> {
    if (
      !selection ||
      blocked ||
      !targets.length ||
      targets.length > selection.limit ||
      targets.length !== batch.keys.length
    )
      return;
    const outcome = index !== undefined && result?.kind === 'batch' ? result.outcomes[index] : null;
    const selected = index === undefined ? targets : targets.slice(index, index + 1);
    if (
      index !== undefined &&
      (mode !== 'statements' ||
        !selected.length ||
        !outcome ||
        !('grantPoints' in outcome) ||
        batch.rowStatements?.get(index)?.kind === 'statement')
    )
      return;
    const form = new FormData();
    form.set(CSRF_FIELD, selection.csrf);
    form.set(SUBMISSION_FIELD, selection.submission);
    // History references use the selection action even for a single statement.
    for (const target of selected) form.append('recheckRef', target.recheckRef);
    const request: Batch =
      index === undefined
        ? { keys: batch.keys, mode, result: { kind: 'loading' } }
        : { ...batch, rowStatements: new Map(batch.rowStatements).set(index, { kind: 'loading' }) };
    setBatch(request);
    let response: BatchResult;
    try {
      response =
        mode === 'statements'
          ? await submitIssuanceStatements(form)
          : await submitIssuanceOutcomes(form);
    } catch (error) {
      unstable_rethrow(error);
      response = { kind: 'unavailable' };
    }
    // A refresh, navigation or session change invalidates an in-flight batch.
    setBatch((current) => {
      if (current !== request) return current;
      if (index === undefined) return { ...request, result: response };
      // Discard the selection on lost authority. A retry must never widen to the whole batch.
      if (response.kind !== 'statements' && response.kind !== 'unavailable')
        return { keys: [], result: response };

      const value = response.kind === 'statements' ? response.statements[0] : undefined;
      // The outcome can prove a newer compensation than the signed history page.
      const row: RowStatement =
        value === undefined ||
        (value &&
          ('addedPoints' in value ||
            (outcome?.status === 'COMPENSATED' && value.compensationPoints === '0')))
          ? { kind: 'unavailable' }
          : { kind: 'statement', value };
      return { ...batch, rowStatements: new Map(batch.rowStatements).set(index, row) };
    });
  }

  const selectionControls =
    selection && summary ? (
      <div
        role="region"
        aria-label="بررسی گروهی صدورها"
        className="mt-3 space-y-3 rounded-lg bg-surface-sunken p-4 text-sm"
      >
        <p>
          برای بررسی گروهی، حداکثر {toPersianDigits(String(selection.limit))} صدور از همین صفحه
          انتخاب کنید.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button
            type="button"
            className="min-h-11"
            disabled={blocked || !targets.length}
            onClick={() => checkSelected('outcomes')}
          >
            {retry && batch.mode === 'outcomes'
              ? 'تلاش دوباره برای بررسی گروهی'
              : 'بررسی صدورهای انتخاب‌شده'}
          </Button>
          <Button
            type="button"
            tone="secondary"
            className="min-h-11"
            disabled={blocked || !targets.length}
            onClick={() => checkSelected('statements')}
          >
            {retry && batch.mode === 'statements'
              ? 'تلاش دوباره برای دریافت صورت‌حساب‌ها'
              : 'مشاهدهٔ صورت‌حساب صدورهای انتخاب‌شده'}
          </Button>
          <span>{toPersianDigits(String(targets.length))} صدور انتخاب شده است.</span>
        </div>
        <IssuanceBatchFeedback
          mode={batch.mode}
          result={result}
          targets={targets}
          statementAction={{
            rows: batch.rowStatements,
            disabled: blocked,
            open: (index) => void checkSelected('statements', index),
          }}
        />
      </div>
    ) : null;

  const previous = read.previous;
  const changes =
    summary &&
    previous &&
    fields.map(([field, label]) => ({
      label,
      change: BigInt(summary[field]) - BigInt(previous.summary[field]),
    }));
  // Compare before applying the filter. A missing row or a change elsewhere
  // in the history says nothing about an individual award on this page.
  const changed: { row: RefreshRow; before: Award }[] = [];
  const inline = new Map<string, React.JSX.Element>();
  for (const row of rows) {
    const before = previous?.visible.get(row.matchKey);
    const moved = before && before.compensationPoints !== row.compensationPoints;
    if (moved) changed.push({ row, before });
    if (row.visible) {
      const checked = batch.keys.includes(row.matchKey);
      const label = 'انتخاب صدور ' + row.number;
      inline.set(
        row.matchKey,
        <>
          {selection && row.recheckRef && (
            <Label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <input
                type="checkbox"
                aria-label={label}
                className="size-5 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                checked={checked}
                disabled={blocked || (!checked && targets.length >= selection.limit)}
                onChange={() =>
                  setBatch({
                    keys: checked
                      ? batch.keys.filter((key) => key !== row.matchKey)
                      : [...batch.keys, row.matchKey],
                  })
                }
              />
              {label}
            </Label>
          )}
          {!moved && row.action}
        </>,
      );
    }
  }

  function refresh(): void {
    setBatch({ keys: [] });
    setRead({ ...read, requested: true, previous: null });
    startTransition(() => {
      if (refreshHref) router.replace(refreshHref, { scroll: false });
      else router.refresh();
    });
  }

  const controls = (
    <div className="mb-3">
      <IssuanceRefreshButton />
      {cappedOnly && summary && !pending && (
        <p className="mt-2 text-sm text-content-muted">
          در این فهرست فقط صدورهایی را می‌بینید که امتیازشان هنگام صدور به‌دلیل سقف کاهش یافته است.
          جمع کل و تغییرات آن شامل همهٔ صدورهاست.
        </p>
      )}
      <div role="status" aria-atomic="true" className="text-sm">
        {pending
          ? 'در حال دریافت سابقهٔ صدور…'
          : changes && (
              <div className="mt-3 space-y-2 rounded-lg bg-surface-sunken p-4">
                <p>تغییر جمع امتیازها در کل سابقهٔ صدور از آخرین دریافت موفق</p>
                {changes.every(({ change }) => change === 0n) && (
                  <p>جمع امتیازهای صدور تغییری نکرده است.</p>
                )}
                <dl className="grid gap-2 sm:grid-cols-3">
                  {changes.map(({ label, change }) => (
                    <div key={label}>
                      <dt className="text-content-muted">{label}</dt>
                      <dd>
                        <bdi dir="ltr">{signedPoints(change)}</bdi>
                      </dd>
                    </div>
                  ))}
                </dl>
                {changed.length > 0 && (
                  <p>
                    میزان اصلاح امتیاز بابت ابطال در {toPersianDigits(String(changed.length))} صدور
                    از فهرست قبلی تغییر کرده است.
                  </p>
                )}
              </div>
            )}
      </div>
      {!pending && changed.length > 0 && (
        <ul aria-label="تغییر امتیاز صدورها بابت ابطال" className="divide-y divide-border">
          {changed.map(({ row, before }) => (
            <li key={row.matchKey} className="space-y-2 py-3">
              <h3 className="font-semibold">صدور {row.number}</h3>
              {before.number !== row.number && (
                <p className="text-sm text-content-muted">شماره در نمایش قبلی {before.number}</p>
              )}
              <p>
                اصلاح بابت ابطال از{' '}
                <bdi dir="ltr">{signedPoints(BigInt(before.compensationPoints))}</bdi> به{' '}
                <bdi dir="ltr">{signedPoints(BigInt(row.compensationPoints))}</bdi> امتیاز
              </p>
              {!row.visible && (
                <p className="text-sm text-content-muted">
                  این صدور دیگر با فیلتر فعلی نمایش داده نمی‌شود.
                </p>
              )}
              {row.action}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
  return (
    <RefreshAction.Provider value={{ pending, refresh, inline, selection: selectionControls }}>
      {controls}
      {children}
    </RefreshAction.Provider>
  );
}
