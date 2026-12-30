import { createHash } from 'node:crypto';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { prospectivePortalNavigation, visiblePortalNavigation } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite } from '@/server/gateway';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { organizationProfile } from '@/test/tenant-identity';

import { checkProvincePlan, openProvinceDestination } from './actions';
import PlatformPage from './page';

jest.mock('@/app/PortalSidebar', () => ({
  PortalSidebar: () => null,
  prospectivePortalNavigation: jest.fn(),
  visiblePortalNavigation: jest.fn(),
}));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => {
  const key = jest.requireActual<typeof import('node:crypto')>('node:crypto').randomBytes(32);
  return {
    webServerEnv: () => ({
      API_GATEWAY_URL: 'https://gateway.test',
      WEB_SESSION_SECRET: key.toString('hex'),
    }),
  };
});
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));

const profile = {
  provinceId: 'private-test-deployment',
  modules: ['inventory', 'parts', 'procurement', 'rfq'],
};
const gateway = jest.mocked(callGateway);
const current = jest.mocked(currentSession);
const download = { name: 'دریافت فایل طرح', exact: true };
const insurance = { name: 'بیمه', exact: true };
const supplier = { name: 'باز کردن تأمین‌کنندگان در زبانهٔ جدید', exact: true };

function session(
  organizationId = 'ORG-TEST-A',
  roles = ['SYSTEM_ADMIN'],
  subject = 'test-reader',
): WebSession {
  return {
    subject,
    username: 'test-reader',
    organizationId,
    accessToken: actingAccessToken(organizationId, ['ORGANIZATION_ADMIN'], {
      sub: subject,
      realm_access: { roles },
    }),
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    accessTokenExpiresAt: 2000000000,
    issuedAt: 1900000000,
  };
}

function directory(provinceId = profile.provinceId, id = 'test-reader', status = 'ACTIVE'): void {
  gateway.mockImplementation(async ({ path }) => {
    const correlationId = 'test-page';
    if (path === '/v1/users/me')
      return { correlationId, data: { id, username: 'test-reader', status } };
    const items =
      path === '/v1/organizations?limit=100'
        ? ['ORG-TEST-A', 'ORG-TEST-B'].map((key) => ({
            ...organizationProfile(key, 'سازمان آزمایشی'),
            type: 'COMPANY',
            metadata: { provinceId },
          }))
        : [];
    return { correlationId, data: { items, hasMore: false, nextCursor: null } };
  });
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test',
    RASTA_PROVINCE_PROFILE: JSON.stringify(profile),
  });
  current.mockResolvedValue(session());
  jest
    .mocked(prospectivePortalNavigation)
    .mockReturnValue([{ label: 'سفارش‌ها', href: '/orders' }]);
  jest.mocked(visiblePortalNavigation).mockReturnValue([{ label: 'سفارش‌ها', href: '/orders' }]);
  directory();
});

afterEach(() => {
  jest.restoreAllMocks();
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

async function review(): Promise<HTMLAnchorElement[]> {
  const files: HTMLAnchorElement[] = [];
  jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    files.push(this);
  });
  render(await PlatformPage());
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  fireEvent.click(screen.getByRole('checkbox', insurance));
  expect(screen.queryByRole('link', download)).toBeNull();
  expect(screen.getByRole('button', download)).toBeEnabled();
  current.mockClear();
  gateway.mockClear();
  return files;
}

function usePortalMenus(): void {
  process.env.WEB_HAS_DISCOVERY_PAGES = 'true';
  const menus = jest.requireActual<typeof import('@/app/PortalSidebar')>('@/app/PortalSidebar');
  jest.mocked(prospectivePortalNavigation).mockImplementation(menus.prospectivePortalNavigation);
  jest.mocked(visiblePortalNavigation).mockImplementation(menus.visiblePortalNavigation);
}

async function requestDownload(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', download));
  });
}

function expectReviewReads(): void {
  const paths = gateway.mock.calls.map(([{ path, method = 'GET', ...options }]) => {
    expect(method).toBe('GET');
    expect(Object.keys(options).sort()).toEqual(['baseUrl', 'credential']);
    return path;
  });
  expect(paths.sort()).toEqual(['/v1/organizations?limit=100', '/v1/users/me']);
}

it('opens a retained supplier page with a fresh check and keeps the reviewed draft intact', async () => {
  usePortalMenus();
  const links = await review();
  expect(screen.getByRole('group', { name: 'گزینه‌های فعلی که در طرح می‌مانند' })).toHaveAttribute(
    'dir',
    'rtl',
  );
  const parts = screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' });
  expect(screen.getByRole('button', { name: /باز کردن سفارش‌ها/ })).toBeEnabled();
  // The platform role cannot use private discovery views, even in an enabled profile.
  expect(
    screen.queryAllByRole('button', {
      name: /باز کردن (تجمیع نیازهای خرید|استعلام‌های خرید|دعوت‌نامه‌های استعلام قیمت)/,
    }),
  ).toHaveLength(0);
  fireEvent.click(parts);
  expect(screen.queryByRole('button', { name: /باز کردن سفارش‌ها/ })).toBeNull();
  expect(document.body.innerHTML).not.toContain('/suppliers');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', supplier));
  });
  expectReviewReads();
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAttribute('href', '/suppliers');
  expect(links[0]).toHaveAttribute('target', '_blank');
  expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
  expect(parts).not.toBeChecked();
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  await requestDownload();
  expect(decodeURIComponent(links[1]?.href ?? '')).toContain(
    '"modules":["insurance","inventory","procurement","rfq"]',
  );
});

it.each([
  ['administrator role change', () => current.mockResolvedValue(session(undefined, []))],
  [
    'acting role restricted to auditor',
    () =>
      current.mockResolvedValue({
        ...session(),
        accessToken: actingAccessToken('ORG-TEST-A', ['AUDITOR'], {
          sub: 'test-reader',
          realm_access: { roles: ['SYSTEM_ADMIN'] },
        }),
      }),
  ],
  ['acting organization change', () => current.mockResolvedValue(session('ORG-TEST-B'))],
  ['CSRF rotation', () => current.mockResolvedValue({ ...session(), csrfToken: 'test-new' })],
  ['live menu revocation', () => jest.mocked(visiblePortalNavigation).mockReturnValue([])],
  ['directory failure', () => gateway.mockRejectedValue(new Error('private-test-failure'))],
])('refuses a retained destination after %s and keeps the draft for review', async (_, change) => {
  usePortalMenus();
  const links = await review();
  change();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', supplier));
  });
  expect(links).toHaveLength(0);
  expect(screen.getByRole('button', { name: 'بارگذاری دوبارهٔ صفحه' })).toBeVisible();
  expect(screen.queryByRole('button', supplier)).toBeNull();
  expect(screen.queryByRole('button', download)).toBeNull();
  expect(screen.getByRole('checkbox', insurance)).toBeChecked();
  expect(document.body.innerHTML).not.toMatch(/private-test|test-new|\/suppliers/);
});

it('shows a planned-only destination in the preview without making it available', async () => {
  const future = { label: 'پاداش خریدهای تکمیل‌شده', href: '/rewards' };
  jest.mocked(prospectivePortalNavigation).mockReturnValue([future]);
  jest.mocked(visiblePortalNavigation).mockReturnValue([future]);
  const links = await review();
  fireEvent.click(screen.getByRole('checkbox', { name: 'پاداش‌ها' }));
  expect(screen.getByRole('group', { name: 'اثر بر فهرست فعلی شما' })).toHaveTextContent(
    future.label,
  );
  expect(screen.queryByRole('button', { name: /باز کردن پاداش/ })).toBeNull();
  expect(links).toHaveLength(0);
});

it('uses only the freshly authorized discovery view and context', async () => {
  const label = 'استعلام‌های خرید';
  const buyer = { label, href: '/procurement/discovery?view=buyer&ctx=first' };
  const other = { label, href: '/procurement/discovery?view=supplier&ctx=other' };
  jest.mocked(prospectivePortalNavigation).mockReturnValue([buyer]);
  jest.mocked(visiblePortalNavigation).mockReturnValue([buyer, other]);
  const links = await review();
  const currentHref = '/procurement/discovery?view=buyer&ctx=fresh';
  jest.mocked(visiblePortalNavigation).mockReturnValue([{ label, href: currentHref }, other]);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /باز کردن استعلام‌های خرید/ }));
  });
  expect(links).toHaveLength(1);
  expect(links[0]).toHaveAttribute('href', currentHref);
  expect(document.body.innerHTML).not.toMatch(/ctx=|view=/);
});

it.each(['//suppliers', '/suppliers/unregistered', 'https://untrusted.test/suppliers'])(
  'never offers an unregistered destination %s',
  async (href) => {
    const entry = { label: 'تأمین‌کنندگان', href };
    jest.mocked(prospectivePortalNavigation).mockReturnValue([entry]);
    jest.mocked(visiblePortalNavigation).mockReturnValue([entry]);
    await review();
    expect(screen.queryByRole('button', supplier)).toBeNull();
    expect(document.body.innerHTML).not.toContain(href);
  },
);

it('rechecks every click and preserves the exact canonical file across equivalent settings', async () => {
  const files = await review();
  await requestDownload();
  expectReviewReads();
  gateway.mockClear();
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
    ...profile,
    modules: [...profile.modules].reverse(),
  });
  await requestDownload();
  expectReviewReads();
  const source = createHash('sha256')
    .update(JSON.stringify([profile.provinceId, profile.modules]))
    .digest('hex');
  expect(files).toHaveLength(2);
  for (const file of files) {
    expect(file.download).toBe('rasta-province-change.json');
    expect(decodeURIComponent(file.href)).toBe(
      'data:application/json;charset=utf-8,' +
        JSON.stringify({
          format: 'province-change-v1',
          source,
          modules: ['insurance', ...profile.modules],
        }),
    );
  }
  current.mockResolvedValue(null);
  await requestDownload();
  expect(files).toHaveLength(2);
  expect(screen.queryByRole('button', download)).toBeNull();
});

async function expectRefusedDownload(files: HTMLAnchorElement[]): Promise<void> {
  await requestDownload();
  expect(files).toHaveLength(0);
  expect(screen.getByRole('button', { name: 'بارگذاری دوبارهٔ صفحه' })).toBeVisible();
  expect(document.body.textContent).not.toMatch(/private-test|other-test|test-other|test-new/);
  fireEvent.click(screen.getByRole('checkbox', insurance));
  fireEvent.click(screen.getByRole('checkbox', insurance));
  expect(screen.queryByRole('button', download)).toBeNull();
}

it('refuses a stale CSRF token before either directory read', async () => {
  const files = await review();
  current.mockResolvedValue({ ...session(), csrfToken: 'test-new' });
  await expectRefusedDownload(files);
  expect(current).toHaveBeenCalledTimes(1);
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses the old review after an acting organization change with valid CSRF', async () => {
  const files = await review();
  current.mockResolvedValue(session('ORG-TEST-B'));
  await expectRefusedDownload(files);
  expectReviewReads();
});

it.each<[string, () => void]>([
  [
    'another province',
    () => {
      process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
        ...profile,
        provinceId: 'other-test-deployment',
      });
    },
  ],
  [
    'changed modules',
    () => {
      process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ ...profile, modules: ['parts'] });
    },
  ],
  [
    'changed installation companions',
    () => {
      process.env.RASTA_INSTALLED_OPERATIONS_FOR = profile.provinceId;
    },
  ],
  [
    'invalid settings',
    () => {
      process.env.RASTA_PROVINCE_PROFILE = 'private-test-invalid';
    },
  ],
  ['revoked administrator', () => current.mockResolvedValue(session(undefined, []))],
  [
    'read-only auditor',
    () =>
      current.mockResolvedValue({
        ...session(),
        accessToken: actingAccessToken('ORG-TEST-A', ['AUDITOR'], {
          realm_access: { roles: ['SYSTEM_ADMIN'] },
        }),
      }),
  ],
  ['different login', () => current.mockResolvedValue(session(undefined, undefined, 'test-other'))],
  ['changed identity', () => directory(undefined, 'test-other')],
  ['inactive identity', () => directory(undefined, undefined, 'SUSPENDED')],
  ['moved organization', () => directory('other-test-deployment')],
  ['revoked navigation', () => jest.mocked(prospectivePortalNavigation).mockReturnValue([])],
  ['unavailable directory', () => gateway.mockRejectedValue(new Error('private-test-failure'))],
  ['unavailable session', () => current.mockRejectedValue(new Error('private-test-failure'))],
])('requires a new review after %s without disclosing settings', async (_, change) => {
  const files = await review();
  change();
  await expectRefusedDownload(files);
});

it.each([download, { name: 'باز کردن سفارش‌ها در زبانهٔ جدید', exact: true }])(
  'discards an in-flight $name approval when the draft is edited, even if the change is undone',
  async (action) => {
    const files = await review();
    let resolve!: (session: WebSession) => void;
    current.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const button = screen.getByRole('button', action);
    current.mockClear();
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(current).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('checkbox', insurance));
    fireEvent.click(screen.getByRole('checkbox', insurance));
    await act(async () => {
      resolve(session());
    });
    expect(files).toHaveLength(0);
    await requestDownload();
    expect(files).toHaveLength(1);
  },
);

it('rejects forged CSRF, unknown fields and malformed review keys before directory access', async () => {
  gateway.mockClear();
  const input = { reviewKey: 'a'.repeat(64), csrfToken: session().csrfToken };
  for (const payload of [
    null,
    { ...input, csrfToken: 'test-other' },
    { ...input, modules: [] },
    { ...input, reviewKey: 'x' },
  ]) {
    expect(await checkProvincePlan(payload)).toBe(false);
  }
  for (const payload of [
    { ...input, entryKey: '//untrusted.test' },
    { ...input, entryKey: input.reviewKey, href: '/orders' },
    { ...input, entryKey: input.reviewKey, modules: [] },
    { ...input, entryKey: input.reviewKey, csrfToken: 'test-other' },
  ]) {
    expect(await openProvinceDestination(payload)).toBeNull();
  }
  expect(gateway).not.toHaveBeenCalled();
});
