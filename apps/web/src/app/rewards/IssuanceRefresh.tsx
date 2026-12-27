'use client';

import { useRouter } from 'next/navigation';
import { createContext, useContext, useState, useTransition } from 'react';
import { groupDigits, toPersianDigits } from '@/lib/format';
import type { IssuanceHistory } from '@/server/rewards';
import { Button } from '@/ui';

type Summary = IssuanceHistory['summary'];
type Award = { number: string; compensationPoints: number };
type RefreshRow = Award & { matchKey: string; visible: boolean; action: React.JSX.Element };
type Snapshot = { summary: Summary; visible: ReadonlyMap<string, Award> };
const RefreshAction = createContext<{
  pending: boolean;
  refresh: () => void;
  inline: ReadonlyMap<string, React.JSX.Element>;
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
  rows,
  refreshHref,
  children,
}: {
  readId: string;
  summary: Summary | null;
  cappedOnly?: boolean;
  rows: readonly RefreshRow[];
  refreshHref?: string | undefined;
  children?: React.ReactNode;
}): React.JSX.Element | null {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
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
    setRead({
      id: readId,
      last: summary ? snapshot(summary, rows) : read.last,
      previous: summary && read.requested ? read.last : null,
      requested: false,
    });
    return null;
  }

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
    if (before && before.compensationPoints !== row.compensationPoints) {
      changed.push({ row, before });
    } else if (row.visible) {
      inline.set(row.matchKey, row.action);
    }
  }

  function refresh(): void {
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
    <RefreshAction.Provider value={{ pending, refresh, inline }}>
      {controls}
      {children}
    </RefreshAction.Provider>
  );
}
