import { SCORE_CENTIS_MAX, type PerformanceComponent } from './components';
import { concludedOutcomeProblems, type ConcludedOutcomeInput } from './concluded-outcome';
import type { FormulaVersionRow } from './formula.repository';
import {
  attributionEffect,
  performanceEventProblems,
  type AttributionEffect,
  type PerformanceEventInput,
} from './performance-event';
import { effectiveWeightBp, formatScoreCentis, type ScoreComponentInput } from './score-snapshot';

interface Evidence {
  formulaVersionId: string;
  formulaVersion: number;
  windowStart: Date;
  windowEnd: Date;
  calculatedAt: Date;
  eligibleSampleCount: number;
  coverageBp: number;
  /** Combined ADR-052 §8 ordering, retained for existing private readers. */
  sourceEventIds: string[];
  provenance: {
    kind: 'PRIVATE_REPLAY';
    organizationId: string;
    performanceEventIds: string[];
    concludedOutcomeEventIds: string[];
  };
}

type Thresholds = Pick<FormulaVersionRow, 'minSampleCount' | 'minCoverageBp'>;
type ShortfallReason = 'INSUFFICIENT_DATA' | 'INSUFFICIENT_COVERAGE';

/** ADR-052 §§5–6. Sample size takes precedence. Zero coverage cannot yield a score. */
export function performanceShortfall(
  eligibleSampleCount: number,
  coverageBp: number,
  thresholds: Thresholds,
): ShortfallReason | undefined {
  if (eligibleSampleCount < thresholds.minSampleCount) return 'INSUFFICIENT_DATA';
  if (coverageBp === 0 || coverageBp < thresholds.minCoverageBp) return 'INSUFFICIENT_COVERAGE';
  return undefined;
}

/** Private replay only. Source IDs must never enter a directory or public DTO. */
export type PerformanceReplay =
  | { status: 'UNAVAILABLE'; reason: 'INCOMPATIBLE_EVIDENCE' }
  | (Evidence & Thresholds & { status: 'UNAVAILABLE'; reason: ShortfallReason })
  | (Evidence & { status: 'MEASURED'; score: string; components: ScoreComponentInput[] });

interface Order {
  conclusion: ConcludedOutcomeInput;
  cancellation?: PerformanceEventInput;
  promise?: PerformanceEventInput;
  delivery?: PerformanceEventInput;
  review?: PerformanceEventInput;
  disputes: Map<string, PerformanceEventInput>;
}

type Fact = ConcludedOutcomeInput | PerformanceEventInput;

function compareFacts(a: Fact, b: Fact): number {
  return (
    a.occurredAt.getTime() - b.occurredAt.getTime() ||
    (a.sourceEventId < b.sourceEventId ? -1 : a.sourceEventId > b.sourceEventId ? 1 : 0)
  );
}

// A dispute can be resolved again. Other marketplace facts have no rule for
// choosing between competing versions, so conflicting evidence fails closed.
function attach(order: Order, event: PerformanceEventInput): boolean {
  switch (event.sourceEventName) {
    case 'ORDER_CREATED':
      if (order.promise || !event.promisedAt) return false;
      order.promise = event;
      return true;
    case 'ORDER_FULFILLED':
      if (order.delivery || !event.deliveredAt) return false;
      order.delivery = event;
      return true;
    case 'REVIEW_SUBMITTED':
      if (order.review || event.rating === null) return false;
      order.review = event;
      return true;
    case 'ORDER_DISPUTE_RESOLVED': {
      if (!event.disputeId) return false;
      const previous = order.disputes.get(event.disputeId);
      if (!previous || compareFacts(previous, event) < 0)
        order.disputes.set(event.disputeId, event);
      return true;
    }
    default:
      return false;
  }
}

interface Total {
  points: bigint;
  count: number;
}

function halfUp(numerator: bigint, denominator: bigint): number {
  return Number((2n * numerator + denominator) / (2n * denominator));
}

/** ADR-052 §§5–7. Rounded components and effective weights are display values only. */
function combine(
  formula: FormulaVersionRow,
  totals: Map<PerformanceComponent, Total>,
  scale: bigint,
  evidence: Evidence,
): PerformanceReplay {
  let numerator = 0n;
  let denominator = 1n;
  const components = formula.weights.map(({ component, weightBp }): ScoreComponentInput => {
    const total = totals.get(component);
    const base = { component, configuredWeightBp: weightBp };
    if (!total)
      return { ...base, effectiveWeightBp: null, componentScoreCentis: null, sampleCount: 0 };
    const divisor = BigInt(total.count) * scale;
    numerator = numerator * divisor + total.points * BigInt(weightBp) * denominator;
    denominator *= divisor;
    return {
      ...base,
      sampleCount: total.count,
      effectiveWeightBp: effectiveWeightBp(weightBp, evidence.coverageBp),
      componentScoreCentis: halfUp(total.points, divisor),
    };
  });
  const score = formatScoreCentis(halfUp(numerator, denominator * BigInt(evidence.coverageBp)));
  return { ...evidence, status: 'MEASURED', score, components };
}

const incompatible = { status: 'UNAVAILABLE', reason: 'INCOMPATIBLE_EVIDENCE' } as const;

/** ADR-052 step 6, docs/24 Q-77–79. Only marketplace produces scoreable outcomes today. */
export function replayPerformance(
  organizationId: string,
  formula: FormulaVersionRow,
  windowStart: Date,
  windowEnd: Date,
  completions: readonly ConcludedOutcomeInput[],
  events: readonly PerformanceEventInput[],
): PerformanceReplay {
  if (
    completions.some((row) => row.organizationId !== organizationId) ||
    events.some((row) => row.organizationId !== organizationId)
  )
    return incompatible;
  const orders = new Map<string, Order>();
  const inWindow = (fact: Fact): boolean =>
    fact.occurredAt >= windowStart && fact.occurredAt < windowEnd;
  const facts = events.filter(inWindow);
  // Each store enforces uniqueness separately. Cross-store collisions break provenance.
  const completionIds = new Set<string>();
  for (const conclusion of completions.filter(inWindow)) {
    if (
      conclusion.outcomeKind !== 'ORDER' ||
      conclusion.sourceEventName !== 'ORDER_COMPLETED' ||
      orders.has(conclusion.outcomeKey)
    )
      return incompatible;
    if (completionIds.has(conclusion.sourceEventId) || concludedOutcomeProblems(conclusion).length)
      return incompatible;
    completionIds.add(conclusion.sourceEventId);
    orders.set(conclusion.outcomeKey, { conclusion, disputes: new Map() });
  }
  // Classify by the store read, never by a prefix or the presence of a
  // component. Cancellations conclude orders but live in performance_event.
  const sourceIds = new Set(completionIds);
  for (const event of facts) {
    if (
      event.outcomeKind !== 'ORDER' ||
      event.compensatesSourceEventId !== null ||
      performanceEventProblems(event).length
    )
      return incompatible;
    if (sourceIds.has(event.sourceEventId)) return incompatible;
    sourceIds.add(event.sourceEventId);
    if (event.component !== 'CANCELLATION_ABSENCE') continue;
    if (event.sourceEventName !== 'ORDER_CANCELLED' || orders.has(event.outcomeKey))
      return incompatible;
    orders.set(event.outcomeKey, { conclusion: event, cancellation: event, disputes: new Map() });
  }
  for (const event of facts) {
    const order = orders.get(event.outcomeKey);
    if (order && event !== order.cancellation && !attach(order, event)) return incompatible;
  }

  // Common integer scale keeps a non-integral rating slope exact until the final division.
  const scale = BigInt(formula.ratingScaleMax) - BigInt(formula.ratingScaleMin);
  const full = BigInt(SCORE_CENTIS_MAX) * scale;
  const configured = new Set(formula.weights.map((weight) => weight.component));
  const totals = new Map<PerformanceComponent, Total>();
  const sources: Fact[] = [];
  function add(component: PerformanceComponent, points: bigint): void {
    const total = totals.get(component) ?? { points: 0n, count: 0 };
    total.points += points;
    total.count++;
    totals.set(component, total);
  }

  for (const { conclusion, cancellation, promise, delivery, review, disputes } of orders.values()) {
    sources.push(conclusion);
    const cause = cancellation?.responsibility;
    if (cause !== 'UNDETERMINED') add('CANCELLATION_ABSENCE', cause === 'SUPPLIER' ? 0n : full);
    const effects = new Set<AttributionEffect>();
    for (const dispute of disputes.values()) {
      if (configured.has('DISPUTE_ABSENCE')) sources.push(dispute);
      if (dispute.responsibility) effects.add(attributionEffect(dispute.responsibility));
    }
    if (effects.has('AGAINST_SUPPLIER')) add('DISPUTE_ABSENCE', 0n);
    else if (!effects.has('EXCLUDED')) add('DISPUTE_ABSENCE', full);
    if (configured.has('ON_TIME') && promise?.promisedAt && delivery?.deliveredAt) {
      sources.push(promise, delivery);
      add('ON_TIME', delivery.deliveredAt <= promise.promisedAt ? full : 0n);
    }
    if (configured.has('CUSTOMER_SATISFACTION') && review && review.rating !== null) {
      if (review.rating < formula.ratingScaleMin || review.rating > formula.ratingScaleMax)
        return incompatible;
      sources.push(review);
      const offset = BigInt(review.rating) - BigInt(formula.ratingScaleMin);
      add(
        'CUSTOMER_SATISFACTION',
        BigInt(formula.ratingMinScoreCentis) * scale +
          offset * BigInt(formula.ratingMaxScoreCentis - formula.ratingMinScoreCentis),
      );
    }
  }

  const coverageBp = formula.weights.reduce(
    (sum, weight) => sum + (totals.has(weight.component) ? weight.weightBp : 0),
    0,
  );
  const sourceEventIds = sources.sort(compareFacts).map((fact) => fact.sourceEventId);
  const evidence: Evidence = {
    formulaVersionId: formula.id,
    formulaVersion: formula.formulaVersion,
    windowStart,
    windowEnd,
    calculatedAt: windowEnd,
    eligibleSampleCount: orders.size,
    coverageBp,
    sourceEventIds,
    provenance: {
      kind: 'PRIVATE_REPLAY',
      organizationId,
      performanceEventIds: sourceEventIds.filter((id) => !completionIds.has(id)),
      concludedOutcomeEventIds: sourceEventIds.filter((id) => completionIds.has(id)),
    },
  };
  const reason = performanceShortfall(orders.size, coverageBp, formula);
  if (reason)
    return {
      ...evidence,
      status: 'UNAVAILABLE',
      reason,
      minSampleCount: formula.minSampleCount,
      minCoverageBp: formula.minCoverageBp,
    };
  return combine(formula, totals, scale, evidence);
}
