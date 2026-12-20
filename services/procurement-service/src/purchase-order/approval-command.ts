import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { plainText } from '@rasta/contracts';
import { currentActor, getContext, RastaError } from '@rasta/nest-common';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { canonicalText } from '../quotation/dto';
import type { OpeningMemberships } from '../rfq/opening-memberships.client';
import type { DatabaseClock } from '../shared/clock';
import type { IdempotencyStore, IdempotentRequest } from '../shared/idempotency';
import { prepareApprovalActor } from './approval-actors';
import { prepareApprovalDecision } from './approval-round';
import { assertApprovalTermsCurrent } from './approval-terms';

const ENDPOINT = 'POST /v1/purchase-order-approvals/{id}/decision';
const RESOURCE = 'PurchaseOrderApproval';
export const APPROVAL_DEPENDENCIES = Symbol('APPROVAL_DEPENDENCIES');

type Decide = Awaited<ReturnType<typeof prepareApprovalDecision>>;
type Transition = ReturnType<Decide>;
type Target = Parameters<typeof prepareApprovalDecision>[0] & { readonly rfqId: string };
type Scope = Target & {
  readonly authorityOrganizationId: string;
  readonly roles: readonly string[];
  readonly actor: Transition['step']['actor'];
};
type Evidence = {
  readonly round: Parameters<Decide>[0];
  readonly selection: Parameters<Decide>[1];
  readonly evaluatedAt: Date;
  readonly standingAsOf: string;
  readonly qualifiedIds: readonly string[];
  readonly opened: Parameters<Decide>[2];
};
type Receipt = Readonly<{
  approvalId: string;
  stepOrder: number;
  decision: Transition['step']['decision'];
}>;
type Audit = Receipt &
  Readonly<{
    organizationId: string;
    authorityOrganizationId: string;
    rfqId: string;
    actorId: string;
    decidedAt: string;
    requestId: string;
    correlationId: string;
  }>;

export interface ApprovalDependencies {
  readonly access: ProcurementAccess;
  readonly memberships: Pick<OpeningMemberships, 'read'>;
  readonly env: ProcurementEnv;
  readonly prisma: Pick<PrismaService, 'transaction'>;
  readonly clock: Pick<DatabaseClock, 'now'>;
  readonly store: Pick<IdempotencyStore, 'execute'>;
  /** Scope every read by buyer, RFQ, approval and signed authority/role on the named step.
   * Fetch remote proofs here. Under lock verify them against local rows, including all bidders. */
  prepare(scope: Scope): Promise<{
    lockRfq(tx: ExtendedPrismaClient): Promise<boolean>;
    lockRoundAndVerify(tx: ExtendedPrismaClient): Promise<Evidence | null>;
  }>;
  /** Append step evidence and advance only the scoped pending round at the pinned step. */
  record(tx: ExtendedPrismaClient, scope: Scope, transition: Transition): Promise<number>;
  issue(
    tx: ExtendedPrismaClient,
    scope: Scope,
    evidence: Evidence,
    final: Extract<Transition, { status: 'APPROVED' }>,
  ): Promise<void>;
  /** Record denied access independently after rollback, using only the signed caller context. */
  auditRefusal(approvalId: string, code: RastaError['code']): Promise<void>;
  /** Transactional audit outbox. Propagate failures to abort the decision. */
  enqueueAudit(tx: ExtendedPrismaClient, audit: Audit): Promise<void>;
}

// Snapshot the canonical body for hashing before any await. The decision helper validates
// the domain constraints, including the code-point limit, before a claim can be made.
const body = z.strictObject({
  decision: z.enum(['GRANT', 'REJECT']),
  reason: plainText().overwrite(canonicalText).optional(),
});

@Injectable()
export class ApprovalCommand {
  constructor(@Inject(APPROVAL_DEPENDENCIES) private readonly deps: ApprovalDependencies) {}

  /** Target is the server's authority-scoped observation, including the original step on retry. */
  async execute(
    { id, organizationId, rfqId, currentStepOrder }: Target,
    input: unknown,
    request: IdempotentRequest,
  ): Promise<Receipt> {
    const target = { id, organizationId, rfqId, currentStepOrder };
    try {
      return await this.run(target, input, request);
    } catch (error) {
      if (error instanceof RastaError) await this.deps.auditRefusal(id, error.code);
      throw error;
    }
  }

  private async run(target: Target, input: unknown, request: IdempotentRequest): Promise<Receipt> {
    const parsed = body.safeParse(input);
    if (!parsed.success) throw RastaError.validation([]);
    const { access, memberships, env, store } = this.deps;
    const { id, organizationId, rfqId, currentStepOrder } = target;
    const decide = await prepareApprovalDecision(target, parsed.data, access, memberships, env);
    const {
      organizationId: authorityOrganizationId,
      roles,
      requestId,
      correlationId,
    } = getContext();
    if (!authorityOrganizationId) throw RastaError.notFound(RESOURCE);
    const actor = currentActor({ requirePlatformUserId: true });
    const scope = { ...target, authorityOrganizationId, roles: [...roles], actor };
    const receipt: Receipt = {
      approvalId: id,
      stepOrder: currentStepOrder,
      decision: parsed.data.decision === 'GRANT' ? 'APPROVED' : 'REJECTED',
    };

    const { result } = await store.execute<Receipt>(
      ENDPOINT,
      request,
      { target, actor, command: parsed.data },
      HttpStatus.OK,
      (fence) =>
        this.locked(
          scope,
          async (tx, evidence, now) => {
            const transition = decide(evidence.round, evidence.selection, evidence.opened, now);
            const changed = await this.deps.record(tx, scope, transition);
            if (changed !== 1) throw new RastaError('CONFLICT', 'Purchase order approval changed');
            await this.deps.enqueueAudit(tx, {
              ...receipt,
              organizationId,
              authorityOrganizationId,
              rfqId,
              actorId: transition.step.actor.userId,
              decidedAt: transition.step.decidedAt,
              requestId,
              correlationId,
            });
            if (transition.status === 'APPROVED')
              await this.deps.issue(tx, scope, evidence, transition);
            return fence.complete(tx, receipt, id);
          },
          fence.hold,
        ),
      {
        project: async (stored, targetId) => {
          if (targetId !== id || !isDeepStrictEqual(stored, receipt))
            throw RastaError.internal('Invalid approval receipt');
          const authorize = await prepareApprovalActor(access, memberships, env);
          return this.locked(scope, async (_tx, { round, selection, opened }, now) => {
            // Recheck standing and conflicts at the original ordinal, excluding this
            // actor's own completed step and any subsequent decisions from the prefix.
            const previous = round.previous.filter((step) => step.stepOrder < currentStepOrder);
            authorize({ ...round, currentStepOrder, previous }, now);
            assertApprovalTermsCurrent(round.terms, selection, opened);
            return receipt;
          });
        },
      },
    );
    return result;
  }

  private async locked(
    scope: Scope,
    work: (tx: ExtendedPrismaClient, evidence: Evidence, now: Date) => Promise<Receipt>,
    hold?: (tx: ExtendedPrismaClient) => Promise<void>,
  ): Promise<Receipt> {
    const prepared = await this.deps.prepare(scope);
    return this.deps.prisma.transaction(
      async (tx) => {
        await hold?.(tx);
        if (!(await prepared.lockRfq(tx))) throw RastaError.notFound(RESOURCE);
        const evidence = await prepared.lockRoundAndVerify(tx);
        if (!evidence) throw RastaError.notFound(RESOURCE);
        const { round, selection } = evidence;
        if (
          round.id !== scope.id ||
          round.terms.organizationId !== scope.organizationId ||
          round.terms.rfqId !== scope.rfqId ||
          selection.organizationId !== scope.organizationId ||
          selection.rfqId !== scope.rfqId ||
          !round.policy.steps.some(
            (step) =>
              step.stepOrder === scope.currentStepOrder &&
              step.authorityOrganizationId === scope.authorityOrganizationId &&
              scope.roles.includes(step.role),
          )
        )
          throw RastaError.notFound(RESOURCE);
        return work(tx, evidence, await this.deps.clock.now(tx));
      },
      { timeoutMs: this.deps.env.PROCUREMENT_RFQ_OPEN_TIMEOUT_MS },
    );
  }
}
