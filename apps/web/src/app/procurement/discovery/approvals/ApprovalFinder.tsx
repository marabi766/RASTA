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

// History holds only the opaque starts of successful searches. Replaying a start
// checks authority and reads the current matches, which may have changed.
type MatchPosition = { readonly href: string; readonly previous: MatchPosition | null };
type MatchPage = {
  result?: MatchResult | { kind: 'PENDING' };
  previous: MatchPosition | null;
  next: MatchPosition | null;
};

function matchPage(position: MatchPosition, result: MatchResult): MatchPage {
  const { previous } = position;
  if (result.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE') {
    return { result: { kind: 'UNAVAILABLE', nextHref: position.href }, previous, next: position };
  }
  if (result.kind === 'END') return { result, previous, next: null };
  if (!('nextHref' in result)) return { result, previous: null, next: null };

  // Empty windows and retries must not add steps to the way back.
  const lastMatch = result.kind === 'FOUND' ? position : previous;
  const next = result.nextHref ? { href: result.nextHref, previous: lastMatch } : null;
  return { result, previous, next };
}

function NextMatch({ csrf, nextHref, buyer, rfq }: SearchProps): React.JSX.Element {
  const [{ result, previous, next }, setPage] = useState<MatchPage>({
    previous: null,
    next: { href: nextHref, previous: null },
  });
  const pending = result?.kind === 'PENDING';

  async function find(position: MatchPosition): Promise<void> {
    if (pending) return;
    const { href } = position;
    const form = new FormData();
    form.set(CSRF_FIELD, csrf);
    form.set('href', href);
    form.set('buyer', buyer);
    form.set('rfq', rfq);
    setPage({ result: { kind: 'PENDING' }, previous, next });
    let response: MatchResult;
    try {
      response = await submitNextMatch(form);
    } catch {
      response = { kind: 'UNAVAILABLE', nextHref: href };
    }
    setPage(matchPage(position, response));
  }

  return (
    <div className="flex flex-col items-start gap-3">
      {(previous || next) && (
        <div className="flex flex-wrap gap-3">
          {previous && (
            <Button
              type="button"
              tone="secondary"
              disabled={pending}
              onClick={() => void find(previous)}
            >
              صفحهٔ قبلی نتایج
            </Button>
          )}
          {next && (
            <Button type="button" disabled={pending} onClick={() => void find(next)}>
              {result?.kind === 'UNAVAILABLE' ? 'تلاش دوباره' : 'یافتن مورد بعدی'}
            </Button>
          )}
        </div>
      )}
      <p aria-live="polite" aria-atomic="true">
        {pending ? (
          'در حال جست‌وجو در کارتابل…'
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
              `${formatCount(result.matches.length)} مورد در این صفحه پیدا شد.${next ? '' : ' به پایان کارتابل رسیدید.'}`}
          </>
        )}
      </p>
      {result?.kind === 'FOUND' && (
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
