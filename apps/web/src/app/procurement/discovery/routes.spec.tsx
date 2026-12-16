/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import DiscoveryPage from './page';
import RfqPage from './[id]/page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(url);
  },
}));

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

function member(organizationId: string, role: string): WebSession {
  return {
    subject: 'user',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, [role]),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}
const buyer = member('ORG-A', 'PROCUREMENT_USER');
const supplier = member('ORG-B', 'SUPPLIER');
const rfq = {
  id: 'RFQ-1',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'product-marker',
  status: 'PUBLISHED',
  totalQuantity: 3,
  quotationClosingAt: '2026-12-20T08:00:00.000Z',
  issuedAt: '2026-12-16T08:00:00.000Z',
  quotations: [{ price: 'sealed-marker' }],
};
const original = global.fetch;
const session = jest.mocked(currentSession);
const gateway = jest.fn();
beforeEach(() => {
  global.fetch = gateway;
  session.mockResolvedValue(buyer);
});
afterEach(() => {
  global.fetch = original;
  gateway.mockReset();
});
function answer(data: unknown, status = 200): void {
  gateway.mockResolvedValueOnce(Response.json(data, { status }));
}
type Query = Record<string, string>;
const detail = (query: Query = {}) =>
  RfqPage({
    params: Promise.resolve({ id: rfq.id }),
    searchParams: Promise.resolve(query),
  }).then(renderToStaticMarkup);
const list = (query: Query = {}) =>
  DiscoveryPage({ searchParams: Promise.resolve(query) }).then(renderToStaticMarkup);

it('retains only the tagged invitation target through login and reads as the signed-in supplier', async () => {
  session.mockResolvedValueOnce(null);
  const ctx = pageContext(supplier);
  const query = { ctx, side: 'SUPPLIER' };
  await expect(detail({ ...query, returnTo: '//other.test', note: 'private' })).rejects.toThrow(
    '/login?returnTo=' +
      encodeURIComponent('/procurement/discovery/RFQ-1?side=SUPPLIER&ctx=' + ctx),
  );
  expect(gateway).not.toHaveBeenCalled();
  session.mockResolvedValue(supplier);
  answer(rfq);
  const html = await detail(query);
  expect(html).toContain('product-marker');
  expect(html).toContain('view=supplier');
  expect(html).not.toContain('sealed-marker');
  expect(html).not.toContain('AGG-1');
});

it('preserves a tagged list view on login and discards another organization’s cursor and view', async () => {
  session.mockResolvedValueOnce(null);
  const ctx = pageContext(supplier);
  const query = { ctx, view: 'supplier', cursor: 'next' };
  await expect(list(query)).rejects.toThrow(
    '/login?returnTo=' +
      encodeURIComponent('/procurement/discovery?view=supplier&cursor=next&ctx=' + ctx),
  );
  session.mockResolvedValueOnce(supplier);
  answer({ items: [rfq], nextCursor: null });
  expect(await list(query)).toContain('product-marker');
  expect(String(gateway.mock.calls[0]?.[0])).toContain('side=SUPPLIER&limit=20&cursor=next');
  answer({ items: [], nextCursor: null });
  await list(query);
  expect(String(gateway.mock.calls[1]?.[0])).toMatch(/aggregations\?limit=20$/);
});

it('uses the service-authorized side for a bare invitation and rechecks after switching to the buyer', async () => {
  session.mockResolvedValueOnce(supplier);
  answer(rfq);
  expect(await detail()).toContain('view=supplier');
  answer(rfq);
  expect(await detail({ side: 'SUPPLIER', ctx: pageContext(supplier) })).toContain('view=buyer');
  expect(gateway).toHaveBeenCalledTimes(2);
});

it.each([member('ORG-C', 'SUPPLIER'), member('ORG-B', 'FLEET_MANAGER')])(
  'renders the same absence when the service refuses a third party or wrong role',
  async (caller) => {
    session.mockResolvedValueOnce(caller);
    answer(rfq, 404);
    const html = await detail({ side: 'SUPPLIER', ctx: pageContext(supplier) });
    expect(html).toContain('استعلام یافت نشد');
    expect(html).not.toContain('product-marker');
  },
);

it.each(['__proto__', 'constructor', 'toString', 'UNKNOWN'])(
  'handles invalid status %s on both routes',
  async (status) => {
    answer({ ...rfq, status });
    expect(await detail()).toContain('استعلام خوانده نشد');
    answer({ items: [{ ...rfq, status }], nextCursor: null });
    expect(await list({ view: 'buyer', ctx: pageContext(buyer) })).toContain('فهرست خوانده نشد');
  },
);

it('lands a supplier without a demand grant on invitations with no inherited cursor', async () => {
  session.mockResolvedValueOnce(supplier);
  answer({ items: [rfq], nextCursor: null });
  const html = await list({ ctx: pageContext(buyer), view: 'buyer', cursor: 'old' });
  expect(String(gateway.mock.calls[0]?.[0])).toMatch(/rfqs\?side=SUPPLIER&limit=20$/);
  expect(html).toContain('product-marker');
  expect(html).not.toContain('AGG-1');
});

it('never returns a foreign buyer projection as an invitation on a bare link', async () => {
  session.mockResolvedValueOnce(supplier);
  answer({ ...rfq, invitedSupplierOrganizationIds: ['private'], cancelReason: null });
  expect(await detail()).toContain('استعلام یافت نشد');
});

it('keeps object and tagged side checks for detail reads', async () => {
  answer({ ...rfq, id: 'different' });
  expect(await detail()).toContain('استعلام یافت نشد');
  answer(rfq);
  expect(await detail({ side: 'SUPPLIER', ctx: pageContext(buyer) })).toContain('استعلام یافت نشد');
  session.mockResolvedValueOnce(supplier);
  answer(rfq);
  expect(await detail({ side: 'BUYER', ctx: pageContext(supplier) })).toContain('استعلام یافت نشد');
});
