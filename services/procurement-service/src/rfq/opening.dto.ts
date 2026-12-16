import { quotationSubmittedPayloadSchema, isoDateTime } from '@rasta/contracts';
import { z } from 'zod';

export const OPEN_ENDPOINT = 'POST /v1/rfqs/{id}/open-quotations';
export const openingId = quotationSubmittedPayloadSchema.shape.rfqId;
const version = z.number().int().positive().max(2147483647);
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
export const openingProposalSchema = z.strictObject({
  rfqId: openingId,
  version,
  proposedBy: z.string().min(1).max(64),
  proposedAt: z.string().check(isoDateTime()),
  salt: z.uuid(),
  issuerHash: fingerprint,
  subjectHash: fingerprint,
  digest: z.string().regex(/^hmac-v1:[a-z0-9][a-z0-9-]{0,31}:[0-9a-f]{64}:[0-9a-f]{64}$/),
});
export const openQuotationsSchema = z.strictObject({
  expectedVersion: version,
  proposal: openingProposalSchema.optional(),
});
export const openedSchema = z.strictObject({
  rfqId: openingId,
  status: z.literal('EVALUATING'),
  version,
});
export type OpeningProposal = z.infer<typeof openingProposalSchema>;
export type OpenQuotations = z.infer<typeof openQuotationsSchema>;
export type OpeningResult = OpeningProposal | z.infer<typeof openedSchema>;
