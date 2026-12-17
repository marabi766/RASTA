/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { credentialFetch } from '@/server/credential-fetch';
import { nonStandardSpelling } from '@/test/orthography';
import { currentSession } from '@/server/current-session';
import { canReadRewardRules, fetchRewardRules } from '@/server/rewards-rules';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import RewardsPage from '../page';
import RewardRulesPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only-reward-rules',
  }),
}));
jest.mock('@/server/credential-fetch', () => ({
  ...jest.requireActual<typeof import('@/server/credential-fetch')>('@/server/credential-fetch'),
  credentialFetch: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('not found');
  },
  redirect: (url: string) => {
    throw new Error(url);
  },
  useRouter: () => ({ refresh: jest.fn() }),
}));

const gateway = jest.mocked(credentialFetch);
const originalProfile = process.env.RASTA_PROVINCE_PROFILE;
function member(
  roles: string[] = ['ORGANIZATION_ADMIN'],
  claims: Record<string, unknown> = {},
): WebSession {
  return {
    subject: 'subject',
    username: 'test',
    organizationId: 'ORG-A',
    accessToken: actingAccessToken('ORG-A', roles, {
      sub: 'subject',
      rasta_uid: 'USR-A',
      ...claims,
    }),
    accessTokenExpiresAt: 1900000600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}

beforeEach(() => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['rewards'] });
  jest.mocked(currentSession).mockReset().mockResolvedValue(member());
  gateway.mockReset();
});

afterEach(() => {
  if (originalProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = originalProfile;
});

const platform = {
  organizationId: null,
  triggerEvent: 'USAGE_RECORDED',
  status: 'ACTIVE',
  points: 37,
  validFrom: '2026-04-04T10:00:00.000Z',
  validTo: null,
  periodType: null,
  periodCap: null,
};
const own = {
  ...platform,
  organizationId: 'ORG-A',
  triggerEvent: 'MAINTENANCE_COMPLETED',
  status: 'INACTIVE',
  validTo: '2026-06-01T10:00:00.000Z',
  periodType: 'WEEK',
  periodCap: 500,
};
const system = { realm_access: { roles: ['SYSTEM_ADMIN'] } };

async function render(): Promise<string> {
  const html = renderToStaticMarkup(await RewardRulesPage());
  expect(nonStandardSpelling(html)).toBeNull();
  return html;
}

it('reads only the configured rules with tenant credentials and omits financial and private fields', async () => {
  const items = [
    platform,
    {
      ...own,
      id: 'private-id',
      createdBy: 'private-author',
      condition: { note: 'private-text' },
      creditPerPointMinor: '980007',
    },
  ];
  gateway.mockImplementation(async () => Response.json({ items }));
  const html = await render();
  expect(gateway).toHaveBeenCalledTimes(1);
  const [url, init] = gateway.mock.calls[0]!;
  expect(String(url)).toBe('http://gateway.test:3000/v1/rewards/rules');
  expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
  const headers = new Headers(init.headers);
  expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
  expect(headers.get('x-organization-id')).toBe('ORG-A');
  for (const text of [
    'dir="rtl"',
    'سراسری',
    'ویژهٔ این سازمان',
    'ثبت کارکرد',
    'تکمیل تعمیر و نگهداری',
    '۳۷ امتیاز',
    'هفتگی ۵۰۰ امتیاز',
    'بدون سقف دوره‌ای',
    'بدون تاریخ پایان',
    'غیرفعال',
    platform.validFrom,
    own.validTo,
    'UTC',
  ])
    expect(html).toContain(text);
  expect(html).not.toMatch(/private-|980007|۹۸۰۰۰۷|ریال|کیف پول|پرداخت/);
  const result = await fetchRewardRules(member(['DRIVER'], system));
  expect(result.kind).toBe('OK');
  expect(JSON.stringify(result)).not.toMatch(/private-|980007|ORG-A/);
});

it('shows daily caps and Tehran dates with UTC timestamps across midnight', async () => {
  const validFrom = '2026-09-18T21:30:00.000Z';
  gateway.mockResolvedValue(
    Response.json({ items: [{ ...platform, validFrom, periodType: 'DAY', periodCap: 90 }] }),
  );
  const html = await render();
  expect(html).toContain('روزانه ۹۰ امتیاز');
  expect(html).toContain('۱۴۰۵/۰۶/۲۸ ۰۱:۰۰');
  expect(html).toContain(`title="${validFrom}"`);
});

it('switches the pinned organization and rejects an entire response containing one stale row', async () => {
  const session = member([], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:ORGANIZATION_ADMIN', 'ORG-B:UNION_ADMIN'],
  });
  const switched = {
    ...own,
    organizationId: 'ORG-B',
    triggerEvent: 'ORDER_COMPLETED',
    periodType: 'MONTH',
  };
  jest.mocked(currentSession).mockResolvedValue(session);
  gateway
    .mockResolvedValueOnce(Response.json({ items: [own] }))
    .mockResolvedValueOnce(Response.json({ items: [switched, platform, own] }))
    .mockResolvedValueOnce(Response.json({ items: [switched] }));
  expect(await render()).toContain('هفتگی');
  jest.mocked(currentSession).mockResolvedValue({ ...session, organizationId: 'ORG-B' });
  const mixed = await render();
  expect(mixed).toContain('دریافت قواعد پاداش ممکن نشد');
  expect(mixed).not.toMatch(/ثبت کارکرد|تکمیل سفارش|تکمیل تعمیر|۳۷ امتیاز/);
  const current = await render();
  expect(current).toContain('تکمیل سفارش');
  expect(current).toContain('ماهانه');
  expect(current).not.toContain('هفتگی');
  expect(
    gateway.mock.calls.map(([, init]) => new Headers(init.headers).get('x-organization-id')),
  ).toEqual(['ORG-A', 'ORG-B', 'ORG-B']);
});

it.each([
  { organizationId: undefined },
  { triggerEvent: 'unknown' },
  { status: 'unknown' },
  { points: 1.5 },
  { points: 0 },
  { points: 1000001 },
  { periodCap: null },
  { periodType: null },
  { periodCap: 10000001 },
  { validFrom: 'invalid' },
  { validTo: platform.validFrom },
])('rejects invalid rule data %j', async (patch) => {
  gateway.mockResolvedValue(Response.json({ items: [platform, { ...own, ...patch }] }));
  expect(await fetchRewardRules(member())).toMatchObject({ kind: 'MALFORMED' });
});

it.each([
  ['driver', member(['DRIVER'])],
  ['operator', member(['OPERATOR'])],
  ['fleet manager', member(['FLEET_MANAGER'])],
  ['tenant system role', member(['DRIVER', 'SYSTEM_ADMIN'])],
  ['auditor', member(['AUDITOR', 'UNION_ADMIN'], system)],
  ['missing actor', member(['ORGANIZATION_ADMIN'], { sub: null, rasta_uid: null })],
  ['missing pin', { ...member(), organizationId: null }],
  ['revoked membership', { ...member(), organizationId: 'ORG-B' }],
  [
    'admin elsewhere',
    {
      ...member([], {
        org_ids: ['ORG-A', 'ORG-B'],
        org_roles: ['ORG-A:ORGANIZATION_ADMIN', 'ORG-B:DRIVER'],
      }),
      organizationId: 'ORG-B',
    },
  ],
] as const)('hides the page and sends no request for %s', async (_name, session) => {
  jest.mocked(currentSession).mockResolvedValue(session);
  expect(canReadRewardRules(session)).toBe(false);
  await expect(render()).rejects.toThrow('not found');
  expect(gateway).not.toHaveBeenCalled();
});

it('requires sign-in', async () => {
  jest.mocked(currentSession).mockResolvedValue(null);
  await expect(render()).rejects.toThrow('/login?returnTo=/rewards/rules');
  expect(gateway).not.toHaveBeenCalled();
});

it('checks module availability before the session and before calling the gateway', async () => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
  await jest.isolateModulesAsync(async () => {
    const { default: page } = await import('./page');
    const reader = await import('@/server/rewards-rules');
    const { currentSession: session } = await import('@/server/current-session');
    const { credentialFetch: request } = await import('@/server/credential-fetch');
    await expect(page()).rejects.toThrow('not found');
    expect(session).not.toHaveBeenCalled();
    expect(await reader.fetchRewardRules(member())).toEqual({ kind: 'FORBIDDEN' });
    expect(request).not.toHaveBeenCalled();
  });
});

it.each([403, 404])('honors service refusal %i', async (status) => {
  gateway.mockResolvedValue(Response.json({ items: [own] }, { status }));
  await expect(render()).rejects.toThrow('not found');
});

it('distinguishes no configured rules from unavailable data', async () => {
  gateway
    .mockResolvedValueOnce(Response.json({ items: [] }))
    .mockResolvedValueOnce(Response.json({ items: [own] }, { status: 503 }));
  expect(await render()).toContain('قاعده‌ای برای نمایش');
  const failed = await render();
  expect(failed).toContain('تلاش دوباره');
  expect(failed).not.toMatch(/قاعده‌ای برای نمایش|۳۷ امتیاز/);
});

it('links only authorized members from their own rewards without preloading the rules', async () => {
  const empty = {
    organizationId: 'ORG-A',
    userId: 'USR-A',
    status: 'NO_RULE',
    asOf: platform.validFrom,
    spendable: false,
    score: null,
    rule: null,
    window: null,
    breakdown: [],
    recentFacts: [],
    basis: null,
    level: null,
    badges: [],
  };
  gateway.mockImplementation(async (url) =>
    Response.json(String(url).endsWith('/me') ? { balance: null, rewards: [] } : empty),
  );
  const page = async (): Promise<string> =>
    renderToStaticMarkup(await RewardsPage({ searchParams: Promise.resolve({}) }));
  expect(await page()).toContain('href="/rewards/rules"');
  jest.mocked(currentSession).mockResolvedValue(member(['DRIVER']));
  expect(await page()).not.toContain('/rewards/rules');
  expect(gateway.mock.calls.every(([url]) => !String(url).includes('/rules'))).toBe(true);
});
