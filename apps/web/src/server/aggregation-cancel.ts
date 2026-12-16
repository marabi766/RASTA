import { z } from 'zod';
import { canonicalLines } from '@/lib/demand-commands';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import { verifyCsrf } from './csrf';
import { demandReasonSchema } from './demand-commands';
import { demandReplayWindowSeconds } from './demand-replay';
import { aggregationSchema, readyAggregationSchema, type AggregationRecord } from './demands';
import { utcInstant } from './instant';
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

function issuerOrganization(session: WebSession): string | null {
  const authority = sessionAuthority(session);
  return authority && canCancelAggregation(authority) ? authority.organizationId : null;
}

export function mintAggregationCancel(
  session: WebSession,
  row: AggregationRecord,
  now = Date.now(),
): AggregationCancelFields | null {
  if (
    issuerOrganization(session) !== row.organizationId ||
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

export async function cancelAggregation(
  session: WebSession,
  form: FormData,
  previousDigest?: string,
): Promise<CancelResult> {
  const organizationId = issuerOrganization(session);
  const reload = { kind: 'RELOAD', message: RELOAD } as const;
  if (
    !organizationId ||
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(BASELINE_FIELD).length !== 1
  )
    return reload;

  const now = Date.now();
  const stamp = verifyPayload(session, PURPOSE, form.get(BASELINE_FIELD), baselineSchema, now);
  if (!stamp || !isBoundSubmissionId(stamp.submissionId, session)) return reload;
  const replayDeadline = Math.min(
    stamp.deadline,
    stamp.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  if (now >= replayDeadline) return reload;

  const raw = form.get('reason');
  const reason = demandReasonSchema.safeParse(typeof raw === 'string' ? canonicalLines(raw) : null);
  if (form.getAll('reason').length !== 1 || !reason.success)
    return {
      kind: 'INVALID',
      message: 'دلیل باید ۸ تا ۵۰۰ نویسه و بدون نویسهٔ جهت‌دهی پنهان باشد.',
    };

  // Procurement fences this key against {id, ...body} even if a browser omits
  // the retry digest. A fresh read here could hide an already committed receipt.
  const { id, version, submissionId, setting } = stamp;
  const body = { expectedVersion: version, reason: reason.data };
  const digest = requestDigest(session, PURPOSE, { organizationId, submissionId, id, ...body });
  if (previousDigest !== undefined && previousDigest !== digest) return reload;
  const result = await writeThroughGateway(session, {
    path: `/v1/aggregations/${encodeURIComponent(id)}/cancel`,
    body,
    submissionId,
    replayDeadline,
    schema: aggregationSchema.safeExtend({
      id: z.literal(id),
      organizationId: z.literal(organizationId),
      productId: z.literal(stamp.productId),
      // Cancellation preserves the READY window, including its original settings.
      openedAt: z.literal(stamp.openedAt),
      closesAt: z.literal(stamp.closesAt),
      closedAt: z.literal(stamp.closedAt),
      totalQuantity: z.literal(stamp.totalQuantity),
      demandCount: z.literal(stamp.demandCount),
      extensionCount: z.literal(stamp.extensionCount),
      setting: z.object({
        windowHours: z.literal(setting.windowHours),
        minQuantity: z.literal(setting.minQuantity),
        shortfallPolicy: z.literal(setting.shortfallPolicy),
        settingVersion: z.literal(setting.settingVersion),
      }),
      version: z.literal(version + 1),
      status: z.literal('CANCELLED'),
      cancelReason: z.literal(body.reason),
      cancelledAt: utcInstant,
      rfqId: z.null(),
    }),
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
