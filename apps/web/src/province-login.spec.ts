/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { NextRequest } from 'next/server';
import { LOGIN_ATTEMPT_COOKIE } from '@/server/login-attempt';
import { openSession, SESSION_COOKIE } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';

const origin = 'http://localhost:3200';
const secret = randomBytes(32).toString('hex');
const organizationId = 'ORG-BUYER';

// Keep both redirects, the sealed attempt and the new tenant session real.
// Only the two calls to the identity provider are replaced.
jest.mock('@/server/oidc', () => ({
  ...jest.requireActual<typeof import('@/server/oidc')>('@/server/oidc'),
  exchangeCode: jest.fn(),
  verifyIdToken: jest.fn(),
}));

async function afterLogin(returnTo: string): Promise<NextRequest> {
  const { GET: login } = await import('./app/auth/login/route');
  const { GET: callback } = await import('./app/auth/callback/route');
  const { exchangeCode, verifyIdToken } = await import('@/server/oidc');
  jest.mocked(exchangeCode).mockResolvedValueOnce({
    access_token: actingAccessToken(organizationId, ['PROCUREMENT_USER']),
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
  expect(openSession(session, secret)?.organizationId).toBe(organizationId);
  return new NextRequest(location, { headers: { cookie: `${SESSION_COOKIE}=${session}` } });
}

describe.each([{ modules: ['procurement'] }, { modules: ['procurement', 'rfq'] }])(
  'post-login discovery access with $modules',
  ({ modules }) => {
    beforeEach(() => {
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
    });
    afterEach(() => jest.restoreAllMocks());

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
