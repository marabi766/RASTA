import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export function offerPublished(organizationId: string): EventEnvelope<Record<string, unknown>> {
  const offerId = 'OFR_' + ulid();
  return {
    eventId: ulid(),
    eventName: 'OFFER_PUBLISHED',
    eventVersion: 1,
    occurredAt: '2026-10-18T06:00:00.000Z',
    producer: 'marketplace-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'Offer',
    aggregateId: offerId,
    streamKey: offerId,
    streamSeq: 1,
    payload: {
      offerId,
      productId: 'PRD_' + ulid(),
      supplierOrganizationId: organizationId,
      unitPriceMinor: '98765432101234567890',
      currency: 'IRR',
      availableQuantity: 0,
      leadTimeDays: 0,
      version: 1,
      publishedAt: '2026-10-18T06:00:00.000Z',
    },
  };
}

export function offerUpdated(organizationId: string): EventEnvelope<Record<string, unknown>> {
  const published = offerPublished(organizationId);
  const { publishedAt, ...terms } = published.payload;
  return {
    ...published,
    eventName: 'OFFER_UPDATED',
    streamSeq: 2,
    payload: {
      ...terms,
      minimumQuantity: 1,
      previousStatus: 'PUBLISHED',
      status: 'DRAFT',
      changedFields: ['status'],
      updatedBy: 'USR_' + ulid(),
      updatedAt: publishedAt,
    },
  };
}
