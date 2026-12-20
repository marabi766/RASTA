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
import { readReturnRefund } from './return-refund';

jest.mock('./env', () => ({
  webServerEnv: () => ({ API_GATEWAY_URL: 'http://gateway.test:3000' }),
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
