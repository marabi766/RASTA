'use server';

import { isDeepStrictEqual } from 'node:util';
import { BASELINE_FIELD } from '@/lib/form-fields';
import type {
  RecordInspectionField,
  RecordInspectionFormValues,
  RecordPolicyField,
  RecordPolicyFormValues,
} from '@/lib/asset-record-fields';
import {
  checkPolicyHistory,
  openAssetRecordBaseline,
  type PolicyHistoryCheck,
  parseRecordInspectionForm,
  parseRecordPolicyForm,
  recordInspection,
  recordInspectionFormValues,
  recordInsurancePolicy,
  recordPolicyFormValues,
} from '@/server/asset-records';
import { verifyCsrf } from '@/server/csrf';
import { currentSession } from '@/server/current-session';
import { isBoundSubmissionId, SUBMISSION_FIELD } from '@/server/submission';

import type { RecordFormState } from './record-form-state';
import { runRecord } from './record-runner';

/**
 * The two records a machine's page takes: an insurance policy and a technical
 * inspection. They run through `record-runner.ts`.
 *
 * Neither reads an asset id from the form: the asset is the page's own, bound to
 * the action by the form (`action.bind(null, assetId)`) and named by the signed
 * baseline the page minted for that form.
 */

type State<V, F extends string> = RecordFormState<V, F>;
type PolicyState = State<RecordPolicyFormValues, RecordPolicyField> &
  (PolicyHistoryCheck | { readonly history?: never });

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
