import { RETURN_DISPOSITIONS } from '@/lib/return-fields';
import { SETTLEMENT_READ_ROLES } from '@/lib/settlement-fields';
import type { ReturnOrder } from './orders';
import {
  isShipmentOfRequest,
  returnCallerOf,
  type ReturnRequest,
  type ShipmentAssessment,
} from './returns';
import { rolesGuardAdmits } from './roles-guard';
import type { WebSession } from './session';
import { fetchReturnReversal, type ReturnReversal } from './settlements';

type Outcome = ReturnReversal['outcome'];
export type ReturnRefund =
  | { status: 'UNVERIFIED' }
  | Exclude<Outcome, { status: 'APPLIED' }>
  | (Extract<Outcome, { status: 'APPLIED' }> & { readonly receivedValueMinor: string });

// Q-133(7) remains open. This is a ceiling for displaying existing evidence,
// never an eligibility rule, a price proposal, or a command to move funds.
function disposedValue(
  request: ReturnRequest,
  order: ReturnOrder,
  shipments: ShipmentAssessment | null,
): bigint | null {
  if (
    order.status !== 'COMPLETED' ||
    !order.completedAt ||
    order.id !== request.orderId ||
    order.buyerOrganizationId !== request.buyerOrganizationId ||
    order.supplierOrganizationId !== request.supplierOrganizationId ||
    order.currency !== 'IRR' ||
    !request.returnShipmentId ||
    !request.resolvedAt ||
    shipments?.kind !== 'KNOWN' ||
    shipments.verified.length !== 1 ||
    shipments.unverified !== 0
  )
    return null;
  const [shipment] = shipments.verified;
  if (
    !shipment ||
    !isShipmentOfRequest(shipment, request) ||
    shipment.status !== 'RESOLVED' ||
    !shipment.resolvedAt ||
    Date.parse(shipment.resolvedAt) !== Date.parse(request.resolvedAt)
  )
    return null;

  const original = new Map(order.lines.map((line) => [line.id, line]));
  if (original.size !== order.lines.length) return null;
  let total = 0n;
  for (const line of order.lines) {
    if (
      !line.id ||
      line.quantity < 1 ||
      line.currency !== order.currency ||
      BigInt(line.unitPriceMinor) < 0n ||
      BigInt(line.unitPriceMinor) * BigInt(line.quantity) !== BigInt(line.lineTotalMinor)
    )
      return null;
    total += BigInt(line.lineTotalMinor);
  }
  if (total !== BigInt(order.totalAmountMinor)) return null;
  const requested = new Set<string>();
  for (const line of request.lines) {
    const source = original.get(line.orderLineId);
    if (
      !source ||
      requested.has(line.orderLineId) ||
      source.productId !== line.productId ||
      line.quantity > source.quantity
    )
      return null;
    requested.add(line.orderLineId);
  }

  const disposed = new Map<string, number>();
  const seen = new Set<string>();
  for (const row of shipment.dispositions) {
    const key = JSON.stringify([row.orderLineId, row.disposition]);
    if (seen.has(key) || !RETURN_DISPOSITIONS.some((d) => d === row.disposition)) return null;
    seen.add(key);
    disposed.set(row.orderLineId, (disposed.get(row.orderLineId) ?? 0) + row.quantity);
  }
  let value = 0n;
  for (const line of shipment.lines) {
    const source = original.get(line.orderLineId);
    if (
      !source ||
      line.receivedQuantity === null ||
      (disposed.get(line.orderLineId) ?? 0) !== line.receivedQuantity
    )
      return null;
    value += BigInt(source.unitPriceMinor) * BigInt(line.receivedQuantity);
  }
  return value;
}

export async function readReturnRefund(
  session: WebSession,
  id: string,
  request: ReturnRequest,
  order: ReturnOrder | null,
  shipments: ShipmentAssessment | null,
): Promise<ReturnRefund | null> {
  const caller = returnCallerOf(session);
  if (
    request.status !== 'RESOLVED' ||
    caller.organizationId !== request.buyerOrganizationId ||
    !rolesGuardAdmits(caller.roles, SETTLEMENT_READ_ROLES)
  )
    return null;

  const unavailable = { status: 'UNVERIFIED' } as const;
  if (request.id !== id || !order?.economicSettlementId || !order.economicTransactionId)
    return unavailable;
  const ceiling = disposedValue(request, order, shipments);
  if (ceiling === null || ceiling <= 0n) return unavailable;

  const result = await fetchReturnReversal(session, order.economicSettlementId, id);
  if (result?.kind !== 'OK') return unavailable;
  const record = result.data;
  if (
    record.orderId !== order.id ||
    record.returnRequestId !== id ||
    record.transactionId !== order.economicTransactionId ||
    record.settlementId !== order.economicSettlementId ||
    record.payerOrganizationId !== order.buyerOrganizationId ||
    record.payeeOrganizationId !== order.supplierOrganizationId ||
    record.grossAmountMinor !== order.totalAmountMinor ||
    (record.outcome.status === 'APPLIED' && BigInt(record.outcome.grossMinor) > ceiling)
  )
    return unavailable;
  return record.outcome.status === 'APPLIED'
    ? { ...record.outcome, receivedValueMinor: ceiling.toString() }
    : record.outcome;
}
