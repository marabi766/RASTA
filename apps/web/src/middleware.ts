// Import the standalone reader so the Edge bundle stays free of Node-only config dependencies.
import { readUrl } from '@rasta/config/dist/url-reader';
import { RFQ_STATES } from '@rasta/contracts';
import { NextResponse, type NextRequest } from 'next/server';
import { z } from 'zod';
import { BRANCH_STATUSES, ORDER_LIST_ROLES, ORDER_SPINE } from '@/lib/order-fields';
import { CONTEXT_PARAM, contextHref } from '@/lib/page-context';
import { webServerEnv } from '@/server/env';
import { CONTEXT_TAG, LIST_CURSOR, RETURNS_PATH, returnsLoginTarget } from '@/server/login-target';
import { provincePageEnabled } from '@/server/province';
import { refuseBeforeBody } from '@/server/request-gate';
import { provinceDiscoveryEnabled } from '@/server/rfq-discovery-policy';
import { discoveryCursor, discoveryView } from '@/server/rfq-navigation';
import { renewSession, type SessionRenewal } from '@/server/session-refresh';
import { SESSION_COOKIE, openSession, sessionCookieOptions } from '@/server/session';
import { sessionOrganization } from '@/server/session-organization';
import { NO_ORGANIZATION, REFRESH_UNAVAILABLE, SESSION_STATE_HEADER } from '@/server/session-state';
import { NO_ORGANIZATION_PATH, tenantGate, type TenantGate } from '@/server/tenant-gate';

/**
 * Security headers on every response (docs/09 § 302-306, docs/16 § 356-368).
 *
 * A fresh nonce per request, carried two ways: on the response's own CSP
 * header, and on `x-nonce` so a page could read it via `headers()` if it ever
 * needs to hand an inline `<script>` explicit permission. Neither is needed
 * today — `layout.tsx` ships no inline script on purpose — but Next.js reads
 * the nonce straight off the response's own CSP header and stamps it onto
 * every script tag it injects for hydration and route chunks, so the
 * framework keeps working under `'strict-dynamic'` without this file naming a
 * single script by hash or host.
 *
 * `'unsafe-eval'` is allowed only in development, where Fast Refresh's
 * webpack runtime needs it; a production build never carries it.
 *
 * HSTS is gated on `WEB_COOKIE_SECURE` — the same flag the session cookie's
 * own `Secure` attribute already uses to mean "this deployment terminates
 * TLS in front of the portal" — rather than on `NODE_ENV`. A production build
 * running behind a proxy that has not been given a certificate yet would
 * otherwise send a header instructing every browser to refuse it plain HTTP
 * for the next two years.
 */
export async function middleware(request: NextRequest): Promise<NextResponse> {
  const refusal = refuseBeforeBody({
    method: request.method,
    pathname: request.nextUrl.pathname,
    headers: request.headers,
    sessionCookie: request.cookies.get(SESSION_COOKIE)?.value,
    maxBytesRaw: process.env.WEB_REQUEST_MAX_BYTES,
    sessionConfig: () => {
      const env = webServerEnv();
      return { secret: env.WEB_SESSION_SECRET, maxAgeSeconds: env.WEB_SESSION_MAX_AGE_SECONDS };
    },
  });
  if (refusal) return refused(refusal);

  const renewal = await renewSessionCookie(request);
  // After the renewal, on the session the route would see (`tenant-gate.ts`):
  // one acting for no organization never reaches a tenant-bound route.
  const gate = tenantGateFor(request);
  if (gate === 'HIDE') request.cookies.delete(SESSION_COOKIE);

  const nonce = Buffer.from(crypto.randomUUID()).toString('base64');
  const isDev = process.env.NODE_ENV === 'development';
  const secureDeployment = process.env.WEB_COOKIE_SECURE !== 'false';

  const csp = [
    `default-src 'self'`,
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`,
    `style-src 'self' 'nonce-${nonce}'`,
    `img-src 'self' data: blob:`,
    `font-src 'self'`,
    `connect-src 'self'`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `form-action 'self'`,
    `frame-ancestors 'none'`,
    // Only where TLS is terminated in front of the portal, like HSTS below.
    // On a plain-HTTP deployment it rewrites the portal's own same-origin
    // fetches and redirects to https://, which nothing answers.
    ...(secureDeployment ? [`upgrade-insecure-requests`] : []),
  ].join('; ');

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);
  // Only this file says why a session is missing (`session-state.ts`): never
  // the browser. Every refused refresh is marked, whatever `usable` said: the
  // token can run out between that judgement and the route's own check, and
  // the route then finds no session — one that may still come back, not one
  // that ended (PR 319 review 3, finding 2). Read only when a route finds no
  // session, so a marked request that still has one is unaffected.
  requestHeaders.delete(SESSION_STATE_HEADER);
  if (renewal.kind === 'REFUSED') requestHeaders.set(SESSION_STATE_HEADER, REFRESH_UNAVAILABLE);
  if (gate === 'HIDE') requestHeaders.set(SESSION_STATE_HEADER, NO_ORGANIZATION);

  const response =
    gate === 'REDIRECT'
      ? NextResponse.redirect(noOrganizationUrl())
      : pageResponse(request, requestHeaders);
  applyRenewal(response, renewal);
  response.headers.set('Content-Security-Policy', csp);
  response.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  if (secureDeployment) {
    response.headers.set(
      'Strict-Transport-Security',
      'max-age=63072000; includeSubDomains; preload',
    );
  }

  return response;
}

const DISCOVERY_PATH = '/procurement/discovery';
const ORDERS_PATH = '/orders';
const AGGREGATION_STATUS_FILTER = z.literal('OPEN').or(z.literal(''));
const RFQ_STATUS_FILTER = z.enum(RFQ_STATES).or(z.literal(''));
const ORDER_ROLE = z.enum(ORDER_LIST_ROLES);
const ORDER_STATUS = z.enum([...ORDER_SPINE, ...BRANCH_STATUSES]);

function ordersReturnTo(query: URLSearchParams): string {
  // Only pageParams can verify the tag against the organization chosen at login.
  const tag = singleParam(query, CONTEXT_PARAM);
  if (!tag || !CONTEXT_TAG.test(tag)) return ORDERS_PATH;
  const role = ORDER_ROLE.safeParse(singleParam(query, 'role')).data;
  const status = ORDER_STATUS.safeParse(singleParam(query, 'status')).data;
  const cursor = LIST_CURSOR.safeParse(singleParam(query, 'cursor')).data;
  // Never reuse a cursor under a different side or filter after dropping a bad field.
  if (
    (query.has('role') && !role) ||
    (query.has('status') && !status) ||
    (query.has('cursor') && !cursor)
  ) {
    return ORDERS_PATH;
  }
  return contextHref(tag, ORDERS_PATH, { role, status, cursor });
}

function redirectToLogin(target: string): NextResponse {
  const login = readUrl('/login', { base: webServerEnv().WEB_PUBLIC_ORIGIN });
  login.searchParams.set('returnTo', target);
  const response = NextResponse.redirect(login);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

function pageResponse(request: NextRequest, headers: Headers): NextResponse {
  const { pathname, search, searchParams } = request.nextUrl;
  if (!provincePageEnabled(pathname + search)) return pageNotFound();

  // A loading boundary can commit a 200 before the page redirects.
  // Decide only anonymous list navigations here, after renewal and both gates.
  if (
    (pathname === ORDERS_PATH || pathname === RETURNS_PATH || pathname === DISCOVERY_PATH) &&
    (request.method === 'GET' || request.method === 'HEAD') &&
    !request.cookies.get(SESSION_COOKIE)?.value
  ) {
    if (pathname === ORDERS_PATH) return redirectToLogin(ordersReturnTo(searchParams));
    if (pathname === RETURNS_PATH) return redirectToLogin(returnsLoginTarget(searchParams));

    const policy = provinceDiscoveryEnabled();
    const view = discoveryView(singleParam(searchParams, 'view'));
    if (
      !policy.procurement ||
      (!policy.rfq && searchParams.has('view') && view !== 'aggregations')
    ) {
      return pageNotFound();
    }

    // Match discoveryLogin's allowlist. Only pageParams can verify the tag
    // against the organization selected after login.
    const tag = singleParam(searchParams, CONTEXT_PARAM);
    let target = DISCOVERY_PATH;
    if (tag && CONTEXT_TAG.test(tag)) {
      const cursor = discoveryCursor(singleParam(searchParams, 'cursor'));
      const filtered = searchParams.has('status');
      if ((filtered || cursor) && searchParams.has('view') && !view) return pageNotFound();

      let status: string | undefined;
      if (filtered) {
        // Mirror discoveryFilter without Next's page-only notFound(). With RFQ
        // disabled, even the default view can only list aggregation windows.
        const filter =
          view === 'aggregations' || !policy.rfq ? AGGREGATION_STATUS_FILTER : RFQ_STATUS_FILTER;
        const parsed = filter.safeParse(singleParam(searchParams, 'status'));
        if (!parsed.success || (searchParams.has('cursor') && !cursor)) return pageNotFound();
        status = parsed.data;
      }
      target = contextHref(tag, DISCOVERY_PATH, { view, status, cursor });
    }
    return redirectToLogin(target);
  }
  return NextResponse.next({ request: { headers } });
}

function singleParam(query: URLSearchParams, name: string): string | undefined {
  const values = query.getAll(name);
  return values.length === 1 ? values[0] : undefined;
}

function pageNotFound(): NextResponse {
  return new NextResponse(
    '<!doctype html><html lang="fa" dir="rtl"><title>صفحه پیدا نشد</title><p>صفحه پیدا نشد.</p></html>',
    {
      status: 404,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'private, no-store',
      },
    },
  );
}

/**
 * A refusal before the body is read (`request-gate.ts`): no body, no cache, no
 * detail beyond a code, and the same security headers as any other response.
 */
function refused(refusal: { status: number; code: string }): NextResponse {
  const response = NextResponse.json({ code: refusal.code }, { status: refusal.status });
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('Connection', 'close');
  return response;
}

/**
 * Refreshes the session's tokens before the route runs (`session-refresh.ts`
 * explains why here and nowhere else).
 *
 * The request's own cookie is rewritten too, not only the response's: the
 * render that follows reads the cookie *it* was sent, and must see the
 * rotated session in this same request rather than the spent one.
 *
 * A refused refresh (`REFUSED`) leaves the browser's cookie alone — another
 * replica may be sending back the rotated one right now — but a session whose
 * access token has already run out is hidden from *this* render, which then
 * treats the person as signed out — marked, for the routes that must tell this
 * apart from an ended session, as "refresh unavailable" (`session-state.ts`).
 * Hiding it matters beyond the page: `/login`
 * sends anybody with an openable session to `/`, and `/` sends an expired one
 * back to `/login`, so leaving it visible would loop.
 *
 * The environment is read only when there is a cookie to act on, so a
 * signed-out request — the login page itself — never depends on it.
 */
async function renewSessionCookie(request: NextRequest): Promise<SessionRenewal> {
  const sealed = request.cookies.get(SESSION_COOKIE)?.value;
  if (!sealed) return { kind: 'NONE' };

  const renewal = await renewSession(sealed, { env: webServerEnv() });
  if (renewal.kind === 'RENEWED' || renewal.kind === 'ORGANIZATION_LOST') {
    request.cookies.set(SESSION_COOKIE, renewal.sealed);
  }
  if (renewal.kind === 'ENDED') request.cookies.delete(SESSION_COOKIE);
  if (renewal.kind === 'REFUSED' && !renewal.usable) request.cookies.delete(SESSION_COOKIE);
  return renewal;
}

/**
 * The tenant gate for this request, judged on the cookie the route would read
 * — after the renewal above rewrote or removed it. Only a session that opens
 * and acts for no organization is ever stopped; the environment is read only
 * when there is a cookie.
 */
function tenantGateFor(request: NextRequest): TenantGate {
  const sealed = request.cookies.get(SESSION_COOKIE)?.value;
  if (!sealed) return 'PASS';
  const session = openSession(sealed, webServerEnv().WEB_SESSION_SECRET);
  return tenantGate({
    pathname: request.nextUrl.pathname,
    method: request.method,
    organization: session ? sessionOrganization(session) : undefined,
  });
}

/** The configured public origin also works behind a TLS-terminating proxy. */
function noOrganizationUrl() {
  return readUrl(NO_ORGANIZATION_PATH, { base: webServerEnv().WEB_PUBLIC_ORIGIN });
}

function applyRenewal(response: NextResponse, renewal: SessionRenewal): void {
  // A lost organization's renewal is written back like any other: it holds the
  // rotated tokens (`session-refresh.ts`).
  if (renewal.kind === 'RENEWED' || renewal.kind === 'ORGANIZATION_LOST') {
    const env = webServerEnv();
    response.cookies.set(
      SESSION_COOKIE,
      renewal.sealed,
      sessionCookieOptions({ secure: env.WEB_COOKIE_SECURE, maxAgeSeconds: renewal.maxAgeSeconds }),
    );
  }
  if (renewal.kind === 'ENDED') response.cookies.delete(SESSION_COOKIE);
  // `REFUSED` writes nothing, deliberately: see `renewSessionCookie`.
}

export const config = {
  // Node rather than the edge runtime: the session is sealed with
  // `node:crypto`'s AES-GCM (`session.ts`), and the refresh has to open it.
  runtime: 'nodejs',
  matcher: [
    // Every route except Next's own fingerprinted static assets and the
    // favicon — files this portal ships itself, where a response header
    // changes nothing.
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
};
