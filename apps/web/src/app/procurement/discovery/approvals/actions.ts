'use server';

import { currentSession, missingSessionReason } from '@/server/current-session';
import { recordApprovalReview, type ObservationResult } from '@/server/rfq-approver-inbox';

export async function submitReview(form: FormData): Promise<ObservationResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return recordApprovalReview(session, form);
}
