import type { Order } from '@/server/orders';
import { orderPurchaseLookupEnabled } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { mintSubmissionId } from '@/server/submission';
import { OrderPurchaseForm } from './OrderPurchaseForm';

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
    <OrderPurchaseForm
      csrfToken={session.csrfToken}
      submissionId={mintSubmissionId(session)}
      orderId={order.id}
    />
  );
}
