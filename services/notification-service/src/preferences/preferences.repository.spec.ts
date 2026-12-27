import { parseProvinceProfile } from '@rasta/config';
import { runWithContext } from '@rasta/nest-common';
import { rulesForProfile } from '../rules/rules';
import { PreferencesService } from './preferences.service';
import type { NotificationActor } from '../access/access';
import type { EventPublisher } from '../events/publisher';
import { NOTIFICATION_EVENTS, validateNotificationPayload } from '../events/published';
import type { PrismaService } from '../prisma/prisma.service';
import type { PreferenceInput } from './preferences.dto';
import { PreferencesRepository, type QuietHoursRow } from './preferences.repository';

/**
 * Preference and quiet-hours changes are audited (AGENTS.md S-06, global audit
 * L7-14): one event per change, in the transaction that made it, and none for
 * a call that changed nothing.
 *
 * The transaction client is a stand-in holding the rows in memory; that the
 * event and the rows really commit together is proven against PostgreSQL in
 * `test/preferences-audit.int-spec.ts`.
 */

const ACTOR: NotificationActor = {
  userId: 'USR_1',
  organizationId: 'ORG_A',
} as NotificationActor;
const ACTIVE_KEYS = ['inspection.expiring'];
const NOW = new Date('2026-09-25T20:00:00.000Z');

interface Stored {
  userId?: string;
  organizationId?: string;
  scope: string;
  scopeKey: string | null;
  channel: string;
  enabled: boolean;
}

interface Selection {
  where: {
    organizationId: string;
    userId: string;
    OR: [{ scope: { in: string[] } }, { scope: string; scopeKey: { in: string[] } }];
  };
}

function selected(row: Stored, { where }: Selection): boolean {
  const [broad, specific] = where.OR;
  return (
    (row.organizationId ?? ACTOR.organizationId) === where.organizationId &&
    (row.userId ?? ACTOR.userId) === where.userId &&
    (broad.scope.in.includes(row.scope) ||
      (row.scope === specific.scope && specific.scopeKey.in.includes(row.scopeKey ?? '')))
  );
}

type StoredWindow = QuietHoursRow & Pick<NotificationActor, 'organizationId' | 'userId'>;

function harness(
  initial: { preferences?: Stored[]; quietHours?: QuietHoursRow | null } = {},
  fault: {
    shortWrite?: 'delete' | 'insert';
    readOwner?: Partial<NotificationActor>;
    returnedWindow?: Partial<StoredWindow>;
    quietHoursDeleteCount?: number;
  } = {},
) {
  let preferences: Stored[] = [...(initial.preferences ?? [])];
  let quietHours: QuietHoursRow | null = initial.quietHours ?? null;

  const tx = {
    $executeRaw: jest.fn(async () => 1),
    notificationPreference: {
      findMany: jest.fn(async (query: Selection) =>
        preferences
          .filter((row) => selected(row, query))
          .map((row): Stored => ({ ...ACTOR, ...row })),
      ),
      deleteMany: jest.fn(async (query: Selection) => {
        const matches = preferences.filter((row) => selected(row, query));
        if (fault.shortWrite === 'delete') matches.pop();
        preferences = preferences.filter((row) => !matches.includes(row));
        return { count: matches.length };
      }),
      createMany: jest.fn(async ({ data }: { data: Stored[] }) => {
        const inserted = fault.shortWrite === 'insert' ? data.slice(1) : data;
        preferences.push(...inserted);
        return { count: inserted.length };
      }),
    },
    notificationQuietHours: {
      findUnique: jest.fn(async () =>
        quietHours ? { ...quietHours, ...(fault.readOwner ?? ACTOR) } : null,
      ),
      deleteMany: jest.fn(async () => {
        const count = quietHours ? 1 : 0;
        quietHours = null;
        return { count: fault.quietHoursDeleteCount ?? count };
      }),
      upsert: jest.fn(
        async ({ create, update }: { create: StoredWindow; update: QuietHoursRow }) => {
          const { startMinute, endMinute, timezone } = quietHours ? update : create;
          quietHours = { startMinute, endMinute, timezone };
          return {
            organizationId: create.organizationId,
            userId: create.userId,
            ...quietHours,
            ...fault.returnedWindow,
          };
        },
      ),
    },
  };

  const prisma = {
    client: tx,
    transaction: jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => {
      const saved = { preferences: [...preferences], quietHours };
      try {
        return await fn(tx);
      } catch (error) {
        // Restore rows but keep every enqueue attempt observable, even on rollback.
        preferences = saved.preferences;
        quietHours = saved.quietHours;
        throw error;
      }
    }),
  } as unknown as PrismaService;

  const enqueued: Array<{
    tx: unknown;
    eventName: string;
    aggregateId: string;
    organizationId: string;
    payload: unknown;
  }> = [];
  const events = {
    enqueue: jest.fn(async (client: unknown, input: Omit<(typeof enqueued)[number], 'tx'>) => {
      // Validated as the real publisher does, so a payload the contract would
      // refuse fails here too.
      validateNotificationPayload(input.eventName as never, input.payload);
      enqueued.push({ tx: client, ...input });
      return 'EVT_1';
    }),
  } as unknown as EventPublisher;

  return {
    tx,
    enqueued,
    repository: new PreferencesRepository(prisma, events),
    stored: () => ({ preferences, quietHours }),
  };
}

const input = (overrides: Partial<PreferenceInput>): PreferenceInput =>
  ({
    scope: 'RULE',
    scopeKey: 'inspection.expiring',
    channel: 'EMAIL',
    enabled: false,
    ...overrides,
  }) as PreferenceInput;

describe('editable preference rows', () => {
  const global = { scope: 'GLOBAL', scopeKey: null, channel: 'EMAIL', enabled: false } as const;
  const category = { ...global, scope: 'CATEGORY', scopeKey: 'EXPIRY' } as const;
  const rule = { ...global, scope: 'RULE', scopeKey: 'inspection.expiring' } as const;

  it('selects both owner fields for both reads and exposes only the preference fields', async () => {
    const preferences = [category, global, rule];
    const h = harness({ preferences });
    await expect(h.repository.listOwn(ACTOR, ACTIVE_KEYS)).resolves.toStrictEqual(preferences);
    await h.repository.replaceOwn(ACTOR, preferences, ACTIVE_KEYS, NOW);

    const { findMany, deleteMany, createMany } = h.tx.notificationPreference;
    expect(findMany).toHaveBeenCalledTimes(2);
    for (const [query] of findMany.mock.calls) {
      expect(query).toMatchObject({
        where: ACTOR,
        select: { organizationId: true, userId: true },
      });
    }
    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(h.enqueued).toEqual([]);
  });

  describe.each([
    ['another organization', { ...ACTOR, ...rule, organizationId: 'ORG_B' }],
    ['another user', { ...ACTOR, ...rule, userId: 'USR_2' }],
    ['missing organization', { ...rule, userId: ACTOR.userId }],
    ['missing user', { ...rule, organizationId: ACTOR.organizationId }],
    ['unknown scope', { ...ACTOR, ...rule, scope: 'UNKNOWN' }],
    ['keyed global', { ...ACTOR, ...rule, scope: 'GLOBAL' }],
    ['unknown category', { ...ACTOR, ...category, scopeKey: 'UNKNOWN' }],
    ['missing rule key', { ...ACTOR, ...rule, scopeKey: null }],
    ['paused rule', { ...ACTOR, ...rule, scopeKey: 'insurance.expiring' }],
  ] as const)('rejects a mixed result with %s', (_label, unexpected) => {
    it.each([
      ['list', undefined],
      ['replace', [category]],
      ['clear', []],
      ['replay of the visible fields', [global, rule]],
    ] as const)('fails before disclosure, writes or audit on %s', async (_operation, next) => {
      const h = harness({ preferences: [global, rule] });
      const { findMany, deleteMany, createMany } = h.tx.notificationPreference;
      findMany.mockResolvedValueOnce([{ ...ACTOR, ...global }, unexpected]);
      const result =
        next === undefined
          ? h.repository.listOwn(ACTOR, ACTIVE_KEYS)
          : h.repository.replaceOwn(ACTOR, next, ACTIVE_KEYS, NOW);

      await expect(result).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Unexpected preference row',
      });
      expect(deleteMany).not.toHaveBeenCalled();
      expect(createMany).not.toHaveBeenCalled();
      expect(h.enqueued).toEqual([]);
    });
  });
});

describe('replaceOwn — audit', () => {
  it.each(['delete', 'insert'] as const)(
    'rolls back a short %s before enqueueing an audit event',
    async (operation) => {
      const rule = {
        scope: 'RULE',
        scopeKey: 'inspection.expiring',
        channel: 'EMAIL',
        enabled: false,
      };
      const original = [
        rule,
        { ...rule, scope: 'GLOBAL', scopeKey: null },
        { ...rule, scopeKey: 'insurance.expiring' },
        { ...rule, userId: 'USR_2' },
        { ...rule, organizationId: 'ORG_B' },
      ];
      const h = harness({ preferences: original }, { shortWrite: operation });
      const replacement = [
        input({ enabled: true }),
        input({ channel: 'IN_APP' }),
        input({ scope: 'GLOBAL', scopeKey: null, channel: 'IN_APP' }),
      ];

      await expect(
        h.repository.replaceOwn(ACTOR, replacement, ACTIVE_KEYS, NOW),
      ).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });

      expect(h.tx.notificationPreference.deleteMany).toHaveBeenCalledTimes(1);
      expect(h.tx.notificationPreference.createMany).toHaveBeenCalledTimes(
        operation === 'delete' ? 0 : 1,
      );
      expect(h.stored().preferences).toEqual(original);
      expect(h.enqueued).toEqual([]);
    },
  );

  it('records exactly one NOTIFICATION_PREFERENCES_REPLACED, in the write transaction, under the actor’s tenant', async () => {
    const h = harness();

    await h.repository.replaceOwn(
      ACTOR,
      [
        input({ channel: 'IN_APP', enabled: true }),
        input({ scope: 'GLOBAL', scopeKey: 'ignored' }),
      ],
      ACTIVE_KEYS,
      NOW,
    );

    expect(h.enqueued).toEqual([
      {
        tx: h.tx,
        eventName: NOTIFICATION_EVENTS.NOTIFICATION_PREFERENCES_REPLACED,
        aggregateId: 'ORG_A:USR_1',
        organizationId: 'ORG_A',
        payload: {
          // The whole new set, in a fixed order, with a GLOBAL row's key
          // dropped exactly as it is stored.
          preferences: [
            { scope: 'GLOBAL', scopeKey: null, channel: 'EMAIL', enabled: false },
            { scope: 'RULE', scopeKey: 'inspection.expiring', channel: 'IN_APP', enabled: true },
          ],
          organizationId: 'ORG_A',
          userId: 'USR_1',
          occurredAt: NOW.toISOString(),
        },
      },
    ]);
  });

  it('records clearing every preference as an empty set', async () => {
    const h = harness({
      preferences: [{ scope: 'GLOBAL', scopeKey: null, channel: 'EMAIL', enabled: false }],
    });

    await h.repository.replaceOwn(ACTOR, [], ACTIVE_KEYS, NOW);

    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0].payload).toMatchObject({ preferences: [] });
    expect(h.stored().preferences).toEqual([]);
  });

  it('records nothing when the set in force is submitted again, in any order', async () => {
    const current = [
      { scope: 'RULE', scopeKey: 'inspection.expiring', channel: 'EMAIL', enabled: false },
      { scope: 'GLOBAL', scopeKey: null, channel: 'IN_APP', enabled: false },
    ];
    const h = harness({ preferences: current });

    await h.repository.replaceOwn(
      ACTOR,
      [
        input({ scope: 'GLOBAL', scopeKey: null, channel: 'IN_APP' }),
        input({ scope: 'RULE', scopeKey: 'inspection.expiring', channel: 'EMAIL' }),
      ],
      ACTIVE_KEYS,
      NOW,
    );

    expect(h.enqueued).toEqual([]);
    // Nor is anything written: the rows, their ids and timestamps stay as they
    // are (Codex #114 R1-3).
    expect(h.tx.notificationPreference.deleteMany).not.toHaveBeenCalled();
    expect(h.tx.notificationPreference.createMany).not.toHaveBeenCalled();
  });

  it('records a flip of one flag', async () => {
    const h = harness({
      preferences: [{ scope: 'GLOBAL', scopeKey: null, channel: 'EMAIL', enabled: false }],
    });

    await h.repository.replaceOwn(
      ACTOR,
      [input({ scope: 'GLOBAL', enabled: true })],
      ACTIVE_KEYS,
      NOW,
    );

    expect(h.enqueued).toHaveLength(1);
  });
});

it('edits only active rows for this user and tenant, retaining paused choices through clear and reactivation', async () => {
  const inspection = {
    scope: 'RULE',
    scopeKey: 'inspection.expiring',
    channel: 'EMAIL',
    enabled: false,
  } as const;
  const insurance = { ...inspection, scopeKey: 'insurance.expiring' };
  const wallet = {
    scope: 'RULE',
    scopeKey: 'wallet.opened',
    channel: 'IN_APP',
    enabled: true,
  } as const;
  const walletQuery = { ruleKey: wallet.scopeKey, channel: wallet.channel };
  const untouched = [
    insurance,
    { ...inspection, scopeKey: 'maintenance.due' },
    { ...inspection, userId: 'USR_2' },
    { ...inspection, organizationId: 'ORG_B' },
    { ...wallet, userId: 'USR_2' },
    { ...wallet, organizationId: 'ORG_B' },
  ];
  const h = harness({ preferences: [inspection, ...untouched] });
  const forModules = (modules: string[]): PreferencesService =>
    new PreferencesService(
      h.repository,
      rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules })),
    );
  const parts = forModules(['parts']);
  const edited = [
    { ...inspection, enabled: true },
    wallet,
    { scope: 'GLOBAL', scopeKey: null, channel: 'EMAIL', enabled: true },
    { scope: 'CATEGORY', scopeKey: 'EXPIRY', channel: 'EMAIL', enabled: false },
  ] as const;
  await runWithContext(
    {
      correlationId: 'COR',
      requestId: 'REQ',
      roles: [],
      organizationIds: ['ORG_A'],
      authType: 'USER',
      startedAt: 0,
      ...ACTOR,
    },
    async () => {
      expect(await parts.listOwn()).toEqual({ preferences: [inspection] });
      expect(await parts.effective(walletQuery)).toMatchObject({ enabled: false });
      await expect(parts.replaceOwn([{ ...wallet, channel: 'EMAIL' }])).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
      expect(h.enqueued).toHaveLength(0);
      expect(await parts.replaceOwn(edited)).toEqual({ preferences: edited });
      expect(await parts.effective(walletQuery)).toMatchObject({
        enabled: true,
        decidedBy: 'RULE',
      });
      expect(h.enqueued).toHaveLength(1);
      await parts.replaceOwn([...edited].reverse());
      expect(h.enqueued).toHaveLength(1);
      expect(h.tx.notificationPreference.createMany).toHaveBeenCalledTimes(1);
      expect(h.stored().preferences).toEqual(expect.arrayContaining(untouched));
      expect(
        await parts.effective({ ruleKey: inspection.scopeKey, channel: 'EMAIL' }),
      ).toMatchObject({
        enabled: true,
        decidedBy: 'RULE',
      });
      expect(await parts.replaceOwn([])).toEqual({ preferences: [] });
      expect(await parts.effective(walletQuery)).toMatchObject({ enabled: false });
      await parts.replaceOwn([]);
      expect(h.stored().preferences).toEqual(untouched);
      expect(h.tx.notificationPreference.deleteMany).toHaveBeenCalledTimes(2);
      expect(h.enqueued).toHaveLength(2);
      expect(h.enqueued[0].payload).toMatchObject({
        preferences: expect.arrayContaining(edited.slice()),
      });
      expect(h.enqueued[0].payload).toHaveProperty('preferences.length', edited.length);
      expect(h.enqueued[1].payload).toMatchObject({ preferences: [] });

      const resumed = forModules(['parts', 'insurance']);
      expect(await resumed.listOwn()).toEqual({ preferences: [insurance] });
      expect(
        await resumed.effective({ ruleKey: insurance.scopeKey, channel: 'EMAIL' }),
      ).toMatchObject({
        enabled: false,
        decidedBy: 'RULE',
      });
    },
  );
});

describe('serialisation (Codex #114 R1-4)', () => {
  it('takes the per-person lock before reading, in both operations', async () => {
    for (const run of [
      (h: ReturnType<typeof harness>) => h.repository.replaceOwn(ACTOR, [], ACTIVE_KEYS, NOW),
      (h: ReturnType<typeof harness>) => h.repository.replaceQuietHours(ACTOR, null, NOW),
    ]) {
      const h = harness();
      await run(h);
      expect(h.tx.$executeRaw).toHaveBeenCalledTimes(1);
      const lockedAt = h.tx.$executeRaw.mock.invocationCallOrder[0]!;
      const firstRead = Math.min(
        ...[
          ...h.tx.notificationPreference.findMany.mock.invocationCallOrder,
          ...h.tx.notificationQuietHours.findUnique.mock.invocationCallOrder,
        ],
      );
      expect(lockedAt).toBeLessThan(firstRead);
    }
  });
});

describe('quiet hours — ownership and audit', () => {
  const WINDOW: QuietHoursRow = {
    startMinute: 22 * 60,
    endMinute: 7 * 60,
    timezone: 'Asia/Tehran',
  };

  const MOVED = { ...WINDOW, endMinute: 6 * 60 };

  it('selects both owner fields but returns only the caller’s window', async () => {
    const h = harness({ quietHours: WINDOW });

    await expect(h.repository.quietHours(ACTOR)).resolves.toStrictEqual(WINDOW);
    expect(h.tx.notificationQuietHours.findUnique).toHaveBeenCalledWith({
      where: { organizationId_userId: ACTOR },
      select: {
        organizationId: true,
        userId: true,
        startMinute: true,
        endMinute: true,
        timezone: true,
      },
    });
  });

  it('returns null when no window exists', async () => {
    await expect(harness().repository.quietHours(ACTOR)).resolves.toBeNull();
  });

  describe.each([
    ['another organization', { ...ACTOR, organizationId: 'ORG_B' }],
    ['another user', { ...ACTOR, userId: 'USR_2' }],
    ['missing organization', { userId: ACTOR.userId }],
    ['missing user', { organizationId: ACTOR.organizationId }],
  ] as const)('rejects a stored window with %s', (_label, readOwner) => {
    it.each([
      ['read', undefined],
      ['unchanged replacement', WINDOW],
      ['move', MOVED],
      ['clear', null],
    ] as const)('fails before disclosure, writes or audit on %s', async (_operation, next) => {
      const h = harness({ quietHours: WINDOW }, { readOwner });
      const result =
        next === undefined
          ? h.repository.quietHours(ACTOR)
          : h.repository.replaceQuietHours(ACTOR, next, NOW);

      await expect(result).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Unexpected quiet hours owner',
      });
      expect(h.tx.notificationQuietHours.upsert).not.toHaveBeenCalled();
      expect(h.tx.notificationQuietHours.deleteMany).not.toHaveBeenCalled();
      expect(h.enqueued).toEqual([]);
    });
  });

  it.each([
    { organizationId: 'ORG_B' },
    { userId: 'USR_2' },
    { startMinute: 0 },
    { endMinute: WINDOW.endMinute },
    { timezone: 'UTC' },
  ])('rolls back a mismatched upsert result %j without audit', async (returnedWindow) => {
    const h = harness({ quietHours: WINDOW }, { returnedWindow });

    await expect(h.repository.replaceQuietHours(ACTOR, MOVED, NOW)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });

    expect(h.tx.notificationQuietHours.upsert).toHaveBeenCalledTimes(1);
    expect(h.stored().quietHours).toEqual(WINDOW);
    expect(h.enqueued).toEqual([]);
  });

  it.each([0, 2])('rolls back a clear reporting %i deletions without audit', async (count) => {
    const h = harness({ quietHours: WINDOW }, { quietHoursDeleteCount: count });

    await expect(h.repository.replaceQuietHours(ACTOR, null, NOW)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });

    expect(h.tx.notificationQuietHours.deleteMany).toHaveBeenCalledTimes(1);
    expect(h.stored().quietHours).toEqual(WINDOW);
    expect(h.enqueued).toEqual([]);
  });

  it('records exactly one NOTIFICATION_QUIET_HOURS_CHANGED when a window is set', async () => {
    const h = harness();

    await h.repository.replaceQuietHours(ACTOR, WINDOW, NOW);
    await h.repository.replaceQuietHours(ACTOR, WINDOW, NOW);

    expect(h.stored().quietHours).toEqual(WINDOW);
    expect(h.tx.notificationQuietHours.upsert).toHaveBeenCalledTimes(1);
    expect(h.tx.notificationQuietHours.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId_userId: ACTOR } }),
    );
    expect(h.enqueued).toEqual([
      {
        tx: h.tx,
        eventName: NOTIFICATION_EVENTS.NOTIFICATION_QUIET_HOURS_CHANGED,
        aggregateId: 'ORG_A:USR_1',
        organizationId: 'ORG_A',
        payload: {
          quietHours: WINDOW,
          organizationId: 'ORG_A',
          userId: 'USR_1',
          occurredAt: NOW.toISOString(),
        },
      },
    ]);
  });

  it('records a cleared window as null', async () => {
    const h = harness({ quietHours: WINDOW });

    await h.repository.replaceQuietHours(ACTOR, null, NOW);
    await h.repository.replaceQuietHours(ACTOR, null, NOW);

    expect(h.stored().quietHours).toBeNull();
    expect(h.tx.notificationQuietHours.deleteMany).toHaveBeenCalledTimes(1);
    expect(h.tx.notificationQuietHours.deleteMany).toHaveBeenCalledWith({ where: ACTOR });
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0].payload).toMatchObject({ quietHours: null });
  });

  it('records a moved window', async () => {
    const h = harness({ quietHours: WINDOW });

    await h.repository.replaceQuietHours(ACTOR, MOVED, NOW);
    await h.repository.replaceQuietHours(ACTOR, MOVED, NOW);

    expect(h.stored().quietHours).toEqual(MOVED);
    expect(h.tx.notificationQuietHours.upsert).toHaveBeenCalledTimes(1);
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0].payload).toMatchObject({ quietHours: MOVED });
  });

  it.each([
    ['clearing a window that was never set', null, null],
    ['setting the window already in force', WINDOW, WINDOW],
  ])('records nothing for %s', async (_label, before, next) => {
    const h = harness({ quietHours: before });

    await h.repository.replaceQuietHours(ACTOR, next, NOW);

    expect(h.enqueued).toEqual([]);
    // …and writes nothing (Codex #114 R1-3).
    expect(h.tx.notificationQuietHours.deleteMany).not.toHaveBeenCalled();
    expect(h.tx.notificationQuietHours.upsert).not.toHaveBeenCalled();
  });
});
