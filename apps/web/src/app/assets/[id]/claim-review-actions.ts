'use server';

import { redirect } from 'next/navigation';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { reviewInsuranceClaim, type ClaimReviewFailure } from '@/server/asset-records';
import { currentSession, missingSessionReason } from '@/server/current-session';

export async function submitClaimReview(
  _previous: ClaimReviewFailure | null,
  form: FormData,
): Promise<ClaimReviewFailure> {
  const session = await currentSession();
  if (!session) {
    const reason = await missingSessionReason();
    return { kind: 'REFUSED', reason, message: SESSION_REFUSAL_MESSAGES[reason] };
  }
  const result = await reviewInsuranceClaim(session, form);
  if (result.kind === 'UPDATED') redirect(result.href);
  return result;
}
