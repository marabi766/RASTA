import { createHash, createPrivateKey } from 'node:crypto';
import { RastaError } from '@rasta/nest-common';
import { SealingError, type SealedEnvelope } from '@rasta/sealing';
import { MAX_INVITEES_LIMIT } from '../config/env';
import type { Quotation, Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RfqKeyProvider } from '../rfq/key-provider';
import type { RfqChain } from '../rfq/rfq-evidence.client';
import { QUOTATION_SEALING } from './sealing';

export function integrityFailure(): never {
  throw RastaError.businessRule('RFQ receipt verification failed', { reason: 'INTEGRITY' });
}

export async function openingRows(tx: ExtendedPrismaClient, rfq: Rfq): Promise<Quotation[]> {
  const rows = await tx.quotation.findMany({
    where: { organizationId: rfq.organizationId, rfqId: rfq.id },
    orderBy: { id: 'asc' },
    take: MAX_INVITEES_LIMIT + 1,
  });
  if (
    rows.length > MAX_INVITEES_LIMIT ||
    rows.some((row) => row.organizationId !== rfq.organizationId || row.rfqId !== rfq.id)
  )
    integrityFailure();
  return rows;
}

// The same lock order as quotation writes. Their RFQ share lock also fences new inserts.
export async function lockOpeningRows(tx: ExtendedPrismaClient, rfq: Rfq): Promise<void> {
  await tx.$queryRaw`SELECT id FROM quotation WHERE organization_id=${rfq.organizationId} AND rfq_id=${rfq.id} ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT seq FROM quotation_receipt WHERE organization_id=${rfq.organizationId} AND rfq_id=${rfq.id} ORDER BY seq FOR SHARE`;
}

function envelope(row: Quotation): SealedEnvelope {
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

/** Bind even withdrawn quotations and the wrapped key to the proposal without releasing either. */
export function openingSnapshot(rfq: Rfq, rows: Quotation[], audit: RfqChain): string {
  const latest = new Map(audit.links.map((link) => [link.quotationId, link]));
  const entries = rows.map((row) => {
    const link = latest.get(row.id);
    if (
      !link ||
      link.revision !== row.revision ||
      link.receivedAt !== row.receivedAt.toISOString() ||
      row.keyId !== rfq.keyId ||
      link.ciphertextSha256 !== row.ciphertextSha256 ||
      link.contentCommitment !== row.contentCommitment ||
      QUOTATION_SEALING.ciphertextDigest(envelope(row)) !== link.ciphertextSha256 ||
      (row.status === 'WITHDRAWN') !== (row.withdrawnAt !== null) ||
      !['SUBMITTED', 'WITHDRAWN'].includes(row.status)
    )
      integrityFailure();
    latest.delete(row.id);
    return [
      row.id,
      row.supplierOrganizationId,
      row.status,
      row.revision,
      row.sealVersion,
      row.submittedBy,
      row.submittedAt,
      row.updatedBy,
      row.updatedAt,
      row.withdrawnAt,
    ];
  });
  if (latest.size) integrityFailure();
  return createHash('sha256')
    .update(
      JSON.stringify([
        rfq.organizationId,
        rfq.id,
        rfq.version,
        rfq.aggregationId,
        rfq.productId,
        rfq.procurementNature,
        rfq.closedAt,
        rfq.closedBy,
        rfq.updatedAt,
        rfq.keyId,
        rfq.kekId,
        rfq.totalQuantity,
        rfq.criteriaDigest,
        rfq.quotationClosingAt,
        rfq.publicKeyPem,
        rfq.wrapNonce,
        rfq.wrapTag,
        rfq.wrappedPrivateKey,
        audit.head,
        entries,
      ]),
    )
    .digest('hex');
}

/** Only after both grants and the locked snapshot check. Never return plaintext to the command. */
export function verifyEnvelopes(
  keys: RfqKeyProvider,
  rfq: Rfq,
  rows: Quotation[],
  audit: RfqChain,
): void {
  try {
    const receipts = QUOTATION_SEALING.trustedReceiptsOf({
      ...audit,
      scopeId: rfq.id,
      links: audit.links.map((link) => ({ ...link, entryId: link.quotationId })),
    });
    const der = keys.unwrap(
      {
        kekId: rfq.kekId,
        nonce: Buffer.from(rfq.wrapNonce),
        tag: Buffer.from(rfq.wrapTag),
        ciphertext: Buffer.from(rfq.wrappedPrivateKey),
      },
      { rfqId: rfq.id, keyId: rfq.keyId },
    );
    try {
      const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
      for (const row of rows) {
        if (row.status === 'WITHDRAWN') continue;
        QUOTATION_SEALING.open({
          privateKey,
          binding: {
            scopeId: rfq.id,
            entryId: row.id,
            submitterId: row.supplierOrganizationId,
            revision: row.revision,
            keyId: rfq.keyId,
          },
          sealed: envelope(row),
          receipts,
        });
      }
    } finally {
      der.fill(0);
    }
  } catch (error) {
    if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
      throw RastaError.upstreamUnavailable('RFQ key provider');
    integrityFailure();
  }
}
