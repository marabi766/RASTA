import { z } from 'zod';

// A refusal may omit its optional code. If supplied, only a definite
// refusal is evidence the funds stayed put. ALREADY_REFUNDED, timeouts
// and unfamiliar codes must leave the attempt open (ADR-064).
const declineCode = z
  .enum(['NOT_PERMITTED', 'PROVIDER_DECLINED', 'INSUFFICIENT_FUNDS', 'REFUND_DECLINED'])
  .optional();

export const refundResultSchema = z
  .object({
    outcome: z.enum(['REFUNDED', 'FAILED']),
    providerReference: z.string().min(1),
    simulated: z.boolean(),
    failureCode: declineCode,
  })
  .strict()
  .refine((reply) => reply.outcome === 'FAILED' || reply.failureCode === undefined);

export const refundStatusSchema = z
  .object({
    refund: z.enum(['REFUNDED', 'DECLINED', 'NOT_FOUND', 'UNKNOWN']),
    authoritative: z.boolean(),
    simulated: z.boolean(),
    failureCode: declineCode,
  })
  .strict()
  .refine((reply) => reply.refund === 'DECLINED' || reply.failureCode === undefined);

export function hasRefundReference(reference: unknown): reference is string {
  return typeof reference === 'string' && reference.length > 0 && reference.trim() === reference;
}
