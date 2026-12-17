/** @jest-environment node */
import { orderPlacementMessage } from '@rasta/contracts';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { z } from 'zod';

import * as placement from '../../../packages/contracts/testing/order-placement.json';
import * as vector from '../../../packages/contracts/testing/order-review.json';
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
  receiptProof: placement.proof,
  id: 'ORD_1',
  status: 'PENDING',
  buyerOrganizationId: buyer,
  supplierOrganizationId: 'ORG-SELLER',
  currency: line.currency,
  totalAmountMinor: line.lineTotalMinor,
  lines: [line],
};

const offer = {
  id: requested.offerId,
  version: requested.offerVersion,
  supplierOrganizationId: receipt.supplierOrganizationId,
  productId: line.productId,
  currency: line.currency,
  unitPriceMinor: line.unitPriceMinor,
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
  ['a missing proof', { receiptProof: undefined }],
  ['a malformed proof', { receiptProof: 'invalid' }],
  ['a different order', { id: 'ORD_2' }],
  ['a different order line', { lines: [{ ...line, id: 'OLN_2' }] }],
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

it('passes both placement proofs to the parts verifier after gateway verification', async () => {
  const { writeThroughGateway } = await import('@/server/write');
  const placementProof = 'b'.repeat(64);
  const result = await writeThroughGateway(session, {
    path: '/v1/orders',
    body: placement.body,
    submissionId: placement.key,
    schema: z.object({
      placementProof: z.literal(placementProof),
      receiptProof: z.literal(placement.proof),
    }),
    mapping: { paths: {} },
    fetchImpl: gateway({ ...placement.view, placementProof, receiptProof: placement.proof }),
  });
  expect(result).toMatchObject({
    kind: 'CREATED',
    data: { placementProof, receiptProof: placement.proof },
  });
});

it('requires a current receipt for the same order even with a parts proof and refreshed bearer', async () => {
  const { placeOrder } = await import('@/server/place-order');
  const { DrawnPlacement, stampPlacementTerms } = await import('@/server/gateway-order-terms');
  const drawn = DrawnPlacement.verify(session, stampPlacementTerms(session, offer), requested);
  if (!drawn) throw new Error('Rejected genuine offer');
  const refreshed = {
    ...session,
    accessToken: session.accessToken.replace(/signature$/, 'refreshed'),
  };
  const placementProof = 'b'.repeat(64);
  const submit = (actor: WebSession, receiptProof?: string) =>
    placeOrder(
      actor,
      drawn,
      placement.key,
      gateway({ ...placement.view, placementProof, receiptProof }),
    );
  const expected = { kind: 'CREATED', data: { id: receipt.id }, correlationId: expect.any(String) };
  await expect(submit(session, placement.proof)).resolves.toEqual(expected);
  await expect(submit(session, placement.proof)).resolves.toEqual(expected);
  await expect(submit(refreshed, placement.refreshedProof)).resolves.toEqual(expected);
  for (const proof of [undefined, placement.proof, placementProof]) {
    await expect(submit(refreshed, proof)).resolves.toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: expect.any(String),
    });
  }
});

it.each([204, 201])('refuses HTTP %i with an empty body', async (status) => {
  const { placeOrder } = await import('@/server/place-order');
  const send = async () => new Response(null, { status, headers: { 'content-length': '0' } });
  expect(await placeOrder(session, request, submission, send)).toMatchObject({
    kind: 'UNKNOWN_OUTCOME',
  });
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

it.each([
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
  const version = drawnOfferVersion(session, stampOffer(session, offer), offer.id);
  if (version === null) throw new Error('Offer stamp not accepted');
  const drawn = placeOrderRequest(requested, version);
  const original = await placeOrder(session, drawn, submission, gateway(receipt));
  expect(original.kind).toBe('CREATED');
  const result = await placeOrder(session, drawn, key, gateway({ ...receipt, ...change }));
  expect(result.kind).toBe('UNKNOWN_OUTCOME');
});

describe('signed offer terms', () => {
  it('binds a stamp to the login, buyer, offer and lifetime without disclosing the terms', async () => {
    const { DrawnPlacement, stampPlacementTerms } = await import('@/server/gateway-order-terms');
    const { stampOffer } = await import('@/server/offer-stamp');
    const token = stampPlacementTerms(session, offer);
    const visible = JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString());
    expect(visible).toEqual({
      offerId: offer.id,
      version: offer.version,
      exp: expect.any(Number),
      terms: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
    const otherBuyer = {
      ...session,
      organizationId: 'ORG-OTHER',
      accessToken: actingAccessToken('ORG-OTHER', ['PROCUREMENT_USER']),
    };
    expect(DrawnPlacement.verify(otherBuyer, token, requested)).toBeNull();
    expect(
      DrawnPlacement.verify({ ...session, csrfToken: 'another-login' }, token, requested),
    ).toBeNull();
    expect(DrawnPlacement.verify(session, token, { ...requested, offerId: 'OFR_2' })).toBeNull();
    expect(DrawnPlacement.verify(session, token, { ...requested, quantity: 0 })).toBeNull();
    expect(DrawnPlacement.verify(session, token, requested, visible.exp * 1000 + 1)).toBeNull();
    expect(DrawnPlacement.verify(session, token + 'x', requested)).toBeNull();
    expect(DrawnPlacement.verify(session, stampOffer(session, offer), requested)).toBeNull();
  });

  it.each([
    ['seller', { supplierOrganizationId: 'ORG-OTHER' }],
    ['product', { lines: [{ ...line, productId: 'PRD_2' }] }],
    [
      'price',
      {
        totalAmountMinor: '27021597764222982',
        lines: [
          { ...line, unitPriceMinor: '9007199254740994', lineTotalMinor: '27021597764222982' },
        ],
      },
    ],
  ] as const)(
    'rejects a freshly signed change to the drawn %s on a retry',
    async (_label, change) => {
      const { placeOrder } = await import('@/server/place-order');
      const { DrawnPlacement, stampPlacementTerms } = await import('@/server/gateway-order-terms');
      const drawn = DrawnPlacement.verify(session, stampPlacementTerms(session, offer), requested);
      if (!drawn) throw new Error('Rejected genuine offer');
      const send = gateway(receipt);
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await placeOrder(session, drawn, submission, send)).toMatchObject({
          kind: 'CREATED',
          data: { id: receipt.id },
        });
        expect(JSON.parse(String(send.mock.calls[attempt]![1]!.body))).toEqual(request);
      }
      const changed = { ...receipt, placementProof: 'b'.repeat(64), ...change };
      const message = orderPlacementMessage(buyer, submission, request, 201, changed);
      if (!message) throw new Error('Expected a valid service response');
      const binding = createHash('sha256').update(message).digest('hex');
      const receiptProof = createHmac('sha256', session.accessToken)
        .update(binding)
        .digest('base64url');
      expect(
        await placeOrder(session, drawn, submission, gateway({ ...changed, receiptProof })),
      ).toEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId: expect.any(String),
      });
    },
  );
});

describe('parts review confirmation', () => {
  const { body, id } = vector;
  const order = receipt.id;

  // Independent wire fixture so a field dropped on both sides still fails.
  function signed(
    change: Partial<{
      subject: string;
      org: string;
      target: string;
      key: string;
      token: string;
      reviewId: string;
      rating: number;
      qualityRating: number;
      comment: string;
    }> = {},
  ) {
    const values = {
      subject: session.subject,
      org: buyer,
      target: order,
      key: submission,
      token: session.accessToken,
      reviewId: id,
      ...body,
      ...change,
    };
    const { org, target, key, token, reviewId, rating, qualityRating, comment } = values;
    const proof = createHmac('sha256', token)
      .update(
        JSON.stringify([
          'rasta:order-review:v2',
          values.subject,
          org,
          target,
          key,
          reviewId,
          rating,
          qualityRating,
          comment,
        ]),
      )
      .digest('base64url');
    return { id: reviewId, rating, receiptProof: proof };
  }

  it.each([
    ['first', vector.first, 'CREATED'],
    ['refreshed', vector.refreshed, 'CREATED'],
    ['refreshed', vector.first, 'UNKNOWN_OUTCOME'],
  ] as const)(
    'checks the marketplace receipt with %s credentials (%s)',
    async (version, receiptProof, kind) => {
      const { issueOrderCommand } = await import('@/server/orders');
      const payload = Buffer.from(JSON.stringify(vector.claims)).toString('base64url');
      const accessToken = `fixture.${payload}.${version}`;
      const result = await issueOrderCommand(
        { ...session, accessToken },
        vector.order,
        { command: 'REVIEW', body },
        vector.key,
        gateway({ id, rating: body.rating, receiptProof }),
      );
      expect(result).toEqual({
        kind,
        ...(kind === 'CREATED' ? { data: { id } } : {}),
        correlationId: expect.any(String),
      });
    },
  );

  it.each([
    ['rating', { ...body, rating: 5 }],
    ['quality', { ...body, qualityRating: 4 }],
    ['comment', { ...body, comment: 'نظر دیگر' }],
    ['removed fields', { rating: body.rating }],
    ['new field', { ...body, note: 'متن' }],
  ] as const)('rejects a changed submission under the original proof (%s)', async (_, changed) => {
    const { issueOrderCommand } = await import('@/server/orders');
    const result = await issueOrderCommand(
      session,
      order,
      { command: 'REVIEW', body: changed },
      submission,
      gateway(signed()),
    );
    expect(result).toEqual({ kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) });
  });

  it('confirms only the review id on a matching retry under the pinned buyer', async () => {
    const { issueOrderCommand } = await import('@/server/orders');
    const send = gateway(signed());
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await issueOrderCommand(
        session,
        order,
        { command: 'REVIEW', body },
        submission,
        send,
      );
      expect(result).toEqual({ kind: 'CREATED', data: { id }, correlationId: expect.any(String) });
    }
    expect(send).toHaveBeenCalledTimes(2);
    for (const [url, init] of send.mock.calls) {
      expect(String(url).endsWith(`/v1/orders/${order}/reviews`)).toBe(true);
      const headers = new Headers(init?.headers);
      expect(headers.get('x-organization-id')).toBe(buyer);
      expect(headers.get('idempotency-key')).toBe(submission);
      expect(JSON.parse(String(init?.body))).toEqual(body);
    }
  });

  it('accepts a rating alone with both optional fields absent', async () => {
    const { issueOrderCommand } = await import('@/server/orders');
    const rating = 5;
    const receiptProof = createHmac('sha256', session.accessToken)
      .update(
        JSON.stringify([
          'rasta:order-review:v2',
          session.subject,
          buyer,
          order,
          submission,
          id,
          rating,
          null,
          null,
        ]),
      )
      .digest('base64url');
    const result = await issueOrderCommand(
      session,
      order,
      { command: 'REVIEW', body: { rating } },
      submission,
      gateway({ id, rating, receiptProof }),
    );
    expect(result).toMatchObject({ kind: 'CREATED', data: { id } });
  });

  it.each([
    ['subject', signed({ subject: 'other-buyer' })],
    ['buyer', signed({ org: 'ORG-OTHER' })],
    ['order', signed({ target: 'ORD_2' })],
    ['submission', signed({ key: 'sub_BBBBBBBBBBBBBBBBBBBB' })],
    ['bearer', signed({ token: actingAccessToken('ORG-OTHER') })],
    ['rating', signed({ rating: 5 })],
    ['quality rating', signed({ qualityRating: 2 })],
    ['comment', signed({ comment: 'دیگر' })],
    ['empty id', signed({ reviewId: '' })],
    ['unrelated id', signed({ reviewId: order })],
    ['changed id', { ...signed(), id: 'REV_01ARZ3NDEKTSV4RRFFQ69G5FAX' }],
    ['changed rating', { ...signed(), rating: 5 }],
    ['unrecognized proof', { id, rating: body.rating, reviewProof: signed().receiptProof }],
    ['ambiguous proof', { ...signed(), reviewProof: signed().receiptProof }],
    ['missing proof', { id, rating: body.rating }],
    ['short proof', { ...signed(), receiptProof: 'x' }],
    ['extra field', { ...signed(), comment: body.comment }],
    ['wrong status', signed(), 200],
  ] as const)('leaves the result unknown on %s', async (_label, response, status: number = 201) => {
    const { issueOrderCommand } = await import('@/server/orders');
    const result = await issueOrderCommand(
      session,
      order,
      { command: 'REVIEW', body },
      submission,
      gateway(response, status),
    );
    expect(result).toEqual({ kind: 'UNKNOWN_OUTCOME', correlationId: expect.any(String) });
  });
});

it('does not send an order or review when parts is disabled', async () => {
  const enabled = process.env.RASTA_PROVINCE_PROFILE!;
  try {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'آزمایش',
      modules: ['procurement'],
    });
    await jest.isolateModulesAsync(async () => {
      const { placeOrder } = await import('@/server/place-order');
      const send = gateway(receipt);
      const { DrawnPlacement, stampPlacementTerms } = await import('@/server/gateway-order-terms');
      const drawn = DrawnPlacement.verify(session, stampPlacementTerms(session, offer), requested);
      if (!drawn) throw new Error('Rejected genuine offer');
      expect(await placeOrder(session, drawn, submission, send)).toMatchObject({
        kind: 'FORBIDDEN',
      });
      expect(await placeOrder(session, request, submission, send)).toMatchObject({
        kind: 'FORBIDDEN',
      });
      const { issueOrderCommand } = await import('@/server/orders');
      expect(
        await issueOrderCommand(
          session,
          receipt.id,
          { command: 'REVIEW', body: { rating: 4 } },
          submission,
          send,
        ),
      ).toMatchObject({ kind: 'FORBIDDEN' });
      expect(send).not.toHaveBeenCalled();
    });
  } finally {
    process.env.RASTA_PROVINCE_PROFILE = enabled;
  }
});
