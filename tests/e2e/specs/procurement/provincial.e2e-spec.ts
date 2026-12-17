import { randomUUID } from 'node:crypto';

import { errorCode, expect, idempotencyKey, test } from '../../src/api';

const demands = '/v1/demand-requests';
const dayMs = 24 * 60 * 60 * 1000;

test('grouped demand is replay-safe, tenant scoped and cannot issue an RFQ early', async ({
  tenantA,
  tenantB,
}) => {
  // Seed through the ordinary command, including its outbox and audit trail.
  const productId = 'PRD_' + randomUUID().replaceAll('-', '').slice(0, 26).toUpperCase();
  const first = { idempotencyKey: idempotencyKey('first'), body: { productId, quantity: 2 } };
  const created = await tenantA.post(demands, first);
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({
    productId,
    id: expect.any(String),
    aggregationId: expect.any(String),
  });
  const { id, aggregationId } = created.body as { id: string; aggregationId: string };
  const replay = await tenantA.post(demands, first);
  expect(replay.status).toBe(201);
  expect(replay.body).toMatchObject({ id, aggregationId });

  const second = await tenantA.post(demands, {
    idempotencyKey: idempotencyKey('second'),
    body: { productId, quantity: 3 },
  });
  expect(second.status).toBe(201);
  expect(second.body).toMatchObject({ aggregationId, id: expect.any(String) });
  expect((second.body as { id: string }).id).not.toBe(id);
  const path = `/v1/aggregations/${aggregationId}`;
  const group = await tenantA.get(path);
  expect(group.status).toBe(200);
  expect(group.body).toMatchObject({
    productId,
    status: 'OPEN',
    demandCount: 2,
    totalQuantity: 5,
    version: expect.any(Number),
    rfqId: null,
  });
  for (const resource of [`${demands}/${id}`, path]) {
    const foreign = await tenantB.get(resource);
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(foreign.body)).not.toContain(productId);
  }

  const issue = await tenantA.post(`${path}/rfq`, {
    idempotencyKey: idempotencyKey('issue'),
    body: {
      expectedVersion: (group.body as { version: number }).version,
      procurementNature: 'INQUIRY',
      quotationClosingAt: new Date(Date.now() + dayMs).toISOString(),
      criteria: [
        {
          code: 'quality',
          label: 'کیفیت',
          weightBp: 10000,
          scoringMethod: 'PASS_FAIL',
          maxScore: 1,
        },
      ],
      invitedSupplierOrganizationIds: ['ORG-DEH-0002'],
    },
  });
  expect(issue.status).toBe(422);
  expect(issue.body).toMatchObject({ details: [{ code: 'AGGREGATION_NOT_READY' }] });
  expect((await tenantA.get(path)).body).toMatchObject({ rfqId: null, status: 'OPEN' });
});

test('the RFQ list requires authentication and the requested side’s role', async ({
  tenantA,
  anonymous,
  auditor,
}) => {
  const buyer = '/v1/rfqs?side=BUYER';
  expect((await anonymous.get(buyer)).status).toBe(401);
  expect((await tenantA.get(buyer)).status).toBe(200);
  expect((await auditor.get(buyer)).status).toBe(403);
  expect((await tenantA.get('/v1/rfqs?side=SUPPLIER')).status).toBe(403);
});

test('the provincial gateway denies disabled services to an authenticated buyer', async ({
  tenantA,
}) => {
  for (const prefix of [
    'contracts',
    'projects',
    'tenders',
    'drivers',
    'usage-records',
    'maintenance-requests',
    'kpis',
  ]) {
    const response = await tenantA.get('/v1/' + prefix);
    expect(response.status, prefix).toBe(403);
    expect(errorCode(response.body), prefix).toBe('FORBIDDEN');
  }
});
