import { Inject, Injectable } from '@nestjs/common';
import { organizationIdSchema } from '@rasta/contracts';
import {
  actorIdentityUnknown,
  assertDistinctActors,
  currentActor,
  getContext,
  RastaError,
  type ActorIdentity,
} from '@rasta/nest-common';
import { ProcurementAccess, assertNotAuditor } from '../access/access';
import { rfqEnabled, type ProcurementEnv } from '../config/env';
import { ruleRefusal } from '../shared/refusal';
import { ENV } from '../tokens';
import { policyCommand, policyDraft, policyRejection, validate } from './dto';
import { PolicyHierarchy } from './policy-hierarchy.client';
import {
  assertTransition,
  PLATFORM,
  UNION,
  RESOURCE,
  WORKFLOW,
  type PolicyRecord,
  type PolicyView,
  type PolicySnapshot,
} from './policy.state-machine';

export interface PolicyScope {
  readonly workflowKey: typeof WORKFLOW;
  readonly organizationId: string;
  readonly authored: boolean;
  readonly governed: boolean;
}

function fourEyes(policy: PolicyRecord, reviewer: ActorIdentity | null): void {
  if (!reviewer || !policy.submittedBy) throw actorIdentityUnknown(RESOURCE);
  assertDistinctActors(policy.author, reviewer, 'Policy authors cannot review their own policies');
  assertDistinctActors(
    policy.submittedBy,
    reviewer,
    'Reviewers cannot decide policies they submitted',
  );
}

function transition(
  policy: PolicyRecord,
  status: PolicyView['status'],
  expectedVersion: number,
  fields: Partial<Pick<PolicyView, 'submittedAt' | 'decidedAt' | 'rejectionReason'>> = {},
  evidence: Partial<Pick<PolicyRecord, 'submittedBy' | 'decidedBy' | 'hierarchyVersion'>> = {},
): PolicyRecord {
  assertTransition(policy, status, expectedVersion);
  const view = Object.freeze({ ...policy.view, ...fields, status, version: expectedVersion + 1 });
  return Object.freeze({ ...policy, ...evidence, view });
}

/**
 * ADR-070 §6. The caller supplies trusted records, allocated identifiers and database time.
 * Revalidate the inputs under lock after remote checks, before committing any change.
 */
@Injectable()
export class PurchaseOrderPolicies {
  constructor(
    private readonly access: ProcurementAccess,
    @Inject(PolicyHierarchy) private readonly hierarchy: Pick<PolicyHierarchy, 'withinVersion'>,
    @Inject(ENV) private readonly env: ProcurementEnv,
  ) {}

  async draft(
    input: unknown,
    allocation: { id: string; policyVersion: number },
    now: Date,
  ): Promise<PolicyRecord> {
    return (await this.prepareDraft(input))(allocation, now);
  }

  async prepareDraft(
    input: unknown,
  ): Promise<(allocation: { id: string; policyVersion: number }, now: Date) => PolicyRecord> {
    const author = this.person();
    const { role: authorRole, organizationId: authorOrganizationId } = this.writer();
    const { organizationId, steps } = validate(policyDraft, input);
    const hierarchyVersion = await this.confirm(authorRole, authorOrganizationId, organizationId);
    return ({ id, policyVersion }, now) => {
      const createdAt = now.toISOString();
      const view: PolicyView = Object.freeze({
        id,
        organizationId,
        authorOrganizationId,
        workflowKey: WORKFLOW,
        status: 'DRAFT',
        version: 1,
        createdAt,
        submittedAt: null,
        decidedAt: null,
        rejectionReason: null,
        steps: Object.freeze(
          steps.map((step, index) => Object.freeze({ ...step, stepOrder: index + 1 })),
        ),
      });
      return Object.freeze({
        view,
        policyVersion,
        authorRole,
        author,
        submittedBy: null,
        decidedBy: null,
        hierarchyVersion,
      });
    };
  }

  /** Apply these predicates in the query, before pagination or counting. */
  listScope(): PolicyScope {
    this.person();
    return this.visibility();
  }

  private visibility(): PolicyScope {
    const { roles, organizationId } = getContext();
    if (!organizationId || !organizationIdSchema.safeParse(organizationId).success)
      throw RastaError.forbidden();
    if (roles.includes(PLATFORM))
      return Object.freeze({
        workflowKey: WORKFLOW,
        organizationId,
        authored: true,
        governed: true,
      });
    const authored = roles.includes(UNION);
    let governed = false;
    try {
      this.access.assertRfqBuyerReader();
      governed = true;
    } catch (error) {
      if (!authored || !(error instanceof RastaError) || error.status !== 403) throw error;
    }
    return Object.freeze({
      workflowKey: WORKFLOW,
      organizationId,
      authored,
      governed,
    });
  }

  pendingScope(): Readonly<{ workflowKey: typeof WORKFLOW; status: 'PENDING_PLATFORM_APPROVAL' }> {
    this.platform();
    return Object.freeze({ workflowKey: WORKFLOW, status: 'PENDING_PLATFORM_APPROVAL' });
  }

  detailScope(): PolicyScope | { readonly platform: true; readonly workflowKey: typeof WORKFLOW } {
    this.person();
    if (getContext().roles.includes(PLATFORM)) return { platform: true, workflowKey: WORKFLOW };
    try {
      return this.visibility();
    } catch (error) {
      if (error instanceof RastaError && error.status === 403) throw RastaError.notFound(RESOURCE);
      throw error;
    }
  }

  read(policy: PolicyRecord): PolicyView {
    const scope = this.detailScope();
    const { view } = policy;
    if (view.workflowKey !== scope.workflowKey) throw RastaError.notFound(RESOURCE);
    if (
      'platform' in scope ||
      (scope.authored && scope.organizationId === view.authorOrganizationId) ||
      (scope.governed && scope.organizationId === view.organizationId)
    )
      return view;
    throw RastaError.notFound(RESOURCE);
  }

  async submit(policy: PolicyRecord, input: unknown, now: Date): Promise<PolicyRecord> {
    return (await this.prepareSubmit(policy, input))(now);
  }

  async prepareSubmit(policy: PolicyRecord, input: unknown): Promise<(now: Date) => PolicyRecord> {
    const view = this.read(policy);
    const writer = this.writer();
    if (writer.organizationId !== view.authorOrganizationId) throw RastaError.forbidden();
    const submittedBy = this.person();
    const { expectedVersion } = validate(policyCommand, input);
    assertTransition(policy, 'PENDING_PLATFORM_APPROVAL', expectedVersion);
    // A platform submitter cannot expand a union author's reach, or vice versa.
    const role = writer.role === UNION ? UNION : policy.authorRole;
    const hierarchyVersion = await this.confirm(
      role,
      view.authorOrganizationId,
      view.organizationId,
      policy.hierarchyVersion,
    );
    return (now) =>
      transition(
        policy,
        'PENDING_PLATFORM_APPROVAL',
        expectedVersion,
        { submittedAt: now.toISOString() },
        { submittedBy, hierarchyVersion },
      );
  }

  /** Recheck the current active row (or absence) in the same locked tenant/workflow slot. */
  async approve(
    policy: PolicyRecord,
    input: unknown,
    current: PolicyRecord | null,
    now: Date,
  ): Promise<Readonly<{ activated: PolicyRecord; retired: PolicyRecord | null }>> {
    return (await this.prepareApproval(policy, input, current))(now);
  }

  async prepareApproval(
    policy: PolicyRecord,
    input: unknown,
    current: PolicyRecord | null,
  ): Promise<(now: Date) => Readonly<{ activated: PolicyRecord; retired: PolicyRecord | null }>> {
    const decidedBy = this.platform();
    const { expectedVersion } = validate(policyCommand, input);
    assertTransition(policy, 'ACTIVE', expectedVersion);
    fourEyes(policy, decidedBy);
    const { organizationId, authorOrganizationId } = policy.view;
    if (
      current &&
      (current.view.organizationId !== organizationId || current.view.id === policy.view.id)
    )
      throw RastaError.notFound(RESOURCE);
    const retired = current && transition(current, 'RETIRED', current.view.version);
    const hierarchyVersion = await this.confirm(
      policy.authorRole,
      authorOrganizationId,
      organizationId,
      policy.hierarchyVersion,
    );
    if (current && hierarchyVersion < current.hierarchyVersion)
      throw RastaError.upstreamUnavailable('organization-service');
    return (now) => {
      const activated = transition(
        policy,
        'ACTIVE',
        expectedVersion,
        { decidedAt: now.toISOString() },
        { decidedBy, hierarchyVersion },
      );
      return Object.freeze({ activated, retired });
    };
  }

  reject(policy: PolicyRecord, input: unknown, now: Date): PolicyRecord {
    const decidedBy = this.platform();
    const { expectedVersion, reason } = validate(policyRejection, input);
    assertTransition(policy, 'REJECTED', expectedVersion);
    fourEyes(policy, decidedBy);
    return transition(
      policy,
      'REJECTED',
      expectedVersion,
      { decidedAt: now.toISOString(), rejectionReason: reason },
      { decidedBy },
    );
  }

  retire(policy: PolicyRecord, input: unknown): PolicyRecord {
    const view = this.read(policy);
    const { roles, organizationId } = getContext();
    if (
      !roles.includes(PLATFORM) &&
      !(roles.includes(UNION) && organizationId === view.authorOrganizationId)
    )
      throw RastaError.forbidden();
    return transition(policy, 'RETIRED', validate(policyCommand, input).expectedVersion);
  }

  /** Internal move/sweep decision. Event contents never decide membership or revive a policy. */
  async reconcile(policy: PolicyRecord): Promise<PolicyRecord> {
    if (!rfqEnabled(this.env.RASTA_PROVINCE_PROFILE)) throw RastaError.forbidden();
    if (policy.view.workflowKey !== WORKFLOW) throw RastaError.notFound(RESOURCE);
    const { status, authorOrganizationId, organizationId, version } = policy.view;
    if (
      policy.authorRole !== UNION ||
      (status !== 'ACTIVE' && status !== 'PENDING_PLATFORM_APPROVAL')
    )
      return policy;
    const confirmed = await this.lookup(
      authorOrganizationId,
      organizationId,
      policy.hierarchyVersion,
    );
    if (confirmed === null) return transition(policy, 'SUSPENDED', version);
    if (confirmed === policy.hierarchyVersion) return policy;
    return Object.freeze({
      ...policy,
      hierarchyVersion: confirmed,
      view: Object.freeze({ ...policy.view, version: version + 1 }),
    });
  }

  /** Snapshot for the buyer's approval round. No order is issued or approved here. */
  async snapshot(policy: PolicyRecord | null): Promise<PolicySnapshot> {
    this.person();
    const { organizationId } = this.access.assertRfqIssuer();
    if (
      policy &&
      (policy.view.organizationId !== organizationId || policy.view.workflowKey !== WORKFLOW)
    )
      throw RastaError.notFound(RESOURCE);
    if (!policy || policy.view.status !== 'ACTIVE')
      throw ruleRefusal('An active policy is required', 'purchaseOrder', [
        'APPROVAL_POLICY_REQUIRED',
      ]);
    fourEyes(policy, policy.decidedBy);
    const hierarchyVersion = await this.confirm(
      policy.authorRole,
      policy.view.authorOrganizationId,
      organizationId,
      policy.hierarchyVersion,
    );
    return Object.freeze({
      organizationId,
      workflowKey: WORKFLOW,
      policyId: policy.view.id,
      policyVersion: policy.policyVersion,
      hierarchyVersion,
      steps: Object.freeze(policy.view.steps.map((step) => Object.freeze({ ...step }))),
    });
  }

  /** Also checked before replay. The claim belongs to the selected acting organization. */
  commandActor(platformOnly: boolean): {
    actor: ActorIdentity;
    organizationId: string;
    role: PolicyRecord['authorRole'];
  } {
    const actor = platformOnly ? this.platform() : this.person();
    return { actor, ...this.writer() };
  }

  private person(): ActorIdentity {
    if (!rfqEnabled(this.env.RASTA_PROVINCE_PROFILE)) throw RastaError.forbidden();
    assertNotAuditor();
    return currentActor({ requirePlatformUserId: true });
  }

  private writer(): { role: PolicyRecord['authorRole']; organizationId: string } {
    const { roles, organizationId } = getContext();
    if (
      !organizationIdSchema.safeParse(organizationId).success ||
      !organizationId ||
      (!roles.includes(PLATFORM) && !roles.includes(UNION))
    )
      throw RastaError.forbidden();
    return { role: roles.includes(PLATFORM) ? PLATFORM : UNION, organizationId };
  }

  private platform(): ActorIdentity {
    const actor = this.person();
    if (!getContext().roles.includes(PLATFORM)) throw RastaError.forbidden();
    return actor;
  }

  private async confirm(
    role: PolicyRecord['authorRole'],
    authorOrganizationId: string,
    target: string,
    previousVersion?: number,
  ): Promise<number> {
    const version = await this.lookup(
      role === PLATFORM ? target : authorOrganizationId,
      target,
      previousVersion,
    );
    if (version === null) throw RastaError.forbidden('Policy scope could not be confirmed');
    return version;
  }

  private async lookup(
    scope: string,
    target: string,
    previousVersion?: number,
  ): Promise<number | null> {
    const version = await this.hierarchy.withinVersion(scope, target);
    if (version !== null && previousVersion !== undefined && version < previousVersion)
      throw RastaError.upstreamUnavailable('organization-service');
    return version;
  }
}
