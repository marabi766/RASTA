import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { toLatinDigits } from '@/lib/format';
import type { SessionRefusal } from '@/lib/session-refusal';
import { verifyCsrf } from './csrf';
import { demandReceiptTag } from './demand-commands';
import { demandReplayWindowSeconds } from './demand-replay';
import { aggregationSchema, type ReadResult } from './demands';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import { tokenPerson } from './realm-roles';
import { aggregationSettingAccess } from './rfq-discovery-policy';
import type { WebSession } from './session';
import { sessionAuthority, tenantCredential } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { requestDigest } from './unresolved-request';
import { writeThroughGateway } from './write';

const PATH = '/v1/aggregation-settings';
const PURPOSE = 'aggregation-settings';
const RELOAD = 'آخرین تنظیمات را دوباره بخوانید و سپس تغییر دهید.';
const version = z.number().int().positive().lt(Number.MAX_SAFE_INTEGER).nullable();
const fields = aggregationSchema.shape.setting.omit({ settingVersion: true });
const settingView = fields
  .extend({ settingVersion: version, recordedAt: utcInstant.nullable() })
  .strict()
  .refine((value) => (value.settingVersion === null) === (value.recordedAt === null));
const writeReceipt = fields
  .extend({
    settingVersion: version.unwrap(),
    recordedAt: utcInstant,
    receiptTag: demandReceiptTag,
  })
  .strict();
const baselineSchema = z
  .object({
    expectedCurrentVersion: version,
    submissionId: z.string(),
    issuedAt: z.number().int(),
    deadline: z.number().int(),
  })
  .strict();

export type AggregationSetting = z.infer<typeof settingView>;
export type SettingResult =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'INVALID' | 'RELOAD'; message: string }
  | { kind: 'UNCONFIRMED'; correlationId: string; digest?: string; retryAfterSeconds?: number }
  | { kind: 'CONFIRMED'; version: number };

export async function fetchAggregationSettings(
  session: WebSession,
): Promise<ReadResult<{ setting: AggregationSetting; baseline: string | null }>> {
  const access = aggregationSettingAccess(sessionAuthority(session));
  if (!access) return { kind: 'FORBIDDEN' };
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: PATH,
      credential: tenantCredential(session),
    });
    const parsed = settingView.safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    const setting = parsed.data;
    if (access === 'read') return { kind: 'OK', data: { setting, baseline: null } };

    const now = Date.now();
    const ttl = demandReplayWindowSeconds();
    const baseline = signPayload(
      session,
      PURPOSE,
      {
        expectedCurrentVersion: setting.settingVersion,
        submissionId: mintSubmissionId(session),
        issuedAt: now,
        deadline: now + ttl * 1000,
      },
      ttl,
      now,
    );
    return { kind: 'OK', data: { setting, baseline } };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}

function single(form: FormData, name: string): string | null {
  const values = form.getAll(name);
  return values.length === 1 && typeof values[0] === 'string' ? values[0] : null;
}

function integer(value: string | null): number | null {
  const digits = toLatinDigits(value?.trim() ?? '');
  return /^\d{1,10}$/u.test(digits) ? Number(digits) : null;
}

export async function recordAggregationSetting(
  session: WebSession,
  form: FormData,
  previousDigest?: string,
): Promise<SettingResult> {
  const reload = { kind: 'RELOAD', message: RELOAD } as const;
  const authority = sessionAuthority(session);
  const actor = tokenPerson(session.accessToken);
  if (
    !authority?.organizationId ||
    aggregationSettingAccess(authority) !== 'write' ||
    !actor?.platformUser ||
    !actor.actorId ||
    !session.subject ||
    !single(form, CSRF_FIELD) ||
    !verifyCsrf(session, form).ok
  )
    return reload;
  const now = Date.now();
  const stamp = verifyPayload(session, PURPOSE, single(form, BASELINE_FIELD), baselineSchema, now);
  if (!stamp || !isBoundSubmissionId(stamp.submissionId, session)) return reload;
  const replayDeadline = Math.min(
    stamp.deadline,
    stamp.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  if (now >= replayDeadline) return reload;

  const values = fields.safeParse({
    windowHours: integer(single(form, 'windowHours')),
    minQuantity: integer(single(form, 'minQuantity')),
    shortfallPolicy: single(form, 'shortfallPolicy'),
  });
  if (!values.success)
    return {
      kind: 'INVALID',
      message: 'مدت پنجره، حداقل مقدار و تصمیم هنگام کمبود را بررسی کنید.',
    };

  // Replay the original precondition. A fresh GET could obscure a committed write.
  const { expectedCurrentVersion, submissionId } = stamp;
  const body = { ...values.data, expectedCurrentVersion };
  const digest = requestDigest(session, PURPOSE, { submissionId, ...body });
  if (previousDigest !== undefined && previousDigest !== digest) return reload;
  const nextVersion = (expectedCurrentVersion ?? 0) + 1;
  const key = createHmac('sha256', session.accessToken)
    .update('aggregation-setting-receipt:v1')
    .digest();
  const result = await writeThroughGateway(session, {
    path: PATH,
    body,
    submissionId,
    replayDeadline,
    schema: writeReceipt.refine((value) => {
      if (
        value.settingVersion !== nextVersion ||
        value.windowHours !== body.windowHours ||
        value.minQuantity !== body.minQuantity ||
        value.shortfallPolicy !== body.shortfallPolicy
      )
        return false;
      // Same order as procurement's settingReceiptSigner, including the original precondition.
      const tuple = [
        actor.actorId,
        session.subject,
        authority.organizationId,
        submissionId,
        expectedCurrentVersion,
        value.windowHours,
        value.minQuantity,
        value.shortfallPolicy,
        value.settingVersion,
        value.recordedAt,
      ];
      const expected = createHmac('sha256', key).update(JSON.stringify(tuple)).digest();
      const received = Buffer.from(value.receiptTag, 'hex');
      return received.length === expected.length && timingSafeEqual(received, expected);
    }),
    mapping: {
      paths: {},
      byCode: { OPTIMISTIC_LOCK_FAILED: 'نسخه تنظیمات تغییر کرده است. ' + RELOAD },
      fallback: RELOAD,
    },
  });
  switch (result.kind) {
    case 'CREATED':
      return { kind: 'CONFIRMED', version: nextVersion };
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
