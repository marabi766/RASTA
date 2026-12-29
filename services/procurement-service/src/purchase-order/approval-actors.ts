import { amountMinorSchema } from '@rasta/contracts';
import {
  actorIdentityUnknown,
  assertDistinctActors,
  compareActors,
  currentActor,
  getContext,
  RastaError,
  type ActorIdentity,
} from '@rasta/nest-common';
import type { ProcurementAccess } from '../access/access';
import { rfqEnabled, type ProcurementEnv } from '../config/env';
import { policyCommand, policyDraft, policyId, type PolicyStep } from '../policy/dto';
import { WORKFLOW, type PolicySnapshot } from '../policy/policy.state-machine';
import { assertFreshMemberships, type OpeningMemberships } from '../rfq/opening-memberships.client';
import type { ApprovalTerms } from './approval-terms';

const RESOURCE = 'PurchaseOrderApproval';
const excluded = new Set(['AUDITOR', 'SYSTEM_ADMIN', 'SUPPLIER']);

type StepActor = Readonly<{ stepOrder: number; actor: ActorIdentity }>;

interface PendingRound {
  readonly policy: PolicySnapshot;
  readonly terms: Pick<ApprovalTerms, 'organizationId' | 'supplierOrganizationId' | 'amountMinor'>;
  readonly requester: ActorIdentity;
  readonly currentStepOrder: number;
  readonly previous: readonly (StepActor & { readonly decision: 'APPROVED' })[];
  /** All locked bids, including withdrawals. */
  readonly bidderOrganizationIds: readonly string[];
  /** From verified evaluation evidence for this actor, including the frozen evaluator. */
  readonly selectorConflict: boolean;
}

/** Only a proven conflict with the current actor may be omitted from a list. */
export class ApprovalActorConflict extends RastaError {}

function stale(): never {
  const message = 'Purchase order approval changed';
  throw new RastaError('CONFLICT', message, {
    details: [{ path: 'purchaseOrder', code: 'APPROVAL_STALE', message }],
    internalContext: { refusals: ['APPROVAL_STALE'] },
  });
}

export function applicableApprovalSteps({
  policy,
  terms,
}: Pick<PendingRound, 'policy' | 'terms'>): readonly PolicyStep[] {
  const { organizationId, steps } = policy;
  if (organizationId !== terms.organizationId || policy.workflowKey !== WORKFLOW)
    throw RastaError.notFound(RESOURCE);
  if (
    !policyId.safeParse(policy.policyId).success ||
    !policyCommand.shape.expectedVersion.safeParse(policy.policyVersion).success
  )
    stale();
  const draft = policyDraft.safeParse({
    organizationId,
    steps: steps.map(({ stepOrder, ...step }, index) => {
      if (stepOrder !== index + 1) stale();
      return step;
    }),
  });
  const amount = amountMinorSchema.safeParse(terms.amountMinor);
  if (!draft.success || !amount.success || BigInt(amount.data) <= 0n) stale();
  const total = BigInt(amount.data);
  return steps.filter(
    ({ minAmountMinor, maxAmountMinor }) =>
      (minAmountMinor === undefined || total >= BigInt(minAmountMinor)) &&
      (maxAmountMinor === undefined || total < BigInt(maxAmountMinor)),
  );
}

/**
 * ADR-070 §6. Read identity before the transaction. Invoke the returned check in this
 * request under lock with database time, the stored pending round and verified RFQ
 * evidence. No client-supplied history, policy or amount. Only identifies the actor
 * for one step. The caller owns decision persistence, audit and single consumption.
 */
export async function prepareApprovalActor(
  access: ProcurementAccess,
  memberships: Pick<OpeningMemberships, 'read'>,
  env: ProcurementEnv,
): Promise<(round: PendingRound, now: Date) => StepActor> {
  access.assertProcurementEnabled();
  if (!rfqEnabled(env.RASTA_PROVINCE_PROFILE)) throw RastaError.forbidden();
  const context = getContext();
  const { organizationId, roles, organizationIds } = context;
  if (context.authType !== 'USER' || !organizationId || roles.some((role) => excluded.has(role)))
    throw RastaError.notFound(RESOURCE);
  const actor = currentActor({ requirePlatformUserId: true });
  const live = await memberships.read(actor.userId);
  const membership = live.memberships.find((item) => item.organizationId === organizationId);
  if (!membership || membership.roles.some((role) => excluded.has(role)))
    throw RastaError.notFound(RESOURCE);

  return (round, now) => {
    if (getContext() !== context) throw RastaError.notFound(RESOURCE);
    const { previous, currentStepOrder, bidderOrganizationIds } = round;
    const step = round.policy.steps.find((item) => item.stepOrder === currentStepOrder);
    if (
      !step ||
      step.authorityOrganizationId !== organizationId ||
      !roles.includes(step.role) ||
      !membership.roles.includes(step.role)
    )
      throw RastaError.notFound(RESOURCE);

    assertFreshMemberships(live.asOf, now, env);
    const steps = applicableApprovalSteps(round);
    if (
      steps[previous.length] !== step ||
      !bidderOrganizationIds.includes(round.terms.supplierOrganizationId)
    )
      stale();
    const actors = [round.requester];
    for (const [index, prior] of previous.entries()) {
      if (prior.decision !== 'APPROVED' || prior.stepOrder !== steps[index].stepOrder) stale();
      actors.push(prior.actor);
    }
    const separation = 'Each purchase order step requires a distinct person';
    let sameActor = false;
    for (const [index, person] of actors.entries()) {
      if (!person) throw actorIdentityUnknown(RESOURCE);
      for (const earlier of actors.slice(0, index))
        assertDistinctActors(earlier, person, separation);
      const comparison = compareActors(person, actor);
      if (comparison === 'UNKNOWN') throw actorIdentityUnknown(separation);
      if (comparison === 'SAME') sameActor = true;
    }
    const organizations = new Set([
      ...organizationIds,
      ...live.memberships.map((item) => item.organizationId),
    ]);
    // The evaluator flag also covers missing or incomparable identity evidence.
    const uncertainEvaluator =
      env.PROCUREMENT_COI_RULES.includes('SELECTOR_NOT_EVALUATOR') &&
      round.selectorConflict !== false;
    if (uncertainEvaluator || bidderOrganizationIds.some((id) => organizations.has(id))) {
      const Refusal = uncertainEvaluator ? RastaError : ApprovalActorConflict;
      throw new Refusal('FORBIDDEN', 'Approval is not permitted', {
        details: [
          { path: 'purchaseOrder', code: 'CONFLICT_OF_INTEREST', message: 'Conflict of interest' },
        ],
      });
    }
    if (sameActor)
      throw new ApprovalActorConflict('FORBIDDEN', `Separation of duties: ${separation}`);
    return Object.freeze({ stepOrder: step.stepOrder, actor });
  };
}
