'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow, useRouter } from 'next/navigation';
import { startTransition, useCallback, useEffect, useId, useRef, useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { groupDigits, MINUS_SIGN, toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import type {
  PurchaseHistoryResult,
  PurchaseHistoryResume,
  PurchaseLookupResult,
  PurchaseStatementResult,
} from '@/server/rewards';
import { Button } from '@/ui/action/Button';
import {
  submitHistoryPurchaseLookup,
  submitPurchaseOutcomes,
  submitPurchaseStatementRefresh,
  submitPurchaseStatements,
} from './actions';
import { PurchaseOutcomeSummary } from './PurchaseLookup';

const messages = {
  ...SESSION_REFUSAL_MESSAGES,
  forbidden: 'دسترسی به سابقهٔ آزمایشی خرید ممکن نیست. صفحه را تازه کنید.',
  stale: 'این سابقه دیگر معتبر نیست. از ابتدا شروع کنید.',
  unavailable: 'دریافت این صفحه از سابقهٔ خرید انجام نشد.',
};

const batchRefusalMessages = {
  ...SESSION_REFUSAL_MESSAGES,
  forbidden:
    'دسترسی به سابقهٔ آزمایشی خرید تأیید نشد. پس از برقراری دسترسی، «نمایش از ابتدا» را بزنید.',
};

function points(value: string): string {
  return value.startsWith('-')
    ? MINUS_SIGN + toPersianDigits(groupDigits(value.slice(1)))
    : toPersianDigits(groupDigits(value));
}

type HistoryPage = Extract<PurchaseHistoryResult, { kind: 'page' }>;
type Totals = Extract<PurchaseStatementResult, { kind: 'found' }>['totals'];
type HistoryItem = Pick<HistoryPage['items'][number], 'suffix' | 'refreshRef'> & {
  evidence: PurchaseLookupResult | 'loading';
  source: 'statement' | 'outcome';
  previous: Totals | null;
  selected: boolean;
};
type LookupStatus = 'loading' | 'missing' | 'unavailable';
// Page one has an empty trail. A null before a deep link marks a missing
// predecessor, even after moving forward and back again.
type HistoryTrail = readonly (string | null)[];
type LoadedPage = Omit<HistoryPage, 'items'> & {
  items: HistoryItem[];
  trail: HistoryTrail;
  checking?: 'row' | 'page' | 'selection' | 'outcomes';
  lookup?: { ref: string; status: LookupStatus } | null;
};
type HistoryState =
  | LoadedPage
  | { kind: 'loading' }
  | { kind: 'unavailable'; trail: HistoryTrail; continuation?: string }
  | { kind: 'batchRefused'; reason: 'forbidden' | SessionRefusal }
  | { kind: 'stale' | 'forbidden' | SessionRefusal };

function checkStatus({ checking, items }: LoadedPage): string {
  if (checking === 'row') return 'در حال بررسی یک سفارش…';
  if (checking === 'selection') return 'در حال بررسی هم‌زمان سفارش‌های انتخاب‌شده…';
  if (checking === 'outcomes') return 'در حال بررسی نتیجهٔ امتیاز سفارش‌های انتخاب‌شده…';
  if (checking === 'page') {
    const remaining = items.filter(({ evidence }) => evidence === 'loading').length;
    return `در حال بررسی صورت‌حساب‌ها… ${toPersianDigits(String(remaining))} صورت‌حساب باقی مانده است. با تغییر یا بارگیری دوبارهٔ صفحه، بررسی متوقف می‌شود.`;
  }
  const checked = items.filter(({ previous }) => previous !== null);
  if (!checked.length)
    return 'برای دیدن اصلاحات تازه، صورت‌حساب هر سفارش را با آخرین دریافت موفق آن مقایسه کنید.';
  const compared = checked.filter(
    ({ evidence }) => evidence !== 'loading' && evidence.kind === 'found',
  ).length;
  if (checked.some(({ source }) => source === 'outcome'))
    return `امتیازهای ${toPersianDigits(String(compared))} سفارش از ${toPersianDigits(String(checked.length))} سفارش بررسی‌شده با آخرین دریافت موفق مقایسه شد.`;
  return `از ${toPersianDigits(String(checked.length))} سفارش بررسی‌شده، ${toPersianDigits(String(compared))} صورت‌حساب با آخرین دریافت موفق مقایسه شد.`;
}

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
  const deduction = previous
    ? BigInt(previous.compensationPoints) - BigInt(totals.compensationPoints)
    : 0n;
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
          {deduction > 0n && (
            <p>بابت اصلاح این سفارش، {points(deduction.toString())} امتیاز آزمایشی کسر شده است.</p>
          )}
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

function RowEvidence({ item }: { item: HistoryItem }): React.ReactNode {
  const { evidence, previous, source } = item;
  const outcome = source === 'outcome';
  if (evidence === 'loading')
    return outcome ? 'در حال دریافت نتیجهٔ امتیاز…' : 'در حال دریافت صورت‌حساب…';
  if (evidence.kind === 'missing')
    return outcome
      ? 'نتیجهٔ آزمایشی این سفارش قابل تأیید نیست.'
      : 'صورت‌حساب آزمایشی این سفارش پیدا نشد.';
  if (evidence.kind !== 'found' && evidence.kind !== 'unposted')
    return outcome
      ? 'دریافت نتیجهٔ امتیاز انجام نشد. دوباره تلاش کنید.'
      : 'دریافت صورت‌حساب انجام نشد.';
  return (
    <>
      {'status' in evidence && <PurchaseOutcomeSummary result={evidence} />}
      {evidence.kind === 'found' && (
        <StatementPoints totals={evidence.totals} previous={previous} />
      )}
    </>
  );
}

function HistoryRow({
  item,
  position,
  busy,
  select,
  refresh,
  lookup,
  openAwards,
}: {
  item: HistoryItem;
  position: number;
  busy: boolean;
  select: (checked: boolean) => void;
  refresh: () => void;
  lookup: LookupStatus | undefined;
  openAwards: () => void;
}): React.JSX.Element {
  const { evidence, source } = item;
  const labelId = useId();
  const row = ' برای سفارش ردیف ' + toPersianDigits(String(position));
  const awardsLabel =
    lookup === 'unavailable' ? 'تلاش دوباره برای جزئیات پاداش' : 'مشاهدهٔ جزئیات پاداش';
  const label =
    source === 'statement' && evidence !== 'loading' && evidence.kind === 'unavailable'
      ? 'تلاش دوباره'
      : 'به‌روزرسانی صورت‌حساب';
  return (
    <li className="space-y-2 border-t pt-2">
      <Label className="inline-flex min-h-11 cursor-pointer items-center gap-2">
        <input
          type="checkbox"
          aria-labelledby={labelId}
          className="size-5 shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          checked={item.selected}
          disabled={busy}
          onChange={(event) => select(event.currentTarget.checked)}
        />
        <strong id={labelId}>
          انتخاب ردیف {toPersianDigits(String(position))} · پایان شناسهٔ سفارش{' '}
          <bdi dir="ltr">{item.suffix}</bdi>
        </strong>
      </Label>
      <div role="status" aria-atomic="true">
        <RowEvidence item={item} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          tone="secondary"
          className="min-h-11"
          disabled={busy}
          aria-label={label + row}
          onClick={refresh}
        >
          {label}
        </Button>
        <Button
          type="button"
          tone="secondary"
          className="min-h-11"
          disabled={busy}
          aria-label={awardsLabel + row}
          onClick={openAwards}
        >
          {awardsLabel}
        </Button>
      </div>
      {lookup === 'loading' && <p role="status">در حال دریافت جزئیات پاداش…</p>}
      {lookup === 'missing' && <p role="status">پاداشی برای این سفارش پیدا نشد.</p>}
      {lookup === 'unavailable' && <p role="alert">دریافت جزئیات پاداش این سفارش انجام نشد.</p>}
    </li>
  );
}

// Keep earlier hops for a same-tab round trip without growing the URL. Only
// opaque continuations are retained, never rows, totals or an authorization.
let lastAwardTrail: HistoryTrail = [];

function returnTrail(resume: PurchaseHistoryResume): HistoryTrail {
  const saved = lastAwardTrail;
  lastAwardTrail = [];
  if (resume.page === 'first') return [];
  if (resume.page === 'second') return [resume.token];
  return saved.at(-1) === resume.token ? saved : [null, resume.token];
}

export function PurchaseHistory({
  csrf,
  submission,
  loadAction,
  resume,
  filterHint,
}: {
  csrf: string;
  submission: string;
  loadAction: (form: FormData) => Promise<PurchaseHistoryResult>;
  resume?: PurchaseHistoryResume | null;
  filterHint?: string;
}): React.JSX.Element {
  const router = useRouter();
  const labelId = useId();
  const hintId = useId();
  const [compensatedOnly, setCompensatedOnly] = useState(resume?.compensatedOnly ?? false);
  const [result, setResult] = useState<HistoryState | null>(
    resume === null ? { kind: 'stale' } : resume ? { kind: 'loading' } : null,
  );
  const active = useRef<symbol | null>(null);

  const page = result?.kind === 'page' ? result : null;

  const historyForm = useCallback((): FormData => {
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set(SUBMISSION_FIELD, submission);
    return form;
  }, [csrf, submission]);

  async function readRows<T>(
    refs: readonly string[],
    action: (form: FormData) => Promise<T>,
  ): Promise<T | { kind: 'unavailable' }> {
    const form = historyForm();
    for (const ref of refs) form.append('refreshRef', ref);
    try {
      return await action(form);
    } catch (error) {
      unstable_rethrow(error);
      return { kind: 'unavailable' };
    }
  }

  async function openAwards(ref: string): Promise<void> {
    if (!page || active.current) return;
    const operation = Symbol();
    active.current = operation;
    setResult({ ...page, checking: 'row', lookup: { ref, status: 'loading' } });
    const response = await readRows([ref], submitHistoryPurchaseLookup);
    if (active.current !== operation) return;
    active.current = null;
    if (response.kind === 'found') {
      lastAwardTrail = page.trail.length > 1 ? page.trail : [];
      startTransition(() => {
        setResult({ ...page, lookup: null });
        router.push(response.href);
      });
    } else if (response.kind === 'missing' || response.kind === 'unavailable') {
      setResult({ ...page, lookup: { ref, status: response.kind } });
    } else {
      const reason = response.kind === 'REFUSED' ? response.reason : response.kind;
      setResult({ kind: reason === 'invalid' ? 'stale' : reason });
    }
  }

  function setSelection(target: HistoryItem | null, selected: boolean): void {
    if (!page || active.current) return;
    setResult({
      ...page,
      items: page.items.map((item) => (!target || item === target ? { ...item, selected } : item)),
    });
  }

  async function recheck(
    targets: readonly HistoryItem[],
    checking: NonNullable<LoadedPage['checking']>,
  ): Promise<void> {
    if (!page || active.current || !targets.length) return;
    const operation = Symbol();
    active.current = operation;
    let items = page.items.map<HistoryItem>((item) => {
      if (!targets.includes(item)) return item;
      const { evidence, previous } = item;
      return {
        ...item,
        source: checking === 'outcomes' ? 'outcome' : 'statement',
        evidence: 'loading',
        previous: evidence !== 'loading' && evidence.kind === 'found' ? evidence.totals : previous,
      };
    });
    // Keep progressive page checks, but submit the entire selection in one read.
    const batch = checking === 'selection' || checking === 'outcomes';
    const groups = batch ? [targets] : targets.map((item) => [item]);
    for (const group of groups) {
      setResult({ ...page, items, checking, lookup: null });
      const refs = group.map((item) => item.refreshRef);
      const response =
        checking === 'outcomes'
          ? await readRows(refs, submitPurchaseOutcomes)
          : checking === 'selection'
            ? await readRows(refs, submitPurchaseStatements)
            : await readRows(refs, submitPurchaseStatementRefresh);
      if (active.current !== operation) return;
      if (
        response.kind === 'REFUSED' ||
        response.kind === 'forbidden' ||
        response.kind === 'invalid'
      ) {
        active.current = null;
        const reason = response.kind === 'REFUSED' ? response.reason : response.kind;
        if (batch && reason !== 'invalid') {
          // A restart must not replay signed rows or a saved award return path.
          lastAwardTrail = [];
          setResult({ kind: 'batchRefused', reason });
        } else setResult({ kind: reason === 'invalid' ? 'stale' : reason });
        return;
      }
      const results =
        response.kind === 'batch'
          ? 'outcomes' in response
            ? response.outcomes
            : response.statements
          : group.map(() => response);
      items = items.map((item) => {
        const index = refs.indexOf(item.refreshRef);
        if (index < 0) return item;
        return { ...item, evidence: results[index] ?? { kind: 'unavailable' } };
      });
    }
    active.current = null;
    setResult({ ...page, items, lookup: null });
  }

  const loadPage = useCallback(
    async (
      trail: HistoryTrail,
      onlyDeductions: boolean,
      continuation = trail.at(-1) ?? undefined,
    ): Promise<void> => {
      // Navigating or reloading supersedes any remaining reads for the old page.
      const operation = Symbol();
      active.current = operation;
      setResult({ kind: 'loading' });
      const form = historyForm();
      if (onlyDeductions) form.set('compensatedOnly', 'true');
      if (continuation) form.set('continuation', continuation);
      let response: PurchaseHistoryResult;
      try {
        response = await loadAction(form);
      } catch (error) {
        unstable_rethrow(error);
        response = { kind: 'unavailable' };
      }
      if (active.current !== operation) return;
      active.current = null;
      if (response.kind === 'page') {
        setResult({
          ...response,
          trail,
          items: response.items.map(({ suffix, refreshRef, ...totals }) => ({
            suffix,
            refreshRef,
            evidence: { kind: 'found', totals },
            source: 'statement',
            previous: null,
            selected: false,
          })),
        });
      } else if (response.kind === 'unavailable') {
        setResult({ kind: 'unavailable', trail, continuation });
      } else setResult({ kind: response.kind });
    },
    [historyForm, loadAction],
  );

  useEffect(() => {
    let mounted = true;
    if (resume) {
      // Defer dispatch until mount is confirmed, including Strict Mode's remount.
      queueMicrotask(() => {
        if (mounted) void loadPage(returnTrail(resume), resume.compensatedOnly, resume.token);
      });
    } else lastAwardTrail = [];
    return () => {
      mounted = false;
      active.current = null;
    };
  }, [loadPage, resume]);

  function load(trail: HistoryTrail = [], onlyDeductions = compensatedOnly): Promise<void> {
    return loadPage(trail, onlyDeductions);
  }

  const navigationLocked = page?.checking === 'row';
  const selected = page?.items.filter((item) => item.selected) ?? [];
  const failed =
    page?.items.filter(
      ({ source, evidence }) =>
        source === 'statement' && evidence !== 'loading' && evidence.kind === 'unavailable',
    ) ?? [];
  const selectionAction = selected.every((item) => failed.includes(item))
    ? 'تلاش دوباره برای'
    : 'بررسی هم‌زمان';
  const next = page?.next;
  const currentTrail = result?.kind === 'unavailable' ? result.trail : page?.trail;
  const error = result && result.kind !== 'loading' && result.kind !== 'page' ? result : null;
  const canRead =
    !error ||
    error.kind === 'stale' ||
    error.kind === 'unavailable' ||
    error.kind === 'SESSION_UNAVAILABLE';
  return (
    <section
      dir="rtl"
      aria-label="سابقهٔ آزمایشی خریدهای من"
      className="mb-4 space-y-3 rounded-lg bg-surface-sunken p-4 text-sm"
    >
      <h3 className="font-bold">سابقهٔ آزمایشی خریدهای من</h3>
      <p>
        سفارش‌های آزمایشی شما از جدیدترین به قدیمی‌ترین نمایش داده می‌شوند. این امتیازها اعتبار خرید
        ایجاد نمی‌کنند، به موجودی پاداش شما اضافه نمی‌شوند و قابل خرج کردن نیستند. مشاهدهٔ جزئیات
        پاداش فقط سوابق ثبت‌شده را می‌خواند.
      </p>
      {canRead && (
        <div>
          <Label className="inline-flex min-h-11 cursor-pointer items-center gap-2 font-medium">
            <input
              type="checkbox"
              name="compensatedOnly"
              value="true"
              className="size-5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
              aria-labelledby={labelId}
              aria-describedby={filterHint ? hintId : undefined}
              checked={compensatedOnly}
              disabled={navigationLocked || result?.kind === 'loading'}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setCompensatedOnly(checked);
                if (result) void load([], checked);
              }}
            />
            <span id={labelId}>فقط خریدهای دارای کسر امتیاز</span>
          </Label>
          {filterHint && (
            <p id={hintId} className="text-content-muted">
              {filterHint}
            </p>
          )}
        </div>
      )}

      {result?.kind === 'loading' && <p role="status">در حال دریافت سابقهٔ خرید…</p>}
      {error && (
        <p role="alert">
          {error.kind === 'batchRefused'
            ? batchRefusalMessages[error.reason]
            : messages[error.kind]}
        </p>
      )}
      {page && (
        <>
          <p role="status">
            {page.items.length
              ? `${toPersianDigits(String(page.items.length))} سفارش در این صفحه`
              : compensatedOnly
                ? 'خرید آزمایشی با کسر امتیاز پیدا نشد.'
                : 'سفارش آزمایشی ثبت نشده است.'}
          </p>
          {page.items.length > 0 && (
            <>
              <p role="status">{checkStatus(page)}</p>
              <p>برای بررسی هم‌زمان چند سفارش، ردیف‌های همین صفحه را انتخاب کنید.</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  tone={selected.length ? 'primary' : 'secondary'}
                  className="min-h-11"
                  disabled={!!page.checking}
                  onClick={() => {
                    if (selected.length) void recheck(selected, 'selection');
                    else void recheck(page.items, 'page');
                  }}
                >
                  {selected.length
                    ? `${selectionAction} ${toPersianDigits(String(selected.length))} سفارش انتخاب‌شده`
                    : 'بررسی دوبارهٔ صورت‌حساب‌های این صفحه'}
                </Button>
                {selected.length > 0 && (
                  <Button
                    type="button"
                    tone="secondary"
                    className="min-h-11"
                    disabled={!!page.checking}
                    onClick={() => void recheck(selected, 'outcomes')}
                  >
                    بررسی نتیجهٔ امتیاز {toPersianDigits(String(selected.length))} سفارش انتخاب‌شده
                  </Button>
                )}
                {selected.length > 0 ? (
                  <Button
                    type="button"
                    tone="secondary"
                    className="min-h-11"
                    disabled={!!page.checking}
                    onClick={() => setSelection(null, false)}
                  >
                    لغو انتخاب‌ها
                  </Button>
                ) : (
                  failed.length > 0 && (
                    <Button
                      type="button"
                      tone="secondary"
                      className="min-h-11"
                      disabled={!!page.checking}
                      onClick={() => void recheck(failed, 'page')}
                    >
                      تلاش دوباره فقط برای {toPersianDigits(String(failed.length))} صورت‌حساب
                      دریافت‌نشده
                    </Button>
                  )
                )}
              </div>
            </>
          )}
          <ol className="space-y-3">
            {page.items.map((item, index) => (
              <HistoryRow
                key={item.refreshRef}
                item={item}
                position={index + 1}
                busy={!!page.checking}
                select={(checked) => setSelection(item, checked)}
                refresh={() => void recheck([item], 'row')}
                lookup={page.lookup?.ref === item.refreshRef ? page.lookup.status : undefined}
                openAwards={() => void openAwards(item.refreshRef)}
              />
            ))}
          </ol>
          {page.trail.length > 0 && <p>برای دیدن خریدهای تازه، «نمایش از ابتدا» را بزنید.</p>}
        </>
      )}
      {result?.kind !== 'loading' && (canRead || result?.kind === 'batchRefused') && (
        <div className="flex flex-wrap gap-2">
          {page && page.trail.length > 0 && page.trail.at(-2) !== null && (
            <Button
              type="button"
              tone="secondary"
              className="min-h-11"
              disabled={navigationLocked}
              onClick={() => void load(page.trail.slice(0, -1))}
            >
              صفحهٔ قبلی خریدها
            </Button>
          )}
          {page && next && (
            <Button
              type="button"
              className="min-h-11"
              disabled={navigationLocked}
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
              disabled={navigationLocked}
              onClick={() =>
                void loadPage(
                  currentTrail,
                  compensatedOnly,
                  result?.kind === 'unavailable' ? result.continuation : undefined,
                )
              }
            >
              {page ? 'به‌روزرسانی خریدهای این صفحه' : 'تلاش دوباره'}
            </Button>
          )}
          {(!currentTrail || currentTrail.length > 0) && (
            <Button
              type="button"
              tone="secondary"
              className="min-h-11"
              disabled={navigationLocked}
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
