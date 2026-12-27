import {
  amountMinorSchema,
  eventEnvelopeSchema,
  ID_PREFIXES,
  isoDateTime,
  organizationIdSchema,
  prefixedIdSchema,
  userIdSchema,
} from '@rasta/contracts';
import { z } from 'zod';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import { moduleSelected, type ProvinceProfileInput } from '../config/province-profile';
import { ORDER_SOURCE_TYPE } from '../transaction/recorded-sources';
import { createRewardRuleSchema } from './dto';
import {
  applicableRules,
  evaluate,
  isRefusal,
  periodKeyFor,
  type RewardRefusal,
  type RewardRuleView,
} from './rule-engine';

// ORDER_CONFIRMED is supplier acceptance. Only completion binds receipt to settlement.
const TRIGGER = 'ORDER_COMPLETED';
const timestamp = z.string().check(isoDateTime());
// Textual rule comparisons must see the same spelling as the owner's bigint.
const canonicalAmount = amountMinorSchema.regex(/^(0|[1-9]\d*)$/);
const completion = eventEnvelopeSchema.extend({
  eventName: z.literal(TRIGGER),
  eventVersion: z.literal(1),
  producer: z.literal('marketplace-service'),
  aggregateType: z.literal('Order'),
  tenantId: organizationIdSchema,
  payload: z.strictObject({
    orderId: prefixedIdSchema(ID_PREFIXES.order),
    buyerOrganizationId: organizationIdSchema,
    supplierOrganizationId: organizationIdSchema,
    totalAmountMinor: canonicalAmount,
    commissionAmountMinor: canonicalAmount,
    netAmountMinor: canonicalAmount,
    currency: z.literal('IRR'),
    settlementId: z.string().regex(/^STL_[0-9A-HJKMNP-TV-Z]{26}$/),
    completedAt: timestamp,
  }),
});

type Claim = z.infer<typeof completion>['payload'];
type SourceKey = { organizationId: string; triggerEvent: typeof TRIGGER; sourceReference: string };
type Candidate = { ruleId: string; points: number; periodKey: string };
type Exclusion = Pick<Extract<RewardRefusal, { ruleId: string }>, 'ruleId' | 'reason'>;
type Unevaluated = {
  eligible: false;
  reason:
    | 'DISABLED'
    | 'SOURCE_UNCONFIRMED'
    | 'UPSTREAM_UNAVAILABLE'
    | 'OUTSIDE_WINDOW'
    | 'ALREADY_EVALUATED';
};
type NoEligibleRule = { eligible: false; reason: 'NO_ELIGIBLE_RULE' };

export type PurchasePointsDecision =
  | { eligible: true; source: SourceKey; userId: string; candidates: Candidate[] }
  | NoEligibleRule
  | Unevaluated;

type Evaluation = {
  source: SourceKey;
  userId: string;
  awards: (Candidate & { partial: boolean })[];
  exclusions: Exclusion[];
};

export type PurchasePointsBreakdown =
  | Unevaluated
  | (({ eligible: true } | NoEligibleRule) & {
      eligiblePoints: number;
      awards: { ruleId: string; points: number; partial: boolean }[];
      exclusions: Exclusion[];
    });

export interface PurchasePointsReader {
  /** Authenticated tenant-bound marketplace read (ADR-061), including return clearance.
   * Return null on denial or absence. Throw on unavailability. */
  order(organizationId: string, orderId: string): Promise<unknown>;
  /** Economic records scoped by the buyer and order, including pending reversals. */
  settlement(organizationId: string, orderId: string): Promise<unknown>;
  /** Lookup by source even for a previous no-rule evaluation. Cap totals for this buyer only. */
  snapshot(
    source: SourceKey,
    userId: string,
    completedAt: Date,
  ): Promise<{
    cutoverAt: Date;
    evaluated: boolean;
    rules: readonly RewardRuleView[];
    pointsInPeriod(ruleId: string, periodKey: string): number;
  } | null>;
}

const unconfirmed = { eligible: false, reason: 'SOURCE_UNCONFIRMED' } as const;
const unavailable = { eligible: false, reason: 'UPSTREAM_UNAVAILABLE' } as const;

type CompletionReader = Pick<PurchasePointsReader, 'order' | 'settlement'>;
type VerifiedCompletion = {
  source: SourceKey;
  userId: string;
  transactionId: string;
  at: Date;
  payload: Claim;
};
type Snapshot = NonNullable<Awaited<ReturnType<PurchasePointsReader['snapshot']>>>;

async function verifiedBuyer(
  reader: CompletionReader,
  claim: Claim,
): Promise<Pick<VerifiedCompletion, 'userId' | 'transactionId'> | null> {
  const { buyerOrganizationId: buyer, supplierOrganizationId: supplier, orderId } = claim;
  const order = z
    .object({
      id: z.literal(orderId),
      buyerOrganizationId: z.literal(buyer),
      supplierOrganizationId: z.literal(supplier),
      status: z.literal('COMPLETED'),
      totalAmountMinor: z.literal(claim.totalAmountMinor),
      currency: z.literal(claim.currency),
      economicSettlementId: z.literal(claim.settlementId),
      economicTransactionId: prefixedIdSchema(ID_PREFIXES.transaction),
      placedBy: userIdSchema,
      confirmedAt: timestamp,
      receiptConfirmedAt: timestamp,
      completedAt: z.literal(claim.completedAt),
      cancelledAt: z.null(),
      openDisputeId: z.null(),
      returnClear: z.literal(true),
    })
    .safeParse(await reader.order(buyer, orderId));
  if (!order.success) return null;
  const { confirmedAt, receiptConfirmedAt, completedAt, economicTransactionId, placedBy } =
    order.data;
  if (
    Date.parse(confirmedAt) > Date.parse(receiptConfirmedAt) ||
    Date.parse(receiptConfirmedAt) > Date.parse(completedAt)
  )
    return null;

  const money = {
    organizationId: z.literal(buyer),
    grossAmountMinor: z.literal(BigInt(claim.totalAmountMinor)),
    commissionAmountMinor: z.literal(BigInt(claim.commissionAmountMinor)),
    netAmountMinor: z.literal(BigInt(claim.netAmountMinor)),
    currency: z.literal(claim.currency),
  };
  const settled = z
    .object({
      ...money,
      id: z.literal(claim.settlementId),
      transactionId: z.literal(economicTransactionId),
      payerOrganizationId: z.literal(buyer),
      payeeOrganizationId: z.literal(supplier),
      reversalClear: z.literal(true),
      transaction: z.object({
        ...money,
        id: z.literal(economicTransactionId),
        counterpartyOrganizationId: z.literal(supplier),
        sourceType: z.literal(ORDER_SOURCE_TYPE),
        sourceReference: z.literal(orderId),
        transactionType: z.literal(ORDER_OBLIGATION_TYPE),
        businessLine: z.literal('PARTS'),
        status: z.literal('SETTLED'),
      }),
    })
    .safeParse(await reader.settlement(buyer, orderId));
  return settled.success ? { userId: placedBy, transactionId: economicTransactionId } : null;
}

const fields = createRewardRuleSchema.shape;
const pointsRule = z
  .object({
    id: z.string().min(1),
    rewardType: z.literal('POINTS'),
    creditPerPointMinor: z.null(),
    points: fields.points,
    condition: fields.condition.unwrap().nullable(),
    periodCap: fields.periodCap.unwrap().nullable(),
    periodType: fields.periodType.unwrap().nullable(),
  })
  .refine((rule) => (rule.periodCap === null) === (rule.periodType === null));

// A misspelled field must never satisfy "absent", even inside a group.
function knownFields(
  node: z.infer<typeof pointsRule>['condition'],
  facts: Claim & { totalCostMinor: string },
): boolean {
  if (node === null) return true;
  if ('field' in node) return Object.hasOwn(facts, node.field);
  const children = 'all' in node ? node.all : node.any;
  return children.every((child) => knownFields(child, facts));
}

/**
 * Read-only preview. Before issuance the consumer must atomically freeze this
 * source and recheck caps under the subject lock (ADR-033). No event ID or actor
 * participates in entitlement identity. Only verified facts reach conditions.
 */
export async function decidePurchasePoints(
  event: unknown,
  profile: ProvinceProfileInput,
  reader: PurchasePointsReader,
  asOf: Date,
): Promise<PurchasePointsDecision> {
  const result = await evaluatePurchasePoints(event, profile, reader, asOf);
  if ('reason' in result) return result;
  const { source, userId, awards } = result;
  if (!awards.length) return { eligible: false, reason: 'NO_ELIGIBLE_RULE' };
  return {
    eligible: true,
    source,
    userId,
    candidates: awards.map(({ ruleId, points, periodKey }) => ({ ruleId, points, periodKey })),
  };
}

/** Project only fully evaluated, verified purchases. Never expose the rule or its inputs. */
export async function explainPurchasePoints(
  event: unknown,
  profile: ProvinceProfileInput,
  reader: PurchasePointsReader,
  asOf: Date,
): Promise<PurchasePointsBreakdown> {
  const result = await evaluatePurchasePoints(event, profile, reader, asOf);
  if ('reason' in result) return result;
  const awards = result.awards.map(({ ruleId, points, partial }) => ({ ruleId, points, partial }));
  const details = {
    eligiblePoints: awards.reduce((total, award) => total + award.points, 0),
    awards,
    exclusions: result.exclusions,
  };
  return awards.length
    ? { eligible: true, ...details }
    : { eligible: false, reason: 'NO_ELIGIBLE_RULE', ...details };
}

/** The same owner and settlement proof is required even for a retained reservation. */
export async function verifyPurchaseCompletion(
  event: unknown,
  profile: ProvinceProfileInput,
  reader: CompletionReader,
): Promise<VerifiedCompletion | Unevaluated> {
  if (!moduleSelected(profile, 'parts') || !moduleSelected(profile, 'rewards'))
    return { eligible: false, reason: 'DISABLED' };
  const parsed = completion.safeParse(event);
  if (!parsed.success) return unconfirmed;
  const { tenantId, aggregateId, payload } = parsed.data;
  const at = new Date(payload.completedAt);
  const gross = BigInt(payload.totalAmountMinor);
  if (
    tenantId !== payload.buyerOrganizationId ||
    tenantId === payload.supplierOrganizationId ||
    aggregateId !== payload.orderId ||
    gross <= 0n ||
    gross !== BigInt(payload.commissionAmountMinor) + BigInt(payload.netAmountMinor)
  )
    return unconfirmed;

  try {
    const buyer = await verifiedBuyer(reader, payload);
    if (!buyer) return unconfirmed;
    const source = {
      organizationId: tenantId,
      triggerEvent: TRIGGER,
      sourceReference: aggregateId,
    } as const;
    return { source, ...buyer, at, payload };
  } catch {
    // Reader failures may contain sensitive owner responses.
    return unavailable;
  }
}

async function evaluatePurchasePoints(
  event: unknown,
  profile: ProvinceProfileInput,
  reader: PurchasePointsReader,
  asOf: Date,
): Promise<Evaluation | Unevaluated> {
  const verified = await verifyPurchaseCompletion(event, profile, reader);
  if ('reason' in verified) return verified;
  const { source, userId, at } = verified;
  try {
    const state = await reader.snapshot(source, userId, at);
    if (!state || typeof state.evaluated !== 'boolean') return unavailable;
    if (state.evaluated) return { eligible: false, reason: 'ALREADY_EVALUATED' };
    return evaluateRules(verified, state, asOf);
  } catch {
    return unavailable;
  }
}

/** Recheck one frozen detail against the historical rule and the remaining room
 * excluding this reservation. Never increase or replace its stored amount. */
export function matchesReservedPoints(
  verified: VerifiedCompletion,
  state: Snapshot,
  detail: Candidate,
  asOf: Date,
): boolean {
  if (state.evaluated !== true || state.rules.length !== 1) return false;
  const result = evaluateRules(verified, state, asOf);
  if ('reason' in result) return false;
  const [award] = result.awards;
  return (
    award?.ruleId === detail.ruleId &&
    award.points === detail.points &&
    award.periodKey === detail.periodKey
  );
}

function evaluateRules(
  { source, userId, at, payload }: VerifiedCompletion,
  state: Snapshot,
  asOf: Date,
): Evaluation | Unevaluated {
  const tenantId = source.organizationId;
  if (!(state.cutoverAt.getTime() <= at.getTime() && at.getTime() <= asOf.getTime()))
    return { eligible: false, reason: 'OUTSIDE_WINDOW' };

  const awards: Evaluation['awards'] = [];
  const exclusions: Exclusion[] = [];
  const seen = new Set<string>();
  const rules = applicableRules(state.rules, tenantId, TRIGGER, at);
  const facts = { ...payload, totalCostMinor: payload.totalAmountMinor };
  for (const rule of rules) {
    const validated = pointsRule.safeParse(rule);
    if (!validated.success || !knownFields(validated.data.condition, facts)) continue;
    if (seen.has(rule.id)) return unavailable;
    seen.add(rule.id);
    const used =
      rule.periodCap === null
        ? 0
        : state.pointsInPeriod(rule.id, periodKeyFor(rule.periodType, at));
    if (!Number.isSafeInteger(used) || used < 0) return unavailable;
    const decision = evaluate({ ...rule, condition: validated.data.condition }, facts, at, used);
    if (isRefusal(decision)) {
      if (decision.reason !== 'no_rule')
        exclusions.push({ ruleId: rule.id, reason: decision.reason });
      continue;
    }
    awards.push({
      ruleId: rule.id,
      points: decision.points,
      periodKey: decision.periodKey,
      partial: decision.points < rule.points,
    });
  }
  return { source, userId, awards, exclusions };
}
