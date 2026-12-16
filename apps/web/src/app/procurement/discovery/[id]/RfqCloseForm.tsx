'use client';

import { useActionState } from 'react';

import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { RfqCloseFields } from '@/server/rfq-close';
import { Alert, Button } from '@/ui';

import { submitRfqClose } from './close-actions';

export function RfqCloseForm({ csrfToken, baseline }: RfqCloseFields): React.JSX.Element {
  const [state, action, pending] = useActionState(submitRfqClose, null);
  return (
    <form action={action} dir="rtl" className="flex flex-col gap-4">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={BASELINE_FIELD} value={baseline} />
      <p>
        سامانه پس از پایان مهلت به وقت سرور، استعلام را خودکار می‌بندد. اگر مهلت گذشته و استعلام
        هنوز باز است، می‌توانید آن را ببندید. پیشنهادها محرمانه می‌مانند.
      </p>
      {state?.kind === 'REFUSED' && (
        <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[state.reason]}</Alert>
      )}
      {state?.kind === 'RELOAD' && <Alert tone="warning">{state.message}</Alert>}
      {state?.kind === 'UNKNOWN_OUTCOME' && (
        <UnconfirmedWriteAlert correlationId={state.correlationId} />
      )}
      <div>
        <Button type="submit" disabled={pending || state !== null}>
          {pending ? 'در حال ارسال…' : 'بستن استعلام'}
        </Button>
      </div>
    </form>
  );
}
