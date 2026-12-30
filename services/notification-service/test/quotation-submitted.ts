import {
  PROCUREMENT_QUOTATION_EVENTS,
  type EventEnvelope,
  type QuotationSubmittedPayload,
} from '@rasta/contracts';
import { ulid } from 'ulid';
import { rfqIssued } from './rfq-issued';

export function quotationSubmitted(
  organizationId: string,
  supplierOrganizationId: string,
): EventEnvelope<QuotationSubmittedPayload> {
  const issued = rfqIssued(organizationId, [supplierOrganizationId]);
  const submittedBy = 'USR_' + ulid();
  const receivedAt = '2026-10-22T09:00:00.000Z';
  return {
    ...issued,
    eventName: PROCUREMENT_QUOTATION_EVENTS.QUOTATION_SUBMITTED,
    occurredAt: receivedAt,
    streamSeq: 2,
    actor: { type: 'USER', id: submittedBy },
    payload: {
      rfqId: issued.payload.rfqId,
      quotationId: 'QOT_' + ulid(),
      organizationId,
      supplierOrganizationId,
      revision: 1,
      receivedAt,
      submittedBy,
      contentCommitment: 'a'.repeat(64),
      ciphertextSha256: 'b'.repeat(64),
      previousReceipt: 'c'.repeat(64),
      receipt: 'd'.repeat(64),
    },
  };
}

export function quotationEvidence(payload: QuotationSubmittedPayload): string[] {
  return [
    payload.organizationId,
    payload.quotationId,
    payload.contentCommitment,
    payload.ciphertextSha256,
    payload.previousReceipt,
    payload.receipt,
  ];
}
