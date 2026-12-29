/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import { contextTagFor } from '@/server/context-tag';
import { LOGIN_ATTEMPT_COOKIE } from '@/server/login-attempt';
import { openSession, SESSION_COOKIE } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';

const origin = 'http://localhost:3200';
const secret = randomBytes(32).toString('hex');
const organizationId = 'ORG-BUYER';

// Keep both redirects, the sealed attempt and the new tenant session real.
// The identity provider and the resumed page's gateway read stay offline.
jest.mock('@/server/oidc', () => ({
  ...jest.requireActual<typeof import('@/server/oidc')>('@/server/oidc'),
  exchangeCode: jest.fn(),
  verifyIdToken: jest.fn(),
}));

jest.mock('@/server/credential-fetch', () => ({ credentialFetch: jest.fn() }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));

async function afterLogin(
  returnTo: string,
  role = 'PROCUREMENT_USER',
  activeOrganization = organizationId,
): Promise<NextRequest> {
  const { GET: login } = await import('./app/auth/login/route');
  const { GET: callback } = await import('./app/auth/callback/route');
  const { exchangeCode, verifyIdToken } = await import('@/server/oidc');
  jest.mocked(exchangeCode).mockResolvedValueOnce({
    access_token: actingAccessToken(activeOrganization, [role]),
    refresh_token: 'test-refresh',
    id_token: 'test-identity',
    expires_in: 900,
    token_type: 'Bearer',
  });
  jest.mocked(verifyIdToken).mockResolvedValueOnce({ subject: 'user-1', username: 'buyer' });

  const start = new URL('/auth/login', origin);
  start.searchParams.set('returnTo', returnTo);
  const attempt = login(new Request(start));
  const state = new URL(attempt.headers.get('location') ?? '').searchParams.get('state');
  const sealed = attempt.cookies.get(LOGIN_ATTEMPT_COOKIE)?.value;
  if (!state || !sealed) throw new Error('Missing login attempt');

  const finish = new URL('/auth/callback', origin);
  finish.searchParams.set('state', state);
  finish.searchParams.set('code', 'test-code');
  const response = await callback(
    new Request(finish, { headers: { cookie: `${LOGIN_ATTEMPT_COOKIE}=${sealed}` } }),
  );
  const location = response.headers.get('location');
  const session = response.cookies.get(SESSION_COOKIE)?.value;
  if (!location || !session) throw new Error('Missing login redirect or session');
  expect(location).toBe(origin + returnTo);
  expect(openSession(session, secret)?.organizationId).toBe(activeOrganization);
  return new NextRequest(location, { headers: { cookie: `${SESSION_COOKIE}=${session}` } });
}

function configureProfile(modules: readonly string[]): void {
  jest.resetModules();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: origin,
    WEB_SESSION_SECRET: secret,
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'sample', modules }),
  });
}

afterEach(() => jest.restoreAllMocks());

describe('post-login orders access', () => {
  const ctx = contextTagFor(secret, organizationId);
  const target = `/orders?role=SUPPLIER&status=CONFIRMED&cursor=ORD-NEXT&ctx=${ctx}`;

  it('returns 404 before and after login when parts is disabled', async () => {
    configureProfile(['procurement', 'rfq']);
    const { middleware } = await import('./middleware');
    const anonymous = await middleware(new NextRequest(origin + target));
    expect(anonymous.status).toBe(404);
    expect(anonymous.headers.has('location')).toBe(false);
    const resumed = await afterLogin(target, 'SUPPLIER');
    expect((await middleware(resumed)).status).toBe(404);
  });

  it.each([
    [organizationId, 'role=SUPPLIER&limit=20&status=CONFIRMED&cursor=ORD-NEXT'],
    ['ORG-OTHER', ''],
  ])('checks order context on callback for %s', async (active, expectedQuery) => {
    configureProfile(['parts']);
    const { middleware } = await import('./middleware');
    const anonymous = await middleware(new NextRequest(origin + target));

    expect(anonymous.status).toBe(307);
    const login = new URL(anonymous.headers.get('location') ?? '');
    expect(login.origin + login.pathname).toBe(origin + '/login');
    const returnTo = login.searchParams.get('returnTo');
    expect(returnTo).toBe(target);
    const request = await afterLogin(returnTo ?? '', 'SUPPLIER', active);
    expect((await middleware(request)).headers.get('x-middleware-next')).toBe('1');

    const { currentSession } = await import('@/server/current-session');
    const { credentialFetch } = await import('@/server/credential-fetch');
    const { default: orders } = await import('./app/orders/page');
    const session = openSession(request.cookies.get(SESSION_COOKIE)?.value ?? '', secret);
    if (!session) throw new Error('Missing callback session');
    jest.mocked(currentSession).mockResolvedValueOnce(session);
    const read = jest.mocked(credentialFetch);
    if (active === organizationId) {
      read.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
      read.mockResolvedValueOnce(Response.json({ simulated: true }));
    }
    const tree = await orders({
      searchParams: Promise.resolve(Object.fromEntries(request.nextUrl.searchParams)),
    });
    if (active !== organizationId) {
      expect(read).not.toHaveBeenCalled();
      expect(tree.key).toBe(`organization:${active}`);
      return;
    }
    expect(read.mock.calls.map(([url]) => String(url))).toEqual([
      `http://gateway.test:3000/v1/orders?${expectedQuery}`,
      'http://gateway.test:3000/v1/wallets/provider/disclosure',
    ]);
    for (const [, init] of read.mock.calls) {
      const headers = new Headers(init.headers);
      expect(init.method).toBe('GET');
      expect(headers.get('x-organization-id')).toBe(active);
      expect(headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
    }
  });
});

describe('post-login returns search', () => {
  const ctx = contextTagFor(secret, organizationId);
  const orderId = 'ORD_01J0000000000000000000000D';
  const filters = `status=REQUESTED&orderId=${orderId}&cursor=RET_01J0000000000000000000000D`;
  const target = `/returns?role=SUPPLIER&${filters}&ctx=${ctx}`;

  it.each(['GET', 'HEAD'])('keeps the parts gate ahead of %s login', async (method) => {
    configureProfile(['procurement', 'rfq']);
    const { middleware } = await import('./middleware');
    const response = await middleware(new NextRequest(origin + target, { method }));
    expect(response.status).toBe(404);
    expect(response.headers.has('location')).toBe(false);
  });

  it('preserves the buyer search form fields without adding a status or cursor', async () => {
    configureProfile(['parts']);
    const { middleware } = await import('./middleware');
    const response = await middleware(
      new NextRequest(`${origin}/returns?ctx=${ctx}&role=BUYER&orderId=${orderId}`),
    );
    const login = new URL(response.headers.get('location') ?? '');
    expect(login.searchParams.get('returnTo')).toBe(
      `/returns?role=BUYER&orderId=${orderId}&ctx=${ctx}`,
    );
  });

  it.each([
    ['GET', organizationId],
    ['HEAD', organizationId],
    ['GET', 'ORG-OTHER'],
  ])('resumes %s only in the original organization (active %s)', async (method, active) => {
    configureProfile(['parts']);
    const { middleware } = await import('./middleware');
    const anonymous = await middleware(
      new NextRequest(`https://proxy.test${target}&returnTo=//other.test&note=omit&limit=1`, {
        method,
      }),
    );
    expect(anonymous.status).toBe(307);
    expect(anonymous.headers.get('cache-control')).toBe('private, no-store');
    expect(anonymous.headers.get('content-security-policy')).toBeTruthy();
    const login = new URL(anonymous.headers.get('location') ?? '');
    expect(login.origin + login.pathname).toBe(origin + '/login');
    expect([...login.searchParams]).toEqual([['returnTo', target]]);
    const request = await afterLogin(login.searchParams.get('returnTo') ?? '', 'SUPPLIER', active);
    expect((await middleware(request)).headers.get('x-middleware-next')).toBe('1');

    const { currentSession } = await import('@/server/current-session');
    const { credentialFetch } = await import('@/server/credential-fetch');
    const { default: returnsPage } = await import('./app/returns/page');
    const session = openSession(request.cookies.get(SESSION_COOKIE)?.value ?? '', secret);
    if (!session) throw new Error('Missing callback session');
    jest.mocked(currentSession).mockResolvedValueOnce(session);
    const read = jest.mocked(credentialFetch);
    read.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
    await returnsPage({
      searchParams: Promise.resolve(Object.fromEntries(request.nextUrl.searchParams)),
    });
    if (active !== organizationId) {
      expect(read).not.toHaveBeenCalled();
      return;
    }
    expect(read.mock.calls.map(([url]) => String(url))).toEqual([
      `http://gateway.test:3000/v1/returns?role=SUPPLIER&limit=20&${filters}`,
    ]);
    const init = read.mock.calls[0]?.[1];
    expect(init?.method).toBe('GET');
    const headers = new Headers(init?.headers);
    expect(headers.get('x-organization-id')).toBe(active);
    expect(headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
  });

  it.each([
    `orderId=${orderId}`,
    `ctx=invalid&orderId=${orderId}`,
    `ctx=${ctx}&%63tx=${ctx}&orderId=${orderId}`,
    `ctx=${ctx}&orderId=${orderId}&%6FrderId=${orderId}`,
    `ctx=${ctx}&orderId=${orderId}%26note%3Domit`,
    `ctx=${ctx}&orderId=${orderId}&role=BUYER&role=SUPPLIER`,
    `ctx=${ctx}&orderId=${orderId}&role=PLATFORM`,
    `ctx=${ctx}&orderId=${orderId}&status=REQUESTED&status=REQUESTED`,
    `ctx=${ctx}&orderId=${orderId}&status=CONFIRMED`,
    `ctx=${ctx}&orderId=${orderId}&cursor=RET_NEXT-2`,
    `ctx=${ctx}&orderId=${orderId}&cursor=ORD_01J0000000000000000000000D`,
    `ctx=${ctx}&orderId=${orderId}&cursor=next&cursor=next`,
    `ctx=${ctx}&orderId=${orderId}&cursor=next%26note%3Domit`,
    `ctx=${ctx}&orderId=${orderId}&cursor=${'x'.repeat(513)}`,
  ])('drops the entire malformed returns search #%#', async (query) => {
    configureProfile(['parts']);
    const { middleware } = await import('./middleware');
    const response = await middleware(new NextRequest(`${origin}/returns?${query}`));
    expect(response.headers.get('location')).toBe(origin + '/login?returnTo=%2Freturns');
  });
});

describe.each([{ modules: ['procurement'] }, { modules: ['procurement', 'rfq'] }])(
  'post-login discovery access with $modules',
  ({ modules }) => {
    beforeEach(() => configureProfile(modules));

    it.each([
      ['aggregations', 'OPEN', 'PROCUREMENT_USER'],
      ['buyer', 'EVALUATED', 'PROCUREMENT_USER'],
      ['supplier', 'PUBLISHED', 'SUPPLIER'],
    ])('resumes the %s %s queue only for the original organization', async (view, status, role) => {
      const { middleware } = await import('./middleware');
      const path = '/procurement/discovery';
      const ctx = contextTagFor(secret, organizationId);
      const target = `${path}?view=${view}&status=${status}&cursor=next&ctx=${ctx}`;
      const anonymous = await middleware(new NextRequest(origin + target));
      if (view !== 'aggregations' && !modules.includes('rfq')) {
        expect(anonymous.status).toBe(404);
        expect(anonymous.headers.has('location')).toBe(false);
        return;
      }
      expect(anonymous.status).toBe(307);
      const login = new URL(anonymous.headers.get('location') ?? '');
      const returnTo = login.searchParams.get('returnTo');
      expect(returnTo).toBe(target);
      const request = await afterLogin(returnTo ?? '', role);
      expect((await middleware(request)).headers.get('x-middleware-next')).toBe('1');

      const { currentSession } = await import('@/server/current-session');
      const { credentialFetch } = await import('@/server/credential-fetch');
      const { default: discovery } = await import('./app/procurement/discovery/page');
      const session = openSession(request.cookies.get(SESSION_COOKIE)?.value ?? '', secret);
      if (!session) throw new Error('Missing callback session');
      jest.mocked(currentSession).mockResolvedValueOnce(session);
      const read = jest.mocked(credentialFetch);
      read.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
      const query = Object.fromEntries(request.nextUrl.searchParams);
      await discovery({ searchParams: Promise.resolve(query) });
      expect(read).toHaveBeenCalledTimes(1);
      const firstRead = read.mock.calls[0];
      if (!firstRead) throw new Error('Missing discovery read');
      const [url, init] = firstRead;
      expect(String(url)).toBe(
        view === 'aggregations'
          ? 'http://gateway.test:3000/v1/aggregations?limit=20&status=OPEN&cursor=next'
          : `http://gateway.test:3000/v1/rfqs?side=${view.toUpperCase()}&limit=20&status=${status}&cursor=next`,
      );
      expect(new Headers(init.headers).get('x-organization-id')).toBe(organizationId);

      const { pageParams } = await import('@/server/page-context');
      const other = {
        ...session,
        organizationId: 'ORG-OTHER',
        accessToken: actingAccessToken('ORG-OTHER', [role]),
      };
      expect(await pageParams(other, query)).toEqual({});
    });

    it.each([
      ['/aggregations/A1', 'procurement'],
      ['/aggregations/A1?view=aggregations', 'procurement'],
      ['/aggregations/A1?view=buyer', 'rfq'],
      ['/aggregations/A1?view=aggregations&view=%73upplier', 'rfq'],
      ['/R1', 'rfq'],
      ['/R1?view=aggregations', 'rfq'],
    ])('requires %s to pass the %s gate after callback', async (suffix, required) => {
      const { middleware } = await import('./middleware');
      const request = await afterLogin('/procurement/discovery' + suffix);
      const response = await middleware(request);
      const allowed = modules.includes(required);
      expect(response.status).toBe(allowed ? 200 : 404);
      expect(response.headers.get('x-middleware-next')).toBe(allowed ? '1' : null);
      if (!allowed) expect(response.headers.get('cache-control')).toContain('no-store');
    });
  },
);
