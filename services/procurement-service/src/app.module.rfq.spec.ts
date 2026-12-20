import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { EnvValidationError, PROVINCE_MODULE_REGISTRY } from '@rasta/config';
import profiles from '@rasta/contracts/src/common/__tests__/procurement-profiles.json';
import { OutboxPurgeScheduler, OutboxRelay } from '@rasta/nest-common';
import { AppModule } from './app.module';
import { loadProcurementRuntimeEnv } from './config/env';
import { WindowSweepRepository } from './demand/window-sweep.repository';
import { AggregationWindowSweeper } from './demand/aggregation-window.sweeper';
import { DemandRepository } from './demand/demand.repository';
import { KafkaEventPublisher } from './outbox/kafka.publisher';
import { PrismaOutboxStore } from './outbox/outbox.store';
import { PrismaService } from './prisma/prisma.service';
import { PurchaseOrderController } from './purchase-order/purchase-order.controller';
import { RfqCloseSweeper } from './rfq/rfq-close.sweeper';
import { RfqRepository } from './rfq/rfq.repository';
import { DatabaseClock } from './shared/clock';
import { IdempotencyStore } from './shared/idempotency';
import { ENV } from './tokens';

const profile = (...modules: string[]): string => JSON.stringify({ provinceId: 'test', modules });
const rfqId = 'RFQ_01JABCDEFGHJKMNPQRSTVWXYZ2';
const aggregationId = 'AGG_01JABCDEFGHJKMNPQRSTVWXYZ3';
const deadline = '2026-10-30T10:00:00.000Z';
const closedAt = '2026-10-30T10:00:01.000Z';
const gaugeIntervalMs = 30_000;

type RfqChange = Parameters<RfqRepository['moveRfq']>[3];

function publishedRfq() {
  const row = {
    id: rfqId,
    organizationId: 'ORG_BUYER',
    aggregationId,
    quotationClosingAt: new Date(deadline),
    status: 'PUBLISHED',
    version: 1,
    sweepFence: 'rfq-fence',
  };
  const claim = { id: row.id, organizationId: row.organizationId, fence: row.sweepFence };
  const repository = {
    // Replay the same claim against the already closed row.
    claimDue: jest
      .fn()
      .mockResolvedValueOnce([claim])
      .mockResolvedValueOnce([claim])
      .mockResolvedValue([]),
    closeBacklog: jest.fn().mockResolvedValue({ due: 0, oldestDueAgeSeconds: 0 }),
    lockRfq: jest.fn(async () => ({ ...row })),
    moveRfq: jest.fn(async (_tx: unknown, _rfq: unknown, status: string, change: RfqChange) => {
      Object.assign(row, change, { status, version: row.version + 1 });
      return { ...row };
    }),
    countStandingQuotations: () => 1,
    release: jest.fn(),
  };
  const tx = {
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ allocated: 1n }]),
    outboxMessage: { create: jest.fn() },
  };
  return { row, repository, tx };
}

function overdueWindow() {
  const row = {
    id: aggregationId,
    organizationId: 'ORG_OTHER',
    productId: 'PRD_01JABCDEFGHJKMNPQRSTVWXYZ3',
    status: 'OPEN',
    version: 1,
    sweepFence: 'window-fence',
    closesAt: new Date(deadline),
    totalQuantity: 10n,
    demandCount: 1,
    minQuantity: 10,
    windowHours: 24,
    shortfallPolicy: 'CLOSE',
    settingVersion: 1,
    demandsToFollow: 0,
    endDigestCounted: 0,
    endDigestState: null,
    endDigestCursor: null,
    demandIdsSha256: null,
    closedAt: null,
  };
  const backlog = jest.fn().mockResolvedValue({
    due: 0,
    oldestDueAgeSeconds: 0,
    demandsToFollow: 0,
    maxAttempts: 0,
    maxExtensionCount: 0,
  });
  const sweeps = {
    claimDue: jest.fn().mockResolvedValue([]),
    backlog,
    lockForSweep: jest.fn(async () => ({ ...row })),
    release: jest.fn(async () => {
      Object.assign(row, { sweepFence: null });
    }),
    recordFailure: jest.fn(),
  };
  const repository = {
    endWindow: jest.fn(
      async (
        _tx: unknown,
        _window: unknown,
        status: string,
        now: Date,
        input: { digestState: unknown; demandsToFollow: number },
      ) => {
        Object.assign(row, {
          status,
          closedAt: now,
          updatedAt: now,
          version: row.version + 1,
          demandsToFollow: input.demandsToFollow,
          endDigestState: input.digestState,
        });
      },
    ),
    aggregationAfter: jest.fn(async () => ({ ...row })),
    nextDemandIds: jest.fn().mockResolvedValue(['DMR_1']),
    digestWritten: jest.fn(async () => {
      row.endDigestState = null;
    }),
  };
  return { row, sweeps, repository };
}

async function runProfile(
  raw: string | undefined,
  rfq: ReturnType<typeof publishedRfq>,
  window = overdueWindow(),
  policyPage = jest.fn().mockResolvedValue(null),
) {
  const env = loadProcurementRuntimeEnv({
    NODE_ENV: 'test',
    KAFKA_ALLOW_PLAINTEXT: 'true',
    KAFKA_BROKERS: 'localhost:9092',
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
    OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/certs',
    OIDC_AUDIENCE: 'rasta-api',
    INTERNAL_TOKEN_SECRET: randomBytes(24).toString('hex'),
    DATABASE_URL: 'postgresql://localhost:5433/rasta_procurement',
    RASTA_PROVINCE_PROFILE: raw,
    PROCUREMENT_POLICY_RECONCILE_BUYERS: 'ORG-POLICY',
    PROCUREMENT_POLICY_RECONCILE_INTERVAL_MS: String(gaugeIntervalMs),
  });
  const purgeExpired = jest.fn();
  const ref = await Test.createTestingModule({ imports: [AppModule.forRoot(env)] })
    .overrideProvider(PrismaService)
    .useValue({
      assertRuntimeRole: jest.fn(),
      client: { purchaseOrderPolicy: { findFirst: policyPage } },
      stop: jest.fn(),
      transaction: (work: (tx: typeof rfq.tx) => Promise<unknown>) => work(rfq.tx),
    })
    .overrideProvider(KafkaEventPublisher)
    .useValue({ stop: jest.fn() })
    .overrideProvider(OutboxRelay)
    .useValue({ start: jest.fn(), stop: jest.fn() })
    .overrideProvider(OutboxPurgeScheduler)
    .useValue({ start: jest.fn(), stop: jest.fn() })
    .overrideProvider(PrismaOutboxStore)
    .useValue({
      pendingCount: () => 0,
      activeLeaseCount: () => 0,
      oldestPendingAgeSeconds: () => 0,
    })
    .overrideProvider(IdempotencyStore)
    .useValue({ purgeExpired })
    .overrideProvider(DatabaseClock)
    .useValue({ now: () => new Date(closedAt) })
    .overrideProvider(WindowSweepRepository)
    .useValue(window.sweeps)
    .overrideProvider(DemandRepository)
    .useValue(window.repository)
    .overrideProvider(RfqRepository)
    .useValue(rfq.repository)
    .compile();
  expect(ref.get(ENV)).toBe(env);
  // ADR-070 §6: neither the static nor the profile-specific controller list may
  // expose buyer approvals until storage and audit are wired.
  expect(() => ref.get(PurchaseOrderController)).toThrow(/could not find/i);
  const app = ref.get(AppModule);
  const windowStart = jest.spyOn(ref.get(AggregationWindowSweeper), 'start');
  const start = jest.spyOn(ref.get(RfqCloseSweeper), 'start');
  try {
    await app.onModuleInit();
    await jest.advanceTimersByTimeAsync(gaugeIntervalMs);
    expect(purgeExpired).toHaveBeenCalledTimes(2);
    return { start, windowStart, policyPage };
  } finally {
    await ref.close();
  }
}

describe('AppModule RFQ deadline processing', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    ...[
      ...profiles.duplicateKeys,
      undefined,
      '{',
      profile('rfq'),
      profile(),
      profile('procurement', 'rfq', 'rewards', 'extra'),
      profile('procurement', 'rfq', 'rfq'),
    ].map((raw) => ({ raw, valid: false })),
    { raw: profile('parts'), valid: true },
    { raw: profile('rewards'), valid: true },
  ])('leaves windows and published RFQs untouched for profile %#', async ({ raw, valid }) => {
    const rfq = publishedRfq();
    const window = overdueWindow();
    const windowStart = jest.spyOn(AggregationWindowSweeper.prototype, 'start');
    const start = jest.spyOn(RfqCloseSweeper.prototype, 'start');
    const policyPage = jest.fn().mockResolvedValue(null);
    const root = jest.spyOn(AppModule, 'forRoot');
    if (valid) {
      await runProfile(raw, rfq, window, policyPage);
      expect(root).toHaveBeenCalledTimes(1);
    } else {
      await expect(runProfile(raw, rfq, window, policyPage)).rejects.toBeInstanceOf(
        EnvValidationError,
      );
      expect(root).not.toHaveBeenCalled();
    }
    expect(windowStart).not.toHaveBeenCalled();
    for (const operation of [
      ...Object.values(window.sweeps),
      ...Object.values(window.repository),
    ]) {
      expect(operation).not.toHaveBeenCalled();
    }
    expect(start).not.toHaveBeenCalled();
    expect(policyPage).not.toHaveBeenCalled();
    expect(rfq.repository.closeBacklog).not.toHaveBeenCalled();
    expect(rfq.repository.claimDue).not.toHaveBeenCalled();
    expect(rfq.repository.lockRfq).not.toHaveBeenCalled();
    expect(rfq.repository.moveRfq).not.toHaveBeenCalled();
    expect(rfq.tx.outboxMessage.create).not.toHaveBeenCalled();
    expect(rfq.row).toMatchObject({ status: 'PUBLISHED', quotationClosingAt: new Date(deadline) });
  });

  it.each([profile('procurement'), profile('procurement', 'rewards')])(
    'recovers an overdue window exactly once with %s while RFQ stays paused',
    async (raw) => {
      const rfq = publishedRfq();
      const window = overdueWindow();
      const { row, sweeps, repository } = window;
      const claim = { id: row.id, organizationId: row.organizationId, fence: row.sweepFence };
      sweeps.claimDue.mockResolvedValueOnce([claim]).mockResolvedValueOnce([claim]);
      await runProfile(profile('parts'), rfq, window);
      expect(row).toMatchObject({ status: 'OPEN', closesAt: new Date(deadline) });
      expect(sweeps.claimDue).not.toHaveBeenCalled();
      expect(sweeps.backlog).not.toHaveBeenCalled();
      expect(rfq.tx.outboxMessage.create).not.toHaveBeenCalled();

      const { start, windowStart, policyPage } = await runProfile(raw, rfq, window);
      expect(start).not.toHaveBeenCalled();
      expect(policyPage).not.toHaveBeenCalled();
      expect(rfq.repository.claimDue).not.toHaveBeenCalled();
      expect(rfq.repository.closeBacklog).not.toHaveBeenCalled();
      expect(rfq.row.status).toBe('PUBLISHED');
      expect(windowStart).toHaveBeenCalledTimes(1);
      expect(sweeps.backlog).toHaveBeenCalledTimes(2);
      expect(sweeps.lockForSweep).toHaveBeenCalledTimes(2);
      expect(sweeps.lockForSweep).toHaveBeenCalledWith(rfq.tx, 'ORG_OTHER', aggregationId);
      expect(sweeps.recordFailure).not.toHaveBeenCalled();
      expect(repository.endWindow).toHaveBeenCalledTimes(1);
      expect(repository.aggregationAfter).toHaveBeenCalledTimes(1);
      expect(row.status).toBe('READY');
      expect(rfq.tx.outboxMessage.create).toHaveBeenCalledTimes(1);
      expect(rfq.tx.outboxMessage.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: 'ORG_OTHER',
          aggregateId: aggregationId,
          eventName: 'DEMAND_AGGREGATED',
        }),
      });
    },
  );

  it.each([
    profile('rfq', 'procurement'),
    profile('rfq', 'rewards', 'procurement'),
    profile(...Object.keys(PROVINCE_MODULE_REGISTRY)),
  ])('resumes overdue RFQs with %s and enqueues one close even on replay', async (raw) => {
    const rfq = publishedRfq();
    await runProfile(profile('procurement'), rfq);
    expect(rfq.row.status).toBe('PUBLISHED');
    expect(rfq.tx.outboxMessage.create).not.toHaveBeenCalled();
    const { start, windowStart, policyPage } = await runProfile(raw, rfq);
    expect(windowStart).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(policyPage).toHaveBeenCalledTimes(1);
    expect(policyPage).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'ORG-POLICY',
          workflowKey: 'procurement.purchase_order',
          authorRole: 'UNION_ADMIN',
          status: { in: ['PENDING_PLATFORM_APPROVAL', 'ACTIVE'] },
        }),
      }),
    );
    expect(rfq.repository.closeBacklog).toHaveBeenCalledTimes(2);
    expect(rfq.repository.lockRfq).toHaveBeenCalledTimes(2);
    expect(rfq.repository.lockRfq).toHaveBeenCalledWith(rfq.tx, 'ORG_BUYER', rfqId);
    expect(rfq.repository.moveRfq).toHaveBeenCalledTimes(1);
    expect(rfq.row).toMatchObject({
      status: 'CLOSED',
      version: 2,
      closedAt: new Date(closedAt),
      closedBy: null,
      updatedAt: new Date(closedAt),
    });
    expect(rfq.tx.outboxMessage.create).toHaveBeenCalledTimes(1);
    expect(rfq.tx.outboxMessage.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'ORG_BUYER',
        aggregateId: rfqId,
        eventName: 'RFQ_CLOSED',
        payload: expect.objectContaining({
          payload: {
            rfqId,
            organizationId: 'ORG_BUYER',
            aggregationId,
            rfqVersion: 2,
            quotationClosingAt: deadline,
            trigger: 'SWEEPER',
            closedBy: null,
            closedAt,
            quotationCount: 1,
          },
        }),
      }),
    });
  });
});
