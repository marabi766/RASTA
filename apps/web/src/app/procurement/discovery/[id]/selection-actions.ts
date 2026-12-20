'use server';

import { currentSession, missingSessionReason } from '@/server/current-session';
import { previewRfqApproval, type ApprovalPreviewState } from '@/server/rfq-approval-preview';

export async function submitRfqApprovalPreview(form: FormData): Promise<ApprovalPreviewState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return previewRfqApproval(session, form);
}
