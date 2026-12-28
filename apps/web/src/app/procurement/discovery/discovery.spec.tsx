import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { expectNotDisclosed } from '@rasta/testing';
import type { AggregationDiscoveryPage } from '@/server/aggregations';
import { currentSession } from '@/server/current-session';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { taggedReceipt } from '@/test/procurement/quotation-receipt';
import { actingAccessToken } from '@/test/session-token';
import RfqPage from './[id]/page';
import { submitQuotation } from './[id]/quotation-actions';
import AggregationPage from './aggregations/[id]/page';
import { DiscoveryScreen } from './DiscoveryScreen';
import DiscoveryPage from './page';
import { checkQuotationStatus } from './quotation-status-actions';

const mockRefresh = jest.fn();
jest.mock('./[id]/quotation-actions', () => ({
  submitQuotation: jest.fn(),
  checkQuotationReceipt: jest.fn(),
}));
jest.mock('./quotation-status-actions', () => ({ checkQuotationStatus: jest.fn() }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mockRefresh }),
  notFound: () => {
    throw new Error('not found');
  },
}));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));

it.each([
  ['aggregations', 'خریدهای تجمیعی', /پنجره تجمیعی یافت نشد/],
  ['buyer', 'استعلام‌های سازمان', /استعلامی یافت نشد/],
  ['supplier', 'دعوت‌های تأمین‌کننده', /دعوت‌نامه‌ای برای سازمان فعال یافت نشد/],
] as const)('identifies the active %s list even when empty', (view, name, message) => {
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
      view={view}
      context="tenant-tag"
      result={{ kind: 'OK', data: { items: [], nextCursor: null } }}
    />,
  );
  expect(screen.getByRole('link', { current: 'page' }).textContent).toBe(name);
  expect(screen.getByRole('heading', { name })).toBeTruthy();
  expect(screen.getByText(message)).toBeTruthy();
  expect(screen.getByRole<HTMLSelectElement>('combobox').value).toBe('');
  expect(screen.queryByRole('link', { name: 'پاک کردن فیلتر وضعیت' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'صفحه بعد' })).toBeNull();
});

it.each([
  ['buyer', 'EVALUATED', 'PUBLISHED'],
  ['supplier', 'PUBLISHED', 'EVALUATED'],
] as const)(
  'keeps the %s status across pages and resets the cursor on edits',
  (view, status, changed) => {
    const context = 'tenant-tag';
    const queue = `/procurement/discovery?view=${view}&status=${status}`;
    const page = (cursor?: string): React.JSX.Element => (
      <DiscoveryScreen
        views={['aggregations', 'buyer', 'supplier']}
        view={view}
        context={context}
        status={status}
        cursor={cursor}
        result={{
          kind: 'OK',
          data: {
            items: [
              {
                id: cursor ? 'RFQ-10' : 'RFQ-11',
                organizationId: view === 'buyer' ? 'ORG-A' : 'ORG-B',
                aggregationId: null,
                buyerFields: false,
                productId: 'P1',
                status,
                totalQuantity: 3,
                issuedAt: '2026-12-16T08:00:00.000Z',
                quotationClosingAt: '2026-12-20T08:00:00.000Z',
              },
            ],
            nextCursor: cursor ? null : 'RFQ-11',
          },
        }}
      />
    );
    const select = (): HTMLSelectElement => screen.getByRole('combobox', { name: 'وضعیت استعلام' });
    const { rerender } = render(page());
    const side = view === 'buyer' ? 'BUYER' : 'SUPPLIER';
    expect(screen.getByRole('link', { name: /RFQ-11/ }).getAttribute('href')).toBe(
      `/procurement/discovery/RFQ-11?side=${side}&status=${status}&ctx=${context}`,
    );
    expect(select().value).toBe(status);
    expect(screen.getByRole('link', { name: 'صفحه بعد' }).getAttribute('href')).toBe(
      `${queue}&cursor=RFQ-11&ctx=${context}`,
    );
    fireEvent.change(select(), { target: { value: changed } });
    rerender(page('RFQ-11'));
    expect(screen.getByRole('link', { name: /RFQ-10/ }).getAttribute('href')).toBe(
      `/procurement/discovery/RFQ-10?side=${side}&status=${status}&cursor=RFQ-11&ctx=${context}`,
    );
    expect(select().value).toBe(status);
    expect(screen.queryByRole('link', { name: 'صفحه بعد' })).toBeNull();
    expect(screen.getByRole('link', { name: 'از ابتدای فهرست' }).getAttribute('href')).toBe(
      `${queue}&ctx=${context}`,
    );
    expect(screen.getByRole('link', { name: 'خریدهای تجمیعی' }).getAttribute('href')).toBe(
      '/procurement/discovery?view=aggregations&ctx=tenant-tag',
    );
    const form = screen.getByRole<HTMLFormElement>('form', { name: 'پالایش استعلام‌ها' });
    expect(form.method).toBe('get');
    expect(form.getAttribute('action')).toBe('/procurement/discovery');
    expect(
      within(form).getByRole('link', { name: 'پاک کردن فیلتر وضعیت' }).getAttribute('href'),
    ).toBe(`/procurement/discovery?view=${view}&ctx=${context}`);
    for (const value of [changed, '']) {
      fireEvent.change(select(), { target: { value } });
      expect(Object.fromEntries(new FormData(form))).toEqual({ ctx: context, view, status: value });
    }
  },
);

it('resets the grouped purchase cursor on either filter change and clears the filter on tab changes', () => {
  const ctx = 'tenant-tag';
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer']}
      view="aggregations"
      context={ctx}
      cursor="AGG-11"
      status="OPEN"
      result={{ kind: 'OK', data: { items: [], nextCursor: null } }}
    />,
  );
  const form = screen.getByRole<HTMLFormElement>('form', { name: 'پالایش خریدهای تجمیعی' });
  expect(form.method).toBe('get');
  expect(form.getAttribute('action')).toBe('/procurement/discovery');
  const select = within(form).getByRole<HTMLSelectElement>('combobox', {
    name: 'وضعیت پنجره تجمیع',
  });
  expect(select.value).toBe('OPEN');
  expect(Array.from(select.options, (option) => option.value)).toEqual(['', 'OPEN']);
  expect(
    within(form).getByRole('link', { name: 'پاک کردن فیلتر وضعیت' }).getAttribute('href'),
  ).toBe(`/procurement/discovery?view=aggregations&ctx=${ctx}`);
  expect(screen.getByRole('link', { name: 'از ابتدای فهرست' }).getAttribute('href')).toBe(
    '/procurement/discovery?view=aggregations&status=OPEN&ctx=tenant-tag',
  );
  expect(screen.getByRole('link', { name: 'استعلام‌های سازمان' }).getAttribute('href')).toBe(
    '/procurement/discovery?view=buyer&ctx=tenant-tag',
  );
  for (const value of ['', 'OPEN']) {
    fireEvent.change(select, { target: { value } });
    expect(Object.fromEntries(new FormData(form))).toEqual({
      ctx,
      view: 'aggregations',
      status: value,
    });
  }
});

const product = 'P'.repeat(120);
const deadline = '2026-09-18T21:30:01.005Z';
function invitation(context: string, quotationCsrf?: string): React.JSX.Element {
  return (
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
      view="supplier"
      context={context}
      quotationCsrf={quotationCsrf}
      cursor="old"
      result={{
        kind: 'OK',
        data: {
          items: [
            {
              id: 'RFQ-7',
              organizationId: 'ORG-A',
              productId: product + '\u202e',
              buyerFields: false,
              aggregationId: 'AGG-private',
              status: 'PUBLISHED',
              totalQuantity: 2147483647,
              issuedAt: '2026-09-17T00:00:00.000Z',
              quotationClosingAt: deadline,
            },
          ],
          nextCursor: 'next',
        },
      }}
    />
  );
}

it('checks only on demand, replaces stale results on retry and drops late replies on a switch', async () => {
  const check = jest.mocked(checkQuotationStatus);
  const { rerender } = render(invitation('tenant-tag', 'csrf'));
  const button = screen.getByRole('button', { name: /بررسی وضعیت پیشنهاد من.*RFQ-7/ });
  const links = (): (string | null)[] =>
    screen.getAllByRole('link').map((link) => link.getAttribute('href'));
  const original = links();
  expect(check).not.toHaveBeenCalled();
  check
    .mockResolvedValueOnce({ kind: 'SUBMITTED', revision: 3 })
    .mockResolvedValueOnce({ kind: 'WITHDRAWN' })
    .mockResolvedValueOnce({ kind: 'ABSENT' })
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
    .mockRejectedValueOnce(new Error('private-error'));
  const statusLink = /مشاهده آخرین وضعیت پیشنهاد در استعلام.*RFQ-7/;
  for (const [message, showLink] of [
    [/نسخه ۳/, true],
    [/انصراف سازمان شما/, true],
    [/نتیجه آن همچنان نامشخص است/, true],
    [/وضعیت پیشنهاد خوانده نشد/, false],
    [/وضعیت پیشنهاد خوانده نشد/, false],
  ] as const) {
    fireEvent.click(button);
    expect(button.hasAttribute('disabled')).toBe(true);
    expect(screen.getByText(/در حال بررسی وضعیت/)).toBeTruthy();
    expect(links()).toEqual(original);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(check).toHaveBeenLastCalledWith({
      rfqId: 'RFQ-7',
      context: 'tenant-tag',
      csrfToken: 'csrf',
    });
    if (showLink) {
      expect(screen.getByRole('link', { name: statusLink })).toHaveAttribute(
        'href',
        '/procurement/discovery/RFQ-7?side=SUPPLIER&cursor=old&ctx=tenant-tag&quotation=status#rfq-quotation',
      );
    } else {
      expect(links()).toEqual(original);
    }
  }
  expect(screen.queryByText(/نتیجه آن همچنان نامشخص است|private-error/)).toBeNull();
  check.mockResolvedValueOnce({ kind: 'SUBMITTED', revision: 4 });
  fireEvent.click(button);
  rerender(invitation('new-tenant', 'csrf'));
  await act(async () => {
    await check.mock.results.at(-1)?.value;
  });
  expect(screen.queryByText(/نسخه ۴|در حال بررسی وضعیت/)).toBeNull();
  expect(screen.queryByRole('link', { name: statusLink })).toBeNull();
});

it('keeps the supplier path focusable and isolates long codes and precise Tehran deadlines', () => {
  render(invitation('tenant-tag'));
  expect(screen.queryByRole('button', { name: /بررسی وضعیت پیشنهاد من/ })).toBeNull();
  const row = screen.getByRole('listitem');
  expect(row.classList.contains('wrap-anywhere')).toBe(true);
  expect(screen.getByText(product).closest('bdi')?.dir).toBe('auto');
  expect(row.textContent).toContain('۲٬۱۴۷٬۴۸۳٬۶۴۷');
  expect(row.innerHTML).not.toContain('AGG-private');
  expect(screen.getByText(/به وقت تهران/)).toBeTruthy();
  const time = screen.getByText('۱۴۰۵/۰۶/۲۸ ۰۱:۰۰:۰۱.۰۰۵');
  expect(time.dir).toBe('ltr');
  expect(time.getAttribute('datetime')).toBe(deadline);
  const links = screen.getAllByRole('link');
  expect(links.slice(3).map((link) => link.getAttribute('href'))).toEqual([
    '/procurement/discovery/RFQ-7?side=SUPPLIER&cursor=old&ctx=tenant-tag',
    '/procurement/discovery?view=supplier&cursor=next&ctx=tenant-tag',
    '/procurement/discovery?view=supplier&ctx=tenant-tag',
  ]);
  for (const link of links) {
    expect(link.tabIndex).toBe(0);
    link.focus();
    expect(document.activeElement).toBe(link);
  }
});

it('retries a failed read in place with a native button', () => {
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
      view="buyer"
      context="tenant-tag"
      result={{ kind: 'UNAVAILABLE', status: 503, correlationId: 'trace-1' }}
    />,
  );
  expect(screen.getByText('trace-1')).toBeTruthy();
  const retry = screen.getByRole('button', { name: 'تلاش دوباره' });
  expect(retry.getAttribute('type')).toBe('button');
  retry.focus();
  expect(document.activeElement).toBe(retry);
  fireEvent.click(retry);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
});

it('offers the next page when an empty page has a cursor', () => {
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
      view="buyer"
      context="tenant-tag"
      result={{ kind: 'OK', data: { items: [], nextCursor: 'next' } }}
    />,
  );
  expect(screen.getByText(/ممکن است در صفحه بعد/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'صفحه بعد' }).getAttribute('href')).toContain(
    'ctx=tenant-tag',
  );
});
it('does not present a refusal as an empty list', () => {
  render(
    <DiscoveryScreen
      views={['aggregations', 'buyer', 'supplier']}
      view="supplier"
      context="tenant-tag"
      result={{ kind: 'FORBIDDEN' }}
    />,
  );
  expect(screen.getByText(/برای نقش شما در دسترس نیست/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByText(/یافت نشد/)).toBeNull();
});
describe('aggregation shortfall', () => {
  const open: AggregationDiscoveryPage['items'][number] = {
    id: 'AGG-1',
    organizationId: 'ORG-A',
    productId: 'PRD_01J00000000000000000000001',
    status: 'OPEN',
    totalQuantity: 7,
    demandCount: 2,
    extensionCount: 0,
    setting: { windowHours: 24, minQuantity: 10, shortfallPolicy: 'CLOSE', settingVersion: 1 },
    openedAt: '2026-12-19T08:00:00.000Z',
    closesAt: '2026-12-20T08:00:00.000Z',
    rfqId: null,
  };
  const contribution = /ثبت نیاز برای همین کالا/;
  const label = /مقدار باقی‌مانده تا آستانه/;

  beforeEach(() => {
    jest.useFakeTimers({ now: new Date(open.openedAt) });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function list(
    row: typeof open,
    views: React.ComponentProps<typeof DiscoveryScreen>['views'] = ['aggregations', 'buyer'],
  ): React.JSX.Element {
    return (
      <DiscoveryScreen
        views={views}
        view="aggregations"
        context="tenant-tag"
        result={{ kind: 'OK', data: { items: [row], nextCursor: null } }}
      />
    );
  }

  it('links the 7 of 10 shortfall at opening and removes the prompt once met', () => {
    const view = render(list(open));
    expect(screen.getByText(label).textContent).toBe('مقدار باقی‌مانده تا آستانه: ۳');
    expect(screen.getByRole('link', { name: contribution }).getAttribute('href')).toBe(
      '/procurement/demands?fromAggregation=AGG-1&ctx=tenant-tag#demand-create',
    );
    for (const totalQuantity of [10, 11]) {
      view.rerender(list({ ...open, totalQuantity }));
      expect(screen.queryByText(label)).toBeNull();
      expect(screen.queryByRole('link', { name: contribution })).toBeNull();
    }
  });

  it.each([
    ['before opening', Date.parse(open.openedAt) - 1],
    ['at the exclusive deadline', Date.parse(open.closesAt)],
    ['after expiry before the sweep', Date.parse(open.closesAt) + 1],
  ] as const)('hides the prompt %s', (_, now) => {
    jest.setSystemTime(now);
    render(list(open));
    expect(screen.queryByText(label)).toBeNull();
    expect(screen.queryByRole('link', { name: contribution })).toBeNull();
  });

  it.each(['READY', 'RFQ_ISSUED', 'REFERRED', 'LAPSED', 'CANCELLED'] as const)(
    'does not solicit contributions for %s',
    (status) => {
      render(list({ ...open, status }));
      expect(screen.queryByText(label)).toBeNull();
      expect(screen.queryByRole('link', { name: contribution })).toBeNull();
    },
  );

  it('requires both views and a product accepted by the contribution form', () => {
    const view = render(list(open, ['aggregations', 'supplier']));
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByRole('link', { name: contribution })).toBeNull();
    view.rerender(list(open, ['buyer']));
    expect(screen.queryByText(open.productId)).toBeNull();
    expect(screen.queryByRole('link', { name: contribution })).toBeNull();
    view.rerender(list({ ...open, productId: 'invalid' }));
    expect(screen.queryByRole('link', { name: contribution })).toBeNull();
  });
});

describe('RFQ pages', () => {
  const gateway = jest.mocked(callGateway);
  const buyer = {
    subject: 'user',
    username: 'test',
    organizationId: 'ORG-A',
    accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN']),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  } satisfies WebSession;
  const criterion = { weightBp: 5000, scoringMethod: 'MANUAL_SCORE', maxScore: 10 };
  const rfq = {
    id: 'RFQ-1',
    organizationId: buyer.organizationId,
    aggregationId: 'AGG-1',
    productId: 'product-marker',
    procurementNature: 'INQUIRY',
    cancelledAt: null,
    criteria: [
      { ...criterion, code: 'QUALITY', label: 'کیفیت کالا' },
      { ...criterion, code: 'DELIVERY', label: 'زمان تحویل' },
    ],
    status: 'EVALUATED',
    version: 4,
    totalQuantity: 3,
    quotationClosingAt: '2026-12-20T08:00:00.000Z',
    closedAt: '2026-12-20T08:00:00.000Z',
    issuedAt: '2026-12-16T08:00:00.000Z',
  };
  const evaluation = {
    rfqId: rfq.id,
    ready: true,
    readinessBlockedBy: null,
    ownScoring: [],
    rows: [
      { quotationId: 'QOT-1', totalScaled: '9290000', rank: 1, tied: false },
      { quotationId: 'QOT-2', totalScaled: '0', rank: 2, tied: false },
    ],
  };
  const bid = (
    quotationId: string,
    supplierOrganizationId: string,
    unitPriceMinor: string,
    quality: string,
    delivery: string,
  ) => ({
    quotationId,
    supplierOrganizationId,
    receivedAt: '2026-12-17T08:00:00.000Z',
    status: 'SUBMITTED',
    content: {
      unitPriceMinor,
      answers: [
        { criterionCode: 'QUALITY', answer: quality },
        { criterionCode: 'DELIVERY', answer: delivery },
      ],
      note: 'private-note',
    },
  });
  const first = bid('QOT-1', 'ORG-B', '2222', 'درجه یک', 'دو روز');
  const second = bid('QOT-2', 'ORG-C', '1111', 'درجه دو', 'سه روز');
  const cheaper = bid('QOT-3', 'ORG-D', '1', 'unranked-quality', 'unranked-delivery');
  const opened = {
    rfqId: rfq.id,
    opened: true,
    count: 3,
    items: [
      { ...second, content: { ...second.content, answers: [...second.content.answers].reverse() } },
      cheaper,
      first,
    ],
  };

  beforeAll(() => {
    Object.assign(process.env, {
      API_GATEWAY_URL: 'http://gateway.test:3000',
      OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
      OIDC_CLIENT_ID: 'rasta-web',
      WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
      WEB_SESSION_SECRET: 'synthetic-context-key'.repeat(2),
    });
  });
  beforeEach(() => {
    gateway.mockReset();
    jest.mocked(currentSession).mockResolvedValue(buyer);
  });
  function respond(...responses: unknown[]): void {
    for (const data of responses) gateway.mockResolvedValueOnce({ data, correlationId: 'COR-1' });
  }
  function link(name: string | RegExp): URL {
    return new URL(screen.getByRole<HTMLAnchorElement>('link', { name }).href);
  }
  function clickRetry(
    read: () => Promise<React.JSX.Element>,
    name = 'تلاش دوباره',
  ): Promise<React.JSX.Element> {
    // Simulate the App Router fetching the same server page only on refresh.
    expect(mockRefresh).not.toHaveBeenCalled();
    let refreshed: Promise<React.JSX.Element> | undefined;
    mockRefresh.mockImplementationOnce(() => {
      refreshed = read();
    });
    fireEvent.click(screen.getByRole('button', { name }));
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    if (!refreshed) throw new Error('Expected a fresh procurement read');
    return refreshed;
  }
  function page(
    query: Record<string, string | string[]> = {
      ctx: pageContext(buyer),
      side: 'BUYER',
      evaluation: 'finalists',
    },
  ): Promise<React.JSX.Element> {
    return RfqPage({
      params: Promise.resolve({ id: rfq.id }),
      searchParams: Promise.resolve(query),
    });
  }

  describe('grouped results return', () => {
    const cursor = 'AGG-2+&side=SUPPLIER';
    const issued = {
      id: rfq.aggregationId,
      organizationId: rfq.organizationId,
      productId: rfq.productId,
      status: 'RFQ_ISSUED' as const,
      totalQuantity: rfq.totalQuantity,
      demandCount: 1,
      extensionCount: 0,
      setting: {
        windowHours: 24,
        minQuantity: 3,
        shortfallPolicy: 'EXTEND' as const,
        settingVersion: null,
      },
      openedAt: '2026-12-14T08:00:00.000Z',
      closesAt: '2026-12-15T08:00:00.000Z',
      closedAt: '2026-12-15T08:00:00.000Z',
      cancelledAt: null,
      cancelReason: null,
      version: 3,
      rfqId: rfq.id,
    };
    const open = { ...issued, status: 'OPEN', closedAt: null, rfqId: null, version: 1 };

    it.each([undefined, 'OPEN'] as const)(
      'restores the applied grouped status %s after retry despite an unsent edit',
      async (status) => {
        const ctx = pageContext(buyer);
        const list = (): Promise<React.JSX.Element> =>
          DiscoveryPage({
            searchParams: Promise.resolve({ view: 'aggregations', status, cursor, ctx }),
          });
        gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'COR-503'));
        const { rerender } = render(await list());
        expect(screen.getByText('COR-503')).toBeInTheDocument();
        const filter = screen.getByRole('combobox', { name: 'وضعیت پنجره تجمیع' });
        expect(filter).toHaveValue(status ?? '');
        const draft = status ? '' : 'OPEN';
        fireEvent.change(filter, { target: { value: draft } });
        expect(filter).toHaveValue(draft);
        expect(gateway).toHaveBeenCalledTimes(1);

        respond({ items: [open], nextCursor: null });
        rerender(await clickRetry(list));

        expect(screen.getByRole('combobox')).toHaveValue(status ?? '');
        expect(screen.queryByText('COR-503')).toBeNull();
        const detail = link(`پنجره تجمیع ${open.id}`);
        expect(Object.fromEntries(detail.searchParams)).toEqual({
          ctx,
          listCursor: cursor,
          ...(status ? { status } : {}),
        });
        expect(gateway).toHaveBeenCalledTimes(2);
        for (const [call] of gateway.mock.calls) {
          expect(call.method ?? 'GET').toBe('GET');
          expect(call.credential.organizationId).toBe(buyer.organizationId);
          expect(call.path).toBe(
            `/v1/aggregations?limit=20${status ? '&status=OPEN' : ''}&cursor=AGG-2%2B%26side%3DSUPPLIER`,
          );
        }
      },
    );

    it.each([undefined, 'OPEN'] as const)(
      'uses the grouped origin for an issued row rendered with status %s',
      (status) => {
        const ctx = pageContext(buyer);
        render(
          <DiscoveryScreen
            views={['aggregations', 'buyer', 'supplier']}
            view="aggregations"
            context={ctx}
            status={status}
            cursor={status ? cursor : undefined}
            result={{ kind: 'OK', data: { items: [issued], nextCursor: null } }}
          />,
        );
        const detail = link(`مشاهده استعلام ${rfq.id}`);
        expect(detail.pathname).toBe(`/procurement/discovery/${rfq.id}`);
        expect(Object.fromEntries(detail.searchParams)).toEqual({
          side: 'BUYER',
          from: 'aggregations',
          ...(status ? { status, cursor } : {}),
          ctx,
        });
      },
    );

    it.each([undefined, 'OPEN'] as const)(
      'returns from the issued RFQ to grouped page three and walks back with status %s',
      async (status) => {
        const ctx = pageContext(buyer);
        const list = (query: Record<string, string | undefined>) =>
          DiscoveryPage({ searchParams: Promise.resolve(query) });
        respond({
          items: [{ ...open, id: 'AGG-2', productId: 'another-product' }],
          nextCursor: cursor,
        });
        const { rerender } = render(await list({ view: 'aggregations', status, ctx }));
        const next = link('صفحه بعد');
        expect(Object.fromEntries(next.searchParams)).toEqual({
          view: 'aggregations',
          ...(status ? { status } : {}),
          cursor,
          history: expect.any(String),
          ctx,
        });
        const thirdCursor = 'AGG-1+&review=1#window';
        respond({ items: [], nextCursor: thirdCursor });
        rerender(await list(Object.fromEntries(next.searchParams)));
        const third = link('صفحه بعد');
        const history = third.searchParams.get('history');
        expect(history).toBeTruthy();
        expect(third.searchParams.get('cursor')).toBe(thirdCursor);
        respond({ items: [status ? open : issued], nextCursor: null });
        rerender(await list(Object.fromEntries(third.searchParams)));
        if (status) {
          // An OPEN window can issue an RFQ between the list and the detail reads.
          expect(screen.queryByRole('link', { name: /مشاهده استعلام/ })).not.toBeInTheDocument();
          const selected = link(`پنجره تجمیع ${issued.id}`);
          expect(selected.pathname).toBe(`/procurement/discovery/aggregations/${issued.id}`);
          expect(Object.fromEntries(selected.searchParams)).toEqual({
            status,
            listCursor: thirdCursor,
            history,
            ctx,
          });
          respond(issued);
          rerender(
            await AggregationPage({
              params: Promise.resolve({ id: issued.id }),
              searchParams: Promise.resolve(Object.fromEntries(selected.searchParams)),
            }),
          );
        }

        const detail = link(`مشاهده استعلام ${rfq.id}`);
        expect(detail.pathname).toBe(`/procurement/discovery/${rfq.id}`);
        expect(Object.fromEntries(detail.searchParams)).toEqual({
          side: 'BUYER',
          from: 'aggregations',
          ...(status ? { status } : {}),
          cursor: thirdCursor,
          history,
          ctx,
        });
        respond(rfq);
        rerender(await page(Object.fromEntries(detail.searchParams)));
        expect(screen.getByRole('heading', { name: 'مشخصات استعلام' })).toBeVisible();
        const back = link('بازگشت به خریدهای تجمیعی');
        expect(back.href).toBe(third.href);

        respond({ items: status ? [] : [issued], nextCursor: null });
        rerender(await list(Object.fromEntries(back.searchParams)));
        expect(screen.getByRole('heading', { name: 'خریدهای تجمیعی' })).toBeVisible();
        expect(screen.getByRole('combobox')).toHaveValue(status ?? '');
        const request = gateway.mock.lastCall?.[0];
        const requestUrl = new URL(request?.path ?? '', request?.baseUrl);
        expect(requestUrl.pathname).toBe('/v1/aggregations');
        expect(requestUrl.searchParams.get('cursor')).toBe(thirdCursor);
        expect(requestUrl.searchParams.get('status')).toBe(status ?? null);
        expect(requestUrl.searchParams.has('history')).toBe(false);
        const previous = link('صفحه قبل');
        expect(previous.searchParams.get('cursor')).toBe(cursor);
        expect(previous.searchParams.get('status')).toBe(status ?? null);
        respond({ items: [], nextCursor: thirdCursor });
        rerender(await list(Object.fromEntries(previous.searchParams)));
        expect(screen.getByRole('combobox')).toHaveValue(status ?? '');
        expect(Object.fromEntries(link('صفحه قبل').searchParams)).toEqual({
          view: 'aggregations',
          ...(status ? { status } : {}),
          ctx,
        });
      },
    );

    it.each([
      { from: 'https://other.invalid' },
      { from: 'invalid', status: 'PUBLISHED' },
      { from: ['aggregations', 'aggregations'] },
      { from: ['aggregations', 'aggregations'], status: 'PUBLISHED' },
      { status: 'PUBLISHED' },
      { status: ['OPEN', 'OPEN'] },
      { cursor: '   ' },
      { cursor: ['first', 'second'] },
      { ctx: 'wrong-tenant' },
    ])('drops invalid grouped origin %j from the buyer return link', async (override) => {
      const ctx = pageContext(buyer);
      respond(rfq);
      render(
        await page({
          side: 'BUYER',
          from: 'aggregations',
          status: 'OPEN',
          cursor,
          ctx,
          ...override,
        }),
      );
      const back = link('بازگشت به استعلام‌های سازمان');
      expect(back.pathname).toBe('/procurement/discovery');
      expect(Object.fromEntries(back.searchParams)).toEqual({ view: 'buyer', ctx });
    });

    it('rejects a saved grouped RFQ link after buyer access is lost in the same organization', async () => {
      const ctx = pageContext(buyer);
      jest.mocked(currentSession).mockResolvedValueOnce({
        ...buyer,
        accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', 'SUPPLIER']),
      });
      await expect(
        page({ side: 'BUYER', from: 'aggregations', status: 'OPEN', cursor, ctx }),
      ).rejects.toThrow('not found');
      expect(gateway).not.toHaveBeenCalled();
    });
  });

  describe('RFQ list and quotation retry', () => {
    const supplier = {
      ...buyer,
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['SUPPLIER']),
    };
    const published = {
      ...rfq,
      status: 'PUBLISHED',
      version: 1,
      closedAt: null,
      quotations: [bid('QOT-2', 'ORG-C', '987654321', 'درجه دو', 'سه روز')],
    };
    const detailPath = `/v1/rfqs/${rfq.id}`;
    const minePath = `${detailPath}/quotations/mine`;
    const refreshName = 'به‌روزرسانی وضعیت پیشنهاد';
    const commitment = 'a'.repeat(64);
    const digest = 'b'.repeat(64);
    let query: Record<string, string>;

    beforeEach(() => {
      jest.useFakeTimers({ now: Date.parse(rfq.issuedAt) });
      query = { ctx: pageContext(supplier), side: 'SUPPLIER' };
      jest.mocked(currentSession).mockResolvedValue(supplier);
      mockRefresh.mockReset();
      jest.mocked(submitQuotation).mockClear();
      jest.mocked(checkQuotationStatus).mockClear();
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    describe.each([
      {
        view: 'buyer',
        side: 'BUYER',
        actor: buyer,
        item: rfq,
        back: 'بازگشت به استعلام‌های سازمان',
      },
      {
        view: 'supplier',
        side: 'SUPPLIER',
        actor: supplier,
        item: published,
        back: 'بازگشت به دعوت‌های تأمین‌کننده',
      },
    ] as const)('$view discovery recovery', ({ view, side, actor, item, back }) => {
      const cursor = view === 'buyer' ? 'RFQ-2+&side=SUPPLIER' : 'RFQ-2+&side=BUYER';
      const status = item.status;
      const firstPath = `/v1/rfqs?side=${side}&limit=20&status=${status}`;
      const listPath = `${firstPath}&cursor=${encodeURIComponent(cursor)}`;
      const results = { items: [item], nextCursor: null };

      beforeEach(() => {
        jest.mocked(currentSession).mockResolvedValue(actor);
      });

      function list(requestCursor: string | string[] = cursor): Promise<React.JSX.Element> {
        return DiscoveryPage({
          searchParams: Promise.resolve({
            ctx: pageContext(actor),
            view,
            status,
            cursor: requestCursor,
          }),
        });
      }

      function openDetail(detail: URL): Promise<React.JSX.Element> {
        return RfqPage({
          params: Promise.resolve({ id: detail.pathname.split('/').pop() ?? '' }),
          searchParams: Promise.resolve(Object.fromEntries(detail.searchParams)),
        });
      }

      function itemLink(): URL {
        expect(screen.getByText('product-marker')).toBeVisible();
        const check = screen.queryByRole('button', { name: /بررسی وضعیت پیشنهاد من.*RFQ-1/ });
        if (view === 'supplier') expect(check).toBeEnabled();
        else expect(check).toBeNull();
        return link(/استعلام RFQ-1/);
      }

      function expectReads(...paths: string[]): void {
        expect(gateway.mock.calls.map(([call]) => call.path)).toEqual(paths);
        for (const [call] of gateway.mock.calls) {
          expect(call.method ?? 'GET').toBe('GET');
          expect(call.credential.organizationId).toBe(actor.organizationId);
        }
        expect(checkQuotationStatus).not.toHaveBeenCalled();
        const main = screen.getByRole('main');
        expect(main.innerHTML).not.toMatch(
          /COR-DENIED|QOT-2|ORG-C|private-note|درجه دو|987654321|۹۸۷٬۶۵۴٬۳۲۱/,
        );
        if (view === 'supplier') expect(main.innerHTML).not.toContain('AGG-1');
      }

      it('restores page three from detail and reads both previous pages with the applied status', async () => {
        const start = { ctx: pageContext(actor), view, status };
        const read = (url: URL) =>
          DiscoveryPage({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) });
        const fullPage = (highest: number) => ({
          items: Array.from({ length: 20 }, (_, i) => ({ ...item, id: 'RFQ-' + (highest - i) })),
          nextCursor: 'RFQ-' + (highest - 19),
        });
        respond(fullPage(69), fullPage(49), results);
        const { rerender } = render(await DiscoveryPage({ searchParams: Promise.resolve(start) }));
        expect(screen.queryByRole('link', { name: 'صفحه قبل' })).toBeNull();
        rerender(await read(link('صفحه بعد')));
        const third = link('صفحه بعد');
        rerender(await read(third));
        const selected = itemLink();
        expect(selected.href).not.toMatch(/QOT-2|ORG-C|987654321|private-note/);
        expect(selected.searchParams.get('history')).toBeTruthy();
        respond(item);
        if (view === 'supplier') respond(undefined);
        rerender(await openDetail(selected));
        const origin = link(back);
        expect(origin.href).toBe(third.href);
        respond(results, fullPage(49), fullPage(69));
        rerender(await read(origin));
        expect(screen.queryByRole('link', { name: 'صفحه بعد' })).toBeNull();
        expect(screen.getByRole('combobox')).toHaveValue(status);
        expect(Object.fromEntries(link('از ابتدای فهرست').searchParams)).toEqual(start);
        fireEvent.change(screen.getByRole('combobox'), { target: { value: 'CLOSED' } });
        const form = screen.getByRole<HTMLFormElement>('form', { name: 'پالایش استعلام‌ها' });
        expect(Object.fromEntries(new FormData(form))).toEqual({ ...start, status: 'CLOSED' });
        rerender(await read(link('صفحه قبل')));
        expect(screen.getByRole('combobox')).toHaveValue(status);
        const first = link('صفحه قبل');
        expect(Object.fromEntries(first.searchParams)).toEqual(start);
        rerender(await read(first));
        expect(screen.queryByRole('link', { name: 'صفحه قبل' })).toBeNull();
        const secondPath = firstPath + '&cursor=RFQ-50';
        const thirdPath = firstPath + '&cursor=RFQ-30';
        expectReads(
          firstPath,
          secondPath,
          thirdPath,
          detailPath,
          ...(view === 'supplier' ? [minePath] : []),
          thirdPath,
          secondPath,
          firstPath,
        );
      });

      async function outage(read = list): Promise<ReturnType<typeof render>> {
        gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'COR-503'));
        const rendered = render(await read());
        expect(screen.getByText('COR-503')).toBeInTheDocument();
        expect(screen.getByRole('combobox')).toHaveValue(status);
        expect(screen.queryByText('product-marker')).toBeNull();
        expect(gateway).toHaveBeenCalledTimes(1);
        // An unsent edit must neither change the retry nor mislabel its results.
        fireEvent.change(screen.getByRole('combobox'), { target: { value: 'CLOSED' } });
        return rendered;
      }

      async function outageAfterSuccess(): Promise<{
        detail: URL;
        rerender: ReturnType<typeof render>['rerender'];
      }> {
        respond(results);
        const { rerender } = render(await list());
        const detail = itemLink();
        gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'COR-503'));
        rerender(await list());
        const main = screen.getByRole('main');
        expect(main.innerHTML).not.toMatch(/RFQ-1|product-marker|AGG-1/);
        expect(main.querySelector('form[method="post"], [name="operation"]')).toBeNull();
        expect(screen.queryByRole('button', { name: /بررسی وضعیت پیشنهاد من/ })).toBeNull();
        return { detail, rerender };
      }

      it('reopens the authorized RFQ and returns to the same filtered page after retry', async () => {
        const { rerender } = await outage();
        respond(results);
        rerender(await clickRetry(list));
        expectReads(listPath, listPath);
        expect(screen.queryByText('COR-503')).toBeNull();
        expect(screen.queryByRole('button', { name: 'تلاش دوباره' })).toBeNull();
        expect(screen.getByRole('combobox')).toHaveValue(status);
        const detail = itemLink();
        const ctx = pageContext(actor);
        expect(detail.pathname).toBe(`/procurement/discovery/${item.id}`);
        expect([...detail.searchParams]).toEqual(Object.entries({ side, status, cursor, ctx }));

        respond(item);
        if (view === 'supplier') respond(undefined); // No receipt on the authorized /mine read.
        rerender(await openDetail(detail));
        expect(screen.getByRole('heading', { name: 'مشخصات استعلام' })).toBeVisible();
        expect(screen.getByText('product-marker')).toBeVisible();
        const origin = link(back);
        expect(origin.pathname).toBe('/procurement/discovery');
        expect([...origin.searchParams]).toEqual(Object.entries({ view, status, cursor, ctx }));
        const detailReads = view === 'supplier' ? [detailPath, minePath] : [detailPath];
        expectReads(listPath, listPath, ...detailReads);

        respond(results);
        rerender(
          await DiscoveryPage({
            searchParams: Promise.resolve(Object.fromEntries(origin.searchParams)),
          }),
        );
        expect(itemLink().href).toBe(detail.href);
        expect(screen.getByRole('combobox')).toHaveValue(status);
        expectReads(listPath, listPath, ...detailReads, listPath);
      });

      it('drops a repeated cursor from both reads and the recovered link', async () => {
        const read = (): Promise<React.JSX.Element> => list([cursor, 'private-cursor']);
        const { rerender } = await outage(read);
        respond(results);
        rerender(await clickRetry(read));
        expectReads(firstPath, firstPath);
        expect([...itemLink().searchParams]).toEqual(
          Object.entries({ side, status, ctx: pageContext(actor) }),
        );
        expect(screen.queryByText('از ابتدای فهرست')).toBeNull();
      });

      it('restores the applied status even when the retry is also unavailable', async () => {
        const { rerender } = await outage();
        gateway.mockRejectedValueOnce(new GatewayRequestError(503, 'COR-RETRY'));
        rerender(await clickRetry(list));
        expectReads(listPath, listPath);
        expect(screen.getByText('COR-RETRY')).toBeInTheDocument();
        expect(screen.queryByText('COR-503')).toBeNull();
        expect(screen.getByRole('combobox')).toHaveValue(status);
        expect(screen.getByRole('button', { name: 'تلاش دوباره' })).toBeEnabled();
      });

      it('refuses the retry and saved item before a new read when the role is lost', async () => {
        const { detail } = await outageAfterSuccess();
        jest.mocked(currentSession).mockResolvedValue({
          ...actor,
          accessToken: actingAccessToken(actor.organizationId, [
            view === 'buyer' ? 'SUPPLIER' : 'ORGANIZATION_ADMIN',
          ]),
        });
        await expect(clickRetry(list)).rejects.toThrow('not found');
        await expect(openDetail(detail)).rejects.toThrow('not found');
        expectReads(listPath, listPath);
      });

      it('discards the old list state when the active organization changes before retry', async () => {
        const { rerender } = await outage();
        const other = view === 'buyer' ? supplier : buyer;
        jest.mocked(currentSession).mockResolvedValue(other);
        respond({ items: [], nextCursor: null });
        rerender(await clickRetry(list));
        const freshPath =
          other === supplier ? '/v1/rfqs?side=SUPPLIER&limit=20' : '/v1/aggregations?limit=20';
        expect(
          gateway.mock.calls.map(([call]) => [
            call.method ?? 'GET',
            call.credential.organizationId,
            call.path,
          ]),
        ).toEqual([
          ['GET', actor.organizationId, listPath],
          ['GET', other.organizationId, freshPath],
        ]);
        const main = screen.getByRole('main');
        expect(main.innerHTML).not.toContain(pageContext(actor));
        expect(main.innerHTML).not.toMatch(/COR-503|cursor=|RFQ-1|product-marker/);
        expect(screen.getByRole('combobox')).toHaveValue('');
        expect(checkQuotationStatus).not.toHaveBeenCalled();
      });

      it.each([401, 403, 404])('removes the refused list and actions after %i', async (code) => {
        const { rerender } = await outage();
        gateway.mockRejectedValueOnce(new GatewayRequestError(code, 'COR-DENIED'));
        rerender(await clickRetry(list));
        expectReads(listPath, listPath);
        const main = screen.getByRole('main');
        expect(main).toHaveTextContent(/در دسترس نیست/);
        expect(main.querySelector('form, button, [name="operation"]')).toBeNull();
        expect(main.querySelector(`a[href*="view=${view}"]`)).toBeNull();
        expect(main.innerHTML).not.toMatch(/COR-503|RFQ-1|product-marker|cursor=/);
      });

      it('clears prior rows and commands when the retried page mixes unauthorized data', async () => {
        const { rerender } = await outageAfterSuccess();
        const invalid =
          view === 'buyer'
            ? { organizationId: 'ORG-C' }
            : { invitedSupplierOrganizationIds: ['ORG-C'] };
        respond({ items: [item, { ...item, id: 'RFQ-0', ...invalid }], nextCursor: null });
        rerender(await clickRetry(list));
        expectReads(listPath, listPath, listPath);
        const main = screen.getByRole('main');
        expect(main).toHaveTextContent(/فهرست خوانده نشد/);
        expect(main.innerHTML).not.toMatch(/COR-503|RFQ-[01]|product-marker|AGG-1|cursor=/);
        expect(main.querySelector('form[method="post"], [name="operation"]')).toBeNull();
        expect(screen.queryByRole('button', { name: /بررسی وضعیت پیشنهاد من/ })).toBeNull();
        expect(screen.queryByRole('link', { name: 'صفحه بعد' })).toBeNull();
      });
    });

    function failReceipt(error = new GatewayRequestError(503, 'COR-503')): void {
      respond(published);
      gateway.mockRejectedValueOnce(error);
    }

    function receipt(status: 'SUBMITTED' | 'WITHDRAWN'): ReturnType<typeof taggedReceipt> {
      return taggedReceipt(
        {
          quotationId: 'QOT-1',
          rfqId: rfq.id,
          status,
          revision: 1,
          receivedAt: rfq.issuedAt,
          contentCommitment: commitment,
          receipt: digest,
          withdrawnAt: status === 'WITHDRAWN' ? rfq.issuedAt : null,
        },
        {
          headers: {
            authorization: `Bearer ${supplier.accessToken}`,
            'x-organization-id': supplier.organizationId,
          },
        },
      );
    }

    function expectNoReceipt(): void {
      expectNotDisclosed(document.body.innerHTML, [
        'QOT-1',
        commitment,
        digest,
        'آخرین رسید تأییدشده',
        'انصراف قطعی ثبت شد',
      ]);
      expect(
        document.querySelector('[name="operation"], [name="baseline"], [name="unitPriceMinor"]'),
      ).toBeNull();
    }

    function expectSupplierReads(...paths: string[]): void {
      expect(submitQuotation).not.toHaveBeenCalled();
      expect(gateway.mock.calls.map(([call]) => call.path)).toEqual(paths);
      for (const [call] of gateway.mock.calls) {
        expect(call.method ?? 'GET').toBe('GET');
        expect(call.credential.organizationId).toBe(supplier.organizationId);
      }
      expectNotDisclosed(document.body.innerHTML, [
        'QOT-2',
        'ORG-C',
        'private-note',
        'درجه دو',
        'سه روز',
        '987654321',
        '۹۸۷٬۶۵۴٬۳۲۱',
      ]);
    }

    function expectReceiptOutage(): void {
      expect(screen.getByText(/وضعیت پیشنهاد خوانده نشد/)).toBeInTheDocument();
      expect(screen.getByText('COR-503')).toBeInTheDocument();
      expectNoReceipt();
      const refresh = screen.getByRole('button', { name: refreshName });
      expect(refresh).toBeEnabled();
      expect(refresh).toHaveAttribute('type', 'button');
      expect(screen.queryByRole('button', { name: 'تلاش دوباره' })).toBeNull();
    }

    async function retry(expectedPaths: string[]): Promise<void> {
      const { container, rerender } = render(await page(query));
      expectReceiptOutage();
      expectSupplierReads(detailPath, minePath);
      rerender(await clickRetry(() => page(query), refreshName));
      expect(container.innerHTML).not.toContain('COR-503');
      expectSupplierReads(detailPath, minePath, ...expectedPaths);
    }

    async function outageAfterReceipt(): Promise<ReturnType<typeof render>> {
      respond(published, receipt('SUBMITTED'));
      const rendered = render(await page(query));
      expect(screen.getByText('QOT-1')).toBeVisible();
      failReceipt();
      rendered.rerender(await page(query));
      expectReceiptOutage();
      expectSupplierReads(detailPath, minePath, detailPath, minePath);
      gateway.mockClear();
      return rendered;
    }

    it('rechecks the linked RFQ on retry without restoring a stale revision or an editable form', async () => {
      const origin = {
        ctx: pageContext(supplier),
        view: 'supplier',
        status: 'PUBLISHED',
        cursor: 'RFQ-2+&side=BUYER',
      };
      respond({ items: [published], nextCursor: null });
      const list = render(await DiscoveryPage({ searchParams: Promise.resolve(origin) }));
      jest.mocked(checkQuotationStatus).mockResolvedValueOnce({ kind: 'SUBMITTED', revision: 3 });
      fireEvent.click(screen.getByRole('button', { name: /بررسی وضعیت پیشنهاد من/ }));
      const link = await screen.findByRole<HTMLAnchorElement>('link', {
        name: /مشاهده آخرین وضعیت پیشنهاد در استعلام.*RFQ-1/,
      });
      const url = new URL(link.href);
      expect(url.pathname).toBe('/procurement/discovery/RFQ-1');
      expect(url.hash).toBe('#rfq-quotation');
      query = Object.fromEntries(url.searchParams);
      expect(query).toEqual({
        ctx: origin.ctx,
        side: 'SUPPLIER',
        status: origin.status,
        cursor: origin.cursor,
        quotation: 'status',
      });
      list.unmount();
      expect(gateway.mock.calls.map(([call]) => call.method ?? 'GET')).toEqual(['GET']);
      gateway.mockClear();

      failReceipt();
      respond(published, undefined);
      await retry([detailPath, minePath]);
      expect(screen.getByRole('heading', { name: 'پیشنهاد محرمانه' })).toHaveAttribute(
        'id',
        url.hash.slice(1),
      );
      expect(screen.getByText(/هنوز رسیدی برای سازمان شما یافت نشد/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: refreshName })).toBeEnabled();
      expect(screen.getByRole('main').innerHTML).not.toMatch(
        /نسخه ۳|name="operation"|answer\.QUALITY/,
      );
      const back = screen.getByRole<HTMLAnchorElement>('link', {
        name: 'بازگشت به دعوت‌های تأمین‌کننده',
      });
      expect(Object.fromEntries(new URL(back.href).searchParams)).toEqual(origin);
      expect(checkQuotationStatus).toHaveBeenCalledTimes(1);
    });

    describe.each(['detail', 'status'])('%s view after a receipt outage', (view) => {
      beforeEach(() => {
        if (view === 'status') query.quotation = 'status';
      });

      it.each([
        ['SUBMITTED', /آخرین رسید تأییدشده/],
        ['WITHDRAWN', /انصراف قطعی ثبت شد/],
      ] as const)('recovers a %s receipt using only reads', async (status, message) => {
        failReceipt();
        const confirmed = receipt(status);
        respond(published, confirmed);
        await retry([detailPath, minePath]);
        expect(screen.getByText(message)).toBeVisible();
        expect(screen.getByText(confirmed.quotationId)).toBeVisible();
        expect(screen.getByText(confirmed.receipt)).toBeVisible();
        expect(checkQuotationStatus).not.toHaveBeenCalled();
        if (view === 'status') {
          expect(screen.getByRole('button', { name: refreshName })).toBeEnabled();
        } else {
          expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
        }
        if (view === 'detail' && status === 'SUBMITTED') {
          expect(screen.getByRole('combobox', { name: /نوع درخواست/ })).toHaveValue('REVISE');
        } else {
          expect(screen.getByRole('main').innerHTML).not.toMatch(
            /name="operation"|name="baseline"|answer\.QUALITY/,
          );
        }
      });

      it.each([401, 403, 404])(
        'withholds the previous receipt, reference and form after refresh returns %i',
        async (status) => {
          const { rerender } = await outageAfterReceipt();
          failReceipt(new GatewayRequestError(status, 'COR-DENIED'));
          rerender(await clickRetry(() => page(query), refreshName));
          expectSupplierReads(detailPath, minePath);
          expect(screen.getByText(/وضعیت پیشنهاد خوانده نشد/)).toBeInTheDocument();
          expect(document.body.innerHTML).not.toMatch(/COR-DENIED|COR-503/);
          expectNoReceipt();
          expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
        },
      );
    });

    it('refreshes a withdrawn quotation even when its receipt digest did not change', async () => {
      const target = { ...query, quotation: 'status' };
      respond(published, receipt('SUBMITTED'), published, receipt('WITHDRAWN'));
      const { container, rerender } = render(await page(target));
      expect(screen.getByText(/آخرین رسید تأییدشده/)).toBeInTheDocument();

      rerender(await clickRetry(() => page(target), refreshName));
      expect(screen.queryByText(/آخرین رسید تأییدشده/)).toBeNull();
      expect(screen.getByText(/انصراف قطعی ثبت شد/)).toBeInTheDocument();
      expect(container.querySelector('[name="operation"]')).toBeNull();
      expectSupplierReads(detailPath, minePath, detailPath, minePath);
    });

    it('restores the eligible form only after a fresh read confirms no receipt', async () => {
      failReceipt();
      respond(published, undefined);
      await retry([detailPath, minePath]);
      expect(screen.queryByRole('button', { name: 'تلاش دوباره' })).toBeNull();
      expect(screen.getByRole('combobox', { name: /نوع درخواست/ })).toHaveValue('NEW');
    });

    it('stops before reading a quotation if the invitation has been revoked', async () => {
      failReceipt();
      gateway.mockRejectedValueOnce(new GatewayRequestError(403, 'COR-403'));
      await retry([detailPath]);
      expect(document.body.innerHTML).not.toContain('COR-403');
      expect(screen.getByText(/این استعلام برای نقش شما در دسترس نیست/)).toBeInTheDocument();
      expect(screen.queryByText('پیشنهاد محرمانه')).toBeNull();
      expect(document.querySelector('[name="operation"]')).toBeNull();
    });

    it('drops the previous receipt when the supplier becomes a union administrator before refresh', async () => {
      const { rerender } = await outageAfterReceipt();
      jest.mocked(currentSession).mockResolvedValue({
        ...supplier,
        accessToken: actingAccessToken(supplier.organizationId, ['SUPPLIER', 'UNION_ADMIN']),
      });
      respond(published);
      rerender(await clickRetry(() => page(query), refreshName));
      expectSupplierReads(detailPath);
      expectNoReceipt();
      expect(screen.queryByText('پیشنهاد محرمانه')).toBeNull();
      expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
    });

    it('rejects a status-only refresh before reading when the supplier role is lost', async () => {
      query.quotation = 'status';
      await outageAfterReceipt();
      jest.mocked(currentSession).mockResolvedValue({
        ...supplier,
        accessToken: actingAccessToken(supplier.organizationId, ['ORGANIZATION_ADMIN']),
      });
      await expect(clickRetry(() => page(query), refreshName)).rejects.toThrow('not found');
      expect(submitQuotation).not.toHaveBeenCalled();
      expect(gateway).not.toHaveBeenCalled();
      expectNoReceipt();
    });

    it.each([408, 429, 504])('shows the gateway UUID for %i without a form', async (status) => {
      const id = '00000000-0000-4000-8000-000000000001';
      failReceipt(new GatewayRequestError(status, id));
      const { container } = render(await page(query));
      expect(screen.getByText(id)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: refreshName })).toBeEnabled();
      expect(container.querySelector('[name="operation"]')).toBeNull();
    });

    it.each(['COR-PRIVATE/secret', 'COR-' + 'A'.repeat(65), undefined])(
      'falls back for an unsafe or missing reference (case %#)',
      async (id) => {
        const error = new GatewayRequestError(503, 'COR-ORIGINAL');
        failReceipt(Object.assign(error, { correlationId: id }));
        const { container } = render(await page(query));
        expect(screen.getByText('در دسترس نیست')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: refreshName })).toBeNull();
        expect(container.innerHTML).not.toContain('COR-');
        expect(container.querySelector('[name="operation"]')).toBeNull();
      },
    );

    it('never reads the quotation for a foreign organization context', async () => {
      failReceipt();
      const { container } = render(await page({ ...query, ctx: pageContext(buyer) }));
      expect(gateway.mock.calls.map(([call]) => call.path)).toEqual([detailPath]);
      expect(container.innerHTML).not.toMatch(/COR-|rfq-quotation|QOT-2|987654321/);
      expect(container.querySelector('[name="operation"]')).toBeNull();
    });

    it('withholds the reference and form for a different RFQ response', async () => {
      respond({ ...published, id: 'RFQ-2' });
      const { container } = render(await page(query));
      expect(gateway.mock.calls.map(([call]) => call.path)).toEqual([detailPath]);
      expect(container.innerHTML).not.toMatch(/COR-|rfq-quotation|QOT-2|987654321/);
      expect(container.querySelector('[name="operation"]')).toBeNull();
    });

    it('withholds the form when bidding has closed since the failed read', async () => {
      failReceipt();
      respond(
        { ...published, status: 'CLOSED', version: 2, closedAt: rfq.quotationClosingAt },
        undefined,
      );
      await retry([detailPath, minePath]);
      expect(
        screen.getByText(/تا این لحظه پیشنهادی از سازمان شما ثبت نشده است/),
      ).toBeInTheDocument();
      expect(document.querySelector('[name="operation"]')).toBeNull();
    });
  });

  it('joins reordered answers by code in rank order and excludes cheaper unranked bids from totals and differences', async () => {
    respond(rfq, evaluation);
    const ranks = render(await page({ ctx: pageContext(buyer), side: 'BUYER', evaluation: '1' }));
    const link = screen.getByRole('link', { name: /مقایسه پاسخ‌ها.*مشاهده ثبت می‌شود/ });
    const url = new URL(link.getAttribute('href')!, 'http://localhost');
    expect(gateway).toHaveBeenCalledTimes(2);
    expect(ranks.container.textContent).not.toMatch(/درجه|ریال/);
    ranks.unmount();

    respond(rfq, evaluation, opened);
    const { container } = render(await page(Object.fromEntries(url.searchParams)));
    expect(gateway.mock.calls.slice(2).map(([call]) => call.path)).toEqual([
      '/v1/rfqs/RFQ-1',
      '/v1/rfqs/RFQ-1/evaluation',
      '/v1/rfqs/RFQ-1/quotations',
    ]);
    const table = screen.getByRole('table', { name: 'مقایسه پیشنهادهای رتبه‌دار' });
    expect(
      within(table)
        .getAllByRole('row')
        .map((row) => Array.from(row.children, (cell) => cell.textContent)),
    ).toEqual([
      ['شناسه پیشنهاد', 'QOT-1', 'QOT-2'],
      ['رتبه نهایی', '۱', '۲'],
      ['مبلغ کل برای مقدار درخواستی', '۶٬۶۶۶ ریال', '۳٬۳۳۳ ریال'],
      ['اختلاف با کمترین مبلغ کل', '۳٬۳۳۳ ریال', '۰ ریال'],
      ['کیفیت کالاQUALITY', 'درجه یک', 'درجه دو'],
      ['زمان تحویلDELIVERY', 'دو روز', 'سه روز'],
    ]);
    expect(container.innerHTML).not.toMatch(/QOT-3|unranked|private-note|ORG-[BCD]|۱٬۱۱۱|۲٬۲۲۲/);
  });

  it('compares a non-leading pair exactly and changes it locally without changing selection links', async () => {
    const ranks = {
      ...evaluation,
      rows: [
        evaluation.rows[0],
        { ...evaluation.rows[1], totalScaled: '5000000' },
        { quotationId: 'QOT-4', totalScaled: '0', rank: 3, tied: false },
      ],
    };
    const third = bid('QOT-4', 'ORG-E', '9007199254740992', 'درجه سه', 'یک روز');
    const reversed = opened.items[0];
    const high = {
      ...reversed,
      content: { ...reversed.content, unitPriceMinor: '9007199254740993' },
    };
    respond(rfq, ranks, { ...opened, count: 4, items: [third, cheaper, high, first] });
    const { container } = render(await page());
    const urls = (): string[] => [
      window.location.href,
      ...Array.from(container.querySelectorAll('a'), (link) => decodeURIComponent(link.href)),
    ];
    const original = urls();
    expect(original.join(' ')).not.toMatch(
      /QOT-|900719925474099|27021597764222|درجه|روز|private-note/,
    );
    const left = screen.getByRole('combobox', { name: 'پیشنهاد اول' });
    const right = screen.getByRole('combobox', { name: 'پیشنهاد دوم' });
    const pairRows = (): (string | null)[][] =>
      within(screen.getByRole('table', { name: 'مقایسه دو پیشنهاد' }))
        .getAllByRole('row')
        .map((row) => Array.from(row.children, (cell) => cell.textContent));

    fireEvent.change(left, { target: { value: 'QOT-2' } });
    expect(within(right).getByRole('option', { name: /QOT-2/ }).hasAttribute('disabled')).toBe(
      true,
    );
    fireEvent.change(right, { target: { value: 'QOT-4' } });
    expect(pairRows()).toEqual([
      ['شناسه پیشنهاد', 'QOT-2', 'QOT-4'],
      ['رتبه نهایی', '۲', '۳'],
      ['مبلغ کل برای مقدار درخواستی', '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال', '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۶ ریال'],
      ['کیفیت کالاQUALITY', 'درجه دو', 'درجه سه'],
      ['زمان تحویلDELIVERY', 'سه روز', 'یک روز'],
    ]);
    expect(screen.getByRole('status').textContent).toContain('QOT-2 ۳ ریال بیشتر از مبلغ کل QOT-4');
    expect(urls()).toEqual(original);
    expect(container.innerHTML).not.toMatch(/QOT-3|unranked|private-note|ORG-[BCDE]/);

    fireEvent.change(left, { target: { value: 'QOT-1' } });
    expect(pairRows().slice(3)).toEqual([
      ['کیفیت کالاQUALITY', 'درجه یک', 'درجه سه'],
      ['زمان تحویلDELIVERY', 'دو روز', 'یک روز'],
    ]);
    expect(screen.getByRole('status').textContent).toContain(
      'QOT-1 ۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۱۶٬۳۱۰ ریال کمتر از مبلغ کل QOT-4',
    );
    expect(container.querySelector('#rfq-ranked-quotation')).toBeNull();
    expect(urls()).toEqual(original);
    fireEvent.click(screen.getByRole('button', { name: 'نمایش همه پیشنهادهای رتبه‌دار' }));
    const all = screen.getByRole('table', { name: 'مقایسه پیشنهادهای رتبه‌دار' });
    expect(
      within(all)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['شناسه پیشنهاد', 'QOT-1', 'QOT-2', 'QOT-4']);
    expect(screen.getByRole('status').textContent).toBe('');
    expect(gateway).toHaveBeenCalledTimes(3);
  });

  it('shows equal totals for the only pair without treating them as equal ranks', async () => {
    const equal = bid('QOT-2', 'ORG-C', first.content.unitPriceMinor, 'درجه دو', 'سه روز');
    respond(rfq, evaluation, { ...opened, items: [first, equal, cheaper] });
    render(await page());
    expect(screen.getByRole('status').textContent).toContain('QOT-1 با مبلغ کل QOT-2 برابر است');
    const rankRow = screen.getByRole('row', { name: /رتبه نهایی/ });
    expect(
      within(rankRow)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual(['۱', '۲']);
    expect(screen.queryByRole('combobox', { name: 'پیشنهاد اول' })).toBeNull();
  });

  it('refuses a combined comparison and selection request before reading any ranks or answers', async () => {
    respond(rfq);
    const { container } = render(
      await page({
        ctx: pageContext(buyer),
        side: 'BUYER',
        evaluation: 'finalists',
        ranked: 'tag',
      }),
    );
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('table')).toBeNull();
    expect(container.querySelector('#rfq-ranked-quotation')).toBeNull();
    expect(container.textContent).not.toMatch(/درجه|ریال|QOT-/);
  });

  it.each([
    [
      'sealed',
      { rfqId: rfq.id, opened: false, count: 1, items: [{ receivedAt: first.receivedAt }] },
    ],
    ['missing a finalist', { ...opened, count: 2, items: [first, cheaper] }],
    ['from another RFQ', { ...opened, rfqId: 'RFQ-2' }],
  ])('withholds the whole comparison when the review is %s', async (_, review) => {
    respond(rfq, evaluation, review);
    const { container } = render(await page());
    expect(gateway).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'پیشنهاد اول' })).toBeNull();
    expect(container.textContent).not.toMatch(/درجه|ریال|unranked|private-note/);
  });

  it.each([
    ['sealed', { ...rfq, status: 'PUBLISHED', version: 1, closedAt: null }],
    ['closed before opening', { ...rfq, status: 'CLOSED', version: 2 }],
    ['provisional', { ...rfq, status: 'EVALUATING', version: 3 }],
    ['foreign', { ...rfq, organizationId: 'ORG-B' }],
  ])('never requests ranks or quotations for a %s RFQ', async (_, detail) => {
    respond(detail);
    const { container } = render(await page());
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'پیشنهاد اول' })).toBeNull();
    expect(container.textContent).not.toMatch(/مقایسه پاسخ‌ها|QOT-|ریال/);
  });

  it('ignores a comparison link issued for another organization', async () => {
    respond(rfq);
    const ctx = pageContext({
      ...buyer,
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['ORGANIZATION_ADMIN']),
    });
    const { container } = render(await page({ ctx, side: 'BUYER', evaluation: 'finalists' }));
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toMatch(/مقایسه پاسخ‌ها|QOT-|ریال/);
  });

  it('does not open a comparison for a buyer who also holds a supplier role', async () => {
    jest.mocked(currentSession).mockResolvedValueOnce({
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', 'SUPPLIER']),
    });
    await expect(page()).rejects.toThrow('not found');
    expect(gateway).not.toHaveBeenCalled();
  });
});
