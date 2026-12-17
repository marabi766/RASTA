/** @jest-environment node */
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { currentSession } from '@/server/current-session';
import { searchCatalogueChoices } from '@/server/marketplace';
import { mintProductForm } from '@/server/seller-products';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { submitSellerProduct } from './actions';
import NewProductPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
  }),
}));

const seller: WebSession = {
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
const idle = { kind: 'IDLE' } as const;
const fields = { sku: 'PAD-72', name: 'لنت جلو', unit: 'جفت', category: 'ترمز', kind: 'GOOD' };
const receipt = {
  ...fields,
  id: 'PRD_01J00000000000000000000000',
  status: 'ACTIVE',
  description: null,
};

function submission(): FormData {
  const { submissionId, stamp } = mintProductForm(seller);
  const form = new FormData();
  for (const [key, value] of Object.entries({
    csrf: seller.csrfToken,
    submission: submissionId,
    baseline: stamp,
    ...fields,
    sku: '  PAD-72 ',
    description: ' ',
  }))
    form.set(key, value);
  return form;
}

async function renderPage(params: Record<string, string> = {}): Promise<string> {
  const page = await NewProductPage({ searchParams: Promise.resolve(params) });
  return renderToStaticMarkup((page.props as { children: ReactNode }).children);
}

beforeEach(() => {
  jest.mocked(currentSession).mockResolvedValue(seller);
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected gateway call'));
});
afterEach(() => {
  jest.restoreAllMocks();
});

it('finds an initially missing SKU by the confirmed ID after a lost response and replay, without publishing', async () => {
  const products = new Map<string, typeof receipt>();
  const calls = jest.mocked(fetch).mockImplementation(async (url, init) => {
    const { pathname } = new URL(String(url));
    if (init?.method === 'POST') {
      const key = new Headers(init.headers).get('idempotency-key')!;
      if (!products.has(key)) {
        products.set(key, { ...receipt, ...JSON.parse(String(init.body)) });
        throw new Error('receipt lost');
      }
      return Response.json(products.get(key), { status: 201 });
    }
    if (pathname === '/v1/products') return Response.json({ items: [] });
    return Response.json(
      [...products.values()].find((product) => pathname === '/v1/products/' + product.id),
    );
  });
  const html = await renderPage();
  for (const key of ['csrf', 'submission', 'baseline', ...Object.keys(fields), 'description'])
    expect(html).toContain('name="' + key + '"');
  expect(html).not.toMatch(/name="(publish|unitPriceMinor|organizationId)"/);
  expect(await searchCatalogueChoices(seller, fields.sku)).toEqual({
    kind: 'OK',
    data: { items: [] },
  });
  const form = submission();
  const held = await submitSellerProduct(idle, form);
  expect(held).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
  form.set('sku', 'PAD-73');
  expect(await submitSellerProduct(held, form)).toEqual(held);
  expect(calls).toHaveBeenCalledTimes(2);
  form.set('sku', fields.sku);
  const redirect = await submitSellerProduct(held, form).catch(
    (error: Error & { digest: string }) => {
      expect(error.message).toBe('NEXT_REDIRECT');
      return error.digest.split(';')[2];
    },
  );
  if (typeof redirect !== 'string') throw new Error('Missing redirect');
  expect(redirect).not.toContain(fields.sku);
  const params = Object.fromEntries(new URL(redirect, 'http://portal.test').searchParams);
  const confirmed = await renderPage(params);
  expect(confirmed).toContain(fields.sku);
  expect(confirmed).toContain('/marketplace/offers?');
  expect(confirmed).toContain('q=' + receipt.id);
  expect(await searchCatalogueChoices(seller, receipt.id)).toMatchObject({
    kind: 'OK',
    data: { items: [{ sku: fields.sku, id: receipt.id }] },
  });
  expect([...products.values()]).toEqual([receipt]);
  expect(calls).toHaveBeenCalledTimes(6);
  expect(calls.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(2);
  for (const [url, init] of calls.mock.calls) {
    const headers = new Headers(init?.headers);
    expect(headers.get('x-organization-id')).toBe('ORG_A');
    expect(headers.get('authorization')).toBe('Bearer ' + seller.accessToken);
    expect(String(url)).toMatch(/^http:\/\/gateway\.test\/v1\/products(\?|\/|$)/);
    if (init?.method === 'POST') {
      expect(String(url)).toBe('http://gateway.test/v1/products');
      expect(headers.get('idempotency-key')).toBe(form.get('submission'));
      expect(JSON.parse(String(init.body))).toEqual(fields);
    }
  }
  calls.mockRejectedValueOnce(new Error('read unavailable'));
  const unavailable = await renderPage(params);
  expect(unavailable).toContain(receipt.id);
  expect(unavailable).toContain('محصول را دوباره ثبت نکنید');
  expect(unavailable).not.toContain('name="sku"');
  expect(await renderPage({ ...params, id: 'PRD-OTHER' })).not.toContain('محصول در فهرست ثبت شد');
  jest.mocked(currentSession).mockResolvedValue({ ...seller, organizationId: 'ORG_B' });
  expect(await renderPage(params)).not.toContain(receipt.id);
  expect(calls).toHaveBeenCalledTimes(7);
});

it.each(['ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN'])(
  'allows %s to register a service with a description',
  async (role) => {
    jest.mocked(currentSession).mockResolvedValue({
      ...seller,
      accessToken:
        role === 'SYSTEM_ADMIN'
          ? actingAccessToken('ORG_A', ['OPERATOR'], { realm_access: { roles: [role] } })
          : actingAccessToken('ORG_A', [role]),
    });
    const form = submission();
    const service = { kind: 'SERVICE', name: 'تعویض لنت', description: 'اجرت تعویض' };
    for (const [key, value] of Object.entries(service)) form.set(key, value);
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(Response.json({ ...receipt, ...service }, { status: 201 }));
    await expect(submitSellerProduct(idle, form)).rejects.toThrow('NEXT_REDIRECT');
    expect(JSON.parse(String(jest.mocked(fetch).mock.calls[0]?.[1]?.body))).toEqual({
      ...fields,
      ...service,
    });
  },
);

it('rejects expired submissions before the gateway replay window closes', async () => {
  const form = submission();
  jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 59 * 60 * 1000);
  expect(await submitSellerProduct(idle, form)).toEqual({ kind: 'STALE' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  actingAccessToken('ORG_A', ['OPERATOR']),
  actingAccessToken('ORG_A', ['SUPPLIER', 'AUDITOR']),
  actingAccessToken('ORG_A', ['AUDITOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
])('denies an unauthorized role without sending data %#', async (accessToken) => {
  const form = submission();
  jest.mocked(currentSession).mockResolvedValue({ ...seller, accessToken });
  expect(await renderPage()).not.toContain('name="sku"');
  expect(await submitSellerProduct(idle, form)).toEqual({ kind: 'FORBIDDEN' });
  expect(fetch).not.toHaveBeenCalled();
});

// readSession normally rejects these before rendering. The action must also refuse them.
it.each([actingAccessToken('ORG_A', ['SYSTEM_ADMIN']), actingAccessToken('ORG_B', ['SUPPLIER'])])(
  'rejects a write without a valid grant in the pinned organization %#',
  async (accessToken) => {
    jest.mocked(currentSession).mockResolvedValue({ ...seller, accessToken });
    expect(await submitSellerProduct(idle, submission())).toEqual({ kind: 'FORBIDDEN' });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('rejects invalid CSRF, a substituted key and a switch to another authorized organization', async () => {
  const form = submission();
  form.set('csrf', 'wrong');
  expect(await submitSellerProduct(idle, form)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
  form.set('csrf', seller.csrfToken);
  form.set('submission', mintProductForm(seller).submissionId);
  expect(await submitSellerProduct(idle, form)).toEqual({ kind: 'STALE' });
  jest.mocked(currentSession).mockResolvedValue({ ...seller, organizationId: 'ORG_B' });
  expect(await submitSellerProduct(idle, submission())).toEqual({ kind: 'STALE' });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['sku', 'x'.repeat(65)],
  ['category', ' '],
  ['unit', 'x'.repeat(33)],
  ['name', 'x\u202Ey'],
  ['description', 'x'.repeat(2001)],
  ['kind', 'OTHER'],
  ['publish', 'true'],
  ['organizationId', 'ORG_B'],
  ['unitPriceMinor', '1'],
  ['submission', 'duplicate'],
])('rejects invalid or extra %s', async (key, value) => {
  const form = submission();
  if (key === 'submission') form.append(key, value);
  else form.set(key, value);
  expect(await submitSellerProduct(idle, form)).toEqual({ kind: 'INVALID' });
  expect(fetch).not.toHaveBeenCalled();
});

it('does not confirm inconsistent receipts or echo duplicate SKU details', async () => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(Response.json({ ...receipt, sku: 'OTHER' }, { status: 201 }))
    .mockResolvedValueOnce(
      Response.json({ code: 'ALREADY_EXISTS', message: 'PRIVATE' }, { status: 409 }),
    );
  expect(await submitSellerProduct(idle, submission())).toMatchObject({ kind: 'UNCONFIRMED' });
  expect(await submitSellerProduct(idle, submission())).toEqual({ kind: 'DUPLICATE' });
});

it('distinguishes an ambiguous 403 from a proven gateway refusal', async () => {
  jest
    .mocked(fetch)
    .mockResolvedValueOnce(Response.json({ code: 'FORBIDDEN' }, { status: 403 }))
    .mockResolvedValueOnce(
      Response.json({ code: 'INSUFFICIENT_ROLE', message: 'denied' }, { status: 403 }),
    );
  expect(await submitSellerProduct(idle, submission())).toMatchObject({ kind: 'UNCONFIRMED' });
  expect(await submitSellerProduct(idle, submission())).toEqual({ kind: 'FORBIDDEN' });
});
