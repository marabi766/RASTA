/** @jest-environment node */

import { prospectivePortalNavigation } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import {
  fetchProvinceAdministration,
  fetchProvinceSnapshot,
  registrationAgenda,
} from '@/server/province-overview';
import type { WebSession } from '@/server/session';
import { credentialAllowsRequest, credentialHeaders } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';
import { organizationProfile, renderTenantPage } from '@/test/tenant-identity';
import { AppShell } from '@/ui';

import HomePage from '../page';
import PlatformPage from './page';

jest.mock('@/app/PortalSidebar', () => ({
  PortalSidebar: () => null,
  visiblePortalNavigation: jest.fn(() => []),
  prospectivePortalNavigation: jest.fn(() => []),
}));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => {
  const key = jest.requireActual<typeof import('node:crypto')>('node:crypto').randomBytes(32).toString('hex');
  return { webServerEnv: () => ({ API_GATEWAY_URL: 'https://gateway.test', WEB_SESSION_SECRET: key }) };
});
jest.mock('@/server/gateway', () => ({ ...jest.requireActual('@/server/gateway'), callGateway: jest.fn() }));
jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));

const first = organizationProfile('ORG-TEST-A', 'سازمان آزمایشی الف');
const second = organizationProfile('ORG-TEST-B', 'سازمان آزمایشی ب');
const gateway = jest.mocked(callGateway);

const pendingPath = '/v1/registration-requests?status=PENDING&limit=100';
const office = {
  ...first,
  type: 'DEHYARI',
  metadata: { provinceId: 'test', directoryCounty: 'شهرستان نمونه، بخش مرکزی', approvedGrade: 3 },
};
const company = { ...second, type: 'COMPANY' };
const directory = Array.from({ length: 100 }, (_, i) => ({ ...company, id: 'ORG-TEST-' + i }));

function page(items: unknown[], nextCursor: string | null = null) {
  return { correlationId: 'test-page', data: { items, hasMore: nextCursor !== null, nextCursor } };
}

beforeEach(() => {
  gateway.mockReset();
  jest.mocked(prospectivePortalNavigation).mockClear();
});

function session(organizationId: string, realmRoles: string[]): WebSession {
  // A refreshed token can still name A as active while the session is pinned to B.
  const ids = [first.id, second.id];
  return {
    subject: 'test-reader',
    username: 'test-reader',
    organizationId,
    accessToken: actingAccessToken(first.id, [], {
      org_ids: ids,
      org_roles: ids.map((id) => `${id}:ORGANIZATION_ADMIN`),
      realm_access: { roles: realmRoles },
    }),
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    accessTokenExpiresAt: 2000000000,
    issuedAt: 1900000000,
  };
}

it('remounts the platform shell with the pinned organization and its Persian label', async () => {
  const keys = [];
  for (const organization of [first, second]) {
    jest.mocked(currentSession).mockResolvedValue(session(organization.id, ['SYSTEM_ADMIN']));
    gateway.mockClear();
    jest.mocked(prospectivePortalNavigation).mockClear();
    gateway.mockImplementation(async ({ path }) => {
      const correlationId = 'test-platform';
      if (path === '/v1/organizations?limit=100') {
        return page([office, company]);
      }
      if (path === pendingPath) return page([]);
      if (path === '/v1/users/me') {
        return { correlationId, data: { id: 'test-reader', username: 'test-reader', status: 'ACTIVE' } };
      }
      if (path === `/v1/organizations/${organization.id}`) return { correlationId, data: organization };
      throw new Error('Unexpected platform read');
    });

    const shell = await PlatformPage();
    expect(shell.type).toBe(AppShell);
    keys.push(shell.key);
    const { labels, html } = await renderTenantPage(shell);
    expect(labels).toEqual([organization.name]);
    expect(html.includes('پیکربندی استان')).toBe(organization.id === first.id);
    expect(prospectivePortalNavigation).toHaveBeenCalledTimes(organization.id === first.id ? 1 : 0);
    expect(html).toContain('/platform/organizations/' + first.id + '/members');
    expect(html).toContain('href="/work-report"');
    expect(gateway).toHaveBeenCalledWith(
      expect.objectContaining({ path: '/v1/organizations?limit=100' }),
    );
    for (const [{ credential }] of gateway.mock.calls) {
      expect(credentialHeaders(credential)['x-organization-id']).toBe(organization.id);
    }
  }
  expect(keys).toEqual([`organization:${first.id}`, `organization:${second.id}`]);
});

it('refuses an organization admin without a global admin role before any directory read', async () => {
  jest.mocked(currentSession).mockResolvedValue(session(first.id, []));
  await expect(PlatformPage()).rejects.toThrow('NEXT_NOT_FOUND');
  expect(gateway).not.toHaveBeenCalled();
  expect(prospectivePortalNavigation).not.toHaveBeenCalled();
});

it('omits configuration and the platform report for admins acting with the auditor role', async () => {
  jest.mocked(currentSession).mockResolvedValue({
    ...session(first.id, ['SYSTEM_ADMIN']),
    accessToken: actingAccessToken(first.id, ['AUDITOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
  });
  gateway.mockImplementation(async ({ path }) => {
    if (path === '/v1/organizations?limit=100') return page([office]);
    if (path === pendingPath) return page([]);
    if (path === '/v1/organizations/' + first.id) return { correlationId: 'org', data: first };
    if (path === '/v1/users/me') {
      return { correlationId: 'profile', data: { id: 'test-reader', username: 'test-reader', status: 'ACTIVE' } };
    }
    throw new Error('Unexpected read');
  });
  const { html } = await renderTenantPage(await PlatformPage());
  expect(html).not.toContain('href="/work-report"');
  expect(html).not.toContain('پیکربندی استان');
  expect(prospectivePortalNavigation).not.toHaveBeenCalled();
});

it.each([
  { provinceId: 'other', status: 'ACTIVE', complete: true },
  { provinceId: 'TEST', status: 'ACTIVE', complete: true },
  { provinceId: undefined, status: 'ACTIVE', complete: true },
  { provinceId: 'test', status: 'INACTIVE', complete: true },
  { provinceId: 'test', status: 'ACTIVE', complete: false },
])(
  'withholds configuration without verified local scope and identity (%#)',
  async ({ provinceId, status, complete }) => {
    // The token still names the local office. Only the session pin counts.
    jest.mocked(currentSession).mockResolvedValue(session(second.id, ['SYSTEM_ADMIN']));
    const pinned = {
      ...second,
      type: 'DEHYARI',
      metadata: { provinceId, directoryCounty: 'شهرستان دیگر، استان test' },
    };
    gateway.mockImplementation(async ({ path }) => {
      if (path === '/v1/organizations?limit=100') {
        return page([office, pinned], complete ? null : second.id);
      }
      if (path === pendingPath) return page([]);
      if (path === '/v1/organizations/' + second.id) return { correlationId: 'org', data: second };
      if (path === '/v1/users/me') {
        return {
          correlationId: 'profile',
          data: { id: 'test-reader', username: 'test-reader', status },
        };
      }
      throw new Error('Unexpected read');
    });
    const { html } = await renderTenantPage(await PlatformPage());
    expect(html).not.toContain('پیکربندی استان');
    expect(html).not.toContain('سفارش مستقیم قطعات');
    expect(prospectivePortalNavigation).not.toHaveBeenCalled();
  },
);

it('keeps configuration scoped to the original organization across directory reads', async () => {
  const admin = session(second.id, ['SYSTEM_ADMIN']);
  gateway.mockImplementation(async ({ path }) => {
    if (path === '/v1/organizations?limit=100') {
      admin.organizationId = first.id;
      return page([office, company]);
    }
    if (path === pendingPath) return page([]);
    throw new Error('Unexpected read');
  });
  const result = await fetchProvinceAdministration(admin);
  expect(result.board?.total).toBe(2);
  expect(result.canViewConfiguration).toBe(false);
  expect(gateway).toHaveBeenCalledTimes(2);
  for (const [{ credential }] of gateway.mock.calls) {
    expect(credentialHeaders(credential)['x-organization-id']).toBe(second.id);
  }
});

it('withholds deployment configuration when an unpinned token gains an active organization', async () => {
  jest.mocked(currentSession).mockResolvedValue({
    ...session(first.id, ['SYSTEM_ADMIN']),
    organizationId: null,
  });
  gateway.mockImplementation(async ({ path }) => {
    if (path === '/v1/organizations?limit=100') return page([office]);
    if (path === pendingPath) return page([]);
    if (path === '/v1/users/me') {
      return {
        correlationId: 'profile',
        data: { id: 'test-reader', username: 'test-reader', status: 'ACTIVE' },
      };
    }
    throw new Error('Unexpected read');
  });
  const { html } = await renderTenantPage(await PlatformPage());
  expect(html).not.toContain('پیکربندی استان');
});

it('reads the compact board only on an unpinned global admin home', async () => {
  const admin = session(first.id, ['SYSTEM_ADMIN']);
  gateway.mockImplementation(async ({ path }) => {
    if (path === '/v1/users/me') {
      return { correlationId: 'profile', data: { id: 'test-reader', username: 'test-reader', status: 'ACTIVE' } };
    }
    if (path === '/v1/organizations?limit=100') return page([office]);
    if (path === pendingPath) return page([]);
    throw new Error('Unexpected read');
  });
  jest.mocked(currentSession).mockResolvedValue(admin);
  expect((await renderTenantPage(await HomePage())).html).not.toContain('نمای دهیاری‌های استان');
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual(['/v1/users/me']);
  jest.mocked(currentSession).mockResolvedValue({
    ...admin,
    organizationId: null,
    accessToken: actingAccessToken(null, [], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
  });
  const { html } = await renderTenantPage(await HomePage());
  expect(html).toContain('نمای دهیاری‌های استان');
  expect(html).toContain('نمونه');
  expect(html).not.toContain('/members');
  expect(html).not.toContain('پیکربندی استان');
  expect((await renderTenantPage(await PlatformPage())).html).toContain('پیکربندی استان');
});

it('limits both cursor chains to authorized GETs and projects only local aggregates', async () => {
  const other = { ...office, ...second, type: 'DEHYARI',
    metadata: { provinceId: 'other', directoryCounty: 'شهرستان دیگر، استان test' } };
  const requests = Array.from({ length: 101 }, (_, index) => ({
    id: 'REG_' + String(index).padStart(26, '0'), status: 'PENDING',
    requestedOrganizationId: index ? first.id : second.id, fullName: 'private', email: 'private@example.test',
  }));
  gateway.mockResolvedValueOnce(page(directory, 'ORG-TEST-99'))
    .mockResolvedValueOnce(page([office, other]))
    .mockResolvedValueOnce(page(requests.slice(0, 100), 'page_2'))
    .mockResolvedValueOnce(page(requests.slice(100)));
  expect(await fetchProvinceSnapshot(session(second.id, ['SYSTEM_ADMIN']))).toEqual({
    total: 102, pending: 100, offices: [{
      id: first.id, name: first.name, county: 'نمونه', district: 'مرکزی', grade: 3, pending: 100,
    }],
  });
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/organizations?limit=100', '/v1/organizations?limit=100&cursor=ORG-TEST-99',
    pendingPath, pendingPath + '&cursor=page_2',
  ]);
  for (const [{ credential, path }] of gateway.mock.calls) {
    const { pathname, search } = new URL(path, 'https://gateway.test');
    expect(credentialHeaders(credential)['x-organization-id']).toBe(second.id);
    expect(credentialAllowsRequest(credential, 'GET', pathname, search)).toBe(true);
    expect(credentialAllowsRequest(credential, 'POST', pathname, search)).toBe(false);
  }
});

it('does not request identity data for unauthorized users or unrelated offices', async () => {
  expect(await fetchProvinceSnapshot(session(first.id, []))).toBeNull();
  expect(gateway).not.toHaveBeenCalled();
  gateway.mockResolvedValueOnce(page([{ ...office, metadata: { directoryCounty: 'شهرستان نمونه، استان یزد' } }]));
  expect(await fetchProvinceSnapshot(session(first.id, ['SYSTEM_ADMIN']))).toEqual({
    total: 1, offices: [], pending: null,
  });
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('withholds all totals on partial pages, repeated organizations and upstream errors', async () => {
  const admin = session(first.id, ['SYSTEM_ADMIN']);
  gateway.mockResolvedValueOnce(page([office], first.id))
    .mockResolvedValueOnce(page(directory, 'ORG-TEST-98'))
    .mockResolvedValueOnce(page(directory, 'ORG-TEST-99'))
    .mockResolvedValueOnce(page([directory[0]]))
    .mockRejectedValueOnce(new GatewayRequestError(503, 'test'));
  expect(await fetchProvinceSnapshot(admin)).toBeNull();
  expect(await fetchProvinceSnapshot(admin)).toBeNull();
  expect(await fetchProvinceSnapshot(admin)).toBeNull();
  expect(await fetchProvinceSnapshot(admin)).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(5);
});

it('withholds totals when the directory still has more rows at the page limit', async () => {
  let index = 0;
  gateway.mockImplementation(async () => {
    const prefix = 'ORG-TEST-' + index++ + '-';
    const rows = directory.map((row, i) => ({ ...row, id: prefix + i }));
    return page(rows, prefix + '99');
  });
  expect(await fetchProvinceSnapshot(session(first.id, ['SYSTEM_ADMIN']))).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(50);
});

it('counts all 375 pending registrations without returning applicants or changing membership', async () => {
  gateway.mockResolvedValueOnce(page([office]));
  const requests = Array.from({ length: 375 }, (_, index) => ({
    id: 'REG_' + String(index).padStart(26, '0'), status: 'PENDING', requestedOrganizationId: first.id,
    fullName: 'private applicant', email: 'private@example.test',
  }));
  for (let i = 0; i < requests.length; i += 100) {
    gateway.mockResolvedValueOnce(page(requests.slice(i, i + 100), i === 300 ? null : 'after_' + (i + 100)));
  }
  const snapshot = await fetchProvinceSnapshot(session(first.id, ['SYSTEM_ADMIN']));
  expect(snapshot?.pending).toBe(375);
  expect(snapshot?.offices[0]?.pending).toBe(375);
  expect(JSON.stringify(snapshot)).not.toContain('private');
  expect(gateway.mock.calls.slice(1).map(([request]) => request.path)).toEqual([
    pendingPath, ...[100, 200, 300].map(n => pendingPath + '&cursor=after_' + n),
  ]);
});

it('keeps the matched directory but withholds all pending counts after a failed read', async () => {
  gateway.mockResolvedValueOnce(page([{ ...office, metadata: { directoryCounty: 'شهرستان نمونه، استان test' } }]))
    .mockResolvedValueOnce(page(Array.from({ length: 100 }, (_, index) => ({
      id: 'REG_' + String(index).padStart(26, '0'), status: 'PENDING', requestedOrganizationId: first.id,
    })), 'page_2'))
    .mockRejectedValueOnce(new GatewayRequestError(403, 'test'));
  expect(await fetchProvinceSnapshot(session(first.id, ['SYSTEM_ADMIN']))).toEqual({
    total: 1, pending: null,
    offices: [{ id: first.id, name: first.name, county: 'نمونه', district: '', grade: null, pending: null }],
  });
  expect(gateway.mock.calls.at(-1)?.[0].path).toBe(pendingPath + '&cursor=page_2');
});

it('limits the registration calendar to unpinned realm administrators', async () => {
  expect(await registrationAgenda(session(first.id, ['SYSTEM_ADMIN']))).toBeNull();
  expect(await registrationAgenda({
    ...session(first.id, []), organizationId: null, accessToken: actingAccessToken(null, []),
  })).toBeNull();
  expect(gateway).not.toHaveBeenCalled();
});

it('groups local pending requests into Tehran days with no applicant or organization details', async () => {
  const admin = {
    ...session(first.id, ['SYSTEM_ADMIN']), organizationId: null,
    accessToken: actingAccessToken(null, [], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
  };
  const requests = [
    '2024-03-19T20:29:59Z', '2024-03-19T20:30:00Z', '2024-03-20T08:30:00Z', '2024-03-20T08:40:00Z',
  ].map((createdAt, i) => ({
    createdAt, id: 'REG_' + String(i).padStart(26, '0'), status: 'PENDING',
    fullName: 'private', requestedOrganizationId: i === 3 ? second.id : first.id,
  }));
  gateway.mockResolvedValueOnce(page([office])).mockResolvedValueOnce(page(requests));
  expect(await registrationAgenda(admin)).toEqual([
    { county: 'نمونه', date: '۱۴۰۲/۱۲/۲۹', count: 1 },
    { county: 'نمونه', date: '۱۴۰۳/۰۱/۰۱', count: 2 },
  ]);
  for (const [{ credential, path }] of gateway.mock.calls) {
    const { pathname, search } = new URL(path, 'https://gateway.test');
    expect(credentialHeaders(credential)['x-organization-id']).toBeUndefined();
    expect(credentialAllowsRequest(credential, 'GET', pathname, search)).toBe(true);
    expect(credentialAllowsRequest(credential, 'POST', pathname, search)).toBe(false);
    expect(credentialAllowsRequest(credential, 'GET', '/v1/notifications', '')).toBe(false);
    expect(credentialAllowsRequest(credential, 'GET', '/v1/registration-requests', '?limit=100')).toBe(false);
  }
  gateway.mockResolvedValueOnce(page([office])).mockResolvedValueOnce(page([
    requests[0], { ...requests[1], createdAt: undefined },
  ]));
  expect(await registrationAgenda(admin)).toBeNull();
});
