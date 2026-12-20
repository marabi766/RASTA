import { referenceId } from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { PERFORMANCE_COMPONENTS, SCORE_CENTIS_MAX, WEIGHT_TOTAL_BP } from './components';
import type { OwnPerformance } from './performance-read.service';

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

export const performanceSummarySchema = z.union([
  z.strictObject({
    ...identity,
    status: z.enum(['UNAVAILABLE']),
    reason: z.enum([
      'NO_ACTIVE_FORMULA',
      'INCOMPATIBLE_FORMULA',
      'INCOMPATIBLE_EVIDENCE',
      'INSUFFICIENT_DATA',
      'INSUFFICIENT_COVERAGE',
    ]),
  }),
  z.strictObject({
    ...identity,
    status: z.enum(['MEASURED']),
    score: z.string().regex(/^(?:100\.00|(?:0|[1-9][0-9]?)\.[0-9]{2})$/),
    formulaVersion: z.number().int().min(1),
    windowStart: z.iso.datetime(),
    windowEnd: z.iso.datetime(),
    calculatedAt: z.iso.datetime(),
    eligibleSampleCount: z.number().int().min(0),
    coverageBp: basisPoints,
    components: z.array(componentSchema).min(1).max(PERFORMANCE_COMPONENTS.length),
  }),
]);

export type PerformanceSummary = z.infer<typeof performanceSummarySchema>;

/** ADR-052. Even an unavailable replay may contain private evidence identifiers. */
export function performanceSummary(
  supplierId: string,
  organizationId: string,
  result: OwnPerformance,
): PerformanceSummary {
  const subject = { supplierId, organizationId };
  const summary: PerformanceSummary =
    result.status === 'UNAVAILABLE'
      ? { ...subject, status: result.status, reason: result.reason }
      : {
          ...subject,
          status: result.status,
          score: result.score,
          formulaVersion: result.formulaVersion,
          windowStart: result.windowStart.toISOString(),
          windowEnd: result.windowEnd.toISOString(),
          calculatedAt: result.calculatedAt.toISOString(),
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
  if (!parsed.success) throw RastaError.internal('Invalid supplier performance summary');
  return parsed.data;
}
