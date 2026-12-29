/** @jest-environment node */
import {
  accessToken,
  AUTHORIZED,
  BUYER,
  COMPLETED_ORDER,
  INSPECTED_SHIPMENT,
  LINE_A,
  STRANGER,
  SUPPLIER,
} from '@/test/return-fixtures';
import { callGateway, callGatewayWrite, GatewayRequestError } from './gateway';
import { readOrderFinance } from './order-finance';
import { pageContext } from './page-context';
import type { WebSession } from './session';
import { credentialHeaders } from './session-organization';

jest.mock('./gateway', () => ({
  ...jest.requireActual<typeof import('./gateway')>('./gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('./env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
  }),
}));

function session(organizationId: string = BUYER, roles = ['ORGANIZATION_ADMIN']): WebSession {
  return {
    subject: 'user-1',
    username: 'buyer',
    organizationId,
    accessToken: accessToken(organizationId, roles),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
}

const buyer = session();
const linked = {
  ...COMPLETED_ORDER,
  economicTransactionId: 'TXN_00000000000000000000000001',
  economicSettlementId: 'STL_00000000000000000000000001',
};
const settledAt = '2026-10-03T09:00:00.000Z';
const later = '2026-10-03T09:00:00.001Z';
const posting = {
  grossAmountMinor: linked.totalAmountMinor,
  commissionAmountMinor: '1000000',
  netAmountMinor: '145000000',
  currency: linked.currency,
  settledAt,
};
const transaction = {
  ...posting,
  id: linked.economicTransactionId,
  organizationId: BUYER,
  counterpartyOrganizationId: SUPPLIER,
  transactionType: 'MARKETPLACE_ORDER',
  businessLine: 'PARTS',
  sourceType: 'ORDER',
  sourceReference: linked.id,
  status: 'PARTIALLY_REVERSED',
  settlement: { id: linked.economicSettlementId, settledAt },
  occurredAt: linked.createdAt,
  createdAt: linked.createdAt,
  disputedAt: null,
  disputeReason: 'private-reason',
  disputeResolvedAt: null,
  disputeResolution: null,
  disputeId: null,
  resolvedDisputeId: null,
  failureReason: null,
};
const settlement = {
  ...posting,
  id: linked.economicSettlementId,
  transactionId: transaction.id,
  journalId: 'JRN-1',
  payerOrganizationId: BUYER,
  payeeOrganizationId: SUPPLIER,
  settledBy: 'private-actor',
};
const orderPath = `/v1/orders/${linked.id}`;
const transactionPath = `/v1/transactions/${transaction.id}`;
const settlementPath = `/v1/settlements/${settlement.id}`;
const gateway = jest.mocked(callGateway);

function reply(data: unknown): void {
  gateway.mockResolvedValueOnce({ data, correlationId: 'test-read' });
}

function paths(): string[] {
  return gateway.mock.calls.map(([request]) => request.path);
}

beforeEach(() => {
  gateway.mockReset();
  jest.mocked(callGatewayWrite).mockClear();
});

afterEach(() => {
  for (const [{ method, credential }] of gateway.mock.calls) {
    expect(method ?? 'GET').toBe('GET');
    expect(credentialHeaders(credential)).toEqual({
      authorization: `Bearer ${buyer.accessToken}`,
      'x-organization-id': BUYER,
    });
  }
  expect(callGatewayWrite).not.toHaveBeenCalled();
});

it.each([
  ['SETTLED', 'تسویه‌شده'],
  ['PARTIALLY_REVERSED', 'برگشت‌خورده جزئی'],
  ['REVERSED', 'برگشت‌خورده'],
])(
  'verifies the original posting for %s without disclosing the settlement',
  async (status, label) => {
    reply(linked);
    reply({ ...transaction, status });
    reply(settlement);
    const finance = await readOrderFinance(buyer, COMPLETED_ORDER);
    expect(finance).toStrictEqual({
      kind: 'VERIFIED',
      status,
      label,
      transactionHref: `/transactions/${transaction.id}?ctx=${pageContext(buyer)}`,
      readCoverage: expect.any(Function),
    });
    expect(paths()).toEqual([orderPath, transactionPath, settlementPath]);
  },
);

it.each([
  ['different settlement', { id: 'STL_00000000000000000000000002' }],
  ['different transaction', { transactionId: 'TXN_00000000000000000000000002' }],
  ['different payer', { payerOrganizationId: STRANGER }],
  ['different payee', { payeeOrganizationId: STRANGER }],
  ['swapped parties', { payerOrganizationId: SUPPLIER, payeeOrganizationId: BUYER }],
  ['different gross', { grossAmountMinor: '146000001', netAmountMinor: '145000001' }],
  ['different split', { commissionAmountMinor: '1000001', netAmountMinor: '144999999' }],
  ['invalid commission', { commissionAmountMinor: '1000001' }],
  ['invalid net', { netAmountMinor: '144999999' }],
  ['different currency', { currency: 'USD' }],
  ['different posting time', { settledAt: later }],
  ['missing journal', { journalId: null }],
] as const)('withholds the transaction and coverage for a %s', async (_, mismatch) => {
  reply(linked);
  reply(transaction);
  reply({ ...settlement, ...mismatch });
  await expect(readOrderFinance(buyer, COMPLETED_ORDER)).resolves.toEqual({ kind: 'UNVERIFIED' });
  expect(paths()).toEqual([orderPath, transactionPath, settlementPath]);
});

it.each([403, 404, 503])(
  'withholds the transaction and coverage on settlement HTTP %i',
  async (status) => {
    reply(linked);
    reply(transaction);
    gateway.mockRejectedValueOnce(new GatewayRequestError(status, 'private-reason'));
    await expect(readOrderFinance(buyer, COMPLETED_ORDER)).resolves.toEqual({ kind: 'UNVERIFIED' });
    expect(paths()).toEqual([orderPath, transactionPath, settlementPath]);
  },
);

it.each([
  { organizationId: STRANGER },
  { counterpartyOrganizationId: STRANGER },
  { sourceReference: 'another-order' },
  { settlement: { ...transaction.settlement, settledAt: later } },
])('does not follow a contradictory transaction reference (%#)', async (mismatch) => {
  reply(linked);
  reply({ ...transaction, ...mismatch });
  await expect(readOrderFinance(buyer, COMPLETED_ORDER)).resolves.toEqual({ kind: 'UNVERIFIED' });
  expect(paths()).toEqual([orderPath, transactionPath]);
});

it.each([session(SUPPLIER), session(STRANGER, ['SYSTEM_ADMIN']), session(BUYER, ['OPERATOR'])])(
  'denies non-buyers and unauthorized roles before reading any data (%#)',
  async (caller) => {
    await expect(readOrderFinance(caller, COMPLETED_ORDER)).resolves.toBeNull();
    expect(gateway).not.toHaveBeenCalled();
  },
);

it.each([
  [true, 'در وثیقه'],
  [false, 'وثیقه اثبات‌نشده'],
  [undefined, 'وثیقه اثبات‌نشده'],
] as const)(
  'preserves HELD proof (%s) without looking for a posting',
  async (heldProven, label) => {
    const pending = {
      ...COMPLETED_ORDER,
      status: 'AWAITING_RECEIPT_CONFIRMATION',
      completedAt: null,
      receiptConfirmedAt: null,
    };
    reply({ ...pending, economicTransactionId: transaction.id, economicSettlementId: null });
    reply({ ...transaction, status: 'HELD', settlement: null, settledAt: null, heldProven });
    const finance = await readOrderFinance(buyer, pending);
    expect(finance).toMatchObject({ kind: 'VERIFIED', status: 'HELD', label });
    if (finance?.kind !== 'VERIFIED') throw new Error('Expected the held transaction');
    await expect(finance.readCoverage({ items: [], complete: true })).resolves.toEqual({
      kind: 'UNVERIFIED',
    });
    expect(paths()).toEqual([orderPath, transactionPath]);
  },
);

it('requires separate return credit evidence after verifying the original posting', async () => {
  const resolvedAt = '2026-10-12T08:00:00.000Z';
  const request = {
    ...AUTHORIZED,
    status: 'RESOLVED',
    resolvedAt,
    returnShipmentId: INSPECTED_SHIPMENT.id,
  };
  const shipment = {
    ...INSPECTED_SHIPMENT,
    status: 'RESOLVED',
    resolvedAt,
    dispositions: [{ orderLineId: LINE_A, disposition: 'RESTOCK', quantity: 3 }],
  };
  reply(linked);
  reply(transaction);
  reply(settlement);
  const finance = await readOrderFinance(buyer, COMPLETED_ORDER);
  if (finance?.kind !== 'VERIFIED') throw new Error('Expected the verified posting');
  expect(paths()).toEqual([orderPath, transactionPath, settlementPath]);
  reply({ items: [shipment], nextCursor: null });
  reply({
    orderId: linked.id,
    returnRequestId: request.id,
    transactionId: transaction.id,
    settlementId: settlement.id,
    payerOrganizationId: BUYER,
    payeeOrganizationId: SUPPLIER,
    currency: linked.currency,
    simulated: true,
    grossAmountMinor: linked.totalAmountMinor,
    outcome: { status: 'APPLIED', grossMinor: '26700000' },
  });
  await expect(finance.readCoverage({ items: [request], complete: true })).resolves.toEqual({
    kind: 'PARTIAL',
    appliedMinor: '26700000',
    grossOutsideReturnCreditsMinor: '119300000',
  });
  expect(paths().slice(3)).toEqual([
    `/v1/return-shipments?returnRequestId=${request.id}&limit=50`,
    `${settlementPath}/returns/${request.id}`,
  ]);
});
