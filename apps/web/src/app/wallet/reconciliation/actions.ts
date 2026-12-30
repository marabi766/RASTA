'use server';

import { z } from 'zod';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { InProgressWriteState } from '@/lib/in-progress-write';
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
import { keepUnconfirmed, keepUnconfirmedWith } from '@/server/unconfirmed-retry';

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
  const checking = form.has('checkResolution') || form.has('checkRequeue');
  if (checking) {
    const field = operation === 'requeue' ? 'checkRequeue' : 'checkResolution';
    if (
      !retry ||
      form.has('confirm') ||
      (form.has('checkResolution') && form.has('checkRequeue')) ||
      form.get(field) !== '1' ||
      form.getAll(field).length !== 1
    )
      return { kind: 'INVALID' };
  } else if (form.get('confirm') !== operation || form.getAll('confirm').length !== 1)
    return { kind: 'INVALID' };

  // Even a queued second confirmation can only look up the original receipt
  // or its history. A missing record is never permission to requeue again.
  if (operation === 'requeue' && retry) {
    const record = await readRequeueRecord(session, ticket, submissionId, reason.data);
    return record ?? { kind: 'UNAVAILABLE' };
  }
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
  // An authorized history match can show the requeue without claiming that
  // the original command receipt or a refund posting was observed.
  return keepUnconfirmedWith(
    previous,
    form,
    () => attempt(form, operation, previous.kind === 'UNCONFIRMED'),
    (correlationId, state) =>
      state.kind === 'CONFIRMED' ||
      state.kind === 'REQUEUE_CONFIRMED' ||
      state.kind === 'REQUEUE_RECORDED' ||
      state.kind === 'RESOLUTION_RECORDED'
        ? state
        : {
            kind: 'UNCONFIRMED',
            correlationId,
            ...((form.has('checkRequeue') ||
              form.has('checkResolution') ||
              (operation === 'requeue' && state.kind === 'UNAVAILABLE')) && { checked: true }),
            // A mismatched key returns the previous state without a fresh read.
            ...(state !== previous &&
              state.kind === 'UNCONFIRMED' &&
              state.retryAllowed && { retryAllowed: true }),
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
  previous: ReconciliationState | InProgressWriteState<unknown>,
  form: FormData,
): Promise<ReconciliationState> {
  if (previous.kind === 'IN_PROGRESS') {
    // Keep only the pending request's identity. The form checks history separately
    // on entering UNCONFIRMED, so even a matching confirmation must not dispatch.
    const { correlationId, submissionId } = previous;
    const held = { kind: 'UNCONFIRMED', correlationId, submissionId } as const;
    return keepUnconfirmed(held, form, async () => held);
  }
  if (previous.kind !== 'IDLE' && previous.kind !== 'INVALID' && previous.kind !== 'UNCONFIRMED')
    return { kind: 'STALE' };
  return submit(previous, form, 'requeue');
}

export async function submitRejection(
  previous: ReconciliationState,
  form: FormData,
): Promise<ReconciliationState> {
  return submit(previous, form, 'reject');
}
