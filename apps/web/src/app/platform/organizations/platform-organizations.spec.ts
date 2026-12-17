import { organizationIdSchema } from '@rasta/contracts';
import { render, screen } from '@testing-library/react';

import { CONTEXT_PARAM } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { tenantGate } from '@/server/tenant-gate';
import { actingAccessToken } from '@/test/session-token';

import {
  canReadPlatformOrganizations,
  fetchOrganizationDirectory,
  fetchPendingMemberships,
  fetchPlatformOrganization,
  fetchPlatformOrganizations,
  platformOrganizationsHref,
  readPlatformOrganizationFilters,
} from '@/server/platform-organizations';
import OrganizationMembersPage from './[id]/members/page';
import PlatformOrganizationsPage from './page';
import PendingMembershipsPage from './pending/page';

const mockGatewayUrl = 'https://example.test';
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: mockGatewayUrl,
    WEB_SESSION_SECRET: 'test-only-platform-organizations-context',
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
}));

const gateway = jest.mocked(callGateway);
const firstId = organizationIdSchema.parse('ORG-TEST-A');
const secondId = organizationIdSchema.parse('ORG-TEST-B');

function session(organizationId: string | null, platform: boolean): WebSession {
  // Pin a real tenant role even when testing a spurious tenant-level SYSTEM_ADMIN claim.
  const tenantRoles = platform ? ['OPERATOR'] : ['ORGANIZATION_ADMIN', 'SYSTEM_ADMIN'];
  return {
    subject: 'USR_ORG_TEST',
    username: 'organization-reader',
    organizationId,
    accessToken: actingAccessToken(organizationId, tenantRoles, {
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
  gateway
    .mockResolvedValueOnce({
      correlationId: 'test-list',
      data: { items: [row()], nextCursor: 'test-next', hasMore: true },
    })
    .mockResolvedValueOnce({ correlationId: 'test-detail', data: row(firstId, 'org_test_a') });
  render(
    await PlatformOrganizationsPage({
      searchParams: Promise.resolve({ ...listQuery, organization: firstId, ...tag }),
    }),
  );

  expect(gateway).toHaveBeenCalledTimes(2);
  const list = new URL(gateway.mock.calls[0]![0].path, mockGatewayUrl);
  expect(Object.fromEntries(list.searchParams)).toEqual({ ...listQuery, limit: '25' });
  expect(gateway.mock.calls[1]![0].path).toBe('/v1/organizations/' + firstId);
  expect(screen.getByText('org_test_a')).toBeInTheDocument();

  const members = linkUrl(/اعضا و متقاضیان/);
  expect(members.pathname).toBe('/platform/organizations/' + firstId + '/members');
  expect(Object.fromEntries(members.searchParams)).toEqual({
    ...listQuery,
    organization: firstId,
    ...tag,
  });
  expect(linkUrl(/درخواست‌های عضویت/).pathname).toBe('/platform/organizations/pending');
  const form = screen.getByRole('searchbox').closest('form')!;
  expect(form.method).toBe('get');
  expect(Object.fromEntries(new FormData(form))).toEqual({
    ...tag,
    q: listQuery.q,
    type: listQuery.type,
    status: listQuery.status,
    parentId: secondId,
  });
  const detail = linkUrl(/مسیر سازمان/);
  expect(detail.hash).toBe('#platform-organization-detail');
  expect(Object.fromEntries(detail.searchParams)).toEqual({
    ...listQuery,
    organization: firstId,
    ...tag,
  });
  expect(Object.fromEntries(linkUrl(/بستن جزئیات/).searchParams)).toEqual({ ...listQuery, ...tag });
  expect(Object.fromEntries(linkUrl(/صفحهٔ بعد/).searchParams)).toEqual({
    ...listQuery,
    cursor: 'test-next',
    ...tag,
  });
  expect(Object.fromEntries(linkUrl(/زیرمجموعه‌ها/).searchParams)).toEqual({
    parentId: firstId,
    ...tag,
  });
  expect(Object.fromEntries(linkUrl(/پاک‌کردن فیلترها/).searchParams)).toEqual({
    parentId: secondId,
    ...tag,
  });
});

it.each<[string, string | string[] | undefined]>([
  ['missing', undefined],
  ['foreign', pageContext(session(firstId, true))],
  ['platform-wide', pageContext(session(null, true))],
  ['repeated', [pageContext(session(secondId, true)), pageContext(session(firstId, true))]],
])('discards all query state before reads with %s context', async (_, context) => {
  jest.mocked(currentSession).mockResolvedValueOnce(session(secondId, true));
  gateway.mockResolvedValue({
    correlationId: 'test-list',
    data: { items: [], nextCursor: null, hasMore: false },
  });
  await PlatformOrganizationsPage({
    searchParams: Promise.resolve({
      ...listQuery,
      organization: firstId,
      [CONTEXT_PARAM]: context,
    }),
  });
  expect(gateway).toHaveBeenCalledTimes(1);
  const request = gateway.mock.calls[0]![0];
  expect(request.path).toBe('/v1/organizations?limit=25');
  expect(credentialHeaders(request.credential)).toHaveProperty('x-organization-id', secondId);
});

it('requires the global realm role even when a tenant claims a similarly named role', async () => {
  const localAdministrator = session(firstId, false);
  expect(canReadPlatformOrganizations(localAdministrator)).toBe(false);
  await expect(fetchPlatformOrganizations(localAdministrator, {})).resolves.toEqual({
    kind: 'FORBIDDEN',
  });
  await expect(fetchPlatformOrganization(localAdministrator, firstId)).resolves.toEqual({
    kind: 'FORBIDDEN',
  });
  expect(gateway).not.toHaveBeenCalled();
});

it('validates filters, strips repeated values and rejects invalid organization IDs', () => {
  expect(
    readPlatformOrganizationFilters({
      q: ' تأمين ',
      type: ['DEHYARI', 'MUNICIPALITY'],
      status: 'ACTIVE',
      cursor: 'c'.repeat(513),
      parentId: '../../../v1',
      organization: firstId,
    }),
  ).toEqual({
    q: 'تأمین',
    status: 'ACTIVE',
    type: undefined,
    cursor: undefined,
    parentId: undefined,
    organization: firstId,
  });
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
    id: firstId,
    name: 'سازمان الف',
    shortName: null,
    parentId: null,
    path: null,
    depth: 0,
    type: 'DEHYARI',
    status: 'ACTIVE',
  });
  const sent = gateway.mock.calls[0]![0];
  const url = new URL(sent.path, mockGatewayUrl);
  expect(url.pathname).toBe('/v1/organizations');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    q: 'الف',
    type: 'DEHYARI',
    status: 'ACTIVE',
    cursor: secondId,
    limit: '25',
    parentId: firstId,
  });
  expect(credentialHeaders(sent.credential)).not.toHaveProperty('x-organization-id');

  const context = pageContext(platform);
  const next = new URL(
    platformOrganizationsHref(context, {
      ...filters,
      organization: undefined,
      cursor: result.data.nextCursor!,
    }),
    mockGatewayUrl,
  );
  expect(Object.fromEntries(next.searchParams)).toEqual({
    q: 'الف',
    type: 'DEHYARI',
    status: 'ACTIVE',
    parentId: firstId,
    cursor: firstId,
    [CONTEXT_PARAM]: context,
  });
});

it('uses the actual detail path without passing through contacts or other fields', async () => {
  gateway.mockResolvedValueOnce({
    correlationId: 'test-correlation',
    data: row(firstId, 'org_test_a'),
  });
  const result = await fetchPlatformOrganization(session(secondId, true), firstId);
  expect(result.kind).toBe('OK');
  if (result.kind !== 'OK') return;
  expect(result.data.path).toBe('org_test_a');
  expect(result.data).not.toHaveProperty('contacts');
  expect(gateway.mock.calls[0]![0].path).toBe('/v1/organizations/' + firstId);
  expect(credentialHeaders(gateway.mock.calls[0]![0].credential)).toHaveProperty(
    'x-organization-id',
    secondId,
  );
});

it('does not display a detail record whose ID differs from the request', async () => {
  gateway.mockResolvedValueOnce({
    correlationId: 'test-correlation',
    data: row(secondId, 'org_test_b'),
  });
  await expect(fetchPlatformOrganization(session(null, true), firstId)).resolves.toEqual({
    kind: 'UNAVAILABLE',
    correlationId: 'test-correlation',
  });
});

describe('pending membership directory', () => {
  const path = '/platform/organizations/pending';
  const query = '/v1/registration-requests?status=PENDING&limit=5';
  const admin = session(firstId, true);
  const empty = { items: [], nextCursor: null, hasMore: false };
  const names = ['نمونه الف', 'نمونه ب', 'نمونه پ', 'نمونه ت', 'نمونه ث'];
  const items = names.map((fullName, index) => ({
    id: 'REG_' + String(index + 1).padStart(26, '0'),
    fullName,
    requestedOrganizationId: index === 1 ? firstId : secondId,
    status: 'PENDING',
    email: 'private-test-field',
    username: 'private-test-field',
    justification: 'private-test-field',
    requestedRoles: ['private-test-field'],
  }));
  const nextCursor = 'opaque_page-2';
  const first = { items, nextCursor, hasMore: true };
  const last = {
    ...empty,
    items: [{ ...items[0], id: 'REG_' + '6'.padStart(26, '0'), fullName: 'نمونه آخر' }],
  };

  function reply(data: unknown): void {
    gateway.mockResolvedValueOnce({ correlationId: 'test-directory', data });
  }

  async function directory(
    active: WebSession | null,
    params: Record<string, string | string[] | undefined> = {},
  ): Promise<React.JSX.Element> {
    jest.mocked(currentSession).mockResolvedValueOnce(active);
    return PendingMembershipsPage({ searchParams: Promise.resolve(params) });
  }

  it('only exempts exact page reads from the tenantless gate', () => {
    const target = { pathname: path, organization: null, method: 'GET' };
    expect(tenantGate(target)).toBe('PASS');
    expect(tenantGate({ ...target, method: 'HEAD' })).toBe('PASS');
    expect(tenantGate({ ...target, method: 'POST' })).toBe('HIDE');
    expect(tenantGate({ ...target, pathname: path + '/other' })).toBe('REDIRECT');
  });

  it('redirects signed-out visitors and hides the directory from a tenant-only admin', async () => {
    await expect(directory(null)).rejects.toThrow('NEXT_REDIRECT');
    const local = session(firstId, false);
    await expect(directory(local)).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
    await expect(fetchPendingMemberships(local, {})).resolves.toEqual({ kind: 'FORBIDDEN' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('resets a foreign cursor before a platform-wide read and shows an empty page', async () => {
    reply(empty);
    render(
      await directory(session(null, true), {
        cursor: nextCursor,
        [CONTEXT_PARAM]: pageContext(admin),
      }),
    );
    expect(gateway).toHaveBeenCalledTimes(1);
    const sent = gateway.mock.calls[0]![0];
    expect(sent.path).toBe(query);
    expect(credentialHeaders(sent.credential)).not.toHaveProperty('x-organization-id');
    expect(screen.getByText('درخواستی در این صفحه نیست')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /صفحهٔ بعد/ })).toBeNull();
  });

  it('matches labels by ID once per organization and follows only the tagged next page', async () => {
    reply(first);
    reply({ ...row(secondId), name: 'سازمان ب' });
    reply(row());
    const view = render(await directory(admin));
    expect(gateway.mock.calls.map(([call]) => call.path)).toEqual([
      query,
      '/v1/organizations/' + secondId,
      '/v1/organizations/' + firstId,
    ]);
    expect(screen.getByText('نمونه الف').closest('li')).toHaveTextContent('سازمان ب');
    expect(screen.getByText('نمونه ب').closest('li')).toHaveTextContent('سازمان الف');
    expect(screen.getAllByText('در انتظار تأیید هویت')).toHaveLength(names.length);
    expect(view.container.innerHTML).not.toContain('private-test-field');
    expect(view.container.innerHTML).not.toContain(items[0]!.id);
    const next = linkUrl(/صفحهٔ بعد/);
    expect(next.pathname).toBe(path);
    expect(Object.fromEntries(next.searchParams)).toEqual({
      cursor: nextCursor,
      [CONTEXT_PARAM]: pageContext(admin),
    });
    view.unmount();

    reply(last);
    reply({ ...row(secondId), name: 'سازمان ب' });
    render(await directory(admin, Object.fromEntries(next.searchParams)));
    expect(gateway.mock.calls[3]![0].path).toBe(query + '&cursor=' + nextCursor);
    expect(gateway).toHaveBeenCalledTimes(5);
    for (const [call] of gateway.mock.calls) {
      expect(credentialHeaders(call.credential)).toHaveProperty('x-organization-id', firstId);
    }
    expect(screen.getByText('نمونه آخر')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /صفحهٔ بعد/ })).toBeNull();
    expect(linkUrl(/ابتدای فهرست/).pathname).toBe(path);
  });

  it('keeps the mixed page and tagged cursor without disclosing missing organization IDs', async () => {
    reply(first);
    gateway.mockRejectedValueOnce(new GatewayRequestError(404, 'test-missing-organization'));
    reply(row(firstId));
    const view = render(await directory(admin));

    expect(gateway).toHaveBeenCalledTimes(3);
    expect(screen.getAllByText('در انتظار تأیید هویت')).toHaveLength(items.length);
    items.forEach(({ fullName, requestedOrganizationId }) => {
      expect(screen.getByText(fullName).closest('li')).toHaveTextContent(
        requestedOrganizationId === firstId ? 'سازمان الف' : 'یافت نشد',
      );
    });
    expect(view.container.innerHTML).not.toContain(secondId);
    expect(view.container.innerHTML).not.toContain('private-test-field');
    expect(view.container.innerHTML).not.toContain('test-missing-organization');
    expect(Object.fromEntries(linkUrl(/صفحهٔ بعد/).searchParams)).toEqual({
      cursor: nextCursor,
      [CONTEXT_PARAM]: pageContext(admin),
    });
  });

  it('does not treat a missing registration page as a missing organization', async () => {
    gateway.mockRejectedValueOnce(new GatewayRequestError(404, 'test-missing-page'));
    await expect(fetchPendingMemberships(admin, {})).resolves.toEqual({ kind: 'UNAVAILABLE' });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 503])(
    'a missing organization cannot mask a directory error (%i)',
    async (status) => {
      reply(first);
      gateway.mockRejectedValueOnce(new GatewayRequestError(404, 'test-missing-organization'));
      gateway.mockRejectedValueOnce(new GatewayRequestError(status, 'test-directory-error'));
      await expect(fetchPendingMemberships(admin, {})).resolves.toEqual({
        kind: status === 403 ? 'FORBIDDEN' : 'UNAVAILABLE',
      });
    },
  );

  it('withholds the page when a lookup returns the ID of the missing organization', async () => {
    reply(first);
    gateway.mockRejectedValueOnce(new GatewayRequestError(404, 'test-missing-organization'));
    reply(row(secondId));
    await expect(fetchPendingMemberships(admin, {})).resolves.toEqual({ kind: 'UNAVAILABLE' });
  });

  it('returns only the two display fields and the paging token', async () => {
    reply(last);
    reply(row(secondId));
    await expect(fetchPendingMemberships(admin, {})).resolves.toEqual({
      kind: 'OK',
      items: [{ fullName: 'نمونه آخر', organizationName: 'سازمان الف' }],
      nextCursor: null,
    });
  });

  it.each([
    { cursor: ['one', 'two'] },
    { cursor: 'a'.repeat(513) },
    { cursor: 'a&limit=9' },
    { cursor: '' },
    { status: 'APPROVED' },
    { organization: secondId },
    { limit: '100' },
  ])('refuses invalid paging or filters before a read (%#)', async (params) => {
    render(await directory(admin, { ...params, [CONTEXT_PARAM]: pageContext(admin) }));
    expect(gateway).not.toHaveBeenCalled();
    expect(screen.getByText(/فهرست درخواست‌های عضویت خوانده نشد/)).toBeInTheDocument();
  });

  it.each([
    { ...last, items: [{ ...items[0], status: 'APPROVED' }] },
    { ...last, items: [{ ...items[0], requestedOrganizationId: '../other' }] },
    { ...last, items: [{ ...items[0], fullName: 'private@test.invalid' }] },
    { ...last, items: [{ ...items[0], fullName: '\u202Eنمونه' }] },
    { ...last, items: [items[0], items[0]] },
    { ...first, items: [...items, ...last.items] },
    { ...first, nextCursor: null },
    { ...empty, hasMore: true, nextCursor },
    { ...first, nextCursor: 'bad&query' },
    { ...last, nextCursor },
    first,
  ])('withholds invalid or stalled pages before any directory lookup (%#)', async (data) => {
    reply(data);
    await expect(fetchPendingMemberships(admin, { cursor: nextCursor })).resolves.toEqual({
      kind: 'UNAVAILABLE',
    });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])(
    'fails closed on identity and organization authorization errors (%i)',
    async (status) => {
      const failure = new GatewayRequestError(status, 'test-denial');
      gateway.mockRejectedValueOnce(failure);
      const view = render(await directory(admin));
      const message = status === 403 ? /دسترسی ندارید/ : /فهرست درخواست‌های عضویت خوانده نشد/;
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(gateway).toHaveBeenCalledTimes(1);
      view.unmount();

      reply(first);
      reply(row(secondId));
      gateway.mockRejectedValueOnce(failure);
      render(await directory(admin));
      expect(screen.getByText(message)).toBeInTheDocument();
      expect(screen.queryByText('نمونه الف')).toBeNull();
      expect(screen.queryByRole('link', { name: /صفحهٔ بعد/ })).toBeNull();
    },
  );

  it.each([' ', 'private@test.invalid', 'سازمان\u202E', 'الف'.repeat(68)])(
    'withholds names for invalid directory labels (%#)',
    async (name) => {
      reply(last);
      reply({ ...row(secondId), name });
      await expect(fetchPendingMemberships(admin, {})).resolves.toEqual({ kind: 'UNAVAILABLE' });
    },
  );

  it('withholds the whole page on a mismatched directory record', async () => {
    reply(first);
    reply(row(secondId));
    reply(row(secondId));
    await expect(fetchPendingMemberships(admin, {})).resolves.toEqual({ kind: 'UNAVAILABLE' });
  });
});

describe('selected organization directory', () => {
  const active = session(secondId, true);
  const tag = { [CONTEXT_PARAM]: pageContext(active) };
  const path = '/v1/users/organization-directory/' + firstId;
  const applicant = { name: 'مینا پارسا', roles: ['DRIVER'] };
  const data = {
    organizationId: firstId,
    members: [{ name: 'علی نوری', roles: ['OPERATOR'] }],
    pending: [applicant],
    membersAfter: 'M_40',
    pendingAfter: 'P_40',
  };

  function directory(
    viewer: WebSession | null,
    query: Record<string, string | string[]> = {},
    id: string = firstId,
  ): Promise<React.JSX.Element> {
    jest.mocked(currentSession).mockResolvedValueOnce(viewer);
    return OrganizationMembersPage({
      params: Promise.resolve({ id }),
      searchParams: Promise.resolve(query),
    });
  }

  function reply(payload: unknown): void {
    gateway
      .mockResolvedValueOnce({ correlationId: 'selected', data: row() })
      .mockResolvedValueOnce({ correlationId: 'directory', data: payload });
  }

  it('only exempts the exact GET path for an unassigned session', () => {
    const target = {
      pathname: '/platform/organizations/' + firstId + '/members',
      organization: null,
    };
    expect(tenantGate({ ...target, method: 'GET' })).toBe('PASS');
    expect(tenantGate({ ...target, method: 'HEAD' })).toBe('REDIRECT');
    expect(tenantGate({ ...target, method: 'POST' })).toBe('HIDE');
  });

  it('rejects unauthorized users, invalid organizations and repeated cursors before reads', async () => {
    const local = session(firstId, false);
    await expect(directory(null)).rejects.toThrow('NEXT_REDIRECT');
    await expect(directory(local)).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
    await expect(fetchOrganizationDirectory(local, firstId, {})).resolves.toEqual({
      kind: 'FORBIDDEN',
    });
    await expect(directory(active, {}, 'invalid')).rejects.toThrow('NEXT_HTTP_ERROR_FALLBACK;404');
    await expect(directory(active, { ...tag, membersAfter: ['a', 'b'] })).rejects.toThrow(
      'NEXT_HTTP_ERROR_FALLBACK;404',
    );
    expect(gateway).not.toHaveBeenCalled();
  });

  it('reads the selected organization with the pinned credential and pages lists independently', async () => {
    reply(data);
    const query = { ...tag, ...listQuery, membersAfter: 'M_1', pendingAfter: 'P_1' };
    render(await directory(active, query));
    expect(gateway.mock.calls.map(([call]) => call.path)).toEqual([
      '/v1/organizations/' + firstId,
      path + '?membersAfter=M_1&pendingAfter=P_1',
    ]);
    for (const [call] of gateway.mock.calls) {
      expect(credentialHeaders(call.credential)['x-organization-id']).toBe(secondId);
    }
    expect(screen.getByText('علی نوری')).toBeInTheDocument();
    expect(screen.getByText('اپراتور')).toBeInTheDocument();
    expect(screen.getByText(applicant.name)).toBeInTheDocument();
    expect(screen.getByText('راننده')).toBeInTheDocument();
    expect(Object.fromEntries(linkUrl(/صفحهٔ بعد اعضای فعال/).searchParams)).toEqual({
      ...query,
      membersAfter: 'M_40',
    });
    expect(Object.fromEntries(linkUrl(/صفحهٔ بعد در انتظار/).searchParams)).toEqual({
      ...query,
      pendingAfter: 'P_40',
    });
    expect(Object.fromEntries(linkUrl(/ابتدای فهرست اعضای فعال/).searchParams)).toEqual({
      ...tag,
      ...listQuery,
      pendingAfter: 'P_1',
    });
    expect(Object.fromEntries(linkUrl(/بازگشت به مدیریت سازمان‌ها/).searchParams)).toEqual({
      ...tag,
      ...listQuery,
    });
  });

  it('discards stale cursors for an unassigned admin and sends no tenant header', async () => {
    reply({ ...data, members: [], pending: [], membersAfter: null, pendingAfter: null });
    render(
      await directory(session(null, true), { ...tag, pendingAfter: 'P_1', membersAfter: 'M_2' }),
    );
    expect(gateway.mock.calls[1]?.[0].path).toBe(path);
    for (const [call] of gateway.mock.calls) {
      expect(credentialHeaders(call.credential)).not.toHaveProperty('x-organization-id');
    }
    expect(screen.getAllByText('این صفحه خالی است')).toHaveLength(2);
    expect(screen.queryByRole('link', { name: /صفحهٔ بعد/ })).toBeNull();
  });

  it('stops before reading people if organization detail names a different organization', async () => {
    gateway.mockResolvedValueOnce({ correlationId: 'wrong', data: row(secondId) });
    render(await directory(active));
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/فهرست اعضا در دسترس نیست/)).toBeInTheDocument();
  });

  it('rejects a response that would repeat the current page', async () => {
    reply(data);
    render(await directory(active, { ...tag, membersAfter: data.membersAfter }));
    expect(screen.getByText(/فهرست اعضا در دسترس نیست/)).toBeInTheDocument();
    expect(screen.queryByText(applicant.name)).toBeNull();
  });

  it.each([
    { ...data, organizationId: secondId },
    { ...data, members: [{ ...applicant, name: '۰۹۰۰۰۰۰۰۰۰۰' }] },
    { ...data, pending: [{ ...applicant, email: 'private@example.test' }] },
    { ...data, pending: [{ ...applicant, name: 'private@example.test' }] },
    { ...data, members: [{ ...applicant, roles: ['private'] }] },
  ])('hides the entire directory on a scope or privacy violation %#', async (payload) => {
    reply(payload);
    render(await directory(active));
    expect(screen.getByText(/فهرست اعضا در دسترس نیست/)).toBeInTheDocument();
    expect(screen.queryByText(/مینا پارسا|علی نوری|private/)).toBeNull();
  });
});
