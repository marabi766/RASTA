/**
 * @jest-environment node
 */
import { signedPlacement } from '@/test/order-placement';
import {
  PLACE_ORDER_FIELD_MAPPING,
  canPlaceOrder,
  parsePlaceOrderForm,
  placeOrder,
  placeOrderFormValues,
  placeOrderRequest,
} from './place-order';
import { EMPTY_PLACE_ORDER_FORM, OFFER_CHANGED_MESSAGE } from '@/lib/place-order-fields';
import { drawnOffer, stampOffer } from './offer-stamp';
import type { WebSession } from './session';
import { actingAccessToken } from '@/test/session-token';

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG-DEH-0001');

/**
 * Placing an order: the form into the body the service accepts, and every way
 * the service can answer back onto the form. The enforcement is the service's
 * (`place-order.contract.spec.ts` pins the copies); this file proves the portal
 * sends exactly what the service takes — no price, no extra field — and says
 * nothing it was not told.
 */

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

const SESSION = {
  subject: 'user-1',
  csrfToken: 'test-login',
  accessToken: ACCESS_TOKEN_VALUE,
  organizationId: 'ORG-DEH-0001',
} as WebSession;
const SUBMISSION = 'sub_AAAAAAAAAAAAAAAAAAAA';

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

const values = (fields: Partial<Record<'offerId' | 'quantity', string>>) => ({
  ...EMPTY_PLACE_ORDER_FORM,
  ...fields,
});

describe('who is offered the form', () => {
  it.each(['SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER'])(
    'offers it to %s',
    (role) => {
      expect(canPlaceOrder([role])).toBe(true);
    },
  );

  it.each(['SUPPLIER', 'FLEET_MANAGER', 'OPERATOR', 'DRIVER', 'AUDITOR'])(
    'does not offer it to %s',
    (role) => {
      expect(canPlaceOrder([role])).toBe(false);
    },
  );

  it('offers it to anybody holding any one admitted role, and to nobody with none', () => {
    expect(canPlaceOrder(['OPERATOR', 'PROCUREMENT_USER'])).toBe(true);
    expect(canPlaceOrder([])).toBe(false);
  });
});

describe('reading the form', () => {
  it('reads Persian digits in the quantity as the Latin ones the service wants', () => {
    expect(placeOrderFormValues(form({ offerId: 'OFR_1', quantity: '۱۲' })).quantity).toBe('12');
  });

  it('treats a missing field as blank, not as the string "null"', () => {
    expect(placeOrderFormValues(form({}))).toEqual(EMPTY_PLACE_ORDER_FORM);
  });
});

describe('parsing the form', () => {
  it('builds the one-line body and nothing else — no price, no organization', () => {
    const parsed = parsePlaceOrderForm(values({ offerId: 'OFR_1', quantity: '3' }));
    expect(parsed).toEqual({ ok: true, line: { offerId: 'OFR_1', quantity: 3 } });
    if (!parsed.ok) throw new Error('expected a parsed form');
    // The version is the drawn stamp's, handed in by the action; nothing posted becomes it.
    expect(placeOrderRequest(parsed.line, 7)).toEqual({
      lines: [{ offerId: 'OFR_1', offerVersion: 7, quantity: 3 }],
    });
  });

  it('reads the stamp the page drew for the chosen offer, and only that one', () => {
    const read = placeOrderFormValues(
      form({
        offerId: 'OFR_2',
        quantity: '1',
        'offerStamp:OFR_1': 'stamp-of-1',
        'offerStamp:OFR_2': 'stamp-of-2',
        offerStamp: 'a-bare-field-is-not-read',
        offerVersion: '99',
      }),
    );
    expect(read).toEqual({ offerId: 'OFR_2', quantity: '1', offerStamp: 'stamp-of-2' });
  });

  it('never sends an order note: marketplace-service refuses any non-empty one (Q-110)', () => {
    const parsed = parsePlaceOrderForm({
      ...values({ offerId: 'OFR_1', quantity: '3' }),
      note: 'x',
    } as never);
    expect(parsed).toEqual({ ok: true, line: { offerId: 'OFR_1', quantity: 3 } });
    expect(JSON.stringify(parsed)).not.toContain('note');
  });

  it.each(['OFR_‮1', 'OFR_‏1', 'OFR_\u00001', 'OFR_\n1'])(
    'refuses an offer id with a bidi or control character (%j)',
    (offerId) => {
      const parsed = parsePlaceOrderForm(values({ offerId, quantity: '1' }));
      expect(parsed).toEqual({ ok: false, fieldErrors: { offerId: 'پیشنهاد را انتخاب کنید' } });
    },
  );

  it.each([
    ['', 'quantity'],
    ['0', 'quantity'],
    ['-2', 'quantity'],
    ['1.5', 'quantity'],
    ['12a', 'quantity'],
    ['1000001', 'quantity'],
  ])('refuses a quantity of %p on the quantity field', (quantity, field) => {
    const parsed = parsePlaceOrderForm(values({ offerId: 'OFR_1', quantity }));
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && Object.keys(parsed.fieldErrors)).toContain(field);
  });

  it('accepts the largest quantity the service accepts', () => {
    expect(parsePlaceOrderForm(values({ offerId: 'OFR_1', quantity: '1000000' })).ok).toBe(true);
  });

  it('asks for an offer when none is chosen', () => {
    const parsed = parsePlaceOrderForm(values({ quantity: '2' }));
    expect(parsed).toEqual({ ok: false, fieldErrors: { offerId: 'پیشنهاد را انتخاب کنید' } });
  });
});

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const REQUEST = { lines: [{ offerId: 'OFR_1', offerVersion: 2, quantity: 3 }] } as const;
const LINE = {
  ...REQUEST.lines[0],
  id: 'OLN_00000000000000000000000001',
  productId: 'PRD_TEST',
  productName: 'قطعهٔ آزمایشی',
  currency: 'IRR',
  unitPriceMinor: '3002399751580331',
  lineTotalMinor: '9007199254740993',
};
const ORDER_ID = 'ORD_00000000000000000000000001';
const VIEW = {
  id: ORDER_ID,
  status: 'PENDING',
  buyerOrganizationId: SESSION.organizationId,
  supplierOrganizationId: 'ORG-TEST-SUPPLIER',
  currency: 'IRR',
  totalAmountMinor: LINE.lineTotalMinor,
  lines: [LINE],
  placedBy: 'test-buyer',
  createdAt: '2026-01-01T00:00:00.000Z',
};

const RECEIPT = signedPlacement(SESSION, SUBMISSION, REQUEST, VIEW);

function send(fetchImpl: jest.Mock, session: WebSession = SESSION): ReturnType<typeof placeOrder> {
  const token = stampOffer(SESSION, {
    ...LINE,
    id: LINE.offerId,
    version: LINE.offerVersion,
    supplierOrganizationId: RECEIPT.supplierOrganizationId,
  });
  const drawn = drawnOffer(SESSION, token, LINE.offerId);
  if (!drawn) throw new Error('Invalid test stamp');
  return placeOrder(session, REQUEST, SUBMISSION, drawn, fetchImpl as unknown as typeof fetch);
}

function problem(status: number, code: string, message: string, details?: unknown[]) {
  return jsonResponse(status, {
    code,
    message,
    correlationId: 'corr-1',
    ...(details ? { details } : {}),
  });
}

describe('what reaches the gateway', () => {
  it('posts the body to /v1/orders with the submission id as Idempotency-Key', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(201, RECEIPT));
    const result = await send(fetchImpl);

    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://gateway.test:3000/v1/orders');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['idempotency-key']).toBe(SUBMISSION);
    expect(JSON.parse(String(init.body))).toEqual(REQUEST);
    expect(result).toEqual({
      kind: 'CREATED',
      data: { id: RECEIPT.id },
      correlationId: expect.any(String),
    });
  });

  it('sends the same key on a retry, so a retry is the service’s replay and not a second order', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(201, RECEIPT));
    await send(fetchImpl);
    await send(fetchImpl);
    const keys = fetchImpl.mock.calls.map(
      (args) => ((args as unknown[])[1] as RequestInit).headers as Record<string, string>,
    );
    expect(keys.map((h) => h['idempotency-key'])).toEqual([SUBMISSION, SUBMISSION]);
  });

  it('keeps the result unresolved when the terms were drawn for another buyer', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse(201, RECEIPT));
    expect(await send(fetchImpl, { ...SESSION, subject: 'user-2' })).toMatchObject({
      kind: 'UNKNOWN_OUTCOME',
    });
  });

  it('retries the same body and key until the receipt matches the pinned buyer after refresh', async () => {
    const refreshed = {
      ...SESSION,
      accessToken: actingAccessToken('ORG-OTHER', [], {
        org_ids: ['ORG-DEH-0001', 'ORG-OTHER'],
        org_roles: ['ORG-DEH-0001:ORGANIZATION_ADMIN', 'ORG-OTHER:ORGANIZATION_ADMIN'],
      }),
    };
    const refreshedReceipt = signedPlacement(refreshed, SUBMISSION, REQUEST, VIEW);
    const fetchImpl = jest
      .fn<Promise<Response>, [string, RequestInit]>()
      .mockResolvedValueOnce(
        jsonResponse(201, { ...refreshedReceipt, buyerOrganizationId: 'ORG-OTHER' }),
      )
      .mockResolvedValueOnce(jsonResponse(201, refreshedReceipt));
    const first = await send(fetchImpl, refreshed);
    const firstHeaders = fetchImpl.mock.calls[0]?.[1].headers as Record<string, string>;
    expect(firstHeaders['x-correlation-id']).toEqual(expect.any(String));
    expect(first).toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: firstHeaders['x-correlation-id'],
    });
    expect(await send(fetchImpl, refreshed)).toMatchObject({
      kind: 'CREATED',
      data: { id: RECEIPT.id },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init.headers).toMatchObject({
        'x-organization-id': SESSION.organizationId,
        'idempotency-key': SUBMISSION,
      });
      expect(JSON.parse(String(init.body))).toEqual(REQUEST);
    }
  });
});

describe('placement receipts', () => {
  it.each([
    ['id alone', { id: RECEIPT.id }],
    ['missing proof', { ...RECEIPT, placementProof: undefined }],
    ['short proof', { ...RECEIPT, placementProof: RECEIPT.placementProof.slice(2) }],
    ['non-hex proof', { ...RECEIPT, placementProof: 'x'.repeat(64) }],
    ['raw key as proof', { ...RECEIPT, placementProof: SUBMISSION }],
    [
      'another key',
      {
        ...RECEIPT,
        placementProof: signedPlacement(SESSION, 'sub_BBBBBBBBBBBBBBBBBBBB', REQUEST, VIEW)
          .placementProof,
      },
    ],
    ['proof copied to another order', { ...RECEIPT, id: 'ORD_00000000000000000000000002' }],
    ['invalid order id', { ...RECEIPT, id: '..' }],
    ['failed order', { ...RECEIPT, status: 'FAILED' }],
    ['missing buyer', { ...RECEIPT, buyerOrganizationId: undefined }],
    ['self order', { ...RECEIPT, supplierOrganizationId: SESSION.organizationId }],
    [
      'padded supplier',
      { ...RECEIPT, supplierOrganizationId: RECEIPT.supplierOrganizationId + ' ' },
    ],
    ['no lines', { ...RECEIPT, lines: [] }],
    ['extra line', { ...RECEIPT, lines: [LINE, LINE], totalAmountMinor: '18014398509481986' }],
    [
      'unsupported currency',
      { ...RECEIPT, currency: 'USD', lines: [{ ...LINE, currency: 'USD' }] },
    ],
    ['wrong order currency', { ...RECEIPT, currency: 'USD' }],
    ['negative total', { ...RECEIPT, totalAmountMinor: '-1' }],
    ['numeric total', { ...RECEIPT, totalAmountMinor: 9007199254740992 }],
    ['order off by one above safe precision', { ...RECEIPT, totalAmountMinor: '9007199254740992' }],
  ])('does not confirm %s', async (_label, receipt) => {
    expect(await send(jest.fn(async () => jsonResponse(201, receipt)))).toEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: expect.any(String),
    });
  });

  it.each([
    ['another offer', { offerId: 'OFR_OTHER' }],
    ['a padded product', { productId: ' ' + LINE.productId }],
    ['another version', { offerVersion: 3 }],
    ['no version', { offerVersion: undefined }],
    ['another quantity', { quantity: 1, lineTotalMinor: LINE.unitPriceMinor }],
    ['fractional quantity', { quantity: 1.5 }],
    ['wrong line currency', { currency: 'USD' }],
    ['noncanonical price', { unitPriceMinor: '0' + LINE.unitPriceMinor }],
    ['fractional price', { unitPriceMinor: '1.5' }],
    ['numeric price', { unitPriceMinor: 3002399751580331 }],
    ['zero value', { unitPriceMinor: '0', lineTotalMinor: '0' }],
    ['negative value', { unitPriceMinor: '-1', lineTotalMinor: '-3' }],
    ['overflow', { unitPriceMinor: '4000000000000000000', lineTotalMinor: '12000000000000000000' }],
    ['line off by one above safe precision', { lineTotalMinor: '9007199254740992' }],
  ])(
    'does not confirm a line with %s even when its total matches the order',
    async (_label, change) => {
      const line = { ...LINE, ...change };
      const receipt = { ...RECEIPT, lines: [line], totalAmountMinor: line.lineTotalMinor };
      expect(await send(jest.fn(async () => jsonResponse(201, receipt)))).toEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId: expect.any(String),
      });
    },
  );
});

describe('what the service can answer', () => {
  it('puts a named field’s problem back on that field', async () => {
    const result = await send(
      jest.fn(async () =>
        problem(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: 'lines[0].quantity', code: 'too_small', message: 'Too small' },
        ]),
      ),
    );
    // Never the service's English: the code's closed Persian sentence.
    expect(result).toMatchObject({
      kind: 'INVALID',
      fieldErrors: { quantity: PLACE_ORDER_FIELD_MAPPING.byCode?.VALIDATION_FAILED },
    });
    expect(JSON.stringify(result)).not.toContain('Too small');
  });

  it('never renders service text for a validation detail it has no path for (a bidi control)', async () => {
    const result = await send(
      jest.fn(async () =>
        problem(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: 'lines[0].offerId', message: 'bad ‮ id' },
          { path: 'somewhere', code: 'weird', message: 'raw ‮ text' },
        ]),
      ),
    );
    expect(result.kind).toBe('INVALID');
    // Without the correlation id: a random UUID can contain "bad" by chance.
    const rendered = JSON.stringify(result, (key, value: unknown) =>
      key === 'correlationId' ? undefined : value,
    );
    expect(rendered).not.toMatch(/‮|raw|bad/i);
  });

  it('says a reused key with another body (IDEMPOTENCY_KEY_REUSED) in closed Persian', async () => {
    const result = await send(
      jest.fn(async () =>
        problem(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used'),
      ),
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      message: PLACE_ORDER_FIELD_MAPPING.byCode?.IDEMPOTENCY_KEY_REUSED,
    });
    expect(JSON.stringify(result)).not.toContain('Idempotency');
  });

  it('reads a stale offer version (409 OFFER_VERSION_CHANGED) as a definite "the offer changed" (D-156)', async () => {
    const stale = 'The offer has changed since it was read; read it again before ordering';
    const fetchImpl = jest.fn(async () =>
      problem(409, 'OPTIMISTIC_LOCK_FAILED', stale, [
        { path: 'lines[0].offerVersion', code: 'OFFER_VERSION_CHANGED', message: stale },
      ]),
    );
    const result = await send(fetchImpl);
    expect(result).toEqual({ kind: 'OFFER_CHANGED', correlationId: expect.any(String) });
    // Sent once, never retried on its own: a new attempt needs a fresh read.
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('says the offer changed in Persian for a lock refusal with no detail, and never the English', async () => {
    const result = await send(
      jest.fn(async () => problem(409, 'OPTIMISTIC_LOCK_FAILED', 'English sentence')),
    );
    expect(result).toMatchObject({ kind: 'INVALID', message: OFFER_CHANGED_MESSAGE });
    expect(JSON.stringify(result)).not.toContain('English');
  });

  it('still reads a 5xx after a version refusal was possible as unknown, never as "the offer changed"', async () => {
    const result = await send(jest.fn(async () => problem(503, 'SERVICE_UNAVAILABLE', 'down')));
    expect(result.kind).toBe('UNKNOWN_OUTCOME');
  });

  it('uses a fixed Persian fallback for a documented code it has no sentence for', async () => {
    const result = await send(jest.fn(async () => problem(409, 'ALREADY_EXISTS', 'English text')));
    expect(result).toMatchObject({ kind: 'INVALID', message: PLACE_ORDER_FIELD_MAPPING.fallback });
    expect(JSON.stringify(result)).not.toContain('English');
  });

  it('an undocumented code proves nothing: unconfirmed (PR-830 r1 F1)', async () => {
    const result = await send(jest.fn(async () => problem(422, 'SOMETHING_NEW', 'English text')));
    expect(result.kind).toBe('UNKNOWN_OUTCOME');
    expect(JSON.stringify(result)).not.toContain('English');
  });

  it('explains a refused service line without exposing upstream details', async () => {
    const result = await send(
      jest.fn(async () =>
        problem(422, 'BUSINESS_RULE_VIOLATION', 'private', [
          { path: 'lines', code: 'ORDER_REQUIRES_GOODS', message: 'private' },
        ]),
      ),
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      message: 'سفارش قطعات فقط برای کالاهاست. برای ثبت سفارش، یک کالا انتخاب کنید.',
    });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('explains changed eligibility without disclosing a supplier decision', async () => {
    const result = await send(
      jest.fn(async () =>
        problem(422, 'BUSINESS_RULE_VIOLATION', 'private', [
          { path: 'lines', code: 'SUPPLIER_NOT_ELIGIBLE', message: 'private' },
        ]),
      ),
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      message:
        'این تأمین‌کننده اکنون شرایط ثبت سفارش را ندارد. صفحه را تازه کنید و پیشنهاد دیگری برگزینید.',
    });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('translates the self-order refusal and says it in Persian', async () => {
    const result = await send(
      jest.fn(async () =>
        problem(422, 'BUSINESS_RULE_VIOLATION', 'An organization cannot order from itself'),
      ),
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      message: PLACE_ORDER_FIELD_MAPPING.messages?.['An organization cannot order from itself'],
    });
  });

  it('falls back by code for the minimum / available refusals, whose sentence carries ids and live numbers', async () => {
    const result = await send(
      jest.fn(async () => problem(422, 'BUSINESS_RULE_VIOLATION', 'Offer OFR_1 has 2 available')),
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      message: PLACE_ORDER_FIELD_MAPPING.byCode?.BUSINESS_RULE_VIOLATION,
    });
    // The service's English, with an id and a live quantity in it, is not shown.
    expect(JSON.stringify(result)).not.toContain('OFR_1');
  });

  it('says a reused key (409 without Retry-After) is an order already placed', async () => {
    const result = await send(
      jest.fn(async () =>
        problem(409, 'CONFLICT', 'An order has already been placed with this Idempotency-Key'),
      ),
    );
    expect(result).toMatchObject({
      kind: 'INVALID',
      message: PLACE_ORDER_FIELD_MAPPING.byCode?.CONFLICT,
    });
  });

  it('reads a 409 with Retry-After as still in progress, not as a refusal', async () => {
    const result = await send(
      jest.fn(async () =>
        jsonResponse(
          409,
          { code: 'CONFLICT', message: 'in flight', correlationId: 'corr-1' },
          { 'retry-after': '1' },
        ),
      ),
    );
    expect(result).toMatchObject({ kind: 'IN_PROGRESS' });
  });

  it('reads an offer that is absent or unpublished as not found', async () => {
    const result = await send(jest.fn(async () => problem(404, 'NOT_FOUND', 'Offer not found')));
    expect(result).toMatchObject({ kind: 'NOT_FOUND' });
  });

  it('reads 403 as forbidden', async () => {
    const result = await send(jest.fn(async () => problem(403, 'FORBIDDEN', 'no')));
    expect(result).toMatchObject({ kind: 'FORBIDDEN' });
  });

  it('reads a gateway timeout as an unknown outcome, never as "nothing was ordered"', async () => {
    const result = await send(jest.fn(async () => problem(504, 'UPSTREAM_TIMEOUT', 'timeout')));
    expect(result).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
  });

  it('reads a 2xx that is not an order as an unknown outcome', async () => {
    const result = await send(jest.fn(async () => jsonResponse(201, { nope: true })));
    expect(result).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
  });

  it.each([500, 502, 503])(
    'reads a %i as an unknown outcome — the order may have committed before it',
    async (status) => {
      const result = await send(jest.fn(async () => problem(status, 'INTERNAL_ERROR', 'down')));
      expect(result).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
    },
  );

  it('reads a failure with no problem body as an unknown outcome too', async () => {
    const result = await send(jest.fn(async () => new Response('<html>', { status: 502 })));
    expect(result).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
  });

  it('reads a dropped connection as an unknown outcome', async () => {
    const result = await send(
      jest.fn(async () => {
        throw new TypeError('fetch failed');
      }),
    );
    expect(result).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
  });
});
