/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { expectNotDisclosed } from '@rasta/testing';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type * as Transport from '@/server/credential-fetch';
import { credentialFetch } from '@/server/credential-fetch';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import { fetchMyIssuance, type IssuanceHistory, issuanceRefresh } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { signPayload } from '@/server/signed-payload';
import { mintSubmissionId } from '@/server/submission';
import { nonStandardSpelling } from '@/test/orthography';
import { actingAccessToken } from '@/test/session-token';
import {
  submitIssuanceRevocations,
  submitIssuanceLookup,
  submitIssuanceOutcomes,
  submitIssuanceReceipt,
  submitIssuanceStatements,
  type IssuanceReceiptsActionResult,
} from './actions';
import {
  rewardsUrl,
  issuanceUrl,
  issued,
  issuedStatement,
  revoked,
  reversedStatement,
  summary,
  fixture,
  mixed,
  empty,
  member,
} from '@/test/reward-issuance';
import {
  absentOutcome,
  beforeReversal,
  cappedCompensatedPageUrl,
  cappedPageUrl,
  cappedRetainedPageUrl,
  compensatedPageUrl,
  firstIssuanceOutcomes,
  firstRevocations,
  firstRevokedOutcomes,
  issuanceOutcomesUrl,
  issuancePageUrl,
  issuanceResponse,
  issuedAfterCompensation,
  issuedBreakdown,
  lastRevocations,
  lastRevokedOutcomes,
  preAwardRevocation,
  retainedPageUrl,
  reversedBreakdown,
  revocationsUrl,
  revokedOutcomesUrl,
  stubReads,
} from './__tests__/issuance-history.fixture';
import RewardsPage from './page';

jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only-issuance-context',
  }),
}));
jest.mock('@/server/credential-fetch', () => ({
  ...jest.requireActual<typeof Transport>('@/server/credential-fetch'),
  credentialFetch: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('not found');
  },
  useRouter: () => ({ refresh: jest.fn() }),
}));

const gateway = jest.mocked(credentialFetch);
const purchasesUrl = rewardsUrl + '?triggerEvent=ORDER_COMPLETED&includeReservedPoints=true';
const originalProfile = process.env.RASTA_PROVINCE_PROFILE;
beforeAll(() => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
    provinceId: 'test',
    modules: ['insurance', 'rewards'],
  });
});
afterAll(() => {
  if (originalProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = originalProfile;
});
beforeEach(() => {
  gateway.mockReset();
  jest.mocked(currentSession).mockReset();
});

describe('tenant scope of the rewards fixtures', () => {
  it('serves issuance, balance and purchases for the validated organization', async () => {
    const organizationId = 'ORG-B';
    stubReads(gateway, member(organizationId), fixture, 200);
    const issuance = await gateway(issuancePageUrl, {});
    const rewards = await gateway(rewardsUrl, {});
    expect(issuance.status).toBe(200);
    expect(await issuance.json()).toEqual(fixture);
    expect(rewards.status).toBe(200);
    expect(await rewards.json()).toMatchObject({
      balance: { organizationId, totalPoints: 57 },
      rewards: [{ organizationId, triggerEvent: 'ORDER_COMPLETED', points: 43 }],
    });
  });

  it.each<[string, WebSession]>([
    ['no pinned organization', { ...member(), organizationId: null }],
    ['a lost tenant grant', { ...member(), organizationId: 'ORG-B' }],
  ])('withholds all rewards for %s', async (_reason, session) => {
    stubReads(gateway, session, fixture, 200);
    for (const url of [issuancePageUrl, rewardsUrl]) {
      const response = await gateway(url, {});
      expect(response.status).toBe(403);
      expect(await response.text()).toBe('{}');
    }
  });
});

const unavailableDetail = {
  kind: 'unavailable',
  retryHref: expect.stringMatching(/^\/rewards\?issuanceRef=[\w-]+\.[\w-]+&ctx=[\w-]+#issuance$/),
};

function lookupForm(reference = issued.issuanceId, session = member()): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, session.csrfToken);
  form.set(SUBMISSION_FIELD, mintSubmissionId(session));
  form.set('issuanceReference', reference);
  return form;
}

type IssuanceResponses = { outcome?: Response; prefix?: Response };

async function render(
  session: WebSession,
  data: unknown,
  status = 200,
  query: Record<string, string | string[]> = { ctx: pageContext(member()) },
  responses: IssuanceResponses = {},
): Promise<string> {
  jest.mocked(currentSession).mockResolvedValue(session);
  stubReads(gateway, session, data, status);
  if (responses.outcome || responses.prefix) {
    const read = gateway.getMockImplementation();
    if (!read) throw new Error('Missing fixture reader');
    gateway.mockImplementation(async (...args) => {
      const url = String(args[0]);
      if (responses.outcome && url === issuanceUrl + '/outcome') return responses.outcome;
      if (responses.prefix && url === issuancePageUrl) return responses.prefix;
      return read(...args);
    });
  }
  const html = renderToStaticMarkup(await RewardsPage({ searchParams: Promise.resolve(query) }));
  expect(nonStandardSpelling(html)).toBeNull();
  expectNotDisclosed(html, [
    ...mixed.history.map((row) => row.issuanceId),
    'private-order',
    'issuanceId',
    '990001',
    '۹۹۰٬۰۰۱',
    'ریال',
  ]);
  expect(html).toContain('>۵۷</dd>');
  const recent = html.split('aria-labelledby="recent-grants"')[1]?.split('</section>')[0];
  expect(recent).toContain('امتیاز خرید');
  expect(recent).toContain('۴۳ امتیاز');
  expect(recent).not.toMatch(/۱۴٬۳۴۶|۱۲٬۳۴۵|۲٬۰۰۱/);
  return html;
}

function purchaseRetry(html: string): URL {
  const href = html.match(/href="([^"]*)"[^>]*>تلاش دوباره<\/a>/)?.[1];
  if (!href) throw new Error('Missing purchase retry');
  return new URL(href.replaceAll('&amp;', '&'), 'https://portal.test');
}

function issuanceSection(html: string): string {
  const section = html.split('aria-labelledby="issuance"')[1]?.split('</section>')[0];
  if (!section) throw new Error('Missing issuance section');
  return section;
}

function filterQuery(section: string, value: string | null): Record<string, string> {
  const links = Array.from(
    section.matchAll(/href="([^"]*#issuance)"/g),
    ([, href]) => new URL(String(href).replaceAll('&amp;', '&'), 'https://portal.test'),
  );
  const link = links.find((url) => url.searchParams.get('issuance') === value);
  if (!link) throw new Error('Missing issuance filter link');
  expect(link.pathname).toBe('/rewards');
  const query = Object.fromEntries(link.searchParams);
  expect(query).toEqual(value ? { issuance: value, ctx: pageContext(member()) } : {});
  return query;
}

it('keeps exact signed simulation totals and revoked rows separate from the rewards balance', async () => {
  const html = await render(member(), fixture);
  const section = issuanceSection(html);
  expect(section).toContain('شبیه‌سازی');
  expect(section).toContain('قابل خرج یا تبدیل به اعتبار نیستند');
  expect(section).toMatch(
    /۱۴٬۳۴۶.*−۲٬۰۰۱.*۱۲٬۳۴۵.*صدور ۱.*۱۲٬۳۴۵.*صدور ۲ \(باطل‌شده\).*۲٬۰۰۱.*−۲٬۰۰۱.*>۰</,
  );
  expect(section).not.toMatch(/۵۷|۴۳ امتیاز/);
  const result = await fetchMyIssuance(member());
  expect(result).toStrictEqual({
    kind: 'OK',
    data: {
      summary,
      history: [
        {
          originalPoints: 12345,
          compensationPoints: 0,
          remainingPoints: 12345,
          matchKey: expect.any(String),
          recheckRef: expect.any(String),
        },
        {
          originalPoints: 2001,
          compensationPoints: -2001,
          remainingPoints: 0,
          matchKey: expect.any(String),
          recheckRef: expect.any(String),
        },
      ],
    },
  });
  if (result?.kind !== 'OK') throw new Error('Expected issuance history');
  for (const { recheckRef } of result.data.history) {
    const envelope = Buffer.from(recheckRef.split('.')[0]!, 'base64url').toString();
    expect(JSON.parse(envelope)).toStrictEqual({
      exp: expect.any(Number),
      sealed: expect.any(String),
    });
    expectNotDisclosed(envelope, [
      issued.issuanceId,
      revoked.issuanceId,
      'USR-TEST',
      'ORG-A',
      'originalPoints',
    ]);
  }
});

it('matches renewed seals only within one login and never accepts a match key as a detail proof', async () => {
  async function rows(session: WebSession): Promise<IssuanceHistory['history']> {
    stubReads(gateway, session, fixture, 200);
    const result = await fetchMyIssuance(session);
    if (result?.kind !== 'OK') throw new Error('Expected issuance history');
    return result.data.history;
  }
  const session = member();
  const history = await rows(session);
  const first = history[0]!;
  const renewed = (await rows(session))[0]!;
  expect(renewed.recheckRef).not.toBe(first.recheckRef);
  expect(renewed.matchKey).toBe(first.matchKey);
  expect(first.matchKey).not.toBe(history[1]!.matchKey);
  expectNotDisclosed(first.matchKey, [
    issued.issuanceId,
    session.subject,
    session.csrfToken,
    'USR-TEST',
    'ORG-A',
  ]);
  for (const other of [
    member('ORG-B'),
    { ...session, csrfToken: 'new-login' },
    { ...session, issuedAt: session.issuedAt + 1 },
    {
      ...session,
      accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
        sub: 'subject',
        rasta_uid: 'USR-OTHER',
      }),
    },
  ]) {
    expect((await rows(other))[0]!.matchKey).not.toBe(first.matchKey);
  }
  gateway.mockClear();
  jest.mocked(currentSession).mockResolvedValue(session);
  expect(await submitIssuanceLookup(recheckForm(first.matchKey, session))).toEqual({
    kind: 'forbidden',
  });
  expect(gateway).not.toHaveBeenCalled();
});

it('separates page-local retained awards from the whole-history reversal query', async () => {
  const all = issuanceSection(await render(member(), mixed));
  expect(all).toContain('همه (۴)');
  expect(all).toContain('با امتیاز باقی‌مانده (۲)');
  expect(all).toContain('باطل‌شده با کسر کامل امتیاز (۲)');
  expect(all).not.toContain('مورد انتخاب‌شده');
  const retained = issuanceSection(
    await render(member(), mixed, 200, filterQuery(all, 'retained')),
  );
  const compensated = issuanceSection(
    await render(
      member(),
      { ...mixed, history: mixed.history.filter((row) => row.compensationPoints < 0) },
      200,
      filterQuery(retained, 'compensated'),
    ),
  );
  for (const section of [retained, compensated]) {
    expect(section).toMatch(/کل سابقه.*۱۴٬۵۰۰.*−۲٬۱۰۰.*۱۲٬۴۰۰.*۲ مورد انتخاب‌شده/);
    expect(section).toContain('جزئیات ۲ مورد صدور');
  }
  expect(retained).toMatch(/مورد انتخاب‌شده.*۱۲٬۴۰۰.*>۰<.*۱۲٬۴۰۰.*<details open/);
  expect(retained).toMatch(/صدور ۱<.*۱۲٬۳۴۵.*صدور ۳<.*۵۵/);
  expect(retained).not.toMatch(/صدور [۲۴]|۲٬۰۰۱|۹۹/);
  expect(compensated).toMatch(/مورد انتخاب‌شده.*۲٬۱۰۰.*−۲٬۱۰۰.*>۰<.*<details open/);
  expect(compensated).toMatch(/صدور ۱ \(باطل‌شده\).*−۲٬۰۰۱.*صدور ۲ \(باطل‌شده\).*−۹۹/);
  expect(compensated).not.toMatch(/صدور [۳۴]|۱۲٬۳۴۵|۵۵/);
  expect(
    gateway.mock.calls
      .filter(([url]) => String(url).includes('/issuance'))
      .map(([url]) => String(url)),
  ).toEqual([issuancePageUrl, issuancePageUrl, compensatedPageUrl]);
});

it('shows zero matches without losing the full summary and resets through the all link', async () => {
  const single = {
    source: 'FIXTURE',
    history: [issued],
    summary: { originalPoints: '12345', compensationPoints: '0', remainingPoints: '12345' },
  };
  const all = issuanceSection(await render(member(), single));
  const none = issuanceSection(
    await render(member(), { ...single, history: [] }, 200, filterQuery(all, 'compensated')),
  );
  expect(none).toMatch(/کل سابقه.*۱۲٬۳۴۵.*۰ مورد انتخاب‌شده.*>۰<.*>۰<.*>۰</);
  expect(none).toContain('موردی با این فیلتر پیدا نشد');
  expect(none).not.toMatch(/<details|هنوز امتیازی/);
  const reset = issuanceSection(await render(member(), single, 200, filterQuery(none, null)));
  expect(reset).toEqual(all);
  expect(reset).toContain('صدور ۱');
});

it('preserves fully compensated issuance history through an empty retained filter and reset', async () => {
  const fullyCompensated = {
    ...mixed,
    history: mixed.history.filter((row) => row.compensationPoints < 0),
    summary: { originalPoints: '2100', compensationPoints: '-2100', remainingPoints: '0' },
  };
  const all = issuanceSection(await render(member(), fullyCompensated));
  const retained = issuanceSection(
    await render(member(), fullyCompensated, 200, filterQuery(all, 'retained')),
  );
  const fullTotals = /کل سابقه.*>۲٬۱۰۰<.*>−۲٬۱۰۰<.*>۰</;
  expect(retained).toMatch(fullTotals);
  expect(retained).toContain('با امتیاز باقی‌مانده (۰)');
  expect(retained).toContain('باطل‌شده با کسر کامل امتیاز (۲)');
  expect(retained).toMatch(/۰ مورد انتخاب‌شده.*>۰<.*>۰<.*>۰</);
  expect(retained).toContain('موردی با این فیلتر پیدا نشد');
  expect(retained).not.toMatch(/<details|هنوز امتیازی|باطل‌شده\)/);

  const reset = issuanceSection(
    await render(member(), fullyCompensated, 200, filterQuery(retained, null)),
  );
  expect(reset).toEqual(all);
  expect(reset).toMatch(fullTotals);
  expect(reset).toContain('جزئیات ۲ مورد صدور');
  expect(reset).toMatch(
    /صدور ۱ \(باطل‌شده\).*۲٬۰۰۱.*−۲٬۰۰۱.*>۰<.*صدور ۲ \(باطل‌شده\).*۹۹.*−۹۹.*>۰</,
  );
});

it('ignores unknown, repeated and stale filter values without reflecting them', async () => {
  for (const query of [
    { ctx: pageContext(member()), issuance: issued.issuanceId },
    { ctx: pageContext(member()), issuance: ['retained', 'compensated'] },
    { ctx: pageContext(member('ORG-B')), issuance: 'compensated' },
  ]) {
    const section = issuanceSection(await render(member(), fixture, 200, query));
    expect(section).toMatch(/صدور ۱.*صدور ۲/);
    expect(section).not.toContain('مورد انتخاب‌شده');
  }
});

it('hides the filters and skips the issuance read when insurance is disabled', async () => {
  const profile = process.env.RASTA_PROVINCE_PROFILE;
  try {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'test',
      modules: ['rewards'],
    });
    await jest.isolateModulesAsync(async () => {
      const { renderToStaticMarkup: renderIsolated } = await import('react-dom/server');
      const { default: page } = await import('./page');
      const { currentSession: session } = await import('@/server/current-session');
      const { credentialFetch: request } = await import('@/server/credential-fetch');
      jest.mocked(session).mockResolvedValue(member());
      stubReads(jest.mocked(request), member(), fixture, 200);
      const searchParams = Promise.resolve({ ctx: pageContext(member()), issuance: 'retained' });
      const html = renderIsolated(await page({ searchParams }));
      expect(html).toContain('>۵۷</dd>');
      expect(html).not.toMatch(/issuance|فیلتر سابقهٔ صدور|۱۴٬۳۴۶/);
      const { submitIssuanceLookup: submit } = await import('./actions');
      expect(await submit(lookupForm())).toStrictEqual({ kind: 'forbidden' });
      expect(
        jest.mocked(request).mock.calls.some(([url]) => String(url).includes('/issuance')),
      ).toBe(false);
    });
  } finally {
    if (profile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
    else process.env.RASTA_PROVINCE_PROFILE = profile;
  }
});

it('drops previous awards on a tenant switch and makes a fresh, scoped GET even with a stale context', async () => {
  const sessions = [member(), member('ORG-B')];
  expect(await render(member(), fixture)).toContain('۱۴٬۳۴۶');
  const html = await render(member('ORG-B'), empty);
  expect(html).toContain('هنوز امتیازی برای صدور بیمه‌نامه ثبت نشده است');
  expect(html).not.toMatch(/۱۴٬۳۴۶|۱۲٬۳۴۵|۲٬۰۰۱|باطل‌شده/);
  const reads = gateway.mock.calls.filter(([url]) => String(url) === issuancePageUrl);
  expect(reads).toHaveLength(2);
  reads.forEach(([, init], i) => {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + sessions[i]?.accessToken);
    expect(headers.get('x-organization-id')).toBe(sessions[i]?.organizationId);
  });
});

it.each([400, 401, 403, 404, 408, 429, 502, 503, 504])(
  'does not present a missing or denied simulation as zero (%i)',
  async (status) => {
    const html = await render(member(), fixture, status);
    expect(html).toContain(
      status === 403 || status === 404
        ? 'سابقهٔ شبیه‌سازی در دسترس نیست'
        : 'دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد',
    );
    expect(html.includes('name="issuanceReference"')).toBe(
      [408, 429, 502, 503, 504].includes(status),
    );
    expect(html.includes('نمایش ابطال‌ها بدون شناسهٔ صدور')).toBe(
      [408, 429, 502, 503, 504].includes(status),
    );
    expect(html).not.toMatch(/هنوز امتیازی برای صدور|جمع امتیازهای صدور|۱۴٬۳۴۶/);
  },
);

it('keeps the confirmed issuance posting visible when offset evidence is unavailable', async () => {
  const section = issuanceSection(
    await render(member(), {
      ...fixture,
      history: [
        {
          issuanceId: revoked.issuanceId,
          originalPoints: revoked.originalPoints,
        },
      ],
      summary: { originalPoints: reversedBreakdown.originalPoints },
    }),
  );
  expect(section).not.toContain('اصلاح بابت ابطال</dt><dd><bdi dir="ltr">۰</bdi>');
  expect(section).toMatch(/صدور ۱[^<]*<\/h4>.*امتیاز اولیه<\/dt><dd>۲٬۰۰۱<\/dd>/);
});

const originalIssued = { issuanceId: issued.issuanceId, originalPoints: issued.originalPoints };
const originalRevoked = { issuanceId: revoked.issuanceId, originalPoints: revoked.originalPoints };
const originalOnly = {
  source: 'FIXTURE',
  history: [originalIssued, originalRevoked],
  summary: { originalPoints: summary.originalPoints },
};

describe('issuance during a purchase history outage', () => {
  const session = member();
  const query = { ctx: pageContext(session), history: 'purchases' };

  async function show({
    actor = session,
    params = query,
    purchases = 503,
    issuance = 200,
    data = fixture,
  }: {
    actor?: WebSession;
    params?: Record<string, string>;
    purchases?: number;
    issuance?: number;
    data?: unknown;
  } = {}): Promise<string> {
    jest.mocked(currentSession).mockResolvedValue(actor);
    gateway.mockImplementation(async (url) => {
      if (String(url) === issuancePageUrl) return Response.json(data, { status: issuance });
      if (String(url) === purchasesUrl || String(url) === rewardsUrl)
        return Response.json({ message: 'private-outage' }, { status: purchases });
      return Response.json({}, { status: 403 });
    });
    const html = renderToStaticMarkup(await RewardsPage({ searchParams: Promise.resolve(params) }));
    expect(nonStandardSpelling(html)).toBeNull();
    expect(html).toContain('دریافت امتیازها ممکن نشد');
    expect(html).toContain('تلاش دوباره');
    expectNotDisclosed(html, [
      'private-outage',
      issued.issuanceId,
      revoked.issuanceId,
      'موجودی فعلی امتیازهای من',
      'ریال',
    ]);
    return html;
  }

  afterEach(() => {
    for (const [, init] of gateway.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
    }
  });

  it('keeps the scoped award and full offset alongside the purchase 503 and retry', async () => {
    const section = issuanceSection(await show());
    expect(section).toContain('قابل خرج یا تبدیل به اعتبار نیستند');
    expect(section).toMatch(/صدور ۱.*۱۲٬۳۴۵.*صدور ۲ \(باطل‌شده\).*۲٬۰۰۱.*−۲٬۰۰۱.*>۰</);
    expect(gateway.mock.calls.map(([url]) => String(url))).toContain(purchasesUrl);
    const reads = gateway.mock.calls.filter(([url]) => String(url) === issuancePageUrl);
    expect(reads).toHaveLength(1);
    const headers = new Headers(reads[0]?.[1].headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
  });

  it('keeps an original-only posting without inventing an offset on a bare link', async () => {
    const section = issuanceSection(await show({ params: {}, data: originalOnly }));
    expect(section).toContain('۱۲٬۳۴۵');
    expect(section).toContain('وضعیت ابطال مشخص نیست');
    expect(section).toContain('name="issuanceReference"');
    expect(section).not.toMatch(/−۲٬۰۰۱|مشاهدهٔ رسید کسر امتیاز/);
  });

  it('keeps the first-page filter on a retry without a purchase scope', async () => {
    const params = { ctx: query.ctx, issuance: 'retained' };
    const target = purchaseRetry(await show({ params }));
    expect(target.pathname + target.hash).toBe('/rewards');
    expect(Object.fromEntries(target.searchParams)).toEqual(params);
  });

  it('drops raw issuance input from the purchase retry', async () => {
    const params = { ...query, issuance: issued.issuanceId, issuanceRef: revoked.issuanceId };
    expect(Object.fromEntries(purchaseRetry(await show({ params })).searchParams)).toEqual(query);
  });

  it('offers an independent lookup and history retry during dual 503s without assuming totals', async () => {
    const html = await show({ issuance: 503, params: { ...query, issuance: 'retained' } });
    expect(Object.fromEntries(purchaseRetry(html).searchParams)).toEqual(query);
    const section = issuanceSection(html);
    expect(section).toContain('name="issuanceReference"');
    expect(section).toContain('می‌توانید امتیاز هر صدور را جداگانه بررسی کنید');
    expect(section).toContain('تلاش دوباره برای همین صفحه');
    expect(section).not.toMatch(/جمع امتیاز|هنوز امتیازی|<dd|۱۲٬۳۴۵|۲٬۰۰۱|۱۴٬۳۴۶/);
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual(
      expect.arrayContaining([purchasesUrl, issuancePageUrl]),
    );
  });

  it.each([
    ['denied issuance', { issuance: 403 }],
    ['invalid issuance request', { issuance: 400 }],
    ['expired purchase authorization', { purchases: 401 }],
    ['invalid purchase request', { purchases: 400 }],
    ['invalid context', { params: { ...query, ctx: 'invalid' } }],
    ['switched organization', { actor: member('ORG-B') }],
  ] as const)(
    'blocks sealed detail and lookup during outages with %s',
    async (_reason, options) => {
      const issuanceRef = await awardReference();
      gateway.mockClear();
      const params = { ...('params' in options ? options.params : query), issuanceRef };
      const html = await show({ issuance: 503, ...options, params });
      expect(html).not.toMatch(/name="issuanceReference"|امتیاز آزمایشی این صدور|۱۲٬۳۴۵|۲٬۰۰۱/);
      expect(html).not.toContain(issuanceRef);
    },
  );

  it.each(['invalid', 'foreign'])(
    'rejects a %s reference even with a fresh context and dual 503s',
    async (reason) => {
      const actor = reason === 'foreign' ? member('ORG-B') : session;
      const issuanceRef = reason === 'foreign' ? await awardReference() : 'invalid';
      gateway.mockClear();
      const params = { ...query, ctx: pageContext(actor), issuanceRef };
      const section = issuanceSection(await show({ actor, params, issuance: 503 }));
      expect(section).toContain('دسترسی به سابقهٔ صدور تأیید نشد');
      expect(section).not.toMatch(/امتیاز آزمایشی این صدور|<dd|جمع امتیاز/);
    },
  );

  it.each([
    ['denied issuance', { issuance: 403 }],
    ['expired purchase authorization', { purchases: 401 }],
    ['foreign organization link', { actor: member('ORG-B') }],
    ['raw page identifier', { params: { ...query, issuancePage: issued.issuanceId } }],
    [
      'unverified offset',
      { data: { ...fixture, summary: { ...summary, compensationPoints: '0' } } },
    ],
  ] as const)(
    'withholds both postings and issuance retry context for %s',
    async (_reason, options) => {
      const params = { ...('params' in options ? options.params : query), issuance: 'retained' };
      const html = await show({ ...options, params });
      expect(html).not.toMatch(/۱۲٬۳۴۵|۲٬۰۰۱|۱۴٬۳۴۶|name="issuanceReference"/);
      expect(Object.fromEntries(purchaseRetry(html).searchParams)).toEqual(
        'actor' in options ? {} : query,
      );
    },
  );

  it('keeps a purchase denial closed even if issuance succeeds', async () => {
    await expect(show({ purchases: 403 })).rejects.toThrow('not found');
  });

  it('rejects a lost organization grant before reading either history', async () => {
    await expect(show({ actor: { ...session, organizationId: 'ORG-B' } })).rejects.toThrow(
      'not found',
    );
    expect(gateway).not.toHaveBeenCalled();
  });
});

it.each([
  {
    issuanceId: issued.issuanceId,
    outcome: {
      ...issuedBreakdown,
      grantPoints: issuedStatement.originalPoints,
      capReductionPoints: '0',
    },
    display: /۱۲٬۳۴۵.*>۰<.*۱۲٬۳۴۵.*>۰<.*۱۲٬۳۴۵/,
  },
  {
    issuanceId: issued.issuanceId,
    outcome: issuedBreakdown,
    display: /۱۵٬۰۰۰.*−۲٬۶۵۵.*۱۲٬۳۴۵.*>۰<.*۱۲٬۳۴۵/,
  },
  {
    issuanceId: revoked.issuanceId,
    outcome: reversedBreakdown,
    display: /۵٬۰۰۰.*−۲٬۹۹۹.*۲٬۰۰۱.*−۲٬۰۰۱.*>۰</,
  },
])(
  'reopens only the verified outcome during dual 503s (case %#)',
  async ({ issuanceId, outcome, display }) => {
    const session = member();
    jest.mocked(currentSession).mockResolvedValue(session);
    gateway.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const result = await submitIssuanceLookup(lookupForm(issuanceId, session));
    expect(result).toStrictEqual(unavailableDetail);
    expectOutcomes(session, [issuanceId]);
    if (result.kind !== 'unavailable') throw new Error('Expected a sealed retry');
    const params = Object.fromEntries(
      new URL(result.retryHref, 'https://portal.test').searchParams,
    );
    gateway.mockClear();
    gateway.mockImplementation(async (url) =>
      String(url) === issuanceUrl + '/outcome'
        ? Response.json({ source: 'FIXTURE', outcome })
        : Response.json({}, { status: 503 }),
    );
    const html = renderToStaticMarkup(await RewardsPage({ searchParams: Promise.resolve(params) }));
    const section = issuanceSection(html);
    expect(section).toContain('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
    expect(section).toContain('امتیاز آزمایشی این صدور');
    expect(section).toMatch(display);
    expect(section.match(/<dl\b/g)).toHaveLength(1);
    expect(html).not.toMatch(/جمع امتیاز|موجودی فعلی امتیازهای من|هنوز امتیازی|۱۴٬۳۴۶/);
    expectNotDisclosed(html, [
      issued.issuanceId,
      revoked.issuanceId,
      'ریال',
      'POSTED',
      'COMPENSATED',
    ]);
    const reads = gateway.mock.calls.filter(([, init]) => init.method === 'GET');
    expect(reads.map(([url]) => String(url))).toEqual(
      expect.arrayContaining([rewardsUrl, issuancePageUrl]),
    );
    expectOutcomes(
      session,
      [issuanceId],
      gateway.mock.calls.filter(([, init]) => init.method !== 'GET'),
    );
  },
);

it.each(['retained', 'compensated'])(
  'keeps the %s filter unconfirmed and offers only an independent lookup for original postings',
  async (issuance) => {
    const session = member();
    const section = issuanceSection(
      await render(session, originalOnly, 200, { ctx: pageContext(session), issuance }),
    );
    expect(section).toMatch(/صدور ۱<\/h4>.*۱۲٬۳۴۵.*صدور ۲<\/h4>.*۲٬۰۰۱/);
    expect(section.match(/اصلاح بابت ابطال<\/dt><dd>در دسترس نیست/g)).toHaveLength(2);
    expect(section.match(/امتیاز باقی‌مانده<\/dt><dd[^>]*>در دسترس نیست/g)).toHaveLength(2);
    expect(section.match(/name="issuanceReference"/g)).toHaveLength(1);
    expect(section).not.toMatch(
      /جمع امتیاز|۱۴٬۳۴۶|باطل‌شده|فیلتر|<nav|type="checkbox"|مشاهدهٔ رسید کسر امتیاز/,
    );
    expect(section.split('<ol')[1]).not.toMatch(/<form|<button|<input/);
    expect(await fetchMyIssuance(session)).toStrictEqual({
      kind: 'ORIGINAL_ONLY',
      history: [{ originalPoints: 12345 }, { originalPoints: 2001 }],
    });
  },
);

it.each([
  { source: 'LIVE' },
  { organizationId: 'ORG-B' },
  { history: [], summary: { originalPoints: '0' } },
  { history: [originalIssued, { ...originalRevoked, issuanceId: issued.issuanceId }] },
  { history: [originalIssued, { ...originalRevoked, issuanceId: 'invalid/ref' }] },
  { history: [originalIssued, { originalPoints: revoked.originalPoints }] },
  { history: [originalIssued, { issuanceId: revoked.issuanceId }] },
  { history: [{ ...originalIssued, userId: 'USR-OTHER' }, originalRevoked] },
  { history: [issued, originalRevoked] },
  { history: [originalIssued, revoked], summary },
  { history: [issued, revoked] },
  { history: [originalIssued, { ...originalRevoked, compensationPoints: 0 }] },
  { history: [{ ...originalIssued, remainingPoints: issued.originalPoints }, originalRevoked] },
  { summary },
  { summary: { ...originalOnly.summary, compensationPoints: '0' } },
  { summary: { ...originalOnly.summary, remainingPoints: summary.originalPoints } },
  { summary: undefined },
  { summary: { originalPoints: 14346 } },
  { summary: { originalPoints: '014346' } },
  { summary: { originalPoints: '14345' } },
  ...[0, -1, 1.5, 1_000_001, '12345'].map((originalPoints) => ({
    history: [{ ...originalIssued, originalPoints }],
    summary: { originalPoints: String(originalPoints) },
  })),
])('rejects malformed or mixed original-only evidence as a whole (case %#)', async (change) => {
  const section = issuanceSection(await render(member(), { ...originalOnly, ...change }));
  expect(section).toContain('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
  expect(section).not.toMatch(/صدور ۱|امتیاز اولیه|جمع امتیاز|<form|هنوز امتیازی/);
});

it.each([
  { source: 'LIVE' },
  { history: [issued, { ...revoked, issuanceId: issued.issuanceId }] },
  { history: [issued, { ...revoked, remainingPoints: 1 }] },
  { history: [{ ...issued, creditMinor: '990001' }, revoked] },
  { summary: { ...summary, originalPoints: '9007199254740993' } },
  { summary: { ...summary, compensationPoints: '2001' } },
  { summary: { ...summary, remainingPoints: '12346' } },
  {
    history: [{ ...revoked, compensationPoints: -1, remainingPoints: 2000 }],
    summary: { originalPoints: '2001', compensationPoints: '-1', remainingPoints: '2000' },
  },
])('withholds inconsistent or unexpected data (case %#)', async (change) => {
  const html = await render(member(), { ...fixture, ...change });
  expect(html).toContain('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
  expect(html).not.toContain('name="issuanceReference"');
  expect(html).not.toContain('جمع امتیازهای صدور');
});

it.each([
  member('ORG-A', ['SUPPLIER']),
  member('ORG-A', ['DRIVER', 'AUDITOR']),
  { ...member(), accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'subject' }) },
])(
  'never sends credentials without an authorized platform user and tenant (case %#)',
  async (session) => {
    expect(await fetchMyIssuance(session)).toBeNull();
    jest.mocked(currentSession).mockResolvedValue(session);
    expect(await submitIssuanceLookup(lookupForm(issued.issuanceId, session))).toStrictEqual({
      kind: 'forbidden',
    });
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('rejects a previously valid form after the session loses its tenant grant', async () => {
  const form = lookupForm();
  const session = { ...member(), organizationId: 'ORG-B' };
  jest.mocked(currentSession).mockResolvedValue(session);
  expect(await fetchMyIssuance(session)).toBeNull();
  expect(await submitIssuanceLookup(form)).toStrictEqual({ kind: 'forbidden' });
  expect(gateway).not.toHaveBeenCalled();
});

function expectOutcomes(
  session: WebSession,
  references: string[],
  calls = gateway.mock.calls,
): void {
  expect(calls).toHaveLength(references.length);
  references.forEach((reference, index) => {
    const [url, init] = calls[index]!;
    expect(String(url)).toBe(issuanceUrl + '/outcome');
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ issuanceId: reference }),
    });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  });
}

it.each([
  { issuanceId: issued.issuanceId, points: issuedBreakdown },
  {
    issuanceId: issued.issuanceId,
    points: { ...issuedBreakdown, grantPoints: '1000000', capReductionPoints: '987655' },
  },
  { issuanceId: revoked.issuanceId, points: reversedBreakdown },
])(
  'returns only exact signed outcome points for a personal match (case %#)',
  async ({ issuanceId, points }) => {
    const session = member();
    jest.mocked(currentSession).mockResolvedValue(session);
    gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', outcome: points }));
    const result = await submitIssuanceLookup(lookupForm(issuanceId));
    expect(result).toStrictEqual({
      kind: 'found',
      points,
      recheckRef: expect.any(String),
    });
    if (result.kind !== 'found') throw new Error('Expected issuance match');
    const envelope = Buffer.from(result.recheckRef.split('.')[0]!, 'base64url').toString();
    expect(JSON.parse(envelope)).toStrictEqual({
      exp: expect.any(Number),
      sealed: expect.any(String),
    });
    expectNotDisclosed(envelope, [
      issuanceId,
      'USR-TEST',
      'ORG-A',
      'originalPoints',
      'grantPoints',
      'capReductionPoints',
      'compensationPoints',
      'remainingPoints',
      points.status,
    ]);
    expectOutcomes(session, [issuanceId]);
  },
);

function recheckForm(ref: string, session = member()): FormData {
  const form = lookupForm(issued.issuanceId, session);
  form.delete('issuanceReference');
  form.set('recheckRef', ref);
  return form;
}

function selection(refs: string[], session = member()): FormData {
  const form = recheckForm('', session);
  form.delete('recheckRef');
  for (const ref of refs) form.append('recheckRef', ref);
  return form;
}

async function awardReference(session = member()): Promise<string> {
  jest.mocked(currentSession).mockResolvedValue(session);
  gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', outcome: issuedBreakdown }));
  const result = await submitIssuanceLookup(lookupForm(issued.issuanceId, session));
  if (result.kind !== 'found') throw new Error('Expected issuance match');
  return result.recheckRef;
}

describe('owner statement for one reviewed issuance', () => {
  it('sends only the reviewed identifier in a private authenticated read', async () => {
    const form = recheckForm(await awardReference());
    gateway.mockClear();
    gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', statement: issuedStatement }));
    expect(await submitIssuanceStatements(form, 'single')).toStrictEqual({
      kind: 'statement',
      statement: issuedStatement,
    });
    expect(gateway).toHaveBeenCalledTimes(1);
    const [url, init] = gateway.mock.calls[0]!;
    expect(String(url)).toBe(issuanceUrl + '/statement');
    expect(init).toMatchObject({
      method: 'POST',
      cache: 'no-store',
      body: JSON.stringify({ issuanceId: issued.issuanceId }),
    });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
    expect(headers.get('x-organization-id')).toBe(member().organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  });

  it('rejects mismatched postings, inconsistent balances and lost offsets without losing retry', async () => {
    jest.mocked(currentSession).mockResolvedValue(member());
    gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', outcome: reversedBreakdown }));
    const result = await submitIssuanceLookup(lookupForm(revoked.issuanceId));
    if (result.kind !== 'found') throw new Error('Expected compensated issuance');
    const form = recheckForm(result.recheckRef);
    const valid = { source: 'FIXTURE', statement: reversedStatement };
    for (const data of [
      { ...valid, source: 'LIVE' },
      { ...valid, userId: 'private-other' },
      { ...valid, statement: issuedStatement },
      {
        ...valid,
        statement: { ...reversedStatement, originalPoints: '1999', compensationPoints: '-1999' },
      },
      { ...valid, statement: { ...reversedStatement, remainingPoints: '1' } },
      {
        ...valid,
        statement: { ...reversedStatement, compensationPoints: '0', remainingPoints: '2001' },
      },
    ]) {
      gateway.mockResolvedValueOnce(Response.json(data));
      expect(await submitIssuanceStatements(form, 'single')).toStrictEqual({
        kind: 'statementUnavailable',
      });
    }
    gateway.mockResolvedValueOnce(Response.json({ ...valid, statement: null }));
    expect(await submitIssuanceStatements(form, 'single')).toStrictEqual({
      kind: 'statementMissing',
    });
    gateway.mockResolvedValueOnce(Response.json(valid));
    expect(await submitIssuanceStatements(form, 'single')).toStrictEqual({
      kind: 'statement',
      statement: reversedStatement,
    });
  });

  it('does not turn a pre-award cancellation into a statement request', async () => {
    jest.mocked(currentSession).mockResolvedValue(member());
    gateway.mockResolvedValueOnce(Response.json(preAwardRevocation));
    const result = await submitIssuanceLookup(lookupForm(revoked.issuanceId));
    if (result.kind !== 'revokedBeforeAward') throw new Error('Expected pre-award revocation');
    expect(await submitIssuanceStatements(recheckForm(result.recheckRef), 'single')).toStrictEqual({
      kind: 'forbidden',
    });
    expectOutcomes(member(), [revoked.issuanceId]);
  });
});

const receiptRef = 'ab'.repeat(32);
const receipt = { ...reversedBreakdown, receiptRef };
const confirmedReceipt = { source: 'FIXTURE', receipt };

describe('owner issuance compensation receipt', () => {
  async function compensatedReference(): Promise<string> {
    jest.mocked(currentSession).mockResolvedValue(member());
    gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', outcome: reversedBreakdown }));
    const result = await submitIssuanceLookup(lookupForm(revoked.issuanceId));
    if (result.kind !== 'found') throw new Error('Expected compensated issuance');
    gateway.mockClear();
    return result.recheckRef;
  }

  it.each(['foreign scope', 'unavailable outcome', 'foreign outcome'])(
    'keeps an original-only history unconfirmed on reopening a receipt with %s',
    async (failure) => {
      const issuanceRef = await compensatedReference();
      const foreign = failure === 'foreign scope';
      const session = foreign ? member('ORG-B') : member();
      const outcome =
        failure === 'unavailable outcome'
          ? Response.json({}, { status: 503 })
          : Response.json({
              source: 'FIXTURE',
              outcome: { ...reversedBreakdown, organizationId: 'ORG-B' },
            });
      const section = issuanceSection(
        await render(
          session,
          originalOnly,
          200,
          { ctx: pageContext(session), issuanceRef },
          { outcome },
        ),
      );
      expect(section).toContain('وضعیت ابطال مشخص نیست');
      expect(section).not.toContain(issuanceRef);
      expect(section).not.toMatch(
        /مشاهدهٔ رسید کسر امتیاز|−۲٬۰۰۱|رسید آزمایشی کسر امتیاز تأیید شد/,
      );
      expectOutcomes(
        session,
        foreign ? [] : [revoked.issuanceId],
        gateway.mock.calls.filter(([, init]) => init.method !== 'GET'),
      );
    },
  );

  it('only reads the selected receipt, even on duplicate requests and after rotation', async () => {
    const session = member();
    const form = recheckForm(await compensatedReference());
    gateway.mockImplementation(async () => Response.json(confirmedReceipt));
    const first = await submitIssuanceReceipt(form);
    if (first.kind !== 'receiptConfirmed') throw new Error('Expected receipt');
    for (const result of [
      first,
      await submitIssuanceReceipt(form),
      await submitIssuanceReceipt(recheckForm(first.recheckRef)),
    ]) {
      expect(result).toStrictEqual({
        kind: 'receiptConfirmed',
        points: reversedBreakdown,
        receiptRef,
        recheckRef: expect.any(String),
      });
    }
    expect(gateway).toHaveBeenCalledTimes(3);
    for (const [url, init] of gateway.mock.calls) {
      expect(String(url)).toBe(issuanceUrl + '/compensation-receipt');
      expect(init).toMatchObject({
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify({ issuanceId: revoked.issuanceId }),
      });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
  });

  it('rejects a changed receipt reference for identical points and permits a later retry', async () => {
    const form = recheckForm(await compensatedReference());
    gateway
      .mockResolvedValueOnce(Response.json(confirmedReceipt))
      .mockResolvedValueOnce(
        Response.json({ source: 'FIXTURE', receipt: { ...receipt, receiptRef: 'cd'.repeat(32) } }),
      )
      .mockResolvedValueOnce(Response.json(confirmedReceipt));
    const first = await submitIssuanceReceipt(form);
    if (first.kind !== 'receiptConfirmed') throw new Error('Expected receipt');
    const repeat = recheckForm(first.recheckRef);
    expect(await submitIssuanceReceipt(repeat)).toStrictEqual({ kind: 'receiptUnavailable' });
    expect(await submitIssuanceReceipt(repeat)).toMatchObject({
      kind: 'receiptConfirmed',
      receiptRef,
    });
  });

  it.each([
    { source: 'LIVE', receipt },
    { source: 'FIXTURE' },
    { ...confirmedReceipt, organizationId: 'ORG-B' },
    ...[
      { userId: 'USR-OTHER' },
      { receiptRef: 'private-reference' },
      { receiptRef: receiptRef.toUpperCase() },
      { receiptRef: receiptRef.slice(1) },
      { receiptRef: receiptRef + '0' },
      { status: 'POSTED' },
      { originalPoints: 2001 },
      { grantPoints: '0' },
      { grantPoints: '9007199254740993' },
      { capReductionPoints: '02999' },
      { compensationPoints: '-5000' },
      { compensationPoints: '-2000', remainingPoints: '1' },
      { remainingPoints: '1' },
      { grantPoints: '5001', capReductionPoints: '3000' },
      issuedAfterCompensation,
    ].map((patch) => ({ source: 'FIXTURE', receipt: { ...receipt, ...patch } })),
  ])('withholds invalid or inconsistent evidence (case %#)', async (body) => {
    const form = recheckForm(await compensatedReference());
    gateway.mockResolvedValueOnce(Response.json(body));
    expect(await submitIssuanceReceipt(form)).toStrictEqual({ kind: 'receiptUnavailable' });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it('keeps absent and foreign nulls opaque, allowing a late receipt after an outage', async () => {
    const form = recheckForm(await compensatedReference());
    gateway
      .mockResolvedValueOnce(Response.json({ source: 'FIXTURE', receipt: null }))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json(confirmedReceipt));
    expect(await submitIssuanceReceipt(form)).toStrictEqual({ kind: 'receiptMissing' });
    expect(await submitIssuanceReceipt(form)).toStrictEqual({ kind: 'receiptUnavailable' });
    expect(await submitIssuanceReceipt(form)).toMatchObject({
      kind: 'receiptConfirmed',
      receiptRef,
    });
    expect(gateway).toHaveBeenCalledTimes(3);
  });

  it.each([
    [401, 'UNAUTHENTICATED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
  ] as const)('withholds receipt details on a %i denial', async (status, code) => {
    const form = recheckForm(await compensatedReference());
    gateway.mockResolvedValueOnce(Response.json({ code, message: 'denied' }, { status }));
    expect(await submitIssuanceReceipt(form)).toStrictEqual({ kind: 'forbidden' });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it('does not trust an error code inconsistent with the HTTP status', async () => {
    const form = recheckForm(await compensatedReference());
    gateway.mockResolvedValueOnce(
      Response.json({ code: 'FORBIDDEN', message: 'private-error' }, { status: 401 }),
    );
    expect(await submitIssuanceReceipt(form)).toStrictEqual({ kind: 'receiptUnavailable' });
  });

  it('rejects raw, tampered, non-compensated or ambiguous targets before the gateway', async () => {
    const active = await awardReference();
    gateway.mockResolvedValueOnce(Response.json(preAwardRevocation));
    const preAward = await submitIssuanceLookup(lookupForm(revoked.issuanceId));
    if (preAward.kind !== 'revokedBeforeAward') throw new Error('Expected pre-award revocation');
    const ref = await compensatedReference();
    for (const invalid of [
      revoked.issuanceId,
      receiptRef,
      ref + 'x',
      active,
      preAward.recheckRef,
    ]) {
      expect(await submitIssuanceReceipt(recheckForm(invalid))).toEqual({ kind: 'forbidden' });
    }
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD, 'recheckRef']) {
      const form = recheckForm(ref);
      form.append(field, String(form.get(field)));
      expect(await submitIssuanceReceipt(form)).toEqual({ kind: 'forbidden' });
      form.delete(field);
      expect(await submitIssuanceReceipt(form)).toEqual({ kind: 'forbidden' });
      form.set(field, 'wrong');
      expect(await submitIssuanceReceipt(form)).toEqual({ kind: 'forbidden' });
    }
    for (const field of ['issuanceId', 'organizationId', 'userId', 'receiptRef', 'grantPoints']) {
      const form = recheckForm(ref);
      form.set(field, 'untrusted');
      expect(await submitIssuanceReceipt(form)).toEqual({ kind: 'forbidden' });
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('binds the reference to the organization, current owner, grant and login', async () => {
    const ref = await compensatedReference();
    for (const session of [
      member('ORG-B'),
      member('ORG-A', ['DRIVER', 'AUDITOR']),
      { ...member(), issuedAt: member().issuedAt + 1 },
      {
        ...member(),
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
          sub: 'subject',
          rasta_uid: 'USR-OTHER',
        }),
      },
    ]) {
      jest.mocked(currentSession).mockResolvedValue(session);
      expect(await submitIssuanceReceipt(recheckForm(ref, session))).toEqual({ kind: 'forbidden' });
    }
    jest.mocked(currentSession).mockResolvedValue(null);
    jest.mocked(missingSessionReason).mockResolvedValue('SESSION_UNAVAILABLE');
    expect(await submitIssuanceReceipt(recheckForm(ref))).toEqual({
      kind: 'REFUSED',
      reason: 'SESSION_UNAVAILABLE',
    });
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe('owner issuance batches', () => {
  const first = { issuanceId: issued.issuanceId, outcome: issuedBreakdown };
  const second = { issuanceId: revoked.issuanceId, outcome: reversedBreakdown };
  const reply = { source: 'FIXTURE', items: [first, second] };
  const readers = [
    { name: 'outcomes', submit: submitIssuanceOutcomes },
    { name: 'statements', submit: submitIssuanceStatements },
  ];

  async function references(filter?: 'retained' | 'cappedOnly'): Promise<[string, string]> {
    const session = member();
    jest.mocked(currentSession).mockResolvedValue(session);
    stubReads(gateway, session, fixture, 200);
    const history = await fetchMyIssuance(session, undefined, filter);
    if (history?.kind !== 'OK') throw new Error('Expected issuance history');
    return [history.data.history[0]!.recheckRef, history.data.history[1]!.recheckRef];
  }

  it('matches receipts only to a compensated history posting and respects the cap filter', async () => {
    const [active, compensated] = await references('cappedOnly');
    gateway
      .mockClear()
      .mockResolvedValueOnce(
        Response.json({ source: 'FIXTURE', receipt: { ...issuedAfterCompensation, receiptRef } }),
      )
      .mockResolvedValueOnce(
        Response.json({
          source: 'FIXTURE',
          receipt: { ...receipt, grantPoints: receipt.originalPoints, capReductionPoints: '0' },
        }),
      )
      .mockResolvedValueOnce(Response.json(confirmedReceipt));
    expect(await submitIssuanceReceipt(recheckForm(active))).toStrictEqual({ kind: 'forbidden' });
    const form = recheckForm(compensated);
    expect(await submitIssuanceReceipt(form)).toStrictEqual({ kind: 'receiptUnavailable' });
    expect(await submitIssuanceReceipt(form)).toStrictEqual({ kind: 'receiptUnavailable' });
    expect(await submitIssuanceReceipt(form)).toMatchObject({
      kind: 'receiptConfirmed',
      receiptRef,
      points: reversedBreakdown,
    });
    expect(gateway).toHaveBeenCalledTimes(3);
  });

  it('only returns the ordered, validated outcomes, with no row or account identifiers', async () => {
    const form = selection(await references());
    gateway.mockClear().mockResolvedValueOnce(Response.json(reply));
    expect(await submitIssuanceOutcomes(form)).toStrictEqual({
      kind: 'batch',
      outcomes: [issuedBreakdown, reversedBreakdown],
    });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it.each(readers)('$name requires exact form fields and session proofs', async ({ submit }) => {
    const refs = await references();
    gateway.mockClear();
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
      const form = selection(refs);
      form.append(field, String(form.get(field)));
      expect(await submit(form)).toEqual({ kind: 'forbidden' });
      form.delete(field);
      expect(await submit(form)).toEqual({ kind: 'forbidden' });
      form.set(field, 'wrong');
      expect(await submit(form)).toEqual({ kind: 'forbidden' });
    }
    const foreign = selection(refs);
    foreign.set(SUBMISSION_FIELD, mintSubmissionId(member('ORG-B')));
    expect(await submit(foreign)).toEqual({ kind: 'forbidden' });
    for (const field of [
      'organizationId',
      'beneficiaryUserId',
      'issuanceIds',
      'grantPoints',
      'statement',
    ]) {
      const form = selection(refs);
      form.append(field, 'untrusted');
      expect(await submit(form)).toEqual({ kind: 'forbidden' });
    }
    jest.mocked(currentSession).mockResolvedValue(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce('SESSION_UNAVAILABLE');
    expect(await submit(selection(refs))).toEqual({
      kind: 'REFUSED',
      reason: 'SESSION_UNAVAILABLE',
    });
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(readers)('$name binds the tenant, actor, login and privileges', async ({ submit }) => {
    const refs = await references();
    gateway.mockClear();
    for (const session of [
      member('ORG-B'),
      {
        ...member(),
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
          sub: 'subject',
          rasta_uid: 'USR-OTHER',
        }),
      },
      { ...member(), csrfToken: 'new-login' },
      { ...member(), issuedAt: member().issuedAt + 1 },
    ]) {
      jest.mocked(currentSession).mockResolvedValue(session);
      expect(await submit(selection(refs, session))).toEqual({ kind: 'invalid' });
    }
    const auditor = member('ORG-A', ['DRIVER', 'AUDITOR']);
    jest.mocked(currentSession).mockResolvedValue(auditor);
    expect(await submit(selection(refs, auditor))).toEqual({ kind: 'forbidden' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(readers)('$name accepts only unique visible refs from one read', async ({ submit }) => {
    const [active, hidden] = await references('retained');
    const [, otherRead] = await references();
    const individual = await awardReference();
    gateway.mockClear();
    for (const refs of [
      [],
      [active, active],
      [issued.issuanceId],
      ['x' + active],
      [hidden],
      [active, hidden],
      [active, otherRead],
      [individual],
    ]) {
      expect(await submit(selection(refs))).toEqual({ kind: 'invalid' });
    }
    const later = Date.now() + 61 * 60 * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    try {
      expect(await submit(selection([active]))).toEqual({ kind: 'invalid' });
    } finally {
      clock.mockRestore();
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(readers)('$name refuses six unique visible rows server-side', async ({ submit }) => {
    const session = member();
    jest.mocked(currentSession).mockResolvedValue(session);
    const history = Array.from({ length: 6 }, (_, index) => ({
      ...issued,
      issuanceId: 'private-' + index,
    }));
    stubReads(
      gateway,
      session,
      {
        ...fixture,
        history,
        summary: { originalPoints: '74070', compensationPoints: '0', remainingPoints: '74070' },
      },
      200,
    );
    const read = await fetchMyIssuance(session);
    if (read?.kind !== 'OK') throw new Error('Expected issuance history');
    gateway.mockClear();
    expect(await submit(selection(read.data.history.map((row) => row.recheckRef)))).toEqual({
      kind: 'invalid',
    });
    expect(gateway).not.toHaveBeenCalled();
  });

  describe('statements', () => {
    const posted = { issuanceId: issued.issuanceId, statement: issuedStatement };
    const offset = { issuanceId: revoked.issuanceId, statement: reversedStatement };

    function withOffset(overrides: Record<string, unknown>): unknown[] {
      return [posted, { ...offset, statement: { ...reversedStatement, ...overrides } }];
    }

    it('returns only ordered point triples or a private miss, including for capped selections', async () => {
      const form = selection(await references('cappedOnly'));
      gateway
        .mockClear()
        .mockResolvedValueOnce(
          Response.json({ source: 'FIXTURE', items: [{ ...posted, statement: null }, offset] }),
        );
      expect(await submitIssuanceStatements(form)).toStrictEqual({
        kind: 'statements',
        statements: [null, reversedStatement],
      });
      expect(gateway).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['partial', [posted]],
      ['extra', [posted, offset, posted]],
      ['duplicate', [posted, posted]],
      ['reordered', [offset, posted]],
      ['foreign miss', [posted, { issuanceId: 'private-other', statement: null }]],
      ['extra identity', [posted, { ...offset, beneficiaryUserId: 'other' }]],
      ['eligibility', withOffset({ eligible: true })],
      ['changed posting', [{ ...posted, statement: reversedStatement }, offset]],
      ['lost offset', withOffset({ compensationPoints: '0', remainingPoints: '2001' })],
      ['numeric points', withOffset({ remainingPoints: 0 })],
      ['partial offset', withOffset({ compensationPoints: '-2000', remainingPoints: '1' })],
      ['incorrect balance', withOffset({ remainingPoints: '1' })],
      ['unsigned deduction', withOffset({ compensationPoints: '2001' })],
    ])('discards all statements on %s', async (_label, items) => {
      const form = selection(await references());
      gateway.mockClear().mockResolvedValueOnce(Response.json({ source: 'FIXTURE', items }));
      expect(await submitIssuanceStatements(form)).toStrictEqual({ kind: 'unavailable' });
      expect(gateway).toHaveBeenCalledTimes(1);
    });

    it('withholds statements from an unexpected source', async () => {
      const form = selection(await references());
      gateway
        .mockClear()
        .mockResolvedValueOnce(Response.json({ source: 'LIVE', items: [posted, offset] }));
      expect(await submitIssuanceStatements(form)).toStrictEqual({ kind: 'unavailable' });
      expect(gateway).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ['wrong source', { ...reply, source: 'LIVE' }],
    ['partial', { ...reply, items: [first] }],
    ['extra', { ...reply, items: [first, second, first] }],
    ['duplicate', { ...reply, items: [first, first] }],
    ['out of order', { ...reply, items: [second, first] }],
    ['foreign row', { ...reply, items: [first, { ...second, issuanceId: 'private-other' }] }],
    ['extra field', { ...reply, items: [first, { ...second, beneficiaryUserId: 'other' }] }],
    ['replaced original', { ...reply, items: [{ ...first, outcome: beforeReversal }, second] }],
    ['lost compensation', { ...reply, items: [first, { ...second, outcome: beforeReversal }] }],
    [
      'credit on pre-award revocation',
      {
        ...reply,
        items: [
          first,
          { ...second, outcome: { status: 'REVOKED_BEFORE_AWARD', addedPoints: '1' } },
        ],
      },
    ],
    [
      'incorrect cap',
      {
        ...reply,
        items: [first, { ...second, outcome: { ...reversedBreakdown, grantPoints: '5001' } }],
      },
    ],
    [
      'numeric points',
      {
        ...reply,
        items: [first, { ...second, outcome: { ...reversedBreakdown, remainingPoints: 0 } }],
      },
    ],
    [
      'partial reversal',
      {
        ...reply,
        items: [
          first,
          {
            ...second,
            outcome: { ...reversedBreakdown, compensationPoints: '-2000', remainingPoints: '1' },
          },
        ],
      },
    ],
  ])('discards the entire response on %s', async (_label, payload) => {
    const form = selection(await references());
    gateway.mockClear().mockResolvedValueOnce(Response.json(payload));
    expect(await submitIssuanceOutcomes(form)).toStrictEqual({ kind: 'unavailable' });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it('rejects an uncapped receipt for a row selected from a capped page', async () => {
    const [ref] = await references('cappedOnly');
    const outcome = { ...issuedBreakdown, grantPoints: '12345', capReductionPoints: '0' };
    gateway
      .mockClear()
      .mockResolvedValueOnce(Response.json({ ...reply, items: [{ ...first, outcome }] }));
    expect(await submitIssuanceOutcomes(selection([ref]))).toStrictEqual({ kind: 'unavailable' });
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, 'UNAUTHENTICATED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
  ] as const)(
    'does not disclose upstream errors or retry access denial (%i)',
    async (status, code) => {
      const form = selection(await references());
      for (const { submit } of readers) {
        gateway
          .mockClear()
          .mockResolvedValueOnce(Response.json({ code, message: 'private-error' }, { status }));
        expect(await submit(form)).toStrictEqual({ kind: 'forbidden' });
        expect(gateway).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('withholds unverified gateway errors without inferring access denial', async () => {
    const form = selection(await references());
    gateway
      .mockClear()
      .mockResolvedValueOnce(Response.json({ message: 'private-error' }, { status: 403 }));
    expect(await submitIssuanceOutcomes(form)).toStrictEqual({ kind: 'unavailable' });
    expect(gateway).toHaveBeenCalledTimes(1);
  });
});

describe('personal issuance revocation pages', () => {
  const session = member();
  const row = lastRevocations.revocations[0]!;
  function formFor(reader = session, page?: string): FormData {
    const binding = issuanceRefresh(reader, {
      kind: 'UNAVAILABLE',
      status: 503,
      correlationId: 'test',
    });
    if (!binding) throw new Error('Missing issuance read binding');
    const form = new FormData();
    form.set(CSRF_FIELD, reader.csrfToken);
    form.set(SUBMISSION_FIELD, mintSubmissionId(reader));
    form.set('issuanceScope', binding.scope);
    if (page !== undefined) form.set('revocationPage', page);
    return form;
  }

  beforeEach(() => {
    jest.mocked(currentSession).mockResolvedValue(session);
  });

  async function firstPage(): Promise<{ nextPage: string; ref: string }> {
    gateway.mockResolvedValueOnce(Response.json(firstRevocations));
    const result = await submitIssuanceRevocations(formFor());
    if (result.kind !== 'found' || !result.nextPage) throw new Error('Expected another page');
    expect(result.revocations).toHaveLength(25);
    return { nextPage: result.nextPage, ref: result.revocations[0]!.recheckRef };
  }

  function mixedForm(page?: string, reader = session): FormData {
    const form = formFor(reader, page);
    form.set('revocationView', 'all');
    return form;
  }

  function outcomesForm(page?: string, reader = session): FormData {
    const form = formFor(reader, page);
    form.set('revocationView', 'outcomes');
    return form;
  }

  describe('reviewed compensation receipts', () => {
    const first = { issuanceId: firstRevokedOutcomes.items[1]!.issuanceId, receipt };
    const second = { issuanceId: firstRevokedOutcomes.items[3]!.issuanceId, receipt: null };
    const reply = { source: 'FIXTURE', items: [first, second] };

    function readSelectedReceipts(form: FormData): Promise<IssuanceReceiptsActionResult> {
      return submitIssuanceReceipt(form, 'reviewed');
    }

    async function reviewedRefs(view: 'all' | 'outcomes' = 'all'): Promise<string[]> {
      const outcomes = view === 'outcomes';
      gateway.mockResolvedValueOnce(
        Response.json(outcomes ? firstIssuanceOutcomes : firstRevokedOutcomes),
      );
      const result = await submitIssuanceRevocations(outcomes ? outcomesForm() : mixedForm());
      if (result.kind !== 'found') throw new Error('Expected reviewed issuances');
      gateway.mockClear();
      return result.revocations.map(({ recheckRef }) => recheckRef);
    }

    it('sends one private owner read in selection order and pins each confirmed receipt on retry', async () => {
      const refs = await reviewedRefs();
      const form = selection([refs[1]!, refs[3]!]);
      const changed = { ...first, receipt: { ...receipt, receiptRef: 'cd'.repeat(32) } };
      gateway
        .mockResolvedValueOnce(Response.json(reply))
        .mockResolvedValueOnce(Response.json({ ...reply, items: [changed, second] }))
        .mockResolvedValueOnce(Response.json(reply));
      const result = await readSelectedReceipts(form);
      const confirmed = result.kind === 'batch' && result.receipts[0];
      if (!confirmed || confirmed.kind !== 'receiptConfirmed') throw new Error('Expected receipt');
      expect(await readSelectedReceipts(selection([refs[1]!, confirmed.recheckRef]))).toStrictEqual(
        {
          kind: 'invalid',
        },
      );
      expect(
        await submitIssuanceStatements(selection([refs[1]!, confirmed.recheckRef])),
      ).toStrictEqual({ kind: 'invalid' });
      const retry = selection([confirmed.recheckRef, refs[3]!]);
      expect(await readSelectedReceipts(retry)).toStrictEqual({ kind: 'unavailable' });
      for (const read of [result, await readSelectedReceipts(retry)]) {
        expect(read).toStrictEqual({
          kind: 'batch',
          receipts: [
            {
              kind: 'receiptConfirmed',
              points: reversedBreakdown,
              receiptRef,
              recheckRef: expect.any(String),
            },
            { kind: 'receiptMissing' },
          ],
        });
        expectNotDisclosed(JSON.stringify(read), [first.issuanceId, second.issuanceId]);
      }
      expect(gateway).toHaveBeenCalledTimes(3);
      for (const [url, init] of gateway.mock.calls) {
        expect(String(url)).toBe(issuanceUrl + '/compensation-receipts');
        expect(init).toMatchObject({
          method: 'POST',
          cache: 'no-store',
          body: JSON.stringify({ issuanceIds: [first.issuanceId, second.issuanceId] }),
        });
        const headers = new Headers(init.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
        expect(headers.get('x-organization-id')).toBe(session.organizationId);
        expect(headers.has('idempotency-key')).toBe(false);
      }
    });

    it('rejects reassignment of a missing pinned receipt to a second reviewed row', async () => {
      const refs = await reviewedRefs();
      const moved = [
        { ...first, receipt: null },
        { ...second, receipt },
      ];
      gateway
        .mockResolvedValueOnce(Response.json(reply))
        .mockResolvedValueOnce(Response.json({ ...reply, items: moved }))
        .mockResolvedValueOnce(Response.json({ ...reply, items: [...moved].reverse() }));
      const read = await readSelectedReceipts(selection([refs[1]!, refs[3]!]));
      const confirmed = read.kind === 'batch' && read.receipts[0];
      if (!confirmed || confirmed.kind !== 'receiptConfirmed') throw new Error('Expected receipt');
      const selected = [confirmed.recheckRef, refs[3]!];
      for (const order of [selected, [...selected].reverse()]) {
        expect(await readSelectedReceipts(selection(order))).toStrictEqual({ kind: 'unavailable' });
      }
      expect(gateway).toHaveBeenCalledTimes(3);
    });

    it('keeps the receipt identity through an intervening detail check of the same offset', async () => {
      const refs = await reviewedRefs();
      const changed = { ...first, receipt: { ...receipt, receiptRef: 'cd'.repeat(32) } };
      gateway
        .mockResolvedValueOnce(Response.json(reply))
        .mockResolvedValueOnce(Response.json({ source: 'FIXTURE', outcome: reversedBreakdown }))
        .mockResolvedValueOnce(Response.json({ ...reply, items: [changed, second] }))
        .mockResolvedValueOnce(Response.json(reply));
      const read = await readSelectedReceipts(selection([refs[1]!, refs[3]!]));
      const confirmed = read.kind === 'batch' && read.receipts[0];
      if (!confirmed || confirmed.kind !== 'receiptConfirmed') throw new Error('Expected receipt');
      const detail = await submitIssuanceLookup(recheckForm(confirmed.recheckRef));
      if (detail.kind !== 'found') throw new Error('Expected reviewed offset');
      const retry = selection([detail.recheckRef, refs[3]!]);
      expect(await readSelectedReceipts(retry)).toStrictEqual({ kind: 'unavailable' });
      expect(await readSelectedReceipts(retry)).toMatchObject({
        kind: 'batch',
        receipts: [{ kind: 'receiptConfirmed', receiptRef }, { kind: 'receiptMissing' }],
      });
    });

    it.each([
      { ...reply, source: 'LIVE' },
      { ...reply, organizationId: 'ORG-B' },
      ...[
        [second, first],
        [first],
        [first, second, second],
        [first, first],
        [first, { ...second, issuanceId: 'foreign-issuance' }],
        [first, { ...second, receipt }],
        [first, { ...second, receipt: { ...receipt, receiptRef: 'invalid' } }],
        [
          first,
          { ...second, receipt: { ...receipt, receiptRef: 'cd'.repeat(32), userId: 'other' } },
        ],
        [
          first,
          {
            ...second,
            receipt: { ...receipt, receiptRef: 'cd'.repeat(32), compensationPoints: '-5000' },
          },
        ],
        [
          first,
          {
            ...second,
            receipt: {
              ...receipt,
              receiptRef: 'cd'.repeat(32),
              grantPoints: '5001',
              capReductionPoints: '3000',
            },
          },
        ],
        [
          first,
          { ...second, receipt: { ...issuedAfterCompensation, receiptRef: 'cd'.repeat(32) } },
        ],
      ].map((items) => ({ ...reply, items })),
    ])(
      'withholds the entire batch on a malformed, duplicate or foreign reply (case %#)',
      async (body) => {
        const refs = await reviewedRefs();
        gateway.mockResolvedValueOnce(Response.json(body));
        expect(await readSelectedReceipts(selection([refs[1]!, refs[3]!]))).toStrictEqual({
          kind: 'unavailable',
        });
        expect(gateway).toHaveBeenCalledTimes(1);
      },
    );

    it('requires explicit reviewed mode for a selection and rejects unknown modes before transport', async () => {
      const refs = await reviewedRefs();
      expect(await submitIssuanceStatements(selection([refs[1]!]), 'single')).toStrictEqual({
        kind: 'forbidden',
      });
      expect(await submitIssuanceReceipt(selection([refs[1]!, refs[3]!]))).toStrictEqual({
        kind: 'forbidden',
      });
      // @ts-expect-error A forged action call can supply an unsupported mode.
      expect(await submitIssuanceReceipt(selection([refs[1]!]), 'other')).toStrictEqual({
        kind: 'forbidden',
      });
      expect(gateway).not.toHaveBeenCalled();
    });

    it('rejects the same receipt pinned independently on two different statement targets', async () => {
      const refs = await reviewedRefs();
      const pinned: string[] = [];
      for (const [index, item] of [
        [1, first],
        [3, { ...second, receipt }],
      ] as const) {
        gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', items: [item] }));
        const result = await readSelectedReceipts(selection([refs[index]!]));
        const row = result.kind === 'batch' && result.receipts[0];
        if (!row || row.kind !== 'receiptConfirmed') throw new Error('Expected receipt');
        pinned.push(row.recheckRef);
      }
      gateway.mockClear();
      expect(await submitIssuanceStatements(selection(pinned))).toStrictEqual({ kind: 'invalid' });
      expect(gateway).not.toHaveBeenCalled();
    });

    it('withholds the whole selection when statement evidence contradicts the reviewed reversal', async () => {
      const refs = await reviewedRefs();
      const posted = { issuanceId: first.issuanceId, statement: reversedStatement };
      const missing = { issuanceId: second.issuanceId, statement: null };
      const form = selection([refs[1]!, refs[3]!]);
      for (const items of [
        [posted],
        [missing, posted],
        [posted, posted],
        [posted, { ...missing, statement: issuedStatement }],
        [
          posted,
          {
            ...missing,
            statement: {
              ...reversedStatement,
              originalPoints: '1999',
              compensationPoints: '-1999',
            },
          },
        ],
        [
          posted,
          {
            ...missing,
            statement: { ...reversedStatement, compensationPoints: '0', remainingPoints: '2001' },
          },
        ],
        [posted, { ...missing, statement: { ...reversedStatement, receiptRef } }],
      ]) {
        gateway.mockClear().mockResolvedValueOnce(Response.json({ source: 'FIXTURE', items }));
        expect(await submitIssuanceStatements(form)).toStrictEqual({ kind: 'unavailable' });
        expect(gateway).toHaveBeenCalledTimes(1);
      }
      gateway.mockClear().mockResolvedValueOnce(
        Response.json({
          source: 'FIXTURE',
          items: [{ ...posted, issuanceId: firstRevokedOutcomes.items[0]!.issuanceId }],
        }),
      );
      expect(await submitIssuanceStatements(selection([refs[0]!]))).toStrictEqual({
        kind: 'unavailable',
      });
      expect(gateway).toHaveBeenCalledTimes(1);
    });

    it('requires fresh owner evidence for missing statements and fails closed on a failed second read', async () => {
      const refs = await reviewedRefs();
      const form = selection([refs[1]!, refs[3]!]);
      const items = [
        { issuanceId: first.issuanceId, statement: reversedStatement },
        { issuanceId: second.issuanceId, statement: null },
      ];
      const revoked = { issuanceId: second.issuanceId, outcome: preAwardRevocation.outcome };
      for (const [answer, expected] of [
        [
          Response.json({ source: 'FIXTURE', items: [revoked] }),
          { kind: 'statements', statements: [reversedStatement, preAwardRevocation.outcome] },
        ],
        [
          Response.json({ source: 'FIXTURE', items: [{ ...revoked, outcome: null }] }),
          { kind: 'statements', statements: [reversedStatement, null] },
        ],
        [
          Response.json({ source: 'FIXTURE', items: [{ ...revoked, outcome: reversedBreakdown }] }),
          { kind: 'unavailable' },
        ],
        [
          Response.json({
            source: 'FIXTURE',
            items: [{ ...revoked, issuanceId: first.issuanceId }],
          }),
          { kind: 'unavailable' },
        ],
        [Response.json({ source: 'FIXTURE', items: [] }), { kind: 'unavailable' }],
        [Response.json({}, { status: 503 }), { kind: 'unavailable' }],
        [
          Response.json({ code: 'FORBIDDEN', message: 'denied' }, { status: 403 }),
          { kind: 'forbidden' },
        ],
      ] as const) {
        gateway
          .mockClear()
          .mockResolvedValueOnce(Response.json({ source: 'FIXTURE', items }))
          .mockResolvedValueOnce(answer);
        expect(await submitIssuanceStatements(form)).toStrictEqual(expected);
        expect(gateway).toHaveBeenCalledTimes(2);
        expect(gateway.mock.calls[1]![1].body).toBe(
          JSON.stringify({ issuanceIds: [second.issuanceId] }),
        );
      }
    });

    it('withholds mixed statements when the posted issuance or original points do not match', async () => {
      const refs = await reviewedRefs('outcomes');
      const form = selection([refs[0]!, refs[1]!]);
      const posted = {
        issuanceId: firstIssuanceOutcomes.items[0]!.issuanceId,
        statement: issuedStatement,
      };
      const offset = { issuanceId: first.issuanceId, statement: reversedStatement };
      for (const invalid of [
        { ...posted, issuanceId: 'private-active-other' },
        {
          ...posted,
          statement: { ...issuedStatement, originalPoints: '12346', remainingPoints: '12346' },
        },
        { ...posted, statement: reversedStatement },
      ]) {
        gateway.mockResolvedValueOnce(
          Response.json({ source: 'FIXTURE', items: [invalid, offset] }),
        );
        expect(await submitIssuanceStatements(form)).toStrictEqual({ kind: 'unavailable' });
      }
      expect(gateway).toHaveBeenCalledTimes(3);
    });

    it('rejects duplicate, excessive, unreviewed and cross-page targets before transport', async () => {
      const refs = await reviewedRefs();
      const another = await reviewedRefs();
      const active = await reviewedRefs('outcomes');
      gateway.mockResolvedValueOnce(
        Response.json({ source: 'FIXTURE', outcome: reversedBreakdown }),
      );
      const direct = await submitIssuanceLookup(lookupForm(first.issuanceId));
      if (direct.kind !== 'found') throw new Error('Expected single compensated lookup');
      gateway.mockClear();
      for (const candidates of [
        [],
        [refs[1]!, refs[1]!],
        refs.filter((_, index) => index % 2 === 1).slice(0, 6),
        [first.issuanceId],
        [refs[1]! + 'x'],
        [direct.recheckRef],
        [active[0]!, refs[1]!],
        [refs[1]!, another[3]!],
      ]) {
        expect(await readSelectedReceipts(selection(candidates))).toStrictEqual({
          kind: 'invalid',
        });
        expect(await submitIssuanceStatements(selection(candidates))).toStrictEqual({
          kind: 'invalid',
        });
        expect(await submitIssuanceOutcomes(selection(candidates))).toStrictEqual({
          kind: 'invalid',
        });
      }
      expect(gateway).not.toHaveBeenCalled();
    });

    it('restricts posted and pre-award review targets to statements even alongside a compensation', async () => {
      const refs = await reviewedRefs('outcomes');
      for (const ref of [refs[0]!, refs[2]!]) {
        expect(await submitIssuanceReceipt(selection([ref]))).toStrictEqual({ kind: 'forbidden' });
        expect(await submitIssuanceStatements(selection([ref]), 'single')).toStrictEqual({
          kind: 'forbidden',
        });
        for (const targets of [[ref], [refs[1]!, ref]]) {
          expect(await readSelectedReceipts(selection(targets))).toStrictEqual({ kind: 'invalid' });
          expect(await submitIssuanceOutcomes(selection(targets))).toStrictEqual({
            kind: 'invalid',
          });
        }
      }
      expect(gateway).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'receipts', read: readSelectedReceipts },
      { name: 'statements', read: submitIssuanceStatements },
    ])(
      '$name requires an intact submission, CSRF, login, owner, organization and role for every selection',
      async ({ name, read }) => {
        const refs = await reviewedRefs(name === 'statements' ? 'outcomes' : 'all');
        const selected = name === 'statements' ? refs.slice(0, 3) : [refs[1]!, refs[3]!];
        for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
          const form = selection(selected);
          form.delete(field);
          expect(await read(form)).toStrictEqual({ kind: 'forbidden' });
          form.set(field, 'untrusted');
          expect(await read(form)).toStrictEqual({ kind: 'forbidden' });
        }
        for (const field of [
          CSRF_FIELD,
          SUBMISSION_FIELD,
          'issuanceId',
          'organizationId',
          'userId',
          'receiptRef',
          'grantPoints',
        ]) {
          const form = selection(selected);
          form.append(field, 'untrusted');
          expect(await read(form)).toStrictEqual({ kind: 'forbidden' });
        }
        for (const reader of [
          member('ORG-B'),
          member('ORG-A', ['OPERATOR']),
          { ...session, issuedAt: session.issuedAt + 1 },
          {
            ...session,
            accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
              sub: 'subject',
              rasta_uid: 'USR-OTHER',
            }),
          },
        ]) {
          jest.mocked(currentSession).mockResolvedValue(reader);
          expect(await read(selection(selected, reader))).toStrictEqual({
            kind: 'invalid',
          });
        }
        const denied = member('ORG-A', ['DRIVER', 'AUDITOR']);
        jest.mocked(currentSession).mockResolvedValue(denied);
        expect(await read(selection(selected, denied))).toStrictEqual({
          kind: 'forbidden',
        });
        jest.mocked(currentSession).mockResolvedValue(null);
        jest.mocked(missingSessionReason).mockResolvedValue('SESSION_UNAVAILABLE');
        expect(await read(selection(selected))).toStrictEqual({
          kind: 'REFUSED',
          reason: 'SESSION_UNAVAILABLE',
        });
        expect(gateway).not.toHaveBeenCalled();
      },
    );
  });

  async function outcomesPage(): Promise<{ nextPage: string; ref: string }> {
    gateway.mockResolvedValueOnce(Response.json(firstIssuanceOutcomes));
    const result = await submitIssuanceRevocations(outcomesForm());
    if (result.kind !== 'found' || !result.nextPage) throw new Error('Expected outcomes page');
    expect(result.revocations).toStrictEqual(
      firstIssuanceOutcomes.items.map(({ outcome }) => ({
        outcome,
        recheckRef: expect.any(String),
      })),
    );
    return { nextPage: result.nextPage, ref: result.revocations[0]!.recheckRef };
  }

  it('reads all outcomes in owner order and rechecks an active award after compensation', async () => {
    const { nextPage, ref } = await outcomesPage();
    gateway.mockResolvedValueOnce(Response.json(lastRevokedOutcomes));
    expect(await submitIssuanceRevocations(outcomesForm(nextPage))).toStrictEqual({
      kind: 'found',
      revocations: [{ recheckRef: expect.any(String), outcome: issuedAfterCompensation }],
    });
    for (const token of [ref, nextPage]) {
      expectNotDisclosed(Buffer.from(token.split('.')[0]!, 'base64url').toString(), [
        'private-',
        'ORG-A',
        'USR-TEST',
        'POSTED',
        'compensationPoints',
      ]);
    }
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      issuanceOutcomesUrl,
      issuanceOutcomesUrl + '&cursor=' + firstIssuanceOutcomes.nextCursor,
    ]);
    for (const [, init] of gateway.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
    gateway
      .mockClear()
      .mockResolvedValueOnce(
        Response.json({ source: 'FIXTURE', outcome: issuedAfterCompensation }),
      );
    expect(await submitIssuanceLookup(recheckForm(ref))).toStrictEqual({
      kind: 'found',
      points: issuedAfterCompensation,
      recheckRef: expect.any(String),
    });
    expectOutcomes(session, [firstIssuanceOutcomes.items[0]!.issuanceId]);
  });

  it('rejects repeated issuance evidence even when the award was compensated between pages', async () => {
    const { nextPage } = await outcomesPage();
    const active = firstIssuanceOutcomes.items[0]!;
    const corrected = { ...active, outcome: issuedAfterCompensation };
    gateway
      .mockResolvedValueOnce(Response.json({ source: 'FIXTURE', items: [active, corrected] }))
      .mockResolvedValueOnce(Response.json({ source: 'FIXTURE', items: [corrected] }));
    expect(await submitIssuanceRevocations(outcomesForm())).toStrictEqual({ kind: 'malformed' });
    expect(await submitIssuanceRevocations(outcomesForm(nextPage))).toStrictEqual({
      kind: 'malformed',
    });
  });

  it.each([
    null,
    { ...issuedBreakdown, originalPoints: '0' },
    { ...issuedBreakdown, compensationPoints: '-1' },
    { ...issuedBreakdown, remainingPoints: '0' },
    { ...issuedAfterCompensation, compensationPoints: '-12344' },
    { ...preAwardRevocation.outcome, addedPoints: '1' },
    { ...issuedBreakdown, organizationId: 'ORG-B' },
  ])('discards the entire outcomes page for invalid or foreign evidence %#', async (outcome) => {
    gateway.mockResolvedValueOnce(
      Response.json({
        source: 'FIXTURE',
        items: [...lastRevokedOutcomes.items, { issuanceId: 'private-invalid', outcome }],
      }),
    );
    expect(await submitIssuanceRevocations(outcomesForm())).toStrictEqual({ kind: 'malformed' });
  });

  async function mixedPage(
    data = firstRevokedOutcomes,
  ): Promise<{ nextPage: string; ref: string }> {
    gateway.mockResolvedValueOnce(Response.json(data));
    const result = await submitIssuanceRevocations(mixedForm());
    if (result.kind !== 'found' || !result.nextPage) throw new Error('Expected mixed page');
    expect(result.revocations).toStrictEqual(
      data.items.map(({ outcome }) => ({ outcome, recheckRef: expect.any(String) })),
    );
    return { nextPage: result.nextPage, ref: result.revocations[1]!.recheckRef };
  }

  it('reads both revoked outcomes in owner order and seals the cursor and recheck targets', async () => {
    const { nextPage, ref } = await mixedPage();
    gateway.mockResolvedValueOnce(Response.json(lastRevokedOutcomes));
    const last = await submitIssuanceRevocations(mixedForm(nextPage));
    expect(last).toStrictEqual({
      kind: 'found',
      revocations: [{ recheckRef: expect.any(String), outcome: issuedAfterCompensation }],
    });
    for (const token of [ref, nextPage]) {
      expectNotDisclosed(Buffer.from(token.split('.')[0]!, 'base64url').toString(), [
        'private-revoked',
        'ORG-A',
        'USR-TEST',
        'compensationPoints',
        'COMPENSATED',
      ]);
    }
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      revokedOutcomesUrl,
      revokedOutcomesUrl + '&cursor=' + firstRevokedOutcomes.nextCursor,
    ]);
    for (const [, init] of gateway.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
    gateway
      .mockClear()
      .mockResolvedValueOnce(Response.json({ source: 'FIXTURE', outcome: reversedBreakdown }));
    expect(await submitIssuanceLookup(recheckForm(ref))).toStrictEqual({
      kind: 'found',
      points: reversedBreakdown,
      recheckRef: expect.any(String),
    });
    expectOutcomes(session, [firstRevokedOutcomes.items[1]!.issuanceId]);
  });

  it('rejects forged, cross-view and expired mixed positions or rechecks before making a request', async () => {
    const { nextPage, ref } = await mixedPage();
    const preAward = await firstPage();
    const outcomes = await outcomesPage();
    gateway.mockClear();
    for (const form of [
      outcomesForm(nextPage),
      outcomesForm(preAward.nextPage),
      outcomesForm(outcomes.ref),
      outcomesForm(outcomes.nextPage + 'x'),
      mixedForm(outcomes.nextPage),
      formFor(session, outcomes.nextPage),
      formFor(session, nextPage),
      mixedForm(preAward.nextPage),
      mixedForm(nextPage + 'x'),
      mixedForm(ref),
    ]) {
      expect(await submitIssuanceRevocations(form)).toStrictEqual({ kind: 'stale' });
    }
    for (const key of [CSRF_FIELD, SUBMISSION_FIELD, 'issuanceScope', 'revocationView', 'userId']) {
      const form = mixedForm(nextPage);
      form.set(key, 'other');
      expect(await submitIssuanceRevocations(form)).toStrictEqual({ kind: 'forbidden' });
    }
    const duplicate = mixedForm();
    duplicate.append('revocationView', 'all');
    expect(await submitIssuanceRevocations(duplicate)).toStrictEqual({ kind: 'forbidden' });
    const conflicting = outcomesForm();
    conflicting.append('revocationView', 'all');
    expect(await submitIssuanceRevocations(conflicting)).toStrictEqual({ kind: 'forbidden' });
    const later = Date.now() + 61 * 60 * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    try {
      expect(await submitIssuanceRevocations(outcomesForm(outcomes.nextPage))).toStrictEqual({
        kind: 'stale',
      });
      expect(await submitIssuanceRevocations(mixedForm(nextPage))).toStrictEqual({ kind: 'stale' });
      expect(await submitIssuanceLookup(recheckForm(ref))).toStrictEqual({ kind: 'forbidden' });
    } finally {
      clock.mockRestore();
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rejects an earlier id even when its outcome changes between mixed pages', async () => {
    const { nextPage } = await mixedPage();
    const repeat = { ...firstRevokedOutcomes.items[0]!, outcome: reversedBreakdown };
    gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', items: [repeat] }));
    expect(await submitIssuanceRevocations(mixedForm(nextPage))).toStrictEqual({
      kind: 'malformed',
    });
  });

  it('bounds long mixed tokens and verifies the entire preceding page again before continuing', async () => {
    const items = firstRevokedOutcomes.items.map((item) => ({
      ...item,
      issuanceId: 'x'.repeat(100) + item.issuanceId,
    }));
    const data = { ...firstRevokedOutcomes, items, nextCursor: items.at(-1)!.issuanceId };
    const { nextPage } = await mixedPage(data);
    expect(nextPage.length).toBeLessThanOrEqual(4096);
    gateway
      .mockClear()
      .mockResolvedValueOnce(
        Response.json({ ...data, items: [items[1], items[0], ...items.slice(2)] }),
      )
      .mockResolvedValueOnce(Response.json(data, { status: 403 }))
      .mockResolvedValueOnce(Response.json(data))
      .mockResolvedValueOnce(Response.json(lastRevokedOutcomes));
    expect(await submitIssuanceRevocations(mixedForm(nextPage))).toStrictEqual({ kind: 'stale' });
    expect(await submitIssuanceRevocations(mixedForm(nextPage))).toStrictEqual({
      kind: 'forbidden',
    });
    expect(await submitIssuanceRevocations(mixedForm(nextPage))).toMatchObject({ kind: 'found' });
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      revokedOutcomesUrl,
      revokedOutcomesUrl,
      revokedOutcomesUrl,
      revokedOutcomesUrl + '&cursor=' + data.nextCursor,
    ]);
  });

  it('catches a first-page duplicate after replaying 125 earlier rows in bounded batches', async () => {
    const rows = Array.from({ length: 125 }, (_, index) => ({
      issuanceId: 'history-' + String(index).padStart(3, '0'),
      outcome: firstRevokedOutcomes.items[index % 25]!.outcome,
    }));
    function page(start: number, limit: number): Response {
      const items = rows.slice(start, start + limit);
      return Response.json({ source: 'FIXTURE', items, nextCursor: items.at(-1)!.issuanceId });
    }

    // The first 100 IDs still fit in the seal. At 125 only their digest fits.
    let token: string | undefined;
    for (let start = 0; start < rows.length; start += 25) {
      gateway.mockResolvedValueOnce(page(start, 25));
      const result = await submitIssuanceRevocations(mixedForm(token));
      if (result.kind !== 'found' || !result.nextPage) throw new Error('Missing continuation');
      token = result.nextPage;
      expect(token.length).toBeLessThanOrEqual(4096);
    }
    gateway
      .mockClear()
      .mockResolvedValueOnce(page(0, 100))
      .mockResolvedValueOnce(page(100, 25))
      .mockResolvedValueOnce(Response.json({ source: 'FIXTURE', items: [rows[0]] }));
    expect(await submitIssuanceRevocations(mixedForm(token))).toStrictEqual({ kind: 'malformed' });
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      issuanceUrl + '/revoked-outcomes?limit=100',
      revokedOutcomesUrl + '&cursor=history-099',
      revokedOutcomesUrl + '&cursor=history-124',
    ]);
  });

  const compensated = lastRevokedOutcomes.items[0]!;
  it.each([
    { ...lastRevokedOutcomes, source: 'LIVE' },
    { ...lastRevokedOutcomes, userId: 'other' },
    { ...lastRevokedOutcomes, nextCursor: compensated.issuanceId },
    { ...firstRevokedOutcomes, nextCursor: compensated.issuanceId },
    { items: [...firstRevokedOutcomes.items, compensated] },
    { items: [compensated, { ...compensated, outcome: preAwardRevocation.outcome }] },
    { items: [{ ...compensated, issuanceId: 'bad/id' }] },
    { items: [{ ...compensated, amountRial: '990001' }] },
    ...[
      null,
      issuedBreakdown,
      { ...preAwardRevocation.outcome, addedPoints: '1' },
      { ...reversedBreakdown, remainingPoints: '1' },
      { ...reversedBreakdown, compensationPoints: '2001' },
      { ...reversedBreakdown, compensationPoints: '-5000' },
      { ...reversedBreakdown, capReductionPoints: '0' },
      { ...reversedBreakdown, spendablePoints: '2001' },
    ].map((outcome) => ({ items: [{ ...compensated, outcome }] })),
  ])('withholds invalid or unrelated mixed outcomes (case %#)', async (data) => {
    gateway.mockResolvedValueOnce(Response.json({ ...lastRevokedOutcomes, ...data }));
    expect(await submitIssuanceRevocations(mixedForm())).toStrictEqual({ kind: 'malformed' });
  });

  it('uses the authorized owner cursor and exposes only sealed references, never credit or identity', async () => {
    const { nextPage, ref } = await firstPage();
    gateway.mockResolvedValueOnce(Response.json(lastRevocations));
    const last = await submitIssuanceRevocations(formFor(session, nextPage));
    expect(last).toStrictEqual({
      kind: 'found',
      revocations: [{ recheckRef: expect.any(String) }],
    });
    if (last.kind !== 'found') throw new Error('Expected last page');
    const lastRef = last.revocations[0]!.recheckRef;
    for (const token of [ref, nextPage, lastRef]) {
      expectNotDisclosed(Buffer.from(token.split('.')[0]!, 'base64url').toString(), [
        'private-pre-award',
        'ORG-A',
        'USR-TEST',
        'REVOKED_BEFORE_AWARD',
        'addedPoints',
      ]);
    }
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      revocationsUrl,
      revocationsUrl + '&cursor=' + firstRevocations.nextCursor,
    ]);
    for (const [, init] of gateway.mock.calls) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
    gateway.mockClear();
    gateway.mockResolvedValueOnce(Response.json(preAwardRevocation));
    expect(await submitIssuanceLookup(recheckForm(lastRef))).toStrictEqual({
      kind: 'revokedBeforeAward',
      recheckRef: expect.any(String),
    });
    expectOutcomes(session, [row.issuanceId]);
  });

  it('retries the same sealed position and rereads the first page when the owner rejects it as stale', async () => {
    const { nextPage } = await firstPage();
    const continuation = formFor(session, nextPage);
    gateway
      .mockResolvedValueOnce(Response.json(lastRevocations, { status: 503 }))
      .mockResolvedValueOnce(Response.json(lastRevocations, { status: 400 }))
      .mockResolvedValueOnce(Response.json(lastRevocations));

    expect(await submitIssuanceRevocations(continuation)).toStrictEqual({ kind: 'unavailable' });
    expect(await submitIssuanceRevocations(continuation)).toStrictEqual({ kind: 'stale' });
    expect(await submitIssuanceRevocations(formFor())).toStrictEqual({
      kind: 'found',
      revocations: [{ recheckRef: expect.any(String) }],
    });
    const after = revocationsUrl + '&cursor=' + firstRevocations.nextCursor;
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      revocationsUrl,
      after,
      after,
      revocationsUrl,
    ]);
  });

  it('refuses recovery without exposing previous rows when the owner denies access or the tenant changes', async () => {
    const previous = formFor();
    const { nextPage } = await firstPage();
    gateway
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json(firstRevocations, { status: 403 }));
    expect(await submitIssuanceRevocations(formFor(session, nextPage))).toStrictEqual({
      kind: 'unavailable',
    });
    expect(await submitIssuanceRevocations(previous)).toStrictEqual({ kind: 'forbidden' });
    jest.mocked(currentSession).mockResolvedValue(member('ORG-B'));
    expect(await submitIssuanceRevocations(previous)).toStrictEqual({ kind: 'forbidden' });
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      revocationsUrl,
      revocationsUrl + '&cursor=' + firstRevocations.nextCursor,
      revocationsUrl,
    ]);
  });

  it('refuses another tenant, actor or login even with valid new form credentials and identical subject', async () => {
    const { nextPage, ref } = await firstPage();
    const all = await mixedPage();
    const outcomes = await outcomesPage();
    const originalOutcomes = outcomesForm();
    const originalMixed = mixedForm();
    const original = formFor();
    gateway.mockClear();
    for (const reader of [
      member('ORG-B'),
      { ...session, issuedAt: session.issuedAt + 1 },
      {
        ...session,
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
          sub: 'subject',
          rasta_uid: 'USR-OTHER',
        }),
      },
    ]) {
      jest.mocked(currentSession).mockResolvedValue(reader);
      expect(await submitIssuanceRevocations(originalOutcomes)).toStrictEqual({
        kind: 'forbidden',
      });
      expect(
        await submitIssuanceRevocations(outcomesForm(outcomes.nextPage, reader)),
      ).toStrictEqual({
        kind: 'stale',
      });
      expect(await submitIssuanceLookup(recheckForm(outcomes.ref, reader))).toStrictEqual({
        kind: 'forbidden',
      });
      expect(await submitIssuanceRevocations(originalMixed)).toStrictEqual({ kind: 'forbidden' });
      expect(await submitIssuanceRevocations(mixedForm(all.nextPage, reader))).toStrictEqual({
        kind: 'stale',
      });
      expect(await submitIssuanceLookup(recheckForm(all.ref, reader))).toStrictEqual({
        kind: 'forbidden',
      });
      expect(await submitIssuanceRevocations(original)).toStrictEqual({ kind: 'forbidden' });
      expect(await submitIssuanceRevocations(formFor(reader, nextPage))).toStrictEqual({
        kind: 'stale',
      });
      expect(await submitIssuanceLookup(recheckForm(ref, reader))).toStrictEqual({
        kind: 'forbidden',
      });
    }
    jest.mocked(currentSession).mockResolvedValue(member('ORG-A', ['DRIVER', 'AUDITOR']));
    expect(await submitIssuanceRevocations(originalOutcomes)).toStrictEqual({ kind: 'forbidden' });
    expect(await submitIssuanceRevocations(originalMixed)).toStrictEqual({ kind: 'forbidden' });
    expect(await submitIssuanceRevocations(original)).toStrictEqual({ kind: 'forbidden' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rejects duplicate inputs, unbound forms, client owners, raw cursors and cross-purpose tokens locally', async () => {
    const { nextPage, ref } = await firstPage();
    gateway.mockClear();
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD, 'issuanceScope', 'revocationPage']) {
      const form = formFor(session, nextPage);
      form.append(field, String(form.get(field)));
      expect(await submitIssuanceRevocations(form)).toStrictEqual({ kind: 'forbidden' });
    }
    for (const field of [
      CSRF_FIELD,
      SUBMISSION_FIELD,
      'issuanceScope',
      'organizationId',
      'userId',
      'cursor',
      'limit',
    ]) {
      const form = formFor();
      form.set(field, 'other');
      expect(await submitIssuanceRevocations(form)).toStrictEqual({ kind: 'forbidden' });
    }
    for (const page of [ref, firstRevocations.nextCursor, nextPage + 'x', '']) {
      expect(await submitIssuanceRevocations(formFor(session, page))).toStrictEqual({
        kind: 'stale',
      });
    }
    expect(await submitIssuanceLookup(recheckForm(nextPage))).toStrictEqual({ kind: 'forbidden' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(['NO_SESSION', 'SESSION_UNAVAILABLE'] as const)(
    'refuses %s without an owner read',
    async (reason) => {
      jest.mocked(currentSession).mockResolvedValue(null);
      jest.mocked(missingSessionReason).mockResolvedValue(reason);
      expect(await submitIssuanceRevocations(formFor())).toStrictEqual({ kind: 'REFUSED', reason });
      expect(await submitIssuanceRevocations(outcomesForm())).toStrictEqual({
        kind: 'REFUSED',
        reason,
      });
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it.each([401, 403, 404, 429, 503])(
    'does not turn a %i response into an empty list',
    async (status) => {
      gateway.mockResolvedValueOnce(Response.json(lastRevocations, { status }));
      expect(await submitIssuanceRevocations(formFor())).toStrictEqual({
        kind: [401, 403, 404].includes(status) ? 'forbidden' : 'unavailable',
      });
      gateway.mockResolvedValueOnce(Response.json(firstIssuanceOutcomes, { status }));
      expect(await submitIssuanceRevocations(outcomesForm())).toStrictEqual({
        kind: [401, 403, 404].includes(status) ? 'forbidden' : 'unavailable',
      });
    },
  );

  it.each([
    { ...lastRevocations, source: 'LIVE' },
    { ...lastRevocations, userId: 'other' },
    { ...lastRevocations, summary },
    { ...lastRevocations, revocations: [{ ...row, amountRial: '990001' }] },
    { ...lastRevocations, revocations: [{ ...row, status: 'COMPENSATED' }] },
    { ...lastRevocations, revocations: [{ ...row, addedPoints: '1' }] },
    { ...lastRevocations, revocations: [{ ...row, addedPoints: 0 }] },
    { ...lastRevocations, revocations: [{ ...row, issuanceId: 'invalid/id' }] },
    { ...lastRevocations, revocations: [row, row] },
    { ...lastRevocations, revocations: [...firstRevocations.revocations, row] },
    { ...lastRevocations, nextCursor: row.issuanceId },
    { ...firstRevocations, nextCursor: row.issuanceId },
  ])('withholds malformed, nonzero or unrelated evidence (case %#)', async (data) => {
    gateway.mockResolvedValueOnce(Response.json(data));
    expect(await submitIssuanceRevocations(formFor())).toStrictEqual({ kind: 'malformed' });
  });

  it('rejects empty or repeated continuations instead of accepting a broken page boundary', async () => {
    const { nextPage } = await firstPage();
    for (const data of [firstRevocations, { source: 'FIXTURE', revocations: [] }]) {
      gateway.mockResolvedValueOnce(Response.json(data));
      expect(await submitIssuanceRevocations(formFor(session, nextPage))).toStrictEqual({
        kind: 'malformed',
      });
    }
  });
});

it('returns only a session-bound recheck for a retained pre-award revocation', async () => {
  const session = member();
  const id = 'private-pre-award';
  jest.mocked(currentSession).mockResolvedValue(session);
  gateway.mockResolvedValueOnce(Response.json(preAwardRevocation));
  const result = await submitIssuanceLookup(lookupForm(id, session));
  expect(result).toStrictEqual({ kind: 'revokedBeforeAward', recheckRef: expect.any(String) });
  if (result.kind !== 'revokedBeforeAward') throw new Error('Expected retained revocation');
  const envelope = Buffer.from(result.recheckRef.split('.')[0]!, 'base64url').toString();
  expectNotDisclosed(envelope, [id, 'ORG-A', 'USR-TEST', 'REVOKED_BEFORE_AWARD', 'addedPoints']);
  const other = member('ORG-B');
  jest.mocked(currentSession).mockResolvedValue(other);
  expect(await submitIssuanceLookup(recheckForm(result.recheckRef, other))).toStrictEqual({
    kind: 'forbidden',
  });
  expectOutcomes(session, [id]);
});

it('rechecks the personal outcome once on a private page retry after an outage', async () => {
  const session = member();
  const id = 'private-pre-award';
  jest.mocked(currentSession).mockResolvedValue(session);
  gateway.mockResolvedValueOnce(Response.json({}, { status: 503 }));
  const retry = await submitIssuanceLookup(lookupForm(id, session));
  expect(retry).toStrictEqual(unavailableDetail);
  expectOutcomes(session, [id]);
  if (retry.kind !== 'unavailable') throw new Error('Expected a sealed retry');
  expectNotDisclosed(retry.retryHref, [id, 'ORG-A', 'USR-TEST']);
  const query = Object.fromEntries(new URL(retry.retryHref, 'https://portal.test').searchParams);
  gateway.mockClear();
  expect(await submitIssuanceStatements(recheckForm(query.issuanceRef!), 'single')).toStrictEqual({
    kind: 'forbidden',
  });
  expect(gateway).not.toHaveBeenCalled();
  const html = await render(session, empty, 200, query, {
    outcome: Response.json(preAwardRevocation),
  });
  const section = issuanceSection(html);
  expect(section).toContain('پیش از ثبت امتیاز صدور');
  expect(section).toContain('هیچ امتیازی اضافه نشده است');
  expect(section).not.toContain('امتیاز آزمایشی این صدور');
  expectNotDisclosed(html, [id, 'REVOKED_BEFORE_AWARD', 'addedPoints']);
  expectOutcomes(
    session,
    [id],
    gateway.mock.calls.filter(([, init]) => init.method === 'POST'),
  );
});

it.each([
  { ...preAwardRevocation, source: 'LIVE' },
  { ...preAwardRevocation, userId: 'private-other' },
  { outcome: null },
  { ...absentOutcome, statement: issuedBreakdown },
  { ...absentOutcome, revocation: preAwardRevocation.outcome },
  { source: 'FIXTURE', statement: null },
  { source: 'FIXTURE', revocation: preAwardRevocation.outcome },
  { source: 'FIXTURE', outcome: { ...issuedBreakdown, ...preAwardRevocation.outcome } },
  {
    source: 'FIXTURE',
    outcome: { ...preAwardRevocation.outcome, issuanceId: 'private-other' },
  },
  { source: 'FIXTURE', outcome: { status: 'REVOKED', addedPoints: '0' } },
  { source: 'FIXTURE', outcome: { status: 'REVOKED_BEFORE_AWARD', addedPoints: 0 } },
  { source: 'FIXTURE', outcome: { status: 'REVOKED_BEFORE_AWARD', addedPoints: '1' } },
  { source: 'FIXTURE', outcome: { status: 'REVOKED_BEFORE_AWARD', addedPoints: '00' } },
])('withholds malformed or unexpected revocation evidence (case %#)', async (evidence) => {
  const session = member();
  jest.mocked(currentSession).mockResolvedValue(session);
  gateway.mockResolvedValueOnce(Response.json(evidence));
  expect(await submitIssuanceLookup(lookupForm())).toStrictEqual(unavailableDetail);
  expectOutcomes(session, [issued.issuanceId]);
});

it('reads the same personal award on every replay and never substitutes stale points', async () => {
  const form = recheckForm(await awardReference());
  for (const outcome of [issuedBreakdown, issuedAfterCompensation, issuedAfterCompensation]) {
    gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', outcome }));
    expect(await submitIssuanceLookup(form)).toStrictEqual({
      kind: 'found',
      points: outcome,
      recheckRef: expect.any(String),
    });
  }
  gateway
    .mockResolvedValueOnce(Response.json({ source: 'LIVE', outcome: issuedBreakdown }))
    .mockResolvedValueOnce(
      Response.json({
        source: 'FIXTURE',
        outcome: { ...issuedAfterCompensation, remainingPoints: '1' },
      }),
    )
    .mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockResolvedValueOnce(Response.json(absentOutcome))
    .mockResolvedValueOnce(
      Response.json({ code: 'FORBIDDEN', message: 'denied' }, { status: 403 }),
    );
  for (const expected of [
    unavailableDetail,
    unavailableDetail,
    unavailableDetail,
    { kind: 'missing' },
    { kind: 'forbidden' },
  ]) {
    expect(await submitIssuanceLookup(form)).toStrictEqual(expected);
  }
  expectOutcomes(member(), Array<string>(9).fill(issued.issuanceId));
});

it('rejects a recheck with fresh form proofs for another actor, tenant, login or denied role', async () => {
  const ref = await awardReference();
  expectOutcomes(member(), [issued.issuanceId]);
  stubReads(gateway, member(), fixture, 200);
  const history = await fetchMyIssuance(member());
  if (history?.kind !== 'OK') throw new Error('Expected issuance history');
  expect(gateway.mock.calls).toHaveLength(2);
  gateway.mockClear();
  expect(
    await submitIssuanceStatements(recheckForm(history.data.history[1]!.recheckRef), 'single'),
  ).toStrictEqual({
    kind: 'forbidden',
  });
  for (const session of [
    {
      ...member(),
      accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
        sub: 'subject',
        rasta_uid: 'USR-OTHER',
      }),
    },
    member('ORG-B'),
    { ...member(), csrfToken: 'new-login' },
    { ...member(), issuedAt: member().issuedAt + 1 },
    member('ORG-A', ['DRIVER', 'AUDITOR']),
  ]) {
    jest.mocked(currentSession).mockResolvedValue(session);
    for (const target of [ref, history.data.history[1]!.recheckRef]) {
      expect(await submitIssuanceLookup(recheckForm(target, session))).toStrictEqual({
        kind: 'forbidden',
      });
      expect(await submitIssuanceStatements(recheckForm(target, session), 'single')).toStrictEqual({
        kind: 'forbidden',
      });
    }
  }
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses ambiguous, tampered, expired or unbound rechecks before sending credentials', async () => {
  const ref = await awardReference();
  for (const field of ['issuanceReference', 'recheckRef']) {
    const form = recheckForm(ref);
    form.append(field, field === 'recheckRef' ? ref : revoked.issuanceId);
    expect(await submitIssuanceLookup(form)).toStrictEqual({ kind: 'invalid' });
    expect(await submitIssuanceStatements(form, 'single')).toStrictEqual({ kind: 'forbidden' });
  }
  for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
    const form = recheckForm(ref);
    form.set(field, 'invalid');
    expect(await submitIssuanceLookup(form)).toStrictEqual({ kind: 'forbidden' });
    expect(await submitIssuanceStatements(form, 'single')).toStrictEqual({ kind: 'forbidden' });
  }
  for (const invalid of [issued.issuanceId, 'x' + ref]) {
    expect(await submitIssuanceLookup(recheckForm(invalid))).toStrictEqual({ kind: 'forbidden' });
    expect(await submitIssuanceStatements(recheckForm(invalid), 'single')).toStrictEqual({
      kind: 'forbidden',
    });
  }
  const later = Date.now() + 61 * 60 * 1000;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
  try {
    expect(await submitIssuanceLookup(recheckForm(ref))).toStrictEqual({ kind: 'forbidden' });
    expect(await submitIssuanceStatements(recheckForm(ref), 'single')).toStrictEqual({
      kind: 'forbidden',
    });
  } finally {
    clock.mockRestore();
  }
  expectOutcomes(member(), [issued.issuanceId]);
});

it('rejects stale forms and treats foreign and absent references identically in the current tenant', async () => {
  const other = member('ORG-B');
  jest.mocked(currentSession).mockResolvedValue(other);
  expect(await submitIssuanceLookup(lookupForm())).toStrictEqual({ kind: 'forbidden' });
  expect(gateway).not.toHaveBeenCalled();
  const references = [
    issued.issuanceId,
    'absent',
    issued.issuanceId.toUpperCase(),
    issued.issuanceId.slice(0, -1),
  ];
  for (const reference of references) {
    gateway.mockResolvedValueOnce(Response.json(absentOutcome));
    const form = lookupForm(reference, other);
    form.set('organizationId', 'ORG-A');
    form.set('beneficiaryUserId', 'other');
    form.set('status', preAwardRevocation.outcome.status);
    form.set('addedPoints', '0');
    expect(await submitIssuanceLookup(form)).toStrictEqual({ kind: 'missing' });
  }
  expectOutcomes(other, references);
});

it.each([
  { source: 'LIVE', outcome: issuedBreakdown },
  { userId: 'other', outcome: null },
  { outcome: issuedStatement },
  { outcome: { ...issuedStatement, status: 'POSTED' } },
  { outcome: { ...issuedBreakdown, status: undefined } },
  { outcome: { ...issuedBreakdown, status: 'UNKNOWN' } },
  { outcome: { ...issuedBreakdown, status: 'COMPENSATED' } },
  { outcome: { ...reversedBreakdown, status: 'POSTED' } },
  { outcome: { ...issuedAfterCompensation, remainingPoints: '1' } },
  { outcome: { ...issuedAfterCompensation, capReductionPoints: '0' } },
  { outcome: { ...issuedStatement, status: 'POSTED', grantPoints: '15000' } },
  { outcome: { ...issuedStatement, status: 'POSTED', capReductionPoints: '2655' } },
  fixture,
  {},
  ...[
    { creditMinor: '990001' },
    { addedPoints: '0' },
    { grantPoints: 15000 },
    { grantPoints: 'invalid' },
    { grantPoints: '015000' },
    { grantPoints: '1000001', capReductionPoints: '987656' },
    { grantPoints: '12344', capReductionPoints: '-1' },
    { grantPoints: '12345', capReductionPoints: '-0' },
    { capReductionPoints: 2655 },
    { capReductionPoints: '02655' },
    { capReductionPoints: '2654' },
    { capReductionPoints: '15000', originalPoints: '0', remainingPoints: '0' },
    { originalPoints: 12345 },
    { originalPoints: 'invalid', remainingPoints: 'invalid' },
    { originalPoints: '012345', remainingPoints: '012345' },
    { originalPoints: '1000001', remainingPoints: '1000001' },
    { compensationPoints: '-1', remainingPoints: '12344' },
    { compensationPoints: '-15000', remainingPoints: '0' },
    { status: 'COMPENSATED', compensationPoints: '-15000', remainingPoints: '0' },
    { status: 'COMPENSATED', compensationPoints: '-1', remainingPoints: '12344' },
    { compensationPoints: '12345', remainingPoints: '0' },
    { compensationPoints: '-0' },
    { remainingPoints: '0' },
  ].map((change) => ({ outcome: { ...issuedBreakdown, ...change } })),
])(
  'withholds invalid or disclosing outcomes without fetching history (case %#)',
  async (change) => {
    const session = member();
    jest.mocked(currentSession).mockResolvedValue(session);
    gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', ...change }));
    expect(await submitIssuanceLookup(lookupForm())).toStrictEqual(unavailableDetail);
    expectOutcomes(session, [issued.issuanceId]);
  },
);

it('refuses malformed references and ambiguous or invalid form proofs before reading', async () => {
  jest.mocked(currentSession).mockResolvedValue(member());
  for (const value of ['', ' ' + issued.issuanceId, 'a'.repeat(129), 'a/b']) {
    expect(await submitIssuanceLookup(lookupForm(value))).toStrictEqual({ kind: 'invalid' });
  }
  const duplicate = lookupForm();
  duplicate.append('issuanceReference', revoked.issuanceId);
  expect(await submitIssuanceLookup(duplicate)).toStrictEqual({ kind: 'invalid' });
  for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
    const form = lookupForm();
    form.append(field, 'invalid');
    expect(await submitIssuanceLookup(form)).toStrictEqual({ kind: 'forbidden' });
    form.set(field, 'invalid');
    expect(await submitIssuanceLookup(form)).toStrictEqual({ kind: 'forbidden' });
  }
  expect(gateway).not.toHaveBeenCalled();
});

it.each(['NO_SESSION', 'SESSION_UNAVAILABLE'] as const)('fails closed on %s', async (reason) => {
  jest.mocked(currentSession).mockResolvedValue(null);
  jest.mocked(missingSessionReason).mockResolvedValue(reason);
  expect(await submitIssuanceLookup(lookupForm())).toStrictEqual({ kind: 'REFUSED', reason });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  [401, 'UNAUTHENTICATED'],
  [403, 'FORBIDDEN'],
  [404, 'NOT_FOUND'],
] as const)('withholds the result on gateway refusal (%i)', async (status, code) => {
  const ref = await awardReference();
  gateway.mockClear();
  gateway.mockResolvedValueOnce(Response.json({ code, message: 'denied' }, { status }));
  expect(await submitIssuanceLookup(lookupForm())).toStrictEqual({ kind: 'forbidden' });
  gateway.mockResolvedValueOnce(Response.json({ code, message: 'denied' }, { status }));
  expect(await submitIssuanceLookup(recheckForm(ref))).toStrictEqual({ kind: 'forbidden' });
  expectOutcomes(member(), [issued.issuanceId, issued.issuanceId]);
});

describe('personal issuance pages', () => {
  const size = 25;
  const totals = { originalPoints: '2051', compensationPoints: '-2001', remainingPoints: '50' };
  function batch(prefix: string) {
    const history = Array.from({ length: size }, (_, i) => ({
      ...issued,
      issuanceId: prefix + '-' + i,
      originalPoints: 1,
      remainingPoints: 1,
    }));
    return { ...fixture, history, summary: totals, nextCursor: prefix + '-' + (size - 1) };
  }
  const first = batch('private-first');
  const second = batch('private-second');
  const last = { ...fixture, history: [revoked], summary: totals };
  const filter = { ctx: pageContext(member()) };
  const compensated = { ...filter, issuance: 'compensated' };
  const retainedOnly = { ...filter, issuance: 'retainedOnly' };
  const retainedLabel = 'دارای امتیاز باقی‌مانده در کل سابقه';
  const next = 'صفحهٔ بعدی سابقهٔ صدور';
  const previous = 'صفحهٔ قبلی سابقهٔ صدور';
  const reset = 'صفحهٔ اول سابقهٔ صدور';
  const retry = 'تلاش دوباره برای همین صفحه';
  const detailRetry = 'دریافت دوبارهٔ جزئیات این صدور';

  function follow(section: string, label: string): Record<string, string> {
    const href = Array.from(section.matchAll(/href="([^"]*#issuance)"[^>]*>([^<]*)<\/a>/g)).find(
      (match) => match[2]?.startsWith(label),
    )?.[1];
    if (!href) throw new Error('Missing link ' + label);
    const link = new URL(href.replaceAll('&amp;', '&'), 'https://portal.test');
    expect(link.pathname).toBe('/rewards');
    const query = Object.fromEntries(link.searchParams);
    for (const token of [query.issuancePage, query.issuanceRef]) {
      if (!token) continue;
      const body = Buffer.from(token.split('.')[0] ?? '', 'base64url').toString();
      expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
      expect(body).not.toMatch(/private-|cursor|originalPoints|USR-TEST/i);
    }
    return query;
  }

  async function show(
    data: unknown,
    query: Record<string, string> = filter,
    status = 200,
    responses?: IssuanceResponses,
  ): Promise<string> {
    const html = await render(member(), data, status, query, responses);
    expect(html).not.toMatch(/private-first|private-second|nextCursor|[?&]cursor=/);
    return issuanceSection(html);
  }

  const pageSummary = { ...summary, originalPoints: '14371', remainingPoints: '12370' };
  const pageUrl = issuancePageUrl + '&cursor=' + first.nextCursor;

  const reversedSummary = {
    originalPoints: '14371',
    compensationPoints: '-2026',
    remainingPoints: '12345',
  };
  const reversedFirst = {
    ...first,
    summary: reversedSummary,
    history: first.history.map((row) => ({ ...row, compensationPoints: -1, remainingPoints: 0 })),
  };
  const reversedUrl = compensatedPageUrl + '&cursor=' + first.nextCursor;
  async function purchasePage(
    params: Record<string, string | string[]>,
    status: 503 | 200,
    actor = member(),
  ): Promise<string> {
    jest.mocked(currentSession).mockResolvedValue(actor);
    const owner = { organizationId: actor.organizationId, userId: 'USR-TEST' };
    const purchase = { ...owner, triggerEvent: 'ORDER_COMPLETED' };
    const grants = [2, 1].map((id) => ({
      ...purchase,
      id: 'RWD_' + String(id).padStart(26, '0'),
      grantedAt: '2026-04-04T10:00:00.000Z',
      points: 1,
    }));
    gateway.mockImplementation(async (url) => {
      if (String(url) === reversedUrl) return Response.json({ ...last, summary: reversedSummary });
      if (String(url) === pageUrl) return Response.json({ ...fixture, summary: pageSummary });
      if (String(url).startsWith(rewardsUrl + '/purchase?')) {
        const id = new URL(String(url)).searchParams.get('grantId');
        const grant = grants.find((row) => row.id === id);
        if (!grant) throw new Error('Unexpected purchase detail');
        return Response.json({ ...owner, totalPoints: 2, grossPoints: 1, grants: [grant] });
      }
      if (String(url) !== purchasesUrl) return Response.json({}, { status: 403 });
      if (status === 503) return Response.json({}, { status });
      const rewards = grants.map((grant) => ({
        ...grant,
        ruleId: 'private-rule',
        sourceReference: 'private-order-' + grant.id,
      }));
      return Response.json({
        balance: { ...owner, totalPoints: 2 },
        rewards,
        purchaseSummary: {
          ...purchase,
          grossPoints: 2,
          orderCount: 2,
          byRule: [{ ruleGrantId: rewards[0]?.id, grossPoints: 2, grantCount: 2 }],
        },
      });
    });
    const html = renderToStaticMarkup(await RewardsPage({ searchParams: Promise.resolve(params) }));
    expectNotDisclosed(html, [
      issued.issuanceId,
      revoked.issuanceId,
      first.nextCursor,
      'private-old',
      'private-order-',
    ]);
    return html;
  }

  it.each([
    ['retained', 'صدور ۲۶<', 'صدور ۲۷'],
    ['compensated', 'صدور ۲۶ (باطل‌شده)', 'صدور ۲۷'],
  ] as const)(
    'keeps the %s issuance page through repeated purchase retries and recovery',
    async (issuance, visible, hidden) => {
      const session = member();
      const page = follow(
        await show(
          issuance === 'compensated' ? reversedFirst : { ...first, summary: pageSummary },
          { ...filter, issuance },
        ),
        next,
      );
      const query = { ...page, history: 'purchases' };
      let params: Record<string, string> = {
        ...query,
        issuanceRef: issued.issuanceId,
        issuanceRetry: 'private-old',
      };
      gateway.mockClear();
      for (const status of [503, 503, 200] as const) {
        const html = await purchasePage(params, status, session);
        const section = issuanceSection(html);
        expect(section).toContain(visible);
        expect(section).not.toContain(hidden);
        expect(follow(section, reset)).toEqual({ ...filter, issuance });
        if (status === 503) {
          expect(html).toContain('دریافت امتیازها ممکن نشد');
          const target = purchaseRetry(html);
          expect(target.pathname + target.hash).toBe('/rewards#recent-grants');
          const again = Object.fromEntries(target.searchParams);
          expect(again).toEqual({ ...query, issuanceRetry: expect.any(String) });
          expect(again.issuanceRetry).not.toBe(params.issuanceRetry);
          params = again;
        } else {
          expect(html).not.toContain('دریافت امتیازها ممکن نشد');
          expect(html).toContain('امتیاز خریدهای تکمیل‌شده');
        }
      }
      for (const endpoint of [purchasesUrl, issuance === 'compensated' ? reversedUrl : pageUrl]) {
        const reads = gateway.mock.calls.filter(([url]) => String(url) === endpoint);
        expect(reads).toHaveLength(3);
        for (const [, init] of reads) {
          expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
          const headers = new Headers(init.headers);
          expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
          expect(headers.get('x-organization-id')).toBe(session.organizationId);
        }
      }
    },
  );

  it('keeps a valid page without a repeated filter or a foreign selection', async () => {
    const issuanceRef = await awardReference(member('ORG-B'));
    const page = follow(await show({ ...first, summary: pageSummary }, { ctx: filter.ctx }), next);
    const query = { ...page, history: 'purchases' };
    const failed = await purchasePage(
      { ...query, issuance: ['retained', 'compensated'], issuanceRef },
      503,
    );
    expect(failed).not.toContain(issuanceRef);
    const again = Object.fromEntries(purchaseRetry(failed).searchParams);
    expect(again).toEqual({ ...query, issuanceRetry: expect.any(String) });
    const recovered = issuanceSection(await purchasePage(again, 200));
    expect(recovered).toContain('صدور ۲۶<');
    expect(recovered).toContain('صدور ۲۷ (باطل‌شده)');
  });

  it('keeps the filtered page alongside the signed purchase pair in the GET retry', async () => {
    const page = follow(await show(reversedFirst, compensated), next);
    const query = { ...page, history: 'purchases' };
    const initial = await purchasePage(query, 200);
    const select = initial.match(/<select\b[^>]*name="pair"[^>]*>(.*?)<\/select>/)?.[1] ?? '';
    const pair = Array.from(
      select.matchAll(/<option value="([\w.-]+)"/g),
      (m) => m[1] ?? '',
    ).reverse();
    expect(pair).toHaveLength(2);
    const failed = await purchasePage({ ...query, pair, issuanceRef: issued.issuanceId }, 503);
    const form = failed
      .match(/<form\b[^>]*>.*?<\/form>/g)
      ?.find((item) => item.includes('تلاش دوباره'));
    expect(form).toContain('method="get"');
    expect(form).toContain('action="/rewards#purchase-comparison"');
    const fields = new URLSearchParams(
      Array.from((form ?? '').matchAll(/name="([^"]+)" value="([^"]+)"/g), ([, name, value]) => [
        name ?? '',
        value ?? '',
      ]),
    );
    const submitted = { ...Object.fromEntries(fields), pair: fields.getAll('pair') };
    expect(submitted).toEqual({ ...query, pair, issuanceRetry: expect.any(String) });
    const recovered = await purchasePage(submitted, 200);
    expect(recovered).toContain('امتیاز خریدهای تکمیل‌شده');
    expect(recovered).toContain('<h3>خرید ۲</h3><h3>خرید ۱</h3>');
    expect(issuanceSection(recovered)).toContain('صدور ۲۶ (باطل‌شده)');
    expect(issuanceSection(recovered)).not.toContain('صدور ۲۷');
  });

  it.each([
    ['another organization', member('ORG-B')],
    ['a previous login', { ...member(), issuedAt: member().issuedAt + 1 }],
  ] as const)('discards a signed page from %s even with fresh context', async (_reason, actor) => {
    const page = follow(await show({ ...first, summary: pageSummary }), next);
    const query = { ctx: pageContext(actor), history: 'purchases' };
    gateway.mockClear();
    const failed = await purchasePage({ ...page, ...query }, 503, actor);
    expect(Object.fromEntries(purchaseRetry(failed).searchParams)).toEqual(query);
    expect(failed).not.toContain(page.issuancePage);
    expect(gateway.mock.calls.some(([url]) => String(url).startsWith(issuanceUrl))).toBe(false);
  });

  const reversedAward = { ...issued, compensationPoints: -12345, remainingPoints: 0 };
  const pageTotals = {
    originalPoints: '12370',
    compensationPoints: '-12345',
    remainingPoints: '25',
  };
  const beforeReversalPage = { ...first, summary: pageTotals };
  const reversalPage = { ...fixture, history: [reversedAward], summary: pageTotals };

  it.each([
    [retry, 503, 200],
    [detailRetry, 200, 503],
    [retry, 503, 503],
    [detailRetry, 503, 503],
  ] as const)(
    'rereads the same award and page two via %s (history %i, detail %i)',
    async (label, historyStatus, detailStatus) => {
      const issuanceRef = await awardReference();
      const page = follow(await show(beforeReversalPage), next);
      gateway.mockClear();
      const outcome = (): Response =>
        Response.json({ source: 'FIXTURE', outcome: issuedAfterCompensation });
      const outage = await show(reversalPage, { ...page, issuanceRef }, historyStatus, {
        outcome: detailStatus === 503 ? Response.json({}, { status: 503 }) : outcome(),
      });
      const again = follow(outage, label);
      expect(again).toEqual({
        ...page,
        issuanceRef: expect.any(String),
        ...(label === retry && { issuanceRetry: expect.any(String) }),
      });
      expect(outage).not.toContain(issuanceRef);
      expect(again.issuanceRef).not.toBe(issuanceRef);
      const recovered = await show(reversalPage, again, 200, { outcome: outcome() });
      expect(recovered.split('</form>')[0]).toMatch(
        /امتیاز آزمایشی این صدور.*۱۲٬۳۴۵.*−۱۲٬۳۴۵.*>۰</,
      );
      expect(recovered).toMatch(
        /جمع امتیازهای ۱ مورد در این صفحه.*۱۲٬۳۴۵.*−۱۲٬۳۴۵.*>۰<.*صدور ۲۶ \(باطل‌شده\)/,
      );
      expect(recovered).not.toContain(retry);
      expect(recovered).not.toContain(detailRetry);
      expect(follow(recovered, reset)).toEqual({});
      expectOutcomes(
        member(),
        [issued.issuanceId, issued.issuanceId],
        gateway.mock.calls.filter(([, init]) => init.method === 'POST'),
      );
      const reads = gateway.mock.calls.filter(
        ([url, init]) => String(url).startsWith(issuancePageUrl) && init.method === 'GET',
      );
      expect(reads).toHaveLength(2);
      for (const [url, init] of reads) {
        expect(String(url)).toBe(issuancePageUrl + '&cursor=' + first.nextCursor);
        expect(init.cache).toBe('no-store');
        const headers = new Headers(init.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
        expect(headers.get('x-organization-id')).toBe(member().organizationId);
      }
    },
  );

  it('discards a foreign selection before retrying the current owner’s page', async () => {
    const issuanceRef = await awardReference(member('ORG-B'));
    const page = follow(await show(beforeReversalPage), next);
    gateway.mockClear();
    const outage = await show(reversalPage, { ...page, issuanceRef }, 503);
    expect(outage).not.toContain(issuanceRef);
    expect(outage).not.toContain(detailRetry);
    const again = follow(outage, retry);
    expect(again).toEqual({ ...page, issuanceRetry: expect.any(String) });
    const recovered = await show(reversalPage, again);
    expect(recovered).toContain('صدور ۲۶ (باطل‌شده)');
    expect(recovered).not.toContain('امتیاز آزمایشی این صدور');
    expect(gateway.mock.calls.every(([, init]) => init.method === 'GET')).toBe(true);
  });

  it.each([
    [
      'cappedOnly',
      'کاهش‌یافته بابت سقف',
      cappedPageUrl,
      /۲ مورد انتخاب‌شده.*۱۴٬۳۴۶.*−۲٬۰۰۱.*۱۲٬۳۴۵.*صدور ۱ \(باطل‌شده\).*صدور ۲</,
    ],
    [
      'cappedRetained',
      'مشمول سقف با امتیاز باقی‌مانده',
      cappedRetainedPageUrl,
      /۱ مورد انتخاب‌شده.*۱۲٬۳۴۵.*>۰<.*۱۲٬۳۴۵.*صدور ۱</,
    ],
    [
      'cappedCompensated',
      'مشمول سقف با کسر کامل امتیاز',
      cappedCompensatedPageUrl,
      /۱ مورد انتخاب‌شده.*۲٬۰۰۱.*−۲٬۰۰۱.*>۰<.*صدور ۱ \(باطل‌شده\)/,
    ],
  ] as const)(
    'finds %s behind 50 uncapped awards with separate global and selected totals',
    async (issuance, label, url, selected) => {
      const postings = [
        issued,
        revoked,
        ...first.history,
        ...second.history.map((row) => ({
          ...row,
          compensationPoints: -1,
          remainingPoints: 0,
        })),
      ];
      const capped = new Set([issued.issuanceId, revoked.issuanceId]);
      const start = await show(await issuanceResponse(postings, issuancePageUrl, capped).json());
      expect(start).toContain(next);
      const query = follow(start, label);
      expect(query).toEqual({ ...filter, issuance });
      const result = await show(await issuanceResponse(postings, url, capped).json(), query);
      expect(result).toMatch(/کل سابقه.*۱۴٬۳۹۶.*−۲٬۰۲۶.*۱۲٬۳۷۰/);
      expect(result).toMatch(selected);
      expect(result).toContain('جزئیات سقف و اصلاح صدور ۱');
      expect(result).not.toMatch(/private-|undefined|همه \(|صفحهٔ بعدی سابقهٔ صدور/);
      expect(follow(result, 'همه')).toEqual({});
      expect(
        gateway.mock.calls
          .map(([path]) => String(path))
          .filter((path) => path.startsWith(issuanceUrl)),
      ).toEqual([issuancePageUrl, url]);
    },
  );

  it.each([
    ['cappedRetained', cappedRetainedPageUrl, issued],
    ['cappedCompensated', cappedCompensatedPageUrl, revoked],
  ] as const)(
    'keeps %s on forward, return and refresh reads without accepting a foreign cursor',
    async (mode, url, older) => {
      const matches = [...first.history, ...second.history].map((row) =>
        older === issued ? row : { ...row, compensationPoints: -1, remainingPoints: 0 },
      );
      const postings = [older, ...matches, ...batch('private-uncapped').history];
      const capped = new Set([older, ...matches].map((row) => row.issuanceId));
      gateway.mockImplementation(async (path) => issuanceResponse(postings, String(path), capped));
      async function read(page?: string): Promise<IssuanceHistory> {
        const result = await fetchMyIssuance(member(), page, mode);
        if (result?.kind !== 'OK') throw new Error('Rejected capped page ' + result?.kind);
        return result.data;
      }
      const start = await read();
      expect(start.history).toHaveLength(size);
      const middle = await read(start.nextPage);
      expect(middle.offset).toBe(size);
      const end = await read(middle.nextPage);
      expect(end.history).toMatchObject([{ originalPoints: older.originalPoints }]);
      expect(end.offset).toBe(2 * size);
      expect(end.nextPage).toBeUndefined();
      expect(end.previousPage).toEqual(expect.any(String));
      const back = await read(end.previousPage);
      expect(back.history).toHaveLength(size);
      expect(back.offset).toBe(size);
      expect((await read(end.refreshPage)).offset).toBe(2 * size);
      const middleUrl = url + '&cursor=' + matches[size]?.issuanceId;
      const lastUrl = url + '&cursor=' + matches[0]?.issuanceId;
      expect(gateway.mock.calls.map(([path]) => String(path))).toEqual([
        url,
        middleUrl,
        lastUrl,
        url,
        middleUrl,
        url.replace('limit=25', 'limit=50'),
        lastUrl,
      ]);
      gateway.mockClear();
      for (const other of [
        'cappedOnly',
        mode === 'cappedRetained' ? 'cappedCompensated' : 'cappedRetained',
        'retainedOnly',
        'compensated',
        'constructor',
        ['cappedOnly'],
      ]) {
        expect(await fetchMyIssuance(member(), start.nextPage, other)).toEqual({ kind: 'STALE' });
        expect(await fetchMyIssuance(member(), end.previousPage, other)).toEqual({ kind: 'STALE' });
      }
      expect(await fetchMyIssuance(member('ORG-B'), start.nextPage, mode)).toEqual({
        kind: 'STALE',
      });
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it('keeps both criteria on a history retry and clears the cursor on a filter change', async () => {
    const selection = { ...filter, issuance: 'cappedRetained' };
    const query = follow(await show(first, selection), next);
    const outage = await show(second, query, 503);
    const retryQuery = follow(outage, retry);
    expect(retryQuery).toEqual({ ...query, issuanceRetry: expect.any(String) });
    const end = await show({ ...second, nextCursor: undefined }, retryQuery);
    expect(end).toContain('صدور ۲۶');
    expect(follow(end, 'کاهش‌یافته بابت سقف')).toEqual({ ...filter, issuance: 'cappedOnly' });
    expect(follow(end, reset)).toEqual(selection);
    expect(follow(end, retainedLabel)).toEqual(retainedOnly);
  });

  it('distinguishes no capped awards from no postings, without inventing cap counts', async () => {
    const start = await show(fixture);
    expect(start).toContain('همه (۲)');
    expect(start).not.toMatch(/بابت سقف \(|undefined/);
    const result = await show({ ...fixture, history: [] }, follow(start, 'کاهش‌یافته بابت سقف'));
    expect(result).toMatch(
      /۱۴٬۳۴۶.*−۲٬۰۰۱.*۱۲٬۳۴۵.*۰ مورد انتخاب‌شده.*موردی با این فیلتر پیدا نشد/,
    );
    expect(result).not.toContain('جزئیات سقف و اصلاح');
  });

  it.each([
    ['cappedOnly', originalOnly],
    ['cappedRetained', fixture],
    ['cappedCompensated', fixture],
    ['cappedOnly', { ...fixture, summary: totals }],
    [
      'cappedRetained',
      {
        ...first,
        summary: { originalPoints: '26', remainingPoints: '25', compensationPoints: '-1' },
      },
    ],
    [
      'cappedOnly',
      {
        ...fixture,
        history: [{ ...issued, originalPoints: 1_000_000, remainingPoints: 1_000_000 }],
        summary: { originalPoints: '1000000', remainingPoints: '1000000', compensationPoints: '0' },
      },
    ],
  ] as const)(
    'rejects inconsistent %s history %# before showing totals or actions',
    async (issuance, data) => {
      const section = await show(data, { ...filter, issuance });
      expect(section).toContain('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
      expect(section).not.toMatch(/جمع امتیاز|فیلتر سابقه|جزئیات سقف و اصلاح|private-/);
    },
  );

  it('finds a retained award behind 50 newer compensated postings in one filtered read', async () => {
    const postings = [
      issued,
      ...[...first.history, ...second.history].map((row) => ({
        ...row,
        compensationPoints: -row.originalPoints,
        remainingPoints: 0,
      })),
    ];
    const start = await show(await issuanceResponse(postings, issuancePageUrl).json());
    expect(start).toContain(next);
    expect(start).toContain('صدور ۲۵ (باطل‌شده)');
    const query = follow(start, retainedLabel);
    expect(query).toEqual(retainedOnly);
    const result = await show(await issuanceResponse(postings, retainedPageUrl).json(), query);
    expect(result).toMatch(
      /شبیه‌سازی.*کل سابقه.*۱۲٬۳۹۵.*−۵۰.*۱۲٬۳۴۵.*۱ مورد انتخاب‌شده.*۱۲٬۳۴۵.*>۰<.*۱۲٬۳۴۵.*صدور ۱<.*۱۲٬۳۴۵/,
    );
    expect(result).not.toMatch(/همه \(|صدور ۲|\(باطل‌شده\)/);
    expect(result).not.toContain(next);
    expect(follow(result, 'همه')).toEqual({});
    expect(
      gateway.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(issuanceUrl)),
    ).toEqual([issuancePageUrl, retainedPageUrl]);
  });

  it('distinguishes no retained awards from no postings and preserves the global reversal', async () => {
    const data = await issuanceResponse([revoked], retainedPageUrl).json();
    const result = await show(data, retainedOnly);
    expect(result).toMatch(/کل سابقه.*۲٬۰۰۱.*−۲٬۰۰۱.*>۰<.*۰ مورد انتخاب‌شده/);
    expect(result).toContain('موردی با این فیلتر پیدا نشد');
    expect(result).not.toMatch(/هنوز امتیازی|<details|همه \(/);
    expect(follow(result, 'همه')).toEqual({});
  });

  it('filters every forward, prefix, return and refresh read without losing reversed totals', async () => {
    // Long references force the reader to verify a digest instead of inlining the prefix.
    const retained = [...first.history, ...second.history].map((row) => ({
      ...row,
      issuanceId: row.issuanceId.padEnd(80, 'x'),
    }));
    const postings = [issued, ...retained, revoked];
    gateway.mockImplementation(async (url) => issuanceResponse(postings, String(url)));
    async function read(page?: string): Promise<IssuanceHistory> {
      const result = await fetchMyIssuance(member(), page, retainedOnly.issuance);
      if (result?.kind !== 'OK') throw new Error('Rejected retained page ' + result?.kind);
      expect(result.data.summary).toEqual({
        originalPoints: '14396',
        compensationPoints: '-2001',
        remainingPoints: '12395',
      });
      expect(result.data.history.every((row) => row.compensationPoints === 0)).toBe(true);
      expect(JSON.stringify(result.data)).not.toContain('private-');
      return result.data;
    }
    const start = await read();
    const middle = await read(start.nextPage);
    const end = await read(middle.nextPage);
    expect(end.history).toMatchObject([{ remainingPoints: issued.remainingPoints }]);
    expect(end.nextPage).toBeUndefined();
    expect((await read(end.previousPage)).offset).toBe(size);
    expect((await read(end.refreshPage)).offset).toBe(2 * size);
    const queries = gateway.mock.calls.map(([url]) => new URL(String(url)).searchParams);
    expect(queries.some((query) => query.get('limit') === String(2 * size))).toBe(true);
    for (const query of queries) {
      expect(query.getAll('retainedOnly')).toEqual(['true']);
      expect(query.has('compensatedOnly')).toBe(false);
    }
  });

  it('rejects a compensated row in the retained prefix before disclosing the refreshed page', async () => {
    gateway
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json({ ...second, nextCursor: undefined }));
    const start = await fetchMyIssuance(member(), undefined, retainedOnly.issuance);
    if (start?.kind !== 'OK' || !start.data.nextPage) throw new Error('Missing retained page');
    const end = await fetchMyIssuance(member(), start.data.nextPage, retainedOnly.issuance);
    if (end?.kind !== 'OK' || !end.data.refreshPage) throw new Error('Missing retained refresh');

    // Same identifiers and a balanced summary, but the first row is no longer retained.
    gateway.mockClear();
    gateway.mockResolvedValueOnce(
      Response.json({
        ...first,
        history: first.history.map((row, i) =>
          i === 0 ? { ...row, compensationPoints: -1, remainingPoints: 0 } : row,
        ),
        summary: { originalPoints: '2051', compensationPoints: '-2002', remainingPoints: '49' },
      }),
    );
    const refreshed = await fetchMyIssuance(member(), end.data.refreshPage, retainedOnly.issuance);
    expect(refreshed).toMatchObject({ kind: 'MALFORMED' });
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([retainedPageUrl]);
  });

  it('keeps the retained cursor only for the same mode and rejects foreign continuations before reads', async () => {
    const query = follow(await show(first, retainedOnly), next);
    const page = query.issuancePage;
    if (!page) throw new Error('Missing retained continuation');
    const end = await show({ ...second, nextCursor: undefined }, query);
    expect(end).toMatch(/جمع امتیازهای ۲۵ مورد انتخاب‌شده در این صفحه.*صدور ۲۶<.*صدور ۵۰</);
    expect(end).toContain('با تغییر فیلتر، نمایش از صفحهٔ اول شروع می‌شود.');
    expect(follow(end, retainedLabel)).toEqual(query);
    expect(follow(end, 'همه')).toEqual({});
    expect(follow(end, 'باطل‌شده')).toEqual(compensated);
    expect(follow(end, 'با امتیاز باقی‌مانده')).toEqual({ ...filter, issuance: 'retained' });
    expect(follow(end, reset)).toEqual(retainedOnly);
    const outage = await show(second, query, 503);
    expect(follow(outage, retry)).toEqual({ ...query, issuanceRetry: expect.any(String) });
    const other = follow(await show(reversedFirst, compensated), next);
    expect(follow(await show({ ...last, summary: reversedSummary }, other), retainedLabel)).toEqual(
      retainedOnly,
    );
    gateway.mockClear();
    for (const [session, params] of [
      [member(), { ...query, issuancePage: 'x' + page }],
      [member('ORG-B'), { ...query, ctx: pageContext(member('ORG-B')) }],
      [member(), { ...filter, issuancePage: page }],
      [member(), { ...query, issuance: 'retained' }],
      [member(), { ...query, issuance: 'compensated' }],
      [member(), { ...other, issuance: retainedOnly.issuance }],
    ] as const) {
      const section = issuanceSection(await render(session, first, 200, params));
      expect(section).toContain('پیوند این صفحه معتبر نیست');
      expect(section).not.toMatch(/جمع امتیاز|فیلتر سابقه|صدور ۱|private-/);
      expect(section).not.toContain(page);
    }
    const otherActor = actingAccessToken('ORG-A', ['DRIVER'], {
      sub: 'subject',
      rasta_uid: 'USR-OTHER',
    });
    for (const session of [
      { ...member(), accessToken: otherActor },
      { ...member(), issuedAt: member().issuedAt + 1 },
    ]) {
      expect(await fetchMyIssuance(session, page, retainedOnly.issuance)).toEqual({
        kind: 'STALE',
      });
    }
    expect(gateway.mock.calls.some(([url]) => String(url).startsWith(issuanceUrl))).toBe(false);
  });

  it.each([
    fixture,
    originalOnly,
    { ...fixture, history: [] },
    { ...first, nextCursor: undefined },
    {
      ...first,
      summary: { originalPoints: '2051', remainingPoints: '24', compensationPoints: '-2027' },
    },
    {
      ...first,
      summary: { originalPoints: '26', remainingPoints: '25', compensationPoints: '-1' },
    },
    { ...fixture, history: [issued], summary: { ...summary, remainingPoints: '12344' } },
    { ...fixture, history: [issued], organizationId: 'ORG-B' },
    { ...fixture, history: [{ ...issued, beneficiaryUserId: 'USR-OTHER' }] },
  ])('withholds inconsistent or foreign retained responses %#', async (data) => {
    const section = await show(data, retainedOnly);
    expect(section).toContain('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
    expect(section).not.toMatch(/جمع امتیاز|فیلتر سابقه|صدور ۱|ORG-B|USR-OTHER/);
  });

  it('finds an older reversal directly from a full first page of retained postings', async () => {
    const postings = [revoked, ...second.history, ...first.history];
    const start = await show(await issuanceResponse(postings, issuancePageUrl).json());
    expect(start).toContain(next);
    expect(start).not.toContain('(باطل‌شده)');
    const query = follow(start, 'باطل‌شده');
    expect(query).toEqual(compensated);
    const result = await show(await issuanceResponse(postings, compensatedPageUrl).json(), query);
    expect(result).toMatch(/شبیه‌سازی.*کل سابقه.*۲٬۰۵۱.*−۲٬۰۰۱.*>۵۰<.*صدور ۱ \(باطل‌شده\)/);
    expect(result).not.toContain(next);
    expect(follow(result, 'همه')).toEqual({});
    expect(
      gateway.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(issuanceUrl)),
    ).toEqual([issuancePageUrl, compensatedPageUrl]);
  });

  it('scopes forward, return and refresh reads to reversed awards while preserving retained totals', async () => {
    const postings = [revoked, ...first.history, ...second.history].map((row) => ({
      ...row,
      compensationPoints: -row.originalPoints,
      remainingPoints: 0,
    }));
    postings.push(issued);
    gateway.mockImplementation(async (url) => issuanceResponse(postings, String(url)));
    async function read(page?: string): Promise<IssuanceHistory> {
      const result = await fetchMyIssuance(member(), page, 'compensated');
      if (result?.kind !== 'OK') throw new Error('Rejected reversal page ' + result?.kind);
      expect(result.data.summary).toEqual({
        originalPoints: '14396',
        compensationPoints: '-2051',
        remainingPoints: '12345',
      });
      expect(result.data.history.every((row) => row.compensationPoints < 0)).toBe(true);
      expect(JSON.stringify(result.data)).not.toContain('private-');
      return result.data;
    }
    const start = await read();
    const middle = await read(start.nextPage);
    const end = await read(middle.nextPage);
    expect(end.history).toHaveLength(1);
    expect(end.nextPage).toBeUndefined();
    expect((await read(end.previousPage)).offset).toBe(size);
    expect((await read(end.refreshPage)).offset).toBe(2 * size);
    for (const [url] of gateway.mock.calls)
      expect(new URL(String(url)).searchParams.get('compensatedOnly')).toBe('true');
  });

  it('resets switched views and rejects altered, foreign and cross-filter continuations before issuance reads', async () => {
    const query = follow(await show(reversedFirst, compensated), next);
    const page = query.issuancePage;
    if (!page) throw new Error('Missing reversal continuation');
    const end = await show({ ...last, summary: reversedSummary }, query);
    expect(follow(end, 'همه')).toEqual({});
    expect(follow(end, 'با امتیاز باقی‌مانده')).toEqual({ ...filter, issuance: 'retained' });
    expect(follow(end, reset)).toEqual(compensated);
    const unfiltered = follow(await show(first), next);
    gateway.mockClear();
    for (const [session, params] of [
      [member(), { ...query, issuancePage: 'x' + page }],
      [member('ORG-B'), { ...query, ctx: pageContext(member('ORG-B')) }],
      [member(), { ...filter, issuancePage: page }],
      [member(), { ...query, issuance: 'retained' }],
      [member(), { ...unfiltered, issuance: 'compensated' }],
    ] as const) {
      const section = issuanceSection(await render(session, reversedFirst, 200, params));
      expect(section).toContain('پیوند این صفحه معتبر نیست');
      expect(section).not.toMatch(/جمع امتیاز|فیلتر سابقه|صدور ۱|private-/);
      expect(section).not.toContain(page);
    }
    expect(gateway.mock.calls.some(([url]) => String(url).startsWith(issuanceUrl))).toBe(false);
  });

  it.each([
    fixture,
    { ...last, history: [] },
    {
      ...reversedFirst,
      summary: { originalPoints: '26', remainingPoints: '1', compensationPoints: '-25' },
    },
  ])('withholds inconsistent reversal responses %#', async (data) => {
    const section = await show(data, compensated);
    expect(section).toContain('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
    expect(section).not.toMatch(/جمع امتیاز|فیلتر سابقه|صدور ۱/);
  });

  it('keeps global fixture totals separate from page counts and reaches a later reversal after an outage', async () => {
    const start = await show(first);
    expect(start).toMatch(/شبیه‌سازی.*کل سابقه.*۲٬۰۵۱.*−۲٬۰۰۱.*>۵۰</);
    expect(start).not.toContain('صدور ۵۱');
    const middleQuery = follow(start, next);
    expect(middleQuery).toEqual({ ...filter, issuancePage: expect.any(String) });
    const middle = await show(second, middleQuery);
    expect(follow(middle, reset)).toEqual({});
    expect(follow(middle, 'باطل‌شده')).toEqual(compensated);
    const all = follow(middle, 'همه');
    expect(all).toEqual({ ctx: filter.ctx, issuancePage: middleQuery.issuancePage });
    const unfiltered = await show(second, all);
    expect(unfiltered).toMatch(
      /کل سابقه.*۲٬۰۵۱.*جمع امتیازهای ۲۵ مورد در این صفحه.*>۲۵<.*صدور ۲۶<.*صدور ۵۰</,
    );
    const endQuery = follow(middle, next);
    expect(endQuery.issuancePage).not.toEqual(middleQuery.issuancePage);
    const outage = await show(last, endQuery, 503);
    expect(outage).not.toMatch(/جمع امتیازهای صدور|۲٬۰۵۱|صدور ۵۱|هنوز امتیازی/);
    expect(follow(outage, reset)).toEqual({});
    const again = follow(outage, retry);
    expect(again).toEqual({ ...endQuery, issuanceRetry: expect.any(String) });
    const retried = follow(await show(last, again, 503), retry);
    expect(retried).toEqual({ ...endQuery, issuanceRetry: expect.any(String) });
    expect(retried.issuanceRetry).not.toEqual(again.issuanceRetry);
    const end = await show(last, retried);
    expect(end).toMatch(
      /کل سابقه.*۲٬۰۵۱.*−۲٬۰۰۱.*>۵۰<.*جمع امتیازهای ۱ مورد در این صفحه.*۲٬۰۰۱.*−۲٬۰۰۱.*>۰<.*صدور ۵۱ \(باطل‌شده\)/,
    );
    expect(end).not.toContain(next);
    expect(follow(end, reset)).toEqual({});
    expect(
      gateway.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/issuance')),
    ).toEqual([
      issuancePageUrl,
      ...[first, first, second, second, second].map(
        ({ nextCursor }) => issuancePageUrl + '&cursor=' + nextCursor,
      ),
    ]);
  });

  async function backToSecond(): Promise<Record<string, string>> {
    const start = await show(first);
    expect(start).not.toContain(previous);
    const middle = await show(second, follow(start, next));
    expect(middle).not.toContain(previous);
    expect(middle).toContain('صدور ۲۶');
    const end = await show(last, follow(middle, next));
    const back = follow(end, previous);
    expect(back).toEqual({ ...filter, issuancePage: expect.any(String) });
    gateway.mockClear();
    return back;
  }

  it('returns from page three to fresh compensation evidence on page two', async () => {
    const back = await backToSecond();
    // Both the prefix and the target page acquired a reversal since the first read.
    const updated = (page: typeof first) => ({
      ...page,
      summary: { ...totals, compensationPoints: '-2003', remainingPoints: '48' },
      history: page.history.map((row, i) =>
        i === 0 ? { ...row, compensationPoints: -1, remainingPoints: 0 } : row,
      ),
    });
    const middle = await show(updated(second), back, 200, {
      prefix: Response.json(updated(first)),
    });
    expect(middle).toMatch(
      /کل سابقه.*۲٬۰۵۱.*−۲٬۰۰۳.*>۴۸<.*جمع امتیازهای ۲۵ مورد در این صفحه.*−۱.*>۲۴<.*صدور ۲۶ \(باطل‌شده\)/,
    );
    expect(middle).not.toMatch(/صدور ۱ |صدور ۵۱/);
    expect(follow(middle, reset)).toEqual({});
    expect(follow(middle, 'همه')).toEqual({ ctx: filter.ctx, issuancePage: back.issuancePage });
    const reads = gateway.mock.calls.filter(([url]) => String(url).startsWith(issuanceUrl));
    expect(reads.map(([url]) => String(url))).toEqual([issuancePageUrl, pageUrl]);
    for (const [, init] of reads) {
      expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
      expect(headers.get('x-organization-id')).toBe(member().organizationId);
    }
    const end = await show({ ...last, summary: updated(second).summary }, follow(middle, next));
    expect(end).toContain('صدور ۵۱ (باطل‌شده)');
  });

  it('withholds awards on return if the prefix, target order or fresh totals disagree', async () => {
    const back = await backToSecond();
    const swapped = (page: typeof first) => ({
      ...page,
      history: [page.history[1], page.history[0], ...page.history.slice(2)],
    });
    for (const [prefix, target] of [
      [swapped(first), second],
      [first, swapped(second)],
      [{ ...first, summary: { ...totals, remainingPoints: '51' } }, second],
      [
        first,
        { ...second, summary: { ...totals, compensationPoints: '-2002', remainingPoints: '49' } },
      ],
    ] as const) {
      const error = await show(target, back, 200, { prefix: Response.json(prefix) });
      expect(error).toContain('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
      expect(error).not.toMatch(/جمع امتیاز|فیلتر سابقه|صفحهٔ بعدی/);
      expect(follow(error, reset)).toEqual({});
    }
  });

  it('rejects expired or foreign return links before any issuance read', async () => {
    const back = await backToSecond();
    const page = back.issuancePage;
    if (!page) throw new Error('Missing previous page');
    async function expectStale(session: WebSession): Promise<void> {
      const html = await render(session, last, 200, { ...back, ctx: pageContext(session) });
      const section = issuanceSection(html);
      expect(section).toContain('پیوند این صفحه معتبر نیست');
      expect(section).not.toMatch(/جمع امتیاز|۲٬۰۰۱|صدور ۵۱|فیلتر سابقه/);
      expect(html).not.toContain(page);
      expect(follow(section, reset)).toEqual({});
    }
    await expectStale(member('ORG-B'));
    await expectStale({ ...member(), issuedAt: member().issuedAt + 1 });
    const otherActor = actingAccessToken('ORG-A', ['DRIVER'], {
      sub: 'subject',
      rasta_uid: 'USR-OTHER',
    });
    expect(await fetchMyIssuance({ ...member(), accessToken: otherActor }, page)).toEqual({
      kind: 'STALE',
    });
    expect(await fetchMyIssuance(member(), 'x' + page)).toEqual({ kind: 'STALE' });
    const later = Date.now() + 61 * 60 * 1000;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    try {
      await expectStale(member());
    } finally {
      clock.mockRestore();
    }
    expect(gateway.mock.calls.some(([url]) => String(url).startsWith(issuanceUrl))).toBe(false);
  });

  it('drops ascending links and offers a clean restart for a rejected cursor', async () => {
    const query = follow(await show(first), next);
    const token = query.issuancePage;
    if (!token) throw new Error('Missing continuation');
    const { sealed } = JSON.parse(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString());
    const legacy = signPayload(member(), 'reward-personal-issuance-page', { sealed }, 60);
    gateway.mockClear();
    const stale = await show(first, { ...query, issuancePage: legacy });
    expect(stale).toContain('پیوند این صفحه معتبر نیست');
    expect(stale).not.toContain(legacy);
    expect(follow(stale, reset)).toEqual({});
    expect(gateway.mock.calls.some(([url]) => String(url).startsWith(issuanceUrl))).toBe(false);

    const rejected = await show({ ...fixture, owner: 'private-other' }, query, 400);
    expect(rejected).toContain('پیوند این صفحه معتبر نیست');
    expect(rejected).not.toContain('private-other');
    expect(rejected).not.toContain(token);
    const restart = follow(rejected, reset);
    expect(restart).toEqual({});
    expect(await show(fixture, restart)).toContain('صدور ۲ (باطل‌شده)');
    expect(
      gateway.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith(issuanceUrl)),
    ).toEqual([pageUrl, issuancePageUrl]);
  });

  it('resets stale organization context and rejects replay even with a fresh context', async () => {
    const query = follow(await show(first), next);
    const page = query.issuancePage;
    if (!page) throw new Error('Missing page');
    const other = member('ORG-B');
    gateway.mockClear();
    const switched = await render(other, empty, 200, query);
    expect(switched).toContain('هنوز امتیازی برای صدور');
    expect(switched).not.toContain(page);
    expect(
      gateway.mock.calls
        .filter(([url]) => String(url).includes('/issuance'))
        .map(([url]) => String(url)),
    ).toEqual([issuancePageUrl]);
    gateway.mockClear();
    const replay = await render(other, first, 200, { ...query, ctx: pageContext(other) });
    expect(replay).toContain('پیوند این صفحه معتبر نیست');
    expect(replay).not.toContain(page);
    expect(gateway.mock.calls.some(([url]) => String(url).includes('/issuance'))).toBe(false);
    gateway.mockClear();
    for (const session of [
      { ...member(), issuedAt: member().issuedAt + 1 },
      { ...member(), csrfToken: 'new-login' },
      {
        ...member(),
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
          sub: 'subject',
          rasta_uid: 'USR-OTHER',
        }),
      },
    ])
      expect(await fetchMyIssuance(session, page)).toEqual({ kind: 'STALE' });
    for (const bad of [first.nextCursor, [page, page], 'x' + page]) {
      expect(await fetchMyIssuance(member(), bad)).toEqual({ kind: 'STALE' });
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([1, 2])('rejects an equal-value non-cursor replay following page %i', async (pages) => {
    const points = String(size * pages + 1);
    const summary = { originalPoints: points, compensationPoints: '0', remainingPoints: points };
    let query: Record<string, string> = { ctx: filter.ctx };
    for (const page of [first, second].slice(0, pages)) {
      query = follow(await show({ ...page, summary }, query), next);
    }

    const terminal = { ...fixture, summary, history: [first.history[0]] };
    const error = await show(terminal, query);
    expect(error).toContain('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
    expect(error).not.toMatch(/جمع امتیاز|فیلتر سابقه|<form|صفحهٔ بعدی/);
    expect(follow(error, reset)).toEqual({});

    const distinct = { ...first.history[0], issuanceId: 'private-second-final' };
    const end = await show({ ...terminal, history: [distinct] }, query);
    expect(end).toContain(pages === 1 ? 'صدور ۲۶<' : 'صدور ۵۱<');
    expect(end).not.toContain(next);
  });

  it.each([16, 110])(
    'keeps the original descending traversal when awards arrive between reads (ID width %i)',
    async (width) => {
      const postings = Array.from({ length: 2 * size + 1 }, (_, index) => ({
        issuanceId: ('private-' + index).padEnd(width, 'x'),
        originalPoints: index + 1,
        remainingPoints: index === size - 1 ? 0 : index + 1,
        compensationPoints: index === size - 1 ? -size : 0,
      }));
      const expected = postings.map((row) => row.originalPoints).reverse();
      gateway.mockImplementation(async (url) => issuanceResponse(postings, String(url)));
      async function read(page?: string): Promise<IssuanceHistory> {
        const result = await fetchMyIssuance(member(), page);
        if (result?.kind !== 'OK') throw new Error('Unexpected issuance read ' + result?.kind);
        expect(JSON.stringify(result.data)).not.toContain('private-');
        return result.data;
      }

      const newest = await read();
      expect(newest.history[0]?.originalPoints).toBe(expected[0]);
      postings.push(issued, revoked);
      const middle = await read(newest.nextPage);
      expect(middle.history[1]).toMatchObject({ compensationPoints: -size, remainingPoints: 0 });
      expect(middle.summary).toEqual({
        originalPoints: '15672',
        remainingPoints: '13646',
        compensationPoints: '-2026',
      });
      postings.push({
        ...issued,
        issuanceId: 'private-latest',
        originalPoints: 7,
        remainingPoints: 7,
      });
      const oldest = await read(middle.nextPage);
      const traversal = [...newest.history, ...middle.history, ...oldest.history];
      expect(traversal.map((row) => row.originalPoints)).toEqual(expected);
      expect(new Set(traversal.map((row) => row.matchKey)).size).toBe(expected.length);
      expect(oldest.nextPage).toBeUndefined();

      const changed = postings[size];
      if (!changed) throw new Error('Missing posting');
      changed.compensationPoints = -changed.originalPoints;
      changed.remainingPoints = 0;
      for (const link of [middle.refreshPage, oldest.previousPage]) {
        const current = await read(link);
        expect(current.history.map((row) => row.matchKey)).toEqual(
          middle.history.map((row) => row.matchKey),
        );
        expect(current.history[0]).toMatchObject({ compensationPoints: -26, remainingPoints: 0 });
        expect(current.summary.compensationPoints).toBe('-2052');
        expect((await read(current.nextPage)).history[0]?.matchKey).toBe(
          oldest.history[0]?.matchKey,
        );
      }
      const refreshed = await read();
      expect(refreshed.history.slice(0, 4).map((row) => row.originalPoints)).toEqual([
        7, 2001, 12345, 51,
      ]);
      expect(refreshed.history[1]?.compensationPoints).toBe(-2001);
      gateway.mockClear();
      for (const link of [middle.nextPage, middle.refreshPage, oldest.previousPage])
        expect(await fetchMyIssuance(member('ORG-B'), link)).toEqual({ kind: 'STALE' });
      expect(gateway).not.toHaveBeenCalled();
    },
  );

  it('rejects overlaps, changed awards and reversals disguised by growth in live totals', async () => {
    const page = follow(await show(first), next).issuancePage;
    const added = { ...issued, issuanceId: 'private-fresh' };
    const replaced = first.history.map((row, i) =>
      i === 0 ? { ...row, issuanceId: 'private-replaced' } : row,
    );
    const reversed = first.history.map((row, i) =>
      i === 0 ? { ...row, compensationPoints: -1, remainingPoints: 0 } : row,
    );
    for (const [prefix, latest] of [
      [first.history, { ...added, issuanceId: 'private-second-0' }],
      [replaced, added],
      [reversed, added],
    ] as const) {
      const postings = [...prefix, ...second.history, revoked].reverse();
      postings.push(latest);
      gateway.mockImplementation(async (url) => issuanceResponse(postings, String(url)));
      expect(await fetchMyIssuance(member(), page)).toMatchObject({ kind: 'MALFORMED' });
    }
  });

  it('limits recovery reads and resets when the descending prefix can no longer be followed', async () => {
    const page = follow(await show(first), next).issuancePage;
    const postings = [...first.history, ...second.history, revoked].reverse();
    const limit = 100;
    for (let i = 0; i < limit; i++) postings.push({ ...issued, issuanceId: 'private-extra-' + i });
    gateway.mockImplementation(async (url) => issuanceResponse(postings, String(url)));
    expect(await fetchMyIssuance(member(), page)).toMatchObject({
      kind: 'OK',
      data: { offset: size },
    });
    gateway.mockImplementation(async (url) =>
      String(url).includes('cursor=private-extra-')
        ? Response.json({}, { status: 400 })
        : issuanceResponse(postings, String(url)),
    );
    expect(await fetchMyIssuance(member(), page)).toEqual({ kind: 'STALE' });
    postings.push(issued);
    gateway.mockClear();
    gateway.mockImplementation(async (url) => issuanceResponse(postings, String(url)));
    expect(await fetchMyIssuance(member(), page)).toEqual({ kind: 'STALE' });
    expect(gateway).toHaveBeenCalledTimes(2 + limit / size);
  });

  it('verifies a long sealed history across bounded reads before accepting another award', async () => {
    const count = 5 * size;
    const points = String(count + 1);
    const summary = { originalPoints: points, compensationPoints: '0', remainingPoints: points };
    const rows = Array.from({ length: count + 1 }, (_, index) => ({
      ...first.history[0],
      issuanceId: ('private-first-' + index).padEnd(128, 'x'),
    }));
    function response(start: number, end: number, history = rows.slice(start, end)): Response {
      return Response.json({
        ...fixture,
        history,
        summary,
        ...(end <= count && { nextCursor: rows[end - 1]?.issuanceId }),
      });
    }

    let page: string | undefined;
    for (let offset = 0; offset < count; offset += size) {
      if (offset) gateway.mockResolvedValueOnce(response(0, offset));
      gateway.mockResolvedValueOnce(response(offset, offset + size));
      const result = await fetchMyIssuance(member(), page);
      if (result?.kind !== 'OK' || !result.data.nextPage) throw new Error('Missing continuation');
      expect(JSON.stringify(result.data)).not.toContain('private-first');
      page = result.data.nextPage;
      expect(page.length).toBeLessThanOrEqual(4096);
    }

    gateway.mockClear();
    expect(await fetchMyIssuance(member('ORG-B'), page)).toEqual({ kind: 'STALE' });
    expect(gateway).not.toHaveBeenCalled();
    gateway.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    expect(await fetchMyIssuance(member(), page)).toMatchObject({
      kind: 'UNAVAILABLE',
      status: 503,
    });
    expect(gateway).toHaveBeenCalledTimes(1);

    const changed = rows.slice(0, 100);
    changed[0] = { ...changed[0]!, originalPoints: 2, remainingPoints: 2 };
    for (const prefix of [response(1, 101), response(0, 100, changed)]) {
      gateway.mockClear();
      gateway.mockResolvedValueOnce(prefix).mockResolvedValueOnce(response(100, count));
      expect(await fetchMyIssuance(member(), page)).toMatchObject({ kind: 'MALFORMED' });
      expect(gateway).toHaveBeenCalledTimes(2);
    }

    let back: string | undefined;
    for (const index of [0, count]) {
      gateway.mockClear();
      gateway
        .mockResolvedValueOnce(response(0, 100))
        .mockResolvedValueOnce(response(100, count))
        .mockResolvedValueOnce(Response.json({ ...fixture, summary, history: [rows[index]] }));
      const result = await fetchMyIssuance(member(), page);
      expect(result?.kind).toBe(index === count ? 'OK' : 'MALFORMED');
      expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
        issuanceUrl + '?limit=100&sortDir=desc',
        issuancePageUrl + '&cursor=' + rows[99]?.issuanceId,
        issuancePageUrl + '&cursor=' + rows[count - 1]?.issuanceId,
      ]);
      if (result?.kind === 'OK') back = result.data.previousPage;
    }

    for (const offset of [count - size, count - 2 * size]) {
      if (!back) throw new Error('Missing previous page');
      expect(back.length).toBeLessThanOrEqual(4096);
      gateway.mockClear();
      gateway
        .mockResolvedValueOnce(response(0, offset))
        .mockResolvedValueOnce(response(offset, offset + size));
      const result = await fetchMyIssuance(member(), back);
      expect(result).toMatchObject({
        kind: 'OK',
        data: { offset, previousPage: expect.any(String), nextPage: expect.any(String) },
      });
      expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
        issuanceUrl + '?limit=' + offset + '&sortDir=desc',
        issuancePageUrl + '&cursor=' + rows[offset - 1]?.issuanceId,
      ]);
      if (result?.kind === 'OK') back = result.data.previousPage;
    }
  });

  it('withholds inconsistent, replayed or incomplete pages and provides a clean restart', async () => {
    const query = follow(await show(first), next);
    for (const response of [
      first,
      originalOnly,
      last,
      { ...last, history: [] },
      { ...second, summary: { ...totals, remainingPoints: '51', originalPoints: '2052' } },
      {
        ...second,
        history: [
          ...second.history.slice(2),
          { ...revoked, issuanceId: 'private-second-extra' },
          revoked,
        ],
        nextCursor: revoked.issuanceId,
      },
    ]) {
      const error = await show(response, query);
      expect(error).toContain('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
      expect(error).not.toMatch(/جمع امتیاز|فیلتر سابقه|<form|صفحهٔ بعدی/);
      expect(follow(error, reset)).toEqual({});
    }
  });

  it.each([
    { nextCursor: 'another-id' },
    { history: first.history.slice(1) },
    { history: [...first.history, revoked], nextCursor: revoked.issuanceId },
    { summary: { ...totals, compensationPoints: '-02001' } },
    { summary: { ...totals, originalPoints: '2025', remainingPoints: '24' } },
    { summary: { originalPoints: '25', compensationPoints: '0', remainingPoints: '25' } },
  ])('rejects invalid continuation evidence on the first page (case %#)', async (change) => {
    const section = await show({ ...first, ...change });
    expect(section).toContain('دریافت سابقهٔ صدور بیمه‌نامه ممکن نشد');
    expect(section).not.toMatch(/جمع امتیاز|صفحهٔ بعدی/);
  });
});
