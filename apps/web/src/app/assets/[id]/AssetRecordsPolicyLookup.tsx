'use client';

import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { normalizePersianLetters, toLatinDigits, toPersianDigits } from '@/lib/format';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { Button, EmptyState, Field, controlClassName } from '@/ui';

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
  readonly historyAnchor: string | undefined;
  readonly mismatch: boolean;
  readonly unavailable: boolean;
}

function policyItems(items: readonly PolicyCard[]): ReactNode {
  return items.map(({ id, item }) => <Fragment key={id}>{item}</Fragment>);
}

function PolicyView({
  value,
  label,
  count,
}: {
  value: 'all' | 'ready' | 'upcoming' | 'mismatch' | 'unavailable';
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
        defaultChecked={value === 'all'}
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
}: {
  context: string | undefined;
  history: readonly PolicyItem[];
  renewals: { ready: readonly PolicyCard[]; upcoming: readonly PolicyCard[] } | null;
  hasVerification: boolean;
}): ReactNode {
  const [query, setQuery] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const pendingAnchor = useRef<string | undefined>(undefined);
  // Same-page redirects can preserve both the typed number and the selected view.
  // Only reset them for a destination present in the new authorized history.
  useEffect(() => {
    pendingAnchor.current = undefined;
    const params = new URLSearchParams(window.location.search);
    const contexts = params.getAll(CONTEXT_PARAM);
    const destinations = params.getAll('policyFocus');
    if (!context || contexts.length !== 1 || contexts[0] !== context || destinations.length !== 1)
      return;
    const anchor = destinations[0];
    if (!anchor || !history.some((row) => row.historyAnchor === anchor)) return;
    pendingAnchor.current = anchor;
    const all = document.getElementById('policies-all');
    if (all instanceof HTMLInputElement) all.checked = true;
    setQuery('');
  }, [history, context]);

  // Wait for filtered-out cards to mount. Subsequent searches remain local.
  useEffect(() => {
    if (query || !pendingAnchor.current) return;
    const row = document.getElementById(pendingAnchor.current);
    pendingAnchor.current = undefined;
    row?.focus({ preventScroll: true });
    row?.scrollIntoView?.({ block: 'center' });
  }, [history, context, query]);

  const hydrated = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
  const searching = query.trim() !== '';
  const number = canonicalNumber(query);
  const matches = (row: PolicyCard): boolean =>
    !searching || (number !== '' && canonicalNumber(row.number) === number);
  const rows = history.filter(matches);
  const ready = renewals?.ready.filter(matches) ?? [];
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
      {policyItems(rows)}
    </ul>
  );
  const filters =
    renewals || hasVerification ? (
      <fieldset dir="rtl" className="peer flex flex-wrap gap-x-5 gap-y-2 text-sm text-content">
        <legend className="sr-only">نمایش بیمه‌نامه‌ها</legend>
        <PolicyView value="all" label="همهٔ بیمه‌نامه‌ها" count={rows.length} />
        {renewals ? (
          <>
            <PolicyView value="ready" label="آمادهٔ بررسی تمدید آزمایشی" count={ready.length} />
            <PolicyView value="upcoming" label="تمدیدهای پیش رو" count={upcoming.length} />
          </>
        ) : null}
        {hasVerification ? (
          <>
            <PolicyView value="mismatch" label="مغایرت با نمونه" count={mismatchCount} />
            <PolicyView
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
      {lookup}
      {filters}
      {rows.length > 0 && (
        <>
          {ready.length > 0 ? (
            <div dir="rtl" className="hidden peer-has-[.ready:checked]:block">
              <h3 className="mb-3 font-medium text-content" id="renewal-order">
                تمدیدهای آزمایشی به ترتیب نزدیک‌ترین انقضا
              </h3>
              <ol aria-labelledby="renewal-order" className="flex flex-col gap-4">
                {policyItems(ready)}
              </ol>
            </div>
          ) : renewals ? (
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
          {list}
        </>
      )}
    </>
  );
}
