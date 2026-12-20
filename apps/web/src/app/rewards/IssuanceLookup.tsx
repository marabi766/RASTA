'use client';

import { Label } from '@radix-ui/react-label';
import { unstable_rethrow } from 'next/navigation';
import { useState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button } from '@/ui/action/Button';
import { controlClassName } from '@/ui/form/Field';
import { submitIssuanceLookup } from './actions';
import { IssuancePoints } from './IssuancePoints';

const messages = {
  invalid: 'شناسهٔ صدور را کامل و بدون فاصله وارد کنید.',
  missing: 'این شناسه در سابقهٔ صدور شما پیدا نشد.',
  forbidden: 'دسترسی به سابقهٔ صدور تأیید نشد. صفحه را دوباره باز کنید.',
  unavailable: 'دریافت امتیاز صدور ممکن نشد. کمی بعد دوباره تلاش کنید.',
};

type Result = Awaited<ReturnType<typeof submitIssuanceLookup>>;

function canRetry(result: Result | null): boolean {
  return (
    result?.kind === 'unavailable' ||
    (result?.kind === 'REFUSED' && result.reason === 'SESSION_UNAVAILABLE')
  );
}

export function IssuanceLookup({
  csrf,
  submission,
  row,
}: {
  csrf: string;
  submission: string;
  row?: { number: string; recheckRef: string };
}): React.JSX.Element {
  const [result, setResult] = useState<Result | null>(null);
  const [pending, setPending] = useState(false);
  const [recheckRef, setRecheckRef] = useState<string | null>(row?.recheckRef ?? null);

  async function lookup(form?: HTMLFormElement): Promise<void> {
    if (pending) return;
    const data = new FormData(form);
    if (form) setRecheckRef(null);
    else if (recheckRef) data.set('recheckRef', recheckRef);
    else return;
    data.set(CSRF_FIELD, csrf);
    data.set(SUBMISSION_FIELD, submission);
    setResult(null);
    setPending(true);
    try {
      const response = await submitIssuanceLookup(data);
      if (response.kind === 'found') setRecheckRef(response.recheckRef);
      else if (!canRetry(response)) setRecheckRef(null);
      if (!canRetry(response) && response.kind !== 'invalid' && response.kind !== 'missing') {
        form?.reset();
      }
      setResult(response);
    } catch (error) {
      unstable_rethrow(error);
      setResult({ kind: 'unavailable' });
    } finally {
      setPending(false);
    }
  }

  const feedback =
    result?.kind === 'found' ? (
      <div role="status" className="space-y-2 rounded-lg bg-surface-sunken p-3">
        <p>{row ? `نتیجهٔ بررسی دوبارهٔ صدور ${row.number}` : 'امتیاز آزمایشی این صدور'}</p>
        <IssuancePoints values={result.points} />
        {row && (
          <p className="text-sm text-content-muted">
            این بررسی فقط برای همین صدور است. برای دیدن تغییرات در فهرست و جمع امتیازها،
            «به‌روزرسانی سابقهٔ صدور» را بزنید.
          </p>
        )}
      </div>
    ) : result ? (
      <p role="alert">
        {result.kind === 'REFUSED'
          ? SESSION_REFUSAL_MESSAGES[result.reason]
          : messages[result.kind]}
      </p>
    ) : null;
  const recheck = recheckRef && (
    <Button type="button" tone="secondary" disabled={pending} onClick={() => void lookup()}>
      {pending
        ? 'در حال بررسی…'
        : row
          ? `بررسی دوبارهٔ امتیاز صدور ${row.number}`
          : 'بررسی دوبارهٔ امتیاز همین صدور'}
    </Button>
  );
  if (row) {
    return (
      <div dir="rtl" className="space-y-2">
        {recheck}
        {feedback}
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
        برای دیدن امتیاز همین صدور و اصلاح بابت ابطال، شناسهٔ کامل را با رعایت بزرگی و کوچکی حروف
        وارد کنید.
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
          readOnly={pending}
          onChange={() => {
            setResult(null);
            setRecheckRef(null);
          }}
          className={controlClassName}
        />
        <Button type="submit" disabled={pending}>
          {pending && !recheckRef
            ? 'در حال جست‌وجو…'
            : canRetry(result) && !recheckRef
              ? 'تلاش دوباره'
              : 'جست‌وجوی امتیاز صدور'}
        </Button>
      </div>
      {feedback}
      {recheck}
    </form>
  );
}
