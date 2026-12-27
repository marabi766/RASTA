import { referenceId } from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { PERFORMANCE_COMPONENTS, SCORE_CENTIS_MAX, WEIGHT_TOTAL_BP } from './components';
import type { OwnPerformance, UnavailablePerformance } from './performance-read.service';
import { performanceShortfall } from './performance-replay';
import { effectiveWeightBp } from './score-snapshot';

export const performanceSupplierIdSchema = referenceId().min(1).max(64);
const identity = {
  supplierId: performanceSupplierIdSchema,
  organizationId: z.string().min(1),
};
const basisPoints = z.number().int().min(0).max(WEIGHT_TOTAL_BP);
const componentSchema = z.strictObject({
  component: z.enum(PERFORMANCE_COMPONENTS),
  configuredWeightBp: basisPoints.min(1),
  effectiveWeightBp: basisPoints.nullable(),
  componentScoreCentis: z.number().int().min(0).max(SCORE_CENTIS_MAX).nullable(),
  sampleCount: z.number().int().min(0),
});

const summaryShape = z.union([
  z.strictObject({
    ...identity,
    status: z.enum(['UNAVAILABLE']),
    reason: z.enum(['NO_ACTIVE_FORMULA', 'INCOMPATIBLE_FORMULA', 'INCOMPATIBLE_EVIDENCE']),
  }),
  z.strictObject({
    ...identity,
    status: z.enum(['UNAVAILABLE']),
    reason: z.enum(['INSUFFICIENT_DATA', 'INSUFFICIENT_COVERAGE']),
    eligibleSampleCount: z.number().int().min(0),
    minSampleCount: z.number().int().min(1),
    coverageBp: basisPoints,
    minCoverageBp: basisPoints,
  }),
  z.strictObject({
    ...identity,
    status: z.enum(['MEASURED']),
    score: z.string().regex(/^(?:100\.00|(?:0|[1-9][0-9]?)\.[0-9]{2})$/),
    formulaVersion: z.number().int().min(1),
    windowStart: z.iso.datetime(),
    windowEnd: z.iso.datetime(),
    calculatedAt: z.iso.datetime(),
    eligibleSampleCount: z.number().int().min(1),
    coverageBp: basisPoints.min(1),
    components: z.array(componentSchema).min(1).max(PERFORMANCE_COMPONENTS.length),
  }),
]);

export const performanceSummarySchema = summaryShape.refine((row) => {
  if (row.status === 'UNAVAILABLE') {
    if (!('eligibleSampleCount' in row)) return true;
    return (
      (row.eligibleSampleCount > 0 || row.coverageBp === 0) &&
      performanceShortfall(row.eligibleSampleCount, row.coverageBp, row) === row.reason
    );
  }
  const end = Date.parse(row.windowEnd);
  if (
    row.coverageBp <= 0 ||
    !(Date.parse(row.windowStart) < end && end <= Date.parse(row.calculatedAt))
  )
    return false;

  // ADR-052. Each concluded order contributes at most once to each component.
  const seen = new Set<string>();
  let configured = 0;
  let covered = 0;
  for (const part of row.components) {
    if (seen.has(part.component) || part.sampleCount > row.eligibleSampleCount) return false;
    seen.add(part.component);
    configured += part.configuredWeightBp;
    if (part.sampleCount === 0) {
      if (part.componentScoreCentis !== null || part.effectiveWeightBp !== null) return false;
      continue;
    }
    if (
      part.componentScoreCentis === null ||
      part.effectiveWeightBp !== effectiveWeightBp(part.configuredWeightBp, row.coverageBp)
    )
      return false;
    covered += part.configuredWeightBp;
  }
  return configured === WEIGHT_TOTAL_BP && covered === row.coverageBp;
});

export type PerformanceSummary = z.infer<typeof performanceSummarySchema>;

function invalidSummary(): RastaError {
  return RastaError.internal('Invalid supplier performance summary');
}

function utcInstant(date: Date): string {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) throw invalidSummary();
  return date.toISOString();
}

function unavailableSummary(
  subject: Pick<PerformanceSummary, 'supplierId' | 'organizationId'>,
  result: UnavailablePerformance,
): Extract<PerformanceSummary, { status: 'UNAVAILABLE' }> {
  if (!('provenance' in result))
    return { ...subject, status: result.status, reason: result.reason };
  return {
    ...subject,
    status: result.status,
    reason: result.reason,
    eligibleSampleCount: result.eligibleSampleCount,
    minSampleCount: result.minSampleCount,
    coverageBp: result.coverageBp,
    minCoverageBp: result.minCoverageBp,
  };
}

/** ADR-052. Even an unavailable replay may contain private evidence identifiers. */
export function performanceSummary(
  supplierId: string,
  organizationId: string,
  result: OwnPerformance,
): PerformanceSummary {
  if (
    (result.status === 'MEASURED' || 'provenance' in result) &&
    result.provenance?.organizationId !== organizationId
  )
    throw invalidSummary();
  const subject = { supplierId, organizationId };
  const summary: PerformanceSummary =
    result.status === 'UNAVAILABLE'
      ? unavailableSummary(subject, result)
      : {
          ...subject,
          status: result.status,
          score: result.score,
          formulaVersion: result.formulaVersion,
          windowStart: utcInstant(result.windowStart),
          windowEnd: utcInstant(result.windowEnd),
          calculatedAt: utcInstant(result.calculatedAt),
          eligibleSampleCount: result.eligibleSampleCount,
          coverageBp: result.coverageBp,
          components: result.components.map((row) => ({
            component: row.component,
            configuredWeightBp: row.configuredWeightBp,
            effectiveWeightBp: row.effectiveWeightBp,
            componentScoreCentis: row.componentScoreCentis,
            sampleCount: row.sampleCount,
          })),
        };
  const parsed = performanceSummarySchema.safeParse(summary);
  if (!parsed.success) throw invalidSummary();
  return parsed.data;
}
