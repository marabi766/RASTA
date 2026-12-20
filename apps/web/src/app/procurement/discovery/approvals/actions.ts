'use server';

import { currentSession, missingSessionReason } from '@/server/current-session';
import {
  decideApproval,
  decisionTransport,
  reviewForDecision,
  type DecisionResult,
  type ReviewResult,
} from '@/server/rfq-approver-decision';

export async function submitReview(form: FormData): Promise<ReviewResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return reviewForDecision(session, form, decisionTransport());
}

async function decision(form: FormData, mode: 'DECIDE' | 'RECEIPT'): Promise<DecisionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return decideApproval(session, form, mode, decisionTransport());
}

export async function submitDecision(form: FormData): Promise<DecisionResult> {
  return decision(form, 'DECIDE');
}

export async function submitDecisionReceipt(form: FormData): Promise<DecisionResult> {
  return decision(form, 'RECEIPT');
}
