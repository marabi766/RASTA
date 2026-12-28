'use client';

import { useActionState, useState } from 'react';

import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { isRedirect, SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { RfqCloseFields } from '@/server/rfq-close';
import { Alert, Button, ButtonLink } from '@/ui';

import { checkRfqClose, submitRfqClose, type CloseCheck, type CloseReceipt } from './close-actions';

const MISSING_CORRELATION_ID = '-';

async function submit(previous: CloseReceipt | null, form: FormData): Promise<CloseReceipt> {
  if (previous) return previous;
  try {
    const receipt = await submitRfqClose(previous, form, 'document');
    if (receipt.kind === 'CLOSED') {
      // Load the confirmed state in a fresh GET. Never replay the close to recover a view.
      try {
        window.location.replace(receipt.detailHref);
      } catch {
        // Keep the receipt and its explicit link if navigation is blocked.
      }
    }
    return receipt;
  } catch (error) {
    if (isRedirect(error)) throw error;
    return { kind: 'UNCONFIRMED', correlationId: MISSING_CORRELATION_ID };
  }
}

async function recheck(_previous: CloseCheck | null, form: FormData): Promise<CloseCheck> {
  try {
    return await checkRfqClose(form);
  } catch {
    return { kind: 'UNAVAILABLE' };
  }
}

export function RfqCloseForm(fields: RfqCloseFields): React.JSX.Element {
  const [retry, setRetry] = useState<{ attempt: number; correlationId: string } | null>(null);
  const attempt = retry?.attempt ?? 0;
  // Reset both action queues together. The signed baseline still binds the same close and replay key.
  return (
    <CloseAttempt
      key={attempt}
      {...fields}
      previousId={retry?.correlationId}
      onReturn={(correlationId) => setRetry({ attempt: attempt + 1, correlationId })}
    />
  );
}

function CloseAttempt({
  csrfToken,
  baseline,
  previousId,
  onReturn,
}: RfqCloseFields & {
  previousId: string | undefined;
  onReturn: (correlationId: string) => void;
}): React.JSX.Element {
  const [state, action, pending] = useActionState(submit, null);
  const [check, readStatus, checking] = useActionState(recheck, null);
  if (state?.kind === 'CLOSED')
    return (
      <div className="flex flex-col gap-3" dir="rtl">
        <p role="status">بستن استعلام تأیید شد.</p>
        <ButtonLink href={state.detailHref}>مشاهدهٔ استعلام</ButtonLink>
      </div>
    );
  const uncertain = state?.kind === 'UNCONFIRMED';
  return (
    <form action={uncertain ? readStatus : action} dir="rtl" className="flex flex-col gap-4">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={BASELINE_FIELD} value={baseline} />
      {!uncertain && (
        <p>
          سامانه پس از پایان مهلت به وقت سرور، استعلام را خودکار می‌بندد. اگر مهلت گذشته و استعلام
          هنوز باز است، می‌توانید آن را ببندید. پیشنهادها محرمانه می‌مانند.
        </p>
      )}
      {state?.kind === 'REFUSED' && (
        <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[state.reason]}</Alert>
      )}
      {state?.kind === 'RELOAD' && <Alert tone="warning">{state.message}</Alert>}
      {previousId !== undefined && !state && (
        <p role="status">
          برای تأیید و ارسال دوبارهٔ همان درخواست، «بستن استعلام» را انتخاب کنید.
          {previousId !== MISSING_CORRELATION_ID && <> کد پیگیری قبلی: {previousId}</>}
        </p>
      )}
      <div>
        <Button type="submit" disabled={pending || state !== null}>
          {pending ? 'در حال ارسال…' : 'بستن استعلام'}
        </Button>
      </div>
      {uncertain && (
        <div className="flex flex-col gap-3" aria-live="polite">
          {check?.kind === 'CLOSED' ? (
            <>
              <p>طبق آخرین بررسی، استعلام بسته است. کد پیگیری: {state.correlationId}</p>
              <p>
                مشاهدهٔ تعداد و زمان دریافت پیشنهادها ثبت می‌شود. بازگشایی به درخواست جداگانه و
                تأیید نفر دوم نیاز دارد.
              </p>
              <ButtonLink href={check.openingHref}>مشاهده مراحل بازگشایی</ButtonLink>
            </>
          ) : (
            <>
              {!checking && check?.kind === 'PUBLISHED' ? (
                <>
                  <p>طبق آخرین بررسی، استعلام هنوز باز است. کد پیگیری: {state.correlationId}</p>
                  <Button
                    type="button"
                    tone="secondary"
                    onClick={() => onReturn(state.correlationId)}
                  >
                    بازگشت به تأیید بستن استعلام
                  </Button>
                </>
              ) : (
                <UnconfirmedWriteAlert correlationId={state.correlationId} />
              )}
              {!checking && check?.kind === 'UNAVAILABLE' && (
                <Alert tone="warning">
                  وضعیت استعلام خوانده نشد. دوباره بررسی کنید یا صفحه را تازه کنید.
                </Alert>
              )}
              {!checking && check?.kind === 'CHANGED' && (
                <p>وضعیت استعلام تغییر کرده است. صفحه را تازه کنید.</p>
              )}
              <p>بررسی وضعیت، درخواست بستن را دوباره ارسال نمی‌کند.</p>
              <Button type="submit" disabled={checking}>
                {checking ? 'در حال بررسی…' : 'بررسی وضعیت استعلام'}
              </Button>
            </>
          )}
        </div>
      )}
    </form>
  );
}
