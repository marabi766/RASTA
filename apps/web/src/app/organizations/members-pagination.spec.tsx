import { render, screen } from '@testing-library/react';

import { FLASH_PARAM } from '@/lib/form-fields';
import { currentSession } from '@/server/current-session';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import { MEMBERS_PER_PAGE } from '@/server/members';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { organizationProfile } from '@/test/tenant-identity';

import OrganizationsPage from './page';

jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'https://gateway.test',
    WEB_SESSION_SECRET: 'test-only-members-page-context-key',
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
}));

function session(organizationId: string): WebSession {
  return {
    subject: 'USR_1',
    username: 'admin',
    organizationId,
    accessToken: actingAccessToken(organizationId, ['ORGANIZATION_ADMIN']),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
}

const inA = session('ORG_A');
const inB = session('ORG_B');
const filters = { q: 'همکار + نام & نشان', role: 'FLEET_MANAGER' };
const later = { ...filters, cursor: 'after+A/B=' };
const member = {
  id: 'USR_2',
  membershipId: 'MBR_2',
  username: 'colleague',
  firstName: 'همکار',
  roles: [filters.role],
  status: 'ACTIVE',
};
const firstPage = 'بازگشت به صفحهٔ اول';
const retry = 'تلاش دوباره برای دریافت فهرست اعضا';

/** Drive the real page, query guard and members adapter up to the gateway. */
async function openMembers(
  active: WebSession,
  params: Record<string, string>,
  result: unknown,
): Promise<React.JSX.Element> {
  jest.mocked(currentSession).mockResolvedValue(active);
  jest
    .mocked(callGateway)
    .mockClear()
    .mockImplementation(async ({ path }) => {
      const correlationId = 'corr-members';
      if (path === '/v1/users/me') {
        return {
          data: { id: active.subject, username: active.username, status: 'ACTIVE' },
          correlationId,
        };
      }
      if (active.organizationId && path === `/v1/organizations/${active.organizationId}`) {
        return { data: organizationProfile(active.organizationId, 'سازمان نمونه'), correlationId };
      }
      if (!path.startsWith('/v1/users?')) throw new Error('Unexpected read');
      if (result instanceof GatewayRequestError) throw result;
      return { data: result, correlationId };
    });
  return OrganizationsPage({ searchParams: Promise.resolve(params) });
}

function expectMemberRead(active: WebSession, query: Record<string, string>): void {
  const reads = jest
    .mocked(callGateway)
    .mock.calls.map(([input]) => input)
    .filter(({ path }) => path.startsWith('/v1/users?'));
  expect(reads).toHaveLength(1);
  const [read] = reads;
  expect(read!.method ?? 'GET').toBe('GET');
  expect(read!.credential.organizationId).toBe(active.organizationId);
  expect(Object.fromEntries(new URL(read!.path, read!.baseUrl).searchParams)).toEqual({
    limit: String(MEMBERS_PER_PAGE),
    ...query,
  });
}

function follow(name: string): Record<string, string> {
  const link = screen.getByRole('link', { name });
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  const url = new URL(link.getAttribute('href')!, window.location.href);
  expect(url.origin).toBe(window.location.origin);
  expect(url.pathname).toBe('/organizations');
  return Object.fromEntries(url.searchParams);
}

describe('member list navigation', () => {
  it('returns to the filtered first page before and after the last visible member disappears', async () => {
    const ctx = pageContext(inA);
    const params = { ...later, ctx };
    const { rerender } = render(await openMembers(inA, params, { items: [member] }));
    expectMemberRead(inA, later);
    expect(screen.getByRole('heading', { name: member.firstName })).toBeInTheDocument();
    expect(follow(firstPage)).toEqual({ ...filters, ctx });

    rerender(await openMembers(inA, params, { items: [] }));
    expectMemberRead(inA, later);
    expect(screen.queryByRole('heading', { name: member.firstName })).toBeNull();
    expect(screen.getByText('در این صفحه عضوی نیست')).toBeInTheDocument();
    expect(screen.queryByText('عضوی با این جست‌وجو پیدا نشد')).toBeNull();
    const back = follow(firstPage);
    expect(back).toEqual({ ...filters, ctx });

    rerender(
      await openMembers(inA, back, {
        items: [{ ...member, id: 'USR_3', membershipId: 'MBR_3', firstName: 'همکار دیگر' }],
        hasMore: true,
        nextCursor: later.cursor,
      }),
    );
    expectMemberRead(inA, filters);
    expect(screen.getByRole('heading', { name: 'همکار دیگر' })).toBeInTheDocument();
    expect(screen.getByDisplayValue(filters.q)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: firstPage })).toBeNull();
    expect(follow('صفحهٔ بعد')).toEqual(params);
  });

  it('only offers a clean return when an empty unfiltered page repeats its cursor', async () => {
    const { cursor } = later;
    render(
      await openMembers(
        inA,
        { cursor, ctx: pageContext(inA) },
        { items: [], hasMore: true, nextCursor: cursor },
      ),
    );
    expectMemberRead(inA, { cursor });
    expect(screen.queryByText('هنوز عضوی ثبت نشده است')).toBeNull();
    expect(screen.queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();
    expect(follow(firstPage)).toEqual({});
  });

  it('retries a first-page role filter without adding a cursor or replaying notices', async () => {
    const params = { role: filters.role, ctx: pageContext(inA) };
    const { rerender } = render(
      await openMembers(
        inA,
        { ...params, [FLASH_PARAM]: 'stale-test-flash' },
        new GatewayRequestError(503, 'corr-read'),
      ),
    );
    const again = follow(retry);
    expect(again).toEqual(params);
    rerender(await openMembers(inA, again, { items: [] }));
    expectMemberRead(inA, { role: filters.role });
    expect(screen.getByText('عضوی با این جست‌وجو پیدا نشد')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'صفحه‌بندی اعضا' })).toBeNull();
  });

  it.each([
    ['unavailable', new GatewayRequestError(503, 'corr-members')],
    ['malformed', { items: null }],
  ] as const)(
    'retries the same %s read and drops all its filters after a switch',
    async (_, result) => {
      const params = { ...later, ctx: pageContext(inA) };
      const { rerender } = render(await openMembers(inA, params, result));
      expectMemberRead(inA, later);
      expect(screen.getByText(/corr-members/)).toBeInTheDocument();
      const again = follow(retry);
      expect(again).toEqual(params);

      rerender(await openMembers(inA, again, { items: [member] }));
      expectMemberRead(inA, later);
      expect(screen.getByRole('heading', { name: member.firstName })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: retry })).toBeNull();
      const back = follow(firstPage);

      for (const oldLink of [again, back]) {
        rerender(await openMembers(inB, oldLink, { items: [] }));
        expectMemberRead(inB, {});
        expect(screen.queryByDisplayValue(filters.q)).toBeNull();
        expect(screen.queryByRole('link', { name: firstPage })).toBeNull();
        expect(screen.getByText('هنوز عضوی ثبت نشده است')).toBeInTheDocument();
      }
    },
  );

  it.each([401, 403, 404])('offers no read controls after a %i response', async (status) => {
    render(
      await openMembers(
        inA,
        { ...later, ctx: pageContext(inA) },
        new GatewayRequestError(status, 'corr-refused'),
      ),
    );
    expect(screen.queryByRole('link', { name: retry })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'صفحه‌بندی اعضا' })).toBeNull();
  });
});
