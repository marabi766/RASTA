import { parseProvinceProfile } from '@rasta/config';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { rulesForProfile, type ActiveRules } from '../rules/rules';
import { InAppRepository } from './in-app.repository';

const actor = { organizationId: 'ORG_A', userId: 'USR_A' };
const now = new Date('2026-09-10T00:00:00Z');
const parts = rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }));

// Inspect the predicates Prisma receives, including the transactional readbacks.
function harness(rules: ActiveRules) {
  const findMany = jest.fn().mockResolvedValue([]);
  const findFirst = jest.fn().mockResolvedValue(null);
  const updateMany = jest.fn().mockResolvedValue({ count: 0 });
  const client = { inAppNotification: { findMany, findFirst, updateMany } };
  const prisma = {
    client,
    transaction: (work: (tx: typeof client) => Promise<unknown>) => work(client),
  } as unknown as PrismaService;
  const enqueue = jest.fn();
  const repository = new InAppRepository(prisma, { enqueue } as unknown as EventPublisher, rules);
  return { repository, findMany, findFirst, updateMany, enqueue };
}

describe('in-app deployment scope', () => {
  const scope = {
    ...actor,
    expiresAt: { gt: now },
    ruleKey: { in: ['inspection.expiring'] },
  };

  it('keeps only owned inspections on the page even behind newer hidden notices', async () => {
    const { repository, findMany } = harness(parts);
    // Newest first, all unexpired and unread. Apply the requested scope before take.
    const rows = [
      { ...actor, ruleKey: 'insurance.expiring' },
      { ...actor, userId: 'USR_B', ruleKey: 'inspection.expiring' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'inspection.expiring' },
      { ...actor, ruleKey: 'maintenance.due' },
      { ...actor, id: 'NTN_2', ruleKey: 'inspection.expiring' },
      { ...actor, id: 'NTN_1', ruleKey: 'inspection.expiring' },
    ];
    findMany.mockImplementation(async ({ where, take }: { where: typeof scope; take: number }) =>
      rows
        .filter(
          (row) =>
            row.organizationId === where.organizationId &&
            row.userId === where.userId &&
            (!where.ruleKey || where.ruleKey.in.includes(row.ruleKey)),
        )
        .slice(0, take),
    );
    expect(await repository.listPage({ actor, now, limit: 2 })).toEqual({
      rows: rows.slice(4),
      hasMore: false,
    });
    expect(await repository.unreadCount(actor, 3, now)).toBe(2);
  });

  it('scopes every state and cursor before lookahead and the unread cap', async () => {
    const { repository, findMany } = harness(parts);
    const cursor = { createdAt: now, id: 'NTN_BOUNDARY' };
    for (const state of [undefined, 'UNREAD', 'READ', 'DISMISSED'] as const) {
      await repository.listPage({ actor, now, limit: 1, cursor, state });
      expect(findMany).toHaveBeenLastCalledWith({
        where: expect.objectContaining({ ...scope, AND: expect.any(Array) }),
        orderBy: expect.any(Array),
        take: 2,
      });
    }
    await repository.unreadCount(actor, 3, now);
    expect(findMany).toHaveBeenLastCalledWith({
      where: { ...scope, readAt: null, dismissedAt: null },
      select: { id: true },
      take: 3,
    });
  });

  it('scopes detail, conditional updates and readbacks without auditing a miss', async () => {
    const { repository, findFirst, updateMany, enqueue } = harness(parts);
    const id = 'NTN_RETAINED';
    await expect(repository.findOwned(actor, id, now)).resolves.toBeNull();
    await expect(repository.markRead(actor, id, now)).resolves.toBeNull();
    await expect(repository.dismiss(actor, id, now)).resolves.toBeNull();
    await expect(repository.markAllRead(actor, now)).resolves.toBe(0);
    expect(findFirst).toHaveBeenCalledTimes(3);
    for (const [query] of findFirst.mock.calls) {
      expect(query).toEqual({ where: { ...scope, id } });
    }
    expect(updateMany.mock.calls.map(([query]) => query.where)).toEqual([
      { ...scope, id, readAt: null },
      { ...scope, id, readAt: null, dismissedAt: null },
      { ...scope, id, dismissedAt: null },
      { ...scope, readAt: null, dismissedAt: null },
    ]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('denies all rows for an empty selection and accepts a newly enabled policy rule', async () => {
    const empty = harness(new Map());
    await empty.repository.findOwned(actor, 'NTN_RETAINED', now);
    expect(empty.findFirst).toHaveBeenCalledWith({
      where: { ...scope, ruleKey: { in: [] }, id: 'NTN_RETAINED' },
    });
    const enabled = harness(
      rulesForProfile(
        parseProvinceProfile({ provinceId: 'example', modules: ['parts', 'insurance'] }),
      ),
    );
    await enabled.repository.findOwned(actor, 'NTN_RETAINED', now);
    expect(enabled.findFirst).toHaveBeenCalledWith({
      where: {
        ...scope,
        ruleKey: { in: ['insurance.expiring', ...scope.ruleKey.in] },
        id: 'NTN_RETAINED',
      },
    });
  });
});
