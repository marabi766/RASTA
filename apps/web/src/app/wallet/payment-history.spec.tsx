/** @jest-environment node */
import { createHmac } from 'node:crypto';
import { expectNotDisclosed } from '@rasta/testing';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatJalaliDateTime, formatMoney } from '@/lib/format';
import { CSRF_FIELD } from '@/server/csrf';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import {
  fetchPaymentIntent,
  fetchPaymentIntents,
  PAYMENT_RECHECK_FIELD,
  paymentHistoryNavigation,
} from '@/server/payment-intents';
import { mintSubmissionId, SUBMISSION_FIELD } from '@/server/submission';
import { restoreTopUp } from '@/server/top-up-request';
import { useUnresolvedStore } from '@/server/unresolved-request';
import { memoryUnresolvedStore } from '@/server/unresolved-request-store';
import { fetchTopUpReference, fetchUnresolvedPaymentIntents } from '@/server/wallet';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import TransactionPage from '../transactions/[id]/page';
import { recheckTopUp, submitTopUp } from './actions';
import { IDLE_TOP_UP_FORM, type TopUpFormState } from './form-state';
import WalletPage from './page';
import { TopUpForm } from './TopUpForm';
import { WalletScreen } from './WalletScreen';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('./WalletScreen', () => ({ WalletScreen: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    OIDC_ISSUER_URL: 'https://issuer.example/',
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
  creditJournal: 'POSTED',
  simulated: true,
  provider: 'mock',
  providerReference: 'private-reference',
  status: 'CAPTURED',
  failureReason: null,
  refundedAt: null,
};
const topUp = {
  id: payment.transactionId,
  organizationId: wallet.organizationId,
  counterpartyOrganizationId: null,
  transactionType: 'WALLET_TOP_UP',
  businessLine: null,
  status: 'SETTLED',
  grossAmountMinor: payment.amountMinor,
  commissionAmountMinor: '0',
  netAmountMinor: payment.amountMinor,
  currency: wallet.currency,
  occurredAt: createdAt,
  sourceType: 'PAYMENT_INTENT',
  sourceReference: payment.id,
  disputedAt: null,
  disputeReason: null,
  disputeResolvedAt: null,
  disputeResolution: null,
  disputeId: null,
  resolvedDisputeId: null,
  settledAt: createdAt,
  failureReason: null,
  createdAt,
  settlement: null,
  createdBy: 'private-actor',
};
const creditPosted = 'افزایش موجودی کیف پول بابت این پرداخت ثبت شد.';
const creditUnknown = 'ثبت مبلغ این پرداخت در کیف پول قابل تأیید نیست.';
const postingRecheckLabel = 'بررسی دوبارهٔ ثبت در دفتر کل';
const refundRecheckLabel = 'بررسی دوبارهٔ ثبت سند برگشت در دفتر کل';
const reversalPosted = 'سند برگشت این پرداخت در دفتر کل ثبت شد.';
const reversalUnknown = 'ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.';
const reportedRefund = 'بازپرداخت در سامانه گزارش شده است';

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
let transactionItems: unknown[];
let transactionListResponse: ((url: URL) => Response) | undefined;
const simulatedProvider = (): Response => Response.json({ provider: 'mock', simulated: true });
let providerResponse: () => Response;
const exactId = 'PAY_01JBY5QPC4H7C82R59HFN2KJD0';
let referenceResponse: ((key: string | null) => Response) | undefined;
let detailResponse: () => Response;
let recheckResponse: () => Response;
let transactionResponse: () => Response;
let historyResponse: ((url: URL) => Response) | undefined;
let requests: Array<{ url: URL; init: RequestInit }>;
const original = globalThis.fetch;

beforeEach(() => {
  jest.mocked(WalletScreen).mockReturnValue(<></>);
  useUnresolvedStore(memoryUnresolvedStore());
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
  requests = [];
  providerResponse = simulatedProvider;
  referenceResponse = undefined;
  historyResponse = undefined;
  detailResponse = () => Response.json(payment);
  recheckResponse = () => Response.json({ paymentIntentId: payment.id, simulated: true });
  transactionResponse = () => Response.json(topUp);
  items = [payment];
  transactionItems = [];
  transactionListResponse = undefined;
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
        return providerResponse();
      case '/v1/wallets/WLT-A/top-up':
        throw new TypeError('lost response');
      case '/v1/wallets/WLT-A/top-up/reference':
        return (
          referenceResponse?.(new Headers(init.headers).get('x-top-up-submission')) ??
          new Response(null, { status: 404 })
        );
      case '/v1/payment-intents':
        return historyResponse?.(url) ?? Response.json({ items });
      case '/v1/payment-intents/' + exactId:
      case '/v1/payment-intents/PAY-A':
        return detailResponse();
      case '/v1/payment-intents/' + exactId + '/recheck':
      case '/v1/payment-intents/PAY-A/recheck':
        return recheckResponse();
      case '/v1/transactions':
        return (
          transactionListResponse?.(url) ??
          Response.json({ items: transactionItems, nextCursor: null, hasMore: false })
        );
      case '/v1/transactions/TXN-A':
        return transactionResponse();
      case '/v1/transactions/TXN-B':
        return Response.json({ ...topUp, id: 'TXN-B' });
      default:
        return Response.json({ items: [], nextCursor: null, hasMore: false });
    }
  };
});
afterEach(() => {
  useUnresolvedStore();
  globalThis.fetch = original;
});

async function render(query: Record<string, string | string[] | undefined> = {}): Promise<string> {
  const shell = await WalletPage({ searchParams: Promise.resolve(query) });
  // Only the wallet body. The shared top bar has its own sign-out POST.
  return renderToStaticMarkup(shell.props.children);
}

const refundHeading = 'بازپرداخت‌های ناتمام این صفحه';

function historyRows(html: string): string[] {
  const body = html.split(refundHeading)[1]?.split('<tbody>')[1]?.split('</tbody>')[0] ?? '';
  return body.match(/<tr\b[^>]*>.*?<\/tr>/gs) ?? [];
}

function expectRefundCounts(html: string, provider: string, ledger: string, release: string): void {
  expect(html).toContain(refundHeading);
  expect(html).toContain('فقط مربوط به ردیف‌های همین صفحه است و کل سوابق کیف پول را پوشش نمی‌دهد');
  const summary = html.split(refundHeading)[1]?.split('</dl>')[0] ?? '';
  const counts = Array.from(
    summary.matchAll(/<dt>([^<]+)<\/dt><dd[^>]*>([^<]+)<\/dd>/g),
    ([, label, value]) => [label, value],
  );
  expect(counts).toEqual([
    ['در انتظار نتیجهٔ قطعی از ارائه‌دهنده', provider],
    ['در انتظار ثبت سند برگشت در دفتر کل', ledger],
    ['در انتظار آزادسازی مبلغ مسدودشده', release],
  ]);
}

it('reports refund progress without claiming a reversal from the history list alone', async () => {
  for (const [failureReason, label] of [
    ['REFUND_UNKNOWN', 'نتیجهٔ بازپرداخت هنوز مشخص نیست'],
    ['REFUNDED_NOT_REVERSED', 'بازپرداخت تأیید شد، در انتظار ثبت سند برگشت'],
    [null, reportedRefund],
  ] as const) {
    items = [
      {
        ...payment,
        failureReason,
        ...(failureReason === null && {
          status: 'REFUNDED',
          refundedAt: '2026-10-10T12:00:00.000Z',
          refundJournal: 'POSTED',
        }),
      },
    ];
    const html = await render({ ctx: pageContext(session()) });
    expect(html).toContain(label);
    expect(html).not.toMatch(/بازپرداخت تکمیل شد|سند برگشت این پرداخت در دفتر کل ثبت شد|TXN-A/);
    expect(html).toContain('شبیه‌سازی');
    expect(html).toContain(formatMoney(payment.amountMinor));
    expect(html).toContain('method="get"');
    expect(html).not.toMatch(/private-reference|REFUND_|REFUNDED|method="post"/i);
  }
  expect(requests.filter(({ url }) => url.pathname === '/v1/payment-intents')).toHaveLength(3);
  expect(creditReads()).toEqual([]);
  expectReadOnlyRequests();
});

function expectReadOnlyRequests(reads = requests, actor = session()): void {
  for (const { init } of reads) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
    expect(init.body).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe(actor.organizationId);
    expect(headers.get('authorization')).toBe(`Bearer ${actor.accessToken}`);
    expect(headers.has('idempotency-key')).toBe(false);
  }
}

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
  expect(rejected).not.toContain(refundHeading);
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
    detailResponse = () => Response.json(items[0]);
    expect(await fetchPaymentIntent(session('ORG-A', [role]), wallet, payment.id)).toEqual({
      kind: 'OK',
      data: {
        id: payment.id,
        amountMinor: payment.amountMinor,
        createdAt,
        progress: 'FAILED',
        capturedAt: null,
        refundedAt: null,
        originalCredit: null,
        refundJournal: null,
      },
    });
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
    expect(await fetchPaymentIntent(actor, wallet, payment.id)).toEqual({ kind: 'FORBIDDEN' });
    expect(await fetchPaymentIntents(actor, wallet)).toEqual({ kind: 'FORBIDDEN' });
    expect(await fetchUnresolvedPaymentIntents(actor, wallet)).toEqual({ kind: 'FORBIDDEN' });
  }
  expect(await fetchPaymentIntent(session(), wallet, 'PAY-A/refund')).toEqual({
    kind: 'FORBIDDEN',
  });
  expect(await fetchPaymentIntents(session(), wallet, 'PAY-A&limit=1')).toEqual({
    kind: 'FORBIDDEN',
  });
  expect(await fetchUnresolvedPaymentIntents(session(), wallet, 'PAY-A&unresolved=false')).toEqual({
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

const pending = { ...payment, status: 'CREATED', capturedAt: null, transactionId: null };
const refund = { ...payment, failureReason: 'REFUND_UNKNOWN' };
const awaitingReversal = {
  ...payment,
  capturedAt: '2026-10-10T13:00:00.000+03:30',
  failureReason: 'REFUNDED_NOT_REVERSED',
};
const reconciled = {
  ...awaitingReversal,
  status: 'REFUNDED',
  failureReason: null,
  refundedAt: '2026-10-10T10:00:00.000Z',
  refundJournalPostedAt: '2026-10-10T09:57:54.321Z',
};
const filteredSearch = '?limit=11&unresolved=true';
const refundSearch = '?limit=11&pendingRefund=true';

function detailReads(): string[] {
  return requests
    .filter(({ url }) => url.pathname.startsWith('/v1/payment-intents/'))
    .map(({ url }) => url.pathname + url.search);
}

function creditReads(): string[] {
  return requests
    .filter(({ url }) => url.pathname.startsWith('/v1/transactions/'))
    .map(({ url }) => url.pathname + url.search);
}

function reversalTarget(html: string): Record<string, string> {
  const links = Array.from(html.matchAll(/href="([^"]+#payment-reversal)"/g), ([, href]) =>
    href?.replaceAll('&amp;', '&'),
  );
  expect(links).toHaveLength(1);
  expect(html).toContain('مشاهدهٔ سند برگشت');
  const url = new URL(links[0] ?? '', 'https://wallet.test');
  expect(url.pathname + url.hash).toBe('/wallet#payment-reversal');
  return Object.fromEntries(url.searchParams);
}

describe('from a wallet transaction to payment evidence', () => {
  const linkLabel = 'بررسی پرداخت و بازپرداخت';
  const reversed = { ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' };
  const fromTransaction = (): Record<string, string> => ({
    ctx: pageContext(session()),
    paymentTransactionId: topUp.id,
  });
  const creditRow = (html: string): string =>
    html
      .split('<tr')
      .find((row) => row.includes('href="/transactions/TXN-A?'))
      ?.split('</tr>')[0] ?? '';

  function expectNoReversalReceipt(html: string): void {
    expect(html).not.toContain(reversalPosted);
    expect(html).not.toMatch(/id="payment-reversal"|مشاهدهٔ سند برگشت|بازپرداخت تکمیل شد/);
  }

  beforeEach(() => {
    jest
      .mocked(WalletScreen)
      .mockImplementation(
        jest.requireActual<typeof import('./WalletScreen')>('./WalletScreen').WalletScreen,
      );
    transactionItems = [topUp];
  });

  it.each([
    { paymentCursor: 'TXN-OTHER', mode: 'unresolved', search: filteredSearch },
    { paymentCursor: '', mode: 'pendingRefund', search: refundSearch },
    { paymentCursor: ' PAY-OLD ', mode: 'unresolved', search: filteredSearch },
    { paymentCursor: ['PAY-OLD', 'PAY-OLD'], mode: 'pendingRefund', search: refundSearch },
    { paymentCursor: ['PAY-OLD', 'PAY-OTHER'], mode: 'unresolved', search: filteredSearch },
  ])(
    'rejects an invalid payment cursor before reading evidence and restarts $mode ($#)',
    async ({ paymentCursor, mode, search }) => {
      const filter = { ctx: pageContext(session()), [mode]: 'true' };
      items = [refund];
      detailResponse = () => Response.json(reversed);
      const rejected = await render({
        ...filter,
        paymentCursor,
        paymentTrail: 'private-trail',
        paymentId: payment.id,
        paymentView: 'reversal',
        paymentRefresh: 'true',
      });
      expect(historySearches()).toEqual([]);
      expect(detailReads()).toEqual([]);
      expect(creditReads()).toEqual([]);
      expect(rejected).toContain('پیوند صفحهٔ سوابق پرداخت معتبر نیست.');
      expect(rejected).not.toContain(linkLabel);
      expect(rejected).not.toMatch(/PAY-A|PAY-OLD|PAY-OTHER|TXN-OTHER|private-trail|paymentCursor/);

      const restart = historyTarget(rejected, 'نمایش سوابق از ابتدا');
      expect(restart).toEqual(filter);
      const recovered = await render(restart);
      expect(historySearches()).toEqual([search]);
      expect(creditRow(recovered)).toContain(linkLabel);
      expect(historyTarget(recovered, linkLabel)).toEqual(fromTransaction());
      expect(detailReads()).toEqual([]);
      expect(creditReads()).toEqual([]);
      for (const html of [rejected, recovered]) {
        expect(html).not.toContain(creditPosted);
        expect(html).not.toContain(reversalPosted);
        expect(html).not.toMatch(/id="payment-reversal"|مشاهدهٔ سند برگشت|private-reference/);
      }
      expectReadOnlyRequests();
    },
  );

  it('drops the posting and reversal on a repeated payment cursor until a fresh selection', async () => {
    items = [reversed];
    detailResponse = () => Response.json(reversed);
    const rejected = await render({
      ...fromTransaction(),
      paymentCursor: ['PAY-OLD', 'PAY-OLD'],
      paymentView: 'reversal',
    });
    expect(historySearches()).toEqual([]);
    expect(rejected).not.toContain(linkLabel);
    const restart = historyTarget(rejected, 'نمایش سوابق از ابتدا');
    expect(restart).toEqual({});

    items = [payment];
    detailResponse = () => Response.json(payment);
    const recovered = await render(restart);
    expect(historySearches()).toEqual(['?limit=11']);
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
    const opened = await render(historyTarget(recovered, linkLabel));
    expect(opened).toContain(creditPosted);
    expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
    expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
    for (const html of [rejected, recovered, opened]) {
      expect(html).not.toContain(reversalPosted);
      expect(html).not.toMatch(/id="payment-reversal"|مشاهدهٔ سند برگشت|private-reference/);
    }
    expectReadOnlyRequests();
  });

  it('forwards a valid payment cursor once and verifies the selected posting', async () => {
    items = [refund];
    detailResponse = () => Response.json(refund);
    const query = { ...fromTransaction(), pendingRefund: 'true', paymentCursor: 'PAY-OLD' };
    const html = await render(query);
    expect(historySearches()).toEqual([`${refundSearch}&cursor=PAY-OLD`]);
    expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
    expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
    expect(creditRow(html)).toContain(linkLabel);
    expect(html).toContain(creditPosted);
    expect(html).not.toContain(reversalPosted);
    expect(historyRefreshFields(html)).toEqual({ ...query, paymentRefresh: 'true' });
    expectReadOnlyRequests();
  });

  describe('direct transaction detail', () => {
    const entry = new URL('/transactions/TXN-A', 'https://wallet.test');
    const retryLabel = 'تلاش دوباره برای بررسی پرداخت';
    const filters = { status: 'SETTLED', transactionType: 'WALLET_TOP_UP', cursor: 'TXN-Z' };

    function retryTarget(html: string): URL {
      const href = html.match(/href="(\/transactions\/TXN-A\?[^"]+)"/)?.[1];
      return new URL(href?.replaceAll('&amp;', '&') ?? '', entry);
    }

    it('opens the verified credit without a return ticket and rereads the payment on arrival', async () => {
      const html = await openPosting(entry, {
        ctx: pageContext(session()),
        from: 'wallet',
        ...filters,
        paymentTransactionId: 'TXN-OTHER',
        paymentId: 'PAY-OTHER',
        returnTo: 'https://other.test',
      });
      const target = historyTarget(html, linkLabel);
      expect(target).toEqual({ ...fromTransaction(), ...filters });
      expect(html).toContain('تسویه‌شده');
      expect(html).toContain('ثبت افزایش موجودی در دفتر کل به‌تنهایی');
      expect(html).not.toContain(creditPosted);
      expect(html).not.toContain(reversalPosted);
      expect(html).not.toMatch(/private-reference|private-actor|PAY-OTHER|TXN-OTHER|other\.test/);
      expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);

      items = [reversed];
      detailResponse = () => Response.json(reversed);
      const reviewed = await render(target);
      expect(reviewed).toContain(creditPosted);
      expect(reviewed).toContain(reversalPosted);
      expect(detailReads()).toHaveLength(2);
      expectReadOnlyRequests();
    });

    it.each([
      { sourceType: null, sourceReference: null },
      { organizationId: 'ORG-B' },
      { commissionAmountMinor: '1' },
      { status: 'PENDING', settledAt: null },
    ])('avoids wallet reads for ineligible entries %j', async (patch) => {
      const actor = session('ORG-A', ['SYSTEM_ADMIN']);
      jest.mocked(currentSession).mockResolvedValue(actor);
      transactionResponse = () => Response.json({ ...topUp, ...patch });
      const html = await openPosting(entry);
      expect(html).not.toContain(linkLabel);
      expect(html).not.toContain(retryLabel);
      expect(requests.map(({ url }) => url.pathname)).toEqual(['/v1/transactions/TXN-A']);
      expectReadOnlyRequests(requests, actor);
    });

    it.each([
      { organizationId: 'ORG-B' },
      { walletId: 'WLT-B' },
      { transactionId: 'TXN-B' },
      { amountMinor: '9007199254740992' },
      { capturedAt: '2026-10-10T09:00:00.000001Z' },
    ])('withholds review for conflicting owner evidence %j', async (patch) => {
      detailResponse = () => Response.json({ ...payment, ...patch });
      const html = await openPosting(entry);
      expect(detailReads()).toHaveLength(1);
      expect(html).not.toContain(linkLabel);
      expect(html).not.toContain(retryLabel);
      expect(html).not.toMatch(/private-reference|ORG-B|WLT-B|TXN-B|paymentTransactionId/);
      expectReadOnlyRequests();
    });

    it.each([
      { rows: [] },
      { rows: [topUp, { ...topUp, id: 'TXN-OTHER' }] },
      {
        rows: [
          { ...topUp, grossAmountMinor: '9007199254740992', netAmountMinor: '9007199254740992' },
        ],
      },
    ])('requires one matching posting on the scoped wallet page (case %#)', async ({ rows }) => {
      transactionItems = rows;
      const html = await openPosting(entry);
      expect(detailReads()).toEqual([]);
      expect(html).not.toContain(linkLabel);
      expect(html).not.toContain(retryLabel);
    });

    it.each([401, 403, 404])(
      'does not offer a payment or retry for a %s lookup',
      async (status) => {
        detailResponse = () => new Response(null, { status });
        const html = await openPosting(entry);
        expect(detailReads()).toHaveLength(1);
        expect(html).not.toContain(linkLabel);
        expect(html).not.toContain(retryLabel);
      },
    );

    it('does not read payment evidence for an operator', async () => {
      jest.mocked(currentSession).mockResolvedValue(session('ORG-A', ['OPERATOR']));
      const html = await openPosting(entry);
      expect(historySearches()).toEqual([]);
      expect(detailReads()).toEqual([]);
      expect(html).not.toContain(linkLabel);
      expect(html).not.toContain(retryLabel);
    });

    it('keeps only scoped wallet filters on retry and rejects it after an organization switch', async () => {
      historyResponse = unavailable;
      const html = await openPosting(entry, {
        ctx: pageContext(session()),
        from: 'wallet',
        ...filters,
        paymentId: 'PAY-OTHER',
        paymentRefresh: 'true',
      });
      expect(html).toContain(retryLabel);
      expect(html).not.toContain(linkLabel);
      const retry = retryTarget(html);
      expect(Object.fromEntries(retry.searchParams)).toEqual({
        ctx: pageContext(session()),
        from: 'wallet',
        ...filters,
      });
      const beforeSwitch = requests.length;
      jest.mocked(currentSession).mockResolvedValue(session('ORG-B'));
      const stale = await openPosting(retry);
      expect(stale).not.toContain(linkLabel);
      expect(stale).not.toContain(retryLabel);
      expect(requests).toHaveLength(beforeSwitch);
    });

    it('withholds the review if the original credit cannot be rechecked', async () => {
      transactionResponse = () => (creditReads().length > 1 ? unavailable() : Response.json(topUp));
      const html = await openPosting(entry);
      expect(creditReads()).toHaveLength(2);
      expect(html).toContain(retryLabel);
      expect(html).not.toContain(linkLabel);
      expect(html).not.toContain(creditPosted);
      expectReadOnlyRequests();
    });

    it('does not turn a rejected payment return into a direct review', async () => {
      const html = await openPosting(entry, {
        ctx: pageContext(session()),
        from: 'wallet',
        paymentReturn: 'invalid',
      });
      expect(html).not.toContain(linkLabel);
      expect(html).not.toContain(retryLabel);
      expect(requests.map(({ url }) => url.pathname)).toEqual(['/v1/transactions/TXN-A']);
    });

    it('retains the posted entry and retries an unavailable lookup from its scoped URL', async () => {
      detailResponse = unavailable;
      const html = await openPosting(entry);
      expect(html).toContain('تسویه‌شده');
      expect(html).toContain(retryLabel);
      expect(html).not.toContain(linkLabel);
      expect(html).not.toMatch(/PRIVATE_CODE|private-reference|paymentTransactionId/);
      const retry = retryTarget(html);
      expect(Object.fromEntries(retry.searchParams)).toEqual({
        ctx: pageContext(session()),
        from: 'transaction',
        paymentRefresh: 'true',
      });
      detailResponse = () => Response.json(payment);
      const recovered = await openPosting(retry);
      expect(historyTarget(recovered, linkLabel)).toEqual(fromTransaction());
      expect(recovered).not.toContain(retryLabel);
      expect(detailReads()).toHaveLength(2);
      expectReadOnlyRequests();
    });
  });

  it('opens only the exact credit, keeps the scoped transaction filters and rechecks on refresh', async () => {
    const query = {
      status: 'SETTLED',
      transactionType: 'WALLET_TOP_UP',
      cursor: 'TXN-Z',
      ctx: pageContext(session()),
    };
    const list = await render({ ...query, returnTo: 'https://other.test', flash: 'private-flash' });
    const hrefs = Array.from(
      list.matchAll(/href="([^"]*paymentTransactionId=[^"]+)"/g),
      ([, href]) => href?.replaceAll('&amp;', '&'),
    );
    expect(hrefs).toEqual([
      `/wallet?status=SETTLED&transactionType=WALLET_TOP_UP&cursor=TXN-Z&paymentTransactionId=TXN-A&ctx=${query.ctx}#payment-history`,
    ]);
    expect(creditRow(list)).toContain(linkLabel);
    expect(list).not.toContain(creditPosted);
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);

    const target = new URL(hrefs[0] ?? '', 'https://wallet.test');
    const opened = await render(Object.fromEntries(target.searchParams));
    expect(opened).toContain(creditPosted);
    expect(opened).not.toContain(reversalPosted);
    expect(opened).not.toMatch(/private-reference|private-actor|private-flash|other\.test/);
    expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
    expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
    const refresh = historyRefreshFields(opened);
    expect(refresh).toEqual({ ...query, paymentTransactionId: topUp.id, paymentRefresh: 'true' });

    items = [reversed];
    detailResponse = () => Response.json(reversed);
    const refreshed = await render(refresh);
    expect(refreshed).toContain(creditPosted);
    expect(refreshed).toContain(reversalPosted);
    expect(creditRow(refreshed)).toContain('تسویه‌شده');
    expect(detailReads()).toHaveLength(2);
    expect(creditReads()).toHaveLength(2);
    expectReadOnlyRequests();
  });

  it('keeps the original transaction through unavailable and mismatched posting reads', async () => {
    items = [];
    const query = {
      ...fromTransaction(),
      status: 'SETTLED',
      transactionType: 'WALLET_TOP_UP',
      cursor: 'TXN-Z',
      paymentCursor: 'PAY-Z',
    };
    const requested = { ...query, paymentView: 'reversal' };
    transactionResponse = unavailable;
    const delayed = await render(requested);
    const retry = historyRefreshFields(delayed, postingRecheckLabel);
    expect(retry).toEqual({ ...requested, paymentRefresh: 'true' });

    transactionResponse = () => Response.json({ ...topUp, sourceReference: 'PAY-B' });
    const mismatch = await render(retry);
    const again = historyRefreshFields(mismatch, postingRecheckLabel);
    expect(again).toEqual(requested);
    for (const html of [delayed, mismatch]) {
      expect(html).toContain('اطلاعات پرداخت این تراکنش قابل تأیید نیست.');
      expect(html).toContain('پرداخت یا بازپرداخت تازه‌ای انجام نمی‌شود.');
      expect(html).not.toContain(linkLabel);
      expect(html).not.toContain(creditPosted);
      expectNoReversalReceipt(html);
      expect(html).not.toMatch(
        /آخرین وضعیت پرداخت شبیه‌سازی‌شده|مشاهدهٔ تراکنش اصلی افزایش موجودی|PAY-B|PRIVATE_CODE|private-reference|private-actor/,
      );
    }

    transactionResponse = () => Response.json(topUp);
    const posted = await render(again);
    expect(posted).toContain(creditPosted);
    expect(posted).toContain('مشاهدهٔ تراکنش اصلی افزایش موجودی');
    expect(posted).not.toContain(postingRecheckLabel);
    expectNoReversalReceipt(posted);
    expect(historyRefreshFields(posted)).toEqual({ ...query, paymentRefresh: 'true' });
    expect(detailReads()).toEqual(Array(3).fill('/v1/payment-intents/PAY-A'));
    expect(creditReads()).toEqual(Array(3).fill('/v1/transactions/TXN-A'));
    expectReadOnlyRequests();
  });

  async function reversalRetryAfterLedgerOutage(): Promise<Record<string, string>> {
    items = [reversed];
    detailResponse = () => Response.json(reversed);
    const target = reversalTarget(await render(fromTransaction()));
    transactionResponse = unavailable;
    const delayed = await render(target);
    expectNoReversalReceipt(delayed);
    const retry = historyRefreshFields(delayed, postingRecheckLabel);
    expect(retry).toEqual({
      ...fromTransaction(),
      paymentView: 'reversal',
      paymentRefresh: 'true',
    });
    transactionResponse = () => Response.json(topUp);
    return retry;
  }

  it('reopens the requested reversal on GET only after the same credit is verified', async () => {
    const retry = await reversalRetryAfterLedgerOutage();
    const recovered = await render(retry);
    expect(recovered).toContain(reversalPosted);
    expect(recovered.match(/id="payment-reversal"/g)).toHaveLength(1);
    const receipt = recovered.split('id="payment-reversal"')[1]?.split('</section>')[0] ?? '';
    expect(receipt).toContain(formatJalaliDateTime(reversed.refundJournalPostedAt));
    expect(receipt).toContain(formatMoney(reversed.amountMinor));
    expect(historyRefreshFields(recovered)).toEqual({
      ...fromTransaction(),
      paymentView: 'reversal',
    });
    expect(detailReads()).toEqual(Array(3).fill('/v1/payment-intents/PAY-A'));
    expect(creditReads()).toEqual(Array(3).fill('/v1/transactions/TXN-A'));
    expectReadOnlyRequests();
  });

  it.each([{ refundJournal: null }, { refundJournalPostedAt: null }])(
    'withholds the requested reversal if the fresh payment lacks journal proof %j',
    async (missing) => {
      const retry = await reversalRetryAfterLedgerOutage();
      detailResponse = () => Response.json({ ...reversed, ...missing });
      const unverified = await render(retry);
      expect(unverified).toContain(creditPosted);
      expect(unverified).toContain(reversalUnknown);
      expectNoReversalReceipt(unverified);
      expect(creditReads()).toEqual(Array(3).fill('/v1/transactions/TXN-A'));
      expectReadOnlyRequests();
    },
  );

  it('withholds the requested reversal if the credit belongs to a different tenant on retry', async () => {
    const retry = await reversalRetryAfterLedgerOutage();
    transactionResponse = () => Response.json({ ...topUp, organizationId: 'ORG-B' });
    const rejected = await render(retry);
    expectNoReversalReceipt(rejected);
    expect(rejected).not.toContain(creditPosted);
    expect(rejected).not.toContain('ORG-B');
    expect(historyRefreshFields(rejected, postingRecheckLabel)).toEqual({
      ...fromTransaction(),
      paymentView: 'reversal',
    });
    expect(creditReads()).toEqual(Array(3).fill('/v1/transactions/TXN-A'));
    expectReadOnlyRequests();
  });

  it.each([{ walletId: 'WLT-B' }, { organizationId: 'ORG-B' }, { id: 'PAY-B' }])(
    'drops the reversal retry if the payment owner returns a different identity %j',
    async (mismatch) => {
      const retry = await reversalRetryAfterLedgerOutage();
      detailResponse = () => Response.json({ ...reversed, ...mismatch });
      const rejected = await render(retry);
      expectNoReversalReceipt(rejected);
      expect(rejected).not.toMatch(/WLT-B|ORG-B|PAY-B|private-reference/);
      expect(historyRefreshFields(rejected)).toEqual({ ctx: retry.ctx });
      expect(detailReads()).toEqual(Array(3).fill('/v1/payment-intents/PAY-A'));
      expect(creditReads()).toEqual(Array(2).fill('/v1/transactions/TXN-A'));
      expectReadOnlyRequests();
    },
  );

  it('stops rechecking when the originating transaction leaves the scoped page', async () => {
    transactionResponse = unavailable;
    const retry = historyRefreshFields(await render(fromTransaction()), postingRecheckLabel);
    expect(retry).toEqual({ ...fromTransaction(), paymentRefresh: 'true' });
    transactionItems = [];
    const stale = await render(retry);
    expect(stale).not.toContain(postingRecheckLabel);
    expect(historyRefreshFields(stale)).toEqual({ ctx: retry.ctx });
    expect(detailReads()).toHaveLength(1);
    expect(creditReads()).toHaveLength(1);
    expectReadOnlyRequests();
  });

  it('rechecks the scoped transaction selection before opening its reversal', async () => {
    items = [reversed];
    detailResponse = () => Response.json(reversed);
    const target = reversalTarget(await render(fromTransaction()));
    expect(target).toEqual({ ...fromTransaction(), paymentView: 'reversal' });
    transactionItems = [];
    const stale = await render(target);
    expect(stale).not.toContain('id="payment-reversal"');
    expect(stale).not.toContain(reversalPosted);
    expect(detailReads()).toHaveLength(1);
    expect(creditReads()).toHaveLength(1);
    expectReadOnlyRequests();
  });

  it('requires journal proof for a reversal even when the credit settled and the provider refunded', async () => {
    items = [{ ...reversed, refundJournal: null }];
    detailResponse = () => Response.json(items[0]);
    const html = await render(fromTransaction());
    expect(creditRow(html)).toContain('تسویه‌شده');
    expect(html).toContain(creditPosted);
    expect(html).toContain(reportedRefund);
    expect(html).toContain(reversalUnknown);
    expect(html).not.toContain(reversalPosted);
    const retry = historyRefreshFields(html, refundRecheckLabel);
    expect(retry).toEqual({
      ...fromTransaction(),
      paymentView: 'reversal',
      paymentRefresh: 'true',
    });
    items = [reversed];
    expect(await render(retry)).toContain('id="payment-reversal"');
    transactionItems = [];
    const stale = await render(retry);
    expect(stale).not.toContain('id="payment-reversal"');
    expect(stale).not.toContain(reversalPosted);
    expect(detailReads()).toHaveLength(2);
    expect(creditReads()).toHaveLength(2);
    expectReadOnlyRequests();
  });

  it.each([
    { sourceType: null },
    { sourceType: 'MARKETPLACE_ORDER' },
    { transactionType: 'WITHDRAWAL' },
    { sourceReference: null },
    { sourceReference: 'PAY-A/other' },
    { sourceReference: 'PAY-B' },
    { organizationId: 'ORG-B', counterpartyOrganizationId: 'ORG-A' },
    { counterpartyOrganizationId: 'ORG-B' },
    { status: 'PENDING' },
    { commissionAmountMinor: undefined },
    { commissionAmountMinor: '1' },
    { netAmountMinor: '9007199254740992' },
    { settledAt: null },
    { occurredAt: '2026-10-10T09:00:00.000001Z' },
  ])('does not link or look up a non-matching transaction %j', async (patch) => {
    transactionItems = [{ ...topUp, ...patch }];
    const html = await render(fromTransaction());
    expect(html).not.toContain(linkLabel);
    expect(html).not.toContain(creditPosted);
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
  });

  it.each([
    { payments: [] },
    { payments: [pending] },
    { payments: [{ ...payment, organizationId: 'ORG-B' }] },
    { payments: [{ ...payment, walletId: 'WLT-B' }] },
    { payments: [{ ...payment, transactionId: 'TXN-B' }] },
    { payments: [{ ...payment, amountMinor: '9007199254740992' }] },
    { payments: [payment, { ...payment, id: 'PAY-B' }] },
    {
      payments: [
        payment,
        ...Array.from({ length: 9 }, (_, i) => ({ ...pending, id: `PAY-${i}` })),
        { ...payment, id: 'PAY-EXTRA' },
      ],
    },
    { transactions: [topUp, { ...topUp, id: 'TXN-B' }] },
    { transactions: [topUp, { ...topUp, sourceReference: 'PAY-B' }] },
  ])('rejects missing or competing claims on either list %#', async (data) => {
    items = data.payments ?? items;
    transactionItems = data.transactions ?? transactionItems;
    const html = await render(fromTransaction());
    expect(html).not.toContain(linkLabel);
    expect(html).not.toContain(creditPosted);
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
  });

  it.each([
    { id: 'PAY-B' },
    { organizationId: 'ORG-B' },
    { walletId: 'WLT-B' },
    { transactionId: 'TXN-B' },
    { amountMinor: '9007199254740992' },
    { capturedAt: '2026-10-10T09:00:00.000001Z' },
  ])(
    'rejects an inconsistent off-page payment detail before following any transaction %j',
    async (patch) => {
      items = [];
      detailResponse = () => Response.json({ ...reversed, ...patch });
      const html = await render({ ...fromTransaction(), unresolved: 'true' });
      expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
      expect(creditReads()).toEqual([]);
      expect(creditRow(html)).toContain('تسویه‌شده');
      expect(html).not.toContain(linkLabel);
      expect(html).not.toContain(creditPosted);
      expect(html).not.toContain(reversalPosted);
      expect(html).not.toMatch(/private-reference|TXN-B|WLT-B|ORG-B/);
      expect(html).not.toContain(postingRecheckLabel);
      expect(html).not.toContain('name="paymentTransactionId"');
      expectReadOnlyRequests();
    },
  );

  it('verifies a credit outside the payment page through both owner reads', async () => {
    items = [];
    const html = await render({ ...fromTransaction(), paymentCursor: 'PAY-Z' });
    expect(html).toContain(creditPosted);
    expect(creditRow(html)).toContain(linkLabel);
    expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
    expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
    expectReadOnlyRequests();
  });

  it('hides only the contradicted link when a payment was opened directly', async () => {
    items = [payment, { ...payment, id: 'PAY-B', transactionId: 'TXN-B' }];
    transactionItems = [topUp, { ...topUp, id: 'TXN-B', sourceReference: 'PAY-B' }];
    transactionResponse = () => Response.json({ ...topUp, sourceReference: 'PAY-B' });
    const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
    expect(creditRow(html)).toContain('تسویه‌شده');
    expect(creditRow(html)).not.toContain(linkLabel);
    expect(html).toContain('paymentTransactionId=TXN-B');
    expect(html).toContain(creditUnknown);
    expect(html).not.toContain(creditPosted);
    expectReadOnlyRequests();
  });

  it('does not expose a link or look up a payment without simulated provider disclosure', async () => {
    providerResponse = () => Response.json({ provider: 'mock', simulated: false });
    const html = await render(fromTransaction());
    expect(creditRow(html)).toContain('تسویه‌شده');
    expect(html).not.toContain(linkLabel);
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
    expectReadOnlyRequests();
  });

  it('stops a reader without the financial role before any wallet request', async () => {
    const reader = session('ORG-A', ['OPERATOR']);
    jest.mocked(currentSession).mockResolvedValue(reader);
    const html = await render({ ...fromTransaction(), ctx: pageContext(reader) });
    expect(html).not.toMatch(/PAY-A|TXN-A|WLT-A|private-reference/);
    expect(html).not.toContain(linkLabel);
    expect(requests).toEqual([]);
  });

  it.each([
    { id: 'TXN-B' },
    { organizationId: 'ORG-B' },
    { sourceReference: 'PAY-B' },
    { status: 'FAILED' },
  ])(
    'withholds the payment and its reversal if the transaction owner disagrees %j',
    async (patch) => {
      items = [reversed];
      detailResponse = () => Response.json(reversed);
      transactionResponse = () => Response.json({ ...topUp, ...patch });
      const html = await render(fromTransaction());
      expect(html).toContain('اطلاعات پرداخت این تراکنش قابل تأیید نیست.');
      expect(html).not.toContain(linkLabel);
      expect(html).not.toContain(creditPosted);
      expect(html).not.toContain(reversalPosted);
      expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
      expectReadOnlyRequests();
    },
  );

  it.each([
    { paymentTransactionId: 'TXN-B' },
    { paymentTransactionId: ['TXN-A', 'TXN-B'] },
    { paymentId: 'PAY-A' },
    { refundSelection: 'untrusted' },
  ])('does not follow a stale or ambiguous selection %j', async (patch) => {
    const html = await render({ ...fromTransaction(), ...patch });
    expect(html).not.toContain(creditPosted);
    expect(html).not.toContain(postingRecheckLabel);
    expect(html).not.toContain('name="paymentTransactionId"');
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
  });

  it('drops the link and selected transaction on an organization switch', async () => {
    transactionResponse = unavailable;
    const requested = { ...fromTransaction(), paymentView: 'reversal' };
    const retry = historyRefreshFields(await render(requested), postingRecheckLabel);
    expect(retry).toEqual({ ...requested, paymentRefresh: 'true' });
    const before = requests.length;
    const switched = session('ORG-B');
    jest.mocked(currentSession).mockResolvedValue(switched);
    const html = await render(retry);
    expect(html).not.toMatch(/PAY-A|TXN-A|WLT-A|private-reference|paymentView/);
    expectNoReversalReceipt(html);
    expect(html).not.toContain(postingRecheckLabel);
    expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
    expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
    expectReadOnlyRequests(requests.slice(0, before));
    expectReadOnlyRequests(requests.slice(before), switched);
  });
});

function expectOriginalCreditLink(html: string, filters = ''): URL {
  const token = html.match(/&amp;paymentReturn=([\w-]+\.[\w-]+)&amp;ctx=/)?.[1];
  expect(token).toBeDefined();
  const query = `from=wallet${filters}&paymentReturn=${token}&ctx=${pageContext(session())}`;
  const href = `href="/transactions/TXN-A?${query.replaceAll('&', '&amp;')}"`;
  expect(html.match(/href="\/transactions\/[^"]+"/g)).toEqual([href]);
  expect(html).toContain('مشاهدهٔ تراکنش اصلی افزایش موجودی');
  expect(html.replace(href, '')).not.toMatch(/TXN-A|private-reference|private-actor|JRN-PRIVATE/);
  return new URL(`/transactions/TXN-A?${query}`, 'https://wallet.test');
}

async function openPosting(
  url: URL,
  patch: Record<string, string | string[]> = {},
): Promise<string> {
  const page = await TransactionPage({
    params: Promise.resolve({ id: url.pathname.split('/').at(-1) ?? '' }),
    searchParams: Promise.resolve({ ...Object.fromEntries(url.searchParams), ...patch }),
  });
  return renderToStaticMarkup((page.props as { children: React.ReactNode }).children);
}

it('exposes the verified transaction ID only on the selected payment detail', async () => {
  const row = { id: payment.id, amountMinor: payment.amountMinor, createdAt, progress: 'CAPTURED' };
  expect(await fetchPaymentIntents(session(), wallet)).toEqual({
    kind: 'OK',
    data: { items: [row] },
  });
  expect(creditReads()).toEqual([]);
  expect(await fetchPaymentIntent(session(), wallet, payment.id)).toEqual({
    kind: 'OK',
    data: {
      ...row,
      capturedAt: createdAt,
      refundedAt: null,
      originalCredit: 'POSTED',
      verifiedTransactionId: topUp.id,
      refundJournal: null,
    },
  });
  expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
  expectReadOnlyRequests();
});

it.each(['SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN'])(
  'rejects a foreign credit even when %s can read the transaction',
  async (role) => {
    transactionResponse = () => Response.json({ ...topUp, organizationId: 'ORG-B' });
    const result = await fetchPaymentIntent(session('ORG-A', [role]), wallet, payment.id);
    expect(result).toMatchObject({ kind: 'OK', data: { originalCredit: 'UNVERIFIED' } });
    expect(JSON.stringify(result)).not.toMatch(/ORG-B|TXN-A|private-actor/);
    expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
  },
);

it.each([
  { id: 'TXN-B' },
  { counterpartyOrganizationId: 'ORG-B' },
  { transactionType: 'MARKETPLACE_ORDER' },
  { businessLine: 'PARTS' },
  { sourceType: 'OTHER' },
  { sourceReference: 'PAY-B' },
  { currency: 'USD' },
  { grossAmountMinor: '9007199254740992', netAmountMinor: '9007199254740992' },
  { commissionAmountMinor: '1', netAmountMinor: '9007199254740992' },
  { status: 'REVERSED' },
  { status: 'HELD' },
  { settledAt: null },
  { occurredAt: '2026-10-10T08:59:59.999Z' },
  { settledAt: '2026-10-10T09:00:00.0001Z' },
])('keeps capture separate from mismatched credit evidence %j', async (patch) => {
  transactionResponse = () => Response.json({ ...topUp, ...patch });
  const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
  expect(html).toContain('پرداخت تأیید شد');
  expect(html).toContain(creditUnknown);
  expect(html).not.toContain(creditPosted);
  expect(html).not.toContain(formatMoney('9007199254740992'));
  expect(html).not.toMatch(/\/transactions\/|TXN-|ORG-B|PAY-B|private-actor|بازپرداخت تکمیل شد/);
});

it.each([401, 403, 404, 503])(
  'preserves pending refund progress on transaction HTTP %i',
  async (status) => {
    items = [refund];
    detailResponse = () => Response.json(refund);
    transactionResponse = () => Response.json({ message: 'PRIVATE_CODE' }, { status });
    const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
    expect(html).toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
    expect(html).toContain(creditUnknown);
    expect(html).not.toContain(creditPosted);
    expect(html).not.toMatch(
      /\/transactions\/|PRIVATE_CODE|TXN-A|بازپرداخت تکمیل شد|method="post"/i,
    );
    expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
    expectReadOnlyRequests();
  },
);

it.each([undefined, null, 'UNVERIFIED', 'JRN-PRIVATE', { status: 'POSTED' }])(
  'keeps missing or invalid reversal evidence unverified %#',
  async (refundJournal) => {
    const row = {
      ...reconciled,
      capturedAt: createdAt,
      refundJournal,
      reversalJournalId: 'JRN-PRIVATE',
    };
    items = [row];
    detailResponse = () => Response.json(row);
    const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
    expect(html).toContain(creditPosted);
    expectOriginalCreditLink(html);
    expect(html).toContain(reversalUnknown);
    expect(html).not.toContain(reversalPosted);
    expect(html).toContain(reportedRefund);
    expect(html).not.toMatch(/بازپرداخت تکمیل شد|زمان تکمیل بازپرداخت/);
    expectReadOnlyRequests();
  },
);

it.each([
  undefined,
  null,
  'INVALID-PRIVATE',
  '2026-10-10T08:59:59.999Z',
  '2026-10-10T10:00:00.0001Z',
])(
  'keeps the credit but withholds a reversal with an unverified posting time %p',
  async (refundJournalPostedAt) => {
    const posted = { ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' };
    items = [posted];
    detailResponse = () => Response.json({ ...posted, refundJournalPostedAt });
    const html = await render({
      ctx: pageContext(session()),
      paymentId: payment.id,
      paymentView: 'reversal',
    });
    expectOriginalCreditLink(html);
    expect(html).toContain(reversalUnknown);
    expect(html).not.toMatch(
      /مشاهدهٔ سند برگشت|id="payment-reversal"|بازپرداخت تکمیل شد|INVALID-PRIVATE/,
    );
    expectReadOnlyRequests();
  },
);

it('withholds the link and reversal when the original credit belongs to another tenant', async () => {
  items = [];
  detailResponse = () =>
    Response.json({ ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' });
  transactionResponse = () => Response.json({ ...topUp, organizationId: 'ORG-B' });
  const html = await render({
    ctx: pageContext(session()),
    paymentId: payment.id,
    paymentView: 'reversal',
  });
  expect(html).not.toMatch(/مشاهدهٔ سند برگشت|id="payment-reversal"/);
  expect(html).toContain(creditUnknown);
  expect(html).not.toContain(creditPosted);
  expect(html).toContain(reversalUnknown);
  expect(html).not.toContain(reversalPosted);
  expect(html).not.toMatch(/\/transactions\/|ORG-B|TXN-A|بازپرداخت تکمیل شد/);
  expectReadOnlyRequests();
});

describe('refund posting recheck', () => {
  const posted = { ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' };

  async function unverifiedRefundFields(): Promise<Record<string, string>> {
    items = [posted];
    detailResponse = () =>
      Response.json({ ...posted, refundJournal: 'UNVERIFIED', refundJournalPostedAt: null });
    const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
    return historyRefreshFields(html, refundRecheckLabel);
  }

  it('keeps the receipt request through a temporary payment owner outage', async () => {
    const fields = await unverifiedRefundFields();
    detailResponse = unavailable;
    const failed = await render(fields);
    expect(failed).not.toMatch(/id="payment-reversal"|بازپرداخت تکمیل شد|PRIVATE_CODE/);
    const retry = historyRefreshFields(failed, 'تلاش دوباره برای دریافت وضعیت پرداخت');
    expect(retry).toEqual({
      ctx: pageContext(session()),
      paymentId: payment.id,
      paymentView: 'reversal',
    });
    detailResponse = () => Response.json(posted);
    const opened = await render(retry);
    expect(opened).toContain('id="payment-reversal"');
    expect(detailReads()).toHaveLength(3);
    expect(creditReads()).toHaveLength(2);
    expectReadOnlyRequests();
  });

  it('recovers off-page on duplicate clicks with fresh owner reads and keeps both histories', async () => {
    const list = {
      ctx: pageContext(session()),
      status: 'SETTLED',
      transactionType: 'WALLET_TOP_UP',
      cursor: 'TXN-Z',
      pendingRefund: 'true',
      paymentCursor: 'PAY-OLD',
    };
    const query = { ...list, paymentId: payment.id };
    items = [];
    detailResponse = () => Response.json(posted);
    transactionResponse = unavailable;
    const html = await render(query);
    expect(html).toContain(reversalUnknown);
    expect(html).toContain('aria-describedby="payment-posting-note"');
    expect(html).toContain('پرداخت یا بازپرداخت تازه‌ای انجام نمی‌شود.');
    expect(html).not.toContain('id="payment-reversal"');
    const retry = historyRefreshFields(html, refundRecheckLabel);
    expect(retry).toEqual({ ...query, paymentView: 'reversal', paymentRefresh: 'true' });

    transactionResponse = () => Response.json(topUp);
    for (const opened of await Promise.all([render(retry), render(retry)])) {
      expect(opened.match(/id="payment-reversal"/g)).toHaveLength(1);
      expect(opened).toContain(formatMoney(payment.amountMinor));
      expect(opened).toContain(formatJalaliDateTime(posted.refundJournalPostedAt));
      expect(opened).not.toContain(refundRecheckLabel);
      expect(historyTarget(opened, 'بازگشت به فهرست پرداخت‌ها')).toEqual(list);
    }
    expect(detailReads()).toEqual(Array(3).fill('/v1/payment-intents/PAY-A'));
    expect(creditReads()).toEqual(Array(3).fill('/v1/transactions/TXN-A'));
    expectReadOnlyRequests();
  });

  it.each([
    [
      'denied',
      () => Response.json({ message: 'PRIVATE_CODE' }, { status: 403 }),
      'اطلاعات این پرداخت در دسترس نیست',
    ],
    [
      'foreign organization',
      () => Response.json({ ...posted, organizationId: 'ORG-B' }),
      'اطلاعات این پرداخت قابل تأیید نیست',
    ],
    [
      'changed amount',
      () => Response.json({ ...posted, amountMinor: '9007199254740992' }),
      'اطلاعات این پرداخت قابل تأیید نیست',
    ],
  ] as const)(
    'withholds the receipt and stops before the credit read on %s',
    async (_reason, response, warning) => {
      const retry = await unverifiedRefundFields();
      detailResponse = response;
      const rejected = await render(retry);
      expect(rejected).toContain(warning);
      expect(rejected).not.toMatch(/id="payment-reversal"|بازپرداخت تکمیل شد|PRIVATE_CODE|ORG-B/);
      expect(rejected).not.toContain(refundRecheckLabel);
      expect(historyRefreshFields(rejected)).toEqual({ ctx: pageContext(session()) });
      expect(detailReads()).toHaveLength(2);
      expect(creditReads()).toHaveLength(1);
      expectReadOnlyRequests();
    },
  );
});

it('revalidates one posting on open and refresh without exposing private journal fields', async () => {
  const query = {
    ctx: pageContext(session()),
    status: 'SETTLED',
    transactionType: 'WALLET_TOP_UP',
    cursor: 'TXN-Z',
    paymentId: payment.id,
  };
  const posted = {
    ...reconciled,
    capturedAt: createdAt,
    refundJournal: 'POSTED',
    reversalJournalId: 'JRN-PRIVATE',
    reversalReason: 'private-reason',
  };
  items = [posted];
  detailResponse = () => Response.json(posted);
  const html = await render({ ...query, returnTo: 'https://other.test', flash: 'private-flash' });
  const target = reversalTarget(html);
  expect(target).toEqual({ ...query, paymentView: 'reversal' });
  expect(html).not.toContain('id="payment-reversal"');
  const opened = await render(target);
  const refresh = historyRefreshFields(opened);
  expect(refresh).toEqual({ ...target, paymentRefresh: 'true' });
  const replay = await render(refresh);
  for (const current of [opened, replay]) {
    expectOriginalCreditLink(current, '&status=SETTLED&transactionType=WALLET_TOP_UP&cursor=TXN-Z');
    expect(current.match(/id="payment-reversal"/g)).toHaveLength(1);
    const receipt = current.split('id="payment-reversal"')[1]?.split('</section>')[0] ?? '';
    expect(receipt).toContain(formatJalaliDateTime(reconciled.refundJournalPostedAt));
    expect(receipt).not.toContain(formatJalaliDateTime(reconciled.refundedAt));
    expect(receipt).toContain(formatMoney(payment.amountMinor));
    expect(current).toContain('بستن جزئیات سند برگشت');
    expect(current).not.toMatch(/private-|other\.test|JRN-PRIVATE/);
  }
  detailResponse = () => Response.json({ ...posted, refundJournal: null });
  const stale = await render({
    ...target,
    refundJournal: 'POSTED',
    refundJournalPostedAt: posted.refundJournalPostedAt,
  });
  expect(stale).toContain(reversalUnknown);
  expect(stale).not.toMatch(/مشاهدهٔ سند برگشت|id="payment-reversal"|بازپرداخت تکمیل شد/);
  expect(detailReads()).toHaveLength(4);
  expect(creditReads()).toHaveLength(4);
  expectReadOnlyRequests();
});

it('confirms only the selected reversal and reads only its original credit', async () => {
  const row = { ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' };
  items = [{ ...row, id: 'PAY-B', transactionId: 'TXN-B' }, row];
  detailResponse = () => Response.json(row);
  const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
  expectOriginalCreditLink(html);
  expect(html).toContain(reversalPosted);
  expect(html).not.toContain('TXN-B');
  expect(historyRows(html)).toEqual([
    expect.stringContaining(reportedRefund),
    expect.stringContaining('بازپرداخت تکمیل شد'),
  ]);
  expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
  expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
  expectReadOnlyRequests();
});

it('reopens the same payment after fixture reconciliation removes it from pending refunds', async () => {
  const query = {
    ctx: pageContext(session()),
    status: 'SETTLED',
    transactionType: 'WALLET_TOP_UP',
    cursor: 'TXN-OTHER',
    pendingRefund: 'true',
    paymentCursor: 'PAY-OLD',
    paymentId: payment.id,
  };
  const capture = `زمان تأیید پرداخت ${formatJalaliDateTime(awaitingReversal.capturedAt)}`;
  items = [awaitingReversal];
  detailResponse = () =>
    Response.json({
      ...awaitingReversal,
      refundJournal: 'POSTED',
      refundJournalPostedAt: reconciled.refundJournalPostedAt,
    });
  const capturedUtc = '2026-10-10T09:30:00.000Z';
  transactionResponse = () =>
    Response.json({ ...topUp, occurredAt: capturedUtc, settledAt: capturedUtc });
  const before = await render({ ...query, paymentView: 'reversal' });
  expect(before).not.toMatch(/مشاهدهٔ سند برگشت|id="payment-reversal"/);
  expect(before).not.toContain(reversalPosted);
  expect(before).not.toContain(reversalUnknown);
  expect(before).toContain('در انتظار ثبت سند برگشت در دفتر کل');
  expect(before).toContain(capture);
  expect(before).not.toMatch(/زمان تکمیل بازپرداخت|بازپرداخت تکمیل شد/);

  items = [];
  detailResponse = () =>
    Response.json({ ...reconciled, refundJournal: 'POSTED', reversalJournalId: 'JRN-PRIVATE' });
  const after = await render(query);
  expect(after).toContain(reversalPosted);
  expect(after).not.toMatch(/JRN-PRIVATE|POSTED/);
  expect(after).toContain(capture);
  expect(after).toContain('بازپرداخت تکمیل شد');
  expect(after).toContain(`زمان تکمیل بازپرداخت ${formatJalaliDateTime(reconciled.refundedAt)}`);
  expect(after).not.toContain('در انتظار ثبت سند برگشت');
  for (const html of [before, after]) {
    expect(html).toContain(creditPosted);
    expectOriginalCreditLink(
      html,
      '&status=SETTLED&transactionType=WALLET_TOP_UP&cursor=TXN-OTHER',
    );
    expect(html).toContain(formatMoney(payment.amountMinor));
    expect(html).not.toMatch(/REFUNDED|method="post"/i);
  }
  const allLink = after.match(/href="([^"]+)"[^>]*>\s*نمایش همهٔ سوابق\s*<\/a>/)?.[1];
  expect(allLink).toBeDefined();
  const allUrl = new URL(allLink?.replaceAll('&amp;', '&') ?? '', 'http://wallet.test');
  expect(allUrl.pathname + allUrl.hash).toBe('/wallet#payment-history');
  const allQuery = Object.fromEntries(allUrl.searchParams);
  expect(allQuery).toEqual({
    ctx: query.ctx,
    status: query.status,
    transactionType: query.transactionType,
    cursor: query.cursor,
  });
  const all = await render(allQuery);
  expect(all).toContain('سوابق افزایش موجودی و بازپرداخت');
  expect(all).not.toMatch(
    /PAY-OLD|PAY-A|TXN-A|private-reference|private-actor|REFUNDED|method="post"/i,
  );
  expect(historySearches()).toEqual([
    `${refundSearch}&cursor=PAY-OLD`,
    `${refundSearch}&cursor=PAY-OLD`,
    '?limit=11',
  ]);
  expect(
    requests.filter(({ url }) => url.pathname === '/v1/transactions').map(({ url }) => url.search),
  ).toEqual(
    Array(3).fill('?limit=20&status=SETTLED&transactionType=WALLET_TOP_UP&cursor=TXN-OTHER'),
  );
  expect(detailReads()).toEqual(Array(2).fill('/v1/payment-intents/PAY-A'));
  expect(creditReads()).toEqual(Array(2).fill('/v1/transactions/TXN-A'));
  expectReadOnlyRequests();
});

it.each([
  { ...payment, capturedAt: '2026-10-10T12:29:59.999+03:30' },
  { ...reconciled, refundedAt: '2026-10-10T09:29:59.999Z' },
  { ...reconciled, capturedAt: '2026-10-10T10:00:00.0001Z' },
  { ...reconciled, refundedAt: 'PRIVATE_TIMESTAMP' },
  { ...reconciled, failedAt: createdAt },
  { ...awaitingReversal, refundedAt: reconciled.refundedAt },
  { ...reconciled, failureReason: 'PRIVATE_CODE' },
])('withholds inconsistent payment timestamps and failure text %#', async (invalid) => {
  items = [];
  detailResponse = () => Response.json(invalid);
  const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
  expect(html).toContain('اطلاعات این پرداخت قابل تأیید نیست');
  expect(html).not.toMatch(/زمان تأیید پرداخت|زمان تکمیل بازپرداخت|بازپرداخت تکمیل شد|PRIVATE_/);
  expect(html).not.toContain(formatMoney(payment.amountMinor));
  items = [invalid];
  expect(await fetchPaymentIntents(session(), wallet)).toMatchObject({ kind: 'MALFORMED' });
});

function historyRefreshFields(html: string, expectedLabel?: string): Record<string, string> {
  const form =
    html.match(/<form[^>]*action="\/wallet#payment-history"[^>]*>.*?<\/form>/s)?.[0] ?? '';
  expect(form).toContain('method="get"');
  if (expectedLabel) {
    expect(form).toContain(expectedLabel);
    expect(form).toContain('type="submit"');
    expect(form).not.toMatch(/formaction|formmethod/i);
  }
  expect(form.match(/name="ctx"/g)).toHaveLength(1);
  return Object.fromEntries(
    Array.from(form.matchAll(/name="([^"]+)" value="([^"]*)"/g), (match) => [match[1], match[2]]),
  );
}

it('refreshes only the callback row and its refund counts while the list trails the owner', async () => {
  const other = { ...refund, id: 'PAY-B', transactionId: 'TXN-B' };
  items = [other, refund];
  detailResponse = () => Response.json(refund);
  const opened = await render({ ctx: pageContext(session()), paymentId: payment.id });
  expectRefundCounts(opened, '۲', '۰', '۰');
  const [unselected] = historyRows(opened);
  expect(unselected).toContain('PAY-B');

  detailResponse = () => Response.json({ ...awaitingReversal, capturedAt: createdAt });
  const waiting = await render(historyRefreshFields(opened));
  expectRefundCounts(waiting, '۱', '۱', '۰');
  expect(historyRows(waiting)).toEqual([
    unselected,
    expect.stringContaining('بازپرداخت تأیید شد، در انتظار ثبت سند برگشت در دفتر کل'),
  ]);
  expect(waiting).not.toContain(reversalPosted);

  const resolved = { ...reconciled, capturedAt: createdAt };
  detailResponse = () => Response.json(resolved);
  const reported = await render(historyRefreshFields(waiting));
  expectRefundCounts(reported, '۱', '۰', '۰');
  expect(historyRows(reported)).toEqual([unselected, expect.stringContaining(reportedRefund)]);
  expect(reported).not.toContain('بازپرداخت تکمیل شد');

  detailResponse = () => Response.json({ ...resolved, refundJournal: 'POSTED' });
  const posted = await render(historyRefreshFields(reported));
  expectRefundCounts(posted, '۱', '۰', '۰');
  expect(historyRows(posted)).toEqual([unselected, expect.stringContaining('بازپرداخت تکمیل شد')]);
  expect(posted).toContain(reversalPosted);
  expect(posted).not.toMatch(/مشاهدهٔ پروندهٔ بازپرداخت|private-reference|TXN-B/);
  expect(detailReads()).toEqual(Array(4).fill('/v1/payment-intents/PAY-A'));
  expect(creditReads()).toEqual(Array(4).fill('/v1/transactions/TXN-A'));
  expectReadOnlyRequests();
});

it.each([
  ['unresolved', filteredSearch],
  ['pendingRefund', refundSearch],
] as const)(
  'keeps %s pageable when a callback resolves its last visible row',
  async (mode, search) => {
    const ctx = pageContext(session());
    const page = { ctx, [mode]: 'true', paymentCursor: 'PAY-OLD' };
    const query = { ...page, paymentId: payment.id };
    const older = { ...refund, id: 'PAY-OLDER', transactionId: 'TXN-OLDER' };
    items = [
      ...Array.from({ length: 9 }, (_, i) => ({
        ...refund,
        id: `PAY-${i}`,
        transactionId: `TXN-${i}`,
      })),
      refund,
      older,
    ];
    detailResponse = () => Response.json({ ...awaitingReversal, capturedAt: createdAt });
    const opened = await render(query);
    expectRefundCounts(opened, '۹', '۱', '۰');
    expect(historyTarget(opened, olderPayments).paymentCursor).toBe(payment.id);
    const remaining = historyRows(opened).slice(0, -1);
    expect(remaining).toHaveLength(9);

    // The callback lands after the queue snapshot. The list still trails the detail on retry.
    const resolved = { ...reconciled, capturedAt: createdAt };
    historyResponse = () => {
      const snapshot = Response.json({ items });
      detailResponse = () => Response.json(resolved);
      return snapshot;
    };
    const refreshed = await render(historyRefreshFields(opened));
    const again = historyRefreshFields(refreshed, refundRecheckLabel);
    expect(again).toEqual({ ...query, paymentView: 'reversal' });
    const repeated = await render(again);
    for (const html of [refreshed, repeated]) {
      expect(historyRows(html)).toEqual(remaining);
      expectRefundCounts(html, '۹', '۰', '۰');
      expect(html).toContain(reportedRefund);
      expect(html).toContain(reversalUnknown);
      expect(html).not.toContain(reversalPosted);
      expect(html).not.toContain('id="payment-reversal"');
      expect(html).not.toMatch(/بازپرداخت تکمیل شد|PAY-OLDER|TXN-OLDER|TXN-\d/);
      expectOriginalCreditLink(html);
      expect(historyTarget(html, olderPayments).paymentCursor).toBe('PAY-8');
    }

    historyResponse = undefined;
    items = [older];
    const next = await render(historyTarget(repeated, olderPayments));
    expect(historyRows(next)).toEqual([expect.stringContaining(older.id)]);
    expect(historyTarget(next, previousPayments)).toEqual(page);
    items = [resolved];
    const all = await render(historyTarget(repeated, 'نمایش همهٔ سوابق'));
    expect(historyRows(all)).toEqual([expect.stringContaining(reportedRefund)]);
    expect(all).not.toContain('بازپرداخت تکمیل شد');
    expect(historySearches()).toEqual([
      ...Array(3).fill(`${search}&cursor=PAY-OLD`),
      `${search}&cursor=PAY-8`,
      '?limit=11',
    ]);
    expect(detailReads()).toEqual(Array(3).fill('/v1/payment-intents/PAY-A'));
    expect(creditReads()).toEqual(Array(3).fill('/v1/transactions/TXN-A'));
    expectReadOnlyRequests();
  },
);

it.each([
  [
    'unresolved',
    pending,
    { ...pending, status: 'FAILED', failureReason: 'PRIVATE_CODE' },
    'افزایش موجودی ناموفق بود',
  ],
  [
    'pendingRefund',
    { ...payment, failureReason: 'REFUND_DECLINED_RELEASE_PENDING' },
    payment,
    creditUnknown,
  ],
] as const)(
  'removes a resolved %s row only after the amount matches exactly',
  async (mode, listed, resolved, label) => {
    const query = { ctx: pageContext(session()), [mode]: 'true', paymentId: payment.id };
    items = [listed];
    transactionResponse = unavailable;
    detailResponse = () => Response.json({ ...resolved, amountMinor: '9007199254740992' });
    const rejected = await render(query);
    expect(rejected).toContain('اطلاعات این پرداخت قابل تأیید نیست');
    expect(historyRows(rejected)).toEqual([expect.stringContaining(payment.id)]);
    expect(creditReads()).toEqual([]);

    detailResponse = () => Response.json(resolved);
    const verified = await render(query);
    expect(verified).toContain('درخواستی برای نمایش وجود ندارد');
    expect(verified).toContain(label);
    expect(verified).not.toContain(creditPosted);
    expect(verified).not.toMatch(/مشاهدهٔ پروندهٔ بازپرداخت|بازپرداخت تکمیل شد|TXN-A|PRIVATE_CODE/);
    expectReadOnlyRequests();
  },
);

it('updates the authorized case link when a callback reports a refund hold and its release', async () => {
  const actor = session('ORG-A', ['SYSTEM_ADMIN']);
  jest.mocked(currentSession).mockResolvedValue(actor);
  const held = { ...payment, failureReason: 'REFUND_DECLINED_RELEASE_PENDING' };
  detailResponse = () => Response.json(held);
  const html = await render({ ctx: pageContext(actor), paymentId: payment.id });
  expectRefundCounts(html, '۰', '۰', '۱');
  expect(historyRows(html)).toEqual([expect.stringContaining('مشاهدهٔ پروندهٔ بازپرداخت PAY-A')]);

  items = [held];
  detailResponse = () => Response.json(payment);
  const released = await render(historyRefreshFields(html));
  expectRefundCounts(released, '۰', '۰', '۰');
  expect(historyRows(released)).toEqual([expect.stringContaining('پرداخت تأیید شد')]);
  expect(released).not.toMatch(/مشاهدهٔ پروندهٔ بازپرداخت|بازپرداخت تکمیل شد/);
  expectReadOnlyRequests(requests, actor);
});

it.each([
  ['stale', refund],
  ['wrong payment', { ...reconciled, capturedAt: createdAt, id: 'PAY-B' }],
  ['foreign tenant', { ...reconciled, capturedAt: createdAt, organizationId: 'ORG-B' }],
  ['foreign wallet', { ...reconciled, capturedAt: createdAt, walletId: 'WLT-B' }],
] as const)('keeps the listed refund intact on a %s callback refresh', async (_, detail) => {
  const listed = { ...awaitingReversal, capturedAt: createdAt };
  items = [listed];
  detailResponse = () => Response.json(listed);
  const opened = await render({ ctx: pageContext(session()), paymentId: payment.id });
  detailResponse = () => Response.json({ ...detail, refundJournal: 'POSTED' });
  const rejected = await render(historyRefreshFields(opened));
  expect(rejected).toContain('اطلاعات این پرداخت قابل تأیید نیست');
  expect(historyRows(rejected)).toEqual(historyRows(opened));
  expectRefundCounts(rejected, '۰', '۱', '۰');
  expect(rejected).not.toMatch(/PAY-B|ORG-B|WLT-B|private-reference|بازپرداخت تکمیل شد/);
  expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
  expectReadOnlyRequests();
});

it('reopens a pending payment and refreshes its outcome after it leaves the filtered page', async () => {
  const ctx = pageContext(session());
  const query = {
    ctx,
    status: 'SETTLED',
    cursor: 'TXN-OTHER',
    unresolved: 'true',
    paymentCursor: 'PAY-OLD',
  };
  const list =
    '/wallet?status=SETTLED&amp;cursor=TXN-OTHER&amp;unresolved=true&amp;paymentCursor=PAY-OLD';
  items = [pending];
  expect(await render(query)).toContain(
    `href="${list}&amp;paymentId=PAY-A&amp;ctx=${ctx}#payment-history"`,
  );
  expect(detailReads()).toEqual([]);
  detailResponse = () =>
    Response.json({ ...pending, status: 'AUTHORIZED', failureReason: 'CAPTURED_NOT_CREDITED' });
  const selected = { ...query, paymentId: payment.id };
  const opened = await render(selected);
  expect(historyRows(opened)).toEqual([expect.stringContaining('در انتظار تعیین نتیجهٔ پرداخت')]);
  expect(opened).not.toContain(creditPosted);
  expect(opened).not.toContain('/transactions/');
  expect(opened).not.toMatch(/زمان تأیید پرداخت|زمان تکمیل بازپرداخت/);
  expect(creditReads()).toEqual([]);
  expect(opened).not.toMatch(/موجودی افزایش یافت|CAPTURED_|private-reference|method="post"/i);
  expect(opened).toContain(`href="${list}&amp;ctx=${ctx}#payment-history"`);
  const refresh = historyRefreshFields(opened);
  expect(refresh).toEqual({ ...selected, paymentRefresh: 'true' });
  items = [];
  detailResponse = () => Response.json(payment);
  const outcome = await render(refresh);
  expect(outcome).not.toContain('name="paymentRefresh"');
  expect(outcome).toContain(creditPosted);
  expectOriginalCreditLink(outcome, '&status=SETTLED&cursor=TXN-OTHER');
  expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
  expect(outcome).toContain(`زمان تأیید پرداخت ${formatJalaliDateTime(payment.capturedAt)}`);
  expect(outcome).not.toContain('زمان تکمیل بازپرداخت');
  expect(outcome).toContain(formatMoney(payment.amountMinor));
  expect(outcome).not.toMatch(/method="post"/i);
  expect(detailReads()).toEqual(Array(2).fill('/v1/payment-intents/PAY-A'));
  expectReadOnlyRequests();
});

const unavailable = (): Response => Response.json({ message: 'PRIVATE_CODE' }, { status: 503 });

describe('persisted authorization recheck', () => {
  const label = 'استعلام نتیجهٔ همین پرداخت';
  const authorization = {
    ...payment,
    status: 'AUTHORIZED',
    authorizedAt: createdAt,
    failedAt: null,
    capturedAt: null,
    transactionId: null,
    creditJournal: null,
    canRecheck: true,
  };
  const selection = { ctx: pageContext(session()), paymentId: payment.id };

  beforeEach(() => {
    items = [authorization];
    detailResponse = () => Response.json(authorization);
  });

  function recheckForm(html: string): FormData {
    const forms = Array.from(
      html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g),
      ([form]) => form,
    ).filter((form) => form.includes(label));
    expect(forms).toHaveLength(1);
    const data = new FormData();
    for (const [, name, value] of (forms[0] ?? '').matchAll(
      /<input [^>]*name="([^"]+)"[^>]*value="([^"]*)"/g,
    )) {
      if (name && value) data.append(name, value);
    }
    expect([...data.keys()].sort()).toEqual(
      [CSRF_FIELD, SUBMISSION_FIELD, PAYMENT_RECHECK_FIELD].sort(),
    );
    expect(data.get(CSRF_FIELD)).toBe(session().csrfToken);
    return data;
  }

  async function submitRecheck(form: FormData): Promise<Record<string, string>> {
    try {
      await recheckTopUp(form);
    } catch (error) {
      const digest = (error as { digest?: string }).digest;
      expect(digest).toMatch(/^NEXT_REDIRECT;/);
      const url = new URL(digest?.split(';')[2] ?? '', 'https://wallet.test');
      expect(url.origin + url.pathname).toBe('https://wallet.test/wallet');
      if (url.search) expect(url.hash).toBe('#payment-history');
      return Object.fromEntries(url.searchParams);
    }
    throw new Error('Expected the payment status redirect');
  }

  function recheckKeys(): string[] {
    return requests
      .filter(({ init }) => init.method !== 'GET')
      .map(({ url, init }) => {
        expect(url.pathname + url.search).toBe('/v1/payment-intents/PAY-A/recheck');
        expect(init.method).toBe('POST');
        expect(JSON.parse(String(init.body))).toEqual({ walletId: wallet.id });
        const headers = new Headers(init.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + session().accessToken);
        expect(headers.get('x-organization-id')).toBe(wallet.organizationId);
        expect(headers.get('idempotency-key')).toBeTruthy();
        return headers.get('idempotency-key') ?? '';
      });
  }

  it('recovers from a fresh history link without a saved form and never replays a completed payment', async () => {
    const list = await render();
    expect(list).not.toContain(label);
    const query = historyTarget(list, 'مشاهدهٔ پرداخت');
    expect(query).toEqual(selection);
    const html = await render(query);
    expect(html).toContain(formatMoney(payment.amountMinor));
    expect(html).toContain('درگاه شبیه‌سازی‌شده');
    expect(html).not.toMatch(/private-reference|canRecheck|AUTHORIZED/);
    expect(html).not.toContain(creditPosted);
    const form = recheckForm(await render(query));
    expectReadOnlyRequests();
    expect(await restoreTopUp(session(), wallet.id)).toMatchObject({ kind: 'IDLE' });
    recheckResponse = () => {
      items = [payment];
      detailResponse = () => Response.json(payment);
      throw new TypeError('lost status reply');
    };
    const target = await submitRecheck(form);
    expect(target).toEqual({ ...query, paymentRefresh: 'true' });
    const confirmed = await render(target);
    expect(confirmed).toContain(creditPosted);
    expectOriginalCreditLink(confirmed);
    expect(confirmed).not.toContain(label);
    expect(await submitRecheck(form)).toEqual(target);
    expect(recheckKeys()).toHaveLength(1);
    expect(await restoreTopUp(session(), wallet.id)).toMatchObject({ kind: 'IDLE' });
  });

  it('keeps the signed unresolved history position when the verified payment leaves the list', async () => {
    const position = paymentHistoryNavigation(
      session(),
      wallet,
      'unresolved',
      { cursor: 'PAY-OLD', nextCursor: 'PAY-OLDER' },
      undefined,
    ).next;
    expect(position?.paymentTrail).toBeTruthy();
    const query = { ...selection, ...position, unresolved: 'true' };
    const form = recheckForm(await render({ ...query, paymentRefresh: 'true' }));
    const target = await submitRecheck(form);
    expect(target).toEqual(query);
    items = [];
    detailResponse = () => Response.json(payment);
    const confirmed = await render(target);
    expect(confirmed).toContain(creditPosted);
    expect(confirmed).not.toContain(label);
    expect(historyRefreshFields(confirmed)).toEqual({ ...query, paymentRefresh: 'true' });
    expect(recheckKeys()).toHaveLength(1);
  });

  it('rejects an expired signed check before reading the wallet or checking the provider', async () => {
    const form = recheckForm(await render(selection));
    const before = requests.length;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
    try {
      expect(await submitRecheck(form)).toEqual({});
      expect(requests).toHaveLength(before);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps an existing hold under independent reconciliation after an exact owner recheck', async () => {
    await prepareHeldWallet();
    const readAt = Date.now();
    const held = await readHeldSnapshot(readAt);
    expect(held.kind).toBe('HELD');
    referenceResponse = (key) => Response.json(ownerReference(key));
    expect(await render(selection)).not.toContain(label);
    detailResponse = () => Response.json({ ...authorization, id: exactId });
    const query = { ...selection, paymentId: exactId };
    const form = recheckForm(await render(query));
    const target = await submitRecheck(form);
    expect(target.paymentId).toBe(exactId);
    detailResponse = () => Response.json({ ...payment, id: exactId });
    transactionResponse = () => Response.json({ ...topUp, sourceReference: exactId });
    const confirmed = await render(target);
    expectHeldTopUpReturn(confirmed);
    expect(confirmed).toContain(creditPosted);
    expect(confirmed).toContain('رها کردن و ثبت درخواست تازه');
    expect(await readHeldSnapshot(readAt)).toEqual(held);
    expect(
      requests.filter(({ init }) => init.method === 'POST').map(({ url }) => url.pathname),
    ).toEqual(['/v1/wallets/WLT-A/top-up', '/v1/payment-intents/' + exactId + '/recheck']);
  });

  it('reuses the recheck key across duplicate submissions and treats an acknowledgement as inconclusive', async () => {
    const form = recheckForm(await render(selection));
    const target = await submitRecheck(form);
    recheckResponse = unavailable;
    expect(await submitRecheck(form)).toEqual(target);
    const html = await render(target);
    expect(html).toContain(label);
    expect(html).not.toContain(creditPosted);
    expect(html).not.toContain('PRIVATE_CODE');
    const keys = recheckKeys();
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect(creditReads()).toEqual([]);
  });

  it.each([undefined, null, 'UNVERIFIED', 'PENDING'])(
    'requires posted journal proof even with a settled wallet transaction (%s)',
    async (creditJournal) => {
      const target = await submitRecheck(recheckForm(await render(selection)));
      const captured = { ...payment, creditJournal };
      items = [captured];
      detailResponse = () => Response.json(captured);
      const html = await render(target);
      expect(html).toContain(creditUnknown);
      expect(html).not.toContain(creditPosted);
      expect(html).not.toContain(label);
      expect(html).not.toContain('/transactions/TXN-A');
      expect(recheckKeys()).toHaveLength(1);
    },
  );

  it('keeps an unavailable transaction unresolved until a read confirms it, without another post', async () => {
    const target = await submitRecheck(recheckForm(await render(selection)));
    items = [payment];
    detailResponse = () => Response.json(payment);
    transactionResponse = unavailable;
    const pending = await render(target);
    expect(pending).toContain(creditUnknown);
    expect(pending).not.toContain(creditPosted);
    expect(pending).not.toContain(label);
    transactionResponse = () => Response.json(topUp);
    expect(await render(historyRefreshFields(pending))).toContain(creditPosted);
    expect(recheckKeys()).toHaveLength(1);
  });

  it.each([
    { canRecheck: undefined },
    { canRecheck: 'true' },
    { authorizedAt: null },
    { authorizedAt: '2025-01-01T00:00:00Z' },
    { failureReason: 'CAPTURED_NOT_CREDITED' },
    { failedAt: createdAt },
    { walletId: 'WLT-B' },
    { organizationId: 'ORG-B' },
    { id: 'PAY-B' },
    { amountMinor: '1' },
  ])(
    'requires fresh consistent eligible owner detail %j on display and submission',
    async (change) => {
      const form = recheckForm(await render(selection));
      detailResponse = () => Response.json({ ...authorization, ...change });
      expect(await render(selection)).not.toContain(label);
      await submitRecheck(form);
      expectReadOnlyRequests();
    },
  );

  it('fails closed on unavailable detail or provider evidence', async () => {
    const form = recheckForm(await render(selection));
    detailResponse = unavailable;
    await submitRecheck(form);
    detailResponse = () => Response.json(authorization);
    providerResponse = unavailable;
    await submitRecheck(form);
    expectReadOnlyRequests();
  });

  it.each(['csrf', 'ticket', 'key', 'duplicate', 'amount', 'role', 'tenant'])(
    'rejects changed %s before the wallet is read',
    async (change) => {
      const form = recheckForm(await render(selection));
      requests = [];
      if (change === 'csrf') form.set(CSRF_FIELD, 'wrong');
      if (change === 'ticket')
        form.set(PAYMENT_RECHECK_FIELD, String(form.get(PAYMENT_RECHECK_FIELD)) + 'x');
      if (change === 'key') form.set(SUBMISSION_FIELD, mintSubmissionId(session()));
      if (change === 'duplicate') form.append(SUBMISSION_FIELD, String(form.get(SUBMISSION_FIELD)));
      if (change === 'amount') form.append('amountMinor', '1');
      if (change === 'role')
        jest
          .mocked(currentSession)
          .mockResolvedValue(session('ORG-A', ['ORGANIZATION_ADMIN', 'AUDITOR']));
      if (change === 'tenant') jest.mocked(currentSession).mockResolvedValue(session('ORG-B'));
      expect(await submitRecheck(form)).toEqual({});
      expect(requests).toEqual([]);
    },
  );
});

it('drops previously verified evidence when the wallet transaction becomes unavailable', async () => {
  const query = { ctx: pageContext(session()), paymentId: payment.id };
  const row = { ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' };
  items = [row];
  detailResponse = () => Response.json(row);
  const confirmed = await render(query);
  expectOriginalCreditLink(confirmed);
  expect(confirmed).toContain(reversalPosted);

  transactionResponse = unavailable;
  const failed = await render({ ...query, paymentRefresh: 'true' });
  expect(failed).toContain(creditUnknown);
  expect(failed).toContain(reversalUnknown);
  expect(failed).toContain(reportedRefund);
  expect(failed).not.toContain(creditPosted);
  expect(failed).not.toContain(reversalPosted);
  expect(failed).not.toMatch(
    /\/transactions\/|TXN-A|بازپرداخت تکمیل شد|زمان تکمیل بازپرداخت|PRIVATE_CODE/,
  );
  expect(creditReads()).toEqual(Array(2).fill('/v1/transactions/TXN-A'));
  expectReadOnlyRequests();
});

it('withholds completion on a failed detail refresh even when history still reports a refund', async () => {
  const query = { ctx: pageContext(session()), paymentId: payment.id };
  const row = { ...reconciled, capturedAt: createdAt };
  items = [row];
  const confirmed = (): Response => Response.json({ ...row, refundJournal: 'POSTED' });
  detailResponse = confirmed;
  expect(await render(query)).toContain(reversalPosted);

  detailResponse = unavailable;
  const failed = await render({ ...query, paymentRefresh: 'true' });
  expect(failed).toContain('تلاش دوباره برای دریافت وضعیت پرداخت');
  expect(failed).toContain(reportedRefund);
  expect(failed).not.toContain(reversalPosted);
  expect(failed).not.toContain(creditPosted);
  expect(failed).not.toContain('/transactions/');
  expect(failed).not.toMatch(/بازپرداخت تکمیل شد|زمان تکمیل بازپرداخت|PRIVATE_CODE/);
  expect(creditReads()).toHaveLength(1);

  detailResponse = confirmed;
  const recovered = await render(query);
  expectOriginalCreditLink(recovered);
  expect(recovered).toContain(reversalPosted);
  expect(recovered).toContain('بازپرداخت تکمیل شد');
  expect(detailReads()).toEqual(Array(3).fill('/v1/payment-intents/PAY-A'));
  expect(creditReads()).toEqual(Array(2).fill('/v1/transactions/TXN-A'));
  expectReadOnlyRequests();
});

async function loseTopUpResponse(): Promise<{
  submissionId: string;
  form: FormData;
  state: TopUpFormState;
}> {
  const actor = session();
  const submissionId = mintSubmissionId(actor);
  const form = new FormData();
  form.set(CSRF_FIELD, actor.csrfToken);
  form.set(SUBMISSION_FIELD, submissionId);
  form.set('amountMinor', payment.amountMinor);
  const state = await submitTopUp(wallet.id, IDLE_TOP_UP_FORM, form);
  expect(state).toMatchObject({
    kind: 'UNCONFIRMED',
    submissionId,
  });
  return { submissionId, form, state };
}

const recheckLabel = 'بررسی دوبارهٔ پرداخت‌های تعیین‌تکلیف‌نشده';

function noticeRecheck(html: string): Record<string, string> {
  return historyTarget(html, recheckLabel);
}

function historyTarget(
  html: string,
  text: string,
  anchor = 'payment-history',
): Record<string, string> {
  const links = Array.from(html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/g)).filter(
    ([, , label]) => label === text,
  );
  expect(links).toHaveLength(1);
  const url = new URL(links[0]?.[1]?.replaceAll('&amp;', '&') ?? '', 'https://wallet.test');
  expect(url.origin + url.pathname + url.hash).toBe(`https://wallet.test/wallet#${anchor}`);
  expect(url.searchParams.size).toBe(new Set(url.searchParams.keys()).size);
  return Object.fromEntries(url.searchParams);
}

async function prepareHeldWallet(): Promise<number> {
  jest
    .mocked(WalletScreen)
    .mockImplementation(
      jest.requireActual<typeof import('./WalletScreen')>('./WalletScreen').WalletScreen,
    );
  await loseTopUpResponse();
  items = [];
  return requests.length;
}

// Each read mints a release token with a second-based expiry. Compare full
// snapshots at the same instant without freezing page navigation.
async function readHeldSnapshot(readAt: number): ReturnType<typeof restoreTopUp> {
  const clock = jest.spyOn(Date, 'now').mockReturnValue(readAt);
  try {
    return await restoreTopUp(session(), wallet.id);
  } finally {
    clock.mockRestore();
  }
}

const retryDisclosure = 'تلاش دوباره برای دریافت اطلاعات روش پرداخت';
const retryReference = 'تلاش دوباره برای دریافت شناسهٔ پرداخت';
const failedReference = 'دریافت شناسهٔ پرداخت درخواست پیشین ممکن نشد';
const paymentActions = /name="amountMinor"|رها کردن و ثبت درخواست تازه/;
const exactRecheckLabel = 'بررسی دوبارهٔ وضعیت همین پرداخت';
const returnToTopUp = 'بازگشت به هشدار افزایش موجودی';
const referencePath = '/v1/wallets/WLT-A/top-up/reference';
const lookupId = 'wallet-payment-lookup';

function expectHeldTopUpReturn(html: string): void {
  const links = html.match(/<a [^>]*href="#top-up"[^>]*>[^<]*<\/a>/g) ?? [];
  expect(links).toEqual([expect.stringContaining(returnToTopUp)]);
  expect(html.match(/id="top-up"/g)).toHaveLength(1);
  const confirmations = html.match(/<input [^>]*name="confirmDuplicate"[^>]*>/g) ?? [];
  expect(confirmations).toHaveLength(1);
  expect(confirmations[0]).toContain('required');
  expect(confirmations[0]).not.toContain('checked');
}

it('does not send a reference lookup for an unauthorized reader or malformed hold', async () => {
  const key = mintSubmissionId(session());
  for (const actor of [
    session('ORG-A', ['OPERATOR']),
    session('ORG-A', ['AUDITOR', 'SYSTEM_ADMIN']),
    { ...session(), organizationId: 'ORG-B' },
    { ...session(), subject: '' },
    { ...session(), accessToken: '' },
  ]) {
    expect(await fetchTopUpReference(actor, wallet.id, key, payment.amountMinor)).toBeUndefined();
  }
  for (const [walletId, submissionId, amountMinor] of [
    ['WLT-A/other', key, payment.amountMinor],
    [wallet.id, key + '\n', payment.amountMinor],
    [wallet.id, '', payment.amountMinor],
    [wallet.id, key, '0'],
    [wallet.id, key, '1.1'],
    [wallet.id, key, '9'.repeat(100)],
  ] as const) {
    expect(
      await fetchTopUpReference(session(), walletId, submissionId, amountMinor),
    ).toBeUndefined();
  }
  expect(requests).toHaveLength(0);
});

function ownerReference(
  key: string | null,
  amount = payment.amountMinor,
  owner: Partial<Pick<WebSession, 'subject' | 'accessToken' | 'organizationId'>> & {
    walletId?: string;
  } = {},
): {
  paymentIntentId: string;
  referenceProof: string;
} {
  const actor = { ...session(), ...owner };
  return {
    paymentIntentId: exactId,
    referenceProof: createHmac('sha256', actor.accessToken)
      .update(
        JSON.stringify([
          'rasta:wallet-top-up-reference:v1',
          actor.organizationId,
          'https://issuer.example',
          actor.subject,
          owner.walletId ?? wallet.id,
          key,
          exactId,
          amount,
          wallet.currency,
        ]),
      )
      .digest('hex'),
  };
}

it('offers only the owner-bound reference immediately after the top-up response is lost', async () => {
  referenceResponse = (key) => Response.json(ownerReference(key));
  const { submissionId, state } = await loseTopUpResponse();
  const ctx = pageContext(session());
  expect(state).toMatchObject({ kind: 'UNCONFIRMED', paymentIntentId: exactId });
  const html = renderToStaticMarkup(
    <TopUpForm
      walletId={wallet.id}
      csrfToken={session().csrfToken}
      submissionId={submissionId}
      initialState={state}
      recheck={{ context: ctx, paymentRefresh: 'true' }}
    />,
  );
  expect(historyTarget(html, exactRecheckLabel)).toEqual({
    ctx,
    paymentId: exactId,
    paymentRefresh: 'true',
  });
  expect(html).toContain('disabled=""');
  expect(html).not.toContain(ownerReference(submissionId).referenceProof);
  expect(html).not.toContain(creditPosted);
  const reads = requests.filter(({ url }) => url.pathname === referencePath);
  expect(reads).toHaveLength(1);
  expectReadOnlyRequests(reads);
  expect(reads[0]?.url.search).toBe('');
  expect(new Headers(reads[0]?.init.headers).get('x-top-up-submission')).toBe(submissionId);
  expect(requests.every(({ url }) => !url.href.includes(submissionId))).toBe(true);
});

it('withholds the intent and proof from the submit result for a different organization', async () => {
  const foreignReference = (key: string | null): ReturnType<typeof ownerReference> =>
    ownerReference(key, payment.amountMinor, { organizationId: 'ORG-B' });
  referenceResponse = (key) => Response.json(foreignReference(key));
  const { submissionId, state } = await loseTopUpResponse();
  const serialized = JSON.stringify(state);
  expect(serialized).not.toContain(exactId);
  expect(serialized).not.toContain(foreignReference(submissionId).referenceProof);
  expect(requests.filter(({ url }) => url.pathname === referencePath)).toHaveLength(1);
  expect(await restoreTopUp(session(), wallet.id)).toMatchObject({ kind: 'HELD', submissionId });
});

it('does not trust an ID posted back with a duplicate attempt or submit the payment again', async () => {
  const { submissionId, state, form } = await loseTopUpResponse();
  if (state.kind !== 'UNCONFIRMED') throw new Error('expected an unresolved top-up');
  form.set('paymentIntentId', exactId);
  const repeated = await submitTopUp(wallet.id, { ...state, paymentIntentId: exactId }, form);
  expect(repeated).toMatchObject({ kind: 'UNCONFIRMED', submissionId });
  expect(repeated).not.toHaveProperty('paymentIntentId');
  expect(await restoreTopUp(session(), wallet.id)).toMatchObject({ kind: 'HELD', submissionId });
  expect(requests.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
});

it('recovers a delayed reference from the hold and rechecks the exact off-page payment read-only', async () => {
  const before = await prepareHeldWallet();
  const readAt = Date.now();
  const original = await readHeldSnapshot(readAt);
  expect(original.kind).toBe('HELD');
  const ctx = pageContext(session());
  items = [{ ...pending, id: 'PAY-B' }];
  referenceResponse = (key) => Response.json(ownerReference(key));
  detailResponse = () => Response.json({ ...pending, id: exactId, status: 'AUTHORIZED' });
  const restored = await render({
    ctx,
    callback: 'success',
    paymentCursor: 'PAY-OLD',
    providerReference: payment.providerReference,
  });
  const link = historyTarget(restored, exactRecheckLabel);
  expect(link).toEqual({ ctx, paymentId: exactId, paymentRefresh: 'true' });
  expect(restored).not.toContain(returnToTopUp);
  expect(detailReads()).toEqual([]);
  const opened = await render(link);
  expectHeldTopUpReturn(opened);
  const again = historyTarget(opened, exactRecheckLabel);
  expect(again).toEqual({ ctx, paymentId: exactId });
  expect(opened).toContain('در انتظار تعیین نتیجهٔ پرداخت');
  expect(opened).not.toContain(creditPosted);
  expect(creditReads()).toEqual([]);
  detailResponse = () => Response.json({ ...payment, id: exactId });
  const unmatched = await render(again);
  expectHeldTopUpReturn(unmatched);
  expect(unmatched).toContain(creditUnknown);
  expect(unmatched).not.toContain(creditPosted);
  transactionResponse = () => Response.json({ ...topUp, sourceReference: exactId });
  const captured = await render(historyTarget(unmatched, exactRecheckLabel));
  expectHeldTopUpReturn(captured);
  expect(captured).toContain(creditPosted);
  expect(captured).not.toContain(payment.providerReference);
  expect(captured).toContain('رها کردن و ثبت درخواست تازه');
  expect(detailReads()).toEqual(Array(3).fill('/v1/payment-intents/' + exactId));
  expect(await readHeldSnapshot(readAt)).toEqual(original);
  expectReadOnlyRequests(requests.slice(before));
  expect(requests.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
});

it('revalidates the return to the held top-up warning on each payment reload', async () => {
  const before = await prepareHeldWallet();
  const readAt = Date.now();
  const original = await readHeldSnapshot(readAt);
  referenceResponse = (key) => Response.json(ownerReference(key));
  detailResponse = () => Response.json({ ...pending, id: exactId, status: 'AUTHORIZED' });
  const selected = historyTarget(await render(), exactRecheckLabel);
  expectHeldTopUpReturn(await render(selected));

  referenceResponse = unavailable;
  const down = await render(selected);
  expect(down).toContain('در انتظار تعیین نتیجهٔ پرداخت');
  expect(down).toContain(retryReference);
  expect(down).not.toContain(returnToTopUp);
  referenceResponse = (key) =>
    Response.json(ownerReference(key, payment.amountMinor, { organizationId: 'ORG-B' }));
  const foreign = await render(selected);
  expect(foreign).toContain(failedReference);
  expect(foreign).not.toContain(returnToTopUp);

  referenceResponse = (key) => Response.json(ownerReference(key));
  const recovered = await render(selected);
  expectHeldTopUpReturn(recovered);
  expect(recovered).not.toContain(creditPosted);
  expect(creditReads()).toEqual([]);
  expect(await readHeldSnapshot(readAt)).toEqual(original);
  expectReadOnlyRequests(requests.slice(before));
});

it.each([
  { id: payment.id, amountMinor: payment.amountMinor },
  { id: exactId, amountMinor: '9007199254740992' },
])(
  'does not link a mismatched review ($id, $amountMinor) to the hold',
  async ({ id, amountMinor }) => {
    const before = await prepareHeldWallet();
    referenceResponse = (key) => Response.json(ownerReference(key));
    detailResponse = () => Response.json({ ...pending, id, amountMinor, status: 'AUTHORIZED' });
    const html = await render({
      ctx: pageContext(session()),
      paymentId: id,
      paymentIntentId: exactId,
      callback: 'success',
    });
    expect(html).toContain('در انتظار تعیین نتیجهٔ پرداخت');
    expect(historyTarget(html, exactRecheckLabel).paymentId).toBe(exactId);
    expect(html).not.toContain(returnToTopUp);
    expect(html).not.toContain(creditPosted);
    expect((await restoreTopUp(session(), wallet.id)).kind).toBe('HELD');
    expectReadOnlyRequests(requests.slice(before));
  },
);

it('recovers the same verified intent on repeated reads without resubmitting the held top-up', async () => {
  const before = await prepareHeldWallet();
  const readAt = Date.now();
  const held = await readHeldSnapshot(readAt);
  if (held.kind !== 'HELD') throw new Error('expected a held top-up');
  const ctx = pageContext(session());
  referenceResponse = unavailable;
  const down = await render({
    ctx,
    callback: 'success',
    paymentIntentId: exactId,
    paymentCursor: 'PAY-OLD',
    providerReference: payment.providerReference,
    amountMinor: '123',
    release: 'stale',
  });
  const retry = historyTarget(down, retryReference, 'top-up');
  expect(retry).toEqual({ ctx, paymentRefresh: 'true' });
  referenceResponse = () => new Response('private-reference', { status: 200 });
  const malformed = await render(retry);
  const again = historyTarget(malformed, retryReference, 'top-up');
  expect(again).toEqual({ ctx });
  for (const html of [down, malformed]) {
    expect(html).toContain(failedReference);
    expect(html).not.toContain(exactId);
    expect(html).not.toContain(lookupId);
    expect(html).not.toMatch(/PRIVATE_CODE|private-reference/);
  }

  const reference = ownerReference(held.submissionId);
  referenceResponse = () => Response.json(reference);
  const recovered = await render(again);
  const reloaded = await render(again);
  for (const html of [recovered, reloaded]) {
    expect(historyTarget(html, exactRecheckLabel)).toEqual({
      ctx,
      paymentId: exactId,
      paymentRefresh: 'true',
    });
    expect(html).not.toContain(retryReference);
    expect(html).not.toContain(failedReference);
    expect(html).not.toContain(reference.referenceProof);
  }
  for (const html of [down, malformed, recovered, reloaded]) {
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>افزایش موجودی نمایشی<\/button>/);
    expect(html).not.toContain(creditPosted);
  }
  const reads = requests.slice(before);
  expect(reads.filter(({ url }) => url.pathname === referencePath)).toHaveLength(4);
  for (const { init, url } of requests) {
    const isReference = url.pathname === referencePath;
    if (isReference) expect(url.search).toBe('');
    expect(url.href).not.toContain(held.submissionId);
    expect(new Headers(init.headers).get('x-top-up-submission')).toBe(
      isReference ? held.submissionId : null,
    );
  }
  expect(detailReads()).toEqual([]);
  expect(creditReads()).toEqual([]);
  expectReadOnlyRequests(reads);
  const writes = requests.filter(({ init }) => init.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(new Headers(writes[0]?.init.headers).get('idempotency-key')).toBe(held.submissionId);
  expect(await readHeldSnapshot(readAt)).toEqual(held);
});

it('rejects a held reference retry after a role or organization switch', async () => {
  const before = await prepareHeldWallet();
  referenceResponse = unavailable;
  const retry = historyTarget(await render(), retryReference, 'top-up');
  expectReadOnlyRequests(requests.slice(before));
  const after = requests.length;
  referenceResponse = (key) => Response.json(ownerReference(key));
  jest.mocked(currentSession).mockResolvedValue(session('ORG-A', ['OPERATOR']));
  const denied = await render(retry);
  expect(requests).toHaveLength(after);
  const switched = session('ORG-B');
  jest.mocked(currentSession).mockResolvedValue(switched);
  const stale = await render(retry);
  for (const html of [denied, stale]) {
    expect(html).not.toContain(retryReference);
    expect(html).not.toContain(exactId);
    expect(html).not.toContain(payment.amountMinor);
    expect(html).not.toMatch(paymentActions);
  }
  expect(requests.slice(after).some(({ url }) => url.pathname.endsWith('/top-up/reference'))).toBe(
    false,
  );
  expectReadOnlyRequests(requests.slice(after), switched);
  expect((await restoreTopUp(session(), wallet.id)).kind).toBe('HELD');
});

it.each([
  { status: 200, walletId: 'WLT-B' },
  { status: 403, walletId: wallet.id },
])(
  'stops a reference retry on rejected history ($status, $walletId)',
  async ({ status, walletId }) => {
    const before = await prepareHeldWallet();
    referenceResponse = unavailable;
    const retry = historyTarget(await render(), retryReference, 'top-up');
    const row = { ...pending, walletId, amountMinor: '8765432109876543' };
    historyResponse = () => Response.json({ items: [row] }, { status });
    referenceResponse = (key) => Response.json(ownerReference(key));
    const html = await render(retry);
    expect(html).not.toContain(retryReference);
    expect(html).not.toContain(lookupId);
    expectNotDisclosed(html, [
      exactId,
      row.id,
      'WLT-B',
      row.providerReference,
      row.amountMinor,
      formatMoney(row.amountMinor),
    ]);
    const reads = requests.slice(before);
    expect(reads.filter(({ url }) => url.pathname === referencePath)).toHaveLength(1);
    expect(historySearches()).toHaveLength(2);
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
    expectReadOnlyRequests(reads);
    expect((await restoreTopUp(session(), wallet.id)).kind).toBe('HELD');
  },
);

it.each([400, 401, 403, 404])(
  'offers manual lookup only for an absent reference (%i)',
  async (status) => {
    const before = await prepareHeldWallet();
    referenceResponse = (key) => Response.json(ownerReference(key), { status });
    const html = await render({ ctx: pageContext(session()) });
    expect(html.includes(lookupId)).toBe(status === 404);
    expect(html).not.toContain(retryReference);
    expect(html).not.toContain(failedReference);
    expect(html).not.toContain(exactId);
    expect(html).toContain(recheckLabel);
    expect(requests.slice(before).filter(({ url }) => url.pathname === referencePath)).toHaveLength(
      1,
    );
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
    expectReadOnlyRequests(requests.slice(before));
    expect((await restoreTopUp(session(), wallet.id)).kind).toBe('HELD');
  },
);

it.each([
  ['empty', () => new Response(null, { status: 204 })],
  ['timed out', () => new Response(null, { status: 408 })],
  ['rate limited', () => new Response(null, { status: 429 })],
  ['another submission', () => Response.json(ownerReference('another-key'))],
  [
    'another wallet',
    (key: string | null) =>
      Response.json(ownerReference(key, payment.amountMinor, { walletId: 'WLT-B' })),
  ],
  [
    'another owner',
    (key: string | null) =>
      Response.json(ownerReference(key, payment.amountMinor, { subject: 'USR-2' })),
  ],
  [
    'another organization',
    (key: string | null) =>
      Response.json(ownerReference(key, payment.amountMinor, { organizationId: 'ORG-B' })),
  ],
  [
    'a different bearer',
    (key: string | null) =>
      Response.json(ownerReference(key, payment.amountMinor, { accessToken: 'other-session' })),
  ],
  [
    'different amount',
    (key: string | null) => Response.json(ownerReference(key, '9007199254740992')),
  ],
  [
    'substituted ID',
    (key: string | null) =>
      Response.json({ ...ownerReference(key), paymentIntentId: exactId.slice(0, -1) + '1' }),
  ],
  [
    'extra data',
    (key: string | null) =>
      Response.json({ ...ownerReference(key), amountMinor: payment.amountMinor }),
  ],
  [
    'unavailable',
    () => {
      throw new TypeError('service unavailable');
    },
  ],
] as const)('uses the unresolved list when the owner reference is %s', async (_label, respond) => {
  referenceResponse = respond;
  const before = await prepareHeldWallet();
  const html = await render({
    ctx: pageContext(session()),
    paymentIntentId: exactId,
    callback: 'success',
  });
  expect(noticeRecheck(html)).toEqual({
    ctx: pageContext(session()),
    unresolved: 'true',
    paymentRefresh: 'true',
  });
  expect(html).not.toContain(exactId);
  expect(html).not.toContain(creditPosted);
  expect(html).not.toContain(exactRecheckLabel);
  expect(html).toContain(failedReference);
  expect(html).toContain(retryReference);
  expect(html).not.toContain(lookupId);
  expect(html).not.toMatch(/WLT-B|ORG-B|USR-2|other-session|another-key/);
  expect(detailReads()).toEqual([]);
  expect(creditReads()).toEqual([]);
  expectReadOnlyRequests(requests.slice(before));
  expect((await restoreTopUp(session(), wallet.id)).kind).toBe('HELD');
});

it('drops the reference on denied history or detail without exposing or settling the payment', async () => {
  referenceResponse = (key) => Response.json(ownerReference(key));
  const before = await prepareHeldWallet();
  const link = historyTarget(await render(), exactRecheckLabel);
  detailResponse = () => Response.json({ ...payment, id: exactId }, { status: 403 });
  const denied = await render(link);
  expect(noticeRecheck(denied)).toEqual({ ctx: link.ctx, unresolved: 'true' });
  expect(denied).not.toContain(exactId);
  expect(denied).not.toContain(returnToTopUp);
  historyResponse = () => Response.json({}, { status: 403 });
  const blocked = await render();
  expect(blocked).not.toContain(exactId);
  expect(requests.slice(before).filter(({ url }) => url.pathname === referencePath)).toHaveLength(
    1,
  );
  expect(creditReads()).toEqual([]);
  expect((await restoreTopUp(session(), wallet.id)).kind).toBe('HELD');
  expectReadOnlyRequests(requests.slice(before));
});

it('rechecks the held notice against both unresolved intents without trusting a callback or a selection', async () => {
  const before = await prepareHeldWallet();
  const ctx = pageContext(session());
  const original = await restoreTopUp(session(), wallet.id);
  expect(original.kind).toBe('HELD');
  const selected = await render({
    ctx,
    paymentId: payment.id,
    pendingRefund: 'true',
    paymentCursor: 'PAY-OLD',
    transactionType: 'WALLET_TOP_UP',
    callback: 'success',
    providerReference: payment.providerReference,
  });
  expect(selected).toContain(creditPosted);
  expect(historyRefreshFields(selected)).toMatchObject({ paymentId: payment.id });
  const fields = noticeRecheck(selected);
  expect(fields).toEqual({ ctx, unresolved: 'true', paymentRefresh: 'true' });

  // Both pending payments have the same amount as the lost request and the posted selection.
  items = [
    { ...pending, id: 'PAY-B' },
    { ...pending, id: 'PAY-C', status: 'AUTHORIZED' },
  ];
  const both = await render(fields);
  expect(both).toContain('paymentId=PAY-B');
  expect(both).toContain('paymentId=PAY-C');
  expect(both).toContain('در انتظار تعیین نتیجهٔ پرداخت');
  expect(both).toContain('یکسان بودن مبلغ');
  const again = noticeRecheck(both);
  expect(again).toEqual({ ctx, unresolved: 'true' });

  historyResponse = unavailable;
  const outage = await render(again);
  expect(outage).toContain('دریافت سوابق افزایش موجودی ممکن نشد');
  historyResponse = undefined;
  items = [];
  const empty = await render(noticeRecheck(outage));
  expect(empty).toContain('درخواستی برای نمایش وجود ندارد');
  expect(empty).toContain('فهرست خالی یا فیلترشده');
  for (const html of [both, outage, empty]) {
    expect(html).toContain('نتیجهٔ درخواست پیشین مشخص نیست');
    expect(html).not.toContain(creditPosted);
    expect(html).not.toMatch(/PAY-A|TXN-A|private-reference|PRIVATE_CODE/);
    expect(html).toMatch(/<input(?=[^>]*name="amountMinor")(?=[^>]*readonly)[^>]*>/i);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>افزایش موجودی نمایشی<\/button>/);
  }
  expect(historySearches().slice(1)).toEqual(Array(3).fill(filteredSearch));
  expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
  expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
  expectReadOnlyRequests(requests.slice(before));
  expect(requests.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
  expect(await restoreTopUp(session(), wallet.id)).toMatchObject({
    kind: 'HELD',
    submissionId: original.submissionId,
  });
});

it('rechecks disclosure before reading unresolved intents and hides a foreign result', async () => {
  const before = await prepareHeldWallet();
  providerResponse = unavailable;
  const retry = noticeRecheck(await render());
  const down = await render(retry);
  expect(down).toContain('افزایش موجودی اکنون در دسترس نیست');
  expect(down).not.toContain('name="amountMinor"');
  expect(down).not.toContain(formatMoney(payment.amountMinor));
  expect(historySearches()).toEqual([]);

  providerResponse = simulatedProvider;
  const foreign = { ...pending, organizationId: 'ORG-B', amountMinor: '87654321' };
  items = [foreign];
  const rejected = await render(noticeRecheck(down));
  expect(rejected).toContain('دریافت سوابق افزایش موجودی ممکن نشد');
  expect(rejected).not.toMatch(/PAY-A|ORG-B|private-reference|wallet-payment-lookup/);
  expect(rejected).not.toContain(formatMoney(foreign.amountMinor));
  expect(historySearches()).toEqual([filteredSearch]);
  expect(detailReads()).toEqual([]);
  expect(creditReads()).toEqual([]);
  expectReadOnlyRequests(requests.slice(before));
  expect((await restoreTopUp(session(), wallet.id)).kind).toBe('HELD');
});

it('rechecks the held notice without a selection and fails closed on loss of access', async () => {
  const before = await prepareHeldWallet();
  const fields = noticeRecheck(await render());
  expect(fields).toEqual({
    ctx: pageContext(session()),
    unresolved: 'true',
    paymentRefresh: 'true',
  });
  historyResponse = () => Response.json({ items: [pending] }, { status: 403 });
  const forbidden = await render(fields);
  expect(forbidden).toContain('دسترسی ندارید');
  expect(forbidden).not.toMatch(/PAY-A|private-reference|wallet-payment-lookup/);
  expect(historySearches()).toEqual(['?limit=11', filteredSearch]);
  expectReadOnlyRequests(requests.slice(before));

  const after = requests.length;
  jest.mocked(currentSession).mockResolvedValue(session('ORG-A', ['OPERATOR']));
  const denied = await render(fields);
  expect(denied).not.toContain(recheckLabel);
  expect(denied).not.toMatch(paymentActions);
  expect(requests).toHaveLength(after);

  historyResponse = undefined;
  const switched = session('ORG-B');
  jest.mocked(currentSession).mockResolvedValue(switched);
  const stale = await render(fields);
  expect(stale).not.toContain(recheckLabel);
  expect(stale).not.toMatch(paymentActions);
  expect(historySearches()).toEqual(['?limit=11', filteredSearch, '?limit=11']);
  expectReadOnlyRequests(requests.slice(after), switched);
  expect(detailReads()).toEqual([]);
  expect(creditReads()).toEqual([]);
  expect(requests.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
  expect((await restoreTopUp(session(), wallet.id)).kind).toBe('HELD');
});

function paymentLookupForm(html: string): string {
  return html.match(/<form[^>]*id="wallet-payment-lookup"[^>]*>.*?<\/form>/s)?.[0] ?? '';
}

it('looks up a known off-page ID from a held wallet without resubmitting the top-up', async () => {
  const before = await prepareHeldWallet();
  const query = {
    ctx: pageContext(session()),
    unresolved: 'true',
    paymentCursor: 'PAY-OLD',
    transactionType: 'WALLET_TOP_UP',
  };
  const html = await render({
    ...query,
    providerReference: payment.providerReference,
    amountMinor: '123',
    release: 'stale',
  });
  const form = paymentLookupForm(html);
  expect(form).toContain('method="get"');
  expect(form).toContain('action="/wallet#payment-history"');
  expect(form).toContain('شناسهٔ پرداخت رستا');
  expect(form).not.toMatch(/providerReference|private-reference|amountMinor|release|stale/);
  const input = form.match(/<input[^>]*name="paymentId"[^>]*>/)?.[0] ?? '';
  expect(input).toContain('required=""');
  expect(input).toContain('dir="ltr"');
  expect(input).toContain('maxLength="52"');
  const pattern = new RegExp(`^(?:${input.match(/pattern="([^"]+)"/)?.[1]})$`, 'v');
  expect(payment.id).toMatch(pattern);
  expect('PAY_01JBQ15YA7ACRNNTCKEPWTZCXQ').toMatch(pattern);
  expect('PAY-A/refund').not.toMatch(pattern);
  expect('private-reference').not.toMatch(pattern);
  expect(detailReads()).toEqual([]);
  const fields = historyRefreshFields(form);
  expect(fields).toEqual(query);

  detailResponse = () => Response.json(pending);
  const waiting = await render({ ...fields, paymentId: payment.id });
  expect(waiting).not.toContain(lookupId);
  expect(waiting).not.toContain(creditPosted);
  expect(creditReads()).toEqual([]);
  detailResponse = () => Response.json(payment);
  const posted = await render(historyRefreshFields(waiting));
  const repeated = await render(historyRefreshFields(posted));
  for (const result of [posted, repeated]) {
    expect(result).toContain(creditPosted);
    expect(result).toMatch(/<button[^>]*disabled[^>]*>افزایش موجودی نمایشی<\/button>/);
  }
  expect(detailReads()).toEqual(Array(3).fill('/v1/payment-intents/PAY-A'));
  expect(creditReads()).toEqual(Array(2).fill('/v1/transactions/TXN-A'));
  expectReadOnlyRequests(requests.slice(before));
  expect(requests.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
});

it('binds lookup and refresh to the active organization and rejects both after a switch', async () => {
  const before = await prepareHeldWallet();
  const query = {
    ctx: pageContext(session()),
    unresolved: 'true',
    paymentCursor: 'PAY-OLD',
    transactionType: 'WALLET_TOP_UP',
  };
  const html = await render({ ...query, provinceId: 'other', organizationId: 'ORG-B' });
  const lookup = { ...historyRefreshFields(paymentLookupForm(html)), paymentId: payment.id };
  expect(lookup).toEqual({ ...query, paymentId: payment.id });
  detailResponse = () => Response.json(pending);
  const refresh = historyRefreshFields(await render(lookup));
  expect(refresh).toEqual({ ...lookup, paymentRefresh: 'true' });
  expectReadOnlyRequests(requests.slice(before));

  const switched = session('ORG-B');
  jest.mocked(currentSession).mockResolvedValue(switched);
  requests = [];
  for (const fields of [lookup, refresh]) {
    const stale = await render(fields);
    expect(stale).toContain('این پیوند برای سازمان فعال معتبر نیست');
    expect(stale).not.toContain(lookupId);
    expect(historyRefreshFields(stale)).toEqual({
      ctx: pageContext(switched),
      paymentRefresh: 'true',
    });
  }
  expect(historySearches()).toEqual(['?limit=11', '?limit=11']);
  expect(detailReads()).toEqual([]);
  expect(creditReads()).toEqual([]);
  expectReadOnlyRequests(requests, switched);
});

it('limits payment lookup to a held, disclosed wallet and an eligible history read', async () => {
  const ctx = pageContext(session());
  expect(await render({ ctx })).not.toContain(lookupId);
  const before = await prepareHeldWallet();
  expect(await render({ ctx: 'forged' })).not.toContain(lookupId);
  expect(await render({ ctx, paymentId: ['PAY-A', 'PAY-B'] })).not.toContain(lookupId);
  expect(await render({ ctx, paymentCursor: 'invalid' })).not.toContain(lookupId);
  expect(await render({ ctx, refundSelection: 'invalid' })).not.toContain(lookupId);
  items = [{ ...payment, organizationId: 'ORG-B' }];
  expect(await render({ ctx })).not.toContain(lookupId);
  historyResponse = () => Response.json({}, { status: 403 });
  expect(await render({ ctx })).not.toContain(lookupId);
  historyResponse = unavailable;
  expect(await render({ ctx })).toContain(lookupId);
  providerResponse = unavailable;
  expect(await render({ ctx })).not.toContain(lookupId);
  expect(detailReads()).toEqual([]);
  expectReadOnlyRequests(requests.slice(before));
});

it('retries disclosure by scoped GET and verifies the returned payment separately from its posting', async () => {
  const before = await prepareHeldWallet();
  const selected = {
    ctx: pageContext(session()),
    paymentId: payment.id,
    unresolved: 'true',
    paymentCursor: 'PAY-OLD',
    status: 'SETTLED',
    transactionType: 'WALLET_TOP_UP',
    cursor: 'TXN-OTHER',
  };
  providerResponse = unavailable;
  const down = await render({
    ...selected,
    paymentView: 'unsupported',
    providerReference: payment.providerReference,
    amountMinor: '123',
    release: 'stale',
  });
  expect(down).toContain(retryDisclosure);
  expect(down).not.toMatch(paymentActions);
  expect(down).not.toMatch(/حالت نمایشی|PRIVATE_CODE|private-reference/);
  const retry = historyRefreshFields(down);
  expect(retry).toEqual({ ...selected, paymentRefresh: 'true' });
  const again = historyRefreshFields(
    await render({ ...retry, paymentView: ['reversal', 'reversal'] }),
  );
  expect(again).toEqual(selected);
  expect(
    requests.slice(before).some(({ url }) => url.pathname.startsWith('/v1/payment-intents')),
  ).toBe(false);
  expect(creditReads()).toEqual([]);

  providerResponse = simulatedProvider;
  transactionResponse = () => Response.json({ ...topUp, organizationId: 'ORG-B' });
  const recovered = await render(again);
  expect(recovered).toContain('حالت نمایشی');
  expect(recovered).toContain(`زمان تأیید پرداخت ${formatJalaliDateTime(payment.capturedAt)}`);
  expect(recovered).toContain(creditUnknown);
  expect(recovered).not.toContain(creditPosted);
  transactionResponse = () => Response.json(topUp);
  const posted = await render(historyRefreshFields(recovered));
  expect(posted).toContain(creditPosted);
  expect(posted).not.toContain(creditUnknown);
  expect(posted).not.toMatch(/private-reference|private-actor/);
  expect(detailReads()).toEqual(Array(2).fill('/v1/payment-intents/PAY-A'));
  expect(creditReads()).toEqual(Array(2).fill('/v1/transactions/TXN-A'));
  expectReadOnlyRequests(requests.slice(before));
  expect(requests.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
});

it('withholds payment actions when disclosure is invalid or the retry crosses organizations', async () => {
  const before = await prepareHeldWallet();
  const selected = {
    ctx: pageContext(session()),
    paymentId: payment.id,
    paymentView: 'reversal',
    pendingRefund: 'true',
    paymentCursor: 'PAY-OLD',
  };
  providerResponse = unavailable;
  const retry = historyRefreshFields(await render(selected));
  expect(retry).toEqual({ ...selected, paymentRefresh: 'true' });
  providerResponse = () => Response.json({ provider: 'mock', simulated: false });
  const unconfirmed = await render(retry);
  expect(unconfirmed).not.toContain(retryDisclosure);
  expect(unconfirmed).not.toMatch(paymentActions);
  expect(unconfirmed).not.toContain('حالت نمایشی');
  expect(unconfirmed).not.toContain('id="payment-reversal"');
  expectReadOnlyRequests(requests.slice(before));

  const switchAt = requests.length;
  providerResponse = simulatedProvider;
  jest.mocked(currentSession).mockResolvedValue(session('ORG-B'));
  const switched = await render(retry);
  expect(switched).toContain('کیف پول سازمان فعال');
  expect(switched).not.toMatch(paymentActions);
  expect(switched).not.toContain(retryDisclosure);
  expect(switched).not.toMatch(/PAY-A|PAY-OLD|paymentView|id="payment-reversal"/);
  for (const { init, url } of requests.slice(switchAt)) {
    expect(init.method).toBe('GET');
    expect(new Headers(init.headers).get('x-organization-id')).toBe('ORG-B');
    expect(url.search).not.toMatch(/pendingRefund|PAY-OLD|PAY-A/);
  }
  expect(detailReads()).toEqual([]);
  expect(creditReads()).toEqual([]);
  expect(requests.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
});

it('never carries an ambiguous selection, cursor or filter into a disclosure retry', async () => {
  const before = await prepareHeldWallet();
  providerResponse = unavailable;
  const selected = { ctx: pageContext(session()), paymentId: payment.id };
  for (const invalid of [
    { paymentId: [payment.id, 'PAY-B'] },
    { paymentCursor: 'TXN-OTHER' },
    { unresolved: 'true', pendingRefund: 'true' },
  ]) {
    const html = await render({ ...selected, ...invalid });
    expect(html).not.toContain(retryDisclosure);
    expect(html).not.toMatch(paymentActions);
  }
  expectReadOnlyRequests(requests.slice(before));
});

it('refreshes a pending callback row through a timeout and repeated confirmation without charging again', async () => {
  const before = await prepareHeldWallet();
  items = [pending];
  const query = {
    ctx: pageContext(session()),
    unresolved: 'true',
    paymentCursor: 'PAY-OLD',
    paymentId: payment.id,
  };
  detailResponse = () => Response.json({ message: 'PRIVATE_CODE' }, { status: 408 });
  const timeout = await render({ ...query, callback: 'success' });
  expect(timeout).toContain('نتیجهٔ پرداخت هنوز مشخص نیست');
  expect(historyRows(timeout)).toEqual([expect.stringContaining('درخواست افزایش موجودی ثبت شد')]);
  expect(timeout).not.toContain(creditPosted);
  const retry = historyRefreshFields(timeout);
  expect(retry).toEqual({ ...query, paymentRefresh: 'true' });
  expect(creditReads()).toEqual([]);

  detailResponse = () => Response.json(payment);
  const posted = await render(retry);
  const again = historyRefreshFields(posted);
  expect(again).toEqual(query);
  const repeated = await render(again);
  for (const html of [posted, repeated]) {
    expect(html).toContain('درخواستی برای نمایش وجود ندارد');
    expect(html).not.toContain(refundHeading);
    expect(html).toContain('پرداخت تأیید شد');
    expect(html).not.toContain('درخواست افزایش موجودی ثبت شد');
    expect(html).toContain(creditPosted);
    expect(html).toContain(formatMoney(payment.amountMinor));
    expect(html).toContain('رها کردن و ثبت درخواست تازه');
    expect(html).not.toMatch(/PRIVATE_CODE|private-reference|private-actor/);
  }
  expect(detailReads()).toEqual(Array(3).fill('/v1/payment-intents/PAY-A'));
  expect(creditReads()).toEqual(Array(2).fill('/v1/transactions/TXN-A'));
  expectReadOnlyRequests(requests.slice(before));
  expect(requests.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
});

it('drops a foreign selection and never treats another payment’s credit as confirmation', async () => {
  const before = await prepareHeldWallet();
  const query = { ctx: pageContext(session()), paymentId: payment.id };
  const stale = await render({ ...query, ctx: pageContext(session('ORG-B')) });
  expect(stale).not.toContain(recheckLabel);
  expect(detailReads()).toEqual([]);

  transactionResponse = () => Response.json({ ...topUp, sourceReference: 'PAY-B' });
  const mismatch = await render(query);
  expect(mismatch).toContain(creditUnknown);
  expect(mismatch).not.toContain(creditPosted);
  expect(mismatch).not.toContain('PAY-B');

  detailResponse = () => Response.json({ ...payment, organizationId: 'ORG-B' });
  const rejected = await render(historyRefreshFields(mismatch, postingRecheckLabel));
  expect(rejected).toContain('اطلاعات این پرداخت قابل تأیید نیست');
  expect(noticeRecheck(rejected)).toEqual({ ctx: query.ctx, unresolved: 'true' });
  expect(rejected).not.toContain(creditPosted);
  expect(rejected).not.toMatch(/name="paymentId"|ORG-B|private-reference/);
  expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
  expectReadOnlyRequests(requests.slice(before));
});

it('rechecks a lost top-up response during a list outage and recovers without another charge', async () => {
  const actor = session();
  const { submissionId, form } = await loseTopUpResponse();
  const beforeRecheck = requests.length;
  const query = { ctx: pageContext(actor), unresolved: 'true', paymentCursor: 'PAY-OLD' };
  items = [pending];
  expect(await render(query)).toContain('paymentId=PAY-A');

  historyResponse = unavailable;
  const selected = { ...query, paymentId: payment.id };
  const outage = await render(selected);
  expect(outage).toContain('دریافت سوابق افزایش موجودی ممکن نشد');
  expect(outage).toContain('name="paymentId" value="PAY-A"');
  expect(outage).toContain('name="paymentCursor" value="PAY-OLD"');
  expect(outage).toContain('name="unresolved" value="true"');

  historyResponse = undefined;
  items = [];
  const recovered = await render(selected);
  expect(recovered).toContain('درخواستی برای نمایش وجود ندارد');
  for (const html of [outage, recovered]) {
    expect(html).toContain(creditPosted);
    expect(html).toContain(formatMoney(payment.amountMinor));
    expect(html).toContain('method="get"');
    expect(html).not.toMatch(/PRIVATE_CODE|private-reference|private-actor|method="post"/i);
  }
  expect(detailReads()).toEqual(Array(2).fill('/v1/payment-intents/PAY-A'));
  expect(creditReads()).toEqual(Array(2).fill('/v1/transactions/TXN-A'));
  expect(await submitTopUp(wallet.id, IDLE_TOP_UP_FORM, form)).toMatchObject({
    kind: 'HELD',
    submissionId,
  });
  expectReadOnlyRequests(requests.slice(beforeRecheck));
  const writes = requests.filter(({ init }) => init.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(new Headers(writes[0]?.init.headers).get('idempotency-key')).toBe(submissionId);
});

it.each([
  [408, 'unresolved', filteredSearch],
  [429, 'pendingRefund', refundSearch],
] as const)(
  'retries history after %i before reading the selected payment',
  async (status, mode, search) => {
    const query = {
      ctx: pageContext(session()),
      [mode]: 'true',
      paymentId: payment.id,
      paymentCursor: 'PAY-OLD',
    };
    historyResponse = () => Response.json({ message: 'PRIVATE_CODE' }, { status });
    const failed = await render(query);
    expect(failed).toContain('تلاش دوباره برای دریافت وضعیت پرداخت');
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
    expect(failed).not.toContain(formatMoney(payment.amountMinor));
    expect(failed).not.toContain(creditPosted);
    expect(failed).not.toMatch(/PRIVATE_CODE|private-reference|method="post"/i);
    const retry = historyRefreshFields(failed);
    expect(retry).toEqual({ ...query, paymentRefresh: 'true' });

    historyResponse = undefined;
    items = [];
    const recovered = await render(retry);
    expect(historySearches()).toEqual(Array(2).fill(`${search}&cursor=PAY-OLD`));
    expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
    expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
    expect(recovered).toContain(creditPosted);
    expect(recovered).toContain(formatMoney(payment.amountMinor));
    expect(recovered).not.toMatch(/name="paymentRefresh"|private-reference|method="post"/i);
    expectReadOnlyRequests();
  },
);

it.each([408, 429])(
  'drops invalid, repeated and unscoped selections on history %i',
  async (status) => {
    historyResponse = () => Response.json({}, { status });
    const ctx = pageContext(session());
    for (const query of [
      { ctx, paymentId: 'PAY-A/refund' },
      { ctx, paymentId: [payment.id, 'PAY-B'] },
      { paymentId: payment.id },
      { ctx: pageContext(session('ORG-B')), paymentId: payment.id },
    ]) {
      expect(await render(query)).not.toMatch(/name="paymentId"|PAY-A|PAY-B/);
    }
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
    expectReadOnlyRequests();
  },
);

it('retains the selection through unavailable history and detail reads without replaying a payment', async () => {
  const query = { ctx: pageContext(session()), paymentId: payment.id, paymentCursor: 'PAY-OLD' };
  historyResponse = unavailable;
  detailResponse = unavailable;
  items = [];
  const failedList = await render(query);
  expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
  historyResponse = undefined;
  const failedDetail = await render(query);
  for (const html of [failedList, failedDetail]) {
    expect(html).toContain('تلاش دوباره برای دریافت وضعیت پرداخت');
    expect(html).toContain('نتیجهٔ پرداخت هنوز مشخص نیست');
    expect(html).not.toContain(creditPosted);
    expect(html).toContain('name="paymentId" value="PAY-A"');
    expect(html).toContain('name="paymentCursor" value="PAY-OLD"');
    expect(html).not.toMatch(/PRIVATE_CODE|موجودی افزایش یافت|method="post"/i);
    expect(html).not.toMatch(/زمان تأیید پرداخت|زمان تکمیل بازپرداخت/);
  }
  detailResponse = () => Response.json(refund);
  const retry = await render(query);
  expect(retry).toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
  expect(retry).toContain(creditPosted);
  expect(retry).toContain('زمان تأیید پرداخت');
  expect(retry).not.toContain('زمان تکمیل بازپرداخت');
  expect(retry).not.toMatch(/موجودی افزایش یافت|بازپرداخت تکمیل شد|REFUND_UNKNOWN/);
  expect(detailReads()).toEqual(Array(3).fill('/v1/payment-intents/PAY-A'));
  expectReadOnlyRequests();
});

it.each([{ id: 'PAY-B' }, { organizationId: 'ORG-B' }, { walletId: 'WLT-B' }])(
  'rejects foreign payment detail during a history outage %j',
  async (patch) => {
    historyResponse = unavailable;
    detailResponse = () => Response.json({ ...payment, ...patch });
    const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
    expect(html).toContain('اطلاعات این پرداخت قابل تأیید نیست');
    expect(html).not.toMatch(/PAY-A|PAY-B|ORG-B|WLT-B|private-reference|name="paymentId"/);
    expect(html).not.toContain(formatMoney(payment.amountMinor));
    expect(creditReads()).toEqual([]);
    expectReadOnlyRequests();
  },
);

it.each([200, 400, 401, 403, 404])(
  'skips detail for malformed or rejected history (%i)',
  async (status) => {
    historyResponse = () =>
      Response.json({ items: [{ ...payment, walletId: 'WLT-B' }] }, { status });
    const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
    expect(html).not.toMatch(/PAY-A|WLT-B|name="paymentId"/);
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
  },
);

it.each([{}, { unresolved: 'true' }, { pendingRefund: 'true' }])(
  'checks the hidden next payment before reporting a credit and permits later confirmation %j',
  async (filter) => {
    const before = await prepareHeldWallet();
    const query = { ...filter, ctx: pageContext(session()), paymentId: payment.id };
    const visible = Array.from({ length: 10 }, (_, index) => ({
      ...refund,
      id: `PAY-${index}`,
      transactionId: `TXN-${index}`,
    }));
    const conflicts = [
      { amountMinor: '12345' },
      { createdAt: '2026-10-10T08:00:00.000Z' },
      { transactionId: 'TXN-OTHER' },
      { capturedAt: '2026-10-10T09:00:00.000001Z' },
    ];
    for (const patch of conflicts) {
      items = [...visible, { ...refund, ...patch }];
      const html = await render(query);
      expect(html).toContain('اطلاعات این پرداخت قابل تأیید نیست');
      expect(html).not.toContain(creditPosted);
      expect(html).not.toMatch(/PAY-A|TXN-|private-reference|name="paymentId"/);
      expect(html).not.toContain(formatMoney('12345'));
    }
    expect(creditReads()).toEqual([]);
    items = [...visible, refund];
    detailResponse = () =>
      Response.json({ ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' });
    const confirmed = await render(query);
    const rechecked = await render(historyRefreshFields(confirmed));
    for (const html of [confirmed, rechecked]) {
      expectOriginalCreditLink(html);
      expect(html).toContain(reversalPosted);
      expectRefundCounts(html, '۱۰', '۰', '۰');
      expect(historyRows(html)).toHaveLength(10);
      expect(historyRows(html).join('')).not.toContain('PAY-A');
      expect(html).toContain('paymentCursor=PAY-9');
      expect(html).toMatch(/<input(?=[^>]*name="amountMinor")(?=[^>]*readonly)[^>]*>/i);
      expect(html).toMatch(/<button[^>]*disabled[^>]*>افزایش موجودی نمایشی<\/button>/);
    }
    expect(detailReads()).toEqual(Array(conflicts.length + 2).fill('/v1/payment-intents/PAY-A'));
    expect(creditReads()).toEqual(Array(2).fill('/v1/transactions/TXN-A'));
    expectReadOnlyRequests(requests.slice(before));
    expect(requests.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
  },
);

it.each([
  [{ ...pending, status: 'AUTHORIZED' }, pending],
  [{ ...pending, status: 'FAILED' }, payment],
  [{ ...awaitingReversal, capturedAt: createdAt }, payment],
  [{ ...reconciled, capturedAt: createdAt }, payment],
  [reconciled, { ...reconciled, refundedAt: '2026-10-10T10:00:00.001Z' }],
  [{ ...refund, transactionId: 'TXN-OTHER' }, payment],
])(
  'rejects a conflicting payment transition or posting on the current page %#',
  async (listed, detail) => {
    items = [listed];
    detailResponse = () => Response.json(detail);
    const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
    expect(html).toContain('اطلاعات این پرداخت قابل تأیید نیست');
    expect(html).not.toContain(creditPosted);
    expect(html).not.toMatch(/TXN-|private-reference|name="paymentId"/);
    expect(creditReads()).toEqual([]);
    expectReadOnlyRequests();
  },
);

it.each([
  { id: 'PAY-B' },
  { organizationId: 'ORG-B' },
  { walletId: 'WLT-B' },
  { currency: 'USD' },
  { provider: 'other' },
  { simulated: false },
  { transactionId: null },
  { amountMinor: '12345' },
  { createdAt: '2026-10-10T09:00:01.000Z' },
])('withholds inconsistent payment detail %j', async (patch) => {
  items = [pending];
  detailResponse = () => Response.json({ ...payment, ...patch });
  const html = await render({ ctx: pageContext(session()), paymentId: payment.id });
  expect(html).toContain('اطلاعات این پرداخت قابل تأیید نیست');
  expect(html).not.toContain(formatMoney('12345'));
  expect(creditReads()).toEqual([]);
  expect(html).not.toMatch(
    /PAY-B|ORG-B|WLT-B|موجودی افزایش یافت|private-reference|name="paymentId"/,
  );
});

it.each([401, 403, 404])('withholds denied or missing payment detail (%i)', async (status) => {
  items = [];
  detailResponse = () =>
    Response.json({ ...reconciled, failureReason: 'PRIVATE_CODE' }, { status });
  const query = { ctx: pageContext(session()), paymentId: payment.id };
  const listed = await render(query);
  historyResponse = unavailable;
  const html = listed + (await render(query));
  expect(detailReads()).toHaveLength(2);
  expect(creditReads()).toEqual([]);
  expect(html).toContain('اطلاعات این پرداخت در دسترس نیست');
  expect(html).not.toMatch(/PAY-A|private-reference|موجودی افزایش یافت/);
  expect(html).not.toMatch(
    /PRIVATE_CODE|زمان تأیید پرداخت|زمان تکمیل بازپرداخت|بازپرداخت تکمیل شد/,
  );
  expect(html).not.toContain(formatMoney(payment.amountMinor));
});

it('drops untagged, invalid and previous-organization selections before the detail read', async () => {
  items = [];
  const ctx = pageContext(session());
  await render({ paymentId: payment.id });
  await render({ ctx, paymentId: 'PAY-A/refund' });
  jest.mocked(currentSession).mockResolvedValue(session('ORG-B'));
  const html = await render({ ctx, paymentId: payment.id });
  expect(html).not.toContain(payment.id);
  expect(detailReads()).toEqual([]);
});

function historySearches(): string[] {
  return requests
    .filter(({ url }) => url.pathname === '/v1/payment-intents')
    .map(({ url }) => url.search);
}

const olderPayments = 'پرداخت‌های قدیمی‌تر';
const previousPayments = 'صفحهٔ قبلی پرداخت‌ها';

async function olderPage(
  query: Record<string, string>,
  prefix: string,
): Promise<Record<string, string>> {
  items = Array.from({ length: 11 }, (_, i) => ({ ...refund, id: `PAY-${prefix}-${i}` }));
  return historyTarget(await render(query), olderPayments);
}

describe('posted transaction pages', () => {
  const next = 'صفحهٔ بعد';
  const previous = 'صفحهٔ قبلی تراکنش‌ها';
  const newest = 'جدیدترین تراکنش‌ها';
  const restarted = 'پیوند صفحهٔ تراکنش‌ها معتبر نبود';
  const target = (html: string, label: string): Record<string, string> =>
    historyTarget(html, label, 'transactions');
  const query = (): Record<string, string> => ({
    ctx: pageContext(session()),
    status: 'SETTLED',
    transactionType: 'WALLET_TOP_UP',
  });
  const cursors = (): (string | null)[] =>
    requests
      .filter(({ url }) => url.pathname === '/v1/transactions')
      .map(({ url }) => url.searchParams.get('cursor'));
  const page = (row: typeof topUp, hasMore: boolean): Response =>
    Response.json({ items: [row], hasMore, nextCursor: hasMore ? row.id : null });
  const other = { ...topUp, id: 'TXN-B', sourceReference: 'PAY-B' };

  beforeEach(() => {
    jest
      .mocked(WalletScreen)
      .mockImplementation(
        jest.requireActual<typeof import('./WalletScreen')>('./WalletScreen').WalletScreen,
      );
    transactionListResponse = (url) => {
      switch (url.searchParams.get('cursor')) {
        case null:
          return page(topUp, true);
        case topUp.id:
          return page(other, true);
        default:
          return page({ ...other, id: 'TXN-C', sourceReference: 'PAY-C' }, false);
      }
    };
  });

  it('walks both ways without moving the selected gateway page or treating a pending payment as posted', async () => {
    const second = await olderPage(query(), 'FIRST');
    const third = await olderPage(second, 'SECOND');
    const selection = { ...third, paymentId: pending.id };
    expect(third.paymentTrail).toBeDefined();
    items = [pending];
    detailResponse = () => Response.json(pending);
    requests = [];
    const first = await render({
      ...selection,
      flash: 'private-flash',
      returnTo: 'https://other.test',
    });
    expect(first).not.toContain(previous);
    const forward = target(first, next);
    expect(forward).toEqual({
      ...selection,
      cursor: topUp.id,
      transactionTrail: expect.any(String),
    });
    const middle = await render(forward);
    const last = await render(target(middle, next));
    expect(last).not.toContain(next);
    expect(target(last, newest)).toEqual(selection);
    const back = target(last, previous);
    expect(back).toMatchObject({ ...selection, cursor: topUp.id });
    const returned = await render(back);
    expect(target(returned, previous)).toEqual(selection);
    const home = await render(target(returned, previous));
    for (const html of [first, middle, last, returned, home]) {
      expect(html).not.toContain(creditPosted);
      expect(html).not.toMatch(/private-reference|private-actor|private-flash|other\.test/);
      expect(historyRefreshFields(html)).toMatchObject(selection);
    }
    expect(cursors()).toEqual([null, topUp.id, other.id, topUp.id, null]);
    expect(detailReads()).toHaveLength(5);
    expect(creditReads()).toEqual([]);
    expectReadOnlyRequests();
  });

  it('restores the selected source and both histories through its original credit detail', async () => {
    const gateway = await olderPage(await olderPage(query(), 'FIRST'), 'SECOND');
    items = [payment];
    const selection = { ...gateway, paymentTransactionId: topUp.id };
    const second = target(await render(selection), next);
    const third = target(await render(second), next);
    const html = await render(third);
    expect(html).toContain(creditPosted);
    const href = html.match(/href="(\/transactions\/TXN-A\?[^"]*paymentReturn=[^"]+)"/)?.[1];
    expect(href).toBeDefined();
    const posted = new URL(href?.replaceAll('&amp;', '&') ?? '', 'https://wallet.test');
    const back = historyTarget(await openPosting(posted), 'بازگشت به همین پرداخت');
    expect(back).toEqual(third);
    const reopened = await render(back);
    expect(reopened).toContain(creditPosted);
    expect(target(reopened, previous)).toMatchObject({ ...selection, cursor: topUp.id });
    const token = posted.searchParams.get('paymentReturn') ?? '';
    const ticket = token.split('~')[0] ?? '';
    for (const paymentReturn of [
      ticket,
      `${ticket}~${second.transactionTrail}`,
      `${token}~extra`,
      'x'.repeat(8194),
    ]) {
      const rejected = await openPosting(posted, { paymentReturn });
      expect(rejected).not.toContain('بازگشت به همین پرداخت');
      expect(rejected).not.toContain('transactionTrail=');
    }
    expectReadOnlyRequests();
  });

  it('rechecks the selected source on its own page and drops it when the association disappears', async () => {
    const selection = { ...query(), paymentTransactionId: topUp.id };
    const forward = target(await render(selection), next);
    expect(forward).toMatchObject(selection);
    expect(forward).not.toHaveProperty('paymentId');
    requests = [];
    const older = await render(forward);
    expect(older).toContain(creditPosted);
    expect(cursors()).toEqual([topUp.id, null]);
    expect(target(older, previous)).toEqual(selection);
    expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
    expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
    requests = [];
    transactionListResponse = (url) =>
      url.searchParams.has('cursor')
        ? page(other, true)
        : Response.json({ items: [], nextCursor: null, hasMore: false });
    const stale = await render(forward);
    expect(stale).not.toContain(creditPosted);
    expect(target(stale, previous)).toEqual(query());
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
    expectReadOnlyRequests();
  });

  it('reopens a reversal selected on an older page without exposing the payment ID', async () => {
    const reversed = { ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' };
    items = [reversed];
    detailResponse = () => Response.json(reversed);
    transactionListResponse = (url) =>
      url.searchParams.has('cursor') ? page(topUp, false) : page(other, true);
    const older = target(await render(query()), next);
    const opened = historyTarget(await render(older), 'بررسی پرداخت و بازپرداخت');
    expect(opened).toEqual({ ...older, paymentTransactionId: topUp.id });
    const reversal = reversalTarget(await render(opened));
    const source = { paymentTransactionId: topUp.id, paymentView: 'reversal' };
    expect(reversal).toEqual({ ...older, ...source });
    const back = target(await render(reversal), previous);
    expect(back).toEqual({ ...query(), ...source, transactionTrail: expect.any(String) });
    requests = [];
    const home = await render(back);
    expect(home).toContain(reversalPosted);
    expect(cursors()).toEqual([null, other.id]);
    const forward = target(home, next);
    expect(forward).toMatchObject({ ...source, cursor: other.id });
    expect(forward).not.toHaveProperty('paymentId');
    expect(await render(forward)).toContain(reversalPosted);
    expectReadOnlyRequests();
  });

  it('drops a selection when another page claims the same payment', async () => {
    const forward = target(await render({ ...query(), paymentTransactionId: topUp.id }), next);
    requests = [];
    transactionListResponse = (url) =>
      url.searchParams.has('cursor')
        ? page({ ...other, sourceReference: payment.id }, true)
        : page(topUp, true);
    const conflict = await render(forward);
    expect(conflict).not.toContain(creditPosted);
    expect(target(conflict, previous)).toEqual(query());
    expect(detailReads()).toEqual([]);
    expect(creditReads()).toEqual([]);
  });

  it.each([topUp.id, 'TXN_00000000000000000000000001'])(
    'forwards a standalone transaction cursor %s only in its original page context',
    async (cursor) => {
      const link = { cursor, ctx: pageContext(session()) };
      transactionListResponse = undefined;
      items = [];
      const original = await render(link);
      expect(cursors()).toEqual([cursor]);
      expect(original).toContain('در این صفحه تراکنشی نیست');
      expect(original).not.toContain(restarted);
      expectReadOnlyRequests();

      const foreign = session('ORG-B');
      jest.mocked(currentSession).mockResolvedValue(foreign);
      requests = [];
      const switched = await render(link);
      expect(cursors()).toEqual([null]);
      expect(switched).toContain('هیچ تراکنشی ثبت نشده');
      expect(switched).not.toContain(cursor);
      expectReadOnlyRequests(requests, foreign);
    },
  );

  it('restarts a malformed standalone transaction cursor even in the matching context', async () => {
    const cursor = 'CURSOR_OF_A';
    const html = await render({ cursor, ctx: pageContext(session()) });
    expect(cursors()).toEqual([null]);
    expect(html).toContain(restarted);
    expect(html).not.toContain(cursor);
    expectReadOnlyRequests();
  });

  it('does not reissue a deep link cursor rejected by the scoped transaction service', async () => {
    transactionListResponse = () => new Response(null, { status: 400 });
    const html = await render({ ...query(), cursor: 'TXN-FOREIGN' });
    expect(cursors()).toEqual(['TXN-FOREIGN']);
    expect(html).toContain('فهرست تراکنش‌ها در دسترس نیست');
    expect(html).not.toContain('TXN-FOREIGN');
    expect(html).not.toContain(previous);
    expect(html).not.toContain(next);
    expectReadOnlyRequests();
  });

  it('keeps a way back when the last page becomes empty', async () => {
    const forward = target(await render(query()), next);
    transactionListResponse = undefined;
    const empty = await render(forward);
    expect(empty).toContain('در این صفحه تراکنشی نیست');
    expect(target(empty, previous)).toEqual(query());
    expect(empty).not.toContain(next);
  });

  it('does not follow a loop back to an earlier boundary', async () => {
    const second = target(await render(query()), next);
    const third = target(await render(second), next);
    transactionListResponse = () => page(topUp, true);
    const loop = await render(third);
    expect(loop).not.toContain(next);
    expect(target(loop, previous)).toMatchObject({ ...query(), cursor: topUp.id });
    expect(target(loop, newest)).toEqual(query());
  });

  it('keeps the sixteen nearest boundaries and a way home on a longer walk', async () => {
    const cursor = (index: number): string => 'TXN-' + String(index).padStart(48, '0');
    transactionListResponse = (url) => {
      const current = Number(url.searchParams.get('cursor')?.slice(4) ?? 0);
      return page({ ...other, id: cursor(current + 1) }, true);
    };
    let html = await render(query());
    for (let index = 1; index <= 18; index++) {
      const forward = target(html, next);
      expect(forward.cursor).toBe(cursor(index));
      html = await render(forward);
    }
    for (let index = 17; index >= 2; index--) {
      const back = target(html, previous);
      expect(back.cursor).toBe(cursor(index));
      html = await render(back);
    }
    expect(html).not.toContain(previous);
    expect(target(html, newest)).toEqual(query());
    expectReadOnlyRequests();
  });

  it('restarts an expired walk or one issued to a different session', async () => {
    const forward = target(await render(query()), next);
    requests = [];
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
    try {
      expect(await render(forward)).toContain(restarted);
    } finally {
      clock.mockRestore();
    }
    const fresh = { ...session(), csrfToken: 'fresh-session' };
    jest.mocked(currentSession).mockResolvedValue(fresh);
    const html = await render({ ...forward, ctx: pageContext(fresh) });
    expect(html).toContain(restarted);
    expect(html).not.toContain(previous);
    expect(cursors()).toEqual([null, null]);
    expectReadOnlyRequests();
  });

  it('discards altered, duplicated, wrong-kind and cross-organization positions before reading', async () => {
    const forward = target(await render(query()), next);
    for (const patch of [
      { cursor: 'TXN-FOREIGN' },
      { cursor: ['TXN-A', 'TXN-FOREIGN'] },
      { transactionTrail: [forward.transactionTrail, 'foreign'] },
      { transactionTrail: 'foreign' },
      { cursor: 'PAY-A', transactionTrail: undefined },
      { status: 'DISPUTED' },
    ]) {
      requests = [];
      const html = await render({ ...forward, ...patch });
      expect(html).toContain(restarted);
      expect(html).not.toContain(previous);
      expect(html).not.toContain('TXN-FOREIGN');
      expect(cursors()).toEqual([null]);
    }
    const foreign = session('ORG-B');
    jest.mocked(currentSession).mockResolvedValue(foreign);
    transactionListResponse = undefined;
    items = [];
    requests = [];
    const html = await render({ ...forward, ctx: pageContext(foreign) });
    expect(html).toContain(restarted);
    expect(html).not.toContain('TXN-A');
    expect(cursors()).toEqual([null]);
    expectReadOnlyRequests(requests, foreign);
  });
});

describe('payment history round trip through the original posting', () => {
  const samePayment = 'بازگشت به همین پرداخت';
  const historyOnly = 'بازگشت به سوابق پرداخت';
  const selected = (): Record<string, string> => ({
    ctx: pageContext(session()),
    paymentId: payment.id,
  });

  it('rechecks a transaction-scoped reversal when its credit leaves the list', async () => {
    const reversed = { ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' };
    items = [reversed];
    detailResponse = () => Response.json(reversed);
    transactionItems = [topUp];
    const query = {
      ctx: pageContext(session()),
      paymentTransactionId: topUp.id,
      paymentView: 'reversal',
    };
    const html = await render(query);
    // The refresh form and close-reversal link retain the scoped transaction.
    const posted = expectOriginalCreditLink(
      html
        .replace('name="paymentTransactionId" value="TXN-A"', '')
        .replace('paymentTransactionId=TXN-A&amp;', ''),
    );
    const back = historyTarget(await openPosting(posted), samePayment, 'payment-reversal');
    expect(back).toEqual(query);
    transactionItems = [];
    const stale = await render(back);
    expect(stale).not.toContain(creditPosted);
    expect(stale).not.toContain(reversalPosted);
    expect(detailReads()).toHaveLength(1);
    expectReadOnlyRequests();
  });

  it('restores an off-page callback payment with both lists and the signed previous page', async () => {
    const second = {
      ctx: pageContext(session()),
      unresolved: 'true',
      paymentCursor: 'PAY-OLD',
      status: 'SETTLED',
      transactionType: 'WALLET_TOP_UP',
      cursor: 'TXN-Z',
    };
    const third = await olderPage(second, 'TWO');
    expect(third.paymentTrail).toBeTruthy();
    items = [];
    const selection = { ...third, paymentId: payment.id };
    const posted = expectOriginalCreditLink(
      await render({
        ...selection,
        callback: 'success',
        providerReference: payment.providerReference,
        flash: 'private-flash',
      }),
      '&status=SETTLED&transactionType=WALLET_TOP_UP&cursor=TXN-Z',
    );
    const payload = Buffer.from(
      posted.searchParams.get('paymentReturn')?.split('.')[0] ?? '',
      'base64url',
    );
    expect(payload.toString()).not.toMatch(
      /PAY-A|TXN-A|9007199254740993|private-|callback|csrf|ORG-A/,
    );
    const back = historyTarget(
      await openPosting(posted, {
        paymentId: 'PAY-B',
        paymentCursor: 'PAY-OTHER',
        returnTo: 'https://other.test',
        flash: 'private-flash',
      }),
      samePayment,
    );
    expect(back).toEqual(selection);
    const reopened = await render(back);
    expect(reopened).toContain(creditPosted);
    expect(historyTarget(reopened, previousPayments)).toEqual(second);
    expect(historyTarget(reopened, 'بازگشت به فهرست پرداخت‌ها')).toEqual(third);
    expect(detailReads()).toEqual(Array(2).fill('/v1/payment-intents/PAY-A'));
    expect(creditReads()).toEqual(Array(3).fill('/v1/transactions/TXN-A'));
    expectReadOnlyRequests();
  });

  it('replays only a verified return token on retry and rechecks the owner on return', async () => {
    const posted = expectOriginalCreditLink(await render(selected()));
    transactionResponse = unavailable;
    const failed = await openPosting(posted, { paymentId: 'PAY-B', flash: 'private-flash' });
    expect(failed).not.toContain(samePayment);
    expect(failed).toContain(`href="${posted.pathname}${posted.search.replaceAll('&', '&amp;')}"`);
    transactionResponse = () => Response.json(topUp);
    const back = historyTarget(await openPosting(posted), samePayment);
    expect(back).toEqual(selected());
    detailResponse = () => new Response(null, { status: 404 });
    const expired = await render(back);
    expect(expired).toContain('اطلاعات این پرداخت در دسترس نیست.');
    expect(expired).not.toContain(creditPosted);
    expect(historyTarget(expired, 'بازگشت به فهرست پرداخت‌ها')).toEqual({});
    expectReadOnlyRequests();
  });

  it('accepts the same capture instant in another zone but not a new sign-in', async () => {
    const posted = expectOriginalCreditLink(await render(selected()));
    const occurredAt = '2026-10-10T12:30:00.000000+03:30';
    transactionResponse = () => Response.json({ ...topUp, occurredAt, settledAt: occurredAt });
    expect(historyTarget(await openPosting(posted), samePayment)).toEqual(selected());
    jest.mocked(currentSession).mockResolvedValue({ ...session(), csrfToken: 'new-login' });
    const stale = await openPosting(posted);
    expect(stale).not.toContain(samePayment);
    expect(historyTarget(stale, historyOnly)).toEqual({ ctx: pageContext(session()) });
    expectReadOnlyRequests();
  });

  it('offers fresh history and a new selection when the return token expires', async () => {
    const posted = expectOriginalCreditLink(
      await render({ ...selected(), paymentCursor: 'PAY-OLD' }),
    );
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000);
    try {
      const expired = await openPosting(posted);
      expect(expired).toContain('پرداخت را دوباره از سوابق انتخاب کنید');
      expect(expired).not.toContain(samePayment);
      const back = historyTarget(expired, historyOnly);
      expect(back).toEqual({ ctx: pageContext(session()) });
      const fresh = await render(back);
      expect(fresh).not.toContain(creditPosted);
      expect(historyTarget(fresh, 'مشاهدهٔ پرداخت')).toEqual(selected());
      expect(detailReads()).toHaveLength(1);
      expectReadOnlyRequests();
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    { sourceReference: 'PAY-B' },
    { sourceType: null, sourceReference: null },
    { grossAmountMinor: '1', netAmountMinor: '1' },
    { occurredAt: '2026-10-10T09:00:00.0001Z', settledAt: '2026-10-10T09:00:00.0001Z' },
    { organizationId: 'ORG-B' },
  ])('rejects a changed or unrelated credit %j', async (patch) => {
    const posted = expectOriginalCreditLink(await render(selected()));
    transactionResponse = () => Response.json({ ...topUp, ...patch });
    const html = await openPosting(posted);
    expect(html).not.toContain(samePayment);
    expect(historyTarget(html, historyOnly)).toEqual({ ctx: pageContext(session()) });
    expect(detailReads()).toHaveLength(1);
    expectReadOnlyRequests();
  });

  it('rejects a substituted transaction, duplicate or altered token and a changed organization', async () => {
    const posted = expectOriginalCreditLink(await render(selected()));
    const token = posted.searchParams.get('paymentReturn') ?? '';
    const other = new URL(posted);
    other.pathname = '/transactions/TXN-B';
    const otherHtml = await openPosting(other);
    expect(otherHtml).toContain('TXN-B');
    expect(await openPosting(posted, { cursor: 'TXN-OTHER' })).not.toContain(samePayment);
    for (const html of [
      otherHtml,
      await openPosting(posted, { paymentReturn: [token, token] }),
      await openPosting(posted, { paymentReturn: `x${token}` }),
    ]) {
      expect(html).not.toContain(samePayment);
      expect(historyTarget(html, historyOnly)).toEqual({ ctx: pageContext(session()) });
    }
    const before = requests.length;
    jest.mocked(currentSession).mockResolvedValue(session('ORG-B'));
    expect(await openPosting(posted)).not.toMatch(/PAY-A|TXN-A|paymentReturn|#payment-history/);
    expect(requests).toHaveLength(before);
    expectReadOnlyRequests();
  });
});

it('returns from an older uncertain payment to the preceding live page without another top-up', async () => {
  const before = await prepareHeldWallet();
  const readAt = Date.now();
  const held = await readHeldSnapshot(readAt);
  expect(held.kind).toBe('HELD');
  const query = {
    ctx: pageContext(session()),
    unresolved: 'true',
    status: 'SETTLED',
    transactionType: 'WALLET_TOP_UP',
    cursor: 'TXN-OTHER',
  };
  const rows = Array.from({ length: 20 }, (_, i) => ({ ...pending, id: `PAY-${i}` }));
  const uncertain = { ...pending, status: 'AUTHORIZED', failureReason: 'CAPTURED_NOT_CREDITED' };
  items = rows.slice(0, 11);
  const second = historyTarget(await render(query), olderPayments);
  expect(second).toEqual({ ...query, paymentCursor: 'PAY-9' });
  items = [...rows.slice(10), uncertain];
  const third = historyTarget(await render(second), olderPayments);
  items = [uncertain];
  const selected = historyTarget(await render(third), 'مشاهدهٔ پرداخت');
  expect(selected).toEqual({ ...third, paymentId: payment.id });
  detailResponse = () => Response.json(uncertain);
  const opened = await render(selected);
  expect(opened).toContain('در انتظار تعیین نتیجهٔ پرداخت');
  expect(opened).not.toContain(creditPosted);
  expect(opened).not.toContain(postingRecheckLabel);
  expect(creditReads()).toEqual([]);

  // The intent leaves the unresolved list before its posting can be verified.
  items = [];
  detailResponse = () => Response.json(payment);
  transactionResponse = unavailable;
  const captured = await render(historyRefreshFields(opened));
  transactionResponse = () => Response.json({ ...topUp, status: 'PENDING', settledAt: null });
  const unsettled = await render(historyRefreshFields(captured, postingRecheckLabel));
  for (const html of [captured, unsettled]) {
    expect(html).toContain('پرداخت تأیید شد');
    expect(html).toContain(creditUnknown);
    expect(html).not.toContain(creditPosted);
    expect(html).not.toMatch(/TXN-A|private-reference|private-actor|JRN-PRIVATE/);
  }
  transactionResponse = () => Response.json(topUp);
  const posted = await render(historyRefreshFields(unsettled, postingRecheckLabel));
  expect(posted).toContain(creditPosted);
  expect(posted).not.toContain(postingRecheckLabel);
  expect(posted).toContain(formatMoney(payment.amountMinor));
  expect(posted).not.toMatch(/PRIVATE_CODE|private-reference|CAPTURED_NOT_CREDITED/);
  expect(historyTarget(posted, 'بازگشت به فهرست پرداخت‌ها')).toEqual(third);
  const previous = historyTarget(posted, previousPayments);
  expect(previous).toEqual(second);

  items = [{ ...refund, id: 'PAY-10' }];
  const returned = await render(previous);
  expect(returned).toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
  expect(returned).not.toContain(creditPosted);
  expect(returned).not.toMatch(/PAY-A|PAY-19|paymentTrail|پرداخت تأیید شد/);
  expect(historyTarget(returned, 'جدیدترین پرداخت‌ها')).toEqual(query);
  expect(historySearches()).toEqual([
    filteredSearch,
    `${filteredSearch}&cursor=PAY-9`,
    ...Array(5).fill(`${filteredSearch}&cursor=PAY-19`),
    `${filteredSearch}&cursor=PAY-9`,
  ]);
  expect(detailReads()).toEqual(Array(4).fill('/v1/payment-intents/PAY-A'));
  expect(creditReads()).toEqual(Array(3).fill('/v1/transactions/TXN-A'));
  expect(await readHeldSnapshot(readAt)).toEqual(held);
  expectReadOnlyRequests(requests.slice(before));
  expect(requests.filter(({ init }) => init.method === 'POST')).toHaveLength(1);
});

it('steps back one live refund page at a time and clears the path on filter changes', async () => {
  const ctx = pageContext(session());
  const first = { ctx, pendingRefund: 'true' };
  const second = await olderPage(first, 'ONE');
  const third = await olderPage(second, 'TWO');
  const fourth = await olderPage(third, 'THREE');
  items = [];
  const empty = await render(fourth);
  expect(historyTarget(empty, 'جدیدترین پرداخت‌ها')).toEqual(first);
  expect(historyTarget(empty, 'نمایش همهٔ سوابق')).toEqual({});
  expect(historyTarget(empty, 'فقط موارد تعیین‌تکلیف‌نشده')).toEqual({ ctx, unresolved: 'true' });
  const back = historyTarget(empty, previousPayments);
  expect(back.paymentCursor).toBe(third.paymentCursor);
  items = [refund];
  const returned = await render(back);
  expectRefundCounts(returned, '۱', '۰', '۰');
  expect(historyTarget(returned, previousPayments)).toEqual(second);
  expect(historySearches()).toEqual([
    refundSearch,
    ...['ONE', 'TWO', 'THREE', 'TWO'].map((prefix) => `${refundSearch}&cursor=PAY-${prefix}-9`),
  ]);
  expect(detailReads()).toEqual([]);
  expectReadOnlyRequests();
});

it('keeps the previous page through provider retry and reversal inspection', async () => {
  const before = await prepareHeldWallet();
  const second = { ctx: pageContext(session()), paymentCursor: 'PAY-OLD' };
  const third = await olderPage(second, 'TWO');
  const posted = { ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' };
  items = [posted];
  detailResponse = () => Response.json(posted);
  const selected = historyTarget(await render(third), 'مشاهدهٔ پرداخت');
  providerResponse = unavailable;
  const retry = historyRefreshFields(await render(selected));
  expect(retry).toEqual({ ...selected, paymentRefresh: 'true' });
  expect(detailReads()).toEqual([]);
  providerResponse = simulatedProvider;
  const reversal = reversalTarget(await render(retry));
  expect(reversal).toEqual({ ...selected, paymentView: 'reversal' });

  providerResponse = unavailable;
  const down = await render(reversal);
  const recheck = historyRefreshFields(down, retryDisclosure);
  expect(recheck).toEqual({ ...reversal, paymentRefresh: 'true' });
  expect(down).not.toContain('id="payment-reversal"');
  expect(down).not.toMatch(paymentActions);
  expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
  expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);

  providerResponse = simulatedProvider;
  const receipt = await render(recheck);
  expect(receipt).toContain(reversalPosted);
  const journal = receipt.split('id="payment-reversal"')[1]?.split('</section>')[0] ?? '';
  expect(journal).toContain(formatJalaliDateTime(posted.refundJournalPostedAt));
  expect(journal).toContain(formatMoney(payment.amountMinor));
  expect(historyRefreshFields(receipt)).toEqual(reversal);
  expect(historyTarget(receipt, 'بستن جزئیات سند برگشت')).toEqual(selected);
  expect(historyTarget(receipt, previousPayments)).toEqual(second);
  expect(detailReads()).toEqual(Array(2).fill('/v1/payment-intents/PAY-A'));
  expect(creditReads()).toEqual(Array(2).fill('/v1/transactions/TXN-A'));
  expectReadOnlyRequests(requests.slice(before));
});

it.each([
  { refundJournal: 'UNVERIFIED' },
  { refundJournal: 'UNSUPPORTED' },
  { refundJournal: 'POSTED', refundJournalPostedAt: null },
])(
  'withholds the requested reversal when provider retry finds journal evidence %p',
  async (evidence) => {
    const before = await prepareHeldWallet();
    const selected = {
      ctx: pageContext(session()),
      paymentId: payment.id,
      paymentView: 'reversal',
    };
    const posted = { ...reconciled, capturedAt: createdAt, refundJournal: 'POSTED' };
    providerResponse = unavailable;
    const down = await render({
      ...selected,
      refundJournal: 'POSTED',
      refundJournalPostedAt: posted.refundJournalPostedAt,
    });
    const retry = historyRefreshFields(down, retryDisclosure);
    expect(retry).toEqual({ ...selected, paymentRefresh: 'true' });

    providerResponse = simulatedProvider;
    items = [posted];
    detailResponse = () => Response.json({ ...posted, ...evidence });
    const recovered = await render(retry);
    expect(recovered).toContain(reversalUnknown);
    expect(recovered).not.toContain(reversalPosted);
    expect(recovered).not.toMatch(/مشاهدهٔ سند برگشت|id="payment-reversal"|بازپرداخت تکمیل شد/);
    expect(detailReads()).toEqual(['/v1/payment-intents/PAY-A']);
    expect(creditReads()).toEqual(['/v1/transactions/TXN-A']);
    expectReadOnlyRequests(requests.slice(before));
  },
);

it('drops altered, ambiguous, off-page and cross-organization return paths', async () => {
  const second = { ctx: pageContext(session()), unresolved: 'true', paymentCursor: 'PAY-OLD' };
  const third = await olderPage(second, 'TWO');
  const token = third.paymentTrail ?? '';
  expect(token).toBeTruthy();
  items = [refund];
  for (const change of [
    { paymentTrail: `x${token}` },
    { paymentTrail: [token, token] },
    { paymentCursor: 'PAY-DIFFERENT' },
    { unresolved: 'false' },
  ]) {
    const html = await render({ ...third, ...change });
    expect(html).not.toContain(previousPayments);
    expect(html).not.toMatch(/paymentTrail|PAY-OLD/);
  }
  expectReadOnlyRequests();
  const switchAt = requests.length;
  const other = session('ORG-B');
  jest.mocked(currentSession).mockResolvedValue(other);
  items = [{ ...refund, id: 'PAY-B', organizationId: 'ORG-B', walletId: 'WLT-B' }];
  const switched = await render({ ...third, paymentId: payment.id });
  expect(historySearches().at(-1)).toBe('?limit=11');
  expect(switched).toContain('PAY-B');
  expect(switched).not.toMatch(/paymentTrail|paymentCursor|PAY-A|PAY-OLD|PAY-TWO/);
  const replay = await render({ ...third, ctx: pageContext(other) });
  expect(replay).not.toContain(previousPayments);
  expect(replay).not.toMatch(/paymentTrail|PAY-OLD/);
  expect(detailReads()).toEqual([]);
  expectReadOnlyRequests(requests.slice(switchAt), other);
});

it('retains the nearest 16 boundaries on long walks and avoids a cursor loop', () => {
  const actor = session();
  const walk = (cursor: string, token?: string, nextCursor?: string) =>
    paymentHistoryNavigation(actor, wallet, 'all', { cursor, nextCursor }, token);
  let token: string | undefined;
  for (let i = 0; i < 20; i++) {
    token = walk(`PAY-${i}`, token, `PAY-${i + 1}`).next?.paymentTrail;
  }
  expect(walk('PAY-20', token, 'PAY-18').next).toBeUndefined();
  for (let i = 20; i > 4; i--) {
    const previous = walk(`PAY-${i}`, token).previous;
    expect(previous?.paymentCursor).toBe(`PAY-${i - 1}`);
    token = previous?.paymentTrail;
  }
  expect(token).toBeUndefined();
});

it('rejects return links after expiry, wallet changes, role loss or a new login', () => {
  const actor = session();
  const page = { cursor: 'PAY-OLD', nextCursor: 'PAY-OLDER' };
  const next = paymentHistoryNavigation(actor, wallet, 'all', page, undefined).next;
  const current = { cursor: next?.paymentCursor };
  const token = next?.paymentTrail;
  expect(paymentHistoryNavigation(actor, wallet, 'all', current, token).previous).toEqual({
    paymentCursor: page.cursor,
  });
  for (const [reader, account] of [
    [actor, { ...wallet, id: 'WLT-OTHER' }],
    [{ ...actor, csrfToken: 'another-login' }, wallet],
    [session('ORG-A', []), wallet],
  ] as const) {
    const invalid = paymentHistoryNavigation(reader, account, 'all', current, token);
    expect(invalid.previous).toBeUndefined();
    expect(invalid.current.paymentTrail).toBeUndefined();
  }
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
  try {
    expect(paymentHistoryNavigation(actor, wallet, 'all', current, token).previous).toBeUndefined();
  } finally {
    clock.mockRestore();
  }
});

it('shows zero counts for completed refunds and ordinary payments, and no summary on an empty page', async () => {
  items = [
    payment,
    { ...pending, id: 'PAY-OPEN' },
    { ...payment, id: 'PAY-DONE', status: 'REFUNDED', refundedAt: createdAt },
  ];
  const html = await render();
  expectRefundCounts(html, '۰', '۰', '۰');
  expect(html).toContain(reportedRefund);
  expect(html).not.toContain('بازپرداخت تکمیل شد');
  items = [];
  const empty = await render();
  expect(empty).toContain('درخواستی برای نمایش وجود ندارد');
  expect(empty).not.toContain(refundHeading);
});

it('requests only open payments and unfinished refunds, then restores all history on clear', async () => {
  const open = [
    { ...pending, id: 'PAY-NEW' },
    { ...pending, id: 'PAY-AUTH', status: 'AUTHORIZED', failureReason: 'CAPTURED_NOT_CREDITED' },
    ...[
      'REFUND_REQUESTED',
      'REFUND_UNKNOWN',
      'REFUNDED_NOT_REVERSED',
      'REFUND_DECLINED_RELEASE_PENDING',
    ].map((failureReason, i) => ({ ...refund, id: `PAY-OPEN-${i}`, failureReason })),
  ];
  const resolved = [
    { ...payment, id: 'PAY-CREDIT' },
    { ...pending, id: 'PAY-FAIL', status: 'FAILED', failureReason: 'PRIVATE_CODE' },
    { ...payment, id: 'PAY-DONE', status: 'REFUNDED', refundedAt: createdAt },
  ];
  historyResponse = ({ searchParams }) =>
    Response.json({
      items: searchParams.get('unresolved') === 'true' ? open : [...resolved, ...open],
    });
  const ctx = pageContext(session());
  const all = await render();
  expectRefundCounts(all, '۲', '۱', '۱');
  expect(all).toContain('درخواست بازپرداخت در حال بررسی است');
  expect(all).toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
  expect(all).toContain(reportedRefund);
  expect(all).not.toContain('بازپرداخت تکمیل شد');
  expect(all).not.toMatch(/PRIVATE_CODE|private-reference|CAPTURED_|REFUND_|REFUNDED/);
  expect(all).toContain(`href="/wallet?unresolved=true&amp;ctx=${ctx}#payment-history"`);
  const filtered = await render({ ctx, unresolved: 'true' });
  expectRefundCounts(filtered, '۲', '۱', '۱');
  expect(filtered).toContain('href="/wallet#payment-history"');
  expect(filtered).toContain('نمایش همهٔ سوابق');
  for (const { id } of open) expect(filtered).toContain(id);
  expect(filtered).toContain(formatMoney(payment.amountMinor));
  expect(filtered).toContain('شبیه‌سازی');
  expect(filtered).not.toMatch(
    /PRIVATE_CODE|private-reference|CAPTURED_|REFUND_|تکمیل شد|موجودی افزایش یافت/,
  );
  const cleared = await render();
  for (const { id } of resolved) {
    expect(filtered).not.toContain(id);
    expect(cleared).toContain(id);
  }
  expect(historySearches()).toEqual(['?limit=11', filteredSearch, '?limit=11']);
});

it('keeps the filtered cursor on older pages and refresh, resetting it on newest or tenant switch', async () => {
  const ctx = pageContext(session());
  const query = { ctx, unresolved: 'true', paymentCursor: 'PAY-9' };
  items = [
    ...Array.from({ length: 10 }, (_, i) => ({ ...refund, id: `PAY-${i}` })),
    { ...refund, id: 'PAY-10', failureReason: 'REFUND_DECLINED_RELEASE_PENDING' },
  ];
  const first = await render({ ctx, unresolved: 'true', cursor: 'TXN-OTHER' });
  expectRefundCounts(first, '۱۰', '۰', '۰');
  expect(first).toContain(`unresolved=true&amp;paymentCursor=PAY-9&amp;ctx=${ctx}#payment-history`);
  expect(first).not.toContain('PAY-10');
  items = items.slice(-1);
  const older = await render(query);
  expectRefundCounts(older, '۰', '۰', '۱');
  expect(older).toContain('PAY-10');
  expect(older).toContain('name="unresolved" value="true"');
  expect(older).toContain('name="paymentCursor" value="PAY-9"');
  expect(older).toContain(`href="/wallet?unresolved=true&amp;ctx=${ctx}#payment-history"`);
  expect(older).toContain('href="/wallet#payment-history"');
  jest.mocked(currentSession).mockResolvedValue(session('ORG-B'));
  items = [{ ...payment, id: 'PAY-B', organizationId: 'ORG-B', walletId: 'WLT-B' }];
  const switched = await render(query);
  expectRefundCounts(switched, '۰', '۰', '۰');
  expect(switched).toContain('PAY-B');
  expect(switched).not.toMatch(/PAY-9|PAY-10|name="unresolved"/);
  expect(historySearches()).toEqual([
    filteredSearch,
    `${filteredSearch}&cursor=PAY-9`,
    '?limit=11',
  ]);
});

it('pages all four pending markers and clears payment state when changing filters', async () => {
  const ctx = pageContext(session());
  const query = { ctx, pendingRefund: 'true', cursor: 'TXN-OTHER' };
  const path = '/wallet?cursor=TXN-OTHER&amp;pendingRefund=true';
  const all = await render({ ctx, cursor: 'TXN-OTHER', paymentId: payment.id });
  expect(all).toContain('فقط بازپرداخت‌های ناتمام');
  expect(all).toContain(`href="${path}&amp;ctx=${ctx}#payment-history"`);
  items = [
    { ...refund, id: 'PAY-REQUEST', failureReason: 'REFUND_REQUESTED' },
    { ...refund, id: 'PAY-LEDGER', failureReason: 'REFUNDED_NOT_REVERSED' },
    { ...refund, id: 'PAY-RELEASE', failureReason: 'REFUND_DECLINED_RELEASE_PENDING' },
    ...Array.from({ length: 8 }, (_, i) => ({ ...refund, id: `PAY-${i}` })),
  ];
  const first = await render(query);
  expectRefundCounts(first, '۸', '۱', '۱');
  expect(first).toContain(`href="${path}&amp;paymentCursor=PAY-6&amp;ctx=${ctx}#payment-history"`);
  expect(first).not.toMatch(/PAY-7|private-reference|REFUND_|تکمیل شد/);
  items = items.slice(-1);
  const older = await render({ ...query, paymentCursor: 'PAY-6' });
  expectRefundCounts(older, '۱', '۰', '۰');
  expect(older).toContain(
    `href="${path}&amp;paymentCursor=PAY-6&amp;paymentId=PAY-7&amp;ctx=${ctx}#payment-history"`,
  );
  expect(older).toContain(`href="${path}&amp;ctx=${ctx}#payment-history"`);
  expect(older).toContain(
    `href="/wallet?cursor=TXN-OTHER&amp;unresolved=true&amp;ctx=${ctx}#payment-history"`,
  );
  expect(older).toContain(`href="/wallet?cursor=TXN-OTHER&amp;ctx=${ctx}#payment-history"`);
  expect(older).toContain('name="paymentCursor" value="PAY-6"');
  expect(older).toContain('name="pendingRefund" value="true"');
  expect(older).not.toContain('پرداخت‌های قدیمی‌تر');
  expect(historySearches()).toEqual(['?limit=11', refundSearch, `${refundSearch}&cursor=PAY-6`]);
});

it.each([
  { pendingRefund: 'true', unresolved: 'true' },
  { pendingRefund: 'true', unresolved: 'true', paymentCursor: ['PAY-OLD', 'PAY-OTHER'] },
  { pendingRefund: ['true', 'false'] },
  { pendingRefund: 'invalid' },
])('rejects invalid filters before reading any payment %#', async (filters) => {
  const html = await render({ ctx: pageContext(session()), paymentId: payment.id, ...filters });
  expect(html).toContain('فیلتر سوابق پرداخت معتبر نیست');
  expect(historyTarget(html, 'نمایش همهٔ سوابق')).toEqual({});
  expect(historySearches()).toEqual([]);
  expect(detailReads()).toEqual([]);
  expectReadOnlyRequests();
});

const invalidCursor = {
  code: 'VALIDATION_FAILED',
  message: 'validation failed',
  details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
};

it.each([
  ['unresolved', filteredSearch],
  ['pendingRefund', refundSearch],
])('restarts once within %s when the cursor leaves the list', async (filter, search) => {
  const third = await olderPage(
    { ctx: pageContext(session()), [filter]: 'true', paymentCursor: 'PAY-OLD' },
    'TWO',
  );
  historyResponse = ({ searchParams }) =>
    searchParams.has('cursor')
      ? Response.json(invalidCursor, { status: 400 })
      : Response.json({ items: [refund] });
  const html = await render(third);
  expect(historySearches()).toEqual([
    `${search}&cursor=PAY-OLD`,
    `${search}&cursor=PAY-TWO-9`,
    search,
  ]);
  expect(html).not.toContain(previousPayments);
  expect(html).not.toContain('paymentTrail');
  expect(html).toContain('صفحهٔ اول دوباره بارگذاری شد');
  expectRefundCounts(html, '۱', '۰', '۰');
  expect(html).toContain('نتیجهٔ بازپرداخت هنوز مشخص نیست');
  expect(html).toContain(`name="${filter}" value="true"`);
  expect(html).not.toMatch(/PAY-OLD|paymentCursor|validation failed|cursor is not/);
  for (const { init } of requests) {
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
    const headers = new Headers(init.headers);
    expect(headers.get('x-organization-id')).toBe('ORG-A');
    expect(headers.get('authorization')).toBe(`Bearer ${session().accessToken}`);
    expect(headers.has('idempotency-key')).toBe(false);
  }
});

it.each([
  [403, invalidCursor, 'FORBIDDEN'],
  [400, { ...invalidCursor, details: [{ path: 'limit', message: 'invalid' }] }, 'UNAVAILABLE'],
  [503, invalidCursor, 'UNAVAILABLE'],
] as const)('never widens or retries a different failure (%i)', async (status, problem, kind) => {
  historyResponse = () => Response.json(problem, { status });
  expect(await fetchUnresolvedPaymentIntents(session(), wallet, 'PAY-OLD')).toMatchObject({ kind });
  expect(await fetchPaymentIntents(session(), wallet, 'PAY-OLD', 'pendingRefund')).toMatchObject({
    kind,
  });
  expect(historySearches()).toEqual([
    `${filteredSearch}&cursor=PAY-OLD`,
    `${refundSearch}&cursor=PAY-OLD`,
  ]);
});

it.each([
  payment,
  { ...payment, status: 'REFUNDED', refundedAt: createdAt },
  { ...pending, status: 'FAILED' },
  { ...refund, organizationId: 'ORG-B' },
  { ...refund, walletId: 'WLT-B' },
  { ...refund, amountMinor: '9223372036854775808' },
  { ...refund, simulated: false },
  { ...refund, id: 'PAY-0' },
  { ...refund, failedAt: createdAt },
  { ...refund, failureReason: 'PRIVATE_CODE' },
])('withholds the filtered page for invalid lookahead %#', async (extra) => {
  items = [...Array.from({ length: 10 }, (_, i) => ({ ...pending, id: `PAY-${i}` })), extra];
  expect(await fetchUnresolvedPaymentIntents(session(), wallet)).toMatchObject({
    kind: 'MALFORMED',
  });
  items = [...Array.from({ length: 10 }, (_, i) => ({ ...refund, id: `PAY-${i}` })), extra];
  expect(await fetchPaymentIntents(session(), wallet, undefined, 'pendingRefund')).toMatchObject({
    kind: 'MALFORMED',
  });
});

it.each(['CREATED', 'AUTHORIZED'])('rejects %s even though it is unresolved', async (status) => {
  items = [{ ...pending, status }];
  expect(await fetchPaymentIntents(session(), wallet, undefined, 'pendingRefund')).toMatchObject({
    kind: 'MALFORMED',
  });
});
