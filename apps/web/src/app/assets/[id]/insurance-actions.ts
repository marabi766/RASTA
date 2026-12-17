'use server';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import {
  confirmInsuranceSimulation,
  freshInsuranceComparisonHref,
  reviewInsuranceQuote,
  type InsuranceReviewResult,
  type InsuranceSimulationResult,
} from '@/server/asset-records';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageContext } from '@/server/page-context';

export type InsuranceReviewState =
  | { kind: 'IDLE' }
  | { kind: 'REFUSED'; reason: SessionRefusal | 'CSRF' }
  | (InsuranceSimulationResult & { comparisonHref?: string })
  | Extract<InsuranceReviewResult, { kind: 'REVIEWED' }>;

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
  const confirmations = form.getAll(SUBMISSION_FIELD);
  if (selections.length + confirmations.length !== 1) return { kind: 'UNAVAILABLE' };
  if (confirmations.length && renewalPolicyId !== null) return { kind: 'UNAVAILABLE' };
  const result = confirmations.length
    ? await confirmInsuranceSimulation(session, assetId, confirmations[0])
    : await reviewInsuranceQuote(session, assetId, renewalPolicyId, selections[0]);
  if (!result) return { kind: 'UNAVAILABLE' };
  if (result.kind !== 'CHANGED' && result.kind !== 'UNAVAILABLE') return result;

  return {
    ...result,
    comparisonHref: freshInsuranceComparisonHref(pageContext(session), assetId, renewalPolicyId),
  };
}
