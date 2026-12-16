/**
 * @jest-environment node
 */
import { fetchMovements, fetchShipment, fetchShipmentTracking, fetchShipments } from './inventory';
import type { WebSession } from './session';
import { actingAccessToken } from '@/test/session-token';

/**
 * Reading the ledger and the shipments: what is kept (and what is not — a
 * user id never travels into a page), the query each read asks, and the
 * outcomes a degraded service or a stranger's id become.
 */

const SESSION: WebSession = {
  subject: 'USR_1',
  username: 'owner',
  organizationId: 'ORG_OWNER',
  accessToken: actingAccessToken('ORG_OWNER', ['ORGANIZATION_ADMIN']),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf',
  issuedAt: 1_900_000_000,
};

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
    WEB_INVENTORY_ROLES: 'ORGANIZATION_ADMIN,OPERATOR',
    WEB_INVENTORY_READER_ROLES: 'FLEET_MANAGER',
    INVENTORY_CONSIGNEE_READER_ROLES: 'ORGANIZATION_ADMIN, CONTRACTOR',
  });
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
    ['a conflicting owner', { ...MOVEMENT, organizationId: 'ORG_OTHER' }],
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

describe('the shipments', () => {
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
    expect(await withFetch(page.impl, () => fetchShipments(SESSION))).toEqual(malformed);
    expect(
      await withFetch(answering(foreign).impl, () => fetchShipment(SESSION, SHIPMENT_ID)),
    ).toEqual(malformed);
  });

  it('permits both authorized sides together but enforces the requested list side', async () => {
    const { impl } = answering({ items: [SHIPMENT, incoming] });
    expect(await withFetch(impl, () => fetchShipments(SESSION))).toMatchObject({
      kind: 'OK',
      data: { items: [{ id: SHIPMENT_ID }, { id: incoming.id }] },
    });
    for (const side of ['origin', 'consignee'] as const) {
      expect(await withFetch(impl, () => fetchShipments(SESSION, { side }))).toEqual(malformed);
    }
  });

  it.each([
    ['OPERATOR', SHIPMENT, incoming],
    ['FLEET_MANAGER', SHIPMENT, incoming],
    ['CONTRACTOR', incoming, SHIPMENT],
  ] as const)(
    'limits %s to its configured side on lists and detail',
    async (role, allowed, denied) => {
      const session = { ...SESSION, accessToken: actingAccessToken('ORG_OWNER', [role]) };
      for (const [row, kind] of [
        [allowed, 'OK'],
        [denied, 'MALFORMED'],
      ] as const) {
        const page = answering({ items: [row] });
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
        ...SESSION,
        accessToken: actingAccessToken('ORG_OWNER', ['ORGANIZATION_ADMIN', role]),
      };
      expect(
        await withFetch(answering({ items: [incoming] }).impl, () => fetchShipments(session)),
      ).toEqual(malformed);
      expect(
        await withFetch(answering(SHIPMENT).impl, () => fetchShipment(session, SHIPMENT_ID)),
      ).toEqual(malformed);
    },
  );

  it('recomputes authority for the pinned tenant even when the token still names the origin', async () => {
    const owner = {
      ...SESSION,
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
    expect(await withFetch(detail.impl, () => fetchShipment(SESSION, incoming.id))).toEqual(
      malformed,
    );
    const tracking = answering(trackingBody);
    expect(
      await withFetch(tracking.impl, () => fetchShipmentTracking(SESSION, incoming.id, SHIPMENT)),
    ).toEqual({ kind: 'NOT_FOUND' });
    expect(tracking.urls).toEqual([]);
  });

  it.each(['shipmentId', 'originWarehouseId', 'consigneeOrganizationId'])(
    'rejects tracking with a mismatched %s',
    async (field) => {
      const tracking = answering({ ...trackingBody, [field]: 'OTHER' });
      expect(
        await withFetch(tracking.impl, () => fetchShipmentTracking(SESSION, SHIPMENT_ID, SHIPMENT)),
      ).toEqual(malformed);
    },
  );

  it('verifies detail first when tracking is requested directly', async () => {
    const denied = answering(foreign);
    expect(await withFetch(denied.impl, () => fetchShipmentTracking(SESSION, SHIPMENT_ID))).toEqual(
      malformed,
    );
    expect(denied.urls).toEqual([`http://gateway.test:3000/v1/shipments/${SHIPMENT_ID}`]);

    const detail = answering(SHIPMENT);
    const tracking = answering(trackingBody);
    const gateway: typeof fetch = (url, options) =>
      String(url).endsWith('/tracking') ? tracking.impl(url, options) : detail.impl(url, options);
    expect(
      await withFetch(gateway, () => fetchShipmentTracking(SESSION, SHIPMENT_ID)),
    ).toMatchObject({ kind: 'OK', data: { shipmentId: SHIPMENT_ID } });
    expect(detail.urls).toHaveLength(1);
    expect(tracking.urls).toHaveLength(1);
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
    const read = await withFetch(tracking.impl, () =>
      fetchShipmentTracking(SESSION, SHIPMENT_ID, SHIPMENT),
    );
    if (read.kind === 'OK')
      expect(Object.keys(read.data).sort()).toEqual(['events', 'shipmentId', 'status']);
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
        fetchShipmentTracking(SESSION, SHIPMENT_ID, SHIPMENT),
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
