/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { formatMoney } from '@/lib/format';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import ApprovalsPage from './page';

jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  const credentialFetch: typeof actual.credentialFetch = (input, init) =>
    actual.credentialFetch(input, init, gateway);
  return { ...actual, credentialFetch };
});
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  notFound: () => {
    throw new Error('not found');
  },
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
  RASTA_PROVINCE_PROFILE: rfqProfile,
});

const gateway = jest.fn();
const session = jest.mocked(currentSession);
const authority = 'ORG-A';
function actor(organizationId = authority, extra: Record<string, unknown> = {}): WebSession {
  return {
    subject: 'user',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, ['UNION_ADMIN'], {
      rasta_uid: 'USR-TEST',
      ...extra,
    }),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}
beforeEach(() => {
  gateway.mockReset();
  session.mockResolvedValue(actor());
});

const terms = {
  organizationId: 'ORG-BUYER',
  supplierOrganizationId: 'ORG-SUPPLIER',
  rfqId: 'RFQ_' + '1'.repeat(26),
  quotationId: 'QOT_' + '2'.repeat(26),
  rfqVersion: 6,
  revision: 2,
  quantity: 3,
  unitPriceMinor: '9007199254740993',
  amountMinor: '27021597764222979',
  rank: 1,
  tied: true,
  matrixDigest: 'a'.repeat(64),
  justification: 'زمان تحویل کوتاه‌تر',
};
const items = Array.from({ length: 20 }, (_, i) => ({
  approvalId: 'POA_' + String(i + 1).padStart(26, '0'),
  currentStepOrder: 3,
  terms,
}));
const last = items[19]!;
const nextCursor = { approvalId: last.approvalId, organizationId: terms.organizationId };
const path = '/v1/purchase-order-approvals';

async function render(params: Record<string, string | string[]> = {}): Promise<string> {
  const markup = renderToStaticMarkup(
    await ApprovalsPage({ searchParams: Promise.resolve(params) }),
  );
  expect(markup).toContain('کارتابل تأیید سفارش خرید');
  const content = markup.split('کارتابل تأیید سفارش خرید').at(-1) ?? '';
  expect(content.replace(/<button[^>]*>تلاش دوباره<\/button>/g, '')).not.toMatch(
    /<form|<button|decision/,
  );
  return markup;
}
async function firstPage(): Promise<Record<string, string>> {
  gateway.mockResolvedValueOnce(Response.json({ items, nextCursor }));
  const html = await render();
  for (const value of [
    'گام ۳',
    'نسخه ۶',
    'ویرایش ۲',
    'مشترک',
    terms.justification,
    terms.matrixDigest,
    terms.organizationId,
    terms.supplierOrganizationId,
    terms.rfqId,
    terms.quotationId,
    formatMoney(terms.unitPriceMinor),
    formatMoney(terms.amountMinor),
  ])
    expect(html).toContain(value);
  const href = html.match(/href="([^"]+\?cursor=[^"]+)"/)?.[1];
  expect(href).toBeDefined();
  expect(href).not.toMatch(/ORG-|POA_|RFQ_|QOT_|27021597764222979/);
  const url = new URL(href!.replaceAll('&amp;', '&'), 'http://localhost');
  expect(url.pathname).toBe('/procurement/discovery/approvals');
  return Object.fromEntries(url.searchParams);
}
function withheld(html: string): void {
  for (const value of [
    terms.justification,
    terms.matrixDigest,
    terms.organizationId,
    terms.rfqId,
    terms.quotationId,
    terms.supplierOrganizationId,
    formatMoney(terms.unitPriceMinor),
    last.approvalId,
    formatMoney(terms.amountMinor),
    'صفحه بعد',
  ])
    expect(html).not.toContain(value);
}

it('reads two pages under the same signed authority across a buyer tie', async () => {
  const params = await firstPage();
  gateway.mockResolvedValueOnce(
    Response.json({
      items: [{ ...last, terms: { ...terms, organizationId: 'ORG-SECOND', justification: null } }],
      nextCursor: null,
    }),
  );
  const html = await render(params);
  expect(html).toContain('ORG-SECOND');
  expect(html).not.toContain(terms.organizationId);
  expect(html).not.toContain('صفحه بعد');
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual(
    [path, path + '?' + new URLSearchParams(nextCursor)].map((p) => 'http://gateway.test:3000' + p),
  );
  for (const [, init] of gateway.mock.calls) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe(authority);
    expect(headers.get('authorization')).toBe('Bearer ' + actor().accessToken);
    expect(headers.has('idempotency-key')).toBe(false);
  }
});

it.each([401, 403, 404, 503])('withholds all terms on continuation failure %i', async (status) => {
  const params = await firstPage();
  gateway.mockResolvedValueOnce(Response.json({ items, nextCursor }, { status }));
  const html = await render(params);
  withheld(html);
  expect(html).toContain(status === 503 ? 'دریافت کارتابل ممکن نشد' : 'کارتابل برای سازمان');
  expect(gateway).toHaveBeenCalledTimes(2);
});

it('rejects switched, rebound, modified and duplicate cursors before dispatch', async () => {
  const params = await firstPage();
  const other = actor('ORG-B');
  session.mockResolvedValue(other);
  withheld(await render(params));
  withheld(await render({ ...params, ctx: pageContext(other) }));
  session.mockResolvedValue({ ...actor(), subject: 'another' });
  withheld(await render(params));
  session.mockResolvedValue(actor(authority, { rasta_uid: 'USR-OTHER' }));
  withheld(await render(params));
  session.mockResolvedValue({ ...actor(), csrfToken: 'new-session' });
  withheld(await render(params));
  session.mockResolvedValue(actor());
  withheld(await render({ ...params, cursor: 'x' + params.cursor }));
  withheld(await render({ ...params, cursor: [params.cursor!, params.cursor!] }));
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('blocks a continuation after losing all roles in the pinned organization', async () => {
  const params = await firstPage();
  session.mockResolvedValue(actor(authority, { org_roles: [] }));
  await expect(render(params)).rejects.toThrow('not found');
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('keeps the inbox closed with procurement alone', async () => {
  process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
  try {
    await expect(render()).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
  } finally {
    process.env.RASTA_PROVINCE_PROFILE = rfqProfile;
  }
});

it('shows only a retry with a local reference after a transport failure', async () => {
  const params = await firstPage();
  gateway.mockRejectedValueOnce(new Error(terms.justification));
  const html = await render(params);
  withheld(html);
  expect(html).toContain('تلاش دوباره');
});

it.each([
  { rasta_uid: undefined },
  { org_roles: ['ORG-A:UNION_ADMIN', 'ORG-A:AUDITOR'] },
  { org_roles: ['ORG-A:UNION_ADMIN', 'ORG-A:SUPPLIER'] },
  { realm_access: { roles: ['SYSTEM_ADMIN'] } },
])('blocks excluded or unlinked authority %#', async (extra) => {
  session.mockResolvedValue(actor(authority, extra));
  withheld(await render());
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  { amountMinor: '27021597764222978' },
  { unitPriceMinor: 9007199254740992 },
  { supplierOrganizationId: authority },
  { internalEvidence: 'private' },
])('rejects the whole page when a single row is unsafe %#', async (change) => {
  gateway.mockResolvedValueOnce(
    Response.json({
      items: [items[0], { ...last, terms: { ...terms, ...change } }],
      nextCursor: null,
    }),
  );
  const html = await render();
  withheld(html);
  expect(html).toContain('دریافت کارتابل ممکن نشد');
});

it('starts with an empty inbox under the newly selected tenant', async () => {
  await firstPage();
  session.mockResolvedValue(actor('ORG-B'));
  gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
  const html = await render();
  withheld(html);
  expect(html).toContain('درخواستی در انتظار تأیید شما نیست');
  const [url, init] = gateway.mock.calls[1];
  expect(String(url)).toBe('http://gateway.test:3000' + path);
  expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-B');
});

it('withholds inconsistent or repeated cursor positions', async () => {
  const params = await firstPage();
  gateway.mockResolvedValueOnce(Response.json({ items: [last], nextCursor: null }));
  withheld(await render(params));
  gateway.mockResolvedValueOnce(Response.json({ items: [items[0]], nextCursor }));
  withheld(await render());
});

it('drops the query when redirecting to sign in', async () => {
  session.mockResolvedValue(null);
  await expect(render({ cursor: 'private' })).rejects.toThrow(
    /^\/login\?returnTo=%2Fprocurement%2Fdiscovery%2Fapprovals$/,
  );
  expect(gateway).not.toHaveBeenCalled();
});
