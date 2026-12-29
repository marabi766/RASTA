import { isDeepStrictEqual } from 'node:util';
import { presentTransactionStatus } from '@/lib/labels';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { isReturnStatus } from '@/lib/return-fields';
import { SETTLEMENT_READ_ROLES } from '@/lib/settlement-fields';
import { financialReader } from './financial-read';
import { fetchReturnOrder, type OrderDetail, type ReturnOrder } from './orders';
import { pageContext } from './page-context';
import { moduleEnabled, provincePageEnabled } from './province';
import { readReturnRefund } from './return-refund';
import {
  assessShipments,
  canReadReturns,
  fetchReturnShipments,
  returnCallerOf,
  type OrderReturnRequests,
  type ReturnRequest,
} from './returns';
import { rolesGuardAdmits } from './roles-guard';
import type { WebSession } from './session';
import { readSettlementEvidence } from './settlement-evidence';
import { fetchTransaction, isPostedStatus } from './transactions';

type CreditCoverage =
  | { readonly kind: 'UNVERIFIED' }
  | { readonly kind: 'INCONSISTENT' }
  | {
      readonly kind: 'PARTIAL' | 'FULL';
      readonly appliedMinor: string;
      /** Per-return reads exclude manual corrections, so this is not the transaction balance. */
      readonly grossOutsideReturnCreditsMinor: string;
    };

export type OrderFinance =
  | {
      readonly kind: 'VERIFIED';
      readonly status: string;
      readonly label: string;
      readonly transactionHref: string;
      /** Server component only. Keep the verified references and session off the screen. */
      readonly readCoverage: (requests: OrderReturnRequests) => Promise<CreditCoverage>;
    }
  | { readonly kind: 'UNVERIFIED' };

const unverified = { kind: 'UNVERIFIED' } as const;

// Keep the same bounds as the returns panel. Its summary is a separate read
// without transaction identity, so verify against the pinned order here.
const MAX_RESOLVED_RETURNS = 20;
const REFUND_BATCH_SIZE = 4;
const SHIPMENT_PAGES_PER_RETURN = 1;

function distinctReturns(
  order: ReturnOrder,
  requests: OrderReturnRequests,
): ReturnRequest[] | null {
  const seen = new Map<string, ReturnRequest>();
  const shipments = new Set<string>();
  const remaining = new Map(order.lines.map((line) => [line.id, line.quantity]));
  const resolved: ReturnRequest[] = [];
  for (const request of requests.items) {
    if (
      request.orderId !== order.id ||
      request.buyerOrganizationId !== order.buyerOrganizationId ||
      request.supplierOrganizationId !== order.supplierOrganizationId ||
      !isReturnStatus(request.status)
    )
      return null;
    const previous = seen.get(request.id);
    if (previous) {
      if (!isDeepStrictEqual(previous, request)) return null;
      continue;
    }
    seen.set(request.id, request);
    if (request.returnShipmentId) {
      if (shipments.has(request.returnShipmentId)) return null;
      shipments.add(request.returnShipmentId);
    }
    if (request.status !== 'RESOLVED') continue;
    if (!request.returnShipmentId || resolved.length >= MAX_RESOLVED_RETURNS) return null;
    for (const line of request.lines) {
      const available = remaining.get(line.orderLineId);
      if (available === undefined || line.quantity > available) return null;
      remaining.set(line.orderLineId, available - line.quantity);
    }
    resolved.push(request);
  }
  return resolved;
}

async function readCoverage(
  session: WebSession,
  order: ReturnOrder,
  status: string,
  requests: OrderReturnRequests,
): Promise<CreditCoverage> {
  const caller = returnCallerOf(session);
  if (
    !requests.complete ||
    !isPostedStatus(status) ||
    order.status !== 'COMPLETED' ||
    !order.completedAt ||
    caller.organizationId !== order.buyerOrganizationId ||
    !canReadReturns(caller.roles) ||
    !rolesGuardAdmits(caller.roles, SETTLEMENT_READ_ROLES) ||
    !provincePageEnabled('/settlements')
  )
    return unverified;
  const resolved = distinctReturns(order, requests);
  if (!resolved?.length) return unverified;

  let applied = 0n;
  for (let offset = 0; offset < resolved.length; offset += REFUND_BATCH_SIZE) {
    const batch = resolved.slice(offset, offset + REFUND_BATCH_SIZE);
    const refunds = await Promise.all(
      batch.map(async (request) => {
        const listed = await fetchReturnShipments(session, request.id, SHIPMENT_PAGES_PER_RETURN);
        if (listed.kind !== 'OK' || listed.data.items.length !== 1) return null;
        return readReturnRefund(
          session,
          request.id,
          request,
          order,
          assessShipments(request, listed),
        );
      }),
    );
    for (const refund of refunds) {
      if (!refund || refund.status === 'UNVERIFIED') return unverified;
      if (refund.status === 'APPLIED') applied += BigInt(refund.grossMinor);
    }
  }
  const original = BigInt(order.totalAmountMinor);
  if (applied === 0n || applied > original) return unverified;
  const full = applied === original;
  if (status !== (full ? 'REVERSED' : 'PARTIALLY_REVERSED')) return { kind: 'INCONSISTENT' };
  return {
    kind: full ? 'FULL' : 'PARTIAL',
    appliedMinor: applied.toString(),
    grossOutsideReturnCreditsMinor: (original - applied).toString(),
  };
}

/** Only the buyer may see this projection, even for platform-wide transaction readers. */
export async function readOrderFinance(
  session: WebSession,
  order: OrderDetail,
): Promise<OrderFinance | null> {
  if (
    financialReader(session)?.organizationId !== order.buyerOrganizationId ||
    order.buyerOrganizationId === order.supplierOrganizationId ||
    !moduleEnabled('parts') ||
    !provincePageEnabled('/transactions')
  )
    return null;

  // The screen's OrderDetail deliberately omits financial references. Recheck
  // the snapshot before following the server-only reference (never a query param).
  const linked = await fetchReturnOrder(session, order.id);
  if (
    linked.kind !== 'OK' ||
    linked.data.status !== order.status ||
    linked.data.buyerOrganizationId !== order.buyerOrganizationId ||
    linked.data.supplierOrganizationId !== order.supplierOrganizationId ||
    linked.data.currency !== order.currency ||
    linked.data.totalAmountMinor !== order.totalAmountMinor ||
    (order.status === 'COMPLETED' && !linked.data.economicSettlementId) ||
    !linked.data.economicTransactionId
  )
    return unverified;

  const result = await fetchTransaction(session, linked.data.economicTransactionId);
  if (result.kind !== 'OK') return unverified;
  const transaction = result.data;
  const posted = isPostedStatus(transaction.status);
  if (
    transaction.transactionType !== 'MARKETPLACE_ORDER' ||
    (transaction.businessLine !== null && transaction.businessLine !== 'PARTS') ||
    transaction.sourceType !== 'ORDER' ||
    transaction.sourceReference !== order.id ||
    transaction.organizationId !== order.buyerOrganizationId ||
    transaction.counterpartyOrganizationId !== order.supplierOrganizationId ||
    transaction.currency !== order.currency ||
    transaction.grossAmountMinor !== order.totalAmountMinor ||
    (linked.data.economicSettlementId ?? null) !== (transaction.settlement?.id ?? null) ||
    posted !== (transaction.settlement !== null)
  )
    return unverified;

  // Verify the original posting with its owner before exposing the status
  // or allowing any per-return coverage reads (ADR-061).
  if (posted && (await readSettlementEvidence(session, transaction)) !== 'VERIFIED')
    return unverified;

  // The shared presenter echoes unknown values. Never serialize those, the
  // transaction itself, or its original gross as a reversal amount (ADR-022).
  const label = presentTransactionStatus(transaction);
  if (label === transaction.status) return unverified;
  // Carry only the acting organization's tag. The transaction ID belongs in
  // the verified detail path, never in the query or a separate screen field.
  const query = new URLSearchParams({ [CONTEXT_PARAM]: pageContext(session) });
  return {
    kind: 'VERIFIED',
    status: transaction.status,
    label,
    transactionHref: `/transactions/${encodeURIComponent(transaction.id)}?${query}`,
    readCoverage: (requests) => readCoverage(session, linked.data, transaction.status, requests),
  };
}
