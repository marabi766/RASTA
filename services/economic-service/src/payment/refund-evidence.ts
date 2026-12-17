import { z } from 'zod';
import { currencySchema, MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { MOCK_DIRECTIVE_CODES } from './mock.provider';
import type { RefundStatusQuery, RefundStatusResult } from './provider';

// ALREADY_REFUNDED says a different attempt returned the money. It proves
// neither a safe decline nor a successful refund for this key (ADR-064).
const declineCode = z.enum([...MOCK_DIRECTIVE_CODES, 'REFUND_DECLINED']).optional();
const evidence = {
  simulated: z.literal(true),
  paymentIntentId: z.string().min(1),
  providerReference: z.string().regex(/^\S+$/),
  idempotencyKey: z.string().min(1),
  amountMinor: z.bigint().positive().max(MAX_AMOUNT_MINOR),
  currency: currencySchema,
};

export function matchesRefundAttempt(
  reply: RefundStatusQuery,
  expected: RefundStatusQuery,
): boolean {
  return (
    reply.paymentIntentId === expected.paymentIntentId &&
    reply.providerReference === expected.providerReference &&
    reply.idempotencyKey === expected.idempotencyKey &&
    reply.amountMinor === expected.amountMinor &&
    reply.currency === expected.currency
  );
}

export const simulatedRefund = z
  .discriminatedUnion('outcome', [
    z.strictObject({ ...evidence, outcome: z.literal('REFUNDED') }),
    z.strictObject({ ...evidence, outcome: z.literal('FAILED'), failureCode: declineCode }),
  ])
  .transform((reply) =>
    reply.outcome === 'FAILED' ? { ...reply, outcome: 'DECLINED' as const } : reply,
  );

export function consistentRefundStatus({
  refund,
  failureCode,
}: Pick<RefundStatusResult, 'refund' | 'failureCode'>): boolean {
  return refund === 'DECLINED'
    ? declineCode.safeParse(failureCode).success
    : failureCode === undefined;
}

export const simulatedRefundStatus = z
  .strictObject({
    ...evidence,
    refund: z.enum(['REFUNDED', 'DECLINED', 'NOT_FOUND', 'UNKNOWN']),
    authoritative: z.boolean(),
    failureCode: z.string().optional(),
  })
  .refine(consistentRefundStatus);
