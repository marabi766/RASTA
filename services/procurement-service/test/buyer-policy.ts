import { randomUUID } from 'node:crypto';
import { runWithContext } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { PolicyHierarchy } from '../src/policy/policy-hierarchy.client';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import { newOrganizationId } from './helpers';
import type { RfqHarness } from './rfq-helpers';

// A real single-step policy. Only the remote hierarchy check is substituted.
export const role = 'ORGANIZATION_ADMIN';
export const label = 'بررسی سفارش';

export function selector(organizationId: string) {
  return {
    authType: 'USER' as const,
    organizationId,
    organizationIds: [organizationId],
    roles: ['ORGANIZATION_ADMIN'],
    requestId: randomUUID(),
    correlationId: randomUUID(),
    startedAt: 0,
    userId: 'USR_SELECTOR',
    platformUserId: true,
    issuer: 'issuer',
    subject: 'selector',
  };
}

export async function activatePolicy({ api }: RfqHarness, organizationId: string): Promise<void> {
  jest.spyOn(api.get(PolicyHierarchy), 'withinVersion').mockResolvedValue(1);
  const author = { userId: 'USR-AUTHOR', issuer: 'realm', subject: 'author' };
  await runWithContext(selector(organizationId), async () => {
    await api.prisma.client.purchaseOrderPolicy.create({
      data: {
        organizationId,
        workflowKey: WORKFLOW,
        id: 'POP_' + ulid(),
        policyVersion: 1,
        version: 3,
        authorOrganizationId: newOrganizationId(),
        authorRole: 'UNION_ADMIN',
        author,
        submittedBy: author,
        decidedBy: { userId: 'USR-DECIDER', issuer: 'realm', subject: 'decider' },
        createdAt: new Date(0),
        submittedAt: new Date(1),
        decidedAt: new Date(2),
        active: true,
        status: 'ACTIVE',
        hierarchyVersion: 1n,
        steps: [
          {
            authorityOrganizationId: organizationId,
            role,
            label,
          },
        ],
      },
    });
  });
}
