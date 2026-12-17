import type { ProcurementEnv } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import type { DemandAggregation } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import type { DatabaseClock } from '../shared/clock';
import { DemandRepository } from './demand.repository';
import { WindowEnd } from './window-end';
import { WindowSweepRepository } from './window-sweep.repository';
import { WindowSweepService } from './window-sweep.service';

const openedAt = new Date('2026-01-01T00:00:00Z');
const locked = {
  id: 'AGG_1',
  organizationId: 'ORG-A',
  productId: 'PRD_1',
  status: 'OPEN',
  openedAt,
  closesAt: new Date('2026-01-04T00:00:00Z'),
  windowHours: 24,
  minQuantity: 100,
  shortfallPolicy: 'EXTEND',
  settingVersion: 7,
  totalQuantity: 11n,
  demandCount: 2,
  extensionCount: 2,
  closedAt: null,
  rfqId: null,
  cancelledAt: null,
  cancelledBy: null,
  cancelReason: null,
  demandsToFollow: 0,
  demandIdsSha256: null,
  endDigestState: null,
  endDigestCursor: null,
  endDigestCounted: 0,
  sweepLeaseUntil: new Date('2026-01-04T00:01:00Z'),
  sweepFence: 'claim',
  sweepAttempts: 0,
  sweepNextAttemptAt: null,
  createdAt: openedAt,
  updatedAt: new Date('2026-01-03T00:00:00Z'),
  version: 5,
} satisfies DemandAggregation;

const target = {
  organizationId: locked.organizationId,
  aggregationId: locked.id,
  fence: locked.sweepFence,
};
const leaseSeconds = 60;

// Exercise the real sweep step and repositories. Each transaction sees its own staged write.
function sweepWithFaultOnce(fault: Partial<DemandAggregation>) {
  let committed: DemandAggregation = structuredClone(locked);
  let staged: DemandAggregation;
  const findFirst = jest.fn(async () => structuredClone(staged));
  const updateMany = jest.fn(async ({ data }: { data: Partial<DemandAggregation> }) => {
    staged = { ...staged, ...data, ...fault };
    fault = {};
    return { count: 1 };
  });
  const release = jest.fn(async () => {
    staged = { ...staged, sweepFence: null, sweepLeaseUntil: null };
    return 1;
  });
  const tx = {
    demandAggregation: { findFirst, updateMany },
    $queryRaw: jest.fn(),
    $executeRaw: release,
  };
  const prisma = {
    async transaction<T>(work: (client: typeof tx) => Promise<T>): Promise<T> {
      staged = structuredClone(committed);
      const result = await work(tx);
      committed = staged;
      return result;
    },
  } as unknown as PrismaService;
  const enqueue = jest.fn();
  const transition = new WindowEnd(
    new DemandRepository(prisma),
    { enqueue } as unknown as EventPublisher,
    { PROCUREMENT_WINDOW_FOLLOW_BATCH_SIZE: 50 } as ProcurementEnv,
  );
  const service = new WindowSweepService(prisma, new WindowSweepRepository(prisma), transition, {
    now: async () => new Date(locked.closesAt),
  } as DatabaseClock);
  return { service, enqueue, release, findFirst, updateMany, tx, row: () => committed };
}

describe('sweeping an EXTEND window', () => {
  it.each([
    { closesAt: new Date('2026-01-04T01:00:00Z') },
    { id: 'AGG_2' },
    { organizationId: 'ORG-B' },
    { productId: 'PRD_2' },
    { status: 'READY' },
    { openedAt: new Date('2025-12-31T00:00:00Z') },
    { windowHours: 1 },
    { minQuantity: 99 },
    { shortfallPolicy: 'REFER' },
    { settingVersion: null },
    { totalQuantity: 12n },
    { demandCount: 3 },
    { extensionCount: 2 },
    { version: 5 },
    { updatedAt: locked.updatedAt },
    { sweepFence: 'another-claim' },
  ] satisfies Partial<DemandAggregation>[])(
    'rolls back a mismatched write %p before publication',
    async (fault) => {
      const h = sweepWithFaultOnce(fault);
      await expect(h.service.step(target, leaseSeconds)).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(h.findFirst).toHaveBeenNthCalledWith(2, {
        where: { organizationId: locked.organizationId, id: locked.id },
      });
      expect(h.row()).toEqual(locked);
      expect(h.enqueue).not.toHaveBeenCalled();
      expect(h.release).not.toHaveBeenCalled();
    },
  );

  it('retries the rolled-back extension once and fences out a replay after commit', async () => {
    const h = sweepWithFaultOnce({ closesAt: new Date('2026-01-04T01:00:00Z') });
    const step = () => h.service.step(target, leaseSeconds);
    await expect(step()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await expect(step()).resolves.toMatchObject({ result: 'ENDED', pending: false });
    await expect(step()).resolves.toEqual({ result: 'NOT_OWNER', pending: false });
    const closesAt = new Date('2026-01-05T00:00:00Z');
    expect(h.row()).toEqual({
      ...locked,
      closesAt,
      updatedAt: locked.closesAt,
      extensionCount: 3,
      version: 6,
      sweepFence: null,
      sweepLeaseUntil: null,
    });
    expect(h.updateMany).toHaveBeenCalledTimes(2);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith(h.tx, {
      aggregateId: locked.id,
      organizationId: locked.organizationId,
      occurredAt: locked.closesAt,
      eventName: 'AGGREGATION_WINDOW_EXTENDED',
      payload: {
        aggregationId: locked.id,
        organizationId: locked.organizationId,
        productId: locked.productId,
        totalQuantity: 11,
        windows: 1,
        extensionCount: 3,
        previousClosesAt: locked.closesAt.toISOString(),
        closesAt: closesAt.toISOString(),
      },
    });
  });
});
