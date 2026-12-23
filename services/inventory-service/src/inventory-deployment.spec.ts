import 'reflect-metadata';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AUTH_OPTIONS,
  OutboxPurgeScheduler,
  OutboxRelay,
  OutboxShutdown,
} from '@rasta/nest-common';
import request from 'supertest';
import { AppModule } from './app.module';
import { loadInventoryEnv, SERVICE_NAME } from './config/env';
import { moduleSelected } from './config/province-profile';
import { EventPublisher } from './events/publisher';
import { KafkaEventPublisher } from './outbox/kafka.publisher';
import { PrismaOutboxStore } from './outbox/outbox.store';
import { PrismaService } from './prisma/prisma.service';
import { ReservationExpiry } from './reservation/expiry';
import { ReservationRepository, type ReservationRow } from './reservation/reservation.repository';
import { ReservationSweeper } from './reservation/reservation.sweeper';
import { IdempotencyStore } from './shared/idempotency';
import { StockRepository } from './stock/stock.repository';
import { ENV } from './tokens';

const profile = (...modules: string[]): string =>
  JSON.stringify({ provinceId: 'test.آزمون', modules });
const owner = 'ORG-A';
const suffix = '01H00000000000000000000000';
const warehouseId = 'WHS_' + suffix;
const productId = 'PRD_' + suffix;
const stockItemId = 'SKI_' + suffix;
const at = new Date('2026-01-01T12:00:00Z');

it.each([
  undefined,
  '{',
  profile('parts'),
  profile('parts', 'procurement', 'rfq'),
  profile('inventory', 'rfq'),
  profile('inventory', 'return-shipments'),
  profile('inventory', 'inventory'),
  '{"provinceId":"a","modules":["procurement"],"mod\\u0075les" : ["inventory"]}',
  '{"\\u006dodules":["procurement"],"provinceId":"a","modules":["inventory"]}',
  '{"modules":["inventory"],"\\u006dodules":["procurement"],"provinceId":"a"}',
  '{"modules":["inventory"],"modules":["inventory"],"provinceId":"a"}',
  '{"provinceId":"a","modules":["inventory"],"provinceId":"a"}',
  '{"province\\u0049d":"a","provinceId":"b","modules":["inventory"]}',
  '{"provinceId":"a\\ud800","modules":["inventory"]}',
  '{"provinceId":"\\udfff","modules":["inventory"]}',
  profile('inventory', 'unknown'),
  '{"provinceId":"a b","modules":["inventory"]}',
  '{"provinceId":"a","modules":["inventory"],"extra":1}',
])('fails closed for inventory selection %p', (raw) => {
  expect(moduleSelected(raw, 'inventory')).toBe(false);
});

function fixture() {
  const item = {
    id: stockItemId,
    organizationId: owner,
    warehouseId,
    productId,
    version: 1,
    onHandQuantity: 2,
    reservedQuantity: 2,
  };
  const createdAt = new Date('2026-01-01T11:00:00Z');
  const due = ['one', 'two'].map<ReservationRow>((id) => ({
    id,
    organizationId: owner,
    holderOrganizationId: owner,
    warehouseId,
    stockItemId,
    status: 'ACTIVE',
    expiresAt: at,
    quantity: 1,
    orderReference: null,
    createdAt,
    createdBy: 'USR_TEST',
    endedAt: null,
    endedBy: null,
    updatedAt: createdAt,
    version: 1,
  }));
  const end: ReservationRepository['end'] = async (_tx, key, status, actor, endedAt) => {
    const index = due.findIndex(
      (row) =>
        row.organizationId === key.organizationId &&
        row.id === key.id &&
        row.status === 'ACTIVE' &&
        row.version === key.version,
    );
    const row = due[index];
    if (!row) return null;
    due.splice(index, 1);
    return {
      ...row,
      status,
      endedBy: actor,
      endedAt,
      updatedAt: endedAt,
      version: row.version + 1,
    };
  };
  const reservations = {
    // Even a stale second scan must not release the same reservation twice.
    dueItems: jest.fn(async () => [{ organizationId: owner, stockItemId }]),
    lockExpirable: jest.fn(async () => due.slice()),
    end: jest.fn(end),
    dueQuantity: jest.fn(async () => due.length),
    overdueCount: jest.fn(async () => due.length),
  };
  const stock = {
    lock: jest.fn(async () => item),
    move: jest.fn(async (_tx: unknown, _locked: unknown, delta: { reserved: number }) => {
      item.reservedQuantity += delta.reserved;
      item.version++;
      return item;
    }),
    insertMovement: jest.fn(async () => ({ id: 'movement-' + item.version })),
  };
  const enqueue = jest.fn();
  const tx = { $queryRaw: jest.fn(), $queryRawUnsafe: jest.fn(async () => [{ now: at }]) };
  const query = jest.fn(
    async (_sql: unknown, _columns: unknown, organizationId: string, id: string) =>
      organizationId === owner && id === warehouseId
        ? [
            {
              id,
              organizationId,
              name: 'Depot',
              latitude: null,
              longitude: null,
              status: 'ACTIVE',
              createdAt: at,
              updatedAt: at,
              version: 1,
            },
          ]
        : [],
  );
  const client = jest.fn(() => ({ $queryRaw: query }));
  const prisma = {
    assertRuntimeRole: jest.fn(),
    get client() {
      return client();
    },
    transaction: jest.fn(async (work: (connection: typeof tx) => Promise<unknown>) => work(tx)),
  };
  const start = jest.fn();
  const sampleOutbox = jest.fn(async () => 0);
  async function boot(raw: string): Promise<INestApplication> {
    const env = loadInventoryEnv({
      NODE_ENV: 'test',
      LOG_LEVEL: 'error',
      KAFKA_BROKERS: 'localhost:9092',
      OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
      OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
      OIDC_AUDIENCE: 'rasta-api',
      INTERNAL_TOKEN_SECRET: 'a-throwaway-value-used-only-by-this-spec-32',
      DATABASE_URL: 'postgresql://u:p@localhost:5433/rasta_inventory?schema=public',
      INVENTORY_RESERVATION_EXPIRY_BATCH_SIZE: '1',
      RASTA_PROVINCE_PROFILE: raw,
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ENV)
      .useValue(env)
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(StockRepository)
      .useValue(stock)
      .overrideProvider(ReservationRepository)
      .useValue(reservations)
      .overrideProvider(EventPublisher)
      .useValue({ enqueue })
      .overrideProvider(KafkaEventPublisher)
      .useValue({})
      .overrideProvider(PrismaOutboxStore)
      .useValue({
        pendingCount: sampleOutbox,
        activeLeaseCount: sampleOutbox,
        oldestPendingAgeSeconds: sampleOutbox,
      })
      .overrideProvider(OutboxRelay)
      .useValue({ start })
      .overrideProvider(OutboxPurgeScheduler)
      .useValue({ start })
      .overrideProvider(OutboxShutdown)
      .useValue({ stop: jest.fn() })
      .overrideProvider(AUTH_OPTIONS)
      .useValue({
        serviceName: SERVICE_NAME,
        tokenVerifier: {
          verifyUserToken: async (organizationId: string) => ({
            sub: 'test',
            rastaUserId: 'USR_TEST',
            organizationId,
            organizationIds: [organizationId],
            roles: ['ORGANIZATION_ADMIN'],
            organizationRoles: [organizationId + ':ORGANIZATION_ADMIN'],
            expiresAt: Date.now() + 60_000,
          }),
        },
      })
      .compile();
    const app = moduleRef.createNestApplication({ logger: false });
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    jest.spyOn(app.get(ReservationSweeper), 'start').mockImplementation(start);
    jest.spyOn(app.get(IdempotencyStore), 'purgeExpired').mockResolvedValue(0);
    await app.init();
    return app;
  }
  return {
    boot,
    start,
    sampleOutbox,
    client,
    prisma,
    reservations,
    stock,
    enqueue,
    item,
    tx,
    query,
  };
}

it('ignores key-like text inside an opaque identifier', () => {
  const raw = JSON.stringify({ provinceId: 'a"modules":b', modules: ['inventory'] });
  expect(moduleSelected(raw, 'inventory')).toBe(true);
});

it('accepts escaped field names and paired surrogates', () => {
  expect(
    moduleSelected(
      '{"mod\\u0075les":["inventory"],"province\\u0049d":"نمونه:\\ud83d\\ude80"}',
      'inventory',
    ),
  ).toBe(true);
});

it('blocks reads, writes and repeated keys before storage, even for an authenticated operator', async () => {
  const f = fixture();
  const app = await f.boot(profile('parts'));
  try {
    const http = request(app.getHttpServer());
    await http.get('/v1/warehouses').expect(401);
    for (const path of [
      'warehouses',
      'stock',
      'stock/movements',
      'stock/reservations',
      'shipments',
    ]) {
      await http
        .get('/v1/' + path)
        .set('authorization', 'Bearer ' + owner)
        .expect(403);
    }
    for (const [path, body] of [
      ['warehouses', { name: 'Depot' }],
      ['stock/receipts', { warehouseId, productId, quantity: 1 }],
      ['stock/reservations', { lines: [{ stockItemId, quantity: 1 }] }],
    ] as const) {
      for (let attempt = 0; attempt < 2; attempt++) {
        await http
          .post('/v1/' + path)
          .set('authorization', 'Bearer ' + owner)
          .set('Idempotency-Key', 'existing-key')
          .send(body)
          .expect(403);
      }
    }
    expect(f.prisma.assertRuntimeRole).toHaveBeenCalledTimes(1);
    expect(app.get(IdempotencyStore).purgeExpired).not.toHaveBeenCalled();
    for (const operation of [
      f.start,
      f.sampleOutbox,
      f.client,
      f.prisma.transaction,
      f.enqueue,
      ...Object.values(f.reservations),
      ...Object.values(f.stock),
    ]) {
      expect(operation).not.toHaveBeenCalled();
    }
  } finally {
    await app.close();
  }
});

it.each([
  profile('parts'),
  profile('inventory', 'rfq'),
  '{"provinceId":"a","modules":["procurement"],"mod\\u0075les" : ["inventory"]}',
])(
  'preserves due work under %p and releases each reservation once after reactivation',
  async (raw) => {
    const f = fixture();
    const paused = await f.boot(raw);
    try {
      await expect(paused.get(ReservationSweeper).runOnce()).resolves.toMatchObject({
        due: 0,
        expired: 0,
      });
      await expect(
        paused.get(ReservationExpiry).expireBatch(owner, stockItemId, 'test', 'command'),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      for (const op of [
        f.start,
        f.sampleOutbox,
        f.client,
        f.reservations.dueItems,
        f.reservations.end,
        f.prisma.transaction,
        f.stock.move,
        f.stock.insertMovement,
        f.enqueue,
      ])
        expect(op).not.toHaveBeenCalled();
    } finally {
      await paused.close();
    }
    const app = await f.boot(profile('inventory'));
    try {
      expect(app.get(ReservationSweeper).start).toHaveBeenCalledTimes(1);
      const http = request(app.getHttpServer());
      const path = '/v1/warehouses/' + warehouseId;
      await http
        .get(path)
        .set('authorization', 'Bearer ' + owner)
        .expect(200);
      await http.get(path).set('authorization', 'Bearer ORG-B').expect(404);
      expect(f.query.mock.calls.map((call) => call.slice(2))).toEqual([
        [owner, warehouseId],
        ['ORG-B', warehouseId],
      ]);
      const sweeper = app.get(ReservationSweeper);
      await expect(sweeper.runOnce()).resolves.toMatchObject({
        expired: 2,
        failed: 0,
        backlogged: 0,
      });
      await expect(sweeper.runOnce()).resolves.toMatchObject({ due: 1, expired: 0, failed: 0 });
      expect(f.stock.lock).toHaveBeenCalledWith(f.tx, owner, stockItemId, { skipLocked: true });
      expect(f.reservations.lockExpirable).toHaveBeenCalledWith(f.tx, owner, stockItemId, 2);
      expect(f.item).toMatchObject({ onHandQuantity: 2, reservedQuantity: 0 });
      expect(f.reservations.end).toHaveBeenCalledTimes(2);
      expect(f.stock.move).toHaveBeenCalledTimes(2);
      expect(f.stock.insertMovement).toHaveBeenCalledTimes(2);
      expect(f.enqueue).toHaveBeenCalledTimes(2);
      for (const reservationId of ['one', 'two']) {
        expect(f.stock.insertMovement).toHaveBeenCalledWith(
          f.tx,
          expect.objectContaining({
            type: 'RELEASE',
            reservationId,
            onHandDelta: 0,
            reservedDelta: -1,
            actor: SERVICE_NAME,
          }),
        );
        expect(f.enqueue).toHaveBeenCalledWith(
          f.tx,
          expect.objectContaining({
            organizationId: owner,
            eventName: 'STOCK_RELEASED',
            aggregateId: stockItemId,
            payload: expect.objectContaining({ reason: 'EXPIRED', reservationId }),
          }),
        );
      }
    } finally {
      await app.close();
    }
  },
);
