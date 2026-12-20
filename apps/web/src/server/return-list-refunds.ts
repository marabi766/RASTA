import type { ReturnListSide } from '@/lib/return-fields';
import { SETTLEMENT_READ_ROLES } from '@/lib/settlement-fields';
import { fetchReturnOrder } from './orders';
import { moduleEnabled, provincePageEnabled } from './province';
import { readReturnRefund, type ReturnRefund } from './return-refund';
import {
  assessShipments,
  canReadReturns,
  fetchReturnShipments,
  returnCallerOf,
  RETURNS_PER_PAGE,
  type ReturnRequest,
} from './returns';
import { rolesGuardAdmits } from './roles-guard';
import type { WebSession } from './session';

// Keep the received-value ceiling and all settlement references off the list.
export type ListRefund =
  | Exclude<ReturnRefund, { status: 'APPLIED' }>
  | {
      readonly status: 'APPLIED';
      readonly grossMinor: string;
      readonly belowReceivedValue: boolean;
    };

const BATCH_SIZE = 4;
const SHIPMENT_PAGES = 1;
const unverified = { status: 'UNVERIFIED' } as const;

/** Per-request evidence only. A filtered page cannot establish an order total. */
export async function readReturnListRefunds(
  session: WebSession,
  side: ReturnListSide,
  items: readonly ReturnRequest[],
): Promise<ReadonlyMap<string, ListRefund>> {
  const refunds = new Map<string, ListRefund>();
  const { organizationId, roles } = returnCallerOf(session);
  if (
    side !== 'BUYER' ||
    !organizationId ||
    !canReadReturns(roles) ||
    !rolesGuardAdmits(roles, SETTLEMENT_READ_ROLES) ||
    !moduleEnabled('parts') ||
    !provincePageEnabled('/settlements')
  )
    return refunds;

  const resolved = items.filter(
    (row) =>
      row.status === 'RESOLVED' &&
      row.buyerOrganizationId === organizationId &&
      row.supplierOrganizationId !== organizationId,
  );
  // Default to unknown even if an upstream page exceeds the requested limit.
  for (const row of resolved) refunds.set(row.id, unverified);
  const orders = new Map<string, ReturnType<typeof fetchReturnOrder>>();
  async function verify(row: ReturnRequest): Promise<void> {
    if (
      !row.resolvedAt ||
      !row.returnShipmentId ||
      items.some((other) => other.id !== row.id && other.returnShipmentId === row.returnShipmentId)
    )
      return;
    const pending = orders.get(row.orderId) ?? fetchReturnOrder(session, row.orderId);
    orders.set(row.orderId, pending);
    const order = await pending;
    if (order.kind !== 'OK') return;
    const listed = await fetchReturnShipments(session, row.id, SHIPMENT_PAGES);
    if (listed.kind !== 'OK' || listed.data.items.length !== 1) return;
    const refund = await readReturnRefund(
      session,
      row.id,
      row,
      order.data,
      assessShipments(row, listed),
    );
    if (!refund) return;
    refunds.set(
      row.id,
      refund.status === 'APPLIED'
        ? {
            status: refund.status,
            grossMinor: refund.grossMinor,
            belowReceivedValue: BigInt(refund.grossMinor) < BigInt(refund.receivedValueMinor),
          }
        : { status: refund.status },
    );
  }

  const bounded = resolved.slice(0, RETURNS_PER_PAGE);
  for (let offset = 0; offset < bounded.length; offset += BATCH_SIZE) {
    // A failed optional read leaves only its own row unverified.
    await Promise.allSettled(bounded.slice(offset, offset + BATCH_SIZE).map(verify));
  }
  return refunds;
}
