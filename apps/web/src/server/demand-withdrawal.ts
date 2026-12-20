import { ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { canonicalLines } from '@/lib/demand-commands';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';

import { verifyCsrf } from './csrf';
import { demandReasonSchema, demandReceiptTag, matchesDemandReceipt } from './demand-commands';
import { demandReplayWindowSeconds } from './demand-replay';
import type { AggregationRecord, DemandRecord } from './demands';
import { utcInstant } from './instant';
import { discoveryViews } from './rfq-capability';
import { compareRfqInstants } from './rfq-instant';
import type { WebSession } from './session';
import { actingOrganizationId } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

const PURPOSE = 'demand-withdraw';
const demandId = seedIdSchema(ID_PREFIXES.demandRequest);
const baselineSchema = z.object({
  id: demandId,
  aggregationId: z.string().min(1),
  productId: z.string().min(1),
  quantity: z.number().int().positive(),
  submittedAt: utcInstant,
  withdrawalCutoff: utcInstant.nullable(),
  expectedVersion: z.number().int().positive(),
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});

export interface WithdrawalFields {
  readonly csrfToken: string;
  readonly baseline: string;
}

export type WithdrawalState =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'INVALID_REASON'; message: string }
  | { kind: 'RELOAD'; message: string }
  | UnconfirmedWriteState;

function inAggregationWindow(instant: string, window: AggregationRecord): boolean {
  return (
    compareRfqInstants(instant, window.openedAt) >= 0 &&
    compareRfqInstants(instant, window.closesAt) < 0
  );
}

export function mintWithdrawal(
  session: WebSession,
  demand: DemandRecord,
  window: AggregationRecord,
  now = Date.now(),
): WithdrawalFields | null {
  const issuedAt = new Date(now);
  if (
    !discoveryViews(session).includes('aggregations') ||
    actingOrganizationId(session) !== demand.organizationId ||
    window.organizationId !== demand.organizationId ||
    window.id !== demand.aggregationId ||
    window.productId !== demand.productId ||
    !demandId.safeParse(demand.id).success ||
    demand.status !== 'SUBMITTED' ||
    !utcInstant.safeParse(demand.submittedAt).success ||
    demand.withdrawnAt !== null ||
    demand.withdrawReason !== null ||
    window.status !== 'OPEN' ||
    window.closedAt !== null ||
    window.cancelledAt !== null ||
    !inAggregationWindow(demand.submittedAt, window) ||
    !Number.isFinite(issuedAt.getTime()) ||
    !inAggregationWindow(issuedAt.toISOString(), window)
  )
    return null;

  // Other demands may leave before closing. Only this demand's own quantity
  // is guaranteed to count toward the threshold until it is withdrawn.
  const { shortfallPolicy, minQuantity } = window.setting;
  const canExtend = shortfallPolicy === 'EXTEND' && demand.quantity < minQuantity;
  const ttl = demandReplayWindowSeconds();
  const baseline = signPayload(
    session,
    PURPOSE,
    {
      id: demand.id,
      aggregationId: demand.aggregationId,
      productId: demand.productId,
      quantity: demand.quantity,
      submittedAt: demand.submittedAt,
      withdrawalCutoff: canExtend ? null : window.closesAt,
      expectedVersion: demand.version,
      submissionId: mintSubmissionId(session),
      issuedAt: now,
      deadline: now + ttl * 1000,
    },
    ttl,
    now,
  );
  return { csrfToken: session.csrfToken, baseline };
}

const RELOAD = 'صفحه را تازه کنید و وضعیت نیاز را بررسی کنید.';

export async function withdrawDemand(
  session: WebSession,
  form: FormData,
): Promise<WithdrawalState | { kind: 'WITHDRAWN'; id: string }> {
  if (
    !discoveryViews(session).includes('aggregations') ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(BASELINE_FIELD).length !== 1
  ) {
    return { kind: 'RELOAD', message: RELOAD };
  }

  const organizationId = actingOrganizationId(session);
  const now = Date.now();
  const baseline = verifyPayload(session, PURPOSE, form.get(BASELINE_FIELD), baselineSchema, now);
  if (!organizationId || !baseline || !isBoundSubmissionId(baseline.submissionId, session)) {
    return { kind: 'RELOAD', message: RELOAD };
  }
  const replayDeadline = Math.min(
    baseline.deadline,
    baseline.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  if (now >= replayDeadline) return { kind: 'RELOAD', message: RELOAD };

  const raw = form.get('reason');
  const reason = demandReasonSchema.safeParse(typeof raw === 'string' ? canonicalLines(raw) : null);
  if (form.getAll('reason').length !== 1 || !reason.success) {
    return {
      kind: 'INVALID_REASON',
      message: 'دلیل باید ۸ تا ۵۰۰ نویسه و بدون نویسهٔ جهت‌دهی پنهان باشد.',
    };
  }

  // Let procurement check the window and version under lock. A preflight read
  // would reject a legitimate replay after the first withdrawal committed.
  const { id, expectedVersion, submissionId, submittedAt, withdrawalCutoff } = baseline;
  const body = { expectedVersion, reason: reason.data };
  const result = await writeThroughGateway(session, {
    path: `/v1/demand-requests/${id}/withdraw`,
    body,
    submissionId,
    replayDeadline,
    schema: z
      .strictObject({
        id: z.literal(id),
        organizationId: z.literal(organizationId),
        aggregationId: z.literal(baseline.aggregationId),
        productId: z.literal(baseline.productId),
        quantity: z.literal(baseline.quantity),
        note: z.string().nullable(),
        receiptTag: demandReceiptTag,
        status: z.literal('WITHDRAWN'),
        version: z.literal(expectedVersion + 1),
        withdrawReason: z.literal(reason.data),
        submittedAt: z.literal(submittedAt),
        withdrawnAt: utcInstant.refine(
          (at) =>
            compareRfqInstants(at, submittedAt) >= 0 &&
            (withdrawalCutoff === null || compareRfqInstants(at, withdrawalCutoff) < 0),
        ),
      })
      .refine((view) => matchesDemandReceipt(session, submissionId, view, { id, ...body }))
      .transform(({ id }) => ({ id })),
    mapping: {
      paths: {},
      byCode: {
        OPTIMISTIC_LOCK_FAILED: `نسخهٔ نیاز تغییر کرده است. ${RELOAD}`,
        IDEMPOTENCY_KEY_REUSED: `این فرم قبلاً با اطلاعات دیگری ارسال شده است. ${RELOAD}`,
      },
      byDetailCode: {
        AGGREGATION_WINDOW_ENDED: `مهلت پس گرفتن نیاز به پایان رسیده است. ${RELOAD}`,
        DEMAND_NOT_SUBMITTED: `این نیاز دیگر قابل پس گرفتن نیست. ${RELOAD}`,
      },
      fallback: RELOAD,
    },
  });
  switch (result.kind) {
    case 'CREATED':
      return { kind: 'WITHDRAWN', id };
    case 'UNKNOWN_OUTCOME':
    case 'IN_PROGRESS':
      return { kind: 'UNCONFIRMED', correlationId: result.correlationId, submissionId };
    case 'INVALID':
      return { kind: 'RELOAD', message: result.message ?? RELOAD };
    case 'NOT_FOUND':
    case 'FORBIDDEN':
      return { kind: 'RELOAD', message: `پس گرفتن این نیاز در دسترس نیست. ${RELOAD}` };
    case 'UNAVAILABLE':
      return { kind: 'RELOAD', message: `نتیجهٔ درخواست تأیید نشد. ${RELOAD}` };
  }
}
