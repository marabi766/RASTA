import { QUOTATION_RECEIPT_GENESIS_LABEL } from '@rasta/contracts';
import { SealingScheme, type SealedEnvelope, type SealingLabels } from '@rasta/sealing';
import type { Quotation } from '../generated/prisma';

/**
 * The domain-separation labels of a quotation (ADR-070 § 4; plan PR 4: procurement puts its own
 * labels on the shared `@rasta/sealing`, so a quotation's bytes are never a bid's). **Part of every
 * commitment, digest and receipt already issued** — never change one. The genesis label is the one
 * audit-service recomputes the RFQ chain's genesis with (`RFQ_RECEIPT_GENESIS_LABEL`, bytes pinned
 * there) and the migration recomputes too (`quotation_receipt_genesis`).
 */
export const QUOTATION_SEALING_LABELS: SealingLabels = Object.freeze({
  associatedData: 'rasta.quotation.aad.v1',
  commitment: 'rasta.quotation.commitment.v1',
  ciphertext: 'rasta.quotation.ciphertext.v1',
  receiptGenesis: QUOTATION_RECEIPT_GENESIS_LABEL,
  receipt: 'rasta.quotation.receipt.v1',
});

/** An RFQ is the scheme's scope, a quotation its entry, the supplier organization its submitter. */
export const QUOTATION_SEALING = new SealingScheme(QUOTATION_SEALING_LABELS);

export function quotationEnvelope(row: Quotation): SealedEnvelope {
  return {
    version: row.sealVersion,
    keyId: row.keyId,
    nonce: Buffer.from(row.nonce),
    tag: Buffer.from(row.tag),
    ciphertext: Buffer.from(row.ciphertext),
    wrappedContentKey: Buffer.from(row.wrappedContentKey),
    contentCommitment: row.contentCommitment,
    ciphertextSha256: row.ciphertextSha256,
  };
}

export const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface ReceiptEvidence {
  seq: number | null;
  previousReceipt: string | null;
  ciphertextSha256: string | null;
  contentCommitment: string | null;
  receivedAt: Date | null;
  receipt: string | null;
}

/** Verify just this immutable link. The sequence spans all suppliers of this RFQ. */
export function matchesReceipt(
  rfqId: string,
  quotationId: string,
  revision: number,
  evidence: ReceiptEvidence,
): boolean {
  const { seq, previousReceipt, ciphertextSha256, contentCommitment, receivedAt, receipt } =
    evidence;
  if (
    seq === null ||
    !Number.isSafeInteger(seq) ||
    seq < revision ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !previousReceipt ||
    !SHA256_HEX.test(previousReceipt) ||
    !ciphertextSha256 ||
    !SHA256_HEX.test(ciphertextSha256) ||
    !contentCommitment ||
    !SHA256_HEX.test(contentCommitment) ||
    !(receivedAt instanceof Date) ||
    !Number.isFinite(receivedAt.getTime()) ||
    (seq === 1 && previousReceipt !== QUOTATION_SEALING.genesisReceipt(rfqId))
  )
    return false;
  return (
    receipt ===
    QUOTATION_SEALING.nextReceipt(rfqId, previousReceipt, {
      entryId: quotationId,
      revision,
      receivedAt,
      ciphertextSha256,
      contentCommitment,
    })
  );
}
