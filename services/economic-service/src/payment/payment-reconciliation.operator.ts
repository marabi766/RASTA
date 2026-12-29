import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { ulid } from 'ulid';
import {
  RastaError,
  actorIdentityUnknown,
  compareActors,
  currentActor,
  getContext,
  getOrganizationId,
  type ActorIdentity,
} from '@rasta/nest-common';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { LedgerService } from '../ledger/ledger.service';
import { WalletRepository } from '../wallet/wallet.repository';
import { ECONOMIC_EVENTS } from '../events/events';
import { formatMinor } from '../shared/money';
import { after, resolveCursor } from '../shared/cursor';
import { paymentIntentsTotal } from '../observability/metrics';
import { ENV, PAYMENT_PROVIDER } from '../tokens';
import { SERVICE_NAME, type EconomicEnv } from '../config/env';
import { assertNotAuditor } from '../access/access';
import type { IdempotentAnswer } from '../shared/idempotency';
import {
  Prisma,
  type PaymentIntent,
  type PaymentReconciliationResolution,
  type PaymentReconciliationTask,
} from '../generated/prisma';
import { refundTermsSchema, type PaymentProvider } from './provider';
import {
  refundKinds,
  type ListEscalatedReconciliationsQuery,
  type ProposeResolutionDto,
  type RequeueDto,
} from './dto';
import { PaymentService, REFUND_HOLD_REFERENCE_TYPE } from './payment.service';
import {
  matchesPaymentWallet,
  matchesSimulatedProvider,
  verifiedPaymentView,
} from './payment-replay';
import { LeaseLost, PaymentReconciler } from './payment-reconciler';
import {
  PaymentReconciliationRepository,
  type OpenTaskRow,
  type PaymentReconciliationKind,
} from './payment-reconciliation.repository';
import {
  decideOperatorReconciliation,
  needsProviderAnswer,
  type RefundOutcome,
  type Verdict,
} from './payment-reconciliation.decision';

const PRISMA_RECORD_NOT_FOUND = 'P2025';

/** What the provider did with the refund attempt, as the operator's evidence shows it. */
export type OperatorProviderOutcome = RefundOutcome;

export type ProposeResolution = ProposeResolutionDto;

export interface ResolutionView {
  id: string;
  paymentIntentId: string;
  taskId: string;
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  providerOutcome: OperatorProviderOutcome;
  evidenceReference: string;
  reason: string;
  fourEyes: boolean;
  proposedBy: string;
  proposedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
}

export const resolutionReceiptStatus = {
  propose: 'PENDING_APPROVAL',
  approve: 'APPROVED',
  reject: 'REJECTED',
} as const satisfies Record<string, ResolutionView['status']>;

export interface ResolutionReceipt {
  submissionId: string;
  operation: keyof typeof resolutionReceiptStatus;
  paymentIntentId: string;
  resolutionId: string;
  recordedAt: string;
}

/** Never return the reason, evidence, identities or a later resolver's decision. */
export function resolutionReceipt(
  submissionId: string,
  operation: ResolutionReceipt['operation'],
  view: ResolutionView,
): ResolutionReceipt {
  if (!view.fourEyes || view.status !== resolutionReceiptStatus[operation]) {
    throw RastaError.notFound('Receipt');
  }
  return {
    submissionId,
    operation,
    paymentIntentId: view.paymentIntentId,
    resolutionId: view.id,
    recordedAt: historicalTime(operation === 'propose' ? view.proposedAt : view.decidedAt),
  };
}

export interface EscalatedReconciliationPage {
  items: Array<{
    id: string;
    paymentIntentId: string;
    kind: PaymentReconciliationKind;
    status: 'ESCALATED';
    attempts: number;
    lastOutcome: string | null;
    escalatedAt: string;
  }>;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface ReconciliationTaskView {
  id: string;
  kind: PaymentReconciliationKind;
  status: 'PENDING' | 'ESCALATED' | 'DONE';
  attempts: number;
  nextAttemptAt: string;
  lastOutcome: string | null;
  escalatedAt: string | null;
  resolution: string | null;
  resolvedBy: string | null;
  doneAt: string | null;
  createdAt: string;
}

export interface RequeueView {
  id: string;
  taskId: string;
  reason: string;
  requestedBy: string;
  createdAt: string;
}

export interface ReconciliationView {
  paymentIntentId: string;
  failureReason: string | null;
  /** The intent's latest task — the open one when there is one — or null. */
  task: ReconciliationTaskView | null;
  /** Newest first. */
  resolutions: ResolutionView[];
  /** Newest first. */
  requeues: RequeueView[];
}

/**
 * Who acts on the operator path: the platform user id, and the token's stable
 * identity — its issuer and subject (Codex on #175, HIGH 1).
 *
 * The auth guard sets `userId` from the `rasta_uid` claim and falls back to the
 * IdP subject when the claim is absent, so one person could otherwise carry
 * two user ids. A resolver must therefore carry `rasta_uid`, and separation of
 * duties is `@rasta/nest-common`'s `compareActors` on the token's verified
 * issuer and subject (#188, part C), never on user ids alone.
 */
export interface OperatorActor {
  userId: string;
  issuer: string;
  subject: string;
}

/** Internal only. A task may have several otherwise identical requeues. */
export interface RequeueReceipt {
  requeueId: string;
  task: ReconciliationTaskView;
}

function invalidReceipt(): RastaError {
  return RastaError.internal('Inconsistent reconciliation receipt');
}

function historicalTime(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw invalidReceipt();
  }
  return value;
}

export function reconciliationReceipt<T>(
  actor: OperatorActor,
  authorize: () => Promise<void>,
  evidence: (stored: T) => Promise<T>,
): {
  bindResponse: { recordedActor: () => string };
  mayReplay: (stored: T | undefined) => Promise<T>;
  stored: (body: T, status: number | null, view: T, verified?: true) => T;
} {
  return {
    // Both evidence readers require the recorded user, issuer and subject.
    bindResponse: { recordedActor: () => actor.userId },
    mayReplay: async (stored) => {
      await authorize();
      if (!stored) throw invalidReceipt();
      return evidence(stored);
    },
    // A matching row alone cannot tie a legacy response to this particular key.
    stored: (body, status, view, verified) =>
      verifiedPaymentView(body, status, HttpStatus.OK, verified ? view : undefined),
  };
}

/**
 * The operator path for a payment reconciliation (ADR-064 § 6, step B3; Q-82;
 * PM ruling Q-B3). It replaces the runbook's manual UPDATE of a marker: an
 * operator never writes a marker, a balance or a task by hand.
 *
 *   - **propose** records the provider's outcome as the evidence shows it.
 *     Nothing moves: the resolution is `PENDING_APPROVAL`.
 *   - **approve**, by a second resolver who is neither the proposer nor the
 *     intent's creator, runs {@link PaymentReconciler.apply} — the very path a
 *     provider answer goes through, under the same locks and the same
 *     decision table — with the operator's outcome standing in for the
 *     provider's answer. Only approval moves money.
 *   - **reject**, by such a second resolver, moves nothing; a new proposal may
 *     follow.
 *   - **requeue** puts the reviewed escalation back for the sweeper, due now — single
 *     actor, since it moves nothing and the sweeper still needs a provider
 *     answer.
 *
 * Who may resolve is configuration (`ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES`,
 * `SYSTEM_ADMIN` by default); a service caller never may. Separation of duties
 * is `ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES`, on by default and
 * refused off outside development and test (`loadEconomicEnv`). With it off,
 * a proposal is approved at once by its proposer and recorded as such.
 *
 * Every action names its actor and the evidence on an event —
 * `PAYMENT_RECONCILIATION_OPERATOR_ACTION`, or `PAYMENT_RECONCILIATION_RESOLVED`
 * for an approval — in the transaction that takes it, so audit-service's
 * record cannot disagree with what happened.
 *
 * ## Tenancy
 *
 * Every method acts on the caller's own organization: the intent is locked
 * by `(id, organization_id)`, so another tenant's intent is NOT_FOUND, as on
 * every other route.
 */
@Injectable()
export class PaymentReconciliationOperator {
  private readonly logger = new Logger(PaymentReconciliationOperator.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly payments: PaymentService,
    private readonly reconciler: PaymentReconciler,
    private readonly tasks: PaymentReconciliationRepository,
    private readonly walletRepository: WalletRepository,
    private readonly ledger: LedgerService,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(ENV) private readonly env: EconomicEnv,
  ) {}

  private get fourEyes(): boolean {
    return this.env.ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES;
  }

  async listEscalated({
    kind,
    awaitingReview,
    cursor,
    limit,
  }: ListEscalatedReconciliationsQuery): Promise<EscalatedReconciliationPage> {
    this.authorize();
    const organizationId = getOrganizationId();
    const tasks = this.prisma.client.paymentReconciliationTask;
    // Rejection leaves the task escalated. Recheck queue membership even for the cursor.
    const scope: Prisma.PaymentReconciliationTaskWhereInput = {
      organizationId,
      kind: kind ?? { in: [...refundKinds] },
      status: 'ESCALATED',
      escalatedAt: { not: null },
    };
    if (awaitingReview) {
      scope.resolutions = { some: { organizationId, status: 'PENDING_APPROVAL' } };
    }
    const boundary = await resolveCursor(cursor, async (id) => {
      const task = await tasks.findFirst({
        where: { ...scope, id },
        select: { id: true, escalatedAt: true },
      });
      return task?.escalatedAt ? { id: task.id, at: task.escalatedAt } : null;
    });
    const rows = await tasks.findMany({
      where: boundary ? { ...scope, ...after('escalatedAt', boundary) } : scope,
      orderBy: [{ escalatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        id: true,
        paymentIntentId: true,
        kind: true,
        attempts: true,
        lastOutcome: true,
        escalatedAt: true,
      },
    });
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => {
      if (!row.escalatedAt) throw RastaError.internal('Missing escalation timestamp');
      return {
        ...row,
        status: 'ESCALATED' as const,
        escalatedAt: row.escalatedAt.toISOString(),
      };
    });
    return { items, hasMore, nextCursor: hasMore ? (items.at(-1)?.id ?? null) : null };
  }

  /** The intent's reconciliation as an operator needs it: the task, every resolution and requeue. */
  async view(paymentIntentId: string): Promise<ReconciliationView> {
    this.authorize();
    const organizationId = getOrganizationId();
    const intent = await this.prisma.client.paymentIntent.findFirst({
      where: { id: paymentIntentId, organizationId },
    });
    if (!intent) throw RastaError.notFound('PaymentIntent', paymentIntentId);
    const [task, resolutions, requeues] = await Promise.all([
      this.prisma.client.paymentReconciliationTask.findFirst({
        where: { paymentIntentId, organizationId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.client.paymentReconciliationResolution.findMany({
        where: { paymentIntentId, organizationId },
        orderBy: [{ proposedAt: 'desc' }, { id: 'desc' }],
      }),
      this.prisma.client.paymentReconciliationRequeue.findMany({
        where: { paymentIntentId, organizationId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      }),
    ]);
    return {
      paymentIntentId,
      failureReason: intent.failureReason,
      task: task ? toTaskView(task) : null,
      resolutions: resolutions.map(toResolutionView),
      requeues: requeues.map((row) => ({
        id: row.id,
        taskId: row.taskId,
        reason: row.reason,
        requestedBy: row.requestedBy,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  /**
   * The replay guard of a stored operator answer (review of #287, finding 1):
   * the caller is still a resolver ({@link authorize}), and the intent — and
   * the resolution, for a decision — are still theirs to see, refused with the
   * `NOT_FOUND` a fresh request gets. Locks nothing and decides nothing: who
   * proposed or created what is a question for applying a decision, and the
   * stored record is the same actor's own.
   */
  async assertMayReplay(paymentIntentId: string, resolutionId?: string): Promise<void> {
    this.authorize();
    const organizationId = getOrganizationId();
    const intent = await this.prisma.client.paymentIntent.findFirst({
      where: { id: paymentIntentId, organizationId },
      select: { id: true },
    });
    if (!intent) throw RastaError.notFound('PaymentIntent', paymentIntentId);
    if (resolutionId === undefined) return;
    const resolution = await this.prisma.client.paymentReconciliationResolution.findFirst({
      where: { id: resolutionId, paymentIntentId, organizationId },
      select: { id: true },
    });
    if (!resolution) throw RastaError.notFound('PaymentReconciliationResolution', resolutionId);
  }

  async requeueEvidence(
    paymentIntentId: string,
    actor: OperatorActor,
    input: RequeueDto,
    stored: RequeueReceipt,
  ): Promise<RequeueReceipt> {
    const { task, requeueId } = stored;
    if (
      typeof requeueId !== 'string' ||
      !requeueId ||
      task?.id !== input.expectedTaskId ||
      task.escalatedAt !== input.expectedEscalatedAt
    ) {
      throw invalidReceipt();
    }
    const organizationId = getOrganizationId();
    const row = await this.prisma.client.paymentReconciliationRequeue.findFirst({
      where: {
        id: requeueId,
        organizationId,
        paymentIntentId,
        taskId: task.id,
        task: { organizationId, paymentIntentId },
      },
      include: { task: { select: { id: true, kind: true, createdAt: true } } },
    });
    if (
      !row ||
      row.organizationId !== organizationId ||
      row.paymentIntentId !== paymentIntentId ||
      row.id !== requeueId ||
      row.taskId !== task.id ||
      row.requestedBy !== actor.userId ||
      row.requestedByIssuer !== actor.issuer ||
      row.requestedBySubject !== actor.subject ||
      row.reason !== input.reason
    ) {
      throw invalidReceipt();
    }
    // The sweeper can already have changed both timestamps and completed the task.
    return {
      requeueId: row.id,
      task: {
        id: row.task.id,
        kind: row.task.kind,
        createdAt: row.task.createdAt.toISOString(),
        status: 'PENDING',
        attempts: 0,
        lastOutcome: 'REQUEUED',
        nextAttemptAt: historicalTime(task.nextAttemptAt),
        escalatedAt: task.escalatedAt === null ? null : historicalTime(task.escalatedAt),
        resolution: null,
        resolvedBy: null,
        doneAt: null,
      },
    };
  }

  async resolutionEvidence(
    paymentIntentId: string,
    actor: OperatorActor,
    input:
      ProposeResolution | { resolutionId: string; status: 'APPROVED' | 'REJECTED'; reason: string },
    stored: ResolutionView,
  ): Promise<ResolutionView> {
    const decision = 'resolutionId' in input;
    const id = decision ? input.resolutionId : stored.id;
    if (typeof id !== 'string' || !id || stored.id !== id) throw invalidReceipt();
    const organizationId = getOrganizationId();
    const row = await this.prisma.client.paymentReconciliationResolution.findFirst({
      where: { id, organizationId, paymentIntentId, task: { organizationId, paymentIntentId } },
    });
    if (
      !row ||
      row.organizationId !== organizationId ||
      row.paymentIntentId !== paymentIntentId ||
      row.id !== id ||
      row.taskId !== stored.taskId
    ) {
      throw invalidReceipt();
    }
    if (!decision) {
      if (
        row.taskId !== input.expectedTaskId ||
        row.proposedBy !== actor.userId ||
        row.proposedByIssuer !== actor.issuer ||
        row.proposedBySubject !== actor.subject ||
        row.providerOutcome !== input.providerOutcome ||
        row.evidenceReference !== input.evidenceReference ||
        row.reason !== input.reason
      ) {
        throw invalidReceipt();
      }
      // The proposal's receipt predates any second resolver's decision.
      if (row.fourEyes) {
        return {
          ...toResolutionView(row),
          status: 'PENDING_APPROVAL',
          decidedBy: null,
          decidedAt: null,
          decisionReason: null,
        };
      }
    }
    // Without four eyes the proposal itself committed the approval.
    if (
      row.fourEyes !== decision ||
      row.status !== (decision ? input.status : 'APPROVED') ||
      row.decidedBy !== actor.userId ||
      row.decidedByIssuer !== actor.issuer ||
      row.decidedBySubject !== actor.subject ||
      !row.decidedAt ||
      row.decisionReason !== input.reason
    ) {
      throw invalidReceipt();
    }
    return toResolutionView(row);
  }

  /**
   * Puts the reviewed escalation back for the sweeper, due now, attempts reset. Moves
   * nothing. The reason is kept in an append-only, tenant-scoped requeue row
   * in the same transaction — never in a log or the event (S-09; Codex on
   * #175, MED 4).
   *
   * The task is read back, and `answer` stored, in that same transaction:
   * read after the commit, a failed read freed the key of a requeue that had
   * happened (review of #283, finding 2).
   */
  async requeue(
    paymentIntentId: string,
    input: RequeueDto,
    answer?: IdempotentAnswer<RequeueReceipt>,
  ): Promise<ReconciliationTaskView> {
    const actor = this.authorize();
    const organizationId = getOrganizationId();
    const { requeueId, view } = await this.prisma.transaction(async (tx) => {
      const intent = await this.lockIntent(tx, paymentIntentId, organizationId);
      const task = await this.tasks.lockOpenTask(tx, organizationId, paymentIntentId);
      if (!task) throw noOpenTask('REQUEUED');
      if (task.leased) throw sweeperHolds('REQUEUED');
      // A retry preserves escalatedAt and a later escalation reuses the task id.
      // Compare both and the state under the same row lock as the reset.
      if (!matchesReview(task, input)) {
        throw RastaError.invalidStateTransition(
          'PaymentReconciliationTask',
          task.status,
          'PENDING',
          'The reviewed escalation is no longer current',
        );
      }
      if (await this.pendingOf(tx, task.id)) {
        throw RastaError.invalidStateTransition(
          'PaymentReconciliationTask',
          task.status,
          'PENDING',
          'A resolution awaits approval: approve or reject it first',
        );
      }
      if ((await this.tasks.requeue(tx, task)) !== 1) throw sweeperHolds('REQUEUED');
      const requeued = await tx.paymentReconciliationRequeue.create({
        data: {
          id: `PRQ_${ulid()}`,
          organizationId,
          paymentIntentId,
          taskId: task.id,
          reason: input.reason,
          requestedBy: actor.userId,
          requestedByIssuer: actor.issuer,
          requestedBySubject: actor.subject,
          correlationId: getContext().correlationId,
          createdAt: new Date(),
        },
      });
      await this.enqueueAction(tx, intent, task.kind, {
        action: 'REQUEUED',
        actor: actor.userId,
        requeueId: requeued.id,
        resolutionId: null,
        providerOutcome: null,
        evidenceReference: null,
        proposedBy: null,
      });
      const row = await tx.paymentReconciliationTask.findFirstOrThrow({
        where: { id: task.id, organizationId },
      });
      const requeuedView = toTaskView(row);
      await answer?.respond(tx, { requeueId: requeued.id, task: requeuedView });
      return { requeueId: requeued.id, view: requeuedView };
    });
    this.logAction('REQUEUED', paymentIntentId, requeueId, actor.userId);
    return view;
  }

  /**
   * Records the provider's outcome as the evidence shows it, for a second
   * resolver's approval. Refused up front where the approval could not apply
   * it: a known marker (the sweeper or a requeue records it), a wallet that
   * is not active for a refund, a second pending proposal.
   */
  async propose(
    paymentIntentId: string,
    input: ProposeResolution,
    answer?: IdempotentAnswer<ResolutionView>,
  ): Promise<ResolutionView> {
    const actor = this.authorize();
    const organizationId = getOrganizationId();
    const fourEyes = this.fourEyes;
    const { resolution, verdict } = await this.prisma.transaction(async (tx) => {
      const intent = await this.lockIntent(tx, paymentIntentId, organizationId);
      // With four eyes, an approval proves the creator apart later; applied at once, now.
      assertNotCreator(intent, actor, { mustProve: !fourEyes });
      if (
        !matchesSimulatedProvider(intent, this.provider) ||
        !refundTermsSchema.safeParse(intent).success
      ) {
        throw RastaError.internal('Inconsistent refund target');
      }
      const [wallet] = await this.walletRepository.lock(tx, [intent.walletId], organizationId);
      if (!wallet || !matchesPaymentWallet(intent, wallet)) {
        throw RastaError.internal('Inconsistent refund wallet');
      }
      const task = await this.tasks.lockOpenTask(tx, organizationId, paymentIntentId);
      if (!task) throw noOpenTask('PROPOSED');
      if (!needsProviderAnswer(task.kind, intent.failureReason)) {
        throw RastaError.businessRule(
          'This payment’s outcome is not unknown: there is nothing for an operator to vouch ' +
            'for. Requeue it, and the reconciler records it.',
          { paymentIntentId, marker: intent.failureReason },
        );
      }
      // Only a task the reconciler gave up on, and that no sweeper holds:
      // a PENDING task can still be claimed and settled by the sweeper,
      // which would leave this proposal pending against a DONE task (Codex
      // round 2 on #175). Checked under the task's row lock; the sweeper
      // never claims an ESCALATED task, and requeue is refused while a
      // proposal is pending.
      if (task.leased || !matchesReview(task, input)) {
        throw RastaError.invalidStateTransition(
          'PaymentReconciliationTask',
          task.leased ? 'LEASED' : task.status,
          'PROPOSED',
          'The reviewed escalation is no longer current',
        );
      }
      const hold = await this.walletRepository.findActiveHold(tx, {
        walletId: wallet.id,
        organizationId: wallet.organizationId,
        reference: intent.id,
        referenceType: REFUND_HOLD_REFERENCE_TYPE,
      });
      refuseUnlessEffect(
        decideOperatorReconciliation(
          {
            kind: task.kind,
            intentStatus: intent.status,
            marker: intent.failureReason,
            walletStatus: wallet.status,
            refundHoldActive: hold !== null,
          },
          input.providerOutcome,
        ),
      );
      const pending = await this.pendingOf(tx, task.id);
      if (pending) throw RastaError.alreadyExists('PaymentReconciliationResolution', pending.id);

      const now = new Date();
      const proposed = await tx.paymentReconciliationResolution.create({
        data: {
          id: `PRR_${ulid()}`,
          organizationId,
          paymentIntentId,
          taskId: task.id,
          status: 'PENDING_APPROVAL',
          providerOutcome: input.providerOutcome,
          evidenceReference: input.evidenceReference,
          reason: input.reason,
          fourEyes,
          proposedBy: actor.userId,
          proposedByIssuer: actor.issuer,
          proposedBySubject: actor.subject,
          proposedAt: now,
          correlationId: getContext().correlationId,
          createdAt: now,
          updatedAt: now,
        },
      });
      await this.enqueueAction(tx, intent, task.kind, {
        action: 'PROPOSED',
        actor: actor.userId,
        requeueId: null,
        resolutionId: proposed.id,
        providerOutcome: proposed.providerOutcome,
        evidenceReference: proposed.evidenceReference,
        proposedBy: actor.userId,
      });
      if (fourEyes) return this.answered(tx, answer, { resolution: proposed, verdict: null });
      // Separation of duties configured off (development and test only): the
      // proposer is the approver, and the record says so. The creator was
      // proven apart above.
      return this.answered(
        tx,
        answer,
        await this.approveLocked(tx, intent, task, proposed, actor, input.reason),
      );
    });
    this.logAction(
      fourEyes ? 'PROPOSED' : 'PROPOSED_AND_APPLIED',
      paymentIntentId,
      resolution.id,
      actor.userId,
    );
    this.countEffect(verdict);
    return toResolutionView(resolution);
  }

  /** A second resolver's approval: the only step that moves money. */
  async approve(
    paymentIntentId: string,
    resolutionId: string,
    reason: string,
    answer?: IdempotentAnswer<ResolutionView>,
  ): Promise<ResolutionView> {
    const actor = this.authorize();
    const organizationId = getOrganizationId();
    const { resolution, verdict } = await this.prisma.transaction(async (tx) => {
      const intent = await this.lockIntent(tx, paymentIntentId, organizationId);
      const { proposed, task } = await this.decidable(tx, intent, resolutionId, actor, 'APPROVED');
      return this.answered(
        tx,
        answer,
        await this.approveLocked(tx, intent, task, proposed, actor, reason),
      );
    });
    this.logAction('APPROVED', paymentIntentId, resolution.id, actor.userId);
    this.countEffect(verdict);
    return toResolutionView(resolution);
  }

  /** A second resolver's rejection. Moves nothing; a new proposal may follow. */
  async reject(
    paymentIntentId: string,
    resolutionId: string,
    reason: string,
    answer?: IdempotentAnswer<ResolutionView>,
  ): Promise<ResolutionView> {
    const actor = this.authorize();
    const organizationId = getOrganizationId();
    const { resolution } = await this.prisma.transaction(async (tx) => {
      const intent = await this.lockIntent(tx, paymentIntentId, organizationId);
      const { proposed, task } = await this.decidable(tx, intent, resolutionId, actor, 'REJECTED');
      const decided = await this.decide(tx, proposed, 'REJECTED', actor, reason);
      await this.enqueueAction(tx, intent, task.kind, {
        action: 'REJECTED',
        actor: actor.userId,
        requeueId: null,
        resolutionId: decided.id,
        providerOutcome: decided.providerOutcome,
        evidenceReference: decided.evidenceReference,
        proposedBy: decided.proposedBy,
        fourEyes: decided.fourEyes,
      });
      return this.answered(tx, answer, { resolution: decided });
    });
    this.logAction('REJECTED', paymentIntentId, resolution.id, actor.userId);
    return toResolutionView(resolution);
  }

  // ==========================================================================

  /**
   * Stores the resolution as the request's answer, in the transaction that
   * decided it — so a failure after the commit replays it.
   */
  private async answered<O extends { resolution: PaymentReconciliationResolution }>(
    tx: ExtendedPrismaClient,
    answer: IdempotentAnswer<ResolutionView> | undefined,
    outcome: O,
  ): Promise<O> {
    await answer?.respond(tx, toResolutionView(outcome.resolution));
    return outcome;
  }

  /**
   * Runs the approved outcome through the reconciler's apply, then records
   * the decision — one transaction, so a refused apply leaves the resolution
   * pending and nothing moved.
   */
  private async approveLocked(
    tx: ExtendedPrismaClient,
    intent: PaymentIntent,
    task: Pick<
      PaymentReconciliationTask | OpenTaskRow,
      'id' | 'organizationId' | 'paymentIntentId' | 'kind' | 'attempts'
    >,
    proposed: PaymentReconciliationResolution,
    actor: OperatorActor,
    reason: string,
  ): Promise<{ resolution: PaymentReconciliationResolution; verdict: Verdict }> {
    let verdict: Verdict;
    try {
      verdict = await this.reconciler.apply(
        tx,
        {
          id: task.id,
          organizationId: task.organizationId,
          paymentIntentId: task.paymentIntentId,
          kind: task.kind,
          attempts: task.attempts,
        },
        this.tasks.operatorOwnershipOf(task),
        null,
        {
          actor: actor.userId,
          because: `approved operator resolution ${proposed.id} (evidence ${proposed.evidenceReference})`,
          operator: {
            outcome: proposed.providerOutcome,
            evidence: {
              resolutionId: proposed.id,
              proposedBy: proposed.proposedBy,
              approvedBy: actor.userId,
              evidenceReference: proposed.evidenceReference,
              fourEyes: proposed.fourEyes,
            },
          },
        },
        intent,
      );
    } catch (error) {
      if (error instanceof LeaseLost) throw sweeperHolds('APPROVED');
      throw error;
    }
    refuseUnlessEffect(verdict);
    const resolution = await this.decide(tx, proposed, 'APPROVED', actor, reason);
    return { resolution, verdict };
  }

  /** Both the pending proposal and its task must belong to the locked intent. */
  private async decidable(
    tx: ExtendedPrismaClient,
    intent: PaymentIntent,
    resolutionId: string,
    actor: OperatorActor,
    to: 'APPROVED' | 'REJECTED',
  ): Promise<{ proposed: PaymentReconciliationResolution; task: PaymentReconciliationTask }> {
    const proposed = await tx.paymentReconciliationResolution.findFirst({
      where: {
        id: resolutionId,
        paymentIntentId: intent.id,
        organizationId: intent.organizationId,
      },
    });
    if (!proposed) throw RastaError.notFound('PaymentReconciliationResolution', resolutionId);
    // Approval moves money, so separation must be provable: a person who
    // cannot be told apart (UNKNOWN) is refused. A rejection moves nothing and
    // stays possible (to clear a proposal); only the same person is refused.
    const mustProve = to === 'APPROVED';
    if (proposed.fourEyes) {
      const proposer = compareActors(
        {
          userId: proposed.proposedBy,
          issuer: proposed.proposedByIssuer,
          subject: proposed.proposedBySubject,
        },
        actor,
      );
      if (proposer === 'SAME') {
        throw separation('a resolution is decided by someone other than its proposer');
      }
      if (proposer === 'UNKNOWN' && mustProve) {
        throw actorIdentityUnknown('a resolution is decided by someone other than its proposer');
      }
    }
    assertNotCreator(intent, actor, { mustProve });
    if (proposed.status !== 'PENDING_APPROVAL') {
      throw RastaError.invalidStateTransition(
        'PaymentReconciliationResolution',
        proposed.status,
        to,
      );
    }
    const task = await tx.paymentReconciliationTask
      .findFirstOrThrow({
        where: {
          id: proposed.taskId,
          organizationId: intent.organizationId,
          paymentIntentId: intent.id,
        },
      })
      .catch((error: unknown) => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === PRISMA_RECORD_NOT_FOUND
        ) {
          return null;
        }
        throw error;
      });
    if (
      !task ||
      task.id !== proposed.taskId ||
      task.organizationId !== intent.organizationId ||
      task.paymentIntentId !== intent.id
    ) {
      throw RastaError.notFound('PaymentReconciliationResolution', resolutionId);
    }
    return { proposed, task };
  }

  /** Records the decision on a still-pending resolution, or refuses a concurrent second one. */
  private async decide(
    tx: ExtendedPrismaClient,
    proposed: PaymentReconciliationResolution,
    status: 'APPROVED' | 'REJECTED',
    actor: OperatorActor,
    reason: string,
  ): Promise<PaymentReconciliationResolution> {
    const now = new Date();
    const decision = {
      status,
      decidedBy: actor.userId,
      decidedByIssuer: actor.issuer,
      decidedBySubject: actor.subject,
      decidedAt: now,
      decisionReason: reason,
    };
    const { count } = await tx.paymentReconciliationResolution.updateMany({
      where: {
        id: proposed.id,
        organizationId: proposed.organizationId,
        status: 'PENDING_APPROVAL',
      },
      data: { ...decision, updatedAt: now },
    });
    if (count !== 1) {
      throw RastaError.invalidStateTransition('PaymentReconciliationResolution', 'DECIDED', status);
    }
    return { ...proposed, ...decision, updatedAt: now };
  }

  /** The intent, row-locked first (the one lock order), in the caller's organization. */
  private async lockIntent(
    tx: ExtendedPrismaClient,
    paymentIntentId: string,
    organizationId: string,
  ): Promise<PaymentIntent> {
    const status = await this.payments.lockIntent(tx, paymentIntentId, organizationId);
    if (status === undefined) throw RastaError.notFound('PaymentIntent', paymentIntentId);
    const intent = await tx.paymentIntent.findFirstOrThrow({
      where: { id: paymentIntentId, organizationId },
    });
    if (
      intent.id !== paymentIntentId ||
      intent.organizationId !== organizationId ||
      intent.status !== status
    ) {
      throw RastaError.internal('Inconsistent reconciliation intent');
    }
    return intent;
  }

  private pendingOf(tx: ExtendedPrismaClient, taskId: string) {
    return tx.paymentReconciliationResolution.findFirst({
      where: { taskId, status: 'PENDING_APPROVAL' },
    });
  }

  private async enqueueAction(
    tx: ExtendedPrismaClient,
    intent: PaymentIntent,
    kind: PaymentReconciliationKind,
    action: {
      action: 'REQUEUED' | 'PROPOSED' | 'REJECTED';
      actor: string;
      requeueId: string | null;
      resolutionId: string | null;
      providerOutcome: OperatorProviderOutcome | null;
      evidenceReference: string | null;
      proposedBy: string | null;
      fourEyes?: boolean;
    },
  ): Promise<void> {
    await this.ledger.enqueue(tx, {
      eventName: ECONOMIC_EVENTS.PAYMENT_RECONCILIATION_OPERATOR_ACTION,
      aggregateId: intent.id,
      organizationId: intent.organizationId,
      payload: {
        paymentIntentId: intent.id,
        organizationId: intent.organizationId,
        walletId: intent.walletId,
        kind,
        ...action,
        fourEyes: action.fourEyes ?? this.fourEyes,
        amountMinor: formatMinor(intent.amountMinor),
        currency: intent.currency,
        provider: this.provider.name,
        simulated: this.provider.simulated,
        occurredAt: new Date().toISOString(),
      },
    });
  }

  /**
   * The caller, if they may resolve: a person (never a service), not the
   * oversight role, holding one of the configured resolver roles — and
   * carrying the platform user id (`rasta_uid`). Fails closed otherwise.
   *
   * Without `rasta_uid` the auth guard falls back to the IdP subject for
   * `userId`, which is how one person comes to hold two user ids (Codex on
   * #175, HIGH 1). The guard says which it was (`platformUserId`, #188); a
   * token without the claim, or a context with no verified issuer and subject,
   * is refused here. Nothing is guessed from the values: a platform id that
   * happens to equal the subject is a platform id. Public so the controller
   * can ask it before an idempotent replay is answered (MED 3).
   */
  authorize(): OperatorActor {
    const context = getContext();
    assertNotAuditor();
    const allowed = this.env.ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES;
    if (
      context.authType !== 'USER' ||
      !context.userId ||
      !allowed.some((role) => context.roles.includes(role))
    ) {
      throw RastaError.forbidden('Only a payment reconciliation resolver may do this');
    }
    const { userId, issuer, subject } = currentActor();
    if (context.platformUserId !== true || issuer === null || subject === null) {
      throw RastaError.forbidden(
        'A payment reconciliation resolver must be signed in with a platform user id',
      );
    }
    return { userId, issuer, subject };
  }

  /** Ids and a fixed action code only: no reason, no evidence text (S-09). */
  private logAction(action: string, paymentIntentId: string, recordId: string, actor: string) {
    this.logger.warn(
      `Payment reconciliation operator action ${action}: payment intent ${paymentIntentId}, ` +
        `record ${recordId}, actor ${actor}`,
    );
  }

  /** Confirmed effects only, after the approval transaction commits. */
  private countEffect(verdict: Verdict | null): void {
    if (verdict?.action !== 'FAIL_UNCREDITED' && verdict?.action !== 'RECORD_REFUNDED') return;
    paymentIntentsTotal.inc({
      service: SERVICE_NAME,
      provider: this.provider.name,
      simulated: String(this.provider.simulated),
      outcome: verdict.action === 'RECORD_REFUNDED' ? 'REFUNDED' : 'FAILED',
    });
  }
}

/** Only an outcome that moves the intent on may be proposed or approved. */
function refuseUnlessEffect(verdict: Verdict): void {
  switch (verdict.action) {
    case 'RECORD_REFUNDED':
    case 'RETURN_HOLD':
    case 'FAIL_UNCREDITED':
    case 'MARK_CREDITABLE':
      return;
    case 'DEFER':
      throw RastaError.businessRule(
        'The wallet is not active: a refund is not taken out of it. Reactivate it first, ' +
          'or record what the evidence shows when it is.',
        { outcome: verdict.outcome },
      );
    default:
      throw RastaError.invalidStateTransition(
        'PaymentReconciliationTask',
        verdict.action,
        'RESOLVED',
        'The payment is no longer in a state this resolution applies to',
      );
  }
}

function matchesReview(
  task: OpenTaskRow,
  input: Pick<RequeueDto, 'expectedTaskId' | 'expectedEscalatedAt'>,
): boolean {
  return (
    task.status === 'ESCALATED' &&
    task.id === input.expectedTaskId &&
    task.escalatedAt != null &&
    task.escalatedAt.toISOString() === input.expectedEscalatedAt
  );
}

function noOpenTask(to: string): RastaError {
  return RastaError.invalidStateTransition(
    'PaymentReconciliationTask',
    'NONE',
    to,
    'This payment has no open reconciliation task',
  );
}

function sweeperHolds(to: string): RastaError {
  return RastaError.invalidStateTransition(
    'PaymentReconciliationTask',
    'LEASED',
    to,
    'The reconciler is working on this payment now, or its task is no longer open; try again',
  );
}

function separation(why: string): RastaError {
  return RastaError.forbidden(`Separation of duties: ${why}`);
}

/**
 * The intent's creator is not `actor`, by `compareActors` (#188, part C) on
 * the creator's recorded issuer and subject and on `created_by` — their user
 * id, or their IdP subject when their token carried no `rasta_uid`.
 *
 * The same person is refused (`403`). One who cannot be told apart — an intent
 * created before the identity was recorded, by a caller with no subject, or
 * under another issuer — is refused where separation must be proven (an
 * approval moves money): `422 ACTOR_IDENTITY_UNKNOWN`, never assumed. This
 * replaces `CREATOR_IDENTITY_UNKNOWN` (runbook payment-refund-stuck § 4-2).
 */
function assertNotCreator(
  intent: PaymentIntent,
  actor: OperatorActor,
  options: { mustProve: boolean },
): void {
  const creator: ActorIdentity = {
    userId: intent.createdBy,
    issuer: intent.createdByIssuer,
    subject: intent.createdBySubject,
  };
  const comparison = compareActors(creator, actor);
  if (comparison === 'SAME') throw separation('the payment’s creator may not resolve it');
  if (comparison === 'UNKNOWN' && options.mustProve) {
    throw actorIdentityUnknown('the payment’s creator may not resolve it');
  }
}

function toResolutionView(row: PaymentReconciliationResolution): ResolutionView {
  return {
    id: row.id,
    paymentIntentId: row.paymentIntentId,
    taskId: row.taskId,
    status: row.status,
    providerOutcome: row.providerOutcome,
    evidenceReference: row.evidenceReference,
    reason: row.reason,
    fourEyes: row.fourEyes,
    proposedBy: row.proposedBy,
    proposedAt: row.proposedAt.toISOString(),
    decidedBy: row.decidedBy,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decisionReason: row.decisionReason,
  };
}

function toTaskView(row: PaymentReconciliationTask): ReconciliationTaskView {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    lastOutcome: row.lastOutcome,
    escalatedAt: row.escalatedAt?.toISOString() ?? null,
    resolution: row.resolution,
    resolvedBy: row.resolvedBy,
    doneAt: row.doneAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}
