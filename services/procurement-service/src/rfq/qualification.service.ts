import { createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { ERROR_CODES } from '@rasta/contracts';
import { recordQuotationAccess } from '../quotation/quotation-access-log';
import { currentActor, getContext, RastaError } from '@rasta/nest-common';
import { ProcurementAccess, assertOwnedBy } from '../access/access';
import { MAX_INVITEES_LIMIT, type ProcurementEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import type { Rfq, Quotation } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { PolicyRepository } from '../policy/policy.repository';
import { PurchaseOrderPolicies } from '../policy/policy.service';
import {
  approvalPreview,
  type ApprovalPreview,
  type PreviewSelection,
} from '../purchase-order/approval-preview';
import { withBuyerApprovalRequestPreview } from '../purchase-order/selection-command';
import { RfqEvidenceClient, type RfqEvidenceSource } from './rfq-evidence.client';
import { DatabaseClock } from '../shared/clock';
import { IdempotencyStore, type IdempotentRequest } from '../shared/idempotency';
import { ruleRefusal } from '../shared/refusal';
import { ENV, RFQ_KEY_PROVIDER, SUPPLIER_STANDING } from '../tokens';
import type { RfqView } from './dto';
import { freezeEvaluation, frozenEvaluation } from './evaluation-record';
import { rfqTransition, type RfqStateName } from './rfq.state-machine';
import { toRfqView } from './views';
import { confirmsEvaluation, openingBids } from './opening-proof';
import { compareRfqIssuer } from './issuer-proof';
import type { RfqKeyProvider } from './key-provider';
import { assertFreshMemberships, OpeningMemberships } from './opening-memberships.client';
import { previousQualification, recordQualification, type OpenBid } from './qualification-record';
import {
  EVALUATE_ENDPOINT,
  QUALIFY_ENDPOINT,
  type Evaluation,
  type EvaluationMatrix,
  type EvaluationResult,
  type StoredEvaluationResult,
} from './qualification.dto';
import {
  evaluationMatrix,
  inspectEvaluation,
  initializeScoring,
  recordScoring,
  replayScoring,
  scoringHasher,
} from './scoring-record';
import { RfqRepository } from './rfq.repository';
import {
  assertFreshStanding,
  inviteeVerdictOf,
  withStandingAudit,
  type SupplierStandingSource,
} from './supplier-standing.client';

type Bid = OpenBid & Pick<Quotation, 'organizationId' | 'rfqId' | 'status' | 'withdrawnAt'>;
type Memberships = Awaited<ReturnType<OpeningMemberships['read']>>;

function evaluationUnavailable(): never {
  throw new RastaError('CONFLICT', 'Evaluation requires an opened, standing quotation');
}

function conflict(): never {
  throw new RastaError('FORBIDDEN', 'Qualification is not permitted', {
    details: [
      { path: 'qualification', code: 'CONFLICT_OF_INTEREST', message: 'Conflict of interest' },
    ],
  });
}

@Injectable()
export class RfqQualificationService {
  constructor(
    private readonly access: ProcurementAccess,
    private readonly repository: RfqRepository,
    private readonly prisma: PrismaService,
    private readonly memberships: OpeningMemberships,
    @Inject(SUPPLIER_STANDING) private readonly standing: SupplierStandingSource,
    @Inject(RFQ_KEY_PROVIDER) private readonly keys: RfqKeyProvider,
    private readonly clock: DatabaseClock,
    private readonly publisher: EventPublisher,
    private readonly store: IdempotencyStore,
    @Inject(ENV) private readonly env: ProcurementEnv,
    @Inject(RfqEvidenceClient) private readonly evidence: RfqEvidenceSource,
    private readonly policyRepository: PolicyRepository,
    private readonly policies: PurchaseOrderPolicies,
  ) {}

  previewApproval(id: string, selection: PreviewSelection): Promise<ApprovalPreview> {
    return withBuyerApprovalRequestPreview(
      {
        access: this.access,
        repository: this.repository,
        prisma: this.prisma,
        memberships: this.memberships,
        standing: this.standing,
        keys: this.keys,
        clock: this.clock,
        publisher: this.publisher,
        env: this.env,
        evidence: this.evidence,
        policyRepository: this.policyRepository,
        policies: this.policies,
      },
      id,
      selection,
      async (preview) => approvalPreview(preview),
    );
  }

  async matrix(id: string, disqualification?: string): Promise<EvaluationMatrix> {
    this.access.assertProcurementEnabled();
    const { organizationId, authType } = getContext();
    if (authType === 'SERVICE' || !organizationId) throw RastaError.notFound('Rfq', id);
    const { userId } = currentActor({ requirePlatformUserId: true });
    const rfq = await this.owned(id, organizationId);
    // Keep identity I/O outside the lock. Commit the audit before returning or denying access.
    const grant = await this.authorize(rfq, userId).catch((error: unknown) => {
      if (error instanceof RastaError) return error;
      throw error;
    });
    const result = await this.prisma.transaction(
      async (tx) => {
        let view: EvaluationMatrix | RastaError;
        try {
          if (grant instanceof RastaError) throw grant;
          const locked = await this.lock(tx, rfq);
          const { bids, frozen } = await this.review(tx, locked, grant);
          await this.checkIssuer(tx, locked);
          view = frozen
            ? {
                rfqId: id,
                ready: true,
                readinessBlockedBy: null,
                rows: frozen.rows,
                ownScoring: [],
              }
            : await evaluationMatrix(
                tx,
                this.keys,
                locked,
                bids.filter((bid) => bid.status === 'SUBMITTED' && bid.withdrawnAt === null),
                disqualification,
              );
          assertFreshMemberships(grant.asOf, await this.clock.now(tx), this.env);
        } catch (error) {
          if (!(error instanceof RastaError)) throw error;
          view = error;
        }
        await recordQuotationAccess(tx, this.publisher, this.keys, {
          action: 'READ_BUYER_QUOTATIONS',
          organizationId,
          rfqId: id,
          at: await this.clock.now(tx),
          outcome:
            view instanceof RastaError
              ? view.status === 500
                ? 'INCONSISTENT'
                : 'DENIED'
              : view.rows.length || view.ownScoring.length || view.ownDisqualification
                ? 'READ'
                : 'EMPTY',
          missingRole: view instanceof RastaError && view.code === ERROR_CODES.INSUFFICIENT_ROLE,
        });
        return view;
      },
      { timeoutMs: this.env.PROCUREMENT_RFQ_OPEN_TIMEOUT_MS },
    );
    if (result instanceof RastaError) throw result;
    return result;
  }

  async evaluate(
    id: string,
    expectedVersion: number,
    request: IdempotentRequest,
  ): Promise<RfqView> {
    this.access.assertProcurementEnabled();
    const { organizationId, authType, correlationId } = getContext();
    if (authType === 'SERVICE' || !organizationId) throw RastaError.notFound('Rfq', id);
    const { userId: actorId } = currentActor({ requirePlatformUserId: true });
    const rfq = await this.owned(id, organizationId);
    const options = { timeoutMs: this.env.PROCUREMENT_RFQ_OPEN_TIMEOUT_MS };
    try {
      // Check even the withdrawn participants for conflicts before exposing a key collision.
      const grant = await this.authorize(rfq, actorId);
      await this.review(this.prisma.client, rfq, grant);
      const { result } = await this.store.execute<RfqView>(
        EVALUATE_ENDPOINT,
        request,
        { id, actorId, expectedVersion },
        200,
        async (fence) => {
          const live = await this.authorize(rfq, actorId);
          return this.prisma.transaction(async (tx) => {
            await fence.hold(tx);
            const locked = await this.lock(tx, rfq);
            await this.checkIssuer(tx, locked);
            const bids = await this.verifiedBids(tx, locked, live);
            if (locked.version !== expectedVersion)
              throw RastaError.optimisticLockFailed('Rfq', id);
            if (rfqTransition(locked.status as RfqStateName, 'evaluate') !== 'EVALUATED')
              throw RastaError.invalidStateTransition('Rfq', locked.status, 'EVALUATED');
            const { matrix, evidenceDigest } = await inspectEvaluation(
              tx,
              this.keys,
              locked,
              bids.filter((bid) => bid.status === 'SUBMITTED' && bid.withdrawnAt === null),
            );
            const now = await this.clock.now(tx);
            assertFreshMemberships(live.asOf, now, this.env);
            if (matrix.readinessBlockedBy)
              throw ruleRefusal('Evaluation refused', 'evaluation', [matrix.readinessBlockedBy], {
                rfqId: id,
                correlationId,
              });
            // Replay verifies the original opening, even if the move updates the locked row in place.
            const openedAt = new Date(locked.updatedAt);
            const expected = {
              ...locked,
              status: 'EVALUATED',
              version: locked.version + 1,
              updatedAt: new Date(now),
            };
            const moved = await this.repository.moveRfq(tx, locked, 'EVALUATED', {
              updatedAt: now,
            });
            if (!isDeepStrictEqual(moved, expected))
              throw RastaError.internal('Persisted RFQ evaluation is inconsistent');
            const matrixDigest = await freezeEvaluation(
              tx,
              this.keys,
              moved,
              openedAt,
              actorId,
              matrix.rows,
              evidenceDigest,
            );
            await this.publisher.enqueue(tx, {
              eventName: 'QUOTATIONS_EVALUATED',
              organizationId,
              aggregateId: id,
              occurredAt: now,
              payload: {
                organizationId,
                rfqId: id,
                actorId,
                rfqVersion: moved.version,
                quotationCount: matrix.rows.length,
                matrixDigest,
              },
            });
            return fence.complete(
              tx,
              toRfqView(await this.repository.buyerRecord(moved, tx), 'BUYER'),
              id,
            );
          }, options);
        },
        {
          project: async (stored, targetId) => {
            const current = await this.owned(id, organizationId);
            const live = await this.authorize(current, actorId);
            return this.prisma.transaction(async (tx) => {
              const locked = await this.lock(tx, current);
              await this.checkIssuer(tx, locked);
              const { frozen } = await this.review(tx, locked, live);
              if (
                !frozen ||
                frozen.actorId !== actorId ||
                locked.version !== expectedVersion + 1 ||
                targetId !== id
              )
                throw RastaError.internal('Invalid evaluation replay');
              const view = toRfqView(await this.repository.buyerRecord(locked, tx), 'BUYER');
              assertFreshMemberships(live.asOf, await this.clock.now(tx), this.env);
              if (!isDeepStrictEqual(view, stored))
                throw RastaError.internal('Invalid evaluation replay');
              return view;
            }, options);
          },
        },
      );
      return result;
    } catch (error) {
      if (error instanceof RastaError && [403, 409, 422, 503, 504].includes(error.status)) {
        await this.prisma.transaction(async (tx) => {
          await this.publisher.enqueue(tx, {
            eventName: 'RFQ_EVALUATION_DENIED',
            organizationId,
            aggregateId: id,
            occurredAt: await this.clock.now(tx),
            payload: {
              organizationId,
              rfqId: id,
              actorId,
              rfqVersion: rfq.version,
              refusalCode: error.code,
            },
          });
        });
      }
      throw error;
    }
  }

  // Only reads and evaluate replays may recover the prior opening from a signed snapshot.
  // All mutations require the actual locked RFQ to still be EVALUATING.
  private async review(
    db: ExtendedPrismaClient,
    rfq: Rfq,
    live: Memberships,
  ): Promise<{ bids: Bid[]; frozen: Awaited<ReturnType<typeof frozenEvaluation>> | null }> {
    const frozen = rfq.status === 'EVALUATED' ? await frozenEvaluation(db, this.keys, rfq) : null;
    const opening = frozen
      ? {
          ...rfq,
          status: 'EVALUATING',
          version: rfq.version - 1,
          updatedAt: new Date(frozen.openedAt),
        }
      : rfq;
    return { bids: await this.verifiedBids(db, opening, live), frozen };
  }

  async qualify(
    id: string,
    command: Evaluation,
    request: IdempotentRequest,
  ): Promise<EvaluationResult> {
    this.access.assertProcurementEnabled();
    const context = getContext();
    const { organizationId } = context;
    if (context.authType === 'SERVICE' || !organizationId) throw RastaError.notFound('Rfq', id);
    const { userId: actorId } = currentActor({ requirePlatformUserId: true });
    const { quotationId } = command;
    const rfq = await this.owned(id, organizationId);
    const audit = { rfqId: id, organizationId, actorId, rfqVersion: rfq.version };
    try {
      // Reject conflicts before even an idempotency collision can be observed.
      const grant = await this.authorize(rfq, actorId);
      const bid = await this.bid(this.prisma.client, rfq, quotationId, grant);
      const { result } = await this.store.execute<StoredEvaluationResult>(
        QUALIFY_ENDPOINT,
        request,
        { id, actorId, command },
        201,
        async (fence) => {
          const live = await this.authorize(rfq, actorId);
          // A claim wait can outlast the initial proof. Recheck before any standing lookup.
          if (command.kind === 'QUALIFICATION')
            await this.recheckBid(this.prisma.client, rfq, bid, live);
          const prior =
            command.kind === 'QUALIFICATION' &&
            (await previousQualification(this.prisma.client, this.keys, rfq, bid, actorId, command))
              .receipt;
          const eligibleAsOf =
            command.kind === 'QUALIFICATION' && command.qualified && !prior
              ? await this.eligible(id, bid.supplierOrganizationId)
              : null;
          return this.prisma.transaction(async (tx) => {
            await fence.hold(tx);
            const { locked, current } = await this.lockedBid(tx, rfq, bid, live);

            if (command.kind !== 'QUALIFICATION') {
              const decision = await recordScoring(
                tx,
                this.keys,
                locked,
                current,
                command,
                async () => {
                  const now = await this.clock.now(tx);
                  assertFreshMemberships(live.asOf, now, this.env);
                  return now;
                },
              );
              await this.publisher.enqueue(tx, {
                eventName: 'RFQ_SCORING',
                organizationId,
                aggregateId: id,
                occurredAt: new Date(decision.decidedAt),
                payload: { ...audit, quotationId, outcome: decision.decision },
              });
              return fence.complete(tx, decision, quotationId);
            }
            const existing = await previousQualification(
              tx,
              this.keys,
              locked,
              current,
              actorId,
              command,
            );
            const now = await this.clock.now(tx);
            assertFreshMemberships(live.asOf, now, this.env);
            if (existing.receipt) return fence.complete(tx, existing.receipt, quotationId);
            if (prior) throw RastaError.internal('Missing qualification record');
            if (eligibleAsOf) assertFreshStanding(new Date(eligibleAsOf), now, this.env);
            const decision = await recordQualification(
              tx,
              this.keys,
              locked,
              current,
              { actorId, command, eligibleAsOf },
              now,
              existing.pendingHash,
            );
            if (command.qualified)
              await initializeScoring(tx, this.keys, locked, current, { actorId, at: now });
            await this.publisher.enqueue(tx, {
              eventName: 'RFQ_QUALIFICATION',
              organizationId,
              aggregateId: id,
              occurredAt: now,
              payload: { ...audit, quotationId, outcome: decision.decision },
            });
            return fence.complete(tx, decision, quotationId);
          });
        },
        {
          project: async (stored, targetId) => {
            const current = await this.owned(id, organizationId);
            const live = await this.authorize(current, actorId);
            return this.prisma.transaction(async (tx) => {
              const { locked, current: row } = await this.lockedBid(tx, current, bid, live);
              const previous =
                command.kind !== 'QUALIFICATION'
                  ? await replayScoring(tx, this.keys, locked, row, command)
                  : (await previousQualification(tx, this.keys, locked, row, actorId, command))
                      .receipt;
              assertFreshMemberships(live.asOf, await this.clock.now(tx), this.env);
              if (!previous || targetId !== quotationId || !isDeepStrictEqual(stored, previous))
                throw RastaError.internal('Invalid qualification replay');
              return previous;
            });
          },
        },
        command.kind === 'QUALIFICATION'
          ? undefined
          : scoringHasher(this.keys, organizationId, actorId),
      );
      // Only bind a committed or verified replay. Keep the durable receipt and audit data unchanged.
      if (command.kind !== 'SCORE') {
        const decision =
          command.kind === 'RECUSAL' ? 'RECUSED' : command.qualified ? 'QUALIFIED' : 'DISQUALIFIED';
        if (result.decision !== decision) throw RastaError.internal('Invalid evaluation receipt');
        const decisionCommandTag = createHmac('sha256', request.key)
          .update(
            JSON.stringify([
              'rfq-decision:v1',
              organizationId,
              actorId,
              id,
              quotationId,
              decision,
              'reasonCode' in command ? command.reasonCode : null,
            ]),
          )
          .digest('hex');
        return { ...result, decisionCommandTag };
      }
      if (result.decision !== 'SCORED') throw RastaError.internal('Invalid scoring receipt');
      const scoreCommandTag = createHmac('sha256', request.key)
        .update(
          JSON.stringify([
            'rfq-score:v1',
            organizationId,
            id,
            quotationId,
            command.criterionCode,
            command.scoreScaled,
            command.expectedRevision ?? null,
          ]),
        )
        .digest('hex');
      return { ...result, scoreCommandTag };
    } catch (error) {
      if (error instanceof RastaError && [403, 409, 422, 503, 504].includes(error.status)) {
        await this.prisma.transaction(async (tx) => {
          await this.publisher.enqueue(tx, {
            eventName: command.kind === 'QUALIFICATION' ? 'RFQ_QUALIFICATION' : 'RFQ_SCORING',
            organizationId,
            aggregateId: id,
            occurredAt: await this.clock.now(tx),
            payload: { ...audit, outcome: 'DENIED', refusalCode: error.code },
          });
        });
      }
      throw error;
    }
  }

  private async owned(id: string, organizationId: string): Promise<Rfq> {
    const rfq = await this.repository.findRfq(id);
    if (!rfq || rfq.id !== id) throw RastaError.notFound('Rfq', id);
    assertOwnedBy(rfq, { organizationId }, 'Rfq');
    return rfq;
  }

  private async lock(tx: ExtendedPrismaClient, rfq: Rfq): Promise<Rfq> {
    const { organizationId, id } = rfq;
    const locked = await this.repository.lockRfq(tx, organizationId, id);
    if (!locked || locked.id !== id) throw RastaError.notFound('Rfq', id);
    assertOwnedBy(locked, { organizationId }, 'Rfq');
    if (locked.version !== rfq.version || locked.status !== rfq.status)
      throw RastaError.optimisticLockFailed('Rfq', id);
    return locked;
  }

  private async lockedBid(
    tx: ExtendedPrismaClient,
    rfq: Rfq,
    bid: Bid,
    live: Memberships,
  ): Promise<{ locked: Rfq; current: Bid }> {
    const locked = await this.lock(tx, rfq);
    const current = await this.recheckBid(tx, locked, bid, live);
    await this.checkIssuer(tx, locked);

    return { locked, current };
  }

  private async recheckBid(
    db: ExtendedPrismaClient,
    rfq: Rfq,
    bid: Bid,
    live: Memberships,
  ): Promise<Bid> {
    const current = await this.bid(db, rfq, bid.id, live);
    if (!isDeepStrictEqual(current, bid)) throw RastaError.optimisticLockFailed('Rfq', rfq.id);
    return current;
  }

  private async verifiedBids(
    db: ExtendedPrismaClient,
    rfq: Rfq,
    live: Memberships,
  ): Promise<Bid[]> {
    // Opening advances only the RFQ. Reject before resolving any quotation ID, also under lock.
    if (rfq.status !== 'EVALUATING' || !rfq.closedAt || rfq.cancelledAt) evaluationUnavailable();

    const rows = await openingBids(db, rfq);
    if (rows.some((item) => item.rfqId !== rfq.id || item.organizationId !== rfq.organizationId))
      throw RastaError.notFound('Rfq', rfq.id);
    // EVALUATING alone cannot authorize disclosing even the existence of a bid.
    // Authenticate the entire ordered set, including withdrawals, before selecting a target.
    if (rows.length > MAX_INVITEES_LIMIT || !(await confirmsEvaluation(db, this.keys, rfq, rows)))
      throw new RastaError('CONFLICT', 'Evaluation requires verified opening evidence');

    // A conflict discloses participation. Use only this authenticated set, withdrawals included.
    this.checkRoles(rfq, live);
    const bidders = new Set(rows.map((row) => row.supplierOrganizationId));
    if (
      getContext().organizationIds.some((id) => bidders.has(id)) ||
      live.memberships.some((m) => bidders.has(m.organizationId))
    )
      conflict();
    return rows;
  }

  private async bid(
    db: ExtendedPrismaClient,
    rfq: Rfq,
    id: string,
    live: Memberships,
  ): Promise<Bid> {
    const rows = await this.verifiedBids(db, rfq, live);
    const row = rows.find((item) => item.id === id);
    if (!row) throw RastaError.notFound('Quotation', id);
    if (row.status !== 'SUBMITTED' || row.withdrawnAt !== null) evaluationUnavailable();
    return row;
  }

  private role(organizationId: string, roles: readonly string[]): void {
    if (
      roles.some((role) => ['SYSTEM_ADMIN', 'AUDITOR', 'UNION_ADMIN', 'SUPPLIER'].includes(role)) ||
      !this.env.PROCUREMENT_RFQ_EVALUATOR_ROLES.some((role) => roles.includes(role))
    )
      throw RastaError.forbidden('RFQ evaluator role required');
    this.access.assertRfqBuyerRole({ organizationId, roles }, 'read');
  }

  private async checkIssuer(db: ExtendedPrismaClient, rfq: Rfq): Promise<void> {
    if (
      this.env.PROCUREMENT_COI_RULES.includes('EVALUATOR_NOT_RFQ_ISSUER') &&
      (await compareRfqIssuer(db, this.keys, rfq)) !== 'DISTINCT'
    )
      conflict();
  }

  private checkRoles(rfq: Rfq, live: Memberships): void {
    this.role(rfq.organizationId, getContext().roles);
    this.role(
      rfq.organizationId,
      live.memberships.find((m) => m.organizationId === rfq.organizationId)?.roles ?? [],
    );
  }

  private async authorize(rfq: Rfq, userId: string): Promise<Memberships> {
    this.access.assertRfqCaller();
    this.role(rfq.organizationId, getContext().roles);
    await this.checkIssuer(this.prisma.client, rfq);
    const live = await this.memberships.read(userId).catch(() => {
      throw RastaError.upstreamUnavailable('identity-service');
    });
    assertFreshMemberships(live.asOf, await this.clock.now(this.prisma.client), this.env);
    this.checkRoles(rfq, live);
    return live;
  }

  private eligible(rfqId: string, supplier: string): Promise<string> {
    return withStandingAudit('qualify', rfqId, async () => {
      const view = await this.standing.fetchStanding(supplier);
      if (view.organizationId !== supplier)
        throw RastaError.upstreamUnavailable('supplier-service');
      if (inviteeVerdictOf(view, await this.clock.now(this.prisma.client), this.env) !== 'ELIGIBLE')
        throw ruleRefusal('Qualification refused', 'qualification', ['SUPPLIER_NOT_ELIGIBLE'], {
          rfqId,
          correlationId: getContext().correlationId,
        });
      return view.asOf;
    });
  }
}
