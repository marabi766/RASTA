/**
 * @jest-environment node
 */
import {
  fetchMovements,
  fetchShipment,
  fetchShipments,
  fetchShipmentTracking,
  fetchStock,
  fetchWarehouse,
  fetchWarehouses,
  readOrderShipmentBatch,
  readOrderShipments,
  SHIPMENTS_PER_PAGE,
  shipmentFilter,
} from './inventory';
import type { WebSession } from './session';
import {
  NoActingOrganization,
  tenantCredential,
  UnresolvedSessionOrganization,
} from './session-organization';
import { readOperationalSearchSources } from '@/app/search/records';
import { actingAccessToken } from '@/test/session-token';

jest.mock('./session-organization', () => {
  const actual =
    jest.requireActual<typeof import('./session-organization')>('./session-organization');
  return { ...actual, tenantCredential: jest.fn(actual.tenantCredential) };
});

/** A token that grants the session's pinned organization a role (task 118). */
const ACCESS_TOKEN_VALUE = actingAccessToken('ORG_OWNER', ['OPERATOR']);

/**
 * Reading warehouses and stock. The cases that would be silent if wrong: a
 * quantity that is not a whole number within the stored range rendering anyway,
 * a malformed timestamp reaching the page, coordinates or actor data traveling
 * with the render, and a 404 (another tenant's warehouse) told apart from an
 * outage.
 */

const SESSION: WebSession = {
  subject: 'USR_1',
  username: 'owner',
  organizationId: 'ORG_OWNER',
  accessToken: ACCESS_TOKEN_VALUE,
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
};

const ENV = {
  WEB_INVENTORY_ROLES: 'OPERATOR',
  WEB_INVENTORY_READER_ROLES: 'ORGANIZATION_ADMIN',
  INVENTORY_CONSIGNEE_READER_ROLES: 'ORGANIZATION_ADMIN,PROCUREMENT_USER',
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
};

beforeEach(() => {
  Object.assign(process.env, ENV);
});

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

function withFetch<T>(handler: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return run().finally(() => {
    globalThis.fetch = original;
  });
}

const WAREHOUSE_ID = 'WHS_01HZZZZZZZZZZZZZZZZZZZZZZZ';

const WAREHOUSE = {
  id: WAREHOUSE_ID,
  organizationId: 'ORG_OWNER',
  name: 'انبار مرکزی',
  location: { latitude: 35.7, longitude: 51.4 },
  status: 'ACTIVE',
  createdAt: '2026-09-19T08:00:00.000Z',
  updatedAt: '2026-09-20T08:00:00.000Z',
  version: 3,
};

const OTHER_WAREHOUSE = {
  ...WAREHOUSE,
  id: 'WHS_OTHER',
  organizationId: 'ORG_OTHER',
  name: 'انبار خصوصی',
};

const STOCK_ITEM = {
  id: 'SKI_01HZZZZZZZZZZZZZZZZZZZZZZZ',
  organizationId: WAREHOUSE.organizationId,
  warehouseId: WAREHOUSE_ID,
  productId: 'PRD_01HZZZZZZZZZZZZZZZZZZZZZZZ',
  onHandQuantity: 120,
  reservedQuantity: 20,
  availableQuantity: 100,
  version: 7,
  createdAt: '2026-09-19T08:00:00.000Z',
  updatedAt: '2026-09-20T08:00:00.000Z',
};

const page = (items: unknown[], nextCursor: string | null = null) => ({
  items,
  nextCursor,
  hasMore: nextCursor !== null,
});

const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };

describe('inventory ownership', () => {
  it('uses the pinned organization after a switch even when the token still names the previous one', async () => {
    const switched = {
      ...SESSION,
      organizationId: 'ORG_NEXT',
      accessToken: actingAccessToken('ORG_OWNER', [], {
        org_ids: ['ORG_OWNER', 'ORG_NEXT'],
        org_roles: ['ORG_OWNER:OPERATOR', 'ORG_NEXT:OPERATOR'],
      }),
    };
    const list = answering(page([WAREHOUSE]));
    const detail = answering(WAREHOUSE);
    const stock = answering(page([STOCK_ITEM]));
    expect(await withFetch(list.impl, () => fetchWarehouses(switched))).toEqual(malformed);
    expect(await withFetch(detail.impl, () => fetchWarehouse(switched, WAREHOUSE_ID))).toEqual(
      malformed,
    );
    expect(tenantCredential).toHaveBeenCalledWith(switched);
    expect(await withFetch(stock.impl, () => fetchStock(switched, WAREHOUSE_ID))).toEqual(
      malformed,
    );

    const warehouse = { ...WAREHOUSE, organizationId: switched.organizationId };
    const item = { ...STOCK_ITEM, organizationId: switched.organizationId };
    const ownDetail = answering(warehouse);
    expect(await withFetch(ownDetail.impl, () => fetchWarehouse(switched, WAREHOUSE_ID))).toEqual({
      kind: 'OK',
      data: { id: WAREHOUSE_ID, name: warehouse.name, createdAt: warehouse.createdAt },
    });
    const ownList = answering(page([warehouse]));
    const ownStock = answering(page([item]));
    expect((await withFetch(ownList.impl, () => fetchWarehouses(switched))).kind).toBe('OK');
    expect((await withFetch(ownStock.impl, () => fetchStock(switched, WAREHOUSE_ID))).kind).toBe(
      'OK',
    );
  });

  it.each(['ORG_OTHER', undefined])(
    'discards mixed pages and detail for owner %s',
    async (organizationId) => {
      const list = answering(
        page([WAREHOUSE, { ...WAREHOUSE, id: 'WHS_OTHER', organizationId }], 'private'),
      );
      const detail = answering({ ...WAREHOUSE, organizationId });
      const stock = answering(
        page([STOCK_ITEM, { ...STOCK_ITEM, id: 'SKI_OTHER', organizationId }], 'private'),
      );
      expect(await withFetch(list.impl, () => fetchWarehouses(SESSION, 'prev'))).toEqual(malformed);
      expect(await withFetch(detail.impl, () => fetchWarehouse(SESSION, WAREHOUSE_ID))).toEqual(
        malformed,
      );
      expect(await withFetch(stock.impl, () => fetchStock(SESSION, WAREHOUSE_ID, 'prev'))).toEqual(
        malformed,
      );
    },
  );

  it('rejects another warehouse of the same organization in detail or on a stock page', async () => {
    const warehouseId = 'WHS_OTHER';
    const detail = answering({ ...WAREHOUSE, id: warehouseId });
    const stock = answering(
      page([STOCK_ITEM, { ...STOCK_ITEM, id: 'SKI_OTHER', warehouseId }], 'private'),
    );
    expect(await withFetch(detail.impl, () => fetchWarehouse(SESSION, WAREHOUSE_ID))).toEqual(
      malformed,
    );
    expect(await withFetch(stock.impl, () => fetchStock(SESSION, WAREHOUSE_ID))).toEqual(malformed);
  });
});

describe('reading warehouses', () => {
  it('keeps only what is rendered: no coordinates, organization id or version', async () => {
    const { impl } = answering(page([WAREHOUSE]));
    const result = await withFetch(impl, () => fetchWarehouses(SESSION));

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('ORG_OWNER');
    expect(serialized).not.toContain('latitude');
    expect(serialized).not.toContain('version');
    expect(result.kind === 'OK' && result.data.items[0]?.name).toBe('انبار مرکزی');
  });

  it('asks for a page of the caller’s warehouses and follows the cursor', async () => {
    const { impl, urls } = answering(page([WAREHOUSE], 'WHS_NEXT'));
    const result = await withFetch(impl, () => fetchWarehouses(SESSION, 'WHS_PREV'));

    expect(urls[0]).toBe('http://gateway.test:3000/v1/warehouses?limit=20&cursor=WHS_PREV');
    expect(result.kind === 'OK' && result.data.nextCursor).toBe('WHS_NEXT');

    const bare = answering(page([]));
    await withFetch(bare.impl, () => fetchWarehouses(SESSION));
    expect(bare.urls[0]).toBe('http://gateway.test:3000/v1/warehouses?limit=20');
  });

  it('projects only the pinned tenant’s warehouse even when the token is active elsewhere', async () => {
    const session = {
      ...SESSION,
      accessToken: actingAccessToken('ORG_OTHER', ['OPERATOR'], {
        org_ids: ['ORG_OTHER', 'ORG_OWNER'],
        org_roles: ['ORG_OTHER:OPERATOR', 'ORG_OWNER:OPERATOR'],
      }),
    };
    const summary = { id: WAREHOUSE_ID, name: WAREHOUSE.name, createdAt: WAREHOUSE.createdAt };
    const list = answering(page([WAREHOUSE]));
    const detail = answering(WAREHOUSE);
    expect(await withFetch(list.impl, () => fetchWarehouses(session))).toStrictEqual({
      kind: 'OK',
      data: page([summary]),
    });
    expect(await withFetch(detail.impl, () => fetchWarehouse(session, WAREHOUSE_ID))).toStrictEqual(
      {
        kind: 'OK',
        data: summary,
      },
    );
    const sources = await withFetch(list.impl, () =>
      Promise.all(readOperationalSearchSources(session, new Set(['/inventory']))),
    );
    expect(sources).toMatchObject([
      {
        entries: [{ title: WAREHOUSE.name, identifier: WAREHOUSE_ID }],
        coverage: { group: 'warehouse', state: 'READY', count: 1 },
      },
    ]);
  });

  it.each([
    { reason: 'missing tenant', items: [{ ...WAREHOUSE, organizationId: undefined }] },
    { reason: 'null tenant', items: [{ ...WAREHOUSE, organizationId: null }] },
    { reason: 'foreign tenant', items: [OTHER_WAREHOUSE] },
    { reason: 'mixed tenants', items: [WAREHOUSE, OTHER_WAREHOUSE] },
  ])('withholds the entire page and search links for $reason', async ({ items }) => {
    const { impl } = answering(page(items, 'CUR_PRIVATE'));
    const result = await withFetch(impl, () => fetchWarehouses(SESSION));
    const sources = await withFetch(impl, () =>
      Promise.all(readOperationalSearchSources(SESSION, new Set(['/inventory']))),
    );
    expect(result).toStrictEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
    expect(sources).toMatchObject([
      {
        entries: [],
        coverage: { group: 'warehouse', state: 'UNAVAILABLE', count: 0, limited: false },
      },
    ]);
    const serialized = JSON.stringify(sources);
    for (const { id, name } of items) {
      expect(serialized).not.toContain(id);
      expect(serialized).not.toContain(name);
    }
    expect(serialized).not.toContain('CUR_PRIVATE');
  });

  it.each([
    { reason: 'missing tenant', body: { ...WAREHOUSE, organizationId: undefined } },
    { reason: 'null tenant', body: { ...WAREHOUSE, organizationId: null } },
    { reason: 'foreign tenant', body: { ...OTHER_WAREHOUSE, id: WAREHOUSE_ID } },
    { reason: 'substituted ID', body: { ...OTHER_WAREHOUSE, organizationId: 'ORG_OWNER' } },
  ])('rejects warehouse detail with $reason', async ({ body }) => {
    const { impl } = answering(body);
    const result = await withFetch(impl, () => fetchWarehouse(SESSION, WAREHOUSE_ID));
    expect(result).toStrictEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
  });

  it('makes no warehouse request without a tenant pin', async () => {
    const session = { ...SESSION, organizationId: null, accessToken: actingAccessToken(null) };
    const { impl, urls } = answering(WAREHOUSE);
    await expect(withFetch(impl, () => fetchWarehouses(session))).rejects.toThrow(
      NoActingOrganization,
    );
    await expect(withFetch(impl, () => fetchWarehouse(session, WAREHOUSE_ID))).rejects.toThrow(
      NoActingOrganization,
    );
    expect(readOperationalSearchSources(session, new Set(['/inventory']))).toEqual([]);
    expect(tenantCredential).not.toHaveBeenCalled();
    expect(urls).toEqual([]);
  });

  it('encodes the id into the path', async () => {
    const id = 'WHS/x?y';
    const { impl, urls } = answering({ ...WAREHOUSE, id });
    const result = await withFetch(impl, () => fetchWarehouse(SESSION, id));
    expect(urls[0]).toBe('http://gateway.test:3000/v1/warehouses/WHS%2Fx%3Fy');
    expect(result.kind).toBe('OK');
  });

  it('refuses an encoded traversal before sending a warehouse request', async () => {
    const { impl, urls } = answering(WAREHOUSE);
    const result = await withFetch(impl, () => fetchWarehouse(SESSION, '../x?y'));
    expect(result).toStrictEqual({ kind: 'FORBIDDEN' });
    expect(urls).toEqual([]);
  });

  it.each(['createdAt'] as const)('refuses a malformed or missing %s', async (field) => {
    for (const bad of ['UPSTREAM_INVALID_TIMESTAMP', '', '2026-09-20', '2026-09-20T08:00:00']) {
      const { impl } = answering(page([{ ...WAREHOUSE, [field]: bad }]));
      const result = await withFetch(impl, () => fetchWarehouses(SESSION));
      expect(result.kind).toBe('MALFORMED');
      expect(JSON.stringify(result)).not.toContain('UPSTREAM_INVALID');
    }
    const without = Object.fromEntries(Object.entries(WAREHOUSE).filter(([k]) => k !== field));
    const missing = answering(page([without]));
    expect((await withFetch(missing.impl, () => fetchWarehouses(SESSION))).kind).toBe('MALFORMED');
  });

  it('refuses a warehouse without a name', async () => {
    const { impl } = answering(page([{ ...WAREHOUSE, name: 7 }]));
    expect((await withFetch(impl, () => fetchWarehouses(SESSION))).kind).toBe('MALFORMED');
  });
});

describe('reading stock', () => {
  it('finds a product beyond page one by filtering at the gateway before pagination', async () => {
    const rows = [
      ...Array.from({ length: 20 }, (_, i) => ({
        ...STOCK_ITEM,
        id: `SKI_${i}`,
        productId: `PRD_${i}`,
      })),
      STOCK_ITEM,
    ];
    const urls: string[] = [];
    const result = await withFetch(
      async (url) => {
        urls.push(String(url));
        const params = new URL(String(url)).searchParams;
        const product = params.get('productId');
        const matching = rows.filter((row) => !product || row.productId === product);
        return Response.json(page(matching.slice(0, Number(params.get('limit')))));
      },
      () => fetchStock(SESSION, WAREHOUSE_ID, 'SKI_OLD', STOCK_ITEM.productId),
    );
    expect(urls).toEqual([
      `http://gateway.test:3000/v1/stock?limit=20&warehouseId=${WAREHOUSE_ID}&productId=${STOCK_ITEM.productId}`,
    ]);
    expect(result).toMatchObject({ kind: 'OK', data: { items: [{ id: STOCK_ITEM.id }] } });
  });

  it('rejects the entire balance response when another product is included', async () => {
    const { impl } = answering(
      page([STOCK_ITEM, { ...STOCK_ITEM, productId: 'PRD_OTHER' }], 'private'),
    );
    const result = await withFetch(impl, () =>
      fetchStock(SESSION, WAREHOUSE_ID, undefined, STOCK_ITEM.productId),
    );
    expect(result.kind).toBe('MALFORMED');
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('asks for one warehouse’s items, with the cursor when there is one', async () => {
    const { impl, urls } = answering(page([STOCK_ITEM], 'SKI_NEXT'));
    const result = await withFetch(impl, () => fetchStock(SESSION, WAREHOUSE_ID, 'SKI_PREV'));

    expect(urls[0]).toBe(
      `http://gateway.test:3000/v1/stock?limit=20&warehouseId=${WAREHOUSE_ID}&cursor=SKI_PREV`,
    );
    expect(result.kind === 'OK' && result.data.nextCursor).toBe('SKI_NEXT');
  });

  it('keeps the service’s three figures as they arrived, without recomputing available', async () => {
    // available ≠ on hand − reserved on purpose: the portal shows the service's figure.
    const odd = { ...STOCK_ITEM, onHandQuantity: 10, reservedQuantity: 4, availableQuantity: 5 };
    const { impl } = answering(page([odd]));
    const result = await withFetch(impl, () => fetchStock(SESSION, WAREHOUSE_ID));

    expect(result.kind === 'OK' && result.data.items[0]).toMatchObject({
      onHandQuantity: 10,
      reservedQuantity: 4,
      availableQuantity: 5,
    });
  });

  it('keeps only what is rendered: no organization id, version or creation time', async () => {
    const { impl } = answering(page([STOCK_ITEM]));
    const result = await withFetch(impl, () => fetchStock(SESSION, WAREHOUSE_ID));

    const serialized = JSON.stringify(result);
    expect(result.kind).toBe('OK');
    expect(serialized).not.toContain(STOCK_ITEM.organizationId);
    expect(serialized).not.toContain('"organizationId"');
    expect(serialized).not.toContain('"version"');
    expect(serialized).not.toContain('createdAt');
  });

  it.each(['onHandQuantity', 'reservedQuantity', 'availableQuantity'] as const)(
    'refuses %s that is not a whole non-negative number within the stored range',
    async (field) => {
      for (const bad of [1.5, -1, 2_147_483_648, '12', null, Number.NaN]) {
        const { impl } = answering(page([{ ...STOCK_ITEM, [field]: bad }]));
        const result = await withFetch(impl, () => fetchStock(SESSION, WAREHOUSE_ID));
        expect(result.kind).toBe('MALFORMED');
      }
      const without = Object.fromEntries(Object.entries(STOCK_ITEM).filter(([k]) => k !== field));
      const missing = answering(page([without]));
      expect((await withFetch(missing.impl, () => fetchStock(SESSION, WAREHOUSE_ID))).kind).toBe(
        'MALFORMED',
      );
    },
  );

  it('accepts the largest stored quantity and zero', async () => {
    const edge = {
      ...STOCK_ITEM,
      onHandQuantity: 2_147_483_647,
      reservedQuantity: 0,
      availableQuantity: 2_147_483_647,
    };
    const { impl } = answering(page([edge]));
    expect((await withFetch(impl, () => fetchStock(SESSION, WAREHOUSE_ID))).kind).toBe('OK');
  });

  it.each(['updatedAt'] as const)('refuses a malformed %s', async (field) => {
    const { impl } = answering(page([{ ...STOCK_ITEM, [field]: 'UPSTREAM_INVALID_TIMESTAMP' }]));
    const result = await withFetch(impl, () => fetchStock(SESSION, WAREHOUSE_ID));
    expect(result.kind).toBe('MALFORMED');
    expect(JSON.stringify(result)).not.toContain('UPSTREAM_INVALID');
  });
});

const MOVEMENT = {
  id: 'MOV_1',
  stockItemId: STOCK_ITEM.id,
  warehouseId: WAREHOUSE_ID,
  type: 'RECEIPT',
  onHandDelta: 1,
  reservedDelta: 0,
  onHandAfter: 1,
  reservedAfter: 0,
  itemVersion: 1,
  createdAt: WAREHOUSE.createdAt,
  createdBy: 'USR_PRIVATE',
};

const INCOMING = {
  id: 'SHP_1',
  organizationId: OTHER_WAREHOUSE.organizationId,
  originWarehouseId: OTHER_WAREHOUSE.id,
  consigneeOrganizationId: WAREHOUSE.organizationId,
  status: 'CREATED',
  createdAt: WAREHOUSE.createdAt,
  version: 1,
};
const UNRELATED = { ...INCOMING, consigneeOrganizationId: 'ORG_THIRD' };
const OUTGOING = {
  ...INCOMING,
  organizationId: WAREHOUSE.organizationId,
  originWarehouseId: WAREHOUSE_ID,
  consigneeOrganizationId: OTHER_WAREHOUSE.organizationId,
};
const TRACKING = {
  shipmentId: INCOMING.id,
  originWarehouseId: INCOMING.originWarehouseId,
  consigneeOrganizationId: INCOMING.consigneeOrganizationId,
  status: INCOMING.status,
  events: [],
};

describe('order shipment routing', () => {
  const order = {
    id: 'ORD_01J0000000000000000000000A',
    buyerOrganizationId: INCOMING.consigneeOrganizationId,
    supplierOrganizationId: INCOMING.organizationId,
  };
  const shipment = {
    ...INCOMING,
    id: 'SHP_01J0000000000000000000000A',
    orderReference: order.id,
    dispatchedAt: null,
    deliveredAt: null,
  };
  const buyer = order.buyerOrganizationId;
  const supplier = order.supplierOrganizationId;
  const third = UNRELATED.consigneeOrganizationId;
  // The token stays active at the supplier even when the session switches organizations.
  const accessToken = actingAccessToken(supplier, [], {
    org_ids: [buyer, supplier, third],
    org_roles: [`${buyer}:PROCUREMENT_USER`, `${supplier}:OPERATOR`, `${third}:OPERATOR`],
  });

  it.each([
    { organizationId: buyer, side: 'consignee' },
    { organizationId: supplier, side: 'origin' },
  ])('reads only the pinned party’s $side shipments', async ({ organizationId, side }) => {
    const session = { ...SESSION, organizationId, accessToken };
    const { impl, urls } = answering(page([shipment]));
    const tenants: (string | null)[] = [];
    const result = await withFetch(
      (url, init) => {
        tenants.push(new Headers(init?.headers).get('x-organization-id'));
        return impl(url, init);
      },
      () => readOrderShipments(session, order),
    );
    expect(urls).toEqual([
      `${ENV.API_GATEWAY_URL}/v1/shipments?limit=20&side=${side}&orderReference=${order.id}`,
    ]);
    expect(tenants).toEqual([organizationId]);
    expect(result).toMatchObject({
      complete: true,
      items: [{ id: shipment.id, status: shipment.status }],
    });
  });

  const dispatched = {
    ...shipment,
    status: 'DISPATCHED',
    dispatchedAt: WAREHOUSE.updatedAt,
    version: 2,
  };
  const anotherOrder = { ...order, id: 'ORD_01J0000000000000000000000B' };

  it.each([
    { organizationId: buyer, side: 'consignee', foreign: { organizationId: third } },
    { organizationId: supplier, side: 'origin', foreign: { consigneeOrganizationId: third } },
  ])(
    'finds an older $side dispatch past five unrelated pages and skips a foreign counterparty',
    async ({ organizationId, side, foreign }) => {
      const session = { ...SESSION, organizationId, accessToken };
      // Over five pages of other orders, then one page with the same opaque reference
      // but a different counterparty. Only the oldest dispatch belongs to this order.
      const newer = Array.from({ length: 6 * SHIPMENTS_PER_PAGE + 1 }, (_, i) => ({
        ...shipment,
        id: `SHP_02J${String(i).padStart(23, '0')}`,
        ...(i < SHIPMENTS_PER_PAGE ? foreign : { orderReference: anotherOrder.id }),
      })).reverse();
      const rows = [...newer, dispatched];
      const requests: string[] = [];
      const result = await withFetch(
        (url) => {
          const { searchParams, search } = new URL(String(url));
          requests.push(search);
          const reference = searchParams.get('orderReference');
          const cursor = searchParams.get('cursor');
          const candidates = rows.filter(
            (row) =>
              (!reference || row.orderReference === reference) && (!cursor || row.id < cursor),
          );
          const items = candidates.slice(0, SHIPMENTS_PER_PAGE);
          return answering(
            page(items, candidates.length > items.length ? items.at(-1)?.id : null),
          ).impl(url);
        },
        () => readOrderShipments(session, order),
      );
      const filter = `?limit=20&side=${side}&orderReference=${order.id}`;
      expect(requests).toEqual([filter, `${filter}&cursor=${newer.at(-1)?.id}`]);
      expect(result).toEqual({
        complete: true,
        items: [
          {
            id: dispatched.id,
            status: dispatched.status,
            href: expect.stringContaining(dispatched.id),
          },
        ],
      });
    },
  );

  it('keeps one shared read for the multi-order list', async () => {
    const session = { ...SESSION, organizationId: buyer, accessToken };
    const { impl, urls } = answering(page([shipment]));
    const batch = await withFetch(impl, () =>
      readOrderShipmentBatch(session, [order, anotherOrder], 'consignee'),
    );
    expect(urls).toEqual([`${ENV.API_GATEWAY_URL}/v1/shipments?limit=20&side=consignee`]);
    expect(batch?.get(order.id)?.items).toHaveLength(1);
    expect(batch?.get(anotherOrder.id)).toEqual({ complete: true, items: [] });
  });

  it.each([
    {
      reason: 'foreign consignee',
      body: page([
        {
          ...shipment,
          id: 'SHP_01J0000000000000000000000B',
          consigneeOrganizationId: third,
        },
      ]),
      status: 200,
    },
    { reason: 'outage', body: {}, status: 503 },
  ])('discards earlier evidence on a later $reason', async ({ body, status }) => {
    const session = { ...SESSION, organizationId: buyer, accessToken };
    const first = answering(page([dispatched], 'next'));
    const second = answering(body, status);
    const result = await withFetch(
      (url) => (first.urls.length ? second : first).impl(url),
      () => readOrderShipments(session, order),
    );
    expect(second.urls).toHaveLength(1);
    expect(result).toEqual({ complete: false, items: [] });
  });

  it.each([403, 404])('withholds the shipment list on a %s response', async (status) => {
    const session = { ...SESSION, organizationId: buyer, accessToken };
    const { impl } = answering({}, status);
    expect(await withFetch(impl, () => readOrderShipments(session, order))).toBeNull();
  });

  it('rejects a malformed order reference before reading shipments', async () => {
    const session = { ...SESSION, organizationId: buyer, accessToken };
    const { impl, urls } = answering(page([]));
    const invalid = { ...order, id: order.id + '&side=origin' };
    expect(await withFetch(impl, () => readOrderShipments(session, invalid))).toBeNull();
    expect(urls).toEqual([]);
  });

  it('keeps a bounded filtered read incomplete while the order has more pages', async () => {
    const session = { ...SESSION, organizationId: supplier, accessToken };
    let reads = 0;
    const result = await withFetch(
      (url) => answering(page(reads === 0 ? [dispatched] : [], `next-${++reads}`)).impl(url),
      () => readOrderShipments(session, order),
    );
    expect(reads).toBe(5);
    expect(result).toMatchObject({ complete: false, items: [{ id: dispatched.id }] });
  });

  it.each([
    { reason: 'unrelated organization', organizationId: third, accessToken },
    { reason: 'no organization', organizationId: null, accessToken },
    { reason: 'lost membership', organizationId: buyer, accessToken: actingAccessToken(supplier) },
    {
      reason: 'buyer without incoming access',
      organizationId: buyer,
      accessToken: actingAccessToken(buyer),
    },
  ])('makes no upstream read for $reason', async ({ organizationId, accessToken }) => {
    const { impl, urls } = answering(page([shipment]));
    const session = { ...SESSION, organizationId, accessToken };
    expect(await withFetch(impl, () => readOrderShipments(session, order))).toBeNull();
    expect(tenantCredential).not.toHaveBeenCalled();
    expect(urls).toEqual([]);
  });
});

describe('inventory response binding', () => {
  const withheld = { kind: 'MALFORMED', correlationId: expect.any(String) };
  // Q-113: exercise response binding with a reader allowed on both sides by default.
  const admin: WebSession = {
    ...SESSION,
    accessToken: actingAccessToken(SESSION.organizationId, ['ORGANIZATION_ADMIN']),
  };

  it('allows a configured warehouse reader without the operator role', async () => {
    const { impl } = answering(page([WAREHOUSE]));
    expect(await withFetch(impl, () => fetchWarehouses(admin))).toMatchObject({
      kind: 'OK',
      data: { items: [{ id: WAREHOUSE_ID }] },
    });
  });

  it.each([
    ['consignee only', actingAccessToken('ORG_OWNER', ['PROCUREMENT_USER'])],
    ['auditor', actingAccessToken('ORG_OWNER', ['AUDITOR', 'OPERATOR'])],
    [
      'platform admin',
      actingAccessToken('ORG_OWNER', ['OPERATOR'], {
        realm_access: { roles: ['SYSTEM_ADMIN'] },
      }),
    ],
    [
      'operator elsewhere',
      actingAccessToken('ORG_OTHER', ['OPERATOR'], {
        org_ids: ['ORG_OWNER', 'ORG_OTHER'],
        org_roles: ['ORG_OWNER:SUPPLIER', 'ORG_OTHER:OPERATOR'],
      }),
    ],
  ])('blocks warehouse reads before dispatch for %s', async (_role, accessToken) => {
    const session = { ...SESSION, accessToken };
    const { impl, urls } = answering(page([]));
    const results = await withFetch(impl, () =>
      Promise.all([
        fetchWarehouses(session),
        fetchWarehouse(session, WAREHOUSE_ID),
        fetchStock(session, WAREHOUSE_ID),
        fetchMovements(session, WAREHOUSE_ID),
      ]),
    );
    expect(urls).toEqual([]);
    expect(tenantCredential).not.toHaveBeenCalled();
    for (const result of results) expect(result).toStrictEqual({ kind: 'FORBIDDEN' });
  });

  it.each([
    { reason: 'foreign tenant', change: { organizationId: OTHER_WAREHOUSE.organizationId } },
    { reason: 'missing tenant', change: { organizationId: undefined } },
    { reason: 'different warehouse', change: { warehouseId: OTHER_WAREHOUSE.id } },
  ])('withholds the whole stock page for $reason', async ({ change }) => {
    const row = { ...STOCK_ITEM, id: 'SKI_2', ...change };
    const { impl } = answering(page([STOCK_ITEM, row], 'CUR_PRIVATE'));
    expect(await withFetch(impl, () => fetchStock(SESSION, WAREHOUSE_ID))).toStrictEqual(withheld);
  });

  it.each([
    { warehouseId: OTHER_WAREHOUSE.id },
    { warehouseId: undefined },
    { organizationId: OTHER_WAREHOUSE.organizationId },
  ])('withholds the whole movement page for %j', async (change) => {
    const row = { ...MOVEMENT, id: 'MOV_2', ...change };
    const { impl } = answering(page([MOVEMENT, row], 'CUR_PRIVATE'));
    expect(await withFetch(impl, () => fetchMovements(SESSION, WAREHOUSE_ID))).toStrictEqual(
      withheld,
    );
  });

  it('limits filters to the acting organization and never treats denied input as omitted', () => {
    const recipient = {
      ...SESSION,
      accessToken: actingAccessToken(SESSION.organizationId, ['PROCUREMENT_USER']),
    };
    expect(shipmentFilter(SESSION, 'consignee')).toEqual({ sides: ['origin'], side: null });
    expect(shipmentFilter(recipient, 'origin')).toEqual({ sides: ['consignee'], side: null });
    expect(shipmentFilter(admin, undefined)).toStrictEqual({
      sides: ['consignee', 'origin'],
      side: undefined,
    });
    expect(shipmentFilter(admin, ['origin', 'origin']).side).toBeNull();
    const restricted = {
      ...SESSION,
      accessToken: actingAccessToken(SESSION.organizationId, ['ORGANIZATION_ADMIN', 'AUDITOR']),
    };
    expect(shipmentFilter(restricted, undefined)).toEqual({ sides: [], side: null });
  });

  it.each(['origin', 'consignee'] as const)(
    'binds the second %s page to its side, including the cursor',
    async (side) => {
      const row = side === 'origin' ? OUTGOING : INCOMING;
      const opposite = side === 'origin' ? INCOMING : OUTGOING;
      const first = answering(page([row], row.id));
      const result = await withFetch(first.impl, () => fetchShipments(admin, { side }));
      if (result.kind !== 'OK' || !result.data.nextCursor)
        throw new Error('Expected shipment cursor');
      const query = { side, cursor: result.data.nextCursor };
      const delivery = {
        ...row,
        id: 'SHP_2',
        status: 'DELIVERED',
        dispatchedAt: '2026-09-20T08:00:00.000Z',
        deliveredAt: '2026-09-21T08:00:00.000Z',
      };
      const second = answering(page([delivery]));
      expect(await withFetch(second.impl, () => fetchShipments(admin, query))).toMatchObject({
        kind: 'OK',
        data: page([delivery]),
      });
      expect(second.urls).toEqual([
        `http://gateway.test:3000/v1/shipments?limit=20&side=${side}&cursor=${row.id}`,
      ]);
      const mixed = answering(page([delivery, opposite], 'CUR_PRIVATE'));
      expect(await withFetch(mixed.impl, () => fetchShipments(admin, query))).toStrictEqual(
        withheld,
      );
    },
  );

  it('allows the recipient to read incoming shipments and tracking without extra fields', async () => {
    const { impl } = answering(page([INCOMING]));
    expect(await withFetch(impl, () => fetchShipments(admin, { side: 'consignee' }))).toMatchObject(
      {
        kind: 'OK',
        data: { items: [INCOMING] },
      },
    );
    const detail = await withFetch(answering(INCOMING).impl, () =>
      fetchShipment(admin, INCOMING.id),
    );
    expect(detail).toMatchObject({ kind: 'OK', data: INCOMING });
    if (detail.kind !== 'OK') throw new Error('Expected incoming shipment');
    const tracking = answering(TRACKING);
    expect(
      await withFetch(tracking.impl, () => fetchShipmentTracking(admin, INCOMING.id, detail.data)),
    ).toStrictEqual({
      kind: 'OK',
      data: { shipmentId: INCOMING.id, status: INCOMING.status, events: [] },
    });
    expect(tracking.urls).toEqual([
      `http://gateway.test:3000/v1/shipments/${INCOMING.id}/tracking`,
    ]);
  });

  it('withholds incoming shipments and tracking from an OPERATOR by default', async () => {
    const { impl } = answering(page([INCOMING], 'CUR_PRIVATE'));
    expect(
      await withFetch(impl, () => fetchShipments(SESSION, { side: 'consignee' })),
    ).toStrictEqual(withheld);
    expect(
      await withFetch(answering(INCOMING).impl, () => fetchShipment(SESSION, INCOMING.id)),
    ).toStrictEqual(withheld);
    expect(
      await withFetch(answering(TRACKING).impl, () =>
        fetchShipmentTracking(SESSION, INCOMING.id, INCOMING),
      ),
    ).toStrictEqual({ kind: 'NOT_FOUND' });
  });

  it('withholds all rows and the cursor when a third party shipment slips in', async () => {
    const { impl } = answering(page([INCOMING, { ...UNRELATED, id: 'SHP_2' }], 'CUR_PRIVATE'));
    expect(await withFetch(impl, () => fetchShipments(admin))).toStrictEqual(withheld);
  });

  it.each(['origin', 'consignee'] as const)(
    'enforces the original %s filter even if changed in flight',
    async (side) => {
      const { impl } = answering(page([side === 'origin' ? INCOMING : OUTGOING]));
      const query = { side };
      const result = await withFetch(impl, () => {
        const pending = fetchShipments(admin, query);
        query.side = side === 'origin' ? 'consignee' : 'origin';
        return pending;
      });
      expect(result).toStrictEqual(withheld);
    },
  );

  it.each([UNRELATED, { ...INCOMING, id: 'SHP_2' }])(
    'rejects unauthorized or substituted shipment %#',
    async (body) => {
      expect(
        await withFetch(answering(body).impl, () => fetchShipment(admin, INCOMING.id)),
      ).toStrictEqual(withheld);
    },
  );

  it.each([
    { shipmentId: 'SHP_2' },
    { consigneeOrganizationId: undefined },
    { originWarehouseId: '' },
    {
      organizationId: UNRELATED.organizationId,
      consigneeOrganizationId: UNRELATED.consigneeOrganizationId,
    },
  ])('rejects unbound tracking for %j', async (change) => {
    const { impl } = answering({ ...TRACKING, ...change });
    expect(
      await withFetch(impl, () => fetchShipmentTracking(admin, INCOMING.id, INCOMING)),
    ).toStrictEqual(withheld);
  });

  it.each([
    {
      name: 'warehouse',
      body: { ...WAREHOUSE, organizationId: OTHER_WAREHOUSE.organizationId },
      read: (session: WebSession) => fetchWarehouse(session, WAREHOUSE_ID),
    },
    {
      name: 'stock',
      body: page([{ ...STOCK_ITEM, organizationId: OTHER_WAREHOUSE.organizationId }]),
      read: (session: WebSession) => fetchStock(session, WAREHOUSE_ID),
    },
    {
      name: 'shipment list',
      body: page([UNRELATED]),
      read: (session: WebSession) => fetchShipments(session),
    },
    {
      name: 'shipment detail',
      body: UNRELATED,
      read: (session: WebSession) => fetchShipment(session, INCOMING.id),
    },
  ])('rejects the new tenant’s $name if the session switches in flight', async ({ body, read }) => {
    const session = { ...admin };
    const result = await withFetch<unknown>(answering(body).impl, () => {
      const pending = read(session);
      session.organizationId = OTHER_WAREHOUSE.organizationId;
      session.accessToken = actingAccessToken(session.organizationId, ['ORGANIZATION_ADMIN']);
      return pending;
    });
    expect(result).toStrictEqual(withheld);
  });

  it.each([
    ['membership', actingAccessToken(OTHER_WAREHOUSE.organizationId)],
    [
      'last role',
      actingAccessToken(OTHER_WAREHOUSE.organizationId, ['OPERATOR'], {
        org_ids: [WAREHOUSE.organizationId, OTHER_WAREHOUSE.organizationId],
      }),
    ],
  ])('makes no inventory request when the pin loses its %s', async (_reason, accessToken) => {
    const session = { ...SESSION, accessToken };
    const { impl, urls } = answering(INCOMING);
    await expect(withFetch(impl, () => fetchWarehouses(session))).rejects.toThrow(
      UnresolvedSessionOrganization,
    );
    expect(tenantCredential).not.toHaveBeenCalled();
    await expect(withFetch(impl, () => fetchShipments(session))).rejects.toThrow(
      UnresolvedSessionOrganization,
    );
    await expect(withFetch(impl, () => fetchShipment(session, INCOMING.id))).rejects.toThrow(
      UnresolvedSessionOrganization,
    );
    await expect(
      withFetch(impl, () => fetchShipmentTracking(session, INCOMING.id)),
    ).rejects.toThrow(UnresolvedSessionOrganization);
    await expect(
      withFetch(impl, () => fetchShipmentTracking(session, INCOMING.id, INCOMING)),
    ).rejects.toThrow(UnresolvedSessionOrganization);
    expect(urls).toEqual([]);
  });
});

describe.each([
  { name: 'shipment list', read: () => fetchShipments(SESSION) },
  { name: 'shipment detail', read: () => fetchShipment(SESSION, OUTGOING.id) },
  { name: 'shipment tracking', read: () => fetchShipmentTracking(SESSION, OUTGOING.id, OUTGOING) },
])('$name gateway failures', ({ read }) => {
  it.each([
    [200, { kind: 'MALFORMED' }],
    [502, { kind: 'UNAVAILABLE', status: 502 }],
    [401, { kind: 'UNAVAILABLE', status: 401 }],
    [403, { kind: 'FORBIDDEN' }],
    [404, { kind: 'NOT_FOUND' }],
  ] as const)('handles unreadable JSON on HTTP %i', async (status, expected) => {
    const correlationIds: (string | null)[] = [];
    const result = await withFetch<unknown>(async (_url, init) => {
      correlationIds.push(new Headers(init?.headers).get('x-correlation-id'));
      return new Response('{"correlationId":"sample-untrusted-id","private":"sample', {
        status,
        headers: { 'content-type': 'application/json', 'x-correlation-id': 'sample-untrusted-id' },
      });
    }, read);
    expect(correlationIds).toEqual([expect.stringMatching(/\S/)]);
    expect(result).toStrictEqual(
      expected.kind === 'FORBIDDEN' || expected.kind === 'NOT_FOUND'
        ? expected
        : { ...expected, correlationId: correlationIds[0] },
    );
  });

  it('keeps transport failures retryable without exposing the cause', async () => {
    const result = await withFetch<unknown>(async () => {
      throw new TypeError('sample-private-transport-detail');
    }, read);
    expect(result).toStrictEqual({
      kind: 'UNAVAILABLE',
      status: 503,
      correlationId: expect.any(String),
    });
  });
});

describe('what the service answers instead', () => {
  it.each([
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
    [503, 'UNAVAILABLE'],
  ])('maps a %i to %s on every read, carrying no raw service text', async (status, kind) => {
    const body = { code: 'X', message: 'raw service text', correlationId: 'c' };
    const reads: (() => Promise<{ kind: string }>)[] = [
      () => fetchWarehouses(SESSION),
      () => fetchWarehouse(SESSION, WAREHOUSE_ID),
      () => fetchStock(SESSION, WAREHOUSE_ID),
      () => fetchMovements(SESSION, WAREHOUSE_ID),
      () => fetchShipments(SESSION),
      () => fetchShipment(SESSION, INCOMING.id),
      () => fetchShipmentTracking(SESSION, INCOMING.id),
    ];
    for (const run of reads) {
      const { impl } = answering(body, status);
      const result = await withFetch(impl, run);
      expect(result.kind).toBe(kind);
      expect(JSON.stringify(result)).not.toContain('raw service text');
    }
  });

  it('treats a body that does not match the schema as malformed', async () => {
    const { impl } = answering({ items: 'nope' });
    expect((await withFetch(impl, () => fetchWarehouses(SESSION))).kind).toBe('MALFORMED');
    expect((await withFetch(impl, () => fetchStock(SESSION, WAREHOUSE_ID))).kind).toBe('MALFORMED');
  });
});
