/** @jest-environment node */

import { DEMANDS_NAV_ITEM } from '@/app/nav';
import { callGateway, callGatewayWrite } from '@/server/gateway';
import { pageParams } from '@/server/page-context';
import { provinceProfile } from '@/server/province';
import type { WebSession } from '@/server/session';
import { tenantCredential, UnresolvedSessionOrganization } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';

import { readOperationalSearchSources } from './records';

jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'https://gateway.test',
    WEB_SESSION_SECRET: 'synthetic-search-session-key-for-tests',
    WEB_PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER', 'OPERATOR'],
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
    WEB_PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
    WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES: [],
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));

const gateway = jest.mocked(callGateway);
const productsPath = '/v1/products';
const disclosurePath = '/v1/wallets/provider/disclosure';
const marketplace = '/marketplace';
const visible = new Set([marketplace, DEMANDS_NAV_ITEM.href]);
const good = {
  id: 'PRD_01J00000000000000000000000',
  name: 'فیلتر روغن',
  sku: 'FLT-1001',
  kind: 'GOOD',
  description: 'شرح خصوصی',
  category: 'قطعات',
  unit: 'عدد',
};
const products = {
  items: [
    good,
    { ...good, id: 'PRD_01J00000000000000000000001', kind: 'SERVICE' },
    { ...good, id: 'PRD_INVALID' },
    { ...good, id: 'PRD_01J00000000000000000000002' },
  ],
};

function session(
  organizationId: string,
  roles: readonly string[] = ['PROCUREMENT_USER'],
  realmRoles: readonly string[] = [],
): WebSession {
  return {
    subject: 'USR_SEARCH',
    username: 'reader',
    csrfToken: 'test-csrf',
    refreshToken: 'test-refresh',
    accessTokenExpiresAt: 2000000000,
    issuedAt: 1900000000,
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, { realm_access: { roles: realmRoles } }),
  };
}

const buyer = session('ORG_A');

function respondWith(disclosure: unknown): void {
  gateway.mockImplementation(async ({ path }) => ({
    correlationId: 'search-test',
    data: path === productsPath ? products : disclosure,
  }));
}

describe('non-binding demand navigation from product search', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      RASTA_PROVINCE_PROFILE: JSON.stringify({
        provinceId: 'search-test',
        modules: ['parts', 'procurement'],
      }),
    });
    provinceProfile();
    gateway.mockReset();
    respondWith({ simulated: false });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it.each([
    ['REAL', { simulated: false }],
    ['UNKNOWN', { simulated: 'invalid' }],
  ] as const)(
    'offers only the exact GOOD for %s and drops it on an organization switch',
    async (_, disclosure) => {
      respondWith(disclosure);
      const [source] = await Promise.all(readOperationalSearchSources(buyer, visible));
      const [product, service, malformed, other] = source.entries;
      expect(product).toEqual({
        id: 'product:' + good.id,
        group: 'product',
        title: good.name,
        identifier: good.sku,
        href: marketplace + '/' + good.id,
        demandHref: expect.any(String),
      });
      expect(service).not.toHaveProperty('demandHref');
      expect(malformed).not.toHaveProperty('demandHref');
      const url = new URL(product.demandHref ?? '', 'https://portal.test');
      expect(url.pathname).toBe('/procurement/demands');
      const params = Object.fromEntries(url.searchParams);
      expect(params).toEqual({ q: good.id, ctx: expect.any(String) });
      expect(await pageParams(buyer, params)).toEqual({ q: good.id });
      expect(await pageParams(session('ORG_B'), params)).toEqual({});
      const otherParams = new URL(other.demandHref ?? '', 'https://portal.test').searchParams;
      expect(await pageParams(buyer, Object.fromEntries(otherParams))).toEqual({
        q: products.items[3].id,
      });
      expect(gateway.mock.calls.map(([{ path }]) => path).sort()).toEqual([
        productsPath,
        disclosurePath,
      ]);
      for (const [{ method = 'GET', credential }] of gateway.mock.calls) {
        expect(method).toBe('GET');
        expect(credential).toEqual(tenantCredential(buyer));
      }
    },
  );

  it('keeps direct ordering separate when payment is simulated', async () => {
    respondWith({ simulated: true });
    const [source] = await Promise.all(readOperationalSearchSources(buyer, visible));
    expect(source.entries[0]).not.toHaveProperty('demandHref');
    expect(gateway.mock.calls.map(([{ path }]) => path)).toContain(disclosurePath);
  });

  it('keeps loaded products eligible under UNKNOWN when disclosure misses its deadline', async () => {
    jest.useFakeTimers();
    try {
      gateway.mockImplementation(async ({ path }) => {
        if (path === disclosurePath) return new Promise<never>(() => {});
        return { data: products, correlationId: 'search-test' };
      });
      const pending = Promise.all(readOperationalSearchSources(buyer, visible));
      await jest.runAllTimersAsync();
      const [source] = await pending;
      expect(source.coverage?.state).toBe('READY');
      expect(source.entries[0]).toHaveProperty('demandHref');
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['seller', session('ORG_A', ['SUPPLIER'])],
    ['demand reader without ordering rights', session('ORG_A', ['OPERATOR'])],
    ['buyer without demand access', session('ORG_A', ['ORGANIZATION_ADMIN'])],
    ['auditor', session('ORG_A', ['PROCUREMENT_USER', 'AUDITOR'])],
    ['platform admin', session('ORG_A', ['PROCUREMENT_USER'], ['SYSTEM_ADMIN'])],
  ] as const)(
    'omits the link and disclosure for a %s even with stale navigation',
    async (_, denied) => {
      const [source] = await Promise.all(readOperationalSearchSources(denied, visible));
      expect(source.entries[0]).not.toHaveProperty('demandHref');
      expect(gateway.mock.calls.map(([{ path }]) => path)).toEqual([productsPath]);
    },
  );

  it('does not read disclosure when procurement is disabled or the demand page is hidden', async () => {
    const [hidden] = await Promise.all(readOperationalSearchSources(buyer, new Set([marketplace])));
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'search-test',
      modules: ['parts'],
    });
    const [disabled] = await Promise.all(readOperationalSearchSources(buyer, visible));
    expect(hidden.entries[0]).not.toHaveProperty('demandHref');
    expect(disabled.entries[0]).not.toHaveProperty('demandHref');
    expect(gateway.mock.calls.map(([{ path }]) => path)).toEqual([productsPath, productsPath]);
  });

  it('makes no reads under a mismatched organization pin', () => {
    expect(() =>
      readOperationalSearchSources({ ...buyer, organizationId: 'ORG_B' }, visible),
    ).toThrow(UnresolvedSessionOrganization);
    expect(gateway).not.toHaveBeenCalled();
  });
});
