'use client';

import { TZDate } from '@date-fns/tz';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { POLICY_COVERAGES } from '@/lib/asset-record-fields';
import {
  DISPLAY_TIME_ZONE,
  formatJalaliDateLong,
  formatJalaliDateTime,
  formatMoney,
  normalizePersianLetters,
  toLatinDigits,
  toPersianDigits,
  withoutBidiControls,
} from '@/lib/format';
import { canonicalDateInput } from '@/lib/format/jalali-input';
import { policyCoverageLabel } from '@/lib/labels';
import { CONTEXT_PARAM } from '@/lib/page-context';
import {
  Button,
  EmptyState,
  Field,
  Identifier,
  IsolatedText,
  JalaliDateInput,
  controlClassName,
  TableScroll,
} from '@/ui';

const subscribeNever = () => () => undefined;
const fa = (value: number): string => toPersianDigits(String(value));

// Mirror canonicalAssetIdentifier on the write path without importing server code.
function canonicalNumber(value: string): string {
  return toLatinDigits(normalizePersianLetters(value.normalize('NFKC')))
    .replace(/ـ/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface PolicyCard {
  readonly id: string;
  readonly number: string;
  readonly item: ReactNode;
}

interface PolicyItem extends PolicyCard {
  readonly receipt?: ReactNode;
  readonly blockers: readonly { id: string; start: number; end: number }[];
  readonly historyAnchor: string | undefined;
  readonly mismatch: boolean;
  readonly unavailable: boolean;
  readonly insurer: string;
  readonly coverage: string;
  readonly status: string;
  readonly verification: string | undefined;
  readonly validFrom: string;
  readonly validTo: string;
  readonly period: ReactNode;
  readonly premium: string | null;
  readonly insuredValue: string | null;
  readonly simulationLink: ReactNode;
}

const UNKNOWN = 'نامشخص';

function selectionKey(policy: PolicyItem): string {
  return policy.historyAnchor ?? policy.id;
}

function amountChange(first: string | null, second: string | null): string {
  if (first === null || second === null) return UNKNOWN;
  const delta = BigInt(second) - BigInt(first);
  if (delta === 0n) return 'برابر است';
  return `${formatMoney(delta < 0n ? -delta : delta)} ${delta < 0n ? 'کمتر' : 'بیشتر'}`;
}

function comparisonDateTime(instant: string): string {
  const date = new Date(instant);
  const seconds = date.getUTCSeconds();
  const milliseconds = date.getUTCMilliseconds();
  const suffix = seconds || milliseconds ? `:${String(seconds).padStart(2, '0')}` : '';
  const fraction = milliseconds ? `٫${String(milliseconds).padStart(3, '0')}` : '';
  return formatJalaliDateTime(date) + toPersianDigits(suffix + fraction);
}

function comparisonTime(instant: string): ReactNode {
  return (
    <time dir="ltr" dateTime={instant}>
      {comparisonDateTime(instant)}
    </time>
  );
}

function comparePeriods(first: PolicyItem, second: PolicyItem): ReactNode {
  const firstStart = Date.parse(first.validFrom);
  const firstEnd = Date.parse(first.validTo);
  const secondStart = Date.parse(second.validFrom);
  const secondEnd = Date.parse(second.validTo);
  if (!(firstStart < firstEnd && secondStart < secondEnd)) return UNKNOWN;

  // The later start and earlier exclusive end delimit either the intersection or the gap.
  const start = Math.max(firstStart, secondStart);
  const end = Math.min(firstEnd, secondEnd);
  const from = comparisonTime(new Date(Math.min(start, end)).toISOString());
  if (start === end) {
    return <>پایان یک دوره و آغاز دورهٔ دیگر در {from} به وقت تهران هم‌زمان‌اند.</>;
  }
  const until = comparisonTime(new Date(Math.max(start, end)).toISOString());
  return (
    <>
      {start < end ? 'بازهٔ مشترک' : 'فاصلهٔ بین دو دوره'} از {from} تا پیش از {until} به وقت تهران
    </>
  );
}

function ComparisonTable({ first, second }: { first: PolicyItem; second: PolicyItem }): ReactNode {
  const overlap = first.blockers.find(({ id }) => id === second.id);
  const row = (label: string, value: (policy: PolicyItem) => ReactNode): ReactNode => (
    <tr className="border-t border-border">
      <th scope="row">{label}</th>
      <td>{value(first)}</td>
      <td>{value(second)}</td>
    </tr>
  );
  const money = (label: string, field: 'premium' | 'insuredValue'): ReactNode =>
    row(label, (policy) => (
      <>
        {policy[field] === null ? UNKNOWN : formatMoney(policy[field])}
        {policy === second && (
          <span className="block text-content-muted">
            نسبت به بیمه‌نامهٔ اول {amountChange(first[field], second[field])}
          </span>
        )}
      </>
    ));
  return (
    <>
      <TableScroll label="مقایسهٔ سوابق بیمه">
        <table className="w-full min-w-[32rem] table-fixed text-start [overflow-wrap:anywhere] [&_td]:p-2 [&_th]:p-2 [&_th]:text-start">
          <caption className="py-2 font-medium">
            مقایسهٔ سوابق بیمهٔ {policyCoverageLabel(first.coverage)}
          </caption>
          <thead>
            <tr>
              <th scope="col">مشخصات</th>
              <th scope="col">بیمه‌نامهٔ اول</th>
              <th scope="col">بیمه‌نامهٔ دوم</th>
            </tr>
          </thead>
          <tbody>
            {row('شمارهٔ بیمه‌نامه', (p) => (
              <Identifier>{p.number}</Identifier>
            ))}
            {row('بیمه‌گر', (p) => (
              <IsolatedText>{p.insurer}</IsolatedText>
            ))}
            {row('آغاز به وقت تهران', (p) => comparisonTime(p.validFrom))}
            {row('پایان به وقت تهران', (p) => comparisonTime(p.validTo))}
            <tr className="border-t border-border">
              <th scope="row">مقایسهٔ دوره‌ها</th>
              <td colSpan={2}>
                {comparePeriods(first, second)}
                <span className="block text-content-muted">
                  فقط تاریخ‌های دو بیمه‌نامهٔ انتخابی مقایسه شده‌اند. این مقایسه پوشش بیمه را تأیید
                  نمی‌کند.
                </span>
              </td>
            </tr>
            {overlap && (
              <tr className="border-t border-border">
                <th scope="row">هم‌پوشانی تمدید پیشنهادی بیمه‌نامهٔ اول با بیمه‌نامهٔ دوم</th>
                <td colSpan={2}>
                  از {comparisonTime(new Date(overlap.start).toISOString())} تا پیش از{' '}
                  {comparisonTime(new Date(overlap.end).toISOString())} به وقت تهران
                  <span className="block">تمدید در دسترس نیست.</span>
                </td>
              </tr>
            )}
            {row('وضعیت بر اساس سوابق', (p) => p.status)}
            {row('مقایسهٔ شبیه‌سازی‌شده', (p) => p.verification ?? UNKNOWN)}
            {money('حق بیمه', 'premium')}
            {money('سرمایهٔ بیمه', 'insuredValue')}
            {(first.simulationLink || second.simulationLink) &&
              row('پیشنهادهای آزمایشی', (p) => p.simulationLink ?? 'در دسترس نیست')}
          </tbody>
        </table>
      </TableScroll>
      <p className="mt-2 text-content-muted">استعلام زنده از بیمه‌گر برای هیچ‌یک تأیید نشده است.</p>
    </>
  );
}

interface HistoryComparison {
  readonly byId: ReadonlyMap<string, PolicyItem>;
  readonly open: (first: PolicyItem, second: PolicyItem) => void;
}

const BlockerContext = createContext<HistoryComparison | null>(null);
const COMPARE_RECORDS = 'مقایسهٔ دو بیمه‌نامهٔ ثبت‌شده';

export function CompareBlocker({
  sourceId,
  blockerId,
}: {
  sourceId: string;
  blockerId: string;
}): ReactNode {
  const comparison = useContext(BlockerContext);
  const source = comparison?.byId.get(sourceId);
  const blocker = comparison?.byId.get(blockerId);
  if (
    !comparison ||
    !source ||
    !blocker ||
    source === blocker ||
    source.coverage !== blocker.coverage ||
    !source.blockers.some(({ id }) => id === blockerId)
  )
    return null;
  return (
    <Button
      type="button"
      className="self-start"
      tone="secondary"
      aria-label={`${COMPARE_RECORDS} — ${withoutBidiControls(source.number)} و ${withoutBidiControls(blocker.number)} با آغاز ${comparisonDateTime(blocker.validFrom)}`}
      onClick={() => comparison.open(source, blocker)}
    >
      {COMPARE_RECORDS}
    </Button>
  );
}

function comparablePolicies(history: readonly PolicyItem[]): PolicyItem[] {
  const counts = new Map<string, number>();
  for (const { coverage } of history) counts.set(coverage, (counts.get(coverage) ?? 0) + 1);
  return history.filter(
    ({ coverage }) =>
      POLICY_COVERAGES.some((known) => known === coverage) && (counts.get(coverage) ?? 0) >= 2,
  );
}

function useHistoryComparison(history: readonly PolicyItem[]): {
  controls: ReactNode;
  comparison: HistoryComparison | null;
} {
  const field = useRef<HTMLFieldSetElement>(null);
  const scope = JSON.stringify(history.map((p) => [p.id, selectionKey(p), p.coverage, p.blockers]));
  const [selection, select] = useState({ scope, firstId: '', secondId: '' });
  if (selection.scope !== scope) select({ scope, firstId: '', secondId: '' });
  const { firstId, secondId } = selection;
  const choices = comparablePolicies(history);
  const keys = new Set(history.map(selectionKey));
  const byId = new Map(choices.map((p) => [p.id, p]));
  if (
    !choices.length ||
    keys.has('') ||
    keys.size !== history.length ||
    byId.size !== choices.length
  )
    return { controls: null, comparison: null };

  const comparison: HistoryComparison = {
    byId,
    open(a, b) {
      if (byId.get(a.id) !== a || byId.get(b.id) !== b || a === b || a.coverage !== b.coverage)
        return;
      select({ scope, firstId: selectionKey(a), secondId: selectionKey(b) });
      field.current?.focus({ preventScroll: true });
      field.current?.scrollIntoView?.({ block: 'start' });
    },
  };

  // Resolve both selections against this authorized history on every render, including refreshes.
  const first = choices.find((p) => selectionKey(p) === firstId);
  const compatible = choices.filter((p) => p.coverage === first?.coverage && p.id !== first?.id);
  const second = compatible.find((p) => selectionKey(p) === secondId);
  const options = (items: readonly PolicyItem[]): ReactNode =>
    items.map((p) => (
      <option key={p.id} value={selectionKey(p)}>
        {withoutBidiControls(p.number)} — {withoutBidiControls(p.insurer)} —{' '}
        {policyCoverageLabel(p.coverage)} — پایان {comparisonDateTime(p.validTo)}
      </option>
    ));
  const controls = (
    <fieldset
      ref={field}
      tabIndex={-1}
      dir="rtl"
      className="min-w-0 space-y-3 rounded-lg border border-border p-3 text-sm text-content"
    >
      <legend className="px-1 font-medium">مقایسهٔ دو بیمه‌نامه با پوشش یکسان</legend>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="بیمه‌نامهٔ اول" className="min-w-0">
          {(control) => (
            <select
              {...control}
              className={controlClassName}
              value={first ? firstId : ''}
              onChange={(event) =>
                select({ scope, firstId: event.currentTarget.value, secondId: '' })
              }
            >
              <option value="">انتخاب از همهٔ سوابق این دارایی</option>
              {options(choices)}
            </select>
          )}
        </Field>
        <Field label="بیمه‌نامهٔ دوم" className="min-w-0">
          {(control) => (
            <select
              {...control}
              className={controlClassName}
              disabled={!first}
              value={second ? secondId : ''}
              onChange={(event) => select({ scope, firstId, secondId: event.currentTarget.value })}
            >
              <option value="">انتخاب بیمه‌نامه با همان پوشش</option>
              {options(compatible)}
            </select>
          )}
        </Field>
      </div>
      {first && second && <ComparisonTable first={first} second={second} />}
    </fieldset>
  );
  return { controls, comparison };
}

const REVEAL_POLICY = 'نمایش در فهرست بیمه‌نامه‌ها';

interface Interval {
  readonly from: number;
  readonly until: number;
}

interface Contributor {
  readonly policy: PolicyItem;
  readonly index: number;
}

interface Overlap extends Interval {
  readonly contributors: readonly Contributor[];
}

function recordedPeriods(
  range: Interval,
  periods: readonly (Interval & { policy: PolicyItem })[],
): { gaps: Interval[]; overlaps: Overlap[] } {
  const gaps: Interval[] = [];
  const overlaps: Overlap[] = [];
  const boundaries = periods.flatMap(({ from, until, policy }, index) => {
    const record = { policy, index };
    return [
      { at: from, record, starts: true },
      { at: until, record, starts: false },
    ];
  });
  const active = new Set<Contributor>();
  let cursor = range.from;
  // Matches are clipped and half-open. All changes at the same instant take
  // effect before the next span, so touching records never overlap.
  for (const { at, record, starts } of boundaries.sort((a, b) => a.at - b.at)) {
    if (cursor < at) {
      if (!active.size) gaps.push({ from: cursor, until: at });
      if (active.size > 1) overlaps.push({ from: cursor, until: at, contributors: [...active] });
    }
    if (starts) active.add(record);
    else active.delete(record);
    cursor = at;
  }
  if (cursor < range.until) gaps.push({ from: cursor, until: range.until });
  return { gaps, overlaps };
}

// Each endpoint is a Tehran calendar boundary. Historical days can be shorter or longer than 24h.
function tehranMidnight(day: string, offset: 0 | 1): number {
  const date = new Date(day);
  return new TZDate(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() + offset,
    0,
    0,
    0,
    DISPLAY_TIME_ZONE,
  ).getTime();
}

export function HistoryDateField({
  label,
  day,
  error,
  reset,
  focusOnReset = false,
  onDay,
}: {
  label: string;
  day: string | null;
  error: string | undefined;
  reset: number;
  focusOnReset?: boolean;
  onDay: (value: string | null) => void;
}): ReactNode {
  const field = useRef<HTMLDivElement>(null);
  const latest = useRef({ day, onDay });
  // Publish only committed props before the observer sees a typed edit.
  useLayoutEffect(() => {
    latest.current = { day, onDay };
  }, [day, onDay]);
  useLayoutEffect(() => {
    const canonical = field.current?.querySelector<HTMLInputElement>('input[type="hidden"]');
    if (!canonical) return;
    if (reset && focusOnReset)
      field.current?.querySelector<HTMLInputElement>('input[type="text"]')?.focus();
    // Calendar selection updates the canonical value without a text change event.
    const observer = new MutationObserver(() => {
      const value = canonical.value;
      if (value && value !== latest.current.day) latest.current.onDay(value);
    });
    observer.observe(canonical, { attributeFilter: ['value'] });
    return () => observer.disconnect();
  }, [reset, focusOnReset]);

  return (
    <div ref={field} className="min-w-0">
      <Field label={label} error={error}>
        {(control) => (
          <JalaliDateInput
            key={reset}
            {...control}
            type="date"
            className={controlClassName}
            onChange={({ currentTarget: { value } }) =>
              onDay(value.trim() ? canonicalDateInput(value, false) : '')
            }
          />
        )}
      </Field>
    </div>
  );
}

function HistoryByDate({
  history,
  comparison,
  onReveal,
}: {
  history: readonly PolicyItem[];
  comparison: HistoryComparison | null;
  onReveal: (anchor: string | undefined) => void;
}): ReactNode {
  const [reset, setReset] = useState(0);
  const [first, setFirst] = useState<string | null>('');
  const [last, setLast] = useState<string | null>('');
  const [coverage, setCoverage] = useState('');
  const resultPrefix = useId();
  // A blank end preserves single-day lookup. An invalid edit must never fall back to one day.
  const finalDay = last === '' ? first : last;
  const reversed = Boolean(first && finalDay && finalDay < first);
  const range =
    first && finalDay && !reversed
      ? { from: tehranMidnight(first, 0), until: tehranMidnight(finalDay, 1) }
      : null;
  const singleDay = first === finalDay;
  const matches = range
    ? history.flatMap((policy) => {
        if (coverage && policy.coverage !== coverage) return [];
        const from = Math.max(range.from, Date.parse(policy.validFrom));
        const until = Math.min(range.until, Date.parse(policy.validTo));
        return from < until ? [{ policy, from, until }] : [];
      })
    : [];
  const periods = range && coverage ? recordedPeriods(range, matches) : null;
  // Only offer pairs within these results. Never retain policy data across a history refresh.
  const choices = comparison ? comparablePolicies(matches.map(({ policy }) => policy)) : [];
  const scope = JSON.stringify([
    first,
    last,
    coverage,
    choices.map((p) => [p.id, selectionKey(p), p.coverage, p.validFrom, p.validTo, p.status]),
  ]);
  const [picked, setPicked] = useState<{ scope: string; ids: string[] }>({ scope, ids: [] });
  if (picked.scope !== scope) setPicked({ scope, ids: [] });
  const byId = new Map(choices.map((p) => [p.id, p]));
  const [primary, secondary] = picked.ids.map((id) => byId.get(id));
  const pick = (p: PolicyItem, resultId: string): ReactNode => {
    if (!byId.has(p.id)) return null;
    const checked = p === primary || p === secondary;
    const disabled = !checked && (!!secondary || (!!primary && p.coverage !== primary.coverage));
    const label =
      p === primary ? 'بیمه‌نامهٔ اول' : p === secondary ? 'بیمه‌نامهٔ دوم' : 'انتخاب برای مقایسه';
    const checkboxId = `${resultId}-pick`;
    return (
      <label htmlFor={checkboxId} className="flex min-h-11 items-center gap-2">
        <input
          id={checkboxId}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-labelledby={`${checkboxId}-label ${resultId}`}
          onChange={() => {
            if (disabled) return;
            const ids = checked ? picked.ids.filter((id) => id !== p.id) : [...picked.ids, p.id];
            setPicked({ scope, ids });
          }}
        />
        <span id={`${checkboxId}-label`}>{label}</span>
      </label>
    );
  };
  const invalidDate = 'تاریخ شمسی معتبر وارد کنید.';
  return (
    <fieldset
      dir="rtl"
      className="min-w-0 space-y-3 rounded-lg border border-border p-3 text-sm text-content"
    >
      <legend className="px-1 font-medium">جست‌وجو در سوابق بیمه بر اساس تاریخ</legend>
      <p className="text-content-muted">
        برای بررسی یک روز، فقط تاریخ آغاز را وارد کنید. بازه شامل روز پایان هم می‌شود. برای دیدن
        فاصله‌ها و هم‌پوشانی‌های زمانی در سوابق، نوع پوشش را انتخاب کنید.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <HistoryDateField
          day={first}
          label="تاریخ آغاز شمسی به وقت تهران"
          error={
            first === null
              ? invalidDate
              : first === '' && last
                ? 'تاریخ آغاز را وارد کنید.'
                : undefined
          }
          reset={reset}
          focusOnReset
          onDay={setFirst}
        />
        <HistoryDateField
          day={last}
          label="تاریخ پایان شمسی به وقت تهران (اختیاری)"
          error={
            last === null
              ? invalidDate
              : reversed
                ? 'تاریخ پایان نباید پیش از تاریخ آغاز باشد.'
                : undefined
          }
          reset={reset}
          onDay={setLast}
        />
      </div>
      {(first !== '' || last !== '') && (
        <Button
          type="button"
          tone="secondary"
          onClick={() => {
            setFirst('');
            setLast('');
            setCoverage('');
            setReset((value) => value + 1);
          }}
        >
          پاک کردن تاریخ
        </Button>
      )}
      {range && (
        <Field label="نوع پوشش در بازهٔ انتخابی">
          {(control) => (
            <select
              {...control}
              className={controlClassName}
              value={coverage}
              onChange={({ currentTarget: { value } }) =>
                setCoverage(POLICY_COVERAGES.find((known) => known === value) ?? '')
              }
            >
              <option value="">همهٔ پوشش‌ها</option>
              {POLICY_COVERAGES.map((kind) => (
                <option key={kind} value={kind}>
                  {policyCoverageLabel(kind)}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      <p aria-live="polite">
        {range && (
          <>
            {singleDay ? 'برای' : 'از'} {formatJalaliDateLong(range.from)}
            {!singleDay && ` تا ${formatJalaliDateLong(range.until - 1)}`}
            {matches.length
              ? `، ${fa(matches.length)} دوره در سوابق قابل مشاهده پیدا شد.`
              : ' دوره‌ای در سوابق قابل مشاهده پیدا نشد.'}
          </>
        )}
      </p>
      {range && (
        <p className="text-content-muted">
          فیلترهای فهرست در این جست‌وجو اثری ندارند. این جست‌وجو فقط بر اساس تاریخ‌های ثبت‌شده است و
          پوشش بیمه یا استعلام زنده از بیمه‌گر را تأیید نمی‌کند.
        </p>
      )}
      {periods && (
        <section aria-label="فاصله‌های زمانی در سوابق" aria-live="polite" className="space-y-1">
          <p>این بررسی شامل سوابق قابل مشاهدهٔ همین نوع پوشش، حتی بیمه‌نامه‌های لغوشده، است.</p>
          {periods.gaps.length ? (
            <>
              <p className="font-medium">
                بازه‌های بدون سابقهٔ {policyCoverageLabel(coverage)} به وقت تهران
              </p>
              <ul className="list-inside list-disc">
                {periods.gaps.map(({ from, until }) => (
                  <li key={from}>
                    از {comparisonTime(new Date(from).toISOString())} تا پیش از{' '}
                    {comparisonTime(new Date(until).toISOString())}
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>
              در سوابق قابل مشاهدهٔ {policyCoverageLabel(coverage)} برای این{' '}
              {singleDay ? 'روز' : 'بازه'} فاصله‌ای نیست.
            </p>
          )}
        </section>
      )}
      {periods && (
        <section aria-label="هم‌پوشانی‌های زمانی در سوابق" className="space-y-1">
          <p aria-live="polite" className="font-medium">
            {periods.overlaps.length
              ? `هم‌پوشانی دوره‌های ثبت‌شدهٔ ${policyCoverageLabel(coverage)} به وقت تهران`
              : `در سوابق قابل مشاهدهٔ ${policyCoverageLabel(coverage)} برای این بازه هم‌پوشانی پیدا نشد.`}
          </p>
          {periods.overlaps.length > 0 && (
            <ol className="divide-y divide-border [overflow-wrap:anywhere]">
              {periods.overlaps.map(({ from, until, contributors }) => (
                <li key={from} className="py-2">
                  از {comparisonTime(new Date(from).toISOString())} تا پیش از{' '}
                  {comparisonTime(new Date(until).toISOString())}
                  {contributors.map(({ policy, index }) => (
                    <a
                      key={policy.id}
                      className="block py-2 underline underline-offset-4"
                      href={`#${policy.historyAnchor ?? `${resultPrefix}-${index}`}`}
                      onClick={(event) => {
                        if (!policy.historyAnchor) return;
                        event.preventDefault();
                        onReveal(policy.historyAnchor);
                      }}
                    >
                      سابقهٔ {fa(index + 1)} — <Identifier>{policy.number}</Identifier> —{' '}
                      <IsolatedText>{policy.insurer}</IsolatedText>
                    </a>
                  ))}
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
      {choices.length > 0 && (
        <p>برای مقایسه، دو بیمه‌نامه با پوشش یکسان را به ترتیب دلخواه انتخاب کنید.</p>
      )}
      {matches.length > 0 && (
        <ul className="divide-y divide-border [overflow-wrap:anywhere]">
          {matches.map(({ policy: p }, index) => (
            <li key={p.id} className="space-y-1 py-2">
              <div
                id={`${resultPrefix}-${index}`}
                tabIndex={-1}
                className="scroll-mt-24 space-y-1 target:ring-2 target:ring-accent"
              >
                <p className="font-medium">
                  <Identifier>{p.number}</Identifier> — <IsolatedText>{p.insurer}</IsolatedText> —{' '}
                  {policyCoverageLabel(p.coverage)}
                </p>
                <p>{p.period}</p>
                <p>وضعیت هنگام نمایش صفحه: {p.status}</p>
              </div>
              <p>نتیجهٔ ثبت‌شدهٔ مقایسهٔ شبیه‌سازی‌شده: {p.verification ?? UNKNOWN}</p>
              {pick(p, `${resultPrefix}-${index}`)}
              {p.historyAnchor && (
                <Button
                  type="button"
                  tone="secondary"
                  aria-label={`${REVEAL_POLICY} — ${withoutBidiControls(p.number)} — ${withoutBidiControls(p.insurer)}`}
                  onClick={() => onReveal(p.historyAnchor)}
                >
                  {REVEAL_POLICY}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {comparison && choices.length > 0 && (
        <Button
          type="button"
          disabled={!primary || !secondary}
          onClick={() => {
            if (!primary || !secondary) return;
            comparison.open(primary, secondary);
            setPicked({ scope, ids: [] });
          }}
        >
          مقایسهٔ بیمه‌نامه‌های انتخاب‌شده
        </Button>
      )}
    </fieldset>
  );
}

// Both lists stay mounted. Move the same receipt DOM between cards so a view
// switch cannot start a second lookup or lose an in-flight status reply.
const ReceiptHost = createContext<HTMLElement | undefined>(undefined);

export function PolicyReceiptSlot(): ReactNode {
  const host = useContext(ReceiptHost);
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!host || !slot.current) return;
    slot.current.append(host);
    return () => host.remove();
  }, [host]);
  return host ? <div ref={slot} className="contents" /> : null;
}

function policyItems(
  items: readonly PolicyCard[],
  hosts?: ReadonlyMap<string, HTMLElement>,
): ReactNode {
  return items.map(({ id, item }) => (
    <ReceiptHost.Provider key={id} value={hosts?.get(id)}>
      {item}
    </ReceiptHost.Provider>
  ));
}

type View = 'all' | 'ready' | 'upcoming' | 'mismatch' | 'unavailable';

function PolicyView({
  view,
  onSelect,
  value,
  label,
  count,
}: {
  view: View;
  onSelect: (view: View) => void;
  value: View;
  label: string;
  count: number;
}): ReactNode {
  const id = `policies-${value}`;
  return (
    <label htmlFor={id} className="flex min-h-11 cursor-pointer items-center gap-2">
      <input
        id={id}
        type="radio"
        name="policy-view"
        value={value}
        aria-labelledby={`${id}-label`}
        className={value}
        checked={view === value}
        onChange={() => onSelect(value)}
      />
      <span id={`${id}-label`}>
        {label} ({fa(count)})
      </span>
    </label>
  );
}

// The server supplies only authorized cards, with actions and renewal order already decided.
export function AssetRecordsPolicyLookup({
  context,
  history,
  renewals,
  hasVerification,
  hasAnchor,
  renderVerification,
}: {
  context: string | undefined;
  history: readonly PolicyItem[];
  renewals: {
    ready: readonly (PolicyCard & Pick<PolicyItem, 'validTo'>)[];
    upcoming: readonly PolicyCard[];
  } | null;
  hasVerification: boolean;
  hasAnchor: (anchor: string) => boolean;
  renderVerification: (visible: readonly PolicyCard[]) => ReactNode;
}): ReactNode {
  const [view, setView] = useState<View>('all');
  const viewProps = { view, onSelect: setView };
  const [query, setQuery] = useState('');
  const [expiryDay, setExpiryDay] = useState<string | null>('');
  const [expiryReset, setExpiryReset] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const historyList = useRef<HTMLUListElement>(null);
  const [pendingAnchor, setPendingAnchor] = useState<string>();
  const reveal = useCallback(
    (anchor: string | undefined): void => {
      if (!anchor || !hasAnchor(anchor)) return;
      setView('all');
      setQuery('');
      setPendingAnchor(anchor);
    },
    [hasAnchor],
  );

  // Same-page redirects can preserve both the typed number and the selected view.
  // Only reset them for a destination present in the new authorized history.
  useEffect(() => {
    const params = new URL(window.location.href).searchParams;
    const contexts = params.getAll(CONTEXT_PARAM);
    const destinations = params.getAll('policyFocus');
    if (!context || contexts.length !== 1 || contexts[0] !== context || destinations.length !== 1)
      return;
    reveal(destinations[0]);
  }, [reveal, context]);

  // Wait for filtered-out cards to mount. Subsequent searches remain local.
  useEffect(() => {
    if (!pendingAnchor) return;
    setPendingAnchor(undefined);
    const row = document.getElementById(pendingAnchor);
    if (query || !row || row.parentElement !== historyList.current) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView?.({ block: 'center' });
  }, [pendingAnchor, query]);

  const hydrated = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
  // A new portal target remounts the receipt and discards the buyer's manual limits.
  // History can still show a saved receipt after the renewal window closes.
  const [receiptHosts, setReceiptHosts] = useState(() => new Map<string, HTMLElement>());
  const receiptIds = new Set(
    hydrated ? history.filter((row) => row.receipt).map(({ id }) => id) : [],
  );
  if (
    receiptIds.size !== receiptHosts.size ||
    [...receiptIds].some((id) => !receiptHosts.has(id))
  ) {
    const hosts = new Map<string, HTMLElement>();
    for (const id of receiptIds) {
      let host = receiptHosts.get(id);
      if (!host) {
        host = document.createElement('div');
        host.className = 'contents';
      }
      hosts.set(id, host);
    }
    setReceiptHosts(hosts);
  }
  const { controls, comparison } = useHistoryComparison(history);
  const searching = query.trim() !== '';
  const number = canonicalNumber(query);
  const matches = (row: PolicyCard): boolean =>
    !searching || (number !== '' && canonicalNumber(row.number) === number);
  const rows = history.filter(matches);
  const matchingReady = renewals?.ready.filter(matches) ?? [];
  // Only a blank field removes the cutoff. Compare expiry instants, not coverage overlap.
  const until = expiryDay ? tehranMidnight(expiryDay, 1) : null;
  const ready =
    expiryDay === ''
      ? matchingReady
      : matchingReady.filter(({ validTo }) => until !== null && Date.parse(validTo) < until);
  const upcoming = renewals?.upcoming.filter(matches) ?? [];
  const mismatchCount = rows.filter(({ mismatch }) => mismatch).length;
  const unavailableCount = rows.filter(({ unavailable }) => unavailable).length;
  const lookup = (
    <div dir="rtl" hidden={!hydrated}>
      <div className="flex flex-wrap items-end gap-2">
        <Field label="جست‌وجوی شمارهٔ کامل بیمه‌نامه" className="min-w-0 flex-1">
          {(control) => (
            <input
              {...control}
              ref={input}
              type="search"
              dir="auto"
              className={controlClassName}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          )}
        </Field>
        {query && (
          <Button
            type="button"
            tone="secondary"
            onClick={() => {
              setQuery('');
              input.current?.focus();
            }}
          >
            پاک کردن جست‌وجو
          </Button>
        )}
      </div>
      <p role="status" className="mt-2 text-sm text-content-muted">
        {searching &&
          (rows.length
            ? `در سوابق این دارایی، ${fa(rows.length)} بیمه‌نامه با این شماره پیدا شد.`
            : 'در سوابق این دارایی بیمه‌نامه‌ای با این شماره پیدا نشد.')}
      </p>
    </div>
  );
  const list = (
    <ul
      ref={historyList}
      className={`flex flex-col gap-4 peer-has-[.ready:checked]:hidden peer-has-[.upcoming:checked]:hidden ${
        mismatchCount === 0
          ? 'peer-has-[.mismatch:checked]:hidden'
          : 'peer-has-[.mismatch:checked]:[&>li[data-mismatch=false]]:hidden'
      } ${
        unavailableCount === 0
          ? 'peer-has-[.unavailable:checked]:hidden'
          : 'peer-has-[.unavailable:checked]:[&>li[data-unavailable=false]]:hidden'
      }`}
      data-testid="policy-list"
    >
      {policyItems(rows, view === 'ready' ? undefined : receiptHosts)}
    </ul>
  );
  const filters =
    renewals || hasVerification ? (
      <fieldset dir="rtl" className="peer flex flex-wrap gap-x-5 gap-y-2 text-sm text-content">
        <legend className="sr-only">نمایش بیمه‌نامه‌ها</legend>
        <PolicyView {...viewProps} value="all" label="همهٔ بیمه‌نامه‌ها" count={rows.length} />
        {renewals ? (
          <>
            <PolicyView
              {...viewProps}
              value="ready"
              label="آمادهٔ بررسی تمدید آزمایشی"
              count={ready.length}
            />
            <PolicyView
              {...viewProps}
              value="upcoming"
              label="تمدیدهای پیش رو"
              count={upcoming.length}
            />
          </>
        ) : null}
        {hasVerification ? (
          <>
            <PolicyView
              {...viewProps}
              value="mismatch"
              label="مغایرت با نمونه"
              count={mismatchCount}
            />
            <PolicyView
              {...viewProps}
              value="unavailable"
              label="اطلاعات نمونه در دسترس نیست"
              count={unavailableCount}
            />
          </>
        ) : null}
      </fieldset>
    ) : null;
  const resetHint = 'برای بررسی وضعیت هر بیمه‌نامه، «همهٔ بیمه‌نامه‌ها» را انتخاب کنید.';
  return (
    <>
      {rows.map(({ id, receipt }) => {
        const host = receiptHosts.get(id);
        return host && receipt ? createPortal(receipt, host, id) : null;
      })}
      {hydrated && controls}
      {hydrated && <HistoryByDate history={history} comparison={comparison} onReveal={reveal} />}
      {lookup}
      {filters}
      {hydrated &&
        hasVerification &&
        renderVerification(
          view === 'ready' ? ready : view === 'all' || view === 'unavailable' ? rows : [],
        )}
      {hydrated && renewals && (renewals.ready.length > 0 || expiryDay !== '') && (
        <div dir="rtl" className="hidden peer-has-[.ready:checked]:block">
          <div className="flex flex-wrap items-end gap-2">
            <HistoryDateField
              label="انقضا تا پایان روز (تاریخ شمسی به وقت تهران)"
              day={expiryDay}
              error={expiryDay === null ? 'تاریخ شمسی معتبر وارد کنید.' : undefined}
              reset={expiryReset}
              focusOnReset
              onDay={setExpiryDay}
            />
            {expiryDay !== '' && (
              <Button
                type="button"
                tone="secondary"
                onClick={() => {
                  setExpiryDay('');
                  setExpiryReset((value) => value + 1);
                }}
              >
                پاک کردن تاریخ انقضا
              </Button>
            )}
          </div>
          <p aria-live="polite" className="mt-2 text-sm text-content-muted">
            {expiryDay &&
              matchingReady.length > 0 &&
              (ready.length > 0
                ? `${fa(ready.length)} بیمه‌نامه تا پایان روز انتخابی منقضی می‌شود.`
                : 'هیچ‌یک از بیمه‌نامه‌های آمادهٔ بررسی تا پایان این روز منقضی نمی‌شود.')}
          </p>
        </div>
      )}
      {rows.length > 0 && (
        <>
          {ready.length > 0 ? (
            <div dir="rtl" className="hidden peer-has-[.ready:checked]:block">
              <h3 className="mb-3 font-medium text-content" id="renewal-order">
                تمدیدهای آزمایشی به ترتیب نزدیک‌ترین انقضا
              </h3>
              <ol aria-labelledby="renewal-order" className="flex flex-col gap-4">
                {policyItems(ready, view === 'ready' ? receiptHosts : undefined)}
              </ol>
            </div>
          ) : renewals && matchingReady.length === 0 ? (
            <div className="hidden peer-has-[.ready:checked]:block">
              <EmptyState
                title="بیمه‌نامه‌ای آمادهٔ بررسی تمدید آزمایشی نیست"
                description={resetHint}
              />
            </div>
          ) : null}
          {renewals && (
            <div dir="rtl" className="hidden peer-has-[.upcoming:checked]:block">
              {upcoming.length > 0 ? (
                <>
                  <h3 className="mb-3 font-medium text-content" id="upcoming-order">
                    تمدیدهای پیش رو به ترتیب آغاز بازهٔ بررسی
                  </h3>
                  <p className="mb-3 text-sm text-content-muted">
                    پس از آغاز بازه، صفحه را تازه کنید تا امکان بررسی تمدید آزمایشی مشخص شود.
                  </p>
                  <ol aria-labelledby="upcoming-order" className="flex flex-col gap-4">
                    {policyItems(upcoming)}
                  </ol>
                </>
              ) : (
                <EmptyState title="تمدیدی در پیش نیست" description={resetHint} />
              )}
            </div>
          )}
          {hasVerification && mismatchCount === 0 ? (
            <div className="hidden peer-has-[.mismatch:checked]:block">
              <EmptyState title="مغایرتی با نمونه گزارش نشده است" description={resetHint} />
            </div>
          ) : null}
          {hasVerification && unavailableCount === 0 ? (
            <div className="hidden peer-has-[.unavailable:checked]:block">
              <EmptyState
                title="موردی از نبود اطلاعات نمونه گزارش نشده است"
                description={resetHint}
              />
            </div>
          ) : null}
          <BlockerContext.Provider value={hydrated ? comparison : null}>
            {list}
          </BlockerContext.Provider>
        </>
      )}
    </>
  );
}
