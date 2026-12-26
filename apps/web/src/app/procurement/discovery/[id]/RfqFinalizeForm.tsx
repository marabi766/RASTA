'use client';

import { useSearchParams } from 'next/navigation';
import { useActionState, useId } from 'react';

import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { CONTEXT_PARAM, contextHref } from '@/lib/page-context';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { EvaluationFields } from '@/server/rfq-evaluation';
import { Alert, Button, ButtonLink } from '@/ui';

import { checkFinalization, submitFinalization } from './evaluation-actions';

export function RfqFinalizeForm({
  csrfToken,
  baseline,
}: Pick<EvaluationFields, 'csrfToken' | 'baseline'>): React.JSX.Element {
  const confirmationId = useId();
  const [state, action, pending] = useActionState(submitFinalization, null);
  if (state?.kind === 'RELOAD') return <FinalizationRefresh />;
  if (state?.kind === 'UNCONFIRMED') {
    return (
      <FinalizationStatus
        csrfToken={csrfToken}
        baseline={state.baseline ?? ''}
        correlationId={state.correlationId}
      />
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
        <input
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
      {state?.kind === 'REFUSED' && (
        <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[state.reason]}</Alert>
      )}
      <div>
        <Button type="submit" disabled={pending || state !== null}>
          {pending ? 'در حال ارسال…' : 'نهایی کردن ارزیابی'}
        </Button>
      </div>
    </form>
  );
}

function FinalizationRefresh(): React.JSX.Element {
  // A native GET without a fragment drops the old action state. Reopen only
  // the ranking, never a saved request for quotation details or prices.
  const tags = useSearchParams().getAll(CONTEXT_PARAM);
  const context = tags.length === 1 ? tags[0] : undefined;
  const href = context ? contextHref(context, '', { side: 'BUYER', evaluation: '1' }) : '?';
  return (
    <div dir="rtl" className="flex flex-col items-start gap-4">
      <Alert tone="warning">
        نهایی شدن ارزیابی تأیید نشد. پیش از هر اقدام، وضعیت و رتبه‌ها را دوباره بررسی کنید.
      </Alert>
      <ButtonLink href={href}>تازه‌سازی وضعیت ارزیابی</ButtonLink>
    </div>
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
