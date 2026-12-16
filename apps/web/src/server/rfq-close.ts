import { z } from 'zod';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';

import { verifyCsrf } from './csrf';
import { hasProcurementRole } from './demand-commands';
import { demandReplayWindowSeconds } from './demand-replay';
import { utcInstant } from './instant';
import { rfqEnabled } from './rfq-capability';
import { rfqIdSchema } from './rfq-links';
import type { RfqDetail } from './rfqs';
import type { WebSession } from './session';
import { actingOrganizationId, sessionWriteRoles } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

const PURPOSE = 'rfq-close';
// Match discovery's ADR-070 issuer default. A demand read grant alone cannot close an RFQ.
const ISSUER_ROLES = ['ORGANIZATION_ADMIN'];
const RELOAD = 'صفحه را تازه کنید و وضعیت استعلام را بررسی کنید.';
const baselineSchema = z.object({
  id: rfqIdSchema,
  quotationClosingAt: utcInstant,
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});

export interface RfqCloseFields {
  readonly csrfToken: string;
  readonly baseline: string;
}

export type RfqCloseState =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'RELOAD'; message: string }
  | { kind: 'UNKNOWN_OUTCOME'; correlationId: string };

function issuerOrganization(session: WebSession): string | null {
  if (!rfqEnabled() || !hasProcurementRole(sessionWriteRoles(session), ISSUER_ROLES)) return null;
  return actingOrganizationId(session);
}

export function mintRfqClose(
  session: WebSession,
  rfq: RfqDetail,
  now = Date.now(),
): RfqCloseFields | null {
  if (
    issuerOrganization(session) !== rfq.organizationId ||
    rfq.status !== 'PUBLISHED' ||
    rfq.closedAt !== null ||
    rfq.cancelledAt !== null ||
    !rfqIdSchema.safeParse(rfq.id).success ||
    !utcInstant.safeParse(rfq.quotationClosingAt).success
  )
    return null;

  const ttl = demandReplayWindowSeconds();
  const baseline = signPayload(
    session,
    PURPOSE,
    {
      id: rfq.id,
      quotationClosingAt: rfq.quotationClosingAt,
      submissionId: mintSubmissionId(session),
      issuedAt: now,
      deadline: now + ttl * 1000,
    },
    ttl,
    now,
  );
  return { csrfToken: session.csrfToken, baseline };
}

export async function closeRfq(
  session: WebSession,
  form: FormData,
): Promise<RfqCloseState | { kind: 'CLOSED'; id: string }> {
  const organizationId = issuerOrganization(session);
  if (
    !organizationId ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(BASELINE_FIELD).length !== 1
  )
    return { kind: 'RELOAD', message: RELOAD };

  const now = Date.now();
  const baseline = verifyPayload(session, PURPOSE, form.get(BASELINE_FIELD), baselineSchema, now);
  if (!baseline || !isBoundSubmissionId(baseline.submissionId, session)) {
    return { kind: 'RELOAD', message: RELOAD };
  }
  const replayDeadline = Math.min(
    baseline.deadline,
    baseline.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  if (now >= replayDeadline) return { kind: 'RELOAD', message: RELOAD };

  // Procurement checks its clock under the same lock as the sweeper. A replay
  // can legitimately return any post-close state. Only confirm the close.
  const { id, quotationClosingAt, submissionId } = baseline;
  const result = await writeThroughGateway(session, {
    path: `/v1/rfqs/${encodeURIComponent(id)}/close`,
    body: undefined,
    submissionId,
    replayDeadline,
    schema: z.object({
      id: z.literal(id),
      organizationId: z.literal(organizationId),
      status: z.enum(['CLOSED', 'EVALUATING', 'EVALUATED', 'AWARDED']),
      quotationClosingAt: z.literal(quotationClosingAt),
      closedAt: utcInstant.refine((value) => Date.parse(value) >= Date.parse(quotationClosingAt)),
      cancelledAt: z.null(),
    }),
    mapping: {
      paths: {},
      byDetailCode: {
        QUOTATION_DEADLINE_NOT_REACHED: `مهلت دریافت پیشنهادها هنوز به پایان نرسیده است. ${RELOAD}`,
        RFQ_CANCELLED: `استعلام لغو شده است. ${RELOAD}`,
      },
      fallback: RELOAD,
    },
  });
  switch (result.kind) {
    case 'CREATED':
      return { kind: 'CLOSED', id };
    case 'UNKNOWN_OUTCOME':
      return { kind: 'UNKNOWN_OUTCOME', correlationId: result.correlationId };
    case 'IN_PROGRESS':
      return { kind: 'RELOAD', message: `درخواست در حال بررسی است. ${RELOAD}` };
    case 'INVALID':
      return { kind: 'RELOAD', message: result.message ?? RELOAD };
    case 'NOT_FOUND':
    case 'FORBIDDEN':
      return { kind: 'RELOAD', message: `بستن این استعلام در دسترس نیست. ${RELOAD}` };
    case 'UNAVAILABLE':
      return { kind: 'RELOAD', message: `نتیجهٔ درخواست تأیید نشد. ${RELOAD}` };
  }
}
