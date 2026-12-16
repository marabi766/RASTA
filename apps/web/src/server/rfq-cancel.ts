import { RESERVED_RFQ_CANCELLATION_CODES, RFQ_CANCELLATION_CODE_PATTERN } from '@rasta/contracts';
import { z } from 'zod';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';

import { verifyCsrf } from './csrf';
import { demandReplayWindowSeconds } from './demand-replay';
import { utcInstant } from './instant';
import { canIssueRfq } from './rfq-capability';
import { rfqIdSchema } from './rfq-links';
import type { RfqDetail } from './rfqs';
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
});
const baselineSchema = command.extend({
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});

type CancelTarget = Pick<
  RfqDetail,
  'id' | 'organizationId' | 'status' | 'issuedAt' | 'closedAt' | 'cancelledAt'
> & {
  readonly version: number;
};

export interface RfqCancelFields {
  readonly csrfToken: string;
  readonly baseline: string;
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
    rfq.cancelledAt !== null ||
    (rfq.status === 'PUBLISHED') !== (rfq.closedAt === null)
  )
    return null;

  const input = command.safeParse({
    id: rfq.id,
    expectedVersion: rfq.version,
    reasonCode,
    closedAt: rfq.closedAt,
    rfqIssuedAt: rfq.issuedAt,
  });
  if (!input.success) return null;
  const { closedAt, rfqIssuedAt } = input.data;
  if (closedAt !== null && Date.parse(closedAt) < Date.parse(rfqIssuedAt)) return null;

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

export async function cancelRfq(
  session: WebSession,
  form: FormData,
): Promise<RfqCancelState | { kind: 'CANCELLED'; id: string }> {
  const organizationId = issuerOrganization(session);
  if (
    !organizationId ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(BASELINE_FIELD).length !== 1
  )
    return { kind: 'RELOAD', message: RELOAD };

  const now = Date.now();
  const stamp = verifyPayload(session, PURPOSE, form.get(BASELINE_FIELD), baselineSchema, now);
  if (!stamp || !isBoundSubmissionId(stamp.submissionId, session))
    return { kind: 'RELOAD', message: RELOAD };
  const replayDeadline = Math.min(
    stamp.deadline,
    stamp.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  if (now >= replayDeadline) return { kind: 'RELOAD', message: RELOAD };

  // No editable text or browser overrides on a retry. The key covers one command.
  const { id, expectedVersion, reasonCode, closedAt, rfqIssuedAt } = stamp;
  const result = await writeThroughGateway(session, {
    path: `/v1/rfqs/${encodeURIComponent(id)}/cancel`,
    body: { expectedVersion, reasonCode },
    submissionId: stamp.submissionId,
    replayDeadline,
    schema: z.object({
      id: z.literal(id),
      organizationId: z.literal(organizationId),
      version: z.literal(expectedVersion + 1),
      status: z.literal('CANCELLED'),
      cancelReasonCode: z.literal(reasonCode),
      issuedAt: z.literal(rfqIssuedAt),
      closedAt: z.literal(closedAt),
      cancelledAt: utcInstant.refine((at) => Date.parse(at) >= Date.parse(closedAt ?? rfqIssuedAt)),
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
