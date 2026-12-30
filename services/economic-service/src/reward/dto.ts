import { NUMERIC_FACT_TYPES, exactComparison } from './exact-comparison';
import { z } from 'zod';
import {
  amountMinorSchema,
  ID_PREFIXES,
  isoDateTime,
  numberInput,
  organizationIdSchema,
  prefixedIdSchema,
} from '@rasta/contracts';
import { RULE_STATUSES } from '../commission/dto';
import { canonicalDecimal, canonicalWithin, withCanonicalForm } from '../shared/canonical';
import { cursorQueryParameter } from '../shared/cursor';
import {
  PARTICIPATION_FACTS,
  PARTICIPATION_MAX_PER_WINDOW,
  PARTICIPATION_MAX_WEIGHT,
  PARTICIPATION_MAX_WINDOW_DAYS,
} from './participation';
import {
  RECOGNITION_BADGE_CODE,
  RECOGNITION_BASES,
  RECOGNITION_MAX_BADGES,
  RECOGNITION_MAX_LEVELS,
  RECOGNITION_MAX_THRESHOLD,
  levelsAreLadder,
} from './recognition';

/**
 * Reward rule configuration (ADR-033, docs/10 § 10.8).
 *
 * `creditPerPointMinor` is **optional and has no default**. Omitting it makes
 * the rule points-only, which is the honest state while docs/24 Q-09 — what
 * share of commission funds rewards — remains open. A default here would be an
 * invented conversion rate, which ADR-023 forbids.
 */

export const REWARD_TYPES = ['POINTS', 'CASHBACK'] as const;
export const PERIOD_TYPES = ['DAY', 'WEEK', 'MONTH'] as const;

/** Consumed sources only (ADR-032). Draft triggers cannot drive participation. */
export const REWARD_TRIGGER_EVENTS = ['USAGE_RECORDED', 'MAINTENANCE_COMPLETED'] as const;

/**
 * The condition language, kept deliberately small.
 *
 * Equality, presence and numeric comparison over top-level payload fields,
 * combined with `all` / `any`. Small because a configurable rule language
 * grows into a programming language nobody tests, and because an unrecognised
 * shape evaluates to **false** — a mistyped condition withholds a reward
 * rather than granting one to everybody.
 */
/**
 * Ordering always requires numeric operands. Equality is also exact for
 * typed numeric facts; textual equality retains its original spelling.
 */
export const NUMERIC_COMPARISONS = ['gt', 'gte', 'lt', 'lte'] as const;

// JSON parsing can round a fractional token to a safe integer before DTO
// validation sees it. Exact numeric configuration therefore uses strings;
// boolean/text equality retains its existing operands (F5, fail closed).
const conditionOperand = z.union([z.string(), z.boolean()]);

const conditionLeaf = z
  .object({
    field: z.string().trim().min(1).max(64),
    op: z.enum(['eq', 'neq', ...NUMERIC_COMPARISONS, 'present', 'absent']),
    value: conditionOperand.optional(),
  })
  .strict();

type ConditionNode =
  z.infer<typeof conditionLeaf> | { all: ConditionNode[] } | { any: ConditionNode[] };

const conditionSchema: z.ZodType<ConditionNode> = withCanonicalForm(
  z.lazy(() =>
    z.union([
      conditionLeaf,
      z.object({ all: z.array(conditionSchema).min(1).max(10) }).strict(),
      z.object({ any: z.array(conditionSchema).min(1).max(10) }).strict(),
    ]),
  ),
  canonicalCondition,
);

/** Canonicalize exact numeric operands, including equality on typed numeric facts.
 * Text equality stays literal; JSON number operands are refused at creation.
 */
export function canonicalCondition(node: unknown): unknown {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
  const copy: Record<string, unknown> = { ...(node as Record<string, unknown>) };
  // Use the same field name the leaf schema will execute after trimming.
  const field = typeof copy.field === 'string' ? copy.field.trim() : null;
  for (const branch of ['all', 'any'] as const) {
    const children = copy[branch];
    if (Array.isArray(children)) copy[branch] = children.map(canonicalCondition);
  }
  if (
    typeof copy.op === 'string' &&
    ((NUMERIC_COMPARISONS as readonly string[]).includes(copy.op) ||
      ((copy.op === 'eq' || copy.op === 'neq') &&
        field !== null &&
        NUMERIC_FACT_TYPES[field] !== undefined)) &&
    Object.prototype.hasOwnProperty.call(copy, 'value') &&
    field !== null &&
    exactComparison(copy.value, copy.value, field) !== null
  ) {
    copy.value = canonicalWithin(conditionOperand, copy.value, canonicalDecimal);
  }
  return copy;
}

export const PURCHASE_TRIGGER = 'ORDER_COMPLETED';
const ruleTrigger = z.enum([...REWARD_TRIGGER_EVENTS, PURCHASE_TRIGGER]);

export const createRewardRuleSchema = z
  .object({
    /** Omit for a platform-wide rule. */
    organizationId: organizationIdSchema.optional(),
    triggerEvent: ruleTrigger,
    rewardType: z.enum(REWARD_TYPES).prefault('POINTS'),
    condition: conditionSchema.optional(),
    /** Positive. A rule granting nothing should be INACTIVE instead. */
    points: z.number().int().positive().max(1_000_000),
    /**
     * Rial of wallet credit per point.
     *
     * Omit — the expected case today — and the rule is points-only and posts
     * no journal (ADR-033). Supplying it turns each grant into a real recorded
     * platform expense.
     */
    creditPerPointMinor: amountMinorSchema.optional(),
    /**
     * Anti-fraud cap: the most points this rule may grant one subject per
     * period (docs/10 § 10.9). Requires `periodType`.
     */
    periodCap: z.number().int().positive().max(10_000_000).optional(),
    periodType: z.enum(PERIOD_TYPES).optional(),
    validFrom: z.string().check(isoDateTime()).optional(),
    validTo: z.string().check(isoDateTime()).optional(),
    status: z.enum(RULE_STATUSES).prefault('ACTIVE'),
    /** "نمونه — نیازمند تصویب" for demonstration data (ADR-023). */
    label: z.string().trim().max(200).optional(),
  })
  .strict()
  .refine((dto) => (dto.periodCap === undefined) === (dto.periodType === undefined), {
    message:
      'periodCap and periodType must be supplied together — a cap without a window is not a cap',
    path: ['periodCap'],
  });

/** Frozen pre-F5 fingerprint input, for retained records only. Never used to create. */
const legacyOperand = z.union([z.string(), z.number(), z.boolean()]);
const legacyLeaf = conditionLeaf.extend({ value: legacyOperand.optional() });
type LegacyNode = z.infer<typeof legacyLeaf> | { all: LegacyNode[] } | { any: LegacyNode[] };
const legacyConditionSchema: z.ZodType<LegacyNode> = withCanonicalForm(
  z.lazy(() =>
    z.union([
      legacyLeaf,
      z.object({ all: z.array(legacyConditionSchema).min(1).max(10) }).strict(),
      z.object({ any: z.array(legacyConditionSchema).min(1).max(10) }).strict(),
    ]),
  ),
  legacyCanonicalCondition,
);

function legacyCanonicalCondition(node: unknown): unknown {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return node;
  const copy = { ...(node as Record<string, unknown>) };
  for (const branch of ['all', 'any'] as const) {
    const children = copy[branch];
    if (Array.isArray(children)) copy[branch] = children.map(legacyCanonicalCondition);
  }
  if (
    typeof copy.op === 'string' &&
    (NUMERIC_COMPARISONS as readonly string[]).includes(copy.op) &&
    Object.prototype.hasOwnProperty.call(copy, 'value')
  ) {
    copy.value = canonicalWithin(legacyOperand, copy.value, canonicalDecimal);
  }
  return copy;
}

export const legacyCreateRewardRuleSchema = z
  .object({
    ...createRewardRuleSchema.shape,
    triggerEvent: z.enum(REWARD_TRIGGER_EVENTS),
    condition: legacyConditionSchema.optional(),
  })
  .strict()
  .refine((dto) => (dto.periodCap === undefined) === (dto.periodType === undefined), {
    message: 'periodCap and periodType must be supplied together',
    path: ['periodCap'],
  });

// Kept in the TEXT request_hash itself: old unprefixed hashes are version 1.
export const REWARD_FINGERPRINT_VERSION = 'reward-v2';

export type CreateRewardRuleDto = z.infer<typeof createRewardRuleSchema>;

/**
 * What may change on an existing reward rule: its end, its status, its label.
 *
 * Not `points`, `creditPerPointMinor` or `periodCap` — the terms a grant is
 * computed from. Edited in place they reached back to occurrences not yet
 * granted. A new term is a new rule; `.strict()` answers any attempt to send
 * one here with a 400 rather than ignoring it.
 */
export const updateRewardRuleSchema = z
  .object({
    status: z.enum(RULE_STATUSES).optional(),
    validTo: z.string().check(isoDateTime()).nullable().optional(),
    label: z.string().trim().max(200).optional(),
  })
  .strict();

export type UpdateRewardRuleDto = z.infer<typeof updateRewardRuleSchema>;

export const listRewardRulesQuerySchema = z
  .object({
    triggerEvent: ruleTrigger.optional(),
  })
  .strict();

export type ListRewardRulesQuery = z.infer<typeof listRewardRulesQuerySchema>;

const grantDay = z.iso.date().refine((day) => !day.startsWith('0000-'));
export const purchaseDiscrepancies = ['points', 'shortfall', 'excess', 'evaluation'] as const;

export const outstandingStatuses = ['unposted', 'partial'] as const;
export const myRewardsQuerySchema = z
  .object({
    // Purchase grants are readable here but are not configurable reward rule triggers.
    triggerEvent: z.literal('ORDER_COMPLETED').optional(),
    includeReservedPoints: z.literal('true').optional(),
    discrepancy: z.enum(purchaseDiscrepancies).optional(),
    ruleGrantId: prefixedIdSchema(ID_PREFIXES.reward).optional(),
    grantedFrom: grantDay.optional(),
    grantedThrough: grantDay.optional(),
    limit: numberInput(z.number().int().min(1).max(100)).prefault(25),
    outstandingStatus: z.enum(outstandingStatuses).optional(),
    outstandingCursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{32}[a-f0-9]{64}$/)
      .optional(),
    cursor: prefixedIdSchema(ID_PREFIXES.reward)
      .optional()
      .describe(cursorQueryParameter.description ?? 'Last reward ID on the previous page.'),
  })
  .strict()
  .refine(({ triggerEvent, includeReservedPoints }) => !includeReservedPoints || !!triggerEvent, {
    path: ['includeReservedPoints'],
    message: 'Requires purchase history',
  })
  .refine(
    ({
      outstandingCursor,
      outstandingStatus,
      triggerEvent,
      cursor,
      grantedFrom,
      grantedThrough,
      ruleGrantId,
      discrepancy,
    }) =>
      (!outstandingCursor && !outstandingStatus) ||
      (!!triggerEvent &&
        !cursor &&
        !grantedFrom &&
        !grantedThrough &&
        !ruleGrantId &&
        !discrepancy),
    { message: 'Outstanding filters and cursors require unfiltered purchase history' },
  )
  .refine(
    ({ triggerEvent, grantedFrom, grantedThrough, ruleGrantId, discrepancy }) =>
      triggerEvent !== undefined ||
      (!grantedFrom && !grantedThrough && !ruleGrantId && !discrepancy),
    { message: 'Rule, date and discrepancy filters require purchase history' },
  )
  .refine(
    ({ grantedFrom, grantedThrough }) =>
      !grantedFrom || !grantedThrough || grantedFrom <= grantedThrough,
    { path: ['grantedThrough'], message: 'End date precedes start date' },
  );

export const myPurchaseQuerySchema = z
  .object({
    grantId: prefixedIdSchema(ID_PREFIXES.reward),
    includeReservedPoints: z.literal('true').optional(),
  })
  .strict();
export type MyPurchaseQuery = z.infer<typeof myPurchaseQuerySchema>;
export const purchaseLookupQuery = myPurchaseQuerySchema.pick({ includeReservedPoints: true });

export const MAX_PURCHASE_REVERSALS = 5;
export const purchaseReversalsSchema = z.strictObject({
  grantIds: z
    .array(myPurchaseQuerySchema.shape.grantId)
    .min(1)
    .max(MAX_PURCHASE_REVERSALS)
    .refine((ids) => new Set(ids).size === ids.length, 'Grant IDs must be distinct'),
});
export type PurchaseReversalsDto = z.infer<typeof purchaseReversalsSchema>;

export const evaluationKeySchema = z.strictObject({
  evaluatedAt: z.iso.datetime({ precision: 3 }),
  evaluationRef: z.string().regex(/^[a-f0-9]{64}$/),
});
export const purchaseLookupSchema = z.union([
  z.strictObject({ orderId: prefixedIdSchema(ID_PREFIXES.order) }),
  evaluationKeySchema,
]);
export type PurchaseLookupDto = z.infer<typeof purchaseLookupSchema>;

export type MyRewardsQuery = z.infer<typeof myRewardsQuerySchema>;

// ---------------------------------------------------------------------------
// Participation (ADR-047 § 1, COM-012)
// ---------------------------------------------------------------------------

const participationContributionSchema = z
  .object({
    triggerEvent: z.enum(PARTICIPATION_FACTS),
    /** What one counted fact adds to the score. Positive: no penalties (Q-139). */
    weight: z.number().int().positive().max(PARTICIPATION_MAX_WEIGHT),
    /** Omit and every fact of this kind in the window counts. */
    maxPerWindow: z.number().int().positive().max(PARTICIPATION_MAX_PER_WINDOW).optional(),
  })
  .strict();

/**
 * A new version of the participation rule.
 *
 * Every number here is the administrator's, recorded with who set it
 * (`PARTICIPATION_RULE_CHANGED`); nothing has a default, because the product
 * document gives none of them (docs/24 Q-139). There is no update: the next
 * version replaces this one from the instant it is created.
 *
 * `expectedCurrentVersion` is the version the administrator is replacing — `0`
 * while none exists. The version in force is what scores every organization,
 * so a request decided against an older one is refused `409
 * OPTIMISTIC_LOCK_FAILED` rather than silently replacing a version its author
 * never saw (review of #328, r1).
 */
export const createParticipationRuleSchema = z
  .object({
    expectedCurrentVersion: z.number().int().min(0),
    windowDays: z.number().int().positive().max(PARTICIPATION_MAX_WINDOW_DAYS),
    contributions: z
      .array(participationContributionSchema)
      .min(1)
      .max(PARTICIPATION_FACTS.length)
      .refine(
        (items) => new Set(items.map((item) => item.triggerEvent)).size === items.length,
        'each triggerEvent may appear once',
      ),
    /** "نمونه — نیازمند تصویب" for demonstration data (ADR-023). */
    label: z.string().trim().max(200).optional(),
  })
  .strict();

export type CreateParticipationRuleDto = z.infer<typeof createParticipationRuleSchema>;

/** The scope, clock and measured counts all come from the service. */
export const previewParticipationRuleQuerySchema = z.strictObject({});
export type PreviewParticipationRuleQuery = z.infer<typeof previewParticipationRuleQuerySchema>;

const previewLine = participationContributionSchema.extend({
  maxPerWindow: participationContributionSchema.shape.maxPerWindow.unwrap().nullable(),
  facts: z.number().int().nonnegative(),
  counted: z.number().int().nonnegative(),
  contribution: z.number().int().nonnegative(),
});
const scoredParticipation = z.strictObject({
  status: z.literal('SCORED'),
  window: z.strictObject({ from: z.iso.datetime(), to: z.iso.datetime() }),
  score: z.number().int().nonnegative(),
  breakdown: z.array(previewLine).min(1).max(PARTICIPATION_FACTS.length),
});

/** Only aggregate evidence is returned, even to the rule author. */
export const participationPreviewSchema = z.strictObject({
  previewOnly: z.literal(true),
  spendable: z.literal(false),
  organizationId: z.string(),
  userId: z.string(),
  asOf: z.iso.datetime(),
  currentVersion: createParticipationRuleSchema.shape.expectedCurrentVersion,
  current: z.union([
    scoredParticipation,
    z.strictObject({
      status: z.literal('NO_RULE'),
      window: z.null(),
      score: z.null(),
      breakdown: z.array(previewLine).max(0),
    }),
  ]),
  proposed: scoredParticipation,
});
export type ParticipationPreviewView = z.infer<typeof participationPreviewSchema>;

/**
 * `GET /v1/rewards/me/participation`. Strict: there is no `userId` to name,
 * and naming one is a 400, not a silent read of the caller's own.
 */
export const myParticipationQuerySchema = z
  .object({
    limit: numberInput(z.number().int().min(1).max(100)).prefault(25),
  })
  .strict();

export type MyParticipationQuery = z.infer<typeof myParticipationQuerySchema>;

export interface ParticipationRuleApiView {
  id: string;
  version: number;
  windowDays: number;
  contributions: {
    triggerEvent: string;
    weight: number;
    maxPerWindow: number | null;
  }[];
  label: string | null;
  createdAt: string;
  createdBy: string;
}

/** The caller's participation score, explained, and never spendable. */
export interface ParticipationView {
  organizationId: string;
  userId: string;
  /** Always false: the score is an index, not a balance (ADR-047 § 1). */
  spendable: false;
  /** `NO_RULE` while no participation rule exists (docs/24 Q-139). */
  status: 'NO_RULE' | 'SCORED';
  asOf: string;
  score: number | null;
  rule: Omit<ParticipationRuleApiView, 'createdBy'> | null;
  window: { from: string; to: string } | null;
  breakdown: {
    triggerEvent: string;
    weight: number;
    maxPerWindow: number | null;
    facts: number;
    counted: number;
    contribution: number;
  }[];
  recentFacts: {
    triggerEvent: string;
    sourceReference: string;
    occurredAt: string;
    counted: boolean;
    effect: number;
  }[];
}

// ---------------------------------------------------------------------------
// Levels and badges (COM-012 criterion 2)
// ---------------------------------------------------------------------------

const recognitionName = z.string().trim().min(1).max(80);
const recognitionThreshold = z.number().int().min(0).max(RECOGNITION_MAX_THRESHOLD);

/**
 * A new version of the levels and badges.
 *
 * `basis` says what every threshold in it is measured on, and has no default:
 * ADR-047 § 1 requires it explicit, and which one the product wants is docs/24
 * Q-140, as are every threshold and name. Levels are given lowest first and
 * ranked in that order; their thresholds rise strictly, so a value holds one
 * level at most. There is no field for a benefit (Q-13, Q-31) and no update:
 * the next version replaces this one from the instant it is created.
 * `expectedCurrentVersion` is the version being replaced, as for the
 * participation rule (review of #328, r1).
 */
export const createRecognitionRuleSchema = z
  .object({
    expectedCurrentVersion: z.number().int().min(0),
    basis: z.enum(RECOGNITION_BASES),
    levels: z
      .array(z.object({ name: recognitionName, threshold: recognitionThreshold }).strict())
      .max(RECOGNITION_MAX_LEVELS)
      .refine(levelsAreLadder, 'level thresholds must rise strictly, lowest level first')
      .refine(
        (items) => new Set(items.map((item) => item.name)).size === items.length,
        'each level name may appear once',
      ),
    badges: z
      .array(
        z
          .object({
            code: z.string().regex(RECOGNITION_BADGE_CODE),
            name: recognitionName,
            threshold: recognitionThreshold,
          })
          .strict(),
      )
      .max(RECOGNITION_MAX_BADGES)
      .refine(
        (items) => new Set(items.map((item) => item.code)).size === items.length,
        'each badge code may appear once',
      ),
    /** "نمونه — نیازمند تصویب" for demonstration data (ADR-023). */
    label: z.string().trim().max(200).optional(),
  })
  .strict()
  .refine(
    (dto) => dto.levels.length + dto.badges.length > 0,
    'a version names at least one level or badge',
  );

export type CreateRecognitionRuleDto = z.infer<typeof createRecognitionRuleSchema>;

/**
 * `GET /v1/rewards/me/recognition`. It takes nothing, strictly: naming a user
 * or an organization is a 400, not a silent read of the caller's own.
 */
export const myRecognitionQuerySchema = z.object({}).strict();

export type MyRecognitionQuery = z.infer<typeof myRecognitionQuerySchema>;

export interface RecognitionRuleApiView {
  id: string;
  version: number;
  basis: string;
  levels: { rank: number; name: string; threshold: number }[];
  badges: { code: string; name: string; threshold: number }[];
  label: string | null;
  createdAt: string;
  createdBy: string;
}

/**
 * The caller's level and badges, and why. Only what is held: never the levels
 * above, the distance to them, or the badges not held.
 */
export interface RecognitionView {
  organizationId: string;
  userId: string;
  /**
   * `NO_RULE` while no version exists (docs/24 Q-140); `NO_BASIS` when the
   * version is read on the participation score and no participation rule
   * exists (Q-139); otherwise `EVALUATED`.
   */
  status: 'NO_RULE' | 'NO_BASIS' | 'EVALUATED';
  asOf: string;
  rule: {
    id: string;
    version: number;
    basis: string;
    label: string | null;
    createdAt: string;
  } | null;
  basis: {
    kind: string;
    value: number | null;
    /** The participation rule version the score was read under; null on reward points. */
    participationRuleVersion: number | null;
  } | null;
  level: { rank: number; name: string; threshold: number } | null;
  badges: { code: string; name: string; threshold: number }[];
}

export interface RewardView {
  id: string;
  organizationId: string;
  userId: string;
  ruleId: string;
  triggerEvent: string;
  sourceReference: string;
  points: number;
  creditAmountMinor: string;
  currency: string;
  monetised: boolean;
  journalId: string | null;
  grantedAt: string;
}

export interface RewardBalanceView {
  organizationId: string;
  userId: string;
  totalPoints: number;
  /** Null while no level ladder is configured — docs/24 Q-13 is open. */
  level: { id: string; name: string; rank: number; minPoints: number } | null;
  lifetimeCreditMinor: string;
  updatedAt: string;
}

/**
 * A reward rule as every rule route answers it — the list, the create (and
 * its replay), the update. `creditPerPointMinor` is a decimal string in minor
 * units, or null on a points-only rule (ADR-022, ADR-033); `periodCap` is a
 * number of **points**, not money.
 */
export interface RewardRuleApiView {
  id: string;
  /** Null for a platform-wide rule. */
  organizationId: string | null;
  triggerEvent: string;
  rewardType: string;
  condition: unknown;
  points: number;
  creditPerPointMinor: string | null;
  periodCap: number | null;
  periodType: string | null;
  validFrom: string;
  validTo: string | null;
  status: string;
  label: string | null;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}
