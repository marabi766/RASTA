import { createHmac } from 'node:crypto';
import type { QuotationReceipt } from '@/server/rfq-quotation';

// Simulate the supplier response from the actual outbound request, independent
// of the web verifier and its form parsing.
export function taggedReceipt(
  data: object,
  init?: RequestInit,
  buyer = 'ORG-A',
): QuotationReceipt & { receiptTag: string } {
  const receipt = data as QuotationReceipt;
  const headers = new Headers(init?.headers);
  const token = headers.get('authorization')?.replace(/^Bearer /, '');
  if (!token) throw new Error('Expected authenticated request');
  const body = init?.body
    ? (JSON.parse(String(init.body)) as {
        expectedRevision?: number;
        content?: {
          unitPriceMinor: string;
          answers: { criterionCode: string; answer: string }[];
          note?: string;
        };
      })
    : undefined;
  const operation =
    init?.method === 'POST'
      ? 'WITHDRAW'
      : init?.method !== 'PUT'
        ? 'READ'
        : body?.expectedRevision === undefined
          ? 'NEW'
          : 'REVISE';
  const content = body?.content;
  const key = createHmac('sha256', token).update('rfq-quotation-receipt:v1').digest();
  const tuple = [
    buyer,
    headers.get('x-organization-id'),
    receipt.rfqId,
    operation,
    headers.get('idempotency-key'),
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
