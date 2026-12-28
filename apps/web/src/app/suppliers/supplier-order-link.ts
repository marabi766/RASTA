import { z } from 'zod';

import { webServerEnv } from '@/server/env';
import { fetchOrder } from '@/server/orders';
import { pageHref, type PageParams } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import { RETURN_ORDER_ID_PATTERN, returnCallerOf, sideOf } from '@/server/returns';
import type { WebSession } from '@/server/session';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import type { SupplierSummary } from '@/server/suppliers';

type Seller = Pick<SupplierSummary, 'id' | 'organizationId'>;
const orderQuerySchema = z.strictObject({ fromOrder: z.string() });
const originSchema = z.object({ orderId: z.string().regex(RETURN_ORDER_ID_PATTERN) });

// Bind both directory identifiers without putting them or a destination URL in the payload.
function orderPurpose(supplier: Seller): string {
  return `supplier-order:${JSON.stringify([supplier.id, supplier.organizationId])}`;
}

export function supplierOrderOrigin(
  session: WebSession,
  orderId: string,
  supplier: Seller,
): string | undefined {
  if (!RETURN_ORDER_ID_PATTERN.test(orderId)) return undefined;
  return signPayload(
    session,
    orderPurpose(supplier),
    { orderId },
    webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
  );
}

export async function verifiedBuyerOrderHref(
  session: WebSession,
  query: PageParams,
  supplier: Seller,
): Promise<string | undefined> {
  if (query.fromOrder === undefined || !provincePageEnabled('/orders')) return undefined;
  const selection = orderQuerySchema.safeParse(query).data;
  if (!selection) return undefined;
  const origin = verifyPayload(session, orderPurpose(supplier), selection.fromOrder, originSchema);
  if (!origin) return undefined;

  // A platform reader can see other buyers' orders. Recheck both parties on the current record.
  const caller = returnCallerOf(session);
  if (!caller.organizationId || caller.organizationId === supplier.organizationId) return undefined;
  const order = await fetchOrder(session, origin.orderId).catch(() => null);
  if (
    order?.kind !== 'OK' ||
    order.data.id !== origin.orderId ||
    order.data.supplierOrganizationId !== supplier.organizationId ||
    sideOf(caller, order.data) !== 'BUYER'
  ) {
    return undefined;
  }
  return pageHref(session, `/orders/${encodeURIComponent(order.data.id)}`, { role: 'BUYER' });
}
