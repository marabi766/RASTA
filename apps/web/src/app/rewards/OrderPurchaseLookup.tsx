import { orderPurchaseFields, type PurchaseOrder } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { OrderPurchaseForm } from './OrderPurchaseForm';

/** Pass the order read by the server, never a status or party from the URL. */
export function OrderPurchaseLookup({
  session,
  order,
}: {
  session: WebSession;
  order: PurchaseOrder;
}): React.JSX.Element | null {
  const fields = orderPurchaseFields(session, order);
  // A refresh preserves client state. Only a fresh server proof can reset a blocked lookup.
  return (
    fields && (
      <OrderPurchaseForm key={fields.orderProof} csrfToken={session.csrfToken} {...fields} />
    )
  );
}
