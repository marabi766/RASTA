import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { WindowSweepRepository } from './window-sweep.repository';

const window = { organizationId: 'ORG_A', id: 'AGG_1' };
const fence = 'sample-claim';
const leaseSeconds = 60;

describe('WindowSweepRepository.lockForSweep', () => {
  const reread = { ...window, sweepFence: fence };

  function setup(rows: (typeof window)[]) {
    const repository = new WindowSweepRepository({} as PrismaService);
    const queryRaw = jest
      .fn<Promise<typeof rows>, [TemplateStringsArray, ...unknown[]]>()
      .mockResolvedValue(rows);
    const findFirst = jest.fn().mockResolvedValue(reread);
    const tx = {
      $queryRaw: queryRaw,
      demandAggregation: { findFirst },
    } as unknown as ExtendedPrismaClient;
    return {
      lock: () => repository.lockForSweep(tx, window.organizationId, window.id),
      queryRaw,
      findFirst,
    };
  }

  it('returns null without rereading when no row was locked', async () => {
    const { lock, findFirst } = setup([]);
    await expect(lock()).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'duplicate rows', rows: [window, window] },
    { reason: 'another tenant', rows: [{ ...window, organizationId: 'ORG_B' }] },
    { reason: 'another window', rows: [{ ...window, id: 'AGG_2' }] },
  ])('rejects $reason without rereading', async ({ rows }) => {
    const { lock, findFirst } = setup(rows);
    await expect(lock()).rejects.toMatchObject({
      code: 'OPTIMISTIC_LOCK_FAILED',
      internalContext: { aggregate: 'DemandAggregation', id: window.id },
    });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('locks and rereads only the requested window in its organization', async () => {
    const { lock, queryRaw, findFirst } = setup([window]);
    await expect(lock()).resolves.toBe(reread);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [sql, ...values] = queryRaw.mock.calls[0]!;
    expect(sql.join('?').replace(/\s+/g, ' ').trim()).toBe(
      'SELECT organization_id AS "organizationId", id FROM demand_aggregation WHERE organization_id = ? AND id = ? FOR UPDATE',
    );
    expect(values).toEqual([window.organizationId, window.id]);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledWith({ where: window });
  });
});

describe.each(['renew', 'release'] as const)('WindowSweepRepository.%s', (method) => {
  function settle(count: number): Promise<void> {
    const repository = new WindowSweepRepository({} as PrismaService);
    const tx = {
      $executeRaw: async (sql: TemplateStringsArray, ...values: unknown[]): Promise<number> => {
        expect(sql.join('?').replace(/\s+/g, ' ').trim()).toMatch(
          /WHERE organization_id = \? AND id = \? AND sweep_fence = \?$/,
        );
        const claim = [window.organizationId, window.id, fence];
        expect(values).toEqual(method === 'renew' ? [leaseSeconds, ...claim] : claim);
        return count;
      },
    } as unknown as ExtendedPrismaClient;
    return method === 'renew'
      ? repository.renew(tx, window, fence, leaseSeconds)
      : repository.release(tx, window, fence);
  }

  it.each([0, 2])('rejects settlement when the fenced update affects %i rows', async (count) => {
    await expect(settle(count)).rejects.toMatchObject({
      code: 'OPTIMISTIC_LOCK_FAILED',
      internalContext: { aggregate: 'DemandAggregation', id: window.id },
    });
  });

  it('settles only the claimed window in its organization', async () => {
    expect.assertions(3);
    await expect(settle(1)).resolves.toBeUndefined();
  });
});
