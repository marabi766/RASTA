'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';

import { MONEY_EFFECTS } from '@/lib/demo-mode';
import { ORDER_LIST_ROLES } from '@/lib/order-fields';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { verifyCsrf } from '@/server/csrf';
import { flashHref } from '@/server/flash';
import { mayDispatch } from '@/server/money-gate';
import { issueOrderCommand, orderCommandFormValues, parseOrderCommand } from '@/server/orders';
import type { WebSession } from '@/server/session';
import { verifyPayload } from '@/server/signed-payload';
import { isBoundSubmissionId, SUBMISSION_FIELD } from '@/server/submission';
import { keepUnconfirmed } from '@/server/unconfirmed-retry';
import { orderQueueParams } from '../OrdersScreen';
import type { OrderCommandFormState } from './form-state';

const queueSchema = z.object({
  orderId: z.string(),
  role: z.enum(ORDER_LIST_ROLES),
  status: z.string().optional(),
  cursor: z.string().optional(),
});

// Navigation only. A missing or invalid queue leaves the signed result intact.
function redirectQueue(
  session: WebSession,
  orderId: string,
  form: FormData,
): Record<string, string | undefined> {
  const tokens = form.getAll('orderQueue');
  if (tokens.length !== 1) return {};
  const payload = verifyPayload(session, 'order-queue', tokens[0], queueSchema);
  if (!payload || payload.orderId !== orderId) return {};
  return { ...orderQueueParams(payload, payload.role) };
}

/**
 * The one server action behind every command on `/orders/[id]`.
 *
 * One action rather than seven, because the seven differ only in which
 * fields they read and which path they post to — both decided by
 * `parseOrderCommand` from the `command` field. The order is bound, not posted,
 * so a form cannot aim a command at a different order than the page it sits on.
 *
 * Same order as every write in this portal (ADR-059 § 3, § 5): session, CSRF,
 * submission id, the form, then the gateway — each gate returning before the
 * next runs. Between the form and the gateway, a command that moves money
 * (`MONEY_EFFECTS.order`) is sent only while the provider can be read
 * (`mayDispatch`): the page withholds it otherwise, and so does this.
 *
 * **Which command is allowed is not checked here.** marketplace-service
 * decides that against the record when the command runs; this action only
 * refuses a `command` value that is not one of the seven at all. Re-checking
 * `availableActions` here would be the portal claiming an authority it does
 * not have, and would be stale the moment the other party acted.
 */
export async function submitOrderCommand(
  orderId: string,
  previous: OrderCommandFormState,
  form: FormData,
): Promise<OrderCommandFormState> {
  return keepUnconfirmed(previous, form, () => attemptOrderCommand(orderId, form));
}

async function attemptOrderCommand(
  orderId: string,
  form: FormData,
): Promise<OrderCommandFormState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };

  const csrf = verifyCsrf(session, form);
  if (!csrf.ok) return { kind: 'REFUSED', reason: 'CSRF' };

  const submissionId = form.get(SUBMISSION_FIELD);
  if (!isBoundSubmissionId(submissionId, session)) return { kind: 'REFUSED', reason: 'SUBMISSION' };

  const values = orderCommandFormValues(form);
  const parsed = parseOrderCommand(values);
  if (!parsed.ok) {
    if (parsed.command === null) return { kind: 'REFUSED', reason: 'COMMAND' };
    return {
      kind: 'INVALID',
      command: parsed.command,
      submissionId,
      values,
      fieldErrors: parsed.fieldErrors,
      message: null,
    };
  }

  if (!(await mayDispatch(session, MONEY_EFFECTS.order[parsed.request.command]))) {
    return { kind: 'REFUSED', reason: 'PROVIDER_UNKNOWN' };
  }

  const result = await issueOrderCommand(session, orderId, parsed.request, submissionId);

  switch (result.kind) {
    case 'CREATED':
      // Back to the order, whose status and actions have changed. A redirect,
      // not a returned state, so a refresh cannot repeat the command — and on
      // `orders` a repeat would replay, not act twice, but the page should not
      // lean on that.
      redirect(
        flashHref(
          session,
          `/orders/${encodeURIComponent(orderId)}`,
          orderId,
          parsed.request.command,
          redirectQueue(session, orderId, form),
        ),
      );
      break;
    case 'INVALID':
      return {
        kind: 'INVALID',
        command: parsed.request.command,
        submissionId,
        values,
        fieldErrors: result.fieldErrors,
        message: result.message,
      };
    case 'FORBIDDEN':
      return { kind: 'FORBIDDEN', correlationId: result.correlationId };
    case 'NOT_FOUND':
      return { kind: 'NOT_FOUND' };
    case 'UNAVAILABLE':
      return { kind: 'FAILED', status: result.status, correlationId: result.correlationId };
    case 'IN_PROGRESS':
    case 'UNKNOWN_OUTCOME':
      // Sent, maybe committed, not confirmed: never "nothing was saved". In
      // progress is the same unknown: another request with this submission id
      // is still in flight (only the report form offers a timed retry).
      return { kind: 'UNCONFIRMED', correlationId: result.correlationId };
  }
}
