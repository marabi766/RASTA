import { createHmac } from 'node:crypto';
import { refuseAlteredEnvironment } from '@rasta/config';
import { organizationIdSchema, plainText } from '@rasta/contracts';
import { EncryptJWT, jwtDecrypt, type JWTPayload } from 'jose';
import { z } from 'zod';
import type { SessionRefusal } from '@/lib/session-refusal';
import { CSRF_FIELD, verifyCsrf } from './csrf';
import { webServerEnv } from './env';
import { tokenPerson } from './realm-roles';
import {
  readApproverInbox,
  recordApprovalReview,
  type ObservationResult,
} from './rfq-approver-inbox';
import { observationTransport } from './rfq-approver-transport';
import { rfqEnabled } from './rfq-capability';
import type { WebSession } from './session';
import { sessionAuthority } from './session-organization';
import { isBoundSubmissionId } from './submission';
import { writeThroughGateway } from './write';

// ADR-070 §6. No runtime binding until observation, decision, receipt and audit are registered.
export function decisionTransport(): typeof fetch | null {
  return null;
}

const LIST = '/v1/purchase-order-approvals';
const HEADER = { alg: 'dir', enc: 'A256GCM' };
const RECEIPT_STATUS = 200;
const MAX_REASON = 500;
const MAX_TOKEN = 2048;
const selection = z.strictObject({
  approvalId: z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  submissionId: z.string(),
});
const recorded = selection.extend({
  stepOrder: z.int().positive(),
  supplier: organizationIdSchema,
});
const fields = { [CSRF_FIELD]: z.string(), proof: z.string().max(MAX_TOKEN) };
const command = z.discriminatedUnion('decision', [
  z.strictObject({ ...fields, decision: z.literal('GRANT') }),
  z.strictObject({
    ...fields,
    decision: z.literal('REJECT'),
    reason: plainText()
      .min(1)
      .overwrite((s) => s.replace(/\r\n?/g, '\n').normalize('NFC'))
      .refine((s) => Array.from(s).length <= MAX_REASON),
  }),
]);

export type ReviewResult = ObservationResult | { kind: 'RECORDED'; proof: string };
export type DecisionResult =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'UNAVAILABLE' | 'UNKNOWN_OUTCOME' | 'INVALID' }
  | { kind: 'CONFIRMED'; decision: 'APPROVED' | 'REJECTED' };

// Match the inbox's session and signed authority. A review claim alone never authorizes a decision.
function scope(session: WebSession): { key: Buffer; memberships: readonly string[] } | null {
  const authority = sessionAuthority(session);
  const person = tokenPerson(session.accessToken);
  if (
    !rfqEnabled() ||
    !observationTransport() ||
    !authority?.organizationId ||
    !person?.platformUser ||
    !person.actorId ||
    authority.roles.some((role) => ['SUPPLIER', 'SYSTEM_ADMIN', 'AUDITOR'].includes(role))
  )
    return null;
  const key = createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        LIST,
        authority.organizationId,
        [...new Set(authority.roles)].sort(),
        person.actorId,
        session.subject,
        session.csrfToken,
      ]),
    )
    .digest();
  return { key, memberships: person.memberships };
}

async function open(token: string, key: Buffer): Promise<JWTPayload> {
  const { payload } = await jwtDecrypt(token, key, {
    keyManagementAlgorithms: [HEADER.alg],
    contentEncryptionAlgorithms: [HEADER.enc],
    requiredClaims: ['exp'],
  });
  return payload;
}

// Reuse the inbox's strict live detail, price arithmetic, conflict and full fingerprint checks.
async function currentStep(
  session: WebSession,
  key: Buffer,
  selected: z.infer<typeof selection>,
): Promise<{ currentStepOrder: number; terms: { supplierOrganizationId: string } } | undefined> {
  const refresh = await new EncryptJWT({ selection: selected })
    .setProtectedHeader(HEADER)
    .setExpirationTime(session.accessTokenExpiresAt)
    .encrypt(key);
  const result = await readApproverInbox(session, { kind: 'valid', params: { refresh } });
  return result.kind === 'OK' ? result.items[0] : undefined;
}

export async function reviewForDecision(
  session: WebSession,
  form: FormData,
  adapter: typeof fetch | null,
): Promise<ReviewResult> {
  const token = form instanceof FormData ? form.get('review') : null;
  const result = await recordApprovalReview(session, form);
  if (!adapter || result.kind !== 'RECORDED' || typeof token !== 'string') return result;
  try {
    const context = scope(session);
    if (!context) return result;
    const review = selection.parse((await open(token, context.key))['review']);
    const step = await currentStep(session, context.key, review);
    if (!step) return result;
    const proof = await new EncryptJWT({
      recorded: {
        ...review,
        stepOrder: step.currentStepOrder,
        supplier: step.terms.supplierOrganizationId,
      },
    })
      .setProtectedHeader(HEADER)
      .setExpirationTime(session.accessTokenExpiresAt)
      .encrypt(context.key);
    return { kind: 'RECORDED', proof };
  } catch {
    return result;
  }
}

export async function decideApproval(
  session: WebSession,
  form: FormData,
  mode: 'DECIDE' | 'RECEIPT',
  adapter: typeof fetch | null,
): Promise<DecisionResult> {
  const unavailable = { kind: 'UNAVAILABLE' } as const;
  const unknown = { kind: 'UNKNOWN_OUTCOME' } as const;
  if (!adapter || !(form instanceof FormData) || !verifyCsrf(session, form).ok) return unavailable;
  const input = command.safeParse(Object.fromEntries(form));
  if (!input.success || [...form.keys()].length !== Object.keys(input.data).length)
    return { kind: 'INVALID' };
  const context = scope(session);
  if (!context) return unavailable;
  const recovery = mode === 'RECEIPT';
  let dispatched = false;
  try {
    const { supplier, stepOrder, ...review } = recorded.parse(
      (await open(input.data.proof, context.key))['recorded'],
    );
    if (
      !isBoundSubmissionId(review.submissionId, session) ||
      context.memberships.includes(supplier)
    )
      return unavailable;
    // A completed decision can advance or close the round. Recovery must never target its successor.
    if (!recovery && !(await currentStep(session, context.key, review))) return unavailable;
    const expected = input.data.decision === 'GRANT' ? 'APPROVED' : 'REJECTED';
    let exactStatus = false;
    const result = await writeThroughGateway(session, {
      path: LIST + '/' + review.approvalId + (recovery ? '/decision/receipt' : '/decision'),
      submissionId: review.submissionId,
      body:
        input.data.decision === 'GRANT'
          ? { decision: 'GRANT' }
          : { decision: 'REJECT', reason: input.data.reason },
      schema: z.strictObject({
        approvalId: z.literal(review.approvalId),
        stepOrder: z.literal(stepOrder),
        decision: z.literal(expected),
      }),
      mapping: { paths: {} },
      fetchImpl: async (url, init) => {
        refuseAlteredEnvironment(adapter);
        dispatched = true;
        const response = await adapter(url, init);
        exactStatus = response.status === RECEIPT_STATUS;
        return response;
      },
    });
    if (result.kind === 'CREATED' && exactStatus) return { kind: 'CONFIRMED', decision: expected };
    return recovery ||
      result.kind === 'CREATED' ||
      result.kind === 'UNKNOWN_OUTCOME' ||
      result.kind === 'IN_PROGRESS'
      ? unknown
      : unavailable;
  } catch {
    return dispatched ? unknown : unavailable;
  }
}
