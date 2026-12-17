import { Injectable } from '@nestjs/common';
import { RastaError, runUnscoped } from '@rasta/nest-common';
import type { SealedEnvelope } from '@rasta/sealing';
import type {
  IdempotencyKey,
  Quotation,
  QuotationReceipt,
  RfqCriterion,
} from '../generated/prisma';
import { MAX_CRITERIA } from '../rfq/dto';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import {
  matchesReceipt,
  QUOTATION_SEALING,
  quotationEnvelope,
  type ReceiptEvidence,
} from './sealing';
import { withdrawalEndpoint } from './withdrawal-evidence';

export class QuotationWindowClosed extends Error {}

type QuotationIdentity = Pick<
  Quotation,
  'id' | 'organizationId' | 'rfqId' | 'supplierOrganizationId'
>;
const INCONSISTENT_IDENTITY = 'Quotation identity is inconsistent';

/** The RFQ as a quotation needs it, share-locked through the caller's own invitation. */
export interface LockedRfqForQuotation {
  id: string;
  /** The buyer: the tenant every quotation row of this RFQ is stored under. */
  organizationId: string;
  status: string;
  issuedAt: Date;
  quotationClosingAt: Date;
  totalQuantity: number;
  criteriaCount: number;
  criteriaDigest: string;
  keyId: string;
  publicKeyPem: string;
}

/** One snapshot of the caller's relationship and, only when allowed, its latest receipt. */
export type ReceiptSnapshot = ReceiptEvidence & {
  organizationId: string;
  invited: boolean;
  issuedAt: Date;
  quotationClosingAt: Date;
  quotationId: string | null;
  status: string | null;
  revision: number | null;
  withdrawnAt: Date | null;
  updatedAt: Date | null;
  updatedBy: string | null;
} & (IdempotencyKey | { key: null });

export interface ReceiptSlot {
  seq: number;
  previousReceipt: string | null;
}

/**
 * Every write of a quotation and its receipt chain (ADR-070 § 4, § 10; plan PR 8).
 *
 * ## Where the tenant guard is crossed, and how
 *
 * A quotation is stored under the **buyer's** organization, and the caller of every method here is
 * the **invited supplier**, another tenant. So each statement is a reasoned `runUnscoped` whose
 * predicate is written out: the RFQ is reached only through an invitation of the organization the
 * token names, and every quotation row through the buyer that invitation names **and** that
 * supplier. Nothing here reads a row the caller's own invitation does not lead to.
 *
 * ## The lock order
 *
 * The RFQ `FOR SHARE` (quotations share it; the close and the cancel take it `FOR UPDATE`, so a
 * quotation and a close queue behind one another), then the supplier's own quotation `FOR UPDATE`,
 * then the chain's advisory lock — the order every quotation command takes.
 */
@Injectable()
export class QuotationRepository {
  /** A related caller can be audited under the buyer. Never select sealed columns, even
   * after closing. Join the permanent completion independently of mutable status so a
   * reverted withdrawal is detectable. A null proof key means no completion exists. */
  async receiptSnapshot(
    tx: ExtendedPrismaClient,
    organizationId: string,
    rfqId: string,
    allowed: boolean,
  ): Promise<ReceiptSnapshot | null> {
    const rows = await tx.$queryRaw<ReceiptSnapshot[]>`
      SELECT r.organization_id AS "organizationId", i.rfq_id IS NOT NULL AS invited,
             r.issued_at AS "issuedAt", r.quotation_closing_at AS "quotationClosingAt",
             q.id AS "quotationId", q.status, q.revision, q.received_at AS "receivedAt",
             q.content_commitment AS "contentCommitment", q.withdrawn_at AS "withdrawnAt",
             q.updated_at AS "updatedAt", q.updated_by AS "updatedBy", link.receipt,
             link.seq, link.previous_receipt AS "previousReceipt", link.ciphertext_sha256 AS "ciphertextSha256",
             proof.key, proof.endpoint, proof.claim_token AS "claimToken",
             proof.request_hash AS "requestHash", proof.state, proof.response_status AS "responseStatus",
             (proof.response_body = 'true'::jsonb) AS "responseBody",
             proof.created_at AS "createdAt", proof.expires_at AS "expiresAt"
        FROM rfq r
        LEFT JOIN rfq_invitation i ON i.organization_id = r.organization_id AND i.rfq_id = r.id
             AND i.supplier_organization_id = ${organizationId} AND i.supplier_organization_id <> r.organization_id
        LEFT JOIN quotation q ON ${allowed} AND q.organization_id = r.organization_id
             AND q.rfq_id = r.id AND q.supplier_organization_id = i.supplier_organization_id
        LEFT JOIN quotation_receipt link ON link.organization_id = q.organization_id
             AND link.rfq_id = q.rfq_id AND link.quotation_id = q.id AND link.revision = q.revision
             AND link.ciphertext_sha256 = q.ciphertext_sha256
             AND link.content_commitment = q.content_commitment AND link.received_at = q.received_at
             AND (link.seq = 1 OR EXISTS (
               SELECT 1 FROM quotation_receipt predecessor
                WHERE predecessor.organization_id = link.organization_id AND predecessor.rfq_id = link.rfq_id
                  AND predecessor.seq = link.seq - 1 AND predecessor.receipt = link.previous_receipt
             ))
        LEFT JOIN idempotency_key proof ON proof.organization_id = q.organization_id
             AND proof.endpoint = ${withdrawalEndpoint(rfqId)} AND proof.key = q.id
       WHERE r.id = ${rfqId} AND (r.organization_id = ${organizationId} OR i.rfq_id IS NOT NULL)`;
    return rows[0] ?? null;
  }

  /**
   * The RFQ `FOR SHARE`, found through the caller organization's invitation — or null: no
   * invitation, no RFQ (404, ADR-070 § 10).
   */
  async lockInvitedRfq(
    tx: ExtendedPrismaClient,
    supplierOrganizationId: string,
    rfqId: string,
  ): Promise<LockedRfqForQuotation | null> {
    type InvitedRfq = LockedRfqForQuotation & { supplierOrganizationId: string };
    const rows = await tx.$queryRaw<InvitedRfq[]>`
      SELECT r.id, r.organization_id AS "organizationId", r.status,
             i.supplier_organization_id AS "supplierOrganizationId",
             r.issued_at AS "issuedAt", r.quotation_closing_at AS "quotationClosingAt", r.total_quantity AS "totalQuantity",
             r.criteria_count AS "criteriaCount", r.criteria_digest AS "criteriaDigest",
             r.key_id AS "keyId", r.public_key_pem AS "publicKeyPem"
        FROM rfq r
        JOIN rfq_invitation i ON i.organization_id = r.organization_id AND i.rfq_id = r.id
       WHERE r.id = ${rfqId} AND i.supplier_organization_id = ${supplierOrganizationId}
         FOR SHARE OF r`;
    if (rows.length === 0) return null;
    const [locked] = rows;
    if (rows.length !== 1 || !locked) throw RastaError.internal(INCONSISTENT_IDENTITY);
    const { supplierOrganizationId: invitedSupplierId, ...rfq } = locked;
    if (rfq.id !== rfqId || invitedSupplierId !== supplierOrganizationId) {
      throw RastaError.internal(INCONSISTENT_IDENTITY);
    }
    return rfq;
  }

  /** Keep the buyer’s issued rows stable through sealing. Read one extra to detect overflow. */
  lockCriteria(tx: ExtendedPrismaClient, rfq: LockedRfqForQuotation): Promise<RfqCriterion[]> {
    return tx.$queryRaw<RfqCriterion[]>`
      SELECT organization_id AS "organizationId", rfq_id AS "rfqId", position, code, label,
             weight_bp AS "weightBp", scoring_method AS "scoringMethod", max_score AS "maxScore"
        FROM rfq_criterion
       WHERE organization_id = ${rfq.organizationId} AND rfq_id = ${rfq.id}
       ORDER BY position ASC LIMIT ${MAX_CRITERIA + 1}
         FOR SHARE`;
  }

  /** The supplier's own quotation on the RFQ, `FOR UPDATE`, or null. */
  async lockOwnQuotation(
    tx: ExtendedPrismaClient,
    rfq: { organizationId: string; id: string },
    supplierOrganizationId: string,
  ): Promise<Quotation | null> {
    const rows = await tx.$queryRaw<QuotationIdentity[]>`
      SELECT id, organization_id AS "organizationId", rfq_id AS "rfqId",
             supplier_organization_id AS "supplierOrganizationId"
        FROM quotation
       WHERE organization_id = ${rfq.organizationId} AND rfq_id = ${rfq.id}
         AND supplier_organization_id = ${supplierOrganizationId}
         FOR UPDATE`;
    // A later read could see a concurrent insert we never locked. Let the unique index arbitrate.
    if (rows.length === 0) return null;
    const [locked] = rows;
    if (
      rows.length !== 1 ||
      !locked ||
      typeof locked.id !== 'string' ||
      !locked.id.trim() ||
      locked.organizationId !== rfq.organizationId ||
      locked.rfqId !== rfq.id ||
      locked.supplierOrganizationId !== supplierOrganizationId
    ) {
      throw RastaError.internal(INCONSISTENT_IDENTITY);
    }

    const own = await this.findOwn(tx, rfq, supplierOrganizationId);
    if (
      !own ||
      own.id !== locked.id ||
      own.organizationId !== locked.organizationId ||
      own.rfqId !== locked.rfqId ||
      own.supplierOrganizationId !== locked.supplierOrganizationId
    ) {
      throw RastaError.internal(INCONSISTENT_IDENTITY);
    }
    return own;
  }

  findOwn(
    tx: ExtendedPrismaClient,
    rfq: { organizationId: string; id: string },
    supplierOrganizationId: string,
  ): Promise<Quotation | null> {
    return runUnscoped(OWN_QUOTATION, () =>
      tx.quotation.findFirst({
        where: { organizationId: rfq.organizationId, rfqId: rfq.id, supplierOrganizationId },
      }),
    );
  }

  /** Recheck the window and the exact invitation under the transaction's RFQ lock. */
  private async guardWrite(
    tx: ExtendedPrismaClient,
    organizationId: string,
    rfqId: string,
    supplierOrganizationId: string,
    at: Date,
    quotationId: string | null,
  ): Promise<void> {
    const rows = await tx.$queryRaw<Omit<QuotationIdentity, 'id'>[]>`
      SELECT r.organization_id AS "organizationId", r.id AS "rfqId",
             i.supplier_organization_id AS "supplierOrganizationId"
        FROM rfq r
        JOIN rfq_invitation i ON i.organization_id = r.organization_id AND i.rfq_id = r.id
       WHERE r.organization_id = ${organizationId} AND r.id = ${rfqId}
         AND i.supplier_organization_id = ${supplierOrganizationId}
         AND r.status = 'PUBLISHED'
         AND r.issued_at <= ${at} AND ${at} < r.quotation_closing_at
         AND (${quotationId}::text IS NULL OR EXISTS (
           SELECT 1 FROM quotation q
            WHERE q.organization_id = r.organization_id AND q.rfq_id = r.id
              AND q.supplier_organization_id = i.supplier_organization_id AND q.id = ${quotationId}
              AND r.issued_at <= q.submitted_at AND q.submitted_at <= q.received_at
              AND (q.revision > 1 OR q.submitted_at = q.received_at)
              AND q.received_at = q.updated_at AND q.received_at <= ${at}
         ))
         FOR SHARE OF r`;
    if (rows.length === 0) throw new QuotationWindowClosed();
    const [invitation] = rows;
    if (
      rows.length !== 1 ||
      !invitation ||
      invitation.organizationId !== organizationId ||
      invitation.rfqId !== rfqId ||
      invitation.supplierOrganizationId !== supplierOrganizationId
    ) {
      throw RastaError.internal(INCONSISTENT_IDENTITY);
    }
  }

  async insert(
    tx: ExtendedPrismaClient,
    input: {
      id: string;
      rfq: LockedRfqForQuotation;
      supplierOrganizationId: string;
      sealed: SealedEnvelope;
      actor: string;
      at: Date;
    },
  ): Promise<void> {
    await this.guardWrite(
      tx,
      input.rfq.organizationId,
      input.rfq.id,
      input.supplierOrganizationId,
      input.at,
      null,
    );
    await runUnscoped(OWN_QUOTATION, () =>
      tx.quotation.create({
        data: {
          id: input.id,
          organizationId: input.rfq.organizationId,
          rfqId: input.rfq.id,
          supplierOrganizationId: input.supplierOrganizationId,
          status: 'SUBMITTED',
          revision: 1,
          ...sealedColumns(input.sealed),
          submittedAt: input.at,
          submittedBy: input.actor,
          receivedAt: input.at,
          updatedAt: input.at,
          updatedBy: input.actor,
        },
      }),
    );
  }

  /** The next revision's seal: compare-and-set on the revision it read; 0 or 1. */
  async reseal(
    tx: ExtendedPrismaClient,
    quotation: Quotation,
    input: { sealed: SealedEnvelope; actor: string; at: Date },
  ): Promise<number> {
    await this.guardWrite(
      tx,
      quotation.organizationId,
      quotation.rfqId,
      quotation.supplierOrganizationId,
      input.at,
      quotation.id,
    );
    const { count } = await runUnscoped(OWN_QUOTATION, () =>
      tx.quotation.updateMany({
        where: {
          organizationId: quotation.organizationId,
          id: quotation.id,
          supplierOrganizationId: quotation.supplierOrganizationId,
          status: 'SUBMITTED',
          rfqId: quotation.rfqId,
          receivedAt: { lte: input.at },
          revision: quotation.revision,
        },
        data: {
          revision: quotation.revision + 1,
          ...sealedColumns(input.sealed),
          receivedAt: input.at,
          updatedAt: input.at,
          updatedBy: input.actor,
        },
      }),
    );
    return count;
  }

  /** SUBMITTED → WITHDRAWN, compare-and-set on the revision it read; 0 or 1. */
  async withdraw(
    tx: ExtendedPrismaClient,
    quotation: Quotation,
    input: { actor: string; at: Date },
  ): Promise<number> {
    await this.guardWrite(
      tx,
      quotation.organizationId,
      quotation.rfqId,
      quotation.supplierOrganizationId,
      input.at,
      quotation.id,
    );
    const { count } = await runUnscoped(OWN_QUOTATION, () =>
      tx.quotation.updateMany({
        where: {
          organizationId: quotation.organizationId,
          id: quotation.id,
          supplierOrganizationId: quotation.supplierOrganizationId,
          status: 'SUBMITTED',
          rfqId: quotation.rfqId,
          receivedAt: { lte: input.at },
          revision: quotation.revision,
        },
        data: {
          status: 'WITHDRAWN',
          withdrawnAt: input.at,
          updatedAt: input.at,
          updatedBy: input.actor,
        },
      }),
    );
    return count;
  }

  // -- the receipt chain ---------------------------------------------------------------------

  /**
   * The next place in the RFQ's chain. A transaction-scoped advisory lock keyed by the RFQ
   * serialises every append. Verify the newest link and its predecessor under that lock,
   * even when both belong to other suppliers. Full-chain verification remains at opening.
   */
  async nextReceiptSlot(
    tx: ExtendedPrismaClient,
    rfq: LockedRfqForQuotation,
  ): Promise<ReceiptSlot> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`quotation_receipt:${rfq.id}`}, 0))`;
    const tail = await runUnscoped(CHAIN, () =>
      tx.quotationReceipt.findMany({
        where: { organizationId: rfq.organizationId, rfqId: rfq.id },
        orderBy: { seq: 'desc' },
        take: RECEIPT_TAIL_LENGTH,
        select: { ...receiptEvidence, quotationId: true, revision: true },
      }),
    );
    const [last, predecessor] = tail;
    if (!last) return { seq: 1, previousReceipt: null };

    // matchesReceipt checks genesis at seq 1. The digest itself does not bind seq.
    const adjacent = predecessor
      ? predecessor.seq === last.seq - 1 && predecessor.receipt === last.previousReceipt
      : last.seq === 1;
    if (
      !adjacent ||
      !tail.every(
        (link) =>
          matchesReceipt(rfq.id, link.quotationId, link.revision, link) &&
          rfq.issuedAt <= link.receivedAt &&
          link.receivedAt < rfq.quotationClosingAt,
      )
    ) {
      throw RastaError.internal('Quotation receipt chain is inconsistent');
    }
    return { seq: last.seq + 1, previousReceipt: last.receipt };
  }

  async insertReceipt(tx: ExtendedPrismaClient, input: QuotationReceipt): Promise<void> {
    // Neither the receipt digest nor the supplier's later read covers eligibleAsOf.
    const saved = await runUnscoped(CHAIN, () =>
      tx.quotationReceipt.create({
        data: {
          ...input,
          receivedAt: new Date(input.receivedAt),
          eligibleAsOf: new Date(input.eligibleAsOf),
        },
      }),
    );
    if (
      !saved ||
      saved.organizationId !== input.organizationId ||
      saved.rfqId !== input.rfqId ||
      saved.quotationId !== input.quotationId ||
      saved.revision !== input.revision ||
      saved.seq !== input.seq ||
      saved.previousReceipt !== input.previousReceipt ||
      saved.ciphertextSha256 !== input.ciphertextSha256 ||
      saved.contentCommitment !== input.contentCommitment ||
      saved.receipt !== input.receipt ||
      !(saved.receivedAt instanceof Date) ||
      saved.receivedAt.getTime() !== input.receivedAt.getTime() ||
      !(saved.eligibleAsOf instanceof Date) ||
      saved.eligibleAsOf.getTime() !== input.eligibleAsOf.getTime()
    ) {
      throw RastaError.internal('Quotation receipt is inconsistent');
    }
  }

  /** Older links are immutable. Use only the buyer and owned quotation from receiptSnapshot. */
  async historicalReceipt(
    tx: ExtendedPrismaClient,
    where: ReceiptKey,
  ): Promise<Pick<QuotationReceipt, keyof ReceiptEvidence> | null> {
    return runUnscoped(
      'the invited supplier’s own quotation was verified by receiptSnapshot under this buyer and RFQ (ADR-070 § 10)',
      () => linkedReceipt(tx, where),
    );
  }

  /** Bind the stored bytes to the receipt before a revision can overwrite them. */
  async receiptOf(tx: ExtendedPrismaClient, quotation: Quotation): Promise<string | null> {
    const digest = QUOTATION_SEALING.ciphertextDigest(quotationEnvelope(quotation));
    if (digest !== quotation.ciphertextSha256) return null;

    const link = await runUnscoped(OWN_QUOTATION, () =>
      linkedReceipt(tx, {
        organizationId: quotation.organizationId,
        rfqId: quotation.rfqId,
        quotationId: quotation.id,
        revision: quotation.revision,
        ciphertextSha256: digest,
        contentCommitment: quotation.contentCommitment,
        receivedAt: quotation.receivedAt,
      }),
    );
    return link && matchesReceipt(quotation.rfqId, quotation.id, quotation.revision, link)
      ? link.receipt
      : null;
  }
}

const RECEIPT_TAIL_LENGTH = 2;
const receiptEvidence = {
  seq: true,
  previousReceipt: true,
  ciphertextSha256: true,
  receivedAt: true,
  contentCommitment: true,
  receipt: true,
} as const;

type ReceiptKey = Pick<QuotationReceipt, 'organizationId' | 'rfqId' | 'quotationId' | 'revision'>;

/** The digest binds the previous receipt but omits seq. As in receiptSnapshot, check adjacency
 * across all suppliers of this buyer's RFQ without reading the preceding quotation's content. */
async function linkedReceipt(
  tx: ExtendedPrismaClient,
  where: ReceiptKey &
    Partial<Pick<QuotationReceipt, 'ciphertextSha256' | 'contentCommitment' | 'receivedAt'>>,
): Promise<Pick<QuotationReceipt, keyof ReceiptEvidence> | null> {
  const link = await tx.quotationReceipt.findFirst({ where, select: receiptEvidence });
  if (!link || link.seq === 1) return link;
  if (!Number.isSafeInteger(link.seq) || link.seq < 1 || !link.previousReceipt) return null;

  const predecessor = await tx.quotationReceipt.findFirst({
    where: {
      organizationId: where.organizationId,
      rfqId: where.rfqId,
      seq: link.seq - 1,
      receipt: link.previousReceipt,
    },
    select: { organizationId: true, rfqId: true, seq: true, receipt: true },
  });
  if (
    !predecessor ||
    predecessor.organizationId !== where.organizationId ||
    predecessor.rfqId !== where.rfqId ||
    predecessor.seq !== link.seq - 1 ||
    predecessor.receipt !== link.previousReceipt
  ) {
    return null;
  }
  return link;
}

const OWN_QUOTATION =
  'an invited supplier acts on its own quotation, stored under the buyer named by its own invitation; the buyer and the supplier the token names are both in the predicate (ADR-070 § 10)';
const CHAIN =
  'a quotation appends one link to its RFQ’s receipt chain, under the buyer named by the supplier’s own invitation, the RFQ share-locked (ADR-066 § 3)';

function sealedColumns(sealed: SealedEnvelope) {
  return {
    sealVersion: sealed.version,
    keyId: sealed.keyId,
    // A copy into a plain `ArrayBuffer`: the client's byte columns do not take a Buffer, whose
    // backing store may be shared.
    nonce: new Uint8Array(sealed.nonce),
    ciphertext: new Uint8Array(sealed.ciphertext),
    tag: new Uint8Array(sealed.tag),
    wrappedContentKey: new Uint8Array(sealed.wrappedContentKey),
    contentCommitment: sealed.contentCommitment,
    ciphertextSha256: sealed.ciphertextSha256,
  };
}
