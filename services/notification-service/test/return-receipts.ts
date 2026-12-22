import type {
  EventEnvelope,
  ReturnCancelledPayload,
  ReturnRequestedPayload,
} from '@rasta/contracts';
import { ulid } from 'ulid';

export const cancellationCases = [
  { cancelledFrom: 'REQUESTED', body: 'خریدار پیش از تأیید تأمین‌کننده درخواست را لغو کرد.' },
  { cancelledFrom: 'AUTHORIZED', body: 'خریدار پس از تأیید تأمین‌کننده درخواست را لغو کرد.' },
] as const;

export function returnReceipts(
  buyerOrganizationId: string,
  supplierOrganizationId: string,
  cancelledFrom: ReturnCancelledPayload['cancelledFrom'],
): {
  requested: EventEnvelope<ReturnRequestedPayload>;
  cancelled: EventEnvelope<ReturnCancelledPayload>;
} {
  const returnRequestId = 'RET_' + ulid();
  const envelope = {
    eventVersion: 1,
    producer: 'marketplace-service',
    producerVersion: '0.1.0',
    tenantId: buyerOrganizationId,
    aggregateType: 'ReturnRequest',
    aggregateId: returnRequestId,
    streamKey: returnRequestId,
  };
  const facts = {
    returnRequestId,
    orderId: 'ORD_' + ulid(),
    buyerOrganizationId,
    supplierOrganizationId,
    lines: [{ orderLineId: 'PRIVATE-LINE', productId: 'PRIVATE-PRODUCT', quantity: 2 }],
  };
  const requestedAt = '2026-09-22T06:00:00.000Z';
  const cancelledAt = '2026-09-22T07:00:00.000Z';
  const returnVersion = cancelledFrom === 'REQUESTED' ? 2 : 3;
  return {
    requested: {
      ...envelope,
      eventId: ulid(),
      correlationId: 'COR_' + ulid(),
      eventName: 'RETURN_REQUESTED',
      occurredAt: requestedAt,
      streamSeq: 1,
      payload: { ...facts, returnVersion: 1, requestedAt, requestedBy: 'PRIVATE-REQUESTER' },
    },
    cancelled: {
      ...envelope,
      eventId: ulid(),
      correlationId: 'COR_' + ulid(),
      eventName: 'RETURN_CANCELLED',
      occurredAt: cancelledAt,
      streamSeq: returnVersion,
      payload: {
        ...facts,
        returnVersion,
        cancelledFrom,
        cancelledAt,
        cancelledBy: 'PRIVATE-ACTOR',
      },
    },
  };
}
