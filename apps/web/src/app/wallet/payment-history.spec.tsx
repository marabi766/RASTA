/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { formatMoney } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import { fetchPaymentIntents } from '@/server/payment-intents';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import WalletPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/top-up-request', () => ({ restoreTopUp: jest.fn() }));
jest.mock('./WalletScreen', () => ({ WalletScreen: () => null }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
  }),
}));

const createdAt = '2026-10-10T09:00:00.000Z';
const wallet = { id: 'WLT-A', organizationId: 'ORG-A', currency: 'IRR' } as const;
const payment = {
  id: 'PAY-A',
  walletId: wallet.id,
  organizationId: wallet.organizationId,
  amountMinor: '9007199254740993',
  currency: wallet.currency,
  createdAt,
  capturedAt: createdAt,
  transactionId: 'TXN-A',
  simulated: true,
  provider: 'mock',
  providerReference: 'private-reference',
  status: 'CAPTURED',
  failureReason: null,
  refundedAt: null,
};
function session(organizationId = 'ORG-A', roles = ['ORGANIZATION_ADMIN']): WebSession {
  return {
    subject: 'USR-1',
    username: 'admin',
    organizationId,
    accessToken: roles.includes('SYSTEM_ADMIN')
      ? actingAccessToken(
          organizationId,
          ['OPERATOR', ...roles.filter((r) => r !== 'SYSTEM_ADMIN')],
          {
            realm_access: { roles: ['SYSTEM_ADMIN'] },
          },
        )
      : actingAccessToken(organizationId, roles),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'fixture',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  };
}

let items: unknown[];
let requests: Array<{ url: URL; init: RequestInit }>;
const original = globalThis.fetch;

beforeEach(() => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
  requests = [];
  items = [payment];
  jest.mocked(currentSession).mockResolvedValue(session());
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    const organizationId = new Headers(init.headers).get('x-organization-id');
    switch (url.pathname) {
      case '/v1/wallets/me':
        return Response.json({
          id: organizationId === 'ORG-A' ? 'WLT-A' : 'WLT-B',
          organizationId,
          currency: 'IRR',
          status: 'ACTIVE',
          ledgerBalanceMinor: '0',
          pendingBalanceMinor: '0',
          availableBalanceMinor: '0',
          createdAt,
          updatedAt: createdAt,
        });
      case '/v1/wallets/provider':
        return Response.json({ provider: 'mock', simulated: true });
      case '/v1/payment-intents':
        return Response.json({ items });
      default:
        return Response.json({ items: [], nextCursor: null, hasMore: false });
    }
  };
});
afterEach(() => {
  globalThis.fetch = original;
});

async function render(query: Record<string, string> = {}): Promise<string> {
  const shell = await WalletPage({ searchParams: Promise.resolve(query) });
  // Only the wallet body. The shared top bar has its own sign-out POST.
  return renderToStaticMarkup(shell.props.children);
}

it('refreshes the same simulated payment without claiming completion before the ledger reversal', async () => {
  const complete = 'بازپرداخت تکمیل شد';
  for (const [failureReason, label] of [
    ['REFUND_UNKNOWN', 'نتیجهٔ بازپرداخت هنوز مشخص نیست'],
    ['REFUNDED_NOT_REVERSED', 'ثبت سند برگشت'],
    [null, complete],
  ] as const) {
    items = [
      {
        ...payment,
        failureReason,
        ...(failureReason === null && {
          status: 'REFUNDED',
          refundedAt: '2026-10-10T12:00:00.000Z',
        }),
      },
    ];
    const html = await render({ ctx: pageContext(session()) });
    expect(html).toContain(label);
    expect(html.includes(complete)).toBe(failureReason === null);
    expect(html).toContain('شبیه‌سازی');
    expect(html).toContain(formatMoney(payment.amountMinor));
    expect(html).toContain('method="get"');
    expect(html).not.toMatch(/private-reference|REFUND_|REFUNDED|method="post"/i);
  }
  expect(requests.filter(({ url }) => url.pathname === '/v1/payment-intents')).toHaveLength(3);
  for (const { init } of requests) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
    expect(init.body).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
    expect(headers.get('authorization')).toBe(`Bearer ${session().accessToken}`);
    expect(headers.has('idempotency-key')).toBe(false);
  }
});

it('pages from the last visible row and drops the stale cursor and rows on organization switch', async () => {
  items = Array.from({ length: 11 }, (_, i) => ({ ...payment, id: `PAY-A-${i}` }));
  const query = { paymentCursor: 'PAY-A-9', ctx: pageContext(session()) };
  const first = await render();
  expect(first).toContain(`paymentCursor=PAY-A-9&amp;ctx=${query.ctx}#payment-history`);
  expect(first).not.toContain('PAY-A-10');
  items = items.slice(-1);
  const second = await render(query);
  expect(second).toContain('PAY-A-10');
  expect(second).toContain('name="paymentCursor" value="PAY-A-9"');
  expect(second).not.toContain('پرداخت‌های قدیمی‌تر');
  jest.mocked(currentSession).mockResolvedValue(session('ORG-B'));
  const rejected = await render(query);
  expect(rejected).toContain('دریافت سوابق افزایش موجودی ممکن نشد');
  expect(rejected).not.toContain('PAY-A');
  items = [{ ...payment, id: 'PAY-B', organizationId: 'ORG-B', walletId: 'WLT-B' }];
  const switched = await render(query);
  expect(switched).toContain('PAY-B');
  expect(switched).not.toContain('PAY-A');
  expect(
    requests
      .filter(({ url }) => url.pathname === '/v1/payment-intents')
      .map(({ url, init }) => [new Headers(init.headers).get('x-organization-id'), url.search]),
  ).toEqual([
    ['ORG-A', '?limit=11'],
    ['ORG-A', '?limit=11&cursor=PAY-A-9'],
    ['ORG-B', '?limit=11'],
    ['ORG-B', '?limit=11'],
  ]);
});

it.each(['SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN'])(
  'exposes only display fields to %s',
  async (role) => {
    items = [
      {
        ...payment,
        status: 'FAILED',
        failureReason: 'PRIVATE_CODE',
        capturedAt: null,
        transactionId: null,
      },
    ];
    expect(await fetchPaymentIntents(session('ORG-A', [role]), wallet)).toEqual({
      kind: 'OK',
      data: {
        items: [
          { id: payment.id, amountMinor: payment.amountMinor, createdAt, progress: 'FAILED' },
        ],
      },
    });
  },
);

it('rejects unauthorized roles, pin mismatches, foreign wallets and malformed cursors before I/O', async () => {
  for (const actor of [
    session('ORG-A', ['OPERATOR']),
    session('ORG-A', ['AUDITOR', 'SYSTEM_ADMIN']),
    { ...session(), organizationId: 'ORG-B' },
    session('ORG-B'),
  ]) {
    expect(await fetchPaymentIntents(actor, wallet)).toEqual({ kind: 'FORBIDDEN' });
  }
  expect(await fetchPaymentIntents(session(), wallet, 'PAY-A&limit=1')).toEqual({
    kind: 'FORBIDDEN',
  });
  expect(requests).toHaveLength(0);
});

it.each([
  { organizationId: 'ORG-B' },
  { walletId: 'WLT-B' },
  { currency: 'USD' },
  { amountMinor: '0' },
  { amountMinor: '9223372036854775808' },
  { provider: 'other' },
  { simulated: false },
  { failureReason: 'PRIVATE_CODE' },
  { status: 'REFUNDED' },
  { status: 'REFUNDED', refundedAt: createdAt, capturedAt: null },
  { status: 'REFUNDED', refundedAt: createdAt, transactionId: null },
  { refundedAt: createdAt },
  { status: 'REFUNDED', refundedAt: createdAt, failureReason: 'REFUND_UNKNOWN' },
  { id: payment.id },
])('withholds the page on invalid lookahead %j', async (patch) => {
  items = [
    payment,
    ...Array.from({ length: 9 }, (_, i) => ({ ...payment, id: `PAY-${i}` })),
    { ...payment, id: 'PAY-LAST', ...patch },
  ];
  expect(await fetchPaymentIntents(session(), wallet)).toMatchObject({ kind: 'MALFORMED' });
});
