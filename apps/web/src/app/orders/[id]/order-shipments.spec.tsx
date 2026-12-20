import { URLSearchParams as ServerSearchParams } from 'node:url';
import { render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';

import ShipmentPage from '@/app/inventory/shipments/[id]/page';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { BUYER, COMPLETED_ORDER, ORDER_ID, STRANGER, SUPPLIER } from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';
import OrderPage from './page';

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
    WEB_INVENTORY_ROLES: ['OPERATOR'],
    WEB_INVENTORY_READER_ROLES: ['FLEET_MANAGER'],
  }),
}));

const order = {
  ...COMPLETED_ORDER,
  status: 'AWAITING_RECEIPT_CONFIRMATION',
  completedAt: null,
  receiptConfirmedAt: null,
  trackingReference: 'seller-note',
  availableActions: ['CONFIRM_RECEIPT'],
};
const delivered = {
  id: 'SHP_01J0000000000000000000000A',
  organizationId: SUPPLIER,
  consigneeOrganizationId: BUYER,
  originWarehouseId: 'WHS_PRIVATE',
  orderReference: ORDER_ID,
  legs: [{ sequence: 1, carrierName: 'private-carrier', carrierReference: 'private-code' }],
  status: 'DELIVERED',
  createdAt: order.createdAt,
  dispatchedAt: order.fulfilledAt,
  deliveredAt: COMPLETED_ORDER.receiptConfirmedAt,
  version: 3,
};
const inTransit = {
  ...delivered,
  id: 'SHP_01J0000000000000000000000B',
  status: 'DISPATCHED',
  deliveredAt: null,
  version: 2,
};
const created = {
  ...inTransit,
  id: 'SHP_01J0000000000000000000000C',
  status: 'CREATED',
  dispatchedAt: null,
  version: 1,
};
const supplier = {
  organizationId: SUPPLIER,
  roles: ['SUPPLIER', 'OPERATOR'],
  current: {
    ...COMPLETED_ORDER,
    status: 'CONFIRMED',
    fulfilledAt: null,
    receiptConfirmedAt: null,
    completedAt: null,
    availableActions: ['FULFILL'],
  },
};
const listPath = '/v1/shipments?limit=20&side=consignee';
const gateway = jest.mocked(callGateway);
const heading = 'رهگیری محموله فیزیکی';
const warning = /فهرست محموله‌ها کامل نیست/;
const receipt = { name: 'تأیید دریافت' };

function page(items: object[], nextCursor: string | null = null): object {
  return { items, nextCursor, hasMore: nextCursor !== null };
}

function inventoryReads() {
  return gateway.mock.calls
    .map(([request]) => request)
    .filter(({ path }) => path.startsWith('/v1/shipments'));
}

async function visit(
  pages: object[],
  {
    organizationId = BUYER,
    roles = ['ORGANIZATION_ADMIN'],
    current = order as object,
    enabled = true,
    context = '',
  } = {},
): Promise<WebSession> {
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
  jest
    .mocked(provincePageEnabled)
    .mockImplementation(
      (path) => path !== '/transactions' && (enabled || !path.startsWith('/inventory')),
    );
  let index = 0;
  gateway.mockImplementation(async ({ path }) => {
    const correlationId = 'test-read';
    if (path === `/v1/orders/${ORDER_ID}`) return { data: current, correlationId };
    if (path.startsWith('/v1/returns?')) return { data: page([]), correlationId };
    if (path === '/v1/wallets/provider/disclosure')
      return { data: { simulated: true }, correlationId };
    if (path.startsWith('/v1/shipments?')) {
      const data = pages[index++];
      if (data instanceof Error) throw data;
      return { data, correlationId };
    }
    throw new Error('Unexpected read');
  });
  const result = await OrderPage({
    params: Promise.resolve({ id: ORDER_ID }),
    searchParams: Promise.resolve({
      [CONTEXT_PARAM]: context || pageContext(session),
      orderReference: 'other',
      supplierOrganizationId: STRANGER,
      cursor: 'ignored',
    }),
  });
  const { children } = result.props as { children: ReactNode };
  render(<>{children}</>);
  return session;
}

// jsdom lacks URLSearchParams.size, so it tags empty queries that Node leaves bare.
const domSearchParams = globalThis.URLSearchParams;
beforeAll(() => {
  Object.assign(globalThis, { URLSearchParams: ServerSearchParams });
});
afterAll(() => {
  globalThis.URLSearchParams = domSearchParams;
});

beforeEach(() => {
  jest.clearAllMocks();
});
afterEach(() => {
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it('reads successive consignee pages without warehouse access and binds each tracking link to the buyer', async () => {
  const session = await visit([page([inTransit], inTransit.id), page([delivered])]);
  const reads = inventoryReads();
  expect(reads.map(({ path }) => path)).toEqual([listPath, `${listPath}&cursor=${inTransit.id}`]);
  for (const { credential, method } of reads) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${session.accessToken}`,
      'x-organization-id': BUYER,
    });
  }
  expect(screen.getByText('اعلام تأمین‌کننده')).toBeVisible();
  expect(screen.getByText(heading)).toBeVisible();
  for (const [shipment, label] of [
    [inTransit, 'ارسال‌شده، در راه'],
    [delivered, 'تحویل‌شده'],
  ] as const) {
    const row = screen.getByText(label).closest('li')!;
    const link = within(row).getByRole('link', { name: new RegExp(shipment.id) });
    expect(link).toHaveAttribute(
      'href',
      `/inventory/shipments/${shipment.id}?from=order&${CONTEXT_PARAM}=${pageContext(session)}`,
    );
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  }
  expect(document.body.innerHTML).not.toMatch(/private-carrier|private-code|WHS_PRIVATE/);
  expect(screen.queryByText(warning)).toBeNull();
  const form = screen.getByRole('form', receipt);
  const check = within(form).getByRole('checkbox');
  expect(check).toBeRequired();
  expect(check).not.toBeChecked();
  const fields = new FormData(form as HTMLFormElement);
  expect(fields.get('csrf')).toBe(session.csrfToken);
  expect(fields.get('submission')).toBeTruthy();
});

it('bounds origin reads, shows only this buyer and order, and preserves the marketplace step', async () => {
  const otherBuyer = { ...inTransit, consigneeOrganizationId: STRANGER };
  const otherOrder = {
    ...created,
    id: 'SHP_01J0000000000000000000000D',
    orderReference: ORDER_ID + 'X',
  };
  const session = await visit(
    [
      page([otherBuyer, created], 'one'),
      page([otherOrder], 'two'),
      page([], 'three'),
      page([], 'four'),
      page([delivered], 'five'),
    ],
    supplier,
  );
  const origin = '/v1/shipments?limit=20&side=origin';
  const reads = inventoryReads();
  expect(reads.map(({ path }) => path)).toEqual([
    origin,
    ...['one', 'two', 'three', 'four'].map((cursor) => `${origin}&cursor=${cursor}`),
  ]);
  for (const { credential, method } of reads) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${session.accessToken}`,
      'x-organization-id': SUPPLIER,
    });
  }
  expect(screen.getByText(warning)).toBeVisible();
  expect(screen.getByText(/برای ثبت ارسال یا تحویل/)).toBeVisible();
  const links = screen.getAllByRole('link', { name: /رهگیری محموله/ });
  expect(links).toHaveLength(2);
  for (const [index, shipment] of [created, delivered].entries()) {
    expect(links[index]).toHaveAttribute(
      'href',
      `/inventory/shipments/${shipment.id}?from=order&${CONTEXT_PARAM}=${pageContext(session)}`,
    );
    expect(links[index]).toHaveAttribute('referrerpolicy', 'no-referrer');
  }
  expect(document.body.innerHTML).not.toContain(otherBuyer.id);
  expect(document.body.innerHTML).not.toContain(otherOrder.id);
  expect(document.body.innerHTML).not.toMatch(/private-carrier|private-code|WHS_PRIVATE/);
  expect(screen.getByText('پذیرفته‌شده توسط فروشنده')).toBeVisible();
  expect(screen.getByRole('form', { name: 'ثبت تحویل' })).toBeVisible();
  expect(screen.queryByRole('form', receipt)).toBeNull();
  expect(screen.queryByText('وضعیت تراکنش')).toBeNull();
});

it.each([
  ['OPERATOR', true],
  ['FLEET_MANAGER', false],
] as const)(
  'opens the shipment with dispatch gated by the origin role %s',
  async (role, mayDispatch) => {
    const session = await visit([page([created])], { ...supplier, roles: ['SUPPLIER', role] });
    const link = screen.getByRole<HTMLAnchorElement>('link', { name: /رهگیری محموله/ });
    const url = new URL(link.href);
    const path = `/v1/shipments/${created.id}`;
    gateway.mockClear();
    gateway.mockImplementation(async (request) => ({
      data: request.path === path ? created : { ...created, shipmentId: created.id, events: [] },
      correlationId: 'test-read',
    }));
    const result = await ShipmentPage({
      params: Promise.resolve({ id: url.pathname.slice('/inventory/shipments/'.length) }),
      searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
    });
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([path, `${path}/tracking`]);
    const { children } = result.props as { children: ReactNode };
    const view = render(<>{children}</>);
    expect(view.container).toHaveTextContent(created.id);
    const detail = within(view.container);
    if (mayDispatch) {
      const form = await detail.findByRole('form', { name: 'ثبت ارسال محموله' });
      const fields = new FormData(form as HTMLFormElement);
      expect(fields.get('csrf')).toBe(session.csrfToken);
      expect(fields.get('submission')).toBeTruthy();
    } else {
      expect(detail.queryByRole('form')).toBeNull();
    }
  },
);

it.each([
  [BUYER, SUPPLIER, ['OPERATOR']],
  [SUPPLIER, BUYER, ['ORGANIZATION_ADMIN']],
] as const)(
  'rejects a link issued to %s before shipment reads after switching to %s',
  async (from, to, roles) => {
    const viewer = await visit([page([inTransit])], from === SUPPLIER ? supplier : {});
    const link = screen.getByRole<HTMLAnchorElement>('link', { name: /رهگیری محموله/ });
    const url = new URL(link.href);
    jest.mocked(currentSession).mockResolvedValue({
      ...viewer,
      organizationId: to,
      accessToken: actingAccessToken(to, roles),
    });
    gateway.mockClear();
    gateway.mockResolvedValue({ data: inTransit, correlationId: 'test-read' });

    const result = await ShipmentPage({
      params: Promise.resolve({ id: url.pathname.slice('/inventory/shipments/'.length) }),
      searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
    });
    expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([]);
    const { children } = result.props as { children: ReactNode };
    const view = render(<>{children}</>);
    expect(view.container.querySelector('form')).toBeNull();
    expect(view.container).not.toHaveTextContent(inTransit.id);
  },
);

it('skips unrelated references and suppliers and never grants receipt from delivery', async () => {
  await visit(
    [
      page(
        [
          { ...inTransit, orderReference: ORDER_ID + 'X' },
          { ...inTransit, id: 'SHP_01J0000000000000000000000C', organizationId: STRANGER },
          { ...inTransit, id: 'SHP_01J0000000000000000000000D', orderReference: null },
        ],
        'next',
      ),
      page([delivered]),
    ],
    { current: { ...order, availableActions: [] } },
  );
  expect(screen.getAllByRole('link', { name: /رهگیری محموله/ })).toHaveLength(1);
  expect(screen.getByText(delivered.id)).toBeVisible();
  expect(screen.queryByText(inTransit.id)).toBeNull();
  expect(screen.queryByRole('form', receipt)).toBeNull();
});

it('distinguishes no visible matches from delivery or an incomplete read', async () => {
  await visit([page([])]);
  expect(screen.getByText(/در فهرست قابل مشاهده/)).toBeVisible();
  expect(screen.queryByText(warning)).toBeNull();
  expect(screen.queryByText('تحویل‌شده')).toBeNull();
  expect(screen.getByRole('form', receipt)).toBeVisible();
});

it.each([
  ['a foreign consignee', [page([delivered, { ...inTransit, consigneeOrganizationId: STRANGER }])]],
  ['missing delivery evidence', [page([{ ...delivered, deliveredAt: null }])]],
  ['invalid path', [page([{ ...delivered, id: '..' }])]],
  ['missing pagination', [{ items: [delivered] }]],
  ['missing cursor', [{ items: [], hasMore: true, nextCursor: null }]],
  ['repeated cursor', [page([], 'loop'), page([], 'loop')]],
  ['duplicate identity', [page([delivered], 'next'), page([delivered])]],
  ['late outage', [page([delivered], 'next'), new GatewayRequestError(503, 'test-read')]],
  ['transport failure', [new Error('private-error')]],
] as const)(
  'reports an incomplete read for %s without asserting delivery',
  async (_reason, pages) => {
    await visit([...pages]);
    expect(inventoryReads()).toHaveLength(pages.length);
    expect(screen.getByText(warning)).toBeVisible();
    expect(screen.queryByText(/در فهرست قابل مشاهده/)).toBeNull();
    expect(screen.queryByText('تحویل‌شده')).toBeNull();
    expect(screen.queryByRole('link', { name: /رهگیری محموله/ })).toBeNull();
    expect(document.body.innerHTML).not.toContain('private-error');
    expect(screen.getByRole('form', receipt)).toBeVisible();
  },
);

it('bounds pagination and marks partial evidence without changing the order', async () => {
  await visit(
    Array.from({ length: 5 }, (_, i) => page(i === 0 ? [inTransit] : [], 'next-' + i)),
    { current: { ...COMPLETED_ORDER, availableActions: [] } },
  );
  expect(inventoryReads()).toHaveLength(5);
  expect(screen.getByText(warning)).toBeVisible();
  expect(screen.getByText(inTransit.id)).toBeVisible();
  expect(screen.getByText(/هم‌خوان نیست/)).toBeVisible();
  expect(screen.queryByRole('form', receipt)).toBeNull();
});

it('discards earlier matches if the inventory service denies the next page', async () => {
  await visit([page([delivered], 'next'), new GatewayRequestError(403, 'test-read')]);
  expect(inventoryReads()).toHaveLength(2);
  expect(screen.queryByText(heading)).toBeNull();
  expect(screen.queryByText(delivered.id)).toBeNull();
  expect(screen.getByRole('form', receipt)).toBeVisible();
});

it('discards all supplier matches when a later origin page contains a foreign warehouse owner', async () => {
  await visit(
    [page([created], 'next'), page([{ ...delivered, organizationId: STRANGER }])],
    supplier,
  );
  expect(screen.getByText(warning)).toBeVisible();
  expect(screen.queryByRole('link', { name: /رهگیری محموله/ })).toBeNull();
  expect(screen.getByRole('form', { name: 'ثبت تحویل' })).toBeVisible();
});

it.each([
  ['supplier with only consignee access', { ...supplier, roles: ['ORGANIZATION_ADMIN'] }],
  ['supplier without inventory access', { ...supplier, roles: ['SUPPLIER'] }],
  ['supplier auditor', { ...supplier, roles: ['OPERATOR', 'AUDITOR'] }],
  [
    'unrelated reviewer',
    { ...supplier, organizationId: STRANGER, roles: ['OPERATOR', 'UNION_ADMIN'] },
  ],
  [
    'ambiguous parties',
    {
      ...supplier,
      current: { ...supplier.current, buyerOrganizationId: SUPPLIER },
      roles: ['OPERATOR', 'ORGANIZATION_ADMIN'],
    },
  ],
  ['warehouse-only role', { roles: ['OPERATOR'] }],
  ['auditor', { roles: ['ORGANIZATION_ADMIN', 'AUDITOR'] }],
  ['disabled inventory', { enabled: false }],
  ['rejected context', { context: 'wrong-context' }],
  ['wrong order response', { current: { ...order, id: ORDER_ID + 'X' } }],
])('does not request shipments for %s', async (_reason, options) => {
  await visit([page([delivered])], options);
  expect(inventoryReads()).toHaveLength(0);
  expect(screen.queryByText(heading)).toBeNull();
  expect(screen.queryByText(delivered.id)).toBeNull();
});
