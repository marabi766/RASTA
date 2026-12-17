import { z } from 'zod';
import { mockCaptureFailureCode, mockRefundTerms } from './mock.provider';
import { hasRefundReference, refundTermsSchema, type RefundStatusQuery } from './provider';

export { hasRefundReference, refundTermsSchema } from './provider';

export type RefundAttempt = RefundStatusQuery & { simulated: boolean };

const identifier = z.string().refine(hasRefundReference);
const attempt = {
  ...refundTermsSchema.shape,
  paymentIntentId: identifier,
  providerReference: z.string().regex(/^\S+$/),
  idempotencyKey: identifier,
  simulated: z.literal(true),
};

// A refusal may omit its optional code. If supplied, only a definite
// refusal is evidence the funds stayed put. ALREADY_REFUNDED, timeouts
// and unfamiliar codes must leave the attempt open (ADR-064).
const declineCode = z
  .enum(['NOT_PERMITTED', 'PROVIDER_DECLINED', 'INSUFFICIENT_FUNDS', 'REFUND_DECLINED'])
  .optional();

export const refundResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ ...attempt, outcome: z.literal('REFUNDED') }),
  z.strictObject({ ...attempt, outcome: z.literal('FAILED'), failureCode: declineCode }),
]);

export const simulatedRefund = refundResultSchema.transform((reply) =>
  reply.outcome === 'FAILED' ? { ...reply, outcome: 'DECLINED' as const } : reply,
);

export const unknownRefundStatusSchema = z.strictObject({
  refund: z.literal('UNKNOWN'),
  simulated: z.literal(true),
  authoritative: z.literal(false),
});

export const refundStatusSchema = z
  .object({
    refund: z.enum(['REFUNDED', 'DECLINED', 'NOT_FOUND', 'UNKNOWN']),
    ...attempt,
    authoritative: z.boolean(),
    failureCode: declineCode,
  })
  .strict()
  .refine((reply) => reply.refund === 'DECLINED' || reply.failureCode === undefined);

/** Apply the same evidence rules to the immediate reply and to recovery (ADR-064). */
export function matchesRefundAttempt(
  reply:
    | z.infer<typeof simulatedRefund>
    | z.infer<typeof refundStatusSchema>
    | z.infer<typeof refundResultSchema>,
  expected: RefundAttempt,
): boolean {
  if (
    !refundTermsSchema.safeParse(expected).success ||
    reply.simulated !== expected.simulated ||
    reply.paymentIntentId !== expected.paymentIntentId ||
    reply.providerReference !== expected.providerReference ||
    reply.idempotencyKey !== expected.idempotencyKey ||
    reply.amountMinor !== expected.amountMinor ||
    reply.currency !== expected.currency
  ) {
    return false;
  }

  const outcome = 'outcome' in reply ? reply.outcome : reply.refund;
  // An empty provider cache proves nothing, even for a deterministic directive.
  if (outcome === 'UNKNOWN') return true;
  const terms = mockRefundTerms(expected.providerReference);
  if (terms.hangs || mockCaptureFailureCode(expected.providerReference)) return false;
  if (terms.failureCode !== undefined) {
    return (
      (outcome === 'DECLINED' || outcome === 'FAILED') &&
      'failureCode' in reply &&
      reply.failureCode === terms.failureCode
    );
  }
  // A lost reply can be recovered by status or by replaying the same key.
  // Plain references retain the provider's ordinary decline and absence contract.
  return !terms.losesReply || outcome === 'REFUNDED';
}
