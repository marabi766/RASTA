'use server';

import { z } from 'zod';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import {
  fetchRequeueStatus,
  proposeRefund,
  readRequeueRecord,
  refundObservation,
  rejectRefundProposal,
  requeueRefund,
  type ReconciliationState,
  type RequeueStatus,
} from '@/server/refund-reconciliation';
import { keepUnconfirmedWith } from '@/server/unconfirmed-retry';

const reasonSchema = z.string().trim().min(3).max(500);

export async function refreshRequeueStatus(form: FormData): Promise<RequeueStatus> {
  const session = await currentSession();
  if (
    !session ||
    !(form instanceof FormData) ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll('statusTicket').length !== 1 ||
    Array.from(form.keys()).some((key) => key !== CSRF_FIELD && key !== 'statusTicket')
  )
    return { kind: 'UNAVAILABLE' };
  return fetchRequeueStatus(session, form.get('statusTicket'));
}

async function attempt(
  form: FormData,
  operation: 'propose' | 'reject' | 'requeue',
  retry: boolean,
): Promise<ReconciliationState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (form.getAll(CSRF_FIELD).length !== 1 || !verifyCsrf(session, form).ok)
    return { kind: 'REFUSED', reason: 'CSRF' };
  const rawReason = form.get('reason');
  // Native form submissions and the status button can encode the same
  // textarea with different line endings. Bind both to the same reason.
  const reason = reasonSchema.safeParse(
    typeof rawReason === 'string' ? rawReason.replace(/\r\n?/g, '\n') : rawReason,
  );
  const ticket = form.get('ticket');
  const submissionId = form.get(SUBMISSION_FIELD);
  if (
    !reason.success ||
    ['reason', 'ticket', SUBMISSION_FIELD].some((field) => form.getAll(field).length !== 1)
  )
    return { kind: 'INVALID' };
  const checking = form.has('checkResolution');
  if (
    checking &&
    (!retry ||
      operation === 'requeue' ||
      form.has('checkRequeue') ||
      form.has('confirm') ||
      form.get('checkResolution') !== '1' ||
      form.getAll('checkResolution').length !== 1)
  )
    return { kind: 'INVALID' };
  if (form.has('checkRequeue')) {
    if (
      operation !== 'requeue' ||
      !retry ||
      form.has('confirm') ||
      form.get('checkRequeue') !== '1' ||
      form.getAll('checkRequeue').length !== 1
    )
      return { kind: 'INVALID' };
    const record = await readRequeueRecord(session, ticket, submissionId, reason.data);
    return record ?? { kind: 'UNAVAILABLE' };
  }
  if (!checking && (form.get('confirm') !== operation || form.getAll('confirm').length !== 1))
    return { kind: 'INVALID' };
  if (operation === 'propose') {
    if (['providerOutcome', 'evidenceReference'].some((field) => form.getAll(field).length !== 1))
      return { kind: 'INVALID' };
    const observation = refundObservation.safeParse({
      providerOutcome: form.get('providerOutcome'),
      evidenceReference: form.get('evidenceReference'),
      reason: reason.data,
    });
    if (!observation.success) return { kind: 'INVALID' };
    return proposeRefund(session, ticket, submissionId, observation.data, checking);
  }
  return operation === 'reject'
    ? rejectRefundProposal(session, ticket, submissionId, reason.data, retry, checking)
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
      state.kind === 'CONFIRMED' ||
      state.kind === 'REQUEUE_RECORDED' ||
      state.kind === 'RESOLUTION_RECORDED'
        ? state
        : {
            kind: 'UNCONFIRMED',
            correlationId,
            ...((form.has('checkRequeue') || form.has('checkResolution')) && { checked: true }),
          },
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
