import { isDeepStrictEqual } from 'node:util';
import { quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { MAX_AMOUNT_MINOR, reviewedQuotationSchema } from '../quotation/dto';
import { SHA256_HEX } from '../quotation/sealing';
import { rfqViewSchema } from '../rfq/dto';
import { evaluateSchema, qualificationResultSchema } from '../rfq/qualification.dto';
import { ruleRefusal } from '../shared/refusal';
import type { SelectionBinding } from './selection';

const { organizationId, rfqId, quotationId, supplierOrganizationId } =
  quotationSubmittedPayloadSchema.shape;
const bidIdentity = {
  organizationId,
  rfqId,
  quotationId,
  supplierOrganizationId,
  revision: qualificationResultSchema.shape.revision,
};
const openedBidSchema = reviewedQuotationSchema.extend({
  ...bidIdentity,
  withdrawnAt: z.null(),
});
export type VerifiedOpenedBid = z.infer<typeof openedBidSchema>;

const selectionSchema = z.strictObject({
  ...bidIdentity,
  rfqVersion: evaluateSchema.shape.expectedVersion,
  matrixDigest: z.string().regex(SHA256_HEX),
  quantity: rfqViewSchema.shape.totalQuantity,
  rank: z.number().int().positive(),
  tied: z.boolean(),
  justification: z.string().min(1).nullable(),
});

export type ApprovalTerms = SelectionBinding &
  Readonly<{ unitPriceMinor: string; amountMinor: string }>;

function stale(): never {
  const message = 'Purchase order terms changed';
  throw new RastaError('CONFLICT', message, {
    details: [{ path: 'purchaseOrder', code: 'APPROVAL_STALE', message }],
    internalContext: { refusals: ['APPROVAL_STALE'] },
  });
}

/**
 * ADR-070 §6. Internal, price-sensitive snapshot. Under the same RFQ lock the authorized
 * caller supplies bindSelection's result and verifyEnvelopes' reviewed bid enriched from
 * its own locked row. Neither argument may come from the requester. No approval is implied.
 */
export function bindApprovalTerms(
  selection: SelectionBinding,
  opened: VerifiedOpenedBid,
): ApprovalTerms {
  const chosen = selectionSchema.safeParse(selection);
  const reviewed = openedBidSchema.safeParse(opened);
  if (!chosen.success || !reviewed.success) throw RastaError.validation([]);

  const binding = chosen.data;
  const bid = reviewed.data;
  if (
    binding.organizationId !== bid.organizationId ||
    binding.rfqId !== bid.rfqId ||
    binding.quotationId !== bid.quotationId ||
    binding.supplierOrganizationId !== bid.supplierOrganizationId
  )
    throw RastaError.notFound('Quotation');
  if (binding.revision !== bid.revision) stale();

  const { unitPriceMinor } = bid.content;
  const amount = BigInt(unitPriceMinor) * BigInt(binding.quantity);
  if (amount > MAX_AMOUNT_MINOR)
    throw ruleRefusal('Quotation amount out of range', 'quotation', [
      'QUOTATION_AMOUNT_OUT_OF_RANGE',
    ]);

  return Object.freeze({ ...binding, unitPriceMinor, amountMinor: amount.toString() });
}

/** Rebuild from fresh evidence. Compare stored JSON exactly, without coercion or normalization. */
export function assertApprovalTermsCurrent(
  stored: unknown,
  selection: SelectionBinding,
  opened: VerifiedOpenedBid,
): void {
  if (!isDeepStrictEqual(stored, bindApprovalTerms(selection, opened))) stale();
}
