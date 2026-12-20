import { createHmac } from 'node:crypto';
import { RastaError } from '@rasta/nest-common';
import type {
  AuthenticatedQuotationReceipt,
  PutQuotationDto,
  QuotationReceiptView,
  WithdrawQuotationDto,
} from './dto';

export interface ReceiptScope {
  organizationId: string;
  supplierOrganizationId: string;
}

// The gateway forwards the verified bearer unchanged. Derive a purpose-specific key
// per credential so even a disclosed response cannot be used to guess a sealed price.
export function receiptKey(authorization: string | string[] | undefined): Buffer {
  const token = typeof authorization === 'string' && /^Bearer +([^ ]+)$/i.exec(authorization)?.[1];
  if (!token) throw RastaError.forbidden('A bearer credential is required');
  return createHmac('sha256', token).update('rfq-quotation-receipt:v1').digest();
}

// Only on the wire, after authorization and claim completion (including replay).
// Fixed positions keep the MAC independent of JSON object key order. The portal
// mirrors this tuple in rfq-quotation.ts. Never persist it or the resulting tag.
export function authenticateReceipt(
  key: Buffer,
  scope: ReceiptScope,
  receipt: QuotationReceiptView,
  submission?: { id: string; body: PutQuotationDto | WithdrawQuotationDto },
): AuthenticatedQuotationReceipt {
  const body = submission?.body;
  const content = body && 'content' in body ? body.content : undefined;
  const operation = !body
    ? 'READ'
    : !content
      ? 'WITHDRAW'
      : body.expectedRevision === undefined
        ? 'NEW'
        : 'REVISE';
  const tuple = [
    scope.organizationId,
    scope.supplierOrganizationId,
    receipt.rfqId,
    operation,
    submission?.id,
    body?.expectedRevision,
    content?.unitPriceMinor,
    content?.answers.map(({ criterionCode, answer }) => [criterionCode, answer]),
    content?.note,
    receipt.quotationId,
    receipt.status,
    receipt.revision,
    receipt.receivedAt,
    receipt.contentCommitment,
    receipt.receipt,
    receipt.withdrawnAt,
  ];
  return {
    ...receipt,
    receiptTag: createHmac('sha256', key).update(JSON.stringify(tuple)).digest('hex'),
  };
}
