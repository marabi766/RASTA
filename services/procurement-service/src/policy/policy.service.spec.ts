import { randomBytes } from 'node:crypto';
import {
  InternalTokenService,
  RastaError,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { PolicyHierarchy } from './policy-hierarchy.client';
import { PurchaseOrderPolicies } from './policy.service';
import type { PolicyRecord } from './policy.state-machine';

const buyer = 'ORG-BUYER';
const union = 'ORG-UNION';
const other = 'ORG-OTHER';
const env = {
  RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
  PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
  PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
} as unknown as ProcurementEnv;
const now = new Date('2026-01-01T00:00:00.000Z');
const step = {
  authorityOrganizationId: other,
  role: 'ORGANIZATION_ADMIN',
  label: 'بررسی سفارش',
  minAmountMinor: '9007199254740992',
  maxAmountMinor: '9007199254740993',
};
const input = { organizationId: buyer, steps: [step, step] };
const allocation = { id: 'policy-1', policyVersion: 8 };
const draftVersion = { expectedVersion: 1 };
const pendingVersion = { expectedVersion: 2 };
const activeVersion = { expectedVersion: 3 };
const author = { userId: 'USR-ONE', roles: ['UNION_ADMIN'], organizationId: union };
const submitter = { ...author, userId: 'USR-TWO' };
const approver = { userId: 'USR-THREE', roles: ['SYSTEM_ADMIN'] };
const issuer = { userId: 'USR-FOUR', roles: ['ORGANIZATION_ADMIN'], organizationId: buyer };
function asActor<T>(actor: Partial<RequestContext>, fn: () => T): T {
  return runWithContext(
    {
      correlationId: 'corr',
      authType: 'USER',
      platformUserId: true,
      issuer: 'realm',
      subject: 'sub-' + actor.userId,
      ...actor,
    } as RequestContext,
    fn,
  );
}

describe('purchase order policy decisions', () => {
  const withinVersion = jest.fn<Promise<number | null>, [string, string]>();
  const policies = new PurchaseOrderPolicies(new ProcurementAccess(env), { withinVersion }, env);
  beforeEach(() => {
    withinVersion.mockReset().mockResolvedValue(7);
  });
  function draft(): Promise<PolicyRecord> {
    return asActor(author, () => policies.draft(input, allocation, now));
  }
  async function pending(): Promise<PolicyRecord> {
    const record = await draft();
    return asActor(submitter, () => policies.submit(record, draftVersion, now));
  }
  async function active(): Promise<PolicyRecord> {
    const record = await pending();
    return (await asActor(approver, () => policies.approve(record, pendingVersion, null, now)))
      .activated;
  }
  it('freezes ordered steps and snapshots the approved text without actor evidence', async () => {
    const record = await active();
    expect(withinVersion.mock.calls).toEqual([
      [union, buyer],
      [union, buyer],
      [union, buyer],
    ]);
    for (const actor of [author, issuer, approver]) {
      const view = asActor(actor, () => policies.read(record));
      expect(view).toMatchObject({
        organizationId: buyer,
        authorOrganizationId: union,
        status: 'ACTIVE',
        version: 3,
      });
      expect(JSON.stringify(view)).not.toContain('USR-');
    }
    withinVersion.mockResolvedValueOnce(9);
    const snapshot = await asActor(issuer, () => policies.snapshot(record));
    expect(snapshot).toEqual({
      policyId: allocation.id,
      policyVersion: 8,
      organizationId: buyer,
      workflowKey: 'procurement.purchase_order',
      hierarchyVersion: 9,
      steps: [
        { ...step, stepOrder: 1 },
        { ...step, stepOrder: 2 },
      ],
    });
    expect(snapshot.steps[0]).not.toBe(record.view.steps[0]);
    for (const obj of [
      record,
      record.view,
      record.view.steps,
      record.view.steps[0],
      snapshot,
      snapshot.steps,
      snapshot.steps[0],
    ])
      expect(Object.isFrozen(obj)).toBe(true);
    const retired = asActor(author, () => policies.retire(record, activeVersion));
    expect(retired.view.status).toBe('RETIRED');
    expect(record.view.status).toBe('ACTIVE');
    expect(await policies.reconcile(retired)).toBe(retired);
  });
  it.each([
    { role: 'AUDITOR' },
    { role: 'SYSTEM_ADMIN' },
    { role: 'NOT_A_ROLE' },
    { label: ' ' },
    { minAmountMinor: '12.5' },
    { maxAmountMinor: 'bad' },
    { minAmountMinor: '0' },
    { minAmountMinor: 1 },
    { maxAmountMinor: '9223372036854775808' },
    { maxAmountMinor: step.minAmountMinor },
    { maxAmountMinor: '1' },
    { stepOrder: 2 },
  ])('refuses invalid step %j before contacting the directory', async (fields) => {
    await expect(
      asActor(author, () =>
        policies.draft({ ...input, steps: [{ ...step, ...fields }] }, allocation, now),
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(withinVersion).not.toHaveBeenCalled();
  });
  it.each([
    issuer,
    { ...author, roles: ['UNION_ADMIN', 'AUDITOR'] },
    { ...author, authType: 'SERVICE' as const },
  ])('denies unauthorized writers', async (actor) => {
    await expect(
      asActor(actor, () => policies.draft(input, allocation, now)),
    ).rejects.toMatchObject({ status: 403 });
    expect(withinVersion).not.toHaveBeenCalled();
  });
  it('rejects forged ownership, a foreign author and an unconfirmed buyer', async () => {
    await expect(
      asActor(author, () =>
        policies.draft({ ...input, authorOrganizationId: other }, allocation, now),
      ),
    ).rejects.toMatchObject({ status: 400 });
    withinVersion.mockResolvedValueOnce(null);
    await expect(draft()).rejects.toMatchObject({ status: 403 });
    const record = await draft();
    const foreign = { ...author, organizationId: other };
    expect(() => asActor(foreign, () => policies.read(record))).toThrow(
      expect.objectContaining({ status: 404 }),
    );
    await expect(
      asActor(foreign, () => policies.submit(record, draftVersion, now)),
    ).rejects.toMatchObject({ status: 404 });
    expect(withinVersion).toHaveBeenCalledTimes(2);
  });
  it.each([
    [author.userId, 'different-sub', 403],
    [submitter.userId, 'different-sub', 403],
    [approver.userId, 'sub-' + author.userId, 403],
    [approver.userId, 'sub-' + submitter.userId, 403],
  ] as const)('blocks self-approval by user or subject %s %s', async (userId, subject, status) => {
    const record = await pending();
    await expect(
      asActor({ ...approver, userId, subject }, () =>
        policies.approve(record, pendingVersion, null, now),
      ),
    ).rejects.toMatchObject({ status });
    expect(withinVersion).toHaveBeenCalledTimes(2);
  });
  it('requires a platform decision and comparable identities', async () => {
    const record = await pending();
    for (const actor of [issuer, author])
      await expect(
        asActor(actor, () => policies.approve(record, pendingVersion, null, now)),
      ).rejects.toMatchObject({ status: 403 });
    await expect(
      asActor({ ...approver, issuer: 'another' }, () =>
        policies.approve(record, pendingVersion, null, now),
      ),
    ).rejects.toMatchObject({ status: 422 });
  });
  it('checks scope again on submission and decision, including platform submission for a union', async () => {
    const record = await draft();
    withinVersion.mockResolvedValueOnce(null);
    await expect(
      asActor({ ...approver, organizationId: union }, () =>
        policies.submit(record, draftVersion, now),
      ),
    ).rejects.toMatchObject({ status: 403 });
    expect(withinVersion).toHaveBeenLastCalledWith(union, buyer);
    const candidate = await pending();
    withinVersion.mockResolvedValueOnce(null);
    await expect(
      asActor(approver, () => policies.approve(candidate, pendingVersion, null, now)),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('replaces only the same buyer’s active policy, never a foreign tenant’s', async () => {
    const prior = await active();
    const admin = { ...approver, organizationId: other };
    const next = await asActor(admin, () =>
      policies.draft(input, { id: 'policy-2', policyVersion: 9 }, now),
    );
    const candidate = await asActor(admin, () => policies.submit(next, draftVersion, now));
    expect(withinVersion).toHaveBeenLastCalledWith(buyer, buyer);
    const decide = (current: PolicyRecord) =>
      asActor({ ...approver, userId: 'USR-FIVE' }, () =>
        policies.approve(candidate, pendingVersion, current, now),
      );
    await expect(
      decide({ ...prior, view: { ...prior.view, organizationId: other } }),
    ).rejects.toMatchObject({ status: 404 });
    const change = await decide(prior);
    expect(change.retired?.view).toMatchObject({ status: 'RETIRED', version: 4 });
    expect(change.activated.view.status).toBe('ACTIVE');
    expect(await policies.reconcile(change.activated)).toBe(change.activated);
  });
  it('fails closed on unavailable authority without manufacturing a suspension', async () => {
    const record = await active();
    const candidate = await pending();
    withinVersion.mockRejectedValue(RastaError.upstreamUnavailable('organization-service'));
    for (const command of [
      draft,
      () => policies.reconcile(record),
      () => asActor(issuer, () => policies.snapshot(record)),
      () => asActor(approver, () => policies.approve(candidate, pendingVersion, null, now)),
    ])
      await expect(command()).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
    expect(record.view.status).toBe('ACTIVE');
  });
  it('requires an unambiguous 404 before suspending pending or active union policies', async () => {
    const transport = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
    const hierarchy = new PolicyHierarchy(
      {
        ...env,
        ORGANIZATION_SERVICE_URL: 'https://organization.test',
        PROCUREMENT_ORGANIZATION_REQUEST_TIMEOUT_MS: 5000,
      },
      new InternalTokenService(randomBytes(24).toString('hex'), 'rasta-internal', 300),
      transport,
    );
    const reconciler = new PurchaseOrderPolicies(new ProcurementAccess(env), hierarchy, env);
    const bare = { code: 'NOT_FOUND', message: 'Organization not found' };
    const missing = {
      ...bare,
      correlationId: 'corr',
      timestamp: now.toISOString(),
      path: '/v1/organizations/' + buyer,
    };
    for (const record of [await pending(), await active()]) {
      const { status, version } = record.view;
      const reconcile = (): Promise<PolicyRecord> =>
        asActor({}, () => reconciler.reconcile(record));
      for (const body of [
        { ...missing, id: buyer, hierarchyVersion: 7 },
        bare,
        { ...missing, path: undefined },
        { ...missing, correlationId: undefined },
        { ...missing, path: '/v1/organizations/' + other },
        { ...missing, correlationId: 'corr-other' },
      ]) {
        transport.mockResolvedValueOnce(Response.json(body, { status: 404 }));
        await expect(reconcile()).rejects.toMatchObject({
          status: 503,
          code: 'UPSTREAM_UNAVAILABLE',
        });
        expect(record.view).toMatchObject({ status, version });
      }

      transport.mockResolvedValueOnce(Response.json(missing, { status: 404 }));
      await expect(reconcile()).resolves.toMatchObject({
        view: { status: 'SUSPENDED', version: version + 1 },
      });
    }
  });
  it('suspends moved pending and active union policies once and refuses stale snapshots', async () => {
    const records = [await pending(), await active()];
    withinVersion.mockResolvedValue(null);
    for (const record of records) {
      const suspended = await policies.reconcile(record);
      expect(suspended.view).toMatchObject({
        status: 'SUSPENDED',
        version: record.view.version + 1,
      });
      expect(await policies.reconcile(suspended)).toBe(suspended);
      await expect(asActor(issuer, () => policies.snapshot(suspended))).rejects.toMatchObject({
        status: 422,
      });
    }
    await expect(asActor(issuer, () => policies.snapshot(records[1]!))).rejects.toMatchObject({
      status: 403,
    });
  });
  it('denies foreign use, missing policy and inconsistent approval evidence', async () => {
    const record = await active();
    expect(() =>
      asActor({ ...author, organizationId: other }, () => policies.retire(record, activeVersion)),
    ).toThrow(expect.objectContaining({ status: 404 }));
    await expect(
      asActor({ ...issuer, organizationId: other }, () => policies.snapshot(record)),
    ).rejects.toMatchObject({ status: 404 });
    await expect(asActor(issuer, () => policies.snapshot(null))).rejects.toMatchObject({
      status: 422,
      details: [expect.objectContaining({ code: 'APPROVAL_POLICY_REQUIRED' })],
    });
    await expect(
      asActor(issuer, () => policies.snapshot({ ...record, decidedBy: record.author })),
    ).rejects.toMatchObject({ status: 403 });
  });
  it('fences stale decisions, requires rejection reason and prevents revival', async () => {
    const record = await pending();
    const reject = (reason: string) =>
      asActor(approver, () => policies.reject(record, { ...pendingVersion, reason }, now));
    expect(() => reject(' ')).toThrow(expect.objectContaining({ status: 400 }));
    await expect(
      asActor(approver, () => policies.approve(record, draftVersion, null, now)),
    ).rejects.toMatchObject({ status: 409 });
    const rejected = reject('بازبینی لازم است');
    expect(rejected.view.status).toBe('REJECTED');
    await expect(
      asActor(approver, () => policies.approve(rejected, activeVersion, null, now)),
    ).rejects.toMatchObject({ status: 409 });
  });
  it('scopes ordinary lists to the selected organization and restricts the pending queue', async () => {
    const record = await pending();
    expect(asActor(author, () => policies.listScope())).toEqual({
      workflowKey: 'procurement.purchase_order',
      organizationId: union,
      authored: true,
      governed: false,
    });
    expect(asActor(issuer, () => policies.listScope())).toMatchObject({
      organizationId: buyer,
      authored: false,
      governed: true,
    });
    const supplier = { ...issuer, roles: ['SUPPLIER'] };
    expect(() => asActor(supplier, () => policies.listScope())).toThrow(
      expect.objectContaining({ status: 403 }),
    );
    expect(() => asActor(supplier, () => policies.read(record))).toThrow(
      expect.objectContaining({ status: 404 }),
    );
    expect(() => asActor(approver, () => policies.listScope())).toThrow(
      expect.objectContaining({ status: 403 }),
    );
    expect(asActor({ ...approver, organizationId: other }, () => policies.listScope())).toEqual({
      workflowKey: 'procurement.purchase_order',
      organizationId: other,
      authored: true,
      governed: true,
    });
    expect(asActor(approver, () => policies.pendingScope())).toEqual({
      workflowKey: 'procurement.purchase_order',
      status: 'PENDING_PLATFORM_APPROVAL',
    });
    for (const actor of [
      author,
      issuer,
      supplier,
      { ...approver, roles: ['SYSTEM_ADMIN', 'AUDITOR'] },
      { ...approver, platformUserId: false },
    ])
      expect(() => asActor(actor, () => policies.pendingScope())).toThrow(
        expect.objectContaining({ status: 403 }),
      );
  });
  it('advances the evidence floor once without changing the policy text or sequence', async () => {
    for (const record of [await pending(), await active()]) {
      withinVersion.mockResolvedValueOnce(9);
      const advanced = await policies.reconcile(record);
      expect(advanced).toEqual({
        ...record,
        hierarchyVersion: 9,
        view: { ...record.view, version: record.view.version + 1 },
      });
      withinVersion.mockResolvedValueOnce(9);
      expect(await policies.reconcile(advanced)).toBe(advanced);
      await expect(policies.reconcile(advanced)).rejects.toMatchObject({ status: 503 });
    }
  });
  it('does not trust an older directory version', async () => {
    const record = await active();
    withinVersion.mockResolvedValue(6);
    await expect(asActor(issuer, () => policies.snapshot(record))).rejects.toMatchObject({
      status: 503,
    });
    await expect(policies.reconcile(record)).rejects.toMatchObject({ status: 503 });
  });
  it('denies commands when the RFQ module is disabled', async () => {
    const record = await active();
    withinVersion.mockClear();
    const disabled = new PurchaseOrderPolicies(
      new ProcurementAccess(env),
      { withinVersion },
      {
        ...env,
        RASTA_PROVINCE_PROFILE: { ...env.RASTA_PROVINCE_PROFILE!, modules: ['procurement'] },
      },
    );
    await expect(
      asActor(author, () => disabled.draft(input, allocation, now)),
    ).rejects.toMatchObject({ status: 403 });
    await expect(disabled.reconcile(record)).rejects.toMatchObject({ status: 403 });
    expect(withinVersion).not.toHaveBeenCalled();
  });
});
