import { cleanup, render, screen, within } from '@testing-library/react';
import { isValidElement, type ReactNode } from 'react';

import SettlementPage from '@/app/settlements/[id]/page';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext, pageHref } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import type { ReturnRequest } from '@/server/returns';
import { credentialHeaders } from '@/server/session-organization';
import {
  accessToken,
  AUTHORIZED,
  BUYER,
  COMPLETED_ORDER,
  INSPECTED_SHIPMENT,
  LINE_A,
  REQUESTED,
  STRANGER,
  SUPPLIER,
} from '@/test/return-fixtures';
import { OrderReturns, type OrderReturnsProps } from './OrderReturns';

jest.mock('next/navigation', () => ({
  redirect: jest.fn(() => {
    throw new Error('NEXT_REDIRECT');
  }),
}));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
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
  }),
}));

const order = {
  ...COMPLETED_ORDER,
  economicTransactionId: 'TXN-1',
  economicSettlementId: 'STL_' + 'B'.repeat(26),
};
const resolvedAt = '2026-10-12T08:00:00.000Z';
const first = {
  ...AUTHORIZED,
  id: 'RET_' + 'A'.repeat(26),
  status: 'RESOLVED',
  resolvedAt,
  returnShipmentId: INSPECTED_SHIPMENT.id,
};
const second = { ...first, id: 'RET_' + 'B'.repeat(26), returnShipmentId: 'RSP_' + 'B'.repeat(26) };
const third = { ...first, id: 'RET_' + 'C'.repeat(26), returnShipmentId: 'RSP_' + 'C'.repeat(26) };

function shipment(request: typeof first) {
  return {
    ...INSPECTED_SHIPMENT,
    id: request.returnShipmentId,
    returnRequestId: request.id,
    status: 'RESOLVED',
    resolvedAt,
    dispositions: [{ orderLineId: LINE_A, disposition: 'RESTOCK', quantity: 3 }],
  };
}

function reversal(request: ReturnRequest, grossMinor: string) {
  return {
    orderId: order.id,
    transactionId: order.economicTransactionId,
    settlementId: order.economicSettlementId,
    returnRequestId: request.id,
    payerOrganizationId: BUYER,
    payeeOrganizationId: SUPPLIER,
    currency: 'IRR',
    grossAmountMinor: order.totalAmountMinor,
    simulated: true,
    outcome: { status: 'APPLIED', grossMinor },
  };
}

const gateway = jest.mocked(callGateway);
const evidence = new Map<string, unknown>();
const orderPath = `/v1/orders/${order.id}`;
const settlementPath = `/v1/settlements/${order.economicSettlementId}`;
const transactionPath = `/v1/transactions/${order.economicTransactionId}`;
const creditLink = 'مشاهدهٔ اعتبار در تسویه';
const retryCredit = 'بررسی دوبارهٔ اعتبار بازگشت‌ها';
const retryList = 'بررسی دوبارهٔ درخواست‌های بازگشت';
const queue = { role: 'BUYER', status: 'COMPLETED', cursor: 'ORD_PREV' };
const summaryLabel = 'خلاصهٔ اعتبار بازگشت‌های سفارش';
const shipmentPath = (id: string): string => `/v1/return-shipments?returnRequestId=${id}&limit=50`;
const reversalPath = (id: string): string => `${settlementPath}/returns/${id}`;

beforeEach(() => {
  jest.mocked(provincePageEnabled).mockReturnValue(true);
  evidence.clear();
  evidence.set(orderPath, order);
  evidence.set(settlementPath, {
    id: order.economicSettlementId,
    transactionId: order.economicTransactionId,
    journalId: 'JRN-1',
    payerOrganizationId: BUYER,
    payeeOrganizationId: SUPPLIER,
    currency: 'IRR',
    grossAmountMinor: order.totalAmountMinor,
    commissionAmountMinor: '0',
    netAmountMinor: order.totalAmountMinor,
    settledAt: '2026-10-03T09:00:00.000Z',
  });
  evidence.set(transactionPath, new GatewayRequestError(403, 'private-reason'));
  for (const request of [first, second]) {
    evidence.set(`/v1/returns/${request.id}`, request);
    evidence.set(shipmentPath(request.id), { items: [shipment(request)], nextCursor: null });
    evidence.set(reversalPath(request.id), reversal(request, request === first ? '150' : '50'));
  }
  gateway.mockReset().mockImplementation(async ({ path }) => {
    if (!evidence.has(path)) throw new Error('unexpected gateway read');
    const data = evidence.get(path);
    if (data instanceof GatewayRequestError) throw data;
    return { data, correlationId: 'test-read' };
  });
});

async function visit({
  items = [first, second],
  complete = true,
  requests = { kind: 'OK', data: { items, complete } },
  organizationId = BUYER,
  roles = ['ORGANIZATION_ADMIN'],
}: {
  items?: ReturnRequest[];
  complete?: boolean;
  requests?: OrderReturnsProps['requests'];
  organizationId?: string;
  roles?: string[];
} = {}): Promise<void> {
  const token = accessToken(organizationId, roles);
  const session = {
    subject: 'user-1',
    username: 'test',
    organizationId,
    accessToken: token,
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  };
  jest.mocked(currentSession).mockResolvedValue(session);
  const path = `/orders/${order.id}`;
  const panel = await OrderReturns({
    orderId: order.id,
    requests,
    offered: [],
    lines: [],
    notCompleted: false,
    csrfToken: 'csrf',
    binding: { person: 'test', owner: 'test', session: 'test', legacy: [] },
    sessionMaxAgeSeconds: 3600,
    pageHref: path,
    readHref: pageHref(session, path, queue),
  });
  const { children } = panel.props as { children: ReactNode };
  const serialized = JSON.stringify({ children }, (_key, value: unknown): unknown =>
    isValidElement(value) ? value.props : value,
  );
  const { container } = render(panel);
  for (const contents of [serialized, container.innerHTML]) {
    expect(contents.replaceAll(`/settlements/${order.economicSettlementId}?`, '')).not.toMatch(
      /STL_|TXN_|RSP_|private-reason|grossMinor|receivedValueMinor|inspectionNote/,
    );
    expect(contents).not.toContain(order.economicTransactionId);
  }
  expectReads(token, organizationId);
}

function expectReads(token: string, organizationId: string): void {
  for (const [{ credential, method }] of gateway.mock.calls) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${token}`,
      'x-organization-id': organizationId,
    });
  }
  expect(callGatewayWrite).not.toHaveBeenCalled();
}

function rowFor(request: ReturnRequest): HTMLElement {
  const row = screen
    .getAllByRole('link')
    .find((link) => link.getAttribute('href')?.startsWith(`/returns/${request.id}?`))
    ?.closest('li');
  if (!row) throw new Error('Missing return row');
  return row;
}

function expectHidden(): void {
  expect(document.querySelector('a[href^="/settlements/"]')).toBeNull();
  expect(screen.queryByLabelText(summaryLabel)).toBeNull();
  expect(document.body).not.toHaveTextContent(/مبلغ اولیهٔ سفارش|مجموع اعتبار|ماندهٔ سفارش|ریال/);
  expect(screen.getByRole('list', { name: 'درخواست‌های بازگشت این سفارش' })).toBeVisible();
}

function expectSummary(original: string, applied: string, uncredited: string): void {
  const summary = screen.getByLabelText(summaryLabel);
  expect(summary.closest('[dir]')).toHaveAttribute('dir', 'rtl');
  for (const [label, amount] of [
    ['مبلغ اولیهٔ سفارش', original],
    ['مجموع اعتبار بازگشت در کیف پول خریدار', applied],
    ['ماندهٔ سفارش پس از کسر اعتبار بازگشت', uncredited],
  ] as const) {
    expect(within(summary).getByText(label).nextElementSibling?.textContent).toBe(amount);
  }
  expect(screen.getByText(/ماندهٔ سفارش به معنی تعهد به بازپرداخت نیست/)).toHaveTextContent(
    'تسویه نمایشی است و هیچ انتقال بانکی واقعی انجام نشده است',
  );
}

it('counts two applied credits once and keeps an open request separate', async () => {
  await visit({ items: [first, second, { ...first }, REQUESTED] });
  expectSummary('۱۴۶٬۰۰۰٬۰۰۰ ریال', '۲۰۰ ریال', '۱۴۵٬۹۹۹٬۸۰۰ ریال');
  expect(rowFor(first)).toHaveTextContent('مبلغ اعتبار ۱۵۰ ریال');
  expect(rowFor(second)).toHaveTextContent('مبلغ اعتبار ۵۰ ریال');
  expect(rowFor(REQUESTED)).not.toHaveTextContent(/بازپرداخت|ریال/);
  expect(screen.getAllByRole('link', { name: creditLink })).toHaveLength(2);
  expect(screen.getAllByRole('link')).toHaveLength(5);
  expect(gateway).toHaveBeenCalledTimes(5);
});

it('excludes a pending reversal alongside two partial credits', async () => {
  evidence.set(shipmentPath(third.id), { items: [shipment(third)], nextCursor: null });
  evidence.set(reversalPath(third.id), {
    ...reversal(third, '50'),
    outcome: { status: 'PENDING' },
  });
  await visit({ items: [first, third, second] });
  expectSummary('۱۴۶٬۰۰۰٬۰۰۰ ریال', '۲۰۰ ریال', '۱۴۵٬۹۹۹٬۸۰۰ ریال');
  expect(rowFor(third)).toHaveTextContent('بازپرداخت در انتظار تصمیم است.');
  expect(rowFor(third)).not.toHaveTextContent('ریال');
  expect(within(rowFor(third)).queryByRole('link', { name: creditLink })).toBeNull();
  expect(gateway).toHaveBeenCalledTimes(7);
});

it('shows zero uncredited value after a verified full reversal', async () => {
  const full = '26700000';
  evidence.set(orderPath, {
    ...order,
    totalAmountMinor: full,
    lines: [{ ...order.lines[0], quantity: 3, lineTotalMinor: full }],
  });
  evidence.set(reversalPath(first.id), { ...reversal(first, full), grossAmountMinor: full });
  await visit({ items: [first] });
  expectSummary('۲۶٬۷۰۰٬۰۰۰ ریال', '۲۶٬۷۰۰٬۰۰۰ ریال', '۰ ریال');
  expect(gateway).toHaveBeenCalledTimes(3);
});

function destination(request: ReturnRequest): Record<string, string> {
  const link = within(rowFor(request)).getByRole<HTMLAnchorElement>('link', { name: creditLink });
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  const url = new URL(link.href);
  expect(url.pathname).toBe(`/settlements/${order.economicSettlementId}`);
  expect(url.hash).toBe('#return-refund');
  expect([...url.searchParams.keys()].sort()).toEqual(['ctx', 'lookup', 'returnId']);
  const query = Object.fromEntries(url.searchParams);
  expect(query.returnId).toBe(request.id);
  const body = query.lookup?.split('.')[0] ?? '';
  expect(JSON.parse(Buffer.from(body, 'base64url').toString())).toEqual({
    exp: expect.any(Number),
    returnId: request.id,
  });
  return query;
}

async function expectRetry(name: string): Promise<void> {
  const session = await currentSession();
  if (!session) throw new Error('Missing test session');
  const retry = screen.getByRole('link', { name });
  expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(retry).toHaveAttribute(
    'href',
    `/orders/${order.id}?${new URLSearchParams({
      ...queue,
      ctx: pageContext(session),
    })}`,
  );
  expect(retry.closest('[dir]')).toHaveAttribute('dir', 'rtl');
  expect(retry.closest('form')).toBeNull();
}

it('recovers the scoped list and links only matching credits after a failed evidence read', async () => {
  await visit({ requests: { kind: 'UNAVAILABLE', status: 503, correlationId: 'test-read' } });
  await expectRetry(retryList);
  expect(gateway).not.toHaveBeenCalled();
  cleanup();

  const path = reversalPath(second.id);
  for (const unavailable of [
    new GatewayRequestError(503, 'private-reason'),
    reversal(first, '150'),
  ]) {
    evidence.set(path, unavailable);
    await visit();
    expectHidden();
    await expectRetry(retryCredit);
    expect(screen.queryByRole('link', { name: retryList })).toBeNull();
    cleanup();
  }
  evidence.set(path, reversal(second, '50'));
  await visit();
  expect(screen.queryByRole('link', { name: retryCredit })).toBeNull();
  expectSummary('۱۴۶٬۰۰۰٬۰۰۰ ریال', '۲۰۰ ریال', '۱۴۵٬۹۹۹٬۸۰۰ ریال');
  destination(first);
  destination(second);
});

it('keeps an incomplete empty list distinct from a confirmed empty list', async () => {
  await visit({ items: [], complete: false });
  await expectRetry(retryList);
  expect(screen.queryByText(/درخواست بازگشتی ثبت نشده/)).toBeNull();
  expect(gateway).not.toHaveBeenCalled();
});

function follow(
  query: Record<string, string | string[] | undefined>,
  id = order.economicSettlementId,
): Promise<React.JSX.Element> {
  return SettlementPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(query) });
}

it('rechecks each applied return on the same settlement and shows only its own credit', async () => {
  await visit();
  const cases = [
    [destination(first), first, '۱۵۰ ریال', second, '۵۰ ریال'],
    [destination(second), second, '۵۰ ریال', first, '۱۵۰ ریال'],
  ] as const;
  cleanup();
  for (const [query, request, amount, other, otherAmount] of cases) {
    gateway.mockClear();
    const view = render(await follow(query));
    expect(screen.getByRole('textbox', { name: 'شناسهٔ درخواست بازگشت' })).toHaveValue(request.id);
    expect(screen.getByText(request.id)).toBeVisible();
    expect(screen.getByText(amount)).toBeVisible();
    expect(screen.queryByText(otherAmount)).toBeNull();
    expect(view.container.innerHTML).not.toContain(other.id);
    expect(view.container.innerHTML).not.toContain('private-reason');
    expect(gateway.mock.calls.map(([read]) => read.path)).toEqual([
      settlementPath,
      transactionPath,
      `/v1/returns/${request.id}`,
      orderPath,
      shipmentPath(request.id),
      reversalPath(request.id),
    ]);
    expectReads(accessToken(BUYER, ['ORGANIZATION_ADMIN']), BUYER);
    view.unmount();
  }
});

it('withholds stale credit when the reversal no longer confirms the linked return', async () => {
  await visit();
  const query = destination(first);
  cleanup();
  evidence.set(reversalPath(first.id), reversal(second, '50'));
  render(await follow(query));
  expect(screen.getByText(/وضعیت بازپرداخت برای این تسویه قابل تأیید نیست/)).toBeVisible();
  expect(screen.queryByText('۱۵۰ ریال')).toBeNull();
  expect(screen.queryByText('۵۰ ریال')).toBeNull();
  expect(document.querySelector('a[href^="/returns/"]')).toBeNull();
  expectReads(accessToken(BUYER, ['ORGANIZATION_ADMIN']), BUYER);
});

it('drops the entire lookup on a bare settlement URL without organization context', async () => {
  await visit();
  const query = destination(first);
  cleanup();
  gateway.mockClear();
  const view = render(await follow({ ...query, ctx: undefined }));
  expect(screen.getByRole('textbox', { name: 'شناسهٔ درخواست بازگشت' })).toHaveValue('');
  expect(view.container.innerHTML).not.toContain(first.id);
  expect(screen.queryByText('۱۵۰ ریال')).toBeNull();
  expect(gateway.mock.calls.map(([read]) => read.path)).toEqual([settlementPath, transactionPath]);
  expectReads(accessToken(BUYER, ['ORGANIZATION_ADMIN']), BUYER);
});

it('rejects retargeting or switching organizations before any settlement reads', async () => {
  await visit();
  const query = destination(first);
  cleanup();
  gateway.mockClear();
  for (const change of [
    { returnId: second.id },
    { returnId: [first.id, second.id] },
    { returnId: undefined },
    { lookup: `${query.lookup}x` },
    { lookup: undefined },
    { ctx: 'invalid' },
  ]) {
    await expect(follow({ ...query, ...change })).rejects.toThrow('NEXT_REDIRECT');
  }
  await expect(follow(query, 'STL_' + 'C'.repeat(26))).rejects.toThrow('NEXT_REDIRECT');
  const buyer = await currentSession();
  if (!buyer) throw new Error('Missing buyer');
  const supplier = {
    ...buyer,
    organizationId: SUPPLIER,
    accessToken: accessToken(SUPPLIER, ['ORGANIZATION_ADMIN']),
  };
  jest.mocked(currentSession).mockResolvedValue(supplier);
  await expect(follow(query)).rejects.toThrow('NEXT_REDIRECT');
  await expect(follow({ ...query, ctx: pageContext(supplier) })).rejects.toThrow('NEXT_REDIRECT');
  expect(gateway).not.toHaveBeenCalled();
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('matches mixed outcomes by request with one pair of reads per distinct return', async () => {
  evidence.set(shipmentPath(third.id), { items: [shipment(third)], nextCursor: null });
  evidence.set(reversalPath(third.id), {
    ...reversal(third, '50'),
    outcome: { status: 'REJECTED' },
  });
  evidence.set(reversalPath(second.id), {
    ...reversal(second, '50'),
    outcome: { status: 'PENDING' },
  });
  await visit({ items: [second, first, third, { ...first }] });
  expectSummary('۱۴۶٬۰۰۰٬۰۰۰ ریال', '۱۵۰ ریال', '۱۴۵٬۹۹۹٬۸۵۰ ریال');
  expect(rowFor(first)).toHaveTextContent(
    'بازپرداخت نمایشی به کیف پول خریدار انجام شد. مبلغ اعتبار ۱۵۰ ریال',
  );
  expect(rowFor(second)).toHaveTextContent('بازپرداخت در انتظار تصمیم است.');
  expect(rowFor(third)).toHaveTextContent('بازپرداخت رد شده است.');
  expect(screen.getAllByRole('link', { name: creditLink })).toHaveLength(1);
  for (const request of [second, third]) expect(rowFor(request)).not.toHaveTextContent('ریال');
  expect(screen.getAllByRole('listitem')).toHaveLength(3);
  expect(gateway).toHaveBeenCalledTimes(7);
});

it('distinguishes an unlinked return from a rejection', async () => {
  evidence.set(reversalPath(second.id), {
    ...reversal(second, '50'),
    outcome: { status: 'UNLINKED' },
  });
  await visit();
  expect(rowFor(second)).toHaveTextContent('پروندهٔ بازپرداختی ثبت نشده است.');
  expect(within(rowFor(second)).queryByRole('link', { name: creditLink })).toBeNull();
  expect(rowFor(second)).not.toHaveTextContent('ریال');
  expectSummary('۱۴۶٬۰۰۰٬۰۰۰ ریال', '۱۵۰ ریال', '۱۴۵٬۹۹۹٬۸۵۰ ریال');
});

it('does not imply a wallet credit when none was applied', async () => {
  evidence.set(reversalPath(first.id), {
    ...reversal(first, '150'),
    outcome: { status: 'PENDING' },
  });
  await visit({ items: [first] });
  expect(rowFor(first)).toHaveTextContent('بازپرداخت در انتظار تصمیم است.');
  expectHidden();
});

it.each([
  ['supplier', SUPPLIER, ['ORGANIZATION_ADMIN']],
  ['foreign administrator', STRANGER, ['SYSTEM_ADMIN']],
  ['auditor', BUYER, ['AUDITOR', 'ORGANIZATION_ADMIN']],
  ['returns-only reader', BUYER, ['PROCUREMENT_USER']],
] as const)('makes no financial reads for a %s', async (_label, organizationId, roles) => {
  await visit({ organizationId, roles: [...roles] });
  expectHidden();
  expect(screen.queryByRole('link', { name: retryCredit })).toBeNull();
  expect(screen.queryByText(/بازپرداخت/)).not.toBeInTheDocument();
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  ['incomplete pages', { complete: false }],
  ['another order', { items: [first, { ...second, orderId: 'other' }] }],
  ['another buyer', { items: [first, { ...second, buyerOrganizationId: STRANGER }] }],
  ['conflicting duplicate', { items: [first, { ...first, version: first.version + 1 }] }],
  ['reused shipment', { items: [first, { ...second, returnShipmentId: first.returnShipmentId }] }],
] as const)('stops before fetching evidence for %s', async (_label, options) => {
  await visit('items' in options ? { items: [...options.items] } : options);
  expectHidden();
  expect(gateway).not.toHaveBeenCalled();
});

it('respects disabled settlement reads', async () => {
  jest.mocked(provincePageEnabled).mockReturnValue(false);
  await visit();
  expectHidden();
  expect(screen.queryByRole('link', { name: retryCredit })).toBeNull();
  expect(gateway).not.toHaveBeenCalled();
});

it.each<[string, ReturnRequest]>([
  ['another supplier', { ...second, supplierOrganizationId: STRANGER }],
  [
    'excess combined units',
    { ...second, lines: [{ orderLineId: LINE_A, productId: 'PRD_A', quantity: 8 }] },
  ],
])('checks the order before requesting shipments for %s', async (_label, request) => {
  await visit({ items: [first, request] });
  expectHidden();
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  ['wrong order', orderPath, { ...order, id: 'other' }],
  ['missing linkage', orderPath, { ...order, economicSettlementId: null }],
  [
    'incomplete shipments',
    shipmentPath(second.id),
    { items: [shipment(second)], nextCursor: 'more' },
  ],
  ['duplicate shipment', shipmentPath(second.id), { items: [shipment(second), shipment(second)] }],
  [
    'foreign shipment',
    shipmentPath(second.id),
    { items: [{ ...shipment(second), organizationId: STRANGER }] },
  ],
  ['replayed credit', reversalPath(second.id), reversal(first, '150')],
  [
    'amount on a pending decision',
    reversalPath(second.id),
    { ...reversal(second, '50'), outcome: { status: 'PENDING', grossMinor: '50' } },
  ],
  [
    'wrong transaction',
    reversalPath(second.id),
    { ...reversal(second, '50'), transactionId: 'other' },
  ],
  [
    'foreign payer',
    reversalPath(second.id),
    { ...reversal(second, '50'), payerOrganizationId: STRANGER },
  ],
  [
    'unverified simulation',
    reversalPath(second.id),
    { ...reversal(second, '50'), simulated: false },
  ],
  ['above received value', reversalPath(second.id), reversal(second, '26700001')],
  ['forbidden', reversalPath(second.id), new GatewayRequestError(403, 'private-reason')],
  ['unavailable', reversalPath(second.id), new GatewayRequestError(503, 'private-reason')],
] as const)('never shows a partial amount for %s', async (_label, path, data) => {
  evidence.set(path, data);
  await visit();
  expectHidden();
  expect(screen.queryByText(/بازپرداخت/)).not.toBeInTheDocument();
});
