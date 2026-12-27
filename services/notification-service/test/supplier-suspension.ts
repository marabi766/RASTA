import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export const supplierDelivery = { topic: 'rasta.supplier.v1', partition: 0 };
export const supplierTransitions = ['SUPPLIER_SUSPENDED', 'SUPPLIER_REINSTATED'] as const;
export const privateReason = 'PRIVATE-DECISION-REASON';
export const privateActor = 'USR-PRIVATE-DECIDER';

export function supplierTransition(
  eventName: (typeof supplierTransitions)[number],
  supplierId = 'SUP_' + ulid(),
  suspensionId = 'SSP_' + ulid(),
): EventEnvelope<Record<string, unknown>> {
  const suspended = eventName === 'SUPPLIER_SUSPENDED';
  const occurredAt = suspended ? '2026-10-18T07:00:00.000Z' : '2026-10-19T07:00:00.000Z';
  const organizationId = 'ORG-AFFECTED';
  return {
    eventId: ulid(),
    eventName,
    eventVersion: 1,
    occurredAt,
    producer: 'supplier-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'Suspension',
    aggregateId: suspensionId,
    streamKey: supplierId,
    streamSeq: suspended ? 2 : 3,
    payload: {
      supplierId,
      organizationId,
      suspensionId,
      reason: privateReason,
      ...(suspended
        ? { until: null, suspendedBy: privateActor, suspendedAt: occurredAt }
        : { reinstatedBy: privateActor, reinstatedAt: occurredAt }),
    },
  };
}
