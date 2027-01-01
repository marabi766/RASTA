/** @jest-environment node */
import { actingAccessToken } from '@/test/session-token';
import { verifyCsrf } from './csrf';
import {
  MAX_SELLER_OFFER_EDITS,
  prepareSellerOfferEdits,
  saveSellerOffer,
  type SellerOffer,
  type SellerOfferEditRow,
} from './seller-offers';
import type { WebSession } from './session';

jest.mock('./env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
  }),
}));

const session: WebSession = {
  subject: 'USR_1',
  username: 'seller',
  organizationId: 'ORG_A',
  accessToken: actingAccessToken('ORG_B', [], {
    org_ids: ['ORG_A', 'ORG_B'],
    org_roles: ['ORG_A:SUPPLIER', 'ORG_B:SUPPLIER'],
  }),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
};
const draft: SellerOffer = {
  id: 'OFR_A',
  productId: 'PRD_A',
  supplierOrganizationId: 'ORG_A',
  status: 'DRAFT',
  version: 4,
  revision: '2026-10-20T12:00:00.001Z',
  unitPriceMinor: '9007199254740993',
  currency: 'IRR',
  availableQuantity: 12,
  minimumQuantity: 3,
  leadTimeDays: 2,
};
const published: SellerOffer = { ...draft, id: 'OFR_B', productId: 'PRD_B', status: 'PUBLISHED' };
const product = { id: draft.productId, name: 'لنت', sku: 'PAD-1', status: 'ACTIVE' };
const other = { ...product, id: published.productId, sku: 'PAD-2' };
const price = { sku: product.sku, offerId: draft.id, unitPriceMinor: '۰۹۰۰۷۱۹۹۲۵۴۷۴۰۹۹۵' };
const quantity = { sku: other.sku, offerId: published.id, availableQuantity: '٠' };

beforeEach(() => {
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected gateway call'));
});
afterEach(() => {
  jest.restoreAllMocks();
});

function reply(body: unknown, status = 200): void {
  jest.mocked(fetch).mockResolvedValueOnce(Response.json(body, { status }));
}

async function forms(rows: SellerOfferEditRow[]): Promise<FormData[]> {
  const result = await prepareSellerOfferEdits(session, rows);
  if (result.kind !== 'OK') throw new Error(result.kind);
  return result.rows.map((row) => {
    if (row.kind !== 'READY') throw new Error(row.kind);
    expect(verifyCsrf(session, row.form)).toEqual({ ok: true });
    expect([...row.form.keys()].sort()).toEqual([
      'availableQuantity',
      'baseline',
      'csrf',
      'submission',
      'unitPriceMinor',
    ]);
    return row.form;
  });
}

it('prepares only by reading seller pages, then preserves exact sparse edits on a stale save', async () => {
  // A reservation release may have restored more units than a seller may declare.
  reply({
    items: [{ ...draft, availableQuantity: 10_000_001 }],
    products: [product],
    nextCursor: draft.id,
  });
  // The read contract permits leading zeros. They must not cause a price PATCH.
  reply({
    items: [{ ...published, unitPriceMinor: '00012' }],
    products: [other],
    nextCursor: null,
  });
  const [first, second] = await forms([quantity, price]);
  const calls = jest.mocked(fetch).mock.calls;
  expect(calls.map(([url, init]) => [String(url), init?.method, init?.body])).toEqual([
    ['http://gateway.test/v1/offers', 'GET', undefined],
    ['http://gateway.test/v1/offers?cursor=OFR_A', 'GET', undefined],
  ]);
  expect(first!.get('submission')).not.toBe(second!.get('submission'));
  for (const [form, offer, patch] of [
    [first!, published, { availableQuantity: 0 }],
    [second!, draft, { unitPriceMinor: '9007199254740995', expectedVersion: draft.version }],
  ] as const) {
    reply(
      {
        code: 'CONFLICT',
        message: 'Conflict',
        details: [{ path: 'expectedRevision', code: 'OFFER_REVISION_STALE', message: 'Changed' }],
      },
      409,
    );
    await expect(saveSellerOffer(session, form)).resolves.toEqual({ kind: 'STALE' });
    const [url, init] = calls.at(-1)!;
    expect(String(url)).toBe('http://gateway.test/v1/offers/' + offer.id);
    expect(init?.method).toBe('PATCH');
    expect(new Headers(init?.headers).get('idempotency-key')).toBe(form.get('submission'));
    expect(JSON.parse(String(init?.body))).toEqual({ ...patch, expectedRevision: offer.revision });
  }
  expect(calls).toHaveLength(4);
  for (const [, init] of calls)
    expect(new Headers(init?.headers).get('x-organization-id')).toBe('ORG_A');
});

it('keeps a combined edit unconfirmed and retries only the same body and submission', async () => {
  reply({ items: [draft], products: [product], nextCursor: null });
  const [form] = await forms([{ ...price, availableQuantity: '۸' }]);
  reply({}, 503);
  const first = await saveSellerOffer(session, form!);
  if (first.kind !== 'UNCONFIRMED') throw new Error(first.kind);
  expect(JSON.parse(first.values)).toEqual({
    unitPriceMinor: '9007199254740995',
    availableQuantity: 8,
    expectedVersion: draft.version,
    expectedRevision: draft.revision,
  });
  await expect(saveSellerOffer(session, form!, '{}')).resolves.toEqual({ kind: 'STALE' });
  reply({}, 503);
  await expect(saveSellerOffer(session, form!, first.values)).resolves.toMatchObject({
    kind: 'UNCONFIRMED',
    values: first.values,
  });
  expect(fetch).toHaveBeenCalledTimes(3);
  for (const [, init] of jest.mocked(fetch).mock.calls.slice(1)) {
    expect(init?.body).toBe(first.values);
    expect(new Headers(init?.headers).get('idempotency-key')).toBe(form!.get('submission'));
  }
});

it('binds reviewed terms to one session, organization and submission, excluding every other edit', async () => {
  reply({ items: [draft, published], products: [other, product], nextCursor: null });
  const [first, second] = await forms([
    { ...price, unitPriceMinor: '9223372036854775807', availableQuantity: '۱۰۰۰۰۰۰۰' },
    quantity,
  ]);
  expect(first!.get('unitPriceMinor')).toBe('9223372036854775807');
  expect(first!.get('availableQuantity')).toBe('10000000');
  for (const changed of [{ organizationId: 'ORG_B' }, { csrfToken: 'new-session' }]) {
    await expect(saveSellerOffer({ ...session, ...changed }, first!)).resolves.toEqual({
      kind: 'STALE',
    });
  }
  for (const [key, value] of [
    ['publish', 'yes'],
    ['leadTimeDays', '3'],
    ['unitPriceMinor', '1'],
    ['availableQuantity', '0'],
  ] as const) {
    const form = new FormData();
    first!.forEach((entry, name) => form.set(name, entry));
    form.set(key, value);
    await expect(saveSellerOffer(session, form)).resolves.toEqual({ kind: 'INVALID' });
  }
  first!.set('submission', String(second!.get('submission')));
  await expect(saveSellerOffer(session, first!)).resolves.toEqual({ kind: 'STALE' });
  second!.delete('unitPriceMinor');
  second!.delete('availableQuantity');
  second!.set('withdraw', 'yes');
  await expect(saveSellerOffer(session, second!)).resolves.toEqual({ kind: 'INVALID' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('keeps row order and does not disclose a mismatched or foreign offer', async () => {
  reply({ items: [draft, published], products: [other, product], nextCursor: null });
  await expect(
    prepareSellerOfferEdits(session, [
      { ...price, offerId: 'OFR_FOREIGN' },
      quantity,
      { ...price, sku: 'pad-1' },
      null,
    ]),
  ).resolves.toEqual({
    kind: 'OK',
    rows: [
      { kind: 'NOT_FOUND' },
      { kind: 'READY', form: expect.any(FormData) },
      { kind: 'NOT_FOUND' },
      { kind: 'INVALID' },
    ],
  });
});

it.each([
  [{ status: 'SUSPENDED' }, 'NOT_EDITABLE'],
  [{ status: 'WITHDRAWN' }, 'NOT_EDITABLE'],
  [{ unitPriceMinor: '0' }, 'NOT_EDITABLE'],
  [{ availableQuantity: 0 }, 'UNCHANGED'],
] as const)('withholds an unusable form for %o', async (overrides, kind) => {
  reply({ items: [{ ...published, ...overrides }], products: [other], nextCursor: null });
  await expect(prepareSellerOfferEdits(session, [quantity])).resolves.toEqual({
    kind: 'OK',
    rows: [{ kind }],
  });
});

it('never infers a missing SKU or trims a different catalogue key into a match', async () => {
  reply({ items: [draft], nextCursor: null });
  await expect(prepareSellerOfferEdits(session, [price])).resolves.toEqual({
    kind: 'OK',
    rows: [{ kind: 'NOT_FOUND' }],
  });
  reply({ items: [draft], products: [{ ...product, sku: ' PAD-1' }], nextCursor: null });
  await expect(prepareSellerOfferEdits(session, [price])).resolves.toMatchObject({
    kind: 'MALFORMED',
  });
});

it('rejects all duplicate candidates, including a conflict with an invalid row, before reading', async () => {
  await expect(
    prepareSellerOfferEdits(session, [
      price,
      { ...price, offerId: 'OFR_C' },
      quantity,
      { ...quantity, sku: 'PAD-3' },
      { ...price, sku: 'PAD-4', offerId: 'OFR_D' },
      { sku: 'PAD-4' },
    ]),
  ).resolves.toEqual({
    kind: 'OK',
    rows: [
      { kind: 'DUPLICATE_SKU' },
      { kind: 'DUPLICATE_SKU' },
      { kind: 'DUPLICATE_OFFER' },
      { kind: 'DUPLICATE_OFFER' },
      { kind: 'DUPLICATE_SKU' },
      { kind: 'INVALID' },
    ],
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([product.id, other.id])(
  'refuses a second exact SKU on a later page for product %s',
  async (productId) => {
    reply({ items: [draft], products: [product], nextCursor: draft.id });
    reply({
      items: [{ ...published, productId }],
      products: [{ ...product, id: productId }],
      nextCursor: null,
    });
    await expect(prepareSellerOfferEdits(session, [price])).resolves.toEqual({
      kind: 'OK',
      rows: [{ kind: 'AMBIGUOUS_SKU' }],
    });
  },
);

it('discards an earlier match if its product label changes during paging', async () => {
  reply({ items: [draft], products: [product], nextCursor: draft.id });
  reply({
    items: [{ ...published, productId: draft.productId }],
    products: [{ ...product, sku: other.sku }],
    nextCursor: null,
  });
  await expect(prepareSellerOfferEdits(session, [price])).resolves.toEqual({ kind: 'INCOMPLETE' });
});

it('does not sign partial results when the next seller page is unavailable', async () => {
  reply({ items: [draft], products: [product], nextCursor: draft.id });
  reply({}, 503);
  await expect(prepareSellerOfferEdits(session, [price])).resolves.toEqual({
    kind: 'UNAVAILABLE',
    status: 503,
    correlationId: expect.any(String),
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('withholds all forms when more pages remain at the read limit', async () => {
  for (const id of [draft.id, 'OFR_B', 'OFR_C']) {
    reply({ items: [{ ...draft, id }], products: [product], nextCursor: id });
  }
  await expect(prepareSellerOfferEdits(session, [price])).resolves.toEqual({ kind: 'INCOMPLETE' });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('refuses untrusted seller scope before reading and a mixed gateway page before signing', async () => {
  for (const roles of [['OPERATOR'], ['SUPPLIER', 'AUDITOR']]) {
    const reader = { ...session, accessToken: actingAccessToken('ORG_A', roles) };
    await expect(prepareSellerOfferEdits(reader, [price])).resolves.toEqual({ kind: 'FORBIDDEN' });
  }
  expect(fetch).not.toHaveBeenCalled();
  reply({
    items: [draft, { ...published, supplierOrganizationId: 'ORG_B' }],
    products: [product, other],
    nextCursor: null,
  });
  await expect(prepareSellerOfferEdits(session, [price])).resolves.toEqual({
    kind: 'MALFORMED',
    correlationId: expect.any(String),
  });
});

it('rejects invalid batches, non-decimal or out-of-range terms and extra commands locally', async () => {
  for (const batch of [null, price, [], Array(MAX_SELLER_OFFER_EDITS + 1).fill(price)]) {
    await expect(prepareSellerOfferEdits(session, batch)).resolves.toEqual({
      kind: 'INVALID_BATCH',
    });
  }
  const invalid = [
    { sku: price.sku, offerId: price.offerId },
    { ...price, sku: ' PAD-1' },
    { ...price, sku: 'PAD\u202e-1' },
    { ...price, publish: 'yes' },
    { ...price, expectedRevision: draft.revision },
    ...[1, '', '0', '-1', '1.5', '1e2', '9223372036854775808'].map((unitPriceMinor) => ({
      ...price,
      unitPriceMinor,
    })),
    ...['-1', '1.1', '10000001'].map((availableQuantity) => ({ ...price, availableQuantity })),
  ];
  await expect(prepareSellerOfferEdits(session, invalid)).resolves.toEqual({
    kind: 'OK',
    rows: invalid.map(() => ({ kind: 'INVALID' })),
  });
  expect(fetch).not.toHaveBeenCalled();
});
