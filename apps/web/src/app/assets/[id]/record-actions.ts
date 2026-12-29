'use server';

import { isDeepStrictEqual } from 'node:util';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import {
  RECORD_POLICY_FIELDS,
  type RecordInspectionField,
  type RecordInspectionFormValues,
} from '@/lib/asset-record-fields';
import {
  type ClaimField,
  type ClaimFormValues,
  type RecordPolicyField,
  type RecordPolicyFormValues,
  checkPolicyHistory,
  openAssetRecordBaseline,
  type PolicyHistoryCheck,
  parseClaimForm,
  parseRecordInspectionForm,
  parseRecordPolicyForm,
  recordInspection,
  recordInspectionFormValues,
  recordClaimFormValues,
  recordInsuranceClaim,
  recordInsurancePolicy,
  recordPolicyFormValues,
} from '@/server/asset-records';
import { verifyCsrf } from '@/server/csrf';
import { currentSession } from '@/server/current-session';
import { isBoundSubmissionId, SUBMISSION_FIELD } from '@/server/submission';

import type { RecordFormState } from './record-form-state';
import { runRecord } from './record-runner';

/**
 * Policy, inspection and claim forms run through `record-runner.ts`.
 *
 * None reads an asset id from the form: the asset is the page's own, bound to
 * the action by the form (`action.bind(null, assetId)`) and named by the signed
 * baseline the page minted for that form.
 */

type State<V, F extends string> = RecordFormState<V, F>;
type PolicyState = State<RecordPolicyFormValues, RecordPolicyField> &
  (PolicyHistoryCheck | { readonly history?: never });

// A draft check has no write command, even when the submitted fields are malformed.
export async function preflightPolicy(
  assetId: string,
  form: FormData,
): Promise<
  | PolicyHistoryCheck
  | { history: 'INVALID'; fieldErrors: Partial<Record<RecordPolicyField, string>> }
> {
  const session = await currentSession();
  const fields = [CSRF_FIELD, SUBMISSION_FIELD, BASELINE_FIELD, ...RECORD_POLICY_FIELDS];
  if (
    !session ||
    typeof assetId !== 'string' ||
    !(form instanceof FormData) ||
    form.has('policyIntent') ||
    fields.some((name) => form.getAll(name).length !== 1 || typeof form.get(name) !== 'string') ||
    !verifyCsrf(session, form).ok ||
    !isBoundSubmissionId(form.get(SUBMISSION_FIELD), session) ||
    openAssetRecordBaseline(session, form.get(BASELINE_FIELD), 'policy')?.assetId !== assetId
  ) {
    return { history: 'UNAVAILABLE' };
  }
  const parsed = parseRecordPolicyForm(recordPolicyFormValues(form));
  if (!parsed.ok) return { history: 'INVALID', fieldErrors: parsed.fieldErrors };
  return checkPolicyHistory(session, assetId, parsed.body);
}

async function refreshHistory(
  assetId: string,
  previous: Extract<PolicyState, { kind: 'UNCONFIRMED' }>,
  form: FormData,
): Promise<PolicyState> {
  const session = await currentSession();
  const { correlationId, submissionId, values } = previous;
  if (!session || !isBoundSubmissionId(submissionId, session) || !values) {
    return { kind: 'UNCONFIRMED', correlationId };
  }
  const held = { kind: 'UNCONFIRMED', correlationId, submissionId, values } as const;
  const unavailable = { ...held, history: 'UNAVAILABLE' } as const;
  if (
    form.getAll('policyIntent').length !== 1 ||
    form.get('policyIntent') !== 'refresh' ||
    !verifyCsrf(session, form).ok ||
    form.get(SUBMISSION_FIELD) !== submissionId ||
    openAssetRecordBaseline(session, form.get(BASELINE_FIELD), 'policy')?.assetId !== assetId
  )
    return unavailable;
  const posted = recordPolicyFormValues(form);
  if (!isDeepStrictEqual(posted, values)) return unavailable;
  const parsed = parseRecordPolicyForm(posted);
  if (!parsed.ok) return unavailable;
  return { ...held, ...(await checkPolicyHistory(session, assetId, parsed.body)) };
}

export async function submitRecordPolicy(
  assetId: string,
  previous: PolicyState,
  form: FormData,
): Promise<PolicyState> {
  // Only an explicit retry can write again, including before hydration.
  const intents = form.getAll('policyIntent');
  if (previous?.kind === 'UNCONFIRMED') {
    if (intents.length !== 1 || intents[0] !== 'retry') {
      return refreshHistory(assetId, previous, form);
    }
  } else if (intents.length) {
    return { kind: 'REFUSED', reason: 'SUBMISSION' };
  }
  return runRecord(
    {
      record: 'policy',
      notice: 'policyRecorded',
      valuesOf: recordPolicyFormValues,
      parse: parseRecordPolicyForm,
      send: recordInsurancePolicy,
    },
    assetId,
    previous,
    form,
  );
}

export async function submitRecordInspection(
  assetId: string,
  previous: State<RecordInspectionFormValues, RecordInspectionField>,
  form: FormData,
): Promise<State<RecordInspectionFormValues, RecordInspectionField>> {
  return runRecord(
    {
      record: 'inspection',
      notice: 'inspectionRecorded',
      valuesOf: recordInspectionFormValues,
      parse: parseRecordInspectionForm,
      send: recordInspection,
    },
    assetId,
    previous,
    form,
  );
}

export async function submitClaimRecord(
  assetId: string,
  claimAnchor: string | null,
  previous: State<ClaimFormValues, ClaimField>,
  form: FormData,
): Promise<State<ClaimFormValues, ClaimField>> {
  if (!(form instanceof FormData)) return { kind: 'REFUSED', reason: 'SUBMISSION' };
  return runRecord(
    {
      record: 'claim',
      claimAnchor,
      valuesOf: recordClaimFormValues,
      parse: (values) => parseClaimForm(values, claimAnchor),
      send: recordInsuranceClaim,
    },
    assetId,
    previous,
    form,
  );
}
