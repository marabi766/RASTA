'use server';

import { currentSession, missingSessionReason } from '@/server/current-session';
import {
  lookupRfqApprovalReceipt,
  requestRfqApproval,
  reviewRfqApproval,
  type ApprovalReceiptState,
  type ApprovalRequestState,
  type ApprovalReview,
} from '@/server/rfq-approval-request';
import { fetchRfqApprovalStatus } from '@/server/rfq-approval-status';
import { fetchRfq } from '@/server/rfqs';

// ADR-070 §6 request wiring is pending. No client field can enable submission.
const requestTransport = null;

export type SelectionReview = ApprovalReview | { kind: 'SELECTION_EXISTS' };

export async function submitRfqApprovalPreview(form: FormData): Promise<SelectionReview> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  const review = await reviewRfqApproval(session, form, requestTransport);
  if (review.kind !== 'PREVIEW') return review;

  // A competing request can freeze the winner without advancing the RFQ version.
  // Check buyer history only after the CSRF, scope and bid checks have succeeded.
  const current = await fetchRfq(session, review.data.rfqId, 'BUYER');
  if (
    current.kind !== 'OK' ||
    current.data.status !== 'EVALUATED' ||
    current.data.version !== review.data.rfqVersion ||
    current.data.totalQuantity !== review.data.quantity
  )
    return { kind: 'UNAVAILABLE' };
  const history = await fetchRfqApprovalStatus(session, current.data);
  if (history.kind !== 'OK') return { kind: 'UNAVAILABLE' };
  if (history.data.items.some((round) => round.status !== 'REJECTED'))
    return { kind: 'SELECTION_EXISTS' };
  return review;
}

export async function submitRfqApprovalRequest(form: FormData): Promise<ApprovalRequestState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return requestRfqApproval(session, form, requestTransport);
}

export async function submitRfqApprovalReceiptLookup(
  form: FormData,
): Promise<ApprovalReceiptState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return lookupRfqApprovalReceipt(session, form);
}
