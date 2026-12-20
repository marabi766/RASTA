import type { EventEnvelope, ReturnReceivedPayload } from '@rasta/contracts';
import { ulid } from 'ulid';

export function returnReceived(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
  orderId = 'ORD_' + ulid(),
): EventEnvelope<ReturnReceivedPayload> {
  const returnRequestId = 'RET_' + ulid();
  const receivedAt = '2026-09-22T06:00:00.000Z';
  const orderLineId = 'PRIVATE-RETURN-LINE';
  return {
    eventId: ulid(),
    eventName: 'RETURN_RECEIVED',
    eventVersion: 1,
    occurredAt: receivedAt,
    producer: 'marketplace-service',
    producerVersion: '0.1.0',
    tenantId: buyerOrganizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'ReturnRequest',
    aggregateId: returnRequestId,
    streamKey: returnRequestId,
    streamSeq: 4,
    payload: {
      returnRequestId,
      orderId,
      buyerOrganizationId,
      supplierOrganizationId,
      lines: [{ orderLineId, productId: 'PRIVATE-PRODUCT', quantity: 2 }],
      returnVersion: 4,
      returnShipmentId: 'RSP_' + ulid(),
      receivedLines: [{ orderLineId, receivedQuantity: 1 }],
      receivedAt,
    },
  };
}
