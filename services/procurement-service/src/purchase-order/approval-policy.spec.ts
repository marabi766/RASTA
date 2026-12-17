import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import type { PurchaseOrderPolicy } from '../generated/prisma';
import { PolicyRepository } from '../policy/policy.repository';
import { PurchaseOrderPolicies } from '../policy/policy.service';
import { WORKFLOW } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { prepareApprovalPolicy } from './approval-policy';

const buyer = 'ORG-BUYER';
const terms = { organizationId: buyer };
const env = {
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
  PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
  PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
} as unknown as ProcurementEnv;
const context: RequestContext = {
  requestId: 'request',
  correlationId: 'correlation',
  startedAt: 0,
  authType: 'USER',
  platformUserId: true,
  userId: 'USR-ISSUER',
  issuer: 'realm',
  subject: 'issuer',
  roles: ['ORGANIZATION_ADMIN'],
  organizationIds: [buyer],
  organizationId: buyer,
};
const step = {
  authorityOrganizationId: buyer,
  role: 'ORGANIZATION_ADMIN',
  label: 'بررسی سفارش',
  minAmountMinor: '9007199254740993',
};
const second = { authorityOrganizationId: 'ORG-UNION', role: 'UNION_ADMIN', label: 'تأیید نهایی' };
const author = { userId: 'USR-AUTHOR', issuer: 'realm', subject: 'author' };
const row: PurchaseOrderPolicy = {
  organizationId: buyer,
  workflowKey: WORKFLOW,
  id: 'POP_01J00000000000000000000001',
  policyVersion: 7,
  version: 3,
  authorOrganizationId: 'ORG-UNION',
  authorRole: 'UNION_ADMIN',
  author,
  submittedBy: author,
  decidedBy: { userId: 'USR-DECIDER', issuer: 'realm', subject: 'decider' },
  createdAt: new Date(0),
  submittedAt: new Date(1),
  decidedAt: new Date(2),
  rejectionReason: null,
  active: true,
  status: 'ACTIVE',
  hierarchyVersion: 4n,
  steps: [step, second],
};

function setup(
  before: PurchaseOrderPolicy | null = row,
  after: PurchaseOrderPolicy | null = before,
) {
  const access = new ProcurementAccess(env);
  const withinVersion = jest.fn(async () => 5);
  const policies = new PurchaseOrderPolicies(access, { withinVersion }, env);
  const repository = new PolicyRepository(new EventPublisher(env));
  const read = jest.fn(async () => before);
  const lockedRead = jest.fn(async () => after);
  const lock = jest.fn(async () => []);
  const client = { purchaseOrderPolicy: { findFirst: read } } as unknown as ExtendedPrismaClient;
  const tx = {
    $queryRaw: lock,
    purchaseOrderPolicy: { findFirst: lockedRead },
  } as unknown as ExtendedPrismaClient;
  const prepare = () =>
    prepareApprovalPolicy({ access, env, policies, repository, prisma: { client } });
  return { prepare, read, lockedRead, lock, withinVersion, tx, client };
}

describe('PO request policy', () => {
  it('confirms scope before locking and freezes only the exact ordered policy snapshot', () =>
    runWithContext(context, async () => {
      const { prepare, tx, read, lockedRead, lock, withinVersion } = setup();
      const bind = await prepare();
      expect(withinVersion).toHaveBeenCalledWith(row.authorOrganizationId, buyer);
      expect(lock).not.toHaveBeenCalled();
      const snapshot = await bind(tx, terms);
      for (const query of [read, lockedRead])
        expect(query).toHaveBeenCalledWith({
          where: { organizationId: buyer, workflowKey: WORKFLOW, active: true },
        });
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(
        lockedRead.mock.invocationCallOrder[0]!,
      );
      expect(withinVersion).toHaveBeenCalledTimes(1);
      expect(snapshot).toStrictEqual({
        organizationId: buyer,
        workflowKey: WORKFLOW,
        policyId: row.id,
        policyVersion: 7,
        hierarchyVersion: 5,
        steps: [
          { ...step, stepOrder: 1 },
          { ...second, stepOrder: 2 },
        ],
      });
      expect([snapshot, snapshot.steps, ...snapshot.steps].every(Object.isFrozen)).toBe(true);
    }));

  it.each(['SUPPLIER', 'SYSTEM_ADMIN', 'AUDITOR', 'PROCUREMENT_USER'])(
    'denies %s before reading any policy',
    (role) =>
      runWithContext({ ...context, roles: [role] }, async () => {
        const { prepare, read } = setup();
        await expect(prepare()).rejects.toMatchObject({
          code: expect.stringMatching(/^(FORBIDDEN|INSUFFICIENT_ROLE)$/),
        });
        expect(read).not.toHaveBeenCalled();
      }),
  );

  it.each([
    { ...context, authType: 'SERVICE' as const },
    { ...context, platformUserId: false },
  ])('requires a verified user %#', (caller) =>
    runWithContext(caller, async () => {
      const { prepare, read } = setup();
      await expect(prepare()).rejects.toMatchObject({ status: 403 });
      expect(read).not.toHaveBeenCalled();
    }),
  );

  it.each([
    [{ ...row, organizationId: 'ORG-OTHER' }, 404],
    [{ ...row, decidedBy: author }, 403],
  ] as const)('rejects a foreign or self-approved policy %#', (stored, status) =>
    runWithContext(context, async () => {
      const { prepare, withinVersion } = setup(stored);
      await expect(prepare()).rejects.toMatchObject({ status });
      expect(withinVersion).not.toHaveBeenCalled();
    }),
  );

  it('rejects foreign terms and reuse in another request before locking', () =>
    runWithContext(context, async () => {
      const { prepare, tx, lock } = setup();
      const bind = await prepare();
      await expect(bind(tx, { organizationId: 'ORG-OTHER' })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      await expect(
        runWithContext({ ...context, requestId: 'other' }, () => bind(tx, terms)),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(lock).not.toHaveBeenCalled();
    }));

  it('refuses the nontransactional client', () =>
    runWithContext(context, async () => {
      const { prepare, client } = setup();
      await expect((await prepare())(client, terms)).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
    }));

  it.each([null, row])('refuses an empty locked slot with preflight %#', (before) =>
    runWithContext(context, async () => {
      const { prepare, tx, lock, lockedRead } = setup(before, null);
      await expect((await prepare())(tx, terms)).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        details: [{ path: 'purchaseOrder', code: 'APPROVAL_POLICY_REQUIRED' }],
      });
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(
        lockedRead.mock.invocationCallOrder[0]!,
      );
    }),
  );

  it.each([
    null,
    { ...row, policyVersion: 6 },
    { ...row, steps: [second, step] },
    { ...row, hierarchyVersion: 3n },
  ])('requires fresh authority after a change %#', (before) =>
    runWithContext(context, async () => {
      const { prepare, tx } = setup(before, row);
      await expect((await prepare())(tx, terms)).rejects.toMatchObject({
        code: 'OPTIMISTIC_LOCK_FAILED',
      });
    }),
  );

  it.each([
    { ...row, id: 'invalid' },
    { ...row, policyVersion: 0 },
  ])('rejects malformed policy identity %#', (before) =>
    runWithContext(context, async () => {
      const { prepare, withinVersion } = setup(before);
      await expect(prepare()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(withinVersion).not.toHaveBeenCalled();
    }),
  );

  it('fails closed on a regressed hierarchy version', () =>
    runWithContext(context, async () => {
      const { prepare, withinVersion } = setup();
      withinVersion.mockResolvedValue(3);
      await expect(prepare()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    }));
});
