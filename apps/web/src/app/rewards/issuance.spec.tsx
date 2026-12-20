/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { expectNotDisclosed } from '@rasta/testing';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type * as Transport from '@/server/credential-fetch';
import { credentialFetch } from '@/server/credential-fetch';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import { fetchMyIssuance } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { mintSubmissionId } from '@/server/submission';
import { nonStandardSpelling } from '@/test/orthography';
import { submitIssuanceLookup } from './actions';
import {
  issuanceUrl,
  issued,
  revoked,
  summary,
  fixture,
  mixed,
  empty,
  member,
  stubReads,
} from './issuance.fixtures';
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
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }));

const gateway = jest.mocked(credentialFetch);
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

function lookupForm(reference = issued.issuanceId, session = member()): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, session.csrfToken);
  form.set(SUBMISSION_FIELD, mintSubmissionId(session));
  form.set('issuanceReference', reference);
  return form;
}

async function render(
  session: WebSession,
  data: unknown,
  status = 200,
  query: Record<string, string | string[]> = { ctx: pageContext(member()) },
): Promise<string> {
  jest.mocked(currentSession).mockResolvedValue(session);
  stubReads(gateway, session, data, status);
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
  expect(await fetchMyIssuance(member())).toStrictEqual({
    kind: 'OK',
    data: {
      summary,
      history: [
        { originalPoints: 12345, compensationPoints: 0, remainingPoints: 12345 },
        { originalPoints: 2001, compensationPoints: -2001, remainingPoints: 0 },
      ],
    },
  });
});

it('filters mixed awards locally with independent totals and original positions', async () => {
  const all = issuanceSection(await render(member(), mixed));
  expect(all).toContain('همه (۴)');
  expect(all).toContain('با امتیاز باقی‌مانده (۲)');
  expect(all).toContain('باطل‌شده با کسر کامل امتیاز (۲)');
  expect(all).not.toContain('مورد انتخاب‌شده');
  const retained = issuanceSection(
    await render(member(), mixed, 200, filterQuery(all, 'retained')),
  );
  const compensated = issuanceSection(
    await render(member(), mixed, 200, filterQuery(retained, 'compensated')),
  );
  for (const section of [retained, compensated]) {
    expect(section).toMatch(/کل سابقه.*۱۴٬۵۰۰.*−۲٬۱۰۰.*۱۲٬۴۰۰.*۲ مورد انتخاب‌شده/);
    expect(section).toContain('جزئیات ۲ مورد صدور');
  }
  expect(retained).toMatch(/مورد انتخاب‌شده.*۱۲٬۴۰۰.*>۰<.*۱۲٬۴۰۰.*<details open/);
  expect(retained).toMatch(/صدور ۱<.*۱۲٬۳۴۵.*صدور ۳<.*۵۵/);
  expect(retained).not.toMatch(/صدور [۲۴]|۲٬۰۰۱|۹۹/);
  expect(compensated).toMatch(/مورد انتخاب‌شده.*۲٬۱۰۰.*−۲٬۱۰۰.*>۰<.*<details open/);
  expect(compensated).toMatch(/صدور ۲ \(باطل‌شده\).*−۲٬۰۰۱.*صدور ۴ \(باطل‌شده\).*−۹۹/);
  expect(compensated).not.toMatch(/صدور [۱۳]|۱۲٬۳۴۵|۵۵/);
  expect(
    gateway.mock.calls
      .filter(([url]) => String(url).includes('/issuance'))
      .map(([url]) => String(url)),
  ).toEqual([issuanceUrl, issuanceUrl, issuanceUrl]);
});

it('shows zero matches without losing the full summary and resets through the all link', async () => {
  const single = {
    source: 'FIXTURE',
    history: [issued],
    summary: { originalPoints: '12345', compensationPoints: '0', remainingPoints: '12345' },
  };
  const all = issuanceSection(await render(member(), single));
  const none = issuanceSection(
    await render(member(), single, 200, filterQuery(all, 'compensated')),
  );
  expect(none).toMatch(/کل سابقه.*۱۲٬۳۴۵.*۰ مورد انتخاب‌شده.*>۰<.*>۰<.*>۰</);
  expect(none).toContain('موردی با این فیلتر پیدا نشد');
  expect(none).not.toMatch(/<details|هنوز امتیازی/);
  const reset = issuanceSection(await render(member(), single, 200, filterQuery(none, null)));
  expect(reset).toEqual(all);
  expect(reset).toContain('صدور ۱');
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
  const reads = gateway.mock.calls.filter(([url]) => String(url) === issuanceUrl);
  expect(reads).toHaveLength(2);
  reads.forEach(([, init], i) => {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + sessions[i]?.accessToken);
    expect(headers.get('x-organization-id')).toBe(sessions[i]?.organizationId);
  });
});

it.each([403, 404, 503])(
  'does not present a missing or denied simulation as zero (%i)',
  async (status) => {
    const html = await render(member(), fixture, status);
    expect(html).toContain(
      status === 503
        ? 'دریافت امتیازهای صدور بیمه‌نامه ممکن نشد'
        : 'سابقهٔ شبیه‌سازی در دسترس نیست',
    );
    expect(html).not.toMatch(/هنوز امتیازی برای صدور|جمع امتیازهای صدور|۱۴٬۳۴۶/);
  },
);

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
  expect(await submitIssuanceLookup(lookupForm())).toStrictEqual({ kind: 'unavailable' });
  expect(html).toContain('دریافت امتیازهای صدور بیمه‌نامه ممکن نشد');
  expect(html).not.toContain('جمع امتیازهای صدور');
});

it.each([
  member('ORG-A', ['SUPPLIER']),
  member('ORG-A', ['DRIVER', 'AUDITOR']),
  { ...member(), organizationId: 'ORG-B' },
])('never sends credentials for denied roles or a lost tenant grant (case %#)', async (session) => {
  expect(await fetchMyIssuance(session)).toBeNull();
  jest.mocked(currentSession).mockResolvedValue(session);
  expect(await submitIssuanceLookup(lookupForm())).toStrictEqual({ kind: 'forbidden' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([issued, revoked])(
  'returns only the three points for an exact personal match (case %#)',
  async ({ issuanceId, ...points }) => {
    jest.mocked(currentSession).mockResolvedValue(member());
    stubReads(gateway, member(), fixture, 200);
    expect(await submitIssuanceLookup(lookupForm(issuanceId))).toStrictEqual({
      kind: 'found',
      points,
    });
    for (const reference of [issuanceId.slice(0, -1), issuanceId.toUpperCase()]) {
      expect(await submitIssuanceLookup(lookupForm(reference))).toStrictEqual({ kind: 'missing' });
    }
  },
);

it('rejects stale forms and looks for foreign references only in the current personal history', async () => {
  const other = member('ORG-B');
  jest.mocked(currentSession).mockResolvedValue(other);
  stubReads(gateway, other, empty, 200);
  expect(await submitIssuanceLookup(lookupForm())).toStrictEqual({ kind: 'forbidden' });
  const form = lookupForm(issued.issuanceId, other);
  form.set('organizationId', 'ORG-A');
  expect(await submitIssuanceLookup(form)).toStrictEqual({ kind: 'missing' });
  expect(gateway).toHaveBeenCalledTimes(1);
  const [url, init] = gateway.mock.calls[0]!;
  expect(String(url)).toBe(issuanceUrl);
  expect(init).toMatchObject({ method: 'GET', cache: 'no-store', body: undefined });
  const headers = new Headers(init.headers);
  expect(headers.get('authorization')).toBe('Bearer ' + other.accessToken);
  expect(headers.get('x-organization-id')).toBe(other.organizationId);
});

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

it.each([401, 403, 404])('withholds the result on gateway refusal (%i)', async (status) => {
  jest.mocked(currentSession).mockResolvedValue(member());
  stubReads(gateway, member(), fixture, status);
  expect(await submitIssuanceLookup(lookupForm())).toStrictEqual({ kind: 'forbidden' });
});
