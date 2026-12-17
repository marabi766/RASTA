'use server';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import { reviewInsuranceQuote, type InsuranceReviewResult } from '@/server/asset-records';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';

export type InsuranceReviewState =
  { kind: 'IDLE' } | { kind: 'REFUSED'; reason: SessionRefusal | 'CSRF' } | InsuranceReviewResult;

export async function submitInsuranceReview(
  assetId: string,
  renewalPolicyId: string | null,
  _previous: InsuranceReviewState,
  form: FormData,
): Promise<InsuranceReviewState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (
    !(form instanceof FormData) ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok
  ) {
    return { kind: 'REFUSED', reason: 'CSRF' };
  }

  const selections = form.getAll(BASELINE_FIELD);
  if (selections.length !== 1) return { kind: 'UNAVAILABLE' };
  return reviewInsuranceQuote(session, assetId, renewalPolicyId, selections[0]);
}
