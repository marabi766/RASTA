import { isoDateTime, quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { z } from 'zod';
import { criterionSchema, MAX_CRITERION_SCORE } from './dto';
import { openingId, openQuotationsSchema } from './opening.dto';

export const EVALUATE_ENDPOINT = 'POST /v1/rfqs/{id}/evaluate';
export const evaluateSchema = openQuotationsSchema.pick({ expectedVersion: true });
export type Evaluate = z.infer<typeof evaluateSchema>;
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

const storedScoreSchema = qualificationResultSchema.extend({
  decision: z.literal('SCORED'),
  scoreRevision: z.number().int().positive(),
});
const recusalResultSchema = qualificationResultSchema.extend({ decision: z.literal('RECUSED') });
export type ScoringResult = z.infer<typeof storedScoreSchema> | z.infer<typeof recusalResultSchema>;
export type StoredEvaluationResult = QualificationResult | ScoringResult;

const decisionCommandTag = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .describe(
    'Lowercase HMAC-SHA256 hex keyed by the unique random Idempotency-Key over UTF-8 compact JSON ["rfq-decision:v1",organizationId,evaluatorId (rasta_uid),rfqId,quotationId,decision,reasonCode or null].',
  );
export const scoringResultSchema = z.discriminatedUnion('decision', [
  storedScoreSchema.extend({
    scoreCommandTag: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe(
        'Lowercase HMAC-SHA256 hex keyed by the unique random Idempotency-Key over UTF-8 compact JSON ["rfq-score:v1",organizationId,rfqId,quotationId,criterionCode,scoreScaled,expectedRevision or null].',
      ),
  }),
  recusalResultSchema.extend({ decisionCommandTag }),
]);
export const evaluationResultSchema = z.union([
  qualificationResultSchema.extend({ decisionCommandTag }),
  ...scoringResultSchema.options,
]);
export type EvaluationResult = z.infer<typeof evaluationResultSchema>;

const disqualificationTagSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const evaluationQuerySchema = z.strictObject({
  disqualification: disqualificationTagSchema
    .optional()
    .describe(
      'Check only your own disqualification. SHA-256 hex of JSON.stringify(["rfq-disqualification:v1", organizationId, actorId, rfqId, quotationId]). Omit reasons and submission keys.',
    ),
});
export type EvaluationQuery = z.infer<typeof evaluationQuerySchema>;

export const evaluationMatrixSchema = z.strictObject({
  rfqId: openingId,
  ownDisqualification: disqualificationTagSchema
    .nullable()
    .optional()
    .describe(
      'Only during EVALUATING when requested. Echoes the tag for your verified disqualification, otherwise null.',
    ),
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
