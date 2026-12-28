'use client';

import { useActionState, useState } from 'react';
import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { OpeningFields } from '@/server/rfq-opening';
import { Alert, Button, ButtonLink, Field, controlClassName } from '@/ui';
import { checkRfqOpening, submitOpening, type OpeningCheck } from './opening-actions';

const ACCESS_NOTICE = 'مشاهدهٔ پیشنهادها و دسترسی به اطلاعات ارزیابی ثبت می‌شود.';

async function recheck(_previous: OpeningCheck | null, form: FormData): Promise<OpeningCheck> {
  try {
    return await checkRfqOpening(form);
  } catch {
    return { kind: 'UNAVAILABLE' };
  }
}

async function submitAndNavigate(
  previous: Awaited<ReturnType<typeof submitOpening>> | null,
  form: FormData,
) {
  const receipt = await submitOpening(previous, form, 'document');
  if (receipt.kind === 'OPENED') {
    // Load the audited evaluation in its own GET, never by repeating the POST.
    // A status recheck has a separate action and always requires an explicit link.
    try {
      window.location.replace(receipt.evaluationHref);
    } catch {
      // If navigation is blocked, keep the confirmed receipt and its link.
    }
  }
  return receipt;
}

export function RfqOpeningForm({ csrfToken, propose, confirm }: OpeningFields): React.JSX.Element {
  const [state, action, pending] = useActionState(submitAndNavigate, null);
  const [status, check, checking] = useActionState(recheck, null);
  const [choice, setChoice] = useState('');
  const [code, setCode] = useState('');
  const retry = state?.kind === 'UNCONFIRMED';
  const uncertain = retry && choice === confirm;

  if (state?.kind === 'OPENED')
    return (
      <div dir="rtl" className="flex flex-col gap-3" role="status">
        <p>پیشنهادها باز شدند. در حال انتقال به صفحهٔ ارزیابی هستید.</p>
        <p>{ACCESS_NOTICE}</p>
        <div>
          <ButtonLink href={state.evaluationHref}>ادامهٔ ارزیابی</ButtonLink>
        </div>
      </div>
    );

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

  if (uncertain && status?.kind === 'OPENED')
    return (
      <div dir="rtl" className="flex flex-col gap-3" role="status">
        <p>طبق آخرین بررسی، پیشنهادها باز شده‌اند. کد پیگیری درخواست شما: {state.correlationId}</p>
        <p>{ACCESS_NOTICE}</p>
        <div>
          <ButtonLink href={status.evaluationHref}>مشاهدهٔ پیشنهادها و ادامهٔ ارزیابی</ButtonLink>
        </div>
      </div>
    );

  const openingForm = (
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
          <p>
            پس از بازگشایی موفق، مستقیم به بخش ارزیابی می‌روید. فقط کاربران مجاز می‌توانند محتوای
            پیشنهادها را ببینند. {ACCESS_NOTICE}
          </p>
        </>
      )}
      {retry && (
        <>
          <input type="hidden" name={BASELINE_FIELD} value={choice} />
          {!uncertain && <UnconfirmedWriteAlert correlationId={state.correlationId} />}
        </>
      )}
      <div>
        <Button
          type="submit"
          tone={uncertain ? 'secondary' : 'primary'}
          disabled={pending || checking || !choice || (choice === confirm && !code.trim())}
        >
          {pending
            ? 'در حال ارسال…'
            : retry
              ? 'تلاش دوباره با همان درخواست'
              : choice === confirm
                ? 'تأیید بازگشایی و ورود به ارزیابی'
                : 'درخواست بازگشایی'}
        </Button>
      </div>
    </form>
  );

  return (
    <div dir="rtl" className="flex flex-col gap-3">
      {uncertain && (
        <form action={check} className="flex flex-col gap-3">
          <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
          <input type="hidden" name={BASELINE_FIELD} value={confirm} />
          <Alert tone="warning">
            نتیجهٔ تأیید شما مشخص نیست. بدون ارسال دوبارهٔ کد، وضعیت بازگشایی را بررسی کنید. کد
            پیگیری: {state.correlationId}
          </Alert>
          <div>
            <Button type="submit" disabled={pending || checking}>
              {checking ? 'در حال بررسی…' : 'بررسی وضعیت بازگشایی'}
            </Button>
          </div>
          {!pending && !checking && status?.kind === 'CLOSED' && (
            <p role="status">
              در آخرین بررسی، پیشنهادها هنوز باز نشده بودند. کمی بعد دوباره بررسی کنید.
            </p>
          )}
          {!pending && !checking && status?.kind === 'UNAVAILABLE' && (
            <Alert tone="warning">
              بررسی وضعیت ممکن نشد. دوباره بررسی کنید یا صفحه را تازه کنید.
            </Alert>
          )}
        </form>
      )}
      {openingForm}
    </div>
  );
}
