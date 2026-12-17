import { Injectable } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { type InAppNotification, Prisma } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { resolveActor, type NotificationActor } from '../access/access';
import { EventPublisher } from '../events/publisher';
import { NOTIFICATION_EVENTS } from '../events/published';
import { rulesForProfile, type ActiveRules } from '../rules/rules';
import { requireVisible } from './notification.visibility';
import type { InAppState } from './notification.dto';
import type { NotificationCursor } from './notification.cursor';

/**
 * Reads and transitions on a person's own in-app rows.
 *
 * ## The one predicate every query carries
 *
 * `userId = actor.userId AND organizationId = actor.organizationId`, written
 * explicitly on every read and write. The model guard covers the tenant for
 * Prisma model operations. Raw SQL must bind both fields from the verified
 * request context itself.
 *
 * ## Transitions are conditional updates, not read-then-write
 *
 * "Mark read" is `UPDATE … WHERE … AND read_at IS NULL`. If the row was
 * already read the statement matches nothing, the original timestamp stays,
 * and the caller gets the row as it is — which is what makes the endpoint
 * idempotent under concurrency without a lock. The database trigger from
 * NTF-002's migration makes a rewind impossible even for a future caller that
 * forgets the predicate.
 *
 * ## Expired rows are invisible
 *
 * `expires_at > now` on every read and every transition. A row past its
 * retention is hidden by default (ADR-054 § 4) and removed by the sweep
 * (NTF-005); it is never listed, and acting on it is a 404 like any other row
 * the caller cannot see.
 *
 * ## Every transition announces itself, in the same transaction
 *
 * `AGENTS.md` S-06 requires an audit record for every state-changing action,
 * and `audit-service` has one input: the event log. `ADR-054 § 3` recorded the
 * absence of these events as a deviation from a binding rule and refused to
 * accept `NTF-002` until it closed. The event is written here rather than in
 * the service layer for a reason that is not stylistic: **only this file knows
 * whether anything actually moved**.
 *
 * The conditional update is what makes these endpoints idempotent, and it is
 * also what makes "did this call change the world" a number rather than a
 * guess. Two concurrent requests can both see an unread row, both call
 * `markRead`, and exactly one `UPDATE` will match. Publishing from the service
 * layer — which sees only the row afterwards — would announce the same read
 * twice. Publishing on `count > 0`, inside the transaction that produced the
 * count, announces it once or not at all.
 */

export type InboxRow = InAppNotification & NotificationCursor;

export interface ListPageInput {
  readonly actor: NotificationActor;
  readonly limit: number;
  readonly state?: InAppState;
  readonly cursor?: NotificationCursor;
  readonly now: Date;
}

@Injectable()
export class InAppRepository {
  private readonly activeRuleKeys: string[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventPublisher,
    rules: ActiveRules = rulesForProfile(),
  ) {
    // The deployment map is keyed by event name. Retained rows store rule keys.
    this.activeRuleKeys = Array.from(rules.values(), (rule) => rule.ruleKey);
  }

  private owned(actor: NotificationActor, now: Date): Prisma.InAppNotificationWhereInput {
    return {
      userId: actor.userId,
      organizationId: actor.organizationId,
      expiresAt: { gt: now },
      // Exclude paused notices before page limits, unread caps and all transitions.
      ruleKey: { in: this.activeRuleKeys },
    };
  }

  private stateFilter(state: InAppState | undefined): Prisma.Sql {
    switch (state) {
      case 'UNREAD':
        return Prisma.sql`read_at IS NULL AND dismissed_at IS NULL`;
      case 'READ':
        return Prisma.sql`read_at IS NOT NULL AND dismissed_at IS NULL`;
      case 'DISMISSED':
        return Prisma.sql`dismissed_at IS NOT NULL`;
      default:
        return Prisma.sql`dismissed_at IS NULL`;
    }
  }

  async listPage(input: ListPageInput): Promise<{ rows: InboxRow[]; hasMore: boolean }> {
    const actor = resolveActor();
    if (
      actor.organizationId !== input.actor.organizationId ||
      actor.userId !== input.actor.userId
    ) {
      throw RastaError.notFound('Notification');
    }
    if (!this.activeRuleKeys.length) return { rows: [], hasMore: false };

    // Prisma DateTime loses the last three digits of timestamptz(6). Carry
    // the exact UTC instant separately and bind it as text on the next read.
    // C collation matches the service's comparison of ASCII notification IDs.
    const { cursor } = input;
    const boundary = cursor
      ? Prisma.sql`AND (created_at, id COLLATE "C") < (${cursor.createdAtUtc}::timestamptz, ${cursor.id})`
      : Prisma.empty;
    const rows = await this.prisma.client.$queryRaw<InboxRow[]>(Prisma.sql`
      SELECT id, delivery_id AS "deliveryId", intent_id AS "intentId",
             organization_id AS "organizationId", user_id AS "userId",
             rule_key AS "ruleKey", severity::text AS severity,
             classification::text AS classification, subject_type AS "subjectType",
             subject_id AS "subjectId", title, body, action_path AS "actionPath",
             occurred_at AS "occurredAt", read_at AS "readAt", dismissed_at AS "dismissedAt",
             expires_at AS "expiresAt", created_at AS "createdAt",
             to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAtUtc"
      FROM in_app_notification
      WHERE organization_id = ${actor.organizationId} AND user_id = ${actor.userId}
        AND expires_at > ${input.now.toISOString()}::timestamptz
        AND rule_key IN (${Prisma.join(this.activeRuleKeys)})
        AND ${this.stateFilter(input.state)}
        ${boundary}
      ORDER BY created_at DESC, id COLLATE "C" DESC
      LIMIT ${input.limit + 1}
    `);
    return { rows: rows.slice(0, input.limit), hasMore: rows.length > input.limit };
  }

  /**
   * The unread count, bounded by `cap`.
   *
   * `take: cap` on a select of ids rather than `count(*)`, so the query stops
   * at the cap instead of scanning every unread row a busy account holds
   * (ADR-054 § 4). The partial index `ix_in_app_unread` is exactly this scan.
   */
  async unreadCount(actor: NotificationActor, cap: number, now: Date): Promise<number> {
    const rows = await this.prisma.client.inAppNotification.findMany({
      where: { ...this.owned(actor, now), readAt: null, dismissedAt: null },
      select: { id: true },
      take: cap,
    });
    return rows.length;
  }

  async findOwned(
    actor: NotificationActor,
    id: string,
    now: Date,
  ): Promise<InAppNotification | null> {
    return this.prisma.client.inAppNotification.findFirst({
      where: { ...this.owned(actor, now), id },
    });
  }

  /**
   * Sets `readAt` if unset, and announces the read when it moved a row.
   *
   * Returns the row afterwards, or null when the caller owns no such row — the
   * two outcomes a 404 must not distinguish.
   */
  async markRead(
    actor: NotificationActor,
    id: string,
    now: Date,
  ): Promise<InAppNotification | null> {
    return this.prisma.transaction(async (tx) => {
      const moved = await tx.inAppNotification.updateMany({
        where: { ...this.owned(actor, now), id, readAt: null },
        data: { readAt: now },
      });

      const row = await this.readTransition(tx, actor, id, now, moved.count);
      if (moved.count > 0) {
        if (row?.readAt?.getTime() !== now.getTime() || row.dismissedAt !== null) {
          throw RastaError.notFound('Notification', id);
        }
        await this.events.enqueue(tx, {
          eventName: NOTIFICATION_EVENTS.NOTIFICATION_READ,
          aggregateId: id,
          organizationId: actor.organizationId,
          payload: {
            notificationId: id,
            organizationId: actor.organizationId,
            userId: actor.userId,
            occurredAt: now.toISOString(),
          },
        });
      }

      return row;
    });
  }

  /**
   * Sets `dismissedAt` if unset, and `readAt` too if that was unset: dismiss
   * means read (ADR-054 § 4), and `ck_in_app_dismiss_implies_read` refuses the
   * alternative. Two statements rather than one so a row that was already
   * read keeps its original `readAt` — the trigger would refuse moving it.
   *
   * One event, not two. A dismissal that also marked the row read is a single
   * action a person took, and `markedReadByDismissal` says which of the two
   * shapes it had. Emitting a separate `NOTIFICATION_READ` alongside it would
   * make one click look like two decisions in the audit trail.
   */
  async dismiss(
    actor: NotificationActor,
    id: string,
    now: Date,
  ): Promise<InAppNotification | null> {
    return this.prisma.transaction(async (tx) => {
      const readAndDismissed = await tx.inAppNotification.updateMany({
        where: { ...this.owned(actor, now), id, readAt: null, dismissedAt: null },
        data: { readAt: now, dismissedAt: now },
      });
      const dismissedOnly = await tx.inAppNotification.updateMany({
        where: { ...this.owned(actor, now), id, dismissedAt: null },
        data: { dismissedAt: now },
      });

      const moved = readAndDismissed.count + dismissedOnly.count;
      const row = await this.readTransition(tx, actor, id, now, moved);
      if (row && row.dismissedAt === null) throw RastaError.notFound('Notification', id);
      if (moved > 0) {
        if (
          row?.dismissedAt?.getTime() !== now.getTime() ||
          (readAndDismissed.count > 0 && row.readAt?.getTime() !== now.getTime())
        ) {
          throw RastaError.notFound('Notification', id);
        }
        await this.events.enqueue(tx, {
          eventName: NOTIFICATION_EVENTS.NOTIFICATION_DISMISSED,
          aggregateId: id,
          organizationId: actor.organizationId,
          payload: {
            notificationId: id,
            markedReadByDismissal: readAndDismissed.count > 0,
            organizationId: actor.organizationId,
            userId: actor.userId,
            occurredAt: now.toISOString(),
          },
        });
      }

      return row;
    });
  }

  /**
   * Every unread, undismissed row of this actor becomes read. Returns how many.
   *
   * One event carrying the count, not one per row. A person with two hundred
   * unread notifications would otherwise produce two hundred events for a
   * single click, which tells an auditor less than one event saying exactly
   * that. A call that moved nothing announces nothing: an audit record for an
   * action with no effect is noise that makes the real records harder to find.
   */
  async markAllRead(actor: NotificationActor, now: Date): Promise<number> {
    return this.prisma.transaction(async (tx) => {
      const result = await tx.inAppNotification.updateMany({
        where: { ...this.owned(actor, now), readAt: null, dismissedAt: null },
        data: { readAt: now },
      });

      if (result.count > 0) {
        await this.events.enqueue(tx, {
          eventName: NOTIFICATION_EVENTS.NOTIFICATION_ALL_READ,
          // The inbox, not any one row: naming an arbitrary notification would
          // attach the whole action to whichever row happened to be first.
          aggregateId: `${actor.organizationId}:${actor.userId}`,
          organizationId: actor.organizationId,
          payload: {
            count: result.count,
            organizationId: actor.organizationId,
            userId: actor.userId,
            occurredAt: now.toISOString(),
          },
        });
      }

      return result.count;
    });
  }

  /**
   * A miss is harmless only when nothing moved. Throw inside the transaction
   * on any inconsistent result, before allocating an outbox sequence. A
   * concurrent winner can supply the original read time on a no-op retry.
   */
  private async readTransition(
    tx: ExtendedPrismaClient,
    actor: NotificationActor,
    id: string,
    now: Date,
    moved: number,
  ): Promise<InAppNotification | null> {
    const row = await tx.inAppNotification.findFirst({ where: { ...this.owned(actor, now), id } });
    if (row === null && moved === 0) return null;
    requireVisible(row, actor, this.activeRuleKeys, new Date(), id);
    if (row.expiresAt <= now || row.readAt === null || (moved !== 0 && moved !== 1)) {
      throw RastaError.notFound('Notification', id);
    }
    return row;
  }
}
