'use client';

import { startTransition, useActionState, useState } from 'react';

import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { RfqCancelCheck, RfqCancelOptions } from '@/server/rfq-cancel';
import { Alert, Button, Field, controlClassName } from '@/ui';

import { checkRfqCancel, submitRfqCancel } from './cancel-actions';

export function RfqCancelForm({ csrfToken, reasons }: RfqCancelOptions): React.JSX.Element {
  const [state, action, pending] = useActionState(submitRfqCancel, null);
  const [choice, setChoice] = useState('');
  const retry = state?.kind === 'UNCONFIRMED';
  const [check, readStatus, checking] = useActionState(
    async (_previous: RfqCancelCheck | null, form: FormData): Promise<RfqCancelCheck> => {
      try {
        return await checkRfqCancel(retry ? state.submissionId : undefined, form);
      } catch {
        return { kind: 'UNAVAILABLE' };
      }
    },
    null,
  );
  if (retry && check?.kind === 'CANCELLED')
    return (
      <p dir="rtl" role="status">
        طبق آخرین بررسی، استعلام لغو شده است. کد پیگیری: {state.correlationId}
      </p>
    );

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
        <div className="flex flex-col gap-3" aria-live="polite">
          <input type="hidden" name={BASELINE_FIELD} value={choice} />
          <UnconfirmedWriteAlert correlationId={state.correlationId} />
          {!checking && check?.kind === 'UNAVAILABLE' && (
            <Alert tone="warning">وضعیت استعلام خوانده نشد. کمی بعد دوباره بررسی کنید.</Alert>
          )}
          {!checking && check?.kind === 'UNCHANGED' && (
            <p>در آخرین بررسی، وضعیت استعلام تغییری نکرده بود. کمی بعد دوباره بررسی کنید.</p>
          )}
          {!checking && check?.kind === 'CHANGED' && (
            <p>وضعیت استعلام تغییر کرده است. صفحه را تازه کنید.</p>
          )}
          <p>بررسی وضعیت، درخواست لغو را دوباره ارسال نمی‌کند.</p>
          <Button
            type="button"
            disabled={checking || pending}
            onClick={(event) => {
              const form = event.currentTarget.form;
              if (form) startTransition(() => readStatus(new FormData(form)));
            }}
          >
            {checking ? 'در حال بررسی…' : 'بررسی وضعیت لغو'}
          </Button>
        </div>
      )}
      <div>
        <Button
          type="submit"
          tone="secondary"
          disabled={pending || checking || check?.kind === 'CHANGED' || (!retry && state !== null)}
        >
          {pending ? 'در حال ارسال…' : retry ? 'تلاش دوباره با همان دلیل' : 'تأیید لغو استعلام'}
        </Button>
      </div>
    </form>
  );
}
