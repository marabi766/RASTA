import { createHmac } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { TZDate } from '@date-fns/tz';
import { CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { DISPLAY_TIME_ZONE, toLatinDigits } from '@/lib/format';
import { verifyCsrf } from './csrf';
import { webServerEnv } from './env';
import { replayStamps, type ReplayEnv } from './replay-stamp';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, submissionBinding } from './submission';
import { localDateTimeToIso } from './usage';
import { writeThroughGateway, type WriteResult } from './write';
import { z } from 'zod';
import { readFromGateway, type ReadResult } from './assets';
import { utcInstant } from './instant';
import { tokenPerson } from './realm-roles';
import {
  matchesParticipationScore,
  participationPreviewScore,
  participationRulesSchema,
  rewardsEnabled,
} from './rewards';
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

const ruleId = z.string().regex(/^RWR_[0-9A-HJKMNP-TV-Z]{26}$/);
const maxRuleLabel = 200;
const ruleWindow = {
  points: z.int().positive().max(maxGrantPoints),
  periodCap: z.int().positive().max(maxPeriodPoints).nullable(),
  periodType: z.enum(['DAY', 'WEEK', 'MONTH']).nullable(),
  validFrom: utcInstant,
  validTo: utcInstant.nullable(),
};

// Keep identifiers, actor names and conditions out of the client form and the public list.
function editTag(parts: unknown[]): string {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(JSON.stringify(['rasta-web/order-rule-edit/v1', ...parts]))
    .digest('base64url');
}

const purchaseDraft = z.object({
  ...ruleWindow,
  id: ruleId,
  organizationId: z.string().min(1),
  triggerEvent: z.literal('ORDER_COMPLETED'),
  rewardType: z.literal('POINTS'),
  creditPerPointMinor: z.null(),
  condition: z.record(z.string(), z.unknown()).nullable(),
  status: z.literal('INACTIVE'),
  label: z.string().max(maxRuleLabel).nullable(),
  updatedAt: utcInstant,
  updatedBy: z.string().min(1),
});

function draftTerms(draft: z.infer<typeof purchaseDraft>): string {
  return editTag([
    'terms',
    draft.id,
    draft.organizationId,
    draft.points,
    draft.periodCap,
    draft.periodType,
    draft.validFrom,
    draft.condition,
  ]);
}

function rulesFor(organizationId: string, includeDrafts: boolean) {
  const rule = z
    .object({
      organizationId: z.literal(organizationId).nullable(),
      triggerEvent: z.enum(['USAGE_RECORDED', 'MAINTENANCE_COMPLETED', 'ORDER_COMPLETED']),
      status: z.enum(['ACTIVE', 'INACTIVE']),
      ...ruleWindow,
    })
    .refine(({ periodCap, periodType }) => (periodCap === null) === (periodType === null))
    .refine(
      ({ validFrom, validTo }) => validTo === null || Date.parse(validFrom) < Date.parse(validTo),
    )
    .transform(({ organizationId: owner, ...fields }) => ({ ...fields, platform: owner === null }))
    .and(
      z.unknown().transform((raw) => ({
        rowId: z.object({ id: ruleId }).safeParse(raw).data?.id,
        candidate: includeDrafts ? purchaseDraft.safeParse(raw).data : undefined,
      })),
    );
  return z.object({
    items: z.array(rule),
    grantsAvailable: capability,
    purchasePostingAvailable: capability,
    purchaseTriggerAvailable: capability,
    orderRuleCreationAvailable: capability,
  });
}

function ruleListView(
  { items, ...flags }: z.infer<ReturnType<typeof rulesFor>>,
  session: WebSession,
  creator: ReturnType<typeof ruleCreator>,
) {
  // Only the purchase-draft write path rechecks inactive, non-monetary tenant scope
  // under the service lock. A legacy or ambiguous capability stays read-only here.
  const editable =
    creator && flags.grantsAvailable === false && flags.orderRuleCreationAvailable === true;
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { rowId } of items) {
    if (!rowId) continue;
    if (seen.has(rowId)) duplicates.add(rowId);
    seen.add(rowId);
  }
  return {
    ...flags,
    items: items.map(({ rowId, candidate, ...fields }) => {
      if (!editable || !creator || !candidate || !rowId || duplicates.has(rowId))
        return { ...fields, draft: undefined };
      const { id, label, validTo, updatedAt, updatedBy } = candidate;
      const terms = draftTerms(candidate);
      const binding = editTag([
        'draft',
        session.subject,
        session.csrfToken,
        creator.actor,
        creator.organizationId,
        id,
      ]);
      const revision = editTag(['revision', terms, updatedAt, updatedBy, label, validTo]);
      return {
        ...fields,
        draft: {
          id,
          binding,
          revision,
          terms,
          label,
          validTo,
          byActor: updatedBy === creator.actor,
        },
      };
    }),
  };
}

const rulesPath = '/v1/rewards/rules';

// The personal history contract does not expose this capability. Only accept it
// from an authorized rules read, without preparing any draft actions.
export async function fetchPurchasePostingAvailability(
  session: WebSession,
): Promise<boolean | undefined> {
  const organizationId = ruleOrganization(session);
  if (!organizationId) return undefined;
  const rules = await readFromGateway(session, rulesPath, rulesFor(organizationId, false));
  return rules.kind === 'OK' ? rules.data.purchasePostingAvailable : undefined;
}

export async function fetchRewardRules(
  session: WebSession,
): Promise<ReadResult<ReturnType<typeof ruleListView>>> {
  const organizationId = ruleOrganization(session);
  if (!organizationId) return { kind: 'FORBIDDEN' };
  const creator = ruleCreator(session);
  const rules = await readFromGateway(session, rulesPath, rulesFor(organizationId, !!creator));
  return rules.kind === 'OK'
    ? { kind: 'OK', data: ruleListView(rules.data, session, creator) }
    : rules;
}

const participationPath = '/v1/rewards/participation-rules';

export async function fetchParticipationRules(
  session: WebSession,
): Promise<ReadResult<z.infer<typeof participationRulesSchema>>> {
  if (!canReadRewardRules(session)) return { kind: 'FORBIDDEN' };
  return readFromGateway(session, participationPath, participationRulesSchema);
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
      .refine((badges) => new Set(badges.map(({ code }) => code)).size === badges.length),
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
const recognitionHistory = z.object({
  ...platformOnly,
  // The first version is in force. Reject ambiguous histories instead of sorting them.
  items: z.array(recognitionVersion).refine((items) =>
    items.every(({ version }, i) => {
      const previous = items[i - 1];
      return !previous || previous.version > version;
    }),
  ),
});

type RecognitionTerm = { name: string; threshold: number };

function publicTerm({ name, threshold }: RecognitionTerm): RecognitionTerm {
  return { name, threshold };
}

// Match badges by code on the server. Never send existing codes in the history or the diff.
function recognitionListView({ items }: z.infer<typeof recognitionHistory>) {
  return {
    items: items.map(({ badges, ...rule }) => ({ ...rule, badges: badges.map(publicTerm) })),
  };
}

export async function fetchRecognitionRules(
  session: WebSession,
): Promise<ReadResult<ReturnType<typeof recognitionListView>>> {
  if (!canReadRewardRules(session)) return { kind: 'FORBIDDEN' };
  const history = await readFromGateway(session, recognitionPath, recognitionHistory);
  return history.kind === 'OK' ? { kind: 'OK', data: recognitionListView(history.data) } : history;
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

export type OrderRuleTerms = Pick<z.infer<typeof purchaseDraft>, keyof typeof ruleWindow>;

export type RuleReview =
  | { kind: 'REFUSED' | 'EXPIRED' | 'INVALID' }
  | {
      kind: 'READY';
      token: string;
      fields: Record<string, string>;
      remainingMs: number;
      draft: OrderRuleTerms;
    };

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
  // Compare the same normalized Tehran instants and integer terms that creation accepts.
  const { points, periodCap, periodType, validFrom, validTo } = checked;
  return {
    kind: 'READY',
    token: sealed,
    fields,
    remainingMs: checked.terms.deadline - Date.now(),
    draft: {
      points,
      periodCap: periodCap === '' ? null : periodCap,
      periodType: periodType === '' ? null : periodType,
      validFrom,
      validTo: validTo ?? null,
    },
  };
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
      id: ruleId,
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
  return versionSubmission(session, rules, history, recognitionStamps);
}

const participationStamps = replayStamps('participation-rule-create/v1');

// Remount the editor and reject old preview requests if the login maps to a different
// platform user. Neither the React key nor the readable replay stamp exposes that ID.
export function rewardRuleFormScope(session: WebSession): string {
  return recognitionTag(
    'form',
    submissionBinding(session).session,
    tokenPerson(session.accessToken)?.actorId,
  );
}

export function newParticipationSubmission(
  session: WebSession,
  rules: RuleList,
  history: Awaited<ReturnType<typeof fetchParticipationRules>>,
): { id: string; replay: string; expectedCurrentVersion: number } | null {
  return versionSubmission(session, rules, history, participationStamps);
}

function versionSubmission(
  session: WebSession,
  rules: RuleList,
  history: Awaited<ReturnType<typeof fetchRecognitionRules | typeof fetchParticipationRules>>,
  versionStamps: typeof recognitionStamps,
) {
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
    ...versionStamps.mintSubmission(
      session,
      rewardRuleFormScope(session),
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
const staleVersion = 'نسخهٔ جاری تغییر کرده است.';

function checkVersion(
  session: WebSession,
  form: FormData,
  versionStamps: typeof recognitionStamps,
  hasSealedReview = false,
) {
  const creator = ruleCreator(session);
  if (!creator || !(form instanceof FormData) || !verifyCsrf(session, form).ok)
    return 'REFUSED' as const;
  const submissionId = form.get(SUBMISSION_FIELD);
  if (!isBoundSubmissionId(submissionId, session)) return 'REFUSED' as const;
  const now = Date.now();
  const readTerms = (target: string) =>
    versionStamps.terms(
      session,
      form.get(REPLAY_FIELD),
      submissionId,
      target,
      now,
      rewardReplayEnv(),
    );
  // An outstanding pre-preview retry still has to prove its actor-bound review before any read.
  const terms =
    readTerms(rewardRuleFormScope(session)) ??
    (hasSealedReview ? readTerms(creator.organizationId) : null);
  if (!terms) return 'REFUSED' as const;
  if (now >= terms.deadline) return 'EXPIRED' as const;
  const expectedCurrentVersion = terms.version ?? 0;
  if (form.get('expectedCurrentVersion') !== String(expectedCurrentVersion))
    return 'REFUSED' as const;
  return { creator, submissionId, terms, expectedCurrentVersion };
}

function versionOutcome(result: WriteResult<unknown, string>): RecognitionOutcome {
  if (result.kind === 'CREATED') return 'CREATED';
  if (result.kind === 'UNKNOWN_OUTCOME' || result.kind === 'IN_PROGRESS') return 'UNCONFIRMED';
  if (result.kind === 'UNAVAILABLE' && result.replayWindowClosed) return 'EXPIRED';
  if (result.kind === 'INVALID' && result.message === staleVersion) return 'STALE';
  return result.kind === 'FORBIDDEN' ? 'REFUSED' : 'REJECTED';
}

type PurchaseDraft = NonNullable<
  Extract<RuleList, { kind: 'OK' }>['data']['items'][number]['draft']
>;
const editStamps = replayStamps('reward-rule-edit/v1');
const editValues = z.strictObject({
  label: purchaseDraft.shape.label,
  validTo: purchaseDraft.shape.validTo,
});
const editReference = z.strictObject({
  [CSRF_FIELD]: z.string(),
  binding: z.string().regex(/^[\w-]{43}$/),
});
const editKey = {
  revision: editReference.shape.binding,
  [SUBMISSION_FIELD]: z.string(),
  [REPLAY_FIELD]: z.string(),
};
const editInput = editReference.extend({
  ...editKey,
  label: z.string().max(maxRuleLabel),
  endMode: z.enum(['KEEP', 'SET', 'CLEAR']),
  validTo: z.string().optional(),
});
const reviewedEdit = z.strictObject({
  ...editKey,
  terms: z.string(),
  before: editValues,
  after: editValues,
});
// Allow two escaped labels, the original signed stamp and the authenticated envelope.
const maxEditRecoveryLength = 2 * maxRecoveryLength;

export type OrderRuleEdit = z.infer<typeof editValues> & {
  binding: string;
  revision: string;
  submission: { id: string; replay: string };
};
type EditBlocked = 'REFUSED' | 'UNAVAILABLE' | 'EXPIRED' | 'INVALID' | 'STALE';
export type OrderRuleEditReview =
  | { kind: EditBlocked }
  | {
      kind: 'READY';
      token: string;
      before: z.infer<typeof editValues>;
      after: z.infer<typeof editValues>;
    };
export type OrderRuleEditOutcome = { kind: EditBlocked | 'REJECTED' | 'UNCONFIRMED' | 'SAVED' };

function editTarget(session: WebSession, binding: string, revision: string): string {
  return editTag(['request', tokenPerson(session.accessToken)?.actorId, binding, revision]);
}

export function newOrderRuleEdit(session: WebSession, draft: PurchaseDraft): OrderRuleEdit {
  const { binding, revision, label, validTo } = draft;
  return {
    binding,
    revision,
    label,
    validTo,
    submission: editStamps.mintSubmission(
      session,
      editTarget(session, binding, revision),
      Date.now(),
      rewardReplayEnv(),
    ),
  };
}

function proposedEdit(input: z.infer<typeof editInput>, draft: PurchaseDraft) {
  if ((input.endMode === 'SET') !== (input.validTo !== undefined)) return null;
  let validTo = draft.validTo;
  if (input.endMode === 'SET') {
    const time = rewardRuleTime(input.validTo ?? '');
    if (!time) return null;
    validTo = time.utc;
  } else if (input.endMode === 'CLEAR') {
    if (validTo === null) return null;
    validTo = null;
  }
  const label =
    input.label === draft.label
      ? draft.label
      : input.label.trim() || (draft.label === null ? null : '');
  if (label === draft.label && validTo === draft.validTo) return null;
  return {
    [SUBMISSION_FIELD]: input[SUBMISSION_FIELD],
    [REPLAY_FIELD]: input[REPLAY_FIELD],
    revision: input.revision,
    terms: draft.terms,
    before: { label: draft.label, validTo: draft.validTo },
    after: { label, validTo },
  };
}

// Confirmation accepts only the encrypted review and a fresh CSRF check. Re-read the
// tenant list on every attempt, including recovery after a lost response.
async function checkedOrderRuleEdit(session: WebSession, form: FormData, token: string | null) {
  const creator = ruleCreator(session);
  if (!creator || !(form instanceof FormData) || !verifyCsrf(session, form).ok)
    return 'REFUSED' as const;
  const fields = Object.fromEntries(form);
  if (Object.keys(fields).length !== Array.from(form.keys()).length) return 'INVALID' as const;
  const input = token === null ? editInput.safeParse(fields).data : null;
  const reference = token === null ? input : editReference.safeParse(fields).data;
  if (!reference) return 'INVALID' as const;
  const { binding } = reference;
  const secret = editTag([
    'review',
    session.subject,
    session.csrfToken,
    creator.actor,
    creator.organizationId,
    binding,
  ]);
  const saved =
    token !== null &&
    typeof token === 'string' &&
    token.length <= maxEditRecoveryLength &&
    /^[\w-]+$/.test(token)
      ? open(token, secret, reviewedEdit)
      : null;
  const key = input ?? saved;
  if (!key || !isBoundSubmissionId(key[SUBMISSION_FIELD], session)) return 'REFUSED' as const;
  const stamp = editStamps.terms(
    session,
    key[REPLAY_FIELD],
    key[SUBMISSION_FIELD],
    editTarget(session, binding, key.revision),
    Date.now(),
    rewardReplayEnv(),
  );
  if (!stamp) return 'REFUSED' as const;
  if (Date.now() >= stamp.deadline) return 'EXPIRED' as const;

  const rules = await fetchRewardRules(session);
  if (rules.kind === 'FORBIDDEN') return 'REFUSED' as const;
  if (rules.kind !== 'OK') return 'UNAVAILABLE' as const;
  const row = rules.data.items.find(({ draft }) => draft?.binding === binding);
  if (!row?.draft) return 'REFUSED' as const;
  const draft = row.draft;
  const now = Date.now();
  if (now >= stamp.deadline) return 'EXPIRED' as const;
  if (input && key.revision !== draft.revision) return 'STALE' as const;
  const review = input ? proposedEdit(input, draft) : saved;
  if (!review) return 'INVALID' as const;
  const { before, after } = review;
  // A committed PATCH may have changed the revision. Only the exact reviewed result
  // by this actor may be replayed, and only the keyed receipt can confirm it.
  const applied =
    saved &&
    draft.byActor &&
    draft.terms === review.terms &&
    draft.label === after.label &&
    draft.validTo === after.validTo;
  if (!applied && review.revision !== draft.revision) return 'STALE' as const;
  if (
    !applied &&
    before.validTo !== after.validTo &&
    ((before.validTo !== null && Date.parse(before.validTo) <= now) ||
      (after.validTo !== null &&
        (Date.parse(after.validTo) < now ||
          Date.parse(after.validTo) <= Date.parse(row.validFrom))))
  )
    return 'INVALID' as const;
  return { creator, draft, review, secret, deadline: stamp.deadline };
}

export async function reviewOrderRuleEdit(
  session: WebSession,
  form: FormData,
  token: string | null,
): Promise<OrderRuleEditReview> {
  const checked = await checkedOrderRuleEdit(session, form, token);
  if (typeof checked === 'string') return { kind: checked };
  const { review, secret } = checked;
  const sealed = token ?? seal(review, secret);
  if (sealed.length > maxEditRecoveryLength) return { kind: 'INVALID' };
  return {
    kind: 'READY',
    token: sealed,
    before: review.before,
    after: review.after,
  };
}

export async function saveOrderRuleEdit(
  session: WebSession,
  form: FormData,
  token: string,
): Promise<OrderRuleEditOutcome> {
  if (typeof token !== 'string') return { kind: 'REFUSED' };
  const checked = await checkedOrderRuleEdit(session, form, token);
  if (typeof checked === 'string') return { kind: checked };
  const { creator, draft, review, deadline } = checked;
  const { before, after } = review;
  const result = await writeThroughGateway(session, {
    method: 'PATCH',
    path: `/v1/rewards/rules/${draft.id}`,
    body: {
      ...(before.label !== after.label && { label: after.label }),
      ...(before.validTo !== after.validTo && { validTo: after.validTo }),
    },
    submissionId: review[SUBMISSION_FIELD],
    replayDeadline: deadline,
    mapping: { paths: {} },
    schema: purchaseDraft.refine(
      (receipt) =>
        receipt.organizationId === creator.organizationId &&
        receipt.id === draft.id &&
        receipt.updatedBy === creator.actor &&
        draftTerms(receipt) === review.terms &&
        receipt.label === after.label &&
        receipt.validTo === after.validTo,
    ),
  });
  const outcome = versionOutcome(result);
  return { kind: outcome === 'CREATED' ? 'SAVED' : outcome };
}

function compareTerms<T extends RecognitionTerm>(
  proposed: T[],
  current: T[],
  key: (row: T) => string,
) {
  const remaining = new Map(current.map((row) => [key(row), publicTerm(row)]));
  const items = proposed.map((row) => {
    const id = key(row);
    const previous = remaining.get(id) ?? null;
    remaining.delete(id);
    return { ...row, previous };
  });
  return { items, removed: [...remaining.values()] };
}

function recognitionComparison(
  definition: z.infer<typeof recognitionInput>,
  current: z.infer<typeof recognitionVersion> | undefined,
) {
  return {
    basis: definition.basis,
    currentBasis: current?.basis ?? null,
    levels: compareTerms(definition.levels, current?.levels ?? [], (row) => row.name),
    badges: compareTerms(definition.badges, current?.badges ?? [], (row) => row.code),
  };
}

export type RecognitionReview = { kind: 'READY'; token: string } & ReturnType<
  typeof recognitionComparison
>;

async function currentRecognitionRule(
  session: WebSession,
): Promise<z.infer<typeof recognitionVersion> | undefined | 'UNAVAILABLE'> {
  const rules = await fetchRewardRules(session);
  if (rules.kind !== 'OK' || rules.data.grantsAvailable !== true) return 'UNAVAILABLE';
  const history = await readFromGateway(session, recognitionPath, recognitionHistory);
  return history.kind === 'OK' ? history.data.items[0] : 'UNAVAILABLE';
}

const noCurrentRule = z.strictObject({
  status: z.literal('NO_RULE'),
  basis: z.null(),
  level: z.null(),
  badges: z.tuple([]),
});
const previewStanding = z.discriminatedUnion('status', [
  noCurrentRule.extend({
    status: z.literal('NO_BASIS'),
    basis: z.strictObject({
      kind: z.literal('PARTICIPATION_SCORE'),
      value: z.null(),
      participationRuleVersion: z.null(),
    }),
  }),
  z.strictObject({
    status: z.literal('EVALUATED'),
    basis: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('PARTICIPATION_SCORE'),
        value: z.int32().nonnegative(),
        participationRuleVersion: z.int32().positive(),
      }),
      z.strictObject({
        kind: z.literal('REWARD_POINTS_CUMULATIVE'),
        value: z.int32().nonnegative(),
        participationRuleVersion: z.null(),
      }),
    ]),
    level: level.strict().nullable(),
    badges: z.array(badge.strict()).max(maxBadges),
  }),
]);
type PreviewStanding = z.infer<typeof previewStanding> | z.infer<typeof noCurrentRule>;

// Verify the service's answer against the exact two definitions. Never infer a missing award
// or fill in a missing basis from another read.
function matchesStanding(
  standing: PreviewStanding,
  rule: z.infer<typeof recognitionInput> | undefined,
): boolean {
  if (!rule) return standing.status === 'NO_RULE';
  if (standing.status === 'NO_RULE' || standing.basis.kind !== rule.basis) return false;
  if (standing.status === 'NO_BASIS') return true;
  const attained = (item: RecognitionTerm): boolean => item.threshold <= standing.basis.value;
  const levels = rule.levels.filter(attained);
  return (
    isDeepStrictEqual(
      standing.level,
      levels.length ? { ...levels.at(-1), rank: levels.length } : null,
    ) && isDeepStrictEqual(standing.badges, rule.badges.filter(attained))
  );
}

type DisplayStanding =
  | { status: 'NO_RULE' }
  | { status: 'NO_BASIS' }
  | {
      status: 'EVALUATED';
      basis: Extract<PreviewStanding, { status: 'EVALUATED' }>['basis'];
      level: RecognitionTerm | null;
      badges: RecognitionTerm[];
    };

function publicStanding(standing: PreviewStanding): DisplayStanding {
  if (standing.status !== 'EVALUATED') return { status: standing.status };
  return {
    status: standing.status,
    basis: standing.basis,
    level: standing.level && publicTerm(standing.level),
    badges: standing.badges.map(publicTerm),
  };
}

export type RecognitionPreview =
  | { kind: 'INVALID' | 'REFUSED' | 'EXPIRED' | 'STALE' | 'UNAVAILABLE' }
  | {
      kind: 'PREVIEW';
      asOf: string;
      currentVersion: number;
      current: DisplayStanding;
      proposed: DisplayStanding;
    };

export async function previewRecognitionRule(
  session: WebSession,
  form: FormData,
): Promise<RecognitionPreview> {
  const checked = checkVersion(session, form, recognitionStamps);
  if (typeof checked === 'string') return { kind: checked };
  const { creator, terms, expectedCurrentVersion } = checked;
  const definition = recognitionFields(form);
  if (!definition) return { kind: 'INVALID' };
  const current = await currentRecognitionRule(session);
  if (current === 'UNAVAILABLE') return { kind: current };
  if ((current?.version ?? 0) !== expectedCurrentVersion) return { kind: 'STALE' };
  if (Date.now() >= terms.deadline) return { kind: 'EXPIRED' };

  // This POST is a private read. It must neither spend the creation key nor mint a review.
  const reply = await writeThroughGateway(session, {
    path: recognitionPath + '/preview',
    method: 'POST',
    idempotency: 'NONE',
    body: { expectedCurrentVersion, ...definition },
    mapping: { paths: {}, byCode: { OPTIMISTIC_LOCK_FAILED: staleVersion } },
    schema: z
      .strictObject({
        previewOnly: z.literal(true),
        organizationId: z.literal(creator.organizationId),
        userId: z.literal(creator.actor),
        asOf: utcInstant,
        currentVersion: z.literal(expectedCurrentVersion),
        current: z.union([noCurrentRule, previewStanding]),
        proposed: previewStanding,
      })
      .refine(
        (data) =>
          matchesStanding(data.current, current) &&
          matchesStanding(data.proposed, definition) &&
          (data.current.basis?.kind !== data.proposed.basis.kind ||
            isDeepStrictEqual(data.current.basis, data.proposed.basis)),
      ),
  });
  if (reply.kind === 'INVALID' && reply.message === staleVersion) return { kind: 'STALE' };
  if (reply.kind === 'FORBIDDEN' || (reply.kind === 'UNAVAILABLE' && reply.status === 401))
    return { kind: 'REFUSED' };
  if (reply.kind !== 'CREATED') return { kind: 'UNAVAILABLE' };
  if (Date.now() >= terms.deadline) return { kind: 'EXPIRED' };
  return {
    kind: 'PREVIEW',
    asOf: reply.data.asOf,
    currentVersion: reply.data.currentVersion,
    current: publicStanding(reply.data.current),
    proposed: publicStanding(reply.data.proposed),
  };
}

const recognitionPurpose = 'recognition-rule-review/v1';
const recognitionProof = z.object({ request: z.string(), current: z.string() });
const millisecondsPerSecond = 1000;

// The signed payload is readable and bounded. Include only keyed digests, even for large lists.
function recognitionTag(...parts: unknown[]): string {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(JSON.stringify([recognitionPurpose, ...parts]))
    .digest('base64url');
}

export async function reviewOrCreateRecognitionRule(
  session: WebSession,
  form: FormData,
  token: string | null,
): Promise<RecognitionOutcome | RecognitionReview> {
  const checked = checkVersion(session, form, recognitionStamps, token !== null);
  if (typeof checked === 'string') return checked;
  const { creator, submissionId, terms, expectedCurrentVersion } = checked;
  const definition = recognitionFields(form);
  if (!definition) return 'INVALID';

  const request = recognitionTag(
    'request',
    creator.actor,
    submissionId,
    form.get(REPLAY_FIELD),
    expectedCurrentVersion,
    definition,
  );
  const saved =
    token === null ? null : verifyPayload(session, recognitionPurpose, token, recognitionProof);
  if (token !== null && saved?.request !== request) return 'REFUSED';

  const current = await currentRecognitionRule(session);
  if (current === 'UNAVAILABLE') return current;
  const revision = recognitionTag('current', submissionId, current ?? null);
  if ((current?.version ?? 0) !== expectedCurrentVersion || (saved && saved.current !== revision))
    return 'STALE';
  const now = Date.now();
  if (now >= terms.deadline) return 'EXPIRED';
  if (!saved) {
    const ttl =
      Math.ceil(terms.deadline / millisecondsPerSecond) - Math.floor(now / millisecondsPerSecond);
    return {
      kind: 'READY',
      token: signPayload(session, recognitionPurpose, { request, current: revision }, ttl, now),
      ...recognitionComparison(definition, current),
    };
  }

  // The service still checks the version atomically and owns idempotent replay.
  const result = await writeThroughGateway(session, {
    path: recognitionPath,
    body: { expectedCurrentVersion, ...definition },
    submissionId,
    replayDeadline: terms.deadline,
    mapping: { paths: {}, byCode: { OPTIMISTIC_LOCK_FAILED: staleVersion } },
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
  return versionOutcome(result);
}

// ADR-047. Neither a missing cap nor a missing event is an implicit choice.
const countingMode = z.enum(['EXCLUDED', 'UNLIMITED', 'CAPPED']);
const weight = pointCount(1000);
const cap = pointCount(100_000);
const participationInput = z.strictObject({
  [CSRF_FIELD]: z.string(),
  [SUBMISSION_FIELD]: z.string(),
  [REPLAY_FIELD]: z.string(),
  expectedCurrentVersion: z.string(),
  windowDays: pointCount(366),
  usage: countingMode,
  usageWeight: weight.optional(),
  usageCap: cap.optional(),
  maintenance: countingMode,
  maintenanceWeight: weight.optional(),
  maintenanceCap: cap.optional(),
});

const participationEvents = {
  usage: 'USAGE_RECORDED',
  maintenance: 'MAINTENANCE_COMPLETED',
} as const;
type Contribution = {
  triggerEvent: (typeof participationEvents)[keyof typeof participationEvents];
  weight: number;
  maxPerWindow?: number;
};

export type ParticipationReview =
  | {
      kind: 'READY';
      token: string;
      expectedCurrentVersion: number;
      windowDays: number;
      contributions: Contribution[];
    }
  | { kind: 'INVALID' | 'REFUSED' | 'EXPIRED' };

function participationFields(request: FormData) {
  const fields = Object.fromEntries(request);
  if (Object.keys(fields).length !== [...request.keys()].length) return 'INVALID' as const;
  const parsed = participationInput.safeParse(fields);
  if (!parsed.success) return 'INVALID' as const;
  const data = parsed.data;
  const contributions: Contribution[] = [];
  for (const key of ['usage', 'maintenance'] as const) {
    const mode = data[key];
    const value = data[`${key}Weight`];
    const limit = data[`${key}Cap`];
    if (
      (mode === 'CAPPED') !== (limit !== undefined) ||
      (mode === 'EXCLUDED') !== (value === undefined)
    )
      return 'INVALID' as const;
    if (value !== undefined)
      contributions.push({
        triggerEvent: participationEvents[key],
        weight: value,
        ...(limit !== undefined && { maxPerWindow: limit }),
      });
  }
  if (!contributions.length) return 'INVALID' as const;
  return { fields, definition: { windowDays: data.windowDays, contributions } };
}

const noParticipationRule = z.strictObject({
  status: z.literal('NO_RULE'),
  score: z.null(),
  window: z.null(),
  breakdown: z.tuple([]),
});
type PreviewScore = z.infer<typeof participationPreviewScore>;
export type ParticipationPreview =
  | { kind: 'INVALID' | 'REFUSED' | 'EXPIRED' | 'UNAVAILABLE' }
  | { kind: 'STALE'; draft: { windowDays: number; contributions: Contribution[] } }
  | {
      kind: 'PREVIEW';
      asOf: string;
      currentVersion: number;
      current: PreviewScore | z.infer<typeof noParticipationRule>;
      proposed: PreviewScore;
    };

// Both windows end at the same instant. Caps and weights cannot change the measured facts.
function consistentWindows(current: PreviewScore, proposed: PreviewScore): boolean {
  const start = Date.parse(current.window.from);
  const nextStart = Date.parse(proposed.window.from);
  return current.breakdown.every(({ triggerEvent, facts }) => {
    const next = proposed.breakdown.find((row) => row.triggerEvent === triggerEvent);
    if (!next) return true;
    if (start === nextStart) return facts === next.facts;
    return start < nextStart ? facts >= next.facts : facts <= next.facts;
  });
}

export async function previewParticipationRule(
  session: WebSession,
  form: FormData,
): Promise<ParticipationPreview> {
  const checked = checkVersion(session, form, participationStamps);
  if (typeof checked === 'string') return { kind: checked };
  const { creator, terms, expectedCurrentVersion } = checked;
  const draft = participationFields(form);
  if (typeof draft === 'string') return { kind: draft };
  const { definition } = draft;

  const rules = await fetchRewardRules(session);
  if (rules.kind === 'FORBIDDEN' || (rules.kind === 'UNAVAILABLE' && rules.status === 401))
    return { kind: 'REFUSED' };
  if (rules.kind !== 'OK' || rules.data.grantsAvailable !== true) return { kind: 'UNAVAILABLE' };
  const history = await fetchParticipationRules(session);
  if (history.kind === 'FORBIDDEN' || (history.kind === 'UNAVAILABLE' && history.status === 401))
    return { kind: 'REFUSED' };
  if (history.kind !== 'OK') return { kind: 'UNAVAILABLE' };
  const current = history.data.items[0];
  if ((current?.version ?? 0) !== expectedCurrentVersion)
    return { kind: 'STALE', draft: definition };
  if (Date.now() >= terms.deadline) return { kind: 'EXPIRED' };

  // This private read shares the creation DTO but never uses the creation key or seals a review.
  const reply = await writeThroughGateway(session, {
    path: participationPath + '/preview',
    method: 'POST',
    idempotency: 'NONE',
    body: { expectedCurrentVersion, ...definition },
    mapping: { paths: {}, byCode: { OPTIMISTIC_LOCK_FAILED: staleVersion } },
    schema: z
      .strictObject({
        previewOnly: z.literal(true),
        spendable: z.literal(false),
        organizationId: z.literal(creator.organizationId),
        userId: z.literal(creator.actor),
        asOf: utcInstant,
        currentVersion: z.literal(expectedCurrentVersion),
        current: z.union([noParticipationRule, participationPreviewScore]),
        proposed: participationPreviewScore,
      })
      .refine((data) => {
        if (!matchesParticipationScore(data.proposed, data.asOf, definition)) return false;
        if (!current) return data.current.status === 'NO_RULE';
        return (
          data.current.status === 'SCORED' &&
          matchesParticipationScore(data.current, data.asOf, current) &&
          consistentWindows(data.current, data.proposed)
        );
      }),
  });
  if (reply.kind === 'INVALID' && reply.message === staleVersion)
    return { kind: 'STALE', draft: definition };
  if (reply.kind === 'FORBIDDEN' || (reply.kind === 'UNAVAILABLE' && reply.status === 401))
    return { kind: 'REFUSED' };
  if (reply.kind !== 'CREATED') return { kind: 'UNAVAILABLE' };
  if (Date.now() >= terms.deadline) return { kind: 'EXPIRED' };
  return {
    kind: 'PREVIEW',
    asOf: reply.data.asOf,
    currentVersion: reply.data.currentVersion,
    current: reply.data.current,
    proposed: reply.data.proposed,
  };
}

function checkedParticipation(session: WebSession, form: FormData, token: string | null) {
  const creator = ruleCreator(session);
  if (!creator || !(form instanceof FormData) || !verifyCsrf(session, form).ok)
    return 'REFUSED' as const;
  const secret = createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        'rasta-web/participation-review/v1',
        session.subject,
        session.csrfToken,
        creator.organizationId,
        creator.actor,
      ]),
    )
    .digest('base64url');

  // A confirmation can only send the reviewed fields, including the original key and deadline.
  let request = form;
  if (token !== null) {
    if (
      typeof token !== 'string' ||
      token.length > maxRecoveryLength ||
      !/^[\w-]+$/.test(token) ||
      [...form.keys()].length !== 1
    )
      return 'REFUSED' as const;
    const saved = open(token, secret, recoveryFields);
    if (!saved) return 'REFUSED' as const;
    request = new FormData();
    for (const [name, value] of Object.entries(saved)) request.set(name, value);
    request.set(CSRF_FIELD, session.csrfToken);
  }
  const checked = checkVersion(session, request, participationStamps, token !== null);
  if (typeof checked === 'string') return checked;
  const draft = participationFields(request);
  if (typeof draft === 'string') return draft;
  const { fields, definition } = draft;
  delete fields[CSRF_FIELD];
  const sealed = token ?? seal(fields, secret);
  if (sealed.length > maxRecoveryLength) return 'INVALID' as const;
  return {
    ...checked,
    token: sealed,
    body: {
      expectedCurrentVersion: checked.expectedCurrentVersion,
      ...definition,
    },
  };
}

export function reviewParticipationRule(
  session: WebSession,
  form: FormData,
  token: string | null,
): ParticipationReview {
  const checked = checkedParticipation(session, form, token);
  if (typeof checked === 'string') return { kind: checked };
  return { kind: 'READY', token: checked.token, ...checked.body };
}

export type ParticipationOutcome =
  { kind: 'CREATED'; version: number } | { kind: Exclude<RecognitionOutcome, 'CREATED'> };

export async function createParticipationRule(
  session: WebSession,
  form: FormData,
  token: string,
): Promise<ParticipationOutcome> {
  if (typeof token !== 'string') return { kind: 'REFUSED' };
  const checked = checkedParticipation(session, form, token);
  if (typeof checked === 'string') return { kind: checked };
  const { creator, submissionId, terms, body } = checked;
  const rules = await fetchRewardRules(session);
  if (rules.kind !== 'OK' || rules.data.grantsAvailable !== true) return { kind: 'UNAVAILABLE' };
  const version = body.expectedCurrentVersion + 1;
  const result = await writeThroughGateway(session, {
    path: participationPath,
    body,
    submissionId,
    replayDeadline: terms.deadline,
    mapping: { paths: {}, byCode: { OPTIMISTIC_LOCK_FAILED: staleVersion } },
    schema: z.strictObject({
      id: z.string().regex(/^PRL_[0-9A-HJKMNP-TV-Z]{26}$/),
      createdAt: utcInstant,
      createdBy: z.literal(creator.actor),
      version: z.literal(version),
      label: z.null(),
      windowDays: z.literal(body.windowDays),
      contributions: z.array(z.unknown()).refine((rows) =>
        isDeepStrictEqual(
          rows,
          body.contributions.map((row) => ({ ...row, maxPerWindow: row.maxPerWindow ?? null })),
        ),
      ),
    }),
  });
  const kind = versionOutcome(result);
  return kind === 'CREATED' ? { kind, version } : { kind };
}
