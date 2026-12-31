import { parse as parseQuery } from 'node:querystring';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { formatMoney } from '@/lib/format';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { ORDER_PLACED, type OrderCommand, type OrderListRole } from '@/lib/order-fields';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { offerStampField } from '@/lib/place-order-fields';
import { disputeOrderHref } from '@/lib/transaction-dispute-fields';
import {
  clearUnresolvedOrder,
  restoreUnresolvedOrder,
  saveUnresolvedOrder,
} from '@/lib/unresolved-order';
import { currentSession } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import { flashHref } from '@/server/flash';
import {
  callGateway,
  callGatewayWrite,
  GatewayOutcomeUnknownError,
  GatewayRequestError,
} from '@/server/gateway';
import type { Offer } from '@/server/marketplace';
import { drawnOffer, matchesPlacementTerms, stampOffer } from '@/server/offer-stamp';
import { issueOrderCommand, ORDERS_PER_PAGE } from '@/server/orders';
import { pageContext, pageHref } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import { readOrderPurchaseFields, rewardsEnabled } from '@/server/rewards';
import type { SellerOffer } from '@/server/seller-offers';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { isBoundSubmissionId, mintSubmissionId, submissionBinding } from '@/server/submission';
import type { SupplierPerformance, SupplierSummary } from '@/server/suppliers';
import { landing as readLanding } from '@/test/landing';
import { ORDER_ID } from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';
import ProductOffersPage from '../marketplace/[productId]/page';
import { submitPlaceOrder } from '../marketplace/[productId]/place-order-actions';
import { submitSellerOffer } from '../marketplace/offers/actions';
import SellerOffersPage from '../marketplace/offers/page';
import { findPurchasePoints } from '../rewards/actions';
import { submitOrderPurchaseLookup } from '../rewards/order-purchase-action';
import SupplierPage from '../suppliers/[id]/page';
import OrdersPage from './page';
import { submitOrderCommand } from './[id]/actions';
import { IDLE_ORDER_COMMAND_FORM } from './[id]/form-state';
import OrderPage from './[id]/page';

let mockReferrer: string | null = null;
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/headers', () => ({
  headers: async () => ({ get: (name: string) => (name === 'referer' ? mockReferrer : null) }),
}));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), refresh: jest.fn() }),
  redirect: jest.fn(() => {
    throw new Error('NEXT_REDIRECT');
  }),
}));
jest.mock('@/server/orders', () => ({
  ...jest.requireActual<typeof import('@/server/orders')>('@/server/orders'),
  issueOrderCommand: jest.fn(),
}));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/unresolved-request', () => ({
  readUnresolved: jest.fn().mockResolvedValue({ kind: 'NONE' }),
}));
jest.mock('@/server/province', () => {
  const actual = jest.requireActual<typeof import('@/server/province')>('@/server/province');
  return { ...actual, provincePageEnabled: jest.fn(actual.provincePageEnabled) };
});
jest.mock('@/server/rewards', () => {
  const actual = jest.requireActual<typeof import('@/server/rewards')>('@/server/rewards');
  return { ...actual, rewardsEnabled: jest.fn(actual.rewardsEnabled) };
});
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
// Keep the shell's async organization lookup separate from order and disclosure reads.
jest.mock('@/app/PortalTenantName', () => ({
  PortalTenantName: ({ session }: { session: WebSession }) => session.organizationId,
}));
jest.mock('../marketplace/[productId]/place-order-actions', () => ({
  submitPlaceOrder: jest.fn(),
}));
jest.mock('../rewards/actions', () => ({ findPurchasePoints: jest.fn() }));
jest.mock('../rewards/order-purchase-action', () => ({ submitOrderPurchaseLookup: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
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
    WEB_INVENTORY_ROLES: ['OPERATOR'],
    WEB_INVENTORY_READER_ROLES: ['FLEET_MANAGER'],
  }),
}));

afterEach(() => {
  mockReferrer = null;
  jest.mocked(redirect).mockClear();
  jest.mocked(issueOrderCommand).mockReset();
});

const session: WebSession = {
  subject: 'USR_TEST',
  username: 'test',
  organizationId: 'ORG_A',
  accessToken: actingAccessToken('ORG_B', [], {
    org_ids: ['ORG_A', 'ORG_B'],
    org_roles: ['ORG_A:SUPPLIER', 'ORG_A:PROCUREMENT_USER', 'ORG_B:PROCUREMENT_USER'],
  }),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};

function row(role: OrderListRole, status: string) {
  return {
    id: `ORD_${role}_${status}`,
    status,
    buyerOrganizationId: role === 'BUYER' ? 'ORG_A' : 'ORG_OTHER',
    supplierOrganizationId: role === 'SUPPLIER' ? 'ORG_A' : 'ORG_OTHER',
    createdAt: '2026-09-19T08:00:00.000Z',
    totalAmountMinor: '50000',
    currency: 'IRR',
    lines: [
      {
        offerId: 'OFR_TEST',
        productId: 'PRD_TEST',
        productName: 'فیلتر روغن',
        quantity: 1,
        unitPriceMinor: '50000',
        lineTotalMinor: '50000',
        currency: 'IRR',
      },
    ],
  };
}

const all = 'همهٔ وضعیت‌ها';
const filters = () => within(screen.getByRole('navigation', { name: 'فیلتر وضعیت سفارش' }));
const href = (link: HTMLElement) => link.getAttribute('href') ?? '';

async function visit(
  url: string,
  expected: string,
  items: ReturnType<typeof row>[],
  nextCursor: string | null = null,
  active: WebSession = session,
  shipmentPages: readonly object[] = [],
): Promise<void> {
  const target = new URL(url, 'http://portal.test');
  expect(target.pathname).toBe('/orders');
  jest.mocked(currentSession).mockResolvedValue(active);
  const gateway = jest.mocked(callGateway).mockClear();
  gateway
    .mockResolvedValueOnce({ data: { items, nextCursor }, correlationId: 'orders-test' })
    .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure-test' });
  for (const data of shipmentPages) {
    gateway.mockResolvedValueOnce({ data, correlationId: 'inventory-test' });
  }
  const page = await OrdersPage({
    searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
  });
  expect(gateway).toHaveBeenCalledTimes(2 + shipmentPages.length);
  const [[request], [disclosure]] = gateway.mock.calls;
  expect(request.path).toBe(`/v1/orders?${expected}`);
  expect(disclosure.path).toBe('/v1/wallets/provider/disclosure');
  for (const [{ credential }] of gateway.mock.calls) {
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${active.accessToken}`,
      'x-organization-id': active.organizationId,
    });
  }
  const { children } = page.props as { children: ReactNode };
  cleanup();
  render(<>{children}</>);
}

describe('buyer receipt queue shipments', () => {
  const recipient = {
    ...session,
    accessToken: actingAccessToken('ORG_B', [], {
      org_ids: ['ORG_A', 'ORG_B'],
      org_roles: [
        'ORG_A:ORGANIZATION_ADMIN',
        'ORG_A:PROCUREMENT_USER',
        'ORG_B:ORGANIZATION_ADMIN',
        'ORG_B:PROCUREMENT_USER',
      ],
    }),
  };
  const query = { role: 'BUYER' };
  const url = pageHref(recipient, '/orders', query);
  const expected = `role=BUYER&limit=${ORDERS_PER_PAGE}`;
  const first = {
    ...row('BUYER', 'AWAITING_RECEIPT_CONFIRMATION'),
    id: 'ORD_01J0000000000000000000000A',
    availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE'],
  };
  const second = {
    ...first,
    id: 'ORD_01J0000000000000000000000B',
    supplierOrganizationId: 'ORG_C',
  };
  const delivered = {
    id: 'SHP_01J0000000000000000000000A',
    organizationId: first.supplierOrganizationId,
    consigneeOrganizationId: first.buyerOrganizationId,
    originWarehouseId: 'WHS_PRIVATE',
    orderReference: first.id,
    legs: [{ sequence: 1, carrierName: 'private-carrier', carrierReference: 'private-code' }],
    status: 'DELIVERED',
    createdAt: first.createdAt,
    dispatchedAt: '2026-09-20T08:00:00.000Z',
    deliveredAt: '2026-09-21T08:00:00.000Z',
    version: 3,
  };
  const transit = {
    ...delivered,
    id: 'SHP_01J0000000000000000000000B',
    orderReference: second.id,
    organizationId: second.supplierOrganizationId,
    status: 'DISPATCHED',
    deliveredAt: null,
    version: 2,
  };
  const page = (items: object[], nextCursor: string | null = null) => ({
    items,
    nextCursor,
    hasMore: nextCursor !== null,
  });
  const tracking = /رهگیری محموله/;
  const incomplete = /فهرست محموله‌ها کامل نیست/;

  it('shares consignee reads, matching each tracking link to its order and supplier only', async () => {
    jest.mocked(callGatewayWrite).mockClear();
    const wrongSupplier = {
      ...delivered,
      id: 'SHP_01J0000000000000000000000C',
      organizationId: 'ORG_C',
    };
    const unrelated = {
      ...delivered,
      id: 'SHP_01J0000000000000000000000D',
      orderReference: 'ORD_01J0000000000000000000000E',
    };
    await visit(url, expected, [first, second], null, recipient, [
      page([transit, unrelated], 'next'),
      page([wrongSupplier, delivered]),
    ]);
    const path = '/v1/shipments?limit=20&side=consignee';
    expect(
      jest
        .mocked(callGateway)
        .mock.calls.slice(2)
        .map(([request]) => request.path),
    ).toEqual([path, `${path}&cursor=next`]);
    for (const [order, shipment, label] of [
      [first, delivered, 'تحویل‌شده'],
      [second, transit, 'ارسال‌شده، در راه'],
    ] as const) {
      const item = within(screen.getByRole('link', { name: `سفارش ${order.id}` }).closest('li')!);
      expect(item.getByText(label)).toBeVisible();
      const link = item.getByRole('link', { name: tracking });
      expect(href(link)).toBe(
        pageHref(recipient, `/inventory/shipments/${shipment.id}`, { from: 'order' }),
      );
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      const detail = pageHref(recipient, `/orders/${order.id}`, query);
      expect(href(item.getByRole('link', { name: 'تأیید دریافت' }))).toBe(
        `${detail}#command-CONFIRM_RECEIPT`,
      );
    }
    expect(document.body.innerHTML).not.toMatch(/WHS_PRIVATE|private-carrier|private-code/);
    expect(screen.queryByText(incomplete)).toBeNull();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('bounds the whole queue at five pages and distinguishes partial evidence from no matches', async () => {
    await visit(
      url,
      expected,
      [first, second],
      null,
      recipient,
      Array.from({ length: 5 }, (_, i) => page(i === 0 ? [transit] : [], `more-${i}`)),
    );
    expect(screen.getAllByText(incomplete)).toHaveLength(2);
    expect(screen.queryByText(/در فهرست قابل مشاهده/)).toBeNull();
    expect(screen.getByRole('link', { name: tracking })).toHaveTextContent(transit.id);
    expect(screen.getAllByRole('link', { name: 'تأیید دریافت' })).toHaveLength(2);
  });

  it.each([
    ['missing delivery evidence', { ...delivered, deliveredAt: null }],
    ['another consignee', { ...delivered, consigneeOrganizationId: 'ORG_B' }],
    ['duplicate shipment', transit],
  ] as const)(
    'discards ambiguous evidence on %s without changing receipt actions',
    async (_, invalid) => {
      await visit(url, expected, [first, second], null, recipient, [
        page([transit], 'more'),
        page([invalid]),
      ]);
      expect(screen.getAllByText(incomplete)).toHaveLength(2);
      expect(screen.queryByRole('link', { name: tracking })).toBeNull();
      expect(screen.getAllByRole('link', { name: 'تأیید دریافت' })).toHaveLength(2);
    },
  );

  it('does not read inventory without consignee access or eligible commands', async () => {
    await visit('/orders', expected, [first]);
    expect(screen.getByRole('link', { name: 'تأیید دریافت' })).toBeVisible();
    expect(screen.queryByText(incomplete)).toBeNull();
    const blocked = { ...first, availableActions: [] };
    await visit(url, expected, [blocked], null, recipient);
    expect(screen.queryByRole('link', { name: 'تأیید دریافت' })).toBeNull();
  });

  it('rejects stale organization context before reads and starts the next queue without prior evidence', async () => {
    await visit(url, expected, [first], null, recipient, [page([delivered])]);
    expect(screen.getByRole('link', { name: tracking })).toBeVisible();
    const switched = { ...recipient, organizationId: 'ORG_B' };
    const restart = await expectOrdersRestart(
      Object.fromEntries(new URL(url, 'http://portal.test').searchParams),
      switched,
    );
    const current = { ...second, buyerOrganizationId: 'ORG_B' };
    await visit(restart, expected, [current], null, switched, [page([])]);
    expect(screen.queryByRole('link', { name: tracking })).toBeNull();
    expect(screen.getByText(/در فهرست قابل مشاهده/)).toBeVisible();
  });
});

describe.each(['SUPPLIER', 'BUYER'] as const)('orders as %s', (role) => {
  const first = `role=${role}&limit=${ORDERS_PER_PAGE}`;

  it.each([
    ['PENDING', 'در انتظار نگه‌داشت وجه'],
    ['FUNDS_HELD', 'در انتظار تأیید فروشنده'],
    ['CONFIRMED', 'پذیرفته‌شده توسط فروشنده'],
    ['AWAITING_RECEIPT_CONFIRMATION', 'در انتظار تأیید دریافت از سوی خریدار'],
    ['RECEIPT_CONFIRMED', 'دریافت تأیید شد'],
    ['SETTLING', 'در حال تسویه'],
    ['COMPLETED', 'تکمیل‌شده'],
    ['DISPUTED', 'در اختلاف'],
    ['CANCELLING', 'در حال لغو'],
    ['CANCELLED', 'لغوشده'],
    ['FAILED', 'ناموفق'],
  ])('selects %s from a later page and restores the entire queue', async (status, name) => {
    const match = row(role, status);
    const other = row(role, status === 'PENDING' ? 'FAILED' : 'PENDING');
    await visit(pageHref(session, '/orders', { role, cursor: 'old' }), `${first}&cursor=old`, [
      other,
    ]);
    const selected = href(filters().getByRole('link', { name }));
    expect(selected).toBe(pageHref(session, '/orders', { role, status }));
    await visit(selected, `${first}&status=${status}`, [match], 'more');
    expect(filters().getByRole('link', { current: true })).toHaveTextContent(name);
    expect(screen.getByText(match.id)).toBeInTheDocument();
    expect(screen.queryByText(other.id)).toBeNull();
    expect(document.querySelector('a[href*="#command-"]')).toBeNull();
    const next = href(screen.getByRole('link', { name: 'صفحهٔ بعد' }));
    expect(next).toBe(pageHref(session, '/orders', { role, status, cursor: 'more' }));
    await visit(next, `${first}&status=${status}&cursor=more`, [match]);
    const clear = href(filters().getByRole('link', { name: all }));
    expect(clear).toBe(pageHref(session, '/orders', { role }));
    await visit(clear, first, [match, other]);
    expect(filters().getByRole('link', { current: true })).toHaveTextContent(all);
    expect(screen.getByText(match.id)).toBeInTheDocument();
    expect(screen.getByText(other.id)).toBeInTheDocument();
  });

  it('recovers from an empty later page through an empty filtered queue', async () => {
    const status = role === 'BUYER' ? 'AWAITING_RECEIPT_CONFIRMATION' : 'FUNDS_HELD';
    const filtered = `${first}&status=${status}`;
    await visit(
      pageHref(session, '/orders', { role, status, cursor: 'old' }),
      `${filtered}&cursor=old`,
      [],
    );
    await visit(href(screen.getByRole('link', { name: 'بازگشت به صفحهٔ اول' })), filtered, []);
    expect(screen.getByText('سفارشی با این وضعیت پیدا نشد')).toBeInTheDocument();
    const restored = row(role, 'COMPLETED');
    await visit(href(screen.getByRole('link', { name: 'حذف فیلتر وضعیت' })), first, [restored]);
    expect(screen.getByText(restored.id)).toBeInTheDocument();
  });
});

function mockOrderReads(
  current: ReturnType<typeof row> & { availableActions: OrderCommand[] },
  simulated = true,
): void {
  jest
    .mocked(callGateway)
    .mockReset()
    .mockResolvedValueOnce({ data: current, correlationId: 'detail-test' })
    .mockResolvedValueOnce({ data: { items: [], nextCursor: null }, correlationId: 'returns-test' })
    .mockResolvedValueOnce({ data: { simulated }, correlationId: 'disclosure-test' });
}

async function followShortcut(
  url: string,
  current: ReturnType<typeof row> & { availableActions: OrderCommand[] },
  simulated = true,
): Promise<HTMLElement | null> {
  const target = new URL(url, 'http://portal.test');
  const id = decodeURIComponent(target.pathname.slice('/orders/'.length));
  mockOrderReads(current, simulated);
  const gateway = jest.mocked(callGateway);
  const page = await OrderPage({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
  });
  expect(gateway.mock.calls.map(([request]) => request.method ?? 'GET')).toEqual([
    'GET',
    'GET',
    'GET',
  ]);
  const [[request], , [disclosure]] = gateway.mock.calls;
  expect(request.path).toBe(`/v1/orders/${encodeURIComponent(current.id)}`);
  expect(disclosure.path).toBe('/v1/wallets/provider/disclosure');
  const { children } = page.props as { children: ReactNode };
  cleanup();
  render(<>{children}</>);
  expect(screen.getByText(current.id)).toBeVisible();
  return document.getElementById(target.hash.slice(1));
}

const backToQueue = (): string =>
  href(screen.getByRole('link', { name: 'بازگشت به فهرست سفارش‌ها' }));

it.each([
  ['SUPPLIER', 'CONFIRMED', 'FULFILL', 'ثبت تحویل', 'AWAITING_RECEIPT_CONFIRMATION'],
  [
    'BUYER',
    'AWAITING_RECEIPT_CONFIRMATION',
    'CONFIRM_RECEIPT',
    'تأیید دریافت',
    'RECEIPT_CONFIRMED',
  ],
] as const)(
  'returns to page two of the %s %s queue after %s without Referer',
  async (role, status, command, name, nextStatus) => {
    const first = row(role, status);
    const order = { ...first, id: 'ORD_SECOND', availableActions: [command] };
    const filter = `role=${role}&limit=${ORDERS_PER_PAGE}&status=${status}`;
    await visit(pageHref(session, '/orders', { role, status }), filter, [first], first.id);
    const second = href(screen.getByRole('link', { name: 'صفحهٔ بعد' }));
    const paged = `${filter}&cursor=${first.id}`;
    await visit(second, paged, [order]);
    const detail = href(screen.getByRole('link', { name: `سفارش ${order.id}` }));
    expect(detail).toBe(
      pageHref(session, `/orders/${order.id}`, { role, status, cursor: first.id }),
    );
    const shortcut = href(screen.getByRole('link', { name }));
    expect(shortcut).toBe(`${detail}#command-${command}`);
    const heading = await followShortcut(shortcut, order);
    expect(backToQueue()).toBe(second);
    const form = heading?.closest('form');
    if (!form) throw new Error('Missing order command form');
    if (command === 'CONFIRM_RECEIPT') {
      fireEvent.click(within(form).getByRole('checkbox'));
      jest
        .mocked(callGateway)
        .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'gate' });
    }
    const fields = new FormData(form);
    jest.mocked(issueOrderCommand).mockResolvedValueOnce({
      kind: 'CREATED',
      data: { id: order.id },
      correlationId: 'command-test',
    });
    await expect(submitOrderCommand(order.id, IDLE_ORDER_COMMAND_FORM, fields)).rejects.toThrow(
      'NEXT_REDIRECT',
    );
    expect(issueOrderCommand).toHaveBeenCalledTimes(1);
    expect(issueOrderCommand).toHaveBeenCalledWith(
      session,
      order.id,
      { command, body: {} },
      fields.get(SUBMISSION_FIELD),
    );
    const [[landing]] = jest.mocked(redirect).mock.calls;
    expect(readLanding(landing, session, order.id, [command])).toEqual({
      path: `/orders/${order.id}`,
      query: { role, status, cursor: first.id },
      bound: true,
      confirmed: command,
    });
    await followShortcut(landing, { ...order, status: nextStatus, availableActions: [] });
    expect(
      screen.getByText(command === 'FULFILL' ? 'تحویل ثبت شد.' : 'دریافت تأیید شد.'),
    ).toBeVisible();
    expect(screen.queryByRole('form', { name })).toBeNull();
    expect(backToQueue()).toBe(second);
    await visit(backToQueue(), paged, []);
    expect(screen.getByRole('link', { name: 'بازگشت به صفحهٔ اول' })).toBeVisible();
  },
);

describe('buyer receipt with a lost command response', () => {
  const queue = { role: 'BUYER', status: 'AWAITING_RECEIPT_CONFIRMATION', cursor: 'ORD_PREV' };
  const awaiting = {
    ...row('BUYER', queue.status),
    id: 'ORD_SECOND',
    confirmedAt: '2026-09-20T08:00:00.000Z',
    fulfilledAt: '2026-09-21T08:00:00.000Z',
    availableActions: ['CONFIRM_RECEIPT' as const],
  };
  const received = {
    ...awaiting,
    status: 'RECEIPT_CONFIRMED',
    receiptConfirmedAt: '2026-09-22T08:00:00.000Z',
    availableActions: ['RAISE_DISPUTE' as const],
  };
  const detail = pageHref(session, `/orders/${awaiting.id}`, queue);
  const gateway = jest.mocked(callGateway);
  const write = jest.mocked(callGatewayWrite);
  let fields: FormData;

  beforeEach(async () => {
    jest.mocked(currentSession).mockResolvedValue(session);
    jest
      .mocked(issueOrderCommand)
      .mockImplementation(
        jest.requireActual<typeof import('@/server/orders')>('@/server/orders').issueOrderCommand,
      );
    const heading = await followShortcut(`${detail}#command-CONFIRM_RECEIPT`, awaiting);
    const form = heading?.closest('form');
    if (!form) throw new Error('Missing receipt form');
    fireEvent.click(within(form).getByRole('checkbox'));
    fields = new FormData(form);
    gateway.mockReset().mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'gate' });
    write.mockReset().mockRejectedValue(new GatewayOutcomeUnknownError(503, 'lost', 'TRANSPORT'));
  });

  afterEach(() => {
    gateway.mockReset();
    write.mockReset();
  });

  it('reads the committed receipt after one POST and returns to the order without a success flash', async () => {
    gateway.mockResolvedValueOnce({ data: received, correlationId: 'order-read' });
    await expect(submitOrderCommand(awaiting.id, IDLE_ORDER_COMMAND_FORM, fields)).rejects.toThrow(
      'NEXT_REDIRECT',
    );
    expect(write).toHaveBeenCalledTimes(1);
    const [[post]] = write.mock.calls;
    expect(post).toMatchObject({
      method: 'POST',
      path: `/v1/orders/${awaiting.id}/confirm-receipt`,
      idempotencyKey: fields.get(SUBMISSION_FIELD),
    });
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
      '/v1/wallets/provider/disclosure',
      `/v1/orders/${awaiting.id}`,
    ]);
    expect(gateway.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0]);
    expect(write.mock.invocationCallOrder[0]).toBeLessThan(gateway.mock.invocationCallOrder[1]);
    const read = gateway.mock.calls[1][0];
    expect(read.method ?? 'GET').toBe('GET');
    for (const request of [post, read]) {
      expect(credentialHeaders(request.credential)).toEqual({
        authorization: `Bearer ${session.accessToken}`,
        'x-organization-id': session.organizationId,
      });
    }
    const [[landing]] = jest.mocked(redirect).mock.calls;
    expect(landing).toBe(detail);
    await followShortcut(landing, received);
    expect(backToQueue()).toBe(pageHref(session, '/orders', queue));
    expect(screen.getByText('دریافت تأیید شد')).toBeVisible();
    expect(screen.getByText(/تأیید دریافت به‌معنای تسویه نیست/)).toBeVisible();
    expect(screen.queryByText('دریافت تأیید شد.')).toBeNull();
    expect(screen.queryByRole('form', { name: 'تأیید دریافت' })).toBeNull();
    expect(document.getElementById('command-RAISE_DISPUTE')).toBeVisible();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['denied order', new GatewayRequestError(403, 'denied')],
    ['missing order', new GatewayRequestError(404, 'missing')],
    ['unavailable order', new GatewayRequestError(503, 'unavailable')],
    ['pending receipt', awaiting],
    ['wrong order', { ...received, id: 'ORD_OTHER' }],
    ['foreign buyer', { ...received, buyerOrganizationId: 'ORG_B' }],
    [
      'supplier view',
      { ...received, buyerOrganizationId: 'ORG_B', supplierOrganizationId: 'ORG_A' },
    ],
    ['same buyer and supplier', { ...received, supplierOrganizationId: 'ORG_A' }],
    ['missing fulfillment', { ...received, fulfilledAt: null }],
    ['missing receipt time', { ...received, receiptConfirmedAt: null }],
    ['bad receipt time', { ...received, receiptConfirmedAt: 'invalid' }],
    ['receipt before fulfillment', { ...received, receiptConfirmedAt: received.confirmedAt }],
    ['open dispute', { ...received, openDisputeId: 'DSP_OPEN' }],
    ['conflicting completion', { ...received, completedAt: received.receiptConfirmedAt }],
    ['receipt still offered', { ...received, availableActions: awaiting.availableActions }],
  ] as const)(
    'holds the original request without a second POST for %s',
    async (_label, evidence) => {
      if (evidence instanceof Error) gateway.mockRejectedValueOnce(evidence);
      else gateway.mockResolvedValueOnce({ data: evidence, correlationId: 'order-read' });
      const held = await submitOrderCommand(awaiting.id, IDLE_ORDER_COMMAND_FORM, fields);
      expect(held).toEqual({
        kind: 'UNCONFIRMED',
        correlationId: 'lost',
        submissionId: fields.get(SUBMISSION_FIELD),
      });
      expect(await submitOrderCommand(awaiting.id, held, fields)).toEqual(held);
      fields.set(SUBMISSION_FIELD, mintSubmissionId(session));
      expect(await submitOrderCommand(awaiting.id, held, fields)).toEqual(held);
      expect(redirect).not.toHaveBeenCalled();
      expect(gateway).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(1);
    },
  );
});

describe('order detail organization context', () => {
  const order = {
    ...row('SUPPLIER', 'CONFIRMED'),
    id: ORDER_ID,
    buyerOrganizationId: 'ORG_B',
    availableActions: ['FULFILL' as const],
  };
  const path = `/orders/${order.id}`;
  const buyer = { ...session, organizationId: 'ORG_B' };
  const queue = { role: 'SUPPLIER', status: 'CONFIRMED', cursor: 'ORD_PREV' };
  const source = pageHref(session, path, queue);

  afterEach(() => {
    jest.mocked(callGateway).mockReset();
  });

  async function expectRejected(query: Record<string, string | string[]>): Promise<void> {
    jest.mocked(currentSession).mockResolvedValue(buyer);
    mockOrderReads({ ...order, availableActions: ['RAISE_DISPUTE'] });
    const page = await OrderPage({
      params: Promise.resolve({ id: order.id }),
      searchParams: Promise.resolve(query),
    });
    const { children } = page.props as { children: ReactNode };
    cleanup();
    render(<>{children}</>);
    expect(jest.mocked(callGateway).mock.calls.map(([request]) => request.path)).toEqual([]);
    expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'بازگشت به فهرست سفارش‌ها' })).toHaveAttribute(
      'href',
      '/orders',
    );
    expect(document.body).not.toHaveTextContent(order.id);
    expect(document.body).not.toHaveTextContent('سفارش پذیرفته شد.');
    expect(document.querySelector('form, [id^="command-"]')).toBeNull();
    expect(document.getElementsByName(SUBMISSION_FIELD)).toHaveLength(0);
  }

  async function retryAfterOutage(
    url: string,
    overrides: Record<string, string | string[] | undefined> = {},
  ): Promise<string> {
    const target = new URL(url, 'http://portal.test');
    expect(target.pathname).toBe(path);
    jest.mocked(currentSession).mockResolvedValue(session);
    jest.mocked(callGatewayWrite).mockClear();
    const gateway = jest
      .mocked(callGateway)
      .mockReset()
      .mockRejectedValueOnce(new GatewayRequestError(503, 'test-outage'))
      .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure-test' });
    const page = await OrderPage({
      params: Promise.resolve({ id: ORDER_ID }),
      searchParams: Promise.resolve({ ...Object.fromEntries(target.searchParams), ...overrides }),
    });
    const { children } = page.props as { children: ReactNode };
    cleanup();
    render(<>{children}</>);
    expect(gateway.mock.calls.map(([request]) => [request.method ?? 'GET', request.path])).toEqual([
      ['GET', `/v1/orders/${ORDER_ID}`],
      ['GET', '/v1/wallets/provider/disclosure'],
    ]);
    expect(callGatewayWrite).not.toHaveBeenCalled();
    expect(issueOrderCommand).not.toHaveBeenCalled();
    expect(document.querySelector('form, [id^="command-"], [name="orderQueue"]')).toBeNull();
    expect(document.body).not.toHaveTextContent(ORDER_ID);
    expect(document.body).not.toHaveTextContent(order.lines[0].productName);
    expect(document.body).not.toHaveTextContent(formatMoney(order.totalAmountMinor));
    expect(document.body).not.toHaveTextContent('سفارش پذیرفته شد.');
    expect(backToQueue()).toBe('/orders');
    return href(screen.getByRole('link', { name: 'تلاش دوباره برای مشاهدهٔ سفارش' }));
  }

  it.each([
    ['SUPPLIER', 'CONFIRMED', 'FULFILL', 'ثبت تحویل'],
    ['BUYER', 'AWAITING_RECEIPT_CONFIRMATION', 'CONFIRM_RECEIPT', 'تأیید دریافت'],
  ] as const)(
    'recovers the filtered %s queue through a detail outage',
    async (role, status, command, name) => {
      const current = { ...row(role, status), id: ORDER_ID, availableActions: [command] };
      const cursor = row(role, status).id;
      const original = pageHref(session, '/orders', { role, status, cursor });
      const expected = `role=${role}&limit=${ORDERS_PER_PAGE}&status=${status}&cursor=${cursor}`;
      await visit(original, expected, [current]);
      const detail = href(screen.getByRole('link', { name: `سفارش ${ORDER_ID}` }));
      const retry = await retryAfterOutage(href(screen.getByRole('link', { name })));
      expect(retry).toBe(detail);
      await followShortcut(retry, current);
      const form = screen.getByRole<HTMLFormElement>('form', { name });
      expect(new FormData(form).get('orderQueue')).toBeTruthy();
      expect(backToQueue()).toBe(original);
      await visit(backToQueue(), expected, [current]);
      expect(callGatewayWrite).not.toHaveBeenCalled();
      expect(issueOrderCommand).not.toHaveBeenCalled();
    },
  );

  it('rejects the retry before reading a shared order after switching organizations', async () => {
    const retry = await retryAfterOutage(source);
    await expectRejected(Object.fromEntries(new URL(retry, 'http://portal.test').searchParams));
  });

  it.each([
    { [CONTEXT_PARAM]: undefined },
    { role: undefined },
    { role: 'PLATFORM' },
    { role: ['SUPPLIER', 'BUYER'] },
    { status: 'UNKNOWN' },
    { status: ['CONFIRMED', 'COMPLETED'] },
    { cursor: ['ORD_PREV', 'ORD_OTHER'] },
    { cursor: 'ORD_1&role=BUYER' },
    { cursor: 'a'.repeat(65) },
  ])('keeps only the organization tag for an invalid retry queue (%#)', async (invalid) => {
    expect(await retryAfterOutage(source, invalid)).toBe(`${path}?ctx=${pageContext(session)}`);
  });

  it('drops flash, replay fields and arbitrary destinations even with a valid queue', async () => {
    const url = flashHref(session, path, ORDER_ID, 'CONFIRM', {
      ...queue,
      [SUBMISSION_FIELD]: mintSubmissionId(session),
      orderQueue: 'untrusted',
      returnTo: '//foreign.test',
    });
    const retry = await retryAfterOutage(url);
    expect(retry).toBe(source);
    await followShortcut(retry, { ...order, availableActions: [] });
    expect(document.body).not.toHaveTextContent('سفارش پذیرفته شد.');
    expect(document.querySelector('[id^="command-"]')).toBeNull();
    expect(backToQueue()).toBe(pageHref(session, '/orders', queue));
  });

  it('uses the verified supplier side and discards a buyer queue after retry', async () => {
    const wrongSide = pageHref(session, path, { ...queue, role: 'BUYER' });
    const retry = await retryAfterOutage(wrongSide);
    expect(retry).toBe(wrongSide);
    await followShortcut(retry, order);
    expect(jest.mocked(callGateway).mock.calls[1][0].path).toContain('role=SUPPLIER');
    expect(screen.getByRole('form', { name: 'ثبت تحویل' })).toBeVisible();
    expect(backToQueue()).toBe('/orders');
    expect(document.getElementsByName('orderQueue')).toHaveLength(0);
  });

  it.each([
    { role: 'BUYER' },
    { role: 'PLATFORM' },
    { status: 'UNKNOWN' },
    { cursor: '//foreign.test' },
    { cursor: 'ORD_1&role=BUYER' },
  ])('drops invalid queue state %j', async (invalid) => {
    jest.mocked(currentSession).mockResolvedValue(session);
    await followShortcut(pageHref(session, path, { ...queue, ...invalid }), order);
    expect(backToQueue()).toBe('/orders');
    expect(document.getElementsByName('orderQueue')).toHaveLength(0);
  });

  it('ignores arbitrary return URLs and unsigned success flags', async () => {
    jest.mocked(currentSession).mockResolvedValue(session);
    const urls = { returnTo: 'https://foreign.test', next: '//foreign.test' };
    await followShortcut(pageHref(session, path, { ...queue, ...urls }), order);
    expect(backToQueue()).toBe(pageHref(session, '/orders', queue));
    mockReferrer = new URL(pageHref(session, path, queue), 'http://portal.test').href;
    await followShortcut(pageHref(session, path, { ...urls, flash: 'CONFIRM' }), order);
    expect(backToQueue()).toBe('/orders');
    expect(screen.queryByText('سفارش پذیرفته شد.')).toBeNull();
  });

  it('keeps the queue through a same-key retry without confirming a refused or uncertain send', async () => {
    jest.mocked(currentSession).mockResolvedValue(session);
    await followShortcut(source, order);
    const form = screen.getByRole<HTMLFormElement>('form', { name: 'ثبت تحویل' });
    const fields = new FormData(form);
    fields.set(CSRF_FIELD, 'wrong');
    await expect(submitOrderCommand(order.id, IDLE_ORDER_COMMAND_FORM, fields)).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'CSRF',
    });
    fields.set(CSRF_FIELD, session.csrfToken);
    jest.mocked(currentSession).mockResolvedValueOnce(buyer);
    await expect(submitOrderCommand(order.id, IDLE_ORDER_COMMAND_FORM, fields)).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'SUBMISSION',
    });
    expect(issueOrderCommand).not.toHaveBeenCalled();

    jest.mocked(issueOrderCommand).mockResolvedValueOnce({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: 'lost',
    });
    const held = await submitOrderCommand(order.id, IDLE_ORDER_COMMAND_FORM, fields);
    const key = fields.get(SUBMISSION_FIELD);
    expect(held).toEqual({ kind: 'UNCONFIRMED', submissionId: key, correlationId: 'lost' });
    const changed = new FormData(form);
    changed.set(SUBMISSION_FIELD, mintSubmissionId(session));
    await expect(submitOrderCommand(order.id, held, changed)).resolves.toEqual(held);
    expect(issueOrderCommand).toHaveBeenCalledTimes(1);
    expect(redirect).not.toHaveBeenCalled();

    jest.mocked(issueOrderCommand).mockResolvedValueOnce({
      kind: 'CREATED',
      data: { id: order.id },
      correlationId: 'replay',
    });
    await expect(submitOrderCommand(order.id, held, fields)).rejects.toThrow('NEXT_REDIRECT');
    expect(jest.mocked(issueOrderCommand).mock.calls.map((call) => call[3])).toEqual([key, key]);
    const [[url]] = jest.mocked(redirect).mock.calls;
    expect(readLanding(url, session, order.id, ['FULFILL'])).toEqual({
      path,
      query: queue,
      bound: true,
      confirmed: 'FULFILL',
    });
  });

  it.each([
    `http://portal.test${source}`,
    'malformed',
    `https://foreign.test${source}`,
    `http://portal.test${source.replace(order.id, 'ORD_OTHER')}`,
    `http://portal.test${pageHref(buyer, path, queue)}`,
    `http://portal.test${source}&ctx=${pageContext(session)}`,
    `http://portal.test${source}&role=SUPPLIER`,
  ])('ignores the command referrer %s', async (referrer) => {
    jest.mocked(currentSession).mockResolvedValue(session);
    mockReferrer = referrer;
    await followShortcut(flashHref(session, path, order.id, 'CONFIRM'), order);
    expect(backToQueue()).toBe('/orders');
  });

  it('rejects a supplier link after switching to the buyer of the same order', async () => {
    jest.mocked(currentSession).mockResolvedValue(session);
    const link = flashHref(session, path, order.id, 'CONFIRM');
    await followShortcut(link, order);
    expect(screen.getByText('سفارش پذیرفته شد.')).toBeVisible();
    expect(screen.getByRole('form', { name: 'ثبت تحویل' })).toBeVisible();
    await expectRejected(Object.fromEntries(new URL(link, 'http://portal.test').searchParams));
  });

  it.each([
    ['empty', ''],
    ['malformed', 'نامعتبر'],
    ['duplicate', [pageContext(buyer), pageContext(buyer)]],
  ] as const)('rejects %s tags before reading the order', async (_, tag) => {
    await expectRejected({ [CONTEXT_PARAM]: typeof tag === 'string' ? tag : [...tag] });
  });

  it.each(['bare', 'valid'])('keeps %s access scoped to the supplier', async (kind) => {
    jest.mocked(currentSession).mockResolvedValue(session);
    const query = new URLSearchParams({ [CONTEXT_PARAM]: pageContext(session) });
    await followShortcut(kind === 'bare' ? path : `${path}?${query}`, order);
    const calls = jest.mocked(callGateway).mock.calls;
    const returns = new URL(calls[1][0].path, 'http://portal.test');
    expect(returns.pathname).toBe('/v1/returns');
    expect(returns.searchParams.get('orderId')).toBe(order.id);
    expect(returns.searchParams.get('role')).toBe('SUPPLIER');
    for (const [{ credential }] of calls) {
      expect(credentialHeaders(credential)).toEqual({
        authorization: `Bearer ${session.accessToken}`,
        'x-organization-id': session.organizationId,
      });
    }
    const fields = new FormData(screen.getByRole<HTMLFormElement>('form', { name: 'ثبت تحویل' }));
    expect(fields.get(CSRF_FIELD)).toBe(session.csrfToken);
    expect(isBoundSubmissionId(fields.get(SUBMISSION_FIELD), session)).toBe(true);
    expect(isBoundSubmissionId(fields.get(SUBMISSION_FIELD), buyer)).toBe(false);
  });
});

describe('finding the supplier’s own offers from an order', () => {
  const seller = {
    ...session,
    accessToken: actingAccessToken('ORG_B', [], {
      org_ids: ['ORG_A', 'ORG_B'],
      org_roles: ['ORG_A:SUPPLIER', 'ORG_B:SUPPLIER'],
    }),
  };
  const sale = row('SUPPLIER', 'CONFIRMED');
  const lines = [
    sale.lines[0],
    { ...sale.lines[0], productId: 'PRD_SECOND', offerId: 'OFR_SECOND' },
  ];
  const order = { ...sale, lines, totalAmountMinor: '100000', availableActions: [] };
  const offers: SellerOffer[] = lines.map((line) => ({
    id: line.offerId,
    productId: line.productId,
    supplierOrganizationId: sale.supplierOrganizationId,
    status: 'PUBLISHED',
    unitPriceMinor: '73000',
    currency: 'IRR',
    availableQuantity: 4,
    minimumQuantity: 1,
    leadTimeDays: 2,
    version: 2,
    revision: '2026-10-20T12:00:00.000Z',
  }));
  const gateway = jest.mocked(callGateway);
  afterEach(() => {
    gateway.mockReset();
    jest.mocked(callGatewayWrite).mockReset();
  });

  async function openListing(url: string, viewer: WebSession, items: SellerOffer[]): Promise<void> {
    jest.mocked(currentSession).mockResolvedValue(viewer);
    gateway
      .mockReset()
      .mockResolvedValueOnce({ data: { items, nextCursor: null }, correlationId: 'seller-test' })
      .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure-test' });
    const target = new URL(url, 'http://portal.test');
    expect(target.pathname).toBe('/marketplace/offers');
    const page = await SellerOffersPage({
      searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
    });
    const { children } = page.props as { children: ReactNode };
    cleanup();
    render(<>{children}</>);
    expect(gateway.mock.calls.map(([request]) => request.method ?? 'GET')).toEqual(['GET', 'GET']);
    const [[listing], [disclosure]] = gateway.mock.calls;
    expect(disclosure.path).toBe('/v1/wallets/provider/disclosure');
    for (const request of [listing, disclosure]) {
      expect(credentialHeaders(request.credential)).toEqual({
        authorization: `Bearer ${viewer.accessToken}`,
        'x-organization-id': viewer.organizationId,
      });
    }
  }

  it('searches by the exact offer on each same-name line under the pinned seller', async () => {
    jest.mocked(currentSession).mockResolvedValue(seller);
    await followShortcut(`/orders/${order.id}`, order);
    const urls = lines.map(({ productId, offerId }) => {
      const header = screen.getByRole('rowheader', { name: new RegExp(productId) });
      const link = within(header).getByRole('link', { name: new RegExp(offerId) });
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      expect(href(link)).toBe(pageHref(seller, '/marketplace/offers', { offerQ: offerId }));
      return href(link);
    });
    for (const [index, offer] of offers.entries()) {
      await openListing(urls[index], seller, [offer]);
      expect(gateway.mock.calls[0][0].path).toBe(`/v1/offers?q=${offer.id}`);
      expect(screen.getByRole('rowheader', { name: offer.id })).toBeVisible();
    }
  });

  it('drops the original search and refuses its signed edit after switching suppliers', async () => {
    jest.mocked(currentSession).mockResolvedValue(seller);
    await followShortcut(`/orders/${order.id}`, order);
    const url = href(screen.getByRole('link', { name: /OFR_TEST/ }));
    await openListing(url, seller, [offers[0]]);
    const edit = new FormData(document.querySelector<HTMLFormElement>('details form')!);
    const switched = { ...seller, organizationId: 'ORG_B' };
    expect(edit.get(CSRF_FIELD)).toBe(seller.csrfToken);
    expect(isBoundSubmissionId(edit.get(SUBMISSION_FIELD), seller)).toBe(true);
    expect(isBoundSubmissionId(edit.get(SUBMISSION_FIELD), switched)).toBe(false);
    edit.set('availableQuantity', '6');
    edit.set('publish', 'yes');
    await openListing(url, switched, []);
    expect(gateway.mock.calls[0][0].path).toBe('/v1/offers');
    expect(document.body.innerHTML).not.toContain(offers[0].id);
    expect(screen.queryByText('ویرایش پیشنهاد')).toBeNull();
    await expect(submitSellerOffer({ kind: 'IDLE' }, edit)).resolves.toEqual({ kind: 'STALE' });
    expect(gateway).toHaveBeenCalledTimes(2);
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it.each([
    ['buyer with seller permission', session, row('BUYER', 'CONFIRMED')],
    [
      'supplier without seller permission',
      { ...session, accessToken: actingAccessToken('ORG_A') },
      sale,
    ],
    ['invalid historical offer', seller, { ...sale, lines: [{ ...lines[0], offerId: 'bad/id' }] }],
  ] as const)('omits the seller shortcut for a %s', async (_, viewer, current) => {
    jest.mocked(currentSession).mockResolvedValue(viewer);
    await followShortcut(`/orders/${current.id}`, {
      ...current,
      lines: [...current.lines],
      availableActions: [],
    });
    expect(screen.getByText(current.lines[0].offerId)).toBeVisible();
    expect(document.querySelector('a[href^="/marketplace/offers"]')).toBeNull();
  });

  it('denies the order and its shortcuts to an auditor even with seller permission', async () => {
    jest.mocked(currentSession).mockResolvedValue({
      ...session,
      accessToken: actingAccessToken('ORG_A', ['SUPPLIER', 'AUDITOR']),
    });
    gateway
      .mockReset()
      .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure-test' });
    const page = await OrderPage({
      params: Promise.resolve({ id: order.id }),
      searchParams: Promise.resolve({}),
    });
    const { children } = page.props as { children: ReactNode };
    render(<>{children}</>);
    expect(screen.getByText('دسترسی به سفارش‌ها در اختیار شما نیست.')).toBeVisible();
    expect(document.querySelector('a[href^="/marketplace/offers"]')).toBeNull();
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
      '/v1/wallets/provider/disclosure',
    ]);
  });
});

describe('supplier performance from order details', () => {
  const seller: SupplierSummary = {
    id: 'SUP_9',
    organizationId: 'ORG-SELLER',
    displayName: 'تأمین‌کنندهٔ آزمایشی',
    status: 'ACTIVE',
    capabilities: ['GOODS_SUPPLY'],
    qualifiedFor: ['GOODS_SUPPLY'],
    registeredAt: '2026-08-01T08:00:00.000Z',
  };
  const foreign = {
    ...seller,
    id: 'SUP_8',
    organizationId: 'ORG-OTHER',
    displayName: 'فروشندهٔ دیگر',
  };
  const order = {
    ...row('BUYER', 'CONFIRMED'),
    id: ORDER_ID,
    buyerOrganizationId: 'ORG-BUYER',
    supplierOrganizationId: seller.organizationId,
    availableActions: [],
  };
  const buyer: WebSession = {
    ...session,
    organizationId: order.buyerOrganizationId,
    accessToken: actingAccessToken(order.buyerOrganizationId, ['PROCUREMENT_USER', 'UNION_ADMIN']),
  };
  const scopedBuyer: WebSession = {
    ...buyer,
    accessToken: actingAccessToken('ORG-OTHER', [], {
      org_ids: ['ORG-BUYER', 'ORG-OTHER'],
      org_roles: ['ORG-BUYER:PROCUREMENT_USER', 'ORG-OTHER:UNION_ADMIN'],
    }),
  };
  const sellerViewer: WebSession = {
    ...session,
    organizationId: seller.organizationId,
    accessToken: actingAccessToken(seller.organizationId, ['SUPPLIER', 'UNION_ADMIN']),
  };
  const owner: WebSession = {
    ...sellerViewer,
    accessToken: actingAccessToken(foreign.organizationId, [], {
      org_ids: [seller.organizationId, foreign.organizationId],
      org_roles: [`${seller.organizationId}:SUPPLIER`, `${foreign.organizationId}:SUPPLIER`],
    }),
  };
  const measured = {
    supplierId: seller.id,
    organizationId: seller.organizationId,
    status: 'MEASURED',
    score: '92.40',
    formulaVersion: 2,
    windowStart: '2026-08-01T00:00:00.000Z',
    windowEnd: '2026-09-01T00:00:00.000Z',
    calculatedAt: '2026-09-01T00:00:00.000Z',
    eligibleSampleCount: 12,
    coverageBp: 10000,
    components: [
      {
        component: 'ON_TIME',
        configuredWeightBp: 10000,
        effectiveWeightBp: 10000,
        componentScoreCentis: 9240,
        sampleCount: 12,
      },
    ],
  } satisfies SupplierPerformance;
  const gateway = jest.mocked(callGateway);
  const performanceName = { name: 'عملکرد تأمین‌کننده' };
  const linkName = { name: 'بخش عملکرد تأمین‌کننده' };
  const ownLinkName = { name: /مشاهدهٔ عملکرد تأمین‌کننده/ };
  const ownUnavailable = 'گزارش عملکرد تأمین‌کننده در دسترس نیست.';
  const backName = { name: 'بازگشت به سفارش خرید' };
  const directoryName = { name: 'بازگشت به فهرست تأمین‌کنندگان' };
  const unavailable = 'پیوند بخش عملکرد تأمین‌کننده در دسترس نیست.';
  const lookupFailure = 'دریافت اطلاعات تأمین‌کنندهٔ سفارش ممکن نشد.';
  const retryName = { name: 'تلاش دوباره برای دریافت اطلاعات تأمین‌کننده' };
  const queue = { role: 'BUYER', status: 'CONFIRMED', cursor: 'ORD_PREV' };
  const queueRead = `role=BUYER&limit=${ORDERS_PER_PAGE}&status=CONFIRMED&cursor=ORD_PREV`;
  const directory = '/v1/suppliers?limit=200&organizationId=ORG-SELLER';
  const supplierPath = `/v1/suppliers/${seller.id}`;
  const performancePath = `${supplierPath}/performance`;
  const orderPath = `/v1/orders/${ORDER_ID}`;
  const supplierReads = () =>
    gateway.mock.calls.map(([r]) => r).filter((r) => r.path.startsWith('/v1/suppliers'));

  beforeEach(() => {
    jest.mocked(callGatewayWrite).mockClear();
  });

  afterEach(() => {
    gateway.mockReset();
  });

  async function openOrder(
    result: readonly SupplierSummary[] | Error | ((path: string) => unknown),
    viewer = buyer,
    current = order,
    target = new URL(
      pageHref(viewer, `/orders/${ORDER_ID}`, {
        role: 'BUYER',
        supplierId: foreign.id,
        supplierOrganizationId: foreign.organizationId,
      }),
      'http://portal.test',
    ),
  ): Promise<void> {
    jest.mocked(currentSession).mockResolvedValue(viewer);
    gateway.mockReset().mockImplementation(async ({ path }) => {
      if (path === `/v1/orders/${encodeURIComponent(current.id)}`)
        return { data: current, correlationId: 'order' };
      if (path.startsWith('/v1/returns?'))
        return { data: { items: [], nextCursor: null }, correlationId: 'returns' };
      if (path === '/v1/wallets/provider/disclosure')
        return { data: { simulated: true }, correlationId: 'disclosure' };
      if (path === directory || path.startsWith(`${directory}&cursor=`)) {
        if (result instanceof Error) throw result;
        return {
          data:
            typeof result === 'function'
              ? result(path)
              : { items: result, nextCursor: null, hasMore: false },
          correlationId: 'directory',
        };
      }
      throw new Error('Unexpected order read');
    });
    const page = await OrderPage({
      params: Promise.resolve({ id: target.pathname.slice('/orders/'.length) }),
      searchParams: Promise.resolve(parseQuery(target.search.slice(1))),
    });
    render(<>{(page.props as { children: ReactNode }).children}</>);
    expect(gateway.mock.calls.every(([request]) => (request.method ?? 'GET') === 'GET')).toBe(true);
    expect(callGatewayWrite).not.toHaveBeenCalled();
    expect(issueOrderCommand).not.toHaveBeenCalled();
  }

  async function supplierRetryTarget(): Promise<URL> {
    const path = `/orders/${ORDER_ID}`;
    const source = flashHref(buyer, path, ORDER_ID, ORDER_PLACED, {
      ...queue,
      [SUBMISSION_FIELD]: mintSubmissionId(buyer),
      [CSRF_FIELD]: 'untrusted',
      orderQueue: 'untrusted',
      supplierId: foreign.id,
      supplierOrganizationId: foreign.organizationId,
      returnTo: '//foreign.test',
    });
    await openOrder(
      new GatewayRequestError(503, 'directory-down'),
      buyer,
      order,
      new URL(source, 'http://portal.test'),
    );
    expect(supplierReads().map((request) => request.path)).toEqual([directory]);
    expect(screen.getByText(ORDER_ID)).toBeVisible();
    expect(document.body).toHaveTextContent(formatMoney(order.totalAmountMinor));
    expect(document.body).toHaveTextContent('حالت نمایشی');
    expect(document.body).toHaveTextContent('سفارش ثبت شد.');
    expect(screen.getByText(lookupFailure)).toBeVisible();
    expect(screen.queryByText(unavailable)).toBeNull();
    expect(screen.queryByRole('link', linkName)).toBeNull();
    expect(document.body).not.toHaveTextContent('directory-down');
    const retry = screen.getByRole('link', retryName);
    expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(retry.closest('form')).toBeNull();
    expect(href(retry)).toBe(pageHref(buyer, path, queue));
    const target = new URL(href(retry), 'http://portal.test');
    cleanup();
    return target;
  }

  async function performanceTarget(): Promise<URL> {
    await openOrder([seller]);
    return new URL(href(screen.getByRole('link', linkName)), 'http://portal.test');
  }

  async function openSupplier(
    target: URL,
    {
      viewer = buyer,
      record = seller,
      current = order,
      performance,
    }: {
      viewer?: WebSession;
      record?: SupplierSummary | GatewayRequestError;
      current?: typeof order | Error;
      performance?: SupplierPerformance;
    } = {},
  ): Promise<void> {
    cleanup();
    jest.mocked(currentSession).mockResolvedValue(viewer);
    gateway.mockReset().mockImplementation(async ({ path }) => {
      if (path === orderPath) {
        if (current instanceof Error) throw current;
        return { data: current, correlationId: 'order' };
      }
      if (path === `/v1${target.pathname}`) {
        if (record instanceof GatewayRequestError) throw record;
        return {
          data: { ...record, registeredBy: 'USR_TEST', qualifications: [], suspensions: [] },
          correlationId: 'supplier',
        };
      }
      if (path === performancePath && performance)
        return { data: performance, correlationId: 'performance' };
      throw new Error('Unexpected supplier read');
    });
    const page = await SupplierPage({
      params: Promise.resolve({ id: target.pathname.slice('/suppliers/'.length) }),
      searchParams: Promise.resolve(parseQuery(target.search.slice(1))),
    });
    render(<>{page.props.children}</>);
    expect(document.body).not.toHaveTextContent(ORDER_ID);
    expect(document.body).not.toHaveTextContent(formatMoney(order.totalAmountMinor));
    expect(gateway.mock.calls.every(([request]) => (request.method ?? 'GET') === 'GET')).toBe(true);
    expect(callGatewayWrite).not.toHaveBeenCalled();
  }

  async function ownTarget(): Promise<URL> {
    await openOrder([foreign, seller], owner);
    return new URL(href(screen.getByRole('link', ownLinkName)), 'http://portal.test');
  }

  it('opens the selected buyer row’s seller evidence and returns to the same filtered page', async () => {
    const position = { ...queue, cursor: 'BUYER.CONFIRMED.ORD_EARLIER.ORD_PREV' };
    const list = pageHref(buyer, '/orders', position);
    const rows = [
      { ...order, id: 'ORD_OTHER', supplierOrganizationId: foreign.organizationId },
      order,
    ];
    await visit(list, queueRead, rows, null, buyer);
    const shortcuts = screen.getAllByRole('link', performanceName);
    expect(shortcuts).toHaveLength(rows.length);
    rows.forEach(({ id }, index) => {
      const detail = pageHref(buyer, `/orders/${id}`, position);
      expect(shortcuts[index]).toHaveAttribute('href', `${detail}#order-supplier-performance`);
      expect(shortcuts[index]).toHaveAccessibleDescription(`سفارش ${id}`);
      expect(shortcuts[index]).toHaveAttribute('referrerpolicy', 'no-referrer');
    });
    expect(supplierReads()).toEqual([]);
    expect(document.querySelector('a[href^="/suppliers"], a[href*="#command-"]')).toBeNull();
    expect(document.body).not.toHaveTextContent(seller.displayName);
    expect(document.body).not.toHaveTextContent(foreign.displayName);

    const shortcut = href(shortcuts[1]);
    const target = new URL(shortcut, 'http://portal.test');
    cleanup();
    await openOrder([foreign, seller], buyer, order, target);
    const section = screen.getByRole('region', performanceName);
    expect(section).toBe(document.getElementById(target.hash.slice(1)));
    expect(section).toHaveAttribute('tabindex', '-1');
    expect(section).toHaveTextContent(seller.displayName);
    expect(document.body).not.toHaveTextContent(foreign.displayName);
    expect(supplierReads().map(({ path }) => path)).toEqual([directory]);
    const evidence = new URL(href(within(section).getByRole('link', linkName)), target);
    expect(evidence.pathname).toBe(`/suppliers/${seller.id}`);
    expect(evidence.hash).toBe('#supplier-performance');
    expect(screen.queryByRole('link', ownLinkName)).toBeNull();
    expect(backToQueue()).toBe(list);
    await visit(backToQueue(), queueRead, rows, null, buyer);
    expect(href(screen.getAllByRole('link', performanceName)[1])).toBe(shortcut);
    expect(supplierReads()).toEqual([]);
  });

  it.each([
    ['no match', buyer, [foreign], unavailable],
    ['a failed lookup', buyer, new GatewayRequestError(503, 'directory-down'), lookupFailure],
    [
      'no supplier scope',
      scopedBuyer,
      [seller],
      'اطلاعات عملکرد تأمین‌کننده برای این سفارش در دسترس نیست.',
    ],
  ] as const)('lands on a read-only status for %s', async (_case, viewer, result, message) => {
    const list = pageHref(viewer, '/orders', queue);
    await visit(list, queueRead, [order], null, viewer);
    const target = new URL(href(screen.getByRole('link', performanceName)), 'http://portal.test');
    cleanup();
    await openOrder(result, viewer, order, target);
    const section = screen.getByRole('region', performanceName);
    expect(section).toBe(document.getElementById(target.hash.slice(1)));
    expect(within(section).getByText(message)).toBeVisible();
    expect(supplierReads().map(({ path }) => path)).toEqual(viewer === buyer ? [directory] : []);
    expect(document.querySelector('a[href^="/suppliers"], [id^="command-"]')).toBeNull();
    expect(document.body).not.toHaveTextContent(foreign.displayName);
    expect(document.body).not.toHaveTextContent(seller.displayName);
    expect(backToQueue()).toBe(list);
  });

  it('omits the buyer shortcut for sales and dual-party orders', async () => {
    const sales = pageHref(owner, '/orders', { role: 'SUPPLIER' });
    await visit(sales, `role=SUPPLIER&limit=${ORDERS_PER_PAGE}`, [order], null, owner);
    expect(screen.getByText(order.id)).toBeVisible();
    expect(screen.queryByRole('link', performanceName)).toBeNull();
    const dual = { ...order, supplierOrganizationId: order.buyerOrganizationId };
    const purchases = pageHref(buyer, '/orders', { role: 'BUYER' });
    await visit(purchases, `role=BUYER&limit=${ORDERS_PER_PAGE}`, [dual], null, buyer);
    expect(screen.getByText(dual.id)).toBeVisible();
    expect(screen.queryByRole('link', performanceName)).toBeNull();
  });

  it('omits the buyer shortcut and its destination when suppliers are disabled', async () => {
    await jest.mocked(provincePageEnabled).withImplementation(
      (path) => path !== '/suppliers',
      async () => {
        await visit(pageHref(buyer, '/orders', queue), queueRead, [order], null, buyer);
        expect(screen.getByText(order.id)).toBeVisible();
        expect(screen.queryByRole('link', performanceName)).toBeNull();
        cleanup();
        await openOrder([seller]);
        expect(screen.queryByRole('region', performanceName)).toBeNull();
        expect(supplierReads()).toEqual([]);
      },
    );
  });

  it('opens only the exact seller’s measured standing despite conflicting role and supplier hints', async () => {
    const target = await ownTarget();
    expect(screen.queryByRole('region', performanceName)).toBeNull();
    const link = screen.getByRole('link', ownLinkName);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(link.closest('form')).toBeNull();
    expect(target.pathname).toBe(`/suppliers/${seller.id}`);
    expect(target.hash).toBe('#supplier-performance');
    expect([...target.searchParams.entries()]).toEqual([[CONTEXT_PARAM, pageContext(owner)]]);
    expect(screen.queryByRole('link', linkName)).toBeNull();
    expect(document.body).not.toHaveTextContent(foreign.displayName);
    expect(document.body).toHaveTextContent(formatMoney(order.totalAmountMinor));
    expect(document.body).toHaveTextContent('حالت نمایشی');
    const headers = {
      authorization: `Bearer ${owner.accessToken}`,
      'x-organization-id': seller.organizationId,
    };
    expect(supplierReads().map((request) => request.path)).toEqual([directory]);
    expect(credentialHeaders(supplierReads()[0].credential)).toEqual(headers);

    await openSupplier(target, { viewer: owner, performance: measured });
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
      supplierPath,
      performancePath,
    ]);
    for (const request of supplierReads())
      expect(credentialHeaders(request.credential)).toEqual(headers);
    const panel = screen.getByRole('region', { name: 'عملکرد تأمین‌کننده' });
    expect(panel).toContainElement(document.getElementById(target.hash.slice(1)));
    expect(panel).toHaveTextContent('۹۲٫۴۰');
    expect(screen.queryByRole('link', backName)).toBeNull();
  });

  it('explains missing measurements without presenting a score', async () => {
    await openSupplier(await ownTarget(), {
      viewer: owner,
      performance: {
        supplierId: seller.id,
        organizationId: seller.organizationId,
        status: 'UNAVAILABLE',
        reason: 'INSUFFICIENT_DATA',
      },
    });
    const panel = screen.getByRole('region', { name: 'عملکرد تأمین‌کننده' });
    expect(panel).toHaveTextContent('تعداد سفارش‌های واجد شرایط برای محاسبهٔ امتیاز کافی نیست.');
    expect(panel).not.toHaveTextContent('امتیاز کل از ۱۰۰');
  });

  it.each([
    ['organization', { ...measured, organizationId: foreign.organizationId }],
    ['supplier', { ...measured, supplierId: foreign.id }],
  ] as const)('rejects a measurement for another %s', async (_case, performance) => {
    await openSupplier(await ownTarget(), { viewer: owner, performance });
    expect(supplierReads().map((request) => request.path)).toEqual([supplierPath, performancePath]);
    expect(document.body).not.toHaveTextContent('۹۲٫۴۰');
    expect(document.body).not.toHaveTextContent('امتیاز کل از ۱۰۰');
  });

  it('rejects the seller link before any read after switching organizations with the same role', async () => {
    const target = await ownTarget();
    await openSupplier(target, { viewer: { ...owner, organizationId: foreign.organizationId } });
    expect(gateway).not.toHaveBeenCalled();
    expect(document.body).not.toHaveTextContent(seller.displayName);
    expect(screen.queryByRole('region', { name: 'عملکرد تأمین‌کننده' })).toBeNull();
  });

  it.each([
    ['missing', []],
    ['foreign', [foreign]],
    ['ambiguous', [seller, { ...seller, id: 'SUP_10' }]],
    ['invalid path', [{ ...seller, id: 'SUP_9/../SUP_8' }]],
    ['failed lookup', new GatewayRequestError(503, 'directory-down')],
  ] as const)('keeps the sale readable and reports unavailable on %s', async (_case, result) => {
    await openOrder(result, owner);
    expect(supplierReads().map((request) => request.path)).toEqual([directory]);
    expect(screen.getByText(ownUnavailable)).toBeVisible();
    expect(screen.queryByRole('link', ownLinkName)).toBeNull();
    expect(screen.queryByRole('link', linkName)).toBeNull();
    expect(screen.queryByRole('link', retryName)).toBeNull();
    expect(document.body).not.toHaveTextContent(foreign.displayName);
    expect(screen.getByText(ORDER_ID)).toBeVisible();
    expect(document.body).toHaveTextContent('حالت نمایشی');
  });

  it('omits the seller link and directory read when supplier access is disabled', async () => {
    await jest.mocked(provincePageEnabled).withImplementation(
      (path) => path !== '/suppliers',
      async () => {
        await openOrder([seller], owner);
        expect(screen.getByText(ORDER_ID)).toBeVisible();
        expect(supplierReads()).toEqual([]);
        expect(screen.queryByRole('link', ownLinkName)).toBeNull();
        expect(screen.queryByText(ownUnavailable)).toBeNull();
      },
    );
  });

  it('retries the verified buyer order and links only its seller even without measured performance', async () => {
    await openOrder([foreign, seller], buyer, order, await supplierRetryTarget());
    expect(gateway.mock.calls[0][0].path).toBe(orderPath);
    expect(backToQueue()).toBe(pageHref(buyer, '/orders', queue));
    expect(screen.queryByRole('link', retryName)).toBeNull();
    expect(screen.queryByText(lookupFailure)).toBeNull();
    expect(document.body).not.toHaveTextContent('سفارش ثبت شد.');
    expect(document.body).toHaveTextContent(formatMoney(order.totalAmountMinor));
    expect(document.body).toHaveTextContent('حالت نمایشی');
    expect(supplierReads().map((request) => request.path)).toEqual([directory]);
    expect(credentialHeaders(supplierReads()[0].credential)).toEqual({
      authorization: `Bearer ${buyer.accessToken}`,
      'x-organization-id': buyer.organizationId,
    });
    expect(screen.getByText(seller.displayName).closest('bdi')).toHaveAttribute('dir', 'auto');
    expect(screen.queryByText(foreign.displayName)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', ownLinkName)).toBeNull();
    const link = screen.getByRole('link', linkName);
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(link.closest('form')).toBeNull();
    const target = new URL(href(link), 'http://portal.test');
    expect(target.pathname).toBe(`/suppliers/${seller.id}`);
    expect(target.hash).toBe('#supplier-performance');
    expect([...target.searchParams.keys()]).toEqual(['fromOrder', CONTEXT_PARAM]);
    expect(target.searchParams.get(CONTEXT_PARAM)).toBe(pageContext(buyer));
    expect(target.href).not.toContain(ORDER_ID);
    const [payload] = target.searchParams.get('fromOrder')!.split('.');
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toEqual({
      orderId: ORDER_ID,
      exp: expect.any(Number),
    });
    await openSupplier(target);
    const panel = screen.getByRole('region', { name: 'عملکرد تأمین‌کننده' });
    expect(panel).toContainElement(document.getElementById(target.hash.slice(1)));
    expect(panel).toHaveTextContent('نتیجهٔ اندازه‌گیری‌شدهٔ عملکرد برای نمایش در دسترس نیست.');
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([supplierPath, orderPath]);
    expect(credentialHeaders(gateway.mock.calls[1][0].credential)).toEqual({
      authorization: `Bearer ${buyer.accessToken}`,
      'x-organization-id': buyer.organizationId,
    });
    expect(screen.getByRole('link', directoryName)).toHaveAttribute('href', '/suppliers');
    const back = screen.getByRole('link', backName);
    expect(back).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(back.closest('form')).toBeNull();
    expect(href(back)).toBe(pageHref(buyer, `/orders/${ORDER_ID}`, { role: 'BUYER' }));
    const destination = new URL(href(back), target);
    cleanup();
    await openOrder([seller], buyer, order, destination);
    expect(screen.getByText(ORDER_ID)).toBeVisible();
    expect(document.body).toHaveTextContent(formatMoney(order.totalAmountMinor));
    expect(document.body).toHaveTextContent('حالت نمایشی');
  });

  it.each([
    ['another seller', { ...order, supplierOrganizationId: foreign.organizationId }],
    [
      'another buyer visible to the platform reader',
      { ...order, buyerOrganizationId: 'ORG-OTHER' },
    ],
    ['another order', { ...order, id: `${ORDER_ID.slice(0, -1)}B` }],
    ['a refused read', new GatewayRequestError(403, 'denied')],
    ['an unavailable order', new GatewayRequestError(503, 'unavailable')],
    ['an interrupted read', new Error('connection lost')],
  ] as const)('omits the order link after rechecking %s', async (_case, current) => {
    await openSupplier(await performanceTarget(), { current });
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([supplierPath, orderPath]);
    expect(screen.getByRole('region', { name: 'عملکرد تأمین‌کننده' })).toBeVisible();
    expect(screen.queryByRole('link', backName)).toBeNull();
    expect(screen.getByRole('link', directoryName)).toHaveAttribute('href', '/suppliers');
  });

  it('does not read either record after an organization switch', async () => {
    await openSupplier(await performanceTarget(), { viewer: sellerViewer });
    expect(gateway).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', backName)).toBeNull();
    expect(document.body).not.toHaveTextContent(seller.displayName);
  });

  it('does not transplant the signed origin to another record of the same seller', async () => {
    const target = await performanceTarget();
    target.pathname = `/suppliers/${foreign.id}`;
    await openSupplier(target, { record: { ...seller, id: foreign.id } });
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
      `/v1/suppliers/${foreign.id}`,
    ]);
    expect(screen.queryByRole('link', backName)).toBeNull();
  });

  it.each([
    ['a different login', { viewer: { ...buyer, csrfToken: 'other-login' } }],
    ['a different user', { viewer: { ...buyer, subject: 'other-user' } }],
    ['a reassigned record', { record: { ...seller, organizationId: foreign.organizationId } }],
    ['a different record ID', { record: { ...seller, id: foreign.id } }],
    ['a missing supplier', { record: new GatewayRequestError(404, 'missing') }],
  ] as const)('skips the order read for %s', async (_case, options) => {
    await openSupplier(await performanceTarget(), options);
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([supplierPath]);
    expect(screen.queryByRole('link', backName)).toBeNull();
  });

  it.each([
    ['missing context', (query: URLSearchParams) => query.delete(CONTEXT_PARAM)],
    ['an unsigned order', (query: URLSearchParams) => query.set('fromOrder', ORDER_ID)],
    ['a duplicate', (query: URLSearchParams) => query.append('fromOrder', ORDER_ID)],
    ['a comparison', (query: URLSearchParams) => query.set('fromProduct', 'PRD_1')],
    ['a directory cursor', (query: URLSearchParams) => query.set('cursor', 'SUP_prev')],
    [
      'an arbitrary destination',
      (query: URLSearchParams) => query.set('returnTo', '//invalid.test'),
    ],
  ] as const)('ignores an origin with %s before reading the order', async (_case, change) => {
    const target = await performanceTarget();
    change(target.searchParams);
    await openSupplier(target);
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([supplierPath]);
    expect(screen.queryByRole('link', backName)).toBeNull();
    expect(screen.queryByRole('link', { name: /بازگشت به مقایسه/ })).toBeNull();
    expect(screen.getByRole('link', directoryName)).toHaveAttribute('href', '/suppliers');
  });

  it('does not link a foreign result or offer another retry after a complete read', async () => {
    await openOrder([foreign], buyer, order, await supplierRetryTarget());
    expect(supplierReads().map((request) => request.path)).toEqual([directory]);
    expect(backToQueue()).toBe(pageHref(buyer, '/orders', queue));
    expect(screen.getByText(unavailable)).toBeVisible();
    expect(screen.queryByText(lookupFailure)).toBeNull();
    expect(screen.queryByRole('link', retryName)).toBeNull();
    expect(screen.queryByRole('link', linkName)).toBeNull();
    expect(document.body).not.toHaveTextContent(foreign.displayName);
  });

  it('rechecks record access after the buyer loses its platform role', async () => {
    await openOrder([seller], scopedBuyer, order, await supplierRetryTarget());
    expect(screen.getByText(ORDER_ID)).toBeVisible();
    expect(supplierReads()).toEqual([]);
    expect(screen.queryByRole('link', retryName)).toBeNull();
    expect(screen.queryByRole('link', linkName)).toBeNull();
    expect(screen.queryByText(lookupFailure)).toBeNull();
    expect(screen.queryByText(unavailable)).toBeNull();
    expect(document.body).not.toHaveTextContent(seller.displayName);
  });

  it('rejects a buyer retry in the seller organization before any read', async () => {
    await openOrder([seller], sellerViewer, order, await supplierRetryTarget());
    expect(gateway).not.toHaveBeenCalled();
    expect(document.body).not.toHaveTextContent(ORDER_ID);
    expect(document.body).not.toHaveTextContent(formatMoney(order.totalAmountMinor));
    expect(screen.queryByRole('link', retryName)).toBeNull();
  });

  it('withholds partial results and permits a fresh order GET on rate limiting', async () => {
    await openOrder((path) => {
      if (path === directory) return { items: [seller], nextCursor: 'SUP_NEXT', hasMore: true };
      throw new GatewayRequestError(429, 'rate-limit');
    });
    expect(supplierReads().map((request) => request.path)).toEqual([
      directory,
      `${directory}&cursor=SUP_NEXT`,
    ]);
    expect(screen.getByText(lookupFailure)).toBeVisible();
    expect(screen.getByRole('link', retryName)).toHaveAttribute(
      'href',
      pageHref(buyer, `/orders/${ORDER_ID}`, { role: 'BUYER' }),
    );
    expect(screen.queryByRole('link', linkName)).toBeNull();
    expect(document.body).not.toHaveTextContent(seller.displayName);
  });

  it.each([
    ['unauthenticated', new GatewayRequestError(401, 'private')],
    ['forbidden', new GatewayRequestError(403, 'private')],
    ['not found', new GatewayRequestError(404, 'private')],
    ['unexpected error', new Error('private')],
    ['malformed response', () => ({ items: [seller], nextCursor: null })],
    ['missing continuation', () => ({ items: [seller], nextCursor: null, hasMore: true })],
    ['exhausted page bound', () => ({ items: [foreign], nextCursor: 'SUP_NEXT', hasMore: true })],
    ['ambiguous seller', [seller, { ...seller, id: 'SUP_10' }]],
  ] as const)('fails closed without a retry on %s', async (_case, result) => {
    await openOrder(result);
    expect(supplierReads().length).toBeLessThanOrEqual(2);
    expect(screen.getByText(ORDER_ID)).toBeVisible();
    expect(screen.getByText(lookupFailure)).toBeVisible();
    expect(screen.queryByRole('link', retryName)).toBeNull();
    expect(screen.queryByRole('link', linkName)).toBeNull();
    expect(document.body).not.toHaveTextContent('private');
    expect(document.body).not.toHaveTextContent(seller.displayName);
    expect(document.body).not.toHaveTextContent(foreign.displayName);
  });

  it('never sends a malformed seller organization to the directory', async () => {
    await openOrder([seller], buyer, { ...order, supplierOrganizationId: 'ORG-SELLER&limit=1' });
    expect(supplierReads()).toEqual([]);
    expect(screen.getByText(unavailable)).toBeVisible();
    expect(screen.queryByRole('link', retryName)).toBeNull();
  });

  it('does not create a retry URL for a noncanonical order ID', async () => {
    const invalid = { ...order, id: 'ORD_INVALID' };
    const target = new URL(
      pageHref(buyer, `/orders/${invalid.id}`, { role: 'BUYER' }),
      'http://portal.test',
    );
    await openOrder(new GatewayRequestError(503, 'directory-down'), buyer, invalid, target);
    expect(screen.getByText(lookupFailure)).toBeVisible();
    expect(screen.queryByRole('link', retryName)).toBeNull();
  });

  it.each([
    ['missing', []],
    ['organization ID in place of a record ID', [{ ...seller, id: seller.organizationId }]],
    ['unsafe record path', [{ ...seller, id: 'SUP_9/../SUP_8' }]],
    ['empty name', [{ ...seller, displayName: ' ' }]],
  ] as const)('keeps the order and disclosure available on %s', async (_case, result) => {
    await openOrder(result);
    expect(supplierReads().map((request) => request.path)).toEqual([directory]);
    expect(screen.getByText(unavailable)).toBeVisible();
    expect(screen.queryByText(lookupFailure)).toBeNull();
    expect(screen.queryByRole('link', retryName)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', linkName)).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(seller.displayName);
    expect(document.body).not.toHaveTextContent(foreign.displayName);
    expect(screen.getByText(ORDER_ID)).toBeVisible();
    expect(document.body).toHaveTextContent(formatMoney(order.totalAmountMinor));
    expect(document.body).toHaveTextContent('حالت نمایشی');
  });

  it('rejects a foreign order before looking up its seller or disclosing the amount', async () => {
    await openOrder([seller], scopedBuyer, { ...order, buyerOrganizationId: 'ORG-OTHER' });
    expect(screen.getByText(/این سفارش خوانده نشد/)).toBeVisible();
    expect(supplierReads()).toEqual([]);
    expect(screen.queryByRole('link', linkName)).not.toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(ORDER_ID);
    expect(document.body).not.toHaveTextContent(seller.displayName);
    expect(document.body).not.toHaveTextContent(formatMoney(order.totalAmountMinor));
  });

  it.each([
    ['buyer with a platform role only in another organization', scopedBuyer, order],
    [
      'platform reader with a supplier role only elsewhere',
      {
        ...owner,
        accessToken: actingAccessToken(seller.organizationId, ['UNION_ADMIN'], {
          org_ids: [seller.organizationId, foreign.organizationId],
          org_roles: [`${seller.organizationId}:UNION_ADMIN`, `${foreign.organizationId}:SUPPLIER`],
        }),
      },
      order,
    ],
    ['non-party platform reader', buyer, { ...order, buyerOrganizationId: 'ORG-OTHER' }],
    ['dual party', buyer, { ...order, supplierOrganizationId: order.buyerOrganizationId }],
  ] as const)(
    'skips the directory for a %s despite buyer query hints',
    async (_case, viewer, current) => {
      await openOrder([seller], viewer, current);
      expect(screen.getByText(ORDER_ID)).toBeVisible();
      expect(supplierReads()).toEqual([]);
      expect(screen.queryByRole('link', linkName)).not.toBeInTheDocument();
      expect(screen.queryByRole('link', ownLinkName)).toBeNull();
      expect(screen.queryByText(ownUnavailable)).toBeNull();
      expect(screen.queryByText(unavailable)).not.toBeInTheDocument();
      expect(document.body).not.toHaveTextContent(seller.displayName);
    },
  );
});

describe('personal purchase reward lookup from order details', () => {
  const buyer = {
    ...session,
    accessToken: actingAccessToken('ORG_B', [], {
      sub: session.subject,
      org_ids: ['ORG_A', 'ORG_B'],
      org_roles: ['ORG_A:PROCUREMENT_USER', 'ORG_A:SUPPLIER', 'ORG_A:DRIVER', 'ORG_B:DRIVER'],
    }),
  };
  const completed = { ...row('BUYER', 'COMPLETED'), id: ORDER_ID, availableActions: [] };
  const lookup = { name: 'جست‌وجوی امتیاز خرید' };
  const manualLookup = 'جست‌وجوی دستی در صفحهٔ پاداش‌ها';
  const copy = { name: 'کپی شناسهٔ سفارش' };
  const reference = { name: 'شناسهٔ سفارش' };
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const writeText = jest.fn<Promise<void>, [string]>();

  beforeEach(() => {
    jest.mocked(currentSession).mockResolvedValue(buyer);
    jest.mocked(callGatewayWrite).mockClear();
    jest.mocked(findPurchasePoints).mockClear();
    jest
      .mocked(submitOrderPurchaseLookup)
      .mockReset()
      .mockResolvedValue({ kind: 'REWARD_UNAVAILABLE' });
    writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  });

  afterEach(() => {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
  });

  async function openWithBuyerHints(): Promise<void> {
    const page = await OrderPage({
      params: Promise.resolve({ id: ORDER_ID }),
      searchParams: Promise.resolve({
        [CONTEXT_PARAM]: pageContext(buyer),
        role: 'BUYER',
        status: 'COMPLETED',
        orderId: ORDER_ID,
      }),
    });
    const { children } = page.props as { children: ReactNode };
    render(<>{children}</>);
  }

  function expectLookupHidden(): void {
    expect(document.getElementById('order-purchase-rewards')).toBeNull();
    expect(screen.queryByRole('button', lookup)).not.toBeInTheDocument();
    expect(screen.queryByRole('link', lookup)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', copy)).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', reference)).not.toBeInTheDocument();
    expect(findPurchasePoints).not.toHaveBeenCalled();
    expect(submitOrderPurchaseLookup).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  }

  it('submits only the fetched purchase through the protected action without assuming an award', async () => {
    const otherId = `ORD_${'9'.repeat(26)}`;
    await followShortcut(
      pageHref(buyer, `/orders/${ORDER_ID}`, { orderId: otherId, role: 'SUPPLIER', points: '500' }),
      completed,
    );
    const section = screen.getByRole('region', { name: 'پیگیری امتیاز خرید' });
    const button = within(section).getByRole('button', lookup);
    const form = button.closest('form');
    if (!form) throw new Error('Missing purchase lookup form');
    expect(form).toHaveAttribute('dir', 'rtl');
    expect(section.innerHTML).not.toContain(buyer.accessToken);
    expect(section.innerHTML).not.toContain(buyer.refreshToken);
    expect(section.innerHTML).not.toContain(otherId);
    expect(form).toHaveTextContent(
      /^تکمیل سفارش، ثبت امتیاز را تضمین نمی‌کند\.\s*جست‌وجوی امتیاز خرید$/,
    );
    expect(button).toBeVisible();
    expect(button).toHaveAttribute('type', 'submit');
    expect(within(section).getByText(manualLookup).closest('details')).not.toHaveAttribute('open');
    expect(
      section.querySelectorAll('[href*="ORD_"], [action*="ORD_"], [formaction*="ORD_"]'),
    ).toHaveLength(0);
    expect(findPurchasePoints).not.toHaveBeenCalled();
    expect(submitOrderPurchaseLookup).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(button);
    });
    expect(submitOrderPurchaseLookup).toHaveBeenCalledTimes(1);
    expect(findPurchasePoints).not.toHaveBeenCalled();
    const [[before, fields]] = jest.mocked(submitOrderPurchaseLookup).mock.calls;
    expect(before).toEqual({ kind: 'READY' });
    expect([...fields.keys()].sort()).toEqual([CSRF_FIELD, SUBMISSION_FIELD, 'orderProof'].sort());
    const submission = fields.get(SUBMISSION_FIELD);
    if (typeof submission !== 'string') throw new Error('Missing submission');
    const proof = fields.get('orderProof');
    expect(readOrderPurchaseFields(buyer, submission, proof)).toEqual({
      orderId: ORDER_ID,
      supplierOrganizationId: completed.supplierOrganizationId,
    });
    expect(readOrderPurchaseFields(buyer, mintSubmissionId(buyer), proof)).toEqual({
      lookup: 'stale',
    });
    expect(
      readOrderPurchaseFields({ ...buyer, organizationId: 'ORG_B' }, submission, proof),
    ).not.toHaveProperty('orderId');
    expect(within(section).getByRole('alert')).toHaveTextContent(
      'جست‌وجوی امتیاز خرید موقتاً ممکن نیست.',
    );

    expect(fields.get(CSRF_FIELD)).toBe(buyer.csrfToken);
    expect(isBoundSubmissionId(fields.get(SUBMISSION_FIELD), buyer)).toBe(true);
    expect(
      isBoundSubmissionId(fields.get(SUBMISSION_FIELD), { ...buyer, organizationId: 'ORG_B' }),
    ).toBe(false);
    expect(writeText).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('links to scoped purchase history without forwarding the reference and copies only on request', async () => {
    await followShortcut(
      pageHref(buyer, `/orders/${ORDER_ID}`, { role: 'SUPPLIER', orderId: ORDER_ID }),
      completed,
    );
    fireEvent.click(screen.getByText(manualLookup));
    const link = screen.getByRole('link', lookup);
    expect(href(link)).toBe(pageHref(buyer, '/rewards#recent-grants', { history: 'purchases' }));
    expect(href(link)).not.toContain(ORDER_ID);
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(screen.getByText(/ثبت امتیاز را تضمین نمی‌کند/)).toBeVisible();
    const input = screen.getByRole('textbox', reference);
    expect(input).toHaveValue(ORDER_ID);
    expect(input).toHaveAttribute('readonly');
    expect(input).toHaveAttribute('dir', 'ltr');
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', copy));
    expect(await screen.findByText('شناسهٔ سفارش کپی شد.')).toBeVisible();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith(ORDER_ID);
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('selects the complete reference for manual copying when clipboard access fails', async () => {
    writeText.mockRejectedValueOnce(new Error('clipboard denied'));
    await followShortcut(pageHref(buyer, `/orders/${ORDER_ID}`), completed);
    fireEvent.click(screen.getByText(manualLookup));
    fireEvent.click(screen.getByRole('button', copy));
    expect(await screen.findByText(/شناسهٔ انتخاب‌شده را دستی کپی کنید/)).toBeVisible();
    const input = screen.getByRole<HTMLInputElement>('textbox', reference);
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(ORDER_ID.length);
    expect(screen.queryByText('شناسهٔ سفارش کپی شد.')).not.toBeInTheDocument();
  });

  it('hides the reference and lookup when rewards are disabled', async () => {
    jest.mocked(rewardsEnabled).mockReturnValueOnce(false);
    await followShortcut(pageHref(buyer, `/orders/${ORDER_ID}`), completed);
    expectLookupHidden();
  });

  it.each([
    ['a foreign buyer', { ...completed, buyerOrganizationId: 'ORG_B' }],
    ['a mismatched order', { ...completed, id: `ORD_${'9'.repeat(26)}` }],
    ['a denied read', new GatewayRequestError(403, 'denied')],
  ] as const)('does not expose a lookup or amount for %s', async (_, result) => {
    const gateway = jest.mocked(callGateway).mockReset();
    if (result instanceof GatewayRequestError) gateway.mockRejectedValueOnce(result);
    else gateway.mockResolvedValueOnce({ data: result, correlationId: 'detail-test' });
    gateway.mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure-test' });
    await openWithBuyerHints();
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
      `/v1/orders/${ORDER_ID}`,
      '/v1/wallets/provider/disclosure',
    ]);
    expect(document.body).not.toHaveTextContent(ORDER_ID);
    expect(document.body).not.toHaveTextContent(formatMoney(completed.totalAmountMinor));
    expectLookupHidden();
  });

  it('does not turn a non-party platform read into a personal purchase', async () => {
    jest.mocked(currentSession).mockResolvedValue({
      ...buyer,
      accessToken: actingAccessToken('ORG_A', ['UNION_ADMIN'], { sub: buyer.subject }),
    });
    jest
      .mocked(callGateway)
      .mockReset()
      .mockResolvedValueOnce({
        data: { ...completed, buyerOrganizationId: 'ORG_B' },
        correlationId: 'detail-test',
      })
      .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure-test' });
    await openWithBuyerHints();
    expect(screen.getByText(ORDER_ID)).toBeVisible();
    expectLookupHidden();
  });

  it('rejects a stale buyer link before loading the order', async () => {
    jest.mocked(currentSession).mockResolvedValue({ ...buyer, organizationId: 'ORG_B' });
    jest.mocked(callGateway).mockReset();
    await openWithBuyerHints();
    expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
    expect(callGateway).not.toHaveBeenCalled();
    expectLookupHidden();
  });

  it('requires a session before reading the order or offering a lookup', async () => {
    jest.mocked(currentSession).mockResolvedValue(null);
    jest.mocked(callGateway).mockReset();
    await expect(openWithBuyerHints()).rejects.toThrow('NEXT_REDIRECT');
    expect(redirect).toHaveBeenCalledWith(expect.stringMatching(/^\/login\?/));
    expect(callGateway).not.toHaveBeenCalled();
    expectLookupHidden();
  });

  it('keeps the personal lookup hidden for an auditor with a reader role', async () => {
    const auditor = {
      ...buyer,
      accessToken: actingAccessToken('ORG_A', ['AUDITOR', 'DRIVER'], { sub: buyer.subject }),
    };
    jest.mocked(currentSession).mockResolvedValue(auditor);
    const gateway = jest.mocked(callGateway).mockReset();
    gateway.mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure-test' });
    await openWithBuyerHints();
    expect(screen.getByText('دسترسی به سفارش‌ها در اختیار شما نیست.')).toBeVisible();
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
      '/v1/wallets/provider/disclosure',
    ]);
    expectLookupHidden();
  });

  it('requires a personal actor even with a reward reader role', async () => {
    const anonymous = {
      ...buyer,
      accessToken: actingAccessToken('ORG_A', ['PROCUREMENT_USER', 'DRIVER']),
    };
    jest.mocked(currentSession).mockResolvedValue(anonymous);
    await followShortcut(pageHref(anonymous, `/orders/${ORDER_ID}`), completed);
    expectLookupHidden();
  });

  it.each([
    ['malformed reference', { ...completed, id: 'ORD_INVALID' }],
    ['ambiguous buyer and seller', { ...completed, supplierOrganizationId: 'ORG_A' }],
  ] as const)('omits a purchase lookup for a %s', async (_, current) => {
    await followShortcut(pageHref(buyer, `/orders/${current.id}`), current);
    expectLookupHidden();
  });

  it.each([
    ['SUPPLIER', 'COMPLETED'],
    ['BUYER', 'AWAITING_RECEIPT_CONFIRMATION'],
    ['BUYER', 'CANCELLED'],
  ] as const)('ignores forged buyer and completion filters for %s / %s', async (side, status) => {
    await followShortcut(
      pageHref(buyer, `/orders/${ORDER_ID}`, { role: 'BUYER', status: 'COMPLETED' }),
      { ...row(side, status), id: ORDER_ID, availableActions: [] },
    );
    expectLookupHidden();
  });

  it('does not borrow a reward reader role from another organization', async () => {
    const otherReader = {
      ...buyer,
      accessToken: actingAccessToken('ORG_B', [], {
        sub: session.subject,
        org_ids: ['ORG_A', 'ORG_B'],
        org_roles: ['ORG_A:PROCUREMENT_USER', 'ORG_B:DRIVER'],
      }),
    };
    jest.mocked(currentSession).mockResolvedValue(otherReader);
    await followShortcut(pageHref(otherReader, `/orders/${ORDER_ID}`), completed);
    expectLookupHidden();
  });
});

describe('comparing again from a completed purchase', () => {
  const purchase = row('BUYER', 'COMPLETED');
  const first = { ...purchase.lines[0], quantity: 5, lineTotalMinor: '250000' };
  const second = { ...purchase.lines[0], productId: 'PRD_SECOND', offerId: 'OFR_SECOND' };
  const order = {
    ...purchase,
    supplierOrganizationId: 'ORG-SELLER',
    lines: [first, second],
    totalAmountMinor: '300000',
  };
  const repriced: Offer = {
    id: first.offerId,
    productId: first.productId,
    supplierOrganizationId: order.supplierOrganizationId,
    unitPriceMinor: '73000',
    currency: 'IRR',
    availableQuantity: 4,
    leadTimeDays: 5,
    minimumQuantity: 1,
    version: 7,
    supplierQualification: 'QUALIFIED',
  };

  const fresh: Offer = {
    ...repriced,
    id: 'OFR_FRESH',
    supplierOrganizationId: 'ORG-FRESH',
    unitPriceMinor: '81000',
    availableQuantity: 6,
  };

  function firstLink(): string {
    return href(screen.getByRole('link', { name: /مقایسهٔ پیشنهادهای فعلی.*PRD_TEST/ }));
  }

  async function compare(
    url: string,
    items: Offer[],
    overrides: Record<string, string | string[] | undefined> = {},
  ): Promise<void> {
    const target = new URL(url, 'http://portal.test');
    const productId = target.pathname.slice('/marketplace/'.length);
    const query = { ...Object.fromEntries(target.searchParams), ...overrides };
    const gateway = jest.mocked(callGateway).mockClear();
    const product = {
      id: productId,
      sku: 'SKU-1',
      name: first.productName,
      category: 'PARTS',
      kind: 'GOOD',
      unit: 'عدد',
    };
    gateway
      .mockResolvedValueOnce({ data: product, correlationId: 'product' })
      .mockResolvedValueOnce({ data: { items }, correlationId: 'offers' })
      .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure' });
    if (items.length) {
      const sellers = items.map(({ supplierOrganizationId }, index) => ({
        id: `SUP_${index}`,
        organizationId: supplierOrganizationId,
        displayName: 'بازرگانی البرز',
        status: 'ACTIVE',
        capabilities: ['GOODS_SUPPLY'],
        qualifiedFor: ['GOODS_SUPPLY'],
        registeredAt: '2026-08-01T08:00:00.000Z',
      }));
      gateway.mockResolvedValueOnce({
        data: { items: sellers, nextCursor: null, hasMore: false },
        correlationId: 'directory',
      });
    }
    const page = await ProductOffersPage({
      params: Promise.resolve({ productId }),
      searchParams: Promise.resolve(query),
    });
    cleanup();
    render(<>{(page.props as { children: ReactNode }).children}</>);
    const path = `/v1/products/${productId}`;
    const sort = query[CONTEXT_PARAM] ? '?sort=PRICE_ASC' : '';
    expect(gateway.mock.calls.slice(0, 2).map(([request]) => request.path)).toEqual([
      path,
      `${path}/offers${sort}`,
    ]);
    for (const [request] of gateway.mock.calls) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(credentialHeaders(request.credential)).toEqual({
        authorization: `Bearer ${session.accessToken}`,
        'x-organization-id': session.organizationId,
      });
    }
    expect(submitPlaceOrder).not.toHaveBeenCalled();
  }

  beforeEach(async () => {
    jest.mocked(currentSession).mockResolvedValue(session);
    await followShortcut(`/orders/${order.id}`, { ...order, availableActions: ['REVIEW'] });
  });

  async function checkBuyerRecovery(): Promise<void> {
    const form = within(screen.getByRole('form', { name: 'ثبت سفارش' }));
    const link = form.getByRole('link', { name: 'فهرست سفارش‌ها' });
    const target = href(link);
    expect(target).toBe(pageHref(session, '/orders', { role: 'BUYER' }));
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');

    const writes = jest.mocked(callGatewayWrite).mockClear();
    // Let the page harness handle navigation in place of jsdom.
    link.addEventListener('click', (event) => event.preventDefault(), { once: true });
    fireEvent.click(link);
    const own = row('BUYER', 'PENDING');
    await visit(target, `role=BUYER&limit=${ORDERS_PER_PAGE}`, [own]);
    expect(screen.getByText(own.id)).toBeVisible();
    expect(writes).not.toHaveBeenCalled();

    const query = Object.fromEntries(new URL(target, 'http://portal.test').searchParams);
    await expectOrdersRestart(query, { ...session, organizationId: 'ORG_B' });
    expect(document.body).not.toHaveTextContent(own.id);
    await expectOrdersRestart({ ...query, [CONTEXT_PARAM]: 'invalid' }, session);
    expect(submitPlaceOrder).not.toHaveBeenCalled();
  }

  it('checks the original buyer list without posting a mismatched line', async () => {
    await compare(firstLink(), [fresh]);
    const form = screen.getByRole('form', { name: 'ثبت سفارش' });
    fireEvent.change(within(form).getByRole('combobox'), { target: { value: fresh.id } });
    // Simulate a browser restoring a different quantity without a change event.
    within(form).getByRole<HTMLInputElement>('textbox').value = '4';
    fireEvent.submit(form);
    expect(screen.getByText(/اطلاعات فرم با خلاصهٔ سفارش یکسان نیست/)).toBeVisible();
    await checkBuyerRecovery();
  });

  it('checks the original buyer list without resending or discarding an unresolved order', async () => {
    const binding = submissionBinding(session);
    const submissionId = mintSubmissionId(session);
    try {
      saveUnresolvedOrder(
        fresh.productId,
        {
          submissionId,
          values: { offerId: fresh.id, quantity: '5', offerStamp: stampOffer(session, fresh) },
          correlationId: 'COR_ORIGINAL',
        },
        binding,
      );
      await compare(firstLink(), [fresh]);
      expect(screen.getByText(/COR_ORIGINAL/)).toBeVisible();
      await checkBuyerRecovery();
      const restored = restoreUnresolvedOrder(
        fresh.productId,
        binding,
        webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
      );
      expect(restored?.order.submissionId).toBe(submissionId);
    } finally {
      clearUnresolvedOrder(fresh.productId, submissionId, binding);
    }
  });

  it('compares the completed line quantity against fresh stock and requires a new selection', async () => {
    const links = order.lines.map(({ productId, offerId, quantity }) => {
      const row = within(screen.getByRole('row', { name: (name) => name.includes(offerId) }));
      const link = row.getByRole('link', { name: /مقایسهٔ پیشنهادهای فعلی/ });
      expect(link).toHaveAccessibleName(expect.stringContaining(productId));
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      expect(href(link)).toBe(
        pageHref(session, `/marketplace/${productId}`, {
          sort: 'PRICE_ASC',
          quantity: String(quantity),
        }),
      );
      return href(link);
    });
    const review = screen.getByRole<HTMLFormElement>('form', { name: 'ثبت نظر' });
    const previous = new FormData(review).get(SUBMISSION_FIELD);
    expect(isBoundSubmissionId(previous, session)).toBe(true);
    await compare(links[0], [repriced, fresh]);
    expect(screen.getByRole('textbox', { name: /تعداد برای مقایسه/ })).toHaveValue('5');
    const [short, eligible] = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(short).toHaveTextContent('موجودی کافی نیست');
    expect(short).not.toHaveTextContent('جمع برآوردی');
    expect(within(short).getByRole('button')).toBeDisabled();
    const total = formatMoney(405000n);
    expect(eligible).toHaveTextContent(`جمع برآوردی: ${total}`);
    expect(screen.getAllByText(/جمع برآوردی:/)).toHaveLength(1);
    const form = screen.getByRole<HTMLFormElement>('form', { name: 'ثبت سفارش' });
    const fields = new FormData(form);
    expect(fields.get(CSRF_FIELD)).toBe(session.csrfToken);
    expect(isBoundSubmissionId(fields.get(SUBMISSION_FIELD), session)).toBe(true);
    expect(fields.get(SUBMISSION_FIELD)).not.toBe(previous);
    const stamp = drawnOffer(session, fields.get(offerStampField(first.offerId)), first.offerId);
    expect(stamp?.version).toBe(repriced.version);
    expect(matchesPlacementTerms(session, stamp!, repriced)).toBe(true);
    expect(
      matchesPlacementTerms(session, stamp!, { ...repriced, unitPriceMinor: first.unitPriceMinor }),
    ).toBe(false);
    expect(within(form).getByRole('combobox')).toHaveValue('');
    expect(within(form).getByRole('textbox')).toHaveValue('5');
    const submit = within(form).getByRole('button', { name: 'ثبت سفارش' });
    expect(submit).toBeDisabled();
    fireEvent.click(within(eligible).getByRole('button'));
    expect(within(form).getByRole('combobox')).toHaveValue(fresh.id);
    expect(form).toHaveTextContent(total);
    const selected = drawnOffer(session, fields.get(offerStampField(fresh.id)), fresh.id);
    expect(matchesPlacementTerms(session, selected!, fresh)).toBe(true);
    expect(form).not.toHaveTextContent(formatMoney(first.unitPriceMinor));
    expect(submit).toBeEnabled();
    fireEvent.change(screen.getByRole('textbox', { name: /تعداد برای مقایسه/ }), {
      target: { value: '۷' },
    });
    expect(within(form).getByRole('textbox')).toHaveValue('۷');
    expect(screen.queryByText(/جمع برآوردی:/)).toBeNull();
    expect(submit).toBeDisabled();
    expect(submitPlaceOrder).not.toHaveBeenCalled();
  });

  it.each(
    ['0', '-1', '1.5', '1e2', '1000001', '05', ' 5 ', ['5', '6']].map((quantity) => ({ quantity })),
  )('ignores malformed quantity $quantity', async ({ quantity }) => {
    await compare(firstLink(), [fresh], { quantity });
    expect(screen.getByRole('textbox', { name: /تعداد برای مقایسه/ })).toHaveValue('');
    expect(screen.queryByText(/جمع برآوردی:/)).toBeNull();
    expect(screen.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
  });

  it('does not prefill a bare product page from unbound query values', async () => {
    await compare(firstLink(), [fresh], { [CONTEXT_PARAM]: undefined, quantity: '5' });
    expect(screen.getByRole('textbox', { name: /تعداد برای مقایسه/ })).toHaveValue('');
    expect(screen.queryByText(/جمع برآوردی:/)).toBeNull();
  });

  it('rejects a stale organization before looking up the product or preparing checkout', async () => {
    const target = new URL(firstLink(), 'http://portal.test');
    jest.mocked(currentSession).mockResolvedValue({ ...session, organizationId: 'ORG_B' });
    const gateway = jest.mocked(callGateway).mockClear();
    const page = await ProductOffersPage({
      params: Promise.resolve({ productId: first.productId }),
      searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
    });
    cleanup();
    render(<>{(page.props as { children: ReactNode }).children}</>);
    expect(gateway).not.toHaveBeenCalled();
    expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
    expect(screen.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(document.getElementsByName(SUBMISSION_FIELD)).toHaveLength(0);
    expect(submitPlaceOrder).not.toHaveBeenCalled();
  });

  it('offers no checkout for a withdrawn line', async () => {
    const link = screen.getByRole('link', { name: /مقایسهٔ پیشنهادهای فعلی.*PRD_SECOND/ });
    await compare(href(link), []);
    expect(screen.getByText('هیچ پیشنهادی منتشر نشده')).toBeVisible();
    expect(screen.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(document.getElementsByName(SUBMISSION_FIELD)).toHaveLength(0);
  });
});

it.each([
  ['SUPPLIER', 'FUNDS_HELD', 'CONFIRM', 'پذیرش سفارش'],
  ['SUPPLIER', 'CONFIRMED', 'FULFILL', 'ثبت تحویل'],
  ['BUYER', 'AWAITING_RECEIPT_CONFIRMATION', 'CONFIRM_RECEIPT', 'تأیید دریافت'],
] as const)('opens each %s order’s own %s form for %s', async (role, status, command, name) => {
  const orders = ['ORD_FIRST', 'ORD_SECOND'].map((id) => ({
    ...row(role, status),
    id,
    availableActions: [command],
  }));
  await visit(
    pageHref(session, '/orders', { role }),
    `role=${role}&limit=${ORDERS_PER_PAGE}`,
    orders,
  );
  expect(document.querySelector('form')).toBeNull();
  const links = orders.map(({ id }) => {
    const link = screen.getByRole('link', { name, description: `سفارش ${id}` });
    expect(href(link)).toBe(`${pageHref(session, `/orders/${id}`, { role })}#command-${command}`);
    return href(link);
  });
  for (const [index, order] of orders.entries()) {
    const heading = await followShortcut(links[index], order);
    expect(heading?.closest('form')).toHaveFormValues({ command });
  }
});

it('cannot execute stale acceptance after the supplier order has advanced', async () => {
  const prior = { ...row('SUPPLIER', 'FUNDS_HELD'), availableActions: ['CONFIRM'] };
  await visit(
    pageHref(session, '/orders', { role: 'SUPPLIER' }),
    `role=SUPPLIER&limit=${ORDERS_PER_PAGE}`,
    [prior],
  );
  const url = href(screen.getByRole('link', { name: 'پذیرش سفارش' }));
  expect(
    await followShortcut(url, { ...prior, status: 'CONFIRMED', availableActions: ['FULFILL'] }),
  ).toBeNull();
  expect(document.querySelector('input[value="CONFIRM"]')).toBeNull();
  expect(screen.getByRole('form', { name: 'ثبت تحویل' })).toHaveFormValues({ command: 'FULFILL' });
});

it('drops fulfilment when the service withdraws permission without a status change', async () => {
  const prior = { ...row('SUPPLIER', 'CONFIRMED'), availableActions: ['FULFILL'] };
  await visit(
    pageHref(session, '/orders', { role: 'SUPPLIER' }),
    `role=SUPPLIER&limit=${ORDERS_PER_PAGE}`,
    [prior],
  );
  const url = href(screen.getByRole('link', { name: 'ثبت تحویل' }));
  expect(await followShortcut(url, { ...prior, availableActions: [] })).toBeNull();
  expect(document.querySelector('form')).toBeNull();
});

it('withholds the receipt form when the fresh disclosure no longer permits settlement', async () => {
  const order = {
    ...row('BUYER', 'AWAITING_RECEIPT_CONFIRMATION'),
    availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE'] as OrderCommand[],
  };
  await visit(
    pageHref(session, '/orders', { role: 'BUYER' }),
    `role=BUYER&limit=${ORDERS_PER_PAGE}`,
    [order],
  );
  const url = href(screen.getByRole('link', { name: 'تأیید دریافت' }));
  expect(await followShortcut(url, order, false)).toBeNull();
  expect(document.querySelector('input[value="CONFIRM_RECEIPT"]')).toBeNull();
  expect(screen.getByRole('form', { name: 'ثبت اختلاف' })).toHaveFormValues({
    command: 'RAISE_DISPUTE',
  });
});

async function expectOrdersRestart(
  query: Record<string, string | string[]>,
  active: WebSession,
): Promise<string> {
  jest.mocked(currentSession).mockResolvedValue(active);
  const gateway = jest.mocked(callGateway).mockReset();
  gateway.mockResolvedValue({ data: {}, correlationId: 'unexpected' });
  jest.mocked(callGatewayWrite).mockReset();
  cleanup();
  const page = await OrdersPage({ searchParams: Promise.resolve(query) });
  render(page);
  expect(document.querySelector('[data-workspace-tenant]')).toHaveTextContent(
    active.organizationId!,
  );
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([]);
  expect(jest.mocked(callGatewayWrite).mock.calls).toHaveLength(0);
  gateway.mockReset();
  expect(document.querySelector('form[action="/auth/logout"]')).toHaveFormValues({
    [CSRF_FIELD]: active.csrfToken,
  });
  const main = within(screen.getByRole('main'));
  expect(main.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
  expect(screen.getByRole('main').querySelector('form')).toBeNull();
  expect(main.queryByRole('navigation', { name: 'فیلتر وضعیت سفارش' })).toBeNull();
  const restart = href(main.getByRole('link', { name: 'بازگشت به فهرست سفارش‌ها' }));
  expect(restart).toBe('/orders');
  return restart;
}

it('rejects a buyer’s dispute fallback after switching to the same order’s authorized supplier', async () => {
  const buyer = { ...session, organizationId: 'ORG_B' };
  const order = { ...row('SUPPLIER', 'CONFIRMED'), buyerOrganizationId: buyer.organizationId };
  const fallback = disputeOrderHref(pageContext(buyer), null);
  const first = `role=BUYER&limit=${ORDERS_PER_PAGE}`;
  await visit(fallback, first, [order], null, buyer);
  expect(screen.getByText(order.id)).toBeVisible();

  const target = new URL(fallback, 'http://portal.test');
  const restart = await expectOrdersRestart(Object.fromEntries(target.searchParams), session);
  expect(document.body).not.toHaveTextContent(order.id);
  const own = row('BUYER', 'PENDING');
  await visit(restart, first, [own]);
  expect(screen.getByText(own.id)).toBeVisible();
  await visit(
    pageHref(session, '/orders', { role: 'SUPPLIER' }),
    `role=SUPPLIER&limit=${ORDERS_PER_PAGE}`,
    [order],
  );
  expect(screen.getByText(order.id)).toBeVisible();
});

it('rejects duplicate organization tags even when the first one matches', async () => {
  await expectOrdersRestart({ [CONTEXT_PARAM]: [pageContext(session), 'invalid'] }, session);
});

it('rejects the previous organization’s queue and withholds out-of-scope results on restart', async () => {
  const prior = { ...row('SUPPLIER', 'FUNDS_HELD'), availableActions: ['CONFIRM'] };
  await visit(
    pageHref(session, '/orders', { role: 'SUPPLIER' }),
    `role=SUPPLIER&limit=${ORDERS_PER_PAGE}`,
    [prior],
  );
  expect(screen.getByRole('link', { name: 'پذیرش سفارش' })).toBeVisible();
  const link = href(filters().getByRole('link', { name: 'در انتظار تأیید فروشنده' }));
  const buyer = { ...session, organizationId: 'ORG_B' };
  const target = new URL(link, 'http://portal.test');
  const restart = await expectOrdersRestart(Object.fromEntries(target.searchParams), buyer);
  await visit(
    restart,
    `role=BUYER&limit=${ORDERS_PER_PAGE}`,
    [row('BUYER', 'PENDING')],
    null,
    buyer,
  );
  expect(screen.getByText(/فهرست سفارش‌ها خوانده نشد/)).toBeInTheDocument();
  expect(screen.queryByText(/ORD_/)).toBeNull();
  expect(document.querySelector('a[href*="#command-"]')).toBeNull();
  expect(screen.queryByText('۵۰٬۰۰۰', { exact: false })).toBeNull();
});
