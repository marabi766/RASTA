import { isoDateTime, quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { z } from 'zod';
import { criterionSchema, MAX_CRITERION_SCORE } from './dto';
import { openingId } from './opening.dto';

export const QUALIFY_ENDPOINT = 'POST /v1/rfqs/{id}/evaluations';
const quotationIdSchema = quotationSubmittedPayloadSchema.shape.quotationId;
export const qualificationSchema = z.discriminatedUnion('qualified', [
  z.strictObject({
    kind: z.literal('QUALIFICATION'),
    quotationId: quotationIdSchema,
    qualified: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal('QUALIFICATION'),
    quotationId: quotationIdSchema,
    qualified: z.literal(false),
    reasonCode: z.enum(['NOT_ELIGIBLE', 'NON_RESPONSIVE', 'INTEGRITY_VIOLATION', 'OTHER']),
  }),
]);
export type Qualification = z.infer<typeof qualificationSchema>;

export const qualificationResultSchema = z.strictObject({
  rfqId: openingId,
  quotationId: quotationIdSchema,
  revision: z.number().int().positive(),
  decision: z.enum(['QUALIFIED', 'DISQUALIFIED']),
  decidedAt: z.string().check(isoDateTime()),
});
export type QualificationResult = z.infer<typeof qualificationResultSchema>;

export const SCORE_SCALE = 100;
export const scoringSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('SCORE'),
    quotationId: quotationIdSchema,
    criterionCode: criterionSchema.shape.code,
    scoreScaled: z
      .number()
      .int()
      .nonnegative()
      .max(MAX_CRITERION_SCORE * SCORE_SCALE),
    expectedRevision: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Previous score revision for this evaluator and criterion. Omit only for the first score (0).',
      ),
  }),
  z.strictObject({
    kind: z.literal('RECUSAL'),
    quotationId: quotationIdSchema,
    reasonCode: z.enum(['CONFLICT_OF_INTEREST', 'OTHER']),
  }),
]);
export type Scoring = z.infer<typeof scoringSchema>;
export const evaluationSchema = z.union([...qualificationSchema.options, ...scoringSchema.options]);
export type Evaluation = z.infer<typeof evaluationSchema>;

export const scoringResultSchema = z.discriminatedUnion('decision', [
  qualificationResultSchema.extend({
    decision: z.literal('SCORED'),
    scoreRevision: z.number().int().positive(),
  }),
  qualificationResultSchema.extend({ decision: z.literal('RECUSED') }),
]);
export type ScoringResult = z.infer<typeof scoringResultSchema>;
export const evaluationResultSchema = z.union([
  qualificationResultSchema,
  ...scoringResultSchema.options,
]);
export type EvaluationResult = z.infer<typeof evaluationResultSchema>;

export const evaluationMatrixSchema = z.strictObject({
  rfqId: openingId,
  ready: z.boolean(),
  readinessBlockedBy: z
    .enum(['PENDING_QUALIFICATION', 'NO_QUALIFIED_QUOTATIONS', 'INCOMPLETE_SCORING'])
    .nullable(),
  ownScoring: z.array(
    z.strictObject({
      quotationId: quotationIdSchema,
      revisions: z
        .array(
          z.strictObject({
            criterionCode: criterionSchema.shape.code,
            revision: z.number().int().positive(),
          }),
        )
        .min(1)
        .nullable(),
    }),
  ),
  rows: z.array(
    z.strictObject({
      quotationId: quotationIdSchema,
      totalScaled: z.string().regex(/^[0-9]+$/),
      rank: z.number().int().positive(),
      tied: z.boolean(),
    }),
  ),
});
export type EvaluationMatrix = z.infer<typeof evaluationMatrixSchema>;
