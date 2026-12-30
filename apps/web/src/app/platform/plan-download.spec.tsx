import { createHash } from 'node:crypto';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { prospectivePortalNavigation } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite } from '@/server/gateway';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { organizationProfile } from '@/test/tenant-identity';

import { checkProvincePlan } from './actions';
import PlatformPage from './page';

jest.mock('@/app/PortalSidebar', () => ({
  PortalSidebar: () => null,
  prospectivePortalNavigation: jest.fn(),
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

it('discards an in-flight approval when the draft is edited, even if the change is undone', async () => {
  const files = await review();
  let resolve!: (session: WebSession) => void;
  current.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const button = screen.getByRole('button', download);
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
});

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
  expect(gateway).not.toHaveBeenCalled();
});
