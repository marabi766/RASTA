/** @jest-environment node */
import { createHmac } from 'node:crypto';
import { revalidatePath } from 'next/cache';
import { renderToStaticMarkup } from 'react-dom/server';
import * as credentials from '@/server/credential-fetch';
import { nonStandardSpelling } from '@/test/orthography';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageContext, personalNoticeHref } from '@/server/page-context';
import { webServerEnv } from '@/server/env';
import { replayStamps } from '@/server/replay-stamp';
import { signPayload } from '@/server/signed-payload';
import {
  canReadRewardRules,
  fetchParticipationRules,
  fetchRecognitionRules,
  fetchRewardRules,
  rewardRuleFormScope,
  type RecognitionReview,
} from '@/server/rewards-rules';
import { seal, type WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import RewardsPage from '../page';
import { mintSubmissionId } from '@/server/submission';
import {
  previewRecognitionRule,
  submitOrderRuleEdit,
  submitOrderRuleEditReview,
  submitParticipationPreview,
  submitParticipationReview,
  submitParticipationRule,
  submitRecognitionRule,
  submitRewardRule,
  submitRewardRuleReview,
} from './actions';
import RewardRulesPage from './page';
import { RewardRuleForm } from './RewardRuleForm';

jest.mock('./RewardRuleForm', () => {
  const actual = jest.requireActual<typeof import('./RewardRuleForm')>('./RewardRuleForm');
  return { RewardRuleForm: jest.fn(actual.RewardRuleForm) };
});
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    WEB_ECONOMIC_IDEMPOTENCY_TTL_HOURS: 1,
    WEB_DISPUTE_REPLAY_MARGIN_SECONDS: 60,
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only-reward-rules',
  }),
}));
jest.mock('@/server/credential-fetch', () => ({
  ...jest.requireActual<typeof credentials>('@/server/credential-fetch'),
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

const gateway = jest.mocked(credentials.credentialFetch);
const rulesUrl = 'http://gateway.test:3000/v1/rewards/rules';
const versionsUrl = 'http://gateway.test:3000/v1/rewards/participation-rules';
const recognitionUrl = 'http://gateway.test:3000/v1/rewards/recognition-rules';
const ruleUrls = [versionsUrl, recognitionUrl, rulesUrl];
const grants = jest.fn<Promise<Response>, []>();
const versions = jest.fn<Promise<Response>, []>();
const participationPreview = jest.fn<Promise<Response>, []>();
const recognition = jest.fn<Promise<Response>, []>();
const recognitionPreview = jest.fn<Promise<Response>, []>();
const recognitionWrite = jest.fn<Promise<Response>, []>();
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
  jest.mocked(revalidatePath).mockClear();
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['rewards'] });
  jest.mocked(currentSession).mockReset().mockResolvedValue(member());
  jest.mocked(missingSessionReason).mockReset().mockResolvedValue('NO_SESSION');
  for (const read of [grants, versions, recognition])
    read.mockReset().mockImplementation(async () => Response.json({ items: [] }));
  recognitionWrite.mockReset();
  recognitionPreview.mockReset();
  participationPreview.mockReset();
  gateway.mockReset().mockImplementation(async (url, init) => {
    if (String(url) === rulesUrl) return grants();
    if (String(url) === versionsUrl) return versions();
    if (String(url) === versionsUrl + '/preview' && init.method === 'POST')
      return participationPreview();
    if (String(url) === recognitionUrl + '/preview' && init.method === 'POST')
      return recognitionPreview();
    if (String(url) === recognitionUrl)
      return init.method === 'POST' ? recognitionWrite() : recognition();
    throw new Error('Unexpected rules request');
  });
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
const creationClosed = 'ثبت قاعده برای تکمیل سفارش حتی به‌صورت غیرفعال در دسترس نیست';
const purchasePossible =
  'پس از تأیید تکمیل سفارش خرید، اگر شرایط قاعدهٔ معتبر برقرار باشد، امکان ثبت امتیاز غیرنقدی وجود دارد';
const purchaseBlocked =
  'در حال حاضر برای تکمیل سفارش خرید حتی با وجود قاعدهٔ معتبر امتیازی ثبت نمی‌شود';
const purchaseUnknown = 'امکان دریافت امتیاز از تکمیل سفارش خرید مشخص نیست';
const legacyEnabled = 'اعطای پاداش به روش قدیمی فعال است';
const legacyDisabled = 'اعطای پاداش به روش قدیمی غیرفعال است';
const legacyUnknown = 'وضعیت اعطای پاداش به روش قدیمی مشخص نیست';
const usage = { triggerEvent: 'USAGE_RECORDED', weight: 5, maxPerWindow: null };
const latest = {
  version: 3,
  createdAt: '2026-09-18T21:30:00.000Z',
  windowDays: 30,
  contributions: [usage, { triggerEvent: 'MAINTENANCE_COMPLETED', weight: 12, maxPerWindow: 2 }],
};
const previous = {
  version: 2,
  createdAt: platform.validFrom,
  windowDays: 90,
  contributions: [usage],
};

async function render(params: Record<string, string | string[]> = {}): Promise<string> {
  const html = renderToStaticMarkup(
    await RewardRulesPage({ searchParams: Promise.resolve(params) }),
  );
  expect(nonStandardSpelling(html)).toBeNull();
  return html;
}

describe('reward rule receipt navigation', () => {
  const memberships = {
    org_ids: ['ORG-A', 'ORG-B'],
    org_roles: ['ORG-A:ORGANIZATION_ADMIN', 'ORG-B:ORGANIZATION_ADMIN'],
  };
  const owner = member([], memberships);

  function receipt(): Record<string, string> {
    const href = personalNoticeHref(owner, '/rewards/rules');
    if (!href) throw new Error('Expected a personal reward rule link');
    const query = Object.fromEntries(new URL(href, 'https://portal.test').searchParams);
    expect(query).toEqual({ ctx: pageContext(owner), noticeOwner: expect.any(String) });
    return query;
  }

  it.each([
    ['a scoped receipt', receipt],
    ['ordinary entry', () => ({})],
  ] as const)('reads all three configurations for %s', async (_name, query) => {
    jest.mocked(currentSession).mockResolvedValue(owner);
    const html = await render(query());
    expect(html).toContain('قواعد پاداش و مشارکت');
    expect(html).toContain('با نقش فعلی فقط می‌توانید قواعد را مشاهده کنید');
    expect(html).not.toContain('noticeOwner');
    expect(gateway.mock.calls.map(([url]) => String(url)).sort()).toEqual(ruleUrls);
    for (const [, init] of gateway.mock.calls) {
      expect(init.method).toBe('GET');
      expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-A');
    }
  });

  it.each([
    ['a foreign organization', { ...owner, organizationId: 'ORG-B' }, {}],
    ['a changed actor', member([], { ...memberships, rasta_uid: 'USR-B' }), {}],
    ['a changed subject', { ...owner, subject: 'other-subject' }, {}],
    ['an invalid receipt', owner, { noticeOwner: 'invalid!' }],
    ['an invalid context', owner, { ctx: 'invalid!' }],
  ] as const)('denies %s before any configuration request', async (_name, session, changes) => {
    expect(canReadRewardRules(session)).toBe(true);
    jest.mocked(currentSession).mockResolvedValue(session);
    await expect(render({ ...receipt(), ...changes })).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe('completed-order reward terms', () => {
  const now = '2026-05-01T10:00:00.000Z';
  const order = { ...own, triggerEvent: 'ORDER_COMPLETED', status: 'ACTIVE' };
  const asOf = '2026-06-01T13:30';
  const compareAt = '2026-06-01T13:30:01';
  const comparisonEnd = '2026-06-01T10:00:01.000Z';
  const nextStart = '2026-06-01T10:00:00.001Z';
  const scheduled = { ...order, validFrom: nextStart, validTo: null, points: 15 };
  const noChange = 'طبق این فهرست، تغییر دیگری در اعتبار قواعد تکمیل سفارش پیش‌بینی نمی‌شود';
  const filter = (): Record<string, string> => ({
    trigger: order.triggerEvent,
    ctx: pageContext(member()),
  });
  const effective = (): Record<string, string> => ({ ...filter(), validity: 'EFFECTIVE' });
  const effectiveHref = (): string =>
    `href="/rewards/rules?trigger=ORDER_COMPLETED&amp;validity=EFFECTIVE&amp;ctx=${filter().ctx}"`;

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse(now) });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each(['ORGANIZATION_ADMIN', 'UNION_ADMIN'])(
    'shows valid definitions alongside the grant and purchase restrictions for %s',
    async (role) => {
      jest.mocked(currentSession).mockResolvedValue(member([role]));
      grants.mockResolvedValueOnce(
        Response.json({
          items: [platform, order],
          grantsAvailable: false,
          purchasePostingAvailable: false,
          purchaseTriggerAvailable: false,
          orderRuleCreationAvailable: false,
          reason: 'INTERNAL_REASON',
        }),
      );
      const html = await render();
      expect(html.match(/>معتبر<\/span>/gu)).toHaveLength(2);
      expect(html).toContain('امتیاز تعیین‌شده در قاعده');
      expect(html).toContain('۳۷ امتیاز');
      expect(html).toContain(legacyDisabled);
      expect(html).toContain(purchaseBlocked);
      expect(html).toContain(creationClosed);
      expect(html).toContain('با نقش فعلی فقط می‌توانید قواعد را مشاهده کنید');
      expect(html).not.toMatch(/name="(points|submission|replay)"|INTERNAL_REASON/);
      expect(html.replace(/<[^>]*>/gu, '')).not.toMatch(
        /ORDER_COMPLETED|RESTRICTED|ORGANIZATION_ADMIN|UNION_ADMIN/,
      );
      expect(gateway).toHaveBeenCalledTimes(ruleUrls.length);
      for (const [, init] of gateway.mock.calls)
        expect(init).toMatchObject({ method: 'GET', body: undefined });
    },
  );

  it.each([
    ['eligible', 503, true],
    ['restricted', 503, false],
    ['read-only', 200, true],
  ] as const)(
    'rechecks creation with only scoped reads and retains the purchase preview when %s',
    async (outcome, status, orderRuleCreationAvailable) => {
      const admin = member(['DRIVER'], system);
      jest.mocked(currentSession).mockResolvedValue(admin);
      grants
        .mockResolvedValueOnce(Response.json({ items: [order] }, { status }))
        .mockResolvedValueOnce(
          Response.json({ items: [scheduled, platform], orderRuleCreationAvailable }),
        );

      const view = { ...effective(), asOf, compareAt };
      const failed = await render({ ...view, extra: 'private-input' });
      expect(failed).toContain('امکان ثبت قاعده تأیید نشد');
      expect(failed).not.toMatch(/name="(points|submission|replay)"|private-input/);
      const href = failed.match(
        /<a [^>]*href="([^"]+)"[^>]*>بررسی دوبارهٔ امکان ثبت قاعدهٔ تکمیل سفارش<\/a>/u,
      )?.[1];
      if (!href) throw new Error('Missing rule availability retry link');
      const retry = new URL(href.replaceAll('&amp;', '&'), 'https://portal.test');
      expect(retry.origin + retry.pathname).toBe('https://portal.test/rewards/rules');
      expect([...retry.searchParams]).toEqual(expect.arrayContaining(Object.entries(view)));
      expect(retry.searchParams.size).toBe(Object.keys(view).length);

      if (outcome === 'read-only') jest.mocked(currentSession).mockResolvedValue(member());
      const retried = await render(Object.fromEntries(retry.searchParams));
      expect(retried).toContain('قواعد معتبر پاداش تکمیل سفارش');
      expect(retried).toContain('فقط در زمان دوم معتبر است');
      expect(retried).not.toMatch(/امکان ثبت قاعده تأیید نشد|بررسی دوبارهٔ امکان ثبت/);
      if (outcome === 'eligible') {
        expect(retried).toContain('name="points"');
        expect(retried).toContain('name="submission"');
        expect(retried).toContain('name="replay"');
      } else {
        expect(retried).not.toMatch(/name="(points|submission|replay)"/);
        expect(retried).toContain(outcome === 'restricted' ? creationClosed : 'با نقش فعلی فقط');
      }
      expect(grants).toHaveBeenCalledTimes(2);
      expect(gateway).toHaveBeenCalledTimes(ruleUrls.length * 2);
      for (const [url, init] of gateway.mock.calls) {
        expect(ruleUrls).toContain(String(url));
        expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
        expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-A');
      }
    },
  );

  describe.each([false, true])('orderRuleCreationAvailable=%s', (orderRuleCreationAvailable) => {
    it.each([
      ['POINTS', true, false, true, purchasePossible],
      ['RESERVE/OFF', false, false, true, purchaseBlocked],
      ['legacy only', false, true, true, purchaseBlocked],
      ['no trigger support', false, false, false, purchaseBlocked],
      ['independent trigger support', true, true, false, purchasePossible],
    ] as const)(
      '%s separates purchase posting=%s, legacy grants=%s and trigger support=%s from permission to create',
      async (
        _scenario,
        purchasePostingAvailable,
        grantsAvailable,
        purchaseTriggerAvailable,
        outcome,
      ) => {
        jest.mocked(currentSession).mockResolvedValue(member(['DRIVER'], system));
        grants.mockResolvedValueOnce(
          Response.json({
            items: [order],
            grantsAvailable,
            purchasePostingAvailable,
            purchaseTriggerAvailable,
            orderRuleCreationAvailable,
          }),
        );
        const html = await render();
        expect(html).toContain(outcome);
        expect(html).not.toContain(
          outcome === purchasePossible ? purchaseBlocked : purchasePossible,
        );
        expect(html).not.toContain(purchaseUnknown);
        expect(html).toContain(grantsAvailable ? legacyEnabled : legacyDisabled);
        expect(html).not.toContain('اعطای پاداش در نمایهٔ استانی');
        expect(html).toContain(
          purchaseTriggerAvailable
            ? 'تکمیل سفارش پشتیبانی می‌کنند'
            : 'تکمیل سفارش پشتیبانی نمی‌کنند',
        );
        expect(html.includes('name="points"')).toBe(orderRuleCreationAvailable);
        expect(html.includes(creationClosed)).toBe(!orderRuleCreationAvailable);
        expect(gateway).toHaveBeenCalledTimes(ruleUrls.length);
      },
    );
  });

  it.each([
    [undefined, undefined, undefined, purchaseUnknown],
    [undefined, false, true, purchaseUnknown],
    [undefined, true, true, purchaseUnknown],
    [undefined, true, false, purchaseUnknown],
    [undefined, true, undefined, purchaseUnknown],
    [undefined, undefined, true, purchaseUnknown],
    ['true', true, true, purchaseUnknown],
    ['false', false, true, purchaseUnknown],
    [1, true, true, purchaseUnknown],
    [null, false, false, purchaseUnknown],
    [{ reason: 'PRIVATE_REASON' }, true, true, purchaseUnknown],
    [true, undefined, undefined, purchasePossible],
    [true, 'true', 'false', purchasePossible],
    [false, null, false, purchaseBlocked],
    [false, false, ['true'], purchaseBlocked],
    [false, 1, { reason: 'PRIVATE_REASON' }, purchaseBlocked],
  ] as const)(
    'decodes missing or malformed flags independently and keeps valid rules (case %#)',
    async (purchasePostingAvailable, grantsAvailable, purchaseTriggerAvailable, outcome) => {
      jest.mocked(currentSession).mockResolvedValue(member(['DRIVER'], system));
      grants.mockResolvedValueOnce(
        Response.json({
          items: [order],
          grantsAvailable,
          purchasePostingAvailable,
          purchaseTriggerAvailable,
          orderRuleCreationAvailable: true,
        }),
      );
      const html = await render();
      expect(html).toContain('۳۷ امتیاز');
      expect(html).toContain('name="points"');
      expect(
        [purchasePossible, purchaseBlocked, purchaseUnknown].filter((label) =>
          html.includes(label),
        ),
      ).toEqual([outcome]);
      expect(html).not.toContain('PRIVATE_REASON');
      expect(html.includes(legacyUnknown)).toBe(typeof grantsAvailable !== 'boolean');
      expect(html.includes('پشتیبانی از رویداد تکمیل سفارش در قواعد پاداش مشخص نیست')).toBe(
        typeof purchaseTriggerAvailable !== 'boolean',
      );
    },
  );

  it('compares adjacent and overlapping windows in one scoped read without granting or summing points', async () => {
    const items = [
      { ...order, validFrom: order.validTo, validTo: comparisonEnd },
      {
        ...scheduled,
        organizationId: null,
        validFrom: comparisonEnd,
        periodType: null,
        periodCap: null,
      },
      { ...order, validTo: null, points: 12, periodType: 'DAY', periodCap: 60 },
      {
        ...order,
        validTo: null,
        points: 12,
        periodType: 'MONTH',
        periodCap: 700,
        condition: { note: 'private-text' },
        creditPerPointMinor: '980007',
      },
      { ...scheduled, validTo: comparisonEnd, points: 81 },
      { ...scheduled, status: 'INACTIVE', points: 82 },
      { ...platform, points: 83 },
      { ...order, points: 84 },
    ];
    grants.mockResolvedValueOnce(
      Response.json({
        items,
        grantsAvailable: false,
        purchasePostingAvailable: false,
        purchaseTriggerAvailable: true,
      }),
    );
    const html = await render({ ...effective(), asOf, compareAt });
    expect(html).toContain('name="compareAt"');
    expect(html).toContain(`value="${compareAt}"`);
    expect(html).toContain(`زمان اول <time dir="ltr" dateTime="${order.validTo}"`);
    expect(html).toContain(`زمان دوم <time dir="ltr" dateTime="${comparisonEnd}"`);
    expect(html).toContain(
      '۱ قاعده وارد فهرست قواعد معتبر شده، ۱ قاعده از آن خارج شده و ۲ قاعده در هر دو زمان معتبر است',
    );
    const rows = html
      .match(/<li\b[^>]*>.*?<\/li>/gsu)
      ?.filter((row) => row.includes('امتیاز تعیین‌شده'));
    expect(rows).toHaveLength(4);
    expect(rows?.[0]).toMatch(
      /ویژهٔ این سازمان.*فقط در زمان اول معتبر است.*۳۷ امتیاز.*هفتگی ۵۰۰ امتیاز/su,
    );
    expect(rows?.[1]).toMatch(/سراسری.*فقط در زمان دوم معتبر است.*۱۵ امتیاز.*بدون سقف دوره‌ای/su);
    expect(rows?.[2]).toMatch(/در هر دو زمان معتبر است.*۱۲ امتیاز.*روزانه ۶۰ امتیاز/su);
    expect(rows?.[3]).toMatch(/در هر دو زمان معتبر است.*۱۲ امتیاز.*ماهانه ۷۰۰ امتیاز/su);
    expect(html).toContain(purchaseBlocked);
    expect(html).toContain('دریافت امتیاز را تضمین نمی‌کند');
    expect(html).toContain('امتیازی ثبت نمی‌کند');
    expect(html).not.toMatch(
      /تغییر بعدی|تغییر دیگری|private-|980007|۹۸۰۰۰۷|ریال|پرداخت|۸[۱۲۳۴] امتیاز/,
    );
    expect(html).toContain(
      `href="/rewards/rules?trigger=ORDER_COMPLETED&amp;asOf=2026-06-01T13%3A30&amp;compareAt=2026-06-01T13%3A30%3A01&amp;ctx=${filter().ctx}"`,
    );
    expect(gateway.mock.calls.map(([url]) => String(url)).sort()).toEqual(ruleUrls);
    for (const [, init] of gateway.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-A');
    }
  });

  it('compares in selection order and keeps both instants across filters', async () => {
    grants.mockResolvedValueOnce(Response.json({ items: [scheduled, order] }));
    const html = await render({ ...filter(), asOf: compareAt, compareAt: asOf });
    expect(html).toMatch(/فقط در زمان اول معتبر است.*۱۵ امتیاز/su);
    expect(html).toMatch(/در هیچ‌یک از دو زمان معتبر نیست.*۳۷ امتیاز/su);
    expect(html).toContain(
      `href="/rewards/rules?trigger=ORDER_COMPLETED&amp;validity=EFFECTIVE&amp;asOf=2026-06-01T13%3A30%3A01&amp;compareAt=2026-06-01T13%3A30&amp;ctx=${filter().ctx}"`,
    );
  });

  it('reports an empty comparison when a rule is effective only between the two instants', async () => {
    grants.mockResolvedValueOnce(
      Response.json({ items: [{ ...scheduled, validTo: comparisonEnd }] }),
    );
    const html = await render({ ...effective(), asOf, compareAt });
    expect(html).toContain('در هیچ‌یک از دو زمان قاعدهٔ معتبری برای تکمیل سفارش وجود ندارد');
    expect(html).not.toMatch(/۱۵ امتیاز|تغییر بعدی|تغییر دیگری/);
  });

  it('counts an inclusive start once when both instants coincide at an expiry', async () => {
    const starting = { ...scheduled, validFrom: order.validTo };
    grants.mockResolvedValueOnce(Response.json({ items: [order, starting] }));
    const html = await render({ ...effective(), asOf, compareAt: asOf });
    expect(html).toContain(
      '۰ قاعده وارد فهرست قواعد معتبر شده، ۰ قاعده از آن خارج شده و ۱ قاعده در هر دو زمان معتبر است',
    );
    expect(html).toMatch(/در هر دو زمان معتبر است.*۱۵ امتیاز/su);
    expect(html).not.toContain('۳۷ امتیاز');
  });

  it.each<Record<string, string | string[]>>([
    { compareAt },
    { asOf: '2026-02-29T13:30', compareAt },
    { asOf, compareAt: '2026-02-29T13:30' },
    { asOf, compareAt: '2021-03-22T00:10' },
    { asOf, compareAt: 'private-input' },
    { asOf, compareAt: [compareAt, compareAt] },
  ])(
    'rejects invalid or incomplete comparisons without falling back to one instant (#$#)',
    async (times) => {
      grants.mockResolvedValueOnce(Response.json({ items: [order, scheduled] }));
      const html = await render({ ...effective(), ...times });
      expect(html).toContain('تاریخ و ساعت معتبر وارد کنید');
      expect(html).not.toMatch(
        /private-input|۳۷ امتیاز|۱۵ امتیاز|هیچ‌یک|پیش‌نمایش اعتبار|وضعیت اعتبار|قاعده وارد|compareAt=|asOf=|تغییر بعدی|تغییر دیگری/,
      );
    },
  );

  it('rejects a foreign rule before comparing and preserves the scoped retry', async () => {
    grants.mockResolvedValueOnce(
      Response.json({ items: [scheduled, { ...order, organizationId: 'ORG-B' }] }),
    );
    const html = await render({ ...effective(), asOf, compareAt });
    expect(html).toContain('دریافت قواعد پاداش ممکن نشد');
    expect(html).toContain(
      `href="/rewards/rules?trigger=ORDER_COMPLETED&amp;validity=EFFECTIVE&amp;asOf=2026-06-01T13%3A30&amp;compareAt=2026-06-01T13%3A30%3A01&amp;ctx=${filter().ctx}"`,
    );
    expect(html).not.toMatch(/ORG-B|۳۷ امتیاز|۱۵ امتیاز|هیچ‌یک|قاعده وارد/);
  });

  it('previews both scopes at the Tehran start instant using only rule reads', async () => {
    const items = [
      platform,
      order,
      scheduled,
      { ...order, status: 'INACTIVE', validTo: null },
      { ...platform, triggerEvent: order.triggerEvent, validFrom: order.validTo, points: 11 },
      {
        ...order,
        validTo: nextStart,
        points: 12,
        condition: { note: 'private-text' },
        creditPerPointMinor: '980007',
      },
    ];
    grants.mockResolvedValueOnce(Response.json({ items }));
    const html = await render({ ...effective(), asOf, compareAt: '' });
    const form = html.match(/<form[^>]*action="\/rewards\/rules"[^>]*>.*?<\/form>/su)?.[0];
    expect(form).toContain('method="get"');
    expect(form?.match(/name="ctx"/g)).toHaveLength(1);
    expect(form).toContain(`type="hidden" name="ctx" value="${filter().ctx}"`);
    expect(form).toContain('name="trigger" value="ORDER_COMPLETED"');
    expect(form).toContain('name="validity" value="EFFECTIVE"');
    expect(form).toContain('name="asOf"');
    expect(form).toContain(`value="${asOf}"`);
    expect(form).toContain(`href="/rewards/rules?trigger=ORDER_COMPLETED&amp;ctx=${filter().ctx}"`);
    expect(html).toContain(`پیش‌نمایش اعتبار در <time dir="ltr" dateTime="${order.validTo}"`);
    expect(html).toContain('۱۴۰۵/۰۳/۱۱ ۱۳:۳۰:۰۰.۰۰۱');
    expect(html).toContain(`تغییر بعدی در <time dir="ltr" dateTime="${nextStart}"`);
    expect(html).toContain('اعتبار ۱ قاعده آغاز می‌شود و اعتبار ۱ قاعده پایان می‌یابد');
    expect(html).toContain('در آن لحظه ۱ قاعدهٔ سراسری و ۱ قاعدهٔ ویژهٔ این سازمان معتبر است');
    expect(html).toContain('۱ قاعدهٔ سراسری و ۱ قاعدهٔ ویژهٔ این سازمان');
    expect(html).toContain('هم‌پوشانی دارند');
    expect(html).toContain('دریافت امتیاز را تضمین نمی‌کند');
    expect(html.match(/(?<=<dd>)[۰-۹]+ امتیاز/gu)).toEqual(['۱۱ امتیاز', '۱۲ امتیاز']);
    expect(html).not.toMatch(/private-|980007|۹۸۰۰۰۷|ریال|پرداخت/);
    expect(html).toContain(
      `href="/rewards/rules?trigger=ORDER_COMPLETED&amp;asOf=2026-06-01T13%3A30&amp;ctx=${filter().ctx}"`,
    );
    expect(gateway.mock.calls.map(([url]) => String(url)).sort()).toEqual(ruleUrls);
    for (const [, init] of gateway.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-A');
    }
  });

  it('shows the gap at the exclusive end and retains the time when inspecting all order rules', async () => {
    grants.mockImplementation(async () => Response.json({ items: [order, scheduled, platform] }));
    const gap = 'در زمان انتخابی هیچ قاعده‌ای برای تکمیل سفارش معتبر نیست';
    const html = await render({ ...effective(), asOf });
    expect(html).toContain(gap);
    expect(html).toContain(`تغییر بعدی در <time dir="ltr" dateTime="${nextStart}"`);
    expect(html).toContain(
      'اعتبار ۱ قاعده آغاز می‌شود. در آن لحظه ۰ قاعدهٔ سراسری و ۱ قاعدهٔ ویژهٔ این سازمان معتبر است',
    );
    expect(html).not.toMatch(/۳۷ امتیاز|۱۵ امتیاز|هم‌پوشانی/);
    const all = await render({ ...filter(), asOf });
    expect(all).toContain(gap);
    expect(all).toContain(`تغییر بعدی در <time dir="ltr" dateTime="${nextStart}"`);
    expect(all.match(/(?:معتبر|زمان‌بندی‌شده|منقضی|غیرفعال)(?=<\/span>)/gu)).toEqual([
      'منقضی',
      'زمان‌بندی‌شده',
    ]);
    expect(all).toContain(
      `href="/rewards/rules?trigger=ORDER_COMPLETED&amp;validity=EFFECTIVE&amp;asOf=2026-06-01T13%3A30&amp;ctx=${filter().ctx}"`,
    );
    const later = await render({ ...effective(), asOf: asOf + ':01' });
    expect(later).toContain('۱۴۰۵/۰۳/۱۱ ۱۳:۳۰:۰۱');
    expect(later).toContain('۰ قاعدهٔ سراسری و ۱ قاعدهٔ ویژهٔ این سازمان');
    expect(later).toContain('۱۵ امتیاز');
    expect(later).toContain(noChange);
    expect(later).not.toMatch(/۳۷ امتیاز|هم‌پوشانی/);
  });

  it('groups simultaneous starts and expiries across scopes without enabling writes', async () => {
    const admin = member(['DRIVER'], system);
    jest.mocked(currentSession).mockResolvedValue(admin);
    const boundary = '2026-06-01T10:00:02.500Z';
    const ending = { ...order, validTo: boundary };
    const starting = { ...scheduled, organizationId: null, validFrom: boundary };
    const items = [
      { ...scheduled, validFrom: '2026-06-01T10:00:03.000Z' },
      ending,
      { ...starting, points: 16 },
      { ...platform, validTo: nextStart },
      { ...scheduled, status: 'INACTIVE' },
      { ...ending, organizationId: null, points: 13 },
      starting,
      { ...order, validTo: null, points: 12 },
    ];
    grants.mockResolvedValueOnce(
      Response.json({
        items,
        grantsAvailable: false,
        purchaseTriggerAvailable: true,
        orderRuleCreationAvailable: false,
      }),
    );
    const html = await render({ ...effective(), ctx: pageContext(admin), asOf });
    expect(html).toContain(`تغییر بعدی در <time dir="ltr" dateTime="${boundary}"`);
    expect(html).toContain('۱۴۰۵/۰۳/۱۱ ۱۳:۳۰:۰۲.۵۰۰');
    expect(html).toContain('اعتبار ۲ قاعده آغاز می‌شود و اعتبار ۲ قاعده پایان می‌یابد');
    expect(html).toContain('در آن لحظه ۲ قاعدهٔ سراسری و ۱ قاعدهٔ ویژهٔ این سازمان معتبر است');
    expect(html).toContain(creationClosed);
    expect(html).toContain(legacyDisabled);
    expect(html).not.toContain('با نقش فعلی');
    expect(html).not.toMatch(/name="(points|submission|replay)"|۱۵ امتیاز|۱۶ امتیاز/);
    expect(gateway).toHaveBeenCalledTimes(ruleUrls.length);
    for (const [, init] of gateway.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', body: undefined });
      expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-A');
    }
  });

  it('shows a coverage gap at the next expiry even when a later rule is scheduled', async () => {
    grants.mockResolvedValueOnce(Response.json({ items: [scheduled, order] }));
    const html = await render(effective());
    expect(html).toContain(`تغییر بعدی در <time dir="ltr" dateTime="${order.validTo}"`);
    expect(html).toContain(
      'اعتبار ۱ قاعده پایان می‌یابد. در آن لحظه هیچ‌یک از قواعد قابل مشاهدهٔ تکمیل سفارش معتبر نیست',
    );
    expect(html).not.toMatch(/آغاز می‌شود|۱۵ امتیاز/);
  });

  it('ignores inactive boundaries and other triggers when no further change is scheduled', async () => {
    const items = [
      { ...order, validTo: null },
      { ...order, status: 'INACTIVE', validTo: nextStart },
      { ...scheduled, status: 'INACTIVE' },
      { ...platform, validFrom: nextStart },
      order,
    ];
    grants.mockResolvedValueOnce(Response.json({ items }));
    const html = await render({ ...effective(), asOf });
    expect(html).toContain(noChange);
    expect(html).not.toMatch(/تغییر بعدی|۱۳:۳۰:۰۰\.۰۰۱/);
  });

  it.each([
    { invalid: 'private-input' },
    { invalid: '2026-02-29T13:30' },
    { invalid: '2026-06-01T13:60' },
    { invalid: '2021-03-22T00:10' },
    { invalid: [asOf, asOf] },
  ])(
    'rejects invalid or repeated preview times without showing a current result (#$#)',
    async ({ invalid }) => {
      grants.mockResolvedValueOnce(Response.json({ items: [order] }));
      const html = await render({ ...effective(), asOf: invalid });
      expect(html).toContain('تاریخ و ساعت معتبر وارد کنید');
      expect(html).not.toMatch(
        /private-input|۳۷ امتیاز|هیچ قاعده‌ای|پیش‌نمایش اعتبار|asOf=|تغییر بعدی|تغییر دیگری/,
      );
    },
  );

  it('keeps the preview on retry without reporting a gap for a rejected response', async () => {
    grants.mockResolvedValueOnce(
      Response.json({
        items: [order, { ...own, organizationId: 'ORG-B' }],
        grantsAvailable: true,
        purchasePostingAvailable: true,
        purchaseTriggerAvailable: true,
      }),
    );
    const html = await render({ ...effective(), asOf });
    expect(html).toContain('دریافت قواعد پاداش ممکن نشد');
    expect(html).not.toContain(purchasePossible);
    expect(html).not.toContain(legacyEnabled);
    expect(html).toContain(
      `href="/rewards/rules?trigger=ORDER_COMPLETED&amp;validity=EFFECTIVE&amp;asOf=2026-06-01T13%3A30&amp;ctx=${filter().ctx}"`,
    );
    expect(html).not.toMatch(/هیچ قاعده‌ای|۳۷ امتیاز|هم‌پوشانی|تغییر بعدی|تغییر دیگری/);
  });

  it.each([
    ['inclusive start', { validFrom: now }, 'معتبر'],
    ['exclusive end', { validTo: now }, 'منقضی'],
    ['before start', { validFrom: '2026-05-01T10:00:00.001Z' }, 'زمان‌بندی‌شده'],
    ['before end', { validTo: '2026-05-01T10:00:00.001Z' }, 'معتبر'],
    ['open end', { validTo: null }, 'معتبر'],
    ['inactive in window', { status: 'INACTIVE' }, 'غیرفعال'],
    ['inactive past end', { status: 'INACTIVE', validTo: now }, 'غیرفعال'],
  ] as const)(
    'shows %s alongside the cap without guaranteeing a grant',
    async (_, patch, label) => {
      grants.mockResolvedValueOnce(
        Response.json({ items: [platform, own, { ...order, ...patch }] }),
      );
      versions.mockResolvedValueOnce(Response.json({ items: [previous] }));
      const [terms, participation] = (await render(filter())).split(
        'aria-labelledby="participation-rules"',
      );
      expect(terms).toContain('قواعد پاداش تکمیل سفارش');
      expect(terms).toContain('نمایش همهٔ قواعد پاداش');
      expect(terms).toContain('دریافت امتیاز را تضمین نمی‌کند');
      expect(terms).toContain('۳۷ امتیاز');
      expect(terms).toContain('هفتگی ۵۰۰ امتیاز');
      expect(terms).not.toMatch(/ثبت کارکرد|تکمیل تعمیر|بدون سقف دوره‌ای/);
      expect(terms?.match(/(?:معتبر|زمان‌بندی‌شده|منقضی|غیرفعال)(?=<\/span>)/gu)).toEqual([label]);
      expect(participation).toContain('ثبت کارکرد');
    },
  );

  it('filters at one instant and restores all order rules before resetting the trigger', async () => {
    const justAfter = '2026-05-01T10:00:00.001Z';
    const items = [
      platform,
      { ...order, validFrom: now, points: 11 },
      { ...order, validTo: justAfter, points: 12 },
      { ...order, organizationId: null, validTo: null, points: 13 },
      { ...order, validFrom: justAfter, points: 14 },
      { ...order, status: 'INACTIVE', points: 15 },
      { ...order, validTo: now, points: 16 },
      { ...order, validTo: '2026-04-30T10:00:00.000Z', points: 17 },
    ];
    grants.mockImplementation(async () => Response.json({ items }));
    versions.mockResolvedValueOnce(Response.json({ items: [previous] }));
    const pointsPerEvent = /(?<=<dd>)[۰-۹]+ امتیاز/gu;
    const [terms, participation] = (await render(effective())).split(
      'aria-labelledby="participation-rules"',
    );
    expect(terms).toContain('قواعد معتبر پاداش تکمیل سفارش');
    expect(terms?.match(pointsPerEvent)).toEqual(['۱۱ امتیاز', '۱۲ امتیاز', '۱۳ امتیاز']);
    expect(terms).not.toMatch(/ثبت کارکرد|زمان‌بندی‌شده|منقضی|غیرفعال/);
    expect(participation).toContain('ثبت کارکرد');
    expect(terms).toContain('نمایش همهٔ قواعد تکمیل سفارش');
    expect(terms).toContain(
      `href="/rewards/rules?trigger=ORDER_COMPLETED&amp;ctx=${filter().ctx}"`,
    );
    const restored = await render(filter());
    expect(restored).toContain(effectiveHref());
    expect(restored).toContain('فقط قواعد معتبر در این لحظه');
    expect(restored.match(pointsPerEvent)).toHaveLength(items.length - 1);
    expect(restored).not.toContain('ثبت کارکرد');
    expect(restored).toContain('href="/rewards/rules"');
    const all = await render();
    expect(all.match(pointsPerEvent)).toHaveLength(items.length);
    expect(all).toContain('ثبت کارکرد');
  });

  it('offers the complete order list when no purchase rule is effective', async () => {
    grants.mockResolvedValueOnce(Response.json({ items: [platform, { ...order, validTo: now }] }));
    const html = await render(effective());
    expect(html).toContain('اکنون هیچ قاعده‌ای برای تکمیل سفارش معتبر نیست');
    expect(html).toContain(`href="/rewards/rules?trigger=ORDER_COMPLETED&amp;ctx=${filter().ctx}"`);
    expect(html).not.toMatch(/۳۷ امتیاز|تلاش دوباره/);
  });

  it('keeps both filters on each retry and rejects foreign rows before filtering', async () => {
    grants.mockResolvedValueOnce(
      Response.json({ items: [order, { ...order, status: 'INACTIVE', organizationId: 'ORG-B' }] }),
    );
    versions.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const html = await render({ ...effective(), extra: 'private-text' });
    expect(html).toContain('دریافت قواعد پاداش ممکن نشد');
    expect(html).toContain('دریافت قواعد مشارکت ممکن نشد');
    expect(html.split(effectiveHref())).toHaveLength(3);
    expect(html).not.toMatch(/۳۷ امتیاز|private-text|معتبر نیست/);
  });

  it('links to the scoped filter and offers a reset when no order rule matches', async () => {
    grants.mockImplementation(async () => Response.json({ items: [platform, own] }));
    const all = await render();
    expect(all).toContain(`href="/rewards/rules?trigger=ORDER_COMPLETED&amp;ctx=${filter().ctx}"`);
    const empty = await render(filter());
    expect(empty).toContain('در این فهرست قاعده‌ای برای تکمیل سفارش وجود ندارد');
    expect(empty).toContain('href="/rewards/rules"');
    expect(empty).toContain('نمایش همهٔ قواعد پاداش');
    expect(empty).not.toMatch(/۳۷ امتیاز|هفتگی|تلاش دوباره/);
  });

  it('keeps global order rules and rejects a foreign row even if it would be filtered out', async () => {
    const globalOrder = { ...platform, triggerEvent: order.triggerEvent };
    grants
      .mockResolvedValueOnce(Response.json({ items: [globalOrder, order] }))
      .mockResolvedValueOnce(
        Response.json({ items: [order, { ...own, organizationId: 'ORG-B' }] }),
      );
    const visible = await render(filter());
    expect(visible).toContain('بدون سقف دوره‌ای');
    expect(visible).toContain('هفتگی ۵۰۰ امتیاز');
    const rejected = await render(filter());
    expect(rejected).toContain('دریافت قواعد پاداش ممکن نشد');
    expect(rejected).toContain(
      `href="/rewards/rules?trigger=ORDER_COMPLETED&amp;ctx=${filter().ctx}"`,
    );
    expect(rejected).not.toMatch(/۳۷ امتیاز|هفتگی|قاعده‌ای برای تکمیل سفارش وجود ندارد/);
  });

  it('drops the preview for missing, stale, malformed or repeated context in the new scope', async () => {
    const switched = {
      ...member([], {
        org_ids: ['ORG-A', 'ORG-B'],
        org_roles: ['ORG-A:ORGANIZATION_ADMIN', 'ORG-B:UNION_ADMIN'],
      }),
      organizationId: 'ORG-B',
    };
    jest.mocked(currentSession).mockResolvedValue(switched);
    const ctx = pageContext(switched);
    const selection = { trigger: order.triggerEvent, validity: 'EFFECTIVE', asOf, compareAt };
    for (const query of [
      selection,
      { ...effective(), asOf },
      { ...effective(), asOf, compareAt },
      { ...selection, ctx: 'invalid!' },
      { ...selection, ctx: [ctx, ctx] },
    ]) {
      grants.mockResolvedValueOnce(Response.json({ items: [{ ...own, organizationId: 'ORG-B' }] }));
      const html = await render(query);
      expect(html).toContain('تکمیل تعمیر و نگهداری');
      expect(html).not.toContain(filter().ctx);
      expect(html).not.toMatch(/validity=|asOf|compareAt|پیش‌نمایش اعتبار|تغییر بعدی|تغییر دیگری/);
      expect(html).toContain(`href="/rewards/rules?trigger=ORDER_COMPLETED&amp;ctx=${ctx}"`);
      expect(html).toContain(`وضعیت اعتبار در <time dir="ltr" dateTime="${now}"`);
      expect(gateway).toHaveBeenCalledTimes(ruleUrls.length);
      for (const [, init] of gateway.mock.calls)
        expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-B');
      gateway.mockClear();
    }
  });
});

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
  grants.mockImplementation(async () => Response.json({ items }));
  const html = await render();
  expect(gateway.mock.calls.map(([url]) => String(url)).sort()).toEqual(ruleUrls);
  for (const [, init] of gateway.mock.calls) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
  }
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

it('shows only scoring configuration in descending order, separately from grant points', async () => {
  const items = [
    {
      ...latest,
      id: 'private-id',
      createdBy: 'private-person',
      label: 'private-note',
      recentFacts: [{ sourceReference: 'private-activity' }],
      contributions: latest.contributions.map((term) => ({ ...term, facts: 98765 })),
    },
    previous,
  ];
  versions.mockImplementation(async () => Response.json({ items }));
  grants.mockResolvedValueOnce(Response.json({ items: [own] }));
  const html = await render();
  const [grantSection, scoring] = html.split('aria-labelledby="participation-rules"');
  expect(grantSection).toContain('۳۷ امتیاز');
  expect(grantSection).not.toContain('نسخهٔ ۳');
  expect(scoring).toMatch(/نسخهٔ ۳.*جاری.*بازهٔ ۳۰ روزه.*نسخهٔ ۲.*پیشین.*بازهٔ ۹۰ روزه/u);
  expect(scoring).toContain('قابل خرج کردن نیست');
  expect(scoring).toContain('۱۴۰۵/۰۶/۲۸ ۰۱:۰۰');
  expect(scoring).toMatch(/ثبت کارکرد.*وزن هر رویداد ۵.*بدون سقف تعداد/u);
  expect(scoring).toMatch(/تکمیل تعمیر و نگهداری.*وزن هر رویداد ۱۲.*حداکثر ۲ رویداد در هر بازه/u);
  expect(scoring).not.toMatch(/۳۷ امتیاز|private-|98765|۹۸۷۶۵/u);
  expect(await fetchParticipationRules(member(['DRIVER'], system))).toEqual({
    kind: 'OK',
    data: { items: [latest, previous] },
  });
});

it.each([
  [previous, latest],
  [latest, latest],
  [latest, { ...previous, version: 0 }],
  [latest, { ...previous, createdAt: 'invalid' }],
  [latest, { ...previous, windowDays: 367 }],
  [latest, { ...previous, userId: 'USR-X' }],
  [latest, { ...previous, contributions: [] }],
  [latest, { ...previous, contributions: [usage, usage] }],
  [latest, { ...previous, contributions: [{ ...usage, triggerEvent: 'ORDER_COMPLETED' }] }],
  [latest, { ...previous, contributions: [{ ...usage, weight: 0 }] }],
  [latest, { ...previous, contributions: [{ ...usage, maxPerWindow: 100001 }] }],
  [latest, { ...previous, contributions: [{ ...usage, organizationId: 'ORG-B' }] }],
])('rejects the entire inconsistent scoring history %#', async (first, second) => {
  versions.mockResolvedValueOnce(Response.json({ items: [first, second] }));
  const html = await render();
  expect(html).toContain('دریافت قواعد مشارکت ممکن نشد');
  expect(html).not.toMatch(/نسخهٔ|وزن هر رویداد/u);
});

describe('level and badge rules', () => {
  const firstLevel = { rank: 1, name: 'آغاز', threshold: 0 };
  const badge = { code: 'PRIVATE_CODE', name: 'همراه', threshold: 42 };
  const current = {
    version: 4,
    createdAt: latest.createdAt,
    basis: 'PARTICIPATION_SCORE',
    levels: [firstLevel, { rank: 2, name: 'پیشرو', threshold: 90 }],
    badges: [badge],
  };
  const older = {
    version: 3,
    createdAt: previous.createdAt,
    basis: 'REWARD_POINTS_CUMULATIVE',
    levels: [{ rank: 1, name: 'فعال', threshold: 80 }],
    badges: [{ code: 'OLDER', name: 'همکار', threshold: 75 }],
  };
  const error = 'دریافت قواعد سطح و نشان‌ها ممکن نشد';
  const empty = 'برای سطح و نشان‌ها قاعده‌ای تعریف نشده است';

  it('marks only the newest version current and keeps each threshold with its basis', async () => {
    const items = [
      {
        ...current,
        id: 'private-id',
        createdBy: 'private-author',
        label: 'private-note',
        badges: [{ ...badge, member: 'private-person' }],
        creditPerPointMinor: '980007',
      },
      older,
    ];
    recognition.mockImplementation(async () => Response.json({ items }));
    grants.mockResolvedValueOnce(
      Response.json({ items: [{ ...own, triggerEvent: 'ORDER_COMPLETED' }] }),
    );
    const html = await render({ trigger: 'ORDER_COMPLETED', ctx: pageContext(member()) });
    const [purchase, section] = html.split('aria-labelledby="recognition-rules"');
    expect(purchase).toContain('۳۷ امتیاز');
    expect(section).toMatch(/نسخهٔ ۴.*جاری.*شاخص مشارکت.*۱۴۰۵\/۰۶\/۲۸ ۰۱:۰۰/u);
    expect(section).toMatch(/آغاز.*حد نصاب ۰.*پیشرو.*حد نصاب ۹۰.*همراه.*حد نصاب ۴۲.*نسخهٔ ۳/u);
    expect(section).toMatch(
      /نسخهٔ ۳.*پیشین.*مجموع امتیازهای پاداش.*فعال.*حد نصاب ۸۰.*همکار.*حد نصاب ۷۵/u,
    );
    expect(section?.match(/جاری/gu)).toHaveLength(1);
    expect(section).not.toMatch(/<form|private-|PRIVATE_CODE|980007|۹۸۰۰۰۷/u);
    const result = await fetchRecognitionRules(member(['UNION_ADMIN']));
    expect(result.kind).toBe('OK');
    expect(JSON.stringify(result)).not.toMatch(/private-|PRIVATE_CODE|980007/u);
  });

  it('keeps purchase rules visible during an outage and distinguishes empty history', async () => {
    expect(await render()).toContain(empty);
    recognition.mockResolvedValueOnce(Response.json({ items: [current] }, { status: 503 }));
    grants.mockResolvedValueOnce(
      Response.json({ items: [{ ...own, triggerEvent: 'ORDER_COMPLETED' }] }),
    );
    const html = await render({ trigger: 'ORDER_COMPLETED', ctx: pageContext(member()) });
    expect(html).toContain('۳۷ امتیاز');
    expect(html).toContain(error);
    expect(html).toContain('تلاش دوباره');
    expect(html).not.toContain(empty);
    expect(html).not.toContain('پیشرو');
  });

  it.each([
    { version: 5 },
    { version: current.version },
    { organizationId: 'ORG-B' },
    { basis: 'UNKNOWN' },
    { levels: [], badges: [] },
    { levels: [{ ...firstLevel, rank: 2 }] },
    { levels: [firstLevel, { rank: 2, name: 'دوم', threshold: 0 }] },
    { badges: [badge, badge] },
    { badges: [{ ...badge, threshold: -1 }] },
    { badges: [{ ...badge, userId: 'private-user' }] },
  ])('withholds the whole history for an inconsistent version %#', async (patch) => {
    recognition.mockResolvedValueOnce(Response.json({ items: [current, { ...older, ...patch }] }));
    const html = await render();
    expect(html).toContain(error);
    expect(html).not.toMatch(/پیشرو|همکار|private-user|نسخهٔ/u);
  });
});

it('shows daily caps and Tehran dates with UTC timestamps across midnight', async () => {
  const validFrom = '2026-09-18T21:30:00.000Z';
  grants.mockResolvedValue(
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
  grants
    .mockResolvedValueOnce(Response.json({ items: [own] }))
    .mockResolvedValueOnce(Response.json({ items: [switched, platform, own] }))
    .mockResolvedValueOnce(Response.json({ items: [switched] }));
  versions
    .mockResolvedValueOnce(Response.json({ items: [previous] }))
    .mockResolvedValueOnce(Response.json({ items: [{ ...previous, organizationId: 'ORG-A' }] }))
    .mockResolvedValueOnce(Response.json({ items: [latest] }));
  const first = await render();
  expect(first).toContain('هفتگی');
  expect(first).toContain('نسخهٔ ۲');
  jest.mocked(currentSession).mockResolvedValue({ ...session, organizationId: 'ORG-B' });
  const mixed = await render();
  expect(mixed).toContain('دریافت قواعد پاداش ممکن نشد');
  expect(mixed).toContain('دریافت قواعد مشارکت ممکن نشد');
  expect(mixed).not.toContain('نسخهٔ ۲');
  expect(mixed).not.toMatch(/ثبت کارکرد|تکمیل سفارش|تکمیل تعمیر|۳۷ امتیاز/);
  const current = await render();
  expect(current).toContain('تکمیل سفارش');
  expect(current).toContain('ماهانه');
  expect(current).not.toContain('هفتگی');
  expect(current).toContain('نسخهٔ ۳');
  expect(current).not.toContain('نسخهٔ ۲');
  for (const endpoint of ruleUrls)
    expect(
      gateway.mock.calls
        .filter(([url]) => String(url) === endpoint)
        .map(([, init]) => new Headers(init.headers).get('x-organization-id')),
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
  expect(await fetchRewardRules(session)).toEqual({ kind: 'FORBIDDEN' });
  expect(await fetchParticipationRules(session)).toEqual({ kind: 'FORBIDDEN' });
  expect(await fetchRecognitionRules(session)).toEqual({ kind: 'FORBIDDEN' });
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
    await expect(page({ searchParams: Promise.resolve({}) })).rejects.toThrow('not found');
    expect(session).not.toHaveBeenCalled();
    expect(await reader.fetchRewardRules(member())).toEqual({ kind: 'FORBIDDEN' });
    expect(await reader.fetchParticipationRules(member())).toEqual({ kind: 'FORBIDDEN' });
    expect(await reader.fetchRecognitionRules(member())).toEqual({ kind: 'FORBIDDEN' });
    expect(request).not.toHaveBeenCalled();
  });
});

it.each([403, 404])('honors service refusal %i from each endpoint', async (status) => {
  grants.mockResolvedValueOnce(Response.json({ items: [own] }, { status }));
  await expect(render()).rejects.toThrow('not found');
  versions.mockResolvedValueOnce(Response.json({ items: [latest] }, { status }));
  await expect(render()).rejects.toThrow('not found');
  recognition.mockResolvedValueOnce(Response.json({ items: [] }, { status }));
  await expect(render()).rejects.toThrow('not found');
});

it('distinguishes no configured rules from unavailable data', async () => {
  grants
    .mockResolvedValueOnce(Response.json({ items: [] }))
    .mockResolvedValueOnce(Response.json({ items: [own] }, { status: 503 }));
  versions
    .mockResolvedValueOnce(Response.json({ items: [] }))
    .mockResolvedValueOnce(Response.json({ items: [latest] }))
    .mockResolvedValueOnce(Response.json({ items: [latest] }, { status: 503 }));
  const empty = await render();
  expect(empty).toContain('قاعده‌ای برای نمایش');
  expect(empty).toContain('هنوز قاعده‌ای برای محاسبهٔ شاخص مشارکت تعریف نشده است');
  const failed = await render();
  expect(failed).toContain('تلاش دوباره');
  expect(failed).toContain('نسخهٔ ۳');
  expect(failed).not.toMatch(/قاعده‌ای برای نمایش|۳۷ امتیاز/);
  grants.mockResolvedValueOnce(Response.json({ items: [own] }));
  const unavailable = await render();
  expect(unavailable).toContain('۳۷ امتیاز');
  expect(unavailable).toContain('دریافت قواعد مشارکت ممکن نشد');
  expect(unavailable).toContain('تلاش دوباره');
  expect(unavailable).not.toMatch(/هنوز قاعده‌ای|نسخهٔ ۳/);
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
  expect(gateway.mock.calls.every(([url]) => !String(url).includes('rules'))).toBe(true);
});

describe('inactive purchase draft edits', () => {
  const admin = member(['DRIVER'], system);
  const draft = {
    ...own,
    id: 'RWR_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    triggerEvent: 'ORDER_COMPLETED',
    rewardType: 'POINTS',
    creditPerPointMinor: null,
    condition: null,
    label: 'خرید اولیه',
    validTo: '2098-04-04T10:00:01.123Z',
    updatedAt: '2026-04-01T10:00:00.000Z',
    updatedBy: 'USR-OTHER',
  };
  const flags = { grantsAvailable: false, orderRuleCreationAvailable: true };
  const changes = { label: 'خرید قطعات', validTo: '2099-04-04T10:00:09.000Z' };
  const stored = {
    ...draft,
    ...changes,
    updatedAt: '2026-04-02T10:00:00.000Z',
    updatedBy: 'USR-A',
  };
  const button = 'ویرایش پیش‌نویس خرید';
  const list = (items: unknown[] = [draft]): Response => Response.json({ items, ...flags });
  beforeEach(() => {
    jest.mocked(currentSession).mockResolvedValue(admin);
    grants.mockImplementation(async () => list());
  });

  async function editForm(
    row: Omit<typeof draft, 'label' | 'validTo'> & {
      label: string | null;
      validTo: string | null;
    } = draft,
  ): Promise<FormData> {
    grants.mockResolvedValueOnce(list([row]));
    const html = await render();
    expect(html).toContain(button);
    expect(html).not.toContain(row.id);
    expect(html).not.toContain(row.updatedBy);
    const markup = html
      .match(/<form[^>]*>[^]*?<\/form>/g)
      ?.find((part) => part.includes('name="revision"'));
    expect(markup).not.toMatch(
      /name="(id|organizationId|points|creditPerPointMinor|status|triggerEvent|rewardType)"/,
    );
    const form = new FormData();
    for (const name of ['csrf', 'binding', 'revision', 'submission', 'replay']) {
      const value = markup?.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
      if (!value) throw new Error('Missing ' + name);
      form.set(name, value);
    }
    form.set('label', '  ' + changes.label + ' ');
    form.set('endMode', 'SET');
    form.set('validTo', '2099-04-04T13:30:09');
    gateway.mockClear();
    return form;
  }

  async function reviewed(form: FormData) {
    const review = await submitOrderRuleEditReview(form, null);
    if (review.kind !== 'READY') throw new Error(review.kind);
    const reference = new FormData();
    reference.set('csrf', admin.csrfToken);
    reference.set('binding', String(form.get('binding')));
    return { reference, review };
  }

  it('reviews both values without writing, recovers a lost receipt and confirms only the same keyed PATCH', async () => {
    const form = await editForm();
    const { reference, review } = await reviewed(form);
    expect(review).toEqual({
      kind: 'READY',
      token: expect.any(String),
      before: { label: draft.label, validTo: draft.validTo },
      after: changes,
    });
    expect(gateway.mock.calls.map(([, init]) => init.method)).toEqual(['GET']);
    let committed = false;
    gateway.mockImplementation(async (_url, init) => {
      if (init.method === 'GET') return list([committed ? stored : draft]);
      if (committed) return Response.json(stored);
      committed = true;
      throw new Error('lost receipt');
    });
    expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'UNCONFIRMED' });
    expect(revalidatePath).not.toHaveBeenCalled();
    expect(await submitOrderRuleEditReview(reference, review.token)).toEqual(review);
    expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'SAVED' });
    expect(revalidatePath).toHaveBeenCalledTimes(1);
    expect(revalidatePath).toHaveBeenCalledWith('/rewards/rules');
    const writes = gateway.mock.calls.filter(([, init]) => init.method === 'PATCH');
    expect(writes).toHaveLength(2);
    const deadlines = new Set<string | null>();
    for (const [url, init] of writes) {
      expect(String(url)).toBe(rulesUrl + '/' + draft.id);
      expect(JSON.parse(String(init.body))).toEqual(changes);
      const headers = new Headers(init.headers);
      expect(headers.get('idempotency-key')).toBe(form.get('submission'));
      expect(headers.get('authorization')).toBe('Bearer ' + admin.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      const deadline = headers.get('idempotency-replay-deadline');
      expect(Number(deadline)).toBeGreaterThan(Date.now());
      deadlines.add(deadline);
    }
    expect(deadlines.size).toBe(1);
  });

  it.each([
    ['KEEP', { label: changes.label }],
    ['CLEAR', { validTo: null }],
  ] as const)('sends only the changed value for %s', async (mode, body) => {
    const form = await editForm();
    form.set('endMode', mode);
    form.delete('validTo');
    if (mode === 'CLEAR') form.set('label', draft.label);
    const { reference, review } = await reviewed(form);
    gateway.mockImplementation(async (_url, init) =>
      init.method === 'GET' ? list() : Response.json({ ...draft, ...body, updatedBy: 'USR-A' }),
    );
    expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'SAVED' });
    expect(JSON.parse(String(gateway.mock.calls.at(-1)?.[1].body))).toEqual(body);
  });

  it('never reopens an ended window but still permits a label correction', async () => {
    const ended = { ...draft, validTo: '2026-04-10T10:00:00.001Z' };
    const form = await editForm(ended);
    grants.mockImplementation(async () => list([ended]));
    expect(await submitOrderRuleEditReview(form, null)).toEqual({ kind: 'INVALID' });
    form.delete('validTo');
    form.set('endMode', 'CLEAR');
    expect(await submitOrderRuleEditReview(form, null)).toEqual({ kind: 'INVALID' });
    form.set('endMode', 'KEEP');
    expect((await reviewed(form)).review.after).toEqual({
      label: changes.label,
      validTo: ended.validTo,
    });
  });

  it('rejects no-ops, oversized labels, inconsistent modes and invalid Tehran dates', async () => {
    const form = await editForm();
    form.set('label', draft.label);
    for (const invalid of ['2099-02-29T11:00', '2099-04-04T13:30Z', '2020-04-04T13:30']) {
      form.set('validTo', invalid);
      expect(await submitOrderRuleEditReview(form, null)).toEqual({ kind: 'INVALID' });
    }
    form.set('validTo', '2099-04-04T13:30:09');
    form.set('endMode', 'KEEP');
    expect(await submitOrderRuleEditReview(form, null)).toEqual({ kind: 'INVALID' });
    form.delete('validTo');
    expect(await submitOrderRuleEditReview(form, null)).toEqual({ kind: 'INVALID' });
    form.set('label', 'خ'.repeat(201));
    expect(await submitOrderRuleEditReview(form, null)).toEqual({ kind: 'INVALID' });
    expect(gateway.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
  });

  it('can add an end to a draft without a label and never synthesizes a label', async () => {
    const unbounded = { ...draft, label: null, validTo: null };
    const form = await editForm(unbounded);
    form.set('label', '');
    grants.mockImplementation(async () => list([unbounded]));
    const { reference, review } = await reviewed(form);
    expect(review.after).toEqual({ label: null, validTo: changes.validTo });
    gateway
      .mockResolvedValueOnce(list([unbounded]))
      .mockResolvedValueOnce(Response.json({ ...stored, label: null }));
    expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'SAVED' });
    expect(JSON.parse(String(gateway.mock.calls.at(-1)?.[1].body))).toEqual({
      validTo: changes.validTo,
    });
  });

  it('rechecks the current end before sending even if the review was timely', async () => {
    const end = Date.now() + 60_000;
    const expiring = { ...draft, validTo: new Date(end).toISOString() };
    const form = await editForm(expiring);
    grants.mockImplementation(async () => list([expiring]));
    const { reference, review } = await reviewed(form);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(end);
    try {
      expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'INVALID' });
      expect(gateway.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it('withholds the editor for ambiguous capabilities, repeated identifiers or non-draft rules', async () => {
    for (const payload of [
      { items: [draft] },
      { ...flags, items: [draft], grantsAvailable: true },
      { ...flags, items: [draft], orderRuleCreationAvailable: false },
      { ...flags, items: [draft, { ...draft, status: 'ACTIVE' }] },
      ...[
        { status: 'ACTIVE' },
        { organizationId: null },
        { organizationId: 'ORG-B' },
        { triggerEvent: 'USAGE_RECORDED' },
        { rewardType: 'CREDIT' },
        { creditPerPointMinor: '100' },
        { id: '../active' },
        { updatedAt: undefined },
      ].map((fields) => ({ ...flags, items: [{ ...draft, ...fields }] })),
    ]) {
      grants.mockResolvedValueOnce(Response.json(payload));
      const html = await render();
      expect(html).not.toContain(button);
      expect(html).not.toContain(draft.label);
    }
  });

  it('rechecks tenant, status, unchanged terms, revision and capabilities on review and save', async () => {
    const form = await editForm();
    const { reference, review } = await reviewed(form);
    for (const fields of [
      { status: 'ACTIVE' },
      { organizationId: 'ORG-B' },
      { organizationId: null },
      { points: 95 },
      { creditPerPointMinor: '10' },
      { label: 'تغییر دیگر' },
      { ...stored, updatedBy: 'USR-OTHER' },
      { ...stored, periodCap: 900 },
    ]) {
      grants.mockImplementation(async () => list([{ ...draft, ...fields }]));
      expect((await submitOrderRuleEditReview(form, null)).kind).not.toBe('READY');
      expect(['REFUSED', 'UNAVAILABLE', 'STALE']).toContain(
        (await submitOrderRuleEdit(reference, review.token)).kind,
      );
    }
    grants.mockImplementation(async () =>
      Response.json({ items: [draft], ...flags, grantsAvailable: true }),
    );
    expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'REFUSED' });
    expect(gateway.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('refuses other actors, auditors, non-system administrators and lost sessions', async () => {
    const form = await editForm();
    const { reference, review } = await reviewed(form);
    gateway.mockClear();
    for (const session of [
      member(),
      member(['UNION_ADMIN']),
      member(['SYSTEM_ADMIN']),
      member(['AUDITOR'], system),
      member(['DRIVER'], { ...system, rasta_uid: 'USR-B' }),
      {
        ...admin,
        organizationId: 'ORG-B',
        accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
          ...system,
          sub: 'subject',
          rasta_uid: 'USR-A',
        }),
      },
      null,
    ]) {
      jest.mocked(currentSession).mockResolvedValue(session);
      expect((await submitOrderRuleEditReview(form, null)).kind).toBe('REFUSED');
      expect((await submitOrderRuleEdit(reference, review.token)).kind).toBe('REFUSED');
    }
    expect(gateway).not.toHaveBeenCalled();
    jest.mocked(currentSession).mockResolvedValue(member());
    const html = await render();
    expect(html).not.toContain(button);
    expect(html).not.toContain(draft.label);
  });

  it('rejects invalid CSRF, duplicate or unreviewed fields and altered keys or seals before any read or write', async () => {
    const form = await editForm();
    const { reference, review } = await reviewed(form);
    gateway.mockClear();
    for (const field of [
      'status',
      'points',
      'rewardType',
      'creditPerPointMinor',
      'organizationId',
      'condition',
      'id',
    ]) {
      form.set(field, 'ACTIVE');
      expect(await submitOrderRuleEditReview(form, null)).toEqual({ kind: 'INVALID' });
      form.delete(field);
    }
    for (const field of ['csrf', 'replay', 'revision', 'submission', 'binding']) {
      const original = String(form.get(field));
      form.set(field, 'changed');
      expect((await submitOrderRuleEditReview(form, null)).kind).not.toBe('READY');
      form.set(field, original);
    }
    form.append('label', 'دوباره');
    expect(await submitOrderRuleEditReview(form, null)).toEqual({ kind: 'INVALID' });
    expect(await submitOrderRuleEdit(reference, 'bad' + review.token)).toEqual({ kind: 'REFUSED' });
    reference.set('label', 'جایگزین');
    expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'INVALID' });
    reference.delete('label');
    reference.set('csrf', 'wrong');
    expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'REFUSED' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('blocks expired replays without issuing a new key', async () => {
    const { reference, review } = await reviewed(await editForm());
    gateway.mockClear();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600000);
    try {
      expect(await submitOrderRuleEditReview(reference, review.token)).toEqual({ kind: 'EXPIRED' });
      expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'EXPIRED' });
      expect(gateway).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('separates a denied read from an unavailable service and never writes through either', async () => {
    const { reference, review } = await reviewed(await editForm());
    grants
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'REFUSED' });
    expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'UNAVAILABLE' });
    expect(gateway.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    [403, 'FORBIDDEN', 'REFUSED'],
    [422, 'BUSINESS_RULE_VIOLATION', 'REJECTED'],
    [409, 'CONFLICT', 'UNCONFIRMED'],
    [503, 'UPSTREAM_UNAVAILABLE', 'UNCONFIRMED'],
  ] as const)('handles PATCH %i without exposing service details', async (status, code, kind) => {
    const { reference, review } = await reviewed(await editForm());
    gateway
      .mockResolvedValueOnce(list())
      .mockResolvedValueOnce(
        Response.json(
          { code, message: 'private draft detail ORG-B' },
          { status, headers: status === 409 ? { 'Retry-After': '1' } : {} },
        ),
      );
    expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind });
    expect(gateway.mock.calls.at(-1)?.[1].method).toBe('PATCH');
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('does not confirm malformed, active, foreign or mismatched PATCH receipts', async () => {
    const { reference, review } = await reviewed(await editForm());
    for (const fields of [
      { id: draft.id.slice(0, -1) + 'W' },
      { organizationId: 'ORG-B' },
      { updatedBy: 'USR-B' },
      { status: 'ACTIVE' },
      { creditPerPointMinor: '1' },
      { points: 45 },
      { condition: {} },
      { label: draft.label },
      { validTo: draft.validTo },
      { updatedAt: undefined },
    ]) {
      gateway.mockImplementation(async (_url, init) =>
        init.method === 'GET' ? list() : Response.json({ ...stored, ...fields }),
      );
      expect(await submitOrderRuleEdit(reference, review.token)).toEqual({ kind: 'UNCONFIRMED' });
    }
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe('inactive order rule creation', () => {
  const admin = member(['DRIVER'], system);
  const request = { ...own, triggerEvent: 'ORDER_COMPLETED', rewardType: 'POINTS' };
  const receipt = {
    ...request,
    id: 'RWR_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    createdBy: 'USR-A',
    label: null,
    condition: null,
    creditPerPointMinor: null,
  };

  // Simulate a previously open form. The provincial service currently refuses this write.
  const availableRules = (): Response =>
    Response.json({ items: [], orderRuleCreationAvailable: true });

  it('passes only authorized purchase terms to review, including inactive rules hidden by the list filter', async () => {
    jest.mocked(currentSession).mockResolvedValue(admin);
    jest.mocked(RewardRuleForm).mockClear();
    grants.mockResolvedValueOnce(
      Response.json({
        items: [
          platform,
          own,
          { ...platform, triggerEvent: 'ORDER_COMPLETED' },
          {
            ...receipt,
            updatedBy: 'USR-A',
            updatedAt: own.validFrom,
            label: 'private label',
            condition: { private: true },
          },
        ],
        grantsAvailable: false,
        orderRuleCreationAvailable: true,
      }),
    );
    await render({ trigger: 'ORDER_COMPLETED', validity: 'EFFECTIVE' });
    expect(RewardRuleForm).toHaveBeenCalledTimes(1);
    expect(jest.mocked(RewardRuleForm).mock.calls[0]?.[0].existingRules).toStrictEqual([
      {
        platform: true,
        status: 'ACTIVE',
        points: 37,
        periodCap: null,
        periodType: null,
        validFrom: platform.validFrom,
        validTo: null,
      },
      {
        platform: false,
        status: 'INACTIVE',
        points: 37,
        periodCap: 500,
        periodType: 'WEEK',
        validFrom: own.validFrom,
        validTo: own.validTo,
      },
    ]);
    expect(grants).toHaveBeenCalledTimes(1);
  });

  it('withholds comparison when a purchase rule belongs to another organization', async () => {
    jest.mocked(currentSession).mockResolvedValue(admin);
    jest.mocked(RewardRuleForm).mockClear();
    grants.mockResolvedValueOnce(
      Response.json({
        items: [request, { ...request, organizationId: 'ORG-B' }],
        orderRuleCreationAvailable: true,
      }),
    );
    await render();
    expect(RewardRuleForm).not.toHaveBeenCalled();
  });

  async function drawnForm(): Promise<FormData> {
    jest.mocked(currentSession).mockResolvedValue(admin);
    grants.mockResolvedValueOnce(availableRules());
    const html = await render();
    expect(html).toContain(legacyUnknown);
    expect(html).not.toContain('با نقش فعلی');
    expect(html).not.toContain(creationClosed);
    const markup =
      html
        .match(/<form[^>]*>[^]*?<\/form>/g)
        ?.find((fragment) => fragment.includes('name="points"')) ?? '';
    expect(markup).toContain('ثبت قاعدهٔ غیرفعال');
    expect(markup).not.toMatch(
      /name="(organizationId|status|triggerEvent|rewardType|creditPerPointMinor)"/,
    );
    const form = new FormData();
    for (const name of ['csrf', 'submission', 'replay']) {
      const value = markup.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
      if (!value) throw new Error('Missing ' + name);
      form.set(name, value);
    }
    for (const [name, value] of Object.entries({
      points: '۳۷',
      periodType: 'WEEK',
      periodCap: '٥٠٠',
      validFrom: '2026-04-04T13:30',
      validTo: '2026-06-01T13:30',
    })) {
      expect(markup).toContain('name="' + name + '"');
      form.set(name, value);
    }
    gateway.mockClear();
    return form;
  }

  it.each([
    ['closed', { items: [own], orderRuleCreationAvailable: false }, 200, 'RESTRICTED'],
    ['legacy', { items: [own] }, 200, 'UNAVAILABLE'],
    ['invalid', { items: [own], orderRuleCreationAvailable: 'true' }, 200, 'UNAVAILABLE'],
    ['string false', { items: [own], orderRuleCreationAvailable: 'false' }, 200, 'UNAVAILABLE'],
    ['failed restriction', { items: [own], orderRuleCreationAvailable: false }, 503, 'UNAVAILABLE'],
    ['offline', { items: [own], orderRuleCreationAvailable: true }, 503, 'UNAVAILABLE'],
    [
      'foreign',
      { items: [{ ...own, organizationId: 'ORG-B' }], orderRuleCreationAvailable: true },
      200,
      'UNAVAILABLE',
    ],
  ] as const)(
    'blocks the form and stale submissions for a %s rules response',
    async (scenario, body, status, kind) => {
      const form = await drawnForm();
      grants.mockImplementation(async () => Response.json(body, { status }));
      const html = await render();
      expect(html).not.toMatch(/name="(points|submission|replay)"/);
      expect(html).toContain(kind === 'RESTRICTED' ? creationClosed : 'امکان ثبت قاعده تأیید نشد');
      if (kind === 'UNAVAILABLE') expect(html).not.toContain(creationClosed);
      if (scenario !== 'foreign' && status === 200) expect(html).toContain(purchaseUnknown);
      if (scenario !== 'foreign' && status === 200) expect(html).toContain('تکمیل تعمیر و نگهداری');
      gateway.mockClear();
      expect(await submitRewardRule({ kind: 'IDLE' }, form)).toEqual({ kind });
      expect(gateway).toHaveBeenCalledTimes(1);
      for (const [url, init] of gateway.mock.calls) {
        expect(String(url)).toBe(rulesUrl);
        expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
        expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-A');
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer ' + admin.accessToken);
      }
    },
  );

  it('normalizes uncapped open-ended review without a write and refuses a partial cap', async () => {
    const form = await drawnForm();
    form.set('periodCap', '');
    expect(await submitRewardRuleReview(form, null)).toEqual({ kind: 'INVALID' });
    form.set('periodType', '');
    form.set('validTo', '');
    expect(await submitRewardRuleReview(form, null)).toMatchObject({
      kind: 'READY',
      draft: {
        points: 37,
        periodCap: null,
        periodType: null,
        validFrom: own.validFrom,
        validTo: null,
      },
    });
    expect(gateway).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('recovers the original signed inactive rule after total response loss with no grant calls', async () => {
    const original = await drawnForm();
    const fresh = await drawnForm();
    const saved = await submitRewardRuleReview(original, null);
    if (saved.kind !== 'READY') throw new Error('Review failed');
    expect(saved.draft).toEqual({
      points: 37,
      periodCap: 500,
      periodType: 'WEEK',
      validFrom: own.validFrom,
      validTo: own.validTo,
    });
    expect(saved.fields).not.toHaveProperty('csrf');
    expect(saved.token).not.toContain(saved.fields.submission);
    expect(gateway).not.toHaveBeenCalled();
    const stored = new Map<string, typeof receipt>();
    gateway.mockImplementation(async (_url, init) => {
      if (init.method === 'GET') return availableRules();
      const key = new Headers(init.headers).get('idempotency-key') ?? '';
      if (!stored.has(key)) stored.set(key, { ...receipt, ...JSON.parse(String(init.body)) });
      return Response.json(stored.get(key), { status: 201 });
    });

    // Lose the entire first action response, including the definitive receipt.
    await submitRewardRule({ kind: 'IDLE' }, original);
    fresh.set('points', '999');
    const recovered = await submitRewardRuleReview(fresh, saved.token);
    if (recovered.kind !== 'READY') throw new Error('Recovery failed');
    expect(gateway).toHaveBeenCalledTimes(2);
    const retry = new FormData();
    retry.set('csrf', admin.csrfToken);
    for (const [name, value] of Object.entries(recovered.fields)) retry.set(name, value);
    expect(Object.fromEntries(retry)).toEqual(Object.fromEntries(original));
    expect(
      await submitRewardRule(
        { kind: 'UNCONFIRMED', correlationId: '-', submissionId: String(retry.get('submission')) },
        retry,
      ),
    ).toEqual({ kind: 'CREATED' });
    expect(gateway.mock.calls.map(([url, init]) => [String(url), init.method])).toEqual([
      [rulesUrl, 'GET'],
      [rulesUrl, 'POST'],
      [rulesUrl, 'GET'],
      [rulesUrl, 'POST'],
    ]);
    const writes = gateway.mock.calls.filter(([, init]) => init.method === 'POST');
    for (const [, init] of writes) {
      expect(JSON.parse(String(init.body))).toStrictEqual(request);
      expect(new Headers(init.headers).get('idempotency-key')).toBe(original.get('submission'));
    }
    expect([...stored.values()]).toEqual([
      { ...receipt, status: 'INACTIVE', creditPerPointMinor: null },
    ]);
  });

  it('reveals no fields across organizations, logins, role loss, tampering, CSRF failure or expiry', async () => {
    const original = await drawnForm();
    const fresh = await drawnForm();
    const saved = await submitRewardRuleReview(original, null);
    if (saved.kind !== 'READY') throw new Error('Review failed');
    original.append('points', '88');
    expect(await submitRewardRuleReview(original, null)).toEqual({ kind: 'INVALID' });
    expect(await submitRewardRuleReview(fresh, 'bad' + saved.token)).toEqual({ kind: 'INVALID' });
    fresh.set('csrf', 'wrong');
    expect(await submitRewardRuleReview(fresh, saved.token)).toEqual({ kind: 'REFUSED' });
    fresh.set('csrf', admin.csrfToken);
    jest.mocked(currentSession).mockResolvedValueOnce(member());
    expect(await submitRewardRuleReview(fresh, saved.token)).toEqual({ kind: 'REFUSED' });
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    expect(await submitRewardRuleReview(fresh, saved.token)).toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    for (const changed of [
      { ...admin, csrfToken: 'another-login' },
      {
        ...admin,
        organizationId: 'ORG-B',
        accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
          ...system,
          sub: 'subject',
          rasta_uid: 'USR-A',
        }),
      },
    ]) {
      const context = new FormData();
      context.set('csrf', changed.csrfToken);
      context.set('submission', mintSubmissionId(changed));
      jest.mocked(currentSession).mockResolvedValueOnce(changed);
      expect(await submitRewardRuleReview(context, saved.token)).toEqual({ kind: 'INVALID' });
    }
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600000);
    try {
      expect(await submitRewardRuleReview(fresh, saved.token)).toEqual({ kind: 'EXPIRED' });
    } finally {
      clock.mockRestore();
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('refreshes the tenant list from the gateway after a confirmed order rule', async () => {
    const form = await drawnForm();
    const items: (typeof receipt)[] = [];
    gateway.mockImplementation(async (url, init) => {
      if (String(url) !== rulesUrl) return Response.json({ items: [] });
      if (init.method === 'GET') return Response.json({ items, orderRuleCreationAvailable: true });
      const rule = { ...receipt, ...JSON.parse(String(init.body)) };
      items.push(rule);
      return Response.json(rule, { status: 201 });
    });

    expect(await submitRewardRule({ kind: 'IDLE' }, form)).toEqual({ kind: 'CREATED' });
    expect(items).toStrictEqual([receipt]);
    expect(revalidatePath).toHaveBeenCalledTimes(1);
    expect(revalidatePath).toHaveBeenCalledWith('/rewards/rules');
    const html = await render({ trigger: 'ORDER_COMPLETED' });
    expect(html).toMatch(
      /تکمیل سفارش<\/h3>.*ویژهٔ این سازمان.*غیرفعال.*۳۷ امتیاز.*هفتگی ۵۰۰ امتیاز/su,
    );
    expect(html).not.toContain(receipt.id);
    expect(
      gateway.mock.calls.filter(([url]) => String(url) === rulesUrl).map(([, init]) => init.method),
    ).toEqual(['GET', 'POST', 'GET']);
  });

  it.each([
    [409, 'CONFLICT', 'هم‌پوشانی'],
    [422, 'BUSINESS_RULE_VIOLATION', 'ضوابط پاداش'],
  ] as const)(
    'shows a safe %i service refusal when the submitted period overlaps',
    async (status, code, advice) => {
      const form = await drawnForm();
      gateway
        .mockResolvedValueOnce(
          Response.json({ items: [receipt], orderRuleCreationAvailable: true }),
        )
        .mockResolvedValueOnce(
          Response.json({ code, message: 'private rule detail ORG-B' }, { status }),
        );
      const result = await submitRewardRule({ kind: 'IDLE' }, form);
      expect(result).toEqual({ kind: 'REJECTED', message: expect.stringContaining(advice) });
      expect(JSON.stringify(result)).not.toMatch(/private|ORG-B/);
      expect(gateway.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'POST']);
      expect(JSON.parse(String(gateway.mock.calls[1]?.[1].body))).toStrictEqual(request);
      expect(revalidatePath).not.toHaveBeenCalled();
    },
  );

  it('keeps a pending idempotent write unconfirmed on conflict with Retry-After', async () => {
    const form = await drawnForm();
    gateway
      .mockResolvedValueOnce(availableRules())
      .mockResolvedValueOnce(
        Response.json(
          { code: 'CONFLICT', message: 'pending' },
          { status: 409, headers: { 'Retry-After': '1' } },
        ),
      );
    expect(await submitRewardRule({ kind: 'IDLE' }, form)).toEqual({
      kind: 'UNCONFIRMED',
      submissionId: form.get('submission'),
      correlationId: expect.any(String),
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('replays a lost receipt for exactly one inactive tenant rule with no credit or grant', async () => {
    const form = await drawnForm();
    const stored = new Map<string, typeof receipt>();
    gateway.mockImplementation(async (_url, init) => {
      if (init.method === 'GET') return availableRules();
      const key = new Headers(init.headers).get('idempotency-key') ?? '';
      const existing = stored.get(key);
      if (existing) return Response.json(existing, { status: 201 });
      stored.set(key, { ...receipt, ...JSON.parse(String(init.body)) });
      throw new Error('response lost after storage');
    });
    const first = await submitRewardRule({ kind: 'IDLE' }, form);
    const headers = new Headers(gateway.mock.calls[1]?.[1].headers);
    expect(first).toEqual({
      kind: 'UNCONFIRMED',
      submissionId: form.get('submission'),
      correlationId: headers.get('x-correlation-id'),
    });
    expect(headers.get('x-correlation-id')).toBeTruthy();
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    const refused = await submitRewardRule(first, form);
    expect(refused).toEqual(first);
    expect(gateway).toHaveBeenCalledTimes(2);
    expect(await submitRewardRule(refused, form)).toEqual({ kind: 'CREATED' });
    expect(gateway.mock.calls.map(([, init]) => init.method)).toEqual([
      'GET',
      'POST',
      'GET',
      'POST',
    ]);
    for (const [url, init] of gateway.mock.calls) {
      if (init.method === 'GET') continue;
      const headers = new Headers(init.headers);
      expect(String(url)).toBe(rulesUrl);
      expect(init.method).toBe('POST');
      expect(headers.get('authorization')).toBe('Bearer ' + admin.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(headers.get('idempotency-key')).toBe(form.get('submission'));
      expect(Number(headers.get('idempotency-replay-deadline'))).toBeGreaterThan(Date.now());
      expect(headers.get('idempotency-replay-deadline')).toBe(
        new Headers(gateway.mock.calls[1]?.[1].headers).get('idempotency-replay-deadline'),
      );
      expect(JSON.parse(String(init.body))).toStrictEqual(request);
    }
    expect([...stored.values()]).toEqual([receipt]);
  });

  it.each(['UNCONFIRMED', 'IN_PROGRESS'] as const)(
    'holds the first %s request across key, tenant, CSRF, policy and gateway refusals',
    async (kind) => {
      const form = await drawnForm();
      const other = await drawnForm();
      const previous = {
        kind,
        submissionId: String(form.get('submission')),
        correlationId: 'COR-FIRST',
      };
      const held = { ...previous, kind: 'UNCONFIRMED' };
      expect(other.get('submission')).not.toBe(previous.submissionId);
      expect(await submitRewardRule(previous, other)).toEqual(held);
      jest.mocked(currentSession).mockResolvedValueOnce({
        ...admin,
        organizationId: 'ORG-B',
        accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
          ...system,
          sub: 'subject',
          rasta_uid: 'USR-A',
        }),
      });
      expect(await submitRewardRule(previous, form)).toEqual(held);
      form.set('csrf', 'forged');
      expect(await submitRewardRule(previous, form)).toEqual(held);
      form.set('csrf', admin.csrfToken);
      expect(gateway).not.toHaveBeenCalled();

      gateway.mockResolvedValueOnce(
        Response.json({ items: [], orderRuleCreationAvailable: false }),
      );
      expect(await submitRewardRule(previous, form)).toEqual(held);
      gateway
        .mockResolvedValueOnce(availableRules())
        .mockResolvedValueOnce(
          Response.json({ code: 'RATE_LIMIT_EXCEEDED', message: 'busy' }, { status: 429 }),
        );
      expect(await submitRewardRule(previous, form)).toEqual(held);
      expect(gateway.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET', 'POST']);
    },
  );

  it('omits empty optional fields and verifies their null response', async () => {
    const form = await drawnForm();
    for (const name of ['periodType', 'periodCap', 'validTo']) form.set(name, '');
    gateway
      .mockResolvedValueOnce(availableRules())
      .mockResolvedValueOnce(
        Response.json(
          { ...receipt, periodType: null, periodCap: null, validTo: null },
          { status: 201 },
        ),
      );
    expect(await submitRewardRule({ kind: 'IDLE' }, form)).toEqual({ kind: 'CREATED' });
    expect(JSON.parse(String(gateway.mock.calls[1]?.[1].body))).toStrictEqual({
      organizationId: 'ORG-A',
      triggerEvent: 'ORDER_COMPLETED',
      rewardType: 'POINTS',
      status: 'INACTIVE',
      points: 37,
      validFrom: platform.validFrom,
    });
  });

  it.each([
    ['organizationId', 'ORG-B'],
    ['organizationId', ''],
    ['status', 'ACTIVE'],
    ['triggerEvent', 'USAGE_RECORDED'],
    ['creditPerPointMinor', '100'],
    ['rewardType', 'CREDIT'],
    ['condition', '{}'],
    ['points', '1e3'],
    ['points', '1000001'],
    ['points', '0'],
    ['periodCap', '10000001'],
    ['periodCap', ''],
    ['periodType', ''],
    ['periodType', 'YEAR'],
    ['validFrom', '2026-02-30T12:00'],
    ['validFrom', ''],
    ['validTo', '2026-04-04T13:30'],
    ['validTo', '2026-04-04T13:29'],
    ['csrf', 'forged'],
    ['submission', 'forged'],
    ['replay', 'forged'],
  ])('refuses %s = %s locally', async (name, value) => {
    const form = await drawnForm();
    form.set(name, value);
    expect((await submitRewardRule({ kind: 'IDLE' }, form)).kind).toBe(
      ['csrf', 'submission', 'replay'].includes(name) ? 'REFUSED' : 'INVALID',
    );
    expect(gateway).not.toHaveBeenCalled();
  });

  it('blocks duplicate inputs and expired requests before dispatch', async () => {
    const form = await drawnForm();
    form.append('points', '12');
    expect(await submitRewardRule({ kind: 'IDLE' }, form)).toEqual({ kind: 'INVALID' });
    form.set('points', '37');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600000);
    try {
      expect(await submitRewardRule({ kind: 'IDLE' }, form)).toEqual({ kind: 'EXPIRED' });
    } finally {
      clock.mockRestore();
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('keeps rule readers read-only and rechecks session, membership and module on submit', async () => {
    grants.mockImplementation(async () =>
      Response.json({
        items: [],
        grantsAvailable: false,
        purchasePostingAvailable: true,
        purchaseTriggerAvailable: true,
        orderRuleCreationAvailable: true,
      }),
    );
    for (const role of ['ORGANIZATION_ADMIN', 'UNION_ADMIN']) {
      jest.mocked(currentSession).mockResolvedValue(member([role]));
      const html = await render();
      expect(html).toContain('با نقش فعلی فقط می‌توانید قواعد را مشاهده کنید');
      expect(html).toContain(purchasePossible);
      expect(html).not.toContain(creationClosed);
      expect(html).not.toMatch(/name="(points|submission|replay)"/);
    }
    const form = await drawnForm();
    for (const session of [
      member(),
      member(['UNION_ADMIN']),
      member(['SYSTEM_ADMIN', 'DRIVER']),
      member(['AUDITOR'], system),
      { ...admin, organizationId: 'ORG-B' },
      {
        ...admin,
        organizationId: 'ORG-B',
        accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
          ...system,
          sub: 'subject',
          rasta_uid: 'USR-A',
        }),
      },
    ]) {
      jest.mocked(currentSession).mockResolvedValue(session);
      expect(await submitRewardRuleReview(form, null)).toEqual({ kind: 'REFUSED' });
      expect(await submitRewardRule({ kind: 'IDLE' }, form)).toEqual({ kind: 'REFUSED' });
    }
    jest.mocked(currentSession).mockResolvedValue(null);
    expect(await submitRewardRule({ kind: 'IDLE' }, form)).toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    expect(gateway).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
    await jest.isolateModulesAsync(async () => {
      const { submitRewardRule: disabled } = await import('./actions');
      const { currentSession: session } = await import('@/server/current-session');
      const { credentialFetch: request } = await import('@/server/credential-fetch');
      jest.mocked(session).mockResolvedValue(admin);
      expect(await disabled({ kind: 'IDLE' }, form)).toEqual({ kind: 'REFUSED' });
      expect(request).not.toHaveBeenCalled();
    });
  });

  it.each([
    { organizationId: null },
    { organizationId: 'ORG-B' },
    { status: 'ACTIVE' },
    { points: 10 },
    { creditPerPointMinor: '1' },
    { createdBy: 'USR-B' },
  ])('never confirms a mismatched receipt %j', async (change) => {
    const form = await drawnForm();
    gateway
      .mockResolvedValueOnce(availableRules())
      .mockResolvedValueOnce(Response.json({ ...receipt, ...change }, { status: 201 }));
    expect(await submitRewardRule({ kind: 'IDLE' }, form)).toEqual({
      kind: 'UNCONFIRMED',
      submissionId: form.get('submission'),
      correlationId: expect.any(String),
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe('platform recognition configuration', () => {
  const admin = member(['DRIVER'], system);
  const levels = [
    { name: 'آغاز', threshold: 0 },
    { name: 'پیشرو', threshold: 90 },
  ];
  const badges = [{ name: 'همراه', code: 'TEST_A', threshold: 42 }];
  const basis = 'PARTICIPATION_SCORE';
  const receipt = {
    id: 'RCR_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    createdAt: platform.validFrom,
    createdBy: 'USR-A',
    version: 1,
    label: null,
    basis,
    levels: levels.map((row, i) => ({ ...row, rank: i + 1 })),
    badges,
  };
  const writes = () => gateway.mock.calls.filter(([, init]) => init.method === 'POST');
  beforeEach(() => {
    jest.mocked(currentSession).mockResolvedValue(admin);
    grants.mockImplementation(async () => Response.json({ items: [], grantsAvailable: true }));
  });

  async function drawnForm(): Promise<FormData> {
    const section = (await render()).split('aria-labelledby="recognition-rules"')[1] ?? '';
    expect(section).toContain('ثبت نسخه برای همهٔ سازمان‌ها');
    expect(section).not.toMatch(/TEST_A|USR-A|RCR_|name="(levels|badges)\./);
    expect(section).not.toMatch(/value="(PARTICIPATION_SCORE|REWARD_POINTS_CUMULATIVE)" selected/);
    const form = new FormData();
    for (const name of [
      'csrf',
      'submission',
      'replay',
      'expectedCurrentVersion',
      'levels',
      'badges',
    ]) {
      const value = section.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
      if (!value) throw new Error('Missing ' + name);
      form.set(name, value);
    }
    expect(form.get('levels')).toBe('0');
    expect(form.get('badges')).toBe('0');
    for (const [name, value] of Object.entries({
      basis,
      levels: '2',
      'levels.0.name': '  آغاز ',
      'levels.0.threshold': '۰',
      'levels.1.name': 'پیشرو',
      'levels.1.threshold': '۹۰',
      badges: '1',
      'badges.0.name': 'همراه',
      'badges.0.code': 'TEST_A',
      'badges.0.threshold': '٤٢',
    }))
      form.set(name, value);
    gateway.mockClear();
    return form;
  }

  describe('private recognition preview', () => {
    const idle = { kind: 'IDLE' } as const;
    const anotherPerson = member(['DRIVER'], { ...system, rasta_uid: 'USR-B' });
    const anotherOrganization = {
      ...admin,
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
        ...system,
        sub: 'subject',
        rasta_uid: 'USR-A',
      }),
    };
    const current = { ...receipt, basis: 'REWARD_POINTS_CUMULATIVE' };
    const points = { kind: current.basis, value: 41, participationRuleVersion: null };
    const score = { kind: basis, value: 90, participationRuleVersion: 5 };
    const evidence = {
      previewOnly: true,
      organizationId: 'ORG-A',
      userId: 'USR-A',
      asOf: platform.validFrom,
      currentVersion: 1,
      current: { status: 'EVALUATED', basis: points, level: receipt.levels[0], badges: [] },
      proposed: { status: 'EVALUATED', basis: score, level: receipt.levels[1], badges },
    };

    beforeEach(() => {
      recognition.mockImplementation(async () => Response.json({ items: [current] }));
      recognitionPreview.mockImplementation(async () => Response.json(evidence));
    });

    afterEach(() => {
      expect(recognitionWrite).not.toHaveBeenCalled();
      expect(revalidatePath).not.toHaveBeenCalled();
      for (const [url] of writes()) expect(String(url)).toBe(recognitionUrl + '/preview');
    });

    it('sends only the signed version and normalized draft, returning only the author’s display fields', async () => {
      const form = await drawnForm();
      const result = await previewRecognitionRule(idle, form);
      expect(result).toStrictEqual({
        kind: 'PREVIEW',
        asOf: evidence.asOf,
        currentVersion: 1,
        current: { status: 'EVALUATED', basis: points, level: levels[0], badges: [] },
        proposed: {
          status: 'EVALUATED',
          basis: score,
          level: levels[1],
          badges: [{ name: 'همراه', threshold: 42 }],
        },
      });
      expect(writes()).toHaveLength(1);
      const [, init] = writes()[0]!;
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + admin.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(headers.has('idempotency-key')).toBe(false);
      expect(headers.has('idempotency-replay-deadline')).toBe(false);
      expect(init.cache).toBe('no-store');
      expect(JSON.parse(String(init.body))).toEqual({
        expectedCurrentVersion: 1,
        basis,
        levels,
        badges,
      });
    });

    it('keeps absent rules and missing participation facts distinct from zero', async () => {
      recognition.mockImplementation(async () => Response.json({ items: [] }));
      recognitionPreview.mockResolvedValueOnce(
        Response.json({
          ...evidence,
          currentVersion: 0,
          current: { status: 'NO_RULE', basis: null, level: null, badges: [] },
          proposed: {
            status: 'NO_BASIS',
            basis: { kind: basis, value: null, participationRuleVersion: null },
            level: null,
            badges: [],
          },
        }),
      );
      expect(await previewRecognitionRule(idle, await drawnForm())).toStrictEqual({
        kind: 'PREVIEW',
        asOf: evidence.asOf,
        currentVersion: 0,
        current: { status: 'NO_RULE' },
        proposed: { status: 'NO_BASIS' },
      });
    });

    it('checks both results against the same facts when their basis is unchanged', async () => {
      recognition.mockImplementation(async () => Response.json({ items: [receipt] }));
      const result = {
        ...evidence.proposed,
        basis: { ...score, value: 0 },
        level: receipt.levels[0],
        badges: [],
      };
      recognitionPreview
        .mockResolvedValueOnce(Response.json({ ...evidence, current: result, proposed: result }))
        .mockResolvedValueOnce(Response.json({ ...evidence, current: result }));
      const form = await drawnForm();
      expect(await previewRecognitionRule(idle, form)).toMatchObject({
        kind: 'PREVIEW',
        proposed: { basis: { value: 0 }, level: levels[0] },
      });
      expect(await previewRecognitionRule(idle, form)).toEqual({ kind: 'UNAVAILABLE' });
    });

    it.each([
      ['different organization', { organizationId: 'ORG-B' }],
      ['different person', { userId: 'USR-B' }],
      ['different version', { currentVersion: 2 }],
      ['creation result', { previewOnly: false }],
      ['extra evidence', { privateNote: 'other' }],
      ['invalid instant', { asOf: 'yesterday' }],
      ['unattained level', { current: { ...evidence.current, level: receipt.levels[1] } }],
      ['omitted badge', { proposed: { ...evidence.proposed, badges: [] } }],
      [
        'different badge',
        { proposed: { ...evidence.proposed, badges: [{ ...badges[0], code: 'OTHER' }] } },
      ],
      ['wrong basis', { proposed: { ...evidence.proposed, basis: points } }],
      [
        'unversioned score',
        { proposed: { ...evidence.proposed, basis: { ...score, participationRuleVersion: null } } },
      ],
      ['missing current', { current: { status: 'NO_RULE', basis: null, level: null, badges: [] } }],
    ] as const)('discards the entire answer on %s', async (_case, patch) => {
      const form = await drawnForm();
      recognitionPreview.mockResolvedValueOnce(Response.json({ ...evidence, ...patch }));
      expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind: 'UNAVAILABLE' });
      expect(writes()).toHaveLength(1);
    });

    it.each([
      [401, 'UNAUTHENTICATED', 'REFUSED'],
      [403, 'FORBIDDEN', 'REFUSED'],
      [409, 'OPTIMISTIC_LOCK_FAILED', 'STALE'],
      [503, 'UPSTREAM_UNAVAILABLE', 'UNAVAILABLE'],
    ] as const)('returns no evidence or confirmation on HTTP %i', async (status, code, kind) => {
      const form = await drawnForm();
      recognitionPreview.mockResolvedValueOnce(
        Response.json({ ...evidence, code, message: 'private' }, { status }),
      );
      expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind });
      expect(writes()).toHaveLength(1);
    });

    it('fails closed on a missed response without treating the read as an uncertain write', async () => {
      recognitionPreview.mockRejectedValueOnce(new Error('private'));
      expect(await previewRecognitionRule(idle, await drawnForm())).toStrictEqual({
        kind: 'UNAVAILABLE',
      });
      expect(writes()).toHaveLength(1);
    });

    it('retains the editor only for the same login, organization and platform user', () => {
      const key = rewardRuleFormScope(admin);
      expect(key).not.toContain('USR-A');
      expect(rewardRuleFormScope(member(['DRIVER'], system))).toBe(key);
      expect(rewardRuleFormScope({ ...admin, csrfToken: 'changed' })).not.toBe(key);
      expect(rewardRuleFormScope(anotherPerson)).not.toBe(key);
      expect(rewardRuleFormScope(anotherOrganization)).not.toBe(key);
    });

    it('refuses missing sessions, changed principals and insufficient authority before any gateway access', async () => {
      const form = await drawnForm();
      jest.mocked(currentSession).mockResolvedValueOnce(null);
      expect(await previewRecognitionRule(idle, form)).toEqual({
        kind: 'REFUSED',
        reason: 'NO_SESSION',
      });
      for (const session of [
        member(),
        member(['SYSTEM_ADMIN']),
        member(['AUDITOR'], system),
        anotherPerson,
        anotherOrganization,
      ]) {
        jest.mocked(currentSession).mockResolvedValueOnce(session);
        expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind: 'REFUSED' });
      }
      expect(gateway).not.toHaveBeenCalled();
    });

    it('rejects altered stamps, target selectors and duplicate or malformed draft fields locally', async () => {
      const form = await drawnForm();
      for (const field of ['csrf', 'replay', 'submission', 'expectedCurrentVersion']) {
        const original = String(form.get(field));
        form.set(field, 'other');
        expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind: 'REFUSED' });
        form.set(field, original);
      }
      for (const field of ['userId', 'organizationId', 'approval', 'token']) {
        form.set(field, 'other');
        expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind: 'INVALID' });
        form.delete(field);
      }
      form.append('basis', basis);
      expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind: 'INVALID' });
      form.set('basis', basis);
      form.set('levels.0.threshold', '-1');
      expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind: 'INVALID' });
      expect(gateway).not.toHaveBeenCalled();
    });

    it('rechecks capability and history before preview and stops on a version change', async () => {
      const form = await drawnForm();
      grants.mockResolvedValueOnce(Response.json({ items: [], grantsAvailable: false }));
      expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind: 'UNAVAILABLE' });
      recognition.mockResolvedValueOnce(Response.json({ items: [{ ...current, version: 2 }] }));
      expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind: 'STALE' });
      expect(writes()).toHaveLength(0);
    });

    it('discards evidence after expiry and refuses subsequent requests without a read', async () => {
      const form = await drawnForm();
      const hourMs = 60 * 60 * 1000;
      const start = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        recognitionPreview.mockImplementationOnce(async () => {
          clock.mockReturnValue(start + hourMs);
          return Response.json(evidence);
        });
        expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind: 'EXPIRED' });
        expect(writes()).toHaveLength(1);
        gateway.mockClear();
        expect(await previewRecognitionRule(idle, form)).toStrictEqual({ kind: 'EXPIRED' });
        expect(gateway).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });
  });

  it('accepts a pre-preview stamp only with its original actor-bound review for a keyed retry', async () => {
    const form = await drawnForm();
    const submission = String(form.get('submission'));
    const replay = replayStamps('recognition-rule-create/v1').mint(
      admin,
      submission,
      'ORG-A',
      Date.now(),
      {
        WEB_CONSTRUCTION_IDEMPOTENCY_TTL_HOURS: 1,
        WEB_CONSTRUCTION_REPLAY_MARGIN_SECONDS: 60,
      },
    );
    form.set('replay', replay);
    const purpose = 'recognition-rule-review/v1';
    const tag = (...parts: unknown[]): string =>
      createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
        .update(JSON.stringify([purpose, ...parts]))
        .digest('base64url');
    const token = signPayload(
      admin,
      purpose,
      {
        // The signed request used the field order of the normalized draft.
        request: tag('request', 'USR-A', submission, replay, 0, {
          basis,
          levels,
          badges: badges.map(({ name, threshold, code }) => ({ name, threshold, code })),
        }),
        current: tag('current', submission, null),
      },
      60,
    );
    expect(await previewRecognitionRule({ kind: 'IDLE' }, form)).toStrictEqual({ kind: 'REFUSED' });
    expect(await submitRecognitionRule(form)).toBe('REFUSED');
    expect(await submitRecognitionRule(form, token + 'x')).toBe('REFUSED');
    expect(gateway).not.toHaveBeenCalled();
    recognitionWrite.mockResolvedValueOnce(Response.json(receipt, { status: 201 }));
    expect(await submitRecognitionRule(form, token)).toBe('CREATED');
    expect(writes()).toHaveLength(1);
    expect(new Headers(writes()[0]?.[1].headers).get('idempotency-key')).toBe(submission);
  });

  async function reviewed(form: FormData): Promise<RecognitionReview> {
    const review = await submitRecognitionRule(form);
    if (typeof review === 'string' || review.kind !== 'READY') throw new Error('Review refused');
    expect(writes()).toHaveLength(0);
    expect(revalidatePath).not.toHaveBeenCalled();
    gateway.mockClear();
    return review;
  }

  it('reviews normalized terms against only the current version and keeps badge identities private', async () => {
    const current = {
      ...receipt,
      version: 2,
      basis: 'REWARD_POINTS_CUMULATIVE',
      levels: [
        { name: 'آغاز', threshold: 1, rank: 1 },
        { name: 'قدیمی', threshold: 40, rank: 2 },
      ],
      badges: [
        { name: 'پیشین', code: 'TEST_A', threshold: 25 },
        { name: 'همراه', code: 'PRIVATE_REMOVED', threshold: 10 },
      ],
    };
    recognition.mockImplementation(async () => Response.json({ items: [current, receipt] }));
    const form = await drawnForm();
    const review = await reviewed(form);
    expect(review).toEqual({
      kind: 'READY',
      token: expect.any(String),
      basis,
      currentBasis: current.basis,
      levels: {
        items: [
          { ...levels[0], previous: { name: 'آغاز', threshold: 1 } },
          { ...levels[1], previous: null },
        ],
        removed: [{ name: 'قدیمی', threshold: 40 }],
      },
      badges: {
        items: [{ ...badges[0], previous: { name: 'پیشین', threshold: 25 } }],
        removed: [{ name: 'همراه', threshold: 10 }],
      },
    });
    const tokenBody = Buffer.from(review.token.split('.')[0]!, 'base64url').toString();
    expect(tokenBody).not.toMatch(/PRIVATE_REMOVED|TEST_A|USR-A|ORG-A|پیشین|همراه/u);
    recognitionWrite.mockResolvedValueOnce(
      Response.json({ ...receipt, version: 3 }, { status: 201 }),
    );
    expect(await submitRecognitionRule(form, review.token)).toBe('CREATED');
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(String(writes()[0]?.[1].body))).toEqual({
      expectedCurrentVersion: 2,
      basis,
      levels,
      badges,
    });
    recognition.mockImplementation(async () =>
      Response.json({ items: [{ ...receipt, version: 3 }, current] }),
    );
    expect(await submitRecognitionRule(form, review.token)).toBe('STALE');
    expect(writes()).toHaveLength(1);
    expect(revalidatePath).toHaveBeenCalledTimes(1);
  });

  it('reviews removal of every level and confirms the full 100-badge replacement', async () => {
    recognition.mockImplementation(async () => Response.json({ items: [receipt] }));
    const form = await drawnForm();
    const replacement = Array.from({ length: 100 }, (_, i) => ({
      name: `نشان ${i}`,
      code: `BADGE_${i}`,
      threshold: i,
    }));
    form.set('levels', '0');
    for (const key of [...form.keys()]) if (key.startsWith('levels.')) form.delete(key);
    form.set('badges', String(replacement.length));
    replacement.forEach((row, i) => {
      for (const [field, value] of Object.entries(row))
        form.set(`badges.${i}.${field}`, String(value));
    });
    const review = await reviewed(form);
    expect(review.levels).toEqual({ items: [], removed: levels });
    expect(review.badges).toEqual({
      items: replacement.map((row) => ({ ...row, previous: null })),
      removed: [{ name: 'همراه', threshold: 42 }],
    });
    recognitionWrite.mockResolvedValueOnce(
      Response.json({ ...receipt, version: 2, levels: [], badges: replacement }, { status: 201 }),
    );
    expect(await submitRecognitionRule(form, review.token)).toBe('CREATED');
    expect(writes()).toHaveLength(1);
    expect(JSON.parse(String(writes()[0]?.[1].body))).toEqual({
      expectedCurrentVersion: 1,
      basis,
      levels: [],
      badges: replacement,
    });
  });

  it('requires review again after edits, token tampering or substitution of another valid submission', async () => {
    const form = await drawnForm();
    const other = await drawnForm();
    const { token, currentBasis } = await reviewed(form);
    expect(currentBasis).toBeNull();
    expect(await submitRecognitionRule(other, token)).toBe('REFUSED');
    expect(await submitRecognitionRule(form, token + 'x')).toBe('REFUSED');
    expect(await submitRecognitionRule(form, '')).toBe('REFUSED');
    for (const [field, replacement] of [
      ['basis', 'REWARD_POINTS_CUMULATIVE'],
      ['levels.0.name', 'شروع'],
      ['levels.1.threshold', '۹۹'],
      ['badges.0.name', 'تازه'],
      ['badges.0.threshold', '۰'],
      ['badges.0.code', 'TEST_B'],
    ] as const) {
      const original = String(form.get(field));
      form.set(field, replacement);
      expect(await submitRecognitionRule(form, token)).toBe('REFUSED');
      form.set(field, original);
    }
    form.append('badges.0.code', 'TEST_B');
    expect(await submitRecognitionRule(form, token)).toBe('INVALID');
    expect(gateway).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('fails closed on a stale form, a changed baseline or an untrusted history before any write', async () => {
    const form = await drawnForm();
    recognition.mockImplementation(async () => Response.json({ items: [receipt] }));
    expect(await submitRecognitionRule(form)).toBe('STALE');
    expect(writes()).toHaveLength(0);
    const fresh = await drawnForm();
    const { token } = await reviewed(fresh);
    for (const items of [
      [],
      [{ ...receipt, version: 2 }, receipt],
      [{ ...receipt, badges: [{ ...badges[0], code: 'OTHER_CODE' }] }],
      [{ ...receipt, levels: [{ name: 'آغاز', rank: 1, threshold: 2 }] }],
    ]) {
      recognition.mockResolvedValueOnce(Response.json({ items }));
      expect(await submitRecognitionRule(fresh, token)).toBe('STALE');
    }
    recognition.mockResolvedValueOnce(Response.json({ items: [receipt, receipt] }));
    expect(await submitRecognitionRule(fresh, token)).toBe('UNAVAILABLE');
    recognition.mockResolvedValueOnce(
      Response.json({ items: [{ ...receipt, organizationId: 'ORG-B' }] }),
    );
    expect(await submitRecognitionRule(fresh, token)).toBe('UNAVAILABLE');
    expect(writes()).toHaveLength(0);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('does not extend the signed replay window when reviewing', async () => {
    const form = await drawnForm();
    const { token } = await reviewed(form);
    const hourMs = 60 * 60 * 1000;
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + hourMs);
    try {
      expect(await submitRecognitionRule(form, token)).toBe('EXPIRED');
      expect(gateway).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it('resumes recognition with the original signed submission only in the same session', async () => {
    const form = await drawnForm();
    const { token } = await reviewed(form);
    jest
      .mocked(currentSession)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        ...admin,
        csrfToken: 'new-login',
      });
    jest.mocked(missingSessionReason).mockResolvedValueOnce('SESSION_UNAVAILABLE');
    expect(await submitRecognitionRule(form, token)).toEqual({
      kind: 'REFUSED',
      reason: 'SESSION_UNAVAILABLE',
    });
    form.set('csrf', 'new-login');
    expect(await submitRecognitionRule(form, token)).toBe('REFUSED');
    expect(gateway).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
    form.set('csrf', admin.csrfToken);
    recognitionWrite.mockResolvedValueOnce(Response.json(receipt, { status: 201 }));
    expect(await submitRecognitionRule(form, token)).toBe('CREATED');
    expect(writes()).toHaveLength(1);
    expect(new Headers(writes()[0]?.[1].headers).get('idempotency-key')).toBe(
      form.get('submission'),
    );
    expect(revalidatePath).toHaveBeenCalledTimes(1);
  });

  it('sends one scoped identity on both SYSTEM_ADMIN attempts and reads back the new version', async () => {
    const form = await drawnForm();
    expect(form.get('expectedCurrentVersion')).toBe('0');
    const { token } = await reviewed(form);
    recognitionWrite.mockImplementation(async () => Response.json(receipt, { status: 201 }));
    expect(await submitRecognitionRule(form, token)).toBe('CREATED');
    expect(await submitRecognitionRule(form, token)).toBe('CREATED');
    expect(writes()).toHaveLength(2);
    const deadlines = writes().map(([, init]) =>
      new Headers(init.headers).get('idempotency-replay-deadline'),
    );
    expect(deadlines[1]).toBe(deadlines[0]);
    for (const [url, init] of writes()) {
      expect(String(url)).toBe(recognitionUrl);
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + admin.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(headers.get('idempotency-key')).toBe(form.get('submission'));
      expect(Number(headers.get('idempotency-replay-deadline'))).toBeGreaterThan(Date.now());
      expect(JSON.parse(String(init.body))).toEqual({
        expectedCurrentVersion: 0,
        basis,
        levels,
        badges,
      });
    }
    expect(revalidatePath).toHaveBeenCalledWith('/rewards/rules');
    recognition.mockImplementation(async () => Response.json({ items: [receipt] }));
    const html = await render();
    expect(html).toMatch(/نسخهٔ ۱.*جاری.*پیشرو.*حد نصاب ۹۰.*همراه.*حد نصاب ۴۲/u);
    expect((await drawnForm()).get('expectedCurrentVersion')).toBe('1');
  });

  it('sends the signed version seen by the administrator and reports stale writes', async () => {
    recognition.mockImplementation(async () => Response.json({ items: [receipt] }));
    const form = await drawnForm();
    const { token } = await reviewed(form);
    form.set('expectedCurrentVersion', '2');
    expect(await submitRecognitionRule(form, token)).toBe('REFUSED');
    expect(gateway).not.toHaveBeenCalled();
    form.set('expectedCurrentVersion', '1');
    recognitionWrite.mockResolvedValueOnce(
      Response.json({ code: 'OPTIMISTIC_LOCK_FAILED', message: 'stale' }, { status: 409 }),
    );
    expect(await submitRecognitionRule(form, token)).toBe('STALE');
    expect(JSON.parse(String(writes()[0]?.[1].body))).toMatchObject({ expectedCurrentVersion: 1 });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('rejects missing, duplicate, out-of-range, unordered or injected terms before dispatch', async () => {
    const form = await drawnForm();
    for (const field of ['basis', 'levels', 'badges', 'levels.0.threshold', 'badges.0.code']) {
      const original = String(form.get(field));
      form.delete(field);
      expect(await submitRecognitionRule(form)).toBe('INVALID');
      form.set(field, original);
    }
    for (const [key, value] of [
      ['basis', ''],
      ['levels', '51'],
      ['badges', '101'],
      ['levels.1.name', 'آغاز'],
      ['levels.1.threshold', '۰'],
      ['levels.0.threshold', '91'],
      ['badges.0.threshold', '-1'],
      ['badges.0.threshold', '۲.۵'],
      ['badges.0.threshold', '2147483648'],
      ['badges.0.code', 'x'],
      ['organizationId', 'ORG-B'],
      ['creditPerPointMinor', '1'],
    ] as const) {
      const original = form.get(key);
      form.set(key, value);
      expect(await submitRecognitionRule(form)).toBe('INVALID');
      if (original === null) form.delete(key);
      else form.set(key, original);
    }
    form.append('basis', basis);
    expect(await submitRecognitionRule(form)).toBe('INVALID');
    expect(gateway).not.toHaveBeenCalled();
  });

  it('binds CSRF, session, organization and role and rechecks the grant policy', async () => {
    const form = await drawnForm();
    const { token } = await reviewed(form);
    for (const field of ['csrf', 'submission', 'replay', 'expectedCurrentVersion']) {
      const original = String(form.get(field));
      form.delete(field);
      expect(await submitRecognitionRule(form)).toBe('REFUSED');
      expect(await submitRecognitionRule(form, token)).toBe('REFUSED');
      form.set(field, original);
    }
    jest.mocked(currentSession).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    expect(await submitRecognitionRule(form)).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
    expect(await submitRecognitionRule(form, token)).toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    for (const session of [
      member(),
      member(['UNION_ADMIN']),
      member(['SYSTEM_ADMIN']),
      member(['AUDITOR'], system),
      {
        ...admin,
        organizationId: 'ORG-B',
        accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
          ...system,
          sub: 'subject',
          rasta_uid: 'USR-A',
        }),
      },
    ]) {
      jest.mocked(currentSession).mockResolvedValue(session);
      expect(await submitRecognitionRule(form)).toBe('REFUSED');
      expect(await submitRecognitionRule(form, token)).toBe('REFUSED');
    }
    jest
      .mocked(currentSession)
      .mockResolvedValueOnce(member(['DRIVER'], { ...system, rasta_uid: 'USR-B' }));
    expect(await submitRecognitionRule(form, token)).toBe('REFUSED');
    expect(gateway).not.toHaveBeenCalled();
    jest.mocked(currentSession).mockResolvedValue(admin);
    grants.mockImplementation(async () =>
      Response.json({ items: [], grantsAvailable: false, purchasePostingAvailable: true }),
    );
    expect(await submitRecognitionRule(form)).toBe('UNAVAILABLE');
    expect(await submitRecognitionRule(form, token)).toBe('UNAVAILABLE');
    expect(await render()).not.toContain('ثبت نسخه برای همهٔ سازمان‌ها');
    expect(writes()).toHaveLength(0);
  });

  it('keeps the form hidden for readers and when the current history cannot be trusted', async () => {
    jest.mocked(currentSession).mockResolvedValue(member());
    expect(await render()).not.toContain('ثبت نسخه برای همهٔ سازمان‌ها');
    jest.mocked(currentSession).mockResolvedValue(admin);
    recognition.mockResolvedValueOnce(Response.json({ items: [receipt, receipt] }));
    expect(await render()).not.toContain('ثبت نسخه برای همهٔ سازمان‌ها');
  });

  it('never confirms a different version, actor, threshold or badge', async () => {
    const form = await drawnForm();
    const { token } = await reviewed(form);
    for (const change of [
      { version: 2 },
      { createdBy: 'USR-B' },
      { levels: [{ name: 'آغاز', threshold: 1, rank: 1 }] },
      { badges: [] },
    ]) {
      recognitionWrite.mockResolvedValueOnce(
        Response.json({ ...receipt, ...change }, { status: 201 }),
      );
      expect(await submitRecognitionRule(form, token)).toBe('UNCONFIRMED');
    }
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe('platform participation rule review and confirmation', () => {
  const admin = member(['DRIVER'], system);
  const title = 'ثبت نسخهٔ جدید شاخص مشارکت';
  const receipt = {
    ...latest,
    id: 'PRL_01ARZ3NDEKTSV4RRFFQ69G5FAV',
    createdBy: 'USR-A',
    version: 1,
    label: null,
  };
  const writes = () => gateway.mock.calls.filter(([, init]) => init.method === 'POST');
  beforeEach(() => {
    jest.mocked(currentSession).mockResolvedValue(admin);
    grants.mockImplementation(async () => Response.json({ items: [], grantsAvailable: true }));
  });

  async function draft(): Promise<FormData> {
    const section =
      (await render())
        .split('aria-labelledby="participation-rules"')[1]
        ?.split('aria-labelledby="recognition-rules"')[0] ?? '';
    expect(section).toContain(title);
    expect(section).toContain('بلافاصله برای همهٔ سازمان‌ها');
    expect(section).not.toMatch(/USR-A|PRL_|value="(EXCLUDED|UNLIMITED|CAPPED)" selected/u);
    const form = new FormData();
    for (const name of ['csrf', 'submission', 'replay', 'expectedCurrentVersion']) {
      const value = section.match(new RegExp(`name="${name}" value="([^"]+)"`))?.[1];
      if (!value) throw new Error('Missing ' + name);
      form.set(name, value);
    }
    form.set('windowDays', '۳۰');
    form.set('usage', 'UNLIMITED');
    form.set('usageWeight', '٥');
    form.set('maintenance', 'CAPPED');
    form.set('maintenanceWeight', '۱۲');
    form.set('maintenanceCap', '۲');
    gateway.mockClear();
    return form;
  }

  function approval(): FormData {
    const form = new FormData();
    form.set('csrf', admin.csrfToken);
    return form;
  }

  async function reviewed(form: FormData): Promise<string> {
    const review = await submitParticipationReview(form, null);
    if (review.kind !== 'READY') throw new Error(review.kind);
    return review.token;
  }

  describe('private participation preview', () => {
    const idle = { kind: 'IDLE' } as const;
    const asOf = '2026-10-01T10:00:00.000Z';
    const definition = {
      windowDays: 30,
      contributions: [{ triggerEvent: 'USAGE_RECORDED', weight: 5 }, latest.contributions[1]],
    };
    const current = {
      status: 'SCORED',
      window: { from: '2026-07-03T10:00:00.000Z', to: asOf },
      score: 40,
      breakdown: [{ ...usage, facts: 8, counted: 8, contribution: 40 }],
    };
    const work = { ...usage, facts: 4, counted: 4, contribution: 20 };
    const maintenance = { ...latest.contributions[1], facts: 7, counted: 2, contribution: 24 };
    const proposed = {
      status: 'SCORED',
      window: { from: '2026-09-01T10:00:00.000Z', to: asOf },
      score: 44,
      breakdown: [work, maintenance],
    };
    const absent = { status: 'NO_RULE', score: null, window: null, breakdown: [] };
    const evidence = {
      previewOnly: true,
      spendable: false,
      organizationId: 'ORG-A',
      userId: 'USR-A',
      currentVersion: previous.version,
      asOf,
      current,
      proposed,
    };
    const stale = { kind: 'STALE', draft: definition };

    beforeEach(() => {
      versions.mockImplementation(async () => Response.json({ items: [previous] }));
      participationPreview.mockImplementation(async () => Response.json(evidence));
    });

    afterEach(() => {
      expect(revalidatePath).not.toHaveBeenCalled();
      for (const [url] of writes()) expect(String(url)).toBe(versionsUrl + '/preview');
    });

    it('sends the normalized draft privately in active scope without a write key or approval', async () => {
      const form = await draft();
      const result = await submitParticipationPreview(idle, form);
      expect(result).toStrictEqual({ kind: 'PREVIEW', asOf, currentVersion: 2, current, proposed });
      expect(writes()).toHaveLength(1);
      const [, init] = writes()[0]!;
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + admin.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(headers.has('idempotency-key')).toBe(false);
      expect(headers.has('idempotency-replay-deadline')).toBe(false);
      expect(init.cache).toBe('no-store');
      expect(JSON.parse(String(init.body))).toStrictEqual({
        expectedCurrentVersion: 2,
        ...definition,
      });
      expect(await submitParticipationRule(approval(), JSON.stringify(result))).toEqual({
        kind: 'REFUSED',
      });
      expect(await submitParticipationReview(form, null)).toMatchObject({
        kind: 'READY',
        expectedCurrentVersion: 2,
        ...definition,
      });
      expect(writes()).toHaveLength(1);
    });

    it.each([
      ['۹۰', current.window.from, 8, true],
      ['۹۰', current.window.from, 9, false],
      ['۱۲۰', '2026-06-03T10:00:00.000Z', 9, true],
      ['۱۲۰', '2026-06-03T10:00:00.000Z', 7, false],
    ] as const)(
      'checks a %s-day window from %s with %i shared facts despite a new cap',
      async (days, from, facts, valid) => {
        const form = await draft();
        form.set('windowDays', days);
        form.set('usage', 'CAPPED');
        form.set('usageCap', '۴');
        const capped = {
          ...proposed,
          window: { from, to: asOf },
          breakdown: [{ ...work, facts, maxPerWindow: 4 }, maintenance],
        };
        participationPreview.mockResolvedValueOnce(
          Response.json({ ...evidence, proposed: capped }),
        );
        expect(await submitParticipationPreview(idle, form)).toStrictEqual(
          valid
            ? { kind: 'PREVIEW', asOf, currentVersion: 2, current, proposed: capped }
            : { kind: 'UNAVAILABLE' },
        );
      },
    );

    it('keeps a missing first rule distinct from zero counted events', async () => {
      versions.mockImplementation(async () => Response.json({ items: [] }));
      const form = await draft();
      form.set('maintenance', 'EXCLUDED');
      form.delete('maintenanceWeight');
      form.delete('maintenanceCap');
      const zero = {
        ...proposed,
        score: 0,
        breakdown: [{ ...usage, facts: 0, counted: 0, contribution: 0 }],
      };
      participationPreview.mockResolvedValueOnce(
        Response.json({
          ...evidence,
          currentVersion: 0,
          current: absent,
          proposed: zero,
        }),
      );
      expect(await submitParticipationPreview(idle, form)).toStrictEqual({
        kind: 'PREVIEW',
        asOf,
        currentVersion: 0,
        current: absent,
        proposed: zero,
      });
      expect(JSON.parse(String(writes()[0]![1].body))).toStrictEqual({
        expectedCurrentVersion: 0,
        windowDays: 30,
        contributions: [definition.contributions[0]],
      });
    });

    it('refuses other actors, tenants, auditors and insufficient roles before any read', async () => {
      const form = await draft();
      jest.mocked(currentSession).mockResolvedValueOnce(null);
      expect(await submitParticipationPreview(idle, form)).toStrictEqual({
        kind: 'REFUSED',
        reason: 'NO_SESSION',
      });
      for (const session of [
        member(),
        member(['SYSTEM_ADMIN']),
        member(['AUDITOR'], system),
        member(['DRIVER'], { ...system, rasta_uid: 'USR-B' }),
        {
          ...admin,
          organizationId: 'ORG-B',
          accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
            ...system,
            sub: 'subject',
            rasta_uid: 'USR-A',
          }),
        },
      ]) {
        jest.mocked(currentSession).mockResolvedValueOnce(session);
        expect(await submitParticipationPreview(idle, form)).toStrictEqual({ kind: 'REFUSED' });
      }
      expect(gateway).not.toHaveBeenCalled();
    });

    it('rejects altered credentials, duplicates, invalid terms and fields outside the draft', async () => {
      const form = await draft();
      for (const name of ['csrf', 'replay', 'submission', 'expectedCurrentVersion']) {
        const original = String(form.get(name));
        form.set(name, '7');
        expect(await submitParticipationPreview(idle, form)).toStrictEqual({ kind: 'REFUSED' });
        form.set(name, original);
      }
      for (const [name, value] of [
        ['userId', 'USR-B'],
        ['organizationId', 'ORG-B'],
        ['token', 'token'],
        ['approval', '1'],
        ['windowDays', '367'],
        ['usageWeight', '۰'],
        ['maintenanceCap', '-1'],
        ['usageCap', '1'],
      ] as const) {
        const original = form.get(name);
        form.set(name, value);
        expect(await submitParticipationPreview(idle, form)).toStrictEqual({ kind: 'INVALID' });
        if (original === null) form.delete(name);
        else form.set(name, original);
      }
      form.append('windowDays', '30');
      expect(await submitParticipationPreview(idle, form)).toStrictEqual({ kind: 'INVALID' });
      expect(gateway).not.toHaveBeenCalled();
    });

    it('rechecks capability and version, preserving only the local draft on a conflict', async () => {
      const form = await draft();
      grants.mockResolvedValueOnce(Response.json({ items: [], grantsAvailable: false }));
      expect(await submitParticipationPreview(idle, form)).toStrictEqual({ kind: 'UNAVAILABLE' });
      versions.mockResolvedValueOnce(new Response(null, { status: 403 }));
      expect(await submitParticipationPreview(idle, form)).toStrictEqual({ kind: 'REFUSED' });
      versions.mockResolvedValueOnce(Response.json({ items: [latest] }));
      expect(await submitParticipationPreview(idle, form)).toStrictEqual(stale);
      expect(writes()).toHaveLength(0);
      participationPreview.mockResolvedValueOnce(
        Response.json({ code: 'OPTIMISTIC_LOCK_FAILED', message: 'private' }, { status: 409 }),
      );
      expect(await submitParticipationPreview(idle, form)).toStrictEqual(stale);
      expect(writes()).toHaveLength(1);
    });

    it.each([
      ['different actor', { userId: 'USR-B' }],
      ['another tenant', { organizationId: 'ORG-B' }],
      ['incorrect version', { currentVersion: 3 }],
      ['spendable value', { spendable: true }],
      ['non-preview result', { previewOnly: false }],
      ['extra identifiers', { grantId: 'private' }],
      ['missing current rule', { current: absent }],
      ['unexpected current terms', { current: proposed }],
      ['incorrect current total', { current: { ...current, score: 41 } }],
      ['incorrect proposed total', { proposed: { ...proposed, score: 45 } }],
      ['different end instant', { asOf: proposed.window.from }],
      ['wrong window', { proposed: { ...proposed, window: current.window } }],
      [
        'wrong weight',
        {
          proposed: {
            ...proposed,
            score: 48,
            breakdown: [{ ...work, weight: 6, contribution: 24 }, maintenance],
          },
        },
      ],
      [
        'wrong cap',
        { proposed: { ...proposed, breakdown: [work, { ...maintenance, maxPerWindow: 3 }] } },
      ],
      [
        'uncapped calculation',
        {
          proposed: {
            ...proposed,
            score: 104,
            breakdown: [work, { ...maintenance, counted: 7, contribution: 84 }],
          },
        },
      ],
      ['duplicate event', { proposed: { ...proposed, score: 40, breakdown: [work, work] } }],
      [
        'private fact',
        {
          proposed: {
            ...proposed,
            breakdown: [work, { ...maintenance, sourceReference: 'private' }],
          },
        },
      ],
      [
        'more events in the shorter window',
        {
          proposed: {
            ...proposed,
            score: 69,
            breakdown: [{ ...work, facts: 9, counted: 9, contribution: 45 }, maintenance],
          },
        },
      ],
    ] as const)('discards the complete result on %s', async (_case, patch) => {
      participationPreview.mockResolvedValueOnce(Response.json({ ...evidence, ...patch }));
      expect(await submitParticipationPreview(idle, await draft())).toStrictEqual({
        kind: 'UNAVAILABLE',
      });
      expect(writes()).toHaveLength(1);
    });

    it.each([
      [401, 'UNAUTHENTICATED', 'REFUSED'],
      [403, 'FORBIDDEN', 'REFUSED'],
      [503, 'UPSTREAM_UNAVAILABLE', 'UNAVAILABLE'],
    ] as const)('returns no evidence or confirmation on HTTP %i', async (status, code, kind) => {
      participationPreview.mockResolvedValueOnce(
        Response.json({ ...evidence, code, message: 'private' }, { status }),
      );
      expect(await submitParticipationPreview(idle, await draft())).toStrictEqual({ kind });
    });

    it('never classifies a missed response as an unresolved write', async () => {
      participationPreview.mockRejectedValueOnce(new Error('private'));
      expect(await submitParticipationPreview(idle, await draft())).toStrictEqual({
        kind: 'UNAVAILABLE',
      });
      expect(writes()).toHaveLength(1);
    });

    it('rejects an expired stamp before a read or after a delayed answer', async () => {
      const form = await draft();
      const start = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
      try {
        participationPreview.mockImplementationOnce(async () => {
          clock.mockReturnValue(start + 60 * 60 * 1000);
          return Response.json(evidence);
        });
        expect(await submitParticipationPreview(idle, form)).toEqual({ kind: 'EXPIRED' });
        expect(writes()).toHaveLength(1);
        gateway.mockClear();
        expect(await submitParticipationPreview(idle, form)).toEqual({ kind: 'EXPIRED' });
        expect(gateway).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });
  });

  it('only accepts a legacy stamp for the same actor’s previously sealed keyed attempt', async () => {
    const form = await draft();
    const submission = String(form.get('submission'));
    form.set(
      'replay',
      replayStamps('participation-rule-create/v1').mint(admin, submission, 'ORG-A', Date.now(), {
        WEB_CONSTRUCTION_IDEMPOTENCY_TTL_HOURS: 1,
        WEB_CONSTRUCTION_REPLAY_MARGIN_SECONDS: 60,
      }),
    );
    const fields = Object.fromEntries(form);
    delete fields.csrf;
    const secret = createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
      .update(
        JSON.stringify([
          'rasta-web/participation-review/v1',
          admin.subject,
          admin.csrfToken,
          'ORG-A',
          'USR-A',
        ]),
      )
      .digest('base64url');
    const token = seal(fields, secret);
    expect(await submitParticipationPreview({ kind: 'IDLE' }, form)).toStrictEqual({
      kind: 'REFUSED',
    });
    expect(await submitParticipationReview(form, null)).toStrictEqual({ kind: 'REFUSED' });
    jest
      .mocked(currentSession)
      .mockResolvedValueOnce(member(['DRIVER'], { ...system, rasta_uid: 'USR-B' }));
    expect(await submitParticipationRule(approval(), token)).toStrictEqual({ kind: 'REFUSED' });
    expect(gateway).not.toHaveBeenCalled();
    expect(await submitParticipationReview(approval(), token)).toMatchObject({
      kind: 'READY',
      token,
    });
    versions.mockResolvedValueOnce(Response.json(receipt, { status: 201 }));
    expect(await submitParticipationRule(approval(), token)).toStrictEqual({
      kind: 'CREATED',
      version: 1,
    });
    expect(writes()).toHaveLength(1);
    expect(new Headers(writes()[0]![1].headers).get('idempotency-key')).toBe(submission);
  });

  it('replays a timeout from version zero with identical terms, key and deadline, confirming one version', async () => {
    const form = await draft();
    expect(form.get('expectedCurrentVersion')).toBe('0');
    const token = await reviewed(form);
    const body = {
      expectedCurrentVersion: 0,
      windowDays: 30,
      contributions: [{ triggerEvent: 'USAGE_RECORDED', weight: 5 }, latest.contributions[1]],
    };
    expect(await submitParticipationReview(approval(), token)).toEqual({
      kind: 'READY',
      token,
      ...body,
    });
    expect(gateway).not.toHaveBeenCalled();
    versions
      .mockResolvedValueOnce(new Response(null, { status: 504 }))
      .mockResolvedValueOnce(Response.json(receipt, { status: 201 }))
      .mockResolvedValueOnce(Response.json({ items: [receipt] }));
    expect(await submitParticipationRule(approval(), token)).toEqual({ kind: 'UNCONFIRMED' });
    jest.mocked(currentSession).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    jest.mocked(missingSessionReason).mockResolvedValue('SESSION_UNAVAILABLE');
    const refusal = { kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' };
    expect(await submitParticipationReview(approval(), token)).toEqual(refusal);
    expect(await submitParticipationRule(approval(), token)).toEqual(refusal);
    const changed = approval();
    changed.set('csrf', 'new-login');
    const newSession = { ...admin, csrfToken: 'new-login' };
    jest.mocked(currentSession).mockResolvedValueOnce(newSession).mockResolvedValueOnce(newSession);
    expect(await submitParticipationReview(changed, token)).toEqual({ kind: 'REFUSED' });
    expect(await submitParticipationRule(changed, token)).toEqual({ kind: 'REFUSED' });
    expect(writes()).toHaveLength(1);
    expect(revalidatePath).not.toHaveBeenCalled();
    expect(await submitParticipationRule(approval(), token)).toEqual({
      kind: 'CREATED',
      version: 1,
    });
    expect(writes()).toHaveLength(2);
    const deadlines = new Set<string | null>();
    for (const [url, init] of writes()) {
      expect(String(url)).toBe(versionsUrl);
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + admin.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(headers.get('idempotency-key')).toBe(form.get('submission'));
      const deadline = headers.get('idempotency-replay-deadline');
      deadlines.add(deadline);
      expect(Number(deadline)).toBeGreaterThan(Date.now());
      expect(JSON.parse(String(init.body))).toEqual(body);
    }
    expect(deadlines.size).toBe(1);
    expect(revalidatePath).toHaveBeenCalledTimes(1);
    expect(revalidatePath).toHaveBeenCalledWith('/rewards/rules');
    expect((await render()).match(/<h3[^>]*>نسخهٔ ۱<\/h3>/gu)).toHaveLength(1);
  });

  it('requires fresh review after a stale replacement and permits explicit exclusion', async () => {
    versions.mockResolvedValueOnce(Response.json({ items: [latest, previous] }));
    const first = await draft();
    const token = await reviewed(first);
    versions.mockResolvedValueOnce(
      Response.json({ code: 'OPTIMISTIC_LOCK_FAILED', message: 'stale' }, { status: 409 }),
    );
    expect(await submitParticipationRule(approval(), token)).toEqual({ kind: 'STALE' });
    expect(JSON.parse(String(writes()[0]?.[1].body))).toMatchObject({ expectedCurrentVersion: 3 });
    expect(revalidatePath).not.toHaveBeenCalled();
    versions.mockResolvedValueOnce(Response.json({ items: [{ ...latest, version: 4 }, latest] }));
    const fresh = await draft();
    expect(fresh.get('submission')).not.toBe(first.get('submission'));
    expect(fresh.get('expectedCurrentVersion')).toBe('4');
    fresh.set('usage', 'EXCLUDED');
    fresh.delete('usageWeight');
    fresh.set('windowDays', '366');
    fresh.set('maintenanceWeight', '1000');
    fresh.set('maintenanceCap', '100000');
    const contributions = [
      { triggerEvent: 'MAINTENANCE_COMPLETED', weight: 1000, maxPerWindow: 100000 },
    ];
    versions.mockResolvedValueOnce(
      Response.json({ ...receipt, version: 5, windowDays: 366, contributions }, { status: 201 }),
    );
    expect(await submitParticipationRule(approval(), await reviewed(fresh))).toEqual({
      kind: 'CREATED',
      version: 5,
    });
    expect(JSON.parse(String(writes()[0]?.[1].body))).toEqual({
      expectedCurrentVersion: 4,
      windowDays: 366,
      contributions,
    });
  });

  it('rejects absent, duplicate, inconsistent, extraneous or out-of-range terms before review', async () => {
    const form = await draft();
    for (const [key, value] of [
      ['windowDays', '367'],
      ['windowDays', '0'],
      ['usageWeight', '1001'],
      ['usageWeight', '1.5'],
      ['usage', 'EXCLUDED'],
      ['usageCap', '1'],
      ['maintenanceCap', '100001'],
      ['maintenanceCap', '0'],
      ['maintenance', 'UNLIMITED'],
      ['organizationId', 'ORG-B'],
      ['points', '1'],
      ['usage', ''],
    ] as const) {
      const original = form.get(key);
      form.set(key, value);
      expect(await submitParticipationReview(form, null)).toEqual({ kind: 'INVALID' });
      if (original === null) form.delete(key);
      else form.set(key, original);
    }
    form.append('maintenanceCap', '2');
    expect(await submitParticipationReview(form, null)).toEqual({ kind: 'INVALID' });
    form.delete('maintenanceCap');
    expect(await submitParticipationReview(form, null)).toEqual({ kind: 'INVALID' });
    for (const key of ['usage', 'maintenance']) {
      form.set(key, 'EXCLUDED');
      form.delete(key + 'Weight');
    }
    expect(await submitParticipationReview(form, null)).toEqual({ kind: 'INVALID' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('requires CSRF, a purpose-bound version, an unmodified review and the same authorized actor and scope', async () => {
    const form = await draft();
    const token = await reviewed(form);
    for (const field of ['csrf', 'submission', 'replay', 'expectedCurrentVersion']) {
      const original = String(form.get(field));
      form.set(field, '8');
      expect(await submitParticipationReview(form, null)).toEqual({ kind: 'REFUSED' });
      form.set(field, original);
    }
    expect(await submitParticipationRule(new FormData(), token)).toEqual({ kind: 'REFUSED' });
    expect(await submitParticipationRule(approval(), 'invalid')).toEqual({ kind: 'REFUSED' });
    expect(await submitParticipationRule(form, token)).toEqual({ kind: 'REFUSED' });
    jest.mocked(currentSession).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    const ended = { kind: 'REFUSED', reason: 'NO_SESSION' };
    expect(await submitParticipationReview(approval(), token)).toEqual(ended);
    expect(await submitParticipationRule(approval(), token)).toEqual(ended);
    for (const session of [
      member(),
      member(['UNION_ADMIN']),
      member(['SYSTEM_ADMIN']),
      member(['AUDITOR'], system),
      member(['DRIVER'], { ...system, rasta_uid: 'USR-B' }),
      {
        ...admin,
        organizationId: 'ORG-B',
        accessToken: actingAccessToken('ORG-B', ['DRIVER'], {
          ...system,
          sub: 'subject',
          rasta_uid: 'USR-A',
        }),
      },
    ]) {
      jest.mocked(currentSession).mockResolvedValue(session);
      expect(await submitParticipationReview(approval(), token)).toEqual({ kind: 'REFUSED' });
      expect(await submitParticipationRule(approval(), token)).toEqual({ kind: 'REFUSED' });
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('never restores or posts an expired participation review', async () => {
    const token = await reviewed(await draft());
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600000);
    try {
      expect(await submitParticipationReview(approval(), token)).toEqual({ kind: 'EXPIRED' });
      expect(await submitParticipationRule(approval(), token)).toEqual({ kind: 'EXPIRED' });
      expect(gateway).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('hides controls for readers and untrusted history, rechecking grants before dispatch', async () => {
    const token = await reviewed(await draft());
    jest.mocked(currentSession).mockResolvedValue(member());
    expect(await render()).not.toContain(title);
    jest.mocked(currentSession).mockResolvedValue(admin);
    versions.mockResolvedValueOnce(Response.json({ items: [latest, latest] }));
    expect(await render()).not.toContain(title);
    for (const grantsAvailable of [false, undefined, 'true']) {
      grants.mockImplementation(async () =>
        Response.json({ items: [], grantsAvailable, purchasePostingAvailable: true }),
      );
      expect(await render()).not.toContain(title);
      expect(await submitParticipationRule(approval(), token)).toEqual({ kind: 'UNAVAILABLE' });
    }
    expect(writes()).toHaveLength(0);
  });

  it('never confirms a different version, actor, scope, window, weight or cap', async () => {
    const token = await reviewed(await draft());
    for (const change of [
      { version: 2 },
      { createdBy: 'USR-B' },
      { organizationId: 'ORG-B' },
      { windowDays: 7 },
      { contributions: [{ ...usage, weight: 6 }, latest.contributions[1]] },
      { contributions: [usage, { ...latest.contributions[1], maxPerWindow: null }] },
    ]) {
      versions.mockResolvedValueOnce(Response.json({ ...receipt, ...change }, { status: 201 }));
      expect(await submitParticipationRule(approval(), token)).toEqual({ kind: 'UNCONFIRMED' });
    }
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
