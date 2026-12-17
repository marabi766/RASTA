/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { credentialFetch } from '@/server/credential-fetch';
import { nonStandardSpelling } from '@/test/orthography';
import { currentSession } from '@/server/current-session';
import { fetchMyRewards } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import RewardsPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({ API_GATEWAY_URL: 'http://gateway.test:3000' }),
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
const owner = { organizationId: 'ORG-A', userId: 'USR-A' };
const balance = { ...owner, totalPoints: 1234, lifetimeCreditMinor: '990001' };
const grant = {
  ...owner,
  points: 15,
  triggerEvent: 'USAGE_RECORDED',
  grantedAt: '2026-04-04T10:00:00.000Z',
  id: 'private-grant',
  ruleId: 'private-rule',
  sourceReference: 'private-source',
  journalId: 'private-journal',
  creditAmountMinor: '990002',
  monetised: true,
  currency: 'IRR',
};
const secondGrant = { ...grant, id: 'private-grant-2' };
const recentWindow = Array.from({ length: 25 }, (_, index) => ({
  ...grant,
  id: 'private-recent-' + index,
}));

function member(roles: string[] = ['DRIVER'], claims: Record<string, unknown> = {}): WebSession {
  return {
    subject: 'subject',
    username: 'test',
    organizationId: owner.organizationId,
    accessToken: actingAccessToken(owner.organizationId, roles, {
      sub: 'subject',
      rasta_uid: owner.userId,
      ...claims,
    }),
    accessTokenExpiresAt: 1900000600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}

function answer(data: unknown, status = 200): void {
  gateway.mockResolvedValueOnce(Response.json(data, { status }));
}

async function render(): Promise<string> {
  const html = renderToStaticMarkup(await RewardsPage());
  expect(nonStandardSpelling(html)).toBeNull();
  return html;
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

it.each([
  '',
  '{',
  '{"provinceId":"test","modules":["parts"]}',
  '{"provinceId":"test","modules":["rewards","rewards"]}',
])('hides disabled or invalid profiles before session lookup (%s)', async (profile) => {
  process.env.RASTA_PROVINCE_PROFILE = profile;
  await expect(render()).rejects.toThrow('not found');
  expect(currentSession).not.toHaveBeenCalled();
  expect(await fetchMyRewards(member())).toEqual({ kind: 'FORBIDDEN' });
  expect(gateway).not.toHaveBeenCalled();
});

it('requires sign-in', async () => {
  jest.mocked(currentSession).mockResolvedValue(null);
  await expect(render()).rejects.toThrow('/login?returnTo=/rewards');
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  member(['AUDITOR']),
  member(['AUDITOR', 'DRIVER']),
  member(['AUDITOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
  member(['SUPPLIER']),
  member(['SUPPLIER'], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:SUPPLIER', 'ORG-B:DRIVER'],
  }),
  member(['DRIVER'], { sub: undefined, rasta_uid: undefined }),
  { ...member(), organizationId: 'ORG-B' },
  {
    ...member(),
    organizationId: null,
    accessToken: actingAccessToken(null, [], {
      sub: 'subject',
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  },
])(
  'denies unauthorized or unresolved callers without sending credentials (case %#)',
  async (session) => {
    jest.mocked(currentSession).mockResolvedValue(session);
    await expect(render()).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('reads only the active user’s points with a single uncached tenant GET', async () => {
  answer({ balance, rewards: [grant, { ...secondGrant, triggerEvent: 'MAINTENANCE_COMPLETED' }] });
  const html = await render();
  expect(gateway).toHaveBeenCalledTimes(1);
  const [url, init] = gateway.mock.calls[0]!;
  expect(String(url)).toBe('http://gateway.test:3000/v1/rewards/me');
  expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
  const headers = new Headers(init.headers);
  expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
  expect(headers.get('x-organization-id')).toBe('ORG-A');
  expect(html).toContain('dir="rtl"');
  expect(html).toContain('۱٬۲۳۴');
  expect(html).toContain('۱۵ امتیاز');
  expect(html).toContain('ثبت کارکرد');
  expect(html).toContain('تکمیل تعمیر و نگهداری');
  expect(html).toContain(grant.grantedAt);
  expect(html).not.toMatch(/private-|99000|۹۹۰۰۰|IRR|USR-A|ORG-A/);
});

it.each([
  'UNION_ADMIN',
  'ORGANIZATION_ADMIN',
  'FLEET_MANAGER',
  'OPERATOR',
  'DRIVER',
  'SYSTEM_ADMIN',
])('projects only display fields for %s and accepts the subject fallback', async (role) => {
  const session = member([role], { rasta_uid: undefined });
  answer({
    balance: { ...balance, userId: 'subject' },
    rewards: [{ ...grant, userId: 'subject' }],
  });
  expect(await fetchMyRewards(session)).toEqual({
    kind: 'OK',
    data: {
      balance: 1234,
      rewards: [{ points: 15, grantedAt: grant.grantedAt, triggerEvent: grant.triggerEvent }],
    },
  });
});

it('keeps the cumulative balance when only the latest 25 grants are returned', async () => {
  answer({ balance, rewards: recentWindow });
  const html = await render();
  expect(html).toContain('۱٬۲۳۴');
  expect(html.match(/۱۵ امتیاز/g)).toHaveLength(25);
  expect(html).not.toMatch(/private-|99000|۹۹۰۰۰|IRR|USR-A|ORG-A/);
});

it.each([
  { balance: { ...balance, totalPoints: 5 }, rewards: [grant, secondGrant] },
  { balance: { ...balance, totalPoints: 29 }, rewards: [grant, secondGrant] },
  { balance, rewards: [grant, grant] },
  { balance, rewards: [grant, secondGrant, { ...grant, points: 1 }] },
  { balance, rewards: [{ ...grant, id: undefined }] },
  { balance, rewards: [{ ...grant, id: '   ' }] },
  { balance: { ...balance, userId: 'subject' }, rewards: [grant] },
  { balance: { ...balance, organizationId: 'ORG-B' }, rewards: [grant] },
  { balance, rewards: [grant, { ...secondGrant, userId: 'USR-B' }] },
  { balance, rewards: [grant, { ...secondGrant, organizationId: 'ORG-B' }] },
  { balance, rewards: [grant, { ...secondGrant, userId: undefined }] },
  { balance, rewards: [{ ...grant, grantedAt: 'private-date' }] },
  { balance, rewards: [{ ...grant, points: 0.5 }] },
  { balance, rewards: [{ ...grant, points: 1_000_001 }] },
  { balance, rewards: [...recentWindow, grant] },
  { balance: { ...balance, totalPoints: 2_147_483_648 }, rewards: [] },
  { balance, rewards: [{ ...grant, triggerEvent: 'private-event' }] },
  { balance: { ...balance, totalPoints: -1 }, rewards: [] },
  { balance: null, rewards: [grant] },
  { balance },
])('rejects the entire mismatched or malformed response (case %#)', async (data) => {
  answer(data);
  const html = await render();
  expect(html).toContain('دریافت امتیازها ممکن نشد');
  expect(html).not.toMatch(/مجموع امتیازهای من|ثبت کارکرد|private-|در این فهرست امتیازی/);
});

it('uses the switched organization even when the token default still points to the old one', async () => {
  const session = member(['DRIVER'], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:DRIVER', 'ORG-B:OPERATOR'],
  });
  jest.mocked(currentSession).mockResolvedValue(session);
  answer({ balance, rewards: [grant] });
  expect(await render()).toContain('۱٬۲۳۴');
  jest.mocked(currentSession).mockResolvedValue({ ...session, organizationId: 'ORG-B' });
  answer({ balance, rewards: [grant] });
  expect(await render()).toContain('دریافت امتیازها ممکن نشد');
  const switchedBalance = { ...balance, organizationId: 'ORG-B', totalPoints: 30 };
  const switchedGrants = [grant, secondGrant].map((row) => ({ ...row, organizationId: 'ORG-B' }));
  answer({ balance: { ...switchedBalance, totalPoints: 29 }, rewards: switchedGrants });
  expect(await render()).toContain('دریافت امتیازها ممکن نشد');
  answer({ balance: switchedBalance, rewards: switchedGrants });
  const switched = await render();
  expect(switched).toContain('۳۰');
  expect(switched).not.toContain('۱٬۲۳۴');
  expect(
    gateway.mock.calls.map(([, init]) => new Headers(init.headers).get('x-organization-id')),
  ).toEqual(['ORG-A', 'ORG-B', 'ORG-B', 'ORG-B']);
});

it('distinguishes no balance from a confirmed zero with empty history', async () => {
  answer({ balance: null, rewards: [] });
  const empty = await render();
  expect(empty).toContain('در این فهرست امتیازی');
  expect(empty).not.toContain('مجموع امتیازهای من');
  answer({ balance: { ...balance, totalPoints: 0 }, rewards: [] });
  const zero = await render();
  expect(zero).toContain('در این فهرست امتیازی');
  expect(zero).toContain('>۰</dd>');
});

it.each([403, 404])('hides the page on an upstream %i', async (status) => {
  answer({ message: 'private-error' }, status);
  await expect(render()).rejects.toThrow('not found');
});

it.each([401, 503])('offers a safe retry on %i without disclosing details', async (status) => {
  answer({ message: 'private-error' }, status);
  const html = await render();
  expect(html).toContain('دریافت امتیازها ممکن نشد');
  expect(html).toContain('تلاش دوباره');
  expect(html).not.toMatch(/private-|در این فهرست امتیازی/);
});

it('withholds the balance when the gateway cannot be reached', async () => {
  gateway.mockRejectedValueOnce(new Error('private-network-error'));
  const html = await render();
  expect(html).toContain('دریافت امتیازها ممکن نشد');
  expect(html).not.toMatch(/private-|مجموع امتیازهای من/);
});
