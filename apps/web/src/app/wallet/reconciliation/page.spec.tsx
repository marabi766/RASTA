/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { formatJalaliDateTime, formatMoney } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import { PAYMENT_PAGE_SIZE, paymentHistoryNavigation } from '@/server/payment-intents';
import { fetchRefundQueue } from '@/server/refund-reconciliation';
import type { WebSession } from '@/server/session';
import { signPayload } from '@/server/signed-payload';
import { useUnresolvedStore } from '@/server/unresolved-request';
import { memoryUnresolvedStore } from '@/server/unresolved-request-store';
import { actingAccessToken } from '@/test/session-token';
import TransactionPage from '../../transactions/[id]/page';
import WalletPage from '../page';
import { WalletScreen } from '../WalletScreen';
import { refreshRequeueStatus, submitProposal, submitRejection, submitRequeue } from './actions';
import ReconciliationPage from './page';
import { walletQueueOrigin } from './wallet-origin';

jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: async () => 'NO_SESSION',
}));
jest.mock('../WalletScreen', () => ({ WalletScreen: jest.fn(() => null) }));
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
const earlier = {
  ...rejected,
  id: 'PRR_' + '4'.repeat(26),
  proposedAt: '2026-10-10T08:00:00.000Z',
  decidedAt: '2026-10-10T08:15:00.000Z',
  providerOutcome: 'REFUNDED',
};
const earlierHeading = 'پیشنهادهای ردشده در ارجاع‌های قبلی';
const pendingWithHistory = {
  ...detail(),
  requeues: [requeue],
  resolutions: [
    { ...pending, id: 'PRR_' + '2'.repeat(26), proposedAt: '2026-10-10T10:30:00.000Z' },
    { ...rejected, providerOutcome: 'DECLINED' },
    earlier,
  ],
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
const evidenceReads = new Map<string, unknown>();
const walletPath = '/v1/wallets/me';
const originalProfile = process.env.RASTA_PROVINCE_PROFILE;
let actor: WebSession;
let requests: { url: URL; init: RequestInit; session: WebSession }[];
let proposalEscalation: string;
let response: unknown;
let reviewResponse: unknown;
let onQueue: ((url: URL) => Response) | undefined;
let status: number;
let disclosure: unknown;
let detailResponse: unknown;
let detailStatus: number;
const REQUEUE = detailPath(0) + '/requeue';
const REQUEUE_RECEIPT = REQUEUE + '/receipt';
const PROPOSE = detailPath(0) + '/resolutions';
const observation = {
  providerOutcome: pending.providerOutcome,
  evidenceReference: pending.evidenceReference,
  reason: pending.reason,
};
let onPropose: ((init: RequestInit) => Response) | undefined;
const REJECT = detailPath(0) + '/resolutions/' + pending.id + '/reject';
const rejectionReason = 'مدرک ارائه‌شده\nبرای تصمیم کافی نیست';
let onReject: ((init: RequestInit) => Response) | undefined;
let onReceipt: (() => Response) | undefined;
const reason = 'بررسی دوباره پس از رفع اختلال';
let onRequeue: ((init: RequestInit) => Response) | undefined;

beforeEach(() => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
  actor = session();
  requests = [];
  evidenceReads.clear();
  proposalEscalation = escalatedAt;
  response = first;
  reviewResponse = first;
  onQueue = undefined;
  status = 200;
  disclosure = { simulated: true };
  detailResponse = detail();
  detailStatus = 200;
  onRequeue = undefined;
  onReject = undefined;
  onPropose = undefined;
  onReceipt = undefined;
  jest.mocked(currentSession).mockImplementation(async () => actor);
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ url, init, session: actor });
    if (url.pathname === PROPOSE && onPropose) return onPropose(init);
    if (url.pathname === REJECT && onReject) return onReject(init);
    if ([PROPOSE + '/receipt', REJECT + '/receipt'].includes(url.pathname) && onReceipt)
      return onReceipt();
    if (url.pathname === REQUEUE_RECEIPT)
      return onReceipt?.() ?? new Response(null, { status: 404 });
    if (url.pathname === REQUEUE && onRequeue) return onRequeue(init);
    if (url.pathname === DISCLOSURE)
      return disclosure instanceof Response ? disclosure.clone() : Response.json(disclosure);
    if (evidenceReads.has(url.pathname)) {
      const evidence = evidenceReads.get(url.pathname);
      return evidence instanceof Response ? evidence : Response.json(evidence);
    }
    if (url.pathname !== QUEUE) return Response.json(detailResponse, { status: detailStatus });
    if (onQueue) return onQueue(url);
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
    const lookup = url.pathname.endsWith('/receipt');
    const command = lookup ? url.pathname.slice(0, -'/receipt'.length) : url.pathname;
    if (lookup) {
      if (command !== REQUEUE) expect(onReceipt).toBeDefined();
      expect([PROPOSE, REJECT, REQUEUE]).toContain(command);
      const original = requests.find((r) => r.url.pathname === command);
      // An in-progress state can be resumed without a write in this tab.
      if (original || command !== REQUEUE) {
        expect(init.body).toBe(original?.init.body);
        expect(new Headers(init.headers).get('idempotency-key')).toBe(
          new Headers(original?.init.headers).get('idempotency-key'),
        );
      }
    }
    const write =
      (command === PROPOSE && onPropose !== undefined) ||
      (command === REQUEUE && (lookup || onRequeue !== undefined)) ||
      (command === REJECT && onReject !== undefined);
    if (!write)
      expect([QUEUE, DISCLOSURE, detailPath(0), detailPath(1), ...evidenceReads.keys()]).toContain(
        url.pathname,
      );
    if (url.pathname === walletPath) expect(url.search).toBe('?currency=IRR');
    else if (url.pathname !== QUEUE) expect(url.search).toBe('');
    expect(init.method).toBe(write ? 'POST' : 'GET');
    expect(init.cache).toBe('no-store');
    if (write)
      expect(JSON.parse(String(init.body))).toEqual(
        command === PROPOSE
          ? {
              ...observation,
              expectedTaskId: items[0]!.id,
              expectedEscalatedAt: proposalEscalation,
            }
          : command === REJECT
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

// Check the sealed bytes separately so random ciphertext cannot be mistaken
// for short private ID prefixes in rendered text or link parameters.
function withoutSealedContext(html: string): string {
  return html.replace(
    /(walletOrigin=|name="walletOrigin" value="|refundSelection=q1(?:~|%7E))([\w-]+)(?=[&#"])/g,
    (_match, field: string, token: string): string => {
      const bytes = Buffer.from(token, 'base64url');
      expect(bytes.toString('base64url')).toBe(token);
      expect(bytes.toString()).not.toMatch(
        /paymentId|paymentTrail|PAY-A-|TXN-A|amountMinor|private-|csrfToken/,
      );
      return field;
    },
  );
}

async function render(
  params: Record<string, string | string[]> = {},
  writable = false,
): Promise<string> {
  const shell = await ReconciliationPage({ searchParams: Promise.resolve(params) });
  // Exclude the shared top bar's sign-out form.
  const html = renderToStaticMarkup(shell.props.children);
  if (!writable) expect(html).not.toMatch(/method="post"|formAction=|name="ticket"/i);
  // A signature can contain a short ID prefix by chance. Check complete IDs
  // everywhere and inspect the readable selection payload for private fields.
  expect(html).not.toContain(pending.id);
  expect(html).not.toContain(requeue.id);
  const readable = withoutSealedContext(html).replace(
    /([?&]|&amp;)selection=([\w-]+)\.[\w-]{43}(?=[&#"])/g,
    (_token, separator: string, body: string): string => {
      const payload = Buffer.from(body, 'base64url').toString();
      expect(payload).not.toMatch(/PAY-|PRT_/);
      return separator + 'selection=' + payload;
    },
  );
  // Only static select choices may contain wire codes. History uses localized claims.
  expect(readable.replace(/<option value="(?:NOT_REACHED|REFUNDED|DECLINED)"/g, '')).not.toMatch(
    /private-|PRR_|PRQ_|NOT_REACHED|REFUNDED|DECLINED/i,
  );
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

function getFormFields(
  html: string,
  label: string,
  action = '/wallet/reconciliation',
): Record<string, string> {
  const form = html.match(/<form\b[^>]*>.*?<\/form>/gs)?.find((entry) => entry.includes(label));
  if (!form) throw new Error('Missing form: ' + label);
  expect(form).toContain('method="get"');
  expect(form).toContain(`action="${action}"`);
  expect(form).toContain('type="submit"');
  const params = Object.fromEntries(
    Array.from(
      form.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]+)"/g),
      (match) => [match[1]!, match[2]!] as const,
    ),
  );
  expect(params.ctx).toBe(pageContext(actor));
  return params;
}

function formParams(html: string, label: string): { ctx: string; awaitingReview?: string } {
  const params = getFormFields(html, label);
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

it('gives each queue row a distinct signed selection without exposing task IDs to the table', async () => {
  const result = await fetchRefundQueue(actor, { kind: 'valid', params: {} });
  if (result.kind !== 'OK') throw new Error('Expected the refund queue');
  expect(new Set(result.items.map((row) => row.selection)).size).toBe(items.length);
  const rows = JSON.stringify(result.items);
  expect(items.some(({ id }) => rows.includes(id))).toBe(false);
});

it.each([
  { format: 'current', queue: first },
  { format: 'legacy', queue: newerPage },
])('keeps the $format task boundary out of the readable cursor payload', async ({ queue }) => {
  response = queue;
  const next = paging(await render());
  const body = Buffer.from(next.cursor.split('.')[0]!, 'base64url').toString('utf8');
  expect(body.includes(queue.items.at(-1)!.id)).toBe(false);
  response = empty;
  await render(next);
  // An empty continuation restarts the queue once at the first page.
  const boundaries = requests
    .filter(({ url }) => url.pathname === QUEUE)
    .map(({ url }) => url.searchParams.get('cursor'));
  expect(boundaries).toEqual([null, queue.nextCursor, null]);
});

it('rejects signed plaintext and unreadable task boundaries before reading the queue', async () => {
  const purpose = 'wallet-refund-escalations';
  const ttlSeconds = 15 * 60;
  for (const payload of [{ cursor: first.nextCursor }, { target: first.nextCursor }]) {
    const cursor = signPayload(actor, purpose, payload, ttlSeconds);
    const html = await render({ ctx: pageContext(actor), cursor });
    expect(html).toContain('دیگر معتبر نیست');
    expect(html.includes(cursor)).toBe(false);
  }
  expect(requests).toHaveLength(0);
});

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
  detailResponse = pendingWithHistory;
  const open = await render(params);
  expect(open).toContain('پیشنهاد در انتظار تأیید برای پرداخت');
  expect(open).toContain('طبق ادعای پیشنهاددهنده، درخواست بازپرداخت به ارائه‌دهنده نرسیده است');
  expect(open).not.toContain('ارائه‌دهنده درخواست بازپرداخت را رد کرده است');
  expect(open).toContain(formatJalaliDateTime(requeue.createdAt));
  expect(open).not.toContain('پیشنهاد رد شده');
  expect(open).not.toContain(earlierHeading);
  expect(open).not.toContain(formatJalaliDateTime(earlier.decidedAt));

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

const refundPage = {
  ...newerPage,
  items: newerPage.items.map((item) => ({ ...item, kind: 'REFUND' })),
};
const refundOnly = { ...empty, items: [items[0]] };

function follow(html: string, label: string, target: string): Record<string, string> {
  const link = html.match(/<a\b[^>]*>.*?<\/a>/gs)?.find((anchor) => anchor.includes(label));
  const href = link?.match(/href="([^"]+)"/)?.[1];
  if (!href) throw new Error('Missing link: ' + label);
  expect(withoutSealedContext(href)).not.toMatch(/PAY-|PRT_|PRR_|PRQ_|private-|ticket|paymentId/);
  const url = new URL(href.replaceAll('&amp;', '&'), 'http://portal.test');
  expect(url.pathname + url.hash).toBe(target);
  return Object.fromEntries(url.searchParams);
}

const middle = {
  ...refundPage,
  items: refundPage.items.map((row, i) => ({
    ...row,
    id: 'PRT_PAY-MID-' + i,
    paymentIntentId: 'PAY-MID-' + i,
  })),
  nextCursor: 'PRT_PAY-MID-9',
};

async function traverse(walletOrigin?: string) {
  const filters = {
    ctx: pageContext(actor),
    kind: 'REFUND',
    awaitingReview: 'true',
    ...(walletOrigin ? { walletOrigin } : {}),
  };
  reviewResponse = refundPage;
  const start = await render(filters);
  expect(start).not.toContain('صفحهٔ قبل');
  const second = paging(start);
  reviewResponse = middle;
  const third = paging(await render(second));
  reviewResponse = refundOnly;
  return { filters, second, third };
}

describe('scoped previous refund pages', () => {
  const path = '/wallet/reconciliation';
  it('walks three pages, returns from a case and steps back using only scoped GETs', async () => {
    const { filters, second, third } = await traverse();
    const last = await render(third);
    expect(last).toContain('PAY-A-0');
    expect(getFormFields(last, 'تازه‌سازی از ابتدای صف')).toEqual(filters);
    expect(getFormFields(last, 'فیلتر نوع بازپرداخت')).toEqual({
      ctx: filters.ctx,
      awaitingReview: 'true',
    });
    expect(getFormFields(last, 'فیلتر صف بازپرداخت‌ها')).toEqual({
      ctx: filters.ctx,
      kind: 'REFUND',
    });
    const opened = await render(selected(last), true);
    const resume = follow(opened, 'ادامهٔ رسیدگی در زبانهٔ جدید', path);
    expect(resume).toEqual(third);
    const back = follow(await render(resume), 'صفحهٔ قبل', path);
    expect(back).toEqual(second);
    reviewResponse = middle;
    const earlier = await render(back);
    expect(earlier).toContain('PAY-MID-0');
    expect(requests.at(-2)?.url.search).toBe(
      '?limit=10&awaitingReview=true&kind=REFUND&cursor=' + refundPage.nextCursor,
    );
    const firstPage = follow(earlier, 'صفحهٔ قبل', path);
    expect(firstPage).toEqual(filters);
    reviewResponse = refundPage;
    expect(await render(firstPage)).toContain('PAY-FIRST-0');
    expect(requests.every(({ init }) => init.method === 'GET')).toBe(true);
  });

  it('rejects altered filters, substituted boundaries and expired previous cursors before reads', async () => {
    const { second, third } = await traverse();
    const back = follow(await render(third), 'صفحهٔ قبل', path);
    const count = requests.length;
    const changes: Record<string, string>[] = [
      { kind: 'UNCREDITED_REFUND' },
      { awaitingReview: 'false' },
      { cursor: second.cursor },
      { queueTrail: 'bad' },
    ];
    for (const change of changes) {
      const stale = await render({ ...third, ...change });
      expect(stale).toContain('دیگر معتبر نیست');
      expect(stale).not.toContain('صفحهٔ قبل');
    }
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
    try {
      expect(await render(back)).toContain('دیگر معتبر نیست');
    } finally {
      now.mockRestore();
    }
    expect(requests).toHaveLength(count);
  });

  it('withholds previous links and case data after denial or an organization switch', async () => {
    const { third } = await traverse();
    status = 403;
    const denied = await render(third);
    expect(denied).toContain('دسترسی ندارید');
    expect(denied).not.toMatch(/صفحهٔ قبل|queueTrail|PAY-|<form/);
    const count = requests.length;
    actor = session('ORG-B');
    expect(await render({ ...third, ctx: pageContext(actor) })).toContain('دیگر معتبر نیست');
    actor = session('ORG-A', ['OPERATOR']);
    expect(await render(third)).toContain('دسترسی ندارید');
    expect(requests).toHaveLength(count);
    expect(requests.every(({ init }) => init.method === 'GET')).toBe(true);
  });
});

async function offPageReview(): Promise<Record<string, string>> {
  reviewResponse = refundPage;
  const next = paging(
    await render({ ctx: pageContext(actor), awaitingReview: 'true', kind: 'REFUND' }),
  );
  reviewResponse = refundOnly;
  return selected(await render(next));
}

it('ends recovery at the empty first page without narrowing all statuses to pending reviews', async () => {
  const filters = { ctx: pageContext(actor), kind: 'REFUND' };
  response = refundPage;
  const later = paging(await render(filters));
  response = refundOnly;
  const html = await render(selected(await render(later)), true);
  const continuation = follow(html, 'ادامهٔ رسیدگی در زبانهٔ جدید', '/wallet/reconciliation');
  expect(continuation).toEqual({ ...filters, cursor: later.cursor });
  response = empty;
  const count = requests.length;
  const resumed = await render(continuation);
  expect(resumed).toContain('در این صفحه موردی برای رسیدگی وجود ندارد');
  expect(resumed).not.toMatch(/name="cursor"|name="selection"|دلیل رد پیشنهاد/);
  expect(formParams(resumed, 'تازه‌سازی از ابتدای صف')).toEqual(filters);
  expect(requests.slice(count).map(({ url }) => url.pathname + url.search)).toEqual([
    QUEUE + '?limit=10&kind=REFUND&cursor=' + refundPage.nextCursor,
    QUEUE + '?limit=10&kind=REFUND',
    DISCLOSURE,
  ]);
});

describe('proposal history from a pending refund', () => {
  const path = '/wallet/reconciliation#refund-detail';
  const openLabel = 'مشاهدهٔ همهٔ پیشنهادها';
  const backLabel = 'بازگشت به پیشنهاد در انتظار تأیید';
  const retryLabel = 'تلاش دوباره برای دریافت سابقهٔ پیشنهادها';
  const noPriorProposals = 'برای این مورد پیشنهاد قبلی ثبت نشده است.';

  beforeEach(() => {
    actor = asResolver();
    response = refundPage; // The selected payment is absent from the first unfiltered page.
    detailResponse = pendingWithHistory;
  });

  async function historyLink(): Promise<Record<string, string>> {
    return follow(await render(await offPageReview(), true), openLabel, path);
  }

  it('opens both rounds on the same filtered page and returns to the same pending decision', async () => {
    const origin = await offPageReview();
    const current = await render(origin, true);
    const submission = decisionForm(current).get('submission');
    const target = follow(current, openLabel, path);
    expect(target).toEqual({ ...origin, history: 'all' });
    const count = requests.length;
    const history = await render(target, true);
    expect(requests.slice(count).map(({ url }) => url.pathname + url.search)).toEqual([
      QUEUE + '?limit=10&awaitingReview=true&kind=REFUND&cursor=' + refundPage.nextCursor,
      detailPath(0),
      DISCLOSURE,
    ]);
    expect(history).toContain('سابقهٔ پیشنهادها برای پرداخت');
    expect(history).toContain('PAY-A-0');
    expect(history).toContain('به معنی تأیید تسویه نیست');
    expect(history).toContain('ارائه‌دهنده درخواست بازپرداخت را رد کرده است');
    expect(history).toContain(earlierHeading);
    expect(history).not.toContain(noPriorProposals);
    expect(detailTimes(history)).toEqual([
      pendingWithHistory.resolutions[0]!.proposedAt,
      proposedAt,
      decidedAt,
      earlier.decidedAt,
      requeue.createdAt,
    ]);
    expect(history).toContain('دلیل رد پیشنهاد');
    expect(history).not.toMatch(/بازگرداندن به صف بررسی|value="approve"|PAY-FIRST|USR-SECOND/);
    expect(decisionForm(history).getAll('submission')).toEqual([submission]);
    const back = follow(history, backLabel, path);
    expect(back).toEqual(origin);
    const restored = await render(back, true);
    expect(restored).toContain('پیشنهاد در انتظار تأیید برای پرداخت');
    expect(restored).not.toContain('پیشنهاد رد شده');
    expect(restored).not.toContain(earlierHeading);
    expect(detailTimes(restored)).toEqual([
      pendingWithHistory.resolutions[0]!.proposedAt,
      requeue.createdAt,
    ]);
    expect(decisionForm(restored).getAll('submission')).toEqual([submission]);
    expect(follow(restored, openLabel, path)).toEqual(target);
  });

  it('distinguishes a first proposal from a failed history read without allowing self-review', async () => {
    actor = asResolver(pending.proposedBy);
    detailResponse = detail();
    const origin = await offPageReview();
    const current = await render(origin);
    expect(current).not.toContain(noPriorProposals);
    const history = await render(follow(current, openLabel, path));
    expect(history).toContain(noPriorProposals);
    expect(detailTimes(history)).toEqual([proposedAt]);
    expect(history).not.toMatch(/دلیل رد پیشنهاد|بازگرداندن به صف بررسی|تلاش دوباره/);
    expect(follow(history, backLabel, path)).toEqual(origin);
  });

  it('can retry unavailable history or return to the same queue without the failing detail read', async () => {
    const target = await historyLink();
    detailStatus = 503;
    const failed = await render({
      ...target,
      paymentIntentId: 'private-id',
      ticket: 'private-ticket',
    });
    expect(failed).toContain('دریافت سابقهٔ پیشنهادها ممکن نشد');
    expect(failed).not.toMatch(/PAY-|طبق ادعای پیشنهاددهنده|حالت نمایشی/);
    const retry = getFormFields(failed, retryLabel);
    expect(retry).toEqual(target);
    const back = follow(failed, 'بازگشت به صف در انتظار تأیید', '/wallet/reconciliation');
    expect(back).toEqual({
      ctx: target.ctx,
      cursor: target.cursor,
      kind: 'REFUND',
      awaitingReview: 'true',
    });
    const count = requests.length;
    expect(await render(back)).toContain('PAY-A-0');
    expect(requests.slice(count).map(({ url }) => url.pathname)).toEqual([QUEUE, DISCLOSURE]);
    detailStatus = 200;
    expect(await render(retry, true)).toContain(earlierHeading);
  });

  it.each([401, 403])(
    'withholds history, actions and retry after detail access returns %i',
    async (code) => {
      const target = await historyLink();
      detailStatus = code;
      const denied = await render(target);
      expect(denied).toContain('دسترسی ندارید');
      expect(denied).not.toMatch(
        /PAY-|طبق ادعای پیشنهاددهنده|تلاش دوباره|selection=|name="selection"/,
      );
      expect(denied).not.toContain(backLabel);
      expect(requests.at(-1)?.url.pathname).toBe(detailPath(0));
    },
  );

  it('rechecks the pending case before acting on an open history after access is revoked', async () => {
    const form = decisionForm(await render(await historyLink(), true));
    form.set('reason', rejectionReason);
    form.set('confirm', 'reject');
    const count = requests.length;
    detailStatus = 403;
    expect(await submitRejection({ kind: 'IDLE' }, form)).toEqual({
      kind: 'REFUSED',
      reason: 'ACCESS',
    });
    expect(requests.slice(count).map(({ url }) => url.pathname + url.search)).toEqual([
      DISCLOSURE,
      QUEUE + '?limit=10&awaitingReview=true&kind=REFUND&cursor=' + refundPage.nextCursor,
      detailPath(0),
    ]);
  });

  it('keeps history read-only when the payment disclosure becomes unavailable', async () => {
    const target = await historyLink();
    disclosure = {};
    const history = await render(target);
    expect(history).toContain(earlierHeading);
    expect(history).toContain('وضعیت شبیه‌سازی پرداخت مشخص نیست');
    expect(history).not.toMatch(/مشاهدهٔ پرداخت در کیف پول|دلیل رد پیشنهاد|حالت نمایشی/);
    expect(follow(history, backLabel, path)).not.toHaveProperty('history');
  });

  it('withholds the whole case if an earlier decision belongs to another payment', async () => {
    const target = await historyLink();
    detailResponse = {
      ...pendingWithHistory,
      resolutions: [pending, { ...earlier, paymentIntentId: 'PAY-B' }],
    };
    const history = await render(target);
    expect(history).toContain('CONTRACT_MISMATCH');
    expect(history).not.toMatch(/PAY-|طبق ادعای پیشنهاددهنده|مشاهدهٔ پرداخت در کیف پول/);
    expect(
      follow(history, 'بازگشت به صف در انتظار تأیید', '/wallet/reconciliation'),
    ).not.toHaveProperty('selection');
  });

  it('rejects invalid history links, cross-tenant reuse and role loss before reading', async () => {
    const target = await historyLink();
    const count = requests.length;
    const invalidLinks: Record<string, string | string[]>[] = [
      { ctx: pageContext(actor), awaitingReview: 'true', history: 'all' },
      { ...target, history: ['all', 'all'] },
      { ...target, history: 'other' },
      { ...target, awaitingReview: 'false' },
      { ...target, cursor: 'other' },
      { ...target, kind: 'UNCREDITED_REFUND' },
    ];
    for (const params of invalidLinks) {
      expect(await render(params)).toContain('دیگر معتبر نیست');
    }
    actor = asResolver('USR-SECOND', 'ORG-B');
    expect(await render({ ...target, ctx: pageContext(actor) })).toContain('دیگر معتبر نیست');
    actor = session('ORG-A', ['OPERATOR']);
    expect(await render(target)).toContain('دسترسی ندارید');
    expect(requests).toHaveLength(count);
  });

  it('requires both fresh queue membership and a still-pending decision', async () => {
    const target = await historyLink();
    detailResponse = { ...detail(), resolutions: [rejected, earlier], requeues: [requeue] };
    const stale = await render(target);
    expect(stale).toContain('دیگر معتبر نیست');
    expect(stale).not.toMatch(/PAY-|طبق ادعای پیشنهاددهنده/);
    reviewResponse = empty;
    const count = requests.length;
    expect(await render(target)).toContain('دیگر معتبر نیست');
    expect(requests.slice(count).map(({ url }) => url.pathname)).toEqual([QUEUE]);
  });
});

const postedPayment = {
  id: items[0]!.paymentIntentId,
  walletId: 'WLT-A',
  organizationId: 'ORG-A',
  amountMinor: '9007199254740993',
  currency: 'IRR',
  createdAt: escalatedAt,
  capturedAt: escalatedAt,
  transactionId: 'TXN-A',
  creditJournal: 'POSTED',
  simulated: true,
  provider: 'mock',
  providerReference: 'private-reference',
  status: 'REFUNDED',
  failureReason: null,
  refundedAt: proposedAt,
  refundJournal: 'POSTED',
  refundJournalPostedAt: '2026-10-10T09:59:41.000Z',
};
const paymentPath = '/v1/payment-intents/' + postedPayment.id;
const creditPath = '/v1/transactions/' + postedPayment.transactionId;

function walletFor(organizationId: string | null) {
  return {
    id: 'WLT-A',
    organizationId,
    currency: 'IRR',
    status: 'ACTIVE',
    ledgerBalanceMinor: '0',
    pendingBalanceMinor: '0',
    availableBalanceMinor: '0',
    createdAt: escalatedAt,
    updatedAt: escalatedAt,
  };
}

function originalCredit(payment: typeof postedPayment) {
  return {
    id: payment.transactionId,
    organizationId: payment.organizationId,
    counterpartyOrganizationId: null,
    transactionType: 'WALLET_TOP_UP',
    businessLine: null,
    status: 'SETTLED',
    grossAmountMinor: payment.amountMinor,
    commissionAmountMinor: '0',
    netAmountMinor: payment.amountMinor,
    currency: payment.currency,
    occurredAt: payment.capturedAt,
    sourceType: 'PAYMENT_INTENT',
    sourceReference: payment.id,
    disputedAt: null,
    disputeReason: null,
    disputeResolvedAt: null,
    disputeResolution: null,
    disputeId: null,
    resolvedDisputeId: null,
    settledAt: payment.capturedAt,
    failureReason: null,
    createdAt: payment.createdAt,
    settlement: null,
    createdBy: 'private-actor',
  };
}

describe('payment from a reconciliation case', () => {
  const payment = postedPayment;
  const recheckCredit = 'بررسی دوبارهٔ ثبت در دفتر کل';
  const recheckRefund = 'بررسی دوبارهٔ ثبت سند برگشت در دفتر کل';
  let walletReads: typeof requests;
  let walletId: string;
  let walletResponse: () => Response;
  let paymentRows: unknown[];
  let historyResponse: () => Response;
  let paymentResponse: () => Response;
  let creditResponse: () => Response;
  let transactionResponse: (url: URL) => Response;
  let simulated: boolean;

  beforeEach(() => {
    useUnresolvedStore(memoryUnresolvedStore());
    walletReads = [];
    walletId = 'WLT-A';
    walletResponse = () => Response.json({ ...walletFor(actor.organizationId), id: walletId });
    paymentRows = [];
    historyResponse = () => Response.json({ items: paymentRows });
    paymentResponse = () => Response.json(payment);
    creditResponse = () => Response.json({}, { status: 403 });
    transactionResponse = () => Response.json(empty);
    simulated = true;
    const queueFetch = globalThis.fetch;
    globalThis.fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      if ([QUEUE, DISCLOSURE, detailPath(0), REQUEUE, REQUEUE_RECEIPT].includes(url.pathname))
        return queueFetch(input, init);
      walletReads.push({ url, init, session: actor });
      switch (url.pathname) {
        case '/v1/wallets/me':
          return walletResponse();
        case '/v1/wallets/provider':
          return Response.json({ provider: 'mock', simulated });
        case '/v1/payment-intents':
          return historyResponse();
        case '/v1/transactions':
          return transactionResponse(url);
        case paymentPath:
          return paymentResponse();
        case creditPath:
          return creditResponse();
        default:
          return Response.json(empty);
      }
    };
  });

  afterEach(() => {
    useUnresolvedStore();
    for (const { init, session } of walletReads) {
      expect(init.method).toBe('GET');
      expect(init.body).toBeUndefined();
      expect(init.cache).toBe('no-store');
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
    }
  });

  async function openCase(): Promise<{
    origin: Record<string, string>;
    target: Record<string, string>;
  }> {
    const origin = await offPageReview();
    const target = follow(
      await render(origin, true),
      'مشاهدهٔ پرداخت در کیف پول',
      '/wallet#payment-history',
    );
    return { origin, target };
  }

  async function wallet(params: Record<string, string | string[]>): Promise<string> {
    const shell = await WalletPage({ searchParams: Promise.resolve(params) });
    return renderToStaticMarkup(shell.props.children);
  }

  describe('read-only refund case from payment history', () => {
    const capturedAt = '2026-10-10T06:00:00.000Z';
    const refunded = { ...payment, createdAt: capturedAt, capturedAt };
    const unposted = { ...refunded, refundJournal: 'UNVERIFIED', refundJournalPostedAt: null };
    const refund = {
      ...refunded,
      status: 'CAPTURED',
      failureReason: 'REFUND_UNKNOWN',
      refundedAt: null,
      refundJournal: 'UNVERIFIED',
      refundJournalPostedAt: null,
    };
    const active = { ...detail(), failureReason: refund.failureReason };
    const waiting = {
      ...active,
      task: { ...active.task, status: 'PENDING', escalatedAt: null },
      resolutions: [],
    };
    const done = {
      ...active,
      failureReason: null,
      task: {
        ...active.task,
        status: 'DONE',
        resolution: 'REFUNDED',
        resolvedBy: 'private-resolver',
        doneAt: decidedAt,
      },
      resolutions: [],
    };
    const label = 'مشاهدهٔ پروندهٔ بازپرداخت';
    const reselectLabel = 'انتخاب دوبارهٔ پرداخت از سوابق';
    const refreshLabel = 'به‌روزرسانی وضعیت پرونده';
    const refreshPayment = 'به‌روزرسانی وضعیت پرداخت';
    const retryPayment = 'تلاش دوباره برای دریافت وضعیت پرداخت';
    const ownerPaths = [walletPath, paymentPath, creditPath];
    const retryLabel = 'تلاش دوباره برای دریافت وضعیت پرونده';
    const disclosureRetryLabel = 'بررسی دوبارهٔ وضعیت شبیه‌سازی پرداخت';
    const readOnly = 'این پرونده فقط برای مشاهده است.';
    const stale = 'دیگر معتبر نیست';
    const missing = 'برای این پرداخت پیدا نشد';
    const malformed = 'دریافت پروندهٔ بازپرداخت ممکن نشد';

    beforeEach(() => {
      paymentRows = [refund];
      response = newerPage;
      detailResponse = active;
    });

    function useUnpostedRefund(): void {
      paymentResponse = () => Response.json(unposted);
      creditResponse = () => Response.json(originalCredit(refunded));
    }

    async function fromWallet(): Promise<Record<string, string>> {
      return follow(await wallet({}), label, '/wallet/reconciliation#refund-detail');
    }

    function afterCaseExpiry(target: Record<string, string>): number {
      const body = Buffer.from(target.refundCase!.split('.')[0]!, 'base64url').toString('utf8');
      const { exp } = JSON.parse(body) as { exp: number };
      return exp * 1000 + 1;
    }

    describe('review the exact escalation from a wallet credit', () => {
      const reviewLabel = 'بررسی بازگرداندن همین پرونده به صف';
      const eligible = { ...active, resolutions: [] };
      const idle = { kind: 'IDLE' } as const;
      const record = {
        ...requeue,
        requestedBy: 'USR-SECOND',
        reason,
        createdAt: '2026-10-10T09:30:00.000Z',
      };
      const completed = { ...done, requeues: [record] };

      beforeEach(() => {
        actor = asResolver();
        detailResponse = eligible;
        paymentResponse = () => Response.json(refund);
        creditResponse = () => Response.json(originalCredit(refunded));
        onRequeue = jest.fn(() => new Response(null, { status: 504 }));
      });

      async function reviewLink(): Promise<Record<string, string>> {
        const html = await render(await fromWallet());
        expect(html).toContain(readOnly);
        return follow(html, reviewLabel, '/wallet/reconciliation#refund-detail');
      }

      async function reviewedForm(): Promise<FormData> {
        const html = await render(await reviewLink(), true);
        expect(html).toContain('واریز اولیهٔ این پرداخت');
        expect(html).not.toContain(refund.transactionId);
        expect(walletReads.slice(-3).map(({ url }) => url.pathname)).toEqual(ownerPaths);
        const form = decisionForm(html);
        expect(form.getAll('ticket')).toHaveLength(1);
        const payload = Buffer.from(String(form.get('ticket')).split('.')[0]!, 'base64url');
        expect(payload.toString()).not.toMatch(/TXN-A|PAY-A-|PRT_|9007199254740993|private-/);
        form.set('reason', reason);
        form.set('confirm', 'requeue');
        return form;
      }

      it('keeps one submission for the same escalation in the wallet and queue', async () => {
        const walletForm = await reviewedForm();
        response = refundOnly;
        const queueForm = decisionForm(await render(selected(await render()), true));
        expect(queueForm.getAll('submission')).toContain(walletForm.get('submission'));
        expect(onRequeue).not.toHaveBeenCalled();
      });

      it('keeps a shared credit or a missing simulation disclosure read-only', async () => {
        paymentRows = [{ ...refund, id: 'PAY-OTHER', failureReason: null }, refund];
        expect(await render(await fromWallet())).not.toContain(reviewLabel);
        paymentRows = [refund];
        const link = await reviewLink();
        for (disclosure of [{ simulated: false }, {}]) {
          expect(await render(await fromWallet())).not.toContain(reviewLabel);
          expect(await render(link)).toContain(stale);
        }
        expect(onRequeue).not.toHaveBeenCalled();
      });

      it('treats a queued second confirmation as a read and distinguishes closure from a posted refund', async () => {
        const form = await reviewedForm();
        const lost = await submitRequeue(idle, form);
        expect(lost.kind).toBe('UNCONFIRMED');
        detailResponse = {
          ...completed,
          task: { ...completed.task, resolution: 'REFUND_DECLINED' },
        };
        paymentResponse = () =>
          Response.json({ ...refund, failureReason: null, refundJournal: null });
        const recovered = await submitRequeue(lost, form);
        if (recovered.kind !== 'REQUEUE_RECORDED') throw new Error('missing status ticket');
        expect(requests.filter(({ url }) => url.pathname === REQUEUE_RECEIPT)).toHaveLength(1);
        const check = statusForm(recovered.statusTicket);
        expect(await refreshRequeueStatus(check)).toEqual({
          kind: 'CLOSED',
          doneAt: decidedAt,
          progress: 'CAPTURED',
        });
        creditResponse = () =>
          Response.json({ ...originalCredit(refunded), organizationId: 'ORG-B' });
        expect(await refreshRequeueStatus(check)).toEqual({ kind: 'UNAVAILABLE' });
        walletResponse = () => new Response(null, { status: 403 });
        expect(await refreshRequeueStatus(check)).toEqual({ kind: 'UNAVAILABLE' });
        expect(await submitRequeue(recovered, form)).toEqual({ kind: 'STALE' });
        expect(onRequeue).toHaveBeenCalledTimes(1);
      });

      it('recovers a completed refund after a lost reply using only authenticated reads', async () => {
        const form = await reviewedForm();
        const lost = await submitRequeue(idle, form);
        expect(lost).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
        form.delete('confirm');
        form.set('checkRequeue', '1');
        const unresolved = { ...lost, checked: true };
        expect(await submitRequeue(lost, form)).toEqual(unresolved);
        detailResponse = { ...completed, requeues: [{ ...record, requestedBy: 'USR-OTHER' }] };
        expect(await submitRequeue(lost, form)).toEqual(unresolved);
        detailResponse = {
          ...completed,
          requeues: [record, { ...record, id: 'PRQ_' + '2'.repeat(26) }],
        };
        expect(await submitRequeue(lost, form)).toEqual(unresolved);
        detailResponse = completed;
        paymentResponse = () => Response.json(refunded);
        const recovered = await submitRequeue(lost, form);
        expect(recovered).toMatchObject({
          kind: 'REQUEUE_RECORDED',
          recordedAt: record.createdAt,
          submissionId: form.get('submission'),
        });
        if (recovered.kind !== 'REQUEUE_RECORDED') throw new Error('missing status ticket');
        const check = statusForm(recovered.statusTicket);
        const result = {
          kind: 'POSTED',
          doneAt: decidedAt,
          postedAt: refunded.refundJournalPostedAt,
          progress: 'REFUNDED',
        };
        expect(await refreshRequeueStatus(check)).toEqual(result);
        expect(await refreshRequeueStatus(check)).toEqual(result);
        paymentResponse = () => Response.json(unposted);
        expect(await refreshRequeueStatus(check)).toEqual({ kind: 'UNAVAILABLE' });
        const changed = { ...refunded, amountMinor: '500' };
        paymentResponse = () => Response.json(changed);
        creditResponse = () => Response.json(originalCredit(changed));
        expect(await refreshRequeueStatus(check)).toEqual({ kind: 'UNAVAILABLE' });
        actor = asResolver('USR-SECOND', 'ORG-B');
        expect(await refreshRequeueStatus(check)).toEqual({ kind: 'UNAVAILABLE' });
        expect(requests.some(({ url }) => url.pathname === QUEUE)).toBe(false);
        expect(onRequeue).toHaveBeenCalledTimes(1);
      });

      it('refuses ambiguous selections, replaced tasks, pending proposals and foreign credit', async () => {
        const link = await reviewLink();
        expect(
          await render({ ...link, requeueReview: [link.requeueReview!, link.requeueReview!] }),
        ).toContain(stale);
        detailResponse = { ...eligible, task: { ...eligible.task, id: items[1]!.id } };
        expect(await render(link)).toContain(stale);
        detailResponse = active;
        expect(await render(link)).toContain(stale);
        detailResponse = eligible;
        creditResponse = () =>
          Response.json({ ...originalCredit(refunded), organizationId: 'ORG-B' });
        expect(await render(link)).toContain(stale);
        actor = asResolver('USR-SECOND', 'ORG-B');
        expect(await render(link)).toContain(stale);
        expect(onRequeue).not.toHaveBeenCalled();
      });

      it('revalidates the signed review, tenant, credit and escalation at the command boundary', async () => {
        const form = await reviewedForm();
        form.set('csrf', 'invalid');
        expect(await submitRequeue(idle, form)).toEqual({ kind: 'REFUSED', reason: 'CSRF' });
        form.set('csrf', actor.csrfToken);
        actor = asResolver('USR-SECOND', 'ORG-B');
        expect(await submitRequeue(idle, form)).toMatchObject({ kind: 'STALE' });
        actor = asResolver('USR-OTHER');
        expect(await submitRequeue(idle, form)).toMatchObject({ kind: 'STALE' });
        actor = session('ORG-A', ['MEMBER']);
        expect(await submitRequeue(idle, form)).toEqual({ kind: 'REFUSED', reason: 'ACCESS' });
        actor = asResolver();
        disclosure = { simulated: false };
        expect(await submitRequeue(idle, form)).toMatchObject({ kind: 'STALE' });
        disclosure = { simulated: true };
        detailResponse = { ...eligible, task: { ...eligible.task, escalatedAt: proposedAt } };
        expect(await submitRequeue(idle, form)).toMatchObject({ kind: 'STALE' });
        detailResponse = eligible;
        const changed = { ...refunded, amountMinor: '500' };
        paymentResponse = () => Response.json({ ...refund, amountMinor: changed.amountMinor });
        creditResponse = () => Response.json(originalCredit(changed));
        expect(await submitRequeue(idle, form)).toMatchObject({ kind: 'STALE' });
        expect(onRequeue).not.toHaveBeenCalled();
      });
    });

    function toHistory(html: string): Record<string, string> {
      return follow(html, 'بازگشت به کیف پول', '/wallet#payment-history');
    }

    const historyPath = '/wallet#payment-history';
    const secondCursor = 'PAY_' + '1'.repeat(26);

    async function laterCase(): Promise<{
      origin: Record<string, string>;
      third: Record<string, string>;
    }> {
      paymentRows = Array.from({ length: PAYMENT_PAGE_SIZE + 1 }, (_, index) => ({
        ...refund,
        id: 'PAY_' + String(index).padStart(26, '0'),
      }));
      const second = {
        ctx: pageContext(actor),
        pendingRefund: 'true',
        paymentCursor: secondCursor,
      };
      const third = follow(await wallet(second), 'پرداخت‌های قدیمی‌تر', historyPath);
      expect(third.paymentTrail).toBeTruthy();
      paymentRows = [refund];
      const origin = follow(await wallet(third), label, '/wallet/reconciliation#refund-detail');
      expect(Object.keys(origin).sort()).toEqual(['ctx', 'refundCase']);
      const payload = Buffer.from(origin.refundCase!.split('.')[0]!, 'base64url').toString();
      expect(payload).not.toContain(third.paymentCursor);
      expect(payload).not.toContain(third.paymentTrail);
      return { origin, third };
    }

    async function fullWallet(params: Record<string, string | string[]>): Promise<string> {
      const screen = jest.requireActual<typeof import('../WalletScreen')>('../WalletScreen');
      jest.mocked(WalletScreen).mockImplementationOnce(screen.WalletScreen);
      return wallet(params);
    }

    function directQueue(html: string): { ctx: string; walletOrigin: string } {
      const target = follow(html, 'صف رسیدگی به بازپرداخت‌ها', '/wallet/reconciliation');
      expect(Object.keys(target).sort()).toEqual(['ctx', 'walletOrigin']);
      return { ctx: target.ctx!, walletOrigin: target.walletOrigin! };
    }

    async function initialWalletOrigin(): Promise<string> {
      paymentRows = [];
      return directQueue(await fullWallet({ ctx: pageContext(actor), paymentId: payment.id }))
        .walletOrigin;
    }

    async function thirdPagePayment(walletOrigin?: string) {
      detailResponse = pendingWithHistory;
      paymentRows = [];
      const { second, third } = await traverse(walletOrigin);
      const current = selected(await render(third));
      const history = follow(
        await render(current, true),
        'مشاهدهٔ همهٔ پیشنهادها',
        '/wallet/reconciliation#refund-detail',
      );
      expect(history).toMatchObject({ queueTrail: expect.any(String), history: 'all' });
      const html = await render(history, true);
      const target = follow(html, 'مشاهدهٔ پرداخت در کیف پول', historyPath);
      const submission = decisionForm(html).get('submission');
      expect(submission).toBeTruthy();
      return { second, history, target, submission };
    }

    it.each(['trail', 'history'])('preserves %s alone across a wallet recheck', async (view) => {
      actor = asResolver();
      detailResponse = pendingWithHistory;
      paymentRows = [];
      const current =
        view === 'trail'
          ? selected(await render((await traverse()).third))
          : { ...(await offPageReview()), history: 'all' };
      const target = follow(await render(current, true), 'مشاهدهٔ پرداخت در کیف پول', historyPath);
      const checked = await wallet(refreshFields(await wallet(target)));
      expect(back(checked)).toEqual(current);
      const restored = await render(back(checked), true);
      expect(restored.includes(earlierHeading)).toBe(view === 'history');
      expect(restored.includes('صفحهٔ قبل')).toBe(true);
    });

    it('rechecks page three membership after returning from a verified posting', async () => {
      actor = asResolver();
      const { history, target } = await thirdPagePayment(await initialWalletOrigin());
      await checkVerifiedReversal(history, target);
    });

    it('returns from an unknown refund and a failed recheck to the same history on page three, then page two', async () => {
      actor = asResolver();
      paymentResponse = () => Response.json(refund);
      creditResponse = () => Response.json(originalCredit(refunded));
      const walletOrigin = await initialWalletOrigin();
      const { second, history, target, submission } = await thirdPagePayment(walletOrigin);
      expect(history.walletOrigin).toBe(walletOrigin);
      expect(Object.keys(target).sort()).toEqual([
        'ctx',
        'refundCursor',
        'refundKind',
        'refundReview',
        'refundSelection',
      ]);
      for (const token of [history.selection, history.queueTrail, walletOrigin])
        expect(target.refundSelection).not.toContain(token);
      const start = walletReads.length;
      const before = requests.length;
      const unknown = await wallet(target);
      expect(unknown).toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
      expect(unknown).not.toContain('بازپرداخت تکمیل شد');
      expect(back(unknown)).toEqual(history);
      const refresh = refreshFields(unknown, 'به‌روزرسانی وضعیت');
      expect(refresh).toEqual({ ...target, paymentRefresh: 'true' });

      paymentResponse = () => Response.json({}, { status: 503 });
      const failed = await wallet(refresh);
      expect(failed).not.toContain('بازپرداخت تکمیل شد');
      const retry = refreshFields(failed, 'تلاش دوباره برای دریافت وضعیت پرداخت');
      expect(retry).toEqual(target);
      paymentResponse = () => Response.json(payment);
      creditResponse = () => Response.json({}, { status: 403 });
      const checked = await wallet(retry);
      expect(checked).toContain('ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.');
      expect(checked).not.toMatch(/بازپرداخت تکمیل شد|TXN-A|private-/);
      expect(back(checked)).toEqual(history);
      expect(
        walletReads.slice(start).filter(({ url }) => url.pathname === paymentPath),
      ).toHaveLength(3);

      const restored = await render(back(checked), true);
      expect(restored).toContain(earlierHeading);
      expect(restored).toContain(payment.id);
      expect(decisionForm(restored).getAll('submission')).toEqual([submission]);
      const pageReads = requests.slice(before).filter(({ url }) => url.pathname === QUEUE);
      expect(pageReads.map(({ url }) => url.search)).toEqual(
        Array(4).fill('?limit=10&awaitingReview=true&kind=REFUND&cursor=' + middle.nextCursor),
      );
      const previous = follow(restored, 'صفحهٔ قبل', '/wallet/reconciliation');
      expect(previous).toEqual(second);
      reviewResponse = middle;
      expect(await render(previous)).toContain('PAY-MID-0');
    });

    it.each([
      'altered',
      'duplicate',
      'cursor',
      'filter',
      'actor',
      'login',
      'tenant',
      'expired',
      'origin',
    ])('rejects %s queue context on recheck before any case or payment lookup', async (change) => {
      actor = asResolver();
      const now = Date.now();
      const time = jest.spyOn(Date, 'now').mockReturnValue(now);
      try {
        let origin: string | undefined;
        if (change === 'origin') {
          time.mockReturnValue(now - 10 * 60_000);
          origin = await initialWalletOrigin();
          time.mockReturnValue(now);
        }
        const { target, second, history } = await thirdPagePayment(origin);
        if (change === 'expired') time.mockReturnValue(now + 10 * 60_000);
        const html = await wallet(target);
        expect(back(html)).toEqual(history);
        const fields: Record<string, string | string[]> = refreshFields(html);
        if (change === 'altered') fields.refundSelection = target.refundSelection + 'x';
        if (change === 'duplicate')
          fields.refundSelection = [target.refundSelection!, target.refundSelection!];
        if (change === 'cursor') fields.refundCursor = second.cursor;
        if (change === 'filter') delete fields.refundReview;
        if (change === 'actor') actor = asResolver('USR-OTHER');
        if (change === 'login') actor = { ...actor, csrfToken: 'next-login' };
        if (change === 'tenant') actor = asResolver('USR-SECOND', 'ORG-B');
        if (change === 'expired') time.mockReturnValue(now + 16 * 60_000);
        if (change === 'origin') time.mockReturnValue(now + 6 * 60_000);
        fields.ctx = pageContext(actor);
        const queueCount = requests.length;
        const readCount = walletReads.length;
        const refused = await wallet(fields);
        expect(refused).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
        expect(refused).not.toMatch(/PAY-|TXN-|private-|بازگشت به پرونده|refundSelection/);
        expect(requests).toHaveLength(queueCount);
        expect(
          walletReads
            .slice(readCount)
            .some(
              ({ url }) =>
                url.pathname.startsWith('/v1/payment-intents') || url.pathname === creditPath,
            ),
        ).toBe(false);
      } finally {
        time.mockRestore();
      }
    });

    it('returns from an empty queue search and a failed retry to the selected off-page payment', async () => {
      const { third } = await laterCase();
      const fields = { ...third, paymentId: payment.id };
      paymentResponse = () => Response.json(refund);
      creditResponse = () => Response.json(originalCredit(refunded));
      const target = directQueue(await fullWallet(fields));
      const initial = await render(target);
      const reviews = {
        ...getFormFields(initial, 'فیلتر صف بازپرداخت‌ها'),
        awaitingReview: 'true',
      };
      reviewResponse = empty;
      const blank = await render(reviews);
      expect(blank).toContain('در این صفحه پیشنهادی در انتظار تأیید نیست');
      expect(toHistory(blank)).toEqual(target);
      expect(
        getFormFields(await fullWallet(toHistory(blank)), 'به‌روزرسانی وضعیت', historyPath),
      ).toEqual({
        ...fields,
        paymentRefresh: 'true',
      });
      const search = { ...getFormFields(blank, 'فیلتر نوع بازپرداخت'), kind: 'REFUND' };
      status = 503;
      const failed = await render(search);
      expect(getFormFields(failed, 'تلاش دوباره برای دریافت صف')).toEqual({
        ...target,
        awaitingReview: 'true',
        kind: 'REFUND',
      });
      expect(toHistory(failed)).toEqual(target);
      expect(requests.map(({ url }) => url.search).join('')).not.toMatch(
        /walletOrigin|paymentId|pendingRefund|PAY-|paymentTrail/,
      );
      paymentRows = [];
      const restored = await fullWallet(toHistory(failed));
      expect(follow(restored, 'صفحهٔ قبلی پرداخت‌ها', historyPath)).toEqual({
        ctx: pageContext(actor),
        pendingRefund: 'true',
        paymentCursor: secondCursor,
      });
      expect(restored).toContain('افزایش موجودی کیف پول بابت این پرداخت ثبت شد.');
      expect(restored).toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
      expect(restored).not.toContain('بازپرداخت تکمیل شد');
      const refresh = getFormFields(restored, 'به‌روزرسانی وضعیت', historyPath);
      expect(refresh).toEqual({ ...fields, paymentRefresh: 'true' });
      paymentResponse = () => Response.json({}, { status: 503 });
      const retry = getFormFields(
        await wallet(refresh),
        'تلاش دوباره برای دریافت وضعیت پرداخت',
        historyPath,
      );
      expect(retry).toEqual(fields);
      paymentResponse = () =>
        Response.json({ ...refunded, refundJournal: 'UNVERIFIED', refundJournalPostedAt: null });
      creditResponse = () => Response.json({}, { status: 403 });
      const updated = await wallet(retry);
      expect(updated).toContain('بازپرداخت در سامانه گزارش شده است');
      expect(updated).toContain('ثبت مبلغ این پرداخت در کیف پول قابل تأیید نیست.');
      expect(updated).not.toMatch(
        /بازپرداخت تکمیل شد|افزایش موجودی کیف پول بابت این پرداخت ثبت شد/,
      );
    });

    it('carries the wallet origin separately through queue paging, detail retries and restart', async () => {
      paymentResponse = () => Response.json(refund);
      const target = directQueue(
        await fullWallet({ ctx: pageContext(actor), paymentId: payment.id }),
      );
      const next = paging(await render(target));
      expect(next).toMatchObject(target);
      response = first;
      const picked = selected(await render(next));
      expect(picked).toMatchObject(target);
      detailStatus = 503;
      const failed = await render(picked);
      expect(getFormFields(failed, 'تلاش دوباره برای دریافت صف')).toEqual(picked);
      expect(toHistory(failed)).toEqual(target);
      expect(formParams(failed, 'تازه‌سازی از ابتدای صف')).toEqual(target);
      response = empty;
      expect(toHistory(await render(next))).toEqual(target);
    });

    it('never promotes an unverified payment into a queue return', async () => {
      const fields = { ctx: pageContext(actor), paymentId: payment.id };
      paymentResponse = () => Response.json(refund);
      const target = directQueue(await fullWallet(fields));
      paymentResponse = () => Response.json({ ...refund, organizationId: 'ORG-B' });
      const invalid = await fullWallet(toHistory(await render(target)));
      expect(follow(invalid, 'صف رسیدگی به بازپرداخت‌ها', '/wallet/reconciliation')).toEqual({});
      expect(invalid).not.toMatch(
        /ORG-B|بازپرداخت تکمیل شد|افزایش موجودی کیف پول بابت این پرداخت ثبت شد/,
      );
      paymentResponse = () => Response.json({}, { status: 503 });
      expect(
        follow(await fullWallet(fields), 'صف رسیدگی به بازپرداخت‌ها', '/wallet/reconciliation'),
      ).toEqual({});
    });

    it('keeps the wallet origin outside the decision and its submission identity', async () => {
      actor = asResolver();
      paymentResponse = () => Response.json(refund);
      const target = directQueue(
        await fullWallet({ ctx: pageContext(actor), paymentId: payment.id }),
      );
      detailResponse = pendingWithHistory;
      reviewResponse = refundOnly;
      const picked = selected(await render({ ...target, awaitingReview: 'true', kind: 'REFUND' }));
      const html = await render(picked, true);
      const form = html
        .match(/<form\b[^>]*>.*?<\/form>/gs)
        ?.find((entry) => entry.includes('name="ticket"'));
      expect(form).toBeDefined();
      expect(form).not.toContain('walletOrigin');
      expect(form).not.toContain(target.walletOrigin);
      const original = decisionForm(html).get('submission');
      const history = follow(
        html,
        'مشاهدهٔ همهٔ پیشنهادها',
        '/wallet/reconciliation#refund-detail',
      );
      expect(history).toEqual({ ...picked, history: 'all' });
      const previous = await render(history, true);
      expect(toHistory(previous)).toEqual(target);
      const clean: Record<string, string> = { ...picked };
      delete clean.walletOrigin;
      expect(decisionForm(await render(clean, true)).get('submission')).toBe(original);
    });

    it('discards the entire selection on an untagged visit to either page', async () => {
      paymentResponse = () => Response.json(refund);
      const { walletOrigin } = directQueue(
        await fullWallet({ ctx: pageContext(actor), paymentId: payment.id }),
      );
      walletReads = [];
      paymentRows = [];
      const untagged = { walletOrigin };
      expect(follow(await render(untagged), 'بازگشت به کیف پول', '/wallet')).toEqual({});
      expect(
        follow(await fullWallet(untagged), 'صف رسیدگی به بازپرداخت‌ها', '/wallet/reconciliation'),
      ).toEqual({});
      expect(walletReads.some(({ url }) => url.pathname === paymentPath)).toBe(false);
    });

    it('rejects mixed, tampered, foreign, expired and no-longer-authorized direct wallet links', async () => {
      const { origin, third } = await laterCase();
      paymentResponse = () => Response.json(refund);
      const target = directQueue(await fullWallet({ ...third, paymentId: payment.id }));
      const token = target.walletOrigin;
      const owner = actor;
      walletReads = [];
      paymentRows = [];
      const invalid = 'این پیوند برای سازمان فعال معتبر نیست';
      const badLinks: Record<string, string | string[]>[] = [
        { ...target, ctx: pageContext(session('ORG-B')) },
        { ...target, walletOrigin: token + 'x' },
        { ...target, walletOrigin: token + '=' },
        { ...target, walletOrigin: 'a'.repeat(16 * 1024) },
        { ...target, walletOrigin: [token, token] },
        { ...target, refundCase: origin.refundCase! },
      ];
      for (const input of badLinks) {
        expect(await render(input)).toContain(stale);
        expect(await fullWallet(input)).toContain(invalid);
      }
      expect(await fullWallet({ ...target, paymentId: 'PAY-OTHER' })).toContain(invalid);
      walletId = 'WLT-OTHER';
      expect(await fullWallet(target)).toContain(invalid);
      walletId = 'WLT-A';
      for (const other of [
        session('ORG-B'),
        { ...owner, subject: 'USR-OTHER' },
        { ...owner, csrfToken: 'rotated' },
        asResolver('USR-OTHER'),
      ]) {
        actor = other;
        const rebound = { ...target, ctx: pageContext(actor) };
        expect(await render(rebound)).toContain(stale);
        expect(await fullWallet(rebound)).toContain(invalid);
      }
      actor = session('ORG-A', ['ORGANIZATION_ADMIN']);
      expect(await render(target)).toContain('دسترسی ندارید');
      expect(await fullWallet(target)).toContain(invalid);
      actor = owner;
      const later = Date.now() + 16 * 60 * 1000;
      const time = jest.spyOn(Date, 'now').mockReturnValue(later);
      try {
        expect(await render(target)).toContain(stale);
        expect(await fullWallet(target)).toContain(invalid);
      } finally {
        time.mockRestore();
      }
      expect(requests).toHaveLength(0);
      expect(
        walletReads.some(
          ({ url }) =>
            url.pathname === paymentPath ||
            url.pathname === creditPath ||
            url.searchParams.has('cursor'),
        ),
      ).toBe(false);
    });

    it('keeps the third page and selected refund after a retry and resolution remove it from the list', async () => {
      const { origin, third } = await laterCase();
      detailResponse = waiting;
      const refresh = getFormFields(await render(origin), refreshLabel);
      detailStatus = 503;
      const retry = getFormFields(await render(refresh), retryLabel);
      detailStatus = 200;
      detailResponse = done;
      paymentResponse = () => Response.json(refunded);
      creditResponse = () => Response.json(originalCredit(refunded));
      const target = toHistory(await render(retry));
      expect(target).toEqual(origin);
      paymentRows = [];
      walletReads = [];
      const html = await wallet(target);
      expect(html).toContain('بازپرداخت تکمیل شد');
      expect(back(html)).toEqual(origin);
      expect(follow(html, 'صفحهٔ قبلی پرداخت‌ها', historyPath)).toEqual({
        ctx: pageContext(actor),
        pendingRefund: 'true',
        paymentCursor: secondCursor,
      });
      const list = walletReads.find(({ url }) => url.pathname === '/v1/payment-intents');
      expect(list?.url.searchParams.get('cursor')).toBe(third.paymentCursor);
      expect(list?.url.searchParams.get('pendingRefund')).toBe('true');
      const recheck = getFormFields(html, 'به‌روزرسانی وضعیت', historyPath);
      expect(recheck).toEqual({ ...origin, paymentRefresh: 'true' });
      const refreshed = await wallet(recheck);
      expect(follow(refreshed, 'مشاهدهٔ سند برگشت', '/wallet#payment-reversal')).toEqual({
        ...origin,
        paymentView: 'reversal',
      });
    });

    it('separates a verified transaction page from the sealed refund position', async () => {
      const { origin, third } = await laterCase();
      detailResponse = done;
      paymentRows = [];
      paymentResponse = () => Response.json(refunded);
      creditResponse = () => Response.json(originalCredit(refunded));
      transactionResponse = (url) =>
        Response.json(
          url.searchParams.has('cursor')
            ? empty
            : {
                items: [originalCredit(refunded)],
                hasMore: true,
                nextCursor: payment.transactionId,
              },
        );
      const screen = jest.requireActual<typeof import('../WalletScreen')>('../WalletScreen');
      jest.mocked(WalletScreen).mockImplementationOnce(screen.WalletScreen);
      const first = await wallet(toHistory(await render(origin)));
      const forward = follow(first, 'صفحهٔ بعد', '/wallet#transactions');
      expect(forward).toEqual({
        ...origin,
        cursor: payment.transactionId,
        transactionTrail: expect.any(String),
      });
      jest.mocked(WalletScreen).mockImplementationOnce(screen.WalletScreen);
      const older = await wallet(forward);
      expect(back(older)).toEqual(origin);
      const resumed = await fullWallet(toHistory(await render(directQueue(older))));
      expect(follow(resumed, 'صفحهٔ قبلی تراکنش‌ها', '/wallet#transactions')).toEqual(origin);
      expect(getFormFields(resumed, 'به‌روزرسانی وضعیت', historyPath)).toEqual({
        ...forward,
        paymentRefresh: 'true',
      });
      expect(follow(older, 'صفحهٔ قبلی تراکنش‌ها', '/wallet#transactions')).toEqual(origin);
      expect(getFormFields(older, 'به‌روزرسانی وضعیت', historyPath)).toEqual({
        ...forward,
        paymentRefresh: 'true',
      });
      expect(follow(older, 'مشاهدهٔ سند برگشت', '/wallet#payment-reversal')).toEqual({
        ...forward,
        paymentView: 'reversal',
      });
      walletReads = [];
      for (const invalid of [
        { ...forward, transactionTrail: 'bad' },
        { ...forward, cursor: 'TXN-OTHER' },
        { ...forward, paymentId: payment.id },
        { ...forward, paymentCursor: third.paymentCursor! },
      ]) {
        expect(await wallet(invalid)).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
      }
      expect(walletReads.some(({ url }) => url.pathname === paymentPath)).toBe(false);
    });

    it('keeps the resolved row selected through a credit with both history trails full', async () => {
      const account = {
        id: payment.walletId,
        organizationId: payment.organizationId,
        currency: 'IRR',
      } as const;
      const cursor = (index: number): string => 'PAY-' + String(index).padStart(48, '0');
      const depth = 16;
      let trail: string | undefined;
      for (let index = 0; index < depth; index++) {
        const page = { cursor: cursor(index), nextCursor: cursor(index + 1) };
        trail = paymentHistoryNavigation(actor, account, 'all', page, trail).next?.paymentTrail;
      }
      expect(trail).toBeTruthy();
      const list = await wallet({
        ctx: pageContext(actor),
        paymentCursor: cursor(depth),
        paymentTrail: trail!,
      });
      const origin = follow(list, label, '/wallet/reconciliation#refund-detail');
      detailResponse = done;
      paymentRows = [refunded];
      paymentResponse = () => Response.json(refunded);
      creditResponse = () => Response.json(originalCredit(refunded));
      const html = await wallet(toHistory(await render(origin)));
      expect(html).toContain('aria-current="true"');
      expect(follow(html, 'مشاهدهٔ پرداخت ' + payment.id, historyPath)).toEqual(origin);
      const screen = jest.requireActual<typeof import('../WalletScreen')>('../WalletScreen');
      let position = origin;
      for (let index = 1; index <= depth; index++) {
        const id = 'TXN-' + String(index).padStart(48, '0');
        const row = { ...originalCredit(refunded), id, sourceReference: 'PAY-OTHER' };
        transactionResponse = () => Response.json({ items: [row], hasMore: true, nextCursor: id });
        jest.mocked(WalletScreen).mockImplementationOnce(screen.WalletScreen);
        position = follow(await wallet(position), 'صفحهٔ بعد', '/wallet#transactions');
        expect(position.cursor).toBe(id);
      }
      transactionResponse = () => Response.json(empty);
      const queued = directQueue(await fullWallet(position));
      const resumed = await fullWallet(toHistory(await render(queued)));
      expect(getFormFields(resumed, 'به‌روزرسانی وضعیت', historyPath)).toEqual({
        ...position,
        paymentRefresh: 'true',
      });
      const posting = follow(
        await wallet(position),
        'مشاهدهٔ تراکنش اصلی افزایش موجودی',
        `/transactions/${payment.transactionId}`,
      );
      const transaction = await TransactionPage({
        params: Promise.resolve({ id: payment.transactionId }),
        searchParams: Promise.resolve(posting),
      });
      const returned = follow(
        renderToStaticMarkup((transaction.props as { children: React.ReactNode }).children),
        'بازگشت به همین پرداخت',
        historyPath,
      );
      expect(returned).toEqual(position);
      const reopened = await wallet(returned);
      expect(reopened).toContain('aria-current="true"');
      expect(reopened).toContain('paymentCursor=' + cursor(depth - 1));
    });

    it('offers a clean first page when the returning history is unavailable', async () => {
      const { origin } = await laterCase();
      const target = toHistory(await render(origin));
      historyResponse = () => Response.json({}, { status: 503 });
      paymentResponse = () => Response.json(refund);
      const html = await wallet(target);
      const restart = follow(html, 'نمایش سوابق از ابتدا', historyPath);
      expect(restart).toEqual({});
      expect(html).not.toContain('بازپرداخت تکمیل شد');
      walletReads = [];
      historyResponse = () => Response.json(empty);
      const restarted = await wallet(restart);
      expect(restarted).not.toContain('بازگشت به پروندهٔ بازپرداخت');
      const list = walletReads.find(({ url }) => url.pathname === '/v1/payment-intents');
      expect([...list!.url.searchParams.keys()]).toEqual(['limit']);
      expect(walletReads.some(({ url }) => url.pathname === paymentPath)).toBe(false);
    });

    it('withholds foreign history and case links for a forged cursor under a new organization', async () => {
      const { third } = await laterCase();
      actor = session('ORG-B');
      walletReads = [];
      historyResponse = () => Response.json({ items: [refund] });
      const html = await wallet({ ...third, ctx: pageContext(actor), paymentCursor: 'PAY-OTHER' });
      const list = walletReads.find(({ url }) => url.pathname === '/v1/payment-intents');
      expect(list?.url.searchParams.get('cursor')).toBe('PAY-OTHER');
      expect(html).toContain('دریافت سوابق افزایش موجودی ممکن نشد');
      expect(html).not.toContain(payment.id);
      expect(html).not.toContain(formatMoney(payment.amountMinor));
      expect(html).not.toMatch(/refundCase=|paymentTrail|private-|صفحهٔ قبلی پرداخت‌ها/);
      expect(walletReads.some(({ url }) => url.pathname === paymentPath)).toBe(false);
      expect(requests).toEqual([]);
    });

    it('rejects forged positions and cross-organization replays before case or payment reads', async () => {
      const { origin, third } = await laterCase();
      walletReads = [];
      const forged = { ...origin, paymentCursor: 'PAY-OTHER', paymentTrail: third.paymentTrail! };
      for (const query of [forged, { ...origin, paymentCursor: ['PAY-OTHER', secondCursor] }]) {
        expect(await render(query)).toContain(stale);
        expect(await wallet(query)).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
      }
      actor = session('ORG-B');
      for (const query of [origin, forged]) {
        const replay = { ...query, ctx: pageContext(actor) };
        expect(await render(replay)).toContain(stale);
        const html = await wallet(replay);
        expect(html).not.toMatch(/PAY[-_]|TXN-|private-|بازگشت به پرونده/);
        expect(html).not.toContain(formatMoney(payment.amountMinor));
        expect(follow(html, 'نمایش سوابق از ابتدا', historyPath)).toEqual({});
      }
      expect(requests).toEqual([]);
      expect(walletReads.some(({ url }) => url.pathname.startsWith('/v1/payment-intents'))).toBe(
        false,
      );
    });

    it('opens the off-page callback discrepancy and returns to the same payment', async () => {
      paymentRows = [{ ...refund, id: 'PAY-OTHER', transactionId: 'TXN-OTHER' }];
      paymentResponse = () => Response.json(refund);
      const callback = { ctx: pageContext(actor), paymentId: payment.id };
      const history = await wallet({ ...callback, callback: 'success' });
      expect(history).toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
      expect(history).toContain(label + ' PAY-OTHER');
      expect(history).toMatch(/<dt>در انتظار نتیجهٔ قطعی از ارائه‌دهنده<\/dt><dd[^>]*>۱<\/dd>/);
      expect(history).not.toContain('private-');
      expect(history).not.toContain('مشاهدهٔ پرداخت ' + payment.id);
      expect(getFormFields(history, recheckCredit, '/wallet#payment-history')).toEqual({
        ...callback,
        paymentRefresh: 'true',
      });
      const target = follow(
        history,
        label + ' ' + payment.id,
        '/wallet/reconciliation#refund-detail',
      );
      expect(Object.keys(target).sort()).toEqual(['ctx', 'refundCase']);
      expect(requests).toEqual([]);
      const html = await render(target);
      expect(html).toContain(readOnly);
      expect(html).toContain(payment.id);
      expect(html).toContain('درخواست بازپرداخت به ارائه‌دهنده نرسیده است');
      expect(html).not.toContain('PAY-OTHER');
      expect(requests.map(({ url }) => url.pathname)).toEqual([detailPath(0), DISCLOSURE]);

      const returned = await wallet(toHistory(html));
      expect(back(returned)).toEqual(target);
      expect(returned).not.toContain(label + ' ' + payment.id);
      expect(getFormFields(returned, recheckCredit, '/wallet#payment-history')).toEqual({
        ...target,
        paymentRefresh: 'true',
      });
      expect(walletReads.filter(({ url }) => url.pathname === paymentPath)).toHaveLength(2);
    });

    describe('while payment history is unavailable', () => {
      beforeEach(() => {
        historyResponse = () => Response.json({}, { status: 503 });
        paymentResponse = () => Response.json(refund);
      });

      it('opens the verified callback case and recovers the filtered list by GET without replay', async () => {
        const selected = {
          ctx: pageContext(actor),
          paymentId: payment.id,
          pendingRefund: 'true',
          paymentCursor: secondCursor,
        };
        const outage = await wallet({ ...selected, callback: 'success' });
        expect(outage).toContain('دریافت سوابق افزایش موجودی ممکن نشد');
        expect(outage).toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
        expect(outage).not.toMatch(
          /بازپرداخت‌های ناتمام این صفحه|بازپرداخت تکمیل شد|افزایش موجودی کیف پول بابت این پرداخت ثبت شد|private-/,
        );
        const retry = getFormFields(outage, recheckCredit, historyPath);
        expect(retry).toEqual({ ...selected, paymentRefresh: 'true' });
        const target = follow(
          outage,
          label + ' ' + payment.id,
          '/wallet/reconciliation#refund-detail',
        );
        expect(Object.keys(target).sort()).toEqual(['ctx', 'refundCase']);
        expect(requests).toEqual([]);
        const opened = await render(target);
        expect(opened).toContain(readOnly);
        expect(opened).toContain(payment.id);
        expect(requests.map(({ url }) => url.pathname)).toEqual([detailPath(0), DISCLOSURE]);

        const returned = await wallet(toHistory(opened));
        expect(back(returned)).toEqual(target);
        expect(returned).not.toContain(label);
        const list = walletReads.filter(({ url }) => url.pathname === '/v1/payment-intents');
        expect(list[1]?.url.searchParams.get('cursor')).toBe(secondCursor);
        expect(list[1]?.url.searchParams.get('pendingRefund')).toBe('true');

        historyResponse = () => Response.json({ items: [refund] });
        const recovered = await wallet(retry);
        expect(recovered).not.toContain('دریافت سوابق افزایش موجودی ممکن نشد');
        expect(recovered).toContain('aria-current="true"');
        expect(recovered.match(/refundCase=/g)).toHaveLength(1);
        expect(recovered).toMatch(/<dt>در انتظار نتیجهٔ قطعی از ارائه‌دهنده<\/dt><dd[^>]*>۱<\/dd>/);
        expect(getFormFields(recovered, recheckCredit, historyPath)).toEqual(selected);
        expect(walletReads.filter(({ url }) => url.pathname === paymentPath)).toHaveLength(3);
      });

      it('opens a lookup case without treating a reported refund as a posted reversal', async () => {
        paymentResponse = () =>
          Response.json({ ...refunded, refundJournal: 'UNVERIFIED', refundJournalPostedAt: null });
        creditResponse = () => Response.json(originalCredit(refunded));
        detailResponse = done;
        const history = await wallet({ ctx: pageContext(actor), paymentId: payment.id });
        expect(history).toContain('بازپرداخت در سامانه گزارش شده است');
        expect(history).toContain('افزایش موجودی کیف پول بابت این پرداخت ثبت شد.');
        expect(history).not.toMatch(
          /بازپرداخت تکمیل شد|مشاهدهٔ سند برگشت|زمان تکمیل بازپرداخت|private-/,
        );
        const target = follow(
          history,
          label + ' ' + payment.id,
          '/wallet/reconciliation#refund-detail',
        );
        const opened = await render(target);
        expect(opened).toContain(readOnly);
        expect(opened).toContain('بسته شدن پرونده به معنی تأیید تسویه نیست.');
      });

      it('withholds the callback and case for a rejected organization context', async () => {
        const history = await wallet({
          ctx: pageContext(session('ORG-B')),
          paymentId: payment.id,
          callback: 'success',
        });
        expect(history).not.toMatch(/refundCase=|مشاهدهٔ پروندهٔ بازپرداخت|private-/);
        expect(history).not.toContain(payment.id);
        expect(walletReads.some(({ url }) => url.pathname === paymentPath)).toBe(false);
        expect(requests).toEqual([]);
      });
    });

    it('keeps one link as the selected payment enters the page and removes it on release', async () => {
      paymentRows = [];
      paymentResponse = () => Response.json(refund);
      const selected = { ctx: pageContext(actor), paymentId: payment.id };
      const direct = await wallet(selected);
      expect(direct.match(/refundCase=/g)).toHaveLength(1);
      paymentRows = [refund];
      const listed = await wallet(getFormFields(direct, recheckCredit, '/wallet#payment-history'));
      expect(listed.match(/refundCase=/g)).toHaveLength(1);
      expect(listed).toContain('aria-current="true"');
      paymentRows = [];
      paymentResponse = () => Response.json({ ...refund, failureReason: null });
      const released = await wallet(
        getFormFields(listed, recheckCredit, '/wallet#payment-history'),
      );
      expect(released).toContain('پرداخت تأیید شد');
      expect(released).not.toMatch(/refundCase=|مشاهدهٔ پروندهٔ بازپرداخت/);
      expect(requests).toEqual([]);
    });

    it('opens a resolved refund outside the pending page without implying settlement', async () => {
      paymentRows = [];
      paymentResponse = () =>
        Response.json({ ...refunded, refundJournal: 'UNVERIFIED', refundJournalPostedAt: null });
      detailResponse = done;
      const selected = {
        ctx: pageContext(actor),
        pendingRefund: 'true',
        paymentCursor: 'PAY-OLD',
        paymentId: payment.id,
      };
      const history = await wallet(selected);
      expect(history).toContain('بازپرداخت در سامانه گزارش شده است');
      expect(history).not.toMatch(/بازپرداخت تکمیل شد|مشاهدهٔ سند برگشت|private-/);
      expect(getFormFields(history, recheckRefund, '/wallet#payment-history')).toEqual({
        ...selected,
        paymentRefresh: 'true',
        paymentView: 'reversal',
      });
      const target = follow(
        history,
        label + ' ' + payment.id,
        '/wallet/reconciliation#refund-detail',
      );
      const html = await render(target);
      expect(html).toContain('بسته شدن پرونده به معنی تأیید تسویه نیست.');
      expect(html).toContain(readOnly);
      expect(toHistory(html)).toEqual(target);
      detailResponse = active;
      expect(await render(target)).toContain(stale);
    });

    describe.each(['empty', 'unavailable'])('with %s payment history', (state) => {
      beforeEach(() => {
        paymentRows = [];
        if (state === 'unavailable') historyResponse = () => Response.json({}, { status: 503 });
      });

      it.each([
        ['forbidden', () => Response.json({}, { status: 403 })],
        ['missing', () => Response.json({}, { status: 404 })],
        ['unavailable', () => Response.json({}, { status: 503 })],
        ['invalid amount', () => Response.json({ ...refund, amountMinor: 'private-amount' })],
        ['other payment', () => Response.json({ ...refund, id: 'PAY-OTHER' })],
        ['other organization', () => Response.json({ ...refund, organizationId: 'ORG-B' })],
        ['other wallet', () => Response.json({ ...refund, walletId: 'WLT-B' })],
      ] as const)(
        'withholds the off-page case for an inaccessible callback (%s)',
        async (_, read) => {
          paymentResponse = read;
          const history = await wallet({ ctx: pageContext(actor), paymentId: payment.id });
          expect(history).not.toContain(label);
          expect(history).not.toContain(formatMoney(payment.amountMinor));
          expect(history).not.toMatch(
            /refundCase=|PAY-OTHER|ORG-B|WLT-B|private-|آخرین وضعیت پرداخت/,
          );
          expect(walletReads.filter(({ url }) => url.pathname === paymentPath)).toHaveLength(1);
          expect(walletReads.some(({ url }) => url.pathname === creditPath)).toBe(false);
          expect(requests).toEqual([]);
        },
      );

      it('keeps off-page cases private when reconciliation access is absent or ownership changes', async () => {
        paymentResponse = () => Response.json(refund);
        const selected = { ctx: pageContext(actor), paymentId: payment.id };
        const target = follow(
          await wallet(selected),
          label,
          '/wallet/reconciliation#refund-detail',
        );
        actor = { ...actor, subject: 'USR-OTHER' };
        expect(await render({ ...target, ctx: pageContext(actor) })).toContain(stale);
        actor = session('ORG-A', ['ORGANIZATION_ADMIN']);
        const history = await wallet({ ...selected, ctx: pageContext(actor) });
        expect(history).toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
        expect(history).not.toMatch(/refundCase=|مشاهدهٔ پروندهٔ بازپرداخت/);
        expect(await render(target)).toContain('دسترسی ندارید');
        expect(requests).toEqual([]);
      });
    });

    it.each([
      ['completion', done, 'بسته شدن پرونده به معنی تأیید تسویه نیست.'],
      ['escalation', active, 'درخواست بازپرداخت به ارائه‌دهنده نرسیده است'],
    ] as const)(
      'rechecks the same case after queue removal through pending to %s',
      async (_, next, message) => {
        const origin = await fromWallet();
        walletReads = [];
        const previousEscalation = { ...items[0]!, escalatedAt: '2026-10-10T08:00:00.000Z' };
        response = { ...empty, items: [previousEscalation] };
        detailResponse = {
          ...active,
          task: { ...active.task, escalatedAt: previousEscalation.escalatedAt },
          resolutions: [],
        };
        const recheck = getFormFields(await render(origin), refreshLabel);
        expect(recheck).toEqual(origin);

        response = empty;
        reviewResponse = empty;
        paymentRows = [];
        detailResponse = { ...waiting, requeues: [requeue] };
        const pendingCase = await render(recheck);
        expect(pendingCase).toContain('در انتظار بررسی است');
        expect(pendingCase).not.toContain('ارجاع برای بررسی در');
        const refresh = getFormFields(pendingCase, refreshLabel);
        expect(refresh).toEqual(origin);

        detailResponse = { ...next, requeues: [requeue] };
        useUnpostedRefund();
        const html = await render(refresh);
        expect(html).toContain(message);
        expect(html).toContain(readOnly);
        expect(html).toContain('پولی جابه‌جا نمی‌شود');
        expect(html).not.toMatch(/در انتظار بررسی است|بازپرداخت تکمیل شد|مشاهدهٔ سند برگشت/);
        expect(getFormFields(html, next === done ? refreshPayment : refreshLabel)).toEqual(origin);
        expect(toHistory(html)).toEqual(origin);
        expect(walletReads.map(({ url }) => url.pathname)).toEqual(next === done ? ownerPaths : []);
        expect(requests.map(({ url }) => url.pathname)).toEqual([
          detailPath(0),
          DISCLOSURE,
          detailPath(0),
          DISCLOSURE,
          detailPath(0),
          DISCLOSURE,
        ]);
      },
    );

    async function interruptedRecheck(code: number): Promise<Record<string, string>> {
      const origin = await fromWallet();
      walletReads = [];
      detailResponse = waiting;
      const recheck = getFormFields(await render(origin), refreshLabel);
      detailStatus = code;
      const html = await render(recheck);
      expect(html).toContain(malformed);
      expect(html).toContain(`UPSTREAM_${code}`);
      expect(html).not.toContain(payment.id);
      expect(html).not.toMatch(/در انتظار بررسی است|حالت نمایشی|بازپرداخت تکمیل شد/);
      expect(toHistory(html)).toEqual({});
      const retry = getFormFields(html, retryLabel);
      expect(retry).toEqual(origin);
      expect(requests.map(({ url }) => url.pathname)).toEqual([
        detailPath(0),
        DISCLOSURE,
        detailPath(0),
      ]);
      return retry;
    }

    it.each([408, 429, 500, 502, 503, 504])(
      'retries the scoped case read after a %i before checking the closed payment',
      async (code) => {
        const retry = await interruptedRecheck(code);
        const beforeRetry = requests.length;
        detailStatus = 200;
        detailResponse = done;
        useUnpostedRefund();
        const html = await render(retry);
        expect(html).toContain('بسته شدن پرونده به معنی تأیید تسویه نیست.');
        expect(getFormFields(html, refreshPayment)).toEqual(retry);
        expect(toHistory(html)).toEqual(retry);
        expect(walletReads.map(({ url }) => url.pathname)).toEqual(ownerPaths);
        expect(requests.slice(beforeRetry).map(({ url }) => url.pathname)).toEqual([
          detailPath(0),
          DISCLOSURE,
        ]);
      },
    );

    it('revalidates role and tenant before retrying an interrupted case read', async () => {
      const retry = await interruptedRecheck(503);
      const beforeRetry = requests.length;
      detailStatus = 200;
      actor = session('ORG-A', ['ORGANIZATION_ADMIN']);
      const denied = await render(retry);
      expect(denied).toContain('دسترسی ندارید');
      actor = session('ORG-B');
      const switched = await render(retry);
      expect(switched).toContain(stale);
      for (const html of [denied, switched]) {
        expect(html).not.toContain('<form');
        expect(html).not.toContain(payment.id);
        expect(html).not.toContain(retry.refundCase!);
        expect(toHistory(html)).toEqual({});
      }
      expect(requests).toHaveLength(beforeRetry);
      expect(walletReads).toEqual([]);
    });

    it('does not use a retry link to open a wallet payment while the case owner is unavailable', async () => {
      const retry = await interruptedRecheck(503);
      const beforeReturn = requests.length;
      const html = await wallet(retry);
      expect(html).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
      expect(html).not.toContain(retry.refundCase!);
      expect(html).not.toMatch(/PAY-|TXN-|private-|بازگشت به پرونده|بازپرداخت تکمیل شد/);
      expect(requests.slice(beforeReturn).map(({ url }) => url.pathname)).toEqual([detailPath(0)]);
      expect(
        walletReads.some(
          ({ url }) =>
            url.pathname.startsWith('/v1/payment-intents') || url.pathname === creditPath,
        ),
      ).toBe(false);
    });

    it('reopens the selected pending payment with its fresh gateway status', async () => {
      detailResponse = waiting;
      const origin = await fromWallet();
      const target = toHistory(await render(origin));
      expect(target).toEqual(origin);
      paymentRows = [
        { ...refund, id: 'PAY-OTHER', transactionId: 'TXN-OTHER', failureReason: null },
        refund,
      ];
      paymentResponse = () => Response.json({ ...refund, failureReason: 'REFUNDED_NOT_REVERSED' });
      creditResponse = () => Response.json(originalCredit(refunded));
      const html = await wallet(target);
      expect(html).toContain('بازپرداخت تأیید شد، در انتظار ثبت سند برگشت در دفتر کل');
      expect(html).not.toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
      expect(html).toMatch(/<dt>در انتظار ثبت سند برگشت در دفتر کل<\/dt><dd[^>]*>۱<\/dd>/);
      expect(html).toContain('aria-current="true"');
      expect(html).toContain(
        `href="/wallet?paymentId=PAY-OTHER&amp;ctx=${origin.ctx}#payment-history"`,
      );
      expect(html).not.toMatch(/بازپرداخت تکمیل شد|مشاهدهٔ سند برگشت|private-/);
      expect(follow(html, 'مشاهدهٔ پرداخت ' + payment.id, '/wallet#payment-history')).toEqual(
        origin,
      );
      expect(back(html)).toEqual(origin);
      expect(requests.map(({ url }) => url.pathname)).toEqual([
        detailPath(0),
        DISCLOSURE,
        detailPath(0),
      ]);
    });

    it('keeps an off-page closed case selected through refresh and requires verified ledger evidence', async () => {
      paymentRows = [refunded];
      detailResponse = done;
      useUnpostedRefund();
      const origin = await fromWallet();
      const target = toHistory(await render(origin));
      paymentRows = [];
      const html = await wallet(target);
      expect(html).toContain('بازپرداخت در سامانه گزارش شده است');
      expect(html).toContain('ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.');
      expect(html).not.toMatch(/بازپرداخت تکمیل شد|مشاهدهٔ سند برگشت/);
      const fields = getFormFields(html, recheckRefund, '/wallet#payment-history');
      expect(fields).toEqual({ ...origin, paymentRefresh: 'true', paymentView: 'reversal' });

      paymentResponse = () => Response.json(refunded);
      const opened = await wallet(fields);
      expect(opened).toContain('بازپرداخت تکمیل شد');
      expect(opened).toContain('id="payment-reversal"');
      expect(back(opened)).toEqual(origin);

      creditResponse = () =>
        Response.json({ ...originalCredit(refunded), sourceReference: 'PAY-OTHER' });
      const unverified = await wallet(fields);
      expect(unverified).toContain('ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.');
      expect(unverified).not.toMatch(/بازپرداخت تکمیل شد|id="payment-reversal"|PAY-OTHER|private-/);
      expect(back(unverified)).toEqual(origin);
    });

    it('rechecks the case owner before reading the payment on return', async () => {
      const target = toHistory(await render(await fromWallet()));
      detailResponse = { ...active, paymentIntentId: 'PAY-OTHER' };
      walletReads = [];
      const html = await wallet(target);
      expect(html).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
      expect(html).not.toMatch(/PAY-|TXN-|private-|بازگشت به پرونده/);
      expect(walletReads.some(({ url }) => url.pathname.startsWith('/v1/payment-intents'))).toBe(
        false,
      );
    });

    it('follows a case closed while away without carrying a stale pending status', async () => {
      const target = toHistory(await render(await fromWallet()));
      detailResponse = done;
      paymentRows = [];
      paymentResponse = () => Response.json(refunded);
      creditResponse = () => Response.json(originalCredit(refunded));
      const html = await wallet(target);
      expect(html).toContain('بازپرداخت تکمیل شد');
      expect(html).toContain(formatMoney(refunded.amountMinor));
      expect(back(html)).toEqual(target);
      expect(walletReads.slice(-2).map(({ url }) => url.pathname)).toEqual([
        paymentPath,
        creditPath,
      ]);
    });

    const mismatchedPayments = [
      { id: 'PAY-OTHER' },
      { organizationId: 'ORG-B' },
      { walletId: 'WLT-B' },
      { createdAt: '2026-10-10T05:59:59.999Z' },
      { status: 'CAPTURED', refundedAt: null },
    ];

    it.each(mismatchedPayments)(
      'rejects a replaced or regressed off-page payment before reading its credit (%j)',
      async (mismatch) => {
        paymentRows = [refunded];
        detailResponse = done;
        useUnpostedRefund();
        const target = toHistory(await render(await fromWallet()));
        paymentRows = [];
        paymentResponse = () => Response.json({ ...refunded, ...mismatch });
        const html = await wallet(target);
        expect(html).toContain('اطلاعات این پرداخت قابل تأیید نیست');
        expect(html).not.toMatch(/PAY-|TXN-|private-|ORG-B|WLT-B|بازپرداخت تکمیل شد/);
        expect(html).not.toContain(formatMoney(payment.amountMinor));
        expect(walletReads.at(-1)?.url.pathname).toBe(paymentPath);
      },
    );

    it('rejects mixed, forged and unauthorized returns before any case or payment read', async () => {
      const target = toHistory(await render(await fromWallet()));
      const token = target.refundCase!;
      const count = requests.length;
      walletReads = [];
      const invalid: Record<string, string | string[]>[] = [
        { refundCase: token },
        { ...target, refundCase: token + 'x' },
        { ...target, refundCase: [token, token] },
        { ...target, paymentId: 'PAY-OTHER' },
        { ...target, paymentTransactionId: 'TXN-OTHER' },
        { ...target, refundSelection: token },
      ];
      for (const params of invalid) {
        expect(await wallet(params)).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
      }
      simulated = false;
      expect(await wallet(target)).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
      simulated = true;
      for (actor of [
        session('ORG-A', ['ORGANIZATION_ADMIN']),
        session('ORG-B'),
        asResolver('USR-OTHER'),
      ]) {
        const html = await wallet({ ...target, ctx: pageContext(actor) });
        expect(html).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
        expect(html).not.toMatch(/PAY-|TXN-|private-|بازگشت به پرونده/);
      }
      expect(requests).toHaveLength(count);
      expect(walletReads.some(({ url }) => url.pathname.startsWith('/v1/payment-intents'))).toBe(
        false,
      );
    });

    it('opens only the selected off-page payment via one scoped detail read without scanning the queue', async () => {
      paymentRows = [
        { ...refund, id: 'PAY-OTHER', transactionId: 'TXN-OTHER', failureReason: null },
        refund,
      ];
      const history = await wallet({});
      expect(history).toContain('PAY-OTHER');
      expect(history).not.toContain(label + ' PAY-OTHER');
      const target = follow(
        history,
        label + ' ' + payment.id,
        '/wallet/reconciliation#refund-detail',
      );
      expect(Object.keys(target).sort()).toEqual(['ctx', 'refundCase']);
      const body = Buffer.from(target.refundCase!.split('.')[0]!, 'base64url').toString('utf8');
      expect(JSON.parse(body)).toEqual({ exp: expect.any(Number), target: expect.any(String) });
      expect(body).not.toContain(payment.id);
      expect(requests).toEqual([]);
      const html = await render(target);
      expect(html).toContain(readOnly);
      expect(html).toContain(payment.id);
      expect(html).toContain('درخواست بازپرداخت به ارائه‌دهنده نرسیده است');
      expect(html).toContain('پولی جابه‌جا نمی‌شود');
      expect(html).not.toMatch(/PAY-FIRST-|PAY-OTHER|9007199254740993/);
      expect(requests.map(({ url }) => url.pathname)).toEqual([detailPath(0), DISCLOSURE]);
    });

    it.each([
      'REFUND_REQUESTED',
      'REFUND_UNKNOWN',
      'REFUNDED_NOT_REVERSED',
      'REFUND_DECLINED_RELEASE_PENDING',
    ])('follows a %s payment while the refund is still pending', async (failureReason) => {
      paymentRows = [{ ...refund, failureReason }];
      detailResponse = { ...waiting, failureReason };
      const html = await render(await fromWallet());
      expect(html).toContain('در انتظار بررسی است');
      expect(html).toContain(readOnly);
      expect(html).not.toContain(failureReason);
    });

    describe('owner payment status on a closed case', () => {
      const reported = 'درگاه بازپرداخت را گزارش کرده است.';
      const unverified = 'ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.';
      const posted = 'سند برگشت این پرداخت در دفتر کل ثبت شد.';
      async function selectCase(): Promise<Record<string, string>> {
        const origin = await fromWallet();
        expect(Object.keys(origin).sort()).toEqual(['ctx', 'refundCase']);
        walletReads = [];
        detailResponse = done;
        paymentResponse = () => Response.json(refunded);
        creditResponse = () => Response.json(originalCredit(refunded));
        return origin;
      }

      function reversalFromCase(html: string): Record<string, string> {
        return follow(html, 'مشاهدهٔ سند برگشت', '/wallet#payment-reversal');
      }

      function expectClosed(html: string, postedCase?: Record<string, string>): void {
        expect(html).toContain('بسته شدن پرونده به معنی تأیید تسویه نیست.');
        expect(html).toContain(readOnly);
        expect(html).toContain('پولی جابه‌جا نمی‌شود');
        expect(html).not.toMatch(/بازپرداخت تکمیل شد|ORG-B|WLT-B|PAY-OTHER|private-/);
        if (postedCase) {
          expect(reversalFromCase(html)).toEqual({ ...postedCase, paymentView: 'reversal' });
        } else {
          expect(html).not.toMatch(/مشاهدهٔ سند برگشت|#payment-reversal/);
        }
        expect(html).not.toContain(payment.transactionId);
        expect(html).not.toContain(payment.walletId);
        expect(html).not.toContain(payment.amountMinor);
        expect(html).not.toContain(formatMoney(payment.amountMinor));
        for (const [url] of html.matchAll(/(?:href|action)="[^"]*"/g)) {
          expect(url).not.toContain(payment.id);
          expect(url).not.toMatch(/paymentId|transactionId|ticket/);
        }
        for (const { url } of walletReads) {
          expect(url.search).toBe(url.pathname === walletPath ? '?currency=IRR' : '');
        }
      }

      it('reselects after expiry and opens the reversal only after fresh owner verification', async () => {
        const { origin, third } = await laterCase();
        detailResponse = done;
        paymentResponse = () => Response.json(refunded);
        creditResponse = () => Response.json(originalCredit(refunded));
        expect(await render(origin)).toContain(posted);
        const time = jest.spyOn(Date, 'now').mockReturnValue(afterCaseExpiry(origin));
        try {
          const reads = walletReads.length;
          const expired = await render(origin);
          expectRefusedCase(expired, origin, stale);
          expect(expired).not.toMatch(/مشاهدهٔ سند برگشت|payment-reversal|private-|TXN-/);
          expect(expired).not.toContain(posted);
          expect(expired).not.toContain(formatMoney(refunded.amountMinor));
          expect(expired).not.toContain(third.paymentTrail!);
          expect(walletReads).toHaveLength(reads);
          expect(requests.map(({ url }) => url.pathname)).toEqual([detailPath(0), DISCLOSURE]);
          const restart = follow(expired, reselectLabel, historyPath);
          expect(restart).toEqual({});
          expect(expired).toMatch(/<a\b[^>]*referrerPolicy="no-referrer"[^>]*>انتخاب دوباره/i);

          paymentRows = [refunded];
          useUnpostedRefund();
          const history = await wallet(restart);
          expect(history).not.toContain(origin.refundCase!);
          expect(history).not.toMatch(/aria-current="true"|مشاهدهٔ سند برگشت|بازپرداخت تکمیل شد/);
          expect(history).toContain('برای باز کردن پروندهٔ بازپرداخت');
          const row = history
            .match(/<a\b[^>]*>.*?<\/a>/gs)
            ?.find((link) => link.includes('مشاهدهٔ پرداخت ' + payment.id));
          expect(row).toMatch(/referrerPolicy="no-referrer"/i);
          const href = row?.match(/href="([^"]+)"/)?.[1];
          if (!href) throw new Error('Missing payment history selection');
          const url = new URL(href.replaceAll('&amp;', '&'), 'http://portal.test');
          expect(url.pathname + url.hash).toBe(historyPath);
          const selection = Object.fromEntries(url.searchParams);
          expect(selection).toEqual({ ctx: pageContext(actor), paymentId: payment.id });
          const selected = await wallet(selection);
          expect(selected).toContain(unverified);
          expect(selected).not.toContain(origin.refundCase!);
          expect(selected.match(/refundCase=/g)).toHaveLength(1);
          const fresh = follow(
            selected,
            label + ' ' + payment.id,
            '/wallet/reconciliation#refund-detail',
          );
          expect(Object.keys(fresh).sort()).toEqual(['ctx', 'refundCase']);
          expect(fresh.refundCase).not.toBe(origin.refundCase);
          const pending = await render(fresh);
          expect(pending).toContain(unverified);
          expect(pending).not.toMatch(/مشاهدهٔ سند برگشت|payment-reversal/);
          const refresh = getFormFields(pending, refreshPayment);
          expect(refresh).toEqual(fresh);

          paymentResponse = () => Response.json(refunded);
          const verified = await render(refresh);
          expect(verified).toContain(posted);
          const target = reversalFromCase(verified);
          expect(target).toEqual({ ...fresh, paymentView: 'reversal' });
          const opened = await wallet(target);
          const reversal = opened.match(
            /<section\b[^>]*id="payment-reversal"[^>]*>.*?<\/section>/s,
          )?.[0];
          expect(reversal).toContain(formatMoney(refunded.amountMinor));
          expect(reversal).toContain(formatJalaliDateTime(refunded.refundJournalPostedAt));
          expect(back(opened)).toEqual(fresh);
          expect(opened).not.toContain(origin.refundCase!);
          expectRefusedCase(await render(origin), origin, stale);
          expect(
            [...requests, ...walletReads].every(
              ({ init }) => init.method === 'GET' && init.body === undefined,
            ),
          ).toBe(true);
        } finally {
          time.mockRestore();
        }
      });

      it.each(mismatchedPayments)(
        'withholds a listed case when reselected payment details conflict (%j)',
        async (mismatch) => {
          paymentRows = [refunded, { ...refund, id: 'PAY-SECOND', transactionId: 'TXN-SECOND' }];
          paymentResponse = () => Response.json({ ...refunded, ...mismatch });
          const history = await wallet({ ctx: pageContext(actor), paymentId: payment.id });
          expect(history).toContain('اطلاعات این پرداخت قابل تأیید نیست');
          expect(history).not.toContain(label + ' ' + payment.id);
          expect(history).toContain(label + ' PAY-SECOND');
          expect(history).not.toMatch(
            /ORG-B|WLT-B|PAY-OTHER|private-|مشاهدهٔ سند برگشت|بازپرداخت تکمیل شد/,
          );
          expect(walletReads.some(({ url }) => url.pathname === creditPath)).toBe(false);
          expect(requests).toEqual([]);
        },
      );

      it('offers no case or evidence for a foreign payment in the new history', async () => {
        paymentRows = [{ ...refunded, organizationId: 'ORG-B', id: 'PAY-OTHER' }];
        const history = await wallet({});
        expect(history).toContain('دریافت سوابق افزایش موجودی ممکن نشد');
        expect(history).not.toMatch(/refundCase=|ORG-B|PAY-OTHER|private-|مشاهدهٔ سند برگشت/);
        expect(history).not.toContain(formatMoney(refunded.amountMinor));
        expect(history).not.toContain('برای باز کردن پروندهٔ بازپرداخت');
        expect(requests).toEqual([]);
      });

      it('opens the exact off-page reversal on repeated GETs and returns to the same case', async () => {
        const origin = await selectCase();
        paymentRows = [];
        const html = await render(origin);
        expectClosed(html, origin);
        expect(toHistory(html)).toEqual(origin);
        const target = reversalFromCase(html);
        for (const opened of [await wallet(target), await wallet(target)]) {
          const reversal = opened.match(
            /<section\b[^>]*id="payment-reversal"[^>]*>.*?<\/section>/s,
          )?.[0];
          expect(reversal).toContain(formatMoney(refunded.amountMinor));
          expect(reversal).toContain(formatJalaliDateTime(refunded.refundJournalPostedAt));
          expect(back(opened)).toEqual(origin);
          expect(follow(opened, 'بستن جزئیات سند برگشت', historyPath)).toEqual(origin);
        }
        expect(requests.map(({ url }) => url.pathname)).toEqual([
          detailPath(0),
          DISCLOSURE,
          detailPath(0),
          detailPath(0),
        ]);
        expect(
          walletReads
            .map(({ url }) => url.pathname)
            .filter((path) => path === paymentPath || path === creditPath),
        ).toEqual([paymentPath, creditPath, paymentPath, creditPath, paymentPath, creditPath]);
        expect(
          [...requests, ...walletReads].every(
            ({ init }) => init.method === 'GET' && init.body === undefined,
          ),
        ).toBe(true);
      });

      it('rechecks the credit and case access when a posted reversal link is reused', async () => {
        const target = reversalFromCase(await render(await selectCase()));
        paymentRows = [];
        creditResponse = () =>
          Response.json({ ...originalCredit(refunded), sourceReference: 'PAY-OTHER' });
        const changed = await wallet(target);
        expect(changed).toContain(unverified);
        expect(changed).not.toMatch(/id="payment-reversal"|بازپرداخت تکمیل شد|PAY-OTHER|private-/);

        const before = requests.length;
        const reads = walletReads.length;
        for (actor of [
          session('ORG-A', ['ORGANIZATION_ADMIN']),
          session('ORG-B'),
          asResolver('USR-OTHER'),
        ]) {
          const denied = await wallet({ ...target, ctx: pageContext(actor) });
          expect(denied).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
          expect(denied).not.toMatch(/id="payment-reversal"|PAY-|TXN-|private-|بازگشت به پرونده/);
          expect(denied).not.toContain(formatMoney(refunded.amountMinor));
        }
        expect(requests).toHaveLength(before);
        expect(
          walletReads
            .slice(reads)
            .some(
              ({ url }) =>
                url.pathname.startsWith('/v1/payment-intents') || url.pathname === creditPath,
            ),
        ).toBe(false);
      });

      it.each([null, '2026-10-10T05:59:59.999Z', '2026-10-10T10:00:00.001Z'])(
        'withholds the reversal for an unconfirmed posting time (%s)',
        async (refundJournalPostedAt) => {
          const origin = await selectCase();
          paymentResponse = () => Response.json({ ...refunded, refundJournalPostedAt });
          const html = await render(origin);
          expectClosed(html);
          expect(html).toContain(reported);
          expect(html).toContain(unverified);
          expect(html).not.toContain(posted);
          expect(detailTimes(html)).toEqual([decidedAt]);
        },
      );

      it.each([
        ['already refunded', refunded],
        ['resolved after selection', refund],
      ] as const)('checks the ledger independently on refresh (%s)', async (_, row) => {
        paymentRows = [row];
        const origin = await selectCase();
        paymentResponse = () => Response.json(unposted);
        const html = await render(origin);
        expectClosed(html);
        expect(html).toContain(reported);
        expect(html).toContain(unverified);
        expect(html).not.toContain(posted);
        expect(detailTimes(html)).toEqual([decidedAt]);
        const fields = getFormFields(html, refreshPayment);
        expect(fields).toEqual(origin);
        expect(toHistory(html)).toEqual(origin);
        expect(walletReads.map(({ url }) => url.pathname)).toEqual(ownerPaths);

        paymentRows = [];
        paymentResponse = () => Response.json(refunded);
        const verified = await render(fields);
        expectClosed(verified, origin);
        expect(verified).toContain(reported);
        expect(verified).toContain(posted);
        expect(verified).not.toContain(unverified);
        expect(verified).not.toContain('<form');
        expect(detailTimes(verified)).toEqual([decidedAt, refunded.refundJournalPostedAt]);
        expect(toHistory(verified)).toEqual(origin);
        expect(requests.map(({ url }) => url.pathname)).toEqual([
          detailPath(0),
          DISCLOSURE,
          detailPath(0),
          DISCLOSURE,
        ]);
        expect(walletReads.map(({ url }) => url.pathname)).toEqual([...ownerPaths, ...ownerPaths]);
      });

      it.each([
        ['REFUNDED_NOT_REVERSED', reported],
        ['REFUND_DECLINED_RELEASE_PENDING', 'درگاه درخواست بازپرداخت را رد کرده است.'],
        ['REFUND_REQUESTED', 'درخواست بازپرداخت در حال بررسی است.'],
        ['REFUND_UNKNOWN', 'نتیجهٔ بازپرداخت هنوز مشخص نیست.'],
        [null, 'نتیجهٔ بازپرداخت هنوز مشخص نیست.'],
      ] as const)(
        'uses the owner outcome, never the closure or history row (%s)',
        async (failureReason, message) => {
          const origin = await selectCase();
          paymentResponse = () => Response.json({ ...refund, failureReason });
          const html = await render(origin);
          expectClosed(html);
          expect(html).toContain(message);
          if (message !== reported) expect(html).not.toContain(reported);
          expect(html).toContain(unverified);
          expect(detailTimes(html)).toEqual([decidedAt]);
          expect(getFormFields(html, refreshPayment)).toEqual(origin);
        },
      );

      it.each([
        { organizationId: 'ORG-B' },
        { sourceReference: 'PAY-OTHER' },
        { grossAmountMinor: '9007199254740992' },
      ])('withholds posting proof for an unrelated credit (%j)', async (mismatch) => {
        const origin = await selectCase();
        creditResponse = () => Response.json({ ...originalCredit(refunded), ...mismatch });
        const html = await render(origin);
        expectClosed(html);
        expect(html).toContain(reported);
        expect(html).toContain(unverified);
        expect(html).not.toContain(posted);
        expect(detailTimes(html)).toEqual([decidedAt]);
        expect(getFormFields(html, refreshPayment)).toEqual(origin);
      });

      it.each(mismatchedPayments)(
        'refuses a replaced or regressed payment (%j)',
        async (mismatch) => {
          paymentRows = [refunded];
          const origin = await selectCase();
          paymentResponse = () => Response.json({ ...refunded, ...mismatch });
          const html = await render(origin);
          expectClosed(html);
          expectRefusedCase(html, origin, 'اطلاعات این پرداخت قابل تأیید نیست');
          expect(html).not.toContain('نتیجهٔ درگاه پرداخت');
          expect(detailTimes(html)).toEqual([decidedAt]);
          expect(walletReads.map(({ url }) => url.pathname)).toEqual([walletPath, paymentPath]);
        },
      );

      it.each([401, 403, 404, 409])('stops a refused payment refresh on %i', async (status) => {
        const origin = await selectCase();
        paymentResponse = () => Response.json(unposted);
        const refresh = getFormFields(await render(origin), refreshPayment);
        walletReads = [];
        paymentResponse = () => Response.json({ ...refunded, organizationId: 'ORG-B' }, { status });
        const html = await render(refresh);
        expectClosed(html);
        expectRefusedCase(
          html,
          origin,
          status === 409 ? 'وضعیت فعلی پرداخت دریافت نشد' : 'اطلاعات این پرداخت در دسترس نیست.',
        );
        expect(html).not.toContain(reported);
        expect(detailTimes(html)).toEqual([decidedAt]);
        expect(walletReads.map(({ url }) => url.pathname)).toEqual([walletPath, paymentPath]);
      });

      it('stops at a foreign wallet before reading the payment', async () => {
        const origin = await selectCase();
        walletResponse = () => Response.json(walletFor('ORG-B'));
        const html = await render(origin);
        expectClosed(html);
        expectRefusedCase(html, origin, 'اطلاعات این پرداخت قابل تأیید نیست');
        expect(walletReads.map(({ url }) => url.pathname)).toEqual([walletPath]);
      });

      it.each(['wallet', 'payment'])(
        'keeps closure visible and rechecks authorization after a %s outage',
        async (source) => {
          const origin = await selectCase();
          const unavailable = (): Response => Response.json(refunded, { status: 503 });
          if (source === 'wallet') walletResponse = unavailable;
          else paymentResponse = unavailable;
          const html = await render(origin);
          expectClosed(html);
          expect(html).toContain('وضعیت فعلی پرداخت دریافت نشد');
          expect(html).toContain('UPSTREAM_503');
          expect(html).not.toContain('نتیجهٔ درگاه پرداخت');
          expect(detailTimes(html)).toEqual([decidedAt]);
          const retry = getFormFields(html, retryPayment);
          expect(retry).toEqual(origin);
          expect(walletReads.map(({ url }) => url.pathname)).toEqual(
            source === 'wallet' ? [walletPath] : [walletPath, paymentPath],
          );

          walletReads = [];
          walletResponse = () => Response.json(walletFor('ORG-A'));
          paymentResponse = () => Response.json(refunded);
          const recovered = await render(retry);
          expectClosed(recovered, origin);
          expect(recovered).toContain(reported);
          expect(recovered).toContain(posted);
          expect(recovered).not.toContain('<form');
          expect(detailTimes(recovered)).toEqual([decidedAt, refunded.refundJournalPostedAt]);
          expect(requests.map(({ url }) => url.pathname)).toEqual([
            detailPath(0),
            DISCLOSURE,
            detailPath(0),
            DISCLOSURE,
          ]);
          expect(walletReads.map(({ url }) => url.pathname)).toEqual(ownerPaths);
        },
      );

      it('rejects a mixed, unauthorized or foreign payment retry before any read', async () => {
        const origin = await selectCase();
        paymentResponse = () => Response.json({}, { status: 503 });
        const retry = getFormFields(await render(origin), retryPayment);
        walletReads = [];
        const beforeRetry = requests.length;
        expectRefusedCase(await render({ ...retry, paymentId: 'PAY-OTHER' }), origin, stale);
        actor = session('ORG-A', ['ORGANIZATION_ADMIN']);
        expectRefusedCase(await render(retry), origin, 'دسترسی ندارید');
        actor = session('ORG-B');
        expectRefusedCase(await render(retry), origin, stale);
        expect(requests).toHaveLength(beforeRetry);
        expect(walletReads).toEqual([]);
      });

      it('withholds all financial reads when simulation is no longer confirmed', async () => {
        const origin = await selectCase();
        paymentResponse = () => Response.json(unposted);
        const refresh = getFormFields(await render(origin), refreshPayment);
        walletReads = [];
        disclosure = { simulated: false };
        const html = await render(refresh);
        expect(detailTimes(html)).toEqual([decidedAt]);
        expect(html).not.toContain('نتیجهٔ درگاه پرداخت');
        expect(html).not.toContain('<form');
        expect(toHistory(html)).toEqual({});
        expect(walletReads).toEqual([]);
      });
    });

    it.each([
      ['absent task', { ...active, task: null, resolutions: [] }, missing],
      ['absent refund marker', { ...active, failureReason: null }, stale],
      ['other payment', detail(1), stale],
      ['other task kind', { ...active, task: detail(1).task }, stale],
      ['other legacy task', { ...active, task: { ...active.task, id: 'PRT_PAY-OTHER' } }, stale],
      [
        'task predates payment',
        { ...active, task: { ...active.task, createdAt: '2026-10-10T05:59:59.999Z' } },
        stale,
      ],
      ['other payment evidence', { ...active, resolutions: detail(1).resolutions }, malformed],
      [
        'empty evidence',
        { ...active, resolutions: [{ ...pending, evidenceReference: ' ' }] },
        malformed,
      ],
      ['missing closure', { ...done, task: { ...done.task, doneAt: null } }, stale],
      [
        'unrelated resolution',
        { ...done, task: { ...done.task, resolution: 'UNCREDITED_REFUNDED' } },
        stale,
      ],
      [
        'closure before escalation',
        { ...done, task: { ...done.task, escalatedAt: '2026-10-10T10:15:00.000100Z' } },
        stale,
      ],
      [
        'pending task with live proposal',
        { ...active, task: { ...active.task, status: 'PENDING' } },
        stale,
      ],
      ['unsettled proposal', { ...done, resolutions: [pending] }, stale],
    ] as const)('rejects inconsistent evidence (%s)', async (_, data, message) => {
      detailResponse = data;
      const html = await render(await fromWallet());
      expect(html).toContain(message);
      expect(html).not.toContain(readOnly);
      expect(html).not.toContain('<form');
      expect(requests.map(({ url }) => url.pathname)).toEqual([detailPath(0)]);
    });

    it('does not present a conflicting open or declined case for a refunded payment', async () => {
      paymentRows = [refunded];
      const target = await fromWallet();
      expect(await render(target)).toContain(stale);
      detailResponse = { ...done, task: { ...done.task, resolution: 'REFUND_DECLINED' } };
      expect(await render(target)).toContain(stale);
    });

    it.each([
      [401, 'دسترسی ندارید'],
      [403, 'دسترسی ندارید'],
      [404, missing],
      [409, malformed],
    ] as const)(
      'withholds the case and retry on a %i recheck without falling back to the queue',
      async (code, message) => {
        const recheck = getFormFields(await render(await fromWallet()), refreshLabel);
        detailStatus = code;
        const html = await render(recheck);
        expect(html).toContain(message);
        expect(html).not.toContain(payment.id);
        expect(html).not.toContain('<form');
        expect(html).not.toContain(recheck.refundCase!);
        expect(toHistory(html)).toEqual({});
        expect(requests.map(({ url }) => url.pathname)).toEqual([
          detailPath(0),
          DISCLOSURE,
          detailPath(0),
        ]);
      },
    );

    function disclosureRetry(html: string, origin: Record<string, string>): Record<string, string> {
      expect(html).toContain(readOnly);
      expect(html).toContain('وضعیت شبیه‌سازی پرداخت مشخص نیست');
      expect(html).not.toMatch(
        /حالت نمایشی|پولی جابه‌جا نمی‌شود|بازپرداخت تکمیل شد|مشاهدهٔ سند برگشت/,
      );
      expect(html).not.toContain(refreshLabel);
      expect(toHistory(html)).toEqual({});
      const retry = getFormFields(html, disclosureRetryLabel);
      expect(retry).toEqual(origin);
      expect(html.match(/<form\b/g)).toHaveLength(1);
      return retry;
    }

    function expectRefusedCase(html: string, retry: Record<string, string>, message: string): void {
      expect(html).toContain(message);
      expect(html).not.toContain('<form');
      expect(html).not.toContain(payment.id);
      expect(html).not.toContain(retry.refundCase!);
      expect(toHistory(html)).toEqual({});
    }

    it('restores only the selected payment after repeated disclosure failures and confirmed simulation', async () => {
      const { origin } = await laterCase();
      walletReads = [];
      detailResponse = waiting;
      disclosure = Response.json({ simulated: true }, { status: 503 });
      const retry = disclosureRetry(await render(origin), origin);
      detailResponse = done;
      useUnpostedRefund();
      const closed = await render(retry);
      expect(closed).toContain('بسته شدن پرونده به معنی تأیید تسویه نیست.');
      const again = disclosureRetry(closed, origin);
      expect(walletReads).toEqual([]);

      disclosure = { simulated: true };
      const recovered = await render(again);
      expect(recovered).toContain('پولی جابه‌جا نمی‌شود');
      expect(getFormFields(recovered, refreshPayment)).toEqual(origin);
      expect(recovered).not.toContain('بازپرداخت تکمیل شد');
      const target = toHistory(recovered);
      expect(target).toEqual(origin);
      expect(walletReads.map(({ url }) => url.pathname)).toEqual(ownerPaths);
      expect(requests.map(({ url }) => url.pathname)).toEqual([
        detailPath(0),
        DISCLOSURE,
        detailPath(0),
        DISCLOSURE,
        detailPath(0),
        DISCLOSURE,
      ]);

      walletReads = [];
      paymentRows = [];
      paymentResponse = () =>
        Response.json({ ...refunded, refundJournal: 'UNVERIFIED', refundJournalPostedAt: null });
      const history = await wallet(target);
      expect(back(history)).toEqual(origin);
      expect(history).not.toMatch(/بازپرداخت تکمیل شد|مشاهدهٔ سند برگشت/);
      expect(walletReads.filter(({ url }) => url.pathname === paymentPath)).toHaveLength(1);
    });

    it.each([true, false])(
      'gates active case refresh and payment return on simulated=%s after a disclosure retry',
      async (confirmed) => {
        const origin = await fromWallet();
        disclosure = {};
        const retry = disclosureRetry(await render(origin), origin);
        disclosure = { simulated: confirmed };
        const html = await render(retry);
        expect(html).toContain(readOnly);
        expect(html).not.toContain(disclosureRetryLabel);
        expect(toHistory(html)).toEqual(confirmed ? origin : {});
        if (confirmed) expect(getFormFields(html, refreshLabel)).toEqual(origin);
        else expect(html).not.toContain('<form');
      },
    );

    it.each([401, 403])('stops a disclosure retry on case owner denial (%i)', async (code) => {
      const origin = await fromWallet();
      disclosure = {};
      const retry = disclosureRetry(await render(origin), origin);
      disclosure = { simulated: true };
      detailStatus = code;
      expectRefusedCase(await render(retry), retry, 'دسترسی ندارید');
      expect(requests.map(({ url }) => url.pathname)).toEqual([
        detailPath(0),
        DISCLOSURE,
        detailPath(0),
      ]);
    });

    it('rechecks the resolver, role and tenant before reading a case on disclosure retry', async () => {
      actor = asResolver();
      const origin = await fromWallet();
      disclosure = {};
      const retry = disclosureRetry(await render(origin), origin);
      disclosure = { simulated: true };
      actor = asResolver('USR-OTHER');
      expectRefusedCase(await render({ ...retry, ctx: pageContext(actor) }), retry, stale);
      actor = session('ORG-A', ['ORGANIZATION_ADMIN']);
      expectRefusedCase(await render(retry), retry, 'دسترسی ندارید');
      actor = session('ORG-B');
      expectRefusedCase(await render(retry), retry, stale);
      expect(requests.map(({ url }) => url.pathname)).toEqual([detailPath(0), DISCLOSURE]);
    });

    it('rejects an expired disclosure retry before requesting owner data again', async () => {
      const target = await fromWallet();
      disclosure = {};
      const retry = disclosureRetry(await render(target), target);
      disclosure = { simulated: true };
      const time = jest.spyOn(Date, 'now').mockReturnValue(afterCaseExpiry(target));
      try {
        expectRefusedCase(await render(retry), retry, stale);
        expect(requests.map(({ url }) => url.pathname)).toEqual([detailPath(0), DISCLOSURE]);
      } finally {
        time.mockRestore();
      }
    });

    it('does not offer or follow links without existing reconciliation access', async () => {
      const target = await fromWallet();
      actor = session('ORG-A', ['ORGANIZATION_ADMIN']);
      expect(await wallet({})).not.toContain(label);
      const denied = await render(target);
      expect(denied).toContain('دسترسی ندارید');
      expect(denied).not.toContain(reselectLabel);
      expect(requests).toEqual([]);
    });

    it('binds links to the operator and the current login', async () => {
      const target = await fromWallet();
      for (const other of [
        { ...actor, subject: 'USR-2' },
        { ...actor, csrfToken: 'rotated' },
      ]) {
        actor = other;
        expect(await render({ ...target, ctx: pageContext(actor) })).toContain(stale);
      }
      expect(requests).toEqual([]);
    });

    it('rejects foreign, forged, mixed and repeated selections before any reconciliation read', async () => {
      const target = await fromWallet();
      const token = target.refundCase!;
      const invalid: Record<string, string | string[]>[] = [
        { refundCase: token },
        { ...target, refundCase: token + 'x' },
        { ...target, refundCase: [token, token] },
        { ...target, refundCase: '' },
        { ...target, kind: 'REFUND' },
      ];
      for (const params of invalid) expect(await render(params)).toContain(stale);
      actor = session('ORG-B');
      expect(await wallet({})).not.toContain(label);
      expect(await render({ ...target, ctx: pageContext(actor) })).toContain(stale);
      expect(requests).toEqual([]);
    });
  });

  function back(html: string): Record<string, string> {
    return follow(html, 'بازگشت به پروندهٔ بازپرداخت', '/wallet/reconciliation#refund-detail');
  }

  function refreshFields(html: string, label = recheckRefund): Record<string, string> {
    const fields = getFormFields(html, label, '/wallet#payment-history');
    expect(fields).not.toHaveProperty('paymentId');
    expect(fields.refundSelection).toBeDefined();
    return fields;
  }

  it('rejects a repeated payment cursor before resolving a signed review and scopes its restart', async () => {
    const { target } = await openCase();
    requests = [];
    const html = await wallet({
      ...target,
      pendingRefund: 'true',
      paymentCursor: ['PAY-OLD', 'PAY-OTHER'],
      paymentView: 'reversal',
    });
    expect(requests).toEqual([]);
    expect(walletReads.some(({ url }) => url.pathname.startsWith('/v1/payment-intents'))).toBe(
      false,
    );
    expect(walletReads.some(({ url }) => url.pathname === creditPath)).toBe(false);
    expect(html).not.toMatch(/refundSelection|PAY-|private-|id="payment-reversal"/);
    const restart = follow(html, 'نمایش سوابق از ابتدا', '/wallet#payment-history');
    expect(restart).toEqual({ ctx: pageContext(actor), pendingRefund: 'true' });

    actor = session('ORG-B');
    const switched = await wallet(restart);
    const history = walletReads.filter(({ url }) => url.pathname === '/v1/payment-intents');
    expect(history.map(({ url }) => url.search)).toEqual(['?limit=11']);
    expect(switched).not.toMatch(/refundSelection|PAY-|private-|id="payment-reversal"/);
    expect(requests).toEqual([]);
  });

  it('opens the exact off-page payment and returns to the selected filtered review after refresh', async () => {
    const { origin, target } = await openCase();
    expect(origin).toMatchObject({
      kind: 'REFUND',
      awaitingReview: 'true',
      cursor: expect.any(String),
    });
    const html = await wallet(target);
    expect(html).toContain(payment.id);
    expect(html).toContain(formatMoney(payment.amountMinor));
    expect(html).toContain('ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.');
    expect(html).not.toMatch(
      /سند برگشت این پرداخت در دفتر کل ثبت شد|بازپرداخت تکمیل شد|TXN-A|private-/,
    );
    expect(walletReads.slice(-2).map(({ url }) => url.pathname)).toEqual([paymentPath, creditPath]);
    expect(back(html)).toEqual(origin);
    const fields = refreshFields(html);
    expect(fields).toEqual({ ...target, paymentRefresh: 'true', paymentView: 'reversal' });
    const refreshed = await wallet(fields);
    expect(refreshed).not.toContain('id="payment-reversal"');
    expect(refreshed).toContain(payment.id);
    expect(back(refreshed)).toEqual(origin);
    creditResponse = () => Response.json(originalCredit(payment));
    const opened = await wallet(refreshFields(refreshed));
    expect(opened).toContain('id="payment-reversal"');
    expect(back(opened)).toEqual(origin);
    expect(await render(back(refreshed), true)).toContain('پیشنهاد در انتظار تأیید برای پرداخت');
  });

  async function checkVerifiedReversal(
    origin: Record<string, string>,
    target: Record<string, string>,
  ): Promise<void> {
    creditResponse = () => Response.json(originalCredit(payment));
    const link = follow(await wallet(target), 'مشاهدهٔ سند برگشت', '/wallet#payment-reversal');
    expect(link).toEqual({ ...target, paymentView: 'reversal' });
    const opened = await wallet(link);
    expect(opened).toContain('id="payment-reversal"');
    expect(opened).not.toContain('private-');
    expect(back(opened)).toEqual(origin);
    expect(refreshFields(opened, 'به‌روزرسانی وضعیت')).toEqual({ ...link, paymentRefresh: 'true' });
    expect(follow(opened, 'بستن جزئیات سند برگشت', '/wallet#payment-history')).toEqual(target);

    const posting = follow(
      opened,
      'مشاهدهٔ تراکنش اصلی افزایش موجودی',
      `/transactions/${payment.transactionId}`,
    );
    expect(Object.keys(posting).sort()).toEqual(['ctx', 'from', 'paymentReturn']);
    const page = await TransactionPage({
      params: Promise.resolve({ id: payment.transactionId }),
      searchParams: Promise.resolve(posting),
    });
    const returned = follow(
      renderToStaticMarkup((page.props as { children: React.ReactNode }).children),
      'بازگشت به همین پرداخت',
      '/wallet#payment-reversal',
    );
    expect(returned).toEqual(link);

    // Queue membership must still hold on return from the posting.
    reviewResponse = empty;
    const count = walletReads.length;
    const stale = await wallet(returned);
    expect(stale).not.toMatch(/id="payment-reversal"|PAY-|TXN-A|بازپرداخت تکمیل شد/);
    expect(walletReads.slice(count).map(({ url }) => url.pathname)).not.toContain(paymentPath);
  }

  it('keeps the review selection opaque when opening and closing a verified reversal', async () => {
    const { origin, target } = await openCase();
    await checkVerifiedReversal(origin, target);
  });

  it('only offers the payment link on a detail with confirmed simulation disclosure', async () => {
    const list = await render();
    const label = 'مشاهدهٔ پرداخت در کیف پول';
    expect(list).not.toContain(label);
    const origin = selected(list);
    for (disclosure of [{ simulated: false }, {}]) {
      expect(await render(origin)).not.toContain(label);
    }
    disclosure = { simulated: true };
    const target = follow(await render(origin, true), label, '/wallet#payment-history');
    expect(back(await wallet(target))).toEqual(origin);
  });

  it('rechecks access on both refresh and return after a reviewer loses their role', async () => {
    const { target } = await openCase();
    const html = await wallet(target);
    const fields = refreshFields(html);
    const origin = back(html);
    const queueReads = requests.length;
    walletReads = [];
    actor = session('ORG-A', ['ORGANIZATION_ADMIN']);
    const refreshed = await wallet(fields);
    expect(refreshed).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
    expect(refreshed).not.toMatch(/PAY-|TXN-|private-|بازگشت به پرونده|id="payment-reversal"/);
    expect(walletReads.some(({ url }) => url.pathname.startsWith('/v1/payment-intents'))).toBe(
      false,
    );
    const denied = await render(origin);
    expect(denied).toContain('دسترسی ندارید');
    expect(denied).not.toMatch(/PAY-|<form|مشاهدهٔ پرداخت در کیف پول/);
    expect(requests).toHaveLength(queueReads);
  });

  it.each([{ id: 'PAY-OTHER' }, { organizationId: 'ORG-B' }, { walletId: 'WLT-B' }])(
    'rejects a mismatched payment without reading its transaction (%j)',
    async (mismatch) => {
      const { origin, target } = await openCase();
      paymentResponse = () => Response.json({ ...payment, ...mismatch });
      const html = await wallet(target);
      expect(html).toContain('اطلاعات این پرداخت قابل تأیید نیست');
      expect(html).not.toMatch(/PAY-|TXN-|private-|ORG-B|WLT-B/);
      expect(html).not.toContain(formatMoney(payment.amountMinor));
      expect(back(html)).toEqual(origin);
      expect(walletReads.at(-1)?.url.pathname).toBe(paymentPath);
    },
  );

  it.each([403, 404])(
    'retains the authorized return link when payment read returns %i',
    async (code) => {
      const { origin, target } = await openCase();
      paymentResponse = () => Response.json(payment, { status: code });
      const html = await wallet(target);
      expect(html).toContain('اطلاعات این پرداخت در دسترس نیست.');
      expect(html).not.toMatch(/PAY-|TXN-|private-|آخرین وضعیت پرداخت/);
      expect(html).not.toContain(formatMoney(payment.amountMinor));
      expect(back(html)).toEqual(origin);
      expect(walletReads.at(-1)?.url.pathname).toBe(paymentPath);
    },
  );

  it.each(['role', 'tenant', 'queue', 'case', 'removed', 'provider', 'cursor', 'mixed'])(
    'does not read the payment after losing the selected case or disclosure (%s)',
    async (change) => {
      const { target } = await openCase();
      if (change === 'role') actor = session('ORG-A', ['ORGANIZATION_ADMIN']);
      if (change === 'tenant') {
        actor = session('ORG-B');
        target.ctx = pageContext(actor);
      }
      if (change === 'queue') status = 403;
      if (change === 'case') detailStatus = 403;
      if (change === 'removed') reviewResponse = empty;
      if (change === 'provider') simulated = false;
      if (change === 'cursor') delete target.refundCursor;
      if (change === 'mixed') target.paymentId = 'PAY-OTHER';
      const html = await wallet(target);
      expect(html).toContain('اطلاعات پرداخت این پرونده در دسترس نیست.');
      expect(html).not.toMatch(/PAY-|TXN-|private-|بازگشت به پرونده/);
      expect(walletReads.some(({ url }) => url.pathname.startsWith('/v1/payment-intents'))).toBe(
        false,
      );
    },
  );
});

it('finds pending captures beyond the first page and carries kind through detail and refresh', async () => {
  reviewResponse = refundPage;
  const reviews = await render(switchScope(await render(), true));
  const controls = formParams(reviews, 'فیلتر نوع بازپرداخت');
  expect(controls).toEqual({ ctx: pageContext(actor), awaitingReview: 'true' });
  const kindButton = (html: string): string | undefined =>
    html
      .match(/<button [^>]*name="kind"[^>]*>/g)
      ?.find((button) => button.includes('value="UNCREDITED_REFUND"'));
  expect(kindButton(reviews)).toContain('aria-pressed="false"');
  const filter = { ...controls, kind: 'UNCREDITED_REFUND' };
  const captures = items.map((item, index) => ({
    ...item,
    id: 'PRT_PAY-CAPTURE-' + index,
    paymentIntentId: 'PAY-CAPTURE-' + index,
    kind: filter.kind,
  }));
  const boundary = captures.at(-1)?.id;
  reviewResponse = { items: captures, hasMore: true, nextCursor: boundary };
  const page = await render(filter);
  const query = '?limit=10&awaitingReview=true&kind=UNCREDITED_REFUND';
  expect(requests.at(-2)?.url.search).toBe(query);
  expect(page).toContain('PAY-CAPTURE-0');
  expect(page).not.toContain('PAY-FIRST-');
  expect(kindButton(page)).toContain('aria-pressed="true"');
  const next = paging(page);
  expect(next).toMatchObject(filter);
  reviewResponse = { ...empty, items: [items[1]] };
  detailResponse = detail(1);
  const link = selected(await render(next));
  expect(link).toMatchObject(next);
  const open = await render(link);
  expect(requests.at(-3)?.url.search).toBe(query + '&cursor=' + boundary);
  expect(open).toContain('پیشنهاد در انتظار تأیید برای پرداخت');
  expect(formParams(open, 'تازه‌سازی از ابتدای صف')).toEqual(filter);
  expect(formParams(open, 'فیلتر نوع بازپرداخت')).toEqual(controls);
  expect(formParams(open, 'فیلتر صف بازپرداخت‌ها')).toEqual({
    ctx: controls.ctx,
    kind: filter.kind,
  });
});

it('rejects invalid kinds and mismatched or foreign cursor and detail links before reading', async () => {
  const ctx = pageContext(actor);
  const mixed = await render();
  reviewResponse = refundPage;
  const filtered = await render({ ctx, kind: 'REFUND', awaitingReview: 'true' });
  const links = [paging(filtered), selected(filtered)];
  const count = requests.length;
  for (const kind of ['', 'refund', 'CAPTURE', ['REFUND', 'UNCREDITED_REFUND']]) {
    expect(await render({ ctx, kind })).toContain('دیگر معتبر نیست');
  }
  for (const link of [paging(mixed), selected(mixed)]) {
    expect(await render({ ...link, kind: 'REFUND' })).toContain('دیگر معتبر نیست');
  }
  for (const link of links) {
    expect(await render({ ...link, kind: 'UNCREDITED_REFUND' })).toContain('دیگر معتبر نیست');
    const withoutKind: Record<string, string> = { ...link };
    delete withoutKind.kind;
    expect(await render(withoutKind)).toContain('دیگر معتبر نیست');
  }
  actor = session('ORG-B');
  for (const link of links) {
    expect(await render({ ...link, ctx: pageContext(actor) })).toContain('دیگر معتبر نیست');
  }
  expect(requests).toHaveLength(count);
});

it('withholds mixed gateway results when a kind was requested', async () => {
  const html = await render({ ctx: pageContext(actor), kind: 'REFUND' });
  expect(html).toContain('دریافت صف بازپرداخت‌ها ممکن نشد');
  expect(html).not.toMatch(/PAY-A|name="cursor"/);
  expect(requests.map(({ url }) => url.search)).toEqual(['?limit=10&kind=REFUND']);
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

describe('retrying a reconciliation read', () => {
  const retryLabel = 'تلاش دوباره برای دریافت صف';

  async function failedRead(): Promise<Record<string, string>> {
    actor = asResolver();
    const filter = { ctx: pageContext(actor), awaitingReview: 'true', kind: 'REFUND' };
    reviewResponse = refundPage;
    const next = paging(await render(filter));
    reviewResponse = refundOnly;
    const link = selected(await render(next));
    expect(link).toMatchObject({ ...filter, cursor: next.cursor });
    status = 503;
    const count = requests.length;
    const html = await render({ ...link, paymentIntentId: 'private-id', ticket: 'private-ticket' });
    expect(requests.slice(count).map(({ url }) => url.pathname)).toEqual([QUEUE]);
    expect(html).toContain('دریافت صف بازپرداخت‌ها ممکن نشد');
    expect(html).not.toMatch(/PAY-|refund-detail|حالت نمایشی|دلیل رد پیشنهاد/);
    expect(formParams(html, 'تازه‌سازی از ابتدای صف')).toEqual(filter);
    const retry = getFormFields(html, retryLabel);
    expect(retry).toEqual(link);
    return retry;
  }

  it('restores the selected pending refund on the same filtered page after a 503', async () => {
    const retry = await failedRead();
    const failedUrl = requests.at(-1)!.url;
    expect(failedUrl.search).toBe(
      '?limit=10&awaitingReview=true&kind=REFUND&cursor=PRT_PAY-FIRST-9',
    );
    status = 200;
    const count = requests.length;
    const html = await render(retry, true);
    expect(requests.slice(count).map(({ url }) => url.pathname)).toEqual([
      QUEUE,
      detailPath(0),
      DISCLOSURE,
    ]);
    expect(requests[count]!.url.href).toBe(failedUrl.href);
    expect(html).toContain('پیشنهاد در انتظار تأیید برای پرداخت');
    expect(html).toContain('PAY-A-0');
    expect(html).toContain('حالت نمایشی');
    expect(html).toContain('دلیل رد پیشنهاد');
    expect(html).not.toContain(retryLabel);
  });

  it.each([
    [403, 'دسترسی ندارید'],
    [200, 'CONTRACT_MISMATCH'],
  ] as const)('withholds the case and actions on a rejected retry (%s)', async (code, message) => {
    const retry = await failedRead();
    status = code;
    if (code === 200) reviewResponse = { ...refundOnly, items: [items[0], items[1]] };
    const count = requests.length;
    const html = await render(retry);
    expect(requests.slice(count).map(({ url }) => url.pathname)).toEqual([QUEUE]);
    expect(html).toContain(message);
    expect(html).not.toContain(retryLabel);
    expect(html).not.toMatch(
      /PAY-|refund-detail|حالت نمایشی|دلیل رد پیشنهاد|name="(selection|cursor)"/,
    );
  });

  it('rejects the retry after an organization switch before reading the queue', async () => {
    const retry = await failedRead();
    actor = asResolver('USR-SECOND', 'ORG-B');
    status = 200;
    const count = requests.length;
    const html = await render(retry);
    expect(requests).toHaveLength(count);
    expect(html).toContain('دیگر معتبر نیست');
    expect(html).not.toContain(retryLabel);
    expect(html).not.toMatch(/PAY-|refund-detail|name="(selection|cursor)"/);
  });
});

it.each([
  ['REFUNDED', 'ارائه‌دهنده وجه را بازپرداخت کرده است'],
  ['DECLINED', 'ارائه‌دهنده درخواست بازپرداخت را رد کرده است'],
  ['NOT_REACHED', 'درخواست بازپرداخت به ارائه‌دهنده نرسیده است'],
] as const)(
  'presents %s only as a claim for either proposal status',
  async (providerOutcome, label) => {
    const queue = await render();
    expect(queue).not.toContain('طبق ادعای پیشنهاددهنده');
    const params = selected(queue);
    for (const [entry, badge] of [
      [pending, 'در انتظار تأیید'],
      [rejected, 'پیشنهاد رد شده'],
    ] as const) {
      const { status, proposedAt, decidedAt } = entry;
      detailResponse = { ...detail(), resolutions: [{ ...entry, providerOutcome }] };
      const result = await fetchRefundQueue(actor, { kind: 'valid', params });
      expect(result.kind === 'OK' && result.detail?.proposals).toEqual([
        { status, providerOutcome, proposedAt, decidedAt },
      ]);
      const html = await render(params, entry === rejected);
      expect(html).toContain('به معنی تأیید تسویه نیست');
      const rows = html.match(/<li\b[^>]*>.*?<\/li>/gs)?.filter((row) => row.includes(badge));
      expect(rows).toHaveLength(1);
      expect(rows?.[0]).toContain(`طبق ادعای پیشنهاددهنده، ${label}.`);
    }
  },
);

it('rereads the credited refund and its current proposals on every open', async () => {
  const params = selected(await render());
  const open = await render(params);
  expect(open).toContain('سابقهٔ پیشنهادها برای پرداخت');
  expect(open).toContain('در انتظار تأیید');
  expect(open).toContain(formatJalaliDateTime(proposedAt));
  expect(open).toContain('برای این مورد بازگشتی به صف ثبت نشده است');
  expect(open).not.toContain('زمان تصمیم');

  const later = '2026-10-10T10:30:00.000Z';
  detailResponse = {
    ...detail(),
    resolutions: [
      { ...pending, id: 'PRR_' + '2'.repeat(26), proposedAt: later },
      { ...rejected, providerOutcome: 'DECLINED' },
      {
        ...rejected,
        id: 'PRR_' + '3'.repeat(26),
        taskId: 'PRT_PAY-OLD',
        providerOutcome: 'REFUNDED',
      },
      earlier,
    ],
    requeues: [requeue],
  };
  const reread = await render(params);
  expect(reread).toContain(formatJalaliDateTime(later));
  expect(reread).toContain(formatJalaliDateTime(decidedAt));
  expect(reread.match(/پیشنهاد رد شده/g)).toHaveLength(1);
  expect(reread).toContain('ارائه‌دهنده درخواست بازپرداخت را رد کرده است');
  expect(reread).toContain('درخواست بازپرداخت به ارائه‌دهنده نرسیده است');
  const [current, history] = reread.split(earlierHeading);
  expect(current).not.toContain('ارائه‌دهنده وجه را بازپرداخت کرده است');
  expect(history).toContain('طبق ادعای پیشنهاددهنده، ارائه‌دهنده وجه را بازپرداخت کرده است');
  expect(history?.split('</ol>')[0]).not.toMatch(/زمان پیشنهاد|<form|<input|<button|<a /);
  expect(detailTimes(reread)).toEqual([
    later,
    proposedAt,
    decidedAt,
    earlier.decidedAt,
    requeue.createdAt,
  ]);
  expect(reread).not.toContain(formatJalaliDateTime(earlier.proposedAt));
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
  const firstReturn = '2026-10-10T07:15:00.000Z';
  const unrelated = '2026-10-10T08:45:00.000Z';
  detailResponse = {
    ...detail(),
    resolutions: [],
    requeues: [
      { ...requeue, id: 'PRQ_' + '2'.repeat(26), createdAt: firstReturn },
      { ...requeue, id: 'PRQ_' + '3'.repeat(26), taskId: items[1]!.id, createdAt: unrelated },
      requeue,
    ],
  };
  const result = await fetchRefundQueue(actor, { kind: 'valid', params });
  expect(result).toMatchObject({
    kind: 'OK',
    detail: { requeuedAt: [requeue.createdAt, firstReturn], proposals: [] },
  });
  expect(JSON.stringify(result)).not.toMatch(/private-|PRQ_|NOT_REACHED/);

  const html = await render(params, true);
  expect(html).toContain('پیشنهادی ثبت نشده است');
  expect(html).toContain('۲ بار به صف بررسی بازگشته است');
  expect(html).toContain(formatJalaliDateTime(requeue.createdAt));
  expect(html).toContain(formatJalaliDateTime(firstReturn));
  expect(detailTimes(html)).toEqual([requeue.createdAt, firstReturn]);
  expect(html).not.toContain(formatJalaliDateTime(unrelated));
  expect(html).toContain('name="ticket"');
});

it('cannot carry earlier decisions into another organization or a revoked role', async () => {
  detailResponse = { ...detail(), resolutions: [pending, earlier], requeues: [requeue] };
  const params = selected(await render());
  expect(detailTimes(await render(params))).toEqual([
    proposedAt,
    earlier.decidedAt,
    requeue.createdAt,
  ]);
  const count = requests.length;
  actor = session('ORG-B');
  for (const ctx of [params.ctx, pageContext(actor)]) {
    const html = await render({ ...params, ctx });
    expect(html).toContain('دیگر معتبر نیست');
    expect(detailTimes(html)).toEqual([]);
    expect(html).not.toContain('طبق ادعای پیشنهاددهنده');
    expect(html).not.toContain(formatJalaliDateTime(requeue.createdAt));
  }
  actor = session('ORG-A', ['OPERATOR']);
  const denied = await render({ ...params, ctx: pageContext(actor) });
  expect(denied).toContain('دسترسی ندارید');
  expect(detailTimes(denied)).toEqual([]);
  expect(denied).not.toContain(earlierHeading);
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
    const html = await render(params);
    expect(html).toContain('دیگر معتبر نیست');
    expect(html).not.toContain('طبق ادعای پیشنهاددهنده');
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
  { resolutions: [{ ...earlier, status: 'APPROVED' }], requeues: [requeue] },
])('discards stale detail after a concurrent change %#', async (change) => {
  const params = selected(await render());
  detailResponse = { ...detail(), ...change };
  const html = await render(params);
  expect(html).toContain('دیگر معتبر نیست');
  expect(html).not.toMatch(/PAY-|سابقهٔ پیشنهادها|name="cursor"|طبق ادعای پیشنهاددهنده/);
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
  { decidedAt: null },
  { decidedAt: '2026-10-10T07:59:00.000Z' },
  { decidedAt: '2026-10-10T08:31:00.000Z' },
  { decidedAt: escalatedAt },
  { proposedAt: '2026-10-10T06:59:00.000Z' },
  { decidedBy: ' ' },
  { decidedBy: earlier.proposedBy },
  { proposedBy: ' ' },
  { status: 'PENDING_APPROVAL', decidedAt: null, decidedBy: null, decisionReason: null },
  { decisionReason: null },
  { fourEyes: false },
  { paymentIntentId: 'PAY-B' },
  { id: pending.id },
])('withholds the entire case on inconsistent earlier decision %#', async (change) => {
  actor = asResolver();
  const params = selected(await render());
  detailResponse = {
    ...detail(),
    resolutions: [pending, { ...earlier, ...change }],
    requeues: [
      requeue,
      { ...requeue, id: 'PRQ_' + '2'.repeat(26), createdAt: '2026-10-10T08:45:00.000Z' },
    ],
  };
  const html = await render(params);
  expect(html).toContain('CONTRACT_MISMATCH');
  expect(html).not.toMatch(/PAY-|طبق ادعای پیشنهاددهنده/);
});

it.each([
  [earlier],
  [pending, pending],
  [{ ...pending, providerOutcome: 'private-invalid' }],
  [pending, { ...rejected, id: 'PRR_' + '2'.repeat(26), providerOutcome: null }],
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
  expect(html).not.toMatch(/PAY-|سابقهٔ پیشنهادها|طبق ادعای پیشنهاددهنده/);
});

it.each([
  [401, 'دسترسی ندارید'],
  [403, 'دسترسی ندارید'],
  [404, 'دیگر معتبر نیست'],
  [503, 'دریافت صف بازپرداخت‌ها ممکن نشد'],
] as const)('withholds queue and history on detail error %i', async (code, message) => {
  const params = selected(await render());
  detailResponse = { ...detail(), resolutions: [pending, earlier], requeues: [requeue] };
  detailStatus = code;
  const html = await render(params);
  expect(html).toContain(message);
  expect(html).not.toContain(earlierHeading);
  expect(html).not.toMatch(
    /PAY-|سابقهٔ پیشنهادها|name="cursor"|حالت نمایشی|طبق ادعای پیشنهاددهنده/,
  );
  expect(requests.at(-1)?.url.pathname).toBe(detailPath(0));
});

function statusForm(ticket: string): FormData {
  const check = new FormData();
  check.set('csrf', actor.csrfToken);
  check.set('statusTicket', ticket);
  return check;
}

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

  async function offeredForm(
    params: Record<string, string> = {},
    kind = receipt.kind,
  ): Promise<FormData> {
    const initial = detail();
    detailResponse = { ...initial, task: { ...initial.task, kind }, resolutions: [] };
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

  const record = { ...requeue, reason, requestedBy: 'USR-SECOND', createdAt: decidedAt };
  const recorded = { ...detail(), task: receipt, resolutions: [], requeues: [record] };
  const retried = {
    ...receipt,
    attempts: 1,
    lastOutcome: 'PROVIDER_OUTCOME_UNKNOWN',
    nextAttemptAt: '2026-10-10T10:16:00.000Z',
  };

  async function timedOutRequeue() {
    actor = asResolver();
    const form = await offeredForm();
    onRequeue = jest.fn(() => new Response(null, { status: 504 }));
    const lost = await submitRequeue(idle, form);
    expect(lost).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    response = empty;
    detailResponse = recorded;
    form.delete('confirm');
    form.set('checkRequeue', '1');
    return { lost, form };
  }

  function originalReceipt(form: FormData) {
    return {
      operation: 'requeue',
      submissionId: form.get('submission'),
      paymentIntentId: recorded.paymentIntentId,
      requeueId: record.id,
      taskId: receipt.id,
      kind: receipt.kind,
      taskCreatedAt: receipt.createdAt,
      escalatedAt,
    };
  }

  it('recovers the original command repeatedly after another escalation without relying on current detail', async () => {
    const { lost, form } = await timedOutRequeue();
    detailResponse = {
      ...recorded,
      task: { ...detail().task, escalatedAt: retried.nextAttemptAt },
    };
    onReceipt = () => new Response(null, { status: 504 });
    const held = await submitRequeue(lost, form);
    expect(held).toEqual({ ...lost, checked: true });

    onReceipt = () => Response.json(originalReceipt(form));
    const before = requests.length;
    for (const previous of [held, lost]) {
      const recovered = await submitRequeue(previous, form);
      expect(recovered).toEqual({
        kind: 'REQUEUE_CONFIRMED',
        submissionId: form.get('submission'),
        statusTicket: expect.any(String),
      });
      if (recovered.kind !== 'REQUEUE_CONFIRMED') throw new Error('missing receipt');
      const payload = Buffer.from(recovered.statusTicket.split('.')[0]!, 'base64url').toString();
      for (const value of [
        recorded.paymentIntentId,
        receipt.id,
        record.id,
        record.requestedBy,
        'ORG-A',
        reason,
      ]) {
        expect(payload).not.toContain(JSON.stringify(value));
      }
      expect(payload).not.toMatch(/"(paymentIntentId|taskId|requeueId|requestedBy|reason)":/);
      expect(await submitRequeue(recovered, form)).toEqual({ kind: 'STALE' });
    }
    expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([
      DISCLOSURE,
      REQUEUE_RECEIPT,
      DISCLOSURE,
      REQUEUE_RECEIPT,
    ]);
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it('keeps the original request after a disconnected or incomplete receipt read', async () => {
    const { lost, form } = await timedOutRequeue();
    detailStatus = 503;
    onReceipt = () => {
      throw new TypeError('private transport error');
    };
    const held = await submitRequeue(lost, form);
    expect(held).toEqual({ ...lost, checked: true });
    onReceipt = () => new Response('{"operation":"requeue",');
    expect(await submitRequeue(held, form)).toEqual(held);
    onReceipt = () => Response.json(originalReceipt(form));
    expect(await submitRequeue(held, form)).toMatchObject({
      kind: 'REQUEUE_CONFIRMED',
      submissionId: form.get('submission'),
    });
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it.each([
    { operation: 'propose' },
    { submissionId: 'other-key' },
    { paymentIntentId: items[1]!.paymentIntentId },
    { requeueId: receipt.id },
    { taskId: items[1]!.id },
    { kind: 'UNCREDITED_REFUND' },
    { taskCreatedAt: proposedAt },
    { escalatedAt: proposedAt },
    { reason: 'private' },
  ])('does not confirm a mismatched receipt %j even if history matches', async (change) => {
    const { lost, form } = await timedOutRequeue();
    onReceipt = () => Response.json({ ...originalReceipt(form), ...change });
    expect(await submitRequeue(lost, form)).toMatchObject({
      kind: 'REQUEUE_RECORDED',
      recordedAt: record.createdAt,
    });
    detailStatus = 403;
    expect(await submitRequeue(lost, form)).toEqual({ ...lost, checked: true });
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404, 409, 503])(
    'retains the held key after receipt HTTP %i with no history',
    async (code) => {
      const { lost, form } = await timedOutRequeue();
      onReceipt = () => Response.json(originalReceipt(form), { status: code });
      detailResponse = { ...recorded, requeues: [] };
      expect(await submitRequeue(lost, form)).toEqual({ ...lost, checked: true });
      expect(onRequeue).toHaveBeenCalledTimes(1);
    },
  );

  describe('follow-up from the receipt after leaving the queue', () => {
    const unavailable = { kind: 'UNAVAILABLE' };
    const active = { ...recorded, task: retried, failureReason: 'REFUND_UNKNOWN' };
    const doneAt = '2026-10-10T10:17:00.000Z';
    const completed = {
      ...recorded,
      failureReason: null,
      task: {
        ...retried,
        status: 'DONE',
        resolution: 'REFUNDED',
        resolvedBy: 'worker',
        doneAt,
      },
    };
    const capturedAt = '2026-10-10T06:00:00.000Z';
    const payment = {
      ...postedPayment,
      createdAt: capturedAt,
      capturedAt,
      refundedAt: '2026-10-10T10:17:00.050Z',
      refundJournalPostedAt: '2026-10-10T10:17:00.020Z',
    };
    const credit = originalCredit(payment);
    const closed = {
      ...completed,
      task: { ...completed.task, resolution: 'REFUND_DECLINED' },
    };
    const captured = {
      ...payment,
      status: 'CAPTURED',
      refundedAt: null,
      refundJournal: null,
      refundJournalPostedAt: null,
    };

    async function confirmedReceipt(kind = receipt.kind) {
      actor = asResolver();
      response = { ...empty, items: [{ ...items[0]!, kind }] };
      const form = await offeredForm({}, kind);
      onRequeue = jest.fn(() => Response.json({ ...receipt, kind }));
      const result = await submitRequeue(idle, form);
      if (result.kind !== 'CONFIRMED' || !result.statusTicket) throw new Error('missing receipt');
      const ticket = result.statusTicket;
      const payload = Buffer.from(ticket.split('.')[0]!, 'base64url').toString();
      expect(payload).not.toMatch(/PAY-|PRT_|USR-|private-|ORG-A/);
      expect(payload).not.toContain(reason);
      response = empty;
      detailResponse = active;
      return { form, ticket, check: statusForm(ticket) };
    }

    function loadEvidence(outcome: 'POSTED' | 'CLOSED'): void {
      const posted = outcome === 'POSTED';
      detailResponse = posted ? completed : closed;
      evidenceReads.set(walletPath, walletFor('ORG-A'));
      evidenceReads.set(paymentPath, posted ? payment : captured);
      evidenceReads.set(creditPath, credit);
    }

    it('requires the receipted requeue and independently verified postings for a recovered command', async () => {
      const { lost, form } = await timedOutRequeue();
      onReceipt = () => Response.json(originalReceipt(form));
      const result = await submitRequeue(lost, form);
      if (result.kind !== 'REQUEUE_CONFIRMED') throw new Error('missing receipt');
      const check = statusForm(result.statusTicket);
      const before = requests.length;
      loadEvidence('POSTED');
      detailResponse = { ...completed, requeues: [{ ...record, id: 'PRQ_' + '2'.repeat(26) }] };
      expect(await refreshRequeueStatus(check)).toEqual(unavailable);
      expect(requests.at(-1)?.url.pathname).toBe(detailPath(0));
      detailResponse = completed;
      evidenceReads.set(paymentPath, {
        ...payment,
        refundJournal: null,
        refundJournalPostedAt: null,
      });
      expect(await refreshRequeueStatus(check)).toEqual(unavailable);
      loadEvidence('POSTED');
      expect(await refreshRequeueStatus(check)).toEqual({
        kind: 'POSTED',
        doneAt,
        postedAt: payment.refundJournalPostedAt,
        progress: 'REFUNDED',
      });
      expect(requests.slice(before).every(({ init }) => init.method === 'GET')).toBe(true);
      expect(onRequeue).toHaveBeenCalledTimes(1);
    });

    it.each(['POSTED', 'CLOSED'] as const)(
      'retains the wallet origin and queue position after %s',
      async (outcome) => {
        actor = asResolver();
        const ctx = pageContext(actor);
        const walletOrigin = walletQueueOrigin(
          actor,
          payment.walletId,
          {},
          { paymentId: payment.id },
        );
        if (!walletOrigin) throw new Error('missing wallet origin');
        const path = '/wallet/reconciliation';
        response = newerPage;
        const second = paging(await render({ ctx, walletOrigin }));
        response = middle;
        const third = paging(await render(second));
        expect(third).toMatchObject({ walletOrigin, queueTrail: expect.any(String) });
        response = first;
        detailResponse = { ...detail(), resolutions: [] };
        const opened = await render(selected(await render(third)), true);
        const resume = follow(opened, 'ادامهٔ رسیدگی در زبانهٔ جدید', path);
        expect(resume).toEqual(third);
        expect(opened.match(/مشاهدهٔ پرداخت در کیف پول/g)).toHaveLength(1);
        const form = decisionForm(opened);
        form.set('reason', reason);
        form.set('confirm', 'requeue');
        onRequeue = jest.fn(() => Response.json(receipt));
        const result = await submitRequeue(idle, form);
        if (result.kind !== 'CONFIRMED' || !result.statusTicket) throw new Error('missing receipt');
        response = { ...empty, items: items.slice(1) };
        loadEvidence(outcome);
        expect(await refreshRequeueStatus(statusForm(result.statusTicket))).toMatchObject({
          kind: outcome,
        });
        const resumed = await render(resume);
        expect(follow(resumed, 'صفحهٔ قبل', path)).toEqual(second);
        expect(follow(resumed, 'بازگشت به کیف پول', '/wallet#payment-history')).toEqual({
          ctx,
          walletOrigin,
        });
        expect(onRequeue).toHaveBeenCalledTimes(1);
      },
    );

    it('only reads the exact case on duplicate refresh, then verifies both postings before reporting reversal', async () => {
      const { check } = await confirmedReceipt();
      const before = requests.length;
      const initial = { ...receipt, nextAttemptAt: '2026-10-10T10:14:59.999Z' };
      for (const task of [initial, retried, retried]) {
        detailResponse = { ...active, task };
        expect(await refreshRequeueStatus(check)).toEqual({
          kind: 'PENDING',
          attempts: task.attempts,
          nextAttemptAt: task.nextAttemptAt,
        });
      }
      loadEvidence('POSTED');
      expect(await refreshRequeueStatus(check)).toEqual({
        kind: 'POSTED',
        doneAt,
        postedAt: payment.refundJournalPostedAt,
        progress: 'REFUNDED',
      });
      const readCase = [DISCLOSURE, detailPath(0)];
      expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([
        ...readCase,
        ...readCase,
        ...readCase,
        ...readCase,
        walletPath,
        paymentPath,
        creditPath,
      ]);
      expect(onRequeue).toHaveBeenCalledTimes(1);
    });

    it('binds a recovered receipt to its record and distinguishes a declined refund from a reversal', async () => {
      const { lost, form } = await timedOutRequeue();
      const result = await submitRequeue(lost, form);
      if (result.kind !== 'REQUEUE_RECORDED') throw new Error('missing history');
      const check = statusForm(result.statusTicket);
      detailResponse = { ...closed, requeues: [{ ...record, createdAt: proposedAt }] };
      expect(await refreshRequeueStatus(check)).toEqual(unavailable);
      loadEvidence('CLOSED');
      const before = requests.length;
      expect(await refreshRequeueStatus(check)).toEqual({
        kind: 'CLOSED',
        doneAt,
        progress: 'CAPTURED',
      });
      expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([
        DISCLOSURE,
        detailPath(0),
        walletPath,
        paymentPath,
        creditPath,
      ]);
      expect(onRequeue).toHaveBeenCalledTimes(1);
    });

    it('keeps only closure on denied, unrelated or conflicting payment reads and retries the same receipt', async () => {
      const { check } = await confirmedReceipt();
      const before = requests.length;
      const invalid = [
        [walletPath, new Response(null, { status: 403 })],
        [paymentPath, new Response(null, { status: 403 })],
        [creditPath, new Response(null, { status: 403 })],
        [walletPath, walletFor('ORG-B')],
        [paymentPath, { ...captured, organizationId: 'ORG-B' }],
        [paymentPath, { ...captured, walletId: 'WLT-B' }],
        [paymentPath, { ...captured, id: items[1]!.paymentIntentId }],
        [creditPath, { ...credit, sourceReference: items[1]!.paymentIntentId }],
        [paymentPath, { ...captured, failureReason: 'REFUNDED_NOT_REVERSED' }],
        [paymentPath, payment],
      ] as const;
      for (const [path, data] of invalid) {
        loadEvidence('CLOSED');
        evidenceReads.set(path, data);
        expect(await refreshRequeueStatus(check)).toEqual({
          kind: 'CLOSED',
          doneAt,
          progress: null,
        });
      }
      loadEvidence('CLOSED');
      expect(await refreshRequeueStatus(check)).toEqual({
        kind: 'CLOSED',
        doneAt,
        progress: 'CAPTURED',
      });
      expect(requests.slice(before).every(({ init }) => init.method === 'GET')).toBe(true);
      expect(onRequeue).toHaveBeenCalledTimes(1);
    });

    it('never reports a wallet reversal for a refund without an original credit', async () => {
      const kind = 'UNCREDITED_REFUND';
      const { check } = await confirmedReceipt(kind);
      const before = requests.length;
      const failureReason = 'CAPTURED_REFUND_UNKNOWN';
      detailResponse = { ...active, failureReason, task: { ...retried, kind } };
      expect(await refreshRequeueStatus(check)).toMatchObject({ kind: 'PENDING' });
      detailResponse = {
        ...completed,
        failureReason,
        task: { ...completed.task, kind, resolution: 'UNCREDITED_REFUNDED' },
      };
      expect(await refreshRequeueStatus(check)).toEqual({ kind: 'CLOSED', doneAt });
      expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([
        DISCLOSURE,
        detailPath(0),
        DISCLOSURE,
        detailPath(0),
      ]);
      expect(onRequeue).toHaveBeenCalledTimes(1);
    });

    it('withholds status on unavailable, inconsistent or superseded case reads and allows a later read', async () => {
      const { check } = await confirmedReceipt();
      for (detailStatus of [401, 403, 404, 503])
        expect(await refreshRequeueStatus(check)).toEqual(unavailable);
      detailStatus = 200;
      for (detailResponse of [
        {},
        { ...active, paymentIntentId: items[1]!.paymentIntentId },
        { ...active, requeues: [] },
        { ...active, requeues: [{ ...record, reason: 'different' }] },
        { ...active, requeues: [{ ...record, requestedBy: 'USR-OTHER' }] },
        { ...active, task: { ...retried, escalatedAt: proposedAt } },
        { ...active, task: { ...receipt, nextAttemptAt: receipt.createdAt } },
        { ...active, task: { ...retried, nextAttemptAt: proposedAt } },
        { ...active, failureReason: null },
        { ...completed, resolutions: [pending] },
        { ...completed, task: { ...completed.task, doneAt: proposedAt } },
        { ...completed, task: { ...completed.task, resolvedBy: null } },
        { ...completed, failureReason: 'REFUND_UNKNOWN' },
      ])
        expect(await refreshRequeueStatus(check)).toEqual(unavailable);
      detailResponse = active;
      expect(await refreshRequeueStatus(check)).toMatchObject({ kind: 'PENDING' });
      expect(onRequeue).toHaveBeenCalledTimes(1);
    });

    it('never promotes an unverified, unrelated or earlier journal or credit to a posted reversal', async () => {
      const { check } = await confirmedReceipt();
      const invalid = [
        [walletPath, new Response(null, { status: 401 })],
        [paymentPath, new Response(null, { status: 403 })],
        [creditPath, new Response(null, { status: 503 })],
        [walletPath, walletFor('ORG-B')],
        [paymentPath, { ...payment, walletId: 'WLT-B' }],
        [paymentPath, { ...payment, id: items[1]!.paymentIntentId }],
        [paymentPath, { ...payment, refundJournal: 'UNVERIFIED' }],
        [paymentPath, { ...payment, refundJournalPostedAt: null }],
        [paymentPath, { ...payment, refundJournalPostedAt: proposedAt }],
        [creditPath, { ...credit, organizationId: 'ORG-B' }],
        [creditPath, { ...credit, sourceReference: items[1]!.paymentIntentId }],
        [
          creditPath,
          { ...credit, grossAmountMinor: '9007199254740992', netAmountMinor: '9007199254740992' },
        ],
      ] as const;
      for (const [path, data] of invalid) {
        loadEvidence('POSTED');
        evidenceReads.set(path, data);
        expect(await refreshRequeueStatus(check)).toEqual(unavailable);
      }
      expect(onRequeue).toHaveBeenCalledTimes(1);
    });

    it('refuses an expired receipt before reading case or payment data', async () => {
      const { ticket, check } = await confirmedReceipt();
      const before = requests.length;
      const body = Buffer.from(ticket.split('.')[0]!, 'base64url').toString('utf8');
      const { exp } = JSON.parse(body) as { exp: number };
      const time = jest.spyOn(Date, 'now').mockReturnValue(exp * 1000 + 1);
      try {
        expect(await refreshRequeueStatus(check)).toEqual(unavailable);
        expect(requests).toHaveLength(before);
      } finally {
        time.mockRestore();
      }
    });

    it('rejects write fields, swapped tickets, CSRF, session, role, actor, tenant and disclosure changes', async () => {
      const { form, ticket, check } = await confirmedReceipt();
      const before = requests.length;
      jest.mocked(currentSession).mockResolvedValueOnce(null);
      expect(await refreshRequeueStatus(check)).toEqual(unavailable);
      for (const key of [
        'confirm',
        'reason',
        'csrf',
        'ticket',
        'statusTicket',
        'paymentIntentId',
      ]) {
        const duplicate = statusForm(ticket);
        duplicate.append(key, 'extra');
        expect(await refreshRequeueStatus(duplicate)).toEqual(unavailable);
      }
      const wrongCsrf = statusForm(ticket);
      wrongCsrf.set('csrf', 'wrong');
      expect(await refreshRequeueStatus(wrongCsrf)).toEqual(unavailable);
      expect(await refreshRequeueStatus(statusForm(String(form.get('ticket'))))).toEqual(
        unavailable,
      );
      expect(await refreshRequeueStatus(statusForm(ticket + 'x'))).toEqual(unavailable);
      form.set('ticket', ticket);
      expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
      for (actor of [
        asResolver('USR-OTHER'),
        asResolver('USR-SECOND', 'ORG-B'),
        asResolver('USR-SECOND', 'ORG-A', []),
        { ...asResolver(), subject: 'USR-OTHER' },
        { ...asResolver(), csrfToken: 'new-login' },
      ])
        expect(await refreshRequeueStatus(statusForm(ticket))).toEqual(unavailable);
      expect(requests).toHaveLength(before);
      actor = asResolver();
      disclosure = { simulated: false };
      expect(await refreshRequeueStatus(check)).toEqual(unavailable);
      expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([DISCLOSURE]);
      expect(onRequeue).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    receipt,
    retried,
    { ...retried, lastOutcome: 'PROVIDER_UNREACHABLE', attempts: 2 },
    { ...retried, lastOutcome: 'PROVIDER_NOT_FOUND_UNCERTAIN' },
    { ...retried, lastOutcome: 'APPLY_FAILED' },
  ])(
    'reports only matching history when the original receipt is absent ($lastOutcome)',
    async (task) => {
      const { lost, form } = await timedOutRequeue();
      const before = requests.length;
      detailResponse = {
        ...recorded,
        task,
        resolutions: [earlier],
        requeues: [record, { ...requeue, id: 'PRQ_' + '2'.repeat(26) }],
      };
      expect(await submitRequeue(lost, form)).toEqual({
        kind: 'REQUEUE_RECORDED',
        statusTicket: expect.any(String),
        recordedAt: record.createdAt,
        submissionId: form.get('submission'),
      });
      expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([
        DISCLOSURE,
        REQUEUE_RECEIPT,
        detailPath(0),
      ]);
      expect(onRequeue).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['missing record', { requeues: [] }],
    ['foreign record', { requeues: [{ ...record, taskId: items[1]!.id }] }],
    ['uncounted retry', { task: { ...retried, attempts: 0 } }],
    ['unknown outcome', { task: { ...retried, lastOutcome: 'private' } }],
    ['inconsistent reset', { task: { ...retried, lastOutcome: 'REQUEUED' } }],
    ['completed refund', { task: { ...retried, status: 'DONE' } }],
    ['resolved task', { task: { ...retried, resolution: 'REFUNDED' } }],
    ['later escalation', { task: { ...retried, escalatedAt: proposedAt } }],
    ['another task', { task: { ...retried, id: items[1]!.id } }],
    ['foreign payment', { paymentIntentId: items[1]!.paymentIntentId }],
    ['foreign actor', { requeues: [{ ...record, requestedBy: 'USR-OTHER' }] }],
    ['different reason', { requeues: [{ ...record, reason: 'private' }] }],
    ['same instant as escalation', { requeues: [{ ...record, createdAt: escalatedAt }] }],
    ['duplicate decision', { resolutions: [rejected, rejected] }],
    [
      'foreign decision',
      { resolutions: [{ ...rejected, paymentIntentId: items[1]!.paymentIntentId }] },
    ],
    ['missing decision time', { resolutions: [{ ...rejected, decidedAt: null }] }],
    ['reversed decision times', { resolutions: [{ ...rejected, decidedAt: escalatedAt }] }],
    ['later decision', { resolutions: [{ ...rejected, decidedAt: retried.nextAttemptAt }] }],
    ['open proposal', { resolutions: [pending] }],
    [
      'competing entry',
      { requeues: [record, { ...requeue, id: 'PRQ_' + '2'.repeat(26), createdAt: proposedAt }] },
    ],
  ])('does not infer a requeue from a worker retry with %s', async (_label, change) => {
    const { lost, form } = await timedOutRequeue();
    detailResponse = { ...recorded, task: retried, ...change };
    expect(await submitRequeue(lost, form)).toEqual({ ...lost, checked: true });
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['replacement task', { task: { ...receipt, id: items[1]!.id } }],
    ['new escalation', { task: { ...receipt, escalatedAt: proposedAt } }],
    ['different creation', { task: { ...receipt, createdAt: requeue.createdAt } }],
    ['another payment', { paymentIntentId: items[1]!.paymentIntentId }],
    ['unsettled task', { task: detail().task }],
    ['pending proposal', { resolutions: [pending] }],
    ['no history', { requeues: [] }],
    ['another task history', { requeues: [{ ...record, taskId: items[1]!.id }] }],
    ['another actor', { requeues: [{ ...record, requestedBy: 'private-other' }] }],
    ['another reason', { requeues: [{ ...record, reason: 'private-other' }] }],
    ['earlier escalation', { requeues: [{ ...record, createdAt: requeue.createdAt }] }],
    ['invalid history id', { requeues: [{ ...record, id: 'private' }] }],
    ['duplicate history', { requeues: [record, record] }],
    ['conflicting history', { requeues: [record, { ...record, id: 'PRQ_' + '2'.repeat(26) }] }],
    ['malformed history', { requeues: [null] }],
  ])('keeps the original send unresolved after %s', async (_label, change) => {
    const { lost, form } = await timedOutRequeue();
    detailResponse = { ...recorded, ...change };
    expect(await submitRequeue(lost, form)).toEqual({ ...lost, checked: true });
    expect(requests.at(-1)?.url.pathname).toBe(detailPath(0));
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it('recovers a lost reply from scoped history after the filtered page expires and a lookup is denied', async () => {
    actor = asResolver();
    response = refundPage;
    const next = paging(await render({ ctx: pageContext(actor), kind: 'REFUND' }));
    response = refundOnly;
    const form = await offeredForm(next);
    onRequeue = jest.fn(() => {
      response = empty;
      detailResponse = recorded;
      throw new TypeError('response lost');
    });
    const lost = await submitRequeue(idle, form);
    expect(lost).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });

    // A second tab can no longer traverse the original queue boundary.
    status = 400;
    expect(await render(next)).toContain('دیگر معتبر نیست');
    expect(requests.at(-1)?.url.searchParams.get('cursor')).toBe(newerPage.nextCursor);
    const before = requests.length;
    form.delete('confirm');
    form.set('checkRequeue', '1');
    detailStatus = 401;
    const denied = await submitRequeue(lost, form);
    expect(denied).toEqual({ ...lost, checked: true });

    detailStatus = 200;
    expect(await submitRequeue(denied, form)).toEqual({
      kind: 'REQUEUE_RECORDED',
      statusTicket: expect.any(String),
      recordedAt: record.createdAt,
      submissionId: form.get('submission'),
    });
    expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([
      DISCLOSURE,
      REQUEUE_RECEIPT,
      detailPath(0),
      DISCLOSURE,
      REQUEUE_RECEIPT,
      detailPath(0),
    ]);
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it('does not disclose a denied detail or drop the held key, even across repeated checks', async () => {
    const { lost, form } = await timedOutRequeue();
    detailStatus = 403;
    const denied = await submitRequeue(lost, form);
    expect(denied).toEqual({ ...lost, checked: true });
    expect(requests.at(-1)?.url.pathname).toBe(detailPath(0));
    detailStatus = 200;
    expect(await submitRequeue(denied, form)).toMatchObject({ kind: 'REQUEUE_RECORDED' });
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it('checks the held key, CSRF, ticket, identity, tenant, role and disclosure before detail', async () => {
    const { lost, form } = await timedOutRequeue();
    const before = requests.length;
    const unresolved = { ...lost, checked: true };
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'INVALID' });
    for (const field of ['submission', 'csrf', 'ticket', 'checkRequeue', 'confirm']) {
      const original = form.get(field);
      form.set(field, field === 'confirm' ? 'requeue' : 'invalid');
      expect(await submitRequeue(lost, form)).toEqual(unresolved);
      if (original === null) form.delete(field);
      else form.set(field, original);
    }
    for (actor of [
      asResolver('USR-OTHER'),
      asResolver('USR-SECOND', 'ORG-B'),
      asResolver('USR-SECOND', 'ORG-A', []),
      { ...asResolver(), csrfToken: 'new-login' },
    ]) {
      form.set('csrf', actor.csrfToken);
      expect(await submitRequeue(lost, form)).toEqual(unresolved);
    }
    expect(requests).toHaveLength(before);
    actor = asResolver();
    form.set('csrf', actor.csrfToken);
    disclosure = { simulated: false };
    expect(await submitRequeue(lost, form)).toEqual(unresolved);
    expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([DISCLOSURE]);
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it('withholds requeue if the displayed claim changes on the same rejection', async () => {
    detailResponse = { ...detail(), resolutions: [rejected] };
    const form = decisionForm(await render(selected(await render()), true));
    form.set('reason', reason);
    form.set('confirm', 'requeue');
    detailResponse = { ...detail(), resolutions: [{ ...rejected, providerOutcome: 'REFUNDED' }] };
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'STALE' });
    expect(requests.at(-1)?.url.pathname).toBe(detailPath(0));
  });

  it('rechecks the signed cursor and leaves the final authorization decision to economic', async () => {
    response = refundPage;
    const next = paging(await render({ ctx: pageContext(actor), kind: 'REFUND' }));
    response = refundOnly;
    const form = await offeredForm(next);
    onRequeue = () =>
      Response.json({ code: 'INSUFFICIENT_ROLE', message: 'private-refusal' }, { status: 403 });
    expect(await submitRequeue(idle, form)).toEqual({ kind: 'REFUSED', reason: 'ACCESS' });
    expect(requests.at(-3)?.url.searchParams.get('kind')).toBe('REFUND');
    expect(requests.at(-3)?.url.searchParams.get('cursor')).toBe(newerPage.nextCursor);
    expect(requests.at(-2)?.url.pathname).toBe(detailPath(0));
    expect(requests.at(-1)?.url.pathname).toBe(REQUEUE);
  });

  it('recovers a committed requeue from the case if the original confirmation is submitted again', async () => {
    actor = asResolver();
    const form = await offeredForm();
    onRequeue = jest.fn(() => {
      detailResponse = recorded;
      response = empty;
      throw new TypeError('response lost');
    });
    const lost = await submitRequeue(idle, form);
    expect(lost).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    const before = requests.length;
    const recovered = await submitRequeue(lost, form);
    expect(recovered).toEqual({
      kind: 'REQUEUE_RECORDED',
      statusTicket: expect.any(String),
      recordedAt: record.createdAt,
      submissionId: form.get('submission'),
    });
    expect(await submitRequeue(recovered, form)).toEqual({ kind: 'STALE' });
    expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([
      DISCLOSURE,
      REQUEUE_RECEIPT,
      detailPath(0),
    ]);
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it('holds an in-progress requeue under its original identity until a separate history check', async () => {
    actor = asResolver();
    const form = await offeredForm();
    const pending = {
      kind: 'IN_PROGRESS',
      submissionId: String(form.get('submission')),
      correlationId: 'COR-WAIT',
      retryAfterSeconds: 1,
      values: { reason: 'private-reason' },
    } as const;
    const held = {
      kind: 'UNCONFIRMED',
      submissionId: pending.submissionId,
      correlationId: pending.correlationId,
    };
    const before = requests.length;
    const result = await submitRequeue(pending, form);
    expect(result).toEqual(held);
    form.set('submission', 'another-key');
    expect(await submitRequeue(pending, form)).toEqual(held);
    expect(await submitRequeue({ ...pending, correlationId: '<private>' }, form)).toEqual({
      ...held,
      correlationId: '-',
    });
    expect(requests).toHaveLength(before);

    form.set('submission', pending.submissionId);
    form.delete('confirm');
    form.set('checkRequeue', '1');
    detailResponse = recorded;
    expect(await submitRequeue(result, form)).toMatchObject({
      kind: 'REQUEUE_RECORDED',
      submissionId: pending.submissionId,
      recordedAt: record.createdAt,
    });
    expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([
      DISCLOSURE,
      REQUEUE_RECEIPT,
      detailPath(0),
    ]);
  });

  it('rejects a second confirmation after a requeue receipt without dispatching again', async () => {
    actor = asResolver();
    const form = await offeredForm();
    onRequeue = jest.fn(() => Response.json(receipt));
    const confirmed = await submitRequeue(idle, form);
    expect(confirmed.kind).toBe('CONFIRMED');
    const before = requests.length;
    expect(await submitRequeue(confirmed, form)).toEqual({ kind: 'STALE' });
    expect(requests).toHaveLength(before);
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it('keeps repeated confirmations read-only when the case is unchanged or denied', async () => {
    actor = asResolver();
    const form = await offeredForm();
    onRequeue = jest.fn(() => new Response(null, { status: 504 }));
    const lost = await submitRequeue(idle, form);
    expect(lost).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    let held = lost;
    for (detailStatus of [200, 403, 200]) {
      const before = requests.length;
      held = await submitRequeue(held, form);
      expect(requests.slice(before).map(({ url }) => url.pathname)).toEqual([
        DISCLOSURE,
        REQUEUE_RECEIPT,
        detailPath(0),
      ]);
      expect(held).toEqual({ ...lost, checked: true });
    }
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it('does not trust a checked flag or changed credentials on a repeated confirmation', async () => {
    const { lost, form } = await timedOutRequeue();
    const held = { ...lost, checked: true };
    const before = requests.length;
    form.delete('checkRequeue');
    form.set('confirm', 'requeue');
    for (const field of ['submission', 'csrf', 'ticket', 'confirm']) {
      const original = form.get(field)!;
      form.append(field, original);
      expect(await submitRequeue(held, form)).toMatchObject(lost);
      form.set(field, original);
    }
    for (actor of [
      asResolver('USR-OTHER'),
      asResolver('USR-SECOND', 'ORG-B'),
      asResolver('USR-SECOND', 'ORG-A', []),
    ]) {
      form.set('csrf', actor.csrfToken);
      expect(await submitRequeue(held, form)).toMatchObject(lost);
    }
    expect(requests).toHaveLength(before);
    expect(onRequeue).toHaveBeenCalledTimes(1);
  });

  it('replays the same key in an independent tab unaware of the first tab’s lost response', async () => {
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
    // A lagging queue read still offers this escalation in the other tab.
    expect(await submitRequeue(idle, tab)).toMatchObject({ kind: 'CONFIRMED' });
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
    expect(await submitRequeue(lost, form)).toEqual({ ...lost, checked: true });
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
    retried,
    { attempts: 1 },
    { lastOutcome: null },
    { resolution: 'private-resolution' },
  ])('never confirms a mismatched receipt %j', async (change) => {
    const form = await offeredForm();
    onRequeue = () => Response.json({ ...receipt, ...change });
    expect(await submitRequeue(idle, form)).toMatchObject({ kind: 'UNCONFIRMED' });
  });
});

function asResolver(
  uid = 'USR-SECOND',
  organization = 'ORG-A',
  roles = ['UNION_ADMIN'],
): WebSession {
  return {
    ...session(organization, roles),
    accessToken: actingAccessToken(organization, roles, { rasta_uid: uid }),
  };
}

function boundReceipt(
  form: FormData,
  operation: 'propose' | 'reject',
  recordedAt: string,
): Record<string, string> {
  return {
    operation,
    submissionId: String(form.get('submission')),
    paymentIntentId: pending.paymentIntentId,
    resolutionId: pending.id,
    recordedAt,
  };
}

async function checkUnchangedDecision(
  form: FormData,
  operation: 'propose' | 'reject',
  lost: Awaited<ReturnType<typeof submitProposal>>,
): Promise<void> {
  const submit = operation === 'propose' ? submitProposal : submitRejection;
  const unknown = { ...lost, checked: true };
  const eligible = await submit(lost, form);
  expect(eligible).toEqual({ ...unknown, retryAllowed: true });
  const count = requests.length;
  jest.mocked(currentSession).mockResolvedValueOnce(null);
  expect(await submit(eligible, form)).toEqual(unknown);
  const key = String(form.get('submission'));
  form.set('submission', 'x'.repeat(43));
  expect(await submit(eligible, form)).toEqual(unknown);
  form.set('submission', key);
  expect(requests).toHaveLength(count);
  detailStatus = 503;
  expect(await submit(eligible, form)).toEqual(unknown);
  detailStatus = 200;
}

async function checkReceiptGuards(
  form: FormData,
  operation: 'propose' | 'reject',
  lost: Awaited<ReturnType<typeof submitProposal>>,
  recordedAt: string,
  resolver: string,
): Promise<void> {
  const submit = operation === 'propose' ? submitProposal : submitRejection;
  const proof = boundReceipt(form, operation, recordedAt);
  const unknown = { ...lost, checked: true };
  const count = requests.length;
  form.set('submission', 'x'.repeat(43));
  expect(await submit(lost, form)).toEqual(unknown);
  form.set('submission', proof.submissionId!);
  form.set('confirm', operation);
  expect(await submit(lost, form)).toEqual(unknown);
  form.delete('confirm');
  form.append('checkResolution', '1');
  expect(await submit(lost, form)).toEqual(unknown);
  form.set('checkResolution', '1');
  form.set('csrf', 'wrong');
  expect(await submit(lost, form)).toEqual(unknown);
  const original = actor;
  for (actor of [
    asResolver('USR-OTHER'),
    asResolver(resolver, 'ORG-B'),
    { ...original, csrfToken: 'new-login' },
  ]) {
    form.set('csrf', actor.csrfToken);
    expect(await submit(lost, form)).toEqual(unknown);
    expect(requests).toHaveLength(count);
  }
  actor = original;
  form.set('csrf', actor.csrfToken);
  expect(requests).toHaveLength(count);

  // Even an exact history match is insufficient without a bound service receipt.
  for (const response of [
    Response.json({ ...proof, submissionId: 'x'.repeat(43) }),
    Response.json({ ...proof, operation: operation === 'reject' ? 'propose' : 'reject' }),
    Response.json({ ...proof, paymentIntentId: items[1]!.paymentIntentId }),
    Response.json({ ...proof, resolutionId: 'PRR_' + '2'.repeat(26) }),
    Response.json({ ...proof, recordedAt: escalatedAt }),
    Response.json({ ...proof, evidenceReference: pending.evidenceReference }),
    Response.json({ code: 'INSUFFICIENT_ROLE', message: pending.reason }, { status: 403 }),
    new Response(null, { status: 404 }),
    new Response(null, { status: 409 }),
    new Response(null, { status: 504 }),
  ]) {
    onReceipt = jest.fn(() => response);
    expect(await submit(lost, form)).toEqual(unknown);
    expect(onReceipt).toHaveBeenCalledTimes(1);
  }
  onReceipt = jest.fn(() => Response.json(proof));
}

describe('second resolver rejection', () => {
  const resolver = 'USR-SECOND';
  const idle = { kind: 'IDLE' } as const;
  const receipt = { ...rejected, decidedBy: resolver, decisionReason: rejectionReason };

  beforeEach(() => {
    actor = asResolver();
  });

  async function rejectionForm(
    filtered = true,
    filter: Record<string, string> = {},
  ): Promise<FormData> {
    const all = await render();
    const params = selected(
      filtered ? await render({ ...switchScope(all, true), ...filter }) : all,
    );
    const html = await render(params, true);
    expect(html).toContain('دلیل رد پیشنهاد');
    expect(html).toContain('وضعیت مسدودی تغییر نمی‌کند');
    expect(html).not.toMatch(/بازگرداندن به صف بررسی|value="approve"|USR-SECOND/);
    const form = decisionForm(html);
    expect(
      Buffer.from(String(form.get('ticket')).split('.')[0]!, 'base64url').toString(),
    ).not.toMatch(/PAY-A-|PRT_|PRR_|private-|USR-SECOND|NOT_REACHED/);
    form.set('reason', '  ' + rejectionReason + '  ');
    form.set('confirm', 'reject');
    return form;
  }

  describe('continuing the queue after a verified review on a later page', () => {
    const label = 'ادامهٔ رسیدگی در زبانهٔ جدید';
    const retry = 'تلاش دوباره برای دریافت صف';
    const start = QUEUE + '?limit=10&awaitingReview=true&kind=REFUND';
    const later = start + '&cursor=' + refundPage.nextCursor;

    async function reviewLastRow(): Promise<Record<string, string>> {
      const target = await offPageReview();
      const html = await render({ ...target, history: 'all' }, true);
      const link = html.match(/<a\b[^>]*>.*?<\/a>/gs)?.find((anchor) => anchor.includes(label));
      expect(link).toContain('target="_blank"');
      expect(link).toContain('rel="noopener noreferrer"');
      const continuation = follow(html, label, '/wallet/reconciliation');
      expect(continuation).toEqual({
        ctx: pageContext(actor),
        kind: 'REFUND',
        awaitingReview: 'true',
        cursor: target.cursor,
      });
      const form = decisionForm(html);
      form.set('reason', rejectionReason);
      form.set('confirm', 'reject');
      onReject = jest.fn(() => Response.json(receipt));
      expect(await submitRejection(idle, form)).toEqual({ kind: 'CONFIRMED' });
      return continuation;
    }

    function readsAfterReview(): string[] {
      expect(onReject).toHaveBeenCalledTimes(1);
      const write = requests.findIndex(({ url }) => url.pathname === REJECT);
      expect(write).toBeGreaterThan(-1);
      return requests.slice(write + 1).map(({ url }) => url.pathname + url.search);
    }

    it('restarts an empty page once and binds the next case to the fresh filtered page', async () => {
      const continuation = await reviewLastRow();
      onQueue = (url) => Response.json(url.searchParams.has('cursor') ? empty : refundPage);
      const resumed = await render(continuation);
      expect(readsAfterReview()).toEqual([later, start, DISCLOSURE]);
      expect(resumed).toContain('ابتدای صف با همان فیلترها');
      expect(resumed).not.toContain('PAY-A-0');
      const next = selected(resumed);
      expect(next).toEqual({
        ctx: pageContext(actor),
        awaitingReview: 'true',
        kind: 'REFUND',
        selection: expect.any(String),
      });
      const { id, paymentIntentId } = refundPage.items[0]!;
      const path = '/v1/payment-intents/' + paymentIntentId + '/reconciliation';
      evidenceReads.set(path, {
        ...detail(),
        paymentIntentId,
        task: { ...detail().task, id },
        resolutions: [{ ...pending, taskId: id, paymentIntentId }],
      });
      expect(await render(next, true)).toContain('دلیل رد پیشنهاد');
      expect(readsAfterReview()).toEqual([later, start, DISCLOSURE, start, path, DISCLOSURE]);
    });

    it('keeps the signed position while the same filtered page still has work', async () => {
      const continuation = await reviewLastRow();
      reviewResponse = { ...empty, items: [refundPage.items[0]] };
      const resumed = await render(continuation);
      expect(selected(resumed)).toMatchObject(continuation);
      expect(resumed).not.toContain('ابتدای صف با همان فیلترها');
      expect(readsAfterReview()).toEqual([later, DISCLOSURE]);
    });

    it('rejects a continuation replayed across filters or organizations before any read', async () => {
      const continuation = await reviewLastRow();
      const stale = 'دیگر معتبر نیست';
      expect(await render({ ...continuation, kind: 'UNCREDITED_REFUND' })).toContain(stale);
      expect(await render({ ...continuation, awaitingReview: 'false' })).toContain(stale);
      actor = asResolver(resolver, 'ORG-B');
      expect(await render(continuation)).toContain(stale);
      expect(await render({ ...continuation, ctx: pageContext(actor) })).toContain(stale);
      expect(readsAfterReview()).toEqual([]);
    });

    it('retries only the failed read at each boundary without replaying the decision', async () => {
      const continuation = await reviewLastRow();
      status = 503;
      const unavailable = await render(continuation);
      expect(readsAfterReview()).toEqual([later]);
      const retryLater = getFormFields(unavailable, retry);
      expect(retryLater).toEqual(continuation);
      onQueue = (url) =>
        url.searchParams.has('cursor') ? Response.json(empty) : Response.json({}, { status: 503 });
      const failedRestart = await render(retryLater);
      expect(failedRestart).not.toMatch(/ابتدای صف با همان فیلترها|پیشنهادی در انتظار تأیید نیست/);
      expect(readsAfterReview()).toEqual([later, later, start]);
      const retryStart = getFormFields(failedRestart, retry);
      expect(retryStart).toEqual({
        ctx: pageContext(actor),
        kind: 'REFUND',
        awaitingReview: 'true',
      });
      onQueue = undefined;
      status = 200;
      reviewResponse = refundPage;
      expect(await render(retryStart)).toContain('PAY-FIRST-0');
      expect(readsAfterReview()).toEqual([later, later, start, start, DISCLOSURE]);
    });

    it.each([false, true])('stops at a forbidden read (restart %s)', async (restart) => {
      const continuation = await reviewLastRow();
      onQueue = (url) =>
        restart && url.searchParams.has('cursor')
          ? Response.json(empty)
          : Response.json({}, { status: 403 });
      const denied = await render(continuation);
      expect(denied).toContain('دسترسی ندارید');
      expect(denied).not.toMatch(/<form|PAY-|ابتدای صف با همان فیلترها|ادامهٔ رسیدگی/);
      expect(readsAfterReview()).toEqual(restart ? [later, start] : [later]);
    });
  });

  it('keeps the first rejection read-only after re-escalation and targets only the new proposal', async () => {
    const firstEscalation = '2026-10-10T07:30:00.000Z';
    response = { ...empty, items: [{ ...items[0]!, escalatedAt: firstEscalation }] };
    detailResponse = {
      ...detail(),
      task: { ...detail().task, escalatedAt: firstEscalation, nextAttemptAt: firstEscalation },
      resolutions: [
        {
          ...pending,
          id: earlier.id,
          proposedAt: earlier.proposedAt,
          providerOutcome: earlier.providerOutcome,
        },
      ],
    };
    const stale = await rejectionForm(false);

    response = first;
    detailResponse = { ...detail(), resolutions: [earlier], requeues: [requeue] };
    const params = selected(await render());
    const result = await fetchRefundQueue(actor, { kind: 'valid', params });
    expect(result).toMatchObject({
      kind: 'OK',
      detail: { proposals: [], rejection: null, requeue: { escalatedAt } },
    });
    expect(result.kind === 'OK' && result.detail?.earlierRejections).toEqual([
      { providerOutcome: earlier.providerOutcome, decidedAt: earlier.decidedAt },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/private-|PRR_|PRQ_/);
    const reopened = await render(params, true);
    expect(reopened).toContain(earlierHeading);
    expect(reopened).toContain('به معنی تأیید تسویه نیست');
    expect(reopened).not.toContain('دلیل رد پیشنهاد');
    expect(detailTimes(await render(params, true))).toEqual([earlier.decidedAt, requeue.createdAt]);

    detailResponse = { ...detail(), resolutions: [pending, earlier], requeues: [requeue] };
    onReject = jest.fn(() => Response.json(receipt));
    expect(await submitRejection(idle, stale)).toEqual({ kind: 'STALE' });
    expect(onReject).not.toHaveBeenCalled();
    const fresh = await rejectionForm(false);
    expect(await submitRejection(idle, fresh)).toEqual({ kind: 'CONFIRMED' });
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(requests.at(-1)?.url.pathname).toBe(REJECT);
  });

  it('sends only a reason to reject the selected proposal and requires a matching decision', async () => {
    reviewResponse = refundOnly;
    const form = await rejectionForm(true, { kind: 'REFUND' });
    onReject = jest.fn(() => Response.json(receipt));
    expect(await submitRejection(idle, form)).toEqual({ kind: 'CONFIRMED' });
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(requests.at(-3)?.url.searchParams.get('kind')).toBe('REFUND');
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

  it('checks a timed-out rejection by its bound reference without resubmitting or exposing evidence', async () => {
    const form = await rejectionForm();
    form.set('reason', rejectionReason.replace('\n', '\r\n'));
    onReject = jest.fn(() => new Response(null, { status: 504 }));
    const lost = await submitRejection(idle, form);
    expect(lost).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    form.set('reason', rejectionReason);
    form.delete('confirm');
    form.set('checkResolution', '1');
    await checkUnchangedDecision(form, 'reject', lost);
    const record = receipt;
    for (const resolutions of [
      [{ ...pending, evidenceReference: 'private-other' }],
      [{ ...record, status: 'APPROVED' }],
      [{ ...record, decidedBy: 'USR-OTHER' }],
      [{ ...record, evidenceReference: 'private-other' }],
      [record, record],
    ]) {
      detailResponse = { ...detail(), resolutions };
      expect(await submitRejection(lost, form)).toEqual({ ...lost, checked: true });
    }
    detailResponse = { ...detail(), resolutions: [record] };
    const count = requests.length;
    actor = asResolver(resolver, 'ORG-A', ['OPERATOR']);
    expect(await submitRejection(lost, form)).toEqual({ ...lost, checked: true });
    expect(requests).toHaveLength(count);
    actor = asResolver(resolver);
    await checkReceiptGuards(form, 'reject', lost, record.decidedAt, resolver);
    expect(await submitRejection(lost, form)).toEqual({
      kind: 'RESOLUTION_RECORDED',
      recordedAt: record.decidedAt,
      submissionId: form.get('submission'),
    });
    expect(onReceipt).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledTimes(1);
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
    onReceipt = () => Response.json(boundReceipt(form, 'reject', receipt.decidedAt));
    expect(await submitRejection(lost, form)).toEqual({
      kind: 'CONFIRMED',
      submissionId: form.get('submission'),
    });
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(requests.at(-1)?.url.pathname).toBe(REJECT + '/receipt');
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

describe('simulated refund proposal', () => {
  const idle = { kind: 'IDLE' } as const;
  const resolver = 'USR-FIRST';
  const open = { ...detail(), failureReason: 'REFUND_UNKNOWN', resolutions: [] };
  const receipt = { ...pending, proposedBy: resolver };
  const label = 'ثبت پیشنهاد بازپرداخت';

  beforeEach(() => {
    actor = asResolver(resolver);
    detailResponse = open;
  });

  async function proposalForm(params: Record<string, string> = {}): Promise<FormData> {
    const html = await render(selected(await render(params)), true);
    const markup =
      html.match(/<form[^>]*aria-label="ثبت پیشنهاد بازپرداخت"[\s\S]*?<\/form>/)?.[0] ?? '';
    expect(markup).toContain('شناسهٔ مدرک');
    expect(markup).toMatch(/<input(?=[^>]*name="evidenceReference")[^>]* required=/);
    expect(markup).toMatch(/<select(?=[^>]*name="providerOutcome")[^>]* required=/);
    expect(markup).not.toContain(resolver);
    const form = decisionForm(markup);
    form.set('confirm', 'propose');
    for (const [field, value] of Object.entries(observation)) form.set(field, ' ' + value + ' ');
    form.set('providerOutcome', observation.providerOutcome);
    return form;
  }

  it('requires a new review after the same task escalates again and submits just once', async () => {
    const stale = await proposalForm();
    proposalEscalation = new Date(Date.parse(escalatedAt) + 1).toISOString();
    response = {
      ...first,
      items: items.map((item, index) =>
        index === 0 ? { ...item, escalatedAt: proposalEscalation } : item,
      ),
    };
    const next = { ...open, task: { ...open.task, escalatedAt: proposalEscalation } };
    detailResponse = next;
    onPropose = jest.fn(() => {
      detailResponse = { ...next, resolutions: [receipt] };
      return Response.json(receipt);
    });
    expect(await submitProposal(idle, stale)).toEqual({ kind: 'STALE' });
    expect(onPropose).not.toHaveBeenCalled();
    const fresh = await proposalForm();
    expect(fresh.get('submission')).not.toBe(stale.get('submission'));
    expect(await submitProposal(idle, fresh)).toEqual({ kind: 'CONFIRMED' });
    onReceipt = () => Response.json(boundReceipt(fresh, 'propose', receipt.proposedAt));
    expect(await submitProposal(idle, fresh)).toEqual({ kind: 'CONFIRMED' });
    expect(onPropose).toHaveBeenCalledTimes(1);
  });

  it('creates only one pending proposal across tabs, with no approval, balance write or evidence echo', async () => {
    response = refundOnly;
    const form = await proposalForm({ ctx: pageContext(actor), kind: 'REFUND' });
    const tab = await proposalForm();
    expect(tab.get('submission')).toBe(form.get('submission'));
    form.set('paymentIntentId', items[1]!.paymentIntentId);
    form.set('fourEyes', 'false');
    onPropose = jest.fn(() => {
      detailResponse = { ...open, resolutions: [receipt] };
      return Response.json(receipt);
    });
    expect(await submitProposal(idle, form)).toEqual({ kind: 'CONFIRMED' });
    onReceipt = () => Response.json(boundReceipt(tab, 'propose', receipt.proposedAt));
    expect(await submitProposal(idle, tab)).toEqual({ kind: 'CONFIRMED' });
    tab.set('evidenceReference', 'private-other');
    expect(await submitProposal(idle, tab)).toEqual({ kind: 'CONFLICT' });
    expect(onPropose).toHaveBeenCalledTimes(1);
    const history = await render(selected(await render()));
    expect(history).toContain('در انتظار تأیید');
    expect(history).not.toContain(label);
  });

  it('replays the same key and body when the first request did not reach economic', async () => {
    const form = await proposalForm();
    const keys: (string | null)[] = [];
    onPropose = (init) => {
      keys.push(new Headers(init.headers).get('idempotency-key'));
      return keys.length === 1 ? new Response(null, { status: 504 }) : Response.json(receipt);
    };
    const lost = await submitProposal(idle, form);
    expect(lost.kind).toBe('UNCONFIRMED');
    expect(await submitProposal(lost, form)).toEqual({
      kind: 'CONFIRMED',
      submissionId: form.get('submission'),
    });
    expect(keys).toEqual([form.get('submission'), form.get('submission')]);
  });

  it('checks a timed-out proposal by its bound reference without resubmitting or exposing evidence', async () => {
    const form = await proposalForm();
    onPropose = jest.fn(() => new Response(null, { status: 504 }));
    const lost = await submitProposal(idle, form);
    expect(lost).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    form.delete('confirm');
    form.set('checkResolution', '1');
    await checkUnchangedDecision(form, 'propose', lost);
    const record = { ...rejected, proposedBy: resolver };
    for (const resolutions of [
      [{ ...pending, proposedBy: 'USR-OTHER' }],
      [{ ...record, proposedBy: 'USR-OTHER' }],
      [{ ...record, evidenceReference: 'private-other' }],
      [record, record],
    ]) {
      detailResponse = { ...open, resolutions };
      expect(await submitProposal(lost, form)).toEqual({ ...lost, checked: true });
    }
    detailResponse = { ...open, resolutions: [record] };
    const count = requests.length;
    actor = asResolver(resolver, 'ORG-A', ['OPERATOR']);
    expect(await submitProposal(lost, form)).toEqual({ ...lost, checked: true });
    expect(requests).toHaveLength(count);
    actor = asResolver(resolver);
    await checkReceiptGuards(form, 'propose', lost, record.proposedAt, resolver);
    expect(await submitProposal(lost, form)).toEqual({
      kind: 'RESOLUTION_RECORDED',
      recordedAt: record.proposedAt,
      submissionId: form.get('submission'),
    });
    expect(onReceipt).toHaveBeenCalledTimes(1);
    expect(onPropose).toHaveBeenCalledTimes(1);
  });

  it('recovers the original proposal after rejection and a later identical proposal', async () => {
    const before = {
      ...rejected,
      id: 'PRR_' + '3'.repeat(26),
      proposedAt: '2026-10-10T09:10:00.000Z',
      decidedAt: '2026-10-10T09:30:00.000Z',
    };
    detailResponse = { ...open, resolutions: [before] };
    const form = await proposalForm();
    onPropose = jest.fn(() => new Response(null, { status: 504 }));
    const lost = await submitProposal(idle, form);
    expect(lost.kind).toBe('UNCONFIRMED');
    form.delete('confirm');
    form.set('checkResolution', '1');
    const record = { ...rejected, proposedBy: resolver };
    const newer = {
      ...receipt,
      id: 'PRR_' + '2'.repeat(26),
      proposedAt: '2026-10-10T10:30:00.000Z',
    };
    const unknown = { ...lost, checked: true };
    onReceipt = jest.fn(() => Response.json(boundReceipt(form, 'propose', record.proposedAt)));
    for (const resolutions of [
      [newer, record, { ...before, reason: 'different history' }],
      [newer, receipt, before],
      [{ ...newer, proposedAt }, record, before],
      [{ ...newer, taskId: items[1]!.id }, record, before],
      [{ ...newer, id: before.id }, record, before],
    ]) {
      detailResponse = { ...open, resolutions };
      expect(await submitProposal(lost, form)).toEqual(unknown);
    }
    expect(onReceipt).not.toHaveBeenCalled();

    detailResponse = { ...open, resolutions: [newer, record, before] };
    onReceipt = () =>
      Response.json({ ...boundReceipt(form, 'propose', newer.proposedAt), resolutionId: newer.id });
    expect(await submitProposal(lost, form)).toEqual(unknown);
    onReceipt = () => Response.json(boundReceipt(form, 'propose', record.proposedAt));
    expect(await submitProposal(lost, form)).toEqual({
      kind: 'RESOLUTION_RECORDED',
      recordedAt: record.proposedAt,
      submissionId: form.get('submission'),
    });
    expect(onPropose).toHaveBeenCalledTimes(1);
  });

  it('reconciles a lost reply only with the same pending observation from this resolver', async () => {
    const form = await proposalForm();
    onPropose = jest.fn(() => {
      throw new Error('lost reply');
    });
    const lost = await submitProposal(idle, form);
    expect(lost).toMatchObject({ kind: 'UNCONFIRMED', submissionId: form.get('submission') });
    for (const mismatch of [
      pending,
      { ...receipt, reason: 'private-other' },
      { ...receipt, providerOutcome: 'DECLINED' },
    ]) {
      detailResponse = { ...open, resolutions: [mismatch] };
      expect(await submitProposal(lost, form)).toEqual(lost);
    }
    detailResponse = { ...open, resolutions: [receipt] };
    onReceipt = () => Response.json(boundReceipt(form, 'propose', receipt.proposedAt));
    expect(await submitProposal(lost, form)).toEqual({
      kind: 'CONFIRMED',
      submissionId: form.get('submission'),
    });
    expect(onPropose).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, 'INSUFFICIENT_ROLE', { kind: 'REFUSED', reason: 'ACCESS' }],
    [409, 'INVALID_STATE_TRANSITION', { kind: 'CONFLICT' }],
    [422, 'BUSINESS_RULE_VIOLATION', { kind: 'CONFLICT' }],
  ] as const)(
    'does not disclose the owner refusal or evidence on %i',
    async (code, problem, expected) => {
      const form = await proposalForm();
      onPropose = jest.fn(() =>
        Response.json({ code: problem, message: observation.evidenceReference }, { status: code }),
      );
      expect(await submitProposal(idle, form)).toEqual(expected);
      expect(onPropose).toHaveBeenCalledTimes(1);
    },
  );

  it('withholds the offer for real, unknown, already answered and non-resolver cases', async () => {
    const params = selected(await render());
    for (disclosure of [{ simulated: false }, {}])
      expect(await render(params, true)).not.toContain(label);
    disclosure = { simulated: true };
    for (const failureReason of [
      null,
      'REFUNDED_NOT_REVERSED',
      'REFUND_DECLINED_RELEASE_PENDING',
      'CAPTURED_REFUND_UNKNOWN',
    ]) {
      detailResponse = { ...open, failureReason };
      expect(await render(params, true)).not.toContain(label);
    }
    detailResponse = { ...open, resolutions: [pending] };
    expect(await render(params, true)).not.toContain(label);
    detailResponse = open;
    actor = session();
    expect(await render(params, true)).not.toContain(label);
  });

  it('binds the actor, organization, permission, mode, task and previous decisions', async () => {
    const form = await proposalForm();
    for (actor of [asResolver(resolver, 'ORG-B'), asResolver('USR-OTHER')])
      expect(await submitProposal(idle, form)).toEqual({ kind: 'STALE' });
    for (actor of [session(), asResolver(resolver, 'ORG-A', ['AUDITOR'])])
      expect(await submitProposal(idle, form)).toEqual({ kind: 'REFUSED', reason: 'ACCESS' });
    actor = asResolver(resolver);
    disclosure = { simulated: false };
    expect(await submitProposal(idle, form)).toEqual({ kind: 'STALE' });
    disclosure = { simulated: true };
    for (detailResponse of [
      { ...open, task: { ...open.task, id: items[1]!.id } },
      { ...open, failureReason: 'REFUND_REQUESTED' },
      { ...open, resolutions: [rejected] },
    ])
      expect(await submitProposal(idle, form)).toEqual({ kind: 'STALE' });
    expect((await proposalForm()).get('submission')).not.toBe(form.get('submission'));
  });

  it('rejects forged, duplicate or incomplete form inputs before gateway access', async () => {
    const form = await proposalForm();
    requests = [];
    for (const field of [
      'csrf',
      'ticket',
      'submission',
      'evidenceReference',
      'providerOutcome',
      'reason',
      'confirm',
    ]) {
      const original = String(form.get(field));
      form.append(field, original);
      expect((await submitProposal(idle, form)).kind).toBe(
        field === 'csrf' ? 'REFUSED' : 'INVALID',
      );
      form.delete(field);
      expect((await submitProposal(idle, form)).kind).toBe(
        field === 'csrf' ? 'REFUSED' : 'INVALID',
      );
      form.set(field, original);
    }
    for (const value of ['  ', 'ab', '-bad', 'bad value', 'a'.repeat(129)]) {
      form.set('evidenceReference', value);
      expect(await submitProposal(idle, form)).toEqual({ kind: 'INVALID' });
    }
    form.set('evidenceReference', observation.evidenceReference);
    form.set('providerOutcome', 'APPROVED');
    expect(await submitProposal(idle, form)).toEqual({ kind: 'INVALID' });
    form.set('providerOutcome', observation.providerOutcome);
    for (const field of ['ticket', 'submission']) {
      const original = String(form.get(field));
      form.set(field, original + 'x');
      expect(await submitProposal(idle, form)).toEqual({ kind: 'STALE' });
      form.set(field, original);
    }
    expect(requests).toEqual([]);
  });

  it.each([
    { status: 'APPROVED' },
    { fourEyes: false },
    { decidedBy: resolver },
    { decidedAt: proposedAt },
    { decisionReason: 'private-other' },
    { proposedBy: 'private-other' },
    { proposedAt: open.task.createdAt },
    { providerOutcome: 'DECLINED' },
    { reason: 'private-other' },
    { evidenceReference: 'private-other' },
    { taskId: items[1]!.id },
    { paymentIntentId: items[1]!.paymentIntentId },
  ])('does not confirm a mismatched receipt %#', async (patch) => {
    const form = await proposalForm();
    onPropose = () => Response.json({ ...receipt, ...patch });
    const result = await submitProposal(idle, form);
    expect(result.kind).toBe('UNCONFIRMED');
    expect(JSON.stringify(result)).not.toContain('private-');
  });
});
