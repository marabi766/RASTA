import { Inject, Injectable } from '@nestjs/common';
import { RastaError, currentActor, getContext } from '@rasta/nest-common';
import type { CursorPage } from '@rasta/contracts';
import { PrismaService } from '../prisma/prisma.service';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import {
  assertActingAsSupplier,
  assertCanDecideAbout,
  assertCanReviewQualifications,
  mayReadReviewerNote,
  type SupplierOwnership,
} from '../access/access';
import { isUniqueViolation } from '../shared/prisma-errors';
import { transactionNow } from '../shared/clock';
import { SupplierRepository, type ReviewQueueFilter } from './supplier.repository';
import { page, requireActor } from './supplier.service';
import {
  assertNoBlockingQualification,
  assertQualificationTransition,
  isCurrentlyQualified,
  type QualificationStateName,
} from './qualification.state-machine';
import { SUPPLIER_STATUSES } from './suspension.state-machine';
import { toQualificationView, type QualificationRow } from './views';
import type {
  ApproveQualificationDto,
  QualificationDecisionLookupDto,
  QualificationDecisionReceipt,
  QualificationLookupDto,
  QualificationReceipt,
  QualificationView,
  RejectQualificationDto,
  ReviewQueueQuery,
  SubmitQualificationDto,
} from './dto';
import {
  qualificationDecisionsTotal,
  qualificationsSubmittedTotal,
} from '../observability/metrics';
import { SERVICE_NAME, type SupplierEnv } from '../config/env';
import { assertSuppliersEnabled } from '../config/province-profile';
import { ENV } from '../tokens';

/**
 * SubmitQualification, ApproveQualification, RejectQualification, and the
 * reviewer's queue.
 *
 * ## The separation this class exists to preserve
 *
 * Submitting and deciding are two authorities and they meet on one row. A
 * supplier submits for its own organization ({@link assertActingAsSupplier},
 * which platform scope does not exempt); a platform operator from a *different*
 * organization decides ({@link assertCanDecideAbout}, which no role exempts).
 * The original submitter remains disqualified even after leaving that organization.
 * Neither call site can reach the other's gate: they are separate functions and
 * each command wires exactly one.
 *
 * ## What a decision is, and what it is not
 *
 * A decision is a human recording an outcome. Nothing in this class computes,
 * infers, defers or times out into one. There is no auto-approval path, no
 * scoring threshold and no scheduled sweep, because none of those exists as an
 * approved rule — and an approval nobody made is the single most damaging thing
 * this service could produce, since `SUPPLIER_QUALIFIED` is what other services
 * will act on.
 *
 * ## What an approval does not assert
 *
 * That a named operator approved it, at a stated time. **Not** that any evidence
 * document was fetched, opened, scanned, or found authentic, current or legally
 * valid: this service never calls document-service (see the schema comment on
 * `qualification_evidence`), so it has no basis for any of those claims and does
 * not make them — in the event payload, in the API response, or here.
 */
@Injectable()
export class QualificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: SupplierRepository,
    private readonly events: EventPublisher,
    @Inject(ENV) private readonly env: Pick<SupplierEnv, 'RASTA_PROVINCE_PROFILE'>,
  ) {}

  private applicant(supplierId: string): { organizationId: string; actor: string } {
    assertSuppliersEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const actor = requireActor();
    const { organizationId } = getContext();
    if (!organizationId) throw RastaError.forbidden('A supplier organization is required');
    assertActingAsSupplier({ id: supplierId, organizationId });
    return { organizationId, actor };
  }

  /** A lookup never submits, decides or treats a missing receipt as permission to retry. */
  async lookupSubmission(
    supplierId: string,
    { correlationId }: QualificationLookupDto,
  ): Promise<QualificationReceipt> {
    const { organizationId, actor } = this.applicant(supplierId);
    const row = await this.repository.findSubmission({
      supplierId,
      organizationId,
      submittedBy: actor,
      submittedCorrelationId: correlationId,
    });
    if (
      !row ||
      row.supplierId !== supplierId ||
      row.organizationId !== organizationId ||
      row.supplier.id !== supplierId ||
      row.supplier.organizationId !== organizationId ||
      row.submittedBy !== actor ||
      row.submittedCorrelationId !== correlationId
    ) {
      throw RastaError.notFound('Qualification');
    }

    return {
      id: row.id,
      supplierId,
      capability: row.capability,
      state: row.state,
      submittedAt: row.submittedAt.toISOString(),
      supplierStatus: row.supplier.status,
      current: isCurrentlyQualified({
        state: row.state,
        supplierSuspended: row.supplier.status === 'SUSPENDED',
      }),
    };
  }

  /**
   * SubmitQualification.
   *
   * Writes the submission, its evidence references and nothing else — no event.
   * A submission is not a platform fact: nobody outside this service acts on
   * "somebody applied", and publishing it would put an organization's
   * in-progress application on a topic every service reads. `SUPPLIER_QUALIFIED`
   * and `SUPPLIER_REJECTED` are the facts, and they are published when a human
   * decides.
   */
  async submit(supplierId: string, dto: SubmitQualificationDto): Promise<QualificationView> {
    const { organizationId, actor } = this.applicant(supplierId);
    const context = getContext();

    const { capability } = dto;
    const scope = { supplierId, organizationId, capability };
    const evidence = dto.evidence.map((item) => ({
      id: newId(ID_PREFIX.evidence),
      documentId: item.documentId.trim(),
      label: item.label ?? null,
    }));

    let submitted: QualificationView;
    try {
      submitted = await this.prisma.transaction(async (tx) => {
        const supplier = await this.repository.lockSupplierForSubmission(
          tx,
          supplierId,
          organizationId,
        );
        if (!supplier || supplier.id !== supplierId || supplier.organizationId !== organizationId) {
          throw RastaError.notFound('Supplier', supplierId);
        }

        const existing = await this.repository.findQualificationStates(tx, scope);
        assertNoBlockingQualification(capability, existing);
        if (existing.some(({ state }) => state === 'REJECTED')) {
          const ids = evidence.map(({ documentId }) => documentId);
          if (!ids.length || (await this.repository.hasRejectedEvidence(tx, scope, ids))) {
            throw RastaError.businessRule(
              'A correction requires new evidence and cannot reuse rejected documents',
              { capability },
            );
          }
        }

        const row = await this.repository.createQualification(tx, {
          id: newId(ID_PREFIX.qualification),
          ...scope,
          statement: dto.statement ?? null,
          submittedBy: actor,
          submittedCorrelationId: context.correlationId,
          evidence,
        });
        return toQualificationView(row, supplier.status === 'SUSPENDED', {
          reviewer: mayReadReviewerNote(supplier),
        });
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        // The unique indexes remain the final guard against duplicate submissions.
        throw RastaError.businessRule(
          `A qualification for ${capability} already exists for this supplier`,
          { capability },
        );
      }
      throw error;
    }

    qualificationsSubmittedTotal.inc({ service: SERVICE_NAME, capability });

    return submitted;
  }

  /** Recover a lost response without replaying the decision or exposing the review file. */
  async lookupDecision(
    supplierId: string,
    qualificationId: string,
    { correlationId, supplierOrganizationId: organizationId }: QualificationDecisionLookupDto,
  ): Promise<QualificationDecisionReceipt> {
    assertSuppliersEnabled(this.env.RASTA_PROVINCE_PROFILE);
    assertCanDecideAbout({ id: supplierId, organizationId });
    const { userId: actor, subject } = currentActor({ requirePlatformUserId: true });

    const row = await this.repository.findDecisionReceipt({
      id: qualificationId,
      supplierId,
      organizationId,
      decidedBy: actor,
      decidedCorrelationId: correlationId,
    });
    if (
      !row ||
      row.id !== qualificationId ||
      row.supplierId !== supplierId ||
      row.organizationId !== organizationId ||
      row.supplier?.id !== supplierId ||
      row.supplier.organizationId !== organizationId ||
      !SUPPLIER_STATUSES.includes(row.supplier.status) ||
      row.decidedBy !== actor ||
      row.decidedCorrelationId !== correlationId ||
      row.submittedBy === actor ||
      row.submittedBy === subject ||
      !row.decidedAt ||
      (row.state !== 'APPROVED' && row.state !== 'REJECTED')
    ) {
      throw RastaError.notFound('Qualification');
    }

    return {
      id: row.id,
      supplierId,
      capability: row.capability,
      state: row.state,
      decidedAt: row.decidedAt.toISOString(),
      supplierStatus: row.supplier.status,
      current: isCurrentlyQualified({
        state: row.state,
        supplierSuspended: row.supplier.status === 'SUSPENDED',
      }),
    };
  }

  /** ApproveQualification. */
  async approve(
    supplierId: string,
    qualificationId: string,
    dto: ApproveQualificationDto,
  ): Promise<QualificationView> {
    return this.decide(supplierId, qualificationId, 'APPROVED', {
      note: dto.note ?? null,
      reason: null,
    });
  }

  /** RejectQualification. */
  async reject(
    supplierId: string,
    qualificationId: string,
    dto: RejectQualificationDto,
  ): Promise<QualificationView> {
    return this.decide(supplierId, qualificationId, 'REJECTED', {
      note: dto.note ?? null,
      reason: dto.reason,
    });
  }

  /**
   * The one path both decisions take.
   *
   * Written once because the security-relevant steps — locate, check the row,
   * refuse self-judgement, check the transition, write and publish atomically —
   * must be identical for both. Two copies is two chances for one of them to
   * lose a step, and the step it would lose is the one nobody remembers.
   */
  private async decide(
    supplierId: string,
    qualificationId: string,
    state: Exclude<QualificationStateName, 'SUBMITTED'>,
    decision: { note: string | null; reason: string | null },
  ): Promise<QualificationView> {
    assertSuppliersEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const supplier = await this.repository.findSupplier(supplierId);
    if (!supplier) throw RastaError.notFound('Supplier', supplierId);

    // Platform scope, and then the check no role can satisfy: a supplier
    // organization never decides its own case, whichever admin role the person
    // happens to hold.
    assertCanDecideAbout(supplier);

    const qualification = await this.repository.findQualification(qualificationId, supplier);
    // Checked against the supplier in the path, so a caller cannot decide one
    // supplier's qualification through another supplier's URL — which would
    // otherwise slip past the self-judgement check by naming an unrelated
    // profile in the path.
    if (
      !qualification ||
      qualification.supplierId !== supplierId ||
      qualification.organizationId !== supplier.organizationId
    ) {
      throw RastaError.notFound('Qualification', qualificationId);
    }

    // A submission may have recorded the token subject when rasta_uid was
    // absent. A reviewer needs a platform id so switching to a subject-only
    // token cannot hide a prior submission under that id.
    const { userId: actor, subject } = currentActor({ requirePlatformUserId: true });
    if (qualification.submittedBy === actor || qualification.submittedBy === subject) {
      throw RastaError.forbidden('A submitter may not decide their own qualification');
    }

    assertQualificationTransition(
      qualificationId,
      qualification.state as QualificationStateName,
      state,
    );

    const context = getContext();

    await this.prisma.transaction(async (tx) => {
      // D-5: the database's instant, so `decided_at >= submitted_at` compares
      // two readings of one clock rather than two clocks.
      const decidedAt = await transactionNow(tx);

      const changed = await this.repository.recordDecision(tx, {
        qualificationId,
        supplierId,
        organizationId: supplier.organizationId,
        state,
        decidedBy: actor,
        decidedSubject: subject,
        decidedAt,
        decidedCorrelationId: context.correlationId,
        decisionNote: decision.note,
        // The supplier-visible reason lives on the row as well as on the event:
        // the event is a seven-day log, the row is the supplier's record of why.
        rejectionReason: state === 'REJECTED' ? decision.reason : null,
      });

      if (changed === 0) {
        // A lost race or a changed authorization predicate must publish nothing.
        throw RastaError.businessRule(
          `Qualification ${qualificationId} is no longer available for this decision`,
          { qualificationId },
        );
      }

      if (state === 'APPROVED') {
        await this.events.enqueue(tx, {
          eventName: 'SUPPLIER_QUALIFIED',
          aggregateId: qualificationId,
          organizationId: supplier.organizationId,
          payload: {
            supplierId,
            organizationId: supplier.organizationId,
            qualificationId,
            qualifiedFor: [qualification.capability],
            decidedBy: actor,
            decidedAt: decidedAt.toISOString(),
          },
          occurredAt: decidedAt,
        });
      } else {
        await this.events.enqueue(tx, {
          eventName: 'SUPPLIER_REJECTED',
          aggregateId: qualificationId,
          organizationId: supplier.organizationId,
          payload: {
            supplierId,
            organizationId: supplier.organizationId,
            qualificationId,
            rejectedFor: [qualification.capability],
            // The stated reason only. The reviewer's private note stays in the
            // database: a seven-day log every service reads is not where it
            // belongs.
            reason: decision.reason ?? 'No reason was stated',
            decidedBy: actor,
            decidedAt: decidedAt.toISOString(),
          },
          occurredAt: decidedAt,
        });
      }
    });

    qualificationDecisionsTotal.inc({
      service: SERVICE_NAME,
      decision: state,
      capability: qualification.capability,
    });

    return this.viewOf(qualificationId, supplier);
  }

  /**
   * The reviewer's queue. Cross-tenant, platform operators only.
   *
   * It exists because "SYSTEM_ADMIN and UNION_ADMIN may review qualification
   * submissions" is not an operable statement if a reviewer has to already know
   * which supplier applied. It returns the private view — evidence identifiers
   * included — which is exactly why `assertCanReviewQualifications` is the
   * narrow gate rather than the directory one.
   */
  async reviewQueue(query: ReviewQueueQuery): Promise<
    CursorPage<
      QualificationView & {
        supplierId: string;
        supplierOrganizationId: string;
        supplierDisplayName: string;
      }
    >
  > {
    assertCanReviewQualifications();
    assertSuppliersEnabled(this.env.RASTA_PROVINCE_PROFILE);

    let exclude: ReviewQueueFilter['exclude'];
    if (query.actionable === 'true') {
      const { userId, subject } = currentActor({ requirePlatformUserId: true });
      // Mirror isMemberOfOrganization even when the selected tenant is absent
      // from the memberships, and decide() even after a submitter has left.
      const { organizationId, organizationIds } = getContext();
      const memberships = new Set(organizationIds);
      if (organizationId) memberships.add(organizationId);
      exclude = {
        organizationIds: [...memberships],
        submitters: subject ? [userId, subject] : [userId],
      };
    }

    const rows = await this.repository.listForReview({
      state: query.state,
      ...(exclude ? { exclude } : {}),
      ...(query.capability ? { capability: query.capability } : {}),
      ...(query.cursor ? { cursor: query.cursor } : {}),
      limit: query.limit,
    });

    return page(rows, query.limit, (row) => ({
      // Per row: the queue crosses suppliers, and a reviewer who belongs to one
      // of them reads that one's notes no more than its own organization does.
      ...toQualificationView(
        row as unknown as QualificationRow,
        row.supplier.status === 'SUSPENDED',
        { reviewer: mayReadReviewerNote(row.supplier) },
      ),
      supplierId: row.supplier.id,
      supplierOrganizationId: row.supplier.organizationId,
      supplierDisplayName: row.supplier.displayName,
    }));
  }

  private async viewOf(
    qualificationId: string,
    supplier: SupplierOwnership & { readonly status: string },
  ): Promise<QualificationView> {
    const row = await this.repository.findQualification(qualificationId, supplier);
    if (!row) {
      throw RastaError.internal('The qualification disappeared immediately after being written');
    }
    return toQualificationView(
      row as unknown as QualificationRow,
      supplier.status === 'SUSPENDED',
      { reviewer: mayReadReviewerNote(supplier) },
    );
  }
}
