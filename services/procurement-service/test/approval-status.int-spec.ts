import { randomUUID } from 'node:crypto';
import { VersioningType } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { quotationSubmittedPayloadSchema } from '@rasta/contracts';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RequestContextMiddleware,
  RolesGuard,
  runWithContext,
} from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import http from 'supertest';
import { ProcurementAccess } from '../src/access/access';
import type { ProcurementRuntimeEnv } from '../src/config/env';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import { recordApprovalRequest } from '../src/purchase-order/approval-request';
import type { ApprovalStatusDependencies } from '../src/purchase-order/approval-status';
import {
  BUYER_APPROVAL_DEPENDENCIES,
  PurchaseOrderController,
} from '../src/purchase-order/purchase-order.controller';
import { rfqViewSchema } from '../src/rfq/dto';
import { ENV } from '../src/tokens';
import { actor, apiAuthOptions, buyer, key, TestClock } from './api-helpers';
import { newOrganizationId } from './helpers';
import { startRfqApi } from './rfq-helpers';

const reader = 'PROCUREMENT_USER';
const userId = 'USR_READER';
const unitPriceMinor = '9007199254740993';
const answer = 'پاسخ محرمانه';
const path = (id: string): string => '/v1/rfqs/' + id + '/purchase-order-approvals';
function requiredSteps(authorityOrganizationId: string) {
  const role = 'ORGANIZATION_ADMIN' as const;
  return [
    { authorityOrganizationId, role, label: 'بررسی سفارش', stepOrder: 2 },
    { authorityOrganizationId, role, label: 'تصویب سفارش', stepOrder: 4 },
  ];
}

// Mount only the PO controller. No command, idempotency or decision store is provided.
async function isolated(
  organizationId: string,
  prisma: ApprovalStatusDependencies['prisma'],
  clock: TestClock,
  now: Date,
) {
  const env = {
    OIDC_ISSUER_URL: 'https://issuer.invalid',
    RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
    PROCUREMENT_DEMAND_ROLES: [reader],
    PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
    PROCUREMENT_RFQ_OPEN_ROLES: [reader],
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
  } as ProcurementRuntimeEnv;
  const live = { asOf: now.toISOString(), memberships: [{ organizationId, roles: [reader] }] };
  const read = jest.fn(async () => live);
  const audit = jest
    .fn<Promise<void>, Parameters<ApprovalStatusDependencies['auditStatusRefusal']>>()
    .mockResolvedValue(undefined);
  const deps: ApprovalStatusDependencies = {
    env,
    access: new ProcurementAccess(env),
    memberships: { read },
    prisma,
    clock,
    auditStatusRefusal: audit,
  };
  const module = await Test.createTestingModule({
    controllers: [PurchaseOrderController],
    providers: [
      AllExceptionsFilter,
      { provide: ENV, useValue: env },
      { provide: BUYER_APPROVAL_DEPENDENCIES, useValue: deps },
      { provide: AUTH_OPTIONS, useValue: apiAuthOptions(env) },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      {
        provide: EXCEPTION_FILTER_LOGGER,
        useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
    ],
  }).compile();
  const app = module.createNestApplication({ logger: false });
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalFilters(module.get(AllExceptionsFilter));
  const context = new RequestContextMiddleware();
  app.use(context.use.bind(context));
  await app.init();
  const get = (id: string, token = actor(organizationId, [reader], { rastaUserId: userId })) =>
    http(app.getHttpServer())
      .get(path(id))
      .set('Authorization', 'Bearer ' + token);
  return { app, live, read, audit, get, clock };
}

describe('isolated HTTP approval status', () => {
  const organizationId = newOrganizationId();
  const rfqId = 'RFQ_' + '2'.repeat(26);
  const steps = requiredSteps(organizationId);
  const terms = {
    rfqId,
    rfqVersion: 6,
    quotationId: 'QOT_' + '1'.repeat(26),
    revision: 1,
    supplierOrganizationId: newOrganizationId(),
    quantity: 3,
    unitPriceMinor,
    amountMinor: '27021597764222979',
  };
  const pending = { status: 'PENDING', currentStepOrder: 2, steps, terms };
  const chain = steps.map((step, index) => ({ ...step, stepOrder: index === 0 ? 1 : 3 }));
  const query = jest.fn<Promise<unknown[]>, [TemplateStringsArray, ...unknown[]]>();
  let f: Awaited<ReturnType<typeof isolated>>;
  beforeEach(async () => {
    const clock = new TestClock();
    const now = new Date();
    clock.set(now);
    query.mockReset().mockResolvedValue([pending]);
    const prisma = {
      client: { $queryRaw: query },
    } as unknown as ApprovalStatusDependencies['prisma'];
    f = await isolated(organizationId, prisma, clock, now);
  });
  afterEach(async () => {
    await f.app.close();
  });

  it('uses the signed tenant and both membership sets in a read-only projection', async () => {
    const signed = newOrganizationId();
    const current = newOrganizationId();
    f.live.memberships.push({ organizationId: current, roles: ['SUPPLIER'] });
    const token = actor(organizationId, [reader], { memberships: [signed], rastaUserId: userId });
    await f
      .get(rfqId, token)
      .expect(200, { items: [pending] })
      .expect('Cache-Control', 'private, no-store');
    expect(f.read).toHaveBeenCalledWith(userId);
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, prices, org, id, memberships] = query.mock.calls[0]!;
    expect(prices).toBe(true);
    expect([org, id]).toEqual([organizationId, rfqId]);
    expect(memberships).toEqual(expect.arrayContaining([organizationId, signed, current]));
    expect(sql.join('?')).toMatch(/a\.organization_id = r\.organization_id AND a\.rfq_id = r\.id/);
    expect(sql.join('?')).toContain("a.terms->'unitPriceMinor'");
    expect(sql.join('?')).toContain("r.status = 'EVALUATED'");
    expect(sql.join('?')).not.toMatch(
      /\b(insert|update|delete|quotation_id|requester|policy_snapshot|justification|matrixDigest)\b|q\.revision/i,
    );
    expect(f.audit).not.toHaveBeenCalled();
  });

  it.each(['signed', 'live'])('redacts prices without the %s opening grant', async (source) => {
    const statusOnly = { ...pending, terms: null };
    const nonOpener = 'ORGANIZATION_ADMIN';
    if (source === 'live') f.live.memberships[0]!.roles = [nonOpener];
    const token = actor(organizationId, [source === 'signed' ? nonOpener : reader], {
      rastaUserId: userId,
    });
    query.mockResolvedValueOnce([statusOnly]);
    await f.get(rfqId, token).expect(200, { items: [statusOnly] });
    expect(query.mock.calls[0]![1]).toBe(false);
    const denied = await f.get(rfqId, token).expect(404);
    expectNotDisclosed([denied.body, f.audit.mock.calls], [unitPriceMinor, terms.quotationId]);
  });

  it.each(['signed', 'live', 'foreign RFQ'])('conceals a %s snapshot conflict', async (source) => {
    const supplier = terms.supplierOrganizationId;
    if (source === 'live')
      f.live.memberships.push({ organizationId: supplier, roles: ['SUPPLIER'] });
    const token = actor(organizationId, [reader], {
      memberships: source === 'signed' ? [supplier] : [],
      rastaUserId: userId,
    });
    const id = source === 'foreign RFQ' ? 'RFQ_' + '3'.repeat(26) : rfqId;
    const denied = await f.get(id, token).expect(404);
    expect(f.audit).toHaveBeenCalledTimes(1);
    expectNotDisclosed(
      [denied.body, f.audit.mock.calls],
      [supplier, unitPriceMinor, terms.quotationId],
    );
  });

  it.each([
    { amountMinor: '27021597764222978' },
    { unitPriceMinor: '0' + unitPriceMinor },
    { amountMinor: '9223372036854775808', unitPriceMinor: '4611686018427387904', quantity: 2 },
    { justification: answer },
  ])('withholds all rounds for invalid requested terms %#', async (invalid) => {
    query.mockResolvedValueOnce([pending, { ...pending, terms: { ...terms, ...invalid } }]);
    const denied = await f.get(rfqId).expect(500);
    expectNotDisclosed(
      [denied.body, f.audit.mock.calls],
      [unitPriceMinor, terms.quotationId, answer],
    );
  });

  it.each(['APPROVED', 'REJECTED'])(
    'retains the same requested terms at steps 1 → 3 → %s',
    async (status) => {
      for (const snapshot of [
        { status: 'PENDING', currentStepOrder: 1, steps: chain, terms },
        { status: 'PENDING', currentStepOrder: 3, steps: chain, terms },
        { status, currentStepOrder: null, steps: chain, terms },
      ]) {
        query.mockResolvedValueOnce([snapshot]);
        await f
          .get(rfqId)
          .expect(200, { items: [snapshot] })
          .expect('Cache-Control', 'private, no-store');
      }
      expect(f.audit).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['PENDING', null],
    ['PENDING', 2],
    ['PENDING', 4],
    ['APPROVED', 3],
    ['REJECTED', 1],
    ['APPROVED', undefined],
    ['UNKNOWN', null],
  ])(
    'withholds the whole list for status %s and invalid cursor %p',
    async (status, currentStepOrder) => {
      query.mockResolvedValueOnce([pending, { status, currentStepOrder, steps: chain, terms }]);
      const result = await f.get(rfqId).expect(500);
      expect(f.audit).toHaveBeenCalledTimes(1);
      expectNotDisclosed(
        [result.body, f.audit.mock.calls],
        steps.map((step) => step.label),
      );
    },
  );

  it.each([
    ['reversed', [...chain].reverse()],
    ['out of range', [{ ...chain[0], stepOrder: 21 }]],
    ['empty', []],
  ])('withholds approved requests with %s steps', async (_reason, invalidSteps) => {
    query.mockResolvedValueOnce([
      { status: 'APPROVED', currentStepOrder: null, steps: invalidSteps, terms },
    ]);
    const result = await f.get(rfqId).expect(500);
    expect(f.audit).toHaveBeenCalledTimes(1);
    expectNotDisclosed(
      [result.body, f.audit.mock.calls],
      steps.map((step) => step.label),
    );
  });

  it('distinguishes an empty owned list from a concealed RFQ and audits the latter', async () => {
    query
      .mockResolvedValueOnce([{ status: null, currentStepOrder: null, steps: null, terms: null }])
      .mockResolvedValueOnce([]);
    await f.get(rfqId).expect(200, { items: [] });
    const outsider = newOrganizationId();
    f.live.memberships = [{ organizationId: outsider, roles: [reader] }];
    const token = actor(outsider, [reader], { rastaUserId: userId });
    const denied = await f.get(rfqId, token).expect(404);
    expect(query.mock.calls[1]?.slice(2, 4)).toEqual([outsider, rfqId]);
    expectNotDisclosed(
      [denied.body, f.audit.mock.calls],
      [organizationId, ...steps.map((s) => s.label)],
    );
    expect(f.audit).toHaveBeenCalledTimes(1);
    expect(f.audit).toHaveBeenCalledWith({
      organizationId: outsider,
      userId,
      rfqId,
      code: 'NOT_FOUND',
      requestId: expect.any(String),
      correlationId: expect.any(String),
    });
  });

  it('withholds the result if memberships expire while reading the request', async () => {
    query.mockImplementationOnce(async () => {
      f.clock.set(new Date(Date.parse(f.live.asOf) + 60_000));
      return [pending];
    });
    const denied = await f.get(rfqId).expect(503);
    expectNotDisclosed(
      denied.body,
      steps.map((step) => step.label),
    );
    expect(f.audit).toHaveBeenCalledTimes(1);
  });

  it.each(['SUPPLIER', 'SYSTEM_ADMIN', 'UNION_ADMIN'])('conceals mixed %s access', async (role) => {
    await f.get(rfqId, actor(organizationId, [reader, role])).expect(404);
    expect(f.audit).toHaveBeenCalledTimes(1);
    expect(query).not.toHaveBeenCalled();
  });

  it('fails closed on revocation, stale identity and audit failure', async () => {
    f.live.memberships = [];
    await f.get(rfqId).expect(404);
    f.live.asOf = new Date(0).toISOString();
    await f.get(rfqId).expect(503);
    f.audit.mockRejectedValueOnce(new Error(answer));
    const denied = await f.get(rfqId).expect(500);
    expectNotDisclosed(denied.body, [answer]);
    expect(f.audit).toHaveBeenCalledTimes(3);
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects invalid IDs, missing authentication and unlinked accounts before storage', async () => {
    await f.get('bad').expect(400);
    await http(f.app.getHttpServer()).get(path(rfqId)).expect(401);
    await f.get(rfqId, actor(organizationId, [reader], { rastaUserId: null })).expect(403);
    expect(query).not.toHaveBeenCalled();
  });

  it('does not serialize malformed storage or database errors', async () => {
    query
      .mockResolvedValueOnce([{ ...pending, steps: [steps[0], steps[0]] }])
      .mockRejectedValueOnce(new Error(unitPriceMinor));
    for (const attempt of [1, 2]) {
      const result = await f.get(rfqId).expect(500);
      expectNotDisclosed(result.body, [unitPriceMinor, ...steps.map((s) => s.label)]);
      expect(f.audit).toHaveBeenCalledTimes(attempt);
    }
  });
});

describe('PostgreSQL buyer approval status', () => {
  let h: Awaited<ReturnType<typeof startRfqApi>>;
  beforeAll(async () => {
    h = await startRfqApi();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('reads only stored pending status and applicable steps, audits outsiders and never mutates the round', async () => {
    const { organizationId, aggregation } = await h.readyAggregation();
    const body = h.issueBody(aggregation);
    const { id: rfqId, totalQuantity } = rfqViewSchema.parse(
      (await h.admin(organizationId).issueRfq(aggregation.id, body).expect(201)).body,
    );
    const supplierOrganizationId = body.invitedSupplierOrganizationIds[0]!;
    await http(h.api.app.getHttpServer())
      .put('/v1/rfqs/' + rfqId + '/quotations/mine')
      .set('authorization', 'Bearer ' + actor(supplierOrganizationId, ['SUPPLIER']))
      .set('idempotency-key', key())
      .send({
        content: {
          unitPriceMinor,
          answers: [
            { criterionCode: 'PRICE', answer },
            { criterionCode: 'ISO', answer: 'بله' },
          ],
        },
      })
      .expect(200);
    const { quotationId, revision } = quotationSubmittedPayloadSchema.parse(
      (await h.events(organizationId, 'QUOTATION_SUBMITTED')).find((row) => row.rfqId === rfqId),
    );
    const requester = {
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
    const steps = requiredSteps(organizationId);
    const selected = steps.map((step) => ({ ...step, minAmountMinor: '101' }));
    const amountMinor = (BigInt(unitPriceMinor) * BigInt(totalQuantity)).toString();
    const { prisma } = h.api;
    const { approvalId } = await runWithContext(requester, () =>
      prisma.transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM rfq WHERE organization_id=${organizationId} AND id=${rfqId} FOR UPDATE`;
        return recordApprovalRequest(
          tx,
          {
            terms: {
              organizationId,
              rfqId,
              rfqVersion: 6,
              matrixDigest: 'a'.repeat(64),
              quotationId,
              revision,
              supplierOrganizationId,
              quantity: totalQuantity,
              rank: 1,
              tied: false,
              justification: null,
              unitPriceMinor,
              amountMinor,
            },
            policy: {
              organizationId,
              workflowKey: WORKFLOW,
              policyId: 'POP_01J00000000000000000000001',
              policyVersion: 2,
              hierarchyVersion: 1,
              steps: selected.flatMap((step) => [
                { ...steps[0]!, stepOrder: step.stepOrder - 1, maxAmountMinor: '100' },
                step,
              ]),
            },
            steps: selected,
          },
          { clock: h.clock, enqueueAudit: jest.fn().mockResolvedValue(undefined) },
        );
      }),
    );
    const versions = () =>
      runWithContext(
        requester,
        () => prisma.client.$queryRaw<{ id: string; version: string }[]>`
      SELECT id, xmin::text AS version FROM purchase_order_approval_request
      WHERE organization_id=${organizationId} AND rfq_id=${rfqId}`,
      );
    const before = await versions();
    expect(before).toEqual([{ id: approvalId, version: expect.any(String) }]);
    const f = await isolated(organizationId, prisma, h.clock, await h.clock.now(prisma.client));
    try {
      // This synthetic request predates evaluation. Its quotation is still sealed.
      const expected = { items: [{ status: 'PENDING', currentStepOrder: 2, steps, terms: null }] };
      await f.get(rfqId).expect(200, expected);
      await f.get(rfqId).expect(200, expected);
      expect(f.audit).not.toHaveBeenCalled();
      const conflict = await f
        .get(rfqId, actor(organizationId, [reader], { memberships: [supplierOrganizationId] }))
        .expect(404);
      f.live.memberships.push({ organizationId: supplierOrganizationId, roles: ['SUPPLIER'] });
      await f.get(rfqId).expect(404);
      const outsider = newOrganizationId();
      f.live.memberships = [{ organizationId: outsider, roles: [reader] }];
      const foreign = await f.get(rfqId, buyer(outsider)).expect(404);
      expect(f.audit).toHaveBeenCalledTimes(3);
      expect(f.audit).toHaveBeenLastCalledWith(
        expect.objectContaining({ organizationId: outsider, rfqId, code: 'NOT_FOUND' }),
      );
      expectNotDisclosed(
        [conflict.body, foreign.body, f.audit.mock.calls],
        [
          quotationId,
          approvalId,
          supplierOrganizationId,
          answer,
          amountMinor,
          unitPriceMinor,
          requester.userId,
          ...steps.map((s) => s.label),
        ],
      );
      expect(await versions()).toEqual(before);
    } finally {
      await f.app.close();
    }
  });
});
