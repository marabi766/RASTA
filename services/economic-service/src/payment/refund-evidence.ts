import { z } from 'zod';
import type { RefundStatusQuery } from './provider';

export type RefundAttempt = RefundStatusQuery & { simulated: boolean };

const identifier = z.string().refine(hasRefundReference);
const attempt = {
  paymentIntentId: identifier,
  providerReference: identifier,
  idempotencyKey: identifier,
  simulated: z.boolean(),
};

// A provider can attest only to the same intent, capture, attempt and money mode.
export function matchesRefundAttempt(reply: RefundAttempt, expected: RefundAttempt): boolean {
  return (
    !!expected &&
    reply.paymentIntentId === expected.paymentIntentId &&
    reply.providerReference === expected.providerReference &&
    reply.idempotencyKey === expected.idempotencyKey &&
    reply.simulated === expected.simulated
  );
}

// A refusal may omit its optional code. If supplied, only a definite
// refusal is evidence the funds stayed put. ALREADY_REFUNDED, timeouts
// and unfamiliar codes must leave the attempt open (ADR-064).
const declineCode = z
  .enum(['NOT_PERMITTED', 'PROVIDER_DECLINED', 'INSUFFICIENT_FUNDS', 'REFUND_DECLINED'])
  .optional();

export const refundResultSchema = z
  .object({
    outcome: z.enum(['REFUNDED', 'FAILED']),
    ...attempt,
    failureCode: declineCode,
  })
  .strict()
  .refine((reply) => reply.outcome === 'FAILED' || reply.failureCode === undefined);

export const refundStatusSchema = z
  .object({
    refund: z.enum(['REFUNDED', 'DECLINED', 'NOT_FOUND', 'UNKNOWN']),
    ...attempt,
    authoritative: z.boolean(),
    failureCode: declineCode,
  })
  .strict()
  .refine((reply) => reply.refund === 'DECLINED' || reply.failureCode === undefined);

export function hasRefundReference(reference: unknown): reference is string {
  return typeof reference === 'string' && reference.length > 0 && reference.trim() === reference;
}
