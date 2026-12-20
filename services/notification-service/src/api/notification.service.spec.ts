import { parseProvinceProfile } from '@rasta/config';
import { RastaError, runWithContext, type RequestContext } from '@rasta/nest-common';
import { rulesForProfile } from '../rules/rules';
import type { EventPublisher } from '../events/publisher';
import { notificationInAppTransitionsTotal } from '../observability/metrics';
import type { PrismaService } from '../prisma/prisma.service';
import { InAppRepository, type InboxRow } from './in-app.repository';
import { NotificationApiService } from './notification.service';
import { notificationViewSchema } from './notification.view';
import { decodeCursor, encodeCursor } from './notification.cursor';
import type { ScrubbedLogger } from '../logging/scrub';

/**
 * The service with synthetic data. What is proven here is the shape of
 * each answer and the idempotency/404 decisions; the ownership predicate
 * itself is proven against PostgreSQL in `test/api.int-spec.ts`.
 */

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    correlationId: 'COR',
    requestId: 'REQ',
    roles: [],
    organizationIds: ['ORG_A'],
    authType: 'USER',
    userId: 'USR_A',
    organizationId: 'ORG_A',
    startedAt: 0,
    ...overrides,
  };
}

function row(overrides: Partial<InboxRow> = {}): InboxRow {
  const createdAt = overrides.createdAt ?? new Date('2026-09-17T06:00:01.000Z');
  return {
    id: 'NTN_1',
    deliveryId: 'NTD_1',
    intentId: 'NTI_1',
    organizationId: 'ORG_A',
    userId: 'USR_A',
    ruleKey: 'inspection.expiring',
    severity: 'WARNING',
    classification: 'ROUTINE',
    subjectType: 'TechnicalInspection',
    subjectId: 'INSP_1',
    title: 't',
    body: 'b',
    actionPath: null,
    occurredAt: new Date('2026-09-17T06:00:00.000Z'),
    readAt: null,
    dismissedAt: null,
    expiresAt: new Date('2026-11-16T06:00:00.000Z'),
    createdAt,
    createdAtUtc: Number.isFinite(createdAt.getTime())
      ? createdAt.toISOString().replace('Z', '000Z')
      : '',
    ...overrides,
  };
}

function logger(): ScrubbedLogger & { lines: string[] } {
  const lines: string[] = [];
  const push = (m: string) => void lines.push(m);
  return { lines, info: push, warn: push, error: push, debug: push };
}

function fake(rows: InboxRow[]) {
  const calls: Record<string, unknown[]> = {};
  const record = (name: string, args: unknown[]) => (calls[name] = [...(calls[name] ?? []), args]);
  const repository = {
    listPage: jest.fn(async (input: { limit: number; cursor?: { id: string } }) => {
      record('listPage', [input]);
      return { rows: rows.slice(0, input.limit), hasMore: rows.length > input.limit };
    }),
    unreadCount: jest.fn(async (_actor: unknown, cap: number) =>
      Math.min(rows.filter((r) => !r.readAt).length, cap),
    ),
    findOwned: jest.fn(
      async (_actor: unknown, id: string) => rows.find((r) => r.id === id) ?? null,
    ),
    markRead: jest.fn(async (_actor: unknown, id: string, now: Date) => {
      record('markRead', [id]);
      const found = rows.find((r) => r.id === id);
      if (!found) return null;
      const updated = found.readAt === null;
      if (updated) found.readAt = now;
      return { row: found, updated };
    }),
    dismiss: jest.fn(async (_actor: unknown, id: string, now: Date) => {
      record('dismiss', [id]);
      const found = rows.find((r) => r.id === id);
      if (!found) return null;
      const updated = found.dismissedAt === null;
      if (updated) {
        found.dismissedAt = now;
        found.readAt ??= now;
      }
      return { row: found, updated };
    }),
    markAllRead: jest.fn(async (_actor: unknown, now: Date) => {
      let n = 0;
      for (const r of rows) {
        if (!r.readAt && !r.dismissedAt) {
          r.readAt = now;
          n += 1;
        }
      }
      return n;
    }),
  } as unknown as InAppRepository;
  return { repository, calls };
}

const asUser = <T>(fn: () => Promise<T>): Promise<T> => runWithContext(context(), async () => fn());

describe('NotificationApiService', () => {
  const now = new Date('2026-09-18T00:00:00Z');
  const parts = rulesForProfile(
    parseProvinceProfile({ provinceId: 'example', modules: ['parts'] }),
  );
  const missing = { code: 'NOT_FOUND', status: 404, message: 'Notification not found' };

  beforeEach(() => {
    jest.useFakeTimers({ now });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  const hidden = [
    { reason: 'another tenant', fields: { organizationId: 'ORG_B' } },
    { reason: 'another recipient', fields: { userId: 'USR_B' } },
    { reason: 'a disabled rule', fields: { ruleKey: 'insurance.expiring' } },
    { reason: 'an unknown rule', fields: { ruleKey: 'unknown' } },
    { reason: 'past expiry', fields: { expiresAt: new Date(now.getTime() - 1) } },
    { reason: 'exact expiry', fields: { expiresAt: now } },
    { reason: 'invalid expiry', fields: { expiresAt: new Date(NaN) } },
    { reason: 'an invalid read timestamp', fields: { readAt: new Date(NaN) } },
  ];

  it.each(hidden)('rejects the entire page when the cursor row has $reason', async ({ fields }) => {
    const { repository } = fake([row({ id: 'NTN_3' }), row({ id: 'NTN_2', ...fields }), row()]);
    const service = new NotificationApiService(repository, logger(), parts);
    await expect(asUser(() => service.list({ limit: 2 }))).rejects.toMatchObject(missing);
  });

  it.each([
    {
      reason: 'a truncated sort key',
      rows: [row({ createdAtUtc: row().createdAt.toISOString() })],
      hasMore: false,
    },
    {
      reason: 'a mismatched sort key',
      rows: [row({ createdAtUtc: '2026-09-17T06:00:01.123400Z' })],
      hasMore: false,
    },
    {
      reason: 'ascending IDs on an exact tie',
      rows: [row(), row({ id: 'NTN_2' })],
      hasMore: false,
    },
    {
      reason: 'ascending microseconds despite descending IDs',
      rows: [row({ id: 'NTN_3' }), row({ createdAtUtc: '2026-09-17T06:00:01.000001Z' })],
      hasMore: false,
    },
    { reason: 'duplicate IDs', rows: [row(), row()], hasMore: false },
    { reason: 'too many rows', rows: [row(), row({ id: 'b' }), row({ id: 'c' })], hasMore: false },
    { reason: 'a short non-final page', rows: [row()], hasMore: true },
    { reason: 'a malformed ID', rows: [row({ id: '' })], hasMore: false },
    {
      reason: 'an invalid creation date',
      rows: [row({ createdAt: new Date(NaN) })],
      hasMore: false,
    },
    {
      reason: 'a newer row after an older row',
      rows: [row(), row({ id: 'NTN_2', createdAt: now })],
      hasMore: false,
    },
    {
      reason: 'a dismissed inbox row',
      rows: [row({ readAt: now, dismissedAt: now })],
      hasMore: false,
    },
  ])('refuses a page with $reason', async ({ rows, hasMore }) => {
    const { repository } = fake([]);
    jest.mocked(repository.listPage).mockResolvedValue({ rows, hasMore });
    const service = new NotificationApiService(repository, logger(), parts);
    await expect(asUser(() => service.list({ limit: 2 }))).rejects.toMatchObject(missing);
  });

  it('rejects rows at or before the cursor position in newest-first order', async () => {
    const cursor = encodeCursor(row());
    for (const result of [row(), row({ id: 'NTN_2', createdAt: now })]) {
      const { repository } = fake([result]);
      const service = new NotificationApiService(repository, logger(), parts);
      await expect(asUser(() => service.list({ limit: 1, cursor }))).rejects.toMatchObject(missing);
    }
  });

  it('only accepts archived rows for the dismissed filter', async () => {
    const { repository } = fake([row({ readAt: now, dismissedAt: now })]);
    const service = new NotificationApiService(repository, logger(), parts);
    await expect(asUser(() => service.list({ limit: 2, state: 'READ' }))).rejects.toMatchObject(
      missing,
    );
    await expect(
      asUser(() => service.list({ limit: 2, state: 'DISMISSED' })),
    ).resolves.toMatchObject({
      items: [{ id: 'NTN_1', state: 'DISMISSED' }],
    });
  });

  it.each(['markRead', 'dismiss'] as const)(
    'does not report an unconfirmed %s as successful',
    async (operation) => {
      const { repository } = fake([row()]);
      const log = logger();
      const service = new NotificationApiService(repository, log, parts);
      jest.mocked(repository[operation]).mockResolvedValue({ row: row(), updated: false });
      await expect(asUser(() => service[operation]('NTN_1'))).rejects.toMatchObject(missing);
      expect(log.lines).toEqual([]);
    },
  );

  describe.each([...hidden, { reason: 'a different ID', fields: { id: 'NTN_OTHER' } }])(
    'repository returns $reason',
    ({ fields }) => {
      it('answers like an absent ID before any transition or idempotent reply', async () => {
        const { repository } = fake([]);
        const service = new NotificationApiService(repository, logger(), parts);
        for (const timestamps of [{}, { readAt: now, dismissedAt: now }]) {
          jest.mocked(repository.findOwned).mockResolvedValue(row({ ...timestamps, ...fields }));
          for (const operation of ['get', 'markRead', 'dismiss'] as const) {
            await expect(asUser(() => service[operation]('NTN_1'))).rejects.toMatchObject(missing);
          }
        }
        expect(repository.markRead).not.toHaveBeenCalled();
        expect(repository.dismiss).not.toHaveBeenCalled();
      });

      it.each(['markRead', 'dismiss'] as const)(
        'rejects a substituted %s result before logging',
        async (operation) => {
          const { repository } = fake([row()]);
          const log = logger();
          const service = new NotificationApiService(repository, log, parts);
          for (const updated of [true, false]) {
            jest.mocked(repository[operation]).mockResolvedValue({
              row: row({
                readAt: now,
                dismissedAt: operation === 'dismiss' ? now : null,
                ...fields,
              }),
              updated,
            });
            await expect(asUser(() => service[operation]('NTN_1'))).rejects.toMatchObject(missing);
          }
          expect(repository[operation]).toHaveBeenCalledTimes(2);
          expect(log.lines).toEqual([]);
        },
      );
    },
  );

  it('answers identically for disabled and unknown rules before any lookup', async () => {
    const { repository } = fake([]);
    const service = new NotificationApiService(repository, logger(), parts);
    for (const ruleKey of ['insurance.expiring', 'unknown.rule']) {
      await expect(asUser(() => service.list({ limit: 1, ruleKey }))).rejects.toMatchObject({
        code: 'NOT_FOUND',
        status: 404,
        message: 'NotificationRule not found',
      });
    }
    expect(repository.listPage).not.toHaveBeenCalled();
  });

  it('rejects a page containing another active rule before returning any items or cursor', async () => {
    const { repository } = fake([
      row({ id: 'NTN_3', ruleKey: 'insurance.expiring' }),
      row(),
      row({ id: 'NTN_0' }),
    ]);
    const service = new NotificationApiService(repository, logger());
    await expect(
      asUser(() => service.list({ limit: 2, ruleKey: 'insurance.expiring' })),
    ).rejects.toMatchObject(missing);
  });

  it('continues only within the requested active rule and state', async () => {
    const filters = { ruleKey: 'insurance.expiring', state: 'UNREAD' } as const;
    const first = row({ id: 'NTN_2', ruleKey: filters.ruleKey });
    const last = row({ ruleKey: filters.ruleKey });
    const { repository } = fake([first, last]);
    const service = new NotificationApiService(repository, logger());
    const page = await asUser(() => service.list({ ...filters, limit: 1 }));
    const cursor = page.nextCursor!;
    expect(page.items.map((item) => item.id)).toEqual([first.id]);
    for (const mismatch of [
      {},
      { ...filters, ruleKey: 'inspection.expiring' },
      { ruleKey: filters.ruleKey },
    ]) {
      await expect(
        asUser(() => service.list({ ...mismatch, limit: 1, cursor })),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor' }],
      });
    }
    expect(repository.listPage).toHaveBeenCalledTimes(1);
    jest.mocked(repository.listPage).mockResolvedValueOnce({ rows: [last], hasMore: false });
    const end = await asUser(() => service.list({ ...filters, limit: 2, cursor }));
    expect(repository.listPage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        ...filters,
        cursor: { id: first.id, createdAtUtc: first.createdAtUtc },
      }),
    );
    expect(end).toMatchObject({ items: [{ id: last.id }], nextCursor: null, hasMore: false });
  });

  it('uses the injected provincial rules and accepts an owned row until expiry', async () => {
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: ['parts', 'insurance'] }),
    );
    const { repository } = fake([
      row({
        ruleKey: 'insurance.expiring',
        subjectType: 'InsurancePolicy',
        subjectId: 'POL_1',
        expiresAt: new Date(now.getTime() + 1),
      }),
    ]);
    const service = new NotificationApiService(repository, logger(), rules);
    await expect(asUser(() => service.get('NTN_1'))).resolves.toMatchObject({ id: 'NTN_1' });
    jest.advanceTimersByTime(1);
    await expect(asUser(() => service.get('NTN_1'))).rejects.toMatchObject(missing);
  });

  it('lists with a next cursor pointing at the last row, and none on the last page', async () => {
    const rows = [row({ id: 'NTN_3' }), row({ id: 'NTN_2' }), row({ id: 'NTN_1' })];
    const service = new NotificationApiService(fake(rows).repository, logger());

    const page = await asUser(() => service.list({ limit: 2 }));
    expect(page.items.map((i) => i.id)).toEqual(['NTN_3', 'NTN_2']);
    expect(page.hasMore).toBe(true);
    expect(decodeCursor(page.nextCursor!)).toEqual({
      createdAtUtc: rows[1]!.createdAtUtc,
      id: 'NTN_2',
    });

    const last = await asUser(() => service.list({ limit: 5 }));
    expect(last.hasMore).toBe(false);
    expect(last.nextCursor).toBeNull();
  });

  it.each([1, 2, 3, 4])('pages across microseconds and exact ties with limit %i', async (limit) => {
    const createdAt = new Date('2026-09-17T06:00:01.123Z');
    const ordered = [
      row({ id: 'NTN_1', createdAt, createdAtUtc: '2026-09-17T06:00:01.123900Z' }),
      row({ id: 'NTN_4', createdAt, createdAtUtc: '2026-09-17T06:00:01.123400Z' }),
      row({ id: 'NTN_3', createdAt, createdAtUtc: '2026-09-17T06:00:01.123400Z' }),
      row({ id: 'NTN_2', createdAt }),
    ];
    const { repository } = fake([]);
    jest.mocked(repository.listPage).mockImplementation(async ({ cursor }) => {
      const remaining = ordered.filter(
        (r) =>
          !cursor ||
          r.createdAtUtc < cursor.createdAtUtc ||
          (r.createdAtUtc === cursor.createdAtUtc && r.id < cursor.id),
      );
      return { rows: remaining.slice(0, limit), hasMore: remaining.length > limit };
    });
    const service = new NotificationApiService(repository, logger());
    let cursor: string | undefined;
    for (let offset = 0; offset < ordered.length; offset += limit) {
      const page = await asUser(() => service.list({ limit, cursor }));
      const expected = ordered.slice(offset, offset + limit);
      expect(page.items.map((item) => item.id)).toEqual(expected.map((item) => item.id));
      expect(page.items[0]).not.toHaveProperty('createdAtUtc');
      expect(page.hasMore).toBe(offset + limit < ordered.length);
      expect(page.nextCursor).toBe(
        page.hasMore ? encodeCursor(expected[expected.length - 1]!) : null,
      );
      cursor = page.nextCursor ?? undefined;
    }
  });

  it('passes a decoded cursor and the state filter through, and refuses a forged one as VALIDATION_FAILED', async () => {
    const { repository, calls } = fake([row()]);
    const service = new NotificationApiService(repository, logger());
    const cursor = encodeCursor(
      { createdAtUtc: row().createdAtUtc, id: 'NTN_9' },
      { state: 'UNREAD' },
    );

    await asUser(() => service.list({ limit: 25, cursor, state: 'UNREAD' }));
    expect((calls.listPage![0] as [{ cursor: { id: string }; state: string }])[0]).toMatchObject({
      cursor: { id: 'NTN_9' },
      state: 'UNREAD',
    });

    await expect(asUser(() => service.list({ limit: 25, cursor: 'forged' }))).rejects.toMatchObject(
      {
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor' }],
      },
    );
  });

  it('reports the unread count with the cap flag', async () => {
    const many = Array.from({ length: 120 }, (_, i) => row({ id: `NTN_${i}` }));
    const service = new NotificationApiService(fake(many).repository, logger());
    expect(await asUser(() => service.unreadCount())).toEqual({ count: 99, capped: true });

    const few = new NotificationApiService(
      fake([row(), row({ id: 'NTN_2', readAt: new Date() })]).repository,
      logger(),
    );
    expect(await asUser(() => few.unreadCount())).toEqual({ count: 1, capped: false });
  });

  it('answers 404 for a row the caller does not own, on every operation', async () => {
    const service = new NotificationApiService(fake([]).repository, logger());
    for (const call of [
      () => service.get('NTN_X'),
      () => service.markRead('NTN_X'),
      () => service.dismiss('NTN_X'),
    ]) {
      await expect(asUser(call)).rejects.toMatchObject(missing);
    }
  });

  it('marks read once: the second call returns the original readAt and writes nothing', async () => {
    const { repository, calls } = fake([row()]);
    const log = logger();
    const service = new NotificationApiService(repository, log);

    const first = await asUser(() => service.markRead('NTN_1'));
    expect(first.state).toBe('READ');
    expect(first.readAt).not.toBeNull();

    const second = await asUser(() => service.markRead('NTN_1'));
    expect(second.readAt).toBe(first.readAt);
    expect(calls.markRead).toHaveLength(1);
    expect(log.lines.filter((l) => l.includes('READ by'))).toHaveLength(1);
  });

  it.each([
    ['markRead', 'READ', null],
    ['dismiss', 'DISMISSED', null],
    ['dismiss', 'DISMISSED', new Date(now.getTime() - 1)],
  ] as const)(
    'records only the winning %s when both requests see the same stale row (%s, readAt=%s)',
    async (operation, transition, readAt) => {
      // Both pre-reads take independent snapshots before either conditional update.
      // Keep the clock fixed so timestamps cannot distinguish the two requests.
      const stored = row({ readAt });
      const findFirst = jest.fn(async () => ({ ...stored }));
      type Timestamps = Partial<Pick<InboxRow, 'readAt' | 'dismissedAt'>>;
      const updateMany = jest.fn(
        async ({ where, data }: { where: Timestamps; data: Timestamps }) => {
          if (
            (where.readAt === null && stored.readAt !== null) ||
            (where.dismissedAt === null && stored.dismissedAt !== null)
          ) {
            return { count: 0 };
          }
          Object.assign(stored, data);
          return { count: 1 };
        },
      );
      const client = { inAppNotification: { findFirst, updateMany } };
      const prisma = {
        client,
        transaction: jest.fn((work: (tx: typeof client) => Promise<unknown>) => work(client)),
      };
      const enqueue = jest.fn();
      const repository = new InAppRepository(
        prisma as unknown as PrismaService,
        { enqueue } as unknown as EventPublisher,
        parts,
      );
      const increment = jest
        .spyOn(notificationInAppTransitionsTotal, 'inc')
        .mockImplementation(() => {});
      const winner = logger();
      const loser = logger();
      const request = (log: ScrubbedLogger) =>
        asUser(() => new NotificationApiService(repository, log, parts)[operation](stored.id));

      const [first, second] = await Promise.all([request(winner), request(loser)]);
      expect(prisma.transaction).toHaveBeenCalledTimes(2);
      expect(second).toEqual(first);
      expect(notificationViewSchema.parse(first)).toMatchObject({
        state: transition,
        readAt: (readAt ?? now).toISOString(),
        dismissedAt: operation === 'dismiss' ? now.toISOString() : null,
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        client,
        expect.objectContaining({
          eventName: `NOTIFICATION_${transition}`,
          aggregateId: stored.id,
        }),
      );
      expect(increment.mock.calls).toEqual([[{ transition }]]);
      expect(winner.lines).toEqual([
        `In-app notification ${stored.id} ${transition} by USR_A in ORG_A`,
      ]);
      expect(loser.lines).toEqual([]);
    },
  );

  it('dismisses once, setting readAt too, and keeps the original readAt of an already-read row', async () => {
    const readAt = new Date('2026-09-17T07:00:00.000Z');
    const { repository, calls } = fake([
      row({ id: 'NTN_UNREAD' }),
      row({ id: 'NTN_READ', readAt }),
    ]);
    const service = new NotificationApiService(repository, logger());

    const a = await asUser(() => service.dismiss('NTN_UNREAD'));
    expect(a.state).toBe('DISMISSED');
    expect(a.readAt).toBe(a.dismissedAt);

    const b = await asUser(() => service.dismiss('NTN_READ'));
    expect(b.readAt).toBe(readAt.toISOString());
    expect(b.dismissedAt).not.toBeNull();

    const again = await asUser(() => service.dismiss('NTN_READ'));
    expect(again.dismissedAt).toBe(b.dismissedAt);
    expect(calls.dismiss).toHaveLength(2);
  });

  it('marks all read and reports how many changed, zero on repeat', async () => {
    const log = logger();
    const service = new NotificationApiService(
      fake([row({ id: 'a' }), row({ id: 'b' }), row({ id: 'c', readAt: new Date() })]).repository,
      log,
    );
    expect(await asUser(() => service.markAllRead())).toEqual({ updated: 2 });
    expect(await asUser(() => service.markAllRead())).toEqual({ updated: 0 });
    expect(log.lines.filter((l) => l.includes('marked read for'))).toHaveLength(1);
  });

  it('refuses a service token before touching the repository', async () => {
    const { repository } = fake([row()]);
    const service = new NotificationApiService(repository, logger());
    await expect(
      runWithContext(context({ authType: 'SERVICE', userId: undefined }), async () =>
        service.list({ limit: 25 }),
      ),
    ).rejects.toBeInstanceOf(RastaError);
    expect(repository.listPage).not.toHaveBeenCalled();
  });
});
