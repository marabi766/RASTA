/** @jest-environment node */
import { actingAccessToken } from '@/test/session-token';
import { fetchAggregations } from './aggregations';
import { fetchRfq, fetchRfqs } from './rfqs';
import type { WebSession } from './session';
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
  reply({ ...rfq, id: 'other' });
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
  expect(request).not.toHaveBeenCalled();
});
