import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { ProvinceModule } from '@rasta/config';
import { AUTH_OPTIONS, OutboxPurgeScheduler, OutboxRelay } from '@rasta/nest-common';
import request from 'supertest';
import { AppModule } from './app.module';
import { loadProcurementEnv } from './config/env';
import { AggregationWindowSweeper } from './demand/aggregation-window.sweeper';
import { WindowSweepRepository } from './demand/window-sweep.repository';
import { EventPublisher } from './events/publisher';
import { KafkaEventPublisher } from './outbox/kafka.publisher';
import { PrismaOutboxStore } from './outbox/outbox.store';
import { PrismaService } from './prisma/prisma.service';
import { RfqRepository } from './rfq/rfq.repository';
import { DatabaseClock } from './shared/clock';
import { IdempotencyStore } from './shared/idempotency';
import { ENV, LOGGER } from './tokens';

const now = new Date('2026-12-01T00:00:00Z');

async function boot(...modules: ProvinceModule[]) {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'آزمایش', modules }),
  });
  const env = loadProcurementEnv({
    NODE_ENV: 'test',
    KAFKA_BROKERS: 'localhost:9092',
    KAFKA_ALLOW_PLAINTEXT: 'true',
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
    OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
    OIDC_AUDIENCE: 'rasta-api',
    INTERNAL_TOKEN_SECRET: randomBytes(32).toString('hex'),
    DATABASE_URL: 'postgresql://u:p@localhost:5433/rasta_procurement?schema=public',
  });
  const rfq = {
    id: 'R1',
    organizationId: 'ORG-A',
    aggregationId: 'A1',
    status: 'PUBLISHED',
    version: 1,
    sweepFence: 'F1',
    quotationClosingAt: new Date(now.getTime() - 1),
  };
  const enqueue = jest.fn();
  const repository = {
    claimDue: jest
      .fn()
      .mockResolvedValueOnce([
        { id: rfq.id, organizationId: rfq.organizationId, fence: rfq.sweepFence },
      ])
      .mockResolvedValue([]),
    lockRfq: jest.fn(async () => rfq),
    closeBacklog: jest.fn(async () => ({ due: 0, oldestDueAgeSeconds: 0 })),
    moveRfq: jest.fn((_tx: unknown, row: typeof rfq, status: string) => ({
      ...row,
      status,
      version: row.version + 1,
    })),
    countStandingQuotations: jest.fn(async () => 0),
    release: jest.fn(),
  };
  const windows = { start: jest.fn(), stop: jest.fn() };
  const backlog = jest.fn(async () => ({
    due: 0,
    oldestDueAgeSeconds: 0,
    demandsToFollow: 0,
    maxAttempts: 0,
    maxExtensionCount: 0,
  }));
  const relay = { start: jest.fn(), stop: jest.fn() };
  const mod = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ENV)
    .useValue(env)
    .overrideProvider(LOGGER)
    .useValue({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() })
    .overrideProvider(PrismaService)
    .useValue({
      assertRuntimeRole: jest.fn(),
      stop: jest.fn(),
      transaction: (work: (tx: object) => Promise<unknown>) => work({}),
    })
    .overrideProvider(KafkaEventPublisher)
    .useValue({ stop: jest.fn() })
    .overrideProvider(OutboxRelay)
    .useValue(relay)
    .overrideProvider(OutboxPurgeScheduler)
    .useValue({ start: jest.fn(), stop: jest.fn() })
    .overrideProvider(PrismaOutboxStore)
    .useValue({
      pendingCount: () => 0,
      activeLeaseCount: () => 0,
      oldestPendingAgeSeconds: () => 0,
    })
    .overrideProvider(IdempotencyStore)
    .useValue({ purgeExpired: jest.fn() })
    .overrideProvider(AggregationWindowSweeper)
    .useValue(windows)
    .overrideProvider(WindowSweepRepository)
    .useValue({ backlog })
    .overrideProvider(RfqRepository)
    .useValue(repository)
    .overrideProvider(DatabaseClock)
    .useValue({ now: () => now })
    .overrideProvider(EventPublisher)
    .useValue({ enqueue })
    .overrideProvider(AUTH_OPTIONS)
    .useValue({
      serviceName: 'procurement-service',
      tokenVerifier: {
        verifyUserToken: async () => ({
          sub: 'person',
          rastaUserId: 'U1',
          organizationId: 'ORG-A',
          organizationIds: ['ORG-A'],
          organizationRoles: ['ORG-A:ORGANIZATION_ADMIN'],
          roles: ['ORGANIZATION_ADMIN'],
          expiresAt: Date.now() + 60000,
        }),
      },
    })
    .compile();
  const app = mod.createNestApplication();
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.init();
  return { app, env, repository, enqueue, windows, backlog, relay };
}

let running: INestApplication | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('rejects an incomplete RFQ profile during startup', async () => {
  await expect(boot('parts', 'rfq')).rejects.toThrow('rfq requires procurement');
});

it.each([
  { modules: ['parts'], demands: false, rfqs: false },
  { modules: ['parts', 'procurement'], demands: true, rfqs: false },
  { modules: ['parts', 'procurement', 'rfq'], demands: true, rfqs: true },
] as const)('starts only selected workers with $modules', async ({ modules, demands, rfqs }) => {
  jest.useFakeTimers({ now });
  const { app, env, repository, enqueue, windows, backlog, relay } = await boot(...modules);
  running = app;
  await jest.advanceTimersByTimeAsync(env.PROCUREMENT_RFQ_CLOSE_SWEEP_INTERVAL_MS);
  expect(relay.start).toHaveBeenCalledTimes(1);
  expect(windows.start).toHaveBeenCalledTimes(Number(demands));
  expect(backlog).toHaveBeenCalledTimes(Number(demands));
  expect(repository.closeBacklog).toHaveBeenCalledTimes(Number(rfqs));
  expect(enqueue).toHaveBeenCalledTimes(Number(rfqs));
  if (!rfqs) {
    expect(repository.claimDue).not.toHaveBeenCalled();
    return;
  }
  expect(repository.lockRfq).toHaveBeenCalledWith({}, 'ORG-A', 'R1');
  expect(repository.moveRfq).toHaveBeenCalledWith(
    {},
    expect.objectContaining({ id: 'R1' }),
    'CLOSED',
    { closedAt: now, updatedAt: now, closedBy: null },
  );
  expect(enqueue).toHaveBeenCalledWith(
    {},
    expect.objectContaining({
      eventName: 'RFQ_CLOSED',
      organizationId: 'ORG-A',
      aggregateId: 'R1',
      payload: expect.objectContaining({ trigger: 'SWEEPER', quotationCount: 0, rfqVersion: 2 }),
    }),
  );
  expect(repository.release).toHaveBeenCalledWith({}, expect.objectContaining({ id: 'R1' }), 'F1');
});

it.each([
  { modules: ['parts'], demandStatus: 403, rfqStatus: 403 },
  { modules: ['parts', 'procurement'], demandStatus: 400, rfqStatus: 403 },
  { modules: ['parts', 'procurement', 'rfq'], demandStatus: 400, rfqStatus: 400 },
] as const)(
  'authenticates before selection and validates enabled routes with $modules',
  async ({ modules, demandStatus, rfqStatus }) => {
    const { app } = await boot(...modules);
    running = app;
    const api = request(app.getHttpServer());
    const bearer = 'Bearer synthetic';
    await api.get('/v1/rfqs').expect(401);
    for (const resource of ['demand-requests', 'aggregations']) {
      await api
        .get('/v1/' + resource + '?limit=bad')
        .set('Authorization', bearer)
        .expect(demandStatus);
    }
    await api.get('/v1/rfqs?limit=bad').set('Authorization', bearer).expect(rfqStatus);
    for (const [path, status] of [
      ['/v1/aggregation-settings', demandStatus],
      ['/v1/aggregations/A1/rfq', rfqStatus],
      ['/v1/rfqs/R1/quotations/mine/withdraw', rfqStatus],
    ] as const) {
      const response = await api.post(path).set('Authorization', bearer).expect(status);
      if (status === 403) expect(response.body).toMatchObject({ code: 'FORBIDDEN' });
    }
  },
);
