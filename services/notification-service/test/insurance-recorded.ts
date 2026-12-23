import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export function insuranceRecorded(
  organizationId: string,
  ownershipGeneration: number,
  policyId = 'INS_' + ulid(),
): EventEnvelope<Record<string, unknown>> {
  return {
    eventId: ulid(),
    eventName: 'INSURANCE_RECORDED',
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
      ownershipGeneration,
      insurerName: 'بیمه‌گر آزمایشی',
      coverage: 'THIRD_PARTY',
      validFrom: '2026-10-18T00:00:00.000Z',
      validTo: '2027-10-18T00:00:00.000Z',
    },
  };
}
