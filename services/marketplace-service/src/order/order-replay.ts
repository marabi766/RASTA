import { z } from 'zod';
import type { OrderStatus } from '../generated/prisma';
import { hashCallerRequest, invalidReplay, type RecordResponse } from '../shared/idempotency';
import type { OrderView } from './dto';
import { ORDER_ACTIONS } from './order-actions';

const envelope = z.looseObject({
  lines: z.array(z.looseObject({ id: z.string() })),
  availableActions: z.array(z.enum(ORDER_ACTIONS)),
  reminderCount: z.number().int().nonnegative(),
  lastReminderAt: z.iso.datetime({ precision: 3 }).nullable(),
});

export interface ReceiptStage {
  status: OrderStatus;
  origin?: OrderStatus;
  reminderBinding?: string;
  disputeId?: string;
  cancellationReason?: string;
}

export function reminderBinding({
  id,
  status,
  reminderCount,
  lastReminderAt,
}: Pick<OrderView, 'id' | 'status' | 'reminderCount' | 'lastReminderAt'>): string {
  return hashCallerRequest({ id, status, reminderCount, lastReminderAt });
}

/** Snapshot the locked order in the same transaction that completes the claim. */
export function bindReminders(
  record: RecordResponse<OrderView> | undefined,
): RecordResponse<OrderView> | undefined {
  return record && ((tx, view) => record(tx, view, reminderBinding(view)));
}

function matches(expected: object, stored: Record<string, unknown>): boolean {
  return Object.entries(expected).every(([key, value]) => stored[key] === value);
}

/**
 * Reconstruct the public response at commit time. Later transitions can add
 * evidence but cannot change the purchase, its lines or earlier milestones.
 * Preserve the original line order even when the SQL read orders them differently.
 */
export function projectOrder(stored: unknown, current: OrderView, stage: ReceiptStage): OrderView {
  const result = envelope.safeParse(stored);
  if (!result.success) throw invalidReplay();
  const data = result.data;
  const origin = stage.origin ?? stage.status;
  const pending = origin === 'PENDING';
  const confirmed = !pending && origin !== 'FUNDS_HELD';
  const fulfilled = origin === 'AWAITING_RECEIPT_CONFIRMATION' || origin === 'RECEIPT_CONFIRMED';
  const received = origin === 'RECEIPT_CONFIRMED';
  if (
    (!pending && !current.economicTransactionId) ||
    (confirmed && !current.confirmedAt) ||
    (fulfilled && !current.fulfilledAt) ||
    (received && !current.receiptConfirmedAt)
  )
    throw invalidReplay();

  // Later reminders can advance both fields. Bounds alone cannot prove an earlier timestamp.
  const { reminderCount, lastReminderAt } = data;
  if (stage.reminderBinding !== undefined) {
    const binding = reminderBinding({
      id: current.id,
      status: stage.status,
      reminderCount,
      lastReminderAt,
    });
    if (binding !== stage.reminderBinding) throw invalidReplay();
  } else if (!fulfilled && reminderCount !== 0) throw invalidReplay();
  if (
    reminderCount > current.reminderCount ||
    (reminderCount === 0) !== (lastReminderAt === null) ||
    (lastReminderAt !== null &&
      (!current.lastReminderAt ||
        lastReminderAt > current.lastReminderAt ||
        (reminderCount === current.reminderCount && lastReminderAt !== current.lastReminderAt)))
  )
    throw invalidReplay();

  const { lines, availableActions, ...fields } = current;
  const expected = {
    ...fields,
    status: stage.status,
    economicTransactionId: pending ? null : current.economicTransactionId,
    economicSettlementId: null,
    openDisputeId: stage.disputeId ?? null,
    reminderCount,
    lastReminderAt,
    confirmedAt: confirmed ? current.confirmedAt : null,
    fulfilledAt: fulfilled ? current.fulfilledAt : null,
    receiptConfirmedAt: received ? current.receiptConfirmedAt : null,
    cancellationReason: stage.cancellationReason ?? null,
    completedAt: null,
    cancelledAt: null,
    failureReason: null,
  };
  if (!matches(expected, data) || data.lines.length !== lines.length) throw invalidReplay();
  const byId = new Map(lines.map((line) => [line.id, line]));
  const projected = data.lines.map((line) => {
    const original = byId.get(line.id);
    if (!original || !matches(original, line)) throw invalidReplay();
    byId.delete(line.id);
    return original;
  });
  return { ...expected, lines: projected, availableActions };
}
