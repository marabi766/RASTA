import { render, screen } from '@testing-library/react';
import { redirect } from 'next/navigation';

import ReturnPage from '@/app/returns/[id]/page';
import TransactionPage from '@/app/transactions/[id]/page';
import { formatMoney } from '@/lib/format';
import { CONTEXT_PARAM, contextHref } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { moduleEnabled } from '@/server/province';
import { readRefundTransactionOrigin, settlementReturnPurpose } from '@/server/return-refund';
import { fetchReturn } from '@/server/returns';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { signPayload } from '@/server/signed-payload';
import type { Transaction } from '@/server/transactions';
import {
  AUTHORIZED,
  BUYER,
  COMPLETED_ORDER,
  INSPECTED_SHIPMENT,
  LINE_A,
  RETURN_ID,
  STRANGER,
  SUPPLIER,
  accessToken,
} from '@/test/return-fixtures';

import SettlementPage from './[id]/page';
import SettlementsPage from './page';

jest.mock('next/navigation', () => ({
  redirect: jest.fn(() => {
    throw new Error('NEXT_REDIRECT');
  }),
}));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/app/transactions/[id]/actions', () => ({ submitDisputeCommand: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/server/province', () => {
  const province = jest.requireActual<typeof import('@/server/province')>('@/server/province');
  return { ...province, moduleEnabled: jest.fn(province.moduleEnabled) };
});
jest.mock('@/server/returns', () => {
  const returns = jest.requireActual<typeof import('@/server/returns')>('@/server/returns');
  return { ...returns, fetchReturn: jest.fn(returns.fetchReturn) };
});
jest.mock('@/server/signed-payload', () => {
  const signed =
    jest.requireActual<typeof import('@/server/signed-payload')>('@/server/signed-payload');
  return { ...signed, signPayload: jest.fn(signed.signPayload) };
});
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
  }),
}));

function session(organizationId = BUYER, roles = ['ORGANIZATION_ADMIN']): WebSession {
  return {
    subject: 'user-1',
    username: 'operator',
    organizationId,
    accessToken: accessToken(organizationId, roles),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test',
    csrfToken: 'first-login',
    issuedAt: 1900000000,
  };
}

const settlement = {
  id: 'STL_' + 'B'.repeat(26),
  transactionId: 'TXN-1',
  journalId: 'JRN-1',
  payerOrganizationId: BUYER,
  payeeOrganizationId: SUPPLIER,
  currency: 'IRR',
  grossAmountMinor: COMPLETED_ORDER.totalAmountMinor,
  commissionAmountMinor: '0',
  netAmountMinor: COMPLETED_ORDER.totalAmountMinor,
  settledAt: '2026-10-03T09:00:00.000Z',
};
const order = {
  ...COMPLETED_ORDER,
  economicTransactionId: settlement.transactionId,
  economicSettlementId: settlement.id,
};
const transaction: Transaction = {
  id: settlement.transactionId,
  organizationId: BUYER,
  counterpartyOrganizationId: SUPPLIER,
  transactionType: 'MARKETPLACE_ORDER',
  businessLine: 'PARTS',
  status: 'SETTLED',
  grossAmountMinor: settlement.grossAmountMinor,
  commissionAmountMinor: settlement.commissionAmountMinor,
  netAmountMinor: settlement.netAmountMinor,
  currency: settlement.currency,
  occurredAt: '2026-10-01T08:00:00.000Z',
  createdAt: '2026-10-01T08:00:00.000Z',
  sourceType: 'ORDER',
  sourceReference: order.id,
  disputedAt: '2026-10-02T08:00:00.000Z',
  disputeReason: 'private-reason',
  disputeId: 'dispute-1',
  resolvedDisputeId: 'dispute-1',
  disputeResolvedAt: '2026-10-03T08:00:00.000Z',
  disputeResolution: 'private-decision',
  failureReason: null,
  settledAt: settlement.settledAt,
  settlement: { id: settlement.id, settledAt: settlement.settledAt },
};
const credited = { ...transaction, status: 'PARTIALLY_REVERSED' };
const differentSplit = {
  commissionAmountMinor: '1',
  netAmountMinor: (BigInt(settlement.netAmountMinor) - 1n).toString(),
};
const transactionPath = `/v1/transactions/${transaction.id}`;
const transactionLink = 'مشاهدهٔ تراکنش و وضعیت اعتراض';
const refundTransactionLink = 'مشاهدهٔ تراکنش بازپرداخت';
const returnLink = 'مشاهدهٔ درخواست بازگشت';
const otherReturnId = 'RET_' + 'C'.repeat(26);
const resolvedAt = '2026-10-12T08:00:00.000Z';
const request = {
  ...AUTHORIZED,
  status: 'RESOLVED',
  resolvedAt,
  returnShipmentId: INSPECTED_SHIPMENT.id,
};
const shipments = {
  items: [
    {
      ...INSPECTED_SHIPMENT,
      status: 'RESOLVED',
      resolvedAt,
      lines: INSPECTED_SHIPMENT.lines.map((line) => ({ ...line, receivedQuantity: 1 })),
      dispositions: [{ orderLineId: LINE_A, disposition: 'RESTOCK', quantity: 1 }],
    },
  ],
};
const reversal = {
  orderId: order.id,
  transactionId: settlement.transactionId,
  settlementId: settlement.id,
  returnRequestId: RETURN_ID,
  payerOrganizationId: BUYER,
  payeeOrganizationId: SUPPLIER,
  currency: 'IRR',
  grossAmountMinor: order.totalAmountMinor,
  simulated: true,
  outcome: { status: 'APPLIED', grossMinor: '8900000' },
};
const credit = formatMoney(reversal.outcome.grossMinor);
const path = `/v1/settlements/${settlement.id}`;
const listCursor = 'STL_' + 'A'.repeat(26);
const backToList = 'بازگشت به فهرست تسویه‌ها';
const listRetryName = 'تلاش دوباره برای خواندن فهرست تسویه‌ها';
const returnEvidencePaths = [
  `/v1/returns/${RETURN_ID}`,
  `/v1/orders/${order.id}`,
  `/v1/return-shipments?returnRequestId=${RETURN_ID}&limit=50`,
  `${path}/returns/${RETURN_ID}`,
];
const formName = 'پیگیری بازپرداخت کالا';

function expectNoReturnLink(): void {
  expect(document.querySelector('a[href^="/returns/"]')).toBeNull();
}

function respond(...rows: unknown[]): void {
  for (const data of rows)
    jest.mocked(callGateway).mockResolvedValueOnce({ data, correlationId: 'fixture' });
}

function expectBuyerReads(...paths: string[]): void {
  const calls = jest.mocked(callGateway).mock.calls;
  const buyer = session();
  expect(calls.map(([call]) => call.path)).toEqual(paths);
  for (const [{ method, credential }] of calls) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${buyer.accessToken}`,
      'x-organization-id': buyer.organizationId,
    });
  }
}

function page(
  query: Record<string, string | string[] | undefined> = {},
  id = settlement.id,
): Promise<React.JSX.Element> {
  return SettlementPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(query) });
}

async function submittedForm(origin: Record<string, string> = {}): Promise<Record<string, string>> {
  respond(settlement, transaction);
  const view = render(await page(origin));
  const form = screen.getByRole<HTMLFormElement>('form', { name: formName });
  expectNoReturnLink();
  expect(form).toHaveAttribute('method', 'get');
  expect(form).toHaveAttribute('action', `/settlements/${settlement.id}`);
  const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'شناسهٔ درخواست بازگشت' });
  field.value = RETURN_ID;
  expect(field).toBeValid();
  const query: Record<string, string> = {};
  new FormData(form).forEach((value, key) => {
    query[key] = String(value);
  });
  expect(query.returnId).toBe(RETURN_ID);
  expect(Object.values(query)).not.toContain(session().csrfToken);
  expect(jest.mocked(callGateway).mock.calls.map(([call]) => call.path)).toEqual([
    path,
    transactionPath,
  ]);
  view.unmount();
  jest.mocked(callGateway).mockClear();
  return query;
}

beforeEach(() => {
  jest.mocked(currentSession).mockResolvedValue(session());
  jest.mocked(callGateway).mockReset();
});

afterEach(() => {
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

const settlementRetryName = 'تلاش دوباره برای خواندن تسویه';

function orderLookup(): Record<string, string> {
  return {
    [CONTEXT_PARAM]: pageContext(session()),
    returnId: RETURN_ID,
    lookup: signPayload(
      session(),
      settlementReturnPurpose(settlement.id),
      { returnId: RETURN_ID },
      3600,
    ),
  };
}

async function unavailableSettlement(
  query: Record<string, string | string[] | undefined> = {},
  backHref = '/settlements',
): Promise<Record<string, string>> {
  jest.mocked(signPayload).mockClear();
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(503, 'C-503'));
  const view = render(await page(query));
  expectBuyerReads(path);
  expect(signPayload).not.toHaveBeenCalled();
  expect(document.body).toHaveTextContent('C-503');
  expect(document.body).not.toHaveTextContent(formatMoney(settlement.netAmountMinor));
  expect(screen.queryByText(credit)).toBeNull();
  expect(screen.queryByRole('form', { name: formName })).toBeNull();
  expect(screen.queryByRole('link', { name: transactionLink })).toBeNull();
  expectNoReturnLink();
  const back = screen.getByRole('link', { name: backToList });
  expect(back).toHaveAttribute('href', backHref);
  expect(back).toHaveAttribute('referrerpolicy', 'no-referrer');
  const retry = screen.getByRole<HTMLAnchorElement>('link', { name: settlementRetryName });
  expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
  const url = new URL(retry.href);
  expect(url.origin).toBe(window.location.origin);
  expect(url.pathname).toBe(`/settlements/${settlement.id}`);
  view.unmount();
  return Object.fromEntries(url.searchParams);
}

it.each(['manual', 'order'])(
  'recovers the verified %s return lookup after a settlement 503 using only authenticated reads',
  async (source) => {
    const ctx = pageContext(session());
    const origin = { ctx, from: 'settlements', view: 'PAID', cursor: listCursor };
    const query = source === 'manual' ? await submittedForm(origin) : orderLookup();
    if (source === 'manual') expect(query).toMatchObject(origin);
    const backHref =
      source === 'manual'
        ? `/settlements?view=PAID&cursor=${listCursor}&ctx=${ctx}`
        : '/settlements';
    const retry = await unavailableSettlement(
      {
        ...query,
        returnTo: '/payments',
        flash: 'private',
      },
      backHref,
    );
    expect(retry).toEqual(query);
    respond(settlement, credited, request, order, shipments, reversal);
    render(await page(retry));
    expect(screen.getByText(settlement.journalId)).toBeVisible();
    expect(screen.getByText(credit)).toBeVisible();
    expect(screen.getByText(/هیچ انتقال بانکی واقعی انجام نشده است/)).toBeVisible();
    expect(screen.getByRole('link', { name: backToList })).toHaveAttribute('href', backHref);
    expect(screen.getByRole('link', { name: returnLink })).toHaveAttribute(
      'href',
      `/returns/${RETURN_ID}?from=settlement&ctx=${ctx}`,
    );
    expect(screen.getByRole('link', { name: transactionLink })).toHaveAttribute(
      'href',
      `/transactions/${transaction.id}?from=settlement&ctx=${ctx}`,
    );
    expect(screen.queryByRole('link', { name: settlementRetryName })).toBeNull();
    expectBuyerReads(path, path, transactionPath, ...returnEvidencePaths);
  },
);

it('retains the page on a plain detail retry and checks the reader role again', async () => {
  const ctx = pageContext(session());
  const origin = { ctx, from: 'settlements', view: 'PAID', cursor: listCursor };
  const backHref = `/settlements?view=PAID&cursor=${listCursor}&ctx=${ctx}`;
  const retry = await unavailableSettlement({ ...origin, returnTo: '/payments' }, backHref);
  expect(retry).toEqual(origin);
  jest.mocked(currentSession).mockResolvedValue(session(BUYER, ['PROCUREMENT_USER']));
  render(await page(retry));
  expect(screen.getByText('این تسویه در اختیار شما نیست.')).toBeVisible();
  expect(screen.getByRole('link', { name: backToList })).toHaveAttribute('href', backHref);
  expect(screen.queryByRole('link', { name: settlementRetryName })).toBeNull();
  expect(document.body).not.toHaveTextContent(formatMoney(settlement.netAmountMinor));
  expectBuyerReads(path);
});

it.each([
  { from: undefined },
  { from: 'transaction' },
  { from: ['settlements', 'settlements'] },
  { view: undefined },
  { view: 'SETTLED' },
  { view: ['PAID', 'RECEIVED'] },
  { cursor: [listCursor, listCursor] },
  { cursor: 'https://other.invalid/private' },
  { cursor: `${listCursor}&flash=private` },
  { ctx: undefined },
])('discards invalid settlement list context %# on back and retry', async (invalid) => {
  const ctx = pageContext(session());
  const retry = await unavailableSettlement({
    ctx,
    from: 'settlements',
    view: 'PAID',
    cursor: listCursor,
    ...invalid,
  });
  expect(retry).toEqual({ ctx });
});

it.each([{ returnId: 'private-input' }, { returnId: [RETURN_ID, RETURN_ID] }])(
  'drops a malformed or repeated manual return ID and its stamp from the retry URL',
  async (invalid) => {
    const retry = await unavailableSettlement({ ...(await submittedForm()), ...invalid });
    expect(retry).toEqual({ [CONTEXT_PARAM]: pageContext(session()) });
  },
);

it('rejects tampered return selection, signature or organization on retry before any more reads', async () => {
  const retry = await unavailableSettlement(orderLookup());
  const changes: Record<string, string | string[]>[] = [
    { returnId: otherReturnId },
    { lookup: 'invalid' },
    { [CONTEXT_PARAM]: 'invalid' },
    { [CONTEXT_PARAM]: [pageContext(session()), pageContext(session())] },
    { [CONTEXT_PARAM]: pageContext(session(SUPPLIER)) },
  ];
  for (const change of changes) {
    await expect(page({ ...retry, ...change })).rejects.toThrow('NEXT_REDIRECT');
    expect(redirect).toHaveBeenLastCalledWith('/settlements');
  }
  expectBuyerReads(path);
});

it('omits the return lookup from the retry when parts is disabled', async () => {
  await jest.mocked(moduleEnabled).withImplementation(
    (name) => name === 'procurement' || name === 'rfq',
    async () => {
      const retry = await unavailableSettlement(orderLookup());
      expect(retry).toEqual({ [CONTEXT_PARAM]: pageContext(session()) });
    },
  );
});

it('binds even a bare settlement retry to the original organization', async () => {
  const retry = await unavailableSettlement();
  expect(retry).toEqual({ [CONTEXT_PARAM]: pageContext(session()) });
  jest.mocked(currentSession).mockResolvedValue(session(SUPPLIER));
  await expect(page(retry)).rejects.toThrow('NEXT_REDIRECT');
  expect(redirect).toHaveBeenCalledWith('/settlements');
  expectBuyerReads(path);
});

it('rechecks the settlement role before retrying a signed return lookup', async () => {
  const retry = await unavailableSettlement(orderLookup());
  jest.mocked(currentSession).mockResolvedValue(session(BUYER, ['PROCUREMENT_USER']));
  render(await page(retry));
  expect(screen.getByText('این تسویه در اختیار شما نیست.')).toBeVisible();
  expect(screen.queryByRole('link', { name: settlementRetryName })).toBeNull();
  expectNoReturnLink();
  expectBuyerReads(path);
});

it('does not replay the signed lookup after a new login to the same organization', async () => {
  const retry = await unavailableSettlement(orderLookup());
  jest.mocked(currentSession).mockResolvedValue({ ...session(), csrfToken: 'next-login' });
  await expect(page(retry)).rejects.toThrow('NEXT_REDIRECT');
  expect(redirect).toHaveBeenCalledWith('/settlements');
  expectBuyerReads(path);
});

it('withholds a foreign settlement on retry without reading transaction or refund evidence', async () => {
  const retry = await unavailableSettlement(orderLookup());
  respond({ ...settlement, payerOrganizationId: STRANGER });
  render(await page(retry));
  expect(screen.getByText(/این تسویه خوانده نشد/)).toBeVisible();
  expect(screen.queryByRole('link', { name: settlementRetryName })).toBeNull();
  expect(document.body).not.toHaveTextContent(STRANGER);
  expect(document.body).not.toHaveTextContent(formatMoney(settlement.netAmountMinor));
  expectNoReturnLink();
  expectBuyerReads(path, path);
});

async function openTransaction(
  query: Record<string, string> = {},
): Promise<ReturnType<typeof render>> {
  return render(
    await TransactionPage({
      params: Promise.resolve({ id: transaction.id }),
      searchParams: Promise.resolve(query),
    }),
  );
}

const retryName = 'تلاش دوباره برای خواندن تراکنش';

async function unavailableTransaction(
  query: Record<string, string> = {},
): Promise<Record<string, string>> {
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(503, 'C-503'));
  const view = await openTransaction(query);
  expect(document.body).toHaveTextContent('C-503');
  expect(document.body).not.toHaveTextContent(formatMoney(transaction.netAmountMinor));
  expect(document.body).not.toHaveTextContent(settlement.id);
  const retry = screen.getByRole<HTMLAnchorElement>('link', { name: retryName });
  expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
  const url = new URL(retry.href);
  expect(url.origin).toBe(window.location.origin);
  expect(url.pathname).toBe(`/transactions/${transaction.id}`);
  view.unmount();
  return Object.fromEntries(url.searchParams);
}

it('re-reads the same posted transaction and verifies its settlement after a 503', async () => {
  const ctx = pageContext(session());
  const wallet = { ctx, from: 'wallet', status: 'SETTLED', cursor: 'TXN-2' };
  const retry = await unavailableTransaction({
    ...wallet,
    transactionType: 'INVALID',
    flash: 'expired',
    returnTo: '/other',
  });
  expect(retry).toEqual(wallet);
  respond(transaction, settlement);
  await openTransaction(retry);
  expect(screen.getByText(transaction.id)).toBeVisible();
  expect(screen.getByText('تسویه‌شده')).toBeVisible();
  expect(document.body).toHaveTextContent(formatMoney(transaction.netAmountMinor));
  expect(screen.getByText('زمان تسویه')).toBeVisible();
  expect(screen.getByRole('link', { name: /مشاهدهٔ سند تسویه/ })).toHaveAttribute(
    'href',
    `/settlements/${settlement.id}?from=transaction&ctx=${ctx}`,
  );
  expect(screen.queryByRole('link', { name: retryName })).toBeNull();
  const reads = jest
    .mocked(callGateway)
    .mock.calls.map(([call]) => [
      call.method ?? 'GET',
      call.path,
      credentialHeaders(call.credential)['x-organization-id'],
    ]);
  expect(reads).toEqual([
    ['GET', transactionPath, BUYER],
    ['GET', transactionPath, BUYER],
    ['GET', path, BUYER],
  ]);
});

it('rejects a retry from a bare detail page after switching to the counterparty', async () => {
  const retry = await unavailableTransaction();
  expect(retry).toEqual({ from: 'transaction', [CONTEXT_PARAM]: pageContext(session()) });
  jest.mocked(currentSession).mockResolvedValue(session(SUPPLIER));
  await openTransaction(retry);
  expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
  expect(screen.queryByRole('link', { name: retryName })).toBeNull();
  expect(callGateway).toHaveBeenCalledTimes(1);
});

it('rechecks financial read authority before retrying in the same organization', async () => {
  const retry = await unavailableTransaction();
  jest.mocked(currentSession).mockResolvedValue(session(BUYER, ['OPERATOR']));
  await openTransaction(retry);
  expect(screen.getByText('این تراکنش در اختیار شما نیست.')).toBeVisible();
  expect(screen.queryByRole('link', { name: retryName })).toBeNull();
  expect(callGateway).toHaveBeenCalledTimes(1);
});

it('hides a foreign transaction returned on retry without reading its settlement', async () => {
  const retry = await unavailableTransaction();
  respond({ ...transaction, organizationId: STRANGER });
  await openTransaction(retry);
  expect(screen.getByText('تراکنشی یافت نشد')).toBeVisible();
  expect(screen.queryByRole('link', { name: retryName })).toBeNull();
  expect(document.body).not.toHaveTextContent(formatMoney(transaction.netAmountMinor));
  expect(document.body).not.toHaveTextContent(STRANGER);
  expect(document.body).not.toHaveTextContent(settlement.id);
  expect(callGateway).toHaveBeenCalledTimes(2);
});

function expectUnverified(): void {
  expect(screen.getByText(/سند تسویه قابل تأیید نیست/)).toBeVisible();
  expect(document.querySelector('a[href^="/settlements/"]')).toBeNull();
  expect(document.body).not.toHaveTextContent(settlement.id);
  expect(document.body).not.toHaveTextContent(settlement.journalId);
  expect(document.body).not.toHaveTextContent(STRANGER);
}

it.each([
  ['missing reference', { settlement: null }],
  ['missing payee', { counterpartyOrganizationId: null }],
  ['inconsistent time', { settlement: { id: settlement.id, settledAt: resolvedAt } }],
] as const)('offers recovery without a settlement read for %s', async (_, patch) => {
  respond({ ...transaction, ...patch });
  await openTransaction();
  expectUnverified();
  expect(callGateway).toHaveBeenCalledTimes(1);
});

it('ignores a posting hint while settlement is pending', async () => {
  respond({ ...transaction, status: 'PENDING_SETTLEMENT', netAmountMinor: '0' });
  await openTransaction();
  expect(screen.getByText('در انتظار تسویه')).toBeVisible();
  expect(screen.queryByText('زمان تسویه')).toBeNull();
  expect(screen.queryByText(/سند تسویه/)).toBeNull();
  expect(document.body).not.toHaveTextContent(settlement.id);
  expect(callGateway).toHaveBeenCalledTimes(1);
});

it.each([
  ['another organization', { payerOrganizationId: STRANGER }],
  ['another payee', { payeeOrganizationId: STRANGER }],
  ['swapped parties', { payerOrganizationId: SUPPLIER, payeeOrganizationId: BUYER }],
  ['another transaction', { transactionId: 'TXN-2' }],
  ['another settlement', { id: 'STL_' + 'C'.repeat(26) }],
  ['another instant', { settledAt: resolvedAt }],
  ['another currency', { currency: 'USD' }],
  ['different split', differentSplit],
] as const)('withholds settlement evidence for %s', async (_, patch) => {
  respond(transaction, { ...settlement, ...patch });
  await openTransaction();
  expectUnverified();
  expect(jest.mocked(callGateway).mock.calls.map(([call]) => call.path)).toEqual([
    transactionPath,
    path,
  ]);
});

it('distinguishes a one-rial difference above Number.MAX_SAFE_INTEGER', async () => {
  const amount = '9007199254740993';
  const other = '9007199254740992';
  respond(
    { ...transaction, grossAmountMinor: amount, netAmountMinor: amount },
    { ...settlement, grossAmountMinor: other, netAmountMinor: other },
  );
  await openTransaction();
  expectUnverified();
  expect(document.body).toHaveTextContent(formatMoney(amount));
});

it.each([403, 404, 503])(
  'keeps the transaction readable on settlement error %i',
  async (status) => {
    respond(transaction);
    jest
      .mocked(callGateway)
      .mockRejectedValueOnce(new GatewayRequestError(status, 'private-trace'));
    await openTransaction();
    expect(screen.getByText(transaction.id)).toBeVisible();
    expectUnverified();
    expect(document.body).not.toHaveTextContent('private-trace');
  },
);

it('lets the payee inspect the original posting after a full reversal', async () => {
  jest.mocked(currentSession).mockResolvedValue(session(SUPPLIER));
  respond({ ...transaction, status: 'REVERSED' }, settlement);
  await openTransaction();
  expect(screen.getByRole('link', { name: /مشاهدهٔ سند تسویه/ })).toHaveAttribute(
    'href',
    `/settlements/${settlement.id}?from=transaction&ctx=${pageContext(session(SUPPLIER))}`,
  );
});

it.each(['transaction', 'PAID', 'RECEIVED'] as const)(
  'binds the settlement link from %s to the issuing organization before any detail reads',
  async (source) => {
    const issuer = session(source === 'RECEIVED' ? SUPPLIER : BUYER);
    const counterparty = session(source === 'RECEIVED' ? BUYER : SUPPLIER);
    jest.mocked(currentSession).mockResolvedValue(issuer);
    const context = pageContext(issuer);
    const cursor = source === 'RECEIVED' ? listCursor : undefined;
    if (source === 'transaction') respond(transaction, settlement);
    else respond({ items: [settlement] });
    const origin = render(
      source === 'transaction'
        ? await TransactionPage({
            params: Promise.resolve({ id: transaction.id }),
            searchParams: Promise.resolve({}),
          })
        : await SettlementsPage({
            searchParams: Promise.resolve({ view: source, cursor, [CONTEXT_PARAM]: context }),
          }),
    );
    const target = new URL(
      screen.getByRole<HTMLAnchorElement>('link', { name: new RegExp(settlement.id) }).href,
    );
    expect(target.pathname).toBe(`/settlements/${settlement.id}`);
    expect([...target.searchParams.entries()]).toEqual([
      ['from', source === 'transaction' ? 'transaction' : 'settlements'],
      ...(source === 'transaction' ? [] : [['view', source]]),
      ...(cursor ? [['cursor', cursor]] : []),
      [CONTEXT_PARAM, context],
    ]);
    origin.unmount();

    const follow = (): Promise<React.JSX.Element> =>
      page(Object.fromEntries(target.searchParams), target.pathname.slice('/settlements/'.length));
    jest.mocked(callGateway).mockClear();
    respond(settlement, transaction);
    const detail = render(await follow());
    expect(jest.mocked(callGateway).mock.calls.map(([call]) => call.path)).toEqual([
      path,
      transactionPath,
    ]);
    expect(screen.getByText(settlement.journalId)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: transactionLink })).toHaveAttribute(
      'href',
      `/transactions/${transaction.id}?from=settlement&ctx=${context}`,
    );
    const back = screen.getByRole<HTMLAnchorElement>('link', { name: backToList });
    expect(back).toHaveAttribute(
      'href',
      source === 'transaction'
        ? '/settlements'
        : contextHref(context, '/settlements', { view: source, cursor }),
    );
    const backParams = Object.fromEntries(new URL(back.href).searchParams);
    detail.unmount();

    if (source !== 'transaction') {
      jest.mocked(callGateway).mockClear();
      respond({ items: [settlement] });
      const restored = render(
        await SettlementsPage({
          searchParams: Promise.resolve(backParams),
        }),
      );
      const received = source === 'RECEIVED';
      expect(jest.mocked(callGateway).mock.calls.map(([call]) => call.path)).toEqual([
        `/v1/settlements?limit=21&incoming=${received}${cursor ? '&cursor=' + cursor : ''}`,
      ]);
      expect(
        screen.getByRole('link', { name: received ? 'دریافت‌شده' : 'پرداخت‌شده' }),
      ).toHaveAttribute('aria-current', 'page');
      expect(
        screen.getByRole('link', { name: received ? 'پرداخت‌شده' : 'دریافت‌شده' }),
      ).toHaveAttribute(
        'href',
        `/settlements?view=${received ? 'PAID' : 'RECEIVED'}&ctx=${context}`,
      );
      restored.unmount();
    }

    // Both parties have read access, but the original link belongs to just one.
    jest.mocked(callGateway).mockClear();
    jest.mocked(currentSession).mockResolvedValue(counterparty);
    await expect(follow()).rejects.toThrow('NEXT_REDIRECT');
    expect(callGateway).not.toHaveBeenCalled();
  },
);

it('retries the same settlement page without forwarding unrelated query fields', async () => {
  const ctx = pageContext(session());
  const filters = { view: 'PAID', cursor: listCursor, ctx };
  jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(503, 'C-503'));
  const failed = render(
    await SettlementsPage({
      searchParams: Promise.resolve({ ...filters, returnTo: '/payments', flash: 'private' }),
    }),
  );
  const retry = screen.getByRole<HTMLAnchorElement>('link', { name: listRetryName });
  expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(retry).toHaveAttribute('href', `/settlements?view=PAID&cursor=${listCursor}&ctx=${ctx}`);
  expect(document.body).not.toHaveTextContent(formatMoney(settlement.netAmountMinor));
  const query = Object.fromEntries(new URL(retry.href).searchParams);
  failed.unmount();
  respond({ items: [settlement] });
  render(await SettlementsPage({ searchParams: Promise.resolve(query) }));
  expect(screen.getByRole('link', { name: new RegExp(settlement.id) })).toHaveAttribute(
    'href',
    `/settlements/${settlement.id}?from=settlements&view=PAID&cursor=${listCursor}&ctx=${ctx}`,
  );
  const listPath = `/v1/settlements?limit=21&incoming=false&cursor=${listCursor}`;
  expectBuyerReads(listPath, listPath);
});

it.each([
  { view: 'RECEIVED', cursor: 'private' },
  { view: ['PAID', 'RECEIVED'], cursor: listCursor },
  { view: 'RECEIVED', cursor: listCursor, ctx: pageContext(session(SUPPLIER)) },
])('starts from the default list for an invalid position %#', async (invalid) => {
  const ctx = pageContext(session());
  respond({ items: [settlement] });
  render(await SettlementsPage({ searchParams: Promise.resolve({ ctx, ...invalid }) }));
  expectBuyerReads('/v1/settlements?limit=21&incoming=false');
  expect(screen.getByRole('link', { name: new RegExp(settlement.id) })).toHaveAttribute(
    'href',
    `/settlements/${settlement.id}?from=settlements&view=PAID&ctx=${ctx}`,
  );
});

it('offers no list retry or amounts for a row from the wrong side', async () => {
  const filters = { view: 'RECEIVED', cursor: listCursor, ctx: pageContext(session()) };
  respond({ items: [settlement] });
  render(await SettlementsPage({ searchParams: Promise.resolve(filters) }));
  expect(screen.getByText(/فهرست تسویه‌ها خوانده نشد/)).toBeVisible();
  expect(screen.queryByRole('link', { name: listRetryName })).toBeNull();
  expect(document.body).not.toHaveTextContent(settlement.id);
  expect(document.body).not.toHaveTextContent(formatMoney(settlement.netAmountMinor));
  expectBuyerReads(`/v1/settlements?limit=21&incoming=true&cursor=${listCursor}`);
});

it.each(['bare', 'submitted'])(
  'omits refund lookup on the %s settlement URL in a procurement + RFQ profile',
  async (url) => {
    const query = url === 'submitted' ? await submittedForm() : {};
    jest.mocked(signPayload).mockClear();
    await jest.mocked(moduleEnabled).withImplementation(
      (name) => name === 'procurement' || name === 'rfq',
      async () => {
        respond(settlement, {
          ...transaction,
          transactionType: 'PROCUREMENT_ORDER',
          businessLine: 'PROCUREMENT',
        });
        const view = render(await page(query));
        expect(screen.getByText(settlement.journalId)).toBeInTheDocument();
        expect(fetchReturn).not.toHaveBeenCalled();
        expect(signPayload).not.toHaveBeenCalled();
        expect(screen.queryByRole('form', { name: formName })).toBeNull();
        expect(view.container.querySelector('[name="lookup"]')).toBeNull();
        expectNoReturnLink();
        expect(jest.mocked(callGateway).mock.calls.map(([call]) => call.path)).toEqual([
          path,
          transactionPath,
        ]);
      },
    );
  },
);

it('refreshes pending evidence into a single simulated partial credit for the submitted return', async () => {
  const query = await submittedForm();
  respond(settlement, transaction, request, order, shipments, {
    ...reversal,
    outcome: { status: 'PENDING' },
  });
  const view = render(await page(query));
  expect(screen.getByText(/در انتظار تصمیم/)).toBeInTheDocument();
  expectNoReturnLink();
  expect(screen.queryByText(credit)).toBeNull();
  expect(screen.queryByText(/به کیف پول خریدار برگشت/)).toBeNull();
  view.unmount();

  respond(settlement, credited, request, order, shipments, reversal);
  render(await page(query));
  expect(screen.getByText(credit)).toBeInTheDocument();
  expect(screen.getByText(/در این تسویهٔ نمایشی/)).toHaveTextContent(
    /هیچ انتقال بانکی واقعی انجام نشده است/,
  );
  const reads = [path, transactionPath, ...returnEvidencePaths];
  expect(jest.mocked(callGateway).mock.calls.map(([call]) => call.path)).toEqual([
    ...reads,
    ...reads,
  ]);
});

it.each(['UNLINKED', 'REJECTED'])('offers no return link for a %s refund', async (status) => {
  const query = await submittedForm();
  respond(settlement, transaction, request, order, shipments, { ...reversal, outcome: { status } });
  render(await page(query));
  expect(screen.getByText(RETURN_ID)).toBeInTheDocument();
  expect(screen.queryByText(/قابل تأیید نیست/)).toBeNull();
  expect(screen.queryByText(credit)).toBeNull();
  expectNoReturnLink();
});

async function appliedReturnTarget(): Promise<Parameters<typeof ReturnPage>[0]> {
  const query = await submittedForm();
  respond(settlement, credited, request, order, shipments, reversal);
  const view = render(await page(query));
  // Editing the next lookup must not retarget the credit already on screen.
  screen.getByRole<HTMLInputElement>('textbox', { name: 'شناسهٔ درخواست بازگشت' }).value =
    otherReturnId;
  const link = screen.getByRole<HTMLAnchorElement>('link', { name: returnLink });
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(link).toHaveAttribute(
    'href',
    `/returns/${RETURN_ID}?from=settlement&${CONTEXT_PARAM}=${pageContext(session())}`,
  );
  const target = new URL(link.href);
  view.unmount();
  jest.mocked(callGateway).mockClear();
  return {
    params: Promise.resolve({ id: target.pathname.slice('/returns/'.length) }),
    searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
  };
}

it('opens only the applied refund’s exact return and rejects the same link after switching parties', async () => {
  const target = await appliedReturnTarget();
  respond(request, order, shipments, reversal, credited, settlement);
  const detail = render(await ReturnPage(target));
  expect(screen.getByText(RETURN_ID)).toBeInTheDocument();
  expect(screen.getByText(/در تسویهٔ نمایشی این سفارش/)).toHaveTextContent(credit);
  expectBuyerReads(...returnEvidencePaths, transactionPath, path);
  const link = screen.getByRole('link', { name: refundTransactionLink });
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  const href = new URL((link as HTMLAnchorElement).href);
  expect(href.origin).toBe(window.location.origin);
  expect(href.pathname).toBe(`/transactions/${transaction.id}`);
  expect(href.hash).toBe('');
  expect([...href.searchParams.keys()].sort()).toEqual([CONTEXT_PARAM, 'returnOrigin']);
  expect(href.searchParams.get(CONTEXT_PARAM)).toBe(pageContext(session()));
  const returnOrigin = href.searchParams.get('returnOrigin');
  if (!returnOrigin) throw new Error('Missing return origin');
  const origin = readRefundTransactionOrigin(session(), transaction.id, { returnOrigin });
  expect(origin?.returnHrefFor({ ...credited, status: 'PARTIALLY_REVERSED' })).toBe(
    contextHref(
      pageContext(session()),
      `/returns/${RETURN_ID}#return-summary`,
      {},
      { bindPath: true },
    ),
  );
  expect(
    readRefundTransactionOrigin(session(SUPPLIER), transaction.id, { returnOrigin }),
  ).toBeNull();
  expect(readRefundTransactionOrigin(session(), 'TXN-2', { returnOrigin })).toBeNull();
  detail.unmount();

  jest.mocked(callGateway).mockClear();
  jest.mocked(currentSession).mockResolvedValue(session(SUPPLIER));
  await expect(ReturnPage(target)).rejects.toThrow('NEXT_REDIRECT');
  expect(redirect).toHaveBeenLastCalledWith('/returns');
  expect(callGateway).not.toHaveBeenCalled();
});

it.each([
  [
    'a different transaction payee',
    [{ ...credited, counterpartyOrganizationId: STRANGER }],
    [transactionPath],
  ],
  [
    'a transaction posted to another settlement',
    [{ ...credited, settlement: { ...transaction.settlement, id: 'STL_' + 'C'.repeat(26) } }],
    [transactionPath],
  ],
  [
    'a different settlement split',
    [credited, { ...settlement, ...differentSplit }],
    [transactionPath, path],
  ],
] as const)('keeps the credit but hides its transaction for %s', async (_, postings, paths) => {
  const target = await appliedReturnTarget();
  respond(request, order, shipments, reversal, ...postings);
  const detail = render(await ReturnPage(target));
  expectBuyerReads(...returnEvidencePaths, ...paths);
  expect(screen.getByText(/در تسویهٔ نمایشی این سفارش/)).toHaveTextContent(credit);
  expect(screen.queryByRole('link', { name: refundTransactionLink })).toBeNull();
  expect(detail.container.querySelector('a[href^="/transactions/"]')).toBeNull();
  expect(detail.container.innerHTML).not.toContain(transaction.id);
  expect(detail.container.innerHTML).not.toContain(settlement.journalId);
  expect(detail.container.innerHTML).not.toContain(STRANGER);
  expect(detail.container.innerHTML).not.toMatch(/private-reason|private-decision|dispute-1/);
});

it('follows a simulated partial credit to its transaction and dispute only in the issuing organization', async () => {
  const query = await submittedForm();
  respond(settlement, credited, request, order, shipments, reversal);
  const view = render(await page(query));
  expect(screen.getByText(credit)).toBeInTheDocument();
  expect(view.container.innerHTML).not.toMatch(/private-reason|private-decision|dispute-1/);
  const target = new URL(
    screen.getByRole<HTMLAnchorElement>('link', { name: transactionLink }).href,
  );
  expect(target.pathname).toBe(`/transactions/${transaction.id}`);
  expect([...target.searchParams.entries()]).toEqual([
    ['from', 'settlement'],
    [CONTEXT_PARAM, query[CONTEXT_PARAM]],
  ]);
  view.unmount();

  const follow = (): Promise<React.JSX.Element> =>
    TransactionPage({
      params: Promise.resolve({ id: decodeURIComponent(target.pathname.split('/')[2]!) }),
      searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
    });
  jest.mocked(callGateway).mockClear();
  respond(credited, settlement);
  const detail = render(await follow());
  expect(jest.mocked(callGateway).mock.calls.map(([call]) => call.path)).toEqual([
    transactionPath,
    path,
  ]);
  expect(screen.getByRole('link', { name: /مشاهدهٔ سند تسویه/ })).toBeVisible();
  expect(screen.getByText('برگشت‌خورده جزئی')).toBeInTheDocument();
  expect(screen.getByText(/اعتراض ثبت شده بود/)).toBeInTheDocument();
  detail.unmount();

  // The other party could read this transaction independently, but cannot reuse this link.
  jest.mocked(callGateway).mockClear();
  jest.mocked(currentSession).mockResolvedValue(session(SUPPLIER));
  render(await follow());
  expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeInTheDocument();
  expect(callGateway).not.toHaveBeenCalled();
});

it.each([
  ['different payer', { organizationId: STRANGER }],
  ['different payee', { counterpartyOrganizationId: STRANGER }],
  ['reversed parties', { organizationId: SUPPLIER, counterpartyOrganizationId: BUYER }],
  ['wrong transaction', { id: 'TXN-2' }],
  ['missing posting', { settlement: null }],
  ['wrong posting', { settlement: { ...transaction.settlement, id: 'STL_' + 'C'.repeat(26) } }],
  ['posting time', { settlement: { ...transaction.settlement, settledAt: resolvedAt } }],
  ['transaction time', { settledAt: resolvedAt }],
  ['unposted state', { status: 'DISPUTED' }],
  ['currency', { currency: 'USD' }],
  ['gross', { grossAmountMinor: '42', netAmountMinor: '42' }],
  ['split', differentSplit],
  ['outside profile', { transactionType: 'UNKNOWN' }],
  ['malformed dispute', { disputeId: undefined }],
] as const)('keeps the settlement but withholds the transaction link for %s', async (_, change) => {
  respond(settlement, { ...transaction, ...change });
  const view = render(await page());
  expect(screen.getByText(settlement.journalId)).toBeInTheDocument();
  expect(view.container.querySelector('a[href^="/transactions/"]')).toBeNull();
  expect(view.container.innerHTML).not.toContain(STRANGER);
  expect(view.container.innerHTML).not.toContain('private-reason');
});

it.each([403, 404, 503])(
  'withholds the link when the transaction read returns %i',
  async (status) => {
    respond(settlement);
    jest
      .mocked(callGateway)
      .mockRejectedValueOnce(new GatewayRequestError(status, 'private-trace'));
    const view = render(await page());
    expect(screen.getByText(settlement.journalId)).toBeInTheDocument();
    expect(screen.getByText('جزئیات تراکنش در دسترس نیست.')).toBeInTheDocument();
    expect(view.container.querySelector('a[href^="/transactions/"]')).toBeNull();
    expect(view.container.innerHTML).not.toContain('private-trace');
  },
);

it.each([
  ['different return', [settlement, { ...request, id: otherReturnId }]],
  ['return supplier', [settlement, { ...request, supplierOrganizationId: STRANGER }]],
  [
    'return buyer',
    [settlement, { ...request, buyerOrganizationId: SUPPLIER, supplierOrganizationId: BUYER }],
  ],
  ['unresolved return', [settlement, AUTHORIZED]],
  [
    'other settlement',
    [settlement, request, { ...order, economicSettlementId: 'STL_' + 'C'.repeat(26) }],
  ],
  ['other transaction', [settlement, request, { ...order, economicTransactionId: 'TXN-2' }]],
  ['order supplier', [settlement, request, { ...order, supplierOrganizationId: STRANGER }]],
  [
    'gross mismatch',
    [{ ...settlement, grossAmountMinor: '1', netAmountMinor: '1' }, request, order],
  ],
  ['missing shipment', [settlement, request, order, { items: [] }]],
  [
    'wrong warehouse owner',
    [settlement, request, order, { items: [{ ...shipments.items[0], organizationId: STRANGER }] }],
  ],
  [
    'other reversal return',
    [settlement, request, order, shipments, { ...reversal, returnRequestId: otherReturnId }],
  ],
  [
    'other reversal party',
    [settlement, request, order, shipments, { ...reversal, payeeOrganizationId: STRANGER }],
  ],
  [
    'other reversal transaction',
    [settlement, request, order, shipments, { ...reversal, transactionId: 'TXN-2' }],
  ],
  [
    'above disposed value',
    [
      settlement,
      request,
      order,
      shipments,
      { ...reversal, outcome: { status: 'APPLIED', grossMinor: '8900001' } },
    ],
  ],
] as const)('stops at mismatched evidence (%s) and discloses no credit', async (_, rows) => {
  const query = await submittedForm();
  respond(rows[0], transaction, ...rows.slice(1));
  render(await page(query));
  expect(callGateway).toHaveBeenCalledTimes(rows.length + 1);
  expect(screen.getByText(/وضعیت بازپرداخت برای این تسویه قابل تأیید نیست/)).toBeInTheDocument();
  expectNoReturnLink();
  expect(screen.queryByText(credit)).toBeNull();
  expect(screen.queryByText(/به کیف پول خریدار برگشت/)).toBeNull();
  expect(document.body).not.toHaveTextContent(STRANGER);
});

it.each([SUPPLIER, STRANGER])('offers no lookup to a non-payer (%s)', async (organization) => {
  jest.mocked(currentSession).mockResolvedValue(session(organization));
  respond(settlement, transaction);
  render(await page({ returnId: RETURN_ID }));
  expectNoReturnLink();
  expect(screen.queryByRole('form', { name: formName })).toBeNull();
  expect(callGateway).toHaveBeenCalledTimes(organization === SUPPLIER ? 2 : 1);
  expect(Boolean(screen.queryByRole('link', { name: transactionLink }))).toBe(
    organization === SUPPLIER,
  );
});

it('ignores a previously valid form when the displayed settlement now names the caller as payee', async () => {
  const query = await submittedForm();
  respond(
    { ...settlement, payerOrganizationId: SUPPLIER, payeeOrganizationId: BUYER },
    transaction,
  );
  render(await page(query));
  expectNoReturnLink();
  expect(screen.queryByRole('form', { name: formName })).toBeNull();
  expect(screen.queryByRole('link', { name: transactionLink })).toBeNull();
  expect(callGateway).toHaveBeenCalledTimes(2);
});

it.each([
  ['signed out', null],
  ['new login', { ...session(), csrfToken: 'next-login' }],
  ['other user', { ...session(), subject: 'user-2' }],
  ['other organization', session(SUPPLIER)],
] as const)('refuses a stale form before any reads (%s)', async (_, changed) => {
  const query = await submittedForm();
  jest.mocked(currentSession).mockResolvedValue(changed);
  await expect(page(query)).rejects.toThrow('NEXT_REDIRECT');
  expect(callGateway).not.toHaveBeenCalled();
});

it('rejects a lookup replayed on another settlement', async () => {
  const query = await submittedForm();
  await expect(page(query, 'STL_' + 'D'.repeat(26))).rejects.toThrow('NEXT_REDIRECT');
  expect(callGateway).not.toHaveBeenCalled();
});

it('rejects an expired form before reading the settlement', async () => {
  const query = await submittedForm();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3_601_000);
  try {
    await expect(page(query)).rejects.toThrow('NEXT_REDIRECT');
    expect(callGateway).not.toHaveBeenCalled();
  } finally {
    clock.mockRestore();
  }
});

it('honours loss of the settlement role before reading the return', async () => {
  const query = await submittedForm();
  jest.mocked(currentSession).mockResolvedValue(session(BUYER, ['PROCUREMENT_USER']));
  render(await page(query));
  expectNoReturnLink();
  expect(screen.queryByRole('link', { name: transactionLink })).toBeNull();
  expect(screen.queryByRole('form', { name: formName })).toBeNull();
  expect(callGateway).not.toHaveBeenCalled();
});

it.each([{ returnId: 'private-input' }, { returnId: [RETURN_ID, RETURN_ID] }])(
  'rejects malformed or repeated IDs',
  async (invalid) => {
    const query = await submittedForm();
    respond(settlement, transaction);
    const view = render(await page({ ...query, ...invalid }));
    expect(screen.getByText(/شناسهٔ درخواست بازگشت معتبر نیست/)).toBeInTheDocument();
    expectNoReturnLink();
    expect(view.container.innerHTML).not.toContain('private-input');
    expect(callGateway).toHaveBeenCalledTimes(2);
  },
);
