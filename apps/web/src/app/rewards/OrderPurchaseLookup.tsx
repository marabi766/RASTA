import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { Order } from '@/server/orders';
import { orderPurchaseLookupEnabled } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { mintSubmissionId } from '@/server/submission';
import { Button } from '@/ui/action/Button';
import { findPurchasePoints } from './actions';

/** Pass the order read by the server, never a status or party from the URL. */
export function OrderPurchaseLookup({
  session,
  order,
}: {
  session: WebSession;
  order: Pick<Order, 'id' | 'status' | 'buyerOrganizationId' | 'supplierOrganizationId'>;
}): React.JSX.Element | null {
  if (
    order.status !== 'COMPLETED' ||
    order.buyerOrganizationId !== session.organizationId ||
    !order.supplierOrganizationId ||
    order.supplierOrganizationId === order.buyerOrganizationId ||
    !orderPurchaseLookupEnabled(session, order.id)
  ) {
    return null;
  }

  return (
    <form dir="rtl" action={findPurchasePoints} className="space-y-2">
      <input type="hidden" name={CSRF_FIELD} value={session.csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={mintSubmissionId(session)} />
      <input type="hidden" name="orderId" value={order.id} />
      <p className="text-sm text-content-muted">تکمیل سفارش، ثبت امتیاز را تضمین نمی‌کند.</p>
      <Button type="submit" tone="secondary">
        جست‌وجوی امتیاز خرید
      </Button>
    </form>
  );
}
