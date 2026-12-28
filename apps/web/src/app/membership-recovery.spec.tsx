import { randomBytes } from 'node:crypto';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';

let mockSession: WebSession;
jest.mock('@/server/current-session', () => ({ currentSession: async () => mockSession }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));

const buyer = {
  organizationId: 'ORG-A',
  organizationName: 'سازمان نخست',
  roles: ['PROCUREMENT_USER'],
  status: 'ACTIVE',
};
const foreign = {
  organizationId: 'ORG-B',
  organizationName: 'سازمان محرمانهٔ دوم',
  roles: ['SUPPLIER'],
  status: 'ACTIVE',
};

function identity(memberships: (typeof buyer)[]) {
  const active = memberships.find((membership) => membership.status === 'ACTIVE');
  return {
    correlationId: 'identity',
    data: {
      id: mockSession.subject,
      username: mockSession.username,
      status: 'ACTIVE',
      activeOrganizationId: active?.organizationId ?? null,
      effectiveRoles: active?.roles ?? [],
      memberships,
    },
  };
}

beforeEach(() => {
  jest.resetModules();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
    WEB_HAS_DISCOVERY_PAGES: 'true',
    WEB_ECONOMIC_NAV_AVAILABLE: 'true',
  });
  mockSession = {
    subject: 'U1',
    username: 'test',
    organizationId: buyer.organizationId,
    accessToken: actingAccessToken(buyer.organizationId, buyer.roles, {
      org_ids: [buyer.organizationId, foreign.organizationId],
      org_roles: ['ORG-A:PROCUREMENT_USER', 'ORG-B:SUPPLIER'],
    }),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
});

afterEach(() => {
  jest.restoreAllMocks();
});

function formData(home: HTMLElement, selector: string): [string, FormDataEntryValue][] {
  const form = home.querySelector<HTMLFormElement>(selector);
  if (!form) throw new Error(`Missing form ${selector}`);
  expect(form.querySelector('button[type="submit"]:enabled')).not.toBeNull();
  return Array.from(new FormData(form).entries());
}

const parts = ['/orders', '/returns', '/marketplace'];
const grouped = ['/procurement/demands', '/procurement/discovery'];
const rfq = '/procurement/discovery?view=buyer';

it.each([
  {
    from: 'unavailable',
    modules: ['parts', 'procurement', 'rfq'],
    links: [...parts, ...grouped, rfq],
    remaining: [],
  },
  {
    from: 'unavailable',
    modules: ['parts'],
    links: parts,
    remaining: [foreign],
  },
  {
    from: 'suspended',
    modules: ['parts', 'procurement'],
    links: [...parts, ...grouped],
    remaining: [foreign],
  },
  {
    from: 'suspended',
    modules: ['procurement', 'rfq'],
    links: [...grouped, rfq],
    remaining: [foreign],
  },
])(
  'rechecks $from membership on retry and confines $modules navigation to the pinned buyer',
  async ({ from, modules, links, remaining }) => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'sample', modules });
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { default: HomePage } = await import('./page');
    const { callGateway, callGatewayWrite, GatewayRequestError } = await import('@/server/gateway');
    const { ASSETS_PER_PAGE } = await import('@/server/assets');
    const { RETURNS_PER_PAGE } = await import('@/server/returns');
    const { pageContext } = await import('@/server/page-context');
    const context = pageContext(mockSession);
    const gateway = jest.mocked(callGateway);
    gateway.mockResolvedValue({
      data: { items: [], nextCursor: null, hasMore: false },
      correlationId: 'empty-page',
    });

    async function visit(tenantReads: string[] = []): Promise<HTMLElement> {
      gateway.mockClear();
      const home = document.createElement('div');
      home.innerHTML = renderToStaticMarkup(await HomePage());
      expect(
        gateway.mock.calls.map(([{ path, credential }]) => [path, credential.organizationId]),
      ).toEqual(['/v1/users/me', ...tenantReads].map((path) => [path, buyer.organizationId]));
      expect(callGatewayWrite).not.toHaveBeenCalled();
      expect(home.innerHTML).not.toContain(foreign.organizationName);
      expect(formData(home, 'form[method="post"][action="/auth/logout"]')).toEqual([
        ['csrf', mockSession.csrfToken],
      ]);
      return home;
    }

    function expectBlocked(home: HTMLElement): void {
      expect(home.querySelector('a[href]')).toBeNull();
      expect(formData(home, 'form[method="get"][action="/"]')).toEqual([['ctx', context]]);
    }

    if (from === 'unavailable') {
      gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'identity-unavailable'));
    } else {
      gateway.mockResolvedValueOnce(identity([foreign, { ...buyer, status: 'SUSPENDED' }]));
    }
    const blocked = await visit();
    expectBlocked(blocked);
    expect(blocked.textContent).toContain(
      from === 'unavailable' ? 'بررسی عضویت ممکن نشد' : 'عضویت فعالی',
    );

    // A native GET reloads the home page with the same session. Identity may
    // already prefer another organization, but cannot move the session pin.
    gateway.mockResolvedValueOnce(identity(from === 'suspended' ? [foreign, buyer] : [buyer]));
    const home = await visit([
      `/v1/assets?limit=${ASSETS_PER_PAGE}`,
      ...(modules.includes('parts')
        ? [`/v1/returns?role=BUYER&limit=${RETURNS_PER_PAGE}&status=RESOLVED`]
        : []),
    ]);
    expect(home.querySelector('form[method="get"][action="/"]')).toBeNull();
    const hrefs = (selector: string): string[] =>
      Array.from(home.querySelectorAll(selector), (a) => a.getAttribute('href') ?? '').sort();
    const actions = [
      '/assets',
      '/organizations',
      '/suppliers',
      '/wallet',
      ...links.map((link) => (link === rfq ? `${link}&ctx=${context}` : link)),
    ];
    expect(hrefs('[aria-labelledby="organization-actions"] a')).toEqual([...actions].sort());
    const navigation = ['/', '/activity-center', '/calendar', '/my-forms', '/help', ...actions];
    expect(hrefs('nav a')).toEqual(navigation.sort());
    const changeAccount = '/auth/login?prompt=login';
    expect(hrefs('header a[aria-label="تغییر حساب"]')).toEqual([changeAccount]);
    const destinations = new Set(['#main', '/search', changeAccount, ...navigation]);
    if (links.includes('/orders')) {
      destinations.add(`/orders?role=BUYER&status=AWAITING_RECEIPT_CONFIRMATION&ctx=${context}`);
    }
    if (links.includes(rfq)) destinations.add(`${rfq}&status=EVALUATED&ctx=${context}`);
    expect(new Set(hrefs('a[href]'))).toEqual(destinations);

    // The token still carries the original buyer grant after withdrawal.
    gateway.mockResolvedValueOnce(identity(remaining));
    expectBlocked(await visit());
  },
);
