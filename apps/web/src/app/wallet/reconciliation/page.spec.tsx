/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { formatJalaliDateTime } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import ReconciliationPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
  }),
}));

const QUEUE = '/v1/payment-intents/reconciliation/escalated';
const DISCLOSURE = '/v1/wallets/provider/disclosure';
const escalatedAt = '2026-10-10T09:00:00.000Z';
const items = Array.from({ length: 10 }, (_, index) => ({
  id: 'PRT_' + String(10 - index).padStart(26, '0'),
  paymentIntentId: 'PAY-A-' + index,
  kind: index === 0 ? 'REFUND' : 'UNCREDITED_REFUND',
  attempts: index,
  lastOutcome: index === 0 ? null : 'private-outcome',
  status: 'ESCALATED',
  escalatedAt,
}));
const first = { items, hasMore: true, nextCursor: items.at(-1)?.id };
const empty = { items: [], hasMore: false, nextCursor: null };

function session(organizationId = 'ORG-A', roles = ['UNION_ADMIN']): WebSession {
  return {
    subject: 'USR-1',
    username: 'resolver',
    organizationId,
    accessToken: roles.includes('SYSTEM_ADMIN')
      ? actingAccessToken(organizationId, ['OPERATOR'], { realm_access: { roles } })
      : actingAccessToken(organizationId, roles),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'fixture',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  };
}

const originalFetch = globalThis.fetch;
const originalProfile = process.env.RASTA_PROVINCE_PROFILE;
let actor: WebSession;
let requests: { url: URL; init: RequestInit; session: WebSession }[];
let response: unknown;
let status: number;
let disclosure: unknown;

beforeEach(() => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
  actor = session();
  requests = [];
  response = first;
  status = 200;
  disclosure = { simulated: true };
  jest.mocked(currentSession).mockImplementation(async () => actor);
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ url, init, session: actor });
    if (url.pathname === DISCLOSURE) return Response.json(disclosure);
    return Response.json(response, { status });
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = originalProfile;
  for (const { url, init, session } of requests) {
    expect([QUEUE, DISCLOSURE]).toContain(url.pathname);
    expect(init.method).toBe('GET');
    expect(init.cache).toBe('no-store');
    expect(init.body).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  }
});

async function render(params: Record<string, string | string[]> = {}): Promise<string> {
  const shell = await ReconciliationPage({ searchParams: Promise.resolve(params) });
  // Exclude the shared top bar's sign-out form.
  const html = renderToStaticMarkup(shell.props.children);
  expect(html).not.toMatch(/method="post"|formAction=|private-outcome|private-provider/i);
  return html;
}

function paging(html: string): { ctx: string; cursor: string } {
  const control = /<button [^>]*name="cursor"[^>]*>/.exec(html)?.[0];
  const cursor = control && /value="([^"]+)"/.exec(control)?.[1];
  if (!cursor) throw new Error('Missing next page control');
  const ctx = pageContext(actor);
  expect(html).toContain(`name="ctx" value="${ctx}"`);
  return { ctx, cursor };
}

it('reads both refund kinds and advances using only the signed task boundary', async () => {
  const html = await render();
  expect(html).toContain('dir="rtl"');
  expect(html).toContain('حالت نمایشی');
  expect(html).toContain('بازپرداخت پس از واریز به کیف پول');
  expect(html).toContain('بازپرداخت بدون واریز به کیف پول');
  expect(html).toContain('PAY-A-0');
  expect(html).toContain('>۰</td>');
  expect(html).toContain('>۹</td>');
  expect(html).toContain(formatJalaliDateTime(escalatedAt));
  expect(html).not.toContain('PRT_');
  expect(html).toContain('action="/wallet/reconciliation"');
  const next = paging(html);
  response = { ...empty, items: [{ ...items[0], id: 'PRT_PAY-OLD', paymentIntentId: 'PAY-OLD' }] };
  const last = await render({ ...next, organizationId: 'ORG-B', limit: '100' });
  expect(last).toContain('PAY-OLD');
  expect(last).not.toMatch(/PAY-A|صفحهٔ بعد/);
  expect(requests.filter(({ url }) => url.pathname === QUEUE).map(({ url }) => url.search)).toEqual(
    ['?limit=10', '?limit=10&cursor=' + first.nextCursor],
  );
});

it('offers a clean restart when a requeued boundary disappears and refreshes current membership', async () => {
  const next = paging(await render());
  status = 400;
  const stale = await render(next);
  expect(stale).toContain('دیگر معتبر نیست');
  expect(stale).toContain('تازه‌سازی از ابتدای صف');
  expect(stale).not.toMatch(/PAY-A|name="cursor"/);
  expect(requests.map(({ url }) => url.pathname)).toEqual([QUEUE, DISCLOSURE, QUEUE]);
  status = 200;
  response = empty;
  const fresh = await render({ ctx: next.ctx });
  expect(fresh).toContain('موردی برای رسیدگی وجود ندارد');
  expect(fresh).not.toContain('PAY-A');
  expect(requests.at(-2)?.url.search).toBe('?limit=10');
});

it.each([401, 403])('clears rows and pagination on gateway denial %i', async (code) => {
  const next = paging(await render());
  status = code;
  const denied = await render(next);
  expect(denied).toContain('دسترسی ندارید');
  expect(denied).not.toMatch(/PAY-A|<form|حالت نمایشی/);
  expect(requests).toHaveLength(3);
});

it.each([['ORGANIZATION_ADMIN'], ['UNION_ADMIN', 'AUDITOR']])(
  'blocks %s locally',
  async (...roles) => {
    actor = session('ORG-A', roles);
    expect(await render()).toContain('دسترسی ندارید');
    expect(requests).toHaveLength(0);
  },
);

it('rejects both the old tenant context and a retagged cursor before any new read', async () => {
  const next = paging(await render());
  actor = session('ORG-B');
  const ctx = pageContext(actor);
  for (const params of [next, { ...next, ctx }]) {
    const html = await render(params);
    expect(html).toContain('دیگر معتبر نیست');
    expect(html).not.toContain('PAY-A');
    expect(html).not.toContain(next.cursor);
  }
  expect(requests).toHaveLength(2);
  response = empty;
  expect(await render({ ctx })).not.toContain('PAY-A');
  expect(requests.at(-2)?.url.search).toBe('?limit=10');
});

it('rejects duplicate, unsigned, tampered and other-login cursor values', async () => {
  const { ctx, cursor } = paging(await render());
  for (const value of [[cursor, cursor], items[0]!.id, cursor + 'A']) {
    expect(await render({ ctx, cursor: value })).toContain('دیگر معتبر نیست');
  }
  actor = { ...actor, csrfToken: 'new-login' };
  expect(await render({ ctx, cursor })).toContain('دیگر معتبر نیست');
  expect(requests).toHaveLength(2);
});

it('shows unknown disclosure for a system resolver when the flag cannot be read', async () => {
  actor = session('ORG-A', ['SYSTEM_ADMIN']);
  disclosure = { provider: 'private-provider' };
  const html = await render();
  expect(html).toContain('PAY-A-0');
  expect(html).toContain('وضعیت شبیه‌سازی پرداخت مشخص نیست');
  expect(html).not.toContain('حالت نمایشی');
});

it.each([
  { status: 'PENDING' },
  { attempts: -1 },
  { escalatedAt: 'bad' },
  { kind: 'CAPTURE' },
  { organizationId: 'ORG-B' },
  { id: items[0]?.id },
])('withholds the whole page for a malformed row %j', async (change) => {
  response = { ...empty, items: [items[0], { ...items[1], ...change }] };
  const html = await render();
  expect(html).toContain('دریافت صف بازپرداخت‌ها ممکن نشد');
  expect(html).not.toMatch(/PAY-A|name="cursor"/);
  expect(requests).toHaveLength(1);
});

it('rejects a mismatched boundary and never treats an outage as an empty queue', async () => {
  response = { ...first, nextCursor: items[0]?.id };
  expect(await render()).toContain('CONTRACT_MISMATCH');
  status = 503;
  const html = await render();
  expect(html).toContain('دریافت صف بازپرداخت‌ها ممکن نشد');
  expect(html).not.toMatch(/PAY-A|موردی برای رسیدگی وجود ندارد/);
});
