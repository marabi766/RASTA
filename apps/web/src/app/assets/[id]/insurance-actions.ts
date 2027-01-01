'use server';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { NEW_SALE_STATUS_FIELD, RENEWAL_STATUS_FIELD } from './insurance-form-fields';
import type { InProgressWriteState } from '@/lib/in-progress-write';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import {
  comparisonMessage,
  fetchReceiptPolicies,
  recoverReceiptPolicyVerification,
  refreshPolicyVerifications,
  type PolicyComparisonResult,
  type PolicyComparisonScope,
  type PolicyIssuanceStatus,
  type ReceiptPolicies,
  type ReceiptVerificationTarget,
  type VerificationTarget,
  confirmInsuranceSimulation,
  freshInsuranceComparison,
  freshInsuranceComparisonHref,
  recoverInsuranceNewSale,
  recoverInsuranceSaleChoice,
  recoverInsuranceRenewal,
  recoverReviewedInsuranceNewSale,
  recoverReviewedInsuranceRenewal,
  reviewInsuranceQuote,
  type InsuranceRecoveryResult,
  type RenewalReceiptMode,
  type SaleReceiptMode,
  type RenewalRecoveryMode,
  type InsuranceReviewResult,
  type InsuranceSimulationResult,
} from '@/server/asset-records';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { isUnresolvedState, keepUnconfirmed } from '@/server/unconfirmed-retry';

export type VerificationState =
  | { kind: 'REFUSED'; reason: SessionRefusal | 'CSRF' }
  | { kind: 'UNAVAILABLE' }
  | {
      kind: 'CHECKED';
      result: PolicyComparisonResult;
      scope?: PolicyComparisonScope;
      message: string;
      issuance?: PolicyIssuanceStatus;
    };

export async function submitPolicyVerification(
  assetId: string,
  policyId: string,
  token: string,
  form: FormData,
): Promise<VerificationState> {
  const result = await submitPolicyVerifications(assetId, [{ policyId, token }], form);
  if (result.kind !== 'RESULTS') return result;
  return (
    result.checks.find((check) => check.policyId === policyId)?.state ?? { kind: 'UNAVAILABLE' }
  );
}

export type VerificationResults =
  | Exclude<VerificationState, { kind: 'CHECKED' }>
  | { kind: 'RESULTS'; checks: { policyId: string; state: VerificationState }[] };

export async function submitPolicyVerifications(
  assetId: string,
  targets: readonly VerificationTarget[],
  form: FormData,
): Promise<VerificationResults> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (
    !(form instanceof FormData) ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok
  )
    return { kind: 'REFUSED', reason: 'CSRF' };
  if (Array.from(form.keys()).some((key) => key !== CSRF_FIELD)) return { kind: 'UNAVAILABLE' };
  const checks = await refreshPolicyVerifications(session, assetId, targets);
  if (!checks?.length) return { kind: 'UNAVAILABLE' };
  return {
    kind: 'RESULTS',
    checks: checks.map(({ policyId, verification, issuance }) => ({
      policyId,
      state: {
        kind: 'CHECKED',
        result: verification.result,
        ...(verification.scope ? { scope: verification.scope } : {}),
        message: comparisonMessage(verification),
        ...(issuance ? { issuance } : {}),
      },
    })),
  };
}

type ReceiptReadFailure =
  { kind: 'REFUSED'; reason: SessionRefusal | 'CSRF' } | { kind: 'UNAVAILABLE' };
export type InsuranceRecoveryState = InsuranceRecoveryResult | ReceiptReadFailure;
export type ReceiptPolicyMatch = ReceiptPolicies['policies'][number];
export type ReceiptPoliciesState = ReceiptPolicies | ReceiptReadFailure;
export type ReceiptVerificationState =
  | ReceiptReadFailure
  | { kind: 'READY'; refresh: NonNullable<ReceiptPolicyMatch['verificationRefresh']> };

export async function submitReceiptPolicies(
  assetId: string,
  renewalPolicyId: string | null,
  token: string,
  form: FormData,
): Promise<ReceiptPoliciesState> {
  return submitReceiptRead(form, (session) =>
    fetchReceiptPolicies(session, assetId, renewalPolicyId, token),
  );
}

export async function submitReceiptPolicyRecovery(
  assetId: string,
  renewalPolicyId: string | null,
  token: string,
  target: ReceiptVerificationTarget,
  form: FormData,
): Promise<ReceiptVerificationState> {
  return submitReceiptRead(form, async (session) => {
    const refresh = await recoverReceiptPolicyVerification(
      session,
      assetId,
      renewalPolicyId,
      token,
      target,
    );
    return refresh ? { kind: 'READY' as const, refresh } : undefined;
  });
}

export async function submitRenewalRecovery(
  assetId: string,
  renewalPolicyId: string,
  form: FormData,
  mode?: RenewalReceiptMode,
): Promise<InsuranceRecoveryState> {
  return submitReceiptRead(form, (session) =>
    mode === undefined
      ? recoverInsuranceRenewal(session, assetId, renewalPolicyId)
      : recoverInsuranceRenewal(session, assetId, renewalPolicyId, mode),
  );
}

export async function submitReviewedRenewalRecovery(
  assetId: string,
  renewalPolicyId: string,
  reference: string,
  form: FormData,
  mode: RenewalRecoveryMode = 'REVIEW',
): Promise<InsuranceRecoveryState> {
  return submitReceiptRead(form, (session) =>
    recoverReviewedInsuranceRenewal(session, assetId, renewalPolicyId, reference, mode),
  );
}

export async function submitNewSaleRecovery(
  assetId: string,
  recoveryKey: string,
  form: FormData,
  mode: SaleReceiptMode = 'PRICE_CHOICES',
  quoteDay?: string,
): Promise<InsuranceRecoveryState> {
  return submitReceiptRead(form, (session) =>
    recoverInsuranceNewSale(session, assetId, recoveryKey, mode, quoteDay),
  );
}

export async function submitNewSaleChoice(
  assetId: string,
  recoveryKey: string,
  choice: string,
  reference: string | null,
  form: FormData,
): Promise<InsuranceRecoveryState> {
  return submitReceiptRead(form, (session) =>
    recoverInsuranceSaleChoice(session, assetId, recoveryKey, choice, reference),
  );
}

export async function submitReviewedNewSaleRecovery(
  assetId: string,
  recoveryKey: string,
  reference: string,
  form: FormData,
  mode: 'REVIEW' | 'SAVED' | 'ATTEMPT' = 'REVIEW',
): Promise<InsuranceRecoveryState> {
  return submitReceiptRead(form, (session) =>
    recoverReviewedInsuranceNewSale(session, assetId, recoveryKey, reference, mode),
  );
}

async function submitReceiptRead<T>(
  form: FormData,
  read: (session: WebSession) => Promise<T | undefined>,
): Promise<T | ReceiptReadFailure> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (
    !(form instanceof FormData) ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok
  )
    return { kind: 'REFUSED', reason: 'CSRF' };
  if (Array.from(form.keys()).some((key) => key !== CSRF_FIELD)) return { kind: 'UNAVAILABLE' };
  return (await read(session)) ?? { kind: 'UNAVAILABLE' };
}

export type ComparisonState =
  | NonNullable<Awaited<ReturnType<typeof freshInsuranceComparison>>>
  | { kind: 'REFUSED'; reason: SessionRefusal | 'CSRF' }
  | { kind: 'UNAVAILABLE' };

export async function refreshInsuranceComparison(
  assetId: string,
  renewalPolicyId: string | null,
  recoveryKey: string,
  form: FormData,
  saleDraft?: string,
): Promise<ComparisonState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (
    !(form instanceof FormData) ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok
  )
    return { kind: 'REFUSED', reason: 'CSRF' };
  if (Array.from(form.keys()).some((key) => key !== CSRF_FIELD)) return { kind: 'UNAVAILABLE' };
  return (
    (await freshInsuranceComparison(session, assetId, renewalPolicyId, recoveryKey, saleDraft)) ?? {
      kind: 'UNAVAILABLE',
    }
  );
}

export type InsuranceReviewState =
  | { kind: 'IDLE' }
  | UnconfirmedWriteState
  | InProgressWriteState<unknown>
  | { kind: 'REFUSED'; reason: SessionRefusal | 'CSRF' }
  | (InsuranceSimulationResult & { comparisonHref?: string })
  | Extract<InsuranceReviewResult, { kind: 'REVIEWED' }>;

// Only direct-encryption compact JWE references can carry the original terms.
// Route signed confirmations and opaque legacy keys through receipt lookup only.
// The server still decrypts, validates and binds every reference before use.
const ENCRYPTED_SALE_REFERENCE = /^[\w-]+\.\.[\w-]+\.[\w-]+\.[\w-]+$/;

type SaleRead = 'COMPARE' | 'REVIEW_SALE';

export async function submitInsuranceReview(
  assetId: string,
  renewalPolicyId: string | null,
  previous: InsuranceReviewState,
  form: FormData,
  saleRead?: SaleRead,
): Promise<InsuranceReviewState> {
  // A malformed retry has no matching key. Keep the original outcome unresolved.
  const submitted = form instanceof FormData ? form : new FormData();
  return keepUnconfirmed(previous, submitted, () =>
    attemptReview(assetId, renewalPolicyId, previous, submitted, saleRead),
  );
}

async function attemptReview(
  assetId: string,
  renewalPolicyId: string | null,
  previous: InsuranceReviewState,
  form: FormData,
  saleRead?: SaleRead,
): Promise<InsuranceReviewState> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (form.getAll(CSRF_FIELD).length !== 1 || !verifyCsrf(session, form).ok) {
    return { kind: 'REFUSED', reason: 'CSRF' };
  }
  // A held submission key is never authority to repeat an insurance confirmation.
  if (isUnresolvedState(previous)) return { kind: 'UNAVAILABLE' };

  const selections = form.getAll(BASELINE_FIELD);
  const confirmations = form.getAll(SUBMISSION_FIELD);
  const saleChecks = form.getAll(NEW_SALE_STATUS_FIELD);
  const renewalChecks = form.getAll(RENEWAL_STATUS_FIELD);
  if (selections.length + confirmations.length + saleChecks.length + renewalChecks.length !== 1)
    return { kind: 'UNAVAILABLE' };
  // Recovery before dispatch can only read the signed sale baseline. Never
  // let a substituted confirmation or client-supplied terms enter this path.
  const hasOnlyField = (field: string): boolean =>
    Array.from(form.keys()).every((key) => key === CSRF_FIELD || key === field);
  const cleanSelection = selections.length === 1 && hasOnlyField(BASELINE_FIELD);
  if (
    saleRead !== undefined &&
    (renewalPolicyId !== null ||
      !(
        (saleRead === 'COMPARE' && saleChecks.length === 1) ||
        (saleRead === 'REVIEW_SALE' && cleanSelection)
      ))
  )
    return { kind: 'UNAVAILABLE' };
  let pendingSale = false;
  if (saleChecks.length || renewalChecks.length) {
    // A receipt lookup accepts one reference for this operation, never issuance inputs.
    const field = renewalPolicyId === null ? NEW_SALE_STATUS_FIELD : RENEWAL_STATUS_FIELD;
    const reference = form.get(field);
    if (typeof reference !== 'string' || !reference || !hasOnlyField(field))
      return { kind: 'UNAVAILABLE' };
    pendingSale = saleRead === 'COMPARE' && ENCRYPTED_SALE_REFERENCE.test(reference);
  }
  // Extra terms or adapter hints cannot opt a sale into replacement choices.
  // The signed confirmation remains the only authority for dispatch.
  const confirmationAction =
    renewalPolicyId !== null || hasOnlyField(SUBMISSION_FIELD) ? 'CONFIRM' : undefined;
  const result = selections.length
    ? await reviewInsuranceQuote(
        session,
        assetId,
        renewalPolicyId,
        selections[0],
        cleanSelection ? 'COMPARE' : undefined,
      )
    : await confirmInsuranceSimulation(
        session,
        assetId,
        renewalPolicyId,
        renewalChecks[0] ?? saleChecks[0] ?? confirmations[0],
        pendingSale
          ? 'PENDING_SALE_STATUS'
          : renewalChecks.length
            ? 'RENEWAL_STATUS'
            : saleChecks.length
              ? 'NEW_SALE_STATUS'
              : confirmationAction,
      );
  if (!result) return { kind: 'UNAVAILABLE' };
  if (result.kind !== 'CHANGED' && result.kind !== 'UNAVAILABLE') return result;

  return {
    ...result,
    comparisonHref: freshInsuranceComparisonHref(pageContext(session), assetId, renewalPolicyId),
  };
}
