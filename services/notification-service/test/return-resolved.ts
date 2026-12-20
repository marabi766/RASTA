import type { EventEnvelope, ReturnResolvedPayload } from '@rasta/contracts';
import { ulid } from 'ulid';

export function returnResolved(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
  orderId = 'ORD_' + ulid(),
): EventEnvelope<ReturnResolvedPayload> {
  const returnRequestId = 'RET_' + ulid();
  const resolvedAt = '2026-09-22T06:00:00.000Z';
  const orderLineId = 'PRIVATE-RETURN-LINE';
  return {
    eventId: ulid(),
    eventName: 'RETURN_RESOLVED',
    eventVersion: 1,
    occurredAt: resolvedAt,
    producer: 'marketplace-service',
    producerVersion: '0.1.0',
    tenantId: buyerOrganizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'ReturnRequest',
    aggregateId: returnRequestId,
    streamKey: returnRequestId,
    streamSeq: 6,
    payload: {
      returnRequestId,
      orderId,
      buyerOrganizationId,
      supplierOrganizationId,
      lines: [{ orderLineId, productId: 'PRIVATE-PRODUCT', quantity: 2 }],
      returnVersion: 6,
      returnShipmentId: 'RSP_' + ulid(),
      outcomes: [{ orderLineId, disposition: 'RESTOCK', quantity: 2 }],
      resolvedAt,
    },
  };
}
