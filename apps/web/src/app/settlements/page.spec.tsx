import { render, screen } from '@testing-library/react';

import { formatMoney } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite } from '@/server/gateway';
import { moduleEnabled } from '@/server/province';
import { fetchReturn } from '@/server/returns';
import type { WebSession } from '@/server/session';
import { signPayload } from '@/server/signed-payload';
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

jest.mock('next/navigation', () => ({
  redirect: jest.fn(() => {
    throw new Error('NEXT_REDIRECT');
  }),
}));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({ callGateway: jest.fn(), callGatewayWrite: jest.fn() }));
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
const formName = 'پیگیری بازپرداخت کالا';

function respond(...rows: unknown[]): void {
  for (const data of rows)
    jest.mocked(callGateway).mockResolvedValueOnce({ data, correlationId: 'fixture' });
}

function page(
  query: Record<string, string | string[]> = {},
  id = settlement.id,
): Promise<React.JSX.Element> {
  return SettlementPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve(query) });
}

async function submittedForm(): Promise<Record<string, string>> {
  respond(settlement);
  const view = render(await page());
  const form = screen.getByRole<HTMLFormElement>('form', { name: formName });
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
  expect(callGateway).toHaveBeenCalledTimes(1);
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

it.each(['bare', 'submitted'])(
  'omits refund lookup on the %s settlement URL in a procurement + RFQ profile',
  async (url) => {
    const query = url === 'submitted' ? await submittedForm() : {};
    jest.mocked(signPayload).mockClear();
    await jest.mocked(moduleEnabled).withImplementation(
      (name) => name === 'procurement' || name === 'rfq',
      async () => {
        respond(settlement, AUTHORIZED);
        const view = render(await page(query));
        expect(screen.getByText(settlement.journalId)).toBeInTheDocument();
        expect(fetchReturn).not.toHaveBeenCalled();
        expect(signPayload).not.toHaveBeenCalled();
        expect(screen.queryByRole('form', { name: formName })).toBeNull();
        expect(view.container.querySelector('[name="lookup"]')).toBeNull();
        expect(jest.mocked(callGateway).mock.calls.map(([call]) => call.path)).toEqual([path]);
      },
    );
  },
);

it('refreshes pending evidence into a single simulated partial credit for the submitted return', async () => {
  const query = await submittedForm();
  respond(settlement, request, order, shipments, { ...reversal, outcome: { status: 'PENDING' } });
  const view = render(await page(query));
  expect(screen.getByText(/در انتظار تصمیم/)).toBeInTheDocument();
  expect(screen.queryByText(credit)).toBeNull();
  expect(screen.queryByText(/به کیف پول خریدار برگشت/)).toBeNull();
  view.unmount();

  respond(settlement, request, order, shipments, reversal);
  render(await page(query));
  expect(screen.getByText(credit)).toBeInTheDocument();
  expect(screen.getByText(/در این تسویهٔ نمایشی/)).toHaveTextContent(
    /هیچ انتقال بانکی واقعی انجام نشده است/,
  );
  const reads = [
    path,
    `/v1/returns/${RETURN_ID}`,
    `/v1/orders/${order.id}`,
    `/v1/return-shipments?returnRequestId=${RETURN_ID}&limit=50`,
    `${path}/returns/${RETURN_ID}`,
  ];
  expect(jest.mocked(callGateway).mock.calls.map(([call]) => call.path)).toEqual([
    ...reads,
    ...reads,
  ]);
});

it.each([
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
  respond(...rows);
  render(await page(query));
  expect(callGateway).toHaveBeenCalledTimes(rows.length);
  expect(screen.getByText(/وضعیت بازپرداخت برای این تسویه قابل تأیید نیست/)).toBeInTheDocument();
  expect(screen.queryByText(credit)).toBeNull();
  expect(screen.queryByText(/به کیف پول خریدار برگشت/)).toBeNull();
  expect(document.body).not.toHaveTextContent(STRANGER);
});

it.each([SUPPLIER, STRANGER])('offers no lookup to a non-payer (%s)', async (organization) => {
  jest.mocked(currentSession).mockResolvedValue(session(organization));
  respond(settlement);
  render(await page({ returnId: RETURN_ID }));
  expect(screen.queryByRole('form', { name: formName })).toBeNull();
  expect(callGateway).toHaveBeenCalledTimes(1);
});

it('ignores a previously valid form when the displayed settlement now names the caller as payee', async () => {
  const query = await submittedForm();
  respond({ ...settlement, payerOrganizationId: SUPPLIER, payeeOrganizationId: BUYER });
  render(await page(query));
  expect(screen.queryByRole('form', { name: formName })).toBeNull();
  expect(callGateway).toHaveBeenCalledTimes(1);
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
  expect(screen.queryByRole('form', { name: formName })).toBeNull();
  expect(callGateway).not.toHaveBeenCalled();
});

it.each([{ returnId: 'private-input' }, { returnId: [RETURN_ID, RETURN_ID] }])(
  'rejects malformed or repeated IDs',
  async (invalid) => {
    const query = await submittedForm();
    respond(settlement);
    const view = render(await page({ ...query, ...invalid }));
    expect(screen.getByText(/شناسهٔ درخواست بازگشت معتبر نیست/)).toBeInTheDocument();
    expect(view.container.innerHTML).not.toContain('private-input');
    expect(callGateway).toHaveBeenCalledTimes(1);
  },
);
