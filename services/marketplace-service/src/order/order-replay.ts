import { z } from 'zod';
import type { OrderStatus } from '../generated/prisma';
import { hashCallerRequest, invalidReplay } from '../shared/idempotency';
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

// Dispute IDs and hex digests contain no dots. A bare ID is a legacy filing.
const DISPUTE_SEPARATOR = '.';

export function cancellationResult(
  origin: OrderStatus,
  economicTransactionId: string | null,
  reminders: string,
): string {
  if ((origin === 'PENDING') !== (economicTransactionId === null)) throw invalidReplay();
  return hashCallerRequest({ origin, economicTransactionId, reminders });
}

export function transitionResult(
  view: OrderView,
  locked: { status: OrderStatus; economicTransactionId: string | null },
  disputeId?: string,
): string {
  const binding = reminderBinding(view);
  // Refunds are pinned separately by the operator's dispute decision.
  if (view.status === 'CANCELLING' && locked.status !== 'DISPUTED') {
    if (view.economicTransactionId !== locked.economicTransactionId) throw invalidReplay();
    return cancellationResult(locked.status, locked.economicTransactionId, binding);
  }
  return disputeId === undefined ? binding : disputeId + DISPUTE_SEPARATOR + binding;
}

export function filingResult(result: string): { disputeId: string; binding?: string } {
  const [disputeId, binding, extra] = result.split(DISPUTE_SEPARATOR);
  if (!disputeId || binding === '' || extra !== undefined) throw invalidReplay();
  return { disputeId, binding };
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
  if (pending && reminderCount !== 0) throw invalidReplay();
  if (stage.reminderBinding !== undefined) {
    const binding = reminderBinding({
      id: current.id,
      status: stage.status,
      reminderCount,
      lastReminderAt,
    });
    if (binding !== stage.reminderBinding) throw invalidReplay();
  } else if (
    stage.status !== 'PENDING' &&
    (reminderCount !== current.reminderCount || lastReminderAt !== current.lastReminderAt)
  ) {
    // Unbound receipts are admissible only when the service proved reminders
    // could not have advanced since the command. Placement always starts at zero.
    throw invalidReplay();
  }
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
