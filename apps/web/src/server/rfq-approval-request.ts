import { createHash } from 'node:crypto';
import { refuseAlteredEnvironment } from '@rasta/config';
import { plainText } from '@rasta/contracts';
import { z } from 'zod';
import type { SessionRefusal } from '@/lib/session-refusal';
import { tokenPerson } from './realm-roles';
import { previewRfqApproval, type ApprovalPreviewState } from './rfq-approval-preview';
import type { WebSession } from './session';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

type Preview = Extract<ApprovalPreviewState, { kind: 'PREVIEW' }>;
export type ApprovalReview =
  Exclude<ApprovalPreviewState, Preview> | (Preview & { confirmation?: string });
export type ApprovalRequestState =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'UNAVAILABLE' }
  | { kind: 'UNKNOWN_OUTCOME' }
  | { kind: 'PENDING'; approvalId: string };

const CONFIRMATION_SECONDS = 5 * 60;
const ACCEPTED = 202;
const binding = z.strictObject({ submissionId: z.string(), terms: z.string() });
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
  const review = await previewRfqApproval(session, form);
  if (!transport || review.kind !== 'PREVIEW') return review;
  const confirmation = signPayload(
    session,
    purpose(session, form),
    {
      submissionId: mintSubmissionId(session),
      terms: digest(review.data),
    },
    CONFIRMATION_SECONDS,
  );
  return { ...review, confirmation };
}

export async function requestRfqApproval(
  session: WebSession,
  form: FormData,
  transport: typeof fetch | null,
): Promise<ApprovalRequestState> {
  if (
    !transport ||
    !(form instanceof FormData) ||
    form.getAll('confirmed').length !== 1 ||
    form.get('confirmed') !== 'yes' ||
    form.getAll('confirmation').length !== 1
  )
    return unavailable;

  const input = new FormData();
  for (const [name, value] of form) {
    if (name !== 'confirmation' && name !== 'confirmed') input.append(name, value);
  }
  const token = form.get('confirmation');
  const scope = purpose(session, input);
  const proof = verifyPayload(session, scope, token, binding);
  if (!proof || !isBoundSubmissionId(proof.submissionId, session)) return unavailable;

  // Repeat CSRF, capability, buyer scope, audited bid reads and policy preview.
  // ADR-070 §6 accepts expectedVersion but no client-supplied quotation revision.
  const current = await previewRfqApproval(session, input);
  if (
    current.kind !== 'PREVIEW' ||
    digest(current.data) !== proof.terms ||
    !verifyPayload(session, scope, token, binding)
  )
    return unavailable;
  const { rfqId, rfqVersion, quotationId } = current.data;
  // Match the validated preview's canonical optional reason.
  const text = plainText()
    .parse(input.get('justification'))
    .replace(/\r\n?/g, '\n')
    .normalize('NFC');
  const justification = /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{C}\p{M}]/u.test(text)
    ? text
    : '';

  // The shared writer validates the body but treats every 2xx as CREATED.
  let accepted = false;
  const result = await writeThroughGateway(session, {
    path: `/v1/rfqs/${encodeURIComponent(rfqId)}/purchase-order`,
    submissionId: proof.submissionId,
    body: { expectedVersion: rfqVersion, quotationId, ...(justification ? { justification } : {}) },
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
