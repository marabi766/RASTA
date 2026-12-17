import { Inject, Injectable } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { resolveActor, type NotificationActor } from '../access/access';
import type { InAppNotification } from '../generated/prisma';
import { rulesForProfile, type ActiveRules } from '../rules/rules';
import { InAppRepository } from './in-app.repository';
import { decodeCursor, encodeCursor, InvalidCursorError } from './notification.cursor';
import {
  notificationIdSchema,
  UNREAD_COUNT_CAP,
  type ListNotificationsQuery,
} from './notification.dto';
import {
  stateOf,
  toNotificationView,
  type NotificationPage,
  type NotificationView,
  type ReadAllResult,
  type UnreadCount,
} from './notification.view';
import { notificationInAppTransitionsTotal, IN_APP_TRANSITIONS } from '../observability/metrics';
import { ACTIVE_RULES, SCRUBBED_LOGGER } from '../tokens';
import type { ScrubbedLogger } from '../logging/scrub';

function validDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

/**
 * The read side of the in-app channel (ADR-054 § 4, § 11).
 *
 * Every method starts by resolving the actor from the verified token and
 * checks the repository's results against that actor and the deployment's
 * active rules before returning content, deriving a cursor or acting on a row.
 *
 * ## `404`, never `403`, for a row that is not the caller's
 *
 * `docs/06` § 6.7 and ADR-054 § 11: a foreign row — another person's, in this
 * organization or any other — answers exactly as an id that does not exist.
 * Two statuses would tell a caller which ids are real.
 *
 * ## Transitions are recorded, and recorded once
 *
 * `read` and `dismiss` are idempotent and monotonic: the second call answers
 * `200` with the original timestamps, and the database refuses a rewind
 * (`in_app_notification_state_write_once`). Each *actual* transition is
 * logged with the actor, tenant and correlation id the request context
 * already carries, and counted by transition kind — bounded labels only.
 */
@Injectable()
export class NotificationApiService {
  private readonly activeRuleKeys: ReadonlySet<string>;

  constructor(
    private readonly repository: InAppRepository,
    @Inject(SCRUBBED_LOGGER) private readonly logger: ScrubbedLogger,
    @Inject(ACTIVE_RULES) rules: ActiveRules = rulesForProfile(),
  ) {
    this.activeRuleKeys = new Set(Array.from(rules.values(), (rule) => rule.ruleKey));
  }

  async list(query: ListNotificationsQuery): Promise<NotificationPage> {
    const actor = resolveActor();
    const cursor = query.cursor === undefined ? undefined : this.parseCursor(query.cursor);

    const page = await this.repository.listPage({
      actor,
      limit: query.limit,
      state: query.state,
      cursor,
      now: new Date(),
    });

    // Validate the entire page first. Filtering a bad row would still expose
    // pagination information from a result outside the caller's scope.
    if (
      !Array.isArray(page?.rows) ||
      typeof page.hasMore !== 'boolean' ||
      page.rows.length > query.limit ||
      (page.hasMore && page.rows.length !== query.limit)
    ) {
      throw RastaError.notFound('Notification');
    }
    const { rows, hasMore } = page;
    const now = new Date();
    const seen = new Set(cursor ? [cursor.id] : []);
    let previous = cursor?.createdAt;
    for (const row of rows) {
      this.requireVisible(row, actor, now);
      const state = stateOf(row);
      // The cursor is millisecond-precise. Two rows within the page can
      // differ by microseconds in PostgreSQL yet have equal JS timestamps.
      if (
        seen.has(row.id) ||
        (previous && row.createdAt > previous) ||
        (cursor && row.createdAt.getTime() === cursor.createdAt.getTime() && row.id > cursor.id) ||
        (query.state ? state !== query.state : state === 'DISMISSED')
      ) {
        throw RastaError.notFound('Notification');
      }
      previous = row.createdAt;
      seen.add(row.id);
    }

    const last = rows[rows.length - 1];
    return {
      items: rows.map(toNotificationView),
      nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
      hasMore,
    };
  }

  async unreadCount(): Promise<UnreadCount> {
    const actor = resolveActor();
    const count = await this.repository.unreadCount(actor, UNREAD_COUNT_CAP, new Date());
    return { count, capped: count >= UNREAD_COUNT_CAP };
  }

  async get(id: string): Promise<NotificationView> {
    const actor = resolveActor();
    return toNotificationView(await this.findVisible(actor, id));
  }

  async markRead(id: string): Promise<NotificationView> {
    const actor = resolveActor();
    const before = await this.findVisible(actor, id);

    if (before.readAt !== null) {
      // Already read: the same answer as the first call, and no second effect.
      return toNotificationView(before);
    }

    const row = await this.repository.markRead(actor, id, new Date());
    this.requireVisible(row, actor, new Date(), id);
    if (row.readAt === null) throw RastaError.notFound('Notification', id);
    this.recordTransition(actor, IN_APP_TRANSITIONS.READ, row.id);
    return toNotificationView(row);
  }

  async dismiss(id: string): Promise<NotificationView> {
    const actor = resolveActor();
    const before = await this.findVisible(actor, id);

    if (before.dismissedAt !== null) {
      return toNotificationView(before);
    }

    const row = await this.repository.dismiss(actor, id, new Date());
    this.requireVisible(row, actor, new Date(), id);
    if (row.dismissedAt === null) throw RastaError.notFound('Notification', id);
    this.recordTransition(actor, IN_APP_TRANSITIONS.DISMISSED, row.id);
    return toNotificationView(row);
  }

  async markAllRead(): Promise<ReadAllResult> {
    const actor = resolveActor();
    const updated = await this.repository.markAllRead(actor, new Date());
    if (updated > 0) {
      notificationInAppTransitionsTotal.inc({ transition: IN_APP_TRANSITIONS.READ_ALL }, updated);
      this.logger.info(
        `${updated} in-app notifications marked read for ${actor.userId} in ${actor.organizationId}`,
      );
    }
    return { updated };
  }

  private parseCursor(raw: string) {
    try {
      return decodeCursor(raw);
    } catch (error) {
      if (error instanceof InvalidCursorError) {
        throw RastaError.validation(
          [{ path: 'cursor', message: 'The cursor is not valid' }],
          'Request validation failed',
        );
      }
      throw error;
    }
  }

  private async findVisible(actor: NotificationActor, id: string): Promise<InAppNotification> {
    const row = await this.repository.findOwned(actor, id, new Date());
    this.requireVisible(row, actor, new Date(), id);
    return row;
  }

  private requireVisible(
    row: InAppNotification | null,
    actor: NotificationActor,
    now: Date,
    id?: string,
  ): asserts row is InAppNotification {
    if (
      !row ||
      row.organizationId !== actor.organizationId ||
      row.userId !== actor.userId ||
      (id !== undefined && row.id !== id) ||
      !this.activeRuleKeys.has(row.ruleKey) ||
      !validDate(row.expiresAt) ||
      row.expiresAt <= now ||
      !notificationIdSchema.safeParse(row.id).success ||
      !validDate(row.createdAt) ||
      !validDate(row.occurredAt) ||
      (row.readAt !== null && !validDate(row.readAt)) ||
      (row.dismissedAt !== null && (!validDate(row.dismissedAt) || row.readAt === null))
    ) {
      // Only a caller-supplied ID may reach the error context.
      throw RastaError.notFound('Notification', id);
    }
  }

  /**
   * The who/what/when/where of a state change (AGENTS.md S-06), written to
   * the structured log under the request's correlation id, tenant and user.
   * The repository publishes the audit event transactionally on a real update.
   */
  private recordTransition(actor: NotificationActor, transition: string, id: string): void {
    notificationInAppTransitionsTotal.inc({ transition });
    this.logger.info(
      `In-app notification ${id} ${transition} by ${actor.userId} in ${actor.organizationId}`,
    );
  }
}
