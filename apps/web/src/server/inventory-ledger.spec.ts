/**
 * @jest-environment node
 */
import {
  fetchMovements,
  fetchShipment,
  fetchShipmentTracking,
  fetchShipments,
  matchesShipmentRequest,
} from './inventory';
import type { WebSession } from './session';
import { actingAccessToken } from '@/test/session-token';

// Each role fixture represents a separate server boot. Parse its configuration
// without reusing the first test's process-wide role cache.
jest.mock('./env', () => {
  const actual = jest.requireActual<typeof import('./env')>('./env');
  return { ...actual, webServerEnv: actual.loadWebServerEnv };
});

/**
 * Reading the ledger and the shipments: what is kept (and what is not — a
 * user id never travels into a page), the query each read asks, and the
 * outcomes a degraded service or a stranger's id become.
 */

const SESSION = {
  subject: 'USR_1',
  username: 'owner',
  organizationId: 'ORG_OWNER',
  accessToken: actingAccessToken('ORG_OWNER'),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
} satisfies WebSession;

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    WEB_INVENTORY_ROLES: 'OPERATOR',
    WEB_INVENTORY_READER_ROLES: 'DRIVER',
    INVENTORY_CONSIGNEE_READER_ROLES: 'PROCUREMENT_USER, ORGANIZATION_ADMIN',
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

function answering(body: unknown, status = 200) {
  const urls: string[] = [];
  const impl = (async (url: RequestInfo | URL) => {
    urls.push(String(url));
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', 'x-correlation-id': 'corr-1' },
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

const ULID = '01HZZZZZZZZZZZZZZZZZZZZZZZ';
const WAREHOUSE_ID = `WHS_${ULID}`;
const SHIPMENT_ID = `SHP_${ULID}`;

const MOVEMENT = {
  id: 'MOV_1',
  stockItemId: `SKI_${ULID}`,
  warehouseId: WAREHOUSE_ID,
  type: 'ADJUSTMENT',
  onHandDelta: -5,
  reservedDelta: 0,
  onHandAfter: 115,
  reservedAfter: 20,
  itemVersion: 4,
  reservationId: null,
  sourceReference: `ADJ_${ULID}`,
  createdAt: '2026-09-20T08:00:00.000Z',
  createdBy: 'USR_SECRET_PERSON',
};

const SHIPMENT = {
  id: SHIPMENT_ID,
  organizationId: 'ORG_OWNER',
  originWarehouseId: WAREHOUSE_ID,
  consigneeOrganizationId: 'ORG_CONSIGNEE',
  orderReference: null,
  status: 'CREATED',
  legs: [{ sequence: 1, carrierName: 'باربری', carrierReference: null }],
  createdAt: '2026-09-19T08:00:00.000Z',
  dispatchedAt: null,
  deliveredAt: null,
  updatedAt: '2026-09-19T08:00:00.000Z',
  version: 1,
};

describe('the ledger', () => {
  it('asks for the warehouse’s movements, keeps the figures and reduces the actor to "by the service or not"', async () => {
    const { impl, urls } = answering({ items: [MOVEMENT], nextCursor: 'MOV_0', hasMore: true });
    const result = await withFetch(impl, () => fetchMovements(SESSION, WAREHOUSE_ID, 'c1'));
    expect(urls[0]).toBe(
      `http://gateway.test:3000/v1/stock/movements?limit=20&warehouseId=${WAREHOUSE_ID}&cursor=c1`,
    );
    expect(result).toMatchObject({
      kind: 'OK',
      data: {
        nextCursor: 'MOV_0',
        items: [{ type: 'ADJUSTMENT', onHandDelta: -5, onHandAfter: 115, bySystem: false }],
      },
    });
    expect(JSON.stringify(result)).not.toContain('USR_SECRET_PERSON');
    expect(JSON.stringify(result)).not.toContain('createdBy');
    expect(JSON.stringify(result)).not.toContain('warehouseId');
  });

  it.each(['WHS_OTHER', undefined])(
    'discards the entire ledger page and cursor when a movement names warehouse %s',
    async (warehouseId) => {
      const { impl } = answering({
        items: [MOVEMENT, { ...MOVEMENT, id: 'MOV_2', warehouseId }],
        nextCursor: 'private',
        hasMore: true,
      });
      expect(await withFetch(impl, () => fetchMovements(SESSION, WAREHOUSE_ID, 'prev'))).toEqual({
        kind: 'MALFORMED',
        correlationId: expect.any(String),
      });
    },
  );

  it('knows the service’s own movement (an expiry)', async () => {
    const { impl } = answering({
      items: [{ ...MOVEMENT, type: 'RELEASE', createdBy: 'inventory-service' }],
      nextCursor: null,
      hasMore: false,
    });
    const result = await withFetch(impl, () => fetchMovements(SESSION, WAREHOUSE_ID));
    expect(result).toMatchObject({ kind: 'OK', data: { items: [{ bySystem: true }] } });
  });

  it.each([
    ['a quantity past the stored range', { ...MOVEMENT, onHandAfter: 2_147_483_648 }],
    ['a fractional delta', { ...MOVEMENT, onHandDelta: 1.5 }],
    ['a malformed timestamp', { ...MOVEMENT, createdAt: 'yesterday' }],
    ['no actor', { ...MOVEMENT, createdBy: '' }],
  ])('is malformed with %s', async (_name, item) => {
    const { impl } = answering({ items: [item], nextCursor: null, hasMore: false });
    expect(await withFetch(impl, () => fetchMovements(SESSION, WAREHOUSE_ID))).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });
});

const INCOMING = {
  ...SHIPMENT,
  organizationId: 'ORG_SENDER',
  consigneeOrganizationId: SESSION.organizationId,
};
const FOREIGN = { ...SHIPMENT, organizationId: 'ORG_SENDER' };
const TRACKING = {
  shipmentId: SHIPMENT_ID,
  originWarehouseId: WAREHOUSE_ID,
  consigneeOrganizationId: SHIPMENT.consigneeOrganizationId,
  status: SHIPMENT.status,
  events: [],
};
const WITHHELD = { kind: 'MALFORMED', correlationId: expect.any(String) };

function reader(...roles: string[]): WebSession {
  return { ...SESSION, accessToken: actingAccessToken(SESSION.organizationId, roles) };
}

function trackingWithDetail(tracking: typeof fetch, detail: typeof fetch): typeof fetch {
  return (url, init) => (String(url).endsWith('/tracking') ? tracking : detail)(url, init);
}

describe('the shipments', () => {
  const recipient = reader('PROCUREMENT_USER');
  const both = reader('DRIVER', 'ORGANIZATION_ADMIN');
  const platformAdmin = {
    ...SESSION,
    accessToken: actingAccessToken(SESSION.organizationId, ['PROCUREMENT_USER'], {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  };
  const driverElsewhere = {
    ...SESSION,
    accessToken: actingAccessToken(SESSION.organizationId, [], {
      org_ids: [SESSION.organizationId, 'ORG_OTHER'],
      org_roles: ['ORG_OWNER:SUPPLIER', 'ORG_OTHER:DRIVER'],
    }),
  };

  it.each([
    { session: reader('DRIVER'), detail: SHIPMENT },
    { session: recipient, detail: INCOMING },
  ])(
    'binds the page to the authorized detail and redacts tracking %#',
    async ({ session, detail }) => {
      const shipment = answering({ ...detail, createdBy: 'USR_PRIVATE' });
      const tracking = answering({
        ...TRACKING,
        consigneeOrganizationId: detail.consigneeOrganizationId,
        privateNote: 'withheld',
      });
      await withFetch(trackingWithDetail(tracking.impl, shipment.impl), async () => {
        const result = await fetchShipment(session, SHIPMENT_ID);
        if (result.kind !== 'OK') throw new Error('Expected authorized shipment');
        expect(result.data).not.toHaveProperty('createdBy');
        expect(matchesShipmentRequest(session, SHIPMENT_ID, result.data)).toBe(true);
        expect(await fetchShipmentTracking(session, SHIPMENT_ID, result.data)).toStrictEqual({
          kind: 'OK',
          data: { shipmentId: SHIPMENT_ID, status: detail.status, events: [] },
        });
      });
      expect(shipment.urls).toHaveLength(1);
      expect(tracking.urls).toHaveLength(1);
    },
  );

  it.each([
    { session: { ...SESSION, accessToken: actingAccessToken('ORG_OTHER') }, detail: SHIPMENT },
    { session: { ...SESSION, organizationId: null }, detail: SHIPMENT },
  ])('rejects invalid page authority %#', ({ session, detail }) => {
    expect(matchesShipmentRequest(session, SHIPMENT_ID, detail)).toBe(false);
  });

  it.each([{ originWarehouseId: 'WHS_OTHER' }, { consigneeOrganizationId: 'ORG_OTHER' }])(
    'withholds tracking when the supplied origin detail substitutes %j',
    async (change) => {
      const { impl, urls } = answering(TRACKING);
      const detail = { ...SHIPMENT, ...change };
      expect(
        await withFetch(impl, () => fetchShipmentTracking(SESSION, SHIPMENT_ID, detail)),
      ).toStrictEqual(WITHHELD);
      expect(urls).toHaveLength(1);
    },
  );

  it.each([
    { side: 'origin', session: reader('DRIVER'), item: SHIPMENT },
    { side: 'consignee', session: recipient, item: INCOMING },
  ] as const)(
    'allows the configured $side reader on that side',
    async ({ side, session, item }) => {
      const page = { items: [item], nextCursor: null, hasMore: false };
      expect(
        await withFetch(answering(page).impl, () => fetchShipments(session, { side })),
      ).toMatchObject({
        kind: 'OK',
        data: { items: [{ id: item.id }] },
      });
      expect(
        await withFetch(answering(item).impl, () => fetchShipment(session, item.id)),
      ).toMatchObject({
        kind: 'OK',
        data: { id: item.id },
      });
    },
  );

  it('defaults consignee reads to the service administrator role and rejects invalid grants', async () => {
    delete process.env.INVENTORY_CONSIGNEE_READER_ROLES;
    const admin = reader('ORGANIZATION_ADMIN');
    const incoming = (session: WebSession) =>
      withFetch(answering(INCOMING).impl, () => fetchShipment(session, SHIPMENT_ID));
    expect(await incoming(admin)).toMatchObject({ kind: 'OK' });
    expect(await incoming(SESSION)).toStrictEqual(WITHHELD);
    process.env.INVENTORY_CONSIGNEE_READER_ROLES = 'ORGANIZATION_ADMIN,AUDITOR';
    expect(await incoming(admin)).toStrictEqual(WITHHELD);
  });

  it('accepts both sides together only for a reader of both', async () => {
    const page = {
      items: [SHIPMENT, { ...INCOMING, id: 'SHP_2' }],
      nextCursor: 'private',
      hasMore: true,
    };
    expect(await withFetch(answering(page).impl, () => fetchShipments(both))).toMatchObject({
      kind: 'OK',
      data: { items: page.items.map(({ id }) => ({ id })) },
    });
    for (const session of [SESSION, recipient]) {
      expect(await withFetch(answering(page).impl, () => fetchShipments(session))).toStrictEqual(
        WITHHELD,
      );
    }
  });

  it.each([
    { name: 'foreign row', session: both, items: [SHIPMENT, { ...FOREIGN, id: 'SHP_2' }] },
    { name: 'incoming on origin', session: both, items: [INCOMING], side: 'origin' },
    { name: 'outgoing on consignee', session: both, items: [SHIPMENT], side: 'consignee' },
    { name: 'consignee only', session: recipient, items: [SHIPMENT], side: 'origin' },
    { name: 'origin only', session: SESSION, items: [INCOMING], side: 'consignee' },
    { name: 'unauthorized cursor', session: SESSION, items: [], side: 'consignee' },
    { name: 'auditor', session: reader('AUDITOR', 'DRIVER'), items: [SHIPMENT] },
    { name: 'platform admin', session: platformAdmin, items: [INCOMING] },
    { name: 'role in another tenant', session: driverElsewhere, items: [SHIPMENT] },
  ] as const)('withholds the whole page and cursor for $name', async (testCase) => {
    const { impl } = answering({ items: testCase.items, nextCursor: 'private', hasMore: true });
    const side = 'side' in testCase ? testCase.side : undefined;
    expect(
      await withFetch(impl, () => fetchShipments(testCase.session, side ? { side } : {})),
    ).toStrictEqual(WITHHELD);
  });

  it.each([
    { session: SESSION, item: INCOMING },
    { session: recipient, item: SHIPMENT },
    { session: both, item: FOREIGN },
    { session: both, item: { ...SHIPMENT, id: 'SHP_OTHER' } },
    { session: both, item: { ...SHIPMENT, originWarehouseId: '' } },
    { session: both, item: { ...SHIPMENT, version: 0 } },
    { session: reader('AUDITOR', 'DRIVER'), item: SHIPMENT },
    { session: platformAdmin, item: INCOMING },
    { session: driverElsewhere, item: SHIPMENT },
  ])('withholds foreign, unauthorized or substituted detail %#', async ({ session, item }) => {
    expect(matchesShipmentRequest(session, SHIPMENT_ID, item)).toBe(false);
    expect(
      await withFetch(answering(item).impl, () => fetchShipment(session, SHIPMENT_ID)),
    ).toStrictEqual(WITHHELD);
  });

  it.each([undefined, INCOMING.organizationId])(
    'binds consignee tracking to the incoming detail without disclosing identities %#',
    async (organizationId) => {
      const { impl, urls } = answering({
        ...TRACKING,
        organizationId,
        consigneeOrganizationId: INCOMING.consigneeOrganizationId,
      });
      expect(
        await withFetch(impl, () => fetchShipmentTracking(recipient, SHIPMENT_ID, INCOMING)),
      ).toStrictEqual({
        kind: 'OK',
        data: { shipmentId: SHIPMENT_ID, status: SHIPMENT.status, events: [] },
      });
      expect(urls).toEqual([`http://gateway.test:3000/v1/shipments/${SHIPMENT_ID}/tracking`]);
    },
  );

  it.each([
    { originWarehouseId: 'WHS_OTHER' },
    { consigneeOrganizationId: 'ORG_OTHER' },
    { organizationId: FOREIGN.organizationId },
    { shipmentId: 'SHP_OTHER' },
  ])('rejects a substitution even with an explicit origin owner %j', async (change) => {
    const { impl } = answering({ ...TRACKING, organizationId: SHIPMENT.organizationId, ...change });
    expect(
      await withFetch(impl, () => fetchShipmentTracking(SESSION, SHIPMENT_ID, SHIPMENT)),
    ).toStrictEqual(WITHHELD);
  });

  it.each([
    { originWarehouseId: 'WHS_OTHER' },
    { organizationId: 'ORG_OTHER' },
    { organizationId: SESSION.organizationId },
  ])('rejects substituted incoming tracking even for the right consignee %j', async (change) => {
    const { impl, urls } = answering({
      ...TRACKING,
      consigneeOrganizationId: INCOMING.consigneeOrganizationId,
      ...change,
    });
    expect(
      await withFetch(impl, () => fetchShipmentTracking(recipient, SHIPMENT_ID, INCOMING)),
    ).toStrictEqual(WITHHELD);
    expect(urls).toHaveLength(1);
  });

  it.each([
    { session: SESSION, detail: FOREIGN },
    { session: SESSION, detail: { ...SHIPMENT, id: 'SHP_OTHER' } },
    { session: recipient, detail: SHIPMENT },
    { session: SESSION, detail: INCOMING },
    { session: reader('AUDITOR', 'DRIVER'), detail: SHIPMENT },
  ])(
    'rechecks the supplied shipment against the request and roles %#',
    async ({ session, detail }) => {
      const { impl } = answering({
        ...TRACKING,
        organizationId: detail.organizationId,
        consigneeOrganizationId: detail.consigneeOrganizationId,
      });
      expect(
        await withFetch(impl, () => fetchShipmentTracking(session, SHIPMENT_ID, detail)),
      ).toStrictEqual({ kind: 'NOT_FOUND' });
    },
  );

  it.each([
    { session: SESSION, detail: { ...SHIPMENT, version: 0 } },
    { session: recipient, detail: { ...INCOMING, createdAt: 'invalid' } },
  ])(
    'withholds tracking for malformed page detail even when both endpoints match %#',
    async ({ session, detail }) => {
      const tracking = answering({
        ...TRACKING,
        consigneeOrganizationId: detail.consigneeOrganizationId,
      });
      const fallback = answering(SHIPMENT);
      expect(matchesShipmentRequest(session, SHIPMENT_ID, detail)).toBe(false);
      expect(
        await withFetch(trackingWithDetail(tracking.impl, fallback.impl), () =>
          fetchShipmentTracking(session, SHIPMENT_ID, detail),
        ),
      ).toStrictEqual({ kind: 'NOT_FOUND' });
      expect(fallback.urls).toHaveLength(0);
    },
  );

  it('pins the supplied origin detail before tracking starts', async () => {
    const detail = { ...SHIPMENT };
    const { impl, urls } = answering({ ...TRACKING, organizationId: SHIPMENT.organizationId });
    const result = await withFetch(impl, () => {
      const pending = fetchShipmentTracking(SESSION, SHIPMENT_ID, detail);
      detail.originWarehouseId = 'WHS_OTHER';
      return pending;
    });
    expect(result.kind).toBe('OK');
    expect(urls).toHaveLength(1);
  });

  it('checks incoming endpoints against detail even without a supplied shipment', async () => {
    const tracking = answering({ ...TRACKING, consigneeOrganizationId: SESSION.organizationId });
    const detail = answering({ ...INCOMING, originWarehouseId: 'WHS_OTHER' });
    const impl = trackingWithDetail(tracking.impl, detail.impl);
    expect(
      await withFetch(impl, () => fetchShipmentTracking(recipient, SHIPMENT_ID)),
    ).toStrictEqual(WITHHELD);
    expect(detail.urls).toHaveLength(1);
  });

  it('accepts a verified incoming shipment on a standalone read', async () => {
    const tracking = answering({ ...TRACKING, consigneeOrganizationId: SESSION.organizationId });
    const impl = trackingWithDetail(tracking.impl, answering(INCOMING).impl);
    expect(
      await withFetch(impl, () => fetchShipmentTracking(recipient, SHIPMENT_ID)),
    ).toStrictEqual({
      kind: 'OK',
      data: { shipmentId: SHIPMENT_ID, status: SHIPMENT.status, events: [] },
    });
  });

  it('rejects a claimed origin owner when the fetched shipment belongs to another tenant', async () => {
    const tracking = answering({ ...TRACKING, organizationId: SHIPMENT.organizationId });
    const impl = trackingWithDetail(tracking.impl, answering(FOREIGN).impl);
    expect(await withFetch(impl, () => fetchShipmentTracking(SESSION, SHIPMENT_ID))).toStrictEqual(
      WITHHELD,
    );
  });

  it.each([
    { ...TRACKING, organizationId: SHIPMENT.organizationId, shipmentId: 'SHP_OTHER' },
    { ...TRACKING, organizationId: FOREIGN.organizationId },
    {
      ...TRACKING,
      organizationId: INCOMING.organizationId,
      consigneeOrganizationId: SESSION.organizationId,
    },
  ])('rejects substituted or unauthorized tracking %#', async (body) => {
    const { impl, urls } = answering(body);
    expect(await withFetch(impl, () => fetchShipmentTracking(SESSION, SHIPMENT_ID, SHIPMENT))).toStrictEqual(
      WITHHELD,
    );
    expect(urls).toHaveLength(1);
  });

  it.each([
    FOREIGN,
    { ...SHIPMENT, id: 'SHP_OTHER' },
    { ...SHIPMENT, originWarehouseId: 'WHS_OTHER' },
    { ...SHIPMENT, consigneeOrganizationId: 'ORG_OTHER' },
  ])('requires matching origin detail when tracking omits the owner %#', async (detail) => {
    const impl = trackingWithDetail(answering(TRACKING).impl, answering(detail).impl);
    expect(await withFetch(impl, () => fetchShipmentTracking(SESSION, SHIPMENT_ID))).toStrictEqual(
      WITHHELD,
    );
  });

  it('keeps the original credential for origin verification if the session changes', async () => {
    const session = { ...SESSION };
    const detail: typeof fetch = async (url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('x-organization-id')).toBe(SESSION.organizationId);
      expect(headers.get('authorization')).toBe(`Bearer ${SESSION.accessToken}`);
      return answering(SHIPMENT).impl(url, init);
    };
    const result = await withFetch(trackingWithDetail(answering(TRACKING).impl, detail), () => {
      const pending = fetchShipmentTracking(session, SHIPMENT_ID);
      session.organizationId = 'ORG_OTHER';
      session.accessToken = actingAccessToken('ORG_OTHER');
      return pending;
    });
    expect(result.kind).toBe('OK');
  });

  it('keeps an origin verification outage distinct from malformed tracking', async () => {
    const impl = trackingWithDetail(answering(TRACKING).impl, answering({}, 503).impl);
    expect(await withFetch(impl, () => fetchShipmentTracking(SESSION, SHIPMENT_ID))).toMatchObject({
      kind: 'UNAVAILABLE',
      status: 503,
    });
  });

  it('lists with the side the caller asks for, keeps the owner and the version', async () => {
    const { impl, urls } = answering({ items: [SHIPMENT], nextCursor: null, hasMore: false });
    const result = await withFetch(impl, () =>
      fetchShipments(SESSION, { side: 'origin', cursor: 'c2' }),
    );
    expect(urls[0]).toBe('http://gateway.test:3000/v1/shipments?limit=20&side=origin&cursor=c2');
    expect(result).toMatchObject({
      kind: 'OK',
      data: { items: [{ id: SHIPMENT_ID, organizationId: 'ORG_OWNER', version: 1 }] },
    });
  });

  it('asks for both sides when none is named', async () => {
    const { impl, urls } = answering({ items: [], nextCursor: null, hasMore: false });
    await withFetch(impl, () => fetchShipments(SESSION));
    expect(urls[0]).toBe('http://gateway.test:3000/v1/shipments?limit=20');
  });

  it('reads one shipment and its tracking', async () => {
    const shipment = answering(SHIPMENT);
    expect(await withFetch(shipment.impl, () => fetchShipment(SESSION, SHIPMENT_ID))).toMatchObject(
      { kind: 'OK', data: { status: 'CREATED', legs: [{ sequence: 1 }] } },
    );
    expect(shipment.urls[0]).toBe(`http://gateway.test:3000/v1/shipments/${SHIPMENT_ID}`);

    const tracking = answering({
      shipmentId: SHIPMENT_ID,
      status: 'DISPATCHED',
      originWarehouseId: WAREHOUSE_ID,
      consigneeOrganizationId: 'ORG_CONSIGNEE',
      events: [
        {
          id: 'T1',
          type: 'CREATED',
          occurredAt: '2026-09-19T08:00:00.000Z',
          recordedAt: '2026-09-19T08:00:01.000Z',
        },
        {
          id: 'T2',
          type: 'DISPATCHED',
          occurredAt: '2026-09-20T08:00:00.000Z',
          recordedAt: '2026-09-20T08:00:01.000Z',
        },
      ],
    });
    const read = await withFetch(trackingWithDetail(tracking.impl, shipment.impl), () =>
      fetchShipmentTracking(SESSION, SHIPMENT_ID),
    );
    expect(shipment.urls[1]).toBe(shipment.urls[0]);
    expect(read).toMatchObject({
      kind: 'OK',
      data: { events: [{ type: 'CREATED' }, { type: 'DISPATCHED' }] },
    });
    expect(tracking.urls[0]).toBe(`http://gateway.test:3000/v1/shipments/${SHIPMENT_ID}/tracking`);
  });

  it('encodes an id in the path', async () => {
    const { impl, urls } = answering(SHIPMENT);
    await withFetch(impl, () => fetchShipment(SESSION, 'a/b'));
    expect(urls[0]).toBe('http://gateway.test:3000/v1/shipments/a%2Fb');
  });

  it('a stranger’s shipment is absent (404), a refusal is a refusal (403), an outage is an outage', async () => {
    expect(
      await withFetch(answering({ code: 'NOT_FOUND', message: 'x' }, 404).impl, () =>
        fetchShipment(SESSION, SHIPMENT_ID),
      ),
    ).toEqual({ kind: 'NOT_FOUND' });
    expect(
      await withFetch(answering({ code: 'FORBIDDEN', message: 'x' }, 403).impl, () =>
        fetchShipments(SESSION),
      ),
    ).toEqual({ kind: 'FORBIDDEN' });
    expect(
      await withFetch(answering({ code: 'SERVICE_UNAVAILABLE', message: 'x' }, 503).impl, () =>
        fetchShipmentTracking(SESSION, SHIPMENT_ID),
      ),
    ).toMatchObject({ kind: 'UNAVAILABLE', status: 503 });
  });

  it.each([
    ['a version of zero', { ...SHIPMENT, version: 0 }],
    ['no owner', { ...SHIPMENT, organizationId: '' }],
    ['a malformed timestamp', { ...SHIPMENT, dispatchedAt: 'soon' }],
  ])('is malformed with %s', async (_name, body) => {
    expect(
      await withFetch(answering(body).impl, () => fetchShipment(SESSION, SHIPMENT_ID)),
    ).toEqual({ kind: 'MALFORMED', correlationId: expect.any(String) });
  });
});


describe('shipment scope across configured roles and pins', () => {
  const admin = reader('ORGANIZATION_ADMIN');
  beforeEach(() => {
    process.env.WEB_INVENTORY_ROLES = 'ORGANIZATION_ADMIN,OPERATOR';
    process.env.WEB_INVENTORY_READER_ROLES = 'FLEET_MANAGER';
    process.env.INVENTORY_CONSIGNEE_READER_ROLES = 'ORGANIZATION_ADMIN, CONTRACTOR';
  });
  const incoming = {
    ...SHIPMENT,
    id: 'SHP_INCOMING',
    organizationId: 'ORG_SENDER',
    consigneeOrganizationId: 'ORG_OWNER',
  };
  const foreign = { ...SHIPMENT, organizationId: 'ORG_SENDER' };
  const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };
  const trackingBody = {
    shipmentId: SHIPMENT_ID,
    originWarehouseId: WAREHOUSE_ID,
    consigneeOrganizationId: SHIPMENT.consigneeOrganizationId,
    status: 'CREATED',
    events: [],
  };

  it('rejects a whole mixed page including its cursor and hides a foreign detail', async () => {
    const page = answering({ items: [incoming, foreign], nextCursor: 'private', hasMore: true });
    expect(await withFetch(page.impl, () => fetchShipments(admin))).toEqual(malformed);
    expect(
      await withFetch(answering(foreign).impl, () => fetchShipment(admin, SHIPMENT_ID)),
    ).toEqual(malformed);
  });

  it('permits both authorized sides together but enforces the requested list side', async () => {
    const { impl } = answering({ items: [SHIPMENT, incoming], nextCursor: null, hasMore: false });
    expect(await withFetch(impl, () => fetchShipments(admin))).toMatchObject({
      kind: 'OK',
      data: { items: [{ id: SHIPMENT_ID }, { id: incoming.id }] },
    });
    for (const side of ['origin', 'consignee'] as const) {
      expect(await withFetch(impl, () => fetchShipments(admin, { side }))).toEqual(malformed);
    }
  });

  it.each([
    ['OPERATOR', SHIPMENT, incoming],
    ['FLEET_MANAGER', SHIPMENT, incoming],
    ['CONTRACTOR', incoming, SHIPMENT],
  ] as const)(
    'limits %s to its configured side on lists and detail',
    async (role, allowed, denied) => {
      const session = { ...admin, accessToken: actingAccessToken('ORG_OWNER', [role]) };
      for (const [row, kind] of [
        [allowed, 'OK'],
        [denied, 'MALFORMED'],
      ] as const) {
        const page = answering({ items: [row], nextCursor: null, hasMore: false });
        expect(await withFetch(page.impl, () => fetchShipments(session))).toMatchObject({ kind });
        expect(
          await withFetch(answering(row).impl, () => fetchShipment(session, row.id)),
        ).toMatchObject({ kind });
      }
    },
  );

  it.each(['AUDITOR', 'SYSTEM_ADMIN'])(
    'refuses %s even alongside an administrator grant',
    async (role) => {
      const session = {
        ...admin,
        accessToken: actingAccessToken('ORG_OWNER', ['ORGANIZATION_ADMIN', role], {
          realm_access: { roles: role === 'SYSTEM_ADMIN' ? [role] : [] },
        }),
      };
      expect(
        await withFetch(answering({ items: [incoming], nextCursor: null, hasMore: false }).impl, () => fetchShipments(session)),
      ).toEqual(malformed);
      expect(
        await withFetch(answering(SHIPMENT).impl, () => fetchShipment(session, SHIPMENT_ID)),
      ).toEqual(malformed);
    },
  );

  it('recomputes authority for the pinned tenant even when the token still names the origin', async () => {
    const owner = {
      ...admin,
      accessToken: actingAccessToken('ORG_OWNER', [], {
        org_ids: ['ORG_OWNER', 'ORG_CONSIGNEE', 'ORG_OTHER'],
        org_roles: [
          'ORG_OWNER:ORGANIZATION_ADMIN',
          'ORG_CONSIGNEE:OPERATOR',
          'ORG_OTHER:ORGANIZATION_ADMIN',
        ],
      }),
    };
    const detail = answering(SHIPMENT);
    expect(await withFetch(detail.impl, () => fetchShipment(owner, SHIPMENT_ID))).toMatchObject({
      kind: 'OK',
    });
    for (const organizationId of ['ORG_CONSIGNEE', 'ORG_OTHER']) {
      const switched = { ...owner, organizationId };
      expect(await withFetch(detail.impl, () => fetchShipment(switched, SHIPMENT_ID))).toEqual(
        malformed,
      );
      const tracking = answering(trackingBody);
      expect(
        await withFetch(tracking.impl, () =>
          fetchShipmentTracking(switched, SHIPMENT_ID, SHIPMENT),
        ),
      ).toEqual({ kind: 'NOT_FOUND' });
      expect(tracking.urls).toEqual([]);
    }
  });

  it('refuses another authorized shipment for the requested id before tracking', async () => {
    const detail = answering(SHIPMENT);
    expect(await withFetch(detail.impl, () => fetchShipment(admin, incoming.id))).toEqual(
      malformed,
    );
    const tracking = answering(trackingBody);
    expect(
      await withFetch(tracking.impl, () => fetchShipmentTracking(admin, incoming.id, SHIPMENT)),
    ).toEqual({ kind: 'NOT_FOUND' });
    expect(tracking.urls).toEqual([]);
  });

  it.each(['shipmentId', 'originWarehouseId', 'consigneeOrganizationId'])(
    'rejects tracking with a mismatched %s',
    async (field) => {
      const tracking = answering({ ...trackingBody, [field]: 'OTHER' });
      expect(
        await withFetch(tracking.impl, () => fetchShipmentTracking(admin, SHIPMENT_ID, SHIPMENT)),
      ).toEqual(malformed);
    },
  );

  it('verifies detail first when tracking is requested directly', async () => {
    const denied = answering(foreign);
    expect(await withFetch(denied.impl, () => fetchShipmentTracking(admin, SHIPMENT_ID))).toEqual(
      malformed,
    );
    expect(denied.urls).toEqual([`http://gateway.test:3000/v1/shipments/${SHIPMENT_ID}`]);

    const detail = answering(SHIPMENT);
    const tracking = answering(trackingBody);
    const gateway: typeof fetch = (url, options) =>
      String(url).endsWith('/tracking') ? tracking.impl(url, options) : detail.impl(url, options);
    expect(
      await withFetch(gateway, () => fetchShipmentTracking(admin, SHIPMENT_ID)),
    ).toMatchObject({ kind: 'OK', data: { shipmentId: SHIPMENT_ID } });
    expect(detail.urls).toHaveLength(1);
    expect(tracking.urls).toHaveLength(1);
  });

});
