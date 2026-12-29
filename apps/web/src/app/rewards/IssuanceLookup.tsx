'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { CONTEXT_PARAM, contextHref } from '@/lib/page-context';
import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import type { IssuanceNavigation, ListedIssuanceOutcome } from '@/server/rewards';
import { Button, ButtonLink } from '@/ui/action/Button';
import { controlClassName } from '@/ui/form/Field';
import { ReceiptIdentifier } from '@/ui/text/Identifier';
import {
  type IssuanceLookupActionResult,
  type IssuanceReceiptActionResult,
  submitIssuanceLookup,
  submitIssuanceReceipt,
} from './actions';
import { IssuancePoints } from './IssuancePoints';
import { IssuanceRefreshButton, useIssuanceRefreshPending } from './IssuanceRefresh';

const messages = {
  invalid: 'شناسهٔ صدور را کامل و بدون فاصله وارد کنید.',
  missing: 'این شناسه در سابقهٔ صدور شما پیدا نشد.',
  forbidden: 'دسترسی به سابقهٔ صدور تأیید نشد. صفحه را دوباره باز کنید.',
  unavailable: 'دریافت امتیاز صدور ممکن نشد. کمی بعد دوباره تلاش کنید.',
  receiptMissing: 'برای این صدور در سابقهٔ شما رسید کسر امتیاز پیدا نشد.',
  receiptUnavailable: 'رسید کسر امتیاز تأیید نشد. کمی بعد دوباره تلاش کنید.',
};

type Result =
  | IssuanceLookupActionResult
  | IssuanceReceiptActionResult
  | { kind: 'unavailable'; retryHref?: never };
export type IssuanceReview = Result & { offsetChanged?: boolean };
type RecheckTarget = { recheckRef: string; compensationPoints?: string };

function recheckTarget(result: Result | undefined): RecheckTarget | null {
  if (result?.kind === 'found' || result?.kind === 'receiptConfirmed') {
    return { recheckRef: result.recheckRef, compensationPoints: result.points.compensationPoints };
  }
  // A pre-award revocation has no posted points to compare on the next read.
  return result?.kind === 'revokedBeforeAward' ? { recheckRef: result.recheckRef } : null;
}

function recoveryLinks(
  result: Result | null,
  navigation: IssuanceNavigation | undefined,
  historyRetry: string | undefined,
): { detail: string | undefined; history: string | undefined } {
  const retryHref = result?.kind === 'unavailable' ? result.retryHref : undefined;
  if (!navigation) return { detail: retryHref, history: undefined };

  // Read only the freshly sealed reference from the action's same-context retry link.
  const retry = retryHref ? new URLSearchParams(retryHref.split(/[?#]/)[1]) : null;
  const detailRef =
    retry?.get(CONTEXT_PARAM) === navigation.context ? retry.get('issuanceRef') : null;
  const { context, issuance, issuancePage } = navigation;
  const issuanceRef = result && 'recheckRef' in result ? result.recheckRef : detailRef;
  const href = (issuanceRetry?: string): string =>
    contextHref(context, '/rewards#issuance', {
      issuance,
      issuancePage,
      issuanceRef,
      issuanceRetry,
    });
  return {
    detail: detailRef ? href() : undefined,
    // A changed query makes even a repeated history failure trigger a fresh read.
    history: historyRetry ? href(historyRetry) : undefined,
  };
}

function canRetry(result: Result | null): boolean {
  return (
    result?.kind === 'unavailable' ||
    result?.kind === 'receiptUnavailable' ||
    result?.kind === 'receiptMissing' ||
    (result?.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE')
  );
}

export function IssuanceLookup({
  csrf,
  submission,
  navigation,
  historyRetry,
  initialResult,
  row,
}: {
  csrf: string;
  submission: string;
  navigation?: IssuanceNavigation;
  historyRetry?: string | undefined;
  initialResult?: IssuanceReview | undefined;
  row?: RecheckTarget & {
    number: string;
    listing?: {
      allIssuances: boolean;
      outcome: ListedIssuanceOutcome | undefined;
      onReview?: (review: IssuanceReview | 'pending') => void;
      onFailure: (
        failure:
          { kind: 'forbidden' | 'unavailable' } | { kind: 'REFUSED'; reason: SessionRefusal },
      ) => void;
    };
  };
}): React.JSX.Element {
  const [lastResult, setResult] = useState<IssuanceReview | null>(initialResult ?? null);
  const [pending, setPending] = useState<'lookup' | 'receipt' | null>(null);
  const refreshing = useIssuanceRefreshPending();
  // The old tree stays mounted while a new session-scoped read is in flight.
  const result = refreshing ? null : lastResult;
  const busy = pending !== null || refreshing;
  // The protected reference rotates on success. Keep its baseline local across retries.
  const [target, setTarget] = useState<RecheckTarget | null>(() =>
    initialResult && !canRetry(initialResult) ? recheckTarget(initialResult) : (row ?? null),
  );

  async function lookup(request?: HTMLFormElement | 'receipt'): Promise<void> {
    if (busy) return;
    const form = request === 'receipt' ? undefined : request;
    const data = new FormData(form);
    const previous = form ? null : target;
    if (form) setTarget(null);
    else if (previous) data.set('recheckRef', previous.recheckRef);
    else return;
    data.set(CSRF_FIELD, csrf);
    data.set(SUBMISSION_FIELD, submission);
    setResult(null);
    setPending(request === 'receipt' ? 'receipt' : 'lookup');
    row?.listing?.onReview?.('pending');
    try {
      const response =
        request === 'receipt'
          ? await submitIssuanceReceipt(data)
          : await submitIssuanceLookup(data);
      if (row?.listing) {
        const { outcome, onFailure } = row.listing;
        if (response.kind === 'forbidden') return onFailure({ kind: 'forbidden' });
        if (response.kind === 'REFUSED' && (outcome || !canRetry(response)))
          return onFailure(response);
        // An unconfirmed POST may be a bodyless denial. Hide all amounts until a fresh list read.
        if (outcome && (response.kind === 'unavailable' || response.kind === 'receiptUnavailable'))
          return onFailure({ kind: 'unavailable' });
      }
      if (!canRetry(response)) setTarget(recheckTarget(response));
      let offsetChanged: boolean | undefined;
      if (response.kind === 'receiptConfirmed') offsetChanged = lastResult?.offsetChanged;
      else if (response.kind === 'found' && previous?.compensationPoints !== undefined)
        offsetChanged = previous.compensationPoints !== response.points.compensationPoints;
      const review = offsetChanged === undefined ? response : { ...response, offsetChanged };
      setResult(review);
      row?.listing?.onReview?.(review);
      if (!canRetry(response) && response.kind !== 'invalid' && response.kind !== 'missing') {
        form?.reset();
      }
    } catch (error) {
      unstable_rethrow(error);
      if (row?.listing?.outcome) return row.listing.onFailure({ kind: 'unavailable' });
      setResult(request === 'receipt' ? { kind: 'receiptUnavailable' } : { kind: 'unavailable' });
    } finally {
      setPending(null);
    }
  }

  const links = recoveryLinks(result, navigation, historyRetry);
  const feedback =
    result?.kind === 'found' || result?.kind === 'receiptConfirmed' ? (
      <div role="status" className="space-y-2 rounded-lg bg-surface-sunken p-3">
        <p>
          {row?.listing && !row.listing.allIssuances
            ? `در بررسی تازهٔ ردیف ${row.number}، سابقهٔ ثبت امتیاز برای این صدور پیدا شد.`
            : row
              ? `نتیجهٔ بررسی دوبارهٔ صدور ${row.number}`
              : 'امتیاز آزمایشی این صدور'}
        </p>
        <p>
          {result.points.status === 'COMPENSATED'
            ? 'در این شبیه‌سازی، امتیاز ثبت‌شده بابت ابطال بیمه‌نامه به‌طور کامل کسر شده است.'
            : 'در این شبیه‌سازی، امتیاز صدور ثبت شده است.'}
        </p>
        <IssuancePoints values={result.points} />
        {result.kind === 'receiptConfirmed' && (
          <div className="space-y-1">
            <p>رسید آزمایشی کسر امتیاز تأیید شد. این امتیازها اعتبار قابل خرج ایجاد نمی‌کنند.</p>
            <p>
              شناسهٔ رسید{' '}
              <span className="text-sm">
                <ReceiptIdentifier value={result.receiptRef} />
              </span>
            </p>
          </div>
        )}
        {result.offsetChanged !== undefined && (
          <p>
            {result.offsetChanged
              ? 'اصلاح بابت ابطال این صدور از آخرین بررسی موفق تغییر کرده است.'
              : 'اصلاح بابت ابطال این صدور از آخرین بررسی موفق تغییری نکرده است.'}
          </p>
        )}
        {(row || result.offsetChanged) && (
          <p className="text-sm text-content-muted">
            این بررسی فقط برای همین صدور است. برای دیدن تغییرات در فهرست و جمع امتیازها،
            «به‌روزرسانی سابقهٔ صدور» را بزنید.
          </p>
        )}
      </div>
    ) : result?.kind === 'revokedBeforeAward' ? (
      <p role="status" className="rounded-lg bg-surface-sunken p-3">
        در این شبیه‌سازی، ابطال بیمه‌نامه پیش از ثبت امتیاز صدور تأیید شده است. هیچ امتیازی اضافه
        نشده است.
      </p>
    ) : result ? (
      <>
        <p role="alert">
          {result.kind === 'REFUSED'
            ? SESSION_REFUSAL_MESSAGES[result.reason]
            : messages[result.kind]}
        </p>
        {links.detail && !row?.listing && (
          <ButtonLink href={links.detail} tone="quiet" referrerPolicy="no-referrer">
            دریافت دوبارهٔ جزئیات این صدور
          </ButtonLink>
        )}
      </>
    ) : null;
  const rowAction = row?.listing
    ? row.listing.allIssuances
      ? 'بررسی دوبارهٔ نتیجهٔ صدور'
      : 'بررسی دوبارهٔ ابطال'
    : navigation?.cappedOnly
      ? 'جزئیات سقف و اصلاح صدور'
      : 'بررسی دوبارهٔ امتیاز صدور';
  const recheck = target && (
    <Button type="button" tone="secondary" disabled={busy} onClick={() => void lookup()}>
      {pending === 'lookup'
        ? 'در حال بررسی…'
        : row
          ? `${rowAction} ${row.number}`
          : 'بررسی دوبارهٔ امتیاز همین صدور'}
    </Button>
  );
  const receipt = target?.compensationPoints?.startsWith('-') && (
    <Button type="button" tone="secondary" disabled={busy} onClick={() => void lookup('receipt')}>
      {pending === 'receipt'
        ? 'در حال دریافت رسید…'
        : result?.kind === 'receiptUnavailable' || result?.kind === 'receiptMissing'
          ? 'تلاش دوباره برای دریافت رسید کسر امتیاز'
          : 'مشاهدهٔ رسید کسر امتیاز'}
      {row && ` ${row.number}`}
    </Button>
  );
  const refreshHistory = result?.offsetChanged && <IssuanceRefreshButton />;
  if (row) {
    const outcome = row.listing?.outcome;
    const label = row.listing?.allIssuances ? 'صدور' : 'ابطال';
    return (
      <div dir="rtl" className="space-y-2">
        {row.listing && !outcome && !result && !busy && (
          <p>ابطال {row.number} · امتیاز افزوده‌شده ۰</p>
        )}
        {outcome &&
          !result &&
          !busy &&
          (outcome.status === 'REVOKED_BEFORE_AWARD' ? (
            <p>
              {label} {row.number} · {row.listing?.allIssuances && 'ابطال '}پیش از ثبت امتیاز
              آزمایشی · امتیاز افزوده‌شده ۰
            </p>
          ) : (
            <>
              <p className="font-semibold">
                {label} {row.number} ·{' '}
                {outcome.status === 'POSTED'
                  ? 'امتیاز آزمایشی ثبت شده و باقی مانده است'
                  : 'امتیاز آزمایشی پس از ثبت به‌طور کامل کسر شد'}
              </p>
              <IssuancePoints values={outcome} />
            </>
          ))}
        {recheck}
        {receipt}
        {feedback}
        {refreshHistory}
      </div>
    );
  }

  return (
    <form
      method="post"
      onSubmit={(event) => {
        event.preventDefault();
        void lookup(event.currentTarget);
      }}
      className="my-4 space-y-2"
      dir="rtl"
    >
      <Label id="issuance-label" htmlFor="issuanceReference">
        شناسهٔ صدور بیمه‌نامه
      </Label>
      <p className="text-sm text-content-muted" id="issuance-hint">
        {historyRetry && 'تا زمان دریافت سابقه، می‌توانید امتیاز هر صدور را جداگانه بررسی کنید. '}
        برای دیدن امتیاز پیش از اعمال سقف، میزان کاهش و اصلاح بابت ابطال، شناسهٔ کامل را با رعایت
        بزرگی و کوچکی حروف وارد کنید.
      </p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <input
          id="issuanceReference"
          name="issuanceReference"
          aria-labelledby="issuance-label"
          aria-describedby="issuance-hint"
          dir="ltr"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          required
          readOnly={busy}
          onChange={() => {
            setResult(null);
            setTarget(null);
          }}
          className={controlClassName}
        />
        <Button type="submit" disabled={busy}>
          {pending && !target
            ? 'در حال جست‌وجو…'
            : canRetry(result) && result !== initialResult && !target
              ? 'تلاش دوباره'
              : 'جست‌وجوی امتیاز صدور'}
        </Button>
      </div>
      {feedback}
      <div className="flex flex-wrap gap-2 empty:hidden">
        {recheck}
        {receipt}
        {refreshHistory}
        {!busy && links.history && (
          <ButtonLink href={links.history} referrerPolicy="no-referrer">
            تلاش دوباره برای همین صفحه
          </ButtonLink>
        )}
      </div>
    </form>
  );
}
