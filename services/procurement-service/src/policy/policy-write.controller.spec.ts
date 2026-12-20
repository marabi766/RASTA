import 'reflect-metadata';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RequestContextMiddleware,
  RolesGuard,
} from '@rasta/nest-common';
import request from 'supertest';
import { ProcurementAccess } from '../access/access';
import { AppModule } from '../app.module';
import { EventPublisher } from '../events/publisher';
import { PrismaService } from '../prisma/prisma.service';
import { DatabaseClock } from '../shared/clock';
import { IdempotencyStore, type IdempotencyEnv } from '../shared/idempotency';
import { ENV } from '../tokens';
import { PolicyHierarchy } from './policy-hierarchy.client';
import { PolicyWriteController } from './policy-write.controller';
import { PolicyCommands } from './policy.commands';
import { PolicyQueries } from './policy.queries';
import { PolicyRepository } from './policy.repository';
import { PurchaseOrderPolicies } from './policy.service';
import { PLATFORM, UNION } from './policy.state-machine';

const root = '/v1/purchase-order-policies';
const author = 'ORG-UNION';
const buyer = 'ORG-BUYER';
const step = {
  authorityOrganizationId: buyer,
  role: 'ORGANIZATION_ADMIN',
  label: 'بررسی سفارش',
  minAmountMinor: '9007199254740993',
};
const draft = { organizationId: buyer, steps: [step] };
const submit = { expectedVersion: 1 };
const draftKey = 'draft-key';
const submitKey = 'submit-key';
const pending = 'PENDING_PLATFORM_APPROVAL';
const reviewerOrg = 'ORG-OTHER';
const decisionKey = 'decision-key';
const approval = { expectedVersion: 2 };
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
  const client = {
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
  const enqueue = jest.fn();
  const withinVersion = jest.fn<Promise<number | null>, [string, string]>();
  let app: INestApplication;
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

  function snapshot() {
    return structuredClone({
      policies: policies.rows,
      audit: audit.rows,
      claims: claims.rows,
      events: enqueue.mock.calls.map(([, event]) => event),
    });
  }

  beforeAll(async () => {
    const tokenVerifier = {
      async verifyUserToken(token: string) {
        const reviewer = [PLATFORM, 'second-reviewer', 'unlinked-reviewer', 'no-issuer'].includes(
          token,
        );
        const organizationId = token === 'foreign' || reviewer ? reviewerOrg : author;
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
      controllers: [PolicyWriteController],
      providers: [
        PolicyCommands,
        PolicyQueries,
        PolicyRepository,
        PurchaseOrderPolicies,
        ProcurementAccess,
        AllExceptionsFilter,
        { provide: PrismaService, useValue: prisma },
        { provide: DatabaseClock, useValue: { now: async () => new Date() } },
        { provide: PolicyHierarchy, useValue: { withinVersion } },
        { provide: EventPublisher, useValue: { enqueue } },
        {
          provide: IdempotencyStore,
          inject: [PrismaService, ENV, DatabaseClock],
          useFactory: (db: PrismaService, env: IdempotencyEnv, clock: DatabaseClock) =>
            new IdempotencyStore(db, env, clock),
        },
        {
          provide: ENV,
          useValue: {
            RASTA_PROVINCE_PROFILE: profile,
            PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
            PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
            PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
            PROCUREMENT_IDEMPOTENCY_TTL_HOURS: 24,
            PROCUREMENT_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60,
            PROCUREMENT_CLOCK_SKEW_SECONDS: 1,
          },
        },
        { provide: AUTH_OPTIONS, useValue: { serviceName: 'procurement-service', tokenVerifier } },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        {
          provide: EXCEPTION_FILTER_LOGGER,
          useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
        },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.enableVersioning({ type: VersioningType.URI });
    app.useGlobalFilters(module.get(AllExceptionsFilter));
    const context = new RequestContextMiddleware();
    app.use(context.use.bind(context));
    await app.init();
  });

  beforeEach(() => {
    for (const { rows } of [policies, audit, claims]) rows.length = 0;
    profile.modules = ['procurement', 'rfq'];
    jest.clearAllMocks();
    withinVersion
      .mockReset()
      .mockImplementation(async (scope, target) =>
        (scope === author || scope === buyer) && target === buyer ? 7 : null,
      );
  });
  afterAll(async () => app.close());

  it('keeps writes out of the production module', () => {
    expect(Reflect.getMetadata('controllers', AppModule)).not.toContain(PolicyWriteController);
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

  it.each(decisions)(
    'fails closed on forged or ambiguous $action targets',
    async ({ action, input }) => {
      const id = await submitDraft();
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
