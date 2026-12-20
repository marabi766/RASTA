import { createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { TZDate } from '@date-fns/tz';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { DISPLAY_TIME_ZONE, toLatinDigits } from '@/lib/format';
import { verifyCsrf } from './csrf';
import { webServerEnv } from './env';
import { replayStamps, type ReplayEnv } from './replay-stamp';
import { isBoundSubmissionId } from './submission';
import { localDateTimeToIso } from './usage';
import { writeThroughGateway } from './write';
import { z } from 'zod';
import { readFromGateway, type ReadResult } from './assets';
import { utcInstant } from './instant';
import { tokenPerson } from './realm-roles';
import { participationRulesSchema, rewardsEnabled } from './rewards';
import { open, seal, type WebSession } from './session';
import { sessionAuthority } from './session-organization';

const administrators = new Set(['SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN']);

function ruleOrganization(session: WebSession): string | null {
  const authority = sessionAuthority(session);
  if (
    !rewardsEnabled() ||
    !authority?.organizationId ||
    !tokenPerson(session.accessToken)?.actorId ||
    authority.roles.includes('AUDITOR') ||
    !authority.roles.some((role) => administrators.has(role))
  )
    return null;
  return authority.organizationId;
}

export function canReadRewardRules(session: WebSession): boolean {
  return ruleOrganization(session) !== null;
}

// The list is unfiltered. A configured trigger does not imply a grant.
const maxGrantPoints = 1_000_000;
const maxPeriodPoints = 10_000_000;
// Older services may omit capabilities. Keep valid rules and decode each flag independently.
const capability = z.boolean().optional().catch(undefined);

function rulesFor(organizationId: string) {
  const rule = z
    .object({
      organizationId: z.literal(organizationId).nullable(),
      triggerEvent: z.enum(['USAGE_RECORDED', 'MAINTENANCE_COMPLETED', 'ORDER_COMPLETED']),
      status: z.enum(['ACTIVE', 'INACTIVE']),
      points: z.int().positive().max(maxGrantPoints),
      periodCap: z.int().positive().max(maxPeriodPoints).nullable(),
      periodType: z.enum(['DAY', 'WEEK', 'MONTH']).nullable(),
      validFrom: utcInstant,
      validTo: utcInstant.nullable(),
    })
    .refine(({ periodCap, periodType }) => (periodCap === null) === (periodType === null))
    .refine(
      ({ validFrom, validTo }) => validTo === null || Date.parse(validFrom) < Date.parse(validTo),
    )
    .transform(({ organizationId: owner, ...fields }) => ({ ...fields, platform: owner === null }));
  return z.object({
    items: z.array(rule),
    grantsAvailable: capability,
    purchaseTriggerAvailable: capability,
    orderRuleCreationAvailable: capability,
  });
}

export async function fetchRewardRules(
  session: WebSession,
): Promise<ReadResult<z.infer<ReturnType<typeof rulesFor>>>> {
  const organizationId = ruleOrganization(session);
  if (!organizationId) return { kind: 'FORBIDDEN' };
  return readFromGateway(session, '/v1/rewards/rules', rulesFor(organizationId));
}

export async function fetchParticipationRules(
  session: WebSession,
): Promise<ReadResult<z.infer<typeof participationRulesSchema>>> {
  if (!canReadRewardRules(session)) return { kind: 'FORBIDDEN' };
  return readFromGateway(session, '/v1/rewards/participation-rules', participationRulesSchema);
}

// Platform configuration only. Strip authors, labels and all non-display metadata.
const platformOnly = { organizationId: z.never().optional(), userId: z.never().optional() };
const maxLevels = 50;
const maxBadges = 100;
const maxRecognitionName = 80;
const recognitionTerm = z.object({
  ...platformOnly,
  name: z.string().trim().min(1).max(maxRecognitionName),
  threshold: z.int32().nonnegative(),
});
const level = recognitionTerm.extend({ rank: z.int().positive() });
const badge = recognitionTerm.extend({ code: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/) });
const recognitionPath = '/v1/rewards/recognition-rules';
const recognitionBasis = z.enum(['REWARD_POINTS_CUMULATIVE', 'PARTICIPATION_SCORE']);
const recognitionVersion = z
  .object({
    ...platformOnly,
    version: z.int32().positive(),
    createdAt: utcInstant,
    basis: recognitionBasis,
    levels: z.array(level).max(maxLevels),
    badges: z
      .array(badge)
      .max(maxBadges)
      .refine((badges) => new Set(badges.map(({ code }) => code)).size === badges.length)
      .pipe(z.array(badge.transform(({ name, threshold }) => ({ name, threshold })))),
  })
  .refine(
    ({ levels, badges }) =>
      levels.length + badges.length > 0 &&
      new Set(levels.map(({ name }) => name)).size === levels.length &&
      levels.every(({ rank, threshold }, i) => {
        const previous = levels[i - 1];
        return rank === i + 1 && (!previous || previous.threshold < threshold);
      }),
  );
const recognitionRulesSchema = z.object({
  ...platformOnly,
  // The first version is in force. Reject ambiguous histories instead of sorting them.
  items: z.array(recognitionVersion).refine((items) =>
    items.every(({ version }, i) => {
      const previous = items[i - 1];
      return !previous || previous.version > version;
    }),
  ),
});

export async function fetchRecognitionRules(
  session: WebSession,
): Promise<ReadResult<z.infer<typeof recognitionRulesSchema>>> {
  if (!canReadRewardRules(session)) return { kind: 'FORBIDDEN' };
  return readFromGateway(session, recognitionPath, recognitionRulesSchema);
}

export function rewardRuleTime(raw: string | string[]): { local: string; utc: string } | null {
  if (typeof raw !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(raw))
    return null;
  const utc = localDateTimeToIso(raw);
  // Reject normalized clocks, including nonexistent local times during a daylight-saving jump.
  if (!utc || !new TZDate(utc, DISPLAY_TIME_ZONE).toISOString().startsWith(raw)) return null;
  return { local: raw, utc };
}

function ruleCreator(session: WebSession): { organizationId: string; actor: string } | null {
  const organizationId = ruleOrganization(session);
  const actor = tokenPerson(session.accessToken)?.actorId;
  return organizationId && actor && sessionAuthority(session)?.roles.includes('SYSTEM_ADMIN')
    ? { organizationId, actor }
    : null;
}

const stamps = replayStamps('reward-rule-create/v1');

// The shared stamp factory names its inputs for construction. Use economic retention here.
function rewardReplayEnv(): ReplayEnv {
  const env = webServerEnv();
  return {
    WEB_CONSTRUCTION_IDEMPOTENCY_TTL_HOURS: env.WEB_ECONOMIC_IDEMPOTENCY_TTL_HOURS,
    WEB_CONSTRUCTION_REPLAY_MARGIN_SECONDS: env.WEB_DISPUTE_REPLAY_MARGIN_SECONDS,
  };
}

type RuleList = Awaited<ReturnType<typeof fetchRewardRules>>;
type CreationBlocked = 'RESTRICTED' | 'UNAVAILABLE';

function orderRuleAvailability(result: RuleList): 'AVAILABLE' | CreationBlocked {
  if (result.kind !== 'OK' || result.data.orderRuleCreationAvailable === undefined)
    return 'UNAVAILABLE';
  return result.data.orderRuleCreationAvailable === true ? 'AVAILABLE' : 'RESTRICTED';
}

export function newRewardRuleSubmission(
  session: WebSession,
  result: RuleList,
):
  | { kind: 'AVAILABLE'; submission: { id: string; replay: string } }
  | { kind: CreationBlocked }
  | null {
  const creator = ruleCreator(session);
  if (!creator) return null;
  const kind = orderRuleAvailability(result);
  if (kind !== 'AVAILABLE') return { kind };
  return {
    kind,
    submission: stamps.mintSubmission(
      session,
      creator.organizationId,
      Date.now(),
      rewardReplayEnv(),
    ),
  };
}

function pointCount(limit: number) {
  return z
    .string()
    .max(String(limit).length)
    .transform(toLatinDigits)
    .pipe(z.string().regex(/^[1-9]\d*$/))
    .transform(Number)
    .pipe(z.int().positive().max(limit));
}

const input = z.strictObject({
  [CSRF_FIELD]: z.string(),
  [SUBMISSION_FIELD]: z.string(),
  [REPLAY_FIELD]: z.string(),
  points: pointCount(maxGrantPoints),
  periodCap: z.union([z.literal(''), pointCount(maxPeriodPoints)]),
  periodType: z.enum(['', 'DAY', 'WEEK', 'MONTH']),
  validFrom: z.string(),
  validTo: z.string(),
});

export type RuleOutcome =
  | { kind: CreationBlocked | 'CREATED' | 'REFUSED' | 'EXPIRED' | 'INVALID' }
  | { kind: 'REJECTED'; message?: string }
  | { kind: 'UNCONFIRMED'; correlationId: string; submissionId: string };

function checkRuleRequest(session: WebSession, form: FormData) {
  const creator = ruleCreator(session);
  if (!creator || !(form instanceof FormData) || !verifyCsrf(session, form).ok)
    return 'REFUSED' as const;
  const submissionId = form.get(SUBMISSION_FIELD);
  if (!isBoundSubmissionId(submissionId, session)) return 'REFUSED' as const;
  const now = Date.now();
  const terms = stamps.terms(
    session,
    form.get(REPLAY_FIELD),
    submissionId,
    creator.organizationId,
    now,
    rewardReplayEnv(),
  );
  if (!terms) return 'REFUSED' as const;
  if (now >= terms.deadline) return 'EXPIRED' as const;

  // Every control is scalar. Never silently collapse duplicates or forward extra fields.
  const entries = Array.from(form.entries());
  if (new Set(form.keys()).size !== entries.length) return 'INVALID' as const;
  const parsed = input.safeParse(Object.fromEntries(entries));
  if (!parsed.success) return 'INVALID' as const;
  const { points, periodCap, periodType } = parsed.data;
  const validFrom = rewardRuleTime(parsed.data.validFrom)?.utc;
  const validTo = rewardRuleTime(parsed.data.validTo)?.utc;
  if (
    !validFrom ||
    (parsed.data.validTo !== '' && !validTo) ||
    (periodCap === '') !== (periodType === '') ||
    (validTo && Date.parse(validTo) <= Date.parse(validFrom))
  )
    return 'INVALID' as const;

  return { creator, submissionId, terms, points, periodCap, periodType, validFrom, validTo };
}

const maxRecoveryLength = 4096;
const recoveryFields = z.record(z.string(), z.string());

export type RuleReview =
  | { kind: 'REFUSED' | 'EXPIRED' | 'INVALID' }
  | { kind: 'READY'; token: string; fields: Record<string, string>; remainingMs: number };

// Read-only. Only the same login, actor and acting organization can recover reviewed terms.
// The original signed replay stamp sets the deadline even when the page minted a fresh form.
export function reviewInactiveOrderRule(
  session: WebSession,
  form: FormData,
  token: string | null,
): RuleReview {
  const creator = ruleCreator(session);
  if (
    !creator ||
    !(form instanceof FormData) ||
    !verifyCsrf(session, form).ok ||
    !isBoundSubmissionId(form.get(SUBMISSION_FIELD), session)
  )
    return { kind: 'REFUSED' };

  const secret = createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        'rasta-web/reward-rule-recovery/v1',
        session.subject,
        session.csrfToken,
        creator.organizationId,
        creator.actor,
      ]),
    )
    .digest('base64url');
  let request = form;
  if (token !== null) {
    if (typeof token !== 'string' || token.length > maxRecoveryLength || !/^[\w-]+$/.test(token))
      return { kind: 'INVALID' };
    const saved = open(token, secret, recoveryFields);
    if (!saved) return { kind: 'INVALID' };
    request = new FormData();
    request.set(CSRF_FIELD, session.csrfToken);
    for (const [name, value] of Object.entries(saved)) request.set(name, value);
  }

  const checked = checkRuleRequest(session, request);
  if (typeof checked === 'string') return { kind: checked };
  const fields = recoveryFields.parse(Object.fromEntries(request));
  delete fields[CSRF_FIELD];
  const sealed = token ?? seal(fields, secret);
  if (sealed.length > maxRecoveryLength) return { kind: 'INVALID' };
  return { kind: 'READY', token: sealed, fields, remainingMs: checked.terms.deadline - Date.now() };
}

export async function createInactiveOrderRule(
  session: WebSession,
  form: FormData,
): Promise<RuleOutcome> {
  const checked = checkRuleRequest(session, form);
  if (typeof checked === 'string') return { kind: checked };
  const { creator, submissionId, terms, points, periodCap, periodType, validFrom, validTo } =
    checked;

  // A signed form can outlive the service policy. Recheck on every attempt, including retries.
  const availability = orderRuleAvailability(await fetchRewardRules(session));
  if (availability !== 'AVAILABLE') return { kind: availability };

  // Omitting organizationId or status would create a global or active rule.
  const body = {
    organizationId: creator.organizationId,
    triggerEvent: 'ORDER_COMPLETED',
    rewardType: 'POINTS',
    status: 'INACTIVE',
    points,
    validFrom,
    ...(validTo && { validTo }),
    ...(periodType && { periodType, periodCap }),
  };
  const result = await writeThroughGateway(session, {
    path: '/v1/rewards/rules',
    body,
    submissionId,
    replayDeadline: terms.deadline,
    mapping: {
      paths: {},
      byCode: {
        // A conflict alone does not establish which rule or dates caused it.
        CONFLICT:
          'ثبت قاعده به دلیل تعارض رد شد. هم‌پوشانی بازهٔ اعتبار را با قواعد موجود بررسی کنید.',
        BUSINESS_RULE_VIOLATION:
          'قاعده با ضوابط پاداش سازگار نیست. بازهٔ اعتبار و مقادیر امتیاز را بررسی کنید.',
      },
    },
    schema: z.object({
      id: z.string().regex(/^RWR_[0-9A-HJKMNP-TV-Z]{26}$/),
      organizationId: z.literal(body.organizationId),
      createdBy: z.literal(creator.actor),
      triggerEvent: z.literal(body.triggerEvent),
      rewardType: z.literal(body.rewardType),
      status: z.literal(body.status),
      points: z.literal(points),
      validFrom: z.literal(body.validFrom),
      validTo: z.literal(body.validTo ?? null),
      periodCap: z.literal(body.periodCap ?? null),
      periodType: z.literal(body.periodType ?? null),
      creditPerPointMinor: z.null(),
      condition: z.null(),
      label: z.null(),
    }),
  });
  if (result.kind === 'UNAVAILABLE' && result.replayWindowClosed) return { kind: 'EXPIRED' };
  if (result.kind === 'CREATED') return { kind: 'CREATED' };
  if (result.kind === 'UNKNOWN_OUTCOME' || result.kind === 'IN_PROGRESS')
    return { kind: 'UNCONFIRMED', correlationId: result.correlationId, submissionId };
  if (result.kind === 'INVALID' && result.message)
    return { kind: 'REJECTED', message: result.message };
  return { kind: 'REJECTED' };
}

const recognitionStamps = replayStamps('recognition-rule-create/v1');

export function newRecognitionSubmission(
  session: WebSession,
  rules: RuleList,
  history: Awaited<ReturnType<typeof fetchRecognitionRules>>,
): { id: string; replay: string; expectedCurrentVersion: number } | null {
  const creator = ruleCreator(session);
  if (
    !creator ||
    rules.kind !== 'OK' ||
    rules.data.grantsAvailable !== true ||
    history.kind !== 'OK'
  )
    return null;
  const version = history.data.items[0]?.version ?? null;
  return {
    ...recognitionStamps.mintSubmission(
      session,
      creator.organizationId,
      Date.now(),
      rewardReplayEnv(),
      version,
    ),
    expectedCurrentVersion: version ?? 0,
  };
}

const unsigned = z
  .string()
  .max(10)
  .transform(toLatinDigits)
  .pipe(z.string().regex(/^\d+$/))
  .transform(Number)
  .pipe(z.int32().nonnegative());
const counts = z.object({
  levels: unsigned.pipe(z.number().max(maxLevels)),
  badges: unsigned.pipe(z.number().max(maxBadges)),
});
const recognitionInput = z
  .object({
    basis: recognitionBasis,
    levels: z.array(z.object({ name: recognitionTerm.shape.name, threshold: unsigned })),
    badges: z.array(
      z.object({ name: recognitionTerm.shape.name, threshold: unsigned, code: badge.shape.code }),
    ),
  })
  .refine(
    ({ levels, badges }) =>
      levels.length + badges.length > 0 &&
      new Set(levels.map((item) => item.name)).size === levels.length &&
      new Set(badges.map((item) => item.code)).size === badges.length &&
      levels.every(({ threshold }, i) => i === 0 || threshold > levels[i - 1]!.threshold),
  );

function recognitionFields(form: FormData) {
  const fields = new Map(form.entries());
  if (fields.size !== Array.from(form.keys()).length) return null;
  const take = (key: string): FormDataEntryValue | undefined => {
    const value = fields.get(key);
    fields.delete(key);
    return value;
  };
  for (const key of [CSRF_FIELD, SUBMISSION_FIELD, REPLAY_FIELD, 'expectedCurrentVersion'])
    fields.delete(key);
  const sizes = counts.safeParse({ levels: take('levels'), badges: take('badges') });
  if (!sizes.success) return null;
  const parsed = recognitionInput.safeParse({
    basis: take('basis'),
    levels: Array.from({ length: sizes.data.levels }, (_, i) => ({
      name: take(`levels.${i}.name`),
      threshold: take(`levels.${i}.threshold`),
    })),
    badges: Array.from({ length: sizes.data.badges }, (_, i) => ({
      code: take(`badges.${i}.code`),
      name: take(`badges.${i}.name`),
      threshold: take(`badges.${i}.threshold`),
    })),
  });
  return fields.size === 0 && parsed.success ? parsed.data : null;
}

export type RecognitionOutcome =
  | 'CREATED'
  | 'INVALID'
  | 'REFUSED'
  | 'EXPIRED'
  | 'STALE'
  | 'UNCONFIRMED'
  | 'UNAVAILABLE'
  | 'REJECTED';
const staleRecognition = 'نسخهٔ جاری تغییر کرده است.';

export async function createRecognitionRule(
  session: WebSession,
  form: FormData,
): Promise<RecognitionOutcome> {
  const creator = ruleCreator(session);
  if (!creator || !(form instanceof FormData) || !verifyCsrf(session, form).ok) return 'REFUSED';
  const submissionId = form.get(SUBMISSION_FIELD);
  if (!isBoundSubmissionId(submissionId, session)) return 'REFUSED';
  const now = Date.now();
  const terms = recognitionStamps.terms(
    session,
    form.get(REPLAY_FIELD),
    submissionId,
    creator.organizationId,
    now,
    rewardReplayEnv(),
  );
  if (!terms) return 'REFUSED';
  if (now >= terms.deadline) return 'EXPIRED';
  const expectedCurrentVersion = terms.version ?? 0;
  if (form.get('expectedCurrentVersion') !== String(expectedCurrentVersion)) return 'REFUSED';
  const definition = recognitionFields(form);
  if (!definition) return 'INVALID';

  // Recheck policy, but leave version comparison to the service after idempotent replay.
  const rules = await fetchRewardRules(session);
  if (rules.kind !== 'OK' || rules.data.grantsAvailable !== true) return 'UNAVAILABLE';
  const result = await writeThroughGateway(session, {
    path: recognitionPath,
    body: { expectedCurrentVersion, ...definition },
    submissionId,
    replayDeadline: terms.deadline,
    mapping: { paths: {}, byCode: { OPTIMISTIC_LOCK_FAILED: staleRecognition } },
    schema: z.strictObject({
      id: z.string().regex(/^RCR_[0-9A-HJKMNP-TV-Z]{26}$/),
      createdAt: utcInstant,
      createdBy: z.literal(creator.actor),
      version: z.literal(expectedCurrentVersion + 1),
      label: z.null(),
      basis: z.literal(definition.basis),
      levels: z.array(z.unknown()).refine((rows) =>
        isDeepStrictEqual(
          rows,
          definition.levels.map((row, i) => ({ ...row, rank: i + 1 })),
        ),
      ),
      badges: z.array(z.unknown()).refine((rows) => isDeepStrictEqual(rows, definition.badges)),
    }),
  });
  if (result.kind === 'CREATED') return 'CREATED';
  if (result.kind === 'UNKNOWN_OUTCOME' || result.kind === 'IN_PROGRESS') return 'UNCONFIRMED';
  if (result.kind === 'UNAVAILABLE' && result.replayWindowClosed) return 'EXPIRED';
  if (result.kind === 'INVALID' && result.message === staleRecognition) return 'STALE';
  return result.kind === 'FORBIDDEN' ? 'REFUSED' : 'REJECTED';
}
