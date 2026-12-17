import { RastaError } from '@rasta/nest-common';
import type { NotificationActor } from '../access/access';
import type { InAppNotification } from '../generated/prisma';
import { notificationIdSchema } from './notification.dto';

function validDate(value: unknown): value is Date {
  return value instanceof Date && Number.isFinite(value.getTime());
}

/** Apply the same disclosure checks before committing a transition and before responding. */
export function requireVisible(
  row: InAppNotification | null,
  actor: NotificationActor,
  activeRuleKeys: readonly string[],
  now: Date,
  id?: string,
): asserts row is InAppNotification {
  if (
    !row ||
    row.organizationId !== actor.organizationId ||
    row.userId !== actor.userId ||
    (id !== undefined && row.id !== id) ||
    !activeRuleKeys.includes(row.ruleKey) ||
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
