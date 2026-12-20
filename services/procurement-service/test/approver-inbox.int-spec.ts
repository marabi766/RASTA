import { randomUUID } from 'node:crypto';
import { quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import http from 'supertest';
import { ulid } from 'ulid';
import { ProcurementAccess } from '../src/access/access';
import type { ProcurementEnv } from '../src/config/env';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../src/prisma/prisma.service';
import {
  recordApprovalRequest,
  type ApprovalRequestPreview,
} from '../src/purchase-order/approval-request';
import { createEnqueueRequestAudit } from '../src/purchase-order/approval-request-audit';
import {
  getApproverInboxDetail,
  listApproverInbox,
  type ApproverInboxDependencies,
} from '../src/purchase-order/approver-inbox';
import { createApproverInboxReader } from '../src/purchase-order/approver-inbox.reader';
import { rfqViewSchema } from '../src/rfq/dto';
import type { RfqKeyProvider } from '../src/rfq/key-provider';
import { OpeningMemberships } from '../src/rfq/opening-memberships.client';
import { ENV, RFQ_KEY_PROVIDER } from '../src/tokens';
import { actor, key } from './api-helpers';
import { newOrganizationId } from './helpers';
import { startRfqApi, type RfqHarness } from './rfq-helpers';

const unitPriceMinor = '9007199254740993';
const role = 'UNION_ADMIN';
const laterRole = 'ORGANIZATION_ADMIN';
const authority = newOrganizationId();
const supplier = newOrganizationId();
const withdrawn = newOrganizationId();
const grant = { organizationId: authority, roles: [role] };
const caller: RequestContext = {
  ...grant,
  organizationIds: [authority],
  authType: 'USER',
  platformUserId: true,
  userId: 'USR_APPROVER',
  issuer: 'issuer',
  subject: 'approver',
  requestId: randomUUID(),
  correlationId: randomUUID(),
  startedAt: 0,
};
const requester = { userId: 'USR_SELECTOR', issuer: 'issuer', subject: 'selector' };
const now = new Date('2031-02-02T12:00:00Z');

function preview(
  organizationId = newOrganizationId(),
  rfqId = 'RFQ_' + ulid(),
  quotationId = 'QOT_' + ulid(),
  supplierOrganizationId = supplier,
  revision = 1,
  quantity = 3,
  authorityOrganizationId = authority,
): ApprovalRequestPreview {
  const step = {
    authorityOrganizationId,
    role,
    label: 'بررسی سفارش',
    stepOrder: 2,
  } as const;
  const steps: ApprovalRequestPreview['steps'] = [step, { ...step, role: laterRole, stepOrder: 3 }];
  return {
    terms: {
      organizationId,
      rfqId,
      quotationId,
      supplierOrganizationId,
      revision,
      quantity,
      rfqVersion: 6,
      matrixDigest: 'a'.repeat(64),
      rank: 2,
      tied: false,
      justification: 'زمان تحویل کوتاه‌تر',
      unitPriceMinor,
      amountMinor: (BigInt(unitPriceMinor) * BigInt(quantity)).toString(),
    },
    policy: {
      organizationId,
      workflowKey: WORKFLOW,
      policyId: 'POP_' + ulid(),
      policyVersion: 2,
      hierarchyVersion: 1,
      steps: [{ ...step, stepOrder: 1, maxAmountMinor: '100' }, ...steps],
    },
    steps,
  };
}

function fixture() {
  const env = {
    SERVICE_VERSION: '1.0.0',
    RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
    PROCUREMENT_COI_RULES: [],
  } as unknown as ProcurementEnv;
  const row = {
    ...preview(),
    requester,
    approvalId: 'POA_' + ulid(),
    currentStepOrder: 2,
    bidderOrganizationIds: [supplier, withdrawn],
  };
  const query = jest
    .fn<Promise<unknown[]>, [TemplateStringsArray, ...unknown[]]>()
    .mockResolvedValue([row]);
  const findFirst = jest.fn().mockResolvedValue(null);
  const tx = { $queryRaw: query, rfq: { findFirst } } as unknown as ExtendedPrismaClient;
  const read = jest.fn(async (_userId: string) => ({
    asOf: now.toISOString(),
    memberships: [grant],
  }));
  const audit = jest
    .fn<Promise<void>, Parameters<ApproverInboxDependencies['auditInboxRefusal']>>()
    .mockResolvedValue(undefined);
  const clock = jest.fn().mockResolvedValue(now);
  const deps: ApproverInboxDependencies = {
    env,
    access: new ProcurementAccess(env),
    keys: {} as RfqKeyProvider,
    memberships: { read },
    clock: { now: clock },
    auditInboxRefusal: audit,
    prisma: { transaction: async (run) => run(tx) },
  };
  const list = (overrides: Partial<RequestContext> = {}, cursor?: unknown) =>
    runWithContext({ ...caller, ...overrides }, () => listApproverInbox(deps, cursor));
  const detail = (overrides: Partial<RequestContext> = {}) =>
    runWithContext({ ...caller, ...overrides }, () => getApproverInboxDetail(deps, row.approvalId));
  return { deps, row, list, detail, query, findFirst, read, audit, clock };
}

describe('approver inbox', () => {
  it('binds reads to the current caller and fails closed if the independent outbox write fails', async () => {
    const f = fixture();
    const insert = jest.fn().mockResolvedValue({});
    const tx = {
      $queryRaw: f.query,
      $queryRawUnsafe: async () => [{ allocated: 1n }],
      outboxMessage: { create: insert },
    } as unknown as ExtendedPrismaClient;
    const reader = createApproverInboxReader({
      ...f.deps,
      prisma: { transaction: async (run) => run(tx) },
    });
    const { approvalId, currentStepOrder, terms } = f.row;
    const detail = () => reader.detail(approvalId);
    await expect(runWithContext(caller, reader.list)).resolves.toStrictEqual({
      items: [{ approvalId, currentStepOrder, terms }],
      nextCursor: null,
    });
    await expect(runWithContext(caller, detail)).resolves.toStrictEqual({
      approvalId,
      currentStepOrder,
      terms,
    });
    expect(insert).not.toHaveBeenCalled();

    const bidder = { ...caller, organizationIds: [authority, supplier] };
    await expect(runWithContext(bidder, detail)).rejects.toMatchObject({ status: 404 });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert.mock.calls[0]![0].data).toMatchObject({
      organizationId: authority,
      eventName: 'PURCHASE_ORDER_APPROVAL_DENIED',
      payload: {
        payload: {
          action: 'INBOX',
          organizationId: authority,
          actorId: caller.userId,
          requestId: caller.requestId,
          correlationId: caller.correlationId,
          refusalCode: 'FORBIDDEN',
        },
      },
    });
    insert.mockRejectedValueOnce(new Error(unitPriceMinor));
    const failure: unknown = await runWithContext(bidder, reader.list).catch(
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({ status: 500 });
    expectNotDisclosed(
      [failure, insert.mock.calls],
      [approvalId, supplier, unitPriceMinor, terms.amountMinor],
    );
    expect(f.audit).not.toHaveBeenCalled();
  });

  it('rechecks the applicable step and the requester for every detail read', async () => {
    const f = fixture();
    const { approvalId, currentStepOrder, terms } = f.row;
    await expect(f.detail()).resolves.toStrictEqual({ approvalId, currentStepOrder, terms });
    await expect(f.detail({ subject: requester.subject })).rejects.toMatchObject({ status: 404 });
    f.query.mockResolvedValueOnce([{ ...f.row, currentStepOrder: 3 }]);
    await expect(f.detail()).rejects.toMatchObject({ status: 404 });
    f.query.mockResolvedValueOnce([{ ...f.row, terms: { ...terms, requester } }]);
    await expect(f.detail()).rejects.toMatchObject({ status: 404 });
    expect(f.read).toHaveBeenCalledTimes(4);
    expect(f.audit).toHaveBeenCalledTimes(3);
  });

  it.each(['signed', 'live'])(
    'hides detail for a %s membership of a withdrawn bidder',
    async (source) => {
      const f = fixture();
      if (source === 'live')
        f.read.mockResolvedValueOnce({
          asOf: now.toISOString(),
          memberships: [grant, { organizationId: withdrawn, roles: [] }],
        });
      await expect(
        f.detail(source === 'signed' ? { organizationIds: [authority, withdrawn] } : {}),
      ).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ code: 'FORBIDDEN' }));
    },
  );

  it('withholds detail on identity expiry during the read, upstream failure or audit failure', async () => {
    const f = fixture();
    f.clock.mockResolvedValueOnce(now).mockResolvedValueOnce(new Date(now.getTime() + 30001));
    await expect(f.detail()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    f.read.mockRejectedValueOnce(new Error(unitPriceMinor));
    await expect(f.detail()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    f.audit.mockRejectedValueOnce(new Error(unitPriceMinor));
    await expect(f.detail({ organizationIds: [authority, supplier] })).rejects.toMatchObject({
      status: 500,
    });
    expect(f.audit).toHaveBeenCalledTimes(3);
    expectNotDisclosed(f.audit.mock.calls, [unitPriceMinor, f.row.approvalId, supplier]);
  });

  it('binds only intersecting roles and returns strictly frozen terms with exact rial strings', async () => {
    const f = fixture();
    const { approvalId, terms } = f.row;
    await expect(f.list({ roles: [role, laterRole] })).resolves.toStrictEqual({
      items: [{ approvalId, currentStepOrder: 2, terms }],
      nextCursor: null,
    });
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(f.read).toHaveBeenCalledWith(caller.userId);
    expect(f.query.mock.calls[0]!.slice(1, 3)).toEqual([authority, [role]]);
    expect(f.audit).not.toHaveBeenCalled();
  });

  it.each(['SUPPLIER', 'SYSTEM_ADMIN', 'AUDITOR'])(
    'excludes mixed %s roles before identity or storage',
    async (excluded) => {
      const f = fixture();
      await expect(f.list({ roles: [role, excluded] })).rejects.toMatchObject({ status: 404 });
      expect(f.read).not.toHaveBeenCalled();
      expect(f.query).not.toHaveBeenCalled();
      expect(f.audit).toHaveBeenCalledTimes(1);
    },
  );

  it('denies a revoked role and rechecks the signed step even for a misdirected row', async () => {
    const f = fixture();
    f.read.mockResolvedValueOnce({
      asOf: now.toISOString(),
      memberships: [{ ...grant, roles: [laterRole] }],
    });
    await expect(f.list()).rejects.toMatchObject({ status: 404 });
    expect(f.query).not.toHaveBeenCalled();
    const other = newOrganizationId();
    f.read.mockResolvedValueOnce({
      asOf: now.toISOString(),
      memberships: [{ ...grant, organizationId: other }],
    });
    await expect(
      f.list({ organizationId: other, organizationIds: [other, authority] }),
    ).rejects.toMatchObject({ status: 404 });
    expect(f.audit).toHaveBeenCalledTimes(2);
  });

  it.each(['signed', 'live'])(
    'denies the entire page for a %s membership of a withdrawn bidder',
    async (source) => {
      const f = fixture();
      f.query.mockResolvedValue([{ ...f.row, bidderOrganizationIds: [supplier] }, f.row]);
      if (source === 'live')
        f.read.mockResolvedValueOnce({
          asOf: now.toISOString(),
          memberships: [grant, { organizationId: withdrawn, roles: [] }],
        });
      await expect(
        f.list(source === 'signed' ? { organizationIds: [authority, withdrawn] } : {}),
      ).rejects.toMatchObject({ status: 403, details: [{ code: 'CONFLICT_OF_INTEREST' }] });
      expect(f.audit).toHaveBeenCalledWith({
        organizationId: authority,
        userId: caller.userId,
        requestId: caller.requestId,
        correlationId: caller.correlationId,
        code: 'FORBIDDEN',
      });
    },
  );

  it('withholds all items on unavailable or expiring identity, including through errors and audit', async () => {
    const f = fixture();
    f.read.mockRejectedValueOnce(new Error(unitPriceMinor));
    const error: unknown = await f.list().catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.query).not.toHaveBeenCalled();
    f.clock.mockResolvedValueOnce(now).mockResolvedValueOnce(new Date(now.getTime() + 30001));
    await expect(f.list()).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(f.audit).toHaveBeenCalledTimes(2);
    expectNotDisclosed(
      [error, f.audit.mock.calls],
      [unitPriceMinor, f.row.terms.rfqId, f.row.approvalId],
    );
  });

  it('denies a later role even if storage returns a pending round for the current role', async () => {
    const f = fixture();
    f.read.mockResolvedValueOnce({
      asOf: now.toISOString(),
      memberships: [{ ...grant, roles: [laterRole] }],
    });
    await expect(f.list({ roles: [laterRole] })).rejects.toMatchObject({ status: 404 });
    expect(f.query.mock.calls[0]!.slice(1, 3)).toEqual([authority, [laterRole]]);
    expect(f.audit).toHaveBeenCalledTimes(1);
  });

  it('fails closed without leaking terms when refusal auditing fails', async () => {
    const f = fixture();
    f.audit.mockRejectedValueOnce(new Error(unitPriceMinor));
    const error: unknown = await f
      .list({ organizationIds: [authority, supplier] })
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({ status: 500 });
    expectNotDisclosed([error, f.audit.mock.calls], [unitPriceMinor, f.row.approvalId, supplier]);
  });

  it('requires buyer-scoped evaluation evidence when the evaluator rule is active', async () => {
    const f = fixture();
    const { organizationId, rfqId } = f.row.terms;
    f.deps.env.PROCUREMENT_COI_RULES.push('SELECTOR_NOT_EVALUATOR');
    await expect(f.list()).rejects.toMatchObject({ status: 404 });
    await expect(f.detail()).rejects.toMatchObject({ status: 404 });
    expect(f.findFirst).toHaveBeenCalledTimes(2);
    expect(f.findFirst).toHaveBeenCalledWith({
      where: { organizationId, id: rfqId, version: 6, status: 'EVALUATED' },
    });
  });

  it('fails closed on self-approval, modified steps, amount or extraneous terms', async () => {
    const f = fixture();
    await expect(f.list({ subject: requester.subject })).rejects.toMatchObject({ status: 403 });
    f.query.mockResolvedValueOnce([{ ...f.row, steps: f.row.steps.slice(1) }]);
    await expect(f.list()).rejects.toMatchObject({ status: 404 });
    f.query.mockResolvedValueOnce([
      { ...f.row, terms: { ...f.row.terms, amountMinor: unitPriceMinor } },
    ]);
    await expect(f.list()).rejects.toMatchObject({ status: 404 });
    f.query.mockResolvedValueOnce([{ ...f.row, terms: { ...f.row.terms, requester } }]);
    await expect(f.list()).rejects.toMatchObject({ status: 500 });
    expect(f.audit).toHaveBeenCalledTimes(4);
  });

  it('accepts only a composite cursor and reauthorizes each page', async () => {
    const f = fixture();
    await expect(f.list({}, { roles: [role] })).rejects.toMatchObject({ status: 400 });
    expect(f.query).not.toHaveBeenCalled();
    const rows = Array.from({ length: 20 }, () => ({ ...f.row, approvalId: 'POA_' + ulid() }));
    f.query.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    const { nextCursor } = await f.list();
    expect(nextCursor).toEqual({
      approvalId: rows.at(-1)?.approvalId,
      organizationId: f.row.terms.organizationId,
    });
    await expect(f.list({}, nextCursor)).resolves.toEqual({ items: [], nextCursor: null });
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(f.query.mock.calls[1]!.slice(1)).toEqual([
      authority,
      [role],
      expect.objectContaining({ values: [nextCursor?.approvalId, nextCursor?.organizationId, 20] }),
    ]);
  });
});

describe('PostgreSQL approver inbox', () => {
  let h: RfqHarness;
  beforeAll(async () => {
    // This synthetic round keeps the quotation open for the withdrawal check below.
    h = await startRfqApi({ PROCUREMENT_COI_RULES: 'EVALUATOR_NOT_RFQ_ISSUER' });
  });
  afterAll(async () => {
    await h?.close();
  });

  it('scopes a stored pending round to its current authority and role, then rechecks live conflicts', async () => {
    // Guarded PO history retains the quotation. Use a fresh buyer on disposable PostgreSQL.
    const { organizationId, aggregation } = await h.readyAggregation(newOrganizationId());
    const reviewer = { organizationId: h.org(), roles: [role] };
    const foreign = { organizationId: h.org(), roles: [role] };
    const context = (scope = reviewer): RequestContext => ({
      ...caller,
      ...scope,
      organizationIds: [scope.organizationId],
      requestId: randomUUID(),
      correlationId: randomUUID(),
    });
    const body = h.issueBody(aggregation);
    const { id: rfqId, totalQuantity } = rfqViewSchema.parse(
      (await h.admin(organizationId).issueRfq(aggregation.id, body).expect(201)).body,
    );
    const bidder = body.invitedSupplierOrganizationIds[0]!;
    await http(h.api.app.getHttpServer())
      .put('/v1/rfqs/' + rfqId + '/quotations/mine')
      .set('authorization', 'Bearer ' + actor(bidder, ['SUPPLIER']))
      .set('idempotency-key', key())
      .send({
        content: {
          unitPriceMinor,
          answers: [
            { criterionCode: 'PRICE', answer: 'پاسخ محرمانه' },
            { criterionCode: 'ISO', answer: 'بله' },
          ],
        },
      })
      .expect(200);
    const { quotationId, revision } = quotationSubmittedPayloadSchema.parse(
      (await h.events(organizationId, 'QUOTATION_SUBMITTED')).find(
        (event) => event.rfqId === rfqId,
      ),
    );
    const stored = preview(
      organizationId,
      rfqId,
      quotationId,
      bidder,
      revision,
      totalQuantity,
      reviewer.organizationId,
    );
    const buyer = {
      ...caller,
      ...requester,
      organizationId,
      organizationIds: [organizationId],
      roles: [laterRole],
    };
    const { prisma, app } = h.api;
    const env = app.get<ProcurementEnv>(ENV);
    const { approvalId } = await runWithContext(buyer, () =>
      prisma.transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM rfq WHERE organization_id=${organizationId} AND id=${rfqId} FOR UPDATE`;
        return recordApprovalRequest(tx, stored, {
          clock: h.clock,
          enqueueAudit: createEnqueueRequestAudit(env),
        });
      }),
    );
    const memberships = h.api.get(OpeningMemberships);
    const reader = createApproverInboxReader({
      access: h.api.get(ProcurementAccess),
      memberships,
      env,
      prisma,
      clock: h.clock,
      keys: app.get<RfqKeyProvider>(RFQ_KEY_PROVIDER),
    });
    const detail = () => reader.detail(approvalId);
    const item = { approvalId, currentStepOrder: 2, terms: stored.terms };
    await expect(runWithContext(context(), detail)).resolves.toStrictEqual(item);
    await expect(runWithContext(context(), reader.list)).resolves.toStrictEqual({
      items: [item],
      nextCursor: null,
    });

    const denied = 'PURCHASE_ORDER_APPROVAL_DENIED';
    const privateValues = [
      organizationId,
      approvalId,
      rfqId,
      quotationId,
      bidder,
      unitPriceMinor,
      stored.terms.amountMinor,
      stored.terms.matrixDigest,
      requester.userId,
      'پاسخ محرمانه',
    ];
    const expected = new Map<string, object[]>();
    async function refused(
      ctx: RequestContext,
      read: () => Promise<unknown>,
      refusalCode: 'NOT_FOUND' | 'FORBIDDEN' | 'UPSTREAM_UNAVAILABLE',
      status: number,
    ): Promise<void> {
      const result = runWithContext(ctx, read);
      await expect(result).rejects.toMatchObject({
        status,
        code: status === 404 ? 'NOT_FOUND' : refusalCode,
      });
      const failure: unknown = await result.catch((error: unknown) => error);
      expectNotDisclosed(failure, privateValues);
      const scope = ctx.organizationId!;
      const entries = expected.get(scope) ?? [];
      entries.push({
        action: 'INBOX',
        organizationId: scope,
        actorId: ctx.userId,
        requestId: ctx.requestId,
        correlationId: ctx.correlationId,
        refusalCode,
      });
      expected.set(scope, entries);
      const events = await h.events(scope, denied);
      expectNotDisclosed(events, privateValues);
      expect(events).toStrictEqual(entries);
    }

    await expect(h.events(reviewer.organizationId, denied)).resolves.toEqual([]);
    await refused(context(), () => reader.detail('POA_' + ulid()), 'NOT_FOUND', 404);
    for (const outsider of [{ ...reviewer, roles: [laterRole] }, foreign]) {
      await refused(context(outsider), detail, 'NOT_FOUND', 404);
      await expect(runWithContext(context(outsider), reader.list)).resolves.toStrictEqual({
        items: [],
        nextCursor: null,
      });
    }

    const read = jest.spyOn(memberships, 'read');
    const instant = await h.clock.now(prisma.client);
    const conflict = {
      asOf: instant.toISOString(),
      memberships: [reviewer, { organizationId: bidder, roles: [] }],
    };
    read.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict);
    await refused(context(), detail, 'FORBIDDEN', 404);
    await refused(context(), reader.list, 'FORBIDDEN', 403);
    const stale = {
      asOf: new Date(
        instant.getTime() - env.PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS - 1,
      ).toISOString(),
      memberships: [reviewer],
    };
    read.mockResolvedValueOnce(stale).mockResolvedValueOnce(stale);
    await refused(context(), detail, 'UPSTREAM_UNAVAILABLE', 503);
    await refused(context(), reader.list, 'UPSTREAM_UNAVAILABLE', 503);
    read.mockRejectedValueOnce(new Error(unitPriceMinor));
    await refused(context(), reader.list, 'UPSTREAM_UNAVAILABLE', 503);
    read.mockRestore();
    await http(h.api.app.getHttpServer())
      .post('/v1/rfqs/' + rfqId + '/quotations/mine/withdraw')
      .set('authorization', 'Bearer ' + actor(bidder, ['SUPPLIER']))
      .set('idempotency-key', key())
      .send({ expectedRevision: revision })
      .expect(200);
    await refused(context(), detail, 'NOT_FOUND', 404);
    await expect(runWithContext(context(), reader.list)).resolves.toStrictEqual({
      items: [],
      nextCursor: null,
    });
    await expect(h.events(organizationId, denied)).resolves.toEqual([]);
    await expect(h.events(bidder, denied)).resolves.toEqual([]);
  });
});
