'use client';

import { useActionState, useState } from 'react';

import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { WithdrawalFields } from '@/server/demand-withdrawal';
import { Alert, Button, Field, controlClassName } from '@/ui';

import { submitDemandWithdrawal } from './withdraw-actions';

export function WithdrawalForm({ csrfToken, baseline }: WithdrawalFields): React.JSX.Element {
  const [state, action, pending] = useActionState(submitDemandWithdrawal, null);
  const [reason, setReason] = useState('');
  const locked = pending || (state !== null && state.kind !== 'INVALID_REASON');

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
      {state?.kind === 'UNKNOWN_OUTCOME' && (
        <UnconfirmedWriteAlert correlationId={state.correlationId} />
      )}
      <div>
        <Button type="submit" disabled={locked}>
          {pending ? 'در حال ارسال…' : 'پس گرفتن نیاز'}
        </Button>
      </div>
    </form>
  );
}
