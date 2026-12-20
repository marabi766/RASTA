import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import { ulid } from 'ulid';
import { ProcurementAccess } from '../src/access/access';
import type { ProcurementEnv } from '../src/config/env';
import { EventPublisher } from '../src/events/publisher';
import { PolicyCommands } from '../src/policy/policy.commands';
import { PolicyRepository } from '../src/policy/policy.repository';
import { PurchaseOrderPolicies } from '../src/policy/policy.service';
import { PLATFORM, UNION, WORKFLOW } from '../src/policy/policy.state-machine';
import { PrismaService, type ExtendedPrismaClient } from '../src/prisma/prisma.service';
import { prepareApprovalPolicy } from '../src/purchase-order/approval-policy';
import { DatabaseClock } from '../src/shared/clock';
import { IdempotencyStore, idempotentRequest } from '../src/shared/idempotency';
import { databaseUrl, newOrganizationId } from './helpers';

// Disposable PostgreSQL with policy storage provisioned. Each committed replacement
// uses a fresh buyer. Never lift history guards or reuse another suite's tenants.
const env = {
  SERVICE_VERSION: '0.1.0',
  PROCUREMENT_CLOCK_SKEW_SECONDS: 5,
  PROCUREMENT_IDEMPOTENCY_TTL_HOURS: 24,
  PROCUREMENT_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60,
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

const minimum = '9007199254740993';

function scenario() {
  const organizationId = newOrganizationId();
  const author = newOrganizationId();
  const platform = newOrganizationId();
  const clock = new DatabaseClock();
  const withinVersion = jest.fn(async () => 1);
  const commands = new PolicyCommands(
    prisma,
    new PurchaseOrderPolicies(access, { withinVersion }, env),
    repository,
    clock,
    new IdempotencyStore(prisma, env, clock),
  );

  function execute(
    role: typeof UNION | typeof PLATFORM,
    cmd: unknown,
    key = ulid(),
  ): ReturnType<PolicyCommands['execute']> {
    const userId = role === UNION ? 'USR-AUTHOR' : 'USR-DECIDER';
    return runWithContext(
      { ...issuer(role === UNION ? author : platform), roles: [role], userId, subject: userId },
      () => commands.execute(cmd, idempotentRequest({ 'idempotency-key': key })),
    );
  }

  async function pending(): Promise<string> {
    const steps = [
      {
        authorityOrganizationId: organizationId,
        role: 'ORGANIZATION_ADMIN',
        label: 'بررسی سفارش',
        minAmountMinor: minimum,
      },
    ];
    const { id, version } = await execute(UNION, {
      action: 'draft',
      input: { organizationId, steps },
    });
    await execute(UNION, {
      action: 'submit',
      organizationId,
      id,
      input: { expectedVersion: version },
    });
    return id;
  }

  function approve(id: string, key?: string): ReturnType<PolicyCommands['execute']> {
    return execute(
      PLATFORM,
      { action: 'approve', organizationId, id, input: { expectedVersion: 2 } },
      key,
    );
  }

  function snapshot() {
    return runWithContext(issuer(organizationId), async () => {
      const where = { organizationId, workflowKey: WORKFLOW };
      const rows = await prisma.client.purchaseOrderPolicy.findMany({
        where,
        orderBy: { policyVersion: 'asc' },
      });
      const audits = await prisma.client.purchaseOrderPolicyAudit.findMany({
        where,
        orderBy: [{ policyId: 'asc' }, { version: 'asc' }],
      });
      const events = await prisma.client.outboxMessage.findMany({
        where: { organizationId, eventName: 'PURCHASE_ORDER_POLICY_CHANGED' },
        select: { id: true, payload: true },
        orderBy: { id: 'asc' },
      });
      return { rows, audits, events };
    });
  }

  return { organizationId, pending, approve, withinVersion, snapshot };
}

describe('PO policy storage and command transactions', () => {
  it('enforces the slot, immutable terms and revision fence on direct writes', async () => {
    const organizationId = newOrganizationId();
    const policy = fixture(organizationId, 1);
    await runWithContext(issuer(organizationId), async () => {
      const store = prisma.client.purchaseOrderPolicy;
      const where = { organizationId, workflowKey: WORKFLOW, id: policy.id };
      await store.create({ data: policy });
      await expect(store.create({ data: fixture(organizationId, 2) })).rejects.toMatchObject({
        code: 'P2002',
      });
      const historical = { ...fixture(organizationId, 1), status: 'RETIRED', active: null };
      await expect(store.create({ data: historical })).rejects.toMatchObject({ code: 'P2002' });
      for (const active of [false, null]) {
        await expect(
          store.create({ data: { ...fixture(organizationId, 2), active } }),
        ).rejects.toThrow(/ck_po_policy_active/);
      }
      for (const data of [
        { version: 5 },
        { version: 4, steps: [] },
        { version: 4, author: policy.decidedBy },
        { version: 4, decidedBy: policy.author },
      ]) {
        await expect(store.updateMany({ where, data })).rejects.toThrow(
          /invalid approval policy revision/,
        );
      }
    });
  });

  it('keeps audit immutable and binds it to the buyer, workflow and policy together', async () => {
    const { organizationId, pending, snapshot } = scenario();
    const id = await pending();
    const before = await snapshot();
    const audit = before.audits[0]!;
    const other = newOrganizationId();
    await runWithContext(issuer(other), async () => {
      await expect(
        prisma.client.purchaseOrderPolicyAudit.create({
          data: { ...audit, organizationId: other },
        }),
      ).rejects.toMatchObject({ code: 'P2003' });
    });
    await runWithContext(issuer(organizationId), async () => {
      const store = prisma.client.purchaseOrderPolicyAudit;
      await expect(
        store.create({ data: { ...audit, workflowKey: 'other' } }),
      ).rejects.toMatchObject({ code: 'P2003' });
      const where = { organizationId, workflowKey: WORKFLOW, policyId: id };
      await expect(store.updateMany({ where, data: { actorId: 'USR-OTHER' } })).rejects.toThrow(
        /approval policy history is immutable/,
      );
      await expect(store.deleteMany({ where })).rejects.toThrow(
        /approval policy history is immutable/,
      );
    });
    expect(await snapshot()).toStrictEqual(before);
  });

  it('serializes competing replacements and retains both sides of the winning decision once', async () => {
    const { pending, approve, withinVersion, snapshot } = scenario();
    const old = await pending();
    await approve(old);
    const candidates = await Promise.all([pending(), pending()]);
    const attempts = candidates.map((id) => ({ id, key: ulid() }));

    // Both approvals have read the same active policy before either takes the slot lock.
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    withinVersion
      .mockImplementationOnce(async () => {
        await ready;
        return 1;
      })
      .mockImplementationOnce(async () => {
        release();
        return 1;
      });
    const results = await Promise.allSettled(attempts.map(({ id, key }) => approve(id, key)));
    expect(results.filter((result) => result.status === 'rejected')).toMatchObject([
      { reason: { code: 'OPTIMISTIC_LOCK_FAILED' } },
    ]);
    const winner = attempts[results.findIndex((result) => result.status === 'fulfilled')]!;
    await expect(approve(winner.id, winner.key)).resolves.toEqual({ id: winner.id, version: 3 });

    const { rows, audits, events } = await snapshot();
    expect(rows.map((row) => row.policyVersion)).toEqual([1, 2, 3]);
    expect(rows.filter((row) => row.active)).toMatchObject([{ id: winner.id, version: 3 }]);
    for (const row of rows) {
      expect(row.steps).toMatchObject([{ minAmountMinor: minimum }]);
      const actions = ['draft', 'submit'];
      if (row.id === old || row.id === winner.id) actions.push('approve');
      if (row.id === old) actions.push('replace');
      const history = audits.filter((audit) => audit.policyId === row.id);
      expect(history.map(({ action, version }) => [action, version])).toEqual(
        actions.map((action, index) => [action, index + 1]),
      );
      expect(history.at(-1)).toMatchObject({ status: row.status, version: row.version });
    }
    expect(rows[0]?.status).toBe('RETIRED');
    expect(rows.filter((row) => row.status === 'PENDING_PLATFORM_APPROVAL')).toHaveLength(1);
    expect(events).toHaveLength(audits.length);
    // Match the exact numeric threshold without mistaking a generated ULID for an amount.
    expectNotDisclosed(events, [new RegExp(`(?<![0-9A-Za-z])${minimum}(?![0-9A-Za-z])`)]);
  });

  it('rolls back both changes, evidence and events on failure, then accepts the same key', async () => {
    const { pending, approve, snapshot } = scenario();
    await approve(await pending());
    const next = await pending();
    const key = ulid();
    const before = await snapshot();
    const update = repository.update.bind(repository);
    const fail = jest.spyOn(repository, 'update').mockImplementation(async (...args) => {
      await update(...args);
      if (args[3].action === 'approve') throw new Error('injected after activation');
    });
    try {
      await expect(approve(next, key)).rejects.toThrow('injected after activation');
      expect(fail).toHaveBeenCalledTimes(2);
    } finally {
      fail.mockRestore();
    }
    expect(await snapshot()).toStrictEqual(before);
    await expect(approve(next, key)).resolves.toEqual({ id: next, version: 3 });
  });
});
