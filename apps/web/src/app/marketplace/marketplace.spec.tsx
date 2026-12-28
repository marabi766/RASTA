import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { globalFetchStub } from '@rasta/testing';
import { fireEvent, render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';
import type { ReactElement } from 'react';

import { MarketplaceScreen } from './MarketplaceScreen';
import MarketplacePage from './page';
import ProductOffersPage from './[productId]/page';
import { formatMoney } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import type { Offer, ProductPage, ProductSearchQuery, ReadResult } from '@/server/marketplace';
import { credentialHeaders } from '@/server/session-organization';
import { boundQuery, TEST_CONTEXT } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/demo-mode', () => ({ fetchDemoMode: async () => 'UNKNOWN' }));
jest.mock('./[productId]/place-order-actions', () => ({ submitPlaceOrder: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
  }),
}));

/**
 * The marketplace search screen, in every state the service can put it in.
 * Mirrors `assets.spec.tsx`/`maintenance.spec.tsx`.
 */

const SPLIT_TERMS = 'کمترین قیمت و سریع‌ترین تحویل در دو پیشنهاد جداگانه‌اند.';

const OFFER = {
  id: 'OFR_1',
  productId: 'PRD_1',
  supplierOrganizationId: 'ORG-9',
  unitPriceMinor: '300000',
  currency: 'IRR',
  availableQuantity: 15,
  leadTimeDays: 5,
  minimumQuantity: 1,
  version: 1,
  supplierQualification: 'QUALIFIED',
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

const page = (overrides: Partial<ProductPage> = {}): ReadResult<ProductPage> => ({
  kind: 'OK',
  data: { items: [PRODUCT], ...overrides },
});

describe('ranked marketplace results', () => {
  const buyer = {
    subject: 'USR_1',
    username: 'buyer',
    organizationId: 'ORG_BUYER',
    accessToken: actingAccessToken('ORG_BUYER', ['PROCUREMENT_USER']),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
  const filters = { q: 'شیلنگ', category: 'PARTS', sort: 'LEAD_TIME_ASC' };
  function rankedProduct(rank: number): ProductPage['items'][number] {
    const id = `PRD_${rank}`;
    return {
      ...PRODUCT,
      id,
      name: `شیلنگ مدل ${rank}`,
      sku: `SKU-${rank}`,
      offers: [{ ...OFFER, productId: id, id: `OFR_${rank}`, leadTimeDays: rank }],
    };
  }
  const matches = Array.from({ length: 26 }, (_, index) => rankedProduct(index + 1));

  beforeEach(() => {
    jest.mocked(currentSession).mockResolvedValue(buyer);
    jest
      .mocked(callGateway)
      .mockReset()
      .mockImplementation(async ({ path }) => {
        const { searchParams } = new URL(path, 'http://gateway.test');
        const limit = Number(searchParams.get('limit') ?? 25);
        return { data: { items: matches.slice(0, limit) }, correlationId: 'test-search' };
      });
  });

  async function results(params: ReturnType<typeof boundQuery>): Promise<ReactElement> {
    const shell = await MarketplacePage({ searchParams: Promise.resolve(params) });
    return (shell.props as { children: ReactElement }).children;
  }

  function renderedQuery(name: string | RegExp, path: string): Record<string, string> {
    const link = screen.getByRole<HTMLAnchorElement>('link', { name });
    expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL(link.href);
    expect(url.origin).toBe(window.location.origin);
    expect(url.pathname).toBe(path);
    expect(url.hash).toBe('');
    const params = Object.fromEntries(url.searchParams);
    expect([...url.searchParams]).toHaveLength(Object.keys(params).length);
    return params;
  }

  function renderedRetry(): Record<string, string> {
    return renderedQuery(/تلاش دوباره/, '/marketplace');
  }

  function submittedSearch(name?: string): Record<string, string> {
    const form = screen.getByRole<HTMLFormElement>('form', { name });
    const fields = Array.from(new FormData(form), ([key, value]) => [key, String(value)] as const);
    const params = Object.fromEntries(fields);
    expect(fields).toHaveLength(Object.keys(params).length);
    return params;
  }

  const cursor = `PRD_25.${'a'.repeat(64)}`;
  const search = { ...filters, limit: '25' };
  const applied = { ...search, quantity: '15' };

  it('returns to the same ranked page and quantity after sorting second-page offers', async () => {
    // Quantity moves the first item to the bottom. Only the service knows the next anchor.
    const items = [{ ...rankedProduct(1), offers: [] }, ...matches.slice(1, 25)];
    const gateway = jest.mocked(callGateway);
    gateway.mockResolvedValueOnce({ data: { items, nextCursor: cursor }, correlationId: 'first' });
    const view = render(await results(boundQuery(buyer, { ...search, quantity: '۱۵' })));
    expect(screen.queryByText(/تعداد نتایج را افزایش دهید/)).toBeNull();
    const next = renderedQuery('صفحهٔ بعد', '/marketplace');
    expect(next).toEqual(boundQuery(buyer, { ...applied, cursor }));

    const ranked = rankedProduct(26);
    const alternative = {
      ...ranked.offers[0],
      id: 'OFR_27',
      supplierOrganizationId: 'ORG-8',
      unitPriceMinor: '320000',
    };
    const product = { ...ranked, offers: [...ranked.offers, alternative] };
    gateway.mockResolvedValueOnce({
      data: { items: [product], nextCursor: null },
      correlationId: 'second',
    });
    view.rerender(await results(next));
    const [{ path, credential }] = gateway.mock.calls[1];
    expect(path).toBe(`/v1/products?${new URLSearchParams({ ...search, cursor })}`);
    expect(credentialHeaders(credential)['x-organization-id']).toBe(buyer.organizationId);
    expect(screen.queryByText('شیلنگ مدل 1')).toBeNull();
    expect(screen.queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();
    expect(renderedQuery(/صفحهٔ اول/, '/marketplace')).toEqual(boundQuery(buyer, applied));
    const comparison = renderedQuery(product.name, '/marketplace/PRD_26');
    expect(comparison).toEqual(next);
    expect(await axe(view.container)).toHaveNoViolations();

    async function compare(
      params: Record<string, string>,
      offers: typeof product.offers,
    ): Promise<void> {
      gateway
        .mockResolvedValueOnce({ data: product, correlationId: 'product' })
        .mockResolvedValueOnce({ data: { items: offers }, correlationId: 'offers' })
        .mockResolvedValueOnce({
          data: { items: [], nextCursor: null, hasMore: false },
          correlationId: 'directory',
        });
      const detail = await ProductOffersPage({
        params: Promise.resolve({ productId: product.id }),
        searchParams: Promise.resolve(params),
      });
      view.rerender((detail.props as { children: ReactElement }).children);
    }

    await compare(comparison, product.offers);
    const comparisonTable = screen.getByRole('table', { name: /فهرست پیشنهادهای تأمین‌کنندگان/ });
    expect(comparisonTable).toHaveTextContent(formatMoney(OFFER.unitPriceMinor));
    expect(comparisonTable).toHaveTextContent(formatMoney(alternative.unitPriceMinor));
    expect(renderedQuery(/بازگشت به نتایج/, '/marketplace')).toEqual(next);
    const offerSort = 'PRICE_DESC';
    fireEvent.change(screen.getByRole('combobox', { name: 'ترتیب' }), {
      target: { value: offerSort },
    });
    const sorted = submittedSearch('ترتیب پیشنهادها');
    expect(sorted).toEqual({ ...next, offerSort });
    await compare(sorted, [...product.offers].reverse());
    const reads = gateway.mock.calls.slice(2).map(([request]) => request.path);
    expect(reads.filter((url) => url.startsWith('/v1/products'))).toEqual([
      '/v1/products/PRD_26',
      '/v1/products/PRD_26/offers?sort=LEAD_TIME_ASC',
      '/v1/products/PRD_26',
      '/v1/products/PRD_26/offers?sort=PRICE_DESC',
    ]);
    expect(screen.getByRole('table').querySelector('tbody tr')).toHaveTextContent(
      formatMoney(alternative.unitPriceMinor),
    );
    const back = renderedQuery(/بازگشت به نتایج/, '/marketplace');
    expect(back).toEqual(next);
    gateway.mockResolvedValueOnce({
      data: { items: [product], nextCursor: null },
      correlationId: 'return',
    });
    view.rerender(await results(back));
    expect(gateway).toHaveBeenLastCalledWith(expect.objectContaining({ path, credential }));
    expect(renderedQuery(product.name, '/marketplace/PRD_26')).toEqual(next);
  });

  it('starts a new ranked search when criteria change on a continued page', async () => {
    jest.mocked(callGateway).mockResolvedValueOnce({
      data: { items: [], nextCursor: null },
      correlationId: 'empty',
    });
    const view = render(await results(boundQuery(buyer, { ...applied, cursor })));
    expect(screen.getByText('در این صفحه نتیجه‌ای نیست')).toBeVisible();
    expect(submittedSearch()).toEqual(boundQuery(buyer, applied));
    fireEvent.change(screen.getByRole('searchbox', { name: 'جست‌وجو' }), {
      target: { value: 'واشر' },
    });
    fireEvent.change(screen.getByRole('searchbox', { name: 'دسته' }), {
      target: { value: 'یدکی' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'ترتیب' }), {
      target: { value: 'PRICE_DESC' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: 'تعداد نتایج' }), {
      target: { value: '50' },
    });
    fireEvent.change(screen.getByRole('textbox', { name: /تعداد درخواستی/ }), {
      target: { value: '۳' },
    });
    view.rerender(await results(submittedSearch()));
    const changed = { q: 'واشر', category: 'یدکی', sort: 'PRICE_DESC', limit: '50' };
    expect(jest.mocked(callGateway).mock.calls[1][0].path).toBe(
      `/v1/products?${new URLSearchParams(changed)}`,
    );
    expect(screen.queryByRole('link', { name: /صفحهٔ اول/ })).toBeNull();
  });

  it('uses the new anchor on each unfiltered page and stops on a full terminal page', async () => {
    const nextCursor = `PRD_50.${'b'.repeat(64)}`;
    const middle = Array.from({ length: 25 }, (_, i) => rankedProduct(26 + i));
    const last = Array.from({ length: 25 }, (_, i) => rankedProduct(51 + i));
    jest
      .mocked(callGateway)
      .mockResolvedValueOnce({ data: { items: middle, nextCursor }, correlationId: 'middle' })
      .mockResolvedValueOnce({ data: { items: last, nextCursor: null }, correlationId: 'last' });
    const view = render(await results(boundQuery(buyer, { cursor })));
    const next = renderedQuery('صفحهٔ بعد', '/marketplace');
    expect(next).toEqual(boundQuery(buyer, { cursor: nextCursor }));
    expect(renderedQuery('شیلنگ مدل 26', '/marketplace/PRD_26')).toEqual(
      boundQuery(buyer, { cursor }),
    );
    view.rerender(await results(next));
    expect(screen.queryByText('شیلنگ مدل 26')).toBeNull();
    expect(screen.getByText('شیلنگ مدل 51')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();
    expect(screen.queryByText(/تعداد نتایج را افزایش دهید/)).toBeNull();
    expect(renderedQuery(/صفحهٔ اول/, '/marketplace')).toEqual({});
  });

  it.each([
    { items: [rankedProduct(25)], nextCursor: null },
    { items: [rankedProduct(26)] },
    { items: [rankedProduct(26)], nextCursor: 'bad&returnTo=/orders' },
  ])('withholds unverified continuation rows and links %#', async (data) => {
    jest.mocked(callGateway).mockResolvedValueOnce({ data, correlationId: 'trace-page' });
    render(await results(boundQuery(buyer, { ...applied, cursor })));
    expect(screen.getByText(/trace-page/)).toBeVisible();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it.each(['', 'bad&returnTo=/orders', ` ${cursor}`, [cursor, cursor]].map((value) => ({ value })))(
    'rejects malformed or repeated continuation input %# before reading the catalogue',
    async ({ value }) => {
      render(await results(boundQuery(buyer, { ...applied, cursor: value })));
      expect(callGateway).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(/پیوند این صفحه معتبر نیست/);
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.getAllByRole('link')).toHaveLength(1);
      expect(renderedQuery(/صفحهٔ اول/, '/marketplace')).toEqual(boundQuery(buyer, applied));
    },
  );

  it('clears stale results on a rejected cursor and lets the buyer restart explicitly', async () => {
    const view = render(await results(boundQuery(buyer, applied)));
    jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(400, 'trace-cursor'));
    view.rerender(await results(boundQuery(buyer, { ...applied, cursor })));
    expect(screen.getByText(/trace-cursor/)).toBeVisible();
    expect(screen.getByText(/پیوند این صفحه معتبر نیست/)).toBeVisible();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(callGateway).toHaveBeenCalledTimes(2);
    const restart = renderedQuery(/صفحهٔ اول/, '/marketplace');
    expect(restart).toEqual(boundQuery(buyer, applied));
    view.rerender(await results(restart));
    expect(jest.mocked(callGateway).mock.calls[2][0].path).toBe(
      `/v1/products?${new URLSearchParams(search)}`,
    );
  });

  it('retries a transient continuation failure without stale results or retry state in comparisons', async () => {
    const gateway = jest.mocked(callGateway);
    const view = render(await results(boundQuery(buyer, applied)));
    gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'trace-later'));
    const continued = boundQuery(buyer, { ...applied, cursor });
    view.rerender(await results(continued));
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getAllByRole('link')).toHaveLength(1);
    const retry = renderedRetry();
    expect(retry).toEqual({ ...continued, retryContext: expect.any(String) });
    expect(submittedSearch()).toEqual(boundQuery(buyer, applied));
    gateway.mockResolvedValueOnce({
      data: { items: matches.slice(25), nextCursor: null },
      correlationId: 'fresh',
    });
    view.rerender(await results(retry));
    expect(gateway).toHaveBeenCalledTimes(3);
    for (const [request] of gateway.mock.calls.slice(1)) {
      expect(request.path).toBe(`/v1/products?${new URLSearchParams({ ...search, cursor })}`);
      expect(request.method ?? 'GET').toBe('GET');
    }
    expect(screen.queryByText('شیلنگ مدل 1')).toBeNull();
    expect(screen.queryByRole('link', { name: /تلاش دوباره/ })).toBeNull();
    expect(renderedQuery('شیلنگ مدل 26', '/marketplace/PRD_26')).toEqual(continued);
  });

  it('retries the same Persian catalogue search once by GET from the rendered link', async () => {
    jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(503, 'trace-search'));
    const search = {
      ...filters,
      q: 'پیچ‌گوشتی + مهره & واشر',
      category: 'قطعات یدکی',
      limit: '50',
    };
    const initial = boundQuery(buyer, {
      ...search,
      q: `  ${search.q}  `,
      quantity: '۱۵',
      csrfToken: 'untrusted',
      idempotencyKey: 'ignored',
      offerId: 'OFR_1',
      returnTo: '/orders',
    });
    const view = render(await results(initial));
    expect(screen.getByText(/trace-search/)).toBeVisible();
    expect(screen.getByRole('form')).toHaveAttribute('method', 'get');
    expect(screen.queryByRole('table')).toBeNull();
    const retry = renderedRetry();
    expect(retry).toEqual({
      ...search,
      quantity: '15',
      ctx: initial.ctx,
      retryContext: expect.any(String),
    });
    expect(await axe(view.container)).toHaveNoViolations();
    expect(callGateway).toHaveBeenCalledTimes(1);
    view.unmount();

    render(await results(retry));
    expect(callGateway).toHaveBeenCalledTimes(2);
    for (const [request] of jest.mocked(callGateway).mock.calls) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(request).not.toHaveProperty('body');
      expect(request).not.toHaveProperty('idempotencyKey');
      expect(request.path).toBe(`/v1/products?${new URLSearchParams(search)}`);
      expect(credentialHeaders(request.credential)['x-organization-id']).toBe(buyer.organizationId);
    }
    expect(screen.getByRole('searchbox', { name: 'جست‌وجو' })).toHaveValue(search.q);
    expect(screen.getByRole('searchbox', { name: 'دسته' })).toHaveValue(search.category);
    expect(screen.getByRole('combobox', { name: 'تعداد نتایج' })).toHaveValue(search.limit);
    expect(renderedQuery('شیلنگ مدل 1', '/marketplace/PRD_1')).toEqual(
      boundQuery(buyer, { ...search, quantity: '15' }),
    );
    expect(screen.queryByRole('link', { name: /تلاش دوباره/ })).toBeNull();
  });

  it.each([408, 429, 500, 502])(
    'omits invalid and ambiguous options from a %i retry',
    async (status) => {
      jest
        .mocked(callGateway)
        .mockRejectedValueOnce(new GatewayRequestError(status, 'trace-default'));
      const initial = boundQuery(buyer, {
        q: ' ',
        category: '',
        sort: 'bad',
        limit: ['50', '100'],
      });
      render(await results(initial));
      expect(renderedRetry()).toEqual({ ctx: initial.ctx, retryContext: expect.any(String) });
    },
  );

  it('drops the previous search if the retry marker has been altered', async () => {
    jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(503, 'trace-retry'));
    const view = render(await results(boundQuery(buyer, { ...filters, quantity: '5' })));
    const retry = renderedRetry();
    view.unmount();
    render(await results({ ...retry, retryContext: `x${retry.retryContext}` }));
    expect(jest.mocked(callGateway).mock.calls[1][0].path).toBe('/v1/products');
    expect(screen.getAllByRole('link')[0]).toHaveAttribute('href', '/marketplace/PRD_1');
  });

  it.each([
    ['buyer', { subject: 'USR_2' }],
    ['login', { csrfToken: 'new-login' }],
    ['organization', { organizationId: 'ORG_OTHER', accessToken: actingAccessToken('ORG_OTHER') }],
  ] as const)('drops the rendered retry filters after switching %s', async (_, change) => {
    jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(504, 'trace-switch'));
    const view = render(
      await results(boundQuery(buyer, { ...filters, limit: '100', quantity: '5', cursor })),
    );
    const retry = renderedRetry();
    expect(retry.cursor).toBe(cursor);
    view.unmount();
    const current = { ...buyer, ...change };
    jest.mocked(currentSession).mockResolvedValue(current);
    render(await results(retry));
    const [{ path, credential }] = jest.mocked(callGateway).mock.calls[1];
    expect(path).toBe('/v1/products');
    expect(credentialHeaders(credential)['x-organization-id']).toBe(current.organizationId);
    expect(screen.getByRole('searchbox', { name: 'جست‌وجو' })).toHaveValue('');
    expect(screen.getByRole('textbox', { name: /تعداد درخواستی/ })).toHaveValue('');
    expect(screen.getAllByRole('link')[0]).toHaveAttribute('href', '/marketplace/PRD_1');
  });

  it.each([
    { q: 'ک'.repeat(201) },
    { category: 'ک'.repeat(101) },
    { q: ['الف', 'ب'] },
    { q: 'الف\u202e' },
    { category: 'الف\nب' },
  ])('rejects invalid search text before a lookup or retry %#', async (input) => {
    render(await results(boundQuery(buyer, input)));
    expect(screen.getByRole('alert')).toHaveTextContent('عبارت جست‌وجو یا دسته معتبر نیست');
    expect(screen.queryByRole('link')).toBeNull();
    expect(callGateway).not.toHaveBeenCalled();
  });

  it.each([
    [400, 'درخواست دریافت فهرست کالا و خدمت پذیرفته نشد.'],
    [401, 'درخواست دریافت فهرست کالا و خدمت پذیرفته نشد.'],
    [403, 'دسترسی ندارید'],
    [404, 'فهرستی یافت نشد'],
    [422, 'درخواست دریافت فهرست کالا و خدمت پذیرفته نشد.'],
  ] as const)('offers no retry for a %i response', async (status, message) => {
    jest.mocked(callGateway).mockRejectedValueOnce(new GatewayRequestError(status, 'trace-reject'));
    render(await results(boundQuery(buyer, filters)));
    expect(screen.getByText(message)).toBeVisible();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it.each(['50', '100'])('expands 25 to %s through the bound search form', async (limit) => {
    const initial = boundQuery(buyer, filters);
    const view = render(await results(initial));
    const select = screen.getByRole('combobox', { name: 'تعداد نتایج' });
    expect(select).toHaveValue('25');
    expect(screen.getAllByRole('link')).toHaveLength(25);
    expect(screen.queryByText('شیلنگ مدل 26')).toBeNull();
    expect(screen.getByText(/حداکثر ۱۰۰ نتیجه/)).toBeVisible();
    expect(screen.getByText(/تعداد نتایج را افزایش دهید/)).toBeVisible();
    fireEvent.change(select, { target: { value: limit } });
    const submitted = submittedSearch();
    expect(submitted).toEqual({ ...initial, limit, quantity: '' });
    view.rerender(await results(submitted));

    const [{ path, credential }] = jest.mocked(callGateway).mock.calls[1];
    expect(path).toBe(`/v1/products?${new URLSearchParams({ ...filters, limit })}`);
    expect(credentialHeaders(credential)['x-organization-id']).toBe(buyer.organizationId);
    expect(screen.getByRole('combobox', { name: 'تعداد نتایج' })).toHaveValue(limit);
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(26);
    expect(screen.queryByText(/تعداد نتایج را افزایش دهید/)).toBeNull();
    expect(links[25]).toHaveTextContent('شیلنگ مدل 26');
    expect(renderedQuery('شیلنگ مدل 26', '/marketplace/PRD_26')).toEqual(
      boundQuery(buyer, { ...filters, limit }),
    );
  });

  it('suggests narrowing the search when the ranked results reach the cap', async () => {
    jest.mocked(callGateway).mockResolvedValueOnce({
      data: { items: Array.from({ length: 100 }, (_, index) => rankedProduct(index + 1)) },
      correlationId: 'test-cap',
    });
    render(await results(boundQuery(buyer, { ...filters, limit: '100' })));
    expect(screen.getByText('شیلنگ مدل 100')).toBeVisible();
    expect(screen.getByText(/واژهٔ جست‌وجو یا دسته را دقیق‌تر کنید/)).toBeVisible();
    expect(screen.queryByText(/تعداد نتایج را افزایش دهید/)).toBeNull();
  });

  it.each(['0', '26', '101', '050', '50.0', '100x', ['50', '100']].map((limit) => ({ limit })))(
    'uses the API default for invalid limit $limit',
    async ({ limit }) => {
      render(await results(boundQuery(buyer, { limit })));
      expect(jest.mocked(callGateway).mock.calls[0][0].path).toBe('/v1/products');
      expect(screen.getByRole('combobox', { name: 'تعداد نتایج' })).toHaveValue('25');
      expect(screen.queryByText('شیلنگ مدل 26')).toBeNull();
    },
  );

  it('binds quantity alone and takes both minima only from eligible third parties', async () => {
    const cheaper = { ...OFFER, unitPriceMinor: '100000', leadTimeDays: 1 };
    const offers = [
      OFFER,
      { ...OFFER, id: 'FAST', unitPriceMinor: '400000', leadTimeDays: 2 },
      { ...OFFER, id: 'SHORT', availableQuantity: 14, leadTimeDays: 2 },
      { ...cheaper, id: 'OWN', supplierOrganizationId: buyer.organizationId },
      { ...cheaper, id: 'UNKNOWN', supplierQualification: 'UNAVAILABLE' },
    ];
    jest.mocked(callGateway).mockResolvedValueOnce({
      data: { items: [{ ...PRODUCT, offers }] },
      correlationId: 'quantity',
    });
    const query = boundQuery(buyer, { quantity: '۱۵' });
    render(await results(query));
    expect(screen.getByRole('table')).toHaveTextContent(formatMoney(300000n));
    expect(screen.getByRole('table')).toHaveTextContent('۲ روز');
    expect(screen.getByRole('link', { name: PRODUCT.name }).closest('tr')).toHaveTextContent(
      SPLIT_TERMS,
    );
    expect(screen.getByRole('link')).toHaveAttribute(
      'href',
      `/marketplace/PRD_1?quantity=15&ctx=${query.ctx}`,
    );
  });

  it('recognizes a joint leader tied on both terms and ignores a cheaper shortfall', async () => {
    const offers = [
      OFFER,
      { ...OFFER, id: 'FAST', unitPriceMinor: '400000', leadTimeDays: 2 },
      { ...OFFER, id: 'JOINT', leadTimeDays: 2 },
      { ...OFFER, id: 'SHORT', unitPriceMinor: '100000', availableQuantity: 14 },
    ];
    jest.mocked(callGateway).mockResolvedValueOnce({
      data: { items: [{ ...PRODUCT, offers }] },
      correlationId: 'tied-terms',
    });

    render(await results(boundQuery(buyer, { quantity: '۱۵' })));

    expect(screen.getByRole('cell', { name: formatMoney(300000n) })).toBeVisible();
    expect(screen.getByRole('cell', { name: '۲ روز' })).toBeVisible();
    expect(screen.queryByText(SPLIT_TERMS)).not.toBeInTheDocument();
  });

  it('distinguishes missing offers from insufficient offers in the visible rows', async () => {
    const insufficient = rankedProduct(2);
    jest.mocked(callGateway).mockResolvedValueOnce({
      data: {
        items: [
          PRODUCT,
          { ...insufficient, offers: [{ ...insufficient.offers[0], availableQuantity: 14 }] },
          { ...rankedProduct(3), offers: [] },
        ],
      },
      correlationId: 'mixed-quantity',
    });

    render(await results(boundQuery(buyer, { quantity: '۱۵' })));

    expect(
      screen.getByText(/در همین صفحه، ۱ محصول با پیشنهاد منطبق و ۱ محصول بدون پیشنهاد منطبق/),
    ).toHaveTextContent('وضعیت پیشنهاد برای ۱ محصول نامشخص است');
    expect(screen.queryByText(SPLIT_TERMS)).not.toBeInTheDocument();
  });

  it('counts duplicate IDs and mismatched products as unknown for the requested quantity', async () => {
    const insufficient = rankedProduct(2);
    const duplicate = rankedProduct(3);
    const mismatched = rankedProduct(4);
    jest.mocked(callGateway).mockResolvedValueOnce({
      data: {
        items: [
          PRODUCT,
          { ...insufficient, offers: [{ ...insufficient.offers[0], availableQuantity: 1 }] },
          {
            ...duplicate,
            offers: [...duplicate.offers, { ...duplicate.offers[0], unitPriceMinor: '1' }],
          },
          { ...mismatched, offers: [{ ...mismatched.offers[0], productId: PRODUCT.id }] },
        ],
      },
      correlationId: 'unknown-quantity',
    });

    render(await results(boundQuery(buyer, { quantity: '۲' })));

    const summary = screen.getByText(
      /در همین صفحه، ۱ محصول با پیشنهاد منطبق و ۱ محصول بدون پیشنهاد منطبق/,
    );
    expect(summary).toHaveAttribute('dir', 'rtl');
    expect(summary).toHaveTextContent('وضعیت پیشنهاد برای ۲ محصول نامشخص است');
    expect(screen.queryByText(SPLIT_TERMS)).not.toBeInTheDocument();
    expect(screen.getAllByRole('cell', { name: '—' })).toHaveLength(2);
    expect(screen.getByRole('cell', { name: 'ناموجود برای سفارش' })).toBeVisible();
    expect(screen.getByText(formatMoney(300000n))).toBeVisible();
  });

  it('counts only the returned window of a filtered quantity search', async () => {
    render(await results(boundQuery(buyer, { ...filters, quantity: '۱۶' })));

    expect(screen.getAllByRole('link')).toHaveLength(25);
    expect(screen.queryByText('شیلنگ مدل 26')).toBeNull();
    const region = screen.getByRole('group', { name: 'فهرست کالا و خدمت' });
    expect(region).toHaveAttribute('tabindex', '0');
    expect(region).toContainElement(screen.getByRole('table', { name: 'فهرست کالا و خدمت' }));
    expect(region).not.toContainElement(screen.getByText(/محصول بدون پیشنهاد منطبق/));
    expect(
      screen.getByText(/در همین صفحه، ۰ محصول با پیشنهاد منطبق و ۲۵ محصول بدون پیشنهاد منطبق/),
    ).toBeInTheDocument();
  });

  it('keeps a filtered empty quantity search distinct from rows without matches', async () => {
    jest.mocked(callGateway).mockResolvedValueOnce({
      data: { items: [] },
      correlationId: 'empty-quantity',
    });

    render(await results(boundQuery(buyer, { ...filters, quantity: '۱۵' })));

    expect(screen.getByText('چیزی با این جست‌وجو پیدا نشد')).toBeInTheDocument();
    expect(screen.queryByText(/محصول بدون پیشنهاد منطبق/)).toBeNull();
  });

  it.each(['0', '1.2', '۱۰۰۰۰۰۱', ['1', '2']].map((quantity) => ({ quantity })))(
    'withholds prices for invalid or ambiguous quantity $quantity',
    async ({ quantity }) => {
      render(await results(boundQuery(buyer, { quantity })));
      const message = 'تعداد درخواستی باید عددی صحیح از ۱ تا ۱۰۰۰۰۰۰ باشد.';
      const alert = screen.getByRole('alert');
      const input = screen.getByRole('textbox', { name: /تعداد درخواستی/ });
      expect(alert).toHaveTextContent(message);
      expect(input).toBeInvalid();
      expect(input).toHaveAttribute('aria-describedby', alert.id);
      expect(input).toHaveAccessibleDescription(message);
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.queryByRole('link')).toBeNull();
      expect(callGateway).not.toHaveBeenCalled();
    },
  );

  it('clears the quantity error reference after a valid search', async () => {
    const view = render(await results(boundQuery(buyer, { quantity: '۰' })));
    const errorId = screen.getByRole('alert').id;
    expect(screen.getByRole('textbox', { name: /تعداد درخواستی/ })).toHaveAttribute(
      'aria-describedby',
      errorId,
    );

    view.rerender(await results(boundQuery(buyer, { quantity: '۱۵' })));
    const input = screen.getByRole('textbox', { name: /تعداد درخواستی/ });
    expect(input).toHaveValue('15');
    expect(input).toBeValid();
    expect(input).not.toHaveAttribute('aria-describedby');
    expect(input).not.toHaveAccessibleDescription();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('table')).toBeVisible();
  });

  it.each([
    ['PRICE_ASC', ['PRD_2', 'PRD_1', 'PRD_3']],
    ['PRICE_DESC', ['PRD_1', 'PRD_2', 'PRD_3']],
    ['LEAD_TIME_ASC', ['PRD_1', 'PRD_2', 'PRD_3']],
  ] as const)(
    'ranks the displayed terms for %s without rounding or exceeding the order cap',
    async (sort, order) => {
      const items = [
        '9007199254740993',
        '9007199254740992',
        String(MAX_AMOUNT_MINOR / 2n + 1n),
      ].map((unitPriceMinor, index) => {
        const product = rankedProduct(index + 1);
        return { ...product, offers: [{ ...product.offers[0]!, unitPriceMinor }] };
      });
      jest.mocked(callGateway).mockResolvedValueOnce({ data: { items }, correlationId: 'rank' });
      const query = boundQuery(buyer, { sort, quantity: '2' });
      render(await results(query));
      expect(screen.getByText('ناموجود برای سفارش')).toBeVisible();
      expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
        order.map((id) => `/marketplace/${id}?sort=${sort}&quantity=2&ctx=${query.ctx}`),
      );
    },
  );

  it('keeps the scoped search and normalized quantity on every comparison link', async () => {
    const query = boundQuery(buyer, { ...filters, limit: '50', quantity: '۱۵' });
    render(await results(query));

    const expected = new URLSearchParams({
      ...filters,
      quantity: '15',
      limit: '50',
      ctx: String(query.ctx),
    });
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
      matches.map(({ id }) => `/marketplace/${id}?${expected}`),
    );
  });

  it('discards the expanded search after switching organizations', async () => {
    const other = {
      ...buyer,
      organizationId: 'ORG_OTHER',
      accessToken: actingAccessToken('ORG_OTHER'),
    };
    jest.mocked(currentSession).mockResolvedValue(other);
    render(await results(boundQuery(buyer, { ...filters, limit: '100', quantity: '5', cursor })));
    const [{ path, credential }] = jest.mocked(callGateway).mock.calls[0];
    expect(path).toBe('/v1/products');
    expect(credentialHeaders(credential)['x-organization-id']).toBe('ORG_OTHER');
    expect(screen.getByRole('combobox', { name: 'تعداد نتایج' })).toHaveValue('25');
    expect(screen.getByRole('textbox', { name: /تعداد درخواستی/ })).toHaveValue('');
    expect(screen.getAllByRole('link')[0]).toHaveAttribute('href', '/marketplace/PRD_1');
    expect(screen.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
      matches.slice(0, 25).map(({ id }) => `/marketplace/${id}`),
    );
  });

  it('withholds a response exceeding the requested window', async () => {
    jest.mocked(callGateway).mockResolvedValueOnce({
      data: { items: matches },
      correlationId: 'test-oversize',
    });
    render(await results(boundQuery(buyer, { limit: '25' })));
    expect(screen.getByText(/test-oversize/)).toBeVisible();
    expect(screen.getByText(/پاسخ فهرست کالا و خدمت معتبر نیست/)).toBeVisible();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('شیلنگ مدل 26')).toBeNull();
  });
});

describe('the marketplace search', () => {
  it('shows a row per product, linking to its compare page', () => {
    const { getByRole } = render(
      <MarketplaceScreen
        buyerOrganizationId="ORG_BUYER"
        demoMode="REAL"
        result={page()}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    expect(getByRole('link', { name: 'شیلنگ هیدرولیک صنعتی' })).toHaveAttribute(
      'href',
      '/marketplace/PRD_1',
    );
  });

  describe('starting price', () => {
    // These two prices differ by one rial but round to the same Number.
    const cheapest = { ...OFFER, unitPriceMinor: '9007199254740995' };
    const fastest = {
      ...OFFER,
      id: 'OFR_2',
      supplierOrganizationId: 'ORG_2',
      unitPriceMinor: '9007199254740996',
      leadTimeDays: 1,
    };
    const highest = {
      ...OFFER,
      id: 'OFR_3',
      supplierOrganizationId: 'ORG_3',
      unitPriceMinor: '10000000000000000',
      leadTimeDays: 9,
    };
    const unavailable = [
      { ...OFFER, id: 'OFR_4', availableQuantity: 0, leadTimeDays: 0 },
      { ...OFFER, id: 'OFR_5', availableQuantity: 2, minimumQuantity: 3, leadTimeDays: 0 },
      {
        ...OFFER,
        id: 'OFR_6',
        availableQuantity: 1_000_001,
        minimumQuantity: 1_000_001,
        leadTimeDays: 0,
      },
    ];
    const transport = globalFetchStub();
    const send = jest.fn();

    beforeEach(() => {
      send.mockClear();
      transport.replace(send);
    });
    afterEach(transport.restore);

    function expectPrice(offers: Offer[], price: string, sort?: ProductSearchQuery['sort']): void {
      const { getByRole } = render(
        <MarketplaceScreen
          buyerOrganizationId="ORG_BUYER"
          demoMode="REAL"
          result={page({ items: [{ ...PRODUCT, offers }] })}
          query={{ context: TEST_CONTEXT, sort }}
        />,
      );
      expect(getByRole('cell', { name: price })).toBeInTheDocument();
      expect(send).not.toHaveBeenCalled();
    }

    it('takes price and delivery minima independently from offers that can meet the minimum', () => {
      expectPrice(
        [...unavailable, fastest, { ...cheapest, minimumQuantity: 15 }],
        formatMoney(cheapest.unitPriceMinor),
      );
      expect(screen.getByRole('cell', { name: '۱ روز' })).toBeInTheDocument();
    });

    it.each(['SUSPENDED', 'EXPIRED', 'UNKNOWN', 'UNAVAILABLE'])(
      'keeps %s in the comparison count without advertising its price or lead time',
      (supplierQualification) => {
        const excluded = { ...cheapest, supplierQualification, leadTimeDays: 0 };
        expectPrice([excluded, fastest, highest], formatMoney(fastest.unitPriceMinor));
        expect(screen.getByRole('cell', { name: '۱ روز' })).toBeInTheDocument();
        expect(screen.getByRole('cell', { name: '۳' })).toBeInTheDocument();
      },
    );

    it('shows no order terms if no seller was verified', () => {
      expectPrice([{ ...cheapest, supplierQualification: 'UNAVAILABLE' }], 'ناموجود برای سفارش');
      expect(screen.queryByText('۵ روز')).not.toBeInTheDocument();
    });

    const excessive = {
      ...OFFER,
      unitPriceMinor: '5000000000000000000',
      minimumQuantity: 2,
      leadTimeDays: 0,
    };
    it('excludes an overflowing minimum from both starting price and delivery', () => {
      const single = { ...OFFER, id: 'OFR_2', unitPriceMinor: '6000000000000000000' };
      expectPrice([excessive, single], formatMoney(single.unitPriceMinor));
      expect(screen.getByRole('cell', { name: '۵ روز' })).toBeInTheDocument();
    });

    it('keeps an exact maximum total eligible for the starting price', () => {
      const unitPriceMinor = String(MAX_AMOUNT_MINOR / 7n);
      expectPrice([{ ...OFFER, unitPriceMinor, minimumQuantity: 7 }], formatMoney(unitPriceMinor));
    });

    it('shows no price or delivery promise when every offer is unavailable', () => {
      expectPrice([...unavailable, { ...excessive, id: 'OFR_7' }], 'ناموجود برای سفارش');
      expect(screen.queryByText(/ریال|روز/)).not.toBeInTheDocument();
    });

    it('validates unavailable rows before calculating a price', () => {
      expectPrice([cheapest, { ...unavailable[0], unitPriceMinor: '12.5' }], '—');
    });

    it.each([
      { sort: 'PRICE_ASC', offers: [cheapest, fastest, highest] },
      { sort: 'PRICE_DESC', offers: [highest, fastest, cheapest] },
      { sort: 'LEAD_TIME_ASC', offers: [fastest, cheapest, highest] },
    ] as const)('shows the exact minimum for $sort', ({ sort, offers }) => {
      expectPrice([...offers], formatMoney(cheapest.unitPriceMinor), sort);
      expect(screen.getByText(SPLIT_TERMS)).toBeVisible();
    });

    it.each([
      { sort: 'PRICE_ASC', offers: [cheapest, highest], expected: ['PRD_1', 'PRD_2'] },
      { sort: 'PRICE_DESC', offers: [highest, cheapest], expected: ['PRD_2', 'PRD_1'] },
      { sort: 'LEAD_TIME_ASC', offers: [cheapest, highest], expected: ['PRD_2', 'PRD_1'] },
    ] as const)(
      'keeps the catalogue rank and opens comparison with $sort',
      ({ sort, offers, expected }) => {
        const mixed = { ...PRODUCT, offers: [...offers] };
        const other = {
          ...PRODUCT,
          id: 'PRD_2',
          name: 'واشر گیربکس',
          offers: [{ ...fastest, productId: 'PRD_2' }],
        };
        const items = sort === 'PRICE_ASC' ? [mixed, other] : [other, mixed];
        const search = { q: 'قطعه', category: 'PARTS', sort };
        const { getAllByRole, getByRole } = render(
          <MarketplaceScreen
            buyerOrganizationId="ORG_BUYER"
            demoMode="REAL"
            result={page({ items })}
            query={{ context: TEST_CONTEXT, ...search }}
          />,
        );
        const params = new URLSearchParams({ ...search, ctx: TEST_CONTEXT });
        expect(getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
          expected.map((id) => `/marketplace/${id}?${params}`),
        );
        expect(getByRole('columnheader', { name: 'شروع قیمت' })).toBeInTheDocument();
        expect(getByRole('link', { name: mixed.name }).closest('tr')).toHaveTextContent(
          formatMoney(cheapest.unitPriceMinor),
        );
        expect(send).not.toHaveBeenCalled();
      },
    );

    it('recomputes both minima for the acting buyer without dropping comparison rows', () => {
      const offers = [cheapest, fastest];
      const result = page({ items: [{ ...PRODUCT, offers }] });
      const view = (buyerOrganizationId: string) => (
        <MarketplaceScreen
          buyerOrganizationId={buyerOrganizationId}
          demoMode="REAL"
          result={result}
          query={{ context: TEST_CONTEXT }}
        />
      );
      const { rerender, getByRole } = render(view(cheapest.supplierOrganizationId));
      expect(getByRole('cell', { name: formatMoney(fastest.unitPriceMinor) })).toBeInTheDocument();
      expect(getByRole('cell', { name: '۱ روز' })).toBeInTheDocument();
      expect(getByRole('cell', { name: '۲' })).toBeInTheDocument();
      rerender(view(fastest.supplierOrganizationId));
      expect(getByRole('cell', { name: formatMoney(cheapest.unitPriceMinor) })).toBeInTheDocument();
      expect(getByRole('cell', { name: '۵ روز' })).toBeInTheDocument();
      expect(getByRole('cell', { name: '۲' })).toBeInTheDocument();
      expect(send).not.toHaveBeenCalled();
    });

    it.each([
      { kind: 'SERVICE', buyer: 'ORG_BUYER' },
      { kind: 'UNKNOWN', buyer: 'ORG_BUYER' },
      { kind: 'GOOD', buyer: OFFER.supplierOrganizationId },
      { kind: 'GOOD', buyer: null },
    ])('keeps $kind comparable without quoting a direct order for $buyer', ({ kind, buyer }) => {
      render(
        <MarketplaceScreen
          buyerOrganizationId={buyer}
          demoMode="REAL"
          result={page({ items: [{ ...PRODUCT, kind }] })}
          query={{ context: TEST_CONTEXT }}
        />,
      );
      expect(screen.getByRole('link', { name: PRODUCT.name })).toHaveAttribute(
        'href',
        '/marketplace/PRD_1',
      );
      expect(screen.getByRole('cell', { name: 'ناموجود برای سفارش' })).toBeInTheDocument();
      expect(screen.getByRole('cell', { name: '۱' })).toBeInTheDocument();
      expect(screen.queryByText(formatMoney(OFFER.unitPriceMinor))).not.toBeInTheDocument();
      expect(screen.queryByText('۵ روز')).not.toBeInTheDocument();
      expect(send).not.toHaveBeenCalled();
    });

    it.each(['0', '0000'])('advertises neither price nor delivery for %s', (unitPriceMinor) => {
      expectPrice([{ ...OFFER, unitPriceMinor }], 'ناموجود برای سفارش');
      expect(screen.queryByText(/ریال|روز/)).not.toBeInTheDocument();
    });

    it('keeps zero prices in the count while advertising only the payable alternative', () => {
      expectPrice(
        [{ ...OFFER, unitPriceMinor: '0000', leadTimeDays: 0 }, fastest],
        formatMoney(fastest.unitPriceMinor),
      );
      expect(screen.getByRole('cell', { name: '۱ روز' })).toBeInTheDocument();
      expect(screen.getByRole('cell', { name: '۲' })).toBeInTheDocument();
    });

    it.each([
      { reason: 'no offers', offers: [] },
      { reason: 'a fractional price', offers: [OFFER, { ...fastest, unitPriceMinor: '12.5' }] },
      { reason: 'a duplicate ID', offers: [OFFER, { ...fastest, id: OFFER.id }] },
      { reason: 'another product', offers: [OFFER, { ...fastest, productId: 'PRD_2' }] },
    ])('shows a dash for $reason', ({ offers }) => {
      expectPrice(offers, '—');
    });
  });

  it('translates the kind without translating the data', () => {
    const { getByRole } = render(
      <MarketplaceScreen
        buyerOrganizationId="ORG_BUYER"
        demoMode="REAL"
        result={page()}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    const row = getByRole('row', { name: /شیلنگ هیدرولیک صنعتی/ });
    expect(row).toHaveTextContent('کالا');
  });

  it('says something different when a search matched nothing', () => {
    const empty = page({ items: [] });

    const unfiltered = render(
      <MarketplaceScreen
        buyerOrganizationId="ORG_BUYER"
        demoMode="REAL"
        result={empty}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    expect(unfiltered.getByText('هنوز کالا یا خدمتی عرضه نشده')).toBeInTheDocument();

    const filtered = render(
      <MarketplaceScreen
        buyerOrganizationId="ORG_BUYER"
        demoMode="REAL"
        result={empty}
        query={{ context: TEST_CONTEXT, q: 'nothing' }}
      />,
    );
    expect(filtered.getByText('چیزی با این جست‌وجو پیدا نشد')).toBeInTheDocument();
  });

  it('renders a refusal as a refusal and an outage as an outage', () => {
    const forbidden = render(
      <MarketplaceScreen
        buyerOrganizationId="ORG_BUYER"
        demoMode="REAL"
        result={{ kind: 'FORBIDDEN' }}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    expect(forbidden.getByText('دسترسی ندارید')).toBeInTheDocument();

    const down = render(
      <MarketplaceScreen
        buyerOrganizationId="ORG_BUYER"
        demoMode="REAL"
        result={{ kind: 'UNAVAILABLE', status: 503, correlationId: 'COR_9' }}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    expect(down.getByText(/COR_9/)).toBeInTheDocument();
  });

  it('searches through the URL, with no javascript', () => {
    const { getByRole } = render(
      <MarketplaceScreen
        buyerOrganizationId="ORG_BUYER"
        demoMode="REAL"
        result={page()}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    const form = getByRole('form', { name: 'جست‌وجوی کالا و خدمت' });
    expect(form).toHaveAttribute('method', 'get');
    expect(form).toHaveAttribute('action', '/marketplace');
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <MarketplaceScreen
        buyerOrganizationId="ORG_BUYER"
        demoMode="REAL"
        result={page()}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the marketplace search: «حالت نمایشی» (Q-14)', () => {
  it('is drawn when the provider is simulated', () => {
    const view = render(
      <MarketplaceScreen
        buyerOrganizationId="ORG_BUYER"
        result={page()}
        query={{ context: TEST_CONTEXT }}
        demoMode="SIMULATED"
      />,
    );
    expect(view.getByText('حالت نمایشی')).toBeInTheDocument();
  });

  it('is absent when it is not', () => {
    const view = render(
      <MarketplaceScreen
        buyerOrganizationId="ORG_BUYER"
        result={page()}
        query={{ context: TEST_CONTEXT }}
        demoMode="REAL"
      />,
    );
    expect(view.queryByText('حالت نمایشی')).toBeNull();
  });
});
