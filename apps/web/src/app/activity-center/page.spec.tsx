import { fireEvent, render, screen } from '@testing-library/react';

import CalendarPage from '@/app/calendar/page';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayOutcomeUnknownError } from '@/server/gateway';
import { personalInbox } from '@/server/notifications';
import { pageContext } from '@/server/page-context';
import { registrationAgenda } from '@/server/province-overview';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';

import { markNotificationRead } from './actions';
import { Center } from './Center';
import ActivityPage from './page';

jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/lib/format/jalali-input', () => ({
  ...jest.requireActual('@/lib/format/jalali-input'),
  currentJalaliDate: () => [1404, 2, 1],
}));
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
  callGatewayWrite: jest.fn(),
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
const write = jest.mocked(callGatewayWrite);
const current = jest.mocked(currentSession);

async function inboxPage(
  params: Record<string, string | string[]> = {},
): Promise<React.JSX.Element> {
  const page = await ActivityPage({ searchParams: Promise.resolve(params) });
  expect(page.type).toBe(Center);
  return Center(page.props);
}

function inboxQuery(name: string): Record<string, string> {
  const href = screen.getByRole<HTMLAnchorElement>('link', { name }).href;
  const url = new URL(href);
  expect(url.pathname).toBe('/activity-center');
  return Object.fromEntries(url.searchParams);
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
  jest.clearAllMocks();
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

const recheckLabel = 'بررسی دوبارهٔ وضعیت اعلان';
const confirmed = /وضعیت خوانده‌شدهٔ این اعلان تأیید شد/;
const uncertain = /نتیجهٔ درخواست مشخص نیست/;

async function loseReplyAfterCommit(): Promise<{
  query: Record<string, string>;
  stored: typeof unread;
}> {
  const view = render(await inboxPage({ ctx: pageContext(session), state: 'UNREAD' }));
  const form = new FormData(screen.getByRole('button', { name: /علامت‌گذاری/ }).closest('form')!);
  view.unmount();
  const stored = { ...unread };
  write.mockImplementationOnce(async () => {
    stored.state = 'READ';
    throw new GatewayOutcomeUnknownError(503, 'test', 'TRANSPORT');
  });
  const location = await markNotificationRead(form).then(
    () => {
      throw new Error('Expected an inbox redirect');
    },
    (error: Error) => new URL(error.message, 'https://portal.test'),
  );
  expect(location.pathname).toBe('/activity-center');
  const query = Object.fromEntries(location.searchParams);
  expect(query).toEqual({ ctx: pageContext(session), recheck: expect.any(String) });
  const payload = Buffer.from(query.recheck!.split('.')[0]!, 'base64url').toString();
  for (const value of [unread.id, unread.body, session.csrfToken, session.subject, 'ORG-TEST-B']) {
    expect(location.href + payload).not.toContain(value);
  }
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]![0]).toMatchObject({
    method: 'POST',
    path: '/v1/notifications/NTF_old/read',
  });
  return { query, stored };
}

it('rechecks a lost reply by reading the inbox until the same notification is READ', async () => {
  const { query, stored } = await loseReplyAfterCommit();
  // The committed item is initially outside the window of 100 unrelated reads.
  const view = render(await inboxPage({ ...query, state: 'UNREAD' }));
  function retryQuery(): Record<string, string> {
    expect(screen.getByText(uncertain)).toBeVisible();
    expect(screen.queryByText(confirmed)).toBeNull();
    const retry = inboxQuery(recheckLabel);
    expect(retry).toEqual(query);
    return retry;
  }
  gateway.mockRejectedValueOnce(new Error('offline'));
  view.rerender(await inboxPage(retryQuery()));
  expect(screen.getByText(/فهرست اعلان‌ها در دسترس نیست/)).toBeVisible();
  gateway.mockResolvedValueOnce({
    correlationId: 'test',
    data: { items: [read[0], unread], hasMore: false, nextCursor: null },
  });
  view.rerender(await inboxPage(retryQuery()));
  expect(screen.getByText(unread.title)).toBeVisible();
  expect(screen.queryByRole('button', { name: /علامت‌گذاری/ })).toBeNull();
  gateway.mockResolvedValueOnce({
    correlationId: 'test',
    data: { items: [stored], hasMore: false, nextCursor: null },
  });
  view.rerender(await inboxPage(retryQuery()));
  expect(screen.getByText(confirmed)).toBeVisible();
  expect(screen.queryByRole('link', { name: recheckLabel })).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(5);
  for (const [request] of gateway.mock.calls.slice(1)) {
    expect(request.path).toBe('/v1/notifications?limit=100');
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-B');
  }
  expect(write).toHaveBeenCalledTimes(1);
});

it('drops recovery across organizations even with a replaced context and identical READ id', async () => {
  const { query, stored } = await loseReplyAfterCommit();
  const switched = { ...session, organizationId: 'ORG-TEST-A' };
  current.mockResolvedValue(switched);
  gateway.mockResolvedValue({
    correlationId: 'test',
    data: { items: [stored], hasMore: false, nextCursor: null },
  });
  for (const ctx of [query.ctx!, pageContext(switched)]) {
    const view = render(await inboxPage({ ...query, ctx }));
    expect(screen.getByText(stored.title)).toBeVisible();
    expect(screen.queryByText(confirmed)).toBeNull();
    expect(screen.queryByText(uncertain)).toBeNull();
    expect(screen.queryByRole('link', { name: recheckLabel })).toBeNull();
    expect(credentialHeaders(gateway.mock.calls.at(-1)![0].credential)['x-organization-id']).toBe(
      'ORG-TEST-A',
    );
    view.unmount();
  }
  expect(write).toHaveBeenCalledTimes(1);
});

it('finds an unread message behind 100 newer read messages and restores the inbox on clear', async () => {
  const view = render(await inboxPage());
  expect(screen.getByText('اعلان تازه 0')).toBeInTheDocument();
  expect(screen.queryByText(unread.title)).toBeNull();

  view.rerender(await inboxPage(inboxQuery('فقط خوانده‌نشده‌ها')));
  expect(screen.getByText(unread.title)).toBeInTheDocument();
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.getByRole('button', { name: /علامت‌گذاری/ })).toBeInTheDocument();

  view.rerender(await inboxPage(inboxQuery('همهٔ اعلان‌ها')));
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
  const view = render(await calendarPage({ ctx: pageContext(session), date: '1403-01' }));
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

it.each(['state', 'read', 'denied'])(
  'keeps the %s warning and unread filter only for the acting tenant',
  async (error) => {
    const view = render(await inboxPage());
    const query = { ...inboxQuery('فقط خوانده‌نشده‌ها'), error };
    expect(query).toEqual({ ctx: pageContext(session), state: 'UNREAD', error });
    view.rerender(await inboxPage(query));
    const warning =
      error === 'denied' ? /درخواست تغییر وضعیت اعلان پذیرفته نشد/ : /تغییر وضعیت تأیید نشد/;
    expect(screen.getByText(warning)).toBeVisible();
    expect(screen.queryByRole('link', { name: recheckLabel })).toBeNull();
    expect(screen.getByText(unread.title)).toBeVisible();

    const switched = { ...session, organizationId: 'ORG-TEST-A' };
    current.mockResolvedValue(switched);
    view.rerender(await inboxPage(query));
    expect(screen.queryByText(warning)).toBeNull();
    expect(screen.getByText('اعلان تازه 0')).toBeVisible();
    expect(inboxQuery('فقط خوانده‌نشده‌ها')).toEqual({
      ctx: pageContext(switched),
      state: 'UNREAD',
    });
    const [request] = gateway.mock.calls.at(-1)!;
    expect(request.path).toBe('/v1/notifications?limit=100');
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-A');
  },
);

it('drops the selected day and unread filter when a calendar link crosses organizations', async () => {
  const view = render(await calendarPage({ ctx: pageContext(session), date: '1403-01' }));
  fireEvent.click(screen.getByRole('button', { name: '۱ فروردین ۱۴۰۳، ۰ مورد' }));
  const query = calendarQuery('فقط خوانده‌نشده‌ها');
  expect(query).toEqual({ ctx: pageContext(session), date: '1403-01-01', state: 'UNREAD' });

  const switched = { ...session, organizationId: 'ORG-TEST-A' };
  current.mockResolvedValue(switched);
  view.rerender(await calendarPage(query));
  expect(screen.getByRole('button', { name: 'کل ماه', pressed: true })).toBeVisible();
  expect(calendarQuery('فقط خوانده‌نشده‌ها')).toEqual({
    ctx: pageContext(switched),
    date: '1404-02',
    state: 'UNREAD',
  });
  const [request] = gateway.mock.calls.at(-1)!;
  expect(request.path).toBe('/v1/notifications?limit=100');
  expect(credentialHeaders(request.credential)['x-organization-id']).toBe('ORG-TEST-A');
});

it('ignores untagged filters, errors and dates on both pages', async () => {
  const params = { state: 'UNREAD', error: 'read', date: '1403-01-01' };
  const view = render(await inboxPage(params));
  expect(screen.queryByText(/تغییر وضعیت تأیید نشد/)).toBeNull();
  view.rerender(await calendarPage(params));
  expect(screen.getByRole('button', { name: 'کل ماه', pressed: true })).toBeVisible();
  expect(calendarQuery('فقط خوانده‌نشده‌ها').date).toBe('1404-02');
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
    '/v1/notifications?limit=100',
  ]);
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
  render(await calendarPage({ ctx: pageContext(admin), state: 'UNREAD', date: '1403-01-01' }));
  expect(registrationAgenda).toHaveBeenCalledWith(admin);
  expect(screen.getByRole('article')).toHaveTextContent('شهرستان نمونه');
  expect(screen.queryByRole('link', { name: /همهٔ اعلان‌ها|فقط خوانده‌نشده‌ها/ })).toBeNull();
  expect(personalInbox).not.toHaveBeenCalled();
  expect(gateway).not.toHaveBeenCalled();
});

it('ignores repeated calendar filters and invalid Jalali dates', async () => {
  const page = await CalendarPage({
    searchParams: Promise.resolve({
      ctx: pageContext(session),
      state: ['UNREAD', 'READ'],
      date: '1402-12-30',
    }),
  });
  expect(page.props.initialDate).toBeUndefined();
  await Center(page.props);
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
    '/v1/notifications?limit=100',
  ]);
});

it('redirects signed-out visitors before either page loads data', async () => {
  current.mockResolvedValue(null);
  const query = { ctx: pageContext(session), state: 'UNREAD' };
  await expect(inboxPage(query)).rejects.toThrow(new Error('/login'));
  await expect(calendarPage(query)).rejects.toThrow(new Error('/login'));
  expect(personalInbox).not.toHaveBeenCalled();
  expect(registrationAgenda).not.toHaveBeenCalled();
  expect(gateway).not.toHaveBeenCalled();
});

it('does not request unread notifications without a tenant', async () => {
  const tenantless = { ...session, organizationId: null, accessToken: actingAccessToken(null, []) };
  current.mockResolvedValueOnce(tenantless);
  await expect(inboxPage({ ctx: pageContext(session), state: 'UNREAD' })).rejects.toThrow(
    '/account/no-organization',
  );
  expect(await personalInbox(tenantless, true)).toBeNull();
  expect(gateway).not.toHaveBeenCalled();
});

it('never forwards unsupported or repeated filter values', async () => {
  await inboxPage({ ctx: pageContext(session), state: 'DISMISSED' });
  await inboxPage({ ctx: pageContext(session), state: ['UNREAD', 'READ'] });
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
  render(await inboxPage({ ctx: pageContext(session), state: 'UNREAD' }));
  expect(screen.getByText(/دریافت اطلاعات کامل نشد/)).toBeInTheDocument();
  expect(screen.queryByRole('article')).toBeNull();
  expect(inboxQuery('همهٔ اعلان‌ها')).toEqual({});
  expect(gateway).toHaveBeenCalledTimes(1);
});
