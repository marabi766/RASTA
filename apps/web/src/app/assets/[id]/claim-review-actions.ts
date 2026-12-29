'use server';

import { redirect } from 'next/navigation';
import { reviewInsuranceClaim, type ClaimReviewFailure } from '@/server/asset-records';
import { currentSession } from '@/server/current-session';

export async function submitClaimReview(
  _previous: ClaimReviewFailure | null,
  form: FormData,
): Promise<ClaimReviewFailure> {
  const session = await currentSession();
  if (!session) {
    return { kind: 'REFUSED', message: 'برای بررسی پرونده دوباره وارد حساب خود شوید.' };
  }
  const result = await reviewInsuranceClaim(session, form);
  if (result.kind === 'UPDATED') redirect(result.href);
  return result;
}
