/** @jest-environment node */

import { AGGREGATIONS, BUYER_RFQS, SUPPLIER_INVITATIONS, type PortalItem } from '@/app/nav';
import { fetchAssets, type AssetPage } from '@/server/assets';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import { fetchWarehouses } from '@/server/inventory';
import { searchProducts, type Product } from '@/server/marketplace';
import { fetchOrder, ORDERS_PER_PAGE } from '@/server/orders';
import { pageParams, pageParamsWithContext } from '@/server/page-context';
import { fetchProjects } from '@/server/projects';
import { fetchOrganization, fetchOrganizationDirectory } from '@/server/organizations';
import { fetchRfq } from '@/server/rfqs';
import { listSellerOffers, type SellerOffer } from '@/server/seller-offers';
import type { WebSession } from '@/server/session';
import { credentialHeaders, UnresolvedSessionOrganization } from '@/server/session-organization';
import { fetchSuppliers } from '@/server/suppliers';
import { actingAccessToken } from '@/test/session-token';

import { loadSearchCatalog } from './catalog';
import { searchEntries } from './match';
import { SEARCH_RECORDS_PER_SOURCE } from './records';

jest.mock('@/server/organizations', () => ({
  fetchOrganization: jest.fn(),
  fetchOrganizationDirectory: jest.fn(),
}));

const baseline = [
  { href: '/', label: 'خانه' },
  { href: '/search', label: 'جست‌وجو' },
  { href: '/organizations', label: 'سازمان و اعضا' },
];
const operational = [
  { href: '/assets', label: 'ماشین‌آلات' },
  { href: '/projects', label: 'پروژه‌ها' },
  { href: '/inventory', label: 'انبارها' },
];
let mockVisibleLinks: PortalItem[] = baseline;
jest.mock('@/app/PortalSidebar', () => ({ visiblePortalNavigation: () => mockVisibleLinks }));
jest.mock('@/server/assets', () => ({ fetchAssets: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
}));
jest.mock('@/server/projects', () => ({ fetchProjects: jest.fn() }));
jest.mock('@/server/inventory', () => ({ fetchWarehouses: jest.fn() }));
jest.mock('@/server/suppliers', () => ({ fetchSuppliers: jest.fn() }));
jest.mock('@/server/marketplace', () => ({
  ...jest.requireActual<typeof import('@/server/marketplace')>('@/server/marketplace'),
  searchProducts: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    WEB_SESSION_SECRET: 'operational-search-test-secret-is-not-a-real-secret',
    WEB_PROJECT_ROLES: [],
    WEB_PROJECT_READER_ROLES: [],
    WEB_CONTRACT_READER_ROLES: [],
    WEB_INVENTORY_ROLES: [],
    WEB_INVENTORY_READER_ROLES: [],
    WEB_PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER'],
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
    WEB_PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
    WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES: [],
  }),
}));

const readOrganization = jest.mocked(fetchOrganization);
const readDirectory = jest.mocked(fetchOrganizationDirectory);
const readAssets = jest.mocked(fetchAssets);
const readProjects = jest.mocked(fetchProjects);
const readWarehouses = jest.mocked(fetchWarehouses);
const readProducts = jest.mocked(searchProducts);
const readSuppliers = jest.mocked(fetchSuppliers);
const gateway = jest.mocked(callGateway);

beforeEach(() => {
  mockVisibleLinks = baseline;
  readOrganization.mockReset();
  readDirectory.mockReset();
  readAssets.mockReset();
  readProjects.mockReset();
  readWarehouses.mockReset();
  readProducts.mockReset().mockResolvedValue({ kind: 'FORBIDDEN' });
  readSuppliers.mockReset().mockResolvedValue({ kind: 'FORBIDDEN' });
  gateway.mockReset().mockResolvedValue({ data: { items: [] }, correlationId: 'search-test' });
});

function makeSession(organizationId: string | null, roles: readonly string[]): WebSession {
  return {
    subject: 'USR_SEARCH',
    username: 'reader',
    csrfToken: 'test-csrf',
    refreshToken: 'test-refresh',
    accessTokenExpiresAt: 2000000000,
    issuedAt: 1900000000,
    organizationId,
    accessToken: actingAccessToken(
      organizationId,
      roles,
      organizationId === null ? { realm_access: { roles } } : {},
    ),
  };
}

function successfulOrganization(id: string, name: string): Awaited<ReturnType<typeof fetchOrganization>> {
  return {
    kind: 'OK',
    data: {
      id,
      name,
      shortName: null,
      externalCode: null,
      type: 'DEHYARI',
      status: 'ACTIVE',
      parentId: null,
      path: null,
      depth: 0,
      createdAt: '',
      updatedAt: '',
    },
  };
}

afterEach(() => {
  jest.restoreAllMocks();
});

// Resolve startup navigation in a fresh module and keep the same profile for request-time readers.
function useProvinceNavigation(session: WebSession, modules: string[], hasDiscoveryPages = true): void {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    WEB_HAS_DISCOVERY_PAGES: String(hasDiscoveryPages),
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'search-test', modules }),
  });
  jest.isolateModules(() => {
    const { visiblePortalNavigation } =
      jest.requireActual<typeof import('@/app/PortalSidebar')>('@/app/PortalSidebar');
    mockVisibleLinks = [...visiblePortalNavigation(session)];
  });
}

describe('supplier directory in portal search', () => {
  const reader = makeSession('ORG_A', ['FLEET_MANAGER']);
  const directory = { href: '/suppliers', label: 'تأمین‌کنندگان' };
  const supplier = {
    id: 'SUP_4101',
    organizationId: 'ORG_A',
    displayName: 'قطعه‌سازان کویر',
    status: 'ACTIVE',
    capabilities: ['PRIVATE_CATEGORY'],
    qualifiedFor: ['PRIVATE_WORK'],
    registeredAt: '2026-12-16T08:00:00.000Z',
    privateScore: 7654321,
  };
  const foreign = { ...supplier, id: 'SUP_4102', organizationId: 'ORG_B', displayName: 'سپهر' };

  beforeEach(() => {
    readOrganization.mockResolvedValue({ kind: 'FORBIDDEN' });
    readSuppliers.mockImplementation(
      jest.requireActual<typeof import('@/server/suppliers')>('@/server/suppliers').fetchSuppliers,
    );
  });

  it.each(['parts', 'procurement'])(
    'scopes the %s directory and projects only readable links',
    async (module) => {
      useProvinceNavigation(reader, [module]);
      gateway.mockResolvedValueOnce({
        data: {
          items: [
            foreign,
            { ...supplier, displayName: ' \u202e' + supplier.displayName + ' ' },
            { ...supplier, id: '..', displayName: 'نامعتبر' },
            { ...supplier, id: 'SUP_\ud800', displayName: 'نامعتبر' },
            { ...supplier, id: 'SUP_4103', displayName: ' \u202e' },
          ],
          hasMore: true,
          nextCursor: 'PRIVATE_CURSOR',
        },
        correlationId: 'supplier-list',
      });
      const catalog = await loadSearchCatalog(reader);
      expect(gateway).toHaveBeenCalledTimes(1);
      const [request] = gateway.mock.calls[0]!;
      expect(request.path).toBe('/v1/suppliers?limit=20&organizationId=ORG_A');
      expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG_A');

      const matches = searchEntries(catalog.entries, 'كوير');
      expect(matches).toEqual([
        {
          id: 'supplier:SUP_4101',
          group: 'supplier',
          title: supplier.displayName,
          identifier: supplier.id,
          href: expect.any(String),
        },
      ]);
      expect(searchEntries(catalog.entries, 'sup۴۱۰۱')).toEqual(matches);
      expect(searchEntries(catalog.entries, 'SUP_4102')).toEqual([]);
      const serialized = JSON.stringify(catalog);
      expect(serialized).not.toMatch(
        /سپهر|SUP_4102|نامعتبر|ORG_[AB]|PRIVATE|7654321|ACTIVE|registeredAt/,
      );
      for (const token of [reader.accessToken, reader.refreshToken, reader.csrfToken]) {
        expect(serialized).not.toContain(token);
      }

      const link = catalog.entries.find(({ id }) => id === '/suppliers')!;
      expect(catalog.recordCoverage).toContainEqual({
        group: 'supplier',
        label: directory.label,
        href: link.href,
        state: 'READY',
        count: 1,
        limited: true,
      });
      const detail = new URL(matches[0]!.href, 'https://portal.test');
      expect(detail.pathname).toBe('/suppliers/SUP_4101');
      expect(link.href).toBe('/suppliers' + detail.search);
      const query = Object.fromEntries(detail.searchParams);
      expect(await pageParamsWithContext(reader, query)).toEqual({ kind: 'valid', params: {} });
      const switched = makeSession('ORG_B', ['FLEET_MANAGER']);
      expect(await pageParamsWithContext(switched, query)).toEqual({
        kind: 'rejected',
        params: {},
      });
    },
  );

  it('does not infer directory access from a related link when suppliers are disabled', async () => {
    useProvinceNavigation(reader, ['inventory']);
    mockVisibleLinks.push({ href: SUPPLIER_INVITATIONS, label: 'دعوت‌ها' });
    const catalog = await loadSearchCatalog(reader);
    expect(readSuppliers).not.toHaveBeenCalled();
    expect(JSON.stringify(catalog)).not.toContain('/suppliers');
  });

  it.each([
    ['no organization', makeSession(null, ['SYSTEM_ADMIN'])],
    ['unrelated role', makeSession('ORG_A', ['DRIVER'])],
    ['auditor override', makeSession('ORG_A', ['SYSTEM_ADMIN', 'AUDITOR'])],
  ] as const)('rejects a stale directory menu for %s', async (_reason, session) => {
    mockVisibleLinks = [directory];
    const catalog = await loadSearchCatalog(session);
    expect(readSuppliers).not.toHaveBeenCalled();
    expect(catalog.recordCoverage).toEqual([]);
    expect(catalog.entries).toEqual([]);
  });

  it('keeps platform reads tenant-authenticated, bounded and free of private fields', async () => {
    mockVisibleLinks = [directory];
    const items = Array.from({ length: SEARCH_RECORDS_PER_SOURCE + 1 }, (_, index) => ({
      ...foreign,
      id: 'SUP_' + index,
    }));
    gateway.mockResolvedValueOnce({
      data: { items, hasMore: false, nextCursor: null },
      correlationId: 'platform',
    });
    const catalog = await loadSearchCatalog(makeSession('ORG_A', ['UNION_ADMIN']));
    expect(gateway).toHaveBeenCalledTimes(1);
    const [request] = gateway.mock.calls[0]!;
    expect(request.path).toBe('/v1/suppliers?limit=20');
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG_A');
    expect(searchEntries(catalog.entries, foreign.displayName)).toHaveLength(
      SEARCH_RECORDS_PER_SOURCE,
    );
    expect(JSON.stringify(catalog)).not.toMatch(/SUP_20|PRIVATE|ORG_B|7654321/);
  });

  it('omits supplier coverage when the gateway forbids the directory read', async () => {
    mockVisibleLinks = [directory];
    gateway.mockRejectedValueOnce(new GatewayRequestError(403, 'denied'));
    const catalog = await loadSearchCatalog(reader);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(catalog.recordCoverage).toEqual([]);
    expect(catalog.entries).toEqual([]);
  });

  it('returns other results when the supplier read exceeds the source deadline', async () => {
    jest.useFakeTimers();
    try {
      mockVisibleLinks = [...baseline, directory];
      readOrganization.mockResolvedValue(successfulOrganization('ORG_A', 'سازمان نمونه'));
      gateway.mockImplementationOnce(() => new Promise(() => undefined));
      const pending = loadSearchCatalog(reader);
      await jest.advanceTimersByTimeAsync(1200);
      const catalog = await pending;
      expect(catalog.entries.some(({ group }) => group === 'organization')).toBe(true);
      expect(catalog.recordCoverage).toEqual([
        expect.objectContaining({
          group: 'supplier',
          state: 'UNAVAILABLE',
          count: 0,
          limited: false,
        }),
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('buyer RFQs in portal search', () => {
  const buyer = makeSession('ORG-A', ['PROCUREMENT_USER']);
  const enabled = ['procurement', 'rfq'];
  const rfq = {
    id: 'RFQ-1001', organizationId: 'ORG-A', aggregationId: 'AGG-1', productId: 'PRD_PRIVATE',
    status: 'PUBLISHED', version: 1, totalQuantity: 3, closedAt: null, cancelledAt: null,
    issuedAt: '2026-12-16T08:00:00.000Z', quotationClosingAt: '2026-12-20T08:00:00.000Z',
    invitedSupplierOrganizationIds: ['ORG-PRIVATE'],
    quotations: [{ unitPriceMinor: '987654321', currency: 'IRR', terms: 'sealed terms' }],
  };

  beforeEach(() => {
    readOrganization.mockResolvedValue({ kind: 'FORBIDDEN' });
  });

  it('indexes one bounded page of IDs and opens the buyer detail only in the original context', async () => {
    useProvinceNavigation(buyer, enabled);
    const items = Array.from({ length: 20 }, (_, index) => ({ ...rfq, id: 'RFQ-' + (1020 - index) }));
    gateway.mockResolvedValueOnce({ data: { items, nextCursor: rfq.id }, correlationId: 'list' });
    const catalog = await loadSearchCatalog(buyer);
    expect(gateway).toHaveBeenCalledTimes(1);
    const [request] = gateway.mock.calls[0]!;
    expect(request.path).toBe('/v1/rfqs?side=BUYER&limit=20');
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-A');
    const destination = catalog.entries.find(({ id }) => id === BUYER_RFQS)!;
    expect(catalog.recordCoverage).toContainEqual({
      group: 'buyerRfq', label: 'استعلام‌های خرید', href: destination.href,
      state: 'READY', count: SEARCH_RECORDS_PER_SOURCE, limited: true,
    });
    const matches = searchEntries(catalog.entries, 'rfq۱۰۰۱');
    expect(matches).toEqual([{
      id: 'buyerRfq:RFQ-1001', group: 'buyerRfq', title: 'استعلام خرید',
      identifier: rfq.id, href: expect.any(String),
    }]);
    expect(searchEntries(catalog.entries, 'RFQ-1000')).toEqual([]);
    expect(JSON.stringify(catalog)).not.toMatch(/PRIVATE|AGG-1|987654321|IRR|sealed|quotation|PUBLISHED|ORG-A/);
    const url = new URL(matches[0]!.href, 'https://portal.test');
    expect(url.pathname).toBe('/procurement/discovery/RFQ-1001');
    const query = Object.fromEntries(url.searchParams);
    expect(await pageParams(buyer, query)).toEqual({ side: 'BUYER' });
    expect(await pageParams(makeSession('ORG-B', ['PROCUREMENT_USER']), query)).toEqual({});

    gateway.mockResolvedValueOnce({
      data: {
        ...rfq, procurementNature: 'INQUIRY',
        criteria: [{ code: 'QUALITY', label: 'کیفیت کالا', weightBp: 10000, scoringMethod: 'MANUAL_SCORE', maxScore: 10 }],
      },
      correlationId: 'detail',
    });
    const id = decodeURIComponent(url.pathname.slice('/procurement/discovery/'.length));
    expect(await fetchRfq(buyer, id, 'BUYER')).toMatchObject({ kind: 'OK', data: { id: rfq.id } });
    expect(gateway.mock.calls[1]![0].path).toBe('/v1/rfqs/RFQ-1001');
  });

  it.each([
    ['supplier only', makeSession('ORG-A', ['SUPPLIER']), enabled, SUPPLIER_INVITATIONS],
    ['supplier with a buyer role', makeSession('ORG-A', ['SUPPLIER', 'PROCUREMENT_USER']), enabled, SUPPLIER_INVITATIONS],
    ['disabled RFQs', buyer, ['procurement'], AGGREGATIONS],
    ['no active tenant', makeSession(null, ['PROCUREMENT_USER']), enabled, null],
  ] as const)('makes no buyer read for %s', async (_reason, session, modules, visible) => {
    useProvinceNavigation(session, [...modules]);
    const catalog = await loadSearchCatalog(session);
    expect(gateway).not.toHaveBeenCalled();
    if (visible) expect(catalog.entries.some(({ id }) => id === visible)).toBe(true);
    expect(catalog.entries.some(({ id }) => id === BUYER_RFQS)).toBe(false);
    expect(JSON.stringify(catalog)).not.toContain('buyerRfq');
  });

  it('skips even an eligible buyer when the build has no discovery pages', async () => {
    useProvinceNavigation(buyer, enabled, false);
    const catalog = await loadSearchCatalog(buyer);
    expect(catalog.entries.some(({ id }) => id === BUYER_RFQS)).toBe(false);
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rejects the whole page when a foreign RFQ accompanies an own record', async () => {
    useProvinceNavigation(buyer, enabled);
    const items = [rfq, { ...rfq, id: 'RFQ-1000', organizationId: 'ORG-B' }];
    gateway.mockResolvedValueOnce({ data: { items, nextCursor: null }, correlationId: 'mixed' });
    const catalog = await loadSearchCatalog(buyer);
    expect(catalog.recordCoverage).toContainEqual(expect.objectContaining({
      group: 'buyerRfq', state: 'UNAVAILABLE', count: 0,
    }));
    expect(JSON.stringify(catalog)).not.toMatch(/RFQ-100|ORG-B|PRIVATE|987654321|sealed/);
  });

  it('omits records and coverage on a buyer read denial', async () => {
    useProvinceNavigation(buyer, enabled);
    gateway.mockRejectedValueOnce(new GatewayRequestError(403, 'denied'));
    const catalog = await loadSearchCatalog(buyer);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(catalog)).not.toContain('buyerRfq');
  });
});

describe('marketplace records in portal search', () => {
  const buyer = makeSession('ORG_A', ['PROCUREMENT_USER']);
  const supplier = makeSession('ORG_A', ['SUPPLIER']);
  const dual = makeSession('ORG_A', ['PROCUREMENT_USER', 'SUPPLIER']);
  const order = {
    id: 'ORD_1001', status: 'PENDING', createdAt: '2026-09-20T08:00:00.000Z',
    buyerOrganizationId: 'ORG_A', supplierOrganizationId: 'ORG_PRIVATE',
    totalAmountMinor: '90000000', currency: 'IRR', cancellationReason: 'private note',
    lines: [{
      offerId: 'OFR_PRIVATE', productId: 'PRD_PRIVATE', productName: 'private line',
      quantity: 2, unitPriceMinor: '45000000', lineTotalMinor: '90000000', currency: 'IRR',
    }],
  };
  const incoming = {
    ...order, id: 'ORD_2002', buyerOrganizationId: 'ORG_PRIVATE', supplierOrganizationId: 'ORG_A',
  };
  const offer: SellerOffer = {
    id: 'OFR_3003', productId: 'PRD_PRIVATE', supplierOrganizationId: 'ORG_A',
    version: 1, revision: '2026-09-20T08:00:00.000Z', status: 'DRAFT',
    unitPriceMinor: '987654321', currency: 'IRR', availableQuantity: 321, minimumQuantity: 12, leadTimeDays: 9,
  };

  function mockSupplierLists({
    offers = { items: [], nextCursor: null }, orders = { items: [] }, purchases = { items: [] },
  }: { offers?: unknown; orders?: unknown; purchases?: unknown }): void {
    gateway.mockImplementation(async ({ path }) => ({
      data: path === '/v1/offers' ? offers : path.includes('role=SUPPLIER') ? orders : purchases,
      correlationId: 'search-test',
    }));
  }

  const product: Product = {
    id: 'PRD_SEED_FILTER',
    name: 'فیلتر روغن',
    sku: 'FLT-1001',
    description: 'private description',
    kind: 'GOOD',
    category: 'قطعات',
    unit: 'عدد',
    offers: [{
      id: 'OFR_TEST', productId: 'PRD_SEED_FILTER', supplierOrganizationId: 'ORG_SELLER',
      unitPriceMinor: '780000', currency: 'IRR', availableQuantity: 2, leadTimeDays: 1,
      minimumQuantity: 1, version: 1, supplierQualification: 'UNAVAILABLE',
    }],
  };

  beforeEach(() => {
    readOrganization.mockResolvedValue({ kind: 'FORBIDDEN' });
    readProducts.mockResolvedValue({ kind: 'OK', data: { items: [product] } });
  });

  it('limits the parts-only buyer to the first records and links names and SKUs without offer data', async () => {
    useProvinceNavigation(buyer, ['parts']);
    const items = Array.from({ length: SEARCH_RECORDS_PER_SOURCE + 1 }, (_, index) =>
      index === 0 ? product : {
        ...product, id: 'PRD_TEST_' + index, name: 'تسمه ' + index, sku: 'FLT-' + (1001 + index),
      });
    readProducts.mockResolvedValue({ kind: 'OK', data: { items } });

    const catalog = await loadSearchCatalog(buyer);
    expect(readProducts).toHaveBeenCalledTimes(1);
    expect(readProducts).toHaveBeenCalledWith(buyer);
    expect(gateway.mock.calls.some(([{ path }]) => path.startsWith('/v1/offers'))).toBe(false);
    expect(JSON.stringify(catalog)).not.toMatch(/sellerOffer|marketplace\/offers|OFR_TEST/);
    const records = catalog.entries.filter(({ group }) => group === 'product');
    expect(records).toHaveLength(SEARCH_RECORDS_PER_SOURCE);
    expect(catalog.recordCoverage).toContainEqual(expect.objectContaining({
      group: 'product', state: 'READY', count: SEARCH_RECORDS_PER_SOURCE, limited: true,
    }));
    const expected = {
      id: 'product:PRD_SEED_FILTER', group: 'product', title: product.name,
      identifier: product.sku, href: '/marketplace/PRD_SEED_FILTER',
    };
    for (const query of ['فيلتر روغن', 'flt-۱۰۰۱', 'FLT1001']) {
      expect(searchEntries(records, query)).toEqual([expected]);
    }
    expect(records.at(-1)?.identifier).toBe(items[SEARCH_RECORDS_PER_SOURCE - 1]?.sku);
    expect(JSON.stringify(catalog)).not.toMatch(/ORG_SELLER|780000|private description/);
  });

  it('opens a buyer ID in its original organization without indexing order contents or the cursor', async () => {
    useProvinceNavigation(buyer, ['parts']);
    gateway.mockResolvedValueOnce({
      data: { items: [order], nextCursor: 'private cursor' }, correlationId: 'list',
    });
    const catalog = await loadSearchCatalog(buyer);
    expect(gateway).toHaveBeenCalledTimes(1);
    const [request] = gateway.mock.calls[0]!;
    expect(request.path).toBe(`/v1/orders?role=BUYER&limit=${ORDERS_PER_PAGE}`);
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG_A');
    expect(catalog.recordCoverage).toContainEqual({
      group: 'order', label: 'سفارش‌های خرید', href: '/orders', state: 'READY', count: 1, limited: true,
    });
    const matches = searchEntries(catalog.entries, 'ord-۱۰۰۱');
    expect(matches).toEqual([{
      id: 'order:ORD_1001', group: 'order', title: 'سفارش خرید',
      identifier: order.id, href: expect.any(String),
    }]);
    expect(searchEntries(catalog.entries, 'ORD_1002')).toEqual([]);
    expect(JSON.stringify(catalog)).not.toMatch(/PRIVATE|private|90000000|45000000|IRR|PENDING|ORG_A/);
    const url = new URL(matches[0]!.href, 'https://portal.test');
    expect(url.pathname).toBe('/orders/ORD_1001');
    const query = Object.fromEntries(url.searchParams);
    expect(await pageParams(buyer, query)).toEqual({ role: 'BUYER' });
    expect(await pageParams(makeSession('ORG_B', ['PROCUREMENT_USER']), query)).toEqual({});

    gateway.mockResolvedValueOnce({ data: order, correlationId: 'detail' });
    const id = decodeURIComponent(url.pathname.slice('/orders/'.length));
    expect(await fetchOrder(buyer, id)).toMatchObject({ kind: 'OK', data: { id: order.id } });
    expect(gateway.mock.calls[1]![0].path).toBe('/v1/orders/ORD_1001');
  });

  it('caps oversized order pages even without a cursor', async () => {
    useProvinceNavigation(buyer, ['parts']);
    const items = Array.from({ length: SEARCH_RECORDS_PER_SOURCE + 1 }, (_, index) => ({
      ...order, id: 'ORD_' + index,
    }));
    gateway.mockResolvedValueOnce({ data: { items }, correlationId: 'oversized' });
    const { entries, recordCoverage } = await loadSearchCatalog(buyer);
    expect(entries.filter(({ group }) => group === 'order')).toHaveLength(SEARCH_RECORDS_PER_SOURCE);
    expect(recordCoverage).toContainEqual(expect.objectContaining({ group: 'order', limited: true }));
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['unavailable gateway', null],
    ['foreign buyer', { ...order, id: 'ORD_2002', buyerOrganizationId: 'ORG_B' }],
    ['invalid total', { ...order, id: 'ORD_2002', totalAmountMinor: '1' }],
  ] as const)('withholds the entire order page for %s and keeps products searchable', async (_, invalid) => {
    useProvinceNavigation(buyer, ['parts']);
    if (invalid) gateway.mockResolvedValueOnce({ data: { items: [order, invalid] }, correlationId: 'bad-page' });
    else gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'unavailable'));
    const catalog = await loadSearchCatalog(buyer);
    expect(catalog.recordCoverage).toContainEqual(expect.objectContaining({
      group: 'order', state: 'UNAVAILABLE', count: 0, limited: false,
    }));
    expect(JSON.stringify(catalog)).not.toMatch(/ORD_|PRIVATE|90000000/);
    expect(searchEntries(catalog.entries, product.sku)).toHaveLength(1);
  });

  it('hides order coverage and records when the gateway forbids the buyer read', async () => {
    useProvinceNavigation(buyer, ['parts']);
    gateway.mockRejectedValueOnce(new GatewayRequestError(403, 'denied'));
    const { entries, recordCoverage } = await loadSearchCatalog(buyer);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect([...entries, ...recordCoverage].some(({ group }) => group === 'order')).toBe(false);
  });

  it('finds only incoming references for a supplier and binds both links to the supplier tenant', async () => {
    useProvinceNavigation(supplier, ['parts']);
    mockSupplierLists({ orders: { items: [incoming], nextCursor: 'private cursor' } });
    const catalog = await loadSearchCatalog(supplier);
    expect(gateway).toHaveBeenCalledTimes(2);
    const [request] = gateway.mock.calls.find(([{ path }]) => path.startsWith('/v1/orders?'))!;
    expect(request.path).toBe(`/v1/orders?role=SUPPLIER&limit=${ORDERS_PER_PAGE}`);
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG_A');
    const matches = searchEntries(catalog.entries, 'ord-۲۰۰۲');
    expect(matches).toEqual([{
      id: 'supplierOrder:ORD_2002', group: 'supplierOrder', title: 'سفارش دریافتی',
      identifier: incoming.id, href: expect.any(String),
    }]);
    expect(searchEntries(catalog.entries, 'ORD_2003')).toEqual([]);
    expect(JSON.stringify(catalog)).not.toMatch(/PRIVATE|private|90000000|45000000|IRR|PENDING|ORG_A/);
    const coverage = catalog.recordCoverage.find(({ group }) => group === 'supplierOrder');
    expect(coverage).toMatchObject({ state: 'READY', count: 1, limited: true });
    const detail = new URL(matches[0]!.href, 'https://portal.test');
    const list = new URL(coverage!.href, 'https://portal.test');
    expect(detail.pathname).toBe('/orders/ORD_2002');
    expect(list.pathname).toBe('/orders');
    for (const url of [detail, list]) {
      const query = Object.fromEntries(url.searchParams);
      expect(await pageParams(supplier, query)).toEqual({ role: 'SUPPLIER' });
      expect(await pageParams(makeSession('ORG_B', ['SUPPLIER']), query)).toEqual({});
    }
  });

  it('retains both order groups for a dual-role user', async () => {
    useProvinceNavigation(dual, ['parts']);
    mockSupplierLists({ orders: { items: [incoming] }, purchases: { items: [order] } });
    const { entries, recordCoverage } = await loadSearchCatalog(dual);
    expect(gateway).toHaveBeenCalledTimes(3);
    expect(searchEntries(entries, 'ord').map(({ id }) => id)).toEqual([
      'order:ORD_1001', 'supplierOrder:ORD_2002',
    ]);
    expect(recordCoverage.map(({ group }) => group)).toEqual(expect.arrayContaining(['order', 'supplierOrder']));
  });

  it('rejects a mixed supplier page even when the foreign row belongs to the buyer', async () => {
    useProvinceNavigation(dual, ['parts']);
    mockSupplierLists({ orders: { items: [incoming, order] }, purchases: { items: [order] } });
    const { entries, recordCoverage } = await loadSearchCatalog(dual);
    expect(searchEntries(entries, 'ord').map(({ id }) => id)).toEqual(['order:ORD_1001']);
    expect(recordCoverage).toContainEqual(expect.objectContaining({
      group: 'supplierOrder', state: 'UNAVAILABLE', count: 0,
    }));
  });

  it('hides forbidden supplier coverage and results', async () => {
    useProvinceNavigation(supplier, ['parts']);
    gateway.mockRejectedValue(new GatewayRequestError(403, 'supplier-denied'));
    const { entries, recordCoverage } = await loadSearchCatalog(supplier);
    expect(gateway).toHaveBeenCalledTimes(2);
    expect([...entries, ...recordCoverage].some(({ group }) =>
      group === 'supplierOrder' || group === 'sellerOffer')).toBe(false);
  });

  it('opens the exact seller filter in its signed tenant and indexes only the offer ID', async () => {
    useProvinceNavigation(supplier, ['parts']);
    mockSupplierLists({ offers: {
      items: [offer], nextCursor: offer.id,
      products: [{ id: offer.productId, sku: 'PRIVATE', name: 'private label', status: 'ACTIVE' }],
    } });
    const catalog = await loadSearchCatalog(supplier);
    const requests = gateway.mock.calls.filter(([{ path }]) => path.startsWith('/v1/offers'));
    expect(requests).toHaveLength(1);
    const [request] = requests[0]!;
    expect(request.path).toBe('/v1/offers');
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG_A');
    const matches = searchEntries(catalog.entries, 'ofr-۳۰۰۳');
    expect(matches).toEqual([{
      id: 'sellerOffer:OFR_3003', group: 'sellerOffer', title: 'پیشنهاد فروش',
      identifier: offer.id, href: expect.any(String),
    }]);
    expect(searchEntries(catalog.entries, 'OFR_3004')).toEqual([]);
    expect(catalog.recordCoverage).toContainEqual({
      group: 'sellerOffer', label: 'پیشنهادهای فروش سازمان', href: '/marketplace/offers',
      state: 'READY', count: 1, limited: true,
    });
    expect(JSON.stringify(catalog)).not.toMatch(
      /PRIVATE|private|987654321|IRR|DRAFT|ORG_A|unitPriceMinor|availableQuantity|minimumQuantity|leadTimeDays/,
    );
    const url = new URL(matches[0]!.href, 'https://portal.test');
    expect(url.pathname).toBe('/marketplace/offers');
    const query = Object.fromEntries(url.searchParams);
    const params = await pageParams(supplier, query);
    expect(params).toEqual({ offerQ: offer.id });
    expect(await pageParams(makeSession('ORG_B', ['SUPPLIER']), query)).toEqual({});
    gateway.mockResolvedValueOnce({ data: { items: [offer], nextCursor: null }, correlationId: 'filter' });
    await expect(listSellerOffers(supplier, undefined, undefined, params.offerQ)).resolves.toMatchObject({ kind: 'OK' });
    expect(gateway.mock.calls.at(-1)![0].path).toBe('/v1/offers?q=OFR_3003');
  });

  it('caps the seller list even when the upstream has no next page', async () => {
    useProvinceNavigation(supplier, ['parts']);
    const items = Array.from({ length: SEARCH_RECORDS_PER_SOURCE + 1 }, (_, i) => ({ ...offer, id: 'OFR_' + i }));
    mockSupplierLists({ offers: { items, nextCursor: null } });
    const { entries, recordCoverage } = await loadSearchCatalog(supplier);
    expect(entries.filter(({ group }) => group === 'sellerOffer').map(({ identifier }) => identifier))
      .toEqual(items.slice(0, SEARCH_RECORDS_PER_SOURCE).map(({ id }) => id));
    expect(recordCoverage).toContainEqual(expect.objectContaining({
      group: 'sellerOffer', state: 'READY', count: SEARCH_RECORDS_PER_SOURCE, limited: true,
    }));
  });

  it('rejects the whole seller page for a foreign row beyond the search cap', async () => {
    useProvinceNavigation(supplier, ['parts']);
    const items = Array.from({ length: SEARCH_RECORDS_PER_SOURCE }, (_, i) => ({ ...offer, id: 'OFR_' + i }));
    items.push({ ...offer, id: 'OFR_FOREIGN', supplierOrganizationId: 'ORG_B' });
    mockSupplierLists({ offers: { items, nextCursor: null } });
    const catalog = await loadSearchCatalog(supplier);
    expect(catalog.recordCoverage).toContainEqual(expect.objectContaining({
      group: 'sellerOffer', state: 'UNAVAILABLE', count: 0, limited: false,
    }));
    expect(JSON.stringify(catalog)).not.toMatch(/OFR_|offerQ|PRIVATE|987654321|IRR|DRAFT|ORG_B/);
    expect(searchEntries(catalog.entries, product.sku)).toHaveLength(1);
  });

  it('skips seller offers when only the product destination is visible', async () => {
    mockVisibleLinks = [{ href: '/marketplace', label: 'بازارچه' }];
    const catalog = await loadSearchCatalog(supplier);
    expect(gateway).not.toHaveBeenCalled();
    expect(JSON.stringify(catalog)).not.toMatch(/sellerOffer|marketplace\/offers|OFR_|780000/);
  });

  it.each([
    ['parts disabled', buyer, ['procurement']],
    ['parts disabled for supplier', supplier, ['procurement']],
    ['supplier auditor', makeSession('ORG_A', ['SUPPLIER', 'AUDITOR']), ['parts']],
    ['unrelated role', makeSession('ORG_A', ['FLEET_MANAGER']), ['parts']],
    ['auditor', makeSession('ORG_A', ['PROCUREMENT_USER', 'AUDITOR']), ['parts']],
    ['no active tenant', makeSession(null, ['SYSTEM_ADMIN']), ['parts']],
  ] as const)('does not request or expose products, orders or offers for %s', async (_reason, session, modules) => {
    useProvinceNavigation(session, [...modules]);
    const catalog = await loadSearchCatalog(session);
    expect(readProducts).not.toHaveBeenCalled();
    expect(gateway).not.toHaveBeenCalled();
    expect(JSON.stringify(catalog)).not.toMatch(/sellerOffer|OFR_|پیشنهاد فروش|987654321|780000/);
    expect(JSON.stringify(catalog)).not.toMatch(/marketplace|PRD_SEED_FILTER|FLT-1001|فیلتر روغن|\/orders|ORD_|سفارش‌های خرید/);
  });

  it('rejects a stale tenant before reading even with visible parts links', async () => {
    useProvinceNavigation(buyer, ['parts']);
    await expect(loadSearchCatalog({ ...buyer, organizationId: 'ORG_B' }))
      .rejects.toThrow(UnresolvedSessionOrganization);
    expect(gateway).not.toHaveBeenCalled();
    expect(readProducts).not.toHaveBeenCalled();
  });

  it('hides product records and coverage when the gateway denies the read', async () => {
    useProvinceNavigation(buyer, ['parts']);
    readProducts.mockResolvedValue({ kind: 'FORBIDDEN' });
    const { entries, recordCoverage } = await loadSearchCatalog(buyer);
    expect(readProducts).toHaveBeenCalledTimes(1);
    expect([...entries, ...recordCoverage].some(({ group }) => group === 'product')).toBe(false);
  });
});

describe('module aliases in the search catalog', () => {
  it.each(['__proto__', 'constructor', 'toString', 'unknown-module'])(
    'keeps %s alias-free while preserving visible marketplace results',
    async (destination) => {
      mockVisibleLinks = [
        { href: '/other', label: 'سایر', destination },
        { href: '/marketplace', label: 'بازار' },
      ];
      const { entries } = await loadSearchCatalog(makeSession('ORG_SEARCH', ['PROCUREMENT_USER']));

      expect(entries.map(({ id }) => id)).toEqual([destination, '/marketplace']);
      expect(entries[0]?.aliases).toBeUndefined();
      expect(entries[1]?.aliases).toEqual(['بازارچه', 'کالا', 'خدمات', 'خرید کالا', 'خرید مستقیم قطعات']);
      expect(searchEntries(entries, 'خرید مستقیم قطعات')).toEqual([entries[1]]);
    },
  );
});

describe('organization permission in the search catalog', () => {
  it('skips the directory when the organization destination is hidden for a platform admin', async () => {
    mockVisibleLinks = baseline.filter(({ href }) => href !== '/organizations');
    const result = await loadSearchCatalog(makeSession(null, ['SYSTEM_ADMIN', 'AUDITOR']));
    expect(readOrganization).not.toHaveBeenCalled();
    expect(readDirectory).not.toHaveBeenCalled();
    expect(result.organizationsAvailable).toBe(true);
    expect(result.entries.map(({ href }) => href)).toEqual(['/']);
  });

  it('keeps an unscoped account without the platform role out of both APIs', async () => {
    const result = await loadSearchCatalog(makeSession(null, ['DRIVER']));
    expect(readOrganization).not.toHaveBeenCalled();
    expect(readDirectory).not.toHaveBeenCalled();
    expect(result.entries.map(({ href }) => href)).toEqual(['/', '/organizations']);
  });

  it('reads the existing directory only for the unscoped platform administrator', async () => {
    const session = makeSession(null, ['SYSTEM_ADMIN']);
    readDirectory.mockResolvedValueOnce({
      kind: 'OK',
      data: [{ id: 'ORG_A', name: 'الف' }],
    });
    const result = await loadSearchCatalog(session);
    expect(readDirectory).toHaveBeenCalledWith(session);
    expect(readOrganization).not.toHaveBeenCalled();
    expect(result.entries.find(({ group }) => group === 'organization')?.title).toBe('الف');
  });

  it('only reads the pinned organization after a token changes its active organization', async () => {
    const session = makeSession('ORG_A', ['ORGANIZATION_ADMIN']);
    const changed = {
      ...session,
      accessToken: actingAccessToken('ORG_B', ['ORGANIZATION_ADMIN'], {
        org_ids: ['ORG_A', 'ORG_B'],
        org_roles: ['ORG_A:ORGANIZATION_ADMIN', 'ORG_B:ORGANIZATION_ADMIN'],
      }),
    };
    readOrganization.mockResolvedValueOnce(successfulOrganization('ORG_A', 'الف'));
    const result = await loadSearchCatalog(changed);
    expect(readOrganization).toHaveBeenCalledWith(changed, 'ORG_A');
    expect(readDirectory).not.toHaveBeenCalled();
    expect(result.entries.find(({ group }) => group === 'organization')?.title).toBe('الف');
  });

  it('keeps a response with the wrong organization out of the browser catalog', async () => {
    const session = makeSession('ORG_A', ['ORGANIZATION_ADMIN']);
    readOrganization.mockResolvedValueOnce(successfulOrganization('ORG_B', 'ب'));
    const result = await loadSearchCatalog(session);
    expect(result.organizationsAvailable).toBe(false);
    expect(result.entries.every(({ group }) => group === 'module')).toBe(true);
  });

  it('does not surface details when the existing directory rejects access', async () => {
    readDirectory.mockResolvedValueOnce({ kind: 'FORBIDDEN' });
    const result = await loadSearchCatalog(makeSession(null, ['SYSTEM_ADMIN']));
    expect(result.entries.every(({ group }) => group === 'module')).toBe(true);
  });
});

function asset(index: number): AssetPage['items'][number] {
  return {
    id: 'AST-TEST-' + index,
    name: 'ماشین شماره ' + index,
    assetTag: 'field-not-for-index',
    type: 'TRUCK',
    status: 'ACTIVE',
    manufacturer: null,
    model: null,
    manufactureYear: null,
    commissionedAt: null,
  };
}

describe('operational records', () => {
  it('never calls tenant gateways for an unscoped session, even if a menu exposes those doors', async () => {
    mockVisibleLinks = [...baseline, ...operational];
    const result = await loadSearchCatalog(makeSession(null, ['FLEET_MANAGER']));
    expect(readAssets).not.toHaveBeenCalled();
    expect(readProjects).not.toHaveBeenCalled();
    expect(readWarehouses).not.toHaveBeenCalled();
    expect(result.recordCoverage).toEqual([]);
  });

  it('checks the actual menu and skips any operational module absent for the caller', async () => {
    mockVisibleLinks = [...baseline, operational[0]!];
    readOrganization.mockResolvedValue({ kind: 'FORBIDDEN' });
    readAssets.mockResolvedValue({ kind: 'FORBIDDEN' });
    const session = makeSession('ORG_A', ['FLEET_MANAGER']);
    const result = await loadSearchCatalog(session);
    expect(readAssets).toHaveBeenCalledWith(session);
    expect(readProjects).not.toHaveBeenCalled();
    expect(readWarehouses).not.toHaveBeenCalled();
    expect(result.recordCoverage).toEqual([]);
    expect(result.entries.every(({ group }) => group === 'module')).toBe(true);
  });

  it('indexes only whitelisted fields and caps each source, preserving pinned warehouse links', async () => {
    mockVisibleLinks = [...baseline, ...operational];
    readOrganization.mockResolvedValue({ kind: 'FORBIDDEN' });
    readAssets.mockResolvedValue({ kind: 'OK', data: {
      items: Array.from({ length: 21 }, (_, index) => asset(index)),
      nextCursor: 'a-next-page',
      hasMore: true,
    } });
    readProjects.mockResolvedValue({ kind: 'OK', data: {
      items: [{
        id: 'PROJECT-1',
        title: 'مرمت پل',
        operationType: 'REPAIR',
        status: 'ACTIVE',
        estimatedCostMinor: '1234567',
        locationDescription: 'field-not-for-index',
        statusChangedAt: '2026-11-18T00:00:00Z',
      }],
      nextCursor: null,
      hasMore: false,
    } });
    readWarehouses.mockResolvedValue({ kind: 'OK', data: {
      items: [{ id: 'WH-TEST-1', name: 'انبار قطعات', createdAt: '2026-11-18T00:00:00Z' }],
      nextCursor: null,
      hasMore: false,
    } });
    const session = makeSession('ORG_A', ['ORGANIZATION_ADMIN']);
    const result = await loadSearchCatalog(session);
    expect(readAssets).toHaveBeenCalledTimes(1);
    expect(readProjects).toHaveBeenCalledWith(session);
    expect(readWarehouses).toHaveBeenCalledWith(session);
    expect(result.recordCoverage).toEqual([
      { group: 'asset', label: 'ماشین‌آلات', href: '/assets', state: 'READY', count: 20, limited: true },
      { group: 'project', label: 'پروژه‌ها', href: '/projects', state: 'READY', count: 1, limited: false },
      { group: 'warehouse', label: 'انبارها', href: '/inventory', state: 'READY', count: 1, limited: false },
    ]);
    expect(result.entries.find(({ group }) => group === 'asset')).toEqual({
      id: 'asset:AST-TEST-0', title: 'ماشین شماره 0', identifier: 'AST-TEST-0', group: 'asset', href: '/assets/AST-TEST-0',
    });
    expect(result.entries.find(({ group }) => group === 'project')).toEqual({
      id: 'project:PROJECT-1', title: 'مرمت پل', identifier: 'PROJECT-1', group: 'project', href: '/projects/PROJECT-1',
    });
    const warehouse = result.entries.find(({ group }) => group === 'warehouse');
    const destination = new URL(warehouse!.href, 'https://example.test');
    expect(destination.pathname).toBe('/inventory');
    expect(destination.searchParams.get('warehouse')).toBe('WH-TEST-1');
    expect(destination.searchParams.get('ctx')).toBeTruthy();
    expect(JSON.stringify(result)).not.toMatch(/field-not-for-index|1234567/);
  });

  it('returns working and empty sources on deadline when another upstream stalls', async () => {
    jest.useFakeTimers();
    try {
      mockVisibleLinks = [...baseline, ...operational];
      readOrganization.mockResolvedValue({ kind: 'FORBIDDEN' });
      readAssets.mockResolvedValue({ kind: 'OK', data: { items: [asset(0)], hasMore: false, nextCursor: null } });
      readProjects.mockImplementation(() => new Promise(() => undefined));
      readWarehouses.mockResolvedValue({ kind: 'OK', data: { items: [], hasMore: false, nextCursor: null } });
      const pending = loadSearchCatalog(makeSession('ORG_A', ['ORGANIZATION_ADMIN']));
      await jest.advanceTimersByTimeAsync(1200);
      const result = await pending;
      expect(result.entries.some(({ group }) => group === 'asset')).toBe(true);
      expect(result.entries.some(({ group }) => group === 'project')).toBe(false);
      expect(result.recordCoverage.map(({ group, state, count }) => ({ group, state, count }))).toEqual([
        { group: 'asset', state: 'READY', count: 1 },
        { group: 'project', state: 'UNAVAILABLE', count: 0 },
        { group: 'warehouse', state: 'READY', count: 0 },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});
