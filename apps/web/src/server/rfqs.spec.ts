/** @jest-environment node */
import { actingAccessToken } from '@/test/session-token';
import { fetchAggregations } from './aggregations';
import { fetchAggregation, fetchDemandAggregation } from './demands';
import { fetchRfq, fetchRfqs } from './rfqs';
import { rfqEnabled } from './rfq-capability';
import type { WebSession } from './session';
import { UnresolvedSessionOrganization } from './session-organization';
jest.mock('./rfq-capability', () => ({ rfqEnabled: jest.fn(() => true) }));
Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});
const session: WebSession = {
  subject: 'user',
  username: 'buyer',
  organizationId: 'ORG-A',
  accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER']),
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'refresh',
  csrfToken: 'csrf',
  issuedAt: 1900000000,
};
const rfq = {
  id: 'RFQ-1',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'P1',
  procurementNature: 'INQUIRY',
  closedAt: null,
  cancelledAt: null,
  criteria: [
    {
      code: 'QUALITY',
      label: 'کیفیت کالا',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE',
      maxScore: 10,
    },
  ],
  status: 'PUBLISHED',
  totalQuantity: 3,
  quotationClosingAt: '2026-12-20T08:00:00.000Z',
  issuedAt: '2026-12-16T08:00:00.000Z',
  quotations: [{ price: 'secret' }],
};
const aggregation = {
  id: 'AGG-1',
  organizationId: 'ORG-A',
  productId: 'P1',
  status: 'OPEN',
  totalQuantity: 3,
  demandCount: 1,
  extensionCount: 0,
  setting: { windowHours: 24, minQuantity: 3, shortfallPolicy: 'EXTEND', settingVersion: null },
  openedAt: '2026-12-19T08:00:00.000Z',
  closesAt: '2026-12-20T08:00:00.000Z',
  rfqId: null,
};
const original = global.fetch;
afterEach(() => {
  global.fetch = original;
});
function reply(body: unknown, status = 200): jest.Mock {
  const mock = jest.fn().mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );
  global.fetch = mock;
  return mock;
}
it('refuses direct RFQ reads before the gateway when disabled', async () => {
  jest
    .mocked(rfqEnabled)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(false);
  const gateway = reply(rfq);
  expect(await fetchRfq(session, rfq.id)).toEqual({ kind: 'FORBIDDEN' });
  expect(await fetchRfqs(session, 'BUYER')).toEqual({ kind: 'FORBIDDEN' });
  expect(await fetchRfqs(session, 'SUPPLIER')).toEqual({ kind: 'FORBIDDEN' });
  expect(gateway).not.toHaveBeenCalled();
});
it('requests buyer RFQs and discards quotation data', async () => {
  const request = reply({ items: [rfq], nextCursor: 'next' });
  const result = await fetchRfqs(session, 'BUYER', 'cursor');
  expect(String(request.mock.calls[0]?.[0])).toContain(
    '/v1/rfqs?side=BUYER&limit=20&cursor=cursor',
  );
  expect(result.kind).toBe('OK');
  expect(JSON.stringify(result)).not.toContain('secret');
});
it('rejects foreign buyer rows and mismatched detail', async () => {
  reply({ items: [{ ...rfq, organizationId: 'ORG-B' }], nextCursor: null });
  expect((await fetchRfqs(session, 'BUYER')).kind).toBe('MALFORMED');
  reply({ ...rfq, id: 'RFQ-2' });
  expect((await fetchRfq(session, 'RFQ-1', 'BUYER')).kind).toBe('NOT_FOUND');
});
it('uses the supplier endpoint and rejects an own-buyer row', async () => {
  const supplier = { ...session, accessToken: actingAccessToken('ORG-A', ['SUPPLIER']) };
  const request = reply({ items: [{ ...rfq, organizationId: 'ORG-B' }], nextCursor: null });
  expect((await fetchRfqs(supplier, 'SUPPLIER')).kind).toBe('OK');
  expect(String(request.mock.calls[0]?.[0])).toContain('side=SUPPLIER');
  reply({ items: [rfq], nextCursor: null });
  expect((await fetchRfqs(supplier, 'SUPPLIER')).kind).toBe('MALFORMED');
});
it('keeps only published requirements from an authorized invitation with generated IDs', async () => {
  const supplier = { ...session, accessToken: actingAccessToken('ORG-A', ['SUPPLIER']) };
  const invitation = {
    ...rfq,
    id: 'RFQ_01JABCDEFGHJKMNPQRSTVWXYZ2',
    organizationId: 'ORG_01JABCDEFGHJKMNPQRSTVWXYZ1',
    aggregationId: 'AGG_01JABCDEFGHJKMNPQRSTVWXYZ3',
    criteria: [{ ...rfq.criteria[0], answer: 'private-answer' }],
    sealedQuotation: { ciphertext: 'private-ciphertext', amountRial: '987654321' },
    quotationCount: 2,
  };
  reply({ items: [invitation], nextCursor: null });
  const list = await fetchRfqs(supplier, 'SUPPLIER');
  reply(invitation);
  const detail = await fetchRfq(supplier, invitation.id, 'SUPPLIER');
  const published = {
    id: invitation.id,
    organizationId: invitation.organizationId,
    aggregationId: invitation.aggregationId,
    productId: rfq.productId,
    status: rfq.status,
    totalQuantity: rfq.totalQuantity,
    quotationClosingAt: rfq.quotationClosingAt,
    issuedAt: rfq.issuedAt,
    buyerFields: false,
  };
  expect(list).toStrictEqual({ kind: 'OK', data: { items: [published], nextCursor: null } });
  expect(detail).toStrictEqual({
    kind: 'OK',
    data: {
      ...published,
      procurementNature: rfq.procurementNature,
      criteria: rfq.criteria,
      closedAt: null,
      cancelledAt: null,
    },
  });
});
it('rejects foreign aggregation pages and missing cursors', async () => {
  reply({ items: [{ ...aggregation, organizationId: 'ORG-B' }], nextCursor: null });
  expect((await fetchAggregations(session)).kind).toBe('MALFORMED');
  reply({ items: [aggregation] });
  expect((await fetchAggregations(session)).kind).toBe('MALFORMED');
});
it('distinguishes refusals, missing resources and service errors', async () => {
  reply({}, 403);
  expect((await fetchAggregations(session)).kind).toBe('FORBIDDEN');
  reply({}, 404);
  expect((await fetchAggregations(session)).kind).toBe('NOT_FOUND');
  reply({}, 503);
  expect((await fetchAggregations(session)).kind).toBe('UNAVAILABLE');
  reply({}, 404);
  expect((await fetchRfq(session, 'RFQ-1', 'BUYER')).kind).toBe('NOT_FOUND');
  reply({}, 503);
  expect((await fetchRfqs(session, 'BUYER')).kind).toBe('UNAVAILABLE');
});

it('fails closed on inconsistent criteria or missing lifecycle timestamps', async () => {
  for (const fields of [
    { closedAt: undefined },
    { cancelledAt: 'bad' },
    { criteria: [{ ...rfq.criteria[0], weightBp: 9999 }] },
    { criteria: [{ ...rfq.criteria[0], scoringMethod: 'PASS_FAIL' }] },
    { criteria: [0, 1].map(() => ({ ...rfq.criteria[0], weightBp: 5000 })) },
    { totalQuantity: 2147483648 },
  ]) {
    reply({ ...rfq, ...fields });
    expect((await fetchRfq(session, rfq.id)).kind).toBe('MALFORMED');
  }
});

it('never sends a discovery request without an acting organization', async () => {
  const empty = { ...session, organizationId: null, accessToken: actingAccessToken(null) };
  const request = reply({});
  expect(await fetchRfqs(empty, 'SUPPLIER')).toEqual({ kind: 'NOT_FOUND' });
  expect(await fetchRfq(empty, rfq.id)).toEqual({ kind: 'NOT_FOUND' });
  expect(await fetchAggregations(empty)).toEqual({ kind: 'NOT_FOUND' });
  expect(await fetchDemandAggregation(empty, rfq)).toEqual({ kind: 'NOT_FOUND' });
  expect(request).not.toHaveBeenCalled();
});

it('refuses all reads when the refreshed token has lost access to the pinned organization', async () => {
  const lost = { ...session, accessToken: actingAccessToken('ORG-B', ['SUPPLIER']) };
  const request = reply(rfq);
  await expect(fetchRfqs(lost, 'SUPPLIER')).rejects.toThrow(UnresolvedSessionOrganization);
  await expect(fetchRfq(lost, rfq.id)).rejects.toThrow(UnresolvedSessionOrganization);
  await expect(fetchAggregations(lost)).rejects.toThrow(UnresolvedSessionOrganization);
  await expect(fetchDemandAggregation(lost, rfq)).rejects.toThrow(UnresolvedSessionOrganization);
  expect(request).not.toHaveBeenCalled();
});

it.each(['.', '..', 'RFQ-1/../RFQ-2', 'AGG-1', 'aggregations'])(
  'does not forward invalid RFQ target %s to the gateway',
  async (id) => {
    const request = reply(rfq);
    expect(await fetchRfq(session, id)).toEqual({ kind: 'NOT_FOUND' });
    expect(request).not.toHaveBeenCalled();
  },
);

it.each(['.', '..', 'AGG-1%2Fother', 'RFQ-1'])(
  'does not forward invalid window target %s to the gateway',
  async (aggregationId) => {
    const request = reply(aggregation);
    expect(await fetchAggregation(session, aggregationId)).toEqual({ kind: 'NOT_FOUND' });
    expect(await fetchDemandAggregation(session, { ...rfq, aggregationId })).toEqual({
      kind: 'NOT_FOUND',
    });
    expect(request).not.toHaveBeenCalled();
  },
);

it('rejects mixed pages without returning a partial list or cursor', async () => {
  const foreign = { id: 'RFQ-2', organizationId: 'ORG-B' };
  reply({ items: [rfq, { ...rfq, ...foreign }], nextCursor: 'private' });
  expect(await fetchRfqs(session, 'BUYER')).toEqual({
    kind: 'MALFORMED',
    correlationId: expect.any(String),
  });
  reply({
    items: [aggregation, { ...aggregation, id: 'AGG-2', organizationId: 'ORG-B' }],
    nextCursor: 'private',
  });
  expect(await fetchAggregations(session)).toEqual({
    kind: 'MALFORMED',
    correlationId: expect.any(String),
  });
});

it('rejects invalid outbound links in otherwise authorized records', async () => {
  for (const fields of [{ id: 'aggregations' }, { aggregationId: '..' }]) {
    reply({ items: [{ ...rfq, ...fields }], nextCursor: null });
    expect((await fetchRfqs(session, 'BUYER')).kind).toBe('MALFORMED');
  }
  reply({ ...rfq, aggregationId: 'RFQ-2' });
  expect((await fetchRfq(session, rfq.id)).kind).toBe('MALFORMED');
  reply({ items: [{ ...aggregation, id: '..' }], nextCursor: null });
  expect((await fetchAggregations(session)).kind).toBe('MALFORMED');
});
