import { QUOTATION_RECEIPT_CHAIN_LIMIT } from '../config/env';
import type { QuotationReceipt, Rfq } from '../generated/prisma';
import type { RfqChain } from '../rfq/rfq-evidence.client';
import { QUOTATION_SEALING } from './sealing';

export type ReceiptScope = Pick<Rfq, 'id' | 'organizationId' | 'issuedAt' | 'quotationClosingAt'>;

type LocalReceipt = Readonly<Omit<QuotationReceipt, 'eligibleAsOf'>>;

/**
 * ADR-070 § 4. Compare the complete local snapshot in issuance order with the evidence
 * fetched for this buyer. The audit wire format carries no tenant, so the caller must use
 * RfqEvidenceSource.fetchChain(rfq.organizationId, rfq.id) for this same RFQ.
 */
export function verifyReceipts(
  rfq: ReceiptScope,
  local: readonly LocalReceipt[],
  audit: RfqChain,
): boolean {
  if (
    !(rfq.issuedAt < rfq.quotationClosingAt) ||
    audit.rfqId !== rfq.id ||
    audit.genesis !== QUOTATION_SEALING.genesisReceipt(rfq.id) ||
    local.length !== audit.links.length ||
    local.length > QUOTATION_RECEIPT_CHAIN_LIMIT
  ) {
    return false;
  }

  // Sequence and the stored predecessor are not inputs to the receipt digest. Revisions
  // advance per quotation, even when other suppliers append receipts in between.
  const revisions = new Map<string, LocalReceipt>();
  let previous = audit.genesis;
  const links = [];
  for (const [index, row] of local.entries()) {
    if (!row) return false;
    const link = audit.links[index];
    const prior = revisions.get(row.quotationId);
    if (
      !link ||
      row.organizationId !== rfq.organizationId ||
      row.rfqId !== rfq.id ||
      row.seq !== index + 1 ||
      row.seq !== link.seq ||
      row.quotationId !== link.quotationId ||
      row.revision !== (prior?.revision ?? 0) + 1 ||
      row.revision !== link.revision ||
      !(rfq.issuedAt <= row.receivedAt && row.receivedAt < rfq.quotationClosingAt) ||
      (prior && row.receivedAt < prior.receivedAt) ||
      row.receivedAt.toISOString() !== link.receivedAt ||
      row.ciphertextSha256 !== link.ciphertextSha256 ||
      row.contentCommitment !== link.contentCommitment ||
      row.previousReceipt !== previous ||
      row.previousReceipt !== link.previousReceipt ||
      row.receipt !== link.receipt
    ) {
      return false;
    }
    revisions.set(row.quotationId, row);
    previous = row.receipt;
    links.push({
      entryId: row.quotationId,
      revision: row.revision,
      receivedAt: row.receivedAt,
      ciphertextSha256: row.ciphertextSha256,
      contentCommitment: row.contentCommitment,
      receipt: row.receipt,
    });
  }

  return QUOTATION_SEALING.verifyReceiptChain(rfq.id, links, audit.head).ok;
}
