/** @jest-environment node */

import { currentSession } from '@/server/current-session';
import { callGateway } from '@/server/gateway';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';
import { organizationProfile, renderTenantPage } from '@/test/tenant-identity';
import { AppShell } from '@/ui';

import PlatformPage from './page';

jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({ webServerEnv: () => ({ API_GATEWAY_URL: 'https://gateway.test' }) }));
jest.mock('@/server/gateway', () => ({ callGateway: jest.fn() }));
jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));

const first = organizationProfile('ORG-TEST-A', 'سازمان آزمایشی الف');
const second = organizationProfile('ORG-TEST-B', 'سازمان آزمایشی ب');
const gateway = jest.mocked(callGateway);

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
    gateway.mockImplementation(async ({ path }) => {
      const correlationId = 'test-platform';
      if (path === '/v1/organizations?limit=100') {
        return { correlationId, data: { items: [first, second] } };
      }
      if (path === '/v1/users/me') {
        return { correlationId, data: { id: 'test-reader', username: 'test-reader', status: 'ACTIVE' } };
      }
      if (path === `/v1/organizations/${organization.id}`) return { correlationId, data: organization };
      throw new Error('Unexpected platform read');
    });

    const shell = await PlatformPage();
    expect(shell.type).toBe(AppShell);
    keys.push(shell.key);
    const { labels } = await renderTenantPage(shell);
    expect(labels).toEqual([organization.name]);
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
});
