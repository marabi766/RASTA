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
import type { WebSession } from './session';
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
  return z.object({ items: z.array(rule) });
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

export function newRewardRuleSubmission(
  session: WebSession,
): { id: string; replay: string } | null {
  const creator = ruleCreator(session);
  return creator
    ? stamps.mintSubmission(session, creator.organizationId, Date.now(), rewardReplayEnv())
    : null;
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
  'CREATED' | 'UNCONFIRMED' | 'REFUSED' | 'EXPIRED' | 'INVALID' | 'REJECTED';

export async function createInactiveOrderRule(
  session: WebSession,
  form: FormData,
): Promise<RuleOutcome> {
  const creator = ruleCreator(session);
  if (!creator || !(form instanceof FormData) || !verifyCsrf(session, form).ok) return 'REFUSED';
  const submissionId = form.get(SUBMISSION_FIELD);
  if (!isBoundSubmissionId(submissionId, session)) return 'REFUSED';
  const now = Date.now();
  const terms = stamps.terms(
    session,
    form.get(REPLAY_FIELD),
    submissionId,
    creator.organizationId,
    now,
    rewardReplayEnv(),
  );
  if (!terms) return 'REFUSED';
  if (now >= terms.deadline) return 'EXPIRED';

  // Every control is scalar. Never silently collapse duplicates or forward extra fields.
  const entries = Array.from(form.entries());
  if (new Set(form.keys()).size !== entries.length) return 'INVALID';
  const parsed = input.safeParse(Object.fromEntries(entries));
  if (!parsed.success) return 'INVALID';
  const { points, periodCap, periodType } = parsed.data;
  const validFrom = rewardRuleTime(parsed.data.validFrom)?.utc;
  const validTo = rewardRuleTime(parsed.data.validTo)?.utc;
  if (
    !validFrom ||
    (parsed.data.validTo !== '' && !validTo) ||
    (periodCap === '') !== (periodType === '') ||
    (validTo && Date.parse(validTo) <= Date.parse(validFrom))
  )
    return 'INVALID';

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
    mapping: { paths: {} },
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
  if (result.kind === 'UNAVAILABLE' && result.replayWindowClosed) return 'EXPIRED';
  if (result.kind === 'CREATED') return 'CREATED';
  if (result.kind === 'UNKNOWN_OUTCOME' || result.kind === 'IN_PROGRESS') return 'UNCONFIRMED';
  return 'REJECTED';
}
