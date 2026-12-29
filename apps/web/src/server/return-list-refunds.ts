import type { ReturnListSide } from '@/lib/return-fields';
import { fetchReturnOrder } from './orders';
import {
  canReadReturnCredit,
  createRefundTransactionLinkReader,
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
import type { ReturnReversal } from './settlements';

// Only verified pending cases and below-value credits link to review. Keep the ceiling and journal private.
export type ListRefund =
  | { readonly status: Exclude<ReturnRefund['status'], 'APPLIED' | 'PENDING'> }
  | { readonly status: 'PENDING'; readonly settlementHref: string }
  | ({
      readonly status: 'APPLIED';
      readonly grossMinor: string;
      readonly transactionHref?: string;
    } & (
      | { readonly belowReceivedValue: false }
      | { readonly belowReceivedValue: true; readonly settlementHref: string }
    ));

const BATCH_SIZE = 4;
const SHIPMENT_PAGES = 1;
const unverified = { status: 'UNVERIFIED' } as const;

async function inBatches<T>(items: readonly T[], read: (item: T) => Promise<void>): Promise<void> {
  for (let offset = 0; offset < items.length; offset += BATCH_SIZE) {
    // An optional read failure leaves the row at its last verified state.
    await Promise.allSettled(items.slice(offset, offset + BATCH_SIZE).map(read));
  }
}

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
  const candidates: ReturnReversal[] = [];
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
    if (outcome.status === 'PENDING') {
      refunds.set(row.id, {
        status: outcome.status,
        settlementHref: settlementReturnHref(session, settlementId, row.id),
      });
      return;
    }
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
      candidates.push(checked.record);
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

  await inBatches(resolved.slice(0, RETURNS_PER_PAGE), verify);
  // A later batch may invalidate an earlier reversal. Only link the remaining verified credits.
  const transactionLink = createRefundTransactionLinkReader(session);
  await inBatches(candidates, async (record) => {
    const id = record.returnRequestId;
    const refund = refunds.get(id);
    if (refund?.status !== 'APPLIED') return;
    const transactionHref = await transactionLink(record);
    if (transactionHref) refunds.set(id, { ...refund, transactionHref });
  });
  return refunds;
}
