'use client';

import { useActionState, useId } from 'react';

import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { EvaluationFields } from '@/server/rfq-evaluation';
import { Alert, Button, ButtonLink } from '@/ui';

import { checkFinalization, submitFinalization } from './evaluation-actions';

const FINALIZE_LABEL = 'نهایی کردن ارزیابی';

export function RfqFinalizeForm({
  csrfToken,
  baseline,
  refreshHref,
}: Pick<EvaluationFields, 'csrfToken' | 'baseline'> & { refreshHref: string }): React.JSX.Element {
  const confirmationId = useId();
  const [state, action, pending] = useActionState(submitFinalization, null);
  if (state?.kind === 'RELOAD' || state?.kind === 'UNCONFIRMED' || state?.kind === 'REFUSED') {
    return (
      <div dir="rtl" className="flex flex-col items-start gap-4">
        {state.kind === 'UNCONFIRMED' && (
          <FinalizationStatus
            csrfToken={csrfToken}
            baseline={state.baseline ?? ''}
            correlationId={state.correlationId}
          />
        )}
        {state.kind === 'RELOAD' && (
          <Alert tone="warning">
            نهایی شدن ارزیابی تأیید نشد. پیش از هر اقدام، وضعیت و رتبه‌ها را دوباره بررسی کنید.
          </Alert>
        )}
        {state.kind === 'REFUSED' && (
          <>
            <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[state.reason]}</Alert>
            <Button type="button" disabled>
              {FINALIZE_LABEL}
            </Button>
          </>
        )}
        <ButtonLink href={refreshHref}>تازه‌سازی وضعیت ارزیابی</ButtonLink>
      </div>
    );
  }
  return (
    <form action={action} dir="rtl" className="flex flex-col gap-4">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={BASELINE_FIELD} value={baseline} />
      <Alert tone="warning">
        رتبه‌ها بر اساس آخرین امتیازها در لحظه ثبت نهایی می‌شوند. ممکن است امتیازها پس از باز کردن
        این صفحه تغییر کرده باشند. پس از ثبت، ویرایش صلاحیت و امتیازها ممکن نیست.
      </Alert>
      <label htmlFor={confirmationId} className="flex items-center gap-2">
        {/* Consent covers this signed submission only. A pending readback keeps its own baseline. */}
        <input
          key={baseline}
          id={confirmationId}
          aria-label="تأیید نهایی شدن ارزیابی"
          type="checkbox"
          autoComplete="off"
          name="confirm"
          value="freeze"
          required
        />
        نهایی شدن ارزیابی را تأیید می‌کنم. این کار برنده تعیین نمی‌کند و سفارش خرید یا پرداختی در پی
        ندارد.
      </label>
      <div>
        <Button type="submit" disabled={pending || state !== null}>
          {pending ? 'در حال ارسال…' : FINALIZE_LABEL}
        </Button>
      </div>
    </form>
  );
}

function FinalizationStatus({
  csrfToken,
  baseline,
  correlationId,
}: Pick<EvaluationFields, 'csrfToken' | 'baseline'> & {
  correlationId: string;
}): React.JSX.Element {
  const [check, inspect, checking] = useActionState(checkFinalization, {
    kind: 'UNCONFIRMED',
    correlationId,
  });
  return (
    <form action={inspect} dir="rtl" className="flex flex-col gap-4">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={BASELINE_FIELD} value={baseline} />
      <UnconfirmedWriteAlert correlationId={check.correlationId} />
      {check.status === 'PENDING' && (
        <Alert tone="warning">
          در آخرین بررسی، ارزیابی هنوز نهایی نشده بود. کمی بعد دوباره بررسی کنید.
        </Alert>
      )}
      {check.status === 'UNAVAILABLE' && (
        <Alert tone="warning">بررسی وضعیت ممکن نشد. دوباره بررسی کنید یا صفحه را تازه کنید.</Alert>
      )}
      <div>
        <Button type="submit" disabled={checking}>
          {checking ? 'در حال بررسی…' : 'بررسی وضعیت ارزیابی بدون ارسال دوباره'}
        </Button>
      </div>
    </form>
  );
}
