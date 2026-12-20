import type { EventEnvelope, ReturnInspectedPayload } from '@rasta/contracts';
import { ulid } from 'ulid';

export function returnInspected(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
): EventEnvelope<ReturnInspectedPayload> {
  const returnRequestId = 'RET_' + ulid();
  const inspectedAt = '2026-09-23T06:00:00.000Z';
  return {
    eventId: ulid(),
    eventName: 'RETURN_INSPECTED',
    eventVersion: 1,
    occurredAt: '2026-09-23T06:01:00.000Z',
    producer: 'marketplace-service',
    producerVersion: '0.1.0',
    tenantId: buyerOrganizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'ReturnRequest',
    aggregateId: returnRequestId,
    streamKey: returnRequestId,
    streamSeq: 5,
    payload: {
      returnRequestId,
      orderId: 'ORD_' + ulid(),
      buyerOrganizationId,
      supplierOrganizationId,
      lines: [{ orderLineId: 'PRIVATE-RETURN-LINE', productId: 'PRIVATE-PRODUCT', quantity: 2 }],
      returnVersion: 5,
      returnShipmentId: 'RSP_' + ulid(),
      reportDocumentId: 'DOC_' + ulid(),
      inspectedAt,
    },
  };
}
