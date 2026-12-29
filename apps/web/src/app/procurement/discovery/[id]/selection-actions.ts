'use server';

import { currentSession, missingSessionReason } from '@/server/current-session';
import { buyerApprovalFor } from '@/server/rfq-approval-bindings';
import type {
  ApprovalReceiptState,
  ApprovalRequestState,
  ApprovalReview,
} from '@/server/rfq-approval-request';

export type SelectionReview = ApprovalReview;

export async function submitRfqApprovalPreview(form: FormData): Promise<SelectionReview> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return buyerApprovalFor(session).review(session, form);
}

export async function submitRfqApprovalRequest(form: FormData): Promise<ApprovalRequestState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return buyerApprovalFor(session).request(session, form);
}

export async function submitRfqApprovalReceiptLookup(
  form: FormData,
): Promise<ApprovalReceiptState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return buyerApprovalFor(session).lookupReceipt(session, form);
}
