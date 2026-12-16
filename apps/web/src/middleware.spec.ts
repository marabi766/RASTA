/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';

import { middleware } from './middleware';
import { renewSession } from '@/server/session-refresh';
import { SESSION_COOKIE, openSession, sealSession, type WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { OidcError } from '@/server/oidc';
import { NO_ORGANIZATION, REFRESH_UNAVAILABLE, SESSION_STATE_HEADER } from '@/server/session-state';
import { sessionOrganization } from '@/server/session-organization';

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG_1');

// Only the session wiring below reaches these: a request without a session
// cookie returns before the environment or the renewal is consulted, so the
// header tests run against the real code path.
jest.mock('@/server/session-refresh', () => ({ renewSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    WEB_COOKIE_SECURE: true,
    WEB_PUBLIC_ORIGIN: 'https://portal.example.test',
    WEB_SESSION_SECRET: 'a-session-secret-that-is-long-enough-to-be-one',
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
  }),
}));

const renew = renewSession as jest.MockedFunction<typeof renewSession>;

/** A request header as middleware hands it to the route (`NextResponse.next({ request })`). */
function forwardedHeader(response: Response, name: string): string | null {
  return response.headers.get(`x-middleware-request-${name}`);
}

/**
 * The security headers this portal sends on every response (docs/09 §
 * 302-306, docs/16 § 356-368) — asserted directly on `middleware`'s output
 * rather than through a running server, the same way `gateway.spec.ts` asserts
 * on `callGateway` rather than through a browser.
 */

const ENV_KEYS = ['NODE_ENV', 'WEB_COOKIE_SECURE'] as const;

/**
 * `NODE_ENV` is typed read-only when indexed by its own literal name — Next's
 * own environment types — even though it is an ordinary writable env var at
 * runtime. Going through a plain `string` index rather than the literal union
 * sidesteps the readonly check without touching `process.env`'s real
 * `get`/`set` behaviour the way `Object.defineProperty` would (that defines a
 * plain shadow property instead, which is silently never read back by
 * `process.env.NODE_ENV`).
 */
function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
}

async function run(overrides: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  // Only the keys the caller actually overrides are touched — every other
  // test keeps whatever Jest's own environment already set for it.
  const touched = ENV_KEYS.filter((key) => key in overrides);
  const previous: Partial<Record<string, string | undefined>> = {};
  for (const key of touched) {
    previous[key] = process.env[key];
    setEnv(key, overrides[key]);
  }
  try {
    // Awaited inside the `try`: the middleware is async, and restoring the
    // environment before it has read it would test the wrong configuration.
    return await middleware(new NextRequest('http://localhost:3200/drivers'));
  } finally {
    for (const key of touched) setEnv(key, previous[key]);
  }
}

describe('the CSP', () => {
  it('is strict: no wildcard, no unsafe-inline, framing refused', async () => {
    const csp = (await run({ NODE_ENV: 'production' })).headers.get('Content-Security-Policy');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toContain('*');
  });

  it('carries a nonce and strict-dynamic for scripts, so Next.js can still inject its own', async () => {
    const csp = (await run({ NODE_ENV: 'production' })).headers.get('Content-Security-Policy');
    expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
  });

  it('allows unsafe-eval only in development, where Fast Refresh needs it', async () => {
    expect(
      (await run({ NODE_ENV: 'development' })).headers.get('Content-Security-Policy'),
    ).toContain('unsafe-eval');
    expect(
      (await run({ NODE_ENV: 'production' })).headers.get('Content-Security-Policy'),
    ).not.toContain('unsafe-eval');
  });

  it('mints a different nonce on every request', async () => {
    const first = (await run()).headers.get('Content-Security-Policy');
    const second = (await run()).headers.get('Content-Security-Policy');
    expect(first).not.toBe(second);
  });
});

describe('the other headers', () => {
  it('sets a referrer policy and refuses MIME sniffing', async () => {
    const response = await run();
    expect(response.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('upgrades insecure requests only for a deployment that terminates TLS', async () => {
    const csp = async (value: string) =>
      (await run({ WEB_COOKIE_SECURE: value })).headers.get('Content-Security-Policy') ?? '';
    expect(await csp('false')).not.toContain('upgrade-insecure-requests');
    expect(await csp('true')).toContain('upgrade-insecure-requests');
  });

  it('sends HSTS only for a deployment that terminates TLS', async () => {
    expect(
      (await run({ WEB_COOKIE_SECURE: 'false' })).headers.get('Strict-Transport-Security'),
    ).toBeNull();
    expect(
      (await run({ WEB_COOKIE_SECURE: 'true' })).headers.get('Strict-Transport-Security'),
    ).toContain('max-age=');
  });
});

describe('the session cookie, renewed before the route runs', () => {
  const withSession = (value: string) =>
    new NextRequest('http://localhost:3200/drivers', {
      headers: { cookie: `${SESSION_COOKIE}=${value}` },
    });

  beforeEach(() => renew.mockReset());

  it('does nothing, and asks nothing, for a request without a session', async () => {
    const response = await middleware(new NextRequest('http://localhost:3200/login'));
    expect(renew).not.toHaveBeenCalled();
    expect(response.cookies.get(SESSION_COOKIE)).toBeUndefined();
  });

  it('writes a renewed session back to the browser, living no longer than the session', async () => {
    renew.mockResolvedValue({ kind: 'RENEWED', sealed: 'rotated-cookie', maxAgeSeconds: 1234 });

    const response = await middleware(withSession('spent-cookie'));

    expect(renew).toHaveBeenCalledWith('spent-cookie', expect.anything());
    const written = response.cookies.get(SESSION_COOKIE);
    expect(written?.value).toBe('rotated-cookie');
    expect(written?.maxAge).toBe(1234);
    expect(written?.httpOnly).toBe(true);
  });

  it('hands the render the rotated session in this same request, not the spent one', async () => {
    // The render reads the cookie it was sent; without this it would present
    // the spent refresh token, which the realm refuses.
    renew.mockResolvedValue({ kind: 'RENEWED', sealed: 'rotated-cookie', maxAgeSeconds: 60 });

    const response = await middleware(withSession('spent-cookie'));

    const forwarded = response.headers.get('x-middleware-request-cookie') ?? '';
    expect(forwarded).toContain(`${SESSION_COOKIE}=rotated-cookie`);
    expect(forwarded).not.toContain('spent-cookie');
  });

  it('clears an ended session from the browser and from the render', async () => {
    renew.mockResolvedValue({ kind: 'ENDED' });

    const response = await middleware(withSession('expired-cookie'));

    const cleared = response.cookies.get(SESSION_COOKIE);
    expect(cleared?.value).toBe('');
    expect(response.headers.get('x-middleware-request-cookie') ?? '').not.toContain(
      'expired-cookie',
    );
  });

  it('never touches the browser’s cookie on a refused refresh — another replica may be rotating it', async () => {
    // Codex #113 R1-1. Clearing here raced the replica that won the refresh:
    // whichever response arrived last decided whether the person stayed in.
    for (const usable of [true, false]) {
      renew.mockResolvedValue({ kind: 'REFUSED', usable });

      const response = await middleware(withSession('raced-cookie'));

      expect(response.cookies.get(SESSION_COOKIE)).toBeUndefined();
      expect(response.headers.get('set-cookie') ?? '').not.toContain(SESSION_COOKIE);
    }
  });

  it('hides a refused session from the render once its access token has run out', async () => {
    // Otherwise `/login` (openable session → `/`) and `/` (expired → `/login`)
    // would bounce the person between them.
    renew.mockResolvedValue({ kind: 'REFUSED', usable: false });

    const response = await middleware(withSession('raced-cookie'));

    expect(response.headers.get('x-middleware-request-cookie') ?? '').not.toContain('raced-cookie');
  });

  it.each([false, true])(
    'marks every refused refresh as unavailable, not ended — usable: %s (PR 319 r2 f3, r3 f2)',
    async (usable) => {
      // usable: true too — the token can run out between that judgement and the
      // route's own check, and the route must then say "unavailable", not "ended".
      renew.mockResolvedValue({ kind: 'REFUSED', usable });

      const response = await middleware(withSession('raced-cookie'));

      expect(forwardedHeader(response, SESSION_STATE_HEADER)).toBe(REFRESH_UNAVAILABLE);
    },
  );

  it.each([
    { kind: 'ENDED' as const },
    { kind: 'VALID' as const },
    { kind: 'RENEWED' as const, sealed: 'rotated-cookie', maxAgeSeconds: 60 },
  ])('marks nothing for $kind', async (renewal) => {
    renew.mockResolvedValue(renewal);

    const response = await middleware(withSession('a-cookie'));

    expect(forwardedHeader(response, SESSION_STATE_HEADER)).toBeNull();
  });

  it('never forwards a session state the browser sent itself', async () => {
    renew.mockResolvedValue({ kind: 'ENDED' });
    const forged = new NextRequest('http://localhost:3200/auth/session', {
      headers: {
        cookie: `${SESSION_COOKIE}=expired-cookie`,
        [SESSION_STATE_HEADER]: REFRESH_UNAVAILABLE,
      },
    });

    const response = await middleware(forged);

    expect(forwardedHeader(response, SESSION_STATE_HEADER)).toBeNull();
    // Overridden, not merely left out: Next drops a request header missing
    // from the override list.
    expect(response.headers.get('x-middleware-override-headers') ?? '').not.toContain(
      SESSION_STATE_HEADER,
    );
  });

  it('lets the render keep a refused session whose access token is still good', async () => {
    renew.mockResolvedValue({ kind: 'REFUSED', usable: true });

    const response = await middleware(withSession('raced-cookie'));

    // The render reads the cookie exactly as the browser sent it.
    expect(response.headers.get('x-middleware-request-cookie')).toBe(
      `${SESSION_COOKIE}=raced-cookie`,
    );
  });

  it('leaves a valid session untouched', async () => {
    renew.mockResolvedValue({ kind: 'VALID' });

    const response = await middleware(withSession('good-cookie'));

    expect(response.cookies.get(SESSION_COOKIE)).toBeUndefined();
  });
});

describe('what is refused before the body is read (ADR-069)', () => {
  const post = (path: string, headers: Record<string, string>) =>
    new NextRequest(`http://localhost:3200${path}`, { method: 'POST', headers });

  beforeEach(() => renew.mockReset());

  it('refuses a Server Action POST without a session: 401, and no refresh is attempted', async () => {
    const response = await middleware(
      post('/drivers', { 'next-action': 'abc', 'content-length': '300' }),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: 'NO_SESSION' });
    expect(renew).not.toHaveBeenCalled();
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it('refuses a cookie it cannot open, however well-formed it looks', async () => {
    const response = await middleware(
      post('/drivers', {
        'next-action': 'abc',
        'content-length': '300',
        cookie: `${SESSION_COOKIE}=forged`,
      }),
    );
    expect(response.status).toBe(401);
    expect(renew).not.toHaveBeenCalled();
  });

  it('refuses the place-order action of a session that has expired: 401 JSON, never the action', async () => {
    // The path a retry of an unresolved order takes after the session ends
    // (`place-order-recovery.spec.tsx` shows what the form does with it).
    const expired = sealSession(
      {
        subject: 'USR_1',
        username: 'buyer',
        organizationId: 'ORG_1',
        accessToken: ACCESS_TOKEN_VALUE,
        accessTokenExpiresAt: 2_000_000_000,
        refreshToken: 'refresh-token-value',
        csrfToken: 'csrf-token-value',
        issuedAt: 1_000,
      },
      'a-session-secret-that-is-long-enough-to-be-one',
    );
    const response = await middleware(
      post('/marketplace/PRD_1', {
        'next-action': 'abc',
        'content-length': '300',
        cookie: `${SESSION_COOKIE}=${expired}`,
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toMatch(/application\/json/);
    expect(await response.json()).toEqual({ code: 'NO_SESSION' });
    expect(renew).not.toHaveBeenCalled();
  });

  it('refuses an oversize body anywhere but the asset page: 413', async () => {
    const response = await middleware(
      post('/drivers', { 'next-action': 'abc', 'content-length': String(26 * 1024 * 1024) }),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ code: 'BODY_TOO_LARGE' });
  });

  it('does not refuse a large body on the asset page on size grounds (it still needs a session)', async () => {
    const response = await middleware(
      post('/assets/9f1c', { 'next-action': 'abc', 'content-length': String(26 * 1024 * 1024) }),
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: 'NO_SESSION' });
  });

  it('leaves a signed-out page view alone', async () => {
    const response = await middleware(new NextRequest('http://localhost:3200/login'));
    expect(response.status).toBe(200);
  });
});

describe('an organization switch elsewhere does not move the session (task 118)', () => {
  const SECRET = 'a-session-secret-that-is-long-enough-to-be-one';
  const actual = jest.requireActual(
    '@/server/session-refresh',
  ) as typeof import('@/server/session-refresh');
  const now = Math.floor(Date.now() / 1000);
  const inA: WebSession = {
    subject: 'USR_1',
    username: 'u',
    organizationId: 'ORG_A',
    accessToken: actingAccessToken('ORG_A'),
    // Inside the refresh skew: this request refreshes.
    accessTokenExpiresAt: now + 30,
    refreshToken: 'refresh-a',
    csrfToken: 'csrf',
    issuedAt: now - 60,
  };
  const request = (session: WebSession) =>
    new NextRequest('http://localhost:3200/drivers', {
      headers: { cookie: `${SESSION_COOKIE}=${sealSession(session, SECRET)}` },
    });
  /** The real renewal, with a provider whose next token acts for `answer`. */
  const renewingWith = (answer: () => Promise<import('@/server/oidc').TokenResponse>) =>
    renew.mockImplementation((sealed, deps) =>
      actual.renewSession(sealed, { ...deps, refresh: answer }),
    );
  /** The session the route reads in this same request. */
  const rendered = (response: Response): WebSession | null => {
    const forwarded = response.headers.get('x-middleware-request-cookie') ?? '';
    const value = forwarded
      .split('; ')
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`))
      ?.slice(SESSION_COOKIE.length + 1);
    return value ? openSession(value, SECRET) : null;
  };

  beforeEach(() => {
    renew.mockReset();
    actual.forgetSharedRefreshes();
  });

  /** A token active in B that still grants A — the account switched to B elsewhere. */
  const activeInBHoldingA = actingAccessToken('ORG_B', ['OPERATOR'], {
    org_ids: ['ORG_A', 'ORG_B'],
    org_roles: ['ORG_A:OPERATOR', 'ORG_B:OPERATOR'],
  });
  const tokens = (access: string) => async () => ({
    access_token: access,
    refresh_token: 'refresh-b',
    id_token: 'id-b',
    expires_in: 900,
    token_type: 'Bearer',
  });

  it('a refresh after a switch to B elsewhere keeps this render — and the browser — acting for A (audit F2)', async () => {
    renewingWith(tokens(activeInBHoldingA));

    const response = await middleware(request(inA));

    // The trigger is real: the token the session now holds is active in B.
    expect(rendered(response)).toMatchObject({
      organizationId: 'ORG_A',
      accessToken: activeInBHoldingA,
    });
    const written = openSession(response.cookies.get(SESSION_COOKIE)!.value, SECRET);
    expect(written).toMatchObject({ organizationId: 'ORG_A', accessToken: activeInBHoldingA });
  });

  it('a refresh whose token no longer grants A: the rotated tokens are kept, A is kept, and the render cannot act — never B', async () => {
    renewingWith(tokens(actingAccessToken('ORG_B')));

    const response = await middleware(request(inA));

    const written = openSession(response.cookies.get(SESSION_COOKIE)!.value, SECRET);
    expect(written).toMatchObject({
      organizationId: 'ORG_A',
      accessToken: actingAccessToken('ORG_B'),
      refreshToken: 'refresh-b',
    });
    expect(rendered(response)).toMatchObject({ organizationId: 'ORG_A' });
    // `readSession()` refuses it: `/account/recovery` says the organization changed.
    expect(sessionOrganization(rendered(response)!)).toBeUndefined();
  });

  it('a cookie whose copy disagrees with its token, on a refused refresh: hidden from this render, the browser’s cookie untouched', async () => {
    renewingWith(async () => {
      throw new OidcError('TOKEN_REQUEST_FAILED', 'the identity provider answered 503');
    });

    const stale = { ...inA, accessToken: actingAccessToken('ORG_B') };
    const response = await middleware(request(stale));

    expect(rendered(response)).toBeNull();
    expect(response.cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect(forwardedHeader(response, SESSION_STATE_HEADER)).toBe(REFRESH_UNAVAILABLE);
  });
});

describe('a session that acts for no organization never reaches a tenant-bound route (task 118)', () => {
  const SECRET = 'a-session-secret-that-is-long-enough-to-be-one';
  const now = Math.floor(Date.now() / 1000);
  /** Pinned to none at sign-in; the account has since been made active in B elsewhere. */
  const noOrganization: WebSession = {
    subject: 'USR_1',
    username: 'u',
    organizationId: null,
    accessToken: actingAccessToken('ORG_B'),
    accessTokenExpiresAt: now + 900,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: now - 60,
  };
  const request = (path: string, method = 'GET', session: WebSession = noOrganization) =>
    new NextRequest(`http://localhost:3200${path}`, {
      method,
      headers: {
        cookie: `${SESSION_COOKIE}=${sealSession(session, SECRET)}`,
        ...(method === 'POST'
          ? { 'next-action': 'abc', 'content-type': 'text/plain', 'content-length': '1' }
          : {}),
      },
      ...(method === 'POST' ? { body: 'x' } : {}),
    });

  beforeEach(() => {
    renew.mockReset();
    renew.mockResolvedValue({ kind: 'VALID' });
  });

  it.each([
    '/wallet',
    '/drivers',
    '/transactions/TXN_1',
    '/some-new-page',
    '/platform/organizations/ORG-TEST-B/members/edit',
    '/platform/organizations/ORG-TEST-B/finance',
    '/platform/organizations/not-an-org/members',
  ])(
    'a page request for %s is sent to the page that says why — nothing is drawn',
    async (path) => {
      const response = await middleware(request(path));
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe(
        'https://portal.example.test/account/no-organization',
      );
    },
  );

  it.each(['/wallet', '/organizations', '/platform/organizations/ORG-TEST-B/members'])(
    'an action POST to %s answers NO_ORGANIZATION',
    async (path) => {
      const response = await middleware(request(path, 'POST'));
      expect(response.headers.get('location')).toBeNull();
      const forwarded = response.headers.get('x-middleware-request-cookie') ?? '';
      expect(forwarded).not.toContain(`${SESSION_COOKIE}=`);
      expect(forwardedHeader(response, SESSION_STATE_HEADER)).toBe(NO_ORGANIZATION);
      // The browser keeps its cookie: the person's own pages still work.
      expect(response.cookies.get(SESSION_COOKIE)).toBeUndefined();
    },
  );

  it.each([
    '/',
    '/login',
    '/account/no-organization',
    '/platform/organizations/ORG-TEST-B/members',
    '/account/recovery',
    '/auth/logout',
    '/organizations',
  ])('the person’s own route %s still runs with the session', async (path) => {
    const response = await middleware(request(path));
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-middleware-request-cookie') ?? '').toContain(
      `${SESSION_COOKIE}=`,
    );
    expect(forwardedHeader(response, SESSION_STATE_HEADER)).toBeNull();
  });

  it('a session that acts for an organization passes everywhere', async () => {
    const pinned = { ...noOrganization, organizationId: 'ORG_B' };
    const response = await middleware(request('/wallet', 'GET', pinned));
    expect(response.headers.get('location')).toBeNull();
    expect(forwardedHeader(response, SESSION_STATE_HEADER)).toBeNull();
  });
});
