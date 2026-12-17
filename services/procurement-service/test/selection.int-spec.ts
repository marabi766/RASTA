import { setTimeout as delay } from 'node:timers/promises';
import { quotationRevisedPayloadSchema, quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import request from 'supertest';
import { ulid } from 'ulid';
import { ProcurementAccess } from '../src/access/access';
import type { ProcurementEnv } from '../src/config/env';
import { EventPublisher } from '../src/events/publisher';
import { PolicyRepository } from '../src/policy/policy.repository';
import { PurchaseOrderPolicies } from '../src/policy/policy.service';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import { RfqEvidenceClient } from '../src/rfq/rfq-evidence.client';
import {
  type ApprovalRequestPreview,
  withBuyerApprovalRequestPreview,
  withBuyerApprovalTerms,
  withBuyerSelection,
} from '../src/purchase-order/selection-command';
import { OpeningMemberships } from '../src/rfq/opening-memberships.client';
import { rfqViewSchema } from '../src/rfq/dto';
import type { RfqKeyProvider } from '../src/rfq/key-provider';
import { RfqRepository } from '../src/rfq/rfq.repository';
import type { SupplierStandingSource } from '../src/rfq/supplier-standing.client';
import { ENV, RFQ_KEY_PROVIDER, SUPPLIER_STANDING } from '../src/tokens';
import { actor, bearer, client, key } from './api-helpers';
import { cleanup, databaseUrl, newOrganizationId, ownerDatabaseUrl } from './helpers';
import { HOUR, startRfqApi } from './rfq-helpers';

const winningAmount = '45035996273704965';

function activePolicy(organizationId: string, policyVersion: number) {
  const author = { userId: 'USR-AUTHOR', issuer: 'realm', subject: 'author' };
  const above = String(BigInt(winningAmount) + 1n);
  const step = {
    authorityOrganizationId: organizationId,
    role: 'ORGANIZATION_ADMIN',
    label: 'بررسی سفارش',
  };
  return {
    organizationId,
    workflowKey: WORKFLOW,
    id: 'POP_' + ulid(),
    policyVersion,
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
      { ...step, maxAmountMinor: winningAmount },
      { ...step, minAmountMinor: winningAmount },
      { ...step, minAmountMinor: above },
      { ...step, maxAmountMinor: above },
    ],
  };
}

it('binds only a distinct selector to complete locked evidence without issuing an order', async () => {
  databaseUrl();
  ownerDatabaseUrl();
  const suppliers: string[] = [];
  const audit = 'http://audit.test';
  const h = await startRfqApi({
    AUDIT_SERVICE_URL: audit,
    PROCUREMENT_RFQ_OPEN_FOUR_EYES: 'true',
    PROCUREMENT_COI_RULES: 'SELECTOR_NOT_EVALUATOR',
  });
  const originalFetch = globalThis.fetch;
  try {
    const { api, clock } = h;
    const now = await clock.now(api.prisma.client);
    const { organizationId, aggregation } = await h.readyAggregation(
      undefined,
      new Date(now.getTime() - 13 * HOUR),
    );
    const deadline = new Date(now.getTime() + 8000);
    const body = h.issueBody(aggregation, {
      quotationClosingAt: deadline.toISOString(),
      criteria: [
        {
          code: 'FIT',
          label: 'تناسب',
          scoringMethod: 'MANUAL_SCORE',
          weightBp: 10000,
          maxScore: 10,
        },
      ],
    });
    suppliers.push(...body.invitedSupplierOrganizationIds);
    const first = h.admin(organizationId, 'U1');
    const { id } = rfqViewSchema.parse(
      (await first.issueRfq(aggregation.id, body).expect(201)).body,
    );
    clock.set(null);
    for (const supplier of suppliers) {
      await request(api.app.getHttpServer())
        .put('/v1/rfqs/' + id + '/quotations/mine')
        .set('authorization', 'Bearer ' + actor(supplier, ['SUPPLIER']))
        .set('idempotency-key', key())
        .send({
          content: {
            unitPriceMinor: '1250000',
            answers: [{ criterionCode: 'FIT', answer: 'بله' }],
          },
        })
        .expect(200);
    }
    const submitted = (await h.events(organizationId, 'QUOTATION_SUBMITTED')).map((event) =>
      quotationSubmittedPayloadSchema.parse(event),
    );
    expect(submitted).toHaveLength(2);
    const { quotationId, supplierOrganizationId, previousReceipt } = submitted[0]!;
    const lowerId = submitted[1]!.quotationId;
    const unitPriceMinor = '9007199254740993';
    await request(api.app.getHttpServer())
      .put('/v1/rfqs/' + id + '/quotations/mine')
      .set('authorization', 'Bearer ' + actor(supplierOrganizationId, ['SUPPLIER']))
      .set('idempotency-key', key())
      .send({
        expectedRevision: 1,
        content: {
          unitPriceMinor,
          answers: [{ criterionCode: 'FIT', answer: 'بله' }],
        },
      })
      .expect(200);
    const revised = quotationRevisedPayloadSchema.parse(
      (await h.events(organizationId, 'QUOTATION_REVISED'))[0],
    );
    const { revision } = revised;
    expect(revised).toMatchObject({ revision: 2, quotationId });
    const links = [...submitted, revised].map((bid, index) => ({
      seq: index + 1,
      quotationId: bid.quotationId,
      revision: bid.revision,
      receivedAt: bid.receivedAt,
      contentCommitment: bid.contentCommitment,
      ciphertextSha256: bid.ciphertextSha256,
      previousReceipt: bid.previousReceipt,
      receipt: bid.receipt,
    }));
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).origin === h.supplier.url) return originalFetch(req);
      if (
        req.method !== 'GET' ||
        !req.headers.get('x-internal-token') ||
        req.url !== audit + '/v1/internal/rfq-evidence/' + id + '/chain'
      )
        throw new Error('Unexpected RFQ dependency');
      return Response.json({
        rfqId: id,
        genesis: previousReceipt,
        head: revised.receipt,
        links,
      });
    });
    // The database enforces the real quotation window independently of the test clock.
    while ((await clock.now(api.prisma.client)) < deadline) await delay(50);
    const closed = rfqViewSchema.parse((await first.closeRfq(id).expect(200)).body);
    const command = { expectedVersion: closed.version };
    const proposal = await first.openQuotations(id, command).expect(202);
    await h
      .admin(organizationId, 'U2')
      .openQuotations(id, { ...command, proposal: proposal.body })
      .expect(200);
    const roles = ['ORGANIZATION_ADMIN'];
    const asBuyer = (sub: string, rastaUserId: string) =>
      client(
        api,
        bearer({
          sub,
          rastaUserId,
          organizationId,
          organizationIds: [organizationId],
          roles,
          username: sub,
        }),
      );
    const evaluator = asBuyer('evaluator', 'U3');
    for (const bid of submitted) {
      await evaluator
        .recordEvaluation(id, {
          kind: 'QUALIFICATION',
          quotationId: bid.quotationId,
          qualified: true,
        })
        .expect(201);
      await evaluator
        .recordEvaluation(id, {
          kind: 'SCORE',
          quotationId: bid.quotationId,
          criterionCode: 'FIT',
          scoreScaled: bid.quotationId === quotationId ? 100 : 50,
        })
        .expect(201);
    }
    const recusedSubject = 'recused';
    const recused = asBuyer(recusedSubject, 'U4');
    await recused
      .recordEvaluation(id, { kind: 'RECUSAL', quotationId, reasonCode: 'OTHER' })
      .expect(201);
    const evaluated = rfqViewSchema.parse(
      (await evaluator.evaluate(id, { expectedVersion: closed.version + 1 }).expect(200)).body,
    );
    const env = api.app.get<ProcurementEnv>(ENV);
    const deps = {
      evidence: api.get(RfqEvidenceClient),
      publisher: api.get(EventPublisher),
      prisma: api.prisma,
      memberships: api.get(OpeningMemberships),
      standing: api.app.get<SupplierStandingSource>(SUPPLIER_STANDING),
      env,
      clock,
      repository: api.get(RfqRepository),
      access: api.get(ProcurementAccess),
      keys: api.app.get<RfqKeyProvider>(RFQ_KEY_PROVIDER),
    };
    const events = () => api.prisma.client.outboxMessage.count({ where: { organizationId } });
    const before = await events();
    const consumed = jest.fn();
    const select = (
      subject: string,
      options: {
        tenant?: string;
        roles?: string[];
        userId?: string;
        choice?: string;
        justification?: string;
      } = {},
    ) =>
      runWithContext(
        {
          requestId: key(),
          correlationId: key(),
          startedAt: 0,
          authType: 'USER',
          organizationId: options.tenant ?? organizationId,
          organizationIds: [options.tenant ?? organizationId],
          roles: options.roles ?? roles,
          userId: options.userId ?? 'U5',
          platformUserId: true,
          issuer: env.OIDC_ISSUER_URL,
          subject,
        },
        () =>
          withBuyerSelection(
            deps,
            id,
            {
              expectedVersion: evaluated.version,
              quotationId: options.choice ?? quotationId,
              justification: options.justification,
            },
            async (tx, binding) => {
              expect(tx).not.toBe(api.prisma.client);
              consumed(binding.quotationId);
              return binding;
            },
          ),
      );
    await expect(select('reader', { roles: ['PROCUREMENT_USER'] })).rejects.toMatchObject({
      status: 403,
    });
    await expect(select('foreign', { tenant: supplierOrganizationId })).rejects.toMatchObject({
      status: 404,
    });
    await expect(select('evaluator', { userId: 'U3' })).rejects.toMatchObject({
      status: 403,
      details: [{ code: 'CONFLICT_OF_INTEREST' }],
    });
    await expect(select(recusedSubject)).rejects.toMatchObject({
      status: 403,
      details: [
        { path: 'purchaseOrder', code: 'CONFLICT_OF_INTEREST', message: 'Conflict of interest' },
      ],
    });
    await expect(select('selector', { choice: lowerId })).rejects.toMatchObject({
      status: 422,
      details: [{ code: 'JUSTIFICATION_REQUIRED' }],
    });
    h.supplier.set(supplierOrganizationId, 'SUSPENDED');
    await expect(select('selector')).rejects.toMatchObject({
      status: 422,
      details: [{ code: 'WINNER_NOT_ELIGIBLE' }],
    });
    h.supplier.set(supplierOrganizationId, 'DOWN');
    await expect(select('selector')).rejects.toMatchObject({ status: 503 });
    expect(consumed).not.toHaveBeenCalled();
    h.supplier.set(supplierOrganizationId, 'ELIGIBLE');
    const justification = 'زمان تحویل کوتاه‌تر';
    await expect(select('selector', { choice: lowerId, justification })).resolves.toMatchObject({
      quotationId: lowerId,
      rank: 2,
      justification,
    });

    // Simulate a missing signed head only under the RFQ lock. Rejection rolls it back.
    const lockRfq = deps.repository.lockRfq.bind(deps.repository);
    jest.spyOn(deps.repository, 'lockRfq').mockImplementationOnce(async (tx, org, rfqId) => {
      const locked = await lockRfq(tx, org, rfqId);
      const endpoint = 'internal:rfq-scoring-head:v1:' + id;
      expect(
        await tx.idempotencyKey.updateMany({
          where: { organizationId, endpoint, key: quotationId },
          data: { endpoint: endpoint + ':missing' },
        }),
      ).toEqual({ count: 1 });
      return locked;
    });
    await expect(select('selector')).rejects.toThrow('Invalid scoring history');
    await expect(select('selector')).resolves.toMatchObject({
      organizationId,
      rfqId: id,
      quotationId,
      supplierOrganizationId,
      rank: 1,
      revision,
    });
    expect(consumed.mock.calls).toEqual([[lowerId], [quotationId]]);
    expect((await first.rfq(id).expect(200)).body).toMatchObject({
      status: 'EVALUATED',
      version: evaluated.version,
    });
    expect(await events()).toBe(before);

    const priced = jest.fn();
    const selector = (tenant = organizationId): RequestContext => ({
      requestId: key(),
      correlationId: key(),
      startedAt: 0,
      authType: 'USER',
      organizationId: tenant,
      organizationIds: [tenant],
      roles,
      userId: 'U5',
      platformUserId: true,
      issuer: env.OIDC_ISSUER_URL,
      subject: 'selector',
    });
    const price = () =>
      runWithContext(selector(), () =>
        withBuyerApprovalTerms(
          deps,
          id,
          { expectedVersion: evaluated.version, quotationId },
          async (tx, terms) => {
            priced();
            expect(tx).not.toBe(api.prisma.client);
            expect(Object.isFrozen(terms)).toBe(true);
            expect(terms).toMatchObject({
              organizationId,
              rfqId: id,
              quotationId,
              supplierOrganizationId,
              revision: 2,
              quantity: 5,
              unitPriceMinor,
              amountMinor: winningAmount,
            });
          },
        ),
      );
    const chain = jest.spyOn(deps.evidence, 'fetchChain');
    chain.mockResolvedValueOnce({
      rfqId: id,
      genesis: previousReceipt,
      head: submitted[1]!.receipt,
      links: links.slice(0, 2),
    });
    await expect(price()).rejects.toMatchObject({ status: 422 });
    chain.mockResolvedValueOnce({
      rfqId: id,
      genesis: previousReceipt,
      head: revised.receipt,
      links: [...links.slice(0, 2), { ...links[2]!, quotationId: lowerId }],
    });
    await expect(price()).rejects.toMatchObject({ status: 422 });
    expect(priced).not.toHaveBeenCalled();
    await expect(price()).resolves.toBeUndefined();
    expect(priced).toHaveBeenCalledTimes(1);
    const accesses = (await h.events(organizationId, 'QUOTATION_ACCESSED')).slice(-3);
    expect(accesses).toStrictEqual(
      ['INCONSISTENT', 'INCONSISTENT', 'READ'].map((outcome) => ({
        organizationId,
        rfqId: id,
        action: 'READ_BUYER_QUOTATIONS',
        outcome,
        accessedAt: expect.any(String),
      })),
    );
    expect(await events()).toBe(before + 3);

    const policyRepository = api.get(PolicyRepository);
    const policies = new PurchaseOrderPolicies(deps.access, { withinVersion: async () => 1 }, env);
    const initial = activePolicy(organizationId, 1);
    const replacement = activePolicy(organizationId, 2);
    await runWithContext(selector(), async () => {
      await api.prisma.client.purchaseOrderPolicy.create({ data: initial });
    });
    const inspect = jest.fn(async ({ terms, policy, steps }: ApprovalRequestPreview) => {
      expect(terms).toMatchObject({
        organizationId,
        rfqId: id,
        quotationId,
        supplierOrganizationId,
        revision: 2,
        quantity: 5,
        unitPriceMinor,
        amountMinor: winningAmount,
      });
      expect(policy).toMatchObject({ organizationId, policyId: replacement.id, policyVersion: 2 });
      expect(policy.steps).toHaveLength(4);
      expect(steps.map((step) => step.stepOrder)).toEqual([2, 4]);
      // A separate connection cannot replace the policy until inspection finishes.
      const slot = JSON.stringify([WORKFLOW, organizationId]);
      const [probe] = await api.prisma.client.$queryRaw<
        { acquired: boolean }[]
      >`SELECT pg_try_advisory_xact_lock(hashtextextended(${slot}, 0)) AS acquired`;
      expect(probe?.acquired).toBe(false);
    });
    const preview = (tenant = organizationId) =>
      runWithContext(selector(tenant), () =>
        withBuyerApprovalRequestPreview(
          { ...deps, policyRepository, policies },
          id,
          { expectedVersion: evaluated.version, quotationId },
          inspect,
        ),
      );
    await expect(preview(supplierOrganizationId)).rejects.toMatchObject({ status: 404 });
    expect(await events()).toBe(before + 3);

    // Commit a competing replacement after the winner is locked, before binding the policy.
    const lock = policyRepository.lock.bind(policyRepository);
    jest.spyOn(policyRepository, 'lock').mockImplementationOnce(async (tx, org, prior) => {
      await api.prisma.transaction(async (writer) => {
        await lock(writer, organizationId, null);
        const retired = await writer.purchaseOrderPolicy.updateMany({
          where: { organizationId, workflowKey: WORKFLOW, id: initial.id, active: true },
          data: { status: 'RETIRED', active: null, version: { increment: 1 } },
        });
        expect(retired.count).toBe(1);
        await writer.purchaseOrderPolicy.create({ data: replacement });
      });
      await lock(tx, org, prior);
    });
    await expect(preview()).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
    expect(inspect).not.toHaveBeenCalled();
    await expect(preview()).resolves.toBeUndefined();
    expect(inspect).toHaveBeenCalledTimes(1);

    // Only the two price accesses survive. No approval or order event or RFQ transition.
    expect(await events()).toBe(before + 5);
    expect((await h.events(organizationId, 'QUOTATION_ACCESSED')).slice(-2)).toStrictEqual(
      [0, 1].map(() => ({
        organizationId,
        rfqId: id,
        action: 'READ_BUYER_QUOTATIONS',
        outcome: 'READ',
        accessedAt: expect.any(String),
      })),
    );
    expect((await first.rfq(id).expect(200)).body).toMatchObject({
      status: 'EVALUATED',
      version: evaluated.version,
    });
  } finally {
    jest.restoreAllMocks();
    try {
      await cleanup(suppliers);
    } finally {
      await h.close();
    }
  }
});
