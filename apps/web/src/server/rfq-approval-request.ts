import { createHash } from 'node:crypto';
import { refuseAlteredEnvironment } from '@rasta/config';
import { plainText, quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { z } from 'zod';
import { CSRF_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import { verifyCsrf } from './csrf';
import { pageContext } from './page-context';
import { tokenPerson } from './realm-roles';
import { previewRfqApproval, type ApprovalPreviewState } from './rfq-approval-preview';
import { canIssueRfq } from './rfq-capability';
import { rfqIdSchema } from './rfq-links';
import { canRequestReview } from './rfqs';
import { actingOrganizationId } from './session-organization';
import type { WebSession } from './session';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

type Preview = Extract<ApprovalPreviewState, { kind: 'PREVIEW' }>;
export type ApprovalReview =
  | Exclude<ApprovalPreviewState, Preview>
  | { kind: 'PREVIEW'; data: Preview['data']; confirmation?: string };
export type ApprovalRequestState =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'UNAVAILABLE' }
  | { kind: 'SELECTION_EXISTS' }
  | { kind: 'UNKNOWN_OUTCOME' }
  | { kind: 'PENDING'; approvalId: string };

export type ApprovalReceiptState =
  | Exclude<ApprovalRequestState, { kind: 'PENDING' | 'SELECTION_EXISTS' }>
  | { kind: 'SUBMITTED'; approvalId: string };

const CONFIRMATION_SECONDS = 5 * 60;
const ACCEPTED = 202;
const binding = z.strictObject({
  submissionId: z.string(),
  group: z.string(),
  terms: z.string(),
  quotationId: quotationSubmittedPayloadSchema.shape.quotationId,
  expectedRevision: z.int().positive(),
});
const confirmedSelection = z.strictObject({
  [CSRF_FIELD]: z.string(),
  context: z.string(),
  rfqId: rfqIdSchema,
  version: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.int().positive()),
  quotationTag: z.string(),
  justification: plainText(),
  confirmed: z.literal('yes'),
  confirmation: z.string(),
});
const receipt = z.strictObject({
  approvalId: z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
});
const unavailable = { kind: 'UNAVAILABLE' } as const;

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

// Bind the exact input and actor without serializing the reason into a readable token.
// The shared signer also binds organization, subject, CSRF session and expiry.
function purpose(session: WebSession, form: FormData): string {
  return (
    'rfq-approval-request/' +
    digest([
      tokenPerson(session.accessToken)?.actorId,
      form.get('context'),
      form.get('rfqId'),
      form.get('version'),
      form.get('quotationTag'),
      form.get('justification'),
    ])
  );
}

export async function reviewRfqApproval(
  session: WebSession,
  form: FormData,
  transport: typeof fetch | null,
): Promise<ApprovalReview> {
  const review = await previewRfqApproval(session, form, 'REVIEW');
  if (review.kind !== 'PREVIEW') return review;
  const { kind, data, group } = review;
  if (!transport) return { kind, data };
  const confirmation = signPayload(
    session,
    purpose(session, form),
    {
      submissionId: mintSubmissionId(session),
      group,
      terms: digest(data),
      quotationId: data.quotationId,
      expectedRevision: data.revision,
    },
    CONFIRMATION_SECONDS,
  );
  return { kind, data, confirmation };
}

// Only a previously validated, signed selection may supply a receipt lookup.
// The original RFQ and its approval policy may have moved on after the submission.
function frozenSelection(session: WebSession, form: FormData) {
  if (!(form instanceof FormData) || !verifyCsrf(session, form).ok || !canIssueRfq(session))
    return null;
  const organizationId = actingOrganizationId(session);
  if (
    !organizationId ||
    !tokenPerson(session.accessToken)?.platformUser ||
    !canRequestReview(session, { organizationId })
  )
    return null;
  const fields = Object.fromEntries(form);
  if (Object.keys(fields).length !== Array.from(form.keys()).length) return null;
  const parsed = confirmedSelection.safeParse(fields);
  if (!parsed.success || parsed.data.context !== pageContext(session)) return null;
  const { confirmation, rfqId, version, justification: reason } = parsed.data;
  const scope = purpose(session, form);
  const proof = verifyPayload(session, scope, confirmation, binding);
  if (!proof || !isBoundSubmissionId(proof.submissionId, session)) return null;

  // Match the validated preview's canonical optional reason.
  const text = reason.replace(/\r\n?/g, '\n').normalize('NFC');
  const justification = /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{C}\p{M}]/u.test(text)
    ? text
    : '';

  return {
    scope,
    confirmation,
    proof,
    rfqId,
    body: {
      expectedVersion: version,
      expectedRevision: proof.expectedRevision,
      quotationId: proof.quotationId,
      ...(justification ? { justification } : {}),
    },
  };
}

export async function lookupRfqApprovalReceipt(
  session: WebSession,
  form: FormData,
  transport: typeof fetch | null,
): Promise<ApprovalReceiptState> {
  if (!transport) return unavailable;
  const selection = frozenSelection(session, form);
  if (!selection) return unavailable;
  const { rfqId, proof, body } = selection;
  const result = await writeThroughGateway(session, {
    path: `/v1/rfqs/${encodeURIComponent(rfqId)}/purchase-order/receipt`,
    submissionId: proof.submissionId,
    body,
    mapping: { paths: {} },
    schema: receipt,
    fetchImpl: transport,
  });
  // Absence never proves that the original command failed. A receipt says
  // nothing about the current approval status or purchase order issuance.
  return result.kind === 'CREATED'
    ? { kind: 'SUBMITTED', approvalId: result.data.approvalId }
    : { kind: 'UNKNOWN_OUTCOME' };
}

export async function requestRfqApproval(
  session: WebSession,
  form: FormData,
  transport: typeof fetch | null,
): Promise<ApprovalRequestState> {
  if (!transport) return unavailable;
  const selection = frozenSelection(session, form);
  if (!selection) return unavailable;
  const { scope, confirmation, proof, rfqId, body } = selection;
  const input = new FormData();
  for (const [name, value] of form) {
    if (name !== 'confirmation' && name !== 'confirmed') input.append(name, value);
  }

  // Repeat CSRF, capability, buyer scope, audited bid reads and policy preview.
  const current = await previewRfqApproval(session, input, { expectedGroup: proof.group });
  if (current.kind === 'SELECTION_EXISTS') return current;
  if (
    current.kind !== 'PREVIEW' ||
    current.data.quotationId !== body.quotationId ||
    current.data.revision !== body.expectedRevision ||
    digest(current.data) !== proof.terms ||
    !verifyPayload(session, scope, confirmation, binding)
  )
    return unavailable;

  // The shared writer validates the body but treats every 2xx as CREATED.
  let accepted = false;
  const result = await writeThroughGateway(session, {
    path: `/v1/rfqs/${encodeURIComponent(rfqId)}/purchase-order`,
    submissionId: proof.submissionId,
    body,
    mapping: { paths: {} },
    schema: receipt,
    fetchImpl: async (url, init) => {
      refuseAlteredEnvironment(transport);
      const response = await transport(url, init);
      accepted = response.status === ACCEPTED;
      return response;
    },
  });
  if (accepted && result.kind === 'CREATED')
    return { kind: 'PENDING', approvalId: result.data.approvalId };
  if (
    result.kind === 'CREATED' ||
    result.kind === 'UNKNOWN_OUTCOME' ||
    result.kind === 'IN_PROGRESS'
  )
    return { kind: 'UNKNOWN_OUTCOME' };
  return unavailable;
}
