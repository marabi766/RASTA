import { isUint8Array } from 'node:util/types';
import { Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES, prefixedIdSchema } from '@rasta/contracts';
import { RastaError, currentActor, getContext } from '@rasta/nest-common';
import { SealingError, canonicalize, type SealedEnvelope } from '@rasta/sealing';
import type { Quotation } from '../generated/prisma';
import { ProcurementAccess, type Acting } from '../access/access';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { DatabaseClock } from '../shared/clock';
import type { ReceiptScope } from './receipt-tag';
import type { ClaimFence, RequestHasher } from '../shared/idempotency';
import { isGuardRefusal, isUniqueViolationOf, type UniqueIndex } from '../shared/prisma-errors';
import { ruleRefusal, type ReasonOf } from '../shared/refusal';
import { ENV, RFQ_KEY_PROVIDER, SUPPLIER_STANDING } from '../tokens';
import { QUOTATION_RECEIPT_CHAIN_LIMIT, SERVICE_NAME, type ProcurementEnv } from '../config/env';
import { rfqCommandsTotal } from '../observability/metrics';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { matchesIssuedCriteria } from '../rfq/views';
import { RfqRepository, type RfqRecord } from '../rfq/rfq.repository';
import {
  assertFreshStanding,
  inviteeVerdictOf,
  withStandingAudit,
  type SupplierStandingSource,
} from '../rfq/supplier-standing.client';
import {
  MAX_AMOUNT_MINOR,
  quotationReceiptViewSchema,
  type PutQuotationDto,
  type QuotationContent,
  type QuotationReceiptView,
  type WithdrawQuotationDto,
} from './dto';
import {
  QuotationRepository,
  QuotationWindowClosed,
  type LockedRfqForQuotation,
  type ReceiptSnapshot,
} from './quotation.repository';
import { recordQuotationAccess } from './quotation-access-log';
import { confirmsWithdrawal, recordWithdrawal } from './withdrawal-evidence';
import { matchesReceipt, QUOTATION_SEALING, SHA256_HEX } from './sealing';

type QuotationRefusal = ReasonOf<'quotation'>;

const receiptRfqId = prefixedIdSchema(ID_PREFIX.rfq);
const receiptQuotationId = prefixedIdSchema(ID_PREFIX.quotation);
const replayReceiptSchema = quotationReceiptViewSchema.strip();
const INCONSISTENT_RECEIPT = 'Quotation receipt is inconsistent';
const INCONSISTENT_RFQ_IDENTITY = 'RFQ identity is inconsistent';
type ReplayCommand =
  | { command: 'PUT'; expectedRevision: number | undefined }
  | { command: 'WITHDRAW'; expectedRevision: number };

function sameInstant(value: Date, expected: Date): boolean {
  return value instanceof Date && value.getTime() === expected.getTime();
}

function matchesSeal(row: Quotation, sealed: SealedEnvelope): boolean {
  return (
    row.sealVersion === sealed.version &&
    row.keyId === sealed.keyId &&
    row.contentCommitment === sealed.contentCommitment &&
    row.ciphertextSha256 === sealed.ciphertextSha256 &&
    isUint8Array(row.nonce) &&
    sealed.nonce.equals(row.nonce) &&
    isUint8Array(row.ciphertext) &&
    sealed.ciphertext.equals(row.ciphertext) &&
    isUint8Array(row.tag) &&
    sealed.tag.equals(row.tag) &&
    isUint8Array(row.wrappedContentKey) &&
    sealed.wrappedContentKey.equals(row.wrappedContentKey)
  );
}

function inReceiptWindow(row: ReceiptSnapshot, at: Date | null): at is Date {
  return (
    row.issuedAt instanceof Date &&
    row.quotationClosingAt instanceof Date &&
    at instanceof Date &&
    row.issuedAt <= at &&
    at < row.quotationClosingAt
  );
}

function projectReceipt(
  rfqId: string,
  row: ReceiptSnapshot,
  allowed: boolean,
  supplierOrganizationId: string,
  keys: RfqKeyProvider,
):
  | { outcome: 'READ'; receipt: QuotationReceiptView }
  | { outcome: 'EMPTY' | 'DENIED' | 'INCONSISTENT' } {
  if (!allowed || !row.invited) return { outcome: 'DENIED' };
  if (row.quotationId === null) return { outcome: 'EMPTY' };
  if (
    !inReceiptWindow(row, row.receivedAt) ||
    (row.withdrawnAt !== null &&
      (!inReceiptWindow(row, row.withdrawnAt) || row.withdrawnAt < row.receivedAt))
  )
    return { outcome: 'INCONSISTENT' };
  const parsed = quotationReceiptViewSchema.safeParse({
    rfqId,
    quotationId: row.quotationId,
    status: row.status,
    revision: row.revision,
    receivedAt: row.receivedAt.toISOString(),
    withdrawnAt: row.withdrawnAt?.toISOString() ?? null,
    contentCommitment: row.contentCommitment,
    receipt: row.receipt,
  });
  if (
    !parsed.success ||
    !receiptQuotationId.safeParse(parsed.data.quotationId).success ||
    !matchesReceipt(rfqId, parsed.data.quotationId, parsed.data.revision, row) ||
    (parsed.data.status === 'WITHDRAWN') !== (row.withdrawnAt !== null)
  )
    return { outcome: 'INCONSISTENT' };
  if (row.withdrawnAt !== null) {
    if (
      !row.key ||
      !row.updatedBy ||
      row.updatedAt?.getTime() !== row.withdrawnAt.getTime() ||
      !confirmsWithdrawal(keys, row, {
        organizationId: row.organizationId,
        rfqId,
        quotationId: parsed.data.quotationId,
        supplierOrganizationId,
        revision: parsed.data.revision,
        withdrawnBy: row.updatedBy,
        withdrawnAt: row.withdrawnAt.toISOString(),
      })
    )
      return { outcome: 'INCONSISTENT' };
  } else if (row.key !== null) return { outcome: 'INCONSISTENT' };
  return { outcome: 'READ', receipt: parsed.data };
}

/**
 * Sealed quotations on an issued RFQ: the invited supplier submits one, revises it, withdraws it —
 * before the deadline — and is given its receipt (ADR-070 § 4; ADR-066 § 2-3; plan PR 8).
 *
 * ## Before the transaction: what can be refused without a lock
 *
 * The caller's role is judged before anything is read (an invited supplier's person,
 * `PROCUREMENT_SUPPLIER_ROLES`; never `AUDITOR`, `SYSTEM_ADMIN` or a service). Then the RFQ is
 * found through the caller organization's own invitation — none is 404, like an RFQ that does not
 * exist (ADR-070 § 10), and nothing else is asked. The content is judged against what the RFQ was
 * issued with, which never changes: one answer per criterion, and the amount `unitPriceMinor ×
 * totalQuantity` within 2^63 − 1 (`422 QUOTATION_AMOUNT_OUT_OF_RANGE`) — **before anything is
 * sealed or written** (ADR-070 § 4). Then, for a submission and a revision, the supplier's standing
 * is asked of supplier-service now, outside any transaction, fail closed (503/504 when it cannot
 * say; `eligible_as_of` is its answer's instant, kept with the receipt).
 *
 * ## One transaction, one order
 *
 * The RFQ is locked `FOR SHARE` (the close and the cancel take it `FOR UPDATE`, so a quotation and a
 * close queue behind one another and each order has one outcome), **then** the clock is read — the
 * database's, after the lock — and the half-open deadline judged on it: a quotation at
 * `quotationClosingAt` is refused, a lock wait cannot carry one past it, and an RFQ the sweeper has
 * not closed yet still refuses (the clock is trusted, not the status). The database judges again on
 * its own clock at the write (`ck_quotation_window`); a write it refuses after the service said yes
 * is the same `422 QUOTATION_WINDOW_CLOSED`, not a 500. Then the supplier's own quotation
 * `FOR UPDATE`, its revision (409) before its status (422), the seal, the receipt — the RFQ chain's
 * next link under its advisory lock — the event, and the stored idempotent response, together.
 *
 * ## What is returned and published
 *
 * The receipt and the state, never the content. `QUOTATION_SUBMITTED` / `QUOTATION_REVISED` carry
 * the receipt with its predecessor and the digests, so audit-service holds the chain outside this
 * database (plan PR 7) — never a price, an answer or a note (ADR-066 § 6). Nothing here logs the
 * content or the price either: the only messages are closed refusal codes.
 */
@Injectable()
export class QuotationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: QuotationRepository,
    private readonly rfqs: RfqRepository,
    private readonly access: ProcurementAccess,
    private readonly publisher: EventPublisher,
    private readonly clock: DatabaseClock,
    @Inject(SUPPLIER_STANDING) private readonly standing: SupplierStandingSource,
    @Inject(RFQ_KEY_PROVIDER) private readonly keys: RfqKeyProvider,
    @Inject(ENV) private readonly env: ProcurementEnv,
  ) {}

  /** Only the recorded actions must fall within the RFQ window. Re-authorize the person and invitation
   * on every read. Commit both access records before returning data or raising a refusal. */
  async readOwnReceipt(
    rfqId: string,
  ): Promise<(ReceiptScope & { receipt: QuotationReceiptView }) | null> {
    const { organizationId } = getContext();
    if (!organizationId) throw RastaError.forbidden('An organization is required');
    if (!receiptRfqId.safeParse(rfqId).success) throw RastaError.notFound('Rfq');
    let refusal: RastaError | undefined;
    try {
      this.access.assertQuotationSupplier();
    } catch (error) {
      if (
        !(error instanceof RastaError) ||
        (error.code !== ERROR_CODES.FORBIDDEN && error.code !== ERROR_CODES.INSUFFICIENT_ROLE)
      ) {
        throw error;
      }
      refusal = error;
    }

    const result = await this.prisma.transaction(async (tx) => {
      const row = await this.repository.receiptSnapshot(tx, organizationId, rfqId, !refusal);
      if (!row) return null;
      const isBuyer = row.organizationId === organizationId;
      if (!isBuyer && !row.invited) return null;
      const projection = projectReceipt(
        rfqId,
        row,
        !refusal && !isBuyer,
        organizationId,
        this.keys,
      );
      await recordQuotationAccess(tx, this.publisher, this.keys, {
        organizationId: row.organizationId,
        rfqId,
        at: await this.clock.now(tx),
        outcome: projection.outcome,
        missingRole: refusal?.code === ERROR_CODES.INSUFFICIENT_ROLE,
      });
      return { ...projection, isBuyer, organizationId: row.organizationId };
    });
    // Only the buyer may learn about a missing grant on its own RFQ. A foreign
    // invitation can justify a denial audit, but must never change the response.
    if (result?.isBuyer && refusal?.code === ERROR_CODES.INSUFFICIENT_ROLE) throw refusal;
    if (!result || result.outcome === 'DENIED') throw RastaError.notFound('Rfq', rfqId);
    if (result.outcome === 'EMPTY') return null;
    if (result.outcome !== 'READ') throw RastaError.internal(INCONSISTENT_RECEIPT);
    return {
      receipt: result.receipt,
      organizationId: result.organizationId,
      supplierOrganizationId: organizationId,
    };
  }

  /**
   * The idempotency store's recogniser for this caller's quotation requests — keyed, salted and
   * bound to the organization and the user (`RfqKeyProvider.requestDigest`): the request is the
   * price. Check the role and invitation before even a key conflict can be observed.
   * The write and replay still recheck access after any wait for a claim.
   */
  async requestHasher(rfqId: string): Promise<RequestHasher & ReceiptScope> {
    const acting = this.access.assertQuotationSupplier();
    const requester = {
      organizationId: acting.organizationId,
      userId: currentActor({ requirePlatformUserId: true }).userId,
    };
    const { rfq } = await this.findInvited(acting, rfqId);
    return {
      organizationId: rfq.organizationId,
      supplierOrganizationId: acting.organizationId,
      hash: (body) => {
        try {
          return this.keys.requestDigest(requester, canonicalize(body));
        } catch (error) {
          // No KEK: no RFQ was ever issued here, so none can be quoted on — and never a plain hash.
          if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE') {
            throw RastaError.upstreamUnavailable('rfq-key-provider');
          }
          throw error;
        }
      },
      matches: (stored, body) =>
        this.keys.matchesRequestDigest(stored, requester, canonicalize(body)),
    };
  }

  /** The first seal of the caller organization's quotation, or its next revision. */
  async put(
    rfqId: string,
    dto: PutQuotationDto,
    fence: ClaimFence<QuotationReceiptView>,
  ): Promise<QuotationReceiptView> {
    const supplier = this.access.assertQuotationSupplier();
    const actor = currentActor({ requirePlatformUserId: true }).userId;

    const seen = await this.findInvited(supplier, rfqId);
    if (seen.rfq.status !== 'PUBLISHED') throw refused(rfqId, 'QUOTATION_WINDOW_CLOSED');
    assertSealable(seen, dto.content);
    const revising = dto.expectedRevision !== undefined;
    const view = await withStandingAudit(revising ? 'revise' : 'submit', rfqId, () =>
      this.putAuthorized(rfqId, dto, fence, supplier, actor, seen.rfq),
    );
    rfqCommandsTotal.inc({
      service: SERVICE_NAME,
      command: revising ? 'quotation-revise' : 'quotation-submit',
    });
    return view;
  }

  private async putAuthorized(
    rfqId: string,
    dto: PutQuotationDto,
    fence: ClaimFence<QuotationReceiptView>,
    supplier: Acting,
    actor: string,
    issued: Pick<LockedRfqForQuotation, 'organizationId' | 'criteriaDigest'>,
  ): Promise<QuotationReceiptView> {
    const eligibleAsOf = await this.assertEligible(rfqId, supplier.organizationId);
    const expected = {
      organizationId: issued.organizationId,
      seal: { criteriaDigest: issued.criteriaDigest, content: dto.content },
    };
    return this.inWindow(rfqId, supplier, fence, expected, async (tx, rfq, at, own) => {
      assertFreshStanding(eligibleAsOf, at, this.env);
      let quotationId: string;
      let revision: number;
      if (dto.expectedRevision === undefined) {
        if (own) throw RastaError.alreadyExists('Quotation', rfqId);
        quotationId = newId(ID_PREFIX.quotation);
        revision = 1;
      } else {
        const current = this.assertCurrent(own, rfq, supplier, dto.expectedRevision, at);
        quotationId = current.id;
        revision = current.revision + 1;
        if (revision > this.env.PROCUREMENT_QUOTATION_MAX_REVISIONS) {
          throw refused(rfqId, 'QUOTATION_REVISION_LIMIT');
        }
        // Verify the locked seal before replacing it. The RFQ head may belong to another supplier.
        if (!(await this.repository.receiptOf(tx, current))) {
          throw RastaError.internal(INCONSISTENT_RECEIPT);
        }
      }

      const sealed = this.seal(rfq, dto.content, {
        quotationId,
        supplier: supplier.organizationId,
        revision,
      });
      if (!own) {
        await this.repository.insert(tx, {
          id: quotationId,
          rfq,
          supplierOrganizationId: supplier.organizationId,
          sealed,
          actor,
          at,
        });
      } else if ((await this.repository.reseal(tx, own, { sealed, actor, at })) !== 1) {
        throw RastaError.optimisticLockFailed('Quotation', own.id);
      }

      // Revisions preserve the first submission. Confirm the new seal before extending the chain.
      const saved = await this.repository.findOwn(tx, rfq, supplier.organizationId);
      if (
        !saved ||
        saved.id !== quotationId ||
        saved.organizationId !== rfq.organizationId ||
        saved.rfqId !== rfq.id ||
        saved.supplierOrganizationId !== supplier.organizationId ||
        saved.revision !== revision ||
        saved.status !== 'SUBMITTED' ||
        saved.withdrawnAt !== null ||
        saved.submittedBy !== (own ? own.submittedBy : actor) ||
        !sameInstant(saved.submittedAt, own ? own.submittedAt : at) ||
        saved.updatedBy !== actor ||
        !sameInstant(saved.updatedAt, at) ||
        !sameInstant(saved.receivedAt, at) ||
        !matchesSeal(saved, sealed)
      ) {
        throw RastaError.internal(INCONSISTENT_RECEIPT);
      }

      const link = await this.appendReceipt(tx, rfq, {
        quotationId,
        revision,
        sealed,
        at,
        eligibleAsOf,
      });
      const receipt = await this.ownView(tx, saved);
      if (receipt.receipt !== link.receipt) throw RastaError.internal(INCONSISTENT_RECEIPT);
      await this.publisher.enqueue(tx, {
        eventName: revision === 1 ? 'QUOTATION_SUBMITTED' : 'QUOTATION_REVISED',
        aggregateId: rfq.id,
        organizationId: rfq.organizationId,
        occurredAt: at,
        payload: {
          rfqId: rfq.id,
          quotationId,
          organizationId: rfq.organizationId,
          supplierOrganizationId: supplier.organizationId,
          revision,
          receivedAt: at.toISOString(),
          contentCommitment: sealed.contentCommitment,
          ciphertextSha256: sealed.ciphertextSha256,
          previousReceipt: link.previousReceipt,
          receipt: link.receipt,
          submittedBy: actor,
        },
      });
      return receipt;
    });
  }

  /**
   * SUBMITTED → WITHDRAWN, before the deadline only, judged like a submission. The standing is not
   * asked: a supplier suspended since may still take its quotation back. Final: no second
   * quotation on the same RFQ.
   */
  async withdraw(
    rfqId: string,
    dto: WithdrawQuotationDto,
    fence: ClaimFence<QuotationReceiptView>,
  ): Promise<QuotationReceiptView> {
    const supplier = this.access.assertQuotationSupplier();
    const actor = currentActor({ requirePlatformUserId: true }).userId;
    const seen = await this.findInvited(supplier, rfqId);
    const expected = { organizationId: seen.rfq.organizationId, seal: null };

    const view = await this.inWindow(rfqId, supplier, fence, expected, async (tx, rfq, at, own) => {
      const current = this.assertCurrent(own, rfq, supplier, dto.expectedRevision, at);
      if ((await this.repository.withdraw(tx, current, { actor, at })) !== 1) {
        throw RastaError.optimisticLockFailed('Quotation', current.id);
      }
      // Confirm the write against the locked revision's immutable receipt in this transaction.
      const lockedReceipt = await this.verifiedReceipt(tx, current);
      // Check scope before using the reloaded row to look up its receipt.
      const withdrawn = await this.repository.findOwn(tx, rfq, supplier.organizationId);
      if (
        !withdrawn ||
        withdrawn.id !== current.id ||
        withdrawn.organizationId !== current.organizationId ||
        withdrawn.rfqId !== current.rfqId ||
        withdrawn.supplierOrganizationId !== current.supplierOrganizationId ||
        withdrawn.revision !== current.revision ||
        withdrawn.status !== 'WITHDRAWN' ||
        withdrawn.updatedBy !== actor ||
        withdrawn.updatedAt.getTime() !== at.getTime() ||
        withdrawn.withdrawnAt?.getTime() !== at.getTime() ||
        withdrawn.submittedBy !== current.submittedBy ||
        withdrawn.submittedAt.getTime() !== current.submittedAt.getTime() ||
        withdrawn.receivedAt.getTime() !== current.receivedAt.getTime() ||
        withdrawn.sealVersion !== current.sealVersion ||
        withdrawn.contentCommitment !== current.contentCommitment ||
        withdrawn.ciphertextSha256 !== current.ciphertextSha256
      ) {
        throw RastaError.internal(INCONSISTENT_RECEIPT);
      }
      const receipt = await this.ownView(tx, withdrawn);
      if (receipt.receipt !== lockedReceipt) throw RastaError.internal(INCONSISTENT_RECEIPT);
      await recordWithdrawal(tx, this.publisher, this.keys, {
        rfqId: rfq.id,
        quotationId: current.id,
        organizationId: rfq.organizationId,
        supplierOrganizationId: supplier.organizationId,
        revision: current.revision,
        withdrawnBy: actor,
        withdrawnAt: at.toISOString(),
      });
      return receipt;
    });
    rfqCommandsTotal.inc({ service: SERVICE_NAME, command: 'quotation-withdraw' });
    return view;
  }

  /** Reauthorize on the requested RFQ. A PUT keeps its original SUBMITTED receipt even
   * after a revision or withdrawal. Withdrawal itself never appends a receipt link. */
  async replayReceipt(
    rfqId: string,
    request: ReplayCommand,
    stored: unknown,
  ): Promise<QuotationReceiptView> {
    const supplier = this.access.assertQuotationSupplier();
    if (!receiptRfqId.safeParse(rfqId).success) throw RastaError.notFound('Rfq');
    const row = await this.repository.receiptSnapshot(
      this.prisma.client,
      supplier.organizationId,
      rfqId,
      true,
    );
    if (!row?.invited || !row.quotationId) throw RastaError.notFound('Quotation', rfqId);

    const current = projectReceipt(rfqId, row, true, supplier.organizationId, this.keys);
    const parsed = replayReceiptSchema.safeParse(stored);
    const invalid = () => RastaError.internal(INCONSISTENT_RECEIPT);
    if (current.outcome !== 'READ' || !parsed.success) throw invalid();
    const receipt = parsed.data;
    const withdrawing = request.command === 'WITHDRAW';
    const revision = withdrawing ? request.expectedRevision : (request.expectedRevision ?? 0) + 1;
    if (
      receipt.rfqId !== rfqId ||
      receipt.quotationId !== current.receipt.quotationId ||
      receipt.status !== (withdrawing ? 'WITHDRAWN' : 'SUBMITTED') ||
      receipt.withdrawnAt !== (withdrawing ? current.receipt.withdrawnAt : null) ||
      receipt.revision !== revision ||
      revision < 1 ||
      revision > current.receipt.revision ||
      (withdrawing &&
        (current.receipt.status !== 'WITHDRAWN' ||
          revision !== current.receipt.revision ||
          row.updatedBy !== currentActor({ requirePlatformUserId: true }).userId)) ||
      !SHA256_HEX.test(receipt.receipt) ||
      !SHA256_HEX.test(receipt.contentCommitment)
    )
      throw invalid();

    const link =
      revision === current.receipt.revision
        ? row
        : await this.repository.historicalReceipt(this.prisma.client, {
            organizationId: row.organizationId,
            rfqId,
            quotationId: row.quotationId,
            revision,
          });
    if (
      !link ||
      (revision !== current.receipt.revision &&
        !matchesReceipt(rfqId, row.quotationId, revision, link)) ||
      !inReceiptWindow(row, link.receivedAt) ||
      !row.receivedAt ||
      link.receivedAt > row.receivedAt ||
      receipt.receivedAt !== link.receivedAt.toISOString() ||
      receipt.receipt !== link.receipt ||
      receipt.contentCommitment !== link.contentCommitment
    )
      throw invalid();
    return receipt;
  }

  // -- the steps ---------------------------------------------------------------------------------

  /** The RFQ through the caller organization's own invitation, or 404 (ADR-070 § 10). */
  private async findInvited(supplier: Acting, rfqId: string): Promise<RfqRecord> {
    const record = await this.rfqs.invitedRecord(supplier.organizationId, rfqId);
    if (!record) throw RastaError.notFound('Rfq', rfqId);
    if (record.rfq.id !== rfqId) throw RastaError.internal(INCONSISTENT_RFQ_IDENTITY);
    return record;
  }

  /**
   * One transaction: the claim held, the RFQ share-locked through the invitation, the clock read
   * after all required locks and the half-open deadline judged on it, then `work`. A write the database
   * refuses on its own clock after that is the same 422; a second quotation that raced past
   * `lockOwnQuotation` is the 409 the first one's existence is.
   */
  private async inWindow(
    rfqId: string,
    supplier: Acting,
    fence: ClaimFence<QuotationReceiptView>,
    expected: {
      organizationId: string;
      seal: { criteriaDigest: string; content: QuotationContent } | null;
    },
    work: (
      tx: ExtendedPrismaClient,
      rfq: LockedRfqForQuotation,
      at: Date,
      own: Quotation | null,
    ) => Promise<QuotationReceiptView>,
  ): Promise<QuotationReceiptView> {
    try {
      return await this.prisma.transaction(async (tx) => {
        await fence.hold(tx);
        const rfq = await this.repository.lockInvitedRfq(tx, supplier.organizationId, rfqId);
        if (!rfq) throw RastaError.notFound('Rfq', rfqId);
        if (rfq.id !== rfqId || rfq.organizationId !== expected.organizationId) {
          throw RastaError.internal(INCONSISTENT_RFQ_IDENTITY);
        }
        if (rfq.status !== 'PUBLISHED') throw refused(rfqId, 'QUOTATION_WINDOW_CLOSED');
        const own = await this.repository.lockOwnQuotation(tx, rfq, supplier.organizationId);
        const { seal } = expected;
        if (seal) {
          if (rfq.criteriaDigest !== seal.criteriaDigest) {
            throw RastaError.internal('RFQ criteria are inconsistent');
          }
          const criteria = await this.repository.lockCriteria(tx, rfq);
          assertSealable({ rfq, criteria }, seal.content);
        }
        const at = await this.clock.now(tx);
        if (!(rfq.issuedAt <= at && at < rfq.quotationClosingAt)) {
          throw refused(rfqId, 'QUOTATION_WINDOW_CLOSED');
        }
        return fence.complete(tx, await work(tx, rfq, at, own));
      });
    } catch (error) {
      if (error instanceof QuotationWindowClosed || isGuardRefusal(error, 'ck_quotation_window')) {
        throw refused(rfqId, 'QUOTATION_WINDOW_CLOSED');
      }
      if (isUniqueViolationOf(error, UX_QUOTATION_RFQ_SUPPLIER)) {
        throw RastaError.alreadyExists('Quotation', rfqId);
      }
      throw error;
    }
  }

  /** The caller's own quotation as `expectedRevision` names it: none 404, moved 409, not SUBMITTED 422. */
  private assertCurrent(
    own: Quotation | null,
    rfq: LockedRfqForQuotation,
    supplier: Acting,
    expectedRevision: number,
    at: Date,
  ): Quotation {
    const rfqId = rfq.id;
    if (!own) throw RastaError.notFound('Quotation', rfqId);
    if (own.revision !== expectedRevision)
      throw RastaError.optimisticLockFailed('Quotation', own.id);
    if (
      own.rfqId !== rfqId ||
      own.organizationId !== rfq.organizationId ||
      own.supplierOrganizationId !== supplier.organizationId
    ) {
      throw RastaError.internal('Quotation identity is inconsistent');
    }
    if (own.status !== 'SUBMITTED') throw refused(rfqId, 'QUOTATION_NOT_SUBMITTED');
    if (
      !(
        rfq.issuedAt <= own.submittedAt &&
        own.submittedAt <= own.receivedAt &&
        own.receivedAt <= at
      ) ||
      own.updatedAt.getTime() !== own.receivedAt.getTime() ||
      (own.revision === 1 && own.submittedAt.getTime() !== own.receivedAt.getTime())
    ) {
      throw refused(rfqId, 'QUOTATION_WINDOW_CLOSED');
    }
    return own;
  }

  /**
   * The supplier's standing now, from supplier-service (fail closed): an approved GOODS_SUPPLY
   * qualification and no open suspension. The instant of its answer is kept with the receipt.
   */
  private async assertEligible(rfqId: string, supplierOrganizationId: string): Promise<Date> {
    const standing = await this.standing.fetchStanding(supplierOrganizationId);
    const now = await this.clock.now(this.prisma.client);
    if (inviteeVerdictOf(standing, now, this.env) !== 'ELIGIBLE') {
      throw refused(rfqId, 'SUPPLIER_NOT_ELIGIBLE');
    }
    return new Date(standing.asOf);
  }

  private seal(
    rfq: LockedRfqForQuotation,
    content: QuotationContent,
    entry: { quotationId: string; supplier: string; revision: number },
  ): SealedEnvelope {
    try {
      return QUOTATION_SEALING.seal({
        publicKeyPem: rfq.publicKeyPem,
        binding: {
          scopeId: rfq.id,
          entryId: entry.quotationId,
          submitterId: entry.supplier,
          revision: entry.revision,
          keyId: rfq.keyId,
        },
        content,
      });
    } catch (error) {
      if (error instanceof SealingError && error.code === 'INVALID_CONTENT') {
        throw refused(rfq.id, 'QUOTATION_TOO_LARGE');
      }
      // Never the error itself: what failed to seal is the content.
      throw RastaError.internal('A quotation could not be sealed');
    }
  }

  /**
   * The RFQ chain's next link, under its advisory lock: the receipt is the new head, with its
   * predecessor — the genesis for the first — and the digests (ADR-066 § 3).
   */
  private async appendReceipt(
    tx: ExtendedPrismaClient,
    rfq: LockedRfqForQuotation,
    input: {
      quotationId: string;
      revision: number;
      sealed: SealedEnvelope;
      at: Date;
      eligibleAsOf: Date;
    },
  ): Promise<{ previousReceipt: string; receipt: string }> {
    const slot = await this.repository.nextReceiptSlot(tx, rfq);
    // Past what audit-service returns, the RFQ could never be opened (construction audit F2).
    if (slot.seq > QUOTATION_RECEIPT_CHAIN_LIMIT) throw refused(rfq.id, 'QUOTATION_RECEIPT_LIMIT');
    const previousReceipt = slot.previousReceipt ?? QUOTATION_SEALING.genesisReceipt(rfq.id);
    const link = {
      entryId: input.quotationId,
      revision: input.revision,
      receivedAt: input.at,
      ciphertextSha256: input.sealed.ciphertextSha256,
      contentCommitment: input.sealed.contentCommitment,
    };
    const receipt = QUOTATION_SEALING.nextReceipt(rfq.id, previousReceipt, link);
    await this.repository.insertReceipt(tx, {
      organizationId: rfq.organizationId,
      rfqId: rfq.id,
      seq: slot.seq,
      quotationId: input.quotationId,
      revision: input.revision,
      receivedAt: input.at,
      ciphertextSha256: link.ciphertextSha256,
      contentCommitment: link.contentCommitment,
      previousReceipt,
      receipt,
      eligibleAsOf: input.eligibleAsOf,
    });
    return { previousReceipt, receipt };
  }

  private async verifiedReceipt(tx: ExtendedPrismaClient, quotation: Quotation): Promise<string> {
    const receipt = await this.repository.receiptOf(tx, quotation);
    if (!receipt) {
      throw RastaError.internal(`quotation ${quotation.id} has no receipt for its revision`);
    }
    return receipt;
  }

  /** The supplier's own quotation, read in the transaction that wrote it. */
  private async ownView(tx: ExtendedPrismaClient, own: Quotation): Promise<QuotationReceiptView> {
    const receipt = await this.verifiedReceipt(tx, own);
    return {
      quotationId: own.id,
      rfqId: own.rfqId,
      status: own.status as QuotationReceiptView['status'],
      revision: own.revision,
      receivedAt: own.receivedAt.toISOString(),
      contentCommitment: own.contentCommitment,
      receipt,
      withdrawnAt: own.withdrawnAt?.toISOString() ?? null,
    };
  }
}

/**
 * Check the issued criteria before fetching standing and again under lock before sealing.
 * For valid criteria, every answer names one of its criteria and each criterion is answered (Q-120), and the
 * amount the quotation states — `unitPriceMinor × totalQuantity`, exact in bigint — fits the
 * platform's `bigint` (ADR-070 § 4, § 8). The refusals name a closed code, never a value.
 */
export function assertSealable(
  record: {
    rfq: Pick<
      LockedRfqForQuotation,
      'id' | 'organizationId' | 'criteriaCount' | 'criteriaDigest' | 'totalQuantity'
    >;
    criteria: RfqRecord['criteria'];
  },
  content: QuotationContent,
): void {
  if (!matchesIssuedCriteria(record.rfq, record.criteria)) {
    throw RastaError.internal('RFQ criteria are inconsistent');
  }
  const codes = new Set(record.criteria.map((criterion) => criterion.code));
  const answered = new Set(content.answers.map((answer) => answer.criterionCode));
  if ([...answered].some((code) => !codes.has(code))) {
    throw refused(record.rfq.id, 'UNKNOWN_CRITERION');
  }
  if ([...codes].some((code) => !answered.has(code))) {
    throw refused(record.rfq.id, 'CRITERION_UNANSWERED');
  }
  if (BigInt(content.unitPriceMinor) * BigInt(record.rfq.totalQuantity) > MAX_AMOUNT_MINOR) {
    throw refused(record.rfq.id, 'QUOTATION_AMOUNT_OUT_OF_RANGE');
  }
}

function refused(rfqId: string, code: QuotationRefusal): RastaError {
  return ruleRefusal(`Quotation refused: ${code}`, 'quotation', [code], {
    rfqId,
    correlationId: getContext().correlationId,
  });
}

/** One quotation per invited supplier and RFQ (migration `20261103100000_quotation`). */
const UX_QUOTATION_RFQ_SUPPLIER: UniqueIndex = {
  name: 'ux_quotation_rfq_supplier',
  model: 'Quotation',
  columns: ['organization_id', 'rfq_id', 'supplier_organization_id'],
};
