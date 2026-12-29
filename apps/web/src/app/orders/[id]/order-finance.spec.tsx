import { render, screen, within, type RenderResult } from '@testing-library/react';
import { redirect } from 'next/navigation';
import { Children, isValidElement, type ReactNode } from 'react';

import TransactionPage from '@/app/transactions/[id]/page';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import type { ShipmentSummary } from '@/server/inventory';
import { readOrderFinance } from '@/server/order-finance';
import { pageContext } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import {
  AUTHORIZED,
  BUYER,
  COMPLETED_ORDER,
  INSPECTED_SHIPMENT,
  LINE_A,
  STRANGER,
  SUPPLIER,
} from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';
import { OrderDetailScreen, ReturnCreditCoverage } from './OrderDetailScreen';
import OrderPage from './page';

jest.mock('next/headers', () => ({ headers: async () => ({ get: () => null }) }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/server/order-finance', () => {
  const actual =
    jest.requireActual<typeof import('@/server/order-finance')>('@/server/order-finance');
  return { ...actual, readOrderFinance: jest.fn(actual.readOrderFinance) };
});
jest.mock('@/server/province', () => ({
  ...jest.requireActual<typeof import('@/server/province')>('@/server/province'),
  provincePageEnabled: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_PUBLIC_ORIGIN: 'http://portal.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
    WEB_PROCUREMENT_DEMAND_ROLES: [],
    WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES: [],
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: [],
    WEB_PROCUREMENT_SUPPLIER_ROLES: [],
    WEB_PROJECT_ROLES: [],
    WEB_PROJECT_READER_ROLES: [],
    WEB_CONTRACT_READER_ROLES: [],
    WEB_INVENTORY_ROLES: ['ORGANIZATION_ADMIN'],
    WEB_INVENTORY_READER_ROLES: ['ORGANIZATION_ADMIN'],
  }),
}));

const order = {
  ...COMPLETED_ORDER,
  economicTransactionId: 'TXN_00000000000000000000000001',
  economicSettlementId: 'STL_00000000000000000000000001',
};
const at = '2026-10-01T08:00:00.000Z';
const transaction = {
  id: order.economicTransactionId,
  organizationId: BUYER,
  counterpartyOrganizationId: SUPPLIER,
  transactionType: 'MARKETPLACE_ORDER',
  businessLine: 'PARTS',
  status: 'REVERSED',
  grossAmountMinor: order.totalAmountMinor,
  commissionAmountMinor: '0',
  netAmountMinor: order.totalAmountMinor,
  currency: order.currency,
  occurredAt: at,
  sourceType: 'ORDER',
  sourceReference: order.id,
  disputedAt: null,
  disputeReason: 'private-reason',
  disputeResolvedAt: null,
  disputeResolution: null,
  disputeId: null,
  resolvedDisputeId: null,
  settledAt: at,
  failureReason: null,
  createdAt: at,
  settlement: { id: order.economicSettlementId, settledAt: at },
};
const settlement = {
  id: order.economicSettlementId,
  transactionId: transaction.id,
  journalId: 'JRN-1',
  payerOrganizationId: BUYER,
  payeeOrganizationId: SUPPLIER,
  currency: order.currency,
  grossAmountMinor: order.totalAmountMinor,
  commissionAmountMinor: '0',
  netAmountMinor: order.totalAmountMinor,
  settledAt: at,
};

const gateway = jest.mocked(callGateway);
const settlementPath = `/v1/settlements/${order.economicSettlementId}`;

function expectTransactionReads(organizationId: string): void {
  for (const path of [`/v1/transactions/${transaction.id}`, settlementPath]) {
    const reads = gateway.mock.calls.filter(([read]) => read.path === path);
    expect(reads.map(([read]) => read.method ?? 'GET')).toEqual(['GET']);
    expect(reads.map(([read]) => credentialHeaders(read.credential)['x-organization-id'])).toEqual([
      organizationId,
    ]);
  }
}

const heading = 'وضعیت تراکنش';
const unavailable = 'وضعیت تراکنش قابل تأیید نیست.';
const finance = () => screen.getByRole('region', { name: heading });
const coverageLabel = 'پوشش مبلغ تراکنش با اعتبار بازگشت کالا';
const transactionLink = 'مشاهدهٔ جزئیات تراکنش و راهنمای اعتراض';
const retryTransaction = 'بررسی دوبارهٔ تراکنش';

function sessionFor(organizationId: string, roles = ['ORGANIZATION_ADMIN']): WebSession {
  const accessToken = roles.includes('SYSTEM_ADMIN')
    ? actingAccessToken(organizationId, ['OPERATOR'], { realm_access: { roles } })
    : actingAccessToken(organizationId, roles);
  return {
    subject: 'USR_TEST',
    username: 'test',
    organizationId,
    accessToken,
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
}

async function visit({
  organizationId = BUYER,
  roles = ['ORGANIZATION_ADMIN'],
  enabled = true,
  simulated = true,
  verified = false,
  current = order,
  shipments = [],
  linked = {},
  record = {},
  evidence,
  query,
}: {
  query?: Record<string, string>;
  organizationId?: string;
  roles?: string[];
  enabled?: boolean;
  simulated?: boolean;
  verified?: boolean;
  current?: typeof COMPLETED_ORDER & {
    economicTransactionId: string;
    economicSettlementId: string | null;
  };
  shipments?: ShipmentSummary[];
  linked?: Record<string, unknown>;
  record?: Record<string, unknown> | GatewayRequestError;
  evidence?: typeof settlement | GatewayRequestError;
} = {}): Promise<RenderResult> {
  const session = sessionFor(organizationId, roles);
  jest.mocked(currentSession).mockResolvedValue(session);
  const context = pageContext(session);
  jest
    .mocked(provincePageEnabled)
    .mockImplementation((path) => path !== '/transactions' || enabled);
  let first = true;
  gateway.mockReset().mockImplementation(async ({ path }) => {
    const correlationId = 'test-read';
    if (path === `/v1/orders/${order.id}`) {
      const data = first ? current : { ...current, ...linked };
      first = false;
      return { data, correlationId };
    }
    if (path.startsWith('/v1/shipments?'))
      return { data: { items: shipments, hasMore: false, nextCursor: null }, correlationId };
    if (path.startsWith('/v1/returns?'))
      return { data: { items: [], nextCursor: null }, correlationId };
    if (path === '/v1/wallets/provider/disclosure') return { data: { simulated }, correlationId };
    if (path === `/v1/transactions/${transaction.id}`) {
      if (record instanceof GatewayRequestError) throw record;
      return { data: { ...transaction, ...record }, correlationId };
    }
    if (path === settlementPath && evidence) {
      if (evidence instanceof GatewayRequestError) throw evidence;
      return { data: evidence, correlationId };
    }
    throw new Error('unexpected gateway read');
  });
  const page = await OrderPage({
    params: Promise.resolve({ id: order.id }),
    searchParams: Promise.resolve(
      query ?? {
        [CONTEXT_PARAM]: context,
        transactionId: 'TXN_00000000000000000000000002',
      },
    ),
  });
  const { children } = page.props as { children: ReactNode };
  const view = render(<>{children}</>);
  const href = `/transactions/${transaction.id}?${CONTEXT_PARAM}=${context}`;
  if (verified) {
    expect(screen.queryByRole('link', { name: retryTransaction })).toBeNull();
    const link = within(finance()).getByRole('link', { name: transactionLink });
    expect(link).toHaveAttribute('href', href);
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  } else {
    expect(view.container.querySelector('a[href^="/transactions/"]')).toBeNull();
    const panel = screen.queryByRole('region', { name: heading });
    if (panel) {
      const retry = within(panel).getByRole('link', { name: retryTransaction });
      expect(within(panel).getAllByRole('link')).toEqual([retry]);
      expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
      if (!query)
        expect(retry).toHaveAttribute('href', `/orders/${order.id}?role=BUYER&ctx=${context}`);
    }
  }
  for (const contents of [JSON.stringify(children), view.container.innerHTML]) {
    expect(verified ? contents.replaceAll(href, '') : contents).not.toMatch(
      /TXN_|STL_|private-reason|private-status/,
    );
  }
  expect(view.container.querySelector('a[href*="/settlements"]')).toBeNull();
  const settlementReads = gateway.mock.calls
    .map(([read]) => read.path)
    .filter((path) => path.startsWith('/v1/settlements'));
  expect(settlementReads).toEqual(evidence ? [settlementPath] : []);
  for (const [{ credential, method }] of gateway.mock.calls) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${session.accessToken}`,
      'x-organization-id': organizationId,
    });
  }
  expect(callGatewayWrite).not.toHaveBeenCalled();
  return view;
}

it('keeps buyer tracking when the finance reader rejects and verifies fresh evidence on retry', async () => {
  const shipment: ShipmentSummary = {
    id: 'SHP_01J0000000000000000000000A',
    organizationId: SUPPLIER,
    consigneeOrganizationId: BUYER,
    originWarehouseId: 'WHS_PRIVATE',
    orderReference: order.id,
    legs: [],
    status: 'DELIVERED',
    createdAt: order.createdAt,
    dispatchedAt: order.fulfilledAt,
    deliveredAt: order.receiptConfirmedAt,
    version: 3,
  };
  jest.mocked(readOrderFinance).mockRejectedValueOnce(new Error('private-reason'));
  const failed = await visit({
    current: { ...order, status: 'SETTLING', completedAt: null, economicSettlementId: null },
    shipments: [shipment],
  });
  const summary = within(screen.getByRole('region', { name: 'وضعیت سفارش' }));
  expect(summary.getByText(order.id)).toBeVisible();
  expect(summary.getByText('در حال تسویه')).toBeVisible();
  expect(screen.queryByText('تکمیل‌شده')).toBeNull();
  expect(screen.queryByText('تسویه‌شده')).toBeNull();
  expect(screen.queryByText(/سفارش تکمیل شده است/)).toBeNull();
  expect(screen.getByText('تحویل‌شده')).toBeVisible();
  const tracking = screen.getByRole('link', { name: new RegExp(shipment.id) });
  expect(tracking).toHaveAttribute(
    'href',
    `/inventory/shipments/${shipment.id}?from=order&${CONTEXT_PARAM}=${pageContext(sessionFor(BUYER))}`,
  );
  expect(tracking).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(finance()).toHaveTextContent(unavailable);
  expect(finance()).not.toHaveTextContent(/[0-9۰-۹]|ریال|تومان/);
  expect(gateway.mock.calls.some(([r]) => r.path.startsWith('/v1/transactions'))).toBe(false);
  const retry = within(finance()).getByRole<HTMLAnchorElement>('link', { name: retryTransaction });
  const query = Object.fromEntries(new URL(retry.href).searchParams);
  failed.unmount();

  await visit({
    query,
    shipments: [shipment],
    verified: true,
    record: { status: 'SETTLED' },
    evidence: settlement,
  });
  expectTransactionReads(BUYER);
  expect(screen.getByText('تکمیل‌شده')).toBeVisible();
  expect(finance()).toHaveTextContent('تسویه‌شده');
  expect(finance()).not.toHaveTextContent(unavailable);
});

it('preserves the sign-in redirect before reading the order or finance', async () => {
  jest.mocked(currentSession).mockResolvedValueOnce(null);
  await expect(
    OrderPage({ params: Promise.resolve({ id: order.id }), searchParams: Promise.resolve({}) }),
  ).rejects.toMatchObject({
    digest: expect.stringContaining(`/login?returnTo=${encodeURIComponent(`/orders/${order.id}`)}`),
  });
  expect(gateway).not.toHaveBeenCalled();
  expect(readOrderFinance).not.toHaveBeenCalled();
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('propagates a sign-in redirect from the finance reader', async () => {
  jest.mocked(readOrderFinance).mockImplementationOnce(async () => redirect('/login'));
  await expect(visit()).rejects.toMatchObject({ digest: expect.stringContaining('/login') });
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('rechecks a failed transaction in the same queue and only links a matching read', async () => {
  const queue = {
    role: 'BUYER',
    status: 'COMPLETED',
    cursor: 'ORD_PREV',
    [CONTEXT_PARAM]: pageContext(sessionFor(BUYER)),
  };
  const failed = await visit({
    record: new GatewayRequestError(503, 'private-reason'),
    query: {
      ...queue,
      flash: 'private-reason',
      transactionId: 'TXN_OTHER',
      lookup: 'private-reason',
    },
  });
  const retry = within(finance()).getByRole<HTMLAnchorElement>('link', { name: retryTransaction });
  const url = new URL(retry.href);
  expect(retry).toHaveAttribute('href', `/orders/${order.id}?${new URLSearchParams(queue)}`);
  const query = Object.fromEntries(url.searchParams);
  failed.unmount();

  const stale = await visit({ organizationId: SUPPLIER, query });
  expect(gateway).not.toHaveBeenCalled();
  expect(stale.container).toHaveTextContent('این پیوند برای سازمان فعلی معتبر نیست');
  stale.unmount();

  const mismatch = await visit({ query, record: { sourceReference: 'another-order' } });
  expect(finance()).toHaveTextContent(unavailable);
  mismatch.unmount();
  await visit({ query, verified: true, evidence: settlement });
  expect(screen.getByRole('link', { name: 'بازگشت به فهرست سفارش‌ها' })).toHaveAttribute(
    'href',
    `/orders?${url.searchParams}`,
  );
});

it.each([
  ['PARTIALLY_REVERSED', 'برگشت‌خورده جزئی', 'بخشی از تراکنش'],
  ['REVERSED', 'برگشت‌خورده', 'به‌طور کامل'],
])(
  'keeps the completed order separate from %s without asserting a refund amount',
  async (status, label, explanation) => {
    await visit({ verified: true, evidence: settlement, record: { status } });
    expect(
      within(screen.getByRole('region', { name: 'وضعیت سفارش' })).getByText('تکمیل‌شده'),
    ).toBeVisible();
    expect(screen.getByText('حالت نمایشی')).toBeVisible();
    expect(within(finance()).getByText(label)).toBeVisible();
    expect(finance()).toHaveTextContent(explanation);
    expect(finance()).toHaveTextContent(
      'وضعیت تراکنش به‌تنهایی مبلغ اعتبار بازگشت کالا را مشخص نمی‌کند.',
    );
    expect(finance()).not.toHaveTextContent(/[0-9۰-۹]|ریال|تومان/);
    expect(within(finance()).getAllByRole('link')).toHaveLength(1);
    expect(finance().querySelector('button,form')).toBeNull();
    expect(gateway.mock.calls.map(([r]) => r.path)).toContain(`/v1/transactions/${transaction.id}`);
  },
);

async function followBuyerDisputeLink(
  organizationId: string,
): Promise<{ view: RenderResult; children: ReactNode }> {
  const view = await visit({
    verified: true,
    evidence: settlement,
    record: { status: 'PARTIALLY_REVERSED' },
  });
  const link = within(finance()).getByRole<HTMLAnchorElement>('link', { name: transactionLink });
  const target = new URL(link.href);
  gateway.mockClear();
  const page = await TransactionPage({
    params: Promise.resolve({ id: target.pathname.slice('/transactions/'.length) }),
    searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
  });
  const { children } = page.props as { children: ReactNode };
  view.rerender(<>{children}</>);
  expectTransactionReads(BUYER);
  expect(screen.getByText(transaction.id)).toBeVisible();
  expect(screen.getByText('برگشت‌خورده جزئی')).toBeVisible();
  const dispute = within(screen.getByRole('region', { name: 'اعتراض' }));
  const back = dispute.getByRole<HTMLAnchorElement>('link', { name: 'رفتن به صفحهٔ سفارش' });
  expect(view.container.querySelector('form')).toBeNull();
  expect(callGatewayWrite).not.toHaveBeenCalled();
  const orderUrl = new URL(back.href);
  expect(orderUrl.pathname).toBe(`/orders/${order.id}`);
  expect(orderUrl.searchParams.get(CONTEXT_PARAM)).toBe(pageContext(sessionFor(BUYER)));

  jest.mocked(currentSession).mockResolvedValue(sessionFor(organizationId));
  gateway.mockClear();
  const orderPage = await OrderPage({
    params: Promise.resolve({ id: orderUrl.pathname.slice('/orders/'.length) }),
    searchParams: Promise.resolve(Object.fromEntries(orderUrl.searchParams)),
  });
  const { children: orderChildren } = orderPage.props as { children: ReactNode };
  view.rerender(<>{orderChildren}</>);
  return { view, children: orderChildren };
}

it('lets the buyer follow a partial reversal back to its order and verified finance panel', async () => {
  await followBuyerDisputeLink(BUYER);
  expectTransactionReads(BUYER);
  expect(screen.getByText(order.id)).toBeVisible();
  expect(within(finance()).getByText('برگشت‌خورده جزئی')).toBeVisible();
  for (const [{ credential }] of gateway.mock.calls) {
    expect(credentialHeaders(credential)['x-organization-id']).toBe(BUYER);
  }
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('rejects the dispute link after switching to the supplier before any order, finance or return read', async () => {
  const { view, children } = await followBuyerDisputeLink(SUPPLIER);
  expect(gateway).not.toHaveBeenCalled();
  expect(callGatewayWrite).not.toHaveBeenCalled();
  expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
  expect(JSON.stringify(children)).not.toContain(order.id);
  expect(screen.queryByRole('region', { name: heading })).toBeNull();
  expect(view.container.querySelector('form')).toBeNull();
});

it('rejects the buyer link before reading after a switch to the authorized supplier', async () => {
  const view = await visit({ verified: true, evidence: settlement });
  const link = within(finance()).getByRole<HTMLAnchorElement>('link', { name: transactionLink });
  const target = new URL(link.href);
  const params = Promise.resolve({ id: target.pathname.slice('/transactions/'.length) });
  jest.mocked(currentSession).mockResolvedValue(sessionFor(SUPPLIER));
  gateway.mockClear();

  const stale = await TransactionPage({
    params,
    searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
  });
  expect(gateway).not.toHaveBeenCalled();
  const { children } = stale.props as { children: ReactNode };
  view.rerender(<>{children}</>);
  expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
  expect(screen.getByRole('link', { name: /بازگشت به کیف پول/ })).toHaveAttribute(
    'href',
    '/wallet',
  );
  expect(JSON.stringify(children)).not.toContain(transaction.id);
  expect(view.container.querySelector('form')).toBeNull();

  // The supplier is a party and can still use the bare link from its own wallet.
  const bare = await TransactionPage({ params, searchParams: Promise.resolve({}) });
  view.rerender(<>{(bare.props as { children: ReactNode }).children}</>);
  expectTransactionReads(SUPPLIER);
  expect(screen.getByText(transaction.id)).toBeVisible();
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('links to the existing order dispute form only when offered', async () => {
  await visit({
    verified: true,
    current: {
      ...order,
      status: 'AWAITING_RECEIPT_CONFIRMATION',
      completedAt: null,
      receiptConfirmedAt: null,
      economicSettlementId: null,
      availableActions: ['RAISE_DISPUTE'],
    },
    record: { status: 'HELD', settlement: null, settledAt: null },
  });
  const shortcut = within(finance()).getByRole('link', { name: 'رفتن به فرم ثبت اختلاف' });
  expect(shortcut).toHaveAttribute('href', '#command-RAISE_DISPUTE');
  expect(document.getElementById('command-RAISE_DISPUTE')?.closest('form')).toBeVisible();
});

it.each([true, false])(
  'keeps the resolution shortcut aligned with the money gate (simulated=%s)',
  async (simulated) => {
    await visit({
      roles: ['SYSTEM_ADMIN'],
      simulated,
      verified: true,
      current: {
        ...order,
        status: 'DISPUTED',
        completedAt: null,
        receiptConfirmedAt: null,
        economicSettlementId: null,
        openDisputeId: 'DSP_01JC0000000000000000000000',
        availableActions: ['RESOLVE_DISPUTE'],
      },
      record: { status: 'HELD', settlement: null, settledAt: null },
    });
    const shortcut = within(finance()).queryByRole('link', {
      name: 'رفتن به فرم رسیدگی به اختلاف',
    });
    const form = document.getElementById('command-RESOLVE_DISPUTE');
    if (simulated) {
      expect(shortcut).toHaveAttribute('href', '#command-RESOLVE_DISPUTE');
      expect(form?.closest('form')).toBeVisible();
    } else {
      expect(shortcut).toBeNull();
      expect(form).toBeNull();
    }
  },
);

it('also verifies a settled transaction on a legacy order with no business line', async () => {
  await visit({
    verified: true,
    evidence: settlement,
    record: { businessLine: null, status: 'SETTLED' },
  });
  expect(finance()).toHaveTextContent('تسویه‌شده');
  expect(finance()).not.toHaveTextContent('برگشت');
});

it('does not present an unproven hold as escrow before completion', async () => {
  await visit({
    verified: true,
    current: { ...order, status: 'CONFIRMED', completedAt: null, economicSettlementId: null },
    record: { status: 'HELD', settlement: null, settledAt: null, heldProven: false },
  });
  expect(finance()).toHaveTextContent('وثیقه اثبات‌نشده');
  expect(finance()).not.toHaveTextContent('در وثیقه');
});

it.each([403, 404, 503])(
  'keeps the order and disclosure available without exposing transaction error %i',
  async (status) => {
    await visit({ record: new GatewayRequestError(status, 'private-reason') });
    expect(finance()).toHaveTextContent(unavailable);
    expect(finance()).not.toHaveTextContent(String(status));
    expect(screen.getByText(order.id)).toBeVisible();
    expect(screen.getByText('حالت نمایشی')).toBeVisible();
  },
);

it.each([
  new GatewayRequestError(403, 'private-reason'),
  new GatewayRequestError(404, 'private-reason'),
  new GatewayRequestError(503, 'private-reason'),
  { ...settlement, id: 'STL_00000000000000000000000002' },
  { ...settlement, transactionId: 'TXN_00000000000000000000000002' },
  { ...settlement, payerOrganizationId: STRANGER },
  { ...settlement, payeeOrganizationId: STRANGER },
  { ...settlement, grossAmountMinor: '146000001', netAmountMinor: '146000001' },
])(
  'withholds finance links and amounts for unverified settlement evidence (%#)',
  async (evidence) => {
    await visit({ evidence });
    expect(finance()).toHaveTextContent(unavailable);
    expect(finance()).not.toHaveTextContent(/برگشت|تسویه‌شده|[0-9۰-۹]|ریال|تومان/);
    expect(screen.queryByLabelText(coverageLabel)).toBeNull();
  },
);

it.each([
  { id: 'TXN_00000000000000000000000002' },
  { transactionType: 'WALLET_TOP_UP' },
  { businessLine: 'PROCUREMENT' },
  { sourceType: 'OTHER' },
  { sourceReference: 'another-order' },
  { organizationId: STRANGER },
  { counterpartyOrganizationId: STRANGER },
  { organizationId: SUPPLIER, counterpartyOrganizationId: BUYER },
  { currency: 'USD' },
  { grossAmountMinor: '146000001', netAmountMinor: '146000001' },
  { settlement: { id: 'STL_OTHER', settledAt: at } },
  { settlement: null },
  { status: 'HELD' },
  { status: 'private-status' },
  { settledAt: null },
])('withholds inconsistent or unknown transaction %j even for a platform admin', async (record) => {
  await visit({ roles: ['SYSTEM_ADMIN'], record });
  expect(gateway.mock.calls.map(([r]) => r.path)).toContain(`/v1/transactions/${transaction.id}`);
  expect(finance()).toHaveTextContent(unavailable);
  expect(finance()).not.toHaveTextContent('برگشت');
});

it.each([
  { economicTransactionId: null },
  { economicSettlementId: null },
  { economicTransactionId: '../private' },
  { supplierOrganizationId: STRANGER },
  { buyerOrganizationId: STRANGER },
  { currency: 'USD' },
  { status: 'CANCELLED' },
  { id: 'another-order' },
])('does not follow a missing or stale reference %j', async (linked) => {
  await visit({ linked });
  expect(finance()).toHaveTextContent(unavailable);
  expect(gateway.mock.calls.some(([r]) => r.path.startsWith('/v1/transactions'))).toBe(false);
});

it.each([
  { enabled: false },
  { roles: ['PROCUREMENT_USER'] },
  { organizationId: SUPPLIER },
  { organizationId: STRANGER, roles: ['SYSTEM_ADMIN'] },
])('skips both finance reads and hides the panel for %j', async (options) => {
  await visit(options);
  expect(screen.queryByRole('heading', { name: heading })).toBeNull();
  expect(screen.queryByLabelText(coverageLabel)).toBeNull();
  const paths = gateway.mock.calls.map(([r]) => r.path);
  expect(paths.filter((path) => path.startsWith('/v1/orders/'))).toHaveLength(1);
  expect(
    paths.some((path) => /^\/v1\/(transactions|settlements|return-shipments)/.test(path)),
  ).toBe(false);
});

it('denies the order itself to an auditor even alongside the administrator role', async () => {
  await visit({ roles: ['ORGANIZATION_ADMIN', 'AUDITOR'] });
  expect(screen.getByText('دسترسی به سفارش‌ها در اختیار شما نیست.')).toBeVisible();
  expect(readOrderFinance).not.toHaveBeenCalled();
  expect(screen.queryByRole('region', { name: 'رهگیری محموله فیزیکی' })).toBeNull();
  expect(screen.queryByRole('heading', { name: heading })).toBeNull();
  expect(gateway.mock.calls.some(([r]) => /^\/v1\/(orders|transactions)/.test(r.path))).toBe(false);
});

describe('buyer reversal coverage', () => {
  const resolvedAt = '2026-10-12T08:00:00.000Z';
  const first = {
    ...AUTHORIZED,
    id: 'RET_' + 'A'.repeat(26),
    status: 'RESOLVED',
    resolvedAt,
    returnShipmentId: INSPECTED_SHIPMENT.id,
  };
  const second = {
    ...first,
    id: 'RET_' + 'B'.repeat(26),
    returnShipmentId: 'RSP_' + 'B'.repeat(26),
  };
  // Three units per return. Even one credit exceeds Number.MAX_SAFE_INTEGER.
  const half = '9000000000000003';
  const total = '18000000000000006';
  const halfRials = '۹٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۳ ریال';
  const current = {
    ...order,
    totalAmountMinor: total,
    lines: order.lines
      .filter((line) => line.id === LINE_A)
      .map((line) => ({
        ...line,
        quantity: 6,
        unitPriceMinor: '3000000000000001',
        lineTotalMinor: total,
      })),
  };
  const partial = 'بخشی از مبلغ اولیهٔ سفارش';
  const full = 'کل مبلغ اولیهٔ سفارش';
  const mismatch = 'هم‌خوان نیست';
  const unknown = 'اطلاعات کافی';
  const applied = { status: 'APPLIED', grossMinor: half };

  function expectAmounts(credited: string, outsideReturnCredits: string): void {
    const summary = screen.getByLabelText(coverageLabel);
    expect(summary.closest('[dir]')).toHaveAttribute('dir', 'rtl');
    for (const [label, amount] of [
      ['مجموع اعتبار بازگشت ثبت‌شده در کیف پول خریدار', credited],
      ['مبلغ ناخالص سفارش خارج از پوشش اعتبارهای بازگشت کالا', outsideReturnCredits],
    ] as const) {
      expect(within(summary).getByText(label).nextElementSibling?.textContent).toBe(amount);
    }
    expect(screen.getByText(/هیچ انتقال بانکی واقعی انجام نشده است/)).toBeVisible();
    expect(screen.getByText(/به معنی تعهد به بازپرداخت نیست/)).toBeVisible();
  }

  function expectWithheld(): void {
    expect(screen.queryByLabelText(coverageLabel)).toBeNull();
    expect(document.body).not.toHaveTextContent(/[0-9۰-۹]|ریال|تومان/);
  }

  function mockCoverageReads(
    status: string,
    snapshot: typeof current,
    last: Record<string, unknown> | GatewayRequestError,
    settlements = true,
  ): void {
    const grossAmountMinor = snapshot.totalAmountMinor;
    jest
      .mocked(provincePageEnabled)
      .mockImplementation((path) => path !== '/settlements' || settlements);
    gateway.mockReset().mockImplementation(async ({ path }) => {
      const correlationId = 'test-read';
      if (path === `/v1/orders/${order.id}`) return { data: snapshot, correlationId };
      if (path.startsWith('/v1/returns?'))
        return { data: { items: [first, second], nextCursor: null }, correlationId };
      if (path.startsWith('/v1/shipments?'))
        return { data: { items: [], nextCursor: null }, correlationId };
      if (path === '/v1/wallets/provider/disclosure')
        return { data: { simulated: true }, correlationId };
      if (path === `/v1/transactions/${transaction.id}`)
        return {
          data: { ...transaction, status, grossAmountMinor, netAmountMinor: grossAmountMinor },
          correlationId,
        };
      if (path === settlementPath)
        return {
          data: { ...settlement, grossAmountMinor, netAmountMinor: grossAmountMinor },
          correlationId,
        };
      for (const request of [first, second]) {
        if (path === `/v1/return-shipments?returnRequestId=${request.id}&limit=50`) {
          const shipment = {
            ...INSPECTED_SHIPMENT,
            id: request.returnShipmentId,
            returnRequestId: request.id,
            status: 'RESOLVED',
            resolvedAt,
            dispositions: [{ orderLineId: LINE_A, disposition: 'RESTOCK', quantity: 3 }],
          };
          return { data: { items: [shipment], nextCursor: null }, correlationId };
        }
        if (path === `/v1/settlements/${order.economicSettlementId}/returns/${request.id}`) {
          if (request === second && last instanceof GatewayRequestError) throw last;
          return {
            data: {
              orderId: order.id,
              returnRequestId: request.id,
              transactionId: transaction.id,
              settlementId: order.economicSettlementId,
              payerOrganizationId: BUYER,
              payeeOrganizationId: SUPPLIER,
              currency: 'IRR',
              simulated: true,
              grossAmountMinor,
              outcome: applied,
              ...(request === second ? last : {}),
            },
            correlationId,
          };
        }
      }
      throw new Error('unexpected gateway read');
    });
  }

  async function compare(
    status: string,
    {
      snapshot = current,
      items = [first, second],
      complete = true,
      settlements = true,
      last = {},
    }: {
      snapshot?: typeof current;
      items?: (typeof first)[];
      complete?: boolean;
      settlements?: boolean;
      last?: Record<string, unknown> | GatewayRequestError;
    } = {},
  ): Promise<string[]> {
    const session = sessionFor(BUYER);
    mockCoverageReads(status, snapshot, last, settlements);
    const verified = await readOrderFinance(session, snapshot);
    if (verified?.kind !== 'VERIFIED') throw new Error('expected verified transaction');
    const view = render(
      await ReturnCreditCoverage({ finance: verified, requests: { items, complete } }),
    );
    expect(view.container.querySelector('[dir="rtl"]')).toBeVisible();
    expect(view.container.textContent).not.toMatch(/[0-9]|تومان/);
    expect(view.container.innerHTML).not.toMatch(/private|ORG-|STL_|TXN_|RET_|RSP_/);
    expect(view.container.querySelector('a,button,form')).toBeNull();
    expectBuyerReads(session);
    return gateway.mock.calls.map(([r]) => r.path);
  }

  function expectBuyerReads(session: WebSession): void {
    expectTransactionReads(BUYER);
    for (const [{ credential, method }] of gateway.mock.calls) {
      expect(method ?? 'GET').toBe('GET');
      expect(credentialHeaders(credential)).toEqual({
        authorization: `Bearer ${session.accessToken}`,
        'x-organization-id': BUYER,
      });
    }
    expect(callGatewayWrite).not.toHaveBeenCalled();
  }

  const almostHalf = '9000000000000002';

  // Resolve only the async coverage component mounted by the page. The returns
  // panel independently reads the same credits and could mask a missing retry.
  function findProps<P>(tree: ReactNode, component: (props: P) => ReactNode): P | undefined {
    for (const child of Children.toArray(tree)) {
      if (!isValidElement<{ children?: ReactNode }>(child)) continue;
      if (child.type === component) return child.props as P;
      const nested = findProps(child.props.children, component);
      if (nested) return nested;
    }
    return undefined;
  }

  async function openCoverage(
    query: Record<string, string>,
    last: Record<string, unknown> | GatewayRequestError,
  ): Promise<RenderResult> {
    const session = sessionFor(BUYER);
    jest.mocked(currentSession).mockResolvedValue(session);
    mockCoverageReads('PARTIALLY_REVERSED', current, last);
    const page = await OrderPage({
      params: Promise.resolve({ id: current.id }),
      searchParams: Promise.resolve(query),
    });
    const detail = findProps(page, OrderDetailScreen);
    if (!detail) throw new Error('expected order detail');
    const props = findProps(OrderDetailScreen(detail), ReturnCreditCoverage);
    if (!props) throw new Error('expected buyer coverage');
    const view = render(await ReturnCreditCoverage(props));
    expectBuyerReads(session);
    expect(gateway.mock.calls.map(([read]) => read.path)).toEqual(
      expect.arrayContaining([
        `/v1/orders/${current.id}`,
        `/v1/transactions/${transaction.id}`,
        ...[first, second].map((request) => `${settlementPath}/returns/${request.id}`),
      ]),
    );
    return view;
  }

  it('rechecks unavailable credits by scoped GET and denies the same link after an organization switch', async () => {
    const queue = {
      role: 'BUYER',
      status: 'COMPLETED',
      cursor: 'ORD_PREV',
      [CONTEXT_PARAM]: pageContext(sessionFor(BUYER)),
    };
    const failed = await openCoverage(
      { ...queue, flash: 'private-reason', transactionId: 'TXN_OTHER', returnRequestId: first.id },
      new GatewayRequestError(503, 'private-reason'),
    );
    expectWithheld();
    expect(failed.container.innerHTML).not.toMatch(/private|TXN_|STL_|RET_/);
    const retry = screen.getByRole<HTMLAnchorElement>('link', {
      name: 'بررسی دوبارهٔ پوشش اعتبار بازگشت کالا',
    });
    expect(retry).toHaveAttribute('href', `/orders/${current.id}?${new URLSearchParams(queue)}`);
    expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
    const query = Object.fromEntries(new URL(retry.href).searchParams);
    failed.unmount();

    const foreign = await visit({ organizationId: STRANGER, roles: ['SYSTEM_ADMIN'], query });
    expect(foreign.container).toHaveTextContent('این پیوند برای سازمان فعلی معتبر نیست');
    expectWithheld();
    expect(gateway).not.toHaveBeenCalled();
    foreign.unmount();

    const recovered = await openCoverage(query, {
      outcome: { ...applied, grossMinor: almostHalf },
    });
    expectAmounts('۱۸٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۵ ریال', '۱ ریال');
    expect(recovered.container.querySelector('a,button,form')).toBeNull();
  });

  it.each([SUPPLIER, STRANGER])(
    'denies even platform readers outside the buyer organization (%#)',
    async (organizationId) => {
      gateway.mockReset();
      const session = sessionFor(organizationId, ['SYSTEM_ADMIN']);
      expect(await readOrderFinance(session, current)).toBeNull();
      expect(gateway).not.toHaveBeenCalled();
      expect(callGatewayWrite).not.toHaveBeenCalled();
    },
  );

  it('scopes the gross difference to return credits when a manual correction also applied', async () => {
    const gross = 1000n;
    const corrections = {
      RETURN_REQUEST: { status: 'APPLIED', grossMinor: '200' },
      MANUAL: { status: 'APPLIED', grossMinor: '300' },
    };
    // Both corrections determine transaction status. The per-return read exposes only one.
    const reversed =
      BigInt(corrections.RETURN_REQUEST.grossMinor) + BigInt(corrections.MANUAL.grossMinor);
    await compare(reversed === gross ? 'REVERSED' : 'PARTIALLY_REVERSED', {
      snapshot: {
        ...current,
        totalAmountMinor: gross.toString(),
        lines: current.lines.map((line) => ({
          ...line,
          quantity: 10,
          unitPriceMinor: '100',
          lineTotalMinor: gross.toString(),
        })),
      },
      items: [second],
      last: { outcome: corrections.RETURN_REQUEST },
    });
    expect(screen.queryByText(/برگشت‌نخورده/)).toBeNull();
    expectAmounts('۲۰۰ ریال', '۸۰۰ ریال');
    expect(screen.getByText(/سایر اصلاحات تراکنش در این محاسبه لحاظ نشده‌اند/)).toBeVisible();
    expect(document.body).not.toHaveTextContent(/۳۰۰ ریال|۵۰۰ ریال/);
  });

  it('sums two distinct applied credits and preserves the last rial outside their coverage', async () => {
    await compare('PARTIALLY_REVERSED', {
      last: { outcome: { ...applied, grossMinor: almostHalf } },
    });
    expect(screen.getByText(partial, { exact: false })).toBeVisible();
    expectAmounts('۱۸٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۵ ریال', '۱ ریال');
  });

  it('shows zero outside return credits on a verified full reversal even with a replay', async () => {
    const paths = await compare('REVERSED', { items: [first, second, { ...first }] });
    expect(paths.filter((path) => path.startsWith('/v1/settlements/'))).toEqual([
      settlementPath,
      `${settlementPath}/returns/${first.id}`,
      `${settlementPath}/returns/${second.id}`,
    ]);
    expect(screen.getByText(full, { exact: false })).toBeVisible();
    expectAmounts('۱۸٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۶ ریال', '۰ ریال');
  });

  it.each([
    ['REVERSED', almostHalf],
    ['PARTIALLY_REVERSED', half],
    ['SETTLED', half],
  ])('withholds amounts when %s conflicts with the sum (%s)', async (status, grossMinor) => {
    await compare(status, { last: { outcome: { ...applied, grossMinor } } });
    expect(screen.getByText(mismatch, { exact: false })).toBeVisible();
    expectWithheld();
  });

  it('counts an overlapping page once, even if counting twice would cover the whole order', async () => {
    const paths = await compare('PARTIALLY_REVERSED', { items: [first, { ...first }] });
    expect(paths.filter((path) => path.startsWith('/v1/settlements/'))).toEqual([
      settlementPath,
      `${settlementPath}/returns/${first.id}`,
    ]);
    expect(screen.getByText(partial, { exact: false })).toBeVisible();
    expectAmounts(halfRials, halfRials);
  });

  it.each(['PENDING', 'REJECTED', 'UNLINKED'])('excludes a verified %s outcome', async (status) => {
    await compare('PARTIALLY_REVERSED', { last: { outcome: { status } } });
    expect(screen.getByText(partial, { exact: false })).toBeVisible();
    expectAmounts(halfRials, halfRials);
  });

  it.each([
    new GatewayRequestError(404, 'private-reason'),
    { transactionId: 'TXN_OTHER' },
    { settlementId: 'STL_OTHER' },
    { payerOrganizationId: STRANGER },
    { payeeOrganizationId: STRANGER },
    { returnRequestId: first.id },
    { simulated: false },
    { currency: 'USD' },
    { outcome: { ...applied, grossMinor: '9000000000000004' } },
    { outcome: { ...applied, grossMinor: '1.5' } },
  ])('withholds both conclusions when the last credit cannot be verified (%#)', async (last) => {
    await compare('REVERSED', { last });
    expect(screen.getByText(unknown, { exact: false })).toBeVisible();
    expect(screen.queryByText(mismatch, { exact: false })).toBeNull();
    expectWithheld();
  });

  it.each([
    { complete: false },
    { items: [] },
    { settlements: false },
    { items: [first, { ...first, version: first.version + 1 }] },
    { items: [first, { ...second, returnShipmentId: first.returnShipmentId }] },
    { items: [first, { ...second, buyerOrganizationId: STRANGER }] },
    { items: [first, { ...second, supplierOrganizationId: STRANGER }] },
    { items: [first, second, { ...first, id: 'RET_OTHER', returnShipmentId: 'RSP_OTHER' }] },
  ])('rejects unusable lists or access before following any return (%#)', async (options) => {
    const paths = await compare('REVERSED', options);
    expect(paths).toEqual([
      `/v1/orders/${order.id}`,
      `/v1/transactions/${transaction.id}`,
      settlementPath,
    ]);
    expect(screen.getByText(unknown, { exact: false })).toBeVisible();
    expectWithheld();
  });
});
