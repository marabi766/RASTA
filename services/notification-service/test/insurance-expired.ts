import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export function insuranceExpired(
  organizationId: string,
  policyId = 'INS_' + ulid(),
): EventEnvelope<Record<string, unknown>> {
  return {
    eventId: ulid(),
    eventName: 'INSURANCE_EXPIRED',
    eventVersion: 1,
    occurredAt: '2026-10-18T06:00:00.000Z',
    producer: 'asset-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'InsurancePolicy',
    aggregateId: policyId,
    streamKey: policyId,
    streamSeq: 1,
    payload: {
      organizationId,
      policyId,
      assetId: 'AST-SEED-1',
      coverage: 'THIRD_PARTY',
      validTo: '2026-10-17T06:00:00.000Z',
    },
  };
}
