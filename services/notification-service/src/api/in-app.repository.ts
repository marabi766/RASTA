import { Injectable } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import { type InAppNotification, Prisma } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { resolveActor, type NotificationActor } from '../access/access';
import { EventPublisher } from '../events/publisher';
import { NOTIFICATION_EVENTS } from '../events/published';
import { SUPPRESSION_REASONS } from '../observability/metrics';
import {
  ORDER_CANCELLED_RULE as cancelled,
  ORDER_CANCELLED_SUPPLIER_RULE as supplierCancelled,
  ORDER_FULFILLED_RULE as fulfilled,
  ORDER_FULFILLED_SUPPLIER_RULE as supplierFulfilled,
  ORDER_RECEIPT_CONFIRMED_RULE as confirmed,
  ORDER_RECEIPT_CONFIRMED_SUPPLIER_RULE as supplierConfirmed,
  PAYMENT_CAPTURE_UNRECONCILED_RULE as capture,
  PAYMENT_RECONCILIATION_ESCALATED_RULE as escalated,
  PAYMENT_RECONCILIATION_RESOLVED_RULE as resolved,
  PAYMENT_REFUND_UNRECONCILED_RULE as pending,
  PAYMENT_REFUND_FAILED_RULE as declined,
  PAYMENT_REFUNDED_RULE as refunded,
  REFUND_NOT_REACHED,
  UNCREDITED_RESOLUTIONS,
  rulesByKey,
  rulesForProfile,
  type ActiveRules,
} from '../rules/rules';
import { requireVisible } from './notification.visibility';
import type { InAppState } from './notification.dto';
import type { NotificationCursor } from './notification.cursor';

const receiptPrompts = [fulfilled.ruleKey, supplierFulfilled.ruleKey];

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
 * accept `NTF-002` until it closed.
 *
 * Two requests can see the same row before and after the write. Only the
 * conditional update count identifies the winner. It gates the outbox event
 * here and the service's metric and log after commit.
 */

export type InboxRow = InAppNotification & NotificationCursor;

interface TransitionResult {
  readonly row: InAppNotification;
  readonly updated: boolean;
}

export interface ListPageInput {
  readonly actor: NotificationActor;
  readonly limit: number;
  readonly state?: InAppState;
  readonly ruleKey?: string;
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
    this.activeRuleKeys = [...rulesByKey(rules).keys()];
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

  private verifiedActor(expected: NotificationActor): NotificationActor {
    const actor = resolveActor();
    if (actor.organizationId !== expected.organizationId || actor.userId !== expected.userId) {
      throw RastaError.notFound('Notification');
    }
    return actor;
  }

  // SENT is committed with the recipient's in-app row. Reading or dismissing
  // that row must never revive an older warning. A decline can precede another
  // attempt, so compare source positions, falling back to strictly later
  // occurrence time only for unsequenced events (ADR-064 § 9).
  private activeRefundFilter(): Prisma.Sql {
    return Prisma.sql`AND (
      rule_key NOT IN (${pending.ruleKey}, ${capture.ruleKey}, ${escalated.ruleKey}) OR subject_type <> ${pending.subjectType}
      OR NOT EXISTS (
        SELECT 1
        FROM notification_intent warning
        JOIN notification_intent outcome
          ON outcome.organization_id = warning.organization_id
         AND outcome.source_topic = warning.source_topic
         AND outcome.source_partition_key = warning.source_partition_key
         AND outcome.subject_type = warning.subject_type
         AND outcome.subject_id = warning.subject_id
        JOIN notification_delivery delivery
          ON delivery.organization_id = outcome.organization_id
         AND delivery.intent_id = outcome.id
        WHERE warning.organization_id = in_app_notification.organization_id
          AND warning.id = in_app_notification.intent_id
          AND warning.rule_key = in_app_notification.rule_key
          AND warning.subject_type = in_app_notification.subject_type
          AND warning.subject_id = in_app_notification.subject_id
          AND warning.source_partition_key = warning.subject_id
          AND warning.source_topic = ${pending.topic}
          AND warning.status = 'DISPATCHED' AND outcome.status = 'DISPATCHED'
          AND CASE
            WHEN warning.rule_key = ${capture.ruleKey} AND warning.source_event_name = ${capture.eventName}
              THEN 'UNCREDITED_REFUND'
            WHEN warning.rule_key = ${pending.ruleKey} AND warning.source_event_name = ${pending.eventName}
              THEN 'REFUND'
            WHEN warning.rule_key = ${escalated.ruleKey} AND warning.source_event_name = ${escalated.eventName}
              THEN warning.context_data ->> 'kind'
          END = CASE
            WHEN outcome.rule_key = ${escalated.ruleKey} AND outcome.source_event_name = ${escalated.eventName}
              THEN outcome.context_data ->> 'kind'
            WHEN outcome.rule_key = ${resolved.ruleKey} AND outcome.source_event_name = ${resolved.eventName}
              THEN CASE
                WHEN outcome.context_data ->> 'resolution' IN (${Prisma.join(UNCREDITED_RESOLUTIONS)}) THEN 'UNCREDITED_REFUND'
                WHEN outcome.context_data ->> 'resolution' = ${REFUND_NOT_REACHED} THEN 'REFUND'
              END
            WHEN outcome.rule_key = ${refunded.ruleKey} AND outcome.source_event_name = ${refunded.eventName}
              THEN 'REFUND'
            WHEN outcome.rule_key = ${declined.ruleKey} AND outcome.source_event_name = ${declined.eventName}
              THEN 'REFUND'
          END
          AND delivery.user_id = in_app_notification.user_id
          AND delivery.channel = 'IN_APP' AND delivery.status = 'SENT'
          AND (outcome.source_stream_seq > warning.source_stream_seq
            OR ((outcome.source_stream_seq IS NULL OR warning.source_stream_seq IS NULL)
              AND outcome.occurred_at > warning.occurred_at))
      )
    )`;
  }

  // Receipt and final cancellation retire the prompt even if fulfillment arrives late.
  // A muted cancellation or supplier update still records the intended recipient.
  // Use that delivery history even after dismissal or a later preference change.
  private activeOrderFilter(): Prisma.Sql {
    return Prisma.sql`AND (rule_key NOT IN (${Prisma.join(receiptPrompts)}) OR NOT EXISTS (
      SELECT 1 FROM notification_intent outcome
      JOIN notification_delivery delivery
        ON delivery.organization_id = outcome.organization_id AND delivery.intent_id = outcome.id
      WHERE outcome.organization_id = in_app_notification.organization_id
        AND outcome.subject_type = ${confirmed.subjectType}
        AND outcome.subject_type = in_app_notification.subject_type
        AND outcome.subject_id = in_app_notification.subject_id
        AND outcome.source_topic = ${confirmed.topic}
        AND outcome.source_partition_key = outcome.subject_id
        AND outcome.status = 'DISPATCHED'
        AND delivery.user_id = in_app_notification.user_id
        AND delivery.channel = 'IN_APP'
        AND (in_app_notification.rule_key, outcome.rule_key, outcome.source_event_name) IN (
          (${fulfilled.ruleKey}, ${confirmed.ruleKey}, ${confirmed.eventName}),
          (${fulfilled.ruleKey}, ${cancelled.ruleKey}, ${cancelled.eventName}),
          (${supplierFulfilled.ruleKey}, ${supplierConfirmed.ruleKey}, ${supplierConfirmed.eventName}),
          (${supplierFulfilled.ruleKey}, ${supplierCancelled.ruleKey}, ${supplierCancelled.eventName})
        )
        AND (delivery.status = 'SENT'
          OR (delivery.status = 'SUPPRESSED'
            AND delivery.suppression_reason = ${SUPPRESSION_REASONS.PREFERENCE_OPT_OUT}
            AND (outcome.rule_key = ${cancelled.ruleKey} OR outcome.rule_key = ${supplierCancelled.ruleKey}
              OR outcome.rule_key = ${supplierConfirmed.ruleKey})))
    ))`;
  }

  private orderScopedRows(
    actor: NotificationActor,
    now: Date,
    keys: string[],
    state?: InAppState,
  ): Prisma.Sql {
    return Prisma.sql`organization_id = ${actor.organizationId} AND user_id = ${actor.userId}
        AND expires_at > ${now.toISOString()}::timestamptz
        AND rule_key IN (${Prisma.join(keys)})
        AND ${this.stateFilter(state)}
        ${receiptPrompts.some((key) => keys.includes(key)) ? this.activeOrderFilter() : Prisma.empty}`;
  }

  private inboxScope(
    actor: NotificationActor,
    now: Date,
    keys: string[],
    state?: InAppState,
  ): Prisma.Sql {
    const active =
      state !== 'DISMISSED' &&
      [pending, capture, escalated].some((rule) => keys.includes(rule.ruleKey));
    return Prisma.sql`${this.orderScopedRows(actor, now, keys, state)}
        ${active ? this.activeRefundFilter() : Prisma.empty}`;
  }

  async listPage(input: ListPageInput): Promise<{ rows: InboxRow[]; hasMore: boolean }> {
    const actor = this.verifiedActor(input.actor);
    const keys =
      input.ruleKey === undefined
        ? this.activeRuleKeys
        : this.activeRuleKeys.filter((key) => key === input.ruleKey);
    if (!keys.length) return { rows: [], hasMore: false };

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
      WHERE ${this.inboxScope(actor, input.now, keys, input.state)}
        ${boundary}
      ORDER BY created_at DESC, id COLLATE "C" DESC
      LIMIT ${input.limit + 1}
    `);
    return { rows: rows.slice(0, input.limit), hasMore: rows.length > input.limit };
  }

  /**
   * The unread count, bounded by `cap`.
   *
   * `LIMIT` on a select of ids rather than `count(*)`, so the query stops
   * at the cap instead of scanning every unread row a busy account holds
   * (ADR-054 § 4). The partial index `ix_in_app_unread` is exactly this scan.
   */
  async unreadCount(actor: NotificationActor, cap: number, now: Date): Promise<number> {
    const owner = this.verifiedActor(actor);
    if (!this.activeRuleKeys.length) return 0;
    const rows = await this.prisma.client.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM in_app_notification
      WHERE ${this.inboxScope(owner, now, this.activeRuleKeys, 'UNREAD')}
      LIMIT ${cap}
    `);
    return rows.length;
  }

  async findOwned(
    actor: NotificationActor,
    id: string,
    now: Date,
  ): Promise<InAppNotification | null> {
    return this.findCurrent(this.prisma.client, actor, id, now);
  }

  private async findCurrent(
    client: ExtendedPrismaClient,
    actor: NotificationActor,
    id: string,
    now: Date,
  ): Promise<InAppNotification | null> {
    const row = await client.inAppNotification.findFirst({
      where: { ...this.owned(actor, now), id },
    });
    if (!row || !receiptPrompts.includes(row.ruleKey)) return row;
    const owner = this.verifiedActor(actor);
    const visible = await client.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT id FROM in_app_notification
      WHERE organization_id = ${owner.organizationId} AND user_id = ${owner.userId}
        AND id = ${id} ${this.activeOrderFilter()}
    `);
    return visible.length ? row : null;
  }

  /**
   * Sets `readAt` if unset, and announces the read when it moved a row.
   *
   * A missing or invisible row returns null. A retry returns the original
   * timestamps with updated set to false.
   */
  async markRead(
    actor: NotificationActor,
    id: string,
    now: Date,
  ): Promise<TransitionResult | null> {
    return this.prisma.transaction(async (tx) => {
      const moved = await tx.inAppNotification.updateMany({
        where: { ...this.owned(actor, now), id, readAt: null },
        data: { readAt: now },
      });

      const result = await this.readTransition(tx, actor, id, now, moved.count);
      if (result?.updated) {
        const { row } = result;
        if (row.readAt?.getTime() !== now.getTime() || row.dismissedAt !== null) {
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

      return result;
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
  async dismiss(actor: NotificationActor, id: string, now: Date): Promise<TransitionResult | null> {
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
      const result = await this.readTransition(tx, actor, id, now, moved);
      if (result === null) return null;
      const { row } = result;
      if (row.dismissedAt === null) throw RastaError.notFound('Notification', id);
      if (result.updated) {
        if (
          row.dismissedAt.getTime() !== now.getTime() ||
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

      return result;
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
      const owner = this.verifiedActor(actor);
      if (!this.activeRuleKeys.length) return 0;
      const count = await tx.$executeRaw(Prisma.sql`
        UPDATE in_app_notification SET read_at = ${now.toISOString()}::timestamptz
        WHERE ${this.orderScopedRows(owner, now, this.activeRuleKeys, 'UNREAD')}
      `);

      if (count > 0) {
        await this.events.enqueue(tx, {
          eventName: NOTIFICATION_EVENTS.NOTIFICATION_ALL_READ,
          // The inbox, not any one row: naming an arbitrary notification would
          // attach the whole action to whichever row happened to be first.
          aggregateId: `${actor.organizationId}:${actor.userId}`,
          organizationId: actor.organizationId,
          payload: {
            count,
            organizationId: actor.organizationId,
            userId: actor.userId,
            occurredAt: now.toISOString(),
          },
        });
      }

      return count;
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
  ): Promise<TransitionResult | null> {
    const row = await this.findCurrent(tx, actor, id, now);
    if (row === null && moved === 0) return null;
    requireVisible(row, actor, this.activeRuleKeys, new Date(), id);
    if (row.expiresAt <= now || row.readAt === null || (moved !== 0 && moved !== 1)) {
      throw RastaError.notFound('Notification', id);
    }
    return { row, updated: moved === 1 };
  }
}
