import {
  PROCUREMENT_RFQ_EVENTS,
  RFQ_AGGREGATE,
  type EventEnvelope,
  type RfqIssuedPayload,
} from '@rasta/contracts';
import { ulid } from 'ulid';

export const procurementDelivery = { topic: 'rasta.procurement.v1', partition: 0 };

export function rfqIssued(
  organizationId: string,
  invitedSupplierOrganizationIds: string[],
): EventEnvelope<RfqIssuedPayload> {
  const rfqId = 'RFQ_' + ulid();
  const issuedBy = 'USR_' + ulid();
  const issuedAt = '2026-10-22T08:00:00.000Z';
  return {
    eventId: ulid(),
    eventName: PROCUREMENT_RFQ_EVENTS.RFQ_ISSUED,
    eventVersion: 1,
    occurredAt: issuedAt,
    producer: 'procurement-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: RFQ_AGGREGATE,
    aggregateId: rfqId,
    streamKey: rfqId,
    streamSeq: 1,
    actor: { type: 'USER', id: issuedBy },
    payload: {
      rfqId,
      organizationId,
      aggregationId: 'AGG_' + ulid(),
      productId: 'PRD_' + ulid(),
      rfqVersion: 1,
      totalQuantity: 12,
      procurementNature: 'INQUIRY',
      quotationClosingAt: '2026-11-01T08:00:00.000Z',
      invitedSupplierOrganizationIds,
      criteriaCount: 2,
      criteriaDigest: 'a'.repeat(64),
      keyId: 'RFK_' + ulid(),
      issuedBy,
      issuedAt,
    },
  };
}
