import { QUOTATION_SEALING } from '../src/quotation/sealing';

/** Synthetic, consecutive revisions at one instant, optionally following another supplier. */
export function receiptLink(
  rfqId: string,
  quotationId: string,
  revision: number,
  receivedAt: Date,
  predecessor?: { seq: number; receipt: string },
  digests = { ciphertextSha256: 'a'.repeat(64), contentCommitment: 'b'.repeat(64) },
): {
  seq: number;
  previousReceipt: string;
  receipt: string;
  ciphertextSha256: string;
  contentCommitment: string;
} {
  const { ciphertextSha256, contentCommitment } = digests;
  const evidence = { ciphertextSha256, contentCommitment };
  const digest = (previous: string, version: number): string =>
    QUOTATION_SEALING.nextReceipt(rfqId, previous, {
      entryId: quotationId,
      revision: version,
      receivedAt,
      ...evidence,
    });
  let previousReceipt = predecessor?.receipt ?? QUOTATION_SEALING.genesisReceipt(rfqId);
  for (let n = 1; n < revision; n++) previousReceipt = digest(previousReceipt, n);
  return {
    ...evidence,
    seq: (predecessor?.seq ?? 0) + revision,
    previousReceipt,
    receipt: digest(previousReceipt, revision),
  };
}
