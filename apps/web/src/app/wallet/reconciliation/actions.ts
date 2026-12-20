'use server';

import { z } from 'zod';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { requeueRefund, type RequeueState } from '@/server/refund-reconciliation';
import { keepUnconfirmedWith } from '@/server/unconfirmed-retry';

const reasonSchema = z.string().trim().min(3).max(500);

async function attempt(form: FormData): Promise<RequeueState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (form.getAll(CSRF_FIELD).length !== 1 || !verifyCsrf(session, form).ok)
    return { kind: 'REFUSED', reason: 'CSRF' };
  const reason = reasonSchema.safeParse(form.get('reason'));
  if (
    !reason.success ||
    form.get('confirm') !== 'requeue' ||
    ['reason', 'confirm', 'ticket', SUBMISSION_FIELD].some(
      (field) => form.getAll(field).length !== 1,
    )
  )
    return { kind: 'INVALID' };
  return requeueRefund(session, form.get('ticket'), form.get(SUBMISSION_FIELD), reason.data);
}

export async function submitRequeue(previous: RequeueState, form: FormData): Promise<RequeueState> {
  // Unlike a redirect, the validated receipt is rendered inline. Only that
  // receipt may settle an earlier send whose response never arrived.
  return keepUnconfirmedWith(
    previous,
    form,
    () => attempt(form),
    (correlationId, state) =>
      state.kind === 'CONFIRMED' ? state : { kind: 'UNCONFIRMED', correlationId },
  );
}
