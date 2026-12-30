import { render, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import type { ReactNode } from 'react';

import { WalletScreen } from './WalletScreen';
import WalletPage from './page';
import { releaseUnresolvedTopUp, submitTopUp } from './actions';
import TransactionDetailPage from '@/app/transactions/[id]/page';
import { formatMoney } from '@/lib/format';
import { providerNotice } from '@/lib/wallet-fields';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext, pageParams } from '@/server/page-context';
import { paymentHistoryNavigation } from '@/server/payment-intents';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import type {
  HoldsPage,
  PaymentProviderDisclosure,
  ReadResult,
  TransactionNavigation,
  TransactionPage,
  Wallet,
} from '@/server/wallet';
import { TEST_CONTEXT } from '@/test/page-context';
import { BUYER, COMPLETED_ORDER, ORDER_ID, STRANGER, SUPPLIER } from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';
import { CONTEXT_PARAM, withContext } from '@/lib/page-context';
import { RELEASE_TEMPLATES, releaseMessage, type ReleaseFeedbackKey } from '@/lib/release-messages';

/**
 * `WalletScreen`, composing four independent reads. Mirrors
 * `DriverDetailScreen`'s own spec: composition and branching are what this
 * file tests, not any one embedded form's internal states — `useActionState`
 * is not mocked, so `TopUpForm` renders in its ordinary idle shape.
 */

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('./actions', () => ({ submitTopUp: jest.fn(), releaseUnresolvedTopUp: jest.fn() }));
jest.mock('@/server/top-up-request', () => ({
  ...jest.requireActual<typeof import('@/server/top-up-request')>('@/server/top-up-request'),
  restoreTopUp: async () => ({
    kind: 'HELD',
    releaseToken: 'signed-record',
    submissionId: 'sub_AAAAAAAAAAAAAAAAAAAA',
    values: { amountMinor: '12345' },
  }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
  }),
}));

// A plain anchor: `next/link` prefetches through an intersection observer whose
// state updates land outside `act` and drown the output in warnings.
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    prefetch,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    prefetch?: boolean;
  }) => (
    <a href={href} data-prefetch={prefetch} {...rest}>
      {children}
    </a>
  ),
}));

const WALLET: Wallet = {
  id: 'WLT_1',
  organizationId: 'ORG_1',
  currency: 'IRR',
  status: 'ACTIVE',
  ledgerBalanceMinor: '1000000',
  pendingBalanceMinor: '200000',
  availableBalanceMinor: '800000',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const HOLDS: HoldsPage = {
  items: [
    {
      id: 'HLD_1',
      walletId: 'WLT_1',
      amountMinor: '200000',
      currency: 'IRR',
      status: 'ACTIVE',
      reference: 'ORD_1',
      referenceType: 'ORDER',
      placedAt: '2026-02-01T00:00:00.000Z',
      resolvedAt: null,
      resolutionNote: null,
    },
  ],
};

const TRANSACTIONS: TransactionPage = {
  items: [
    {
      id: 'TXN_1',
      transactionType: 'MARKETPLACE_ORDER',
      status: 'SETTLED',
      grossAmountMinor: '1000000',
      netAmountMinor: '900000',
      currency: 'IRR',
      occurredAt: '2026-02-01T00:00:00.000Z',
      sourceType: null,
      sourceReference: null,
      disputeReason: null,
      settledAt: '2026-02-02T00:00:00.000Z',
      failureReason: null,
    },
  ],
  nextCursor: null,
  hasMore: false,
};

const PROVIDER: PaymentProviderDisclosure = {
  provider: 'mock',
  simulated: true,
};

function render_(
  overrides: {
    wallet?: ReadResult<Wallet>;
    holds?: ReadResult<HoldsPage>;
    transactions?: ReadResult<TransactionPage>;
    transactionNavigation?: TransactionNavigation;
    provider?: ReadResult<PaymentProviderDisclosure>;
    query?: { context?: string; status?: string; transactionType?: string; cursor?: string };
    releaseOutcome?: string;
  } = {},
) {
  return render(
    <WalletScreen
      wallet={overrides.wallet ?? { kind: 'OK', data: WALLET }}
      holds={overrides.holds ?? { kind: 'OK', data: HOLDS }}
      transactions={overrides.transactions ?? { kind: 'OK', data: TRANSACTIONS }}
      transactionNavigation={overrides.transactionNavigation}
      provider={overrides.provider ?? { kind: 'OK', data: PROVIDER }}
      query={{ context: TEST_CONTEXT, ...overrides.query }}
      csrfToken="csrf-token-for-this-session"
      submissionId="sub_AAAAAAAAAAAAAAAAAAAA"
      releaseOutcome={overrides.releaseOutcome}
    />,
  );
}

describe('the balance', () => {
  it('shows the three balances', () => {
    const { getByText } = render_();
    expect(getByText(formatMoney(WALLET.availableBalanceMinor))).toBeInTheDocument();
  });

  it('answers a wallet the caller cannot see as a refusal, not an error', () => {
    const { getByText } = render_({ wallet: { kind: 'FORBIDDEN' } });
    expect(getByText('دسترسی ندارید')).toBeInTheDocument();
  });

  it('renders an outage with its correlation id', () => {
    const { getByText } = render_({
      wallet: { kind: 'UNAVAILABLE', status: 503, correlationId: 'COR_9' },
    });
    expect(getByText(/COR_9/)).toBeInTheDocument();
  });
});

describe('the top-up section', () => {
  it('shows the simulation disclosure and the form when the provider read succeeds', () => {
    const { getByText, container } = render_();
    expect(getByText(providerNotice(true))).toBeInTheDocument();
    expect(container.querySelector('[name="amountMinor"]')).toBeInTheDocument();
  });

  it('words the disclosure in Persian from the provider state, never the service’s English sentence', () => {
    // The service still sends its English `notice`; the page does not render it.
    const english =
      'Simulated payment provider. No bank connection, no real funds, no custody of money.';
    const { container, queryByText } = render_({
      provider: {
        kind: 'OK',
        data: { ...PROVIDER, notice: english } as unknown as PaymentProviderDisclosure,
      },
    });
    expect(queryByText(english)).toBeNull();
    expect(container.textContent).not.toMatch(/Simulated|bank connection|custody/);
    expect(container.textContent).toContain(providerNotice(true));
  });

  it('withholds the form and both payment notices for a rejected disclosure', () => {
    const { container } = render_({
      provider: { kind: 'MALFORMED', correlationId: 'COR_2' },
    });
    expect(container.textContent).not.toContain(providerNotice(false));
    expect(container.textContent).not.toContain(providerNotice(true));
    expect(container.querySelector('[name="amountMinor"]')).toBeNull();
  });

  it('withholds the form rather than showing an amount field with no disclosure above it', () => {
    const { container, getByText } = render_({
      provider: { kind: 'UNAVAILABLE', status: 503, correlationId: 'COR_1' },
    });
    expect(container.querySelector('[name="amountMinor"]')).toBeNull();
    expect(getByText('افزایش موجودی اکنون در دسترس نیست')).toBeInTheDocument();
  });
});

describe('FU-217 the release result', () => {
  it.each(Object.keys(RELEASE_TEMPLATES) as ReleaseFeedbackKey[])(
    'shows %s in the top-up section',
    (releaseOutcome) => {
      const { getByRole } = render_({ releaseOutcome });
      expect(getByRole('alert')).toHaveTextContent(releaseMessage(releaseOutcome, 'wallet'));
    },
  );
});

describe('the whole screen: «حالت نمایشی» (Q-14)', () => {
  it('is drawn once, above the balances, while the provider is simulated', () => {
    const { getAllByText, queryByText } = render_();
    expect(getAllByText('حالت نمایشی')).toHaveLength(1);
    expect(queryByText('اطلاعات پرداخت موقتاً در دسترس نیست.')).toBeNull();
  });

  it.each([
    ['refused', { kind: 'FORBIDDEN' } as const],
    ['unavailable', { kind: 'UNAVAILABLE', status: 503, correlationId: 'COR_1' } as const],
    ['malformed', { kind: 'MALFORMED', correlationId: 'COR_2' } as const],
  ])(
    'says the provider is unknown when its read was %s — the history still shown, labelled',
    (_how, provider) => {
      // Even with the wallet itself unread: the history below is money too.
      const { getByText, queryByText } = render_({
        provider,
        wallet: { kind: 'UNAVAILABLE', status: 503, correlationId: 'COR_9' },
      });
      expect(getByText('اطلاعات پرداخت موقتاً در دسترس نیست.')).toBeInTheDocument();
      expect(queryByText('حالت نمایشی')).toBeNull();
      expect(getByText('تراکنش‌ها')).toBeInTheDocument();
    },
  );
});

describe('escrow holds', () => {
  it('lists a hold’s amount, status and reference', () => {
    const { getByText } = render_();
    expect(getByText('ORD_1')).toBeInTheDocument();
  });

  it('shows an empty history as empty, not as an error', () => {
    const { getByText } = render_({ holds: { kind: 'OK', data: { items: [] } } });
    expect(getByText('هیچ وجهی در وثیقه نیست')).toBeInTheDocument();
  });
});

function buyerSession(): WebSession {
  return {
    subject: 'USR_TEST',
    username: 'test',
    organizationId: BUYER,
    accessToken: actingAccessToken(BUYER, ['ORGANIZATION_ADMIN'], {
      org_ids: [BUYER, SUPPLIER],
      org_roles: [BUYER, SUPPLIER].map((id) => `${id}:ORGANIZATION_ADMIN`),
    }),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
}

describe('wallet hold order links', () => {
  const buyer = buyerSession();
  const wallet = { ...WALLET, id: 'WLT-A', organizationId: BUYER };
  const hold = {
    ...HOLDS.items[0]!,
    walletId: wallet.id,
    reference: ORDER_ID,
    amountMinor: COMPLETED_ORDER.totalAmountMinor,
  };
  const transaction = {
    ...TRANSACTIONS.items[0]!,
    id: 'TXN-1',
    organizationId: BUYER,
    counterpartyOrganizationId: SUPPLIER,
    businessLine: 'PARTS',
    sourceType: 'ORDER',
    sourceReference: ORDER_ID,
    grossAmountMinor: hold.amountMinor,
    netAmountMinor: '0',
    status: 'HELD',
    heldProven: true,
    settledAt: null,
  };
  const transactionHold = { ...hold, referenceType: 'TRANSACTION', reference: transaction.id };
  const extraHolds = Array.from({ length: 21 }, (_, index) => ({
    ...hold,
    id: `HLD_EXTRA_${index}`,
    reference: `ORD_${String(index).padStart(26, '0')}`,
  }));
  const orderPath = `/v1/orders/${ORDER_ID}`;
  const href = `/orders/${ORDER_ID}?${CONTEXT_PARAM}=${pageContext(buyer)}`;
  const linkName = 'مشاهدهٔ سفارش';

  function orderReads(): string[] {
    return jest
      .mocked(callGateway)
      .mock.calls.map(([{ path }]) => path)
      .filter((path) => path.startsWith('/v1/orders'));
  }

  async function open({
    holds = [hold],
    transactions = [],
    order = COMPLETED_ORDER,
    error,
    providerDown,
    ctx = pageContext(buyer),
  }: {
    holds?: HoldsPage['items'];
    transactions?: unknown[];
    order?: unknown;
    error?: number;
    providerDown?: boolean;
    ctx?: string;
  } = {}): Promise<ReturnType<typeof render>> {
    jest.mocked(currentSession).mockResolvedValue(buyer);
    jest.mocked(callGatewayWrite).mockClear();
    const gateway = jest
      .mocked(callGateway)
      .mockClear()
      .mockImplementation(async ({ path }) => {
        const correlationId = 'test-hold';
        switch (new URL(path, document.baseURI).pathname) {
          case '/v1/wallets/me':
            return { data: wallet, correlationId };
          case '/v1/wallets/WLT-A/holds':
            return { data: { items: holds }, correlationId };
          case '/v1/wallets/provider':
            if (providerDown) throw new GatewayRequestError(503, correlationId);
            return { data: PROVIDER, correlationId };
          case '/v1/transactions':
            return { data: { ...TRANSACTIONS, items: transactions }, correlationId };
          case '/v1/payment-intents':
            return { data: { items: [] }, correlationId };
          case orderPath:
            if (error) throw new GatewayRequestError(error, correlationId);
            return { data: order, correlationId };
          default:
            if (path.startsWith('/v1/orders/'))
              throw new GatewayRequestError(error ?? 503, correlationId);
            throw new Error('Unexpected wallet request');
        }
      });
    const page = await WalletPage({ searchParams: Promise.resolve({ ctx }) });
    for (const [{ method, credential }] of gateway.mock.calls) {
      expect(method ?? 'GET').toBe('GET');
      expect(credentialHeaders(credential)['x-organization-id']).toBe(BUYER);
    }
    expect(callGatewayWrite).not.toHaveBeenCalled();
    return render(<>{(page.props as { children: ReactNode }).children}</>);
  }

  it('links only the matching amount after one authorized read, without implying a payment', async () => {
    const view = await open({ holds: [hold, { ...hold, id: 'HLD_2', amountMinor: '146000001' }] });
    expect(orderReads()).toEqual([orderPath]);
    const table = view.getByRole('table', { name: 'فهرست وجوه در وثیقه' });
    const link = within(table).getByRole('link', { name: linkName });
    expect(link).toHaveAttribute('href', href);
    expect(link).toHaveAttribute('data-prefetch', 'false');
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(link.closest('tr')).toHaveTextContent(formatMoney(hold.amountMinor));
    expect(link.closest('tr')).toHaveTextContent('در وثیقه');
    expect(within(table).getAllByText(ORDER_ID)).toHaveLength(2);
    expect(table).not.toHaveTextContent('تسویه‌شده');
    expect(view.getByText('حالت نمایشی')).toBeVisible();
    expect(
      view.getByText(/به‌تنهایی ثبت در دفتر کل، پرداخت یا تسویهٔ سفارش را تأیید نمی‌کند/),
    ).toBeVisible();
    expect(view.container.innerHTML).not.toContain(SUPPLIER);
    expect(view.container.innerHTML).not.toContain(COMPLETED_ORDER.lines[0]!.productName);
  });

  it('never sends malformed or unrelated references to marketplace', async () => {
    const holds = [
      { ...hold, reference: 'ORD_1' },
      { ...hold, reference: ORDER_ID.toLowerCase() },
      { ...hold, reference: `${ORDER_ID}/../other?ctx=x` },
      { ...hold, referenceType: 'PAYMENT_INTENT' },
      { ...hold, referenceType: 'TRANSACTION' },
      transactionHold,
    ].map((item, index) => ({ ...item, id: `HLD_${index}` }));
    const view = await open({ holds, transactions: [{ ...transaction, sourceType: 'OTHER' }] });
    expect(orderReads()).toEqual([]);
    expect(view.queryByText(linkName)).toBeNull();
    expect(view.getByText('ORD_1')).toBeVisible();
  });

  it.each([
    ['foreign buyer', { buyerOrganizationId: STRANGER }],
    ['supplier view', { buyerOrganizationId: STRANGER, supplierOrganizationId: BUYER }],
    ['self order', { supplierOrganizationId: BUYER }],
    ['malformed supplier', { supplierOrganizationId: '' }],
    ['different order', { id: `${ORDER_ID.slice(0, -1)}B` }],
    ['inconsistent lines', { totalAmountMinor: '146000001' }],
    ['different currency', { currency: 'USD' }],
  ])('keeps the hold as plain text with %s', async (_reason, overrides) => {
    const view = await open({ order: { ...COMPLETED_ORDER, ...overrides } });
    expect(orderReads()).toEqual([orderPath]);
    expect(view.getByText(ORDER_ID)).toBeVisible();
    expect(view.queryByText(linkName)).toBeNull();
  });

  it.each([403, 404, 503])('preserves the hold without a link on HTTP %i', async (error) => {
    const view = await open({ error });
    expect(orderReads()).toEqual([orderPath]);
    expect(view.getByText(ORDER_ID)).toBeVisible();
    expect(view.queryByText(linkName)).toBeNull();
  });

  it('limits optional reads to one page without hiding later holds', async () => {
    const view = await open({ holds: extraHolds, error: 404 });
    expect(orderReads()).toHaveLength(20);
    expect(view.getByText(extraHolds.at(-1)!.reference)).toBeVisible();
    expect(view.queryByText(linkName)).toBeNull();
  });

  it('keeps a verified sibling and stops after the first unavailable batch', async () => {
    const view = await open({ holds: [hold, ...extraHolds] });
    expect(orderReads()).toHaveLength(4);
    expect(view.getByRole('link', { name: linkName })).toHaveAttribute('href', href);
    expect(view.getByText(extraHolds.at(-1)!.reference)).toBeVisible();
  });

  it.each([{ providerDown: true }, { ctx: pageContext({ ...buyer, organizationId: SUPPLIER }) }])(
    'does not probe orders without a valid disclosure and context (%#)',
    async (options) => {
      const view = await open(options);
      expect(orderReads()).toEqual([]);
      expect(view.queryByText(linkName)).toBeNull();
    },
  );

  it.each([
    { sourceReference: 'ORD_1' },
    { grossAmountMinor: '146000001' },
    { organizationId: SUPPLIER, counterpartyOrganizationId: BUYER },
  ])('does not probe orders for an unverified transaction row (%#)', async (changes) => {
    const view = await open({
      holds: [transactionHold],
      transactions: [{ ...transaction, ...changes }],
    });
    expect(orderReads()).toEqual([]);
    expect(view.queryByText(linkName)).toBeNull();
  });

  it.each([
    [transaction.id, SUPPLIER, true],
    ['TXN-2', SUPPLIER, false],
    [transaction.id, STRANGER, false],
  ] as const)(
    'checks the reciprocal transaction %s and supplier %s',
    async (economicTransactionId, supplierOrganizationId, matches) => {
      const view = await open({
        holds: [transactionHold],
        transactions: [transaction],
        order: { ...COMPLETED_ORDER, economicTransactionId, supplierOrganizationId },
      });
      expect(orderReads()).toEqual([orderPath]);
      const table = view.getByRole('table', { name: 'فهرست وجوه در وثیقه' });
      expect(table).toHaveTextContent(transaction.id);
      const link = within(table).queryByRole('link', { name: linkName });
      if (matches) expect(link).toHaveAttribute('href', href);
      else expect(link).toBeNull();
    },
  );
});

describe('wallet collection recovery after payment return', () => {
  const transactionsRetry = 'تلاش دوباره برای دریافت تراکنش‌ها';
  const holdsRetry = 'تلاش دوباره برای دریافت وجوه در وثیقه';

  function retryFields(button: HTMLElement, action = '/wallet'): Record<string, string> {
    const form = button.closest('form')!;
    expect(button).toHaveAttribute('type', 'submit');
    expect((button as HTMLButtonElement).form).toBe(form);
    expect(form).toHaveAttribute('method', 'get');
    expect(form).toHaveAttribute('action', action);
    expect(button).not.toHaveAttribute('formaction');
    expect(button).not.toHaveAttribute('formmethod');
    const fields = new FormData(form, button);
    return Object.fromEntries(Array.from(fields, ([name, value]) => [name, String(value)]));
  }

  describe('primary wallet read', () => {
    type Query = Record<string, string | string[] | undefined>;
    const buyer = buyerSession();
    const walletRetry = 'تلاش دوباره برای دریافت کیف پول';
    const providerRetry = 'تلاش دوباره برای دریافت اطلاعات روش پرداخت';
    const creditPosted = 'افزایش موجودی کیف پول بابت این پرداخت ثبت شد.';
    const createdAt = '2026-10-10T09:00:00.000Z';
    const payment = {
      id: 'PAY-A',
      walletId: 'WLT-A',
      organizationId: BUYER,
      amountMinor: '9007199254740993',
      currency: 'IRR',
      createdAt,
      capturedAt: createdAt,
      transactionId: 'TXN-A',
      creditJournal: 'POSTED',
      simulated: true,
      provider: 'mock',
      providerReference: 'private-reference',
      status: 'CAPTURED',
      refundedAt: null,
    };
    const selected = {
      ctx: pageContext(buyer),
      paymentId: payment.id,
      paymentCursor: 'PAY-OLD',
      status: 'SETTLED',
      transactionType: 'WALLET_TOP_UP',
      cursor: 'TXN-2',
    };
    const gateway = jest.mocked(callGateway);
    let walletFailure: number | 'malformed' | undefined;
    let providerFailure: number | 'malformed' | undefined;
    let transactionsDown: boolean;
    let failureReason: string | null;

    beforeEach(() => {
      jest.clearAllMocks();
      walletFailure = 503;
      providerFailure = undefined;
      transactionsDown = false;
      failureReason = null;
      gateway.mockImplementation(async ({ path, credential }) => {
        const { pathname } = new URL(path, document.baseURI);
        const organizationId = credentialHeaders(credential)['x-organization-id'];
        const correlationId = 'test-read';
        switch (pathname) {
          case '/v1/wallets/me':
            if (walletFailure === 'malformed') return { data: {}, correlationId };
            if (walletFailure) throw new GatewayRequestError(walletFailure, 'COR_WALLET');
            return { data: { ...WALLET, id: payment.walletId, organizationId }, correlationId };
          case '/v1/wallets/provider':
            if (providerFailure === 'malformed') return { data: {}, correlationId };
            if (providerFailure) throw new GatewayRequestError(providerFailure, 'COR_PROVIDER');
            return { data: PROVIDER, correlationId };
          case '/v1/transactions':
            if (transactionsDown) throw new GatewayRequestError(503, 'COR_TXNS');
            return { data: { ...TRANSACTIONS, items: [] }, correlationId };
          case '/v1/wallets/WLT-A/holds':
          case '/v1/payment-intents':
            return { data: { items: [] }, correlationId };
          case '/v1/payment-intents/PAY-A':
            return { data: { ...payment, failureReason }, correlationId };
          case '/v1/transactions/TXN-A':
            throw new GatewayRequestError(404, 'COR_POSTING');
          default:
            throw new Error('Unexpected wallet request');
        }
      });
    });

    afterEach(() => {
      expect(callGatewayWrite).not.toHaveBeenCalled();
      expect(submitTopUp).not.toHaveBeenCalled();
      expect(releaseUnresolvedTopUp).not.toHaveBeenCalled();
    });

    function scenario() {
      const view = render(<></>);
      async function open(query: Query, session = buyer): Promise<string[]> {
        gateway.mockClear();
        jest.mocked(currentSession).mockResolvedValue(session);
        const page = await WalletPage({ searchParams: Promise.resolve(query) });
        view.rerender(<>{(page.props as { children: ReactNode }).children}</>);
        expect(gateway).toHaveBeenCalled();
        return gateway.mock.calls.map(([{ method, credential, path }]) => {
          expect(method ?? 'GET').toBe('GET');
          expect(credentialHeaders(credential)['x-organization-id']).toBe(session.organizationId);
          return path;
        });
      }
      function retry(name = walletRetry): Record<string, string> {
        const button = view.getByRole('button', { name });
        expect(button.closest('#payment-history')).toHaveAttribute('dir', 'rtl');
        return retryFields(button, '/wallet#payment-history');
      }
      return { view, open, retry };
    }

    it.each([
      { mode: 'unresolved', reason: null, status: 408 },
      { mode: 'pendingRefund', reason: 'REFUND_UNKNOWN', status: 429 },
    ])(
      'rechecks $mode after repeated outages without crediting a gateway capture',
      async ({ mode, reason, status }) => {
        const { view, open, retry } = scenario();
        failureReason = reason;
        const selection = {
          ...selected,
          [mode]: 'true',
          ...(reason ? { paymentView: 'reversal' } : {}),
        };
        const down = await open({
          paymentView: ['reversal', 'reversal'],
          ...selection,
          paymentTrail: 'unverified-trail',
          callback: 'success',
          amountMinor: payment.amountMinor,
          providerReference: payment.providerReference,
          redirect: '/private',
        });
        expect(down.join(' ')).not.toMatch(/payment-intents|transactions\/TXN-A|holds/);
        expect(view.getByText('COR_WALLET')).toBeVisible();
        expect(view.getByText(/نتیجهٔ پرداخت یا بازپرداخت هنوز مشخص نیست/)).toBeVisible();
        expect(view.queryByRole('button', { name: /افزایش موجودی/ })).toBeNull();
        expect(view.container.innerHTML).not.toMatch(
          /private-reference|9007199254740993|unverified-trail/,
        );
        const first = retry();
        expect(first).toEqual({
          ...selection,
          walletRetry: expect.any(String),
          paymentRefresh: 'true',
        });
        walletFailure = status;
        expect((await open(first)).join(' ')).not.toContain('payment-intents');
        const second = retry();
        expect(second).toEqual({ ...selection, walletRetry: expect.any(String) });

        walletFailure = undefined;
        const reads = await open(second);
        expect(reads).toContain('/v1/payment-intents/PAY-A');
        expect(reads).toContain('/v1/transactions/TXN-A');
        const history = reads.find((path) => path.startsWith('/v1/payment-intents?'))!;
        expect(Object.fromEntries(new URL(history, document.baseURI).searchParams)).toEqual({
          limit: '11',
          [mode]: 'true',
          cursor: selected.paymentCursor,
        });
        expect(view.queryByRole('button', { name: walletRetry })).toBeNull();
        expect(view.getByText('ثبت مبلغ این پرداخت در کیف پول قابل تأیید نیست.')).toBeVisible();
        expect(view.queryByText(creditPosted)).toBeNull();
        expect(view.queryByText('سند برگشت این پرداخت در دفتر کل ثبت شد.')).toBeNull();
        expect(view.container.querySelector('#payment-reversal')).toBeNull();
        expect(view.container.innerHTML).not.toContain(payment.providerReference);
        if (reason) expect(view.getByText('نتیجهٔ بازپرداخت هنوز مشخص نیست')).toBeVisible();
      },
    );

    it('keeps a plain callback without carrying a rejected transaction position', async () => {
      const { view, open, retry } = scenario();
      const callback = { ctx: selected.ctx, paymentId: payment.id };
      await open({
        ...callback,
        cursor: selected.cursor,
        transactionTrail: 'unverified-trail',
        status: 'invalid',
        transactionType: ['WALLET_TOP_UP', 'WALLET_TOP_UP'],
      });
      const fields = retry();
      expect(fields).toEqual({
        ...callback,
        paymentRefresh: 'true',
        walletRetry: expect.any(String),
      });
      walletFailure = undefined;
      const reads = await open(fields);
      expect(reads).toContain('/v1/payment-intents/PAY-A');
      expect(reads.join(' ')).not.toMatch(/cursor=|transactionType=|status=/);
      expect(view.queryByText(creditPosted)).toBeNull();
    });

    it('expires the selection even when the same user and organization retry', async () => {
      const { view, open, retry } = scenario();
      await open(selected);
      const fields = retry();
      walletFailure = undefined;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60_000);
      try {
        const reads = await open(fields);
        expect(reads.join(' ')).not.toMatch(/PAY-|TXN-|transactionType|cursor=/);
        expect(view.getByRole('link', { name: 'کیف پول سازمان فعال' })).toBeVisible();
        expect(view.container.innerHTML).not.toMatch(/PAY-A|PAY-OLD|walletRetry/);
      } finally {
        clock.mockRestore();
      }
    });

    it('keeps the selection through a provider outage only for the same authority and fields', async () => {
      const { view, open, retry } = scenario();
      providerFailure = 503;
      failureReason = 'REFUND_UNKNOWN';
      await open({ ...selected, pendingRefund: 'true', paymentView: 'reversal' });
      const fields = retry();
      walletFailure = undefined;
      await open(fields);
      const followUp = retry(providerRetry);
      expect(followUp).toMatchObject({ ...selected, walletRetry: expect.any(String) });
      providerFailure = undefined;
      expect(await open(followUp)).toContain('/v1/payment-intents/PAY-A');
      expect(view.getByText('نتیجهٔ بازپرداخت هنوز مشخص نیست')).toBeVisible();
      expect(view.queryByText(creditPosted)).toBeNull();
      for (const [session, query] of [
        [{ ...buyer, organizationId: SUPPLIER }, fields],
        [{ ...buyer, subject: 'USR_OTHER' }, fields],
        [{ ...buyer, csrfToken: 'new-login' }, followUp],
        [
          {
            ...buyer,
            accessToken: actingAccessToken(BUYER, ['ORGANIZATION_ADMIN'], {
              rasta_uid: 'USR_OTHER',
            }),
          },
          fields,
        ],
        [
          { ...buyer, accessToken: actingAccessToken(BUYER, ['ORGANIZATION_ADMIN', 'OPERATOR']) },
          fields,
        ],
        [buyer, { ...fields, paymentId: 'PAY-B' }],
        [buyer, { ...fields, paymentCursor: 'PAY-OTHER' }],
        [buyer, { ...fields, walletRetry: [fields.walletRetry!, fields.walletRetry!] }],
      ] satisfies [WebSession, Query][]) {
        const reads = await open(query, session);
        expect(reads.join(' ')).not.toMatch(/PAY-|TXN-|pendingRefund|transactionType|cursor=/);
        expect(view.getByRole('link', { name: 'کیف پول سازمان فعال' })).toBeVisible();
        expect(view.container.innerHTML).not.toMatch(/PAY-A|PAY-OLD|paymentView|walletRetry/);
        expect(view.queryByRole('button', { name: /افزایش موجودی/ })).toBeNull();
      }
    });

    it('keeps both filtered pages and the verified payment trail on transaction retry', async () => {
      const { view, open } = scenario();
      walletFailure = undefined;
      transactionsDown = true;
      failureReason = 'REFUND_UNKNOWN';
      const position = paymentHistoryNavigation(
        buyer,
        { ...WALLET, id: payment.walletId, organizationId: BUYER },
        'pendingRefund',
        { cursor: 'PAY-NEW', nextCursor: selected.paymentCursor },
        undefined,
      ).next;
      expect(position?.paymentTrail).toBeDefined();
      const expected = { ...selected, pendingRefund: 'true', paymentTrail: position!.paymentTrail };
      await open({
        ...expected,
        paymentView: 'reversal',
        paymentRefresh: 'true',
        callback: 'success',
        amountMinor: payment.amountMinor,
        providerReference: payment.providerReference,
        release: 'stale',
      });
      expect(view.getByText('COR_TXNS')).toBeVisible();
      const fields = retryFields(view.getByRole('button', { name: transactionsRetry }));
      expect(fields).toEqual(expected);
      expect(await pageParams({ ...buyer, organizationId: SUPPLIER }, fields)).toEqual({});

      transactionsDown = false;
      const reads = await open(fields);
      const listParams = (path: string): Record<string, string> =>
        Object.fromEntries(
          new URL(
            reads.find((read) => read.startsWith(path + '?'))!,
            document.baseURI,
          ).searchParams,
        );
      expect(listParams('/v1/transactions')).toEqual({
        status: selected.status,
        transactionType: selected.transactionType,
        cursor: selected.cursor,
        limit: '20',
      });
      expect(listParams('/v1/payment-intents')).toEqual({
        pendingRefund: 'true',
        cursor: selected.paymentCursor,
        limit: '11',
      });
      expect(reads).toContain('/v1/payment-intents/PAY-A');
      expect(view.queryByRole('button', { name: transactionsRetry })).toBeNull();
      expect(view.getByText('نتیجهٔ بازپرداخت هنوز مشخص نیست')).toBeVisible();
      expect(view.queryByText(creditPosted)).toBeNull();
      const previous = new URL(
        view.getByRole('link', { name: 'صفحهٔ قبلی پرداخت‌ها' }).getAttribute('href')!,
        document.baseURI,
      );
      expect(Object.fromEntries(previous.searchParams)).toEqual({
        ctx: selected.ctx,
        status: selected.status,
        transactionType: selected.transactionType,
        cursor: selected.cursor,
        pendingRefund: 'true',
        paymentCursor: 'PAY-NEW',
      });
    });

    it('does not retry unscoped, ambiguous or invalid selections or permanent read failures', async () => {
      const { view, open } = scenario();
      for (const invalid of [
        { ctx: undefined },
        { ctx: pageContext({ ...buyer, organizationId: SUPPLIER }) },
        { paymentId: undefined },
        { paymentId: ' PAY-A' },
        { paymentId: ['PAY-A', 'PAY-B'] },
        { paymentTransactionId: 'TXN-A' },
        { refundSelection: 'PAY-A' },
        { refundCase: 'unverified' },
        { paymentCursor: ['PAY-OLD', 'PAY-OTHER'] },
        { paymentCursor: 'TXN-2' },
        { pendingRefund: 'true', unresolved: 'true' },
        { unresolved: ['true', 'false'] },
      ]) {
        await open({ ...selected, ...invalid });
        expect(view.queryByRole('button', { name: walletRetry })).toBeNull();
      }
      for (walletFailure of [400, 401, 403, 404, 'malformed'] as const) {
        await open(selected);
        expect(view.queryByRole('button', { name: walletRetry })).toBeNull();
      }
      walletFailure = 503;
      for (providerFailure of [403, 'malformed'] as const) {
        await open(selected);
        expect(view.queryByRole('button', { name: walletRetry })).toBeNull();
      }
    });
  });

  it('re-reads each list, keeps failures explicit and never replays a payment or release', async () => {
    const buyer = buyerSession();
    jest.mocked(currentSession).mockResolvedValue(buyer);
    const navigation = {
      ctx: pageContext(buyer),
      status: 'SETTLED',
      transactionType: 'WALLET_TOP_UP',
      cursor: 'TXN-2',
    };
    const posted = {
      ...TRANSACTIONS.items[0]!,
      id: 'TXN-1',
      organizationId: BUYER,
      counterpartyOrganizationId: null,
      transactionType: navigation.transactionType,
      businessLine: null,
      grossAmountMinor: '9007199254740993',
      netAmountMinor: '9007199254740993',
    };
    const wallet = { ...WALLET, id: 'WLT-A', organizationId: BUYER };
    const hold = { ...HOLDS.items[0]!, walletId: wallet.id };
    let transactionsDown = true;
    let holdsDown = true;
    const gateway = jest
      .mocked(callGateway)
      .mockImplementation(async ({ path, credential, method }) => {
        expect(method ?? 'GET').toBe('GET');
        expect(credentialHeaders(credential)['x-organization-id']).toBe(BUYER);
        const { pathname, searchParams } = new URL(path, document.baseURI);
        const correlationId = 'test-read';
        switch (pathname) {
          case '/v1/wallets/me':
            return { data: wallet, correlationId };
          case '/v1/wallets/provider':
            return { data: PROVIDER, correlationId };
          case '/v1/payment-intents':
            return { data: { items: [] }, correlationId };
          case '/v1/payment-intents/PAY-A':
            throw new GatewayRequestError(503, 'COR_PAYMENT');
          case '/v1/wallets/WLT-A/holds':
            if (holdsDown) throw new GatewayRequestError(503, 'COR_HOLDS');
            return { data: { items: [hold] }, correlationId };
          case '/v1/transactions':
            expect(Object.fromEntries(searchParams)).toEqual({
              status: navigation.status,
              transactionType: navigation.transactionType,
              cursor: navigation.cursor,
              limit: '20',
            });
            if (transactionsDown) throw new GatewayRequestError(503, 'COR_TXNS');
            return { data: { ...TRANSACTIONS, items: [posted] }, correlationId };
          default:
            throw new Error('Unexpected wallet request');
        }
      });
    const view = render(<></>);
    async function open(query: Record<string, string>): Promise<void> {
      gateway.mockClear();
      const page = await WalletPage({ searchParams: Promise.resolve(query) });
      view.rerender(<>{(page.props as { children: ReactNode }).children}</>);
      expect(gateway).toHaveBeenCalledTimes(query.paymentId ? 6 : 5);
      expect(view.getByRole('button', { name: /افزایش موجودی نمایشی/ })).toBeDisabled();
      expect(view.getByRole('checkbox', { name: /دوباره افزایش دهد/ })).toBeRequired();
    }
    async function retry(name: string): Promise<void> {
      const fields = retryFields(view.getByRole('button', { name }));
      expect(fields).toEqual(navigation);
      expect(await pageParams({ ...buyer, organizationId: SUPPLIER }, fields)).toEqual({});
      await open(fields);
    }

    await open({
      ...navigation,
      paymentId: 'PAY-A',
      callback: 'untrusted',
      paymentRefresh: 'true',
      release: 'stale',
    });
    expect(view.getByText('COR_PAYMENT')).toBeVisible();
    expect(view.getByRole('button', { name: holdsRetry })).toBeVisible();
    await retry(transactionsRetry);
    expect(view.queryByText('COR_PAYMENT')).toBeNull();
    expect(view.getByText('فهرست تراکنش‌ها در دسترس نیست')).toBeVisible();
    expect(view.getByText('فهرست وجوه در وثیقه در دسترس نیست')).toBeVisible();
    expect(view.getByText('COR_TXNS')).toBeVisible();
    expect(view.getByText('COR_HOLDS')).toBeVisible();
    expect(view.queryByText('هیچ وجهی در وثیقه نیست')).toBeNull();
    expect(view.queryByText('چیزی با این پالایش پیدا نشد')).toBeNull();
    expect(view.queryByRole('row')).toBeNull();

    transactionsDown = false;
    await retry(transactionsRetry);
    const row = view.getByRole('row', { name: /افزایش موجودی/ });
    expect(row).toHaveTextContent(formatMoney(posted.netAmountMinor));
    expect(row).toHaveTextContent('تسویه‌شده');
    const detail = new URL(
      view.getByRole('link', { name: 'افزایش موجودی' }).getAttribute('href')!,
      document.baseURI,
    );
    expect(detail.pathname).toBe('/transactions/TXN-1');
    expect(Object.fromEntries(detail.searchParams)).toEqual({ ...navigation, from: 'wallet' });
    expect(view.queryByRole('button', { name: transactionsRetry })).toBeNull();
    expect(view.getByText('COR_HOLDS')).toBeVisible();

    holdsDown = false;
    await retry(holdsRetry);
    const outstanding = view.getByRole('row', { name: /ORD_1/ });
    expect(outstanding).toHaveTextContent(formatMoney(hold.amountMinor));
    expect(outstanding).toHaveTextContent('در وثیقه');
    expect(view.getByRole('row', { name: /افزایش موجودی/ })).toBeVisible();
    expect(view.queryByRole('button', { name: holdsRetry })).toBeNull();
    expect(callGatewayWrite).not.toHaveBeenCalled();
    expect(submitTopUp).not.toHaveBeenCalled();
    expect(releaseUnresolvedTopUp).not.toHaveBeenCalled();
  });

  it('keeps active holds visible during a transaction outage', () => {
    const unavailable = { kind: 'UNAVAILABLE', status: 503, correlationId: 'COR_TXNS' } as const;
    const view = render_({ transactions: unavailable });
    expect(view.getByText('ORD_1')).toBeVisible();
    expect(view.getByRole('button', { name: transactionsRetry })).toBeVisible();
    expect(view.queryByRole('button', { name: holdsRetry })).toBeNull();
  });

  it('offers no retry for denied reads', () => {
    const denied = render_({ transactions: { kind: 'FORBIDDEN' }, holds: { kind: 'FORBIDDEN' } });
    expect(denied.queryByRole('button', { name: transactionsRetry })).toBeNull();
    expect(denied.queryByRole('button', { name: holdsRetry })).toBeNull();
  });

  it('discards invalid navigation independently of the failed collection', () => {
    const unavailable = { kind: 'UNAVAILABLE', status: 503, correlationId: 'COR_TEST' } as const;
    const view = render_({
      transactions: unavailable,
      holds: unavailable,
      query: { status: 'unknown', transactionType: 'unknown', cursor: 'TXN-2&callback=1' },
    });
    for (const name of [transactionsRetry, holdsRetry]) {
      expect(retryFields(view.getByRole('button', { name }))).toEqual({ ctx: TEST_CONTEXT });
    }
  });
});

describe('transaction history', () => {
  it('limits the Persian type filter to enabled history', () => {
    const { getByRole, queryByRole } = render_();
    expect(getByRole('option', { name: 'سفارش بازار' })).toBeVisible();
    expect(getByRole('option', { name: 'سفارش تدارکات' })).toBeVisible();
    expect(getByRole('option', { name: 'افزایش موجودی' })).toBeVisible();
    expect(queryByRole('option', { name: 'خدمت نگهداری' })).toBeNull();
  });

  it('withholds transaction links and pagination when a page fails validation', () => {
    const { container, queryByRole } = render_({
      transactions: { kind: 'MALFORMED', correlationId: 'COR_SCOPE' },
    });
    expect(container.textContent).toContain('COR_SCOPE');
    expect(container.querySelector('a[href^="/transactions/"]')).toBeNull();
    expect(queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();
  });

  it('keeps each transaction ID in one path segment and binds the link to the wallet', () => {
    const items = [...TRANSACTIONS.items, { ...TRANSACTIONS.items[0]!, id: 'TXN/2?ctx=other#x' }];
    const { getAllByRole } = render_({
      transactions: { kind: 'OK', data: { ...TRANSACTIONS, items } },
    });
    const links = getAllByRole('link').filter((link) =>
      link.getAttribute('href')?.startsWith('/transactions/'),
    );
    expect(links).toHaveLength(items.length);
    links.forEach((link, index) => {
      const url = new URL((link as HTMLAnchorElement).href);
      expect(url.pathname).toBe(`/transactions/${encodeURIComponent(items[index]!.id)}`);
      expect(url.searchParams.getAll(CONTEXT_PARAM)).toEqual([TEST_CONTEXT]);
      expect(url.hash).toBe('');
    });
  });

  it('opens the buyer’s transaction but rejects the same link after switching to its supplier', async () => {
    const buyer = buyerSession();
    const supplier = { ...buyer, organizationId: SUPPLIER };
    const row = {
      ...TRANSACTIONS.items[0]!,
      id: 'TXN_00000000000000000000000001',
      sourceType: 'ORDER',
      sourceReference: ORDER_ID,
    };
    const gateway = jest.mocked(callGateway).mockResolvedValue({
      correlationId: 'test-read',
      data: {
        ...row,
        organizationId: BUYER,
        counterpartyOrganizationId: SUPPLIER,
        businessLine: 'PARTS',
        commissionAmountMinor: '100000',
        disputedAt: null,
        disputeResolvedAt: null,
        disputeResolution: null,
        disputeId: null,
        resolvedDisputeId: null,
        createdAt: row.occurredAt,
        settlement: { id: 'STL_TEST', settledAt: row.settledAt },
      },
    });
    const view = render_({
      wallet: { kind: 'OK', data: { ...WALLET, organizationId: BUYER } },
      transactions: { kind: 'OK', data: { ...TRANSACTIONS, items: [row] } },
      query: {
        context: pageContext(buyer),
        status: 'SETTLED',
        transactionType: row.transactionType,
        cursor: 'TXN-2',
      },
    });
    const link = view.getByRole('link', { name: /سفارش بازار/ });
    const target = new URL(link.getAttribute('href')!, document.baseURI);
    async function follow(session: WebSession, url: URL): Promise<void> {
      jest.mocked(currentSession).mockResolvedValue(session);
      const page = await TransactionDetailPage({
        params: Promise.resolve({
          id: decodeURIComponent(url.pathname.slice('/transactions/'.length)),
        }),
        searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
      });
      view.rerender(<>{(page.props as { children: ReactNode }).children}</>);
    }

    target.searchParams.set('returnTo', 'https://example.invalid/');
    await follow(buyer, target);
    const back = (): HTMLElement =>
      view.getByRole('link', { name: /بازگشت به کیف پول و تراکنش‌ها/ });
    expect(back()).toHaveAttribute(
      'href',
      `/wallet?status=SETTLED&transactionType=MARKETPLACE_ORDER&cursor=TXN-2&ctx=${pageContext(buyer)}`,
    );
    expect(gateway).toHaveBeenCalledTimes(1);
    const [request] = gateway.mock.calls[0]!;
    expect(request.path).toBe(`/v1/transactions/${row.id}`);
    expect(credentialHeaders(request.credential)['x-organization-id']).toBe(BUYER);
    expect(view.getByText(row.id)).toBeVisible();
    expect(view.getByRole('link', { name: 'رفتن به صفحهٔ سفارش' })).toBeVisible();

    gateway.mockClear();
    await follow(supplier, target);
    expect(back()).toHaveAttribute('href', '/wallet');
    expect(gateway).not.toHaveBeenCalled();
    expect(view.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
    expect(view.container).not.toHaveTextContent(row.id);
    expect(view.queryByRole('link', { name: /رفتن به صفحهٔ سفارش/ })).toBeNull();
    expect(view.container.querySelector('form')).toBeNull();

    // The counterparty can read the same record under its own organization tag.
    const own = new URL(target);
    own.searchParams.set(CONTEXT_PARAM, pageContext(supplier));
    await follow(supplier, own);
    expect(view.getByText(row.id)).toBeVisible();
    expect(credentialHeaders(gateway.mock.calls[0]![0].credential)['x-organization-id']).toBe(
      SUPPLIER,
    );
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('shows each transaction’s type, amount and status', () => {
    // Scoped to the row: the filter form's own <option> repeats the same
    // label text, so an unscoped match is ambiguous.
    const { getByRole } = render_();
    const row = getByRole('row', { name: /سفارش بازار/ });
    expect(row).toHaveTextContent('تسویه‌شده');
  });

  // Demo run 2026-10-24, defect 13: a transaction tied to a held order showed
  // «۰ ریال». Zero net is right before settlement (ADR-028), so the zero stays;
  // the gross is shown beside it, labelled, and says nothing about holds.
  describe('a transaction that is not settled yet', () => {
    const HELD: TransactionPage = {
      items: [
        {
          ...TRANSACTIONS.items[0]!,
          id: 'TXN_HELD',
          status: 'HELD',
          grossAmountMinor: '5000000',
          netAmountMinor: '0',
          settledAt: null,
        },
      ],
      nextCursor: null,
      hasMore: false,
    };
    const heldRow = (page: TransactionPage = HELD) =>
      render_({ transactions: { kind: 'OK', data: page } }).getByRole('row', {
        name: /سفارش بازار/,
      });

    // #824 r1, F2: the row carries economic-service's proof to the one wording of a status.
    it.each([
      ['false', { heldProven: false }, /وثیقه اثبات‌نشده/],
      ['missing', {}, /وثیقه اثبات‌نشده/],
      ['true', { heldProven: true }, /در وثیقه/],
    ])('HELD with its proof %s reads as such', (proof, fields, wording) => {
      const row = heldRow({ ...HELD, items: [{ ...HELD.items[0]!, ...fields }] });
      expect(row).toHaveTextContent(wording);
      if (proof !== 'true') expect(row.textContent).not.toContain('در وثیقه');
    });

    it('keeps the net at zero and shows the gross, labelled as the gross', () => {
      const row = heldRow();
      expect(row).toHaveTextContent(`${formatMoney('0')}`);
      expect(row).toHaveTextContent(`مبلغ کل: ${formatMoney('5000000')}`);
    });

    it('never presents the gross as the net or as a verified hold', () => {
      const row = heldRow();
      expect(row.textContent).not.toMatch(/وثیقهٔ فعال|مبلغ خالص: /);
      // The only «وثیقه» in the row is the status badge's own word.
      expect(row.textContent?.match(/وثیقه/g)).toHaveLength(1);
    });

    it('explains the zero and refuses to read it as "nothing committed"', () => {
      const { getByText } = render_({ transactions: { kind: 'OK', data: HELD } });
      expect(getByText(/صفر به معنی «مبلغی در تعهد نیست» نیست/)).toBeInTheDocument();
    });

    it('shows a dash, never a made-up amount, when the API sent no gross', () => {
      const row = heldRow({
        ...HELD,
        items: [{ ...HELD.items[0]!, grossAmountMinor: null }],
      });
      expect(row).toHaveTextContent('مبلغ کل: —');
    });

    it('writes a gross beyond 2^53 exactly (a string, never a number)', () => {
      const row = heldRow({
        ...HELD,
        items: [{ ...HELD.items[0]!, grossAmountMinor: '9007199254740993123' }],
      });
      expect(row).toHaveTextContent(`مبلغ کل: ${formatMoney('9007199254740993123')}`);
    });
  });

  it('says something different when a filter matched nothing', () => {
    const empty = { kind: 'OK' as const, data: { items: [], nextCursor: null, hasMore: false } };

    const unfiltered = render_({ transactions: empty });
    expect(unfiltered.getByText('هیچ تراکنشی ثبت نشده')).toBeInTheDocument();

    const filtered = render_({
      transactions: empty,
      query: { context: TEST_CONTEXT, status: 'DISPUTED' },
    });
    expect(filtered.getByText('چیزی با این پالایش پیدا نشد')).toBeInTheDocument();
  });

  it('offers the next page only when there is one, carrying the filter', () => {
    const { queryByRole } = render_();
    expect(queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();

    const { getByRole } = render_({
      transactions: { kind: 'OK', data: { ...TRANSACTIONS, hasMore: true, nextCursor: 'TXN_1' } },
      transactionNavigation: {
        restarted: false,
        next: { cursor: 'TXN_1', transactionTrail: 'signed-trail' },
      },
      query: { context: TEST_CONTEXT, status: 'SETTLED' },
    });
    expect(getByRole('link', { name: 'صفحهٔ بعد' })).toHaveAttribute(
      'href',
      withContext(
        TEST_CONTEXT,
        '/wallet?status=SETTLED&cursor=TXN_1&transactionTrail=signed-trail#transactions',
      ),
    );
  });

  it('filters through the URL, with no javascript', () => {
    const { getByRole } = render_();
    const form = getByRole('form', { name: 'پالایش تراکنش‌ها' });
    expect(form).toHaveAttribute('method', 'get');
    expect(form).toHaveAttribute('action', '/wallet');
  });
});

describe('accessibility', () => {
  it('has no violations with the wallet and the top-up form both rendered', async () => {
    const { container } = render_();
    expect(await axe(container)).toHaveNoViolations();
  });
});

// prettier-ignore
it('F1: remounts for a server-held record and after its release', () => {
  const screen = (submissionId: string, held: boolean, providerOk = true) => <WalletScreen
    wallet={{ kind: 'OK', data: WALLET }} holds={{ kind: 'OK', data: HOLDS }}
    transactions={{ kind: 'OK', data: TRANSACTIONS }}
    provider={providerOk ? { kind: 'OK', data: PROVIDER } : { kind: 'UNAVAILABLE', status: 503, correlationId: 'down' }}
    query={{ context: TEST_CONTEXT }} csrfToken="csrf" submissionId={submissionId}
    topUpState={held ? { kind: 'HELD', submissionId, values: { amountMinor: '1000' }, releaseToken: 'signed-record' } : { kind: 'IDLE' }}
  />;
  const view = render(screen('held-key', false));
  view.rerender(screen('held-key', true));
  expect(view.getByRole('button', { name: /افزایش موجودی نمایشی/ })).toBeDisabled();
  expect(view.getByRole('checkbox', { name: /دوباره افزایش دهد/ })).toBeRequired();
  expect(view.container.querySelector('form form')).toBeNull();
  view.rerender(screen('held-key', true, false));
  expect(view.getByRole('checkbox', { name: /دوباره افزایش دهد/ })).toBeRequired();
  expect(view.container.querySelector('[name="amountMinor"]')).toBeNull();
  view.rerender(screen('fresh-key', false));
  expect(view.getByRole('button', { name: /افزایش موجودی نمایشی/ })).toBeEnabled();
});
