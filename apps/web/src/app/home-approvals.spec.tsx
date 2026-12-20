/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatMoney } from '@/lib/format';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import HomePage from './page';
import ApprovalsPage from './procurement/discovery/approvals/page';

const gateway = jest.fn();
jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  const credentialFetch: typeof actual.credentialFetch = (input, init) =>
    actual.credentialFetch(input, init, gateway);
  return { ...actual, credentialFetch };
});
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/identity', () => ({
  ...jest.requireActual('@/server/identity'),
  fetchCurrentUser: async () => ({
    kind: 'USER',
    user: {
      id: 'USR-TEST',
      username: 'test',
      status: 'ACTIVE',
      memberships: ['ORG-A', 'ORG-B'].map((organizationId) => ({
        organizationId,
        status: 'ACTIVE',
      })),
    },
  }),
}));
jest.mock('./PortalSidebar', () => ({ PortalSidebar: () => null, visiblePortalNavigation: () => [] }));
jest.mock('./PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }));

const session = jest.mocked(currentSession);
const label = 'کارتابل تأیید سفارش خرید';
const inbox = '/procurement/discovery/approvals';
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
const item = { approvalId: 'POA_' + '3'.repeat(26), currentStepOrder: 3, terms };
const pending = { items: [item], nextCursor: null };

function actor(organizationId = 'ORG-A', extraRoles: string[] = []): WebSession {
  return {
    subject: 'user',
    username: 'test',
    organizationId,
    // The token's active organization can differ from the signed session pin.
    accessToken: actingAccessToken('ORG-B', ['UNION_ADMIN'], {
      rasta_uid: 'USR-TEST',
      org_ids: ['ORG-A', 'ORG-B'],
      org_roles: ['ORG-A:UNION_ADMIN', 'ORG-B:UNION_ADMIN', ...extraRoles],
    }),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_HAS_DISCOVERY_PAGES: 'true',
    WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
    RASTA_PROVINCE_PROFILE: rfqProfile,
  });
  gateway.mockReset();
  session.mockResolvedValue(actor());
});
afterEach(() => jest.restoreAllMocks());

function expectPrivate(html: string): void {
  for (const value of [
    item.approvalId, terms.organizationId, terms.supplierOrganizationId, terms.justification,
    terms.rfqId, terms.quotationId, terms.matrixDigest, terms.amountMinor, terms.unitPriceMinor,
    formatMoney(terms.amountMinor), formatMoney(terms.unitPriceMinor), 'refresh=', 'cursor=',
  ]) expect(html).not.toContain(value);
}

async function expectHidden(): Promise<void> {
  const html = renderToStaticMarkup(await HomePage());
  expectPrivate(html);
  expect(html).not.toContain(label);
  expect(html).not.toContain(inbox);
}

async function shortcut(): Promise<Record<string, string>> {
  gateway.mockResolvedValueOnce(Response.json(pending));
  const html = renderToStaticMarkup(await HomePage());
  expectPrivate(html);
  expect(html).toContain(`aria-label="${label}"`);
  const href = html.match(/href="(\/procurement\/discovery\/approvals[^"]*)"/)?.[1];
  expect(href).toBe(`${inbox}?ctx=${pageContext(actor())}`);
  return Object.fromEntries(new URL(href!, 'http://localhost:3200').searchParams);
}

it('opens the read-only inbox for the pinned authority without exposing terms on home', async () => {
  const params = await shortcut();
  gateway.mockResolvedValueOnce(Response.json(pending));
  const html = renderToStaticMarkup(await ApprovalsPage({ searchParams: Promise.resolve(params) }));
  expect(html).toContain(terms.justification);
  expect(html).toContain(formatMoney(terms.amountMinor));
  expect(gateway).toHaveBeenCalledTimes(2);
  for (const [url, init] of gateway.mock.calls) {
    expect(String(url)).toBe('http://gateway.test:3000/v1/purchase-order-approvals');
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
    expect(init.body).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
    expect(headers.get('authorization')).toBe('Bearer ' + actor().accessToken);
    expect(headers.has('idempotency-key')).toBe(false);
  }
});

it('rejects the old link and recomputes visibility after switching organizations', async () => {
  const params = await shortcut();
  session.mockResolvedValue(actor('ORG-B'));
  const html = renderToStaticMarkup(await ApprovalsPage({ searchParams: Promise.resolve(params) }));
  expect(html).toContain('پیوند صفحه معتبر نیست');
  expectPrivate(html);
  expect(gateway).toHaveBeenCalledTimes(1);
  gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
  await expectHidden();
  expect(gateway).toHaveBeenCalledTimes(2);
  expect(new Headers(gateway.mock.calls[1][1].headers).get('x-organization-id')).toBe('ORG-B');
});

it('drops the shortcut without another read when RFQ is disabled', async () => {
  await shortcut();
  process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
  await expectHidden();
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('skips the inbox when the build omits discovery pages', async () => {
  process.env.WEB_HAS_DISCOVERY_PAGES = 'false';
  await expectHidden();
  expect(gateway).not.toHaveBeenCalled();
});

it('respects excluded roles even when the user is also an approver', async () => {
  session.mockResolvedValue(actor('ORG-A', ['ORG-A:SUPPLIER']));
  await expectHidden();
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  ['empty', 200, { items: [], nextCursor: null }],
  ['refused', 403, pending],
  ['unavailable', 503, pending],
  ['inconsistent amount', 200, { items: [{ ...item, terms: { ...terms, amountMinor: '1' } }], nextCursor: null }],
] as const)('drops the shortcut on a subsequent %s read', async (_, status, body) => {
  await shortcut();
  gateway.mockResolvedValueOnce(Response.json(body, { status }));
  await expectHidden();
  expect(gateway).toHaveBeenCalledTimes(2);
});
