import type { DemandAggregation } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import type { WindowEnd, WindowEnded } from './window-end';
import type { WindowSweepRepository } from './window-sweep.repository';
import { WindowSweepService } from './window-sweep.service';

const target = { organizationId: 'ORG_A', aggregationId: 'AGG_1', fence: 'sample-claim' };
const leaseSeconds = 60;
const closesAt = new Date('2026-01-04T00:00:00Z');
const due = {
  organizationId: target.organizationId,
  id: target.aggregationId,
  sweepFence: target.fence,
  status: 'OPEN',
  closesAt,
  endDigestState: null,
  demandsToFollow: 0,
} satisfies Partial<DemandAggregation>;
const following = {
  ...due,
  status: 'REFERRED',
  demandsToFollow: 2,
} satisfies Partial<DemandAggregation>;
const ended: WindowEnded = { outcome: { command: 'reachThreshold', to: 'READY' }, pending: false };

function sweep(locked: Partial<DemandAggregation> | null) {
  const tx = {} as ExtendedPrismaClient;
  const prisma = {
    transaction: <T>(work: (client: ExtendedPrismaClient) => Promise<T>): Promise<T> => work(tx),
  } as PrismaService;
  const lockForSweep = jest.fn().mockResolvedValue(locked);
  const renew = jest.fn();
  const release = jest.fn();
  const end = jest.fn().mockResolvedValue(ended);
  const carryOn = jest.fn().mockResolvedValue(true);
  const now = jest.fn().mockResolvedValue(closesAt);
  const service = new WindowSweepService(
    prisma,
    { lockForSweep, renew, release } as unknown as WindowSweepRepository,
    { end, carryOn } as unknown as WindowEnd,
    { now },
  );
  const step = () => service.step(target, leaseSeconds);
  return { tx, step, lockForSweep, now, end, carryOn, renew, release };
}

describe('WindowSweepService claim ownership', () => {
  it.each([
    ['missing window', null, 'NOT_FOUND'],
    ['due in another organization', { ...due, organizationId: 'ORG_B' }, 'NOT_FOUND'],
    ['another due window', { ...due, id: 'AGG_2' }, 'NOT_FOUND'],
    ['follow-up in another organization', { ...following, organizationId: 'ORG_B' }, 'NOT_FOUND'],
    ['another follow-up window', { ...following, id: 'AGG_2' }, 'NOT_FOUND'],
    ['reclaimed window', { ...due, sweepFence: 'new-claim' }, 'NOT_OWNER'],
  ] as const)('leaves the lease and work untouched for %s', async (_, locked, result) => {
    const h = sweep(locked);
    await expect(h.step()).resolves.toEqual({ result, pending: false });
    expect(h.now).not.toHaveBeenCalled();
    expect(h.end).not.toHaveBeenCalled();
    expect(h.carryOn).not.toHaveBeenCalled();
    expect(h.renew).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });

  it('ends a matching window at its deadline once and rejects replay after release', async () => {
    const h = sweep(due);
    h.release.mockImplementationOnce(() => {
      h.lockForSweep.mockResolvedValue({ ...due, status: 'READY', sweepFence: null });
    });
    await expect(h.step()).resolves.toEqual({ result: 'ENDED', ...ended });
    await expect(h.step()).resolves.toEqual({ result: 'NOT_OWNER', pending: false });
    expect(h.lockForSweep).toHaveBeenCalledWith(h.tx, target.organizationId, target.aggregationId);
    expect(h.end).toHaveBeenCalledTimes(1);
    expect(h.end).toHaveBeenCalledWith(h.tx, due, closesAt);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release).toHaveBeenCalledWith(h.tx, due, target.fence);
    expect(h.carryOn).not.toHaveBeenCalled();
    expect(h.renew).not.toHaveBeenCalled();
  });

  it('renews a matching window with more work after one follow-up batch', async () => {
    const h = sweep(following);
    await expect(h.step()).resolves.toEqual({ result: 'FOLLOWED', pending: true });
    expect(h.carryOn).toHaveBeenCalledTimes(1);
    expect(h.carryOn).toHaveBeenCalledWith(h.tx, following, closesAt);
    expect(h.renew).toHaveBeenCalledTimes(1);
    expect(h.renew).toHaveBeenCalledWith(h.tx, following, target.fence, leaseSeconds);
    expect(h.end).not.toHaveBeenCalled();
    expect(h.release).not.toHaveBeenCalled();
  });
});
