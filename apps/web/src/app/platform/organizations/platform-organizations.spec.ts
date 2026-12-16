import { organizationIdSchema } from '@rasta/contracts';
import { render, screen } from '@testing-library/react';

import { CONTEXT_PARAM } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { callGateway } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';

import {
  canReadPlatformOrganizations,
  fetchPlatformOrganization,
  fetchPlatformOrganizations,
  platformOrganizationsHref,
  readPlatformOrganizationFilters,
} from '@/server/platform-organizations';
import PlatformOrganizationsPage from './page';

const mockGatewayUrl = 'https://example.test';
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: mockGatewayUrl,
    WEB_SESSION_SECRET: 'test-only-platform-organizations-context',
  }),
}));
jest.mock('@/server/gateway', () => ({ ...jest.requireActual('@/server/gateway'), callGateway: jest.fn() }));

const gateway = jest.mocked(callGateway);
const firstId = organizationIdSchema.parse('ORG-TEST-A');
const secondId = organizationIdSchema.parse('ORG-TEST-B');

function session(organizationId: string | null, platform: boolean): WebSession {
  return {
    subject: 'USR_ORG_TEST',
    username: 'organization-reader',
    organizationId,
    accessToken: actingAccessToken(organizationId, ['SYSTEM_ADMIN'], {
      realm_access: { roles: platform ? ['SYSTEM_ADMIN'] : [] },
    }),
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    accessTokenExpiresAt: 2000000000,
    issuedAt: 1900000000,
  };
}

function row(id = firstId, path: string | null = null) {
  return {
    id,
    name: 'سازمان الف',
    shortName: null,
    parentId: null,
    path,
    depth: 0,
    type: 'DEHYARI',
    status: 'ACTIVE',
    metadata: { ignored: true },
    contacts: [{ ignored: true }],
  };
}

beforeEach(() => gateway.mockReset());

const listQuery = {
  q: 'الف',
  type: 'DEHYARI',
  status: 'ACTIVE',
  parentId: secondId,
  cursor: 'test-cursor',
};

function linkUrl(name: RegExp): URL {
  return new URL(screen.getByRole('link', { name }).getAttribute('href')!, mockGatewayUrl);
}

it('keeps the active context on the GET form, pagination, hierarchy and detail links', async () => {
  const active = session(secondId, true);
  const tag = { [CONTEXT_PARAM]: pageContext(active) };
  jest.mocked(currentSession).mockResolvedValueOnce(active);
  gateway.mockResolvedValueOnce({
    correlationId: 'test-list',
    data: { items: [row()], nextCursor: 'test-next', hasMore: true },
  }).mockResolvedValueOnce({ correlationId: 'test-detail', data: row(firstId, 'org_test_a') });
  render(await PlatformOrganizationsPage({
    searchParams: Promise.resolve({ ...listQuery, organization: firstId, ...tag }),
  }));

  expect(gateway).toHaveBeenCalledTimes(2);
  const list = new URL(gateway.mock.calls[0]![0].path, mockGatewayUrl);
  expect(Object.fromEntries(list.searchParams)).toEqual({ ...listQuery, limit: '25' });
  expect(gateway.mock.calls[1]![0].path).toBe('/v1/organizations/' + firstId);
  expect(screen.getByText('org_test_a')).toBeInTheDocument();

  const form = screen.getByRole('searchbox').closest('form')!;
  expect(form.method).toBe('get');
  expect(Object.fromEntries(new FormData(form))).toEqual({
    ...tag, q: listQuery.q, type: listQuery.type, status: listQuery.status, parentId: secondId,
  });
  const detail = linkUrl(/مسیر سازمان/);
  expect(detail.hash).toBe('#platform-organization-detail');
  expect(Object.fromEntries(detail.searchParams)).toEqual({ ...listQuery, organization: firstId, ...tag });
  expect(Object.fromEntries(linkUrl(/بستن جزئیات/).searchParams)).toEqual({ ...listQuery, ...tag });
  expect(Object.fromEntries(linkUrl(/صفحهٔ بعد/).searchParams)).toEqual({
    ...listQuery, cursor: 'test-next', ...tag,
  });
  expect(Object.fromEntries(linkUrl(/زیرمجموعه‌ها/).searchParams)).toEqual({ parentId: firstId, ...tag });
  expect(Object.fromEntries(linkUrl(/پاک‌کردن فیلترها/).searchParams)).toEqual({ parentId: secondId, ...tag });
});

it.each<[string, string | string[] | undefined]>([
  ['missing', undefined],
  ['foreign', pageContext(session(firstId, true))],
  ['platform-wide', pageContext(session(null, true))],
  ['repeated', [pageContext(session(secondId, true)), pageContext(session(firstId, true))]],
])('discards all query state before reads with %s context', async (_, context) => {
  jest.mocked(currentSession).mockResolvedValueOnce(session(secondId, true));
  gateway.mockResolvedValue({ correlationId: 'test-list', data: { items: [], nextCursor: null, hasMore: false } });
  await PlatformOrganizationsPage({
    searchParams: Promise.resolve({ ...listQuery, organization: firstId, [CONTEXT_PARAM]: context }),
  });
  expect(gateway).toHaveBeenCalledTimes(1);
  const request = gateway.mock.calls[0]![0];
  expect(request.path).toBe('/v1/organizations?limit=25');
  expect(credentialHeaders(request.credential)).toHaveProperty('x-organization-id', secondId);
});

it('requires the global realm role even when a tenant claims a similarly named role', async () => {
  const localAdministrator = session(firstId, false);
  expect(canReadPlatformOrganizations(localAdministrator)).toBe(false);
  await expect(fetchPlatformOrganizations(localAdministrator, {})).resolves.toEqual({ kind: 'FORBIDDEN' });
  await expect(fetchPlatformOrganization(localAdministrator, firstId)).resolves.toEqual({ kind: 'FORBIDDEN' });
  expect(gateway).not.toHaveBeenCalled();
});

it('validates filters, strips repeated values and rejects invalid organization IDs', () => {
  expect(readPlatformOrganizationFilters({
    q: ' تأمين ',
    type: ['DEHYARI', 'MUNICIPALITY'],
    status: 'ACTIVE',
    cursor: 'c'.repeat(513),
    parentId: '../../../v1',
    organization: firstId,
  })).toEqual({ q: 'تأمین', status: 'ACTIVE', type: undefined, cursor: undefined, parentId: undefined, organization: firstId });
});

it('forwards the valid list filters and cursor without sending the detail selector', async () => {
  const platform = session(null, true);
  gateway.mockResolvedValueOnce({
    correlationId: 'test-correlation',
    data: { items: [row()], nextCursor: firstId, hasMore: true },
  });
  const filters = readPlatformOrganizationFilters({
    q: 'الف',
    type: 'DEHYARI',
    status: 'ACTIVE',
    parentId: firstId,
    cursor: secondId,
    organization: firstId,
  });
  const result = await fetchPlatformOrganizations(platform, filters);
  expect(result.kind).toBe('OK');
  if (result.kind !== 'OK') return;
  expect(result.data.items[0]).toEqual({
    id: firstId, name: 'سازمان الف', shortName: null, parentId: null,
    path: null, depth: 0, type: 'DEHYARI', status: 'ACTIVE',
  });
  const sent = gateway.mock.calls[0]![0];
  const url = new URL(sent.path, mockGatewayUrl);
  expect(url.pathname).toBe('/v1/organizations');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    q: 'الف', type: 'DEHYARI', status: 'ACTIVE', cursor: secondId, limit: '25', parentId: firstId,
  });
  expect(credentialHeaders(sent.credential)).not.toHaveProperty('x-organization-id');

  const context = pageContext(platform);
  const next = new URL(platformOrganizationsHref(context, {
    ...filters, organization: undefined, cursor: result.data.nextCursor!,
  }), mockGatewayUrl);
  expect(Object.fromEntries(next.searchParams)).toEqual({
    q: 'الف', type: 'DEHYARI', status: 'ACTIVE', parentId: firstId, cursor: firstId, [CONTEXT_PARAM]: context,
  });
});

it('uses the actual detail path without passing through contacts or other fields', async () => {
  gateway.mockResolvedValueOnce({ correlationId: 'test-correlation', data: row(firstId, 'org_test_a') });
  const result = await fetchPlatformOrganization(session(secondId, true), firstId);
  expect(result.kind).toBe('OK');
  if (result.kind !== 'OK') return;
  expect(result.data.path).toBe('org_test_a');
  expect(result.data).not.toHaveProperty('contacts');
  expect(gateway.mock.calls[0]![0].path).toBe('/v1/organizations/' + firstId);
  expect(credentialHeaders(gateway.mock.calls[0]![0].credential)).toHaveProperty('x-organization-id', secondId);
});

it('does not display a detail record whose ID differs from the request', async () => {
  gateway.mockResolvedValueOnce({ correlationId: 'test-correlation', data: row(secondId, 'org_test_b') });
  await expect(fetchPlatformOrganization(session(null, true), firstId)).resolves.toEqual({
    kind: 'UNAVAILABLE', correlationId: 'test-correlation',
  });
});
