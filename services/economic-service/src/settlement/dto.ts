import { z } from 'zod';
import { numberInput } from '@rasta/contracts';
import { queryBoolean } from '@rasta/config';
import { cursorQueryParameter } from '../shared/cursor';

/**
 * Request shapes for the settlement API.
 *
 * Here rather than in the controller so the OpenAPI document can import it
 * without pulling a Nest controller — and its providers — into the document
 * builder. Every other module in this service is arranged the same way.
 */
export const listSettlementsQuerySchema = z
  .object({
    cursor: cursorQueryParameter,
    limit: numberInput(z.number().int().min(1).max(100)).prefault(25),
    /**
     * The payee view: settlements that paid this organization.
     *
     * `queryBoolean` rather than `z.coerce.boolean()`. The coercion applies
     * JavaScript's `Boolean()`, under which every non-empty string is true, so
     * `?incoming=false` served the payee view instead of the payer view the
     * caller asked for — two different answers to "what did I pay", chosen by
     * a parser rather than by the request.
     */
    incoming: queryBoolean(false),
  })
  .strict();

export type ListSettlementsQuery = z.infer<typeof listSettlementsQuerySchema>;

export const settlementIdSchema = z.string().regex(/^STL_[0-9A-HJKMNP-TV-Z]{26}$/);
export const returnIdSchema = z.string().regex(/^RET_[0-9A-HJKMNP-TV-Z]{26}$/);
export const settlementReversalIdSchema = z.string().regex(/^SRV_[0-9A-HJKMNP-TV-Z]{26}$/);

// Proposals, actors, evidence and reasons never cross this boundary.
export const returnReversalSchema = z
  .object({
    settlementId: settlementIdSchema,
    transactionId: z.string().min(1),
    orderId: z.string().min(1),
    returnRequestId: returnIdSchema,
    payerOrganizationId: z.string().min(1),
    payeeOrganizationId: z.string().min(1),
    grossAmountMinor: z.string().regex(/^[1-9]\d*$/),
    currency: z.literal('IRR'),
    simulated: z.literal(true),
    outcome: z.union([
      z.object({ status: z.enum(['UNLINKED', 'PENDING', 'REJECTED']) }).strict(),
      z
        .object({
          status: z.literal('APPLIED'),
          grossMinor: z.string().regex(/^[1-9]\d*$/),
          reversalId: settlementReversalIdSchema.describe(
            'Payer lookup reference for the posted reversal. Reward effects require separate verification.',
          ),
        })
        .strict(),
    ]),
  })
  .strict();

export type ReturnReversal = z.infer<typeof returnReversalSchema>;
