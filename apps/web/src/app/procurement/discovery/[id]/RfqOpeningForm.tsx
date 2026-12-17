'use client';

import { useActionState, useState } from 'react';
import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { OpeningFields } from '@/server/rfq-opening';
import { Alert, Button, Field, controlClassName } from '@/ui';
import { submitOpening } from './opening-actions';

export function RfqOpeningForm({ csrfToken, propose, confirm }: OpeningFields): React.JSX.Element {
  const [state, action, pending] = useActionState(submitOpening, null);
  const [choice, setChoice] = useState('');
  const [code, setCode] = useState('');
  const retry = state?.kind === 'UNCONFIRMED';

  if (state?.kind === 'REFUSED')
    return <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[state.reason]}</Alert>;
  if (state?.kind === 'RELOAD')
    return (
      <Alert tone="warning">
        بازگشایی تأیید نشد. صفحه را تازه کنید و وضعیت استعلام و کد را بررسی کنید.
      </Alert>
    );
  if (state?.kind === 'PROPOSED')
    return (
      <div dir="rtl" className="flex flex-col gap-3">
        <p>
          درخواست بازگشایی ثبت شد. این کد به‌تنهایی پیشنهادها را باز نمی‌کند. کد را فقط از راهی امن
          به شخص مجاز دیگری در همین سازمان بدهید. با خروج از صفحه کد از دسترس خارج می‌شود.
        </p>
        <Field label="کد محرمانه بازگشایی">
          {(control) => (
            <textarea
              {...control}
              className={controlClassName}
              dir="ltr"
              readOnly
              autoComplete="off"
              spellCheck={false}
              value={state.code}
              onFocus={(event) => event.currentTarget.select()}
            />
          )}
        </Field>
      </div>
    );

  return (
    <form
      action={action}
      dir="rtl"
      className="flex flex-col gap-3"
      autoComplete="off"
      onReset={(event) => event.preventDefault()}
    >
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <p>بازگشایی پیشنهادها به تأیید دو شخص مجاز در سازمان خریدار نیاز دارد.</p>
      <Field label="مرحله بازگشایی" required>
        {(control) => (
          <select
            {...control}
            className={controlClassName}
            name={BASELINE_FIELD}
            value={choice}
            disabled={pending || retry}
            required
            onChange={(event) => {
              setChoice(event.currentTarget.value);
              setCode('');
            }}
          >
            <option value="">مرحله را انتخاب کنید</option>
            <option value={propose}>درخواست بازگشایی و دریافت کد</option>
            <option value={confirm}>تأیید درخواست شخص دیگر</option>
          </select>
        )}
      </Field>
      {choice === confirm && (
        <>
          <Field label="کد محرمانه دریافتی از درخواست‌کننده" required>
            {(control) => (
              <textarea
                {...control}
                className={controlClassName}
                name="handoff"
                dir="ltr"
                required
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                readOnly={pending || retry}
                value={code}
                onChange={(event) => setCode(event.currentTarget.value)}
              />
            )}
          </Field>
          <p>با تأیید شما، محتوای پیشنهادها برای کاربران مجاز قابل مشاهده می‌شود.</p>
        </>
      )}
      {retry && (
        <>
          <input type="hidden" name={BASELINE_FIELD} value={choice} />
          <UnconfirmedWriteAlert correlationId={state.correlationId} />
        </>
      )}
      <div>
        <Button type="submit" disabled={pending || !choice || (choice === confirm && !code.trim())}>
          {pending
            ? 'در حال ارسال…'
            : retry
              ? 'تلاش دوباره با همان درخواست'
              : choice === confirm
                ? 'تأیید و بازگشایی پیشنهادها'
                : 'درخواست بازگشایی'}
        </Button>
      </div>
    </form>
  );
}
