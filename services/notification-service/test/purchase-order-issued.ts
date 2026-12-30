import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

// The v1 outbox payload from procurement's issue-purchase-order.ts (ADR-070 § 9).
interface PurchaseOrderIssued {
  purchaseOrderId: string;
  rfqId: string;
  quotationId: string;
  supplierOrganizationId: string;
  quantity: number;
  approvalRequestId: string;
  issuedAt: string;
}

export function purchaseOrderIssued(
  buyer: string,
  supplierOrganizationId: string,
): EventEnvelope<PurchaseOrderIssued> {
  const purchaseOrderId = 'PO_' + ulid();
  const issuedAt = '2026-11-02T08:00:00.000Z';
  return {
    eventId: ulid(),
    eventName: 'PURCHASE_ORDER_ISSUED',
    eventVersion: 1,
    occurredAt: issuedAt,
    producer: 'procurement-service',
    producerVersion: '0.1.0',
    tenantId: buyer,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'PurchaseOrder',
    aggregateId: purchaseOrderId,
    streamKey: purchaseOrderId,
    streamSeq: 1,
    actor: { type: 'USER', id: 'USR_' + ulid() },
    payload: {
      purchaseOrderId,
      rfqId: 'RFQ_' + ulid(),
      quotationId: 'QOT_' + ulid(),
      supplierOrganizationId,
      quantity: 23719,
      approvalRequestId: 'POA_' + ulid(),
      issuedAt,
    },
  };
}
