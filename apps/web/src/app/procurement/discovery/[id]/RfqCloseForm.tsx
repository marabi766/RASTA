'use client';

import { useActionState } from 'react';

import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { RfqCloseFields } from '@/server/rfq-close';
import { Alert, Button, ButtonLink } from '@/ui';

import { checkRfqClose, submitRfqClose, type CloseCheck } from './close-actions';

async function recheck(_previous: CloseCheck | null, form: FormData): Promise<CloseCheck> {
  try {
    return await checkRfqClose(form);
  } catch {
    return { kind: 'UNAVAILABLE' };
  }
}

export function RfqCloseForm({ csrfToken, baseline }: RfqCloseFields): React.JSX.Element {
  const [state, action, pending] = useActionState(submitRfqClose, null);
  const [check, readStatus, checking] = useActionState(recheck, null);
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
              <UnconfirmedWriteAlert correlationId={state.correlationId} />
              {!checking && check?.kind === 'PUBLISHED' && (
                <p>استعلام هنوز باز است. کمی بعد دوباره وضعیت را بررسی کنید.</p>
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
