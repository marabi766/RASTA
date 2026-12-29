'use server';

import { currentSession, missingSessionReason } from '@/server/current-session';
import {
  lookupRfqApprovalReceipt,
  type ApprovalReceiptState,
  type ApprovalRequestState,
  type ApprovalReview,
} from '@/server/rfq-approval-request';
import { buyerApproval } from '@/server/rfq-buyer-transport';

export type SelectionReview = ApprovalReview;

export async function submitRfqApprovalPreview(form: FormData): Promise<SelectionReview> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return buyerApproval().review(session, form);
}

export async function submitRfqApprovalRequest(form: FormData): Promise<ApprovalRequestState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return buyerApproval().request(session, form);
}

export async function submitRfqApprovalReceiptLookup(
  form: FormData,
): Promise<ApprovalReceiptState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return lookupRfqApprovalReceipt(session, form);
}
