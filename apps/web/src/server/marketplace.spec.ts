/**
 * @jest-environment node
 */
import { fetchOffers, fetchProduct, searchCatalogueChoices, searchProducts } from './marketplace';
import type { WebSession } from './session';
import { actingAccessToken } from '@/test/session-token';

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG_1');

/**
 * Reading the marketplace catalogue. Mirrors `assets.spec.ts`/`drivers.spec.ts`
 * — this module designs nothing new, so its tests do not either.
 */

const SESSION: WebSession = {
  subject: 'USR_1',
  username: 'buyer',
  organizationId: 'ORG_1',
  accessToken: ACCESS_TOKEN_VALUE,
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
};

const ENV = {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
};

beforeEach(() => {
  Object.assign(process.env, ENV);
});

function withFetch<T>(handler: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

function answering(body: unknown, status = 200) {
  const urls: string[] = [];
  const impl = (async (url: RequestInfo | URL) => {
    urls.push(String(url));
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { impl, urls };
}

const OFFER = {
  id: 'OFR_1',
  productId: 'PRD_1',
  supplierOrganizationId: 'ORG_9',
  unitPriceMinor: '300000',
  currency: 'IRR',
  availableQuantity: 15,
  leadTimeDays: 5,
  minimumQuantity: 1,
  version: 1,
  supplierQualification: 'UNAVAILABLE',
};

const PRODUCT = {
  id: 'PRD_1',
  sku: 'SKU-1',
  name: 'شیلنگ هیدرولیک صنعتی',
  description: null,
  category: 'PARTS',
  kind: 'GOOD',
  unit: 'عدد',
  offers: [OFFER],
};

const TRUNCATED_PAGE = '{"correlationId":"sample-untrusted-id","items":[{"name":"sample-private';

function cursorFor(id: string): string {
  return `${id}.${'a'.repeat(64)}`;
}

describe('seller catalogue choices', () => {
  const seller = { ...SESSION, accessToken: actingAccessToken('ORG_1', ['SUPPLIER']) };
  const products = Array.from({ length: 101 }, (_, index) => ({
    ...PRODUCT,
    id: 'PRD_' + (index + 1),
    sku: 'SKU-' + (index + 1),
  }));

  it.each([undefined, 25, 50, 100] as const)(
    'rejects the whole response above the requested limit %s before an exact lookup',
    async (limit) => {
      const { impl, urls } = answering({ items: products.slice(0, (limit ?? 25) + 1) });
      const result = await withFetch(impl, () =>
        searchCatalogueChoices(seller, 'PRD-BRAKE', limit),
      );
      expect(result.kind).toBe('MALFORMED');
      expect(urls).toHaveLength(1);
    },
  );

  it('accepts 100 distinct choices without exposing offer terms or repeating the exact lookup', async () => {
    const items = products.slice(0, 100);
    const id = 'PRD-BRAKE';
    items[99] = { ...PRODUCT, id, sku: 'SKU-100' };
    const { impl, urls } = answering({ items, nextCursor: cursorFor(id) });
    const result = await withFetch(impl, () => searchCatalogueChoices(seller, id, 100));
    expect(urls).toEqual(['http://gateway.test:3000/v1/products?q=PRD-BRAKE&limit=100']);
    expect(result).toEqual({
      kind: 'OK',
      data: {
        items: items.map(({ id, sku, name, category, unit }) => ({
          id,
          sku,
          name,
          category,
          unit,
        })),
      },
    });
  });

  it('rejects a duplicate beyond the first 25 choices', async () => {
    const { impl } = answering({ items: [...products.slice(0, 25), products[0]] });
    const result = await withFetch(impl, () => searchCatalogueChoices(seller, 'شیلنگ', 50));
    expect(result.kind).toBe('MALFORMED');
  });

  it('keeps the existing gateway failure for an unreadable seller lookup on the same route', async () => {
    const result = await withFetch(
      async () => new Response(TRUNCATED_PAGE),
      () => searchCatalogueChoices(seller, 'شیلنگ'),
    );
    expect(result).toStrictEqual({
      kind: 'UNAVAILABLE',
      status: 502,
      correlationId: expect.any(String),
    });
  });
});

describe('searching the catalogue', () => {
  const items = Array.from({ length: 25 }, (_, index) => ({
    ...PRODUCT,
    id: `PRD_${index + 2}`,
    sku: `SKU-${index + 2}`,
    offers: [],
  }));
  const cursor = cursorFor('PRD_26');

  it.each([1_000_000, '003'])(
    'carries quantity %s through continuation and comparison without changing qualification',
    async (quantity) => {
      const search = answering({ items: [PRODUCT], nextCursor: null });
      const detail = answering({ items: [OFFER] });
      const sort = 'PRICE_ASC';
      const result = await withFetch(search.impl, () =>
        searchProducts(SESSION, { quantity, sort, cursor }),
      );
      expect(result).toStrictEqual({ kind: 'OK', data: { items: [PRODUCT], nextCursor: null } });
      const offers = await withFetch(detail.impl, () =>
        fetchOffers(SESSION, PRODUCT.id, sort, quantity),
      );
      expect(offers).toStrictEqual({ kind: 'OK', data: { items: [OFFER] } });
      const params = { sort, quantity: String(Number(quantity)) };
      expect(Object.fromEntries(new URL(search.urls[0]!).searchParams)).toEqual({
        ...params,
        cursor,
      });
      expect(Object.fromEntries(new URL(detail.urls[0]!).searchParams)).toEqual(params);
    },
  );

  it.each([0, -1, 1.5, 1_000_001, NaN, Infinity, '', ' 2', '1e2', '2.0', '1000001'])(
    'refuses invalid quantity %s on both reads before contacting the gateway',
    async (quantity) => {
      const { impl, urls } = answering({ items: [] });
      const refusal = { kind: 'UNAVAILABLE', status: 400, correlationId: expect.any(String) };
      await withFetch(impl, async () => {
        expect(await searchProducts(SESSION, { quantity })).toStrictEqual(refusal);
        expect(await fetchOffers(SESSION, PRODUCT.id, undefined, quantity)).toStrictEqual(refusal);
      });
      expect(urls).toEqual([]);
    },
  );

  it('continues the same tenant search and preserves the exact price and availability', async () => {
    const filters = { q: 'شیلنگ + بست', category: 'PARTS', sort: 'PRICE_DESC', limit: 25 } as const;
    const first = answering({ items, nextCursor: cursor });
    const page = await withFetch(first.impl, () => searchProducts(SESSION, filters));
    expect(page).toStrictEqual({ kind: 'OK', data: { items, nextCursor: cursor } });
    const last = {
      items: [{ ...PRODUCT, offers: [{ ...OFFER, unitPriceMinor: '9007199254740997' }] }],
      nextCursor: null,
    };
    const next = answering(last);
    const organizations: (string | null)[] = [];
    const result = await withFetch(
      async (url, init) => {
        organizations.push(new Headers(init?.headers).get('x-organization-id'));
        return next.impl(url, init);
      },
      () => searchProducts(SESSION, { ...filters, cursor }),
    );
    expect(organizations).toEqual([SESSION.organizationId]);
    const expected = new URL(first.urls[0]!);
    expected.searchParams.set('cursor', cursor);
    expect(next.urls).toEqual([expected.href]);
    expect(Object.fromEntries(expected.searchParams)).toEqual({ ...filters, limit: '25', cursor });
    expect(result).toStrictEqual({ kind: 'OK', data: last });
  });

  it.each(['', 'PRD_1', cursorFor('x'.repeat(65)), cursor + '&q=sample-private'])(
    'rejects malformed input before sending a gateway request (case %#)',
    async (invalid) => {
      const { impl, urls } = answering({ items: [] });
      const result = await withFetch(impl, () => searchProducts(SESSION, { cursor: invalid }));
      expect(urls).toHaveLength(0);
      expect(result).toStrictEqual({
        kind: 'UNAVAILABLE',
        status: 400,
        correlationId: expect.any(String),
      });
    },
  );

  it('does not retry a refused cursor as a first page or reflect the error body', async () => {
    const { impl, urls } = answering({ code: 'VALIDATION_FAILED', message: cursor }, 400);
    const result = await withFetch(impl, () => searchProducts(SESSION, { cursor }));
    expect(urls).toHaveLength(1);
    expect(result).toStrictEqual({
      kind: 'UNAVAILABLE',
      status: 400,
      correlationId: expect.any(String),
    });
  });

  it.each([
    ['missing continuation field', { items: [PRODUCT] }],
    ['repeated anchor', { items: [items.at(-1)], nextCursor: null }],
    ['duplicate products', { items: [PRODUCT, PRODUCT], nextCursor: null }],
    ['unusable cursor', { items: [PRODUCT], nextCursor: 'sample-private' }],
    ['short page with a cursor', { items: [PRODUCT], nextCursor: cursorFor(PRODUCT.id) }],
    [
      'wrong last product',
      { items: [PRODUCT, ...items.slice(0, -1)], nextCursor: cursorFor(PRODUCT.id) },
    ],
  ] as const)('rejects a malformed continuation with %s', async (_, body) => {
    const { impl } = answering(body);
    const result = await withFetch(impl, () => searchProducts(SESSION, { cursor }));
    expect(result).toStrictEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
  });

  it('sends only the filters the caller set', async () => {
    const { impl, urls } = answering({ items: [PRODUCT] });
    await withFetch(impl, () => searchProducts(SESSION, { q: 'شیلنگ', category: 'PARTS' }));
    const url = new URL(urls[0]!);
    expect(url.pathname).toBe('/v1/products');
    expect(url.searchParams.get('q')).toBe('شیلنگ');
    expect(url.searchParams.get('category')).toBe('PARTS');
    expect(url.searchParams.has('sort')).toBe(false);
  });

  it('sends no query string at all for an unfiltered search', async () => {
    const { impl, urls } = answering({ items: [] });
    await withFetch(impl, () => searchProducts(SESSION));
    expect(urls[0]).toBe('http://gateway.test:3000/v1/products');
  });

  it('keeps each product’s offers, sorted as the service returned them', async () => {
    const { impl } = answering({ items: [PRODUCT] });
    const result = await withFetch(impl, () => searchProducts(SESSION));
    expect(result).toStrictEqual({ kind: 'OK', data: { items: [PRODUCT] } });
  });

  it.each([
    ['unreadable JSON', 200, TRUNCATED_PAGE, { kind: 'MALFORMED' }],
    ['invalid product data', 200, '{"items":[{"name":"sample-private"}]}', { kind: 'MALFORMED' }],
    ['a gateway outage', 502, TRUNCATED_PAGE, { kind: 'UNAVAILABLE', status: 502 }],
  ] as const)(
    'classifies %s (HTTP %i) with only the request correlation ID',
    async (_, status, body, expected) => {
      const correlationIds: (string | null)[] = [];
      const result = await withFetch(
        async (_url, init) => {
          correlationIds.push(new Headers(init?.headers).get('x-correlation-id'));
          return new Response(body, { status, headers: { 'content-type': 'application/json' } });
        },
        () => searchProducts(SESSION, { q: 'شیلنگ' }),
      );
      expect(correlationIds).toEqual([expect.any(String)]);
      expect(result).toStrictEqual({ ...expected, correlationId: correlationIds[0] });
    },
  );

  it('keeps transport failures retryable without returning the exception', async () => {
    const result = await withFetch(
      async () => {
        throw new TypeError('sample-private-transport-detail');
      },
      () => searchProducts(SESSION),
    );
    expect(result).toStrictEqual({
      kind: 'UNAVAILABLE',
      status: 503,
      correlationId: expect.any(String),
    });
  });

  it('separates a refusal from an outage', async () => {
    const forbidden = answering({}, 403);
    expect(await withFetch(forbidden.impl, () => searchProducts(SESSION))).toStrictEqual({
      kind: 'FORBIDDEN',
    });

    const broken = answering({}, 503);
    const result = await withFetch(broken.impl, () => searchProducts(SESSION));
    expect(result.kind).toBe('UNAVAILABLE');
    if (result.kind === 'UNAVAILABLE') expect(result.status).toBe(503);
  });
});

describe('one product', () => {
  it('encodes the id into the path rather than interpolating it', async () => {
    const { impl, urls } = answering(PRODUCT);
    const result = await withFetch(impl, () => fetchProduct(SESSION, 'PRD/a?b#c'));
    expect(result.kind).toBe('OK');
    expect(urls).toEqual(['http://gateway.test:3000/v1/products/PRD%2Fa%3Fb%23c']);
  });

  it('refuses decoded traversal before sending credentials to the gateway', async () => {
    const { impl, urls } = answering(PRODUCT);
    const result = await withFetch(impl, () => fetchProduct(SESSION, 'PRD/../secret'));
    expect(result).toEqual({ kind: 'FORBIDDEN' });
    expect(urls).toEqual([]);
  });

  it('answers 404 for a product that does not exist', async () => {
    const missing = answering({}, 404);
    expect((await withFetch(missing.impl, () => fetchProduct(SESSION, 'PRD_X'))).kind).toBe(
      'NOT_FOUND',
    );
  });
});

describe('offers for one product', () => {
  it('reads via the product-scoped endpoint, carrying the sort', async () => {
    const { impl, urls } = answering({ items: [OFFER] });
    await withFetch(impl, () => fetchOffers(SESSION, 'PRD_1', 'LEAD_TIME_ASC'));
    const url = new URL(urls[0]!);
    expect(url.pathname).toBe('/v1/products/PRD_1/offers');
    expect(url.searchParams.get('sort')).toBe('LEAD_TIME_ASC');
  });

  it('keeps the qualification flag exactly as the service sent it, never inventing a check', async () => {
    const { impl } = answering({ items: [OFFER] });
    const result = await withFetch(impl, () => fetchOffers(SESSION, 'PRD_1'));
    expect(result.kind).toBe('OK');
    if (result.kind !== 'OK') return;
    expect(result.data.items[0]!.supplierQualification).toBe('UNAVAILABLE');
  });
});
