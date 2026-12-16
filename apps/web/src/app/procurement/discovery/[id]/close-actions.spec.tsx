/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import type * as serverEnv from '@/server/env';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { submitRfqClose } from './close-actions';
import RfqPage from './page';

function setProfile(capabilities: unknown): void {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ capabilities });
}
let mockDemandRoles: string | undefined;
jest.mock('@/server/env', () => {
  const env = jest.requireActual<typeof serverEnv>('@/server/env');
  return {
    ...env,
    webServerEnv: () =>
      env.loadWebServerEnv({ ...process.env, WEB_PROCUREMENT_DEMAND_ROLES: mockDemandRoles }),
  };
});
jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  // Keep the redirect policy under test without replacing the process-wide fetch.
  const credentialFetch: typeof actual.credentialFetch = (input, init) =>
    actual.credentialFetch(input, init, gateway);
  return { ...actual, credentialFetch };
});
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: () => 'NO_SESSION',
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('not found');
  },
  useRouter: () => ({ refresh: jest.fn() }),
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

function member(organizationId: string, ...roles: string[]): WebSession {
  return {
    subject: 'user',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}
const buyer = member('ORG-A', 'ORGANIZATION_ADMIN');
const supplier = member('ORG-B', 'SUPPLIER');
const rfq = {
  id: 'RFQ-1',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'product-marker',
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
  quotations: [{ price: 'sealed-marker' }],
};
const session = jest.mocked(currentSession);
const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
beforeEach(() => {
  delete process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES;
  delete process.env.WEB_PROCUREMENT_SUPPLIER_ROLES;
  mockDemandRoles = undefined;
  setProfile({ procurement: true, rfq: true });
  session.mockResolvedValue(buyer);
});
afterEach(() => {
  jest.useRealTimers();
  gateway.mockReset();
});
function answer(data: unknown, status = 200): void {
  gateway.mockResolvedValueOnce(Response.json(data, { status }));
}
type Query = Record<string, string | string[] | undefined>;
const detail = (query: Query = {}): Promise<string> =>
  RfqPage({
    params: Promise.resolve({ id: rfq.id }),
    searchParams: Promise.resolve(query),
  }).then(renderToStaticMarkup);

const closed = { ...rfq, status: 'CLOSED', closedAt: rfq.quotationClosingAt };
const privateText = 'sealed-marker';

async function closeForm(): Promise<FormData> {
  answer(rfq);
  const html = await detail();
  expect(html).toContain('بستن استعلام');
  expect(html).not.toContain(privateText);
  const form = new FormData();
  for (const field of [CSRF_FIELD, BASELINE_FIELD]) {
    const value = html.match(new RegExp(`name="${field}" value="([^"]+)"`))?.[1];
    if (!value) throw new Error(`Missing ${field}`);
    form.set(field, value);
  }
  gateway.mockClear();
  return form;
}

it('distinguishes a demand reader from a configured issuer and rechecks the grant before posting', async () => {
  process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'OPERATOR';
  answer(rfq);
  const reader = await detail();
  expect(reader).toContain('product-marker');
  expect(reader).not.toContain('بستن استعلام');

  session.mockResolvedValue(member('ORG-A', 'OPERATOR'));
  const form = await closeForm();
  process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'FLEET_MANAGER';
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each(['CLOSED', 'EVALUATING'])(
  'posts only the signed target and replays one buyer key for %s',
  async (status) => {
    const form = await closeForm();
    form.set('id', 'RFQ-2');
    form.set('organizationId', 'ORG-B');
    form.set('quotationClosingAt', rfq.issuedAt);
    form.set('submissionId', 'forged');
    const keys = new Set<string | null>();
    const deadlines = new Set<string | null>();
    for (let attempt = 0; attempt < 2; attempt++) {
      answer({ ...closed, status });
      await expect(submitRfqClose(null, form)).rejects.toThrow(
        '/procurement/discovery/RFQ-1?side=BUYER&ctx=' + pageContext(buyer),
      );
    }
    expect(gateway).toHaveBeenCalledTimes(2);
    for (const [url, init] of gateway.mock.calls) {
      expect(String(url)).toBe('http://gateway.test:3000/v1/rfqs/RFQ-1/close');
      expect(init?.method).toBe('POST');
      expect(init?.body).toBeUndefined();
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
      expect(headers.get('x-organization-id')).toBe(buyer.organizationId);
      expect(Number(headers.get('idempotency-replay-deadline'))).toBeGreaterThan(Date.now());
      deadlines.add(headers.get('idempotency-replay-deadline'));
      const key = headers.get('idempotency-key');
      expect(key).toBeTruthy();
      expect(key).not.toBe('forged');
      keys.add(key);
    }
    expect(keys.size).toBe(1);
    expect(deadlines.size).toBe(1);
    answer(closed);
    const html = await detail();
    expect(html).not.toContain('بستن استعلام');
    expect(html).not.toContain(privateText);
  },
);

it.each([
  [422, 'BUSINESS_RULE_VIOLATION', 'QUOTATION_DEADLINE_NOT_REACHED', 'هنوز به پایان نرسیده'],
  [422, 'BUSINESS_RULE_VIOLATION', 'RFQ_CANCELLED', 'لغو شده'],
  [403, 'INSUFFICIENT_ROLE', null, 'در دسترس نیست'],
  [404, 'NOT_FOUND', null, 'در دسترس نیست'],
] as const)('handles %i %s %s without disclosure', async (status, code, reason, message) => {
  const form = await closeForm();
  const details = reason ? [{ path: 'rfqClose', code: reason, message: privateText }] : undefined;
  answer({ code, message: privateText, details, correlationId: 'corr-1' }, status);
  const state = await submitRfqClose(null, form);
  expect(state).toEqual({ kind: 'RELOAD', message: expect.stringContaining(message) });
  expect(JSON.stringify(state)).not.toContain(privateText);
});

it('does not confirm a gateway timeout or disclose its response body', async () => {
  const form = await closeForm();
  answer({ message: privateText }, 504);
  expect(await submitRfqClose(null, form)).toEqual({
    kind: 'UNKNOWN_OUTCOME',
    correlationId: expect.any(String),
  });
});

it('does not turn a configured demand grant into issuer authority after a tenant switch', async () => {
  mockDemandRoles = 'FLEET_MANAGER';
  const accessToken = actingAccessToken('ORG-B', [], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:FLEET_MANAGER', 'ORG-B:ORGANIZATION_ADMIN'],
  });
  const form = await closeForm();
  const viewer = { ...buyer, accessToken };
  session.mockResolvedValue(viewer);
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
  answer(rfq);
  const html = await detail({ side: 'BUYER', ctx: pageContext(viewer) });
  expect(html).toContain('product-marker');
  expect(html).not.toContain('بستن استعلام');
});

it.each([
  { status: 'PUBLISHED' },
  { id: 'RFQ-2' },
  { organizationId: 'ORG-B' },
  { closedAt: null },
  { closedAt: new Date(Date.parse(rfq.quotationClosingAt) - 1).toISOString() },
  { quotationClosingAt: rfq.issuedAt },
  { cancelledAt: rfq.quotationClosingAt },
])('does not confirm inconsistent success %j', async (patch) => {
  const form = await closeForm();
  answer({ ...closed, ...patch });
  const result = await submitRfqClose(null, form);
  expect(result).toEqual({ kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) });
  expect(JSON.stringify(result)).not.toContain(privateText);
});

it.each([
  supplier,
  member('ORG-B', 'SUPPLIER', 'ORGANIZATION_ADMIN'),
  member('ORG-A', 'PROCUREMENT_USER'),
])('hides the action on a read without buyer issuer authority (case %#)', async (viewer) => {
  session.mockResolvedValue(viewer);
  answer(rfq);
  const html = await detail({
    side: viewer.organizationId === 'ORG-A' ? 'BUYER' : 'SUPPLIER',
    ctx: pageContext(viewer),
  });
  expect(html).toContain('product-marker');
  expect(html).not.toContain('بستن استعلام');
  expect(html).not.toContain(BASELINE_FIELD);
  expect(html).not.toContain(privateText);
});

it.each([
  supplier,
  member('ORG-A', 'SUPPLIER'),
  member('ORG-A', 'PROCUREMENT_USER'),
  member('ORG-A', 'ORGANIZATION_ADMIN', 'AUDITOR'),
  member('ORG-A', 'ORGANIZATION_ADMIN', 'SYSTEM_ADMIN'),
  member('ORG-B', 'ORGANIZATION_ADMIN'),
  { ...buyer, subject: 'another-person' },
])('rejects a stale buyer form after an authority change (case %#)', async (viewer) => {
  const form = await closeForm();
  session.mockResolvedValue(viewer);
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses disabled discovery, an expired form and a missing session before dispatch', async () => {
  jest.useFakeTimers({ now: Date.now() });
  const form = await closeForm();
  setProfile({ procurement: true, rfq: false });
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  setProfile({ procurement: true, rfq: true });
  jest.setSystemTime(Date.now() + 365 * 24 * 60 * 60 * 1000);
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  session.mockResolvedValue(null);
  expect(await submitRfqClose(null, form)).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([CSRF_FIELD, BASELINE_FIELD])('refuses absent, forged and duplicate %s', async (field) => {
  const form = await closeForm();
  const value = String(form.get(field));
  form.delete(field);
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  form.set(field, value + 'x');
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  form.set(field, value);
  form.append(field, value);
  expect(await submitRfqClose(null, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
});
