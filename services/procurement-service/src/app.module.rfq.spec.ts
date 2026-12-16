import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { Test } from '@nestjs/testing';
import { OutboxPurgeScheduler, OutboxRelay } from '@rasta/nest-common';
import { AppModule } from './app.module';
import { loadProcurementEnv } from './config/env';
import { WindowSweepRepository } from './demand/window-sweep.repository';
import { WindowSweepService } from './demand/window-sweep.service';
import { KafkaEventPublisher } from './outbox/kafka.publisher';
import { PrismaOutboxStore } from './outbox/outbox.store';
import { PrismaService } from './prisma/prisma.service';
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
    moveRfq: jest.fn(async (_tx: unknown, _rfq: unknown, status: string) => {
      row.status = status;
      row.version++;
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

async function runProfile(raw: string | undefined, rfq: ReturnType<typeof publishedRfq>) {
  const env = loadProcurementEnv({
    KAFKA_BROKERS: 'localhost:9092',
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
    OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/certs',
    OIDC_AUDIENCE: 'rasta-api',
    INTERNAL_TOKEN_SECRET: randomBytes(24).toString('hex'),
    DATABASE_URL: 'postgresql://localhost:5433/rasta_procurement',
    RASTA_PROVINCE_PROFILE: raw,
  });
  const window = { id: 'AGG_2', organizationId: 'ORG_OTHER', fence: 'window-fence' };
  const backlog = jest.fn().mockResolvedValue({
    due: 0,
    oldestDueAgeSeconds: 0,
    demandsToFollow: 0,
    maxAttempts: 0,
    maxExtensionCount: 0,
  });
  const step = jest.fn().mockResolvedValue({ result: 'ENDED', pending: false });
  const purgeExpired = jest.fn();
  const ref = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(ENV)
    .useValue(env)
    .overrideProvider(PrismaService)
    .useValue({
      assertRuntimeRole: jest.fn(),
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
    .useValue({
      claimDue: jest.fn().mockResolvedValueOnce([window]).mockResolvedValue([]),
      backlog,
    })
    .overrideProvider(WindowSweepService)
    .useValue({ step })
    .overrideProvider(RfqRepository)
    .useValue(rfq.repository)
    .compile();
  const app = ref.get(AppModule);
  const start = jest.spyOn(ref.get(RfqCloseSweeper), 'start');
  try {
    await app.onModuleInit();
    await jest.advanceTimersByTimeAsync(gaugeIntervalMs);
    expect(step).toHaveBeenCalledWith(
      { aggregationId: window.id, organizationId: window.organizationId, fence: window.fence },
      env.PROCUREMENT_WINDOW_SWEEP_LEASE_SECONDS,
    );
    expect(backlog).toHaveBeenCalledTimes(2);
    expect(purgeExpired).toHaveBeenCalledTimes(2);
    return start;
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
    undefined,
    '{',
    profile('rfq'),
    profile('procurement'),
    profile('procurement', 'rewards'),
    profile('procurement', 'rfq', 'rewards', 'extra'),
    profile('procurement', 'rfq', 'rfq'),
  ])('leaves published RFQs untouched while demand runs for profile %s', async (raw) => {
    const rfq = publishedRfq();
    const start = await runProfile(raw, rfq);
    expect(start).not.toHaveBeenCalled();
    expect(rfq.repository.closeBacklog).not.toHaveBeenCalled();
    expect(rfq.repository.claimDue).not.toHaveBeenCalled();
    expect(rfq.repository.lockRfq).not.toHaveBeenCalled();
    expect(rfq.repository.moveRfq).not.toHaveBeenCalled();
    expect(rfq.tx.outboxMessage.create).not.toHaveBeenCalled();
    expect(rfq.row).toMatchObject({ status: 'PUBLISHED', quotationClosingAt: new Date(deadline) });
  });

  it.each([profile('rfq', 'procurement'), profile('rfq', 'rewards', 'procurement')])(
    'resumes overdue RFQs with %s and enqueues one close even on replay',
    async (raw) => {
      const rfq = publishedRfq();
      await runProfile(profile('procurement'), rfq);
      expect(rfq.row.status).toBe('PUBLISHED');
      const start = await runProfile(raw, rfq);
      expect(start).toHaveBeenCalledTimes(1);
      expect(rfq.repository.closeBacklog).toHaveBeenCalledTimes(2);
      expect(rfq.repository.lockRfq).toHaveBeenCalledTimes(2);
      expect(rfq.repository.lockRfq).toHaveBeenCalledWith(rfq.tx, 'ORG_BUYER', rfqId);
      expect(rfq.repository.moveRfq).toHaveBeenCalledTimes(1);
      expect(rfq.row.status).toBe('CLOSED');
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
    },
  );
});
