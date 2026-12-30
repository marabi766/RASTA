import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { VersioningType } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { InternalTokenService, runWithContext } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import request from 'supertest';
import { ProcurementAccess } from '../access/access';
import { AppModule } from '../app.module';
import type { ProcurementEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import { PrismaService } from '../prisma/prisma.service';
import { prepareApprovalPolicy } from '../purchase-order/approval-policy';
import { useProcurementBodyParser } from '../shared/body-parser';
import { ENV } from '../tokens';
import { IsolatedPolicyModule } from './isolated-policy.module';
import { PolicyReadController } from './policy-read.controller';
import { PolicyWriteController } from './policy-write.controller';
import { PolicyRepository } from './policy.repository';
import { PurchaseOrderPolicies } from './policy.service';
import { PLATFORM, UNION, WORKFLOW } from './policy.state-machine';

const root = '/v1/purchase-order-policies';
const author = 'ORG-UNION';
const buyer = 'ORG-BUYER';
const buyerAdmin = 'ORGANIZATION_ADMIN';
const step = {
  authorityOrganizationId: buyer,
  role: buyerAdmin,
  label: 'بررسی سفارش',
  minAmountMinor: '9007199254740993',
};
const draft = { organizationId: buyer, steps: [step] };
// A policy threshold can share a substring with generated IDs.
const threshold = new RegExp(`(?<![0-9A-Za-z])${step.minAmountMinor}(?![0-9A-Za-z])`);
const submit = { expectedVersion: 1 };
const draftKey = 'draft-key';
const submitKey = 'submit-key';
const pending = 'PENDING_PLATFORM_APPROVAL';
const reviewerOrg = 'ORG-OTHER';
const decisionKey = 'decision-key';
const approval = { expectedVersion: 2 };
const retirement = { expectedVersion: 3 };
const retireKey = 'retire-key';
const reason = 'دلیل محرمانه رد سیاست';
const rejection = { ...approval, reason };
const decisions = [
  { action: 'approve', input: approval, status: 'ACTIVE', active: true, rejectionReason: null },
  { action: 'reject', input: rejection, status: 'REJECTED', active: null, rejectionReason: reason },
] as const;

type Row = Record<string, unknown>;
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => row[key] === value);
}

// Sequential Prisma double for the HTTP boundary. Locks and rollback require PostgreSQL.
function table(defaults: Row = {}) {
  const rows: Row[] = [];
  return {
    rows,
    create: ({ data }: { data: Row }) => rows.push({ ...defaults, ...data }),
    findFirst: ({ where }: { where: Row }) => rows.find((row) => matches(row, where)) ?? null,
    updateMany({ where, data }: { where: Row; data: Row }) {
      const found = rows.filter((row) => matches(row, where));
      for (const row of found) Object.assign(row, data);
      return { count: found.length };
    },
  };
}

describe('migration-gated policy writes over HTTP', () => {
  const policies = table({
    active: null,
    submittedAt: null,
    submittedBy: null,
    decidedBy: null,
    decidedAt: null,
    rejectionReason: null,
  });
  const audit = table();
  const claims = table();
  const outbox = table();
  const client = {
    outboxMessage: outbox,
    async $queryRawUnsafe(sql: string, topic?: string, key?: string): Promise<Row[]> {
      if (sql.includes('clock_timestamp()')) return [{ now: new Date() }];
      if (sql.includes('AS allocated') && topic && key) {
        const stream = outbox.rows.filter((row) => row.topic === topic && row.partitionKey === key);
        return [{ allocated: stream.length + 1 }];
      }
      throw new Error('Unsupported statement in disposable policy storage');
    },
    purchaseOrderPolicy: {
      ...policies,
      findMany({ where: { OR, ...where } }: { where: Row & { OR?: Row[] } }) {
        return policies.rows.filter(
          (row) => matches(row, where) && (!OR || OR.some((scope) => matches(row, scope))),
        );
      },
    },
    purchaseOrderPolicyAudit: audit,
    idempotencyKey: {
      ...claims,
      create({ data }: { data: Row }) {
        const { organizationId, endpoint, key } = data;
        if (claims.findFirst({ where: { organizationId, endpoint, key } }))
          throw Object.assign(new Error('duplicate claim'), { code: 'P2002' });
        claims.create({ data });
      },
      deleteMany({ where }: { where: Row }) {
        const index = claims.rows.findIndex((row) => matches(row, where));
        if (index < 0) return { count: 0 };
        claims.rows.splice(index, 1);
        return { count: 1 };
      },
    },
    $queryRaw: async () => [{ held: 1 }],
  };
  const prisma = {
    client,
    transaction: <T>(run: (tx: typeof client) => Promise<T>) => run(client),
  };
  const profile = { provinceId: 'test', modules: ['procurement', 'rfq'] };
  let enqueue: jest.SpiedFunction<EventPublisher['enqueue']>;
  const withinVersion = jest.fn<Promise<number | null>, [string, string]>();
  const tokens = new InternalTokenService(randomBytes(24).toString('hex'), 'rasta-internal', 300);
  const hierarchyTransport: typeof fetch = async (url, init): Promise<Response> => {
    const headers = new Headers(init?.headers);
    const correlationId = headers.get('x-correlation-id');
    const signed = await tokens.verify(
      String(headers.get('x-internal-token')),
      'organization-service',
    );
    const { pathname: path } = new URL(String(url));
    const id = path.split('/')[3];
    if (
      !correlationId ||
      !signed.organizationId ||
      !id ||
      path !== '/v1/organizations/' + id ||
      signed.callerService !== 'procurement-service' ||
      signed.purpose !== 'SERVICE'
    )
      throw new Error('Invalid hierarchy request');
    const hierarchyVersion = await withinVersion(signed.organizationId, id);
    const echo = { 'x-correlation-id': correlationId };
    if (hierarchyVersion === null) {
      return Response.json(
        {
          code: 'NOT_FOUND',
          message: 'Organization not found',
          correlationId,
          traceId: 'test-trace',
          path,
        },
        { status: 404, headers: echo },
      );
    }
    return Response.json({ id, hierarchyVersion }, { headers: echo });
  };
  let app: NestExpressApplication;
  const get = (path: string, token: string): request.Test =>
    request(app.getHttpServer())
      .get(path)
      .set('Authorization', 'Bearer ' + token);
  const post = (path: string, key: string, token: string = UNION): request.Test =>
    request(app.getHttpServer())
      .post(path)
      .set('Authorization', 'Bearer ' + token)
      .set('Idempotency-Key', key);

  async function createDraft(token: string = UNION): Promise<string> {
    const response = await post(root, draftKey, token)
      .send(draft)
      .expect('Cache-Control', 'private, no-store')
      .expect(201);
    expect(response.body).toEqual({ id: expect.stringMatching(/^POP_/), version: 1 });
    return response.body.id;
  }

  async function submitDraft(token: string = UNION): Promise<string> {
    const id = await createDraft(token);
    await post(root + '/' + id + '/submit', submitKey, token)
      .send(submit)
      .expect(200, { id, version: 2 });
    return id;
  }

  async function activatePolicy(): Promise<string> {
    const id = await submitDraft();
    await post(root + '/' + id + '/approve', decisionKey, PLATFORM)
      .send(approval)
      .expect(200, { id, version: 3 });
    return id;
  }

  function selectForBuyer() {
    return runWithContext(
      {
        requestId: 'selection-request',
        correlationId: 'selection-correlation',
        startedAt: 0,
        authType: 'USER',
        platformUserId: true,
        userId: 'USR-' + buyerAdmin,
        issuer: 'test-realm',
        subject: buyerAdmin,
        organizationId: buyer,
        organizationIds: [buyer],
        roles: [buyerAdmin],
      },
      async () => {
        const db = app.get(PrismaService);
        const bind = await prepareApprovalPolicy({
          access: app.get(ProcurementAccess),
          env: app.get(ENV),
          prisma: db,
          repository: app.get(PolicyRepository),
          policies: app.get(PurchaseOrderPolicies),
        });
        // A separate transaction client sees the same disposable rows.
        return bind({ ...db.client }, { organizationId: buyer });
      },
    );
  }

  function snapshot() {
    return structuredClone({
      policies: policies.rows,
      audit: audit.rows,
      claims: claims.rows,
      outbox: outbox.rows,
      events: enqueue.mock.calls.map(([, event]) => event),
    });
  }

  beforeAll(async () => {
    const tokenVerifier = {
      async verifyUserToken(token: string) {
        const reviewer = [PLATFORM, 'second-reviewer', 'unlinked-reviewer', 'no-issuer'].includes(
          token,
        );
        const organizationId =
          token === buyerAdmin ? buyer : token === 'foreign' || reviewer ? reviewerOrg : author;
        const role = reviewer
          ? PLATFORM
          : ['foreign', 'colleague', 'unlinked'].includes(token)
            ? UNION
            : token;
        return {
          sub: token,
          issuer: token === 'no-issuer' ? undefined : 'test-realm',
          rastaUserId: token.startsWith('unlinked') ? undefined : 'USR-' + token,
          organizationId,
          organizationIds: [organizationId],
          organizationRoles: [organizationId + ':' + (role === PLATFORM ? 'DRIVER' : role)],
          roles: [role],
          username: 'test',
          expiresAt: Date.now() + 60_000,
        };
      },
    };
    const module = await Test.createTestingModule({
      imports: [
        IsolatedPolicyModule.register({
          prisma: prisma as unknown as PrismaService,
          env: {
            SERVICE_VERSION: '0.1.0',
            ORGANIZATION_SERVICE_URL: 'https://organization.test',
            PROCUREMENT_ORGANIZATION_REQUEST_TIMEOUT_MS: 5000,
            RASTA_PROVINCE_PROFILE: profile,
            PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
            PROCUREMENT_RFQ_ISSUER_ROLES: [buyerAdmin],
            PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
            PROCUREMENT_IDEMPOTENCY_TTL_HOURS: 24,
            PROCUREMENT_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60,
            PROCUREMENT_CLOCK_SKEW_SECONDS: 1,
          } as unknown as ProcurementEnv,
          tokens,
          hierarchyTransport,
          tokenVerifier,
          logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
        }),
      ],
    }).compile();
    enqueue = jest.spyOn(module.get(EventPublisher), 'enqueue');
    app = module.createNestApplication<NestExpressApplication>({ logger: false });
    useProcurementBodyParser(app);
    app.enableVersioning({ type: VersioningType.URI });
    await app.init();
  });

  beforeEach(() => {
    for (const { rows } of [policies, audit, claims, outbox]) rows.length = 0;
    profile.modules = ['procurement', 'rfq'];
    jest.clearAllMocks();
    withinVersion
      .mockReset()
      .mockImplementation(async (scope, target) =>
        (scope === author || scope === buyer) && target === buyer ? 7 : null,
      );
  });
  afterAll(async () => app.close());

  it('keeps the policy routes isolated from production and order approval', () => {
    expect(Reflect.getMetadata('controllers', AppModule)).not.toContain(PolicyWriteController);
    expect(Reflect.getMetadata('controllers', AppModule)).not.toContain(PolicyReadController);
    const imports: Array<{ module?: unknown }> = Reflect.getMetadata('imports', AppModule) ?? [];
    expect(imports.map((item) => item.module ?? item)).not.toContain(IsolatedPolicyModule);
    expect(Reflect.getMetadata('controllers', IsolatedPolicyModule)).toEqual([
      PolicyReadController,
      PolicyWriteController,
    ]);
  });

  it('moves a scoped policy from review to the buyer’s active list after independent approval', async () => {
    const id = await submitDraft();
    const detail = root + '/' + id;
    const queue = root + '/pending-platform-approval';
    const active = root + '?status=ACTIVE';
    const empty = { items: [], nextCursor: null };
    await get(active, buyerAdmin).expect(200, empty);
    await get(queue, UNION).expect(403);
    const review = await get(queue, PLATFORM).expect(200);
    expect(review.body.items).toMatchObject([
      { id, organizationId: buyer, status: pending, version: 2 },
    ]);
    await post(detail + '/approve', decisionKey, PLATFORM)
      .send(approval)
      .expect(200, { id, version: 3 });
    const committed = snapshot();
    await get(queue, PLATFORM).expect(200, empty);
    const policy = await get(detail, buyerAdmin)
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    expect(policy.body).toEqual({
      id,
      organizationId: buyer,
      authorOrganizationId: author,
      workflowKey: WORKFLOW,
      status: 'ACTIVE',
      version: 3,
      steps: [{ ...step, stepOrder: 1 }],
      createdAt: expect.any(String),
      submittedAt: expect.any(String),
      decidedAt: expect.any(String),
      rejectionReason: null,
    });
    await get(active, buyerAdmin).expect(200, { items: [policy.body], nextCursor: null });
    await get(detail, UNION).expect(200, policy.body);
    await get(active, 'foreign').expect(200, empty);
    const hidden = await get(detail, 'foreign').expect(404);
    const spoof = await get(detail, 'foreign').set('X-Organization-Id', buyer).expect(403);
    expectNotDisclosed([hidden.body, spoof.body], [threshold, step.label], { input: draft });
    expect(snapshot()).toEqual(committed);
    expect(withinVersion.mock.calls).toEqual([
      [author, buyer],
      [author, buyer],
      [author, buyer],
    ]);
    expect(outbox.rows).toMatchObject(
      ['DRAFT', pending, 'ACTIVE'].map((status, index) => ({
        aggregateId: id,
        eventName: 'PURCHASE_ORDER_POLICY_CHANGED',
        organizationId: buyer,
        partitionKey: buyer,
        streamSeq: index + 1,
        correlationId: audit.rows[index]?.correlationId,
        payload: { payload: { policyId: id, status, version: index + 1 } },
      })),
    );
    expectNotDisclosed(outbox.rows, [threshold, step.label], { input: draft });
  });

  it('leaves no decision on a hierarchy outage and accepts a retry with the same key', async () => {
    const id = await submitDraft();
    const path = root + '/' + id + '/approve';
    const before = snapshot();
    withinVersion.mockRejectedValueOnce(new Error('Directory unavailable'));
    const outage = await post(path, decisionKey, PLATFORM).send(approval).expect(503);
    expect(outage.body.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(snapshot()).toEqual(before);
    await post(path, decisionKey, PLATFORM).send(approval).expect(200, { id, version: 3 });
    expect(outbox.rows).toHaveLength(3);
  });

  it('replays both receipts without repeating a transition or granting approval', async () => {
    const id = await createDraft();
    expect(policies.rows).toMatchObject([{ id, status: 'DRAFT', steps: [step], version: 1 }]);
    const path = root + '/' + id + '/submit';
    for (let attempt = 0; attempt < 2; attempt++) {
      await post(path, submitKey)
        .send(submit)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { id, version: 2 });
      expect(audit.rows).toHaveLength(2);
    }
    await post(root, draftKey).send(draft).expect(201, { id, version: 1 });
    expect(policies.rows).toMatchObject([
      {
        id,
        organizationId: buyer,
        authorOrganizationId: author,
        status: pending,
        version: 2,
        active: null,
        decidedAt: null,
        decidedBy: null,
      },
    ]);
    const evidence = {
      policyId: id,
      organizationId: buyer,
      actorOrganizationId: author,
      actorId: 'USR-' + UNION,
      correlationId: expect.any(String),
    };
    expect(audit.rows).toMatchObject([
      { ...evidence, action: 'draft', status: 'DRAFT', version: 1 },
      { ...evidence, action: 'submit', status: pending, version: 2 },
    ]);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue.mock.calls.map(([, event]) => event.payload)).toEqual([
      {
        policyId: id,
        organizationId: buyer,
        status: 'DRAFT',
        version: 1,
        policyVersion: 1,
        hierarchyVersion: 7,
      },
      {
        policyId: id,
        organizationId: buyer,
        status: pending,
        version: 2,
        policyVersion: 1,
        hierarchyVersion: 7,
      },
    ]);
    expect(withinVersion.mock.calls).toEqual([
      [author, buyer],
      [author, buyer],
    ]);
  });

  it.each(decisions)(
    'replays $action with one audited decision and a private receipt',
    async ({ action, input, status, active, rejectionReason }) => {
      const id = await submitDraft();
      const path = root + '/' + id + '/' + action;
      const receipt = { id, version: 3 };
      const decide = () =>
        post(path, decisionKey, PLATFORM)
          .send(input)
          .expect('Cache-Control', 'private, no-store')
          .expect(200, receipt);
      await decide();
      const committed = snapshot();
      await decide();
      expect(snapshot()).toEqual(committed);
      expect(policies.rows).toMatchObject([
        {
          ...receipt,
          organizationId: buyer,
          status,
          active,
          rejectionReason,
          decidedBy: { userId: 'USR-' + PLATFORM },
          decidedAt: expect.any(Date),
        },
      ]);
      const change = { policyId: id, organizationId: buyer, version: 3, status };
      expect(audit.rows).toHaveLength(3);
      expect(audit.rows.at(-1)).toMatchObject({
        ...change,
        action,
        actorOrganizationId: reviewerOrg,
        actorId: 'USR-' + PLATFORM,
        correlationId: expect.any(String),
      });
      expect(claims.rows).toHaveLength(3);
      expect(claims.rows.at(-1)).toMatchObject({
        organizationId: reviewerOrg,
        key: decisionKey,
        endpoint: 'purchase-order-policy.' + action,
        state: 'COMPLETED',
        responseBody: receipt,
      });
      expect(enqueue).toHaveBeenCalledTimes(3);
      expect(enqueue.mock.calls[2]?.[1].payload).toEqual({
        ...change,
        policyVersion: 1,
        hierarchyVersion: 7,
      });
      expect(withinVersion).toHaveBeenCalledTimes(action === 'approve' ? 3 : 2);

      const changed =
        action === 'approve' ? { expectedVersion: 3 } : { ...input, reason: 'علت متفاوت برای رد' };
      for (const [token, body] of [
        [PLATFORM, changed],
        ['second-reviewer', input],
      ] as const) {
        const conflict = await post(path, decisionKey, token).send(body).expect(409);
        expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect(conflict.text).not.toContain(reason);
      }
      await post(path, decisionKey, UNION).send(input).expect(403);
      profile.modules = ['procurement'];
      await post(path, decisionKey, PLATFORM).send(input).expect(403);
      expect(snapshot()).toEqual(committed);
    },
  );

  it.each(decisions)(
    'leaves pending state intact for stale or unauthorized $action',
    async ({ action, input }) => {
      const path = root + '/' + (await submitDraft()) + '/' + action;
      const before = snapshot();
      await request(app.getHttpServer())
        .post(path)
        .set('Idempotency-Key', decisionKey)
        .send(input)
        .expect(401);
      for (const token of [UNION, 'foreign', 'SUPPLIER', 'AUDITOR', 'unlinked-reviewer']) {
        await post(path, decisionKey, token).send(input).expect(403);
      }
      const mismatch = await post(path, decisionKey, PLATFORM)
        .set('X-Organization-Id', buyer)
        .send(input)
        .expect(403);
      expect(mismatch.body.code).toBe('TENANT_MISMATCH');
      const stale = await post(path, decisionKey, PLATFORM)
        .send({ ...input, expectedVersion: 1 })
        .expect(409);
      expect(stale.body.code).toBe('OPTIMISTIC_LOCK_FAILED');
      expect(snapshot()).toEqual(before);
    },
  );

  it.each([
    { token: UNION, actorOrganizationId: author, other: 'colleague' },
    { token: PLATFORM, actorOrganizationId: reviewerOrg, other: 'second-reviewer' },
  ])(
    'retires once as $token and closes selection for new orders',
    async ({ token, actorOrganizationId, other }) => {
      const id = await activatePolicy();
      const detail = root + '/' + id;
      const path = detail + '/retire';
      const previous = await selectForBuyer();
      expect(previous).toMatchObject({ policyId: id, organizationId: buyer, policyVersion: 1 });
      const receipt = { id, version: 4 };
      const retire = () =>
        post(path, retireKey, token)
          .send(retirement)
          .expect('Cache-Control', 'private, no-store')
          .expect(200, receipt);
      await retire();
      const committed = snapshot();
      await retire();
      expect(snapshot()).toEqual(committed);
      await get(root + '?status=ACTIVE', buyerAdmin).expect(200, { items: [], nextCursor: null });
      const retired = await get(detail, buyerAdmin).expect(200);
      expect(retired.body).toMatchObject({ ...receipt, status: 'RETIRED' });
      await expect(selectForBuyer()).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
        details: [{ path: 'purchaseOrder', code: 'APPROVAL_POLICY_REQUIRED' }],
      });
      expect(previous.steps).toEqual([{ ...step, stepOrder: 1 }]);
      const change = { policyId: id, organizationId: buyer, version: 4, status: 'RETIRED' };
      expect(audit.rows.filter((row) => row.action === 'retire')).toMatchObject([
        {
          ...change,
          actorOrganizationId,
          actorId: 'USR-' + token,
          correlationId: expect.any(String),
        },
      ]);
      expect(claims.rows.at(-1)).toMatchObject({
        organizationId: actorOrganizationId,
        endpoint: 'purchase-order-policy.retire',
        state: 'COMPLETED',
        responseBody: receipt,
      });
      expect(outbox.rows).toHaveLength(4);
      expect(enqueue.mock.calls.at(-1)?.[1].payload).toEqual({
        ...change,
        policyVersion: 1,
        hierarchyVersion: 7,
      });
      expectNotDisclosed(outbox.rows, [threshold, step.label], { input: draft });
      for (const [actor, input] of [
        [other, retirement],
        [token, { expectedVersion: 4 }],
      ] as const) {
        const conflict = await post(path, retireKey, actor).send(input).expect(409);
        expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      }
      profile.modules = ['procurement'];
      await post(path, retireKey, token).send(retirement).expect(403);
      expect(snapshot()).toEqual(committed);
    },
  );

  it('refuses stale, unauthorized and cross-tenant retirement without changing the active policy', async () => {
    const id = await activatePolicy();
    const path = root + '/' + id + '/retire';
    const before = snapshot();
    await request(app.getHttpServer())
      .post(path)
      .set('Idempotency-Key', retireKey)
      .send(retirement)
      .expect(401);
    for (const token of [buyerAdmin, 'SUPPLIER', 'AUDITOR', 'unlinked', 'unlinked-reviewer']) {
      await post(path, retireKey, token).send(retirement).expect(403);
    }
    const foreign = await post(path, retireKey, 'foreign').send(retirement).expect(404);
    const spoof = await post(path, retireKey, 'foreign')
      .set('X-Organization-Id', author)
      .send(retirement)
      .expect(403);
    expect(spoof.body.code).toBe('TENANT_MISMATCH');
    const stale = await post(path, retireKey).send(approval).expect(409);
    expect(stale.body.code).toBe('OPTIMISTIC_LOCK_FAILED');
    expectNotDisclosed([foreign.body, spoof.body, stale.body], [threshold, step.label], {
      input: draft,
    });
    expect(snapshot()).toEqual(before);
    await expect(selectForBuyer()).resolves.toMatchObject({ policyId: id });
  });

  it('refuses retirement before platform approval', async () => {
    const path = root + '/' + (await submitDraft()) + '/retire';
    const before = snapshot();
    const response = await post(path, retireKey, PLATFORM).send(approval).expect(409);
    expect(response.body.code).toBe('INVALID_STATE_TRANSITION');
    expect(snapshot()).toEqual(before);
  });

  it.each([...decisions, { action: 'retire', input: retirement }])(
    'fails closed on forged or ambiguous $action targets',
    async ({ action, input }) => {
      const id = action === 'retire' ? await activatePolicy() : await submitDraft();
      const path = root + '/' + id + '/' + action;
      const before = snapshot();
      await post(path, decisionKey, PLATFORM)
        .query({ organizationId: reviewerOrg })
        .send(input)
        .expect(400);
      await post(path, decisionKey, PLATFORM)
        .send({ ...input, organizationId: reviewerOrg })
        .expect(400);
      await post(root + '/invalid/' + action, decisionKey, PLATFORM)
        .send(input)
        .expect(400);
      await post(path, 'short', PLATFORM).send(input).expect(400);
      await post(path, decisionKey, PLATFORM)
        .send({ ...input, expectedVersion: '2' })
        .expect(400);
      expect(snapshot()).toEqual(before);

      policies.rows.push({ ...policies.rows[0], organizationId: 'ORG-ANOTHER' });
      const ambiguous = snapshot();
      await post(path, decisionKey, PLATFORM).send(input).expect(404);
      expect(snapshot()).toEqual(ambiguous);
    },
  );

  it('requires a valid reason only for rejection and rechecks approval scope', async () => {
    const path = root + '/' + (await submitDraft());
    const before = snapshot();
    for (const body of [
      approval,
      { ...approval, reason: '        ' },
      { ...approval, reason: 'x'.repeat(501) },
    ]) {
      await post(path + '/reject', decisionKey, PLATFORM)
        .send(body)
        .expect(400);
    }
    await post(path + '/approve', decisionKey, PLATFORM)
      .send(rejection)
      .expect(400);
    withinVersion.mockResolvedValueOnce(null);
    await post(path + '/approve', decisionKey, PLATFORM)
      .send(approval)
      .expect(403);
    expect(snapshot()).toEqual(before);
  });

  it.each(decisions)(
    'denies $action to the platform author and a different platform submitter',
    async ({ action, input }) => {
      const path = root + '/' + (await createDraft(PLATFORM));
      const submitter = 'second-reviewer';
      await post(path + '/submit', submitKey, submitter)
        .send(submit)
        .expect(200);
      const before = snapshot();
      for (const actor of [PLATFORM, submitter]) {
        await post(path + '/' + action, decisionKey, actor)
          .send(input)
          .expect(403);
        expect(snapshot()).toEqual(before);
      }
    },
  );

  it('requires independent approval even when the platform authored and submitted', async () => {
    const id = await submitDraft(PLATFORM);
    const before = snapshot();
    await post(root + '/' + id + '/approve', decisionKey, PLATFORM)
      .send(approval)
      .expect(403);
    const unknown = await post(root + '/' + id + '/approve', decisionKey, 'no-issuer')
      .send(approval)
      .expect(422);
    expect(unknown.body.code).toBe('ACTOR_IDENTITY_UNKNOWN');
    expect(snapshot()).toEqual(before);
    expect(policies.rows).toMatchObject([
      { id, authorRole: PLATFORM, status: pending, active: null, decidedBy: null },
    ]);
    expect(withinVersion.mock.calls).toEqual([
      [buyer, buyer],
      [buyer, buyer],
    ]);
    await post(root + '/' + id + '/approve', decisionKey, 'second-reviewer')
      .send(approval)
      .expect(200, { id, version: 3 });
    const approved = await get(root + '/' + id, buyerAdmin).expect(200);
    expect(approved.body).toMatchObject({
      id,
      organizationId: buyer,
      status: 'ACTIVE',
      version: 3,
    });
  });

  it('leaves the draft unchanged after the author loses hierarchy scope', async () => {
    const path = root + '/' + (await createDraft()) + '/submit';
    withinVersion.mockResolvedValueOnce(null);
    await post(path, submitKey).send(submit).expect(403);
    expect(policies.rows).toMatchObject([{ status: 'DRAFT', version: 1 }]);
    expect(claims.rows).toHaveLength(1);
    expect(audit.rows).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('rejects stale versions and binds a completed key to the actor and input', async () => {
    const path = root + '/' + (await createDraft()) + '/submit';
    await post(path, submitKey).send(submit).expect(200);
    const stale = await post(path, 'fresh-key').send(submit).expect(409);
    expect(stale.body.code).toBe('OPTIMISTIC_LOCK_FAILED');
    for (const [token, expectedVersion] of [
      [UNION, 2],
      ['colleague', 1],
    ] as const) {
      const conflict = await post(path, submitKey, token).send({ expectedVersion }).expect(409);
      expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    }
    expect(policies.rows).toMatchObject([{ status: pending, version: 2 }]);
    expect(audit.rows).toHaveLength(2);
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('denies foreign drafts and submissions, even for a reviewer who can read the draft', async () => {
    const path = root + '/' + (await createDraft()) + '/submit';
    await post(root, draftKey, 'foreign').send(draft).expect(403);
    for (const token of ['foreign', PLATFORM]) {
      await post(path, submitKey, token).send(submit).expect(404);
    }
    expect(policies.rows).toMatchObject([{ status: 'DRAFT', version: 1 }]);
    expect(audit.rows).toHaveLength(1);
    expect(claims.rows).toMatchObject([{ organizationId: author }]);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it('requires authentication, a linked writer and an enabled RFQ profile before replay', async () => {
    const path = root + '/' + (await createDraft()) + '/submit';
    for (const [url, key, body] of [
      [root, draftKey, draft],
      [path, submitKey, submit],
    ] as const) {
      await request(app.getHttpServer())
        .post(url)
        .set('Idempotency-Key', key)
        .send(body)
        .expect(401);
      for (const role of ['SUPPLIER', 'AUDITOR', 'unlinked']) {
        await post(url, key, role).send(body).expect(403);
      }
    }
    profile.modules = ['procurement'];
    await post(root, draftKey).send(draft).expect(403);
    await post(path, submitKey).send(submit).expect(403);
    expect(claims.rows).toHaveLength(1);
    expect(audit.rows).toHaveLength(1);
  });

  it('rejects missing keys, invalid IDs, numeric money and forged policy fields', async () => {
    const path = root + '/' + (await createDraft()) + '/submit';
    for (const [url, body] of [
      [root, draft],
      [path, submit],
    ] as const) {
      await request(app.getHttpServer())
        .post(url)
        .set('Authorization', 'Bearer ' + UNION)
        .send(body)
        .expect(400);
      await post(url, 'short').send(body).expect(400);
      await post(url, 'valid-key')
        .set('Idempotency-Replay-Deadline', 'invalid')
        .send(body)
        .expect(400);
    }
    await post(root, draftKey)
      .send({ ...draft, status: 'ACTIVE' })
      .expect(400);
    await post(root, draftKey)
      .send({ ...draft, steps: [{ ...step, minAmountMinor: 10 }] })
      .expect(400);
    await post(root + '/invalid/submit', submitKey)
      .send(submit)
      .expect(400);
    for (const input of [
      { ...submit, organizationId: buyer },
      { ...submit, action: 'approve' },
      { expectedVersion: '1' },
    ]) {
      await post(path, submitKey).send(input).expect(400);
    }
    expect(claims.rows).toHaveLength(1);
    expect(audit.rows).toHaveLength(1);
  });
});
