/** @jest-environment node */
import React, { type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { z } from 'zod';
import { InventoryScreen, type InventoryScreenProps } from '@/app/inventory/InventoryScreen';
import InventoryPage from '@/app/inventory/page';
import SupplierPage from '@/app/suppliers/[id]/page';
import { FLASH_PARAM } from '@/lib/form-fields';
import { currentSession } from '@/server/current-session';
import { mintFlash } from '@/server/flash';
import { pageContext } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import { submitSellerOffer } from './actions';
import {
  listSellerOffers,
  mintSellerForm,
  OFFER_SAVED,
  type SellerOffer,
} from '@/server/seller-offers';
import type { WebSession } from '@/server/session';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { boundQuery } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';
import ProductOffersPage from '../[productId]/page';
import ContinueOfferPage from './continue/page';
import { changeOfferDraft, initialOfferDraft } from './OfferForm';
import SellerOffersPage from './page';
import { sellerForm } from './SellerOffersView';
import { mintReviewFocus, readReviewFocus } from './stock-focus';

// The supplier panel includes a client-side credential picker. This test
// renders the real page as server markup with no mounted Next navigation tree.
jest.mock('next/navigation', () => ({
  ...jest.requireActual<typeof import('next/navigation')>('next/navigation'),
  useRouter: () => ({ replace: jest.fn(), refresh: jest.fn() }),
}));

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/unresolved-request', () => ({
  ...jest.requireActual<typeof import('@/server/unresolved-request')>(
    '@/server/unresolved-request',
  ),
  readUnresolved: jest.fn().mockResolvedValue({ kind: 'NONE' }),
}));
jest.mock('@/server/province', () => {
  const actual = jest.requireActual<typeof import('@/server/province')>('@/server/province');
  return { ...actual, provincePageEnabled: jest.fn(actual.provincePageEnabled) };
});
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_INVENTORY_ROLES: ['ORGANIZATION_ADMIN'],
    WEB_INVENTORY_READER_ROLES: ['OPERATOR'],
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
const nextRevision = '2026-10-20T12:00:00.001Z';
const draft: SellerOffer = {
  version: 1,
  revision: '2026-10-20T12:00:00.000Z',
  id: 'OFR_PRIVATE_A',
  productId: 'PRD_A',
  supplierOrganizationId: 'ORG_A',
  unitPriceMinor: '9007199254740993',
  currency: 'IRR',
  availableQuantity: 1234,
  minimumQuantity: 3,
  leadTimeDays: 2,
  status: 'DRAFT',
};
const published: SellerOffer = {
  ...draft,
  id: 'OFR_PUBLIC',
  status: 'PUBLISHED',
  availableQuantity: 0,
};
const suspended: SellerOffer = { ...draft, id: 'OFR_2', status: 'SUSPENDED' };
const listRetryLabel = 'دریافت دوبارهٔ فهرست پیشنهادها';
const savedOfferLabel = 'مشاهدهٔ پیشنهاد ذخیره‌شده';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function renderPage(
  active: WebSession = session,
  params: Record<string, string | string[] | undefined> = {},
  Page = SellerOffersPage,
): Promise<{ key: string | null; html: string }> {
  jest.mocked(currentSession).mockResolvedValue(active);
  const page = await Page({ searchParams: Promise.resolve(params) });
  const { children } = page.props as { children: ReactNode };
  return { key: page.key, html: renderToStaticMarkup(children) };
}

function linkParams(
  html: string,
  label: string | RegExp,
  pathname = '/marketplace/offers',
  hash?: string,
): Record<string, string> {
  const href = [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].find(
    ([, , text]) => (typeof label === 'string' ? text === label : label.test(text ?? '')),
  )?.[1];
  if (!href) throw new Error(`Missing seller link for ${label}`);
  const url = new URL(href.replaceAll('&amp;', '&'), 'http://gateway.test');
  expect(url.origin).toBe('http://gateway.test');
  expect(url.pathname).toBe(pathname);
  if (hash !== undefined) expect(url.hash).toBe(hash);
  return Object.fromEntries(url.searchParams);
}

beforeEach(() => {
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected gateway call'));
});
afterEach(() => {
  jest.restoreAllMocks();
});

it('summarizes the displayed offers by translated status with Persian counts', async () => {
  const secondDraft = { ...draft, id: 'OFR_SECOND_DRAFT' };
  const withdrawn = { ...draft, id: 'OFR_WITHDRAWN', status: 'WITHDRAWN' };
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(
      response({ items: [draft, published, suspended, withdrawn, secondDraft], nextCursor: null }),
    )
    .mockResolvedValueOnce(response({ simulated: true }));

  const { html } = await renderPage();
  expect(html).toContain('aria-labelledby="offer-status-summary" dir="rtl"');
  expect(html).toContain('وضعیت پیشنهادهای همین صفحه');
  for (const [label, status] of [
    ['پیش‌نویس، ۲ پیشنهاد', 'DRAFT'],
    ['منتشرشده، ۱ پیشنهاد', 'PUBLISHED'],
    ['تعلیق‌شده، ۱ پیشنهاد', 'SUSPENDED'],
    ['پس‌گرفته‌شده، ۱ پیشنهاد', 'WITHDRAWN'],
  ] as const) {
    expect(linkParams(html, label)).toEqual(boundQuery(session, { status }));
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('summarizes only the current filtered page and keeps search and product when filtering', async () => {
  const query = { status: 'SUSPENDED', offerQ: 'PAD', productId: suspended.productId };
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [suspended], nextCursor: suspended.id }))
    .mockResolvedValueOnce(response({ simulated: true }));

  const { html } = await renderPage(session, boundQuery(session, { ...query, cursor: draft.id }));
  expect(linkParams(html, 'تعلیق‌شده، ۱ پیشنهاد')).toEqual(boundQuery(session, query));
  expect(html).not.toMatch(/(?:پیش‌نویس|منتشرشده|پس‌گرفته‌شده)، [۰-۹]+ پیشنهاد/);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([
  ['empty', { items: [], nextCursor: null }, 200, 2],
  ['failed', {}, 503, 1],
  ['duplicate', { items: [draft, draft], nextCursor: null }, 200, 1],
  [
    'cross-tenant',
    { items: [{ ...draft, supplierOrganizationId: 'ORG_B' }], nextCursor: null },
    200,
    1,
  ],
])('omits the status summary for a %s list', async (_label, body, status, calls) => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response(body, status))
    .mockResolvedValueOnce(response({ simulated: true }));

  const { html } = await renderPage();
  expect(html).not.toContain('offer-status-summary');
  expect(fetch).toHaveBeenCalledTimes(calls);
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
    'جست‌وجو در فهرست',
    'انتشار پیش‌نویس برای خریداران',
    'پیش‌نویس',
    'منتشرشده',
    '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳',
    'ریال',
    '۱٬۲۳۴',
    'حداقل تعداد سفارش</dt><dd>۳</dd>',
    'زمان تأمین (روز)',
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
      accessToken:
        role === 'SYSTEM_ADMIN'
          ? actingAccessToken('ORG_A', ['OPERATOR'], { realm_access: { roles: [role] } })
          : actingAccessToken('ORG_A', [role]),
    });
    expect(result.kind).toBe('OK');
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it.each([
  { organizationId: null, accessToken: actingAccessToken(null) },
  { organizationId: 'ORG_A', accessToken: actingAccessToken('ORG_A', ['OPERATOR']) },
  { organizationId: 'ORG_A', accessToken: actingAccessToken('ORG_A', ['SYSTEM_ADMIN']) },
  {
    organizationId: 'ORG_A',
    accessToken: actingAccessToken('ORG_A', [], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
  },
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
  jest.mocked(currentSession).mockResolvedValue({ ...session, ...tokens });
  await expect(submitSellerOffer(idle, formFor())).resolves.toEqual({ kind: 'FORBIDDEN' });
  await expect(submitSellerOffer(idle, formFor(draft))).resolves.toEqual({ kind: 'FORBIDDEN' });
  expect(await listSellerOffers({ ...session, ...tokens })).toEqual({ kind: 'FORBIDDEN' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  [401, 'دسترسی ندارید'],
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
  if (status === 200) jest.mocked(fetch).mockResolvedValueOnce(response({ simulated: true }));
  const { html } = await renderPage();
  expect(html).not.toContain('ثبت و انتشار پیشنهاد');
  expect(html.includes('جست‌وجو در فهرست')).toBe(status === 200);
  expect(html).toContain(message);
  expect(html.match(/دسترسی ندارید|هنوز پیشنهادی ثبت نشده است|دریافت پیشنهادها ممکن نشد/g)).toEqual(
    [message],
  );
  expect(html).not.toMatch(/PRIVATE|<table/);
  expect(html.includes(listRetryLabel)).toBe(status === 503);
  expect(fetch).toHaveBeenCalledTimes(status === 200 ? 2 : 1);
});

it('shows restored stock above the declaration ceiling alongside other offers', async () => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(
      response({
        items: [draft, { ...published, availableQuantity: 10_000_001 }],
        nextCursor: null,
      }),
    )
    .mockResolvedValueOnce(response({ simulated: true }));
  const { html } = await renderPage();
  expect(html).toContain(draft.id);
  expect(html).toContain('۱۰٬۰۰۰٬۰۰۱');
  expect(html).toContain('۱۰۰۰۰۰۰۱');
});

it.each([
  { supplierOrganizationId: 'ORG_B' },
  { id: published.id },
  { currency: 'USD' },
  { unitPriceMinor: 123 },
  { unitPriceMinor: '1.2' },
  { version: undefined },
  { version: 0 },
  { revision: undefined },
  { revision: 'invalid' },
  { availableQuantity: -1 },
  { availableQuantity: 1.5 },
  { availableQuantity: 2_147_483_648 },
  { minimumQuantity: undefined },
  { minimumQuantity: 0 },
  { minimumQuantity: 10_000_001 },
  { leadTimeDays: undefined },
  { leadTimeDays: 366 },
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

it('keeps status on pagination but starts each newly selected status at the first page', async () => {
  const requests = jest.mocked(fetch);
  for (const page of [
    { items: [draft], nextCursor: draft.id },
    { items: [{ ...draft, id: 'OFR_OLDER' }], nextCursor: null },
    { items: [published], nextCursor: null },
    { items: [], nextCursor: null },
    { items: [], nextCursor: null },
  ]) {
    requests
      .mockResolvedValueOnce(response(page))
      .mockResolvedValueOnce(response({ simulated: true }));
  }
  const first = await renderPage(session, boundQuery(session, { status: 'DRAFT' }));
  expect(first.html).toContain('name="status" value="DRAFT"');
  expect(first.html).toMatch(/aria-current="page"[^>]*>پیش‌نویس<\/a>/);
  const params = linkParams(first.html, 'صفحهٔ بعد');
  expect(params).toEqual(boundQuery(session, { status: 'DRAFT', cursor: draft.id }));
  const last = await renderPage(session, params);
  expect(last.html).toContain('OFR_OLDER');
  expect(linkParams(last.html, 'صفحهٔ نخست')).toEqual(boundQuery(session, { status: 'DRAFT' }));
  expect(linkParams(last.html, 'همهٔ وضعیت‌ها')).toEqual({});
  const live = await renderPage(session, linkParams(last.html, 'منتشرشده'));
  expect(live.html).toContain(published.id);
  expect(live.html).not.toContain('صفحهٔ نخست');
  const withdrawn = await renderPage(session, linkParams(last.html, 'پس‌گرفته‌شده'));
  expect(withdrawn.html).toContain('پیشنهادی با این وضعیت پیدا نشد');
  const switched = await renderPage({ ...session, organizationId: 'ORG_B' }, params);
  expect(switched.html).not.toMatch(/OFR_|صفحهٔ نخست/);
  expect(requests.mock.calls.filter((_, i) => i % 2 === 0).map(([url]) => String(url))).toEqual([
    'http://gateway.test/v1/offers?status=DRAFT',
    'http://gateway.test/v1/offers?status=DRAFT&cursor=' + draft.id,
    'http://gateway.test/v1/offers?status=PUBLISHED',
    'http://gateway.test/v1/offers?status=WITHDRAWN',
    'http://gateway.test/v1/offers',
  ]);
  expect(new Headers(requests.mock.calls[8]?.[1]?.headers).get('x-organization-id')).toBe('ORG_B');
});

it('searches past the first 100 drafts from a fresh cursor and keeps the filters on navigation', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ ...draft, id: 'OFR_' + (200 - i) }));
  const target = { ...draft, id: 'OFR_100', productId: 'PRD_OIL' };
  const requests = jest.mocked(fetch);
  for (const page of [
    { items, nextCursor: 'OFR_101' },
    { items: [target], nextCursor: null },
    { items: [target], nextCursor: target.id },
    { items: [{ ...draft, id: 'OFR_099' }], nextCursor: null },
    { items: [], nextCursor: null },
  ]) {
    requests
      .mockResolvedValueOnce(response(page))
      .mockResolvedValueOnce(response({ simulated: true }));
  }
  const status = 'DRAFT';
  const first = await renderPage(session, boundQuery(session, { status }));
  expect(first.html).not.toContain(target.id);
  const later = await renderPage(session, linkParams(first.html, 'صفحهٔ بعد'));
  expect(later.html).toContain(target.id);
  const form =
    later.html.match(
      /<form [^>]*aria-label="جست‌وجوی پیشنهادهای فروش"[^>]*>[\s\S]*?<\/form>/,
    )?.[0] ?? '';
  expect(form).toContain('method="get"');
  expect(form).toContain('name="offerQ"');
  expect(form).not.toMatch(/name="(cursor|q)"/);
  const hidden = Object.fromEntries(
    [...form.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(([, name, value]) => [
      name,
      value,
    ]),
  );
  expect(hidden).toEqual(boundQuery(session, { status }));

  const offerQ = 'فیلتر & OIL%_01';
  const found = await renderPage(session, { ...hidden, offerQ: '  ' + offerQ + '  ' });
  expect(found.html).toContain(target.id);
  expect(found.html).not.toContain('صفحهٔ نخست');
  const url = new URL(String(requests.mock.calls[4]?.[0]));
  expect(url.pathname).toBe('/v1/offers');
  expect(Object.fromEntries(url.searchParams)).toEqual({ status, q: offerQ });
  const next = linkParams(found.html, 'صفحهٔ بعد');
  expect(next).toEqual(boundQuery(session, { status, offerQ, cursor: target.id }));
  const last = await renderPage(session, next);
  expect(linkParams(last.html, 'صفحهٔ نخست')).toEqual(boundQuery(session, { status, offerQ }));
  expect(linkParams(last.html, 'منتشرشده')).toEqual(
    boundQuery(session, { status: 'PUBLISHED', offerQ }),
  );
  expect(linkParams(last.html, 'پاک کردن جست‌وجو')).toEqual(boundQuery(session, { status }));
  expect(Object.fromEntries(new URL(String(requests.mock.calls[6]?.[0])).searchParams)).toEqual({
    status,
    q: offerQ,
    cursor: target.id,
  });
  const switched = await renderPage({ ...session, organizationId: 'ORG_B' }, next);
  expect(switched.html).not.toMatch(/OFR_|OIL|صفحهٔ نخست/);
  expect(String(requests.mock.calls[8]?.[0])).toBe('http://gateway.test/v1/offers');
  expect(requests).toHaveBeenCalledTimes(10);
});

it.each([
  { offerQ: ['too', 'many'] },
  { offerQ: 'AB\u202eCD' },
  { offerQ: 'AB\u0000CD' },
  { offerQ: 'x'.repeat(201) },
])('rejects malformed offer searches before calling the gateway (case %#)', async (params) => {
  const { html } = await renderPage(session, boundQuery(session, params));
  expect(html).toContain('عبارت جست‌وجوی پیشنهادها معتبر نیست');
  expect(fetch).not.toHaveBeenCalled();
});

it('pages suspended offers by SKU without exposing write controls', async () => {
  const query = { status: 'SUSPENDED', offerQ: 'PAD' };
  const next = { ...suspended, id: 'OFR_1' };
  const products = [{ id: suspended.productId, status: 'ACTIVE', sku: 'PAD-1', name: 'لنت' }];
  const calls = jest.mocked(fetch);
  for (const page of [
    { items: [suspended], products, nextCursor: suspended.id },
    { items: [next], products, nextCursor: null },
  ]) {
    calls
      .mockResolvedValueOnce(response(page))
      .mockResolvedValueOnce(response({ simulated: true }));
  }
  const first = await renderPage(session, boundQuery(session, query));
  const last = await renderPage(session, linkParams(first.html, 'صفحهٔ بعد'));
  expect(first.html).toContain(suspended.id);
  expect(last.html).toContain(next.id);
  expect(last.html).not.toContain(suspended.id);
  for (const { html } of [first, last]) {
    expect(html).toContain('PAD-1');
    expect(html).toContain('فقط برای مشاهده');
    expect(html).toContain('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳');
    expect(html).not.toMatch(/پیشنهاد جدید|ویرایش پیشنهاد|انتشار پیش‌نویس|name="baseline"/);
    expect(linkParams(html, 'تعلیق‌شده')).toEqual(boundQuery(session, query));
  }
  expect(linkParams(last.html, 'صفحهٔ نخست')).toEqual(boundQuery(session, query));
  expect(linkParams(last.html, 'پاک کردن جست‌وجو')).toEqual(
    boundQuery(session, { status: query.status }),
  );
  expect(calls.mock.calls.map(([url]) => String(url))).toEqual([
    'http://gateway.test/v1/offers?status=SUSPENDED&q=PAD',
    'http://gateway.test/v1/wallets/provider/disclosure',
    'http://gateway.test/v1/offers?status=SUSPENDED&q=PAD&cursor=OFR_2',
    'http://gateway.test/v1/wallets/provider/disclosure',
  ]);
});

it.each([draft, published, { ...suspended, id: 'OFR_FOREIGN', supplierOrganizationId: 'ORG_B' }])(
  'refuses a suspended page contaminated by $id',
  async (row) => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items: [suspended, row], nextCursor: null }));
    const { html } = await renderPage(session, boundQuery(session, { status: 'SUSPENDED' }));
    expect(html).toContain('CONTRACT_MISMATCH');
    expect(html).not.toMatch(/OFR_|PRD_|<table/);
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

const lowStock = { ...published, productId: 'PRD_' + '0'.repeat(26) };
const stockLabel = 'بررسی موجودی انبار';
const stockReturnLabel = 'بازگشت به پیشنهاد انتخاب‌شده';
const reader: WebSession = {
  ...session,
  accessToken: actingAccessToken('ORG_B', [], {
    org_ids: ['ORG_A', 'ORG_B'],
    org_roles: ['ORG_A:SUPPLIER', 'ORG_A:OPERATOR', 'ORG_B:SUPPLIER', 'ORG_B:OPERATOR'],
  }),
};

async function openInventory(
  active: WebSession,
  params: Record<string, string | string[] | undefined>,
): Promise<string> {
  jest.mocked(currentSession).mockResolvedValue(active);
  const page = await InventoryPage({ searchParams: Promise.resolve(params) });
  const { children } = page.props as {
    children: [ReactNode, ReactElement<{ children: ReactElement<InventoryScreenProps> }>];
  };
  const screen = children[1].props.children;
  expect(screen.type).toBe(InventoryScreen);
  return renderToStaticMarkup(await InventoryScreen(screen.props));
}

const stockWarehouse = {
  id: 'WHS_' + '0'.repeat(26),
  organizationId: 'ORG_A',
  name: 'انبار مرکزی',
  createdAt: draft.revision,
};

it('opens each low-stock product through warehouse selection without editing either offer', async () => {
  const other = {
    ...published,
    id: 'OFR_OTHER',
    productId: 'PRD_' + '1'.repeat(26),
    availableQuantity: 2,
  };
  const warehouse = stockWarehouse;
  const calls = jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [lowStock, other], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }))
    .mockImplementation(async (input) => {
      const url = new URL(String(input));
      switch (url.pathname) {
        case '/v1/warehouses':
          return response({ items: [warehouse] });
        case '/v1/warehouses/' + warehouse.id:
          return response(warehouse);
        case '/v1/stock':
          return response({
            items: [
              {
                id: 'SKI_TEST',
                warehouseId: warehouse.id,
                organizationId: warehouse.organizationId,
                productId: url.searchParams.get('productId'),
                onHandQuantity: 10,
                reservedQuantity: 1,
                availableQuantity: 9,
                updatedAt: draft.revision,
              },
            ],
          });
        case '/v1/stock/movements':
        case '/v1/shipments':
          return response({ items: [] });
        default:
          throw new Error('unexpected gateway call');
      }
    });
  const { html } = await renderPage(reader, boundQuery(reader, { status: 'LOW_STOCK' }));
  expect(calls).toHaveBeenCalledTimes(2);
  const stockReads = (): string[] =>
    calls.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/v1/stock?'));
  const selected: Record<string, string>[] = [];
  for (const [offer, excluded, quantity] of [
    [lowStock, other, '۰'],
    [other, lowStock, '۲'],
  ] as const) {
    const row = html.split('</tr>').find((part) => part.includes(offer.id))!;
    expect(row).toMatch(new RegExp(`name="availableQuantity"[^>]*value="${quantity}"`));
    const params = linkParams(row, stockLabel, '/inventory');
    expect(params.stockFocus).toBeTruthy();
    expect(params).toEqual(
      boundQuery(reader, { productId: offer.productId, stockFocus: params.stockFocus }),
    );
    const list = await openInventory(reader, params);
    expect(list).toContain('انبار را انتخاب کنید.');
    expect(linkParams(list, stockReturnLabel)).toEqual(
      boundQuery(reader, { stockFocus: params.stockFocus }),
    );
    expect(list).not.toContain(offer.id);
    expect(stockReads()).toHaveLength(selected.length);
    const href = list.match(/href="(\/inventory\?[^"]*warehouse=[^"]+)"/)?.[1];
    expect(href).toBeDefined();
    const url = new URL(href!.replaceAll('&amp;', '&'), 'http://gateway.test');
    const choice = Object.fromEntries(url.searchParams);
    expect(choice).toEqual({ ...params, warehouse: warehouse.id });
    selected.push(choice);
    const stock = await openInventory(reader, choice);
    expect(stockReads().at(-1)).toBe(
      `http://gateway.test/v1/stock?limit=20&warehouseId=${warehouse.id}&productId=${offer.productId}`,
    );
    expect(stock.split('<tbody>')[1]).toContain(offer.productId);
    expect(stock).toContain('>۹<');
    expect(stock).not.toContain(excluded.productId);
    expect(linkParams(stock, 'خروجی', '/inventory')).toEqual(
      boundQuery(reader, { warehouse: warehouse.id, productId: offer.productId, side: 'origin' }),
    );
    expect(linkParams(stock, 'حذف فیلتر محصول', '/inventory')).not.toHaveProperty('stockFocus');
    const back = linkParams(stock, stockReturnLabel);
    expect(back).toEqual(boundQuery(reader, { stockFocus: params.stockFocus }));
    calls
      .mockResolvedValueOnce(
        response({
          items: [
            { ...offer, id: 'OFR_NEAR' },
            { ...offer, version: 2, revision: nextRevision, availableQuantity: 9 },
          ],
          nextCursor: null,
        }),
      )
      .mockResolvedValueOnce(response({ simulated: true }));
    const returned = await renderPage(reader, {
      ...back,
      status: 'DRAFT',
      returnTo: 'https://invalid.test',
    });
    expect(returned.html).toContain(offer.id);
    expect(returned.html).toMatch(/name="availableQuantity"[^>]*value="۹"/);
    expect(returned.html).not.toContain('invalid.test');
    expect(returned.html).not.toMatch(/OFR_NEAR|ذخیره‌شده|کمتر از حداقل سفارش/);
    expect(linkParams(returned.html, 'بازگشت به فهرست پیشنهادها')).toEqual(
      boundQuery(reader, { status: 'LOW_STOCK' }),
    );
  }
  for (const [, init] of calls.mock.calls) {
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG_A');
  }
  const switched = await openInventory({ ...reader, organizationId: 'ORG_B' }, selected[0]!);
  expect(switched).not.toMatch(/PRD_|WHS_|انبار مرکزی/);
  expect(stockReads()).toHaveLength(2);
});

const stockFilters = { status: 'LOW_STOCK', offerQ: 'قطعهٔ ویژه', productId: lowStock.productId };
const secondReader = { ...reader, organizationId: 'ORG_B' };
const secondOffer = { ...lowStock, id: 'OFR_SELLER_B', supplierOrganizationId: 'ORG_B' };

async function stockToken(
  active = reader,
  offer = lowStock,
  filters = stockFilters,
): Promise<string> {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [offer], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const { html } = await renderPage(active, boundQuery(active, { ...filters, cursor: 'OFR_OLD' }));
  const params = linkParams(html, stockLabel, '/inventory');
  expect(params.productId).toBe(offer.productId);
  expect(params.stockFocus).toBeTruthy();
  return params.stockFocus!;
}

it.each([503, 401, 403])(
  'preserves the stock selection only on a retryable read (%i)',
  async (status) => {
    const stockFocus = await stockToken();
    const params = boundQuery(reader, {
      stockFocus,
      productId: lowStock.productId,
      warehouse: stockWarehouse.id,
    });
    const calls = jest
      .mocked(fetch)
      .mockClear()
      .mockImplementation(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === '/v1/warehouses') return response({ items: [stockWarehouse] });
        if (path === '/v1/warehouses/' + stockWarehouse.id) return response(stockWarehouse);
        if (path === '/v1/stock') return response({}, status);
        return response({ items: [] });
      });
    const html = await openInventory(reader, params);
    expect(html).not.toContain(stockReturnLabel);
    if (status === 503) {
      expect(linkParams(html, 'تلاش دوباره برای خواندن موجودی', '/inventory')).toEqual(params);
    } else {
      expect(html).toContain('دسترسی ندارید');
      expect(html).not.toMatch(/PRD_|OFR_|stockFocus|انبار مرکزی/);
    }
    for (const [, init] of calls.mock.calls) expect(init?.method).toBe('GET');
  },
);

it('keeps each seller’s selection and worklist private for the same product', async () => {
  const filtersB = { ...stockFilters, offerQ: 'محصول دوم' };
  const first = await stockToken();
  const second = await stockToken(secondReader, secondOffer, filtersB);
  const calls = jest.mocked(fetch).mockClear();
  for (const [active, offer, filters, token, foreign] of [
    [reader, lowStock, stockFilters, first, second],
    [secondReader, secondOffer, filtersB, second, first],
  ] as const) {
    const body = Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8');
    expect(body).not.toContain(offer.id);
    expect(body).not.toContain(filters.offerQ);
    const denied = await renderPage(active, boundQuery(active, { stockFocus: foreign }));
    expect(denied.html).toContain('دسترسی ندارید');
    expect(denied.html).not.toMatch(/OFR_|PRD_|stockFocus|offerQ|name="baseline"/);
    calls
      .mockResolvedValueOnce(response({ items: [offer], nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));
    const { html } = await renderPage(
      active,
      boundQuery(active, {
        stockFocus: token,
        offerQ: 'جست‌وجوی تحمیلی',
        cursor: 'OFR_OLD',
        returnTo: '//invalid.test',
      }),
    );
    expect(html).toContain(offer.id);
    expect(html).not.toContain('invalid.test');
    expect(html).not.toMatch(/جست‌وجوی تحمیلی|OFR_OLD|درخواست شما ثبت شد/);
    expect(linkParams(html, 'بازگشت به فهرست پیشنهادها')).toEqual(boundQuery(active, filters));
    const [url, init] = calls.mock.calls.at(-2)!;
    expect(String(url)).toBe(
      'http://gateway.test/v1/offers?q=' + offer.id + '&productId=' + offer.productId,
    );
    expect(new Headers(init?.headers).get('x-organization-id')).toBe(active.organizationId);
  }
  expect(calls).toHaveBeenCalledTimes(4);
});

it('never substitutes another offer or trusts a foreign seller when the selection goes stale', async () => {
  const stockFocus = await stockToken();
  const calls = jest
    .mocked(fetch)
    .mockClear()
    .mockResolvedValueOnce(response({ items: [{ ...lowStock, id: 'OFR_NEAR' }], nextCursor: null }))
    .mockResolvedValueOnce(
      response({ items: [{ ...secondOffer, id: lowStock.id }], nextCursor: null }),
    );
  for (const message of ['این پیشنهاد در نتایج فعلی پیدا نشد.', 'CONTRACT_MISMATCH']) {
    const { html } = await renderPage(reader, boundQuery(reader, { stockFocus }));
    expect(html).toContain(message);
    expect(html).not.toMatch(/OFR_|name="baseline"|۹٬۰۰۷|درخواست شما ثبت شد/);
    expect(linkParams(html, 'بازگشت به فهرست پیشنهادها')).toEqual(boundQuery(reader, stockFilters));
  }
  expect(calls).toHaveBeenCalledTimes(2);
});

it('resumes the exact stock selection without turning it into a save confirmation', async () => {
  const stockFocus = await stockToken();
  const calls = jest.mocked(fetch).mockClear();
  for (const id of ['OFR_1', 'OFR_2', 'OFR_3']) {
    calls.mockResolvedValueOnce(response({ items: [{ ...lowStock, id }], nextCursor: id }));
  }
  const first = await renderPage(reader, boundQuery(reader, { stockFocus }));
  const next = linkParams(
    first.html,
    'ادامهٔ جست‌وجوی پیشنهاد انتخاب‌شده',
    '/marketplace/offers/continue',
  );
  expect(next.stockFocus).toBe(stockFocus);
  expect(next.focus).toBeUndefined();
  expect(next.resume).toBeTruthy();
  const body = Buffer.from(next.resume!.split('.')[0]!, 'base64url').toString('utf8');
  expect(body).not.toContain(lowStock.id);
  expect(body).not.toContain('"cursor":');
  for (const resume of [next.resume + 'x', stockFocus]) {
    const denied = await renderPage(reader, { ...next, resume }, ContinueOfferPage);
    expect(denied.html).toContain('دسترسی ندارید');
  }
  expect(calls).toHaveBeenCalledTimes(3);
  calls
    .mockResolvedValueOnce(response({ items: [lowStock], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const { html } = await renderPage(reader, next, ContinueOfferPage);
  expect(html).toContain(lowStock.id);
  expect(html).not.toContain('ذخیره‌شده');
  expect(linkParams(html, 'بازگشت به فهرست پیشنهادها')).toEqual(boundQuery(reader, stockFilters));
  expect(String(calls.mock.calls.at(-2)![0])).toContain('&cursor=OFR_3');
});

it.each([401, 403])(
  'clears the selection and filters on a seller gateway denial (%i)',
  async (status) => {
    const stockFocus = await stockToken();
    const calls = jest.mocked(fetch).mockClear().mockResolvedValueOnce(response({}, status));
    const { html } = await renderPage(reader, boundQuery(reader, { stockFocus }));
    expect(html).toContain('دسترسی ندارید');
    expect(html).not.toMatch(/OFR_|PRD_|stockFocus|offerQ|name="baseline"/);
    expect(calls).toHaveBeenCalledTimes(1);
  },
);

it('rejects mismatched, expired and out-of-session selections before any reads', async () => {
  const token = await stockToken();
  const calls = jest.mocked(fetch).mockClear();
  const productId = lowStock.productId;
  for (const [active, stockFocus] of [
    [secondReader, token],
    [{ ...reader, csrfToken: 'new-session' }, token],
    [{ ...reader, subject: 'USR_2' }, token],
    [{ ...reader, accessToken: actingAccessToken('ORG_A', ['OPERATOR']) }, token],
    [session, token],
    [reader, token + 'x'],
    [reader, [token, token]],
    [reader, '//invalid.test'],
  ] satisfies [WebSession, string | string[]][]) {
    const params = boundQuery(active, { productId, stockFocus });
    const inventory = await openInventory(active, params);
    expect(inventory).not.toContain('invalid.test');
    expect(inventory).not.toMatch(/PRD_|OFR_|stockFocus/);
    const { html } = await renderPage(active, params);
    expect(html).toContain('دسترسی ندارید');
    expect(html).not.toContain('invalid.test');
    expect(html).not.toMatch(/PRD_|OFR_|stockFocus|offerQ/);
  }
  for (const fields of [
    { productId: 'PRD_' + '2'.repeat(26) },
    { productId: [productId, productId] },
    { productId, shipmentOrder: 'ORD_OTHER' },
    {},
  ]) {
    const inventory = await openInventory(
      reader,
      boundQuery(reader, { ...fields, stockFocus: token }),
    );
    expect(inventory).not.toMatch(/PRD_|OFR_|stockFocus|ORD_OTHER/);
  }
  for (const fields of [{ focus: token }, { stockFocus: token, focus: token }]) {
    expect((await renderPage(reader, boundQuery(reader, fields))).html).toContain('دسترسی ندارید');
  }
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1000);
  const expired = boundQuery(reader, { productId, stockFocus: token });
  expect(await openInventory(reader, expired)).not.toContain(productId);
  expect((await renderPage(reader, expired)).html).toContain('دسترسی ندارید');
  expect(calls).not.toHaveBeenCalled();
});

it.each([
  actingAccessToken('ORG_B', [], {
    org_ids: ['ORG_A', 'ORG_B'],
    org_roles: ['ORG_A:SUPPLIER', 'ORG_B:OPERATOR'],
  }),
  actingAccessToken('ORG_A', ['SUPPLIER', 'OPERATOR'], {
    realm_access: { roles: ['SYSTEM_ADMIN'] },
  }),
])(
  'keeps the warning without a warehouse link for restricted sellers (case %#)',
  async (accessToken) => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items: [lowStock], nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));
    const { html } = await renderPage({ ...session, accessToken });
    expect(html).toContain('کمتر از حداقل سفارش');
    expect(html).toContain('کسری تا حداقل سفارش: ۳ واحد');
    expect(html).not.toContain('/inventory');
  },
);

it('shows each minimum beside stock and links only eligible published shortages', async () => {
  const items = [
    lowStock,
    { ...lowStock, id: 'OFR_EQUAL', availableQuantity: lowStock.minimumQuantity },
    { ...lowStock, id: 'OFR_ABOVE', availableQuantity: 1235, minimumQuantity: 1234 },
    { ...draft, productId: lowStock.productId, availableQuantity: 0 },
    { ...suspended, productId: lowStock.productId, availableQuantity: 1, minimumQuantity: 5 },
    { ...lowStock, id: 'OFR_WITHDRAWN', status: 'WITHDRAWN' },
    { ...published, id: 'OFR_SHORT' },
  ];
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items, nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const { html } = await renderPage({
    ...session,
    accessToken: actingAccessToken('ORG_A', ['ORGANIZATION_ADMIN']),
  });
  for (const [id, stock, minimum, warning, editable] of [
    [lowStock.id, '۰', '۳', true, true],
    ['OFR_EQUAL', '۳', '۳', false, true],
    ['OFR_ABOVE', '۱٬۲۳۵', '۱٬۲۳۴', false, true],
    [draft.id, '۰', '۳', false, true],
    [suspended.id, '۱', '۵', false, false],
    ['OFR_WITHDRAWN', '۰', '۳', false, false],
    ['OFR_SHORT', '۰', '۳', true, true],
  ] as const) {
    const row = html.split('</tr>').find((part) => part.includes(id))!;
    const stockCell = row.split('</td>')[3]!;
    expect(stockCell).toContain(`حداقل سفارش (${minimum})`);
    expect(stockCell).toContain(`>${stock}<`);
    expect(stockCell.includes('کمتر از حداقل سفارش')).toBe(warning);
    if (warning) {
      expect(stockCell).toContain('کسری تا حداقل سفارش: ۳ واحد');
    } else {
      expect(stockCell).not.toContain('کسری تا حداقل سفارش');
    }
    expect(row.includes('ویرایش پیشنهاد')).toBe(editable);
    expect(row.includes('href="/inventory?')).toBe(id === lowStock.id);
    if (id === lowStock.id) expect(stockCell).toContain(stockLabel);
  }
  expect(html.match(/href="\/inventory\?/g)).toHaveLength(1);
});

it('formats a partial stock shortfall with grouped Persian digits', async () => {
  const offer = { ...published, availableQuantity: 766, minimumQuantity: 2000 };
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [offer], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));

  const { html } = await renderPage();
  expect(html).toContain('کسری تا حداقل سفارش: ۱٬۲۳۴ واحد');
});

it('counts only published offers below their minimum on the current page', async () => {
  const atMinimum = {
    ...published,
    id: 'OFR_EQUAL',
    availableQuantity: published.minimumQuantity,
  };
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(
      response({
        items: [
          published,
          atMinimum,
          { ...suspended, availableQuantity: 0 },
          { ...published, id: 'OFR_WITHDRAWN', status: 'WITHDRAWN' },
          { ...draft, availableQuantity: 0 },
        ],
        nextCursor: draft.id,
      }),
    )
    .mockResolvedValueOnce(response({ simulated: true }))
    .mockResolvedValueOnce(
      response({
        items: [{ ...atMinimum, id: 'OFR_EQUAL_OLDER' }],
        nextCursor: null,
      }),
    )
    .mockResolvedValueOnce(response({ simulated: true }));

  const label = 'پیشنهادهای فعال با موجودی کمتر از حداقل سفارش';
  const first = await renderPage();
  expect(first.html).toContain(`${label}: ۱</p>`);
  const next = await renderPage(session, linkParams(first.html, 'صفحهٔ بعد'));
  expect(next.html).toContain(`${label}: ۰</p>`);
});

it('keeps the published low-stock worklist and product search across pages', async () => {
  const query = { status: 'LOW_STOCK', offerQ: 'OIL' };
  const next = { ...published, id: 'OFR_2', availableQuantity: 2 };
  const calls = jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [published], nextCursor: published.id }))
    .mockResolvedValueOnce(response({ simulated: true }))
    .mockResolvedValueOnce(response({ items: [next], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const first = await renderPage(session, boundQuery(session, query));
  expect(first.html).toContain(published.id);
  expect(first.html).toContain('کمتر از حداقل سفارش (۳)');
  expect(first.html).toContain('کسری تا حداقل سفارش: ۳ واحد');
  expect(linkParams(first.html, 'کمبود موجودی')).toEqual(boundQuery(session, query));
  const later = await renderPage(session, linkParams(first.html, 'صفحهٔ بعد'));
  expect(later.html).toContain(next.id);
  expect(later.html).toContain('کسری تا حداقل سفارش: ۱ واحد');
  expect(linkParams(later.html, 'صفحهٔ نخست')).toEqual(boundQuery(session, query));
  expect(String(calls.mock.calls[2]?.[0])).toBe(
    'http://gateway.test/v1/offers?status=LOW_STOCK&q=OIL&cursor=OFR_PUBLIC',
  );
});

it.each([
  { ...published, id: 'OFR_EQUAL', availableQuantity: published.minimumQuantity },
  { ...published, id: 'OFR_ABOVE', availableQuantity: published.minimumQuantity + 1 },
  { ...draft, availableQuantity: 0 },
  { ...published, id: 'OFR_FOREIGN', supplierOrganizationId: 'ORG_B' },
])('rejects a mixed low-stock page containing $id', async (row) => {
  jest.mocked(fetch).mockResolvedValueOnce(response({ items: [published, row], nextCursor: null }));
  const { html } = await renderPage(session, boundQuery(session, { status: 'LOW_STOCK' }));
  expect(html).toContain('CONTRACT_MISMATCH');
  expect(html).not.toMatch(/OFR_|PRD_|<table/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('clears a blank search without losing the draft filter', async () => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const { html } = await renderPage(
    session,
    boundQuery(session, { status: 'DRAFT', offerQ: '  ' }),
  );
  expect(String(jest.mocked(fetch).mock.calls[0]?.[0])).toBe(
    'http://gateway.test/v1/offers?status=DRAFT',
  );
  expect(html).toContain('پیشنهادی با این وضعیت پیدا نشد');
});

it.each([{ status: 'PRIVATE' }, { status: ['PUBLISHED', 'DRAFT'] }])(
  'rejects malformed seller status locally (case %#)',
  async (params) => {
    const { html } = await renderPage(session, boundQuery(session, params));
    expect(html).toContain('وضعیت انتخاب‌شده معتبر نیست');
    expect(html).not.toMatch(/PRIVATE|<table/);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each([published, { ...draft, id: 'OFR_FOREIGN', supplierOrganizationId: 'ORG_B' }])(
  'withholds the whole filtered page for an out-of-scope offer (case %#)',
  async (row) => {
    jest.mocked(fetch).mockResolvedValueOnce(response({ items: [draft, row], nextCursor: null }));
    const { html } = await renderPage(
      session,
      boundQuery(session, { status: 'DRAFT', offerQ: 'OIL' }),
    );
    expect(html).toContain('CONTRACT_MISMATCH');
    expect(html).not.toMatch(/OFR_|PRD_|<table/);
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it('follows the rendered link past 100 and resets it when the active organization changes', async () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ ...draft, id: 'OFR_' + (200 - i) }));
  const requests = jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items, nextCursor: 'OFR_101' }))
    .mockResolvedValueOnce(response({ simulated: true }))
    .mockResolvedValueOnce(response({ items: [{ ...draft, id: 'OFR_100' }], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }))
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const first = await renderPage();
  const params = linkParams(first.html, 'صفحهٔ بعد');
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

describe('seller offer page history', () => {
  const filters = { status: draft.status, productId: draft.productId, offerQ: 'لنت & PAD' };
  const origin = { returnQ: 'ترمز & +', returnLimit: '50' };
  const list = { ...filters, ...origin };
  const first = { ...draft, id: 'OFR_STEP_1' };
  const second = { ...draft, id: 'OFR_STEP_2' };

  function queuePage(offer: SellerOffer | null, nextCursor: string | null): void {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items: offer ? [offer] : [], nextCursor }))
      .mockResolvedValueOnce(response({ simulated: true }));
  }

  async function thirdPageLink(): Promise<Record<string, string>> {
    queuePage(first, first.id);
    queuePage(second, second.id);
    const start = await renderPage(session, boundQuery(session, list));
    expect(start.html).not.toContain('صفحهٔ قبل');
    const next = linkParams(start.html, 'صفحهٔ بعد');
    expect(next).toEqual(boundQuery(session, { ...list, cursor: first.id }));
    const middle = await renderPage(session, next);
    const third = linkParams(middle.html, 'صفحهٔ بعد');
    expect(third).toMatchObject(boundQuery(session, { ...list, cursor: second.id }));
    return third;
  }

  afterEach(() => {
    for (const [, init] of jest.mocked(fetch).mock.calls) {
      expect(init?.method).toBe('GET');
      expect(init?.cache).toBe('no-store');
    }
  });

  it('walks back through filtered offers and an empty last page without mutating an offer', async () => {
    const third = await thirdPageLink();
    queuePage(draft, draft.id);
    queuePage(null, null);
    queuePage(draft, draft.id);
    queuePage(second, second.id);
    queuePage(first, first.id);

    const forward = await renderPage(session, third);
    const last = await renderPage(session, linkParams(forward.html, 'صفحهٔ بعد'));
    expect(last.html).toContain('به پایان فهرست رسیدید');
    expect(last.html).not.toContain('صفحهٔ بعد');
    expect(last.html).toContain('rel="prev"');
    const back = linkParams(last.html, 'صفحهٔ قبل');
    expect(back).toMatchObject(boundQuery(session, { ...list, cursor: second.id }));
    const restored = await renderPage(session, back);
    expect(linkParams(restored.html, 'صفحهٔ نخست')).toEqual(boundQuery(session, list));
    expect(linkParams(restored.html, 'منتشرشده')).toEqual(
      boundQuery(session, { ...list, status: 'PUBLISHED' }),
    );
    expect(
      linkParams(
        restored.html,
        catalogueReturnLabel,
        '/marketplace/offers',
        '#seller-offer-create',
      ),
    ).toEqual(boundQuery(session, { q: origin.returnQ, limit: origin.returnLimit }));
    const table = restored.html.split('<tbody>')[1]!.split('</tbody>')[0]!;
    expect(table).not.toMatch(
      /name="(?:history|cursor|returnQ|returnLimit)"|[?&](?:amp;)?(?:history|cursor|returnQ|returnLimit)=/,
    );
    expect(table).toContain(`name="csrf" value="${session.csrfToken}"`);
    const stamp = table.match(/name="baseline" value="([^"]+)"/)?.[1];
    const schema = z.object({
      submissionId: z.string(),
      offer: z.unknown(),
      worklist: z.unknown(),
    });
    expect(verifyPayload(session, 'seller-offer', stamp, schema)).toEqual({
      submissionId: table.match(/name="submission" value="([^"]+)"/)?.[1],
      offer: draft,
      worklist: filters,
    });
    const previous = linkParams(restored.html, 'صفحهٔ قبل');
    expect(previous).toEqual(boundQuery(session, { ...list, cursor: first.id }));
    const middle = await renderPage(session, previous);
    const restart = linkParams(middle.html, 'صفحهٔ قبل');
    expect(restart).toEqual(boundQuery(session, list));
    const start = await renderPage(session, restart);
    expect(start.html).toContain(first.id);
    expect(start.html).not.toContain('صفحهٔ قبل');
    const calls = jest.mocked(fetch).mock.calls;
    const cursors = [undefined, first.id, second.id, draft.id, second.id, first.id, undefined];
    expect(calls).toHaveLength(cursors.length * 2);
    for (const [index, cursor] of cursors.entries()) {
      const [url, init] = calls[index * 2]!;
      const query = new URLSearchParams({
        status: filters.status,
        q: filters.offerQ,
        productId: filters.productId,
      });
      if (cursor) query.set('cursor', cursor);
      expect(String(url)).toBe(`http://gateway.test/v1/offers?${query}`);
      expect(new Headers(init?.headers).get('x-organization-id')).toBe(session.organizationId);
    }
  });

  it('restarts the same filters after a previous cursor is rejected without echoing it', async () => {
    const third = await thirdPageLink();
    queuePage(draft, null);
    const end = await renderPage(session, third);
    jest.mocked(fetch).mockResolvedValueOnce(response({ message: 'PRIVATE_DETAIL' }, 400));
    const failed = await renderPage(session, linkParams(end.html, 'صفحهٔ قبل'));
    expect(failed.html).toContain('پیوند این صفحه معتبر نیست');
    expect(failed.html).not.toMatch(
      /OFR_|PRIVATE_DETAIL|صفحهٔ قبل|صفحهٔ بعد|<table|name="baseline"/,
    );
    expect(failed.html).not.toContain(listRetryLabel);
    const restart = linkParams(failed.html, 'صفحهٔ نخست');
    expect(restart).toEqual(boundQuery(session, list));
    queuePage(first, first.id);
    const start = await renderPage(session, restart);
    expect(start.html).toContain(first.id);
    expect(start.html).not.toContain('صفحهٔ قبل');
    expect(fetch).toHaveBeenCalledTimes(9);
  });

  it('rejects altered, repeated or out-of-scope history before any lookup', async () => {
    const third = await thirdPageLink();
    const history = third.history!;
    for (const params of [
      { ...third, history: history + 'x' },
      { ...third, history: [history, history] },
      { ...third, cursor: 'OFR_OTHER' },
      { ...third, cursor: undefined },
      { ...third, status: 'PUBLISHED' },
      { ...third, offerQ: 'other' },
      { ...third, productId: 'PRD_B' },
      { ...third, returnLimit: '10' },
    ]) {
      const { html } = await renderPage(session, params);
      expect(html).toContain('پیوند این صفحه معتبر نیست');
      expect(html).not.toMatch(/OFR_|صفحهٔ قبل|صفحهٔ بعد|<table/);
      expect(linkParams(html, 'صفحهٔ نخست')).not.toHaveProperty('history');
    }
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('drops stale navigation on organization change and rejects history rebound to the new context', async () => {
    const third = await thirdPageLink();
    const other = { ...session, organizationId: 'ORG_B' };
    const rebound = await renderPage(other, { ...third, ctx: pageContext(other) });
    expect(rebound.html).toContain('پیوند این صفحه معتبر نیست');
    expect(rebound.html).not.toMatch(/OFR_|صفحهٔ قبل|صفحهٔ بعد|<table/);
    expect(fetch).toHaveBeenCalledTimes(4);

    queuePage(null, null);
    const switched = await renderPage(other, third);
    expect(switched.html).not.toMatch(/OFR_|PRD_A|ترمز|PAD|صفحهٔ نخست|صفحهٔ قبل|صفحهٔ بعد/);
    const [url, init] = jest.mocked(fetch).mock.calls[4]!;
    expect(String(url)).toBe('http://gateway.test/v1/offers');
    expect(new Headers(init?.headers).get('x-organization-id')).toBe(other.organizationId);
  });

  it('keeps the previous link through a transient retry and stops a repeated next cursor', async () => {
    const third = await thirdPageLink();
    jest.mocked(fetch).mockResolvedValueOnce(response({ message: 'PRIVATE_DETAIL' }, 503));
    const failed = await renderPage(session, third);
    expect(failed.html).not.toMatch(/PRIVATE_DETAIL|صفحهٔ قبل|صفحهٔ بعد|<table/);
    const retry = linkParams(failed.html, listRetryLabel);
    expect(retry).toEqual(third);
    queuePage(first, first.id);
    const restored = await renderPage(session, retry);
    expect(restored.html).not.toContain('صفحهٔ بعد');
    expect(linkParams(restored.html, 'صفحهٔ قبل')).toEqual(
      boundQuery(session, { ...list, cursor: first.id }),
    );
    expect(fetch).toHaveBeenCalledTimes(7);
  });

  it('keeps a bounded trail without labelling the first page as a missing predecessor', async () => {
    const capacity = 16;
    let params = boundQuery(session, list);
    for (let step = 1; step <= capacity + 1; step++) {
      const id = `OFR_STEP_${step}`;
      queuePage({ ...draft, id }, id);
      params = linkParams((await renderPage(session, params)).html, 'صفحهٔ بعد');
    }
    for (let step = capacity + 1; step > 2; step--) {
      queuePage(null, null);
      params = linkParams((await renderPage(session, params)).html, 'صفحهٔ قبل');
      expect(params.cursor).toBe(`OFR_STEP_${step - 1}`);
    }
    queuePage(null, null);
    const oldest = await renderPage(session, params);
    expect(oldest.html).not.toContain('صفحهٔ قبل');
    expect(linkParams(oldest.html, 'صفحهٔ نخست')).toEqual(boundQuery(session, list));
  });
});

it('retries page two after a 503 with GET only and restores the filtered signed editor', async () => {
  const firstOffer = { ...draft, id: 'OFR_Z' };
  const filters = { status: draft.status, productId: draft.productId, offerQ: 'لنت & PAD' };
  const calls = jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [firstOffer], nextCursor: firstOffer.id }))
    .mockResolvedValueOnce(response({ simulated: true }))
    .mockResolvedValueOnce(response({ message: 'PRIVATE_DETAIL' }, 503))
    .mockResolvedValueOnce(response({ items: [draft], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));

  const first = await renderPage(session, boundQuery(session, filters));
  const next = linkParams(first.html, 'صفحهٔ بعد');
  const failed = await renderPage(session, {
    ...next,
    offerQ: `  ${filters.offerQ}  `,
    saved: 'UNTRUSTED',
    q: 'UNRELATED',
  });
  expect(failed.html).toContain('data-error-code="UPSTREAM_503"');
  expect(failed.html).not.toMatch(
    /PRIVATE_DETAIL|UNTRUSTED|UNRELATED|<table|name="baseline"|۹٬۰۰۷/,
  );
  expect(linkParams(failed.html, 'صفحهٔ نخست')).toEqual(boundQuery(session, filters));
  const retry = linkParams(failed.html, listRetryLabel);
  expect(retry).toEqual(boundQuery(session, { ...filters, cursor: firstOffer.id }));

  const { html } = await renderPage(session, retry);
  expect(html).not.toContain(listRetryLabel);
  expect(html).not.toMatch(/OFR_Z|درخواست شما ثبت شد/);
  const table = html.split('<tbody>')[1]!.split('</tbody>')[0]!;
  expect(table).toContain(draft.id);
  expect(table.match(/ویرایش پیشنهاد/g)).toHaveLength(1);
  expect(table).toContain(`name="csrf" value="${session.csrfToken}"`);
  const stamp = table.match(/name="baseline" value="([^"]+)"/)?.[1];
  const schema = z.object({ submissionId: z.string(), offer: z.unknown(), worklist: z.unknown() });
  expect(verifyPayload(session, 'seller-offer', stamp, schema)).toEqual({
    submissionId: table.match(/name="submission" value="([^"]+)"/)?.[1],
    offer: draft,
    worklist: filters,
  });
  expect(calls).toHaveBeenCalledTimes(5);
  const query = new URLSearchParams({
    status: filters.status,
    q: filters.offerQ,
    productId: filters.productId,
    cursor: firstOffer.id,
  });
  for (const [url] of calls.mock.calls.slice(2, 4)) {
    expect(String(url)).toBe(`http://gateway.test/v1/offers?${query}`);
  }
  for (const [, init] of calls.mock.calls) {
    expect(init?.method).toBe('GET');
    expect(init?.cache).toBe('no-store');
    expect(new Headers(init?.headers).get('x-organization-id')).toBe(session.organizationId);
  }
});

it('rechecks seller access and drops the retry filters on an organization switch', async () => {
  const calls = jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({}, 503))
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const query = {
    productId: draft.productId,
    cursor: draft.id,
    offerQ: 'PAD-RETRY-QUERY',
    status: 'DRAFT',
  };
  const failed = await renderPage(session, boundQuery(session, query));
  const retry = linkParams(failed.html, listRetryLabel);
  const denied = await renderPage(
    { ...session, accessToken: actingAccessToken('ORG_A', ['OPERATOR']) },
    retry,
  );
  expect(denied.html).toContain('دسترسی ندارید');
  expect(denied.html).not.toContain(listRetryLabel);
  expect(denied.html).not.toMatch(/OFR_|PRD_|PAD-RETRY-QUERY|name="baseline"/);
  expect(calls).toHaveBeenCalledTimes(1);

  const switched = await renderPage({ ...session, organizationId: 'ORG_B' }, retry);
  expect(switched.html).not.toMatch(/OFR_|PRD_|PAD-RETRY-QUERY|صفحهٔ نخست/);
  const [url, init] = calls.mock.calls[1]!;
  expect(String(url)).toBe('http://gateway.test/v1/offers');
  expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG_B');
});

describe('saved offer lookup', () => {
  const retryLabel = 'جست‌وجوی دوبارهٔ پیشنهاد ذخیره‌شده';
  const target = { offerId: draft.id, productId: draft.productId };
  const cursor = 'OFR_3';
  const lifetime = 60;

  function continuation(active: WebSession): { focus: string; resume: string } {
    return {
      focus: signPayload(active, 'seller-offer-link', { ...target, filters: {} }, lifetime),
      resume: signPayload(active, 'seller-offer-link-cursor', { ...target, cursor }, lifetime),
    };
  }

  it('withholds post-save recovery unless both references are current and match this seller and offer', async () => {
    const other = { ...session, organizationId: 'ORG_B' };
    const { focus } = continuation(session);
    const expired = signPayload(session, 'seller-offer-link', { ...target, filters: {} }, -1);
    const foreign = continuation(other).focus;
    const flash = mintFlash(session, target.offerId, OFFER_SAVED);
    const cases = [
      { saved: expired, [FLASH_PARAM]: flash },
      { saved: foreign, [FLASH_PARAM]: flash },
      { saved: focus + 'x', [FLASH_PARAM]: flash },
      { saved: [focus, focus], [FLASH_PARAM]: flash },
      { saved: focus },
      { saved: focus, [FLASH_PARAM]: flash + 'x' },
      { saved: focus, [FLASH_PARAM]: mintFlash(session, target.offerId, OFFER_SAVED, 0) },
      { saved: focus, [FLASH_PARAM]: mintFlash(other, target.offerId, OFFER_SAVED) },
      { saved: focus, [FLASH_PARAM]: mintFlash(session, published.id, OFFER_SAVED) },
    ];
    for (const params of cases) {
      jest.mocked(fetch).mockResolvedValueOnce(response({}, 503));
      const { html } = await renderPage(session, boundQuery(session, params));
      expect(html).toContain('data-error-code="UPSTREAM_503"');
      expect(html).not.toContain(savedOfferLabel);
      expect(html).not.toMatch(/درخواست شما ثبت شد|focus=|OFR_|۹٬۰۰۷|name="baseline"/);
      expect(linkParams(html, listRetryLabel)).toEqual({});
    }
    expect(fetch).toHaveBeenCalledTimes(cases.length);

    for (const token of [expired, foreign]) {
      const { html } = await renderPage(session, boundQuery(session, { focus: token }));
      expect(html).toContain('دسترسی ندارید');
      expect(html).not.toMatch(/OFR_|PRD_|۹٬۰۰۷|ویرایش پیشنهاد|name="baseline"/);
      expect(html).not.toContain(retryLabel);
    }
    expect(fetch).toHaveBeenCalledTimes(cases.length);
  });

  it.each([401, 403])('hides even valid post-save actions on access failure %i', async (status) => {
    jest.mocked(fetch).mockResolvedValueOnce(response({}, status));
    const { html } = await renderPage(
      session,
      boundQuery(session, {
        saved: continuation(session).focus,
        [FLASH_PARAM]: mintFlash(session, target.offerId, OFFER_SAVED),
      }),
    );
    expect(html).toContain('دسترسی ندارید');
    expect(html).not.toContain(savedOfferLabel);
    expect(html).not.toContain(listRetryLabel);
    expect(html).not.toMatch(/درخواست شما ثبت شد|focus=|OFR_|۹٬۰۰۷|name="baseline"/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])(
    'retries a 503 with GET only and opens the exact editor (resumed %s)',
    async (resumed) => {
      const { focus, resume } = continuation(session);
      const query = boundQuery(session, resumed ? { focus, resume } : { focus });
      const calls = jest
        .mocked(fetch)
        .mockResolvedValueOnce(response({ message: 'PRIVATE_DETAIL' }, 503))
        .mockResolvedValueOnce(response({ items: [published, draft], nextCursor: null }))
        .mockResolvedValueOnce(response({ simulated: true }));

      const Page = resumed ? ContinueOfferPage : SellerOffersPage;
      const failed = await renderPage(
        session,
        { ...query, cursor: 'OFR_9', offerQ: published.id },
        Page,
      );
      expect(failed.html).toContain('data-error-code="UPSTREAM_503"');
      expect(failed.html).not.toMatch(/PRIVATE_DETAIL|OFR_|۹٬۰۰۷|ویرایش پیشنهاد|name="baseline"/);
      expect(calls).toHaveBeenCalledTimes(1);
      const retry = linkParams(
        failed.html,
        retryLabel,
        resumed ? '/marketplace/offers/continue' : '/marketplace/offers',
      );
      expect(retry).toEqual(query);

      const { html } = await renderPage(session, retry, Page);
      expect(html).toContain(draft.id);
      expect(html.match(/ویرایش پیشنهاد/g)).toHaveLength(1);
      expect(html).toContain('name="baseline"');
      expect(html).toContain(`name="csrf" value="${session.csrfToken}"`);
      expect(html).not.toMatch(/OFR_PUBLIC|درخواست شما ثبت شد/);
      expect(html).not.toContain(retryLabel);
      const path = `http://gateway.test/v1/offers?q=${draft.id}&productId=${draft.productId}`;
      const lookup = resumed ? `${path}&cursor=${cursor}` : path;
      expect(calls.mock.calls.slice(0, 2).map(([url]) => String(url))).toEqual([lookup, lookup]);
      expect(calls).toHaveBeenCalledTimes(3);
      for (const [, init] of calls.mock.calls) {
        expect(init?.method).toBe('GET');
        expect(new Headers(init?.headers).get('x-organization-id')).toBe(session.organizationId);
      }
    },
  );

  it('rejects duplicate or orphaned cursors on the original list route too', async () => {
    const { focus, resume } = continuation(session);
    for (const params of [{ focus, resume: [resume, resume] }, { resume }]) {
      const { html } = await renderPage(session, boundQuery(session, params));
      expect(html).toContain('دسترسی ندارید');
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('discloses no offer or retry for foreign, invalid or unbound continuations', async () => {
    const other = { ...session, organizationId: 'ORG_B' };
    const { focus, resume } = continuation(session);
    for (const query of [
      {},
      boundQuery(session, { focus }),
      boundQuery(session, { focus, resume: '' }),
      boundQuery(session, { focus: [focus, focus], resume }),
      {
        ...boundQuery(session, { focus, resume }),
        ctx: [pageContext(session), pageContext(session)],
      },
      boundQuery(other, { focus, resume }),
      { focus, resume },
      boundQuery(session, { focus, resume: continuation(other).resume }),
      boundQuery(session, { focus, resume: resume + 'x' }),
      boundQuery(session, { focus, resume: [resume, resume] }),
      boundQuery(session, { resume }),
    ]) {
      const { html } = await renderPage(session, query, ContinueOfferPage);
      expect(html).toContain('دسترسی ندارید');
      expect(html).not.toMatch(/OFR_|PRD_|۹٬۰۰۷|ویرایش پیشنهاد|name="baseline"/);
      expect(html).not.toContain(retryLabel);
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

it('offers a restart for an unknown or foreign cursor without showing the upstream error', async () => {
  jest.mocked(fetch).mockResolvedValueOnce(response({ message: 'PRIVATE' }, 400));
  const { html } = await renderPage(session, boundQuery(session, { cursor: 'OFR_FOREIGN' }));
  expect(html).toContain('پیوند این صفحه معتبر نیست');
  expect(html).toContain('href="/marketplace/offers"');
  expect(html).not.toMatch(/PRIVATE|FOREIGN|<table|هنوز پیشنهادی/);
  expect(html).not.toContain(listRetryLabel);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([{ cursor: 'a&limit=1' }, { cursor: ['a', 'b'] }])(
  'refuses malformed cursor %# locally',
  async (params) => {
    const { html } = await renderPage(session, boundQuery(session, params));
    expect(html).toContain('پیوند این صفحه معتبر نیست');
    expect(html).not.toContain(listRetryLabel);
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
  expect(html).not.toContain(listRetryLabel);
  expect(html).not.toContain('offer-status-summary');
  expect(html).not.toContain('href="/inventory?');
  expect(html).not.toContain('ویرایش پیشنهاد');
  expect(fetch).toHaveBeenCalledTimes(1);
});

const idle = { kind: 'IDLE' } as const;
const saved = { ...draft, leadTimeDays: 3, minimumQuantity: 1, status: 'PUBLISHED' };
const publishedDraft = { ...draft, status: 'PUBLISHED', revision: nextRevision };

function editorFields(row: string): FormData {
  const form = new FormData();
  for (const [, name, value] of row.matchAll(/<input [^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) {
    form.set(name!, value!);
  }
  return form;
}

async function checkEditor(row: string, offer: SellerOffer): Promise<string> {
  const calls = jest.mocked(fetch);
  const form = editorFields(row);
  form.set('unitPriceMinor', '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۵');
  calls.mockResolvedValueOnce(
    response(
      {
        code: 'CONFLICT',
        message: 'Conflict',
        details: [{ path: 'expectedRevision', code: 'OFFER_REVISION_STALE', message: 'Changed' }],
      },
      409,
    ),
  );
  await expect(submitSellerOffer(idle, form)).resolves.toMatchObject({ kind: 'STALE' });
  const [url, init] = calls.mock.calls.at(-1)!;
  expect(String(url)).toBe('http://gateway.test/v1/offers/' + offer.id);
  expect(init?.method).toBe('PATCH');
  const headers = new Headers(init?.headers);
  expect(headers.get('x-organization-id')).toBe(offer.supplierOrganizationId);
  expect(headers.get('idempotency-key')).toBe(form.get('submission'));
  expect(JSON.parse(String(init?.body))).toEqual({
    unitPriceMinor: '9007199254740995',
    expectedRevision: offer.revision,
    expectedVersion: offer.version,
  });
  return String(form.get('submission'));
}

it('opens each stock row in its own seller scope and drops the previous pin on switch', async () => {
  const other = { ...draft, id: 'OFR_OTHER', productId: 'PRD_B' };
  const switched = { ...session, organizationId: 'ORG_B' };
  const warehouse = { id: 'WHS_1', name: 'انبار مرکزی', createdAt: draft.revision };
  const items = [draft, other].map(({ productId }) => ({
    id: 'SKI_' + productId,
    warehouseId: warehouse.id,
    productId,
    onHandQuantity: 10,
    reservedQuantity: 1,
    availableQuantity: 9,
    updatedAt: draft.revision,
  }));
  async function stockRows(active: WebSession, source = active): Promise<string[]> {
    jest.mocked(currentSession).mockResolvedValue(active);
    const view = await InventoryScreen({
      warehouses: { kind: 'OK', data: { items: [warehouse], hasMore: false, nextCursor: null } },
      selection: {
        warehouse: { kind: 'OK', data: warehouse },
        stock: { kind: 'OK', data: { items, hasMore: false, nextCursor: null } },
      },
      query: { context: pageContext(source), warehouse: warehouse.id, cursor: 'SKI_BEFORE' },
    });
    return renderToStaticMarkup(view).split('<tbody>')[1]!.split('</tr>');
  }
  const calls = jest.mocked(fetch);
  const label = 'مدیریت پیشنهادهای فروش';
  const rows = await stockRows(session);
  expect(calls).not.toHaveBeenCalled();
  async function openRow(active: WebSession, row: string, offer: SellerOffer): Promise<void> {
    const params = linkParams(row, label);
    expect(params).toEqual(boundQuery(active, { productId: offer.productId }));
    const index = calls.mock.calls.length;
    calls
      .mockResolvedValueOnce(response({ items: [offer], nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));
    const { html } = await renderPage(active, params);
    const [url, init] = calls.mock.calls[index]!;
    expect(String(url)).toBe('http://gateway.test/v1/offers?productId=' + offer.productId);
    expect(new Headers(init?.headers).get('x-organization-id')).toBe(active.organizationId);
    const table = html.split('<tbody>')[1]!.split('</tbody>')[0]!;
    expect(table.match(/ویرایش پیشنهاد/g)).toHaveLength(1);
    expect(table).toContain(offer.id);
    await checkEditor(table, offer);
  }
  await openRow(session, rows[0]!, draft);
  await openRow(session, rows[1]!, other);
  const foreign = { ...draft, id: 'OFR_PRIVATE_B', supplierOrganizationId: 'ORG_B' };
  for (const mismatch of [other, foreign]) {
    calls.mockResolvedValueOnce(response({ items: [draft, mismatch], nextCursor: null }));
    const mixed = await renderPage(session, linkParams(rows[0]!, label));
    expect(mixed.html).toContain('CONTRACT_MISMATCH');
    expect(mixed.html).not.toMatch(/OFR_|<table|name="baseline"/);
  }
  expect((await stockRows(switched, session)).join('')).not.toContain(label);
  const index = calls.mock.calls.length;
  calls
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const stale = await renderPage(switched, linkParams(rows[0]!, label));
  expect(stale.html).not.toMatch(/PRD_A|OFR_PRIVATE_A|<summary[^>]*>ویرایش پیشنهاد/);
  const [url, init] = calls.mock.calls[index]!;
  expect(String(url)).toBe('http://gateway.test/v1/offers');
  expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG_B');
  const fresh = await stockRows(switched);
  await openRow(switched, fresh[0]!, foreign);
});

it('binds similar parts to their own signed edit across filtered pages', async () => {
  const parts = ['C', 'B', 'A'].map((suffix, index) => ({
    offer: {
      ...draft,
      id: 'OFR_' + suffix,
      productId: 'PRD_' + suffix,
      version: index + 1,
      revision: new Date(Date.parse(draft.revision) + index).toISOString(),
    },
    product: {
      id: 'PRD_' + suffix,
      name: 'فیلتر روغن سری ' + suffix,
      sku: 'OIL-10' + index,
      status: 'ACTIVE',
    },
  }));
  const calls = jest.mocked(fetch);
  const query = { status: 'DRAFT', offerQ: 'فیلتر روغن' };
  let params = boundQuery(session, query);
  const keys = new Set<string>();
  for (const page of [parts.slice(0, 2), parts.slice(2)]) {
    const nextCursor = page.length === 2 ? page[1]!.offer.id : null;
    calls
      .mockResolvedValueOnce(
        response({
          items: page.map(({ offer }) => offer),
          products: page.map(({ product }) => product).reverse(),
          nextCursor,
        }),
      )
      .mockResolvedValueOnce(response({ simulated: true }));
    const { html } = await renderPage(session, params);
    if (nextCursor) {
      params = linkParams(html, 'صفحهٔ بعد');
      expect(params).toEqual(boundQuery(session, { ...query, cursor: nextCursor }));
    }
    const rows = html.split('<tbody>')[1]!.split('</tbody>')[0]!.split('</tr>');
    for (const { offer, product } of page) {
      const row = rows.find((value) => value.includes(offer.id))!;
      expect(row).toContain(product.name);
      expect(row).toContain(product.sku);
      for (const other of parts) {
        if (other.product.id !== product.id) expect(row).not.toContain(other.product.sku);
      }

      keys.add(await checkEditor(row, offer));
    }
  }
  expect(keys.size).toBe(parts.length);
  expect(calls).toHaveBeenCalledTimes(7);
});

it('keeps the seller offer identifiable when catalogue details are unavailable', async () => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [draft], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const { html } = await renderPage();
  expect(html).toContain(draft.id);
  expect(html).toContain('اطلاعات کالا یا خدمت در دسترس نیست');
});

const activeProduct = {
  id: draft.productId,
  status: 'ACTIVE',
  name: 'عنوان خصوصی',
  sku: 'PRIVATE-SKU',
};

function expectSealedReviewToken(token: string): void {
  const body = Buffer.from(token.split('.')[0]!, 'base64url').toString('utf8');
  expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
}

describe('managed offers and supplier performance', () => {
  const organizationId = 'ORG-SELLER';
  const other = 'ORG-OTHER';
  const owner: WebSession = {
    ...session,
    organizationId,
    accessToken: actingAccessToken(other, [], {
      org_ids: [organizationId, other],
      org_roles: [`${organizationId}:SUPPLIER`, `${other}:SUPPLIER`],
    }),
  };
  const managed = { ...draft, supplierOrganizationId: organizationId };
  const supplier = {
    id: 'SUP_1',
    organizationId,
    displayName: 'تأمین‌کنندهٔ نمونه',
    status: 'ACTIVE',
    capabilities: [],
    qualifiedFor: [],
    registeredAt: '2026-08-01T08:00:00.000Z',
  };
  const label = /مشاهدهٔ عملکرد تأمین‌کننده/;
  const unavailable = 'گزارش عملکرد تأمین‌کننده در دسترس نیست.';

  function offerReads(items: SellerOffer[] = [managed]): void {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items, nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));
  }

  function directory(items: (typeof supplier)[], status = 200): void {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items, nextCursor: null, hasMore: false }, status));
  }

  function expectOwnerReads(): void {
    for (const [, init] of jest.mocked(fetch).mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
      expect(init?.body).toBeUndefined();
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${owner.accessToken}`);
      expect(headers.get('x-organization-id')).toBe(organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
  }

  const backLabel = 'بازگشت به پیشنهادهای فروش';

  function standing(id = supplier.id): void {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ ...supplier, id, qualifications: [], suspensions: [] }))
      .mockResolvedValueOnce(
        response({
          supplierId: id,
          organizationId,
          status: 'MEASURED',
          score: '92.40',
          formulaVersion: 2,
          windowStart: '2026-08-01T00:00:00.000Z',
          windowEnd: '2026-09-01T00:00:00.000Z',
          calculatedAt: '2026-09-01T00:00:00.000Z',
          eligibleSampleCount: 12,
          coverageBp: 10000,
          components: [
            {
              component: 'ON_TIME',
              configuredWeightBp: 10000,
              effectiveWeightBp: 10000,
              componentScoreCentis: 9240,
              sampleCount: 12,
            },
          ],
        }),
      );
  }

  function returnSelection(html: string): Record<string, string> {
    return linkParams(html, backLabel, '/marketplace/offers', '#seller-offers');
  }

  async function openStanding(filters: Record<string, string>): Promise<Record<string, string>> {
    offerReads();
    directory([supplier]);
    const { html } = await renderPage(owner, boundQuery(owner, filters));
    const query = linkParams(html, label, '/suppliers/SUP_1', '#supplier-performance');
    expect(query).toEqual(boundQuery(owner, { fromOffers: expect.any(String) }));
    expectSealedReviewToken(query.fromOffers!);
    return query;
  }

  async function follow(
    active: WebSession,
    query: Record<string, string | string[] | undefined>,
    id = supplier.id,
  ): Promise<string> {
    jest.mocked(currentSession).mockResolvedValueOnce(active);
    const page = await SupplierPage({
      params: Promise.resolve({ id }),
      searchParams: Promise.resolve(query),
    });
    return renderToStaticMarkup(page.props.children);
  }

  it('links all managed offers once to the owner’s measured panel and rejects a tenant switch', async () => {
    offerReads([managed, { ...published, supplierOrganizationId: organizationId }]);
    directory([supplier]);
    const { html } = await renderPage(owner);
    const query = linkParams(html, label, '/suppliers/SUP_1', '#supplier-performance');
    expect(query).toEqual(boundQuery(owner));
    expect(html.match(/#supplier-performance/g)).toHaveLength(1);
    expect(html).not.toContain('امتیاز');
    const anchor = html.match(/<a [^>]*#supplier-performance"[^>]*>/)?.[0];
    expect(anchor).toContain('target="_blank"');
    expect(anchor).toContain('rel="noopener noreferrer"');
    expect(anchor).toMatch(/referrerPolicy="no-referrer"/i);
    expect(jest.mocked(fetch).mock.calls.map(([url]) => String(url))).toEqual([
      'http://gateway.test/v1/offers',
      'http://gateway.test/v1/wallets/provider/disclosure',
      'http://gateway.test/v1/suppliers?limit=200&organizationId=ORG-SELLER',
    ]);

    const switched = await follow({ ...owner, organizationId: other }, query);
    expect(switched).not.toMatch(/supplier-performance|SUP_1|تأمین‌کنندهٔ نمونه/);
    expect(fetch).toHaveBeenCalledTimes(3);

    standing();
    const detail = await follow(owner, query);
    expect(detail).toContain('id="supplier-performance"');
    expect(detail).toContain('۹۲٫۴۰');
    expect(returnSelection(detail)).toEqual(boundQuery(owner));
    expect(
      jest
        .mocked(fetch)
        .mock.calls.slice(3)
        .map(([url]) => String(url)),
    ).toEqual([
      'http://gateway.test/v1/suppliers/SUP_1',
      'http://gateway.test/v1/suppliers/SUP_1/performance',
    ]);
    expectOwnerReads();
  });

  const filters = { status: 'DRAFT' as const, offerQ: 'ترمز & +', productId: managed.productId };
  const list = { ...filters, returnQ: 'قطعه +', returnLimit: '50' };

  it('restores a managed group, its catalogue selection and the previous page after standing review', async () => {
    const history = signPayload(
      owner,
      'seller-offer-history:' + JSON.stringify(list),
      {
        cursors: ['OFR_1', 'OFR_2'],
        truncated: false,
      },
      600,
    );
    const query = await openStanding({
      ...list,
      cursor: 'OFR_2',
      history,
      returnTo: '//outside.test',
    });
    standing();
    const detail = await follow(owner, query);
    expect(detail).not.toContain('outside.test');
    const restored = returnSelection(detail);
    expect(restored).toEqual(
      boundQuery(owner, { ...list, cursor: 'OFR_2', history: expect.any(String) }),
    );
    offerReads();
    directory([supplier]);
    const { html } = await renderPage(owner, restored);
    expect(html).toContain(managed.id);
    expect(linkParams(html, 'صفحهٔ قبل')).toEqual(boundQuery(owner, { ...list, cursor: 'OFR_1' }));
    expectOwnerReads();
  });

  it('keeps the current page when long searches and a full history exceed the sealed token limit', async () => {
    const longList = { ...list, offerQ: '鋼'.repeat(200), returnQ: '品'.repeat(200) };
    const cursors = Array.from({ length: 16 }, (_, i) => 'OFR_' + String(i).padStart(60, '0'));
    const cursor = cursors.at(-1)!;
    const history = signPayload(
      owner,
      'seller-offer-history:' + JSON.stringify(longList),
      {
        cursors,
        truncated: false,
      },
      600,
    );
    const query = await openStanding({ ...longList, cursor, history });
    expect(query.fromOffers!.length).toBeLessThanOrEqual(4096);
    standing();
    const restored = returnSelection(await follow(owner, query));
    expect(restored).toEqual(
      boundQuery(owner, { ...longList, cursor, history: expect.any(String) }),
    );
    offerReads();
    directory([supplier]);
    const { html } = await renderPage(owner, restored);
    expect(linkParams(html, 'صفحهٔ نخست')).toEqual(boundQuery(owner, longList));
    expect(html).not.toContain('صفحهٔ قبل');
    expectOwnerReads();
  });

  it.each(['review', 'save'])(
    'reopens the selected offer and filters after %s without replaying a save',
    async (source) => {
      const selected = { offerId: managed.id, productId: managed.productId, filters };
      const focus =
        source === 'save'
          ? signPayload(owner, 'seller-offer-link', selected, 600)
          : mintReviewFocus(owner, managed, filters);
      const query = await openStanding({ focus });
      standing();
      const restored = returnSelection(await follow(owner, query));
      expect(restored).toEqual(boundQuery(owner, { focus: expect.any(String) }));
      expect(readReviewFocus(owner, restored.focus!)).toEqual(selected);
      offerReads();
      directory([supplier]);
      const { html } = await renderPage(owner, restored);
      expect(html).toContain('پیشنهاد انتخاب‌شده');
      expect(html).not.toContain('پیشنهاد ذخیره‌شده');
      expect(linkParams(html, 'بازگشت به فهرست پیشنهادها')).toEqual(boundQuery(owner, filters));
      expectOwnerReads();
    },
  );

  it('keeps the list fallback when the selected offer no longer exists', async () => {
    const query = await openStanding({ focus: mintReviewFocus(owner, managed, filters) });
    standing();
    const restored = returnSelection(await follow(owner, query));
    jest.mocked(fetch).mockResolvedValueOnce(response({ items: [], nextCursor: null }));
    const { html } = await renderPage(owner, restored);
    expect(html).toContain('این پیشنهاد در نتایج فعلی پیدا نشد.');
    expect(html).not.toMatch(/name="baseline"|supplier-performance/);
    expect(linkParams(html, 'بازگشت به فهرست پیشنهادها')).toEqual(boundQuery(owner, filters));
    expectOwnerReads();
  });

  it('discards malformed, repeated, mixed or misdirected selections and keeps the safe directory fallback', async () => {
    const query = await openStanding(filters);
    const token = query.fromOffers!;
    for (const extra of [
      { fromOffers: '//outside.test' },
      { fromOffers: token + 'x' },
      { fromOffers: [token, token] },
      { fromOffers: mintReviewFocus(owner, managed, filters) },
      { returnTo: 'https://outside.test' },
      { status: 'ACTIVE' },
      { fromStock: token },
    ]) {
      standing();
      const detail = await follow(owner, { ...query, ...extra });
      expect(detail).not.toContain(backLabel);
      expect(detail).not.toMatch(/outside\.test|fromOffers/);
      expect(linkParams(detail, 'بازگشت به فهرست تأمین‌کنندگان', '/suppliers')).toEqual({});
    }
    standing('SUP_2');
    expect(await follow(owner, query, 'SUP_2')).not.toContain(backLabel);
    expectOwnerReads();
  });

  it('rejects a stale login, switched tenant, disabled seller route and expired return', async () => {
    const query = await openStanding(filters);
    const switched = await follow({ ...owner, organizationId: other }, query);
    expect(switched).not.toContain(backLabel);
    expect(fetch).toHaveBeenCalledTimes(3);
    const fresh = { ...owner, csrfToken: 'replacement-login' };
    standing();
    expect(await follow(fresh, boundQuery(fresh, query))).not.toContain(backLabel);
    await jest.mocked(provincePageEnabled).withImplementation(
      (path) => path !== '/marketplace/offers',
      async () => {
        standing();
        expect(await follow(owner, query)).not.toContain(backLabel);
      },
    );
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1000);
    standing();
    expect(await follow(owner, query)).not.toContain(backLabel);
    expectOwnerReads();
  });

  it('keeps a verified selection through transient failures without offering an unverified return', async () => {
    const query = await openStanding(filters);
    jest.mocked(fetch).mockResolvedValueOnce(response({}, 503));
    const missing = await follow(owner, query);
    expect(missing).not.toContain(backLabel);
    const retry = linkParams(
      missing,
      'تلاش دوباره برای دریافت پرونده‌ی تأمین‌کننده',
      '/suppliers/SUP_1',
    );
    expect(retry).toEqual(query);
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ ...supplier, qualifications: [], suspensions: [] }))
      .mockResolvedValueOnce(response({}, 503));
    const detail = await follow(owner, retry);
    expect(linkParams(detail, 'تلاش دوباره برای دریافت عملکرد', '/suppliers/SUP_1')).toEqual(query);
    expect(returnSelection(detail)).toEqual(boundQuery(owner, filters));
    jest.mocked(fetch).mockResolvedValueOnce(response({}, 503));
    const invalid = await follow(owner, { ...query, fromOffers: '//outside.test' });
    expect(invalid).not.toMatch(/outside\.test|fromOffers/);
    expectOwnerReads();
  });

  it('withholds the return when the owner performance read is denied', async () => {
    const query = await openStanding(filters);
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ ...supplier, qualifications: [], suspensions: [] }))
      .mockResolvedValueOnce(response({}, 403));
    const detail = await follow(owner, query);
    expect(detail).not.toContain(backLabel);
    expect(detail).not.toMatch(/fromOffers|تلاش دوباره برای دریافت عملکرد/);
    expectOwnerReads();
  });

  it.each([
    ['missing', [], 200],
    ['foreign', [{ ...supplier, organizationId: other }], 200],
    ['malformed', [{ ...supplier, id: 'SUP_1/other' }], 200],
    ['unavailable', [supplier], 503],
  ] as const)(
    'leaves offers intact for a %s record without inventing performance',
    async (_, items, status) => {
      offerReads();
      directory([...items], status);
      const { html } = await renderPage(owner);
      expect(html).toContain(unavailable);
      expect(html).not.toMatch(/supplier-performance|SUP_1|تأمین‌کنندهٔ نمونه|امتیاز/);
      expect(html).toContain(managed.id);
      expect(html).toContain('name="baseline"');
      expect(fetch).toHaveBeenCalledTimes(3);
      expectOwnerReads();
    },
  );

  it.each(['SYSTEM_ADMIN', 'UNION_ADMIN'])(
    'does not request private performance links for %s without an owner role',
    async (role) => {
      offerReads();
      const accessToken =
        role === 'SYSTEM_ADMIN'
          ? actingAccessToken(organizationId, ['OPERATOR'], { realm_access: { roles: [role] } })
          : actingAccessToken(organizationId, [role]);
      const { html } = await renderPage({ ...owner, accessToken });
      expect(html).toContain(managed.id);
      expect(html).not.toMatch(/supplier-performance|عملکرد تأمین‌کننده/);
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it('skips the directory when the supplier route is disabled', async () => {
    offerReads();
    await jest.mocked(provincePageEnabled).withImplementation(
      (path) => path !== '/suppliers',
      async () => {
        const { html } = await renderPage(owner);
        expect(html).toContain(managed.id);
        expect(html).not.toMatch(/supplier-performance|عملکرد تأمین‌کننده/);
        expect(fetch).toHaveBeenCalledTimes(2);
        expectOwnerReads();
      },
    );
  });
});

describe('seller links to the buyer comparison', () => {
  const label = /مقایسهٔ پیشنهادهای منتشرشده/;
  const returnLabel = /بازگشت به مدیریت پیشنهاد/;
  const exactLookup = `http://gateway.test/v1/offers?q=${published.id}&productId=${published.productId}`;

  function managementQuery(comparison: string): Record<string, string> {
    const query = linkParams(comparison, returnLabel, '/marketplace/offers', '#seller-offers');
    expect(query).toEqual(boundQuery(session, { focus: expect.any(String) }));
    expect(readReviewFocus(session, query.focus!)).toMatchObject({
      offerId: published.id,
      productId: published.productId,
    });
    return query;
  }

  function queueSellerPage(offer: SellerOffer, nextCursor: string | null = null): void {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items: [offer], products: [activeProduct], nextCursor }))
      .mockResolvedValueOnce(response({ simulated: true }));
  }

  async function openComparison(html: string, active: WebSession = session): Promise<string> {
    const query = linkParams(
      html,
      label,
      `/marketplace/${published.productId}`,
      `#offer-${published.id}`,
    );
    expect(query).toEqual(
      boundQuery(session, { from: 'seller-offers', focus: expect.any(String) }),
    );
    jest.mocked(currentSession).mockResolvedValueOnce(active);
    const page = await ProductOffersPage({
      params: Promise.resolve({ productId: published.productId }),
      searchParams: Promise.resolve(query),
    });
    return renderToStaticMarkup((page.props as { children: ReactNode }).children);
  }

  async function emptyComparison(html: string): Promise<string> {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        response({ ...activeProduct, category: 'ترمز', unit: 'جفت', kind: 'GOOD' }),
      )
      .mockResolvedValueOnce(response({ items: [] }))
      .mockResolvedValueOnce(response({ simulated: true }));
    return openComparison(html);
  }

  async function previewReturn(): Promise<Record<string, string>> {
    queueSellerPage(published);
    const { html } = await renderPage();
    return managementQuery(await emptyComparison(html));
  }

  it('links each published row to its own active product without exposing seller data', async () => {
    const other = { ...published, id: 'OFR_OTHER', productId: 'PRD-B' };
    const items = [
      published,
      other,
      draft,
      suspended,
      { ...draft, id: 'OFR_WITHDRAWN', status: 'WITHDRAWN' },
      { ...published, id: 'OFR_UNKNOWN', productId: 'PRD_UNKNOWN' },
      { ...published, id: 'OFR_RESERVED', productId: 'offers' },
    ];
    const products = [
      { ...activeProduct, id: other.productId, sku: 'OTHER' },
      { ...activeProduct, id: 'offers' },
      activeProduct,
    ];
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items, products, nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));

    const { html } = await renderPage();
    const rows = html
      .split('<tbody>')[1]!
      .split('</tbody>')[0]!
      .match(/<tr [\s\S]*?<\/tr>/g)!;
    expect(rows).toHaveLength(items.length);
    for (const [index, offer] of items.entries()) {
      const row = rows[index]!;
      expect(row).toContain(offer.id);
      if (offer !== published && offer !== other) {
        expect(row).not.toMatch(label);
        expect(row).not.toContain('#offer-');
        continue;
      }
      const path = `/marketplace/${offer.productId}`;
      const query = linkParams(row, label, path, `#offer-${offer.id}`);
      expect(query).toEqual({
        ctx: pageContext(session),
        from: 'seller-offers',
        focus: expect.any(String),
      });
      expectSealedReviewToken(query.focus!);
      expect(readReviewFocus(session, query.focus!)).toEqual({
        offerId: offer.id,
        productId: offer.productId,
        filters: {},
      });
      const anchor = row.match(/<a [^>]*href="\/marketplace\/PRD[^"]+"[^>]*>/)?.[0];
      expect(anchor).toContain('target="_blank"');
      expect(anchor).toContain('rel="noopener noreferrer"');
      expect(anchor).toMatch(/referrerPolicy="no-referrer"/i);
      expect(row).toContain('زبانهٔ جدید');
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])(
    'returns to the current version of the exact offer (still published: %s)',
    async (visible) => {
      queueSellerPage(published);
      const { html } = await renderPage();
      const own = { ...published, supplierQualification: 'QUALIFIED' };
      const rival = { ...own, id: 'OFR_PUBLIC_2', supplierOrganizationId: 'ORG-B' };
      const calls = jest.mocked(fetch);
      calls
        .mockResolvedValueOnce(
          response({
            ...activeProduct,
            category: 'ترمز',
            unit: 'جفت',
            kind: 'GOOD',
            offers: [own],
          }),
        )
        .mockResolvedValueOnce(response({ items: visible ? [rival, own] : [rival] }))
        .mockResolvedValueOnce(response({ simulated: true }))
        .mockResolvedValueOnce(response({ items: [], hasMore: false, nextCursor: null }));

      const comparison = await openComparison(html);
      const rows = comparison.match(/<tr [\s\S]*?<\/tr>/g) ?? [];
      const target = rows.find((row) => row.includes(`id="offer-${own.id}"`));
      if (visible) {
        expect(target).toContain(own.supplierOrganizationId);
        expect(target).toContain('ناموجود');
      } else {
        expect(target).toBeUndefined();
      }
      expect(comparison).toContain(`id="offer-${rival.id}"`);
      expect(comparison).not.toMatch(/name="(submission|baseline|csrf)"/);

      const back = managementQuery(comparison);
      const before = calls.mock.calls.length;
      queueSellerPage(
        visible
          ? published
          : { ...published, status: 'WITHDRAWN', revision: nextRevision, version: 2 },
      );
      const returned = await renderPage(session, back);
      expect(String(calls.mock.calls[before]![0])).toBe(exactLookup);
      expect(returned.html).toContain('id="seller-offers"');
      expect(returned.html).toContain('پیشنهاد انتخاب‌شده');
      expect(returned.html).not.toContain('پیشنهاد ذخیره‌شده');
      const table = returned.html.split('<tbody>')[1]!.split('</tbody>')[0]!;
      expect(table).toContain(published.id);
      expect(table.match(/name="baseline"/g) ?? []).toHaveLength(visible ? 1 : 0);
      expect(table).toContain(visible ? 'منتشرشده' : 'پس‌گرفته‌شده');
      if (!visible) expect(table).not.toMatch(label);
      for (const [url, init] of calls.mock.calls) {
        if (String(url) !== exactLookup) expect(String(url)).not.toContain(own.id);
        expect(String(url)).not.toContain(back.focus);
        expect(init?.method).toBe('GET');
        expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG_A');
      }
    },
  );

  it('refuses expired or rebound preview returns before reading seller data', async () => {
    const back = await previewReturn();
    const calls = jest.mocked(fetch).mockClear();
    const switched = { ...session, organizationId: 'ORG_B' };
    const rebound = await renderPage(switched, boundQuery(switched, { focus: back.focus }));
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1000);
    const expired = await renderPage(session, back);
    for (const { html } of [rebound, expired]) {
      expect(html).toContain('دسترسی ندارید');
      expect(html).not.toContain(back.focus);
      expect(html).not.toMatch(/OFR_|PRIVATE-SKU|name="(baseline|submission|csrf)"|ذخیره‌شده/);
    }
    expect(calls).not.toHaveBeenCalled();
  });

  it('refuses a matching ID now owned by another organization without exposing its terms', async () => {
    const back = await previewReturn();
    const calls = jest
      .mocked(fetch)
      .mockClear()
      .mockResolvedValueOnce(
        response({
          items: [{ ...published, supplierOrganizationId: 'ORG_B' }],
          products: [activeProduct],
          nextCursor: null,
        }),
      );
    const { html } = await renderPage(session, back);
    expect(html).toContain('CONTRACT_MISMATCH');
    expect(html).not.toMatch(/OFR_|PRIVATE-SKU|name="(baseline|submission|csrf)"|۹٬۰۰۷|ذخیره‌شده/);
    expect(calls).toHaveBeenCalledTimes(1);
    const [url, init] = calls.mock.calls[0]!;
    expect(String(url)).toBe(exactLookup);
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
    expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG_A');
  });

  it('keeps seller controls but omits comparison when the buyer page is disabled', async () => {
    queueSellerPage(published);
    await jest.mocked(provincePageEnabled).withImplementation(
      (path) => path !== '/marketplace',
      async () => {
        const { html } = await renderPage();
        expect(provincePageEnabled).toHaveBeenCalledWith('/marketplace');
        expect(html).toContain(published.id);
        expect(html).toContain('name="baseline"');
        expect(html).not.toMatch(label);
        expect(html).not.toContain(`href="/marketplace/${published.productId}?`);
        expect(fetch).toHaveBeenCalledTimes(2);
      },
    );
  });

  it('falls back to catalogue navigation when seller management is disabled after opening', async () => {
    queueSellerPage(published);
    const { html } = await renderPage();
    await jest.mocked(provincePageEnabled).withImplementation(
      (path) => path !== '/marketplace/offers',
      async () => {
        const comparison = await emptyComparison(html);
        expect(comparison).not.toMatch(returnLabel);
        expect(comparison).toContain('بازگشت به نتایج جست‌وجو');
      },
    );
  });

  it('rejects a changed organization before reading and respects denied buyer access', async () => {
    queueSellerPage(published);
    const { html } = await renderPage();
    const switched = await openComparison(html, { ...session, organizationId: 'ORG_B' });
    expect(switched).toContain('این پیوند برای سازمان فعلی معتبر نیست');
    expect(fetch).toHaveBeenCalledTimes(2);

    jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(response({}, 403))
      .mockResolvedValueOnce(response({ simulated: true }));
    const denied = await openComparison(html);
    expect(denied).toContain('دسترسی ندارید');
    expect(denied + switched).not.toMatch(returnLabel);
    expect(denied + switched).not.toMatch(/PRIVATE-SKU|OFR_PUBLIC|۹٬۰۰۷|name="submission"/);
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it('locates the exact offer across pages while preserving the original filtered tab history', async () => {
    const filters = {
      status: published.status,
      productId: published.productId,
      offerQ: 'لنت & PAD',
      returnQ: 'ترمز +',
      returnLimit: '50',
    };
    const first = { ...published, id: 'OFR_FIRST' };
    const second = { ...published, id: 'OFR_SECOND' };
    queueSellerPage(first, first.id);
    queueSellerPage(second, second.id);
    queueSellerPage(published);
    const start = await renderPage(session, boundQuery(session, filters));
    const middleQuery = linkParams(start.html, 'صفحهٔ بعد');
    const middle = await renderPage(session, middleQuery);
    const last = await renderPage(session, linkParams(middle.html, 'صفحهٔ بعد'));
    expect(last.html).toContain(published.id);

    const calls = jest.mocked(fetch);
    const before = calls.mock.calls.length;
    calls
      .mockResolvedValueOnce(
        response({
          ...activeProduct,
          name: 'لنت تازه',
          category: 'ترمز',
          unit: 'جفت',
          kind: 'PART',
        }),
      )
      .mockResolvedValueOnce(response({ items: [] }))
      .mockResolvedValueOnce(response({ simulated: true }));
    const comparison = await openComparison(last.html);
    expect(comparison).toContain('لنت تازه');
    expect(comparison).toContain('هیچ پیشنهادی منتشر نشده');
    const back = managementQuery(comparison);
    expect(comparison).not.toContain(filters.offerQ);
    expect(comparison).not.toMatch(/OFR_PUBLIC|۹٬۰۰۷|name="submission"/);
    expect(calls.mock.calls.slice(before).map(([url]) => String(url))).toEqual([
      'http://gateway.test/v1/products/PRD_A',
      'http://gateway.test/v1/products/PRD_A/offers',
      'http://gateway.test/v1/wallets/provider/disclosure',
    ]);

    const startLookup = calls.mock.calls.length;
    calls
      .mockResolvedValueOnce(response({ items: [first], nextCursor: first.id }))
      .mockResolvedValueOnce(response({ items: [second], nextCursor: second.id }))
      .mockResolvedValueOnce(
        response({
          items: [{ ...published, id: 'OFR_NEAR' }, published],
          products: [activeProduct],
          nextCursor: null,
        }),
      )
      .mockResolvedValueOnce(response({ simulated: true }));
    const { html } = await renderPage(session, back);
    expect(
      calls.mock.calls.slice(startLookup, startLookup + 3).map(([url]) => String(url)),
    ).toEqual([
      exactLookup,
      `${exactLookup}&cursor=${first.id}`,
      `${exactLookup}&cursor=${second.id}`,
    ]);
    expect(html).toContain(published.id);
    expect(html).not.toMatch(/OFR_(FIRST|SECOND|NEAR)/);
    expect(html.match(/name="baseline"/g)).toHaveLength(1);
    expect(linkParams(html, 'بازگشت به فهرست پیشنهادها')).toEqual(
      boundQuery(session, {
        status: filters.status,
        offerQ: filters.offerQ,
        productId: filters.productId,
      }),
    );

    const previous = linkParams(last.html, 'صفحهٔ قبل');
    expect(previous).toEqual(middleQuery);
    queueSellerPage(second, second.id);
    const restored = await renderPage(session, previous);
    expect(restored.html).toContain(second.id);
    expect(linkParams(restored.html, 'صفحهٔ قبل')).toEqual(boundQuery(session, filters));
    for (const [, init] of calls.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
      expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG_A');
    }
  });
});

it('opens only the signed editor for the full order-line offer ID within the stock filter', async () => {
  const target = { ...published, id: 'OFR_PART_1', revision: nextRevision, version: 2 };
  const sibling = { ...published, id: 'OFR_PART_2', availableQuantity: published.minimumQuantity };
  const foreign = { ...published, id: 'OFR_PART_3', supplierOrganizationId: 'ORG_B' };
  const calls = jest.mocked(fetch);
  const search = async (
    offerQ: string,
    items: SellerOffer[],
    status = 'LOW_STOCK',
  ): Promise<string> => {
    const index = calls.mock.calls.length;
    calls
      .mockResolvedValueOnce(
        response({ items, nextCursor: null, products: items.length ? [activeProduct] : undefined }),
      )
      .mockResolvedValueOnce(response({ simulated: true }));
    const { html } = await renderPage(session, boundQuery(session, { status, offerQ }));
    const [url, init] = calls.mock.calls[index]!;
    expect(String(url)).toBe(
      'http://gateway.test/v1/offers?status=' + status + '&q=' + offerQ.trim(),
    );
    expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG_A');
    return html;
  };

  const both = await search(activeProduct.sku, [sibling, target], 'PUBLISHED');
  expect(both).toContain('شناسهٔ کامل پیشنهاد');
  expect(both).toContain(sibling.id);
  expect(both).toContain(target.id);
  const result = await search('  ' + target.id + '  ', [target]);
  const table = result.split('<tbody>')[1]!.split('</tbody>')[0]!;
  expect(table).toContain(target.id);
  expect(table).toContain(activeProduct.sku);
  expect(table).not.toContain(sibling.id);
  expect(table.match(/ویرایش پیشنهاد/g)).toHaveLength(1);
  await checkEditor(table, target);

  for (const q of [target.id.slice(0, -1), foreign.id, sibling.id]) {
    const empty = await search(q, []);
    expect(empty).toContain('پیشنهادی با این عبارت پیدا نشد');
    expect(empty).not.toMatch(/<tbody>|<summary|PRIVATE-SKU/);
  }

  calls.mockResolvedValueOnce(
    response({ items: [foreign], products: [activeProduct], nextCursor: null }),
  );
  const { html } = await renderPage(session, boundQuery(session, { offerQ: foreign.id }));
  expect(html).toContain('CONTRACT_MISMATCH');
  expect(html).not.toMatch(/<tbody>|<summary|PRIVATE-SKU/);
});

it.each([
  { products: [{ ...activeProduct, status: 'ARCHIVED' }] },
  { products: [{ ...activeProduct, id: 'PRD_FOREIGN' }] },
  { products: [activeProduct, { ...activeProduct, sku: 'DUPLICATE' }] },
  { products: [{ ...activeProduct, sku: 'INVALID\u202eSKU' }] },
  { products: [activeProduct], supplierOrganizationId: 'ORG_B' },
])(
  'withholds inaccessible or ambiguous catalogue data (case %#)',
  async ({ products, supplierOrganizationId = 'ORG_A' }) => {
    jest.mocked(fetch).mockResolvedValueOnce(
      response({
        items: [{ ...draft, supplierOrganizationId }],
        products,
        nextCursor: null,
      }),
    );
    const { html } = await renderPage();
    expect(html).toContain('CONTRACT_MISMATCH');
    expect(html).not.toMatch(/عنوان خصوصی|PRIVATE-SKU|PRD_|<table/);
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

function signedForm(offer: SellerOffer | null): FormData {
  const { stamp, submissionId } = mintSellerForm(session, offer);
  const form = new FormData();
  form.set('csrf', session.csrfToken);
  form.set('submission', submissionId);
  form.set('baseline', stamp);
  return form;
}

function withdrawalFor(offer: SellerOffer = published): FormData {
  const form = signedForm(offer);
  form.set('withdraw', 'yes');
  return form;
}

function formFor(offer: SellerOffer | null = null): FormData {
  const form = signedForm(offer);
  form.set('unitPriceMinor', '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳');
  form.set('availableQuantity', '۱۲۳۴');
  form.set('leadTimeDays', offer ? String(offer.leadTimeDays) : '۳');
  if (!offer) {
    form.set('publish', 'yes');
    form.set('productId', draft.productId);
    form.set('minimumQuantity', '۱');
  }
  return form;
}

describe('seller writes', () => {
  beforeEach(() => {
    jest.mocked(currentSession).mockResolvedValue(session);
  });

  it.each([
    { code: 'UPSTREAM_503', status: 503, body: { message: 'PRIVATE_DETAIL' } },
    {
      code: 'CONTRACT_MISMATCH',
      status: 200,
      body: { items: [saved, { ...published, supplierOrganizationId: 'ORG_B' }], nextCursor: null },
    },
  ])(
    'reopens the saved offer via scoped GET after a post-save list $code',
    async ({ code, status, body }) => {
      const form = formFor();
      const fresh = { ...saved, revision: nextRevision, availableQuantity: 7 };
      const calls = jest
        .mocked(fetch)
        .mockResolvedValueOnce(response(saved, 201))
        .mockResolvedValueOnce(response(body, status))
        .mockResolvedValueOnce(response({ items: [published, fresh], nextCursor: null }))
        .mockResolvedValueOnce(response({ simulated: true }));
      const redirect = await submitSellerOffer(idle, form).catch(
        (error: Error & { digest: string }) => {
          expect(error.message).toBe('NEXT_REDIRECT');
          return error.digest.split(';')[2];
        },
      );
      if (typeof redirect !== 'string') throw new Error('Missing redirect');
      const url = new URL(redirect, 'http://portal.test');
      expect(url.origin + url.pathname).toBe('http://portal.test/marketplace/offers');
      const params = Object.fromEntries(url.searchParams);
      expect(params).toEqual({
        ...boundQuery(session),
        saved: expect.any(String),
        [FLASH_PARAM]: expect.any(String),
      });

      const failed = await renderPage(session, params);
      expect(failed.html).toContain(`data-error-code="${code}"`);
      expect(failed.html).not.toMatch(
        /درخواست شما ثبت شد|PRIVATE_DETAIL|OFR_|۹٬۰۰۷|<table|name="baseline"/,
      );
      expect(calls).toHaveBeenCalledTimes(2);
      if (status === 503) expect(linkParams(failed.html, listRetryLabel)).toEqual({});
      else expect(failed.html).not.toContain(listRetryLabel);
      const focus = linkParams(failed.html, savedOfferLabel);
      expect(focus).toEqual(boundQuery(session, { focus: params.saved }));

      const { html } = await renderPage(session, focus);
      expect(html).toContain(saved.id);
      expect(html).not.toMatch(/OFR_PUBLIC|درخواست شما ثبت شد/);
      expect(html.match(/ویرایش پیشنهاد/g)).toHaveLength(1);
      const editor = editorFields(html);
      expect(editor.get('csrf')).toBe(session.csrfToken);
      const schema = z.object({
        submissionId: z.string(),
        offer: z.unknown(),
        worklist: z.unknown(),
      });
      expect(verifyPayload(session, 'seller-offer', editor.get('baseline'), schema)).toEqual({
        submissionId: editor.get('submission'),
        offer: fresh,
        worklist: {},
      });
      expect(calls.mock.calls.map(([, init]) => init?.method)).toEqual([
        'POST',
        'GET',
        'GET',
        'GET',
      ]);
      expect(new Headers(calls.mock.calls[0]![1]?.headers).get('idempotency-key')).toBe(
        form.get('submission'),
      );
      expect(calls.mock.calls.slice(1, 3).map(([url]) => String(url))).toEqual([
        'http://gateway.test/v1/offers',
        `http://gateway.test/v1/offers?q=${saved.id}&productId=${saved.productId}`,
      ]);
      for (const [, init] of calls.mock.calls) {
        expect(new Headers(init?.headers).get('x-organization-id')).toBe(session.organizationId);
      }
    },
  );

  const reloadLabel = 'بررسی آخرین وضعیت همین پیشنهاد';
  const conflictFilters = {
    status: 'DRAFT',
    offerQ: 'PRIVATE-SKU',
    productId: draft.productId,
  } as const;
  const exactLookup = `http://gateway.test/v1/offers?q=${draft.id}&productId=${draft.productId}`;

  async function submitEdit(result: Response): Promise<{ html: string; form: FormData }> {
    const editor = sellerForm(session, draft, undefined, conflictFilters);
    const initial = renderToStaticMarkup(editor);
    expect(initial).not.toContain(reloadLabel);
    const form = editorFields(initial);
    form.set('unitPriceMinor', '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۵');
    jest.mocked(fetch).mockResolvedValueOnce(result);
    const state = await submitSellerOffer(idle, form);
    // Static rendering has no action round trip. Supply the real result for this render only.
    jest.spyOn(React, 'useActionState').mockReturnValueOnce([state, jest.fn(), false]);
    const html = renderToStaticMarkup(editor);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(html.match(/<input [^>]*readOnly/gi)).toHaveLength(3);
    return { html, form };
  }

  async function conflictingEdit(): Promise<{
    params: Record<string, string>;
    previous: FormData;
  }> {
    const conflict = response(
      {
        code: 'CONFLICT',
        message: 'Conflict',
        details: [{ path: 'expectedVersion', code: 'OFFER_VERSION_STALE', message: 'Changed' }],
      },
      409,
    );
    const { html: locked, form: previous } = await submitEdit(conflict);
    expect(locked).toMatch(/<button [^>]*disabled[^>]*>ذخیره تغییرات/);
    expect(locked).not.toMatch(/href="[^"]*#/);
    const params = linkParams(locked, reloadLabel);
    expect(params).toEqual(boundQuery(session, { focus: expect.any(String) }));
    expectSealedReviewToken(params.focus!);
    return { params, previous };
  }

  it('recovers the exact offer on a later page after a conflict and submits only the new edit', async () => {
    const current: SellerOffer = {
      ...draft,
      version: 2,
      revision: nextRevision,
      status: 'PUBLISHED',
      unitPriceMinor: '9007199254740997',
      availableQuantity: 17,
      leadTimeDays: 5,
    };
    const { params, previous } = await conflictingEdit();
    const calls = jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items: [published], nextCursor: published.id }))
      .mockResolvedValueOnce(response({ items: [suspended, current], nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));
    const { html } = await renderPage(session, { ...params, offerQ: 'OTHER', cursor: 'OFR_OLD' });
    expect(calls.mock.calls.map(([, init]) => init?.method)).toEqual([
      'PATCH',
      'GET',
      'GET',
      'GET',
    ]);
    const reads = calls.mock.calls.slice(1, 3);
    expect(reads.map(([url]) => String(url))).toEqual([
      exactLookup,
      exactLookup + '&cursor=' + published.id,
    ]);
    for (const [, init] of reads) {
      expect(init?.cache).toBe('no-store');
      expect(new Headers(init?.headers).get('x-organization-id')).toBe(session.organizationId);
    }
    expect(linkParams(html, 'بازگشت به فهرست پیشنهادها')).toEqual(
      boundQuery(session, conflictFilters),
    );
    expect(html).not.toMatch(/ذخیره‌شده|درخواست شما ثبت شد|۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۵/);
    expect(html).not.toContain(previous.get('submission'));
    const row = html.split('<tbody>')[1]!.split('</tbody>')[0]!;
    expect(row).toContain(current.id);
    expect(row).not.toMatch(/OFR_PUBLIC|OFR_2/);
    expect(row).toContain('منتشرشده');
    const reviewed = editorFields(row);
    expect(reviewed.get('unitPriceMinor')).toBe('۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۷');
    expect(reviewed.get('availableQuantity')).toBe('۱۷');
    expect(reviewed.get('leadTimeDays')).toBe('۵');
    expect(reviewed.get('baseline')).not.toBe(previous.get('baseline'));
    expect(reviewed.get('submission')).not.toBe(previous.get('submission'));
    const schema = z.object({
      submissionId: z.string(),
      offer: z.unknown(),
      worklist: z.unknown(),
    });
    expect(verifyPayload(session, 'seller-offer', reviewed.get('baseline'), schema)).toEqual({
      submissionId: reviewed.get('submission'),
      offer: current,
      worklist: conflictFilters,
    });
    await expect(submitSellerOffer(idle, reviewed)).resolves.toEqual({ kind: 'UNCHANGED' });
    expect(fetch).toHaveBeenCalledTimes(4);
    reviewed.set('leadTimeDays', '۶');
    calls.mockResolvedValueOnce(
      response({ ...current, leadTimeDays: 6, version: 3, revision: '2026-10-20T12:00:00.002Z' }),
    );
    await expect(submitSellerOffer(idle, reviewed)).rejects.toThrow('NEXT_REDIRECT');
    expect(calls).toHaveBeenCalledTimes(5);
    const [url, init] = calls.mock.calls[4]!;
    expect(String(url)).toBe('http://gateway.test/v1/offers/' + current.id);
    expect(init?.method).toBe('PATCH');
    expect(new Headers(init?.headers).get('idempotency-key')).toBe(reviewed.get('submission'));
    expect(JSON.parse(String(init?.body))).toEqual({
      leadTimeDays: 6,
      expectedVersion: current.version,
      expectedRevision: current.revision,
    });
  });

  it('keeps only the applied list filters when retrying a stale edit lookup from a later page', async () => {
    const filters = { status: 'DRAFT', offerQ: 'فیلتر روغن' };
    const calls = jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items: [draft], nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }))
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response({ items: [], nextCursor: null }));
    jest.spyOn(React, 'useActionState').mockReturnValueOnce([{ kind: 'STALE' }, jest.fn(), false]);
    const list = await renderPage(
      session,
      boundQuery(session, {
        ...filters,
        offerQ: '  ' + filters.offerQ + '  ',
        cursor: published.id,
      }),
    );
    const params = linkParams(list.html, reloadLabel);
    const unavailable = await renderPage(session, params);
    const retry = linkParams(unavailable.html, 'جست‌وجوی دوبارهٔ پیشنهاد انتخاب‌شده');
    expect(retry).toEqual(params);
    const missing = await renderPage(session, retry);
    expect(missing.html).toContain('این پیشنهاد در نتایج فعلی پیدا نشد.');
    expect(linkParams(missing.html, 'بازگشت به فهرست پیشنهادها')).toEqual(
      boundQuery(session, filters),
    );
    expect(calls.mock.calls.slice(2).map(([url]) => String(url))).toEqual([
      exactLookup,
      exactLookup,
    ]);
    expect(calls.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('continues a stale edit lookup without exposing its cursor or claiming a save', async () => {
    const { params } = await conflictingEdit();
    const calls = jest.mocked(fetch);
    for (const id of ['OFR_1', 'OFR_2', 'OFR_3']) {
      calls.mockResolvedValueOnce(response({ items: [{ ...published, id }], nextCursor: id }));
    }
    const first = await renderPage(session, params);
    expect(first.html).not.toMatch(/ذخیره‌شده|نیازی به ثبت دوباره|name="baseline"/);
    const next = linkParams(
      first.html,
      'ادامهٔ جست‌وجوی پیشنهاد انتخاب‌شده',
      '/marketplace/offers/continue',
    );
    expect(next).toEqual({ ...params, resume: expect.any(String) });
    expectSealedReviewToken(next.resume!);
    const invalid = await renderPage(session, { ...next, resume: params.focus }, ContinueOfferPage);
    expect(invalid.html).toContain('دسترسی ندارید');
    expect(calls).toHaveBeenCalledTimes(4);
    calls.mockResolvedValueOnce(response({ items: [published], nextCursor: null }));
    const { html } = await renderPage(session, next, ContinueOfferPage);
    expect(String(calls.mock.calls.at(-1)![0])).toBe(exactLookup + '&cursor=OFR_3');
    expect(html).toContain('این پیشنهاد در نتایج فعلی پیدا نشد.');
    expect(html).not.toMatch(/OFR_|name="baseline"|۹٬۰۰۷|درخواست شما ثبت شد|ذخیره‌شده/);
    expect(linkParams(html, 'بازگشت به فهرست پیشنهادها')).toEqual(
      boundQuery(session, conflictFilters),
    );
    expect(calls.mock.calls.map(([, init]) => init?.method)).toEqual([
      'PATCH',
      'GET',
      'GET',
      'GET',
      'GET',
    ]);
  });

  it.each([401, 403])(
    'clears stale edit details and filters on denial (%i) without replay',
    async (status) => {
      const { params } = await conflictingEdit();
      const calls = jest.mocked(fetch).mockResolvedValueOnce(response({}, status));
      const { html } = await renderPage(session, params);
      expect(html).toContain('دسترسی ندارید');
      expect(html).not.toMatch(
        /OFR_|PRD_|PRIVATE-SKU|offerQ|name="baseline"|۹٬۰۰۷|درخواست شما ثبت شد/,
      );
      expect(html).not.toContain(params.focus);
      expect(calls.mock.calls.map(([, init]) => init?.method)).toEqual(['PATCH', 'GET']);
      expect(String(calls.mock.calls[1]![0])).toBe(exactLookup);
    },
  );

  it.each([
    ['another product', [{ ...draft, productId: 'PRD_B' }]],
    ['a mixed organization page', [draft, { ...published, supplierOrganizationId: 'ORG_B' }]],
  ] as const)(
    'rejects stale edit results for %s without showing even a partial match',
    async (_, items) => {
      const { params } = await conflictingEdit();
      const calls = jest.mocked(fetch).mockResolvedValueOnce(response({ items, nextCursor: null }));
      const { html } = await renderPage(session, params);
      expect(html).toContain('CONTRACT_MISMATCH');
      expect(html).not.toMatch(/OFR_|PRD_B|name="baseline"|۹٬۰۰۷|درخواست شما ثبت شد/);
      expect(calls.mock.calls.map(([, init]) => init?.method)).toEqual(['PATCH', 'GET']);
    },
  );

  it('rejects a tampered, rebound or unauthorized stale edit link before reading any offers', async () => {
    const { params } = await conflictingEdit();
    for (const [active, focus] of [
      [session, params.focus + 'x'],
      [{ ...session, subject: 'USR_2' }, params.focus],
      [{ ...session, csrfToken: 'new-login' }, params.focus],
      [{ ...session, organizationId: 'ORG_B' }, params.focus],
      [
        { ...session, accessToken: actingAccessToken('ORG_A', ['SUPPLIER', 'AUDITOR']) },
        params.focus,
      ],
    ] as const) {
      const { html } = await renderPage(active, boundQuery(active, { focus }));
      expect(html).toContain('دسترسی ندارید');
      expect(html).not.toMatch(/OFR_|PRD_|PRIVATE-SKU|name="baseline"/);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('shows a newly suspended offer read-only when revisiting a conflicting draft', async () => {
    const { params } = await conflictingEdit();
    const current = { ...draft, status: 'SUSPENDED', revision: nextRevision };
    const calls = jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items: [current], nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));
    const { html } = await renderPage(session, params);
    expect(calls.mock.calls.map(([, init]) => init?.method)).toEqual(['PATCH', 'GET', 'GET']);
    const row = html.split('<tbody>')[1]!.split('</tbody>')[0]!;
    expect(row).toContain(draft.id);
    expect(row).toContain('فقط برای مشاهده');
    expect(row).not.toMatch(/<form|<summary|name="baseline"/);
  });

  it('drops the conflicting product and its terms when the seller organization changes', async () => {
    const switched = { ...session, organizationId: 'ORG_B' };
    const other = {
      ...draft,
      id: 'OFR_PRIVATE_B',
      productId: 'PRD_B',
      supplierOrganizationId: switched.organizationId,
      unitPriceMinor: '130',
      availableQuantity: 4,
      leadTimeDays: 1,
    };
    const { params, previous } = await conflictingEdit();
    const calls = jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items: [other], nextCursor: null }))
      .mockResolvedValueOnce(response({ simulated: true }));
    const { html } = await renderPage(switched, params);
    expect(calls.mock.calls.map(([, init]) => init?.method)).toEqual(['PATCH', 'GET', 'GET']);
    const [url, init] = calls.mock.calls[1]!;
    expect(String(url)).toBe('http://gateway.test/v1/offers');
    expect(new Headers(init?.headers).get('x-organization-id')).toBe(switched.organizationId);
    expect(html).toContain(other.id);
    expect(html).not.toMatch(/PRD_A|OFR_PRIVATE_A|PRIVATE-SKU|۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳|۹٬۰۰۷/);
    expect(html).not.toContain(pageContext(session));
    expect(html).not.toContain(previous.get('baseline'));
    await expect(submitSellerOffer(idle, previous)).resolves.toEqual({ kind: 'STALE' });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('keeps only the same-request retry when an edit is unconfirmed', async () => {
    const { html, form } = await submitEdit(response({}, 503));
    expect(html).toContain('تلاش دوباره با همین مقادیر');
    expect(html).not.toContain(reloadLabel);
    expect(editorFields(html).get('submission')).toBe(form.get('submission'));
  });

  it('refuses edits and publication even with a signed suspended offer', async () => {
    const edit = formFor(suspended);
    edit.set('availableQuantity', '1');
    const publish = signedForm(suspended);
    publish.set('publish', 'yes');
    for (const form of [edit, publish, withdrawalFor(suspended)]) {
      await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'FORBIDDEN' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses withdrawal after a supplier switch or a failed CSRF check', async () => {
    const form = withdrawalFor();
    jest.mocked(currentSession).mockResolvedValueOnce({ ...session, organizationId: 'ORG_B' });
    await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'STALE' });
    form.delete('csrf');
    await expect(submitSellerOffer(idle, form)).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'CSRF',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('accepts withdrawal only as a standalone action on a published offer', async () => {
    const mixed = formFor(published);
    mixed.set('withdraw', 'yes');
    const duplicate = withdrawalFor();
    duplicate.append('withdraw', 'yes');
    const ambiguous = withdrawalFor();
    ambiguous.set('publish', 'yes');
    for (const form of [mixed, duplicate, ambiguous, withdrawalFor(draft)]) {
      await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'INVALID' });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'PUBLISHED' },
    { revision: published.revision },
    { unitPriceMinor: '1' },
    { supplierOrganizationId: 'ORG_B' },
    { version: published.version + 1 },
  ])(
    'keeps withdrawal unconfirmed for a mismatched receipt %j and retries exactly',
    async (mismatch) => {
      const withdrawn = { ...published, status: 'DRAFT', revision: nextRevision };
      const calls = jest
        .mocked(fetch)
        .mockResolvedValueOnce(response({ ...withdrawn, ...mismatch }))
        .mockResolvedValueOnce(response(withdrawn));
      const form = withdrawalFor();
      const held = await submitSellerOffer(idle, form);
      expect(held).toMatchObject({ kind: 'UNCONFIRMED' });
      await expect(submitSellerOffer(held, form)).rejects.toThrow('NEXT_REDIRECT');
      expect(calls).toHaveBeenCalledTimes(2);
      for (const [url, init] of calls.mock.calls) {
        expect(String(url)).toBe('http://gateway.test/v1/offers/' + published.id);
        expect(init?.method).toBe('PATCH');
        const headers = new Headers(init?.headers);
        expect(headers.get('idempotency-key')).toBe(form.get('submission'));
        expect(headers.get('x-organization-id')).toBe(session.organizationId);
        expect(JSON.parse(String(init?.body))).toStrictEqual({
          status: 'DRAFT',
          expectedRevision: published.revision,
        });
      }
    },
  );

  describe.each([
    { action: 'create', offer: null },
    { action: 'edit', offer: draft },
  ])('$action', ({ offer }) => {
    it.each(['0', '000', ' ۰۰۰ ', '٠٠٠', '0۰٠'])(
      'rejects a zero price (%s) before dispatch',
      async (price) => {
        const form = formFor(offer);
        form.set('unitPriceMinor', price);
        await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'INVALID' });
        expect(fetch).not.toHaveBeenCalled();
      },
    );
  });

  it('creates an offer with zero stock and an exact padded price above the safe integer limit', async () => {
    const form = formFor();
    form.set('unitPriceMinor', '۰۰۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳');
    form.set('availableQuantity', '٠٠٠');
    const calls = jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ ...saved, availableQuantity: 0 }, 201));
    await expect(submitSellerOffer(idle, form)).rejects.toThrow('NEXT_REDIRECT');
    expect(JSON.parse(String(calls.mock.calls[0]![1]?.body))).toMatchObject({
      unitPriceMinor: '9007199254740993',
      availableQuantity: 0,
    });
  });

  it.each([undefined, 0, '1', 2, 99])(
    'keeps a fresh creation unconfirmed for receipt version %p',
    async (version) => {
      const form = formFor();
      const calls = jest.mocked(fetch).mockResolvedValueOnce(response({ ...saved, version }, 201));
      const held = await submitSellerOffer(idle, form);
      expect(calls).toHaveBeenCalledTimes(1);
      expect(held).toMatchObject({
        kind: 'UNCONFIRMED',
        submissionId: form.get('submission'),
        values: calls.mock.calls[0]![1]?.body,
      });
    },
  );

  it.each([{ choices: [] }, { choices: ['true'] }, { choices: ['no', 'yes'] }])(
    'rejects ambiguous creation intent ($choices)',
    async ({ choices }) => {
      const form = formFor();
      form.delete('publish');
      for (const choice of choices) form.append('publish', choice);
      await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'INVALID' });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['no', 'DRAFT', 'PUBLISHED'],
    ['yes', 'PUBLISHED', 'DRAFT'],
  ])(
    'holds a lost creation (publish=%s) until the matching status returns',
    async (intent, status, wrong) => {
      const form = formFor();
      form.set('publish', intent);
      const calls = jest
        .mocked(fetch)
        .mockRejectedValueOnce(new Error('response lost'))
        .mockResolvedValueOnce(response({ ...saved, status: wrong }, 201))
        .mockResolvedValueOnce(response({ ...saved, status }, 201));
      const held = await submitSellerOffer(idle, form);
      expect(held).toMatchObject({ kind: 'UNCONFIRMED', publish: intent === 'yes' });
      form.set('publish', intent === 'yes' ? 'no' : 'yes');
      const blocked = await submitSellerOffer(held, form);
      expect(blocked).toEqual(held);
      expect(calls).toHaveBeenCalledTimes(1);
      form.set('publish', intent);
      const mismatched = await submitSellerOffer(blocked, form);
      expect(mismatched).toEqual(held);
      await expect(submitSellerOffer(mismatched, form)).rejects.toThrow('NEXT_REDIRECT');
      expect(calls).toHaveBeenCalledTimes(3);
      for (const [, init] of calls.mock.calls) {
        expect(init?.body).toBe(calls.mock.calls[0]![1]?.body);
        expect(JSON.parse(String(init?.body))).toMatchObject({ publish: intent === 'yes' });
        expect(new Headers(init?.headers).get('idempotency-key')).toBe(form.get('submission'));
      }
    },
  );

  it('holds a lost creation through a version-2 replay until version 1 confirms it', async () => {
    const form = formFor();
    const calls = jest
      .mocked(fetch)
      .mockRejectedValueOnce(new Error('response lost'))
      .mockResolvedValueOnce(response({ ...saved, version: 2 }, 201))
      .mockResolvedValueOnce(response(saved, 201));
    const held = await submitSellerOffer(idle, form);
    expect(held).toMatchObject({
      kind: 'UNCONFIRMED',
      submissionId: form.get('submission'),
      values: calls.mock.calls[0]![1]?.body,
    });
    const replay = await submitSellerOffer(held, form);
    expect(replay).toEqual(held);
    await expect(submitSellerOffer(replay, form)).rejects.toThrow('NEXT_REDIRECT');
    expect(calls).toHaveBeenCalledTimes(3);
    for (const [, init] of calls.mock.calls) {
      expect(init).toMatchObject({ method: 'POST', body: calls.mock.calls[0]![1]?.body });
      expect(new Headers(init?.headers).get('idempotency-key')).toBe(form.get('submission'));
    }
  });

  it('binds duplicate publish submissions to one key and fresh forms to a new key', async () => {
    const calls = jest.mocked(fetch).mockImplementation(async () => response(saved, 201));
    const form = formFor();
    for (const submission of [form, form, formFor()]) {
      await expect(submitSellerOffer(idle, submission)).rejects.toThrow('NEXT_REDIRECT');
    }
    const keys = calls.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get('idempotency-key'),
    );
    expect(keys.slice(0, 2)).toEqual([form.get('submission'), form.get('submission')]);
    expect(keys[2]).toBeTruthy();
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('submits only A’s restored terms after switching A to B and back and pins an uncertain draft to A', async () => {
    let active = changeOfferDraft(initialOfferDraft(null), { productId: draft.productId });
    active = changeOfferDraft(active, { name: 'unitPriceMinor', value: '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳' });
    active = changeOfferDraft(active, { name: 'availableQuantity', value: '۱۲۳۴' });
    active = changeOfferDraft(active, { name: 'minimumQuantity', value: '۳' });
    active = changeOfferDraft(active, { name: 'leadTimeDays', value: '۲' });
    active = changeOfferDraft(active, { productId: 'PRD_B' });
    expect(active.values).toEqual({
      unitPriceMinor: '',
      availableQuantity: '',
      minimumQuantity: '۱',
      leadTimeDays: '',
    });
    active = changeOfferDraft(active, { name: 'unitPriceMinor', value: '۱۲۰' });
    active = changeOfferDraft(active, { name: 'availableQuantity', value: '۹' });
    active = changeOfferDraft(active, { name: 'minimumQuantity', value: '۲' });
    active = changeOfferDraft(active, { name: 'leadTimeDays', value: '۰' });
    active = changeOfferDraft(active, { productId: draft.productId });

    const form = signedForm(null);
    form.set('publish', 'no');
    form.set('productId', active.productId);
    for (const [name, value] of Object.entries(active.values)) form.set(name, value);
    const calls = jest.mocked(fetch).mockResolvedValueOnce(response({}, 503));
    const held = await submitSellerOffer(idle, form);
    expect(held).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    expect(JSON.parse(String(calls.mock.calls[0]![1]?.body))).toEqual({
      productId: draft.productId,
      unitPriceMinor: draft.unitPriceMinor,
      currency: 'IRR',
      availableQuantity: draft.availableQuantity,
      minimumQuantity: draft.minimumQuantity,
      leadTimeDays: draft.leadTimeDays,
      publish: false,
    });
    form.set('productId', 'PRD_B');
    await expect(submitSellerOffer(held, form)).resolves.toEqual(held);
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('replays the exact publication under the same key and pin after an uncertain send', async () => {
    const calls = jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response(saved, 201));
    const form = formFor();
    const held = await submitSellerOffer(idle, form);
    expect(held).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    form.set('availableQuantity', '0');
    const blocked = await submitSellerOffer(held, form);
    expect(blocked).toEqual(held);
    expect(fetch).toHaveBeenCalledTimes(1);
    form.set('availableQuantity', '1234');
    await expect(submitSellerOffer(blocked, form)).rejects.toThrow('NEXT_REDIRECT');
    expect(calls).toHaveBeenCalledTimes(2);
    for (const [url, init] of calls.mock.calls) {
      expect(String(url)).toBe('http://gateway.test/v1/offers');
      expect(init).toMatchObject({ method: 'POST', redirect: 'manual', cache: 'no-store' });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG_A');
      expect(headers.get('idempotency-key')).toBe(form.get('submission'));
      expect(JSON.parse(String(init?.body))).toEqual({
        productId: 'PRD_A',
        unitPriceMinor: draft.unitPriceMinor,
        currency: 'IRR',
        publish: true,
        availableQuantity: 1234,
        minimumQuantity: 1,
        leadTimeDays: 3,
      });
    }
  });

  it.each([
    ['availableQuantity', '۰', { availableQuantity: 0 }],
    ['unitPriceMinor', '٠٩٠٠٧١٩٩٢٥٤٧٤٠٩٩٥', { unitPriceMinor: '9007199254740995' }],
    ['publish', 'yes', { status: 'PUBLISHED' }],
  ] as const)(
    'sends only the requested %s change to the signed offer',
    async (name, value, patch) => {
      const offer =
        name === 'publish'
          ? draft
          : { ...published, version: 2, availableQuantity: draft.availableQuantity };
      const form = formFor(offer);
      form.set(name, value);
      const calls = jest.mocked(fetch).mockResolvedValueOnce(
        response({
          ...offer,
          ...patch,
          version: name === 'unitPriceMinor' ? offer.version + 1 : offer.version,
          revision: nextRevision,
        }),
      );
      await expect(submitSellerOffer(idle, form)).rejects.toThrow('NEXT_REDIRECT');
      const [url, init] = calls.mock.calls[0]!;
      expect(String(url)).toBe('http://gateway.test/v1/offers/' + offer.id);
      expect(init?.method).toBe('PATCH');
      expect(new Headers(init?.headers).get('idempotency-key')).toBe(form.get('submission'));
      expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG_A');
      expect(JSON.parse(String(init?.body))).toEqual({
        ...patch,
        expectedRevision: offer.revision,
        ...(name === 'unitPriceMinor' ? { expectedVersion: offer.version } : {}),
      });
    },
  );

  it.each([
    ['unitPriceMinor', '110', { unitPriceMinor: '110' }],
    ['leadTimeDays', '۷', { leadTimeDays: 7 }],
  ] as const)(
    'uses the signed version and refuses stale %s without a blind retry',
    async (name, value, patch) => {
      const offer = {
        ...published,
        unitPriceMinor: '100',
        availableQuantity: draft.availableQuantity,
      };
      const form = formFor(offer);
      form.set('unitPriceMinor', offer.unitPriceMinor);
      form.set(name, value);
      form.set('expectedVersion', '2');
      await expect(submitSellerOffer(idle, form)).resolves.toMatchObject({ kind: 'INVALID' });
      expect(fetch).not.toHaveBeenCalled();
      form.delete('expectedVersion');
      const calls = jest.mocked(fetch).mockResolvedValueOnce(
        response(
          {
            code: 'CONFLICT',
            message: 'Conflict',
            details: [{ path: 'expectedVersion', code: 'OFFER_VERSION_STALE', message: 'Changed' }],
          },
          409,
        ),
      );
      await expect(submitSellerOffer(idle, form)).resolves.toMatchObject({ kind: 'STALE' });
      expect(calls).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(calls.mock.calls[0]![1]?.body))).toEqual({
        ...patch,
        expectedRevision: offer.revision,
        expectedVersion: 1,
      });
    },
  );

  it.each([
    [10_000_001, '۱۰۰۰۰۰۰۱'],
    [2_147_483_647, '۲۱۴۷۴۸۳۶۴۷'],
  ] as const)(
    'retries a price change without redeclaring %i restored units',
    async (availableQuantity, displayed) => {
      const offer = { ...published, availableQuantity };
      const unitPriceMinor = '9007199254740995';
      const form = formFor(offer);
      form.set('unitPriceMinor', '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۵');
      form.set('availableQuantity', displayed);
      const calls = jest
        .mocked(fetch)
        .mockResolvedValueOnce(response({}, 503))
        .mockResolvedValueOnce(
          response({ ...offer, unitPriceMinor, version: 2, revision: nextRevision }),
        );
      const held = await submitSellerOffer(idle, form);
      expect(held).toMatchObject({ kind: 'UNCONFIRMED' });
      await expect(submitSellerOffer(held, form)).rejects.toThrow('NEXT_REDIRECT');
      expect(calls).toHaveBeenCalledTimes(2);
      for (const [, init] of calls.mock.calls) {
        expect(new Headers(init?.headers).get('idempotency-key')).toBe(form.get('submission'));
        expect(JSON.parse(String(init?.body))).toEqual({
          unitPriceMinor,
          expectedRevision: offer.revision,
          expectedVersion: offer.version,
        });
      }
    },
  );

  it.each([null, { ...published, availableQuantity: 10_000_001 }])(
    'refuses a new above-limit declaration before dispatch (case %#)',
    async (offer) => {
      const form = formFor(offer);
      form.set('availableQuantity', '۱۰۰۰۰۰۰۲');
      await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'INVALID' });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it('replays the original stock revision and key from a form predating delivery edits', async () => {
    const calls = jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response({ ...draft, availableQuantity: 0, revision: nextRevision }));
    const form = formFor(draft);
    form.delete('leadTimeDays');
    form.set('availableQuantity', '0');
    const held = await submitSellerOffer(idle, form);
    expect(held).toMatchObject({ kind: 'UNCONFIRMED' });
    await expect(submitSellerOffer(held, form)).rejects.toThrow('NEXT_REDIRECT');
    expect(calls).toHaveBeenCalledTimes(2);
    for (const [, init] of calls.mock.calls) {
      expect(new Headers(init?.headers).get('idempotency-key')).toBe(form.get('submission'));
      expect(JSON.parse(String(init?.body))).toEqual({
        availableQuantity: 0,
        expectedRevision: draft.revision,
      });
    }
  });

  it.each([
    { unitPriceMinor: '900' },
    { availableQuantity: 0 },
    { status: 'WITHDRAWN' },
    { minimumQuantity: 1500 },
    { leadTimeDays: 350 },
  ])(
    'keeps publication unconfirmed on mismatched terms %j and retries the signed request',
    async (change) => {
      const calls = jest
        .mocked(fetch)
        .mockResolvedValueOnce(response({ ...publishedDraft, ...change }))
        .mockResolvedValueOnce(response(publishedDraft));
      const form = formFor(draft);
      form.set('publish', 'yes');
      const held = await submitSellerOffer(idle, form);
      expect(held).toMatchObject({ kind: 'UNCONFIRMED' });
      await expect(submitSellerOffer(held, form)).rejects.toThrow('NEXT_REDIRECT');
      expect(calls).toHaveBeenCalledTimes(2);
      for (const [, init] of calls.mock.calls) {
        expect(new Headers(init?.headers).get('idempotency-key')).toBe(form.get('submission'));
        expect(JSON.parse(String(init?.body))).toEqual({
          status: 'PUBLISHED',
          expectedRevision: draft.revision,
        });
      }
    },
  );

  it('confirms a committed publication replay against the originally listed terms', async () => {
    const calls = jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ items: [draft], nextCursor: null }))
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response(publishedDraft));
    const listed = await listSellerOffers(session);
    if (listed.kind !== 'OK') throw new Error('Expected seller offers');
    expect(listed.data.items).toEqual([draft]);
    const form = formFor(listed.data.items[0]!);
    form.set('publish', 'yes');
    const held = await submitSellerOffer(idle, form);
    expect(held).toMatchObject({ kind: 'UNCONFIRMED' });
    await expect(submitSellerOffer(held, form)).rejects.toThrow('NEXT_REDIRECT');
    expect(calls).toHaveBeenCalledTimes(3);
    for (const [url, init] of calls.mock.calls.slice(1)) {
      expect(String(url)).toBe('http://gateway.test/v1/offers/' + draft.id);
      expect(init?.method).toBe('PATCH');
      const headers = new Headers(init?.headers);
      expect(headers.get('idempotency-key')).toBe(form.get('submission'));
      expect(headers.get('x-organization-id')).toBe('ORG_A');
      expect(JSON.parse(String(init?.body))).toEqual({
        status: 'PUBLISHED',
        expectedRevision: draft.revision,
      });
    }
  });

  it.each([{ leadTimeDays: 7 }, { version: draft.version }, { supplierOrganizationId: 'ORG_B' }])(
    'keeps draft delivery unconfirmed on mismatch %j and replays the same edit',
    async (mismatch) => {
      const offer = { ...draft, leadTimeDays: 7 };
      const updated = {
        ...offer,
        leadTimeDays: 2,
        version: offer.version + 1,
        revision: nextRevision,
      };
      const calls = jest
        .mocked(fetch)
        .mockResolvedValueOnce(response({ ...updated, ...mismatch }))
        .mockResolvedValueOnce(response(updated));
      const form = formFor(offer);
      form.set('leadTimeDays', '۲');
      const held = await submitSellerOffer(idle, form);
      expect(held).toMatchObject({ kind: 'UNCONFIRMED' });
      form.set('leadTimeDays', '۳');
      await expect(submitSellerOffer(held, form)).resolves.toEqual(held);
      expect(calls).toHaveBeenCalledTimes(1);
      form.set('leadTimeDays', '۲');
      await expect(submitSellerOffer(held, form)).rejects.toThrow('NEXT_REDIRECT');
      expect(calls).toHaveBeenCalledTimes(2);
      for (const [, init] of calls.mock.calls) {
        expect(new Headers(init?.headers).get('idempotency-key')).toBe(form.get('submission'));
        expect(JSON.parse(String(init?.body))).toEqual({
          leadTimeDays: 2,
          expectedRevision: offer.revision,
          expectedVersion: offer.version,
        });
      }
    },
  );

  it('increments the version once when publishing with a new price and same-day delivery', async () => {
    const form = formFor(draft);
    form.set('publish', 'yes');
    form.set('unitPriceMinor', '۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۵');
    form.set('leadTimeDays', '۰');
    const terms = { unitPriceMinor: '9007199254740995', leadTimeDays: 0 };
    const calls = jest
      .mocked(fetch)
      .mockResolvedValueOnce(response({ ...publishedDraft, ...terms, version: draft.version + 1 }));
    await expect(submitSellerOffer(idle, form)).rejects.toThrow('NEXT_REDIRECT');
    expect(JSON.parse(String(calls.mock.calls[0]![1]?.body))).toEqual({
      ...terms,
      status: 'PUBLISHED',
      expectedRevision: draft.revision,
      expectedVersion: draft.version,
    });
  });

  it.each([
    ['minimumQuantity', '4'],
    ['leadTimeDays', '۳۶۶'],
    ['leadTimeDays', '-1'],
    ['leadTimeDays', '1.5'],
    ['leadTimeDays', ''],
  ])('refuses invalid %s=%s on publication', async (field, value) => {
    const form = formFor(draft);
    form.set('publish', 'yes');
    form.set(field, value);
    await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'INVALID' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['availableQuantity', '0'],
    ['leadTimeDays', '۰'],
    ['publish', 'yes'],
    ['withdraw', 'yes'],
  ])(
    'rejects a posted revision and refuses stale %s without retrying against a newer offer',
    async (field, value) => {
      const form = field === 'withdraw' ? withdrawalFor() : formFor(draft);
      form.set(field, value);
      form.set('expectedRevision', nextRevision);
      await expect(submitSellerOffer(idle, form)).resolves.toMatchObject({ kind: 'INVALID' });
      expect(fetch).not.toHaveBeenCalled();
      form.delete('expectedRevision');
      jest.mocked(fetch).mockResolvedValueOnce(
        response(
          {
            code: 'CONFLICT',
            message: 'Conflict',
            details: [
              { path: 'expectedRevision', code: 'OFFER_REVISION_STALE', message: 'Changed' },
            ],
          },
          409,
        ),
      );
      await expect(submitSellerOffer(idle, form)).resolves.toMatchObject({ kind: 'STALE' });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('does not confirm a different supplier, target or price on a successful HTTP response', async () => {
    for (const other of [
      { version: 1 },
      { version: 3 },
      { revision: draft.revision },
      { supplierOrganizationId: 'ORG_B' },
      { id: 'OFR_B' },
      { unitPriceMinor: '1' },
    ]) {
      jest.mocked(fetch).mockResolvedValueOnce(
        response({
          ...draft,
          revision: nextRevision,
          version: 2,
          unitPriceMinor: '2',
          ...other,
        }),
      );
      const form = formFor(draft);
      form.set('unitPriceMinor', '2');
      await expect(submitSellerOffer(idle, form)).resolves.toMatchObject({ kind: 'UNCONFIRMED' });
    }
  });

  it('refuses foreign, substituted, switched and expired edits locally', async () => {
    expect(() => mintSellerForm(session, { ...draft, supplierOrganizationId: 'ORG_B' })).toThrow();
    const form = formFor(draft);
    form.set('publish', 'yes');
    const mixed = formFor(published);
    mixed.set('baseline', String(form.get('baseline')));
    await expect(submitSellerOffer(idle, mixed)).resolves.toMatchObject({ kind: 'STALE' });
    jest.mocked(currentSession).mockResolvedValueOnce({ ...session, organizationId: 'ORG_B' });
    await expect(submitSellerOffer(idle, form)).resolves.toMatchObject({ kind: 'STALE' });
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600000);
    await expect(submitSellerOffer(idle, form)).resolves.toMatchObject({ kind: 'STALE' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses CSRF, unchanged and duplicate inputs before dispatch', async () => {
    const form = formFor(draft);
    await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'UNCHANGED' });
    form.append('leadTimeDays', '۳');
    await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'INVALID' });
    form.set('leadTimeDays', '۲');
    form.append('unitPriceMinor', '9');
    await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'INVALID' });
    form.set('csrf', 'wrong');
    await expect(submitSellerOffer(idle, form)).resolves.toMatchObject({
      kind: 'REFUSED',
      reason: 'CSRF',
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['unitPriceMinor', '1.2'],
    ['unitPriceMinor', '9223372036854775808'],
    ['availableQuantity', '10000001'],
    ['availableQuantity', '-1'],
    ['minimumQuantity', '0'],
    ['leadTimeDays', '366'],
    ['productId', '../x'],
    ['supplierOrganizationId', 'ORG_B'],
  ])('rejects invalid %s (%s)', async (name, value) => {
    const form = formFor();
    form.set(name, value);
    await expect(submitSellerOffer(idle, form)).resolves.toEqual({ kind: 'INVALID' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

const product = { id: 'PRD_1', name: 'لنت', category: 'ترمز', unit: 'جفت', sku: 'A-1' };
const catalogueRetryLabel = 'جست‌وجوی دوبارهٔ کالا و خدمت';
const catalogueReturnLabel = 'بازگشت به نتایج جست‌وجوی کالا و خدمت';

function prepareCatalogue(): void {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [draft], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
}

it('returns from organization offers to the same catalogue search and switches products with GET only', async () => {
  const search = { q: 'لنت & +', limit: '50' };
  const origin = { returnQ: search.q, returnLimit: search.limit };
  const choices = [
    { ...product, id: draft.productId },
    { ...product, id: 'PRD_B', sku: 'B-2' },
  ];
  prepareCatalogue();
  jest.mocked(fetch).mockResolvedValueOnce(response({ items: choices }));
  const results = await renderPage(
    session,
    boundQuery(session, {
      q: `  ${search.q}  `,
      limit: search.limit,
      status: draft.status,
      offerQ: 'old',
      cursor: 'OFR_9',
      saved: 'UNTRUSTED',
      [FLASH_PARAM]: 'STALE',
    }),
  );
  const first = linkParams(results.html, /A-1/, '/marketplace/offers', '#seller-offers');
  expect(first).toEqual(boundQuery(session, { ...origin, productId: draft.productId }));

  prepareCatalogue();
  const offers = await renderPage(session, first);
  expect(offers.html).toContain(draft.id);
  expect(linkParams(offers.html, 'پیش‌نویس، ۱ پیشنهاد')).toEqual({
    ...first,
    status: draft.status,
  });
  const offerSearch = offers.html
    .split('aria-label="جست‌وجوی پیشنهادهای فروش"')[1]!
    .split('</form>')[0]!;
  expect(offerSearch).toContain('name="returnQ" value="لنت &amp; +"');
  expect(offerSearch).toContain('name="returnLimit" value="50"');
  const table = offers.html.split('<tbody>')[1]!.split('</tbody>')[0]!;
  expect(table).not.toMatch(/returnQ|returnLimit/);
  const stamp = table.match(/name="baseline" value="([^"]+)"/)?.[1];
  const schema = z.object({ submissionId: z.string(), offer: z.unknown(), worklist: z.unknown() });
  expect(verifyPayload(session, 'seller-offer', stamp, schema)?.worklist).toEqual({
    productId: draft.productId,
  });
  const back = linkParams(
    offers.html,
    catalogueReturnLabel,
    '/marketplace/offers',
    '#seller-offer-create',
  );
  expect(back).toEqual(boundQuery(session, search));

  prepareCatalogue();
  jest.mocked(fetch).mockResolvedValueOnce(response({ items: choices }));
  const restored = await renderPage(session, back);
  expect(restored.html).toContain('name="q" value="لنت &amp; +"');
  expect(restored.html).toContain('<option value="50" selected="">');
  const second = linkParams(restored.html, /B-2/, '/marketplace/offers', '#seller-offers');
  expect(second).toEqual(boundQuery(session, { ...origin, productId: 'PRD_B' }));
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const empty = await renderPage(session, second);
  expect(empty.html).toContain('برای این کالا یا خدمت پیشنهادی پیدا نشد');
  expect(linkParams(empty.html, catalogueReturnLabel)).toEqual(back);
  expect(empty.html).not.toContain(draft.id);
  const calls = jest.mocked(fetch).mock.calls;
  expect(calls).toHaveLength(10);
  const catalogue = `http://gateway.test/v1/products?${new URLSearchParams(search)}`;
  expect(String(calls[2]![0])).toBe(catalogue);
  expect(String(calls[3]![0])).toBe('http://gateway.test/v1/offers?productId=PRD_A');
  expect(String(calls[5]![0])).toBe('http://gateway.test/v1/offers');
  expect(String(calls[7]![0])).toBe(catalogue);
  expect(String(calls[8]![0])).toBe('http://gateway.test/v1/offers?productId=PRD_B');
  for (const [, init] of calls) {
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('x-organization-id')).toBe(session.organizationId);
  }
});

it('keeps a safe way back when offers and then the original catalogue search are unavailable', async () => {
  const selected = boundQuery(session, { productId: draft.productId, returnQ: 'لنت' });
  const filtered = { ...selected, offerQ: 'جلو' };
  jest.mocked(fetch).mockResolvedValueOnce(response({ message: 'PRIVATE_DETAIL' }, 503));
  const failed = await renderPage(session, { ...filtered, saved: 'STALE' });
  expect(failed.html).not.toMatch(/PRIVATE_DETAIL|STALE|name="baseline"|درخواست شما ثبت شد/);
  expect(linkParams(failed.html, listRetryLabel)).toEqual(filtered);
  expect(linkParams(failed.html, 'پاک کردن جست‌وجو')).toEqual(selected);
  const back = linkParams(failed.html, catalogueReturnLabel);
  expect(back).toEqual(boundQuery(session, { q: 'لنت' }));

  prepareCatalogue();
  jest.mocked(fetch).mockResolvedValueOnce(response({ message: 'PRIVATE_DETAIL' }, 503));
  const unavailable = await renderPage(session, back);
  expect(unavailable.html).not.toMatch(/PRIVATE_DETAIL|type="radio"|ثبت و انتشار پیشنهاد/);
  expect(linkParams(unavailable.html, catalogueRetryLabel)).toEqual(back);
  expect(fetch).toHaveBeenCalledTimes(4);
  for (const [, init] of jest.mocked(fetch).mock.calls) expect(init?.method).toBe('GET');
});

it.each([401, 403])(
  'hides the catalogue return when access to offers is denied (%i)',
  async (status) => {
    jest.mocked(fetch).mockResolvedValueOnce(response({}, status));
    const { html } = await renderPage(
      session,
      boundQuery(session, {
        productId: draft.productId,
        returnQ: 'PRIVATE_SEARCH',
        returnLimit: '100',
      }),
    );
    expect(html).toContain('دسترسی ندارید');
    expect(html).not.toContain(catalogueReturnLabel);
    expect(html).not.toMatch(/PRIVATE_SEARCH|PRD_A|returnQ|returnLimit|name="baseline"/);
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it('drops product and return state for a different organization or a non-seller', async () => {
  const selected = boundQuery(session, {
    productId: draft.productId,
    returnQ: 'PRIVATE_SEARCH',
    returnLimit: '100',
  });
  const denied = await renderPage(
    { ...session, accessToken: actingAccessToken('ORG_A', ['OPERATOR']) },
    selected,
  );
  expect(denied.html).toContain('دسترسی ندارید');
  expect(fetch).not.toHaveBeenCalled();
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const switched = await renderPage({ ...session, organizationId: 'ORG_B' }, selected);
  for (const { html } of [denied, switched]) {
    expect(html).not.toContain(catalogueReturnLabel);
    expect(html).not.toMatch(/PRIVATE_SEARCH|PRD_A|returnQ|returnLimit/);
  }
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(String(jest.mocked(fetch).mock.calls[0]![0])).toBe('http://gateway.test/v1/offers');
});

it.each([
  { returnQ: ['PRIVATE_SEARCH', 'other'] },
  { returnQ: 'PRIVATE_SEARCH', returnLimit: '51' },
  { returnQ: 'PRIVATE_SEARCH', returnLimit: ['25', '50'] },
  { returnQ: 'PRIVATE_SEARCH', productId: undefined },
])('discards an invalid or unscoped catalogue return %#', async (params) => {
  prepareCatalogue();
  const { html } = await renderPage(
    session,
    boundQuery(session, { productId: draft.productId, ...params }),
  );
  expect(html).not.toContain(catalogueReturnLabel);
  expect(html).not.toMatch(/PRIVATE_SEARCH|returnQ|returnLimit/);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('retries the validated catalogue GET and restores a selectable product without writing', async () => {
  const search = { q: 'لنت & +', limit: '50' };
  const filters = { status: draft.status, offerQ: 'لنت', productId: draft.productId };
  prepareCatalogue();
  jest.mocked(fetch).mockResolvedValueOnce(response({ message: 'PRIVATE_DETAIL' }, 503));
  const failed = await renderPage(
    session,
    boundQuery(session, { ...filters, ...search, q: `  ${search.q}  `, saved: 'UNTRUSTED' }),
  );
  expect(failed.html).not.toMatch(/PRIVATE_DETAIL|type="radio"|ثبت و انتشار پیشنهاد/);
  const retry = linkParams(failed.html, catalogueRetryLabel);
  expect(retry).toEqual(boundQuery(session, { ...filters, ...search }));

  prepareCatalogue();
  jest.mocked(fetch).mockResolvedValueOnce(response({ items: [product] }));
  const { html } = await renderPage(session, retry);
  expect(html).not.toContain(catalogueRetryLabel);
  expect(html).toMatch(/<input [^>]*type="radio"[^>]*name="productId"[^>]*value="PRD_1"/);
  expect(html).toContain('ثبت و انتشار پیشنهاد');
  expect(html).not.toContain('درخواست شما ثبت شد');
  const calls = jest.mocked(fetch).mock.calls;
  expect(calls).toHaveLength(6);
  const url = `http://gateway.test/v1/products?${new URLSearchParams(search)}`;
  expect(String(calls[2]![0])).toBe(url);
  expect(String(calls[5]![0])).toBe(url);
  for (const [, init] of calls) {
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('x-organization-id')).toBe(session.organizationId);
  }
});

it('rechecks seller access and clears catalogue retry parameters across organizations', async () => {
  prepareCatalogue();
  jest.mocked(fetch).mockResolvedValueOnce(response({}, 503));
  const search = { q: 'لنت خصوصی', limit: '100' };
  const failed = await renderPage(session, boundQuery(session, search));
  const retry = linkParams(failed.html, catalogueRetryLabel);
  const denied = await renderPage(
    { ...session, accessToken: actingAccessToken('ORG_A', ['OPERATOR']) },
    retry,
  );
  expect(denied.html).toContain('دسترسی ندارید');
  expect(denied.html).not.toContain(catalogueRetryLabel);
  expect(denied.html).not.toContain(search.q);
  expect(fetch).toHaveBeenCalledTimes(3);

  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [], nextCursor: null }))
    .mockResolvedValueOnce(response({ simulated: true }));
  const switched = await renderPage({ ...session, organizationId: 'ORG_B' }, retry);
  expect(switched.html).not.toContain(search.q);
  expect(switched.html).not.toContain(catalogueRetryLabel);
  expect(fetch).toHaveBeenCalledTimes(5);
});

it('scopes the encoded catalogue search to the seller and exposes only choice fields', async () => {
  prepareCatalogue();
  jest.mocked(fetch).mockResolvedValueOnce(
    response({
      items: [
        { ...product, offers: [{ id: 'COMPARISON_ONLY' }], description: 'COMPARISON_ONLY' },
        { ...product, id: 'PRD_2' },
      ],
    }),
  );
  const q = 'لنت & +';
  const { html } = await renderPage(session, boundQuery(session, { q: ` ${q} ` }));
  const [url, init] = jest.mocked(fetch).mock.calls[2]!;
  expect(String(url)).toBe(`http://gateway.test/v1/products?${new URLSearchParams({ q })}`);
  const headers = new Headers(init?.headers);
  expect(headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
  expect(headers.get('x-organization-id')).toBe('ORG_A');
  expect(html).toContain('A-1');
  expect(html).toContain('PRD_2');
  expect(html).toContain('ثبت و انتشار پیشنهاد');
  expect(html).not.toMatch(/COMPARISON_ONLY|کپی کنید/);
});

it.each([
  [200, 'PRD-BRAKE', 'ثبت و انتشار پیشنهاد'],
  [200, 'PRD-OTHER', 'دریافت فهرست کالا و خدمت ممکن نشد'],
  [404, 'PRD-BRAKE', 'کالا یا خدمتی پیدا نشد'],
  [403, 'PRD-BRAKE', 'دسترسی ندارید'],
] as const)('checks the exact product before its first listing %#', async (status, id, message) => {
  prepareCatalogue();
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(response({ items: [] }))
    .mockResolvedValueOnce(response({ ...product, id }, status));
  const { html } = await renderPage(session, boundQuery(session, { q: 'PRD-BRAKE' }));
  const [url, init] = jest.mocked(fetch).mock.calls[3]!;
  expect(String(url)).toBe('http://gateway.test/v1/products/PRD-BRAKE');
  expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG_A');
  expect(html).toContain(message);
  expect(html.includes('type="radio"')).toBe(status === 200 && id === 'PRD-BRAKE');
});

it.each([
  boundQuery(session, { q: ['one', 'two'] }),
  boundQuery(session, { q: 'a'.repeat(201) }),
  boundQuery(session, { q: '   ' }),
  boundQuery(session, { q: 'لنت', limit: '51' }),
  boundQuery(session, { q: 'لنت', limit: ['25', '50'] }),
  boundQuery({ ...session, organizationId: 'ORG_B' }, { q: 'FOREIGN' }),
  { q: 'FOREIGN' },
])('skips invalid or unbound seller search %#', async (params) => {
  prepareCatalogue();
  const { html } = await renderPage(session, params);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(html).not.toMatch(/FOREIGN|ثبت و انتشار پیشنهاد/);
  expect(html).not.toContain(catalogueRetryLabel);
});

it.each([
  [200, [], 'کالا یا خدمتی پیدا نشد'],
  [200, [product, product], 'دریافت فهرست کالا و خدمت ممکن نشد'],
  [200, [{ ...product, id: '../x' }], 'دریافت فهرست کالا و خدمت ممکن نشد'],
  [403, [product], 'دسترسی ندارید'],
  [401, [product], 'دریافت فهرست کالا و خدمت ممکن نشد'],
  [503, [product], 'دریافت فهرست کالا و خدمت ممکن نشد'],
] as const)(
  'keeps edits available without offering an unusable choice %#',
  async (status, items, message) => {
    prepareCatalogue();
    jest.mocked(fetch).mockResolvedValueOnce(response({ items }, status));
    const { html } = await renderPage(session, boundQuery(session, { q: 'لنت' }));
    expect(html).toContain(message);
    expect(html).toContain('انتشار پیش‌نویس برای خریداران');
    expect(html.includes(catalogueRetryLabel)).toBe(status === 503);
    expect(html).not.toMatch(/ثبت و انتشار پیشنهاد|PRD_1/);
  },
);
