import { render } from '@testing-library/react';
import { axe } from 'jest-axe';
import type { ReactNode } from 'react';

import { WalletScreen } from './WalletScreen';
import TransactionDetailPage from '@/app/transactions/[id]/page';
import { formatMoney } from '@/lib/format';
import { providerNotice } from '@/lib/wallet-fields';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import type {
  HoldsPage,
  PaymentProviderDisclosure,
  ReadResult,
  TransactionPage,
  Wallet,
} from '@/server/wallet';
import { TEST_CONTEXT } from '@/test/page-context';
import { BUYER, ORDER_ID, SUPPLIER } from '@/test/return-fixtures';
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
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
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
    const buyer: WebSession = {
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
      transactions: { kind: 'OK', data: { ...TRANSACTIONS, hasMore: true, nextCursor: 'CUR_2' } },
      query: { context: TEST_CONTEXT, status: 'SETTLED' },
    });
    expect(getByRole('link', { name: 'صفحهٔ بعد' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, '/wallet?status=SETTLED&cursor=CUR_2'),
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
