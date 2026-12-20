'use client';

import { useActionState, useState } from 'react';

import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { RfqCancelOptions } from '@/server/rfq-cancel';
import { Alert, Button, Field, controlClassName } from '@/ui';

import { submitRfqCancel } from './cancel-actions';

export function RfqCancelForm({ csrfToken, reasons }: RfqCancelOptions): React.JSX.Element {
  const [state, action, pending] = useActionState(submitRfqCancel, null);
  const [choice, setChoice] = useState('');
  const retry = state?.kind === 'UNCONFIRMED';
  return (
    // React resets the select after an action resolves, even for an uncertain write.
    <form
      action={action}
      dir="rtl"
      className="flex flex-col gap-4"
      onReset={(event) => event.preventDefault()}
    >
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <p>لغو استعلام برگشت‌پذیر نیست. پیشنهادهای ثبت‌شده محرمانه می‌مانند.</p>
      <Field label="دلیل لغو" required>
        {(control) => (
          <select
            {...control}
            className={controlClassName}
            name={BASELINE_FIELD}
            required
            disabled={pending || state !== null}
            value={choice}
            onChange={(event) => setChoice(event.currentTarget.value)}
          >
            <option value="">دلیل لغو را انتخاب کنید</option>
            {reasons.map(({ code, baseline }) => (
              <option key={code} value={baseline}>
                {code === 'BUYER_REQUEST' ? 'درخواست خریدار' : `کد ${code}`}
              </option>
            ))}
          </select>
        )}
      </Field>
      {state?.kind === 'REFUSED' && (
        <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[state.reason]}</Alert>
      )}
      {state?.kind === 'RELOAD' && <Alert tone="warning">{state.message}</Alert>}
      {retry && (
        <>
          <input type="hidden" name={BASELINE_FIELD} value={choice} />
          <UnconfirmedWriteAlert correlationId={state.correlationId} />
        </>
      )}
      <div>
        <Button type="submit" tone="secondary" disabled={pending || (!retry && state !== null)}>
          {pending ? 'در حال ارسال…' : retry ? 'تلاش دوباره با همان دلیل' : 'تأیید لغو استعلام'}
        </Button>
      </div>
    </form>
  );
}
