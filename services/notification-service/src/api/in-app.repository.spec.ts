import { parseProvinceProfile } from '@rasta/config';
import { runWithContext } from '@rasta/nest-common';
import type { Prisma } from '../generated/prisma';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { rulesForProfile, type ActiveRules } from '../rules/rules';
import { InAppRepository, type ListPageInput } from './in-app.repository';

const actor = { organizationId: 'ORG_A', userId: 'USR_A' };
const now = new Date('2026-09-10T00:00:00Z');
const parts = rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }));

// Inspect the predicates Prisma receives, including the transactional readbacks.
function harness(rules: ActiveRules) {
  const findMany = jest.fn().mockResolvedValue([]);
  const findFirst = jest.fn().mockResolvedValue(null);
  const updateMany = jest.fn().mockResolvedValue({ count: 0 });
  const query = jest.fn().mockResolvedValue([]);
  const client = { $queryRaw: query, inAppNotification: { findMany, findFirst, updateMany } };
  const prisma = {
    client,
    transaction: (work: (tx: typeof client) => Promise<unknown>) => work(client),
  } as unknown as PrismaService;
  const enqueue = jest.fn();
  const repository = new InAppRepository(prisma, { enqueue } as unknown as EventPublisher, rules);
  const listPage = (input: ListPageInput) =>
    runWithContext(
      {
        correlationId: 'COR',
        requestId: 'REQ',
        roles: [],
        organizationIds: [actor.organizationId],
        authType: 'USER',
        ...actor,
        startedAt: 0,
      },
      async () => repository.listPage(input),
    );
  return { repository, query, listPage, findMany, findFirst, updateMany, enqueue };
}

describe('in-app deployment scope', () => {
  const scope = {
    ...actor,
    expiresAt: { gt: now },
    ruleKey: { in: ['inspection.expiring'] },
  };

  it('keeps only owned inspections on the page even behind newer hidden notices', async () => {
    const { repository, findMany, query, listPage } = harness(parts);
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
    query.mockImplementation(async ({ values }: Prisma.Sql) => {
      const [org, user, expiry, rule, take] = values;
      expect(expiry).toBe(now.toISOString());
      return rows
        .filter((r) => r.organizationId === org && r.userId === user && r.ruleKey === rule)
        .slice(0, Number(take));
    });
    expect(await listPage({ actor, now, limit: 2 })).toEqual({
      rows: rows.slice(4),
      hasMore: false,
    });
    expect(await repository.unreadCount(actor, 3, now)).toBe(2);
  });

  it('refuses a mismatched tenant or recipient before executing raw SQL', async () => {
    const { listPage, query } = harness(parts);
    for (const other of [
      { ...actor, organizationId: 'ORG_B' },
      { ...actor, userId: 'USR_B' },
    ]) {
      await expect(listPage({ actor: other, now, limit: 1 })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
    expect(query).not.toHaveBeenCalled();
  });

  it('returns an empty inbox without a query when all rules are paused', async () => {
    const { listPage, query } = harness(new Map());
    await expect(listPage({ actor, now, limit: 1 })).resolves.toEqual({ rows: [], hasMore: false });
    expect(query).not.toHaveBeenCalled();
  });

  it('scopes every state and cursor before lookahead and the unread cap', async () => {
    const { repository, findMany, query, listPage } = harness(parts);
    const cursor = { createdAtUtc: '2026-09-09T23:59:59.123900Z', id: 'NTN_BOUNDARY' };
    for (const [state, predicate] of [
      [undefined, 'dismissed_at IS NULL'],
      ['UNREAD', 'read_at IS NULL AND dismissed_at IS NULL'],
      ['READ', 'read_at IS NOT NULL AND dismissed_at IS NULL'],
      ['DISMISSED', 'dismissed_at IS NOT NULL'],
    ] as const) {
      await listPage({ actor, now, limit: 1, cursor, state });
      const sql = query.mock.lastCall![0] as Prisma.Sql;
      expect(sql.values).toEqual([
        actor.organizationId,
        actor.userId,
        now.toISOString(),
        'inspection.expiring',
        cursor.createdAtUtc,
        cursor.id,
        2,
      ]);
      expect(sql.sql).toContain(
        `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAtUtc"`,
      );
      expect(sql.sql.replace(/\s+/g, ' ').trim()).toContain(
        'WHERE organization_id = ? AND user_id = ? AND expires_at > ?::timestamptz AND rule_key IN (?) AND ' +
          predicate +
          ' AND (created_at, id COLLATE "C") < (?::timestamptz, ?) ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT ?',
      );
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
