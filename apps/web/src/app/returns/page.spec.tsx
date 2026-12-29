import { expectNotDisclosed } from '@rasta/testing';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';

import { formatMoney } from '@/lib/format';
import { RETURN_LIST_SIDE_LABELS } from '@/lib/return-fields';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext, pageParamsWithContext } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import { mintReturnSubmission } from '@/server/return-replay';
import { RETURNS_PER_PAGE } from '@/server/returns';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { submissionBinding } from '@/server/submission';
import { useUnresolvedStore } from '@/server/unresolved-request';
import { MAX_REQUEST_TIMEOUT_MS } from '@/server/unresolved-request-policy';
import { memoryUnresolvedStore } from '@/server/unresolved-request-store';
import {
  AUTHORIZED,
  BUYER,
  CANCELLED,
  COMPLETED_ORDER,
  INSPECTED_SHIPMENT,
  LINE_A,
  ORDER_ID,
  REJECTED,
  REQUESTED,
  RETURN_ID,
  STRANGER,
  SUPPLIER,
} from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';

import { OrderReturns } from '../orders/[id]/OrderReturns';
import OrderPage from '../orders/[id]/page';
import SettlementPage from '../settlements/[id]/page';
import TransactionPage from '../transactions/[id]/page';
import WalletPage from '../wallet/page';
import ReturnPage from './[id]/page';
import ReturnsPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/server/province', () => {
  const actual = jest.requireActual<typeof import('@/server/province')>('@/server/province');
  return { ...actual, provincePageEnabled: jest.fn(actual.provincePageEnabled) };
});
jest.mock('@/server/return-replay', () => {
  const actual =
    jest.requireActual<typeof import('@/server/return-replay')>('@/server/return-replay');
  return { ...actual, mintReturnSubmission: jest.fn(actual.mintReturnSubmission) };
});
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
  }),
}));

const buyer: WebSession = {
  subject: 'USR_TEST',
  username: 'test',
  organizationId: BUYER,
  accessToken: actingAccessToken(BUYER, [], {
    org_ids: [BUYER, SUPPLIER],
    org_roles: [`${BUYER}:PROCUREMENT_USER`, `${SUPPLIER}:SUPPLIER`],
  }),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};
const supplier = { ...buyer, organizationId: SUPPLIER };
const second = {
  ...REQUESTED,
  id: 'RET_01J0000000000000000000000C',
  orderId: 'ORD_01J0000000000000000000000D',
};
const gateway = jest.mocked(callGateway);
const allForOrder = 'همهٔ درخواست‌های بازگشت این سفارش';
const backToReturns = 'بازگشت به فهرست درخواست‌های بازگشت';
const firstPage = 'صفحهٔ اول با همین فیلترها';

async function visit(
  session: WebSession,
  params: Record<string, string | string[] | undefined>,
): Promise<void> {
  jest.mocked(currentSession).mockResolvedValue(session);
  show(await ReturnsPage({ searchParams: Promise.resolve(params) }));
}

function show(page: React.JSX.Element): void {
  const { children } = page.props as { children: ReactNode };
  cleanup();
  render(<>{children}</>);
}

function link(name: string): Record<string, string> {
  const anchor = screen.getByRole<HTMLAnchorElement>('link', { name });
  const url = new URL(anchor.href);
  expect(url.origin).toBe(window.location.origin);
  expect(url.pathname).toBe('/returns');
  return Object.fromEntries(url.searchParams);
}

beforeEach(() => gateway.mockReset());

it.each([
  { role: 'BUYER', session: buyer },
  { role: 'SUPPLIER', session: supplier },
] as const)(
  'keeps the pinned $role and status, resetting the cursor when changing orders',
  async ({ role, session }) => {
    const base = { ctx: pageContext(session), role, status: 'REQUESTED' };
    const query = { ...base, orderId: ORDER_ID };
    gateway
      .mockResolvedValueOnce({
        data: { items: [REQUESTED], nextCursor: RETURN_ID },
        correlationId: 'first',
      })
      .mockResolvedValueOnce({ data: { items: [], nextCursor: null }, correlationId: 'next' })
      .mockResolvedValueOnce({
        data: { items: [second], nextCursor: null },
        correlationId: 'second',
      });

    await visit(session, { ...query, orderId: ` ${ORDER_ID} ` });
    expect(screen.getByRole('listitem')).toHaveTextContent(RETURN_ID);
    const next = link('صفحهٔ بعد');
    expect(next).toEqual({ ...query, cursor: RETURN_ID });
    await visit(session, next);
    expect(link(firstPage)).toEqual(query);
    expect(link('پاک کردن فیلتر سفارش')).toEqual(base);
    expect(link('همه')).toEqual({ ctx: base.ctx, role, orderId: ORDER_ID });
    const other = role === 'BUYER' ? 'SUPPLIER' : 'BUYER';
    expect(link(RETURN_LIST_SIDE_LABELS[other])).toEqual({ ...query, role: other });

    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'شناسهٔ سفارش' });
    expect(input).toHaveValue(ORDER_ID);
    input.value = 'ORD_short';
    expect(input).toBeInvalid();
    input.value = second.orderId;
    expect(input).toBeValid();
    const form = screen.getByRole<HTMLFormElement>('form');
    expect(form).toHaveAttribute('action', '/returns');
    expect(form.method).toBe('get');
    const submitted = Object.fromEntries(new FormData(form)) as Record<string, string>;
    expect(submitted).toEqual({ ...base, orderId: second.orderId });
    await visit(session, submitted);
    expect(screen.getByRole('listitem')).toHaveTextContent(second.id);
    expect(document.body).not.toHaveTextContent(RETURN_ID);

    const prefix = `/v1/returns?role=${role}&limit=20&status=REQUESTED&orderId=`;
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
      prefix + ORDER_ID,
      prefix + ORDER_ID + '&cursor=' + RETURN_ID,
      prefix + second.orderId,
    ]);
    for (const [{ credential }] of gateway.mock.calls) {
      expect(credentialHeaders(credential)).toEqual({
        authorization: `Bearer ${session.accessToken}`,
        'x-organization-id': session.organizationId,
      });
    }
  },
);

it.each([
  { orderId: ' ' },
  { orderId: 'private-value' },
  { orderId: ORDER_ID.replace(/A$/, 'I') },
  { orderId: ORDER_ID + '&role=SUPPLIER' },
  { orderId: [ORDER_ID, second.orderId] },
  { orderId: [ORDER_ID, ORDER_ID] },
  { role: ['BUYER', 'SUPPLIER'] },
  { status: ['REQUESTED', 'AUTHORIZED'] },
  { status: 'INVALID' },
  { cursor: ['one', 'two'] },
  { cursor: '//foreign.invalid/private-value' },
  { ctx: pageContext(supplier) },
])('does not broaden an invalid or foreign query %#', async (invalid) => {
  await visit(buyer, { ctx: pageContext(buyer), orderId: ORDER_ID, ...invalid });
  expect(gateway).not.toHaveBeenCalled();
  expect(screen.getByRole('alert')).toHaveTextContent('بازنشانی فیلترها');
  expect(document.body).not.toHaveTextContent(/private-value|ORD_/);
});

it.each([
  { orderId: second.orderId },
  { buyerOrganizationId: STRANGER },
  { status: 'AUTHORIZED' },
  { orderId: null },
  { id: RETURN_ID },
])('withholds the entire mixed page and cursor %#', async (change) => {
  const bad = { ...REQUESTED, id: second.id, ...change };
  gateway.mockResolvedValueOnce({
    data: { items: [REQUESTED, bad], nextCursor: second.id },
    correlationId: 'mixed',
  });
  await visit(buyer, { ctx: pageContext(buyer), orderId: ORDER_ID, status: 'REQUESTED' });
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/فهرست درخواست‌های بازگشت خوانده نشد/)).toBeInTheDocument();
  expect(document.body.innerHTML).not.toContain('RET_');
});

describe('return detail links for the two parties to the same order', () => {
  type Query = Record<string, string | string[] | undefined>;

  function detail(session: WebSession, query: Query): Promise<React.JSX.Element> {
    jest.mocked(currentSession).mockResolvedValue(session);
    return ReturnPage({
      params: Promise.resolve({ id: RETURN_ID }),
      searchParams: Promise.resolve(query),
    });
  }

  const parties = [
    { session: buyer, role: 'BUYER', switched: supplier, other: 'SUPPLIER' },
    { session: supplier, role: 'SUPPLIER', switched: buyer, other: 'BUYER' },
  ];

  async function openDetail(session: WebSession, other: string): Promise<void> {
    for (const data of [REQUESTED, COMPLETED_ORDER, { items: [], nextCursor: null }]) {
      gateway.mockResolvedValueOnce({ data, correlationId: 'detail' });
    }
    show(
      await detail(session, {
        ctx: pageContext(session),
        role: other,
        orderId: second.orderId,
        status: 'REQUESTED',
        cursor: second.id,
        lookup: 'private-value',
      }),
    );
  }

  it.each(parties)(
    'opens all states for only the verified order as $role',
    async ({ session, role, other }) => {
      await openDetail(session, other);
      const filters = link(allForOrder);
      expect(filters).toEqual({ role, orderId: ORDER_ID, ctx: pageContext(session) });
      const sibling = { ...AUTHORIZED, id: 'RET_' + 'E'.repeat(26) };
      gateway.mockResolvedValueOnce({
        data: {
          items: [{ ...REQUESTED, requestedBy: 'private-actor' }, sibling],
          nextCursor: null,
        },
        correlationId: 'siblings',
      });
      await visit(session, filters);
      expect(gateway).toHaveBeenCalledTimes(4);
      const [{ path, credential }] = gateway.mock.calls[3];
      expect(path).toBe(`/v1/returns?role=${role}&limit=20&orderId=${ORDER_ID}`);
      expect(credentialHeaders(credential)).toEqual({
        authorization: `Bearer ${session.accessToken}`,
        'x-organization-id': session.organizationId,
      });
      const rows = screen.getAllByRole('listitem');
      expect(rows).toHaveLength(2);
      expect(rows[0]).toHaveTextContent(RETURN_ID);
      expect(rows[0]).toHaveTextContent('در انتظار تصمیم تأمین‌کننده');
      expect(rows[1]).toHaveTextContent(sibling.id);
      expect(rows[1]).toHaveTextContent('پذیرفته‌شده، در انتظار ارسال کالا');
      expect(document.body.innerHTML).not.toContain('private-actor');

      gateway.mockResolvedValueOnce({
        data: { items: [REQUESTED, second], nextCursor: null },
        correlationId: 'unrelated',
      });
      await visit(session, filters);
      expect(screen.getByText(/فهرست درخواست‌های بازگشت خوانده نشد/)).toBeInTheDocument();
      expect(document.body.innerHTML).not.toContain('RET_');
    },
  );

  it.each(parties)(
    'rejects both $role links after switching organizations',
    async ({ session, switched, role, other }) => {
      await openDetail(session, other);
      const order = new URL(screen.getByRole<HTMLAnchorElement>('link', { name: ORDER_ID }).href);
      expect(order.pathname).toBe(`/orders/${ORDER_ID}`);
      const query = Object.fromEntries(order.searchParams);
      expect(query).toEqual({ role, ctx: pageContext(session) });
      const filters = link(allForOrder);
      gateway.mockClear();
      jest.mocked(callGatewayWrite).mockClear();
      jest.mocked(mintReturnSubmission).mockClear();
      await visit(switched, filters);
      expect(screen.getByRole('alert')).toHaveTextContent('بازنشانی فیلترها');
      show(
        await OrderPage({
          params: Promise.resolve({ id: ORDER_ID }),
          searchParams: Promise.resolve(query),
        }),
      );
      expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeInTheDocument();
      expect(gateway).not.toHaveBeenCalled();
      expect(mintReturnSubmission).not.toHaveBeenCalled();
      expect(callGatewayWrite).not.toHaveBeenCalled();
    },
  );

  it('withholds both links when the order names a different supplier', async () => {
    for (const data of [
      REQUESTED,
      { ...COMPLETED_ORDER, supplierOrganizationId: STRANGER },
      { items: [] },
    ]) {
      gateway.mockResolvedValueOnce({ data, correlationId: 'mismatch' });
    }
    show(await detail(buyer, {}));
    expect(screen.getByText(RETURN_ID)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: ORDER_ID })).toBeNull();
    expect(screen.queryByRole('link', { name: allForOrder })).toBeNull();
  });

  it('does not navigate without a returns read role in the active organization', async () => {
    await openDetail({ ...buyer, accessToken: actingAccessToken(BUYER, ['OPERATOR']) }, 'BUYER');
    expect(screen.getByText(RETURN_ID)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: ORDER_ID })).toBeNull();
    expect(screen.queryByRole('link', { name: allForOrder })).toBeNull();
  });

  it('never looks up or links a malformed order reference', async () => {
    const orderId = ORDER_ID + '&role=SUPPLIER';
    for (const data of [{ ...REQUESTED, orderId }, { items: [] }]) {
      gateway.mockResolvedValueOnce({ data, correlationId: 'invalid-order' });
    }
    show(await detail(buyer, {}));
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
      `/v1/returns/${RETURN_ID}`,
      `/v1/return-shipments?returnRequestId=${RETURN_ID}&limit=50`,
    ]);
    expect(screen.queryByRole('link', { name: orderId })).toBeNull();
    expect(screen.queryByRole('link', { name: allForOrder })).toBeNull();
  });

  async function expectRejected(query: Query): Promise<void> {
    gateway.mockClear();
    jest.mocked(callGatewayWrite).mockClear();
    jest.mocked(mintReturnSubmission).mockClear();
    await expect(detail(supplier, query)).rejects.toMatchObject({
      digest: expect.stringContaining(';replace;/returns;'),
    });
    expect(gateway).not.toHaveBeenCalled();
    expect(mintReturnSubmission).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  }

  it.each(['list', 'order'])(
    'rejects the buyer’s %s link after switching to supplier',
    async (entry) => {
      if (entry === 'list') {
        gateway.mockResolvedValueOnce({
          data: { items: [REQUESTED], nextCursor: null },
          correlationId: 'list',
        });
        await visit(buyer, { ctx: pageContext(buyer), role: 'BUYER', orderId: ORDER_ID });
      } else {
        jest.mocked(currentSession).mockResolvedValue(buyer);
        render(
          await OrderReturns({
            orderId: ORDER_ID,
            requests: { kind: 'OK', data: { items: [REQUESTED], complete: true } },
            offered: [],
            lines: [],
            notCompleted: false,
            csrfToken: buyer.csrfToken,
            binding: submissionBinding(buyer),
            sessionMaxAgeSeconds: 3600,
            pageHref: `/orders/${ORDER_ID}`,
          }),
        );
      }
      const anchor = screen.getByRole<HTMLAnchorElement>('link', { name: new RegExp(RETURN_ID) });
      const url = new URL(anchor.href);
      expect(url.pathname).toBe(`/returns/${RETURN_ID}`);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        ctx: pageContext(buyer),
        ...(entry === 'list' ? { returnQueue: expect.any(String) } : {}),
      });
      cleanup();
      await expectRejected(Object.fromEntries(url.searchParams));
    },
  );

  it.each([
    { ctx: '' },
    { ctx: 'invalid' },
    { ctx: [pageContext(supplier), pageContext(supplier)] },
  ])('rejects malformed or repeated context before reading a return %#', expectRejected);

  it.each([
    { session: buyer, query: { ctx: pageContext(buyer) }, command: 'لغو درخواست بازگشت' },
    { session: buyer, query: {}, command: 'لغو درخواست بازگشت' },
    { session: supplier, query: { ctx: pageContext(supplier) }, command: 'پذیرفتن بازگشت' },
    { session: supplier, query: {}, command: 'پذیرفتن بازگشت' },
  ])(
    'keeps authorized detail reads and commands in the active organization %#',
    async ({ session, query, command }) => {
      jest.mocked(callGatewayWrite).mockClear();
      for (const data of [REQUESTED, COMPLETED_ORDER, { items: [], nextCursor: null }]) {
        gateway.mockResolvedValueOnce({ data, correlationId: 'detail' });
      }
      show(await detail(session, query));
      expect(await screen.findByRole('form', { name: command })).toBeInTheDocument();
      expect(callGatewayWrite).not.toHaveBeenCalled();
      expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
        `/v1/returns/${RETURN_ID}`,
        `/v1/orders/${ORDER_ID}`,
        `/v1/return-shipments?returnRequestId=${RETURN_ID}&limit=50`,
      ]);
      for (const [{ credential }] of gateway.mock.calls) {
        expect(credentialHeaders(credential)).toEqual({
          authorization: `Bearer ${session.accessToken}`,
          'x-organization-id': session.organizationId,
        });
      }
    },
  );
});

describe('resolved return to payer settlement', () => {
  const payer = {
    ...buyer,
    accessToken: actingAccessToken(BUYER, [], {
      rasta_uid: buyer.subject,
      org_ids: [BUYER, SUPPLIER],
      org_roles: [`${BUYER}:ORGANIZATION_ADMIN`, `${SUPPLIER}:ORGANIZATION_ADMIN`],
    }),
  };
  const payee = { ...payer, organizationId: SUPPLIER };
  const sellerOnly = {
    ...supplier,
    accessToken: actingAccessToken(SUPPLIER, ['SUPPLIER'], { rasta_uid: supplier.subject }),
  };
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
    settledAt: COMPLETED_ORDER.completedAt,
  };
  const order = {
    ...COMPLETED_ORDER,
    economicTransactionId: settlement.transactionId,
    economicSettlementId: settlement.id,
  };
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
  const reversalId = 'SRV_' + 'C2'.repeat(13);
  const reversal = {
    orderId: ORDER_ID,
    transactionId: settlement.transactionId,
    settlementId: settlement.id,
    returnRequestId: RETURN_ID,
    payerOrganizationId: BUYER,
    payeeOrganizationId: SUPPLIER,
    currency: 'IRR',
    grossAmountMinor: order.totalAmountMinor,
    simulated: true,
    outcome: { status: 'APPLIED', grossMinor: '4450000', reversalId },
  };
  const transaction = {
    id: settlement.transactionId,
    organizationId: BUYER,
    counterpartyOrganizationId: SUPPLIER,
    transactionType: 'MARKETPLACE_ORDER',
    businessLine: 'PARTS',
    status: 'PARTIALLY_REVERSED',
    grossAmountMinor: settlement.grossAmountMinor,
    commissionAmountMinor: settlement.commissionAmountMinor,
    netAmountMinor: settlement.netAmountMinor,
    currency: settlement.currency,
    occurredAt: settlement.settledAt,
    sourceType: 'ORDER',
    sourceReference: ORDER_ID,
    disputedAt: null,
    disputeReason: 'private-reason',
    disputeResolvedAt: null,
    disputeResolution: null,
    disputeId: null,
    resolvedDisputeId: null,
    settledAt: settlement.settledAt,
    failureReason: null,
    createdAt: settlement.settledAt,
    settlement: { id: settlement.id, settledAt: settlement.settledAt },
  };
  const credit = formatMoney(reversal.outcome.grossMinor);
  const name = 'مشاهدهٔ تسویهٔ این سفارش';
  const reviewName = 'بررسی بازپرداخت در تسویه';
  const transactionName = 'مشاهدهٔ تراکنش بازپرداخت';
  const returnName = 'بازگشت به درخواست مرجوعی';
  const lookupName = 'پیگیری امتیاز خرید با شناسهٔ برگشت';
  const copyName = 'کپی شناسهٔ برگشت تسویه';
  const retryName = 'تلاش دوباره برای خواندن درخواست بازگشت';
  const retryListName = 'تلاش دوباره برای خواندن فهرست بازگشت‌ها';
  const refreshName = 'بررسی دوبارهٔ وضعیت بازپرداخت';
  const refreshTransactionName = 'بررسی دوبارهٔ تراکنش بازپرداخت';
  const refreshListName = 'بررسی دوبارهٔ وضعیت بازپرداخت‌های این صفحه';
  const refreshReturnName = 'بررسی دوبارهٔ وضعیت بازگشت کالا';
  const evidence = [
    `/v1/returns/${RETURN_ID}`,
    `/v1/orders/${ORDER_ID}`,
    `/v1/return-shipments?returnRequestId=${RETURN_ID}&limit=50`,
    `/v1/settlements/${settlement.id}/returns/${RETURN_ID}`,
  ];
  const transactionPath = `/v1/transactions/${settlement.transactionId}`;
  const settlementPath = `/v1/settlements/${settlement.id}`;
  const detailReads = [...evidence, transactionPath, settlementPath];

  function respond(...rows: unknown[]): void {
    for (const data of rows) gateway.mockResolvedValueOnce({ data, correlationId: 'fixture' });
  }

  function expectScopedReads(session: WebSession, paths: readonly string[]): void {
    expect(gateway.mock.calls.map(([call]) => call.path)).toEqual(paths);
    for (const [{ method, credential }] of gateway.mock.calls) {
      expect(method ?? 'GET').toBe('GET');
      expect(credentialHeaders(credential)).toEqual({
        authorization: `Bearer ${session.accessToken}`,
        'x-organization-id': session.organizationId,
      });
    }
    expect(callGatewayWrite).not.toHaveBeenCalled();
  }

  function settlementReviewUrl(row: HTMLElement, returnId: string, pageLinks = 1): URL {
    const anchor = within(row).getByRole<HTMLAnchorElement>('link', { name: reviewName });
    expect(anchor).toBeVisible();
    expect(document.querySelectorAll('a[href^="/settlements/"]')).toHaveLength(pageLinks);
    expect(anchor).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(anchor.href);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toBe(`/settlements/${settlement.id}`);
    expect(url.hash).toBe('#return-refund');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ctx: pageContext(payer),
      returnId,
      lookup: expect.any(String),
    });
    const body = url.searchParams.get('lookup')?.split('.')[0] ?? '';
    expect(JSON.parse(Buffer.from(body, 'base64url').toString())).toEqual({
      exp: expect.any(Number),
      returnId,
    });
    expect(document.body).not.toHaveTextContent(settlement.id);
    return url;
  }

  function reviewLink(row: HTMLElement, returnId: string, pageLinks = 1): URL {
    const url = settlementReviewUrl(row, returnId, pageLinks);
    // The transaction identifier belongs only in the verified destination path.
    expectNotDisclosed(document.body.innerHTML.replaceAll(`/transactions/${transaction.id}?`, ''), [
      transaction.id,
      reversalId,
      transaction.disputeReason,
      settlement.journalId,
    ]);
    return url;
  }

  it('retries the supplier list without adding filters or reading payer evidence', async () => {
    jest.mocked(callGatewayWrite).mockClear();
    const filters = { ctx: pageContext(payee), role: 'SUPPLIER' };
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'list-unavailable'));
    await visit(payee, filters);
    const url = submitGet(retryListName, '/returns');
    expect([...url.searchParams]).toEqual(Object.entries(filters));
    respond({ items: [request] });
    await visit(payee, Object.fromEntries(url.searchParams));
    const row = screen.getByRole('listitem');
    expect(row).toHaveTextContent(RETURN_ID);
    expect(row).not.toHaveTextContent(/ریال|کیف پول|تسویه|بازپرداخت/);
    const path = `/v1/returns?role=SUPPLIER&limit=${RETURNS_PER_PAGE}`;
    expectScopedReads(payee, [path, path]);
  });

  it('keeps the supplier’s applied second page when the return status changes during review', async () => {
    jest.mocked(callGatewayWrite).mockClear();
    const base = {
      ctx: pageContext(payee),
      role: 'SUPPLIER',
      status: 'REQUESTED',
      orderId: ORDER_ID,
    };
    const path = `/v1/returns?role=SUPPLIER&limit=${RETURNS_PER_PAGE}&status=REQUESTED&orderId=${ORDER_ID}`;
    respond(
      { items: [{ ...REQUESTED, id: second.id }], nextCursor: second.id },
      { items: [REQUESTED] },
      AUTHORIZED,
      order,
      { items: [] },
      { items: [] },
    );
    await visit(payee, base);
    await visit(payee, link('صفحهٔ بعد'));
    const row = screen.getByRole<HTMLAnchorElement>('link', { name: new RegExp(RETURN_ID) });
    const url = new URL(row.href);
    await detail(payee, url);
    const back = link(backToReturns);
    expect(back).toEqual({ ...base, cursor: second.id });
    expect([...submitGet(refreshReturnName, `/returns/${RETURN_ID}`).searchParams]).toEqual([
      ...url.searchParams,
    ]);
    await visit(payee, back);
    expect(link(firstPage)).toEqual(base);
    const page = `${path}&cursor=${second.id}`;
    expectScopedReads(payee, [path, page, ...evidence.slice(0, 3), page]);
  });

  describe('buyer return list', () => {
    const firstPath = `/v1/returns?role=BUYER&limit=${RETURNS_PER_PAGE}&status=RESOLVED&orderId=${ORDER_ID}`;
    const listPath = `${firstPath}&cursor=${second.id}`;
    const queueReads = [listPath, ...evidence.slice(1)];
    const verifiedQueueReads = [...queueReads, transactionPath, settlementPath];
    const pendingCase = { ...reversal, outcome: { status: 'PENDING' } };
    const filters = {
      ctx: pageContext(payer),
      role: 'BUYER',
      status: 'RESOLVED',
      orderId: ORDER_ID,
      cursor: second.id,
    };

    it('opens and reloads the exact pending settlement review with buyer GETs only', async () => {
      jest.mocked(callGatewayWrite).mockClear();
      respond({ items: [request] }, order, shipments, pendingCase);
      await visit(payer, filters);
      const row = screen.getByRole('listitem');
      const url = reviewLink(row, RETURN_ID);
      expect(row).toHaveAttribute('data-follow-up');
      expect(row).toHaveTextContent('بازپرداخت در انتظار تصمیم است');
      expect(row).not.toHaveTextContent(/کیف پول|ریال|اعتبار/);
      expectNotDisclosed(row.innerHTML, [order.totalAmountMinor, reversal.outcome.grossMinor]);
      expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
      expectScopedReads(payer, queueReads);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        gateway.mockClear();
        respond(
          settlement,
          { ...transaction, status: 'SETTLED' },
          request,
          order,
          shipments,
          pendingCase,
        );
        await openSettlementReview(url);
        expect(screen.getByText(RETURN_ID)).toBeVisible();
        expect(screen.getByText(/پروندهٔ بازپرداخت در انتظار تصمیم/)).toHaveTextContent(
          'هنوز اعتباری برای این پرونده ثبت نشده است',
        );
        expect(screen.queryByText(/به کیف پول خریدار برگشت/)).toBeNull();
        expect(screen.queryByText(credit)).toBeNull();
        expectScopedReads(payer, [settlementPath, transactionPath, ...evidence]);
      }
    });

    it.each([
      ['a different shipment', { id: resolvedRow(2).returnShipmentId }],
      ['a sibling return', { returnRequestId: second.id }],
    ] as const)(
      'withholds review before reading a reversal when shipment evidence identifies %s',
      async (_, mismatch) => {
        respond({ items: [request] }, order, { items: [{ ...shipments.items[0], ...mismatch }] });
        await visit(payer, filters);
        const row = screen.getByRole('listitem');
        expect(row).toHaveTextContent('وضعیت بازپرداخت قابل تأیید نیست');
        expect(screen.queryByRole('link', { name: reviewName })).toBeNull();
        expectNotDisclosed(row.innerHTML, [settlement.id, transaction.id, credit]);
        expectScopedReads(payer, queueReads.slice(0, -1));
      },
    );

    it.each([
      ['a sibling return', { returnRequestId: second.id }],
      ['a different settlement', { settlementId: 'STL_' + 'A'.repeat(26) }],
      ['a different transaction', { transactionId: 'TXN-2' }],
      ['another buyer', { payerOrganizationId: STRANGER }],
      ['credit details', { outcome: { ...reversal.outcome, status: 'PENDING' } }],
    ] as const)('withholds review for pending evidence with %s', async (_, mismatch) => {
      respond({ items: [request] }, order, shipments, { ...pendingCase, ...mismatch });
      await visit(payer, filters);
      const row = screen.getByRole('listitem');
      expect(row).toHaveTextContent('وضعیت بازپرداخت قابل تأیید نیست');
      expect(row).not.toHaveTextContent(/در انتظار تصمیم|کیف پول|ریال/);
      expect(screen.queryByRole('link', { name: reviewName })).toBeNull();
      expectNotDisclosed(row.innerHTML, [settlement.id, transaction.id, credit, reversalId]);
      expectScopedReads(payer, queueReads);
    });

    it.each([
      ['PARTIALLY_REVERSED', reversal.outcome.grossMinor, true],
      ['REVERSED', '8900000', false],
    ] as const)(
      'opens the exact %s posting from the queue using only buyer GETs',
      async (status, grossMinor, short) => {
        jest.mocked(callGatewayWrite).mockClear();
        const applied = { ...reversal, outcome: { ...reversal.outcome, grossMinor } };
        const posting = { ...transaction, status };
        respond({ items: [request] }, order, shipments, applied, posting, settlement);
        await visit(payer, filters);
        const row = screen.getByRole('listitem');
        expect(row).toHaveTextContent(formatMoney(grossMinor));
        expect(row).toHaveTextContent('هیچ انتقال بانکی واقعی');
        const url = verifiedTransactionUrl(RETURN_ID, row);
        if (short) reviewLink(row, RETURN_ID);
        else expect(screen.queryByRole('link', { name: reviewName })).toBeNull();
        expectNotDisclosed(row.innerHTML, [
          reversalId,
          transaction.disputeReason,
          settlement.journalId,
        ]);

        respond(posting, settlement);
        await followTransaction(url);
        expect(screen.getByText(transaction.id)).toBeVisible();
        expect(screen.getByRole('link', { name: /مشاهدهٔ سند تسویه/ })).toHaveTextContent(
          settlement.id,
        );
        linkedReturn();
        expectScopedReads(payer, [...verifiedQueueReads, transactionPath, settlementPath]);
      },
    );

    function expectQueueCreditWithoutTransaction(): void {
      const row = screen.getByRole('listitem');
      expect(row).toHaveTextContent(credit);
      reviewLink(row, RETURN_ID);
      expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
      expectNotDisclosed(row.innerHTML, [
        '/transactions/',
        'returnOrigin',
        transaction.id,
        STRANGER,
      ]);
    }

    it.each([
      ['a different transaction', { id: 'TXN-2' }],
      ['a foreign buyer', { organizationId: STRANGER }],
      ['a foreign supplier', { counterpartyOrganizationId: STRANGER }],
      ['another order', { sourceReference: second.orderId }],
      ['a different amount', { grossAmountMinor: '1', netAmountMinor: '1' }],
      ['an unreversed payment', { status: 'SETTLED' }],
      ['a missing posting', { settlement: null }],
    ] as const)('keeps only the short-refund review for %s', async (_, patch) => {
      respond({ items: [request] }, order, shipments, reversal, { ...transaction, ...patch });
      await visit(payer, filters);
      expectQueueCreditWithoutTransaction();
      expectScopedReads(payer, [...queueReads, transactionPath]);
    });

    it.each([
      ['no journal', { journalId: null }],
      ['a different transaction', { transactionId: 'TXN-2' }],
      ['a foreign supplier', { payeeOrganizationId: STRANGER }],
    ] as const)('omits the queue transaction when the settlement has %s', async (_, patch) => {
      respond({ items: [request] }, order, shipments, reversal, transaction, {
        ...settlement,
        ...patch,
      });
      await visit(payer, filters);
      expectQueueCreditWithoutTransaction();
      expectScopedReads(payer, verifiedQueueReads);
    });

    it('keeps a short credit available when a transaction read fails or the page is disabled', async () => {
      respond({ items: [request] }, order, shipments, reversal);
      gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'posting-unavailable'));
      await visit(payer, filters);
      expectQueueCreditWithoutTransaction();
      expect(document.body.innerHTML).not.toContain('posting-unavailable');

      respond({ items: [request] }, order, shipments, reversal);
      await jest.mocked(provincePageEnabled).withImplementation(
        (href) => href !== '/transactions',
        async () => visit(payer, filters),
      );
      expectQueueCreditWithoutTransaction();
      expectScopedReads(payer, [...queueReads, transactionPath, ...queueReads]);
    });

    it('does not infer a queue transaction from a legacy credit without a reversal reference', async () => {
      const outcome = { status: 'APPLIED', grossMinor: reversal.outcome.grossMinor };
      respond({ items: [request] }, order, shipments, { ...reversal, outcome });
      await visit(payer, filters);
      expectQueueCreditWithoutTransaction();
      expectScopedReads(payer, queueReads);
    });

    async function openQueueLink(): Promise<URL> {
      jest.mocked(callGatewayWrite).mockClear();
      respond({ items: [request] }, order, shipments);
      gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'refund-unavailable'));
      await visit(payer, filters);
      screen.getByRole<HTMLInputElement>('textbox', { name: 'شناسهٔ سفارش' }).value =
        second.orderId;
      const row = screen.getByRole<HTMLAnchorElement>('link', { name: new RegExp(RETURN_ID) });
      const retry = screen.getByRole<HTMLAnchorElement>('link', { name: refreshName });
      expect(row.href).toBe(retry.href);
      expectScopedReads(payer, [listPath, ...evidence.slice(1)]);
      gateway.mockClear();
      const url = new URL(retry.href);
      expect(url.searchParams.get('returnQueue')).toBeTruthy();
      return url;
    }

    it('restores the second page after refund review and recovers an empty cursor with GETs', async () => {
      const url = await openQueueLink();
      respond(request, order, shipments, { ...reversal, outcome: { status: 'PENDING' } });
      await detail(payer, url);
      expect(link(backToReturns)).toEqual(filters);
      const refresh = submitGet(refreshName, `/returns/${RETURN_ID}`);
      expect([...refresh.searchParams]).toEqual([...url.searchParams]);
      await verifyRecovery(refresh, evidence);
      const back = link(backToReturns);
      expect(back).toEqual(filters);
      respond({ items: [] });
      await visit(payer, back);
      const first = link(firstPage);
      expect(first).toEqual({
        ctx: filters.ctx,
        role: 'BUYER',
        status: 'RESOLVED',
        orderId: ORDER_ID,
      });
      respond({ items: [] });
      await visit(payer, first);
      expect(screen.queryByRole('link', { name: firstPage })).toBeNull();
      expectScopedReads(payer, [...evidence, ...detailReads, listPath, firstPath]);
    });

    it.each([second.id, '//foreign.invalid/private-value'])(
      'offers the filtered first page instead of following a stuck or invalid cursor %s',
      async (nextCursor) => {
        jest.mocked(callGatewayWrite).mockClear();
        const base = { ...filters, status: 'REQUESTED' };
        respond({ items: [REQUESTED], nextCursor });
        await visit(payer, base);
        expect(screen.queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();
        expect(link(firstPage)).toEqual({
          ctx: base.ctx,
          role: base.role,
          status: base.status,
          orderId: base.orderId,
        });
        expect(document.body.innerHTML).not.toContain('foreign.invalid');
        expectScopedReads(payer, [listPath.replace('RESOLVED', 'REQUESTED')]);
      },
    );

    it('drops the old queue when the same buyer loses the refund role', async () => {
      const url = await openQueueLink();
      respond(request, order, shipments);
      await detail(buyer, url);
      expect(link(backToReturns)).toEqual({});
      expectNotDisclosed(document.body.innerHTML, [second.id, settlement.id, credit]);
      expectScopedReads(buyer, evidence.slice(0, 3));
    });

    it('does not reuse a queue on a different return for the same order', async () => {
      const url = await openQueueLink();
      const sibling = resolvedRow(8).id;
      url.pathname = `/returns/${sibling}`;
      respond({ ...REQUESTED, id: sibling }, order, { items: [] });
      await detail(payer, url);
      expect(link(backToReturns)).toEqual({});
      expect([...submitGet(refreshReturnName, url.pathname).searchParams]).toEqual([
        ['ctx', pageContext(payer)],
      ]);
      expectScopedReads(
        payer,
        evidence.slice(0, 3).map((path) => path.replace(RETURN_ID, sibling)),
      );
    });

    it('does not carry a queue into a new session for the same user and roles', async () => {
      const url = await openQueueLink();
      const renewed = { ...payer, csrfToken: 'new-test-session' };
      url.searchParams.set('ctx', pageContext(renewed));
      respond(AUTHORIZED, order, { items: [] });
      await detail(renewed, url);
      expect(link(backToReturns)).toEqual({});
      expect([...submitGet(refreshReturnName, url.pathname).searchParams]).toEqual([
        ['ctx', pageContext(renewed)],
      ]);
      expectScopedReads(renewed, evidence.slice(0, 3));
    });

    it.each([401, 403, 404])(
      'discards the queue when the detail read returns %i',
      async (status) => {
        const url = await openQueueLink();
        gateway.mockRejectedValueOnce(new GatewayRequestError(status, 'detail-denied'));
        await detail(payer, url);
        expect(link(backToReturns)).toEqual({});
        expect(screen.queryByRole('button', { name: retryName })).toBeNull();
        if (status === 401) expect(screen.getByText(/دوباره وارد شوید/)).toBeVisible();
        expectNotDisclosed(document.body.innerHTML, [
          RETURN_ID,
          ORDER_ID,
          second.id,
          settlement.id,
          credit,
          url.searchParams.get('returnQueue') ?? '',
        ]);
        expectScopedReads(payer, evidence.slice(0, 1));
      },
    );

    it.each(['returnQueue', 'returnTo'])('rejects a foreign destination in %s', async (key) => {
      const url = await openQueueLink();
      url.searchParams.set(key, '//foreign.invalid/private-value');
      respond(request, order, shipments, { ...reversal, outcome: { status: 'PENDING' } });
      await detail(payer, url);
      expect(link(backToReturns)).toEqual({});
      submitRefresh();
      expectNotDisclosed(document.body.innerHTML, ['foreign.invalid', 'private-value', second.id]);
      expectScopedReads(payer, evidence);
    });

    function submitFilteredPage(label: string): Record<string, string> {
      // Changing the search draft must not change the page being retried.
      screen.getByRole<HTMLInputElement>('textbox', { name: 'شناسهٔ سفارش' }).value =
        second.orderId;
      const url = submitGet(label, '/returns');
      expect([...url.searchParams]).toHaveLength(Object.keys(filters).length);
      const submitted = Object.fromEntries(url.searchParams);
      expect(submitted).toEqual(filters);
      return submitted;
    }

    async function retryAfterListOutage(): Promise<Record<string, string>> {
      jest.mocked(callGatewayWrite).mockClear();
      gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'list-unavailable'));
      await visit(payer, { ...filters, orderId: ` ${ORDER_ID} `, cursor: ` ${second.id} ` });
      expect(screen.getByRole('alert')).toHaveTextContent('list-unavailable');
      expect(screen.queryByRole('listitem')).toBeNull();
      expect(document.body).not.toHaveTextContent(/ریال/);
      expect(gateway.mock.calls.map(([call]) => call.path)).toEqual([listPath]);
      return submitFilteredPage(retryListName);
    }

    it('retries the filtered page and opens the matching return’s verified refund with GETs', async () => {
      const params = await retryAfterListOutage();
      respond({ items: [request] }, order, shipments, reversal, transaction, settlement);
      await visit(payer, params);
      expect(screen.queryByRole('button', { name: retryListName })).toBeNull();
      const row = screen.getByRole('listitem');
      expect(row).toHaveTextContent(RETURN_ID);
      expect(row).toHaveTextContent(credit);
      expect(row).toHaveTextContent('هیچ انتقال بانکی واقعی');
      reviewLink(row, RETURN_ID);
      const anchor = screen.getByRole<HTMLAnchorElement>('link', { name: new RegExp(RETURN_ID) });
      const url = new URL(anchor.href);
      expect(url.origin).toBe(window.location.origin);
      expect(url.pathname).toBe(`/returns/${RETURN_ID}`);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        ctx: pageContext(payer),
        returnQueue: expect.any(String),
      });
      await verifyRecovery(url, [listPath, ...verifiedQueueReads]);
      expect(link(backToReturns)).toEqual(filters);
    });

    it.each([
      ['changed organization', payee, null, /بازنشانی فیلترها/],
      ['expired credentials', payer, 401, /دسترسی ندارید/],
      ['denied role', payer, 403, /در اختیار نقش شما نیست/],
      ['missing organization', payer, 404, /نشست سازمان فعالی ندارد/],
    ] as const)(
      'withholds records and refund reads on list retry with %s',
      async (_, actor, status, message) => {
        const params = await retryAfterListOutage();
        if (status) gateway.mockRejectedValueOnce(new GatewayRequestError(status, 'list-denied'));
        await visit(actor, params);
        expect(screen.getByText(message)).toBeVisible();
        expect(screen.queryByRole('button', { name: retryListName })).toBeNull();
        expect(screen.queryByRole('listitem')).toBeNull();
        expectNotDisclosed(document.body.innerHTML, [
          ORDER_ID,
          second.id,
          RETURN_ID,
          settlement.id,
          credit,
        ]);
        expectScopedReads(payer, status ? [listPath, listPath] : [listPath]);
      },
    );

    function resolvedRow(index: number): typeof request {
      return {
        ...request,
        id: `RET_${String(index).padStart(26, '0')}`,
        returnShipmentId: `RSP_${String(index).padStart(26, '0')}`,
        lines: request.lines.map((line) => ({ ...line, quantity: 1 })),
      };
    }

    function shipmentsFor(row: typeof request): typeof shipments {
      return {
        items: shipments.items.map((shipment) => ({
          ...shipment,
          id: row.returnShipmentId,
          returnRequestId: row.id,
          lines: shipment.lines.map((line) => ({ ...line, expectedQuantity: 1 })),
        })),
      };
    }

    it('keeps two resolved returns distinct when they open the same order transaction', async () => {
      const first = await appliedTransaction();
      const row = resolvedRow(2);
      const applied = {
        ...reversal,
        returnRequestId: row.id,
        outcome: { ...reversal.outcome, reversalId: 'SRV_' + 'D'.repeat(26) },
      };
      const shipment = shipmentsFor(row);
      respond({ items: [row] }, order, shipment, applied, transaction, settlement);
      await visit(payer, filters);
      const entry = screen.getByRole<HTMLAnchorElement>('link', { name: new RegExp(row.id) });
      respond(row, order, shipment, applied, transaction, settlement);
      await detail(payer, new URL(entry.href));
      const sibling = verifiedTransactionUrl(row.id);

      respond(transaction, settlement, transaction, settlement);
      await followTransaction(first);
      linkedReturn();
      await followTransaction(sibling);
      linkedReturn(row.id);
      const reads = detailReads.map((path) => path.replace(RETURN_ID, row.id));
      expectScopedReads(payer, [
        listPath,
        ...reads.slice(1),
        ...reads,
        transactionPath,
        settlementPath,
        transactionPath,
        settlementPath,
      ]);
    });

    it('rechecks the filtered cursor with GETs and replaces stale credit with fresh per-row evidence', async () => {
      jest.mocked(callGatewayWrite).mockClear();
      const items = [resolvedRow(1), resolvedRow(2), resolvedRow(3)];
      const nextCursor = resolvedRow(4).id;
      const page = { items, nextCursor };
      const reads = [
        listPath,
        `/v1/orders/${ORDER_ID}`,
        ...items.map((row) => `/v1/return-shipments?returnRequestId=${row.id}&limit=50`),
        ...items.map((row) => `/v1/settlements/${settlement.id}/returns/${row.id}`),
        transactionPath,
        settlementPath,
      ];
      const unavailable = new GatewayRequestError(503, 'refund-unavailable');
      respond(page, order, ...items.map(shipmentsFor));
      gateway.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
      respond({ ...reversal, returnRequestId: items[2].id }, transaction, settlement);
      await visit(payer, filters);
      expect(screen.getAllByText(/وضعیت بازپرداخت قابل تأیید نیست/)).toHaveLength(2);
      expect(screen.getAllByRole('listitem')[2]).toHaveTextContent(credit);
      reviewLink(screen.getAllByRole('listitem')[2], items[2].id);
      verifiedTransactionUrl(items[2].id, screen.getAllByRole('listitem')[2]);

      const params = submitFilteredPage(refreshListName);
      const confirmed = { ...reversal, returnRequestId: items[0].id };
      const pending = { ...reversal, returnRequestId: items[1].id, outcome: { status: 'PENDING' } };
      respond(page, order, ...items.map(shipmentsFor), confirmed, pending);
      gateway.mockRejectedValueOnce(unavailable);
      respond(transaction, settlement);
      await visit(payer, params);
      const rows = screen.getAllByRole('listitem');
      expect(rows).toHaveLength(items.length);
      items.forEach((row, index) => expect(rows[index]).toHaveTextContent(row.id));
      expect(rows[0]).toHaveTextContent(credit);
      expect(rows[0]).toHaveTextContent('هیچ انتقال بانکی واقعی');
      expect(rows[1]).toHaveTextContent('بازپرداخت در انتظار تصمیم');
      expect(rows[2]).toHaveTextContent('وضعیت بازپرداخت قابل تأیید نیست');
      for (const row of rows.slice(1)) expect(row).not.toHaveTextContent(/کیف پول|ریال/);
      expect(
        screen.getByRole('radio', { name: /وضعیت بازپرداخت.*قابل تأیید نیست.*۱/ }),
      ).toBeVisible();
      expect(link('صفحهٔ بعد')).toEqual({ ...filters, cursor: nextCursor });
      reviewLink(rows[0], items[0].id, 2);
      reviewLink(rows[1], items[1].id, 2);
      verifiedTransactionUrl(items[0].id, rows[0]);
      expect(screen.getAllByRole('link', { name: transactionName })).toHaveLength(1);
      expectNotDisclosed(document.body.innerHTML, ['refund-unavailable']);

      const retry = submitFilteredPage(refreshListName);
      respond(page, order, ...items.map(shipmentsFor), confirmed, pending, {
        ...pending,
        returnRequestId: items[2].id,
      });
      respond(transaction, settlement);
      await visit(payer, retry);
      expect(screen.getAllByText(/بازپرداخت در انتظار تصمیم/)).toHaveLength(2);
      const refreshed = screen.getAllByRole('listitem');
      items.forEach((item, index) => reviewLink(refreshed[index], item.id, items.length));
      expect(screen.queryByRole('button', { name: refreshListName })).toBeNull();
      expectScopedReads(payer, [...reads, ...reads, ...reads]);
    });

    async function recheckAfterUnavailableRefund(): Promise<Record<string, string>> {
      jest.mocked(callGatewayWrite).mockClear();
      respond({ items: [request] }, order, shipments);
      gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'refund-unavailable'));
      await visit(payer, filters);
      expectNotDisclosed(document.body.innerHTML, [settlement.id, credit, reversalId]);
      expect(screen.queryByRole('link', { name: reviewName })).toBeNull();
      const params = submitFilteredPage(refreshListName);
      expectScopedReads(payer, [listPath, ...evidence.slice(1)]);
      gateway.mockClear();
      return params;
    }

    it('reviews a recovered credit and retries the same signed settlement using only GETs', async () => {
      const params = await recheckAfterUnavailableRefund();
      respond({ items: [request] }, order, shipments, reversal, transaction, settlement);
      await visit(payer, params);
      expect(screen.getAllByText(credit)).toHaveLength(1);
      const url = reviewLink(screen.getByRole('listitem'), RETURN_ID);

      gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'settlement-unavailable'));
      show(await follow(url));
      expect(screen.queryByText(credit)).toBeNull();
      const retry = screen.getByRole<HTMLAnchorElement>('link', {
        name: 'تلاش دوباره برای خواندن تسویه',
      });
      const retryUrl = new URL(retry.href);
      expect(retryUrl.origin).toBe(url.origin);
      expect(retryUrl.pathname).toBe(url.pathname);
      expect(Object.fromEntries(retryUrl.searchParams)).toEqual(
        Object.fromEntries(url.searchParams),
      );

      respond(settlement, null, request, order, shipments, reversal);
      show(await follow(retryUrl));
      expect(screen.getByText(RETURN_ID)).toBeVisible();
      expect(screen.getByText(credit)).toBeVisible();
      expect(screen.getByText(/در این تسویهٔ نمایشی/)).toHaveTextContent('هیچ انتقال بانکی واقعی');
      expectScopedReads(payer, [
        ...verifiedQueueReads,
        settlementPath,
        settlementPath,
        transactionPath,
        ...evidence,
      ]);
    });

    it('rejects substitution of the return, settlement or organization before a review read', async () => {
      respond({ items: [request] }, order, shipments, reversal, transaction, settlement);
      await visit(payer, filters);
      const url = reviewLink(screen.getByRole('listitem'), RETURN_ID);
      expectScopedReads(payer, verifiedQueueReads);
      gateway.mockClear();

      const changedReturn = new URL(url.href);
      changedReturn.searchParams.set('returnId', second.id);
      await expect(follow(changedReturn)).rejects.toThrow('NEXT_REDIRECT');
      const changedSettlement = new URL(url.href);
      changedSettlement.pathname = `/settlements/STL_${'A'.repeat(26)}`;
      await expect(follow(changedSettlement)).rejects.toThrow('NEXT_REDIRECT');
      jest.mocked(currentSession).mockResolvedValue(payee);
      url.searchParams.set('ctx', pageContext(payee));
      await expect(follow(url)).rejects.toThrow('NEXT_REDIRECT');
      expectScopedReads(payee, []);
    });

    it('rejects a refund recheck after switching organization before making any reads', async () => {
      const params = await recheckAfterUnavailableRefund();
      await visit(payee, params);
      expect(screen.getByText(/بازنشانی فیلترها/)).toBeVisible();
      expectNotDisclosed(document.body.innerHTML, [ORDER_ID, second.id, RETURN_ID, credit]);
      expectScopedReads(payee, []);
    });

    it('rechecks settlement access when the buyer’s roles change', async () => {
      const params = await recheckAfterUnavailableRefund();
      respond({ items: [request] });
      await visit(buyer, params);
      expect(screen.getByRole('listitem')).not.toHaveTextContent(/بازپرداخت|کیف پول|ریال/);
      expect(document.querySelector('a[href^="/settlements/"]')).toBeNull();
      expectNotDisclosed(document.body.innerHTML, [settlement.id, transaction.id, credit]);
      expect(screen.queryByRole('button', { name: refreshListName })).toBeNull();
      expectScopedReads(buyer, [listPath]);
    });

    it.each([
      { buyerOrganizationId: STRANGER, supplierOrganizationId: BUYER },
      { buyerOrganizationId: BUYER, supplierOrganizationId: STRANGER },
    ])('stops a recheck at an order with mismatched parties %j', async (parties) => {
      const params = await recheckAfterUnavailableRefund();
      respond({ items: [request] }, { ...order, ...parties });
      await visit(payer, params);
      const row = screen.getByRole('listitem');
      expect(row).toHaveTextContent('وضعیت بازپرداخت قابل تأیید نیست');
      expect(row).not.toHaveTextContent(/کیف پول|ریال/);
      expectScopedReads(payer, [listPath, `/v1/orders/${ORDER_ID}`]);
    });

    async function visitResolvedRows(
      evidence: readonly Record<string, unknown>[],
      expectPosting = true,
    ): Promise<(typeof request)[]> {
      const items = evidence.map((_, index) => resolvedRow(index));
      const responses = new Map<string, unknown>([
        ['/v1/returns?role=BUYER&limit=20', { items: [...items, REQUESTED] }],
        [`/v1/orders/${ORDER_ID}`, order],
      ]);
      if (expectPosting) {
        responses.set(transactionPath, transaction);
        responses.set(settlementPath, settlement);
      }
      items.forEach((row, index) => {
        responses.set(`/v1/return-shipments?returnRequestId=${row.id}&limit=50`, shipmentsFor(row));
        responses.set(`/v1/settlements/${settlement.id}/returns/${row.id}`, {
          ...evidence[index],
          returnRequestId: row.id,
        });
      });
      gateway.mockImplementation(async ({ path }) => ({
        data: responses.get(path),
        correlationId: 'fixture',
      }));

      await visit(payer, { ctx: pageContext(payer), role: 'BUYER' });
      expect(gateway.mock.calls.map(([call]) => call.path).sort()).toEqual(
        [...responses.keys()].sort(),
      );
      for (const [{ method, credential }] of gateway.mock.calls) {
        expect(method ?? 'GET').toBe('GET');
        expect(credentialHeaders(credential)['x-organization-id']).toBe(BUYER);
      }
      expect(callGatewayWrite).not.toHaveBeenCalled();
      return items;
    }

    it('keeps distinct credits and signed return lookups on one settlement', async () => {
      const siblingId = 'SRV_' + 'D'.repeat(26);
      const sibling = { status: 'APPLIED', grossMinor: '2210000', reversalId: siblingId };
      const items = await visitResolvedRows([reversal, { ...reversal, outcome: sibling }]);
      const [first, second] = screen.getAllByRole('listitem');
      expect(first).toHaveTextContent(credit);
      expect(second).toHaveTextContent(formatMoney(sibling.grossMinor));
      const original = reviewLink(first, items[0].id, 2);
      const other = reviewLink(second, items[1].id, 2);
      expect(other.searchParams.get('lookup')).not.toBe(original.searchParams.get('lookup'));
      expect(document.body.innerHTML).not.toContain(siblingId);
      const firstUrl = verifiedTransactionUrl(items[0].id, first);
      const secondUrl = verifiedTransactionUrl(items[1].id, second);
      gateway.mockClear();
      await followTransaction(firstUrl);
      linkedReturn(items[0].id);
      await followTransaction(secondUrl);
      linkedReturn(items[1].id);
      expectScopedReads(payer, [transactionPath, settlementPath, transactionPath, settlementPath]);
    });

    it.each([0, 3])(
      'withholds both credits and links for a repeated reversal with %i intervening rows',
      async (gap) => {
        const items = await visitResolvedRows(
          [reversal, ...Array.from({ length: gap }, () => pendingCase), reversal],
          false,
        );
        expect(screen.getAllByText(/وضعیت بازپرداخت قابل تأیید نیست/)).toHaveLength(2);
        expect(screen.queryAllByText(/بازپرداخت در انتظار تصمیم/)).toHaveLength(gap);
        const rows = screen.getAllByRole('listitem');
        for (const row of [rows[0], rows[gap + 1]]) {
          expectNotDisclosed(row.innerHTML, [settlement.id, 'lookup']);
          expect(within(row).queryByRole('link', { name: reviewName })).toBeNull();
        }
        items.slice(1, -1).forEach((item, index) => reviewLink(rows[index + 1], item.id, gap));
        expectNotDisclosed(document.body.innerHTML, [
          credit,
          reversalId,
          transaction.id,
          'returnOrigin',
        ]);
        expect(screen.queryAllByRole('link', { name: reviewName })).toHaveLength(gap);
        expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
      },
    );

    it('binds each outcome to its own row and discloses only verified simulated credit', async () => {
      const items = await visitResolvedRows([
        reversal,
        pendingCase,
        { ...reversal, outcome: { status: 'REJECTED' } },
        { ...reversal, outcome: { status: 'UNLINKED' } },
        { ...reversal, transactionId: 'other-transaction' },
        { ...reversal, payerOrganizationId: STRANGER },
        { ...reversal, outcome: { status: 'APPLIED', grossMinor: '8900001' } },
      ]);
      const rows = screen.getAllByRole('listitem');
      expect(rows).toHaveLength(items.length + 1);
      expect(rows[0]).toHaveTextContent(credit);
      expect(document.body.innerHTML).not.toContain(reversalId);
      expect(rows[0]).toHaveTextContent('تسویهٔ نمایشی');
      expect(rows[0]).toHaveTextContent('هیچ انتقال بانکی واقعی');
      expect(screen.getByRole('radio', { name: /اعتبار کمتر از ارزش.*۱/ })).toBeVisible();
      expect(screen.getByRole('radio', { name: /پیگیری بازپرداخت.*۶/ })).toBeVisible();
      expect(rows[1]).toHaveTextContent('بازپرداخت در انتظار تصمیم');
      expect(rows[2]).toHaveTextContent('بازپرداخت رد شده');
      expect(rows[3]).toHaveTextContent('پروندهٔ بازپرداختی در تسویه ثبت نشده');
      for (const row of rows.slice(4, -1)) {
        expect(row).toHaveTextContent('وضعیت بازپرداخت قابل تأیید نیست');
      }
      expect(rows.at(-1)).not.toHaveTextContent(/بازپرداخت/);
      for (const row of rows.slice(1)) expect(row).not.toHaveTextContent(/کیف پول|ریال|اعتبار/);
      expect(document.body).not.toHaveTextContent(formatMoney('8900000'));
      reviewLink(rows[0], items[0].id, 2);
      reviewLink(rows[1], items[1].id, 2);
      verifiedTransactionUrl(items[0].id, rows[0]);
      expectNotDisclosed(rows[1].innerHTML, [transaction.id, 'returnOrigin']);
      for (const row of rows.slice(2)) {
        expectNotDisclosed(row.innerHTML, [settlement.id, transaction.id, 'returnOrigin']);
      }
    });

    it.each([
      ['supplier administrator', payee, 'SUPPLIER'],
      ['buyer without settlement access', buyer, 'BUYER'],
      [
        'buyer with oversight role',
        {
          ...payer,
          accessToken: actingAccessToken(BUYER, ['AUDITOR', 'ORGANIZATION_ADMIN']),
        },
        'BUYER',
      ],
    ] as const)('does not request or show financial details for %s', async (_, actor, role) => {
      respond({ items: [request] });
      await visit(actor, { ctx: pageContext(actor), role });
      const row = screen.getByRole('listitem');
      expect(row).toHaveTextContent(RETURN_ID);
      expect(row).not.toHaveTextContent(/بازپرداخت|تسویه|کیف پول|ریال/);
      expectNotDisclosed(row.innerHTML, [
        settlement.id,
        transaction.id,
        'returnOrigin',
        reversalId,
      ]);
      expect(document.querySelector('a[href^="/settlements/"]')).toBeNull();
      expect(screen.queryByText(/اعتبار کمتر از ارزش/)).toBeNull();
      expect(row).not.toHaveAttribute('data-below-received');
      expectScopedReads(actor, [`/v1/returns?role=${role}&limit=${RETURNS_PER_PAGE}`]);
    });

    it('keeps verified credit visible if another order read fails', async () => {
      respond({ items: [request, { ...resolvedRow(2), orderId: second.orderId }] }, order);
      gateway.mockRejectedValueOnce(new Error('unavailable'));
      respond(shipments, reversal, transaction, settlement);
      await visit(payer, {});
      const rows = screen.getAllByRole('listitem');
      expect(rows[0]).toHaveTextContent(credit);
      verifiedTransactionUrl(RETURN_ID, rows[0]);
      expect(rows[1]).toHaveTextContent('وضعیت بازپرداخت قابل تأیید نیست');
      expect(rows[1]).not.toHaveTextContent(/کیف پول|ریال/);
    });

    it('does not verify two returns claiming the same shipment', async () => {
      respond({ items: [request, { ...request, id: second.id }] });
      await visit(payer, {});
      expect(screen.getAllByText(/وضعیت بازپرداخت قابل تأیید نیست/)).toHaveLength(2);
      expect(document.querySelector('a[href^="/settlements/"]')).toBeNull();
      expectNotDisclosed(document.body.innerHTML, [settlement.id, transaction.id, credit]);
      expectScopedReads(payer, [`/v1/returns?role=BUYER&limit=${RETURNS_PER_PAGE}`]);
    });

    it('refuses a foreign buyer row before reading supporting evidence', async () => {
      respond({ items: [{ ...request, buyerOrganizationId: STRANGER }] });
      await visit(payer, {});
      expect(screen.queryByRole('listitem')).toBeNull();
      expect(screen.queryByRole('button', { name: retryListName })).toBeNull();
      expect(gateway).toHaveBeenCalledTimes(1);
    });

    it('does not follow a shipment cursor or accept a partial page', async () => {
      respond({ items: [request] }, order, { ...shipments, nextCursor: 'more' });
      await visit(payer, {});
      expect(screen.getByRole('listitem')).toHaveTextContent('وضعیت بازپرداخت قابل تأیید نیست');
      expect(gateway).toHaveBeenCalledTimes(3);
    });

    it('bounds extra reads even if marketplace returns an oversized page', async () => {
      const items = Array.from({ length: RETURNS_PER_PAGE + 1 }, (_, index) => resolvedRow(index));
      respond({ items }, order);
      gateway.mockResolvedValue({ data: { items: [] }, correlationId: 'fixture' });
      await visit(payer, {});
      expect(gateway).toHaveBeenCalledTimes(2 + RETURNS_PER_PAGE);
      expect(screen.getAllByText(/وضعیت بازپرداخت قابل تأیید نیست/)).toHaveLength(items.length);
    });
  });

  async function detail(session: WebSession, url?: URL): Promise<void> {
    jest.mocked(currentSession).mockResolvedValue(session);
    show(
      await ReturnPage({
        params: Promise.resolve({ id: url ? url.pathname.slice('/returns/'.length) : RETURN_ID }),
        searchParams: Promise.resolve(url ? Object.fromEntries(url.searchParams) : {}),
      }),
    );
  }

  function submitGet(label: string, path: string): URL {
    const button = screen.getByRole<HTMLButtonElement>('button', { name: label });
    const form = button.form;
    if (!form) throw new Error('Missing return refresh form');
    expect(form.method).toBe('get');
    expect(form).toHaveAttribute('rel', 'noreferrer');
    expect(button).not.toHaveAttribute('formaction');
    expect(button).not.toHaveAttribute('formmethod');
    const submit = jest.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submit);
    button.click();
    expect(submit).toHaveBeenCalledTimes(1);

    const url = new URL(form.action);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toBe(path);
    expect(url.search).toBe('');
    new FormData(form, button).forEach((value, key) => url.searchParams.append(key, String(value)));
    return url;
  }

  function submitRefresh(label = refreshName): URL {
    const url = submitGet(label, `/returns/${RETURN_ID}`);
    expect([...url.searchParams]).toEqual([['ctx', pageContext(payer)]]);
    return url;
  }

  describe('wallet order payment → return → refreshed refund review', () => {
    const wallet = {
      id: 'WLT-A',
      organizationId: BUYER,
      currency: 'IRR',
      status: 'ACTIVE',
      ledgerBalanceMinor: '0',
      pendingBalanceMinor: '0',
      availableBalanceMinor: '0',
      createdAt: resolvedAt,
      updatedAt: resolvedAt,
    };
    const provider = { provider: 'mock', simulated: true };
    const empty = { items: [] };
    const pending = { ...reversal, outcome: { status: 'PENDING' } };
    const original = { ...transaction, status: 'SETTLED' };
    const walletPath = '/v1/wallets/me?currency=IRR';
    const holdsPath = '/v1/wallets/WLT-A/holds';
    const providerPath = '/v1/wallets/provider';
    const reviewReads = [
      walletPath,
      holdsPath,
      providerPath,
      transactionPath,
      settlementPath,
      `/v1/returns?role=BUYER&limit=100&orderId=${ORDER_ID}`,
      ...evidence.slice(1),
    ];
    const openReview = 'بررسی بازپرداخت سفارش';
    const openReturn = 'مشاهدهٔ جزئیات بازگشت کالا';
    const back = 'بازگشت به کیف پول و بررسی دوبارهٔ بازپرداخت';
    const unavailable = /بازپرداختی برای این پرداخت قابل تأیید نیست/;
    const sibling = { ...request, id: second.id, returnShipmentId: 'RSP_' + 'D'.repeat(26) };
    const siblingReversalId = 'SRV_' + 'D'.repeat(26);
    const siblingCredit = { ...reversal.outcome, reversalId: siblingReversalId };
    const siblingShipments = {
      items: shipments.items.map((row) => ({
        ...row,
        id: sibling.returnShipmentId,
        returnRequestId: sibling.id,
      })),
    };
    const postingReads = reviewReads.slice(3);
    const pairReads = [
      ...postingReads.slice(0, -2),
      ...postingReads.slice(-2).flatMap((path) => [path.replace(RETURN_ID, sibling.id), path]),
    ];

    beforeEach(() => {
      jest.mocked(callGatewayWrite).mockClear();
      useUnresolvedStore(memoryUnresolvedStore());
    });
    afterEach(() => useUnresolvedStore());

    function follow(label: string, path: string): URL {
      const anchor = screen.getByRole<HTMLAnchorElement>('link', { name: label });
      expect(anchor).toHaveAttribute('referrerpolicy', 'no-referrer');
      const url = new URL(anchor.href);
      expect(url.origin).toBe(window.location.origin);
      expect(url.pathname).toBe(path);
      expect([...url.searchParams.keys()].sort()).toEqual(['ctx', 'walletRefund']);
      expect(url.searchParams.get('ctx')).toBe(pageContext(payer));
      if (path === '/wallet') expect(url.hash).toBe('#payment-history');
      return url;
    }

    async function showWallet(url?: URL, session = payer): Promise<void> {
      jest.mocked(currentSession).mockResolvedValue(session);
      show(
        await WalletPage({
          searchParams: Promise.resolve(url ? Object.fromEntries(url.searchParams) : {}),
        }),
      );
    }

    function refundRow(id: string): HTMLElement {
      const row = screen.getByText(id).closest('li');
      if (!row) throw new Error('Missing refund row');
      return row;
    }

    function expectNoRefundTransaction(container: HTMLElement = document.body): void {
      expect(within(container).queryByRole('link', { name: transactionName })).toBeNull();
      expect(
        container.querySelector('a[href^="/transactions/"], a[href*="returnOrigin"]'),
      ).toBeNull();
      expect(document.body).not.toHaveTextContent(
        /واریز موفق|انتقال بانکی انجام شد|پرداخت بانکی موفق/,
      );
    }

    function expectNoRefundLinks(container: HTMLElement = document.body): void {
      expectNoRefundTransaction(container);
      expect(within(container).queryByRole('link', { name: reviewName })).toBeNull();
      expect(container.querySelector('a[href^="/settlements/"], a[href*="lookup="]')).toBeNull();
    }

    function pairEvidence(
      siblingOutcome: typeof reversal.outcome | typeof pending.outcome,
      record: unknown = reversal,
    ): unknown[] {
      return [
        transaction,
        settlement,
        { items: [sibling, request] },
        order,
        siblingShipments,
        shipments,
        {
          ...reversal,
          returnRequestId: sibling.id,
          outcome: siblingOutcome,
        },
        record,
      ];
    }

    async function showPair(
      url: URL,
      siblingOutcome: typeof reversal.outcome | typeof pending.outcome,
    ): Promise<void> {
      respond(wallet, empty, provider, ...pairEvidence(siblingOutcome));
      await showWallet(url);
      expectScopedReads(payer, [walletPath, holdsPath, providerPath, ...pairReads]);
      gateway.mockClear();
    }

    async function start(
      items: unknown[] = [original],
      reads: readonly string[] = [],
      ...proof: unknown[]
    ): Promise<void> {
      respond(wallet, empty, { items, nextCursor: null, hasMore: false }, provider);
      for (const data of proof) {
        if (data instanceof GatewayRequestError) gateway.mockRejectedValueOnce(data);
        else respond(data);
      }
      respond(empty);
      await showWallet();
      expectScopedReads(payer, [
        walletPath,
        holdsPath,
        '/v1/transactions?limit=20',
        providerPath,
        ...reads,
        '/v1/payment-intents?limit=11',
      ]);
      gateway.mockClear();
    }

    async function fromPayment(posted = false): Promise<URL> {
      if (posted)
        await start([transaction], [transactionPath], new GatewayRequestError(503, 'unavailable'));
      else await start();
      expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
      const url = follow(openReview, '/wallet');
      respond(
        wallet,
        empty,
        provider,
        posted ? transaction : original,
        settlement,
        { items: [request] },
        order,
        shipments,
        posted ? reversal : pending,
      );
      await showWallet(url);
      expectScopedReads(payer, reviewReads);
      gateway.mockClear();
      if (posted) {
        expect(document.body).toHaveTextContent(credit);
        settlementReviewUrl(refundRow(RETURN_ID), RETURN_ID);
        verifiedTransactionUrl();
      } else {
        expect(document.body).toHaveTextContent(/بازپرداخت در انتظار تصمیم است/);
        expect(document.body).not.toHaveTextContent(/ریال/);
        expectNoRefundLinks();
      }
      const target = follow(openReturn, `/returns/${RETURN_ID}`);
      expect(target.searchParams.get('walletRefund')).not.toBe(
        url.searchParams.get('walletRefund'),
      );
      for (const link of [url, target]) {
        const body = link.searchParams.get('walletRefund')?.split('.')[0] ?? '';
        const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as unknown;
        expect(payload).toEqual({
          exp: expect.any(Number),
          transactionId: transaction.id,
          posting: expect.any(String),
          listing: expect.any(String),
          ...(link === target ? { target: expect.any(String) } : {}),
        });
        expectNotDisclosed(JSON.stringify(payload), [
          BUYER,
          SUPPLIER,
          reversalId,
          wallet.id,
          ORDER_ID,
          RETURN_ID,
          settlement.id,
          settlement.grossAmountMinor,
          transaction.disputeReason,
        ]);
      }
      return target;
    }

    it.each([
      { before: 'PENDING', after: 'PENDING' },
      { before: 'PENDING', after: 'APPLIED' },
      { before: 'APPLIED', after: 'APPLIED' },
    ])(
      'rereads only the selected payment on return ($before → $after)',
      async ({ before, after }) => {
        const posted = before === 'APPLIED';
        const url = await fromPayment(posted);
        if (posted) {
          respond(request, order, shipments, reversal, transaction, settlement, wallet, provider);
          await detail(payer, url);
          expectScopedReads(payer, [...detailReads, walletPath, providerPath]);
        } else {
          const reads = [...evidence, walletPath, providerPath, transactionPath, settlementPath];
          respond(request, order, shipments, pending, wallet, provider, original, settlement);
          await detail(payer, url);
          const refresh = submitGet(refreshName, url.pathname);
          expect([...refresh.searchParams].sort()).toEqual([...url.searchParams].sort());
          respond(request, order, shipments, pending, wallet, provider, original, settlement);
          await detail(payer, refresh);
          expectScopedReads(payer, [...reads, ...reads]);
        }
        const review = follow(back, '/wallet');
        expect([...review.searchParams].sort()).toEqual([...url.searchParams].sort());
        gateway.mockClear();
        const applied = after === 'APPLIED';
        respond(
          wallet,
          empty,
          provider,
          applied ? transaction : original,
          settlement,
          { items: [request] },
          order,
          shipments,
          applied ? reversal : pending,
        );
        await showWallet(review);
        expectScopedReads(payer, reviewReads);
        expect(document.body).toHaveTextContent(transaction.id);
        expect(document.body).toHaveTextContent(RETURN_ID);
        expect(document.body).not.toHaveTextContent(transaction.disputeReason);
        expect(document.querySelector('form')).toBeNull();
        if (applied) {
          expect(document.body).toHaveTextContent(/ثبت سند برگشت در دفتر کل تأیید شد/);
          expect(document.body).toHaveTextContent(credit);
          verifiedTransactionUrl();
        } else {
          expect(document.body).toHaveTextContent(/بازپرداخت در انتظار تصمیم است/);
          expect(document.body).not.toHaveTextContent(/ریال|ثبت سند برگشت در دفتر کل تأیید شد/);
          expectNoRefundLinks();
        }
      },
    );

    it('opens the single posted return directly from the wallet and rechecks its origin', async () => {
      await start([transaction], pairReads, ...pairEvidence(pending.outcome));
      const target = follow(openReturn, `/returns/${RETURN_ID}`);
      expect(target.hash).toBe('#return-summary');
      expect(target.searchParams.get('walletRefund')).not.toBe(
        follow(openReview, '/wallet').searchParams.get('walletRefund'),
      );
      expectNotDisclosed(document.body.innerHTML, [
        sibling.id,
        reversalId,
        siblingReversalId,
        transaction.disputeReason,
      ]);
      expect(document.body).not.toHaveTextContent(credit);

      respond(request, order, shipments, reversal, transaction, settlement, wallet, provider);
      await detail(payer, target);
      expectScopedReads(payer, [...detailReads, walletPath, providerPath]);
      expect(document.body).toHaveTextContent(credit);
      expect(follow(back, '/wallet').searchParams.get('walletRefund')).toBe(
        target.searchParams.get('walletRefund'),
      );
    });

    it('links the other return when only its own journal was posted', async () => {
      await start([transaction], pairReads, ...pairEvidence(siblingCredit, pending));
      follow(openReturn, `/returns/${sibling.id}`);
      expect(document.body.innerHTML).not.toContain(RETURN_ID);
    });

    it('never infers a posted return from a reversed payment with two pending decisions', async () => {
      await start([transaction], pairReads, ...pairEvidence(pending.outcome, pending));
      follow(openReview, '/wallet');
      expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
    });

    it('keeps the verified row isolated and skips further batches after a gateway timeout', async () => {
      const full = { ...transaction, status: 'REVERSED' };
      const items = [
        { ...transaction, id: 'TXN-2', sourceReference: 'ORD_' + 'B'.repeat(26) },
        full,
        { ...transaction, id: 'TXN-3', sourceReference: 'ORD_' + 'C'.repeat(26) },
      ];
      const now = jest.spyOn(performance, 'now').mockReturnValue(0);
      try {
        respond(wallet, empty, { items, nextCursor: null, hasMore: false }, provider);
        gateway.mockImplementationOnce(async () => {
          now.mockReturnValue(MAX_REQUEST_TIMEOUT_MS);
          throw new GatewayRequestError(504, 'timeout');
        });
        respond(full, ...pairEvidence(pending.outcome).slice(1), empty);
        await showWallet();
      } finally {
        now.mockRestore();
      }
      expectScopedReads(payer, [
        walletPath,
        holdsPath,
        '/v1/transactions?limit=20',
        providerPath,
        '/v1/transactions/TXN-2',
        ...pairReads,
        '/v1/payment-intents?limit=11',
      ]);
      const reviews = screen.getAllByRole('link', { name: openReview });
      expect(reviews).toHaveLength(items.length);
      follow(openReturn, `/returns/${RETURN_ID}`);
      expect(reviews[1]?.closest('tr')).toContainElement(
        screen.getByRole('link', { name: openReturn }),
      );
    });

    it.each([
      ['a shared journal', reversal],
      ['a legacy credit', { ...reversal, outcome: { status: 'APPLIED', grossMinor: '1' } }],
      ['a foreign buyer', { ...pending, payerOrganizationId: SUPPLIER }],
      ['a foreign transaction', { ...pending, transactionId: 'TXN-2' }],
      ['another return', { ...pending, returnRequestId: sibling.id }],
      ['a denied reversal', new GatewayRequestError(403, 'denied')],
      ['an unavailable reversal', new GatewayRequestError(503, 'unavailable')],
    ])('keeps only the order review when a sibling has %s', async (_, record) => {
      await start([transaction], pairReads, ...pairEvidence(reversal.outcome, record));
      follow(openReview, '/wallet');
      expect(document.querySelector('a[href^="/returns/"]')).toBeNull();
      expectNotDisclosed(document.body.innerHTML, [sibling.id, RETURN_ID, reversalId]);
      expect(document.body).not.toHaveTextContent(credit);
    });

    it.each([
      { status: 'REVERSED' },
      { id: 'TXN-2' },
      { organizationId: SUPPLIER },
      { counterpartyOrganizationId: BUYER },
      { sourceReference: 'other-order' },
    ])('stops at a mismatched posting %j and preserves the order review', async (different) => {
      await start([transaction], [transactionPath], { ...transaction, ...different });
      follow(openReview, '/wallet');
      expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
    });

    it('round-trips two equal wallet credits on one payment to their own returns', async () => {
      await start([transaction], pairReads, ...pairEvidence(siblingCredit));
      expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
      await showPair(follow(openReview, '/wallet'), siblingCredit);
      expect(screen.getAllByRole('link', { name: transactionName })).toHaveLength(2);
      expect(document.body).toHaveTextContent('پلتفرم به هیچ بانک یا درگاه واقعی متصل نیست');
      expectNotDisclosed(document.body.innerHTML, [
        reversalId,
        siblingReversalId,
        transaction.disputeReason,
      ]);
      function entryFor(id: string): URL {
        const row = refundRow(id);
        expect(row).toHaveTextContent(credit);
        return verifiedTransactionUrl(id, row);
      }
      const first = entryFor(RETURN_ID);
      const other = entryFor(sibling.id);
      respond(transaction, settlement, transaction, settlement);
      await followTransaction(first);
      linkedReturn(RETURN_ID);
      await followTransaction(other);
      linkedReturn(sibling.id);
      expectScopedReads(payer, [transactionPath, settlementPath, transactionPath, settlementPath]);
    });

    it('opens the matching settlement review for each equal partial refund in the wallet', async () => {
      await start([transaction], pairReads, ...pairEvidence(siblingCredit));
      await showPair(follow(openReview, '/wallet'), siblingCredit);
      const first = settlementReviewUrl(refundRow(RETURN_ID), RETURN_ID, 2);
      const other = settlementReviewUrl(refundRow(sibling.id), sibling.id, 2);

      for (const [url, selected, delivery, outcome] of [
        [first, request, shipments, reversal.outcome],
        [other, sibling, siblingShipments, siblingCredit],
      ] as const) {
        gateway.mockClear();
        respond(settlement, transaction, selected, order, delivery, {
          ...reversal,
          returnRequestId: selected.id,
          outcome,
        });
        await openSettlementReview(url);
        expect(screen.getByText(selected.id)).toBeVisible();
        expect(screen.queryByText(selected === request ? sibling.id : RETURN_ID)).toBeNull();
        expect(screen.getByText(credit)).toBeVisible();
        expect(screen.getByText(/در این تسویهٔ نمایشی/)).toHaveTextContent(
          'هیچ انتقال بانکی واقعی',
        );
        expectScopedReads(payer, [
          settlementPath,
          transactionPath,
          ...evidence.map((path) => path.replace(RETURN_ID, selected.id)),
        ]);
      }
    });

    it('keeps the posted credit and both evidence links off the pending sibling row', async () => {
      await start([transaction], pairReads, ...pairEvidence(pending.outcome));
      await showPair(follow(openReview, '/wallet'), pending.outcome);
      const row = refundRow(sibling.id);
      expect(row).toHaveTextContent('بازپرداخت در انتظار تصمیم است');
      expect(row).not.toHaveTextContent(/ریال/);
      expectNoRefundLinks(row);
      const posted = refundRow(RETURN_ID);
      expect(posted).toHaveTextContent(credit);
      settlementReviewUrl(posted, RETURN_ID);
      verifiedTransactionUrl(RETURN_ID, posted);
    });

    it('rejects a shared reversal even when the wallet selected just one of the returns', async () => {
      const target = await fromPayment(true);
      respond(request, order, shipments, reversal, transaction, settlement, wallet, provider);
      await detail(payer, target);
      const review = follow(back, '/wallet');
      gateway.mockClear();
      await showPair(review, reversal.outcome);
      expect(screen.getByText(unavailable)).toBeVisible();
      expect(document.body).not.toHaveTextContent(credit);
      expectNoRefundLinks();
    });

    it('keeps a legacy credit visible without inferring a transaction from the amount', async () => {
      const legacy = [
        transaction,
        settlement,
        { items: [request] },
        order,
        shipments,
        {
          ...reversal,
          outcome: { status: 'APPLIED', grossMinor: reversal.outcome.grossMinor },
        },
      ];
      await start([transaction], postingReads, ...legacy);
      expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
      const review = follow(openReview, '/wallet');
      respond(wallet, empty, provider, ...legacy);
      await showWallet(review);
      expectScopedReads(payer, reviewReads);
      expect(document.body).toHaveTextContent(credit);
      settlementReviewUrl(refundRow(RETURN_ID), RETURN_ID);
      expectNoRefundTransaction();
    });

    it('does not select duplicate orders, unrelated postings, or self payments', async () => {
      await start([transaction, { ...transaction, id: 'TXN-2' }]);
      expect(screen.queryByRole('link', { name: openReview })).toBeNull();
      await start([{ ...transaction, sourceType: 'PAYMENT_INTENT' }]);
      expect(screen.queryByRole('link', { name: openReview })).toBeNull();
      await start([{ ...transaction, counterpartyOrganizationId: BUYER }]);
      expect(screen.queryByRole('link', { name: openReview })).toBeNull();
      await start([{ ...original, settledAt: 'invalid' }]);
      expect(screen.queryByRole('link', { name: openReview })).toBeNull();
      await start([{ ...original, netAmountMinor: '-1' }]);
      expect(screen.queryByRole('link', { name: openReview })).toBeNull();
    });

    it.each([{ netAmountMinor: '1' }, { settledAt: resolvedAt }])(
      'requires the posted transaction to match the selected wallet row %j',
      async (different) => {
        await start([{ ...original, ...different }]);
        const review = follow(openReview, '/wallet');
        respond(wallet, empty, provider, original);
        await showWallet(review);
        expectScopedReads(payer, reviewReads.slice(0, 4));
        expect(screen.getByText(unavailable)).toBeVisible();
        expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
        expectNoRefundLinks();
        expect(document.body).not.toHaveTextContent(/ریال/);
      },
    );

    it('rejects duplicate selections before reading the payment', async () => {
      await start();
      const selection = follow(openReview, '/wallet').searchParams.get('walletRefund') ?? '';
      respond(wallet, empty, provider);
      show(
        await WalletPage({
          searchParams: Promise.resolve({
            ctx: pageContext(payer),
            walletRefund: [selection, selection],
          }),
        }),
      );
      expectScopedReads(payer, reviewReads.slice(0, 3));
      expect(screen.getByText(unavailable)).toBeVisible();
      expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
    });

    it('rejects altered, mixed and cross-session selections before reading the payment', async () => {
      const url = await fromPayment();
      url.pathname = '/wallet';
      const mixed = new URL(url);
      mixed.searchParams.set('paymentId', 'PAY-A');
      const altered = new URL(url);
      altered.searchParams.set('walletRefund', url.searchParams.get('walletRefund') + 'x');
      for (const [selection, actor] of [
        [mixed, payer],
        [altered, payer],
        [url, { ...payer, csrfToken: 'another-login' }],
        [url, { ...payer, subject: 'USR_ANOTHER' }],
      ] as const) {
        respond(wallet, empty, provider);
        await showWallet(selection, actor);
        expectScopedReads(actor, reviewReads.slice(0, 3));
        gateway.mockClear();
        expect(screen.getByText(unavailable)).toBeVisible();
        expect(document.body).not.toHaveTextContent(transaction.id);
        expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
        expectNoRefundLinks();
      }
    });

    it('rejects a switched tenant and stops offering the link after loss of financial access', async () => {
      const url = await fromPayment();
      respond(request, order, shipments);
      await detail(buyer, url);
      expectScopedReads(buyer, evidence.slice(0, 3));
      expect(screen.queryByRole('link', { name: back })).toBeNull();
      expect(document.querySelector('[name="walletRefund"]')).toBeNull();
      expect(document.body).not.toHaveTextContent(/ریال/);
      gateway.mockClear();
      url.pathname = '/wallet';
      url.searchParams.set('ctx', pageContext(payee));
      respond({ ...wallet, organizationId: SUPPLIER }, empty, provider);
      await showWallet(url, payee);
      expectScopedReads(payee, reviewReads.slice(0, 3));
      expect(screen.getByText(unavailable)).toBeVisible();
      expect(document.body).not.toHaveTextContent(RETURN_ID);
      expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
      expectNoRefundLinks();
    });

    it('drops an expired selection when refreshing a pending return', async () => {
      const url = await fromPayment();
      const time = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000);
      try {
        respond(request, order, shipments, pending);
        await detail(payer, url);
        expectScopedReads(payer, evidence);
        expect(screen.queryByRole('link', { name: back })).toBeNull();
        submitRefresh();
      } finally {
        time.mockRestore();
      }
    });

    it('suppresses the return handoff if the wallet, payment, or settlement no longer matches', async () => {
      const url = await fromPayment();
      for (const [answers, paths] of [
        [[{ ...wallet, id: 'WLT-B' }], [walletPath]],
        [
          [wallet, { provider: 'other', simulated: false }],
          [walletPath, providerPath],
        ],
        [
          [wallet, provider, { ...original, sourceReference: second.orderId }],
          [walletPath, providerPath, transactionPath],
        ],
        [
          [wallet, provider, original, { ...settlement, transactionId: 'TXN-2' }],
          [walletPath, providerPath, transactionPath, settlementPath],
        ],
      ] as const) {
        respond(request, order, shipments, pending, ...answers);
        await detail(payer, url);
        expectScopedReads(payer, [...evidence, ...paths]);
        gateway.mockClear();
        expect(screen.queryByRole('link', { name: back })).toBeNull();
        submitRefresh();
      }
    });

    it('drops the wallet selection from the applied refund retry after a transaction outage', async () => {
      const url = await fromPayment(true);
      respond(request, order, shipments, reversal);
      gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'transaction-unavailable'));
      await detail(payer, url);
      expectCreditWithoutTransaction();
      expect(screen.queryByRole('link', { name: back })).toBeNull();
      expect(document.querySelector('[name="walletRefund"]')).toBeNull();

      await verifyRecovery(submitRefresh(refreshTransactionName), [...evidence, transactionPath]);
      expect(screen.queryByRole('link', { name: back })).toBeNull();
    });

    it('keeps independently verified credit but drops an origin with a changed posting', async () => {
      const url = await fromPayment(true);
      const changed = {
        commissionAmountMinor: '1',
        netAmountMinor: (BigInt(settlement.netAmountMinor) - 1n).toString(),
      };
      respond(
        request,
        order,
        shipments,
        reversal,
        { ...transaction, ...changed },
        { ...settlement, ...changed },
      );
      await detail(payer, url);
      expectScopedReads(payer, detailReads);
      expect(screen.getByRole('link', { name: transactionName })).toBeVisible();
      expect(document.body).toHaveTextContent(credit);
      expect(screen.queryByRole('link', { name: back })).toBeNull();
      expect(document.querySelector('[name="walletRefund"]')).toBeNull();
    });

    it('does not carry a selection into an unauthorized or different return', async () => {
      const url = await fromPayment();
      respond(request, order, shipments, pending);
      gateway.mockRejectedValueOnce(new GatewayRequestError(403, 'wallet-denied'));
      await detail(payer, url);
      expectScopedReads(payer, [...evidence, walletPath]);
      expect(screen.queryByRole('link', { name: back })).toBeNull();
      gateway.mockClear();
      url.pathname = `/returns/${second.id}`;
      respond(
        { ...request, id: second.id },
        order,
        {
          items: shipments.items.map((row) => ({ ...row, returnRequestId: second.id })),
        },
        { ...pending, returnRequestId: second.id },
      );
      await detail(payer, url);
      expectScopedReads(
        payer,
        evidence.map((path) => path.replace(RETURN_ID, second.id)),
      );
      expect(screen.queryByRole('link', { name: back })).toBeNull();
      expect(document.querySelector('[name="walletRefund"]')).toBeNull();
    });

    it('stops before reading another return on the same payment when the selection is gone', async () => {
      const url = await fromPayment();
      url.pathname = '/wallet';
      respond(wallet, empty, provider, transaction, settlement, {
        items: [{ ...request, id: second.id }],
      });
      await showWallet(url);
      expectScopedReads(payer, reviewReads.slice(0, 6));
      expect(screen.getByText(unavailable)).toBeVisible();
      expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
      expect(document.body).not.toHaveTextContent(second.id);
      expect(document.body).not.toHaveTextContent(/ریال/);
    });

    it('never restores a link if the order now belongs to a different payment', async () => {
      const url = await fromPayment();
      url.pathname = '/wallet';
      respond(
        wallet,
        empty,
        provider,
        original,
        settlement,
        { items: [request] },
        {
          ...order,
          economicTransactionId: 'TXN-2',
        },
      );
      await showWallet(url);
      expectScopedReads(payer, reviewReads.slice(0, 7));
      expect(screen.getByText(unavailable)).toBeVisible();
      expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
      expect(document.body).not.toHaveTextContent(/ریال/);
    });

    it('never restores a wallet amount when the owner denies or contradicts the reversal', async () => {
      const url = await fromPayment(true);
      respond(request, order, shipments, reversal, transaction, settlement, wallet, provider);
      await detail(payer, url);
      const review = follow(back, '/wallet');
      gateway.mockClear();
      for (const outcome of [
        null,
        { ...reversal, returnRequestId: second.id },
        { ...reversal, settlementId: 'STL_' + 'C'.repeat(26) },
        { ...reversal, transactionId: 'TXN-2' },
        { ...reversal, payerOrganizationId: STRANGER },
        { ...reversal, payeeOrganizationId: STRANGER },
        { ...reversal, simulated: false },
        { ...reversal, outcome: { status: 'REJECTED' } },
        { ...reversal, outcome: { status: 'UNLINKED' } },
        reversal,
      ]) {
        respond(
          wallet,
          empty,
          provider,
          outcome === reversal ? original : transaction,
          settlement,
          { items: [request] },
          order,
          shipments,
        );
        if (outcome) respond(outcome);
        else gateway.mockRejectedValueOnce(new GatewayRequestError(403, 'reversal-denied'));
        await showWallet(review);
        expectScopedReads(payer, reviewReads);
        gateway.mockClear();
        expect(screen.getByText(unavailable)).toBeVisible();
        expect(document.body).not.toHaveTextContent(/ریال/);
        expect(document.body).not.toHaveTextContent(RETURN_ID);
        expect(screen.queryByRole('link', { name: openReturn })).toBeNull();
        expectNoRefundLinks();
      }
    });
  });

  async function retryAfterUnavailableReturn(): Promise<URL> {
    jest.mocked(callGatewayWrite).mockClear();
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test-unavailable'));
    await detail(payer);
    expect(screen.getByText(/این درخواست بازگشت خوانده نشد/)).toBeVisible();
    expect(gateway.mock.calls.map(([call]) => call.path)).toEqual([evidence[0]]);
    expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
    expect(screen.queryByRole('link', { name })).toBeNull();
    expect(document.body.textContent).not.toContain('ریال');
    return submitRefresh(retryName);
  }

  it('rejects a return retry after switching organizations before making another read', async () => {
    const url = await retryAfterUnavailableReturn();
    await expect(detail(payee, url)).rejects.toMatchObject({
      digest: expect.stringContaining(';replace;/returns;'),
    });
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it.each([
    ['foreign or missing return', 404, /این درخواست بازگشت پیدا نشد/],
    ['forbidden role', 403, /در اختیار نقش شما نیست/],
    ['another return ID', { ...request, id: second.id }, /خوانده نشد/],
    ['foreign buyer', { ...request, buyerOrganizationId: STRANGER }, /خوانده نشد/],
  ] as const)('stops a retry before any refund lookup for %s', async (_case, result, message) => {
    const url = await retryAfterUnavailableReturn();
    if (typeof result === 'number') {
      gateway.mockRejectedValueOnce(new GatewayRequestError(result, 'test-denied'));
    } else {
      respond(result);
    }
    await detail(payer, url);
    expect(screen.getByText(message)).toBeVisible();
    expect(screen.queryByRole('button', { name: retryName })).toBeNull();
    expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
    expect(screen.queryByRole('link', { name })).toBeNull();
    expectNotDisclosed(document.body.innerHTML, [
      RETURN_ID,
      second.id,
      ORDER_ID,
      settlement.id,
      credit,
    ]);
    expect(gateway.mock.calls.map(([call]) => call.path)).toEqual([evidence[0], evidence[0]]);
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  function verifiedTransactionUrl(
    returnId = RETURN_ID,
    container: HTMLElement = document.body,
  ): URL {
    const anchor = within(container).getByRole<HTMLAnchorElement>('link', {
      name: transactionName,
    });
    expect(anchor).toBeVisible();
    expect(anchor).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(anchor.href);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toBe(`/transactions/${transaction.id}`);
    expect([...url.searchParams.keys()].sort()).toEqual(['ctx', 'returnOrigin']);
    expect(url.searchParams.get('ctx')).toBe(pageContext(payer));
    const body = url.searchParams.get('returnOrigin')?.split('.')[0];
    if (!body) throw new Error('Missing signed return origin');
    const decoded = Buffer.from(body, 'base64url').toString('utf8');
    expect(JSON.parse(decoded)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
    expectNotDisclosed(decoded, [
      returnId,
      ORDER_ID,
      BUYER,
      SUPPLIER,
      settlement.id,
      transaction.id,
      transaction.disputeReason,
      reversalId,
      reversal.outcome.grossMinor,
      transaction.grossAmountMinor,
      payer.csrfToken,
      payer.subject,
    ]);
    return url;
  }

  async function followTransaction(
    url: URL,
    session: WebSession = payer,
    query: Record<string, string | string[] | undefined> = Object.fromEntries(url.searchParams),
  ): Promise<void> {
    jest.mocked(currentSession).mockResolvedValue(session);
    show(
      await TransactionPage({
        params: Promise.resolve({ id: url.pathname.slice('/transactions/'.length) }),
        searchParams: Promise.resolve(query),
      }),
    );
  }

  function linkedReturn(returnId = RETURN_ID): URL {
    const anchor = screen.getByRole<HTMLAnchorElement>('link', { name: returnName });
    expect(anchor).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(anchor.href);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toBe(`/returns/${returnId}`);
    expect([...url.searchParams]).toEqual([['ctx', pageContext(payer)]]);
    expect(url.hash).toBe('#return-summary');
    expect(screen.getByRole('link', { name: 'بازگشت به کیف پول و تراکنش‌ها' })).toHaveAttribute(
      'href',
      '/wallet',
    );
    return url;
  }

  function expectLookupReference(): void {
    const reference = screen.getByText(reversalId);
    expect(reference).toBeVisible();
    expect(reference).toHaveAttribute('dir', 'auto');
    expect(reference.closest('.select-all')?.textContent).toBe(reversalId);
    expect(screen.getByText(/این شناسه تغییر امتیازها را تأیید نمی‌کند/)).toBeVisible();
    for (const element of document.querySelectorAll('a, form, input, button')) {
      expectNotDisclosed(element.outerHTML, [reversalId]);
    }
  }

  function expectNoReversalLookup(): void {
    expect(screen.queryByRole('link', { name: lookupName })).toBeNull();
    expect(screen.queryByRole('button', { name: copyName })).toBeNull();
    expect(document.querySelector('a[href^="/rewards"]')).toBeNull();
  }

  async function verifyRecovery(
    url: URL,
    firstReads: string[],
    posting = transaction,
  ): Promise<void> {
    respond(request, order, shipments, reversal, posting, settlement);
    await detail(payer, url);
    expect(url.href).not.toContain(reversalId);
    expectLookupReference();
    expect(screen.getByText(RETURN_ID)).toBeVisible();
    expect(link(allForOrder)).toEqual({
      ctx: pageContext(payer),
      role: 'BUYER',
      orderId: ORDER_ID,
    });
    expect(screen.getByText(credit)).toBeVisible();
    expect(screen.getByText(/در تسویهٔ نمایشی/)).toHaveTextContent('هیچ انتقال بانکی واقعی');
    expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
    expect(screen.queryByRole('button', { name: refreshTransactionName })).toBeNull();
    expect(screen.queryByRole('button', { name: retryName })).toBeNull();
    expect(screen.queryByText(/پیوند تراکنش در دسترس نیست/)).toBeNull();
    verifiedTransactionUrl();
    expectScopedReads(payer, [...firstReads, ...detailReads]);
  }

  it('recovers the same return and verified refund with scoped GETs after a primary 503', async () => {
    await verifyRecovery(await retryAfterUnavailableReturn(), evidence.slice(0, 1));
  });

  it('recovers from a temporary refund lookup failure with fresh GETs for the same return', async () => {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments);
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test-unavailable'));
    await detail(payer);
    expect(screen.getByText(/وضعیت بازپرداخت قابل تأیید نیست/)).toBeVisible();
    expectNoReversalLookup();
    expect(screen.queryByRole('link', { name })).toBeNull();
    expect(document.body.textContent).not.toContain('ریال');

    await verifyRecovery(submitRefresh(), evidence);
  });

  it('rechecks an open return through unlinked and pending evidence to one posted credit on replay', async () => {
    jest.mocked(callGatewayWrite).mockClear();
    respond(AUTHORIZED, order, { items: [] });
    await detail(payer);
    expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
    expect(screen.queryByRole('link', { name })).toBeNull();
    const initialReads = evidence.slice(0, 3);
    expectScopedReads(payer, initialReads);
    let url = submitRefresh(refreshReturnName);

    for (const [status, message] of [
      ['UNLINKED', /پروندهٔ بازپرداختی در تسویه ثبت نشده/],
      ['PENDING', /در انتظار تصمیم/],
    ] as const) {
      respond(request, order, shipments, { ...reversal, outcome: { status } });
      await detail(payer, url);
      expect(screen.getByText(message)).toBeVisible();
      expect(screen.getByText(/درخواست بازپرداخت تازه‌ای ثبت نمی‌کند/)).toBeVisible();
      expectNoReversalLookup();
      expect(screen.queryByRole('button', { name: refreshReturnName })).toBeNull();
      expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
      expectNotDisclosed(document.body.innerHTML, [
        credit,
        reversalId,
        reversal.outcome.grossMinor,
        'ریال',
        transaction.id,
      ]);
      url = submitRefresh();
    }

    const priorReads = [...initialReads, ...evidence, ...evidence];
    await verifyRecovery(url, priorReads);
    expect(screen.getByText(/ثبت سند برگشت در دفتر کل تأیید شد/)).toHaveTextContent(credit);
    await verifyRecovery(url, [...priorReads, ...detailReads]);
  });

  it.each([CANCELLED, REJECTED])(
    'stops at a $status return without reading refunds',
    async (row) => {
      jest.mocked(callGatewayWrite).mockClear();
      respond(row, order, { items: [] });
      await detail(payer);
      expect(screen.getByText(RETURN_ID)).toBeVisible();
      expect(screen.queryByRole('button', { name: refreshReturnName })).toBeNull();
      expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
      expectScopedReads(payer, evidence.slice(0, 3));
    },
  );

  it('withholds provider-only refunds and drops a previous credit when evidence becomes unavailable', async () => {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments, {
      ...reversal,
      outcome: {
        status: 'REFUNDED',
        refundJournal: 'UNVERIFIED',
        grossMinor: reversal.outcome.grossMinor,
      },
    });
    await detail(payer);
    expect(screen.getByText(/وضعیت بازپرداخت قابل تأیید نیست/)).toBeVisible();
    expectNoReversalLookup();
    expect(screen.queryByRole('link', { name })).toBeNull();
    expectNotDisclosed(document.body.innerHTML, [
      credit,
      reversalId,
      reversal.outcome.grossMinor,
      'ریال',
    ]);
    const url = submitRefresh();
    await verifyRecovery(url, evidence);

    respond(request, order, shipments);
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test-unavailable'));
    await detail(payer, url);
    expect(screen.getByText(/وضعیت بازپرداخت قابل تأیید نیست/)).toBeVisible();
    expectNoReversalLookup();
    expect(screen.queryByRole('link', { name })).toBeNull();
    expectNotDisclosed(document.body.innerHTML, [
      credit,
      reversalId,
      reversal.outcome.grossMinor,
      'ریال',
    ]);
    expect(submitRefresh().href).toBe(url.href);
    expectScopedReads(payer, [...evidence, ...detailReads, ...evidence]);
  });

  it('rejects a pending refund refresh across organizations and rechecks access within the buyer', async () => {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments, { ...reversal, outcome: { status: 'PENDING' } });
    await detail(payer);
    await expectRefreshReauthorized(submitRefresh());
  });

  async function expectRefreshReauthorized(url: URL): Promise<void> {
    gateway.mockClear();
    await expect(detail(payee, url)).rejects.toMatchObject({
      digest: expect.stringContaining(';replace;/returns;'),
    });
    expect(gateway).not.toHaveBeenCalled();

    respond(request, order, shipments);
    await detail(buyer, url);
    expect(screen.getByText(RETURN_ID)).toBeVisible();
    expectNoReversalLookup();
    expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
    expect(screen.queryByRole('button', { name: refreshTransactionName })).toBeNull();
    expect(screen.queryByRole('link', { name })).toBeNull();
    expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
    expect(document.body.textContent).not.toContain('ریال');
    expectNotDisclosed(document.body.innerHTML, [
      reversal.outcome.grossMinor,
      credit,
      settlement.id,
      transaction.id,
    ]);
    expectScopedReads(buyer, evidence.slice(0, 3));
  }

  describe('copying a verified settlement reversal', () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = jest.fn<Promise<void>, [string]>();
    const copied = 'شناسهٔ برگشت تسویه کپی شد.';
    const manual = 'کپی خودکار انجام نشد. شناسه را انتخاب و دستی کپی کنید.';

    beforeEach(async () => {
      jest.mocked(callGatewayWrite).mockClear();
      writeText.mockReset().mockResolvedValue(undefined);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      respond(request, order, shipments, reversal, transaction, settlement);
      await detail(payer);
    });

    afterEach(() => {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    });

    it('copies just the exact reference on request and confirms only after the write', async () => {
      const button = screen.getByRole('button', { name: copyName });
      expect(button).toHaveAttribute('type', 'button');
      expect(writeText).not.toHaveBeenCalled();
      fireEvent.click(button);
      expect(button).toBeDisabled();
      expect(screen.queryByText(copied)).toBeNull();
      expect(await screen.findByText(copied)).toBeVisible();
      expect(button).toBeEnabled();
      expect(writeText.mock.calls).toEqual([[reversalId]]);
      expectLookupReference();
      expectScopedReads(payer, detailReads);
    });

    it.each(['denied', 'unavailable'])(
      'preserves manual selection when clipboard access is %s',
      async (access) => {
        if (access === 'denied')
          writeText.mockRejectedValueOnce(new Error('private clipboard error'));
        else Reflect.deleteProperty(navigator, 'clipboard');
        const button = screen.getByRole('button', { name: copyName });
        fireEvent.click(button);
        expect(await screen.findByText(manual)).toBeVisible();
        expect(button).toBeEnabled();
        expect(screen.queryByText(copied)).toBeNull();
        expect(document.body.textContent).not.toContain('private clipboard error');
        expect(writeText.mock.calls).toEqual(access === 'denied' ? [[reversalId]] : []);
        expectLookupReference();
        expectScopedReads(payer, detailReads);
      },
    );
  });

  it('links the verified payer to the purchase reversal field without passing the reference', async () => {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments, reversal, transaction, settlement);
    await detail(payer);
    expectLookupReference();
    expect(screen.getByText(/شناسهٔ برگشت تسویه را کپی کنید/)).toBeVisible();
    const anchor = screen.getByRole<HTMLAnchorElement>('link', { name: lookupName });
    expect(anchor).toBeVisible();
    expect(anchor).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(anchor.href);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toBe('/rewards');
    expect(url.hash).toBe('#reversalId');
    expect([...url.searchParams]).toEqual([
      ['history', 'purchases'],
      ['ctx', pageContext(payer)],
    ]);
    const query = Object.fromEntries(url.searchParams);
    expect(await pageParamsWithContext(payer, query)).toEqual({
      kind: 'valid',
      params: { history: 'purchases' },
    });
    expect(await pageParamsWithContext(payee, query)).toEqual({ kind: 'rejected', params: {} });
    expectScopedReads(payer, detailReads);
  });

  it('keeps the verified credit without offering a personal lookup to a non-platform payer', async () => {
    const session = {
      ...buyer,
      accessToken: actingAccessToken(BUYER, ['ORGANIZATION_ADMIN'], { sub: buyer.subject }),
    };
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments, reversal, transaction, settlement);
    await detail(session);
    expect(screen.getByText(credit)).toBeVisible();
    expectLookupReference();
    expectNoReversalLookup();
    expectScopedReads(session, detailReads);
  });

  it.each([
    [
      'a legacy credit',
      { status: 'APPLIED', grossMinor: reversal.outcome.grossMinor },
      transaction,
    ],
    ['an unclassified order', reversal.outcome, { ...transaction, businessLine: null }],
  ] as const)('shows %s without inferring a lookup reference', async (_, outcome, posting) => {
    respond(request, order, shipments, { ...reversal, outcome }, posting, settlement);
    await detail(payer);
    expect(screen.getByText(credit)).toBeVisible();
    expect(screen.queryByText(reversalId)).toBeNull();
    expect(screen.queryByText(/پیگیری امتیازها/)).toBeNull();
    expectNoReversalLookup();
    verifiedTransactionUrl();
    expectScopedReads(payer, detailReads);
  });

  it('keeps the verified credit but omits the lookup when rewards are disabled', async () => {
    respond(request, order, shipments, reversal, transaction, settlement);
    await jest.mocked(provincePageEnabled).withImplementation(
      (href) => href !== '/rewards',
      async () => detail(payer),
    );
    expect(screen.getByText(credit)).toBeVisible();
    expectNotDisclosed(document.body.innerHTML, [reversalId, 'پیگیری امتیازها']);
    expectNoReversalLookup();
    verifiedTransactionUrl();
    expectScopedReads(payer, detailReads);
  });

  it.each([
    ['PARTIALLY_REVERSED', 'برگشت‌خورده جزئی'],
    ['REVERSED', 'برگشت‌خورده'],
  ])('opens the verified %s order posting only under the payer context', async (status, label) => {
    jest.mocked(callGatewayWrite).mockClear();
    const posting = { ...transaction, status };
    respond(request, order, shipments, reversal, posting, settlement);
    await detail(payer);
    expectLookupReference();
    expect(screen.getByText(credit)).toBeVisible();
    expectNotDisclosed(document.body.innerHTML, [transaction.disputeReason, settlement.journalId]);
    const url = verifiedTransactionUrl();

    respond(posting, settlement);
    await followTransaction(url);
    expect(screen.getByText(transaction.id)).toBeVisible();
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.getByText(/این تراکنش در حالت نمایشی است/)).toBeVisible();
    expect(screen.getByRole('link', { name: /مشاهدهٔ سند تسویه/ })).toHaveTextContent(
      settlement.id,
    );

    const back = linkedReturn();
    respond(posting, settlement);
    await followTransaction(new URL(url.href));
    expect(linkedReturn().href).toBe(back.href);

    await followTransaction(url, payee);
    expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
    expect(screen.queryByRole('link', { name: returnName })).toBeNull();
    expectNotDisclosed(document.body.innerHTML, [transaction.id, settlement.id, credit]);
    await expect(detail(payee, back)).rejects.toMatchObject({
      digest: expect.stringContaining(';replace;/returns;'),
    });
    await verifyRecovery(
      back,
      [...detailReads, transactionPath, settlementPath, transactionPath, settlementPath],
      posting,
    );
  });

  async function appliedTransaction(posting = transaction): Promise<URL> {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments, reversal, posting, settlement);
    await detail(payer);
    expectScopedReads(payer, detailReads);
    gateway.mockClear();
    return verifiedTransactionUrl();
  }

  it('rejects a changed transaction, actor, login, authority or re-tagged tenant before reading', async () => {
    const url = await appliedTransaction();
    const other = new URL(url.href);
    other.pathname = '/transactions/TXN-2';
    const otherActor = actingAccessToken(BUYER, ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR_OTHER' });
    const downgraded = actingAccessToken(BUYER, ['PROCUREMENT_USER'], { rasta_uid: payer.subject });
    for (const [target, session] of [
      [other, payer],
      [url, { ...payer, subject: 'USR_OTHER' }],
      [url, { ...payer, accessToken: otherActor }],
      [url, { ...payer, csrfToken: 'another-login' }],
      [url, { ...payer, accessToken: downgraded }],
      [url, payee],
    ] as const) {
      await followTransaction(target, session, {
        ...Object.fromEntries(target.searchParams),
        ctx: pageContext(session),
      });
      expect(screen.getByText(/پیوند بازپرداخت معتبر نیست/)).toBeVisible();
      expect(screen.queryByRole('link', { name: returnName })).toBeNull();
      expectNotDisclosed(document.body.innerHTML, [
        transaction.id,
        settlement.id,
        RETURN_ID,
        credit,
      ]);
      expectScopedReads(payer, []);
    }
  });

  it.each(['/returns', '/transactions', '/settlements'])(
    'rejects the saved origin before reading when %s becomes unavailable',
    async (disabled) => {
      const url = await appliedTransaction();
      await jest.mocked(provincePageEnabled).withImplementation(
        (href) => href !== disabled,
        async () => followTransaction(url),
      );
      expect(screen.getByText(/پیوند بازپرداخت معتبر نیست/)).toBeVisible();
      expect(screen.queryByRole('link', { name: returnName })).toBeNull();
      expectScopedReads(payer, []);
    },
  );

  it('rejects forged, duplicate, mixed and expired return origins without following them', async () => {
    const url = await appliedTransaction();
    const { ctx, returnOrigin } = Object.fromEntries(url.searchParams);
    if (!ctx || !returnOrigin) throw new Error('Missing return origin');
    for (const query of [
      { ctx, returnOrigin: `${returnOrigin}x` },
      { ctx, returnOrigin: [returnOrigin, returnOrigin] },
      { ctx: [ctx, ctx], returnOrigin },
      { ctx, returnOrigin, from: 'wallet', paymentReturn: 'another-selection' },
      { ctx, returnOrigin, returnId: second.id },
    ]) {
      await followTransaction(url, payer, query);
      expect(screen.queryByRole('link', { name: returnName })).toBeNull();
      expectScopedReads(payer, []);
    }
    const time = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60 * 1000);
    try {
      await followTransaction(url);
      expect(screen.getByText(/تراکنش را دوباره از درخواست مرجوعی باز کنید/)).toBeVisible();
      expect(screen.queryByRole('link', { name: returnName })).toBeNull();
      expectScopedReads(payer, []);
    } finally {
      time.mockRestore();
    }
  });

  it('discards an origin without its context and keeps the ordinary wallet route', async () => {
    const url = await appliedTransaction();
    url.searchParams.delete('ctx');
    respond(transaction, settlement);
    await followTransaction(url);
    expect(screen.queryByRole('link', { name: returnName })).toBeNull();
    expect(screen.getByRole('link', { name: /بازگشت به کیف پول/ })).toHaveAttribute(
      'href',
      '/wallet',
    );
    expectScopedReads(payer, [transactionPath, settlementPath]);
  });

  it('rechecks the original payer, order, settlement, amounts and reversal on each read', async () => {
    const url = await appliedTransaction({ ...transaction, status: 'REVERSED' });
    for (const patch of [
      { organizationId: SUPPLIER, counterpartyOrganizationId: BUYER },
      { sourceReference: second.orderId },
      { settlement: { ...transaction.settlement, id: 'STL_' + 'C'.repeat(26) } },
      { grossAmountMinor: '1', netAmountMinor: '1' },
      { status: 'SETTLED' },
      { status: 'PARTIALLY_REVERSED' },
    ]) {
      respond({ ...transaction, status: 'REVERSED', ...patch });
      await followTransaction(url);
      expect(screen.queryByRole('link', { name: returnName })).toBeNull();
      expectNotDisclosed(document.body.innerHTML, [
        transaction.id,
        settlement.id,
        RETURN_ID,
        credit,
      ]);
      expectScopedReads(payer, [transactionPath]);
      gateway.mockClear();
    }
    respond({ ...transaction, status: 'REVERSED' }, { ...settlement, transactionId: 'TXN-2' });
    await followTransaction(url);
    expect(screen.getByText(/سند تسویه قابل تأیید نیست/)).toBeVisible();
    expect(screen.queryByRole('link', { name: returnName })).toBeNull();
    expectScopedReads(payer, [transactionPath, settlementPath]);
  });

  it('retries the same read without renewing the origin or replaying an applied refund', async () => {
    const url = await appliedTransaction();
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'test-unavailable'));
    await followTransaction(url);
    expect(screen.queryByRole('link', { name: returnName })).toBeNull();
    const retry = screen.getByRole<HTMLAnchorElement>('link', {
      name: 'تلاش دوباره برای خواندن تراکنش',
    });
    expect(retry.href).toBe(url.href);
    respond({ ...transaction, status: 'REVERSED' }, settlement);
    await followTransaction(new URL(retry.href));
    const back = linkedReturn();
    respond(request, order, shipments, { ...reversal, outcome: { status: 'PENDING' } });
    await detail(payer, back);
    expect(screen.getByText(/در انتظار تصمیم/)).toBeVisible();
    expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
    expectNotDisclosed(document.body.innerHTML, [credit, reversalId, transaction.id]);
    expectScopedReads(payer, [transactionPath, transactionPath, settlementPath, ...evidence]);
  });

  it.each(['PARTIALLY_REVERSED', 'REVERSED'])(
    'requires a full reversal when this credit covers the entire order (%s)',
    async (status) => {
      jest.mocked(callGatewayWrite).mockClear();
      const grossMinor = '300';
      const amounts = { grossAmountMinor: grossMinor, netAmountMinor: grossMinor };
      const price = { quantity: 3, unitPriceMinor: '100', lineTotalMinor: grossMinor };
      const lines = order.lines
        .filter((line) => line.id === LINE_A)
        .map((line) => ({ ...line, ...price }));
      const receipt = {
        ...INSPECTED_SHIPMENT,
        status: 'RESOLVED',
        resolvedAt,
        dispositions: [{ orderLineId: LINE_A, disposition: 'RESTOCK', quantity: 3 }],
      };
      respond(
        request,
        { ...order, lines, totalAmountMinor: grossMinor },
        { items: [receipt] },
        { ...reversal, grossAmountMinor: grossMinor, outcome: { status: 'APPLIED', grossMinor } },
        { ...transaction, ...amounts, status },
      );
      const full = status === 'REVERSED';
      if (full) respond({ ...settlement, ...amounts });
      await detail(payer);
      expect(screen.getByText(/ثبت سند برگشت در دفتر کل تأیید شد/)).toHaveTextContent(
        formatMoney(grossMinor),
      );
      expect(screen.queryAllByRole('link', { name: transactionName })).toHaveLength(full ? 1 : 0);
      expectScopedReads(payer, full ? detailReads : [...evidence, transactionPath]);
    },
  );

  it('does not infer a posted credit from a closed review when the owner cannot confirm a journal', async () => {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments);
    gateway.mockRejectedValueOnce(new GatewayRequestError(404, 'no-posting'));
    await detail(payer);
    expect(screen.getByText(/بسته شدن بازگشت کالا به معنی بازگشت وجه نیست/)).toBeVisible();
    expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
    expectNotDisclosed(document.body.innerHTML, [credit, 'ریال', settlement.id, transaction.id]);
    expectScopedReads(payer, evidence);
  });

  it('keeps a rejected refund separate from the original settlement', async () => {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments, { ...reversal, outcome: { status: 'REJECTED' } });
    await detail(payer);
    expect(screen.getByText(/بازپرداخت این پرونده رد شده/)).toBeVisible();
    expectNoReversalLookup();
    expect(screen.queryByRole('button', { name: refreshTransactionName })).toBeNull();
    expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
    expectNotDisclosed(document.body.innerHTML, [credit, 'ریال', transaction.id]);
    expectScopedReads(payer, evidence);
  });

  function expectCreditWithoutTransaction(): void {
    expect(screen.getByText(credit)).toBeVisible();
    expect(document.body.innerHTML).not.toContain(reversalId);
    expectNoReversalLookup();
    expect(screen.getByText(/ثبت سند برگشت در دفتر کل تأیید شد/)).toHaveTextContent(credit);
    expect(screen.getByText(/در تسویهٔ نمایشی/)).toHaveTextContent('هیچ انتقال بانکی واقعی');
    expect(screen.getByText(/پیوند تراکنش در دسترس نیست/)).toHaveTextContent(
      'درخواست بازپرداخت تازه‌ای ثبت نمی‌کند',
    );
    expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
    expect(screen.getByRole('button', { name: refreshTransactionName })).toBeVisible();
    expect(screen.getByRole('link', { name })).toBeVisible();
    expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
    expectNotDisclosed(document.body.innerHTML, [
      transaction.id,
      'TXN-2',
      transaction.disputeReason,
      settlement.journalId,
      second.orderId,
      STRANGER,
    ]);
  }

  async function retryAfterPostingOutage(): Promise<URL> {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments, reversal, transaction);
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'settlement-unavailable'));
    await detail(payer);
    expectCreditWithoutTransaction();
    expectScopedReads(payer, detailReads);
    return submitRefresh(refreshTransactionName);
  }

  it('restores the verified transaction on an applied refund retry after a posting outage', async () => {
    await verifyRecovery(await retryAfterPostingOutage(), detailReads);
  });

  it('keeps the credit without a link when an applied refund retry finds a different posting', async () => {
    const url = await retryAfterPostingOutage();
    respond(request, order, shipments, reversal, transaction, {
      ...settlement,
      transactionId: 'TXN-2',
    });
    await detail(payer, url);
    expectCreditWithoutTransaction();
    expectScopedReads(payer, [...detailReads, ...detailReads]);
  });

  it.each([
    ['transaction', [], [...evidence, transactionPath]],
    ['settlement', [transaction], detailReads],
  ] as const)(
    'keeps the credit without a link when an applied refund retry is denied %s access',
    async (resource, priorRows, retryReads) => {
      const url = await retryAfterPostingOutage();
      respond(request, order, shipments, reversal, ...priorRows);
      gateway.mockRejectedValueOnce(new GatewayRequestError(403, `${resource}-denied`));
      await detail(payer, url);
      expectCreditWithoutTransaction();
      expectScopedReads(payer, [...detailReads, ...retryReads]);
    },
  );

  it('rechecks the organization and buyer permissions on an applied refund retry', async () => {
    await expectRefreshReauthorized(await retryAfterPostingOutage());
  });

  it.each([
    ['wrong transaction', { id: 'TXN-2' }],
    ['foreign order', { sourceReference: second.orderId }],
    ['wrong source', { sourceType: 'INVOICE' }],
    ['wrong type', { transactionType: 'OTHER' }],
    ['wrong business line', { businessLine: 'SERVICES' }],
    ['foreign payer', { organizationId: STRANGER }],
    ['foreign payee', { counterpartyOrganizationId: STRANGER }],
    ['wrong gross', { grossAmountMinor: '1', netAmountMinor: '1' }],
    ['wrong currency', { currency: 'USD' }],
    ['no reversal', { status: 'SETTLED' }],
    ['provider refund', { status: 'REFUNDED' }],
    ['missing posting', { settlement: null }],
    [
      'foreign settlement',
      { settlement: { ...transaction.settlement, id: 'STL_' + 'C'.repeat(26) } },
    ],
  ] as const)('does not follow a transaction with %s', async (_, patch) => {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments, reversal, { ...transaction, ...patch });
    await detail(payer);
    expectCreditWithoutTransaction();
    expectScopedReads(payer, [...evidence, transactionPath]);
  });

  it.each([
    ['another transaction', { transactionId: 'TXN-2' }],
    ['another party', { payeeOrganizationId: STRANGER }],
    ['no journal', { journalId: null }],
    ['another posting time', { settledAt: resolvedAt }],
    [
      'another split',
      {
        commissionAmountMinor: '1',
        netAmountMinor: (BigInt(settlement.netAmountMinor) - 1n).toString(),
      },
    ],
  ] as const)('hides the transaction when its settlement reports %s', async (_, patch) => {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments, reversal, transaction, { ...settlement, ...patch });
    await detail(payer);
    expectCreditWithoutTransaction();
    expectScopedReads(payer, detailReads);
  });

  it.each([403, 404, 503])('withholds the transaction on a %i lookup response', async (status) => {
    jest.mocked(callGatewayWrite).mockClear();
    respond(request, order, shipments, reversal);
    gateway.mockRejectedValueOnce(new GatewayRequestError(status, 'transaction-unavailable'));
    await detail(payer);
    expectCreditWithoutTransaction();
    expectScopedReads(payer, [...evidence, transactionPath]);
  });

  async function openLink(): Promise<URL> {
    respond(request, order, shipments, reversal, null);
    await detail(payer);
    expect(screen.getByText(credit)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
    const anchor = screen.getByRole<HTMLAnchorElement>('link', { name });
    expect(anchor).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(anchor.href);
    expect(url.pathname).toBe(`/settlements/${settlement.id}`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      returnId: RETURN_ID,
      ctx: pageContext(payer),
      lookup: expect.any(String),
    });
    // The signed body is readable. Only its expiry belongs in it.
    const body = url.searchParams.get('lookup')?.split('.')[0] ?? '';
    expect(JSON.parse(Buffer.from(body, 'base64url').toString())).toEqual({
      exp: expect.any(Number),
    });
    cleanup();
    return url;
  }

  function follow(url: URL): Promise<React.JSX.Element> {
    return SettlementPage({
      params: Promise.resolve({ id: url.pathname.slice('/settlements/'.length) }),
      searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
    });
  }

  async function openSettlementReview(url: URL): Promise<void> {
    show(await follow(url));
    expect(screen.getByRole('heading', { name: 'پیگیری بازپرداخت کالا' })).toHaveAttribute(
      'id',
      url.hash.slice(1),
    );
  }

  it('rechecks the same simulated partial credit on navigation and refresh', async () => {
    const url = await openLink();
    for (let visit = 0; visit < 2; visit += 1) {
      // The independent transaction lookup has no usable record. The refund
      // still needs all four pieces of evidence on each visit.
      respond(settlement, null, request, order, shipments, reversal);
      show(await follow(url));
      expect(screen.getByText(settlement.journalId)).toBeInTheDocument();
      expect(screen.getByText('جزئیات تراکنش در دسترس نیست.')).toBeInTheDocument();
      expect(screen.getByText(RETURN_ID)).toBeInTheDocument();
      expect(screen.getByText(credit)).toBeInTheDocument();
      expect(screen.getByText(/در این تسویهٔ نمایشی/)).toHaveTextContent('هیچ انتقال بانکی واقعی');
    }
    expect(gateway.mock.calls.map(([call]) => call.path)).toEqual([
      ...evidence,
      transactionPath,
      settlementPath,
      transactionPath,
      ...evidence,
      settlementPath,
      transactionPath,
      ...evidence,
    ]);
    for (const [{ credential }] of gateway.mock.calls) {
      expect(credentialHeaders(credential)).toEqual({
        authorization: `Bearer ${payer.accessToken}`,
        'x-organization-id': BUYER,
      });
    }
  });

  describe('two units received at 100 IRR each out of three authorized', () => {
    const purchase = {
      ...order,
      lines: order.lines
        .filter((line) => line.id === LINE_A)
        .map((line) => ({ ...line, unitPriceMinor: '100', lineTotalMinor: '1000' })),
      totalAmountMinor: '1000',
    };
    const receipt = {
      items: shipments.items.map((shipment) => ({
        ...shipment,
        lines: shipment.lines.map((line) => ({ ...line, receivedQuantity: 2 })),
        dispositions: shipment.dispositions.map((row) => ({ ...row, quantity: 2 })),
      })),
    };
    const evidence = { ...reversal, grossAmountMinor: purchase.totalAmountMinor };

    it.each([
      { grossMinor: '99', below: true },
      { grossMinor: '150', below: true },
      { grossMinor: '200', below: false },
      { grossMinor: '201', below: false },
    ])(
      'filters only applied credit strictly below received value on the list ($grossMinor IRR)',
      async ({ grossMinor, below }) => {
        respond({ items: [request] }, purchase, receipt, {
          ...evidence,
          outcome: { status: 'APPLIED', grossMinor },
        });
        await visit(payer, { ctx: pageContext(payer), role: 'BUYER' });
        const row = screen.getByRole('listitem');
        const filter = screen.queryByRole('checkbox', { name: /اعتبار کمتر از ارزش.*۱/ });
        if (below) {
          expect(filter).toBeVisible();
          expect(row).toHaveAttribute('data-below-received');
          reviewLink(row, RETURN_ID);
          expect(row).toHaveTextContent(
            'مبلغ بازپرداخت از ارزش اقلام دریافت‌شده به قیمت خرید کمتر است',
          );
          expect(document.body.innerHTML).not.toContain(formatMoney('200'));
          expect(screen.getAllByText(/ریال/)).toEqual([screen.getByText(formatMoney(grossMinor))]);
        } else {
          expect(filter).toBeNull();
          expect(row).not.toHaveAttribute('data-below-received');
          expect(screen.queryByRole('link', { name: reviewName })).toBeNull();
          expect(row.innerHTML).not.toContain(settlement.id);
        }
        if (grossMinor === '201') {
          expect(row).toHaveTextContent('وضعیت بازپرداخت قابل تأیید نیست');
          expect(row).not.toHaveTextContent(/ریال/);
        } else {
          expect(row).toHaveTextContent(formatMoney(grossMinor));
          expect(row).not.toHaveAttribute('data-follow-up');
        }
        expect(document.body).not.toHaveTextContent(/بدهی|طلب|مانده/);
        expect(callGatewayWrite).not.toHaveBeenCalled();
      },
    );

    it.each(['150', '200'])(
      'shows %s IRR beside the original value without a balance',
      async (grossMinor) => {
        respond(request, purchase, receipt, {
          ...evidence,
          outcome: { status: 'APPLIED', grossMinor },
        });
        respond(null);
        await detail(payer);
        expect(screen.getByText(/در تسویهٔ نمایشی این سفارش/)).toHaveTextContent(
          formatMoney(grossMinor),
        );
        expect(screen.getByText(/به قیمت خرید/)).toHaveTextContent(formatMoney('200'));
        expect(screen.getByText(/به قیمت خرید/)).toHaveTextContent('نشان‌دهندهٔ بدهی یا طلب نیست');
        expect(screen.queryByText(formatMoney('50'))).toBeNull();
      },
    );

    it.each([
      ['excess credit', payer, { ...evidence, outcome: { status: 'APPLIED', grossMinor: '201' } }],
      ['pending', payer, { ...evidence, outcome: { status: 'PENDING' } }],
      [
        'wrong order total',
        payer,
        { ...evidence, grossAmountMinor: '999', outcome: { status: 'APPLIED', grossMinor: '150' } },
      ],
      ['supplier', payee, null],
    ] as const)('withholds both amounts for %s', async (_, session, result) => {
      respond(request, purchase, receipt);
      if (result) respond(result);
      await detail(session);
      expect(gateway).toHaveBeenCalledTimes(result ? 4 : 3);
      expect(screen.queryByText(/به قیمت خرید|به کیف پول خریدار برگشت/)).toBeNull();
      for (const amount of ['150', '200', '201']) {
        expect(document.body.textContent).not.toContain(formatMoney(amount));
      }
    });
  });

  it('lets the payer inspect a verified pending case without implying a credit', async () => {
    respond(request, order, shipments, { ...reversal, outcome: { status: 'PENDING' } });
    await detail(payer);
    expect(screen.getByRole('link', { name })).toBeInTheDocument();
    expect(screen.getByText(/در انتظار تصمیم/)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(reversalId);
    expectNoReversalLookup();
    expect(screen.queryByText(/به کیف پول خریدار برگشت/)).toBeNull();
    expect(screen.queryByText(credit)).toBeNull();
  });

  it.each([
    ['supplier administrator', payee, [request, order, shipments]],
    ['seller-only session', sellerOnly, [request, order, shipments]],
    ['buyer without settlement access', buyer, [request, order, shipments]],
    ['unresolved', payer, [AUTHORIZED, order, shipments]],
    ['missing shipment', payer, [request, order, { items: [] }]],
    [
      'credit above the disposed value',
      payer,
      [
        request,
        order,
        shipments,
        { ...reversal, outcome: { status: 'APPLIED', grossMinor: '8900001' } },
      ],
    ],
    [
      'unconfirmed simulation',
      payer,
      [request, order, shipments, { ...reversal, simulated: false }],
    ],
    [
      'wrong settlement',
      payer,
      [request, order, shipments, { ...reversal, settlementId: 'STL_' + 'C'.repeat(26) }],
    ],
    [
      'wrong payer',
      payer,
      [request, order, shipments, { ...reversal, payerOrganizationId: STRANGER }],
    ],
    ['wrong order', payer, [request, order, shipments, { ...reversal, orderId: second.orderId }]],
    [
      'wrong transaction',
      payer,
      [request, order, shipments, { ...reversal, transactionId: 'TXN-2' }],
    ],
  ] as const)('withholds the link and credit for %s', async (_, session, rows) => {
    respond(...rows);
    await detail(session);
    expect(document.body.innerHTML).not.toContain(reversalId);
    expectNoReversalLookup();
    expect(gateway).toHaveBeenCalledTimes(rows.length);
    expect(screen.getByText(RETURN_ID)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name })).toBeNull();
    expect(screen.queryByRole('link', { name: transactionName })).toBeNull();
    expect(document.body.innerHTML).not.toContain(transaction.id);
    if (session === payee) {
      expect(link(allForOrder)).toEqual({
        ctx: pageContext(payee),
        role: 'SUPPLIER',
        orderId: ORDER_ID,
      });
    }
    expect(document.body.innerHTML).not.toContain(settlement.id);
    expect(screen.queryByText(/به کیف پول خریدار برگشت/)).toBeNull();
    expect(screen.queryByText(credit)).toBeNull();
  });

  it('rejects replay after switching organizations even with a replacement context', async () => {
    const url = await openLink();
    gateway.mockClear();
    jest.mocked(currentSession).mockResolvedValue(payee);
    await expect(follow(url)).rejects.toThrow('NEXT_REDIRECT');
    url.searchParams.set('ctx', pageContext(payee));
    await expect(follow(url)).rejects.toThrow('NEXT_REDIRECT');
    expect(gateway).not.toHaveBeenCalled();
  });
});
