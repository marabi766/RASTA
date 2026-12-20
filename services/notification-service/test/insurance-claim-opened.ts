import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export function insuranceClaimOpened(
  organizationId: string,
): EventEnvelope<Record<string, unknown>> {
  const claimId = 'CLM_' + ulid();
  return {
    eventId: ulid(),
    eventName: 'INSURANCE_CLAIM_OPENED',
    eventVersion: 1,
    occurredAt: '2026-10-18T06:00:00.000Z',
    producer: 'asset-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'InsuranceClaim',
    aggregateId: claimId,
    streamKey: claimId,
    streamSeq: 1,
    payload: {
      organizationId,
      claimId,
      policyId: 'INS_' + ulid(),
      assetId: 'AST_' + ulid(),
      incidentAt: '2026-10-17T06:00:00.000Z',
      claimedAmountMinor: '987654321012345678901234567890',
    },
  };
}
