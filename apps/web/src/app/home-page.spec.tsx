import { URLSearchParams as ServerSearchParams } from 'node:url';
import { expectNotDisclosed } from '@rasta/testing';
import { render } from '@testing-library/react';

import { ROLE_LABELS, USER_STATUS_LABELS } from '@/lib/organization-fields';
import { credentialFetch } from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import type { CurrentUser } from '@/server/identity';
import { ORDERS_PER_PAGE } from '@/server/orders';
import { pageHref, pageParamsWithContext } from '@/server/page-context';
import { portalNavForSession } from '@/server/portal-nav';
import { RETURNS_PER_PAGE } from '@/server/returns';
import type { WebSession } from '@/server/session';
import { UnresolvedSessionOrganization } from '@/server/session-organization';
import {
  AUTHORIZED,
  BUYER,
  COMPLETED_ORDER,
  REQUESTED,
  STRANGER,
  SUPPLIER,
} from '@/test/return-fixtures';
import {
  AGGREGATIONS, BUYER_RFQS, PURCHASE_REWARDS, SELLER_OFFERS, SUPPLIER_INVITATIONS, type PortalItem,
} from './nav';
import OrderPage from './orders/[id]/page';
import ReturnsPage from './returns/page';
import RewardsPage from './rewards/page';

/**
 * The home page (`/`): who you are, which organisation, what it granted you.
 *
 * The class this file guards: a closed backend vocabulary (role, user status)
 * is never drawn as its raw code in the Persian page — the demo run of
 * 2026-10-24 showed ORGANIZATION_ADMIN / FLEET_MANAGER / PROCUREMENT_USER under
 * «دسترسی شما در این سازمان». The organisation shows by its Persian name, with
 * the technical id omitted from the heading and top bar.
 */

let user: CurrentUser;

const tokens = jest.requireActual<typeof import('@/test/session-token')>('@/test/session-token');
/** The roles drawn are the token's for the pinned organization (task 118): set per test. */
const mockToken = { current: '', organizationId: 'ORG-DEH-0001' as string | null };
const tokenFor = (roles: readonly string[], extra: Record<string, unknown> = {}) =>
  tokens.actingAccessToken('ORG-DEH-0001', roles, extra);
beforeEach(() => {
  mockToken.organizationId = 'ORG-DEH-0001';
  mockToken.current = tokenFor(Object.keys(ROLE_LABELS));
});

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), refresh: jest.fn() }),
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
jest.mock('@/server/env', () => {
  const { randomBytes } = jest.requireActual<typeof import('node:crypto')>('node:crypto');
  const { loadWebServerEnv } = jest.requireActual<typeof import('@/server/env')>('@/server/env');
  const env = loadWebServerEnv({
    WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  });
  return { webServerEnv: () => env };
});
jest.mock('@/server/current-session', () => ({
  currentSession: async () => ({
    subject: 'USR_1',
    username: 'u',
    organizationId: mockToken.organizationId,
    accessToken: mockToken.current,
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'r',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  }),
}));
jest.mock('@/server/identity', () => ({
  ...jest.requireActual('@/server/identity'),
  fetchCurrentUser: async () => ({ kind: 'USER', user }),
}));
jest.mock('@/server/organizations', () => ({
  fetchOrganization: async () => ({ kind: 'NOT_FOUND' }),
}));
const mockNavigation: PortalItem[] = [];
beforeEach(() => { mockNavigation.length = 0; });
jest.mock('@/app/PortalSidebar', () => ({
  PortalSidebar: () => null,
  visiblePortalNavigation: (session: WebSession) => [
    ...mockNavigation,
    ...portalNavForSession(session).filter(item =>
      item.destination === BUYER_RFQS || item.destination === SUPPLIER_INVITATIONS ||
      item.destination === PURCHASE_REWARDS || item.href === SELLER_OFFERS ||
      item.href === '/returns' || item.href === '/orders'),
  ],
}));
let mockRewardsEnabled = false;
let mockPartsEnabled = false;
let mockOrdersEnabled = false;
let mockRfqEnabled = false;
jest.mock('@/server/province', () => ({
  ...jest.requireActual('@/server/province'),
  provinceDiscoveryEnabled: (view: string) => view === "aggregations" || mockRfqEnabled,
  provincePageEnabled: (href: string) =>
    href === '/orders' ? mockOrdersEnabled : mockPartsEnabled || (href !== SELLER_OFFERS && href !== '/returns'),
  moduleEnabled: (name: string) => name === 'rewards' && mockRewardsEnabled,
}));
jest.mock('@/server/gateway', () => {
  const gateway = jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway');
  return { ...gateway, callGateway: jest.fn(gateway.callGateway), callGatewayWrite: jest.fn() };
});
jest.mock('@/server/credential-fetch', () => ({
  ...jest.requireActual('@/server/credential-fetch'),
  credentialFetch: jest.fn(),
}));

const RAW_CODE = /[A-Z_]{3,}/;

function makeUser(overrides: Partial<CurrentUser> = {}): CurrentUser {
  return {
    id: 'USR_1',
    username: 'dehyari.admin',
    firstName: 'علی',
    lastName: 'رضایی',
    status: 'ACTIVE',
    activeOrganizationId: 'ORG-DEH-0001',
    memberships: [
      {
        organizationId: mockToken.organizationId ?? 'ORG-DEH-0001',
        organizationName: 'دهیاری نمونه یک',
        roles: Object.keys(ROLE_LABELS),
        status: 'ACTIVE',
      },
    ],
    effectiveRoles: Object.keys(ROLE_LABELS),
    ...overrides,
  } as CurrentUser;
}

async function renderHome() {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { default: HomePage } = require('./page') as typeof import('./page');
  return render(await HomePage());
}

describe('the roles list', () => {
  it.each([
    { realm: ['SYSTEM_ADMIN'], label: 'مدیر سامانه و سازمان' },
    { realm: [], label: 'مدیر سازمان' },
  ])('distinguishes the signed-in account beside the name ($label)', async ({ realm, label }) => {
    mockToken.current = tokenFor(['ORGANIZATION_ADMIN'], { realm_access: { roles: realm } });
    user = makeUser();
    const { container } = await renderHome();
    const role = container.querySelector('[data-portal-role]');
    expect(role).toHaveTextContent(label);
    expect(role?.parentElement).toHaveTextContent(user.firstName);
    expect(role?.parentElement).toHaveTextContent(user.lastName);
  });

  it('names every known role in Persian and shows no raw code', async () => {
    mockToken.current = tokenFor(Object.keys(ROLE_LABELS).filter(role => role !== 'SYSTEM_ADMIN'), {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    });
    user = makeUser();
    const { container } = await renderHome();
    const roles = container.querySelector('#roles, [aria-labelledby="roles"]') as HTMLElement;
    expect(roles).not.toBeNull();

    for (const label of Object.values(ROLE_LABELS)) {
      expect(roles.textContent).toContain(label);
    }
    expect(roles.textContent).not.toMatch(RAW_CODE);
  });

  it('does not present a tenant-only SYSTEM_ADMIN claim as a global grant', async () => {
    mockToken.current = tokenFor(['OPERATOR', 'SYSTEM_ADMIN']);
    user = makeUser();
    const { container } = await renderHome();
    expect(container.textContent).toContain(ROLE_LABELS.OPERATOR);
    expect(container.textContent).not.toContain(ROLE_LABELS.SYSTEM_ADMIN);
    expect(container.textContent).not.toContain('نمای دهیاری‌های استان');
  });

  it('draws only roles the guard acts on: one this portal does not know is not a grant (task 118)', async () => {
    mockToken.current = tokenFor(['FLEET_MANAGER'], {
      org_roles: ['ORG-DEH-0001:FLEET_MANAGER', 'ORG-DEH-0001:BRAND_NEW_ROLE'],
    });
    user = makeUser({
      memberships: [
        {
          organizationId: 'ORG-DEH-0001',
          organizationName: 'دهیاری نمونه یک',
          roles: ['FLEET_MANAGER', 'BRAND_NEW_ROLE'],
          status: 'ACTIVE',
        },
      ],
    });
    const { container } = await renderHome();
    const roles = container.querySelector('#roles, [aria-labelledby="roles"]') as HTMLElement;
    expect(roles.textContent).toContain(ROLE_LABELS.FLEET_MANAGER);
    expect(roles.textContent).not.toContain('FLEET_MANAGER');
    expect(roles.textContent).not.toContain('BRAND_NEW_ROLE');
  });
});

describe('the account status', () => {
  it.each(Object.keys(USER_STATUS_LABELS))('says %s in Persian', async (status) => {
    user = makeUser({ status });
    const { container } = await renderHome();
    const badge = container.querySelector(`[data-status="${status}"]`)!;
    expect(badge.textContent).toBe(USER_STATUS_LABELS[status]);
    expect(badge.textContent).not.toMatch(RAW_CODE);
  });
});

describe('the organisation', () => {
  it('shows the Persian name in the header and the card, without drawing the internal id', async () => {
    user = makeUser();
    const { container } = await renderHome();
    const header = container.querySelector('header')!;
    expect(header.textContent).toContain('دهیاری نمونه یک');
    expect(header.textContent).not.toContain('ORG-DEH-0001');

    const card = container.querySelector('main, body')!.textContent ?? '';
    expect(card).toContain('دهیاری نمونه یک');
    expect(card).not.toContain('ORG-DEH-0001');
  });

  it('falls back to a readable label when a name is unavailable', async () => {
    user = makeUser({
      memberships: [
        { organizationId: 'ORG-DEH-0001', organizationName: null, roles: [], status: 'ACTIVE' },
      ],
    });
    const { container } = await renderHome();
    expect(container.querySelector('header')!.textContent).toContain('سازمان فعال');
  });
});

describe('the organization the session is pinned to, not identity’s or the token’s active one (task 100, task 118)', () => {
  it('names, codes and lists the roles of the pinned membership after a switch elsewhere', async () => {
    // identity — and the refreshed token's org_id — already moved to B; the
    // session, and every request it sends, still acts for A.
    mockToken.current = tokens.actingAccessToken('ORG-DEH-0002', ['OPERATOR'], {
      org_ids: ['ORG-DEH-0001', 'ORG-DEH-0002'],
      org_roles: ['ORG-DEH-0001:FLEET_MANAGER', 'ORG-DEH-0002:ORGANIZATION_ADMIN'],
    });
    user = makeUser({
      activeOrganizationId: 'ORG-DEH-0002',
      memberships: [
        {
          organizationId: 'ORG-DEH-0001',
          organizationName: 'دهیاری نمونه یک',
          roles: ['FLEET_MANAGER'],
          status: 'ACTIVE',
        },
        {
          organizationId: 'ORG-DEH-0002',
          organizationName: 'دهیاری نمونه دو',
          roles: ['ORGANIZATION_ADMIN'],
          status: 'ACTIVE',
        },
      ],
      effectiveRoles: ['ORGANIZATION_ADMIN'],
    });
    const { container } = await renderHome();
    const text = container.textContent ?? '';
    expect(container.querySelector('header')!.textContent).toContain('دهیاری نمونه یک');
    expect(text).not.toContain('ORG-DEH-0001');
    expect(text).not.toContain('دهیاری نمونه دو');
    expect(text).not.toContain('ORG-DEH-0002');
    const roles = container.querySelector('#roles, [aria-labelledby="roles"]') as HTMLElement;
    expect(roles.textContent).toContain(ROLE_LABELS.FLEET_MANAGER);
    expect(roles.textContent).not.toContain(ROLE_LABELS.ORGANIZATION_ADMIN);
  });
});

describe('the page', () => {
  it('no longer claims the operational screens are on their way', async () => {
    user = makeUser();
    const { container } = await renderHome();
    expect(container.textContent).not.toContain('در راه‌اند');
    expect(container.textContent).not.toContain('در ناوبری نمی‌نشینند');
  });
});

const buyerReceiptsPath = `/v1/orders?role=BUYER&limit=${ORDERS_PER_PAGE}&status=AWAITING_RECEIPT_CONFIRMATION`;
const emptyOrders = { data: { items: [], nextCursor: null }, correlationId: 'empty-orders' };

describe('organization purchasing shortcuts', () => {
  it('keeps receipt confirmation beside orders and before pooled demand for a buyer', async () => {
    jest.mocked(callGateway).mockResolvedValueOnce(emptyOrders);
    mockToken.current = tokenFor(['ORGANIZATION_ADMIN', 'PROCUREMENT_USER']);
    mockNavigation.push(
      { href: '/orders', label: 'سفارش‌ها' },
      { href: '/marketplace', label: 'بازار' },
      { href: '/procurement/demands', label: 'نیازهای تدارکات' },
    );
    user = makeUser();
    const { container } = await renderHome();
    const links = Array.from(container.querySelectorAll('[aria-labelledby="home-shortcuts"] a'));
    expect(links.slice(0, 4).map((a) => a.getAttribute('href'))).toEqual([
      '/marketplace',
      '/orders',
      expect.stringMatching(/^\/orders\?role=BUYER&status=AWAITING_RECEIPT_CONFIRMATION&ctx=[A-Za-z0-9_-]+$/),
      '/procurement/demands',
    ]);
    expect(links[2]?.getAttribute('aria-label')).toBe('سفارش‌های در انتظار تأیید دریافت');
  });
  it('never adds buyer actions for an auditor', async () => {
    mockToken.current = tokenFor(['AUDITOR']);
    mockNavigation.push({ href: '/help', label: 'راهنما' });
    user = makeUser();
    const { container } = await renderHome();
    expect(container.querySelector('[aria-labelledby="home-shortcuts"] a[href="/marketplace"]')).toBeNull();
    expect(container.querySelector('[aria-labelledby="home-shortcuts"] a[href^="/orders?"]')).toBeNull();
    expect(container.querySelector('[aria-labelledby="home-shortcuts"] a[href="/procurement/demands"]')).toBeNull();
  });
});

const buyerReturnsPath = `/v1/returns?role=BUYER&limit=${RETURNS_PER_PAGE}&status=RESOLVED`;
const emptyReturns = { data: { items: [], nextCursor: null }, correlationId: 'empty' };

describe('buyer receipt review from home', () => {
  const gateway = jest.mocked(callGateway);
  const filter = { role: 'BUYER', status: 'AWAITING_RECEIPT_CONFIRMATION' };
  const order = {
    ...COMPLETED_ORDER,
    status: filter.status,
    receiptConfirmedAt: null,
    completedAt: null,
    availableActions: ['CONFIRM_RECEIPT'],
  };
  const otherOrder = { ...order, id: 'ORD_01J0000000000000000000000B' };
  const privateDetails = [
    order.id,
    otherOrder.id,
    order.totalAmountMinor,
    order.lines[0]!.productName,
    SUPPLIER,
  ];
  const disclosure = '/v1/wallets/provider/disclosure';
  const simulated = { data: { simulated: true }, correlationId: 'simulated' };
  const detailSelector = '[aria-labelledby="home-shortcuts"] a[href^="/orders/"]';
  const queueSelector = '[aria-labelledby="home-shortcuts"] a[href^="/orders?role=BUYER"]';

  beforeEach(() => {
    user = makeUser();
    mockToken.current = tokenFor(['PROCUREMENT_USER']);
    mockOrdersEnabled = true;
    gateway.mockReset();
  });
  afterEach(() => {
    mockOrdersEnabled = false;
    expect(callGatewayWrite).not.toHaveBeenCalled();
    gateway
      .mockReset()
      .mockImplementation(
        jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway').callGateway,
      );
  });

  function queue(items: unknown[], nextCursor: string | null = null): void {
    gateway.mockResolvedValueOnce({ data: { items, nextCursor }, correlationId: 'queue' });
  }

  async function expectQueueOnly(): Promise<void> {
    const { container } = await renderHome();
    expect(container.querySelector(queueSelector)).toHaveAttribute(
      'href',
      pageHref((await currentSession())!, '/orders', filter),
    );
    expect(container.querySelector(detailSelector)).toBeNull();
    expectNotDisclosed(container.innerHTML, privateDetails);
  }

  async function openReview(url: URL, currentOrder: typeof order): Promise<HTMLElement> {
    gateway
      .mockResolvedValueOnce({ data: currentOrder, correlationId: 'detail' })
      .mockResolvedValueOnce(emptyReturns)
      .mockResolvedValueOnce(simulated);
    const page = await OrderPage({
      params: Promise.resolve({ id: url.pathname.slice('/orders/'.length) }),
      searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
    });
    const { children } = page.props as { children: React.ReactNode };
    return render(<>{children}</>).container;
  }

  it('opens the sole simulated receipt for review with a scoped route back and no mutation', async () => {
    queue([order]);
    gateway.mockResolvedValueOnce(simulated);
    const session = (await currentSession())!;
    const home = await renderHome();
    const queueHref = pageHref(session, '/orders', filter);
    expect(home.container.querySelector(queueSelector)).toHaveAttribute('href', queueHref);
    const link = home.container.querySelector<HTMLAnchorElement>(detailSelector)!;
    expect(link).toHaveAccessibleName('بررسی سفارش پیش از تأیید دریافت');
    expect(link).toHaveAttribute('href', pageHref(session, `/orders/${order.id}`, filter));
    expectNotDisclosed(
      home.container.innerHTML.replace(`/orders/${order.id}?`, ''),
      privateDetails,
    );
    const url = new URL(link.href);
    home.unmount();
    const container = await openReview(url, order);
    expect(container.textContent).toContain(order.id);
    expect(container.querySelector('a[href^="/orders?role=BUYER"]')).toHaveAttribute(
      'href',
      queueHref,
    );
    expect(container.querySelector('#command-CONFIRM_RECEIPT')?.closest('form')).toHaveFormValues({
      command: 'CONFIRM_RECEIPT',
    });
    expect(
      gateway.mock.calls.map(([r]) => [r.method ?? 'GET', r.path, r.credential.organizationId]),
    ).toEqual([
      ['GET', buyerReceiptsPath, BUYER],
      ['GET', disclosure, BUYER],
      ['GET', `/v1/orders/${order.id}`, BUYER],
      [
        'GET',
        expect.stringMatching(`^/v1/returns\\?role=BUYER&limit=\\d+&orderId=${order.id}$`),
        BUYER,
      ],
      ['GET', disclosure, BUYER],
    ]);
  });

  it('rechecks receipt authority on detail when the queue has gone stale', async () => {
    queue([order]);
    gateway.mockResolvedValueOnce(simulated);
    const home = await renderHome();
    const url = new URL(home.container.querySelector<HTMLAnchorElement>(detailSelector)!.href);
    home.unmount();
    const detail = await openReview(url, { ...order, availableActions: [] });
    expect(detail.textContent).toContain(order.id);
    expect(detail.querySelector('#command-CONFIRM_RECEIPT')).toBeNull();
  });

  it.each([
    { reason: 'empty', items: [] },
    { reason: 'duplicate', items: [order, order] },
    { reason: 'two eligible orders', items: [order, otherOrder] },
    { reason: 'mixed eligibility', items: [order, { ...otherOrder, availableActions: [] }] },
    { reason: 'further pages', items: [order], cursor: order.id },
    { reason: 'ambiguous cursor', items: [order], cursor: '' },
  ])('keeps only the queue for $reason', async ({ items, cursor }) => {
    queue(items, cursor);
    await expectQueueOnly();
    expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([buyerReceiptsPath]);
  });

  it.each([
    { reason: 'foreign buyer', change: { buyerOrganizationId: STRANGER } },
    { reason: 'same party', change: { supplierOrganizationId: BUYER } },
    { reason: 'missing seller', change: { supplierOrganizationId: '' } },
    { reason: 'padded party', change: { supplierOrganizationId: ` ${BUYER}` } },
    { reason: 'unsafe identifier', change: { id: '../orders' } },
    { reason: 'wrong status', change: { status: 'CONFIRMED' } },
    { reason: 'open dispute', change: { openDisputeId: 'DSP_OPEN' } },
    {
      reason: 'already received',
      change: { receiptConfirmedAt: COMPLETED_ORDER.receiptConfirmedAt },
    },
    { reason: 'completed', change: { completedAt: COMPLETED_ORDER.completedAt } },
    { reason: 'cancelled', change: { cancelledAt: COMPLETED_ORDER.completedAt } },
    { reason: 'cancellation reason', change: { cancellationReason: 'cancelled' } },
    { reason: 'failure reason', change: { failureReason: 'failed' } },
    { reason: 'no permission', change: { availableActions: ['RAISE_DISPUTE'] } },
    { reason: 'missing permissions', change: { availableActions: undefined } },
    { reason: 'invalid amount', change: { totalAmountMinor: '0' } },
  ])('rejects a single row with $reason', async ({ change }) => {
    queue([{ ...order, ...change }]);
    gateway.mockResolvedValueOnce(simulated);
    await expectQueueOnly();
  });

  it.each([403, 503])('keeps the queue when the order read fails (%i)', async (status) => {
    gateway.mockRejectedValueOnce(new GatewayRequestError(status, 'orders-unavailable'));
    await expectQueueOnly();
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it.each([{ simulated: false }, {}])('withholds the shortcut for disclosure %j', async (data) => {
    queue([order]);
    gateway.mockResolvedValueOnce({ data, correlationId: 'disclosure' });
    await expectQueueOnly();
    expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([buyerReceiptsPath, disclosure]);
  });

  it('withholds the shortcut when disclosure is unavailable', async () => {
    queue([order]);
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'disclosure-unavailable'));
    await expectQueueOnly();
    expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([buyerReceiptsPath, disclosure]);
  });

  it('withholds the shortcut when disclosure is disabled', async () => {
    const env = jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      WEB_PAYMENT_DISCLOSURE_DISABLED: 'true',
    });
    try {
      queue([order]);
      await expectQueueOnly();
      expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([buyerReceiptsPath]);
    } finally {
      env.restore();
    }
  });

  it.each([
    { roles: ['SUPPLIER'], visible: true },
    { roles: ['AUDITOR', 'PROCUREMENT_USER'], visible: true },
    { roles: ['PROCUREMENT_USER'], visible: false },
  ])(
    'skips reads outside buyer navigation ($roles, visible=$visible)',
    async ({ roles, visible }) => {
      mockToken.current = tokenFor(roles);
      mockOrdersEnabled = visible;
      const { container } = await renderHome();
      expect(container.querySelector(queueSelector)).toBeNull();
      expect(container.querySelector(detailSelector)).toBeNull();
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it('does not probe orders after membership is withdrawn despite an old buyer grant', async () => {
    user = makeUser({ memberships: [] });
    const { container } = await renderHome();
    expect(container.querySelector(queueSelector)).toBeNull();
    expect(container.querySelector(detailSelector)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rejects a copied review link after switching the acting organization before reading details', async () => {
    mockToken.current = tokens.actingAccessToken(STRANGER, [], {
      org_ids: [BUYER, STRANGER],
      org_roles: [`${BUYER}:PROCUREMENT_USER`, `${STRANGER}:PROCUREMENT_USER`],
    });
    queue([order]);
    gateway.mockResolvedValueOnce(simulated);
    const home = await renderHome();
    const url = new URL(home.container.querySelector<HTMLAnchorElement>(detailSelector)!.href);
    home.unmount();
    mockToken.organizationId = STRANGER;
    const params = Object.fromEntries(url.searchParams);
    expect(await pageParamsWithContext((await currentSession())!, params)).toEqual({
      kind: 'rejected',
      params: {},
    });
    await OrderPage({
      params: Promise.resolve({ id: url.pathname.slice('/orders/'.length) }),
      searchParams: Promise.resolve(params),
    });
    expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([buyerReceiptsPath, disclosure]);
  });
});

describe('buyer return credit follow-up', () => {
  const gateway = jest.mocked(callGateway);
  const selector = '[aria-labelledby="home-shortcuts"] a[href^="/returns?role=BUYER"]';
  const resolved = { ...AUTHORIZED, status: 'RESOLVED', resolvedAt: '2026-10-12T08:00:00.000Z' };
  const match = { data: { items: [resolved], nextCursor: null }, correlationId: 'resolved' };

  beforeEach(() => {
    mockPartsEnabled = true;
    mockToken.current = tokens.actingAccessToken(BUYER, ['PROCUREMENT_USER']);
    user = makeUser();
    gateway.mockClear();
  });
  afterEach(() => { mockPartsEnabled = false; });

  it('opens the same buyer list and distinguishes resolution from reimbursement without disclosing details', async () => {
    gateway.mockResolvedValueOnce(match).mockResolvedValueOnce(match);
    const home = await renderHome();
    const link = home.container.querySelector<HTMLAnchorElement>(selector)!;
    expect(link.getAttribute('aria-label')).toBe('بازگشت‌های تعیین تکلیف‌شده (۱)');
    expect(link).toHaveAccessibleDescription(
      'برای پیگیری اعتبار، جزئیات بازگشت را ببینید. تعیین تکلیف کالا به معنی بازپرداخت وجه نیست.',
    );
    expect(link.getAttribute('href')).toBe(pageHref((await currentSession())!, '/returns', {
      role: 'BUYER', status: 'RESOLVED',
    }));
    for (const value of [resolved.id, resolved.orderId, resolved.reason, resolved.supplierOrganizationId]) {
      expect(home.container.innerHTML).not.toContain(value);
    }
    const params = Object.fromEntries(new URL(link.href).searchParams);
    home.unmount();
    const page = await ReturnsPage({ searchParams: Promise.resolve(params) });
    const { children } = page.props as { children: React.ReactNode };
    expect(render(<>{children}</>).container.textContent).toContain(resolved.id);
    expect(gateway.mock.calls.map(([request]) => [request.method ?? 'GET', request.path, request.credential.organizationId]))
      .toEqual([['GET', buyerReturnsPath, BUYER], ['GET', buyerReturnsPath, BUYER]]);
  });

  it('omits the shortcut for an empty queue while keeping the full list', async () => {
    gateway.mockResolvedValueOnce(emptyReturns);
    const { container } = await renderHome();
    expect(container.querySelector(selector)).toBeNull();
    expect(container.querySelector('[aria-labelledby="home-shortcuts"] a[href="/returns"]')).not.toBeNull();
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([buyerReturnsPath]);
  });

  it.each([403, 503])('withholds the shortcut after a failed read (%i)', async status => {
    gateway.mockRejectedValueOnce(new GatewayRequestError(status, 'failed'));
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it.each([{ buyerOrganizationId: STRANGER }, { status: 'INSPECTED' }])(
    'rejects the entire count for a mixed page containing %j', async mismatch => {
      const other = { ...resolved, id: 'RET_01J0000000000000000000000C', ...mismatch };
      gateway.mockResolvedValueOnce({ data: { items: [resolved, other], nextCursor: null }, correlationId: 'mixed' });
      expect((await renderHome()).container.querySelector(selector)).toBeNull();
    },
  );

  it.each([['DRIVER'], ['AUDITOR', 'PROCUREMENT_USER']])(
    'skips the read and shortcut for %s despite stale membership grants', async (...roles) => {
      mockToken.current = tokenFor(roles);
      expect((await renderHome()).container.querySelector(selector)).toBeNull();
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it('skips the read and shortcut when parts are disabled', async () => {
    mockPartsEnabled = false;
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('pins a partial count to the acting buyer and rejects the old link after switching buyers', async () => {
    mockToken.current = tokens.actingAccessToken(STRANGER, [], {
      org_ids: [BUYER, STRANGER],
      org_roles: [`${BUYER}:PROCUREMENT_USER`, `${STRANGER}:PROCUREMENT_USER`],
    });
    gateway.mockResolvedValueOnce({ ...match, data: { items: [resolved], nextCursor: resolved.id } })
      .mockResolvedValueOnce(emptyReturns);
    const home = await renderHome();
    const link = home.container.querySelector<HTMLAnchorElement>(selector)!;
    expect(link.textContent).toContain('دست‌کم ۱');
    const params = Object.fromEntries(new URL(link.href).searchParams);
    home.unmount();
    mockToken.organizationId = STRANGER;
    user = makeUser();
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
    expect(await pageParamsWithContext((await currentSession())!, params)).toEqual({ kind: 'rejected', params: {} });
    await ReturnsPage({ searchParams: Promise.resolve(params) });
    expect(gateway.mock.calls.map(([request]) => [request.path, request.credential.organizationId]))
      .toEqual([[buyerReturnsPath, BUYER], [buyerReturnsPath, STRANGER]]);
  });
});

describe('supplier return queue', () => {
  const gateway = jest.mocked(callGateway);
  const selector = '[aria-labelledby="home-shortcuts"] a[href^="/returns?role=SUPPLIER"]';
  const path = `/v1/returns?role=SUPPLIER&limit=${RETURNS_PER_PAGE}&status=REQUESTED`;
  const second = { ...REQUESTED, id: 'RET_01J0000000000000000000000C' };
  beforeEach(() => {
    mockPartsEnabled = true;
    mockToken.organizationId = SUPPLIER;
    mockToken.current = tokens.actingAccessToken(SUPPLIER, ['SUPPLIER']);
    user = makeUser();
    gateway.mockClear();
  });
  afterEach(() => { mockPartsEnabled = false; });

  it('opens the same signed, filtered list without exposing return details on the dashboard', async () => {
    const response = { data: { items: [REQUESTED, second], nextCursor: null }, correlationId: 'queue' };
    gateway.mockResolvedValueOnce(response).mockResolvedValueOnce(response);
    const home = await renderHome();
    const link = home.container.querySelector<HTMLAnchorElement>(selector)!;
    expect(link.getAttribute('aria-label')).toBe('بازگشت‌های در انتظار بررسی فروشنده (۲)');
    expect(link.getAttribute('href')).toBe(pageHref((await currentSession())!, '/returns', {
      role: 'SUPPLIER', status: 'REQUESTED',
    }));
    for (const value of [REQUESTED.id, REQUESTED.orderId, REQUESTED.reason]) {
      expect(home.container.innerHTML).not.toContain(value);
    }
    const params = Object.fromEntries(new URL(link.href).searchParams);
    home.unmount();
    const page = await ReturnsPage({ searchParams: Promise.resolve(params) });
    const { children } = page.props as { children: React.ReactNode };
    const list = render(<>{children}</>);
    expect(list.container.textContent).toContain(REQUESTED.id);
    expect(list.container.textContent).toContain(second.id);
    expect(gateway.mock.calls.map(([request]) => [request.path, request.credential.organizationId]))
      .toEqual([[path, SUPPLIER], [path, SUPPLIER]]);
  });

  it('keeps the seller lower bound when the administrator’s buyer read is denied', async () => {
    mockToken.current = tokens.actingAccessToken(SUPPLIER, ['ORGANIZATION_ADMIN']);
    gateway.mockResolvedValueOnce({
      data: { items: [REQUESTED], nextCursor: REQUESTED.id }, correlationId: 'more',
    }).mockRejectedValueOnce(new GatewayRequestError(403, 'denied'));
    const { container } = await renderHome();
    expect(container.querySelector(selector)?.textContent).toContain('دست‌کم ۱');
    expect(container.querySelector('a[href^="/returns?role=BUYER"]')).toBeNull();
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([path, buyerReturnsPath]);
  });

  it.each([['PROCUREMENT_USER'], ['DRIVER'], ['AUDITOR', 'SUPPLIER']])(
    'does not read or show the queue for %s despite stale membership roles', async (...roles) => {
      mockToken.current = tokens.actingAccessToken(SUPPLIER, roles);
      const buyer = roles.includes('PROCUREMENT_USER');
      if (buyer) gateway.mockResolvedValueOnce(emptyReturns);
      expect((await renderHome()).container.querySelector(selector)).toBeNull();
      expect(gateway.mock.calls.map(([request]) => request.path)).toEqual(buyer ? [buyerReturnsPath] : []);
    },
  );

  it('omits the read and link when parts are disabled', async () => {
    mockPartsEnabled = false;
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([{ supplierOrganizationId: STRANGER }, { status: 'AUTHORIZED' }])(
    'hides a page containing a mismatched row %j', async mismatch => {
      gateway.mockResolvedValueOnce({
        data: { items: [REQUESTED, { ...second, ...mismatch }], nextCursor: null }, correlationId: 'invalid',
      });
      expect((await renderHome()).container.querySelector(selector)).toBeNull();
    },
  );

  it.each([403, 503])('does not present a failed read (%i) as an empty queue', async status => {
    gateway.mockRejectedValueOnce(new GatewayRequestError(status, 'failed'));
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
  });

  it('pins the count to the acting seller and rejects its old link after switching to a buyer', async () => {
    mockToken.current = tokens.actingAccessToken(BUYER, [], {
      org_ids: [BUYER, SUPPLIER],
      org_roles: [`${SUPPLIER}:SUPPLIER`, `${BUYER}:PROCUREMENT_USER`],
    });
    gateway.mockResolvedValueOnce({ data: { items: [REQUESTED], nextCursor: null }, correlationId: 'switch' });
    const home = await renderHome();
    const link = home.container.querySelector<HTMLAnchorElement>(selector)!;
    expect(link.textContent).toContain('(۱)');
    const params = Object.fromEntries(new URL(link.href).searchParams);
    home.unmount();
    mockToken.organizationId = BUYER;
    user = makeUser();
    gateway.mockResolvedValueOnce(emptyReturns);
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
    expect(await pageParamsWithContext((await currentSession())!, params)).toEqual({
      kind: 'rejected', params: {},
    });
    await ReturnsPage({ searchParams: Promise.resolve(params) });
    expect(gateway.mock.calls.map(([request]) => [request.path, request.credential.organizationId]))
      .toEqual([[path, SUPPLIER], [buyerReturnsPath, BUYER]]);
  });
});

describe('evaluated buyer RFQs', () => {
  const buyerLinks = '[aria-labelledby="home-shortcuts"] a[href*="view=buyer"]';
  beforeEach(() => {
    user = makeUser();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      WEB_HAS_DISCOVERY_PAGES: 'true',
    });
    mockRfqEnabled = true;
    jest.mocked(callGateway).mockClear();
  });
  afterEach(() => { mockRfqEnabled = false; jest.restoreAllMocks(); });

  it('keeps the full list and signs the filtered link for the acting buyer without loading RFQs', async () => {
    mockToken.current = tokenFor(['PROCUREMENT_USER']);
    const session = (await currentSession())!;
    const { container } = await renderHome();
    const links = container.querySelectorAll<HTMLAnchorElement>(buyerLinks);
    expect(Array.from(links, link => link.getAttribute('href'))).toEqual([
      pageHref(session, AGGREGATIONS, { view: 'buyer' }),
      pageHref(session, AGGREGATIONS, { view: 'buyer', status: 'EVALUATED' }),
    ]);
    expect(links[1]!.textContent).toContain('استعلام‌های ارزیابی‌شده');
    expect(links[1]!.outerHTML).not.toContain(session.organizationId);
    const params = Object.fromEntries(new URL(links[1]!.href).searchParams);
    expect(params.ctx).toBeTruthy();
    mockToken.organizationId = 'ORG-B';
    mockToken.current = tokens.actingAccessToken('ORG-B', ['PROCUREMENT_USER']);
    expect(await pageParamsWithContext((await currentSession())!, params)).toEqual({
      kind: 'rejected', params: {},
    });
    expect(callGateway).not.toHaveBeenCalled();
  });

  it.each([['SUPPLIER'], ['SUPPLIER', 'PROCUREMENT_USER'], ['AUDITOR', 'PROCUREMENT_USER']])(
    'withholds both buyer links for %s despite stale identity roles',
    async (...roles) => {
      mockToken.current = tokenFor(roles);
      expect((await renderHome()).container.querySelector(buyerLinks)).toBeNull();
    },
  );

  it('withholds both buyer links when RFQ is disabled', async () => {
    mockRfqEnabled = false;
    mockToken.current = tokenFor(['PROCUREMENT_USER']);
    expect((await renderHome()).container.querySelector(buyerLinks)).toBeNull();
  });
});

describe('completed-purchase rewards shortcut', () => {
  const actor = { rasta_uid: 'USR-sample-reader' };
  const selector = '[aria-labelledby="home-shortcuts"] a[href^="/rewards"]';
  const evaluations = `${selector}[href$="#outstanding-purchases"]`;
  const purchaseDetail = `${selector}[href*="detail="]`;
  const purchaseQuery = 'triggerEvent=ORDER_COMPLETED&includeReservedPoints=true';
  const historyPath = `/v1/rewards/me?${purchaseQuery}`;
  const probePath = `/v1/rewards/me?limit=1&${purchaseQuery}`;
  const discrepancies = `${selector}[href*="discrepancy=points"]`;
  const discrepancyFilter = { history: 'purchases', discrepancy: 'points' };
  const discrepancyPath = `${probePath}&discrepancy=points`;
  const shortfalls = `${selector}[href*="discrepancy=shortfall"]`;
  const shortfallFilter = { history: 'purchases', discrepancy: 'shortfall' };
  const shortfallPath = `${probePath}&discrepancy=shortfall`;
  const shortfallHistoryPath = `${historyPath}&discrepancy=shortfall`;
  const outsideEvaluation = `${selector}[href*="discrepancy=evaluation"]`;
  const evaluationFilter = { history: 'purchases', discrepancy: 'evaluation' };
  const evaluationPath = `${probePath}&discrepancy=evaluation`;
  const filteredHistoryPath = `${historyPath}&discrepancy=evaluation`;
  const gateway = jest.mocked(callGateway);
  const purchase = {
    organizationId: 'ORG-DEH-0001', userId: actor.rasta_uid, triggerEvent: 'ORDER_COMPLETED',
  };
  const pending = {
    ...purchase, outcome: 'EVALUATED', evaluatedAt: '2026-12-01T10:00:00.000Z',
    outstandingRuleCount: 3, matchedGrantId: null,
  };
  const empty = {
    balance: null, rewards: [],
    purchaseSummary: { ...purchase, grossPoints: 0, orderCount: 0, byRule: [] },
  };
  const grant = {
    ...purchase, id: 'RWD_' + '1'.repeat(26), sourceReference: 'private-order',
    ruleId: 'private-rule', points: 1234, grantedAt: '2026-12-01T11:00:00.000Z',
  };
  const posted = {
    balance: { organizationId: purchase.organizationId, userId: purchase.userId, totalPoints: grant.points },
    rewards: [grant],
    purchaseSummary: {
      ...purchase, grossPoints: grant.points, orderCount: 1,
      byRule: [{ ruleGrantId: grant.id, grossPoints: grant.points, grantCount: 1 }],
    },
  };
  const matched = { ...pending, matchedGrantId: grant.id };
  function answerPurchases(
    outstandingPurchases: unknown[],
    { history = empty, points = empty, shortfall = empty, evaluation = empty, nextOutstandingCursor }: {
      history?: typeof empty | typeof posted;
      points?: unknown;
      shortfall?: unknown;
      evaluation?: unknown;
      nextOutstandingCursor?: string;
    } = {},
  ): void {
    gateway.mockImplementation(async ({ path }) => {
      if (path === buyerReceiptsPath) return emptyOrders;
      const data = path === discrepancyPath ? points
        : path === shortfallPath || path === shortfallHistoryPath ? shortfall
        : path === evaluationPath || path === filteredHistoryPath ? evaluation
        : { ...history, outstandingPurchases, ...(nextOutstandingCursor && { nextOutstandingCursor }) };
      if (data instanceof GatewayRequestError) throw data;
      return { data, correlationId: 'sample-history' };
    });
  }

  // The server uses URLSearchParams.size to include the purchase filter. jsdom lacks it.
  const domSearchParams = globalThis.URLSearchParams;
  beforeAll(() => {
    Object.assign(globalThis, { URLSearchParams: ServerSearchParams });
  });
  afterAll(() => {
    globalThis.URLSearchParams = domSearchParams;
  });
  beforeEach(() => {
    mockRewardsEnabled = true;
    user = makeUser();
    gateway.mockReset();
    jest.mocked(credentialFetch).mockClear();
  });
  afterEach(() => {
    mockRewardsEnabled = false;
    expect(credentialFetch).not.toHaveBeenCalled();
  });

  it('links straight to personal purchase history without displacing buying or RFQ links', async () => {
    mockToken.current = tokenFor(['ORGANIZATION_ADMIN', 'PROCUREMENT_USER'], actor);
    answerPurchases([pending], { points: posted, shortfall: posted, evaluation: posted });
    const session = (await currentSession())!;
    const rfqs = pageHref(session, AGGREGATIONS, { view: 'buyer' });
    mockNavigation.push(
      { href: '/marketplace', label: 'بازار' },
      { href: '/orders', label: 'سفارش‌ها' },
      { href: '/procurement/demands', label: 'نیازهای تدارکات' },
      { href: AGGREGATIONS, label: 'تجمیع نیازهای خرید' },
      { destination: BUYER_RFQS, href: rfqs, label: 'استعلام‌های خرید' },
      { href: '/suppliers', label: 'تأمین‌کنندگان' },
    );
    const { container } = await renderHome();
    const links = container.querySelectorAll('[aria-labelledby="home-shortcuts"] a');
    const history = pageHref(session, '/rewards#recent-grants', { history: 'purchases' });
    expect(Array.from(links, link => link.getAttribute('href'))).toEqual([
      '/marketplace',
      '/orders',
      expect.stringMatching(/^\/orders\?role=BUYER&status=AWAITING_RECEIPT_CONFIRMATION&ctx=/),
      '/procurement/demands',
      AGGREGATIONS,
      rfqs,
      pageHref(session, AGGREGATIONS, { view: 'buyer', status: 'EVALUATED' }),
      history,
      pageHref(session, '/rewards#outstanding-purchases', { history: 'purchases' }),
      pageHref(session, '/rewards', discrepancyFilter),
      pageHref(session, '/rewards', shortfallFilter),
      pageHref(session, '/rewards', evaluationFilter),
      '/suppliers',
    ]);
    const shortcut = container.querySelector(selector)!;
    expect(shortcut.getAttribute('aria-label')).toBe('پاداش خریدهای تکمیل‌شده');
    expect(shortcut.outerHTML).not.toMatch(/ORG-DEH|USR-sample-reader|USR_1/);
    const difference = container.querySelector(discrepancies)!;
    expect(difference.getAttribute('aria-label')).toBe('خریدهای دارای مغایرت امتیاز');
    expect(difference.textContent).toContain('امتیاز ثبت‌شده');
    expect(difference.textContent).not.toMatch(/[0-9۰-۹]/);
    expect(container.innerHTML).not.toContain(grant.id);
    expect(container.innerHTML).not.toMatch(/private-order|private-rule|۱٬۲۳۴/);
  });

  it('opens the matching purchase history from a positive shortfall probe without exposing amounts', async () => {
    mockToken.current = tokenFor(['OPERATOR'], actor);
    answerPurchases([], { points: new GatewayRequestError(503, 'sample-unavailable'), shortfall: posted });
    const home = await renderHome();
    expect(home.container.querySelector(discrepancies)).toBeNull();
    const link = home.container.querySelector<HTMLAnchorElement>(shortfalls)!;
    expect(link.getAttribute('aria-label')).toBe('خریدهای دارای کسری امتیاز');
    expect(link.textContent).toContain('کمتر از مقدار رزروشده');
    expect(link.textContent).not.toMatch(/[0-9۰-۹]/);
    expect(link.getAttribute('href')).toBe(pageHref((await currentSession())!, '/rewards', shortfallFilter));
    expect(home.container.innerHTML).not.toMatch(/RWD_|private-order|private-rule|USR-sample-reader|۱٬۲۳۴/);
    const params = Object.fromEntries(new URL(link.href).searchParams);
    home.unmount();
    const page = await RewardsPage({ searchParams: Promise.resolve(params) });
    const { children } = page.props as { children: React.ReactNode };
    const history = render(<>{children}</>);
    expect(history.container.textContent).toContain('حذف فیلتر کسری امتیاز');
    expect(history.container.textContent).toContain('۱٬۲۳۴');
    expect(gateway.mock.calls.map(([request]) => request.path).filter(path => path.includes('shortfall')))
      .toEqual([shortfallPath, shortfallHistoryPath]);
  });

  it('keeps the general discrepancy link alone for excess-only purchases', async () => {
    mockToken.current = tokenFor(['DRIVER'], actor);
    answerPurchases([], { history: posted, points: posted, shortfall: empty });
    const { container } = await renderHome();
    expect(container.querySelector(discrepancies)).not.toBeNull();
    expect(container.querySelector(shortfalls)).toBeNull();
    expect(container.textContent).not.toContain('کسری امتیاز');
  });

  it.each([empty, new GatewayRequestError(503, 'sample-unavailable')])(
    'opens signed purchase history outside the initial evaluation independently of points %#',
    async points => {
      mockToken.current = tokenFor(['OPERATOR'], actor);
      answerPurchases([], { points, evaluation: posted });
      const home = await renderHome();
      expect(home.container.querySelector(discrepancies)).toBeNull();
      expect(home.container.querySelector(evaluations)).toBeNull();
      const link = home.container.querySelector<HTMLAnchorElement>(outsideEvaluation)!;
      expect(link.getAttribute('aria-label')).toBe('خریدهای دارای پاداش خارج از ارزیابی');
      expect(link.textContent).toContain('قواعد ارزیابی اولیه');
      expect(link.textContent).not.toMatch(/[0-9۰-۹]/);
      expect(link.getAttribute('href')).toBe(pageHref((await currentSession())!, '/rewards', evaluationFilter));
      expect(home.container.innerHTML).not.toContain(grant.id);
      expect(home.container.innerHTML).not.toMatch(/private-order|private-rule/);
      expect(home.container.textContent).not.toMatch(/۱٬۲۳۴|1234/);
      const params = Object.fromEntries(new URL(link.href).searchParams);
      home.unmount();
      const page = await RewardsPage({ searchParams: Promise.resolve(params) });
      const { children } = page.props as { children: React.ReactNode };
      const history = render(<>{children}</>);
      expect(history.container.textContent).toContain('حذف فیلتر پاداش خارج از ارزیابی');
      expect(history.container.textContent).toContain('۱٬۲۳۴');
      expect(gateway.mock.calls.map(([request]) => request.path)).toContain(filteredHistoryPath);
    },
  );

  it('opens the newest outstanding purchase with a linked grant and keeps the full queue', async () => {
    mockToken.current = tokenFor(['DRIVER'], actor);
    const older = { ...grant, id: 'RWD_' + '2'.repeat(26), sourceReference: 'private-older-order' };
    const totalPoints = grant.points + older.points;
    answerPurchases([
      { ...pending, evaluatedAt: '2026-12-01T10:30:00.000Z', evaluationRef: 'a'.repeat(64) },
      matched,
      { ...pending, evaluatedAt: '2026-12-01T09:00:00.000Z', matchedGrantId: older.id },
    ], {
      history: {
        balance: { ...posted.balance, totalPoints },
        rewards: [older, grant],
        purchaseSummary: {
          ...purchase, grossPoints: totalPoints, orderCount: 2,
          byRule: [{ ruleGrantId: older.id, grossPoints: totalPoints, grantCount: 2 }],
        },
      },
    });
    const home = await renderHome();
    expect(home.container.querySelector(evaluations)).not.toBeNull();
    expect(home.container.querySelectorAll(purchaseDetail)).toHaveLength(1);
    const link = home.container.querySelector<HTMLAnchorElement>(purchaseDetail)!;
    expect(link.hash).toBe('#recent-grants');
    expect(home.container.innerHTML).not.toMatch(/RWD_|private-|recheck/);
    expect(home.container.textContent).not.toMatch(/۱٬۲۳۴|1234|۲٬۴۶۸|2468/);
    const params = Object.fromEntries(new URL(link.href).searchParams);
    expect(params).toEqual({ history: 'purchases', detail: expect.any(String), ctx: expect.any(String) });
    home.unmount();

    gateway.mockResolvedValueOnce({
      data: {
        organizationId: purchase.organizationId, userId: purchase.userId, totalPoints,
        grossPoints: grant.points, outstandingRuleCount: matched.outstandingRuleCount,
        grants: [{ ...purchase, id: grant.id, points: grant.points, grantedAt: grant.grantedAt }],
      },
      correlationId: 'sample-detail',
    });
    const page = await RewardsPage({ searchParams: Promise.resolve(params) });
    const { children } = page.props as { children: React.ReactNode };
    const detail = render(<>{children}</>);
    expect(gateway.mock.calls.map(([request]) => request.path)).toContain(
      `/v1/rewards/me/purchase?grantId=${grant.id}&includeReservedPoints=true`,
    );
    expect(detail.container.textContent).toContain('جمع ناخالص امتیازهای این خرید');
    expect(detail.container.textContent).toContain('۱٬۲۳۴');
  });

  it('signals a paged result without disclosing references, counting rules or promising points', async () => {
    mockToken.current = tokenFor(['DRIVER'], actor);
    const rows = Array.from({ length: 5 }, (_, i) => ({
      ...pending, evaluationRef: String(i + 1).repeat(64),
    }));
    const cursor = Buffer.from(pending.evaluatedAt).toString('base64url') + rows[4]?.evaluationRef;
    answerPurchases(rows, { nextOutstandingCursor: cursor });
    const { container } = await renderHome();
    const link = container.querySelector(evaluations)!;
    expect(container.querySelector(purchaseDetail)).toBeNull();
    expect(link.getAttribute('aria-label')).toBe('ارزیابی‌های خرید با امتیاز ثبت‌نشده');
    expect(link.textContent).toContain('دریافت امتیاز قطعی نیست');
    expect(link.textContent).not.toMatch(/[0-9۰-۹]/);
    expect(link.getAttribute('href')).toBe(
      pageHref((await currentSession())!, '/rewards#outstanding-purchases', { history: 'purchases' }),
    );
    expect(container.innerHTML).not.toContain(cursor);
    for (const row of rows) expect(container.innerHTML).not.toContain(row.evaluationRef);
    expect(link.outerHTML).not.toMatch(/ORG-DEH|USR-sample-reader|USR_1|2026-12|recheck/);
    expect(container.querySelector(discrepancies)).toBeNull();
    expect(gateway.mock.calls.map(([request]) => [request.method ?? 'GET', request.path]))
      .toEqual([
        ['GET', historyPath], ['GET', discrepancyPath], ['GET', shortfallPath], ['GET', evaluationPath],
      ]);
  });

  it.each([
    { ...posted, rewards: [] },
    { ...posted, rewards: [{ ...grant, userId: 'USR-sample-other' }] },
    { ...posted, rewards: [{ ...grant, organizationId: 'ORG-DEH-0002' }] },
    { ...posted, rewards: [{ ...grant, triggerEvent: 'USAGE_RECORDED' }] },
    { ...posted, outstandingPurchases: [pending] },
    new GatewayRequestError(403, 'sample-forbidden'),
    new GatewayRequestError(503, 'sample-unavailable'),
  ])('keeps evaluations but hides invalid or unavailable discrepancy evidence %#', async filtered => {
    mockToken.current = tokenFor(['OPERATOR'], actor);
    answerPurchases([pending], { points: filtered, shortfall: filtered, evaluation: filtered });
    const { container } = await renderHome();
    expect(gateway).toHaveBeenCalledTimes(4);
    expect(container.querySelector(evaluations)).not.toBeNull();
    expect(container.querySelector(discrepancies)).toBeNull();
    expect(container.querySelector(shortfalls)).toBeNull();
    expect(container.querySelector(outsideEvaluation)).toBeNull();
    expect(container.innerHTML).not.toMatch(/ORG-DEH-0002|USR-sample-other|private-order|private-rule/);
  });

  it('does not infer discrepancies from ordinary posted grants', async () => {
    mockToken.current = tokenFor(['OPERATOR'], actor);
    gateway.mockResolvedValueOnce({ data: posted, correlationId: 'sample-history' })
      .mockResolvedValue({ data: empty, correlationId: 'sample-filter' });
    const { container } = await renderHome();
    expect(container.querySelector(discrepancies)).toBeNull();
    expect(container.querySelector(outsideEvaluation)).toBeNull();
  });

  it('links to verified discrepancies even when the outstanding read fails', async () => {
    mockToken.current = tokenFor(['OPERATOR'], actor);
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'sample-unavailable'))
      .mockResolvedValueOnce({ data: posted, correlationId: 'sample-filter' })
      .mockResolvedValue({ data: empty, correlationId: 'sample-empty' });
    const { container } = await renderHome();
    expect(container.querySelector(evaluations)).toBeNull();
    expect(container.querySelector(outsideEvaluation)).toBeNull();
    expect(container.querySelector(discrepancies)?.getAttribute('href')).toBe(
      pageHref((await currentSession())!, '/rewards', discrepancyFilter),
    );
  });

  it.each([403, 503])('retains only the history shortcut when rewards return %i', async status => {
    mockToken.current = tokenFor(['OPERATOR'], actor);
    gateway.mockRejectedValue(new GatewayRequestError(status, 'sample-unavailable'));
    const { container } = await renderHome();
    expect(gateway).toHaveBeenCalledTimes(4);
    expect(container.querySelectorAll(selector)).toHaveLength(1);
    expect(container.querySelector(selector)?.getAttribute('href')).toMatch(/#recent-grants$/);
    expect(container.querySelector(evaluations)).toBeNull();
  });

  it.each([{ organizationId: 'ORG-DEH-0002' }, { userId: 'USR-sample-other' }])(
    'withholds the entire signal for mixed ownership %#', async mismatch => {
      mockToken.current = tokenFor(['OPERATOR'], actor);
      answerPurchases([matched, { ...pending, ...mismatch }], { history: posted });
      const { container } = await renderHome();
      expect(gateway).toHaveBeenCalledTimes(4);
      expect(container.querySelector(evaluations)).toBeNull();
      expect(container.querySelector(purchaseDetail)).toBeNull();
      expect(container.innerHTML).not.toMatch(/ORG-DEH-0002|USR-sample-other/);
    },
  );

  it.each(['OPERATOR', 'FLEET_MANAGER', 'UNION_ADMIN'])(
    'offers %s only personal history when no evaluations are outstanding',
    async (role) => {
      mockToken.current = tokenFor([role], actor);
      answerPurchases([]);
      const { container } = await renderHome();
      expect(gateway).toHaveBeenCalledTimes(4);
      expect(container.querySelector(shortfalls)).toBeNull();
      expect(container.querySelectorAll(selector)).toHaveLength(1);
      expect(container.querySelector(selector)?.getAttribute('href')).toMatch(/#recent-grants$/);
      expect(container.querySelector(evaluations)).toBeNull();
    },
  );

  it('recognizes a realm administrator acting in an organization', async () => {
    mockToken.current = tokenFor(['SUPPLIER'], { ...actor, realm_access: { roles: ['SYSTEM_ADMIN'] } });
    answerPurchases([]);
    expect((await renderHome()).container.querySelector(selector)).not.toBeNull();
  });

  it('requires an active organization', async () => {
    mockToken.organizationId = null;
    mockToken.current = tokens.actingAccessToken(null, [], actor);
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('refuses a stale reader role without membership in the pinned organization before probing', async () => {
    mockToken.current = tokenFor(['OPERATOR'], { ...actor, org_ids: ['ORG-DEH-0002'] });
    await expect(renderHome()).rejects.toThrow(UnresolvedSessionOrganization);
    expect(gateway).not.toHaveBeenCalled();
  });

  it('hides the shortcut when rewards are disabled', async () => {
    mockToken.current = tokenFor(['OPERATOR'], actor);
    answerPurchases([matched], { history: posted, shortfall: posted });
    const enabled = await renderHome();
    expect(enabled.container.querySelector(purchaseDetail)).not.toBeNull();
    expect(enabled.container.querySelector(shortfalls)).not.toBeNull();
    enabled.unmount();
    gateway.mockClear();
    mockRewardsEnabled = false;
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    ['PROCUREMENT_USER'], ['SUPPLIER'], ['WORKSHOP'], ['CONTRACTOR'], ['AUDITOR', 'DRIVER'],
  ])('does not grant history to %s even with stale identity roles', async (...roles) => {
    mockToken.current = tokenFor(roles, actor);
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('requires an identified reader', async () => {
    mockToken.current = tokenFor(['OPERATOR']);
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  });

  it('uses the pinned role after a remote switch and rejects the old link after a local switch', async () => {
    mockToken.current = tokens.actingAccessToken('ORG-DEH-0002', [], {
      ...actor,
      org_ids: ['ORG-DEH-0001', 'ORG-DEH-0002'],
      org_roles: ['ORG-DEH-0001:DRIVER', 'ORG-DEH-0002:SUPPLIER'],
    });
    answerPurchases([matched], { history: posted, points: posted, shortfall: posted, evaluation: posted });
    const first = await renderHome();
    const detail = first.container.querySelector<HTMLAnchorElement>(purchaseDetail)!;
    const detailParams = Object.fromEntries(new URL(detail.href).searchParams);
    const link = first.container.querySelector<HTMLAnchorElement>(evaluations)!;
    const params = Object.fromEntries(new URL(link.href).searchParams);
    const difference = first.container.querySelector<HTMLAnchorElement>(discrepancies)!;
    const filterParams = Object.fromEntries(new URL(difference.href).searchParams);
    const shortfall = first.container.querySelector<HTMLAnchorElement>(shortfalls)!;
    const shortfallParams = Object.fromEntries(new URL(shortfall.href).searchParams);
    expect(shortfallParams).toEqual({ ...shortfallFilter, ctx: params.ctx });
    const outside = first.container.querySelector<HTMLAnchorElement>(outsideEvaluation)!;
    const outsideParams = Object.fromEntries(new URL(outside.href).searchParams);
    expect(outsideParams).toEqual({ ...evaluationFilter, ctx: params.ctx });
    expect(filterParams).toEqual({ ...discrepancyFilter, ctx: params.ctx });
    expect(await pageParamsWithContext((await currentSession())!, filterParams)).toEqual({
      kind: 'valid', params: discrepancyFilter,
    });
    expect(await pageParamsWithContext((await currentSession())!, params)).toEqual({
      kind: 'valid', params: { history: 'purchases' },
    });
    first.unmount();
    mockToken.organizationId = 'ORG-DEH-0002';
    user = makeUser();
    expect((await renderHome()).container.querySelector(selector)).toBeNull();
    expect(gateway.mock.calls.map(([request]) => request.credential.organizationId))
      .toEqual(['ORG-DEH-0001', 'ORG-DEH-0001', 'ORG-DEH-0001', 'ORG-DEH-0001']);
    expect(await pageParamsWithContext((await currentSession())!, shortfallParams)).toEqual({
      kind: 'rejected', params: {},
    });
    expect(await pageParamsWithContext((await currentSession())!, detailParams)).toEqual({
      kind: 'rejected', params: {},
    });
    expect(await pageParamsWithContext((await currentSession())!, outsideParams)).toEqual({
      kind: 'rejected', params: {},
    });
    expect(await pageParamsWithContext((await currentSession())!, filterParams)).toEqual({
      kind: 'rejected', params: {},
    });
    expect(await pageParamsWithContext((await currentSession())!, params)).toEqual({
      kind: 'rejected', params: {},
    });
  });
});
