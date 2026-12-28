import { createHash, createHmac } from 'node:crypto';
import { isoDateTime } from '@rasta/contracts';
import { z } from 'zod';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { verifyCsrf } from './csrf';
import { demandReplayWindowSeconds } from './demand-replay';
import { webServerEnv } from './env';
import { utcInstant } from './instant';
import { compareRfqInstants } from './rfq-instant';
import { rfqIdSchema } from './rfq-links';
import {
  canRequestEvaluation,
  canRequestReview,
  fetchRfq,
  rfqLifecycleSchema,
  type RfqDetail,
} from './rfqs';
import { open, seal, type WebSession } from './session';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

const PURPOSE = 'rfq-opening';
const RELOAD = { kind: 'RELOAD' } as const;
const version = z.number().int().positive().max(2147483647);
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
const proposalSchema = z.strictObject({
  rfqId: rfqIdSchema,
  version,
  proposedBy: z.string().min(1).max(64),
  proposedAt: z.string().check(isoDateTime()),
  salt: z.uuid(),
  issuerHash: fingerprint,
  subjectHash: fingerprint,
  digest: z.string().regex(/^hmac-v1:[a-z0-9][a-z0-9-]{0,31}:[0-9a-f]{64}:[0-9a-f]{64}$/),
});
const handoff = z.strictObject({ subject: z.string().min(1), proposal: proposalSchema });
const MAX_HANDOFF_LENGTH = 4096;
const code = z
  .string()
  .trim()
  .max(MAX_HANDOFF_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/)
  .refine(
    (value) =>
      value.length <= MAX_HANDOFF_LENGTH &&
      Buffer.from(value, 'base64url').toString('base64url') === value,
  );
const baselineSchema = z.object({
  organizationId: z.string().min(1),
  id: rfqIdSchema,
  closedAt: utcInstant,
  expectedVersion: version,
  intent: z.enum(['PROPOSE', 'CONFIRM']),
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});
type Baseline = z.infer<typeof baselineSchema>;

export interface OpeningFields {
  csrfToken: string;
  propose: string;
  confirm: string;
}

export function mintOpening(
  session: WebSession,
  rfq: RfqDetail,
  now = Date.now(),
): OpeningFields | null {
  if (
    !canRequestReview(session, rfq) ||
    rfq.status !== 'CLOSED' ||
    !rfqIdSchema.safeParse(rfq.id).success ||
    !rfqLifecycleSchema.safeParse(rfq).success
  )
    return null;

  const ttl = demandReplayWindowSeconds();
  const issue = (intent: Baseline['intent']): string =>
    signPayload(
      session,
      PURPOSE,
      {
        organizationId: rfq.organizationId,
        id: rfq.id,
        expectedVersion: rfq.version,
        closedAt: rfq.closedAt,
        intent,
        submissionId: mintSubmissionId(session),
        issuedAt: now,
        deadline: now + ttl * 1000,
      },
      ttl,
      now,
    );
  return { csrfToken: session.csrfToken, propose: issue('PROPOSE'), confirm: issue('CONFIRM') };
}

// Only this opaque code crosses sessions. Procurement still verifies the signed
// snapshot, audit evidence, both live memberships and distinct identities.
function handoffKey({ organizationId, id, expectedVersion, closedAt }: Baseline): string {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify(['rfq-opening-handoff/v1', organizationId, id, expectedVersion, closedAt]),
    )
    .digest('base64url');
}

export type OpeningResult =
  | { kind: 'PROPOSED'; code: string }
  | { kind: 'OPENED'; id: string }
  | { kind: 'UNCONFIRMED'; correlationId: string }
  | typeof RELOAD;

// Match the exact signed intent and, for confirmation retries, the encrypted
// handoff. This identifies the request only. The signed intent holds the key.
export function openingRequestFingerprint(form: FormData): string {
  const request = JSON.stringify([form.getAll(BASELINE_FIELD), form.getAll('handoff')]);
  return createHash('sha256').update(request).digest('hex');
}

function openingReference(
  session: WebSession,
  form: FormData,
): { stamp: Baseline; replayDeadline: number } | null {
  if (
    !(form instanceof FormData) ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(BASELINE_FIELD).length !== 1
  )
    return null;

  const now = Date.now();
  const stamp = verifyPayload(session, PURPOSE, form.get(BASELINE_FIELD), baselineSchema, now);
  if (
    !stamp ||
    !canRequestReview(session, stamp) ||
    !isBoundSubmissionId(stamp.submissionId, session)
  )
    return null;
  const replayDeadline = Math.min(
    stamp.deadline,
    stamp.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  return now < replayDeadline ? { stamp, replayDeadline } : null;
}

export type OpeningStatus = { kind: 'CLOSED' | 'UNAVAILABLE' } | { kind: 'OPENED'; id: string };

// Only report the observed transition. Another pair may have opened this RFQ.
// The audited quotation and evaluation reads require a separate buyer action.
export async function readOpeningStatus(
  session: WebSession,
  form: FormData,
  heldProposalId?: string,
): Promise<OpeningStatus> {
  const unavailable = { kind: 'UNAVAILABLE' } as const;
  const ref = openingReference(session, form);
  const intent = heldProposalId === undefined ? 'CONFIRM' : 'PROPOSE';
  if (!ref || ref.stamp.intent !== intent || form.has('handoff')) return unavailable;
  // Only proposals can be matched without resending the confidential handoff.
  if (heldProposalId !== undefined && heldProposalId !== openingRequestFingerprint(form))
    return unavailable;

  const { id, expectedVersion, closedAt, organizationId } = ref.stamp;
  const result = await fetchRfq(session, id, 'BUYER');
  if (
    result.kind !== 'OK' ||
    result.data.organizationId !== organizationId ||
    result.data.closedAt !== closedAt ||
    !canRequestReview(session, result.data)
  )
    return unavailable;

  if (result.data.status === 'CLOSED' && result.data.version === expectedVersion)
    return { kind: 'CLOSED' };
  if (result.data.version === expectedVersion + 1 && canRequestEvaluation(session, result.data))
    return { kind: 'OPENED', id };
  return unavailable;
}

export async function openQuotations(session: WebSession, form: FormData): Promise<OpeningResult> {
  const ref = openingReference(session, form);
  if (!ref) return RELOAD;
  const { stamp, replayDeadline } = ref;

  const { id, expectedVersion, submissionId, intent } = stamp;
  const proposal = proposalSchema.refine(
    (value) =>
      value.rfqId === id &&
      value.version === expectedVersion &&
      compareRfqInstants(value.proposedAt, stamp.closedAt) >= 0,
  );
  const codes = form.getAll('handoff');
  const body: { expectedVersion: number; proposal?: z.infer<typeof proposalSchema> } = {
    expectedVersion,
  };
  if (intent === 'CONFIRM') {
    const input = code.safeParse(codes[0]);
    if (codes.length !== 1 || !input.success) return RELOAD;
    const received = open(input.data, handoffKey(stamp), handoff);
    if (
      !received ||
      received.subject === session.subject ||
      !proposal.safeParse(received.proposal).success
    )
      return RELOAD;
    body.proposal = received.proposal;
  } else if (codes.length !== 0) return RELOAD;

  const opened = z.strictObject({
    rfqId: z.literal(id),
    status: z.literal('EVALUATING'),
    version: z.literal(expectedVersion + 1),
  });
  const result = await writeThroughGateway(session, {
    path: `/v1/rfqs/${encodeURIComponent(id)}/open-quotations`,
    body,
    submissionId,
    replayDeadline,
    schema: intent === 'PROPOSE' ? proposal : opened,
    mapping: { paths: {}, fallback: 'وضعیت استعلام را دوباره بررسی کنید.' },
  });
  switch (result.kind) {
    case 'CREATED':
      return 'status' in result.data
        ? { kind: 'OPENED', id }
        : {
            kind: 'PROPOSED',
            code: seal({ subject: session.subject, proposal: result.data }, handoffKey(stamp)),
          };
    case 'UNKNOWN_OUTCOME':
    case 'IN_PROGRESS':
      return { kind: 'UNCONFIRMED', correlationId: result.correlationId };
    default:
      return RELOAD;
  }
}
