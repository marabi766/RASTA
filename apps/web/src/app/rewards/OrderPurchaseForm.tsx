'use client';

import { useRouter } from 'next/navigation';
import { useActionState, useTransition } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button } from '@/ui/action/Button';
import { submitOrderPurchaseLookup } from './order-purchase-action';

const lookupLabel = 'جست‌وجوی امتیاز خرید';
const purchaseNotice = (
  <p className="text-sm text-content-muted">تکمیل سفارش، ثبت امتیاز را تضمین نمی‌کند.</p>
);

function RefreshOrder(): React.JSX.Element {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  return (
    <Button
      type="button"
      disabled={refreshing}
      aria-busy={refreshing}
      onClick={() => startRefresh(() => router.refresh())}
    >
      {refreshing ? 'در حال تازه‌سازی سفارش…' : 'تازه‌سازی سفارش'}
    </Button>
  );
}

export function OrderPurchaseForm({
  csrfToken,
  submissionId,
  orderProof,
}: {
  csrfToken: string;
  submissionId: string;
  orderProof: string;
}): React.JSX.Element {
  const [state, action, pending] = useActionState(submitOrderPurchaseLookup, { kind: 'READY' });
  if (state.kind === 'stale' || state.kind === 'UNCONFIRMED') {
    return (
      <div dir="rtl" className="space-y-2">
        {purchaseNotice}
        <p role="alert">
          {state.kind === 'UNCONFIRMED' && 'نتیجهٔ جست‌وجو تأیید نشد. '}
          برای جست‌وجوی امتیاز خرید، صفحهٔ سفارش را تازه کنید.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" tone="secondary" disabled>
            {lookupLabel}
          </Button>
          <RefreshOrder />
        </div>
      </div>
    );
  }

  return (
    <form dir="rtl" action={action} aria-busy={pending} className="space-y-2">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submissionId} />
      <input type="hidden" name="orderProof" value={orderProof} />
      {purchaseNotice}
      {state.kind === 'REFUSED' && !pending && (
        <p role="alert">{SESSION_REFUSAL_MESSAGES[state.reason]}</p>
      )}
      {state.kind === 'ORDER_UNAVAILABLE' && !pending && (
        <p role="alert">بررسی سفارش موقتاً ممکن نیست. دوباره تلاش کنید.</p>
      )}
      {state.kind === 'REWARD_UNAVAILABLE' && !pending && (
        <p role="alert">جست‌وجوی امتیاز خرید موقتاً ممکن نیست. دوباره تلاش کنید.</p>
      )}
      <Button type="submit" tone="secondary" disabled={pending}>
        {pending ? 'در حال جست‌وجوی امتیاز خرید…' : lookupLabel}
      </Button>
    </form>
  );
}
