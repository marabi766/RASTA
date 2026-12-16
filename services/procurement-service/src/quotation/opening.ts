import { createHash, createPrivateKey } from 'node:crypto';
import { quotationWithdrawnPayloadSchema } from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import { SealingError, type SealedEnvelope } from '@rasta/sealing';
import { MAX_INVITEES_LIMIT } from '../config/env';
import type { Quotation, Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { criteriaDigest, MAX_CRITERIA } from '../rfq/dto';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { openingFact, openingFactScope, openingFactSelect } from '../rfq/opening-evidence';
import type { RfqChain } from '../rfq/rfq-evidence.client';
import { deadlinePassed } from '../rfq/rfq.state-machine';
import { toCriterionView } from '../rfq/views';
import { confirmsWithdrawal, withdrawalScope } from './withdrawal-evidence';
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
  await tx.$queryRaw`SELECT position FROM rfq_criterion WHERE organization_id=${rfq.organizationId} AND rfq_id=${rfq.id} ORDER BY position FOR SHARE`;
  const { endpoint } = withdrawalScope(rfq.organizationId, rfq.id);
  await tx.$queryRaw`SELECT key FROM idempotency_key WHERE organization_id=${rfq.organizationId} AND endpoint=${endpoint} ORDER BY key FOR SHARE`;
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

/** Withdrawal is terminal and appends no receipt. Match the entire set, including
 * the empty set, against the facts committed with the supplier's status changes. */
async function assertWithdrawals(
  db: ExtendedPrismaClient,
  rfq: Rfq,
  rows: Quotation[],
  keys: RfqKeyProvider,
): Promise<void> {
  const pending = new Map(
    rows.filter((row) => row.status === 'WITHDRAWN').map((row) => [row.id, row]),
  );
  const proofs = await db.idempotencyKey.findMany({
    where: withdrawalScope(rfq.organizationId, rfq.id),
    take: pending.size + 1,
  });
  if (proofs.length !== pending.size) integrityFailure();
  const verified = new Set<string>();
  for (const proof of proofs) {
    const row = pending.get(proof.key);
    if (
      !row?.withdrawnAt ||
      verified.has(row.id) ||
      row.withdrawnAt.getTime() !== row.updatedAt.getTime() ||
      row.withdrawnAt < row.receivedAt ||
      deadlinePassed(rfq.quotationClosingAt, row.withdrawnAt) ||
      !confirmsWithdrawal(keys, proof, {
        organizationId: rfq.organizationId,
        rfqId: rfq.id,
        quotationId: row.id,
        supplierOrganizationId: row.supplierOrganizationId,
        revision: row.revision,
        withdrawnBy: row.updatedBy,
        withdrawnAt: row.withdrawnAt.toISOString(),
      })
    )
      integrityFailure();
    verified.add(row.id);
  }

  // A published subset may already have been purged. Every retained copy
  // must still agree, and no second fact may claim the same withdrawal.
  const scope = openingFactScope(rfq.organizationId, rfq.id, 'QUOTATION_WITHDRAWN');
  const facts = await db.outboxMessage.findMany({
    where: scope,
    take: pending.size + 1,
    select: openingFactSelect,
  });
  for (const record of facts) {
    const event = openingFact(record, scope);
    if (!event) integrityFailure();
    const payload = quotationWithdrawnPayloadSchema.safeParse(event.payload);
    if (!payload.success) integrityFailure();
    const withdrawal = payload.data;
    const row = pending.get(withdrawal.quotationId);
    if (
      !row?.withdrawnAt ||
      event.actorId !== withdrawal.withdrawnBy ||
      event.at.toISOString() !== withdrawal.withdrawnAt ||
      withdrawal.organizationId !== rfq.organizationId ||
      withdrawal.rfqId !== rfq.id ||
      withdrawal.supplierOrganizationId !== row.supplierOrganizationId ||
      withdrawal.revision !== row.revision ||
      withdrawal.withdrawnBy !== row.updatedBy ||
      withdrawal.withdrawnAt !== row.withdrawnAt.toISOString()
    )
      integrityFailure();
    pending.delete(row.id);
  }
}

/** Rebuild the issue-order digest on every read, including locked snapshots and replays. */
async function verifiedCriteriaDigest(db: ExtendedPrismaClient, rfq: Rfq): Promise<string> {
  const criteria = await db.rfqCriterion.findMany({
    where: { organizationId: rfq.organizationId, rfqId: rfq.id },
    orderBy: { position: 'asc' },
    take: MAX_CRITERIA + 1,
  });
  if (
    criteria.length === 0 ||
    criteria.length > MAX_CRITERIA ||
    criteria.length !== rfq.criteriaCount ||
    criteria.some(
      (row, index) =>
        row.organizationId !== rfq.organizationId ||
        row.rfqId !== rfq.id ||
        row.position !== index + 1,
    )
  )
    integrityFailure();
  const digest = criteriaDigest(criteria.map(toCriterionView));
  if (digest !== rfq.criteriaDigest) integrityFailure();
  return digest;
}

/** Bind even withdrawn quotations and the wrapped key to the proposal without releasing either. */
export async function openingSnapshot(
  db: ExtendedPrismaClient,
  rfq: Rfq,
  rows: Quotation[],
  audit: RfqChain,
  keys: RfqKeyProvider,
): Promise<string> {
  if (!rfq.closedAt || !(rfq.quotationClosingAt <= rfq.closedAt)) integrityFailure();
  const digest = await verifiedCriteriaDigest(db, rfq);
  const first = new Map<string, string>();
  const latest = new Map<string, RfqChain['links'][number]>();
  for (const link of audit.links) {
    if (link.revision === 1) first.set(link.quotationId, link.receivedAt);
    latest.set(link.quotationId, link);
  }
  const entries = rows.map((row) => {
    const link = latest.get(row.id);
    if (
      !link ||
      first.get(row.id) !== row.submittedAt.toISOString() ||
      (row.status === 'SUBMITTED' && row.updatedAt.getTime() !== row.receivedAt.getTime()) ||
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
  await assertWithdrawals(db, rfq, rows, keys);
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
        digest,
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
