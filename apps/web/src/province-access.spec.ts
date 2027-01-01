/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { provinceServices, type ProvinceModule } from '@rasta/config';
import { NextRequest } from 'next/server';
import { z } from 'zod';

import { REPLAY_FIELD } from '@/lib/form-fields';
import { provinceApiAvailable } from '@/lib/province-api';
import { CSRF_FIELD } from '@/server/csrf';
import { DEMAND_SUBMIT_UNRESOLVED, mintDemandStamp } from '@/server/demand-replay';
import { SESSION_COOKIE, sealSession, type WebSession } from '@/server/session';
import { mintSubmissionId, SUBMISSION_FIELD } from '@/server/submission';
import { memoryUnresolvedStore } from '@/server/unresolved-request-store';
import { actingAccessToken } from '@/test/session-token';
import activation from '../../../packages/config/province-activation.fixture.json';
import { IDLE_DEMAND_FORM } from './app/procurement/demands/demand-form-state';

const origin = 'http://localhost:3200';
const baseUrl = 'http://gateway.test:3000';
const secret = randomBytes(32).toString('hex');
const now = Math.floor(Date.now() / 1000);
const session: WebSession = {
  subject: 'user-1',
  username: 'buyer',
  organizationId: 'ORG-BUYER',
  accessToken: actingAccessToken('ORG-BUYER', ['PROCUREMENT_USER', 'ORGANIZATION_ADMIN']),
  accessTokenExpiresAt: now + 600,
  refreshToken: 'test-refresh',
  csrfToken: 'csrf-token-for-this-session',
  issuedAt: now,
};
jest.mock('@/server/current-session', () => ({ currentSession: async () => session }));

beforeAll(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: baseUrl,
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: origin,
    WEB_SESSION_SECRET: secret,
  });
});

function restart(...modules: ProvinceModule[]): void {
  jest.resetModules();
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'آزمایش', modules });
}

afterEach(() => jest.restoreAllMocks());

describe('explicit procurement selection', () => {
  const buyer = { organizationId: 'ORG-A', roles: ['FLEET_MANAGER'] };
  const supplier = { organizationId: 'ORG-B', roles: ['WORKSHOP'] };
  const denied = { aggregations: false, buyer: false, supplier: false, issuer: false };

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      WEB_PROCUREMENT_DEMAND_ROLES: 'FLEET_MANAGER',
      WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'FLEET_MANAGER',
      WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES: 'FLEET_MANAGER',
      WEB_PROCUREMENT_SUPPLIER_ROLES: 'WORKSHOP',
    });
    restart('parts', 'procurement', 'rfq');
  });

  it('accepts reordered modules and keeps the configured organization and role checks', async () => {
    const province = await import('./server/province');
    const policy = await import('./server/rfq-discovery-policy');
    const loaded = province.provinceProfile();
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      modules: ['rfq', 'parts', 'procurement'],
      provinceId: loaded.provinceId,
    });

    expect(province.procurementSelection()).toBe(loaded);
    expect(policy.provinceDiscoveryEnabled()).toEqual({ procurement: true, rfq: true });
    expect(policy.discoveryCapabilities(buyer)).toEqual({
      aggregations: true,
      buyer: true,
      supplier: false,
      issuer: true,
    });
    expect(policy.discoveryCapabilities(supplier)).toEqual({ ...denied, supplier: true });
    expect(policy.aggregationSettingAccess(buyer)).toBe('write');
    expect(policy.canCancelAggregation(buyer)).toBe(true);
    expect(policy.discoveryCapabilities({ ...buyer, organizationId: null })).toEqual(denied);
    expect(policy.discoveryCapabilities({ ...buyer, roles: ['ORGANIZATION_ADMIN'] })).toEqual(
      denied,
    );
    expect(province.provinceProfile()).toBe(loaded);
    expect(loaded.modules).toEqual(['parts', 'procurement', 'rfq']);
  });

  it.each([
    ['different province', 'دیگر', ['parts', 'procurement', 'rfq']],
    ['replaced module', 'آزمایش', ['rewards', 'procurement', 'rfq']],
    ['removed module', 'آزمایش', ['procurement', 'rfq']],
    ['added module', 'آزمایش', ['parts', 'procurement', 'rfq', 'inventory']],
    ['duplicate module', 'آزمایش', ['procurement', 'rfq', 'rfq']],
    ['missing selection', undefined, undefined],
  ])('denies discovery on %s and keeps the cached deployment', async (_, provinceId, modules) => {
    const province = await import('./server/province');
    const policy = await import('./server/rfq-discovery-policy');
    const loaded = province.provinceProfile();
    expect(policy.discoveryCapabilities(buyer).issuer).toBe(true);
    expect(policy.discoveryCapabilities(supplier).supplier).toBe(true);

    if (provinceId === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
    else process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId, modules });

    expect(policy.discoveryCapabilities(buyer)).toEqual(denied);
    expect(policy.discoveryCapabilities(supplier)).toEqual(denied);
    expect(policy.aggregationSettingAccess(buyer)).toBeNull();
    expect(policy.canCancelAggregation(buyer)).toBe(false);
    expect(policy.provinceDiscoveryEnabled()).toEqual({ procurement: false, rfq: false });
    expect(province.procurementSelection()).toBeUndefined();
    expect(province.provinceProfile()).toBe(loaded);
    expect(province.provinceApiEnabled('/v1/orders')).toBe(true);
  });

  it('pins a procurement-only deployment on first discovery and refuses a later RFQ opt-in', async () => {
    restart('procurement');
    const policy = await import('./server/rfq-discovery-policy');
    expect(policy.provinceDiscoveryEnabled()).toEqual({ procurement: true, rfq: false });
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'آزمایش',
      modules: ['procurement', 'rfq'],
    });
    expect(policy.provinceDiscoveryEnabled()).toEqual({ procurement: false, rfq: false });
    expect(policy.discoveryCapabilities(buyer)).toEqual(denied);
    expect(policy.discoveryCapabilities(supplier)).toEqual(denied);
  });
});

it('evaluates a reviewed selection without replacing the live profile or its shared asset service', async () => {
  restart('parts', 'procurement', 'rfq', 'insurance');
  const { provinceApiEnabled, provinceProfile, transactionScope } =
    await import('./server/province');
  const running = provinceProfile();
  const scope = transactionScope();
  const selected = running.modules.filter((id) => id !== 'insurance');
  const services = provinceServices({ ...running, modules: selected });
  expect(services).toEqual(provinceServices(running));
  const preview = (path: string): boolean =>
    provinceApiAvailable(
      path,
      (id) => id === undefined || selected.some((item) => item === id),
      (service) => services.has(service),
    );
  const policies = [
    '/v1/insurance-policies',
    '/v1/assets/A1/insurance-policies',
    '/v1/assets/A1/insurance-policies/issuance',
    '/v1/assets/A1%2Finsurance-policies',
    '/v1/assets/A1/insurance-claims',
    '/v1/assets/A1/insurance-quotes',
    '/v1/assets/A1/insurance-simulations',
  ];
  for (const path of policies) {
    expect(provinceApiEnabled(path)).toBe(true);
    expect(preview(path)).toBe(false);
    expect(provinceApiEnabled(path)).toBe(true);
  }
  for (const path of [
    '/v1/assets/A1',
    '/v1/orders',
    '/v1/aggregations',
    '/v1/rfqs',
    '/v1/wallets',
  ]) {
    expect(preview(path)).toBe(true);
    expect(provinceApiEnabled(path)).toBe(true);
  }
  expect(preview('/v1/assets/%')).toBe(false);
  expect(provinceProfile()).toBe(running);
  expect(transactionScope()).toEqual(scope);
});

describe('anonymous orders', () => {
  const tag = 'abcdefghijklmnop';
  const target = `/orders?role=BUYER&status=DISPUTED&cursor=ORD_NEXT-2&ctx=${tag}`;

  it.each([
    ['GET', '/orders', '/orders'],
    ['HEAD', `/orders?ctx=${tag}&role=SUPPLIER`, `/orders?role=SUPPLIER&ctx=${tag}`],
    ['GET', target + '&returnTo=//other.test&note=omit&limit=1', target],
    ['GET', '/orders?role=SUPPLIER&status=CONFIRMED&cursor=next', '/orders'],
    ['GET', '/orders?ctx=invalid&role=SUPPLIER', '/orders'],
  ])(
    'redirects %s %s to the public login with only tagged navigation',
    async (method, path, expected) => {
      restart('parts');
      const { middleware } = await import('./middleware');
      const response = await middleware(new NextRequest('https://proxy.test' + path, { method }));
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe(
        origin + '/login?returnTo=' + encodeURIComponent(expected),
      );
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      expect(response.headers.get('content-security-policy')).toBeTruthy();
      expect(response.headers.has('x-middleware-next')).toBe(false);
    },
  );

  it.each([
    `ctx=${tag}&%63tx=${tag}&role=BUYER`,
    `ctx=${tag}&role=SUPPLIER&%72ole=BUYER&cursor=next`,
    `ctx=${tag}&role=PLATFORM&cursor=next`,
    `ctx=${tag}&status=CONFIRMED&status=CONFIRMED&cursor=next`,
    `ctx=${tag}&role=BUYER&status=PUBLISHED&cursor=next`,
    `ctx=${tag}&role=SUPPLIER&cursor=next&cursor=other`,
    `ctx=${tag}&role=SUPPLIER&cursor=%20`,
    `ctx=${tag}&role=SUPPLIER&cursor=next%26note%3Domit`,
    `ctx=${tag}&role=SUPPLIER&cursor=${'x'.repeat(513)}`,
  ])('drops the entire malformed order query #%#', async (query) => {
    restart('parts');
    const { middleware } = await import('./middleware');
    const response = await middleware(new NextRequest(`${origin}/orders?${query}`));
    expect(response.headers.get('location')).toBe(origin + '/login?returnTo=%2Forders');
  });
});

describe('anonymous discovery', () => {
  const path = '/procurement/discovery';
  const tag = 'abcdefghijklmnop';
  it.each([
    ['GET', '', ''],
    ['HEAD', '?view=buyer&cursor=next&returnTo=//other.test', ''],
    [
      'GET',
      `?ctx=${tag}&cursor=next&view=supplier&extra=omit`,
      `?view=supplier&cursor=next&ctx=${tag}`,
    ],
    ['GET', `?ctx=${tag}&ctx=${tag}&view=buyer`, ''],
    ['GET', '?ctx=invalid&view=buyer', ''],
    ['GET', '?view=buyer&status=EVALUATED&cursor=next', ''],
    ['GET', '?view=aggregations&status=OPEN&cursor=next', ''],
    ['GET', `?ctx=${tag}&%63tx=${tag}&view=aggregations&status=OPEN&cursor=next`, ''],
    ['GET', `?ctx=${tag}&ctx=${tag}&view=supplier&status=PUBLISHED`, ''],
    ['GET', `?ctx=${tag}&view=buyer&status=`, `?view=buyer&ctx=${tag}`],
    [
      'HEAD',
      `?ctx=${tag}&view=supplier&status=PUBLISHED&returnTo=//other.test&note=omit`,
      `?view=supplier&status=PUBLISHED&ctx=${tag}`,
    ],
    ['GET', `?ctx=${tag}&view=buyer&view=supplier&cursor=a&cursor=b`, ''],
  ])('redirects %s %s before streaming', async (method, query, retained) => {
    restart('procurement', 'rfq');
    const { middleware } = await import('./middleware');
    const response = await middleware(
      new NextRequest('https://proxy.test' + path + query, { method }),
    );
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      origin + '/login?returnTo=' + encodeURIComponent(path + retained),
    );
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(response.headers.get('content-security-policy')).toBeTruthy();
    expect(response.headers.has('x-middleware-next')).toBe(false);
  });

  it('validates the default aggregation filter when RFQ is disabled', async () => {
    restart('procurement');
    const { middleware } = await import('./middleware');
    const query = `cursor=AGG-11&ctx=${tag}`;
    const target = `${path}?status=OPEN&${query}`;
    const response = await middleware(new NextRequest(origin + target));
    expect(response.headers.get('location')).toBe(
      origin + '/login?returnTo=' + encodeURIComponent(target),
    );
    const invalid = await middleware(new NextRequest(`${origin}${path}?status=CLOSED&${query}`));
    expect(invalid.status).toBe(404);
    expect(invalid.headers.has('location')).toBe(false);
  });

  describe.each([false, true])('aggregation navigation with RFQ enabled=%s', (rfq) => {
    beforeEach(() => {
      if (rfq) restart('procurement', 'rfq');
      else restart('procurement');
    });

    it.each(['GET', 'HEAD'])('keeps the tagged OPEN page on %s', async (method) => {
      const { middleware } = await import('./middleware');
      const target = `${path}?view=aggregations&status=OPEN&cursor=AGG-11&ctx=${tag}`;
      const response = await middleware(
        new NextRequest(`https://proxy.test${target}&returnTo=//other.test&note=omit`, { method }),
      );
      expect(response.status).toBe(307);
      expect(response.headers.get('location')).toBe(
        origin + '/login?returnTo=' + encodeURIComponent(target),
      );
      expect(response.headers.get('cache-control')).toBe('private, no-store');
    });

    it.each([
      ['GET', 'status=PUBLISHED'],
      ['HEAD', 'status=open'],
      ['GET', 'status=OPEN%26note%3Domit'],
      ['HEAD', 'status=OPEN&%73tatus=OPEN'],
      ['GET', 'status=OPEN&status='],
      ['HEAD', 'status=OPEN&cursor=other'],
      ['GET', 'status=OPEN&view=buyer'],
      ['GET', 'view=aggregations'],
    ])('refuses %s with ambiguous or invalid navigation %s', async (method, query) => {
      const { middleware } = await import('./middleware');
      const href = `${origin}${path}?ctx=${tag}&view=aggregations&cursor=AGG-11&${query}`;
      const response = await middleware(new NextRequest(href, { method }));
      expect(response.status).toBe(404);
      expect(response.headers.has('location')).toBe(false);
      expect(response.headers.get('cache-control')).toContain('no-store');
    });
  });

  it.each([
    'view=buyer&status=OPEN',
    'view=buyer&status=evaluated',
    'view=buyer&status=EVALUATED%26note%3Domit',
    'view=supplier&status=PUBLISHED&status=PUBLISHED',
    'view=supplier&status=PUBLISHED&%73tatus=CLOSED',
    'view=buyer&view=supplier&status=PUBLISHED',
    'view=unknown&status=PUBLISHED',
    'view=buyer&status=EVALUATED&cursor=next&cursor=other',
    'view=buyer&status=EVALUATED&cursor=%20',
  ])('refuses a malformed or ambiguous RFQ filter before login: %s', async (query) => {
    restart('procurement', 'rfq');
    const { middleware } = await import('./middleware');
    const response = await middleware(new NextRequest(`${origin}${path}?ctx=${tag}&${query}`));
    expect(response.status).toBe(404);
    expect(response.headers.has('location')).toBe(false);
    expect(response.headers.get('cache-control')).toContain('no-store');
  });

  it.each([
    ['parts', ''],
    ['procurement', '?view=buyer'],
    ['procurement', '?view=aggregations&view=supplier'],
    ['procurement', '?view=aggregations&view=aggregations'],
    ['procurement', '?view=unknown'],
  ] as const)('hides disabled views before login for %s %s', async (enabled, query) => {
    restart(enabled);
    const { middleware } = await import('./middleware');
    const response = await middleware(new NextRequest(origin + path + query));
    expect(response.status).toBe(404);
    expect(response.headers.has('location')).toBe(false);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.text()).toContain('dir="rtl"');
  });

  it('clears an ended session when redirecting to login for aggregation only', async () => {
    restart('procurement');
    const { middleware } = await import('./middleware');
    const response = await middleware(
      new NextRequest(origin + path + '?view=aggregations', {
        headers: { cookie: SESSION_COOKIE + '=invalid' },
      }),
    );
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(
      origin + '/login?returnTo=' + encodeURIComponent(path),
    );
    expect(response.cookies.get(SESSION_COOKIE)?.value).toBe('');
  });
});

it.each([
  {
    modules: ['parts', 'procurement'],
    types: ['WALLET_TOP_UP', 'MARKETPLACE_ORDER'],
    lines: ['PARTS'],
  },
  {
    modules: ['procurement', 'rfq'],
    types: ['WALLET_TOP_UP', 'PROCUREMENT_ORDER'],
    lines: ['PROCUREMENT'],
  },
  { modules: ['insurance'], types: ['WALLET_TOP_UP'], lines: ['INSURANCE'] },
  { modules: ['rewards'], types: ['WALLET_TOP_UP'], lines: [] },
] as const)('limits financial history for $modules', async ({ modules, types, lines }) => {
  restart(...modules);
  const { transactionScope } = await import('./server/province');
  expect(transactionScope()).toEqual({ types, lines });
});

it.each([true, false])(
  'keeps orders and demands alongside discovery (pages built: %s)',
  async (built) => {
    restart('parts', 'procurement', 'rfq');
    jest.replaceProperty(process, 'env', {
      ...process.env,
      WEB_HAS_DISCOVERY_PAGES: String(built),
    });
    const { portalNavForSession } = await import('./server/portal-nav');
    const { contextTagFor } = await import('./server/context-tag');
    const items = portalNavForSession(session);
    expect(items.map((item) => item.href)).toEqual(
      expect.arrayContaining(['/orders', '/marketplace', '/procurement/demands']),
    );
    const supplier = portalNavForSession({
      ...session,
      accessToken: actingAccessToken(session.organizationId, ['SUPPLIER']),
    });
    expect(items.some((item) => item.destination === 'supplier-invitations')).toBe(false);
    expect(supplier.some((item) => item.destination === 'buyer-rfqs')).toBe(false);
    if (!built) {
      expect(
        [...items, ...supplier].some((item) => item.href.startsWith('/procurement/discovery')),
      ).toBe(false);
      return;
    }
    for (const [links, destination, view] of [
      [items, 'buyer-rfqs', 'buyer'],
      [supplier, 'supplier-invitations', 'supplier'],
    ] as const) {
      const url = new URL(
        links.find((item) => item.destination === destination)?.href ?? '/',
        origin,
      );
      expect(url.pathname).toBe('/procurement/discovery');
      expect(url.searchParams.get('view')).toBe(view);
      expect(url.searchParams.get('ctx')).toBe(contextTagFor(secret, session.organizationId));
    }
  },
);

it.each(['withoutRfq', 'withoutParts', 'partsOnly'] as const)(
  'rechecks old session links and direct page requests after activating %s',
  async (target) => {
    jest.replaceProperty(process, 'env', { ...process.env, WEB_HAS_DISCOVERY_PAGES: 'true' });
    const other: WebSession = {
      ...session,
      subject: 'user-2',
      username: 'other',
      organizationId: 'ORG-OTHER',
      accessToken: actingAccessToken('ORG-OTHER', ['PROCUREMENT_USER', 'ORGANIZATION_ADMIN']),
      refreshToken: 'other-refresh',
      csrfToken: 'other-csrf-token-for-this-session',
    };
    async function openPortal(profile: typeof activation.source) {
      jest.resetModules();
      process.env.RASTA_PROVINCE_PROFILE = JSON.stringify(profile);
      const { portalNavForSession } = await import('./server/portal-nav');
      const { middleware } = await import('./middleware');
      const { transactionScope, provinceApiEnabled } = await import('./server/province');
      return { portalNavForSession, middleware, transactionScope, provinceApiEnabled };
    }

    const before = await openPortal(activation.source);
    const { contextTagFor } = await import('./server/context-tag');
    const buyers = [session, other].map((buyer) => {
      const items = before.portalNavForSession(buyer);
      const rfq = items.find((item) => item.destination === 'buyer-rfqs')?.href;
      if (!rfq) throw new Error('Missing buyer discovery link');
      const url = new URL(rfq, origin);
      expect(url.pathname).toBe('/procurement/discovery');
      expect(url.searchParams.get('view')).toBe('buyer');
      expect(url.searchParams.get('ctx')).toBe(contextTagFor(secret, buyer.organizationId));
      return {
        buyer,
        cookie: SESSION_COOKIE + '=' + sealSession(buyer, secret),
        routes: [
          ['parts', '/orders', '/v1/orders'],
          ['parts', '/marketplace', '/v1/offers'],
          ['procurement', '/procurement/demands', '/v1/demand-requests'],
          ['rfq', rfq, '/v1/rfqs'],
        ] as const,
      };
    });

    async function checkAccess(
      portal: typeof before,
      profile: typeof activation.source,
      sessions: typeof buyers,
    ): Promise<void> {
      for (const { buyer, cookie, routes } of sessions) {
        const links = portal.portalNavForSession(buyer);
        for (const [module, href, api] of routes) {
          const enabled = profile.modules.includes(module);
          expect(links.some((item) => item.href === href)).toBe(enabled);
          expect(portal.provinceApiEnabled(api)).toBe(enabled);
          for (const rsc of [false, true]) {
            const url = new URL(href, origin);
            if (rsc) url.pathname += '.rsc';
            const headers = { cookie, ...(rsc ? { RSC: '1' } : {}) };
            const response = await portal.middleware(new NextRequest(url, { headers }));
            expect(response.status).toBe(enabled ? 200 : 404);
            expect(response.headers.get('x-middleware-next')).toBe(enabled ? '1' : null);
            expect(response.headers.has('location')).toBe(false);
            if (!enabled) expect(response.headers.get('cache-control')).toBe('private, no-store');
          }
        }
      }
      const { types, lines } = portal.transactionScope();
      expect(types.includes('MARKETPLACE_ORDER')).toBe(profile.modules.includes('parts'));
      expect(lines.includes('PARTS')).toBe(profile.modules.includes('parts'));
      expect(types.includes('PROCUREMENT_ORDER')).toBe(profile.modules.includes('rfq'));
      expect(lines.includes('PROCUREMENT')).toBe(profile.modules.includes('rfq'));
    }

    await checkAccess(before, activation.source, buyers);
    // Selection is deployment-wide. Keep a second portal instance running for the other tenant.
    const unchanged = { ...activation.source, provinceId: 'other-test-deployment' };
    const neighbor = await openPortal(unchanged);
    await checkAccess(neighbor, unchanged, buyers.slice(1));
    const next = activation[target];
    await checkAccess(await openPortal(next), next, buyers);
    // Discovery reads its deployment setting on each request. Re-enter the unchanged environment.
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify(unchanged);
    await checkAccess(neighbor, unchanged, buyers.slice(1));
  },
);

it('rejects RFQ without grouped demands before selecting links', async () => {
  restart('parts', 'rfq');
  const { provinceProfile } = await import('./server/province');
  expect(provinceProfile).toThrow('rfq requires procurement');
});

it.each([
  { modules: ['parts'], suppliers: true, finance: true },
  { modules: ['procurement'], suppliers: true, finance: false },
  { modules: ['procurement', 'rfq'], suppliers: true, finance: true },
  { modules: ['rewards'], suppliers: false, finance: true },
] as const)('uses service dependencies for $modules', async ({ modules, suppliers, finance }) => {
  restart(...modules);
  const { provincePageEnabled } = await import('./server/province');
  expect(provincePageEnabled('/suppliers/S1')).toBe(suppliers);
  for (const href of ['/wallet', '/transactions/T1', '/settlements/S1']) {
    expect(provincePageEnabled(href)).toBe(finance);
  }
  expect(provincePageEnabled('/maintenance#report-request')).toBe(false);
});

it('keeps the operation after an escaped asset ID and strips an encoded RSC suffix once', async () => {
  restart('parts');
  const { provincePageEnabled } = await import('./server/province');
  expect(provincePageEnabled('/assets/A1%2FB/insurance-quotes%2Ersc')).toBe(false);
  expect(provincePageEnabled('/assets/A1%2FB/inspections%2Ersc')).toBe(true);
  expect(provincePageEnabled('/assets/insurance-quotes.rsc')).toBe(true);
});

it('allows asset quote pages and API paths when insurance is selected', async () => {
  restart('insurance');
  const { provincePageEnabled, provinceApiEnabled } = await import('./server/province');
  const path = '/assets/A1/insurance-quotes';
  expect(provincePageEnabled(path)).toBe(true);
  expect(provinceApiEnabled('/v1' + path)).toBe(true);
});

it.each([
  ...(['insurance', 'inventory'] as const).flatMap((enabled) =>
    [
      '/drivers',
      '/usage',
      '/maintenance',
      '/fleet-insights',
      '/projects/P1',
      '/tenders/T1',
      '/contracts/C1',
      '/%73uppliers/S1',
      '/wallet',
      '/transactions/T1',
      '/settlements/S1',
    ].map((path) => [enabled, '/assets', path] as const),
  ),
  ['parts', '/marketplace', '/procurement/demands'],
  ['procurement', '/procurement/demands', '/orders'],
  ['procurement', '/procurement/demands', '/marketplace'],
  ['procurement', '/procurement/demands', '/returns'],
  ['procurement', '/procurement/demands', '/inventory'],
  ['procurement', '/procurement/demands', '/%69nventory/shipments/S1'],
  ['inventory', '/inventory', '/inventory/return-shipments'],
  ['parts', '/returns', '/return-shipments'],
  ['parts', '/orders', '/rewards'],
  ['parts', '/orders', '/insurance-policies'],
  ['parts', '/orders', '/assets/A1/insurance-policies'],
  ['parts', '/orders', '/assets/A1/insurance-claims'],
  ['parts', '/orders', '/assets/A1/insurance-quotes'],
  ['parts', '/orders', '/assets/A1%2FB/%69nsurance%2DQuotes'],
  ['parts', '/orders', '/assets/A1%2finsurance-quotes'],
  ['procurement', '/procurement/demands', '/procurement/rfqs'],
  ['procurement', '/procurement/demands', '/procurement/aggregations/A1/rfq'],
  ['procurement', '/procurement/discovery', '/procurement/discovery/R1'],
  ['procurement', '/procurement/discovery', '/procurement/discovery/R1?view=aggregations'],
  ['procurement', '/procurement/discovery', '/procurement/discovery/aggregations'],
  ['procurement', '/procurement/discovery', '/procurement/discovery/aggregations%2FA1'],
  ['procurement', '/procurement/discovery', '/procurement/discovery/aggregations/rfq'],
  ['procurement', '/procurement/discovery', '/procurement/discovery/aggregations/A1/rfq'],
  ['procurement', '/procurement/discovery', '/procurement/discovery/aggregations/A1?view=buyer'],
  ['procurement', '/procurement/discovery', '/procurement/%64iscovery/R1/'],
  ['procurement', '/procurement/discovery', '/procurement/discovery?view=buyer'],
  ['procurement', '/procurement/discovery', '/procurement/discovery?view=supplier'],
  ['procurement', '/procurement/discovery', '/procurement/discovery?view=all&view=%62uyer'],
  ['parts', '/orders', '/procurement/discovery'],
  ['parts', '/orders', '/procurement/discovery/aggregations/A1'],
] as const)(
  'shows only enabled links and blocks direct requests with %s (%s, %s)',
  async (enabled, visible, hidden) => {
    restart(enabled);
    jest.replaceProperty(process, 'env', { ...process.env, WEB_HAS_DISCOVERY_PAGES: 'true' });
    const { middleware } = await import('./middleware');
    const { portalNavForSession } = await import('./server/portal-nav');
    const links = portalNavForSession(session).map((item) => item.href);
    expect(links).toContain(visible);
    expect(links).not.toContain(hidden);
    const cookie = SESSION_COOKIE + '=' + sealSession(session, secret);
    const request = (path: string, method = 'GET') =>
      middleware(
        new NextRequest(origin + path, {
          method,
          headers: {
            cookie,
            ...(method === 'POST' ? { 'next-action': 'example', 'content-length': '0' } : {}),
          },
        }),
      );
    expect((await request(visible)).headers.get('x-middleware-next')).toBe('1');
    for (const response of [
      await request(hidden),
      await request(hidden.replace(/^[^?]+/, '$&.rsc')),
      await request(hidden, 'POST'),
    ]) {
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(response.headers.get('content-security-policy')).toBeTruthy();
      expect(response.headers.has('x-middleware-next')).toBe(false);
    }
  },
);

it.each([
  ['/procurement/demands/D1', '/procurement/discovery/aggregations/A1'],
  ['/procurement/discovery', '/procurement/discovery/aggregations/A1.rsc?ctx=sample'],
])('allows a linked aggregation window from %s with procurement alone', async (source, target) => {
  restart('procurement');
  const { middleware } = await import('./middleware');
  const cookie = SESSION_COOKIE + '=' + sealSession(session, secret);
  const page = new NextRequest(origin + source, { headers: { cookie } });
  const linkedWindow = new NextRequest(origin + target, { headers: { cookie, referer: page.url } });
  expect((await middleware(page)).headers.get('x-middleware-next')).toBe('1');
  expect((await middleware(linkedWindow)).headers.get('x-middleware-next')).toBe('1');
});

describe.each([{ modules: ['procurement'] }, { modules: ['procurement', 'rfq'] }] as const)(
  'direct discovery access with $modules',
  ({ modules }) => {
    it.each([
      ['/aggregations/A1', 'procurement'],
      ['/aggregations/A1?view=aggregations', 'procurement'],
      ['/aggregations/A1?view=buyer', 'rfq'],
      ['/aggregations/A1?view=aggregations&view=%73upplier', 'rfq'],
      ['/R1?view=aggregations', 'rfq'],
    ] as const)('gates %s on %s for HTML and RSC', async (suffix, required) => {
      restart(...modules);
      const { provincePageEnabled } = await import('./server/province');
      const { middleware } = await import('./middleware');
      const cookie = SESSION_COOKIE + '=' + sealSession(session, secret);
      const href = '/procurement/discovery' + suffix;
      const allowed = modules.some((module) => module === required);
      expect(provincePageEnabled(href)).toBe(allowed);
      for (const rsc of [false, true]) {
        const url = new URL(href, origin);
        if (rsc) {
          url.pathname += '.rsc';
          url.searchParams.set('_rsc', 'sample');
        }
        const response = await middleware(
          new NextRequest(url, { headers: { cookie, ...(rsc ? { RSC: '1' } : {}) } }),
        );
        expect(response.headers.get('x-middleware-next')).toBe(allowed ? '1' : null);
        if (!allowed) {
          expect(response.status).toBe(404);
          expect(response.headers.get('cache-control')).toContain('no-store');
        }
      }
    });
  },
);

it('allows direct discovery views and details through middleware when RFQ is enabled', async () => {
  restart('parts', 'procurement', 'rfq');
  const { middleware } = await import('./middleware');
  const cookie = SESSION_COOKIE + '=' + sealSession(session, secret);
  for (const suffix of ['', '?view=buyer', '?view=supplier', '/R1', '/R1.rsc?view=buyer']) {
    const request = new NextRequest(origin + '/procurement/discovery' + suffix, {
      headers: { cookie },
    });
    expect((await middleware(request)).headers.get('x-middleware-next')).toBe('1');
  }
});

it.each([
  { modules: ['insurance'], enabled: false },
  { modules: ['inventory'], enabled: false },
  { modules: ['rewards'], enabled: false },
  { modules: ['parts'], enabled: true },
  { modules: ['procurement'], enabled: true },
  { modules: ['procurement', 'rfq'], enabled: true },
] as const)('gates supplier transport for $modules', async ({ modules, enabled }) => {
  restart(...modules);
  const { tenantCredential } = await import('./server/session-organization');
  const { callGateway } = await import('./server/gateway');
  const { registerSupplier, submitQualification } = await import('./server/supplier-commands');
  // An enabled service may still refuse the user. Only a local refusal skips transport.
  const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(async () =>
    Response.json({ code: 'FORBIDDEN', message: 'Denied' }, { status: 403 }),
  );
  const reads = [
    [baseUrl, '/v1/suppliers?limit=1'],
    [baseUrl, '/v1/suppliers/sample/performance'],
    [baseUrl, '/v1/%53UPPLIERS/S1'],
    [baseUrl + '/portal/', 'v1%2Fsuppliers%2FS1'],
  ] as const;
  for (const [url, path] of reads) {
    await expect(
      callGateway({ baseUrl: url, path, credential: tenantCredential(session), fetchImpl }),
    ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
  }
  await expect(
    registerSupplier(session, { displayName: 'آزمایش', capabilities: ['GOODS_SUPPLY'] }, fetchImpl),
  ).resolves.toMatchObject({ kind: 'FORBIDDEN' });
  await expect(
    submitQualification(
      session,
      'S1',
      { capability: 'GOODS_SUPPLY', evidence: [{ documentId: 'DOC_1' }] },
      fetchImpl,
    ),
  ).resolves.toMatchObject({ kind: 'FORBIDDEN' });
  if (!enabled) {
    expect(fetchImpl).not.toHaveBeenCalled();
    return;
  }
  expect(
    fetchImpl.mock.calls.map(([url, init]) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
      return [init?.method, String(url)];
    }),
  ).toEqual([
    ...reads.map(([url, path]) => ['GET', url + path]),
    ['POST', baseUrl + '/v1/suppliers'],
    ['POST', baseUrl + '/v1/suppliers/S1/qualifications'],
  ]);
});

it.each([
  { modules: ['procurement', 'rfq'], path: '/v1/aggregations/A1%2Frfq' },
  { modules: ['procurement'], path: '/v1/aggregations/A1%2fB/cancel' },
  {
    modules: ['parts', 'inventory', 'return-shipments'],
    path: '/v1/returns/R1%2Fdispatch-reconciliation',
  },
] as const)('preserves $path and its retry key when enabled', async ({ modules, path }) => {
  restart(...modules);
  const { writeThroughGateway } = await import('./server/write');
  const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(async () =>
    Response.json({ code: 'FORBIDDEN', message: 'Denied' }, { status: 403 }),
  );
  const submissionId = mintSubmissionId(session);
  const send = () =>
    writeThroughGateway(session, {
      path,
      body: {},
      submissionId,
      schema: z.object({}),
      mapping: { paths: {} },
      fetchImpl,
    });
  await expect(send()).resolves.toMatchObject({ kind: 'FORBIDDEN' });
  await expect(send()).resolves.toMatchObject({ kind: 'FORBIDDEN' });
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  for (const [url, init] of fetchImpl.mock.calls) {
    expect(String(url)).toBe(baseUrl + path);
    expect(init?.method).toBe('POST');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
    expect(headers.get('idempotency-key')).toBe(submissionId);
  }
});

it.each([
  ['procurement', '/v1/rfqs', '/v1/aggregations/A1/rfq'],
  ['procurement', '/v1/aggregations/A1%2Frfq', '/v1/aggregations/A1%2Frfq'],
  ['parts', '/v1/returns/R1%2Fdispatch-reconciliation', '/v1/returns/R1%2Fdispatch-reconciliation'],
  // Splitting the ID must not hide an operation already visible in the original path.
  ['procurement', '/v1/aggregations/A1%2fB/rfq', '/v1/aggregations/A1%2fB/rfq'],
  ['parts', '/v1/assets/A1%2finsurance-claims', '/v1/assets/A1%2finsurance-policies'],
  ['procurement', '/v1/rfqs/R1', '/v1/rfqs/R1/quotations'],
  ['procurement', '/v1/products', '/v1/orders'],
  ['procurement', '/v1/warehouses?limit=1', '/v1/warehouses'],
  ['procurement', '/v1/stock/movements', '/v1/stock/receipts'],
  ['procurement', '/v1/shipments/S1/tracking', '/v1/shipments/S1/dispatch'],
  ['parts', '/v1/return-shipments?returnId=R1', '/v1/return-shipments/R1/receive'],
  ['procurement', '/v1/rewards/me', '/v1/rewards/rules'],
  ['procurement', '/v1/insurance-policies', '/v1/assets/A1/insurance-policies'],
  ['parts', '/v1/assets/A1/insurance-policies', '/v1/assets/A1/insurance-policies'],
  ['parts', '/v1/assets/A1/insurance-claims', '/v1/assets/A1/insurance-claims'],
  ['parts', '/v1/assets/A1/insurance-quotes?limit=1', '/v1/assets/A1/insurance-simulations'],
  ['parts', '/v1/assets/A1/insurance-policies/issuance', '/v1/assets/A1/insurance-simulations'],
  ['parts', '/v1/assets/A1%2F%69nsurance-quotes', '/v1/assets/A1%2FB/insurance%2Dquotes'],
  ['parts', '/v1/aggregations', '/v1/demand-requests'],
  ['parts', '/v1/aggregation-settings', '/v1/aggregation-settings'],
  ['parts', '/v1/demand-requests/D1', '/v1/demand-requests/D1/withdraw'],
  ['parts', '/v1/aggregations/A1', '/v1/aggregations/A1/cancel'],
] as const)(
  'denies server reads and keyed writes under %s (%s, %s)',
  async (enabled, read, path) => {
    restart(enabled);
    const { tenantCredential } = await import('./server/session-organization');
    const { callGateway } = await import('./server/gateway');
    const { writeThroughGateway } = await import('./server/write');
    const fetchImpl = jest.fn();
    await expect(
      callGateway({ baseUrl, path: read, credential: tenantCredential(session), fetchImpl }),
    ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
    const submissionId = mintSubmissionId(session);
    const send = () =>
      writeThroughGateway(session, {
        path,
        body: {},
        submissionId,
        schema: z.object({}),
        mapping: { paths: {} },
        fetchImpl,
      });
    await expect(send()).resolves.toMatchObject({ kind: 'FORBIDDEN' });
    await expect(send()).resolves.toMatchObject({ kind: 'FORBIDDEN' });
    expect(fetchImpl).not.toHaveBeenCalled();
  },
);

it.each([false, true])(
  'pins direct reads and withdrawal retries to the selected buyer with RFQ enabled=%s',
  async (rfq) => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      WEB_PROCUREMENT_DEMAND_ROLES: 'FLEET_MANAGER',
      WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES: 'WORKSHOP',
      WEB_PROCUREMENT_SUPPLIER_ROLES: 'WORKSHOP',
    });
    if (rfq) restart('parts', 'procurement', 'rfq');
    else restart('procurement');
    const { discoveryCapabilities } = await import('./server/discovery-capabilities');
    const { sessionAuthority, tenantCredential } = await import('./server/session-organization');
    const { callGateway } = await import('./server/gateway');
    const { writeThroughGateway } = await import('./server/write');
    const buyer = {
      ...session,
      accessToken: actingAccessToken('ORG-A', ['WORKSHOP'], {
        org_ids: ['ORG-A', 'ORG-B'],
        org_roles: ['ORG-A:WORKSHOP', 'ORG-B:FLEET_MANAGER'],
      }),
      organizationId: 'ORG-B',
    };
    const supplier = { ...buyer, organizationId: 'ORG-A' };
    expect(discoveryCapabilities(sessionAuthority(supplier))).toEqual({
      canReadDemands: false,
      canReadAggregationSettings: true,
      canWriteAggregationSettings: true,
      canReadBuyerRfqs: false,
      canReadSupplierInvitations: rfq,
    });
    expect(discoveryCapabilities(sessionAuthority(buyer))).toEqual({
      canReadDemands: true,
      canReadAggregationSettings: true,
      canWriteAggregationSettings: false,
      canReadBuyerRfqs: rfq,
      canReadSupplierInvitations: false,
    });

    // The deployment allows dispatch. A refusal by the owner must still propagate.
    const fetchImpl = jest.fn<Promise<Response>, Parameters<typeof fetch>>(async () =>
      Response.json({ code: 'FORBIDDEN', message: 'Denied' }, { status: 403 }),
    );
    const demand = '/v1/demand-requests/D1';
    const reads = [demand, '/v1/aggregations/A1', '/v1/aggregation-settings'];
    if (rfq) reads.push('/v1/rfqs/R1');
    for (const path of reads) {
      await expect(
        callGateway({ baseUrl, path, credential: tenantCredential(buyer), fetchImpl }),
      ).rejects.toMatchObject({ status: 403, problem: { code: 'FORBIDDEN' } });
    }
    const submissionId = mintSubmissionId(buyer);
    const withdraw = () =>
      writeThroughGateway(buyer, {
        path: demand + '/withdraw',
        body: { expectedVersion: 1, reason: 'درخواست آزمایشی' },
        submissionId,
        schema: z.object({}),
        mapping: { paths: {} },
        fetchImpl,
      });
    await expect(withdraw()).resolves.toMatchObject({ kind: 'FORBIDDEN' });
    await expect(withdraw()).resolves.toMatchObject({ kind: 'FORBIDDEN' });
    expect(
      fetchImpl.mock.calls.map(([url, init]) => {
        const headers = new Headers(init?.headers);
        return [
          String(url),
          init?.method,
          headers.get('x-organization-id'),
          headers.get('idempotency-key'),
        ];
      }),
    ).toEqual([
      ...reads.map((path) => [baseUrl + path, 'GET', 'ORG-B', null]),
      [baseUrl + demand + '/withdraw', 'POST', 'ORG-B', submissionId],
      [baseUrl + demand + '/withdraw', 'POST', 'ORG-B', submissionId],
    ]);
  },
);

it('preserves an unresolved demand across a restart that disables retries and releases', async () => {
  // resetModules clears spy history. Keep one count across all three server loads.
  let dispatches = 0;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    dispatches++;
    throw new Error('lost response');
  });
  const store = memoryUnresolvedStore();
  const scope = DEMAND_SUBMIT_UNRESOLVED;
  async function boot(module: ProvinceModule) {
    restart(module);
    const held = await import('./server/unresolved-request');
    held.useUnresolvedStore(store);
    const { submitDemandRequest } = await import('./app/procurement/demands/demand-actions');
    return { ...held, submitDemandRequest };
  }
  const enabled = await boot('procurement');
  const form = new FormData();
  const key = mintSubmissionId(session);
  form.set(CSRF_FIELD, session.csrfToken);
  form.set(SUBMISSION_FIELD, key);
  form.set(REPLAY_FIELD, mintDemandStamp(session, key));
  form.set('productId', 'PRD_01J00000000000000000000000');
  form.set('quantity', '۱۲');
  form.set('note', '');
  await expect(enabled.submitDemandRequest(IDLE_DEMAND_FORM, form)).resolves.toMatchObject({
    kind: 'UNCONFIRMED',
  });
  expect(dispatches).toBe(1);
  const prior = await enabled.readUnresolved(session, scope);
  if (prior.kind !== 'PENDING') throw new Error('expected a held demand');
  const token = enabled.releaseToken(session, scope, prior.request);
  const disabled = await boot('parts');
  // Revoking the aggregation grant refuses the retry before reserving storage.
  await expect(disabled.submitDemandRequest(IDLE_DEMAND_FORM, form)).resolves.toEqual({
    kind: 'REFUSED',
    reason: 'SUBMISSION',
  });
  expect(await disabled.readUnresolved(session, scope)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await disabled.releaseUnresolved(session, scope, token)).toBe('UNAVAILABLE');
  expect(dispatches).toBe(1);
  const restored = await boot('procurement');
  expect(await restored.readUnresolved(session, scope)).toMatchObject({
    kind: 'PENDING',
    request: prior.request,
  });
});
