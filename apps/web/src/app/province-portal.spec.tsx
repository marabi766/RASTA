import { randomBytes } from 'node:crypto';
import { URLSearchParams as ServerSearchParams } from 'node:url';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { searchEntries, type SearchEntry } from './search/match';

let mockSession: WebSession;
const mockReadOrganization = jest.fn(async (_session: WebSession, id: string) => ({
  kind: 'OK',
  data: { id, name: id === 'ORG-A' ? 'سازمان نخست' : 'سازمان دوم' },
}));
const mockReadProjects = jest.fn(async () => ({
  kind: 'OK',
  data: { items: [{ id: 'P1', title: 'پروژه نخست' }], hasMore: false },
}));
const mockReadWarehouses = jest.fn(async () => ({
  kind: 'OK',
  data: { items: [{ id: 'W1', name: 'انبار نخست' }], hasMore: false },
}));
jest.mock('@/server/current-session', () => ({ currentSession: async () => mockSession }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/server/identity', () => ({
  ...jest.requireActual('@/server/identity'),
  fetchCurrentUser: jest.fn(async () => ({
    kind: 'USER',
    user: {
      id: 'U1',
      username: 'test',
      status: 'ACTIVE',
      memberships: ['ORG-A', 'ORG-B'].map((organizationId) => ({
        organizationId,
        status: 'ACTIVE',
      })),
    },
  })),
}));
jest.mock('@/server/organizations', () => ({
  fetchOrganization: mockReadOrganization,
  fetchOrganizationDirectory: async () => ({ kind: 'FORBIDDEN' }),
}));
jest.mock('@/server/assets', () => ({
  ...jest.requireActual('@/server/assets'),
  fetchAssets: async () => ({ kind: 'FORBIDDEN' }),
}));
jest.mock('@/server/projects', () => ({ fetchProjects: mockReadProjects }));
jest.mock('@/server/inventory', () => ({
  ...jest.requireActual('@/server/inventory'),
  fetchWarehouses: mockReadWarehouses,
}));
jest.mock('@/server/marketplace', () => ({
  ...jest.requireActual('@/server/marketplace'),
  searchProducts: async () => ({ kind: 'OK', data: { items: [] } }),
}));

beforeEach(() => {
  jest.resetModules();
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
    WEB_HAS_DISCOVERY_PAGES: 'true',
  });
});
afterEach(() => jest.restoreAllMocks());

function session(roles: string[], global: string[] = []): WebSession {
  return {
    subject: 'U1',
    username: 'test',
    organizationId: 'ORG-A',
    accessToken: actingAccessToken('ORG-A', roles, { realm_access: { roles: global } }),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
}

const purchase = ['/marketplace', '/orders'];
const offers = '/marketplace/offers';
const registration = '/marketplace/products/new';
const selling = [...purchase, offers, registration];
const lowStockQueue = '[aria-labelledby="home-shortcuts"] a[href^="/marketplace/offers?status=LOW_STOCK"]';
const supplierQueues = '[aria-labelledby="home-shortcuts"] a[href^="/orders?role=SUPPLIER&"]';
const confirmationQueue = `${supplierQueues}[href*="&status=FUNDS_HELD&"]`;
const dispatchQueue = `${supplierQueues}[href*="&status=CONFIRMED&"]`;
const receiptQueue = '[aria-labelledby="home-shortcuts"] a[href^="/orders?role=BUYER&"]';
const outboundQueue = '[aria-labelledby="home-shortcuts"] a[href^="/inventory/shipments/"]';
const originPath = '/v1/shipments?limit=20&side=origin';
const directoryA = '/v1/suppliers?limit=20&organizationId=ORG-A';
const directoryB = '/v1/suppliers?limit=20&organizationId=ORG-B';
const buyerOrdersRead = '/v1/orders?role=BUYER&limit=20';
const sellerReads = ['/v1/orders?role=SUPPLIER&limit=20', '/v1/offers'];
const buyerSearch = [buyerOrdersRead, directoryA];
const sellerSearch = [...sellerReads, directoryA];
const grouped = ['/procurement/demands', '/procurement/discovery'] as const;
const buyer = '/procurement/discovery?view=buyer';
const evaluatedRfqs = `${buyer}&status=EVALUATED`;
const supplier = '/procurement/discovery?view=supplier';
const publishedInvitations = `${supplier}&status=PUBLISHED`;
const publishedQueue = `[aria-labelledby="home-shortcuts"] a[href^="${publishedInvitations}&"]`;
const journey = (href: string): boolean =>
  selling.includes(href) || href.startsWith('/procurement/');

async function portal(
  actor: WebSession,
  expected: readonly string[],
  searchPaths?: readonly string[],
  additionalHomeReads: readonly string[] = [],
): Promise<{ entries: SearchEntry[]; home: HTMLElement }> {
  mockSession = actor;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { default: HomePage } = await import('./page');
  const { loadSearchCatalog } = await import('./search/catalog');
  const { portalNavForSession } = await import('@/server/portal-nav');
  const sellerLinks = (href: string): boolean => href === offers || href === registration;
  expect(
    portalNavForSession(actor)
      .map(({ href }) => href)
      .filter(sellerLinks),
  ).toEqual(expected.filter(sellerLinks));
  const { callGateway, callGatewayWrite } = await import('@/server/gateway');
  const { RETURNS_PER_PAGE } = await import('@/server/returns');
  const gateway = jest.mocked(callGateway);
  if (searchPaths !== undefined) expect(gateway).not.toHaveBeenCalled();
  const beforeHome = gateway.mock.calls.length;
  const seller = expected.includes(offers);
  const { canPlaceOrder } = await import('@/server/place-order');
  const { sessionRoles } = await import('@/server/session-organization');
  const buyerReturns = expected.includes('/orders') && canPlaceOrder(sessionRoles(actor) ?? []);
  const returnReads = [
    ...(seller ? [`/v1/returns?role=SUPPLIER&limit=${RETURNS_PER_PAGE}&status=REQUESTED`] : []),
    ...(buyerReturns ? [`/v1/returns?role=BUYER&limit=${RETURNS_PER_PAGE}&status=RESOLVED`] : []),
  ];
  returnReads.forEach(() =>
    gateway.mockResolvedValueOnce({
      data: { items: [], nextCursor: null },
      correlationId: 'home-returns',
    }),
  );
  const home = document.createElement('div');
  home.innerHTML = renderToStaticMarkup(await HomePage());
  const homeReads = [...returnReads, ...additionalHomeReads];
  expect(
    gateway.mock.calls
      .slice(beforeHome)
      .map(([{ path, credential }]) => [path, credential.organizationId]),
  ).toEqual(homeReads.map((path) => [path, actor.organizationId]));
  expect(home.querySelectorAll(lowStockQueue)).toHaveLength(seller ? 1 : 0);
  const returns = home.querySelector('[aria-labelledby="home-shortcuts"] a[href^="/returns?"]');
  if (seller) expect(returns?.textContent).toContain('(۰)');
  else expect(returns).toBeNull();
  const links = (selector: string): string[] =>
    Array.from(home.querySelectorAll(selector), (a) => a.getAttribute('href') ?? '').filter(
      journey,
    );
  // Verify catalog reads separately from requests made when following a shortcut.
  const directoryPath = `/v1/suppliers?limit=20&organizationId=${actor.organizationId}`;
  if (searchPaths !== undefined) {
    gateway.mockClear();
    searchPaths.forEach((path) =>
      gateway.mockResolvedValueOnce({
        data: { items: [], nextCursor: null, ...(path === directoryPath && { hasMore: false }) },
        correlationId: 'search-catalog',
      }),
    );
  }
  const { entries, recordCoverage } = await loadSearchCatalog(actor);
  if (searchPaths !== undefined) {
    expect(callGatewayWrite).not.toHaveBeenCalled();
    expect(
      gateway.mock.calls.map(([{ path, credential }]) => [path, credential.organizationId]),
    ).toEqual(searchPaths.map((path) => [path, actor.organizationId]));
    const directory = recordCoverage.find(({ group }) => group === 'supplier');
    const link = entries.find(({ id }) => id === '/suppliers');
    if (searchPaths.includes(directoryPath)) {
      expect(link?.href).toMatch(/^\/suppliers\?ctx=[A-Za-z0-9_-]+$/);
      expect(directory).toMatchObject({
        state: 'READY',
        count: 0,
        limited: false,
        href: link?.href,
      });
    } else {
      expect(directory).toBeUndefined();
      expect(link).toBeUndefined();
      expect(entries).not.toContainEqual(expect.objectContaining({ group: 'supplier' }));
    }
    gateway.mockClear();
  }
  const hrefs = entries.map(({ href }) => href).filter(journey);
  expect(hrefs.map((href) => href.split('&ctx=')[0]).sort()).toEqual([...expected].sort());
  expect(links('nav a').sort()).toEqual([...hrefs].sort());
  expect(links('[aria-labelledby="organization-actions"] a').sort()).toEqual([...hrefs].sort());
  // Registration belongs in navigation and search, outside the curated home shortcuts.
  expect(links('[aria-labelledby="home-shortcuts"] a')).toEqual(
    expected
      .filter((path) => path !== registration)
      .flatMap((path) => {
        const href = hrefs.find((entry) => entry.split('&ctx=')[0] === path);
        if (path === buyer) return [href, href?.replace(buyer, evaluatedRfqs)];
        return path === supplier ? [href, href?.replace(supplier, publishedInvitations)] : [href];
      }),
  );
  for (const href of hrefs) {
    if (href.includes('?')) expect(href).toMatch(/&ctx=[A-Za-z0-9_-]+$/);
    expect(href).not.toContain(actor.organizationId);
  }
  return { entries, home };
}

it.each([
  { modules: ['parts'], links: selling },
  { modules: ['procurement'], links: grouped },
  { modules: ['procurement', 'rfq'], links: [...grouped, supplier] },
  { modules: ['parts', 'procurement'], links: [...selling, ...grouped] },
  { modules: ['parts', 'procurement', 'rfq'], links: [...selling, ...grouped, supplier] },
])('agrees across sidebar, home and search with $modules', async ({ modules, links }) => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules });
  const searchPaths = modules.includes('parts') ? [buyerOrdersRead, ...sellerSearch] : [directoryA];
  const { entries, home } = await portal(
    session(['PROCUREMENT_USER', 'SUPPLIER']),
    links,
    searchPaths,
  );
  expect(Array.from(home.querySelectorAll(supplierQueues), link => link.getAttribute('aria-label')))
    .toEqual(modules.includes('parts') ? ['سفارش‌های در انتظار تأیید فروشنده', 'سفارش‌های آمادهٔ ارسال'] : []);
  expect(home.querySelectorAll(receiptQueue)).toHaveLength(modules.includes('parts') ? 1 : 0);
  expect(searchEntries(entries, 'RFQ')).toHaveLength(modules.includes('rfq') ? 1 : 0);
  expect(searchEntries(entries, 'خرید مستقیم قطعات')).toHaveLength(
    modules.includes('parts') ? 1 : 0,
  );
  expect(searchEntries(entries, 'خرید تجمیعی')).toHaveLength(
    modules.includes('procurement') ? 2 : 0,
  );
});

it.each([
  {
    roles: ['SUPPLIER', 'PROCUREMENT_USER'],
    deniedRoles: ['PROCUREMENT_USER'],
    link: supplier,
    side: 'SUPPLIER',
    status: 'PUBLISHED',
    empty: 'استعلامی با این وضعیت یافت نشد.',
  },
  {
    roles: ['SUPPLIER', 'PROCUREMENT_USER'],
    deniedRoles: ['PROCUREMENT_USER'],
    link: supplier,
    side: 'SUPPLIER',
    status: undefined,
    empty: 'دعوت‌نامه‌ای برای سازمان فعال یافت نشد.',
  },
  {
    roles: ['PROCUREMENT_USER'],
    deniedRoles: ['SUPPLIER', 'PROCUREMENT_USER'],
    link: buyer,
    side: 'BUYER',
    status: undefined,
    empty: 'برای سازمان فعال استعلامی یافت نشد.',
  },
])('opens only the permitted $side RFQ list with status $status and rechecks saved links', async (scenario) => {
  const { roles, deniedRoles, link, side, empty, status } = scenario;
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
    provinceId: 'sample',
    modules: ['procurement', 'rfq'],
  });
  const actor = session(roles);
  const searchPaths =
    side === 'BUYER' ? ['/v1/rfqs?side=BUYER&limit=20', directoryA] : [directoryA];
  const { entries, home } = await portal(actor, [...grouped, link], searchPaths);
  const [entry] = searchEntries(entries, 'RFQ');
  const href = status ? home.querySelector(publishedQueue)?.getAttribute('href') : entry?.href;
  if (!href) throw new Error('Missing RFQ navigation');
  const { searchParams } = new URL(href, 'http://portal.test');
  const { default: DiscoveryPage } = await import('./procurement/discovery/page');
  const { callGateway } = await import('@/server/gateway');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const gateway = jest.mocked(callGateway);
  gateway.mockResolvedValueOnce({
    data: { items: [], nextCursor: null },
    correlationId: 'rfq-list',
  });
  const props = { searchParams: Promise.resolve(Object.fromEntries(searchParams)) };
  const page = await DiscoveryPage(props);
  const filter = status ? `&status=${status}` : '';
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(gateway).toHaveBeenCalledWith(
    expect.objectContaining({
      path: expect.stringMatching(`^/v1/rfqs[?]side=${side}&limit=[0-9]+${filter}$`),
      credential: expect.objectContaining({ organizationId: actor.organizationId }),
    }),
  );
  const { children } = page.props as { children: React.ReactNode };
  expect(renderToStaticMarkup(children)).toContain(empty);

  gateway.mockClear();
  mockSession = session(deniedRoles);
  await expect(DiscoveryPage(props)).rejects.toMatchObject({
    digest: 'NEXT_HTTP_ERROR_FALLBACK;404',
  });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  {
    role: 'SUPPLIER',
    status: 'FUNDS_HELD',
    label: 'سفارش‌های در انتظار تأیید فروشنده',
    filter: 'در انتظار تأیید فروشنده',
    selector: confirmationQueue,
  },
  {
    role: 'SUPPLIER',
    status: 'CONFIRMED',
    label: 'سفارش‌های آمادهٔ ارسال',
    filter: 'پذیرفته‌شده توسط فروشنده',
    selector: dispatchQueue,
  },
  {
    role: 'BUYER',
    status: 'AWAITING_RECEIPT_CONFIRMATION',
    label: 'سفارش‌های در انتظار تأیید دریافت',
    filter: 'در انتظار تأیید دریافت از سوی خریدار',
    selector: receiptQueue,
  },
])('opens the home $role $status queue only in the issuing organization', async ({ role, status, label, filter, selector }) => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules: ['parts'] });
  const isBuyer = role === 'BUYER';
  const activeRole = isBuyer ? 'PROCUREMENT_USER' : 'SUPPLIER';
  const otherRole = isBuyer ? 'SUPPLIER' : 'PROCUREMENT_USER';
  const actor = {
    ...session([activeRole]),
    accessToken: actingAccessToken('ORG-B', [], {
      org_ids: ['ORG-A', 'ORG-B'],
      org_roles: [`ORG-A:${activeRole}`, `ORG-B:${otherRole}`],
    }),
  };
  const { callGateway } = await import('@/server/gateway');
  const { ORDERS_PER_PAGE } = await import('@/server/orders');
  const { home } = await portal(
    actor,
    isBuyer ? purchase : selling,
    isBuyer ? buyerSearch : sellerSearch,
  );
  expect(home.querySelector(isBuyer ? supplierQueues : receiptQueue)).toBeNull();
  const link = home.querySelector(selector);
  expect(link?.getAttribute('aria-label')).toBe(label);
  const href = link?.getAttribute('href') ?? '';
  expect(href.split('&ctx=')[0]).toBe(`/orders?role=${role}&status=${status}`);
  expect(href).toMatch(/&ctx=[A-Za-z0-9_-]+$/);
  expect(href).not.toContain(actor.organizationId);
  const target = new URL(href, 'http://portal.test');
  const { default: OrdersPage } = await import('./orders/page');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const order = {
    id: 'ORD_QUEUE',
    status,
    buyerOrganizationId: isBuyer ? actor.organizationId : 'ORG-OTHER',
    supplierOrganizationId: isBuyer ? 'ORG-OTHER' : actor.organizationId,
    createdAt: '2026-09-19T08:00:00.000Z',
    totalAmountMinor: '50000',
    currency: 'IRR',
    lines: [{
      offerId: 'OFR_TEST', productId: 'PRD_TEST', productName: 'فیلتر روغن', quantity: 1,
      unitPriceMinor: '50000', lineTotalMinor: '50000', currency: 'IRR',
    }],
  };
  async function follow(active: WebSession, query?: string): Promise<HTMLElement> {
    mockSession = active;
    const gateway = jest.mocked(callGateway).mockClear();
    if (query) gateway
      .mockResolvedValueOnce({ data: { items: [order], nextCursor: null }, correlationId: 'orders' })
      .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure' });
    const page = await OrdersPage({
      searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
    });
    const reads = gateway.mock.calls.map(([request]) => request);
    expect(reads.map(({ path }) => path)).toEqual(query ? [
      `/v1/orders?${query}`,
      '/v1/wallets/provider/disclosure',
    ] : []);
    for (const { credential } of reads) expect(credential.organizationId).toBe(active.organizationId);
    const { children } = page.props as { children: React.ReactNode };
    const queue = document.createElement('div');
    queue.innerHTML = renderToStaticMarkup(children);
    return queue;
  }

  const queue = await follow(actor, `role=${role}&limit=${ORDERS_PER_PAGE}&status=${status}`);
  expect(queue.querySelector('[aria-current="true"]')?.textContent).toBe(filter);
  expect(queue.textContent).toContain(order.id);
  expect(queue.querySelector(`a[href^="/orders/${order.id}?"]`)?.getAttribute('href'))
    .toBe(`/orders/${order.id}${target.search}`);
  const switched = { ...actor, organizationId: 'ORG-B' };
  const other = await follow(switched);
  expect(other.textContent).toContain('این پیوند برای سازمان فعلی معتبر نیست');
  expect(other.textContent).not.toContain(order.id);
  expect(other.textContent).not.toContain('۵۰٬۰۰۰');
  const { home: switchedHome } = await portal(
    switched,
    isBuyer ? selling : purchase,
    isBuyer ? [...sellerReads, directoryB] : [buyerOrdersRead, directoryB],
  );
  expect(switchedHome.querySelector(selector)).toBeNull();
});

it('opens low stock only for the seller organization that issued the shortcut', async () => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules: ['parts'] });
  const actor = {
    ...session(['SUPPLIER']),
    accessToken: actingAccessToken('ORG-B', [], {
      org_ids: ['ORG-A', 'ORG-B'],
      org_roles: ['ORG-A:SUPPLIER', 'ORG-B:SUPPLIER'],
    }),
  };
  const { home } = await portal(actor, selling, sellerSearch);
  const link = home.querySelector(lowStockQueue);
  expect(link?.getAttribute('aria-label')).toBe('کمبود موجودی قطعات');
  const href = link?.getAttribute('href') ?? '';
  expect(href).toMatch(/^\/marketplace\/offers\?status=LOW_STOCK&ctx=[A-Za-z0-9_-]+$/);
  expect(href).not.toContain(actor.organizationId);
  const { searchParams } = new URL(href, 'http://portal.test');
  const { callGateway } = await import('@/server/gateway');
  const { default: SellerOffersPage } = await import('./marketplace/offers/page');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const gateway = jest.mocked(callGateway);

  async function follow(active: WebSession, path: string): Promise<string | null | undefined> {
    mockSession = active;
    gateway.mockClear()
      .mockResolvedValueOnce({ data: { items: [], nextCursor: null }, correlationId: 'list' })
      .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure' });
    const page = await SellerOffersPage({ searchParams: Promise.resolve(Object.fromEntries(searchParams)) });
    expect(gateway.mock.calls.map(([request]) => [request.path, request.credential.organizationId])).toEqual([
      [path, active.organizationId],
      ['/v1/wallets/provider/disclosure', active.organizationId],
    ]);
    const { children } = page.props as { children: React.ReactNode };
    const queue = document.createElement('div');
    queue.innerHTML = renderToStaticMarkup(children);
    return queue.querySelector('nav[aria-label="فیلتر وضعیت پیشنهادها"] [aria-current="page"]')?.textContent;
  }

  expect(await follow(actor, '/v1/offers?status=LOW_STOCK')).toBe('کمبود موجودی');
  expect(await follow({ ...actor, organizationId: 'ORG-B' }, '/v1/offers')).toBe('همهٔ وضعیت‌ها');
});

it('takes a supplier to its own offer editor with the provider disclosure', async () => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules: ['parts'] });
  const actor = session(['SUPPLIER']);
  const { entries, home } = await portal(actor, selling, sellerSearch);
  const title = 'پیشنهادهای فروش سازمان';
  expect(
    home.querySelector(`[aria-labelledby="home-shortcuts"] a[href="${offers}"]`)?.textContent,
  ).toContain(title);
  expect(searchEntries(entries, title).map(({ href }) => href)).toEqual([offers]);

  const { callGateway } = await import('@/server/gateway');
  const draft = {
    version: 1,
    revision: '2026-10-20T12:00:00.000Z',
    id: 'OFR_PRIVATE_A',
    productId: 'PRD_A',
    supplierOrganizationId: actor.organizationId,
    unitPriceMinor: '9007199254740993',
    currency: 'IRR',
    availableQuantity: 12,
    minimumQuantity: 3,
    leadTimeDays: 2,
    status: 'DRAFT',
  };
  jest
    .mocked(callGateway)
    .mockResolvedValueOnce({ data: { items: [draft], nextCursor: null }, correlationId: 'list' })
    .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure' })
    .mockResolvedValueOnce({
      data: {
        items: [
          {
            id: 'SUP_1',
            organizationId: actor.organizationId,
            displayName: 'تأمین‌کنندهٔ نمونه',
            status: 'ACTIVE',
            capabilities: [],
            qualifiedFor: [],
            registeredAt: '2026-08-01T08:00:00.000Z',
          },
        ],
        nextCursor: null,
        hasMore: false,
      },
      correlationId: 'supplier',
    });
  const { default: SellerOffersPage } = await import('./marketplace/offers/page');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const page = await SellerOffersPage({ searchParams: Promise.resolve({}) });
  const { children } = page.props as { children: React.ReactNode };
  const editor = document.createElement('div');
  editor.innerHTML = renderToStaticMarkup(children);
  const reads = jest.mocked(callGateway).mock.calls.map(([request]) => request);
  expect(reads.map(({ path }) => path)).toEqual([
    '/v1/offers',
    '/v1/wallets/provider/disclosure',
    `/v1/suppliers?limit=200&organizationId=${actor.organizationId}`,
  ]);
  for (const { credential } of reads) expect(credential.organizationId).toBe(actor.organizationId);
  const performance = editor.querySelectorAll('a[href$="#supplier-performance"]');
  expect(performance).toHaveLength(1);
  expect(performance[0]?.getAttribute('href')).toMatch(
    /^\/suppliers\/SUP_1\?ctx=[A-Za-z0-9_-]+#supplier-performance$/,
  );
  expect(performance[0]?.textContent).toContain('مشاهدهٔ عملکرد تأمین‌کننده');
  expect(editor.textContent).toContain('حالت نمایشی');
  expect(editor.querySelector('details summary')?.textContent).toContain('ویرایش پیشنهاد');
  const field = (name: string): string | undefined =>
    editor.querySelector<HTMLInputElement>(`details form input[name="${name}"]`)?.value;
  expect(field('unitPriceMinor')).toBe('۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۳');
  expect(field('csrf')).toBe(actor.csrfToken);
  expect(field('submission')).toBeTruthy();
  expect(field('baseline')).toBeTruthy();
});

it('takes a seller from registration to the confirmed product in its own offer editor', async () => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules: ['parts'] });
  const [actor, switched] = switchingSessions('SUPPLIER');
  const { home, entries } = await portal(actor, selling, sellerSearch);
  const title = 'ثبت کالا یا خدمت جدید';
  const link = home.querySelector<HTMLAnchorElement>(`nav a[href="${registration}"]`);
  if (!link) throw new Error('Missing product registration link');
  expect(link.textContent).toContain(title);
  expect(searchEntries(entries, title).map(({ href }) => href)).toEqual([registration]);

  const { default: NewProductPage } = await import('./marketplace/products/new/page');
  const { submitSellerProduct } = await import('./marketplace/products/new/actions');
  const { default: SellerOffersPage } = await import('./marketplace/offers/page');
  const { callGateway, callGatewayWrite } = await import('@/server/gateway');
  const { pageContext } = await import('@/server/page-context');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const render = async (path: string): Promise<HTMLElement> => {
    const url = new URL(path, 'http://portal.test');
    const Page = url.pathname === registration ? NewProductPage : SellerOffersPage;
    const page = await Page({
      searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
    });
    const container = document.createElement('div');
    container.innerHTML = renderToStaticMarkup(
      (page.props as { children: React.ReactNode }).children,
    );
    return container;
  };
  const start = await render(link.href);
  const form = start.querySelector('input[name="sku"]')?.closest('form');
  if (!form) throw new Error('Missing product registration form');
  const kind = form.querySelector<HTMLSelectElement>('select[name="kind"]');
  if (!kind) throw new Error('Missing product type');
  kind.value = 'GOOD';
  const submission = new FormData(form);
  expect(submission.get('csrf')).toBe(actor.csrfToken);
  expect(submission.get('submission')).toBeTruthy();
  const fields = { sku: 'PAD-72', name: 'لنت جلو', category: 'ترمز', unit: 'جفت' };
  for (const [key, value] of Object.entries(fields)) submission.set(key, value);
  expect(submission.getAll('kind')).toEqual(['GOOD']);
  const product = {
    ...fields,
    kind: 'GOOD',
    id: 'PRD_01J00000000000000000000000',
    status: 'ACTIVE',
    description: null,
  };
  jest.mocked(callGatewayWrite).mockResolvedValueOnce({ data: product, correlationId: 'create' });
  const redirect = await submitSellerProduct({ kind: 'IDLE' }, submission).catch(
    (error: Error & { digest: string }) => {
      expect(error.message).toBe('NEXT_REDIRECT');
      return error.digest.split(';')[2];
    },
  );
  if (typeof redirect !== 'string') throw new Error(`Missing redirect for ${redirect.kind}`);
  expect(new URL(redirect, 'http://portal.test').pathname).toBe(registration);
  expect(callGatewayWrite).toHaveBeenCalledWith(
    expect.objectContaining({
      method: 'POST',
      path: '/v1/products',
      body: { ...fields, kind: 'GOOD' },
      credential: expect.objectContaining({ organizationId: actor.organizationId }),
      idempotencyKey: submission.get('submission'),
    }),
  );
  const list = { data: { items: [], nextCursor: null }, correlationId: 'list' };
  const disclosure = { data: { simulated: true }, correlationId: 'disclosure' };
  jest
    .mocked(callGateway)
    .mockResolvedValueOnce({ data: product, correlationId: 'confirm' })
    .mockResolvedValueOnce(list)
    .mockResolvedValueOnce(disclosure)
    .mockResolvedValueOnce({ data: { items: [] }, correlationId: 'search' })
    .mockResolvedValueOnce({ data: product, correlationId: 'exact' });
  const confirmation = await render(redirect);
  const href = confirmation.querySelector('a[href^="/marketplace/offers?"]')?.getAttribute('href');
  if (!href) throw new Error('Missing offer link');
  const url = new URL(href, 'http://portal.test');
  expect(Object.fromEntries(url.searchParams)).toEqual({ q: product.id, ctx: pageContext(actor) });
  const editor = await render(href);
  expect(editor.querySelector<HTMLInputElement>('input[name="productId"]')?.value).toBe(product.id);
  expect(editor.textContent).toContain('حالت نمایشی');
  expect(jest.mocked(callGateway).mock.calls.map(([{ path }]) => path)).toEqual([
    `/v1/products/${product.id}`,
    '/v1/offers',
    '/v1/wallets/provider/disclosure',
    `/v1/products?q=${product.id}`,
    `/v1/products/${product.id}`,
  ]);
  for (const [{ credential }] of jest.mocked(callGateway).mock.calls) {
    expect(credential.organizationId).toBe(actor.organizationId);
  }
  mockSession = switched;
  jest.mocked(callGateway).mockClear();
  await expect(submitSellerProduct({ kind: 'IDLE' }, submission)).resolves.toEqual({
    kind: 'STALE',
  });
  expect((await render(redirect)).textContent).not.toContain(product.id);
  jest.mocked(callGateway).mockResolvedValueOnce(list).mockResolvedValueOnce(disclosure);
  const other = await render(href);
  expect(other.querySelector<HTMLInputElement>('input[name="q"]')?.value).toBe('');
  expect(other.querySelector('input[name="productId"]')).toBeNull();
  expect(
    jest
      .mocked(callGateway)
      .mock.calls.map(([{ path, credential }]) => [path, credential.organizationId]),
  ).toEqual([
    ['/v1/offers', switched.organizationId],
    ['/v1/wallets/provider/disclosure', switched.organizationId],
  ]);
  expect(callGatewayWrite).toHaveBeenCalledTimes(1);
});

it('matches seller form eligibility for tenant and platform administrators', async () => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules: ['parts'] });
  const { portalNavForSession } = await import('@/server/portal-nav');
  const { mintSellerForm } = await import('@/server/seller-offers');
  const linked = (actor: WebSession): string[] =>
    portalNavForSession(actor)
      .map(({ href }) => href)
      .filter((href) => href === offers || href === registration);
  const admin = session(['PROCUREMENT_USER'], ['SYSTEM_ADMIN']);
  for (const actor of [session(['ORGANIZATION_ADMIN']), session(['UNION_ADMIN']), admin]) {
    expect(mintSellerForm(actor).submissionId).toBeTruthy();
    expect(linked(actor)).toEqual([offers, registration]);
  }
  for (const actor of [
    { ...admin, organizationId: null },
    session(['ORGANIZATION_ADMIN', 'AUDITOR']),
    session(['PROCUREMENT_USER']),
  ]) {
    expect(() => mintSellerForm(actor)).toThrow('Invalid seller scope');
    expect(linked(actor)).toEqual([]);
  }
});

it.each([
  {
    reason: 'buyer only',
    actor: session(['PROCUREMENT_USER']),
    modules: ['parts'],
    links: purchase,
  },
  { reason: 'auditor', actor: session(['AUDITOR']), modules: ['parts'], links: [] },
  {
    reason: 'mixed auditor',
    actor: session(['SUPPLIER', 'PROCUREMENT_USER', 'AUDITOR']),
    modules: ['parts'],
    links: [],
  },
  {
    reason: 'no organization',
    actor: { ...session(['SUPPLIER', 'PROCUREMENT_USER']), organizationId: null },
    modules: ['parts'],
    links: [],
  },
  { reason: 'parts disabled', actor: session(['SUPPLIER']), modules: ['procurement'], links: [] },
])(
  'hides seller tools and seller queues for $reason',
  async ({ actor, modules, links }) => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules });
    const { home } = await portal(actor, links);
    expect(home.querySelector(supplierQueues)).toBeNull();
    expect(home.querySelectorAll(receiptQueue)).toHaveLength(links.includes('/orders') ? 1 : 0);
  },
);

it.each([
  { modules: ['procurement'], reader: 'PROCUREMENT_USER', visible: false },
  { modules: ['procurement', 'inventory'], reader: 'DRIVER', visible: false },
  { modules: ['procurement', 'inventory'], reader: 'PROCUREMENT_USER', visible: true },
])(
  'gates warehouse reads with $modules and reader $reader',
  async ({ modules, reader, visible }) => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules });
    process.env.WEB_INVENTORY_READER_ROLES = reader;
    const actor = session(['PROCUREMENT_USER']);
    const { entries, home } = await portal(actor, grouped);
    expect(home.querySelector('nav a[href="/inventory"]') !== null).toBe(visible);
    expect(home.querySelector('ul[aria-label="خلاصهٔ سازمان"] a[href="/inventory"]') !== null).toBe(
      visible,
    );
    expect(entries.some(({ href }) => href === '/inventory')).toBe(visible);
    expect(entries.some(({ title }) => title === 'انبار نخست')).toBe(visible);
    expect(mockReadWarehouses).toHaveBeenCalledTimes(visible ? 2 : 0);
    if (visible) expect(mockReadWarehouses).toHaveBeenCalledWith(actor);
  },
);

describe('incoming shipment navigation', () => {
  beforeEach(() => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'sample',
      modules: ['inventory'],
    });
    process.env.WEB_INVENTORY_ROLES = 'OPERATOR';
    process.env.WEB_INVENTORY_READER_ROLES = 'DRIVER';
    process.env.INVENTORY_CONSIGNEE_READER_ROLES = 'PROCUREMENT_USER, ORGANIZATION_ADMIN';
  });

  async function expectIncoming(actor: WebSession, visible: boolean): Promise<void> {
    const { entries, home } = await portal(actor, []);
    const labels = visible ? ['محموله‌های دریافتی'] : [];
    for (const selector of ['nav', '[aria-labelledby="home-shortcuts"]']) {
      const links = home.querySelectorAll(`${selector} a[href="/inventory"]`);
      expect(Array.from(links, (link) => link.getAttribute('aria-label') ?? link.textContent)).toEqual(
        labels,
      );
    }
    expect(entries.filter(({ href }) => href === '/inventory').map(({ title }) => title)).toEqual(
      labels,
    );
    expect(home.querySelector('ul[aria-label="خلاصهٔ سازمان"] a[href="/inventory"]')).toBeNull();
    expect(mockReadWarehouses).not.toHaveBeenCalled();
  }

  it('offers incoming shipments only in the recipient organization without operations', async () => {
    const [supplier, recipient] = switchingSessions();
    await expectIncoming(recipient, true);
    await expectIncoming(supplier, false);
    const { inventoryCallerOf, mayOperateInventory } = await import('@/server/inventory-commands');
    expect(mayOperateInventory(inventoryCallerOf(recipient))).toBe(false);
  });

  it('respects disabled inventory for a recipient', async () => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'sample',
      modules: ['insurance'],
    });
    await expectIncoming(session(['PROCUREMENT_USER']), false);
  });

  it.each([
    '',
    'PROCUREMENT_USER,UNKNOWN',
    'PROCUREMENT_USER,AUDITOR',
    'PROCUREMENT_USER,SYSTEM_ADMIN',
  ])(
    'rejects the entire invalid consignee grant %s',
    async (grant) => {
      process.env.INVENTORY_CONSIGNEE_READER_ROLES = grant;
      await expectIncoming(session(['PROCUREMENT_USER']), false);
    },
  );

  it('vetoes auditors and platform administrators even with the recipient role', async () => {
    await expectIncoming(session(['PROCUREMENT_USER', 'AUDITOR']), false);
    await expectIncoming(session(['PROCUREMENT_USER'], ['SYSTEM_ADMIN']), false);
  });
});

describe('outbound shipment follow-up', () => {
  const outbound = {
    id: 'SHP_01J0000000000000000000000A',
    organizationId: 'ORG-A',
    consigneeOrganizationId: 'ORG-B',
    originWarehouseId: 'WHS_01J0000000000000000000000A',
    createdAt: '2026-01-01T00:00:00Z',
    version: 1,
    status: 'CREATED',
  };
  const incoming = {
    ...outbound,
    id: 'SHP_01J0000000000000000000000C',
    organizationId: 'ORG-C',
    consigneeOrganizationId: 'ORG-A',
    originWarehouseId: 'WHS_01J0000000000000000000000C',
  };
  const delivered = { ...outbound, id: 'SHP_01J0000000000000000000000D', status: 'DELIVERED' };

  beforeEach(() => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules: ['inventory'] });
    process.env.WEB_INVENTORY_ROLES = 'SUPPLIER';
    process.env.WEB_INVENTORY_READER_ROLES = 'PROCUREMENT_USER';
    process.env.INVENTORY_CONSIGNEE_READER_ROLES = 'SUPPLIER,PROCUREMENT_USER';
  });

  it.each(['CREATED', 'DISPATCHED'])('links only the active origin’s %s shipment', async status => {
    const [actor, switched] = switchingSessions('SUPPLIER');
    const { callGateway, callGatewayWrite } = await import('@/server/gateway');
    const records = [incoming, delivered, { ...outbound, status }];
    const read = async ({ credential, path }: Parameters<typeof callGateway>[0]) => ({
      data: {
        items: records.filter(item => item.organizationId === credential.organizationId ||
          (path !== originPath && item.consigneeOrganizationId === credential.organizationId)),
      },
      correlationId: 'shipments',
    });
    jest.mocked(callGateway).mockImplementationOnce(read).mockImplementationOnce(read);
    const { home } = await portal(actor, [], undefined, [originPath]);
    const links = home.querySelectorAll(outboundQueue);
    expect(links).toHaveLength(1);
    expect(links[0]?.getAttribute('aria-label')).toBe('پیگیری محمولهٔ خروجی');
    const href = links[0]?.getAttribute('href') ?? '';
    expect(href).not.toContain(actor.organizationId);
    const url = new URL(href, 'https://portal.test');
    expect(url.pathname).toBe(`/inventory/shipments/${outbound.id}`);
    const { pageParamsWithContext } = await import('@/server/page-context');
    const params = Object.fromEntries(url.searchParams);
    expect(await pageParamsWithContext(actor, params)).toEqual({ kind: 'valid', params: { from: 'home' } });
    expect(await pageParamsWithContext(switched, params)).toEqual({ kind: 'rejected', params: {} });
    const second = await portal(switched, [], undefined, [originPath]);
    expect(second.home.querySelector(outboundQueue)).toBeNull();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'wrong origin', items: [incoming, outbound] },
    { reason: 'no available move', items: [delivered, { ...outbound, status: 'UNKNOWN' }] },
    { reason: 'invalid shipment ID', items: [{ ...outbound, id: '..' }] },
  ])('omits the shortcut for $reason', async ({ items }) => {
    const { callGateway } = await import('@/server/gateway');
    jest.mocked(callGateway).mockResolvedValueOnce({ data: { items }, correlationId: 'shipments' });
    const { home } = await portal(session(['SUPPLIER']), [], undefined, [originPath]);
    expect(home.querySelector(outboundQueue)).toBeNull();
  });

  it('skips the read without operator access', async () => {
    const [, reader] = switchingSessions();
    const { home } = await portal(reader, []);
    expect(home.querySelector('nav a[href="/inventory"]')).not.toBeNull();
    expect(home.querySelector(outboundQueue)).toBeNull();
    for (const actor of [session(['SUPPLIER', 'AUDITOR']), session(['SUPPLIER'], ['SYSTEM_ADMIN'])]) {
      expect((await portal(actor, [])).home.querySelector(outboundQueue)).toBeNull();
    }
  });
});

describe('personal purchase reward history', () => {
  const person = { rasta_uid: 'USR-sample-reader' };
  const query = 'پاداش خرید';
  const rewardLink = 'a[href^="/rewards"]';
  const domSearchParams = globalThis.URLSearchParams;

  beforeEach(() => {
    // Both server pages use URLSearchParams.size, which this Jest DOM does not implement.
    Object.assign(globalThis, { URLSearchParams: ServerSearchParams });
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'sample',
      modules: ['rewards'],
    });
  });
  afterEach(() => {
    globalThis.URLSearchParams = domSearchParams;
  });

  async function expectHidden(actor: WebSession): Promise<void> {
    const { entries, home } = await portal(actor, []);
    expect(searchEntries(entries, query)).toEqual([]);
    expect(entries.some(({ href }) => href.startsWith('/rewards'))).toBe(false);
    expect(home.querySelector(rewardLink)).toBeNull();
  }

  it('links Persian search, sidebar and home to recent purchases only in the authorized organization', async () => {
    const actor = {
      ...session(['DRIVER']),
      accessToken: actingAccessToken('ORG-B', [], {
        ...person,
        org_ids: ['ORG-A', 'ORG-B'],
        org_roles: ['ORG-A:DRIVER', 'ORG-B:SUPPLIER'],
      }),
    };
    const { callGateway, callGatewayWrite } = await import('@/server/gateway');
    const gateway = jest.mocked(callGateway);
    const owner = { organizationId: actor.organizationId, userId: person.rasta_uid };
    const triggerEvent = 'ORDER_COMPLETED';
    const purchaseQuery = `triggerEvent=${triggerEvent}&includeReservedPoints=true`;
    const historyPath = `/v1/rewards/me?${purchaseQuery}`;
    const history = {
      balance: null,
      rewards: [],
      purchaseSummary: { ...owner, triggerEvent, grossPoints: 0, orderCount: 0, byRule: [] },
      outstandingPurchases: [{
        ...owner, triggerEvent, outcome: 'EVALUATED', evaluatedAt: '2026-01-01T00:00:00Z',
        outstandingRuleCount: 1, matchedGrantId: null,
      }],
    };
    gateway.mockResolvedValueOnce({ data: history, correlationId: 'home-history' });
    const probes = ['points', 'shortfall', 'evaluation'].map(filter =>
      `/v1/rewards/me?limit=1&${purchaseQuery}&discrepancy=${filter}`,
    );
    probes.forEach(() => gateway.mockResolvedValueOnce({
      data: { ...history, outstandingPurchases: [] }, correlationId: 'home-discrepancy',
    }));
    const { entries, home } = await portal(actor, [], undefined, [historyPath, ...probes]);
    const hits = searchEntries(entries, query);
    expect(hits).toHaveLength(1);
    expect(searchEntries(entries, 'امتیاز خرید')).toEqual(hits);
    const { href } = hits[0]!;
    expect(href).toMatch(/^\/rewards\?history=purchases&ctx=[A-Za-z0-9_-]+#recent-grants$/);
    const links = (selector: string): (string | null)[] =>
      Array.from(home.querySelectorAll(`${selector} ${rewardLink}`), link => link.getAttribute('href'));
    expect(links('nav')).toEqual([href]);
    expect(links('[aria-labelledby="home-shortcuts"]')).toEqual([
      href, href.replace('#recent-grants', '#outstanding-purchases'),
    ]);

    const { pageParamsWithContext } = await import('@/server/page-context');
    const params = Object.fromEntries(new URL(href, 'https://portal.test').searchParams);
    expect(await pageParamsWithContext(actor, params)).toEqual({
      kind: 'valid', params: { history: 'purchases' },
    });
    expect(gateway).toHaveBeenCalledTimes(1 + probes.length);
    gateway.mockClear();
    const noRule = { ...owner, status: 'NO_RULE', asOf: '2026-01-01T00:00:00Z', rule: null };
    const responses = [
      history,
      { ...noRule, spendable: false, score: null, window: null, breakdown: [], recentFacts: [] },
      { ...noRule, basis: null, level: null, badges: [] },
    ];
    for (const data of responses) gateway.mockResolvedValueOnce({ data, correlationId: 'history' });
    const { default: RewardsPage } = await import('./rewards/page');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const target = document.createElement('div');
    target.innerHTML = renderToStaticMarkup(await RewardsPage({ searchParams: Promise.resolve(params) }));
    expect(target.querySelector('#outstanding-purchases')).not.toBeNull();
    expect(target.querySelector('#recent-grants')?.textContent).toContain('امتیاز خریدهای تکمیل‌شده');
    expect(gateway.mock.calls.map(([{ path, credential }]) => [path, credential.organizationId]))
      .toEqual([
        [historyPath, actor.organizationId],
        ['/v1/rewards/me/participation', actor.organizationId],
        ['/v1/rewards/me/recognition', actor.organizationId],
      ]);
    gateway.mockClear();

    const switched = { ...actor, organizationId: 'ORG-B' };
    await expectHidden(switched);
    expect(await pageParamsWithContext(switched, params)).toEqual({ kind: 'rejected', params: {} });
    expect(callGateway).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('hides the destination when rewards are disabled', async () => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'sample',
      modules: ['insurance'],
    });
    await expectHidden({ ...session(['DRIVER']), accessToken: actingAccessToken('ORG-A', ['DRIVER'], person) });
  });

  it('vetoes auditors even with a reader role', async () => {
    const roles = ['AUDITOR', 'DRIVER'];
    await expectHidden({ ...session(roles), accessToken: actingAccessToken('ORG-A', roles, person) });
  });

  it('requires an identified reader', async () => {
    await expectHidden(session(['DRIVER']));
  });
});

it.each(['insurance', 'inventory'])(
  'hides excluded links and skips excluded reads with only %s',
  async (enabled) => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules: [enabled] });
    const actor = session(['ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'SUPPLIER']);
    const inventory = enabled === 'inventory';
    if (inventory) {
      const { callGateway } = await import('@/server/gateway');
      jest.mocked(callGateway).mockResolvedValueOnce({ data: { items: [] }, correlationId: 'shipments' });
    }
    const { entries, home } = await portal(actor, [], [], inventory ? [originPath] : []);
    expect(home.querySelector(outboundQueue)).toBeNull();
    const excluded = [
      'drivers', 'usage', 'maintenance', 'fleet-insights', 'projects', 'tenders',
      'contracts', 'suppliers', 'wallet', 'transactions', 'settlements', 'returns', 'rewards',
    ];
    for (const hrefs of [
      Array.from(home.querySelectorAll('a'), (link) => link.getAttribute('href') ?? ''),
      entries.map(({ href }) => href),
    ]) {
      expect(hrefs).toContain('/assets');
      expect(hrefs.includes('/inventory')).toBe(inventory);
      for (const href of hrefs) expect(excluded).not.toContain(href.split(/[/?#]/)[1]);
    }
    expect(mockReadProjects).not.toHaveBeenCalled();
    expect(mockReadWarehouses).toHaveBeenCalledTimes(inventory ? 2 : 0);
    expect(searchEntries(entries, 'انبار نخست')).toHaveLength(inventory ? 1 : 0);
  },
);

it('does not carry supplier directory access across an organization switch', async () => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
    provinceId: 'sample',
    modules: ['procurement'],
  });
  const actor = {
    ...session(['DRIVER']),
    accessToken: actingAccessToken('ORG-B', ['SUPPLIER'], {
      org_ids: ['ORG-A', 'ORG-B'],
      org_roles: ['ORG-A:DRIVER', 'ORG-B:SUPPLIER'],
    }),
  };
  const seller = { ...actor, organizationId: 'ORG-B' };
  const { entries } = await portal(seller, [], [directoryB]);
  const href = entries.find(({ id }) => id === '/suppliers')?.href;
  if (!href) throw new Error('Missing supplier directory link');
  const params = Object.fromEntries(new URL(href, 'https://portal.test').searchParams);
  const { pageParamsWithContext } = await import('@/server/page-context');
  expect(await pageParamsWithContext(seller, params)).toEqual({ kind: 'valid', params: {} });
  await portal(actor, [], []);
  expect(await pageParamsWithContext(actor, params)).toEqual({ kind: 'rejected', params: {} });
});

it('keeps the existing journeys usable in a build without discovery pages', async () => {
  process.env.WEB_HAS_DISCOVERY_PAGES = 'false';
  await portal(session(['PROCUREMENT_USER', 'SUPPLIER']), [...selling, grouped[0]]);
});

describe('discovery with configured procurement roles', () => {
  beforeEach(() => {
    process.env.WEB_PROCUREMENT_DEMAND_ROLES = 'OPERATOR';
    process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'FLEET_MANAGER';
    process.env.WEB_PROCUREMENT_SUPPLIER_ROLES = 'WORKSHOP';
  });

  it('keeps direct orders, grouped demands and both RFQ shortcuts alongside seller queues', async () => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'sample', modules: ['parts', 'procurement', 'rfq'],
    });
    const { home } = await portal(
      session(['ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'OPERATOR', 'WORKSHOP']),
      [...selling, ...grouped, buyer, supplier],
    );
    expect(home.querySelectorAll(receiptQueue)).toHaveLength(1);
    expect(home.querySelectorAll(supplierQueues)).toHaveLength(2);
  });

  it.each([
    { modules: ['procurement'], demands: true, rfq: false },
    { modules: ['procurement', 'rfq'], demands: true, rfq: true },
    { modules: ['parts', 'procurement', 'rfq'], demands: true, rfq: true },
    { modules: ['parts'], demands: false, rfq: false },
  ])('uses the validated selection for $modules across views', async ({ modules, demands, rfq }) => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules });
    const { provinceProfile, provincePageEnabled } = await import('@/server/province');
    expect(provinceProfile().modules).toEqual(modules);
    // A second parser would see the opposite RFQ selection in this server bundle.
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'sample',
      modules: rfq ? ['parts'] : ['procurement', 'rfq'],
    });
    const { discoveryCapabilities } = await import('@/server/discovery-capabilities');
    const { sessionAuthority } = await import('@/server/session-organization');
    const grants = (actor: WebSession) => discoveryCapabilities(sessionAuthority(actor));
    const denied = {
      canReadDemands: false,
      canReadBuyerRfqs: false,
      canReadSupplierInvitations: false,
    };
    expect(grants(session(['OPERATOR']))).toMatchObject({
      ...denied,
      canReadDemands: demands,
      canReadBuyerRfqs: rfq,
    });
    expect(grants(session(['FLEET_MANAGER']))).toMatchObject({ ...denied, canReadBuyerRfqs: rfq });
    expect(grants(session(['FLEET_MANAGER', 'SUPPLIER']))).toMatchObject(denied);
    expect(grants(session(['WORKSHOP']))).toMatchObject({
      ...denied,
      canReadSupplierInvitations: rfq,
    });
    expect(grants(session(['PROCUREMENT_USER', 'SUPPLIER']))).toMatchObject(denied);
    const actor = session(['OPERATOR', 'FLEET_MANAGER', 'WORKSHOP']);
    expect(grants({ ...actor, organizationId: 'ORG-B' })).toMatchObject(denied);
    expect(provincePageEnabled('/procurement/discovery/aggregations/A1')).toBe(demands);
    expect(provincePageEnabled('/procurement/discovery/R1?view=aggregations')).toBe(rfq);
    await portal(session(['FLEET_MANAGER']), rfq ? [buyer] : []);
    await portal(session(['WORKSHOP']), rfq ? [supplier] : []);
    await portal(session(['SUPPLIER']), modules.includes('parts') ? selling : []);
  });

  it.each([
    ['malformed JSON', '{'],
    ['missing dependency', JSON.stringify({ provinceId: 'sample', modules: ['rfq'] })],
  ])('rejects %s before granting discovery', async (_reason, raw) => {
    process.env.RASTA_PROVINCE_PROFILE = raw;
    const { EnvValidationError } = await import('@rasta/config');
    const { discoveryCapabilities } = await import('@/server/discovery-capabilities');
    const { sessionAuthority } = await import('@/server/session-organization');
    const authority = sessionAuthority(session(['OPERATOR', 'FLEET_MANAGER', 'WORKSHOP']));
    expect(() => discoveryCapabilities(authority)).toThrow(EnvValidationError);
  });
});

it('excludes oversight and platform roles from confidential discovery even with tenant grants', async () => {
  const roles = ['PROCUREMENT_USER', 'SUPPLIER'];
  await portal(session([...roles, 'AUDITOR']), [], []);
  await portal(session(roles, ['SYSTEM_ADMIN']), selling);
});

it('skips hidden organization reads on the dashboard and in search including its header', async () => {
  const { entries, home } = await portal(session(['AUDITOR', 'ORGANIZATION_ADMIN']), []);
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { default: SearchPage } = await import('./search/page');
  const search = renderToStaticMarkup(await SearchPage());
  expect(mockReadOrganization).not.toHaveBeenCalled();
  expect(mockReadProjects).not.toHaveBeenCalled();
  expect(entries.some(({ href }) => href.startsWith('/organizations'))).toBe(false);
  expect(home.textContent).not.toContain('سازمان نخست');
  expect(search).not.toContain('سازمان نخست');
});

it('uses the pinned organization from search for the header without a second read', async () => {
  mockSession = session(['SUPPLIER']);
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { default: SearchPage } = await import('./search/page');
  expect(renderToStaticMarkup(await SearchPage())).toContain('سازمان نخست');
  expect(mockReadOrganization).toHaveBeenCalledTimes(1);
  expect(mockReadOrganization).toHaveBeenCalledWith(mockSession, 'ORG-A');
});

function traverse(direction: 'back' | 'forward'): Promise<void> {
  return new Promise((resolve) => {
    window.addEventListener('popstate', () => resolve(), { once: true });
    history[direction]();
  });
}

function switchingSessions(
  secondRole: 'PROCUREMENT_USER' | 'SUPPLIER' = 'PROCUREMENT_USER',
): readonly [WebSession, WebSession] {
  const a = {
    ...session(['SUPPLIER']),
    accessToken: actingAccessToken('ORG-A', ['SUPPLIER'], {
      org_ids: ['ORG-A', 'ORG-B'],
      org_roles: ['ORG-A:SUPPLIER', `ORG-B:${secondRole}`],
    }),
  };
  return [a, { ...a, organizationId: 'ORG-B' }];
}

it('allows the default setting writer without demand or RFQ access and denies oversight', async () => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
    provinceId: 'sample',
    modules: ['procurement'],
  });
  process.env.WEB_PROCUREMENT_DEMAND_ROLES = 'PROCUREMENT_USER';
  const { discoveryCapabilities } = await import('@/server/discovery-capabilities');
  const { sessionAuthority } = await import('@/server/session-organization');
  const grants = (actor: WebSession) => discoveryCapabilities(sessionAuthority(actor));
  expect(grants(session(['ORGANIZATION_ADMIN']))).toEqual({
    canReadDemands: false,
    canReadAggregationSettings: true,
    canWriteAggregationSettings: true,
    canReadBuyerRfqs: false,
    canReadSupplierInvitations: false,
  });
  for (const actor of [
    session(['ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'AUDITOR']),
    session(['ORGANIZATION_ADMIN'], ['SYSTEM_ADMIN']),
  ]) {
    expect(grants(actor)).toMatchObject({
      canReadAggregationSettings: false,
      canWriteAggregationSettings: false,
    });
  }
});

it.each([
  { modules: ['parts'], enabled: false },
  { modules: ['procurement', 'rfq'], enabled: true },
])(
  'keeps custom settings grants independent of RFQ roles with $modules',
  async ({ modules, enabled }) => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules });
    process.env.WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES = 'OPERATOR';
    process.env.WEB_PROCUREMENT_DEMAND_ROLES = 'PROCUREMENT_USER';
    const { discoveryCapabilities } = await import('@/server/discovery-capabilities');
    const { sessionAuthority } = await import('@/server/session-organization');
    const grants = (role: string) => discoveryCapabilities(sessionAuthority(session([role])));
    expect(grants('OPERATOR')).toEqual({
      canReadDemands: false,
      canReadAggregationSettings: enabled,
      canWriteAggregationSettings: enabled,
      canReadBuyerRfqs: false,
      canReadSupplierInvitations: false,
    });
    for (const role of ['ORGANIZATION_ADMIN', 'SUPPLIER']) {
      expect(grants(role)).toMatchObject({
        canReadAggregationSettings: false,
        canWriteAggregationSettings: false,
      });
    }
  },
);

it.each([false, true])(
  'scopes discovery to the active organization with RFQ enabled=%s',
  async (rfq) => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'sample',
      modules: rfq ? ['procurement', 'rfq'] : ['procurement'],
    });
    const { discoveryCapabilities } = await import('@/server/discovery-capabilities');
    const { sessionAuthority } = await import('@/server/session-organization');
    const grants = (actor: WebSession) => discoveryCapabilities(sessionAuthority(actor));
    const [a, b] = switchingSessions();
    expect(grants(a)).toEqual({
      canReadDemands: false,
      canReadAggregationSettings: false,
      canWriteAggregationSettings: false,
      canReadBuyerRfqs: false,
      canReadSupplierInvitations: rfq,
    });
    const { entries: invited } = await portal(a, rfq ? [supplier] : []);
    expect(searchEntries(invited, 'دعوت تأمین‌کننده')).toHaveLength(rfq ? 1 : 0);
    expect(grants(b)).toEqual({
      canReadDemands: true,
      canReadAggregationSettings: true,
      canWriteAggregationSettings: false,
      canReadBuyerRfqs: rfq,
      canReadSupplierInvitations: false,
    });
    const { entries: buying } = await portal(b, rfq ? [...grouped, buyer] : grouped);
    expect(searchEntries(buying, 'دعوت تأمین‌کننده')).toHaveLength(0);
    expect(grants({ ...b, organizationId: 'ORG-C' })).toEqual({
      canReadDemands: false,
      canReadAggregationSettings: false,
      canWriteAggregationSettings: false,
      canReadBuyerRfqs: false,
      canReadSupplierInvitations: false,
    });
  },
);

it('drops stale links, counts, records, tabs and cursors when switching organizations', async () => {
  process.env.WEB_INVENTORY_READER_ROLES = 'SUPPLIER';
  const [a, b] = switchingSessions();
  const { entries: invited, home: first } = await portal(a, [...selling, supplier]);
  const warehouseCount = '[aria-label="خلاصهٔ سازمان"] a[href="/inventory"] bdi';
  expect(first.querySelector(warehouseCount)?.textContent).toBe('۱');
  expect(first.textContent).toContain('سازمان نخست');
  expect(searchEntries(invited, 'انبار نخست')).toHaveLength(1);
  expect(searchEntries(invited, 'سازمان نخست')).toHaveLength(1);
  expect(mockReadWarehouses).toHaveBeenCalledTimes(2);
  mockReadWarehouses.mockClear();
  const { entries: buying, home: second } = await portal(b, [...purchase, ...grouped, buyer]);
  expect(mockReadWarehouses).not.toHaveBeenCalled();
  expect(second.querySelector('a[href="/inventory"]')).toBeNull();
  expect(second.textContent).not.toContain('سازمان نخست');
  expect(second.textContent).toContain('سازمان دوم');
  expect(searchEntries(buying, 'نخست')).toHaveLength(0);
  expect(searchEntries(buying, 'سازمان دوم')).toHaveLength(1);
  const { pageParams } = await import('@/server/page-context');
  const params = (actor: WebSession) =>
    pageParams(actor, Object.fromEntries(new URLSearchParams(location.search)));
  const [invitation] = searchEntries(invited, 'دعوت تأمین‌کننده');
  const [rfq] = searchEntries(buying, 'RFQ');
  const filtered = first.querySelector(publishedQueue)?.getAttribute('href');
  if (!filtered) throw new Error('Missing published invitations');
  history.replaceState(null, '', filtered);
  expect(await params(a)).toEqual({ view: 'supplier', status: 'PUBLISHED' });
  expect(await params(b)).toEqual({});
  if (!invitation || !rfq) throw new Error('Missing RFQ navigation');
  history.replaceState(null, '', invitation.href + '&cursor=first');
  expect(await params(a)).toEqual({ view: 'supplier', cursor: 'first' });
  history.pushState(null, '', rfq.href);
  await traverse('back');
  expect(location.search).toContain('cursor=first');
  expect(await params(b)).toEqual({});
  await traverse('forward');
  expect(await params(b)).toEqual({ view: 'buyer' });
  expect(await params(a)).toEqual({});
  history.replaceState(null, '', '/');
});

it('offers help when only personal links remain available', async () => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules: ['parts'] });
  const { home } = await portal(session(['AUDITOR', 'PROCUREMENT_USER']), [], []);
  expect(home.querySelector('#organization-actions')).toBeNull();
  expect(home.textContent).toContain('در این سازمان کاری برای شما در دسترس نیست');
  expect(home.querySelector('a[href="/help"]')).not.toBeNull();
});

it.each(['removed', 'suspended', 'unavailable', 'malformed'])(
  'drops previous navigation and stops tenant reads when the pinned membership is %s',
  async (condition) => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'sample',
      modules: ['parts'],
    });
    const [actor] = switchingSessions();
    await portal(actor, selling);
    const { fetchCurrentUser } = await import('@/server/identity');
    const { callGateway } = await import('@/server/gateway');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { default: HomePage } = await import('./page');
    jest.clearAllMocks();
    const identity = jest.mocked(fetchCurrentUser);
    if (condition === 'unavailable') {
      identity.mockResolvedValueOnce({ kind: 'UNAVAILABLE', status: 503, correlationId: 'test' });
    } else if (condition === 'malformed') {
      identity.mockResolvedValueOnce({ kind: 'MALFORMED', correlationId: 'test' });
    } else {
      const other = {
        organizationId: 'ORG-B',
        organizationName: 'private-name',
        roles: ['PROCUREMENT_USER'],
        status: 'ACTIVE',
      };
      identity.mockResolvedValueOnce({
        kind: 'USER',
        user: {
          id: actor.subject,
          username: 'private-user',
          firstName: '',
          lastName: '',
          status: 'ACTIVE',
          activeOrganizationId: other.organizationId,
          effectiveRoles: other.roles,
          grantableRoles: [],
          memberships:
            condition === 'removed'
              ? [other]
              : [other, { ...other, organizationId: 'ORG-A', status: 'SUSPENDED' }],
        },
      });
    }
    const home = document.createElement('div');
    home.innerHTML = renderToStaticMarkup(await HomePage());
    expect(home.querySelector('nav, #organization-actions, #home-shortcuts, #roles, a')).toBeNull();
    expect(home.innerHTML).not.toContain('private-');
    const { pageContext } = await import('@/server/page-context');
    const retry = home.querySelector<HTMLFormElement>('form[action="/"][method="get"]');
    expect(retry).not.toBeNull();
    if (!retry) throw new Error('Missing membership recovery form');
    expect([...new FormData(retry).entries()]).toEqual([['ctx', pageContext(actor)]]);
    expect(
      home.querySelector<HTMLInputElement>(
        'form[action="/auth/logout"][method="post"] input[name="csrf"]',
      )?.value,
    ).toBe(actor.csrfToken);
    expect(callGateway).not.toHaveBeenCalled();
    expect(mockReadOrganization).not.toHaveBeenCalled();
    expect(mockReadProjects).not.toHaveBeenCalled();
    expect(mockReadWarehouses).not.toHaveBeenCalled();
  },
);
