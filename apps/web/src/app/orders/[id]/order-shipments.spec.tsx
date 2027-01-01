import { URLSearchParams as ServerSearchParams } from 'node:url';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import InventoryPage from '@/app/inventory/page';
import { submitInventoryCommand } from '@/app/inventory/inventory-actions';
import {
  issueShipmentReservation,
  reviewShipmentReservation,
  submitShipmentReservation,
} from '@/app/inventory/shipment-reservation-action';
import { IDLE_INVENTORY_FORM } from '@/app/inventory/inventory-form-state';
import { CONSIGNEE_FIELD, ORDER_FIELD, legField } from '@/lib/inventory-commands';
import { saveUnresolvedInventory, clearUnresolvedInventory } from '@/lib/unresolved-inventory';
import { mintInventorySubmission, verifyInventoryStamp } from '@/server/inventory-replay';
import { submissionBinding } from '@/server/submission';
import ShipmentPage from '@/app/inventory/shipments/[id]/page';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import {
  callGateway,
  callGatewayWrite,
  type GatewayCall,
  GatewayRequestError,
} from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { BUYER, COMPLETED_ORDER, ORDER_ID, STRANGER, SUPPLIER } from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';
import OrderPage from './page';

jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/navigation', () => ({
  redirect: jest.fn((url: string): never => {
    throw new Error('NEXT_REDIRECT:' + url);
  }),
}));
const mockCookies = new Map<string, string>();
const mockSetCookie = jest.fn((name: string, value: string) => {
  if (value) mockCookies.set(name, value);
  else mockCookies.delete(name);
});
jest.mock('next/headers', () => ({
  headers: async () => ({ get: () => null }),
  cookies: async () => ({
    get: (name: string) => ({ value: mockCookies.get(name) }),
    set: mockSetCookie,
  }),
}));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn().mockResolvedValue('NO_SESSION'),
}));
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
    WEB_COOKIE_SECURE: true,
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
    WEB_INVENTORY_IDEMPOTENCY_TTL_HOURS: 24,
    WEB_INVENTORY_REPLAY_MARGIN_SECONDS: 60,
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
const productA = 'PRD_01J0000000000000000000000A';
const productB = 'PRD_01J0000000000000000000000B';
const supplier = {
  organizationId: SUPPLIER,
  roles: ['SUPPLIER', 'OPERATOR'],
  current: {
    ...COMPLETED_ORDER,
    lines: COMPLETED_ORDER.lines.map((line, index) => ({
      ...line,
      productId: index === 0 ? productA : productB,
    })),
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
const shipmentList = { name: /مشاهدهٔ فهرست محموله‌های/ };
const resumeShipment = { name: /ادامه برای ثبت (ارسال|تحویل) محموله|بررسی محمولهٔ تحویل‌شده/ };
const additionalShipment = { name: 'انتخاب انبار برای ایجاد محمولهٔ دیگر' };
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
    target = '',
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
      (path) => path !== '/transactions' && (enabled || path !== '/inventory/shipments'),
    );
  let index = 0;
  gateway.mockImplementation(async ({ path }) => {
    const correlationId = 'test-read';
    if (path === `/v1/orders/${ORDER_ID}`) {
      if (current instanceof Error) throw current;
      return { data: current, correlationId };
    }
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
  const url = target ? new URL(target) : null;
  const result = await OrderPage({
    params: Promise.resolve({ id: url ? url.pathname.slice('/orders/'.length) : ORDER_ID }),
    searchParams: Promise.resolve(
      url
        ? Object.fromEntries(url.searchParams)
        : {
            [CONTEXT_PARAM]: context || pageContext(session),
            orderReference: 'other',
            supplierOrganizationId: STRANGER,
            cursor: 'ignored',
            flash: 'ignored',
          },
    ),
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

let expectedWrites = 0;
beforeEach(() => {
  expectedWrites = 0;
  mockCookies.clear();
  window.sessionStorage.clear();
  jest.clearAllMocks();
});
afterEach(() => {
  expect(callGatewayWrite).toHaveBeenCalledTimes(expectedWrites);
});

const retryOrder = { name: 'تلاش دوباره برای مشاهدهٔ سفارش' };

async function clickOrderRetry(): Promise<string> {
  const session = await visit([], { current: new GatewayRequestError(503, 'test-outage') });
  expect(screen.getByText('test-outage')).toBeVisible();
  expect(screen.queryByRole('form')).toBeNull();
  expect(inventoryReads()).toHaveLength(0);
  const link = screen.getByRole<HTMLAnchorElement>('link', retryOrder);
  expect(link).toHaveAttribute('href', `/orders/${ORDER_ID}?ctx=${pageContext(session)}`);
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(link.closest('[dir]')).toHaveAttribute('dir', 'rtl');
  // jsdom cannot navigate. Capture the clicked URL and send it through OrderPage again.
  let target = '';
  link.addEventListener('click', (event) => {
    event.preventDefault();
    target = link.href;
  });
  fireEvent.click(link);
  expect(target).toBeTruthy();
  cleanup();
  gateway.mockClear();
  return target;
}

it('reopens the same order after a 503 with recorded fulfilment and no receipt submission', async () => {
  const target = await clickOrderRetry();
  const session = await visit([page([delivered])], { target });
  const summary = within(screen.getByRole('region', { name: 'وضعیت سفارش' }));
  expect(summary.getByText(ORDER_ID)).toBeVisible();
  expect(summary.getByText('تحویل‌شده، منتظر تأیید خریدار')).toBeVisible();
  expect(
    summary.getByText('ثبت ارسال یا تحویل توسط فروشنده').nextElementSibling?.querySelector('time'),
  ).toHaveAttribute('datetime', order.fulfilledAt);
  expect(screen.getByText('تحویل‌شده')).toBeVisible();
  expect(within(screen.getByRole('form', receipt)).getByRole('checkbox')).not.toBeChecked();
  expect(screen.queryByRole('link', retryOrder)).toBeNull();
  const reads = gateway.mock.calls.map(([request]) => request);
  expect(reads.filter(({ path }) => path.startsWith('/v1/orders'))).toEqual([
    expect.objectContaining({ path: `/v1/orders/${ORDER_ID}` }),
  ]);
  for (const { method, credential } of reads) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${session.accessToken}`,
      'x-organization-id': BUYER,
    });
  }
});

it.each([
  [new GatewayRequestError(404, 'test-absent'), 'سفارشی با این شناسه یافت نشد'],
  [new GatewayRequestError(403, 'test-forbidden'), 'دسترسی ندارید'],
  [{ ...order, buyerOrganizationId: STRANGER }, 'این سفارش خوانده نشد. کمی بعد دوباره تلاش کنید.'],
] as const)('keeps denied or foreign orders private after retry (%#)', async (current, message) => {
  const target = await clickOrderRetry();
  await visit([], { target, current });
  expect(screen.getByText(message)).toBeVisible();
  expect(screen.queryByRole('link', retryOrder)).toBeNull();
  expect(screen.queryByRole('form')).toBeNull();
  expect(document.body.innerHTML).not.toContain(order.trackingReference);
  expect(inventoryReads()).toHaveLength(0);
});

it('rejects a retry after an organization switch before reading even a shared order', async () => {
  const target = await clickOrderRetry();
  await visit([], { target, organizationId: SUPPLIER });
  expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
  expect(gateway).not.toHaveBeenCalled();
});

it('reads successive consignee pages without warehouse access and binds each tracking link to the buyer', async () => {
  const session = await visit([page([inTransit], inTransit.id), page([delivered])]);
  expect(screen.queryByRole('link', { name: /انتخاب انبار/ })).toBeNull();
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
  expect(screen.queryByRole('link', shipmentList)).toBeNull();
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
  expect(screen.getByRole('link', { name: /انتخاب انبار/ })).toBeVisible();
  expect(screen.queryByRole('link', resumeShipment)).toBeNull();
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
  { item: inTransit, name: 'ادامه برای ثبت تحویل محموله', hash: '#shipment-next' },
  { item: delivered, name: 'بررسی محمولهٔ تحویل‌شده', hash: '#shipment-tracking' },
])(
  'continues a single $item.status shipment without offering dispatch again',
  async ({ item, name, hash }) => {
    const session = await visit([page([item])], supplier);
    const link = screen.getByRole('link', resumeShipment);
    expect(link).toHaveAccessibleName(name);
    expect(link).toHaveAttribute(
      'href',
      `/inventory/shipments/${item.id}?from=order&${CONTEXT_PARAM}=${pageContext(session)}${hash}`,
    );
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    expect(screen.getByRole('link', additionalShipment)).toBeVisible();
  },
);

it('keeps a lone partial match available for review without choosing it for dispatch', async () => {
  await visit([page([created], 'loop'), page([], 'loop')], supplier);
  expect(screen.getByText(warning)).toBeVisible();
  expect(screen.getByRole('link', { name: /رهگیری محموله/ })).toHaveTextContent(created.id);
  expect(screen.getByRole('link', shipmentList)).toBeVisible();
  expect(screen.queryByRole('link', resumeShipment)).toBeNull();
  expect(screen.getByRole('link', additionalShipment)).toBeVisible();
});

it('leaves the choice to the seller when more than one shipment matches', async () => {
  await visit([page([created, inTransit])], supplier);
  expect(screen.queryByText(warning)).toBeNull();
  expect(screen.queryByRole('link', resumeShipment)).toBeNull();
  expect(screen.getAllByRole('link', { name: /رهگیری محموله/ })).toHaveLength(2);
  expect(screen.getByRole('link', additionalShipment)).toBeVisible();
});

it('does not continue a shipment with a different buyer or order', async () => {
  await visit(
    [
      page([
        { ...created, consigneeOrganizationId: STRANGER },
        { ...inTransit, orderReference: ORDER_ID + 'X' },
      ]),
    ],
    supplier,
  );
  expect(screen.queryByRole('link', resumeShipment)).toBeNull();
  expect(screen.queryByRole('link', { name: /رهگیری محموله/ })).toBeNull();
  expect(document.body.innerHTML).not.toContain(created.id);
  expect(document.body.innerHTML).not.toContain(inTransit.id);
  expect(screen.getByRole('link', { name: 'انتخاب انبار برای ایجاد محموله' })).toBeVisible();
});

it.each([
  ['buyer', { current: { ...supplier.current, availableActions: [] } }],
  [
    'seller without fulfillment',
    { ...supplier, current: { ...supplier.current, availableActions: [] } },
  ],
])('keeps shipment preparation off the order for a %s', async (_reason, viewer) => {
  await visit([page([created])], viewer);
  expect(screen.getByRole('link', { name: /رهگیری محموله/ })).toBeVisible();
  expect(screen.queryByRole('link', resumeShipment)).toBeNull();
  expect(screen.queryByRole('link', { name: /انتخاب انبار/ })).toBeNull();
});

it.each([
  ['OPERATOR', true],
  ['FLEET_MANAGER', false],
] as const)(
  'allows tracking but gates preparation and dispatch by the origin role %s',
  async (role, canOperate) => {
    const session = await visit([page([created])], { ...supplier, roles: ['SUPPLIER', role] });
    expect(screen.getByRole('form', { name: 'ثبت تحویل' })).toBeVisible();
    const preparation = screen.queryByRole('link', { name: /انتخاب انبار/ });
    if (canOperate) expect(preparation).toBeVisible();
    else expect(preparation).toBeNull();
    const continuation = screen.queryByRole('link', resumeShipment);
    if (canOperate) expect(continuation).toBeVisible();
    else expect(continuation).toBeNull();
    const link = screen.getByRole<HTMLAnchorElement>('link', { name: /رهگیری محموله/ });
    expect(link).toBeVisible();
    const url = new URL(link.href);
    const path = `/v1/shipments/${created.id}`;
    const orderPath = `/v1/orders/${ORDER_ID}`;
    gateway.mockClear();
    gateway.mockImplementation(async (request) => {
      const correlationId = 'test-read';
      if (request.path === orderPath) return { data: supplier.current, correlationId };
      if (request.path === path) return { data: created, correlationId };
      return { data: { ...created, shipmentId: created.id, events: [] }, correlationId };
    });
    const result = await ShipmentPage({
      params: Promise.resolve({ id: url.pathname.slice('/inventory/shipments/'.length) }),
      searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
    });
    expect(gateway.mock.calls.map(([request]) => request.path).sort()).toEqual(
      [path, `${path}/tracking`, orderPath].sort(),
    );
    const { children } = result.props as { children: ReactNode };
    const view = render(<>{children}</>);
    expect(view.container).toHaveTextContent(created.id);
    const detail = within(view.container);
    expect(detail.getByRole('link', { name: 'مشاهدهٔ سفارش' })).toHaveAttribute(
      'href',
      `/orders/${ORDER_ID}?role=SUPPLIER&${CONTEXT_PARAM}=${pageContext(session)}`,
    );
    if (canOperate) {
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
  expect(screen.queryByRole('link', shipmentList)).toBeNull();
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

async function followShipmentList(link: HTMLAnchorElement) {
  const url = new URL(link.href);
  expect(url.pathname).toBe('/inventory');
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  const result = await InventoryPage({
    searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
  });
  const { children } = result.props as { children: ReactNode };
  return within(render(<>{children}</>).container);
}

async function followDetail(
  link: HTMLAnchorElement,
  page: typeof ShipmentPage,
): Promise<Pick<typeof screen, 'getByRole' | 'findByRole'>> {
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  return renderDetail(new URL(link.href), page);
}

async function renderDetail(
  url: URL,
  page: typeof ShipmentPage,
): Promise<Pick<typeof screen, 'getByRole' | 'findByRole'>> {
  const result = await page({
    params: Promise.resolve({ id: url.pathname.slice(url.pathname.lastIndexOf('/') + 1) }),
    searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
  });
  const { children } = result.props as { children: ReactNode };
  return within(render(<>{children}</>).container);
}

it.each([
  ['consignee', 'ورودی', 'BUYER', { current: { ...order, availableActions: [] } }],
  [
    'origin',
    'خروجی',
    'SUPPLIER',
    { ...supplier, roles: ['SUPPLIER', 'FLEET_MANAGER'] as string[] },
  ],
] as const)(
  'returns from order review to the %s shipment beyond the scan and its inventory page without granting receipt',
  async (side, label, role, viewer) => {
    const cursors = Array.from({ length: 5 }, (_, i) => created.id.slice(0, -1) + i);
    const prefix = cursors.map((id) => page([{ ...created, id, orderReference: null }], id));
    const session = await visit(prefix, viewer);
    expect(inventoryReads()).toHaveLength(prefix.length);
    expect(screen.getByText(/نمی‌توان تحویل کل سفارش را نتیجه گرفت/)).toBeVisible();
    expect(screen.queryByText(delivered.id)).toBeNull();
    expect(screen.queryByRole('form', receipt)).toBeNull();
    let link = screen.getByRole<HTMLAnchorElement>('link', shipmentList);
    const context = pageContext(session);
    expect(link).toHaveAccessibleName(`مشاهدهٔ فهرست محموله‌های ${label} سازمان`);
    expect(link).toHaveAttribute(
      'href',
      `/inventory?side=${side}&${CONTEXT_PARAM}=${context}#shipments`,
    );

    const path = `/v1/shipments/${delivered.id}`;
    const list = `/v1/shipments?limit=20&side=${side}`;
    const pages = [...prefix, page([delivered])];
    gateway.mockClear();
    gateway.mockImplementation(async ({ path: request }) => {
      const correlationId = 'test-read';
      if (request.startsWith('/v1/warehouses?')) return { data: page([]), correlationId };
      if (request.startsWith('/v1/shipments?')) return { data: pages.shift(), correlationId };
      if (request === path) return { data: delivered, correlationId };
      if (request === `${path}/tracking`)
        return { data: { ...delivered, shipmentId: delivered.id, events: [] }, correlationId };
      if (request === `/v1/orders/${ORDER_ID}`) return { data: viewer.current, correlationId };
      if (request.startsWith('/v1/returns?')) return { data: page([]), correlationId };
      if (request === '/v1/wallets/provider/disclosure')
        return { data: { simulated: true }, correlationId };
      throw new Error('Unexpected read');
    });
    let inventory = await followShipmentList(link);
    expect(inventory.getByRole('heading', { name: 'محموله‌ها' })).toHaveAttribute(
      'id',
      'shipments',
    );
    expect(inventoryReads()[0]?.path).toBe(list);
    // The browser keeps the side and bounded page history, but only the final
    // cursor may be sent to inventory-service.
    const history: string[] = [];
    for (const cursor of cursors) {
      history.push(cursor);
      const expectedCursor = history.length === 1 ? cursor : [side, ...history].join('.');
      link = inventory.getByRole<HTMLAnchorElement>('link', { name: 'محموله‌های بعدی' });
      expect(link).toHaveAttribute(
        'href',
        `/inventory?side=${side}&scursor=${expectedCursor}&${CONTEXT_PARAM}=${context}`,
      );
      inventory = await followShipmentList(link);
      expect(inventoryReads().at(-1)?.path).toBe(`${list}&cursor=${cursor}`);
    }
    const position = `side=${side}&scursor=${[side, ...cursors].join('.')}&${CONTEXT_PARAM}=${context}`;
    const detail = inventory.getByRole<HTMLAnchorElement>('link', { name: delivered.id });
    expect(detail).toHaveAttribute(
      'href',
      `/inventory/shipments/${delivered.id}?from=inventory&${position}`,
    );
    const view = await followDetail(detail, ShipmentPage);
    expect(view.getByRole('link', { name: 'بازگشت به فهرست محموله‌ها' })).toHaveAttribute(
      'href',
      `/inventory?${position}#shipments`,
    );
    const review = view.getByRole<HTMLAnchorElement>('link', { name: 'مشاهدهٔ سفارش' });
    const url = new URL(review.href);
    expect(url.pathname).toBe(`/orders/${ORDER_ID}`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      role,
      fromShipment: expect.any(String),
      [CONTEXT_PARAM]: context,
    });

    pages.push(...prefix, page([delivered]));
    const readsBeforeReview = inventoryReads().length;
    const reviewed = await followDetail(review, OrderPage);
    const reviewReads = inventoryReads().slice(readsBeforeReview);
    expect(reviewReads).toHaveLength(prefix.length + 1);
    expect(reviewReads.at(-1)?.path).toBe(path);
    const back = reviewed.getByRole<HTMLAnchorElement>('link', { name: 'بازگشت به محموله' });
    expect(back.href).toBe(detail.href);
    const returned = await followDetail(back, ShipmentPage);
    const toList = returned.getByRole<HTMLAnchorElement>('link', {
      name: 'بازگشت به فهرست محموله‌ها',
    });
    expect(toList).toHaveAttribute('href', `/inventory?${position}#shipments`);
    const restored = await followShipmentList(toList);
    expect(inventoryReads().at(-1)?.path).toBe(`${list}&cursor=${cursors.at(-1)}`);
    expect(restored.getByRole('link', { name: delivered.id })).toHaveAttribute(
      'href',
      detail.getAttribute('href'),
    );
    expect(screen.queryByRole('form', receipt)).toBeNull();
    for (const { credential } of inventoryReads()) {
      expect(credentialHeaders(credential)['x-organization-id']).toBe(session.organizationId);
    }
  },
);

it('rejects the incomplete list link before reads after an organization switch', async () => {
  const session = await visit([page([], 'loop'), page([], 'loop')]);
  const link = screen.getByRole<HTMLAnchorElement>('link', shipmentList);
  jest.mocked(currentSession).mockResolvedValue({
    ...session,
    organizationId: STRANGER,
    accessToken: actingAccessToken(STRANGER, ['ORGANIZATION_ADMIN']),
  });
  gateway.mockClear();
  const inventory = await followShipmentList(link);
  expect(gateway).not.toHaveBeenCalled();
  expect(inventory.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
});

it('discards earlier matches if the inventory service denies the next page', async () => {
  await visit([page([delivered], 'next'), new GatewayRequestError(403, 'test-read')]);
  expect(inventoryReads()).toHaveLength(2);
  expect(screen.queryByRole('link', shipmentList)).toBeNull();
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
  expect(screen.queryByRole('link', resumeShipment)).toBeNull();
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
  ['disabled shipment route for a buyer', { enabled: false }],
  ['disabled shipment route for an operator', { ...supplier, enabled: false }],
  ['rejected context', { context: 'wrong-context' }],
  ['wrong order response', { current: { ...order, id: ORDER_ID + 'X' } }],
])('does not request shipments for %s', async (_reason, options) => {
  await visit([page([delivered])], options);
  expect(inventoryReads()).toHaveLength(0);
  expect(screen.queryByRole('link', shipmentList)).toBeNull();
  expect(screen.queryByText(heading)).toBeNull();
  expect(screen.queryByRole('link', { name: /انتخاب انبار/ })).toBeNull();
  expect(screen.queryByText(delivered.id)).toBeNull();
});

const origin = {
  id: 'WHS_01J0000000000000000000000A',
  organizationId: SUPPLIER,
  createdAt: order.createdAt,
  name: 'انبار نمونه',
};
const scope = { kind: 'WAREHOUSE', warehouseId: origin.id } as const;

async function openInventory(link: HTMLAnchorElement) {
  const url = new URL(link.href);
  expect(url.pathname).toBe('/inventory');
  expect(url.searchParams.get('shipmentOrder')).toBe(ORDER_ID);
  expect(link.href).not.toContain(BUYER);
  const result = await InventoryPage({
    searchParams: Promise.resolve({
      ...Object.fromEntries(url.searchParams),
      consigneeOrganizationId: STRANGER,
      orderReference: 'ignored',
    }),
  });
  const { children } = result.props as { children: ReactNode };
  return within(render(<>{children}</>).container);
}

function activePath(stockItemId: string): string {
  return `/v1/stock/reservations?status=ACTIVE&stockItemId=${stockItemId}&limit=20&orderReference=${ORDER_ID}`;
}

async function startPreparation(
  stock: (productId: string) => object = () => page([]),
  current = supplier.current,
  outbound: (path: string) => object = () => page([]),
  holds: (stockItemId: string) => object = () => page([]),
) {
  const session = await visit([page([])], { ...supplier, current });
  const link = screen.getByRole<HTMLAnchorElement>('link', { name: /انتخاب انبار/ });
  gateway.mockClear();
  gateway.mockImplementation(async ({ path }) => {
    const correlationId = 'test-read';
    if (path === `/v1/orders/${ORDER_ID}`) return { data: current, correlationId };
    if (path.startsWith('/v1/warehouses?')) return { data: page([origin]), correlationId };
    if (path === `/v1/warehouses/${origin.id}`) return { data: origin, correlationId };
    if (path === outboundPath || path.startsWith(outboundPath + '&cursor=')) {
      return { data: outbound(path), correlationId };
    }
    if (path.startsWith('/v1/stock?')) {
      const product = new URL(path, 'http://portal.test').searchParams.get('productId');
      if (product) return { data: stock(product), correlationId };
    }
    if (path.startsWith('/v1/stock/reservations?')) {
      const id = new URL(path, 'http://portal.test').searchParams.get('stockItemId');
      if (id && path === activePath(id)) return { data: holds(id), correlationId };
    }
    throw new Error('Unexpected read');
  });
  return { session, link };
}

const retryOrigin = { name: /تلاش دوباره برای خواندن/ };
const warehouseCursor = 'next+/=&page';
const orderPath = `/v1/orders/${ORDER_ID}`;
const originPath = `/v1/warehouses/${origin.id}`;
const outboundPath = '/v1/shipments?limit=20&side=origin';

async function originOutage(step: 'list' | 'selected') {
  const { session, link } = await startPreparation();
  gateway
    .mockResolvedValueOnce({ data: supplier.current, correlationId: 'order' })
    .mockResolvedValueOnce({ data: page([origin], warehouseCursor), correlationId: 'picker' });
  const picker = await openInventory(link);
  const target = picker.getByRole<HTMLAnchorElement>('link', {
    name: step === 'list' ? /انبارهای بعدی/ : /انبار نمونه/,
  });
  gateway.mockClear();
  gateway
    .mockResolvedValueOnce({ data: supplier.current, correlationId: 'order' })
    .mockRejectedValueOnce(new GatewayRequestError(503, 'origin-outage'));
  const failed = await openInventory(target);
  expect(failed.getByText('origin-outage')).toBeVisible();
  expect(failed.queryByRole('form')).toBeNull();
  expect(failed.queryByText(BUYER)).toBeNull();
  const retry = failed.getByRole<HTMLAnchorElement>('link', retryOrigin);
  expect(retry.href).toBe(target.href);
  expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(retry.closest('[dir]')).toHaveAttribute('dir', 'rtl');
  const path =
    step === 'list'
      ? `/v1/warehouses?limit=20&cursor=${encodeURIComponent(warehouseCursor)}`
      : originPath;
  expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([orderPath, path]);
  gateway.mockClear();
  return { retry, path, session };
}

it.each(['list', 'selected'] as const)(
  'revalidates the order and same %s warehouse read after a 503 without submitting',
  async (step) => {
    const { retry, path, session } = await originOutage(step);
    const recovered = await openInventory(retry);
    if (step === 'list') {
      expect(recovered.getByRole('link', { name: /انبار نمونه/ })).toBeVisible();
      expect(recovered.queryByRole('form')).toBeNull();
      expect(gateway).toHaveBeenCalledTimes(2);
    } else {
      expect(await recovered.findByRole('form', { name: 'ایجاد محموله' })).toBeVisible();
      expect(recovered.getByDisplayValue(BUYER)).toHaveAttribute('readonly');
      expect(recovered.getByDisplayValue(ORDER_ID)).toHaveAttribute('readonly');
    }
    expect(recovered.queryByRole('link', retryOrigin)).toBeNull();
    expect(gateway.mock.calls.slice(0, 2).map(([r]) => r.path)).toEqual([orderPath, path]);
    for (const [{ method, credential }] of gateway.mock.calls) {
      expect(method ?? 'GET').toBe('GET');
      expect(credentialHeaders(credential)).toEqual({
        authorization: `Bearer ${session.accessToken}`,
        'x-organization-id': SUPPLIER,
      });
    }
    expect(callGatewayWrite).not.toHaveBeenCalled();
  },
);

it.each(['changed buyer', 'lost role', 'switched organization'] as const)(
  'stops a selected warehouse retry before inventory reads after a %s',
  async (change) => {
    const { retry, session } = await originOutage('selected');
    if (change === 'changed buyer') {
      gateway.mockResolvedValueOnce({
        data: { ...supplier.current, buyerOrganizationId: STRANGER },
        correlationId: 'changed',
      });
    } else {
      const organizationId = change === 'lost role' ? SUPPLIER : STRANGER;
      const role = change === 'lost role' ? 'FLEET_MANAGER' : 'OPERATOR';
      jest.mocked(currentSession).mockResolvedValue({
        ...session,
        organizationId,
        accessToken: actingAccessToken(organizationId, ['SUPPLIER', role]),
      });
    }
    const blocked = await openInventory(retry);
    expect(blocked.queryByRole('form')).toBeNull();
    expect(blocked.queryByRole('link', retryOrigin)).toBeNull();
    expect(gateway.mock.calls.map(([r]) => r.path)).toEqual(
      change === 'changed buyer' ? [orderPath] : [],
    );
  },
);

it.each([401, 403, 404])(
  'offers no form or further retry after warehouse HTTP %i',
  async (status) => {
    const { retry } = await originOutage('selected');
    gateway
      .mockResolvedValueOnce({ data: supplier.current, correlationId: 'order' })
      .mockRejectedValueOnce(new GatewayRequestError(status, 'denied'));
    const blocked = await openInventory(retry);
    expect(blocked.getByText(/آماده‌سازی محموله ممکن نیست/)).toBeVisible();
    expect(blocked.queryByRole('form')).toBeNull();
    expect(blocked.queryByRole('link', retryOrigin)).toBeNull();
    expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([orderPath, originPath]);
  },
);

function balance(productId: string, availableQuantity: number, reservedQuantity = 0) {
  return {
    id: 'SKI_01J0000000000000000000000A',
    organizationId: SUPPLIER,
    warehouseId: origin.id,
    productId,
    onHandQuantity: availableQuantity + reservedQuantity,
    reservedQuantity,
    availableQuantity,
    updatedAt: order.createdAt,
  };
}

async function preview(...options: Parameters<typeof startPreparation>) {
  const { session, link } = await startPreparation(...options);
  const picker = await openInventory(link);
  expect(gateway.mock.calls.some(([r]) => r.path.startsWith('/v1/stock'))).toBe(false);
  gateway.mockClear();
  const selected = await openInventory(
    picker.getByRole<HTMLAnchorElement>('link', { name: /انبار نمونه/ }),
  );
  expect(await selected.findByRole('form', { name: 'ایجاد محموله' })).toBeVisible();
  return { selected, session };
}

it('combines offers for one product and checks available stock once under the supplier', async () => {
  const { selected, session } = await preview((id) => page([balance(id, 24, 12)]), {
    ...supplier.current,
    lines: supplier.current.lines.map((line) => ({ ...line, productId: productA })),
  });
  const reads = gateway.mock.calls.map(([r]) => r).filter((r) => r.path.startsWith('/v1/stock'));
  expect(reads.map(({ path }) => path)).toEqual([
    `/v1/stock?limit=20&warehouseId=${origin.id}&productId=${productA}`,
    activePath(balance(productA, 24).id),
  ]);
  for (const { method, credential } of reads) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${session.accessToken}`,
      'x-organization-id': SUPPLIER,
    });
  }
  const row = selected.getByRole('row', { name: new RegExp(productA) });
  expect(
    within(row)
      .getAllByRole('cell')
      .map((cell) => cell.textContent),
  ).toEqual(['۳۰', '۲۴', 'کسری ۶']);
  expect(selected.getByText(/رزرو نمی‌کند.*ارسال یا تحویل/)).toBeVisible();
  expect(selected.queryByText('موجودی کافی است')).toBeNull();
});

it('keeps exact and surplus balances separate even when product names match', async () => {
  const { selected } = await preview((id) => page([balance(id, id === productA ? 10 : 21)]), {
    ...supplier.current,
    lines: supplier.current.lines.map((line) => ({ ...line, productName: 'کالای نمونه' })),
  });
  expect(selected.getAllByText('موجودی کافی است')).toHaveLength(2);
  expect(selected.queryByText(/کسری/)).toBeNull();
});

it.each([
  ['outage', new GatewayRequestError(503, 'test-down')],
  ['another tenant', page([{ ...balance(productA, 987), organizationId: STRANGER }])],
  ['another warehouse', page([{ ...balance(productA, 987), warehouseId: 'WHS_OTHER' }])],
  ['another product', page([balance(productB, 987)])],
  ['duplicate balances', page([balance(productA, 987), balance(productA, 987)])],
  ['incomplete page', page([balance(productA, 987)], 'next')],
] as const)(
  'shows no guessed balance for %s while retaining verified zero stock',
  async (_, data) => {
    const { selected } = await preview((id) => {
      if (id === productB) return page([balance(id, 0, 20)]);
      if (data instanceof Error) throw data;
      return data;
    });
    expect(selected.getByText('موجودی خوانده نشد')).toBeVisible();
    expect(selected.getByText('کسری ۲۰')).toBeVisible();
    expect(selected.queryByText('کسری ۱۰')).toBeNull();
    expect(selected.queryByText('موجودی کافی است')).toBeNull();
    expect(selected.queryByText('۹۸۷')).toBeNull();
  },
);

it('distinguishes a missing balance from a shortage', async () => {
  const { selected } = await preview();
  expect(selected.getAllByText('موجودی ثبت نشده است')).toHaveLength(2);
  expect(selected.queryByText(/کسری/)).toBeNull();
});

it('withholds all balances on loss of warehouse access', async () => {
  const { selected } = await preview((id) => {
    if (id === productB) throw new GatewayRequestError(403, 'test-refused');
    return page([balance(id, 987)]);
  });
  expect(selected.getByText('موجودی این انبار در دسترس نیست.')).toBeVisible();
  expect(selected.queryByText('۹۸۷')).toBeNull();
});

it('rejects a selected warehouse link after switching tenants before any read', async () => {
  const { session, link } = await startPreparation();
  const picker = await openInventory(link);
  gateway.mockClear();
  jest.mocked(currentSession).mockResolvedValue({
    ...session,
    organizationId: STRANGER,
    accessToken: actingAccessToken(STRANGER, supplier.roles),
  });
  const selected = await openInventory(
    picker.getByRole<HTMLAnchorElement>('link', { name: /انبار نمونه/ }),
  );
  expect(gateway).not.toHaveBeenCalled();
  expect(selected.queryByRole('table')).toBeNull();
  expect(selected.queryByRole('form')).toBeNull();
});

async function selectOrigin(outbound?: (path: string) => object) {
  const { session, link } = await startPreparation(undefined, undefined, outbound);
  const picker = await openInventory(link);
  expect(picker.queryByRole('form')).toBeNull();
  const warehouse = picker.getByRole<HTMLAnchorElement>('link', { name: /انبار نمونه/ });
  return { session, warehouse, selected: await openInventory(warehouse) };
}

async function prepare(outbound?: (path: string) => object) {
  const { session, warehouse, selected } = await selectOrigin(outbound);
  const form = await selected.findByRole<HTMLFormElement>('form', { name: 'ایجاد محموله' });
  expect(selected.getByDisplayValue(BUYER)).toHaveAttribute('readonly');
  expect(selected.getByDisplayValue(ORDER_ID)).toHaveAttribute('readonly');
  expect(callGatewayWrite).not.toHaveBeenCalled();
  const fields = new FormData(form);
  fields.set(legField(0, 'carrierName'), 'باربری نمونه');
  gateway.mockClear();
  return { session, fields, warehouse, selected, form };
}

const existing = { ...created, originWarehouseId: origin.id };
const recheck = { name: 'بررسی دوبارهٔ محموله‌های سفارش' };
const another = { name: 'آماده‌سازی محمولهٔ دیگر' };

it('stops a stale first shipment and lets the seller resume the concurrent one', async () => {
  let appeared = false;
  const { session, selected, form } = await prepare((path) => {
    if (!appeared) return page([]);
    return path === outboundPath ? page([], 'next') : page([existing]);
  });
  appeared = true;
  fireEvent.change(form.elements.namedItem(legField(0, 'carrierName')) as HTMLInputElement, {
    target: { value: 'باربری نمونه' },
  });
  fireEvent.submit(form);
  const refresh = await selected.findByRole<HTMLAnchorElement>('link', recheck);
  expect(selected.queryByRole('form', { name: 'ایجاد محموله' })).toBeNull();
  expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([
    orderPath,
    outboundPath,
    outboundPath + '&cursor=next',
  ]);
  for (const { credential, method } of inventoryReads()) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${session.accessToken}`,
      'x-organization-id': SUPPLIER,
    });
  }
  const review = await openInventory(refresh);
  const resume = review.getByRole('link', { name: /ادامهٔ محموله/ });
  expect(resume).toHaveAttribute(
    'href',
    `/inventory/shipments/${existing.id}?from=order&${CONTEXT_PARAM}=${pageContext(session)}#shipment-next`,
  );
  expect(resume).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(review.queryByRole('form')).toBeNull();
  expect(review.getByRole('link', another)).toBeVisible();
  expect(review.queryByText('private-carrier')).toBeNull();
});

it('a newly visible shipment after a lost reply permits only receipt recovery under the held key', async () => {
  let visible = false;
  const { fields } = await prepare(() => page(visible ? [existing] : []));
  const write = jest.mocked(callGatewayWrite);
  write.mockResolvedValueOnce({ data: null, correlationId: 'lost' });
  expectedWrites = 3;
  const lost = await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields);
  if (lost.kind !== 'UNCONFIRMED') throw new Error('Missing unconfirmed state');
  visible = true;
  const wrong = await submitInventoryCommand(scope, { ...lost, submissionId: 'other' }, fields);
  expect(wrong).toMatchObject({ kind: 'UNCONFIRMED', retryRefused: true });
  expect(write).toHaveBeenCalledTimes(1);
  write.mockRejectedValueOnce(
    new GatewayRequestError(404, 'missing', { code: 'NOT_FOUND', message: 'No receipt' }),
  );
  const unresolved = await submitInventoryCommand(scope, lost, fields);
  expect(unresolved).toMatchObject({ kind: 'UNCONFIRMED', submissionId: lost.submissionId });
  write.mockResolvedValueOnce({
    data: { id: existing.id, status: 'CREATED' },
    correlationId: 'verified',
  });
  await expect(submitInventoryCommand(scope, unresolved, fields)).rejects.toThrow(
    `NEXT_REDIRECT:/inventory/shipments/${existing.id}`,
  );
  const [{ body }] = write.mock.calls[0];
  expect(body).not.toHaveProperty('replayOnly');
  for (const [request] of write.mock.calls.slice(1)) {
    expect(request.idempotencyKey).toBe(fields.get('submission'));
    expect(request.replayDeadline).toBe(lost.replay?.until);
    expect(request.body).toEqual({ ...(body as object), replayOnly: true });
  }
});

it('allows a deliberate additional shipment for the same reviewed set in any order', async () => {
  let matches: object[] = [existing, delivered];
  const { selected } = await selectOrigin(() => page(matches));
  expect(selected.queryByRole('form')).toBeNull();
  expect(selected.getByRole('link', { name: /بررسی محموله/ })).toHaveAttribute(
    'href',
    expect.stringContaining('#shipment-tracking'),
  );
  const extra = selected.getByRole<HTMLAnchorElement>('link', another);
  expect(extra.href).not.toContain(existing.id);
  expect(extra).toHaveAttribute('referrerpolicy', 'no-referrer');
  matches = [delivered, existing];
  const confirmed = await openInventory(extra);
  expect(confirmed.getByText(/در حال آماده‌سازی محمولهٔ دیگری/)).toBeVisible();
  const fields = new FormData(
    await confirmed.findByRole<HTMLFormElement>('form', { name: 'ایجاد محموله' }),
  );
  fields.set(legField(0, 'carrierName'), 'باربری نمونه');
  expect(callGatewayWrite).not.toHaveBeenCalled();
  gateway.mockClear();
  const token = String(fields.get('replay'));
  fields.set('replay', token.slice(token.indexOf(':') + 1));
  expect(await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields)).toMatchObject({
    kind: 'REFUSED',
    reason: 'REPLAY',
  });
  expect(gateway).not.toHaveBeenCalled();
  fields.set('replay', token);
  for (const changed of [[existing, inTransit], [delivered, existing, inTransit], []]) {
    matches = changed;
    expect(await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields)).toMatchObject({
      kind: 'REFUSED',
      reason: 'SHIPMENTS',
    });
    expect((await openInventory(extra)).queryByRole('form')).toBeNull();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  }
  matches = [existing, delivered];
  const newId = 'SHP_01J0000000000000000000000D';
  const write = jest.mocked(callGatewayWrite);
  write.mockResolvedValueOnce({ data: null, correlationId: 'unknown' });
  write.mockResolvedValueOnce({ data: { id: newId, status: 'CREATED' }, correlationId: 'created' });
  expectedWrites = 2;
  const first = await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields);
  expect(first).toMatchObject({ kind: 'UNCONFIRMED', replay: { token } });
  await expect(submitInventoryCommand(scope, first, fields)).rejects.toThrow(
    `NEXT_REDIRECT:/inventory/shipments/${newId}`,
  );
  for (const [request] of write.mock.calls) {
    expect(request).toMatchObject({
      path: '/v1/shipments',
      method: 'POST',
      idempotencyKey: fields.get('submission'),
      body: {
        orderReference: ORDER_ID,
        consigneeOrganizationId: BUYER,
        originWarehouseId: origin.id,
      },
    });
  }
});

it.each([
  [
    'unavailable',
    () => {
      throw new GatewayRequestError(503, 'outbound');
    },
  ],
  ['foreign', () => page([{ ...existing, organizationId: STRANGER }])],
  ['incomplete', () => ({ ...page([existing]), hasMore: true })],
] as const)(
  'blocks %s outbound evidence at selection and submission',
  async (_reason, evidence) => {
    let changed = false;
    const { fields, warehouse } = await prepare(() => (changed ? evidence() : page([])));
    changed = true;
    const closed = await openInventory(warehouse);
    expect(closed.getByRole('link', recheck)).toBeVisible();
    expect(closed.queryByRole('link', another)).toBeNull();
    expect(closed.queryByRole('form')).toBeNull();
    expect(closed.queryByText(existing.id)).toBeNull();
    expect(gateway.mock.calls.some(([r]) => r.path.startsWith('/v1/stock'))).toBe(false);
    expect(await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields)).toMatchObject({
      kind: 'REFUSED',
      reason: 'SHIPMENTS',
    });
  },
);

it('keeps a lost reply unresolved when the outbound list changes before retry', async () => {
  let appeared = false;
  const { fields } = await prepare(() => page(appeared ? [existing] : []));
  const gatewayCalls = jest.mocked(callGatewayWrite);
  gatewayCalls.mockResolvedValueOnce({ data: null, correlationId: 'unknown' });
  gatewayCalls.mockRejectedValueOnce(
    new GatewayRequestError(404, 'no-matching-receipt', {
      code: 'NOT_FOUND',
      message: 'Missing receipt',
    }),
  );
  // A different seller's shipment may match the order. It cannot prove our send.
  expectedWrites = 2;
  const first = await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields);
  expect(first.kind).toBe('UNCONFIRMED');
  appeared = true;
  expect(await submitInventoryCommand(scope, first, fields)).toMatchObject({
    kind: 'UNCONFIRMED',
    retryRefused: true,
  });
  expect(gatewayCalls.mock.calls[0][0].body).not.toHaveProperty('replayOnly');
  expect(gatewayCalls.mock.calls[1][0]).toMatchObject({
    idempotencyKey: fields.get('submission'),
    body: { replayOnly: true },
  });
  expect(redirect).not.toHaveBeenCalled();
});

it('returns from creation through the order to the signed dispatch form for the same shipment', async () => {
  const { fields } = await prepare();
  const saved = {
    ...created,
    originWarehouseId: origin.id,
    legs: [{ sequence: 1, carrierName: 'باربری نمونه', carrierReference: null }],
  };
  jest.mocked(callGatewayWrite).mockResolvedValueOnce({
    data: { id: saved.id, status: saved.status },
    correlationId: 'test-create',
  });
  expectedWrites = 1;
  await expect(submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields)).rejects.toThrow(
    `NEXT_REDIRECT:/inventory/shipments/${saved.id}`,
  );
  const destination = new URL(jest.mocked(redirect).mock.calls[0]?.[0] ?? '', 'http://portal.test');
  expect(destination.pathname).toBe(`/inventory/shipments/${saved.id}`);

  function readSavedShipment(): void {
    const path = `/v1/shipments/${saved.id}`;
    gateway.mockImplementation(async ({ path: request }) => {
      const correlationId = 'test-read';
      if (request === orderPath) return { data: supplier.current, correlationId };
      if (request === originPath) return { data: origin, correlationId };
      if (
        [productA, productB].some(
          (productId) =>
            request === `/v1/stock?limit=20&warehouseId=${origin.id}&productId=${productId}`,
        )
      )
        return { data: page([]), correlationId };
      if (request === path) return { data: saved, correlationId };
      if (request === `${path}/tracking`)
        return { data: { ...saved, shipmentId: saved.id, events: [] }, correlationId };
      if (request.startsWith('/v1/warehouses?')) return { data: page([origin]), correlationId };
      throw new Error('Unexpected read');
    });
  }
  cleanup();
  readSavedShipment();
  const landing = await renderDetail(destination, ShipmentPage);
  const back = landing.getByRole<HTMLAnchorElement>('link', { name: 'مشاهدهٔ سفارش' });
  expect(back).toHaveAttribute('referrerpolicy', 'no-referrer');
  const target = back.href;
  cleanup();
  const session = await visit(
    [
      page(
        [
          { ...inTransit, consigneeOrganizationId: STRANGER },
          { ...delivered, orderReference: ORDER_ID + 'X' },
        ],
        'next',
      ),
      page([saved]),
    ],
    { ...supplier, target },
  );
  const resume = screen.getByRole<HTMLAnchorElement>('link', resumeShipment);
  expect(resume).toHaveAccessibleName('ادامه برای ثبت ارسال محموله');
  expect(resume).toHaveAttribute(
    'href',
    `/inventory/shipments/${saved.id}?from=order&${CONTEXT_PARAM}=${pageContext(session)}#shipment-next`,
  );
  const extra = screen.getByRole<HTMLAnchorElement>('link', additionalShipment);
  expect(extra).toHaveAttribute('referrerpolicy', 'no-referrer');
  const links = within(screen.getByRole('region', { name: heading })).getAllByRole('link');
  expect(links.indexOf(resume)).toBeLessThan(links.indexOf(extra));
  expect(screen.queryByRole('link', { name: 'انتخاب انبار برای ایجاد محموله' })).toBeNull();

  readSavedShipment();
  const detail = await followDetail(resume, ShipmentPage);
  const form = await detail.findByRole<HTMLFormElement>('form', { name: 'ثبت ارسال محموله' });
  expect(form.closest('section')).toHaveAttribute('aria-labelledby', 'shipment-next');
  const dispatch = new FormData(form);
  expect(dispatch.get('csrf')).toBe(session.csrfToken);
  const shipmentScope = { kind: 'SHIPMENT', shipmentId: saved.id } as const;
  expect(
    verifyInventoryStamp(
      session,
      dispatch.get('replay'),
      shipmentScope,
      String(dispatch.get('submission')),
    ),
  ).toMatchObject({
    command: 'DISPATCH_SHIPMENT',
    expectedVersion: saved.version,
  });
  const picker = await openInventory(extra);
  expect(picker.getByRole('link', { name: /انبار نمونه/ })).toBeVisible();
});

it('keeps an unrelated warehouse retry off the confirmed order form', async () => {
  const { session, link } = await startPreparation();
  const picker = await openInventory(link);
  const command = 'CREATE_SHIPMENT';
  const { id, replay } = mintInventorySubmission(session, {
    scope,
    command,
    expectedVersion: null,
  });
  const binding = submissionBinding(session);
  const entry = {
    command,
    submissionId: id,
    replay,
    correlationId: null,
    body: {
      consigneeOrganizationId: STRANGER,
      orderReference: null,
      legs: [{ carrierName: 'حمل قبلی', carrierReference: null }],
    },
  } as const;
  expect(saveUnresolvedInventory(scope, entry, binding).outcome).toBe('SAVED');
  try {
    const selected = await openInventory(
      picker.getByRole<HTMLAnchorElement>('link', { name: /انبار نمونه/ }),
    );
    const review = await selected.findByRole<HTMLAnchorElement>('link', {
      name: /بررسی درخواست قبلی انبار/,
    });
    expect(new URL(review.href).searchParams.get('warehouse')).toBe(origin.id);
    expect(selected.queryByRole('form')).toBeNull();
  } finally {
    act(() => clearUnresolvedInventory(scope, id, binding));
  }
});

it('only sends on explicit submission and retries a lost reply with the same key and verified order', async () => {
  const { fields, session } = await prepare();
  const write = jest.mocked(callGatewayWrite);
  const stored = new Map<string, unknown>();
  write.mockImplementation(async ({ idempotencyKey, body }) => {
    if (!idempotencyKey) throw new Error('Missing idempotency key');
    const seen = stored.has(idempotencyKey);
    if (!seen) stored.set(idempotencyKey, body);
    return {
      data: seen ? { id: created.id, status: 'CREATED' } : null,
      correlationId: 'test-send',
    };
  });
  expectedWrites = 2;
  const first = await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields);
  expect(first.kind).toBe('UNCONFIRMED');
  expect(write).toHaveBeenCalledTimes(1);
  gateway.mockResolvedValueOnce({
    data: { ...supplier.current, availableActions: [] },
    correlationId: 'stale',
  });
  const blocked = await submitInventoryCommand(scope, first, fields);
  expect(blocked).toMatchObject({ kind: 'UNCONFIRMED', retryRefused: true });
  expect(write).toHaveBeenCalledTimes(1);
  await expect(submitInventoryCommand(scope, blocked, fields)).rejects.toThrow(
    `NEXT_REDIRECT:/inventory/shipments/${created.id}`,
  );
  expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([
    orderPath,
    outboundPath,
    orderPath,
    orderPath,
    outboundPath,
  ]);
  expect(stored.size).toBe(1);
  for (const [request] of write.mock.calls) {
    expect(request).toMatchObject({
      path: '/v1/shipments',
      method: 'POST',
      idempotencyKey: fields.get('submission'),
      body: {
        originWarehouseId: origin.id,
        consigneeOrganizationId: BUYER,
        orderReference: ORDER_ID,
        legs: [{ carrierName: 'باربری نمونه' }],
      },
    });
    expect(credentialHeaders(request.credential)).toEqual({
      authorization: `Bearer ${session.accessToken}`,
      'x-organization-id': SUPPLIER,
    });
  }
});

it.each(['order', 'outbound list'])(
  'does not send if the replay deadline expires while checking the %s',
  async (step) => {
    const { fields } = await prepare();
    const afterWindow = Date.now() + 24 * 60 * 60 * 1000;
    const clock = jest.spyOn(Date, 'now');
    if (step === 'outbound list')
      gateway.mockResolvedValueOnce({ data: supplier.current, correlationId: 'ok' });
    gateway.mockImplementationOnce(async () => {
      clock.mockReturnValue(afterWindow);
      return { data: step === 'order' ? supplier.current : page([]), correlationId: 'slow' };
    });
    try {
      expect(await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields)).toMatchObject({
        kind: 'REFUSED',
        reason: 'REPLAY',
      });
      expect(gateway).toHaveBeenCalledTimes(step === 'order' ? 1 : 2);
    } finally {
      clock.mockRestore();
    }
  },
);

it.each([
  { status: 'CANCELLED' },
  { availableActions: [] },
  { buyerOrganizationId: STRANGER },
  { supplierOrganizationId: STRANGER },
  { fulfilledAt: COMPLETED_ORDER.fulfilledAt },
])('refuses submission when marketplace returns %j', async (changed) => {
  const { fields } = await prepare();
  gateway.mockResolvedValue({ data: { ...supplier.current, ...changed }, correlationId: 'stale' });
  expect(await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields)).toMatchObject({
    kind: 'REFUSED',
  });
});

it('rejects altered, omitted or repeated bindings and a different origin before reading the order', async () => {
  const { fields } = await prepare();
  const send = async (): Promise<void> => {
    expect(await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields)).toMatchObject({
      kind: 'REFUSED',
    });
  };
  expect(
    await submitInventoryCommand(
      { ...scope, warehouseId: origin.id.slice(0, -1) + 'B' },
      IDLE_INVENTORY_FORM,
      fields,
    ),
  ).toMatchObject({ kind: 'REFUSED' });
  for (const key of [ORDER_FIELD, CONSIGNEE_FIELD, 'csrf', 'replay', 'submission']) {
    const value = String(fields.get(key));
    fields.set(key, key === ORDER_FIELD ? ORDER_ID.slice(0, -1) + 'B' : STRANGER);
    await send();
    fields.delete(key);
    await send();
    fields.append(key, value);
    fields.append(key, value);
    if (key !== 'csrf') await send();
    fields.set(key, value);
  }
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses a prepared submission if the shipment route has since been disabled', async () => {
  const { fields } = await prepare();
  jest.mocked(provincePageEnabled).mockImplementation((path) => path !== '/inventory/shipments');
  expect(await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields)).toMatchObject({
    kind: 'REFUSED',
    reason: 'COMMAND',
  });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  [STRANGER, ['SUPPLIER', 'OPERATOR']],
  [SUPPLIER, ['SUPPLIER', 'FLEET_MANAGER']],
] as const)(
  'blocks an existing form and picker for %s with roles %j',
  async (organizationId, roles) => {
    const { fields, session } = await prepare();
    jest.mocked(currentSession).mockResolvedValue({
      ...session,
      organizationId,
      accessToken: actingAccessToken(organizationId, roles),
    });
    expect(await submitInventoryCommand(scope, IDLE_INVENTORY_FORM, fields)).toMatchObject({
      kind: 'REFUSED',
    });
    expect(gateway).not.toHaveBeenCalled();
    const picker = await openInventory(
      screen.getByRole<HTMLAnchorElement>('link', { name: /انتخاب انبار/ }),
    );
    expect(picker.queryByRole('link', { name: /انبار نمونه/ })).toBeNull();
    expect(picker.queryByRole('form', { name: 'ایجاد محموله' })).toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('stops before opening the form if the buyer changes during selection', async () => {
  const { link } = await startPreparation();
  const picker = await openInventory(link);
  gateway.mockClear();
  gateway.mockResolvedValue({
    data: { ...supplier.current, buyerOrganizationId: STRANGER },
    correlationId: 'changed',
  });
  const selected = await openInventory(
    picker.getByRole<HTMLAnchorElement>('link', { name: /انبار نمونه/ }),
  );
  expect(selected.getByText(/آماده‌سازی محموله ممکن نیست/)).toBeVisible();
  expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([`/v1/orders/${ORDER_ID}`]);
});

it('refuses a warehouse owned by another organization', async () => {
  const { link } = await startPreparation();
  const picker = await openInventory(link);
  gateway
    .mockResolvedValueOnce({ data: supplier.current, correlationId: 'order' })
    .mockResolvedValueOnce({
      data: { ...origin, organizationId: STRANGER },
      correlationId: 'foreign',
    });
  const selected = await openInventory(
    picker.getByRole<HTMLAnchorElement>('link', { name: /انبار نمونه/ }),
  );
  expect(selected.getByText(/آماده‌سازی محموله ممکن نیست/)).toBeVisible();
  expect(selected.queryByRole('form')).toBeNull();
});

describe('reserving confirmed order stock from the selected warehouse', () => {
  const formName = { name: 'رزرو همهٔ اقلام سفارش' };
  const retryName = { name: 'پیگیری همان درخواست رزرو' };
  const write = jest.mocked(callGatewayWrite);
  beforeEach(() => {
    write.mockReset();
  });

  const otherWarehouse = 'WHS_01J0000000000000000000000B';
  const lines = [
    { stockItemId: 'SKI_01J0000000000000000000000A', quantity: 10 },
    { stockItemId: 'SKI_01J0000000000000000000000B', quantity: 20 },
  ];

  function available(id: string, units = 30) {
    return { ...balance(id, units, 3), id: id.replace('PRD_', 'SKI_') };
  }

  const quantity = 5;
  const item = supplier.current.lines[0]!;
  const totalAmountMinor = (BigInt(item.unitPriceMinor) * BigInt(quantity)).toString();
  const oneItem = {
    ...supplier.current,
    lines: [{ ...item, quantity, lineTotalMinor: totalAmountMinor }],
    totalAmountMinor,
  };

  function accepted(items = lines, warehouseId = origin.id) {
    return {
      data: {
        reservations: items.map(({ stockItemId, quantity }) => ({
          id: stockItemId.replace('SKI_', 'SRV_'),
          organizationId: SUPPLIER,
          holderOrganizationId: SUPPLIER,
          warehouseId,
          stockItemId,
          quantity,
          orderReference: ORDER_ID,
          status: 'ACTIVE',
          createdAt: order.createdAt,
          expiresAt: null,
          endedAt: null,
          version: 1,
        })),
      },
      correlationId: 'test-reserve',
    };
  }

  async function ready(
    stock = (id: string): object => page([available(id)]),
    current = supplier.current,
  ) {
    const { selected, session } = await preview(stock, current);
    const form = selected.getByRole<HTMLFormElement>('form', formName);
    const fields = new FormData(form);
    expect([...fields.keys()].sort()).toEqual(['csrf', 'replay']);
    expect(write).not.toHaveBeenCalled();
    gateway.mockClear();
    return { selected, session, form, fields };
  }

  describe('issuing a single reservation from the receipt', () => {
    const first = accepted().data.reservations[0]!;
    const held = accepted().data.reservations[1]!;
    const consumed = { ...held, status: 'CONSUMED', endedAt: held.createdAt, version: 2 };
    const path = `/v1/stock/reservations/${held.id}`;
    const review = { name: 'بررسی رزرو برای خروج' };
    const confirm = { name: 'تأیید خروج از انبار' };
    const retry = { name: 'پیگیری همان درخواست خروج' };

    function readHold(data: object): void {
      gateway.mockImplementation(async (request) => {
        const correlationId = 'test-hold';
        if (request.path === orderPath) return { data: supplier.current, correlationId };
        if (request.path === originPath) return { data: origin, correlationId };
        if (request.path === path) return { data, correlationId };
        throw new Error('Unexpected read');
      });
    }

    async function receipt() {
      const { selected, session, form } = await ready();
      expectedWrites = 1;
      write.mockResolvedValueOnce(accepted());
      fireEvent.submit(form);
      const row = await selected.findByRole('group', { name: `خروج رزرو ${held.id}` });
      expect(row.closest('[dir]')).toHaveAttribute('dir', 'rtl');
      expect(selected.queryByRole('button', confirm)).toBeNull();
      gateway.mockClear();
      readHold(held);
      return { selected, session, row: within(row) };
    }

    function stocked(id: string): object {
      return page([{ ...available(id), reservedQuantity: 25, onHandQuantity: 55 }]);
    }

    it('keeps explicit split shipment creation and revalidates each resumed hold before issue', async () => {
      const { link } = await startPreparation(
        stocked,
        supplier.current,
        () => page([existing]),
        (id) => page([id === first.stockItemId ? first : held]),
      );
      const warning = within(render(<>{await drawPreparation(link)}</>).container);
      const selected = await openInventory(warning.getByRole<HTMLAnchorElement>('link', another));
      expect(await selected.findByRole('form', { name: 'ایجاد محموله' })).toBeVisible();
      expect(selected.queryByRole('form', formName)).toBeNull();
      expect(selected.getByText('رزرو فعال اقلام سفارش')).toBeVisible();
      expect(selected.getAllByRole('button', review)).toHaveLength(2);
      const row = within(selected.getByRole('group', { name: `خروج رزرو ${held.id}` }));
      readHold(held);
      fireEvent.click(row.getByRole('button', review));
      const issue = await row.findByRole('button', confirm);
      readHold(consumed);
      fireEvent.click(issue);
      expect(await row.findByText(/امکان تأیید خروج این رزرو نیست/)).toBeVisible();
    });

    it.each([
      ['missing line', page([])],
      ['duplicate line', page([held, { ...held, id: 'SRV_01J00000000000000000000009' }])],
      ['repeated id', page([{ ...held, id: first.id }])],
      [
        'other tenant',
        page([{ ...held, organizationId: STRANGER, holderOrganizationId: STRANGER }]),
      ],
      ['other holder', page([{ ...held, holderOrganizationId: STRANGER }])],
      ['other order', page([{ ...held, orderReference: 'ORD_01J0000000000000000000000B' }])],
      ['other stock', page([{ ...held, stockItemId: first.stockItemId }])],
      ['other warehouse', page([{ ...held, warehouseId: otherWarehouse }])],
      ['partial quantity', page([{ ...held, quantity }])],
      ['expired', page([{ ...held, expiresAt: held.createdAt }])],
      ['expiring', page([{ ...held, expiresAt: '2099-01-01T00:00:00.000Z' }])],
      ['released', page([{ ...consumed, status: 'RELEASED' }])],
      ['consumed', page([consumed])],
      ['incomplete read', page([held], 'next')],
    ] as const)('stops without exposing any hold on %s', async (_, second) => {
      const { selected } = await preview(stocked, supplier.current, undefined, (id) =>
        id === first.stockItemId ? page([first]) : second,
      );
      expect(selected.getByText(/بررسی کامل رزروهای این سفارش ممکن نیست/)).toBeVisible();
      expect(selected.queryByRole('form', formName)).toBeNull();
      expect(selected.queryByRole('button', review)).toBeNull();
      expect(selected.queryByText(first.id)).toBeNull();
      expect(selected.queryByText(held.id)).toBeNull();
    });

    it('confirms only the selected quantity once, without creating or advancing a shipment', async () => {
      const { selected, session, row } = await receipt();
      const check = row.getByRole('button', review);
      act(() => {
        fireEvent.click(check);
        fireEvent.click(check);
      });
      const issue = await row.findByRole('button', confirm);
      expect(
        row.getByText(/۲۰ واحد از موجودی این انبار کم می‌شود.*وضعیت محموله تغییر نمی‌کند/),
      ).toBeVisible();
      expect(write).toHaveBeenCalledTimes(1);
      expectedWrites = 2;
      write.mockResolvedValueOnce({ data: consumed, correlationId: 'issued' });
      act(() => {
        fireEvent.click(issue);
        fireEvent.click(issue);
      });
      expect(await selected.findByText('خروج ۲۰ واحد از انبار ثبت شد.')).toBeVisible();
      expect(selected.queryByRole('button', confirm)).toBeNull();
      expect(selected.getByRole('button', review)).toBeVisible();
      expect(selected.getByRole('form', { name: 'ایجاد محموله' })).toBeVisible();
      expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([
        orderPath,
        originPath,
        path,
        orderPath,
        originPath,
        path,
      ]);
      expect(write.mock.calls.map(([r]) => r.path)).toEqual([
        '/v1/stock/reservations',
        `${path}/issue`,
      ]);
      const request = write.mock.calls[1]![0];
      expect(request.method).toBe('POST');
      expect(request.body).toEqual({ expectedVersion: held.version });
      expect(request.idempotencyKey).toEqual(expect.any(String));
      expect(request.idempotencyKey).not.toBe(write.mock.calls[0]![0].idempotencyKey);
      expect(request.replayDeadline).toEqual(expect.any(Number));
      for (const { credential } of [request, ...gateway.mock.calls.map(([r]) => r)]) {
        expect(credentialHeaders(credential)).toEqual({
          authorization: `Bearer ${session.accessToken}`,
          'x-organization-id': SUPPLIER,
        });
      }
    });

    it('allows cancellation and refuses a hold released after review', async () => {
      const { row } = await receipt();
      fireEvent.click(row.getByRole('button', review));
      fireEvent.click(await row.findByRole('button', { name: 'انصراف' }));
      fireEvent.click(await row.findByRole('button', review));
      const issue = await row.findByRole('button', confirm);
      readHold({ ...consumed, status: 'RELEASED' });
      fireEvent.click(issue);
      expect(await row.findByText(/امکان تأیید خروج این رزرو نیست/)).toBeVisible();
      expect(row.queryByRole('button', confirm)).toBeNull();
    });

    it('withholds success on a mismatched reply and retries only the same signed issue', async () => {
      const { selected, row } = await receipt();
      expectedWrites = 3;
      write
        .mockResolvedValueOnce({
          data: { ...consumed, quantity: first.quantity },
          correlationId: 'wrong',
        })
        .mockResolvedValueOnce({ data: consumed, correlationId: 'issued' });
      fireEvent.click(row.getByRole('button', review));
      fireEvent.click(await row.findByRole('button', confirm));
      const again = await row.findByRole('button', retry);
      expect(row.getByText(/نتیجهٔ خروج مشخص نیست/)).toBeVisible();
      expect(row.queryByRole('button', confirm)).toBeNull();
      expect(selected.queryByText(/از انبار ثبت شد/)).toBeNull();
      fireEvent.click(again);
      expect(await selected.findByText('خروج ۲۰ واحد از انبار ثبت شد.')).toBeVisible();
      const original = write.mock.calls[1]![0];
      expect(write.mock.calls[2]![0]).toMatchObject({
        path: `${path}/issue`,
        idempotencyKey: original.idempotencyKey,
        replayDeadline: original.replayDeadline,
        body: original.body,
      });
    });

    it('ignores a queued retry when the first retry receives a server delay', async () => {
      const { row } = await receipt();
      expectedWrites = 3;
      write
        .mockResolvedValueOnce({ data: null, correlationId: 'lost' })
        .mockRejectedValueOnce(
          new GatewayRequestError(409, 'busy', { code: 'CONFLICT', message: 'private' }, 30),
        );
      fireEvent.click(row.getByRole('button', review));
      fireEvent.click(await row.findByRole('button', confirm));
      const again = await row.findByRole('button', retry);
      await act(async () => {
        fireEvent.click(again);
        fireEvent.click(again);
      });
      expect(row.getByRole('button', { name: 'در حال بررسی خروج…' })).toBeDisabled();
      expect(row.queryByText(/private/)).toBeNull();
      expect(write.mock.calls[2]![0].idempotencyKey).toBe(write.mock.calls[1]![0].idempotencyKey);
    });

    it.each([
      ['a gateway timeout', new GatewayRequestError(504, 'lost')],
      ['an interrupted response', new Error('Connection lost')],
    ] as const)(
      'recovers the original issue receipt after %s with one stock movement',
      async (_, loss) => {
        const { selected, row, session } = await receipt();
        const movements = new Map<string, typeof consumed>();
        const issueOnce = async ({ idempotencyKey }: Parameters<typeof callGatewayWrite>[0]) => {
          if (!idempotencyKey) throw new Error('Missing issue key');
          const stored = movements.get(idempotencyKey);
          if (stored) return { data: stored, correlationId: 'replayed' };
          movements.set(idempotencyKey, consumed);
          readHold(consumed);
          throw loss;
        };
        expectedWrites = 3;
        write.mockImplementationOnce(issueOnce).mockImplementationOnce(issueOnce);
        fireEvent.click(row.getByRole('button', review));
        fireEvent.click(await row.findByRole('button', confirm));
        const again = await row.findByRole('button', retry);
        expect(row.getByText(/نتیجهٔ خروج مشخص نیست/)).toBeVisible();
        expect(selected.queryByText(/از انبار ثبت شد/)).toBeNull();
        expect(row.queryByRole('button', confirm)).toBeNull();
        expect(write).toHaveBeenCalledTimes(2);
        gateway.mockClear();
        act(() => {
          fireEvent.click(again);
          fireEvent.click(again);
        });
        expect(await selected.findByText('خروج ۲۰ واحد از انبار ثبت شد.')).toBeVisible();
        expect(selected.queryByRole('group', { name: `خروج رزرو ${held.id}` })).toBeNull();
        expect(selected.queryByRole('button', retry)).toBeNull();
        expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([orderPath, originPath, path]);
        expect(movements.size).toBe(1);
        const original = write.mock.calls[1]![0];
        expect(original).toMatchObject({
          path: `${path}/issue`,
          method: 'POST',
          body: { expectedVersion: held.version },
          idempotencyKey: expect.any(String),
          replayDeadline: expect.any(Number),
        });
        expect(credentialHeaders(original.credential)).toEqual({
          authorization: `Bearer ${session.accessToken}`,
          'x-organization-id': SUPPLIER,
        });
        expect(write.mock.calls[2]![0]).toEqual(original);
      },
    );

    it.each([
      ['a stale version', { ...consumed, version: consumed.version + 1 }],
      ['a different reservation', { ...consumed, id: first.id }],
      ['a changed creation time', { ...consumed, createdAt: '2021-02-01T00:00:00.000Z' }],
      ['a changed expiry', { ...consumed, expiresAt: '2099-12-31T00:00:00.000Z' }],
      ['a changed quantity', { ...consumed, quantity: first.quantity }],
      ['another tenant', { ...consumed, organizationId: STRANGER, holderOrganizationId: STRANGER }],
      ['another holder', { ...consumed, holderOrganizationId: STRANGER }],
      ['another order', { ...consumed, orderReference: 'ORD_01J0000000000000000000000B' }],
      ['another warehouse', { ...consumed, warehouseId: otherWarehouse }],
      ['another item', { ...consumed, stockItemId: first.stockItemId }],
      ['a released hold', { ...consumed, status: 'RELEASED' }],
    ] as const)(
      'does not reissue or claim success when a lost reply is followed by %s',
      async (_, changed) => {
        const { row } = await receipt();
        expectedWrites = 2;
        write.mockResolvedValueOnce({ data: null, correlationId: 'lost' });
        fireEvent.click(row.getByRole('button', review));
        fireEvent.click(await row.findByRole('button', confirm));
        const again = await row.findByRole('button', retry);
        readHold(changed);
        fireEvent.click(again);
        expect(await row.findByText(/پیگیری از این فرم دیگر ممکن نیست/)).toBeVisible();
        expect(row.queryByRole('button')).toBeNull();
        expect(row.queryByText(/از انبار ثبت شد/)).toBeNull();
      },
    );

    it('does not claim a consumed hold on a conflicting receipt or a refused replay', async () => {
      const { row } = await receipt();
      expectedWrites = 4;
      write
        .mockResolvedValueOnce({ data: null, correlationId: 'lost' })
        .mockResolvedValueOnce({
          data: { ...consumed, endedAt: '2026-10-10T00:00:00.000Z' },
          correlationId: 'conflict',
        })
        .mockRejectedValueOnce(
          new GatewayRequestError(409, 'closed', {
            code: 'REPLAY_WINDOW_CLOSED',
            message: 'private',
          }),
        );
      fireEvent.click(row.getByRole('button', review));
      fireEvent.click(await row.findByRole('button', confirm));
      const again = await row.findByRole('button', retry);
      readHold(consumed);
      await act(async () => {
        fireEvent.click(again);
      });
      expect(row.queryByText(/از انبار ثبت شد/)).toBeNull();
      fireEvent.click(row.getByRole('button', retry));
      expect(await row.findByText(/پیگیری از این فرم دیگر ممکن نیست/)).toBeVisible();
      expect(row.queryByRole('button')).toBeNull();
      expect(row.queryByText(/از انبار ثبت شد|private/)).toBeNull();
      const original = write.mock.calls[1]![0];
      expect(write.mock.calls[2]![0]).toEqual(original);
      expect(write.mock.calls[3]![0]).toEqual(original);
    });

    async function signedActions() {
      const { session, fields } = await ready();
      expectedWrites = 1;
      write.mockResolvedValueOnce(accepted());
      const result = await submitShipmentReservation(fields, 'selectable');
      if (result.kind !== 'RECEIPT' || !result.reservations[1]?.select)
        throw new Error('Missing receipt selection');
      const selection = new FormData();
      selection.set('csrf', session.csrfToken);
      selection.set('replay', result.reservations[1].select);
      readHold(held);
      const action = await reviewShipmentReservation(selection);
      if (action.kind !== 'READY') throw new Error('Missing issue action');
      const confirmation = new FormData();
      confirmation.set('csrf', session.csrfToken);
      confirmation.set('replay', action.replay);
      gateway.mockClear();
      return { session, selection, confirmation };
    }

    it.each([
      ['consumed', consumed],
      ['released', { ...consumed, status: 'RELEASED' }],
      ['another tenant', { ...held, organizationId: STRANGER, holderOrganizationId: STRANGER }],
      ['another holder', { ...held, holderOrganizationId: STRANGER }],
      ['another order', { ...held, orderReference: 'ORD_01J0000000000000000000000B' }],
      ['unlinked', { ...held, orderReference: null }],
      ['another warehouse', { ...held, warehouseId: otherWarehouse }],
      ['another reservation', { ...held, id: first.id }],
      ['another stock item', { ...held, stockItemId: first.stockItemId }],
      ['changed quantity', { ...held, quantity: first.quantity }],
      ['changed version', { ...held, version: 2 }],
      ['changed creation', { ...held, createdAt: '2021-02-01T00:00:00.000Z' }],
      ['changed expiry', { ...held, expiresAt: '2099-12-31T00:00:00.000Z' }],
    ] as const)('rejects %s at review and confirmation', async (_, changed) => {
      const { selection, confirmation } = await signedActions();
      readHold(changed);
      expect(await reviewShipmentReservation(selection)).toMatchObject({ kind: 'REFUSED' });
      expect(await issueShipmentReservation(confirmation)).toMatchObject({ kind: 'REFUSED' });
    });

    it.each(['issue', 'retry'] as const)(
      'requires the original eligible order and warehouse before reading the hold again on %s',
      async (step) => {
        const { confirmation } = await signedActions();
        gateway.mockResolvedValueOnce({
          data: { ...supplier.current, availableActions: [] },
          correlationId: 'changed',
        });
        expect(await issueShipmentReservation(confirmation, step)).toMatchObject({
          kind: 'REFUSED',
        });
        expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([orderPath]);
        gateway.mockClear();
        gateway
          .mockResolvedValueOnce({ data: supplier.current, correlationId: 'order' })
          .mockResolvedValueOnce({
            data: { ...origin, organizationId: STRANGER },
            correlationId: 'other',
          });
        expect(await issueShipmentReservation(confirmation, step)).toMatchObject({
          kind: 'REFUSED',
        });
        expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([orderPath, originPath]);
      },
    );

    it('rejects an expired selection and confirmation before any new reads', async () => {
      const { selection, confirmation } = await signedActions();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 24 * 60 * 60 * 1000);
      try {
        expect(await reviewShipmentReservation(selection)).toMatchObject({ kind: 'REFUSED' });
        expect(await issueShipmentReservation(confirmation)).toMatchObject({ kind: 'REFUSED' });
        expect(await issueShipmentReservation(confirmation, 'retry')).toMatchObject({
          kind: 'REFUSED',
        });
        expect(gateway).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });

    it('rejects switched purposes, added inputs, bad CSRF and lost authority before reads', async () => {
      const { selection, confirmation, session } = await signedActions();
      expect(await issueShipmentReservation(selection)).toMatchObject({ kind: 'REFUSED' });
      expect(await issueShipmentReservation(selection, 'retry')).toMatchObject({ kind: 'REFUSED' });
      expect(await reviewShipmentReservation(confirmation)).toMatchObject({ kind: 'REFUSED' });
      for (const [action, fields] of [
        [reviewShipmentReservation, selection],
        [issueShipmentReservation, confirmation],
        [(form: FormData) => issueShipmentReservation(form, 'retry'), confirmation],
      ] as const) {
        for (const name of ['csrf', 'replay']) {
          const value = String(fields.get(name));
          fields.set(name, value + 'x');
          expect(await action(fields)).toMatchObject({ kind: 'REFUSED' });
          fields.set(name, value);
          fields.append(name, value);
          expect(await action(fields)).toMatchObject({ kind: 'REFUSED' });
          fields.set(name, value);
        }
        fields.set('id', first.id);
        expect(await action(fields)).toMatchObject({ kind: 'REFUSED' });
        fields.delete('id');
        for (const next of [
          null,
          { ...session, subject: 'USR_ANOTHER' },
          { ...session, accessToken: actingAccessToken(SUPPLIER, ['SUPPLIER']) },
          {
            ...session,
            organizationId: STRANGER,
            accessToken: actingAccessToken(STRANGER, supplier.roles),
          },
        ]) {
          jest.mocked(currentSession).mockResolvedValueOnce(next);
          expect(await action(fields)).toMatchObject({ kind: 'REFUSED' });
        }
      }
      expect(gateway).not.toHaveBeenCalled();
    });
  });

  it('sends one complete order-linked request and retries a lost reply with the very same key', async () => {
    const { selected, form, session } = await ready();
    expectedWrites = 2;
    write
      .mockResolvedValueOnce({ data: null, correlationId: 'lost' })
      .mockResolvedValueOnce(accepted());
    fireEvent.submit(form);
    const retry = await selected.findByRole('button', retryName);
    expect(selected.getByText(/نتیجهٔ رزرو مشخص نیست/)).toBeVisible();
    expect(write).toHaveBeenCalledTimes(1);
    fireEvent.click(retry);
    expect(await selected.findByText('رسید ثبت رزرو اقلام سفارش')).toBeVisible();
    expect(selected.queryByRole('form', formName)).toBeNull();
    for (const { id } of accepted().data.reservations) expect(selected.getByText(id)).toBeVisible();
    const paths = [
      orderPath,
      originPath,
      ...[productA, productB].map(
        (id) => `/v1/stock?limit=20&warehouseId=${origin.id}&productId=${id}`,
      ),
    ];
    expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([
      ...paths,
      ...lines.map(({ stockItemId }) => activePath(stockItemId)),
      ...paths,
    ]);
    const first = write.mock.calls[0]?.[0];
    expect(first?.idempotencyKey).toEqual(expect.any(String));
    expect(first?.replayDeadline).toEqual(expect.any(Number));
    for (const [request] of write.mock.calls) {
      expect(request).toMatchObject({
        path: '/v1/stock/reservations',
        method: 'POST',
        idempotencyKey: first?.idempotencyKey,
        replayDeadline: first?.replayDeadline,
      });
      expect(request.body).toEqual({
        holderOrganizationId: SUPPLIER,
        orderReference: ORDER_ID,
        requireUnreservedOrder: true,
        lines,
      });
      expect(credentialHeaders(request.credential)).toEqual({
        authorization: `Bearer ${session.accessToken}`,
        'x-organization-id': SUPPLIER,
      });
    }
  });

  async function drawPreparation(link: HTMLAnchorElement): Promise<ReactNode> {
    const params = Object.fromEntries(new URL(link.href).searchParams);
    const result = await InventoryPage({
      searchParams: Promise.resolve({ ...params, warehouse: origin.id }),
    });
    return (result.props as { children: ReactNode }).children;
  }

  it('requires one active full-order hold when two tabs confirm before either sees the receipt', async () => {
    const { link } = await startPreparation((id) => page([balance(id, 10)]), oneItem);
    const tab = async () => {
      const view = within(render(<>{await drawPreparation(link)}</>).container);
      return new FormData(view.getByRole<HTMLFormElement>('form', formName));
    };
    const first = await tab();
    const second = await tab();
    const requestLines = [{ stockItemId: balance(productA, 10).id, quantity }];
    expectedWrites = 2;
    write.mockResolvedValueOnce(accepted(requestLines)).mockRejectedValueOnce(
      new GatewayRequestError(409, 'held', {
        code: 'INVALID_STATE_TRANSITION',
        message: 'private',
        details: [{ path: 'reservation', code: 'ORDER_ALREADY_RESERVED', message: 'private' }],
      }),
    );
    const replies = await Promise.all([
      submitShipmentReservation(first),
      submitShipmentReservation(second),
    ]);
    for (const [request] of write.mock.calls) {
      expect(request.body).toEqual({
        holderOrganizationId: SUPPLIER,
        orderReference: ORDER_ID,
        requireUnreservedOrder: true,
        lines: requestLines,
      });
    }
    expect(replies.map((reply) => reply.kind).sort()).toEqual(['RECEIPT', 'REFUSED']);
    expect(replies).toContainEqual({
      kind: 'REFUSED',
      message: 'برای دست‌کم یکی از اقلام این سفارش رزرو فعال وجود دارد.',
    });
    expect(mockCookies.size).toBe(0);
  });

  it('reopens the original five of ten across tabs and reloads while the receipt stays open', async () => {
    const receipts = new Map<string, ReturnType<typeof accepted>>();
    const requestLines = [{ stockItemId: balance(productA, 10).id, quantity }];
    let reserved = 0;
    const { link } = await startPreparation(
      (id) => page([balance(id, 10 - reserved, reserved)]),
      oneItem,
      undefined,
      () => page([...receipts.values()].flatMap(({ data }) => data.reservations)),
    );
    const tab = async () => within(render(<>{await drawPreparation(link)}</>).container);
    const first = await tab();
    const stale = await tab();
    const fields = new FormData(await stale.findByRole<HTMLFormElement>('form', formName));
    expectedWrites = 1;
    write.mockImplementation(async ({ idempotencyKey }) => {
      if (!idempotencyKey) throw new Error('Missing reservation key');
      const cached = receipts.get(idempotencyKey);
      if (cached) return cached;
      const receipt = accepted(requestLines);
      reserved += quantity;
      receipts.set(idempotencyKey, receipt);
      return receipt;
    });
    fireEvent.submit(await first.findByRole('form', formName));
    expect(await first.findByText('رسید ثبت رزرو اقلام سفارش')).toBeVisible();
    expect(await submitShipmentReservation(fields)).toMatchObject({ kind: 'REFUSED' });
    for (const reload of [false, true]) {
      if (reload) window.sessionStorage.clear();
      const reopened = await tab();
      expect(reopened.queryByRole('form', formName)).toBeNull();
      expect(reopened.queryByText('رسید ثبت رزرو اقلام سفارش')).toBeNull();
      expect(reopened.getByText(accepted(requestLines).data.reservations[0]!.id)).toBeVisible();
      expect(reopened.getByRole('button', { name: 'بررسی رزرو برای خروج' })).toBeVisible();
    }
    expect(receipts.size).toBe(1);
    expect(reserved).toBe(quantity);
  });

  it('can read a fully reserved order without browser storage or any free stock', async () => {
    const held = accepted([{ stockItemId: balance(productA, 0).id, quantity }]);
    const get = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    try {
      const { selected } = await preview(
        (id) => page([balance(id, 0, quantity)]),
        oneItem,
        undefined,
        () => page(held.data.reservations),
      );
      expect(selected.getByText('رزرو فعال اقلام سفارش')).toBeVisible();
      expect(selected.queryByRole('form', formName)).toBeNull();
      expect(write).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
  });

  it.each(['active', 'inconsistent', 'unavailable'])(
    'rechecks %s holds at confirmation despite unchanged stock',
    async (status) => {
      const held = accepted([{ stockItemId: balance(productA, 10).id, quantity }]);
      let visible = false;
      const { selected } = await preview(
        (id) => page([balance(id, 10, status === 'inconsistent' ? 0 : quantity)]),
        oneItem,
        undefined,
        () => {
          if (visible && status === 'unavailable') throw new GatewayRequestError(503, 'outage');
          return page(visible ? held.data.reservations : []);
        },
      );
      const fields = new FormData(selected.getByRole<HTMLFormElement>('form', formName));
      visible = true;
      expect(await submitShipmentReservation(fields)).toMatchObject({ kind: 'REFUSED' });
      expect(write).not.toHaveBeenCalled();
    },
  );

  it.each([
    { units: 10, reload: false, loss: null },
    { units: 10, reload: true, loss: new GatewayRequestError(504, 'lost') },
    { units: 5, reload: true, loss: new Error('Connection lost') },
  ])(
    'recovers one receipt for a committed hold of 5 out of $units after losing the reply (reload: $reload)',
    async ({ units, reload, loss }) => {
      let reserved = 0;
      const stock = (id: string): object =>
        page([
          {
            ...balance(id, units - reserved, reserved),
            updatedAt: reserved ? '2026-12-01T10:00:00.000Z' : order.createdAt,
          },
        ]);
      const { link } = await startPreparation(stock, oneItem);
      let view = render(<>{await drawPreparation(link)}</>);
      const form = await within(view.container).findByRole('form', formName);
      const receipts = new Map<string, ReturnType<typeof accepted>>();
      const requestLines = [{ stockItemId: balance(productA, units).id, quantity }];
      expectedWrites = 2;
      const commit = async ({ idempotencyKey }: GatewayCall) => {
        if (!idempotencyKey) throw new Error('Missing reservation key');
        const receipt = receipts.get(idempotencyKey);
        if (receipt) return receipt;
        reserved += quantity;
        receipts.set(idempotencyKey, accepted(requestLines));
        if (loss) throw loss;
        return { data: null, correlationId: 'lost' };
      };
      write.mockImplementationOnce(commit).mockImplementationOnce(commit);
      fireEvent.submit(form);
      expect(await within(view.container).findByRole('button', retryName)).toBeVisible();
      expect(mockSetCookie).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.objectContaining({
          httpOnly: true,
          secure: true,
          sameSite: 'strict',
          path: '/inventory',
        }),
      );
      const marker = mockSetCookie.mock.calls[0]![0];
      expect(window.sessionStorage.getItem(marker)).toBe('1');
      if (reload) {
        view.unmount();
        view = render(<>{await drawPreparation(link)}</>);
      }
      const selected = within(view.container);
      const retry = await selected.findByRole('button', retryName);
      expect(selected.queryByRole('form', formName)).toBeNull();
      expect(write).toHaveBeenCalledTimes(1);
      fireEvent.click(retry);
      expect(await selected.findByText('رسید ثبت رزرو اقلام سفارش')).toBeVisible();
      expect(selected.getAllByText('SRV_01J0000000000000000000000A')).toHaveLength(1);
      expect(receipts.size).toBe(1);
      expect(reserved).toBe(quantity);
      const first = write.mock.calls[0]![0];
      expect(first.body).toEqual({
        holderOrganizationId: SUPPLIER,
        orderReference: ORDER_ID,
        requireUnreservedOrder: true,
        lines: requestLines,
      });
      expect(write.mock.calls[1]![0]).toMatchObject({
        body: first.body,
        idempotencyKey: first.idempotencyKey,
        replayDeadline: first.replayDeadline,
      });
      expect(mockCookies.size).toBe(0);
      expect(window.sessionStorage.getItem(marker)).toBeNull();
    },
  );

  it('prevents a fresh send after reload even when the response carrying the proof is lost', async () => {
    let reserved = 0;
    const { link, session } = await startPreparation(
      (id) => page([balance(id, 10 - reserved, reserved)]),
      oneItem,
    );
    const view = render(<>{await drawPreparation(link)}</>);
    const form = await within(view.container).findByRole('form', formName);
    expectedWrites = 1;
    let markerAtWrite: string | null = null;
    write.mockImplementationOnce(async () => {
      markerAtWrite = window.sessionStorage.key(0);
      reserved = quantity;
      return { data: null, correlationId: 'lost' };
    });
    fireEvent.submit(form);
    expect(await within(view.container).findByRole('button', retryName)).toBeVisible();
    expect(markerAtWrite).toBe(mockSetCookie.mock.calls[0]![0]);
    expect(markerAtWrite).not.toContain(ORDER_ID);
    expect(markerAtWrite).not.toContain(session.csrfToken);
    view.unmount();
    mockCookies.clear();
    const selected = within(render(<>{await drawPreparation(link)}</>).container);
    expect(await selected.findByText(/پیگیری از این فرم دیگر ممکن نیست/)).toBeVisible();
    expect(selected.getByRole('link', { name: 'بررسی رزروهای انبار' })).toBeVisible();
    expect(selected.queryByRole('form', formName)).toBeNull();
    expect(selected.queryByRole('button', retryName)).toBeNull();
    expect(selected.queryByText(/رسید ثبت رزرو/)).toBeNull();
  });

  it('does not send a new reservation when the tab cannot remember it', async () => {
    const { selected, form } = await ready();
    const set = jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    try {
      fireEvent.submit(form);
      expect(await selected.findByText(/درخواست رزرو ارسال نشد/)).toBeVisible();
      expect(selected.queryByRole('button', retryName)).toBeNull();
    } finally {
      set.mockRestore();
    }
  });

  it('rejects a stale first send even if the change looks exactly like its own hold', async () => {
    let reserved = 0;
    const { fields } = await ready((id) => page([balance(id, 10 - reserved, reserved)]), oneItem);
    reserved = quantity;
    expect(await submitShipmentReservation(fields)).toMatchObject({ kind: 'REFUSED' });
    expect(mockCookies.size).toBe(0);
  });

  it('only accepts the attempted submission, with its intact proof and original authority', async () => {
    let reserved = 0;
    const { link, session } = await startPreparation(
      (id) => page([balance(id, 10 - reserved, reserved)]),
      oneItem,
    );
    const tab = async (): Promise<FormData> => {
      const selected = within(render(<>{await drawPreparation(link)}</>).container);
      return new FormData(await selected.findByRole<HTMLFormElement>('form', formName));
    };
    const original = await tab();
    const other = await tab();
    expect(original.get('replay')).not.toBe(other.get('replay'));
    expectedWrites = 1;
    write.mockResolvedValueOnce({ data: null, correlationId: 'lost' });
    expect(await submitShipmentReservation(original)).toMatchObject({ kind: 'UNCONFIRMED' });
    // The second tab's preview is still current, but it would use another key.
    expect(await submitShipmentReservation(other)).toMatchObject({ kind: 'REFUSED' });
    reserved = quantity;
    expect(await submitShipmentReservation(other)).toMatchObject({ kind: 'REFUSED' });
    const [key, proof] = [...mockCookies][0]!;
    mockCookies.set(key, proof + 'x');
    expect(await submitShipmentReservation(original)).toMatchObject({ kind: 'REFUSED' });
    mockCookies.set(key, proof);
    gateway.mockClear();
    for (const next of [
      { ...session, csrfToken: 'changed-login' },
      { ...session, accessToken: actingAccessToken(SUPPLIER, ['SUPPLIER']) },
      {
        ...session,
        organizationId: STRANGER,
        accessToken: actingAccessToken(STRANGER, supplier.roles),
      },
    ]) {
      jest.mocked(currentSession).mockResolvedValueOnce(next);
      expect(await submitShipmentReservation(original)).toMatchObject({ kind: 'REFUSED' });
    }
    expect(gateway).not.toHaveBeenCalled();
    expect(mockCookies.get(key)).toBe(proof);
  });

  it('honours Retry-After and never extends the original deadline on uncertainty', async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const { fields } = await ready();
      const busy = new GatewayRequestError(409, 'busy', { code: 'CONFLICT', message: 'busy' }, 5);
      expectedWrites = 2;
      write
        .mockRejectedValueOnce(busy)
        .mockResolvedValueOnce({ data: null, correlationId: 'lost' });
      expect(await submitShipmentReservation(fields)).toEqual({
        kind: 'UNCONFIRMED',
        retryAfterSeconds: 5,
      });
      clock.mockReturnValue(now + 1000);
      expect(await submitShipmentReservation(fields)).toEqual({
        kind: 'UNCONFIRMED',
        retryAfterSeconds: 4,
      });
      expect(write).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 5000);
      expect(await submitShipmentReservation(fields)).toEqual({ kind: 'UNCONFIRMED' });
      const deadline = write.mock.calls[0]![0].replayDeadline!;
      expect(write.mock.calls[1]![0].replayDeadline).toBe(deadline);
      clock.mockReturnValue(deadline + 1);
      expect(await submitShipmentReservation(fields)).toMatchObject({ kind: 'REFUSED' });
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps a pending retry across refreshed stamps, then drops it on a new supplier login', async () => {
    const { link, session } = await startPreparation((id) => page([available(id)]));
    const view = render(<>{await drawPreparation(link)}</>);
    const selected = within(view.container);
    const form = await selected.findByRole('form', formName);
    expect(selected.getByText(/همان اقلام را دوباره رزرو کند/)).toBeVisible();
    const review = selected.getByRole<HTMLAnchorElement>('link', { name: 'بررسی رزروهای انبار' });
    expect(new URL(review.href).searchParams.get('warehouse')).toBe(origin.id);
    expectedWrites = 1;
    write.mockResolvedValueOnce({ data: null, correlationId: 'lost' });
    fireEvent.submit(form);
    expect(await selected.findByRole('button', retryName)).toBeVisible();
    view.rerender(<>{await drawPreparation(link)}</>);
    expect(selected.getByRole('button', retryName)).toBeVisible();
    expect(selected.queryByRole('form', formName)).toBeNull();
    jest.mocked(currentSession).mockResolvedValue({ ...session, csrfToken: 'new-login' });
    view.rerender(<>{await drawPreparation(link)}</>);
    const fresh = await selected.findByRole<HTMLFormElement>('form', formName);
    expect(new FormData(fresh).get('csrf')).toBe('new-login');
    expect(selected.queryByRole('button', retryName)).toBeNull();
  });

  it('keeps duplicates bound to the same submission without embedding prices or buyer data', async () => {
    const { fields } = await ready();
    const [payload] = String(fields.get('replay')).split('.');
    const stamp = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
    expect(Object.keys(stamp).sort()).toEqual([
      'exp',
      'orderId',
      'orderTag',
      'stockTag',
      'submission',
      'warehouseId',
    ]);
    expectedWrites = 2;
    write.mockResolvedValueOnce(accepted()).mockResolvedValueOnce(accepted());
    const [first, duplicate] = await Promise.all([
      submitShipmentReservation(fields),
      submitShipmentReservation(fields),
    ]);
    expect(first.kind).toBe('RECEIPT');
    expect(duplicate).toEqual(first);
    const original = write.mock.calls[0]![0];
    expect(write.mock.calls[1]![0]).toMatchObject({
      path: '/v1/stock/reservations',
      idempotencyKey: original.idempotencyKey,
      replayDeadline: original.replayDeadline,
      body: original.body,
    });
  });

  it('does not turn a queued submit into a retry during the server delay', async () => {
    const { selected, form } = await ready();
    expectedWrites = 1;
    write.mockRejectedValueOnce(
      new GatewayRequestError(409, 'busy', { code: 'CONFLICT', message: 'private' }, 30),
    );
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(await selected.findByText(/نتیجهٔ رزرو مشخص نیست/)).toBeVisible();
    expect(selected.getByRole('button', { name: 'در حال بررسی رزرو…' })).toBeDisabled();
    expect(selected.queryByText(/private/)).toBeNull();
    expect(selected.queryByRole('form', formName)).toBeNull();
  });

  it('also honors the server delay on a double-clicked reservation retry', async () => {
    const { selected, form } = await ready();
    expectedWrites = 2;
    write
      .mockResolvedValueOnce({ data: null, correlationId: 'lost' })
      .mockRejectedValueOnce(
        new GatewayRequestError(409, 'busy', { code: 'CONFLICT', message: 'private' }, 30),
      );
    fireEvent.submit(form);
    const retry = await selected.findByRole('button', retryName);
    await act(async () => {
      fireEvent.click(retry);
      fireEvent.click(retry);
    });
    expect(selected.getByRole('button', { name: 'در حال بررسی رزرو…' })).toBeDisabled();
    expect(write.mock.calls[1]![0].idempotencyKey).toBe(write.mock.calls[0]![0].idempotencyKey);
  });

  it('keeps the original outcome uncertain when balances change after a lost reply', async () => {
    let changed = false;
    const { selected, form } = await ready((id) => page([available(id, changed ? 0 : 30)]));
    expectedWrites = 1;
    write.mockResolvedValueOnce({ data: null, correlationId: 'lost' });
    fireEvent.submit(form);
    const retry = await selected.findByRole('button', retryName);
    changed = true;
    fireEvent.click(retry);
    expect(await selected.findByText(/پیگیری از این فرم دیگر ممکن نیست/)).toBeVisible();
    expect(selected.queryByRole('button', retryName)).toBeNull();
    expect(selected.queryByText(/امکان رزرو نیست|رسید ثبت رزرو/)).toBeNull();
    const review = selected.getByRole<HTMLAnchorElement>('link', { name: 'بررسی رزروهای انبار' });
    expect(new URL(review.href).searchParams.get('warehouse')).toBe(origin.id);
  });

  it('rechecks the original deadline even if it expires during the final stock read', async () => {
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      let slow = false;
      const { fields } = await ready((id) => {
        if (slow && id === productB) clock.mockReturnValue(now + 24 * 60 * 60 * 1000);
        return page([available(id)]);
      });
      slow = true;
      expect(await submitShipmentReservation(fields)).toMatchObject({ kind: 'REFUSED' });
      expect(gateway.mock.calls.filter(([r]) => r.path.startsWith('/v1/stock?'))).toHaveLength(2);
      gateway.mockClear();
      expect(await submitShipmentReservation(fields)).toMatchObject({ kind: 'REFUSED' });
      expect(gateway).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('reports a last-moment shortage from inventory without retrying individual lines', async () => {
    const { selected, form } = await ready();
    expectedWrites = 1;
    write.mockRejectedValueOnce(
      new GatewayRequestError(422, 'short', {
        code: 'BUSINESS_RULE_VIOLATION',
        message: 'private',
        details: [{ path: 'lines', code: 'INSUFFICIENT_AVAILABLE_STOCK', message: 'private' }],
      }),
    );
    fireEvent.submit(form);
    expect(await selected.findByText(/موجودی آزاد برای رزرو همهٔ اقلام کافی نیست/)).toBeVisible();
    expect(selected.queryByText(/private|رسید ثبت رزرو/)).toBeNull();
    expect(write.mock.calls[0]?.[0].body).toMatchObject({ lines });
  });

  it('reserves repeated offers for one product once, using the full confirmed quantity', async () => {
    const { fields } = await ready(undefined, {
      ...supplier.current,
      lines: supplier.current.lines.map((line) => ({ ...line, productId: productA })),
    });
    const combined = [{ stockItemId: available(productA).id, quantity: 30 }];
    expectedWrites = 1;
    write.mockResolvedValueOnce(accepted(combined));
    expect(await submitShipmentReservation(fields)).toEqual({
      kind: 'RECEIPT',
      reservations: [{ ...combined[0], id: 'SRV_01J0000000000000000000000A' }],
    });
    expect(write.mock.calls[0]?.[0].body).toEqual({
      holderOrganizationId: SUPPLIER,
      orderReference: ORDER_ID,
      requireUnreservedOrder: true,
      lines: combined,
    });
    expect(gateway.mock.calls.filter(([r]) => r.path.startsWith('/v1/stock?'))).toHaveLength(1);
  });

  it.each([
    ['short', page([available(productB, 19)])],
    ['absent', page([])],
    ['incomplete', page([available(productB)], 'more')],
    ['duplicate stock identifier', page([balance(productB, 30)])],
    [
      'replaced stock identifier',
      page([{ ...available(productB), id: 'SKI_01J0000000000000000000000C' }]),
    ],
    ['inconsistent', page([{ ...available(productB), reservedQuantity: 0 }])],
    ['wrong warehouse', page([{ ...available(productB), warehouseId: otherWarehouse }])],
    ['foreign owner', page([{ ...available(productB), organizationId: STRANGER }])],
    ['changed surplus', page([available(productB, 31)])],
  ] as const)(
    'refuses the whole request when the last balance is %s at submit',
    async (_, next) => {
      let changed = false;
      const { fields } = await ready((id) =>
        changed && id === productB ? next : page([available(id)]),
      );
      changed = true;
      expect(await submitShipmentReservation(fields)).toMatchObject({ kind: 'REFUSED' });
      expect(gateway.mock.calls.filter(([r]) => r.path.startsWith('/v1/stock?'))).toHaveLength(2);
    },
  );

  it('offers no reservation for a shortage at selection', async () => {
    const { selected } = await preview((id) => page([available(id, 19)]));
    expect(selected.getByText('کسری ۱')).toBeVisible();
    expect(selected.queryByRole('form', formName)).toBeNull();
    expect(selected.getByRole('link', { name: 'بررسی رزروهای انبار' })).toBeVisible();
  });

  it('rechecks warehouse ownership before reading any stock', async () => {
    const { fields } = await ready();
    gateway
      .mockResolvedValueOnce({ data: supplier.current, correlationId: 'order' })
      .mockResolvedValueOnce({
        data: { ...origin, organizationId: STRANGER },
        correlationId: 'foreign',
      });
    expect(await submitShipmentReservation(fields)).toMatchObject({ kind: 'REFUSED' });
    expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([orderPath, originPath]);
  });

  it.each([
    { availableActions: [] },
    { supplierOrganizationId: STRANGER },
    { buyerOrganizationId: STRANGER },
    { lines: supplier.current.lines.map((line) => ({ ...line, productId: productA })) },
  ])('refuses before stock reads after an order change %j', async (changes) => {
    const { fields } = await ready();
    gateway.mockResolvedValueOnce({
      data: { ...supplier.current, ...changes },
      correlationId: 'changed',
    });
    expect(await submitShipmentReservation(fields)).toMatchObject({ kind: 'REFUSED' });
    expect(gateway.mock.calls.map(([r]) => r.path)).toEqual([orderPath]);
  });

  it('rejects altered, repeated or injected fields, a changed session, role or tenant before reading', async () => {
    const { fields, session } = await ready();
    const refuse = async (): Promise<void> => {
      expect(await submitShipmentReservation(fields)).toMatchObject({ kind: 'REFUSED' });
    };
    for (const name of ['csrf', 'replay']) {
      const original = String(fields.get(name));
      fields.set(name, original + 'x');
      await refuse();
      fields.delete(name);
      await refuse();
      fields.append(name, original);
      fields.append(name, original);
      await refuse();
      fields.set(name, original);
    }
    for (const name of [
      'quantity',
      'warehouseId',
      'orderReference',
      'holderOrganizationId',
      'stockItemId',
    ]) {
      fields.append(name, STRANGER);
      await refuse();
      fields.delete(name);
    }
    for (const next of [
      null,
      { ...session, subject: 'USR_ANOTHER' },
      { ...session, accessToken: actingAccessToken(SUPPLIER, ['SUPPLIER']) },
      {
        ...session,
        organizationId: STRANGER,
        accessToken: actingAccessToken(STRANGER, supplier.roles),
      },
    ]) {
      jest.mocked(currentSession).mockResolvedValueOnce(next);
      await refuse();
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    ['partial', accepted(lines.slice(0, 1))],
    ['wrong origin', accepted(lines, otherWarehouse)],
  ] as const)('withholds the receipt for a %s response', async (_, response) => {
    const { fields } = await ready();
    expectedWrites = 1;
    write.mockResolvedValueOnce(response);
    expect(await submitShipmentReservation(fields)).toEqual({ kind: 'UNCONFIRMED' });
  });
});
