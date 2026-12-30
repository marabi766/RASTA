'use server';

import { claimActionFields } from './claim-action-fields';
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
  attachFiledClaim,
  checkPolicyHistory,
  openAssetRecordBaseline,
  openClaimBaseline,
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
import { redirectToClaim, runRecord } from './record-runner';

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

type PendingAttachment = {
  readonly kind: 'ATTACHMENT_PENDING';
  readonly submissionId: string;
  readonly baseline: string;
  readonly receipt: string;
  readonly correlationId: string;
};
type AttachmentState = PendingAttachment | { readonly kind: 'ATTACHMENT_BLOCKED' };
type ClaimState = State<ClaimFormValues, ClaimField> | AttachmentState;

// Action state comes from the browser. Require the original signed baseline,
// a signed filing receipt and an exact attachment-only form even on retries.
async function retryFiledAttachment(
  assetId: string,
  claimAnchor: string | null,
  previous: PendingAttachment,
  form: FormData,
): Promise<AttachmentState> {
  const session = await currentSession();
  const fields = [CSRF_FIELD, SUBMISSION_FIELD, BASELINE_FIELD, 'attachmentReceipt', 'claimIntent'];
  const submissionId = form.get(SUBMISSION_FIELD);
  const baseline = form.get(BASELINE_FIELD);
  const receipt = form.get('attachmentReceipt');
  if (
    !session ||
    claimAnchor !== null ||
    !verifyCsrf(session, form).ok ||
    !isBoundSubmissionId(submissionId, session) ||
    typeof baseline !== 'string' ||
    openClaimBaseline(session, baseline, submissionId, null)?.assetId !== assetId ||
    typeof receipt !== 'string' ||
    submissionId !== previous.submissionId ||
    baseline !== previous.baseline ||
    receipt !== previous.receipt ||
    form.get('claimIntent') !== 'attach' ||
    Array.from(form.keys()).some((name) => !fields.includes(name)) ||
    fields.some((name) => form.getAll(name).length !== 1 || typeof form.get(name) !== 'string')
  )
    return { kind: 'ATTACHMENT_BLOCKED' };

  const result = await attachFiledClaim(session, assetId, submissionId, receipt);
  if (!result || result.kind === 'FORBIDDEN') return { kind: 'ATTACHMENT_BLOCKED' };
  if (result.kind === 'CREATED') {
    redirectToClaim(session, assetId, null, submissionId, result.data.id);
  }
  return {
    kind: 'ATTACHMENT_PENDING',
    baseline,
    submissionId,
    receipt,
    correlationId: result.correlationId,
  };
}

export async function submitClaimRecord(
  assetId: string,
  claimAnchor: string | null,
  previous: ClaimState,
  posted: FormData,
): Promise<ClaimState> {
  if (previous?.kind === 'ATTACHMENT_PENDING' && posted instanceof FormData) {
    return retryFiledAttachment(assetId, claimAnchor, previous, claimActionFields(posted));
  }
  if (previous?.kind === 'ATTACHMENT_PENDING' || previous?.kind === 'ATTACHMENT_BLOCKED') {
    return { kind: 'ATTACHMENT_BLOCKED' };
  }
  if (!(posted instanceof FormData)) return { kind: 'REFUSED', reason: 'SUBMISSION' };
  const form = claimActionFields(posted);
  // An exact filing replay can settle an earlier unknown outcome. Once it
  // does, only the attachment can be outstanding, even if its own reply is lost.
  let continuation: AttachmentState | undefined;
  const state = await runRecord(
    {
      record: 'claim',
      claimAnchor,
      valuesOf: recordClaimFormValues,
      parse: (values) => parseClaimForm(values, claimAnchor),
      send: async (session, id, command, submissionId) => {
        const filed = await recordInsuranceClaim(session, id, command, submissionId);
        if (filed.kind !== 'CREATED' || !filed.data.attachmentReceipt) return filed;
        const receipt = filed.data.attachmentReceipt;
        const attached = await attachFiledClaim(session, id, submissionId, receipt);
        if (attached?.kind !== 'CREATED') {
          const baseline = form.get(BASELINE_FIELD);
          continuation =
            attached && attached.kind !== 'FORBIDDEN' && typeof baseline === 'string'
              ? {
                  kind: 'ATTACHMENT_PENDING',
                  baseline,
                  submissionId,
                  receipt,
                  correlationId: attached.correlationId,
                }
              : { kind: 'ATTACHMENT_BLOCKED' };
        }
        return attached ?? { kind: 'FORBIDDEN', correlationId: filed.correlationId };
      },
    },
    assetId,
    previous,
    form,
  );
  return continuation ?? state;
}
