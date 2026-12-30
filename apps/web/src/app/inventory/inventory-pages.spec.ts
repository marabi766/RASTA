/**
 * @jest-environment node
 */

/**
 * `/inventory` and `/inventory/shipments/[id]` as the server components they
 * are, stubbing reads or the gateway transport: which forms each page draws for which token
 * (a copy of the service's checks — UX only), what each form's stamp binds, and
 * which reads are asked at all. What is offered is read off the element tree
 * the page returns (`opening-only-page.spec.ts`'s technique).
 */

import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
  WEB_INVENTORY_ROLES: 'ORGANIZATION_ADMIN',
  WEB_INVENTORY_READER_ROLES: 'ORGANIZATION_ADMIN',
  INVENTORY_CONSIGNEE_READER_ROLES: 'ORGANIZATION_ADMIN',
});

const ORG = 'ORG-DEH-0001';
const mockSession = { current: null as unknown };
const mockFetched: string[] = [];
const mockAnswers: Record<string, unknown> = {};
const mockArgs: Record<string, unknown[]> = {};

jest.mock('@/server/current-session', () => ({
  currentSession: async () => mockSession.current,
  missingSessionReason: async () => 'NO_SESSION',
}));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
jest.mock('@/server/inventory', () => {
  const actual = jest.requireActual('@/server/inventory') as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      name.startsWith('fetch') && typeof value === 'function'
        ? async (...args: unknown[]) => {
            mockFetched.push(name);
            mockArgs[name] = args;
            return mockAnswers[name] ?? { kind: 'NOT_FOUND' };
          }
        : value,
    ]),
  );
});

/* eslint-disable @typescript-eslint/no-require-imports */
type Page = (props: {
  params?: Promise<Record<string, string>>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) => Promise<ReactElement>;
const InventoryPage = (require('./page') as { default: Page }).default;
const ShipmentPage = (require('./shipments/[id]/page') as { default: Page }).default;
const { InventoryScreen, inventoryHref } =
  require('./InventoryScreen') as typeof import('./InventoryScreen');
const { ShipmentScreen } =
  require('./shipments/[id]/ShipmentScreen') as typeof import('./shipments/[id]/ShipmentScreen');
const inventoryReads = require('@/server/inventory') as typeof import('@/server/inventory');
const { verifyInventoryStamp } =
  require('@/server/inventory-replay') as typeof import('@/server/inventory-replay');
const { mintFlash } = require('@/server/flash') as typeof import('@/server/flash');
const { pageContext } = require('@/server/page-context') as typeof import('@/server/page-context');
const { CONTEXT_PARAM } = require('@/lib/page-context') as typeof import('@/lib/page-context');
/* eslint-enable @typescript-eslint/no-require-imports */

const ULID = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const WAREHOUSE_ID = `WHS_${ULID}`;
const SHIPMENT_ID = `SHP_${ULID}`;

const jwt = (claims: unknown): string =>
  `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

function signedInWith(roles: string[], organization = ORG) {
  return {
    subject: 'user-1',
    username: 'u',
    organizationId: organization,
    accessToken: jwt({
      org_id: organization,
      org_ids: [organization],
      // Only a realm grant makes a platform administrator (ADR-060).
      org_roles: roles
        .filter((role) => role !== 'SYSTEM_ADMIN')
        .map((role) => `${organization}:${role}`),
      realm_access: { roles: roles.filter((role) => role === 'SYSTEM_ADMIN') },
    }),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 300,
    refreshToken: 'refresh-token-value',
    csrfToken: 'csrf-token-for-this-session',
    issuedAt: Math.floor(Date.now() / 1000) - 60,
  };
}

function elements(node: unknown, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const item of node) elements(item, out);
  } else if (isValidElement(node)) {
    out.push(node);
    for (const value of Object.values(node.props as Record<string, unknown>)) elements(value, out);
  }
  return out;
}

const ofType = (tree: ReactNode, type: unknown) => elements(tree).filter((e) => e.type === type);

const ok = (data: unknown) => ({ kind: 'OK', data });
const pageOf = (items: unknown[]) => ok({ items, nextCursor: null, hasMore: false });

const WAREHOUSE = { id: WAREHOUSE_ID, name: 'انبار', createdAt: '2026-09-19T08:00:00.000Z' };
const ITEM = {
  id: `SKI_${ULID}`,
  warehouseId: WAREHOUSE_ID,
  productId: `PRD_${ULID}`,
  onHandQuantity: 10,
  reservedQuantity: 0,
  availableQuantity: 10,
  updatedAt: '2026-09-20T08:00:00.000Z',
};
const SHIPMENT = {
  id: SHIPMENT_ID,
  organizationId: ORG,
  originWarehouseId: WAREHOUSE_ID,
  consigneeOrganizationId: 'ORG-DEH-0002',
  orderReference: null,
  status: 'CREATED',
  legs: [],
  createdAt: '2026-09-19T08:00:00.000Z',
  dispatchedAt: null,
  deliveredAt: null,
  version: 1,
};

beforeEach(() => {
  mockFetched.length = 0;
  for (const key of Object.keys(mockAnswers)) delete mockAnswers[key];
  for (const key of Object.keys(mockArgs)) delete mockArgs[key];
  mockSession.current = signedInWith(['ORGANIZATION_ADMIN']);
  Object.assign(mockAnswers, {
    fetchWarehouses: pageOf([WAREHOUSE]),
    fetchWarehouse: ok(WAREHOUSE),
    fetchStock: pageOf([ITEM]),
    fetchMovements: pageOf([]),
    fetchShipments: pageOf([SHIPMENT]),
    fetchShipment: ok(SHIPMENT),
    fetchShipmentTracking: ok({ shipmentId: SHIPMENT_ID, status: 'CREATED', events: [] }),
  });
});

/** A page's query as its own links carry it: bound to the organization the session acts for. */
function inContext(search: Record<string, string>): Record<string, string> {
  const session = mockSession.current as Parameters<typeof pageContext>[0] | null;
  if (session === null) return search;
  try {
    return { ...search, [CONTEXT_PARAM]: pageContext(session) };
  } catch {
    // A token that names no organization: there is no context to carry.
    return search;
  }
}

async function inventory(search: Record<string, string> = { warehouse: WAREHOUSE_ID }) {
  const tree = await InventoryPage({ searchParams: Promise.resolve(inContext(search)) });
  const screen = ofType(tree, InventoryScreen)[0]!
    .props as import('./InventoryScreen').InventoryScreenProps;
  return { tree, screen, write: screen.write! };
}

async function shipment(search: Record<string, string> = {}) {
  const tree = await ShipmentPage({
    params: Promise.resolve({ id: SHIPMENT_ID }),
    searchParams: Promise.resolve(inContext(search)),
  });
  return ofType(tree, ShipmentScreen)[0]!
    .props as import('./shipments/[id]/ShipmentScreen').ShipmentScreenProps;
}

describe('/inventory', () => {
  it('sends the person to sign in when there is no session', async () => {
    mockSession.current = null;
    await expect(InventoryPage({ searchParams: Promise.resolve({}) })).rejects.toThrow(
      'NEXT_REDIRECT:/login?returnTo=/inventory',
    );
  });

  it('draws every form to an operator, each bound to the slot it is drawn in', async () => {
    const { write } = await inventory();
    expect(write.canOperate).toBe(true);
    expect(write.warehouseForms.map((form) => form.command)).toEqual(['CREATE_WAREHOUSE']);
    expect(write.selectionForms.map((form) => form.command)).toEqual([
      'RECEIVE_STOCK',
      'ADJUST_STOCK',
      'CREATE_SHIPMENT',
    ]);
    const session = mockSession.current as Parameters<typeof verifyInventoryStamp>[0];
    for (const form of write.selectionForms) {
      const stamp = verifyInventoryStamp(
        session,
        form.submission.replay.token,
        { kind: 'WAREHOUSE', warehouseId: WAREHOUSE_ID },
        form.submission.id,
      );
      expect(stamp).toMatchObject({ command: form.command, expectedVersion: null });
    }
    const created = write.warehouseForms[0]!;
    expect(
      verifyInventoryStamp(
        session,
        created.submission.replay.token,
        { kind: 'WAREHOUSES' },
        created.submission.id,
      ),
    ).toMatchObject({ command: 'CREATE_WAREHOUSE' });
    // One submission, one key: no two forms share one.
    const ids = [...write.warehouseForms, ...write.selectionForms].map(
      (form) => form.submission.id,
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('withholds the stock, ledger and selection stamps when warehouse validation fails', async () => {
    const warehouse = { kind: 'MALFORMED', correlationId: 'c' };
    mockAnswers.fetchWarehouse = warehouse;
    const { screen, write } = await inventory();
    expect(screen.selection).toEqual({ warehouse, stock: null, movements: null });
    expect(write.selectionForms).toEqual([]);
  });

  it('does not stamp an adjustment for a rejected stock page', async () => {
    mockAnswers.fetchStock = { kind: 'MALFORMED', correlationId: 'c' };
    const { write } = await inventory();
    expect(write.selectionForms.map((form) => form.command)).toEqual([
      'RECEIVE_STOCK',
      'CREATE_SHIPMENT',
    ]);
  });

  it('keeps the adjustment back while the warehouse holds nothing', async () => {
    mockAnswers.fetchStock = pageOf([]);
    const { write } = await inventory();
    expect(write.selectionForms.map((form) => form.command)).toEqual([
      'RECEIVE_STOCK',
      'CREATE_SHIPMENT',
    ]);
  });

  it.each([
    ['the oversight role', ['ORGANIZATION_ADMIN', 'AUDITOR']],
    ['the platform administrator', ['ORGANIZATION_ADMIN', 'SYSTEM_ADMIN']],
    ['a role outside the operator set', ['FLEET_MANAGER']],
    // No role at all in the organization: the session does not resolve and no page
    // is drawn for it (`server/session-organization.ts`).
  ])('draws no form to %s', async (_name, roles) => {
    mockSession.current = signedInWith(roles);
    const { write } = await inventory();
    expect(write.canOperate).toBe(false);
    expect(write.warehouseForms).toEqual([]);
    expect(write.selectionForms).toEqual([]);
  });

  it('offers nothing for a warehouse the service does not show, nor while its stock is not shown', async () => {
    mockAnswers.fetchWarehouse = { kind: 'NOT_FOUND' };
    expect((await inventory()).write.selectionForms).toEqual([]);
    mockAnswers.fetchWarehouse = ok(WAREHOUSE);
    mockAnswers.fetchStock = { kind: 'UNAVAILABLE', status: 503, correlationId: 'c' };
    expect((await inventory()).write.selectionForms.map((form) => form.command)).toEqual([
      'RECEIVE_STOCK',
      'CREATE_SHIPMENT',
    ]);
  });

  it('asks the ledger only for a warehouse that is chosen, and never for an id it could not have issued', async () => {
    await inventory({});
    expect(mockFetched).not.toContain('fetchMovements');
    mockFetched.length = 0;
    await inventory({ warehouse: 'not-an-id' });
    expect(mockFetched).not.toContain('fetchMovements');
    expect(mockFetched).not.toContain('fetchStock');
    mockFetched.length = 0;
    await inventory({ warehouse: WAREHOUSE_ID, mcursor: 'MOV_0', scursor: 'SHP_0' });
    expect(mockArgs.fetchMovements?.slice(1)).toEqual([WAREHOUSE_ID, 'MOV_0']);
    expect(mockArgs.fetchShipments?.[1]).toEqual({ cursor: 'SHP_0' });
  });

  it('shows a confirmation only when this session earned it for this warehouse', async () => {
    const session = mockSession.current as Parameters<typeof mintFlash>[0];
    const earned = mintFlash(session, WAREHOUSE_ID, 'RECEIVE_STOCK');
    expect((await inventory({ warehouse: WAREHOUSE_ID, flash: earned })).write.notice).toBe(
      'RECEIVE_STOCK',
    );
    expect(
      (await inventory({ warehouse: WAREHOUSE_ID, flash: 'RECEIVE_STOCK' })).write.notice,
    ).toBeUndefined();
    const other = mintFlash(session, `WHS_${'A'.repeat(26)}`, 'RECEIVE_STOCK');
    expect(
      (await inventory({ warehouse: WAREHOUSE_ID, flash: other })).write.notice,
    ).toBeUndefined();
  });

  it('keeps the pick until a warehouse is chosen and discards an unrelated stock cursor', async () => {
    const productId = ITEM.productId;
    expect((await inventory({ productId })).screen.query.productId).toBe(productId);
    expect(mockFetched).not.toContain('fetchStock');
    const { write } = await inventory({ productId, warehouse: WAREHOUSE_ID, cursor: 'SKI_PREV' });
    expect(mockArgs.fetchStock?.slice(1)).toEqual([WAREHOUSE_ID, undefined, productId]);
    expect(write.pageHref).toContain(`warehouse=${WAREHOUSE_ID}&productId=${productId}&ctx=`);
    expect(write.selectionForms.map((form) => form.command)).toEqual([
      'RECEIVE_STOCK',
      'ADJUST_STOCK',
      'CREATE_SHIPMENT',
    ]);
  });

  it('isolates the seller pick from stock reads, commands and shipment navigation', async () => {
    const params = {
      productId: ITEM.productId,
      warehouse: WAREHOUSE_ID,
      pickingFocus: 'invalid-pick',
      side: 'origin',
      scursor: 'SHP_A',
    };
    const { screen, write } = await inventory(params);
    expect(screen.query.pickingFocus).toBe(params.pickingFocus);
    expect(mockArgs.fetchStock?.slice(1)).toEqual([WAREHOUSE_ID, undefined, ITEM.productId]);
    expect(mockArgs.fetchShipments?.[1]).toEqual({ side: 'origin', cursor: 'SHP_A' });
    expect(write.pageHref).not.toContain('pickingFocus');
    const html = renderToStaticMarkup(await InventoryScreen(screen));
    expect(html).not.toMatch(/invalid-pick|pickingFocus|بازگشت به جمع اقلام سفارش‌ها/);
    expect(html).toContain('محموله‌های قبلی');
    for (const changes of [
      { pickingFocus: ['a', 'b'] },
      { productId: undefined },
      { productId: [ITEM.productId, ITEM.productId] },
    ]) {
      const tree = await InventoryPage({
        searchParams: Promise.resolve({ ...inContext(params), ...changes }),
      });
      const props = ofType(tree, InventoryScreen)[0]!
        .props as import('./InventoryScreen').InventoryScreenProps;
      expect(props.query.pickingFocus).toBeUndefined();
    }
  });

  it.each([{ items: [] }, { items: [ITEM] }])(
    'renders one seller return link for filtered stock (case %#)',
    async ({ items }) => {
      mockAnswers.fetchStock = pageOf(items);
      const { screen } = await inventory({ warehouse: WAREHOUSE_ID, productId: ITEM.productId });
      const html = renderToStaticMarkup(await InventoryScreen(screen));
      expect(html.match(/href="\/marketplace\/offers[^"]*"/g)).toEqual([
        `href="/marketplace/offers?productId=${ITEM.productId}&amp;ctx=${screen.query.context}"`,
      ]);
    },
  );

  it('refuses the whole stock link after an organization switch, without reads or forms', async () => {
    const params = inContext({ warehouse: WAREHOUSE_ID, productId: ITEM.productId });
    mockSession.current = signedInWith(['ORGANIZATION_ADMIN'], 'ORG_OTHER');
    const tree = await InventoryPage({ searchParams: Promise.resolve(params) });
    expect(mockFetched).toEqual([]);
    const { children } = tree.props as { children: ReactNode };
    const html = renderToStaticMarkup(children);
    expect(html).toContain('این پیوند برای سازمان فعلی معتبر نیست');
    expect(html).toContain('href="/inventory"');
    expect(html).not.toContain(ITEM.productId);
    expect(html).not.toContain(WAREHOUSE_ID);
    expect(html).not.toContain('<form');
  });

  it('rejects duplicate preparation tags even if both match the active organization', async () => {
    const params = inContext({ shipmentOrder: `ORD_${ULID}`, warehouse: WAREHOUSE_ID });
    const tag = params[CONTEXT_PARAM]!;
    const tree = await InventoryPage({
      searchParams: Promise.resolve({ ...params, [CONTEXT_PARAM]: [tag, tag] }),
    });
    const { children } = tree.props as { children: ReactNode };
    const html = renderToStaticMarkup(children);
    expect(mockFetched).toEqual([]);
    expect(html).toContain('این پیوند برای سازمان فعلی معتبر نیست');
    expect(html).not.toContain('<form');
    expect(html).not.toContain(ULID);
  });

  it('opens the current inventory on a bare restart without restoring a selection', async () => {
    const tree = await InventoryPage({ searchParams: Promise.resolve({}) });
    const screen = ofType(tree, InventoryScreen)[0]!
      .props as import('./InventoryScreen').InventoryScreenProps;
    expect(mockFetched).toContain('fetchWarehouses');
    expect(screen.selection).toBeNull();
    expect(screen.write?.warehouseForms.map(({ command }) => command)).toEqual([
      'CREATE_WAREHOUSE',
    ]);
    expect(screen.write?.selectionForms).toEqual([]);
  });

  it('never broadens a malformed or repeated product selection to all stock', async () => {
    for (const productId of ['bad&cursor=x', [ITEM.productId, ITEM.productId]]) {
      await InventoryPage({
        searchParams: Promise.resolve({ ...inContext({ warehouse: WAREHOUSE_ID }), productId }),
      });
    }
    expect(mockFetched).not.toContain('fetchStock');
  });

  it('reloads the chosen warehouse after a command', async () => {
    expect((await inventory()).write.pageHref).toBe(
      `/inventory?warehouse=${WAREHOUSE_ID}&${CONTEXT_PARAM}=${pageContext(
        mockSession.current as Parameters<typeof pageContext>[0],
      )}`,
    );
    expect((await inventory({})).write.pageHref).toBe('/inventory');
  });
});

describe('/inventory shipment directions', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each(['consignee', 'origin'] as const)(
    'follows the %s cursor to a delivery and withholds an opposite-side page',
    async (side) => {
      const actual = jest.requireActual<typeof inventoryReads>('@/server/inventory');
      jest.spyOn(inventoryReads, 'fetchShipments').mockImplementation(actual.fetchShipments);
      const incoming = {
        ...SHIPMENT,
        organizationId: SHIPMENT.consigneeOrganizationId,
        consigneeOrganizationId: ORG,
      };
      const row = side === 'origin' ? SHIPMENT : incoming;
      const opposite = side === 'origin' ? incoming : SHIPMENT;
      const delivery = {
        ...row,
        id: 'SHP_2',
        status: 'DELIVERED',
        dispatchedAt: '2026-09-20T08:00:00.000Z',
        deliveredAt: '2026-09-21T08:00:00.000Z',
      };
      const gateway = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(Response.json({ items: [row], nextCursor: row.id, hasMore: true }))
        .mockResolvedValueOnce(
          Response.json({ items: [delivery], nextCursor: null, hasMore: false }),
        )
        .mockResolvedValueOnce(
          Response.json({ items: [delivery, opposite], nextCursor: 'private', hasMore: true }),
        );
      const { screen } = await inventory({ side });
      if (screen.shipments?.kind !== 'OK') throw new Error('Expected first shipment page');
      const href = inventoryHref(screen.query, {
        shipmentCursor: screen.shipments.data.nextCursor!,
      });
      const search = Object.fromEntries(new URL(href, 'http://localhost').searchParams);
      const next = async () => {
        const tree = await InventoryPage({ searchParams: Promise.resolve(search) });
        return (
          ofType(tree, InventoryScreen)[0]!
            .props as import('./InventoryScreen').InventoryScreenProps
        ).shipments;
      };
      expect(await next()).toMatchObject({ kind: 'OK', data: { items: [delivery] } });
      expect(await next()).toStrictEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
      expect(
        gateway.mock.calls.map(([url, init]) => {
          expect(new Headers(init?.headers).get('x-organization-id')).toBe(ORG);
          const params = new URL(String(url)).searchParams;
          return [params.get('side'), params.get('cursor')];
        }),
      ).toEqual([
        [side, null],
        [side, row.id],
        [side, row.id],
      ]);
    },
  );

  it.each(['consignee', 'origin'] as const)(
    'rejects unauthorized %s before listing',
    async (side) => {
      process.env.INVENTORY_CONSIGNEE_READER_ROLES = 'OPERATOR';
      try {
        mockSession.current = signedInWith([
          side === 'consignee' ? 'ORGANIZATION_ADMIN' : 'OPERATOR',
        ]);
        const { screen } = await inventory({ side, scursor: SHIPMENT_ID });
        expect(screen.shipmentSides).toEqual([side === 'origin' ? 'consignee' : 'origin']);
        expect(screen.shipments).toEqual({ kind: 'FORBIDDEN' });
        expect(screen.query.shipmentCursor).toBeUndefined();
        expect(mockFetched).not.toContain('fetchShipments');
      } finally {
        process.env.INVENTORY_CONSIGNEE_READER_ROLES = 'ORGANIZATION_ADMIN';
      }
    },
  );

  it.each([{ side: '' }, { side: 'other' }, { side: ['origin', 'consignee'] }])(
    'never widens invalid direction %#',
    async ({ side }) => {
      const tree = await InventoryPage({
        searchParams: Promise.resolve({ ...inContext({ scursor: SHIPMENT_ID }), side }),
      });
      expect(ofType(tree, InventoryScreen)[0]!.props).toMatchObject({
        shipments: { kind: 'FORBIDDEN' },
      });
      expect(mockFetched).not.toContain('fetchShipments');
    },
  );
});

describe('/inventory/shipments/[id]', () => {
  const path = `/v1/shipments/${SHIPMENT_ID}`;
  const tracking = {
    shipmentId: SHIPMENT_ID,
    originWarehouseId: WAREHOUSE_ID,
    consigneeOrganizationId: SHIPMENT.consigneeOrganizationId,
    status: SHIPMENT.status,
    events: [],
  };

  function useGatewayReads(): void {
    const actual = jest.requireActual<typeof inventoryReads>('@/server/inventory');
    jest.spyOn(inventoryReads, 'fetchShipment').mockImplementation(actual.fetchShipment);
    jest
      .spyOn(inventoryReads, 'fetchShipmentTracking')
      .mockImplementation(actual.fetchShipmentTracking);
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('drops the list position on the way to login after the session expires', async () => {
    const previous = inContext({ from: 'inventory', side: 'origin', scursor: SHIPMENT_ID });
    mockSession.current = null;
    await expect(shipment(previous)).rejects.toThrow(
      `NEXT_REDIRECT:/login?returnTo=${encodeURIComponent(`/inventory/shipments/${SHIPMENT_ID}`)}`,
    );
    expect(mockFetched).toEqual([]);
  });

  it.each([
    { selected: ORG, role: 'ORGANIZATION_ADMIN', version: 1, expected: 'dispatch' },
    { selected: ORG, role: 'ORGANIZATION_ADMIN', version: 0, expected: 'denied' },
    { selected: ORG, role: 'OPERATOR', version: 1, expected: 'denied' },
    {
      selected: SHIPMENT.consigneeOrganizationId,
      role: 'ORGANIZATION_ADMIN',
      version: 1,
      expected: 'read',
    },
    {
      selected: SHIPMENT.consigneeOrganizationId,
      role: 'OPERATOR',
      version: 1,
      expected: 'denied',
    },
  ])(
    'uses the selected $selected grant ($role, version $version) for detail, tracking and moves',
    async ({ selected, role, version, expected }) => {
      useGatewayReads();
      // Both tenants are parties. The default tenant's admin grant must never confer access.
      const other = selected === ORG ? SHIPMENT.consigneeOrganizationId : ORG;
      const accessToken = jwt({
        org_id: other,
        org_ids: [other, selected],
        org_roles: [`${other}:ORGANIZATION_ADMIN`, `${selected}:${role}`],
      });
      mockSession.current = { ...signedInWith([role], selected), accessToken };
      const requests = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async (url) =>
          Response.json(
            new URL(String(url)).pathname === path ? { ...SHIPMENT, version } : tracking,
          ),
        );

      const props = await shipment();
      const paths = requests.mock.calls.map(([url, init]) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('x-organization-id')).toBe(selected);
        expect(headers.get('authorization') === `Bearer ${accessToken}`).toBe(true);
        return new URL(String(url)).pathname;
      });
      expect(props.offered.map((form) => form.command)).toEqual(
        expected === 'dispatch' ? ['DISPATCH_SHIPMENT'] : [],
      );
      if (expected === 'denied') {
        expect(paths).toEqual([path]);
        expect(props.shipment).toStrictEqual({
          kind: 'MALFORMED',
          correlationId: expect.any(String),
        });
        expect(props.tracking).toStrictEqual(props.shipment);
        return;
      }
      expect(paths).toEqual([path, `${path}/tracking`]);
      expect(props.shipment).toStrictEqual(ok(SHIPMENT));
      expect(props.tracking).toStrictEqual(
        ok({ shipmentId: SHIPMENT_ID, status: SHIPMENT.status, events: [] }),
      );
      expect(props.consigneeOnly).toBe(expected === 'read');
    },
  );

  it.each([
    { change: {}, expected: 'OK' },
    { change: { originWarehouseId: 'WHS_OTHER' }, expected: 'MALFORMED' },
    { change: { consigneeOrganizationId: 'ORG_OTHER' }, expected: 'MALFORMED' },
    { change: { organizationId: 'ORG_OTHER' }, expected: 'MALFORMED' },
  ])('binds tracking to the single displayed detail for $change', async ({ change, expected }) => {
    useGatewayReads();
    const paths: string[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const request = new URL(String(url)).pathname;
      // A second detail lookup would corroborate a different tracking response.
      const detail = paths.length === 0 ? SHIPMENT : { ...SHIPMENT, ...change };
      paths.push(request);
      return Response.json(request === path ? detail : { ...tracking, ...change });
    });

    const props = await shipment();
    expect(props.shipment).toStrictEqual(ok(SHIPMENT));
    expect(props.tracking).toStrictEqual(
      expected === 'OK'
        ? ok({ shipmentId: SHIPMENT_ID, status: SHIPMENT.status, events: [] })
        : { kind: 'MALFORMED', correlationId: expect.any(String) },
    );
    expect(paths).toEqual([path, `${path}/tracking`]);
  });

  it('offers the dispatch of a created shipment, its stamp bound to the version the page read', async () => {
    mockAnswers.fetchShipment = ok({ ...SHIPMENT, version: 1 });
    const props = await shipment({ from: 'inventory', side: 'origin', scursor: SHIPMENT_ID });
    expect(props.position).toEqual({ from: 'inventory', side: 'origin', scursor: SHIPMENT_ID });
    expect(props.pageHref).toBe(`/inventory/shipments/${SHIPMENT_ID}`);
    expect(props.offered.map((form) => form.command)).toEqual(['DISPATCH_SHIPMENT']);
    const form = props.offered[0]!;
    expect(
      verifyInventoryStamp(
        mockSession.current as Parameters<typeof verifyInventoryStamp>[0],
        form.submission.replay.token,
        { kind: 'SHIPMENT', shipmentId: SHIPMENT_ID },
        form.submission.id,
      ),
    ).toMatchObject({ command: 'DISPATCH_SHIPMENT', expectedVersion: 1 });
  });

  it('offers the delivery of a dispatched shipment, bound to version 2', async () => {
    mockAnswers.fetchShipment = ok({ ...SHIPMENT, status: 'DISPATCHED', version: 2 });
    const props = await shipment();
    expect(props.offered.map((form) => form.command)).toEqual(['DELIVER_SHIPMENT']);
    expect(
      verifyInventoryStamp(
        mockSession.current as Parameters<typeof verifyInventoryStamp>[0],
        props.offered[0]!.submission.replay.token,
        { kind: 'SHIPMENT', shipmentId: SHIPMENT_ID },
        props.offered[0]!.submission.id,
      ),
    ).toMatchObject({ expectedVersion: 2 });
  });

  it('offers nothing of a delivered shipment', async () => {
    mockAnswers.fetchShipment = ok({ ...SHIPMENT, status: 'DELIVERED', version: 3 });
    expect((await shipment()).offered).toEqual([]);
  });

  it('draws the consignee no move, and says which side it is on', async () => {
    mockSession.current = signedInWith(['ORGANIZATION_ADMIN'], 'ORG-DEH-0002');
    const props = await shipment();
    expect(mockFetched).toEqual(['fetchShipment', 'fetchShipmentTracking']);
    expect(mockArgs.fetchShipmentTracking).toEqual([mockSession.current, SHIPMENT_ID, SHIPMENT]);
    expect(props.offered).toEqual([]);
    expect(props.consigneeOnly).toBe(true);
    expect(mockArgs.fetchShipmentTracking).toEqual([mockSession.current, SHIPMENT_ID, SHIPMENT]);
    expect(props.canOperate).toBe(true);
  });

  it.each([
    ['the oversight role', ['ORGANIZATION_ADMIN', 'AUDITOR']],
    ['the platform administrator', ['ORGANIZATION_ADMIN', 'SYSTEM_ADMIN']],
    ['a role outside the operator set', ['FLEET_MANAGER']],
  ])('draws %s no move and says it only reads', async (_name, roles) => {
    mockSession.current = signedInWith(roles);
    const props = await shipment();
    expect(props.offered).toEqual([]);
    expect(props.canOperate).toBe(false);
    expect(props.consigneeOnly).toBe(false);
    expect(props.shipment.kind).not.toBe('OK');
    expect(mockFetched).not.toContain('fetchShipmentTracking');
  });

  it.each([{ id: 'SHP_OTHER' }, { organizationId: 'ORG_OTHER' }, { version: 0 }])(
    'withholds invalid detail, tracking and commands for %j',
    async (change) => {
      mockAnswers.fetchShipment = ok({ ...SHIPMENT, ...change });
      const props = await shipment();
      expect(props.shipment).toEqual({ kind: 'NOT_FOUND' });
      expect(props.tracking).toEqual(props.shipment);
      expect(props.offered).toEqual([]);
      expect(mockFetched).toEqual(['fetchShipment']);
    },
  );

  it.each([
    { kind: 'NOT_FOUND' },
    { kind: 'FORBIDDEN' },
    { kind: 'UNAVAILABLE', status: 503, correlationId: 'c' },
    { kind: 'MALFORMED', correlationId: 'c' },
  ])('preserves $kind without requesting tracking or offering a move', async (result) => {
    mockAnswers.fetchShipment = result;
    const props = await shipment();
    expect(props.shipment).toEqual(result);
    expect(props.tracking).toEqual(result);
    expect(props.offered).toEqual([]);
    expect(mockFetched).toEqual(['fetchShipment']);
  });

  it.each([
    ['another id', { ...SHIPMENT, id: 'SHP_OTHER' }],
    ['another tenant', { ...SHIPMENT, organizationId: 'ORG_OTHER' }],
  ])(
    'withholds detail, tracking and stamps for %s even on a successful read',
    async (_label, row) => {
      mockAnswers.fetchShipment = ok(row);
      const props = await shipment();
      expect(mockFetched).toEqual(['fetchShipment']);
      expect(props.shipment).toEqual({ kind: 'NOT_FOUND' });
      expect(props.tracking).toEqual({ kind: 'NOT_FOUND' });
      expect(props.offered).toEqual([]);
    },
  );

  it('shows a confirmation only when this session earned it for this shipment', async () => {
    const session = mockSession.current as Parameters<typeof mintFlash>[0];
    const earned = mintFlash(session, SHIPMENT_ID, 'DISPATCH_SHIPMENT');
    expect((await shipment({ flash: earned })).notice).toBe('DISPATCH_SHIPMENT');
    expect((await shipment({ flash: 'DISPATCH_SHIPMENT' })).notice).toBeUndefined();
  });
});
