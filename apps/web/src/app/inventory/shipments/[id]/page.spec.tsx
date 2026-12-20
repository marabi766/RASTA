import { fireEvent, render, screen, within, type RenderResult } from '@testing-library/react';
import type { ReactNode } from 'react';

import OrderPage from '@/app/orders/[id]/page';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { BUYER, COMPLETED_ORDER, ORDER_ID, STRANGER, SUPPLIER } from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';
import ShipmentPage from './page';

jest.mock('next/headers', () => ({ headers: async () => ({ get: () => null }) }));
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
    WEB_INVENTORY_IDEMPOTENCY_TTL_HOURS: 24,
    WEB_INVENTORY_REPLAY_MARGIN_SECONDS: 60,
    WEB_INVENTORY_ROLES: ['ORGANIZATION_ADMIN', 'OPERATOR'],
    WEB_INVENTORY_READER_ROLES: ['ORGANIZATION_ADMIN'],
  }),
}));

const awaitingReceipt = {
  ...COMPLETED_ORDER,
  status: 'AWAITING_RECEIPT_CONFIRMATION',
  completedAt: null,
  receiptConfirmedAt: null,
  availableActions: ['CONFIRM_RECEIPT'],
};
const delivered = {
  id: 'SHP_01J0000000000000000000000A',
  organizationId: SUPPLIER,
  consigneeOrganizationId: BUYER,
  originWarehouseId: 'WHS_01J0000000000000000000000B',
  orderReference: ORDER_ID,
  status: 'DELIVERED',
  createdAt: COMPLETED_ORDER.createdAt,
  dispatchedAt: COMPLETED_ORDER.fulfilledAt,
  deliveredAt: COMPLETED_ORDER.receiptConfirmedAt,
  version: 3,
};
const shipmentPath = `/v1/shipments/${delivered.id}`;
const dispatched = { ...delivered, status: 'DISPATCHED', deliveredAt: null, version: 2 };
const orderPath = `/v1/orders/${ORDER_ID}`;
const linkName = 'مشاهدهٔ سفارش';
const retryShipment = { name: 'تلاش دوباره برای مشاهدهٔ محموله' };
const retryName = 'تلاش دوباره برای پیگیری محموله';
const trackingEvents = [
  { id: 'T1', type: 'CREATED', occurredAt: delivered.createdAt, recordedAt: delivered.createdAt },
  {
    id: 'T2',
    type: 'DISPATCHED',
    occurredAt: delivered.dispatchedAt,
    recordedAt: delivered.dispatchedAt,
  },
  {
    id: 'T3',
    type: 'DELIVERED',
    occurredAt: delivered.deliveredAt,
    recordedAt: delivered.deliveredAt,
  },
];
const gateway = jest.mocked(callGateway);

function actAs(organizationId: string, roles = ['ORGANIZATION_ADMIN']): WebSession {
  const session = {
    subject: 'USR_TEST',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
  jest.mocked(currentSession).mockResolvedValue(session);
  return session;
}

function reads(
  shipment: object = delivered,
  order: object = awaitingReceipt,
  tracking: object = { events: [] },
): void {
  gateway.mockImplementation(async ({ path }) => {
    const correlationId = 'test-read';
    if (path === shipmentPath) {
      if (shipment instanceof GatewayRequestError) throw shipment;
      return { data: shipment, correlationId };
    }
    if (path === `${shipmentPath}/tracking`) {
      if (tracking instanceof GatewayRequestError) throw tracking;
      return { data: { ...shipment, shipmentId: delivered.id, ...tracking }, correlationId };
    }
    if (path === orderPath) {
      if (order instanceof GatewayRequestError) throw order;
      return { data: order, correlationId };
    }
    if (path.startsWith('/v1/shipments?'))
      return { data: { items: [shipment], nextCursor: null, hasMore: false }, correlationId };
    if (path.startsWith('/v1/returns?'))
      return { data: { items: [], nextCursor: null }, correlationId };
    if (path === '/v1/wallets/provider/disclosure')
      return { data: { simulated: true }, correlationId };
    throw new Error('Unexpected read');
  });
}

async function visit(
  page: typeof ShipmentPage,
  id: string,
  query: Record<string, string> = {},
): Promise<RenderResult> {
  const result = await page({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve(query),
  });
  const { children } = result.props as { children: ReactNode };
  return render(<>{children}</>);
}

async function followOrder(
  role: 'BUYER' | 'SUPPLIER' = 'BUYER',
  switchTo?: string,
): Promise<RenderResult> {
  const viewer = role === 'BUYER' ? actAs(BUYER) : actAs(SUPPLIER, ['SUPPLIER', 'OPERATOR']);
  if (role === 'SUPPLIER') reads(dispatched, { ...awaitingReceipt, availableActions: [] });
  const shipment = await visit(ShipmentPage, delivered.id, {
    [CONTEXT_PARAM]: pageContext(viewer),
    role: role === 'BUYER' ? 'SUPPLIER' : 'BUYER',
  });
  const link = screen.getByRole('link', { name: linkName });
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(link).toHaveAttribute(
    'href',
    `/orders/${ORDER_ID}?role=${role}&${CONTEXT_PARAM}=${pageContext(viewer)}`,
  );
  if (role === 'SUPPLIER') {
    expect(await screen.findByRole('form', { name: 'ثبت تحویل محموله' })).toBeVisible();
    expect(shipment.container.querySelectorAll('form')).toHaveLength(1);
    for (const [{ credential, method }] of gateway.mock.calls) {
      expect(method ?? 'GET').toBe('GET');
      expect(credentialHeaders(credential)).toEqual({
        authorization: `Bearer ${viewer.accessToken}`,
        'x-organization-id': SUPPLIER,
      });
    }
  } else {
    expect(shipment.container.querySelector('form')).toBeNull();
  }
  expect(shipment.container.innerHTML).not.toMatch(/totalAmountMinor|unitPriceMinor|ریال/);
  expect(shipment.container).not.toHaveTextContent(COMPLETED_ORDER.lines[0]!.productName);
  const url = new URL((link as HTMLAnchorElement).href);
  shipment.unmount();
  gateway.mockClear();
  if (switchTo) actAs(switchTo);
  return visit(
    OrderPage,
    url.pathname.slice('/orders/'.length),
    Object.fromEntries(url.searchParams),
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(provincePageEnabled).mockReturnValue(true);
  actAs(BUYER);
  reads();
});

afterEach(() => {
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

function expectBuyerGets(buyer: WebSession): void {
  for (const [{ credential, method }] of gateway.mock.calls) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${buyer.accessToken}`,
      'x-organization-id': BUYER,
    });
  }
}

function expectBuyerReads(buyer: WebSession): void {
  expect(gateway.mock.calls.map(([request]) => request.path).sort()).toEqual(
    [shipmentPath, `${shipmentPath}/tracking`, orderPath].sort(),
  );
  expectBuyerGets(buyer);
}

async function retryAfterOutage(
  buyer: WebSession,
  shipment: object,
  order: object = awaitingReceipt,
  switchTo?: string,
): Promise<RenderResult> {
  reads(new GatewayRequestError(503, 'shipment-unavailable'));
  const first = await visit(ShipmentPage, delivered.id, {
    [CONTEXT_PARAM]: pageContext(buyer),
    organizationId: STRANGER,
    role: 'SUPPLIER',
  });
  expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([shipmentPath]);
  expectBuyerGets(buyer);
  expect(screen.getByRole('alert')).toHaveTextContent('shipment-unavailable');
  expect(first.container.querySelector('form')).toBeNull();
  const link = screen.getByRole<HTMLAnchorElement>('link', retryShipment);
  expect(link.closest('[dir]')).toHaveAttribute('dir', 'rtl');
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(link).toHaveAttribute(
    'href',
    `/inventory/shipments/${delivered.id}?ctx=${pageContext(buyer)}`,
  );
  // jsdom cannot navigate. Replay the clicked URL through the server page.
  let target = '';
  link.addEventListener('click', (event) => {
    event.preventDefault();
    target = link.href;
  });
  fireEvent.click(link);
  const url = new URL(target);
  first.unmount();
  gateway.mockClear();
  if (switchTo) actAs(switchTo);
  reads(shipment, order);
  return visit(
    ShipmentPage,
    url.pathname.slice('/inventory/shipments/'.length),
    Object.fromEntries(url.searchParams),
  );
}

it.each([awaitingReceipt, COMPLETED_ORDER])(
  'recovers the same shipment after a 503 and preserves the $status receipt state with GETs only',
  async (order) => {
    const buyer = actAs(BUYER);
    const view = await retryAfterOutage(buyer, delivered, order);
    expectBuyerReads(buyer);
    const summary = within(screen.getByRole('region', { name: 'وضعیت محموله' }));
    expect(summary.getByText(delivered.id)).toBeVisible();
    expect(summary.getByText('تحویل‌شده')).toBeVisible();
    expect(screen.queryByRole('link', retryShipment)).toBeNull();
    expect(view.container.querySelector('form')).toBeNull();
    expect(view.container.innerHTML).not.toMatch(/totalAmountMinor|unitPriceMinor|ریال/);
    const url = new URL(summary.getByRole<HTMLAnchorElement>('link', { name: linkName }).href);
    view.unmount();
    gateway.mockClear();
    await visit(
      OrderPage,
      url.pathname.slice('/orders/'.length),
      Object.fromEntries(url.searchParams),
    );
    expect(gateway).toHaveBeenCalledWith(expect.objectContaining({ path: orderPath }));
    expectBuyerGets(buyer);
    const receipt = screen.getByText('تأیید دریافت توسط خریدار').nextElementSibling;
    const form = { name: 'تأیید دریافت' };
    if (order.receiptConfirmedAt) {
      expect(receipt?.querySelector('time')).toHaveAttribute('datetime', order.receiptConfirmedAt);
      expect(screen.queryByRole('form', form)).toBeNull();
    } else {
      expect(receipt).toHaveTextContent('نامشخص');
      expect(within(screen.getByRole('form', form)).getByRole('checkbox')).not.toBeChecked();
    }
  },
);

it.each([
  [new GatewayRequestError(404, 'private-reason'), 'این محموله پیدا نشد'],
  [new GatewayRequestError(403, 'private-reason'), 'محموله‌ها در اختیار نقش شما نیست.'],
  [{ ...delivered, consigneeOrganizationId: STRANGER }, /این محموله خوانده نشد/],
] as const)(
  'withholds order, tracking and commands on a rejected shipment retry %#',
  async (result, message) => {
    const buyer = actAs(BUYER);
    const view = await retryAfterOutage(buyer, result);
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([shipmentPath]);
    expectBuyerGets(buyer);
    expect(screen.getByText(message)).toBeVisible();
    expect(screen.queryByRole('link', retryShipment)).toBeNull();
    expect(view.container.querySelector('form')).toBeNull();
    for (const hidden of [ORDER_ID, delivered.originWarehouseId, STRANGER, 'private-reason']) {
      expect(view.container.innerHTML).not.toContain(hidden);
    }
  },
);

it('rejects the retry before reading a shared shipment after an organization switch', async () => {
  const view = await retryAfterOutage(actAs(BUYER), delivered, awaitingReceipt, SUPPLIER);
  expect(gateway).not.toHaveBeenCalled();
  expect(screen.getByText('این محموله پیدا نشد')).toBeVisible();
  expect(view.container.querySelector('form')).toBeNull();
  expect(screen.queryByRole('link', retryShipment)).toBeNull();
});

function trackingRegion(): HTMLElement {
  return screen.getByRole('region', { name: 'پیگیری محموله' });
}

it('retries unavailable tracking with GETs for the same shipment and buyer', async () => {
  const buyer = actAs(BUYER);
  reads(delivered, awaitingReceipt, new GatewayRequestError(503, 'tracking-unavailable'));
  const first = await visit(ShipmentPage, delivered.id, {
    [CONTEXT_PARAM]: pageContext(buyer),
    organizationId: STRANGER,
  });
  expectBuyerReads(buyer);
  const unavailable = within(trackingRegion());
  expect(unavailable.getByRole('alert')).toHaveTextContent('tracking-unavailable');
  expect(unavailable.queryByRole('list')).toBeNull();
  const retry = unavailable.getByRole('link', { name: retryName });
  expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(retry).toHaveAttribute('href', `/inventory/shipments/${delivered.id}`);
  const url = new URL((retry as HTMLAnchorElement).href);
  first.unmount();
  gateway.mockClear();
  reads(delivered, awaitingReceipt, { events: trackingEvents });
  await visit(
    ShipmentPage,
    url.pathname.slice('/inventory/shipments/'.length),
    Object.fromEntries(url.searchParams),
  );
  expectBuyerReads(buyer);
  const recovered = within(trackingRegion());
  expect(recovered.queryByRole('alert')).toBeNull();
  expect(recovered.queryByRole('link')).toBeNull();
  const events = recovered.getAllByRole('listitem');
  expect(events).toHaveLength(3);
  expect(events[0]).toHaveTextContent('ایجادشده');
  expect(events[1]).toHaveTextContent('ارسال‌شده');
  expect(events[2]).toHaveTextContent('تحویل‌شده');
});

it.each([
  [
    'denied',
    new GatewayRequestError(403, 'private-reason'),
    'پیگیری این محموله در اختیار شما نیست.',
  ],
  ['missing', new GatewayRequestError(404, 'private-reason'), 'پیگیری یافت نشد'],
  [
    'different consignee',
    { consigneeOrganizationId: STRANGER, events: trackingEvents },
    'پیگیری محموله خوانده نشد',
  ],
] as const)('exposes neither events nor retry for %s tracking', async (_, result, message) => {
  reads(delivered, awaitingReceipt, result);
  const view = await visit(ShipmentPage, delivered.id);
  const tracking = within(trackingRegion());
  expect(tracking.getByText(message, { exact: false })).toBeVisible();
  expect(tracking.queryByRole('list')).toBeNull();
  expect(tracking.queryByRole('link')).toBeNull();
  expect(tracking.queryByRole('button')).toBeNull();
  expect(view.container).not.toHaveTextContent('private-reason');
});

it('uses only the shipment reference and buyer credentials on a tagged visit', async () => {
  const buyer = actAs(BUYER);
  const view = await visit(ShipmentPage, delivered.id, {
    [CONTEXT_PARAM]: pageContext(buyer),
    orderReference: 'ORD_01J0000000000000000000000B',
    organizationId: STRANGER,
  });
  expect(screen.getByRole('link', { name: linkName })).toBeVisible();
  expectBuyerReads(buyer);
  expect(view.container.innerHTML).not.toMatch(/totalAmountMinor|unitPriceMinor|۱۴۶٬۰۰۰٬۰۰۰|ریال/);
});

it('opens the matching order for explicit receipt review after delivery', async () => {
  await followOrder();
  expect(gateway).toHaveBeenCalledWith(expect.objectContaining({ path: orderPath }));
  const form = screen.getByRole('form', { name: 'تأیید دریافت' });
  const acknowledgement = within(form).getByRole('checkbox');
  expect(acknowledgement).toBeRequired();
  expect(acknowledgement).not.toBeChecked();
  const fields = new FormData(form as HTMLFormElement);
  expect(fields.get('csrf')).toBe('test-csrf');
  expect(fields.get('submission')).toBeTruthy();
});

it('does not infer receipt permission from delivery', async () => {
  reads(delivered, { ...awaitingReceipt, availableActions: [] });
  await followOrder();
  expect(screen.getByText(COMPLETED_ORDER.lines[0]!.productName)).toBeVisible();
  expect(screen.queryByRole('form', { name: 'تأیید دریافت' })).toBeNull();
});

it('opens the supplier order after dispatch without adding order commands or buyer finance', async () => {
  const view = await followOrder('SUPPLIER');
  expect(gateway).toHaveBeenCalledWith(expect.objectContaining({ path: orderPath }));
  expect(screen.getByText(COMPLETED_ORDER.lines[0]!.productName)).toBeVisible();
  expect(view.container.querySelector('form')).toBeNull();
  expect(screen.queryByText('وضعیت تراکنش')).toBeNull();
});

it.each([
  ['BUYER', SUPPLIER],
  ['SUPPLIER', BUYER],
] as const)('rejects a %s order link after switching to %s', async (role, organization) => {
  const view = await followOrder(role, organization);
  expect(gateway).not.toHaveBeenCalled();
  expect(view.container.querySelector('form')).toBeNull();
  expect(view.container).not.toHaveTextContent(ORDER_ID);
});

it.each([
  [BUYER, SUPPLIER],
  [SUPPLIER, BUYER],
])('rejects shipment context from %s after switching to %s', async (from, to) => {
  const context = pageContext(actAs(from));
  actAs(to);
  reads(dispatched);
  const view = await visit(ShipmentPage, delivered.id, { [CONTEXT_PARAM]: context });
  expect(gateway).not.toHaveBeenCalled();
  expect(view.container.querySelector('form')).toBeNull();
  expect(view.container).not.toHaveTextContent(ORDER_ID);
  expect(screen.queryByRole('link', { name: linkName })).toBeNull();
});

describe.each([BUYER, SUPPLIER])('order verification for %s', (organization) => {
  it.each([
    ['different order', { ...awaitingReceipt, id: 'ORD_01J0000000000000000000000B' }],
    ['different supplier', { ...awaitingReceipt, supplierOrganizationId: STRANGER }],
    ['different buyer', { ...awaitingReceipt, buyerOrganizationId: STRANGER }],
    [
      'reversed parties',
      { ...awaitingReceipt, buyerOrganizationId: SUPPLIER, supplierOrganizationId: BUYER },
    ],
    ['malformed order', { ...awaitingReceipt, totalAmountMinor: 1.5 }],
    ...[403, 404, 503].map(
      (status) => [String(status), new GatewayRequestError(status, 'private-reason')] as const,
    ),
  ] as const)('leaves only the reference for %s', async (_, order) => {
    // Even a reader allowed to see non-party orders must match both parties here.
    actAs(organization, ['ORGANIZATION_ADMIN', 'UNION_ADMIN']);
    reads(delivered, order);
    const view = await visit(ShipmentPage, delivered.id);
    expect(gateway).toHaveBeenCalledWith(expect.objectContaining({ path: orderPath }));
    expect(view.container).toHaveTextContent(ORDER_ID);
    expect(view.container).not.toHaveTextContent('private-reason');
    expect(view.container.querySelector('form')).toBeNull();
    expect(screen.queryByRole('link', { name: linkName })).toBeNull();
  });

  it.each([null, 'PO_01J0000000000000000000000A', 'ORD_invalid', `${ORDER_ID}/other`])(
    'skips lookup for %s',
    async (orderReference) => {
      actAs(organization);
      reads({ ...delivered, orderReference });
      const view = await visit(ShipmentPage, delivered.id);
      expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
        shipmentPath,
        `${shipmentPath}/tracking`,
      ]);
      expect(view.container.querySelector('form')).toBeNull();
      expect(screen.queryByRole('link', { name: linkName })).toBeNull();
    },
  );
});

it('does not infer an order party when origin and consignee coincide', async () => {
  actAs(SUPPLIER);
  reads({ ...delivered, consigneeOrganizationId: SUPPLIER });
  await visit(ShipmentPage, delivered.id);
  expect(gateway).not.toHaveBeenCalledWith(expect.objectContaining({ path: orderPath }));
  expect(screen.queryByRole('link', { name: linkName })).toBeNull();
});

it.each([
  [SUPPLIER, 'SUPPLIER', true],
  [SUPPLIER, 'ORGANIZATION_ADMIN', false],
  [STRANGER, 'ORGANIZATION_ADMIN', true],
  [BUYER, 'DRIVER', true],
  [BUYER, 'ORGANIZATION_ADMIN', false],
] as const)(
  'skips lookup for %s with role %s and orders enabled %s',
  async (organization, role, enabled) => {
    actAs(organization, [role]);
    jest.mocked(provincePageEnabled).mockReturnValue(enabled);
    const view = await visit(ShipmentPage, delivered.id);
    expect(gateway).not.toHaveBeenCalledWith(expect.objectContaining({ path: orderPath }));
    expect(view.container.querySelector('form')).toBeNull();
    expect(screen.queryByRole('link', { name: linkName })).toBeNull();
  },
);
