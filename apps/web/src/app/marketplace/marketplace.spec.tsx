import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { globalFetchStub } from '@rasta/testing';
import { render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';

import { MarketplaceScreen } from './MarketplaceScreen';
import { formatMoney } from '@/lib/format';
import type { Offer, ProductPage, ProductSearchQuery, ReadResult } from '@/server/marketplace';
import { TEST_CONTEXT } from '@/test/page-context';

/**
 * The marketplace search screen, in every state the service can put it in.
 * Mirrors `assets.spec.tsx`/`maintenance.spec.tsx`.
 */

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
        const { getAllByRole, getByRole } = render(
          <MarketplaceScreen
            buyerOrganizationId="ORG_BUYER"
            demoMode="REAL"
            result={page({ items })}
            query={{ context: TEST_CONTEXT, sort, q: 'قطعه', category: 'PARTS' }}
          />,
        );
        expect(getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
          expected.map((id) => `/marketplace/${id}?sort=${sort}&ctx=${TEST_CONTEXT}`),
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
