'use client';

import { useRef, useState, type ReactNode } from 'react';
import { CSRF_FIELD } from '@/lib/form-fields';
import { toLatinDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button, ButtonLink, Field, Identifier, Section, controlClassName } from '@/ui';
import { formatCount } from '../../ProcurementFacts';
import { submitNextMatch, type MatchResult } from './actions';

type PendingStep = {
  buyerId: string;
  rfqId: string;
  card: ReactNode;
};

function searchText(value: string): string {
  return toLatinDigits(value.trim()).toUpperCase();
}

type SearchProps = { csrf: string; nextHref: string; buyer: string; rfq: string };

function NextMatch({ csrf, nextHref, buyer, rfq }: SearchProps): React.JSX.Element {
  const [result, setResult] = useState<MatchResult>();
  const [pending, setPending] = useState(false);
  const href = result ? ('nextHref' in result ? result.nextHref : null) : nextHref;

  async function find(): Promise<void> {
    if (pending || !href) return;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set('href', href);
    form.set('buyer', buyer);
    form.set('rfq', rfq);
    setPending(true);
    try {
      const response = await submitNextMatch(form);
      setResult(
        response.kind === 'REFUSED' && response.reason === 'SESSION_UNAVAILABLE'
          ? { kind: 'UNAVAILABLE', nextHref: href }
          : response,
      );
    } catch {
      setResult({ kind: 'UNAVAILABLE', nextHref: href });
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="flex flex-col items-start gap-3">
      {href && (
        <Button type="button" disabled={pending} onClick={() => void find()}>
          {result?.kind === 'UNAVAILABLE' ? 'تلاش دوباره' : 'یافتن مورد بعدی'}
        </Button>
      )}
      <p aria-live="polite" aria-atomic="true">
        {pending ? (
          'در حال جست‌وجو در صفحه‌های بعد…'
        ) : (
          <>
            {!result && 'هر بار تا سه صفحهٔ بعدی کارتابل جست‌وجو می‌شود.'}
            {result?.kind === 'MORE' &&
              'در این سه صفحه موردی پیدا نشد. می‌توانید جست‌وجو را ادامه دهید.'}
            {result?.kind === 'END' && 'تا پایان کارتابل مورد دیگری پیدا نشد.'}
            {result?.kind === 'INVALID' && 'شناسه‌های واردشده را بررسی و اصلاح کنید.'}
            {result?.kind === 'UNAVAILABLE' && 'جست‌وجو کامل نشد. از همان صفحه دوباره تلاش کنید.'}
            {result?.kind === 'REFUSED' && SESSION_REFUSAL_MESSAGES[result.reason]}
            {result?.kind === 'EXPIRED' &&
              'دسترسی به این صفحه معتبر نیست. کارتابل را دوباره باز کنید.'}
            {result?.kind === 'FOUND' &&
              `${formatCount(result.matches.length)} مورد در صفحهٔ بعدیِ دارای نتیجه پیدا شد.${href ? '' : ' به پایان کارتابل رسیدید.'}`}
          </>
        )}
      </p>
      {!pending && result?.kind === 'FOUND' && (
        <ul className="flex w-full flex-col gap-3">
          {result.matches.map(({ buyerId, rfqId, approvalId, refreshHref }, index) => (
            <li key={buyerId + ':' + approvalId} className="flex flex-wrap items-center gap-2">
              <span id={'match-' + index}>
                خریدار <Identifier>{buyerId}</Identifier> استعلام <Identifier>{rfqId}</Identifier>
              </span>
              <ButtonLink
                href={refreshHref}
                tone="secondary"
                referrerPolicy="no-referrer"
                aria-describedby={'match-' + index}
              >
                مشاهدهٔ درخواست <Identifier>{approvalId}</Identifier>
              </ButtonLink>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ApprovalFinder({
  steps,
  csrf,
  nextHref,
  initialFilters,
}: {
  steps: readonly PendingStep[];
  csrf: string;
  nextHref: string | null;
  initialFilters?: { buyer: string; rfq: string; clearHref: string };
}): React.JSX.Element {
  const [buyer, setBuyer] = useState(initialFilters?.buyer ?? '');
  const [rfq, setRfq] = useState(initialFilters?.rfq ?? '');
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
      <Section title="جست‌وجو در گام‌های کارتابل" headingId="approval-search">
        <div role="search" aria-labelledby="approval-search" className="flex flex-col gap-3">
          <p className="text-sm text-content-muted">
            تمام یا بخشی از یک یا هر دو شناسه را وارد کنید.
          </p>
          <div className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-pair-action">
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
            {initialFilters ? (
              <ButtonLink
                href={initialFilters.clearHref}
                tone="secondary"
                referrerPolicy="no-referrer"
              >
                پاک کردن فیلترها
              </ButtonLink>
            ) : (
              <Button type="button" tone="secondary" onClick={clearFilters}>
                پاک کردن فیلترها
              </Button>
            )}
          </div>
          <p role="status" aria-atomic="true">
            {matches.length === 0
              ? 'در این صفحه گامی با این مشخصات پیدا نشد.'
              : `نمایش ${formatCount(matches.length)} از ${formatCount(steps.length)} گام در انتظار تأیید در این صفحه`}
          </p>
          {nextHref && (buyerQuery || rfqQuery) && (
            <NextMatch
              key={JSON.stringify([nextHref, buyerQuery, rfqQuery])}
              csrf={csrf}
              nextHref={nextHref}
              buyer={buyerQuery}
              rfq={rfqQuery}
            />
          )}
        </div>
      </Section>
      {matches.map(({ card }) => card)}
    </>
  );
}
