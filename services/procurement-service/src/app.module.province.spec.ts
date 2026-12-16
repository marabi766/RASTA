import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { ProvinceModule } from '@rasta/config';
import {
  AUTH_OPTIONS,
  getOrganizationId,
  OutboxPurgeScheduler,
  OutboxRelay,
} from '@rasta/nest-common';
import request from 'supertest';
import { apiEnvironment } from '../test/api-helpers';
import { AppModule } from './app.module';
import { loadProcurementRuntimeEnv, SERVICE_NAME, type ProcurementRuntimeEnv } from './config/env';
import { AggregationWindowSweeper } from './demand/aggregation-window.sweeper';
import { DemandRepository } from './demand/demand.repository';
import { WindowSweepRepository } from './demand/window-sweep.repository';
import { EventPublisher } from './events/publisher';
import { rfqCloseDue, windowSweepDue } from './observability/metrics';
import { KafkaEventPublisher } from './outbox/kafka.publisher';
import { PrismaOutboxStore } from './outbox/outbox.store';
import { PrismaService } from './prisma/prisma.service';
import { RfqCloseSweeper } from './rfq/rfq-close.sweeper';
import { RfqRepository } from './rfq/rfq.repository';
import { DatabaseClock } from './shared/clock';
import { IdempotencyStore } from './shared/idempotency';
import { ENV, LOGGER } from './tokens';

const now = new Date('2026-12-01T00:00:00Z');
const upkeepIntervalMs = 30_000;
const mixed = ['inventory', 'procurement', 'rfq'] as const;

async function boot(...modules: ProvinceModule[]) {
  const startup = loadProcurementRuntimeEnv({
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'آزمایش', modules }),
    NODE_ENV: 'test',
    KAFKA_BROKERS: 'localhost:9092',
    KAFKA_ALLOW_PLAINTEXT: 'true',
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
    OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
    OIDC_AUDIENCE: 'rasta-api',
    INTERNAL_TOKEN_SECRET: randomBytes(32).toString('hex'),
    DATABASE_URL: 'postgresql://u:p@localhost:5433/rasta_procurement?schema=public',
  });
  // A second read between preflight and Nest startup would fail or change the selection.
  jest.replaceProperty(process, 'env', {});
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
  // A different tenant's window fell behind by two full periods while disabled.
  const overdue = {
    id: 'A2',
    organizationId: 'ORG-B',
    productId: 'P2',
    status: 'OPEN',
    sweepFence: 'F2',
    closesAt: new Date('2026-11-30T21:30:00Z'),
    windowHours: 1,
    shortfallPolicy: 'EXTEND',
    extensionCount: 0,
    demandCount: 1,
    totalQuantity: 1n,
    minQuantity: 2,
  };
  const writeTenants: string[] = [];
  const extendWindow = jest.fn(async () => {
    writeTenants.push(getOrganizationId());
  });
  const windows = {
    claimDue: jest
      .fn()
      .mockResolvedValueOnce([
        { id: overdue.id, organizationId: overdue.organizationId, fence: overdue.sweepFence },
      ])
      .mockResolvedValue([]),
    lockForSweep: jest.fn(async () => overdue),
    release: jest.fn(),
  };
  const backlog = jest.fn(async () => ({
    due: 0,
    oldestDueAgeSeconds: 0,
    demandsToFollow: 0,
    maxAttempts: 0,
    maxExtensionCount: 0,
  }));
  const relay = { start: jest.fn(), stop: jest.fn() };
  const pendingCount = jest.fn(async () => 0);
  const purgeExpired = jest.fn();
  const databaseStop = jest.fn();
  const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(startup)] })
    .overrideProvider(LOGGER)
    .useValue({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() })
    .overrideProvider(PrismaService)
    .useValue({
      assertRuntimeRole: jest.fn(),
      stop: databaseStop,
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
      pendingCount,
      activeLeaseCount: () => 0,
      oldestPendingAgeSeconds: () => 0,
    })
    .overrideProvider(IdempotencyStore)
    .useValue({ purgeExpired })
    .overrideProvider(DemandRepository)
    .useValue({ extendWindow })
    .overrideProvider(WindowSweepRepository)
    .useValue({ ...windows, backlog })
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
  const windowStart = jest.spyOn(mod.get(AggregationWindowSweeper), 'start');
  const rfqStart = jest.spyOn(mod.get(RfqCloseSweeper), 'start');
  const env = mod.get<ProcurementRuntimeEnv>(ENV);
  expect(env).toBe(startup);
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.init();
  return {
    app,
    env,
    repository,
    enqueue,
    windows,
    extendWindow,
    writeTenants,
    windowStart,
    backlog,
    relay,
    rfqStart,
    pendingCount,
    purgeExpired,
    databaseStop,
  };
}

let running: INestApplication | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('keeps API fixture overrides local even when profile validation fails', () => {
  const profile = JSON.stringify({ provinceId: 'آزمایش', modules: ['parts'] });
  const database = 'postgresql://u:p@localhost:5433/rasta_procurement?schema=public';
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test',
    DATABASE_URL_PROCUREMENT: database,
    RASTA_PROVINCE_PROFILE: profile,
  });
  const selected = JSON.stringify({ provinceId: 'آزمایش', modules: ['procurement', 'rfq'] });
  expect(apiEnvironment({ RASTA_PROVINCE_PROFILE: selected }).profile.modules).toEqual([
    'procurement',
    'rfq',
  ]);
  expect(() => apiEnvironment({ RASTA_PROVINCE_PROFILE: '{}' })).toThrow();
  expect(apiEnvironment({}).profile.modules).toEqual(['parts']);
  expect(process.env).toEqual({
    NODE_ENV: 'test',
    DATABASE_URL_PROCUREMENT: database,
    RASTA_PROVINCE_PROFILE: profile,
  });
});

it('rejects an incomplete RFQ profile during startup', async () => {
  await expect(boot('parts', 'rfq')).rejects.toThrow('rfq requires procurement');
});

it.each([
  { modules: ['parts'], demands: false, rfqs: false },
  { modules: ['inventory'], demands: false, rfqs: false },
  { modules: ['procurement'], demands: true, rfqs: false },
  { modules: mixed, demands: true, rfqs: true },
  { modules: ['parts', 'procurement'], demands: true, rfqs: false },
  { modules: ['parts', 'procurement', 'rfq'], demands: true, rfqs: true },
] as const)('starts only selected workers with $modules', async ({ modules, demands, rfqs }) => {
  jest.useFakeTimers({ now });
  const active = await boot(...modules);
  const { app, env, repository, enqueue, windows, backlog, relay, rfqStart, pendingCount } = active;
  running = app;
  await jest.advanceTimersByTimeAsync(
    Math.max(env.PROCUREMENT_WINDOW_SWEEP_INTERVAL_MS, env.PROCUREMENT_RFQ_CLOSE_SWEEP_INTERVAL_MS),
  );
  expect(relay.start).toHaveBeenCalledTimes(1);
  expect(pendingCount).toHaveBeenCalledTimes(1);
  expect(rfqStart).toHaveBeenCalledTimes(Number(rfqs));
  expect(active.windowStart).toHaveBeenCalledTimes(Number(demands));
  expect(backlog).toHaveBeenCalledTimes(Number(demands));
  expect(repository.closeBacklog).toHaveBeenCalledTimes(Number(rfqs));
  expect(enqueue).toHaveBeenCalledTimes(Number(demands) + Number(rfqs));
  if (demands) {
    expect(windows.lockForSweep).toHaveBeenCalledWith({}, 'ORG-B', 'A2');
    expect(active.writeTenants).toEqual(['ORG-B']);
    expect(active.extendWindow).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ id: 'A2', organizationId: 'ORG-B' }),
      new Date('2026-12-01T00:30:00Z'),
      3,
      now,
    );
    expect(windows.release).toHaveBeenCalledWith({}, expect.objectContaining({ id: 'A2' }), 'F2');
    expect(enqueue).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        eventName: 'AGGREGATION_WINDOW_EXTENDED',
        organizationId: 'ORG-B',
        aggregateId: 'A2',
        payload: expect.objectContaining({ windows: 3, closesAt: '2026-12-01T00:30:00.000Z' }),
      }),
    );
  } else {
    expect(windows.claimDue).not.toHaveBeenCalled();
  }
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

it.each(['resolved', 'rejected'])(
  'drains upkeep before disconnect and ignores a late %s window sample',
  async (outcome) => {
    jest.useFakeTimers({ now });
    const active = await boot(...mixed);
    running = active.app;
    await jest.advanceTimersByTimeAsync(0);
    const windowsDue = jest.spyOn(windowSweepDue, 'set');
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    active.backlog.mockImplementationOnce(async () => {
      await blocked;
      if (outcome === 'rejected') throw new Error('windows unavailable');
      return {
        due: 1,
        oldestDueAgeSeconds: 1,
        demandsToFollow: 0,
        maxAttempts: 0,
        maxExtensionCount: 0,
      };
    });
    await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
    expect(active.backlog).toHaveBeenCalledTimes(2);
    const closing = active.app.close();
    await jest.advanceTimersByTimeAsync(0);
    const earlyDisconnects = active.databaseStop.mock.calls.length;
    await jest.advanceTimersByTimeAsync(active.env.SHUTDOWN_TIMEOUT_MS);
    await closing;
    running = undefined;
    expect(active.databaseStop).toHaveBeenCalledTimes(1);
    release();
    await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
    expect(active.repository.closeBacklog).toHaveBeenCalledTimes(1);
    expect(active.purgeExpired).toHaveBeenCalledTimes(1);
    expect(windowsDue).not.toHaveBeenCalled();
    expect(active.pendingCount).toHaveBeenCalledTimes(2);
    expect(earlyDisconnects).toBe(0);
  },
);

it('recovers overdue windows and RFQs on restart and samples each backlog independently', async () => {
  jest.useFakeTimers({ now });
  const disabled = await boot('inventory');
  running = disabled.app;
  await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
  expect(disabled.repository.claimDue).not.toHaveBeenCalled();
  expect(disabled.windows.claimDue).not.toHaveBeenCalled();
  expect(disabled.repository.closeBacklog).not.toHaveBeenCalled();
  expect(disabled.backlog).not.toHaveBeenCalled();
  expect(disabled.pendingCount).toHaveBeenCalledTimes(2);
  await disabled.app.close();
  running = undefined;

  const active = await boot(...mixed);
  running = active.app;
  const windowsDue = jest.spyOn(windowSweepDue, 'set');
  const rfqsDue = jest.spyOn(rfqCloseDue, 'set');
  const { repository, backlog, pendingCount } = active;
  // Deployment changes only apply on restart. A failed read must not disable later ticks.
  process.env.RASTA_PROVINCE_PROFILE = '{}';
  pendingCount.mockRejectedValueOnce(new Error('outbox unavailable'));
  backlog.mockRejectedValueOnce(new Error('windows unavailable'));
  repository.closeBacklog.mockResolvedValueOnce({ due: 3, oldestDueAgeSeconds: 10 });
  await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
  expect(active.enqueue).toHaveBeenCalledTimes(2);
  expect(rfqsDue).toHaveBeenLastCalledWith({ service: SERVICE_NAME }, 3);

  repository.closeBacklog.mockRejectedValueOnce(new Error('RFQs unavailable'));
  await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
  expect(windowsDue).toHaveBeenLastCalledWith({ service: SERVICE_NAME }, 0);
  await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
  expect(rfqsDue).toHaveBeenLastCalledWith({ service: SERVICE_NAME }, 0);
  expect(active.purgeExpired).toHaveBeenCalledTimes(4);
  expect(active.rfqStart).toHaveBeenCalledTimes(1);
  expect(active.windowStart).toHaveBeenCalledTimes(1);
  expect(active.relay.start).toHaveBeenCalledTimes(1);
  expect(active.extendWindow).toHaveBeenCalledTimes(1);
  expect(repository.moveRfq).toHaveBeenCalledTimes(1);
  expect(active.enqueue).toHaveBeenCalledTimes(2);
  expect(disabled.pendingCount).toHaveBeenCalledTimes(2);
});

it.each([
  { modules: ['parts'], demandStatus: 403, rfqStatus: 403 },
  { modules: ['inventory'], demandStatus: 403, rfqStatus: 403 },
  { modules: ['procurement'], demandStatus: 400, rfqStatus: 403 },
  { modules: mixed, demandStatus: 400, rfqStatus: 400 },
  { modules: ['parts', 'procurement'], demandStatus: 400, rfqStatus: 403 },
  { modules: ['parts', 'procurement', 'rfq'], demandStatus: 400, rfqStatus: 400 },
] as const)(
  'authenticates before selection and validates enabled routes with $modules',
  async ({ modules, demandStatus, rfqStatus }) => {
    const { app } = await boot(...modules);
    running = app;
    // The guard must keep the selection used at boot, even if the environment changes.
    process.env.RASTA_PROVINCE_PROFILE = '{}';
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
