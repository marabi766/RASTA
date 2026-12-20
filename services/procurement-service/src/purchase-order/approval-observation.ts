import { isDeepStrictEqual } from 'node:util';
import { currentActor, getContext, RastaError } from '@rasta/nest-common';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { IdempotentRequest } from '../shared/idempotency';
import {
  createResolveApprovalDecisionTarget,
  type ReadApprovalDecisionObservations,
} from './approval-decision-target';
import {
  getApproverInboxDetail,
  type ApprovalDetail,
  type ApproverInboxDependencies,
} from './approver-inbox';

export const APPROVAL_OBSERVATIONS = Symbol('APPROVAL_OBSERVATIONS');

type Scope = Parameters<ReadApprovalDecisionObservations>[0];

export interface ApprovalObservationRepository {
  /** Under the buyer/RFQ and approval locks, require the same pending request,
   * terms and applicable step for this authority. Attach the immutable request
   * and step from storage. Atomically bind (approval ID, key) once, including
   * the full signed scope. Never update or disclose a different scope's row.
   * Audit the first insert in this transaction without logging terms or key.
   * Return the original observation on retry, or no rows on conflict. */
  appendOnce(
    tx: ExtendedPrismaClient,
    scope: Scope,
    detail: ApprovalDetail,
    audit: { requestId: string; correlationId: string },
  ): ReturnType<ReadApprovalDecisionObservations>;
  readonly read: ReadApprovalDecisionObservations;
}

export async function captureApprovalObservation(
  deps: ApproverInboxDependencies,
  repository: ApprovalObservationRepository,
  id: string,
  reviewed: ApprovalDetail,
  request: IdempotentRequest,
): Promise<void> {
  // Detail rechecks live membership, conflicts and the current step on every
  // attempt. It independently audits its own refusals.
  const detail = await getApproverInboxDetail(deps, id);
  const { organizationId, userId, requestId, correlationId, authType, roles } = getContext();
  const unavailable = RastaError.notFound('PurchaseOrderApproval');
  const expired = new RastaError('REPLAY_WINDOW_CLOSED', 'The approval review window has closed');
  try {
    if (authType !== 'USER' || !organizationId || !isDeepStrictEqual(detail, reviewed))
      throw unavailable;
    const actor = currentActor({ requirePlatformUserId: true });
    if (!actor.issuer || !actor.subject) throw unavailable;
    const scope: Scope = Object.freeze({
      id,
      authorityOrganizationId: organizationId,
      roles: Object.freeze([...new Set(roles)].sort()),
      actor,
      key: request.key,
    });
    Object.freeze(detail.terms);
    Object.freeze(detail);

    await deps.prisma.transaction(async (tx) => {
      const checkWindow = async (): Promise<void> => {
        if (request.replayDeadlineMs === undefined) return;
        const now = await deps.clock.now(tx);
        if (!(now.getTime() <= request.replayDeadlineMs)) throw expired;
      };
      await checkWindow();
      const rows = await repository.appendOnce(tx, scope, detail, { requestId, correlationId });
      // Validate the winner using the decision reader's contract before commit.
      // Even a valid original row may refer to a different review or ordinal.
      const resolve = createResolveApprovalDecisionTarget(async () => rows);
      if (!(await resolve(scope)) || !isDeepStrictEqual(rows[0]?.detail, detail)) throw unavailable;
      await checkWindow();
    });
  } catch (error) {
    const failure =
      error instanceof RastaError && (error === unavailable || error === expired)
        ? error
        : RastaError.internal('Could not record approval review');
    try {
      await deps.auditInboxRefusal({
        organizationId,
        userId,
        requestId,
        correlationId,
        code: failure.code,
      });
    } catch {
      throw RastaError.internal('Could not audit approval review');
    }
    throw failure;
  }
}
