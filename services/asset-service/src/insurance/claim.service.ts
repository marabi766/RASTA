import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ulid } from 'ulid';
import { z } from 'zod';
import { SUBMIT_CLAIM_ENDPOINT, responseBinding, type ClaimFence } from '../asset/idempotency';
import { RastaError, getContext, getOrganizationId } from '@rasta/nest-common';
import { ID_PREFIXES } from '@rasta/contracts';
import type { AssetRepository } from '../asset/asset.repository';
import type { AssetService } from '../asset/asset.service';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import {
  INSURANCE_EVENTS,
  validateInsurancePayload,
  type InsuranceEventName,
} from '../asset/events';
import { INSURANCE_TOPIC } from '../config/env';
import {
  DEFAULT_CLAIM_ATTACHMENT_POLICY,
  type ClaimAttachmentPolicy,
} from './claim-attachment-policy';
import { CLAIM_STATUSES, submitClaimSchema } from '../asset/dto';
import type { InsuranceService } from './insurance.service';
import type {
  AttachClaimDocumentDto,
  ClaimDocumentView,
  ClaimHistoryEntryView,
  ClaimStatus,
  DecideClaimDto,
  InsuranceClaimDetailView,
  InsuranceClaimView,
  InsurancePolicyView,
  RecordClaimSettlementDto,
  ReviewClaimDto,
  SubmitClaimDto,
} from '../asset/dto';
import { assertClaimTransition } from './claim-lifecycle';
import { negativeAmountRefusal, storedAmountRefusal } from './negative-amount';
import {
  assertMayDecideClaim,
  assertWithinApprovalCeiling,
  mayDecideClaim,
  type ClaimAuthority,
} from './claim-access';

// Never copy the claim narrative or financial data into the key store.
const claimReceiptSchema = z.strictObject({
  id: z.string().min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type ClaimReceipt = z.infer<typeof claimReceiptSchema>;

type ClaimDetail = InsuranceClaimDetailView & {
  coveragePeriod: Pick<InsurancePolicyView, 'validFrom' | 'validTo'>;
  canDecide?: true;
};

function withinTerm(incident: Date, policy: { validFrom: Date; validTo: Date }): boolean {
  return isValidInstant(incident) && policy.validFrom <= incident && incident <= policy.validTo;
}

/**
 * Insurance claims (پرونده خسارت) — the basic claim of docs/17 § 17.2:
 * "ثبت، تاریخچه وضعیت و مجوز سطح Object؛ بدون ادعای اتصال واقعی".
 *
 * This is record-and-track, and it stops exactly where ADR-046 draws the
 * line. Assessment against an insurer, and paying the claim, belong to the
 * target `insurance-service` and to `economic-service` respectively. Nothing
 * here moves money: `SETTLED` records that a settlement happened elsewhere,
 * under a reference, and the event says the same.
 *
 * Every write follows the module's pattern — one transaction holding the row,
 * the outbox event (never a direct publish, AGENTS.md A-08) and the dossier
 * line — and every read goes through the tenant-scoped client, so a claim on
 * another organization's machine does not exist as far as the caller can
 * tell.
 *
 * ## Object-level authorization
 *
 * The asset is looked up first, through the scoped client, and the policy is
 * looked up *under that asset*. A policy id that belongs to a different
 * machine — the caller's or anyone else's — is a 404, never a 422: confirming
 * that a policy exists elsewhere is exactly the disclosure docs/09 forbids.
 */
@Injectable()
export class ClaimService {
  constructor(
    private readonly repository: AssetRepository,
    private readonly assets: AssetService,
    private readonly insurance: Pick<InsuranceService, 'assertInsuranceEnabled'>,
    private readonly authority: ClaimAuthority,
    private readonly attachment: ClaimAttachmentPolicy = DEFAULT_CLAIM_ATTACHMENT_POLICY,
  ) {}

  // =========================================================================
  // Reads
  // =========================================================================

  async listClaims(assetId: string): Promise<InsuranceClaimView[]> {
    const { organizationId } = await this.assertAssetExists(assetId);

    const rows = await this.repository.client.insuranceClaim.findMany({
      where: { assetId, organizationId },
      orderBy: [{ incidentAt: 'desc' }, { id: 'desc' }],
    });

    if (
      rows.some(
        (row) => !row?.id || row.assetId !== assetId || row.organizationId !== organizationId,
      )
    ) {
      throw RastaError.notFound('Asset', assetId);
    }
    return rows.map(toClaimView);
  }

  async getClaim(assetId: string, claimId: string): Promise<ClaimDetail> {
    const { organizationId } = await this.assertAssetExists(assetId);
    const claim = await this.findClaim(assetId, claimId);

    // Renewal records a separate policy. Resolve the incident against the original
    // row even after expiry, without consulting current standing or a fixture receipt.
    const policy = await this.recordedPolicy(
      this.repository.client,
      organizationId,
      assetId,
      claim.policyId,
    );
    if (!policy || policy.status === 'CANCELLED' || !withinTerm(claim.incidentAt, policy)) {
      throw RastaError.notFound('InsuranceClaim', claimId);
    }

    // The dossier already holds every transition; reading it back is cheaper
    // and more honest than a second history table that could drift from it.
    const sources = CLAIM_STATUSES.map((status) => `${claimId}:${status}`);
    const lines = await this.repository.client.assetTimelineEntry.findMany({
      where: { organizationId, assetId, category: 'INSURANCE', sourceEventId: { in: sources } },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
    });
    for (const line of lines) {
      const detail = line?.detail as {
        claimId?: unknown;
        status?: unknown;
        policyId?: unknown;
        incidentAt?: unknown;
      } | null;
      if (
        line?.organizationId !== organizationId ||
        line.assetId !== assetId ||
        line.category !== 'INSURANCE' ||
        detail?.claimId !== claimId ||
        (detail.policyId !== undefined && detail.policyId !== policy.id) ||
        (detail.incidentAt !== undefined &&
          (typeof detail.incidentAt !== 'string' ||
            Date.parse(detail.incidentAt) !== claim.incidentAt.getTime())) ||
        typeof detail.status !== 'string' ||
        line.sourceEventId !== `${claimId}:${detail.status}` ||
        !sources.includes(line.sourceEventId)
      ) {
        throw RastaError.notFound('InsuranceClaim', claimId);
      }
    }

    // Through the tenant-scoped client: the rows are the caller's organization's own.
    // After a transfer the new owner reads the claim without the previous owner's files.
    const scope = { organizationId, assetId, claimId };
    const documents = await this.repository.client.insuranceClaimDocument.findMany({
      where: scope,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    for (const document of documents) assertDocument(document, scope);
    const references = documents.map(toDocumentView);

    return {
      ...toClaimView(claim),
      ...(claim.status === 'UNDER_REVIEW' && mayDecideClaim(this.authority)
        ? { canDecide: true as const }
        : {}),
      coveragePeriod: {
        validFrom: policy.validFrom.toISOString(),
        validTo: policy.validTo.toISOString(),
      },
      history: lines.map(toHistoryEntry),
      documents: references,
      documentSetVersion: documentSetVersion(claim, this.actor(), references),
    };
  }

  // =========================================================================
  // Writes
  // =========================================================================

  async checkSubmissionAccess(assetId: string): Promise<void> {
    const { userId, authType } = getContext();
    if (authType !== 'USER' || !userId) throw RastaError.unauthenticated('Missing claim submitter');
    await this.assertAssetExists(assetId);
  }

  async replaySubmission(
    assetId: string,
    dto: SubmitClaimDto,
    stored: unknown,
    key: string,
    binding?: string,
  ): Promise<ClaimReceipt> {
    // Access may have changed while the key was locked by the first request.
    await this.checkSubmissionAccess(assetId);
    const parsed = claimReceiptSchema.safeParse(stored);
    if (
      !parsed.success ||
      binding !== responseBinding(SUBMIT_CLAIM_ENDPOINT, key, { assetId, ...dto }, parsed.data)
    ) {
      throw RastaError.upstreamUnavailable('asset');
    }
    const row = await this.findClaim(assetId, parsed.data.id);
    if (
      !matchesSubmission(row, dto, this.actor()) ||
      row.createdAt.toISOString() !== parsed.data.createdAt
    ) {
      throw RastaError.upstreamUnavailable('asset');
    }
    return parsed.data;
  }

  // Reconstruct only the original filing, even after review or settlement.
  submissionView(assetId: string, dto: SubmitClaimDto, receipt: ClaimReceipt): InsuranceClaimView {
    return {
      ...receipt,
      assetId,
      policyId: dto.policyId,
      claimNumber: dto.claimNumber ?? null,
      description: dto.description,
      incidentAt: new Date(dto.incidentAt).toISOString(),
      claimedAmountMinor: dto.claimedAmountMinor ? BigInt(dto.claimedAmountMinor).toString() : null,
      submittedBy: this.actor(),
      status: 'SUBMITTED',
      approvedAmountMinor: null,
      decidedAt: null,
      decidedBy: null,
      decisionNotes: null,
      settledAt: null,
      settlementReference: null,
    };
  }

  async submitClaim(
    assetId: string,
    dto: SubmitClaimDto,
    fence?: ClaimFence<ClaimReceipt>,
  ): Promise<InsuranceClaimView> {
    const asset = await this.assertAssetExists(assetId);

    const claimId = `${ID_PREFIXES.insuranceClaim}_${ulid()}`;
    const actor = this.actor();
    const claimedAmountMinor = dto.claimedAmountMinor ? BigInt(dto.claimedAmountMinor) : null;

    const created = await this.repository.transaction(async (tx) => {
      await fence?.hold(tx);
      // Ordered against a concurrent transfer. The transfer refuses while a
      // claim is open, and this lock makes sure it sees one filed a moment
      // before (audit L3-03, L3-08).
      const locked = await this.repository.lockAsset(tx, assetId, asset.organizationId, 'SHARE');
      if (!locked) throw RastaError.notFound('Asset', assetId);

      const policy = await this.recordedPolicy(tx, asset.organizationId, assetId, dto.policyId);
      if (!policy) {
        throw RastaError.notFound('InsurancePolicy', dto.policyId);
      }

      if (policy.status === 'CANCELLED') {
        throw RastaError.businessRule('A claim cannot be filed against a cancelled policy', {
          rule: 'POLICY_CANCELLED',
          policyId: policy.id,
        });
      }

      // A transfer away and back restores the tenant but advances the generation (Q-66).
      if (!this.assets.policyCountsForCurrentOwner(locked.ownershipGeneration, policy)) {
        throw RastaError.businessRule(
          "This policy was recorded under the asset's previous owner, and its coverage does not follow the vehicle",
          { rule: 'POLICY_FROM_PREVIOUS_OWNER', policyId: policy.id },
        );
      }

      // Expired policies still cover incidents within their original term.
      const incidentAt = new Date(dto.incidentAt);
      if (!withinTerm(incidentAt, policy)) {
        throw RastaError.businessRule('The incident falls outside the policy term', {
          rule: 'INCIDENT_OUTSIDE_POLICY_TERM',
          incidentAt: dto.incidentAt,
          validFrom: policy.validFrom.toISOString(),
          validTo: policy.validTo.toISOString(),
        });
      }

      let row;
      try {
        row = await tx.insuranceClaim.create({
          data: {
            id: claimId,
            policyId: policy.id,
            assetId,
            organizationId: asset.organizationId,
            claimNumber: dto.claimNumber ?? null,
            description: dto.description,
            incidentAt,
            claimedAmountMinor,
            status: 'SUBMITTED',
            createdBy: actor,
            updatedBy: actor,
          },
        });
      } catch (error) {
        // A negative claimed amount (L7-36): the API's 400, not a 500.
        throw negativeAmountRefusal(error) ?? error;
      }
      assertClaim(row, assetId, claimId);
      // Only a fresh filing must be pristine. A replay may follow a valid decision or settlement.
      if (
        !matchesSubmission(row, dto, actor) ||
        row.updatedBy !== actor ||
        row.status !== 'SUBMITTED' ||
        row.approvedAmountMinor !== null ||
        row.decidedAt !== null ||
        row.decidedBy !== null ||
        row.decisionNotes !== null ||
        row.settledAt !== null ||
        row.settlementReference !== null ||
        !isValidInstant(row.createdAt) ||
        !isValidInstant(row.updatedAt)
      ) {
        throw RastaError.internal('Insurance claim submission could not be verified');
      }

      await this.enqueue(
        tx,
        claimId,
        asset.organizationId,
        INSURANCE_EVENTS.INSURANCE_CLAIM_OPENED,
        {
          assetId,
          organizationId: asset.organizationId,
          claimId,
          policyId: policy.id,
          incidentAt: incidentAt.toISOString(),
          claimedAmountMinor: claimedAmountMinor?.toString() ?? null,
        },
      );

      await this.appendClaimLine(tx, {
        assetId,
        organizationId: asset.organizationId,
        claimId,
        status: 'SUBMITTED',
        eventName: INSURANCE_EVENTS.INSURANCE_CLAIM_OPENED,
        title: 'اعلام خسارت',
        description: dto.description,
        amountMinor: claimedAmountMinor,
        actor,
        notes: null,
        detail: {
          policyId: policy.id,
          claimNumber: dto.claimNumber ?? null,
          incidentAt: dto.incidentAt,
        },
      });

      await fence?.complete(tx, {
        id: row.id,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
      });
      return row;
    });

    return toClaimView(created);
  }

  /**
   * Attaches a document document-service holds to the claim (docs/24 Q-128).
   *
   * Who owns the document is document-service's to say, never the client's: it
   * is asked, over the authenticated internal REST call, with a token signed for
   * the organization that owns the machine (the asset-document rule). A document
   * of another organization, one that does not exist, one deleted, and one
   * registered for a different machine answer the same `404 Document`, so the
   * answer is no oracle for another tenant's ids; an outage is the upstream
   * error and nothing is attached.
   *
   * Temporary rules (Q-128), from the injected {@link ClaimAttachmentPolicy}:
   * only a claim in a status the policy names takes documents (default
   * SUBMITTED, UNDER_REVIEW); at most `maxDocuments` per claim (default 20); a
   * reference is never removed. Attaching the same document again answers the
   * existing reference and writes nothing — and asks document-service nothing —
   * so a retry needs no Idempotency-Key.
   *
   * ## The residual window
   *
   * document-service is asked before the commit, and nothing holds its row
   * across it: a document deleted in between is attached anyway. That is not
   * prevented; it is made visible and self-healing. document-service's
   * `DOCUMENT_DELETED` event marks the reference `DOCUMENT_REMOVED`
   * ({@link markDocumentRemoved}), whichever side of the commit it lands on.
   */
  async attachDocument(
    assetId: string,
    claimId: string,
    dto: AttachClaimDocumentDto,
  ): Promise<ClaimDocumentView> {
    const asset = await this.assertAssetExists(assetId);
    await this.findClaim(assetId, claimId);

    // A reference this organization already holds is answered as stored, with no
    // call out: a retry of an attach whose response was lost must not depend on
    // document-service being up, or on the file still existing (review #304 r1).
    // Read through the tenant-scoped client, after the asset and claim checks.
    const scope = { organizationId: asset.organizationId, assetId, claimId };
    const where = { ...scope, documentId: dto.documentId };
    const held = await this.repository.client.insuranceClaimDocument.findFirst({ where });
    if (held) {
      assertDocument(held, where);
      return toDocumentView(held);
    }

    // Only a new attachment is validated remotely. Outside the transaction: a
    // network call holds no lock.
    await this.assets.assertDocumentIsTheirs(asset.organizationId, assetId, dto.documentId);

    const actor = this.actor();
    const refId = `CLD_${ulid()}`;

    return this.repository.transaction(async (tx) => {
      const claim = await this.lockClaim(tx, assetId, claimId);

      const existing = await tx.insuranceClaimDocument.findFirst({ where });
      if (existing) {
        assertDocument(existing, where);
        return toDocumentView(existing);
      }

      if (!this.attachment.statusesAllowingAttach.includes(claim.status)) {
        throw RastaError.businessRule('Documents cannot be attached to a claim in this status', {
          rule: 'CLAIM_NOT_OPEN_FOR_DOCUMENTS',
          status: claim.status,
        });
      }
      const count = await tx.insuranceClaimDocument.count({ where: scope });
      if (count >= this.attachment.maxDocuments) {
        throw RastaError.businessRule('The claim already holds the most documents it takes', {
          rule: 'CLAIM_DOCUMENT_LIMIT',
          limit: this.attachment.maxDocuments,
        });
      }

      const row = await tx.insuranceClaimDocument.create({
        data: {
          id: refId,
          ...where,
          createdBy: actor,
        },
      });
      assertDocument(row, where);

      await this.enqueue(
        tx,
        claimId,
        asset.organizationId,
        INSURANCE_EVENTS.INSURANCE_CLAIM_DOCUMENT_ATTACHED,
        {
          assetId,
          organizationId: asset.organizationId,
          claimId,
          documentId: dto.documentId,
          attachedBy: actor,
        },
      );

      // Attachments have their own source id, separate from status history.
      await this.assets.appendTimeline(tx, {
        assetId,
        organizationId: asset.organizationId,
        eventName: INSURANCE_EVENTS.INSURANCE_CLAIM_DOCUMENT_ATTACHED,
        sourceEventId: refId,
        category: 'DOCUMENT',
        title: 'افزودن مدرک به پرونده خسارت',
        detail: { claimId, actor },
        occurredAt: new Date(),
      });

      return toDocumentView(row);
    });
  }

  async startReview(
    assetId: string,
    claimId: string,
    dto: ReviewClaimDto,
  ): Promise<InsuranceClaimView> {
    const asset = await this.assertAssetExists(assetId);
    const actor = this.actor();

    const updated = await this.repository.transaction(async (tx) => {
      const row = await this.transition(
        tx,
        assetId,
        claimId,
        'UNDER_REVIEW',
        { updatedBy: actor },
        dto.documentSetVersion,
      );

      await this.enqueue(
        tx,
        claimId,
        asset.organizationId,
        INSURANCE_EVENTS.INSURANCE_CLAIM_REVIEW_STARTED,
        {
          assetId,
          organizationId: asset.organizationId,
          claimId,
          policyId: row.policyId,
          reviewedBy: actor,
        },
      );

      await this.appendClaimLine(tx, {
        assetId,
        organizationId: asset.organizationId,
        claimId,
        status: 'UNDER_REVIEW',
        eventName: INSURANCE_EVENTS.INSURANCE_CLAIM_REVIEW_STARTED,
        title: 'شروع بررسی خسارت',
        description: dto.notes,
        actor,
        notes: dto.notes ?? null,
      });

      return row;
    });

    return toClaimView(updated);
  }

  async decide(assetId: string, claimId: string, dto: DecideClaimDto): Promise<InsuranceClaimView> {
    // Authority first, before any row is read: a caller who may not decide
    // learns nothing about the claim from the shape of the refusal.
    assertMayDecideClaim(this.authority);

    const asset = await this.assertAssetExists(assetId);
    const actor = this.actor();
    const decidedAt = new Date();
    const approvedAmountMinor =
      dto.decision === 'APPROVED' && dto.approvedAmountMinor
        ? BigInt(dto.approvedAmountMinor)
        : null;

    if (dto.decision === 'APPROVED') {
      assertWithinApprovalCeiling(this.authority, approvedAmountMinor);
    }

    const updated = await this.repository.transaction(async (tx) => {
      const row = await this.transition(
        tx,
        assetId,
        claimId,
        dto.decision,
        {
          decidedAt,
          decidedBy: actor,
          decisionNotes: dto.notes ?? null,
          approvedAmountMinor,
          updatedBy: actor,
        },
        dto.documentSetVersion,
      );

      await this.enqueue(
        tx,
        claimId,
        asset.organizationId,
        INSURANCE_EVENTS.INSURANCE_CLAIM_DECIDED,
        {
          assetId,
          organizationId: asset.organizationId,
          claimId,
          policyId: row.policyId,
          decision: dto.decision,
          approvedAmountMinor: approvedAmountMinor?.toString() ?? null,
          decidedBy: actor,
          decidedAt: decidedAt.toISOString(),
          notes: dto.notes ?? null,
        },
      );

      await this.appendClaimLine(tx, {
        assetId,
        organizationId: asset.organizationId,
        claimId,
        status: dto.decision,
        eventName: INSURANCE_EVENTS.INSURANCE_CLAIM_DECIDED,
        title: dto.decision === 'APPROVED' ? 'تأیید خسارت' : 'رد خسارت',
        description: dto.notes,
        amountMinor: approvedAmountMinor,
        actor,
        notes: dto.notes ?? null,
        occurredAt: decidedAt,
      });

      return row;
    });

    return toClaimView(updated);
  }

  async recordSettlement(
    assetId: string,
    claimId: string,
    dto: RecordClaimSettlementDto,
  ): Promise<InsuranceClaimView> {
    // Recording a settlement is a financial statement about the claim, so it
    // sits behind the same authority as the decision it follows.
    assertMayDecideClaim(this.authority);

    const asset = await this.assertAssetExists(assetId);
    const actor = this.actor();
    const settledAt = dto.settledAt ? new Date(dto.settledAt) : new Date();

    const updated = await this.repository.transaction(async (tx) => {
      const row = await this.transition(tx, assetId, claimId, 'SETTLED', {
        settledAt,
        settlementReference: dto.settlementReference ?? null,
        updatedBy: actor,
      });

      await this.enqueue(
        tx,
        claimId,
        asset.organizationId,
        INSURANCE_EVENTS.INSURANCE_CLAIM_SETTLEMENT_RECORDED,
        {
          assetId,
          organizationId: asset.organizationId,
          claimId,
          policyId: row.policyId,
          approvedAmountMinor: row.approvedAmountMinor?.toString() ?? null,
          settledAt: settledAt.toISOString(),
          settlementReference: dto.settlementReference ?? null,
          recordedBy: actor,
        },
      );

      await this.appendClaimLine(tx, {
        assetId,
        organizationId: asset.organizationId,
        claimId,
        status: 'SETTLED',
        eventName: INSURANCE_EVENTS.INSURANCE_CLAIM_SETTLEMENT_RECORDED,
        title: 'ثبت تسویه خسارت',
        description: dto.settlementReference ? `مرجع تسویه: ${dto.settlementReference}` : dto.notes,
        amountMinor: row.approvedAmountMinor,
        actor,
        notes: dto.notes ?? null,
        detail: { settlementReference: dto.settlementReference ?? null },
        occurredAt: settledAt,
      });

      return row;
    });

    return toClaimView(updated);
  }

  // =========================================================================

  // All attachments and reviews take the same locks in the same order. The
  // claim lock also serialises an insertion into a previously empty set.
  private async lockClaim(
    tx: ExtendedPrismaClient,
    assetId: string,
    claimId: string,
  ): Promise<ClaimRow> {
    const organizationId = getOrganizationId();
    const asset = await this.repository.lockAsset(tx, assetId, organizationId, 'SHARE');
    if (!asset) throw RastaError.notFound('Asset', assetId);
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM insurance_claim WHERE id = ${claimId}
        AND asset_id = ${assetId} AND organization_id = ${organizationId} FOR UPDATE`;
    if (locked?.id !== claimId) throw RastaError.notFound('InsuranceClaim', claimId);
    return this.findClaim(assetId, claimId, tx);
  }

  private async assertReviewedDocuments(
    tx: ExtendedPrismaClient,
    claim: ClaimRow,
    to: ClaimStatus,
    expected: string | undefined,
  ): Promise<void> {
    const { organizationId, assetId, id: claimId } = claim;
    // The removal consumer updates the references directly. Lock them after
    // the claim, in the same order as getClaim, until the transition commits.
    const rows = await tx.$queryRaw<ClaimDocumentRow[]>`
      SELECT id, organization_id AS "organizationId", asset_id AS "assetId",
             claim_id AS "claimId", document_id AS "documentId", created_by AS "createdBy",
             created_at AS "createdAt", document_removed_at AS "documentRemovedAt"
      FROM insurance_claim_document
      WHERE organization_id = ${organizationId} AND asset_id = ${assetId} AND claim_id = ${claimId}
      ORDER BY created_at ASC, id ASC FOR SHARE`;
    for (const row of rows) assertDocument(row, { organizationId, assetId, claimId });

    // An omitted legacy precondition means exactly zero references, including
    // tombstones. A supplied version must match even when the last row is gone.
    if (
      expected === undefined
        ? rows.length !== 0
        : expected !== documentSetVersion(claim, this.actor(), rows.map(toDocumentView))
    ) {
      throw RastaError.optimisticLockFailed('InsuranceClaim', claimId);
    }

    // A replacement cannot restore removed evidence. The reviewer can still
    // reject the claim against the current set, including its removal history.
    if (to === 'APPROVED' && rows.some((row) => row.documentRemovedAt !== null)) {
      throw RastaError.invalidStateTransition(
        'InsuranceClaim',
        claim.status,
        to,
        'A claim with a removed document cannot be approved',
      );
    }
  }

  /**
   * Moves the claim to `to` only if it is still in a state that allows it.
   *
   * The guard is the `status` predicate in the UPDATE, not a read followed by
   * a write: two reviewers deciding the same claim at once would otherwise
   * both read UNDER_REVIEW and both succeed, and the second decision would
   * silently overwrite the first. With the predicate, exactly one wins and
   * the other is told the claim has moved on.
   */
  private async transition(
    tx: ExtendedPrismaClient,
    assetId: string,
    claimId: string,
    to: ClaimStatus,
    data: ClaimTransitionData,
    reviewedVersion?: string,
  ): Promise<ClaimRow> {
    const current =
      to === 'SETTLED'
        ? await this.findClaim(assetId, claimId, tx)
        : await this.lockClaim(tx, assetId, claimId);

    assertClaimTransition(current.status, to);
    if (to !== 'SETTLED') await this.assertReviewedDocuments(tx, current, to, reviewedVersion);
    const expected = { ...current, ...data, status: to };

    let result;
    try {
      result = await tx.insuranceClaim.updateMany({
        where: {
          id: claimId,
          assetId,
          organizationId: current.organizationId,
          policyId: current.policyId,
          claimedAmountMinor: current.claimedAmountMinor,
          approvedAmountMinor: current.approvedAmountMinor,
          status: current.status,
        },
        data: { ...data, status: to },
      });
    } catch (error) {
      // A negative amount (L7-36). The approved amount this update writes gets
      // the API's 400; one the claim already held — the database checks the
      // whole row on every UPDATE — gets a closed 422 that names no amount the
      // caller did not send (#222 r1). Never a 500.
      throw storedAmountRefusal(error, data, { type: 'InsuranceClaim', id: claimId }) ?? error;
    }

    if (result.count !== 1) {
      // Lost the race. Re-read so the error names the state that actually won.
      const moved = await this.findClaim(assetId, claimId, tx);
      throw RastaError.invalidStateTransition(
        'InsuranceClaim',
        moved.status,
        to,
        'The claim was changed by another request; reload and retry',
      );
    }

    const persisted = await this.findClaim(assetId, claimId, tx);
    assertPersistedTransition(persisted, expected);
    return persisted;
  }

  private enqueue(
    tx: ExtendedPrismaClient,
    claimId: string,
    organizationId: string,
    eventName: InsuranceEventName,
    payload: Record<string, unknown>,
  ): Promise<string> {
    return this.repository.enqueueEvent(tx, {
      aggregateType: 'InsuranceClaim',
      aggregateId: claimId,
      eventName,
      topic: INSURANCE_TOPIC,
      organizationId,
      payload: validateInsurancePayload(eventName, payload),
    });
  }

  /**
   * One dossier line per status the claim reaches.
   *
   * `sourceEventId` is `<claimId>:<status>`. The lifecycle is a DAG, so a
   * claim reaches each status at most once and the unique index makes a
   * replay of the same transition a no-op rather than a duplicate line — and
   * the prefix is what `getClaim` reads the history back by.
   */
  private appendClaimLine(
    tx: ExtendedPrismaClient,
    line: {
      assetId: string;
      organizationId: string;
      claimId: string;
      status: ClaimStatus;
      eventName: InsuranceEventName;
      title: string;
      description?: string;
      amountMinor?: bigint | null;
      actor: string;
      notes: string | null;
      detail?: Record<string, unknown>;
      occurredAt?: Date;
    },
  ): Promise<void> {
    return this.assets.appendTimeline(tx, {
      assetId: line.assetId,
      organizationId: line.organizationId,
      eventName: line.eventName,
      sourceEventId: `${line.claimId}:${line.status}`,
      category: 'INSURANCE',
      title: line.title,
      description: line.description,
      amountMinor: line.amountMinor ?? null,
      detail: {
        claimId: line.claimId,
        status: line.status,
        actor: line.actor,
        notes: line.notes,
        ...(line.detail ?? {}),
      },
      occurredAt: line.occurredAt ?? new Date(),
    });
  }

  private actor(): string {
    return getContext().userId ?? 'SYSTEM';
  }

  private async recordedPolicy(
    client: ExtendedPrismaClient,
    organizationId: string,
    assetId: string,
    id: string,
  ) {
    if (!submitClaimSchema.shape.policyId.safeParse(id).success) return null;
    const policy = await client.insurancePolicy.findFirst({
      where: { id, assetId, organizationId, deletedAt: null },
      select: {
        id: true,
        assetId: true,
        organizationId: true,
        deletedAt: true,
        status: true,
        validFrom: true,
        validTo: true,
        coverage: true,
        ownershipGeneration: true,
      },
    });
    if (
      policy?.id !== id ||
      policy.assetId !== assetId ||
      policy.organizationId !== organizationId ||
      policy.deletedAt !== null ||
      !['ACTIVE', 'EXPIRED', 'CANCELLED'].includes(policy.status) ||
      !isValidInstant(policy.validFrom) ||
      !isValidInstant(policy.validTo) ||
      policy.validFrom >= policy.validTo
    )
      return null;
    return policy;
  }

  private async findClaim(
    assetId: string,
    claimId: string,
    client = this.repository.client,
  ): Promise<ClaimRow> {
    const claim = await client.insuranceClaim.findFirst({
      where: { id: claimId, assetId, organizationId: getOrganizationId() },
    });
    assertClaim(claim, assetId, claimId);
    return claim;
  }

  private async assertAssetExists(assetId: string) {
    this.insurance.assertInsuranceEnabled();
    const asset = await this.repository.findById(assetId);
    if (
      asset?.id !== assetId ||
      asset.organizationId !== getOrganizationId() ||
      asset.deletedAt !== null
    ) {
      throw RastaError.notFound('Asset', assetId);
    }
    return asset;
  }
}

function matchesSubmission(row: ClaimRow, dto: SubmitClaimDto, actor: string): boolean {
  return (
    row.createdBy === actor &&
    row.policyId === dto.policyId &&
    row.claimNumber === (dto.claimNumber ?? null) &&
    row.description === dto.description &&
    sameInstant(row.incidentAt, new Date(dto.incidentAt)) &&
    row.claimedAmountMinor === (dto.claimedAmountMinor ? BigInt(dto.claimedAmountMinor) : null)
  );
}

function assertClaim(
  row: ClaimRow | null,
  assetId: string,
  claimId: string,
): asserts row is ClaimRow {
  if (
    row?.id !== claimId ||
    row.assetId !== assetId ||
    row.organizationId !== getOrganizationId()
  ) {
    throw RastaError.notFound('InsuranceClaim', claimId);
  }
}

interface DocumentScope {
  organizationId: string;
  assetId: string;
  claimId: string;
  documentId?: string;
}

function assertDocument(row: DocumentScope, scope: DocumentScope): void {
  if (
    row?.organizationId !== scope.organizationId ||
    row.assetId !== scope.assetId ||
    row.claimId !== scope.claimId ||
    !row.documentId ||
    (scope.documentId !== undefined && row.documentId !== scope.documentId)
  ) {
    throw RastaError.notFound('InsuranceClaim', scope.claimId);
  }
}

interface ClaimRow {
  organizationId: string;
  id: string;
  assetId: string;
  policyId: string;
  claimNumber: string | null;
  description: string;
  incidentAt: Date;
  claimedAmountMinor: bigint | null;
  approvedAmountMinor: bigint | null;
  status: ClaimStatus;
  decidedAt: Date | null;
  decidedBy: string | null;
  decisionNotes: string | null;
  settledAt: Date | null;
  settlementReference: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
}

type ClaimTransitionData = Pick<ClaimRow, 'updatedBy'> &
  Partial<
    Pick<
      ClaimRow,
      | 'decidedAt'
      | 'decidedBy'
      | 'decisionNotes'
      | 'approvedAmountMinor'
      | 'settledAt'
      | 'settlementReference'
    >
  >;

function isValidInstant(value: Date): boolean {
  return value instanceof Date && Number.isFinite(value.getTime());
}

function sameInstant(actual: Date | null, expected: Date | null): boolean {
  if (expected === null) return actual === null;
  return actual instanceof Date && actual.getTime() === expected.getTime();
}

// findClaim already checks tenant, asset and claim. Only updatedAt is assigned
// by Prisma. Verify the rest before the transaction can publish either projection.
function assertPersistedTransition(row: ClaimRow, expected: ClaimRow): void {
  if (
    row.policyId !== expected.policyId ||
    row.status !== expected.status ||
    row.claimNumber !== expected.claimNumber ||
    row.description !== expected.description ||
    !sameInstant(row.incidentAt, expected.incidentAt) ||
    row.claimedAmountMinor !== expected.claimedAmountMinor ||
    row.approvedAmountMinor !== expected.approvedAmountMinor ||
    !sameInstant(row.decidedAt, expected.decidedAt) ||
    row.decidedBy !== expected.decidedBy ||
    row.decisionNotes !== expected.decisionNotes ||
    !sameInstant(row.settledAt, expected.settledAt) ||
    row.settlementReference !== expected.settlementReference ||
    row.createdBy !== expected.createdBy ||
    !sameInstant(row.createdAt, expected.createdAt) ||
    row.updatedBy !== expected.updatedBy ||
    !isValidInstant(row.updatedAt)
  ) {
    throw RastaError.internal('Insurance claim transition could not be verified');
  }
}

function toClaimView(claim: ClaimRow): InsuranceClaimView {
  return {
    id: claim.id,
    assetId: claim.assetId,
    policyId: claim.policyId,
    claimNumber: claim.claimNumber,
    description: claim.description,
    incidentAt: claim.incidentAt.toISOString(),
    // Strings on the wire so large rial amounts survive JSON (ADR-022).
    claimedAmountMinor: claim.claimedAmountMinor?.toString() ?? null,
    approvedAmountMinor: claim.approvedAmountMinor?.toString() ?? null,
    status: claim.status,
    decidedAt: claim.decidedAt?.toISOString() ?? null,
    decidedBy: claim.decidedBy,
    decisionNotes: claim.decisionNotes,
    settledAt: claim.settledAt?.toISOString() ?? null,
    settlementReference: claim.settlementReference,
    submittedBy: claim.createdBy,
    createdAt: claim.createdAt.toISOString(),
    updatedAt: claim.updatedAt.toISOString(),
  };
}

function documentSetVersion(
  claim: ClaimRow,
  actor: string,
  references: readonly ClaimDocumentView[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'claim-documents-v1',
        claim.organizationId,
        claim.assetId,
        claim.id,
        claim.status,
        claim.updatedAt.toISOString(),
        actor,
        references,
      ]),
    )
    .digest('base64url');
}

interface ClaimDocumentRow extends DocumentScope {
  id: string;
  documentId: string;
  createdBy: string;
  createdAt: Date;
  documentRemovedAt: Date | null;
}

function toDocumentView(row: ClaimDocumentRow): ClaimDocumentView {
  return {
    id: row.id,
    documentId: row.documentId,
    attachedBy: row.createdBy,
    attachedAt: row.createdAt.toISOString(),
    state: row.documentRemovedAt ? 'DOCUMENT_REMOVED' : 'ATTACHED',
    documentRemovedAt: row.documentRemovedAt?.toISOString() ?? null,
  };
}

function toHistoryEntry(line: { detail: unknown; occurredAt: Date }): ClaimHistoryEntryView {
  const detail = (line.detail ?? {}) as { status?: unknown; actor?: unknown; notes?: unknown };
  return {
    status: typeof detail.status === 'string' ? detail.status : 'UNKNOWN',
    occurredAt: line.occurredAt.toISOString(),
    actor: typeof detail.actor === 'string' ? detail.actor : null,
    notes: typeof detail.notes === 'string' ? detail.notes : null,
  };
}
