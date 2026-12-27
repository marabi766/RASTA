import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export function reviewSubmitted(
  supplierOrganizationId: string,
  buyerOrganizationId = 'ORG_' + ulid(),
): EventEnvelope<Record<string, unknown>> {
  const reviewId = 'REV_' + ulid();
  const orderId = 'ORD_' + ulid();
  const submittedAt = '2026-10-18T06:00:00.000Z';
  return {
    eventId: ulid(),
    eventName: 'REVIEW_SUBMITTED',
    eventVersion: 1,
    occurredAt: submittedAt,
    producer: 'marketplace-service',
    producerVersion: '0.1.0',
    tenantId: buyerOrganizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'Review',
    aggregateId: reviewId,
    streamKey: orderId,
    streamSeq: 8,
    payload: {
      reviewId,
      orderId,
      buyerOrganizationId,
      supplierOrganizationId,
      rating: 4,
      submittedAt,
    },
  };
}
