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
const proposedAt = '2026-10-10T10:00:00.000Z';
const decidedAt = '2026-10-10T10:15:00.000Z';
const requeue = {
  id: 'PRQ_' + '1'.repeat(26),
  taskId: items[0]!.id,
  reason: 'private-requeue',
  requestedBy: 'private-requester',
  createdAt: '2026-10-10T08:30:00.000Z',
};

function detailPath(index: number): string {
  return `/v1/payment-intents/${items[index]!.paymentIntentId}/reconciliation`;
}

function detail(index = 0) {
  const { paymentIntentId, ...task } = items[index]!;
  return {
    paymentIntentId,
    failureReason: 'private-failure',
    task: {
      ...task,
      createdAt: '2026-10-10T07:00:00.000Z',
      nextAttemptAt: escalatedAt,
      resolution: null,
      resolvedBy: null,
      doneAt: null,
    },
    resolutions: [
      {
        id: 'PRR_' + '1'.repeat(26),
        paymentIntentId,
        taskId: task.id,
        status: 'PENDING_APPROVAL',
        providerOutcome: 'NOT_REACHED',
        reason: 'private-reason',
        evidenceReference: 'private-evidence',
        fourEyes: true,
        proposedBy: 'private-proposer',
        proposedAt,
        decidedBy: null,
        decidedAt: null,
        decisionReason: null,
      },
    ],
    requeues: [],
  };
}

const pending = detail().resolutions[0]!;
const rejected = {
  ...pending,
  status: 'REJECTED',
  decidedAt,
  decidedBy: 'private-decider',
  decisionReason: 'private-decision',
};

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
let detailResponse: unknown;
let detailStatus: number;

beforeEach(() => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
  actor = session();
  requests = [];
  response = first;
  status = 200;
  disclosure = { simulated: true };
  detailResponse = detail();
  detailStatus = 200;
  jest.mocked(currentSession).mockImplementation(async () => actor);
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ url, init, session: actor });
    if (url.pathname === DISCLOSURE) return Response.json(disclosure);
    if (url.pathname !== QUEUE) return Response.json(detailResponse, { status: detailStatus });
    return Response.json(response, { status });
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = originalProfile;
  for (const { url, init, session } of requests) {
    expect([QUEUE, DISCLOSURE, detailPath(0), detailPath(1)]).toContain(url.pathname);
    if (url.pathname !== QUEUE) expect(url.search).toBe('');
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
  expect(html).not.toMatch(
    /method="post"|formAction=|private-|PRR_|PRQ_|NOT_REACHED|REFUNDED|DECLINED/i,
  );
  return html;
}

function selected(html: string, index = 0): { ctx: string; selection: string; cursor?: string } {
  const href = [...html.matchAll(/href="([^"]*selection=[^"]+)"/g)][index]?.[1];
  if (!href) throw new Error('Missing detail link');
  const url = new URL(href.replaceAll('&amp;', '&'), 'http://portal.test');
  expect(url.pathname).toBe('/wallet/reconciliation');
  expect(url.hash).toBe('#refund-detail');
  const selection = url.searchParams.get('selection')!;
  const ctx = url.searchParams.get('ctx')!;
  expect(ctx).toBe(pageContext(actor));
  expect(Buffer.from(selection.split('.')[0]!, 'base64url').toString()).not.toMatch(
    /PAY-|PRT_|private-/,
  );
  const cursor = url.searchParams.get('cursor');
  return cursor ? { ctx, selection, cursor } : { ctx, selection };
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

it('rereads the credited refund and its current proposals on every open', async () => {
  const params = selected(await render());
  const open = await render(params);
  expect(open).toContain('سابقهٔ پیشنهادها برای پرداخت');
  expect(open).toContain('در انتظار تأیید');
  expect(open).toContain(formatJalaliDateTime(proposedAt));
  expect(open).not.toContain('زمان تصمیم');

  const older = '2026-10-10T08:00:00.000Z';
  const later = '2026-10-10T10:30:00.000Z';
  detailResponse = {
    ...detail(),
    resolutions: [
      { ...pending, id: 'PRR_' + '2'.repeat(26), proposedAt: later },
      rejected,
      { ...rejected, id: 'PRR_' + '3'.repeat(26), taskId: 'PRT_PAY-OLD' },
      { ...rejected, id: 'PRR_' + '4'.repeat(26), proposedAt: older, decidedAt: older },
    ],
    requeues: [requeue],
  };
  const reread = await render(params);
  expect(reread).toContain(formatJalaliDateTime(later));
  expect(reread).toContain(formatJalaliDateTime(decidedAt));
  expect(reread.match(/پیشنهاد رد شده/g)).toHaveLength(1);
  expect(reread).not.toContain(formatJalaliDateTime(older));
  expect(requests.map(({ url }) => url.pathname)).toEqual([
    QUEUE,
    DISCLOSURE,
    QUEUE,
    detailPath(0),
    DISCLOSURE,
    QUEUE,
    detailPath(0),
    DISCLOSURE,
  ]);
});

it('opens an uncredited refund on its own page for a system resolver', async () => {
  actor = session('ORG-A', ['SYSTEM_ADMIN']);
  response = {
    ...first,
    items: items.map((item, index) => ({
      ...item,
      id: 'PRT_PAY-FIRST-' + index,
      paymentIntentId: 'PAY-FIRST-' + index,
    })),
    nextCursor: 'PRT_PAY-FIRST-9',
  };
  const next = paging(await render());
  response = { ...empty, items: items.slice(0, 2) };
  const params = selected(await render(next), 1);
  expect(params.cursor).toBe(next.cursor);
  const count = requests.length;
  expect(await render({ ctx: params.ctx, selection: params.selection })).toContain(
    'دیگر معتبر نیست',
  );
  expect(requests).toHaveLength(count);
  detailResponse = { ...detail(1), resolutions: [] };
  disclosure = { provider: 'private-provider' };
  const html = await render({ ...params, paymentIntentId: 'PAY-B', organizationId: 'ORG-B' });
  expect(html).toContain('پیشنهادی ثبت نشده است');
  expect(html).toContain('وضعیت شبیه‌سازی پرداخت مشخص نیست');
  expect(html).not.toContain('PAY-B');
  expect(requests.at(-3)?.url.search).toBe('?limit=10&cursor=PRT_PAY-FIRST-9');
  expect(requests.at(-2)?.url.pathname).toBe(detailPath(1));
});

it('rejects forged, duplicate, wrong-purpose and foreign selections before gateway reads', async () => {
  const html = await render();
  const { ctx, selection } = selected(html);
  const { cursor } = paging(html);
  for (const value of [
    items[0]!.paymentIntentId,
    selection + 'A',
    [selection, selection],
    cursor,
  ]) {
    expect(await render({ ctx, selection: value })).toContain('دیگر معتبر نیست');
  }
  expect(await render({ ctx, cursor, selection })).toContain('دیگر معتبر نیست');
  for (const other of [
    session('ORG-B'),
    { ...session(), subject: 'USR-2' },
    { ...session(), csrfToken: 'other-login' },
  ]) {
    actor = other;
    expect(await render({ ctx: pageContext(actor), selection })).toContain('دیگر معتبر نیست');
  }
  for (const roles of [['OPERATOR'], ['UNION_ADMIN', 'AUDITOR']]) {
    actor = session('ORG-A', roles);
    expect(await render({ ctx: pageContext(actor), selection })).toContain('دسترسی ندارید');
  }
  expect(requests).toHaveLength(2);
});

it('never looks up a removed, replaced or re-escalated selection by its former payment ID', async () => {
  const params = selected(await render());
  for (const current of [
    [],
    [{ ...items[0], id: 'PRT_PAY-NEW' }],
    [{ ...items[0], escalatedAt: proposedAt }],
  ]) {
    response = { ...empty, items: current };
    expect(await render(params)).toContain('دیگر معتبر نیست');
    expect(requests.at(-1)?.url.pathname).toBe(QUEUE);
  }
  expect(requests).toHaveLength(5);
});

it.each([
  { paymentIntentId: 'PAY-B' },
  { task: null },
  ...[
    { id: items[1]!.id },
    { kind: 'UNCREDITED_REFUND' },
    { status: 'PENDING' },
    { status: 'DONE' },
    { attempts: 2 },
    { escalatedAt: proposedAt },
    { lastOutcome: 'private-change' },
    { doneAt: decidedAt },
  ].map((change) => ({ task: { ...detail().task, ...change } })),
  { requeues: [{ ...requeue, createdAt: proposedAt }] },
  { resolutions: [{ ...rejected, status: 'APPROVED' }] },
])('discards stale detail after a concurrent change %#', async (change) => {
  const params = selected(await render());
  detailResponse = { ...detail(), ...change };
  const html = await render(params);
  expect(html).toContain('دیگر معتبر نیست');
  expect(html).not.toMatch(/PAY-|سابقهٔ پیشنهادها|name="cursor"/);
});

it.each([
  [pending, pending],
  [{ ...pending, paymentIntentId: 'PAY-B' }],
  [{ ...pending, proposedAt: 'bad' }],
  [{ ...pending, decidedAt }],
  [{ ...rejected, decidedAt: escalatedAt }],
  [{ ...pending, organizationId: 'ORG-B' }],
])('rejects malformed or mixed proposal history %#', async (...resolutions) => {
  const params = selected(await render());
  detailResponse = { ...detail(), resolutions };
  const html = await render(params);
  expect(html).toContain('CONTRACT_MISMATCH');
  expect(html).not.toMatch(/PAY-|سابقهٔ پیشنهادها/);
});

it.each([
  [401, 'دسترسی ندارید'],
  [403, 'دسترسی ندارید'],
  [404, 'دیگر معتبر نیست'],
  [503, 'دریافت صف بازپرداخت‌ها ممکن نشد'],
] as const)('withholds queue and history on detail error %i', async (code, message) => {
  const params = selected(await render());
  detailStatus = code;
  const html = await render(params);
  expect(html).toContain(message);
  expect(html).not.toMatch(/PAY-|سابقهٔ پیشنهادها|name="cursor"|حالت نمایشی/);
  expect(requests.at(-1)?.url.pathname).toBe(detailPath(0));
});
