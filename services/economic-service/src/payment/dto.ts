import { z } from 'zod';
import {
  amountMinorSchema,
  digitsToBigInt,
  ID_PREFIXES,
  numberInput,
  prefixedIdSchema,
  seedIdSchema,
} from '@rasta/contracts';
import { EVIDENCE_REFERENCE_PATTERN } from '../events/events';
import { identifier } from '../shared/canonical';
import { cursorQueryParameter } from '../shared/cursor';

/**
 * Payment request shapes (ADR-024).
 *
 * Note what this API does **not** accept: no card number, no account number,
 * no CVV, no expiry. Those must never enter this process (AGENTS.md S-09), and
 * a real provider would be handed a token obtained by the client directly from
 * that provider. The absence is the design.
 */

export const topUpSchema = z
  .object({
    // zod runs this even when the pattern failed, with the raw text: only digits are converted.
    amountMinor: amountMinorSchema.refine(
      (value) => {
        const amount = digitsToBigInt(value);
        return amount === undefined || amount > 0n;
      },
      { message: 'A top-up must be positive' },
    ),
    /**
     * Mirrors the required `Idempotency-Key` header.
     *
     * Passed to the provider as well as stored, so a retry is deduplicated on
     * both sides of the boundary (docs/06 § 6.8).
     */
    idempotencyKey: identifier(z.string().trim().min(8).max(128)),
    /**
     * Opaque provider instruction.
     *
     * With a real provider this would be a tokenised instrument reference —
     * never the instrument itself. With the simulated provider it is how a
     * test asks for a specific failure (`fail:INSUFFICIENT_FUNDS`,
     * `fail-capture:<code>`), which is what makes the compensation paths
     * reachable deterministically instead of by chance.
     */
    instrument: identifier(z.string().trim().max(128)).optional(),
  })
  .strict();

export type TopUpDto = z.infer<typeof topUpSchema>;

export const recheckPaymentIdSchema = prefixedIdSchema(ID_PREFIXES.payment);
export const recheckPaymentSchema = z.strictObject({
  walletId: identifier(seedIdSchema(ID_PREFIXES.wallet)),
});
export type RecheckPaymentDto = z.infer<typeof recheckPaymentSchema>;

export const refundPaymentSchema = z
  .object({
    reason: z.string().trim().min(3).max(500),
  })
  .strict();

export type RefundPaymentDto = z.infer<typeof refundPaymentSchema>;

/** Why an operator acts: kept in this service, never on an event. */
const operatorReason = z.string().trim().min(3).max(500);

const reviewedEscalation = {
  expectedTaskId: identifier(z.string().regex(/^PRT_[A-Za-z0-9_-]{1,128}$/)),
  expectedEscalatedAt: z.iso.datetime({ precision: 3 }),
};

/**
 * An operator's proposed resolution of an unfinished refund (ADR-064 § 6,
 * step B3). The evidence is mandatory (Q-82) and a reference — a ticket or a
 * document id the provider's statement is filed under — never the statement
 * itself, and never free text: it travels on the event to audit-service.
 */
export const proposeResolutionSchema = z
  .object({
    ...reviewedEscalation,
    providerOutcome: z.enum(['REFUNDED', 'DECLINED', 'NOT_REACHED']),
    evidenceReference: z.string().trim().regex(EVIDENCE_REFERENCE_PATTERN, {
      message: 'An evidence reference is 3–128 letters, digits and . _ : / -',
    }),
    reason: operatorReason,
  })
  .strict();

export type ProposeResolutionDto = z.infer<typeof proposeResolutionSchema>;

/** Approving or rejecting: why, in words a second person can check. */
export const operatorDecisionSchema = z.object({ reason: operatorReason }).strict();

export type OperatorDecisionDto = z.infer<typeof operatorDecisionSchema>;

/** The exact escalation reviewed, including legacy PRT_<payment id> tasks. */
export const requeueSchema = operatorDecisionSchema.extend({
  ...reviewedEscalation,
  expectedStatus: z.literal('ESCALATED'),
});

export type RequeueDto = z.infer<typeof requeueSchema>;

const paymentPageSchema = z
  .object({
    cursor: cursorQueryParameter,
    limit: numberInput(z.number().int().min(1).max(100)).prefault(25),
  })
  .strict();

const optionalQueryFlag = z
  .enum(['true', 'false'])
  .transform((value) => value === 'true')
  .optional();

export const listPaymentsQuerySchema = paymentPageSchema
  .extend({
    unresolved: optionalQueryFlag,
    pendingRefund: optionalQueryFlag,
  })
  .refine(({ unresolved, pendingRefund }) => !(unresolved && pendingRefund), {
    path: ['pendingRefund'],
    message: 'Choose either pendingRefund or unresolved',
  });

export type ListPaymentsQuery = z.infer<typeof listPaymentsQuerySchema>;

export const refundKinds = ['REFUND', 'UNCREDITED_REFUND'] as const;

export const listEscalatedReconciliationsQuerySchema = paymentPageSchema.extend({
  kind: z.enum(refundKinds).optional(),
  awaitingReview: optionalQueryFlag,
  cursor: cursorQueryParameter
    .unwrap()
    .regex(/^[A-Za-z0-9_-]{1,128}$/)
    .optional(),
});

export type ListEscalatedReconciliationsQuery = z.infer<
  typeof listEscalatedReconciliationsQuerySchema
>;

export type PaymentJournalStatus = 'POSTED' | 'UNVERIFIED' | null;

export interface PaymentIntentView {
  id: string;
  organizationId: string;
  walletId: string;
  transactionId: string | null;
  provider: string;
  /** Always true in this MVP. Carried explicitly so no caller has to assume. */
  simulated: boolean;
  amountMinor: string;
  currency: string;
  status: string;
  providerReference: string | null;
  failureReason: string | null;
  createdAt: string;
  authorizedAt: string | null;
  capturedAt: string | null;
  failedAt: string | null;
  refundedAt: string | null;
}
