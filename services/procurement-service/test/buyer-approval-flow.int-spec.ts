import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import {
  eventEnvelopeSchema,
  purchaseOrderApprovalActionPayloadSchema,
  quotationRevisedPayloadSchema,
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
import { PolicyHierarchy } from '../src/policy/policy-hierarchy.client';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../src/prisma/prisma.service';
import {
  buyerApprovalProvider,
  createStatusRefusalAudit,
} from '../src/purchase-order/buyer-approval.providers';
import { PurchaseOrderController } from '../src/purchase-order/purchase-order.controller';
import { rfqViewSchema } from '../src/rfq/dto';
import { RfqEvidenceClient } from '../src/rfq/rfq-evidence.client';
import { useProcurementBodyParser } from '../src/shared/body-parser';
import { actor, buyer, client, key } from './api-helpers';
import { cleanup, newOrganizationId } from './helpers';
import { HOUR, startRfqApi, type RfqHarness } from './rfq-helpers';

const unitPriceMinor = '9007199254740993';
const answer = 'پاسخ محرمانه';
const previousPrice = '9007199254741193';
const previousAnswer = 'پاسخ اولیه';
const rivalPrice = '9007199254740893';
const rivalAnswer = 'پاسخ رقیب';
const confidential = [
  unitPriceMinor,
  answer,
  previousPrice,
  previousAnswer,
  rivalPrice,
  rivalAnswer,
];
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
    controllers: [PurchaseOrderController],
    providers: [
      AllExceptionsFilter,
      ...[...buyerApprovalProvider.inject, AUTH_OPTIONS].map((provide) => ({
        provide,
        useValue: source.get<unknown>(provide),
      })),
      buyerApprovalProvider,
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
  expect(suppliers).toHaveLength(2);
  const submit = (token: string, price: string, text: string, expectedRevision?: number) =>
    request(api.app.getHttpServer())
      .put('/v1/rfqs/' + id + '/quotations/mine')
      .set('authorization', 'Bearer ' + token)
      .set('idempotency-key', key())
      .send({
        expectedRevision,
        content: { unitPriceMinor: price, answers: [{ criterionCode: 'FIT', answer: text }] },
      })
      .expect(200);
  const winner = actor(suppliers[1]!, ['SUPPLIER']);
  await submit(actor(suppliers[0]!, ['SUPPLIER']), rivalPrice, rivalAnswer);
  await submit(winner, previousPrice, previousAnswer);
  const submitted = (await h.events(organizationId, 'QUOTATION_SUBMITTED')).map((event) =>
    quotationSubmittedPayloadSchema.parse(event),
  );
  expect(submitted).toMatchObject(
    suppliers.map((supplierOrganizationId) => ({ supplierOrganizationId, revision: 1 })),
  );
  const rival = submitted[0]!;
  const original = submitted[1]!;
  await submit(winner, unitPriceMinor, answer, original.revision);
  const revised = quotationRevisedPayloadSchema.parse(
    (await h.events(organizationId, 'QUOTATION_REVISED'))[0],
  );
  expect(revised).toMatchObject({
    quotationId: original.quotationId,
    supplierOrganizationId: original.supplierOrganizationId,
    revision: 2,
  });
  jest.spyOn(api.get(RfqEvidenceClient), 'fetchChain').mockResolvedValue({
    rfqId: id,
    genesis: rival.previousReceipt,
    head: revised.receipt,
    links: [...submitted, revised].map((bid, index) => ({
      seq: index + 1,
      quotationId: bid.quotationId,
      revision: bid.revision,
      receivedAt: bid.receivedAt,
      contentCommitment: bid.contentCommitment,
      ciphertextSha256: bid.ciphertextSha256,
      previousReceipt: bid.previousReceipt,
      receipt: bid.receipt,
    })),
  });

  // PostgreSQL independently enforces the closing time.
  while ((await clock.now(api.prisma.client)) < deadline) await delay(50);
  const closed = rfqViewSchema.parse((await first.closeRfq(id).expect(200)).body);
  const proposal = await first.openQuotations(id, { expectedVersion: closed.version }).expect(202);
  const confirmation = { expectedVersion: closed.version, proposal: proposal.body };
  const self = await first.openQuotations(id, confirmation).expect(403);
  const sealed = await first
    .quotations(id)
    .expect('Cache-Control', 'private, no-store')
    .expect(200);
  expect(sealed.body).toStrictEqual({
    rfqId: id,
    opened: false,
    count: 2,
    items: [{ receivedAt: expect.any(String) }, { receivedAt: expect.any(String) }],
  });
  expectNotDisclosed(
    [proposal.body, self.body, sealed.body],
    [...suppliers, original.quotationId, rival.quotationId, ...confidential],
  );
  await h
    .admin(organizationId, 'U2')
    .openQuotations(id, confirmation)
    .expect(200, {
      rfqId: id,
      status: 'EVALUATING',
      version: closed.version + 1,
    });
  const evaluatorToken = actor(organizationId, [role], { rastaUserId: 'U3' });
  const evaluator = client(api, evaluatorToken);
  for (const { quotationId } of submitted) {
    await evaluator
      .recordEvaluation(id, { kind: 'QUALIFICATION', quotationId, qualified: true })
      .expect(201);
    await evaluator
      .recordEvaluation(id, {
        kind: 'SCORE',
        quotationId,
        criterionCode: 'FIT',
        scoreScaled: quotationId === revised.quotationId ? 100 : 50,
      })
      .expect(201);
  }
  const evaluated = rfqViewSchema.parse(
    (await evaluator.evaluate(id, { expectedVersion: closed.version + 1 }).expect(200)).body,
  );
  await evaluator
    .evaluation(id)
    .expect('Cache-Control', 'private, no-store')
    .expect(200, {
      rfqId: id,
      ready: true,
      readinessBlockedBy: null,
      ownScoring: [],
      rows: [
        { quotationId: revised.quotationId, totalScaled: '1000000', rank: 1, tied: false },
        { quotationId: rival.quotationId, totalScaled: '500000', rank: 2, tied: false },
      ],
    });
  return {
    organizationId,
    id,
    original,
    rival,
    evaluatorToken,
    rfqQuantity: evaluated.totalQuantity,
    selection: {
      quotationId: revised.quotationId,
      expectedRevision: revised.revision,
      expectedVersion: evaluated.version,
    },
  };
}

async function activatePolicy({ api }: RfqHarness, organizationId: string): Promise<void> {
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
            authorityOrganizationId: organizationId,
            role,
            label,
          },
        ],
      },
    });
  });
}

it('sequences status refusal evidence only on the caller stream without the lookup ID', async () => {
  const caller = selector(newOrganizationId());
  const rfqId = 'RFQ_' + ulid();
  const allocate = jest.fn().mockResolvedValue([{ allocated: 1n }]);
  const create = jest
    .fn<Promise<void>, [{ data: { payload: unknown } }]>()
    .mockResolvedValue(undefined);
  const tx = {
    $queryRawUnsafe: allocate,
    outboxMessage: { create },
  } as unknown as ExtendedPrismaClient;
  const audit = createStatusRefusalAudit(
    { transaction: (write) => write(tx) },
    { now: async () => new Date() },
    { SERVICE_VERSION: '1.0.0' },
  );
  await runWithContext(caller, () => audit({ ...caller, rfqId, code: 'NOT_FOUND' }));
  expect(allocate).toHaveBeenCalledWith(
    expect.any(String),
    'rasta.procurement.v1',
    caller.organizationId,
  );
  expect(create).toHaveBeenCalledTimes(1);
  const envelope = eventEnvelopeSchema.parse(create.mock.calls[0]?.[0].data.payload);
  expect(envelope.payload).toStrictEqual({
    action: 'STATUS',
    organizationId: caller.organizationId,
    actorId: caller.userId,
    refusalCode: 'NOT_FOUND',
    requestId: caller.requestId,
    correlationId: caller.correlationId,
  });
  expectNotDisclosed(envelope, [rfqId, caller.subject]);
});

it('binds status refusal evidence to the caller and fails closed on write errors', async () => {
  const caller = selector(newOrganizationId());
  const attempt = { ...caller, rfqId: 'RFQ_' + ulid(), code: 'NOT_FOUND' as const };
  const transaction = jest.fn().mockRejectedValue(new Error('private database details'));
  const audit = createStatusRefusalAudit(
    { transaction },
    { now: jest.fn() },
    { SERVICE_VERSION: '1.0.0' },
  );
  const failure = {
    status: 500,
    message: 'Could not audit purchase order approval status refusal',
  };
  await runWithContext(caller, async () => {
    for (const change of [
      { organizationId: newOrganizationId() },
      { userId: 'OTHER' },
      { requestId: randomUUID() },
      { correlationId: randomUUID() },
    ]) {
      await expect(audit({ ...attempt, ...change })).rejects.toMatchObject(failure);
    }
    expect(transaction).not.toHaveBeenCalled();
    await expect(audit(attempt)).rejects.toMatchObject(failure);
    expect(transaction).toHaveBeenCalledTimes(1);
  });
});

it('binds one private pending approval to the selected final revision across HTTP retries without issuing a PO', async () => {
  const h = await startRfqApi({
    AUDIT_SERVICE_URL: 'http://audit.test',
    PROCUREMENT_RFQ_OPEN_FOUR_EYES: 'true',
    PROCUREMENT_COI_RULES: 'SELECTOR_NOT_EVALUATOR',
  });
  const suppliers: string[] = [];
  let app: INestApplication | undefined;
  try {
    const { api } = h;
    const { organizationId, id, selection, rfqQuantity, original, rival, evaluatorToken } =
      await evaluatedRfq(h, suppliers);
    const amountMinor = (BigInt(unitPriceMinor) * BigInt(rfqQuantity)).toString();
    await activatePolicy(h, organizationId);
    const path = '/v1/rfqs/' + id + '/purchase-order';
    const receipt = path + '/receipt';
    const status = path + '-approvals';
    const requestKey = key();
    await h.admin(organizationId).post(path, selection, requestKey).expect(404);

    app = await isolated(api.app);
    const requester = client(
      { app },
      actor(organizationId, [role], { rastaUserId: 'USR_SELECTOR' }),
    );
    await request(app.getHttpServer()).post(path).send(selection).expect(401);
    const forbidden = await client({ app }, buyer(organizationId))
      .post(path, selection)
      .expect(403);
    const conflicted = await client({ app }, evaluatorToken).post(path, selection).expect(403);
    expect(conflicted.body).toMatchObject({ details: [{ code: 'CONFLICT_OF_INTEREST' }] });
    // A fresh key must reject the obsolete bid itself, independently of replay protection.
    const superseded = { ...selection, expectedRevision: original.revision };
    const stale = await requester.post(path, superseded, key()).expect(409);
    expect(stale.body).toMatchObject({
      code: 'CONFLICT',
      details: [{ code: 'PURCHASE_ORDER_INPUT_CHANGED' }],
    });
    await requester.get(status).expect(200, { items: [] });
    const accepted = await requester
      .post(path, selection, requestKey)
      .expect(202)
      .expect('Cache-Control', 'private, no-store');
    expect(accepted.body).toStrictEqual({
      approvalId: expect.stringMatching(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
    });
    const { approvalId } = accepted.body as { approvalId: string };
    await requester.post(path, selection, requestKey).expect(202, { approvalId });
    const wrongReceipt = await requester.post(receipt, superseded, requestKey).expect(404);
    const alternative = {
      expectedVersion: selection.expectedVersion,
      quotationId: rival.quotationId,
      expectedRevision: rival.revision,
      justification: 'قیمت پیشنهادی کمتر',
    };
    const switched = await requester.post(path, alternative, requestKey).expect(409);
    const competing = await requester.post(path, alternative, key()).expect(409);
    expect(competing.body).toMatchObject({
      code: 'CONFLICT',
      details: [{ code: 'APPROVAL_STALE' }],
    });
    expectNotDisclosed(
      [forbidden, conflicted, stale, wrongReceipt, switched, competing].map((r) => r.body),
      [
        approvalId,
        ...suppliers,
        ...confidential,
        amountMinor,
        alternative.justification,
        requestKey,
      ],
    );
    await requester
      .post(receipt, selection, requestKey)
      .expect(200, { approvalId })
      .expect('Cache-Control', 'private, no-store');
    await requester
      .post(path, { ...selection, expectedRevision: selection.expectedRevision + 1 }, requestKey)
      .expect(409);
    await requester.post(receipt, selection, key()).expect(404);
    await client({ app }, actor(organizationId, [role]))
      .post(receipt, selection, requestKey)
      .expect(404);
    await requester
      .get(status)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        items: [
          {
            status: 'PENDING',
            currentStepOrder: 1,
            steps: [{ stepOrder: 1, authorityOrganizationId: organizationId, role, label }],
          },
        ],
      });

    const foreign = h.org();
    const outsider = client({ app }, actor(foreign, [role], { rastaUserId: 'USR_FOREIGN' }));
    const denied = [
      await outsider.post(path, selection, requestKey).expect(404),
      await outsider.post(receipt, selection, requestKey).expect(404),
      await outsider.get(status).expect(404),
    ];
    const db = api.prisma.client;
    const requests = (tenant: string) => db.$queryRaw`
      SELECT id, status, quotation_id, terms
      FROM purchase_order_approval_request
      WHERE organization_id=${tenant} AND rfq_id=${id}`;
    expect(await requests(organizationId)).toStrictEqual([
      {
        id: approvalId,
        status: 'PENDING',
        quotation_id: selection.quotationId,
        terms: expect.objectContaining({
          organizationId,
          rfqId: id,
          rfqVersion: selection.expectedVersion,
          quotationId: selection.quotationId,
          supplierOrganizationId: original.supplierOrganizationId,
          revision: selection.expectedRevision,
          quantity: rfqQuantity,
          rank: 1,
          tied: false,
          unitPriceMinor,
          amountMinor,
        }),
      },
    ]);
    expect(await requests(foreign)).toStrictEqual([]);
    const rfq = await h.admin(organizationId).rfq(id).expect(200);
    expect(rfq.body).toMatchObject({ status: 'EVALUATED', version: selection.expectedVersion });

    const events = (tenant: string) =>
      db.outboxMessage.findMany({
        where: { organizationId: tenant, eventName: { startsWith: 'PURCHASE_ORDER_' } },
        select: { eventName: true, partitionKey: true, payload: true },
      });
    const actions = await events(organizationId);
    expect(actions).toMatchObject([
      { eventName: 'PURCHASE_ORDER_APPROVAL_ACTION', partitionKey: id },
    ]);
    const audit = purchaseOrderApprovalActionPayloadSchema.parse(
      eventEnvelopeSchema.parse(actions[0]!.payload).payload,
    );
    expect(audit).toMatchObject({
      action: 'REQUESTED',
      approvalId,
      organizationId,
      rfqId: id,
      actorId: 'USR_SELECTOR',
    });
    expectNotDisclosed(actions, [...suppliers, ...confidential, amountMinor, requestKey]);
    const refusals = await events(foreign);
    expect(refusals).toMatchObject([
      { eventName: 'PURCHASE_ORDER_APPROVAL_DENIED', partitionKey: foreign },
    ]);
    expect(eventEnvelopeSchema.parse(refusals[0]!.payload).payload).toStrictEqual({
      action: 'STATUS',
      organizationId: foreign,
      actorId: 'USR_FOREIGN',
      refusalCode: 'NOT_FOUND',
      requestId: expect.any(String),
      correlationId: expect.any(String),
    });
    expectNotDisclosed(
      [refusals, ...denied.map((r) => r.body)],
      [
        organizationId,
        selection.quotationId,
        rival.quotationId,
        approvalId,
        ...suppliers,
        ...confidential,
        amountMinor,
        label,
        'USR_SELECTOR',
        requestKey,
      ],
    );
    expectNotDisclosed(refusals, [id]);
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
