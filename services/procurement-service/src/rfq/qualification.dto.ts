import { isoDateTime, quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { z } from 'zod';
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
