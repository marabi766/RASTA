import { setTimeout as delay } from 'node:timers/promises';
import { quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { runWithContext } from '@rasta/nest-common';
import request from 'supertest';
import { ProcurementAccess } from '../src/access/access';
import type { ProcurementEnv } from '../src/config/env';
import { bindSelection } from '../src/purchase-order/selection';
import { rfqViewSchema } from '../src/rfq/dto';
import type { RfqKeyProvider } from '../src/rfq/key-provider';
import { RfqRepository } from '../src/rfq/rfq.repository';
import { ENV, RFQ_KEY_PROVIDER } from '../src/tokens';
import { actor, bearer, client, key } from './api-helpers';
import { cleanup, databaseUrl, ownerDatabaseUrl } from './helpers';
import { HOUR, startRfqApi } from './rfq-helpers';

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
    const supplierOrganizationId = body.invitedSupplierOrganizationIds[0]!;
    await request(api.app.getHttpServer())
      .put('/v1/rfqs/' + id + '/quotations/mine')
      .set('authorization', 'Bearer ' + actor(supplierOrganizationId, ['SUPPLIER']))
      .set('idempotency-key', key())
      .send({
        content: { unitPriceMinor: '1250000', answers: [{ criterionCode: 'FIT', answer: 'بله' }] },
      })
      .expect(200);
    const [submitted] = await h.events(organizationId, 'QUOTATION_SUBMITTED');
    const {
      quotationId,
      revision,
      receivedAt,
      contentCommitment,
      ciphertextSha256,
      previousReceipt,
      receipt,
    } = quotationSubmittedPayloadSchema.parse(submitted);
    const link = {
      seq: 1,
      quotationId,
      revision,
      receivedAt,
      contentCommitment,
      ciphertextSha256,
      previousReceipt,
      receipt,
    };
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      if (new URL(req.url).origin === h.supplier.url) return originalFetch(req);
      if (
        req.method !== 'GET' ||
        !req.headers.get('x-internal-token') ||
        req.url !== audit + '/v1/internal/rfq-evidence/' + id + '/chain'
      )
        throw new Error('Unexpected RFQ dependency');
      return Response.json({ rfqId: id, genesis: previousReceipt, head: receipt, links: [link] });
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
    const evaluator = h.admin(organizationId, 'U3');
    await evaluator
      .recordEvaluation(id, { kind: 'QUALIFICATION', quotationId, qualified: true })
      .expect(201);
    await evaluator
      .recordEvaluation(id, { kind: 'SCORE', quotationId, criterionCode: 'FIT', scoreScaled: 100 })
      .expect(201);
    const roles = ['ORGANIZATION_ADMIN'];
    const recusedSubject = 'recused';
    const recused = client(
      api,
      bearer({
        sub: recusedSubject,
        rastaUserId: 'U4',
        organizationId,
        organizationIds: [organizationId],
        roles,
        username: 'recused',
      }),
    );
    await recused
      .recordEvaluation(id, { kind: 'RECUSAL', quotationId, reasonCode: 'OTHER' })
      .expect(201);
    const evaluated = rfqViewSchema.parse(
      (await evaluator.evaluate(id, { expectedVersion: closed.version + 1 }).expect(200)).body,
    );
    const env = api.app.get<ProcurementEnv>(ENV);
    const deps = {
      env,
      clock,
      repository: api.get(RfqRepository),
      access: api.get(ProcurementAccess),
      keys: api.app.get<RfqKeyProvider>(RFQ_KEY_PROVIDER),
    };
    const events = () => api.prisma.client.outboxMessage.count({ where: { organizationId } });
    const before = await events();
    const select = (subject: string, incomplete = false) =>
      runWithContext(
        {
          requestId: key(),
          correlationId: key(),
          startedAt: 0,
          authType: 'USER',
          organizationId,
          organizationIds: [organizationId],
          roles,
          userId: 'U5',
          platformUserId: true,
          issuer: env.OIDC_ISSUER_URL,
          subject,
        },
        () =>
          api.prisma.transaction(async (tx) => {
            if (incomplete) {
              // Simulate a missing signed head only in this synthetic transaction. Rejection rolls it back.
              const endpoint = 'internal:rfq-scoring-head:v1:' + id;
              expect(
                await tx.idempotencyKey.updateMany({
                  where: { organizationId, endpoint, key: quotationId },
                  data: { endpoint: endpoint + ':missing' },
                }),
              ).toEqual({ count: 1 });
            }
            const live = {
              asOf: (await clock.now(tx)).toISOString(),
              memberships: [{ organizationId, roles }],
            };
            return bindSelection(
              tx,
              deps,
              id,
              { live },
              { expectedVersion: evaluated.version, quotationId },
            );
          }),
      );
    await expect(select(recusedSubject)).rejects.toMatchObject({
      status: 403,
      details: [
        { path: 'purchaseOrder', code: 'CONFLICT_OF_INTEREST', message: 'Conflict of interest' },
      ],
    });
    await expect(select('selector', true)).rejects.toThrow('Invalid scoring history');
    await expect(select('selector')).resolves.toMatchObject({
      organizationId,
      rfqId: id,
      quotationId,
      supplierOrganizationId,
      rank: 1,
      revision,
    });
    expect((await first.rfq(id).expect(200)).body).toMatchObject({
      status: 'EVALUATED',
      version: evaluated.version,
    });
    expect(await events()).toBe(before);
  } finally {
    jest.restoreAllMocks();
    try {
      await cleanup(suppliers);
    } finally {
      await h.close();
    }
  }
});
