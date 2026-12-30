import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';

import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite } from '@/server/gateway';
import { RESERVATIONS_PER_PAGE } from '@/server/inventory-reservations';
import { provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { BUYER, COMPLETED_ORDER, ORDER_ID, STRANGER, SUPPLIER } from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';
import ShipmentPage from './page';

jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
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
    WEB_PROCUREMENT_DEMAND_ROLES: [],
    WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES: [],
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: [],
    WEB_PROCUREMENT_SUPPLIER_ROLES: [],
    WEB_PROJECT_ROLES: [],
    WEB_PROJECT_READER_ROLES: [],
    WEB_CONTRACT_READER_ROLES: [],
    WEB_INVENTORY_IDEMPOTENCY_TTL_HOURS: 24,
    WEB_INVENTORY_REPLAY_MARGIN_SECONDS: 60,
    WEB_INVENTORY_ROLES: ['ORGANIZATION_ADMIN', 'OPERATOR'],
    WEB_INVENTORY_READER_ROLES: ['ORGANIZATION_ADMIN'],
  }),
}));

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

const productId = 'PRD_01J0000000000000000000000A';
const order = {
  ...COMPLETED_ORDER,
  lines: COMPLETED_ORDER.lines.map((line) => ({ ...line, productId, productName: 'شن و ماسه' })),
  status: 'CONFIRMED',
  fulfilledAt: null,
  receiptConfirmedAt: null,
  completedAt: null,
  availableActions: ['FULFILL'],
};
const warehouse = {
  id: 'WHS_01J0000000000000000000000B',
  organizationId: SUPPLIER,
  createdAt: order.createdAt,
  name: 'انبار نمونه',
};
const shipment = {
  id: 'SHP_01J0000000000000000000000A',
  organizationId: SUPPLIER,
  consigneeOrganizationId: BUYER,
  originWarehouseId: warehouse.id,
  orderReference: ORDER_ID,
  status: 'CREATED',
  createdAt: order.createdAt,
  dispatchedAt: null,
  deliveredAt: null,
  version: 1,
};
const stock = {
  id: 'SKI_01J0000000000000000000000A',
  organizationId: SUPPLIER,
  warehouseId: warehouse.id,
  productId,
  onHandQuantity: 30,
  reservedQuantity: 30,
  availableQuantity: 0,
  updatedAt: order.createdAt,
};
const held = {
  id: 'SRV_01J0000000000000000000000A',
  stockItemId: stock.id,
  warehouseId: warehouse.id,
  organizationId: SUPPLIER,
  holderOrganizationId: SUPPLIER,
  quantity: 30,
  orderReference: ORDER_ID,
  status: 'ACTIVE',
  version: 1,
  createdAt: order.createdAt,
  expiresAt: null,
  endedAt: null,
};
const other = { ...held, id: 'SRV_01J0000000000000000000000B' };
const consumed = { ...held, status: 'CONSUMED', endedAt: held.createdAt, version: 2 };
const shipmentPath = `/v1/shipments/${shipment.id}`;
const stockPath = `/v1/stock?limit=20&warehouseId=${warehouse.id}&productId=${productId}`;
const listPath = `/v1/stock/reservations?status=ACTIVE&stockItemId=${stock.id}&limit=20`;
const holdPath = `/v1/stock/reservations/${held.id}`;
const gateway = jest.mocked(callGateway);
const write = jest.mocked(callGatewayWrite);
const review = { name: 'بررسی رزرو برای خروج' };
const confirm = { name: 'تأیید خروج از انبار' };
const dispatch = { name: 'ثبت ارسال محموله' };
const success = 'خروج ۳۰ واحد از انبار ثبت شد.';
const issued = { data: consumed, correlationId: 'issued' };

function page(items: object[]): { items: object[]; hasMore: false; nextCursor: null } {
  return { items, hasMore: false, nextCursor: null };
}

function reads(replacements: Record<string, object> = {}): void {
  const sources: Record<string, object> = {
    [shipmentPath]: shipment,
    [`${shipmentPath}/tracking`]: { ...shipment, shipmentId: shipment.id, events: [] },
    [`/v1/orders/${ORDER_ID}`]: order,
    [`/v1/warehouses/${warehouse.id}`]: warehouse,
    [stockPath]: page([stock]),
    [listPath]: page([held]),
    [holdPath]: held,
    ...replacements,
  };
  gateway.mockImplementation(async ({ path }) => {
    if (!sources[path]) throw new Error('Unexpected read');
    return { data: sources[path], correlationId: 'read' };
  });
}

async function detail(): Promise<ReactNode> {
  const result = await ShipmentPage({
    params: Promise.resolve({ id: shipment.id }),
    searchParams: Promise.resolve({}),
  });
  const { children } = result.props as { children: ReactNode };
  return children;
}

async function reopen(): Promise<void> {
  render(<>{await detail()}</>);
}

async function reviewHold(): Promise<HTMLElement> {
  await reopen();
  const group = screen.getByRole('group', { name: `خروج رزرو ${held.id}` });
  expect(group.closest('[dir]')).toHaveAttribute('dir', 'rtl');
  expect(screen.queryByRole('button', confirm)).toBeNull();
  fireEvent.click(within(group).getByRole('button', review));
  const issue = await within(group).findByRole('button', confirm);
  expect(write).not.toHaveBeenCalled();
  return issue;
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(provincePageEnabled).mockReturnValue(true);
  actAs(SUPPLIER, ['SUPPLIER', 'OPERATOR']);
  reads();
});

it('reopens a shipment with all stock held, groups lines and issues once without reserving or dispatching', async () => {
  const session = actAs(SUPPLIER, ['SUPPLIER', 'OPERATOR']);
  const issue = await reviewHold();
  expect(screen.getByText('شن و ماسه')).toBeVisible();
  expect(screen.getByText(/۳۰ واحد از موجودی این انبار کم/)).toBeVisible();
  expect(screen.getByRole('form', dispatch)).toBeVisible();
  expect(document.body).not.toHaveTextContent(order.totalAmountMinor);
  write.mockResolvedValueOnce(issued);
  act(() => {
    fireEvent.click(issue);
    fireEvent.click(issue);
  });
  expect(await screen.findByText(success)).toBeVisible();
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(screen.getByRole('form', dispatch)).toBeVisible();
  expect(write).toHaveBeenCalledTimes(1);
  const request = write.mock.calls[0]![0];
  expect(request).toMatchObject({
    method: 'POST',
    path: `${holdPath}/issue`,
    idempotencyKey: expect.any(String),
    replayDeadline: expect.any(Number),
  });
  expect(request.body).toEqual({ expectedVersion: held.version });
  for (const { credential } of [request, ...gateway.mock.calls.map(([r]) => r)]) {
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${session.accessToken}`,
      'x-organization-id': SUPPLIER,
    });
  }
});

it('recovers a lost issue receipt only by replaying the same request after consumption', async () => {
  const issue = await reviewHold();
  write.mockResolvedValueOnce({ data: null, correlationId: 'lost' }).mockResolvedValueOnce(issued);
  fireEvent.click(issue);
  const retry = await screen.findByRole('button', { name: 'پیگیری همان درخواست خروج' });
  expect(screen.queryByText(success)).toBeNull();
  reads({ [holdPath]: consumed, [listPath]: page([]) });
  fireEvent.click(retry);
  expect(await screen.findByText(success)).toBeVisible();
  expect(write).toHaveBeenCalledTimes(2);
  const first = write.mock.calls[0]![0];
  expect(first.path).toBe(`${holdPath}/issue`);
  expect(write.mock.calls[1]![0]).toMatchObject({
    path: first.path,
    body: first.body,
    idempotencyKey: first.idempotencyKey,
    replayDeadline: first.replayDeadline,
  });
});

it('searches older pages and rechecks uniqueness across pages before review', async () => {
  const items = Array.from({ length: RESERVATIONS_PER_PAGE }, (_, i) => ({
    ...held,
    id: `SRV_02J${String(RESERVATIONS_PER_PAGE - i).padStart(23, '0')}`,
    quantity: 1,
    orderReference: 'ORD_01J0000000000000000000000B',
  }));
  const nextCursor = items.at(-1)!.id;
  reads({
    [stockPath]: page([{ ...stock, reservedQuantity: 100, onHandQuantity: 100 }]),
    [listPath]: { items, hasMore: true, nextCursor },
    [`${listPath}&cursor=${nextCursor}`]: page([held]),
  });
  await reopen();
  const select = screen.getByRole('button', review);
  items[0] = { ...held, id: items[0]!.id };
  fireEvent.click(select);
  expect(await screen.findByText(/امکان تأیید خروج این رزرو نیست/)).toBeVisible();
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it('keeps review on refresh but clears it when the login changes', async () => {
  const session = actAs(SUPPLIER, ['SUPPLIER', 'OPERATOR']);
  const view = render(<>{await detail()}</>);
  fireEvent.click(screen.getByRole('button', review));
  expect(await screen.findByRole('button', confirm)).toBeVisible();
  view.rerender(<>{await detail()}</>);
  expect(screen.getByRole('button', confirm)).toBeVisible();
  jest.mocked(currentSession).mockResolvedValue({ ...session, csrfToken: 'new-login' });
  view.rerender(<>{await detail()}</>);
  expect(screen.queryByRole('button', confirm)).toBeNull();
  expect(screen.getByRole('button', review)).toBeVisible();
  expect(write).not.toHaveBeenCalled();
});

it('rejects confirmation submitted under another organization', async () => {
  const issue = await reviewHold();
  actAs(STRANGER, ['OPERATOR']);
  fireEvent.click(issue);
  expect(await screen.findByText(/امکان تأیید خروج این رزرو نیست/)).toBeVisible();
  expect(write).not.toHaveBeenCalled();
});

it.each([
  ['two holds', [other, held]],
  ['another partial hold', [{ ...other, quantity: 1 }, held]],
  ['partial quantity', [{ ...held, quantity: 10 }]],
  ['another warehouse', [{ ...held, warehouseId: 'WHS_01J0000000000000000000000A' }]],
  ['another order', [{ ...held, orderReference: 'ORD_01J0000000000000000000000B' }]],
  ['another stock item', [{ ...held, stockItemId: 'SKI_01J0000000000000000000000B' }]],
  ['another tenant', [{ ...held, organizationId: STRANGER, holderOrganizationId: STRANGER }]],
  ['another holder', [{ ...held, holderOrganizationId: STRANGER }]],
  ['ended', [consumed]],
  ['none', []],
] as const)(
  'withholds ambiguous or unrelated reservations (%s), preserving dispatch',
  async (_, items) => {
    reads({ [listPath]: page([...items]) });
    await reopen();
    expect(gateway.mock.calls.map(([r]) => r.path)).toContain(listPath);
    expect(screen.queryByRole('button', review)).toBeNull();
    expect(document.body).not.toHaveTextContent(held.id);
    expect(screen.getByRole('form', dispatch)).toBeVisible();
    expect(write).not.toHaveBeenCalled();
  },
);

it.each([
  ['consignee', BUYER, ['ORGANIZATION_ADMIN']],
  ['read only', SUPPLIER, ['SUPPLIER']],
  ['unrelated operator', STRANGER, ['OPERATOR']],
] as const)('never reads stock for a %s', async (_, org, roles) => {
  actAs(org, [...roles]);
  await reopen();
  expect(gateway.mock.calls.some(([r]) => r.path.startsWith('/v1/stock'))).toBe(false);
  expect(screen.queryByRole('button', review)).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it.each([
  ['shipment version', shipmentPath, { ...shipment, version: 2 }],
  [
    'shipment origin',
    shipmentPath,
    { ...shipment, originWarehouseId: 'WHS_01J0000000000000000000000A' },
  ],
  ['order authorization', `/v1/orders/${ORDER_ID}`, { ...order, availableActions: [] }],
  ['order lines', `/v1/orders/${ORDER_ID}`, { ...order, lines: [...order.lines].reverse() }],
  ['balance', stockPath, page([{ ...stock, reservedQuantity: 0, availableQuantity: 30 }])],
  ['unique match', listPath, page([other, held])],
  ['active reservation', holdPath, consumed],
  [
    'reservation owner',
    holdPath,
    { ...held, organizationId: STRANGER, holderOrganizationId: STRANGER },
  ],
] as const)('refuses a change in %s between review and issue', async (_, path, data) => {
  const issue = await reviewHold();
  reads({ [path]: data });
  fireEvent.click(issue);
  expect(await screen.findByText(/امکان تأیید خروج این رزرو نیست/)).toBeVisible();
  expect(write).not.toHaveBeenCalled();
  expect(screen.queryByText(success)).toBeNull();
});
