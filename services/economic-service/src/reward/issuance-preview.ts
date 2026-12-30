import {
  insuranceIssuedEvidenceSchema as issuance,
  insuranceIssuanceScopeSchema as scope,
  isoDateTime,
  organizationIdSchema,
  userIdSchema,
} from '@rasta/contracts';
import { z } from 'zod';
import { moduleSelected, type ProvinceProfileInput } from '../config/province-profile';
import { createRewardRuleSchema } from './dto';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import { periodKeyFor } from './rule-engine';

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const instant = z.string().check(isoDateTime());
const kind = issuance.shape.kind;

const fields = createRewardRuleSchema.shape;
const fixtureRule = z.strictObject({
  source: z.literal('FIXTURE'),
  organizationId: organizationIdSchema,
  ruleId: identifier,
  kind,
  status: z.literal('ACTIVE'),
  validFrom: instant,
  validTo: instant.nullable(),
  points: fields.points,
  periodType: fields.periodType.unwrap(),
  periodCap: fields.periodCap.unwrap(),
});

const usage = z.strictObject({
  organizationId: organizationIdSchema,
  beneficiaryUserId: userIdSchema,
  ruleId: identifier,
  periodKey: z.string(),
  usedPoints: z.number().int().nonnegative(),
});

interface Dependencies {
  profile: ProvinceProfileInput;
  /** A single points-only fixture and its explicit per-beneficiary usage snapshot. */
  rule: unknown;
  usage: unknown;
  /** Authenticated tenant-bound owner lookup by immutable issuance, independent of claimant. */
  readIssuance(organizationId: string, issuanceId: string): Promise<unknown>;
}

type Preview =
  | {
      eligible: false;
      reason: 'DISABLED' | 'SOURCE_UNCONFIRMED' | 'UPSTREAM_UNAVAILABLE' | 'NO_ELIGIBLE_RULE';
    }
  | {
      eligible: true;
      replayIdentity: { organizationId: string; issuanceId: string };
      beneficiaryUserId: string;
      kind: z.infer<typeof kind>;
      issuedAt: string;
      ruleId: string;
      periodKey: string;
      points: number;
    };

const refused = { eligible: false, reason: 'SOURCE_UNCONFIRMED' } as const;
const noRule = { eligible: false, reason: 'NO_ELIGIBLE_RULE' } as const;
const unavailable = { eligible: false, reason: 'RULE_UNAVAILABLE' } as const;
type Terms = { rule: z.infer<typeof fixtureRule>; prior: z.infer<typeof usage> };

function scopedTerms(
  { organizationId, beneficiaryUserId }: z.infer<typeof scope>,
  fixture: Pick<Dependencies, 'rule' | 'usage'>,
): Terms | undefined {
  const rule = fixtureRule.safeParse(fixture.rule).data;
  const prior = usage.safeParse(fixture.usage).data;
  if (
    !rule ||
    !prior ||
    rule.organizationId !== organizationId ||
    prior.organizationId !== organizationId ||
    prior.beneficiaryUserId !== beneficiaryUserId ||
    prior.ruleId !== rule.ruleId
  )
    return;
  return { rule, prior };
}

/**
 * Advisory only. Repeat the same snapshot deterministically, but always recheck
 * the owner for revocation. No reservation or authority to post (ADR-033).
 */
export async function previewIssuancePoints(
  input: unknown,
  dependencies: Dependencies,
  asOf: Date,
): Promise<Preview> {
  const result = await evaluateIssuancePoints(input, dependencies, asOf);
  return !result.eligible && result.reason === 'RULE_UNAVAILABLE' ? noRule : result;
}

/** Delivery cannot acknowledge malformed or foreign terms as a definitive exclusion. */
export async function evaluateIssuancePoints(
  input: unknown,
  dependencies: Dependencies,
  asOf: Date,
): Promise<Preview | typeof unavailable> {
  const request = scope.safeParse(input).data;
  if (!request || !canAccessPurchaseReservation(request.organizationId)) return refused;
  const { organizationId, issuanceId, beneficiaryUserId } = request;
  const { profile } = dependencies;
  if (!moduleSelected(profile, 'insurance') || !moduleSelected(profile, 'rewards'))
    return { eligible: false, reason: 'DISABLED' };

  const terms = scopedTerms(request, dependencies);
  if (!terms) return unavailable;

  const cutoff = asOf.getTime();
  let evidence: z.infer<typeof issuance> | undefined;
  try {
    evidence = issuance.safeParse(await dependencies.readIssuance(organizationId, issuanceId)).data;
  } catch {
    return { eligible: false, reason: 'UPSTREAM_UNAVAILABLE' };
  }
  if (
    !evidence ||
    evidence.organizationId !== organizationId ||
    evidence.issuanceId !== issuanceId ||
    evidence.beneficiaryUserId !== beneficiaryUserId ||
    !(Date.parse(evidence.issuedAt) <= cutoff)
  )
    return refused;

  return evaluateRule(evidence, terms);
}

/** Pure points calculation for the beneficiary store after its scoped owner read.
 * Invalid terms cannot establish eligibility or create a delivery decision. */
export function previewIssuanceRule(
  evidence: z.infer<typeof issuance>,
  fixture: Pick<Dependencies, 'rule' | 'usage'>,
): Extract<Preview, { eligible: true }> | typeof noRule {
  const terms = scopedTerms(evidence, fixture);
  if (!terms) return noRule;
  const result = evaluateRule(evidence, terms);
  return result.eligible ? result : noRule;
}

function evaluateRule(
  evidence: z.infer<typeof issuance>,
  { rule, prior }: Terms,
): Extract<Preview, { eligible: true }> | typeof noRule | typeof unavailable {
  const { organizationId, issuanceId } = evidence;
  const at = new Date(evidence.issuedAt);
  const periodKey = periodKeyFor(rule.periodType, at);
  if (prior.periodKey !== periodKey) return unavailable;
  if (
    rule.kind !== evidence.kind ||
    !(Date.parse(rule.validFrom) <= at.getTime()) ||
    !(rule.validTo === null || at.getTime() < Date.parse(rule.validTo)) ||
    prior.usedPoints >= rule.periodCap
  )
    return noRule;

  return {
    eligible: true,
    replayIdentity: { organizationId, issuanceId },
    beneficiaryUserId: evidence.beneficiaryUserId,
    kind: evidence.kind,
    issuedAt: evidence.issuedAt,
    ruleId: rule.ruleId,
    periodKey,
    points: Math.min(rule.points, rule.periodCap - prior.usedPoints),
  };
}
