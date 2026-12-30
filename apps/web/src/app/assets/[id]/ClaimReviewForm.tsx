'use client';

import { useActionState, useState, type ReactNode } from 'react';
import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { ClaimReviewFormData } from '@/server/asset-records';
import { Alert, Button, Field, IsolatedText, controlClassName } from '@/ui';
import { submitClaimReview } from './claim-review-actions';

const NOTE_LIMIT = 1000;

export function ClaimReviewForm({ form }: { form: ClaimReviewFormData }): ReactNode {
  const [state, action, pending] = useActionState(submitClaimReview, null);
  const [decision, setDecision] = useState('');
  const [amount, setAmount] = useState('');
  const [notes, setNotes] = useState('');
  const deciding = form.status === 'UNDER_REVIEW';
  const title = deciding ? 'ثبت تصمیم دربارهٔ خسارت' : 'آغاز بررسی خسارت';

  if (state && state.kind !== 'INVALID') {
    return (
      <div className="flex flex-col gap-2">
        {state.kind === 'UNCONFIRMED' ? (
          <UnconfirmedWriteAlert correlationId={state.correlationId} />
        ) : (
          <Alert tone="warning">{state.message}</Alert>
        )}
        <a className="self-start font-medium underline underline-offset-4" href={form.refreshHref}>
          بازخوانی وضعیت پرونده و مدارک
        </a>
      </div>
    );
  }
  return (
    <form
      action={action}
      aria-label={title}
      aria-busy={pending}
      dir="rtl"
      className="flex flex-col gap-3"
    >
      <input type="hidden" name={CSRF_FIELD} value={form.csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={form.submissionId} />
      <input type="hidden" name={BASELINE_FIELD} value={form.baseline} />
      {state && <Alert tone="warning">{state.message}</Alert>}
      {deciding && (
        <>
          {form.description !== null && (
            <dl className="min-w-0">
              <dt className="font-medium">شرح حادثه</dt>
              <dd className="whitespace-pre-wrap break-words">
                <IsolatedText>{form.description}</IsolatedText>
              </dd>
            </dl>
          )}
          <p>
            پیش از تصمیم، مدارک پرونده را بررسی کنید. ثبت تصمیم به معنی تأیید بیمه‌گر یا پرداخت
            نیست.
          </p>
          <Field label="تصمیم دربارهٔ خسارت" required>
            {(control) => (
              <select
                {...control}
                name="decision"
                className={controlClassName}
                value={decision}
                onChange={(event) => setDecision(event.target.value)}
                disabled={pending}
              >
                <option value="">انتخاب کنید…</option>
                {form.canApprove && <option value="APPROVED">تأیید خسارت</option>}
                <option value="REJECTED">رد خسارت</option>
              </select>
            )}
          </Field>
          {form.canApprove ? (
            <Field
              label="مبلغ تأییدشده (ریال)"
              hint="فقط برای تأیید خسارت. برای رد، مبلغ را خالی بگذارید."
            >
              {(control) => (
                <input
                  {...control}
                  type="text"
                  inputMode="numeric"
                  name="approvedAmountMinor"
                  dir="ltr"
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                  className={controlClassName}
                  disabled={pending}
                />
              )}
            </Field>
          ) : (
            <input type="hidden" name="approvedAmountMinor" value="" />
          )}
        </>
      )}
      <Field
        label={deciding ? 'یادداشت تصمیم' : 'یادداشت بررسی'}
        required={decision === 'REJECTED'}
        hint={deciding ? 'برای رد خسارت، دلیل را در دست‌کم ۳ نویسه بنویسید.' : 'اختیاری'}
      >
        {(control) => (
          <textarea
            {...control}
            name="notes"
            maxLength={NOTE_LIMIT}
            value={notes}
            onChange={(event) => setNotes(event.target.value)}
            className={controlClassName}
            disabled={pending}
          />
        )}
      </Field>
      <Button type="submit" disabled={pending}>
        {pending ? 'در حال ثبت…' : title}
      </Button>
    </form>
  );
}
