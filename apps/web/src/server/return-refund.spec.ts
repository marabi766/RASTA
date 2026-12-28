/** @jest-environment node */
import {
  AUTHORIZED,
  BUYER,
  SUPPLIER,
  STRANGER,
  LINE_A,
  COMPLETED_ORDER,
  INSPECTED_SHIPMENT,
  accessToken,
} from '@/test/return-fixtures';
import type { WebSession } from './session';
import { fetchReturnOrder } from './orders';
import { moduleEnabled, provincePageEnabled } from './province';
import { readOrderReturnCredit, readReturnRefund } from './return-refund';

jest.mock('./province', () => {
  const actual = jest.requireActual<typeof import('./province')>('./province');
  return {
    ...actual,
    moduleEnabled: jest.fn(actual.moduleEnabled),
    provincePageEnabled: jest.fn(actual.provincePageEnabled),
  };
});

jest.mock('./env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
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
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'test',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}

const id = 'RET_' + 'A'.repeat(26);
const resolvedAt = '2026-10-12T08:00:00.000Z';
const request = {
  ...AUTHORIZED,
  id,
  resolvedAt,
  status: 'RESOLVED',
  returnShipmentId: INSPECTED_SHIPMENT.id,
};
const order = {
  ...COMPLETED_ORDER,
  economicTransactionId: 'txn',
  economicSettlementId: 'STL_' + 'B'.repeat(26),
};
const row = { orderLineId: LINE_A, disposition: 'RESTOCK', quantity: 1 };
const shipment = {
  ...INSPECTED_SHIPMENT,
  returnRequestId: id,
  status: 'RESOLVED',
  resolvedAt,
  lines: INSPECTED_SHIPMENT.lines.map((line) => ({ ...line, receivedQuantity: 1 })),
  dispositions: [row],
};
const assessment = { kind: 'KNOWN' as const, verified: [shipment], unverified: 0 };
const reversalId = 'SRV_' + 'C'.repeat(26);
const record = {
  orderId: order.id,
  transactionId: order.economicTransactionId,
  settlementId: order.economicSettlementId,
  returnRequestId: id,
  payerOrganizationId: BUYER,
  payeeOrganizationId: SUPPLIER,
  currency: 'IRR',
  grossAmountMinor: order.totalAmountMinor,
  simulated: true,
  outcome: { status: 'APPLIED', grossMinor: '8900000' },
};
const unavailable = { status: 'UNVERIFIED' };

function respond(body: unknown, status = 200): void {
  jest.mocked(fetch).mockResolvedValueOnce(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-1' },
    }),
  );
}
beforeEach(() => {
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected gateway call'));
});
afterEach(() => {
  jest.restoreAllMocks();
});

it('preserves every rial above the safe integer range using only the verified reads', async () => {
  const original = '9007199254740993';
  respond({
    ...order,
    totalAmountMinor: original,
    lines: [
      {
        ...order.lines[0],
        quantity: 3,
        unitPriceMinor: '3002399751580331',
        lineTotalMinor: original,
      },
    ],
  });
  respond({ items: [shipment], nextCursor: null });
  respond({
    ...record,
    grossAmountMinor: original,
    outcome: { status: 'APPLIED', grossMinor: '1' },
  });
  const credit = await readOrderReturnCredit(session(), order.id, {
    complete: true,
    items: [request],
  });
  expect(credit?.summary).toEqual({
    originalMinor: original,
    appliedMinor: '1',
    uncreditedMinor: '9007199254740992',
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const [, init] of jest.mocked(fetch).mock.calls) expect(init?.method ?? 'GET').toBe('GET');
});

it('counts two return credits once each after a fresh read confirms the pending credit', async () => {
  const secondRequest = {
    ...request,
    id: AUTHORIZED.id,
    returnShipmentId: 'RSP_' + 'B'.repeat(26),
  };
  const secondShipment = {
    ...shipment,
    id: secondRequest.returnShipmentId,
    returnRequestId: secondRequest.id,
  };
  const secondRecord = { ...record, returnRequestId: secondRequest.id };
  const actor = session();

  respond(order);
  respond({ items: [shipment], nextCursor: null });
  respond({ items: [secondShipment], nextCursor: null });
  respond(record);
  respond({ ...secondRecord, outcome: { status: 'PENDING' } });
  const pending = await readOrderReturnCredit(actor, order.id, {
    complete: true,
    items: [request, secondRequest],
  });
  expect(pending?.byRequest.get(id)).toMatchObject(record.outcome);
  expect(pending?.byRequest.get(secondRequest.id)).toEqual({ status: 'PENDING' });
  expect(pending?.summary).toEqual({
    originalMinor: '146000000',
    appliedMinor: '8900000',
    uncreditedMinor: '137100000',
  });
  expect(fetch).toHaveBeenCalledTimes(5);

  respond(order);
  respond({ items: [shipment], nextCursor: null });
  respond({ items: [secondShipment], nextCursor: null });
  respond(record);
  const secondApplied = { status: 'APPLIED', grossMinor: '5000000' };
  respond({ ...secondRecord, outcome: secondApplied });
  const applied = await readOrderReturnCredit(actor, order.id, {
    complete: true,
    items: [request, secondRequest, secondRequest],
  });
  expect(applied?.byRequest.size).toBe(2);
  expect(applied?.byRequest.get(id)).toMatchObject(record.outcome);
  expect(applied?.byRequest.get(secondRequest.id)).toMatchObject(secondApplied);
  expect(applied?.summary).toEqual({
    originalMinor: '146000000',
    appliedMinor: '13900000',
    uncreditedMinor: '132100000',
  });
  expect(fetch).toHaveBeenCalledTimes(10);
  for (const [, init] of jest.mocked(fetch).mock.calls) expect(init?.method ?? 'GET').toBe('GET');
});

it('reads only a linked partial credit for one received and disposed unit out of three authorized', async () => {
  respond(order);
  const result = await fetchReturnOrder(session(), order.id);
  expect(result.kind).toBe('OK');
  respond(record);
  expect(
    await readReturnRefund(
      session(),
      id,
      request,
      result.kind === 'OK' ? result.data : null,
      assessment,
    ),
  ).toEqual({ ...record.outcome, receivedValueMinor: '8900000' });
  expect(String(jest.mocked(fetch).mock.calls[1]?.[0])).toContain(
    '/v1/settlements/' + order.economicSettlementId + '/returns/' + id,
  );
});

it('rechecks only the same return with uncached GETs before and after the journal is posted', async () => {
  const actor = session();
  const posted = { ...record.outcome, receivedValueMinor: '8900000' };
  for (const [outcome, expected] of [
    [{ status: 'PENDING' }, { status: 'PENDING' }],
    [{ status: 'REFUNDED', refundJournal: 'UNVERIFIED' }, unavailable],
    [{ ...record.outcome, refundJournal: 'UNVERIFIED' }, unavailable],
    [record.outcome, posted],
    [{ ...record.outcome, reversalId }, posted],
  ] as const) {
    respond({ ...record, outcome });
    expect(await readReturnRefund(actor, id, request, order, assessment)).toEqual(expected);
  }
  expect(fetch).toHaveBeenCalledTimes(5);
  for (const [url, init] of jest.mocked(fetch).mock.calls) {
    expect(String(url)).toBe(
      `http://gateway.test:3000/v1/settlements/${order.economicSettlementId}/returns/${id}`,
    );
    expect(init).toMatchObject({ method: 'GET', cache: 'no-store' });
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).get('idempotency-key')).toBeNull();
  }
});

it.each(['UNLINKED', 'PENDING', 'REJECTED'])(
  'preserves %s without implying a credit',
  async (status) => {
    respond({ ...record, outcome: { status } });
    expect(await readReturnRefund(session(), id, request, order, assessment)).toEqual({ status });
  },
);
it.each([403, 404, 503])('does not interpret HTTP %i as success or absence', async (status) => {
  respond({}, status);
  expect(await readReturnRefund(session(), id, request, order, assessment)).toEqual(unavailable);
});
it.each([
  { simulated: false },
  { transactionId: 'other' },
  { orderId: 'other' },
  { settlementId: 'STL_' + 'C'.repeat(26) },
  { returnRequestId: 'RET_' + 'C'.repeat(26) },
  { payerOrganizationId: STRANGER },
  { payeeOrganizationId: STRANGER },
  { grossAmountMinor: '1' },
  { currency: 'USD' },
  { outcome: { status: 'PENDING', grossMinor: '1' } },
  { outcome: { status: 'APPLIED', grossMinor: '8900001' } },
  { outcome: { status: 'APPLIED', grossMinor: '0' } },
  { outcome: { status: 'APPLIED', grossMinor: 1.5 } },
])('withholds inconsistent or excessive evidence %#', async (patch) => {
  respond({ ...record, ...patch });
  expect(await readReturnRefund(session(), id, request, order, assessment)).toEqual(unavailable);
});
it.each([
  session(STRANGER),
  session(SUPPLIER),
  session(BUYER, ['PROCUREMENT_USER']),
  session(BUYER, ['SYSTEM_ADMIN', 'AUDITOR']),
])('skips the financial read outside the payer role %#', async (actor) => {
  expect(await readReturnRefund(actor, id, request, order, assessment)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
it('skips detail evidence if either module is unavailable or the buyer is also the supplier', async () => {
  jest.mocked(moduleEnabled).mockReturnValueOnce(false);
  expect(await readReturnRefund(session(), id, request, order, assessment)).toBeNull();
  expect(moduleEnabled).toHaveBeenCalledWith('parts');
  jest.mocked(provincePageEnabled).mockReturnValueOnce(false);
  expect(await readReturnRefund(session(), id, request, order, assessment)).toBeNull();
  expect(provincePageEnabled).toHaveBeenCalledWith('/settlements');
  const sameParty = { ...request, supplierOrganizationId: BUYER };
  expect(await readReturnRefund(session(), id, sameParty, order, assessment)).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { transactionId: 'TXN-1', enabled: false },
  { transactionId: 'TXN-1/../other?private=1', enabled: true },
])('keeps the credit without following a disabled or invalid target %#', async (entry) => {
  const { transactionId, enabled } = entry;
  jest.mocked(provincePageEnabled).mockReturnValueOnce(true).mockReturnValueOnce(enabled);
  respond({ ...record, transactionId, outcome: { ...record.outcome, reversalId } });
  const refund = await readReturnRefund(
    session(),
    id,
    request,
    { ...order, economicTransactionId: transactionId },
    assessment,
    { includeTransaction: true },
  );
  expect(refund).toEqual({ ...record.outcome, receivedValueMinor: '8900000' });
  expect(provincePageEnabled).toHaveBeenLastCalledWith('/transactions');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('does not infer a refund from authorization or an unverified physical resolution', async () => {
  expect(await readReturnRefund(session(), id, AUTHORIZED, order, assessment)).toBeNull();
  expect(
    await readReturnRefund(session(), id, request, order, { ...assessment, unverified: 1 }),
  ).toEqual(unavailable);
  for (const patch of [
    { id: 'other' },
    { organizationId: STRANGER },
    { resolvedAt: null },
    { status: 'INSPECTED' },
    { dispositions: [] },
    { dispositions: [{ ...row, disposition: 'UNKNOWN' }] },
    {
      dispositions: [row, row],
      lines: shipment.lines.map((line) => ({ ...line, receivedQuantity: 2 })),
    },
    { lines: shipment.lines.concat(shipment.lines) },
  ]) {
    expect(
      await readReturnRefund(session(), id, request, order, {
        ...assessment,
        verified: [{ ...shipment, ...patch }],
      }),
    ).toEqual(unavailable);
  }
  expect(fetch).not.toHaveBeenCalled();
});
it('checks the original purchase before any settlement read', async () => {
  for (const patch of [
    { economicTransactionId: null },
    { economicSettlementId: null },
    { status: 'CANCELLED' },
    { buyerOrganizationId: STRANGER },
    { totalAmountMinor: '1' },
    { lines: order.lines.concat(order.lines) },
    { lines: order.lines.map((line) => ({ ...line, productId: 'other' })) },
    { lines: order.lines.map((line) => ({ ...line, unitPriceMinor: '1' })) },
  ]) {
    expect(
      await readReturnRefund(session(), id, request, { ...order, ...patch }, assessment),
    ).toEqual(unavailable);
  }
  expect(fetch).not.toHaveBeenCalled();
});
