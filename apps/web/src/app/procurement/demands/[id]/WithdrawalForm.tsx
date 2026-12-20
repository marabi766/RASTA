'use client';

import { useActionState, useState } from 'react';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { WithdrawalFields } from '@/server/demand-withdrawal';
import { Alert, Button, ButtonLink, Field, controlClassName } from '@/ui';

import {
  submitDemandWithdrawal,
  submitWithdrawalStatus,
  type WithdrawalCheck,
} from './withdraw-actions';

async function recheck(previous: WithdrawalCheck | null, form: FormData): Promise<WithdrawalCheck> {
  if (previous?.kind === 'WITHDRAWN') return previous;
  try {
    return await submitWithdrawalStatus(form);
  } catch {
    return { kind: 'UNAVAILABLE' };
  }
}

export function WithdrawalForm({ csrfToken, baseline }: WithdrawalFields): React.JSX.Element {
  const [state, action, pending] = useActionState(submitDemandWithdrawal, null);
  const [check, readStatus, checking] = useActionState(recheck, null);
  const [reason, setReason] = useState('');
  const locked = pending || (state !== null && state.kind !== 'INVALID_REASON');

  if (state?.kind === 'UNCONFIRMED') {
    return (
      <div dir="rtl" className="flex flex-col gap-3" aria-live="polite">
        <p>
          کد پیگیری: <bdi>{state.correlationId}</bdi>
        </p>
        {check?.kind === 'WITHDRAWN' ? (
          <>
            <Alert tone="success">طبق آخرین بررسی، این نیاز پس گرفته شده است.</Alert>
            <ButtonLink href={check.detailHref}>مشاهدهٔ وضعیت تازهٔ نیاز و تجمیع</ButtonLink>
          </>
        ) : (
          <form action={readStatus} className="flex flex-col gap-3">
            <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
            <input type="hidden" name={BASELINE_FIELD} value={baseline} />
            <Alert tone="warning">
              نتیجهٔ پس گرفتن نیاز هنوز مشخص نیست. بررسی وضعیت، درخواست را دوباره ارسال نمی‌کند.
            </Alert>
            {!checking && check?.kind === 'SUBMITTED' && (
              <p>در آخرین بررسی، نیاز همچنان ثبت‌شده بود. کمی بعد دوباره وضعیت را بررسی کنید.</p>
            )}
            {!checking && check?.kind === 'UNAVAILABLE' && (
              <p>وضعیت نیاز خوانده نشد. دوباره بررسی کنید یا صفحه را تازه کنید.</p>
            )}
            {!checking && check?.kind === 'REFUSED' && (
              <p>نشست شما در دسترس نیست. پس از ورود، وضعیت نیاز را در همان سازمان بررسی کنید.</p>
            )}
            <Button type="submit" disabled={checking}>
              {checking ? 'در حال بررسی…' : 'بررسی وضعیت پس گرفتن نیاز'}
            </Button>
          </form>
        )}
      </div>
    );
  }

  return (
    <form action={action} dir="rtl" className="flex flex-col gap-4">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={BASELINE_FIELD} value={baseline} />
      <p>با پس گرفتن نیاز، مقدار آن از مجموع پنجرهٔ تجمیع کم می‌شود. این کار قابل بازگشت نیست.</p>
      <Field
        label="دلیل پس گرفتن"
        required
        hint="۸ تا ۵۰۰ نویسه"
        error={state?.kind === 'INVALID_REASON' ? state.message : undefined}
      >
        {(control) => (
          <textarea
            {...control}
            name="reason"
            rows={3}
            required
            className={controlClassName}
            disabled={locked}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        )}
      </Field>
      {state?.kind === 'REFUSED' && (
        <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[state.reason]}</Alert>
      )}
      {state?.kind === 'RELOAD' && <Alert tone="warning">{state.message}</Alert>}
      <div>
        <Button type="submit" disabled={locked}>
          {pending ? 'در حال ارسال…' : 'پس گرفتن نیاز'}
        </Button>
      </div>
    </form>
  );
}
