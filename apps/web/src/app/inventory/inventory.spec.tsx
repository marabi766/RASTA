import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { axe } from 'jest-axe';

import { mintStockFocus } from '@/app/marketplace/offers/stock-focus';
import SupplierPage from '@/app/suppliers/[id]/page';
import {
  INVENTORY_NO_STOCK_FOR_ADJUSTMENT,
  INVENTORY_READ_ONLY_NOTE,
} from '@/lib/inventory-commands';
import { formatQuantity, isWarehouseId } from '@/lib/inventory-fields';
import type {
  MovementPage,
  ReadResult,
  StockItemSummary,
  StockPage,
  WarehousePage,
  WarehouseSummary,
} from '@/server/inventory';

import {
  InventoryScreen,
  inventoryHref,
  inventoryView,
  warehousePosition,
  type InventoryScreenProps,
  type InventorySelection,
  type InventoryWriteView,
} from './InventoryScreen';
import { submitInventoryCommand } from './inventory-actions';
import InventoryPage from './page';
import ShipmentPage from './shipments/[id]/page';
import { currentSession } from '@/server/current-session';
import { callGateway, callGatewayWrite, GatewayRequestError } from '@/server/gateway';
import { pageContext, pageParamsWithContext } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { actingAccessToken } from '@/test/session-token';
import { TEST_CONTEXT } from '@/test/page-context';
import { bindingOf } from '@/test/unresolved-binding';
import { withContext } from '@/lib/page-context';

/**
 * What `/inventory` renders: every outcome the server reads can hand back
 * (empty, permission, degraded, absent) for the warehouse list and for the
 * stock of the chosen warehouse, quantities as Persian digits from whole
 * numbers, Jalali dates, and no raw service text.
 */

jest.mock('./inventory-actions', () => ({ submitInventoryCommand: jest.fn() }));
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/navigation', () => ({
  ...jest.requireActual<typeof import('next/navigation')>('next/navigation'),
  useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock('next/headers', () => ({ headers: async () => ({ get: () => null }) }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/unresolved-request', () => ({
  ...jest.requireActual<typeof import('@/server/unresolved-request')>(
    '@/server/unresolved-request',
  ),
  readUnresolved: jest.fn().mockResolvedValue({ kind: 'NONE' }),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
  callGatewayWrite: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_PUBLIC_ORIGIN: 'http://portal.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
    WEB_INVENTORY_IDEMPOTENCY_TTL_HOURS: 24,
    WEB_INVENTORY_REPLAY_MARGIN_SECONDS: 60,
    WEB_INVENTORY_ROLES: ['ORGANIZATION_ADMIN', 'OPERATOR'],
    WEB_INVENTORY_READER_ROLES: ['ORGANIZATION_ADMIN'],
  }),
}));
jest.mock('@/server/province', () => ({
  ...jest.requireActual('@/server/province'),
  provincePageEnabled: jest.fn(() => true),
}));
// A plain anchor: `next/link` prefetches through an intersection observer whose
// state updates land outside `act` and drown the output in warnings.
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({
    href,
    children,
    prefetch,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    prefetch?: boolean;
  }) => (
    <a href={href} data-prefetch={prefetch} {...rest}>
      {children}
    </a>
  ),
}));

const WAREHOUSE_ID = 'WHS_01HZZZZZZZZZZZZZZZZZZZZZZZ';

const WAREHOUSE: WarehouseSummary = {
  id: WAREHOUSE_ID,
  name: 'انبار مرکزی',
  createdAt: '2026-09-19T08:00:00.000Z',
};

const ITEM: StockItemSummary = {
  id: 'SKI_1',
  warehouseId: WAREHOUSE_ID,
  productId: 'PRD_1',
  onHandQuantity: 1234567,
  reservedQuantity: 34,
  availableQuantity: 1234533,
  updatedAt: '2026-09-20T08:00:00.000Z',
};

const warehouses = (
  items: WarehouseSummary[],
  nextCursor: string | null = null,
): Extract<ReadResult<WarehousePage>, { kind: 'OK' }> => ({
  kind: 'OK',
  data: { items, nextCursor, hasMore: nextCursor !== null },
});

const stock = (items: StockItemSummary[], nextCursor: string | null = null) =>
  ({
    kind: 'OK',
    data: { items, nextCursor, hasMore: nextCursor !== null },
  }) as ReadResult<StockPage>;

const selection = (
  warehouse: ReadResult<WarehouseSummary>,
  items: ReadResult<StockPage> | null,
): InventorySelection => ({ warehouse, stock: items });

const OK_WAREHOUSE: ReadResult<WarehouseSummary> = { kind: 'OK', data: WAREHOUSE };
const UNAVAILABLE = { kind: 'UNAVAILABLE', status: 503, correlationId: 'corr-1' } as const;
const MALFORMED = { kind: 'MALFORMED', correlationId: 'corr-1' } as const;

function followReadLink(name: string, href: string, context: string): void {
  const link = screen.getByRole('link', { name });
  expect(link).toHaveAttribute('href', withContext(context, href));
  clickReadLink(link);
}

function clickReadLink(link: HTMLElement): void {
  expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(link.closest('form')).toBeNull();
  // Let React handle the click, stopping only jsdom's document navigation.
  document.addEventListener('click', (event) => event.preventDefault(), { once: true });
  fireEvent.click(link);
  expect(submitInventoryCommand).not.toHaveBeenCalled();
}

const operator = (organizationId: string): WebSession => ({
  subject: 'USR_1',
  username: 'operator',
  organizationId,
  accessToken: actingAccessToken(organizationId, ['ORGANIZATION_ADMIN']),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_900_000_000,
});

async function visit(query: Record<string, string | string[]>, id?: string): Promise<void> {
  cleanup();
  const searchParams = Promise.resolve(query);
  const result = id
    ? await ShipmentPage({ params: Promise.resolve({ id }), searchParams })
    : await InventoryPage({ searchParams });
  const { children } = result.props as { children: React.ReactNode };
  render(<>{children}</>);
}

describe('warehouse and movement history recovery', () => {
  const retry = 'تلاش دوباره برای خواندن دفتر حرکت موجودی';
  const older = 'حرکت‌های قدیمی‌تر';
  const newer = 'حرکت‌های جدیدتر';
  const productId = 'PRD_01HZZZZZZZZZZZZZZZZZZZZZZZ';
  const movementCursor = 'SMV_01HZZZZZZZZZZZZZZZZZZZZZZZ';
  const session = operator('ORG_A');
  const context = pageContext(session);
  const query = { context, warehouse: WAREHOUSE_ID, productId };
  const later = { ...query, movementCursor };
  const href = `/inventory?warehouse=${WAREHOUSE_ID}&productId=${productId}&mcursor=${movementCursor}`;
  const write: InventoryWriteView = {
    canOperate: true,
    csrfToken: session.csrfToken,
    binding: bindingOf('owner-tag', 'session-tag'),
    sessionMaxAgeSeconds: 43_200,
    warehouseForms: [],
    selectionForms: [
      {
        command: 'RECEIVE_STOCK',
        submission: {
          id: 'sub_sample_receipt',
          replay: { token: 'sample-stamp', until: Date.now() + 60_000 },
        },
      },
    ],
    pageHref: `/inventory?warehouse=${WAREHOUSE_ID}`,
  };
  const view = (
    movements: ReadResult<MovementPage>,
    current: InventoryScreenProps['query'] = later,
  ) => (
    <InventoryScreen
      warehouses={warehouses([WAREHOUSE])}
      selection={{ ...selection(OK_WAREHOUSE, stock([{ ...ITEM, productId }])), movements }}
      query={current}
      write={write}
    />
  );
  const ledger = (
    sourceReference: string,
    nextCursor: string | null = null,
  ): Extract<ReadResult<MovementPage>, { kind: 'OK' }> => ({
    kind: 'OK',
    data: {
      items: [
        {
          id: `SMV_${sourceReference}`,
          stockItemId: ITEM.id,
          type: 'RECEIPT',
          onHandDelta: 5,
          reservedDelta: 0,
          onHandAfter: 15,
          reservedAfter: 0,
          itemVersion: 2,
          reservationId: null,
          sourceReference,
          createdAt: ITEM.updatedAt,
          bySystem: false,
        },
      ],
      hasMore: nextCursor !== null,
      nextCursor,
    },
  });

  describe('movement links to visible stock', () => {
    const otherItem = { ...ITEM, id: 'SKI_2', productId: 'PRD_2' };
    const otherWarehouse = 'WHS_01HZZZZZZZZZZZZZZZZZZZZZZY';
    const movementTable = 'حرکت‌های موجودی انبار';
    const stockTable = 'موجودی کالاها در انبار';
    const seller = { ...session, accessToken: actingAccessToken('ORG_A', ['SUPPLIER']) };
    const positions = {
      context: pageContext(seller),
      warehouse: WAREHOUSE_ID,
      cursor: 'SKI_+/2=',
      stockHistory: ['SKI_PREVIOUS'],
      movementCursor,
      movementHistory: ['SMV_PREVIOUS'],
    };
    const props = {
      warehouses: warehouses([WAREHOUSE]),
      selection: {
        ...selection(OK_WAREHOUSE, stock([otherItem, ITEM])),
        // The source happens to name the wrong stock row.
        movements: ledger(otherItem.id),
      },
      query: positions,
    };

    it('jumps to the exact stock row, retaining both histories and its seller-only offer path', async () => {
      const { container } = render(await inventoryView(props, seller));
      const movements = within(screen.getByRole('table', { name: movementTable }));
      const link = movements.getByRole('link', { name: 'مشاهدهٔ موجودی محصول PRD_1' });
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      expect(link.closest('form')).toBeNull();
      const row = within(screen.getByRole('table', { name: stockTable })).getByRole('row', {
        name: /PRD_1/,
      });
      expect(row.id).toBeTruthy();
      expect(row).toHaveAttribute('tabindex', '-1');
      expect(link).toHaveAttribute('href', `#${row.id}`);

      const original = window.location.href;
      try {
        window.history.replaceState(null, '', inventoryHref(positions, {}));
        const current = window.location.href;
        fireEvent.click(link);
        await waitFor(() => expect(window.location.href).toBe(`${current}#${row.id}`));
        expect(document.getElementById(window.location.hash.slice(1))).toBe(row);
      } finally {
        window.history.replaceState(null, '', original);
      }

      const offers = within(row).getByRole('link', { name: 'مدیریت پیشنهادهای فروش برای PRD_1' });
      expect(offers).toHaveAttribute(
        'href',
        `/marketplace/offers?productId=PRD_1&ctx=${positions.context}`,
      );
      clickReadLink(offers);
      expect(callGatewayWrite).not.toHaveBeenCalled();
      expect(await axe(container)).toHaveNoViolations();
    });

    it('lets a stock reader follow the row without granting seller access', async () => {
      const reader = { ...session, accessToken: actingAccessToken('ORG_A', ['OPERATOR']) };
      render(
        await inventoryView(
          { ...props, query: { ...positions, context: pageContext(reader) } },
          reader,
        ),
      );
      expect(
        within(screen.getByRole('table', { name: movementTable })).getByRole('link'),
      ).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
    });

    it.each([
      ['off page despite a matching source reference', stock([otherItem], 'SKI_NEXT')],
      ['ambiguous', stock([ITEM, { ...ITEM, productId: otherItem.productId }])],
      ['in another warehouse', stock([{ ...ITEM, warehouseId: otherWarehouse }])],
      ['duplicated across warehouses', stock([{ ...ITEM, warehouseId: otherWarehouse }, ITEM])],
      ['unavailable', UNAVAILABLE],
      ['forbidden', { kind: 'FORBIDDEN' } as const],
    ] as const)('leaves the movement unlinked when stock is %s', (_, result) => {
      render(<InventoryScreen {...props} selection={{ ...props.selection, stock: result }} />);
      const movements = within(screen.getByRole('table', { name: movementTable }));
      expect(movements.getByText(ITEM.id)).toBeInTheDocument();
      expect(movements.getByText(otherItem.id)).toBeInTheDocument();
      expect(movements.queryByRole('link')).toBeNull();
    });

    it.each([{ warehouse: otherWarehouse }, { productId }])(
      'ignores rows inconsistent with the selected scope %j',
      (scope) => {
        render(<InventoryScreen {...props} query={{ ...positions, ...scope }} />);
        expect(
          within(screen.getByRole('table', { name: movementTable })).queryByRole('link'),
        ).toBeNull();
      },
    );
  });

  describe('warehouse reads', () => {
    const retryList = 'تلاش دوباره برای خواندن فهرست انبارها';
    const retrySelected = 'تلاش دوباره برای خواندن انبار انتخاب‌شده';
    const receipt = 'ثبت رسید کالا';
    const warehouseCursor = 'WHS_PREVIOUS';
    const listQuery = { context, productId, warehouseCursor, shipmentSide: 'origin' as const };
    const selectedQuery = { ...listQuery, warehouse: WAREHOUSE_ID };
    const filters = `productId=${productId}&wcursor=${warehouseCursor}&side=origin`;
    const selectedHref = `/inventory?warehouse=${WAREHOUSE_ID}&${filters}`;
    const ready = {
      warehouses: warehouses([WAREHOUSE]),
      selection: selection(OK_WAREHOUSE, stock([{ ...ITEM, productId }])),
      query: selectedQuery,
      write,
    };

    function expectStockHidden(): void {
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.queryByText(/شمار ردیف‌های موجودی|۱٬۲۳۴٬۵۳۳/)).toBeNull();
      expect(screen.queryByRole('form', { name: receipt })).toBeNull();
      expect(screen.queryByRole('button', { name: receipt })).toBeNull();
      expect(submitInventoryCommand).not.toHaveBeenCalled();
    }

    it('recovers the product on the same warehouse page after two 503s without submitting a receipt', async () => {
      const { rerender } = render(
        <InventoryScreen
          warehouses={UNAVAILABLE}
          selection={null}
          query={listQuery}
          write={write}
        />,
      );
      expectStockHidden();
      expect(screen.getByRole('alert')).toHaveTextContent(UNAVAILABLE.correlationId);
      followReadLink(retryList, `/inventory?${filters}`, context);

      rerender(<InventoryScreen {...ready} selection={null} query={listQuery} />);
      expect(screen.queryByRole('link', { name: retryList })).toBeNull();
      expect(screen.getByRole('link', { name: WAREHOUSE.name })).toHaveAttribute(
        'href',
        withContext(context, selectedHref),
      );
      rerender(<InventoryScreen {...ready} selection={selection(UNAVAILABLE, null)} />);
      expectStockHidden();
      expect(screen.getByRole('alert')).toHaveTextContent(UNAVAILABLE.correlationId);
      followReadLink(retrySelected, selectedHref, context);

      rerender(<InventoryScreen {...ready} />);
      expect(screen.getByRole('cell', { name: productId })).toBeInTheDocument();
      const form = await screen.findByRole('form', { name: receipt });
      expect(within(form).getByRole('button', { name: receipt })).toBeEnabled();
      expect(screen.queryByRole('link', { name: retrySelected })).toBeNull();
      expect(screen.queryByText(UNAVAILABLE.correlationId)).toBeNull();
      expect(screen.queryByText(/رسید کالا ثبت شد/)).toBeNull();
      expect(submitInventoryCommand).not.toHaveBeenCalled();
    });

    it('keeps the two retries distinct and drops stale row cursors and cross-organization state', async () => {
      render(
        <InventoryScreen
          warehouses={UNAVAILABLE}
          selection={selection(UNAVAILABLE, null)}
          query={{ ...selectedQuery, cursor: 'SKI_OLD', movementCursor, shipmentCursor: 'SHP_OLD' }}
          write={write}
        />,
      );
      const list = { productId, wcursor: warehouseCursor, side: 'origin' };
      for (const [name, expected] of [
        [retryList, list],
        [retrySelected, { ...list, warehouse: WAREHOUSE_ID }],
      ] as const) {
        const link = screen.getByRole<HTMLAnchorElement>('link', { name });
        const params = Object.fromEntries(new URL(link.href).searchParams);
        await expect(pageParamsWithContext(session, params)).resolves.toEqual({
          kind: 'valid',
          params: expected,
        });
        await expect(pageParamsWithContext(operator('ORG_B'), params)).resolves.toEqual({
          kind: 'rejected',
          params: {},
        });
      }
      expectStockHidden();
    });

    it('never promotes a viewer to operator when a warehouse recovers', () => {
      const viewer = { ...ready, write: { ...write, canOperate: false } };
      const { rerender } = render(
        <InventoryScreen {...viewer} selection={selection(UNAVAILABLE, null)} />,
      );
      followReadLink(retrySelected, selectedHref, context);

      rerender(<InventoryScreen {...viewer} warehouses={UNAVAILABLE} />);
      expect(screen.getByRole('cell', { name: productId })).toBeInTheDocument();
      expect(screen.getByText(INVENTORY_READ_ONLY_NOTE)).toBeInTheDocument();
      expect(screen.queryByRole('form', { name: receipt })).toBeNull();
      expect(submitInventoryCommand).not.toHaveBeenCalled();
    });

    it('does not turn a malformed filter or warehouse into a broader retry', () => {
      const failed = { warehouses: UNAVAILABLE, selection: selection(UNAVAILABLE, null) };
      const { rerender } = render(
        <InventoryScreen
          {...failed}
          query={{ ...selectedQuery, productId: `${productId}&ctx=other` }}
        />,
      );
      expect(screen.queryByRole('link')).toBeNull();
      rerender(<InventoryScreen {...failed} query={{ ...selectedQuery, warehouse: 'WHS_BAD' }} />);
      expect(screen.queryByRole('link', { name: retrySelected })).toBeNull();
      followReadLink(retryList, `/inventory?${filters}`, context);
      expectStockHidden();
    });

    it.each([
      { kind: 'FORBIDDEN' } as const,
      { kind: 'NOT_FOUND' } as const,
      MALFORMED,
      { ...UNAVAILABLE, status: 401 },
    ])(
      'withdraws stock, ledger, receipt and retries on $kind from either read',
      async (failure) => {
        const chosen = { ...ready.selection, movements: ledger('REF_PRIVATE') };
        const { rerender } = render(<InventoryScreen {...ready} selection={chosen} />);
        expect(await screen.findByRole('form', { name: receipt })).toBeInTheDocument();
        expect(screen.getByRole('cell', { name: 'REF_PRIVATE' })).toBeInTheDocument();

        rerender(<InventoryScreen {...ready} selection={chosen} warehouses={failure} />);
        expectStockHidden();
        expect(screen.queryByRole('link', { name: retryList })).toBeNull();
        rerender(<InventoryScreen {...ready} selection={{ ...chosen, warehouse: failure }} />);
        expectStockHidden();
        expect(screen.queryByRole('link', { name: retrySelected })).toBeNull();
      },
    );
  });

  describe('warehouse, stock and movement pagination', () => {
    const secondCursor = 'SMV_01HZZZZZZZZZZZZZZZZZZZZZZY';
    const other = { ...WAREHOUSE, id: 'WHS_01HZZZZZZZZZZZZZZZZZZZZZZY', name: 'انبار دوم' };
    const shared = {
      ctx: context,
      wcursor: 'WHS_LIST',
      side: 'origin',
      scursor: 'SHP_0',
    };
    const start = { ...shared, warehouse: WAREHOUSE_ID, cursor: 'SKI_PAGE' };
    const stockStart = {
      ...shared,
      warehouse: WAREHOUSE_ID,
      mcursor: movementCursor,
      mhistory: JSON.stringify([WAREHOUSE_ID, 'SMV_PREVIOUS']),
    };
    const stockCursor = 'SKI_+/2=';
    const secondStock = { ...stockStart, cursor: stockCursor };
    const terminal = {
      ...stockStart,
      cursor: 'SKI_3',
      history: JSON.stringify([WAREHOUSE_ID, stockCursor]),
    };
    const previousStock = 'صفحهٔ قبل';
    const nextStock = 'صفحهٔ بعد';
    const firstWarehouses = 'بازگشت به صفحهٔ اول انبارها';
    const previousWarehouses = 'انبارهای قبلی';
    const nextWarehouses = 'انبارهای بعدی';
    const warehousePages = new Map<string | null, WarehousePage>();
    const gateway = jest.mocked(callGateway);

    beforeEach(() => {
      jest.clearAllMocks();
      warehousePages.clear();
      jest.mocked(currentSession).mockResolvedValue(session);
      let failThird = true;
      gateway.mockImplementation(async ({ path }) => {
        const { pathname, searchParams } = new URL(path, 'http://gateway.test');
        const correlationId = 'movement-read';
        const organizationId = session.organizationId;
        const warehouseId = searchParams.get('warehouseId');
        const cursor = searchParams.get('cursor');
        const list = [WAREHOUSE, other].map((row) => ({ ...row, organizationId }));
        if (pathname === '/v1/warehouses') {
          const page = warehousePages.get(cursor) ?? warehouses(list).data;
          const items = page.items.map((row) => ({ ...row, organizationId }));
          return { data: { ...page, items }, correlationId };
        }
        const warehouse = list.find((row) => pathname === `/v1/warehouses/${row.id}`);
        if (warehouse) return { data: warehouse, correlationId };
        if (pathname === '/v1/stock') {
          if (cursor === terminal.cursor) return { data: { items: [] }, correlationId };
          const second = cursor === stockCursor || searchParams.has('productId');
          const item = second ? { ...ITEM, id: 'SKI_2', productId } : ITEM;
          const items = [{ ...item, warehouseId, organizationId }];
          const nextCursor = second ? terminal.cursor : stockCursor;
          return { data: { items, nextCursor, hasMore: true }, correlationId };
        }
        if (pathname === '/v1/shipments') return { data: { items: [] }, correlationId };
        if (pathname !== '/v1/stock/movements') throw new Error('Unexpected read');
        if (cursor === secondCursor && failThird) {
          failThird = false;
          return { data: null, correlationId };
        }
        const { data } =
          cursor === secondCursor
            ? ledger('REF_THIRD')
            : cursor === movementCursor
              ? ledger('REF_SECOND', secondCursor)
              : ledger('REF_FIRST', movementCursor);
        const items = data.items.map((row) => ({
          ...row,
          warehouseId,
          createdBy: session.subject,
        }));
        return { data: { ...data, items }, correlationId };
      });
    });

    afterEach(() => {
      expect(callGatewayWrite).not.toHaveBeenCalled();
      expect(submitInventoryCommand).not.toHaveBeenCalled();
      for (const [{ credential, method, path }] of gateway.mock.calls) {
        expect(path).not.toContain('history');
        expect(method ?? 'GET').toBe('GET');
        expect(credentialHeaders(credential)['x-organization-id']).toBe(session.organizationId);
      }
    });

    function reads(pathname: string): URLSearchParams[] {
      return gateway.mock.calls
        .map(([{ path }]) => new URL(path, 'http://gateway.test'))
        .filter((url) => url.pathname === pathname)
        .map((url) => url.searchParams);
    }

    function target(name: string, expected?: Record<string, string>): Record<string, string> {
      const link = screen.getByRole<HTMLAnchorElement>('link', { name });
      const params = Object.fromEntries(new URL(link.href).searchParams);
      expect(params).toEqual(expected ?? expect.objectContaining(start));
      clickReadLink(link);
      return params;
    }

    it('recovers from an empty continuation and selects an earlier warehouse for the same product', async () => {
      const first = {
        ctx: context,
        warehouse: WAREHOUSE_ID,
        productId,
        mcursor: movementCursor,
        mhistory: stockStart.mhistory,
        side: shared.side,
        scursor: shared.scursor,
      };
      const second = { ...first, wcursor: 'WHS_+/2=' };
      const third = {
        ...first,
        wcursor: 'WHS_3',
        whistory: JSON.stringify(['warehouses', second.wcursor]),
      };
      const empty = {
        ...first,
        wcursor: 'WHS_4',
        whistory: JSON.stringify(['warehouses', second.wcursor, third.wcursor]),
      };
      const last = { ...WAREHOUSE, id: 'WHS_01HZZZZZZZZZZZZZZZZZZZZZZX', name: 'انبار سوم' };
      warehousePages.set(null, warehouses([WAREHOUSE], second.wcursor).data);
      warehousePages.set(second.wcursor, warehouses([other], third.wcursor).data);
      warehousePages.set(third.wcursor, warehouses([last], empty.wcursor).data);
      warehousePages.set(empty.wcursor, warehouses([]).data);

      await visit(first);
      expect(screen.getByRole('navigation', { name: 'صفحه‌های انبارها' })).toHaveAttribute(
        'dir',
        'rtl',
      );
      expect(screen.queryByRole('link', { name: firstWarehouses })).toBeNull();
      await visit(target(nextWarehouses, second));
      expect(screen.getByRole('link', { name: other.name })).toBeInTheDocument();
      await visit(target(nextWarehouses, third));
      expect(screen.getByRole('link', { name: last.name })).toBeInTheDocument();
      await visit(target(nextWarehouses, empty));
      expect(screen.getByText('در این صفحه انباری پیدا نشد')).toBeInTheDocument();
      expect(screen.queryByText('این سازمان هنوز انباری ثبت نکرده است.')).toBeNull();
      expect(screen.queryByRole('link', { name: nextWarehouses })).toBeNull();
      expect(screen.getByRole('cell', { name: productId })).toBeInTheDocument();
      const back = target(previousWarehouses, third);
      await visit(target(firstWarehouses, first));
      expect(screen.getByRole('link', { name: WAREHOUSE.name })).toHaveAttribute(
        'aria-current',
        'page',
      );
      await visit(back);
      await visit(target(previousWarehouses, second));
      await visit(
        target(other.name, {
          ...shared,
          wcursor: second.wcursor,
          warehouse: other.id,
          productId,
        }),
      );
      expect(screen.getByRole('link', { name: other.name })).toHaveAttribute(
        'aria-current',
        'page',
      );
      expect(reads('/v1/stock').at(-1)?.get('warehouseId')).toBe(other.id);
      expect(reads('/v1/stock').at(-1)?.get('productId')).toBe(productId);
      expect(reads('/v1/warehouses').map((params) => params.get('cursor'))).toEqual([
        null,
        second.wcursor,
        third.wcursor,
        empty.wcursor,
        null,
        third.wcursor,
        second.wcursor,
        second.wcursor,
      ]);
    });

    it('rejects repeated or malformed discovery cursors without losing independent stock positions', async () => {
      const { wcursor, ...first } = terminal;
      const current = { ...terminal, whistory: JSON.stringify(['warehouses', 'w2']) };
      for (const loop of ['w2', wcursor, 'bad cursor']) {
        warehousePages.set(current.wcursor, warehouses([WAREHOUSE], loop).data);
        await visit(current);
        expect(screen.queryByRole('link', { name: nextWarehouses })).toBeNull();
        target(previousWarehouses, { ...terminal, wcursor: 'w2' });
        target(firstWarehouses, first);
      }

      for (const change of [
        { whistory: JSON.stringify(['warehouses', wcursor]) },
        { whistory: JSON.stringify(['warehouses', 'w2', 'w2']) },
        { whistory: JSON.stringify([WAREHOUSE_ID, 'w2']) },
        { whistory: [current.whistory, current.whistory] },
        { wcursor: [wcursor, 'w2'] },
      ]) {
        await visit({ ...current, ...change });
        expect(reads('/v1/warehouses').at(-1)?.has('cursor')).toBe(false);
        expect(reads('/v1/stock').at(-1)?.get('cursor')).toBe(terminal.cursor);
        expect(screen.queryByRole('link', { name: firstWarehouses })).toBeNull();
      }
    });

    it('binds even the bare first-page recovery link to the current organization', async () => {
      warehousePages.set('w2', warehouses([]).data);
      await visit({ ctx: context, wcursor: 'w2' });
      const first = target(firstWarehouses, { ctx: context });
      const beforeSwitch = gateway.mock.calls.length;
      jest.mocked(currentSession).mockResolvedValueOnce(operator('ORG_B'));
      await visit(first);
      expect(gateway).toHaveBeenCalledTimes(beforeSwitch);
    });

    it('walks back from an empty stock page through each visit, then starts another warehouse fresh', async () => {
      await visit(stockStart);
      expect(await screen.findByRole('form', { name: 'ثبت رسید کالا' })).toBeInTheDocument();
      expect(screen.getByRole('navigation', { name: 'صفحه‌های موجودی انبار' })).toHaveAttribute(
        'dir',
        'rtl',
      );
      expect(screen.queryByRole('link', { name: previousStock })).toBeNull();
      await visit(target(nextStock, secondStock));
      expect(screen.getByRole('cell', { name: productId })).toBeInTheDocument();
      await visit(target(nextStock, terminal));
      expect(screen.getByText('در این صفحه کالایی پیدا نشد')).toBeInTheDocument();
      expect(screen.queryByText('در این انبار هنوز کالایی ثبت نشده است.')).toBeNull();
      expect(screen.queryByText(INVENTORY_NO_STOCK_FOR_ADJUSTMENT)).toBeNull();
      expect(screen.queryByRole('link', { name: nextStock })).toBeNull();
      expect(screen.getByRole('link', { name: previousStock }).getAttribute('href')).toMatch(
        /#stock$/,
      );
      const change = screen.getByRole<HTMLAnchorElement>('link', { name: other.name });
      const selected = Object.fromEntries(new URL(change.href).searchParams);
      expect(selected).toEqual({ ...shared, warehouse: other.id });
      await visit(target(previousStock, secondStock));
      expect(screen.getByRole('cell', { name: productId })).toBeInTheDocument();
      await visit(target(previousStock, stockStart));
      expect(screen.getByRole('cell', { name: ITEM.productId })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: previousStock })).toBeNull();
      await visit(selected);
      const requests = reads('/v1/stock');
      expect(requests.map((p) => p.get('cursor'))).toEqual([
        null,
        stockCursor,
        terminal.cursor,
        stockCursor,
        null,
        null,
      ]);
      expect(requests.at(-1)?.get('warehouseId')).toBe(other.id);
    });

    it('drops the list position when selecting or clearing a product and rejects a switched tenant', async () => {
      const current = {
        context,
        warehouse: WAREHOUSE_ID,
        cursor: terminal.cursor,
        stockHistory: [stockCursor],
      };
      expect(inventoryHref(current, { productId })).toBe(
        withContext(context, `/inventory?warehouse=${WAREHOUSE_ID}&productId=${productId}`),
      );
      await visit({ ...terminal, productId });
      const filtered = reads('/v1/stock').at(-1);
      expect(filtered?.get('productId')).toBe(productId);
      expect(filtered?.has('cursor')).toBe(false);
      expect(screen.queryByRole('navigation', { name: 'صفحه‌های موجودی انبار' })).toBeNull();
      const clear = screen.getByRole<HTMLAnchorElement>('link', { name: 'حذف فیلتر محصول' });
      const unfiltered = Object.fromEntries(new URL(clear.href).searchParams);
      expect(unfiltered).toEqual(stockStart);
      await visit(unfiltered);
      expect(reads('/v1/stock').at(-1)?.has('cursor')).toBe(false);

      jest.mocked(currentSession).mockResolvedValueOnce(operator('ORG_B'));
      const beforeSwitch = gateway.mock.calls.length;
      await visit(terminal);
      expect(gateway).toHaveBeenCalledTimes(beforeSwitch);
      expect(screen.queryByRole('link', { name: previousStock })).toBeNull();
    });

    it('rejects malformed, foreign and repeated stock positions and hides a looping next link', async () => {
      for (const change of [
        { warehouse: other.id },
        { history: '[' },
        { history: [terminal.history, terminal.history] },
        { cursor: [terminal.cursor, terminal.cursor] },
        { cursor: stockCursor },
      ]) {
        await visit({ ...terminal, ...change });
        expect(reads('/v1/stock').at(-1)?.has('cursor')).toBe(false);
        expect(screen.queryByRole('link', { name: previousStock })).toBeNull();
      }
      await visit({
        ...stockStart,
        cursor: stockCursor,
        history: JSON.stringify([WAREHOUSE_ID, terminal.cursor]),
      });
      expect(screen.queryByRole('link', { name: nextStock })).toBeNull();
    });

    it('retries page three, walks back twice and resets only warehouse-specific positions', async () => {
      await visit(start);
      expect(screen.queryByRole('link', { name: newer })).toBeNull();
      const second = target(older);
      await visit(second);
      expect(screen.getByRole('cell', { name: 'REF_SECOND' })).toBeInTheDocument();
      const third = target(older);
      await visit(third);
      expect(screen.getByRole('alert')).toHaveTextContent('movement-read');
      expect(screen.queryByText('REF_SECOND')).toBeNull();
      expect(target(retry)).toEqual(third);
      expect(target(newer)).toEqual(second);
      await visit(target(retry));
      expect(screen.getByRole('cell', { name: 'REF_THIRD' })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: older })).toBeNull();
      const change = screen.getByRole<HTMLAnchorElement>('link', { name: other.name });
      const selected = Object.fromEntries(new URL(change.href).searchParams);
      expect(selected).toStrictEqual({ ...shared, warehouse: other.id });
      expect(target(newer)).toEqual(second);
      await visit(target(newer));
      expect(screen.getByRole('cell', { name: 'REF_SECOND' })).toBeInTheDocument();
      expect(target(newer)).toEqual(start);
      await visit(target(newer));
      expect(screen.getByRole('cell', { name: 'REF_FIRST' })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: newer })).toBeNull();
      expect(reads('/v1/stock/movements').map((p) => p.get('cursor'))).toEqual([
        null,
        movementCursor,
        secondCursor,
        secondCursor,
        movementCursor,
        null,
      ]);
      const stockReads = reads('/v1/stock');
      expect(stockReads).toHaveLength(6);
      for (const params of stockReads) {
        expect(params.get('cursor')).toBe(start.cursor);
        expect(params.get('warehouseId')).toBe(WAREHOUSE_ID);
      }
      await visit(selected);
      expect(screen.queryByRole('link', { name: newer })).toBeNull();
      const last = reads('/v1/stock/movements').at(-1);
      expect(last?.get('warehouseId')).toBe(other.id);
      expect(last?.has('cursor')).toBe(false);
      jest.mocked(currentSession).mockResolvedValueOnce(operator('ORG_B'));
      const beforeSwitch = gateway.mock.calls.length;
      await visit(third);
      expect(gateway).toHaveBeenCalledTimes(beforeSwitch);
      expect(screen.queryByRole('link', { name: newer })).toBeNull();
    });

    it('restarts on a foreign warehouse, malformed history or a repeated cursor', async () => {
      await visit({ ...start, mcursor: movementCursor });
      const third = target(older);
      const changes: Record<string, string | string[]>[] = [
        { warehouse: other.id },
        { mhistory: '[' },
        { mhistory: [third.mhistory!, third.mhistory!] },
        { mcursor: movementCursor },
      ];
      for (const change of changes) {
        await visit({ ...third, ...change });
        expect(reads('/v1/stock/movements').at(-1)?.has('cursor')).toBe(false);
        expect(screen.queryByRole('link', { name: newer })).toBeNull();
      }
    });

    it('keeps only recent opaque cursors within the history limits', () => {
      const previous = Array.from({ length: 17 }, (_, i) => `opaque+/${i}=`);
      for (const history of [previous, ['a'.repeat(512), 'b'.repeat(512)]]) {
        const url = inventoryHref(
          { ...later, productId: undefined, cursor: stockCursor },
          {
            warehouseCursor: shared.wcursor,
            warehouseHistory: history,
            stockHistory: history,
            movementHistory: history,
          },
        );
        const params = new URL(url, 'http://portal.test').searchParams;
        expect(
          warehousePosition('warehouses', params.get('wcursor'), params.get('whistory')),
        ).toEqual({ cursor: shared.wcursor, history: history.slice(1) });
        expect(
          warehousePosition(WAREHOUSE_ID, params.get('mcursor'), params.get('mhistory')),
        ).toEqual({
          cursor: movementCursor,
          history: history.slice(1),
        });
        expect(
          warehousePosition(WAREHOUSE_ID, params.get('cursor'), params.get('history')),
        ).toEqual({
          cursor: stockCursor,
          history: history.slice(1),
        });
      }
    });

    it('retains the product filter on an empty page and hides a looping next link', () => {
      const third = { ...query, movementCursor: secondCursor, movementHistory: [movementCursor] };
      const empty = { items: [], hasMore: false, nextCursor: null };
      const { rerender } = render(view({ kind: 'OK', data: empty }, third));
      expect(screen.getByText('در این صفحه حرکتی پیدا نشد')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: newer })).toHaveAttribute(
        'href',
        `${withContext(context, href)}#movements`,
      );
      rerender(view(ledger('REF_THIRD', movementCursor), third));
      expect(screen.queryByRole('link', { name: older })).toBeNull();
    });
  });

  it.each([UNAVAILABLE, MALFORMED])(
    'recovers the same older page after $kind without repeating a command',
    async (failure) => {
      const { rerender } = render(view(ledger('REF_NEW', movementCursor), query));
      expect(screen.getByRole('link', { name: older })).toHaveAttribute(
        'href',
        withContext(context, href),
      );
      rerender(view(failure));
      expect(await screen.findByRole('form', { name: 'ثبت رسید کالا' })).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(failure.correlationId);
      expect(screen.queryByText('REF_NEW')).toBeNull();
      expect(screen.queryByRole('link', { name: older })).toBeNull();
      followReadLink(retry, href, context);

      rerender(view(ledger('REF_OLDER')));
      expect(screen.getByRole('cell', { name: 'REF_OLDER' })).toBeInTheDocument();
      expect(screen.queryByRole('link', { name: retry })).toBeNull();
      expect(screen.queryByText(failure.correlationId)).toBeNull();
      expect(submitInventoryCommand).not.toHaveBeenCalled();
    },
  );

  it('rejects the retry selection and cursor after switching organizations', async () => {
    render(view(UNAVAILABLE));
    const link = screen.getByRole<HTMLAnchorElement>('link', { name: retry });
    const params = Object.fromEntries(new URL(link.href).searchParams);
    await expect(pageParamsWithContext(session, params)).resolves.toEqual({
      kind: 'valid',
      params: { warehouse: WAREHOUSE_ID, productId, mcursor: movementCursor },
    });
    await expect(pageParamsWithContext(operator('ORG_B'), params)).resolves.toEqual({
      kind: 'rejected',
      params: {},
    });
    expect(submitInventoryCommand).not.toHaveBeenCalled();
  });

  it.each([{ kind: 'FORBIDDEN' }, { kind: 'NOT_FOUND' }, { ...UNAVAILABLE, status: 401 }] as const)(
    'withdraws retry on $kind',
    (failure) => {
      const { rerender } = render(view(UNAVAILABLE));
      rerender(view(failure));
      expect(screen.queryByRole('link', { name: retry })).toBeNull();
      expect(screen.queryByRole('link', { name: older })).toBeNull();
      expect(screen.queryByRole('link', { name: newer })).toBeNull();
    },
  );
});

describe('shipments on the current page', () => {
  const props = {
    warehouses: warehouses([WAREHOUSE]),
    selection: null,
    query: { context: TEST_CONTEXT },
  };
  const shipment = (id: string, status: string) => ({
    id,
    status,
    organizationId: 'ORG_ORIGIN',
    consigneeOrganizationId: 'ORG_CONSIGNEE',
    originWarehouseId: WAREHOUSE_ID,
    createdAt: WAREHOUSE.createdAt,
    dispatchedAt: null,
    deliveredAt: null,
    orderReference: null,
    legs: [],
    version: 1,
  });
  const page = (items: ReturnType<typeof shipment>[], nextCursor: string | null = null) => ({
    kind: 'OK' as const,
    data: { items, nextCursor, hasMore: nextCursor !== null },
  });
  const statusCounts = () =>
    within(screen.getByRole('list', { name: 'وضعیت محموله‌های این صفحه' }))
      .getAllByRole('listitem')
      .map((item) => item.textContent);
  const retry = 'تلاش دوباره برای خواندن فهرست محموله‌ها';

  describe('shipment list history across detail visits', () => {
    const first = 'SHP_01J0000000000000000000000A';
    const second = 'SHP_01J0000000000000000000000B';
    const third = 'SHP_01J0000000000000000000000C';
    const longHistory = Array.from(
      { length: 17 },
      (_, i) => `SHP_${String(i + 1).padStart(26, '0')}`,
    );
    const next = 'محموله‌های بعدی';
    const previous = 'محموله‌های قبلی';
    const back = 'بازگشت به فهرست محموله‌ها';
    const viewer = operator('ORG_CONSIGNEE');
    const ctx = pageContext(viewer);
    const gateway = jest.mocked(callGateway);

    beforeEach(() => {
      jest.clearAllMocks();
      jest.mocked(currentSession).mockResolvedValue(viewer);
      gateway.mockImplementation(async ({ path }) => {
        const correlationId = 'test-read';
        const { pathname, searchParams } = new URL(path, 'http://gateway.test');
        if (pathname === '/v1/warehouses') return { data: page([]).data, correlationId };
        if (pathname === '/v1/shipments') {
          if (searchParams.get('side') === 'origin') return { data: page([]).data, correlationId };
          const cursor = searchParams.get('cursor');
          const id = cursor === first ? second : cursor === second ? third : first;
          return {
            data: page([shipment(id, 'DELIVERED')], id === third ? null : id).data,
            correlationId,
          };
        }
        const data = shipment(third, 'DELIVERED');
        if (path === `/v1/shipments/${third}`) return { data, correlationId };
        if (path === `/v1/shipments/${third}/tracking`) {
          return { data: { ...data, shipmentId: third, events: [] }, correlationId };
        }
        throw new Error('Unexpected read');
      });
    });

    afterEach(() => {
      expect(callGatewayWrite).not.toHaveBeenCalled();
      expect(submitInventoryCommand).not.toHaveBeenCalled();
    });

    function target(name: string): URL {
      const link = screen.getByRole<HTMLAnchorElement>('link', { name });
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      const url = new URL(link.href);
      expect(url.searchParams.get('ctx')).toBe(ctx);
      return url;
    }

    async function follow(name: string, id?: string): Promise<URL> {
      const url = target(name);
      expect(url.pathname).toBe(id ? `/inventory/shipments/${id}` : '/inventory');
      await visit(Object.fromEntries(url.searchParams), id);
      return url;
    }

    function listReads(): URLSearchParams[] {
      return gateway.mock.calls
        .map(([{ path }]) => new URL(path, 'http://gateway.test'))
        .filter(({ pathname }) => pathname === '/v1/shipments')
        .map(({ searchParams }) => searchParams);
    }

    it('returns to page three, walks back twice and starts the other side on page one', async () => {
      await visit({ side: 'consignee', ctx });
      expect(screen.queryByRole('link', { name: previous })).toBeNull();
      await follow(next);
      const pageThree = await follow(next);
      await follow(third, third);
      const returned = await follow(back);
      expect(returned.hash).toBe('#shipments');
      expect(returned.search).toBe(pageThree.search);
      expect(target(third).searchParams.get('side')).toBe('consignee');
      expect(screen.queryByRole('link', { name: next })).toBeNull();
      const changeSide = target('خروجی');
      expect(changeSide.searchParams.has('scursor')).toBe(false);
      await follow(previous);
      expect(target(second).searchParams.get('scursor')).toBe(first);
      await follow(previous);
      expect(target(first).searchParams.has('scursor')).toBe(false);
      expect(screen.getByRole('link', { name: 'ورودی' })).toHaveAttribute('aria-current', 'page');
      expect(screen.queryByRole('link', { name: previous })).toBeNull();
      const reads = listReads();
      expect(reads.map((params) => params.get('cursor'))).toEqual([
        null,
        first,
        second,
        second,
        first,
        null,
      ]);
      for (const params of reads) {
        expect(params.get('side')).toBe('consignee');
        expect([...params.keys()].every((key) => ['limit', 'side', 'cursor'].includes(key))).toBe(
          true,
        );
      }
      await visit(Object.fromEntries(changeSide.searchParams));
      expect(screen.getByRole('link', { name: 'خروجی' })).toHaveAttribute('aria-current', 'page');
      expect(screen.queryByRole('link', { name: previous })).toBeNull();
      expect(listReads().at(-1)?.has('cursor')).toBe(false);
      for (const [{ credential, method }] of gateway.mock.calls) {
        expect(method ?? 'GET').toBe('GET');
        expect(credentialHeaders(credential)).toEqual({
          authorization: `Bearer ${viewer.accessToken}`,
          'x-organization-id': viewer.organizationId,
        });
      }
    });

    it.each([
      { scursor: [first, second] },
      { scursor: `consignee.${first}.${first}` },
      { scursor: `consignee.${first}.${second}&side=origin` },
      { scursor: `origin.${first}.${second}` },
      { scursor: `consignee.${longHistory.join('.')}` },
    ])('discards malformed history #%# without broadening the filter', async ({ scursor }) => {
      await visit({ side: 'consignee', ctx, scursor });
      expect(listReads().map((p) => [p.get('side'), p.get('cursor')])).toEqual([
        ['consignee', null],
      ]);
      expect(screen.queryByRole('link', { name: previous })).toBeNull();
      expect(target(first).searchParams.has('scursor')).toBe(false);
      expect(target(next).searchParams.get('scursor')).toBe(first);
      await visit({ side: 'consignee', ctx, from: 'inventory', scursor }, third);
      expect(screen.queryByRole('link', { name: back })).toBeNull();
      expect(screen.getByRole('link', { name: 'بازگشت به انبار' })).toHaveAttribute(
        'href',
        '/inventory',
      );
    });

    it('keeps the most recent 16 positions when paging beyond the URL history limit', () => {
      const shipmentCursor = `all.${longHistory.slice(0, -1).join('.')}`;
      render(
        <InventoryScreen
          {...props}
          query={{ context: ctx, shipmentCursor }}
          shipments={page([], longHistory.at(-1))}
        />,
      );
      expect(target(next).searchParams.get('scursor')).toBe(
        `all.${longHistory.slice(1).join('.')}`,
      );
      expect(target(previous).searchParams.get('scursor')).toBe(
        `all.${longHistory.slice(0, -2).join('.')}`,
      );
    });

    it('rejects a previous-page link after an organization switch before any reads', async () => {
      await visit({ side: 'consignee', ctx, scursor: `consignee.${first}.${second}` });
      jest.mocked(currentSession).mockResolvedValue(operator('ORG_OTHER'));
      gateway.mockClear();
      await follow(previous);
      expect(gateway).not.toHaveBeenCalled();
      expect(screen.queryByRole('link', { name: second })).toBeNull();
    });

    it('keeps context when leaving an empty unfiltered page and suppresses a looping cursor', () => {
      render(
        <InventoryScreen
          {...props}
          query={{ context: ctx, shipmentCursor: first }}
          shipments={page([], first)}
        />,
      );
      expect(screen.getByText('صفحهٔ خالی')).toBeVisible();
      expect(screen.getByRole('link', { name: previous })).toHaveAttribute(
        'title',
        'بازگشت به نخستین صفحهٔ محموله‌ها',
      );
      expect(target(previous).search).toBe(`?ctx=${ctx}`);
      expect(screen.queryByRole('link', { name: next })).toBeNull();
    });
  });

  it.each([UNAVAILABLE, MALFORMED])(
    'reopens the same outbound page after $kind without submitting a command',
    (failure) => {
      const productId = 'PRD_01HZZZZZZZZZZZZZZZZZZZZZZZ';
      const shipmentCursor = 'SHP_01HZZZZZZZZZZZZZZZZZZZZZZZ';
      const query = {
        ...props.query,
        warehouse: WAREHOUSE_ID,
        productId,
        warehouseCursor: 'WHS_PREVIOUS',
        movementCursor: 'MOV_PREVIOUS',
        shipmentSide: 'origin' as const,
      };
      const view = {
        ...props,
        query,
        selection: selection(OK_WAREHOUSE, stock([{ ...ITEM, productId }])),
        shipmentSides: ['origin', 'consignee'] as const,
      };
      const { rerender } = render(
        <InventoryScreen
          {...view}
          shipments={page([shipment('SHP_1', 'DISPATCHED')], shipmentCursor)}
        />,
      );
      const href = `/inventory?warehouse=${WAREHOUSE_ID}&productId=${productId}&wcursor=WHS_PREVIOUS&mcursor=MOV_PREVIOUS&side=origin&scursor=${shipmentCursor}`;
      expect(screen.getByRole('link', { name: 'محموله‌های بعدی' })).toHaveAttribute(
        'href',
        withContext(TEST_CONTEXT, href),
      );

      const later = { ...view, query: { ...query, shipmentCursor } };
      rerender(<InventoryScreen {...later} shipments={failure} />);
      expect(screen.getByRole('alert')).toHaveTextContent(failure.correlationId);
      expect(screen.getByRole('link', { name: 'خروجی' })).toHaveAttribute('aria-current', 'page');
      expect(screen.queryByRole('link', { name: 'SHP_1' })).toBeNull();
      expect(screen.queryByText(/شمار محموله‌های این صفحه/)).toBeNull();
      expect(screen.queryByRole('link', { name: 'محموله‌های بعدی' })).toBeNull();
      followReadLink(retry, href, TEST_CONTEXT);

      rerender(<InventoryScreen {...later} shipments={page([shipment('SHP_2', 'DELIVERED')])} />);
      expect(screen.getByRole('link', { name: 'SHP_2' })).toBeInTheDocument();
      expect(statusCounts()).toEqual(['تحویل‌شده: ۱']);
      expect(screen.queryByRole('link', { name: retry })).toBeNull();
      expect(screen.queryByText(failure.correlationId)).toBeNull();
    },
  );

  it('counts mixed rows by the same status labels shown on their badges', () => {
    render(
      <InventoryScreen
        {...props}
        shipments={page([
          shipment('SHP_1', 'CREATED'),
          shipment('SHP_2', 'DISPATCHED'),
          shipment('SHP_3', 'DELIVERED'),
          shipment('SHP_4', 'DISPATCHED'),
          shipment('SHP_5', 'FUTURE_STATUS'),
        ])}
      />,
    );

    expect(screen.getByText('شمار محموله‌های این صفحه: ۵')).toBeInTheDocument();
    expect(statusCounts()).toEqual([
      'ایجادشده، هنوز ارسال نشده: ۱',
      'ارسال‌شده، در راه: ۲',
      'تحویل‌شده: ۱',
      'FUTURE_STATUS: ۱',
    ]);
  });

  it('replaces counts when the next shipment cursor supplies different rows', () => {
    const { rerender } = render(
      <InventoryScreen
        {...props}
        shipments={page([shipment('SHP_1', 'DISPATCHED')], 'SHP_NEXT')}
      />,
    );

    const next = screen.getByRole('link', { name: 'محموله‌های بعدی' });
    expect(next).toHaveAttribute('href', withContext(TEST_CONTEXT, '/inventory?scursor=SHP_NEXT'));
    expect(statusCounts()).toEqual(['ارسال‌شده، در راه: ۱']);

    rerender(
      <InventoryScreen
        {...props}
        query={{ ...props.query, shipmentCursor: 'SHP_NEXT' }}
        shipments={page([shipment('SHP_2', 'CREATED'), shipment('SHP_3', 'CREATED')])}
      />,
    );

    expect(screen.getByText('شمار محموله‌های این صفحه: ۲')).toBeInTheDocument();
    expect(statusCounts()).toEqual(['ایجادشده، هنوز ارسال نشده: ۲']);
    expect(screen.queryByRole('link', { name: 'SHP_1' })).toBeNull();
  });

  it('shows zero on an empty page without inventing statuses', () => {
    render(<InventoryScreen {...props} shipments={page([])} />);

    expect(screen.getByText('شمار محموله‌های این صفحه: ۰')).toBeInTheDocument();
    expect(screen.getByText('محموله‌ای نیست')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'وضعیت محموله‌های این صفحه' })).toBeNull();
  });

  it('removes shipment rows, counts and navigation when access is denied on retry', () => {
    const { rerender } = render(
      <InventoryScreen {...props} shipments={page([shipment('SHP_1', 'CREATED')], 'SHP_NEXT')} />,
    );
    expect(screen.getByRole('link', { name: 'SHP_1' })).toBeInTheDocument();
    rerender(<InventoryScreen {...props} shipments={UNAVAILABLE} />);
    followReadLink(retry, '/inventory', TEST_CONTEXT);
    rerender(<InventoryScreen {...props} shipments={{ kind: 'FORBIDDEN' }} />);

    expect(screen.getByText('محموله‌های این سازمان در اختیار شما نیست.')).toBeInTheDocument();
    expect(screen.queryByText('SHP_1')).toBeNull();
    expect(screen.queryByText(/شمار محموله‌های این صفحه/)).toBeNull();
    expect(screen.queryByRole('list', { name: 'وضعیت محموله‌های این صفحه' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'محموله‌های بعدی' })).toBeNull();
    expect(screen.queryByRole('link', { name: retry })).toBeNull();
  });
});

describe('quantities', () => {
  it('groups whole numbers as Persian digits and refuses anything else', () => {
    expect(formatQuantity(0)).toBe('۰');
    expect(formatQuantity(1234567)).toBe('۱٬۲۳۴٬۵۶۷');
    expect(formatQuantity(1234567)).not.toMatch(/[0-9]/);
    for (const bad of [1.5, -1, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => formatQuantity(bad)).toThrow(RangeError);
    }
  });

  it('forwards only an id shaped like a warehouse’s', () => {
    expect(isWarehouseId(WAREHOUSE_ID)).toBe(true);
    for (const bad of [
      undefined,
      '',
      'WHS_1',
      'SKI_01HZZZZZZZZZZZZZZZZZZZZZZZ',
      `${WAREHOUSE_ID}x`,
    ]) {
      expect(isWarehouseId(bad)).toBe(false);
    }
  });
});

describe('the warehouse list', () => {
  it('carries a pick through warehouse paging and distinguishes a missing balance from an empty warehouse', () => {
    const productId = 'PRD_01HZZZZZZZZZZZZZZZZZZZZZZZ';
    const query = { context: TEST_CONTEXT, productId };
    const { rerender } = render(
      <InventoryScreen warehouses={warehouses([WAREHOUSE], 'w2')} selection={null} query={query} />,
    );
    expect(screen.getByText(productId)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'انبارهای بعدی' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, `/inventory?productId=${productId}&wcursor=w2`),
    );
    expect(screen.getByRole('link', { name: WAREHOUSE.name })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, `/inventory?warehouse=${WAREHOUSE_ID}&productId=${productId}`),
    );
    rerender(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={selection(OK_WAREHOUSE, stock([]))}
        query={{ ...query, warehouse: WAREHOUSE_ID }}
      />,
    );
    expect(screen.getByText('موجودی این محصول ثبت نشده است')).toBeInTheDocument();
    expect(screen.queryByText('در این انبار هنوز کالایی ثبت نشده است.')).toBeNull();
    expect(screen.getByRole('link', { name: 'حذف فیلتر محصول' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, `/inventory?warehouse=${WAREHOUSE_ID}`),
    );
  });

  it('shows each warehouse with a link that chooses it, and its Jalali creation date', () => {
    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={null}
        query={{ context: TEST_CONTEXT }}
      />,
    );

    expect(screen.getByRole('link', { name: 'انبار مرکزی' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, `/inventory?warehouse=${WAREHOUSE_ID}`),
    );
    expect(screen.getByText(/۱۴۰۵/)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('pages the warehouses without losing the chosen one', () => {
    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE], 'w2')}
        selection={null}
        query={{ context: TEST_CONTEXT, warehouse: WAREHOUSE_ID, cursor: 's3' }}
      />,
    );
    expect(screen.getByRole('link', { name: 'انبارهای بعدی' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, `/inventory?warehouse=${WAREHOUSE_ID}&wcursor=w2&cursor=s3`),
    );
  });

  it('says so when there are none', () => {
    render(
      <InventoryScreen
        warehouses={warehouses([])}
        selection={null}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    expect(screen.getByText('این سازمان هنوز انباری ثبت نکرده است.')).toBeInTheDocument();
  });

  it('renders a refusal as no access', () => {
    render(
      <InventoryScreen
        warehouses={{ kind: 'FORBIDDEN' }}
        selection={null}
        query={{ context: TEST_CONTEXT }}
      />,
    );
    expect(screen.getByText('انبارهای این سازمان در اختیار شما نیست.')).toBeInTheDocument();
  });

  it.each([UNAVAILABLE, MALFORMED])(
    'renders a degraded read ($kind) with the correlation id and fixed text',
    (result) => {
      render(
        <InventoryScreen warehouses={result} selection={null} query={{ context: TEST_CONTEXT }} />,
      );
      expect(screen.getByText(/فهرست انبارها خوانده نشد/)).toBeInTheDocument();
      expect(screen.getByText(/corr-1/)).toBeInTheDocument();
    },
  );

  it('builds links from the query alone', () => {
    expect(inventoryHref({ context: TEST_CONTEXT }, {})).toBe('/inventory');
    expect(
      inventoryHref(
        { context: TEST_CONTEXT, warehouse: 'WHS_A', cursor: 'c' },
        { shipmentCursor: 's' },
      ),
    ).toBe(`/inventory?warehouse=WHS_A&cursor=c&scursor=s&ctx=${TEST_CONTEXT}`);
    // Leaving the warehouse leaves its stock cursor too (below).
    expect(
      inventoryHref(
        { context: TEST_CONTEXT, warehouse: WAREHOUSE_ID, cursor: 'c' },
        { warehouse: undefined },
      ),
    ).toBe('/inventory');
  });

  it("never carries one warehouse's stock or ledger cursor to another", () => {
    const query = {
      context: TEST_CONTEXT,
      warehouse: 'WHS_OLD',
      cursor: 'SKI_OLD',
      movementCursor: 'SMV_OLD_PAGE',
    };
    expect(inventoryHref(query, { warehouse: 'WHS_NEW' })).toBe(
      `/inventory?warehouse=WHS_NEW&ctx=${TEST_CONTEXT}`,
    );
    expect(inventoryHref(query, { warehouse: undefined })).toBe('/inventory');
    // Staying on the warehouse keeps its place.
    expect(inventoryHref(query, { warehouse: 'WHS_OLD', shipmentCursor: 's' })).toBe(
      `/inventory?warehouse=WHS_OLD&cursor=SKI_OLD&mcursor=SMV_OLD_PAGE&scursor=s&ctx=${TEST_CONTEXT}`,
    );
  });

  it('the warehouse links of the list drop the ledger cursor', () => {
    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={null}
        query={{
          context: TEST_CONTEXT,
          warehouse: 'WHS_OLD',
          movementCursor: 'SMV_OLD_PAGE',
          cursor: 'c',
        }}
      />,
    );
    const link = screen.getByRole('link', { name: WAREHOUSE.name });
    expect(link.getAttribute('href')).toBe(
      `/inventory?warehouse=${WAREHOUSE.id}&ctx=${TEST_CONTEXT}`,
    );
  });
});

describe('seller offers from warehouse stock', () => {
  const seller: WebSession = {
    subject: 'USR_1',
    username: 'seller',
    organizationId: 'ORG_A',
    accessToken: actingAccessToken('ORG_A', ['SUPPLIER']),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: 1_900_000_000,
  };
  const context = pageContext(seller);
  const props = {
    warehouses: warehouses([WAREHOUSE]),
    selection: selection(
      OK_WAREHOUSE,
      stock([
        ITEM,
        { ...ITEM, id: 'SKI_2', productId: 'PRD_2' },
        { ...ITEM, id: 'SKI_3', productId: 'legacy&status=DRAFT' },
      ]),
    ),
    query: { context, warehouse: WAREHOUSE_ID, cursor: 'SKI_PREVIOUS' },
  };

  const productId = 'PRD_01HZZZZZZZZZZZZZZZZZZZZZZZ';
  const filtered = {
    ...props,
    selection: selection(OK_WAREHOUSE, stock([])),
    query: {
      ...props.query,
      productId,
      movementCursor: 'MOV_PREVIOUS',
      warehouseCursor: 'WHS_PREVIOUS',
      shipmentSide: 'origin' as const,
      shipmentCursor: 'SHP_PREVIOUS',
    },
  };

  const retry = 'تلاش دوباره برای خواندن موجودی';
  const changeWarehouse = 'انتخاب انبار دیگر';
  const firstPage = { context, productId, shipmentSide: 'origin' as const };
  const retryHref = `/inventory?warehouse=${WAREHOUSE_ID}&productId=${productId}&side=origin`;
  const changeHref = `/inventory?productId=${productId}&side=origin`;

  function stockFocusFor(reader: WebSession): string {
    if (!reader.organizationId) throw new Error('Expected a pinned seller');
    const stockFocus = mintStockFocus(
      reader,
      {
        version: 1,
        revision: '2026-10-20T12:00:00.000Z',
        id: 'OFR_PRIVATE_A',
        productId,
        supplierOrganizationId: reader.organizationId,
        unitPriceMinor: '9007199254740993',
        currency: 'IRR',
        availableQuantity: 0,
        minimumQuantity: 3,
        leadTimeDays: 2,
        status: 'PUBLISHED',
      },
      { status: 'LOW_STOCK', offerQ: 'قطعهٔ ویژه', productId },
    );
    if (!stockFocus) throw new Error('Expected a signed stock selection');
    return stockFocus;
  }

  describe('supplier performance from stock', () => {
    const organizationId = 'ORG-SELLER';
    const other = 'ORG-OTHER';
    const owner: WebSession = {
      ...seller,
      organizationId,
      accessToken: actingAccessToken(other, [], {
        org_ids: [organizationId, other],
        org_roles: [
          `${organizationId}:SUPPLIER`,
          `${organizationId}:OPERATOR`,
          `${other}:SUPPLIER`,
        ],
      }),
    };
    const supplier = {
      id: 'SUP_1',
      organizationId,
      displayName: 'تأمین‌کنندهٔ نمونه',
      status: 'ACTIVE',
      capabilities: [],
      qualifiedFor: [],
      registeredAt: '2026-08-01T08:00:00.000Z',
    };
    const directory = { items: [supplier], hasMore: false, nextCursor: null };
    const selected = { ...props, query: { ...props.query, context: pageContext(owner) } };
    const label = /مشاهدهٔ عملکرد تأمین‌کننده/;
    const gateway = jest.mocked(callGateway);
    const lookup = `/v1/suppliers?limit=2&organizationId=${organizationId}`;

    beforeEach(() => {
      jest.clearAllMocks();
      gateway.mockReset();
    });

    afterEach(() => {
      expect(submitInventoryCommand).not.toHaveBeenCalled();
      expect(callGatewayWrite).not.toHaveBeenCalled();
    });

    function expectScopedReads(viewer: WebSession): void {
      for (const [{ credential, method }] of gateway.mock.calls) {
        expect(method ?? 'GET').toBe('GET');
        expect(credentialHeaders(credential)).toEqual({
          authorization: `Bearer ${viewer.accessToken}`,
          'x-organization-id': organizationId,
        });
      }
    }

    const balance = { ...ITEM, productId };
    const returnLabel = 'بازگشت به موجودی محصول';
    const unavailable = { status: 'UNAVAILABLE', reason: 'NO_ACTIVE_FORMULA' };
    const measured = {
      status: 'MEASURED',
      score: '92.40',
      formulaVersion: 2,
      windowStart: '2026-01-01T00:00:00.000Z',
      windowEnd: '2026-02-01T00:00:00.000Z',
      calculatedAt: '2026-02-01T00:00:00.000Z',
      eligibleSampleCount: 12,
      coverageBp: 10000,
      components: [
        {
          component: 'ON_TIME',
          configuredWeightBp: 10000,
          effectiveWeightBp: 10000,
          componentScoreCentis: 9240,
          sampleCount: 12,
        },
      ],
    };

    async function openStanding(stockFocus?: string): Promise<URL> {
      gateway.mockResolvedValueOnce({ data: directory, correlationId: 'directory' });
      render(
        await inventoryView(
          {
            ...filtered,
            selection: selection(OK_WAREHOUSE, stock([balance])),
            query: { ...filtered.query, context: pageContext(owner), stockFocus },
          },
          owner,
        ),
      );
      const link = screen.getByRole<HTMLAnchorElement>('link', { name: label });
      const target = new URL(link.href);
      expect(target.pathname).toBe('/suppliers/SUP_1');
      expect(target.hash).toBe('#supplier-performance');
      expect([...target.searchParams.keys()].sort()).toEqual(['ctx', 'fromStock']);
      expect(target.searchParams.get('ctx')).toBe(pageContext(owner));
      const body = target.searchParams.get('fromStock')?.split('.')[0] ?? '';
      expect(JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))).toEqual({
        sealed: expect.any(String),
        exp: expect.any(Number),
      });
      expect(link).toHaveAttribute('target', '_blank');
      expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      clickReadLink(link);
      expect(screen.getByRole('row', { name: new RegExp(productId) })).toBeVisible();
      if (stockFocus) {
        expect(target.href).not.toContain(stockFocus);
        expect(screen.getByRole('link', { name: 'بازگشت به پیشنهاد انتخاب‌شده' })).toHaveAttribute(
          'href',
          `/marketplace/offers?stockFocus=${stockFocus}&ctx=${pageContext(owner)}`,
        );
      }
      expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([lookup]);
      return target;
    }

    async function followStanding(
      target: URL,
      active = owner,
      overrides: Record<string, string | string[]> = {},
    ): Promise<void> {
      cleanup();
      jest.mocked(currentSession).mockResolvedValueOnce(active);
      const page = await SupplierPage({
        params: Promise.resolve({ id: target.pathname.split('/').at(-1) ?? '' }),
        searchParams: Promise.resolve({ ...Object.fromEntries(target.searchParams), ...overrides }),
      });
      render(<>{page.props.children}</>);
    }

    function mockStanding(
      performance: Record<string, unknown> | Error = unavailable,
      record = supplier,
    ): void {
      gateway.mockResolvedValueOnce({
        data: { ...record, qualifications: [], suspensions: [] },
        correlationId: 'record',
      });
      if (performance instanceof Error) gateway.mockRejectedValueOnce(performance);
      else
        gateway.mockResolvedValueOnce({
          data: { supplierId: record.id, organizationId: record.organizationId, ...performance },
          correlationId: 'performance',
        });
    }

    async function returnToBalance(target: URL): Promise<void> {
      cleanup();
      const warehouse = { ...WAREHOUSE, organizationId };
      const empty = { items: [], hasMore: false, nextCursor: null };
      const responses = new Map<string, unknown>([
        ['/v1/warehouses', { ...empty, items: [warehouse] }],
        [`/v1/warehouses/${WAREHOUSE_ID}`, warehouse],
        ['/v1/stock', { ...empty, items: [{ ...balance, organizationId }] }],
        ['/v1/stock/movements', empty],
        ['/v1/shipments', empty],
        ['/v1/suppliers', directory],
      ]);
      gateway.mockImplementation(async ({ path }) => {
        const { pathname } = new URL(path, 'http://gateway.test');
        return { data: responses.get(pathname), correlationId: 'return' };
      });
      jest.mocked(currentSession).mockResolvedValueOnce(owner);
      const page = await InventoryPage({
        searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
      });
      const { children } = page.props as {
        children: [
          React.ReactNode,
          React.ReactElement<{ children: React.ReactElement<InventoryScreenProps> }>,
        ];
      };
      const inventory = children[1].props.children;
      expect(inventory.type).toBe(InventoryScreen);
      render(await inventoryView(inventory.props, owner));
      const row = screen.getByRole('row', { name: new RegExp(productId) });
      expect(document.querySelector(target.hash)).toBe(row);
      expect(row).toHaveAttribute('tabindex', '-1');
      const read = gateway.mock.calls.find(([{ path }]) => path.startsWith('/v1/stock?'));
      expect(read?.[0].path).toContain(`warehouseId=${WAREHOUSE_ID}&productId=${productId}`);
    }

    it.each([measured, unavailable])(
      'returns from $status performance to the filtered balance and its original offer',
      async (performance) => {
        const stockFocus = stockFocusFor(owner);
        const target = await openStanding(stockFocus);
        mockStanding(performance);
        await followStanding(target);
        const panel = screen.getByRole('region', { name: 'عملکرد تأمین‌کننده' });
        expect(panel.querySelector(target.hash)).toHaveTextContent('عملکرد تأمین‌کننده');
        if (performance.status === 'MEASURED') expect(panel).toHaveTextContent('۹۲٫۴۰');
        else {
          expect(panel).toHaveTextContent('هنوز فرمول امتیازدهی فعال نشده است.');
          expect(panel).not.toHaveTextContent(/[۰-۹0-9]/);
        }
        expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([
          lookup,
          '/v1/suppliers/SUP_1',
          '/v1/suppliers/SUP_1/performance',
        ]);
        const back = screen.getByRole<HTMLAnchorElement>('link', { name: returnLabel });
        expect(back).toHaveAttribute(
          'href',
          `/inventory?warehouse=${WAREHOUSE_ID}&productId=${productId}&stockFocus=${stockFocus}&ctx=${pageContext(owner)}#stock-row-${ITEM.id}`,
        );
        clickReadLink(back);
        await returnToBalance(new URL(back.href));
        expect(screen.getByRole('link', { name: 'بازگشت به پیشنهاد انتخاب‌شده' })).toHaveAttribute(
          'href',
          `/marketplace/offers?stockFocus=${stockFocus}&ctx=${pageContext(owner)}`,
        );
        expectScopedReads(owner);
      },
    );

    it('retains the verified balance across a temporary performance outage', async () => {
      const target = await openStanding();
      mockStanding(new GatewayRequestError(503, 'unavailable'));
      await followStanding(target);
      const retry = screen.getByRole<HTMLAnchorElement>('link', {
        name: 'تلاش دوباره برای دریافت عملکرد',
      });
      const next = new URL(retry.href);
      expect(next.search).toBe(target.search);
      clickReadLink(retry);
      mockStanding();
      await followStanding(next);
      expect(screen.getByRole('link', { name: returnLabel })).toHaveAttribute(
        'href',
        `/inventory?warehouse=${WAREHOUSE_ID}&productId=${productId}&ctx=${pageContext(owner)}#stock-row-${ITEM.id}`,
      );
      expectScopedReads(owner);
    });

    it('does not carry a stock origin across organization, login or role changes', async () => {
      const target = await openStanding(stockFocusFor(owner));
      await followStanding(target, { ...owner, organizationId: other });
      expect(document.body.innerHTML).not.toMatch(
        /supplier-performance|SUP_1|تأمین‌کنندهٔ نمونه|fromStock|stock-row-/,
      );
      expect(gateway).toHaveBeenCalledTimes(1);
      for (const active of [
        { ...owner, csrfToken: 'different-test-login' },
        { ...owner, accessToken: actingAccessToken(organizationId, ['SUPPLIER']) },
      ]) {
        mockStanding();
        await followStanding(target, active);
        expect(screen.queryByRole('link', { name: returnLabel })).toBeNull();
        expect(document.body.innerHTML).not.toContain('fromStock');
      }
    });

    it('rejects a different supplier in the same organization', async () => {
      const target = await openStanding();
      target.pathname = '/suppliers/SUP_2';
      mockStanding(unavailable, { ...supplier, id: 'SUP_2' });
      await followStanding(target);
      expect(screen.getByRole('region', { name: 'عملکرد تأمین‌کننده' })).toBeVisible();
      expect(screen.queryByRole('link', { name: returnLabel })).toBeNull();
      expectScopedReads(owner);
    });

    it.each([
      { ...unavailable, organizationId: other },
      { ...measured, supplierId: 'SUP_2' },
      new GatewayRequestError(403, 'denied'),
    ])('omits the stock link for unauthorized or mismatched performance %#', async (result) => {
      const target = await openStanding();
      mockStanding(result);
      await followStanding(target);
      expect(screen.queryByRole('link', { name: returnLabel })).toBeNull();
      expect(document.body.innerHTML).not.toMatch(/fromStock|stock-row-|۹۲٫۴۰/);
      expectScopedReads(owner);
    });

    it('drops invalid, repeated and mixed origins from the return and the retry', async () => {
      const target = await openStanding();
      const token = target.searchParams.get('fromStock') ?? '';
      const invalid: Record<string, string | string[]>[] = [
        { fromStock: token + 'x' },
        { fromStock: [token, token] },
        { fromOrder: token },
        { fromProduct: productId },
        { warehouse: WAREHOUSE_ID },
      ];
      for (const params of invalid) {
        mockStanding(new GatewayRequestError(503, 'unavailable'));
        await followStanding(target, owner, params);
        expect(screen.queryByRole('link', { name: returnLabel })).toBeNull();
        expect(document.body.innerHTML).not.toContain(token);
      }
      expectScopedReads(owner);
    });

    it.each(['/inventory', '/suppliers', '/marketplace/offers'])(
      'hides the return when %s has been disabled',
      async (disabled) => {
        const target = await openStanding(stockFocusFor(owner));
        await jest.mocked(provincePageEnabled).withImplementation(
          (path) => path !== disabled,
          async () => {
            mockStanding();
            await followStanding(target);
            expect(screen.queryByRole('link', { name: returnLabel })).toBeNull();
            expect(document.body.innerHTML).not.toContain('fromStock');
            expectScopedReads(owner);
          },
        );
      },
    );

    it.each([
      stock([]),
      stock([ITEM]),
      stock([{ ...balance, warehouseId: 'WHS_OTHER' }]),
      stock([{ ...balance, id: 'unsafe#fragment' }]),
      stock([balance], 'SKI_MORE'),
      stock([balance, { ...balance, id: 'SKI_2' }]),
    ])('does not bind an unconfirmed balance to the supplier link %#', async (items) => {
      gateway.mockResolvedValueOnce({ data: directory, correlationId: 'directory' });
      render(
        await inventoryView(
          {
            ...filtered,
            selection: selection(OK_WAREHOUSE, items),
            query: { ...filtered.query, context: pageContext(owner) },
          },
          owner,
        ),
      );
      expect(document.body.innerHTML).not.toContain('fromStock');
      expectScopedReads(owner);
    });

    it('does one scoped lookup and renders one action for multiple stock rows', async () => {
      gateway.mockResolvedValueOnce({ data: directory, correlationId: 'directory' });
      render(await inventoryView(selected, owner));
      expect(screen.getAllByRole('link', { name: label })).toHaveLength(1);
      expect(screen.getByRole('link', { name: label })).toHaveAttribute(
        'href',
        `/suppliers/SUP_1?ctx=${pageContext(owner)}#supplier-performance`,
      );
      expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([lookup]);
      expectScopedReads(owner);
    });

    it('never sends a seller with platform directory access to another organization', async () => {
      const viewer = {
        ...owner,
        accessToken: actingAccessToken(organizationId, ['SUPPLIER', 'OPERATOR', 'UNION_ADMIN']),
      };
      gateway.mockResolvedValueOnce({
        data: { ...directory, items: [{ ...supplier, organizationId: other }] },
        correlationId: 'directory',
      });
      render(
        await inventoryView(
          { ...selected, query: { ...selected.query, context: pageContext(viewer) } },
          viewer,
        ),
      );
      expect(screen.queryByRole('link', { name: label })).toBeNull();
      expect(document.body.innerHTML).not.toMatch(/supplier-performance|SUP_1|تأمین‌کنندهٔ نمونه/);
      expect(gateway.mock.calls.map(([request]) => request.path)).toEqual([lookup]);
      expectScopedReads(viewer);
    });

    it.each([
      ['empty', { items: [] }],
      ['ambiguous', { items: [supplier, { ...supplier, id: 'SUP_2' }] }],
      ['incomplete', { hasMore: true, nextCursor: 'SUP_2' }],
      ['contradictory cursor', { nextCursor: 'SUP_2' }],
      ['malformed', { hasMore: undefined }],
      ['blank name', { items: [{ ...supplier, displayName: '  ' }] }],
      ['foreign', { items: [{ ...supplier, organizationId: other }] }],
      ['mixed', { items: [supplier, { ...supplier, id: 'SUP_2', organizationId: other }] }],
      ['unsafe identifier', { items: [{ ...supplier, id: 'SUP_1/other' }] }],
      ['denied', new GatewayRequestError(403, 'denied')],
      ['interrupted', new Error('private upstream text')],
    ] as const)(
      'leaves stock usable without a link for a %s directory response',
      async (_, result) => {
        if (result instanceof Error) gateway.mockRejectedValueOnce(result);
        else
          gateway.mockResolvedValueOnce({
            data: { ...directory, ...result },
            correlationId: 'directory',
          });
        render(await inventoryView(selected, owner));
        expect(screen.getByRole('row', { name: /PRD_1/ })).toBeVisible();
        expect(screen.getByText('گزارش عملکرد تأمین‌کننده در دسترس نیست.')).toBeVisible();
        expect(screen.queryByRole('link', { name: label })).toBeNull();
        expect(document.body.innerHTML).not.toMatch(
          /supplier-performance|SUP_[12]|تأمین‌کنندهٔ نمونه|private upstream text/,
        );
        expect(gateway).toHaveBeenCalledTimes(1);
        expectScopedReads(owner);
      },
    );

    it.each([
      { roles: ['OPERATOR'] },
      { roles: ['SUPPLIER'] },
      { roles: ['SUPPLIER', 'OPERATOR', 'AUDITOR'] },
      { roles: ['UNION_ADMIN', 'OPERATOR'] },
    ])(
      'skips directory reads outside supplier or inventory authority $roles',
      async ({ roles }) => {
        const viewer = { ...owner, accessToken: actingAccessToken(organizationId, roles) };
        render(
          await inventoryView(
            { ...selected, query: { ...selected.query, context: pageContext(viewer) } },
            viewer,
          ),
        );
        expect(screen.queryByRole('link', { name: label })).toBeNull();
        expect(gateway).not.toHaveBeenCalled();
      },
    );

    it('skips directory reads for disabled supplier navigation, stale context or denied stock', async () => {
      await jest.mocked(provincePageEnabled).withImplementation(
        (path) => path !== '/suppliers',
        async () => {
          render(await inventoryView(selected, owner));
          expect(screen.queryByRole('link', { name: label })).toBeNull();
          cleanup();
        },
      );
      const { rerender } = render(await inventoryView(props, owner));
      rerender(
        await inventoryView(
          { ...selected, query: { ...selected.query, warehouse: 'WHS_OTHER' } },
          owner,
        ),
      );
      rerender(
        await inventoryView(
          { ...selected, selection: selection(OK_WAREHOUSE, { kind: 'FORBIDDEN' }) },
          owner,
        ),
      );
      expect(screen.queryByRole('link', { name: label })).toBeNull();
      expect(gateway).not.toHaveBeenCalled();
    });
  });

  it('keeps the signed seller selection opaque across warehouse navigation and selection', () => {
    const reader = { ...seller, accessToken: actingAccessToken('ORG_A', ['SUPPLIER', 'OPERATOR']) };
    const stockFocus = stockFocusFor(reader);
    const query = {
      context: pageContext(reader),
      productId,
      stockFocus,
      warehouseCursor: 'w3',
      warehouseHistory: ['w2'],
    };
    const choosing = { warehouses: warehouses([WAREHOUSE], 'w4'), selection: null, query };
    const { rerender } = render(inventoryView(choosing, reader));
    const links = [
      ['بازگشت به صفحهٔ اول انبارها', {}],
      ['انبارهای قبلی', { wcursor: 'w2' }],
      ['انبارهای بعدی', { wcursor: 'w4', whistory: JSON.stringify(['warehouses', 'w2', 'w3']) }],
      [
        WAREHOUSE.name,
        { warehouse: WAREHOUSE_ID, wcursor: 'w3', whistory: JSON.stringify(['warehouses', 'w2']) },
      ],
    ] as const;
    for (const [name, position] of links) {
      const link = screen.getByRole<HTMLAnchorElement>('link', { name });
      const params = new URL(link.href).searchParams;
      const expected = { ctx: query.context, productId, stockFocus, ...position };
      expect(Object.fromEntries(params)).toEqual(expected);
      expect([...params]).toHaveLength(Object.keys(expected).length);
      clickReadLink(link);
    }
    expect(
      screen.getByRole('link', { name: 'حذف فیلتر محصول' }).getAttribute('href'),
    ).not.toContain('stockFocus');
    const other = {
      ...reader,
      organizationId: 'ORG_B',
      accessToken: actingAccessToken('ORG_B', ['SUPPLIER', 'OPERATOR']),
    };
    rerender(
      inventoryView({ ...choosing, query: { ...query, context: pageContext(other) } }, other),
    );
    expect(screen.queryByRole('link', { name: WAREHOUSE.name })).toBeNull();
    expect(screen.queryByRole('link', { name: 'انبارهای قبلی' })).toBeNull();
  });

  it('retries the selected balance and removes its quantities when a later read fails', () => {
    const { rerender } = render(
      inventoryView({ ...filtered, selection: selection(OK_WAREHOUSE, UNAVAILABLE) }, seller),
    );
    expect(screen.queryByRole('link', { name: changeWarehouse })).toBeNull();
    followReadLink(retry, retryHref, context);

    const fresh = { ...filtered, query: { ...firstPage, warehouse: WAREHOUSE_ID } };
    rerender(
      inventoryView(
        { ...fresh, selection: selection(OK_WAREHOUSE, stock([{ ...ITEM, productId }])) },
        seller,
      ),
    );
    const table = within(screen.getByRole('table', { name: 'موجودی کالاها در انبار' }));
    expect(
      table
        .getAllByRole('cell')
        .slice(0, 4)
        .map((cell) => cell.textContent),
    ).toEqual([productId, '۱٬۲۳۴٬۵۶۷', '۳۴', '۱٬۲۳۴٬۵۳۳']);
    expect(screen.queryByRole('link', { name: retry })).toBeNull();
    expect(screen.queryByText(/corr-1/)).toBeNull();

    rerender(inventoryView({ ...fresh, selection: selection(OK_WAREHOUSE, MALFORMED) }, seller));
    expect(screen.getByRole('alert')).toHaveTextContent('corr-1');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByText(/شمار ردیف‌های موجودی|۱٬۲۳۴٬۵۳۳/)).toBeNull();
    expect(screen.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
    followReadLink(retry, retryHref, context);
  });

  it('keeps the product through an empty retry and starts warehouse selection on page one', () => {
    const { rerender } = render(
      inventoryView({ ...filtered, selection: selection(OK_WAREHOUSE, UNAVAILABLE) }, seller),
    );
    followReadLink(retry, retryHref, context);
    rerender(
      inventoryView({ ...filtered, query: { ...firstPage, warehouse: WAREHOUSE_ID } }, seller),
    );
    expect(screen.getByText('موجودی این محصول ثبت نشده است')).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('link', { name: retry })).toBeNull();
    followReadLink(changeWarehouse, changeHref, context);

    const other = { ...WAREHOUSE, id: `WHS_${'A'.repeat(26)}`, name: 'انبار دوم' };
    rerender(
      inventoryView({ warehouses: warehouses([other]), query: firstPage, selection: null }, seller),
    );
    expect(screen.queryByText('موجودی این محصول ثبت نشده است')).toBeNull();
    expect(screen.getByRole('link', { name: other.name })).toHaveAttribute(
      'href',
      withContext(context, `/inventory?warehouse=${other.id}&productId=${productId}&side=origin`),
    );
    expect(submitInventoryCommand).not.toHaveBeenCalled();
  });

  it.each([{ kind: 'FORBIDDEN' }, { kind: 'NOT_FOUND' }] as const)(
    'does not offer stock recovery for $kind',
    (result) => {
      render(inventoryView({ ...filtered, selection: selection(OK_WAREHOUSE, result) }, seller));
      expect(screen.queryByRole('link', { name: retry })).toBeNull();
      expect(screen.queryByRole('link', { name: changeWarehouse })).toBeNull();
    },
  );

  it('lets a seller return from a missing balance without carrying inventory parameters', () => {
    render(inventoryView(filtered, seller));
    expect(screen.getByText('موجودی این محصول ثبت نشده است')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: changeWarehouse })).toHaveAttribute(
      'href',
      withContext(context, changeHref),
    );
    const link = screen.getByRole('link', { name: `مدیریت پیشنهادهای فروش برای ${productId}` });
    expect(link).toHaveAttribute(
      'href',
      `/marketplace/offers?productId=${productId}&ctx=${context}`,
    );
    expect(link).toHaveAttribute('data-prefetch', 'false');
  });

  it.each(['', 'PRD_1', `${productId}&ctx=other`])(
    'does not fall back to row links for an invalid inventory filter (case %#)',
    (invalid) => {
      const query = { ...props.query, productId: invalid };
      const { rerender } = render(inventoryView({ ...props, query }, seller));
      expect(screen.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
      rerender(inventoryView({ ...filtered, query }, seller));
      expect(screen.queryByRole('link', { name: changeWarehouse })).toBeNull();
      rerender(
        inventoryView({ ...props, query, selection: selection(OK_WAREHOUSE, UNAVAILABLE) }, seller),
      );
      expect(screen.queryByRole('link', { name: retry })).toBeNull();
    },
  );

  it('withholds the filtered shortcut after switching organizations or a refused stock read', () => {
    const switched = {
      ...seller,
      organizationId: 'ORG_B',
      accessToken: actingAccessToken('ORG_B', ['SUPPLIER']),
    };
    const { rerender } = render(inventoryView(filtered, switched));
    expect(screen.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
    const refused = selection(OK_WAREHOUSE, { kind: 'FORBIDDEN' });
    rerender(inventoryView({ ...filtered, selection: refused }, seller));
    expect(screen.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
  });

  it('links each valid product without carrying warehouse or stock parameters', () => {
    render(inventoryView(props, seller));
    const table = screen.getByRole('table', { name: 'موجودی کالاها در انبار' });
    expect(within(table).getAllByRole('link')).toHaveLength(2);
    for (const id of ['PRD_1', 'PRD_2']) {
      const row = within(table).getByRole('row', { name: new RegExp(id) });
      const link = within(row).getByRole('link', { name: 'مدیریت پیشنهادهای فروش برای ' + id });
      expect(link).toHaveAttribute('href', `/marketplace/offers?productId=${id}&ctx=${context}`);
      expect(link).toHaveAttribute('data-prefetch', 'false');
    }
    expect(screen.getByText('legacy&status=DRAFT')).toBeInTheDocument();
  });

  it.each([
    actingAccessToken('ORG_A', ['OPERATOR']),
    actingAccessToken('ORG_A', ['SUPPLIER', 'AUDITOR']),
    actingAccessToken('ORG_B', [], {
      org_ids: ['ORG_A', 'ORG_B'],
      org_roles: ['ORG_A:OPERATOR', 'ORG_B:SUPPLIER'],
    }),
  ])('denies stock shortcuts without seller access here (case %#)', (accessToken) => {
    const viewer = { ...seller, accessToken };
    const { rerender } = render(inventoryView(props, viewer));
    expect(screen.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
    rerender(inventoryView(filtered, viewer));
    expect(screen.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
  });

  it('withholds shortcuts when the provincial catalogue is disabled', () => {
    jest.mocked(provincePageEnabled).mockReturnValueOnce(false);
    const { rerender } = render(inventoryView(props, seller));
    expect(provincePageEnabled).toHaveBeenCalledWith('/marketplace/offers');
    expect(screen.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
    jest.mocked(provincePageEnabled).mockReturnValueOnce(false);
    rerender(inventoryView(filtered, seller));
    expect(screen.queryByRole('link', { name: /مدیریت پیشنهادهای فروش/ })).toBeNull();
  });
});

describe('the stock of the chosen warehouse', () => {
  const query = { context: TEST_CONTEXT, warehouse: WAREHOUSE_ID };

  it('counts current-page rows with unavailable, available and reserved stock independently', () => {
    const fullyReserved = {
      ...ITEM,
      id: 'SKI_2',
      productId: 'PRD_2',
      onHandQuantity: 9,
      reservedQuantity: 9,
      availableQuantity: 0,
    };
    const depleted = {
      ...ITEM,
      id: 'SKI_3',
      productId: 'PRD_3',
      onHandQuantity: 0,
      reservedQuantity: 0,
      availableQuantity: 0,
    };
    const anotherDepleted = {
      ...depleted,
      id: 'SKI_4',
      productId: 'PRD_4',
    };

    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={selection(
          OK_WAREHOUSE,
          stock([ITEM, fullyReserved, depleted, anotherDepleted], 'SKI_NEXT'),
        )}
        query={query}
      />,
    );

    expect(screen.getByText('شمار ردیف‌های موجودی در این صفحه')).toBeInTheDocument();
    expect(screen.getByText('بدون موجودی قابل‌استفاده: ۳')).toBeInTheDocument();
    expect(screen.getByText('بدون موجودی فیزیکی: ۲')).toBeInTheDocument();
    expect(screen.getByText('تمام موجودی رزروشده: ۱')).toBeInTheDocument();
    expect(screen.getByText('دارای موجودی قابل‌استفاده: ۱')).toBeInTheDocument();
    expect(screen.getByText('دارای رزرو: ۲')).toBeInTheDocument();
  });

  it('shows zero row counts on an empty stock page', () => {
    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={selection(OK_WAREHOUSE, stock([]))}
        query={query}
      />,
    );

    expect(screen.getByText('بدون موجودی قابل‌استفاده: ۰')).toBeInTheDocument();
    expect(screen.getByText('دارای موجودی قابل‌استفاده: ۰')).toBeInTheDocument();
    expect(screen.getByText('دارای رزرو: ۰')).toBeInTheDocument();
    expect(screen.getByText('بدون موجودی فیزیکی: ۰')).toBeInTheDocument();
    expect(screen.getByText('تمام موجودی رزروشده: ۰')).toBeInTheDocument();
  });

  it('counts the filtered stock page for the selected warehouse', () => {
    const otherWarehouse = { ...WAREHOUSE, id: 'WHS_OTHER', name: 'شمالی' };

    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE, otherWarehouse])}
        selection={selection(
          { kind: 'OK', data: otherWarehouse },
          stock([{ ...ITEM, warehouseId: otherWarehouse.id }]),
        )}
        query={{ ...query, warehouse: otherWarehouse.id, productId: ITEM.productId }}
      />,
    );

    expect(screen.getByRole('heading', { name: 'موجودی انبار شمالی' })).toBeInTheDocument();
    expect(screen.getByText('بدون موجودی قابل‌استفاده: ۰')).toBeInTheDocument();
    expect(screen.getByText('دارای موجودی قابل‌استفاده: ۱')).toBeInTheDocument();
    expect(screen.getByText('دارای رزرو: ۱')).toBeInTheDocument();
    expect(screen.getByText('بدون موجودی فیزیکی: ۰')).toBeInTheDocument();
    expect(screen.getByText('تمام موجودی رزروشده: ۰')).toBeInTheDocument();
  });

  it('counts a fully reserved row on a product-filtered stock page', () => {
    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={selection(
          OK_WAREHOUSE,
          stock([{ ...ITEM, reservedQuantity: ITEM.onHandQuantity, availableQuantity: 0 }]),
        )}
        query={{ ...query, productId: ITEM.productId }}
      />,
    );

    expect(screen.getByText('بدون موجودی فیزیکی: ۰')).toBeInTheDocument();
    expect(screen.getByText('تمام موجودی رزروشده: ۱')).toBeInTheDocument();
  });

  it('refreshes stock counts across warehouse pages while keeping the selected product', () => {
    const filteredQuery = { ...query, productId: ITEM.productId };
    const nextWarehouse = { ...WAREHOUSE, id: 'WHS_OTHER', name: 'انبار شمالی' };
    const depleted = { ...ITEM, onHandQuantity: 0, reservedQuantity: 0, availableQuantity: 0 };
    const { rerender } = render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE], 'w2')}
        selection={selection(OK_WAREHOUSE, stock([ITEM]))}
        query={filteredQuery}
      />,
    );

    expect(screen.getByText('دارای موجودی قابل‌استفاده: ۱')).toBeInTheDocument();
    expect(screen.getByText('دارای رزرو: ۱')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'انبارهای بعدی' })).toHaveAttribute(
      'href',
      withContext(
        TEST_CONTEXT,
        `/inventory?warehouse=${WAREHOUSE_ID}&productId=${ITEM.productId}&wcursor=w2`,
      ),
    );

    rerender(
      <InventoryScreen
        warehouses={warehouses([nextWarehouse], 'w3')}
        selection={selection(OK_WAREHOUSE, stock([depleted]))}
        query={{ ...filteredQuery, warehouseCursor: 'w2' }}
      />,
    );

    expect(
      screen.getByRole('heading', { name: `موجودی انبار ${WAREHOUSE.name}` }),
    ).toBeInTheDocument();
    expect(screen.getByText('بدون موجودی قابل‌استفاده: ۱')).toBeInTheDocument();
    expect(screen.getByText('دارای موجودی قابل‌استفاده: ۰')).toBeInTheDocument();
    expect(screen.getByText('دارای رزرو: ۰')).toBeInTheDocument();
    expect(screen.getByText('بدون موجودی فیزیکی: ۱')).toBeInTheDocument();
    expect(screen.getByText('تمام موجودی رزروشده: ۰')).toBeInTheDocument();
    expect(screen.queryByText('دارای موجودی قابل‌استفاده: ۱')).toBeNull();
    expect(screen.queryByText('دارای رزرو: ۱')).toBeNull();
    expect(screen.getByRole('link', { name: 'انبارهای بعدی' })).toHaveAttribute(
      'href',
      withContext(
        TEST_CONTEXT,
        `/inventory?warehouse=${WAREHOUSE_ID}&productId=${ITEM.productId}&wcursor=w3&whistory=${encodeURIComponent(JSON.stringify(['warehouses', 'w2']))}`,
      ),
    );
  });

  it('shows on hand, reserved and available per item as Persian digits', () => {
    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={selection(OK_WAREHOUSE, stock([ITEM]))}
        query={query}
      />,
    );

    const table = screen.getByRole('table', { name: 'موجودی کالاها در انبار' });
    const row = within(table).getAllByRole('row')[1] as HTMLElement;
    const cells = within(row).getAllByRole('cell');
    expect(cells[0]).toHaveTextContent('PRD_1');
    expect(cells[1]).toHaveTextContent('۱٬۲۳۴٬۵۶۷');
    expect(cells[2]).toHaveTextContent('۳۴');
    expect(cells[3]).toHaveTextContent('۱٬۲۳۴٬۵۳۳');
    // Every figure and the date are Persian digits; only the opaque id is Latin.
    for (const cell of cells.slice(1)) expect(cell.textContent).not.toMatch(/[0-9]/);
    expect(screen.getByRole('heading', { name: /موجودی انبار/ })).toBeInTheDocument();
  });

  it('pages the stock and keeps the chosen warehouse in the link', () => {
    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={selection(OK_WAREHOUSE, stock([ITEM], 'SKI_2'))}
        query={query}
      />,
    );
    expect(screen.getByRole('link', { name: 'صفحهٔ بعد' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, `/inventory?warehouse=${WAREHOUSE_ID}&cursor=SKI_2`),
    );
  });

  it('says so when the warehouse holds nothing', () => {
    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={selection(OK_WAREHOUSE, stock([]))}
        query={query}
      />,
    );
    expect(screen.getByText('در این انبار هنوز کالایی ثبت نشده است.')).toBeInTheDocument();
  });

  it('renders an unknown warehouse as absent, without its stock', () => {
    render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={selection({ kind: 'NOT_FOUND' }, null)}
        query={query}
      />,
    );
    expect(screen.getByText('انبار درخواستی در این سازمان نیست.')).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('renders a refusal of the warehouse or of its stock as no access', () => {
    const { rerender } = render(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={selection({ kind: 'FORBIDDEN' }, null)}
        query={query}
      />,
    );
    expect(screen.getByText('موجودی این انبار در اختیار شما نیست.')).toBeInTheDocument();
    expect(screen.queryByText(/بدون موجودی فیزیکی/)).not.toBeInTheDocument();
    expect(screen.queryByText(/تمام موجودی رزروشده/)).not.toBeInTheDocument();

    rerender(
      <InventoryScreen
        warehouses={warehouses([WAREHOUSE])}
        selection={selection(OK_WAREHOUSE, { kind: 'FORBIDDEN' })}
        query={query}
      />,
    );
    expect(screen.getByText('موجودی این انبار در اختیار شما نیست.')).toBeInTheDocument();
    expect(screen.queryByText(/بدون موجودی فیزیکی/)).not.toBeInTheDocument();
    expect(screen.queryByText(/تمام موجودی رزروشده/)).not.toBeInTheDocument();
  });

  it.each([UNAVAILABLE, MALFORMED])(
    'renders a degraded stock read ($kind) with fixed text and the correlation id',
    (result) => {
      render(
        <InventoryScreen
          warehouses={warehouses([WAREHOUSE])}
          selection={selection(OK_WAREHOUSE, result)}
          query={query}
        />,
      );
      expect(screen.getByText(/موجودی انبار خوانده نشد/)).toBeInTheDocument();
      expect(screen.getByText(/corr-1/)).toBeInTheDocument();
    },
  );

  it.each([UNAVAILABLE, MALFORMED])(
    'renders a degraded warehouse read ($kind) with fixed text and no stock',
    (result) => {
      render(
        <InventoryScreen
          warehouses={warehouses([WAREHOUSE])}
          selection={selection(result, null)}
          query={query}
        />,
      );
      expect(screen.getByText(/انبار خوانده نشد/)).toBeInTheDocument();
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
    },
  );
});

// One test per state: each axe run gets the whole default timeout to itself.
// All sixteen in one test overran the 5 s default on a loaded CI runner (main
// run 38715938220), while one state takes about a tenth of a second here.
describe('accessibility', () => {
  const query = { context: TEST_CONTEXT, warehouse: WAREHOUSE_ID };
  const chosen = (picked: InventorySelection): Parameters<typeof InventoryScreen>[0] => ({
    warehouses: warehouses([WAREHOUSE]),
    selection: picked,
    query,
  });

  it.each<[string, Parameters<typeof InventoryScreen>[0]]>([
    [
      'warehouses, more to page',
      {
        warehouses: warehouses([WAREHOUSE], 'w2'),
        selection: null,
        query: { context: TEST_CONTEXT },
      },
    ],
    [
      'no warehouses',
      { warehouses: warehouses([]), selection: null, query: { context: TEST_CONTEXT } },
    ],
    [
      'warehouses refused',
      { warehouses: { kind: 'FORBIDDEN' }, selection: null, query: { context: TEST_CONTEXT } },
    ],
    [
      'warehouses not found',
      { warehouses: { kind: 'NOT_FOUND' }, selection: null, query: { context: TEST_CONTEXT } },
    ],
    [
      'warehouses unavailable',
      { warehouses: UNAVAILABLE, selection: null, query: { context: TEST_CONTEXT } },
    ],
    [
      'warehouses malformed',
      { warehouses: MALFORMED, selection: null, query: { context: TEST_CONTEXT } },
    ],
    ['stock, more to page', chosen(selection(OK_WAREHOUSE, stock([ITEM], 'SKI_2')))],
    ['no stock', chosen(selection(OK_WAREHOUSE, stock([])))],
    ['stock refused', chosen(selection(OK_WAREHOUSE, { kind: 'FORBIDDEN' }))],
    ['stock not found', chosen(selection(OK_WAREHOUSE, { kind: 'NOT_FOUND' }))],
    ['stock unavailable', chosen(selection(OK_WAREHOUSE, UNAVAILABLE))],
    ['stock malformed', chosen(selection(OK_WAREHOUSE, MALFORMED))],
    ['warehouse refused', chosen(selection({ kind: 'FORBIDDEN' }, null))],
    ['warehouse not found', chosen(selection({ kind: 'NOT_FOUND' }, null))],
    ['warehouse unavailable', chosen(selection(UNAVAILABLE, null))],
    ['warehouse malformed', chosen(selection(MALFORMED, null))],
    [
      'shipments unavailable',
      { warehouses: warehouses([]), selection: null, query, shipments: UNAVAILABLE },
    ],
  ])('has no violations (%s)', async (_name, props) => {
    const { container } = render(<InventoryScreen {...props} />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
