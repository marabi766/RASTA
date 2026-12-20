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
  RastaError,
} from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import request from 'supertest';
import { ProcurementAccess } from '../access/access';
import { AppModule } from '../app.module';
import type { ProcurementEnv } from '../config/env';
import { WORKFLOW, type PolicySnapshot } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { completedTargetToken, IdempotencyStore } from '../shared/idempotency';
import { ENV } from '../tokens';
import {
  APPROVAL_DEPENDENCIES,
  ApprovalCommand,
  type ApprovalDependencies,
} from './approval-command';
import {
  APPROVAL_DECISION_TARGET,
  ApprovalDecisionController,
  type ResolveApprovalDecisionTarget,
} from './approval-decision.controller';

import type { prepareApprovalDecision } from './approval-round';
import { bindApprovalTerms, type VerifiedOpenedBid } from './approval-terms';

const profile = { provinceId: 'test', modules: ['procurement', 'rfq'] };
type Decide = Awaited<ReturnType<typeof prepareApprovalDecision>>;
type Round = Parameters<Decide>[0];
const env = {
  SERVICE_VERSION: '1.0.0',
  RASTA_PROVINCE_PROFILE: profile,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
  PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
  PROCUREMENT_COI_RULES: ['SELECTOR_NOT_EVALUATOR'],
} as unknown as ProcurementEnv;
const access = new ProcurementAccess(env);
const now = new Date('2031-02-02T12:00:00Z');
const buyer = 'ORG_' + '1'.repeat(26);
const supplier = 'ORG_' + '2'.repeat(26);
const authority = 'ORG-UNION';
const step = {
  authorityOrganizationId: authority,
  role: 'UNION_ADMIN',
  label: 'تأیید سفارش',
} as const;
const threshold = '9007199254740993';
const policy: PolicySnapshot = {
  organizationId: buyer,
  workflowKey: WORKFLOW,
  policyVersion: 3,
  hierarchyVersion: 2,
  policyId: 'POP_' + '1'.repeat(26),
  steps: [
    { ...step, stepOrder: 1 },
    { ...step, stepOrder: 2, minAmountMinor: threshold },
  ],
};
const identity = {
  organizationId: buyer,
  supplierOrganizationId: supplier,
  rfqId: 'RFQ_' + '3'.repeat(26),
  quotationId: 'QOT_' + '4'.repeat(26),
  revision: 1,
};
const selection = {
  ...identity,
  rfqVersion: 4,
  matrixDigest: 'a'.repeat(64),
  quantity: 3,
  rank: 1,
  tied: false,
  justification: null,
};
const opened: VerifiedOpenedBid = {
  ...identity,
  status: 'SUBMITTED',
  withdrawnAt: null,
  receivedAt: '2031-01-01T00:00:00.000Z',
  content: {
    unitPriceMinor: '3002399751580331',
    answers: [{ criterionCode: 'fit', answer: 'پاسخ محرمانه' }],
  },
};
const pending: Round = {
  id: 'POA_' + '5'.repeat(26),
  policy,
  terms: bindApprovalTerms(selection, opened),
  requester: { userId: 'USR-SELECTOR', issuer: 'test', subject: 'selector' },
  status: 'PENDING',
  currentStepOrder: 1,
  previous: [],
  bidderOrganizationIds: [supplier],
  selectorConflict: false,
};
const target = {
  id: pending.id,
  organizationId: buyer,
  rfqId: identity.rfqId,
  currentStepOrder: 1,
};
const grant = { decision: 'GRANT' };
const key = 'sample-key';
type Replay = { hash: string; status: number; body: unknown; targetId: string | undefined };

const { id } = target;
const path = '/v1/purchase-order-approvals/' + id + '/decision';
const receiptPath = path + '/receipt';
const endpoint = 'POST /v1/purchase-order-approvals/{id}/decision';
const role = step.role;
const reason = 'توضیح خصوصی';

describe('ApprovalDecisionController (HTTP)', () => {
  let app: INestApplication;
  let round: Round;
  let liveRoles: string[];
  const receipts = new Map<string, Replay>();
  const store = new IdempotencyStore({ client: {} } as PrismaService, env, {
    now: async () => now,
  });
  const resolve = jest.fn(async (scope: Parameters<ResolveApprovalDecisionTarget>[0]) =>
    scope.id === id && scope.authorityOrganizationId === authority && scope.roles.includes(role)
      ? target
      : null,
  );
  const audit = jest.fn().mockResolvedValue(undefined);
  const refused = jest.fn().mockResolvedValue(undefined);
  const record = jest.fn(
    async (...[, , transition]: Parameters<ApprovalDependencies['record']>) => {
      round = {
        ...round,
        status: transition.status,
        currentStepOrder: transition.currentStepOrder,
      };
      return 1;
    },
  );
  const expiresAt = new Date(now.getTime() + 60_000);
  const findFirst = jest.fn(async ({ where }: { where: { key: string } }) => {
    const row = receipts.get(where.key);
    return row ? { requestHash: row.hash, responseBody: row.body, expiresAt } : null;
  });
  const databaseNow = jest.fn(async () => now);
  const tx = {
    $queryRaw: async () => [{ held: 1 }],
    idempotencyKey: { findFirst },
  } as unknown as ExtendedPrismaClient;
  const deps: ApprovalDependencies = {
    env,
    access,
    store,
    memberships: {
      read: async () => ({
        memberships: [{ organizationId: authority, roles: liveRoles }],
        asOf: now.toISOString(),
      }),
    },
    prisma: {
      transaction: (work) => work(tx),
    },
    clock: { now: databaseNow },
    prepare: async () => ({
      lockRfq: async () => true,
      lockRoundAndVerify: async () => ({
        round,
        selection,
        opened,
        evaluatedAt: new Date(opened.receivedAt),
        standingAsOf: opened.receivedAt,
        qualifiedIds: [selection.quotationId],
      }),
    }),
    record,
    issue: jest.fn(),
    enqueueAudit: audit,
    auditRefusal: refused,
  };
  const post = (token: string = role, route = path): request.Test =>
    request(app.getHttpServer())
      .post(route)
      .set('Authorization', 'Bearer ' + token)
      .set('Idempotency-Key', key);

  const recover = (token: string = role): request.Test => post(token, receiptPath);

  beforeAll(async () => {
    jest.spyOn(store, 'claim').mockImplementation(async (_endpoint, id, body, hasher) => {
      const row = receipts.get(id);
      if (!row) return { kind: 'PROCEED', token: hasher.hash(body), claimedAt: now };
      if (!hasher.matches(row.hash, body)) throw RastaError.idempotencyKeyReused();
      return { kind: 'REPLAY', ...row };
    });
    jest.spyOn(store, 'release').mockResolvedValue(undefined);
    jest
      .spyOn(store, 'storeResponse')
      .mockImplementation(async (_tx, _endpoint, id, hash, status, body, _deadline, targetId) => {
        receipts.set(id, { hash, status, body, targetId });
      });
    const tokenVerifier = {
      async verifyUserToken(token: string) {
        const organizationId = token === 'foreign' ? 'ORG-OTHER' : authority;
        const localRole = ['foreign', 'unlinked', 'SYSTEM_ADMIN', 'peer'].includes(token)
          ? role
          : token;
        return {
          sub: token === 'peer' ? 'peer' : 'approver',
          issuer: 'test',
          rastaUserId:
            token === 'unlinked' ? undefined : token === 'peer' ? 'USR-PEER' : 'USR-APPROVER',
          organizationId,
          organizationIds: [organizationId],
          organizationRoles: [organizationId + ':' + localRole],
          roles: [token === 'SYSTEM_ADMIN' ? token : localRole],
          username: 'test',
          expiresAt: Date.now() + 60_000,
        };
      },
    };
    const internalTokens = {
      verify: async () => ({ callerService: 'test-service', organizationId: authority }),
    };
    const module = await Test.createTestingModule({
      controllers: [ApprovalDecisionController],
      providers: [
        ApprovalCommand,
        { provide: APPROVAL_DEPENDENCIES, useValue: deps },
        { provide: APPROVAL_DECISION_TARGET, useValue: resolve },
        { provide: ENV, useValue: env },
        {
          provide: AUTH_OPTIONS,
          useValue: { serviceName: 'procurement-service', tokenVerifier, internalTokens },
        },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        AllExceptionsFilter,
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
    jest.clearAllMocks();
    receipts.clear();
    round = pending;
    liveRoles = [role];
    profile.modules = ['procurement', 'rfq'];
  });
  afterAll(async () => app.close());

  function unchanged(): void {
    expect(record).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
    expect(receipts.size).toBe(0);
  }

  describe('lost decision reply', () => {
    afterEach(() => {
      expect(store.claim).not.toHaveBeenCalled();
      expect(store.storeResponse).not.toHaveBeenCalled();
      expect(store.release).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });

    async function loseReply(decision = 'GRANT'): Promise<void> {
      await post().send({ decision, reason }).expect(200);
      jest.clearAllMocks();
    }

    it.each([
      ['GRANT', 'APPROVED', 2],
      ['REJECT', 'REJECTED', null],
    ] as const)(
      'recovers only the original %s after advancement',
      async (decision, result, next) => {
        await loseReply(decision);
        expect(round.currentStepOrder).toBe(next);
        const advanced = round;
        const receipt = { approvalId: id, stepOrder: 1, decision: result };
        await recover()
          .send({ decision, reason })
          .expect('Cache-Control', 'private, no-store')
          .expect(200, receipt);
        await recover().send({ decision, reason }).expect(200, receipt);
        expect(resolve).toHaveBeenCalledWith({
          id,
          authorityOrganizationId: authority,
          roles: [role],
          key,
          actor: { userId: 'USR-APPROVER', issuer: 'test', subject: 'approver' },
        });
        expect(findFirst).toHaveBeenCalledWith({
          where: {
            organizationId: authority,
            endpoint,
            key,
            state: 'COMPLETED',
            responseStatus: 200,
            claimToken: completedTargetToken(authority, endpoint, key, id),
            expiresAt: { gt: now },
          },
          select: { requestHash: true, responseBody: true, expiresAt: true },
        });
        expect(round).toBe(advanced);
        expect(refused).not.toHaveBeenCalled();
      },
    );

    it('does not claim an unknown key or disclose a different actor or body', async () => {
      await loseReply();
      const original = { ...grant, reason };
      const replies = [
        await recover().set('Idempotency-Key', 'sample-unknown').send(original).expect(404),
        await recover('peer').send(original).expect(404),
        await recover()
          .send({ ...grant, reason: 'دیگر' })
          .expect(404),
        await recover().send({ decision: 'REJECT', reason }).expect(404),
      ];
      expectNotDisclosed(
        [replies.map((reply) => reply.body), refused.mock.calls],
        [key, reason, buyer, threshold, 'APPROVED'],
      );
      expect(refused.mock.calls).toEqual(replies.map(() => [id, 'NOT_FOUND']));
      expect(receipts.size).toBe(1);
    });

    it('rechecks live membership, signed organization and role even if the resolver returns a target', async () => {
      await loseReply();
      const body = { ...grant, reason };
      for (const token of ['foreign', 'DRIVER', 'SUPPLIER', 'SYSTEM_ADMIN']) {
        resolve.mockResolvedValueOnce(target);
        await recover(token).send(body).expect(404);
      }
      liveRoles = ['DRIVER'];
      const denied = await recover().send(body).expect(404);
      expectNotDisclosed(
        [denied.body, refused.mock.calls],
        [key, reason, buyer, threshold, 'APPROVED'],
      );
      expect(refused).toHaveBeenCalledTimes(5);
    });

    it('refuses newly conflicting evidence at the original ordinal', async () => {
      await loseReply();
      round = { ...round, selectorConflict: true };
      await recover()
        .send({ ...grant, reason })
        .expect(403);
      expect(refused).toHaveBeenCalledWith(id, 'FORBIDDEN');
    });

    it('rechecks retention and the caller deadline after waiting for authorization', async () => {
      await loseReply();
      const body = { ...grant, reason };
      databaseNow
        .mockResolvedValueOnce(now)
        .mockResolvedValueOnce(now)
        .mockResolvedValueOnce(expiresAt);
      await recover().send(body).expect(404);
      databaseNow
        .mockResolvedValueOnce(now)
        .mockResolvedValueOnce(now)
        .mockResolvedValueOnce(new Date(now.getTime() + 1));
      const closed = await recover()
        .set('Idempotency-Replay-Deadline', String(now.getTime()))
        .send(body)
        .expect(409);
      expect(closed.body.code).toBe('REPLAY_WINDOW_CLOSED');
    });

    it('fails closed on unreadable or malformed stored receipts', async () => {
      await loseReply();
      const body = { ...grant, reason };
      findFirst.mockRejectedValueOnce(new Error([reason, key, buyer, threshold].join(' ')));
      const failure = await recover().send(body).expect(500);
      const original = receipts.get(key);
      if (!original) throw new Error('Missing test receipt');
      receipts.set(key, {
        ...original,
        body: { approvalId: id, stepOrder: 1, decision: 'APPROVED', reason },
      });
      const invalid = await recover().send(body).expect(500);
      expectNotDisclosed(
        [failure.body, invalid.body, refused.mock.calls],
        [key, reason, buyer, threshold, 'APPROVED'],
      );
    });

    it('guards the route and rejects caller-supplied scope before receipt access', async () => {
      await request(app.getHttpServer()).post(receiptPath).send(grant).expect(401);
      await recover('unlinked').send(grant).expect(403);
      await recover().unset('Idempotency-Key').send(grant).expect(400);
      await recover().query({ organizationId: buyer }).send(grant).expect(400);
      await recover()
        .send({ ...grant, currentStepOrder: 2 })
        .expect(400);
      profile.modules = ['procurement'];
      await recover().send(grant).expect(403);
      expect(findFirst).not.toHaveBeenCalled();
    });
  });

  it('stays out of the production module', () => {
    expect(Reflect.getMetadata('controllers', AppModule)).not.toContain(ApprovalDecisionController);
  });

  it.each([
    ['GRANT', 'APPROVED', 'PENDING', 2],
    ['REJECT', 'REJECTED', 'REJECTED', null],
  ] as const)(
    'records %s once and replays only the original receipt',
    async (decision, result, status, currentStepOrder) => {
      const receipt = { approvalId: id, stepOrder: 1, decision: result };
      const body = { decision, reason };
      await post().send(body).expect('Cache-Control', 'private, no-store').expect(200, receipt);
      expect(round).toMatchObject({ status, currentStepOrder });
      await post().send(body).expect(200, receipt);
      expect(resolve).toHaveBeenLastCalledWith({
        id,
        authorityOrganizationId: authority,
        roles: [role],
        key,
        actor: { userId: 'USR-APPROVER', issuer: 'test', subject: 'approver' },
      });
      await post()
        .send({ ...body, reason: 'تغییر' })
        .expect(409);
      const peer = await post('peer').send(body).expect(409);
      expect(peer.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      // The platform error envelope echoes the caller's own URL path.
      const { path: echoedPath, ...refusal } = peer.body;
      expect(echoedPath).toBe(path);
      expectNotDisclosed([refusal], [id, buyer, result, reason, key]);
      liveRoles = ['DRIVER'];
      const denied = await post().send(body).expect(404);
      expect(record).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledTimes(1);
      expect(audit).toHaveBeenCalledWith(tx, {
        ...receipt,
        organizationId: buyer,
        authorityOrganizationId: authority,
        rfqId: identity.rfqId,
        actorId: 'USR-APPROVER',
        decidedAt: now.toISOString(),
        requestId: expect.any(String),
        correlationId: expect.any(String),
      });
      expect(receipts.size).toBe(1);
      expect([...receipts.values()][0]?.body).toEqual(receipt);
      expectNotDisclosed(
        [denied.body, audit.mock.calls, refused.mock.calls],
        [reason, supplier, threshold, opened.content.unitPriceMinor],
      );
    },
  );

  it('does not silently grant the next step when the observed step is stale', async () => {
    round = { ...pending, currentStepOrder: 2 };
    const response = await post().send(grant).expect(409);
    expect(response.body.details).toMatchObject([{ code: 'APPROVAL_STALE' }]);
    expect(refused).toHaveBeenCalledWith(id, 'CONFLICT');
    unchanged();
  });

  it('blocks anonymous, service, unlinked, auditor and unsigned organization requests before lookup', async () => {
    await request(app.getHttpServer()).post(path).send(grant).expect(401);
    await request(app.getHttpServer())
      .post(path)
      .set('x-internal-token', 'service')
      .send(grant)
      .expect(403);
    await post('unlinked').send(grant).expect(403);
    await post('AUDITOR').send(grant).expect(403);
    await post('foreign').set('x-organization-id', authority).send(grant).expect(403);
    expect(resolve).not.toHaveBeenCalled();
    unchanged();
  });

  it.each(['procurement', 'rfq'])('blocks lookup with only %s enabled', async (enabled) => {
    profile.modules = [enabled];
    await post().send(grant).expect(403);
    expect(resolve).not.toHaveBeenCalled();
    unchanged();
  });

  it.each(['foreign', 'DRIVER', 'SUPPLIER', 'SYSTEM_ADMIN'])(
    'refuses %s even with an overbroad lookup',
    async (token) => {
      resolve.mockResolvedValueOnce(target);
      const denied = await post(token).send(grant).expect(404);
      expectNotDisclosed(
        [denied.body, refused.mock.calls],
        [buyer, supplier, threshold, identity.rfqId],
      );
      expect(refused).toHaveBeenCalledWith(id, 'NOT_FOUND');
      unchanged();
    },
  );

  it('conceals missing and mismatched observations and audits each refusal', async () => {
    await post('foreign').send(grant).expect(404);
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({ authorityOrganizationId: 'ORG-OTHER' }),
    );
    resolve.mockResolvedValueOnce({ ...target, id: 'POA_' + '6'.repeat(26) });
    await post().send(grant).expect(404);
    expect(refused.mock.calls).toEqual([
      [id, 'NOT_FOUND'],
      [id, 'NOT_FOUND'],
    ]);
    expect(store.claim).not.toHaveBeenCalled();
    unchanged();
  });

  it.each([new Error([reason, key, buyer, threshold].join(' ')), RastaError.notFound(buyer)])(
    'fails closed without disclosing target lookup failure %#',
    async (error) => {
      resolve.mockRejectedValueOnce(error);
      const failure = await post().send(grant).expect(500);
      expectNotDisclosed([failure.body, refused.mock.calls], [reason, key, buyer, threshold]);
      expect(refused).toHaveBeenCalledWith(id, failure.body.code);
      expect(store.claim).not.toHaveBeenCalled();
      unchanged();
    },
  );

  it('rejects invalid routing and idempotency inputs before lookup', async () => {
    await post().unset('Idempotency-Key').send(grant).expect(400);
    await post().set('Idempotency-Key', 'short').send(grant).expect(400);
    await post().set('Idempotency-Replay-Deadline', 'invalid').send(grant).expect(400);
    await post(role, path.replace(id, 'invalid')).send(grant).expect(400);
    await post().query({ organizationId: buyer }).send(grant).expect(400);
    expect(resolve).not.toHaveBeenCalled();
    unchanged();
  });

  it.each([
    { ...grant, currentStepOrder: 2 },
    { ...grant, organizationId: buyer },
    { ...grant, amountMinor: '1' },
    { decision: 'APPROVE' },
    { ...grant, reason: 'x'.repeat(501) },
  ])('rejects invalid or caller-scoped body #%# before claiming', async (body) => {
    await post().send(body).expect(400);
    expect(store.claim).not.toHaveBeenCalled();
    unchanged();
  });
});
