import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';

import { formatMoney } from '@/lib/format';
import { RETURN_LIST_SIDE_LABELS } from '@/lib/return-fields';
import { currentSession } from '@/server/current-session';
import { callGateway } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import {
  AUTHORIZED,
  BUYER,
  COMPLETED_ORDER,
  INSPECTED_SHIPMENT,
  LINE_A,
  ORDER_ID,
  REQUESTED,
  RETURN_ID,
  STRANGER,
  SUPPLIER,
} from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';

import SettlementPage from '../settlements/[id]/page';
import ReturnPage from './[id]/page';
import ReturnsPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({ callGateway: jest.fn() }));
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

describe('resolved return to payer settlement', () => {
  const payer = {
    ...buyer,
    accessToken: actingAccessToken(BUYER, [], {
      org_ids: [BUYER, SUPPLIER],
      org_roles: [`${BUYER}:ORGANIZATION_ADMIN`, `${SUPPLIER}:ORGANIZATION_ADMIN`],
    }),
  };
  const payee = { ...payer, organizationId: SUPPLIER };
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
    outcome: { status: 'APPLIED', grossMinor: '4450000' },
  };
  const credit = formatMoney(reversal.outcome.grossMinor);
  const name = 'مشاهدهٔ تسویهٔ این سفارش';

  function respond(...rows: unknown[]): void {
    for (const data of rows) gateway.mockResolvedValueOnce({ data, correlationId: 'fixture' });
  }

  async function detail(session: WebSession): Promise<void> {
    jest.mocked(currentSession).mockResolvedValue(session);
    show(
      await ReturnPage({
        params: Promise.resolve({ id: RETURN_ID }),
        searchParams: Promise.resolve({}),
      }),
    );
  }

  async function openLink(): Promise<URL> {
    respond(request, order, shipments, reversal);
    await detail(payer);
    expect(screen.getByText(credit)).toBeInTheDocument();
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
    const path = `/v1/settlements/${settlement.id}`;
    const transactionPath = `/v1/transactions/${settlement.transactionId}`;
    const evidence = [
      `/v1/returns/${RETURN_ID}`,
      `/v1/orders/${ORDER_ID}`,
      `/v1/return-shipments?returnRequestId=${RETURN_ID}&limit=50`,
      `${path}/returns/${RETURN_ID}`,
    ];
    expect(gateway.mock.calls.map(([call]) => call.path)).toEqual([
      ...evidence,
      path,
      transactionPath,
      ...evidence,
      path,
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

  it('lets the payer inspect a verified pending case without implying a credit', async () => {
    respond(request, order, shipments, { ...reversal, outcome: { status: 'PENDING' } });
    await detail(payer);
    expect(screen.getByRole('link', { name })).toBeInTheDocument();
    expect(screen.getByText(/در انتظار تصمیم/)).toBeInTheDocument();
    expect(screen.queryByText(/به کیف پول خریدار برگشت/)).toBeNull();
    expect(screen.queryByText(credit)).toBeNull();
  });

  it.each([
    ['supplier administrator', payee, [request, order, shipments]],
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
    [
      'wrong transaction',
      payer,
      [request, order, shipments, { ...reversal, transactionId: 'TXN-2' }],
    ],
  ] as const)('withholds the link and credit for %s', async (_, session, rows) => {
    respond(...rows);
    await detail(session);
    expect(gateway).toHaveBeenCalledTimes(rows.length);
    expect(screen.getByText(RETURN_ID)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name })).toBeNull();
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
