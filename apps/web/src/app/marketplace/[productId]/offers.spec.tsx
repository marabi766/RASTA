import type { ReactNode } from 'react';
import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { fireEvent, render, within } from '@testing-library/react';
import type { DemoMode } from '@/lib/demo-mode';
import { axe } from 'jest-axe';

import { OffersScreen } from './OffersScreen';
import { submitPlaceOrder } from './place-order-actions';
import ProductOffersPage from './page';
import MarketplacePage from '../page';
import { mintReviewFocus } from '../offers/stock-focus';
import SupplierPage from '@/app/suppliers/[id]/page';
import { formatMoney } from '@/lib/format';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { offerStampField } from '@/lib/place-order-fields';
import { currentSession } from '@/server/current-session';
import { drawnOffer } from '@/server/offer-stamp';
import type { WebSession } from '@/server/session';
import { isBoundSubmissionId } from '@/server/submission';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import type { Offer, OffersPage, Product, ReadResult } from '@/server/marketplace';
import type { SupplierSummary } from '@/server/suppliers';
import { boundQuery, TEST_CONTEXT } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
// SupplierPage also imports inventory actions. Keep the Next server cache out of jsdom.
jest.mock('next/navigation', () => ({
  ...jest.requireActual<typeof import('next/navigation')>('next/navigation'),
  useRouter: () => ({ replace: jest.fn(), refresh: jest.fn() }),
}));
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@/server/unresolved-request', () => ({
  readUnresolved: jest.fn().mockResolvedValue({ kind: 'NONE' }),
}));
jest.mock('./place-order-actions', () => ({ submitPlaceOrder: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));

/**
 * The offer-comparison screen, in every state the two independent reads it
 * composes can put it in. Mirrors `DossierScreen`'s own spec: a product read
 * and an offers read are unrelated, so each of their states is exercised on
 * its own rather than assumed to succeed together.
 */

const OFFER: Offer = {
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

const PRODUCT: Product = {
  id: 'PRD_1',
  sku: 'SKU-1',
  name: 'شیلنگ هیدرولیک صنعتی',
  description: null,
  category: 'PARTS',
  kind: 'GOOD',
  unit: 'عدد',
  offers: [],
};

function render_(
  product: ReadResult<Product> = { kind: 'OK', data: PRODUCT },
  offers: ReadResult<OffersPage> = { kind: 'OK', data: { items: [OFFER] } },
  demoMode: DemoMode = 'REAL',
) {
  return render(
    <OffersScreen
      context={TEST_CONTEXT}
      product={product}
      offers={offers}
      productId="PRD_1"
      sort="PRICE_ASC"
      demoMode={demoMode}
    />,
  );
}

describe('the product header', () => {
  it('keeps the product code and unit readable next to Persian text', () => {
    const { getByRole, getByText } = render_({
      kind: 'OK',
      data: { ...PRODUCT, name: 'قطعه \u202eAB-12', unit: '\u202eBOX-10' },
    });
    expect(getByRole('heading', { level: 1 })).toHaveTextContent('قطعه AB-12');
    for (const text of ['قطعه AB-12', 'PARTS', 'BOX-10']) {
      expect(getByText(text, { selector: 'bdi' })).toHaveAttribute('dir', 'auto');
    }
  });

  it('shows the product’s own name and unit', () => {
    const { getByText } = render_();
    expect(getByText('شیلنگ هیدرولیک صنعتی')).toBeInTheDocument();
    expect(getByText(/عدد/)).toBeInTheDocument();
  });

  it('answers a missing product the same way it answers somebody else’s', () => {
    const { getByText } = render_({ kind: 'NOT_FOUND' });
    expect(getByText('این کالا یا خدمت پیدا نشد')).toBeInTheDocument();
  });

  it('renders a refusal as a refusal and an outage as an outage', () => {
    const forbidden = render_({ kind: 'FORBIDDEN' });
    expect(forbidden.getByText('دسترسی ندارید')).toBeInTheDocument();

    const down = render_({ kind: 'UNAVAILABLE', status: 503, correlationId: 'COR_9' });
    expect(down.getByText(/COR_9/)).toBeInTheDocument();
  });
});

describe('the offers table', () => {
  it.each(['product', 'offers'] as const)(
    'allows reloading malformed %s data without showing prices',
    (read) => {
      const failure = { kind: 'MALFORMED', correlationId: 'invalid-read' } as const;
      const view = read === 'product' ? render_(failure) : render_(undefined, failure);
      expect(view.getByRole('alert')).toHaveTextContent('invalid-read');
      expect(view.getByRole('link', { name: /تلاش دوباره/ })).toBeInTheDocument();
      expect(view.queryByRole('table')).toBeNull();
    },
  );

  it('keeps prices and lead times with the reason each offer is unavailable', () => {
    const items = [
      { ...OFFER, availableQuantity: 0 },
      { ...OFFER, id: 'OFR_2', minimumQuantity: 16 },
      { ...OFFER, id: 'OFR_3', minimumQuantity: 1_000_001, availableQuantity: 1_000_001 },
    ];
    const { getByText } = render_(undefined, { kind: 'OK', data: { items } });
    for (const reason of ['ناموجود', 'موجودی کمتر از حداقل سفارش', 'حداقل سفارش بیش از سقف مجاز']) {
      const row = getByText(reason).closest('tr');
      expect(row).toHaveTextContent(formatMoney(OFFER.unitPriceMinor));
      expect(row).toHaveTextContent('۵ روز');
    }
  });

  it('discloses price and delivery alongside an over-limit minimum', () => {
    const offer = { ...OFFER, unitPriceMinor: '5000000000000000000', minimumQuantity: 2 };
    const { getByText } = render_(undefined, { kind: 'OK', data: { items: [offer] } });
    const row = getByText('مبلغ حداقل سفارش از سقف مجاز بیشتر است').closest('tr');
    expect(row).toHaveTextContent(formatMoney(offer.unitPriceMinor));
    expect(row).toHaveTextContent('۵ روز');
  });

  it('lists a supplier’s price, quantity and lead time', () => {
    const { getByText } = render_();
    expect(getByText(formatMoney(OFFER.unitPriceMinor))).toBeInTheDocument();
    expect(getByText('ORG_9')).toBeInTheDocument();
  });

  it('keeps comparison terms visible without turning a malformed ID into a fragment target', () => {
    const items = [{ ...OFFER, id: 'OFR_1#other' }];
    const { getByText } = render_(undefined, { kind: 'OK', data: { items } });
    const row = getByText(formatMoney(OFFER.unitPriceMinor)).closest('tr');
    expect(row).not.toHaveAttribute('id');
  });

  it('writes quantities and lead time in Persian digits (L5-09)', () => {
    // The offer arrived as 15, 1 and 5 — Latin, as the API sends every number.
    const { getByText } = render_();
    expect(getByText('۱۵')).toBeInTheDocument();
    expect(getByText('۱')).toBeInTheDocument();
    expect(getByText('۵ روز')).toBeInTheDocument();
  });

  it('never renders the qualification as a check nobody performed', () => {
    // No directory answer was passed: the badge is «نامشخص», not «واجد صلاحیت».
    const { getByText, queryByText, container } = render_();
    expect(getByText('وضعیت نامشخص')).toBeInTheDocument();
    expect(queryByText('واجد صلاحیت')).toBeNull();
    // Neutral (task 248 wording rule): no verdict on the supplier, no promise that it will change.
    expect(container.textContent).not.toMatch(/هنوز|فعال نیست|رد شد|فاقد صلاحیت|بی‌صلاحیت/);
  });

  it('shows an empty offer list as empty, not as an error', () => {
    const { getByText } = render_(
      { kind: 'OK', data: PRODUCT },
      { kind: 'OK', data: { items: [] } },
    );
    expect(getByText('هیچ پیشنهادی منتشر نشده')).toBeInTheDocument();
  });

  it('does not render the offers section at all when the product itself was not found', () => {
    const { queryByRole } = render_({ kind: 'NOT_FOUND' });
    expect(queryByRole('form', { name: 'ترتیب پیشنهادها' })).toBeNull();
  });

  it('offers the sort control through the URL, with no javascript', () => {
    const { getByRole } = render_();
    const form = getByRole('form', { name: 'ترتیب پیشنهادها' });
    expect(form).toHaveAttribute('method', 'get');
    expect(form).toHaveAttribute('action', '/marketplace/PRD_1');
  });

  it('has no accessibility violations', async () => {
    const { container } = render_();
    expect(await axe(container)).toHaveNoViolations();
  });
});

function buyerSession(organizationId = 'ORG-BUYER'): WebSession {
  return {
    subject: 'user-test',
    username: 'buyer',
    organizationId,
    csrfToken: 'test-csrf',
    accessToken: actingAccessToken(organizationId, ['PROCUREMENT_USER']),
    refreshToken: 'test-refresh',
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    issuedAt: Math.floor(Date.now() / 1000),
  };
}

const SELLER: SupplierSummary = {
  id: 'SUP_9',
  organizationId: 'ORG-SELLER',
  displayName: 'بازرگانی البرز',
  status: 'ACTIVE',
  capabilities: ['GOODS_SUPPLY'],
  qualifiedFor: ['GOODS_SUPPLY'],
  registeredAt: '2026-08-01T08:00:00.000Z',
};

const RIVAL: SupplierSummary = {
  ...SELLER,
  id: 'SUP_10',
  organizationId: 'ORG-RIVAL',
  displayName: 'بازرگانی زاگرس',
};

const CATALOGUE_OFFER: Offer = {
  ...OFFER,
  supplierOrganizationId: SELLER.organizationId,
  supplierQualification: 'QUALIFIED',
};

const SELLER_RECORD = {
  data: { ...SELLER, registeredBy: 'USR_A', qualifications: [], suspensions: [] },
  correlationId: 'supplier',
};

const FILTERS = { q: 'شیلنگ + مهره & واشر #۱', category: 'قطعات یدکی', limit: '50' };
const CURSOR = `PRD_50.${'c'.repeat(64)}`;

function mockReads(
  failure?: { read: 'product' | 'offers' | 'directory'; status: number },
  {
    offers = [CATALOGUE_OFFER],
    suppliers = [SELLER],
  }: {
    offers?: readonly Offer[];
    suppliers?: readonly SupplierSummary[];
  } = {},
): void {
  const gateway = jest.mocked(callGateway);
  if (failure?.read === 'product') {
    gateway.mockRejectedValueOnce(new GatewayRequestError(failure.status, 'product-failure'));
  } else {
    gateway.mockResolvedValueOnce({ data: PRODUCT, correlationId: 'product' });
  }
  if (failure?.read === 'offers') {
    gateway.mockRejectedValueOnce(new GatewayRequestError(failure.status, 'offers-failure'));
  } else {
    gateway.mockResolvedValueOnce({
      data: { items: offers },
      correlationId: 'offers',
    });
  }
  gateway.mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure' });
  if (failure?.read === 'directory') {
    gateway.mockRejectedValueOnce(new GatewayRequestError(failure.status, 'directory-failure'));
  } else if (failure?.read !== 'offers') {
    gateway.mockResolvedValueOnce({
      data: { items: suppliers, nextCursor: null, hasMore: false },
      correlationId: 'directory',
    });
  }
}

async function readPage(
  buyer: WebSession,
  productId: string,
  query: Record<string, string | string[] | undefined>,
): Promise<ReturnType<typeof render>> {
  jest.mocked(currentSession).mockResolvedValueOnce(buyer);
  const page = await ProductOffersPage({
    params: Promise.resolve({ productId }),
    searchParams: Promise.resolve(query),
  });
  return render(<>{(page.props as { children: ReactNode }).children}</>);
}

async function readCatalogue(
  viewer: WebSession,
  query: Record<string, string | string[] | undefined>,
): Promise<ReturnType<typeof render>> {
  jest.mocked(currentSession).mockResolvedValueOnce(viewer);
  jest
    .mocked(callGateway)
    .mockResolvedValueOnce({
      data: { items: [PRODUCT], nextCursor: null },
      correlationId: 'catalogue',
    })
    .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure' });
  const page = await MarketplacePage({ searchParams: Promise.resolve(query) });
  return render(<>{(page.props as { children: ReactNode }).children}</>);
}

async function readSupplier(viewer: WebSession, url: URL): Promise<ReturnType<typeof render>> {
  jest.mocked(currentSession).mockResolvedValueOnce(viewer);
  const page = await SupplierPage({
    params: Promise.resolve({ id: url.pathname.slice('/suppliers/'.length) }),
    searchParams: Promise.resolve(Object.fromEntries(url.searchParams)),
  });
  return render(<>{(page.props as { children: ReactNode }).children}</>);
}

function navigationLink(
  view: Pick<ReturnType<typeof render>, 'getByRole'>,
  name: string | RegExp,
  hash = '',
): HTMLAnchorElement {
  const link = view.getByRole('link', { name });
  if (!(link instanceof HTMLAnchorElement)) throw new Error('Expected a navigation anchor');
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  const url = new URL(link.href);
  expect(url.origin).toBe(window.location.origin);
  expect(url.hash).toBe(hash);
  expect([...url.searchParams]).toHaveLength(new Set(url.searchParams.keys()).size);
  return link;
}

function reviewHash(supplier: HTMLAnchorElement): string {
  const target = supplier.closest('td')?.id;
  expect(target).toMatch(/^reviewed-offer-[A-Za-z0-9_-]+$/);
  return `#${target}`;
}

function expectReviewedOffer(
  view: ReturnType<typeof render>,
  url: URL,
  offerId: string | null,
): void {
  const original = window.location.href;
  try {
    window.history.replaceState(null, '', url.href);
    const target = view.container.querySelector(':target');
    if (offerId === null) {
      expect(target).toBeNull();
    } else {
      expect(target).toHaveAttribute('tabindex', '-1');
      expect(target?.closest('tr')).toHaveAttribute('id', `offer-${offerId}`);
    }
  } finally {
    window.history.replaceState(null, '', original);
  }
}

function retryUrl(view: ReturnType<typeof render>): URL {
  return new URL(navigationLink(view, /تلاش دوباره/).href);
}

function resultsQuery(view: ReturnType<typeof render>): Record<string, string> {
  const url = new URL(navigationLink(view, /بازگشت به نتایج/).href);
  expect(url.pathname).toBe('/marketplace');
  return Object.fromEntries(url.searchParams);
}

function sellerOffersQuery(view: ReturnType<typeof render>): Record<string, string> {
  const link = navigationLink(view, /بازگشت به مدیریت پیشنهاد/, '#seller-offers');
  const url = new URL(link.href);
  expect(url.pathname).toBe('/marketplace/offers');
  return Object.fromEntries(url.searchParams);
}

function previewFocus(session: WebSession, productId = PRODUCT.id): string {
  return mintReviewFocus(
    session,
    {
      ...OFFER,
      id: 'OFR_OWN',
      productId,
      supplierOrganizationId: 'ORG-BUYER',
      currency: 'IRR',
      status: 'PUBLISHED',
      revision: '2026-10-20T12:00:00.000Z',
    },
    {},
  );
}

function comparisonForm(view: ReturnType<typeof render>, name: string | RegExp): HTMLFormElement {
  const form = view.getByRole('form', { name });
  if (!(form instanceof HTMLFormElement)) throw new Error('Expected a comparison form');
  return form;
}

function recheckQuery(form: HTMLFormElement): Record<string, string> {
  expect(form).toHaveAttribute('method', 'get');
  expect(form).toHaveAttribute('action', '/marketplace/' + PRODUCT.id);
  expect(form).toHaveAttribute('rel', 'noreferrer');
  expect(form.checkValidity()).toBe(true);
  const submitted = jest.fn((event: Event) => event.preventDefault());
  form.addEventListener('submit', submitted, { once: true });
  fireEvent.click(within(form).getByRole('button'));
  expect(submitted).toHaveBeenCalledTimes(1);
  const data = new FormData(form);
  expect([...data.keys()]).toHaveLength(new Set(data.keys()).size);
  return Object.fromEntries(Array.from(data, ([key, value]) => [key, String(value)] as const));
}

describe('reading the offers page', () => {
  beforeEach(() => {
    jest.mocked(callGateway).mockReset();
    jest.mocked(callGatewayWrite).mockReset();
    jest.mocked(submitPlaceOrder).mockClear();
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      RASTA_PROVINCE_PROFILE: process.env.RASTA_PROVINCE_PROFILE,
      API_GATEWAY_URL: 'http://gateway.test:3000',
      OIDC_ISSUER_URL: 'http://issuer.test/realms/rasta',
      OIDC_CLIENT_ID: 'rasta-web',
      WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
      WEB_SESSION_SECRET: 'synthetic-offers-session-key-for-tests-only',
    });
  });

  afterEach(() => {
    window.sessionStorage.clear();
    jest.restoreAllMocks();
  });

  it.each([
    ['visible', CATALOGUE_OFFER.id],
    ['withdrawn', 'OFR_REPLACEMENT'],
  ] as const)(
    'targets only the exact public row when the previewed offer is %s',
    async (_, liveId) => {
      const buyer = buyerSession();
      mockReads(undefined, {
        offers: [
          { ...CATALOGUE_OFFER, id: 'OFR_10', supplierOrganizationId: RIVAL.organizationId },
          { ...CATALOGUE_OFFER, id: liveId },
        ],
        suppliers: [RIVAL, SELLER],
      });
      const original = window.location.href;
      try {
        window.history.replaceState(null, '', `#offer-${CATALOGUE_OFFER.id}`);
        const view = await readPage(buyer, PRODUCT.id, boundQuery(buyer));
        const rows = view.container.querySelectorAll('tbody tr');
        expect(rows).toHaveLength(2);
        expect(rows[0]).toHaveTextContent(RIVAL.displayName);
        expect(rows[1]).toHaveTextContent(SELLER.displayName);
        const target = view.container.querySelector(':target');
        if (liveId === CATALOGUE_OFFER.id) {
          expect(target).toBe(rows[1]);
          expect(target).toHaveAttribute('tabindex', '-1');
        } else {
          expect(target).toBeNull();
        }
        const checkout = comparisonForm(view, 'ثبت سفارش');
        expect(within(checkout).getByRole('combobox')).toHaveValue('');
        expect(
          view.getAllByRole('button', { name: /انتخاب پیشنهاد/, pressed: false }),
        ).toHaveLength(2);
        expect(submitPlaceOrder).not.toHaveBeenCalled();
        expect(callGatewayWrite).not.toHaveBeenCalled();
      } finally {
        window.history.replaceState(null, '', original);
      }
    },
  );

  it.each([
    { roles: ['PROCUREMENT_USER'], from: 'seller-offers' },
    { roles: ['SUPPLIER', 'AUDITOR'], from: 'seller-offers' },
    { roles: ['SUPPLIER', 'PROCUREMENT_USER'], from: undefined },
    { roles: ['SUPPLIER'], from: ['seller-offers', 'seller-offers'] },
  ])('keeps catalogue navigation for roles $roles and source $from', async ({ roles, from }) => {
    const viewer = { ...buyerSession(), accessToken: actingAccessToken('ORG-BUYER', roles) };
    const focus = previewFocus({
      ...viewer,
      accessToken: actingAccessToken('ORG-BUYER', ['SUPPLIER']),
    });
    mockReads();
    const view = await readPage(viewer, PRODUCT.id, boundQuery(viewer, { from, focus }));
    expect(view.container.innerHTML).not.toContain(focus);
    expect(resultsQuery(view)).toEqual({});
    expect(view.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
    expect(new FormData(comparisonForm(view, 'ترتیب پیشنهادها')).has('from')).toBe(false);
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('ignores a seller hint without organization context', async () => {
    const seller = { ...buyerSession(), accessToken: actingAccessToken('ORG-BUYER', ['SUPPLIER']) };
    mockReads();
    const view = await readPage(seller, PRODUCT.id, { from: 'seller-offers' });
    expect(resultsQuery(view)).toEqual({});
    expect(view.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
    expect(new FormData(comparisonForm(view, 'ترتیب پیشنهادها')).has('from')).toBe(false);
  });

  it.each([404, 403])(
    'distinguishes a missing list from denied offer access (%i)',
    async (status) => {
      const seller = {
        ...buyerSession(),
        accessToken: actingAccessToken('ORG-BUYER', ['SUPPLIER']),
      };
      mockReads({ read: 'offers', status });
      const view = await readPage(
        seller,
        PRODUCT.id,
        boundQuery(seller, { from: 'seller-offers' }),
      );
      if (status === 404) {
        expect(sellerOffersQuery(view)).toEqual(boundQuery(seller, { productId: PRODUCT.id }));
      } else {
        expect(resultsQuery(view)).toEqual({});
        expect(view.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
      }
      expect(callGatewayWrite).not.toHaveBeenCalled();
    },
  );

  it('retains the exact seller selection on retry and sort without accepting a return URL', async () => {
    const seller = {
      ...buyerSession(),
      accessToken: actingAccessToken('ORG-BUYER', ['SUPPLIER', 'PROCUREMENT_USER']),
    };
    const focus = previewFocus(seller);
    const origin = boundQuery(seller, { from: 'seller-offers', focus });
    mockReads({ read: 'offers', status: 503 });
    const failed = await readPage(seller, PRODUCT.id, {
      ...origin,
      returnTo: '//outside.test',
      productId: 'PRD_OTHER',
    });
    const retry = retryUrl(failed);
    expect(Object.fromEntries(retry.searchParams)).toEqual(origin);
    failed.unmount();

    mockReads();
    const view = await readPage(seller, PRODUCT.id, Object.fromEntries(retry.searchParams));
    const sort = 'PRICE_DESC';
    fireEvent.change(view.getByRole('combobox', { name: 'ترتیب' }), { target: { value: sort } });
    expect(Object.fromEntries(new FormData(comparisonForm(view, 'ترتیب پیشنهادها')))).toEqual({
      ...origin,
      sort,
    });
    expect(sellerOffersQuery(view)).toEqual(boundQuery(seller, { focus }));
    const checkout = comparisonForm(view, 'ثبت سفارش');
    expect(checkout.innerHTML).not.toContain(focus);
    expect(within(checkout).getByRole('combobox')).toHaveValue('');
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('drops expired, mismatched, repeated and invalid selections instead of reflecting them', async () => {
    const seller = { ...buyerSession(), accessToken: actingAccessToken('ORG-BUYER', ['SUPPLIER']) };
    const past = jest.spyOn(Date, 'now').mockReturnValue(Date.now() - 60 * 60 * 1000);
    const expired = previewFocus(seller);
    past.mockRestore();
    const valid = previewFocus(seller);
    const wrongProduct = previewFocus(seller, 'PRD_OTHER');
    const wrongUser = previewFocus({ ...seller, subject: 'USR_OTHER' });
    for (const focus of [
      expired,
      wrongProduct,
      wrongUser,
      [valid, valid],
      'untrusted-edit-stamp',
    ]) {
      mockReads();
      const view = await readPage(
        seller,
        PRODUCT.id,
        boundQuery(seller, { from: 'seller-offers', focus }),
      );
      expect(resultsQuery(view)).toEqual({});
      const sort = new FormData(comparisonForm(view, 'ترتیب پیشنهادها'));
      expect(sort.has('focus')).toBe(false);
      expect(sort.has('from')).toBe(false);
      for (const value of [focus].flat()) expect(view.container.innerHTML).not.toContain(value);
      view.unmount();
    }
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('re-sorts offers and returns to the same catalogue search without changing order inputs', async () => {
    const buyer = buyerSession();
    const initial = boundQuery(buyer, { ...FILTERS, sort: 'PRICE_DESC', quantity: '3' });
    mockReads();
    const view = await readPage(buyer, PRODUCT.id, {
      ...initial,
      retryContext: 'discard',
      returnTo: '//outside.test',
      offerId: OFFER.id,
      csrfToken: 'untrusted',
      idempotencyKey: 'ignored',
    });
    expect(resultsQuery(view)).toEqual(initial);
    expect(view.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
    const checkout = comparisonForm(view, 'ثبت سفارش');
    expect(within(checkout).getByRole('combobox')).toHaveValue('');
    fireEvent.click(view.getByRole('button', { name: /انتخاب پیشنهاد/ }));
    const order = new FormData(checkout);
    const stampField = offerStampField(CATALOGUE_OFFER.id);
    expect([...order.keys()].sort()).toEqual(
      [CSRF_FIELD, SUBMISSION_FIELD, stampField, 'offerId', 'quantity'].sort(),
    );
    expect(order.get(CSRF_FIELD)).toBe(buyer.csrfToken);
    expect(order.get('offerId')).toBe(CATALOGUE_OFFER.id);
    expect(order.get('quantity')).toBe('3');
    expect(drawnOffer(buyer, order.get(stampField), CATALOGUE_OFFER.id)).toMatchObject({
      version: CATALOGUE_OFFER.version,
    });
    fireEvent.change(view.getByRole('textbox', { name: /تعداد برای مقایسه/ }), {
      target: { value: '۰۰۷' },
    });
    const sort = 'LEAD_TIME_ASC';
    fireEvent.change(view.getByRole('combobox', { name: 'ترتیب' }), { target: { value: sort } });
    const form = comparisonForm(view, 'ترتیب پیشنهادها');
    expect(form).toHaveAttribute('rel', 'noreferrer');
    const submitted = Object.fromEntries(
      Array.from(new FormData(form), ([key, value]) => [key, String(value)] as const),
    );
    expect(submitted).toEqual({ ...initial, sort, quantity: '7' });
    view.unmount();

    mockReads();
    const sorted = await readPage(buyer, PRODUCT.id, submitted);
    const back = resultsQuery(sorted);
    expect(back).toEqual(submitted);
    sorted.unmount();

    const results = await readCatalogue(buyer, back);
    expect(results.getByRole('searchbox', { name: 'جست‌وجو' })).toHaveValue(FILTERS.q);
    expect(results.getByRole('searchbox', { name: 'دسته' })).toHaveValue(FILTERS.category);
    expect(results.getByRole('combobox', { name: 'تعداد نتایج' })).toHaveValue(FILTERS.limit);
    expect(results.getByRole('combobox', { name: 'ترتیب' })).toHaveValue(sort);
    expect(results.getByRole('textbox', { name: /تعداد درخواستی/ })).toHaveValue('7');
    const product = navigationLink(results, PRODUCT.name);
    expect(Object.fromEntries(new URL(product.href).searchParams)).toEqual(submitted);
    expect(submitPlaceOrder).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('rechecks three units against four in stock without carrying a seller over from the comparison', async () => {
    const buyer = buyerSession();
    const stock = { ...CATALOGUE_OFFER, availableQuantity: 4 };
    const search = boundQuery(buyer, { ...FILTERS, cursor: CURSOR, sort: 'LEAD_TIME_ASC' });
    const comparison = { ...search, offerSort: 'PRICE_DESC' };
    mockReads(undefined, { offers: [stock] });
    const view = await readPage(buyer, PRODUCT.id, {
      ...comparison,
      quantity: '10',
      pick: 'cheapest',
      offerId: stock.id,
      returnTo: '//outside.test',
    });
    const matches = view.getByRole('status', { name: 'نتیجهٔ مقایسهٔ تعداد' });
    const choose = view.getByRole('button', { name: /انتخاب پیشنهاد/ });
    expect(matches).toHaveTextContent('۰ مورد');
    expect(choose).toBeDisabled();
    expect(view.queryByRole('group', { name: /انتخاب از پیشنهادهای/ })).toBeNull();
    expect(view.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
    const clear = new URL(navigationLink(view, 'پاک کردن تعداد').href);
    expect(clear.pathname).toBe('/marketplace/' + PRODUCT.id);
    expect(Object.fromEntries(clear.searchParams)).toEqual(comparison);

    fireEvent.change(view.getByRole('textbox', { name: /تعداد برای مقایسه/ }), {
      target: { value: '۰۰۳' },
    });
    expect(matches).toHaveTextContent('۱ مورد');
    expect(choose).toBeEnabled();
    expect(view.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
    fireEvent.click(choose);
    expect(within(comparisonForm(view, 'ثبت سفارش')).getByRole('combobox')).toHaveValue(stock.id);
    const query = recheckQuery(comparisonForm(view, 'بررسی پیشنهادها با تعداد جدید'));
    expect(query).toEqual({ ...comparison, quantity: '3' });
    view.unmount();

    mockReads(undefined, { offers: [stock] });
    const refreshed = await readPage(buyer, PRODUCT.id, query);
    expect(resultsQuery(refreshed)).toEqual({ ...search, quantity: '3' });
    expect(refreshed.getByRole('combobox', { name: 'ترتیب' })).toHaveValue(comparison.offerSort);
    expect(refreshed.queryByRole('link', { name: 'پاک کردن تعداد' })).toBeNull();
    const checkout = comparisonForm(refreshed, 'ثبت سفارش');
    const submit = within(checkout).getByRole('button', { name: 'ثبت سفارش' });
    expect(within(checkout).getByRole('combobox')).toHaveValue('');
    expect(submit).toBeDisabled();
    fireEvent.click(refreshed.getByRole('button', { name: /انتخاب پیشنهاد/ }));
    expect(submit).toBeEnabled();
    expect(checkout).toHaveTextContent(formatMoney(900000n));
    const order = new FormData(checkout);
    expect(order.get('quantity')).toBe('3');
    expect(order.get('offerId')).toBe(stock.id);
    expect(order.get(CSRF_FIELD)).toBe(buyer.csrfToken);
    expect(isBoundSubmissionId(order.get(SUBMISSION_FIELD), buyer)).toBe(true);
    expect(drawnOffer(buyer, order.get(offerStampField(stock.id)), stock.id)).toMatchObject({
      version: stock.version,
    });
    expect(submitPlaceOrder).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('rechecks supplier standing after a reduction and keeps a filter-free clear bound to the buyer', async () => {
    const buyer = buyerSession();
    const stock = { ...CATALOGUE_OFFER, availableQuantity: 4 };
    mockReads(undefined, { offers: [stock] });
    const view = await readPage(buyer, PRODUCT.id, boundQuery(buyer, { quantity: '10' }));
    fireEvent.change(view.getByRole('textbox', { name: /تعداد برای مقایسه/ }), {
      target: { value: '۳' },
    });
    const query = recheckQuery(comparisonForm(view, 'بررسی پیشنهادها با تعداد جدید'));
    expect(query).toEqual(boundQuery(buyer, { quantity: '3' }));
    view.unmount();

    mockReads({ read: 'directory', status: 503 }, { offers: [stock] });
    const unverified = await readPage(buyer, PRODUCT.id, query);
    expect(unverified.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(within(unverified.getByRole('table')).queryByRole('button')).toBeNull();
    const clear = new URL(navigationLink(unverified, 'پاک کردن تعداد').href);
    const params = Object.fromEntries(clear.searchParams);
    expect(params).toEqual(boundQuery(buyer));
    unverified.unmount();

    jest.mocked(callGateway).mockClear();
    const switched = await readPage(buyerSession('ORG-OTHER'), PRODUCT.id, params);
    expect(switched.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeInTheDocument();
    expect(callGateway).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
    expect(submitPlaceOrder).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'unknown', suppliers: [], qualification: 'QUALIFIED' },
    {
      reason: 'suspended',
      suppliers: [{ ...SELLER, status: 'SUSPENDED' }],
      qualification: 'QUALIFIED',
    },
    { reason: 'unavailable', suppliers: [SELLER], qualification: 'UNAVAILABLE' },
  ] as const)(
    'keeps sellers with $reason status unavailable after lowering or clearing the count',
    async ({ suppliers, qualification }) => {
      const buyer = buyerSession();
      const stock = {
        ...CATALOGUE_OFFER,
        availableQuantity: 4,
        supplierQualification: qualification,
      };
      const search = boundQuery(buyer, { ...FILTERS, sort: 'PRICE_ASC' });
      mockReads(undefined, { offers: [stock], suppliers });
      const view = await readPage(buyer, PRODUCT.id, {
        ...search,
        quantity: '10',
        pick: 'fastest',
      });
      const form = comparisonForm(view, 'بررسی پیشنهادها با تعداد جدید');
      const count = within(form).getByRole('spinbutton', { name: 'تعداد برای مقایسه' });
      expect(count).toHaveValue(10);
      expect(view.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
      fireEvent.change(count, { target: { value: '0' } });
      expect(form.checkValidity()).toBe(false);
      fireEvent.change(count, { target: { value: '3' } });
      const query = recheckQuery(form);
      expect(query).toEqual({ ...search, quantity: '3' });
      view.unmount();

      mockReads(undefined, { offers: [stock], suppliers });
      const reduced = await readPage(buyer, PRODUCT.id, query);
      expect(resultsQuery(reduced)).toEqual(query);
      expect(within(reduced.getByRole('table')).queryByRole('button')).toBeNull();
      expect(reduced.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
      const clear = new URL(navigationLink(reduced, 'پاک کردن تعداد').href);
      expect(Object.fromEntries(clear.searchParams)).toEqual(search);
      reduced.unmount();

      mockReads(undefined, { offers: [stock], suppliers });
      const cleared = await readPage(buyer, PRODUCT.id, Object.fromEntries(clear.searchParams));
      expect(resultsQuery(cleared)).toEqual(search);
      expect(within(cleared.getByRole('table')).queryByRole('button')).toBeNull();
      expect(cleared.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
      expect(submitPlaceOrder).not.toHaveBeenCalled();
      expect(callGatewayWrite).not.toHaveBeenCalled();
    },
  );

  it('re-ranks signed offers for the edited quantity and changes supplier only on request', async () => {
    const buyer = buyerSession();
    const small = { ...CATALOGUE_OFFER, availableQuantity: 3 };
    const bulk = {
      ...CATALOGUE_OFFER,
      id: 'OFR_BULK',
      supplierOrganizationId: RIVAL.organizationId,
      minimumQuantity: 7,
      version: 7,
      unitPriceMinor: '9007199254740992',
    };
    // One rial apart above the safe integer range. A rounded tie would favor the faster offer.
    const fast = {
      ...CATALOGUE_OFFER,
      id: 'OFR_FAST',
      leadTimeDays: 1,
      unitPriceMinor: '9007199254740993',
    };
    mockReads(undefined, { offers: [fast, bulk, small], suppliers: [SELLER, RIVAL] });
    const view = await readPage(buyer, PRODUCT.id, boundQuery(buyer, { quantity: '3' }));
    const form = comparisonForm(view, 'ثبت سفارش');
    const checkout = within(form);
    const select = checkout.getByRole('combobox');
    const submit = checkout.getByRole('button', { name: 'ثبت سفارش' });
    const original = new FormData(form);
    const cheapest = /انتخاب ارزان‌ترین پیشنهاد/;
    const fastest = /انتخاب سریع‌ترین پیشنهاد/;
    expect(select).toHaveValue('');
    expect(submit).toBeDisabled();
    fireEvent.click(view.getByRole('button', { name: cheapest }));
    expect(select).toHaveValue(small.id);
    expect(form).toHaveTextContent(`جمع برآوردی: ${formatMoney(900000n)}`);

    fireEvent.change(view.getByRole('textbox', { name: /تعداد برای مقایسه/ }), {
      target: { value: '۰۰۷' },
    });
    expect(select).toHaveValue(small.id);
    expect(submit).toBeDisabled();
    const bestPrice = view.getByRole('button', { name: cheapest, pressed: false });
    expect(bestPrice).toHaveTextContent(RIVAL.displayName);
    expect(bestPrice).toHaveTextContent(formatMoney(63_050_394_783_186_944n));
    fireEvent.click(bestPrice);
    expect(select).toHaveFocus();
    expect(select).toHaveValue(bulk.id);
    expect(bestPrice).toHaveAttribute('aria-pressed', 'true');
    expect(form).toHaveTextContent(`جمع برآوردی: ${formatMoney(63_050_394_783_186_944n)}`);
    expect(submit).toBeEnabled();
    const order = new FormData(form);
    expect(order.get('offerId')).toBe(bulk.id);
    expect(order.get('quantity')).toBe('۰۰۷');
    expect(order.get(CSRF_FIELD)).toBe(buyer.csrfToken);
    expect(order.get(SUBMISSION_FIELD)).toBe(original.get(SUBMISSION_FIELD));
    expect(isBoundSubmissionId(order.get(SUBMISSION_FIELD), buyer)).toBe(true);
    const stamp = offerStampField(bulk.id);
    expect(order.get(stamp)).toBe(original.get(stamp));
    expect(drawnOffer(buyer, order.get(stamp), bulk.id)).toMatchObject({ version: bulk.version });

    fireEvent.click(view.getByRole('button', { name: fastest, pressed: false }));
    expect(select).toHaveValue(fast.id);
    expect(bestPrice).toHaveAttribute('aria-pressed', 'false');
    expect(view.getByRole('button', { name: fastest, pressed: true })).toHaveTextContent(
      SELLER.displayName,
    );
    expect(form).toHaveTextContent(`جمع برآوردی: ${formatMoney(63_050_394_783_186_951n)}`);
    fireEvent.change(checkout.getByRole('textbox'), { target: { value: '16' } });
    expect(view.queryByRole('group', { name: /انتخاب از پیشنهادهای/ })).toBeNull();
    expect(submit).toBeDisabled();
    expect(submitPlaceOrder).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('offers one shared winner, excluding self, unconfirmed, over-limit and withdrawn offers', async () => {
    const buyer = buyerSession();
    const own = { ...RIVAL, organizationId: 'ORG-BUYER' };
    const tempting = { ...CATALOGUE_OFFER, leadTimeDays: 1, unitPriceMinor: '1' };
    mockReads(undefined, {
      offers: [
        { ...tempting, id: 'OFR_SELF', supplierOrganizationId: own.organizationId },
        { ...tempting, id: 'OFR_UNKNOWN', supplierOrganizationId: 'ORG-UNKNOWN' },
        { ...tempting, id: 'OFR_UNAVAILABLE', supplierQualification: 'UNAVAILABLE' },
        { ...tempting, id: 'OFR_LIMIT', unitPriceMinor: MAX_AMOUNT_MINOR.toString() },
        CATALOGUE_OFFER,
      ],
      suppliers: [SELLER, own],
    });
    const view = await readPage(buyer, PRODUCT.id, boundQuery(buyer, { quantity: '3' }));
    const group = /انتخاب از پیشنهادهای/;
    const actions = view.getByRole('group', { name: group });
    const winner = within(actions).getByRole('button');
    expect(winner).toHaveAccessibleName(/انتخاب ارزان‌ترین و سریع‌ترین پیشنهاد/);
    expect(winner).toHaveTextContent(SELLER.displayName);
    fireEvent.click(winner);
    const form = comparisonForm(view, 'ثبت سفارش');
    const data = new FormData(form);
    expect(data.get('offerId')).toBe(CATALOGUE_OFFER.id);
    expect(data.has(offerStampField('OFR_SELF'))).toBe(false);
    expect(data.has(offerStampField('OFR_UNKNOWN'))).toBe(false);
    expect(data.has(offerStampField('OFR_UNAVAILABLE'))).toBe(false);
    jest.mocked(submitPlaceOrder).mockResolvedValueOnce({
      kind: 'NOT_FOUND',
      submissionId: 'sub_BBBBBBBBBBBBBBBBBBBB',
      values: {
        offerId: CATALOGUE_OFFER.id,
        quantity: '3',
        offerStamp: String(data.get(offerStampField(CATALOGUE_OFFER.id))),
      },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'ثبت سفارش' }));
    expect(await view.findByText(/این پیشنهاد در دسترس نیست؛/)).toBeVisible();
    expect(view.queryByRole('group', { name: group })).toBeNull();
    expect(view.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
    const remaining = comparisonForm(view, 'ثبت سفارش');
    expect(new FormData(remaining).has(offerStampField(CATALOGUE_OFFER.id))).toBe(false);
    const quantity = within(remaining).getByRole('textbox');
    const review = navigationLink(view, 'دیدن دوبارهٔ پیشنهادها');
    fireEvent.change(quantity, { target: { value: '۰۰۸' } });
    expect(Object.fromEntries(new URL(review.href).searchParams)).toEqual(
      boundQuery(buyer, { quantity: '8' }),
    );
    expect(new FormData(comparisonForm(view, 'ترتیب پیشنهادها')).get('quantity')).toBe('8');
    fireEvent.change(quantity, { target: { value: '۰' } });
    expect(new URL(review.href).searchParams.has('quantity')).toBe(false);
    expect(new FormData(comparisonForm(view, 'ترتیب پیشنهادها')).has('quantity')).toBe(false);
    expect(submitPlaceOrder).toHaveBeenCalledTimes(1);
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('reopens a repriced comparison only for its buyer organization and requires a fresh choice', async () => {
    const buyer = buyerSession();
    const catalogue = boundQuery(buyer, { ...FILTERS, cursor: CURSOR, sort: 'PRICE_ASC' });
    const comparison = { ...catalogue, offerSort: 'LEAD_TIME_ASC' };
    mockReads();
    const view = await readPage(buyer, PRODUCT.id, {
      ...comparison,
      quantity: '2',
      offerId: OFFER.id,
      returnTo: '//outside.test',
      focus: 'unverified',
    });
    const checkout = within(comparisonForm(view, 'ثبت سفارش'));
    fireEvent.change(checkout.getByRole('textbox'), { target: { value: '۰۰۷' } });
    expect(view.getByRole('group', { name: /انتخاب از پیشنهادهای/ })).toBeVisible();
    fireEvent.click(view.getByRole('button', { name: /انتخاب پیشنهاد/ }));
    const submit = jest.mocked(submitPlaceOrder);
    submit.mockResolvedValueOnce({
      kind: 'OFFER_CHANGED',
      correlationId: 'COR_STALE',
      reviewQuantity: '7',
    });
    fireEvent.click(checkout.getByRole('button', { name: 'ثبت سفارش' }));
    const name = 'دیدن دوبارهٔ پیشنهادها';
    expect(await view.findByRole('link', { name })).toBeVisible();
    const url = new URL(navigationLink(view, name).href);
    expect(url.pathname).toBe('/marketplace/' + PRODUCT.id);
    const params = Object.fromEntries(url.searchParams);
    expect(params).toEqual({ ...comparison, quantity: '7' });
    expect(resultsQuery(view)).toEqual({ ...catalogue, quantity: '7' });
    expect(Object.fromEntries(new FormData(comparisonForm(view, 'ترتیب پیشنهادها')))).toEqual(
      params,
    );
    expect(view.queryByRole('link', { name: SELLER.displayName })).toBeNull();
    expect(view.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(view.queryByRole('button', { name: /انتخاب پیشنهاد/ })).toBeNull();
    expect(view.queryByRole('group', { name: /انتخاب از پیشنهادهای/ })).toBeNull();
    const firstId = submit.mock.calls[0]![1].get(SUBMISSION_FIELD);
    expect(isBoundSubmissionId(firstId, buyer)).toBe(true);
    view.unmount();

    jest.mocked(callGateway).mockClear();
    const switched = await readPage(buyerSession('ORG-OTHER'), PRODUCT.id, params);
    expect(switched.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeInTheDocument();
    expect(switched.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(switched.queryByRole('group', { name: /انتخاب از پیشنهادهای/ })).toBeNull();
    expect(callGateway).not.toHaveBeenCalled();
    switched.unmount();

    const revised = { ...CATALOGUE_OFFER, unitPriceMinor: '500000', version: 2 };
    mockReads(undefined, { offers: [revised] });
    const fresh = await readPage(buyer, PRODUCT.id, params);
    expect(resultsQuery(fresh)).toEqual({ ...catalogue, quantity: '7' });
    expect(Object.fromEntries(new FormData(comparisonForm(fresh, 'ترتیب پیشنهادها')))).toEqual(
      params,
    );
    const form = comparisonForm(fresh, 'ثبت سفارش');
    const button = within(form).getByRole('button', { name: 'ثبت سفارش' });
    expect(within(form).getByRole('textbox')).toHaveValue('7');
    expect(within(form).getByRole('combobox')).toHaveValue('');
    expect(button).toBeDisabled();
    fireEvent.click(fresh.getByRole('button', { name: /انتخاب پیشنهاد/ }));
    expect(form).toHaveTextContent(`جمع برآوردی: ${formatMoney(3500000n)}`);
    expect(button).toBeEnabled();
    const next = new FormData(form);
    expect(isBoundSubmissionId(next.get(SUBMISSION_FIELD), buyer)).toBe(true);
    expect(next.get(SUBMISSION_FIELD)).not.toBe(firstId);
    expect(next.get(CSRF_FIELD)).toBe(buyer.csrfToken);
    expect(drawnOffer(buyer, next.get(offerStampField(revised.id)), revised.id)).toMatchObject({
      version: revised.version,
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('rechecks stock for the entered count and only submits explicitly chosen fresh terms', async () => {
    const buyer = {
      ...buyerSession(),
      accessToken: actingAccessToken('ORG-BUYER', ['PROCUREMENT_USER', 'UNION_ADMIN']),
    };
    const query = boundQuery(buyer, { ...FILTERS, sort: 'PRICE_ASC' });
    mockReads(undefined, {
      offers: [
        CATALOGUE_OFFER,
        { ...CATALOGUE_OFFER, id: 'OFR_2', supplierOrganizationId: 'ORG-MISSING' },
      ],
    });
    const view = await readPage(buyer, PRODUCT.id, { ...query, quantity: '2' });
    const initial = comparisonForm(view, 'ثبت سفارش');
    fireEvent.change(within(initial).getByRole('textbox'), { target: { value: '۰۰۷' } });
    fireEvent.click(view.getByRole('button', { name: /انتخاب پیشنهاد/ }));
    const original = new FormData(initial);
    const submit = jest.mocked(submitPlaceOrder);
    submit.mockResolvedValueOnce({
      kind: 'INVALID',
      submissionId: String(original.get(SUBMISSION_FIELD)),
      values: {
        offerId: CATALOGUE_OFFER.id,
        quantity: '۰۰۷',
        offerStamp: String(original.get(offerStampField(CATALOGUE_OFFER.id))),
      },
      fieldErrors: {},
      message: 'سفارش با شرایط کنونی این پیشنهاد جور نیست',
    });
    fireEvent.click(within(initial).getByRole('button', { name: 'ثبت سفارش' }));
    const reviewName = 'دیدن دوبارهٔ پیشنهادها';
    expect(await view.findByRole('link', { name: reviewName })).toBeVisible();
    const review = new URL(navigationLink(view, reviewName).href);
    expect(review.pathname).toBe('/marketplace/' + PRODUCT.id);
    const params = Object.fromEntries(review.searchParams);
    expect(params).toEqual({ ...query, quantity: '7' });
    expect(Object.fromEntries(new FormData(comparisonForm(view, /تلاش دوباره/)))).toEqual(params);
    expect(
      new URL(navigationLink(view, SELLER.displayName).href).searchParams.get('quantity'),
    ).toBe('7');
    const stale = comparisonForm(view, 'ثبت سفارش');
    expect(new FormData(stale).has(offerStampField(CATALOGUE_OFFER.id))).toBe(false);
    expect(view.queryByRole('button', { name: /انتخاب پیشنهاد/ })).toBeNull();
    expect(view.queryByRole('group', { name: /انتخاب از پیشنهادهای/ })).toBeNull();
    expect(fireEvent.submit(stale)).toBe(false);
    expect(submit).toHaveBeenCalledTimes(1);
    view.unmount();

    // Stock can shrink without changing the original offer's price version.
    const alternative = {
      ...CATALOGUE_OFFER,
      id: 'OFR_3',
      supplierOrganizationId: RIVAL.organizationId,
      unitPriceMinor: '500000',
      version: 3,
    };
    mockReads(undefined, {
      offers: [{ ...CATALOGUE_OFFER, availableQuantity: 6 }, alternative],
      suppliers: [SELLER, RIVAL],
    });
    const fresh = await readPage(buyer, PRODUCT.id, params);
    const form = comparisonForm(fresh, 'ثبت سفارش');
    const choice = within(form).getByRole('combobox');
    const confirm = within(form).getByRole('button', { name: 'ثبت سفارش' });
    expect(within(form).getByRole('textbox')).toHaveValue('7');
    expect(choice).toHaveValue('');
    expect(confirm).toBeDisabled();
    const limited = fresh.getByRole('row', { name: /موجودی کافی نیست/ });
    expect(within(limited).getByRole('button', { name: /انتخاب پیشنهاد/ })).toBeDisabled();
    fireEvent.change(choice, { target: { value: CATALOGUE_OFFER.id } });
    expect(confirm).toBeDisabled();
    expect(fireEvent.submit(form)).toBe(false);
    expect(submit).toHaveBeenCalledTimes(1);

    const winner = fresh.getByRole('button', { name: /انتخاب ارزان‌ترین و سریع‌ترین پیشنهاد/ });
    expect(winner).toHaveTextContent(RIVAL.displayName);
    fireEvent.click(winner);
    expect(form).toHaveTextContent(`جمع برآوردی: ${formatMoney(3500000n)}`);
    expect(confirm).toBeEnabled();
    const next = new FormData(form);
    const submissionId = String(next.get(SUBMISSION_FIELD));
    const offerStamp = String(next.get(offerStampField(alternative.id)));
    expect(isBoundSubmissionId(submissionId, buyer)).toBe(true);
    expect(submissionId).not.toBe(original.get(SUBMISSION_FIELD));
    expect(drawnOffer(buyer, offerStamp, alternative.id)).toMatchObject({ version: 3 });
    const values = { offerId: alternative.id, quantity: '7', offerStamp };
    submit.mockResolvedValueOnce({
      kind: 'UNCONFIRMED',
      correlationId: null,
      submissionId,
      values,
    });
    fireEvent.click(confirm);
    const retry = await fresh.findByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' });
    expect(submit).toHaveBeenCalledTimes(2);
    const sent = submit.mock.calls[1]![1];
    expect(sent.get('offerId')).toBe(alternative.id);
    expect(sent.get('quantity')).toBe('7');
    expect(sent.get(CSRF_FIELD)).toBe(buyer.csrfToken);
    expect(sent.get(SUBMISSION_FIELD)).toBe(submissionId);
    expect(sent.get(offerStampField(alternative.id))).toBe(offerStamp);
    expect(fresh.queryByRole('link', { name: reviewName })).toBeNull();
    expect(fresh.queryByRole('button', { name: /انتخاب پیشنهاد/ })).toBeNull();
    expect(new FormData(comparisonForm(fresh, 'ترتیب پیشنهادها')).has('quantity')).toBe(false);
    expect(retry).toBeEnabled();
    expect(Object.fromEntries(new FormData(comparisonForm(fresh, 'ثبت سفارش')))).toEqual({
      [CSRF_FIELD]: buyer.csrfToken,
      [SUBMISSION_FIELD]: submissionId,
      [offerStampField(alternative.id)]: offerStamp,
      offerId: alternative.id,
      quantity: '7',
    });
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('keeps the search and quantity for comparison without permission to order', async () => {
    const reader = { ...buyerSession(), accessToken: actingAccessToken('ORG-BUYER', ['OPERATOR']) };
    const query = boundQuery(reader, { ...FILTERS, sort: 'PRICE_DESC', quantity: '4' });
    mockReads();
    const view = await readPage(reader, PRODUCT.id, query);
    expect(resultsQuery(view)).toEqual(query);
    expect(Object.fromEntries(new FormData(comparisonForm(view, 'ترتیب پیشنهادها')))).toEqual(
      query,
    );
    expect(view.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(view.queryByRole('group', { name: /انتخاب از پیشنهادهای/ })).toBeNull();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('discards a continuation and its offer sort without a bound organization', async () => {
    mockReads();
    const view = await readPage(buyerSession(), PRODUCT.id, {
      ...FILTERS,
      cursor: CURSOR,
      sort: 'LEAD_TIME_ASC',
      offerSort: 'PRICE_DESC',
      quantity: '7',
    });
    expect(resultsQuery(view)).toEqual({});
    expect(jest.mocked(callGateway).mock.calls[1][0].path).toBe('/v1/products/PRD_1/offers');
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it('retries sorted offers without adding a sort to an unfiltered continuation', async () => {
    const buyer = buyerSession();
    const origin = boundQuery(buyer, { cursor: CURSOR });
    const comparison = { ...origin, offerSort: 'LEAD_TIME_ASC' };
    mockReads({ read: 'directory', status: 503 });
    const view = await readPage(buyer, PRODUCT.id, {
      ...comparison,
      retryContext: 'discard',
      returnTo: '//outside.test',
      nextCursor: CURSOR,
      offerId: OFFER.id,
    });
    expect(resultsQuery(view)).toEqual(origin);
    expect(Object.fromEntries(retryUrl(view).searchParams)).toEqual(comparison);
    expect(Object.fromEntries(new FormData(comparisonForm(view, 'ترتیب پیشنهادها')))).toEqual(
      comparison,
    );
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it.each(
    [undefined, '', 'bad&returnTo=/orders', ` ${CURSOR}`, [CURSOR, CURSOR]].map((cursor) => ({
      cursor,
    })),
  )(
    'ignores comparison overrides without a single valid catalogue cursor %#',
    async ({ cursor }) => {
      const buyer = buyerSession();
      const expected = boundQuery(buyer, { ...FILTERS, sort: 'PRICE_ASC', quantity: '3' });
      mockReads({ read: 'directory', status: 503 });
      const view = await readPage(buyer, PRODUCT.id, {
        ...expected,
        cursor,
        offerSort: 'PRICE_DESC',
      });
      expect(resultsQuery(view)).toEqual(expected);
      expect(Object.fromEntries(retryUrl(view).searchParams)).toEqual(expected);
      expect(Object.fromEntries(new FormData(comparisonForm(view, 'ترتیب پیشنهادها')))).toEqual(
        expected,
      );
      expect(jest.mocked(callGateway).mock.calls[1][0].path).toBe(
        '/v1/products/PRD_1/offers?sort=PRICE_ASC',
      );
    },
  );

  it.each([{ offerSort: 'PRICE_DESC&x=1' }, { offerSort: ['PRICE_DESC', 'PRICE_ASC'] }])(
    'drops malformed offer sorts without losing the originating search %#',
    async ({ offerSort }) => {
      const buyer = buyerSession();
      const origin = boundQuery(buyer, { ...FILTERS, cursor: CURSOR, sort: 'LEAD_TIME_ASC' });
      mockReads({ read: 'directory', status: 503 });
      const view = await readPage(buyer, PRODUCT.id, { ...origin, offerSort });
      expect(resultsQuery(view)).toEqual(origin);
      expect(Object.fromEntries(retryUrl(view).searchParams)).toEqual(origin);
      expect(view.getByRole('combobox', { name: 'ترتیب' })).toHaveValue('LEAD_TIME_ASC');
    },
  );

  it.each([
    { q: ['one', 'two'], category: '  قطعات  ', limit: '050', kept: { category: 'قطعات' } },
    { q: '  واشر  ', category: ['A', 'B'], limit: ['50'], kept: { q: 'واشر' } },
    { q: 'x'.repeat(201), category: 'y'.repeat(101), limit: '100', kept: { limit: '100' } },
    { q: 'A\nB', category: 'C\u202eD', limit: '0', kept: {} },
    { q: ' ', category: '', limit: '10', kept: {} },
  ])(
    'drops malformed filters independently on return, retry and sort (#$#)',
    async ({ q, category, limit, kept }) => {
      const buyer = buyerSession();
      const sort = 'PRICE_DESC';
      const expected = boundQuery(buyer, { ...kept, sort });
      mockReads({ read: 'directory', status: 503 });
      const view = await readPage(
        buyer,
        PRODUCT.id,
        boundQuery(buyer, { q, category, limit, sort, cursor: CURSOR, offerSort: 'PRICE_ASC' }),
      );
      expect(resultsQuery(view)).toEqual(expected);
      expect(Object.fromEntries(retryUrl(view).searchParams)).toEqual(expected);
      expect(Object.fromEntries(new FormData(comparisonForm(view, 'ترتیب پیشنهادها')))).toEqual(
        expected,
      );
    },
  );

  it('reviews the selected supplier and returns to the same comparison without ordering', async () => {
    const buyer = {
      ...buyerSession(),
      accessToken: actingAccessToken('ORG-BUYER', ['PROCUREMENT_USER', 'UNION_ADMIN']),
    };
    const query = boundQuery(buyer, {
      ...FILTERS,
      cursor: CURSOR,
      sort: 'PRICE_ASC',
      offerSort: 'LEAD_TIME_ASC',
      quantity: '3',
    });
    const rival = { ...CATALOGUE_OFFER, id: 'OFR_2', supplierOrganizationId: RIVAL.organizationId };
    const snapshot = { offers: [CATALOGUE_OFFER, rival], suppliers: [SELLER, RIVAL] };
    mockReads(undefined, snapshot);
    const view = await readPage(buyer, PRODUCT.id, query);
    const form = comparisonForm(view, 'ثبت سفارش');
    const submit = jest.fn();
    form.addEventListener('submit', submit);
    const checkout = within(form);
    const summary = within(checkout.getByRole('region', { name: 'خلاصهٔ سفارش' }));
    const name = 'بررسی تأمین‌کننده';
    expect(summary.queryByRole('link')).toBeNull();
    fireEvent.change(checkout.getByRole('combobox'), { target: { value: rival.id } });
    const first = navigationLink(summary, name);
    expect(first.href).toBe(navigationLink(view, RIVAL.displayName).href);
    expect(new URL(first.href).pathname).toBe(`/suppliers/${RIVAL.id}`);

    const seller = navigationLink(view, SELLER.displayName);
    const row = within(view.getByRole('row', { name: new RegExp(SELLER.displayName) }));
    fireEvent.click(row.getByRole('button', { name: /انتخاب پیشنهاد/ }));
    expect(checkout.getByRole('combobox')).toHaveValue(CATALOGUE_OFFER.id);
    const quantity = checkout.getByRole('textbox');
    fireEvent.change(quantity, { target: { value: '' } });
    expect(new URL(navigationLink(summary, name).href).searchParams.has('quantity')).toBe(false);
    fireEvent.change(quantity, { target: { value: '۰۰۴' } });
    const selected = navigationLink(summary, name);
    expect(selected.href).toBe(seller.href);
    const destination = new URL(selected.href);
    expect(destination.pathname).toBe(`/suppliers/${SELLER.id}`);
    const comparison = { ...query, quantity: '4' };
    expect(Object.fromEntries(destination.searchParams)).toEqual({
      fromProduct: PRODUCT.id,
      fromOffer: CATALOGUE_OFFER.id,
      ...comparison,
    });
    const before = Array.from(new FormData(form));
    selected.addEventListener('click', (event) => event.preventDefault(), { once: true });
    fireEvent.click(selected);
    expect(submit).not.toHaveBeenCalled();
    expect(Array.from(new FormData(form))).toEqual(before);
    const target = reviewHash(seller);
    view.unmount();

    jest.mocked(callGateway).mockResolvedValueOnce(SELLER_RECORD);
    const detail = await readSupplier(buyer, destination);
    const back = navigationLink(detail, 'بازگشت به مقایسهٔ پیشنهادها', target);
    const url = new URL(back.href);
    expect(url.pathname).toBe(`/marketplace/${PRODUCT.id}`);
    const returned = Object.fromEntries(url.searchParams);
    expect(returned).toEqual(comparison);
    detail.unmount();

    mockReads(undefined, snapshot);
    const fresh = await readPage(buyer, PRODUCT.id, returned);
    expectReviewedOffer(fresh, url, CATALOGUE_OFFER.id);
    const reset = within(comparisonForm(fresh, 'ثبت سفارش'));
    expect(reset.getByRole('textbox')).toHaveValue('4');
    expect(reset.getByRole('combobox')).toHaveValue('');
    expect(reset.queryByRole('link', { name })).toBeNull();
    expect(reset.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
    expect(submitPlaceOrder).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
    for (const [request] of jest.mocked(callGateway).mock.calls) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(request).not.toHaveProperty('body');
    }
  });

  it('returns to the exact offer after a reorder with independent sorts and live quantity', async () => {
    const buyer = {
      ...buyerSession(),
      accessToken: actingAccessToken('ORG-BUYER', ['PROCUREMENT_USER', 'UNION_ADMIN']),
    };
    const search = {
      q: FILTERS.q,
      category: FILTERS.category,
      sort: 'PRICE_ASC',
      limit: FILTERS.limit,
      cursor: CURSOR,
    };
    const initial = boundQuery(buyer, { ...search, quantity: '3' });
    const catalogue = await readCatalogue(buyer, initial);
    const product = navigationLink(catalogue, PRODUCT.name);
    const productUrl = new URL(product.href);
    expect(Object.fromEntries(productUrl.searchParams)).toEqual(initial);
    catalogue.unmount();

    mockReads();
    const offers = await readPage(
      buyer,
      productUrl.pathname.slice('/marketplace/'.length),
      Object.fromEntries(productUrl.searchParams),
    );
    const sort = 'LEAD_TIME_ASC';
    fireEvent.change(offers.getByRole('combobox', { name: 'ترتیب' }), { target: { value: sort } });
    const form = comparisonForm(offers, 'ترتیب پیشنهادها');
    const sorted = Object.fromEntries(
      Array.from(new FormData(form), ([key, value]) => [key, String(value)] as const),
    );
    expect(sorted).toEqual({ ...initial, offerSort: sort });
    offers.unmount();

    const other = { ...CATALOGUE_OFFER, id: 'OFR_2', unitPriceMinor: '250000' };
    mockReads(undefined, { offers: [other, CATALOGUE_OFFER] });
    const view = await readPage(buyer, PRODUCT.id, sorted);
    const quantity = view.getByRole('textbox', { name: /تعداد برای مقایسه/ });
    const rows = view.getAllByRole('row', { name: new RegExp(SELLER.displayName) });
    expect(rows).toHaveLength(2);
    const supplier = navigationLink(within(rows[1]!), SELLER.displayName);
    const target = reviewHash(supplier);
    expect(reviewHash(navigationLink(within(rows[0]!), SELLER.displayName))).not.toBe(target);
    expect(supplier.closest('form')).toBeNull();
    for (const value of ['', '۰', '۱۰۰۰۰۰۱']) {
      fireEvent.change(quantity, { target: { value } });
      expect(new URL(supplier.href).searchParams.has('quantity')).toBe(false);
    }
    fireEvent.change(quantity, { target: { value: '۰۰۴' } });
    fireEvent.click(within(rows[0]!).getByRole('button', { name: /انتخاب پیشنهاد/ }));
    const selection = within(comparisonForm(view, 'ثبت سفارش'));
    expect(selection.getByRole('combobox')).toHaveValue(other.id);
    expect(navigationLink(selection, 'بررسی تأمین‌کننده').href).toBe(
      navigationLink(within(rows[0]!), SELLER.displayName).href,
    );
    const detailUrl = new URL(supplier.href);
    expect(detailUrl.pathname).toBe(`/suppliers/${SELLER.id}`);
    const params = Object.fromEntries(detailUrl.searchParams);
    const comparison = { ...sorted, quantity: '4' };
    expect(params).toEqual({
      fromProduct: PRODUCT.id,
      fromOffer: CATALOGUE_OFFER.id,
      ...comparison,
    });
    view.unmount();

    const beforeSupplier = jest.mocked(callGateway).mock.calls.length;
    jest.mocked(callGateway).mockResolvedValueOnce(SELLER_RECORD);
    const detail = await readSupplier(buyer, detailUrl);
    const panel = within(detail.getByRole('region', { name: 'عملکرد تأمین‌کننده' }));
    expect(panel.getByText(/در دسترس نیست/)).toBeInTheDocument();
    expect(panel.queryByRole('progressbar')).toBeNull();
    expect(
      jest
        .mocked(callGateway)
        .mock.calls.slice(beforeSupplier)
        .map(([request]) => request.path),
    ).toEqual([`/v1/suppliers/${SELLER.id}`]);
    const back = navigationLink(detail, 'بازگشت به مقایسهٔ پیشنهادها', target);
    expect(back.closest('form')).toBeNull();
    const returnUrl = new URL(back.href);
    expect(returnUrl.pathname).toBe(`/marketplace/${PRODUCT.id}`);
    const query = Object.fromEntries(returnUrl.searchParams);
    expect(query).toEqual(comparison);
    detail.unmount();

    const reads = jest.mocked(callGateway).mock.calls.length;
    const freshOffer = { ...CATALOGUE_OFFER, unitPriceMinor: '400000', version: 2 };
    mockReads(undefined, { offers: [freshOffer, other] });
    const returned = await readPage(buyer, returnUrl.pathname.slice('/marketplace/'.length), query);
    expectReviewedOffer(returned, returnUrl, freshOffer.id);
    expect(
      jest
        .mocked(callGateway)
        .mock.calls.slice(reads)
        .map(([request]) => request.path),
    ).toContain('/v1/products/PRD_1/offers?sort=LEAD_TIME_ASC');
    expect(returned.getByRole('combobox', { name: 'ترتیب' })).toHaveValue(sort);
    expect(returned.getByRole('textbox', { name: /تعداد برای مقایسه/ })).toHaveValue('4');
    const table = returned.getByRole('table');
    expect(table).toHaveTextContent(formatMoney(freshOffer.unitPriceMinor));
    expect(table).toHaveTextContent(formatMoney(1_600_000n));
    const checkout = within(returned.getByRole('form', { name: 'ثبت سفارش' }));
    expect(checkout.getByRole('combobox')).toHaveValue('');
    expect(checkout.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
    const results = resultsQuery(returned);
    expect(results).toEqual({ ...initial, quantity: '4' });
    returned.unmount();

    const listing = await readCatalogue(buyer, results);
    expect(jest.mocked(callGateway).mock.calls.at(-2)?.[0].path).toBe(
      `/v1/products?${new URLSearchParams(search)}`,
    );
    expect(listing.getByRole('combobox', { name: 'ترتیب' })).toHaveValue(search.sort);
    expect(listing.getByRole('textbox', { name: /تعداد درخواستی/ })).toHaveValue('4');
    const again = navigationLink(listing, PRODUCT.name);
    expect(Object.fromEntries(new URL(again.href).searchParams)).toEqual(results);
    for (const [request] of jest.mocked(callGateway).mock.calls) {
      expect(request.method ?? 'GET').toBe('GET');
      expect(request).not.toHaveProperty('body');
    }
    expect(submitPlaceOrder).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'withdrawn offer', offers: [], suppliers: [SELLER] },
    {
      reason: 'offer reassigned to another organization',
      offers: [{ ...CATALOGUE_OFFER, supplierOrganizationId: RIVAL.organizationId }],
      suppliers: [RIVAL, SELLER],
    },
    {
      reason: 'same record id under a different organization',
      offers: [{ ...CATALOGUE_OFFER, supplierOrganizationId: RIVAL.organizationId }],
      suppliers: [
        { ...RIVAL, id: SELLER.id },
        { ...SELLER, id: 'SUP_NEW' },
      ],
    },
    {
      reason: 'different record for the same organization',
      offers: [CATALOGUE_OFFER],
      suppliers: [{ ...SELLER, id: 'SUP_NEW' }],
    },
  ])(
    'keeps the comparison without targeting a replacement ($reason)',
    async ({ offers, suppliers }) => {
      const buyer = {
        ...buyerSession(),
        accessToken: actingAccessToken('ORG-BUYER', ['PROCUREMENT_USER', 'UNION_ADMIN']),
      };
      const query = boundQuery(buyer, { ...FILTERS, quantity: '3', sort: 'PRICE_ASC' });
      mockReads();
      const initial = await readPage(buyer, PRODUCT.id, query);
      const supplier = navigationLink(initial, SELLER.displayName);
      const target = reviewHash(supplier);
      const destination = new URL(supplier.href);
      initial.unmount();

      jest.mocked(callGateway).mockResolvedValueOnce(SELLER_RECORD);
      const detail = await readSupplier(buyer, destination);
      const back = navigationLink(detail, 'بازگشت به مقایسهٔ پیشنهادها', target);
      const url = new URL(back.href);
      const returned = Object.fromEntries(url.searchParams);
      expect(returned).toEqual(query);
      detail.unmount();

      const replacement = { ...CATALOGUE_OFFER, id: 'OFR_2' };
      mockReads(undefined, { offers: [replacement, ...offers], suppliers });
      const view = await readPage(buyer, url.pathname.slice('/marketplace/'.length), returned);
      expectReviewedOffer(view, url, null);
      expect(view.getByRole('textbox', { name: /تعداد برای مقایسه/ })).toHaveValue('3');
      expect(view.getAllByRole('button', { name: /انتخاب پیشنهاد/, pressed: false })).toHaveLength(
        offers.length + 1,
      );
      const checkout = within(comparisonForm(view, 'ثبت سفارش'));
      expect(checkout.getByRole('combobox')).toHaveValue('');
      expect(checkout.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
      expect(submitPlaceOrder).not.toHaveBeenCalled();
      expect(callGatewayWrite).not.toHaveBeenCalled();
    },
  );

  it.each([
    { reason: 'insufficient data', message: /تعداد سفارش‌های واجد شرایط.*کافی نیست/ },
    { reason: '503', message: /دریافت امتیاز ممکن نشد/ },
  ])(
    'keeps a read-only comparison when owner performance is unavailable ($reason)',
    async ({ reason, message }) => {
      const owner = {
        ...buyerSession(SELLER.organizationId),
        accessToken: actingAccessToken(SELLER.organizationId, ['SUPPLIER']),
      };
      const results = boundQuery(owner, { ...FILTERS, cursor: CURSOR, quantity: '5' });
      const query = { ...results, offerSort: 'PRICE_DESC' };
      mockReads();
      const offers = await readPage(owner, PRODUCT.id, query);
      expect(offers.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
      const link = navigationLink(offers, SELLER.displayName);
      const target = reviewHash(link);
      const destination = new URL(link.href);
      expect(Object.fromEntries(destination.searchParams)).toEqual({
        fromProduct: PRODUCT.id,
        fromOffer: CATALOGUE_OFFER.id,
        ...query,
      });
      offers.unmount();

      const gateway = jest.mocked(callGateway).mockResolvedValueOnce(SELLER_RECORD);
      if (reason === '503') {
        gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'performance'));
      } else {
        gateway.mockResolvedValueOnce({
          data: {
            supplierId: SELLER.id,
            organizationId: SELLER.organizationId,
            status: 'UNAVAILABLE',
            reason: 'INSUFFICIENT_DATA',
          },
          correlationId: 'performance',
        });
      }
      const detail = await readSupplier(owner, destination);
      expect(gateway.mock.calls.at(-1)?.[0]).toMatchObject({
        path: `/v1/suppliers/${SELLER.id}/performance`,
        credential: { organizationId: SELLER.organizationId },
      });
      const panel = detail.getByRole('region', { name: 'عملکرد تأمین‌کننده' });
      expect(panel).toHaveTextContent(message);
      expect(within(panel).queryByRole('progressbar')).toBeNull();
      const back = navigationLink(detail, 'بازگشت به مقایسهٔ پیشنهادها', target);
      const returnUrl = new URL(back.href);
      const returned = Object.fromEntries(returnUrl.searchParams);
      expect(returned).toEqual(query);
      detail.unmount();

      mockReads();
      const comparison = await readPage(
        owner,
        returnUrl.pathname.slice('/marketplace/'.length),
        returned,
      );
      expectReviewedOffer(comparison, returnUrl, CATALOGUE_OFFER.id);
      expect(comparison.getByRole('combobox', { name: 'ترتیب' })).toHaveValue(query.offerSort);
      expect(resultsQuery(comparison)).toEqual(results);
      expect(submitPlaceOrder).not.toHaveBeenCalled();
      expect(callGatewayWrite).not.toHaveBeenCalled();
    },
  );

  it.each(['product', 'offers', 'directory'] as const)(
    'recovers from a %s 503 by reading the same comparison again without ordering',
    async (read) => {
      const buyer = buyerSession();
      const sort = 'LEAD_TIME_ASC';
      const query = boundQuery(buyer, { ...FILTERS, sort, quantity: '5' });
      mockReads({ read, status: 503 });
      const failed = await readPage(buyer, PRODUCT.id, { ...query, extra: 'discard' });
      if (read === 'directory') {
        const table = within(failed.getByRole('table'));
        expect(table.getByText('وضعیت نامشخص')).toBeInTheDocument();
        expect(table.getByText('فقط برای مقایسه')).toBeInTheDocument();
        expect(table.getByText(formatMoney(OFFER.unitPriceMinor))).toBeInTheDocument();
        expect(table.getByText('۵ روز')).toBeInTheDocument();
        expect(table.queryByRole('button')).toBeNull();
        expect(failed.container).not.toHaveTextContent(SELLER.displayName);
        const sortForm = comparisonForm(failed, 'ترتیب پیشنهادها');
        expect(Object.fromEntries(new FormData(sortForm))).toEqual(query);
      } else {
        expect(failed.getByRole('alert')).toHaveTextContent(read + '-failure');
        expect(failed.queryByRole('table')).toBeNull();
      }
      expect(failed.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
      const url = retryUrl(failed);
      expect(url.origin).toBe(window.location.origin);
      expect(url.pathname).toBe('/marketplace/' + PRODUCT.id);
      expect([...url.searchParams]).toHaveLength(Object.keys(query).length);
      expect(resultsQuery(failed)).toEqual(query);
      const params = Object.fromEntries(url.searchParams);
      expect(params).toEqual(query);
      failed.unmount();

      const firstReads = jest.mocked(callGateway).mock.calls.length;
      mockReads();
      const recovered = await readPage(
        buyer,
        decodeURIComponent(url.pathname.split('/')[2]!),
        params,
      );
      const calls = jest.mocked(callGateway).mock.calls.slice(firstReads);
      for (const [request] of calls) expect(request.method ?? 'GET').toBe('GET');
      expect(calls.map(([request]) => request.path)).toEqual(
        expect.arrayContaining([
          '/v1/products/PRD_1',
          '/v1/products/PRD_1/offers?sort=LEAD_TIME_ASC',
          '/v1/suppliers?limit=200&organizationId=ORG-SELLER',
        ]),
      );
      expect(recovered.getByRole('combobox', { name: 'ترتیب' })).toHaveValue(sort);
      expect(recovered.getByRole('textbox', { name: /تعداد برای مقایسه/ })).toHaveValue('5');
      expect(recovered.queryByRole('link', { name: /تلاش دوباره/ })).toBeNull();
      const table = within(recovered.getByRole('table'));
      expect(table.getByText('واجد صلاحیت')).toBeInTheDocument();
      expect(table.getByText(formatMoney(OFFER.unitPriceMinor))).toBeInTheDocument();
      const checkout = within(recovered.getByRole('form', { name: 'ثبت سفارش' }));
      expect(checkout.getByRole('combobox')).toHaveValue('');
      expect(checkout.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
      fireEvent.click(table.getByRole('button', { name: /انتخاب پیشنهاد/ }));
      expect(checkout.getByRole('combobox')).toHaveValue(OFFER.id);
      expect(checkout.getByRole('region', { name: 'خلاصهٔ سفارش' })).toHaveTextContent(
        formatMoney(1_500_000n),
      );
      expect(submitPlaceOrder).not.toHaveBeenCalled();
      expect(callGatewayWrite).not.toHaveBeenCalled();
    },
  );

  it.each([
    { standing: 'وضعیت نامشخص', suppliers: [], retryable: true },
    {
      standing: 'معلق',
      suppliers: [{ ...SELLER, status: 'SUSPENDED' as const }],
      retryable: false,
    },
    { standing: 'فاقد صلاحیت', suppliers: [{ ...SELLER, qualifiedFor: [] }], retryable: false },
  ])(
    'keeps the offer comparison-only when the directory returns $standing on retry',
    async ({ standing, suppliers, retryable }) => {
      const buyer = buyerSession();
      const query = boundQuery(buyer, { sort: 'PRICE_DESC', quantity: '7' });
      mockReads({ read: 'directory', status: 503 });
      const first = await readPage(buyer, PRODUCT.id, query);
      const url = retryUrl(first);
      first.unmount();

      mockReads(undefined, { suppliers });
      const view = await readPage(buyer, PRODUCT.id, Object.fromEntries(url.searchParams));
      const table = within(view.getByRole('table'));
      expect(table.getByText(standing)).toBeInTheDocument();
      expect(table.getByText('فقط برای مقایسه')).toBeInTheDocument();
      expect(table.getByText(formatMoney(OFFER.unitPriceMinor))).toBeInTheDocument();
      expect(table.queryByRole('button')).toBeNull();
      expect(view.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
      if (retryable) {
        expect(Object.fromEntries(retryUrl(view).searchParams)).toEqual(query);
      } else {
        expect(view.queryByText(/تلاش دوباره/)).toBeNull();
      }
      expect(submitPlaceOrder).not.toHaveBeenCalled();
      expect(callGatewayWrite).not.toHaveBeenCalled();
    },
  );

  it('reloads mixed standing with the applied search, context, sort and live valid quantity', async () => {
    const buyer = buyerSession();
    const origin = boundQuery(buyer, {
      ...FILTERS,
      cursor: CURSOR,
      sort: 'LEAD_TIME_ASC',
      quantity: '5',
    });
    const query = { ...origin, offerSort: 'PRICE_DESC' };
    mockReads(undefined, {
      offers: [
        CATALOGUE_OFFER,
        { ...CATALOGUE_OFFER, id: 'OFR_2', supplierOrganizationId: 'ORG-MISSING' },
      ],
    });
    const view = await readPage(buyer, PRODUCT.id, query);
    expect(resultsQuery(view)).toEqual(origin);
    const table = within(view.getByRole('table'));
    expect(table.getByText('وضعیت نامشخص')).toBeInTheDocument();
    fireEvent.click(table.getByRole('button', { name: /انتخاب پیشنهاد/ }));
    const order = new FormData(comparisonForm(view, 'ثبت سفارش'));
    expect([...order.keys()].sort()).toEqual(
      [
        CSRF_FIELD,
        SUBMISSION_FIELD,
        offerStampField(CATALOGUE_OFFER.id),
        'offerId',
        'quantity',
      ].sort(),
    );
    fireEvent.change(view.getByRole('combobox', { name: 'ترتیب' }), {
      target: { value: 'PRICE_ASC' },
    });
    const quantity = view.getByRole('textbox', { name: /تعداد برای مقایسه/ });
    fireEvent.change(quantity, { target: { value: '۷' } });
    const form = comparisonForm(view, /تلاش دوباره/);
    expect(form.method).toBe('get');
    expect(form.action).toBe(window.location.origin + '/marketplace/' + PRODUCT.id);
    expect(form).toHaveAttribute('rel', 'noreferrer');
    const submissions: FormData[] = [];
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      submissions.push(new FormData(form));
    });
    fireEvent.click(within(form).getByRole('button', { name: /تلاش دوباره/ }));
    expect(submissions).toHaveLength(1);
    expect(Object.fromEntries(submissions[0]!)).toEqual({ ...query, quantity: '7' });
    fireEvent.change(quantity, { target: { value: '۰' } });
    expect(new FormData(form).has('quantity')).toBe(false);
    expect(submitPlaceOrder).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  describe('mixed standing refresh', () => {
    const cheaper = {
      ...CATALOGUE_OFFER,
      id: 'OFR_2',
      supplierOrganizationId: RIVAL.organizationId,
      unitPriceMinor: '200000',
    };
    const unknown = { ...CATALOGUE_OFFER, id: 'OFR_3', supplierOrganizationId: 'ORG-MISSING' };

    async function requestRefresh(
      buyer: WebSession,
      filters: Record<string, string> = {},
    ): Promise<{ query: Record<string, string>; previous: FormData }> {
      const origin = boundQuery(buyer, { ...filters, quantity: '2' });
      mockReads(undefined, {
        offers: [cheaper, CATALOGUE_OFFER, unknown],
        suppliers: [SELLER, RIVAL],
      });
      const view = await readPage(buyer, PRODUCT.id, origin);
      const form = comparisonForm(view, 'ثبت سفارش');
      fireEvent.change(within(form).getByRole('combobox'), {
        target: { value: CATALOGUE_OFFER.id },
      });
      fireEvent.change(within(form).getByRole('textbox'), { target: { value: '۰۰۷' } });
      expect(form).toHaveTextContent(`جمع برآوردی: ${formatMoney(2100000n)}`);
      const previous = new FormData(form);
      const query = recheckQuery(comparisonForm(view, /تلاش دوباره/));
      expect(query).toEqual({ ...origin, quantity: '7' });
      expect(Object.values(window.sessionStorage)).toEqual([
        expect.stringMatching(/^\d+:[a-z0-9]+\.[a-f0-9]{64}:[a-z0-9]+\.[a-f0-9]{64}$/),
      ]);
      view.unmount();
      return { query, previous };
    }

    it.each([
      ['default order', {}],
      [
        'separate offer sort',
        { ...FILTERS, cursor: CURSOR, sort: 'LEAD_TIME_ASC', offerSort: 'PRICE_DESC' },
      ],
    ] as const)(
      'submits only the reviewed seller and count after refresh with %s',
      async (_, filters) => {
        const buyer = buyerSession();
        const { query, previous } = await requestRefresh(buyer, filters);
        mockReads(undefined, {
          offers: [CATALOGUE_OFFER, cheaper, unknown],
          suppliers: [RIVAL, SELLER],
        });
        const fresh = await readPage(buyer, PRODUCT.id, query);
        const form = comparisonForm(fresh, 'ثبت سفارش');
        const checkout = within(form);
        expect(window.sessionStorage).toHaveLength(0);
        expect(checkout.getByRole('combobox')).toHaveValue(CATALOGUE_OFFER.id);
        expect(checkout.getByRole('textbox')).toHaveValue('7');
        const summary = checkout.getByRole('region', { name: 'خلاصهٔ سفارش' });
        expect(summary).toHaveTextContent(SELLER.displayName);
        expect(summary).toHaveTextContent(formatMoney(2100000n));
        const refreshed = new FormData(form);
        const submissionId = String(refreshed.get(SUBMISSION_FIELD));
        expect(submissionId).not.toBe(previous.get(SUBMISSION_FIELD));
        expect(isBoundSubmissionId(submissionId, buyer)).toBe(true);
        const submit = jest.mocked(submitPlaceOrder);
        expect(submit).not.toHaveBeenCalled();
        submit.mockResolvedValueOnce({
          kind: 'OFFER_CHANGED',
          correlationId: 'COR_STALE',
          reviewQuantity: '7',
        });
        fireEvent.click(checkout.getByRole('button', { name: 'ثبت سفارش' }));
        expect(await fresh.findByRole('link', { name: 'دیدن دوبارهٔ پیشنهادها' })).toBeVisible();
        expect(submit).toHaveBeenCalledTimes(1);
        const sent = submit.mock.calls[0]![1];
        expect(sent.getAll('offerId')).toEqual([CATALOGUE_OFFER.id]);
        expect(sent.getAll('quantity')).toEqual(['7']);
        expect(sent.get(CSRF_FIELD)).toBe(buyer.csrfToken);
        expect(sent.get(SUBMISSION_FIELD)).toBe(submissionId);
        const stamp = sent.get(offerStampField(CATALOGUE_OFFER.id));
        expect(stamp).toBe(refreshed.get(offerStampField(CATALOGUE_OFFER.id)));
        expect(drawnOffer(buyer, stamp, CATALOGUE_OFFER.id)).toMatchObject({
          version: CATALOGUE_OFFER.version,
        });
        expect(drawnOffer(buyer, stamp, cheaper.id)).toBeNull();
        expect(sent.has('unitPriceMinor')).toBe(false);
      },
    );

    it.each(['organization', 'quantity'] as const)(
      'does not restore a choice across a change of %s',
      async (change) => {
        const buyer = buyerSession();
        const { query } = await requestRefresh(buyer);
        const viewer = change === 'organization' ? buyerSession('ORG-OTHER') : buyer;
        const search =
          change === 'organization'
            ? boundQuery(viewer, { quantity: '7' })
            : { ...query, quantity: '8' };
        mockReads(undefined, {
          offers: [cheaper, CATALOGUE_OFFER, unknown],
          suppliers: [SELLER, RIVAL],
        });
        const fresh = await readPage(viewer, PRODUCT.id, search);
        const checkout = within(comparisonForm(fresh, 'ثبت سفارش'));
        expect(checkout.getByRole('combobox')).toHaveValue('');
        expect(checkout.getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
        expect(window.sessionStorage).toHaveLength(0);
        expect(submitPlaceOrder).not.toHaveBeenCalled();
        expect(callGatewayWrite).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['withdrawn', [], SELLER],
      ['short of stock', [{ ...CATALOGUE_OFFER, availableQuantity: 6 }], SELLER],
      ['quoting a new price', [{ ...CATALOGUE_OFFER, unitPriceMinor: '300001' }], SELLER],
      [
        'unqualified in the catalogue',
        [{ ...CATALOGUE_OFFER, supplierQualification: 'UNAVAILABLE' }],
        SELLER,
      ],
      ['suspended in the directory', [CATALOGUE_OFFER], { ...SELLER, status: 'SUSPENDED' }],
    ] as const)('requires a new choice when the seller is %s', async (_, offers, supplier) => {
      const buyer = buyerSession();
      const { query } = await requestRefresh(buyer);
      mockReads(undefined, { offers: [cheaper, ...offers, unknown], suppliers: [supplier, RIVAL] });
      const fresh = await readPage(buyer, PRODUCT.id, query);
      const form = comparisonForm(fresh, 'ثبت سفارش');
      const checkout = within(form);
      expect(form).toHaveTextContent(/پیشنهاد انتخاب‌شده تغییر کرده/);
      expect(checkout.getByRole('textbox')).toHaveValue('7');
      const choice = checkout.getByRole('combobox');
      expect(choice).toHaveValue('');
      const confirm = checkout.getByRole('button', { name: 'ثبت سفارش' });
      expect(confirm).toBeDisabled();
      expect(fireEvent.submit(form)).toBe(false);
      fireEvent.change(choice, { target: { value: cheaper.id } });
      expect(confirm).toBeEnabled();
      expect(checkout.getByRole('region', { name: 'خلاصهٔ سفارش' })).toHaveTextContent(
        RIVAL.displayName,
      );
      expect(submitPlaceOrder).not.toHaveBeenCalled();
      expect(callGatewayWrite).not.toHaveBeenCalled();
    });
  });

  it.each(['product', 'offers'] as const)(
    'keeps offers hidden after a denied %s read',
    async (read) => {
      mockReads({ read, status: 403 });
      const view = await readPage(buyerSession(), PRODUCT.id, {});
      expect(view.getByText('دسترسی ندارید')).toBeInTheDocument();
      expect(view.queryByRole('link', { name: /تلاش دوباره/ })).toBeNull();
      expect(view.queryByRole('table')).toBeNull();
      expect(view.container).not.toHaveTextContent('بازرگانی البرز');
      expect(view.container).not.toHaveTextContent(formatMoney(OFFER.unitPriceMinor));
      expect(view.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
      expect(callGatewayWrite).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: 'unfiltered', filters: null },
    { name: 'sorted', filters: { sort: 'PRICE_DESC' } },
    { name: 'quantity-only', filters: { quantity: '7' } },
    { name: 'sorted with quantity', filters: { sort: 'LEAD_TIME_ASC', quantity: '5' } },
    { name: 'catalogue', filters: FILTERS },
    { name: 'continued', filters: { cursor: CURSOR, sort: 'PRICE_ASC', offerSort: 'PRICE_DESC' } },
    { name: 'unknown standing', filters: null, directory: true },
  ])('rejects a stale $name retry before any reads or orders', async ({ filters, directory }) => {
    const buyer = buyerSession();
    mockReads({ read: directory ? 'directory' : 'product', status: 503 });
    const query = directory ? { sort: 'unknown', quantity: ['5', '7'] } : filters;
    const failed = await readPage(buyer, PRODUCT.id, query ? boundQuery(buyer, query) : {});
    const url = retryUrl(failed);
    expect(url.pathname).toBe('/marketplace/' + PRODUCT.id);
    const params = Object.fromEntries(url.searchParams);
    expect(params).toEqual(boundQuery(buyer, filters ?? { from: 'offers' }));
    failed.unmount();
    jest.mocked(callGateway).mockClear();
    const switched = await readPage(buyerSession('ORG-OTHER'), PRODUCT.id, params);
    expect(switched.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeInTheDocument();
    expect(switched.queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(callGateway).not.toHaveBeenCalled();
    expect(submitPlaceOrder).not.toHaveBeenCalled();
    expect(callGatewayWrite).not.toHaveBeenCalled();
  });

  it.each([
    { quantity: '5', expected: ['5'] },
    { quantity: '05', expected: [] },
    { quantity: '0', expected: [] },
    { quantity: '1000001', expected: [] },
    { quantity: ['5', '7'], expected: [] },
  ])(
    'keeps the selected sort and only a canonical URL quantity ($quantity)',
    async ({ quantity, expected }) => {
      const buyer = buyerSession();
      mockReads();
      const sort = 'LEAD_TIME_ASC';
      const query = boundQuery(buyer, { sort, quantity });
      const view = await readPage(buyer, PRODUCT.id, query);
      expect(view.getByRole('textbox', { name: /تعداد برای مقایسه/ })).toHaveValue(
        expected[0] ?? '',
      );
      const form = view.getByRole('form', { name: 'ترتیب پیشنهادها' });
      if (!(form instanceof HTMLFormElement)) throw new Error('Expected the offers sort form');
      expect(form.method).toBe('get');
      const submissions: FormData[] = [];
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        submissions.push(new FormData(form));
      });
      fireEvent.click(within(form).getByRole('button', { name: 'اعمال' }));
      expect(submissions).toHaveLength(1);
      const data = submissions[0]!;
      expect(data.getAll('ctx')).toEqual([query.ctx]);
      expect(data.getAll('sort')).toEqual([sort]);
      expect(data.getAll('quantity')).toEqual(expected);
      expect([...data.keys()]).toHaveLength(2 + expected.length);
    },
  );
});

describe('the offers page: «حالت نمایشی» (Q-14)', () => {
  it('is drawn when the provider is simulated', () => {
    const view = render_(undefined, undefined, 'SIMULATED');
    expect(view.getByText('حالت نمایشی')).toBeInTheDocument();
  });

  it('is absent when it is not', () => {
    const view = render_(undefined, undefined, 'REAL');
    expect(view.queryByText('حالت نمایشی')).toBeNull();
  });
});
