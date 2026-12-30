'use client';

import { useActionState } from 'react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { Button } from '@/ui/action/Button';
import { submitOrderPurchaseLookup } from './order-purchase-action';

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
  const stale = state.kind === 'stale' || state.kind === 'UNCONFIRMED';
  return (
    <form dir="rtl" action={action} aria-busy={pending} className="space-y-2">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submissionId} />
      <input type="hidden" name="orderProof" value={orderProof} />
      <p className="text-sm text-content-muted">تکمیل سفارش، ثبت امتیاز را تضمین نمی‌کند.</p>
      {state.kind === 'REFUSED' && !pending && (
        <p role="alert">{SESSION_REFUSAL_MESSAGES[state.reason]}</p>
      )}
      {state.kind === 'ORDER_UNAVAILABLE' && !pending && (
        <p role="alert">بررسی سفارش موقتاً ممکن نیست. دوباره تلاش کنید.</p>
      )}
      {state.kind === 'REWARD_UNAVAILABLE' && !pending && (
        <p role="alert">جست‌وجوی امتیاز خرید موقتاً ممکن نیست. دوباره تلاش کنید.</p>
      )}
      {stale && <p role="alert">برای جست‌وجوی امتیاز خرید، صفحهٔ سفارش را تازه کنید.</p>}
      <Button type="submit" tone="secondary" disabled={pending || stale}>
        {pending ? 'در حال جست‌وجوی امتیاز خرید…' : 'جست‌وجوی امتیاز خرید'}
      </Button>
    </form>
  );
}
