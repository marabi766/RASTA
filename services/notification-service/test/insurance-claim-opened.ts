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

export function insuranceClaimDecided(
  organizationId: string,
  decision: 'APPROVED' | 'REJECTED',
): EventEnvelope<Record<string, unknown>> {
  const opened = insuranceClaimOpened(organizationId);
  const { claimId, assetId, policyId, claimedAmountMinor } = opened.payload;
  return {
    ...opened,
    eventName: 'INSURANCE_CLAIM_DECIDED',
    streamSeq: 3,
    payload: {
      organizationId,
      claimId,
      assetId,
      policyId,
      decision,
      approvedAmountMinor: decision === 'APPROVED' ? claimedAmountMinor : null,
      decidedBy: 'USR_' + ulid(),
      decidedAt: opened.occurredAt,
      notes: 'private decision reason',
    },
  };
}
