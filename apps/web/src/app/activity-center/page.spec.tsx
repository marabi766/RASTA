import { fireEvent, render, screen } from '@testing-library/react';

import CalendarPage from '@/app/calendar/page';
import { currentSession } from '@/server/current-session';
import { callGateway } from '@/server/gateway';
import { personalInbox } from '@/server/notifications';
import { registrationAgenda } from '@/server/province-overview';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';

import { Center } from './Center';
import ActivityPage from './page';

jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/notifications', () => {
  const actual =
    jest.requireActual<typeof import('@/server/notifications')>('@/server/notifications');
  return { ...actual, personalInbox: jest.fn(actual.personalInbox) };
});
jest.mock('@/server/province-overview', () => ({ registrationAgenda: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'https://gateway.test',
    WEB_SESSION_SECRET: 't'.repeat(48),
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
}));
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(url);
  },
}));

const organizations = ['ORG-TEST-A', 'ORG-TEST-B'];
const session: WebSession = {
  subject: 'test-reader',
  username: 'test-reader',
  organizationId: 'ORG-TEST-B',
  accessToken: actingAccessToken('ORG-TEST-A', [], {
    org_ids: organizations,
    org_roles: organizations.map((id) => id + ':OPERATOR'),
  }),
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  accessTokenExpiresAt: 2000000000,
  issuedAt: 1900000000,
};
const unread = {
  id: 'NTF_old',
  state: 'UNREAD',
  title: 'اعلان قدیمی',
  body: 'پیام آزمایشی',
  severity: 'INFO',
  createdAt: '2024-03-20T08:00:00Z',
};
const read = Array.from({ length: 100 }, (_, index) => ({
  ...unread,
  id: 'NTF_read_' + index,
  state: 'READ',
  title: 'اعلان تازه ' + index,
  createdAt: '2024-03-21T08:00:00Z',
}));
const gateway = jest.mocked(callGateway);
const current = jest.mocked(currentSession);

async function inboxPage(state?: string | string[]): Promise<React.JSX.Element> {
  const page = await ActivityPage({ searchParams: Promise.resolve(state ? { state } : {}) });
  expect(page.type).toBe(Center);
  return Center(page.props);
}

function linkedState(name: string): string | undefined {
  const href = screen.getByRole<HTMLAnchorElement>('link', { name }).href;
  const url = new URL(href);
  expect(url.pathname).toBe('/activity-center');
  return url.searchParams.get('state') ?? undefined;
}

async function calendarPage(params: Record<string, string | string[]>): Promise<React.JSX.Element> {
  const page = await CalendarPage({ searchParams: Promise.resolve(params) });
  expect(page.type).toBe(Center);
  return Center(page.props);
}

function calendarQuery(name: string): Record<string, string> {
  const url = new URL(screen.getByRole<HTMLAnchorElement>('link', { name }).href);
  expect(url.pathname).toBe('/calendar');
  return Object.fromEntries(url.searchParams);
}

beforeEach(() => {
  current.mockResolvedValue(session);
  gateway.mockImplementation(async ({ path }) => {
    const params = new URL(path, 'https://gateway.test').searchParams;
    const state = params.get('state');
    const matches = [...read, unread].filter((item) => !state || item.state === state);
    const items = matches.slice(0, Number(params.get('limit')));
    const hasMore = matches.length > items.length;
    return {
      correlationId: 'test',
      data: { items, hasMore, nextCursor: hasMore ? 'opaque' : null },
    };
  });
});

it('finds an unread message behind 100 newer read messages and restores the inbox on clear', async () => {
  const view = render(await inboxPage());
  expect(screen.getByText('اعلان تازه 0')).toBeInTheDocument();
  expect(screen.queryByText(unread.title)).toBeNull();

  view.rerender(await inboxPage(linkedState('فقط خوانده‌نشده‌ها')));
  expect(screen.getByText(unread.title)).toBeInTheDocument();
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeInTheDocument();

  view.rerender(await inboxPage(linkedState('همهٔ اعلان‌ها')));
  expect(screen.getByText('اعلان تازه 0')).toBeInTheDocument();
  expect(screen.queryByText(unread.title)).toBeNull();
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
    '/v1/notifications?limit=100&state=UNREAD',
    '/v1/notifications?limit=100',
  ]);
  for (const [request] of gateway.mock.calls) {
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
  }
});

it('counts and lists an unread message behind 100 newer reads on the selected Jalali day', async () => {
  const view = render(await calendarPage({ date: '1403-01' }));
  expect(screen.getByText('اعلان تازه 0')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '۱ فروردین ۱۴۰۳، ۰ مورد' }));
  expect(screen.queryByRole('article')).toBeNull();

  view.rerender(await calendarPage(calendarQuery('فقط خوانده‌نشده‌ها')));
  expect(
    screen.getByRole('button', { name: '۱ فروردین ۱۴۰۳، ۱ مورد', pressed: true }),
  ).toBeVisible();
  expect(screen.getByRole('button', { name: '۲ فروردین ۱۴۰۳، ۰ مورد' })).toBeVisible();
  expect(screen.getByRole('article')).toHaveTextContent(unread.title);
  expect(screen.queryByRole('button', { name: /علامت‌گذاری/ })).toBeNull();

  view.rerender(await calendarPage(calendarQuery('همهٔ اعلان‌ها')));
  expect(
    screen.getByRole('button', { name: '۱ فروردین ۱۴۰۳، ۰ مورد', pressed: true }),
  ).toBeVisible();
  expect(screen.queryByRole('article')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '۲ فروردین ۱۴۰۳، ۱۰۰ مورد' }));
  expect(screen.getByText('اعلان تازه 0')).toBeInTheDocument();
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
    '/v1/notifications?limit=100&state=UNREAD',
    '/v1/notifications?limit=100',
  ]);
  for (const [request] of gateway.mock.calls) {
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
  }
});

it('keeps a platform-only calendar on registrations even with an unread query', async () => {
  const admin = {
    ...session,
    organizationId: null,
    accessToken: actingAccessToken(null, [], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
  };
  current.mockResolvedValueOnce(admin);
  jest
    .mocked(registrationAgenda)
    .mockResolvedValueOnce([{ county: 'نمونه', date: '۱۴۰۳/۰۱/۰۱', count: 2 }]);
  render(await calendarPage({ state: 'UNREAD', date: '1403-01-01' }));
  expect(registrationAgenda).toHaveBeenCalledWith(admin);
  expect(screen.getByRole('article')).toHaveTextContent('شهرستان نمونه');
  expect(screen.queryByRole('link', { name: /همهٔ اعلان‌ها|فقط خوانده‌نشده‌ها/ })).toBeNull();
  expect(personalInbox).not.toHaveBeenCalled();
  expect(gateway).not.toHaveBeenCalled();
});

it('ignores repeated calendar filters and invalid Jalali dates', async () => {
  const page = await CalendarPage({
    searchParams: Promise.resolve({ state: ['UNREAD', 'READ'], date: '1402-12-30' }),
  });
  expect(page.props.initialDate).toBeUndefined();
  await Center(page.props);
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
  ]);
});

it('does not request unread notifications without a tenant', async () => {
  const tenantless = { ...session, organizationId: null, accessToken: actingAccessToken(null, []) };
  current.mockResolvedValueOnce(tenantless);
  await expect(inboxPage('UNREAD')).rejects.toThrow('/account/no-organization');
  expect(await personalInbox(tenantless, true)).toBeNull();
  expect(gateway).not.toHaveBeenCalled();
});

it('never forwards unsupported or repeated filter values', async () => {
  await inboxPage('DISMISSED');
  await inboxPage(['UNREAD', 'READ']);
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
    '/v1/notifications?limit=100',
  ]);
});

it('reports an inconsistent response without displaying it or falling back to an unfiltered request', async () => {
  gateway.mockResolvedValueOnce({
    correlationId: 'test',
    data: { items: read, hasMore: false, nextCursor: null },
  });
  render(await inboxPage('UNREAD'));
  expect(screen.getByText(/دریافت اطلاعات کامل نشد/)).toBeInTheDocument();
  expect(screen.queryByRole('article')).toBeNull();
  expect(linkedState('همهٔ اعلان‌ها')).toBeUndefined();
  expect(gateway).toHaveBeenCalledTimes(1);
});
