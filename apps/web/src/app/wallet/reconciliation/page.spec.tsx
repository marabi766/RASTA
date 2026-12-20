/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { formatJalaliDateTime } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import { fetchRefundQueue } from '@/server/refund-reconciliation';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { submitRejection, submitRequeue } from './actions';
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
const newerPage = {
  ...first,
  items: items.map((item, index) => ({
    ...item,
    id: 'PRT_PAY-FIRST-' + index,
    paymentIntentId: 'PAY-FIRST-' + index,
  })),
  nextCursor: 'PRT_PAY-FIRST-9',
};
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
let reviewResponse: unknown;
let status: number;
let disclosure: unknown;
let detailResponse: unknown;
let detailStatus: number;
const REQUEUE = detailPath(0) + '/requeue';
const REJECT = detailPath(0) + '/resolutions/' + pending.id + '/reject';
const rejectionReason = 'مدرک ارائه‌شده برای تصمیم کافی نیست';
let onReject: ((init: RequestInit) => Response) | undefined;
const reason = 'بررسی دوباره پس از رفع اختلال';
let onRequeue: ((init: RequestInit) => Response) | undefined;

beforeEach(() => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
  actor = session();
  requests = [];
  response = first;
  reviewResponse = first;
  status = 200;
  disclosure = { simulated: true };
  detailResponse = detail();
  detailStatus = 200;
  onRequeue = undefined;
  onReject = undefined;
  jest.mocked(currentSession).mockImplementation(async () => actor);
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ url, init, session: actor });
    if (url.pathname === REJECT && onReject) return onReject(init);
    if (url.pathname === REQUEUE && onRequeue) return onRequeue(init);
    if (url.pathname === DISCLOSURE) return Response.json(disclosure);
    if (url.pathname !== QUEUE) return Response.json(detailResponse, { status: detailStatus });
    return Response.json(
      url.searchParams.get('awaitingReview') === 'true' ? reviewResponse : response,
      { status },
    );
  };
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = originalProfile;
  for (const { url, init, session } of requests) {
    const write =
      (url.pathname === REQUEUE && onRequeue !== undefined) ||
      (url.pathname === REJECT && onReject !== undefined);
    if (!write) expect([QUEUE, DISCLOSURE, detailPath(0), detailPath(1)]).toContain(url.pathname);
    if (url.pathname !== QUEUE) expect(url.search).toBe('');
    expect(init.method).toBe(write ? 'POST' : 'GET');
    expect(init.cache).toBe('no-store');
    if (write)
      expect(JSON.parse(String(init.body))).toEqual(
        url.pathname === REJECT
          ? { reason: rejectionReason }
          : {
              reason,
              expectedTaskId: items[0]!.id,
              expectedStatus: 'ESCALATED',
              expectedEscalatedAt: escalatedAt,
            },
      );
    else expect(init.body).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
    if (write) expect(headers.get('idempotency-key')).toMatch(/^[a-zA-Z0-9_-]{43}$/);
    else expect(headers.has('idempotency-key')).toBe(false);
  }
});

async function render(
  params: Record<string, string | string[]> = {},
  writable = false,
): Promise<string> {
  const shell = await ReconciliationPage({ searchParams: Promise.resolve(params) });
  // Exclude the shared top bar's sign-out form.
  const html = renderToStaticMarkup(shell.props.children);
  if (!writable) expect(html).not.toMatch(/method="post"|formAction=|name="ticket"/i);
  expect(html).not.toMatch(/private-|PRR_|PRQ_|NOT_REACHED|REFUNDED|DECLINED/i);
  return html;
}

function detailTimes(html: string): string[] {
  const [beforeQueue = ''] = html.split('<table', 1);
  return Array.from(beforeQueue.matchAll(/<time dateTime="([^"]+)"/gi), (match) => match[1]!);
}

function selected(
  html: string,
  index = 0,
): { ctx: string; selection: string; cursor?: string; awaitingReview?: string } {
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
  return { ...Object.fromEntries(url.searchParams), ctx, selection };
}

function formParams(html: string, label: string): { ctx: string; awaitingReview?: string } {
  const form = html.match(/<form\b[^>]*>.*?<\/form>/gs)?.find((entry) => entry.includes(label));
  if (!form) throw new Error('Missing queue form');
  const params = Object.fromEntries(
    Array.from(
      form.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]+)"/g),
      (match) => [match[1]!, match[2]!] as const,
    ),
  );
  expect(params.ctx).toBe(pageContext(actor));
  expect(params.selection).toBeUndefined();
  expect(params.cursor).toBeUndefined();
  return { ...params, ctx: params.ctx! };
}

function switchScope(
  html: string,
  awaitingReview: boolean,
): { ctx: string; awaitingReview: string } {
  const params = formParams(html, 'فیلتر صف بازپرداخت‌ها');
  expect(params).toEqual({ ctx: pageContext(actor) });
  const control = html
    .match(/<button [^>]*name="awaitingReview"[^>]*>/g)
    ?.find((button) => button.includes(`value="${awaitingReview}"`));
  expect(control).toContain('aria-pressed="false"');
  return { ...params, awaitingReview: String(awaitingReview) };
}

function paging(html: string): { ctx: string; cursor: string; awaitingReview?: string } {
  const control = /<button [^>]*name="cursor"[^>]*>/.exec(html)?.[0];
  const cursor = control && /value="([^"]+)"/.exec(control)?.[1];
  if (!cursor) throw new Error('Missing next page control');
  return { ...formParams(html, 'صفحهٔ بعد'), cursor };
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

it('uses API membership for mixed queues and drops a rejected review on refresh', async () => {
  const all = await render();
  expect(all).toContain('PAY-A-1');
  reviewResponse = { ...empty, items: [items[0], items[2]] };
  const filtered = await render(switchScope(all, true));
  expect(filtered).toContain('PAY-A-0');
  expect(filtered).toContain('PAY-A-2');
  expect(filtered).not.toContain('PAY-A-1');
  expect(requests.at(-2)?.url.search).toBe('?limit=10&awaitingReview=true');
  const params = selected(filtered);
  expect(params.awaitingReview).toBe('true');
  detailResponse = {
    ...detail(),
    requeues: [requeue],
    resolutions: [
      { ...pending, id: 'PRR_' + '2'.repeat(26), proposedAt: '2026-10-10T10:30:00.000Z' },
      rejected,
    ],
  };
  const open = await render(params);
  expect(open).toContain('پیشنهاد در انتظار تأیید برای پرداخت');
  expect(open).toContain(formatJalaliDateTime(requeue.createdAt));
  expect(open).not.toContain('پیشنهاد رد شده');

  detailResponse = { ...detail(), resolutions: [rejected] };
  const stale = await render(params);
  expect(stale).toContain('دیگر معتبر نیست');
  expect(stale).not.toMatch(/PAY-A|پیشنهاد رد شده/);
  reviewResponse = { ...empty, items: [items[2]] };
  const count = requests.length;
  expect(await render(params)).toContain('دیگر معتبر نیست');
  expect(requests.slice(count).map(({ url }) => url.pathname)).toEqual([QUEUE]);
  const fresh = await render(formParams(stale, 'تازه‌سازی از ابتدای صف'));
  expect(fresh).toContain('PAY-A-2');
  expect(fresh).not.toMatch(/PAY-A-0|PAY-A-1/);
  const restored = await render(switchScope(fresh, false));
  expect(restored).toContain('PAY-A-0');
  const history = await render(selected(restored), true);
  expect(history).toContain('پیشنهاد رد شده');
  expect(history).toContain('name="ticket"');
});

it('keeps the review filter across pages, detail and restart after rejection of the boundary', async () => {
  reviewResponse = newerPage;
  const next = paging(await render(switchScope(await render(), true)));
  expect(next.awaitingReview).toBe('true');
  reviewResponse = { ...empty, items: [items[0]] };
  const params = selected(await render(next));
  expect(params).toMatchObject(next);
  const open = await render(params);
  expect(requests.at(-3)?.url.search).toBe(
    '?limit=10&awaitingReview=true&cursor=' + newerPage.nextCursor,
  );
  expect(open).toContain('پیشنهاد در انتظار تأیید برای پرداخت');
  expect(await render(switchScope(open, false))).not.toContain('سابقهٔ پیشنهادها');
  expect(requests.at(-2)?.url.search).toBe('?limit=10');
  status = 400;
  const stale = await render(next);
  expect(stale).toContain('دیگر معتبر نیست');
  expect(stale).not.toMatch(/PAY-A|name="cursor"/);
  status = 200;
  reviewResponse = empty;
  const fresh = await render(formParams(stale, 'تازه‌سازی از ابتدای صف'));
  expect(fresh).toContain('در این صفحه پیشنهادی در انتظار تأیید نیست');
  expect(requests.at(-2)?.url.search).toBe('?limit=10&awaitingReview=true');
});

it('rejects invalid flags and cross-scope or cross-tenant links before reading', async () => {
  const all = await render();
  const filtered = await render(switchScope(all, true));
  const count = requests.length;
  for (const awaitingReview of ['', '1', 'TRUE', ['true', 'false']]) {
    expect(await render({ ctx: pageContext(actor), awaitingReview })).toContain('دیگر معتبر نیست');
  }
  for (const link of [paging(all), selected(all)]) {
    expect(await render({ ...link, awaitingReview: 'true' })).toContain('دیگر معتبر نیست');
  }
  const links = [paging(filtered), selected(filtered)];
  for (const link of links) {
    expect(await render({ ...link, awaitingReview: 'false' })).toContain('دیگر معتبر نیست');
  }
  actor = session('ORG-B');
  for (const link of links) {
    for (const ctx of [link.ctx, pageContext(actor)]) {
      const stale = await render({ ...link, ctx });
      expect(stale).toContain('دیگر معتبر نیست');
      expect(stale).not.toMatch(/PAY-A|name="cursor"/);
      if (ctx === link.ctx)
        expect(formParams(stale, 'تازه‌سازی از ابتدای صف')).toEqual({ ctx: pageContext(actor) });
    }
  }
  expect(requests).toHaveLength(count);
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
  expect(open).toContain('برای این مورد بازگشتی به صف ثبت نشده است');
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

it('shows only this task’s prior requeue times newest first, even without proposals', async () => {
  const params = selected(await render());
  const earlier = '2026-10-10T07:15:00.000Z';
  const unrelated = '2026-10-10T08:45:00.000Z';
  detailResponse = {
    ...detail(),
    resolutions: [],
    requeues: [
      { ...requeue, id: 'PRQ_' + '2'.repeat(26), createdAt: earlier },
      { ...requeue, id: 'PRQ_' + '3'.repeat(26), taskId: items[1]!.id, createdAt: unrelated },
      requeue,
    ],
  };
  const result = await fetchRefundQueue(actor, { kind: 'valid', params });
  expect(result).toMatchObject({
    kind: 'OK',
    detail: { requeuedAt: [requeue.createdAt, earlier], proposals: [] },
  });
  expect(JSON.stringify(result)).not.toMatch(/private-|PRQ_|NOT_REACHED/);

  const html = await render(params, true);
  expect(html).toContain('پیشنهادی ثبت نشده است');
  expect(html).toContain('۲ بار به صف بررسی بازگشته است');
  expect(html).toContain(formatJalaliDateTime(requeue.createdAt));
  expect(html).toContain(formatJalaliDateTime(earlier));
  expect(detailTimes(html)).toEqual([requeue.createdAt, earlier]);
  expect(html).not.toContain(formatJalaliDateTime(unrelated));
  expect(html).toContain('name="ticket"');
});

it('cannot carry visible requeues into another organization even with a fresh context', async () => {
  detailResponse = { ...detail(), requeues: [requeue] };
  const params = selected(await render());
  expect(await render(params)).toContain(formatJalaliDateTime(requeue.createdAt));
  const count = requests.length;
  actor = session('ORG-B');
  for (const ctx of [params.ctx, pageContext(actor)]) {
    const html = await render({ ...params, ctx });
    expect(html).toContain('دیگر معتبر نیست');
    expect(detailTimes(html)).toEqual([]);
    expect(html).not.toContain(formatJalaliDateTime(requeue.createdAt));
  }
  expect(requests).toHaveLength(count);
});

it('opens an uncredited refund on its own page for a system resolver', async () => {
  actor = session('ORG-A', ['SYSTEM_ADMIN']);
  response = newerPage;
  const next = paging(await render());
  response = { ...empty, items: items.slice(0, 2) };
  const params = selected(await render(next), 1);
  expect(params.cursor).toBe(next.cursor);
  const count = requests.length;
  expect(await render({ ctx: params.ctx, selection: params.selection })).toContain(
    'دیگر معتبر نیست',
  );
  expect(requests).toHaveLength(count);
  detailResponse = { ...detail(1), resolutions: [], requeues: [requeue] };
  disclosure = { provider: 'private-provider' };
  const html = await render({ ...params, paymentIntentId: 'PAY-B', organizationId: 'ORG-B' });
  expect(html).toContain('پیشنهادی ثبت نشده است');
  expect(html).toContain('وضعیت شبیه‌سازی پرداخت مشخص نیست');
  expect(html).toContain('برای این مورد بازگشتی به صف ثبت نشده است');
  expect(detailTimes(html)).toEqual([]);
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
  { requeues: [{ ...requeue, createdAt: escalatedAt }] },
  { resolutions: [{ ...rejected, status: 'APPROVED' }] },
])('discards stale detail after a concurrent change %#', async (change) => {
  const params = selected(await render());
  detailResponse = { ...detail(), ...change };
  const html = await render(params);
  expect(html).toContain('دیگر معتبر نیست');
  expect(html).not.toMatch(/PAY-|سابقهٔ پیشنهادها|name="cursor"/);
});

it.each([
  [requeue, requeue],
  [{ ...requeue, createdAt: '2026-10-10T06:59:00.000Z' }],
  [{ ...requeue, createdAt: 'private-invalid' }],
  [{ ...requeue, organizationId: 'ORG-B' }],
])('withholds malformed requeue history and the write form %#', async (...requeues) => {
  const params = selected(await render());
  detailResponse = { ...detail(), resolutions: [], requeues };
  const html = await render(params);
  expect(html).toContain('CONTRACT_MISMATCH');
  expect(html).not.toMatch(/PAY-|سابقهٔ بازگشت/);
});

it.each([
  [pending, pending],
  [{ ...pending, id: 'PRR_' + '2'.repeat(26), proposedAt: '2026-10-10T07:00:00.000Z' }, pending],
  [{ ...pending, decisionReason: 'private-reason' }],
  [{ ...pending, proposedBy: ' ' }],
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

function decisionForm(html: string): FormData {
  expect(html.match(/<input[^>]*name="confirm"[^>]*>/)?.[0]).toContain('required');
  const form = new FormData();
  for (const [, field, value] of html.matchAll(
    /name="(csrf|ticket|submission)" value="([^"]+)"/g,
  )) {
    form.append(field!, value!);
  }
  expect(form.get('csrf')).toBe(actor.csrfToken);
  expect(form.has('submission')).toBe(true);
  expect(form.has('ticket')).toBe(true);

  return form;
}

describe('admin requeue', () => {
  const receipt = {
    ...detail().task,
    status: 'PENDING',
    attempts: 0,
    lastOutcome: 'REQUEUED',
    nextAttemptAt: decidedAt,
  };
  const idle = { kind: 'IDLE' } as const;

  async function offeredForm(params: Record<string, string> = {}): Promise<FormData> {
    detailResponse = { ...detail(), resolutions: [] };
    const html = await render(selected(await render(params)), true);
    expect(html).toContain('بازگرداندن به صف بررسی');
    const form = decisionForm(html);
    expect(
      Buffer.from(String(form.get('ticket')).split('.')[0]!, 'base64url').toString(),
    ).not.toMatch(/PAY-|PRT_|private-/);
    form.set('reason', '  ' + reason + '  ');
    form.set('confirm', 'requeue');
    return form;
  }

  it('rechecks the signed cursor and leaves the final authorization decision to economic', async () => {
    response = newerPage;
    const next = paging(await render());
    response = { ...empty, items: [items[0]] };
    const form = await offeredForm(next);
    onRequeue = () =>
      Response.json({ code: 'INSUFFICIENT_ROLE', message: 'private-refusal' }, { status: 403 });
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'REFUSED', reason: 'ACCESS' });
    expect(requests.at(-3)?.url.searchParams.get('cursor')).toBe(newerPage.nextCursor);
    expect(requests.at(-2)?.url.pathname).toBe(detailPath(0));
    expect(requests.at(-1)?.url.pathname).toBe(REQUEUE);
  });

  it('replays the same key after a lost response and performs one requeue even across tabs', async () => {
    const form = await offeredForm();
    const tab = await offeredForm();
    expect(tab.get('submission')).toBe(form.get('submission'));
    const committed = new Map<string, typeof receipt>();
    const keys: string[] = [];
    onRequeue = (init) => {
      const key = new Headers(init.headers).get('idempotency-key')!;
      keys.push(key);
      const replay = committed.get(key);
      if (replay) return Response.json(replay);
      committed.set(key, receipt);
      throw new TypeError('response lost');
    };
    const lost = await submitRequeue(idle, form);
    expect(lost).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    // A lagging queue read still offers this escalation.
    expect(await submitRequeue(lost, tab)).toMatchObject({ kind: 'CONFIRMED' });
    expect(keys).toEqual([form.get('submission'), form.get('submission')]);
    expect(committed.size).toBe(1);
    response = empty;
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
    expect(keys).toHaveLength(2);
  });

  it('keeps a lost result unresolved when the task leaves the queue or the key changes', async () => {
    const form = await offeredForm();
    onRequeue = jest.fn(() => new Response(null, { status: 504 }));
    const lost = await submitRequeue(idle, form);
    expect(lost.kind).toBe('UNCONFIRMED');
    response = empty;
    expect(await submitRequeue(lost, form)).toEqual(lost);
    response = first;
    form.set('submission', 'another-key');
    expect(await submitRequeue(lost, form)).toEqual(lost);
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it('requires CSRF, explicit confirmation, an unambiguous bounded reason and the issued key', async () => {
    const form = await offeredForm();
    requests = [];
    for (const value of ['  آ  ', 'آ'.repeat(501)]) {
      form.set('reason', value);
      expect(await submitRequeue(idle, form)).toEqual({ kind: 'INVALID' });
    }
    form.set('reason', reason);
    form.append('reason', reason);
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'INVALID' });
    form.set('reason', reason);
    form.delete('confirm');
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'INVALID' });
    form.set('confirm', 'requeue');
    form.set('csrf', 'wrong');
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
    form.set('csrf', actor.csrfToken);
    form.set('submission', 'forged-key');
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
    expect(requests).toEqual([]);
  });

  it('rejects foreign tenants, actors, login changes, role loss and tampered tickets before any read', async () => {
    const form = await offeredForm();
    requests = [];
    for (actor of [
      session('ORG-B'),
      { ...session(), subject: 'USR-2' },
      { ...session(), csrfToken: 'new-login' },
    ]) {
      form.set('csrf', actor.csrfToken);
      expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
    }
    form.set('csrf', session().csrfToken);
    for (actor of [session('ORG-A', ['OPERATOR']), session('ORG-A', ['UNION_ADMIN', 'AUDITOR'])]) {
      expect(await submitRequeue(idle, form)).toEqual({ kind: 'REFUSED', reason: 'ACCESS' });
    }
    actor = session();
    form.set('ticket', form.get('ticket') + 'x');
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
    expect(requests).toEqual([]);
  });

  it('withholds the write on unknown or changed disclosure, replaced escalation or changed review history', async () => {
    const form = await offeredForm();
    disclosure = {};
    await render(selected(await render()));
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
    disclosure = { simulated: false };
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
    disclosure = { simulated: true };
    response = { ...empty, items: [{ ...items[0], escalatedAt: proposedAt }] };
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
    response = first;
    detailResponse = { ...detail(), resolutions: [], requeues: [requeue] };
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
    for (const proposal of [pending, rejected]) {
      detailResponse = { ...detail(), resolutions: [proposal] };
      expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
    }
  });

  it.each(['LEASED', 'PENDING_APPROVAL'])(
    'leaves a concurrent %s conflict to the owner without exposing its details',
    async (conflict) => {
      actor = session('ORG-A', ['SYSTEM_ADMIN']);
      const form = await offeredForm();
      onRequeue = jest.fn(() =>
        Response.json(
          { code: 'INVALID_STATE_TRANSITION', message: 'private-' + conflict },
          { status: 409 },
        ),
      );
      expect(await submitRequeue(idle, form)).toEqual({ kind: 'CONFLICT' });
      expect(onRequeue).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { id: items[1]!.id },
    { attempts: 1 },
    { lastOutcome: null },
    { resolution: 'private-resolution' },
  ])('never confirms a mismatched receipt %j', async (change) => {
    const form = await offeredForm();
    onRequeue = () => Response.json({ ...receipt, ...change });
    expect(await submitRequeue(idle, form)).toMatchObject({ kind: 'UNCONFIRMED' });
  });
});

describe('second resolver rejection', () => {
  const resolver = 'USR-SECOND';
  const idle = { kind: 'IDLE' } as const;
  const receipt = { ...rejected, decidedBy: resolver, decisionReason: rejectionReason };

  function asResolver(uid = resolver, organization = 'ORG-A', roles = ['UNION_ADMIN']): WebSession {
    return {
      ...session(organization, roles),
      accessToken: actingAccessToken(organization, roles, { rasta_uid: uid }),
    };
  }

  beforeEach(() => {
    actor = asResolver();
  });

  async function rejectionForm(filtered = true): Promise<FormData> {
    const all = await render();
    const params = selected(filtered ? await render(switchScope(all, true)) : all);
    const html = await render(params, true);
    expect(html).toContain('دلیل رد پیشنهاد');
    expect(html).toContain('وضعیت مسدودی تغییر نمی‌کند');
    expect(html).not.toMatch(/بازگرداندن به صف بررسی|value="approve"|USR-SECOND/);
    const form = decisionForm(html);
    expect(
      Buffer.from(String(form.get('ticket')).split('.')[0]!, 'base64url').toString(),
    ).not.toMatch(/PRT_|PRR_|private-|USR-SECOND|NOT_REACHED/);
    form.set('reason', '  ' + rejectionReason + '  ');
    form.set('confirm', 'reject');
    return form;
  }

  it('sends only a reason to reject the selected proposal and requires a matching decision', async () => {
    const form = await rejectionForm();
    onReject = jest.fn(() => Response.json(receipt));
    expect(await submitRejection(idle, form)).toEqual({ kind: 'CONFIRMED' });
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(requests.at(-3)?.url.searchParams.get('awaitingReview')).toBe('true');
    expect(requests.at(-2)?.url.pathname).toBe(detailPath(0));
    expect(requests.at(-1)?.url.pathname).toBe(REJECT);
  });

  it('withholds self-review and respects a service refusal even for a different platform ID', async () => {
    const form = await rejectionForm();
    actor = asResolver(pending.proposedBy);
    expect(await render(selected(await render()))).not.toContain('دلیل رد پیشنهاد');
    expect(await submitRejection(idle, form)).toEqual({ kind: 'STALE' });
    actor = asResolver();
    onReject = () =>
      Response.json({ code: 'INSUFFICIENT_ROLE', message: 'private-refusal' }, { status: 403 });
    expect(await submitRejection(idle, form)).toEqual({ kind: 'REFUSED', reason: 'ACCESS' });
  });

  it('denies a changed tenant, user, role, mode or signed target before any write', async () => {
    const form = await rejectionForm();
    for (actor of [asResolver(resolver, 'ORG-B'), asResolver('USR-OTHER')]) {
      expect(await submitRejection(idle, form)).toEqual({ kind: 'STALE' });
    }
    for (actor of [session(), asResolver(resolver, 'ORG-A', ['AUDITOR'])]) {
      expect(await submitRejection(idle, form)).toEqual({ kind: 'REFUSED', reason: 'ACCESS' });
    }
    actor = asResolver();
    for (disclosure of [{ simulated: false }, {}]) {
      expect(await render(selected(await render()))).not.toContain('دلیل رد پیشنهاد');
      expect(await submitRejection(idle, form)).toEqual({ kind: 'STALE' });
    }
    disclosure = { simulated: true };
    form.set('ticket', String(form.get('ticket')) + 'x');
    expect(await submitRejection(idle, form)).toEqual({ kind: 'STALE' });
  });

  it('requires CSRF, a single bounded reason and explicit consent scoped to rejection', async () => {
    const form = await rejectionForm();
    form.set('csrf', 'wrong');
    expect(await submitRejection(idle, form)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
    form.set('csrf', actor.csrfToken);
    for (const invalid of ['  آ  ', 'آ'.repeat(501)]) {
      form.set('reason', invalid);
      expect(await submitRejection(idle, form)).toEqual({ kind: 'INVALID' });
    }
    form.set('reason', rejectionReason);
    form.append('reason', rejectionReason);
    expect(await submitRejection(idle, form)).toEqual({ kind: 'INVALID' });
    form.set('reason', rejectionReason);
    form.set('confirm', 'requeue');
    expect(await submitRejection(idle, form)).toEqual({ kind: 'INVALID' });
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
  });

  it('refuses a stale queue selection, replacement proposal or changed evidence', async () => {
    const form = await rejectionForm();
    reviewResponse = empty;
    expect(await submitRejection(idle, form)).toEqual({ kind: 'STALE' });
    reviewResponse = first;
    for (const entry of [
      rejected,
      { ...pending, id: 'PRR_' + '2'.repeat(26) },
      { ...pending, evidenceReference: 'private-changed' },
    ]) {
      detailResponse = { ...detail(), resolutions: [entry] };
      expect(await submitRejection(idle, form)).toEqual({ kind: 'STALE' });
    }
  });

  it('reconciles one recorded rejection after a lost reply removed the pending item', async () => {
    const form = await rejectionForm();
    onReject = jest.fn(() => {
      reviewResponse = empty;
      detailResponse = { ...detail(), resolutions: [receipt] };
      throw new Error('lost reply');
    });
    const lost = await submitRejection(idle, form);
    expect(lost).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    form.set('reason', 'دلیل دیگر');
    expect(await submitRejection(lost, form)).toEqual(lost);
    form.set('reason', rejectionReason);
    expect(await submitRejection(lost, form)).toEqual({
      kind: 'CONFIRMED',
      submissionId: form.get('submission'),
    });
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(requests.at(-1)?.url.pathname).toBe(detailPath(0));
  });

  it('retries the same key across both queues while still pending', async () => {
    const form = await rejectionForm();
    const tab = await rejectionForm(false);
    const keys: (string | null)[] = [];
    onReject = (init) => {
      keys.push(new Headers(init.headers).get('idempotency-key'));
      return keys.length === 1 ? new Response(null, { status: 504 }) : Response.json(receipt);
    };
    const lost = await submitRejection(idle, form);
    expect(lost.kind).toBe('UNCONFIRMED');
    expect(await submitRejection(lost, tab)).toEqual({
      kind: 'CONFIRMED',
      submissionId: form.get('submission'),
    });
    expect(keys).toEqual([form.get('submission'), form.get('submission')]);
  });

  it.each([
    { status: 'APPROVED' },
    { decidedBy: pending.proposedBy },
    { decisionReason: 'private-other' },
    { decidedAt: null },
    { decidedAt: escalatedAt },
    { id: 'PRR_' + '2'.repeat(26) },
    { paymentIntentId: 'PAY-OTHER' },
    { providerOutcome: 'REFUNDED' },
    { fourEyes: false },
  ])('does not confirm inconsistent receipt %#', async (change) => {
    const form = await rejectionForm();
    onReject = () => Response.json({ ...receipt, ...change });
    expect(await submitRejection(idle, form)).toMatchObject({ kind: 'UNCONFIRMED' });
  });
});
