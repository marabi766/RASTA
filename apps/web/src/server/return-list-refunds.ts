import type { ReturnListSide } from '@/lib/return-fields';
import { fetchReturnOrder } from './orders';
import {
  canReadReturnCredit,
  readVerifiedReversal,
  settlementReturnHref,
  type ReturnRefund,
} from './return-refund';
import {
  assessShipments,
  fetchReturnShipments,
  returnCallerOf,
  RETURNS_PER_PAGE,
  type ReturnRequest,
} from './returns';
import type { WebSession } from './session';

// Only a below-value credit carries a signed destination. Keep the ceiling and journal private.
export type ListRefund =
  | Exclude<ReturnRefund, { status: 'APPLIED' }>
  | ({
      readonly status: 'APPLIED';
      readonly grossMinor: string;
    } & (
      | { readonly belowReceivedValue: false }
      | { readonly belowReceivedValue: true; readonly settlementHref: string }
    ));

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
  if (side !== 'BUYER' || !organizationId || !canReadReturnCredit(roles)) return refunds;

  const resolved = items.filter(
    (row) =>
      row.status === 'RESOLVED' &&
      row.buyerOrganizationId === organizationId &&
      row.supplierOrganizationId !== organizationId,
  );
  // Default to unknown even if an upstream page exceeds the requested limit.
  for (const row of resolved) refunds.set(row.id, unverified);
  // Share an order only within this page read. A recheck must verify its parties again.
  const orders = new Map<string, ReturnType<typeof fetchReturnOrder>>();
  const returnByReversal = new Map<string, string>();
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
    if (
      order.kind !== 'OK' ||
      order.data.buyerOrganizationId !== row.buyerOrganizationId ||
      order.data.supplierOrganizationId !== row.supplierOrganizationId
    )
      return;
    const listed = await fetchReturnShipments(session, row.id, SHIPMENT_PAGES);
    if (listed.kind !== 'OK' || listed.data.items.length !== 1) return;
    const checked = await readVerifiedReversal(
      session,
      row.id,
      row,
      order.data,
      assessShipments(row, listed),
    );
    if (!checked || checked === 'UNVERIFIED') return;
    const { outcome, settlementId } = checked.record;
    if (outcome.status !== 'APPLIED') {
      refunds.set(row.id, { status: outcome.status });
      return;
    }

    // A single posting cannot verify two returns, even across batches.
    const { grossMinor, reversalId } = outcome;
    if (reversalId) {
      const previous = returnByReversal.get(reversalId);
      if (previous) {
        refunds.set(previous, unverified);
        return;
      }
      returnByReversal.set(reversalId, row.id);
    }
    refunds.set(
      row.id,
      BigInt(grossMinor) < checked.ceiling
        ? {
            status: outcome.status,
            grossMinor,
            belowReceivedValue: true,
            settlementHref: settlementReturnHref(session, settlementId, row.id),
          }
        : { status: outcome.status, grossMinor, belowReceivedValue: false },
    );
  }

  const bounded = resolved.slice(0, RETURNS_PER_PAGE);
  for (let offset = 0; offset < bounded.length; offset += BATCH_SIZE) {
    // A failed optional read leaves only its own row unverified.
    await Promise.allSettled(bounded.slice(offset, offset + BATCH_SIZE).map(verify));
  }
  return refunds;
}
