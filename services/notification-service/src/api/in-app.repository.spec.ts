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
    ruleKey: {
      in: [
        'inspection.expiring',
        'payment.refund-unreconciled',
        'payment.refunded',
        'payment.refund-failed',
      ],
    },
  };

  it('keeps only owned inspections and refunds on the page behind newer hidden notices', async () => {
    const { repository, findMany, query, listPage } = harness(parts);
    // Newest first, all unexpired and unread. Apply the requested scope before take.
    const rows = [
      { ...actor, ruleKey: 'insurance.expiring' },
      { ...actor, userId: 'USR_B', ruleKey: 'inspection.expiring' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'inspection.expiring' },
      { ...actor, ruleKey: 'maintenance.due' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'payment.refund-unreconciled' },
      { ...actor, userId: 'USR_B', ruleKey: 'payment.refund-unreconciled' },
      { ...actor, organizationId: 'ORG_B', ruleKey: 'payment.refunded' },
      { ...actor, userId: 'USR_B', ruleKey: 'payment.refund-failed' },
      { ...actor, id: 'NTN_4', ruleKey: 'payment.refunded' },
      { ...actor, id: 'NTN_3', ruleKey: 'payment.refund-failed' },
      { ...actor, id: 'NTN_2', ruleKey: 'payment.refund-unreconciled' },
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
      const [org, user, expiry, ...rest] = values;
      const take = rest.pop();
      expect(expiry).toBe(now.toISOString());
      return rows
        .filter((r) => r.organizationId === org && r.userId === user && rest.includes(r.ruleKey))
        .slice(0, Number(take));
    });
    expect(await listPage({ actor, now, limit: 4 })).toEqual({
      rows: rows.slice(-4),
      hasMore: false,
    });
    expect((query.mock.lastCall![0] as Prisma.Sql).values.slice(3, -1)).toEqual(scope.ruleKey.in);
    expect(await listPage({ actor, now, limit: 1, ruleKey: 'inspection.expiring' })).toEqual({
      rows: rows.slice(-1),
      hasMore: false,
    });
    expect(await repository.unreadCount(actor, 5, now)).toBe(4);
  });

  it('cannot expand the deployment scope with a disabled rule', async () => {
    const { listPage, query } = harness(parts);
    await expect(
      listPage({ actor, now, limit: 1, ruleKey: 'insurance.expiring' }),
    ).resolves.toEqual({
      rows: [],
      hasMore: false,
    });
    expect(query).not.toHaveBeenCalled();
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
        ...scope.ruleKey.in,
        cursor.createdAtUtc,
        cursor.id,
        2,
      ]);
      expect(sql.sql).toContain(
        `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAtUtc"`,
      );
      expect(sql.sql.replace(/\s+/g, ' ').trim()).toContain(
        'WHERE organization_id = ? AND user_id = ? AND expires_at > ?::timestamptz AND rule_key IN (?,?,?,?) AND ' +
          predicate +
          ' AND (created_at, id COLLATE "C") < (?::timestamptz, ?) ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT ?',
      );
      await listPage({ actor, now, limit: 1, cursor, state, ruleKey: 'inspection.expiring' });
      const filtered = query.mock.lastCall![0] as Prisma.Sql;
      expect(filtered.values).toEqual([
        actor.organizationId,
        actor.userId,
        now.toISOString(),
        'inspection.expiring',
        cursor.createdAtUtc,
        cursor.id,
        2,
      ]);
      expect(filtered.sql).toBe(sql.sql.replace('IN (?,?,?,?)', 'IN (?)'));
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

describe('in-app transactional readback', () => {
  const id = 'NTN_RETAINED';
  const original = {
    ...actor,
    id,
    ruleKey: 'inspection.expiring',
    createdAt: now,
    occurredAt: now,
    expiresAt: new Date('2026-09-11T00:00:00Z'),
    readAt: null as Date | null,
    dismissedAt: null as Date | null,
  };
  const earlier = new Date(now.getTime() - 1);
  const retry = new Date(now.getTime() + 1);
  const missing = { status: 404, code: 'NOT_FOUND', message: 'Notification not found' };

  beforeEach(() => {
    jest.useFakeTimers({ now });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  // Stage both writes. Only a fulfilled transaction callback commits either one.
  function fixture(readAt: Date | null = null) {
    let stored = { ...original, readAt };
    const outbox: unknown[] = [];
    const reread = jest.fn((row: typeof original): typeof original | null => row);
    const enqueue = jest.fn((tx: { events: unknown[] }, event: unknown) => tx.events.push(event));
    const prisma = {
      async transaction(work: (tx: unknown) => Promise<unknown>) {
        const draft = { ...stored };
        const events: unknown[] = [];
        const result = await work({
          events,
          inAppNotification: {
            updateMany({
              where,
              data,
            }: {
              where: Partial<typeof original>;
              data: Partial<typeof original>;
            }) {
              if (
                (where.readAt === null && draft.readAt) ||
                (where.dismissedAt === null && draft.dismissedAt)
              ) {
                return { count: 0 };
              }
              Object.assign(draft, data);
              return { count: 1 };
            },
            findFirst: () => reread({ ...draft }),
          },
        });
        stored = draft;
        outbox.push(...events);
        return result;
      },
    };
    const repository = new InAppRepository(
      prisma as unknown as PrismaService,
      { enqueue } as unknown as EventPublisher,
      parts,
    );
    return { repository, reread, enqueue, outbox, stored: () => stored };
  }

  describe.each(['markRead', 'dismiss'] as const)('%s', (operation) => {
    it.each([
      ['missing', null],
      ['tenant', { organizationId: 'ORG_B' }],
      ['recipient', { userId: 'USR_B' }],
      ['id', { id: 'NTN_OTHER' }],
      ['paused rule', { ruleKey: 'insurance.expiring' }],
      ['expired', { expiresAt: earlier }],
      ['expiry boundary', { expiresAt: now }],
      ['invalid expiry', { expiresAt: new Date(NaN) }],
      ['invalid creation', { createdAt: new Date(NaN) }],
      ['invalid occurrence', { occurredAt: new Date(NaN) }],
      ['unread', { readAt: null }],
      ['wrong read timestamp', { readAt: earlier }],
      ['wrong dismissal state', { dismissedAt: operation === 'dismiss' ? null : now }],
      ['wrong dismissal timestamp', { dismissedAt: earlier }],
    ] as const)('rolls back before enqueue on %s and permits one clean retry', async (_, patch) => {
      const { repository, reread, enqueue, stored, outbox } = fixture();
      reread.mockImplementationOnce((row) => patch && { ...row, ...patch });
      await expect(repository[operation](actor, id, now)).rejects.toMatchObject(missing);
      expect(stored()).toEqual(original);
      expect(enqueue).not.toHaveBeenCalled();
      expect(outbox).toEqual([]);

      const expected = {
        ...original,
        readAt: retry,
        dismissedAt: operation === 'dismiss' ? retry : null,
      };
      await expect(repository[operation](actor, id, retry)).resolves.toEqual({
        row: expected,
        updated: true,
      });
      await expect(
        repository[operation](actor, id, new Date(retry.getTime() + 1)),
      ).resolves.toEqual({ row: expected, updated: false });
      expect(stored()).toEqual(expected);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toMatchObject({
        eventName: operation === 'dismiss' ? 'NOTIFICATION_DISMISSED' : 'NOTIFICATION_READ',
        aggregateId: id,
        payload: { ...actor, notificationId: id, occurredAt: retry.toISOString() },
      });
    });

    it('rejects a stale unread result even if another request won the update', async () => {
      const { repository, reread, stored, outbox } = fixture();
      await repository[operation](actor, id, now);
      const committed = stored();
      reread.mockReturnValueOnce(original);
      await expect(repository[operation](actor, id, retry)).rejects.toMatchObject(missing);
      expect(stored()).toEqual(committed);
      expect(outbox).toHaveLength(1);
    });

    it('rolls back both staged writes if enqueue fails', async () => {
      const { repository, enqueue, stored, outbox } = fixture();
      const failure = new Error('outbox unavailable');
      enqueue.mockImplementationOnce((tx, event) => {
        tx.events.push(event);
        throw failure;
      });
      await expect(repository[operation](actor, id, now)).rejects.toBe(failure);
      expect(stored()).toEqual(original);
      expect(outbox).toEqual([]);
    });

    it('rechecks retention if the row expires during the update', async () => {
      const { repository, reread, enqueue, stored } = fixture();
      reread.mockImplementationOnce((row) => {
        jest.setSystemTime(row.expiresAt);
        return row;
      });
      await expect(repository[operation](actor, id, now)).rejects.toMatchObject(missing);
      expect(stored()).toEqual(original);
      expect(enqueue).not.toHaveBeenCalled();
    });
  });

  it('preserves a prior read and never announces it again on dismissal', async () => {
    const { repository, outbox, reread, stored } = fixture(earlier);
    reread.mockImplementationOnce((row) => ({ ...row, dismissedAt: earlier }));
    await expect(repository.dismiss(actor, id, now)).rejects.toMatchObject(missing);
    expect(stored()).toEqual({ ...original, readAt: earlier });
    const dismissed = { ...original, readAt: earlier, dismissedAt: now };
    await expect(repository.dismiss(actor, id, now)).resolves.toEqual({
      row: dismissed,
      updated: true,
    });
    const unchanged = { row: dismissed, updated: false };
    await expect(repository.dismiss(actor, id, retry)).resolves.toEqual(unchanged);
    await expect(repository.markRead(actor, id, retry)).resolves.toEqual(unchanged);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ payload: { markedReadByDismissal: false } });
  });
});
