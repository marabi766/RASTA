import {
  DEFAULT_RFQ_CANCELLATION_CODES,
  RESERVED_RFQ_CANCELLATION_CODES,
  RFQ_CANCELLATION_CODE_PATTERN,
} from '@rasta/contracts';
import { z } from 'zod';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';

import { verifyCsrf } from './csrf';
import { demandReplayWindowSeconds } from './demand-replay';
import { utcInstant } from './instant';
import { canIssueRfq } from './rfq-capability';
import { rfqIdSchema } from './rfq-links';
import { fetchRfq, rfqLifecycleSchema, type RfqDetail } from './rfqs';
import type { WebSession } from './session';
import { actingOrganizationId } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

const PURPOSE = 'rfq-cancel';
const RELOAD = 'صفحه را تازه کنید و وضعیت استعلام را بررسی کنید.';
const cancellable = z.enum(['PUBLISHED', 'CLOSED', 'EVALUATING', 'EVALUATED']);
const command = z.object({
  id: rfqIdSchema,
  expectedVersion: z.number().int().positive().lt(Number.MAX_SAFE_INTEGER),
  reasonCode: z
    .string()
    .regex(RFQ_CANCELLATION_CODE_PATTERN)
    .refine((code) => !RESERVED_RFQ_CANCELLATION_CODES.some((reserved) => reserved === code)),
  closedAt: utcInstant.nullable(),
  rfqIssuedAt: utcInstant,
  quotationClosingAt: utcInstant,
});
const baselineSchema = command.extend({
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});

type CancelTarget = Pick<
  RfqDetail,
  | 'id'
  | 'organizationId'
  | 'status'
  | 'issuedAt'
  | 'quotationClosingAt'
  | 'closedAt'
  | 'cancelledAt'
  | 'version'
>;

export interface RfqCancelFields {
  readonly csrfToken: string;
  readonly baseline: string;
}

export interface RfqCancelOptions {
  readonly csrfToken: string;
  readonly reasons: readonly { code: string; baseline: string }[];
}

const reasonList = z
  .array(command.shape.reasonCode)
  .min(1)
  .refine((codes) => new Set(codes).size === codes.length);

// Mirror the service's closed list. An invalid override disables cancellation.
function cancellationCodes(): readonly string[] {
  const raw =
    process.env.WEB_PROCUREMENT_RFQ_CANCELLATION_CODES ??
    process.env.PROCUREMENT_RFQ_CANCELLATION_CODES;
  if (raw === undefined) return DEFAULT_RFQ_CANCELLATION_CODES;
  return reasonList.safeParse(raw.split(',').map((code) => code.trim())).data ?? [];
}

export function mintRfqCancelOptions(session: WebSession, rfq: RfqDetail): RfqCancelOptions | null {
  const reasons = cancellationCodes().flatMap((code) => {
    const fields = mintRfqCancel(session, rfq, code);
    return fields ? [{ code, baseline: fields.baseline }] : [];
  });
  return reasons.length ? { csrfToken: session.csrfToken, reasons } : null;
}

export type RfqCancelState =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'RELOAD'; message: string }
  | { kind: 'UNCONFIRMED'; correlationId: string };

function issuerOrganization(session: WebSession): string | null {
  return canIssueRfq(session) ? actingOrganizationId(session) : null;
}

// Mint from a versioned buyer read. Procurement enforces its configured reason list
// and checks expectedVersion against the current row under lock (ADR-070 §3).
export function mintRfqCancel(
  session: WebSession,
  rfq: CancelTarget,
  reasonCode: string,
  now = Date.now(),
): RfqCancelFields | null {
  const organizationId = issuerOrganization(session);
  if (
    !organizationId ||
    organizationId !== rfq.organizationId ||
    !cancellable.safeParse(rfq.status).success ||
    !rfqLifecycleSchema.safeParse(rfq).success
  )
    return null;

  const input = command.safeParse({
    id: rfq.id,
    expectedVersion: rfq.version,
    reasonCode,
    closedAt: rfq.closedAt,
    rfqIssuedAt: rfq.issuedAt,
    quotationClosingAt: rfq.quotationClosingAt,
  });
  if (!input.success) return null;

  const ttl = demandReplayWindowSeconds();
  const baseline = signPayload(
    session,
    PURPOSE,
    {
      ...input.data,
      submissionId: mintSubmissionId(session),
      issuedAt: now,
      deadline: now + ttl * 1000,
    },
    ttl,
    now,
  );
  return { csrfToken: session.csrfToken, baseline };
}

function verifiedCancellation(session: WebSession, form: FormData) {
  const organizationId = issuerOrganization(session);
  if (
    !organizationId ||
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
    !isBoundSubmissionId(stamp.submissionId, session) ||
    !cancellationCodes().includes(stamp.reasonCode)
  )
    return null;
  const replayDeadline = Math.min(
    stamp.deadline,
    stamp.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  return now < replayDeadline ? { stamp, organizationId, replayDeadline } : null;
}

export type RfqCancelCheck = { kind: 'CANCELLED' | 'UNCHANGED' | 'CHANGED' | 'UNAVAILABLE' };

export async function readRfqCancellation(
  session: WebSession,
  form: FormData,
): Promise<RfqCancelCheck> {
  const verified = verifiedCancellation(session, form);
  if (!verified) return { kind: 'UNAVAILABLE' };

  const { stamp } = verified;
  const result = await fetchRfq(session, stamp.id, 'BUYER');
  if (
    result.kind !== 'OK' ||
    result.data.issuedAt !== stamp.rfqIssuedAt ||
    result.data.quotationClosingAt !== stamp.quotationClosingAt ||
    result.data.version < stamp.expectedVersion ||
    (stamp.closedAt !== null && result.data.closedAt !== stamp.closedAt)
  )
    return { kind: 'UNAVAILABLE' };

  // The buyer projection proves current status, never which request caused it.
  const { status, version, closedAt } = result.data;
  if (version === stamp.expectedVersion && cancellable.safeParse(status).success)
    return { kind: 'UNCHANGED' };
  if (
    status === 'CANCELLED' &&
    version === stamp.expectedVersion + 1 &&
    closedAt === stamp.closedAt
  )
    return { kind: 'CANCELLED' };
  return { kind: 'CHANGED' };
}

export async function cancelRfq(
  session: WebSession,
  form: FormData,
): Promise<RfqCancelState | { kind: 'CANCELLED'; id: string }> {
  const verified = verifiedCancellation(session, form);
  if (!verified) return { kind: 'RELOAD', message: RELOAD };
  const { stamp, organizationId, replayDeadline } = verified;

  // No editable text or browser overrides on a retry. The key covers one command.
  const { id, expectedVersion, reasonCode, closedAt, rfqIssuedAt } = stamp;
  const result = await writeThroughGateway(session, {
    path: `/v1/rfqs/${encodeURIComponent(id)}/cancel`,
    body: { expectedVersion, reasonCode },
    submissionId: stamp.submissionId,
    replayDeadline,
    schema: rfqLifecycleSchema.safeExtend({
      id: z.literal(id),
      organizationId: z.literal(organizationId),
      version: z.literal(expectedVersion + 1),
      status: z.literal('CANCELLED'),
      cancelReasonCode: z.literal(reasonCode),
      issuedAt: z.literal(rfqIssuedAt),
      quotationClosingAt: z.literal(stamp.quotationClosingAt),
      closedAt: z.literal(closedAt),
    }),
    mapping: {
      paths: {},
      byCode: { OPTIMISTIC_LOCK_FAILED: `نسخهٔ استعلام تغییر کرده است. ${RELOAD}` },
      byDetailCode: {
        RFQ_NOT_CANCELLABLE: `این استعلام دیگر قابل لغو نیست. ${RELOAD}`,
        CANCELLATION_CODE_NOT_ALLOWED: `دلیل لغو پذیرفته نشد. ${RELOAD}`,
      },
      fallback: RELOAD,
    },
  });
  switch (result.kind) {
    case 'CREATED':
      return { kind: 'CANCELLED', id };
    case 'UNKNOWN_OUTCOME':
    case 'IN_PROGRESS':
      return { kind: 'UNCONFIRMED', correlationId: result.correlationId };
    case 'INVALID':
      return { kind: 'RELOAD', message: result.message ?? RELOAD };
    case 'NOT_FOUND':
    case 'FORBIDDEN':
      return { kind: 'RELOAD', message: `لغو این استعلام در دسترس نیست. ${RELOAD}` };
    case 'UNAVAILABLE':
      return { kind: 'RELOAD', message: `نتیجهٔ درخواست تأیید نشد. ${RELOAD}` };
  }
}
