import type { EventEnvelope, ReturnInTransitPayload } from '@rasta/contracts';
import { ulid } from 'ulid';

export function returnInTransit(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
  orderId = 'ORD_' + ulid(),
): EventEnvelope<ReturnInTransitPayload> {
  const returnRequestId = 'RET_' + ulid();
  const inTransitAt = '2026-09-21T06:00:00.000Z';
  return {
    eventId: ulid(),
    eventName: 'RETURN_IN_TRANSIT',
    eventVersion: 1,
    occurredAt: inTransitAt,
    producer: 'marketplace-service',
    producerVersion: '0.1.0',
    tenantId: buyerOrganizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'ReturnRequest',
    aggregateId: returnRequestId,
    streamKey: returnRequestId,
    streamSeq: 3,
    payload: {
      returnRequestId,
      orderId,
      buyerOrganizationId,
      supplierOrganizationId,
      lines: [{ orderLineId: 'PRIVATE-RETURN-LINE', productId: 'PRIVATE-PRODUCT', quantity: 2 }],
      returnVersion: 3,
      returnShipmentId: 'RSP_' + ulid(),
      inTransitAt,
    },
  };
}
