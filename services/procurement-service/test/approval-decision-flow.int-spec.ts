import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  eventEnvelopeSchema,
  purchaseOrderApprovalActionPayloadSchema,
  purchaseOrderApprovalDecisionPayloadSchema,
  quotationSubmittedPayloadSchema,
} from '@rasta/contracts';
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
import { AppModule } from '../src/app.module';
import type { ProcurementEnv } from '../src/config/env';
import { PolicyHierarchy } from '../src/policy/policy-hierarchy.client';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  ApprovalDecisionController,
  APPROVAL_DECISION_TARGET,
  type ResolveApprovalDecisionTarget,
} from '../src/purchase-order/approval-decision.controller';
import { approvalDecisionProviders } from '../src/purchase-order/approval-decision.providers';
import {
  APPROVAL_OBSERVATIONS,
  type ApprovalObservationRepository,
} from '../src/purchase-order/approval-observation';
import { approvalDetailSchema } from '../src/purchase-order/approver-inbox';
import { buyerApprovalProvider } from '../src/purchase-order/buyer-approval.providers';
import { PurchaseOrderController } from '../src/purchase-order/purchase-order.controller';
import { rfqViewSchema } from '../src/rfq/dto';
import { OpeningMemberships } from '../src/rfq/opening-memberships.client';
import { RfqEvidenceClient } from '../src/rfq/rfq-evidence.client';
import { useProcurementBodyParser } from '../src/shared/body-parser';
import { ENV } from '../src/tokens';
import { actor, bearer, client, key } from './api-helpers';
import { cleanup, newOrganizationId } from './helpers';
import { HOUR, startRfqApi, type RfqHarness } from './rfq-helpers';

const reviewerRole = 'UNION_ADMIN';
const unitPriceMinor = '9007199254740993';
const answer = 'پاسخ محرمانه';
const role = 'ORGANIZATION_ADMIN';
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
    issuer: 'issuer',
    subject: 'selector',
  };
}

async function isolated(source: INestApplication): Promise<INestApplication> {
  const module = await Test.createTestingModule({
    controllers: [PurchaseOrderController, ApprovalDecisionController],
    providers: [
      AllExceptionsFilter,
      ...[...buyerApprovalProvider.inject, AUTH_OPTIONS].map((provide) => ({
        provide,
        useValue: source.get<unknown>(provide),
      })),
      buyerApprovalProvider,
      ...approvalDecisionProviders,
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
  dropFirstDecisionReply(app);
  await app.init();
  return app;
}

async function evaluatedRfq(h: RfqHarness, suppliers: string[]) {
  const { api, clock } = h;
  clock.set(null);
  const now = await clock.now(api.prisma.client);
  // Keep the buyer's guarded history in the disposable database. The approval FK
  // prevents the RFQ harness from deleting its quotation at teardown.
  const { organizationId, aggregation } = await h.readyAggregation(
    newOrganizationId(),
    new Date(now.getTime() - 13 * HOUR),
  );
  clock.set(null);
  const deadline = new Date((await clock.now(api.prisma.client)).getTime() + 8000);
  clock.set(new Date(now.getTime() - HOUR));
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
    id,
    rfqQuantity: evaluated.totalQuantity,
    selection: { quotationId, expectedRevision: revision, expectedVersion: evaluated.version },
  };
}

async function activatePolicy(
  { api }: RfqHarness,
  organizationId: string,
  authorityOrganizationId: string,
): Promise<void> {
  jest.spyOn(api.get(PolicyHierarchy), 'withinVersion').mockResolvedValue(1);
  const author = { userId: 'USR-AUTHOR', issuer: 'realm', subject: 'author' };
  await runWithContext(selector(organizationId), async () => {
    await api.prisma.client.purchaseOrderPolicy.create({
      data: {
        organizationId,
        workflowKey: WORKFLOW,
        id: 'POP_' + ulid(),
        policyVersion: 1,
        version: 3,
        authorOrganizationId: newOrganizationId(),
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
          {
            authorityOrganizationId,
            role: reviewerRole,
            label,
          },
        ],
      },
    });
  });
}

function dropFirstDecisionReply(app: INestApplication): void {
  let pending = true;
  app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (pending && req.method === 'POST' && req.url?.endsWith('/decision')) {
      pending = false;
      // Cut the connection only when Nest writes the committed response.
      jest.spyOn(res, 'end').mockImplementationOnce(() => {
        expect(res.statusCode).toBe(200);
        res.destroy();
        return res;
      });
    }
    next();
  });
}

function observation(id: string, authorityOrganizationId: string, issuer: string) {
  const actor = { userId: 'USR_REVIEWER', subject: 'reviewer', issuer };
  const roles = [reviewerRole];
  const caller = { ...selector(authorityOrganizationId), ...actor, roles };
  const scope = { id, key: key(), actor, roles, authorityOrganizationId };
  return { scope, caller };
}

it('isolated wiring resolves only the signed observation and keeps production routes closed', async () => {
  expect(Reflect.getMetadata('controllers', AppModule)).not.toContain(ApprovalDecisionController);
  const authority = newOrganizationId();
  const { scope, caller } = observation('POA_' + ulid(), authority, 'issuer');
  const organizationId = newOrganizationId();
  const rfqId = 'RFQ_' + ulid();
  const terms = {
    organizationId,
    rfqId,
    quotationId: 'QOT_' + ulid(),
    supplierOrganizationId: newOrganizationId(),
    quantity: 3,
    rank: 1,
    tied: false,
    justification: null,
    unitPriceMinor,
    amountMinor: (BigInt(unitPriceMinor) * 3n).toString(),
    rfqVersion: 6,
    matrixDigest: 'a'.repeat(64),
    revision: 1,
  };
  const row = {
    request: {
      id: scope.id,
      organizationId,
      rfqId,
      terms,
      step: { stepOrder: 1, authorityOrganizationId: authority, role: reviewerRole },
    },
    actor: scope.actor,
    roles: scope.roles,
  };
  const query = jest.fn().mockResolvedValue([row]);
  const module = await Test.createTestingModule({
    controllers: [ApprovalDecisionController],
    providers: [
      ...approvalDecisionProviders,
      ...buyerApprovalProvider.inject.map((provide) => ({
        provide,
        useValue: provide === PrismaService ? { client: { $queryRaw: query } } : {},
      })),
    ],
  }).compile();
  try {
    const resolve = module.get<ResolveApprovalDecisionTarget>(APPROVAL_DECISION_TARGET);
    await expect(runWithContext(caller, () => resolve(scope))).resolves.toStrictEqual({
      id: scope.id,
      organizationId,
      rfqId,
      currentStepOrder: 1,
    });
    await expect(
      runWithContext({ ...caller, subject: 'peer' }, () => resolve(scope)),
    ).resolves.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    await module.close();
  }
});

it('recovers a lost rejection once, without issuing a PO or disclosing it after authority loss', async () => {
  const h = await startRfqApi({
    AUDIT_SERVICE_URL: 'http://audit.test',
    PROCUREMENT_RFQ_OPEN_FOUR_EYES: 'true',
    PROCUREMENT_COI_RULES: 'SELECTOR_NOT_EVALUATOR',
  });
  const suppliers: string[] = [];
  let app: INestApplication | undefined;
  try {
    const { api } = h;
    const { organizationId, id, selection, rfqQuantity } = await evaluatedRfq(h, suppliers);
    const amountMinor = (BigInt(unitPriceMinor) * BigInt(rfqQuantity)).toString();
    const authority = newOrganizationId();
    await activatePolicy(h, organizationId, authority);
    app = await isolated(api.app);
    const requester = client(
      { app },
      actor(organizationId, [role], { rastaUserId: 'USR_SELECTOR' }),
    );
    const accepted = await requester
      .post('/v1/rfqs/' + id + '/purchase-order', selection, key())
      .expect(202);
    const { approvalId } = accepted.body as { approvalId: string };
    const db = api.prisma.client;
    const rows = await db.$queryRaw<unknown[]>`
      SELECT id AS "approvalId",current_step_order AS "currentStepOrder",terms
      FROM purchase_order_approval_request
      WHERE organization_id=${organizationId} AND rfq_id=${id} AND id=${approvalId} AND status='PENDING'`;
    const detail = approvalDetailSchema.parse(rows[0]);
    expect(detail.terms.amountMinor).toBe(amountMinor);
    const history = '/v1/rfqs/' + id + '/purchase-order-approvals';
    const round = {
      steps: [{ stepOrder: 1, authorityOrganizationId: authority, role: reviewerRole, label }],
      terms: {
        rfqId: id,
        rfqVersion: selection.expectedVersion,
        quotationId: selection.quotationId,
        revision: selection.expectedRevision,
        supplierOrganizationId: suppliers[0],
        quantity: rfqQuantity,
        unitPriceMinor,
        amountMinor,
      },
    };
    await requester.get(history).expect(200, {
      items: [{ ...round, status: 'PENDING', currentStepOrder: 1 }],
    });
    const { scope, caller } = observation(
      approvalId,
      authority,
      api.app.get<ProcurementEnv>(ENV).OIDC_ISSUER_URL,
    );
    const repo = app.get<ApprovalObservationRepository>(APPROVAL_OBSERVATIONS);
    await expect(
      runWithContext(caller, () =>
        api.prisma.transaction((tx) => repo.appendOnce(tx, scope, detail, caller)),
      ),
    ).resolves.toHaveLength(1);
    const token = (tenant: string): string =>
      bearer({
        sub: caller.subject,
        rastaUserId: caller.userId,
        roles: caller.roles,
        organizationId: tenant,
      });
    const approver = client({ app }, token(authority));
    const path = '/v1/purchase-order-approvals/' + approvalId + '/decision';
    const receipt = path + '/receipt';
    const body = { decision: 'REJECT', reason: 'توضیح خصوصی' };
    const expected = { approvalId, stepOrder: 1, decision: 'REJECTED' };
    for (const url of [path, receipt])
      await client(api, token(authority)).post(url, body, scope.key).expect(404);
    const events = (tenant: string) =>
      db.outboxMessage.findMany({
        where: { organizationId: tenant, eventName: { startsWith: 'PURCHASE_ORDER_' } },
        select: { eventName: true, partitionKey: true, payload: true },
        orderBy: { streamSeq: 'asc' },
      });
    await expect(approver.post(path, body, scope.key)).rejects.toMatchObject({
      code: 'ECONNRESET',
    });
    const committed = await events(organizationId);
    expect(committed).toHaveLength(2);
    await requester.get(history).expect(200, {
      items: [{ ...round, status: 'REJECTED', currentStepOrder: null }],
    });
    const requested = purchaseOrderApprovalActionPayloadSchema.parse(
      eventEnvelopeSchema.parse(committed[0]!.payload).payload,
    );
    expect(requested).toMatchObject({
      approvalId,
      organizationId,
      rfqId: id,
      actorId: 'USR_SELECTOR',
    });
    for (const url of [receipt, path]) {
      await approver
        .post(url, body, scope.key)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, expected);
    }

    const approverApp = app;
    const refused = async (tenant: string): Promise<void> => {
      const denied = client({ app: approverApp }, token(tenant));
      const failures = [];
      for (const url of [path, receipt]) {
        failures.push((await denied.post(url, body, scope.key).expect(404)).body);
      }
      const audits = await events(tenant);
      expect(audits).toHaveLength(2);
      for (const audit of audits) {
        expect(audit).toMatchObject({
          eventName: 'PURCHASE_ORDER_APPROVAL_DENIED',
          partitionKey: tenant,
        });
        expect(eventEnvelopeSchema.parse(audit.payload).payload).toStrictEqual({
          action: 'DECISION',
          organizationId: tenant,
          actorId: caller.userId,
          refusalCode: 'NOT_FOUND',
          requestId: expect.any(String),
          correlationId: expect.any(String),
        });
      }
      expectNotDisclosed(
        [failures, audits],
        [
          organizationId,
          id,
          selection.quotationId,
          ...suppliers,
          unitPriceMinor,
          amountMinor,
          answer,
          label,
          scope.key,
          body.reason,
          'REJECTED',
        ],
      );
      expectNotDisclosed(audits, [approvalId]);
    };
    await refused(newOrganizationId());
    const revoked = jest
      .spyOn(api.get(OpeningMemberships), 'read')
      .mockResolvedValue({ memberships: [], asOf: (await h.clock.now(db)).toISOString() });
    await refused(authority);
    expect(revoked).toHaveBeenCalledWith(caller.userId);

    expect(
      await db.$queryRaw`
      SELECT step_order AS "stepOrder", decision, actor, reason, authority_organization_id AS authority
      FROM purchase_order_approval_decision
      WHERE organization_id=${organizationId} AND rfq_id=${id} AND approval_id=${approvalId}`,
    ).toStrictEqual([
      { stepOrder: 1, decision: 'REJECTED', actor: scope.actor, reason: body.reason, authority },
    ]);
    expect(
      await db.$queryRaw`
      SELECT status,current_step_order AS cursor FROM purchase_order_approval_request
      WHERE organization_id=${organizationId} AND rfq_id=${id} AND id=${approvalId}`,
    ).toStrictEqual([{ status: 'REJECTED', cursor: null }]);
    const actions = await events(organizationId);
    expect(actions).toStrictEqual(committed);
    expect(actions).toMatchObject([
      { eventName: 'PURCHASE_ORDER_APPROVAL_ACTION', partitionKey: id },
      { eventName: 'PURCHASE_ORDER_APPROVAL_ACTION', partitionKey: id },
    ]);
    const audit = purchaseOrderApprovalDecisionPayloadSchema.parse(
      eventEnvelopeSchema.parse(actions[1]!.payload).payload,
    );
    expect(audit).toMatchObject({
      ...expected,
      action: 'DECIDED',
      organizationId,
      rfqId: id,
      actorId: caller.userId,
      authorityOrganizationId: authority,
    });
    expectNotDisclosed(actions, [scope.key, body.reason, answer, unitPriceMinor, amountMinor]);
    expect((await h.admin(organizationId).rfq(id).expect(200)).body).toMatchObject({
      status: 'EVALUATED',
      version: selection.expectedVersion,
    });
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
