/** @jest-environment node */
import crypto from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { expectNotDisclosed } from '@rasta/testing';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type * as CredentialFetchModule from '@/server/credential-fetch';
import { credentialFetch } from '@/server/credential-fetch';
import { nonStandardSpelling } from '@/test/orthography';
import { currentSession } from '@/server/current-session';
import { pageContext, pageHref } from '@/server/page-context';
import {
  fetchMyIssuance,
  fetchMyParticipation,
  fetchMyRecognition,
  fetchMyRewards,
  readPurchaseEvaluation,
} from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { signPayload } from '@/server/signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from '@/server/submission';
import { actingAccessToken } from '@/test/session-token';
import { findPurchasePoints } from './actions';
import RewardsPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only-rewards-page-context',
  }),
}));
jest.mock('@/server/credential-fetch', () => ({
  ...jest.requireActual<typeof CredentialFetchModule>('@/server/credential-fetch'),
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
const originalStatementFixture = process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
const owner = { organizationId: 'ORG-A', userId: 'USR-A' };
const balance = { ...owner, totalPoints: 1234, lifetimeCreditMinor: '990001' };
const rewardsUrl = 'http://gateway.test:3000/v1/rewards/me';
const expandedUrl = rewardsUrl + '?limit=100';
const expandedParticipationUrl = rewardsUrl + '/participation?limit=100';
const purchasesUrl = rewardsUrl + '?triggerEvent=ORDER_COMPLETED&includeReservedPoints=true';
const expandedPurchasesUrl =
  expandedUrl + '&triggerEvent=ORDER_COMPLETED&includeReservedPoints=true';
const asOf = '2026-04-04T10:00:00.000Z';
const noRule = {
  ...owner,
  status: 'NO_RULE',
  asOf,
  spendable: false,
  score: null,
  rule: null,
  window: null,
  breakdown: [],
  recentFacts: [],
};
const usage = { triggerEvent: 'USAGE_RECORDED', weight: 7, maxPerWindow: 2 };
const maintenance = { triggerEvent: 'MAINTENANCE_COMPLETED', weight: 5, maxPerWindow: null };
const capped = { ...usage, facts: 4, counted: 2, contribution: 14 };
const uncapped = { ...maintenance, facts: 3, counted: 3, contribution: 15 };
const cappedFact = {
  triggerEvent: usage.triggerEvent,
  occurredAt: asOf,
  counted: false,
  effect: 0,
};
const countedFact = {
  triggerEvent: maintenance.triggerEvent,
  occurredAt: '2026-04-03T08:15:00.000Z',
  counted: true,
  effect: maintenance.weight,
};
const scored = {
  ...noRule,
  status: 'SCORED',
  score: 29,
  rule: {
    id: 'private-id',
    label: 'private-label',
    version: 1,
    createdAt: '2026-03-01T10:00:00.000Z',
    windowDays: 2,
    contributions: [usage, maintenance],
  },
  window: { from: '2026-04-02T10:00:00.000Z', to: asOf },
  breakdown: [capped, uncapped],
  recentFacts: [
    { ...cappedFact, sourceReference: 'private-usage' },
    { ...countedFact, sourceReference: 'private-maintenance', creditMinor: '990002' },
  ],
};
const noRecognition = {
  ...owner,
  asOf,
  status: 'NO_RULE',
  rule: null,
  basis: null,
  level: null,
  badges: [],
};
const recognitionRule = {
  id: 'private-rule',
  label: 'private-label',
  version: 3,
  basis: 'PARTICIPATION_SCORE',
  createdAt: scored.rule.createdAt,
};
const noBasis = {
  ...noRecognition,
  status: 'NO_BASIS',
  rule: recognitionRule,
  basis: { kind: recognitionRule.basis, value: null, participationRuleVersion: null },
};
const badge = { code: 'PRIVATE_BADGE', name: 'همیار', threshold: 20 };
const evaluated = {
  ...noBasis,
  status: 'EVALUATED',
  basis: { kind: recognitionRule.basis, value: 29, participationRuleVersion: 1 },
  level: { rank: 2, name: 'خبره', threshold: 25 },
  badges: [badge, { code: 'SECOND_BADGE', name: 'پیشگام', threshold: 29 }],
};
const byPoints = {
  ...evaluated,
  rule: { ...recognitionRule, basis: 'REWARD_POINTS_CUMULATIVE' },
  basis: { kind: 'REWARD_POINTS_CUMULATIVE', value: 1234, participationRuleVersion: null },
};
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
const rewardId = (index: number): string => 'RWD_' + String(index).padStart(26, '0');
const purchaseGrant = {
  ...grant,
  id: rewardId(500),
  triggerEvent: 'ORDER_COMPLETED',
  sourceReference: 'private-order-reference',
  points: 1200,
  monetised: false,
  journalId: null,
  creditAmountMinor: '0',
};
const recentWindow = Array.from({ length: 25 }, (_, index) => ({
  ...grant,
  id: rewardId(26 - index),
}));
const olderGrant = { ...grant, points: 47, grantedAt: '2026-03-01T10:00:00.000Z' };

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

function answer(
  data: unknown,
  status = 200,
  participation: unknown = noRule,
  participationStatus = 200,
  recognition: unknown = noRecognition,
  recognitionStatus = 200,
): void {
  gateway.mockImplementation(async (url) => {
    if (
      String(url) === rewardsUrl ||
      String(url) === purchasesUrl ||
      String(url).startsWith(purchasesUrl + '&outstandingStatus=') ||
      String(url).startsWith(purchasesUrl + '&outstandingCursor=') ||
      String(url).startsWith(
        rewardsUrl + '?limit=1&triggerEvent=ORDER_COMPLETED&includeReservedPoints=true',
      ) ||
      String(url).startsWith(purchasesUrl + '&ruleGrantId=') ||
      String(url).startsWith(purchasesUrl + '&granted') ||
      String(url).startsWith(expandedPurchasesUrl + '&granted') ||
      String(url).startsWith(expandedPurchasesUrl + '&discrepancy=') ||
      String(url).startsWith(rewardsUrl + '/purchase?grantId=') ||
      String(url) === expandedPurchasesUrl ||
      String(url).startsWith(expandedPurchasesUrl + '&cursor=') ||
      String(url) === expandedUrl ||
      String(url).startsWith(expandedUrl + '&cursor=')
    ) {
      return Response.json(data, { status });
    }
    if (String(url) === rewardsUrl + '/recognition') {
      if (recognition instanceof Error) throw recognition;
      return Response.json(recognition, { status: recognitionStatus });
    }
    if (String(url) !== rewardsUrl + '/participation' && String(url) !== expandedParticipationUrl)
      throw new Error('unexpected gateway path');
    if (participation instanceof Error) throw participation;
    return Response.json(participation, { status: participationStatus });
  });
}

function expectNoRewardMoney(html: string): void {
  // Signed link bodies are readable by the browser, even when the text is base64url.
  const bodies = Array.from(
    html.matchAll(
      /(?:[?&](?:amp;)?(?:cursor|detail|rule|evaluation|review|purchaseReturn)=|name="purchaseReturn" value=")([\w-]+)\./g,
    ),
    ([, body]) => Buffer.from(body ?? '', 'base64url').toString('utf8'),
  );
  expectNotDisclosed(
    [html, ...bodies],
    [
      'IRR',
      'ریال',
      balance.lifetimeCreditMinor,
      grant.creditAmountMinor,
      '۹۹۰۰۰۱',
      '۹۹۰۰۰۲',
      '۹۹۰٬۰۰۱',
      '۹۹۰٬۰۰۲',
      '990,001',
      '990,002',
    ],
  );
}

async function render(query: Record<string, string | string[] | undefined> = {}): Promise<string> {
  const html = renderToStaticMarkup(await RewardsPage({ searchParams: Promise.resolve(query) }));
  expectNoRewardMoney(html);
  expect(nonStandardSpelling(html)).toBeNull();
  return html;
}

function resetSigningInputs(): void {
  // Variable expiries and nonces can put "IRR" in a MAC. Keep real signing and
  // distinct form IDs while making the entire markup reproducible per test.
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(asOf));
  let nonceSequence = 0;
  jest.spyOn(crypto, 'randomBytes').mockImplementation((size: number) => {
    const nonce = Buffer.alloc(size);
    nonce.writeUInt32BE(++nonceSequence);
    return nonce;
  });
}

beforeEach(() => {
  resetSigningInputs();
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['rewards'] });
  jest.mocked(currentSession).mockReset().mockResolvedValue(member());
  gateway.mockReset();
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = originalProfile;
  if (originalStatementFixture === undefined)
    delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  else process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = originalStatementFixture;
});

it.each([
  '',
  '{',
  '{"provinceId":"test","modules":["parts"]}',
  '{"provinceId":"test","modules":["rewards","rewards"]}',
])('hides disabled or invalid profiles before session lookup (%s)', async (profile) => {
  process.env.RASTA_PROVINCE_PROFILE = profile;
  // The portal caches a validated profile for the lifetime of a deployment.
  await jest.isolateModulesAsync(async () => {
    const { default: page } = await import('./page');
    const readers = await import('@/server/rewards');
    const { currentSession: session } = await import('@/server/current-session');
    const { credentialFetch: request } = await import('@/server/credential-fetch');
    await expect(page({ searchParams: Promise.resolve({}) })).rejects.toThrow('not found');
    expect(session).not.toHaveBeenCalled();
    expect(await readers.fetchMyRewards(member())).toEqual({ kind: 'FORBIDDEN' });
    expect(await readers.fetchMyParticipation(member())).toEqual({ kind: 'FORBIDDEN' });
    expect(await readers.fetchMyParticipation(member(), 100)).toEqual({ kind: 'FORBIDDEN' });
    expect(await readers.fetchMyRecognition(member())).toEqual({ kind: 'FORBIDDEN' });
    expect(await readers.fetchMyIssuance(member())).toBeNull();
    expect(request).not.toHaveBeenCalled();
  });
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
  member(['SYSTEM_ADMIN']),
  member(['SUPPLIER', 'SYSTEM_ADMIN']),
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
    expect(await fetchMyParticipation(session, 100)).toEqual({ kind: 'FORBIDDEN' });
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('reads only the active user’s rewards, participation and recognition with uncached tenant GETs', async () => {
  expect(await fetchMyIssuance(member())).toBeNull();
  answer({ balance, rewards: [grant, { ...secondGrant, triggerEvent: 'MAINTENANCE_COMPLETED' }] });
  const html = await render();
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
    rewardsUrl,
    rewardsUrl + '/participation',
    rewardsUrl + '/recognition',
  ]);
  for (const [, init] of gateway.mock.calls) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
  }
  expect(html).toContain('dir="rtl"');
  expect(html).toContain('۱٬۲۳۴');
  expect(html).toContain('۱۵ امتیاز');
  expect(html).toContain('ثبت کارکرد');
  expect(html).toContain('تکمیل تعمیر و نگهداری');
  expect(html).toContain(grant.grantedAt);
  expect(html).not.toContain('نمایش تا ۱۰۰ مورد اخیر');
  expect(html).not.toMatch(/private-|99000|۹۹۰۰۰|IRR|USR-A|ORG-A/);
});

it('shows purchase points alongside activity grants and keeps the exact cumulative balance', async () => {
  const repair = { ...secondGrant, triggerEvent: maintenance.triggerEvent };
  answer({ balance, rewards: [grant, purchaseGrant, repair] });
  expect(await fetchMyRewards(member())).toStrictEqual({
    kind: 'OK',
    data: {
      balance: 1234,
      rewards: [
        { points: 15, grantedAt: asOf, triggerEvent: 'USAGE_RECORDED' },
        { points: 1200, grantedAt: asOf, triggerEvent: 'ORDER_COMPLETED' },
        { points: 15, grantedAt: asOf, triggerEvent: 'MAINTENANCE_COMPLETED' },
      ],
    },
  });
  const html = await render();
  expect(html).toContain('>۱٬۲۳۴</dd>');
  expect(html).toContain('ثبت کارکرد');
  expect(html).toContain('امتیاز خرید');
  expect(html).toContain('۱٬۲۰۰ امتیاز');
  expect(html).toContain('تکمیل تعمیر و نگهداری');
  expectNotDisclosed(html, [
    purchaseGrant.sourceReference,
    'private-',
    'ORDER_COMPLETED',
    balance.lifetimeCreditMinor,
    grant.creditAmountMinor,
    '۹۹۰۰۰',
    'IRR',
  ]);
});

describe('default reward history after a purchase reversal', () => {
  const purchase = { ...purchaseGrant, points: 10 };
  const zeroBalance = { ...balance, totalPoints: 0 };

  it('keeps the original ten-point grant visible at a zero balance', async () => {
    answer({ balance: zeroBalance, rewards: [purchase] });
    const html = await render();
    expect(html).toContain('موجودی فعلی امتیازهای من');
    expect(html).toContain('>۰</dd>');
    expect(html).toContain('امتیازهای اخیر');
    expect(html).toContain('امتیاز خرید');
    expect(html).toContain('>۱۰ امتیاز</strong>');
    expectNotDisclosed(html, [purchase.id, 'private-', 'ORDER_COMPLETED', 'ORG-A', 'USR-A']);
  });

  it('shows mixed grants while keeping the remaining activity balance', async () => {
    answer({ balance: { ...balance, totalPoints: grant.points }, rewards: [grant, purchase] });
    const html = await render();
    expect(html).toContain('>۱۵</dd>');
    expect(html).toContain('ثبت کارکرد');
    expect(html).toContain('>۱۵ امتیاز</strong>');
    expect(html).toContain('امتیاز خرید');
    expect(html).toContain('>۱۰ امتیاز</strong>');
    expect(html).not.toContain('>۲۵</dd>');
  });

  it('keeps a reversed purchase beyond the first 25 grants when expanding history', async () => {
    answer({
      balance: { ...balance, totalPoints: recentWindow.length * grant.points },
      rewards: [...recentWindow, { ...purchase, grantedAt: olderGrant.grantedAt }],
    });
    const html = await render({ ctx: pageContext(member()), limit: '100' });
    expect(html).toContain('>۳۷۵</dd>');
    expect(html.match(/ثبت کارکرد/g)).toHaveLength(recentWindow.length);
    expect(html).toContain('>۱۰ امتیاز</strong>');
  });

  it('refreshes the balance and renders the same grant once on replay', async () => {
    answer({ balance: { ...balance, totalPoints: purchase.points }, rewards: [purchase] });
    expect(await render()).toContain('>۱۰</dd>');
    answer({ balance: zeroBalance, rewards: [purchase] });
    for (const html of [await render(), await render()]) {
      expect(html).toContain('>۰</dd>');
      expect(html.match(/>۱۰ امتیاز<\/strong>/g)).toHaveLength(1);
    }
    const reads = gateway.mock.calls.filter(([url]) => String(url) === rewardsUrl);
    expect(reads).toHaveLength(3);
    for (const [, init] of reads) expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
  });
});

it.each([
  'UNION_ADMIN',
  'ORGANIZATION_ADMIN',
  'FLEET_MANAGER',
  'OPERATOR',
  'DRIVER',
  'SYSTEM_ADMIN',
])('projects only display fields for %s and accepts the subject fallback', async (role) => {
  const session =
    role === 'SYSTEM_ADMIN'
      ? member(['SUPPLIER'], { rasta_uid: undefined, realm_access: { roles: [role] } })
      : member([role], { rasta_uid: undefined });
  answer(
    {
      balance: { ...balance, userId: 'subject' },
      rewards: [{ ...grant, userId: 'subject' }],
    },
    200,
    { ...scored, userId: 'subject' },
    200,
    { ...evaluated, userId: 'subject' },
  );
  expect(await fetchMyRewards(session)).toEqual({
    kind: 'OK',
    data: {
      balance: 1234,
      rewards: [{ points: 15, grantedAt: grant.grantedAt, triggerEvent: grant.triggerEvent }],
    },
  });
  expect(await fetchMyParticipation(session)).toEqual({
    kind: 'OK',
    data: {
      status: 'SCORED',
      score: 29,
      window: scored.window,
      breakdown: [capped, uncapped],
      recentFacts: [cappedFact, countedFact],
    },
  });
  expect(await fetchMyRecognition(session)).toEqual({
    kind: 'OK',
    data: {
      status: 'EVALUATED',
      asOf,
      version: 3,
      basis: evaluated.basis,
      level: { name: 'خبره', threshold: 25 },
      badges: [
        { name: 'همیار', threshold: 20 },
        { name: 'پیشگام', threshold: 29 },
      ],
    },
  });
});

it('expands and collapses 26 grants without replacing the cumulative balance with a window sum', async () => {
  const history = [...recentWindow, olderGrant];
  gateway.mockImplementation(async (url) => {
    if (String(url) === rewardsUrl)
      return Response.json({ balance, rewards: history.slice(0, 25), nextCursor: history[24]?.id });
    if (String(url) === expandedUrl) return Response.json({ balance, rewards: history });
    if (String(url) === rewardsUrl + '/participation') return Response.json(noRule);
    if (String(url) === rewardsUrl + '/recognition') return Response.json(noRecognition);
    throw new Error('unexpected gateway path');
  });

  const initial = await render();
  const href = pageHref(member(), '/rewards', { limit: '100' });
  expect(initial).toContain(`href="${href.replace('&', '&amp;')}#recent-grants"`);
  const expanded = await render(
    Object.fromEntries(new URL(href, 'https://portal.test').searchParams),
  );
  expect(expanded).toContain('۴۷ امتیاز');
  expect(expanded).toContain(olderGrant.grantedAt);
  expect(expanded).toContain('نمایش فقط ۲۵ مورد اخیر');
  expect(expanded).toContain('href="/rewards#recent-grants"');
  const collapsed = await render();
  for (const html of [initial, collapsed]) {
    expect(html).toContain('نمایش تا ۱۰۰ مورد اخیر');
    expect(html).not.toContain('۴۷ امتیاز');
    const dates = Array.from(html.matchAll(/dateTime="([^"]+)"/gi), ([, instant]) => instant);
    expect(dates).toEqual(recentWindow.map(({ grantedAt }) => grantedAt));
  }
  for (const html of [initial, expanded, collapsed]) {
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expect(html.match(/۱۵ امتیاز/g)).toHaveLength(25);
    expect(html).not.toMatch(/private-|99000|۹۹۰۰۰|IRR|USR-A|ORG-A/);
  }
  const reads = gateway.mock.calls.filter(([url]) =>
    [rewardsUrl, expandedUrl].includes(String(url)),
  );
  expect(reads.map(([url]) => String(url))).toEqual([rewardsUrl, expandedUrl, rewardsUrl]);
  for (const [, init] of reads) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
  }
});

it.each([
  { ...olderGrant, organizationId: 'ORG-B' },
  { ...olderGrant, userId: 'USR-B' },
  { ...olderGrant, id: recentWindow[0]?.id },
  { ...olderGrant, points: 0 },
])('withholds the entire expanded result when grant 26 is inconsistent (case %#)', async (row) => {
  answer({ balance, rewards: [...recentWindow, row] });
  const html = await render({ ctx: pageContext(member()), limit: '100' });
  expect(String(gateway.mock.calls[0]?.[0])).toBe(expandedUrl);
  expect(html).toContain('دریافت امتیازها ممکن نشد');
  expect(html).not.toMatch(/۱٬۲۳۴|ثبت کارکرد|۴۷ امتیاز|private-|ORG-B|USR-B/);
});

it('accepts 100 distinct grants and rejects a 101st grant', async () => {
  const rewards = Array.from({ length: 100 }, (_, id) => ({ ...grant, id: String(id), points: 1 }));
  const query = { ctx: pageContext(member()), limit: '100' };
  answer({ balance, rewards });
  expect((await render(query)).match(/ثبت کارکرد/g)).toHaveLength(100);
  answer({ balance, rewards: [...rewards, olderGrant] });
  expect(await render(query)).toContain('دریافت امتیازها ممکن نشد');
});

const fullPage = Array.from({ length: 100 }, (_, index) => ({
  ...grant,
  id: rewardId(101 - index),
  points: 1,
}));

const singlePurchase = {
  ...owner,
  triggerEvent: 'ORDER_COMPLETED',
  grossPoints: 1200,
  orderCount: 1,
  byRule: [{ ruleGrantId: purchaseGrant.id, grossPoints: 1200, grantCount: 1 }],
};
const twiceRewarded = {
  ...singlePurchase,
  grossPoints: 1215,
  byRule: [...singlePurchase.byRule, { ruleGrantId: rewardId(1), grossPoints: 15, grantCount: 1 }],
};

function detailToken(html: string): string {
  const match = html.match(/href="([^"]*[?&](?:amp;)?detail=[^"]+)"/);
  if (!match?.[1]) throw new Error('Missing purchase link');
  const url = new URL(match[1].replaceAll('&amp;', '&'), 'http://portal.test');
  const token = url.searchParams.get('detail');
  if (!token) throw new Error('Missing detail token');
  return token;
}

const grantDates = { grantedFrom: '2026-03-01', grantedThrough: '2026-03-01' };

describe('Tehran purchase period comparison', () => {
  const query = {
    ctx: pageContext(member()),
    history: 'purchases',
    ...grantDates,
    compareFrom: '2026-04-01',
    compareThrough: '2026-04-07',
  };
  const first = {
    balance,
    purchaseSummary: singlePurchase,
    rewards: [{ ...purchaseGrant, grantedAt: '2026-02-28T20:30:00.000Z' }],
  };
  const second = {
    balance: { ...balance, totalPoints: 8765 },
    rewards: [{ ...purchaseGrant, id: rewardId(4), points: 17 }],
    nextCursor: rewardId(4),
    purchaseSummary: {
      ...singlePurchase,
      grossPoints: 47,
      orderCount: 2,
      byRule: [{ ruleGrantId: purchaseGrant.id, grossPoints: 47, grantCount: 2 }],
    },
  };
  const empty = {
    balance,
    purchaseSummary: { ...singlePurchase, grossPoints: 0, orderCount: 0, byRule: [] },
    rewards: [],
  };
  const secondUrl = rewardsUrl + '?limit=1&triggerEvent=ORDER_COMPLETED&includeReservedPoints=true';

  function answerPeriods(data: unknown, status = 200, primary: unknown = first): void {
    answer(primary);
    const fallback = gateway.getMockImplementation();
    if (!fallback) throw new Error('Missing gateway fixture');
    gateway.mockImplementation(async (...args) =>
      String(args[0]).startsWith(secondUrl) ? Response.json(data, { status }) : fallback(...args),
    );
  }

  async function selectedRule(): Promise<string> {
    answer(first);
    const token = ruleToken(
      await render({ ctx: query.ctx, history: query.history, ...grantDates }),
    );
    gateway.mockClear();
    return token;
  }

  function comparisonSection(html: string): string {
    const section = html.match(/<section aria-label="مقایسهٔ امتیاز خرید"[^]*?<\/section>/)?.[0];
    if (!section) throw new Error('Missing comparison section');
    return section;
  }

  it('uses the same signed rule and whole summaries for unequal periods in a mobile-first layout', async () => {
    const rule = await selectedRule();
    answerPeriods(second);
    const html = await render({ ...query, rule });
    const urls = gateway.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('?'));
    expect(urls).toEqual([
      purchasesUrl +
        '&grantedFrom=2026-03-01&grantedThrough=2026-03-01&ruleGrantId=' +
        purchaseGrant.id,
      secondUrl +
        '&grantedFrom=2026-04-01&grantedThrough=2026-04-07&ruleGrantId=' +
        purchaseGrant.id,
    ]);
    const section = comparisonSection(html);
    expect(html).toContain('href="#purchase-periods"');
    expect(section).toContain('id="purchase-periods"');
    const fields = html.match(/<fieldset[^]*?name="compareThrough"[^]*?<\/fieldset>/)?.[0];
    expect(fields).toMatch(/grid-cols-1[^"]*sm:grid-cols-2/);
    expect(section).toMatch(/grid-cols-1[^"]*lg:grid-cols-2/);
    expect(section).toContain('(۱ روز)');
    expect(section).toContain('(۷ روز)');
    expect(section.match(/امتیاز خرید از قاعدهٔ انتخابی/g)).toHaveLength(2);
    expect(Array.from(section.matchAll(/<dd[^>]*>([^<]+)<\/dd>/g), (m) => m[1])).toEqual([
      '۱٬۲۰۰',
      '۱',
      '۴۷',
      '۲',
    ]);
    expect(html).toContain('۱٬۲۳۴');
    expect(html).not.toMatch(/۸٬۷۶۵|private-|RWD_|ORG-A|USR-A/);
    expect(html).toContain('compareFrom=2026-04-01&amp;compareThrough=2026-04-07');
  });

  it('renders four zero totals only for two confirmed empty summaries', async () => {
    answer(empty);
    const section = comparisonSection(await render(query));
    expect(section.match(/>۰<\/dd>/g)).toHaveLength(4);
    expect(section).not.toContain('role="alert"');
    expect(section).not.toContain('نمایش خریدهای قاعده');
  });

  it('keeps an empty period independent of the other period’s rule ranks', async () => {
    answerPeriods(empty);
    const section = comparisonSection(await render(query));
    expect(section).toContain('نمایش خریدهای قاعدهٔ ۱ در بازهٔ اول');
    expect(section).toContain('در بازهٔ دوم پاداشی با این فیلترها ثبت نشده است');
    expect(section).not.toContain('نمایش خریدهای قاعدهٔ ۱ در بازهٔ دوم');

    answerPeriods(second, 200, empty);
    const reversed = comparisonSection(await render(query));
    expect(reversed).not.toContain('نمایش خریدهای قاعدهٔ ۱ در بازهٔ اول');
    expect(reversed).toContain('نمایش خریدهای قاعدهٔ ۱ در بازهٔ دوم');
  });

  it('retries in place, opens the second period’s own signed rule from page one and returns', async () => {
    const filters = { limit: '100', discrepancy: 'points' };
    const paged = { ...query, ...filters, cursor: rewardId(501) };
    const anchor = rewardId(4);
    const otherRule = {
      ...second,
      purchaseSummary: {
        ...second.purchaseSummary,
        byRule: [{ ruleGrantId: anchor, grossPoints: 47, grantCount: 2 }],
      },
      rewards: [{ ...purchaseGrant, id: anchor, ruleId: 'private-other-rule', points: 17 }],
    };
    answerPeriods(otherRule, 503, filteredPage);
    const failed = comparisonSection(await render(paged));
    expect(failed).toContain('دریافت آمار بازهٔ دوم ممکن نشد');
    expect(failed).not.toContain('نمایش خریدهای قاعدهٔ ۱ در بازهٔ دوم');
    const retry = purchaseFilterQuery(failed, 'تلاش دوباره');
    expect(retry).toEqual(paged);

    answerPeriods(otherRule, 200, filteredPage);
    const section = comparisonSection(await render(retry));
    expect(section).toMatch(/ناخالص.*تفکیک قاعده در بازهٔ اول.*۱٬۲۱۰ امتیاز.*۲ پاداش/);
    expect(section).toMatch(/ناخالص.*تفکیک قاعده در بازهٔ دوم.*۴۷ امتیاز.*۲ پاداش/);
    expect(section).not.toMatch(/۸٬۷۶۵|private-|RWD_|ORG-A|USR-A/);
    const original = purchaseFilterQuery(section, 'نمایش خریدهای قاعدهٔ ۱ در بازهٔ اول');
    expect(original).toEqual({ ...query, ...filters, rule: expect.any(String) });
    const selected = purchaseFilterQuery(section, 'نمایش خریدهای قاعدهٔ ۱ در بازهٔ دوم');
    const swapped = {
      ctx: query.ctx,
      history: query.history,
      ...filters,
      grantedFrom: query.compareFrom,
      grantedThrough: query.compareThrough,
      compareFrom: query.grantedFrom,
      compareThrough: query.grantedThrough,
    };
    expect(selected).toEqual({ ...swapped, rule: expect.any(String) });
    expect(selected.rule).not.toBe(original.rule);

    const older = {
      ...otherRule.rewards[0],
      id: rewardId(3),
      sourceReference: 'private-older-order',
      grantedAt: '2026-04-02T10:00:00.000Z',
      points: 30,
    };
    gateway.mockClear();
    answerPeriods(empty, 200, {
      ...otherRule,
      nextCursor: undefined,
      rewards: [...otherRule.rewards, older],
      balance: { ...balance, totalPoints: 7 },
    });
    const opened = await render(selected);
    expect(
      gateway.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('?')),
    ).toEqual([
      expandedPurchasesUrl +
        '&discrepancy=points&grantedFrom=2026-04-01&grantedThrough=2026-04-07&ruleGrantId=' +
        anchor,
      secondUrl +
        '&discrepancy=points&grantedFrom=2026-03-01&grantedThrough=2026-03-01&ruleGrantId=' +
        anchor,
    ]);
    expect(opened).toContain('>۷</dd>');
    expect(comparisonSection(opened)).toContain('>۴۷</dd>');
    expect(opened).toContain('۳۰ امتیاز');
    expect(opened).not.toMatch(/به تفکیک قاعده|private-|RWD_|ORG-A|USR-A/);
    expect(purchaseFilterQuery(opened, 'نمایش همهٔ قواعد')).toEqual(swapped);
    const back = purchaseFilterQuery(opened, 'جابه‌جایی بازه‌ها');
    expect(back).toEqual({ ...query, ...filters, rule: selected.rule });
    answerPeriods(otherRule, 200, empty);
    expect(purchaseFilterQuery(await render(back), 'نمایش همهٔ قواعد')).toEqual({
      ...query,
      ...filters,
    });
  });

  it('counts one distinct order when two rules grant points on the same purchase', async () => {
    answerPeriods({
      balance,
      purchaseSummary: twiceRewarded,
      rewards: [
        purchaseGrant,
        { ...purchaseGrant, id: rewardId(1), ruleId: 'private-second-rule', points: 15 },
      ],
    });
    const section = comparisonSection(await render(query));
    expect(section).toContain('۱٬۲۱۵');
    expect(section.match(/>۱<\/dd>/g)).toHaveLength(2);
    expect(section).toMatch(/قاعدهٔ ۲<.*۱۵ امتیاز.*۱ پاداش.*نمایش خریدهای قاعدهٔ ۲ در بازهٔ دوم/);
    expect(section).not.toMatch(/private-|RWD_|ORG-A|USR-A/);
  });

  it.each([
    ['unavailable', 503, second],
    [
      'another tenant',
      200,
      { ...second, purchaseSummary: { ...second.purchaseSummary, organizationId: 'ORG-B' } },
    ],
    [
      'another rule',
      200,
      {
        ...second,
        purchaseSummary: {
          ...second.purchaseSummary,
          byRule: [{ ruleGrantId: rewardId(9), grossPoints: 47, grantCount: 2 }],
        },
      },
    ],
    [
      'outside Tehran dates',
      200,
      { ...second, rewards: [{ ...second.rewards[0], grantedAt: '2026-04-07T20:30:00.000Z' }] },
    ],
  ] as const)(
    'keeps the first result and a scoped retry for a second response from %s',
    async (_, status, payload) => {
      const rule = await selectedRule();
      answerPeriods(payload, status);
      const section = comparisonSection(await render({ ...query, rule }));
      expect(section).toContain('دریافت آمار بازهٔ دوم ممکن نشد');
      expect(section).toContain('۱٬۲۰۰');
      expect(section).not.toMatch(/>۰<|۴۷|ORG-B|private-|RWD_/);
      expect(section).toContain('compareThrough=2026-04-07');
      expect(section).toContain('rule=' + rule);
    },
  );

  it('keeps a verified rule on primary failure without starting a second read', async () => {
    const rule = await selectedRule();
    answer({ ...first, purchaseSummary: null });
    const html = await render({ ...query, rule });
    expect(html).toContain('دریافت امتیازها ممکن نشد');
    expect(html).toContain('rule=' + rule);
    expect(gateway.mock.calls.filter(([url]) => String(url).includes('grantedFrom='))).toHaveLength(
      1,
    );
  });

  it.each([403, 404])('fails closed on a denied comparison (%i)', async (status) => {
    answerPeriods(second, status);
    await expect(render(query)).rejects.toThrow('not found');
  });

  it.each([
    { compareThrough: '' },
    { compareFrom: '2026-04-08' },
    { compareFrom: '2026-02-30' },
    { compareFrom: [query.compareFrom, query.compareFrom] },
    { grantedFrom: '' },
  ])('skips the second read for invalid or incomplete dates %j', async (invalid) => {
    answer(first);
    const html = await render({ ...query, ...invalid });
    expect(html).toContain('برای مقایسه دو بازهٔ کامل وارد کنید');
    expect(html).not.toContain('مقایسهٔ امتیاز خرید');
    expect(gateway.mock.calls.some(([url]) => String(url).startsWith(secondUrl))).toBe(false);
  });

  it('keeps an incomplete comparison editable but out of the signed purchase link', async () => {
    answer(first);
    const html = await render({ ...query, grantedFrom: '', grantedThrough: '' });
    expect(html).toContain(query.compareFrom);
    expect(html).toContain(query.compareThrough);
    expect(purchaseFilterQuery(html, 'همهٔ پاداش‌های این خرید')).toEqual({
      ctx: query.ctx,
      history: query.history,
      detail: detailToken(html),
    });
  });

  it('drops stale comparison state and refuses a replayed rule after an organization switch', async () => {
    const rule = await selectedRule();
    answerPeriods(second);
    const drillDown = purchaseFilterQuery(
      await render(query),
      'نمایش خریدهای قاعدهٔ ۱ در بازهٔ دوم',
    );
    gateway.mockClear();
    const switched = {
      ...member(),
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
        sub: 'subject',
        rasta_uid: owner.userId,
      }),
    };
    jest.mocked(currentSession).mockResolvedValue(switched);
    answer({ balance: null, rewards: [] });
    for (const selection of [{ ...query, rule }, drillDown]) {
      for (const ctx of [query.ctx, pageContext(switched)]) {
        const html = await render({ ...selection, ctx });
        expect(html).not.toContain(selection.rule);
        expect(html).not.toMatch(/مقایسهٔ امتیاز خرید|compareFrom|۱٬۲۰۰|ORG-A/);
      }
    }
    expect(gateway.mock.calls.some(([url]) => String(url).includes('triggerEvent='))).toBe(false);
  });
});

const orderId = 'ORD_' + '1'.repeat(26);

async function submit(form: FormData): Promise<URL> {
  try {
    await findPurchasePoints(form);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('/rewards?')) {
      return new URL(error.message, 'http://portal.test');
    }
    throw error;
  }
  throw new Error('Expected rewards redirect');
}

function renderedLookup(html: string): FormData {
  const form = new FormData();
  const markup =
    html.match(/<form\b[\s\S]*?<\/form>/g)?.find((item) => item.includes('name="orderId"')) ?? '';
  for (const [, name, value] of markup.matchAll(
    /name="(csrf|submission|purchaseReturn)" value="([^"]+)"/g,
  )) {
    if (name && value) form.set(name, value);
  }
  form.set('orderId', orderId);
  return form;
}

describe('exact purchase lookup', () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };

  function formFor(id: string, session = member()): FormData {
    const form = new FormData();
    form.set(CSRF_FIELD, session.csrfToken);
    form.set(SUBMISSION_FIELD, mintSubmissionId(session));
    form.set('orderId', id);
    return form;
  }

  const evaluationRef = 'a'.repeat(64);
  const history = { ...query, limit: '1' };
  const rawCursor = Buffer.from(grant.grantedAt).toString('base64url') + '5'.repeat(64);
  const emptyHistory = {
    balance: null,
    rewards: [],
    purchaseSummary: { ...singlePurchase, grossPoints: 0, orderCount: 0, byRule: [] },
  };

  async function olderHistory(
    outstandingStatus?: 'unposted',
  ): Promise<typeof history & { outstandingCursor: string; outstandingStatus?: 'unposted' }> {
    const params = { ...history, ...(outstandingStatus && { outstandingStatus }) };
    answer({
      ...emptyHistory,
      outstandingPurchases: Array.from({ length: 5 }, (_, index) => ({
        ...pendingPurchase,
        evaluationRef: String(index + 1).repeat(64),
      })),
      nextOutstandingCursor: rawCursor,
    });
    const first = await render(params);
    expect(first).toContain('۱۴۰۵/۰۱/۱۵ ۱۳:۳۰</time> به وقت تهران');
    const outstandingCursor = first.match(/outstandingCursor=([\w.-]+)/)?.[1];
    if (!outstandingCursor) throw new Error('Missing older evaluations link');
    expect(first).not.toContain(rawCursor);
    gateway.mockClear();
    return { ...params, outstandingCursor };
  }

  async function pendingForm(
    params: Record<string, string> = history,
    hasReservedPoints = false,
  ): Promise<FormData> {
    answer({
      ...emptyHistory,
      outstandingPurchases: [{ ...pendingPurchase, evaluationRef }],
    });
    const html = await render(params);
    expectNotDisclosed(html, [rawCursor, evaluationRef, orderId]);
    expect(html).toContain('بررسی دوبارهٔ امتیاز این خرید');
    expect(html).not.toMatch(/detail=|موجودی فعلی امتیازهای من/);
    if (params.evaluation) {
      expect(html).toContain('در زمان جست‌وجو، امتیازی برای آن ثبت نشده بود.');
      expect(html.includes('۲۰ امتیاز رزرو شده بود و در موجودی شما لحاظ نشده بود.')).toBe(
        hasReservedPoints,
      );
    }
    return renderedRecheck(html);
  }

  function renderedRecheck(html: string): FormData {
    const markup =
      html.match(/<form\b[\s\S]*?<\/form>/g)?.find((item) => item.includes('name="recheck"')) ?? '';
    const form = new FormData();
    for (const [, name, value] of markup.matchAll(
      /name="(csrf|submission|recheck)" value="([^"]+)"/g,
    )) {
      if (name && value) form.set(name, value);
    }
    expect(form.has('recheck')).toBe(true);
    gateway.mockClear();
    return form;
  }

  async function partialForm(params: Record<string, string>): Promise<FormData> {
    answer({
      balance,
      rewards: [purchaseGrant],
      purchaseSummary: singlePurchase,
      outstandingPurchases: [
        { ...pendingPurchase, outstandingRuleCount: 1, matchedGrantId: purchaseGrant.id },
      ],
    });
    const html = await render(params);
    const row = html.match(/id="outstanding-purchases"[\s\S]*?<\/li>/)?.[0] ?? '';
    expect(row).toContain('امتیازهای ثبت‌شدهٔ این خرید');
    expect(row).toContain('بررسی دوبارهٔ امتیاز این خرید');
    expect(row).not.toContain('برای این ارزیابی هنوز امتیازی ثبت نشده است.');
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expect(html).not.toContain('۱٬۲۱۵');
    const form = renderedRecheck(row);
    const payload = String(form.get('recheck')).split('.')[0] ?? '';
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({
      detail: detailToken(row),
      limit: 1,
      outstandingCursor: params.outstandingCursor,
      outstandingStatus: params.outstandingStatus,
      exp: expect.any(Number),
    });
    return form;
  }

  it('links to the first actionable oldest purchase across posting states and equivalent instants', async () => {
    const older = await olderHistory();
    const evaluatedAt = '2026-03-31T21:30:00.000Z';
    answer({
      balance,
      rewards: [purchaseGrant],
      purchaseSummary: singlePurchase,
      outstandingSummary: {
        ...owner,
        triggerEvent: purchaseGrant.triggerEvent,
        orderCount: 9,
        outstandingPoints: null,
      },
      outstandingPurchases: [
        { ...pendingPurchase, evaluatedAt: '2026-03-31T21:30:00.001Z', evaluationRef },
        { ...pendingPurchase, evaluatedAt },
        {
          ...pendingPurchase,
          evaluatedAt: '2026-04-01T01:00:00.000+03:30',
          matchedGrantId: purchaseGrant.id,
        },
        { ...pendingPurchase, evaluatedAt, evaluationRef: 'b'.repeat(64) },
      ],
    });
    const html = await render(older);
    expect(html).toMatch(/تعداد خریدهای با امتیاز ثبت‌نشده.*?>۹<\/dd>/);
    expect(html).toContain('نامشخص');
    expect(html.match(/قدیمی‌ترین ارزیابی خرید در این صفحه/g)).toHaveLength(1);
    expect(html).toContain('۱۴۰۵/۰۱/۱۲ ۰۱:۰۰</time> به وقت تهران');
    const shortcut = purchaseFilterQuery(html, 'مشاهدهٔ امتیازهای ثبت‌شدهٔ این خرید');
    expect(shortcut).toEqual({ ...older, detail: expect.any(String) });
    expect(shortcut).toEqual(purchaseFilterQuery(html, 'امتیازهای ثبت‌شدهٔ این خرید'));
    expectNotDisclosed(html, [purchaseGrant.id, rawCursor, evaluationRef, orderId]);
  });

  it('reuses the oldest row form on a filtered continuation and keeps its scope on retry', async () => {
    const older = await olderHistory('unposted');
    const evaluatedAt = '2026-03-31T21:30:00.000Z';
    const rows = [
      { ...pendingPurchase, evaluationRef: 'b'.repeat(64) },
      { ...pendingPurchase, evaluatedAt, evaluationRef },
      { ...pendingPurchase, evaluatedAt, evaluationRef: 'c'.repeat(64) },
    ];
    answer({ ...emptyHistory, outstandingPurchases: rows });
    const html = await render(older);
    expect(html).toContain('۱۴۰۵/۰۱/۱۲ ۰۱:۰۰</time> به وقت تهران');
    expect(html.match(/name="recheck"/g)).toHaveLength(rows.length);
    expect(html).toContain('form="oldest-outstanding-recheck"');
    const forms = html.match(/<form\b[^>]*id="oldest-outstanding-recheck"[^>]*>[\s\S]*?<\/form>/g);
    expect(forms).toHaveLength(1);
    const form = renderedRecheck(forms?.[0] ?? '');
    gateway.mockClear();
    gateway.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const failed = await submit(form);
    expect(Object.fromEntries(failed.searchParams)).toEqual({ ...older, lookup: 'unavailable' });
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: purchaseGrant.id }));
    const retried = await submit(form);
    expect(Object.fromEntries(retried.searchParams)).toEqual({
      ...older,
      detail: expect.any(String),
    });
    expect(gateway).toHaveBeenCalledTimes(2);
    for (const [, init] of gateway.mock.calls) {
      expect(init?.body).toBe(JSON.stringify({ evaluationRef, evaluatedAt }));
      expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG-A');
    }
    expectNotDisclosed(
      [html, failed.href, retried.href],
      [rawCursor, evaluationRef, purchaseGrant.id],
    );
  });

  it('reads a second posting on replayable partial rechecks and keeps the outstanding page', async () => {
    const older = await olderHistory();
    const form = await partialForm(older);
    const { id, triggerEvent, points, grantedAt } = purchaseGrant;
    const row = { ...owner, id, triggerEvent, points, grantedAt, matchesEvaluation: true };
    answer({
      ...owner,
      totalPoints: 1249,
      grossPoints: 1215,
      grants: [{ ...row, id: rewardId(1), points: 15 }, row],
      outstandingRuleCount: 0,
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const url = await submit(form);
      const params = Object.fromEntries(url.searchParams);
      expect(params).toEqual({ ...older, detail: expect.any(String) });
      const detail = await render(params);
      expect(detail).toContain('>۱٬۲۴۹</dd>');
      expect(detail).toMatch(
        /جمع ناخالص امتیازهای این خرید.*۱٬۲۱۵ امتیاز.*تعداد قواعدی.*>۰<\/strong>.*۱۵ امتیاز.*۱٬۲۰۰ امتیاز/,
      );
      expect(purchaseFilterQuery(detail, 'بازگشت به سابقهٔ خریدها')).toEqual(older);
      expectNotDisclosed([url.href, detail], [rawCursor, orderId, id, rewardId(1), 'private-']);
    }
    const reads = [
      rewardsUrl + '/purchase?grantId=' + id + '&includeReservedPoints=true',
      rewardsUrl + '/participation',
      rewardsUrl + '/recognition',
    ];
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([...reads, ...reads]);
    for (const [, init] of gateway.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
    }
  });

  it('rechecks an empty evaluation without awarding points and opens a later grant in the same history', async () => {
    let form = await pendingForm();
    for (let attempt = 0; attempt < 2; attempt++) {
      const hasReservedPoints = attempt === 0;
      gateway.mockResolvedValueOnce(
        Response.json({
          ...owner,
          grantId: null,
          evaluation: 'EVALUATED',
          outstandingRuleCount: 2,
          ...(hasReservedPoints && { outstandingPoints: 20 }),
        }),
      );
      const url = await submit(form);
      expect(gateway).toHaveBeenCalledTimes(1);
      const request = gateway.mock.calls[0];
      expect(String(request?.[0])).toBe(rewardsUrl + '/purchase/lookup?includeReservedPoints=true');
      expect(request?.[1]).toMatchObject({
        method: 'POST',
        body: JSON.stringify({ evaluationRef, evaluatedAt: pendingPurchase.evaluatedAt }),
      });
      const params = Object.fromEntries(url.searchParams);
      expect(params).toEqual({ ...history, evaluation: expect.any(String) });
      form = await pendingForm(params, hasReservedPoints);
    }
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: purchaseGrant.id }));
    const url = await submit(form);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ...history,
      detail: expect.any(String),
    });
    expectNotDisclosed(url.href, [evaluationRef, purchaseGrant.id, orderId]);
    answer({
      ...owner,
      totalPoints: balance.totalPoints,
      grossPoints: 1200,
      grants: [
        {
          ...owner,
          id: purchaseGrant.id,
          points: 1200,
          grantedAt: purchaseGrant.grantedAt,
          triggerEvent: 'ORDER_COMPLETED',
        },
      ],
    });
    const page = await render(Object.fromEntries(url.searchParams));
    expect(page).toContain('بازگشت به سابقهٔ خریدها');
    expect(page).toContain(
      pageHref(member(), '/rewards#recent-grants', { history: 'purchases', limit: '1' }).replaceAll(
        '&',
        '&amp;',
      ),
    );
    expect(page).toContain('۱٬۲۰۰ امتیاز');
    expectNotDisclosed(page, [orderId, purchaseGrant.id, evaluationRef, 'private-reversal']);
  });

  it('keeps an older evaluation page through recheck, posting, detail and an empty return', async () => {
    const older = await olderHistory();
    const form = await pendingForm(older);
    gateway.mockResolvedValueOnce(
      Response.json({ ...owner, grantId: null, evaluation: 'EVALUATED', outstandingRuleCount: 2 }),
    );
    const pending = await submit(form);
    expect(gateway.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({ evaluationRef, evaluatedAt: pendingPurchase.evaluatedAt }),
    );
    const params = Object.fromEntries(pending.searchParams);
    expect(params).toEqual({ ...older, evaluation: expect.any(String) });
    const retry = await pendingForm(params);
    const { id, triggerEvent, points, grantedAt } = purchaseGrant;
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: id }));
    const posted = await submit(retry);
    expect(Object.fromEntries(posted.searchParams)).toEqual({
      ...older,
      detail: expect.any(String),
    });
    answer({
      ...owner,
      totalPoints: balance.totalPoints,
      grossPoints: points,
      grants: [{ ...owner, id, triggerEvent, points, grantedAt }],
    });
    const detail = await render(Object.fromEntries(posted.searchParams));
    expect(detail).toContain('۱٬۲۰۰ امتیاز');
    const returned = purchaseFilterQuery(detail, 'بازگشت به سابقهٔ خریدها');
    expect(returned).toEqual(older);
    gateway.mockClear();
    answer({
      balance,
      rewards: [purchaseGrant],
      purchaseSummary: singlePurchase,
      outstandingPurchases: [],
    });
    const empty = await render(returned);
    expect(String(gateway.mock.calls[0]?.[0])).toBe(
      rewardsUrl +
        '?limit=1&triggerEvent=ORDER_COMPLETED&includeReservedPoints=true&outstandingCursor=' +
        rawCursor,
    );
    expect(empty).toContain('خرید دیگری با امتیاز ثبت‌نشده باقی نمانده است.');
    expect(empty).not.toContain('name="recheck"');
    expect(empty).toContain(
      pageHref(member(), '/rewards#outstanding-purchases', {
        history: history.history,
        limit: history.limit,
      }).replaceAll('&', '&amp;'),
    );
    expectNotDisclosed(
      [pending.href, posted.href, detail, empty],
      [rawCursor, evaluationRef, id, orderId],
    );
  });

  it('keeps the filtered page through posting and lets members switch to the partial list', async () => {
    const older = await olderHistory('unposted');
    const form = await pendingForm(older);
    const { id, triggerEvent, points, grantedAt } = purchaseGrant;
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: id }));
    const posted = await submit(form);
    expect(Object.fromEntries(posted.searchParams)).toEqual({
      ...older,
      detail: expect.any(String),
    });
    answer({
      ...owner,
      totalPoints: balance.totalPoints,
      grossPoints: points,
      grants: [{ ...owner, id, triggerEvent, points, grantedAt }],
    });
    const detail = await render(Object.fromEntries(posted.searchParams));
    const returned = purchaseFilterQuery(detail, 'بازگشت به سابقهٔ خریدها');
    expect(returned).toEqual(older);
    gateway.mockClear();
    answer({
      balance,
      rewards: [purchaseGrant],
      purchaseSummary: singlePurchase,
      outstandingSummary: { ...owner, triggerEvent, orderCount: 1, outstandingPoints: 15 },
      outstandingPurchases: [],
    });
    const empty = await render(returned);
    expect(String(gateway.mock.calls[0]?.[0])).toBe(
      rewardsUrl +
        '?limit=1&triggerEvent=ORDER_COMPLETED&includeReservedPoints=true&outstandingStatus=unposted&outstandingCursor=' +
        rawCursor,
    );
    expect(empty).toContain('در این صفحه خریدی با وضعیت انتخاب‌شده وجود ندارد.');
    expect(empty).not.toMatch(/قدیمی‌ترین ارزیابی خرید|oldest-outstanding-recheck/);
    expect(empty).toMatch(/تعداد خریدهای با امتیاز ثبت‌نشده.*?>۱<\/dd>/);
    expect(empty).not.toContain('name="recheck"');
    for (const outstandingStatus of [undefined, 'unposted', 'partial']) {
      expect(empty).toContain(
        pageHref(member(), '/rewards#outstanding-purchases', {
          history: history.history,
          limit: history.limit,
          outstandingStatus,
        }).replaceAll('&', '&amp;'),
      );
    }
    const partial = { ...history, outstandingStatus: 'partial' };
    const recheck = await partialForm(partial);
    expect(Object.fromEntries((await submit(recheck)).searchParams)).toEqual({
      ...partial,
      detail: expect.any(String),
    });
    expectNotDisclosed([posted.href, detail, empty], [rawCursor, evaluationRef, id, orderId]);
  });

  it('rejects switched, malformed and cross-member outstanding filters before history reads', async () => {
    const { outstandingCursor } = await olderHistory('unposted');
    const invalid = 'پیوند سابقه امتیازها معتبر نیست';
    for (const params of [
      { ...history, outstandingCursor },
      { ...history, outstandingCursor, outstandingStatus: 'partial' },
      { ...query, outstandingStatus: 'unknown' },
      { ...query, outstandingStatus: ['partial', 'unposted'] },
      { ...query, outstandingStatus: 'unposted', grantedFrom: '2026-01-01' },
      { ...query, outstandingStatus: 'partial', discrepancy: 'points' },
      { ctx: query.ctx, outstandingStatus: 'partial' },
    ])
      expect(await render(params)).toContain(invalid);
    const otherMember = {
      ...member(['DRIVER'], { sub: 'another', rasta_uid: 'USR-B' }),
      subject: 'another',
    };
    jest.mocked(currentSession).mockResolvedValue(otherMember);
    expect(
      await render({
        ...history,
        ctx: pageContext(otherMember),
        outstandingCursor,
        outstandingStatus: 'unposted',
      }),
    ).toContain(invalid);
    expect(gateway.mock.calls.some(([url]) => String(url).startsWith(rewardsUrl + '?'))).toBe(
      false,
    );
  });

  it('withholds inconsistent filtered responses even when the grant is owned', async () => {
    for (const [outstandingStatus, row] of [
      ['partial', { ...pendingPurchase, evaluationRef }],
      ['unposted', { ...pendingPurchase, matchedGrantId: purchaseGrant.id }],
      ['unposted', pendingPurchase],
    ] as const) {
      answer({
        balance,
        rewards: [purchaseGrant],
        purchaseSummary: singlePurchase,
        outstandingPurchases: [row],
      });
      const html = await render({ ...query, outstandingStatus });
      expect(html).toContain('دریافت امتیازها ممکن نشد');
      expect(html).not.toContain('name="recheck"');
    }
  });

  it('rejects an expired page even when its later recheck form is still valid', async () => {
    const older = await olderHistory();
    const minute = 60_000;
    const pageLifetime = 60 * minute;
    jest.mocked(Date.now).mockReturnValue(Date.parse(asOf) + minute);
    const form = await pendingForm(older);
    jest.mocked(Date.now).mockReturnValue(Date.parse(asOf) + pageLifetime + 1000);
    const rejected = await submit(form);
    expect(Object.fromEntries(rejected.searchParams)).toEqual({ ...query, lookup: 'stale' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rejects altered, ambiguous and foreign rechecks before lookup even with fresh submission IDs', async () => {
    const older = await olderHistory();
    const token = String((await pendingForm(older)).get('recheck'));
    const partial = await partialForm(older);
    function recheckForm(session = member()): FormData {
      const form = formFor(orderId, session);
      form.delete('orderId');
      form.set('recheck', token);
      return form;
    }
    const altered = recheckForm();
    altered.set('recheck', token + 'x');
    const mixed = recheckForm();
    mixed.set('orderId', orderId);
    const duplicate = recheckForm();
    duplicate.append('recheck', token);
    const forged = recheckForm();
    forged.set(CSRF_FIELD, 'forged');
    for (const form of [altered, mixed, duplicate, forged]) {
      expect((await submit(form)).searchParams.get('lookup')).toBe('stale');
    }
    jest.mocked(currentSession).mockResolvedValue(member(['DRIVER', 'AUDITOR']));
    expect((await submit(partial)).searchParams.get('lookup')).toBe('unavailable');
    const otherTenant = {
      ...member(),
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
        sub: 'subject',
        rasta_uid: owner.userId,
      }),
    };
    jest.mocked(currentSession).mockResolvedValue(otherTenant);
    expect((await submit(recheckForm(otherTenant))).searchParams.get('lookup')).toBe('stale');
    const stale = recheckForm(otherTenant);
    stale.set('recheck', String(partial.get('recheck')));
    expect(Object.fromEntries((await submit(stale)).searchParams)).toEqual({
      ctx: pageContext(otherTenant),
      history: 'purchases',
      lookup: 'stale',
    });
    const switched = recheckForm(otherTenant);
    switched.set(
      'recheck',
      signPayload(
        otherTenant,
        'reward-purchase-recheck',
        {
          evaluationRef,
          evaluatedAt: pendingPurchase.evaluatedAt,
          outstandingCursor: older.outstandingCursor,
        },
        60,
      ),
    );
    const rejected = await submit(switched);
    expect(Object.fromEntries(rejected.searchParams)).toEqual({
      ctx: pageContext(otherTenant),
      history: 'purchases',
      lookup: 'stale',
    });
    expectNotDisclosed(rejected.href, [older.outstandingCursor, rawCursor, evaluationRef]);
    expect(gateway).not.toHaveBeenCalled();
  });

  describe.each(['order search', 'evaluation recheck'])('%s reversal contract', (source) => {
    const recheck = source === 'evaluation recheck';
    const params = recheck ? history : query;
    const matched = { ...owner, grantId: purchaseGrant.id };
    const reservation = { grantId: null, evaluation: 'EVALUATED', outstandingRuleCount: 2 };

    it.each([
      ['APPLIED', false, 'برگشت کل مبلغ تسویه ثبت شده است.'],
      ['PARTIALLY_APPLIED', true, 'برگشت بخشی از مبلغ تسویه ثبت شده است.'],
    ] as const)(
      'shows a %s refund before posting without crediting a grant',
      async (status, hasPendingCase, label) => {
        const form = recheck ? await pendingForm() : formFor(orderId);
        const notice = {
          evaluation: reservation.evaluation,
          outstandingRuleCount: reservation.outstandingRuleCount,
          ...(hasPendingCase && { outstandingPoints: 20 }),
          reversal: { status, hasPendingCase },
        };
        gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: null, ...notice }));
        const url = await submit(form);
        const token = url.searchParams.get('evaluation');
        if (!token) throw new Error('Missing evaluation notice');
        expect(Object.fromEntries(url.searchParams)).toEqual({ ...params, evaluation: token });
        expect(readPurchaseEvaluation(member(), token)).toEqual(notice);
        expectNotDisclosed(url.href, [
          orderId,
          evaluationRef,
          status,
          'reversal',
          'hasPendingCase',
        ]);

        answer({ ...emptyHistory, balance });
        const page = await render(Object.fromEntries(url.searchParams));
        expect(page).toContain('dir="rtl"');
        expect(page).toContain('در زمان جست‌وجو، امتیازی برای آن ثبت نشده بود.');
        expect(page.includes('۲۰ امتیاز رزرو شده بود و در موجودی شما لحاظ نشده بود.')).toBe(
          hasPendingCase,
        );
        expect(page).toContain('وضعیت برگشت تسویه');
        expect(page).toContain(label);
        expect(page.includes('درخواست دیگری هم در دست بررسی است.')).toBe(hasPendingCase);
        expect(page).toContain(
          'این برگشت به معنی کسر امتیاز، قابل پرداخت بودن پاداش یا تغییر موجودی نیست.',
        );
        expect(page).toContain('>۱٬۲۳۴</dd>');
        expect(page.match(/>۰<\/dd>/g)).toHaveLength(2);
        expect(page).not.toContain('detail=');
        expectNotDisclosed(page, [
          orderId,
          evaluationRef,
          status,
          'hasPendingCase',
          balance.lifetimeCreditMinor,
        ]);
      },
    );

    it.each([
      ['PENDING', true],
      ['REJECTED', false],
      ['PARTIALLY_APPLIED', false],
      ['PARTIALLY_APPLIED', true],
      ['APPLIED', false],
      ['APPLIED', true],
      [undefined, undefined],
    ] as const)('opens signed detail for status %s, pending %s', async (status, hasPendingCase) => {
      const form = recheck ? await pendingForm() : formFor(orderId);
      gateway.mockResolvedValueOnce(
        Response.json({ ...matched, ...(status && { reversal: { status, hasPendingCase } }) }),
      );
      const url = await submit(form);
      const detail = url.searchParams.get('detail');
      if (!detail) throw new Error('Missing signed purchase detail');
      expect(Object.fromEntries(url.searchParams)).toEqual({ ...params, detail });
      expectNotDisclosed(url.href, [orderId, evaluationRef, purchaseGrant.id, 'reversal']);
      expect(JSON.parse(Buffer.from(detail.split('.')[0] ?? '', 'base64url').toString())).toEqual({
        grantId: purchaseGrant.id,
        exp: expect.any(Number),
      });

      // Only the fresh detail read can supply the displayed settlement status.
      const { id, triggerEvent, grantedAt, points } = purchaseGrant;
      answer({
        ...owner,
        totalPoints: balance.totalPoints,
        grossPoints: points,
        outstandingRuleCount: 0,
        grants: [{ ...owner, id, triggerEvent, grantedAt, points, matchesEvaluation: true }],
      });
      const page = await render(Object.fromEntries(url.searchParams));
      expect(page).toContain('۱٬۲۰۰ امتیاز');
      expect(page).not.toContain('وضعیت برگشت تسویه');
    });

    it('withholds detail and notices for malformed, unmatched or foreign reversals', async () => {
      const form = recheck ? await pendingForm() : formFor(orderId);
      const reversal = { status: 'APPLIED', hasPendingCase: false };
      for (const extra of [
        { reversal: null },
        { reversal: { status: 'PENDING', hasPendingCase: false } },
        { reversal: { status: 'REJECTED', hasPendingCase: true } },
        { reversal: { status: 'UNKNOWN', hasPendingCase: false } },
        { reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: 'false' } },
        { reversal: { status: 'APPLIED' } },
        { reversal: { ...reversal, amountMinor: '10' } },
        { reversal, reversalId: 'private-reversal' },
        { reversal, grantId: null },
        { reversal, grantId: null, evaluation: 'NO_RULE' },
        { reversal, grantId: null, evaluation: 'EVALUATED' },
        { ...reservation, reversal: { status: 'PENDING', hasPendingCase: true } },
        { ...reservation, reversal: { status: 'REJECTED', hasPendingCase: false } },
        { ...reservation, reversal: { status: 'APPLIED' } },
        { ...reservation, reversal: { ...reversal, hasPendingCase: 'false' } },
        { ...reservation, reversal: { ...reversal, amountMinor: '10' } },
        { ...reservation, reversal, compensationPoints: '-1' },
        { ...reservation, reversal, outstandingPoints: 1 },
        { ...reservation, reversal, evaluation: 'NO_RULE' },
        { ...reservation, reversal, userId: 'USR-B' },
        { ...reservation, reversal, organizationId: 'ORG-B' },
        { reversal, evaluation: 'EVALUATED' },
        { reversal, userId: 'USR-B' },
        { reversal, organizationId: 'ORG-B' },
      ]) {
        gateway.mockResolvedValueOnce(Response.json({ ...matched, ...extra }));
        expect(Object.fromEntries((await submit(form)).searchParams)).toEqual({
          ...params,
          lookup: 'unavailable',
        });
      }
    });
  });

  it('withholds any detail or notice for foreign rechecks or exposed reversal IDs', async () => {
    const form = await pendingForm();
    for (const extra of [
      { organizationId: 'ORG-B' },
      { userId: 'USR-B' },
      { reversalId: 'private-reversal' },
    ]) {
      gateway.mockResolvedValueOnce(
        Response.json({ ...owner, grantId: purchaseGrant.id, ...extra }),
      );
      expect(Object.fromEntries((await submit(form)).searchParams)).toEqual({
        ...history,
        lookup: 'unavailable',
      });
    }
  });

  const filteredHistory = { ...history, ...grantDates };
  const backToPurchases = 'بازگشت به سابقهٔ خریدها';
  const nextGrantId = rewardId(101);
  const nextPurchase = {
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: 47,
    grants: [
      { ...owner, id: nextGrantId, points: 47, grantedAt: asOf, triggerEvent: 'ORDER_COMPLETED' },
    ],
  };

  const first = { ...purchaseGrant, grantedAt: olderGrant.grantedAt };

  async function firstDetail(): Promise<string> {
    answer({ balance, rewards: [first], purchaseSummary: singlePurchase });
    return detailToken(await render(filteredHistory));
  }

  async function fromOpenPurchase(): Promise<FormData> {
    const detail = await firstDetail();
    answer({
      ...owner,
      totalPoints: balance.totalPoints,
      grossPoints: first.points,
      grants: [
        {
          ...owner,
          id: first.id,
          points: first.points,
          grantedAt: first.grantedAt,
          triggerEvent: first.triggerEvent,
        },
      ],
    });
    const html = await render({ ...filteredHistory, detail });
    expect(html).toMatch(/جمع ناخالص امتیازهای این خرید.*۱٬۲۰۰ امتیاز/);
    expect(purchaseFilterQuery(html, backToPurchases)).toEqual(filteredHistory);
    expect(html.match(/name="orderId"/g)).toHaveLength(1);
    expect(html).not.toContain('name="reversalId"');
    expect(html).not.toContain('name="reversalIds"');
    expect(html).toContain('بررسی خرید دیگر');
    expect(html).not.toContain('صورت‌حساب امتیاز آزمایشی');
    gateway.mockClear();
    return renderedLookup(html);
  }

  async function secondSelection(): Promise<URL> {
    const form = await fromOpenPurchase();
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: nextGrantId }));
    const url = await submit(form);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(gateway.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ orderId }),
    });
    expectNotDisclosed(url.href, [orderId, nextGrantId, purchaseGrant.id]);
    expect(url.searchParams.get('purchaseReturn')).toBe(form.get('purchaseReturn'));
    return url;
  }

  it('replaces an open purchase outside the original dates while preserving the history return', async () => {
    const url = await secondSelection();
    answer(nextPurchase);
    const html = await render(Object.fromEntries(url.searchParams));
    expect(html).toMatch(/جمع ناخالص امتیازهای این خرید.*۴۷ امتیاز/);
    expect(html).not.toContain('۱٬۲۰۰ امتیاز');
    expect(purchaseFilterQuery(html, backToPurchases)).toEqual(filteredHistory);
    expect(renderedLookup(html).get('purchaseReturn')).toBe(url.searchParams.get('purchaseReturn'));
    expect(refreshInputs(html, 'بررسی دوبارهٔ این خرید')).toEqual(
      Object.fromEntries(url.searchParams),
    );
    expectNotDisclosed(html, [orderId, nextGrantId, purchaseGrant.id, 'private-order-reference']);
  });

  it('signs the filtered history for an order opened during a first detail outage', async () => {
    const selection = { ...filteredHistory, detail: await firstDetail() };
    answer({ message: 'private-outage' }, 503);
    const html = await render(selection);
    expect(purchaseFilterQuery(html, 'تلاش دوباره')).toEqual(selection);
    expect(purchaseFilterQuery(html, backToPurchases)).toEqual(filteredHistory);
    expectNotDisclosed(html, [
      'name="reversalId"',
      'name="reversalIds"',
      'صورت‌حساب امتیاز آزمایشی',
      'private-outage',
      '۱٬۲۰۰ امتیاز',
      purchaseGrant.id,
    ]);
    const form = renderedLookup(html);
    expect(form.get('purchaseReturn')).toEqual(expect.any(String));
    gateway.mockClear();
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: nextGrantId }));
    const url = await submit(form);
    expect(url.searchParams.get('purchaseReturn')).toBe(form.get('purchaseReturn'));
    expectNotDisclosed(url.href, [orderId, nextGrantId, purchaseGrant.id]);
    answer(nextPurchase);
    const replacement = await render(Object.fromEntries(url.searchParams));
    expect(replacement).toContain('۴۷ امتیاز');
    expect(purchaseFilterQuery(replacement, backToPurchases)).toEqual(filteredHistory);
  });

  async function checkReplacementStatement(status: 200 | 503): Promise<void> {
    const url = await secondSelection();
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'test',
      modules: ['rewards', 'parts'],
    });
    process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
    await jest.isolateModulesAsync(async () => {
      const { default: page } = await import('./page');
      const { renderToStaticMarkup: renderPage } = await import('react-dom/server');
      const { findPurchasePoints: lookup } = await import('./actions');
      const { currentSession: session } = await import('@/server/current-session');
      const { credentialFetch: request } = await import('@/server/credential-fetch');
      const actor = member();
      jest.mocked(session).mockResolvedValue(actor);
      const transport = jest.mocked(request);
      transport.mockClear();
      transport.mockImplementation(async (path) =>
        String(path).startsWith(rewardsUrl + '/purchase?grantId=')
          ? Response.json(
              status === 200 ? nextPurchase : { ...nextPurchase, message: 'private-outage' },
              { status },
            )
          : Response.json({}, { status: 403 }),
      );
      const selection = Object.fromEntries(url.searchParams);
      const searchParams = Promise.resolve(selection);
      const html = renderPage(await page({ searchParams }));
      expectNoRewardMoney(html);
      expect(nonStandardSpelling(html)).toBeNull();
      if (status === 503) {
        expect(html).toContain('دریافت امتیازها ممکن نشد');
        expect(transport.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(
          true,
        );
        expect(purchaseFilterQuery(html, 'تلاش دوباره')).toEqual(selection);
        expect(html.match(/name="orderId"/g)).toHaveLength(1);
        expect(html.match(/name="reversalId"/g)).toHaveLength(1);
        expect(html.match(/name="reversalIds"/g)).toHaveLength(1);
        expect(html.match(/name="purchaseReturn"/g)).toHaveLength(1);
        expectNotDisclosed(html, [
          'private-outage',
          'جمع ناخالص امتیازهای این خرید',
          '۴۷ امتیاز',
          '۱٬۲۰۰ امتیاز',
          'بررسی دوبارهٔ این خرید',
          'نمایش سابقهٔ آزمایشی خرید',
        ]);
      }
      expect(html).toContain('صورت‌حساب امتیاز آزمایشی');
      expect(html).toContain('ریز پاداش‌های آزمایشی');
      expect(purchaseFilterQuery(html, backToPurchases)).toEqual(filteredHistory);
      expectNotDisclosed(html, [orderId, nextGrantId, purchaseGrant.id]);
      const form = renderedLookup(html);
      expect(form.get('purchaseReturn')).toBe(url.searchParams.get('purchaseReturn'));
      transport.mockClear();
      await expect(lookup(form, 'statement')).rejects.toThrow('lookup=stale');
      form.delete('purchaseReturn');
      const forged = renderedLookup(html);
      forged.delete('purchaseReturn');
      forged.set(CSRF_FIELD, 'forged');
      await expect(lookup(forged, 'statement')).rejects.toThrow('lookup=stale');
      const foreign = {
        ...actor,
        organizationId: 'ORG-B',
        accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
          sub: actor.subject,
          rasta_uid: owner.userId,
        }),
      };
      jest.mocked(session).mockResolvedValueOnce(foreign);
      await expect(
        page({ searchParams: Promise.resolve({ ...selection, ctx: pageContext(foreign) }) }),
      ).rejects.toThrow('not found');
      jest.mocked(session).mockResolvedValueOnce(foreign).mockResolvedValueOnce(foreign);
      await expect(lookup(form, 'statement')).rejects.toThrow('lookup=stale');
      await expect(lookup(form, 'breakdown')).rejects.toThrow('lookup=stale');
      expect(transport).not.toHaveBeenCalled();

      const totals = { originalPoints: '47', compensationPoints: '-47', netPoints: '0' };
      const lines = [{ ...totals, lineRef: 'a'.repeat(64) }];
      transport
        .mockResolvedValueOnce(Response.json({ source: 'FIXTURE', statement: totals }))
        .mockResolvedValueOnce(
          Response.json({ source: 'FIXTURE', statement: { ...totals, lines } }),
        );
      await expect(lookup(form, 'statement')).resolves.toEqual({ kind: 'found', totals });
      await expect(lookup(form, 'breakdown')).resolves.toMatchObject({
        kind: 'found',
        totals,
        lines,
        receiptHandle: expect.any(String),
      });
      expect(transport.mock.calls.map(([, init]) => init?.body)).toEqual([
        JSON.stringify({ orderId }),
        JSON.stringify({ orderId, includeLineRefs: true }),
      ]);
      expect(transport.mock.calls.map(([path]) => String(path))).toEqual([
        rewardsUrl + '/purchase/statement',
        rewardsUrl + '/purchase/breakdown',
      ]);
      for (const [, init] of transport.mock.calls) {
        expect(init?.method).toBe('POST');
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + actor.accessToken);
        expect(headers.get('x-organization-id')).toBe(owner.organizationId);
      }
      delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
      const disabled = renderPage(await page({ searchParams }));
      if (status === 200) expect(disabled).toContain('بررسی خرید دیگر');
      else {
        expect(disabled).toContain('جست‌وجوی امتیاز خرید');
        expect(disabled.match(/name="reversalId"/g)).toHaveLength(1);
        expect(disabled.match(/name="reversalIds"/g)).toHaveLength(1);
      }
      expect(disabled).not.toContain('صورت‌حساب امتیاز آزمایشی');
      expect(disabled).not.toContain('ریز پاداش‌های آزمایشی');
      expect(renderedLookup(disabled).get('purchaseReturn')).toBe(
        url.searchParams.get('purchaseReturn'),
      );
    });
  }

  it('keeps owner statement reads separate from the signed return on a replacement detail', () =>
    checkReplacementStatement(200));

  it('opens a refunded owner statement with signed navigation during a detail 503', () =>
    checkReplacementStatement(503));

  it.each([403, 404])('fails closed when the replacement detail returns %i', async (status) => {
    const url = await secondSelection();
    answer({}, status);
    await expect(render(Object.fromEntries(url.searchParams))).rejects.toThrow('not found');
  });

  it.each([
    [503, {}],
    [200, { ...nextPurchase, userId: 'USR-B' }],
    [
      200,
      {
        ...nextPurchase,
        grossPoints: 1200,
        grants: [{ ...nextPurchase.grants[0], id: purchaseGrant.id, points: 1200 }],
      },
    ],
  ] as const)(
    'rejects an unavailable or mismatched replacement detail (%i, %j)',
    async (status, data) => {
      const url = await secondSelection();
      answer(data, status);
      const html = await render(Object.fromEntries(url.searchParams));
      expect(html).toContain('دریافت امتیازها ممکن نشد');
      expect(html).not.toContain('جمع ناخالص امتیازهای این خرید');
      expect(html).not.toContain('۱٬۲۰۰ امتیاز');
      if (status === 200)
        expectNotDisclosed(html, ['name="orderId"', 'name="reversalId"', 'name="reversalIds"']);
      expect(purchaseFilterQuery(html, backToPurchases)).toEqual(filteredHistory);
      expect(purchaseFilterQuery(html, 'تلاش دوباره')).toEqual(
        Object.fromEntries(url.searchParams),
      );
    },
  );

  it('retains the original history if the replacement detail is no longer valid', async () => {
    const url = await secondSelection();
    answer({}, 400);
    const html = await render(Object.fromEntries(url.searchParams));
    expect(html).not.toContain('جمع ناخالص امتیازهای این خرید');
    expect(purchaseFilterQuery(html, backToPurchases)).toEqual(filteredHistory);
  });

  it.each([
    [200, { ...owner, grantId: null }, 'برای این شناسه در سابقهٔ خریدهای شما امتیازی پیدا نشد.'],
    [403, {}, 'جست‌وجوی امتیاز خرید انجام نشد.'],
    [503, {}, 'جست‌وجوی امتیاز خرید انجام نشد.'],
    [
      200,
      { ...owner, organizationId: 'ORG-B', grantId: nextGrantId },
      'جست‌وجوی امتیاز خرید انجام نشد.',
    ],
  ] as const)(
    'clears the open award on a second lookup returning %i (%j)',
    async (status, data, message) => {
      const form = await fromOpenPurchase();
      gateway.mockResolvedValueOnce(Response.json(data, { status }));
      const url = await submit(form);
      expect(url.searchParams.has('detail')).toBe(false);
      answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
      const html = await render(Object.fromEntries(url.searchParams));
      expect(gateway).toHaveBeenCalledTimes(1);
      expect(html).toContain(message);
      expect(html).not.toMatch(/شاخص مشارکت من|سطح و نشان‌های من|موجودی فعلی امتیازهای من/);
      expect(html).not.toContain('جمع ناخالص امتیازهای این خرید');
      expect(html).not.toContain('۱٬۲۰۰ امتیاز');
      expect(html).not.toContain('بررسی دوبارهٔ این خرید');
      expect(purchaseFilterQuery(html, backToPurchases)).toEqual(filteredHistory);
      expect(renderedLookup(html).get('purchaseReturn')).toBe(form.get('purchaseReturn'));
      expectNotDisclosed(url.href + html, [orderId, nextGrantId, 'ORG-B']);
    },
  );

  it('validates the return context, form binding and owner before sending another order', async () => {
    const original = await fromOpenPurchase();
    const token = String(original.get('purchaseReturn'));
    const duplicate = formFor(orderId);
    duplicate.append('purchaseReturn', token);
    duplicate.append('purchaseReturn', token);
    const forged = formFor(orderId);
    forged.set('purchaseReturn', token + 'x');
    for (const form of [duplicate, forged]) {
      expect(Object.fromEntries((await submit(form)).searchParams)).toEqual({
        ...query,
        lookup: 'stale',
      });
    }
    await expect(render({ ...query, purchaseReturn: [token, token] })).rejects.toThrow('not found');
    original.set(CSRF_FIELD, 'invalid');
    const stale = await submit(original);
    expect(Object.fromEntries(stale.searchParams)).toEqual({
      ...query,
      purchaseReturn: token,
      lookup: 'stale',
    });
    expect(
      purchaseFilterQuery(await render(Object.fromEntries(stale.searchParams)), backToPurchases),
    ).toEqual(filteredHistory);

    const otherTenant = {
      ...member(),
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
        sub: 'subject',
        rasta_uid: owner.userId,
      }),
    };
    for (const foreign of [otherTenant, member(['DRIVER', 'AUDITOR'])]) {
      jest.mocked(currentSession).mockResolvedValue(foreign);
      const moved = formFor(orderId, foreign);
      moved.set('purchaseReturn', token);
      expect((await submit(moved)).searchParams.get('lookup')).toBe('stale');
      await expect(
        render({ ...query, ctx: pageContext(foreign), purchaseReturn: token }),
      ).rejects.toThrow('not found');
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('keeps the owner statement independent of a purchase history 503', async () => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'test',
      modules: ['rewards', 'parts'],
    });
    process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
    await jest.isolateModulesAsync(async () => {
      const { default: page } = await import('./page');
      const { renderToStaticMarkup: renderPage } = await import('react-dom/server');
      const { findPurchasePoints: lookup } = await import('./actions');
      const { currentSession: session } = await import('@/server/current-session');
      const { credentialFetch: request } = await import('@/server/credential-fetch');
      const transport = jest.mocked(request);
      const actor = member();
      jest.mocked(session).mockResolvedValue(actor);
      transport.mockImplementation(async (url) =>
        String(url) === purchasesUrl
          ? Response.json({ message: 'private-outage' }, { status: 503 })
          : Response.json({}, { status: 403 }),
      );
      const html = renderPage(await page({ searchParams: Promise.resolve(query) }));
      expectNoRewardMoney(html);
      expect(nonStandardSpelling(html)).toBeNull();
      expect(html).toContain('دریافت امتیازها ممکن نشد');
      expect(html).toContain('تلاش دوباره');
      expect(html).toContain('نمایش سابقهٔ آزمایشی خرید');
      expect(html).toContain('فقط خریدهای دارای کسر امتیاز');
      expect(html).toContain('در کل سابقهٔ آزمایشی خود');
      expect(html).toContain('صورت‌حساب امتیاز آزمایشی');
      expectNotDisclosed(html, [orderId, 'private-outage']);
      expect(transport.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(
        true,
      );
      const form = renderedLookup(html);
      transport.mockClear();
      const forged = renderedLookup(html);
      forged.set(CSRF_FIELD, 'forged');
      await expect(lookup(forged, 'statement')).rejects.toThrow('lookup=stale');
      jest.mocked(session).mockResolvedValueOnce({
        ...actor,
        organizationId: 'ORG-B',
        accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
          sub: actor.subject,
          rasta_uid: owner.userId,
        }),
      });
      await expect(lookup(form, 'statement')).rejects.toThrow('lookup=stale');
      expect(transport).not.toHaveBeenCalled();

      const totals = { originalPoints: '47', compensationPoints: '-12', netPoints: '35' };
      transport.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', statement: totals }));
      await expect(lookup(form, 'statement')).resolves.toEqual({ kind: 'found', totals });
      const foreignOrder = 'ORD_' + '2'.repeat(26);
      form.set('orderId', foreignOrder);
      transport.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', statement: null }));
      await expect(lookup(form, 'statement')).resolves.toEqual({ kind: 'missing' });
      expect(transport).toHaveBeenCalledTimes(2);
      for (const [index, [url, init]] of transport.mock.calls.entries()) {
        expect(String(url)).toBe(rewardsUrl + '/purchase/statement');
        expect(init).toMatchObject({
          method: 'POST',
          body: JSON.stringify({ orderId: [orderId, foreignOrder][index] }),
        });
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + actor.accessToken);
        expect(headers.get('x-organization-id')).toBe(owner.organizationId);
      }
      delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
      const disabled = renderPage(await page({ searchParams: Promise.resolve(query) }));
      expect(disabled).toContain('دریافت امتیازها ممکن نشد');
      expect(disabled).toContain('name="orderId"');
      expect(disabled.match(/name="reversalId"/g)).toHaveLength(1);
      expect(disabled.match(/name="reversalIds"/g)).toHaveLength(1);
      expect(disabled).not.toContain('سابقهٔ آزمایشی خرید');
      expect(disabled).not.toContain('فقط خریدهای دارای کسر امتیاز');
      expect(disabled).not.toContain('صورت‌حساب امتیاز آزمایشی');
      expectNotDisclosed(disabled, [orderId, foreignOrder, 'private-outage']);
    });
  });

  it('keeps ordinary lookup and a private miss alongside the outage warning without parts', async () => {
    process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
    answer({}, 503);
    const html = await render(query);
    expect(html).toContain('جست‌وجوی امتیاز خرید');
    expect(html).not.toContain('name="reversalId"');
    expect(html).not.toContain('name="reversalIds"');
    expect(html).not.toContain('صورت‌حساب امتیاز آزمایشی');
    expect(html).not.toContain('سابقهٔ آزمایشی خرید');
    expect(html).not.toContain('فقط خریدهای دارای کسر امتیاز');
    const form = renderedLookup(html);
    gateway.mockClear();
    await expect(findPurchasePoints(form, 'statement')).resolves.toEqual({ kind: 'forbidden' });
    expect(gateway).not.toHaveBeenCalled();
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: null }));
    const url = await submit(form);
    const retry = await render(Object.fromEntries(url.searchParams));
    expect(retry).toContain('دریافت امتیازها ممکن نشد');
    expect(retry).toContain('برای این شناسه در سابقهٔ خریدهای شما امتیازی پیدا نشد.');
    expectNotDisclosed([url.href, retry], [orderId]);
  });

  it.each([401, 400, 200])(
    'does not offer outage lookup or independent sections on denied, invalid or malformed history (%i)',
    async (status) => {
      answer({}, status, scored, 200, evaluated);
      const html = await render(query);
      expect(html).not.toMatch(/شاخص مشارکت من|سطح و نشان‌های من|خبره/);
      expect(html).not.toMatch(/name="(?:orderId|reversalId)"/);
      expect(html).not.toContain('name="reversalIds"');
    },
  );

  it('uses the rendered form to open all grants outside the current page and dates without exposing the order', async () => {
    answer({
      balance,
      rewards: [{ ...purchaseGrant, grantedAt: olderGrant.grantedAt }],
      purchaseSummary: singlePurchase,
    });
    const html = await render({ ...query, ...grantDates });
    expect(html).toContain('جست‌وجوی امتیاز خرید');
    expect(html).not.toContain('صورت‌حساب امتیاز آزمایشی');
    expect(html).toMatch(/<label[^>]*id="order-label"[^>]*>شناسهٔ سفارش<\/label>/);
    expect(html).toMatch(/<input[^>]*id="orderId"[^>]*dir="ltr"[^>]*aria-labelledby="order-label"/);
    const form = renderedLookup(html);
    const grants = [
      { ...owner, id: rewardId(101), points: 1, grantedAt: asOf, triggerEvent: 'ORDER_COMPLETED' },
      {
        ...owner,
        id: rewardId(1),
        points: 47,
        grantedAt: olderGrant.grantedAt,
        triggerEvent: 'ORDER_COMPLETED',
      },
    ];
    gateway.mockClear();
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: rewardId(101) }));
    const url = await submit(form);
    const request = gateway.mock.calls[0];
    expect(String(request?.[0])).toBe(rewardsUrl + '/purchase/lookup?includeReservedPoints=true');
    expect(request?.[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ orderId }) });
    const headers = new Headers(request?.[1].headers);
    expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
    expect(headers.get('x-organization-id')).toBe(owner.organizationId);
    const detail = url.searchParams.get('detail');
    if (!detail) throw new Error('Missing signed purchase detail');
    expect(Object.fromEntries(url.searchParams)).toEqual({ ...query, detail });
    expectNotDisclosed(url.href, [orderId, rewardId(101)]);
    expect(Buffer.from(detail.split('.')[0] ?? '', 'base64url').toString()).not.toContain(orderId);
    answer({ ...owner, totalPoints: balance.totalPoints, grossPoints: 48, grants });
    const page = await render(Object.fromEntries(url.searchParams));
    expect(gateway.mock.calls.map(([url]) => String(url))).toContain(
      rewardsUrl + '/purchase?grantId=' + rewardId(101) + '&includeReservedPoints=true',
    );
    expect(page).toContain('dir="rtl"');
    expect(page).toMatch(/جمع ناخالص امتیازهای این خرید.*۴۸ امتیاز.*۱ امتیاز.*۴۷ امتیاز/);
    expect(page).toContain('>۱٬۲۳۴</dd>');
    expectNotDisclosed(page, [orderId, rewardId(101), balance.lifetimeCreditMinor, 'IRR']);
  });

  it('seals refund evidence without disclosing its presence or accepting a replay in another context', async () => {
    const session = member();
    const reservation = { evaluation: 'EVALUATED', outstandingRuleCount: 2 };
    const lengths = new Set<number>();
    for (const extra of [
      {},
      { outstandingPoints: 20 },
      { reversal: { status: 'APPLIED', hasPendingCase: true } },
      { outstandingPoints: 20, reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: false } },
    ]) {
      const notice = { ...reservation, ...extra };
      gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: null, ...notice }));
      const token = (await submit(formFor(orderId))).searchParams.get('evaluation');
      if (!token) throw new Error('Missing evaluation notice');
      lengths.add(token.length);
      const body = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString());
      expect(body).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
      expect(readPurchaseEvaluation(session, token)).toEqual(notice);
      const purpose = 'reward-purchase-evaluation';
      for (const invalid of [
        signPayload(session, purpose, notice, 60),
        signPayload(session, purpose, { sealed: 'invalid' }, 60),
        signPayload(session, purpose, { ...body, ...notice }, 60),
        signPayload(session, purpose, body, -1),
        token + 'x',
      ]) {
        expect(readPurchaseEvaluation(session, invalid)).toBeUndefined();
      }
      for (const other of [
        { ...session, csrfToken: 'new-session' },
        member(['DRIVER', 'AUDITOR']),
        member(['DRIVER'], { rasta_uid: 'USR-B' }),
        {
          ...session,
          organizationId: 'ORG-B',
          accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
            sub: session.subject,
            rasta_uid: owner.userId,
          }),
        },
      ]) {
        expect(readPurchaseEvaluation(other, token)).toBeUndefined();
      }
    }
    expect(lengths.size).toBe(1);
  });

  it.each([
    [{ evaluation: 'NO_RULE' }, 'هنگام بررسی این سفارش، هیچ قاعدهٔ امتیازدهی به آن اعمال نشد.'],
    [
      { evaluation: 'EVALUATED' },
      'این سفارش بررسی شد. در زمان جست‌وجو، امتیازی برای آن ثبت نشده بود.',
    ],
    [
      { evaluation: 'EVALUATED', outstandingRuleCount: 2 },
      'برای این سفارش، ۲ قاعدهٔ امتیازدهی در نظر گرفته شد. در زمان جست‌وجو، امتیازی برای آن ثبت نشده بود.',
    ],
    [
      { evaluation: 'EVALUATED', outstandingRuleCount: 2, outstandingPoints: 20 },
      'برای این سفارش، ۲ قاعدهٔ امتیازدهی در نظر گرفته شد. در زمان جست‌وجو، امتیازی برای آن ثبت نشده بود. ۲۰ امتیاز رزرو شده بود و در موجودی شما لحاظ نشده بود.',
    ],
  ])(
    'shows %j only to the searching session without adding points or links',
    async (notice, message) => {
      gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: null, ...notice }));
      const url = await submit(formFor(orderId));
      const token = url.searchParams.get('evaluation');
      if (!token) throw new Error('Missing evaluation notice');
      expect(Object.fromEntries(url.searchParams)).toEqual({ ...query, evaluation: token });
      const body = Buffer.from(token.split('.')[0] ?? '', 'base64url').toString();
      expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
      expect(readPurchaseEvaluation(member(), token)).toEqual(notice);
      answer({
        balance,
        purchaseSummary: { ...singlePurchase, grossPoints: 0, orderCount: 0, byRule: [] },
        rewards: [],
      });
      const page = await render({ ...query, evaluation: token });
      expect(page).toContain('dir="rtl"');
      expect(page).toContain('<p role="status">' + message + '</p>');
      expect(page).not.toContain('وضعیت برگشت تسویه');
      expect(page).not.toContain('detail=');
      expect(page).not.toContain('برای این شناسه در سابقهٔ خریدهای شما امتیازی پیدا نشد.');
      expect(page.match(/>۰<\/dd>/g)).toHaveLength(2);
      expect(page).toContain('>۱٬۲۳۴</dd>');
      expectNotDisclosed(page, [orderId, balance.lifetimeCreditMinor, 'IRR']);
      expect(await render({ ...query, evaluation: token + 'x' })).not.toContain(message);
      jest.mocked(currentSession).mockResolvedValue({ ...member(), csrfToken: 'new-session' });
      expect(await render({ ...query, evaluation: token })).not.toContain(message);
    },
  );

  it('shows identical misses for absent and foreign orders and refuses malformed replies', async () => {
    const missing = pageHref(member(), '/rewards#recent-grants', {
      history: 'purchases',
      lookup: 'missing',
    });
    for (const id of [orderId, 'ORD_' + '2'.repeat(26)]) {
      gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: null }));
      const url = await submit(formFor(id));
      expect(url.pathname + url.search + url.hash).toBe(missing);
      answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
      const page = await render(Object.fromEntries(url.searchParams));
      expect(page).toContain('برای این شناسه در سابقهٔ خریدهای شما امتیازی پیدا نشد.');
      expectNotDisclosed(page, [id, balance.lifetimeCreditMinor]);
    }
    const valid = { ...owner, grantId: rewardId(1) };
    const evaluated = { ...owner, grantId: null, evaluation: 'EVALUATED', outstandingRuleCount: 2 };
    for (const reply of [
      { ...valid, userId: 'USR-B' },
      { ...valid, organizationId: 'ORG-B' },
      { ...valid, grantId: orderId },
      { ...valid, sourceReference: orderId },
      { ...valid, evaluation: 'NO_RULE' },
      { ...valid, outstandingRuleCount: 2 },
      { ...valid, outstandingPoints: 20 },
      { ...owner, grantId: null, outstandingRuleCount: 2 },
      { ...owner, grantId: null, evaluation: 'NO_RULE', outstandingPoints: 20 },
      { ...owner, grantId: null, evaluation: 'EVALUATED', outstandingPoints: 20 },
      { ...evaluated, outstandingPoints: 20, organizationId: 'ORG-B' },
      { ...evaluated, outstandingPoints: 20, userId: 'USR-B' },
      ...[0, -1, 1, 1.5, '20', null, 2_000_001, Number.MAX_SAFE_INTEGER + 1].map(
        (outstandingPoints) => ({
          ...evaluated,
          outstandingPoints,
        }),
      ),
      { ...evaluated, evaluation: 'NO_RULE' },
      { ...evaluated, userId: 'USR-B' },
      { ...evaluated, organizationId: 'ORG-B' },
      { ...evaluated, ruleIds: ['private'] },
      ...[0, -1, 1.5, '2', null, Number.MAX_SAFE_INTEGER + 1].map((outstandingRuleCount) => ({
        ...evaluated,
        outstandingRuleCount,
      })),
      { ...owner, grantId: null, evaluation: 'NO_SUBJECT' },
      { ...owner, grantId: null, evaluation: 'EVALUATED', points: 15 },
      { ...owner, grantId: null, evaluation: 'NO_RULE', userId: 'USR-B' },
      { ...owner, grantId: null, evaluation: 'EVALUATED', organizationId: 'ORG-B' },
    ]) {
      gateway.mockResolvedValueOnce(Response.json(reply));
      const url = await submit(formFor(orderId));
      expect(url.searchParams.get('lookup')).toBe('unavailable');
      expect(url.searchParams.has('detail')).toBe(false);
      expect(url.searchParams.has('evaluation')).toBe(false);
    }
  });

  it('rejects incomplete IDs, duplicate fields, stale forms, bad CSRF and auditors before dispatch', async () => {
    for (const id of ['', orderId.slice(0, -1), ' ' + orderId, rewardId(1)]) {
      expect((await submit(formFor(id))).searchParams.get('lookup')).toBe('invalid');
    }
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD, 'orderId']) {
      const form = formFor(orderId);
      form.append(field, orderId);
      expect((await submit(form)).searchParams.get('lookup')).toBe('stale');
    }
    const forged = formFor(orderId);
    forged.set(CSRF_FIELD, 'forged');
    expect((await submit(forged)).searchParams.get('lookup')).toBe('stale');
    const otherMember = {
      ...member(['DRIVER'], { sub: 'another', rasta_uid: 'USR-B' }),
      subject: 'another',
    };
    const otherTenant = {
      ...member(),
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
        sub: 'subject',
        rasta_uid: owner.userId,
      }),
    };
    for (const stale of [otherMember, otherTenant]) {
      expect((await submit(formFor(orderId, stale))).searchParams.get('lookup')).toBe('stale');
    }
    const auditor = member(['AUDITOR', 'DRIVER']);
    jest.mocked(currentSession).mockResolvedValue(auditor);
    expect((await submit(formFor(orderId, auditor))).searchParams.get('lookup')).toBe(
      'unavailable',
    );
    expect(gateway).not.toHaveBeenCalled();
  });
});

function ruleToken(html: string): string {
  const match = html.match(/href="([^"]*[?&](?:amp;)?rule=[^"]+)"/);
  if (!match?.[1]) throw new Error('Missing rule link');
  const token = new URL(match[1].replaceAll('&amp;', '&'), 'http://portal.test').searchParams.get(
    'rule',
  );
  if (!token) throw new Error('Missing rule token');
  return token;
}

function grantRuleLinks(html: string): URL[] {
  return Array.from(
    html.matchAll(/href="([^"]+)"[^>]*>خریدهای مشمول همین قاعده<\/a>/g),
    ([, href]) => new URL(href?.replaceAll('&amp;', '&') ?? '', 'http://portal.test'),
  );
}

it.each(['IRR', 'ریال', '990001', '990002', '۹۹۰٬۰۰۱', '۹۹۰٬۰۰۲'])(
  'detects leaked reward money in hidden markup and signed links (%s)',
  (value) => {
    const hidden = `<input type="hidden" value="${value}"/>`;
    const ttlSeconds = 60 * 60;
    const token = signPayload(
      member(),
      'reward-purchase',
      { grantId: purchaseGrant.id, value },
      ttlSeconds,
    );
    const link = `<a href="/rewards?history=purchases&amp;detail=${token}">خرید</a>`;
    expect(() => expectNoRewardMoney(hidden)).toThrow(`discloses ${value}`);
    expect(() => expectNoRewardMoney(link)).toThrow(`discloses ${value}`);
  },
);

it('repeats signed purchase links while issuing distinct session-bound form IDs', async () => {
  const session = member();
  const query = { ctx: pageContext(session), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const first = await render(query);
  const second = await render(query);
  expect(detailToken(second)).toBe(detailToken(first));
  expect(ruleToken(second)).toBe(ruleToken(first));
  const ids = [first, second].map((html) => html.match(/name="submission" value="([^"]+)"/)?.[1]);
  for (const id of ids) expect(isBoundSubmissionId(id, session)).toBe(true);
  expect(ids[0]).not.toBe(ids[1]);

  resetSigningInputs();
  expect(await render(query)).toBe(first);
});

it('binds purchase rule links to this organization, session, member and purpose', async () => {
  const session = member();
  const history = 'purchases';
  answer({ balance, purchaseSummary: singlePurchase, rewards: [purchaseGrant] });
  const html = await render({ ctx: pageContext(session), history });
  const rule = ruleToken(html);
  gateway.mockClear();
  const switched = {
    ...session,
    organizationId: 'ORG-B',
    accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
      sub: 'subject',
      rasta_uid: owner.userId,
    }),
  };
  for (const actor of [
    switched,
    { ...session, csrfToken: 'changed' },
    { ...member(['DRIVER'], { sub: 'another', rasta_uid: 'USR-B' }), subject: 'another' },
  ]) {
    expect(await fetchMyRewards(actor, undefined, undefined, history, undefined, {}, rule)).toEqual(
      { kind: 'INVALID_HISTORY' },
    );
  }
  for (const invalid of [rule + 'x', [rule, rule], detailToken(html)]) {
    expect(
      await fetchMyRewards(session, undefined, undefined, history, undefined, {}, invalid),
    ).toEqual({ kind: 'INVALID_HISTORY' });
  }
  expect(
    await fetchMyRewards(session, undefined, undefined, undefined, undefined, {}, rule),
  ).toEqual({ kind: 'INVALID_HISTORY' });
  expect(gateway).not.toHaveBeenCalled();
  jest.mocked(currentSession).mockResolvedValue(switched);
  const stale = await render({ ctx: pageContext(switched), history, rule });
  expect(stale).toContain('بازگشت به امتیازهای اخیر');
  expectNotDisclosed(stale, [rule, '۱٬۲۰۰', 'private-']);
});

it('opens each grant’s own rule history from a two-rule purchase and refuses both links after a tenant switch', async () => {
  const session = member();
  const query = { ctx: pageContext(session), history: 'purchases' };
  const sibling = { ...purchaseGrant, id: rewardId(1), ruleId: 'private-second-rule', points: 15 };
  const rewards = [purchaseGrant, sibling];
  answer({ balance, purchaseSummary: twiceRewarded, rewards });
  const detail = detailToken(await render(query));
  answer({
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: twiceRewarded.grossPoints,
    grants: rewards.map(({ id, points, grantedAt, triggerEvent }) => ({
      ...owner,
      id,
      points,
      grantedAt,
      triggerEvent,
    })),
  });
  const full = await render({ ...query, detail });
  const hidden = ['private-', 'ruleId', 'ruleGrantId', 'RWD_', 'IRR', balance.lifetimeCreditMinor];
  expectNotDisclosed(full, hidden);
  const links = grantRuleLinks(full);
  expect(links).toHaveLength(2);
  const switched = {
    ...session,
    organizationId: 'ORG-B',
    accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
      sub: 'subject',
      rasta_uid: owner.userId,
    }),
  };
  for (const [index, row, shown, excluded] of [
    [0, purchaseGrant, '۱٬۲۰۰ امتیاز', '۱۵ امتیاز'],
    [1, sibling, '۱۵ امتیاز', '۱٬۲۰۰ امتیاز'],
  ] as const) {
    const url = links[index];
    if (!url) throw new Error('Missing grant rule link');
    const params = Object.fromEntries(url.searchParams);
    expect(url.pathname + url.hash).toBe('/rewards#recent-grants');
    expect(params).toEqual({ ...query, rule: expect.any(String) });
    const rule = params.rule;
    if (!rule) throw new Error('Missing grant rule token');
    const body = Buffer.from(rule.split('.')[0] ?? '', 'base64url').toString();
    expect(JSON.parse(body)).toEqual({ grantId: row.id, exp: expect.any(Number) });

    jest.mocked(currentSession).mockResolvedValue(session);
    gateway.mockClear();
    answer({
      balance,
      purchaseSummary: {
        ...singlePurchase,
        grossPoints: row.points,
        byRule: [{ ruleGrantId: row.id, grossPoints: row.points, grantCount: 1 }],
      },
      rewards: [row],
    });
    const filtered = await render(params);
    expect(gateway.mock.calls.map(([url]) => String(url))).toContain(
      purchasesUrl + '&ruleGrantId=' + row.id,
    );
    expect(filtered).toContain('فقط پاداش‌های قاعدهٔ انتخابی');
    expect(filtered).toContain(shown);
    expectNotDisclosed(filtered, [...hidden, excluded]);

    jest.mocked(currentSession).mockResolvedValue(switched);
    gateway.mockClear();
    const rejected = await render({ ...params, ctx: pageContext(switched) });
    expect(rejected).toContain('بازگشت به امتیازهای اخیر');
    expectNotDisclosed(rejected, [...hidden, shown, excluded, rule]);
    expect(
      gateway.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(purchasesUrl)),
    ).toEqual([]);
  }
});

it('withholds duplicate orders, foreign grants, mixed rules and changed anchors on drill-down', async () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  answer({ balance, purchaseSummary: singlePurchase, rewards: [purchaseGrant] });
  const rule = ruleToken(await render(query));
  const other = { ...purchaseGrant, id: rewardId(2), sourceReference: 'private-other', points: 15 };
  const summary = {
    ...singlePurchase,
    grossPoints: 1215,
    orderCount: 2,
    byRule: [{ ruleGrantId: purchaseGrant.id, grossPoints: 1215, grantCount: 2 }],
  };
  for (const change of [
    { rewards: [purchaseGrant, { ...other, sourceReference: purchaseGrant.sourceReference }] },
    { rewards: [purchaseGrant, { ...other, organizationId: 'ORG-B' }] },
    { rewards: [purchaseGrant, { ...other, userId: 'USR-B' }] },
    { rewards: [purchaseGrant, { ...other, ruleId: 'private-other-rule' }] },
    { purchaseSummary: { ...summary, byRule: [{ ...summary.byRule[0], ruleGrantId: other.id }] } },
    { purchaseSummary: { ...twiceRewarded, orderCount: 2 } },
  ]) {
    answer({ balance, purchaseSummary: summary, rewards: [purchaseGrant, other], ...change });
    const rejected = await render({ ...query, rule });
    expect(rejected).toContain('دریافت امتیازها ممکن نشد');
    expectNotDisclosed(rejected, ['۱٬۲۰۰', 'private-', 'ORG-B', 'USR-B']);
  }
});

it('keeps the points discrepancy filter on a mixed purchase, signed detail and return link', async () => {
  const session = member();
  const ctx = pageContext(session);
  const history = 'purchases';
  const query = { history, limit: '1', discrepancy: 'points' };
  answer({ balance, purchaseSummary: singlePurchase, rewards: [purchaseGrant] });
  const all = await render({ ctx, history, limit: '1' });
  expect(all).toContain('فقط خریدهای دارای مغایرت امتیاز');
  expect(all).toContain(pageHref(session, '/rewards', query).replaceAll('&', '&amp;'));
  const rewards = [
    purchaseGrant,
    { ...purchaseGrant, id: rewardId(1), ruleId: 'private-second-rule', points: 15 },
  ];
  answer({ balance, purchaseSummary: twiceRewarded, rewards });
  const html = await render({ ctx, ...query });
  expect(gateway.mock.calls.map(([url]) => String(url))).toContain(
    rewardsUrl +
      '?limit=1&triggerEvent=ORDER_COMPLETED&includeReservedPoints=true&discrepancy=points',
  );
  expect(html).toContain('حذف فیلتر مغایرت امتیاز');
  expect(html).toContain('name="discrepancy" value="points"');
  expect(html.match(/جمع امتیازهای این خرید/g)).toHaveLength(1);
  expect(html).toMatch(/جمع امتیازهای این خرید<\/span><strong[^>]*>۱٬۲۱۵ امتیاز/);
  const detail = detailToken(html);
  expect(html).toContain(
    pageHref(session, '/rewards', { ...query, detail }).replaceAll('&', '&amp;'),
  );
  answer({
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: twiceRewarded.grossPoints,
    outstandingRuleCount: 0,
    grants: rewards.map(({ id, points, grantedAt, triggerEvent }, index) => ({
      ...owner,
      id,
      points,
      grantedAt,
      triggerEvent,
      matchesEvaluation: true,
      matchesReservationPoints: index === 0,
    })),
  });
  const full = await render({ ctx, ...query, detail });
  expect(full).toContain(pageHref(session, '/rewards', query).replaceAll('&', '&amp;'));
  expect(full).toContain('امتیاز ثبت‌شده با مقدار رزروشده برابر است');
  expect(full).toContain('امتیاز ثبت‌شده با مقدار رزروشده مغایرت دارد');
  for (const page of [html, full]) {
    expectNotDisclosed(page, ['private-', 'IRR', balance.lifetimeCreditMinor, 'RWD_']);
  }
});

const olderGrants = 'نمایش امتیازهای قدیمی‌تر';
const newerGrants = 'نمایش امتیازهای جدیدتر';

function grantContinuation(html: string, label = olderGrants): string {
  const { cursor } = purchaseFilterQuery(html, label);
  if (!cursor) throw new Error('Missing grant continuation');
  const body = Buffer.from(cursor.split('.')[0] ?? '', 'base64url').toString('utf8');
  expectNotDisclosed([cursor, body], ['RWD_', 'ORG-A', 'USR-A', 'private-']);
  return cursor;
}

async function mixedPurchasePages(discrepancy: string, label: string) {
  const session = member();
  const ctx = pageContext(session);
  const history = { history: 'purchases', limit: '1' };
  const query = { ...history, discrepancy };
  const href = (params: Record<string, string>): string =>
    'href="' + pageHref(session, '/rewards', params).replaceAll('&', '&amp;') + '#recent-grants"';
  answer({ balance, purchaseSummary: singlePurchase, rewards: [purchaseGrant] });
  const all = await render({ ctx, ...history });
  expect(all).toContain(label);
  expect(all).toContain(href(query));
  const newer = {
    ...purchaseGrant,
    id: rewardId(501),
    sourceReference: 'private-newer',
    points: 10,
    grantedAt: '2026-04-05T10:00:00.000Z',
  };
  const rewards = [
    purchaseGrant,
    { ...purchaseGrant, id: rewardId(1), ruleId: 'private-second-rule', points: 15 },
  ];
  const purchaseSummary = {
    ...twiceRewarded,
    grossPoints: 1225,
    orderCount: 2,
    byRule: [
      { ruleGrantId: purchaseGrant.id, grossPoints: 1210, grantCount: 2 },
      { ruleGrantId: rewardId(1), grossPoints: 15, grantCount: 1 },
    ],
  };
  answer({ balance, purchaseSummary, rewards: [newer], nextCursor: newer.id });
  const first = await render({ ctx, ...query });
  const continued = { ...query, cursor: grantContinuation(first) };
  expect(first).toContain(href(continued));
  expect(first).toContain(href(history));
  expect(first).toContain(`name="discrepancy" value="${discrepancy}"`);
  answer({ balance, purchaseSummary, rewards });
  const last = await render({ ctx, ...continued });
  expect(gateway.mock.calls.map(([url]) => String(url))).toContain(
    rewardsUrl +
      `?limit=1&triggerEvent=ORDER_COMPLETED&includeReservedPoints=true&discrepancy=${discrepancy}&cursor=` +
      newer.id,
  );
  for (const html of [first, last]) {
    expect(html.match(/جمع امتیازهای این خرید/g)).toHaveLength(1);
    expect(html).toContain('>۱٬۲۲۵</dd>');
    expect(html).toContain('>۲</dd>');
  }
  expect(first).not.toContain('۱٬۲۱۵ امتیاز');
  expect(last).toContain('۱٬۲۱۵ امتیاز');
  expect(last).not.toContain('نمایش امتیازهای قدیمی‌تر');
  const detail = detailToken(last);
  expect(last).toContain(href({ ...continued, detail }));
  return { ctx, history, href, continued, first, last, rewards, detail };
}

it.each([
  ['shortfall', 'کسری', 'excess'],
  ['excess', 'مازاد', 'shortfall'],
])(
  'lists the offsetting purchase once under %s and keeps both differences in detail',
  async (kind, label, other) => {
    const { ctx, history, href, continued, first, last, rewards, detail } =
      await mixedPurchasePages(kind, `فقط خریدهای دارای ${label} امتیاز`);
    expect(last).toContain(href({ ...history, discrepancy: other }));
    expect(last).toContain(href(history));
    expect(last).toContain(`حذف فیلتر ${label} امتیاز`);
    answer({
      ...owner,
      totalPoints: balance.totalPoints,
      grossPoints: twiceRewarded.grossPoints,
      outstandingRuleCount: 0,
      grants: rewards.map(({ id, points, grantedAt, triggerEvent }, index) => ({
        ...owner,
        id,
        points,
        grantedAt,
        triggerEvent,
        matchesEvaluation: true,
        matchesReservationPoints: false,
        reservedPoints: index === 0 ? 1202 : 13,
      })),
    });
    const full = await render({ ctx, ...continued, detail });
    expect(full).toContain(href(continued));
    expect(full).toContain('جمع امتیاز مازاد</dt><dd>۲ امتیاز</dd>');
    expect(full).toContain('جمع کسری امتیاز</dt><dd>۲ امتیاز</dd>');
    for (const html of [first, last, full]) {
      expectNotDisclosed(html, [
        'private-',
        'IRR',
        balance.lifetimeCreditMinor,
        purchaseGrant.id,
        rewardId(1),
      ]);
    }
    for (const foreign of [{ organizationId: 'ORG-B' }, { userId: 'USR-B' }]) {
      answer({
        balance,
        purchaseSummary: singlePurchase,
        rewards: [{ ...purchaseGrant, ...foreign }],
      });
      const rejected = await render({ ctx, ...history, discrepancy: kind });
      expect(rejected).toContain('دریافت امتیازها ممکن نشد');
      expectNotDisclosed(rejected, ['۱٬۲۰۰', 'private-', 'ORG-B', 'USR-B']);
    }
  },
);

it('finds an older mixed purchase once and returns from signed detail to its evaluation filter', async () => {
  const { ctx, href, continued, first, last, rewards, detail } = await mixedPurchasePages(
    'evaluation',
    'فقط خریدهای دارای پاداش خارج از قواعد ارزیابی',
  );
  answer({
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: twiceRewarded.grossPoints,
    outstandingRuleCount: 0,
    grants: rewards.map(({ id, points, grantedAt, triggerEvent }, index) => ({
      ...owner,
      id,
      points,
      grantedAt,
      triggerEvent,
      matchesEvaluation: index === 0,
    })),
  });
  const full = await render({ ctx, ...continued, detail });
  const filter = purchaseFilterQuery(full);
  expect(filter).toEqual({ ctx, ...continued, detail, grants: 'unmatched' });
  const narrowed = await render(filter);
  expect(narrowed).toContain('۱۵ از ۱٬۲۱۵ امتیاز');
  for (const html of [full, narrowed]) {
    expect(html).toContain(href(continued));
    expect(html).toMatch(/جمع ناخالص امتیازهای این خرید.*>۱٬۲۱۵ امتیاز</);
  }
  for (const html of [first, last, full, narrowed]) {
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expectNotDisclosed(html, [
      'private-',
      'IRR',
      balance.lifetimeCreditMinor,
      purchaseGrant.id,
      rewardId(1),
    ]);
  }
});

it('rejects invalid or repeated discrepancy filters without requesting reward history', async () => {
  const ctx = pageContext(member());
  answer({ balance, purchaseSummary: singlePurchase, rewards: [purchaseGrant] });
  for (const params of [
    { discrepancy: 'points' },
    { discrepancy: 'evaluation' },
    { discrepancy: 'shortfall' },
    { discrepancy: 'excess' },
    { history: 'purchases', discrepancy: ['shortfall', 'excess'] },
    { history: 'purchases', discrepancy: ['points', 'evaluation'] },
    { history: 'purchases', discrepancy: 'unknown' },
    { history: 'purchases', discrepancy: ['points', 'points'] },
    { history: 'purchases', discrepancy: 'points', outstandingCursor: 'invalid' },
  ]) {
    expect(await render({ ctx, ...params })).toContain('پیوند سابقه امتیازها معتبر نیست');
  }
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual(
    expect.arrayContaining([rewardsUrl + '/participation', rewardsUrl + '/recognition']),
  );
  expect(
    gateway.mock.calls.every(([url]) =>
      [rewardsUrl + '/participation', rewardsUrl + '/recognition'].includes(String(url)),
    ),
  ).toBe(true);
});

it('shows each tied purchase once across Tehran-filtered single-order pages', async () => {
  const session = member();
  const ctx = pageContext(session);
  const query = { history: 'purchases', limit: '1', ...grantDates };
  const head = {
    ...purchaseGrant,
    id: rewardId(3),
    ruleId: 'private-second-rule',
    points: 11,
    grantedAt: '2026-03-01T20:29:59.999Z',
  };
  const sibling = {
    ...purchaseGrant,
    id: rewardId(1),
    points: 7,
    grantedAt: '2026-02-28T20:30:00.000Z',
  };
  const other = {
    ...sibling,
    grantedAt: head.grantedAt,
    id: rewardId(2),
    points: 13,
    sourceReference: 'private-other',
  };
  const purchaseSummary = {
    ...singlePurchase,
    grossPoints: 31,
    orderCount: 2,
    byRule: [
      { ruleGrantId: rewardId(1), grossPoints: 20, grantCount: 2 },
      { ruleGrantId: rewardId(3), grossPoints: 11, grantCount: 1 },
    ],
  };
  const response = { balance, purchaseSummary, rewards: [head, sibling], nextCursor: head.id };
  answer(response);
  const first = await render({ ctx, ...query });
  const continued = { ...query, cursor: grantContinuation(first) };
  expect(first).toContain(pageHref(session, '/rewards', continued).replaceAll('&', '&amp;'));
  answer({ balance, purchaseSummary, rewards: [other] });
  const last = await render({ ctx, ...continued });
  expect(gateway.mock.calls.map(([url]) => String(url))).toContain(
    rewardsUrl +
      '?limit=1&triggerEvent=ORDER_COMPLETED&includeReservedPoints=true&grantedFrom=2026-03-01&grantedThrough=2026-03-01&cursor=' +
      head.id,
  );
  for (const [html, total] of [
    [first, '۱۸'],
    [last, '۱۳'],
  ] as const) {
    expect(html).toContain('dir="rtl"');
    expect(
      Array.from(
        html.matchAll(/جمع امتیازهای این خرید<\/span><strong[^>]*>([^<]+)<\/strong>/g),
        (m) => m[1],
      ),
    ).toEqual([total + ' امتیاز']);
    expect(html).toContain('>۳۱</dd>');
    expect(html).toContain('>۲</dd>');
    expectNotDisclosed(html, ['private-', 'IRR']);
  }
  expect(last).not.toContain('نمایش امتیازهای قدیمی‌تر');

  const rule = ruleToken(last);
  const selected = { ...query, rule };
  const href = (params: Record<string, string>): string =>
    'href="' + pageHref(session, '/rewards', params).replaceAll('&', '&amp;') + '#recent-grants"';
  expect(last).toContain(href(selected));
  expect(last).toContain('نمایش خریدهای قاعدهٔ ۱');
  const summary = { ...purchaseSummary, grossPoints: 20, byRule: [purchaseSummary.byRule[0]] };
  answer({ balance, purchaseSummary: summary, rewards: [other], nextCursor: other.id });
  const match = await render({ ctx, ...selected });
  const tailParams = { ...selected, cursor: grantContinuation(match) };
  expect(match).toContain(href(tailParams));
  expect(match).toContain('۱۳ امتیاز');
  answer({ balance, purchaseSummary: summary, rewards: [sibling] });
  const tail = await render({ ctx, ...tailParams });
  expect(purchaseFilterQuery(tail, newerGrants)).toEqual({ ctx, ...selected });
  expect(tail).toContain('۷ امتیاز');
  expect(tail).not.toContain('نمایش امتیازهای قدیمی‌تر');
  expect(gateway.mock.calls.map(([url]) => String(url))).toContain(
    rewardsUrl +
      '?limit=1&triggerEvent=ORDER_COMPLETED&includeReservedPoints=true&grantedFrom=2026-03-01&grantedThrough=2026-03-01&ruleGrantId=' +
      sibling.id +
      '&cursor=' +
      other.id,
  );
  for (const html of [match, tail]) {
    expect(html).toContain('فقط پاداش‌های قاعدهٔ انتخابی');
    expect(html).toContain('فقط امتیاز قاعدهٔ انتخابی برای هر خرید');
    expect(html).toContain('جمع امتیازهای این خرید از قاعدهٔ انتخابی');
    expect(html).toContain('>۲۰</dd>');
    expect(html).toContain('>۲</dd>');
    expect(html).toContain(href(query));
    expect(html).toContain(href({ history: query.history, rule, limit: query.limit }));
    expect(html).toContain('name="rule" value="' + rule + '"');
    expect(html.match(/جمع امتیازهای این خرید/g)).toHaveLength(1);
    expectNotDisclosed(html, ['private-', 'IRR', '۱۱ امتیاز', '۱۸ امتیاز', '۳۱ امتیاز']);
  }
  // The rule was selected via sibling, but the first page links to another purchase.
  answer({
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: other.points,
    grants: [
      {
        ...owner,
        id: other.id,
        points: other.points,
        grantedAt: other.grantedAt,
        triggerEvent: other.triggerEvent,
      },
    ],
  });
  const firstDetail = await render({ ctx, ...selected, detail: detailToken(match) });
  expect(firstDetail).toContain('۱۳ از ۱۳ امتیاز');
  const detail = detailToken(tail);
  expect(tail).toContain(href({ ...tailParams, detail }));
  answer({
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: 18,
    grants: [head, sibling].map(({ id, points, grantedAt, triggerEvent }) => ({
      ...owner,
      id,
      points,
      grantedAt,
      triggerEvent,
    })),
  });
  const full = await render({ ctx, ...tailParams, detail });
  expect(full).toContain('پاداش‌های همهٔ قواعد');
  expect(full).toMatch(/جمع ناخالص امتیازهای این خرید.*>۱۸ امتیاز</);
  expect(full).toMatch(/سهم قاعدهٔ انتخابی از امتیازهای ثبت‌شده.*>۷ از ۱۸ امتیاز</);
  expect(full).toContain(href(tailParams));
  const links = grantRuleLinks(full);
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(Object.fromEntries(link.searchParams)).toEqual({
      ctx,
      ...query,
      rule: expect.any(String),
    });
  }
  answer({
    balance,
    purchaseSummary: { ...summary, grossPoints: 0, orderCount: 0, byRule: [] },
    rewards: [],
  });
  const empty = await render({
    ctx,
    ...selected,
    grantedFrom: '2026-02-01',
    grantedThrough: '2026-02-01',
  });
  expect(empty).toContain('نمایش همهٔ قواعد');
  expect(empty).toContain('در این فهرست امتیازی برای نمایش وجود ندارد');
  expect(empty).toContain('>۰</dd>');
  for (const change of [
    { nextCursor: sibling.id },
    { rewards: [head, other, sibling] },
    { rewards: [head, { ...sibling, userId: 'USR-B' }] },
    { rewards: [head, { ...sibling, organizationId: 'ORG-B' }] },
  ]) {
    answer({ ...response, ...change });
    const html = await render({ ctx, ...query });
    expect(html).toContain('دریافت امتیازها ممکن نشد');
    expect(html).not.toMatch(/۱٬۲۳۴|جمع امتیازهای این خرید|private-/);
  }
});

it('keeps Tehran grant dates and totals across pages and full purchase detail, resetting the cursor on edits', async () => {
  const session = member();
  const ctx = pageContext(session);
  const expanded = { history: 'purchases', limit: '100', ...grantDates };
  const anchor = rewardId(2);
  const link = (query: Record<string, string>): string =>
    `href="${pageHref(session, '/rewards', query).replaceAll('&', '&amp;')}#recent-grants"`;
  const rows = fullPage.map(({ id }) => ({
    ...purchaseGrant,
    id,
    points: 1,
    sourceReference: `private-order-${id}`,
    grantedAt: '2026-03-01T20:29:59.999Z',
  }));
  const purchaseSummary = {
    ...singlePurchase,
    grossPoints: 101,
    orderCount: 101,
    byRule: [{ ruleGrantId: rewardId(1), grossPoints: 101, grantCount: 101 }],
  };
  answer({ balance, purchaseSummary, rewards: rows, nextCursor: anchor });
  const first = await render({ ctx, ...expanded });
  const continued = { ...expanded, cursor: grantContinuation(first) };
  expect(first).toContain(link(continued));
  const start = '2026-02-28T20:30:00.000Z';
  answer({
    balance,
    purchaseSummary,
    rewards: [{ ...purchaseGrant, id: rewardId(1), points: 1, grantedAt: start }],
  });
  const last = await render({ ctx, ...continued });
  expect(gateway.mock.calls.map(([url]) => String(url))).toContain(
    expandedPurchasesUrl + '&grantedFrom=2026-03-01&grantedThrough=2026-03-01&cursor=' + anchor,
  );
  for (const html of [first, last]) {
    expect(html).toContain('>۱۰۱</dd>');
    expect(html).toContain('۱۰۱ پاداش');
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expect(html).toContain('در بازهٔ انتخابی');
    expect(html).toContain(link({ history: 'purchases' }));
    expectNotDisclosed(html, ['private-', 'IRR']);
    const form =
      html.match(/<form[^>]*action="\/rewards#recent-grants"[\s\S]*?<\/form>/)?.[0] ?? '';
    expect(form).toContain('method="get"');
    expect(form.match(/name="ctx"/g)).toHaveLength(1);
    expect(form).toContain(`type="hidden" name="ctx" value="${ctx}"`);
    for (const name of Object.keys(expanded)) expect(form).toContain(`name="${name}"`);
    expect(form).not.toMatch(/name="(cursor|detail)"/);
  }
  const detail = detailToken(last);
  expect(last).toContain(link({ ...continued, detail }));
  const grants = [start, '2026-02-28T20:29:59.999Z'].map((grantedAt, index) => ({
    ...owner,
    id: rewardId(index + 1),
    points: 1,
    triggerEvent: purchaseGrant.triggerEvent,
    grantedAt,
  }));
  answer({ ...owner, totalPoints: 1234, grossPoints: 2, grants });
  const page = await render({ ctx, ...continued, detail });
  expect(page).toContain(link(continued));
  expect(page).toContain('خارج از بازهٔ انتخابی');
  expect(page).toContain('۲ امتیاز');
});

it('allows blank ends and shows zero matches separately from the current balance', async () => {
  answer({
    balance,
    purchaseSummary: { ...singlePurchase, grossPoints: 0, orderCount: 0, byRule: [] },
    rewards: [],
  });
  const html = await render({
    ctx: pageContext(member()),
    history: 'purchases',
    ...grantDates,
    grantedFrom: '',
  });
  expect(gateway.mock.calls.map(([url]) => String(url))).toContain(
    purchasesUrl + '&grantedThrough=2026-03-01',
  );
  expect(html).toContain('>۱٬۲۳۴</dd>');
  expect(html.match(/>۰<\/dd>/g)).toHaveLength(2);
});

it('rejects invalid, duplicated or misplaced dates without requesting grants or echoing input', async () => {
  answer({ balance, rewards: [grant] });
  for (const query of [
    { grantedFrom: '2026-02-29' },
    { ...grantDates, grantedThrough: '2026-02-28' },
    { grantedFrom: ['2026-03-01', '2026-03-01'] },
    { grantedThrough: 'private-input' },
    { ...grantDates, history: undefined },
  ]) {
    const html = await render({ ctx: pageContext(member()), history: 'purchases', ...query });
    expect(html).toContain('بازهٔ تاریخ دریافت امتیاز خرید معتبر نیست');
    expectNotDisclosed(html, ['private-input', '۱٬۲۳۴']);
  }
  expect(gateway.mock.calls.every(([url]) => String(url).startsWith(rewardsUrl + '/'))).toBe(true);
});

it.each(['2026-02-28T20:29:59.999Z', '2026-03-01T20:30:00.000Z'])(
  'withholds out-of-range purchase data at %s',
  async (grantedAt) => {
    answer({
      balance,
      rewards: [{ ...purchaseGrant, grantedAt }],
      purchaseSummary: singlePurchase,
    });
    const html = await render({ ctx: pageContext(member()), history: 'purchases', ...grantDates });
    expect(html).toContain('دریافت امتیازها ممکن نشد');
    expectNotDisclosed(html, ['private-', '۱٬۲۳۴', grantedAt]);
  },
);

it('resets the cursor on filter changes and keeps purchases scoped through expansion and continuation', async () => {
  const session = member();
  const ctx = pageContext(session);
  const filter = { history: 'purchases' };
  const expanded = { ...filter, limit: '100' };
  const link = (query: Record<string, string>): string =>
    `href="${pageHref(session, '/rewards', query).replaceAll('&', '&amp;')}#recent-grants"`;
  const activities = fullPage.map((row, index) => ({ ...row, id: rewardId(201 - index) }));
  answer({ balance, rewards: activities, nextCursor: rewardId(102) });
  const all = await render({ ctx, limit: '100', cursor: rewardId(202) });
  expect(all).toContain('فقط خریدهای تکمیل‌شده');
  expect(all).toContain(link(filter));

  const purchaseSummary = {
    ...singlePurchase,
    grossPoints: 148,
    orderCount: 101,
    byRule: [
      { ruleGrantId: rewardId(2), grossPoints: 101, grantCount: 101 },
      { ruleGrantId: rewardId(1), grossPoints: 47, grantCount: 1 },
    ],
  };
  const purchases = fullPage.map(({ id }, index) => ({
    ...purchaseGrant,
    sourceReference: index === 0 ? purchaseGrant.sourceReference : `private-order-${index}`,
    id,
    points: 1,
    grantedAt: olderGrant.grantedAt,
  }));
  const sibling = {
    ...purchaseGrant,
    id: rewardId(1),
    ruleId: 'private-second-rule',
    points: 47,
    grantedAt: olderGrant.grantedAt,
  };
  answer({
    balance,
    purchaseSummary,
    rewards: [...purchases.slice(0, 25), sibling],
    nextCursor: purchases[24]?.id,
  });
  const recent = await render({ ctx, ...filter });
  expect(recent).toContain(link(expanded));
  expect(recent).toContain(olderGrant.grantedAt);
  answer({
    balance,
    purchaseSummary,
    rewards: [...purchases, sibling],
    nextCursor: rewardId(2),
  });
  const first = await render({ ctx, ...expanded });
  const continued = { ...expanded, cursor: grantContinuation(first) };
  expect(first).toContain(link(filter));
  expect(first).toContain(link(continued));
  answer({
    balance,
    purchaseSummary,
    rewards: [
      {
        ...purchaseGrant,
        id: rewardId(0),
        sourceReference: 'private-tail',
        points: 1,
        grantedAt: olderGrant.grantedAt,
      },
    ],
  });
  const last = await render({ ctx, ...continued });
  expect(last).toContain('۴۷ امتیاز');
  expect(last).not.toContain('نمایش امتیازهای قدیمی‌تر');
  const subtotal = /جمع امتیازهای این خرید<\/span><strong[^>]*>([^<]+)<\/strong>/g;
  for (const [html, count] of [
    [recent, 25],
    [first, 100],
  ] as const) {
    expect(Array.from(html.matchAll(subtotal), (match) => match[1])).toEqual([
      '۴۸ امتیاز',
      ...Array(count - 1).fill('۱ امتیاز'),
    ]);
  }
  expect(Array.from(last.matchAll(subtotal), (match) => match[1])).toEqual(['۱ امتیاز']);
  for (const html of [recent, first, last]) {
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('موجودی فعلی امتیازهای من');
    expect(html).toContain('امتیاز خریدهای تکمیل‌شده');
    expect(html).toMatch(/کل امتیازهای کسب‌شده از خرید<\/dt><dd[^>]*>۱۴۸<\/dd>/);
    expect(html).toMatch(/تعداد سفارش‌های امتیازدار<\/dt><dd[^>]*>۱۰۱<\/dd>/);
    expect(html).toMatch(/قاعدهٔ ۱<.*?>۱۰۱ امتیاز<.*?>۱۰۱ پاداش</);
    expect(html).toMatch(/قاعدهٔ ۲<.*?>۴۷ امتیاز<.*?>۱ پاداش</);
    expect(html).toContain('نمایش همهٔ امتیازها');
    expect(html).toContain(link({}));
    expectNotDisclosed(html, [
      'ثبت کارکرد',
      'ORDER_COMPLETED',
      'private-',
      balance.lifetimeCreditMinor,
      grant.creditAmountMinor,
      '۹۹۰۰۰',
      'IRR',
      'USR-A',
      'ORG-A',
    ]);
  }
  const grants = [
    {
      ...owner,
      id: rewardId(101),
      points: 1,
      triggerEvent: purchaseGrant.triggerEvent,
      grantedAt: olderGrant.grantedAt,
    },
    {
      ...owner,
      id: rewardId(1),
      points: 47,
      triggerEvent: purchaseGrant.triggerEvent,
      grantedAt: olderGrant.grantedAt,
    },
  ];
  answer({ ...owner, totalPoints: 1234, grossPoints: 48, grants });
  for (const [html, query, id] of [
    [first, expanded, rewardId(101)],
    [recent, filter, rewardId(101)],
  ] as const) {
    const detail = detailToken(html);
    expect(html).toContain(link({ ...query, detail }));
    expect(
      JSON.stringify(JSON.parse(Buffer.from(detail.split('.')[0] ?? '', 'base64url').toString())),
    ).not.toContain('private-');
    const page = await render({ ctx, ...query, detail });
    expect(gateway.mock.calls.map(([url]) => String(url))).toContain(
      rewardsUrl + '/purchase?grantId=' + id + '&includeReservedPoints=true',
    );
    expect(page).toContain(link(query));
    expect(page).toContain('بازگشت به سابقهٔ خریدها');
    expect(page).not.toContain('سهم قاعدهٔ انتخابی');
    expect(page).toMatch(/جمع ناخالص امتیازهای این خرید.*۴۸ امتیاز.*۱ امتیاز.*۴۷ امتیاز/);
    expect(page).toContain('>۱٬۲۳۴</dd>');
    expectNotDisclosed(page, [
      'private-',
      'جمع امتیازهای این خرید',
      '۱۴۸',
      'USR-A',
      'ORG-A',
      'IRR',
      id,
    ]);
  }
  answer({ balance, rewards: [grant] });
  expect(await render()).toContain('ثبت کارکرد');
  expect(
    gateway.mock.calls
      .map(([url]) => String(url))
      .filter((url) => !url.startsWith(rewardsUrl + '/')),
  ).toEqual([
    expandedUrl + '&cursor=' + rewardId(202),
    purchasesUrl,
    expandedPurchasesUrl,
    expandedPurchasesUrl + '&cursor=' + rewardId(2),
    rewardsUrl,
  ]);
});

const pendingPurchase = {
  ...owner,
  triggerEvent: 'ORDER_COMPLETED',
  outcome: 'EVALUATED',
  evaluatedAt: grant.grantedAt,
  outstandingRuleCount: 2,
  matchedGrantId: null,
};

describe('personal purchase points overview', () => {
  const rulesUrl = 'http://gateway.test:3000/v1/rewards/rules';
  const unknown = 'امکان دریافت امتیاز از تکمیل سفارش خرید مشخص نیست.';
  const posted = { balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase };
  const partial = {
    ...posted,
    outstandingPurchases: [
      { ...pendingPurchase, matchedGrantId: purchaseGrant.id, outstandingRuleCount: 1 },
    ],
    outstandingSummary: {
      ...owner,
      triggerEvent: pendingPurchase.triggerEvent,
      orderCount: 1,
      outstandingPoints: 5,
    },
  };
  const rule = {
    organizationId: owner.organizationId,
    triggerEvent: pendingPurchase.triggerEvent,
    status: 'ACTIVE',
    points: 9876,
    periodCap: null,
    periodType: null,
    validFrom: grant.grantedAt,
    validTo: null,
    label: 'private-rule',
  };

  function overview(session: WebSession): Promise<string> {
    jest.mocked(currentSession).mockResolvedValue(session);
    return render({ history: 'purchases', ctx: pageContext(session) });
  }

  function answerRules(data: unknown, status = 200): void {
    const fallback = gateway.getMockImplementation();
    if (!fallback) throw new Error('Missing personal reads');
    gateway.mockImplementation(async (...args) =>
      String(args[0]) === rulesUrl ? Response.json(data, { status }) : fallback(...args),
    );
  }

  it.each([true, false])(
    'keeps historical grants and reservations when posting is %s',
    async (enabled) => {
      const session = member(['ORGANIZATION_ADMIN']);
      answer(partial);
      answerRules({
        items: [rule],
        purchasePostingAvailable: enabled,
        purchaseTriggerAvailable: !enabled,
        grantsAvailable: !enabled,
      });
      const html = await overview(session);
      expect(html).toContain(
        enabled
          ? 'امکان ثبت امتیاز غیرنقدی وجود دارد'
          : 'حتی با وجود قاعدهٔ معتبر امتیازی ثبت نمی‌شود',
      );
      expect(html).toMatch(/ثبت‌شده \(ناخالص\).*?>۱٬۲۰۰<\/dd>/);
      expect(html).toMatch(/امتیاز رزروشدهٔ ثبت‌نشده.*?>۵<\/dd>/);
      expect(html).toContain('بدون اعمال فیلترها');
      expect(html).toContain('>۱٬۲۳۴</dd>');
      expectNotDisclosed(html, [
        unknown,
        '۹٬۸۷۶',
        'private-rule',
        'ORG-A',
        'USR-A',
        purchaseGrant.id,
      ]);
      expect(gateway.mock.calls.map(([url]) => String(url)).sort()).toEqual(
        [purchasesUrl, rewardsUrl + '/participation', rewardsUrl + '/recognition', rulesUrl].sort(),
      );
      for (const [, init] of gateway.mock.calls) {
        expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
        const headers = new Headers(init.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
        expect(headers.get('x-organization-id')).toBe(owner.organizationId);
      }
    },
  );

  it('does not request rules as a driver or manufacture a net or reserved amount', async () => {
    answer({
      ...posted,
      purchasePostingAvailable: true,
      compensationPoints: '-9876',
      netPoints: '-8676',
    });
    const html = await overview(member());
    expect(html).toContain(unknown);
    expect(html).toContain('اطلاعات رزرو در دسترس نیست.');
    expect(html).toContain('مقدار کسر امتیاز بابت برگشت در دسترس نیست.');
    expectNotDisclosed(html, ['۹٬۸۷۶', '۸٬۶۷۶', '9876', '8676', 'امتیاز رزروشدهٔ ثبت‌نشده']);
    expect(gateway.mock.calls.map(([url]) => String(url))).not.toContain(rulesUrl);
  });

  it.each([
    [200, { items: [], grantsAvailable: true, purchaseTriggerAvailable: true }],
    [200, { items: [], purchasePostingAvailable: 'false' }],
    [200, { items: [{ ...rule, organizationId: 'ORG-B' }], purchasePostingAvailable: true }],
    [403, { items: [], purchasePostingAvailable: true }],
    [503, { items: [], purchasePostingAvailable: false }],
  ] as const)(
    'retains verified history without trusted posting evidence (%s, case %#)',
    async (status, data) => {
      answer(partial);
      answerRules(data, status);
      const html = await overview(member(['UNION_ADMIN']));
      expect(html).toContain(unknown);
      expect(html).toContain('>۱٬۲۰۰</dd>');
      expect(html).toContain('>۵</dd>');
      expectNotDisclosed(html, ['ORG-B', '۹٬۸۷۶', 'private-rule']);
    },
  );

  it.each([{ organizationId: 'ORG-B' }, { userId: 'USR-B' }])(
    'rejects foreign reservations before reading rules (%#)',
    async (foreign) => {
      answer({ ...partial, outstandingSummary: { ...partial.outstandingSummary, ...foreign } });
      const html = await overview(member(['ORGANIZATION_ADMIN']));
      expect(html).toContain('دریافت امتیازها ممکن نشد');
      expectNotDisclosed(html, ['وضعیت امتیاز خرید', '۱٬۲۳۴', '۱٬۲۰۰', 'ORG-B', 'USR-B']);
      expect(gateway.mock.calls.map(([url]) => String(url))).not.toContain(rulesUrl);
    },
  );
});

it('keeps six purchases in the summary across pages, partial posting and replay', async () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  const rows = Array.from({ length: 6 }, (_, i) => ({
    ...pendingPurchase,
    evaluationRef: String(i + 1).repeat(64),
  }));
  const nextOutstandingCursor =
    Buffer.from(pendingPurchase.evaluatedAt).toString('base64url') + rows[4]?.evaluationRef;
  const outstandingSummary = {
    ...owner,
    triggerEvent: pendingPurchase.triggerEvent,
    orderCount: 6,
    outstandingPoints: 7290,
  };
  const before = {
    balance: { ...balance, totalPoints: 34 },
    rewards: [],
    purchaseSummary: { ...singlePurchase, grossPoints: 0, orderCount: 0, byRule: [] },
    outstandingSummary,
  };
  answer({ ...before, outstandingPurchases: rows.slice(0, 5), nextOutstandingCursor });
  const first = await render(query);
  const outstandingCursor = first.match(/outstandingCursor=([A-Za-z0-9_.-]+)/)?.[1];
  if (!outstandingCursor) throw new Error('Missing continuation for sixth purchase');
  answer({ ...before, outstandingPurchases: rows.slice(5) });
  for (const html of [first, await render({ ...query, outstandingCursor })]) {
    expect(html).toMatch(/تعداد خریدهای با امتیاز ثبت‌نشده.*?>۶<\/dd>/);
    expect(html).toMatch(/امتیاز رزروشدهٔ ثبت‌نشده.*?>۷٬۲۹۰<\/dd>/);
    expect(html).toContain('>۳۴</dd>');
    expectNotDisclosed(html, [
      'ORG-A',
      'USR-A',
      'IRR',
      balance.lifetimeCreditMinor,
      nextOutstandingCursor,
    ]);
  }
  answer({
    ...before,
    outstandingPurchases: rows.slice(0, 5),
    nextOutstandingCursor,
    outstandingSummary: { ...outstandingSummary, outstandingPoints: null },
  });
  const unknown = await render(query);
  expect(unknown).toContain('>۶</dd>');
  expect(unknown).toContain('>نامشخص</dd>');
  expect(unknown).toContain('اطلاعات رزرو');
  expect(unknown).not.toContain('۷٬۲۹۰');

  answer({
    balance,
    rewards: [purchaseGrant],
    purchaseSummary: singlePurchase,
    outstandingPurchases: [
      { ...pendingPurchase, matchedGrantId: purchaseGrant.id, outstandingRuleCount: 1 },
      ...rows.slice(1, 5),
    ],
    nextOutstandingCursor,
    outstandingSummary: { ...outstandingSummary, outstandingPoints: 6090 },
  });
  for (const html of [await render(query), await render(query)]) {
    expect(html).toContain('>۶</dd>');
    expect(html).toContain('>۶٬۰۹۰</dd>');
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expect(html).toContain('>۱٬۲۰۰</dd>');
  }
  answer({
    balance: { ...balance, totalPoints: 1249 },
    purchaseSummary: twiceRewarded,
    rewards: [
      purchaseGrant,
      { ...purchaseGrant, id: rewardId(1), ruleId: 'private-second-rule', points: 15 },
    ],
    outstandingPurchases: rows.slice(1),
    outstandingSummary: { ...outstandingSummary, orderCount: 5, outstandingPoints: 6075 },
  });
  const posted = await render(query);
  expect(posted).toContain('>۵</dd>');
  expect(posted).toContain('>۶٬۰۷۵</dd>');
  expect(posted).toContain('>۱٬۲۴۹</dd>');
});

it('rejects foreign, contradictory or over-disclosing unposted totals', async () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  const posted = { balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase };
  const summary = {
    ...owner,
    triggerEvent: pendingPurchase.triggerEvent,
    orderCount: 1,
    outstandingPoints: 12,
  };
  for (const invalid of [
    { organizationId: 'ORG-B' },
    { userId: 'USR-B' },
    { triggerEvent: 'USAGE_RECORDED' },
    { orderCount: 0 },
    { orderCount: 2 },
    { outstandingPoints: 1 },
    { outstandingPoints: Number.MAX_SAFE_INTEGER + 1 },
    { creditAmountMinor: '990001' },
  ]) {
    answer({
      ...posted,
      outstandingPurchases: [pendingPurchase],
      outstandingSummary: { ...summary, ...invalid },
    });
    const page = await render(query);
    expect(page).toContain('دریافت امتیازها ممکن نشد');
    expectNotDisclosed(page, ['۱٬۲۳۴', 'ORG-B', 'USR-B', '990001', 'امتیاز رزروشدهٔ ثبت‌نشده']);
  }
  answer({
    ...posted,
    outstandingPurchases: [],
    outstandingSummary: { ...summary, orderCount: 0, outstandingPoints: 0 },
  });
  expect(await render(query)).toMatch(/امتیاز رزروشدهٔ ثبت‌نشده.*?>۰<\/dd>/);
});

it('pages seven tied open purchases separately from a completed purchase and blocks foreign links', async () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  const posted = { balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase };
  const rows = Array.from({ length: 7 }, (_, index) => ({
    ...pendingPurchase,
    evaluationRef: String(index + 1).repeat(64),
  }));
  const nextOutstandingCursor =
    Buffer.from(pendingPurchase.evaluatedAt).toString('base64url') + rows[4]?.evaluationRef;
  const references = (html: string): string[] =>
    Array.from(
      html.matchAll(/name="recheck" value="([^"]+)"/g),
      ([, token]) =>
        JSON.parse(Buffer.from(token?.split('.')[0] ?? '', 'base64url').toString())
          .evaluationRef as string,
    );
  answer({ ...posted, outstandingPurchases: rows.slice(0, 5), nextOutstandingCursor });
  const first = await render(query);
  expect(first).toContain('ارزیابی‌های قدیمی‌تر');
  expect(first).not.toContain(nextOutstandingCursor);
  expect(first).not.toContain('امتیازهای ثبت‌شدهٔ این خرید');
  expect(references(first)).toHaveLength(5);
  const outstandingCursor = first.match(/outstandingCursor=([A-Za-z0-9_.-]+)/)?.[1];
  if (!outstandingCursor) throw new Error('Missing signed outstanding link');
  gateway.mockClear();
  answer({ ...posted, outstandingPurchases: rows.slice(5) });
  const tail = await render({ ...query, outstandingCursor });
  expect(String(gateway.mock.calls[0]?.[0])).toBe(
    purchasesUrl + '&outstandingCursor=' + nextOutstandingCursor,
  );
  expect(references(tail)).toHaveLength(2);
  expect([...references(first), ...references(tail)]).toEqual(rows.map((row) => row.evaluationRef));
  expect(tail).not.toContain('ارزیابی‌های قدیمی‌تر');
  expect(tail).toContain('بازگشت به تازه‌ترین ارزیابی‌ها');
  expect(tail).toContain('>۱٬۲۳۴</dd>');
  expect(tail).not.toMatch(/private-|RWD_|USR-A|ORG-A/);
  answer({ ...posted, outstandingPurchases: [] });
  expect(await render({ ...query, outstandingCursor })).toContain(
    'خرید دیگری با امتیاز ثبت‌نشده باقی نمانده است.',
  );
  answer({}, 400);
  const invalid = 'پیوند سابقه امتیازها معتبر نیست';
  expect(await render({ ...query, outstandingCursor })).toContain(invalid);
  gateway.mockClear();
  for (const token of [
    nextOutstandingCursor,
    outstandingCursor + 'x',
    [outstandingCursor, outstandingCursor],
  ]) {
    expect(await render({ ...query, outstandingCursor: token })).toContain(invalid);
  }
  const otherTenant = {
    ...member(),
    organizationId: 'ORG-B',
    accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
      sub: 'subject',
      rasta_uid: owner.userId,
    }),
  };
  jest.mocked(currentSession).mockResolvedValue(otherTenant);
  expect(await render({ ...query, ctx: pageContext(otherTenant), outstandingCursor })).toContain(
    invalid,
  );
  expect(gateway.mock.calls.some(([url]) => String(url).startsWith(rewardsUrl + '?'))).toBe(false);
});

it('shows grantless evaluations without an order ID and counts only points posted on each refresh', async () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  answer({
    balance: null,
    rewards: [],
    outstandingPurchases: [pendingPurchase],
    purchaseSummary: { ...singlePurchase, grossPoints: 0, orderCount: 0, byRule: [] },
  });
  const empty = await render(query);
  expect(empty).toContain('۲ قاعده بدون امتیاز ثبت‌شده');
  expect(empty).toContain(pendingPurchase.evaluatedAt);
  expect(empty).toContain('بررسی دوباره برای این خرید در دسترس نیست.');
  expect(empty).not.toContain('oldest-outstanding-recheck');
  expect(empty).toContain('برای این ارزیابی هنوز امتیازی ثبت نشده است.');
  expect(empty).not.toMatch(/موجودی فعلی امتیازهای من|detail=|private-|name="recheck"/);
  expect(String(gateway.mock.calls[0]?.[0])).toBe(purchasesUrl);

  answer({
    balance,
    rewards: [purchaseGrant],
    purchaseSummary: singlePurchase,
    outstandingPurchases: [
      { ...pendingPurchase, outstandingRuleCount: 1, matchedGrantId: purchaseGrant.id },
    ],
  });
  const partial = await render(query);
  expect(partial).toContain('۱ قاعده بدون امتیاز ثبت‌شده');
  expect(partial).toContain('>۱٬۲۳۴</dd>');
  expect(partial).toContain('>۱٬۲۰۰</dd>');
  expect(partial).toContain('امتیازهای ثبت‌شدهٔ این خرید');
  expect(detailToken(partial)).not.toBe(purchaseGrant.id);
  expect(partial).not.toMatch(/private-|RWD_|USR-A|ORG-A|IRR/);

  answer({
    balance: { ...balance, totalPoints: 1249 },
    purchaseSummary: twiceRewarded,
    rewards: [
      purchaseGrant,
      { ...purchaseGrant, id: rewardId(1), ruleId: 'private-second-rule', points: 15 },
    ],
    outstandingPurchases: [],
  });
  const complete = await render(query);
  expect(complete).not.toContain('ارزیابی‌های اخیر خرید');
  expect(complete).toContain('>۱٬۲۴۹</dd>');
  expect(complete).toContain('>۱٬۲۱۵</dd>');
});

it('withholds the snapshot for foreign, non-evaluated or inconsistent outstanding purchases', async () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  for (const invalid of [
    { organizationId: 'ORG-B' },
    { userId: 'USR-B' },
    { outcome: 'NO_RULE' },
    { triggerEvent: 'USAGE_RECORDED' },
    { outstandingRuleCount: 0 },
    { evaluatedAt: 'private-time' },
    { evaluationRef: 'private-order' },
    { evaluationRef: 'a'.repeat(64), matchedGrantId: purchaseGrant.id },
    { sourceReference: 'private-order' },
    { matchedGrantId: rewardId(1) },
    { points: 123 },
  ]) {
    answer({
      balance,
      rewards: [purchaseGrant],
      purchaseSummary: singlePurchase,
      outstandingPurchases: [pendingPurchase, { ...pendingPurchase, ...invalid }],
    });
    const page = await render(query);
    expect(page).toContain('دریافت امتیازها ممکن نشد');
    expect(page).not.toMatch(/۱٬۲۳۴|ارزیابی‌های اخیر خرید|private-|ORG-B|USR-B/);
  }
});

const restoreGrants = 'نمایش همهٔ پاداش‌های این خرید';
const excessGrants = 'فقط پاداش‌های دارای مازاد امتیاز';
const shortfallGrants = 'فقط پاداش‌های دارای کسری امتیاز';

function purchaseFilterQuery(
  html: string,
  label = 'فقط پاداش‌های خارج از قواعد ارزیابی اولیه',
): Record<string, string> {
  const match = Array.from(html.matchAll(/href="([^"]+)"[^>]*>([^<]+)<\/a>/g)).find(
    ([, , text]) => text === label,
  );
  if (!match?.[1]) throw new Error('Missing purchase filter link');
  const url = new URL(match[1].replaceAll('&amp;', '&'), 'http://portal.test');
  expect(url.pathname + url.hash).toBe('/rewards#recent-grants');
  return Object.fromEntries(url.searchParams);
}

const filteredPage = {
  balance,
  rewards: [{ ...purchaseGrant, grantedAt: '2026-03-01T00:00:00.000Z' }],
  purchaseSummary: {
    ...singlePurchase,
    orderCount: 2,
    grossPoints: 1210,
    byRule: [{ ruleGrantId: purchaseGrant.id, grossPoints: 1210, grantCount: 2 }],
  },
};

async function openFilteredPurchase(
  filters: Record<string, string>,
): Promise<Record<string, string> & { detail: string }> {
  answer(filteredPage);
  const history = await render(filters);
  const selection = purchaseFilterQuery(history, 'همهٔ پاداش‌های این خرید');
  const detail = detailToken(history);
  expect(selection).toEqual({ ...filters, detail });
  return { ...selection, detail };
}

it('keeps the signed rule page and retry link without a subtotal when full detail is unavailable or inconsistent', async () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const filters = {
    ...query,
    rule: ruleToken(await render(query)),
    limit: '100',
    cursor: rewardId(501),
    discrepancy: 'points',
    ...grantDates,
  };
  const selection = await openFilteredPurchase(filters);
  const selected = {
    ...owner,
    id: purchaseGrant.id,
    points: purchaseGrant.points,
    triggerEvent: purchaseGrant.triggerEvent,
    grantedAt: '2026-03-01T00:00:00.000Z',
  };
  const other = { ...selected, id: rewardId(8), points: 15 };
  const posted = { ...owner, totalPoints: balance.totalPoints, grossPoints: 1215 };
  for (const [data, status] of [
    [{}, 503],
    [{ ...posted, grants: [selected] }, 200],
    [{ ...posted, grossPoints: other.points, grants: [other] }, 200],
    [{ ...posted, grants: [selected, { ...other, organizationId: 'ORG-B' }] }, 200],
  ] as const) {
    answer(data, status);
    const failed = await render(selection);
    expect(failed).toContain('جزئیات کامل این خرید در دسترس نیست');
    expect(purchaseFilterQuery(failed, 'تلاش دوباره')).toEqual(selection);
    expect(purchaseFilterQuery(failed, 'بازگشت به سابقهٔ خریدها')).toEqual(filters);
    expectNotDisclosed(failed, [
      'جمع ناخالص امتیازهای این خرید',
      '۱٬۲۰۰',
      '۱٬۲۱۵',
      'private-',
      'ORG-B',
    ]);
  }
});

it('rejects substituted purchase history before reading detail or echoing the return scope', async () => {
  const session = member();
  const query = { ctx: pageContext(session), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const history = await render(query);
  const rule = ruleToken(history);
  const otherGrant = { ...purchaseGrant, id: rewardId(2) };
  answer({
    balance,
    rewards: [otherGrant],
    purchaseSummary: {
      ...singlePurchase,
      byRule: [{ ruleGrantId: otherGrant.id, grossPoints: 1200, grantCount: 1 }],
    },
  });
  const otherRule = ruleToken(await render(query));
  const filters = {
    ...query,
    rule,
    discrepancy: 'points',
    limit: '100',
    cursor: rewardId(501),
    ...grantDates,
    compareFrom: '2026-03-02',
    compareThrough: '2026-03-02',
  };
  const selection = await openFilteredPurchase(filters);
  gateway.mockClear();
  for (const change of [
    { rule: otherRule },
    { rule: undefined },
    { rule: rule + 'x' },
    { discrepancy: 'shortfall' },
    { discrepancy: undefined },
    { grantedFrom: '2026-02-28' },
    { grantedThrough: undefined },
    { compareThrough: '2026-03-03' },
    { compareFrom: [filters.compareFrom, filters.compareFrom] },
    { cursor: rewardId(502) },
    { limit: '1' },
    { detail: detailToken(history) },
  ]) {
    const rejected = await render({ ...selection, ...change });
    expect(rejected).toContain('پیوند سابقه امتیازها معتبر نیست');
    expect(rejected).toContain('href="/rewards#recent-grants"');
    expectNotDisclosed(rejected, [
      rule,
      otherRule,
      selection.detail,
      'grantedFrom',
      'discrepancy=',
      'compareFrom',
      '۱٬۲۰۰',
    ]);
  }
  const other = { ...member(['DRIVER'], { sub: 'other', rasta_uid: 'USR-B' }), subject: 'other' };
  jest.mocked(currentSession).mockResolvedValue(other);
  const replay = await render({ ...selection, ctx: pageContext(other) });
  expect(replay).toContain('پیوند سابقه امتیازها معتبر نیست');
  expectNotDisclosed(replay, [selection.detail, rule, '۱٬۲۰۰']);
  expect(gateway.mock.calls.some(([url]) => /me(?:\?|\/purchase\?)/.test(String(url)))).toBe(false);
});

it('expires the original history rule independently of the newer purchase link', async () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const history = await render(query);
  const minute = 60_000;
  const lifetime = 60 * minute;
  jest.mocked(Date.now).mockReturnValue(Date.parse(asOf) + minute);
  const filters = {
    ...query,
    rule: ruleToken(history),
    discrepancy: 'points',
    limit: '100',
    cursor: rewardId(501),
    ...grantDates,
  };
  const selection = await openFilteredPurchase(filters);
  gateway.mockClear();
  jest.mocked(Date.now).mockReturnValue(Date.parse(asOf) + lifetime + 1000);
  for (const link of [filters, selection, { ...query, detail: detailToken(history) }]) {
    const rejected = await render(link);
    expect(rejected).toContain('پیوند سابقه امتیازها معتبر نیست');
    expectNotDisclosed(rejected, [
      filters.rule,
      selection.detail,
      detailToken(history),
      '۱٬۲۰۰',
      'discrepancy=',
      'grantedFrom',
    ]);
  }
  expect(gateway.mock.calls.some(([url]) => /me(?:\?|\/purchase\?)/.test(String(url)))).toBe(false);
});

it('filters signed purchase grants outside the initial evaluation without changing gross points or balance', async () => {
  const session = member(['DRIVER'], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:DRIVER', 'ORG-B:OPERATOR'],
  });
  jest.mocked(currentSession).mockResolvedValue(session);
  const query = { ctx: pageContext(session), history: 'purchases' };
  const matched = { ...purchaseGrant, points: 10 };
  const unmatched = { ...purchaseGrant, id: rewardId(1), points: 4, ruleId: 'private-second-rule' };
  const rewards = [matched, unmatched];
  answer({
    balance,
    rewards,
    purchaseSummary: {
      ...twiceRewarded,
      grossPoints: 14,
      byRule: rewards.map(({ id, points }) => ({
        ruleGrantId: id,
        grossPoints: points,
        grantCount: 1,
      })),
    },
  });
  const history = await render(query);
  const selection = await openFilteredPurchase({
    ...query,
    rule: ruleToken(history),
    limit: '100',
    cursor: rewardId(501),
    ...grantDates,
  });
  const { detail } = selection;
  const posted = {
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: 14,
    outstandingRuleCount: 0,
    grants: rewards.map(({ id, points, grantedAt, triggerEvent }) => ({
      ...owner,
      id,
      points,
      grantedAt,
      triggerEvent,
      matchesEvaluation: id === matched.id,
    })),
  };
  answer(posted);
  const full = await render(selection);
  const filter = purchaseFilterQuery(full);
  expect(filter).toEqual({ ...selection, grants: 'unmatched' });
  const filtered = await render(filter);
  expect(filtered).toContain('۴ از ۱۴ امتیاز');
  expect(filtered).toMatch(/>۴ امتیاز<.*خارج از قواعد ارزیابی اولیه/);
  expect(filtered).not.toMatch(
    /۱۰ امتیاز|مطابق با قواعد ارزیابی اولیه|پاداش‌های همهٔ قواعد را نشان/,
  );
  expect(grantRuleLinks(filtered)).toHaveLength(1);
  const clear = purchaseFilterQuery(filtered, restoreGrants);
  expect(clear).toEqual(selection);
  const restored = await render(clear);
  for (const html of [full, filtered, restored]) {
    expect(html).toMatch(/جمع ناخالص امتیازهای این خرید.*>۱۴ امتیاز</);
    expect(html).toMatch(/سهم قاعدهٔ انتخابی از امتیازهای ثبت‌شده.*>۱۰ از ۱۴ امتیاز</);
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expectNotDisclosed(html, [
      'private-',
      'IRR',
      balance.lifetimeCreditMinor,
      matched.id,
      unmatched.id,
    ]);
  }
  for (const html of [
    full,
    restored,
    await render({ ...filter, grants: ['unmatched', 'unmatched'] }),
  ]) {
    expect(html).toMatch(
      />۱۰ امتیاز<.*مطابق با قواعد ارزیابی اولیه.*>۴ امتیاز<.*خارج از قواعد ارزیابی اولیه/,
    );
    expect(grantRuleLinks(html)).toHaveLength(2);
  }

  answer({ ...posted, grants: posted.grants.map((row) => ({ ...row, matchesEvaluation: true })) });
  const allMatched = await render(filter);
  expect(allMatched).not.toMatch(/خارج از قواعد|نمایش همهٔ پاداش‌های این خرید/);
  expect(grantRuleLinks(allMatched)).toHaveLength(2);

  const switched = { ...session, organizationId: 'ORG-B' };
  jest.mocked(currentSession).mockResolvedValue(switched);
  gateway.mockClear();
  answer({ balance: { ...balance, organizationId: 'ORG-B', totalPoints: 12 }, rewards: [] });
  const reset = await render(filter);
  expect(reset).toContain('>۱۲</dd>');
  const replay = await render({ ...filter, ctx: pageContext(switched) });
  expect(replay).toContain('پیوند سابقه امتیازها معتبر نیست');
  for (const html of [reset, replay]) {
    expectNotDisclosed(html, [
      detail,
      'خارج از قواعد',
      'نمایش همهٔ پاداش‌های این خرید',
      'grants=',
      '۱٬۲۳۴',
    ]);
  }
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/purchase?'))).toBe(false);
});

it('shows outstanding rules separately from posted purchase points and omits unavailable counts', async () => {
  const session = member();
  const query = { ctx: pageContext(session), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const history = await render(query);
  const label = 'تعداد قواعدی که هنوز امتیازشان ثبت نشده است';
  expect(history).not.toContain(label);
  expect(history).not.toContain('امتیاز رزروشده در انتظار ثبت');
  expect(history).not.toContain('ارزیابی اولیه');
  const detail = detailToken(history);
  const read = () => render({ ...query, detail });
  const { id, triggerEvent, points, grantedAt } = purchaseGrant;
  const row = { ...owner, id, triggerEvent, points, grantedAt };
  const posted = { ...owner, totalPoints: 1234, grossPoints: 1200, grants: [row] };
  answer({
    ...posted,
    grants: [{ ...row, matchesEvaluation: true }],
    outstandingRuleCount: 1,
    outstandingPoints: 5,
  });
  const partial = await read();
  expect(partial).toMatch(/امتیاز رزروشده در انتظار ثبت<\/span><strong[^>]*>۵ امتیاز<\/strong>/);
  expect(partial).toContain('در جمع این خرید و موجودی فعلی شما محاسبه نشده‌اند');
  expect(partial).toMatch(/جمع ناخالص امتیازهای این خرید.*>۱٬۲۰۰ امتیاز<\/strong>/);
  expect(partial).toContain('>۱٬۲۳۴</dd>');
  expectNotDisclosed(partial, [id, 'IRR', '۱٬۲۰۵', '۱٬۲۳۹', 'includeReservedPoints']);
  answer({ ...posted, outstandingRuleCount: 1 });
  for (const page of [await read(), await read()]) {
    expect(page).toMatch(/جمع ناخالص امتیازهای این خرید.*۱٬۲۰۰ امتیاز.*تعداد قواعدی.*>۱<\/strong>/);
    expect(page).toContain('>۱٬۲۳۴</dd>');
    expect(page).not.toContain('۱۵ امتیاز');
    expect(page).toMatch(/امتیاز رزروشده در انتظار ثبت<\/span><strong[^>]*>نامشخص<\/strong>/);
    expect(page).toContain('تطبیق با ارزیابی اولیه نامشخص است');
  }
  answer({
    ...posted,
    totalPoints: 1249,
    grossPoints: 1215,
    grants: [
      { ...row, id: rewardId(1), points: 15, matchesEvaluation: true },
      { ...row, matchesEvaluation: false },
    ],
    outstandingRuleCount: 0,
    outstandingPoints: 0,
  });
  for (const page of [await read(), await read()]) {
    expect(page).toMatch(
      /جمع ناخالص امتیازهای این خرید.*۱٬۲۱۵ امتیاز.*تعداد قواعدی.*>۰<\/strong>.*۱۵ امتیاز.*۱٬۲۰۰ امتیاز/,
    );
    expect(page).toContain('>۱٬۲۴۹</dd>');
    expect(page).toMatch(/امتیاز رزروشده در انتظار ثبت<\/span><strong[^>]*>۰ امتیاز<\/strong>/);
    expect(page).toMatch(
      /۱۵ امتیاز.*مطابق با قواعد ارزیابی اولیه.*۱٬۲۰۰ امتیاز.*خارج از قواعد ارزیابی اولیه/,
    );
    expect(page).not.toContain('تطبیق با ارزیابی اولیه نامشخص است');
    expectNotDisclosed(page, ['private-', 'IRR', id]);
  }
  answer(posted);
  const unknown = await render({ ...query, detail, grants: 'unmatched' });
  expect(unknown).toContain('۱٬۲۰۰ امتیاز');
  expect(unknown).toContain('تطبیق با ارزیابی اولیه نامشخص است');
  expectNotDisclosed(unknown, [
    'مطابق با قواعد',
    'خارج از قواعد',
    'نمایش همهٔ پاداش‌های این خرید',
    'grants=',
  ]);
  expect(unknown).not.toContain(label);
  expect(unknown).not.toContain('وضعیت برگشت تسویه');
  expect(unknown).toMatch(/امتیاز رزروشده در انتظار ثبت<\/span><strong[^>]*>نامشخص<\/strong>/);
});

it('rechecks missing reservation amounts without inferring differences or losing purchase scope', async () => {
  const session = member(['DRIVER'], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:DRIVER', 'ORG-B:DRIVER'],
  });
  jest.mocked(currentSession).mockResolvedValue(session);
  const query = { ctx: pageContext(session), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const history = await render(query);
  const label = 'فقط پاداش‌های با مقدار رزرو نامشخص';
  const refresh = 'بررسی دوبارهٔ این خرید';
  expectNotDisclosed(history, [label, refresh]);
  const filters = {
    ...query,
    rule: ruleToken(history),
    discrepancy: 'points',
    limit: '100',
    cursor: rewardId(501),
    ...grantDates,
  };
  const selection = await openFilteredPurchase(filters);
  const { id, triggerEvent, grantedAt, points } = purchaseGrant;
  const row = { ...owner, triggerEvent, grantedAt, matchesEvaluation: true };
  const posted = {
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: 1220,
    outstandingRuleCount: 0,
    outstandingPoints: 0,
    grants: [
      { ...row, id, points, matchesReservationPoints: false, reservedPoints: 1202 },
      { ...row, id: rewardId(1), points: 3, matchesReservationPoints: false },
      { ...row, id: rewardId(2), points: 4 },
      { ...row, id: rewardId(3), points: 5, matchesReservationPoints: true },
      { ...row, id: rewardId(4), points: 8, matchesEvaluation: false },
    ],
  };
  answer(posted);
  const shortfall = await render({ ...selection, grants: 'shortfall' });
  const filter = purchaseFilterQuery(shortfall, label);
  expect(filter).toEqual({ ...selection, grants: 'incomplete' });
  const filtered = await render({ ...filter, extra: 'private-untrusted' });
  expect(grantRuleLinks(filtered)).toHaveLength(3);
  expect(filtered).toMatch(
    />۳ امتیاز<.*مغایرت دارد.*>۴ امتیاز<.*نامشخص است.*>۵ امتیاز<.*برابر است/,
  );
  expect(filtered).not.toContain('اختلاف با رزرو');
  for (const html of [shortfall, filtered]) {
    expect(html).toContain('۳ پاداش با مقدار رزرو نامشخص');
    expect(html).toContain('۱۲ از ۱٬۲۲۰ امتیاز ثبت‌شده');
    expect(html).toContain('در ۱ مورد مغایرت تأیید شده، اما مقدار و جهت اختلاف مشخص نیست.');
    expect(html).toContain('جمع کسری امتیاز</dt><dd>۲ امتیاز</dd>');
    expect(html).toMatch(/جمع ناخالص امتیازهای این خرید.*>۱٬۲۲۰ امتیاز</);
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expectNotDisclosed(html, [id, rewardId(1), 'private-', 'IRR', balance.lifetimeCreditMinor]);
  }
  expect(purchaseFilterQuery(filtered, restoreGrants)).toEqual(selection);
  const form = filtered.match(/<form\b[^>]*>.*?<\/form>/g)?.find((item) => item.includes(refresh));
  expect(form).toContain('method="get"');
  expect(form).toContain('action="/rewards#recent-grants"');
  expect(form).toContain('min-h-11');
  expect(shortfall).toContain('min-h-11 w-full text-center sm:w-auto');
  const fields = Array.from(
    (form ?? '').matchAll(/name="([^"]+)" value="([^"]+)"/g),
    ([, name, value]) => [name, value],
  );
  const refreshed = Object.fromEntries(fields);
  expect(refreshed).toEqual(filter);
  answer({
    ...posted,
    grants: posted.grants.map((grant) =>
      grant.matchesEvaluation
        ? { ...grant, matchesReservationPoints: true, reservedPoints: grant.points }
        : grant,
    ),
  });
  const updated = await render(refreshed);
  expect(grantRuleLinks(updated)).toHaveLength(5);
  expectNotDisclosed(updated, [label, restoreGrants, 'مغایرت تأیید شده', 'name="grants"']);
  const back = purchaseFilterQuery(updated, 'بازگشت به سابقهٔ خریدها');
  expect(back).toEqual(filters);
  gateway.mockClear();
  await openFilteredPurchase(back);
  expect(
    gateway.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.startsWith(rewardsUrl + '?')),
  ).toEqual([
    expandedPurchasesUrl +
      '&discrepancy=points&grantedFrom=2026-03-01&grantedThrough=2026-03-01&ruleGrantId=' +
      purchaseGrant.id +
      '&cursor=' +
      filters.cursor,
  ]);

  const switched = { ...session, organizationId: 'ORG-B' };
  jest.mocked(currentSession).mockResolvedValue(switched);
  gateway.mockClear();
  const replay = await render({ ...filter, ctx: pageContext(switched) });
  expect(replay).toContain('پیوند سابقه امتیازها معتبر نیست');
  expectNotDisclosed(replay, [selection.detail, label, refresh, '۱٬۲۲۰']);
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/purchase?'))).toBe(false);
});

it.each([
  { posted: 10, totals: { reservationShortfallPoints: 0, reservationExcessPoints: 0 } },
  { posted: 8, totals: { reservationShortfallPoints: 2, reservationExcessPoints: 0 } },
  { posted: 12, totals: { reservationShortfallPoints: 0, reservationExcessPoints: 2 } },
  { posted: 8, totals: {} },
])('renders $posted of 10 reserved points with totals $totals', async ({ posted, totals }) => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const detail = detailToken(await render(query));
  const { id, triggerEvent, grantedAt } = purchaseGrant;
  answer({
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: posted,
    outstandingRuleCount: 1,
    outstandingPoints: 7,
    ...totals,
    grants: [
      {
        ...owner,
        id,
        triggerEvent,
        grantedAt,
        points: posted,
        reservedPoints: 10,
        matchesEvaluation: true,
        matchesReservationPoints: posted === 10,
      },
    ],
  });
  const page = await render({ ...query, detail });
  expect(page).toContain('>۱٬۲۳۴</dd>');
  expect(page).toContain(`جمع کسری امتیاز</dt><dd>${posted < 10 ? '۲' : '۰'} امتیاز</dd>`);
  expect(page).toContain(`جمع امتیاز مازاد</dt><dd>${posted > 10 ? '۲' : '۰'} امتیاز</dd>`);
  expectNotDisclosed(page, [id, 'private-', 'IRR', balance.lifetimeCreditMinor]);
});

type RefreshFields = Record<string, string> & { reversalRef: string };

function refreshParams(html: string, label: string): URLSearchParams {
  const form = html.match(/<form\b[^>]*>.*?<\/form>/g)?.find((item) => item.includes(label));
  expect(form).toContain('method="get"');
  return new URLSearchParams(
    Array.from((form ?? '').matchAll(/name="([^"]+)" value="([^"]+)"/g), ([, name, value]) => [
      name ?? '',
      value ?? '',
    ]),
  );
}

function refreshInputs(html: string, label: string): Record<string, string> {
  return Object.fromEntries(refreshParams(html, label));
}

function refreshFields(html: string): RefreshFields {
  const fields = refreshInputs(html, 'بررسی دوبارهٔ این خرید');
  const ref = fields.reversalRef;
  if (typeof ref !== 'string') throw new Error('Missing comparison reference');
  return { ...fields, reversalRef: ref };
}

describe('selected purchase reversal recheck', () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  const pending = { status: 'PENDING', hasPendingCase: true };
  const applied = { status: 'APPLIED', hasPendingCase: false };
  const { id, triggerEvent, grantedAt, points } = purchaseGrant;
  const posted = {
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: points,
    outstandingRuleCount: 0,
    grants: [{ ...owner, id, triggerEvent, grantedAt, points, matchesEvaluation: true }],
  };
  const changedLabel = 'وضعیت برگشت نسبت به بررسی قبلی تغییر کرده است.';
  const unchangedLabel = 'وضعیت برگشت نسبت به بررسی قبلی تغییری نکرده است.';
  const pendingLabel = 'درخواست برگشت در دست بررسی است.';
  async function selection(): Promise<RefreshFields> {
    answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
    const detail = detailToken(await render(query));
    answer({ ...posted, reversal: pending });
    const page = await render({ ...query, detail });
    expect(page).toContain(pendingLabel);
    expectNotDisclosed(page, [changedLabel, unchangedLabel]);
    const fields = refreshFields(page);
    expect(fields.detail).toBe(detail);
    const body = Buffer.from(fields.reversalRef.split('.')[0] ?? '', 'base64url').toString('utf8');
    expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
    expectNotDisclosed([page, body], [id, 'PENDING', 'hasPendingCase', 'private-']);
    gateway.mockClear();
    return fields;
  }

  it('compares with the last displayed state using one authenticated detail GET per click', async () => {
    const fields = await selection();
    answer({ ...posted, reversal: applied });
    const changed = await render(fields);
    expect(changed).toContain(changedLabel);
    expect(changed).toContain(pendingLabel);
    const next = refreshFields(changed);
    expect(next.reversalRef).toHaveLength(fields.reversalRef.length);
    const unchanged = await render(next);
    expect(unchanged).toContain(unchangedLabel);
    expect(unchanged).not.toContain(pendingLabel);
    answer({ ...posted, reversal: { ...applied, hasPendingCase: true } });
    const sibling = await render(refreshFields(unchanged));
    expect(sibling).toContain(changedLabel);
    expect(sibling).toContain('درخواست دیگری هم در دست بررسی است.');
    for (const html of [changed, unchanged, sibling]) {
      expect(html).toContain('برگشت کل مبلغ تسویه ثبت شده است.');
      expect(html).toContain('این وضعیت به معنی کسر امتیاز نیست.');
      expect(html).toContain('مقدار کسر امتیاز بابت برگشت در دسترس نیست.');
      expect(html).toMatch(/جمع ناخالص امتیازهای این خرید.*>۱٬۲۰۰ امتیاز</);
      expect(html).toContain('>۱٬۲۳۴</dd>');
      expectNotDisclosed(html, [id, 'APPLIED', 'PENDING', 'private-']);
    }
    const reads = [
      rewardsUrl + '/purchase?grantId=' + id + '&includeReservedPoints=true',
      rewardsUrl + '/participation',
      rewardsUrl + '/recognition',
    ];
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([...reads, ...reads, ...reads]);
    for (const [, init] of gateway.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
      expect(headers.get('x-organization-id')).toBe(owner.organizationId);
    }
  });

  it('does not infer a change or reissue the baseline when evidence disappears', async () => {
    const fields = await selection();
    answer(posted);
    const page = await render(fields);
    expect(page).toContain('مقایسه با بررسی قبلی ممکن نیست.');
    expectNotDisclosed(page, [pendingLabel, changedLabel, unchangedLabel, 'name="reversalRef"']);
  });

  it('withholds both states for a foreign response', async () => {
    const fields = await selection();
    answer({ ...posted, userId: 'USR-B', reversal: applied });
    const page = await render(fields);
    expectNotDisclosed(page, [
      pendingLabel,
      changedLabel,
      unchangedLabel,
      'برگشت کل مبلغ تسویه ثبت شده است.',
      'USR-B',
      'name="reversalRef"',
    ]);
  });

  it.each([
    'expired',
    'tampered',
    'duplicate',
    'missing detail',
    'other purchase',
    'other buyer',
    'other organization',
  ])('rejects %s comparisons before any purchase read', async (kind) => {
    const fields = await selection();
    const params: Record<string, string | string[] | undefined> = { ...fields };
    if (kind === 'expired') jest.spyOn(Date, 'now').mockReturnValue(Date.parse(asOf) + 301_000);
    if (kind === 'tampered') params.reversalRef = fields.reversalRef + 'x';
    if (kind === 'duplicate') params.reversalRef = [fields.reversalRef, fields.reversalRef];
    if (kind === 'missing detail') params.detail = undefined;
    if (kind.startsWith('other')) {
      let session = member();
      if (kind === 'other buyer') session = member(['DRIVER'], { rasta_uid: 'USR-B' });
      if (kind === 'other organization')
        session = {
          ...session,
          organizationId: 'ORG-B',
          accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
            sub: session.subject,
            rasta_uid: owner.userId,
          }),
        };
      jest.mocked(currentSession).mockResolvedValue(session);
      params.ctx = pageContext(session);
      const grantId = kind === 'other purchase' ? rewardId(2) : id;
      params.detail = signPayload(session, 'reward-purchase', { grantId }, 3600);
    }
    const page = await render(params);
    expect(page).toContain('پیوند سابقه امتیازها معتبر نیست');
    expectNotDisclosed(page, [fields.reversalRef, pendingLabel, changedLabel, unchangedLabel]);
    expect(gateway.mock.calls.some(([url]) => String(url).includes('/purchase?'))).toBe(false);
  });
});

describe('current page purchase review and comparison', () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  const switched = {
    ...member(),
    organizationId: 'ORG-B',
    accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
      sub: 'subject',
      rasta_uid: owner.userId,
    }),
  };
  const launch = 'بررسی برگشت تسویهٔ خریدهای این صفحه';
  const purchases = Array.from({ length: 6 }, (_, index) => ({
    ...purchaseGrant,
    id: rewardId(20 - index),
    sourceReference: 'private-source-' + index,
    points: 10,
  }));
  const extra = {
    ...purchaseGrant,
    id: rewardId(9),
    sourceReference: 'private-source-0',
    ruleId: 'private-other',
    points: 5,
  };
  const outcomes = [
    { status: 'PENDING', hasPendingCase: true },
    { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
    { status: 'APPLIED', hasPendingCase: false },
    undefined,
    undefined,
    { status: 'REJECTED', hasPendingCase: false },
  ];

  const batchUrl = rewardsUrl + '/purchase/reversals';
  const firstIds = purchases.slice(0, 5).map(({ id }) => id);

  function fixture(
    organizationId = owner.organizationId,
    failure = 503,
    rows = purchases,
    conflicting?:
      'overlap' | 'wrong subtotal' | 'wrong owner' | 'partial reservation' | 'unmatched',
    {
      statuses = outcomes,
      batchReply,
    }: { statuses?: typeof outcomes; batchReply?: () => Response } = {},
  ): string[] {
    const historyPage = (priorOrders: number) => ({
      balance: { ...balance, organizationId },
      rewards: [...rows, extra].map((row) => ({ ...row, organizationId })),
      purchaseSummary: {
        ...singlePurchase,
        organizationId,
        orderCount: 6 + priorOrders,
        grossPoints: 65 + 10 * priorOrders,
        byRule: [
          {
            ruleGrantId: rewardId(20),
            grossPoints: 60 + 10 * priorOrders,
            grantCount: 6 + priorOrders,
          },
          { ruleGrantId: extra.id, grossPoints: 5, grantCount: 1 },
        ],
      },
    });
    answer(historyPage(0));
    const base = gateway.getMockImplementation();
    if (!base) throw new Error('Missing gateway fixture');
    const reads: string[] = [];
    gateway.mockImplementation(async (...args) => {
      const url = new URL(String(args[0]));
      if (url.pathname === '/v1/rewards/me' && url.searchParams.get('limit') === '1') {
        return Response.json({
          balance,
          rewards: [purchaseGrant],
          purchaseSummary: singlePurchase,
        });
      }
      if (url.pathname === '/v1/rewards/me' && url.searchParams.has('cursor')) {
        // The summary includes the purchase on the preceding page.
        return Response.json(historyPage(1));
      }
      if (url.href === batchUrl) {
        reads.push(url.href);
        if (batchReply) return batchReply();
        const { grantIds } = JSON.parse(String(args[1].body)) as { grantIds: string[] };
        return Response.json({
          ...owner,
          organizationId,
          items: grantIds.map((grantId) => ({
            grantId,
            reversal: statuses[rows.findIndex(({ id }) => id === grantId)],
          })),
        });
      }
      if (url.pathname !== '/v1/rewards/me/purchase') return base(...args);
      reads.push(url.href);
      const index = rows.findIndex(({ id }) => id === url.searchParams.get('grantId'));
      if (index === 4 && failure !== 200)
        return Response.json({ message: 'private-error' }, { status: failure });
      const row = rows[index];
      if (!row) throw new Error('Unexpected detail');
      const items = [row, extra].filter((item) => item.sourceReference === row.sourceReference);
      // One grant is outside the visible history page.
      if (index === 0)
        items.push({ ...extra, id: rewardId(8), points: 2, grantedAt: '2026-04-03T10:00:00.000Z' });
      if (index === 1 && conflicting === 'overlap') items.push(extra);
      const grants = items.map(({ id, triggerEvent, grantedAt, points }) => {
        const grant = { ...owner, id, triggerEvent, grantedAt, points };
        if (conflicting === 'unmatched' && id === extra.id)
          return { ...grant, matchesEvaluation: false };
        const matched = { ...grant, matchesEvaluation: true };
        if (index >= 2) return matched;
        if (conflicting === 'partial reservation' && id === extra.id)
          return { ...matched, matchesReservationPoints: false };
        return {
          ...matched,
          reservedPoints: index === 0 ? 8 : 13,
          matchesReservationPoints: false,
        };
      });
      return Response.json({
        ...owner,
        ...(index === 1 && conflicting === 'wrong owner' && { organizationId: 'ORG-B' }),
        totalPoints: 999,
        outstandingRuleCount: index === 0 ? 1 : 0,
        outstandingPoints: index === 0 ? 4 : index === 1 ? 0 : undefined,
        grossPoints: grants.reduce(
          (sum, item) => sum + item.points,
          index === 1 && conflicting === 'wrong subtotal' ? 1 : 0,
        ),
        grants,
        reversal: statuses[index],
      });
    });
    return reads;
  }

  function choices(history: string): string[] {
    const selects = [...history.matchAll(/<select\b[^>]*name="pair"[^>]*>(.*?)<\/select>/g)];
    expect(selects).toHaveLength(2);
    const options = [...(selects[0]?.[1] ?? '').matchAll(/<option value="([\w.-]+)"/g)].map(
      ([, token]) => token ?? '',
    );
    expect(options).toHaveLength(purchases.length);
    return options;
  }

  function amounts(html: string): string[] {
    const table = html.split('id="purchase-comparison"')[1]?.split('</form>')[1]?.split('</dl>')[0];
    return table?.match(/[۰-۹]+ امتیاز|نامشخص/g) ?? [];
  }

  function grantDetails(html: string): string[] {
    const section = html.split('id="purchase-comparison"')[1]?.split('</form>')[1] ?? '';
    return (section.match(/<details\b.*?<\/details>/gs) ?? []).filter((item) =>
      item.includes('پاداش‌های خرید'),
    );
  }

  it('compares only the two selected complete details in buyer order without inferring debits', async () => {
    const reads = fixture();
    const history = await render(query);
    expect(history).toContain('>خرید ۶</span>');
    const pair = choices(history).slice(0, 2).reverse();
    expect(grantDetails(history)).toEqual([]);
    expect(reads).toEqual([]);
    pair.forEach((value, position) => {
      expect(JSON.parse(Buffer.from(value.split('.')[0] ?? '', 'base64url').toString())).toEqual({
        index: 1 - position,
        snapshot: expect.stringMatching(/^[\w-]{43}$/),
        exp: expect.any(Number),
      });
    });
    const page = await render({ ...query, pair });
    expect(reads).toEqual(
      purchases
        .slice(0, 2)
        .reverse()
        .map(({ id }) => rewardsUrl + '/purchase?grantId=' + id + '&includeReservedPoints=true'),
    );
    expect(amounts(page)).toEqual([
      '۱۰ امتیاز',
      '۱۷ امتیاز',
      '۱۳ امتیاز',
      '۲۴ امتیاز',
      '۰ امتیاز',
      '۴ امتیاز',
    ]);
    expect(page).toContain('برگشت بخشی از مبلغ تسویه ثبت شده است.');
    expect(page).toContain('درخواست برگشت در دست بررسی است.');
    expect(page).toContain('این وضعیت به معنی کسر امتیاز نیست.');
    const details = grantDetails(page);
    expect(details).toHaveLength(2);
    expect(details[0]).toContain('پاداش‌های خرید ۲ (۱)');
    expect(details[1]).toContain('پاداش‌های خرید ۱ (۳)');
    const rows = details.map((section) => section.match(/<li\b.*?<\/li>/gs) ?? []);
    expect(rows[0]).toHaveLength(1);
    expect(rows[1]).toHaveLength(3);
    expect(rows[0]?.[0]).toMatch(/۱۰ امتیاز.*<dd>۱۳<.*>−۳<.*مغایرت دارد/);
    expect(rows[1]?.[0]).toMatch(/۱۰ امتیاز.*<dd>۸<.*>\+۲<.*مغایرت دارد/);
    expect(rows[1]?.[1]).toMatch(/۵ امتیاز.*<dd>۸<.*>−۳</);
    expect(rows[1]?.[2]).toMatch(
      /2026-04-03T10:00:00.000Z">۱۴۰۵\/۰۱\/۱۴ ۱۳:۳۰<.*۲ امتیاز.*<dd>۸<.*>−۶</,
    );
    expectNotDisclosed(details, ['href=', 'ruleToken', 'USR-A', 'ORG-A', 'private-', 'RWD_']);
    expectNotDisclosed(page, ['private-', 'RWD_', 'APPLIED', '۹۹۹', 'ORG-A']);
  });

  it('keeps unmatched grants in their purchase without implying a reservation', async () => {
    fixture(owner.organizationId, 503, purchases, 'unmatched');
    const page = await render({ ...query, pair: choices(await render(query)).slice(0, 2) });
    expect(amounts(page).slice(2, 4)).toEqual(['۱۶ امتیاز', '۱۳ امتیاز']);
    const [first, second] = grantDetails(page);
    const unmatched = first?.match(/<li\b.*?<\/li>/gs)?.[1];
    expect(unmatched).toMatch(/ثبت‌شده.*۵ امتیاز.*خارج از قواعد ارزیابی اولیه/);
    expect(unmatched).not.toMatch(/رزرو|<bdi/);
    expect(second).not.toContain('خارج از قواعد ارزیابی اولیه');
  });

  it('distinguishes missing reservation and reversal evidence from an unavailable purchase', async () => {
    fixture();
    const page = await render({ ...query, pair: choices(await render(query)).slice(3, 5) });
    expect(amounts(page)).toEqual(['۱۰ امتیاز', ...Array<string>(5).fill('نامشخص')]);
    expect(page).toContain('وضعیت برگشت برای این خرید گزارش نشده است.');
    expect(page).toContain('جزئیات این خرید در دسترس نیست.');
    expect(grantDetails(page)).toEqual([expect.stringContaining('پاداش‌های خرید ۴ (۱)')]);
    expect(grantDetails(page)[0]).toContain('تطبیق امتیاز با مقدار رزروشده نامشخص است');
    expectNotDisclosed(page, ['private-', 'RWD_']);
  });

  it('retains the second column when the first detail is unavailable', async () => {
    fixture();
    const page = await render({
      ...query,
      pair: choices(await render(query))
        .slice(3, 5)
        .reverse(),
    });
    expect(amounts(page).slice(0, 2)).toEqual(['نامشخص', '۱۰ امتیاز']);
    expect(page).toMatch(/خرید ۵<\/span>.*جزئیات این خرید در دسترس نیست.*خرید ۴<\/span>/);
    expect(grantDetails(page)).toEqual([expect.stringContaining('پاداش‌های خرید ۴ (۱)')]);
    expectNotDisclosed(page, ['private-', 'RWD_']);
  });

  it('never sums an incomplete set of matched reservations', async () => {
    fixture(owner.organizationId, 503, purchases, 'partial reservation');
    const page = await render({ ...query, pair: choices(await render(query)).slice(0, 2) });
    expect(amounts(page).slice(2, 4)).toEqual(['نامشخص', '۱۳ امتیاز']);
    const rows = grantDetails(page)[0]?.match(/<li\b.*?<\/li>/gs);
    expect(rows?.[0]).toContain('<dd>۸</dd>');
    expect(rows?.[1]).toMatch(/۵ امتیاز.*مقدار امتیاز رزروشده نامشخص است.*مغایرت دارد/);
    expect(rows?.[1]).not.toMatch(/اختلاف با رزرو|<bdi/);
    expect(rows?.[2]).toContain('<dd>۸</dd>');
  });

  it.each(['wrong subtotal', 'wrong owner'] as const)(
    'withholds invalid detail with %s',
    async (problem) => {
      fixture(owner.organizationId, 503, purchases, problem);
      const page = await render({ ...query, pair: choices(await render(query)).slice(0, 2) });
      expect(amounts(page)).toEqual([
        '۱۷ امتیاز',
        'نامشخص',
        '۲۴ امتیاز',
        'نامشخص',
        '۴ امتیاز',
        'نامشخص',
      ]);
      expect(page).not.toContain('برگشت بخشی از مبلغ تسویه ثبت شده است.');
      expect(grantDetails(page)).toEqual([expect.stringContaining('پاداش‌های خرید ۱ (۳)')]);
      expectNotDisclosed(page, ['ORG-B', 'private-', 'RWD_']);
    },
  );

  it('rejects overlapping purchases and fails closed on denied access', async () => {
    fixture(owner.organizationId, 503, purchases, 'overlap');
    const options = choices(await render(query));
    expect(await render({ ...query, pair: options.slice(0, 2) })).toContain(
      'پیوند سابقه امتیازها معتبر نیست',
    );
    fixture(owner.organizationId, 403);
    await expect(render({ ...query, pair: options.slice(3, 5) })).rejects.toThrow('not found');
  });

  it('rejects duplicate, invalid, mixed and expired selections before either read', async () => {
    const reads = fixture();
    const options = choices(await render(query));
    const pair = options.slice(0, 2);
    const first = options[0] ?? '';
    expect(await render({ ...query, pair: [first, first] })).toContain(
      'دو خرید متفاوت انتخاب کنید',
    );
    for (const change of [
      { pair: first },
      { pair: options.slice(0, 3) },
      { pair: [first, first + 'x'] },
      { pair, limit: '100' },
      { pair, review: first },
    ]) {
      expect(await render({ ...query, ...change })).toContain('پیوند سابقه امتیازها معتبر نیست');
    }
    const hour = 60 * 60 * 1000;
    jest.mocked(Date.now).mockReturnValue(Date.parse(asOf) + hour + 1000);
    expect(await render({ ...query, pair })).toContain('پیوند سابقه امتیازها معتبر نیست');
    expect(reads).toEqual([]);
  });

  const back = 'بازگشت به سابقهٔ خریدها';
  const open = 'همهٔ پاداش‌های این خرید';
  const nextBatch = 'بررسی خریدهای بعدی';
  const invalid = 'پیوند سابقه امتیازها معتبر نیست';

  function batchFields(html: string): Record<string, string> & { reviewRef: string } {
    const fields = refreshInputs(html, 'بررسی دوبارهٔ همین خریدها');
    if (!fields.reviewRef) throw new Error('Missing batch comparison reference');
    return { ...fields, reviewRef: fields.reviewRef };
  }

  const retryLabel = 'تلاش دوباره';
  const filtered = {
    ...query,
    limit: '100',
    cursor: rewardId(501),
    discrepancy: 'points',
    grantedFrom: '2026-04-01',
    grantedThrough: '2026-04-09',
    compareFrom: '2026-04-01',
    compareThrough: '2026-04-07',
  };

  it('restores both ordered purchases and filters after a history outage', async () => {
    fixture();
    const pair = choices(await render(filtered))
      .slice(0, 2)
      .reverse();
    answer({ message: 'private-error' }, 503);
    const failed = await render({ ...filtered, pair });
    expectNotDisclosed(failed, ['private-', rewardId(20), 'برگشت بخشی از مبلغ']);
    const retry = refreshParams(failed, retryLabel);
    const submitted = { ...Object.fromEntries(retry), pair: retry.getAll('pair') };
    expect(submitted).toEqual({ ...filtered, pair });

    const reads = fixture();
    const restored = await render(submitted);
    expect(reads).toEqual(
      purchases
        .slice(0, 2)
        .reverse()
        .map(({ id }) => rewardsUrl + '/purchase?grantId=' + id + '&includeReservedPoints=true'),
    );
    expect(amounts(restored).slice(0, 2)).toEqual(['۱۰ امتیاز', '۱۷ امتیاز']);
    const changed = fixture(owner.organizationId, 503, [...purchases].reverse());
    expect(await render(submitted)).toContain(invalid);
    expect(changed).toEqual([]);
  });

  it('recovers the chosen batch and its original evidence through a history outage', async () => {
    fixture();
    const first = purchaseFilterQuery(await render(filtered), launch);
    answer({ message: 'private-error' }, 408);
    const initial = refreshInputs(await render(first), retryLabel);
    expect(initial).toEqual(first);
    fixture();
    const batch = await render(initial);
    const second = purchaseFilterQuery(batch, nextBatch);
    const fields = batchFields(await render(second));
    const minute = 60_000;
    jest.mocked(Date.now).mockReturnValue(Date.parse(asOf) + minute);
    answer({ message: 'private-error' }, 429);
    const failed = await render(fields);
    expectNotDisclosed(failed, ['private-', 'REJECTED', 'درخواست ردشده', 'برگشت کل مبلغ']);
    const retry = refreshInputs(failed, retryLabel);
    expect(retry).toEqual({ ...second, reviewRef: fields.reviewRef });

    const statuses = [...outcomes];
    statuses[5] = outcomes[2];
    const reads = fixture(owner.organizationId, 200, purchases, undefined, { statuses });
    const restored = await render(retry);
    expect(reads).toEqual([batchUrl]);
    expect(restored).toContain('وضعیت تغییر کرده (۱)');
    expect(restored).toContain('بررسی قبلی</strong> — درخواست برگشت رد شده است.');
    expect(restored).toContain('بررسی کنونی — </strong>برگشت کل مبلغ تسویه ثبت شده است.');
    const next = batchFields(restored);
    expect(next.review).not.toEqual(fields.review);
    expect(next.reviewRef).not.toEqual(fields.reviewRef);
    expect(purchaseFilterQuery(restored, 'بررسی خریدهای قبلی')).not.toHaveProperty('reviewRef');
    expect(openPurchase(restored, '۶')).not.toHaveProperty('reviewRef');
    expectNotDisclosed(restored, [
      fields.reviewRef,
      'private-',
      ...purchases.map(({ id }) => id),
      'APPLIED',
      'REJECTED',
    ]);
    expect(await render({ ...next, reviewRef: fields.reviewRef })).toContain(invalid);
    expect(reads).toEqual([batchUrl]);
    expect(await render(next)).toContain('وضعیت تغییر کرده (۰)');
  });

  it('rejects mixed, tampered, foreign and expired selections even during a history outage', async () => {
    fixture();
    const history = await render(query);
    const pair = choices(history).slice(0, 2);
    const first = purchaseFilterQuery(history, launch);
    const batch = await render(first);
    const fields = batchFields(batch);
    const second = purchaseFilterQuery(batch, nextBatch);
    const { reviewRef } = fields;
    fixture(owner.organizationId, 503, [...purchases].reverse());
    const otherPair = choices(await render(query));
    answer({ message: 'private-error' }, 503);
    const reject = async (selection: Parameters<typeof render>[0]): Promise<void> => {
      const failed = await render(selection);
      expect(failed).toContain(invalid);
      expectNotDisclosed(failed, [...pair, fields.review ?? '', reviewRef, 'private-']);
    };
    await reject({ ...second, reviewRef });
    await reject({ ...fields, reviewRef: reviewRef + 'x' });
    await reject({ ...query, pair: [pair[0] ?? '', otherPair[1] ?? ''] });
    await reject({ ...query, pair, limit: '100' });
    jest.mocked(currentSession).mockResolvedValue(switched);
    await reject({ ...query, ctx: pageContext(switched), pair });
    await reject({ ...fields, ctx: pageContext(switched) });
    jest.mocked(currentSession).mockResolvedValue(member());
    jest.mocked(Date.now).mockReturnValue(Date.parse(asOf) + 5 * 60_000 + 1000);
    await reject(fields);
    jest.mocked(Date.now).mockReturnValue(Date.parse(asOf) + 60 * 60_000 + 1000);
    await reject({ ...query, pair });
    await reject(first);
  });

  it('refreshes only this batch and distinguishes a recorded reversal, unchanged status and recovery', async () => {
    fixture();
    const first = purchaseFilterQuery(await render(query), launch);
    const fields = batchFields(await render(first));
    const body = Buffer.from(fields.reviewRef.split('.')[0] ?? '', 'base64url').toString();
    expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
    const updated = [...outcomes];
    updated[0] = outcomes[2];
    updated[4] = outcomes[5];
    const reads = fixture(owner.organizationId, 200, purchases, undefined, { statuses: updated });
    const page = await render(fields);
    expect(reads).toEqual([batchUrl]);
    expect(page).toContain('وضعیت تغییر کرده (۱)');
    expect(page).toContain('مقایسه ممکن نیست (۲)');
    expect(page).toContain('بررسی قبلی</strong> — درخواست برگشت در دست بررسی است.');
    expect(page).toContain('بررسی کنونی — </strong>برگشت کل مبلغ تسویه ثبت شده است.');
    expect(page.match(/نسبت به بررسی قبلی تغییری نکرده است/g)).toHaveLength(2);
    expect(page).toContain('جزئیات خرید دوباره در دسترس است. مقایسه با بررسی قبلی ممکن نیست.');
    expect(page).toContain('این وضعیت به معنی کسر امتیاز نیست.');
    expect(page).toContain('>۱٬۲۳۴</dd>');
    expectNotDisclosed(
      [page, body],
      ['private-', 'RWD_', 'hasPendingCase', 'APPLIED', 'PENDING', '۹۹۹'],
    );
    const next = batchFields(page);
    expect(next.reviewRef).toHaveLength(fields.reviewRef.length);
    expect(next.reviewRef).not.toEqual(fields.reviewRef);
    const unchanged = await render(next);
    expect(unchanged).toContain('وضعیت تغییر کرده (۰)');
    expect(unchanged.match(/نسبت به بررسی قبلی تغییری نکرده است/g)).toHaveLength(4);
    expect(unchanged).not.toContain('جزئیات خرید دوباره در دسترس است.');
    expect(purchaseFilterQuery(page, nextBatch)).not.toHaveProperty('reviewRef');
    expect(openPurchase(page, '۱')).not.toHaveProperty('reviewRef');
  });

  it('rejects invalid snapshots, mixed contexts and expiry before reading any detail', async () => {
    const reads = fixture();
    const first = purchaseFilterQuery(await render(query), launch);
    const batch = await render(first);
    const fields = batchFields(batch);
    const second = purchaseFilterQuery(batch, nextBatch);
    const { reviewRef } = fields;
    reads.length = 0;
    for (const change of [
      { reviewRef: reviewRef + 'x' },
      { reviewRef: [reviewRef, reviewRef] },
      { review: undefined },
      { review: second.review },
      { detail: openPurchase(batch, '۱').detail },
    ]) {
      expect(await render({ ...fields, ...change })).toContain(invalid);
    }
    const other = { ...member(), csrfToken: 'another-session' };
    jest.mocked(currentSession).mockResolvedValue(other);
    const validOther = purchaseFilterQuery(await render(query), launch);
    expect(await render({ ...validOther, reviewRef })).toContain(invalid);
    jest.mocked(currentSession).mockResolvedValue(member());
    const fiveMinutes = 5 * 60_000;
    jest.mocked(Date.now).mockReturnValue(Date.parse(asOf) + fiveMinutes + 1000);
    const expired = await render(fields);
    expect(expired).toContain(invalid);
    expectNotDisclosed(expired, [reviewRef, 'private-', 'RWD_', 'برگشت کل مبلغ']);
    expect(reads).toEqual([]);
  });

  function openPurchase(batch: string, number: string): Record<string, string> {
    const position = batch.indexOf('جمع امتیازهای خرید ' + number);
    expect(position).toBeGreaterThanOrEqual(0);
    return purchaseFilterQuery(batch.slice(position), open);
  }

  it('keeps the filtered second review batch when switching to another purchase', async () => {
    const reads = fixture();
    const first = purchaseFilterQuery(await render(filtered), launch);
    const second = purchaseFilterQuery(await render(first), nextBatch);
    const page = await render(openPurchase(await render(second), '۶'));
    const form = renderedLookup(page);
    const grantId = firstIds[0];
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId }));
    const url = await submit(form);
    reads.length = 0;
    const replacement = await render(Object.fromEntries(url.searchParams));
    expect(reads).toEqual([
      rewardsUrl + '/purchase?grantId=' + grantId + '&includeReservedPoints=true',
    ]);
    const returned = purchaseFilterQuery(replacement, back);
    expect(returned).toEqual(second);
    expect(await render(returned)).toContain('درخواست ردشده (۱)');
  });

  it('returns to the same filtered second batch after opening and rechecking its purchase', async () => {
    const reads = fixture();
    const first = purchaseFilterQuery(await render(filtered), launch);
    const second = purchaseFilterQuery(await render(first), nextBatch);
    expect(second).toEqual({ ...filtered, review: expect.any(String) });
    const batch = await render(second);
    // Exclude the prior page's purchase and the extra grant returned only in detail.
    expect(batch).toContain('۶ خرید متمایز در فهرست فعلی، ۶۵ امتیاز ناخالص');
    const selection = openPurchase(batch, '۶');
    expect(selection).toEqual({ ...second, detail: expect.any(String) });
    reads.length = 0;
    const page = await render(selection);
    expect(purchaseFilterQuery(page, back)).toEqual(second);
    const fields = refreshFields(page);
    expect(fields).toEqual({ ...selection, reversalRef: expect.any(String) });
    const checked = await render(fields);
    expect(checked).toContain('وضعیت برگشت نسبت به بررسی قبلی تغییری نکرده است.');
    const returned = purchaseFilterQuery(checked, back);
    expect(returned).toEqual(second);
    const restored = await render(returned);
    expect(restored).toContain('درخواست ردشده (۱)');
    expectNotDisclosed(restored, ['برگشت کل مبلغ', 'private-', rewardId(15)]);
    const detailUrl =
      rewardsUrl + '/purchase?grantId=' + rewardId(15) + '&includeReservedPoints=true';
    expect(reads).toEqual([detailUrl, detailUrl, batchUrl]);
  });

  it('rejects removed, altered, substituted and cross-session review context before reading evidence', async () => {
    const reads = fixture();
    const history = await render(query);
    const first = purchaseFilterQuery(history, launch);
    const batch = await render(first);
    const second = purchaseFilterQuery(batch, nextBatch);
    const selected = purchaseFilterQuery(batch, open);
    const fields = refreshFields(await render(selected));
    const token = first.review ?? '';
    reads.length = 0;
    for (const change of [
      { review: undefined },
      { review: token + 'x' },
      { review: [token, token] },
      { review: second.review },
      { detail: detailToken(history) },
      { limit: '100' },
    ]) {
      expect(await render({ ...selected, ...change })).toContain(invalid);
      expect(await render({ ...fields, ...change })).toContain(invalid);
    }
    const other = openPurchase(batch, '۲');
    expect(await render({ ...other, reversalRef: fields.reversalRef })).toContain(invalid);
    const next = { ...member(), csrfToken: 'different-session' };
    jest.mocked(currentSession).mockResolvedValue(next);
    expect(await render({ ...first, ctx: pageContext(next) })).toContain(invalid);
    const page = await render({ ...fields, ctx: pageContext(next) });
    expect(page).toContain(invalid);
    expectNotDisclosed(page, [token, fields.reversalRef, 'private-', 'RWD_']);
    expect(reads).toEqual([]);
  });

  it('keeps the signed back and retry links when a reviewed purchase is unavailable', async () => {
    fixture();
    const first = purchaseFilterQuery(await render(query), launch);
    const selected = openPurchase(await render(first), '۵');
    const page = await render(selected);
    expect(purchaseFilterQuery(page, back)).toEqual(first);
    expect(purchaseFilterQuery(page, 'تلاش دوباره')).toEqual(selected);
    expectNotDisclosed(page, ['private-error', 'برگشت کل مبلغ', 'درخواست برگشت در دست بررسی است.']);
  });

  it('invalidates review, detail and refresh when grants regroup without changing order', async () => {
    fixture();
    const first = purchaseFilterQuery(await render(query), launch);
    const selected = purchaseFilterQuery(await render(first), open);
    const fields = refreshFields(await render(selected));
    const rows = purchases.map((row, index) => ({
      ...row,
      sourceReference: index < 2 ? 'private-source-' + (1 - index) : row.sourceReference,
    }));
    const reads = fixture(owner.organizationId, 503, rows);
    for (const stale of [first, selected, fields]) {
      const page = await render(stale);
      expect(page).toContain(invalid);
      expectNotDisclosed(page, ['درخواست برگشت در دست بررسی است.', 'برگشت کل مبلغ', 'private-']);
    }
    expect(reads).toEqual([]);
  });

  it('rejects a selected review detail that includes a visible grant of another purchase', async () => {
    fixture();
    const first = purchaseFilterQuery(await render(query), launch);
    const batch = await render(first);
    const selected = openPurchase(batch, '۲');
    fixture(owner.organizationId, 503, purchases, 'overlap');
    const page = await render(selected);
    expect(page).toContain(invalid);
    expectNotDisclosed(page, ['برگشت بخشی از مبلغ تسویه ثبت شده است.', 'private-']);
  });

  it('only reads the selected batch of distinct purchases and keeps partial evidence separate', async () => {
    const reads = fixture();
    const history = await render(query);
    expect(reads).toEqual([]);
    const first = purchaseFilterQuery(history, launch);
    expect(
      JSON.parse(Buffer.from(first.review?.split('.')[0] ?? '', 'base64url').toString()),
    ).toEqual({
      start: 0,
      snapshot: expect.stringMatching(/^[\w-]{43}$/),
      exp: expect.any(Number),
    });
    const page = await render(first);
    expect(reads).toEqual([batchUrl]);
    const request = gateway.mock.calls.find(([url]) => String(url) === batchUrl)?.[1];
    expect(request).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ grantIds: firstIds }),
    });
    const headers = new Headers(request?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
    expect(headers.get('x-organization-id')).toBe(owner.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
    expect(page).not.toContain('وضعیت برگشت برای این خرید گزارش نشده است.');
    for (const text of [
      'خریدهای ۱ تا ۵ از ۶',
      '۶ خرید متمایز در فهرست فعلی، ۶۵ امتیاز ناخالص',
      'در دست بررسی (۲)',
      'برگشت ثبت‌شده (۲)',
      'وضعیت گزارش‌نشده (۰)',
      'جزئیات در دسترس نیست (۲)',
      'درخواست دیگری هم در دست بررسی است.',
      'برگشت بخشی از مبلغ تسویه ثبت شده است.',
      'برگشت کل مبلغ تسویه ثبت شده است.',
      'جزئیات این خرید در دسترس نیست.',
      'در این نوبت بررسی نشده است.',
      'این وضعیت به معنی کسر امتیاز نیست.',
      '>۱٬۲۳۴</dd>',
      '>۱۵ امتیاز<',
    ])
      expect(page).toContain(text);
    expectNotDisclosed(page, ['private-', 'RWD_', 'hasPendingCase', 'APPLIED', '۹۹۹']);
    expect(batchFields(page)).toMatchObject(first);
    const last = await render(purchaseFilterQuery(page, 'بررسی خریدهای بعدی'));
    expect(reads).toEqual([batchUrl, batchUrl]);
    expect(gateway.mock.calls.filter(([url]) => String(url) === batchUrl).at(-1)?.[1].body).toBe(
      JSON.stringify({ grantIds: [rewardId(15)] }),
    );
    expect(last).toContain('درخواست ردشده (۱)');
    expect(last).not.toMatch(/بررسی خریدهای بعدی|برگشت کل مبلغ/);
    expect(purchaseFilterQuery(last, 'بررسی خریدهای قبلی')).toEqual(first);
    expect(purchaseFilterQuery(last, 'بستن بررسی')).toEqual(query);
  });

  const items = firstIds.map((grantId) => ({ grantId, reversal: outcomes[0] }));
  it.each([
    ['foreign organization', { ...owner, organizationId: 'ORG-B', items }],
    ['foreign user', { ...owner, userId: 'private-other-user', items }],
    ['reordered grants', { ...owner, items: [...items].reverse() }],
    ['duplicate grant', { ...owner, items: [items[1], ...items.slice(1)] }],
    ['missing grant', { ...owner, items: items.slice(1) }],
    ['extra grant', { ...owner, items: [...items, { grantId: rewardId(15) }] }],
    [
      'unexpected amount',
      { ...owner, items: [{ ...items[0], amount: 'private-amount' }, ...items.slice(1)] },
    ],
  ])('withholds the entire batch for %s', async (_, response) => {
    const reads = fixture(owner.organizationId, 503, purchases, undefined, {
      batchReply: () => Response.json(response),
    });
    const page = await render(purchaseFilterQuery(await render(query), launch));
    expect(reads).toEqual([batchUrl]);
    expect(page).toContain('جزئیات در دسترس نیست (۵)');
    expectNotDisclosed(page, ['درخواست برگشت در دست بررسی است.', 'private-', 'RWD_']);
  });

  it('keeps outage and unknown rows unavailable until a signed retry confirms evidence', async () => {
    const responses = [
      Response.json({ message: 'private-outage' }, { status: 503 }),
      Response.json({ ...owner, items: firstIds.map((grantId) => ({ grantId })) }),
      Response.json({ ...owner, items }),
    ];
    const reads = fixture(owner.organizationId, 503, purchases, undefined, {
      batchReply: () => {
        const response = responses.shift();
        if (!response) throw new Error('Unexpected batch');
        return response;
      },
    });
    const outage = await render(purchaseFilterQuery(await render(query), launch));
    const unknown = await render(batchFields(outage));
    for (const page of [outage, unknown]) {
      expect(page).toContain('جزئیات در دسترس نیست (۵)');
      expect(page).toContain('وضعیت گزارش‌نشده (۰)');
      expectNotDisclosed(page, ['جزئیات خرید دوباره در دسترس است.', 'private-', 'RWD_']);
    }
    const recovered = await render(batchFields(unknown));
    expect(recovered).toContain('در دست بررسی (۵)');
    expect(recovered.match(/جزئیات خرید دوباره در دسترس است/g)).toHaveLength(5);
    expect(reads).toEqual([batchUrl, batchUrl, batchUrl]);
  });

  it('fails closed on a denied batch', async () => {
    fixture(owner.organizationId, 503, purchases, undefined, {
      batchReply: () =>
        Response.json({ code: 'FORBIDDEN', message: 'private-error' }, { status: 403 }),
    });
    await expect(render(purchaseFilterQuery(await render(query), launch))).rejects.toThrow(
      'not found',
    );
  });

  it('rejects altered, repeated, stale and cross-tenant batches before reading details', async () => {
    const reads = fixture();
    const history = await render(query);
    const first = purchaseFilterQuery(history, launch);
    const { reviewRef } = batchFields(await render(first));
    reads.length = 0;
    const pair = choices(history).slice(0, 2);
    const token = first.review ?? '';
    for (const change of [{ review: token + 'x' }, { review: [token, token] }, { limit: '100' }]) {
      expect(await render({ ...first, ...change })).toContain('پیوند سابقه امتیازها معتبر نیست');
    }
    expect(reads).toEqual([]);
    const reordered = fixture(owner.organizationId, 503, [...purchases].reverse());
    const fresh = purchaseFilterQuery(await render(query), launch);
    expect(await render({ ...fresh, reviewRef })).toContain(invalid);
    expect(await render(first)).toContain('پیوند سابقه امتیازها معتبر نیست');
    expect(await render({ ...query, pair })).toContain('پیوند سابقه امتیازها معتبر نیست');
    expect(reordered).toEqual([]);
    jest.mocked(currentSession).mockResolvedValue(switched);
    const foreignReads = fixture(switched.organizationId);
    const foreign = purchaseFilterQuery(
      await render({ ...query, ctx: pageContext(switched) }),
      launch,
    );
    expect(await render({ ...foreign, reviewRef })).toContain(invalid);
    const page = await render({ ...first, ctx: pageContext(switched) });
    expect(page).toContain('پیوند سابقه امتیازها معتبر نیست');
    expectNotDisclosed(page, [token, 'private-', 'ORG-A', 'RWD_']);
    const switchedPage = await render({ ...query, ctx: pageContext(switched), pair });
    expect(switchedPage).toContain('پیوند سابقه امتیازها معتبر نیست');
    expectNotDisclosed(switchedPage, [...pair, 'private-', 'ORG-A', 'RWD_']);
    expect(foreignReads).toEqual([]);
  });
});

it.each([
  ['PENDING', true, 'درخواست برگشت در دست بررسی است.', false],
  ['REJECTED', false, 'درخواست برگشت رد شده است.', false],
  ['PARTIALLY_APPLIED', false, 'برگشت بخشی از مبلغ تسویه ثبت شده است.', false],
  ['PARTIALLY_APPLIED', true, 'برگشت بخشی از مبلغ تسویه ثبت شده است.', true],
  ['APPLIED', false, 'برگشت کل مبلغ تسویه ثبت شده است.', false],
  ['APPLIED', true, 'برگشت کل مبلغ تسویه ثبت شده است.', true],
] as const)(
  'shows settlement status %s (pending case %s) without reservation differences',
  async (status, hasPendingCase, label, showSibling) => {
    const query = { ctx: pageContext(member()), history: 'purchases' };
    answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
    const history = await render(query);
    expect(history).not.toContain('وضعیت برگشت تسویه');
    const { id, triggerEvent, grantedAt, points } = purchaseGrant;
    answer({
      ...owner,
      totalPoints: balance.totalPoints,
      grossPoints: points,
      outstandingRuleCount: 0,
      grants: [{ ...owner, id, triggerEvent, grantedAt, points, matchesEvaluation: true }],
      reversal: { status, hasPendingCase },
    });
    const page = await render({ ...query, detail: detailToken(history) });
    expect(page).toContain('وضعیت برگشت تسویه');
    expect(page).toContain(label);
    expect(page.includes('درخواست دیگری هم در دست بررسی است.')).toBe(showSibling);
    expect(page).toContain('این وضعیت به معنی کسر امتیاز نیست.');
    expect(page).toContain('>۱٬۲۳۴</dd>');
    expect(page).toMatch(/جمع ناخالص امتیازهای این خرید.*>۱٬۲۰۰ امتیاز</);
    expectNotDisclosed(page, [id, status, 'hasPendingCase', 'private-']);
  },
);

it.each([
  { status: 'PENDING', hasPendingCase: true },
  { status: 'REJECTED', hasPendingCase: false },
  { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
  { status: 'APPLIED', hasPendingCase: false },
])(
  'keeps reservation totals and balance independent of settlement reversal status $status',
  async (reversal) => {
    const query = { ctx: pageContext(member()), history: 'purchases' };
    answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
    const detail = detailToken(await render(query));
    const { id, triggerEvent, grantedAt } = purchaseGrant;
    const matched = {
      ...owner,
      triggerEvent,
      grantedAt,
      matchesEvaluation: true,
      matchesReservationPoints: false,
    };
    answer({
      ...owner,
      totalPoints: 7,
      grossPoints: 14,
      outstandingRuleCount: 0,
      reservationShortfallPoints: 4,
      reservationExcessPoints: 3,
      reversal,
      grants: [
        { ...matched, id, points: 6, reservedPoints: 10 },
        { ...matched, id: rewardId(1), points: 8, reservedPoints: 5 },
      ],
    });
    const page = await render({ ...query, detail });
    expect(page).toContain('>۷</dd>');
    expect(page).toContain('وضعیت برگشت تسویه');
    expect(page).toMatch(/جمع ناخالص امتیازهای این خرید.*>۱۴ امتیاز</);
    expect(page).toContain('جمع کسری امتیاز</dt><dd>۴ امتیاز</dd>');
    expect(page).toContain('جمع امتیاز مازاد</dt><dd>۳ امتیاز</dd>');
    expectNotDisclosed(page, [id, reversal.status, 'hasPendingCase', 'private-', 'IRR']);
  },
);

it('withholds purchase detail for unverified reservation totals even when differences cancel', async () => {
  const session = member();
  const query = { ctx: pageContext(session), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const detail = detailToken(await render(query));
  const { id, triggerEvent, grantedAt, points } = purchaseGrant;
  const row = { ...owner, id, triggerEvent, grantedAt, points };
  const matched = { ...row, matchesEvaluation: true };
  const verified = { ...matched, matchesReservationPoints: true, reservedPoints: points };
  const invalid = [-1, 0.5, '0', null, Number.MAX_SAFE_INTEGER + 1, undefined, 1];
  for (const change of [
    ...invalid.map((reservationShortfallPoints) => ({ reservationShortfallPoints })),
    ...invalid.map((reservationExcessPoints) => ({ reservationExcessPoints })),
    { reversal: { status: 'PENDING', hasPendingCase: false } },
    { reversal: { status: 'REJECTED', hasPendingCase: true } },
    { reversal: { status: 'UNKNOWN', hasPendingCase: false } },
    { reversal: null },
    { reversal: { hasPendingCase: false } },
    { reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: 'false' } },
    { reversal: { status: 'APPLIED' } },
    { reversal: { status: 'APPLIED', hasPendingCase: false, amountMinor: '10' } },
    {
      reversal: { status: 'APPLIED', hasPendingCase: true },
      grants: [{ ...verified, organizationId: 'ORG-B' }],
    },
    { reversal: { status: 'PENDING', hasPendingCase: true }, userId: 'USR-B' },
    {
      reversal: { status: 'APPLIED', hasPendingCase: false },
      grants: [
        { ...row, matchesEvaluation: false },
        { ...verified, id: rewardId(1) },
      ],
      grossPoints: points * 2,
    },
    { grants: [row] },
    { grants: [{ ...row, matchesEvaluation: false }] },
    { grants: [verified, { ...matched, id: rewardId(1) }], grossPoints: points * 2 },
    {
      grants: [
        { ...matched, matchesReservationPoints: false, reservedPoints: points + 2 },
        {
          ...matched,
          id: rewardId(1),
          matchesReservationPoints: false,
          reservedPoints: points - 2,
        },
      ],
      grossPoints: points * 2,
    },
    { organizationId: 'ORG-B' },
    { grants: [{ ...verified, userId: 'USR-B' }] },
    { sourceReference: purchaseGrant.sourceReference },
  ]) {
    answer({
      ...owner,
      totalPoints: balance.totalPoints,
      grossPoints: points,
      outstandingRuleCount: 1,
      reservationShortfallPoints: 0,
      reservationExcessPoints: 0,
      grants: [verified],
      ...change,
    });
    expect(
      await fetchMyRewards(session, undefined, undefined, query.history, detail),
    ).toMatchObject({
      kind: 'MALFORMED',
    });
  }
});

it('keeps excess and shortfall separate across all matched grants even when only unmatched rows are shown', async () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const history = await render(query);
  expect(history).not.toMatch(/جمع امتیاز مازاد|جمع کسری امتیاز/);
  const detail = detailToken(history);
  const { id, triggerEvent, grantedAt, points } = purchaseGrant;
  const row = { ...owner, triggerEvent, grantedAt };
  const matched = { ...row, matchesEvaluation: true, matchesReservationPoints: false };
  answer({
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: 1220,
    outstandingRuleCount: 0,
    reservationShortfallPoints: 4,
    reservationExcessPoints: 4,
    grants: [
      { ...matched, id: rewardId(1), points: 6, reservedPoints: 5 },
      { ...matched, id: rewardId(2), points: 8, reservedPoints: 5 },
      { ...matched, id: rewardId(3), points: 6, reservedPoints: 10 },
      { ...row, id, points, matchesEvaluation: false },
    ],
  });
  const full = await render({ ...query, detail });
  const filtered = await render(purchaseFilterQuery(full));
  expect(full.match(/اختلاف با رزرو/g)).toHaveLength(3);
  expect(filtered).not.toContain('اختلاف با رزرو');
  for (const html of [full, filtered]) {
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expect(html).toContain('جمع امتیاز مازاد</dt><dd>۴ امتیاز</dd>');
    expect(html).toContain('جمع کسری امتیاز</dt><dd>۴ امتیاز</dd>');
    expect(html).toContain('۱٬۲۰۰ از ۱٬۲۲۰ امتیاز');
    expectNotDisclosed(html, [
      'جمع‌ها ناقص‌اند',
      'private-',
      'IRR',
      balance.lifetimeCreditMinor,
      id,
    ]);
  }
});

it('opens each side of offsetting differences and restores the complete signed purchase', async () => {
  const session = member();
  const query = { ctx: pageContext(session), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const history = await render({ ...query, grants: 'excess' });
  expect(history).not.toMatch(/grants=|جمع امتیاز مازاد|جمع کسری امتیاز/);
  const filters = {
    ...query,
    rule: ruleToken(history),
    discrepancy: 'points',
    limit: '100',
    cursor: rewardId(501),
    ...grantDates,
  };
  const selection = await openFilteredPurchase(filters);
  const { id, triggerEvent, grantedAt, points } = purchaseGrant;
  const row = { ...owner, triggerEvent, grantedAt };
  const matched = { ...row, matchesEvaluation: true, matchesReservationPoints: false };
  const posted = {
    ...owner,
    totalPoints: balance.totalPoints,
    grossPoints: 1232,
    outstandingRuleCount: 1,
    outstandingPoints: 9,
    grants: [
      { ...matched, id: rewardId(1), points: 6, reservedPoints: 5 },
      { ...matched, id: rewardId(2), points: 6, reservedPoints: 10 },
      { ...matched, id: rewardId(3), points: 8, reservedPoints: 5 },
      { ...matched, id: rewardId(4), points: 5, reservedPoints: 5, matchesReservationPoints: true },
      { ...matched, id: rewardId(5), points: 7 },
      { ...row, id, points, matchesEvaluation: false },
    ],
  };
  answer(posted);
  const full = await render(selection);
  const excess = purchaseFilterQuery(full, excessGrants);
  const shortfall = purchaseFilterQuery(full, shortfallGrants);
  expect(excess).toEqual({ ...selection, grants: 'excess' });
  expect(shortfall).toEqual({ ...selection, grants: 'shortfall' });
  const above = await render(excess);
  const below = await render(shortfall);
  expect(purchaseFilterQuery(above, shortfallGrants)).toEqual(shortfall);
  expect(purchaseFilterQuery(below, excessGrants)).toEqual(excess);
  const outside = await render(purchaseFilterQuery(below));
  expect(purchaseFilterQuery(outside, excessGrants)).toEqual(excess);
  const ruleHrefs = (html: string): string[] => grantRuleLinks(html).map((link) => link.href);
  const links = ruleHrefs(full);
  expect(links).toHaveLength(6);
  expect(ruleHrefs(above)).toEqual([links[0], links[2]]);
  expect(ruleHrefs(below)).toEqual([links[1]]);
  expect(ruleHrefs(outside)).toEqual([links[5]]);
  expect(above).toMatch(/>\+۱<.*>\+۳</);
  expect(below).toContain('>−۴<');
  for (const html of [above, below]) {
    expect(html).not.toMatch(/>۰<\/bdi>|تطبیق امتیاز با مقدار رزروشده نامشخص است/);
    const clear = purchaseFilterQuery(html, restoreGrants);
    expect(clear).toEqual(selection);
    expect(ruleHrefs(await render(clear))).toEqual(links);
  }
  for (const html of [full, above, below, outside]) {
    expect(html).toContain('جمع‌ها ناقص‌اند. مقدار رزرو فقط برای ۴ از ۵ پاداش مشخص است.');
    expect(html).toContain('جمع امتیاز مازاد</dt><dd>۴ امتیاز</dd>');
    expect(html).toContain('جمع کسری امتیاز</dt><dd>۴ امتیاز</dd>');
    expect(html).toContain('۱٬۲۰۰ از ۱٬۲۳۲ امتیاز');
    expect(html).toMatch(/جمع ناخالص امتیازهای این خرید.*>۱٬۲۳۲ امتیاز</);
    expect(html).toMatch(/امتیاز رزروشده در انتظار ثبت.*>۹ امتیاز</);
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expectNotDisclosed(html, ['private-', 'IRR', id, 'includeReservedPoints']);
  }
  for (const grants of [['shortfall', 'excess'], 'constructor', 'unknown']) {
    expect(ruleHrefs(await render({ ...selection, grants }))).toEqual(links);
  }
  answer({
    ...posted,
    grants: posted.grants.map((grant) =>
      grant.id === rewardId(2) ? { ...grant, reservedPoints: 4 } : grant,
    ),
  });
  const stale = await render(shortfall);
  expect(stale).toContain('جمع کسری امتیاز</dt><dd>۰ امتیاز</dd>');
  expect(stale).not.toContain(shortfallGrants);
  expect(ruleHrefs(stale)).toEqual(links);
  answer({}, 503);
  expect(purchaseFilterQuery(await render(shortfall), 'تلاش دوباره')).toEqual(shortfall);
});

it('distinguishes a clipped match, a points mismatch and missing detail within matched rules', async () => {
  const query = { ctx: pageContext(member()), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const detail = detailToken(await render(query));
  const { id, triggerEvent, points, grantedAt } = purchaseGrant;
  const row = { ...owner, id, triggerEvent, points, grantedAt, matchesEvaluation: true };
  answer({
    ...owner,
    totalPoints: 1234,
    grossPoints: 1208,
    outstandingRuleCount: 0,
    grants: [
      { ...row, id: rewardId(1), points: 5, matchesReservationPoints: true },
      { ...row, id: rewardId(2), points: 3, matchesReservationPoints: false },
      row,
    ],
  });
  const page = await render({ ...query, detail, grants: 'shortfall' });
  expect(page).not.toMatch(/grants=|نمایش همهٔ پاداش‌های این خرید/);
  expect(page).toContain('>۱٬۲۳۴</dd>');
  expect(page).toContain('۱٬۲۰۸ امتیاز');
  expect(page.match(/مطابق با قواعد ارزیابی اولیه/g)).toHaveLength(3);
  expect(page).toMatch(/۵ امتیاز.*امتیاز ثبت‌شده با مقدار رزروشده برابر است/);
  expect(page).toMatch(/۳ امتیاز.*امتیاز ثبت‌شده با مقدار رزروشده مغایرت دارد/);
  expect(page).toMatch(/۱٬۲۰۰ امتیاز.*تطبیق امتیاز با مقدار رزروشده نامشخص است/);
  expect(page).not.toContain('اختلاف با رزرو');
  expect(page).toContain('مازاد و کسری امتیاز نامشخص است');
  expect(page).not.toMatch(/جمع امتیاز مازاد|جمع کسری امتیاز/);
  expectNotDisclosed(page, ['private-', 'IRR', id, rewardId(1), rewardId(2), 'grants=unmatched']);
});

it('shows posted minus frozen points only for verified grants in the current membership', async () => {
  const session = member(['DRIVER'], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:DRIVER', 'ORG-B:DRIVER'],
  });
  jest.mocked(currentSession).mockResolvedValue(session);
  const query = { ctx: pageContext(session), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const detail = detailToken(await render(query));
  const { id, triggerEvent, points, grantedAt } = purchaseGrant;
  const row = { ...owner, id, triggerEvent, points, grantedAt, matchesEvaluation: true };
  answer({
    ...owner,
    totalPoints: 1234,
    grossPoints: 1211,
    outstandingRuleCount: 0,
    grants: [
      { ...row, id: rewardId(1), points: 5, matchesReservationPoints: true, reservedPoints: 5 },
      { ...row, id: rewardId(2), points: 3, matchesReservationPoints: false, reservedPoints: 2 },
      { ...row, id: rewardId(3), points: 3, matchesReservationPoints: false, reservedPoints: 1005 },
      row,
    ],
  });
  const page = await render({ ...query, detail });
  expect(page).toContain('>۱٬۲۳۴</dd>');
  expect(page).toMatch(/جمع ناخالص امتیازهای این خرید.*۱٬۲۱۱ امتیاز/);
  expect(page).toContain('جمع‌ها ناقص‌اند. مقدار رزرو فقط برای ۳ از ۴ پاداش مشخص است.');
  expect(page).toContain('جمع امتیاز مازاد</dt><dd>۱ امتیاز</dd>');
  expect(page).toContain('جمع کسری امتیاز</dt><dd>۱٬۰۰۲ امتیاز</dd>');
  const comparisons = page
    .match(/<dl\b[^>]*>.*?<\/dl>/g)
    ?.filter((list) => list.includes('اختلاف با رزرو'));
  expect(comparisons).toHaveLength(3);
  expect(comparisons?.[0]).toMatch(
    /ثبت‌شده<.*۵ امتیاز.*امتیاز رزروشده<.*<dd>۵<\/dd>.*<bdi dir="ltr">۰<\/bdi>/,
  );
  expect(comparisons?.[1]).toMatch(/۳ امتیاز.*<dd>۲<\/dd>.*<bdi dir="ltr">\+۱<\/bdi>/);
  expect(comparisons?.[2]).toMatch(/۳ امتیاز.*<dd>۱٬۰۰۵<\/dd>.*<bdi dir="ltr">−۱٬۰۰۲<\/bdi>/);
  expect(page).toMatch(/۱٬۲۰۰ امتیاز.*تطبیق امتیاز با مقدار رزروشده نامشخص است/);
  expectNotDisclosed(page, [
    'private-',
    'IRR',
    balance.lifetimeCreditMinor,
    id,
    rewardId(1),
    rewardId(2),
    rewardId(3),
    'includeReservedPoints',
  ]);
  const switched = { ...session, organizationId: 'ORG-B' };
  jest.mocked(currentSession).mockResolvedValue(switched);
  gateway.mockClear();
  const replay = await render({
    ...purchaseFilterQuery(page, excessGrants),
    ctx: pageContext(switched),
  });
  expect(replay).toContain('پیوند سابقه امتیازها معتبر نیست');
  expectNotDisclosed(replay, [
    detail,
    'اختلاف با رزرو',
    'جمع‌ها ناقص‌اند',
    'جمع امتیاز مازاد',
    'جمع کسری امتیاز',
    '۱٬۰۰۲',
    '۱٬۰۰۵',
    '۱٬۲۱۱',
    '۱٬۲۳۴',
  ]);
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/purchase?'))).toBe(false);
});

it('rejects invalid purchase links, mismatched owners, missing anchors and inexact totals', async () => {
  const session = member();
  const query = { ctx: pageContext(session), history: 'purchases' };
  answer({ balance, rewards: [purchaseGrant], purchaseSummary: singlePurchase });
  const detail = detailToken(await render(query));
  gateway.mockClear();
  const tampered = detail.replace(/\.(.)/, (_, first: string) => (first === 'A' ? '.B' : '.A'));
  expect(tampered).not.toBe(detail);
  for (const token of [tampered, detail + 'x', [detail, detail], purchaseGrant.sourceReference]) {
    expect(await fetchMyRewards(session, undefined, undefined, query.history, token)).toEqual({
      kind: 'INVALID_HISTORY',
    });
  }
  expect(
    await fetchMyRewards(
      { ...session, csrfToken: 'different-session' },
      undefined,
      undefined,
      query.history,
      detail,
    ),
  ).toEqual({ kind: 'INVALID_HISTORY' });
  expect(gateway).not.toHaveBeenCalled();
  const { id, triggerEvent, points, grantedAt } = purchaseGrant;
  const row = { ...owner, id, triggerEvent, points, grantedAt };
  const verified = {
    ...row,
    matchesEvaluation: true,
    matchesReservationPoints: true,
    reservedPoints: points,
  };
  for (const change of [
    { userId: 'USR-B' },
    { grants: [{ ...row, organizationId: 'ORG-B' }] },
    { grants: [{ ...row, id: rewardId(1) }] },
    { grants: [row, row], grossPoints: 2400 },
    { grants: [{ ...row, triggerEvent: grant.triggerEvent }] },
    { grossPoints: 1201 },
    { outstandingRuleCount: -1 },
    { outstandingRuleCount: 0.5 },
    { outstandingRuleCount: null },
    { outstandingRuleCount: '1' },
    { outstandingRuleCount: Number.MAX_SAFE_INTEGER + 1 },
    ...[-1, 0, 1.5, 1_000_001, '5', null].map((outstandingPoints) => ({ outstandingPoints })),
    { outstandingRuleCount: undefined, outstandingPoints: 5 },
    { outstandingRuleCount: 0, outstandingPoints: 5, grants: [verified] },
    { outstandingRuleCount: 2, outstandingPoints: 1 },
    {
      outstandingRuleCount: Number.MAX_SAFE_INTEGER,
      outstandingPoints: Number.MAX_SAFE_INTEGER + 1,
    },
    { evaluation: { subjectUserId: 'USR-B', ruleIds: ['private-rule'] } },
    { grants: [{ ...row, matchesEvaluation: true, ruleId: 'private-rule' }] },
    { grants: [{ ...row, matchesEvaluation: true, userId: 'USR-B' }] },
    { grants: [{ ...row, matchesEvaluation: 'false' }] },
    { grants: [{ ...row, matchesEvaluation: null }] },
    { grants: [{ ...row, matchesReservationPoints: true }] },
    { grants: [{ ...row, matchesEvaluation: false, matchesReservationPoints: false }] },
    { grants: [{ ...row, matchesEvaluation: true, matchesReservationPoints: 'false' }] },
    { grants: [{ ...row, matchesEvaluation: true, matchesReservationPoints: null }] },
    { grants: [{ ...row, matchesEvaluation: true, reservedPoints: 1200 }] },
    { grants: [{ ...verified, matchesReservationPoints: false }] },
    { grants: [{ ...verified, reservedPoints: points + 1 }] },
    { grants: [{ ...verified, matchesEvaluation: false }] },
    { grants: [{ ...verified, organizationId: 'ORG-B' }] },
    { grants: [{ ...verified, ruleId: 'private-rule' }] },
    { grants: [{ ...verified, sourceReference: purchaseGrant.sourceReference }] },
    ...[0, 1.5, 1_000_001, '1200', null].map((reservedPoints) => ({
      grants: [{ ...verified, matchesReservationPoints: false, reservedPoints }],
    })),
    { grants: [{ ...row, matchesEvaluation: true }], outstandingRuleCount: undefined },
    { grants: [{ ...row, matchesEvaluation: false }], outstandingRuleCount: 0 },
    {
      grants: [row, { ...row, id: rewardId(1), matchesEvaluation: true }],
      grossPoints: 2400,
    },
    { grants: [{ ...row, sourceReference: purchaseGrant.sourceReference }] },
  ]) {
    answer({
      ...owner,
      totalPoints: 1234,
      grossPoints: 1200,
      grants: [row],
      outstandingRuleCount: 1,
      ...change,
    });
    const page = await render({ ...query, detail });
    expect(page).toContain('دریافت امتیازها ممکن نشد');
    expectNotDisclosed(page, [
      'private-',
      '۱٬۲۰۰',
      '۱٬۲۳۴',
      'ORG-B',
      'USR-B',
      'تعداد قواعدی',
      'ارزیابی اولیه',
    ]);
  }
  answer({ message: 'private-error' }, 400);
  const denied = await render({ ...query, detail });
  expect(denied).toContain('بازگشت به امتیازهای اخیر');
  expectNotDisclosed(denied, ['private-', detail, id]);
});

it('keeps the overall balance and a way to clear an empty purchase history', async () => {
  answer({
    balance,
    rewards: [],
    purchaseSummary: { ...singlePurchase, grossPoints: 0, orderCount: 0, byRule: [] },
  });
  const html = await render({ ctx: pageContext(member()), history: 'purchases' });
  expect(html.match(/>۰<\/dd>/g)).toHaveLength(2);
  expect(html).toContain('>۱٬۲۳۴</dd>');
  expect(html).toContain('در این فهرست امتیازی');
  expect(html).not.toContain('به تفکیک قاعده');
  expect(html).toContain('href="/rewards#recent-grants"');
});

it.each([
  grant,
  { ...purchaseGrant, userId: 'USR-B' },
  { ...purchaseGrant, organizationId: 'ORG-B' },
])('withholds out-of-scope purchase results (case %#)', async (row) => {
  answer({ balance, rewards: [row], purchaseSummary: singlePurchase });
  const html = await render({ ctx: pageContext(member()), history: 'purchases' });
  expect(html).toContain('دریافت امتیازها ممکن نشد');
  expect(html).not.toMatch(/۱٬۲۳۴|ثبت کارکرد|امتیاز خرید|private-|USR-B|ORG-B/);
});

it('shows gross earnings independently of available points and counts a twice-rewarded order once', async () => {
  answer({
    balance: { ...balance, totalPoints: 7 },
    rewards: [purchaseGrant, { ...purchaseGrant, id: rewardId(1), points: 15 }],
    purchaseSummary: twiceRewarded,
  });
  const html = await render({ ctx: pageContext(member()), history: 'purchases' });
  expect(html).toContain('>۷</dd>');
  expect(html).toContain('>۱٬۲۱۵</dd>');
  expect(html).toContain('>۱</dd>');
  expectNotDisclosed(html, ['private-', 'USR-A', 'ORG-A', 'IRR', 'ORDER_COMPLETED']);
});

it('groups interleaved purchase grants by source and projects only visible components', async () => {
  const otherOrder = {
    ...purchaseGrant,
    id: rewardId(2),
    sourceReference: 'private-other-order',
    points: 9,
  };
  const secondRule = {
    ...purchaseGrant,
    id: rewardId(1),
    ruleId: 'private-second-rule',
    points: 15,
    grantedAt: olderGrant.grantedAt,
  };
  answer({
    balance: { ...balance, totalPoints: 7 },
    rewards: [purchaseGrant, otherOrder, secondRule],
    purchaseSummary: {
      ...singlePurchase,
      grossPoints: 1224,
      orderCount: 2,
      byRule: [
        { ruleGrantId: rewardId(2), grossPoints: 1209, grantCount: 2 },
        { ruleGrantId: rewardId(1), grossPoints: 15, grantCount: 1 },
      ],
    },
  });
  const result = await fetchMyRewards(member(), undefined, undefined, 'purchases');
  expect(result).toMatchObject({
    kind: 'OK',
    data: {
      balance: 7,
      purchaseGroups: [
        {
          subtotal: 1215,
          grants: [
            { points: 1200, grantedAt: asOf },
            { points: 15, grantedAt: olderGrant.grantedAt },
          ],
        },
        { subtotal: 9, grants: [{ points: 9, grantedAt: asOf }] },
      ],
    },
  });
  const html = await render({ ctx: pageContext(member()), history: 'purchases' });
  expect(html).toContain('>۷</dd>');
  expect(html).toContain('>۱٬۲۲۴</dd>');
  expect(html).toMatch(/قاعدهٔ ۱<.*?>۱٬۲۰۹ امتیاز<.*?>۲ پاداش</);
  expect(html).toMatch(/قاعدهٔ ۲<.*?>۱۵ امتیاز<.*?>۱ پاداش</);
  const [, first, second] = html.split('جمع امتیازهای این خرید');
  expect(first).toMatch(/۱٬۲۱۵ امتیاز.*۱٬۲۰۰ امتیاز.*۱۵ امتیاز/);
  expect(first).toContain(olderGrant.grantedAt);
  expect(second).toMatch(/۹ امتیاز.*۹ امتیاز/);
  for (const output of [JSON.stringify(result), html]) {
    expectNotDisclosed(output, ['private-', 'RWD_', 'USR-A', 'ORG-A', 'IRR', 'creditAmountMinor']);
  }
});

it.each([
  { userId: 'USR-B' },
  { organizationId: 'ORG-B' },
  { sourceReference: undefined },
  { sourceReference: ' ' },
  { sourceReference: 42 },
])('rejects a purchase containing an unverified component (case %#)', async (override) => {
  answer({
    balance,
    rewards: [
      purchaseGrant,
      { ...purchaseGrant, id: rewardId(1), ruleId: 'private-second-rule', points: 15, ...override },
    ],
    purchaseSummary: twiceRewarded,
  });
  const html = await render({ ctx: pageContext(member()), history: 'purchases' });
  expect(html).toContain('دریافت امتیازها ممکن نشد');
  expect(html).not.toMatch(/جمع امتیازهای این خرید|۱٬۲۳۴|۱٬۲۱۵|۱٬۲۰۰|private-|USR-B|ORG-B/);
});

it.each([
  undefined,
  { ...singlePurchase, userId: 'USR-B' },
  { ...singlePurchase, organizationId: 'ORG-B' },
  { ...singlePurchase, triggerEvent: grant.triggerEvent },
  { ...singlePurchase, grossPoints: 1199 },
  { ...singlePurchase, orderCount: 2 },
  { ...singlePurchase, orderCount: 0.5 },
  { ...singlePurchase, byRule: undefined },
  { ...singlePurchase, byRule: [{ grossPoints: 1200, grantCount: 1 }] },
  { ...singlePurchase, byRule: [{ ...singlePurchase.byRule[0], ruleGrantId: 'private-input' }] },
  { ...singlePurchase, byRule: [] },
  { ...singlePurchase, byRule: [{ ruleGrantId: rewardId(1), grossPoints: 1199, grantCount: 1 }] },
  { ...singlePurchase, byRule: [{ ruleGrantId: rewardId(1), grossPoints: 1200, grantCount: 0 }] },
  { ...singlePurchase, byRule: [{ ruleGrantId: rewardId(1), grossPoints: 1200, grantCount: 2 }] },
  {
    ...singlePurchase,
    byRule: [
      { ruleGrantId: rewardId(1), grossPoints: 1200, grantCount: 1, organizationId: 'ORG-B' },
    ],
  },
  {
    ...singlePurchase,
    byRule: [
      { ruleGrantId: rewardId(1), grossPoints: 1200, grantCount: 1, label: 'private-label' },
    ],
  },
  {
    ...singlePurchase,
    byRule: [
      { ruleGrantId: rewardId(1), grossPoints: 1200, grantCount: 1, ruleId: 'private-rule' },
    ],
  },
  {
    ...singlePurchase,
    byRule: [
      { ruleGrantId: rewardId(1), grossPoints: 800, grantCount: 1 },
      { ruleGrantId: rewardId(2), grossPoints: 400, grantCount: 1 },
    ],
  },
])('withholds the page on an invalid purchase summary (case %#)', async (purchaseSummary) => {
  answer({ balance, rewards: [purchaseGrant], purchaseSummary });
  const html = await render({ ctx: pageContext(member()), history: 'purchases' });
  expect(html).toContain('دریافت امتیازها ممکن نشد');
  expect(html).not.toMatch(/۱٬۲۳۴|۱٬۲۰۰|امتیاز خرید|private-|USR-B|ORG-B/);
});

it('returns from the last of 201 tied grants to the middle page and then the first', async () => {
  const cursor = rewardId(2);
  const session = member();
  const query = { ctx: pageContext(session), limit: '100' };
  const newest = fullPage.map((row, index) => ({ ...row, id: rewardId(201 - index) }));
  answer({ balance, rewards: newest, nextCursor: rewardId(102) });
  const first = await render(query);
  expect(first).not.toContain(newerGrants);
  expect(first.match(/ثبت کارکرد/g)).toHaveLength(100);
  answer({ balance, rewards: fullPage, nextCursor: cursor });
  const middle = await render(purchaseFilterQuery(first, olderGrants));
  expect(purchaseFilterQuery(middle, newerGrants)).toEqual(query);
  const href = pageHref(session, '/rewards', { limit: '100', cursor: grantContinuation(middle) });
  expect(middle).toContain(`href="${href.replaceAll('&', '&amp;')}#recent-grants"`);
  expect(middle).not.toContain(rewardId(101));
  gateway.mockClear();
  answer({ balance, rewards: [{ ...grant, id: rewardId(1), points: 47 }] });
  const last = await render(Object.fromEntries(new URL(href, 'https://portal.test').searchParams));
  expect(String(gateway.mock.calls[0]?.[0])).toBe(expandedUrl + '&cursor=' + cursor);
  expect(new Headers(gateway.mock.calls[0]?.[1].headers).get('x-organization-id')).toBe('ORG-A');
  expect(last).toContain('امتیازهای پیشین');
  expect(last).toContain('۴۷ امتیاز');
  expect(last.match(/ثبت کارکرد/g)).toHaveLength(1);
  expect(last).not.toContain('نمایش امتیازهای قدیمی‌تر');
  expect(last).not.toContain('RWD_');
  const back = purchaseFilterQuery(last, newerGrants);
  gateway.mockClear();
  expect(await fetchMyRewards(session, 100, back.cursor, 'purchases')).toEqual({
    kind: 'INVALID_HISTORY',
  });
  expect(gateway).not.toHaveBeenCalled();
  answer({ balance, rewards: fullPage, nextCursor: cursor });
  const restored = await render(back);
  expect(String(gateway.mock.calls[0]?.[0])).toBe(expandedUrl + '&cursor=' + rewardId(102));
  expect(restored.match(/ثبت کارکرد/g)).toHaveLength(100);
  expect(restored).toContain(olderGrants);
  expect(purchaseFilterQuery(restored, newerGrants)).toEqual(query);
  gateway.mockClear();
  answer({ balance, rewards: newest, nextCursor: rewardId(102) });
  const start = await render(purchaseFilterQuery(restored, newerGrants));
  expect(String(gateway.mock.calls[0]?.[0])).toBe(expandedUrl);
  expect(start).not.toContain(newerGrants);
  expect(start).toContain(olderGrants);
  for (const html of [first, middle, last, restored, start]) {
    expect(html).toContain('>۱٬۲۳۴</dd>');
    expectNotDisclosed(html, [
      'private-',
      balance.lifetimeCreditMinor,
      grant.creditAmountMinor,
      '۹۹۰۰۰',
      'IRR',
      'USR-A',
      'ORG-A',
    ]);
  }
});

it('keeps the scoped history link for a retry after a transient failure', async () => {
  const session = member();
  const query = { limit: '100', cursor: rewardId(2) };
  answer({ message: 'private-error' }, 503);
  const html = await render({ ctx: pageContext(session), ...query });
  const href = pageHref(session, '/rewards', query);
  expect(html).toContain(`href="${href.replaceAll('&', '&amp;')}#recent-grants"`);
  expect(html).toContain('تلاش دوباره');
  expect(html).not.toContain('private-error');
});

function answerGrantPage(page: number, count = 3): void {
  const id = rewardId(count - page + 1);
  const points = 10;
  const grossPoints = count * points;
  answer({
    balance,
    rewards: [{ ...purchaseGrant, id, points, sourceReference: 'private-order-' + page }],
    purchaseSummary: {
      ...singlePurchase,
      grossPoints,
      orderCount: count,
      byRule: [{ ruleGrantId: rewardId(count), grossPoints, grantCount: count }],
    },
    ...(page < count && { nextCursor: id }),
  });
}

it('walks three filtered pages in both directions and retries the same step after an outage', async () => {
  const query = {
    ctx: pageContext(member()),
    history: 'purchases',
    limit: '1',
    grantedFrom: '2026-04-01',
  };
  answerGrantPage(1);
  const first = await render(query);
  expect(first).not.toContain(newerGrants);
  answerGrantPage(2);
  const second = await render(purchaseFilterQuery(first, olderGrants));
  expect(purchaseFilterQuery(second, newerGrants)).toEqual(query);
  answerGrantPage(3);
  const third = await render(purchaseFilterQuery(second, olderGrants));
  expect(third).not.toContain(olderGrants);
  const back = purchaseFilterQuery(third, newerGrants);
  expect(back).toEqual({ ...query, cursor: expect.any(String) });
  answer({ message: 'private-error' }, 503);
  const outage = await render(back);
  const retry = purchaseFilterQuery(outage, 'تلاش دوباره');
  expect(retry).toEqual(back);
  expect(outage).not.toMatch(/private-error|RWD_/);
  answerGrantPage(2);
  const restored = await render(retry);
  expect(restored).toContain(olderGrants);
  expect(purchaseFilterQuery(restored, newerGrants)).toEqual(query);
  answerGrantPage(1);
  const start = await render(purchaseFilterQuery(restored, newerGrants));
  expect(start).toContain(olderGrants);
  expect(start).not.toContain(newerGrants);
  const base =
    rewardsUrl +
    '?limit=1&triggerEvent=ORDER_COMPLETED&includeReservedPoints=true&grantedFrom=2026-04-01';
  const middle = base + '&cursor=' + rewardId(3);
  expect(gateway.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('?'))).toEqual(
    [base, middle, base + '&cursor=' + rewardId(2), middle, middle, base],
  );
});

it('rejects altered, repeated, expired or transplanted grant references before reading history', async () => {
  const session = member();
  const query = { ctx: pageContext(session), history: 'purchases', limit: '1' };
  answerGrantPage(1);
  const first = await render(query);
  answerGrantPage(2);
  const second = await render(purchaseFilterQuery(first, olderGrants));
  answerGrantPage(3);
  const third = await render(purchaseFilterQuery(second, olderGrants));
  const cursor = grantContinuation(third, newerGrants);
  gateway.mockClear();
  const switched = {
    ...session,
    organizationId: 'ORG-B',
    accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
      sub: session.subject,
      rasta_uid: owner.userId,
    }),
  };
  for (const actor of [
    switched,
    member(['DRIVER'], { rasta_uid: 'USR-B' }),
    { ...session, issuedAt: session.issuedAt + 1 },
    { ...session, csrfToken: 'changed' },
  ]) {
    expect(await fetchMyRewards(actor, 1, cursor, query.history)).toEqual({
      kind: 'INVALID_HISTORY',
    });
  }
  expect(await fetchMyRewards(member(['AUDITOR']), 1, cursor, query.history)).toEqual({
    kind: 'FORBIDDEN',
  });
  expect(gateway).not.toHaveBeenCalled();
  const altered = (cursor.startsWith('a') ? 'b' : 'a') + cursor.slice(1);
  for (const params of [
    { cursor: altered },
    { cursor: [cursor, cursor] },
    { cursor, limit: '2' },
    { cursor, grantedFrom: '2026-04-01' },
    { cursor, history: undefined, limit: '100' },
  ]) {
    const invalid = await render({ ...query, ...params });
    expect(invalid).toContain('بازگشت به امتیازهای اخیر');
    expect(invalid).not.toContain(cursor);
    expect(invalid).not.toContain(altered);
  }
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(asOf) + 3_601_000);
  const expired = await render({ ...query, ctx: pageContext(session), cursor });
  expect(expired).toContain('بازگشت به امتیازهای اخیر');
  expect(expired).not.toContain(cursor);
  expect(gateway.mock.calls.every(([url]) => String(url).startsWith(rewardsUrl + '/'))).toBe(true);
});

it('bounds backtracking at eight anchors and rejects a repeated earlier grant', async () => {
  const session = member();
  const count = 11;
  let cursor: string | undefined;
  for (let page = 1; page < count; page++) {
    answerGrantPage(page, count);
    const result = await fetchMyRewards(session, 1, cursor, 'purchases');
    if (result.kind !== 'OK' || !result.data.nextCursor) throw new Error('Missing next page');
    cursor = result.data.nextCursor;
    expect(cursor.length).toBeLessThan(1024);
  }
  answerGrantPage(count - 2, count);
  expect(await fetchMyRewards(session, 1, cursor, 'purchases')).toMatchObject({
    kind: 'MALFORMED',
  });
  for (let page = count; page >= count - 8; page--) {
    answerGrantPage(page, count);
    const result = await fetchMyRewards(session, 1, cursor, 'purchases');
    if (result.kind !== 'OK') throw new Error('Missing prior page');
    expect(
      String(gateway.mock.calls.at(-1)?.[0]).endsWith('&cursor=' + rewardId(count - page + 2)),
    ).toBe(true);
    if (page === count - 8) expect(result.data.previousCursor).toBeUndefined();
    else {
      if (!result.data.previousCursor) throw new Error('Lost prior page');
      cursor = result.data.previousCursor;
    }
  }
});

it('rejects malformed filters and invalid cursors before sending a history request', async () => {
  const ctx = pageContext(member());
  answer({ balance, rewards: [grant] });
  for (const query of [
    { ctx, limit: '100', cursor: '' },
    { ctx, limit: '100', cursor: 'private-input&limit=1' },
    { ctx, limit: '100', cursor: [rewardId(2), rewardId(3)] },
    { ctx, cursor: rewardId(2) },
    { ctx, history: 'private-input' },
    { ctx, history: ['purchases', 'purchases'] },
  ]) {
    const html = await render(query);
    expect(html).toContain('بازگشت به امتیازهای اخیر');
    expect(html).not.toMatch(/private-input|RWD_|۱٬۲۳۴|ثبت کارکرد/);
  }
  expect(gateway.mock.calls.every(([url]) => String(url).startsWith(rewardsUrl + '/'))).toBe(true);
});

it('drops an incompatible cursor while retaining the purchase filter on recovery', async () => {
  const session = member();
  const filter = { history: 'purchases' };
  answer({ code: 'VALIDATION_FAILED' }, 400);
  const html = await render({
    ctx: pageContext(session),
    ...filter,
    limit: '100',
    cursor: rewardId(2),
  });
  const href = pageHref(session, '/rewards', filter);
  expect(html).toContain(`href="${href.replaceAll('&', '&amp;')}#recent-grants"`);
  expect(html).not.toMatch(/VALIDATION_FAILED|RWD_|۱٬۲۳۴/);
});

it('recovers from a refused cursor without echoing the anchor or gateway details', async () => {
  answer({ code: 'VALIDATION_FAILED', message: 'private-message' }, 400);
  const html = await render({ ctx: pageContext(member()), limit: '100', cursor: rewardId(2) });
  expect(html).toContain('بازگشت به امتیازهای اخیر');
  expect(html).toContain('href="/rewards#recent-grants"');
  expect(html).not.toMatch(/private-|VALIDATION_FAILED|RWD_|۱٬۲۳۴/);
});

it.each([
  { rewards: fullPage, nextCursor: rewardId(3) },
  { rewards: fullPage, nextCursor: 'private-cursor' },
  { rewards: fullPage.slice(-1), nextCursor: rewardId(2) },
  { rewards: [{ ...grant, id: rewardId(102) }] },
  { rewards: [{ ...grant, organizationId: 'ORG-B' }] },
  { rewards: [{ ...grant, userId: 'USR-B' }] },
])('withholds inconsistent continued history and its next link (case %#)', async (page) => {
  answer({ balance, ...page });
  const html = await render({ ctx: pageContext(member()), limit: '100', cursor: rewardId(102) });
  expect(html).toContain('دریافت امتیازها ممکن نشد');
  expect(html).not.toMatch(/۱٬۲۳۴|ثبت کارکرد|private-|ORG-B|USR-B|نمایش امتیازهای قدیمی‌تر/);
});

it('resets missing, stale, repeated or unsupported history choices in the active organization', async () => {
  const session = member(['DRIVER'], {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:DRIVER', 'ORG-B:OPERATOR'],
  });
  const switched = { ...session, organizationId: 'ORG-B' };
  jest.mocked(currentSession).mockResolvedValue(switched);
  const ctx = pageContext(switched);
  const selection = { history: 'purchases', limit: '100', cursor: rewardId(2), ...grantDates };
  answer({ balance: { ...balance, organizationId: 'ORG-B', totalPoints: 12 }, rewards: [] });
  for (const query of [
    selection,
    { ...selection, ctx: pageContext(session) },
    { ...selection, ctx: 'invalid!' },
    { ...selection, ctx: [ctx, ctx] },
    { ctx, limit: ['100', '100'] },
    { ctx, limit: '101' },
  ]) {
    const html = await render(query);
    expect(html).toContain('>۱۲</dd>');
    expect(html).not.toContain('۱٬۲۳۴');
    expect(html).not.toMatch(/RWD_|grantedFrom|grantedThrough|cursor=/);
    expect(html).not.toContain(pageContext(session));
    expect(html).toContain(`href="/rewards?history=purchases&amp;ctx=${ctx}#recent-grants"`);
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      rewardsUrl,
      rewardsUrl + '/participation',
      rewardsUrl + '/recognition',
    ]);
    for (const [, init] of gateway.mock.calls) {
      expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-B');
    }
    gateway.mockClear();
  }
});

it.each([
  { balance, rewards: [grant, { ...purchaseGrant, userId: 'USR-B' }] },
  { balance, rewards: [grant, { ...purchaseGrant, organizationId: 'ORG-B' }] },
  { balance: { ...balance, totalPoints: 0 }, rewards: [purchaseGrant, purchaseGrant] },
  { balance: { ...balance, totalPoints: 0 }, rewards: [{ ...purchaseGrant, points: 0 }] },
  { balance: { ...balance, totalPoints: 0.5 }, rewards: [purchaseGrant] },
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
  expect(html).not.toMatch(
    /موجودی فعلی امتیازهای من|ثبت کارکرد|امتیاز خرید|private-|در این فهرست امتیازی/,
  );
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
  answer({ balance: switchedBalance, rewards: [...switchedGrants, purchaseGrant] });
  expect(await render()).toContain('دریافت امتیازها ممکن نشد');
  const switchedPurchase = { ...purchaseGrant, organizationId: 'ORG-B' };
  answer(
    { balance: switchedBalance, rewards: [...switchedGrants, switchedPurchase] },
    200,
    scored,
    200,
    evaluated,
  );
  const switched = await render();
  expect(switched).toContain('>۳۰</dd>');
  expect(switched).toContain('امتیاز خرید');
  expect(switched).not.toContain('۱٬۲۳۴');
  expect(switched).toContain('دریافت شاخص مشارکت ممکن نشد');
  expect(switched).not.toContain('مجموع مشارکت');
  expect(switched).toContain('دریافت سطح و نشان‌ها ممکن نشد');
  expect(switched).not.toMatch(/خبره|همیار/);
  expect(
    gateway.mock.calls.map(([, init]) => new Headers(init.headers).get('x-organization-id')),
  ).toEqual([...Array(3).fill('ORG-A'), ...Array(9).fill('ORG-B')]);
});

it('distinguishes no balance from a confirmed zero with empty history', async () => {
  answer({ balance: null, rewards: [] });
  const empty = await render();
  expect(empty).toContain('در این فهرست امتیازی');
  expect(empty).not.toContain('موجودی فعلی امتیازهای من');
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
  gateway.mockRejectedValue(new Error('private-network-error'));
  const html = await render();
  expect(html).toContain('دریافت امتیازها ممکن نشد');
  expect(html).not.toMatch(/private-|موجودی فعلی امتیازهای من/);
});

it('separates the rolling score, window and weighted contributions from the reward total', async () => {
  answer({ balance, rewards: [] }, 200, scored);
  const html = await render();
  expect(html).toContain('>۱٬۲۳۴</dd>');
  expect(html).toContain('قابل خرج یا تبدیل به اعتبار نیست');
  expect(html).toContain('>۲۹</dd>');
  expect(html).toContain(`dateTime="${scored.window.from}">۱۴۰۵/۰۱/۱۳ ۱۳:۳۰`);
  expect(html).toContain(`dateTime="${asOf}">۱۴۰۵/۰۱/۱۵ ۱۳:۳۰`);
  expect(html).toContain('ثبت کارکرد');
  expect(html).toContain('۲ مورد از ۴ مورد تأییدشده محاسبه شد (سقف بازه ۲ مورد)');
  expect(html).toContain('وزن ۷، سهم از شاخص <strong>۱۴</strong>');
  expect(html).toContain('تکمیل تعمیر و نگهداری');
  expect(html).toContain('۳ مورد از ۳ مورد تأییدشده محاسبه شد');
  expect(html).toContain('وزن ۵، سهم از شاخص <strong>۱۵</strong>');
  expect(html).not.toMatch(/private-|99000|۹۹۰۰۰|USR-A|ORG-A/);
});

function activityRows(html: string): string[] {
  const list = html.split('aria-labelledby="recent-activities"')[1]?.split('</ol>')[0];
  return list?.match(/<li\b.*?<\/li>/gs) ?? [];
}

it('shows dated, capped and counted activities while keeping the full score for partial history', async () => {
  answer({ balance, rewards: [] }, 200, scored);
  const html = await render();
  expect(html).toContain('>۲۹</dd>');
  expect(html).toContain('نمایش ۲ فعالیت اخیر از ۷ فعالیت این بازه');
  expect(html).toContain('فعالیت‌های اخیر من');
  const rows = activityRows(html);
  expect(rows).toHaveLength(2);
  expect(rows?.[0]).toContain('ثبت کارکرد');
  expect(rows?.[0]).toContain(`dateTime="${asOf}">۱۴۰۵/۰۱/۱۵ ۱۳:۳۰`);
  expect(rows?.[0]).toContain('محاسبه نشد (سقف بازه)');
  expect(rows?.[0]).toContain('اثر بر شاخص <strong>۰</strong>');
  expect(rows?.[1]).toContain('تکمیل تعمیر و نگهداری');
  expect(rows?.[1]).toContain(`dateTime="${countedFact.occurredAt}">۱۴۰۵/۰۱/۱۴ ۱۱:۴۵`);
  expect(rows?.[1]).toContain('محاسبه شد');
  expect(rows?.[1]).toContain('اثر بر شاخص <strong>۵</strong>');
  expect(html).not.toMatch(/private-|99000|۹۹۰۰۰|USR-A|ORG-A/);
});

function activityDetails(html: string, name: string): string {
  const label = `جزئیات فعالیت‌های اخیر «${name}»`;
  const sections = html.match(/<details\b.*?<\/details>/gs) ?? [];
  const matches = sections.filter((section) => section.includes(`>${label}</summary>`));
  expect(matches).toHaveLength(1);
  return matches[0] ?? '';
}

it('drills into interleaved facts by type in server order without disclosing source data', async () => {
  const earlier = '2026-04-03T07:00:00.000Z';
  answer({ balance, rewards: [] }, 200, {
    ...scored,
    breakdown: [{ ...capped, facts: 3 }, uncapped],
    recentFacts: [
      ...scored.recentFacts,
      {
        ...countedFact,
        triggerEvent: usage.triggerEvent,
        effect: usage.weight,
        occurredAt: earlier,
        sourceReference: 'private-earlier',
      },
    ],
  });
  const html = await render();
  const recorded = activityDetails(html, 'ثبت کارکرد');
  const completed = activityDetails(html, 'تکمیل تعمیر و نگهداری');
  expect(recorded).toContain('نمایش ۲ مورد از ۳ فعالیت');
  expect(recorded).toContain('۱ مورد محاسبه شد و ۱ مورد محاسبه نشد');
  const rows = recorded.match(/<li\b.*?<\/li>/gs);
  expect(rows).toHaveLength(2);
  expect(rows?.[0]).toContain(`dateTime="${asOf}">۱۴۰۵/۰۱/۱۵ ۱۳:۳۰`);
  expect(rows?.[0]).toContain('محاسبه نشد (سقف بازه)');
  expect(rows?.[0]).toContain('اثر بر شاخص <strong>۰</strong>');
  expect(rows?.[1]).toContain(`dateTime="${earlier}">۱۴۰۵/۰۱/۱۴ ۱۰:۳۰`);
  expect(rows?.[1]).toContain('محاسبه شد');
  expect(rows?.[1]).toContain('اثر بر شاخص <strong>۷</strong>');
  expect(completed.match(/<li\b/g)).toHaveLength(1);
  expect(completed).toContain(countedFact.occurredAt);
  expect(completed).toContain('اثر بر شاخص <strong>۵</strong>');
  expect(completed).not.toContain('سقف بازه');
  expect(html).toContain('وزن ۷، سهم از شاخص <strong>۱۴</strong>');
  expect(html).toContain('>۲۹</dd>');
  expect(html).not.toMatch(/private-|USR-A|ORG-A|USAGE_RECORDED|MAINTENANCE_COMPLETED/);
  expect(
    gateway.mock.calls.filter(([url]) => String(url) === rewardsUrl + '/participation'),
  ).toHaveLength(1);
});

it('never attributes an unexplained exclusion to another activity’s cap', async () => {
  // The reader rejects this inconsistency today. Exercise the display fallback independently.
  answer({ balance, rewards: [] }, 200, scored);
  const result = await fetchMyParticipation(member());
  if (result.kind !== 'OK' || result.data.status !== 'SCORED') throw new Error('invalid fixture');
  const unexplained: typeof result = {
    kind: 'OK',
    data: {
      ...result.data,
      recentFacts: result.data.recentFacts.map((fact) => ({ ...fact, counted: false, effect: 0 })),
    },
  };
  const readers = await import('@/server/rewards');
  await jest.isolateModulesAsync(async () => {
    jest.doMock('@/server/rewards', () => ({
      ...readers,
      fetchMyParticipation: jest.fn().mockResolvedValue(unexplained),
    }));
    try {
      const { default: page } = await import('./page');
      const { renderToStaticMarkup: renderIsolated } = await import('react-dom/server');
      const html = renderIsolated(await page({ searchParams: Promise.resolve({}) }));
      expectNoRewardMoney(html);
      const completed = activityDetails(html, 'تکمیل تعمیر و نگهداری');
      expect(completed).toContain('محاسبه نشد (دلیل در دسترس نیست)');
      expect(completed).not.toContain('سقف بازه');
      expect(activityDetails(html, 'ثبت کارکرد')).toContain('محاسبه نشد (سقف بازه)');
      expect(html.split('aria-labelledby="recent-activities"')[1]).toContain('دلیل در دسترس نیست');
    } finally {
      jest.dontMock('@/server/rewards');
    }
  });
});

it('keeps the full score when all 25 visible activities are over the cap', async () => {
  const recentFacts = Array.from({ length: 25 }, (_, i) => ({
    ...cappedFact,
    sourceReference: `private-${25 - i}`,
  }));
  const history = {
    ...scored,
    breakdown: [{ ...capped, facts: 28 }, uncapped],
    recentFacts,
  };
  answer({ balance, rewards: [] }, 200, history);
  const html = await render();
  expect(html).toContain('نمایش ۲۵ فعالیت اخیر از ۳۱ فعالیت این بازه');
  const recorded = activityDetails(html, 'ثبت کارکرد');
  expect(recorded).toContain('نمایش ۲۵ مورد از ۲۸ فعالیت');
  expect(recorded).toContain('۰ مورد محاسبه شد و ۲۵ مورد محاسبه نشد');
  const completed = activityDetails(html, 'تکمیل تعمیر و نگهداری');
  expect(completed).toContain('هیچ‌یک از ۳ فعالیت این نوع در فهرست اخیر نیست');
  expect(completed).not.toMatch(/<time|سقف بازه|محاسبه نشد/);
  const timeline = html.split('aria-labelledby="recent-activities"')[1]?.split('</ol>')[0];
  for (const list of [recorded, timeline])
    expect(list?.match(/اثر بر شاخص <strong>۰<\/strong>/g)).toHaveLength(25);
  expect(html).toContain('>۲۹</dd>');
  expect(html).not.toContain('private-');

  answer({ balance, rewards: [] }, 200, {
    ...history,
    recentFacts: [...recentFacts, { ...cappedFact, sourceReference: 'private-0' }],
  });
  expect((await fetchMyParticipation(member())).kind).toBe('MALFORMED');
});

it('distinguishes unavailable recent history from a window with no participation', async () => {
  answer({ balance, rewards: [] }, 200, { ...scored, recentFacts: [] });
  const html = await render();
  expect(html).toContain('جزئیات فعالیت‌های این بازه در دسترس نیست');
  expect(html).toContain('>۲۹</dd>');
  expect(activityDetails(html, 'ثبت کارکرد')).toContain('هیچ‌یک از ۴ فعالیت');
  expect(html).not.toMatch(/فعالیتی از این نوع ثبت نشده|محاسبه نشد \(|اثر بر شاخص/);
});

it('shows a measured zero even without a balance, and no score for NO_RULE', async () => {
  const empty = { balance: null, rewards: [] };
  answer(empty, 200, {
    ...scored,
    score: 0,
    breakdown: [usage, maintenance].map((term) => ({
      ...term,
      facts: 0,
      counted: 0,
      contribution: 0,
    })),
    recentFacts: [],
  });
  const zero = await render();
  expect(zero).toContain('مجموع مشارکت در این بازه');
  expect(zero).toContain('>۰</dd>');
  expect(zero).toContain('فعالیت اخیری برای نمایش وجود ندارد');
  expect(zero.match(/در این بازه فعالیتی از این نوع ثبت نشده است/g)).toHaveLength(2);
  expect(zero).not.toMatch(/جزئیات فعالیت‌های اخیر|محاسبه نشد \(/);
  expect(zero).not.toContain('هنوز قاعده‌ای');
  answer(empty, 200, noRule);
  const missing = await render();
  expect(missing).toContain('هنوز قاعده‌ای برای محاسبهٔ شاخص مشارکت تعریف نشده است');
  expect(missing).not.toContain('تلاش دوباره');
  expect(missing).not.toMatch(
    />۰<|مجموع مشارکت|بازهٔ محاسبه به وقت تهران|دریافت شاخص مشارکت ممکن نشد|فعالیت اخیر|فعالیت‌های اخیر/,
  );
});

it.each([
  {
    ...scored,
    rule: { ...scored.rule, contributions: [{ ...usage, triggerEvent: 'ORDER_COMPLETED' }] },
    breakdown: [{ ...capped, triggerEvent: 'ORDER_COMPLETED' }],
    score: capped.contribution,
    recentFacts: [{ ...scored.recentFacts[0], triggerEvent: 'ORDER_COMPLETED' }],
  },
  { ...scored, userId: 'USR-B' },
  { ...noRule, userId: 'USR-B' },
  { ...scored, organizationId: 'ORG-B' },
  { ...scored, spendable: true },
  { ...noRule, score: 0 },
  { ...scored, score: 30 },
  { ...scored, score: 29.5 },
  { ...scored, asOf: 'private-date' },
  { ...scored, window: { ...scored.window, from: asOf } },
  { ...scored, asOf: scored.window.from },
  { ...scored, score: 28, breakdown: [capped, capped] },
  { ...scored, score: 14, breakdown: [capped] },
  { ...scored, score: 43, breakdown: [{ ...capped, counted: 4, contribution: 28 }, uncapped] },
  { ...scored, score: 31, breakdown: [{ ...capped, weight: 8, contribution: 16 }, uncapped] },
  { ...scored, score: 31, breakdown: [{ ...capped, contribution: 16 }, uncapped] },
])('withholds inconsistent or foreign participation alone (case %#)', async (payload) => {
  answer({ balance, rewards: [grant] }, 200, payload);
  const html = await render();
  expect(html).toContain('دریافت شاخص مشارکت ممکن نشد');
  expect(html).toContain('۱٬۲۳۴');
  expect(html).toContain('۱۵ امتیاز');
  expect(html).not.toMatch(
    /private-|USR-B|ORG-B|مجموع مشارکت|هنوز قاعده‌ای|سهم از شاخص|فعالیت‌های اخیر|اثر بر شاخص/,
  );
});

it.each([
  { userId: 'USR-B' },
  { organizationId: 'ORG-B' },
  { occurredAt: 'private-invalid' },
  { occurredAt: scored.window.from },
  { occurredAt: '2026-04-04T10:00:00.001Z' },
  { triggerEvent: 'UNKNOWN' },
  { counted: 'false' },
  { counted: true, effect: usage.weight },
  { effect: 1 },
  { effect: -1 },
])('rejects foreign or inconsistent recent activities (case %#)', async (patch) => {
  answer({ balance, rewards: [] }, 200, {
    ...scored,
    recentFacts: [{ ...scored.recentFacts[0], ...patch }],
  });
  expect((await fetchMyParticipation(member())).kind).toBe('MALFORMED');
});

it.each([
  { recentFacts: null },
  { recentFacts: [scored.recentFacts[0], scored.recentFacts[0]] },
  { recentFacts: [...scored.recentFacts].reverse() },
  { recentFacts: [{ ...scored.recentFacts[1], effect: 0 }] },
  { recentFacts: [{ ...scored.recentFacts[1], counted: false, effect: 0 }] },
])('rejects invalid participation history (case %#)', async (patch) => {
  answer({ balance, rewards: [] }, 200, { ...scored, ...patch });
  expect((await fetchMyParticipation(member())).kind).toBe('MALFORMED');
});

it.each([401, 403, 404, 503, 'offline'])(
  'keeps rewards visible on participation failure (%s)',
  async (status) => {
    const failure =
      status === 'offline' ? new Error('private-error') : { message: 'private-error' };
    answer(
      { balance, rewards: [grant] },
      200,
      status === 403 ? scored : failure,
      typeof status === 'number' ? status : 200,
    );
    const html = await render();
    expect(html).toContain('۱٬۲۳۴');
    expect(html).toContain('۱۵ امتیاز');
    expect(html).toContain(
      status === 403 || status === 404
        ? 'شاخص مشارکت در دسترس نیست'
        : 'دریافت شاخص مشارکت ممکن نشد',
    );
    expect(html).not.toMatch(
      /private-|مجموع مشارکت|هنوز قاعده‌ای|سهم از شاخص|فعالیت‌های اخیر|اثر بر شاخص/,
    );
    if (status === 403 || status === 404) expect(html).not.toContain('تلاش دوباره');
    else expect(html).toMatch(/href="\/rewards"[^>]*>تلاش دوباره<\/a>/);
  },
);

async function clickRetry(path: string, failure: string, recover: () => void): Promise<string> {
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: 'fa-IR' });
    const url = 'http://portal.test' + path;
    const requests: string[] = [];
    await page.route('**/*', async (route) => {
      const request = route.request();
      if (!request.isNavigationRequest() || request.url() !== url) return route.abort();
      requests.push(request.method());
      const query = Object.fromEntries(new URL(request.url()).searchParams);
      const html = await render(query);
      await route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: `<!doctype html><html lang="fa" dir="rtl"><body>${html}</body></html>`,
      });
    });
    await page.goto(url);
    expect(await page.content()).toContain(failure);
    gateway.mockClear();
    recover();
    await page.getByRole('link', { name: 'تلاش دوباره', exact: true }).click();
    expect(requests).toEqual(['GET', 'GET']);
    expect(page.url()).toBe(url);
    const recovered = await page.content();
    expect(recovered).not.toContain(failure);
    return recovered;
  } finally {
    await browser.close();
  }
}

describe('participation history', () => {
  const cursor = rewardId(2);
  const filters = { history: 'purchases', limit: '100', ...grantDates, cursor };
  const statement = {
    balance,
    purchaseSummary: {
      ...singlePurchase,
      orderCount: 2,
      grossPoints: 2400,
      byRule: [{ ruleGrantId: purchaseGrant.id, grossPoints: 2400, grantCount: 2 }],
    },
    rewards: [{ ...purchaseGrant, grantedAt: '2026-02-28T20:30:00.000Z' }],
  };
  // The first maintenance activity is just outside the default list. All 100
  // usage events in this sample exceed the scoring cap, including the 101st row.
  const facts = Array.from({ length: 101 }, (_, index) => ({
    ...(index === 25 ? countedFact : cappedFact),
    occurredAt: index < 25 ? asOf : countedFact.occurredAt,
    sourceReference: `private-${index}`,
    creditMinor: '990002',
  }));
  const history = { ...scored, breakdown: [{ ...capped, facts: 102 }, uncapped] };

  function participationLink(html: string, label: string): URL {
    const link = Array.from(html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g)).find(
      ([, , text]) => text === label,
    );
    if (!link?.[1]) throw new Error(`Missing participation link: ${label}`);
    return new URL(link[1].replaceAll('&amp;', '&'), 'http://portal.test');
  }

  it('opens the 26th activity and reports the 100-row bound without expanding grants', async () => {
    const grants = { balance, rewards: [grant] };
    answer(grants, 200, { ...history, recentFacts: facts.slice(0, 25) });
    const first = await render();
    expect(first).toContain('نمایش ۲۵ فعالیت اخیر از ۱۰۵ فعالیت این بازه');
    expect(activityRows(first)).toHaveLength(25);
    const more = participationLink(first, 'نمایش تا ۱۰۰ فعالیت اخیر');
    expect(more.hash).toBe('#recent-activities');
    expect(Object.fromEntries(more.searchParams)).toEqual({
      ctx: pageContext(member()),
      participationLimit: '100',
    });

    gateway.mockClear();
    answer(grants, 200, { ...history, recentFacts: facts.slice(0, 100) });
    const expanded = await render(Object.fromEntries(more.searchParams));
    const rows = activityRows(expanded);
    expect(rows).toHaveLength(100);
    expect(rows[25]).toContain(countedFact.occurredAt);
    expect(rows[25]).toContain('اثر بر شاخص <strong>۵</strong>');
    expect(activityDetails(expanded, 'تکمیل تعمیر و نگهداری')).toContain(
      'نمایش ۱ مورد از ۳ فعالیت',
    );
    expect(expanded).toContain('نمایش ۱۰۰ فعالیت اخیر از ۱۰۵ فعالیت این بازه');
    expect(expanded).toContain('حداکثر ۱۰۰ فعالیت اخیر');
    expect(expanded).toContain('>۲۹</dd>');
    expect(expanded).not.toMatch(/نمایش تا ۱۰۰ فعالیت اخیر|private-|USR-A|ORG-A/);
    const less = participationLink(expanded, 'نمایش تا ۲۵ فعالیت اخیر');
    expect(less.pathname + less.search + less.hash).toBe('/rewards#recent-activities');
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      rewardsUrl,
      expandedParticipationUrl,
      rewardsUrl + '/recognition',
    ]);
    const request = gateway.mock.calls.find(
      ([url]) => String(url) === expandedParticipationUrl,
    )?.[1];
    expect(request).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
    const headers = new Headers(request?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
    expect(headers.get('x-organization-id')).toBe(owner.organizationId);
  });

  it('opens earlier participation alongside recognition during a purchase history outage', async () => {
    const initial = { ctx: pageContext(member()), ...filters };
    const outage = { ...statement, message: 'private-outage' };
    answer(outage, 503, { ...history, recentFacts: facts.slice(0, 25) }, 200, evaluated);
    const first = await render(initial);
    expect(activityRows(first)).toHaveLength(25);
    const more = participationLink(first, 'نمایش تا ۱۰۰ فعالیت اخیر');
    expect(more.hash).toBe('#recent-activities');
    expect(Object.fromEntries(more.searchParams)).toEqual({
      ...initial,
      participationLimit: '100',
    });

    gateway.mockClear();
    answer(outage, 503, { ...history, recentFacts: facts.slice(0, 100) }, 200, evaluated);
    const expanded = await render(Object.fromEntries(more.searchParams));
    const rows = activityRows(expanded);
    expect(rows).toHaveLength(100);
    expect(rows[25]).toContain(countedFact.occurredAt);
    expect(rows[25]).toContain('اثر بر شاخص <strong>۵</strong>');
    const less = participationLink(expanded, 'نمایش تا ۲۵ فعالیت اخیر');
    expect(Object.fromEntries(less.searchParams)).toEqual(initial);
    for (const html of [first, expanded]) {
      expect(html).toContain('خبره');
      expect(html).toContain('همیار');
      expect(html).toContain('موجودی امتیازها در حال حاضر در دسترس نیست.');
      expect(html).toContain('دریافت امتیازها ممکن نشد');
      const retry = participationLink(html, 'تلاش دوباره');
      expect(retry.pathname + retry.hash).toBe('/rewards#recent-grants');
      expect(Object.fromEntries(retry.searchParams)).toEqual(initial);
      expect(html).not.toMatch(
        /موجودی فعلی امتیازهای من|۱٬۲۳۴|۱٬۲۰۰ امتیاز|private-|PRIVATE_BADGE/,
      );
    }
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      expandedPurchasesUrl + '&grantedFrom=2026-03-01&grantedThrough=2026-03-01&cursor=' + cursor,
      expandedParticipationUrl,
      rewardsUrl + '/recognition',
    ]);
    for (const [, init] of gateway.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
      expect(headers.get('x-organization-id')).toBe(owner.organizationId);
    }
  });

  it('keeps only recognition when participation belongs to another organization during a purchase outage', async () => {
    answer({}, 408, { ...scored, organizationId: 'ORG-B' }, 200, evaluated);
    const html = await render();
    expect(html).toContain('خبره');
    expect(html).not.toMatch(/شاخص مشارکت من|ثبت کارکرد|ORG-B/);
  });

  it('keeps only participation when recognition belongs to another member during a purchase outage', async () => {
    answer({}, 429, scored, 200, { ...evaluated, userId: 'USR-B' });
    const html = await render();
    expect(html).toContain('ثبت کارکرد');
    expect(html).not.toMatch(/سطح و نشان‌های من|خبره|همیار|USR-B/);
  });

  it('withholds independent reads for a rejected page context during a purchase outage', async () => {
    answer({}, 503, scored, 200, evaluated);
    const html = await render({ ctx: 'wrong-organization', ...filters, participationLimit: '100' });
    expect(html).toContain('دریافت امتیازها ممکن نشد');
    expect(html).not.toMatch(/شاخص مشارکت من|سطح و نشان‌های من|ثبت کارکرد|خبره/);
    expect(gateway.mock.calls.map(([url]) => String(url))).not.toContain(expandedParticipationUrl);
  });

  it('retries the expanded read after a 503 with the same filtered grant page', async () => {
    const initial = { ctx: pageContext(member()), ...filters };
    answer(statement, 200, { ...history, recentFacts: facts.slice(0, 25) });
    const more = participationLink(await render(initial), 'نمایش تا ۱۰۰ فعالیت اخیر');
    const query = { ...initial, participationLimit: '100' };
    expect(Object.fromEntries(more.searchParams)).toEqual(query);
    expect(gateway.mock.calls.map(([url]) => String(url))).toContain(rewardsUrl + '/participation');
    gateway.mockClear();
    answer(statement, 200, { message: 'private-error' }, 503);
    const failed = await render({ ...query, ignored: 'private-input' });
    expect(failed).toContain('دریافت شاخص مشارکت ممکن نشد');
    expect(failed).toContain('۱٬۲۰۰ امتیاز');
    expect(failed).not.toMatch(/private-|مجموع مشارکت|اثر بر شاخص/);
    const retry = participationLink(failed, 'تلاش دوباره');
    expect(retry.pathname + retry.hash).toBe('/rewards');
    expect(Object.fromEntries(retry.searchParams)).toEqual(query);

    answer(statement, 200, { ...history, recentFacts: facts.slice(0, 26) });
    const recovered = await render(Object.fromEntries(retry.searchParams));
    expect(recovered).toContain('نمایش ۲۶ فعالیت اخیر از ۱۰۵ فعالیت این بازه');
    expect(recovered).toContain('۱٬۲۰۰ امتیاز');
    expect(recovered).not.toMatch(/دریافت شاخص مشارکت ممکن نشد|private-/);
    const less = participationLink(recovered, 'نمایش تا ۲۵ فعالیت اخیر');
    expect(Object.fromEntries(less.searchParams)).toEqual(initial);
    const calls = gateway.mock.calls.map(([url]) => String(url));
    const page =
      expandedPurchasesUrl + '&grantedFrom=2026-03-01&grantedThrough=2026-03-01&cursor=' + cursor;
    expect(calls.filter((url) => url === page)).toHaveLength(2);
    expect(calls.filter((url) => url === expandedParticipationUrl)).toHaveLength(2);
  });

  it.each([
    { recentFacts: facts },
    { organizationId: 'ORG-B' },
    { userId: 'USR-B' },
    { recentFacts: [...facts.slice(0, 25), { ...facts[25], organizationId: 'ORG-B' }] },
    { recentFacts: [...facts.slice(0, 25), { ...facts[25], effect: 0 }] },
  ])('rejects invalid expanded participation without hiding grants (case %#)', async (patch) => {
    answer({ balance, rewards: [grant] }, 200, {
      ...history,
      recentFacts: facts.slice(0, 26),
      ...patch,
    });
    const html = await render({ ctx: pageContext(member()), participationLimit: '100' });
    expect(html).toContain('دریافت شاخص مشارکت ممکن نشد');
    expect(html).toContain('۱۵ امتیاز');
    expect(html).not.toMatch(/private-|مجموع مشارکت|اثر بر شاخص/);
  });

  it.each([
    { participationLimit: '101' },
    { participationLimit: ['100', '100'] },
    { ctx: 'wrong-organization', participationLimit: '100' },
  ])('only expands a single supported limit in the current context (case %#)', async (query) => {
    answer({ balance, rewards: [] }, 200, scored);
    const html = await render({ ctx: pageContext(member()), ...query });
    expect(html).not.toContain('نمایش تا ۱۰۰ فعالیت اخیر');
    expect(gateway.mock.calls.map(([url]) => String(url))).toContain(rewardsUrl + '/participation');
  });

  it('discards unrelated input and links directly to the filtered statement', async () => {
    const ctx = pageContext(member());
    answer(statement, 200, { message: 'private-error' }, 503);
    const failed = await render({ ctx, ...filters, ignored: 'private-input' });
    expect(failed).toContain('دریافت شاخص مشارکت ممکن نشد');
    expect(failed).toContain('۱٬۲۰۰ امتیاز');
    expect(failed).not.toMatch(/private-error|private-input/);
    const href = failed.match(/<a [^>]*href="([^"]+)"[^>]*>تلاش دوباره<\/a>/)?.[1];
    expect(href?.replaceAll('&amp;', '&')).toBe(pageHref(member(), '/rewards', filters));
    expect(gateway.mock.calls.map(([url]) => String(url))).toContain(
      expandedPurchasesUrl + '&grantedFrom=2026-03-01&grantedThrough=2026-03-01&cursor=' + cursor,
    );
  });

  // Run with REWARDS_BROWSER_TEST=true in a Chromium-equipped job. Unit CI has no browser.
  if (process.env.REWARDS_BROWSER_TEST === 'true') {
    it.each(['bare', 'filtered'])('click reloads the %s document', async (view) => {
      const filtered = view === 'filtered';
      const path = filtered ? pageHref(member(), '/rewards', filters) : '/rewards';
      const data = filtered ? statement : { balance, rewards: [grant] };
      answer(data, 200, { message: 'private-error' }, 503);
      const recovered = await clickRetry(path, 'دریافت شاخص مشارکت ممکن نشد', () =>
        answer(data, 200, scored),
      );
      const calls = gateway.mock.calls.map(([target]) => String(target));
      expect(calls.filter((target) => target === rewardsUrl + '/participation')).toHaveLength(1);
      expect(calls).toContain(
        filtered
          ? expandedPurchasesUrl +
              '&grantedFrom=2026-03-01&grantedThrough=2026-03-01&cursor=' +
              cursor
          : rewardsUrl,
      );
      expect(recovered).toContain('مجموع مشارکت در این بازه');
      expect(recovered).toContain(filtered ? '۱٬۲۰۰ امتیاز' : '۱۵ امتیاز');
    });
  }
});

function answerRecognition(payload: unknown, status = 200): void {
  answer({ balance, rewards: [grant] }, 200, scored, 200, payload, status);
}

it('shows only held recognition and the qualifying participation snapshot', async () => {
  answerRecognition({
    ...evaluated,
    rule: { ...recognitionRule, levels: [{ name: 'private-future' }] },
    nextLevel: 'private-next',
    creditAmountMinor: '990002',
  });
  const html = await render();
  expect(html).toContain(
    'مبنای ارزیابی، شاخص مشارکت با مقدار <strong class="tabular-nums">۲۹</strong>',
  );
  expect(html).toContain('نسخهٔ قاعدهٔ سطح و نشان‌ها ۳، نسخهٔ قاعدهٔ مشارکت ۱');
  expect(html).toContain('خبره');
  expect(html).toContain('حد نصاب ۲۵');
  expect(html).toContain('همیار');
  expect(html).toContain('حد نصاب ۲۰');
  expect(html).toContain('پیشگام');
  expect(html).toContain('حد نصاب ۲۹');
  expect(html).not.toMatch(/private-|PRIVATE_BADGE|SECOND_BADGE|99000|۹۹۰۰۰|USR-A|ORG-A|سطح بعد/);
});

it('uses cumulative points for badges alone and distinguishes an evaluated zero', async () => {
  answerRecognition({ ...byPoints, level: null });
  const html = await render();
  expect(html).toContain(
    'مبنای ارزیابی، مجموع امتیازهای پاداش با مقدار <strong class="tabular-nums">۱٬۲۳۴</strong>',
  );
  expect(html).toContain('همیار');
  expect(html).not.toMatch(/سطح فعلی|نسخهٔ قاعدهٔ مشارکت/);
  answer({ balance: null, rewards: [] }, 200, noRule, 200, {
    ...byPoints,
    basis: { ...byPoints.basis, value: 0 },
    level: null,
    badges: [],
  });
  const zero = await render();
  expect(zero).toContain('>۰</strong>');
  expect(zero).toContain('در این ارزیابی سطح یا نشانی ندارید');
  expect(zero).not.toMatch(/خبره|همیار|حد نصاب/);
});

it.each([
  [noRecognition, 'برای سطح و نشان‌ها قاعده‌ای تعریف نشده است'],
  [noBasis, 'برای تعیین سطح و نشان‌ها به شاخص مشارکت نیاز است'],
] as const)('keeps missing recognition distinct from zero (case %#)', async (payload, title) => {
  answer({ balance, rewards: [] }, 200, noRule, 200, payload);
  const html = await render();
  expect(html).toContain(title);
  expect(html).not.toContain('تلاش دوباره');
  expect(html).not.toMatch(/مبنای ارزیابی|حد نصاب|سطح فعلی|در این ارزیابی|>۰</);
});

it.each([
  { ...evaluated, userId: 'USR-B' },
  { ...evaluated, organizationId: 'ORG-B' },
  { ...noBasis, organizationId: 'ORG-B' },
  { ...noRecognition, userId: 'USR-B' },
  { ...noRecognition, level: evaluated.level },
  { ...noBasis, badges: [badge] },
  { ...noBasis, basis: { ...noBasis.basis, value: 0 } },
  { ...evaluated, asOf: 'private-date' },
  { ...evaluated, rule: byPoints.rule },
  { ...evaluated, basis: { ...evaluated.basis, participationRuleVersion: null } },
  { ...byPoints, basis: { ...byPoints.basis, participationRuleVersion: 1 } },
  { ...evaluated, level: { ...evaluated.level, threshold: 30 } },
  { ...evaluated, badges: [badge, { ...badge, code: 'OTHER', threshold: 30 }] },
  { ...evaluated, badges: [badge, badge] },
])('withholds all recognition for foreign or inconsistent data (case %#)', async (payload) => {
  answerRecognition(payload);
  const html = await render();
  expect(html).toContain('دریافت سطح و نشان‌ها ممکن نشد');
  expect(html).toContain('۱۵ امتیاز');
  expect(html).not.toMatch(/مبنای ارزیابی|حد نصاب|خبره|همیار|پیشگام|private-|USR-B|ORG-B/);
});

it.each([401, 403, 404, 503, 'offline'])('isolates recognition failures (%s)', async (status) => {
  if (typeof status === 'number') answerRecognition(evaluated, status);
  else answerRecognition(new Error('private-error'));
  const html = await render();
  expect(html).toContain(
    status === 403 || status === 404
      ? 'سطح و نشان‌ها در دسترس نیستند'
      : 'دریافت سطح و نشان‌ها ممکن نشد',
  );
  expect(html).toContain('۱۵ امتیاز');
  expect(html).not.toMatch(/خبره|همیار|مبنای ارزیابی|private-/);
  if (status === 403 || status === 404) expect(html).not.toContain('تلاش دوباره');
});

describe('recognition retry after a 503', () => {
  const cursor = rewardId(2);
  const history = { limit: '100', cursor };
  const failure = 'دریافت سطح و نشان‌ها ممکن نشد';

  it.each(['default', 'expanded'])('links directly to the %s history', async (view) => {
    const session = member();
    const params = view === 'expanded' ? history : {};
    answerRecognition(evaluated, 503);
    const unavailable = await render({
      ...params,
      ctx: pageContext(session),
      ignored: 'private-input',
    });
    expect(unavailable).toContain(failure);
    expect(unavailable).toContain('id="recognition"');
    expect(unavailable).not.toContain('private-input');
    const retryHref = unavailable.match(/<a\b[^>]*href="([^"]*)"[^>]*>تلاش دوباره<\/a>/)?.[1];
    expect(retryHref?.replaceAll('&amp;', '&')).toBe(pageHref(session, '/rewards', params));
  });

  if (process.env.REWARDS_BROWSER_TEST === 'true') {
    it.each(['default', 'expanded'])('click reloads the %s history', async (view) => {
      const expanded = view === 'expanded';
      const path = expanded ? pageHref(member(), '/rewards', history) : '/rewards';
      answerRecognition(evaluated, 503);
      const recovered = await clickRetry(path, failure, () => answerRecognition(evaluated));
      const calls = gateway.mock.calls.map(([url]) => String(url));
      expect(calls.filter((url) => url === rewardsUrl + '/recognition')).toHaveLength(1);
      expect(calls).toContain(expanded ? expandedUrl + '&cursor=' + cursor : rewardsUrl);
      if (expanded) expect(recovered).toContain('امتیازهای پیشین');
      expect(recovered).toContain('۱۵ امتیاز');
      expect(recovered).toContain('خبره');
      expect(recovered).toContain('همیار');
      expect(recovered).toContain('پیشگام');
      expect(recovered).not.toContain('تلاش دوباره');
    });
  }
});
