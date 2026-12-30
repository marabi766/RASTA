'use server';

import { redirect } from 'next/navigation';
import type { InProgressWriteState } from '@/lib/in-progress-write';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { reviewInsuranceClaim, type ClaimReviewFailure } from '@/server/asset-records';
import { currentSession, missingSessionReason } from '@/server/current-session';

// Match the correlation allowlist in server/unconfirmed-retry for client-supplied state.
const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export async function submitClaimReview(
  previous: ClaimReviewFailure | InProgressWriteState<unknown> | null,
  form: FormData,
): Promise<ClaimReviewFailure> {
  const session = await currentSession();
  // Claim transitions have no idempotent replay. Only a fresh read can settle the first POST.
  if (previous?.kind === 'UNCONFIRMED' || previous?.kind === 'IN_PROGRESS') {
    const { correlationId } = previous;
    return {
      kind: 'UNCONFIRMED',
      correlationId:
        typeof correlationId === 'string' && CORRELATION_ID.test(correlationId)
          ? correlationId
          : '-',
    };
  }
  if (!session) {
    const reason = await missingSessionReason();
    return { kind: 'REFUSED', reason, message: SESSION_REFUSAL_MESSAGES[reason] };
  }
  const result = await reviewInsuranceClaim(session, form);
  if (result.kind === 'UPDATED') redirect(result.href);
  return result;
}
