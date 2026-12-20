'use client';

import { useActionState, useId } from 'react';
import { CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { ObservationResult } from '@/server/rfq-approver-inbox';
import { Alert, Button } from '@/ui';
import { submitReview } from './actions';

const CONFIRMATION = 'شرایط و مبلغ این گام را بررسی کردم.';

async function confirmReview(
  previous: ObservationResult | null,
  form: FormData,
): Promise<ObservationResult> {
  try {
    const result = await submitReview(form);
    // A refused retry cannot settle an earlier lost reply.
    return previous?.kind === 'UNKNOWN_OUTCOME' && result.kind !== 'RECORDED' ? previous : result;
  } catch {
    return { kind: 'UNKNOWN_OUTCOME' };
  }
}

export function ReviewForm({ csrf, review }: { csrf: string; review: string }): React.JSX.Element {
  const [result, action, pending] = useActionState(confirmReview, null);
  const confirmationId = useId();
  if (result?.kind === 'REFUSED')
    return <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[result.reason]}</Alert>;
  if (result?.kind === 'RECORDED')
    return (
      <Alert className="mt-4" tone="success" title="بررسی این گام ثبت شد.">
        ثبت بررسی به معنای تأیید یا رد درخواست یا صدور سفارش خرید نیست.
      </Alert>
    );

  return (
    <form action={action} aria-busy={pending} className="mt-4 flex flex-col items-start gap-3">
      <input type="hidden" name={CSRF_FIELD} value={csrf} />
      <input type="hidden" name="review" value={review} />
      {result?.kind === 'UNKNOWN_OUTCOME' && (
        <Alert tone="warning" title="نتیجهٔ ثبت بررسی مشخص نیست.">
          برای پیگیری با همان شناسه، از همین فرم دوباره تلاش کنید.
        </Alert>
      )}
      {result?.kind === 'UNAVAILABLE' && (
        <Alert tone="warning">ثبت بررسی تأیید نشد. این گام را دوباره به‌روزرسانی کنید.</Alert>
      )}
      <label htmlFor={confirmationId} className="flex items-center gap-2">
        <input
          id={confirmationId}
          aria-label={CONFIRMATION}
          type="checkbox"
          name="confirmed"
          value="yes"
          required
          disabled={pending}
        />
        {CONFIRMATION}
      </label>
      <p className="text-sm text-content-muted">
        با ثبت بررسی، درخواست تأیید یا رد نمی‌شود و سفارش خرید صادر نمی‌شود.
      </p>
      <Button type="submit" disabled={pending}>
        {pending
          ? 'در حال ثبت بررسی…'
          : result?.kind === 'UNKNOWN_OUTCOME'
            ? 'تلاش دوباره برای ثبت بررسی'
            : 'ثبت بررسی این گام'}
      </Button>
    </form>
  );
}
