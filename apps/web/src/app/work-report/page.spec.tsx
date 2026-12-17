import { render, screen } from '@testing-library/react';

import { CONTEXT_PARAM } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { callGateway } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';

import WorkReportPage from './page';

jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'https://gateway.test',
    WEB_SESSION_SECRET: 'test-only-work-report-context',
  }),
}));
jest.mock('@/server/gateway', () => ({ callGateway: jest.fn() }));

function session(organizationId: string, role: string, platform = false): WebSession {
  return {
    subject: 'test-reader',
    username: 'test-reader',
    organizationId,
    accessToken: actingAccessToken(organizationId, [role], {
      realm_access: { roles: platform ? ['SYSTEM_ADMIN'] : [] },
    }),
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    accessTokenExpiresAt: 2000000000,
    issuedAt: 1900000000,
  };
}

const gateway = jest.mocked(callGateway);
const admin = session('ORG-TEST-A', 'OPERATOR', true);
const other = session('ORG-TEST-B', 'UNION_ADMIN');
const end = '2026-01-15T12:00:00.000Z';
const selection = { days: '7', actorType: 'SERVICE', outcome: 'REFUSED' };
const snapshot = { ...selection, end, cursor: 'current-page' };

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(end));
  jest.mocked(currentSession).mockResolvedValue(admin);
  gateway.mockResolvedValue({
    correlationId: 'test-report',
    data: {
      items: [
        {
          id: 'test-event',
          occurredAt: end,
          actorType: 'SERVICE',
          actorId: null,
          sourceService: 'test-service',
          action: 'test-action',
          resourceType: 'test-resource',
          outcome: 'REFUSED',
        },
      ],
      nextCursor: 'next-page',
    },
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function link(name: string): URL {
  return new URL(screen.getByRole<HTMLAnchorElement>('link', { name }).href);
}

it('keeps the active filters on GET and the same snapshot on pagination and CSV', async () => {
  const tag = { [CONTEXT_PARAM]: pageContext(admin) };
  const { rerender } = render(
    await WorkReportPage({
      searchParams: Promise.resolve({ ...snapshot, ...tag }),
    }),
  );
  const form = screen.getByRole<HTMLButtonElement>('button', { name: 'نمایش گزارش' }).form!;
  expect(form).toHaveAttribute('method', 'get');
  expect(form).toHaveAttribute('action', '/work-report');
  expect(screen.getByRole('combobox', { name: 'بازه' })).toHaveValue(selection.days);
  expect(screen.getByRole('combobox', { name: 'نوع اقدام‌کننده' })).toHaveValue(
    selection.actorType,
  );
  expect(screen.getByRole('combobox', { name: 'نتیجه' })).toHaveValue(selection.outcome);
  expect(Object.fromEntries(new FormData(form))).toEqual({ ...selection, ...tag });

  const csv = link('دریافت CSV این صفحه');
  expect(csv.pathname).toBe('/work-report/export');
  expect(Object.fromEntries(csv.searchParams)).toEqual({ ...snapshot, ...tag });
  const next = link('صفحهٔ بعد');
  expect(next.pathname).toBe('/work-report');
  const query = Object.fromEntries(next.searchParams);
  expect(query).toEqual({ ...snapshot, ...tag, cursor: 'next-page' });

  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-16T12:00:00Z'));
  rerender(await WorkReportPage({ searchParams: Promise.resolve(query) }));
  const { path, credential } = gateway.mock.calls[1]![0];
  expect(credentialHeaders(credential)['x-organization-id']).toBe(admin.organizationId);
  expect(Object.fromEntries(new URL(path, 'https://gateway.test').searchParams)).toEqual({
    from: '2026-01-08T12:00:00.000Z',
    to: end,
    limit: '25',
    actorType: 'SERVICE',
    outcome: 'REFUSED',
    cursor: 'next-page',
  });
  expect(Object.fromEntries(link('دریافت CSV این صفحه').searchParams)).toEqual(query);
});

it.each([
  { tag: undefined },
  { tag: pageContext(admin) },
  { tag: [pageContext(admin), pageContext(other)] },
])('discards the entire stale query for the union admin with tag %p', async ({ tag }) => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-16T12:00:00Z'));
  jest.mocked(currentSession).mockResolvedValue(other);
  render(
    await WorkReportPage({
      searchParams: Promise.resolve({ ...snapshot, [CONTEXT_PARAM]: tag }),
    }),
  );
  const { path, credential } = gateway.mock.calls[0]![0];
  expect(credentialHeaders(credential)['x-organization-id']).toBe(other.organizationId);
  expect(Object.fromEntries(new URL(path, 'https://gateway.test').searchParams)).toEqual({
    from: '2025-12-17T12:00:00.000Z',
    to: '2026-01-16T12:00:00.000Z',
    limit: '25',
  });
  expect(screen.queryByRole('link', { name: /CSV/ })).toBeNull();
  expect(link('صفحهٔ بعد').searchParams.get(CONTEXT_PARAM)).toBe(pageContext(other));
});

it('redirects an anonymous visitor before reading the audit report', async () => {
  jest.mocked(currentSession).mockResolvedValue(null);
  await expect(WorkReportPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
    'NEXT_REDIRECT',
  );
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  ['OPERATOR', false],
  ['AUDITOR', true],
] as const)('denies %s before the audit read', async (role, platform) => {
  jest.mocked(currentSession).mockResolvedValue(session('ORG-TEST-A', role, platform));
  await expect(WorkReportPage({ searchParams: Promise.resolve({}) })).rejects.toThrow('404');
  expect(gateway).not.toHaveBeenCalled();
});
