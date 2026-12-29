/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { formatMoney } from '@/lib/format';
import type * as transport from '@/server/credential-fetch';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import type * as bindings from '@/server/rfq-approver-transport';
import { approverTransport } from '@/server/rfq-approver-transport';
import type { WebSession } from '@/server/session';
import { isBoundSubmissionId } from '@/server/submission';
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { ProcurementHandoffs } from '../../../../../e2e/fixtures/procurement-handoffs';
import { submitDecision, submitDecisionReceipt, submitNextMatch, submitReview } from './actions';
import ApprovalsPage from './page';

jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  const credentialFetch: typeof actual.credentialFetch = (input, init, fetchImpl = gateway) =>
    actual.credentialFetch(input, init, fetchImpl);
  return { ...actual, credentialFetch };
});
jest.mock('@/server/rfq-approver-transport', () => ({ approverTransport: jest.fn() }));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn().mockResolvedValue('NO_SESSION'),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  notFound: () => {
    throw new Error('not found');
  },
  redirect: (url: string) => {
    throw new Error(url);
  },
}));

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
  RASTA_PROVINCE_PROFILE: rfqProfile,
});

const gateway = jest.fn();
const session = jest.mocked(currentSession);
const authority = 'ORG-A';
function actor(organizationId = authority, extra: Record<string, unknown> = {}): WebSession {
  return {
    subject: 'user',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, ['UNION_ADMIN'], {
      rasta_uid: 'USR-TEST',
      ...extra,
    }),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}
beforeEach(() => {
  gateway.mockReset();
  jest.mocked(approverTransport).mockReturnValue(null);
  session.mockResolvedValue(actor());
});

const terms = {
  organizationId: 'ORG-BUYER',
  supplierOrganizationId: 'ORG-SUPPLIER',
  rfqId: 'RFQ_' + '1'.repeat(26),
  quotationId: 'QOT_' + '2'.repeat(26),
  rfqVersion: 6,
  revision: 2,
  quantity: 3,
  unitPriceMinor: '9007199254740993',
  amountMinor: '27021597764222979',
  rank: 1,
  tied: true,
  matrixDigest: 'a'.repeat(64),
  justification: 'زمان تحویل کوتاه‌تر',
};
const items = Array.from({ length: 20 }, (_, i) => ({
  approvalId: 'POA_' + String(i + 1).padStart(26, '0'),
  currentStepOrder: 3,
  terms,
}));
const last = items[19]!;
const nextCursor = { approvalId: last.approvalId, organizationId: terms.organizationId };
const previousCursor = { ...nextCursor, organizationId: 'ORG-' + 'A'.repeat(48) };
const middleCursor = { ...nextCursor, organizationId: 'ORG-AX' };
const path = '/v1/purchase-order-approvals';
const secondPath = path + '?' + new URLSearchParams(previousCursor);
const thirdPath = path + '?' + new URLSearchParams(middleCursor);

async function render(params: Record<string, string | string[]>, review = false): Promise<string> {
  const markup = renderToStaticMarkup(
    await ApprovalsPage({ searchParams: Promise.resolve(params) }),
  );
  expect(markup).toContain('کارتابل تأیید سفارش خرید');
  const content = markup.split('کارتابل تأیید سفارش خرید').at(-1) ?? '';
  if (params.refresh !== undefined) expect(content).not.toContain('role="search"');
  if (review) {
    expect(content.match(/<form/g)).toHaveLength(1);
    expect(content).toContain('ثبت بررسی این گام');
    expect(content).toContain('سفارش خرید صادر نمی‌شود');
    expect(content).toMatch(
      /<input[^>]+type="checkbox"[^>]+required=""[^>]+name="confirmed"[^>]+value="yes"/,
    );
    return content;
  }
  const readOnly = content
    .replace(/<button[^>]*>تلاش دوباره<\/button>/g, '')
    .replace(/<button type="button"[^>]*>پاک کردن فیلترها<\/button>/, '')
    .replace(/<button type="button"[^>]*>یافتن مورد بعدی<\/button>/, '');
  expect(readOnly).not.toMatch(/<form|<button|decision/);
  return markup;
}
async function firstPage(): Promise<Record<string, string>> {
  gateway.mockResolvedValueOnce(Response.json({ items, nextCursor }));
  const html = await render({ ctx: pageContext(actor()) });
  for (const value of [
    'گام ۳',
    'نسخه ۶',
    'ویرایش ۲',
    'مشترک',
    terms.justification,
    terms.matrixDigest,
    terms.organizationId,
    terms.supplierOrganizationId,
    terms.rfqId,
    terms.quotationId,
    formatMoney(terms.unitPriceMinor),
    formatMoney(terms.amountMinor),
  ])
    expect(html).toContain(value);
  return cursorParams(html);
}

function expectConfidential(value: unknown): asserts value is string {
  expect(typeof value).toBe('string');
  // Short ID prefixes can also occur by chance in encrypted, base64url-encoded links.
  for (const field of [
    last.approvalId,
    previousCursor.organizationId,
    terms.organizationId,
    terms.supplierOrganizationId,
    terms.rfqId,
    terms.quotationId,
    terms.unitPriceMinor,
    terms.amountMinor,
    terms.matrixDigest,
    terms.justification,
  ])
    expect(value).not.toContain(field);
}

function cursorParams(html: string): Record<string, string> {
  const href = html.match(/href="([^"]+\?cursor=[^"]+)"/)?.[1];
  expectConfidential(href);
  const url = new URL(href.replaceAll('&amp;', '&'), 'http://localhost');
  expect(url.pathname).toBe('/procurement/discovery/approvals');
  expect([...url.searchParams.keys()]).toEqual(['cursor', 'ctx']);
  return Object.fromEntries(url.searchParams);
}

async function secondPage(): Promise<Record<string, string>> {
  const previous = { ...last, terms: { ...terms, organizationId: previousCursor.organizationId } };
  gateway.mockResolvedValueOnce(Response.json({ items: [previous], nextCursor: previousCursor }));
  return cursorParams(await render({ ctx: pageContext(actor()) }));
}

async function thirdPage(): Promise<Record<string, string>> {
  const second = await secondPage();
  const middle = { ...last, terms: { ...terms, organizationId: middleCursor.organizationId } };
  gateway.mockResolvedValueOnce(Response.json({ items: [middle], nextCursor: middleCursor }));
  const html = await render(second);
  expect(html).toContain(middleCursor.organizationId);
  return cursorParams(html);
}

function navigationParams(html: string, label: string): Record<string, string> {
  const links = [...html.matchAll(/<a [^>]*>([^<]+)<\/a>/g)].filter(([, text]) => text === label);
  expect(links).toHaveLength(1);
  const link = links[0]![0];
  expect(link).toMatch(/referrerPolicy="no-referrer"/i);
  expect(link).not.toContain(middleCursor.organizationId);
  return cursorParams(link);
}

async function selectOnSecondPage(origin: Record<string, string>): Promise<Record<string, string>> {
  gateway.mockResolvedValueOnce(Response.json({ items: [last], nextCursor }));
  const queue = await render(origin);
  expect(cursorParams(queue).cursor).not.toBe(origin.cursor);
  const params = refreshParams(queue);
  expect(params.refresh).not.toContain(origin.cursor);
  return params;
}

function withheld(html: string): void {
  expect(html).not.toContain('role="search"');
  for (const value of [
    terms.justification,
    terms.matrixDigest,
    terms.organizationId,
    terms.rfqId,
    terms.quotationId,
    terms.supplierOrganizationId,
    formatMoney(terms.unitPriceMinor),
    last.approvalId,
    formatMoney(terms.amountMinor),
    'صفحه بعد',
  ])
    expect(html).not.toContain(value);
}

function refreshParams(html: string): Record<string, string> {
  const link = [...html.matchAll(/<a [^>]*href="([^"]+\?refresh=[^"]+)"[^>]*>/g)].at(-1);
  expect(link?.[0]).toMatch(/referrerPolicy="no-referrer"/i);
  const href = link?.[1];
  expectConfidential(href);
  const url = new URL(href.replaceAll('&amp;', '&'), 'http://localhost');
  expect(url.pathname).toBe('/procurement/discovery/approvals');
  expect([...url.searchParams.keys()]).toEqual(['refresh', 'ctx']);
  return Object.fromEntries(url.searchParams);
}

async function selectLast(): Promise<Record<string, string>> {
  gateway.mockResolvedValueOnce(Response.json({ items: [items[0], last], nextCursor }));
  const html = await render({ ctx: pageContext(actor()) });
  expect(html.match(/به‌روزرسانی این گام/g)).toHaveLength(2);
  return refreshParams(html);
}

function expectOnlyReads(detailCount: number, listPath = path, reviewer = actor()): void {
  expectReadPaths(
    [listPath, ...Array<string>(detailCount).fill(path + '/' + last.approvalId)],
    reviewer,
  );
}

function expectReadPaths(paths: string[], reviewer = actor()): void {
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual(
    paths.map((p) => 'http://gateway.test:3000' + p),
  );
  for (const [, init] of gateway.mock.calls) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
    expect(init.body).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe(authority);
    expect(headers.get('authorization')).toBe('Bearer ' + reviewer.accessToken);
    expect(headers.has('idempotency-key')).toBe(false);
  }
}

function inboxParams(html: string, user: WebSession): Record<string, string> {
  const href = html.match(/href="(\/procurement\/discovery\/approvals\?ctx=[^"]+)"/)?.[1];
  expect(href).toBe(`/procurement/discovery/approvals?ctx=${pageContext(user)}`);
  return Object.fromEntries(new URL(href!, 'http://localhost').searchParams);
}

function returnParams(detail: string, origin?: Record<string, string>): Record<string, string> {
  expect(detail).not.toMatch(/صفحه اول|صفحه قبل|صفحه بعد/);
  const links = detail.match(/<a [^>]*>بازگشت به کارتابل<\/a>/g);
  expect(links).toHaveLength(1);
  const link = links![0]!;
  expect(link).toMatch(/referrerPolicy="no-referrer"/i);
  expect(detail.indexOf(link)).toBeGreaterThan(detail.lastIndexOf('</form>'));
  if (!origin) return inboxParams(link, actor());
  const back = cursorParams(link);
  expect(back).toEqual(origin);
  return back;
}

it('returns from a single-page selection to a fresh scoped queue and rechecks access', async () => {
  gateway
    .mockResolvedValueOnce(Response.json({ items: [last], nextCursor: null }))
    .mockResolvedValueOnce(Response.json(last));
  const queue = await render({ ctx: pageContext(actor()) });
  expect(queue).not.toContain('بازگشت به کارتابل');
  const back = returnParams(await render(refreshParams(queue)));
  expectOnlyReads(1);
  gateway.mockClear();

  session.mockResolvedValueOnce(actor('ORG-B'));
  const stale = await render(back);
  withheld(stale);
  expect(stale).toContain('پیوند صفحه معتبر نیست');
  session.mockResolvedValueOnce(actor(authority, { org_roles: ['ORG-A:AUDITOR'] }));
  const denied = await render(back);
  withheld(denied);
  expect(denied).toContain('کارتابل برای سازمان');
  expect(denied).not.toContain('بازگشت به کارتابل');
  expect(gateway).not.toHaveBeenCalled();

  gateway.mockResolvedValueOnce(Response.json({ items: [items[0]], nextCursor: null }));
  const current = await render(back);
  expect(current).toContain('role="search"');
  expect(current).toContain(items[0]!.approvalId);
  expect(current).not.toContain(last.approvalId);
  expectOnlyReads(0);
});

it('waits for deliberate entry on a bare visit before reading the authorized list', async () => {
  const entry = await render({});
  withheld(entry);
  expect(entry).toContain('مشاهدهٔ کارتابل');
  expect(gateway).not.toHaveBeenCalled();

  gateway.mockResolvedValueOnce(Response.json({ items: [last], nextCursor: null }));
  const html = await render(inboxParams(entry, actor()));
  expect(html).toContain(last.approvalId);
  expect(html).toContain(formatMoney(terms.amountMinor));
  expectOnlyReads(0);
});

it('never reads detail or list for stripped or foreign refresh links', async () => {
  const params = await selectLast();
  gateway.mockClear();
  const other = actor('ORG-B');
  for (const user of [actor(), other]) {
    session.mockResolvedValue(user);
    const stripped = await render({ refresh: params.refresh! });
    withheld(stripped);
    expect(stripped).not.toContain(params.refresh);
    inboxParams(stripped, user);
  }
  const foreign = await render(params);
  withheld(foreign);
  expect(foreign).toContain('پیوند صفحه معتبر نیست');
  inboxParams(foreign, other);
  expect(gateway).not.toHaveBeenCalled();
});

it('refreshes only the selected step and removes its terms when the step advances', async () => {
  const params = await selectLast();
  gateway.mockResolvedValueOnce(Response.json(last));
  const html = await render(params);
  expect(html).toContain(last.approvalId);
  expect(html).toContain('گام ۳');
  expect(html).toContain(formatMoney(terms.amountMinor));
  expect(html).toContain(terms.justification);
  expect(html).not.toContain(items[0]!.approvalId);
  expect(html).not.toContain('صفحه بعد');
  returnParams(html);

  gateway.mockResolvedValueOnce(Response.json({ ...last, currentStepOrder: 4 }));
  const advanced = await render(refreshParams(html));
  withheld(advanced);
  expect(advanced).toContain('گام انتخاب‌شده دیگر در دسترس نیست');
  expect(advanced).not.toContain('به‌روزرسانی این گام');
  inboxParams(advanced, actor());
  expectOnlyReads(2);
});

it('keeps the incoming position when the selected step advances or disappears', async () => {
  const origin = await secondPage();
  gateway.mockClear();
  const params = await selectOnSecondPage(origin);
  gateway
    .mockResolvedValueOnce(Response.json({ ...last, currentStepOrder: 4 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  for (const html of [await render(params), await render(params)]) {
    withheld(html);
    expect(html).toContain('گام انتخاب‌شده دیگر در دسترس نیست');
    returnParams(html, origin);
  }
  expectOnlyReads(2, secondPath);
});

it('refuses foreign or rebound second-page selections and returns before reading any terms', async () => {
  const origin = await secondPage();
  const params = await selectOnSecondPage(origin);
  gateway.mockResolvedValueOnce(Response.json(last));
  const back = returnParams(await render(params), origin);
  gateway.mockClear();
  for (const user of [
    actor('ORG-B'),
    actor(authority, { rasta_uid: 'USR-OTHER' }),
    actor(authority, { org_roles: ['ORG-A:ORGANIZATION_ADMIN'] }),
    { ...actor(), subject: 'other' },
    { ...actor(), csrfToken: 'new-session' },
  ]) {
    session.mockResolvedValue(user);
    for (const link of [params, back]) {
      const html = await render({ ...link, ctx: pageContext(user) });
      withheld(html);
      expect(html).toContain('پیوند صفحه معتبر نیست');
      expect(html).not.toContain(origin.cursor);
      inboxParams(html, user);
    }
  }
  expect(gateway).not.toHaveBeenCalled();
});

it('expires both links with the original position even when the selection was issued later', async () => {
  const initial = actor();
  session.mockResolvedValue(initial);
  const origin = await secondPage();
  const expiry = initial.accessTokenExpiresAt * 1000;
  jest.useFakeTimers({ now: expiry - 1000 });
  try {
    session.mockResolvedValue(actor());
    const params = await selectOnSecondPage(origin);
    gateway.mockResolvedValueOnce(Response.json(last));
    const back = returnParams(await render(params), origin);
    gateway.mockClear();
    jest.setSystemTime(expiry + 1000);
    for (const link of [params, back]) {
      const html = await render(link);
      withheld(html);
      expect(html).toContain('پیوند صفحه معتبر نیست');
      expect(html).not.toContain(origin.cursor);
      inboxParams(html, actor());
    }
    expect(gateway).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it('binds backward navigation to the original reviewer, login, authority and expiry', async () => {
  const initial = actor();
  session.mockResolvedValue(initial);
  const third = await thirdPage();
  const expiry = initial.accessTokenExpiresAt * 1000;
  jest.useFakeTimers({ now: expiry - 1000 });
  try {
    session.mockResolvedValue(actor());
    gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
    const previous = navigationParams(await render(third), 'صفحه قبل');
    gateway.mockClear();
    for (const user of [
      actor('ORG-B'),
      actor(authority, { rasta_uid: 'USR-OTHER' }),
      actor(authority, { org_roles: ['ORG-A:ORGANIZATION_ADMIN'] }),
      { ...actor(), csrfToken: 'new-session' },
    ]) {
      session.mockResolvedValue(user);
      withheld(await render({ ...previous, ctx: pageContext(user) }));
    }
    session.mockResolvedValue(actor());
    withheld(await render({ ...previous, cursor: 'x' + previous.cursor }));
    jest.setSystemTime(expiry + 1000);
    const expired = await render(previous);
    withheld(expired);
    expect(expired).toContain('پیوند صفحه معتبر نیست');
    expect(gateway).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it.each([401, 403, 404, 408, 429, 503])(
  'clears selected terms on detail refusal or outage %i',
  async (status) => {
    const params = await selectLast();
    gateway.mockResolvedValueOnce(Response.json(last, { status }));
    const html = await render(params);
    withheld(html);
    if (status === 401 || status === 403) {
      expect(html).not.toMatch(/بازگشت به کارتابل|\?refresh=/);
    } else {
      returnParams(html);
      if (status === 404) expect(html).not.toContain('?refresh=');
      else expect(refreshParams(html)).toEqual(params);
    }
    expectOnlyReads(1);
  },
);

it.each([
  { ...last, approvalId: items[0]?.approvalId },
  { ...last, terms: { ...terms, organizationId: 'ORG-FOREIGN' } },
  { ...last, terms: { ...terms, revision: 3 } },
  { ...last, terms: { ...terms, amountMinor: '27021597764222978' } },
  { ...last, terms: { ...terms, supplierOrganizationId: authority } },
  { ...last, internalEvidence: 'withhold-me' },
])('withholds a foreign, changed or malformed round %#', async (detail) => {
  const params = await selectLast();
  gateway.mockResolvedValueOnce(Response.json(detail));
  const html = await render(params);
  withheld(html);
  expect(html).not.toContain(items[0]!.approvalId);
  expect(html).not.toMatch(/ORG-FOREIGN|withhold-me|\?refresh=/);
  expectOnlyReads(1);
});

it('rejects mixed, tampered, unbound and replayed selections before dispatch', async () => {
  const params = await selectLast();
  const refresh = params.refresh!;
  withheld(await render({ ...params, cursor: refresh }));
  withheld(await render({ ctx: params.ctx!, cursor: refresh }));
  withheld(await render({ ...params, refresh: 'x' + refresh }));
  withheld(await render({ ...params, refresh: [refresh, refresh] }));
  withheld(await render({ ...params, organizationId: terms.organizationId }));
  const other = actor('ORG-B');
  session.mockResolvedValue(other);
  withheld(await render({ ...params, ctx: pageContext(other) }));
  session.mockResolvedValue(actor(authority, { rasta_uid: 'USR-OTHER' }));
  withheld(await render(params));
  session.mockResolvedValue({ ...actor(), csrfToken: 'new-session' });
  withheld(await render(params));
  session.mockResolvedValue(actor(authority, { org_roles: ['ORG-A:AUDITOR'] }));
  withheld(await render(params));
  expectOnlyReads(0);
});

it('reads two pages under the same signed authority across a buyer tie', async () => {
  const params = await firstPage();
  gateway.mockResolvedValueOnce(
    Response.json({
      items: [{ ...last, terms: { ...terms, organizationId: 'ORG-SECOND', justification: null } }],
      nextCursor: null,
    }),
  );
  const html = await render(params);
  expect(html).toContain('ORG-SECOND');
  expect(html).toContain('صفحه اول');
  expect(html).not.toContain('بازگشت به کارتابل');
  expect(html).not.toContain(terms.organizationId);
  expect(html).not.toContain('صفحه بعد');
  expect(gateway.mock.calls.map(([url]) => String(url))).toEqual(
    [path, path + '?' + new URLSearchParams(nextCursor)].map((p) => 'http://gateway.test:3000' + p),
  );
  for (const [, init] of gateway.mock.calls) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe(authority);
    expect(headers.get('authorization')).toBe('Bearer ' + actor().accessToken);
    expect(headers.has('idempotency-key')).toBe(false);
  }
});

it.each([401, 403, 404, 503])('withholds all terms on continuation failure %i', async (status) => {
  const params = await firstPage();
  gateway.mockResolvedValueOnce(Response.json({ items, nextCursor }, { status }));
  const html = await render(params);
  withheld(html);
  expect(html).toContain(status === 503 ? 'دریافت کارتابل ممکن نشد' : 'کارتابل برای سازمان');
  expect(gateway).toHaveBeenCalledTimes(2);
});

it('rejects switched, rebound, modified and duplicate cursors before dispatch', async () => {
  const params = await firstPage();
  const other = actor('ORG-B');
  withheld(await render({ cursor: params.cursor! }));
  session.mockResolvedValue(other);
  withheld(await render(params));
  withheld(await render({ ...params, ctx: pageContext(other) }));
  session.mockResolvedValue({ ...actor(), subject: 'another' });
  withheld(await render(params));
  session.mockResolvedValue(actor(authority, { rasta_uid: 'USR-OTHER' }));
  withheld(await render(params));
  session.mockResolvedValue({ ...actor(), csrfToken: 'new-session' });
  withheld(await render(params));
  session.mockResolvedValue(actor());
  withheld(await render({ ...params, cursor: 'x' + params.cursor }));
  withheld(await render({ ...params, cursor: [params.cursor!, params.cursor!] }));
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('blocks a continuation after losing all roles in the pinned organization', async () => {
  const params = await firstPage();
  session.mockResolvedValue(actor(authority, { org_roles: [] }));
  await expect(render(params)).rejects.toThrow('not found');
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('keeps the inbox closed with procurement alone', async () => {
  process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
  try {
    await expect(render({})).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
  } finally {
    process.env.RASTA_PROVINCE_PROFILE = rfqProfile;
  }
});

it('shows only a retry with a local reference after a transport failure', async () => {
  const params = await firstPage();
  gateway.mockRejectedValueOnce(new Error(terms.justification));
  const html = await render(params);
  withheld(html);
  expect(html).toContain('تلاش دوباره');
  expect(html).not.toMatch(/بازگشت به کارتابل|\?refresh=/);
});

it.each([
  { rasta_uid: undefined },
  { org_roles: ['ORG-A:UNION_ADMIN', 'ORG-A:AUDITOR'] },
  { org_roles: ['ORG-A:UNION_ADMIN', 'ORG-A:SUPPLIER'] },
  { realm_access: { roles: ['SYSTEM_ADMIN'] } },
])('blocks excluded or unlinked authority %#', async (extra) => {
  session.mockResolvedValue(actor(authority, extra));
  withheld(await render({ ctx: pageContext(actor()) }));
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  { amountMinor: '27021597764222978' },
  { unitPriceMinor: 9007199254740992 },
  { supplierOrganizationId: authority },
  { internalEvidence: 'private' },
])('rejects the whole page when a single row is unsafe %#', async (change) => {
  gateway.mockResolvedValueOnce(
    Response.json({
      items: [items[0], { ...last, terms: { ...terms, ...change } }],
      nextCursor: null,
    }),
  );
  const html = await render({ ctx: pageContext(actor()) });
  withheld(html);
  expect(html).toContain('دریافت کارتابل ممکن نشد');
});

it('starts with an empty inbox under the newly selected tenant', async () => {
  await firstPage();
  const other = actor('ORG-B');
  session.mockResolvedValue(other);
  gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
  const html = await render({ ctx: pageContext(other) });
  withheld(html);
  expect(html).toContain('درخواستی در انتظار تأیید شما نیست');
  const [url, init] = gateway.mock.calls[1];
  expect(String(url)).toBe('http://gateway.test:3000' + path);
  expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-B');
});

it('withholds inconsistent or repeated cursor positions', async () => {
  const params = await firstPage();
  gateway.mockResolvedValueOnce(Response.json({ items: [last], nextCursor: null }));
  withheld(await render(params));
  gateway.mockResolvedValueOnce(Response.json({ items: [items[0]], nextCursor }));
  withheld(await render({ ctx: pageContext(actor()) }));
});

it('drops the query when redirecting to sign in', async () => {
  session.mockResolvedValue(null);
  await expect(render({ cursor: 'private' })).rejects.toThrow(
    /^\/login\?returnTo=%2Fprocurement%2Fdiscovery%2Fapprovals$/,
  );
  expect(gateway).not.toHaveBeenCalled();
});

describe('explicit review after detail refresh', () => {
  beforeEach(() => {
    jest.mocked(approverTransport).mockReturnValue({ mode: 'OBSERVE', fetchImpl: gateway });
  });

  async function reviewed(params: Record<string, string>): Promise<FormData> {
    gateway.mockResolvedValueOnce(Response.json(last));
    return reviewForm(await render(params, true));
  }

  function reviewForm(content: string): FormData {
    const form = new FormData();
    for (const [, name, value] of content.matchAll(
      /<input[^>]*name="([^"]+)"[^>]*value="([^"]+)"/g,
    ))
      form.append(name!, value!);
    expect([...form.keys()].sort()).toEqual(['confirmed', 'csrf', 'review']);
    expect(form.get('csrf')).toBe(actor().csrfToken);
    expectConfidential(form.get('review'));
    expect(content).not.toContain('بررسی این گام ثبت شد');
    return form;
  }

  function postKey(index = -1, reviewer = actor()): string {
    const [url, init] = gateway.mock.calls.at(index)!;
    expect(String(url)).toBe(
      'http://gateway.test:3000' + path + '/' + last.approvalId + '/observation',
    );
    expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'manual' });
    expect(JSON.parse(init.body)).toStrictEqual(last);
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + reviewer.accessToken);
    expect(headers.get('x-organization-id')).toBe(authority);
    const key = headers.get('idempotency-key');
    expect(isBoundSubmissionId(key, reviewer)).toBe(true);
    return key!;
  }

  it('reopens the exact selection and original page after a detail transport failure', async () => {
    const origin = await secondPage();
    gateway.mockClear();
    const selected = await selectOnSecondPage(origin);
    gateway.mockRejectedValueOnce(new Error(terms.justification));
    const failed = await render(selected);
    withheld(failed);
    expect(failed.match(/\?refresh=/g) ?? []).toHaveLength(1);
    expect(failed).toContain('تلاش دوباره');
    const headers = new Headers(gateway.mock.calls.at(-1)![1].headers);
    expect(failed).toContain(headers.get('x-correlation-id'));
    const retry = refreshParams(failed);
    expect(retry).toEqual(selected);
    const back = returnParams(failed, origin);

    gateway.mockResolvedValueOnce(Response.json(last));
    const reopened = await render(retry, true);
    expect(reopened).toContain(last.approvalId);
    expect(reopened).toContain(formatMoney(terms.amountMinor));
    expect(refreshParams(reopened)).toEqual(selected);
    returnParams(reopened, origin);
    expectOnlyReads(2, secondPath);

    gateway.mockClear();
    gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
    withheld(await render(back));
    expectOnlyReads(0, secondPath);
  });

  it('only records a review on 204, under the authority and for the exact displayed detail', async () => {
    const form = await reviewed(await selectLast());
    expectOnlyReads(1);
    gateway
      .mockResolvedValueOnce(Response.json(last))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(submitReview(form)).resolves.toEqual({ kind: 'RECORDED' });
    expect(gateway.mock.calls.map(([, init]) => init.method)).toEqual([
      'GET',
      'GET',
      'GET',
      'POST',
    ]);
    postKey();
  });

  it('replays the same key and terms after a lost reply, even after reloading the selection', async () => {
    const params = await selectLast();
    const form = await reviewed(params);
    gateway
      .mockResolvedValueOnce(Response.json(last))
      .mockRejectedValueOnce(new Error(terms.justification));
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNKNOWN_OUTCOME' });
    const key = postKey();
    gateway.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const retry = await reviewed(refreshParams(await render(params)));
    gateway
      .mockResolvedValueOnce(Response.json(last))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(submitReview(retry)).resolves.toEqual({ kind: 'RECORDED' });
    expect(postKey()).toBe(key);
  });

  it.each([200, 201, 202])('does not confirm on an empty %i', async (status) => {
    const form = await reviewed(await selectLast());
    gateway
      .mockResolvedValueOnce(Response.json(last))
      .mockResolvedValueOnce(new Response(null, { status, headers: { 'content-length': '0' } }));
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNKNOWN_OUTCOME' });
    postKey();
  });

  it('does not post if the current step is no longer visible to this approver', async () => {
    const form = await reviewed(await selectLast());
    gateway.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    expectOnlyReads(2);
  });

  it('keeps an undocumented 404 uncertain after submitting the observation', async () => {
    const form = await reviewed(await selectLast());
    gateway
      .mockResolvedValueOnce(Response.json(last))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNKNOWN_OUTCOME' });
    postKey();
  });

  it('reports a documented observation refusal without revealing the reason', async () => {
    const form = await reviewed(await selectLast());
    gateway
      .mockResolvedValueOnce(Response.json(last))
      .mockResolvedValueOnce(Response.json({ code: 'NOT_FOUND', message: 'no' }, { status: 404 }));
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    postKey();
  });

  it.each([
    { ...last, currentStepOrder: 4 },
    { ...last, terms: { ...terms, revision: 3 } },
    { ...last, terms: { ...terms, organizationId: 'ORG-SECOND' } },
    { ...last, terms: { ...terms, quantity: 1, amountMinor: terms.unitPriceMinor } },
    { ...last, terms: { ...terms, amountMinor: '1' } },
    { ...last, terms: { ...terms, justification: null } },
    { ...last, terms: { ...terms, matrixDigest: 'b'.repeat(64) } },
  ])('stops before POST if the step or terms change %#', async (detail) => {
    const form = await reviewed(await selectLast());
    gateway.mockResolvedValueOnce(Response.json(detail));
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    expectOnlyReads(2);
  });

  it('requires an explicit, unique confirmation, CSRF and a refresh-only proof', async () => {
    const params = await selectLast();
    const form = await reviewed(params);
    const proof = String(form.get('review'));
    form.set('review', params.refresh!);
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    form.set('review', 'x' + proof);
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    form.set('review', proof);
    form.delete('confirmed');
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    form.set('confirmed', 'yes');
    form.set('csrf', 'other');
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    form.set('csrf', actor().csrfToken);
    form.append('csrf', 'other');
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    form.set('csrf', actor().csrfToken);
    form.set('amountMinor', '1');
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    expectOnlyReads(1);
  });

  it('blocks tenant, actor, role and login changes before a new read', async () => {
    const form = await reviewed(await selectLast());
    for (const user of [
      actor('ORG-SECOND'),
      actor(authority, { rasta_uid: 'USR-OTHER' }),
      actor(authority, { org_roles: ['ORG-A:ORGANIZATION_ADMIN'] }),
      actor(authority, { org_roles: ['ORG-A:SUPPLIER'] }),
      { ...actor(), subject: 'other' },
    ]) {
      session.mockResolvedValueOnce(user);
      await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    }
    session.mockResolvedValueOnce(null);
    await expect(submitReview(form)).resolves.toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
    expectOnlyReads(1);
  });

  it('cannot use a valid proof with a closed route or disabled profile', async () => {
    const form = await reviewed(await selectLast());
    const actual = jest.requireActual<typeof bindings>('@/server/rfq-approver-transport');
    expect(actual.approverTransport()).toBeNull();
    jest.mocked(approverTransport).mockReturnValueOnce(null);
    await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
    try {
      await expect(submitReview(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
    } finally {
      process.env.RASTA_PROVINCE_PROFILE = rfqProfile;
    }
    expectOnlyReads(1);
  });

  describe('one server transport against the pending approval protocol', () => {
    type Dispatch = { path: string; key: string | null };

    async function pendingReview(): Promise<{
      protocol: ProcurementHandoffs;
      reviewer: WebSession;
      review: FormData;
      writes: Dispatch[];
    }> {
      const protocol = new ProcurementHandoffs();
      Object.assign(protocol.snapshot, {
        status: 'EVALUATED',
        history: 'pending',
        submitted: true,
        withdrawn: true,
      });
      const reviewer = { ...actor(), ...protocol.member('approver') };
      session.mockResolvedValue(reviewer);
      const writes: Dispatch[] = [];
      const send: typeof fetch = async (target, init) => {
        const url = new URL(String(target));
        if (url.origin !== 'http://gateway.test:3000' || init?.redirect !== 'manual')
          throw new Error('Unexpected gateway destination');
        const endpoint = url.pathname + url.search;
        const headers = new Headers(init.headers);
        if (init.method === 'POST')
          writes.push({ path: endpoint, key: headers.get('idempotency-key') });
        const response = protocol.reply(
          init.method,
          endpoint,
          Object.fromEntries(headers),
          Buffer.from(typeof init.body === 'string' ? init.body : ''),
        );
        if (response === 'disconnect') throw new TypeError('Connection lost');
        const { status, data } = response;
        return status === 204 ? new Response(null, { status }) : Response.json(data, { status });
      };
      // Only authenticated reads use the default gateway. Every write needs the injected binding.
      gateway.mockImplementation((target: URL, init: RequestInit) => {
        if (init.method !== 'GET') throw new Error('Unexpected default transport write');
        return send(target, init);
      });
      jest.mocked(approverTransport).mockReturnValue({ mode: 'DECIDE', fetchImpl: send });
      const params = refreshParams(await render({ ctx: pageContext(reviewer) }));
      const review = reviewForm(await render(params, true));
      return { protocol, reviewer, review, writes };
    }

    async function grantForm(review: FormData): Promise<FormData> {
      jest.mocked(approverTransport).mockClear();
      const result = await submitReview(review);
      expect(approverTransport).toHaveBeenCalledTimes(1);
      if (!('proof' in result)) throw new Error('Missing decision proof');
      expectConfidential(result.proof);
      const form = new FormData();
      form.set('csrf', String(review.get('csrf')));
      form.set('proof', result.proof);
      form.set('decision', 'GRANT');
      return form;
    }

    it('rejects a modified review authentication tag before reading or observing the step', async () => {
      const { protocol, review, writes } = await pendingReview();
      const token = String(review.get('review'));
      const tag = token.lastIndexOf('.') + 1;
      const changed = token[tag] === 'A' ? 'B' : 'A';
      review.set('review', token.slice(0, tag) + changed + token.slice(tag + 1));
      const reads = protocol.reads.length;
      await expect(submitReview(review)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      expect(protocol.reads).toHaveLength(reads);
      expect(writes).toEqual([]);
      expect(protocol.issuanceCount).toBe(0);
    });

    it.each([
      ['GRANT', 'APPROVED', 'issued', 1],
      ['REJECT', 'REJECTED', 'rejected', 0],
    ] as const)(
      'recovers a lost %s and interrupted receipt without replay',
      async (choice, decision, history, orders) => {
        const { protocol, reviewer, review, writes } = await pendingReview();
        const form = await grantForm(review);
        for (const token of [review.get('review'), form.get('proof')]) {
          expect(token).not.toContain(protocol.approvalId);
          expect(token).not.toContain(protocol.terms.quotationId);
          expect(token).not.toContain(protocol.terms.amountMinor);
        }
        if (choice === 'REJECT') {
          form.set('decision', choice);
          form.set('reason', protocol.refusalReason);
        }
        const step = path + '/' + protocol.approvalId;
        const key = writes[0]?.key ?? null;
        expect(isBoundSubmissionId(key, reviewer)).toBe(true);
        expect(writes).toEqual([{ path: step + '/observation', key }]);
        expect(protocol.snapshot.history).toBe('pending');
        expect(protocol.issuanceCount).toBe(0);
        await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNKNOWN_OUTCOME' });
        expect(protocol.snapshot.history).toBe(history);
        expect(protocol.issuanceCount).toBe(orders);
        const reads = protocol.reads.length;
        protocol.interruptNextReceipt = true;
        await expect(submitDecisionReceipt(form)).resolves.toEqual({ kind: 'UNKNOWN_OUTCOME' });
        expect(protocol.interruptNextReceipt).toBe(false);
        await expect(submitDecisionReceipt(form)).resolves.toEqual({ kind: 'CONFIRMED', decision });
        expect(protocol.reads).toHaveLength(reads);
        expect(writes).toEqual([
          { path: step + '/observation', key },
          { path: step + '/decision', key },
          { path: step + '/decision/receipt', key },
          { path: step + '/decision/receipt', key },
        ]);
        expect(protocol.issuanceCount).toBe(orders);
      },
    );

    it.each(['requester', 'foreignApprover'] as const)(
      'denies the %s the inbox, signed review, decision and receipt',
      async (member) => {
        const { protocol, review, writes } = await pendingReview();
        const form = await grantForm(review);
        const other = { ...actor(), ...protocol.member(member) };
        session.mockResolvedValue(other);
        const inbox = await render({ ctx: pageContext(other) });
        expect(protocol.reads.at(-1)).toBe(member + ' ' + path);
        expect(inbox).not.toContain('?refresh=');
        expect(inbox).not.toContain(protocol.approvalId);
        expect(inbox).not.toContain(formatMoney(protocol.terms.amountMinor));
        const reads = gateway.mock.calls.length;
        await expect(submitReview(review)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        await expect(submitDecisionReceipt(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        expect(gateway).toHaveBeenCalledTimes(reads);
        expect(writes).toHaveLength(1);
        expect(protocol.snapshot.history).toBe('pending');
        expect(protocol.issuanceCount).toBe(0);
      },
    );

    it('blocks both writes when the selected round is superseded', async () => {
      const { protocol, review, writes } = await pendingReview();
      const form = await grantForm(review);
      protocol.snapshot.history = 'substituted';
      const reads = protocol.reads.length;
      await expect(submitReview(review)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      const detail = 'approver ' + path + '/' + protocol.approvalId;
      expect(protocol.reads.slice(reads)).toEqual([detail, detail]);
      expect(writes).toHaveLength(1);
      expect(protocol.issuanceCount).toBe(0);
    });
  });

  describe('decisions bound to a recorded review', () => {
    const adapter = jest.fn();
    const detailPath = path + '/' + last.approvalId;
    const url = 'http://gateway.test:3000' + detailPath + '/decision';
    const receipt = {
      approvalId: last.approvalId,
      stepOrder: last.currentStepOrder,
      decision: 'APPROVED',
    };
    beforeEach(() => {
      adapter.mockReset();
      jest.mocked(approverTransport).mockReturnValue({
        mode: 'DECIDE',
        fetchImpl: (target, init) =>
          String(target).endsWith('/observation') ? gateway(target, init) : adapter(target, init),
      });
    });

    async function recordedForm(
      selected?: {
        params: Record<string, string>;
        origin: Record<string, string>;
      },
      reviewer = actor(),
    ): Promise<{
      form: FormData;
      key: string;
      review: FormData;
      back: Record<string, string>;
      refresh: Record<string, string>;
    }> {
      const params = selected?.params ?? (await selectLast());
      gateway.mockResolvedValueOnce(Response.json(last));
      const detail = await render(params, true);
      const review = reviewForm(detail);
      const back = returnParams(detail, selected?.origin);
      const refresh = refreshParams(detail);
      expect(refresh).toEqual(params);
      expect(detail.match(/به‌روزرسانی این گام/g)).toHaveLength(1);
      gateway
        .mockResolvedValueOnce(Response.json(last))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(Response.json(last));
      const result = await submitReview(review);
      if (!('proof' in result)) throw new Error('Missing decision proof');
      expectConfidential(result.proof);
      const key = postKey(-2, reviewer);
      expect(gateway.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
      gateway.mockClear();
      const form = new FormData();
      form.set('csrf', reviewer.csrfToken);
      form.set('proof', result.proof);
      form.set('decision', 'GRANT');
      return { form, key, review, back, refresh };
    }

    async function expectReturnAfterDecision(back: Record<string, string>): Promise<void> {
      gateway.mockClear();
      adapter.mockClear();
      gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
      const queue = await render(back);
      withheld(queue);
      expect(queue).toContain('درخواستی در انتظار تأیید شما نیست');
      expectOnlyReads(0);
      expect(adapter).not.toHaveBeenCalled();
    }

    it('never promotes an ambiguous observation or a subsequently changed step', async () => {
      const review = await reviewed(await selectLast());
      gateway.mockResolvedValueOnce(Response.json(last)).mockResolvedValueOnce(Response.json({}));
      await expect(submitReview(review)).resolves.toEqual({ kind: 'UNKNOWN_OUTCOME' });
      gateway
        .mockResolvedValueOnce(Response.json(last))
        .mockResolvedValueOnce(new Response(null, { status: 204 }))
        .mockResolvedValueOnce(Response.json({ ...last, currentStepOrder: 4 }));
      await expect(submitReview(review)).resolves.toEqual({ kind: 'RECORDED' });
      expect(adapter).not.toHaveBeenCalled();
    });

    it.each(['NO_SESSION', 'SESSION_UNAVAILABLE'] as const)(
      'refuses decisions and receipt lookups before dispatch on %s',
      async (reason) => {
        const { form } = await recordedForm();
        jest.mocked(approverTransport).mockClear();
        for (const action of [submitDecision, submitDecisionReceipt]) {
          session.mockResolvedValueOnce(null);
          jest.mocked(missingSessionReason).mockResolvedValueOnce(reason);
          await expect(action(form)).resolves.toEqual({ kind: 'REFUSED', reason });
        }
        expect(approverTransport).not.toHaveBeenCalled();
        expect(gateway).not.toHaveBeenCalled();
        expect(adapter).not.toHaveBeenCalled();
      },
    );

    it('keeps the route closed and refuses unrecorded proofs, invalid CSRF or a changed authority before any request', async () => {
      const { form, review } = await recordedForm();
      const runtime = jest.requireActual<typeof bindings>('@/server/rfq-approver-transport');
      expect(runtime.approverTransport()).toBeNull();
      for (const action of [submitDecision, submitDecisionReceipt]) {
        jest.mocked(approverTransport).mockReturnValueOnce(null);
        await expect(action(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        jest.mocked(approverTransport).mockReturnValueOnce({ mode: 'OBSERVE', fetchImpl: gateway });
        await expect(action(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
        try {
          await expect(action(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        } finally {
          process.env.RASTA_PROVINCE_PROFILE = rfqProfile;
        }
        for (const user of [
          actor('ORG-SECOND'),
          actor(authority, { rasta_uid: 'USR-OTHER' }),
          actor(authority, { org_roles: ['ORG-A:ORGANIZATION_ADMIN'] }),
          actor(authority, { org_roles: ['ORG-A:SUPPLIER'] }),
          actor(authority, { org_ids: [authority, terms.supplierOrganizationId] }),
          { ...actor(), subject: 'other' },
        ]) {
          session.mockResolvedValueOnce(user);
          await expect(action(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        }
        form.set('csrf', 'wrong');
        await expect(action(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        form.delete('csrf');
        await expect(action(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        form.set('csrf', actor().csrfToken);
      }
      form.set('proof', String(review.get('review')));
      await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      expect(gateway).not.toHaveBeenCalled();
      expect(adapter).not.toHaveBeenCalled();
    });

    it('requires an explicit choice and a bounded plain rejection reason, refusing duplicates and overrides', async () => {
      const { form } = await recordedForm();
      const invalid = async (): Promise<void> => {
        await expect(submitDecision(form)).resolves.toEqual({ kind: 'INVALID' });
      };
      form.delete('decision');
      await invalid();
      form.set('decision', 'REJECT');
      await invalid();
      for (const reason of ['  ', 'الف\u202e', 'ا'.repeat(501)]) {
        form.set('reason', reason);
        await invalid();
      }
      form.set('decision', 'GRANT');
      form.set('reason', 'دلیل');
      await invalid();
      form.delete('reason');
      form.append('decision', 'GRANT');
      await invalid();
      form.set('decision', 'GRANT');
      form.set('organizationId', terms.organizationId);
      await invalid();
      expect(gateway).not.toHaveBeenCalled();
      expect(adapter).not.toHaveBeenCalled();
    });

    it('requires a new review after a same-organization handoff or revocation before a fresh decision', async () => {
      const previous = await recordedForm();
      const other = actor(authority, { rasta_uid: 'USR-OTHER' });
      for (const user of [other, actor(authority, { org_roles: ['ORG-A:AUDITOR'] })]) {
        session.mockResolvedValue(user);
        withheld(await render(previous.refresh));
        await expect(submitReview(previous.review)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        for (const action of [submitDecision, submitDecisionReceipt]) {
          await expect(action(previous.form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        }
      }
      expect(gateway).not.toHaveBeenCalled();
      expect(adapter).not.toHaveBeenCalled();

      session.mockResolvedValue(other);
      const fresh = await recordedForm(undefined, other);
      expect(fresh.key).not.toBe(previous.key);
      expect(fresh.form.get('proof')).not.toBe(previous.form.get('proof'));
      gateway.mockResolvedValueOnce(Response.json(last));
      adapter.mockResolvedValueOnce(Response.json(receipt));
      await expect(submitDecision(fresh.form)).resolves.toEqual({
        kind: 'CONFIRMED',
        decision: 'APPROVED',
      });
      expectReadPaths([detailPath], other);
      expect(adapter).toHaveBeenCalledTimes(1);
      const headers = new Headers(adapter.mock.calls[0]![1].headers);
      expect(headers.get('authorization')).toBe('Bearer ' + other.accessToken);
      expect(headers.get('x-organization-id')).toBe(authority);
      expect(headers.get('idempotency-key')).toBe(fresh.key);
    });

    it('blocks recovery and earlier proofs after role revocation or a terms change', async () => {
      const { form, refresh, review } = await recordedForm();
      gateway.mockResolvedValueOnce(new Response(null, { status: 503 }));
      const failed = await render(refresh);
      withheld(failed);
      const retry = refreshParams(failed);
      expect(retry).toEqual(refresh);
      expectReadPaths([detailPath]);
      gateway.mockClear();

      session.mockResolvedValue(actor(authority, { org_roles: ['ORG-A:AUDITOR'] }));
      const denied = await render(retry);
      withheld(denied);
      expect(denied).not.toMatch(/بازگشت به کارتابل|\?refresh=/);
      await expect(submitReview(review)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      expect(gateway).not.toHaveBeenCalled();

      session.mockResolvedValue(actor());
      const changed = { ...last, terms: { ...terms, revision: 3 } };
      gateway.mockResolvedValueOnce(Response.json(changed));
      const stale = await render(retry);
      withheld(stale);
      expect(stale).toContain('گام انتخاب‌شده دیگر در دسترس نیست');
      expect(stale).not.toContain('?refresh=');
      returnParams(stale);
      gateway
        .mockResolvedValueOnce(Response.json(changed))
        .mockResolvedValueOnce(Response.json(changed));
      await expect(submitReview(review)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      expectReadPaths([detailPath, detailPath, detailPath]);
      expect(adapter).not.toHaveBeenCalled();
    });

    it('checks the full displayed terms and current step before dispatch', async () => {
      const { form } = await recordedForm();
      for (const changed of [
        { ...last, currentStepOrder: 4 },
        { ...last, terms: { ...terms, revision: 3 } },
        { ...last, terms: { ...terms, organizationId: 'ORG-SECOND' } },
        {
          ...last,
          terms: { ...terms, unitPriceMinor: '9007199254740992', amountMinor: '27021597764222976' },
        },
      ]) {
        gateway.mockResolvedValueOnce(Response.json(changed));
        await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      }
      expect(gateway).toHaveBeenCalledTimes(4);
      expect(adapter).not.toHaveBeenCalled();
    });

    it('refreshes an unchanged pending step after a refused decision with only an authorized GET', async () => {
      const { form, refresh, review } = await recordedForm();
      gateway.mockResolvedValueOnce(Response.json(last));
      adapter.mockResolvedValueOnce(
        Response.json({ code: 'CONFLICT', message: 'conflict' }, { status: 409 }),
      );
      await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      expectReadPaths([detailPath]);
      gateway.mockClear();

      gateway.mockResolvedValueOnce(Response.json(last));
      const pending = await render(refresh, true);
      expect(reviewForm(pending).get('review')).not.toBe(review.get('review'));
      expect(refreshParams(pending)).toEqual(refresh);
      expect(pending).not.toMatch(/ثبت تصمیم این گام|تأیید این گام ثبت شد|سفارش خرید صادر شد/);
      expectReadPaths([detailPath]);
      expect(adapter.mock.calls.map(([target]) => String(target))).toEqual([url]);
    });

    it.each([
      [200, 'گام انتخاب‌شده دیگر در دسترس نیست'],
      [404, 'گام انتخاب‌شده دیگر در دسترس نیست'],
      [403, 'کارتابل برای سازمان یا نقش فعلی در دسترس نیست'],
    ] as const)(
      'withholds the step on refresh after an unavailable decision and a %i read',
      async (status, message) => {
        const { form, refresh } = await recordedForm();
        gateway.mockResolvedValueOnce(new Response(null, { status: 503 }));
        await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        gateway.mockResolvedValueOnce(Response.json({ ...last, currentStepOrder: 4 }, { status }));
        const html = await render(refresh);
        withheld(html);
        expect(html).toContain(message);
        expect(html).not.toMatch(/به‌روزرسانی این گام|تأیید این گام ثبت شد|سفارش خرید صادر شد/);
        expectReadPaths([detailPath, detailPath]);
        expect(adapter).not.toHaveBeenCalled();
      },
    );

    it('blocks reuse of the unavailable step link after switching organizations', async () => {
      const { form, refresh } = await recordedForm();
      gateway.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
      const other = actor('ORG-B');
      session.mockResolvedValue(other);
      withheld(await render(refresh));
      withheld(await render({ ...refresh, ctx: pageContext(other) }));
      expectReadPaths([detailPath]);
      expect(adapter).not.toHaveBeenCalled();
    });

    it('rejects expired decision proof and refresh even with a renewed session', async () => {
      const { form, refresh } = await recordedForm();
      jest.useFakeTimers({ now: (actor().accessTokenExpiresAt + 1) * 1000 });
      try {
        session.mockResolvedValue(actor());
        await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNAVAILABLE' });
        const html = await render(refresh);
        withheld(html);
        expect(html).toContain('پیوند صفحه معتبر نیست');
        expect(gateway).not.toHaveBeenCalled();
        expect(adapter).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('grants only the recorded step under the original key and never replays it on refresh', async () => {
      const { form, key, back, refresh } = await recordedForm();
      gateway.mockResolvedValueOnce(Response.json(last));
      adapter.mockResolvedValueOnce(Response.json(receipt));
      await expect(submitDecision(form)).resolves.toEqual({
        kind: 'CONFIRMED',
        decision: 'APPROVED',
      });
      expect(adapter).toHaveBeenCalledTimes(1);
      const [target, init] = adapter.mock.calls[0] ?? [];
      expect(String(target)).toBe(url);
      expect(new Headers(init.headers).get('idempotency-key')).toBe(key);
      expect(JSON.parse(init.body)).toStrictEqual({ decision: 'GRANT' });
      gateway.mockClear();
      gateway.mockResolvedValueOnce(Response.json({ ...last, currentStepOrder: 4 }));
      const advanced = await render(refresh);
      withheld(advanced);
      expect(advanced).toContain('گام انتخاب‌شده دیگر در دسترس نیست');
      expect(advanced).not.toMatch(/تأیید این گام ثبت شد|سفارش خرید صادر شد/);
      expectReadPaths([detailPath]);
      expect(adapter).toHaveBeenCalledTimes(1);
      await expectReturnAfterDecision(back);
    });

    it('returns to page two after refresh, review and grant with a single read and no replay', async () => {
      const origin = await secondPage();
      gateway.mockClear();
      const params = await selectOnSecondPage(origin);
      gateway.mockResolvedValueOnce(Response.json(last));
      const detail = await render(params, true);
      const refreshed = refreshParams(detail);
      expect(refreshed).toEqual(params);
      returnParams(detail, origin);
      expectOnlyReads(1, secondPath);

      const { form, key, back } = await recordedForm({ params: refreshed, origin });
      gateway.mockResolvedValueOnce(Response.json(last));
      adapter.mockResolvedValueOnce(Response.json(receipt));
      await expect(submitDecision(form)).resolves.toEqual({
        kind: 'CONFIRMED',
        decision: 'APPROVED',
      });
      expect(new Headers(adapter.mock.calls[0]![1].headers).get('idempotency-key')).toBe(key);
      gateway.mockClear();
      gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
      const queue = await render(back);
      withheld(queue);
      expect(queue).toContain('درخواست دیگری برای نمایش نیست');
      expect(queue).toContain('صفحه اول');
      expectOnlyReads(0, secondPath);
      expect(adapter).toHaveBeenCalledTimes(1);
    });

    it('reopens the preceding page with fresh authority after a third-page grant empties the queue', async () => {
      const origin = await thirdPage();
      gateway.mockResolvedValueOnce(Response.json({ items: [last], nextCursor: null }));
      const params = refreshParams(await render(origin));
      const { form, back } = await recordedForm({ params, origin });
      gateway.mockResolvedValueOnce(Response.json(last));
      adapter.mockResolvedValueOnce(Response.json(receipt));
      await expect(submitDecision(form)).resolves.toEqual({
        kind: 'CONFIRMED',
        decision: 'APPROVED',
      });

      gateway.mockClear();
      gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
      const returned = await render(back);
      withheld(returned);
      expectOnlyReads(0, thirdPath);
      const previous = navigationParams(returned, 'صفحه قبل');
      const renewed = actor(authority, { jti: 'renewed' });
      session.mockResolvedValue(renewed);
      gateway.mockClear();
      const fresh = { ...last, terms: { ...terms, organizationId: 'ORG-AY' } };
      gateway.mockResolvedValueOnce(Response.json({ items: [fresh], nextCursor: null }));
      const html = await render(previous);
      expect(html).toContain('ORG-AY');
      expect(html).not.toContain(middleCursor.organizationId);
      expect(html).not.toContain(terms.organizationId);
      expect(html).toContain('صفحه اول');
      expectOnlyReads(0, secondPath, renewed);

      gateway.mockClear();
      gateway.mockResolvedValueOnce(Response.json(fresh, { status: 403 }));
      const revoked = await render(previous);
      withheld(revoked);
      expect(revoked).not.toMatch(/ORG-AX|ORG-AY|صفحه قبل|به‌روزرسانی این گام/);
      expect(revoked).toContain('کارتابل برای سازمان یا نقش فعلی در دسترس نیست');
      expectOnlyReads(0, secondPath, renewed);

      const conflicted = actor(authority, { org_ids: [authority, terms.supplierOrganizationId] });
      session.mockResolvedValue(conflicted);
      gateway.mockClear();
      gateway.mockResolvedValueOnce(Response.json({ items: [fresh], nextCursor: null }));
      const hidden = await render(previous);
      withheld(hidden);
      expect(hidden).not.toContain('ORG-AY');
      expectOnlyReads(0, secondPath, conflicted);
      expect(adapter).toHaveBeenCalledTimes(1);
    });

    it('leaves mismatched or over-disclosing receipts unresolved', async () => {
      const { form } = await recordedForm();
      for (const response of [
        Response.json(receipt, { status: 201 }),
        Response.json({ ...receipt, stepOrder: 4 }),
        Response.json({ ...receipt, approvalId: items[0]!.approvalId }),
        Response.json({ ...receipt, decision: 'REJECTED' }),
        Response.json({ ...receipt, amountMinor: terms.amountMinor }),
      ]) {
        adapter.mockResolvedValueOnce(response);
        await expect(submitDecisionReceipt(form)).resolves.toEqual({ kind: 'UNKNOWN_OUTCOME' });
      }
      expect(gateway).not.toHaveBeenCalled();
    });

    it.each([
      { failure: 'an interrupted read', read: () => Promise.reject(new TypeError('interrupted')) },
      {
        failure: 'a missing receipt',
        read: () => Promise.resolve(new Response(null, { status: 404 })),
      },
      { failure: 'a contradictory grant', read: () => Promise.resolve(Response.json(receipt)) },
    ])('recovers a lost rejection by receipt only after $failure', async ({ read }) => {
      const { form, key, back } = await recordedForm();
      form.set('decision', 'REJECT');
      form.set('reason', '  نیاز به\r\nبازبینی  ');
      gateway.mockResolvedValueOnce(Response.json(last));
      adapter
        .mockRejectedValueOnce(new Error('lost reply'))
        .mockImplementationOnce(read)
        .mockResolvedValueOnce(Response.json({ ...receipt, decision: 'REJECTED' }));
      await expect(submitDecision(form)).resolves.toEqual({ kind: 'UNKNOWN_OUTCOME' });
      await expect(submitDecisionReceipt(form)).resolves.toEqual({ kind: 'UNKNOWN_OUTCOME' });
      await expect(submitDecisionReceipt(form)).resolves.toEqual({
        kind: 'CONFIRMED',
        decision: 'REJECTED',
      });
      expect(gateway.mock.calls.map(([, init]) => init.method)).toEqual(['GET']);
      expect(adapter.mock.calls.map(([target]) => String(target))).toEqual([
        url,
        url + '/receipt',
        url + '/receipt',
      ]);
      for (const [, init] of adapter.mock.calls) {
        expect(init).toMatchObject({ method: 'POST', cache: 'no-store', redirect: 'manual' });
        const headers = new Headers(init.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + actor().accessToken);
        expect(headers.get('x-organization-id')).toBe(authority);
        expect(headers.get('idempotency-key')).toBe(key);
        expect(JSON.parse(init.body)).toStrictEqual({
          decision: 'REJECT',
          reason: 'نیاز به\nبازبینی',
        });
      }
      await expectReturnAfterDecision(back);
    });
  });
});

describe('explicit next match', () => {
  const inbox = '/procurement/discovery/approvals?';
  function search(href: string): FormData {
    const form = new FormData();
    form.set('csrf', actor().csrfToken);
    form.set('href', href);
    form.set('buyer', 'G-TARGET');
    form.set('rfq', 'RFQ_77');
    return form;
  }
  function queuePage(buyer: string): void {
    const row = { ...last, terms: { ...terms, organizationId: buyer } };
    gateway.mockResolvedValueOnce(
      Response.json({
        items: [row],
        nextCursor: { ...nextCursor, organizationId: buyer },
      }),
    );
  }

  it('skips nonmatches, stops at the first matching page and discloses only matching summaries', async () => {
    const href = inbox + new URLSearchParams(await firstPage());
    queuePage('ORG-HIDDEN');
    const rfqId = 'RFQ_' + '7'.repeat(26);
    const target = { ...last, terms: { ...terms, rfqId, organizationId: 'ORG-TARGET' } };
    gateway.mockResolvedValueOnce(
      Response.json({
        items: [
          { ...last, terms: { ...terms, rfqId, organizationId: 'ORG-OTHER' } },
          target,
          { ...last, terms: { ...terms, organizationId: 'ORG-TARGET-B' } },
        ],
        nextCursor: { ...nextCursor, organizationId: 'ORG-TARGET-B' },
      }),
    );
    const result = await submitNextMatch(search(href));
    expect(result).toEqual({
      kind: 'FOUND',
      matches: [
        {
          buyerId: 'ORG-TARGET',
          approvalId: last.approvalId,
          rfqId,
          refreshHref: expect.stringContaining('?refresh='),
        },
      ],
      nextHref: expect.stringContaining('?cursor='),
    });
    if (result.kind !== 'FOUND') throw new Error('missing match');
    const refresh = result.matches[0]!.refreshHref;
    expectConfidential(refresh);
    expect(refresh).not.toContain('ORG-HIDDEN');
    expectConfidential(result.nextHref);
    const urls = [refresh, result.nextHref, ...gateway.mock.calls.map(([url]) => String(url))];
    for (const field of [
      'G-TARGET',
      rfqId,
      terms.rfqId,
      terms.quotationId,
      terms.supplierOrganizationId,
    ])
      expect(urls.join(' ')).not.toContain(field);
    expect(gateway).toHaveBeenCalledTimes(3);
    for (const [, init] of gateway.mock.calls) {
      expect(init.method).toBe('GET');
      expect(new Headers(init.headers).get('x-organization-id')).toBe(authority);
    }
    gateway.mockResolvedValueOnce(Response.json(target));
    const detail = Object.fromEntries(new URL(refresh, 'http://localhost').searchParams);
    const refreshed = await render(detail);
    expect(refreshed).toContain(formatMoney(terms.amountMinor));
    gateway.mockClear();
    gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
    const empty = await render(cursorParams(refreshed));
    withheld(empty);
    expectOnlyReads(
      0,
      path + '?' + new URLSearchParams({ ...nextCursor, organizationId: 'ORG-HIDDEN' }),
    );
  });

  it('restores only submitted filters on a fresh previous page and clears them in place', async () => {
    const form = search(inbox + new URLSearchParams(await firstPage()));
    queuePage('ORG-HIDDEN');
    const target = {
      ...last,
      terms: { ...terms, rfqId: 'RFQ_' + '7'.repeat(26), organizationId: 'ORG-TARGET' },
    };
    gateway.mockResolvedValueOnce(Response.json({ items: [target], nextCursor: null }));
    const result = await submitNextMatch(form);
    if (result.kind !== 'FOUND') throw new Error('missing match');
    const selection = new URL(result.matches[0]!.refreshHref, 'http://localhost');
    gateway.mockResolvedValueOnce(new Response(null, { status: 502 }));
    const failed = await render(Object.fromEntries(selection.searchParams));
    withheld(failed);
    expect(failed).not.toMatch(/G-TARGET|RFQ_77|ORG-HIDDEN/);
    gateway.mockResolvedValueOnce(Response.json(target));
    const detail = await render(refreshParams(failed));
    const back = returnParams(failed, cursorParams(detail));
    gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
    const empty = await render(back);
    const previous = navigationParams(empty, 'صفحه قبل');
    gateway.mockClear();
    const fresh = { ...target, terms: { ...target.terms, organizationId: 'ORG-TARGET-NEW' } };
    gateway.mockResolvedValueOnce(
      Response.json({
        items: [
          { ...target, terms: { ...target.terms, organizationId: 'ORG-OTHER' } },
          { ...last, terms: { ...terms, organizationId: 'ORG-TARGET-B' } },
          fresh,
        ],
        nextCursor: { ...nextCursor, organizationId: fresh.terms.organizationId },
      }),
    );
    const earlier = await render(previous);
    expectOnlyReads(0, path + '?' + new URLSearchParams(nextCursor));
    expect(earlier).toContain('value="G-TARGET"');
    expect(earlier).toContain('value="RFQ_77"');
    expect(earlier).toContain('۱ از ۳');
    expect(earlier).toContain('ORG-TARGET-NEW');
    expect(earlier).not.toMatch(/ORG-HIDDEN|ORG-OTHER|ORG-TARGET-B/);
    expect(earlier).toContain('یافتن مورد بعدی');
    const clear = navigationParams(earlier, 'پاک کردن فیلترها');
    gateway.mockClear();
    queuePage('ORG-OTHER');
    const unfiltered = await render(clear);
    expectOnlyReads(0, path + '?' + new URLSearchParams(nextCursor));
    expect(unfiltered).toContain('ORG-OTHER');
    expect(unfiltered.match(/type="search"[^>]*value=""/g)).toHaveLength(2);
    expect(unfiltered).not.toContain('یافتن مورد بعدی');

    const first = navigationParams(earlier, 'صفحه اول');
    gateway.mockClear();
    gateway.mockResolvedValueOnce(Response.json({ items: [last], nextCursor: null }));
    const start = await render(first);
    expectOnlyReads(0);
    expect(start).toContain('value="G-TARGET"');
    expect(start).toContain('value="RFQ_77"');
    expect(start).toContain('در این صفحه گامی با این مشخصات پیدا نشد');
    expect(start).not.toMatch(/صفحه اول|صفحه قبل|ORG-BUYER/);

    gateway.mockClear();
    gateway.mockResolvedValueOnce(Response.json(fresh, { status: 403 }));
    const refused = await render(previous);
    withheld(refused);
    expect(refused).not.toMatch(/ORG-TARGET-NEW|صفحه قبل|صفحه اول/);
    expectOnlyReads(0, path + '?' + new URLSearchParams(nextCursor));
  });

  it('keeps one search window of page starts within the link budget at maximum ID lengths', async () => {
    const org = (letter: string): string => 'ORG-' + letter.repeat(48);
    const buyer = org('Z');
    const form = search(inbox + new URLSearchParams(await secondPage()));
    form.set('buyer', buyer);
    form.set('rfq', terms.rfqId);
    for (const letter of ['B', 'C', 'D']) queuePage(org(letter));
    const more = await submitNextMatch(form);
    if (more.kind !== 'MORE') throw new Error('missing continuation');
    form.set('href', more.nextHref);
    queuePage(org('E'));
    queuePage(buyer);
    const result = await submitNextMatch(form);
    if (result.kind !== 'FOUND') throw new Error('missing match');
    const refresh = result.matches[0]!.refreshHref;
    expect(refresh.length).toBeLessThanOrEqual(2048);
    expectConfidential(refresh);
    expect(refresh).not.toContain(buyer);
    gateway.mockResolvedValueOnce(
      Response.json({ ...last, terms: { ...terms, organizationId: buyer } }),
    );
    const detail = await render(
      Object.fromEntries(new URL(refresh, 'http://localhost').searchParams),
    );
    let position = cursorParams(detail);
    for (const letter of ['E', 'D', 'C', 'B']) {
      gateway.mockClear();
      gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
      const html = await render(position);
      withheld(html);
      expectOnlyReads(
        0,
        path + '?' + new URLSearchParams({ ...nextCursor, organizationId: org(letter) }),
      );
      expect(html).toContain('صفحه اول');
      if (letter !== 'B') position = navigationParams(html, 'صفحه قبل');
      else expect(html).not.toContain('صفحه قبل');
    }
  });

  it('limits each click to three pages, retries the failed position and distinguishes exhaustion', async () => {
    const href = inbox + new URLSearchParams(await firstPage());
    gateway.mockClear();
    for (const buyer of ['ORG-C', 'ORG-D', 'ORG-E']) queuePage(buyer);
    const more = await submitNextMatch(search(href));
    expect(more.kind).toBe('MORE');
    expect(gateway).toHaveBeenCalledTimes(3);
    if (more.kind !== 'MORE') throw new Error('missing continuation');
    queuePage('ORG-F');
    gateway.mockResolvedValueOnce(new Response(null, { status: 503 }));
    const retry = await submitNextMatch(search(more.nextHref));
    expect(retry.kind).toBe('UNAVAILABLE');
    if (retry.kind !== 'UNAVAILABLE') throw new Error('missing retry');
    gateway.mockResolvedValueOnce(Response.json({ items: [], nextCursor: null }));
    expect(await submitNextMatch(search(retry.nextHref))).toEqual({ kind: 'END' });
    expect(gateway).toHaveBeenCalledTimes(6);
    expect(String(gateway.mock.calls[4][0])).toContain('organizationId=ORG-F');
    expect(String(gateway.mock.calls[5][0])).toBe(String(gateway.mock.calls[4][0]));
  });

  it('rejects repeated valid parameters and stale scope without reading the gateway', async () => {
    const params = await firstPage();
    gateway.mockClear();
    for (const name of ['cursor', 'ctx']) {
      const repeated = new URLSearchParams(params);
      repeated.append(name, params[name]!);
      expect(await submitNextMatch(search(inbox + repeated))).toEqual({ kind: 'EXPIRED' });
    }

    const switched = actor('ORG-B');
    const retagged = inbox + new URLSearchParams({ ...params, ctx: pageContext(switched) });
    expect(await submitNextMatch(search(retagged))).toEqual({ kind: 'EXPIRED' });
    session.mockResolvedValue(switched);
    expect(await submitNextMatch(search(retagged))).toEqual({ kind: 'EXPIRED' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rejects an off-path or oversized continuation before dispatch', async () => {
    const query = new URLSearchParams(await firstPage());
    gateway.mockClear();
    for (const href of ['/other?' + query, inbox + query + 'x'.repeat(2048)]) {
      expect(await submitNextMatch(search(href))).toEqual({ kind: 'INVALID' });
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rejects an expired position even after the session is refreshed', async () => {
    const href = inbox + new URLSearchParams(await firstPage());
    const afterExpiry = (actor().accessTokenExpiresAt + 1) * 1000;
    jest.useFakeTimers({ now: afterExpiry });
    try {
      session.mockResolvedValue(actor());
      expect(await submitNextMatch(search(href))).toEqual({ kind: 'EXPIRED' });
      expectOnlyReads(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('refuses unscoped, altered, ambiguous and unauthorized searches before dispatch', async () => {
    const params = await firstPage();
    const href = inbox + new URLSearchParams(params);
    for (const invalid of [
      href + '&cursor=x',
      href.replace('cursor=', 'refresh='),
      inbox + 'cursor=' + params.cursor,
    ]) {
      expect(await submitNextMatch(search(invalid))).toEqual({ kind: 'EXPIRED' });
    }
    const form = search(href);
    form.set('csrf', 'wrong');
    expect(await submitNextMatch(form)).toEqual({ kind: 'EXPIRED' });
    const duplicate = search(href);
    duplicate.append('buyer', 'OTHER');
    expect(await submitNextMatch(duplicate)).toEqual({ kind: 'INVALID' });
    const empty = search(href);
    empty.set('buyer', '');
    empty.set('rfq', '');
    expect(await submitNextMatch(empty)).toEqual({ kind: 'INVALID' });
    session.mockResolvedValue(actor('ORG-B'));
    expect(await submitNextMatch(search(href))).toEqual({ kind: 'EXPIRED' });
    session.mockResolvedValue({ ...actor(), subject: 'other' });
    expect(await submitNextMatch(search(href))).toEqual({ kind: 'EXPIRED' });
    session.mockResolvedValue(actor(authority, { org_roles: ['ORG-A:AUDITOR'] }));
    expect(await submitNextMatch(search(href))).toEqual({ kind: 'EXPIRED' });
    session.mockResolvedValue(null);
    expect(await submitNextMatch(search(href))).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
    expectOnlyReads(0);
  });
});
