import {
  PROCUREMENT_RFQ_EVENTS,
  type EventEnvelope,
  type RfqCancelledPayload,
} from '@rasta/contracts';
import { ulid } from 'ulid';
import { rfqIssued } from './rfq-issued';

export function rfqCancelled(
  organizationId: string,
  invitedSupplier: string,
): EventEnvelope<RfqCancelledPayload> {
  const issued = rfqIssued(organizationId, [invitedSupplier]);
  const cancelledAt = '2026-10-23T08:00:00.000Z';
  return {
    ...issued,
    eventId: ulid(),
    eventName: PROCUREMENT_RFQ_EVENTS.RFQ_CANCELLED,
    occurredAt: cancelledAt,
    streamSeq: 2,
    payload: {
      rfqId: issued.payload.rfqId,
      organizationId,
      aggregationId: issued.payload.aggregationId,
      rfqVersion: 2,
      previousStatus: 'PUBLISHED',
      reasonCode: 'BUYER_REQUEST',
      cancelledBy: issued.payload.issuedBy,
      cancelledAt,
    },
  };
}
