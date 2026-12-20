import { createHash } from 'node:crypto';
import type { ProcurementEnv } from '../config/env';
import { demandIdsDigest } from '../events/events';
import type { EventPublisher } from '../events/publisher';
import type { DemandAggregation } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import type { DatabaseClock } from '../shared/clock';
import { ResumableSha256 } from '../shared/resumable-sha256';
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

describe('window end digest pagination', () => {
  const batchSize = 2;
  const tx = {} as ExtendedPrismaClient;
  const now = locked.closesAt;
  // These two code points sort in the opposite order as UTF-16 code units.
  const lower = 'D_\uE000';
  const higher = 'D_\u{10000}';

  function digestWindow(demandCount: number, prefix: string[] = []) {
    const window: DemandAggregation = {
      ...locked,
      minQuantity: 1,
      status: 'READY',
      closedAt: now,
      demandCount,
      endDigestState: ResumableSha256.fresh().update(prefix.join('\n')).save(),
      endDigestCursor: prefix.at(-1) ?? null,
      endDigestCounted: prefix.length,
    };
    const repository = new DemandRepository({} as PrismaService);
    const next = jest.spyOn(repository, 'nextDemandIds');
    const taken = jest.spyOn(repository, 'digestTaken').mockResolvedValue();
    const written = jest.spyOn(repository, 'digestWritten').mockResolvedValue();
    const enqueue = jest.fn();
    const transition = new WindowEnd(
      repository,
      { enqueue } as unknown as EventPublisher,
      { PROCUREMENT_WINDOW_FOLLOW_BATCH_SIZE: batchSize } as ProcurementEnv,
    );
    return { window, transition, next, taken, written, enqueue };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([1, 3])('rejects a final count of two when the window holds %i', async (count) => {
    const h = digestWindow(count, ['D_1']);
    h.next.mockResolvedValueOnce(['D_2']);
    await expect(h.transition.carryOn(tx, h.window, now)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(h.written).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    { fault: 'duplicate', prefix: [], page: ['D_2', 'D_2'], count: 3 },
    { fault: 'backward ID', prefix: [], page: ['D_3', 'D_2'], count: 2 },
    { fault: 'repeated cursor', prefix: ['D_1', 'D_2'], page: ['D_2', 'D_3'], count: 4 },
    { fault: 'before cursor', prefix: ['D_1', 'D_3'], page: ['D_2', 'D_4'], count: 5 },
    { fault: 'UTF-8 inversion', prefix: [], page: [higher, lower], count: 2 },
    { fault: 'UTF-8 cursor inversion', prefix: ['D_1', higher], page: [lower], count: 3 },
  ])('rejects $fault before hashing, saving or publishing', async ({ prefix, page, count }) => {
    const h = digestWindow(count, prefix);
    h.next.mockResolvedValueOnce(page);
    const update = jest.spyOn(ResumableSha256.prototype, 'update');
    await expect(h.transition.carryOn(tx, h.window, now)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(update).not.toHaveBeenCalled();
    expect(h.taken).not.toHaveBeenCalled();
    expect(h.written).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it.each([
    { order: 'ASCII', ids: ['D_1', 'D_2', 'D_3'], digest: demandIdsDigest(['D_1', 'D_2', 'D_3']) },
    {
      order: 'UTF-8',
      ids: ['D_1', lower, higher],
      digest: createHash('sha256').update(`D_1\n${lower}\n${higher}`).digest('hex'),
    },
  ])('matches a single pass in $order order and publishes once', async ({ ids, digest }) => {
    const h = digestWindow(ids.length);
    h.next
      .mockResolvedValueOnce(ids.slice(0, batchSize))
      .mockResolvedValueOnce(ids.slice(batchSize));
    await expect(h.transition.carryOn(tx, h.window, now)).resolves.toBe(true);
    expect(h.taken).toHaveBeenCalledTimes(1);
    expect(h.written).not.toHaveBeenCalled();
    expect(h.enqueue).not.toHaveBeenCalled();
    const saved = h.taken.mock.calls[0]![2];
    expect(saved).toMatchObject({ cursor: ids[1], counted: batchSize });
    const resumed: DemandAggregation = {
      ...h.window,
      endDigestState: Uint8Array.from(saved.state),
      endDigestCursor: saved.cursor,
      endDigestCounted: saved.counted,
    };
    await expect(h.transition.carryOn(tx, resumed, now)).resolves.toBe(false);
    expect(h.next).toHaveBeenLastCalledWith(tx, resumed, batchSize);
    expect(h.taken).toHaveBeenCalledTimes(1);
    expect(h.written).toHaveBeenCalledTimes(1);
    expect(h.written).toHaveBeenCalledWith(tx, resumed, { digest, counted: ids.length });
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith(tx, {
      aggregateId: locked.id,
      organizationId: locked.organizationId,
      occurredAt: now,
      eventName: 'DEMAND_AGGREGATED',
      payload: expect.objectContaining({ demandCount: ids.length, demandIdsSha256: digest }),
    });
  });
});

// Exercise the real sweep step and repositories. Each transaction sees its own staged write.
function sweepWithFaultOnce(
  fault: Partial<DemandAggregation> | null,
  initial: DemandAggregation = locked,
  finalIds: string[] = ['D_2'],
) {
  let committed = structuredClone(initial);
  let staged: DemandAggregation;
  const findFirst = jest.fn(async (): Promise<DemandAggregation | null> => structuredClone(staged));
  const updateMany = jest.fn(async ({ data }: { data: Partial<DemandAggregation> }) => {
    staged = { ...staged, ...data, ...fault };
    fault = {};
    return { count: 1 };
  });
  const release = jest.fn(async () => {
    staged = { ...staged, sweepFence: null, sweepLeaseUntil: null };
    return 1;
  });
  const finalize = jest.fn(async (digest: string, counted: number) => {
    staged = {
      ...staged,
      demandIdsSha256: digest,
      endDigestCounted: counted,
      endDigestState: null,
      endDigestCursor: null,
      ...fault,
    };
    if (fault === null) findFirst.mockResolvedValueOnce(null);
    fault = {};
    return 1;
  });
  const tx = {
    demandAggregation: { findFirst, updateMany },
    $queryRaw: jest
      .fn()
      .mockResolvedValue([{ organizationId: initial.organizationId, id: initial.id }]),
    $executeRaw(sql: TemplateStringsArray, ...values: unknown[]): Promise<number> {
      if (sql[0]?.includes('SET sweep_lease_until = NULL')) return release();
      const [digest, counted, org, id, status, previous] = values;
      expect(sql[0]).toContain('SET demand_ids_sha256');
      expect([org, id, status, previous]).toEqual([
        staged.organizationId,
        staged.id,
        staged.status,
        staged.endDigestCounted,
      ]);
      if (typeof digest !== 'string' || typeof counted !== 'number')
        throw new Error('Invalid digest write');
      return finalize(digest, counted);
    },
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
  const repository = new DemandRepository(prisma);
  jest.spyOn(repository, 'nextDemandIds').mockResolvedValue(finalIds);
  const transition = new WindowEnd(
    repository,
    { enqueue } as unknown as EventPublisher,
    { PROCUREMENT_WINDOW_FOLLOW_BATCH_SIZE: 50 } as ProcurementEnv,
  );
  const service = new WindowSweepService(prisma, new WindowSweepRepository(prisma), transition, {
    now: async () => new Date(locked.closesAt),
  } as DatabaseClock);
  return { service, enqueue, release, finalize, findFirst, updateMany, tx, row: () => committed };
}

describe('sweeping the last digest batch', () => {
  const pending = {
    ...locked,
    status: 'READY',
    minQuantity: 1,
    closedAt: locked.closesAt,
    endDigestState: ResumableSha256.fresh().update('D_1').save(),
    endDigestCursor: 'D_1',
    endDigestCounted: 1,
  } satisfies DemandAggregation;
  const digest = demandIdsDigest(['D_1', 'D_2']);

  it.each([
    null,
    { organizationId: 'ORG-B' },
    { id: 'AGG_2' },
    { status: 'LAPSED' },
    { demandIdsSha256: null },
    { demandIdsSha256: demandIdsDigest(['D_1']) },
    { demandCount: 3 },
    { endDigestCounted: 1 },
    { endDigestState: pending.endDigestState },
    { endDigestCursor: pending.endDigestCursor },
    { totalQuantity: 12n },
    { closedAt: null },
  ] satisfies (Partial<DemandAggregation> | null)[])(
    'rolls back a missing or inconsistent final row %p before enqueue',
    async (fault) => {
      const h = sweepWithFaultOnce(fault, pending);
      await expect(h.service.step(target, leaseSeconds)).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(h.finalize).toHaveBeenCalledWith(digest, pending.demandCount);
      expect(h.findFirst).toHaveBeenNthCalledWith(2, {
        where: { organizationId: pending.organizationId, id: pending.id },
      });
      expect(h.row()).toEqual(structuredClone(pending));
      expect(h.enqueue).not.toHaveBeenCalled();
      expect(h.release).not.toHaveBeenCalled();
    },
  );

  it('verifies an empty digest in the transaction that lapses the window', async () => {
    const h = sweepWithFaultOnce({}, { ...locked, demandCount: 0, totalQuantity: 0n }, []);
    await expect(h.service.step(target, leaseSeconds)).resolves.toMatchObject({
      result: 'ENDED',
      pending: false,
    });
    expect(h.finalize).toHaveBeenCalledWith(demandIdsDigest([]), 0);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith(
      h.tx,
      expect.objectContaining({
        eventName: 'AGGREGATION_LAPSED',
        payload: expect.objectContaining({
          demandCount: 0,
          demandIdsSha256: demandIdsDigest([]),
          reasonCode: 'NO_LIVE_DEMAND',
        }),
      }),
    );
  });

  it('retries from the committed cursor and enqueues once across a fenced replay', async () => {
    const h = sweepWithFaultOnce({ endDigestCursor: pending.endDigestCursor }, pending);
    const step = () => h.service.step(target, leaseSeconds);
    await expect(step()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await expect(step()).resolves.toEqual({ result: 'FOLLOWED', pending: false });
    await expect(step()).resolves.toEqual({ result: 'NOT_OWNER', pending: false });
    expect(h.row()).toEqual({
      ...pending,
      demandIdsSha256: digest,
      endDigestCounted: pending.demandCount,
      endDigestState: null,
      endDigestCursor: null,
      sweepFence: null,
      sweepLeaseUntil: null,
    });
    expect(h.finalize).toHaveBeenCalledTimes(2);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledTimes(1);
    expect(h.enqueue).toHaveBeenCalledWith(h.tx, {
      aggregateId: pending.id,
      organizationId: pending.organizationId,
      occurredAt: pending.closedAt,
      eventName: 'DEMAND_AGGREGATED',
      payload: expect.objectContaining({
        demandCount: pending.demandCount,
        demandIdsSha256: digest,
      }),
    });
  });
});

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
