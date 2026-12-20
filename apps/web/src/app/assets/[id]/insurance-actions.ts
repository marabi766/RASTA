'use server';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { NEW_SALE_STATUS_FIELD, RENEWAL_STATUS_FIELD } from './insurance-form-fields';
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
  const saleChecks = form.getAll(NEW_SALE_STATUS_FIELD);
  const renewalChecks = form.getAll(RENEWAL_STATUS_FIELD);
  if (selections.length + confirmations.length + saleChecks.length + renewalChecks.length !== 1)
    return { kind: 'UNAVAILABLE' };
  const result = selections.length
    ? await reviewInsuranceQuote(session, assetId, renewalPolicyId, selections[0])
    : await confirmInsuranceSimulation(
        session,
        assetId,
        renewalPolicyId,
        renewalChecks[0] ?? saleChecks[0] ?? confirmations[0],
        renewalChecks.length ? 'RENEWAL_STATUS' : saleChecks.length ? 'NEW_SALE_STATUS' : 'CONFIRM',
      );
  if (!result) return { kind: 'UNAVAILABLE' };
  if (result.kind !== 'CHANGED' && result.kind !== 'UNAVAILABLE') return result;

  return {
    ...result,
    comparisonHref: freshInsuranceComparisonHref(pageContext(session), assetId, renewalPolicyId),
  };
}
