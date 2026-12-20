import type { DemandAggregation } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { DemandRepository } from './demand.repository';

const window = {
  organizationId: 'ORG_A',
  id: 'AGG_1',
  status: 'LAPSED',
  demandsToFollow: 2,
} as DemandAggregation;

it('restricts contributions before ordering and taking the lookahead row', async () => {
  const findMany = jest.fn().mockResolvedValue([]);
  const repository = new DemandRepository({
    client: { demandRequest: { findMany } },
  } as unknown as PrismaService);
  const cursor = 'DMD_01JABCDEFGHJKMNPQRSTVWXYZ3';
  await repository.listDemands({ aggregationId: window.id, status: 'REFERRED', cursor, limit: 1 });
  expect(findMany).toHaveBeenCalledWith({
    where: {
      aggregationId: window.id,
      NOT: { status: 'WITHDRAWN' },
      status: 'REFERRED',
      id: { lt: cursor },
    },
    orderBy: { id: 'desc' },
    take: 2,
  });
});

function fixture(rows: unknown, changed = 1) {
  const repository = new DemandRepository({} as PrismaService);
  const update = jest.fn(async (_sql: TemplateStringsArray, ..._values: unknown[]) => changed);
  const query = jest.fn(async (_sql: TemplateStringsArray, ..._values: unknown[]) => rows);
  const tx = { $executeRaw: update, $queryRaw: query } as unknown as ExtendedPrismaClient;
  return {
    follow: (remaining: number) => repository.followed(tx, window, remaining),
    update,
    query,
  };
}

describe('DemandRepository.followed', () => {
  it.each([
    { reason: 'missing result', rows: undefined },
    { reason: 'no rows', rows: [] },
    { reason: 'null row', rows: [null] },
    { reason: 'missing flag', rows: [{}] },
    { reason: 'null flag', rows: [{ left: null }] },
    { reason: 'numeric zero', rows: [{ left: 0 }] },
    { reason: 'string flag', rows: [{ left: 'false' }] },
    { reason: 'duplicate negatives', rows: [{ left: false }, { left: false }] },
    { reason: 'contradictory rows', rows: [{ left: false }, { left: true }] },
    { reason: 'live demand', rows: [{ left: true }] },
  ])('aborts the final batch on $reason', async ({ rows }) => {
    const { follow, update, query } = fixture(rows);
    await expect(follow(0)).rejects.toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });
    expect(update).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('completes only after checking the same organization and window for submitted demands', async () => {
    const { follow, update, query } = fixture([{ left: false }]);
    await expect(follow(0)).resolves.toBeUndefined();
    expect(update).toHaveBeenCalledTimes(1);
    const [write, ...params] = update.mock.calls[0]!;
    expect(write.join('?').replace(/\s+/g, ' ').trim()).toBe(
      'UPDATE demand_aggregation SET demands_to_follow = ? WHERE organization_id = ? AND id = ? AND status = ? AND demands_to_follow = ?',
    );
    expect(params).toEqual([
      0,
      window.organizationId,
      window.id,
      window.status,
      window.demandsToFollow,
    ]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(update.mock.invocationCallOrder[0]!).toBeLessThan(query.mock.invocationCallOrder[0]!);
    const [read, ...scope] = query.mock.calls[0]!;
    expect(read.join('?').replace(/\s+/g, ' ').trim()).toBe(
      "SELECT EXISTS (SELECT 1 FROM demand_request WHERE organization_id = ? AND aggregation_id = ? AND status = 'SUBMITTED') AS left",
    );
    expect(scope).toEqual([window.organizationId, window.id]);
  });

  it('updates the count without querying on intermediate batches', async () => {
    const { follow, update, query } = fixture([]);
    await expect(follow(1)).resolves.toBeUndefined();
    expect(update).toHaveBeenCalledWith(
      expect.anything(),
      1,
      window.organizationId,
      window.id,
      window.status,
      window.demandsToFollow,
    );
    expect(query).not.toHaveBeenCalled();
  });

  it.each([0, 2])('skips the query when the count update affects %i rows', async (changed) => {
    const { follow, query } = fixture([{ left: false }], changed);
    await expect(follow(0)).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
    expect(query).not.toHaveBeenCalled();
  });
});
