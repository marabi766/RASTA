import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { VersioningType, type InjectionToken, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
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
import request from 'supertest';
import { ulid } from 'ulid';
import type { ProcurementEnv } from '../src/config/env';
import { buildProcurementOpenApiDocument } from '../src/openapi/document';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import { PrismaService } from '../src/prisma/prisma.service';
import { recordApprovalRequest } from '../src/purchase-order/approval-request';
import { createEnqueueRequestAudit } from '../src/purchase-order/approval-request-audit';
import { approvalDetailSchema } from '../src/purchase-order/approver-inbox';
import {
  ApproverInboxReadController,
  ApprovalObservationController,
} from '../src/purchase-order/approver-inbox.controller';
import {
  approverInboxProvider,
  approvalObservationProvider,
} from '../src/purchase-order/approver-inbox.providers';
import { frozenEvaluation } from '../src/rfq/evaluation-record';
import type { RfqKeyProvider } from '../src/rfq/key-provider';
import { OpeningMemberships } from '../src/rfq/opening-memberships.client';
import { ENV, RFQ_KEY_PROVIDER } from '../src/tokens';
import { rfqViewSchema } from '../src/rfq/dto';
import { RfqEvidenceClient } from '../src/rfq/rfq-evidence.client';
import { useProcurementBodyParser } from '../src/shared/body-parser';
import { actor, client, key } from './api-helpers';
import { cleanup, newOrganizationId } from './helpers';
import { responseSchemaOf, validateBody } from './openapi-body';
import { HOUR, startRfqApi, type RfqHarness } from './rfq-helpers';

const unitPriceMinor = '9007199254740993';
const answer = 'پاسخ محرمانه';
// The actors are distinct people from the same issuer. Different issuers cannot
// establish the separation required to review a pending purchase order.
const testIssuer = 'http://apitest.invalid/realms/rasta';
const role = 'UNION_ADMIN';
const path = '/v1/purchase-order-approvals';
const label = 'بررسی سفارش';

function selector(organizationId: string) {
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
    issuer: testIssuer,
    subject: 'selector',
  };
}

async function isolated(resolve: (token: InjectionToken) => unknown): Promise<INestApplication> {
  const module = await Test.createTestingModule({
    controllers: [ApproverInboxReadController, ApprovalObservationController],
    providers: [
      AllExceptionsFilter,
      ...[...approverInboxProvider.inject, AUTH_OPTIONS].map((provide) => ({
        provide,
        useValue: resolve(provide),
      })),
      approverInboxProvider,
      approvalObservationProvider,
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      {
        provide: EXCEPTION_FILTER_LOGGER,
        useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
    ],
  }).compile();
  const app = module.createNestApplication<NestExpressApplication>({ logger: false });
  useProcurementBodyParser(app);
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalFilters(module.get(AllExceptionsFilter));
  const context = new RequestContextMiddleware();
  app.use(context.use.bind(context));
  await app.init();
  return app;
}

async function evaluatedRfq(h: RfqHarness, suppliers: string[]) {
  const { api, clock } = h;
  const now = await clock.now(api.prisma.client);
  // Keep the buyer's guarded history in the disposable database. The approval FK
  // prevents the RFQ harness from deleting its quotation at teardown.
  const { organizationId, aggregation } = await h.readyAggregation(
    newOrganizationId(),
    new Date(now.getTime() - 13 * HOUR),
  );
  const deadline = new Date(now.getTime() + 8000);
  const body = h.issueBody(aggregation, {
    quotationClosingAt: deadline.toISOString(),
    criteria: [
      { code: 'FIT', label: 'تناسب', scoringMethod: 'MANUAL_SCORE', weightBp: 10000, maxScore: 10 },
    ],
  });
  suppliers.push(...body.invitedSupplierOrganizationIds);
  const first = h.admin(organizationId, 'U1');
  const { id } = rfqViewSchema.parse((await first.issueRfq(aggregation.id, body).expect(201)).body);
  clock.set(null);
  await request(api.app.getHttpServer())
    .put('/v1/rfqs/' + id + '/quotations/mine')
    .set('authorization', 'Bearer ' + actor(suppliers[0]!, ['SUPPLIER']))
    .set('idempotency-key', key())
    .send({ content: { unitPriceMinor, answers: [{ criterionCode: 'FIT', answer }] } })
    .expect(200);
  const bid = quotationSubmittedPayloadSchema.parse(
    (await h.events(organizationId, 'QUOTATION_SUBMITTED'))[0],
  );
  const { quotationId, revision } = bid;
  jest.spyOn(api.get(RfqEvidenceClient), 'fetchChain').mockResolvedValue({
    rfqId: id,
    genesis: bid.previousReceipt,
    head: bid.receipt,
    links: [
      {
        seq: 1,
        quotationId,
        revision,
        receivedAt: bid.receivedAt,
        contentCommitment: bid.contentCommitment,
        ciphertextSha256: bid.ciphertextSha256,
        previousReceipt: bid.previousReceipt,
        receipt: bid.receipt,
      },
    ],
  });

  // PostgreSQL independently enforces the closing time.
  while ((await clock.now(api.prisma.client)) < deadline) await delay(50);
  const closed = rfqViewSchema.parse((await first.closeRfq(id).expect(200)).body);
  const proposal = await first.openQuotations(id, { expectedVersion: closed.version }).expect(202);
  await h
    .admin(organizationId, 'U2')
    .openQuotations(id, { expectedVersion: closed.version, proposal: proposal.body })
    .expect(200);
  const evaluator = h.admin(organizationId, 'U3');
  await evaluator
    .recordEvaluation(id, { kind: 'QUALIFICATION', quotationId, qualified: true })
    .expect(201);
  await evaluator
    .recordEvaluation(id, {
      kind: 'SCORE',
      quotationId,
      criterionCode: 'FIT',
      scoreScaled: 100,
    })
    .expect(201);
  const evaluated = rfqViewSchema.parse(
    (await evaluator.evaluate(id, { expectedVersion: closed.version + 1 }).expect(200)).body,
  );
  return {
    organizationId,
    rfqId: id,
    quantity: evaluated.totalQuantity,
    quotationId,
    revision,
    rfqVersion: evaluated.version,
  };
}

async function pendingApproval(
  h: RfqHarness,
  suppliers: string[],
  authorityOrganizationId: string,
) {
  const { organizationId, rfqId, quotationId, revision, rfqVersion, quantity } = await evaluatedRfq(
    h,
    suppliers,
  );
  const { app, prisma } = h.api;
  const env = app.get<ProcurementEnv>(ENV);
  const keys = app.get<RfqKeyProvider>(RFQ_KEY_PROVIDER);
  const step = { authorityOrganizationId, role, label, stepOrder: 1 } as const;
  return runWithContext(selector(organizationId), () =>
    prisma.transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM rfq WHERE organization_id=${organizationId} AND id=${rfqId} FOR UPDATE`;
      const rfq = await tx.rfq.findFirstOrThrow({ where: { organizationId, id: rfqId } });
      const { matrixDigest } = await frozenEvaluation(tx, keys, rfq);
      const terms = {
        organizationId,
        rfqId,
        quotationId,
        revision,
        rfqVersion,
        quantity,
        supplierOrganizationId: suppliers[0]!,
        rank: 1,
        tied: false,
        justification: null,
        unitPriceMinor,
        amountMinor: (BigInt(unitPriceMinor) * BigInt(quantity)).toString(),
        matrixDigest,
      };
      const { approvalId } = await recordApprovalRequest(
        tx,
        {
          terms,
          policy: {
            organizationId,
            workflowKey: WORKFLOW,
            policyId: 'POP_' + ulid(),
            policyVersion: 1,
            hierarchyVersion: 1,
            steps: [step],
          },
          steps: [step],
        },
        { clock: h.clock, enqueueAudit: createEnqueueRequestAudit(env) },
      );
      return { approvalId, currentStepOrder: step.stepOrder, terms };
    }),
  );
}

it('guards the isolated inbox and fails closed if refusal audit cannot commit', async () => {
  const organizationId = newOrganizationId();
  const failure = 'private audit failure';
  const transaction = jest.fn().mockRejectedValue(new Error(failure));
  const app = await isolated((token) => {
    if (token === PrismaService) return { transaction };
    if (token === ENV)
      return { RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] } };
    if (token === AUTH_OPTIONS)
      return {
        serviceName: 'procurement-service',
        tokenVerifier: {
          verifyUserToken: async () => ({
            sub: 'approver',
            issuer: 'test',
            rastaUserId: 'USR_APPROVER',
            username: 'test',
            organizationId,
            organizationIds: [organizationId],
            roles: [role],
            organizationRoles: [organizationId + ':' + role],
            expiresAt: Date.now() + 60_000,
          }),
        },
      };
    return {};
  });
  try {
    await request(app.getHttpServer()).get(path).expect(401);
    await request(app.getHttpServer())
      .post(path + '/unknown/observation')
      .expect(401);
    expect(transaction).not.toHaveBeenCalled();
    const response = await client({ app }, 'approver')
      .get(path + '/invalid')
      .expect(500);
    expect(transaction).toHaveBeenCalledTimes(1);
    expectNotDisclosed(response.body, [failure, organizationId, 'USR_APPROVER']);
  } finally {
    await app.close();
  }
});

it('binds one PostgreSQL observation to the authorized HTTP review and rejects foreign or stale reviews', async () => {
  const h = await startRfqApi({
    OIDC_ISSUER_URL: testIssuer,
    AUDIT_SERVICE_URL: 'http://audit.test',
    PROCUREMENT_RFQ_OPEN_FOUR_EYES: 'true',
    PROCUREMENT_COI_RULES: 'EVALUATOR_NOT_RFQ_ISSUER',
  });
  const suppliers: string[] = [];
  let app: INestApplication | undefined;
  try {
    const { api } = h;
    const authority = h.org();
    const foreign = h.org();
    const token = actor(authority, [role], { rastaUserId: 'USR_APPROVER' });
    const inbox = client(api, token);
    await inbox.get(path).expect(200, { items: [], nextCursor: null });
    app = await isolated((provide) => api.app.get<unknown>(provide));
    const reviewer = client({ app }, token);
    const foreignToken = actor(foreign, [role], { rastaUserId: 'USR_FOREIGN' });
    const foreignInbox = client(api, foreignToken);
    const outsider = client({ app }, foreignToken);
    const expected = await pendingApproval(h, suppliers, authority);
    const { approvalId, terms } = expected;
    const { organizationId, rfqId } = terms;
    const detail = path + '/' + approvalId;
    const observe = detail + '/observation';
    const db = api.prisma.client;
    const observations = () => db.$queryRaw`
      SELECT authority_organization_id AS authority, actor->>'userId' AS "userId",
             step_order AS "stepOrder", step_role AS role, key_hash AS "keyHash",
             request_id AS "requestId", correlation_id AS "correlationId", observed_at AS "observedAt"
      FROM purchase_order_approval_observation
      WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND approval_id=${approvalId}`;

    const list = await inbox
      .get(path)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { items: [expected], nextCursor: null });
    const response = await inbox
      .get(detail)
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    const document = buildProcurementOpenApiDocument(api.app);
    for (const [route, result] of [
      [path, list],
      [path + '/{id}', response],
    ] as const) {
      const schema = responseSchemaOf(document, 'GET', route, result.status);
      expect(validateBody(document, schema, result.body)).toEqual([]);
    }
    const reviewed = approvalDetailSchema.parse(response.body);
    expect(reviewed).toStrictEqual(expected);
    expectNotDisclosed(reviewed, [answer, 'USR_SELECTOR']);
    await foreignInbox.get(path).expect(200, { items: [], nextCursor: null });
    const reviewKey = key();
    const refusals = new Map<string, object[]>();
    async function refused(call: request.Test, tenant: string, actorId: string): Promise<void> {
      const result = await call.expect(404);
      // The platform error envelope returns only the caller's own path. Verify
      // it exactly, then check every other field for private values.
      const { path: echoedPath, ...refusal } = result.body;
      expect(echoedPath).toBe(new URL(call.url, 'http://apitest.invalid').pathname);
      expectNotDisclosed(refusal, [
        organizationId,
        rfqId,
        approvalId,
        terms.quotationId,
        terms.supplierOrganizationId,
        unitPriceMinor,
        terms.amountMinor,
        terms.matrixDigest,
        answer,
        'USR_SELECTOR',
        reviewKey,
      ]);
      const entries = refusals.get(tenant) ?? [];
      entries.push({
        action: 'INBOX',
        organizationId: tenant,
        actorId,
        refusalCode: 'NOT_FOUND',
        requestId: result.headers['x-request-id'],
        correlationId: result.headers['x-correlation-id'],
      });
      refusals.set(tenant, entries);
    }

    await refused(foreignInbox.get(detail), foreign, 'USR_FOREIGN');
    await refused(outsider.post(observe, reviewed), foreign, 'USR_FOREIGN');
    // Keep the signed token and the pending row, but remove the live step role.
    const revoked = jest.spyOn(api.get(OpeningMemberships), 'read').mockResolvedValue({
      asOf: (await h.clock.now(db)).toISOString(),
      memberships: [{ organizationId: authority, roles: ['ORGANIZATION_ADMIN'] }],
    });
    try {
      await refused(inbox.get(path), authority, 'USR_APPROVER');
      await refused(inbox.get(detail), authority, 'USR_APPROVER');
      expect(revoked).toHaveBeenCalledTimes(2);
      expect(revoked).toHaveBeenCalledWith('USR_APPROVER');
    } finally {
      revoked.mockRestore();
    }
    const wrongRole = client(
      { app },
      actor(authority, ['ORGANIZATION_ADMIN'], { rastaUserId: 'USR_OTHER' }),
    );
    await refused(wrongRole.post(observe, reviewed), authority, 'USR_OTHER');
    await refused(
      reviewer.post(observe, { ...reviewed, currentStepOrder: reviewed.currentStepOrder + 1 }),
      authority,
      'USR_APPROVER',
    );
    await refused(
      reviewer.post(observe, {
        ...reviewed,
        terms: { ...terms, rfqVersion: terms.rfqVersion - 1 },
      }),
      authority,
      'USR_APPROVER',
    );
    expect(await observations()).toStrictEqual([]);

    const first = await reviewer
      .post(observe, reviewed, reviewKey)
      .expect('Cache-Control', 'private, no-store')
      .expect(204);
    const original = await observations();
    expect(original).toStrictEqual([
      {
        authority,
        userId: 'USR_APPROVER',
        stepOrder: reviewed.currentStepOrder,
        role,
        keyHash: createHash('sha256').update(reviewKey).digest('hex'),
        requestId: first.headers['x-request-id'],
        correlationId: first.headers['x-correlation-id'],
        observedAt: expect.any(Date),
      },
    ]);
    const peer = client({ app }, actor(authority, [role], { rastaUserId: 'USR_PEER' }));
    await refused(peer.post(observe, reviewed, reviewKey), authority, 'USR_PEER');
    await reviewer.post(observe, reviewed, reviewKey).expect(204);
    expect(await observations()).toStrictEqual(original);
    expect(
      await db.$queryRaw`
      SELECT status FROM purchase_order_approval_request
      WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND id=${approvalId}`,
    ).toStrictEqual([{ status: 'PENDING' }]);

    const denied = 'PURCHASE_ORDER_APPROVAL_DENIED';
    for (const [tenant, entries] of refusals) {
      expect(await h.events(tenant, denied)).toStrictEqual(entries);
    }
    expect(await h.events(organizationId, denied)).toStrictEqual([]);
  } finally {
    jest.restoreAllMocks();
    try {
      await app?.close();
      await cleanup(suppliers);
    } finally {
      await h.close();
    }
  }
});
