/** @jest-environment node */
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { currentSession } from '@/server/current-session';
import { listSellerOffers } from '@/server/seller-offers';
import type { WebSession } from '@/server/session';
import { boundQuery } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';
import SellerOffersPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
  }),
}));

const session: WebSession = {
  subject: 'USR_1',
  username: 'seller',
  organizationId: 'ORG_A',
  accessToken: actingAccessToken('ORG_B', [], {
    org_ids: ['ORG_A', 'ORG_B'],
    org_roles: ['ORG_A:SUPPLIER', 'ORG_B:SUPPLIER'],
  }),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};
const draft = {
  id: 'OFR_PRIVATE_A',
  productId: 'PRD_A',
  supplierOrganizationId: 'ORG_A',
  unitPriceMinor: '9007199254740993',
  currency: 'IRR',
  availableQuantity: 1234,
  status: 'DRAFT',
};
const published = { ...draft, id: 'OFR_PUBLIC', status: 'PUBLISHED', availableQuantity: 0 };

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function renderPage(
  active: WebSession = session,
  params: Record<string, string | string[] | undefined> = {},
): Promise<{ key: string | null; html: string }> {
  jest.mocked(currentSession).mockResolvedValue(active);
  const page = await SellerOffersPage({ searchParams: Promise.resolve(params) });
  const { children } = page.props as { children: ReactNode };
  return { key: page.key, html: renderToStaticMarkup(children) };
}

beforeEach(() => {
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected gateway call'));
});
afterEach(() => {
  jest.restoreAllMocks();
});

it('reads offers and disclosure afresh for each pin, including when the token is active elsewhere', async () => {
  const requests = jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ nextCursor: null, items: [draft, published] }))
    .mockResolvedValueOnce(response({ simulated: true }))
    .mockResolvedValueOnce(
      response({
        nextCursor: null,
        items: [
          {
            ...draft,
            id: 'OFR_PRIVATE_B',
            productId: 'PRD_B',
            supplierOrganizationId: 'ORG_B',
            unitPriceMinor: '12',
          },
        ],
      }),
    )
    .mockResolvedValueOnce(response({}, 503));

  const a = await renderPage();
  const b = await renderPage({ ...session, organizationId: 'ORG_B' });
  expect(b.key).not.toEqual(a.key);
  expect(requests.mock.calls.map(([url]) => String(url))).toEqual(
    ['ORG_A', 'ORG_B'].flatMap(() => [
      'http://gateway.test/v1/offers',
      'http://gateway.test/v1/wallets/provider/disclosure',
    ]),
  );
  for (const [index, [, init]] of requests.mock.calls.entries()) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
    expect(headers.get('x-organization-id')).toBe(index < 2 ? 'ORG_A' : 'ORG_B');
  }
  for (const value of [
    'OFR_PRIVATE_A',
    'OFR_PUBLIC',
    'پیش‌نویس',
    'منتشرشده',
    '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳',
    'ریال',
    '۱٬۲۳۴',
    '>۰<',
    'حالت نمایشی',
  ]) {
    expect(a.html).toContain(value);
  }
  expect(b.html).toContain('OFR_PRIVATE_B');
  expect(b.html).toContain('وضعیت پرداخت مشخص نیست');
  expect(b.html).not.toMatch(/OFR_PRIVATE_A|OFR_PUBLIC|PRD_A|۹٬۰۰۷|حالت نمایشی/);
  expect(a.html + b.html).not.toContain(session.accessToken);
});

it.each(['SUPPLIER', 'ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN'])(
  'allows %s to read in the pinned organization',
  async (role) => {
    jest.mocked(fetch).mockResolvedValueOnce(response({ nextCursor: null, items: [] }));
    const result = await listSellerOffers({
      ...session,
      accessToken: actingAccessToken('ORG_A', [role]),
    });
    expect(result.kind).toBe('OK');
  },
);

it.each([
  { organizationId: null, accessToken: actingAccessToken(null) },
  { organizationId: 'ORG_A', accessToken: actingAccessToken('ORG_B', ['SUPPLIER']) },
  { organizationId: 'ORG_A', accessToken: actingAccessToken('ORG_A', ['SUPPLIER', 'AUDITOR']) },
  {
    organizationId: 'ORG_A',
    accessToken: actingAccessToken('ORG_B', [], {
      org_ids: ['ORG_A', 'ORG_B'],
      org_roles: ['ORG_A:PROCUREMENT_USER', 'ORG_B:SUPPLIER'],
    }),
  },
])('refuses absent or insufficient authority before any request (case %#)', async (tokens) => {
  expect(await listSellerOffers({ ...session, ...tokens })).toEqual({ kind: 'FORBIDDEN' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  [403, 'دسترسی ندارید'],
  [200, 'هنوز پیشنهادی ثبت نشده است'],
  [404, 'دریافت پیشنهادها ممکن نشد'],
  [503, 'دریافت پیشنهادها ممکن نشد'],
] as const)('renders the distinct state for HTTP %i', async (status, message) => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(
      response(status === 200 ? { nextCursor: null, items: [] } : { message: 'PRIVATE' }, status),
    );
  const { html } = await renderPage();
  expect(html).toContain(message);
  expect(html.match(/دسترسی ندارید|هنوز پیشنهادی ثبت نشده است|دریافت پیشنهادها ممکن نشد/g)).toEqual(
    [message],
  );
  expect(html).not.toMatch(/PRIVATE|<table/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  { supplierOrganizationId: 'ORG_B' },
  { id: published.id },
  { currency: 'USD' },
  { unitPriceMinor: 123 },
  { unitPriceMinor: '1.2' },
  { availableQuantity: -1 },
  { availableQuantity: 1.5 },
  { status: 'UNKNOWN' },
])('rejects the entire response on a foreign or malformed row (case %#)', async (change) => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(
      response({ nextCursor: null, items: [published, { ...draft, ...change }] }),
    );
  const { html } = await renderPage();
  expect(html).toContain('CONTRACT_MISMATCH');
  expect(html).not.toMatch(/OFR_|PRD_|<table|هنوز پیشنهادی/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('follows the rendered link past 100 and resets it when the active organization changes', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ ...draft, id: 'OFR_' + (200 - i) }));
  const requests = jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items, nextCursor: 'OFR_101' }))
    .mockResolvedValueOnce(response({ simulated: true }))
    .mockResolvedValueOnce(response({ items: [{ ...draft, id: 'OFR_100' }], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }))
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }));
  const first = await renderPage();
  const href = first.html.match(/href="(\/marketplace\/offers\?[^"]+)"/)?.[1];
  if (!href) throw new Error('Missing continuation link');
  const params = Object.fromEntries(
    new URL(href.replaceAll('&amp;', '&'), 'http://gateway.test').searchParams,
  );
  expect(params.cursor).toBe('OFR_101');
  expect(first.html).toContain('صفحهٔ بعد');

  const last = await renderPage(session, params);
  expect(last.html).toContain('OFR_100');
  expect(last.html).toContain('صفحهٔ نخست');
  expect(last.html).not.toContain('صفحهٔ بعد');
  expect(String(requests.mock.calls[2]?.[0])).toBe('http://gateway.test/v1/offers?cursor=OFR_101');
  expect(new Headers(requests.mock.calls[2]?.[1]?.headers).get('x-organization-id')).toBe('ORG_A');

  const switched = await renderPage({ ...session, organizationId: 'ORG_B' }, params);
  expect(switched.html).not.toMatch(/OFR_|صفحهٔ نخست|صفحهٔ بعد/);
  expect(String(requests.mock.calls[4]?.[0])).toBe('http://gateway.test/v1/offers');
  expect(new Headers(requests.mock.calls[4]?.[1]?.headers).get('x-organization-id')).toBe('ORG_B');
});

it('offers a restart for an unknown or foreign cursor without showing the upstream error', async () => {
  jest.mocked(fetch).mockResolvedValueOnce(response({ message: 'PRIVATE' }, 400));
  const { html } = await renderPage(session, boundQuery(session, { cursor: 'OFR_FOREIGN' }));
  expect(html).toContain('پیوند این صفحه معتبر نیست');
  expect(html).toContain('href="/marketplace/offers"');
  expect(html).not.toMatch(/PRIVATE|FOREIGN|<table|هنوز پیشنهادی/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([{ cursor: 'a&limit=1' }, { cursor: ['a', 'b'] }])(
  'refuses malformed cursor %# locally',
  async (params) => {
    const { html } = await renderPage(session, boundQuery(session, params));
    expect(html).toContain('پیوند این صفحه معتبر نیست');
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each([
  { items: [draft] },
  { items: [], nextCursor: draft.id },
  { items: [draft], nextCursor: 'OFR_FOREIGN' },
  { items: [published], nextCursor: published.id },
])('withholds malformed or repeated continuations (case %#)', async (body) => {
  jest.mocked(fetch).mockResolvedValueOnce(response(body));
  const { html } = await renderPage(session, boundQuery(session, { cursor: published.id }));
  expect(html).toContain('CONTRACT_MISMATCH');
  expect(html).not.toMatch(/OFR_|<table|صفحهٔ بعد/);
  expect(fetch).toHaveBeenCalledTimes(1);
});
