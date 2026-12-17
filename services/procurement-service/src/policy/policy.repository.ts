import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import { RastaError, getContext, runUnscoped } from '@rasta/nest-common';
import { z } from 'zod';
import { EventPublisher } from '../events/publisher';
import type { Prisma, PurchaseOrderPolicy } from '../generated/prisma';
import type { ExtendedPrismaClient as Client } from '../prisma/prisma.service';
import { policyDraft, type PolicyQuery } from './dto';
import type { PolicyScope, PurchaseOrderPolicies } from './policy.service';
import {
  PLATFORM,
  RESOURCE,
  UNION,
  WORKFLOW,
  policyStatuses,
  type PolicyRecord,
} from './policy.state-machine';

const ACCESS =
  'Policy rows belong to the explicit buyer and workflow. The selected tenant may be the author or platform reviewer.';
const actor = z.strictObject({
  userId: z.string().min(1),
  issuer: z.string().min(1).nullable(),
  subject: z.string().min(1).nullable(),
});
const evidence = z.object({
  author: actor,
  authorRole: z.enum([PLATFORM, UNION]),
  submittedBy: actor.nullable(),
  decidedBy: actor.nullable(),
  status: z.enum(policyStatuses),
  hierarchyVersion: z.bigint().positive().max(BigInt(Number.MAX_SAFE_INTEGER)),
});

function decode(row: PurchaseOrderPolicy): PolicyRecord {
  const identity = evidence.safeParse(row);
  const draft = policyDraft.safeParse({ organizationId: row.organizationId, steps: row.steps });
  if (
    !identity.success ||
    !draft.success ||
    row.workflowKey !== WORKFLOW ||
    row.active !== (row.status === 'ACTIVE' ? true : null)
  )
    throw RastaError.internal('Invalid stored policy evidence');
  const { status, hierarchyVersion, ...actors } = identity.data;
  return Object.freeze({
    ...actors,
    hierarchyVersion: Number(hierarchyVersion),
    policyVersion: row.policyVersion,
    view: Object.freeze({
      organizationId: row.organizationId,
      authorOrganizationId: row.authorOrganizationId,
      workflowKey: WORKFLOW,
      id: row.id,
      version: row.version,
      status,
      createdAt: row.createdAt.toISOString(),
      submittedAt: row.submittedAt?.toISOString() ?? null,
      decidedAt: row.decidedAt?.toISOString() ?? null,
      rejectionReason: row.rejectionReason,
      steps: Object.freeze(
        draft.data.steps.map((step, index) => Object.freeze({ ...step, stepOrder: index + 1 })),
      ),
    }),
  });
}

type Where = Prisma.PurchaseOrderPolicyWhereInput;
type PendingScope = ReturnType<PurchaseOrderPolicies['pendingScope']>;
type DetailScope = ReturnType<PurchaseOrderPolicies['detailScope']>;

function readRows(
  scope: DetailScope | PendingScope,
  read: () => Promise<PurchaseOrderPolicy[]>,
): Promise<PurchaseOrderPolicy[]> {
  // Buyer-only reads keep Prisma's tenant guard in addition to the explicit predicate.
  if ('authored' in scope && !scope.authored) return read();
  return runUnscoped(
    'ADR-070 §6: selected author may govern other buyers. Only platform reviewers can read the pending queue or a policy by ID across organizations.',
    read,
  );
}

function visible(scope: PolicyScope): Where {
  const { organizationId, workflowKey } = scope;
  return {
    workflowKey,
    OR: [
      ...(scope.authored ? [{ authorOrganizationId: organizationId }] : []),
      ...(scope.governed ? [{ organizationId }] : []),
    ],
  };
}

export interface PolicyTarget {
  organizationId: string;
  id: string;
  authorOrganizationId?: string;
}

export interface PolicyAudit {
  actorId: string;
  actorOrganizationId: string;
  action: 'draft' | 'submit' | 'reject' | 'approve' | 'retire' | 'replace' | 'reconcile';
}

@Injectable()
export class PolicyRepository {
  constructor(private readonly events: EventPublisher) {}

  async page(
    client: Client,
    scope: PolicyScope | PendingScope,
    query: PolicyQuery,
  ): Promise<PolicyRecord[]> {
    const where: Where =
      'status' in scope
        ? { workflowKey: scope.workflowKey, status: scope.status }
        : { ...visible(scope), ...(query.status && { status: query.status }) };
    // Seek on the complete key without looking up an arbitrary cursor row.
    if (query.cursor) {
      const [id, organizationId] = query.cursor;
      where.AND = { OR: [{ id: { lt: id } }, { id, organizationId: { lt: organizationId } }] };
    }
    const rows = await readRows(scope, () =>
      client.purchaseOrderPolicy.findMany({
        where,
        orderBy: [{ id: 'desc' }, { organizationId: 'desc' }],
        take: query.limit + 1,
      }),
    );
    return rows.map(decode);
  }

  async detail(client: Client, scope: DetailScope, id: string): Promise<PolicyRecord> {
    const filter = 'platform' in scope ? { workflowKey: scope.workflowKey } : visible(scope);
    // The URL names only an ID. Refuse ambiguous matches across visible buyers.
    const rows = await readRows(scope, () =>
      client.purchaseOrderPolicy.findMany({ where: { ...filter, id }, take: 2 }),
    );
    if (rows.length !== 1 || !rows[0]) throw RastaError.notFound(RESOURCE);
    return decode(rows[0]);
  }

  async get(client: Client, target: PolicyTarget): Promise<PolicyRecord> {
    const row = await runUnscoped(ACCESS, () =>
      client.purchaseOrderPolicy.findFirst({ where: { ...target, workflowKey: WORKFLOW } }),
    );
    if (!row) throw RastaError.notFound(RESOURCE);
    return decode(row);
  }

  async active(client: Client, organizationId: string): Promise<PolicyRecord | null> {
    const row = await runUnscoped(ACCESS, () =>
      client.purchaseOrderPolicy.findFirst({
        where: { organizationId, workflowKey: WORKFLOW, active: true },
      }),
    );
    return row && decode(row);
  }

  /** Serialize even an empty slot. All reads after this lock use READ COMMITTED. */
  async lock(
    tx: Client,
    organizationId: string,
    before: PolicyRecord | null,
    active?: PolicyRecord | null,
  ): Promise<void> {
    const slot = JSON.stringify([WORKFLOW, organizationId]);
    await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${slot}, 0))`;
    if (!before) return;
    const { id } = before.view;
    if (
      !isDeepStrictEqual(before, await this.get(tx, { organizationId, id })) ||
      (active !== undefined && !isDeepStrictEqual(active, await this.active(tx, organizationId)))
    )
      throw RastaError.optimisticLockFailed(RESOURCE, id);
  }

  async nextVersion(tx: Client, organizationId: string): Promise<number> {
    const workflowKey = WORKFLOW;
    const latest = await runUnscoped(ACCESS, () =>
      tx.purchaseOrderPolicy.findFirst({
        where: { organizationId, workflowKey },
        orderBy: { policyVersion: 'desc' },
        select: { policyVersion: true },
      }),
    );
    return (latest?.policyVersion ?? 0) + 1;
  }

  /** Under the slot lock, even a retired or suspended row is evidence for this buyer. */
  private async checkConfirmation(tx: Client, policy: PolicyRecord): Promise<void> {
    const { organizationId, workflowKey } = policy.view;
    const latest = await runUnscoped(ACCESS, () =>
      tx.purchaseOrderPolicy.findFirst({
        where: { organizationId, workflowKey },
        orderBy: { hierarchyVersion: 'desc' },
        select: { hierarchyVersion: true },
      }),
    );
    if (latest && latest.hierarchyVersion > BigInt(policy.hierarchyVersion))
      throw RastaError.upstreamUnavailable('organization-service');
  }

  async insert(tx: Client, draft: PolicyRecord, audit: PolicyAudit, now: Date): Promise<void> {
    const { organizationId, workflowKey, id, authorOrganizationId, steps, status, version } =
      draft.view;
    const { policyVersion } = draft;
    await this.checkConfirmation(tx, draft);
    await runUnscoped(ACCESS, () =>
      tx.purchaseOrderPolicy.create({
        data: {
          organizationId,
          workflowKey,
          id,
          authorOrganizationId,
          status,
          version,
          policyVersion,
          authorRole: draft.authorRole,
          author: { ...draft.author },
          createdAt: now,
          steps: steps.map(({ stepOrder: _order, ...step }) => step),
          hierarchyVersion: BigInt(draft.hierarchyVersion),
        },
      }),
    );
    await this.record(tx, draft, audit, now);
  }

  async update(
    tx: Client,
    before: PolicyRecord,
    after: PolicyRecord,
    audit: PolicyAudit,
    now: Date,
  ): Promise<void> {
    const { organizationId, workflowKey, id, status, version } = before.view;
    if (after.hierarchyVersion < before.hierarchyVersion || after.view.version !== version + 1)
      throw RastaError.optimisticLockFailed(RESOURCE, id);
    // Revocation and refusal do not assert fresh hierarchy membership.
    if (after.view.status === 'PENDING_PLATFORM_APPROVAL' || after.view.status === 'ACTIVE')
      await this.checkConfirmation(tx, after);
    const changed = await runUnscoped(ACCESS, () =>
      tx.purchaseOrderPolicy.updateMany({
        where: {
          organizationId,
          workflowKey,
          id,
          status,
          version,
          hierarchyVersion: BigInt(before.hierarchyVersion),
        },
        data: {
          status: after.view.status,
          version: after.view.version,
          active: after.view.status === 'ACTIVE' ? true : null,
          hierarchyVersion: BigInt(after.hierarchyVersion),
          ...(audit.action === 'submit' &&
            after.submittedBy && { submittedBy: { ...after.submittedBy }, submittedAt: now }),
          ...((audit.action === 'approve' || audit.action === 'reject') &&
            after.decidedBy && {
              decidedBy: { ...after.decidedBy },
              decidedAt: now,
              rejectionReason: after.view.rejectionReason,
            }),
        },
      }),
    );
    if (changed.count !== 1) throw RastaError.optimisticLockFailed(RESOURCE, id);
    await this.record(tx, after, audit, now);
  }

  async hasReceipt(
    client: Client,
    organizationId: string,
    policyId: string,
    version: number,
    audit: PolicyAudit,
  ): Promise<boolean> {
    return !!(await runUnscoped(ACCESS, () =>
      client.purchaseOrderPolicyAudit.findFirst({
        where: { organizationId, workflowKey: WORKFLOW, policyId, version, ...audit },
        select: { version: true },
      }),
    ));
  }

  private async record(
    tx: Client,
    policy: PolicyRecord,
    audit: PolicyAudit,
    occurredAt: Date,
  ): Promise<void> {
    const { organizationId, workflowKey, id: policyId, version, status } = policy.view;
    const change = { organizationId, policyId, version, status };
    await runUnscoped(ACCESS, () =>
      tx.purchaseOrderPolicyAudit.create({
        data: {
          ...change,
          workflowKey,
          ...audit,
          hierarchyVersion: BigInt(policy.hierarchyVersion),
          correlationId: getContext().correlationId,
          occurredAt,
        },
      }),
    );
    await this.events.enqueue(tx, {
      eventName: 'PURCHASE_ORDER_POLICY_CHANGED',
      aggregateId: policyId,
      organizationId,
      occurredAt,
      payload: {
        ...change,
        policyVersion: policy.policyVersion,
        hierarchyVersion: policy.hierarchyVersion,
      },
    });
  }
}
