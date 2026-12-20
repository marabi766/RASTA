import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { canonicalLines } from '@/lib/demand-commands';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import { verifyCsrf } from './csrf';
import { demandReasonSchema, demandReceiptTag } from './demand-commands';
import { demandReplayWindowSeconds } from './demand-replay';
import {
  aggregationSchema,
  fetchAggregation,
  readyAggregationSchema,
  type AggregationRecord,
} from './demands';
import { utcInstant } from './instant';
import { tokenPerson } from './realm-roles';
import { canCancelAggregation } from './rfq-discovery-policy';
import type { WebSession } from './session';
import { sessionAuthority } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { requestDigest } from './unresolved-request';
import { writeThroughGateway } from './write';

const PURPOSE = 'aggregation-cancel';
const RELOAD = 'صفحه را تازه کنید و وضعیت خرید تجمیعی را بررسی کنید.';
const target = z.object({
  id: aggregationSchema.shape.id,
  productId: readyAggregationSchema.shape.productId,
  openedAt: aggregationSchema.shape.openedAt,
  closesAt: aggregationSchema.shape.closesAt,
  closedAt: utcInstant,
  totalQuantity: aggregationSchema.shape.totalQuantity,
  demandCount: aggregationSchema.shape.demandCount,
  extensionCount: aggregationSchema.shape.extensionCount,
  setting: aggregationSchema.shape.setting,
  version: z.number().int().positive().lt(Number.MAX_SAFE_INTEGER),
});
const baselineSchema = target.extend({
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});

export interface AggregationCancelFields {
  readonly csrfToken: string;
  readonly baseline: string;
}

export type CancelResult =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'INVALID' | 'RELOAD'; message: string }
  | { kind: 'UNCONFIRMED'; correlationId: string; digest?: string; retryAfterSeconds?: number }
  | { kind: 'CONFIRMED' };

function cancellationIssuer(
  session: WebSession,
): { organizationId: string; userId: string } | null {
  const authority = sessionAuthority(session);
  const actor = tokenPerson(session.accessToken);
  if (
    !authority?.organizationId ||
    !canCancelAggregation(authority) ||
    !actor?.platformUser ||
    !actor.actorId ||
    !session.subject
  )
    return null;
  return { organizationId: authority.organizationId, userId: actor.actorId };
}

// Mirrors procurement's cancellationReceiptSigner. The credential stays server-side.
function matchesCancellationReceipt(
  session: WebSession,
  userId: string,
  stamp: z.infer<typeof baselineSchema>,
  reason: string,
  view: AggregationRecord & { receiptTag: string },
): boolean {
  const key = createHmac('sha256', session.accessToken)
    .update('aggregation-cancellation-receipt:v1')
    .digest();
  const tuple = [
    userId,
    session.subject,
    view.organizationId,
    stamp.submissionId,
    stamp.id,
    stamp.version,
    reason,
    view.id,
    view.productId,
    view.status,
    view.openedAt,
    view.closesAt,
    view.totalQuantity,
    view.demandCount,
    view.extensionCount,
    view.setting.windowHours,
    view.setting.minQuantity,
    view.setting.shortfallPolicy,
    view.setting.settingVersion,
    view.closedAt,
    view.cancelledAt,
    view.cancelReason,
    view.rfqId,
    view.version,
  ];
  const expected = createHmac('sha256', key).update(JSON.stringify(tuple)).digest();
  const received = Buffer.from(view.receiptTag, 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function mintAggregationCancel(
  session: WebSession,
  row: AggregationRecord,
  now = Date.now(),
): AggregationCancelFields | null {
  if (
    cancellationIssuer(session)?.organizationId !== row.organizationId ||
    !readyAggregationSchema.safeParse(row).success
  )
    return null;
  const parsed = target.safeParse(row);
  if (!parsed.success) return null;

  const ttl = demandReplayWindowSeconds();
  const baseline = signPayload(
    session,
    PURPOSE,
    {
      ...parsed.data,
      submissionId: mintSubmissionId(session),
      issuedAt: now,
      deadline: now + ttl * 1000,
    },
    ttl,
    now,
  );
  return { csrfToken: session.csrfToken, baseline };
}

function cancellationScope(
  session: WebSession,
  baseline: unknown,
): { stamp: z.infer<typeof baselineSchema>; replayDeadline: number } | null {
  const now = Date.now();
  const stamp = verifyPayload(session, PURPOSE, baseline, baselineSchema, now);
  if (!stamp || !isBoundSubmissionId(stamp.submissionId, session)) return null;
  const replayDeadline = Math.min(
    stamp.deadline,
    stamp.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  if (now >= replayDeadline) return null;
  return { stamp, replayDeadline };
}

function terminalAggregation(stamp: z.infer<typeof baselineSchema>, organizationId: string) {
  const { setting } = stamp;
  return aggregationSchema.safeExtend({
    id: z.literal(stamp.id),
    organizationId: z.literal(organizationId),
    productId: z.literal(stamp.productId),
    // Both terminal transitions preserve the READY window, including its original settings.
    openedAt: z.literal(stamp.openedAt),
    closesAt: z.literal(stamp.closesAt),
    closedAt: z.literal(stamp.closedAt),
    totalQuantity: z.literal(stamp.totalQuantity),
    demandCount: z.literal(stamp.demandCount),
    extensionCount: z.literal(stamp.extensionCount),
    setting: z.strictObject({
      windowHours: z.literal(setting.windowHours),
      minQuantity: z.literal(setting.minQuantity),
      shortfallPolicy: z.literal(setting.shortfallPolicy),
      settingVersion: z.literal(setting.settingVersion),
    }),
    version: z.literal(stamp.version + 1),
  });
}

export type CancellationStatus = 'CANCELLED' | 'RFQ_ISSUED' | 'UNRESOLVED';

export async function readCancellationStatus(
  session: WebSession,
  baseline: string,
): Promise<CancellationStatus> {
  const issuer = cancellationIssuer(session);
  const scope = cancellationScope(session, baseline);
  if (!issuer || !scope) return 'UNRESOLVED';

  const { stamp } = scope;
  const result = await fetchAggregation(session, stamp.id);
  if (result.kind !== 'OK') return 'UNRESOLVED';
  const parsed = terminalAggregation(stamp, issuer.organizationId).safeParse(result.data);
  if (!parsed.success) return 'UNRESOLVED';

  // A different buyer may have acted. Only a signed POST receipt confirms our request.
  const { status } = parsed.data;
  return status === 'CANCELLED' || status === 'RFQ_ISSUED' ? status : 'UNRESOLVED';
}

export async function cancelAggregation(
  session: WebSession,
  form: FormData,
  previousDigest?: string,
): Promise<CancelResult> {
  const issuer = cancellationIssuer(session);
  const reload = { kind: 'RELOAD', message: RELOAD } as const;
  if (
    !issuer ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(BASELINE_FIELD).length !== 1
  )
    return reload;

  const { organizationId, userId } = issuer;
  const scope = cancellationScope(session, form.get(BASELINE_FIELD));
  if (!scope) return reload;
  const { stamp, replayDeadline } = scope;

  const raw = form.get('reason');
  const reason = demandReasonSchema.safeParse(typeof raw === 'string' ? canonicalLines(raw) : null);
  if (form.getAll('reason').length !== 1 || !reason.success)
    return {
      kind: 'INVALID',
      message: 'دلیل باید ۸ تا ۵۰۰ نویسه و بدون نویسهٔ جهت‌دهی پنهان باشد.',
    };

  // Procurement fences this key against {id, ...body} even if a browser omits
  // the retry digest. A fresh read here could hide an already committed receipt.
  const { id, version, submissionId } = stamp;
  const body = { expectedVersion: version, reason: reason.data };
  const digest = requestDigest(session, PURPOSE, { organizationId, submissionId, id, ...body });
  if (previousDigest !== undefined && previousDigest !== digest) return reload;
  const result = await writeThroughGateway(session, {
    path: `/v1/aggregations/${encodeURIComponent(id)}/cancel`,
    body,
    submissionId,
    replayDeadline,
    schema: terminalAggregation(stamp, organizationId)
      .safeExtend({
        status: z.literal('CANCELLED'),
        cancelReason: z.literal(body.reason),
        cancelledAt: utcInstant,
        rfqId: z.null(),
        receiptTag: demandReceiptTag,
      })
      .strict()
      .refine((view) => matchesCancellationReceipt(session, userId, stamp, body.reason, view)),
    mapping: {
      paths: {},
      byCode: { OPTIMISTIC_LOCK_FAILED: `نسخهٔ خرید تجمیعی تغییر کرده است. ${RELOAD}` },
      byDetailCode: { AGGREGATION_NOT_READY: `این خرید تجمیعی دیگر آمادهٔ لغو نیست. ${RELOAD}` },
      fallback: RELOAD,
    },
  });
  switch (result.kind) {
    case 'CREATED':
      return { kind: 'CONFIRMED' };
    case 'UNKNOWN_OUTCOME':
    case 'IN_PROGRESS':
      return {
        kind: 'UNCONFIRMED',
        correlationId: result.correlationId,
        digest,
        ...(result.kind === 'IN_PROGRESS' ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
      };
    case 'INVALID':
      return { kind: 'RELOAD', message: result.message ?? RELOAD };
    default:
      return reload;
  }
}
