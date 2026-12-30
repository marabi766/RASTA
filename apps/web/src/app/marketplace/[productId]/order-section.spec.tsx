import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { MAX_AMOUNT_MINOR } from '@rasta/contracts';

import { formatMoney } from '@/lib/format';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { offerStampField } from '@/lib/place-order-fields';
import { currentSession } from '@/server/current-session';
import { callGateway } from '@/server/gateway';
import { drawnOffer, stampOffer as signOffer } from '@/server/offer-stamp';
import { pageContext } from '@/server/page-context';
import { mintSubmissionId } from '@/server/submission';
import type { WebSession } from '@/server/session';
import type { SupplierSummary } from '@/server/suppliers';
import type { DemoMode } from '@/lib/demo-mode';
import { saveUnresolvedOrder } from '@/lib/unresolved-order';
import type { Offer, OffersPage, Product, ReadResult } from '@/server/marketplace';

import { OffersScreen, type OffersScreenProps } from './OffersScreen';
import MarketplacePage from '../page';
import ProductOffersPage from './page';
import { submitPlaceOrder } from './place-order-actions';
import { bindingOf } from '@/test/unresolved-binding';
import { actingAccessToken } from '@/test/session-token';
import { TEST_CONTEXT } from '@/test/page-context';

/**
 * The order section of the offers screen: who it is shown to, which offers it
 * lets a person choose, and that it is absent when the page does not offer it.
 */

jest.mock('./place-order-actions', () => ({ submitPlaceOrder: jest.fn() }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({ callGateway: jest.fn() }));

const OFFER = (id: string, supplier: string): Offer => ({
  id,
  productId: 'PRD_1',
  supplierOrganizationId: supplier,
  unitPriceMinor: '300000',
  currency: 'IRR',
  availableQuantity: 15,
  leadTimeDays: 5,
  minimumQuantity: 1,
  version: 1,
  supplierQualification: 'QUALIFIED',
});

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

const ORDERING = {
  csrfToken: 'csrf-token-for-this-session',
  mintSubmissionId: () => 'sub_AAAAAAAAAAAAAAAAAAAA',
  stampOffer: (offer: Offer) => `stamp-${offer.id}`,
  organizationId: 'ORG-DEH-0001',
  binding: bindingOf('owner-tag', 'session-tag'),
  sessionMaxAgeSeconds: 3600,
};

function qualified(organizationId: string): SupplierSummary {
  return {
    id: 'SUP_' + organizationId,
    organizationId,
    displayName: 'بازرگانی البرز',
    status: 'ACTIVE',
    capabilities: ['GOODS_SUPPLY'],
    qualifiedFor: ['GOODS_SUPPLY'],
    registeredAt: '2026-08-01T08:00:00.000Z',
  };
}

function screen(
  offers: ReadResult<OffersPage>,
  ordering: OffersScreenProps['ordering'] | null = ORDERING,
  product: ReadResult<Product> = { kind: 'OK', data: PRODUCT },
  demoMode: DemoMode = 'SIMULATED',
  suppliers = new Map(
    (offers.kind === 'OK' ? offers.data.items : []).map(({ supplierOrganizationId: id }) => [
      id,
      qualified(id),
    ]),
  ),
  supplierScope?: OffersScreenProps['supplierScope'],
) {
  return render(
    <OffersScreen
      context={TEST_CONTEXT}
      demoMode={demoMode}
      product={product}
      offers={offers}
      suppliers={suppliers}
      supplierScope={supplierScope}
      productId="PRD_1"
      sort="PRICE_ASC"
      ordering={ordering ?? undefined}
    />,
  );
}

const page = (...items: Offer[]): ReadResult<OffersPage> => ({ kind: 'OK', data: { items } });

describe('pilot order placement (Q-14)', () => {
  it.each(['SERVICE', 'UNKNOWN'])('keeps %s readable without applying goods approval', (kind) => {
    const ordering = {
      ...ORDERING,
      mintSubmissionId: jest.fn(ORDERING.mintSubmissionId),
      stampOffer: jest.fn(ORDERING.stampOffer),
    };
    const { getByText, getByRole, queryByRole, queryByText } = screen(
      page(OFFER('OFR_1', 'ORG-DEH-0002')),
      ordering,
      { kind: 'OK', data: { ...PRODUCT, kind, name: 'تعمیر پمپ' } },
    );
    expect(getByRole('table')).toBeInTheDocument();
    expect(getByText('بازرگانی البرز')).toBeInTheDocument();
    expect(within(getByRole('table')).queryByRole('link')).toBeNull();
    expect(queryByText('واجد صلاحیت')).toBeNull();
    expect(getByText('وضعیت نامشخص')).toBeInTheDocument();
    expect(getByText('سفارش قطعات فقط برای کالاهاست')).toBeInTheDocument();
    expect(queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(ordering.mintSubmissionId).not.toHaveBeenCalled();
    expect(ordering.stampOffer).not.toHaveBeenCalled();
  });

  it('still shows a suspended supplier on a service offer', () => {
    const supplier = { ...qualified('ORG-DEH-0002'), status: 'SUSPENDED' as const };
    const { getByText } = screen(
      page(OFFER('OFR_1', supplier.organizationId)),
      ORDERING,
      { kind: 'OK', data: { ...PRODUCT, kind: 'SERVICE' } },
      'SIMULATED',
      new Map([[supplier.organizationId, supplier]]),
    );
    expect(getByText('معلق')).toBeInTheDocument();
  });

  it.each(['REAL', 'UNKNOWN'] as const)(
    'keeps offers readable without minting order credentials for %s',
    (mode) => {
      const ordering = {
        ...ORDERING,
        mintSubmissionId: jest.fn(ORDERING.mintSubmissionId),
        stampOffer: jest.fn(ORDERING.stampOffer),
      };
      const { getByText, getByRole, queryByRole, queryByText } = screen(
        page(OFFER('OFR_1', 'ORG-DEH-0002')),
        ordering,
        { kind: 'OK', data: PRODUCT },
        mode,
      );
      expect(getByRole('table')).toBeInTheDocument();
      expect(queryByText('وضعیت درگاه پرداخت معلوم نیست')).toBeNull();
      expect(queryByText('حالت نمایشی')).toBeNull();
      expect(getByText('ثبت سفارش اکنون در دسترس نیست')).toBeInTheDocument();
      expect(queryByRole('button', { name: /انتخاب پیشنهاد/ })).toBeNull();
      expect(
        getByText(
          mode === 'REAL' ? /فقط با پرداخت شبیه‌سازی‌شده/ : /اطلاعات روش پرداخت خوانده نشد/,
        ),
      ).toBeInTheDocument();
      expect(queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
      expect(ordering.mintSubmissionId).not.toHaveBeenCalled();
      expect(ordering.stampOffer).not.toHaveBeenCalled();
    },
  );

  it('offers it, labelled, while the provider is simulated', () => {
    const { getByText, getByRole } = screen(
      page(OFFER('OFR_1', 'ORG-DEH-0002')),
      ORDERING,
      { kind: 'OK', data: PRODUCT },
      'SIMULATED',
    );
    expect(getByText('حالت نمایشی')).toBeInTheDocument();
    expect(getByRole('form', { name: 'ثبت سفارش' })).toBeInTheDocument();
  });
});

describe('the order section', () => {
  const first = OFFER('OFR_1', 'ORG_OTHER');

  function signedBuyer() {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env,
      API_GATEWAY_URL: 'http://gateway.test:3000',
      OIDC_ISSUER_URL: 'http://issuer.test/realms/rasta',
      OIDC_CLIENT_ID: 'rasta-web',
      WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
      WEB_SESSION_SECRET: 'synthetic-order-selection-key-for-tests-only',
    });
    const session: WebSession = {
      subject: 'user-1',
      username: 'buyer',
      organizationId: ORDERING.organizationId,
      csrfToken: ORDERING.csrfToken,
      accessToken: actingAccessToken(ORDERING.organizationId, ['PROCUREMENT_USER']),
      refreshToken: 'test-refresh',
      accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
      issuedAt: Math.floor(Date.now() / 1000),
    };
    return { env, session };
  }

  async function loadComparison(query: Record<string, string>, ...items: Offer[]) {
    const sellers = items.map((item) => qualified(item.supplierOrganizationId));
    const gateway = jest.mocked(callGateway).mockClear();
    gateway
      .mockResolvedValueOnce({ data: PRODUCT, correlationId: 'product' })
      .mockResolvedValueOnce({ data: { items }, correlationId: 'offers' })
      .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure' })
      .mockResolvedValueOnce({
        data: { items: sellers, nextCursor: null, hasMore: false },
        correlationId: 'directory',
      });
    const tree = await ProductOffersPage({
      params: Promise.resolve({ productId: PRODUCT.id }),
      searchParams: Promise.resolve(query),
    });
    cleanup();
    const view = render(<>{(tree.props as { children: ReactNode }).children}</>);
    const sort = query.offerSort ?? query.sort;
    expect(gateway.mock.calls[1]?.[0].path).toBe(
      sort ? `/v1/products/PRD_1/offers?sort=${sort}` : '/v1/products/PRD_1/offers',
    );
    for (const [request] of gateway.mock.calls) expect(request.method ?? 'GET').toBe('GET');
    expect(submitPlaceOrder).not.toHaveBeenCalled();
    const form = view.getByRole('form', { name: 'ثبت سفارش' }) as HTMLFormElement;
    const checkout = within(form);
    expect(checkout.getByRole('textbox')).toHaveValue(query.quantity ?? '');
    const comparison = view.getByRole('textbox', { name: /تعداد برای مقایسه/ });
    expect(comparison).toHaveValue(query.quantity ?? '');
    return {
      view,
      form,
      checkout,
      comparison,
      rows: within(view.getByRole('table')).getAllByRole('row').slice(1),
      sort: view.getByRole('form', { name: 'ترتیب پیشنهادها' }) as HTMLFormElement,
    };
  }

  async function visit(query: Record<string, string>, ...items: Offer[]) {
    const result = await loadComparison(query, ...items);
    expect(result.checkout.getByRole('combobox')).toHaveValue('');
    expect(result.checkout.getByRole('button')).toBeDisabled();
    return result;
  }

  function submitSort(form: HTMLFormElement, sort: string): FormData {
    expect(form.method).toBe('get');
    expect(form.getAttribute('action')).toBe('/marketplace/PRD_1');
    fireEvent.change(within(form).getByRole('combobox'), { target: { value: sort } });
    const submitted = jest.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submitted, { once: true });
    fireEvent.click(within(form).getByRole('button'));
    expect(submitted).toHaveBeenCalledTimes(1);
    return new FormData(form);
  }

  function applySort(
    form: HTMLFormElement,
    ctx: string,
    sort: string,
    quantity: string,
  ): Record<string, string> {
    const data = submitSort(form, sort);
    expect([...data.keys()].sort()).toEqual(['ctx', 'quantity', 'sort']);
    const query = Object.fromEntries(data);
    expect(query).toEqual({ ctx, sort, quantity });
    return query as Record<string, string>;
  }

  const cheapest = {
    ...OFFER('OFR_CHEAP', 'ORG-CHEAP'),
    unitPriceMinor: '9007199254740992',
    version: 7,
  };
  const fastest = {
    ...OFFER('OFR_FAST', 'ORG-FAST'),
    unitPriceMinor: '9007199254740993',
    leadTimeDays: 2,
    version: 11,
  };

  const tied = { ...cheapest, id: 'OFR_Z', supplierOrganizationId: 'ORG-TIE' };

  async function renderCatalogue(
    session: WebSession,
    offers: Offer[],
    filters: Record<string, string>,
    simulated = true,
  ) {
    jest.mocked(currentSession).mockResolvedValue(session);
    const gateway = jest.mocked(callGateway).mockClear();
    gateway
      .mockResolvedValueOnce({
        data: { items: [{ ...PRODUCT, offers }], nextCursor: null },
        correlationId: 'catalogue',
      })
      .mockResolvedValueOnce({ data: { simulated }, correlationId: 'disclosure' });
    const tree = await MarketplacePage({
      searchParams: Promise.resolve({ ctx: pageContext(session), ...filters }),
    });
    for (const [request] of gateway.mock.calls) expect(request.method ?? 'GET').toBe('GET');
    return render(<>{(tree.props as { children: ReactNode }).children}</>);
  }

  it.each(['read-only role', 'non-simulated mode', 'single winner'])(
    'keeps the comparison link without offer shortcuts for a %s',
    async (scenario) => {
      const { env, session } = signedBuyer();
      try {
        if (scenario === 'read-only role') {
          session.accessToken = actingAccessToken(ORDERING.organizationId, ['SUPPLIER']);
        }
        const offers =
          scenario === 'single winner'
            ? [{ ...cheapest, leadTimeDays: 1 }, fastest]
            : [cheapest, fastest];
        const view = await renderCatalogue(session, offers, {}, scenario !== 'non-simulated mode');
        const table = within(view.getByRole('table'));
        expect(table.getByRole('link', { name: PRODUCT.name })).toBeVisible();
        expect(table.queryByRole('button')).toBeNull();
        expect(submitPlaceOrder).not.toHaveBeenCalled();
      } finally {
        env.restore();
      }
    },
  );

  async function pickFromCatalogue(
    session: WebSession,
    pick: 'cheapest' | 'fastest',
    withQuantity = true,
  ) {
    const ctx = pageContext(session);
    const filters: Record<string, string> = withQuantity
      ? { sort: 'PRICE_ASC', quantity: '۰۰۵' }
      : { q: 'شیلنگ', cursor: `PRD_50.${'c'.repeat(64)}` };
    const offers = [
      { ...OFFER('OFR_OWN', ORDERING.organizationId), leadTimeDays: 1 },
      ...(withQuantity
        ? [
            { ...OFFER('OFR_SMALL', 'ORG-SMALL'), availableQuantity: 4, leadTimeDays: 1 },
            { ...OFFER('OFR_BULK', 'ORG-BULK'), minimumQuantity: 6, leadTimeDays: 1 },
          ]
        : []),
      tied,
      fastest,
      cheapest,
    ];
    const view = await renderCatalogue(session, offers, filters);
    const form = view.getByRole('form', { name: /انتخاب پیشنهاد برای/ });
    if (!(form instanceof HTMLFormElement)) throw new Error('Expected catalogue choice form');
    expect(form.method).toBe('get');
    expect(form.getAttribute('action')).toBe('/marketplace/PRD_1');
    const price = within(form).getByRole<HTMLButtonElement>('button', {
      name: /انتخاب ارزان‌ترین/,
    });
    const speed = within(form).getByRole<HTMLButtonElement>('button', { name: /انتخاب سریع‌ترین/ });
    expect(price).toHaveTextContent(formatMoney(BigInt(cheapest.unitPriceMinor)));
    expect(price).toHaveTextContent('۵ روز');
    expect(speed).toHaveTextContent(formatMoney(BigInt(fastest.unitPriceMinor)));
    expect(speed).toHaveTextContent('۲ روز');
    const button = pick === 'cheapest' ? price : speed;
    const submitted = jest.fn((event: Event) => event.preventDefault());
    form.addEventListener('submit', submitted, { once: true });
    fireEvent.click(button);
    expect(submitted).toHaveBeenCalledTimes(1);
    // This jsdom ignores FormData's submitter argument. Include the clicked control.
    const data = new FormData(form);
    data.append(button.name, button.value);
    const query = Object.fromEntries(data) as Record<string, string>;
    expect(query).toEqual({ ctx, ...filters, ...(withQuantity ? { quantity: '5' } : {}), pick });
    expect(Object.values(window.sessionStorage)).toEqual([
      expect.stringMatching(/^\d+:[a-z0-9]+\.[a-f0-9]{64}:[a-z0-9]+\.[a-f0-9]{64}$/),
    ]);
    expect(submitPlaceOrder).not.toHaveBeenCalled();
    view.unmount();
    return query;
  }

  it.each([
    { pick: 'cheapest', winner: cheapest, other: fastest },
    { pick: 'fastest', winner: fastest, other: cheapest },
  ] as const)(
    'retains the $pick choice and signed version through a quantity edit and sort',
    async ({ pick, winner, other }) => {
      const { env, session } = signedBuyer();
      try {
        const query = await pickFromCatalogue(session, pick);
        const before = await loadComparison(query, other, winner);
        expect(before.checkout.getByRole('combobox')).toHaveValue(winner.id);
        expect(within(before.rows[1]!).getByRole('button')).toHaveAttribute('aria-pressed', 'true');
        expect(window.sessionStorage.length).toBe(0);
        fireEvent.change(before.comparison, { target: { value: '۶' } });
        const next = applySort(before.sort, pageContext(session), 'LEAD_TIME_ASC', '6');
        const sorted = await loadComparison(next, winner, other);
        expect(sorted.checkout.getByRole('combobox')).toHaveValue(winner.id);
        expect(within(sorted.rows[0]!).getByRole('button')).toHaveAttribute('aria-pressed', 'true');
        expect(sorted.checkout.getByRole('region', { name: 'خلاصهٔ سفارش' })).toHaveTextContent(
          formatMoney(6n * BigInt(winner.unitPriceMinor)),
        );
        const data = new FormData(sorted.form);
        expect(data.getAll('offerId')).toEqual([winner.id]);
        expect(data.getAll('quantity')).toEqual(['6']);
        const stamp = data.get(offerStampField(winner.id));
        expect(drawnOffer(session, stamp, winner.id)).toMatchObject({
          offerId: winner.id,
          version: winner.version,
        });
        expect(drawnOffer(session, stamp, other.id)).toBeNull();
        expect(submitPlaceOrder).not.toHaveBeenCalled();
        const again = applySort(sorted.sort, pageContext(session), 'PRICE_ASC', '6');
        const stale = await visit(
          again,
          other,
          ...(pick === 'cheapest' ? [{ ...winner, version: winner.version + 1 }] : []),
        );
        expect(stale.checkout.getByText(/پیشنهاد انتخاب‌شده تغییر کرده/)).toBeVisible();
        expect(new FormData(stale.form).get('offerId')).toBe('');
        fireEvent.click(stale.checkout.getByRole('button'));
        expect(submitPlaceOrder).not.toHaveBeenCalled();
        fireEvent.click(within(stale.rows[0]!).getByRole('button'));
        expect(stale.checkout.getByRole('combobox')).toHaveValue(other.id);
        expect(stale.checkout.getByRole('button')).toBeEnabled();
        await visit(again, other, winner);
      } finally {
        window.sessionStorage.clear();
        env.restore();
      }
    },
  );

  it.each([
    { change: 'withdrawn', items: [cheapest] },
    { change: 'revised', items: [{ ...fastest, version: 12 }, cheapest] },
    { change: 'repriced', items: [{ ...fastest, unitPriceMinor: '9007199254740994' }, cheapest] },
    {
      change: 'unqualified',
      items: [{ ...fastest, supplierQualification: 'UNAVAILABLE' }, cheapest],
    },
    { change: 'substituted', items: [{ ...fastest, supplierOrganizationId: 'ORG-NEW' }, cheapest] },
    { change: 'out of stock', items: [{ ...fastest, availableQuantity: 4 }, cheapest] },
    { change: 'overtaken', items: [{ ...cheapest, leadTimeDays: 1 }, fastest] },
  ])(
    'requires a new selection if the fastest offer is $change before comparison',
    async ({ items }) => {
      const { env, session } = signedBuyer();
      try {
        const query = await pickFromCatalogue(session, 'fastest');
        const fresh = await visit(query, ...items);
        expect(fresh.checkout.getByText(/پیشنهاد انتخاب‌شده تغییر کرده/)).toBeVisible();
        expect(new FormData(fresh.form).get('offerId')).toBe('');
        expect(submitPlaceOrder).not.toHaveBeenCalled();
        await visit(query, fastest, cheapest);
      } finally {
        window.sessionStorage.clear();
        env.restore();
      }
    },
  );

  it('keeps the same tied offer on a later catalogue page but waits for an explicit quantity', async () => {
    const { env, session } = signedBuyer();
    try {
      const query = await pickFromCatalogue(session, 'cheapest', false);
      const result = await loadComparison(query, cheapest, fastest, tied);
      expect(result.checkout.getByRole('combobox')).toHaveValue(cheapest.id);
      expect(result.checkout.getByRole('button')).toBeDisabled();
      fireEvent.change(result.comparison, { target: { value: '۳' } });
      expect(result.checkout.getByRole('button')).toBeEnabled();
      expect(new FormData(result.form).get('offerId')).toBe(cheapest.id);
      expect(submitPlaceOrder).not.toHaveBeenCalled();
    } finally {
      window.sessionStorage.clear();
      env.restore();
    }
  });

  it.each(['login', 'organization', 'quantity', 'rank', 'invalid pick', 'missing storage'])(
    'does not restore a catalogue choice after a change to %s',
    async (change) => {
      const { env, session } = signedBuyer();
      try {
        const query = await pickFromCatalogue(session, 'cheapest');
        const next = { ...session };
        if (change === 'login') next.csrfToken = 'new-test-login';
        if (change === 'organization') {
          next.organizationId = 'ORG-OTHER-BUYER';
          next.accessToken = actingAccessToken(next.organizationId, ['PROCUREMENT_USER']);
        }
        if (change === 'missing storage') window.sessionStorage.clear();
        jest.mocked(currentSession).mockResolvedValue(next);
        const fresh = await visit(
          {
            ...query,
            ctx: pageContext(next),
            quantity: change === 'quantity' ? '4' : '5',
            pick:
              change === 'rank' ? 'fastest' : change === 'invalid pick' ? 'unknown' : 'cheapest',
          },
          cheapest,
          fastest,
        );
        expect(fresh.checkout.getByText(/پیشنهاد انتخاب‌شده تغییر کرده/)).toBeVisible();
        expect(window.sessionStorage.length).toBe(0);
      } finally {
        window.sessionStorage.clear();
        env.restore();
      }
    },
  );

  it('links only the active organization’s record while allowing only the other supplier’s order', async () => {
    const { env, session } = signedBuyer();
    try {
      const buyer = {
        ...session,
        organizationId: 'ORG-1',
        accessToken: actingAccessToken('ORG-1', ['PROCUREMENT_USER'], {
          org_id: 'ORG-9',
          org_ids: ['ORG-1', 'ORG-9'],
          org_roles: ['ORG-1:PROCUREMENT_USER', 'ORG-9:UNION_ADMIN'],
        }),
      };
      jest.mocked(currentSession).mockResolvedValue(buyer);
      const { rows, checkout } = await visit(
        { ctx: pageContext(buyer), sort: 'PRICE_ASC', quantity: '1' },
        OFFER('OFR_1', 'ORG-1'),
        OFFER('OFR_2', 'ORG-9'),
      );
      expect(within(rows[0]!).getByRole('link', { name: 'بازرگانی البرز' })).toHaveAttribute(
        'href',
        `/suppliers/SUP_ORG-1?fromProduct=PRD_1&sort=PRICE_ASC&quantity=1&fromOffer=OFR_1&ctx=${pageContext(buyer)}`,
      );
      expect(within(rows[1]!).queryByRole('link')).toBeNull();
      expect(rows[1]).toHaveTextContent('بازرگانی البرز');
      expect(rows[1]).toHaveTextContent('واجد صلاحیت');
      expect(checkout.getAllByRole('option').map((option) => option.getAttribute('value'))).toEqual(
        ['', 'OFR_2'],
      );
      fireEvent.change(checkout.getByRole('combobox'), { target: { value: 'OFR_2' } });
      expect(checkout.getByRole('button')).toBeEnabled();
      expect(checkout.queryByRole('link', { name: 'بررسی تأمین‌کننده' })).toBeNull();
      expect(submitPlaceOrder).not.toHaveBeenCalled();
    } finally {
      env.restore();
    }
  });

  it.each([
    { input: '۰۰۵', quantity: '5', available: true },
    { input: '٦', quantity: '6', available: false },
  ])(
    'matches catalogue terms to comparison for $input units',
    async ({ input, quantity, available }) => {
      const { env, session } = signedBuyer();
      try {
        jest.mocked(currentSession).mockResolvedValue(session);
        const ctx = pageContext(session);
        const sort = 'PRICE_ASC';
        const items = [
          {
            ...OFFER('OFR_1', 'ORG-SMALL'),
            unitPriceMinor: '100000',
            availableQuantity: 4,
            leadTimeDays: 1,
          },
          {
            ...OFFER('OFR_2', 'ORG-BULK'),
            unitPriceMinor: '200000',
            minimumQuantity: 7,
            leadTimeDays: 2,
          },
          { ...OFFER('OFR_3', 'ORG-EXACT'), minimumQuantity: 5, availableQuantity: 5 },
        ];
        const gateway = jest.mocked(callGateway).mockClear();
        gateway
          .mockResolvedValueOnce({
            data: { items: [{ ...PRODUCT, offers: items }] },
            correlationId: 'catalogue',
          })
          .mockResolvedValueOnce({ data: { simulated: true }, correlationId: 'disclosure' });
        const tree = await MarketplacePage({
          searchParams: Promise.resolve({ ctx, sort, quantity: input }),
        });
        const view = render(<>{(tree.props as { children: ReactNode }).children}</>);
        expect(gateway.mock.calls[0]?.[0].path).toBe('/v1/products?sort=PRICE_ASC');
        expect(view.getByRole('textbox', { name: /تعداد درخواستی/ })).toHaveValue(quantity);
        const table = view.getByRole('table');
        expect(within(table).queryByRole('button')).toBeNull();
        if (available) {
          expect(table).toHaveTextContent(formatMoney(300000n));
          expect(table).toHaveTextContent('۵ روز');
        } else {
          expect(table).toHaveTextContent('ناموجود برای سفارش');
          expect(table).not.toHaveTextContent(/ریال|روز/);
        }
        const link = within(table).getByRole<HTMLAnchorElement>('link', { name: PRODUCT.name });
        expect(link.pathname).toBe('/marketplace/PRD_1');
        const query = Object.fromEntries(new URLSearchParams(link.search));
        expect(query).toEqual({ ctx, sort, quantity });
        const { rows } = await visit(query, ...items);
        expect(rows[0]).toHaveTextContent('موجودی کافی نیست');
        expect(rows[1]).toHaveTextContent('تعداد کمتر از حداقل سفارش است');
        if (available) {
          expect(rows[2]).toHaveTextContent(`جمع برآوردی: ${formatMoney(1500000n)}`);
        } else {
          expect(rows[2]).toHaveTextContent('موجودی کافی نیست');
          for (const row of rows) expect(row).not.toHaveTextContent('جمع برآوردی');
        }
      } finally {
        env.restore();
      }
    },
  );

  it.each([
    { action: /انتخاب ارزان‌ترین پیشنهاد/, winner: cheapest },
    { action: /انتخاب سریع‌ترین پیشنهاد/, winner: fastest },
  ])(
    'shows one estimate per eligible row and submits only the explicit $winner.id choice',
    async ({ action, winner }) => {
      const { env, session } = signedBuyer();
      const submit = jest.mocked(submitPlaceOrder);
      try {
        jest.mocked(currentSession).mockResolvedValue(session);
        const { view, checkout, comparison, rows, form } = await visit(
          { ctx: pageContext(session), quantity: '5' },
          { ...cheapest, availableQuantity: 4 },
          fastest,
        );
        const confirm = checkout.getByRole('button');
        const original = new FormData(form);
        const total = formatMoney(5n * BigInt(fastest.unitPriceMinor));
        expect(view.getAllByText(/جمع برآوردی:/)).toHaveLength(1);
        expect(rows[1]).toHaveTextContent(`جمع برآوردی: ${total}`);
        const shared = view.getByRole('button', { name: /انتخاب ارزان‌ترین و سریع‌ترین پیشنهاد/ });
        expect(shared).not.toHaveTextContent(total);
        expect(shared).toHaveTextContent('۵ واحد');
        expect(within(rows[0]!).getByRole('button')).toBeDisabled();

        fireEvent.change(comparison, { target: { value: '۴' } });
        expect(view.getAllByText(/جمع برآوردی:/)).toHaveLength(2);
        for (const [index, offer] of [cheapest, fastest].entries()) {
          const estimate = formatMoney(4n * BigInt(offer.unitPriceMinor));
          expect(rows[index]).toHaveTextContent(`جمع برآوردی: ${estimate}`);
        }
        expect(confirm).toBeDisabled();
        const shortcut = view.getByRole('button', { name: action });
        expect(shortcut).toHaveTextContent(
          `${formatMoney(4n * BigInt(winner.unitPriceMinor))} برای ۴ واحد`,
        );
        fireEvent.click(shortcut);
        expect(checkout.getByRole('combobox')).toHaveValue(winner.id);
        expect(submit).not.toHaveBeenCalled();

        fireEvent.change(comparison, { target: { value: '۱۶' } });
        expect(view.queryByText(/جمع برآوردی:/)).toBeNull();
        expect(confirm).toBeDisabled();
        fireEvent.click(confirm);
        expect(submit).not.toHaveBeenCalled();
        fireEvent.change(comparison, { target: { value: '۴' } });
        expect(confirm).toBeEnabled();
        submit.mockResolvedValueOnce({
          kind: 'OFFER_CHANGED',
          correlationId: 'COR_STALE',
          reviewQuantity: '4',
        });
        fireEvent.click(confirm);
        expect(await view.findByRole('link', { name: 'دیدن دوبارهٔ پیشنهادها' })).toBeVisible();
        expect(submit).toHaveBeenCalledTimes(1);
        const payload = submit.mock.calls[0]![1];
        expect(payload.getAll('offerId')).toEqual([winner.id]);
        expect(payload.getAll('quantity')).toEqual(['۴']);
        expect(payload.get(CSRF_FIELD)).toBe(session.csrfToken);
        expect(payload.get(SUBMISSION_FIELD)).toBe(original.get(SUBMISSION_FIELD));
        const stamp = payload.get(offerStampField(winner.id));
        expect(drawnOffer(session, stamp, winner.id)).toMatchObject({ version: winner.version });
      } finally {
        submit.mockReset();
        window.sessionStorage.clear();
        env.restore();
      }
    },
  );

  it('carries repeat and edited counts through sorting and prices only the refreshed rows', async () => {
    const { env, session } = signedBuyer();
    try {
      jest.mocked(currentSession).mockResolvedValue(session);
      const ctx = pageContext(session);
      const cheaper = OFFER('OFR_1', 'ORG-SELLER');
      const second = { ...OFFER('OFR_2', 'ORG-FRESH'), unitPriceMinor: '9007199254740993' };

      const repeat = await visit({ ctx, sort: 'PRICE_ASC', quantity: '3' }, cheaper, second);
      const byTime = await visit(
        applySort(repeat.sort, ctx, 'LEAD_TIME_ASC', '3'),
        cheaper,
        second,
      );
      expect(byTime.rows[0]).toHaveTextContent(formatMoney(900000n));
      fireEvent.change(byTime.comparison, { target: { value: '۵' } });
      fireEvent.click(within(byTime.rows[0]!).getByRole('button'));
      expect(byTime.checkout.getByRole('combobox')).toHaveValue(cheaper.id);

      const repriced = { ...second, version: 2, unitPriceMinor: '9007199254740995' };
      const reduced = { ...cheaper, version: 2, availableQuantity: 4 };
      const desc = await visit(applySort(byTime.sort, ctx, 'PRICE_DESC', '5'), repriced, reduced);
      expect(desc.rows[0]).toHaveTextContent(`جمع برآوردی: ${formatMoney(45035996273704975n)}`);
      expect(desc.rows[1]).toHaveTextContent('موجودی کافی نیست');
      expect(desc.rows[1]).not.toHaveTextContent('جمع برآوردی');

      fireEvent.change(desc.checkout.getByRole('textbox'), { target: { value: '۴' } });
      const asc = await visit(
        applySort(desc.sort, ctx, 'PRICE_ASC', '4'),
        { ...reduced, version: 3, unitPriceMinor: '320001' },
        repriced,
      );
      expect(asc.rows[0]).toHaveTextContent(`جمع برآوردی: ${formatMoney(1280004n)}`);
      expect(asc.rows[1]).toHaveTextContent(`جمع برآوردی: ${formatMoney(36028797018963980n)}`);
    } finally {
      env.restore();
    }
  });

  const alternative = OFFER('OFR_1', 'ORG-FIRST');
  const selected = OFFER('OFR_2', 'ORG-SECOND');

  it('keeps the second supplier and edited count across a sort and submits the refreshed form once', async () => {
    const { env, session } = signedBuyer();
    const submit = jest.mocked(submitPlaceOrder);
    try {
      jest.mocked(currentSession).mockResolvedValue(session);
      const ctx = pageContext(session);
      const second = {
        ...selected,
        unitPriceMinor: '9007199254740993',
        leadTimeDays: 2,
        version: 7,
      };
      const before = await visit({ ctx, sort: 'PRICE_ASC', quantity: '3' }, alternative, second);
      const original = new FormData(before.form);
      fireEvent.click(within(before.rows[1]!).getByRole('button'));
      fireEvent.change(before.checkout.getByRole('textbox'), { target: { value: '۵' } });
      const query = applySort(before.sort, ctx, 'PRICE_DESC', '5');
      // Only a timestamp and two fingerprints may survive the GET.
      expect(Object.values(window.sessionStorage)).toEqual([
        expect.stringMatching(/^\d+:[a-z0-9]+\.[a-f0-9]{64}:[a-z0-9]+\.[a-f0-9]{64}$/),
      ]);

      const sorted = await loadComparison(query, second, alternative);
      expect(sorted.checkout.getByRole('combobox')).toHaveValue(second.id);
      expect(within(sorted.rows[0]!).getByRole('button')).toHaveAttribute('aria-pressed', 'true');
      expect(within(sorted.rows[1]!).getByRole('button')).toHaveAttribute('aria-pressed', 'false');
      expect(sorted.checkout.getByRole('region', { name: 'خلاصهٔ سفارش' })).toHaveTextContent(
        formatMoney(45035996273704965n),
      );
      const refreshed = new FormData(sorted.form);
      expect(refreshed.get(SUBMISSION_FIELD)).not.toBe(original.get(SUBMISSION_FIELD));
      const confirm = sorted.checkout.getByRole('button');
      expect(confirm).toBeEnabled();
      submit.mockResolvedValueOnce({
        kind: 'OFFER_CHANGED',
        correlationId: 'COR_STALE',
        reviewQuantity: '5',
      });
      fireEvent.click(confirm);
      expect(
        await sorted.view.findByRole('link', { name: 'دیدن دوبارهٔ پیشنهادها' }),
      ).toBeVisible();
      expect(submit).toHaveBeenCalledTimes(1);
      const payload = submit.mock.calls[0]![1];
      expect(payload.getAll('offerId')).toEqual([second.id]);
      expect(payload.getAll('quantity')).toEqual(['5']);
      expect(payload.get(SUBMISSION_FIELD)).toBe(refreshed.get(SUBMISSION_FIELD));
      expect(payload.get(CSRF_FIELD)).toBe(session.csrfToken);
      expect(payload.has('unitPriceMinor')).toBe(false);
      const stamp = payload.get(offerStampField(second.id));
      expect(stamp).toBe(refreshed.get(offerStampField(second.id)));
      expect(drawnOffer(session, stamp, second.id)).toMatchObject({
        offerId: second.id,
        version: second.version,
      });
      expect(drawnOffer(session, stamp, alternative.id)).toBeNull();
    } finally {
      submit.mockReset();
      window.sessionStorage.clear();
      env.restore();
    }
  });

  it('restores a dropdown choice only once when sorting within a catalogue continuation', async () => {
    const { env, session } = signedBuyer();
    try {
      jest.mocked(currentSession).mockResolvedValue(session);
      const initial = {
        ctx: pageContext(session),
        sort: 'PRICE_ASC',
        cursor: `PRD_50.${'c'.repeat(64)}`,
        quantity: '3',
      };
      const before = await visit(initial, alternative, selected);
      fireEvent.change(before.checkout.getByRole('combobox'), { target: { value: selected.id } });
      fireEvent.change(before.comparison, { target: { value: '۰۰۵' } });
      const query = { ...initial, offerSort: 'PRICE_DESC', quantity: '5' };
      expect(Object.fromEntries(submitSort(before.sort, query.offerSort))).toEqual(query);
      const sorted = await loadComparison(query, selected, alternative);
      expect(sorted.checkout.getByRole('combobox')).toHaveValue(selected.id);
      await visit(query, selected, alternative);
    } finally {
      window.sessionStorage.clear();
      env.restore();
    }
  });

  it.each(['login', 'organization', 'quantity', 'sort', 'expired', 'storage denied'])(
    'discards a sort choice outside its original context (%s)',
    async (change) => {
      const { env, session } = signedBuyer();
      try {
        jest.mocked(currentSession).mockResolvedValue(session);
        const ctx = pageContext(session);
        const before = await visit(
          { ctx, sort: 'PRICE_ASC', quantity: '3' },
          alternative,
          selected,
        );
        fireEvent.click(within(before.rows[1]!).getByRole('button'));
        const denied =
          change === 'storage denied'
            ? jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
                throw new DOMException('Storage disabled', 'SecurityError');
              })
            : undefined;
        let query: Record<string, string>;
        try {
          query = applySort(before.sort, ctx, 'PRICE_DESC', '3');
        } finally {
          denied?.mockRestore();
        }
        if (change === 'expired') {
          const key = window.sessionStorage.key(0)!;
          const saved = window.sessionStorage.getItem(key)!;
          window.sessionStorage.setItem(key, saved.replace(/^\d+:/, '1:'));
        }
        const next = { ...session };
        if (change === 'login') next.csrfToken = 'new-test-login';
        if (change === 'organization') {
          next.organizationId = 'ORG-OTHER-BUYER';
          next.accessToken = actingAccessToken(next.organizationId, ['PROCUREMENT_USER']);
        }
        jest.mocked(currentSession).mockResolvedValue(next);
        await visit(
          {
            ...query,
            ctx: pageContext(next),
            quantity: change === 'quantity' ? '4' : '3',
            sort: change === 'sort' ? 'LEAD_TIME_ASC' : 'PRICE_DESC',
          },
          selected,
          alternative,
        );
        jest.mocked(currentSession).mockResolvedValue(session);
        await visit(query, selected, alternative);
      } finally {
        window.sessionStorage.clear();
        env.restore();
      }
    },
  );

  it.each([
    ['withdrawn', []],
    ['revised', [{ ...selected, version: 2 }]],
    ['repriced without a version bump', [{ ...selected, unitPriceMinor: '300001' }]],
    ['from another supplier', [{ ...selected, supplierOrganizationId: 'ORG-THIRD' }]],
    ['no longer orderable', [{ ...selected, supplierOrganizationId: ORDERING.organizationId }]],
    ['no longer qualified', [{ ...selected, supplierQualification: 'UNAVAILABLE' }]],
    ['short of stock', [{ ...selected, availableQuantity: 4 }]],
    ['still in stock with a new limit', [{ ...selected, availableQuantity: 10 }]],
    ['subject to a higher minimum', [{ ...selected, minimumQuantity: 2 }]],
    ['slower', [{ ...selected, leadTimeDays: 6 }]],
  ] as const)(
    'requires a new choice after sorting when the selected offer is %s',
    async (_, items) => {
      const { env, session } = signedBuyer();
      try {
        jest.mocked(currentSession).mockResolvedValue(session);
        const ctx = pageContext(session);
        const before = await visit(
          { ctx, sort: 'PRICE_ASC', quantity: '3' },
          alternative,
          selected,
        );
        fireEvent.change(before.checkout.getByRole('combobox'), { target: { value: selected.id } });
        fireEvent.change(before.comparison, { target: { value: '۵' } });
        const query = applySort(before.sort, ctx, 'LEAD_TIME_ASC', '5');
        const sorted = await visit(query, ...items, alternative);
        expect(sorted.checkout.getByText(/پیشنهاد انتخاب‌شده تغییر کرده/)).toBeVisible();
        fireEvent.click(sorted.checkout.getByRole('button'));
        expect(submitPlaceOrder).not.toHaveBeenCalled();
        fireEvent.click(within(sorted.rows.at(-1)!).getByRole('button'));
        expect(sorted.checkout.getByRole('combobox')).toHaveValue(alternative.id);
        expect(sorted.checkout.getByRole('button')).toBeEnabled();
        await visit(query, selected, alternative);
      } finally {
        window.sessionStorage.clear();
        env.restore();
      }
    },
  );

  it('omits invalid or cleared input from sorting without restoring the repeat count', () => {
    const { getByRole } = screen(page(first), { ...ORDERING, initialQuantity: '5' });
    const sort = getByRole('form', { name: 'ترتیب پیشنهادها' }) as HTMLFormElement;
    const comparison = getByRole('textbox', { name: /تعداد برای مقایسه/ });
    expect(new FormData(sort).getAll('quantity')).toEqual(['5']);
    for (const value of ['۰', '-1', '۱٫۵', '1e2', '1000001', '']) {
      fireEvent.change(comparison, { target: { value } });
      expect(new FormData(sort).has('quantity')).toBe(false);
      expect(getByRole('table')).not.toHaveTextContent('جمع برآوردی');
    }
    expect(submitPlaceOrder).not.toHaveBeenCalled();
  });

  it('compares five units before selection and keeps the second signed offer without sending', () => {
    const { env, session } = signedBuyer();
    try {
      const second = {
        ...OFFER('OFR_2', 'ORG_2'),
        unitPriceMinor: '9007199254740993',
        minimumQuantity: 5,
        availableQuantity: 5,
        version: 7,
      };
      const short = { ...OFFER('OFR_3', 'ORG_3'), availableQuantity: 4 };
      const bulk = { ...OFFER('OFR_4', 'ORG_4'), minimumQuantity: 6 };
      const { getByRole } = screen(page(first, second, short, bulk), {
        ...ORDERING,
        stampOffer: (item) => signOffer(session, item),
      });
      const checkout = getByRole('form', { name: 'ثبت سفارش' });
      const select = within(checkout).getByRole('combobox');
      const before = new FormData(checkout as HTMLFormElement);
      fireEvent.change(getByRole('textbox', { name: /تعداد برای مقایسه/ }), {
        target: { value: '۵' },
      });
      expect(select).toHaveValue('');
      const rows = within(getByRole('table')).getAllByRole('row').slice(1);
      expect(rows[0]).toHaveTextContent(`جمع برآوردی: ${formatMoney(1500000n)}`);
      const exact = formatMoney(45035996273704965n);
      expect(rows[1]).toHaveTextContent(`جمع برآوردی: ${exact}`);
      expect(rows[2]).toHaveTextContent('موجودی کافی نیست');
      expect(rows[3]).toHaveTextContent('تعداد کمتر از حداقل سفارش است');
      for (const row of rows.slice(2)) {
        expect(row).not.toHaveTextContent('جمع برآوردی');
        expect(within(row).getByRole('button')).toBeDisabled();
      }

      fireEvent.click(within(rows[1]!).getByRole('button'));
      expect(select).toHaveValue(second.id);
      expect(within(checkout).getByRole('textbox')).toHaveValue('۵');
      expect(within(checkout).getByRole('region', { name: 'خلاصهٔ سفارش' })).toHaveTextContent(
        exact,
      );
      const data = new FormData(checkout as HTMLFormElement);
      expect(data.getAll('quantity')).toEqual(['۵']);
      expect(data.getAll('offerId')).toEqual([second.id]);
      const stamp = data.get(offerStampField(second.id));
      expect(stamp).toBe(before.get(offerStampField(second.id)));
      expect(drawnOffer(session, stamp, second.id)).toMatchObject({ version: second.version });
      expect(drawnOffer(session, stamp, first.id)).toBeNull();
      expect(submitPlaceOrder).not.toHaveBeenCalled();
    } finally {
      env.restore();
    }
  });

  it('counts only signed estimates across quantity limits without switching or submitting', () => {
    const small = { ...first, minimumQuantity: 2, availableQuantity: 4 };
    const bulk = { ...OFFER('OFR_2', 'ORG_2'), minimumQuantity: 4, availableQuantity: 5 };
    const unsigned = OFFER('OFR_3', 'ORG_3');
    const { getByRole } = screen(page(small, bulk, unsigned), {
      ...ORDERING,
      stampOffer: (item) => (item.id === unsigned.id ? '' : ORDERING.stampOffer(item)),
    });
    const comparison = getByRole('textbox', { name: /تعداد برای مقایسه/ });
    const status = getByRole('status', { name: 'نتیجهٔ مقایسهٔ تعداد' });
    const form = within(getByRole('form', { name: 'ثبت سفارش' }));
    const select = form.getByRole('combobox');
    const submit = form.getByRole('button');
    expect(status).toBeEmptyDOMElement();
    fireEvent.change(comparison, { target: { value: '۲' } });
    expect(status).toHaveTextContent('از ۲ پیشنهاد قابل مقایسه در این صفحه، ۱ مورد');
    expect(select).toHaveValue('');
    fireEvent.click(within(getByRole('table')).getAllByRole('button')[0]!);

    for (const [value, matches, ready] of [
      ['۴', '۲', true],
      ['5', '۱', false],
      ['۶', '۰', false],
      ['۱٫۵', null, false],
      ['۲', '۱', true],
      ['', null, false],
    ] as const) {
      fireEvent.change(comparison, { target: { value } });
      if (matches === null) expect(status).toBeEmptyDOMElement();
      else expect(status).toHaveTextContent(`${matches} مورد با این تعداد سازگار است`);
      expect(select).toHaveValue(small.id);
      if (ready) expect(submit).toBeEnabled();
      else expect(submit).toBeDisabled();
    }
    expect(submitPlaceOrder).not.toHaveBeenCalled();
  });

  it('clears invalid estimates and reflects checkout edits at the rial limit', () => {
    const capped = { ...first, unitPriceMinor: String(MAX_AMOUNT_MINOR) };
    const { getByRole } = screen(page(capped));
    const comparison = getByRole('textbox', { name: /تعداد برای مقایسه/ });
    const form = within(getByRole('form', { name: 'ثبت سفارش' }));
    const table = getByRole('table');
    const choose = within(table).getByRole('button');
    fireEvent.change(comparison, { target: { value: '1' } });
    expect(table).toHaveTextContent(`جمع برآوردی: ${formatMoney(MAX_AMOUNT_MINOR)}`);
    fireEvent.click(choose);
    fireEvent.change(form.getByRole('textbox'), { target: { value: '2' } });
    expect(comparison).toHaveValue('2');
    expect(getByRole('status', { name: 'نتیجهٔ مقایسهٔ تعداد' })).toHaveTextContent(
      '۰ مورد با این تعداد سازگار است',
    );
    expect(table).toHaveTextContent('مبلغ سفارش از سقف مجاز بیشتر است');
    expect(choose).toBeDisabled();
    expect(form.getByRole('button')).toBeDisabled();
    fireEvent.change(comparison, { target: { value: '۱٫۵' } });
    expect(comparison).toHaveAttribute('aria-invalid', 'true');
    expect(table).not.toHaveTextContent('جمع برآوردی');
    expect(choose).toBeDisabled();
    expect(form.getByRole('button')).toBeDisabled();
  });

  it('selects by row, submits the faster offer’s signed version once and stops on repricing', async () => {
    const { env, session } = signedBuyer();
    const submit = jest.mocked(submitPlaceOrder);
    try {
      const fast = { ...first, id: 'OFR_2', leadTimeDays: 2, version: 7 };
      const submission = mintSubmissionId(session);
      submit.mockResolvedValueOnce({
        kind: 'OFFER_CHANGED',
        correlationId: 'COR_STALE',
        reviewQuantity: '3',
      });
      const { getByRole, findByRole, queryByRole } = screen(page(first, fast), {
        ...ORDERING,
        mintSubmissionId: () => submission,
        stampOffer: (item) => signOffer(session, item),
      });
      const form = within(getByRole('form', { name: 'ثبت سفارش' }));
      const select = form.getByRole('combobox');
      const row = getByRole('row', { name: /۲ روز/ });
      const choose = within(row).getByRole('button', { name: /انتخاب پیشنهاد/ });
      fireEvent.change(select, { target: { value: first.id } });
      fireEvent.change(form.getByRole('textbox'), { target: { value: '۳' } });
      expect(form.getByText('زمان تحویل: ۵ روز')).toBeInTheDocument();
      fireEvent.click(choose);
      expect(choose).toHaveAttribute('aria-pressed', 'true');
      expect(select).toHaveFocus();
      expect(select).toHaveValue(fast.id);
      expect(form.getByRole('option', { selected: true })).toHaveTextContent('تحویل ۲ روز');
      const summary = form.getByRole('region', { name: 'خلاصهٔ سفارش' });
      expect(summary).toHaveTextContent('زمان تحویل: ۲ روز');
      expect(summary).toHaveTextContent(formatMoney(fast.unitPriceMinor));
      expect(summary).toHaveTextContent(formatMoney(900000n));
      expect(submit).not.toHaveBeenCalled();

      fireEvent.click(form.getByRole('button', { name: 'ثبت سفارش' }));
      expect(await findByRole('link', { name: 'دیدن دوبارهٔ پیشنهادها' })).toBeVisible();
      expect(submit).toHaveBeenCalledTimes(1);
      const payload = submit.mock.calls[0]![1];
      expect(payload.getAll('offerId')).toEqual([fast.id]);
      expect(payload.getAll('quantity')).toEqual(['۳']);
      expect(payload.get(SUBMISSION_FIELD)).toBe(submission);
      expect(payload.get(CSRF_FIELD)).toBe(session.csrfToken);
      expect(payload.has('unitPriceMinor')).toBe(false);
      const stamp = payload.get(offerStampField(fast.id));
      expect(drawnOffer(session, stamp, fast.id)).toMatchObject({
        offerId: fast.id,
        version: fast.version,
      });
      expect(drawnOffer(session, stamp, first.id)).toBeNull();
      expect(queryByRole('button', { name: /انتخاب پیشنهاد/ })).toBeNull();
      expect(queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    } finally {
      submit.mockReset();
      window.sessionStorage.clear();
      env.restore();
    }
  });

  function reviewableScreen(...items: Offer[]) {
    return screen(page(...items), ORDERING, { kind: 'OK', data: PRODUCT }, 'SIMULATED', undefined, {
      kind: 'PLATFORM',
    });
  }

  it('removes the supplier shortcut when restored controls no longer match the selected offer', () => {
    const { getByRole } = reviewableScreen(first);
    const form = getByRole('form', { name: 'ثبت سفارش' });
    const checkout = within(form);
    const select = checkout.getByRole('combobox') as HTMLSelectElement;
    fireEvent.change(select, { target: { value: first.id } });
    fireEvent.change(checkout.getByRole('textbox'), { target: { value: '3' } });
    const name = 'بررسی تأمین‌کننده';
    expect(checkout.getByRole('link', { name })).toBeVisible();
    select.value = '';
    fireEvent.submit(form);
    expect(select).toBeDisabled();
    expect(checkout.queryByRole('link', { name })).toBeNull();
    expect(submitPlaceOrder).not.toHaveBeenCalled();
  });

  it('removes a withdrawn row from selection and allows another without resending', async () => {
    const submit = jest.mocked(submitPlaceOrder);
    try {
      submit.mockResolvedValueOnce({
        kind: 'NOT_FOUND',
        submissionId: 'sub_BBBBBBBBBBBBBBBBBBBB',
        values: { offerId: first.id, quantity: '3', offerStamp: ORDERING.stampOffer(first) },
      });
      const other = { ...first, id: 'OFR_2', leadTimeDays: 2 };
      const { getByRole, findByText, queryByRole } = reviewableScreen(first, other);
      const name = 'بررسی تأمین‌کننده';
      fireEvent.click(getByRole('button', { name: /انتخاب پیشنهاد.*۵ روزه/ }));
      fireEvent.change(within(getByRole('form', { name: 'ثبت سفارش' })).getByRole('textbox'), {
        target: { value: '3' },
      });
      expect(getByRole('link', { name })).toHaveAttribute(
        'href',
        expect.stringContaining('fromOffer=' + first.id),
      );
      fireEvent.click(getByRole('button', { name: 'ثبت سفارش' }));
      expect(await findByText(/این پیشنهاد در دسترس نیست؛/)).toBeVisible();
      expect(queryByRole('link', { name })).toBeNull();
      expect(queryByRole('button', { name: /انتخاب پیشنهاد.*۵ روزه/ })).toBeNull();
      expect(getByRole('button', { name: 'ثبت سفارش' })).toBeDisabled();
      fireEvent.click(getByRole('button', { name: /انتخاب پیشنهاد.*۲ روزه/ }));
      const form = within(getByRole('form', { name: 'ثبت سفارش' }));
      expect(form.getByRole('combobox')).toHaveValue(other.id);
      expect(form.getByRole('link', { name })).toHaveAttribute(
        'href',
        expect.stringContaining('fromOffer=' + other.id),
      );
      expect(form.getByRole('button', { name: 'ثبت سفارش' })).toBeEnabled();
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      submit.mockReset();
      window.sessionStorage.clear();
    }
  });

  it.each([
    ['a duplicate with a later price', [first, { ...first, version: 2, unitPriceMinor: '400000' }]],
    ['another product', [{ ...first, productId: 'PRD_OTHER' }]],
    ['an ambiguous id', [first, { ...first, id: ` ${first.id}` }]],
    ['an invalid minimum', [{ ...first, minimumQuantity: 0 }]],
    ['a version outside the stamp range', [{ ...first, version: 2_147_483_648 }]],
    ['an unsupported currency', [{ ...first, currency: 'USD' }]],
    ['a malformed amount', [{ ...first, unitPriceMinor: '12.5' }]],
  ] as const)('does not stamp or present %s as orderable', (_case, items) => {
    const stampOffer = jest.fn(ORDERING.stampOffer);
    const { queryByRole, getByText } = screen(page(...items), { ...ORDERING, stampOffer });
    expect(stampOffer).not.toHaveBeenCalled();
    expect(queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(getByText(/اطلاعات پیشنهادها معتبر نیست/)).toBeInTheDocument();
  });

  it('does not present a different product under the requested product id', () => {
    const { queryByRole, getByText } = screen(page(first), ORDERING, {
      kind: 'OK',
      data: { ...PRODUCT, id: 'PRD_OTHER' },
    });
    expect(queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(getByText(/اطلاعات پیشنهادها معتبر نیست/)).toBeInTheDocument();
  });

  const active = qualified(first.supplierOrganizationId);
  const suspended: SupplierSummary = {
    ...active,
    status: 'SUSPENDED',
  };

  it.each(['UNAVAILABLE', 'UNKNOWN'])(
    'keeps an %s offer comparison-only even with a qualified directory entry',
    (supplierQualification) => {
      const stampOffer = jest.fn(ORDERING.stampOffer);
      const { getByRole, queryByRole } = screen(page({ ...first, supplierQualification }), {
        ...ORDERING,
        stampOffer,
      });
      expect(getByRole('table')).toHaveTextContent('بازرگانی البرز');
      expect(stampOffer).not.toHaveBeenCalled();
      expect(queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
      expect(getByRole('table')).toHaveTextContent('فقط برای مقایسه');
    },
  );

  it('only signs and presents external offers confirmed by both sources for new orders', () => {
    const stampOffer = jest.fn(ORDERING.stampOffer);
    const valid = { ...OFFER('OFR_5', 'ORG_5'), leadTimeDays: 2 };
    const unavailable = { ...OFFER('OFR_6', 'ORG_6'), supplierQualification: 'UNAVAILABLE' };
    const { getByRole, getByText } = screen(
      page(
        first,
        OFFER('OFR_2', 'ORG_2'),
        OFFER('OFR_3', 'ORG_3'),
        OFFER('OFR_4', 'ORG_4'),
        valid,
        unavailable,
        OFFER('OFR_OWN', ORDERING.organizationId),
      ),
      { ...ORDERING, stampOffer },
      undefined,
      undefined,
      new Map<string, SupplierSummary>([
        [suspended.organizationId, suspended],
        ['ORG_2', { ...qualified('ORG_2'), qualifiedFor: [] }],
        ['ORG_3', qualified('ORG_5')],
        ['ORG_5', qualified('ORG_5')],
        ['ORG_6', qualified('ORG_6')],
        [ORDERING.organizationId, qualified(ORDERING.organizationId)],
      ]),
    );
    expect(getByText('معلق')).toBeInTheDocument();
    const choose = within(getByRole('table')).getByRole('button', { name: /انتخاب پیشنهاد/ });
    expect(choose.closest('tr')).toHaveTextContent('۲ روز');
    fireEvent.change(getByRole('textbox', { name: /تعداد برای مقایسه/ }), {
      target: { value: '۵' },
    });
    expect(within(getByRole('table')).getAllByText(/جمع برآوردی/)).toHaveLength(1);
    expect(stampOffer.mock.calls).toEqual([[valid]]);
    const form = getByRole('form', { name: 'ثبت سفارش' });
    expect([...form.querySelectorAll('option')].map((option) => option.value)).toEqual([
      '',
      valid.id,
    ]);
    expect(form.querySelectorAll('[name^="offerStamp:"]')).toHaveLength(1);
    expect(form.querySelector('[name="offerStamp:OFR_5"]')).toHaveValue('stamp-OFR_5');
  });

  it.each([
    [{ unitPriceMinor: '0' }, 'مبلغ سفارش باید بیشتر از صفر باشد'],
    [{ unitPriceMinor: '0000' }, 'مبلغ سفارش باید بیشتر از صفر باشد'],
    [{ availableQuantity: 0 }, 'ناموجود'],
    [{ availableQuantity: 2, minimumQuantity: 3 }, 'موجودی کمتر از حداقل سفارش'],
    [{ minimumQuantity: 1_000_001, availableQuantity: 1_000_001 }, 'حداقل سفارش بیش از سقف مجاز'],
    [
      { unitPriceMinor: String(MAX_AMOUNT_MINOR / 2n + 1n), minimumQuantity: 2 },
      'مبلغ حداقل سفارش از سقف مجاز بیشتر است',
    ],
  ] as const)('keeps %j comparison-only and signs the payable alternative', (changes, reason) => {
    const stampOffer = jest.fn(ORDERING.stampOffer);
    const excluded = { ...first, ...changes };
    const valid = {
      ...OFFER('OFR_2', 'ORG_2'),
      unitPriceMinor: `00${MAX_AMOUNT_MINOR / 7n}`,
      minimumQuantity: 7,
      availableQuantity: 7,
    };
    const { getByRole, getByText } = screen(page(excluded, valid), { ...ORDERING, stampOffer });
    const row = getByText(reason).closest('tr');
    expect(row).toHaveTextContent(formatMoney(excluded.unitPriceMinor));
    expect(row).toHaveTextContent('فقط برای مقایسه');
    expect(row?.querySelector('button')).toBeNull();
    expect(stampOffer.mock.calls).toEqual([[valid]]);
    const form = getByRole('form', { name: 'ثبت سفارش' });
    expect(form.querySelector('[name="offerStamp:OFR_1"]')).toBeNull();
    expect(form.querySelector('[name="offerStamp:OFR_2"]')).toHaveValue('stamp-OFR_2');
    expect([...form.querySelectorAll('option')].map((option) => option.value)).toEqual([
      '',
      valid.id,
    ]);
  });

  it('does not sign offers when the directory is unavailable', () => {
    const stampOffer = jest.fn(ORDERING.stampOffer);
    const { queryByRole } = screen(
      page(first),
      { ...ORDERING, stampOffer },
      undefined,
      undefined,
      new Map(),
    );
    expect(stampOffer).not.toHaveBeenCalled();
    expect(queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
  });

  it('keeps new offers comparison-only while a previous request awaits recovery', () => {
    try {
      saveUnresolvedOrder(
        'PRD_1',
        {
          submissionId: 'sub_PREVIOUS_ORDER',
          values: { offerId: 'OFR_OLD', quantity: '3', offerStamp: 'stamp-original' },
          correlationId: null,
        },
        ORDERING.binding,
      );
      const { getByRole, queryByRole } = screen(page(first), { ...ORDERING, initialQuantity: '5' });
      const retry = getByRole('form', { name: 'ثبت سفارش' });
      expect(retry.querySelector('[name="quantity"]')).toHaveValue('3');
      const sort = getByRole('form', { name: 'ترتیب پیشنهادها' }) as HTMLFormElement;
      expect(new FormData(sort).has('quantity')).toBe(false);
      expect(getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeEnabled();
      expect(queryByRole('textbox', { name: /تعداد برای مقایسه/ })).toBeNull();
      expect(queryByRole('button', { name: /انتخاب پیشنهاد/ })).toBeNull();
    } finally {
      window.sessionStorage.clear();
    }
  });

  it.each([
    ['withdrawal', page(), active],
    ['suspension', page(first), suspended],
    ['zero price', page({ ...first, unitPriceMinor: '000' }), active],
    ['lost stock', page({ ...first, availableQuantity: 0 }), active],
  ] as const)('keeps recovery available after %s', (_reason, offers, supplier) => {
    const submissionId = 'sub_PREVIOUS_ORDER';
    const values = { offerId: 'OFR_1', quantity: '3', offerStamp: 'stamp-original' };
    try {
      saveUnresolvedOrder('PRD_1', { submissionId, values, correlationId: null }, ORDERING.binding);
      const stampOffer = jest.fn(ORDERING.stampOffer);
      const { getByRole, queryByText } = screen(
        offers,
        { ...ORDERING, stampOffer },
        undefined,
        undefined,
        new Map([[supplier.organizationId, supplier]]),
      );
      expect(stampOffer).not.toHaveBeenCalled();
      const form = getByRole('form', { name: 'ثبت سفارش' });
      expect(form).toHaveTextContent(/ممکن است سفارش ثبت شده باشد/);
      expect(form.querySelector('[name="submission"]')).toHaveValue(submissionId);
      expect(form.querySelector('[name="quantity"]')).toHaveValue(values.quantity);
      expect(form.querySelector('[name="offerId"]')).toHaveValue(values.offerId);
      expect(form.querySelector('[name="offerStamp:OFR_1"]')).toHaveValue(values.offerStamp);
      expect(getByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeEnabled();
      expect(queryByText('شروع سفارش تازه')).toBeNull();
      expect(form.querySelector('select')).toBeNull();
    } finally {
      window.sessionStorage.clear();
    }
  });

  it('offers the form with the offers of other organizations', () => {
    const { getByRole, container } = screen(
      page(OFFER('OFR_1', 'ORG-DEH-0002'), OFFER('OFR_2', 'ORG-DEH-0003')),
    );
    expect(getByRole('form', { name: 'ثبت سفارش' })).toBeInTheDocument();
    // The blank entry and the two offers.
    expect(container.querySelectorAll('select[name="offerId"] option')).toHaveLength(3);
  });

  it('leaves out the caller’s own offers — a form built only to be refused is not offered', () => {
    const { container } = screen(
      page(OFFER('OFR_OWN', 'ORG-DEH-0001'), OFFER('OFR_2', 'ORG-DEH-0003')),
    );
    const values = [...container.querySelectorAll('select[name="offerId"] option')].map((option) =>
      option.getAttribute('value'),
    );
    expect(values).toEqual(['', 'OFR_2']);
  });

  it('says so, instead of showing an empty select, when every offer is the caller’s own', () => {
    const { getByText, queryByRole } = screen(page(OFFER('OFR_OWN', 'ORG-DEH-0001')));
    expect(getByText('پیشنهادی برای سفارش نیست')).toBeInTheDocument();
    expect(queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
  });

  it('is not rendered when the page does not offer ordering (no role, or only comparing)', () => {
    const { queryByRole, queryByText } = screen(page(OFFER('OFR_1', 'ORG-DEH-0002')), null);
    expect(queryByRole('button', { name: /انتخاب پیشنهاد/ })).toBeNull();
    expect(queryByRole('form', { name: 'ثبت سفارش' })).toBeNull();
    expect(queryByText('سفارش از یکی از پیشنهادها')).toBeNull();
  });

  it('is not rendered when the offers could not be read, or the product is missing', () => {
    expect(
      screen({ kind: 'UNAVAILABLE', status: 503, correlationId: 'COR_9' }).queryByText(
        'سفارش از یکی از پیشنهادها',
      ),
    ).toBeNull();
    expect(
      screen(page(OFFER('OFR_1', 'ORG-DEH-0002')), ORDERING, { kind: 'NOT_FOUND' }).queryByText(
        'سفارش از یکی از پیشنهادها',
      ),
    ).toBeNull();
  });

  it('has no accessibility violations with the form', async () => {
    const { container } = screen(page(OFFER('OFR_1', 'ORG-DEH-0002')));
    expect(await axe(container)).toHaveNoViolations();
  });

  it('has no accessibility violations with the empty state', async () => {
    const { container } = screen(page(OFFER('OFR_OWN', 'ORG-DEH-0001')));
    expect(await axe(container)).toHaveNoViolations();
  });
});
