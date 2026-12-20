'use client';

import { useRef, useState, type ReactNode } from 'react';
import { toLatinDigits } from '@/lib/format';
import { Button, Field, Section, controlClassName } from '@/ui';
import { formatCount } from '../../ProcurementFacts';

type PendingStep = {
  buyerId: string;
  rfqId: string;
  card: ReactNode;
};

function searchText(value: string): string {
  return toLatinDigits(value.trim()).toUpperCase();
}

export function ApprovalFinder({ steps }: { steps: readonly PendingStep[] }): React.JSX.Element {
  const [buyer, setBuyer] = useState('');
  const [rfq, setRfq] = useState('');
  const buyerInput = useRef<HTMLInputElement>(null);
  const buyerQuery = searchText(buyer);
  const rfqQuery = searchText(rfq);
  const matches = steps.filter(
    ({ buyerId, rfqId }) => buyerId.includes(buyerQuery) && rfqId.includes(rfqQuery),
  );

  function clearFilters(): void {
    setBuyer('');
    setRfq('');
    buyerInput.current?.focus();
  }

  return (
    <>
      <Section title="جست‌وجو در گام‌های همین صفحه" headingId="approval-search">
        <div role="search" aria-labelledby="approval-search" className="flex flex-col gap-3">
          <p className="text-sm text-content-muted">
            تمام یا بخشی از یک یا هر دو شناسه را وارد کنید.
          </p>
          <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_auto]">
            <Field label="شناسهٔ سازمان خریدار">
              {(control) => (
                <input
                  {...control}
                  ref={buyerInput}
                  type="search"
                  dir="ltr"
                  autoComplete="off"
                  spellCheck={false}
                  className={controlClassName}
                  value={buyer}
                  onChange={(event) => setBuyer(event.target.value)}
                />
              )}
            </Field>
            <Field label="شناسهٔ استعلام">
              {(control) => (
                <input
                  {...control}
                  type="search"
                  dir="ltr"
                  autoComplete="off"
                  spellCheck={false}
                  className={controlClassName}
                  value={rfq}
                  onChange={(event) => setRfq(event.target.value)}
                />
              )}
            </Field>
            <Button type="button" tone="secondary" onClick={clearFilters}>
              پاک کردن فیلترها
            </Button>
          </div>
          <p role="status" aria-atomic="true">
            {matches.length === 0
              ? 'در این صفحه گامی با این مشخصات پیدا نشد.'
              : `نمایش ${formatCount(matches.length)} از ${formatCount(steps.length)} گام در انتظار تأیید در این صفحه`}
          </p>
        </div>
      </Section>
      {matches.map(({ card }) => card)}
    </>
  );
}
