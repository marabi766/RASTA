import { Injectable } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import type { Prisma } from '../generated/prisma';
import type { NotificationActor } from '../access/access';
import { EventPublisher } from '../events/publisher';
import { NOTIFICATION_EVENTS } from '../events/published';
import { newId } from '../intake/intake';
import { preferenceInputSchema, type PreferenceInput } from './preferences.dto';
import type { PreferenceRow } from './precedence';

// Use the same selection for GET, replay comparison and DELETE. Rows for
// paused rules stay in place until their module is active again.
function editablePreferences(
  actor: NotificationActor,
  activeRuleKeys: readonly string[],
): Prisma.NotificationPreferenceWhereInput {
  return {
    organizationId: actor.organizationId,
    userId: actor.userId,
    OR: [
      { scope: { in: ['GLOBAL', 'CATEGORY'] } },
      { scope: 'RULE', scopeKey: { in: [...activeRuleKeys] } },
    ],
  };
}

const preferenceSelect = {
  organizationId: true,
  userId: true,
  scope: true,
  scopeKey: true,
  channel: true,
  enabled: true,
} as const;

// Reject the whole result before disclosure or replay comparison. Filtering out
// unexpected rows would let a replacement proceed on an incomplete snapshot.
function checkedPreferences(
  rows: readonly (NotificationActor & PreferenceRow)[],
  actor: NotificationActor,
  activeRuleKeys: readonly string[],
): PreferenceRow[] {
  return rows.map(({ organizationId, userId, scope, scopeKey, channel, enabled }) => {
    const preference = { scope, scopeKey, channel, enabled };
    if (
      organizationId !== actor.organizationId ||
      userId !== actor.userId ||
      scopeKey === undefined ||
      !preferenceInputSchema.safeParse(preference).success ||
      (scope === 'RULE' && (scopeKey === null || !activeRuleKeys.includes(scopeKey)))
    ) {
      throw RastaError.internal('Unexpected preference row');
    }
    return preference;
  });
}

/** The stored shape of a quiet window: minutes from local midnight, and a zone. */
export interface QuietHoursRow {
  readonly startMinute: number;
  readonly endMinute: number;
  readonly timezone: string;
}

async function readOwnQuietHours(
  client: ExtendedPrismaClient,
  { organizationId, userId }: NotificationActor,
): Promise<QuietHoursRow | null> {
  const row = await client.notificationQuietHours.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: {
      organizationId: true,
      userId: true,
      startMinute: true,
      endMinute: true,
      timezone: true,
    },
  });
  if (row === null) return null;
  if (row.organizationId !== organizationId || row.userId !== userId) {
    throw RastaError.internal('Unexpected quiet hours owner');
  }
  return { startMinute: row.startMinute, endMinute: row.endMinute, timezone: row.timezone };
}

/**
 * The caller's own preference rows, for one tenant.
 *
 * Every query names `userId` and `organizationId` explicitly, even though the
 * tenant guard would inject the organization anyway — the same reason the in-app
 * repository does it: a reader of one method sees the whole ownership rule
 * without having to know the guard exists, and the guard proves only the tenant
 * half. The *user* half (S-03, two people in one organization must not read each
 * other's settings) is this file's job.
 *
 * ## Every change is audited
 *
 * Both writes publish their audit event in the same transaction as the rows
 * (AGENTS.md S-06, A-08; global audit L7-14), and only when the stored state
 * actually changed — the rule `markAllRead` set: an audit record for an action
 * with no effect is noise that makes the real records harder to find. A call
 * that changes nothing writes nothing either, and every change of one person's
 * settings is serialised by `lockSettings`.
 */
@Injectable()
export class PreferencesRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventPublisher,
  ) {}

  async listOwn(
    actor: NotificationActor,
    activeRuleKeys: readonly string[],
  ): Promise<PreferenceRow[]> {
    const rows = await this.prisma.client.notificationPreference.findMany({
      where: editablePreferences(actor, activeRuleKeys),
      orderBy: [{ scope: 'asc' }, { scopeKey: 'asc' }, { channel: 'asc' }],
      select: preferenceSelect,
    });
    return checkedPreferences(rows, actor, activeRuleKeys);
  }

  /**
   * The caller's own quiet window, or null.
   *
   * Keyed by `(user, organization)` rather than living on a preference row —
   * see the NTF-004 migration header for why that shape could not answer which
   * of three rows a delivery obeys.
   */
  async quietHours(actor: NotificationActor): Promise<QuietHoursRow | null> {
    return readOwnQuietHours(this.prisma.client, actor);
  }

  /**
   * Serialises every settings change of one person in one tenant (Codex #114
   * R1-4).
   *
   * A transaction-scoped advisory lock keyed on `(organization, user)`, taken
   * before anything is read. Without it two concurrent `PUT`s both read, both
   * delete and both insert under READ COMMITTED — leaving the union of the two
   * sets, or failing on the unique index — and each would announce a change
   * computed against a state the other had already replaced. The key is a
   * bound parameter hashed by PostgreSQL; nothing is interpolated.
   */
  private async lockSettings(tx: ExtendedPrismaClient, actor: NotificationActor): Promise<void> {
    const key = `notification-settings:${actor.organizationId}:${actor.userId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }

  /**
   * Sets or clears it. `null` is "no quiet window", which is the default state.
   *
   * Read and compared first, under the lock: a call that would store what is
   * already stored writes nothing and announces nothing (Codex #114 R1-3).
   */
  async replaceQuietHours(
    actor: NotificationActor,
    window: QuietHoursRow | null,
    now: Date = new Date(),
  ): Promise<void> {
    await this.prisma.transaction(async (tx) => {
      await this.lockSettings(tx, actor);

      const before = await readOwnQuietHours(tx, actor);
      if (sameWindow(before, window)) return;

      const owner = { organizationId: actor.organizationId, userId: actor.userId };
      if (!window) {
        const deleted = await tx.notificationQuietHours.deleteMany({ where: owner });
        if (deleted.count !== 1) {
          throw RastaError.internal('Unexpected quiet hours deletion count');
        }
      } else {
        const data = {
          startMinute: window.startMinute,
          endMinute: window.endMinute,
          timezone: window.timezone,
          updatedBy: actor.userId,
        };
        const saved = await tx.notificationQuietHours.upsert({
          where: { organizationId_userId: owner },
          create: { ...owner, ...data },
          update: data,
        });
        if (
          saved.organizationId !== actor.organizationId ||
          saved.userId !== actor.userId ||
          !sameWindow(saved, window)
        ) {
          throw RastaError.internal('Unexpected quiet hours upsert result');
        }
      }

      await this.events.enqueue(tx, {
        eventName: NOTIFICATION_EVENTS.NOTIFICATION_QUIET_HOURS_CHANGED,
        aggregateId: `${actor.organizationId}:${actor.userId}`,
        organizationId: actor.organizationId,
        payload: {
          quietHours: window
            ? {
                startMinute: window.startMinute,
                endMinute: window.endMinute,
                timezone: window.timezone,
              }
            : null,
          organizationId: actor.organizationId,
          userId: actor.userId,
          occurredAt: now.toISOString(),
        },
      });
    });
  }

  /**
   * Replaces the caller's editable preference set for this tenant, atomically.
   *
   * Delete-then-insert rather than an upsert loop, because `PUT` means "this is
   * what I have now" and a row the caller left out has to disappear. Inside one
   * transaction, so a crash between the two halves cannot leave somebody with no
   * preferences at all — which would silently restore every default they had
   * turned off. Under the per-person lock, and compared before any write: the
   * set already in force is left exactly as it is, ids and timestamps included.
   */
  async replaceOwn(
    actor: NotificationActor,
    preferences: readonly PreferenceInput[],
    activeRuleKeys: readonly string[],
    now: Date = new Date(),
  ): Promise<void> {
    const where = editablePreferences(actor, activeRuleKeys);
    const next = normalise(
      preferences.map((preference) => ({
        scope: preference.scope,
        scopeKey: preference.scope === 'GLOBAL' ? null : (preference.scopeKey ?? null),
        channel: preference.channel,
        enabled: preference.enabled,
      })),
    );

    await this.prisma.transaction(async (tx) => {
      await this.lockSettings(tx, actor);

      const rows = await tx.notificationPreference.findMany({ where, select: preferenceSelect });
      const before = normalise(checkedPreferences(rows, actor, activeRuleKeys));

      if (JSON.stringify(before) === JSON.stringify(next)) return;

      const deleted = await tx.notificationPreference.deleteMany({ where });
      if (deleted.count !== before.length) {
        throw RastaError.internal('Unexpected preference deletion count');
      }

      if (preferences.length > 0) {
        const inserted = await tx.notificationPreference.createMany({
          data: preferences.map((preference) => ({
            id: newId('preference'),
            organizationId: actor.organizationId,
            userId: actor.userId,
            scope: preference.scope,
            scopeKey: preference.scope === 'GLOBAL' ? null : (preference.scopeKey ?? null),
            channel: preference.channel,
            enabled: preference.enabled,
            updatedBy: actor.userId,
          })),
        });
        if (inserted.count !== next.length) {
          throw RastaError.internal('Unexpected preference insertion count');
        }
      }

      await this.events.enqueue(tx, {
        eventName: NOTIFICATION_EVENTS.NOTIFICATION_PREFERENCES_REPLACED,
        aggregateId: `${actor.organizationId}:${actor.userId}`,
        organizationId: actor.organizationId,
        payload: {
          preferences: next,
          organizationId: actor.organizationId,
          userId: actor.userId,
          occurredAt: now.toISOString(),
        },
      });
    });
  }
}

interface StoredPreference {
  readonly scope: string;
  readonly scopeKey: string | null;
  readonly channel: string;
  readonly enabled: boolean;
}

/**
 * A preference set in one fixed order, with exactly the four stored fields.
 *
 * So that "did this change anything" is a comparison of two canonical lists,
 * and the event carries the set in an order that does not depend on the order
 * a client happened to send it in.
 */
function normalise(rows: readonly StoredPreference[]): StoredPreference[] {
  const key = (row: StoredPreference) =>
    `${row.scope}\u0000${row.scopeKey ?? ''}\u0000${row.channel}`;
  return rows
    .map((row) => ({
      scope: row.scope,
      scopeKey: row.scopeKey,
      channel: row.channel,
      enabled: row.enabled,
    }))
    .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

function sameWindow(a: QuietHoursRow | null, b: QuietHoursRow | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.startMinute === b.startMinute && a.endMinute === b.endMinute && a.timezone === b.timezone
  );
}
