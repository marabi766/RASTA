/** @jest-environment node */
import { randomBytes } from 'node:crypto';

import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';

const buyer = 'ORG-BUYER';
const session = {
  subject: 'test-buyer',
  csrfToken: 'test-login',
  organizationId: buyer,
  accessToken: actingAccessToken(buyer, ['PROCUREMENT_USER']),
} as WebSession;
const submission = 'sub_AAAAAAAAAAAAAAAAAAAA';
const requested = { offerId: 'OFR_1', offerVersion: 4, quantity: 3 };
const request = { lines: [requested] };
const line = {
  ...requested,
  id: 'OLN_1',
  productId: 'PRD_1',
  productName: 'قطعه',
  currency: 'IRR',
  unitPriceMinor: '9007199254740993',
  lineTotalMinor: '27021597764222979',
};
const receipt = {
  id: 'ORD_1',
  status: 'PENDING',
  buyerOrganizationId: buyer,
  supplierOrganizationId: 'ORG-SELLER',
  currency: line.currency,
  totalAmountMinor: line.lineTotalMinor,
  lines: [line],
};

beforeAll(() => {
  Object.assign(process.env, {
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'آزمایش', modules: ['parts'] }),
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
  });
});

function gateway(body: unknown, status = 201): jest.MockedFunction<typeof fetch> {
  return jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>(async () =>
    Response.json(body, { status }),
  );
}

it('confirms the matching order without disclosing price in the request or the receipt in the result', async () => {
  const { placeOrder } = await import('@/server/place-order');
  const send = gateway(receipt);
  const result = await placeOrder(session, request, submission, send);
  expect(send).toHaveBeenCalledTimes(1);
  const init = send.mock.calls[0]![1]!;
  const headers = new Headers(init.headers);
  expect(headers.get('x-organization-id')).toBe(buyer);
  expect(headers.get('idempotency-key')).toBe(submission);
  expect(JSON.parse(String(init.body))).toEqual(request);
  expect(result).toEqual({
    kind: 'CREATED',
    data: { id: receipt.id },
    correlationId: expect.any(String),
  });
});

it.each([
  ['an unrelated workflow status', { status: 'FULFILLED' }],
  ['a missing order identifier', { id: '' }],
  ['a missing product', { lines: [{ ...line, productId: '' }] }],
  ['a self-order', { supplierOrganizationId: buyer }],
  ['a changed currency', { currency: 'USD', lines: [{ ...line, currency: 'USD' }] }],
  ['a changed line currency', { lines: [{ ...line, currency: 'USD' }] }],
  ['a changed unit price', { lines: [{ ...line, unitPriceMinor: '9007199254740992' }] }],
  [
    'two inflated totals',
    {
      totalAmountMinor: '27021597764222980',
      lines: [{ ...line, lineTotalMinor: '27021597764222980' }],
    },
  ],
  ['noncanonical money', { lines: [{ ...line, unitPriceMinor: '09007199254740993' }] }],
  [
    'amount above storage limit',
    {
      totalAmountMinor: '9223372036854775809',
      lines: [
        { ...line, unitPriceMinor: '3074457345618258603', lineTotalMinor: '9223372036854775809' },
      ],
    },
  ],
  [
    'zero price',
    { totalAmountMinor: '0', lines: [{ ...line, unitPriceMinor: '0', lineTotalMinor: '0' }] },
  ],
  ['a changed line total', { lines: [{ ...line, lineTotalMinor: '27021597764222980' }] }],
  ['another buyer', { buyerOrganizationId: 'ORG-OTHER' }],
  ['another offer', { lines: [{ ...line, offerId: 'OFR_2' }] }],
  ['stale version', { lines: [{ ...line, offerVersion: 3 }] }],
  ['one extra rial', { totalAmountMinor: '27021597764222980' }],
  ['different quantity', { lines: [{ ...line, quantity: 4 }] }],
  ['extra line', { lines: [line, line] }],
] as const)('leaves %s unconfirmed', async (_label, change) => {
  const { placeOrder } = await import('@/server/place-order');
  const send = gateway({ ...receipt, ...change });
  const result = await placeOrder(session, request, submission, send);
  expect(send).toHaveBeenCalledTimes(1);
  expect(result).toEqual({ kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) });
});

it.each([200, 202])('does not treat HTTP %i as order creation', async (status) => {
  const { placeOrder } = await import('@/server/place-order');
  expect(await placeOrder(session, request, submission, gateway(receipt, status))).toMatchObject({
    kind: 'UNKNOWN_OUTCOME',
  });
});

it('rejects a bare order id', async () => {
  const { placeOrder } = await import('@/server/place-order');
  expect(await placeOrder(session, request, submission, gateway({ id: receipt.id }))).toMatchObject(
    { kind: 'UNKNOWN_OUTCOME' },
  );
});

// Run the cross-lane acceptance cases explicitly until the service and stamp
// handoff is available. The same receipt belongs to the first submission only.
const reviewedParts = process.env.REQUIRE_REVIEWED_PARTS === '1' ? it : it.skip;
reviewedParts.each([
  ['a separate submission', 'sub_BBBBBBBBBBBBBBBBBBBB', {}],
  ['a different seller', submission, { supplierOrganizationId: 'ORG-OTHER' }],
  ['a different product', submission, { lines: [{ ...line, productId: 'PRD_2' }] }],
  [
    'a different price with consistent totals',
    submission,
    {
      totalAmountMinor: '27021597764222982',
      lines: [{ ...line, unitPriceMinor: '9007199254740994', lineTotalMinor: '27021597764222982' }],
    },
  ],
] as const)('checks the order against %s', async (_label, key, change) => {
  const { placeOrder, placeOrderRequest } = await import('@/server/place-order');
  const { stampOffer, drawnOfferVersion } = await import('@/server/offer-stamp');
  const offer = {
    id: requested.offerId,
    version: requested.offerVersion,
    supplierOrganizationId: receipt.supplierOrganizationId,
    productId: line.productId,
    currency: line.currency,
    unitPriceMinor: line.unitPriceMinor,
  };
  const version = drawnOfferVersion(session, stampOffer(session, offer), offer.id);
  if (version === null) throw new Error('Offer stamp not accepted');
  const drawn = placeOrderRequest(requested, version);
  const original = await placeOrder(session, drawn, submission, gateway(receipt));
  expect(original.kind).toBe('CREATED');
  const result = await placeOrder(session, drawn, key, gateway({ ...receipt, ...change }));
  expect(result.kind).toBe('UNKNOWN_OUTCOME');
});

it('does not send an order when parts is disabled', async () => {
  const enabled = process.env.RASTA_PROVINCE_PROFILE!;
  try {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'آزمایش',
      modules: ['procurement'],
    });
    await jest.isolateModulesAsync(async () => {
      const { placeOrder } = await import('@/server/place-order');
      const send = gateway(receipt);
      expect(await placeOrder(session, request, submission, send)).toMatchObject({
        kind: 'FORBIDDEN',
      });
      expect(send).not.toHaveBeenCalled();
    });
  } finally {
    process.env.RASTA_PROVINCE_PROFILE = enabled;
  }
});
