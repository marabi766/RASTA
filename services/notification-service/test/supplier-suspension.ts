import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export const supplierDelivery = { topic: 'rasta.supplier.v1', partition: 0 };
export const supplierDecisions = ['SUPPLIER_QUALIFIED', 'SUPPLIER_REJECTED'] as const;
export const supplierTransitions = [
  ...supplierDecisions,
  'SUPPLIER_SUSPENDED',
  'SUPPLIER_REINSTATED',
] as const;
export const privateReason = 'PRIVATE-DECISION-REASON';
export const privateActor = 'USR-PRIVATE-DECIDER';

export function supplierTransition(
  eventName: (typeof supplierTransitions)[number],
  {
    supplierId = 'SUP_' + ulid(),
    aggregateId,
    organizationId = 'ORG-AFFECTED',
  }: { supplierId?: string; aggregateId?: string; organizationId?: string } = {},
): EventEnvelope<Record<string, unknown>> {
  const reinstated = eventName === 'SUPPLIER_REINSTATED';
  const occurredAt = reinstated ? '2026-10-19T07:00:00.000Z' : '2026-10-18T07:00:00.000Z';
  const envelope = {
    eventId: ulid(),
    eventName,
    eventVersion: 1,
    occurredAt,
    producer: 'supplier-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    streamKey: supplierId,
    streamSeq: reinstated ? 3 : 2,
  };
  if (eventName === 'SUPPLIER_QUALIFIED' || eventName === 'SUPPLIER_REJECTED') {
    const qualificationId = aggregateId ?? 'QLF_' + ulid();
    return {
      ...envelope,
      aggregateType: 'Qualification',
      aggregateId: qualificationId,
      payload: {
        supplierId,
        organizationId,
        qualificationId,
        decidedBy: privateActor,
        decidedAt: occurredAt,
        ...(eventName === 'SUPPLIER_QUALIFIED'
          ? { qualifiedFor: ['GOODS_SUPPLY'] }
          : { rejectedFor: ['WORKSHOP_SERVICE'], reason: privateReason }),
      },
    };
  }
  const suspensionId = aggregateId ?? 'SSP_' + ulid();
  return {
    ...envelope,
    aggregateType: 'Suspension',
    aggregateId: suspensionId,
    payload: {
      supplierId,
      organizationId,
      suspensionId,
      reason: privateReason,
      ...(reinstated
        ? { reinstatedBy: privateActor, reinstatedAt: occurredAt }
        : { until: null, suspendedBy: privateActor, suspendedAt: occurredAt }),
    },
  };
}
