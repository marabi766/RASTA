'use server';

import { z } from 'zod';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import {
  proposeRefund,
  refundObservation,
  rejectRefundProposal,
  requeueRefund,
  type ReconciliationState,
} from '@/server/refund-reconciliation';
import { keepUnconfirmedWith } from '@/server/unconfirmed-retry';

const reasonSchema = z.string().trim().min(3).max(500);

async function attempt(
  form: FormData,
  operation: 'propose' | 'reject' | 'requeue',
  retry: boolean,
): Promise<ReconciliationState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (form.getAll(CSRF_FIELD).length !== 1 || !verifyCsrf(session, form).ok)
    return { kind: 'REFUSED', reason: 'CSRF' };
  const reason = reasonSchema.safeParse(form.get('reason'));
  if (
    !reason.success ||
    form.get('confirm') !== operation ||
    ['reason', 'confirm', 'ticket', SUBMISSION_FIELD].some(
      (field) => form.getAll(field).length !== 1,
    )
  )
    return { kind: 'INVALID' };
  const ticket = form.get('ticket');
  const submissionId = form.get(SUBMISSION_FIELD);
  if (operation === 'propose') {
    if (['providerOutcome', 'evidenceReference'].some((field) => form.getAll(field).length !== 1))
      return { kind: 'INVALID' };
    const observation = refundObservation.safeParse({
      providerOutcome: form.get('providerOutcome'),
      evidenceReference: form.get('evidenceReference'),
      reason: reason.data,
    });
    if (!observation.success) return { kind: 'INVALID' };
    return proposeRefund(session, ticket, submissionId, observation.data);
  }
  return operation === 'reject'
    ? rejectRefundProposal(session, ticket, submissionId, reason.data, retry)
    : requeueRefund(session, ticket, submissionId, reason.data);
}

async function submit(
  previous: ReconciliationState,
  form: FormData,
  operation: 'propose' | 'reject' | 'requeue',
): Promise<ReconciliationState> {
  // Unlike a redirect, the validated receipt is rendered inline. Only that
  // receipt may settle an earlier send whose response never arrived.
  return keepUnconfirmedWith(
    previous,
    form,
    () => attempt(form, operation, previous.kind === 'UNCONFIRMED'),
    (correlationId, state) =>
      state.kind === 'CONFIRMED' ? state : { kind: 'UNCONFIRMED', correlationId },
  );
}

export async function submitProposal(
  previous: ReconciliationState,
  form: FormData,
): Promise<ReconciliationState> {
  return submit(previous, form, 'propose');
}

export async function submitRequeue(
  previous: ReconciliationState,
  form: FormData,
): Promise<ReconciliationState> {
  return submit(previous, form, 'requeue');
}

export async function submitRejection(
  previous: ReconciliationState,
  form: FormData,
): Promise<ReconciliationState> {
  return submit(previous, form, 'reject');
}
