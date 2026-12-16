import { RastaError, type ActorIdentity } from '@rasta/nest-common';
import type { PolicyStep } from './dto';

export const WORKFLOW = 'procurement.purchase_order';
export const PLATFORM = 'SYSTEM_ADMIN';
export const UNION = 'UNION_ADMIN';
export const RESOURCE = 'PurchaseOrderPolicy';

const transitions = {
  DRAFT: ['PENDING_PLATFORM_APPROVAL'],
  PENDING_PLATFORM_APPROVAL: ['ACTIVE', 'REJECTED', 'SUSPENDED'],
  ACTIVE: ['RETIRED', 'SUSPENDED'],
  REJECTED: [],
  RETIRED: [],
  SUSPENDED: [],
} as const;
type Status = keyof typeof transitions;
export const policyStatuses = Object.keys(transitions) as Status[];

export interface PolicyView {
  readonly id: string;
  readonly organizationId: string;
  readonly authorOrganizationId: string;
  readonly workflowKey: typeof WORKFLOW;
  readonly status: Status;
  readonly version: number;
  readonly steps: readonly PolicyStep[];
  readonly createdAt: string;
  readonly submittedAt: string | null;
  readonly decidedAt: string | null;
  readonly rejectionReason: string | null;
}

/** Internal only. policyVersion identifies the immutable text, version fences each write. */
export interface PolicyRecord {
  readonly view: PolicyView;
  readonly policyVersion: number;
  readonly authorRole: typeof PLATFORM | typeof UNION;
  readonly author: ActorIdentity;
  readonly submittedBy: ActorIdentity | null;
  readonly decidedBy: ActorIdentity | null;
  readonly hierarchyVersion: number;
}

export interface PolicySnapshot {
  readonly policyId: string;
  readonly policyVersion: number;
  readonly organizationId: string;
  readonly workflowKey: typeof WORKFLOW;
  readonly steps: readonly PolicyStep[];
  readonly hierarchyVersion: number;
}

export function assertTransition(policy: PolicyRecord, to: Status, expectedVersion: number): void {
  const { id, status, version, workflowKey } = policy.view;
  if (workflowKey !== WORKFLOW) throw RastaError.notFound(RESOURCE);
  if (version !== expectedVersion) throw RastaError.optimisticLockFailed(RESOURCE, id);
  const allowed: readonly Status[] = transitions[status];
  if (!allowed.includes(to)) throw RastaError.invalidStateTransition(RESOURCE, status, to);
}
