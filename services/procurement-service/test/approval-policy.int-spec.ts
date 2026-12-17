import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { ProcurementAccess } from '../src/access/access';
import type { ProcurementEnv } from '../src/config/env';
import { EventPublisher } from '../src/events/publisher';
import { PolicyRepository } from '../src/policy/policy.repository';
import { PurchaseOrderPolicies } from '../src/policy/policy.service';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import { PrismaService, type ExtendedPrismaClient } from '../src/prisma/prisma.service';
import { prepareApprovalPolicy } from '../src/purchase-order/approval-policy';
import { databaseUrl, newOrganizationId } from './helpers';

// Disposable PostgreSQL with policy storage provisioned. Each committed replacement
// uses a fresh buyer. Never lift history guards or reuse another suite's tenants.
const env = {
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
  PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
  PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
} as unknown as ProcurementEnv;
const access = new ProcurementAccess(env);
const repository = new PolicyRepository(new EventPublisher(env));
const policies = new PurchaseOrderPolicies(access, { withinVersion: async () => 1 }, env);
let prisma: PrismaService;

function issuer(organizationId: string): RequestContext {
  return {
    organizationId,
    organizationIds: [organizationId],
    roles: ['ORGANIZATION_ADMIN'],
    userId: 'USR-ISSUER',
    issuer: 'realm',
    subject: 'issuer',
    authType: 'USER',
    platformUserId: true,
    startedAt: 0,
    requestId: ulid(),
    correlationId: ulid(),
  };
}

function fixture(organizationId: string, policyVersion: number) {
  const author = { userId: 'USR-AUTHOR', issuer: 'realm', subject: 'author' };
  const authorityOrganizationId = newOrganizationId();
  return {
    organizationId,
    workflowKey: WORKFLOW,
    id: 'POP_' + ulid(),
    policyVersion,
    version: 3,
    authorOrganizationId: authorityOrganizationId,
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
      { authorityOrganizationId: organizationId, role: 'ORGANIZATION_ADMIN', label: 'بررسی سفارش' },
      { authorityOrganizationId, role: 'UNION_ADMIN', label: 'تأیید نهایی' },
    ],
  };
}

function prepare(): ReturnType<typeof prepareApprovalPolicy> {
  return prepareApprovalPolicy({ access, env, prisma, repository, policies });
}

async function canReplace(tx: ExtendedPrismaClient, organizationId: string): Promise<boolean> {
  const slot = JSON.stringify([WORKFLOW, organizationId]);
  const [result] = await tx.$queryRaw<{ acquired: boolean }[]>`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${slot}, 0)) AS acquired`;
  return result!.acquired;
}

beforeAll(async () => {
  prisma = new PrismaService(databaseUrl());
  await prisma.assertRuntimeRole();
});

afterAll(async () => {
  await prisma?.stop();
});

describe('PO request policy on PostgreSQL', () => {
  it('refuses an empty buyer slot even when another tenant has an active policy', async () => {
    const other = newOrganizationId();
    const buyer = newOrganizationId();
    await runWithContext(issuer(other), async () => {
      await prisma.client.purchaseOrderPolicy.create({ data: fixture(other, 1) });
    });
    await runWithContext(issuer(buyer), async () => {
      const bind = await prepare();
      await expect(
        prisma.transaction((tx) => bind(tx, { organizationId: buyer })),
      ).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        details: [{ path: 'purchaseOrder', code: 'APPROVAL_POLICY_REQUIRED' }],
      });
      await expect(
        prisma.transaction((tx) => bind(tx, { organizationId: other })),
      ).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    });
  });

  it('rejects a concurrent replacement and holds only the buyer lock through the request', async () => {
    const organizationId = newOrganizationId();
    const old = fixture(organizationId, 1);
    const next = fixture(organizationId, 2);
    await runWithContext(issuer(organizationId), async () => {
      await prisma.client.purchaseOrderPolicy.create({ data: old });
      const stale = await prisma.transaction(async (writer) => {
        await repository.lock(writer, organizationId, null);
        const retired = await writer.purchaseOrderPolicy.updateMany({
          where: { organizationId, workflowKey: WORKFLOW, id: old.id, active: true },
          data: { status: 'RETIRED', active: null, version: { increment: 1 } },
        });
        expect(retired.count).toBe(1);
        await writer.purchaseOrderPolicy.create({ data: next });
        // A second connection still sees the previous committed policy while the
        // writer holds the slot. Finish preflight before letting the writer commit.
        return prepare();
      });
      await expect(prisma.transaction((tx) => stale(tx, { organizationId }))).rejects.toMatchObject(
        {
          code: 'OPTIMISTIC_LOCK_FAILED',
        },
      );

      const bind = await prepare();
      await prisma.transaction(async (tx) => {
        const snapshot = await bind(tx, { organizationId });
        expect(snapshot).toStrictEqual({
          organizationId,
          workflowKey: WORKFLOW,
          policyId: next.id,
          policyVersion: next.policyVersion,
          hierarchyVersion: 1,
          steps: next.steps.map((step, index) => ({ ...step, stepOrder: index + 1 })),
        });
        await prisma.transaction(async (writer) => {
          expect(await canReplace(writer, organizationId)).toBe(false);
          expect(await canReplace(writer, newOrganizationId())).toBe(true);
        });
      });
      expect(await prisma.transaction((writer) => canReplace(writer, organizationId))).toBe(true);
    });
  });
});
