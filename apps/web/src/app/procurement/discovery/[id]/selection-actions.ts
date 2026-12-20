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

// ADR-070 §6 request wiring is pending. No client field can enable submission.
const requestTransport = null;

export async function submitRfqApprovalPreview(form: FormData): Promise<ApprovalReview> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return reviewRfqApproval(session, form, requestTransport);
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
