import { currentActor, getContext, RastaError, runUnscoped } from '@rasta/nest-common';
import { isDeepStrictEqual } from 'node:util';
import type { ApprovalDependencies } from './approval-command';

type RecordDecision = ApprovalDependencies['record'];
type Transaction = Parameters<RecordDecision>[0];
type Transition = Parameters<RecordDecision>[2];

type DecisionEvidence = Readonly<{
  organizationId: string;
  rfqId: string;
  approvalId: string;
  authorityOrganizationId: string;
  role: string;
  stepOrder: number;
  actor: Transition['step']['actor'];
  decision: Transition['step']['decision'];
  reason: string | null;
  decidedAt: string;
  requestId: string;
  correlationId: string;
}>;

/** Insert exactly one immutable decision for this buyer, approval and ordinal on tx. */
export type AppendApprovalEvidence = (
  tx: Transaction,
  evidence: DecisionEvidence,
) => Promise<number>;

const ACCESS =
  'ADR-070 §6: buyer and RFQ are explicit. The signed authority and role must own the pending step.';

type LockedStep = { role: string; nextOrder: number | null };

// Requires an append-only table keyed by (organization_id, approval_id, step_order)
// and bound to the same buyer, RFQ and request. Never overwrite a prior decision.
const appendEvidence: AppendApprovalEvidence = (tx, evidence) =>
  runUnscoped(
    ACCESS,
    () => tx.$executeRaw`
      INSERT INTO purchase_order_approval_decision
        (organization_id, rfq_id, approval_id, step_order, authority_organization_id,
         step_role, actor, decision, reason, decided_at, request_id, correlation_id)
      VALUES (${evidence.organizationId}, ${evidence.rfqId}, ${evidence.approvalId},
        ${evidence.stepOrder}, ${evidence.authorityOrganizationId}, ${evidence.role},
        ${JSON.stringify(evidence.actor)}::jsonb, ${evidence.decision}, ${evidence.reason},
        ${evidence.decidedAt}::timestamptz, ${evidence.requestId}, ${evidence.correlationId})`,
  );

function matches(step: LockedStep, transition: Transition): boolean {
  if (transition.step.decision === 'REJECTED')
    return transition.status === 'REJECTED' && transition.currentStepOrder === null;
  if (transition.step.decision !== 'APPROVED') return false;
  if (step.nextOrder === null)
    return transition.status === 'APPROVED' && transition.currentStepOrder === null;
  return (
    transition.status === 'PENDING' &&
    step.nextOrder > transition.step.stepOrder &&
    transition.currentStepOrder === step.nextOrder
  );
}

/**
 * Called after ApprovalCommand has locked the RFQ and verified the round, live
 * memberships, separation of duties and terms. Recheck the write predicate on
 * the same transaction. The command owns audit, idempotency and commit.
 *
 * Registration requires durable step storage and a transition-capable request
 * table. The original immutable request schema must fail closed.
 */
export function createRecordApprovalDecision(
  append: AppendApprovalEvidence = appendEvidence,
): RecordDecision {
  return async (tx, scope, transition) => {
    const { organizationId, id, rfqId, currentStepOrder, authorityOrganizationId } = scope;
    const { authType, organizationId: authority, roles, requestId, correlationId } = getContext();
    if (authType !== 'USER' || !authority || authority !== authorityOrganizationId) return 0;
    const actor = currentActor({ requirePlatformUserId: true });
    const allowed = roles.filter((role) => scope.roles.includes(role));
    const { stepOrder, decision, reason, decidedAt } = transition.step;
    if (
      !allowed.length ||
      !isDeepStrictEqual(actor, scope.actor) ||
      !isDeepStrictEqual(actor, transition.step.actor) ||
      stepOrder !== currentStepOrder
    )
      return 0;

    try {
      // WITH ORDINALITY is one-based. The same index in the zero-based JSON
      // array addresses the next applicable step, including threshold gaps.
      const rows = await runUnscoped(
        ACCESS,
        () => tx.$queryRaw<LockedStep[]>`
        SELECT s.item ->> 'role' AS role,
               (r.steps -> s.ordinal::int ->> 'stepOrder')::int AS "nextOrder"
        FROM purchase_order_approval_request AS r
        CROSS JOIN LATERAL jsonb_array_elements(r.steps) WITH ORDINALITY AS s(item, ordinal)
        WHERE r.organization_id = ${organizationId} AND r.rfq_id = ${rfqId} AND r.id = ${id}
          AND r.status = 'PENDING' AND r.current_step_order = ${currentStepOrder}
          AND s.item -> 'stepOrder' = to_jsonb(r.current_step_order)
          AND (SELECT count(*) FROM jsonb_array_elements(r.steps) AS candidate(item)
               WHERE candidate.item -> 'stepOrder' = s.item -> 'stepOrder') = 1
          AND s.item ->> 'authorityOrganizationId' = ${authorityOrganizationId}
          AND s.item ->> 'role' = ANY(${allowed}::text[])
          AND (s.ordinal = jsonb_array_length(r.steps)
               OR jsonb_typeof(r.steps -> s.ordinal::int -> 'stepOrder') = 'number')
        FOR UPDATE OF r`,
      );
      const locked = rows[0];
      if (
        rows.length !== 1 ||
        !locked ||
        !allowed.includes(locked.role) ||
        !matches(locked, transition)
      )
        return 0;

      const inserted = await append(tx, {
        organizationId,
        rfqId,
        approvalId: id,
        authorityOrganizationId,
        role: locked.role,
        stepOrder,
        actor,
        decision,
        reason,
        decidedAt,
        requestId,
        correlationId,
      });
      if (inserted !== 1) throw RastaError.internal('Invalid approval evidence count');

      const changed = await runUnscoped(
        ACCESS,
        () => tx.$executeRaw`
        UPDATE purchase_order_approval_request AS r
        SET status = ${transition.status}, current_step_order = ${transition.currentStepOrder}
        WHERE organization_id = ${organizationId} AND rfq_id = ${rfqId} AND id = ${id}
          AND status = 'PENDING' AND current_step_order = ${currentStepOrder}
          AND steps @> ${JSON.stringify([{ stepOrder, authorityOrganizationId, role: locked.role }])}::jsonb
          AND EXISTS (
            SELECT 1 FROM purchase_order_approval_decision AS d
            WHERE d.organization_id = r.organization_id AND d.rfq_id = r.rfq_id
              AND d.approval_id = r.id AND d.step_order = r.current_step_order
              AND d.authority_organization_id = ${authorityOrganizationId} AND d.step_role = ${locked.role}
              AND d.actor = ${JSON.stringify(actor)}::jsonb AND d.decision = ${decision}
              AND d.reason IS NOT DISTINCT FROM ${reason}::text
              AND d.decided_at = ${decidedAt}::timestamptz
              AND d.request_id = ${requestId} AND d.correlation_id = ${correlationId}
          )`,
      );
      if (changed !== 1) throw RastaError.internal('Invalid approval transition count');
      return changed;
    } catch {
      // A failure after the append must abort the transaction. Prisma errors
      // may contain private evidence, including the decision reason.
      throw RastaError.internal('Could not record purchase order approval decision');
    }
  };
}
