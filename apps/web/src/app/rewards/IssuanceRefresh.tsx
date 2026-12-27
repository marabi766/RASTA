'use client';

import { useRouter } from 'next/navigation';
import { createContext, useContext, useState, useTransition } from 'react';
import { groupDigits, toPersianDigits } from '@/lib/format';
import type { IssuanceHistory } from '@/server/rewards';
import { Button } from '@/ui';

type Summary = IssuanceHistory['summary'];
const RefreshAction = createContext<{ pending: boolean; refresh: () => void } | null>(null);
const fields = [
  ['originalPoints', 'امتیاز اولیه'],
  ['compensationPoints', 'اصلاح بابت ابطال'],
  ['remainingPoints', 'امتیاز باقی‌مانده'],
] as const;

function signedPoints(change: bigint): string {
  if (change === 0n) return '۰';
  const magnitude = change < 0n ? -change : change;
  return (change < 0n ? '−' : '+') + toPersianDigits(groupDigits(String(magnitude)));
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
  refreshHref,
  children,
}: {
  readId: string;
  summary: Summary | null;
  refreshHref?: string | undefined;
  children?: React.ReactNode;
}): React.JSX.Element | null {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [read, setRead] = useState<{
    id: string;
    last: Summary | null;
    previous: Summary | null;
    requested: boolean;
  }>({ id: readId, last: summary, previous: null, requested: false });

  // Every successful read advances the baseline, including filter navigation.
  // Only an explicit refresh presents a comparison. Never treat errors as zero.
  if (read.id !== readId) {
    setRead({
      id: readId,
      last: summary ?? read.last,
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
      change: BigInt(summary[field]) - BigInt(previous[field]),
    }));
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
              </div>
            )}
      </div>
    </div>
  );
  return (
    <RefreshAction.Provider value={{ pending, refresh }}>
      {controls}
      {children}
    </RefreshAction.Provider>
  );
}
