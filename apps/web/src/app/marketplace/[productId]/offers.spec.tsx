import type { ReactNode } from 'react';
import { fireEvent, render, within } from '@testing-library/react';
import type { DemoMode } from '@/lib/demo-mode';
import { axe } from 'jest-axe';

import { OffersScreen } from './OffersScreen';
import ProductOffersPage from './page';
import { formatMoney } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { callGateway } from '@/server/gateway';
import type { Offer, OffersPage, Product, ReadResult } from '@/server/marketplace';
import { boundQuery, TEST_CONTEXT } from '@/test/page-context';
import { actingAccessToken } from '@/test/session-token';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({ callGateway: jest.fn() }));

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

describe('resubmitting the offers page sort', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      API_GATEWAY_URL: 'http://gateway.test:3000',
      OIDC_ISSUER_URL: 'http://issuer.test/realms/rasta',
      OIDC_CLIENT_ID: 'rasta-web',
      WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
      WEB_SESSION_SECRET: 'synthetic-offers-session-key-for-tests-only',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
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
      const organizationId = 'ORG-BUYER';
      const buyer = {
        subject: 'user-test',
        username: 'buyer',
        organizationId,
        csrfToken: 'test-csrf',
        accessToken: actingAccessToken(organizationId, ['PROCUREMENT_USER']),
        refreshToken: 'test-refresh',
        accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
        issuedAt: Math.floor(Date.now() / 1000),
      };
      const seller = {
        id: 'SUP_9',
        organizationId: 'ORG-SELLER',
        displayName: 'بازرگانی البرز',
        status: 'ACTIVE',
        capabilities: ['GOODS_SUPPLY'],
        qualifiedFor: ['GOODS_SUPPLY'],
        registeredAt: '2026-08-01T08:00:00.000Z',
      };
      jest.mocked(currentSession).mockResolvedValueOnce(buyer);
      jest
        .mocked(callGateway)
        .mockReset()
        .mockResolvedValueOnce({ data: PRODUCT, correlationId: 'product' })
        .mockResolvedValueOnce({
          data: {
            items: [
              {
                ...OFFER,
                supplierOrganizationId: seller.organizationId,
                supplierQualification: 'QUALIFIED',
              },
            ],
          },
          correlationId: 'offers',
        })
        .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure' })
        .mockResolvedValueOnce({
          data: { items: [seller], nextCursor: null, hasMore: false },
          correlationId: 'directory',
        });

      const sort = 'LEAD_TIME_ASC';
      const query = boundQuery(buyer, { sort, quantity });
      const page = await ProductOffersPage({
        params: Promise.resolve({ productId: PRODUCT.id }),
        searchParams: Promise.resolve(query),
      });
      const view = render(<>{(page.props as { children: ReactNode }).children}</>);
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
