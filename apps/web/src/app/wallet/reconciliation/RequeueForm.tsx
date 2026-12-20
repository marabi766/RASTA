'use client';

import { useActionState, useId, useState, type JSX } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { isSessionRefusal, SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { RequeueState } from '@/server/refund-reconciliation';
import { Button, controlClassName, Field } from '@/ui';
import { submitRequeue } from './actions';

function message(state: RequeueState): string {
  switch (state.kind) {
    case 'IDLE':
      return '';
    case 'CONFIRMED':
      return 'درخواست بررسی دوباره ثبت شد. این به معنی تکمیل بازپرداخت نیست. صف را تازه کنید.';
    case 'CONFLICT':
      return 'بازگرداندن به صف ممکن نشد. ممکن است بررسی در جریان باشد یا پیشنهادی در انتظار تأیید باشد. صف را تازه کنید.';
    case 'STALE':
      return 'وضعیت یا اعتبار انتخاب تغییر کرده است. صف را تازه کنید و جزئیات را دوباره بخوانید.';
    case 'INVALID':
      return 'دلیل را با ۳ تا ۵۰۰ نویسه بنویسید و بازگرداندن به صف را تأیید کنید.';
    case 'UNAVAILABLE':
      return 'بررسی درخواست ممکن نشد. کمی بعد صف را تازه کنید.';
    case 'UNCONFIRMED':
      return 'نتیجهٔ درخواست مشخص نیست. وضعیت را بررسی کنید. اگر لازم بود، همین درخواست را با همان دلیل دوباره بفرستید.';
    case 'REFUSED':
      return isSessionRefusal(state.reason)
        ? SESSION_REFUSAL_MESSAGES[state.reason]
        : state.reason === 'CSRF'
          ? 'اعتبار فرم پایان یافته است. صفحه را تازه کنید.'
          : 'اجازهٔ بازگرداندن این مورد به صف را ندارید.';
  }
}

export function RequeueForm({
  csrfToken,
  ticket,
  submissionId,
}: {
  csrfToken: string;
  ticket: string;
  submissionId: string;
}): JSX.Element {
  const confirmId = useId();
  const [reason, setReason] = useState('');
  const [state, send, busy] = useActionState<RequeueState, FormData>(
    async (previous, form) => {
      try {
        return await submitRequeue(previous, form);
      } catch {
        // The browser may also lose the server action's answer after dispatch.
        return previous.kind === 'UNCONFIRMED'
          ? previous
          : { kind: 'UNCONFIRMED', correlationId: '-', submissionId };
      }
    },
    { kind: 'IDLE' },
  );
  const retry = state.kind === 'UNCONFIRMED';
  const canSend = state.kind === 'IDLE' || state.kind === 'INVALID' || retry;
  return (
    <div dir="rtl" className="mt-4 space-y-3 border-t border-border pt-4 text-sm">
      {state.kind !== 'IDLE' && (
        <p role={state.kind === 'CONFIRMED' ? 'status' : 'alert'}>{message(state)}</p>
      )}
      {canSend && (
        <form action={send} className="space-y-3" aria-label="بازگرداندن به صف بررسی">
          <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
          <input type="hidden" name="ticket" value={ticket} />
          <input type="hidden" name={SUBMISSION_FIELD} value={submissionId} />
          <Field
            label="دلیل بازگرداندن به صف"
            required
            hint="۳ تا ۵۰۰ نویسه بنویسید. اطلاعات بانکی یا شخصی وارد نکنید."
          >
            {(props) => (
              <textarea
                {...props}
                className={controlClassName}
                name="reason"
                required
                minLength={3}
                maxLength={500}
                rows={3}
                value={reason}
                readOnly={busy || retry}
                onChange={(event) => setReason(event.target.value)}
              />
            )}
          </Field>
          <label className="flex items-start gap-2" htmlFor={confirmId} id={confirmId + '-label'}>
            <input
              id={confirmId}
              aria-labelledby={confirmId + '-label'}
              type="checkbox"
              name="confirm"
              value="requeue"
              required
              disabled={busy}
            />
            تأیید می‌کنم که تعداد تلاش‌ها صفر شود و وضعیت این بازپرداخت دوباره از ارائه‌دهنده پرسیده
            شود.
          </label>
          <Button type="submit" disabled={busy}>
            {busy
              ? 'در حال ارسال…'
              : retry
                ? 'ارسال دوبارهٔ همین درخواست'
                : 'بازگرداندن به صف بررسی'}
          </Button>
        </form>
      )}
    </div>
  );
}
