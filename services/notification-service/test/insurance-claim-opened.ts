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

export function insuranceClaimDocumentAttached(
  organizationId: string,
): EventEnvelope<Record<string, unknown>> {
  const opened = insuranceClaimOpened(organizationId);
  const { claimId, assetId } = opened.payload;
  return {
    ...opened,
    eventName: 'INSURANCE_CLAIM_DOCUMENT_ATTACHED',
    streamSeq: 2,
    payload: {
      organizationId,
      claimId,
      assetId,
      documentId: 'DOC_' + ulid(),
      attachedBy: 'USR_' + ulid(),
    },
  };
}

export function insuranceClaimReviewStarted(
  organizationId: string,
): EventEnvelope<Record<string, unknown>> {
  const opened = insuranceClaimOpened(organizationId);
  const { claimId, assetId, policyId } = opened.payload;
  return {
    ...opened,
    eventName: 'INSURANCE_CLAIM_REVIEW_STARTED',
    streamSeq: 2,
    payload: { organizationId, claimId, assetId, policyId, reviewedBy: 'USR_' + ulid() },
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

export function insuranceClaimSettlementRecorded(
  organizationId: string,
): EventEnvelope<Record<string, unknown>> {
  const opened = insuranceClaimOpened(organizationId);
  const { claimId, assetId, policyId, claimedAmountMinor } = opened.payload;
  return {
    ...opened,
    eventName: 'INSURANCE_CLAIM_SETTLEMENT_RECORDED',
    streamSeq: 4,
    payload: {
      organizationId,
      claimId,
      assetId,
      policyId,
      approvedAmountMinor: claimedAmountMinor,
      settledAt: opened.occurredAt,
      settlementReference: 'REF_' + ulid(),
      recordedBy: 'USR_' + ulid(),
    },
  };
}

export const claimNotices = [
  {
    outcome: 'OPENED',
    makeEvent: insuranceClaimOpened,
    ruleKey: 'insurance.claim-opened',
    title: 'پروندهٔ خسارت جدید',
    body: 'برای بررسی پروندهٔ تازه، بخش خسارت‌های بیمهٔ دستگاه را ببینید.',
  },
  {
    outcome: 'DOCUMENT_ATTACHED',
    makeEvent: insuranceClaimDocumentAttached,
    ruleKey: 'insurance.claim-document-attached',
    title: 'پروندهٔ خسارت بیمه',
    body: 'مدرک تازه‌ای به پروندهٔ خسارت افزوده شد.',
  },
  {
    outcome: 'REVIEW_STARTED',
    makeEvent: insuranceClaimReviewStarted,
    ruleKey: 'insurance.claim-review-started',
    title: 'پروندهٔ خسارت بیمه',
    body: 'بررسی پروندهٔ خسارت آغاز شد.',
  },
  {
    outcome: 'APPROVED',
    makeEvent: (org: string) => insuranceClaimDecided(org, 'APPROVED'),
    ruleKey: 'insurance.claim-decided',
    title: 'نتیجهٔ بررسی پروندهٔ خسارت',
    body: 'درخواست خسارت تأیید شد. برای مشاهدهٔ جزئیات، بخش خسارت‌های بیمهٔ دستگاه را ببینید.',
  },
  {
    outcome: 'REJECTED',
    makeEvent: (org: string) => insuranceClaimDecided(org, 'REJECTED'),
    ruleKey: 'insurance.claim-decided',
    title: 'نتیجهٔ بررسی پروندهٔ خسارت',
    body: 'درخواست خسارت رد شد. برای مشاهدهٔ جزئیات، بخش خسارت‌های بیمهٔ دستگاه را ببینید.',
  },
  {
    outcome: 'SETTLEMENT_RECORDED',
    makeEvent: insuranceClaimSettlementRecorded,
    ruleKey: 'insurance.claim-settlement-recorded',
    title: 'پروندهٔ خسارت بیمه',
    body: 'وضعیت تسویه در پروندهٔ خسارت ثبت شد.',
  },
] as const;
