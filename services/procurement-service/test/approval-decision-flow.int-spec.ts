import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { VersioningType, type INestApplication, type InjectionToken } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  eventEnvelopeSchema,
  purchaseOrderApprovalActionPayloadSchema,
  purchaseOrderApprovalDecisionPayloadSchema,
  quotationSubmittedPayloadSchema,
} from '@rasta/contracts';
import {
  AUTH_OPTIONS,
  type AuthGuardOptions,
  EXCEPTION_FILTER_LOGGER,
  TokenVerifier,
  runWithContext,
} from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import request from 'supertest';
import { ulid } from 'ulid';
import { ProcurementAccess } from '../src/access/access';
import { AppModule } from '../src/app.module';
import { SERVICE_NAME, type ProcurementEnv } from '../src/config/env';
import { aggregationViewSchema, demandViewSchema } from '../src/demand/dto';
import { demandAggregatedPayload, demandIdsDigest } from '../src/events/events';
import { PolicyHierarchy } from '../src/policy/policy-hierarchy.client';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  APPROVAL_DEPENDENCIES,
  ApprovalCommand,
  type ApprovalDependencies,
} from '../src/purchase-order/approval-command';
import {
  ApprovalDecisionController,
  APPROVAL_DECISION_TARGET,
  type ResolveApprovalDecisionTarget,
} from '../src/purchase-order/approval-decision.controller';
import {
  APPROVAL_OBSERVATIONS,
  type ApprovalObservationRepository,
} from '../src/purchase-order/approval-observation';
import { approvalDetailSchema, type ApprovalDetail } from '../src/purchase-order/approver-inbox';
import { ApprovalObservationController } from '../src/purchase-order/approver-inbox.controller';
import { IsolatedApprovalModule } from '../src/purchase-order/isolated-approval.module';
import { PurchaseOrderController } from '../src/purchase-order/purchase-order.controller';
import { rfqViewSchema } from '../src/rfq/dto';
import { OpeningMemberships } from '../src/rfq/opening-memberships.client';
import { RfqEvidenceClient } from '../src/rfq/rfq-evidence.client';
import { useProcurementBodyParser } from '../src/shared/body-parser';
import { DatabaseClock } from '../src/shared/clock';
import { ENV, SUPPLIER_STANDING } from '../src/tokens';
import type { SupplierStandingSource } from '../src/rfq/supplier-standing.client';
import { idempotentRequest } from '../src/shared/idempotency';
import { actor, bearer, client, key } from './api-helpers';
import {
  answer,
  competitiveRfq,
  confidential,
  startCompetitiveRfqApi,
  unitPriceMinor,
} from './competitive-rfq';
import { cleanup, newOrganizationId } from './helpers';
import { barrier, HOUR, startRfqApi, type RfqHarness, waitForLockWaiter } from './rfq-helpers';

const reviewerRole = 'UNION_ADMIN';
const role = 'ORGANIZATION_ADMIN';
const selectorUserId = 'USR_SELECTOR';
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

// Use a disposable issuer for signed rounds. The general API harness decodes unsigned claims.
async function signedUsers(issuer: string, audience: string) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const header = { alg: 'RS256', kid: randomUUID() };
  const jwks = { keys: [{ ...publicKey.export({ format: 'jwk' }), ...header, use: 'sig' }] };
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(jwks));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const jwksUri = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const encode = (value: object): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return {
    verifier: new TokenVerifier({ jwksUri, issuer, audience }),
    token(organizationId: string, userId: string, assignedRole: string): string {
      const claims = {
        iss: issuer,
        aud: audience,
        exp: Math.floor(Date.now() / 1000) + 300,
        sub: userId,
        rasta_uid: userId,
        org_id: organizationId,
        org_ids: [organizationId],
        org_roles: [organizationId + ':' + assignedRole],
        realm_access: { roles: [assignedRole] },
      };
      const input = encode(header) + '.' + encode(claims);
      return input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
    },
    close: (): Promise<void> => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function buildApprovalApp(
  auth: AuthGuardOptions,
  resolve: (token: InjectionToken) => unknown,
): Promise<NestExpressApplication> {
  const module = await Test.createTestingModule({
    imports: [
      IsolatedApprovalModule.register((token) => {
        if (token === AUTH_OPTIONS) return auth;
        if (token === EXCEPTION_FILTER_LOGGER)
          return { debug: jest.fn(), warn: jest.fn(), error: jest.fn() };
        return resolve(token);
      }),
    ],
  }).compile();
  const app = module.createNestApplication<NestExpressApplication>({ logger: false });
  useProcurementBodyParser(app);
  app.enableVersioning({ type: VersioningType.URI });
  return app;
}

async function isolated(
  source: INestApplication,
  signed?: { verifier: TokenVerifier; lostKey?: string },
): Promise<INestApplication> {
  const auth = source.get<AuthGuardOptions>(AUTH_OPTIONS);
  const app = await buildApprovalApp(
    { ...auth, tokenVerifier: signed?.verifier ?? auth.tokenVerifier },
    (token) => source.get<unknown>(token),
  );
  if (!signed || signed.lostKey !== undefined) dropFirstDecisionReply(app, signed?.lostKey);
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
  authorities: readonly string[],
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
        steps: authorities.map((authorityOrganizationId) => ({
          authorityOrganizationId,
          role: reviewerRole,
          label,
        })),
      },
    });
  });
}

function dropFirstDecisionReply(app: INestApplication, lostKey?: string): void {
  let pending = true;
  app.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
    if (
      pending &&
      req.method === 'POST' &&
      req.url?.endsWith('/decision') &&
      (lostKey === undefined || req.headers['idempotency-key'] === lostKey)
    ) {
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

function isolatedCommandPaths(rfqId: string, approvalId: string): string[] {
  const buyer = '/v1/rfqs/' + rfqId + '/purchase-order';
  const review = '/v1/purchase-order-approvals/' + approvalId;
  return [
    buyer,
    buyer + '/receipt',
    review + '/observation',
    review + '/decision',
    review + '/decision/receipt',
  ];
}

function observedStep(issuer: string) {
  const authority = newOrganizationId();
  const { scope, caller } = observation('POA_' + ulid(), authority, issuer);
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
  return { scope, caller, row, authority, organizationId, rfqId };
}

it('isolated wiring resolves only the signed observation and keeps production commands closed', async () => {
  expect(Reflect.getMetadata('imports', AppModule) ?? []).not.toContain(IsolatedApprovalModule);
  for (const controller of [
    PurchaseOrderController,
    ApprovalObservationController,
    ApprovalDecisionController,
  ])
    expect(Reflect.getMetadata('controllers', AppModule)).not.toContain(controller);
  const { scope, caller, row, authority, organizationId, rfqId } = observedStep('issuer');
  const query = jest.fn().mockResolvedValue([row]);
  const users = await signedUsers('http://apitest.invalid/realms/rasta', 'rasta-api');
  let app: INestApplication | undefined;
  try {
    app = await buildApprovalApp(
      { serviceName: SERVICE_NAME, tokenVerifier: users.verifier },
      (token) => (token === PrismaService ? { client: { $queryRaw: query } } : {}),
    );
    await app.init();
    const http = request(app.getHttpServer());
    const review = '/v1/purchase-order-approvals/' + scope.id;
    for (const path of isolatedCommandPaths(rfqId, scope.id)) {
      const refused = await http.post(path).send({}).expect(401);
      expect(refused.body).toMatchObject({ code: 'UNAUTHENTICATED' });
    }
    const bearer = 'Bearer ' + users.token(authority, scope.actor.userId, reviewerRole);
    const foreign = await http
      .post(review + '/decision')
      .set('authorization', bearer)
      .set('x-organization-id', organizationId)
      .send({})
      .expect(403);
    expect(foreign.body).toMatchObject({ code: 'TENANT_MISMATCH' });
    // No RFQ-enabled profile was supplied. Even a verified reviewer must be denied.
    const disabled = await http
      .post(review + '/decision')
      .set('authorization', bearer)
      .send({})
      .expect(403);
    expect(disabled.body).toMatchObject({ code: 'FORBIDDEN' });
    expect(query).not.toHaveBeenCalled();

    const resolve = app.get<ResolveApprovalDecisionTarget>(APPROVAL_DECISION_TARGET);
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
    await app?.close();
    await users.close();
  }
});

it('isolated wiring audits a revoked signed reviewer without recording a decision or issuing a PO', async () => {
  const issuer = 'http://apitest.invalid/realms/rasta';
  const { scope, row, authority, organizationId, rfqId } = observedStep(issuer);
  const { userId } = scope.actor;
  const env = {
    SERVICE_VERSION: '1.0.0',
    RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
  } as ProcurementEnv;
  const read = jest.fn().mockResolvedValue({ memberships: [] });
  const query = jest.fn().mockResolvedValue([{ ...row, actor: { ...row.actor, subject: userId } }]);
  // Only the signed observation read and the authority's refusal outbox are available.
  const audits: ApprovalEvents = [];
  const auditTx = {
    $queryRawUnsafe: async () => [{ allocated: 1n }],
    outboxMessage: {
      create: async ({ data }: { data: ApprovalEvents[number] }) => {
        audits.push(data);
      },
    },
  };
  const prisma = {
    client: { $queryRaw: query },
    transaction: (work: (tx: typeof auditTx) => Promise<void>) => work(auditTx),
  };
  const infrastructure = new Map<InjectionToken, unknown>([
    [ENV, env],
    [PrismaService, prisma],
    [DatabaseClock, { now: async () => new Date('2031-02-02T12:00:00Z') }],
    [ProcurementAccess, new ProcurementAccess(env)],
    [OpeningMemberships, { read }],
  ]);
  const users = await signedUsers(issuer, 'rasta-api');
  let app: INestApplication | undefined;
  try {
    app = await buildApprovalApp(
      { serviceName: SERVICE_NAME, tokenVerifier: users.verifier },
      (token) => infrastructure.get(token) ?? {},
    );
    await app.init();
    const deps = app.get<ApprovalDependencies>(APPROVAL_DEPENDENCIES);
    const record = jest.spyOn(deps, 'record');
    const issue = jest.spyOn(deps, 'issue');
    const reviewer = signedReviewer({ app }, users.token, issuer, scope.id);
    const denied = await reviewer(authority, userId, 1, scope.key, grant).decide().expect(404);
    expect(denied.body).toMatchObject({ code: 'NOT_FOUND' });
    expect(query).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(userId);
    expect(record).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    expectDenials(audits, authority, scope.id, userId, ['NOT_FOUND']);
    expectNotDisclosed([audits, denied.body], [organizationId, rfqId, scope.key, unitPriceMinor]);
  } finally {
    jest.restoreAllMocks();
    await app?.close();
    await users.close();
  }
});

function startApprovalApi(): Promise<RfqHarness> {
  return startRfqApi({
    AUDIT_SERVICE_URL: 'http://audit.test',
    PROCUREMENT_RFQ_OPEN_FOUR_EYES: 'true',
    PROCUREMENT_COI_RULES: 'SELECTOR_NOT_EVALUATOR',
  });
}

function approvalEvents(db: PrismaService['client'], organizationId: string) {
  return db.outboxMessage.findMany({
    where: { organizationId, eventName: { startsWith: 'PURCHASE_ORDER_APPROVAL_' } },
    select: { eventName: true, partitionKey: true, payload: true },
    orderBy: { streamSeq: 'asc' },
  });
}

function approvalDecisions(
  db: PrismaService['client'],
  organizationId: string,
  rfqId: string,
  approvalId: string,
): Promise<unknown[]> {
  return db.$queryRaw<unknown[]>`
    SELECT step_order AS "stepOrder", authority_organization_id AS authority, step_role AS role,
      actor, decision, reason, decided_at AS "decidedAt", request_id AS "requestId",
      correlation_id AS "correlationId" FROM purchase_order_approval_decision
    WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND approval_id=${approvalId}
    ORDER BY step_order`;
}

async function checkOrder(
  db: PrismaService['client'],
  organizationId: string,
  rfqId: string,
  approvalId: string,
  terms: ApprovalDetail['terms'] | null,
  amountMinor: string,
): Promise<{ rows: { id: string; issuedAt: Date }[]; events: unknown[] }> {
  const rows = await db.$queryRaw<
    {
      id: string;
      quotationId: string;
      supplierOrganizationId: string;
      quantity: number;
      issuedAt: Date;
    }[]
  >`
 SELECT po.id, po.status, po.amount_minor::text AS amount, po.issued_at AS "issuedAt",
 po.approval_request_id AS "approvalId", po.quotation_id AS "quotationId",
 po.supplier_organization_id AS "supplierOrganizationId", l.unit_price_minor::text AS price,
 l.quantity, s.as_of AS "asOf", q.status AS outcome
 FROM purchase_order po
 LEFT JOIN purchase_order_line l ON l.organization_id=po.organization_id AND l.purchase_order_id=po.id
 LEFT JOIN purchase_order_standing_check s ON s.organization_id=po.organization_id AND s.purchase_order_id=po.id
   AND s.supplier_organization_id=po.supplier_organization_id
 LEFT JOIN purchase_order_quotation_result q ON q.organization_id=po.organization_id AND q.purchase_order_id=po.id
   AND q.quotation_id=po.quotation_id
 WHERE po.organization_id=${organizationId} AND po.rfq_id=${rfqId}`;
  const events = await db.outboxMessage.findMany({
    where: { organizationId, eventName: 'PURCHASE_ORDER_ISSUED' },
    select: { payload: true, partitionKey: true },
  });
  const issued = terms !== null;
  expect(rows).toHaveLength(Number(issued));
  expect(events).toHaveLength(Number(issued));
  if (issued) {
    const po = rows[0]!;
    expect(po).toMatchObject({
      quotationId: terms.quotationId,
      supplierOrganizationId: terms.supplierOrganizationId,
      quantity: terms.quantity,
      price: terms.unitPriceMinor,
      amount: terms.amountMinor,
    });
    expect(po).toMatchObject({
      approvalId,
      status: 'ISSUED',
      amount: amountMinor,
      price: unitPriceMinor,
      quantity: Number(BigInt(amountMinor) / BigInt(unitPriceMinor)),
      asOf: expect.any(Date),
      outcome: 'SELECTED',
    });
    expect(events[0]!.partitionKey).toBe(po.id);
    expect(eventEnvelopeSchema.parse(events[0]!.payload).payload).toStrictEqual({
      purchaseOrderId: po.id,
      approvalRequestId: approvalId,
      rfqId,
      quotationId: po.quotationId,
      supplierOrganizationId: po.supplierOrganizationId,
      quantity: po.quantity,
      issuedAt: po.issuedAt.toISOString(),
    });
  }
  return { rows, events };
}

type CompetitiveRfq = Awaited<ReturnType<typeof competitiveRfq>>;

async function requestRound(
  requester: ReturnType<typeof client>,
  { id, selection, rfqQuantity }: Pick<CompetitiveRfq, 'id' | 'selection' | 'rfqQuantity'>,
  supplierOrganizationId: string,
  authorities: readonly string[],
  requestKey = key(),
) {
  const amountMinor = (BigInt(unitPriceMinor) * BigInt(rfqQuantity)).toString();
  const accepted = await requester
    .post('/v1/rfqs/' + id + '/purchase-order', selection, requestKey)
    .expect('Cache-Control', 'private, no-store')
    .expect(202);
  const { approvalId } = accepted.body as { approvalId: string };
  expect(accepted.body).toStrictEqual({ approvalId });
  const history = '/v1/rfqs/' + id + '/purchase-order-approvals';
  const round = {
    steps: authorities.map((authorityOrganizationId, i) => ({
      stepOrder: i + 1,
      authorityOrganizationId,
      role: reviewerRole,
      label,
    })),
    terms: {
      rfqId: id,
      rfqVersion: selection.expectedVersion,
      quotationId: selection.quotationId,
      revision: selection.expectedRevision,
      supplierOrganizationId,
      quantity: rfqQuantity,
      unitPriceMinor,
      amountMinor,
    },
  };
  const checkHistory = async (
    status: 'PENDING' | 'APPROVED' | 'REJECTED',
    currentStepOrder: number | null,
    order?: { id: string; issuedAt: Date },
  ): Promise<void> => {
    expect(Boolean(order)).toBe(status === 'APPROVED');
    const issuance = order
      ? {
          receipt: {
            purchaseOrderId: order.id,
            approvalRequestId: approvalId,
            issuedAt: order.issuedAt.toISOString(),
          },
        }
      : {};
    await requester
      .get(history)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        items: [{ ...round, status, currentStepOrder, ...issuance }],
      });
  };
  await checkHistory('PENDING', 1);
  return { approvalId, checkHistory, amountMinor };
}

it('recovers a lost rejection once, without issuing a PO or disclosing it after authority loss', async () => {
  const h = await startApprovalApi();
  const suppliers: string[] = [];
  let app: INestApplication | undefined;
  try {
    const { api } = h;
    const evaluated = await evaluatedRfq(h, suppliers);
    const { organizationId, id, selection } = evaluated;
    const authority = newOrganizationId();
    await activatePolicy(h, organizationId, [authority]);
    app = await isolated(api.app);
    const requester = client(
      { app },
      actor(organizationId, [role], { rastaUserId: 'USR_SELECTOR' }),
    );
    const { approvalId, checkHistory, amountMinor } = await requestRound(
      requester,
      evaluated,
      suppliers[0]!,
      [authority],
    );
    const db = api.prisma.client;
    const rows = await db.$queryRaw<unknown[]>`
      SELECT id AS "approvalId",current_step_order AS "currentStepOrder",terms
      FROM purchase_order_approval_request
      WHERE organization_id=${organizationId} AND rfq_id=${id} AND id=${approvalId} AND status='PENDING'`;
    const detail = approvalDetailSchema.parse(rows[0]);
    expect(detail.terms.amountMinor).toBe(amountMinor);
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
    await expect(approver.post(path, body, scope.key)).rejects.toMatchObject({
      code: 'ECONNRESET',
    });
    const committed = await approvalEvents(db, organizationId);
    expect(committed).toHaveLength(2);
    await checkHistory('REJECTED', null);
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
      const audits = await approvalEvents(db, tenant);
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
    // Only the reviewer lost its grant. The buyer must still be able to
    // check that no purchase order was issued after the rejection.
    const memberships = api.get(OpeningMemberships);
    const read = memberships.read.bind(memberships);
    const revoked = jest.spyOn(memberships, 'read').mockImplementation(async (id) => {
      const current = await read(id);
      return id === caller.userId ? { ...current, memberships: [] } : current;
    });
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
    const actions = await approvalEvents(db, organizationId);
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

it('binds signed reviewer claims to the issuing authority and rejects tenant substitution', async () => {
  const users = await signedUsers('http://apitest.invalid/realms/rasta', 'rasta-api');
  try {
    const authority = newOrganizationId();
    const userId = 'USR_REVIEWER';
    const token = users.token(authority, userId, reviewerRole);
    await expect(users.verifier.verifyUserToken(token)).resolves.toMatchObject({
      rastaUserId: userId,
      organizationId: authority,
      organizationIds: [authority],
      organizationRoles: [authority + ':' + reviewerRole],
    });
    const substituted = users.token(newOrganizationId(), userId, reviewerRole).split('.');
    substituted[2] = token.split('.')[2]!;
    await expect(users.verifier.verifyUserToken(substituted.join('.'))).rejects.toMatchObject({
      code: 'TOKEN_INVALID',
    });
  } finally {
    await users.close();
  }
});

const grant = { decision: 'GRANT' } as const;
type Decision = typeof grant | { decision: 'REJECT'; reason: string };
const reject = { decision: 'REJECT', reason: 'توضیح خصوصی' } as const;

type ApprovalEvents = Awaited<ReturnType<typeof approvalEvents>>;

function expectRequested(
  event: ApprovalEvents[number],
  organizationId: string,
  rfqId: string,
  approvalId: string,
): void {
  expect(event).toMatchObject({
    eventName: 'PURCHASE_ORDER_APPROVAL_ACTION',
    partitionKey: rfqId,
  });
  expect(
    purchaseOrderApprovalActionPayloadSchema.parse(
      eventEnvelopeSchema.parse(event.payload).payload,
    ),
  ).toMatchObject({
    action: 'REQUESTED',
    approvalId,
    organizationId,
    rfqId,
    actorId: selectorUserId,
  });
}

function expectDenials(
  audits: ApprovalEvents,
  authority: string,
  approvalId: string,
  actorId: string,
  codes: readonly string[],
): void {
  expect(audits).toHaveLength(codes.length);
  for (const [index, audit] of audits.entries()) {
    expect(audit).toMatchObject({
      eventName: 'PURCHASE_ORDER_APPROVAL_DENIED',
      partitionKey: authority,
    });
    expect(eventEnvelopeSchema.parse(audit.payload).payload).toStrictEqual({
      action: 'DECISION',
      organizationId: authority,
      actorId,
      refusalCode: codes[index],
      requestId: expect.any(String),
      correlationId: expect.any(String),
    });
  }
  expectNotDisclosed(audits, [approvalId]);
}

function signedReviewer(
  http: { app: INestApplication },
  token: Awaited<ReturnType<typeof signedUsers>>['token'],
  issuer: string,
  approvalId: string,
) {
  const path = '/v1/purchase-order-approvals/' + approvalId;
  return (
    authority: string,
    userId: string,
    stepOrder: number,
    decisionKey: string,
    command: Decision,
  ) => {
    const caller = client(http, token(authority, userId, reviewerRole));
    const decision: 'APPROVED' | 'REJECTED' =
      command.decision === 'GRANT' ? 'APPROVED' : 'REJECTED';
    const receipt = { approvalId, stepOrder, decision };
    const readDetail = async (): Promise<ApprovalDetail> => {
      const response = await caller
        .get(path)
        .expect('Cache-Control', 'private, no-store')
        .expect(200);
      const detail = approvalDetailSchema.parse(response.body);
      expect(detail).toMatchObject({ approvalId, currentStepOrder: stepOrder });
      return detail;
    };
    const submitObservation = (detail: ApprovalDetail): request.Test =>
      caller.post(path + '/observation', detail, decisionKey);
    return {
      decisionKey,
      receipt,
      readDetail,
      submitObservation,
      evidence: {
        stepOrder,
        authority,
        role: reviewerRole,
        actor: { userId, subject: userId, issuer },
        decision,
        reason: command.decision === 'REJECT' ? command.reason : null,
      },
      async observe() {
        const detail = await readDetail();
        await submitObservation(detail).expect('Cache-Control', 'private, no-store').expect(204);
        return detail.terms;
      },
      decide: (body: Decision = command) => caller.post(path + '/decision', body, decisionKey),
      recover: (body: Decision = command) =>
        caller.post(path + '/decision/receipt', body, decisionKey),
    };
  };
}

async function checkDecisions(
  db: PrismaService['client'],
  organizationId: string,
  rfqId: string,
  approvalId: string,
  reviewers: ReturnType<ReturnType<typeof signedReviewer>>[],
): Promise<ApprovalEvents> {
  const actions = await approvalEvents(db, organizationId);
  expect(actions).toHaveLength(1 + reviewers.length);
  const expected = reviewers.map(({ receipt, evidence }) => {
    const event = actions[receipt.stepOrder]!;
    expect(event).toMatchObject({
      eventName: 'PURCHASE_ORDER_APPROVAL_ACTION',
      partitionKey: rfqId,
    });
    const decision = purchaseOrderApprovalDecisionPayloadSchema.parse(
      eventEnvelopeSchema.parse(event.payload).payload,
    );
    expect(decision).toMatchObject({
      ...receipt,
      action: 'DECIDED',
      organizationId,
      rfqId,
      actorId: evidence.actor.userId,
      authorityOrganizationId: evidence.authority,
    });
    // A replay must retain the original decision's time and request, even for an identical vote.
    return {
      ...evidence,
      decidedAt: new Date(decision.decidedAt),
      requestId: decision.requestId,
      correlationId: decision.correlationId,
    };
  });
  expect(await approvalDecisions(db, organizationId, rfqId, approvalId)).toStrictEqual(expected);
  return actions;
}

function expectGroupedTerms(
  terms: ApprovalDetail['terms'],
  { organizationId, id, selection, original }: CompetitiveRfq,
): void {
  expect(terms).toMatchObject({
    organizationId,
    rfqId: id,
    rfqVersion: selection.expectedVersion,
    quotationId: original.quotationId,
    supplierOrganizationId: original.supplierOrganizationId,
    quantity: 5,
    revision: 2,
    rank: 1,
    tied: false,
    justification: null,
    unitPriceMinor,
    amountMinor: '45035996273704965',
  });
}

it('freezes the five-unit group at the winning sealed revision through approval and replay', () =>
  groupedRound('SUBSTITUTION'));

it('refuses a grouped grant after membership loss and issues one immutable PO on restored review and replay', () =>
  groupedRound('MEMBERSHIP_LOSS'));

it('denies a revoked selector after grouped sealed comparison and replays one restored selection pending independent approval', () =>
  groupedRound('SELECTOR_MEMBERSHIP_LOSS'));

async function denyRevokedSelection(
  h: RfqHarness,
  evaluated: CompetitiveRfq,
  buyer: ReturnType<typeof client>,
  requestKey: string,
) {
  const { organizationId, id, selection, rival, original, rfqQuantity } = evaluated;
  const group = await captureGroup(h, evaluated);
  const db = h.api.prisma.client;
  const reader = h.admin(organizationId, selectorUserId);
  // The selector can compare the frozen ranks but did not score either quotation.
  const comparison = await reader
    .evaluation(id)
    .expect('Cache-Control', 'private, no-store')
    .expect(200, {
      rfqId: id,
      ready: true,
      readinessBlockedBy: null,
      ownScoring: [],
      rows: [
        { quotationId: selection.quotationId, totalScaled: '1000000', rank: 1, tied: false },
        { quotationId: rival.quotationId, totalScaled: '500000', rank: 2, tied: false },
      ],
    });

  // Keep the signed buyer token. The live issuer role now belongs only to another tenant.
  const foreign = newOrganizationId();
  const memberships = h.api.get(OpeningMemberships);
  const read = memberships.read.bind(memberships);
  const live = jest.spyOn(memberships, 'read').mockImplementation(async (actorId) => {
    const current = await read(actorId);
    if (actorId !== selectorUserId) return current;
    return { ...current, memberships: [{ organizationId: foreign, roles: [role] }] };
  });
  const path = '/v1/rfqs/' + id + '/purchase-order';
  const evidence = jest.spyOn(h.api.get(RfqEvidenceClient), 'fetchChain').mockClear();
  const denied = await buyer.post(path, selection, requestKey).expect(403);
  expect(live).toHaveBeenCalledWith(selectorUserId);
  expect(evidence).not.toHaveBeenCalled();
  const { path: refusedPath, ...body } = denied.body;
  expect(refusedPath).toBe(path);
  expect(body).toMatchObject({ code: 'INSUFFICIENT_ROLE' });
  expectNotDisclosed(body, [
    organizationId,
    foreign,
    selectorUserId,
    id,
    ...group.privateValues,
    original.supplierOrganizationId,
    rival.supplierOrganizationId,
    selection.quotationId,
    rival.quotationId,
    ...confidential,
    (BigInt(unitPriceMinor) * BigInt(rfqQuantity)).toString(),
    requestKey,
  ]);
  expect(
    await db.$queryRaw`
      SELECT state FROM idempotency_key
      WHERE organization_id=${organizationId} AND key=${requestKey}`,
  ).toStrictEqual([]);
  expect(
    await db.$queryRaw`
      SELECT id FROM purchase_order_approval_request
      WHERE organization_id=${organizationId} AND rfq_id=${id}`,
  ).toStrictEqual([]);
  expect(
    await db.$queryRaw`
      SELECT approval_id FROM purchase_order_approval_decision
      WHERE organization_id=${organizationId} AND rfq_id=${id}`,
  ).toStrictEqual([]);
  expect(
    await db.$queryRaw`
      SELECT id FROM purchase_order WHERE organization_id=${organizationId} AND rfq_id=${id}`,
  ).toStrictEqual([]);
  expect(await approvalEvents(db, organizationId)).toStrictEqual([]);
  expect(await h.events(organizationId, 'PURCHASE_ORDER_ISSUED')).toStrictEqual([]);
  expect((await h.admin(organizationId).rfq(id).expect(200)).body).toMatchObject({
    ...group.rfqFields,
    status: 'EVALUATED',
    version: selection.expectedVersion,
  });
  await group.checkUnchanged();

  live.mockRestore();
  await reader
    .evaluation(id)
    .expect('Cache-Control', 'private, no-store')
    .expect(200, comparison.body);
  await buyer
    .get(path + '-approvals')
    .expect('Cache-Control', 'private, no-store')
    .expect(200, { items: [] });
  await buyer.post(path + '/receipt', selection, requestKey).expect(404);
  return group;
}

async function groupedRound(
  challenge: 'SUBSTITUTION' | 'MEMBERSHIP_LOSS' | 'SELECTOR_MEMBERSHIP_LOSS',
): Promise<void> {
  const h = await startCompetitiveRfqApi();
  const suppliers: string[] = [];
  let app: INestApplication | undefined;
  let users: Awaited<ReturnType<typeof signedUsers>> | undefined;
  try {
    const { api } = h;
    const evaluated = await competitiveRfq(h, suppliers);
    const { organizationId, id, selection, original, rival } = evaluated;
    const db = api.prisma.client;
    const { OIDC_ISSUER_URL: issuer, OIDC_AUDIENCE: audience } = api.app.get<ProcurementEnv>(ENV);
    users = await signedUsers(issuer, audience);
    const { token, verifier } = users;
    const authority = newOrganizationId();
    await activatePolicy(h, organizationId, [authority]);
    app = await isolated(api.app, { verifier });
    const buyer = client({ app }, token(organizationId, selectorUserId, role));
    const requestKey = key();
    const group =
      challenge === 'SELECTOR_MEMBERSHIP_LOSS'
        ? await denyRevokedSelection(h, evaluated, buyer, requestKey)
        : undefined;
    const { approvalId, checkHistory, amountMinor } = await requestRound(
      buyer,
      evaluated,
      original.supplierOrganizationId,
      [authority],
      requestKey,
    );
    const reviewer = signedReviewer({ app }, token, issuer, approvalId);
    const decisionKey = key();
    const userId = 'USR_REVIEWER';
    const approve = reviewer(authority, userId, 1, decisionKey, grant);
    const detail = await approve.readDetail();
    const { terms } = detail;
    expectGroupedTerms(terms, evaluated);
    const deps = app.get<ApprovalDependencies>(APPROVAL_DEPENDENCIES);
    const record = jest.spyOn(deps, 'record');
    const issue = jest.spyOn(deps, 'issue');

    const requested = await approvalEvents(db, organizationId);
    expect(requested).toHaveLength(1);
    // The caller already supplied this exact URL. Bind it independently;
    // the rest of the error body and all audit records must omit even the ID.
    function refusal(r: request.Response, action: 'observation' | 'decision') {
      const { path, ...body } = r.body;
      expect(path).toBe('/v1/purchase-order-approvals/' + approvalId + '/' + action);
      return body;
    }
    const privateValues = [
      organizationId,
      approvalId,
      id,
      ...suppliers,
      selection.quotationId,
      rival.quotationId,
      decisionKey,
      ...confidential,
      amountMinor,
      terms.matrixDigest,
      label,
    ];
    const memberships = api.get(OpeningMemberships);
    const read = memberships.read.bind(memberships);
    const live = jest.spyOn(memberships, 'read');
    if (challenge === 'SELECTOR_MEMBERSHIP_LOSS') {
      expectRequested(requested[0]!, organizationId, id, approvalId);
      expectNotDisclosed(requested, [
        ...suppliers,
        selection.quotationId,
        rival.quotationId,
        ...confidential,
        amountMinor,
        terms.matrixDigest,
        requestKey,
      ]);
      const path = '/v1/rfqs/' + id + '/purchase-order';
      await buyer
        .post(path, selection, requestKey)
        .expect('Cache-Control', 'private, no-store')
        .expect(202, { approvalId });
      expect(live).toHaveBeenCalledWith(selectorUserId);
      await buyer
        .post(path + '/receipt', selection, requestKey)
        .expect('Cache-Control', 'private, no-store')
        .expect(200, { approvalId });
      expect(
        await db.$queryRaw`
          SELECT id, quotation_id AS "quotationId", status, current_step_order AS cursor, terms
          FROM purchase_order_approval_request
          WHERE organization_id=${organizationId} AND rfq_id=${id}`,
      ).toStrictEqual([
        { id: approvalId, quotationId: selection.quotationId, status: 'PENDING', cursor: 1, terms },
      ]);
      expect(await approve.observe()).toStrictEqual(terms);
    } else if (challenge === 'SUBSTITUTION') {
      // One rial less rounds to the same JS Number. Keep the submitted total consistent.
      const changedPrice = BigInt(terms.unitPriceMinor) - 1n;
      const changedTerms = {
        ...terms,
        unitPriceMinor: changedPrice.toString(),
        amountMinor: (changedPrice * BigInt(terms.quantity)).toString(),
      };
      const changed = await approve
        .submitObservation({ ...detail, terms: changedTerms })
        .expect(404);
      const unobserved = await approve.decide().expect(404);
      for (const response of [changed, unobserved])
        expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
      expect(await h.events(authority, 'PURCHASE_ORDER_APPROVAL_DENIED')).toStrictEqual(
        [changed, unobserved].map((response, index) => ({
          action: index === 0 ? 'INBOX' : 'DECISION',
          organizationId: authority,
          actorId: userId,
          refusalCode: 'NOT_FOUND',
          requestId: response.headers['x-request-id'],
          correlationId: response.headers['x-correlation-id'],
        })),
      );
      expect(await approve.observe()).toStrictEqual(terms);

      // Only the signed tenant changes. Knowing the reviewer's key grants no access.
      const foreign = newOrganizationId();
      const denied = await reviewer(foreign, userId, 1, decisionKey, grant).decide().expect(404);
      expect(denied.body).toMatchObject({ code: 'NOT_FOUND' });
      const refusals = await approvalEvents(db, foreign);
      expectDenials(refusals, foreign, approvalId, userId, ['NOT_FOUND']);
      expectNotDisclosed(
        [
          refusal(changed, 'observation'),
          refusal(unobserved, 'decision'),
          refusal(denied, 'decision'),
          refusals,
        ],
        [...privateValues, authority, changedTerms.unitPriceMinor, changedTerms.amountMinor],
      );
    } else {
      expect(await approve.observe()).toStrictEqual(terms);
      // Keep the signed token, observed winner and decision key. Revoke only this membership.
      live.mockClear().mockImplementation(async (actorId) => {
        const current = await read(actorId);
        if (actorId !== userId) return current;
        return {
          ...current,
          memberships: current.memberships.filter((m) => m.organizationId !== authority),
        };
      });
      const denied = await approve.decide().expect(404);
      expect(live).toHaveBeenCalledWith(userId);
      expect(denied.body).toMatchObject({ code: 'NOT_FOUND' });
      const refusals = await approvalEvents(db, authority);
      expectDenials(refusals, authority, approvalId, userId, ['NOT_FOUND']);
      expect(eventEnvelopeSchema.parse(refusals[0]!.payload).payload).toMatchObject({
        requestId: denied.headers['x-request-id'],
        correlationId: denied.headers['x-correlation-id'],
      });
      expectNotDisclosed(refusal(denied, 'decision'), [...privateValues, authority, userId]);
      expectNotDisclosed(refusals, privateValues);
    }
    expect(record).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    await checkHistory('PENDING', 1);
    expect(await approvalDecisions(db, organizationId, id, approvalId)).toStrictEqual([]);
    await checkOrder(db, organizationId, id, approvalId, null, amountMinor);
    expect(await approvalEvents(db, organizationId)).toStrictEqual(requested);
    expect((await h.admin(organizationId).rfq(id).expect(200)).body).toMatchObject({
      ...group?.rfqFields,
      status: 'EVALUATED',
      version: selection.expectedVersion,
    });
    await group?.checkUnchanged();
    const denials = await approvalEvents(db, authority);

    if (challenge === 'MEMBERSHIP_LOSS') {
      live.mockImplementation(read).mockClear();
      expect(await approve.observe()).toStrictEqual(terms);
      expect(live).toHaveBeenCalledWith(userId);
    }

    const snapshot = async () => {
      expect(record).toHaveBeenCalledTimes(1);
      expect(issue).toHaveBeenCalledTimes(1);
      expect(issue.mock.calls[0]![0]).toBe(record.mock.calls[0]![0]);
      const stored = await checkOrder(db, organizationId, id, approvalId, terms, amountMinor);
      const order = stored.rows[0]!;
      await checkHistory('APPROVED', null, order);
      const actions = await checkDecisions(db, organizationId, id, approvalId, [approve]);
      expect(
        await db.$queryRaw`
          SELECT status, terms FROM purchase_order_approval_request
          WHERE organization_id=${organizationId} AND rfq_id=${id} AND id=${approvalId}`,
      ).toStrictEqual([{ status: 'CONSUMED', terms }]);
      expect(
        await db.$queryRaw`
          SELECT quotation_id AS "quotationId", status FROM purchase_order_quotation_result
          WHERE organization_id=${organizationId} AND purchase_order_id=${order.id}
          ORDER BY status`,
      ).toStrictEqual([
        { quotationId: rival.quotationId, status: 'NOT_SELECTED' },
        { quotationId: terms.quotationId, status: 'SELECTED' },
      ]);
      expect((await h.admin(organizationId).rfq(id).expect(200)).body).toMatchObject({
        ...group?.rfqFields,
        status: 'AWARDED',
        version: selection.expectedVersion + 1,
      });
      await group?.checkUnchanged();
      expect(actions[0]).toStrictEqual(requested[0]);
      expect(await approvalEvents(db, authority)).toStrictEqual(denials);
      expectNotDisclosed(
        [actions, stored.events],
        [...confidential, ...(group?.privateValues ?? []), requestKey, decisionKey, amountMinor],
      );
      return { ...stored, actions };
    };
    // Count only proofs fetched for this decision, excluding the request and observation.
    live.mockClear();
    const evidence = jest.spyOn(api.get(RfqEvidenceClient), 'fetchChain').mockClear();
    const standing = jest
      .spyOn(app.get<SupplierStandingSource>(SUPPLIER_STANDING), 'fetchStanding')
      .mockClear();
    await approve
      .decide()
      .expect('Cache-Control', 'private, no-store')
      .expect(200, approve.receipt);
    expect(live).toHaveBeenCalledWith(userId);
    expect(evidence).toHaveBeenCalledWith(organizationId, id);
    expect(standing).toHaveBeenCalledWith(terms.supplierOrganizationId);
    const issued = await snapshot();
    await approve
      .decide()
      .expect('Cache-Control', 'private, no-store')
      .expect(200, approve.receipt);
    await approve
      .recover()
      .expect('Cache-Control', 'private, no-store')
      .expect(200, approve.receipt);
    expect(await snapshot()).toStrictEqual(issued);
  } finally {
    jest.restoreAllMocks();
    try {
      await app?.close();
      await cleanup(suppliers);
    } finally {
      await users?.close();
      await h.close();
    }
  }
}

async function captureGroup(h: RfqHarness, { organizationId, id }: CompetitiveRfq) {
  const buyer = h.admin(organizationId);
  const [event] = await h.events(organizationId, 'DEMAND_AGGREGATED');
  const { aggregationId, productId, demandIdsSha256 } = demandAggregatedPayload.parse(event);
  const read = async () => {
    const aggregation = await buyer.aggregation(aggregationId).expect(200);
    const page = await buyer.demands('?aggregationId=' + aggregationId).expect(200);
    expect(page.body.nextCursor).toBeNull();
    return {
      aggregation: aggregationViewSchema.parse(aggregation.body),
      demands: demandViewSchema.array().parse(page.body.items),
    };
  };
  const original = await read();
  expect(original.aggregation).toMatchObject({
    id: aggregationId,
    organizationId,
    productId,
    status: 'RFQ_ISSUED',
    rfqId: id,
    demandCount: 2,
    totalQuantity: 5,
  });
  const demandIds = original.demands.map((demand) => demand.id);
  expect(demandIdsDigest(demandIds)).toBe(demandIdsSha256);
  expect(original.demands).toHaveLength(2);
  for (const quantity of [2, 3]) {
    expect(original.demands).toContainEqual(
      expect.objectContaining({ organizationId, productId, aggregationId, quantity }),
    );
  }
  return {
    rfqFields: { aggregationId, productId, totalQuantity: 5 },
    privateValues: [aggregationId, productId, ...demandIds, demandIdsSha256],
    async checkUnchanged(): Promise<void> {
      expect(await read()).toStrictEqual(original);
    },
  };
}

it('issues one order on final approval, recovers both grants and refuses changed or revoked retries', () =>
  signedRound('APPROVED'));

it('recovers a lost signed final rejection, preserves the first grant and denies revoked retries without issuing a PO', () =>
  signedRound('REJECTED'));

it('recovers a lost final rejection of a grouped sealed quote without changing the demands, first grant or evaluated RFQ', () =>
  signedRound('REJECTED', 'COMPETITIVE'));

async function signedRound(
  outcome: 'APPROVED' | 'REJECTED',
  bidding: 'SINGLE' | 'COMPETITIVE' = 'SINGLE',
): Promise<void> {
  const h = await (bidding === 'COMPETITIVE' ? startCompetitiveRfqApi() : startApprovalApi());
  const suppliers: string[] = [];
  let app: INestApplication | undefined;
  let users: Awaited<ReturnType<typeof signedUsers>> | undefined;
  try {
    const { api } = h;
    const competitive = bidding === 'COMPETITIVE' ? await competitiveRfq(h, suppliers) : undefined;
    const evaluated = competitive ?? (await evaluatedRfq(h, suppliers));
    const group = competitive ? await captureGroup(h, competitive) : undefined;
    const { organizationId, id, selection } = evaluated;
    const db = api.prisma.client;
    const { OIDC_ISSUER_URL: issuer, OIDC_AUDIENCE: audience } = api.app.get<ProcurementEnv>(ENV);
    users = await signedUsers(issuer, audience);
    const { token, verifier } = users;
    const authorities = [newOrganizationId(), newOrganizationId()] as const;
    await activatePolicy(h, organizationId, authorities);
    const lostKey = key();
    app = await isolated(api.app, { verifier, lostKey });
    const http = { app };
    const buyer = client(http, token(organizationId, selectorUserId, role));
    const { approvalId, checkHistory, amountMinor } = await requestRound(
      buyer,
      evaluated,
      competitive?.original.supplierOrganizationId ?? suppliers[0]!,
      authorities,
    );
    const path = '/v1/purchase-order-approvals/' + approvalId;
    const production = client(
      api,
      actor(authorities[0], [reviewerRole], { rastaUserId: 'USR_FIRST' }),
    );
    const pending = await production
      .get(path)
      .expect('Cache-Control', 'private, no-store')
      .expect(200);
    for (const command of isolatedCommandPaths(id, approvalId)) {
      await production.post(command, {}).expect(404);
    }
    const changedReason = 'دلیل متفاوت';
    const reviewer = signedReviewer(http, token, issuer, approvalId);
    const first = reviewer(authorities[0], 'USR_FIRST', 1, key(), grant);
    const final = reviewer(
      authorities[1],
      'USR_FINAL',
      2,
      lostKey,
      outcome === 'REJECTED' ? reject : grant,
    );
    const terms = await first.observe();
    expect(pending.body).toStrictEqual({ approvalId, currentStepOrder: 1, terms });
    expect(terms).toMatchObject({ organizationId, rfqId: id, amountMinor, unitPriceMinor });
    if (competitive) expectGroupedTerms(terms, competitive);
    const checkState = async (status: 'PENDING' | typeof outcome) => {
      const cursor = status === 'PENDING' ? 2 : null;
      const stored = await checkOrder(
        db,
        organizationId,
        id,
        approvalId,
        status === 'APPROVED' ? terms : null,
        amountMinor,
      );
      await checkHistory(status, cursor, stored.rows[0]);
      expect(
        await db.$queryRaw`
        SELECT status, current_step_order AS cursor, terms FROM purchase_order_approval_request
        WHERE organization_id=${organizationId} AND rfq_id=${id} AND id=${approvalId}`,
      ).toStrictEqual([{ status: status === 'APPROVED' ? 'CONSUMED' : status, cursor, terms }]);
      const rfq = await h.admin(organizationId).rfq(id).expect(200);
      expect(rfqViewSchema.parse(rfq.body)).toMatchObject({
        id,
        organizationId,
        ...group?.rfqFields,
        status: status === 'APPROVED' ? 'AWARDED' : 'EVALUATED',
        version: selection.expectedVersion + Number(status === 'APPROVED'),
      });
      await group?.checkUnchanged();
      const reviewers = status === 'PENDING' ? [first] : [first, final];
      const actions = await checkDecisions(db, organizationId, id, approvalId, reviewers);
      return { ...stored, actions };
    };

    await first.decide().expect('Cache-Control', 'private, no-store').expect(200, first.receipt);
    const intermediate = await checkState('PENDING');
    expectRequested(intermediate.actions[0]!, organizationId, id, approvalId);
    await first.decide().expect('Cache-Control', 'private, no-store').expect(200, first.receipt);
    expect(await checkState('PENDING')).toStrictEqual(intermediate);

    expect(await final.observe()).toStrictEqual(terms);
    await expect(final.decide()).rejects.toMatchObject({ code: 'ECONNRESET' });
    // The final decision must exist before any recovery request reaches the server.
    const committed = await checkState(outcome);
    expect(committed.actions.slice(0, 2)).toStrictEqual(intermediate.actions);
    expectNotDisclosed(
      [committed.actions, committed.events],
      [
        first.decisionKey,
        lostKey,
        reject.reason,
        ...confidential,
        ...(group?.privateValues ?? []),
        amountMinor,
      ],
    );
    const checkUnchanged = async (): Promise<void> => {
      expect(await checkState(outcome)).toStrictEqual(committed);
    };
    // Recover the lost rejection before any write retry could repair a missing receipt.
    if (outcome === 'REJECTED') {
      await final.recover().expect('Cache-Control', 'private, no-store').expect(200, final.receipt);
      await checkUnchanged();
    }
    await final.decide().expect('Cache-Control', 'private, no-store').expect(200, final.receipt);
    await final.recover().expect('Cache-Control', 'private, no-store').expect(200, final.receipt);
    await first.recover().expect('Cache-Control', 'private, no-store').expect(200, first.receipt);
    await first.decide().expect('Cache-Control', 'private, no-store').expect(200, first.receipt);
    await checkUnchanged();

    // Reusing the key conflicts on write, but lookup must conceal even a completed receipt.
    const [challenged, other] = outcome === 'REJECTED' ? [final, first] : [first, final];
    const changes: Decision[] =
      outcome === 'REJECTED' ? [grant, { ...reject, reason: changedReason }] : [reject];
    const failures = [];
    const codes = [];
    for (const change of changes) {
      failures.push((await challenged.decide(change).expect(409)).body);
      failures.push((await challenged.recover(change).expect(404)).body);
      codes.push('IDEMPOTENCY_KEY_REUSED', 'NOT_FOUND');
      await challenged
        .recover()
        .expect('Cache-Control', 'private, no-store')
        .expect(200, challenged.receipt);
      await checkUnchanged();
    }

    // Keep both signed tokens and keys. Only the challenged reviewer's live standing changes.
    const memberships = api.get(OpeningMemberships);
    const read = memberships.read.bind(memberships);
    const { actor: reviewerActor, authority } = challenged.evidence;
    const revoked = jest.spyOn(memberships, 'read').mockImplementation(async (userId) => {
      const current = await read(userId);
      return userId === reviewerActor.userId ? { ...current, memberships: [] } : current;
    });
    failures.push((await challenged.recover().expect(404)).body);
    expect(revoked).toHaveBeenCalledWith(reviewerActor.userId);
    revoked.mockClear();
    failures.push((await challenged.decide().expect(404)).body);
    expect(revoked).toHaveBeenCalledWith(reviewerActor.userId);
    codes.push('NOT_FOUND', 'NOT_FOUND');
    if (outcome === 'REJECTED') {
      // The revoked signer must not turn the lost rejection into a grant with the same key.
      revoked.mockClear();
      failures.push((await challenged.decide(grant).expect(404)).body);
      expect(revoked).toHaveBeenCalledWith(reviewerActor.userId);
      codes.push('NOT_FOUND');
    }
    await other.recover().expect('Cache-Control', 'private, no-store').expect(200, other.receipt);
    await checkUnchanged();

    expect(failures.map((failure) => failure.code)).toStrictEqual(codes);
    const audits = await approvalEvents(db, authority);
    expectDenials(audits, authority, approvalId, reviewerActor.userId, codes);
    expectNotDisclosed(
      [failures, audits],
      [
        organizationId,
        id,
        selection.quotationId,
        ...(competitive ? [competitive.rival.quotationId] : []),
        ...(group?.privateValues ?? []),
        terms.matrixDigest,
        ...suppliers,
        other.evidence.authority,
        first.decisionKey,
        lostKey,
        reject.reason,
        changedReason,
        ...confidential,
        label,
        amountMinor,
        'APPROVED',
        'REJECTED',
      ],
    );
  } finally {
    jest.restoreAllMocks();
    try {
      await app?.close();
      await cleanup(suppliers);
    } finally {
      await users?.close();
      await h.close();
    }
  }
}

it.each(['GRANT', 'REJECT'] as const)(
  'commits only the signed %s when opposite decisions race and preserves the result under concurrent replay',
  async (leading) => {
    const h = await startApprovalApi();
    const suppliers: string[] = [];
    let app: INestApplication | undefined;
    let users: Awaited<ReturnType<typeof signedUsers>> | undefined;
    try {
      const { api } = h;
      const evaluated = await evaluatedRfq(h, suppliers);
      const { organizationId, id, selection } = evaluated;
      const db = api.prisma.client;
      const { OIDC_ISSUER_URL: issuer, OIDC_AUDIENCE: audience } = api.app.get<ProcurementEnv>(ENV);
      users = await signedUsers(issuer, audience);
      const { token, verifier } = users;
      const authority = newOrganizationId();
      await activatePolicy(h, organizationId, [authority]);
      app = await isolated(api.app, { verifier });
      const buyer = client({ app }, token(organizationId, 'USR_SELECTOR', role));
      const { approvalId, checkHistory, amountMinor } = await requestRound(
        buyer,
        evaluated,
        suppliers[0]!,
        [authority],
      );
      const reviewer = signedReviewer({ app }, token, issuer, approvalId);
      const approve = reviewer(authority, 'USR_GRANT', 1, key(), grant);
      const decline = reviewer(authority, 'USR_REJECT', 1, key(), reject);
      const winner = leading === 'GRANT' ? approve : decline;
      const loser = leading === 'GRANT' ? decline : approve;
      const terms = await winner.observe();
      expect(terms).toMatchObject({ organizationId, rfqId: id, amountMinor, unitPriceMinor });
      expect(await loser.observe()).toStrictEqual(terms);
      const requested = await approvalEvents(db, organizationId);
      expect(requested).toHaveLength(1);

      // Hold the real transaction after its outbox write until PostgreSQL sees the
      // second HTTP request waiting on the RFQ lock. Both observations are live.
      const deps = app.get<ApprovalDependencies>(APPROVAL_DEPENDENCIES);
      const enqueue = deps.enqueueAudit.bind(deps);
      const held = barrier();
      const audit = jest.spyOn(deps, 'enqueueAudit').mockImplementationOnce(async (tx, event) => {
        await enqueue(tx, event);
        held.arrive();
        await held.wait;
      });
      const first = winner
        .decide()
        .expect('Cache-Control', 'private, no-store')
        .expect(200, winner.receipt)
        .then((response) => response);
      await Promise.race([
        held.reached,
        first.then(() => {
          throw new Error('Decision returned before its audit write');
        }),
      ]);
      const responses = Promise.allSettled([first, loser.decide().expect(409)]);
      try {
        // Decision recovery takes the first shared RFQ/request lock before
        // the exclusive lock. pg_stat_activity may truncate the FOR SHARE
        // suffix; identify the blocked read by the two exact scoped joins.
        await waitForLockWaiter(
          api,
          /FROM purchase_order_approval_observation o JOIN rfq f ON f\.organization_id = o\.organization_id AND f\.id = o\.rfq_id JOIN purchase_order_approval_request r ON r\.organization_id = o\.organization_id/i,
        );
      } finally {
        held.release();
        await responses;
      }
      const [won, lost] = await responses;
      if (won.status === 'rejected') throw won.reason;
      if (lost.status === 'rejected') throw lost.reason;
      const conflict = lost.value;

      const committed = await approvalEvents(db, organizationId);
      expect(committed).toHaveLength(2);
      expect(committed[0]).toStrictEqual(requested[0]);
      expect(committed[1]).toMatchObject({
        eventName: 'PURCHASE_ORDER_APPROVAL_ACTION',
        partitionKey: id,
      });
      const decision = purchaseOrderApprovalDecisionPayloadSchema.parse(
        eventEnvelopeSchema.parse(committed[1]!.payload).payload,
      );
      expect(decision).toMatchObject({
        ...winner.receipt,
        action: 'DECIDED',
        organizationId,
        rfqId: id,
        actorId: winner.evidence.actor.userId,
        authorityOrganizationId: authority,
      });
      let snapshot: unknown;
      const checkState = async (): Promise<void> => {
        const stored = await checkOrder(
          db,
          organizationId,
          id,
          approvalId,
          leading === 'GRANT' ? terms : null,
          amountMinor,
        );
        await checkHistory(winner.receipt.decision, null, stored.rows[0]);
        if (snapshot) expect(stored).toStrictEqual(snapshot);
        else snapshot = stored;
        expect(
          await db.$queryRaw`
          SELECT step_order AS "stepOrder", authority_organization_id AS authority, step_role AS role,
            actor, decision, reason, request_id AS "requestId", correlation_id AS "correlationId"
          FROM purchase_order_approval_decision
          WHERE organization_id=${organizationId} AND rfq_id=${id} AND approval_id=${approvalId}`,
        ).toStrictEqual([
          {
            ...winner.evidence,
            requestId: decision.requestId,
            correlationId: decision.correlationId,
          },
        ]);
        expect(
          await runWithContext(
            { ...selector(authority), ...winner.evidence.actor, roles: [reviewerRole] },
            // Consume Prisma's lazy read before the reviewer's tenant scope ends.
            async () =>
              await db.idempotencyKey.findMany({
                where: {
                  organizationId: authority,
                  endpoint: 'POST /v1/purchase-order-approvals/{id}/decision',
                },
                select: { key: true, state: true, responseStatus: true, responseBody: true },
              }),
          ),
        ).toStrictEqual([
          {
            key: winner.decisionKey,
            state: 'COMPLETED',
            responseStatus: 200,
            responseBody: winner.receipt,
          },
        ]);
        expect(await approvalEvents(db, organizationId)).toStrictEqual(committed);
        expect((await h.admin(organizationId).rfq(id).expect(200)).body).toMatchObject({
          status: leading === 'GRANT' ? 'AWARDED' : 'EVALUATED',
          version: selection.expectedVersion + Number(leading === 'GRANT'),
        });
        expect(audit).toHaveBeenCalledTimes(1);
      };

      await checkState();
      if (leading === 'GRANT') {
        const protectedRow = /Code: `(?:23514|42501)`/;
        await expect(db.$executeRaw`
          UPDATE purchase_order SET amount_minor=amount_minor+1
          WHERE organization_id=${organizationId} AND rfq_id=${id} AND approval_request_id=${approvalId}
        `).rejects.toThrow(protectedRow);
        await expect(db.$executeRaw`
          UPDATE purchase_order_line l SET unit_price_minor=l.unit_price_minor+1
          FROM purchase_order po WHERE l.organization_id=${organizationId} AND l.purchase_order_id=po.id
            AND po.organization_id=l.organization_id AND po.rfq_id=${id} AND po.approval_request_id=${approvalId}
        `).rejects.toThrow(protectedRow);
      }
      await Promise.all([
        winner.decide().expect(200, winner.receipt),
        winner.decide().expect(200, winner.receipt),
      ]);
      await winner
        .recover()
        .expect('Cache-Control', 'private, no-store')
        .expect(200, winner.receipt);
      await winner
        .decide()
        .expect('Cache-Control', 'private, no-store')
        .expect(200, winner.receipt);
      const retry = await loser.decide().expect(409);
      const missing = await loser.recover().expect(404);
      await checkState();
      for (const body of [conflict.body, retry.body])
        expect(body).toMatchObject({ code: 'CONFLICT', details: [{ code: 'APPROVAL_STALE' }] });
      expect(missing.body.code).toBe('NOT_FOUND');
      const refusals = await approvalEvents(db, authority);
      expectDenials(refusals, authority, approvalId, loser.evidence.actor.userId, [
        'CONFLICT',
        'CONFLICT',
        'NOT_FOUND',
      ]);
      const failures = [conflict.body, retry.body, missing.body, refusals];
      expectNotDisclosed(failures, [
        organizationId,
        id,
        selection.quotationId,
        ...suppliers,
        'APPROVED',
        'REJECTED',
      ]);
      expectNotDisclosed(
        [failures, committed],
        [
          winner.decisionKey,
          loser.decisionKey,
          reject.reason,
          answer,
          label,
          unitPriceMinor,
          amountMinor,
        ],
      );
    } finally {
      jest.restoreAllMocks();
      try {
        await app?.close();
        await cleanup(suppliers);
      } finally {
        await users?.close();
        await h.close();
      }
    }
  },
);

it('leaves no decision or order for suspended, unavailable, self or stale final approval', async () => {
  const h = await startApprovalApi();
  const suppliers: string[] = [];
  let app: INestApplication | undefined;
  let users: Awaited<ReturnType<typeof signedUsers>> | undefined;
  try {
    const { api } = h;
    const evaluated = await evaluatedRfq(h, suppliers);
    const { organizationId, id, selection } = evaluated;
    const db = api.prisma.client;
    const { OIDC_ISSUER_URL: issuer, OIDC_AUDIENCE: audience } = api.app.get<ProcurementEnv>(ENV);
    users = await signedUsers(issuer, audience);
    const { token, verifier } = users;
    const authority = newOrganizationId();
    await activatePolicy(h, organizationId, [authority]);
    app = await isolated(api.app, { verifier });
    const buyer = client({ app }, token(organizationId, 'USR_SELECTOR', role));
    const { approvalId, checkHistory, amountMinor } = await requestRound(
      buyer,
      evaluated,
      suppliers[0]!,
      [authority],
    );
    const reviewer = signedReviewer({ app }, token, issuer, approvalId);
    const approver = reviewer(authority, 'USR_GRANT', 1, key(), grant);
    await approver.observe();
    const standing = jest.spyOn(
      app.get<SupplierStandingSource>(SUPPLIER_STANDING),
      'fetchStanding',
    );
    const asOf = (await h.clock.now(db)).toISOString();
    standing.mockResolvedValueOnce({
      organizationId: suppliers[0]!,
      goodsSupplyApprovedAt: asOf,
      contractingApprovedAt: null,
      asOf,
      suspensions: [{ suspensionId: 's1', suspendedAt: asOf, reinstatedAt: null }],
    });
    await approver.decide().expect(422);
    standing.mockRejectedValueOnce(new Error('offline'));
    await approver.decide().expect(503);
    jest
      .spyOn(api.get(RfqEvidenceClient), 'fetchChain')
      .mockRejectedValueOnce(new Error('offline'));
    await approver.decide().expect(503);
    // Exercise the command's own separation check even if the inbox hides this round.
    const command = app.get(ApprovalCommand);
    await expect(
      runWithContext(
        { ...selector(authority), issuer, subject: 'USR_SELECTOR', roles: [reviewerRole] },
        () =>
          command.execute(
            { organizationId, rfqId: id, id: approvalId, currentStepOrder: 1 },
            grant,
            idempotentRequest({ 'idempotency-key': key() }),
          ),
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Fault-inject a stale binding after the real locked read without editing sealed data.
    const deps = app.get<ApprovalDependencies>(APPROVAL_DEPENDENCIES);
    const prepare = deps.prepare.bind(deps);
    jest.spyOn(deps, 'prepare').mockImplementationOnce(async (scope) => {
      const prepared = await prepare(scope);
      return {
        ...prepared,
        async lockRoundAndVerify(tx) {
          const proof = await prepared.lockRoundAndVerify(tx);
          if (!proof) throw new Error('Expected verified round');
          return {
            ...proof,
            selection: { ...proof.selection, rfqVersion: proof.selection.rfqVersion + 1 },
          };
        },
      };
    });
    await approver.decide().expect(409);
    await checkHistory('PENDING', 1);
    expect(
      await db.$queryRaw`SELECT step_order FROM purchase_order_approval_decision
        WHERE organization_id=${organizationId} AND rfq_id=${id} AND approval_id=${approvalId}`,
    ).toHaveLength(0);
    await checkOrder(db, organizationId, id, approvalId, null, amountMinor);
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
      await users?.close();
      await h.close();
    }
  }
});
