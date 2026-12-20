import { render, screen } from '@testing-library/react';
import { isValidElement, type ReactNode } from 'react';

import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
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
import { OrderReturns } from './OrderReturns';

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
  economicTransactionId: 'TXN_PRIVATE',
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
const shipmentPath = (id: string): string => `/v1/return-shipments?returnRequestId=${id}&limit=50`;
const reversalPath = (id: string): string =>
  `/v1/settlements/${order.economicSettlementId}/returns/${id}`;

beforeEach(() => {
  jest.mocked(provincePageEnabled).mockReturnValue(true);
  evidence.clear();
  evidence.set(orderPath, order);
  for (const request of [first, second]) {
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
  organizationId = BUYER,
  roles = ['ORGANIZATION_ADMIN'],
}: {
  items?: ReturnRequest[];
  complete?: boolean;
  organizationId?: string;
  roles?: string[];
} = {}): Promise<void> {
  const token = accessToken(organizationId, roles);
  jest.mocked(currentSession).mockResolvedValue({
    subject: 'user-1',
    username: 'test',
    organizationId,
    accessToken: token,
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  });
  const panel = await OrderReturns({
    orderId: order.id,
    requests: { kind: 'OK', data: { items, complete } },
    offered: [],
    lines: [],
    notCompleted: false,
    csrfToken: 'csrf',
    binding: { person: 'test', owner: 'test', session: 'test', legacy: [] },
    sessionMaxAgeSeconds: 3600,
    pageHref: orderPath,
  });
  const { children } = panel.props as { children: ReactNode };
  const serialized = JSON.stringify(children, (_key, value: unknown): unknown =>
    isValidElement(value) ? value.props : value,
  );
  const { container } = render(panel);
  for (const contents of [serialized, container.innerHTML]) {
    expect(contents).not.toMatch(/STL_|TXN_|RSP_|private-reason|grossMinor|inspectionNote/);
  }
  for (const [{ credential, method }] of gateway.mock.calls) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${token}`,
      'x-organization-id': organizationId,
    });
  }
  expect(callGatewayWrite).not.toHaveBeenCalled();
}

function expectHidden(): void {
  expect(screen.queryByText(/مجموع اعتبار|ریال/)).not.toBeInTheDocument();
  expect(screen.getByRole('list', { name: 'درخواست‌های بازگشت این سفارش' })).toBeVisible();
}

it('shows verified 150 + 50 IRR once in the buyer wallet with the simulation notice', async () => {
  await visit({ items: [first, second, { ...first }, REQUESTED] });
  const summary = screen.getByText(/مجموع اعتبار/);
  expect(summary).toHaveAttribute('dir', 'rtl');
  expect(summary).toHaveTextContent('کیف پول خریدار ۲۰۰ ریال');
  expect(summary).toHaveTextContent('تسویه نمایشی است و هیچ انتقال بانکی واقعی انجام نشده است');
  expect(screen.getAllByRole('link')).toHaveLength(3);
  expect(gateway).toHaveBeenCalledTimes(5);
});

it.each(['UNLINKED', 'PENDING', 'REJECTED'])('excludes a verified %s outcome', async (status) => {
  evidence.set(reversalPath(second.id), { ...reversal(second, '50'), outcome: { status } });
  await visit();
  expect(screen.getByText(/مجموع اعتبار/)).toHaveTextContent('۱۵۰ ریال');
});

it('does not imply a wallet credit when none was applied', async () => {
  evidence.set(reversalPath(first.id), {
    ...reversal(first, '150'),
    outcome: { status: 'PENDING' },
  });
  await visit({ items: [first] });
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
});
