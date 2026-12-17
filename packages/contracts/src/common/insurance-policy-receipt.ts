import { createHash } from 'node:crypto';
import { z } from 'zod';
import { amountMinorSchema } from './money';

const RECEIPT_DOMAIN = 'rasta:insurance-policy-receipt:v1';

/** Server-side correlation over an authenticated channel. Never echo the key or scope. */
export function insurancePolicyReceiptProof(
  organizationId: string,
  assetId: string,
  submissionId: string,
  policyId: string,
): string {
  const tuple = [RECEIPT_DOMAIN, organizationId, assetId, submissionId, policyId];
  return createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

const rial = amountMinorSchema.regex(/^(0|[1-9]\d*)$/).nullable();

export const insurancePolicyReceiptSchema = z.strictObject({
  id: z.string().regex(/^\S+$/u),
  status: z.literal('ACTIVE'),
  policyNumber: z.string().min(1),
  insurerName: z.string().min(1),
  coverage: z.string().min(1),
  validFrom: z.iso.datetime(),
  validTo: z.iso.datetime(),
  premiumMinor: rial,
  insuredValueMinor: rial,
  daysUntilExpiry: z.number().int(),
  receiptProof: z.string().regex(/^[a-f0-9]{64}$/),
});

export type InsurancePolicyReceipt = z.infer<typeof insurancePolicyReceiptSchema>;

export function scopedPolicyReceiptSchema(
  organizationId: string,
  assetId: string,
  submissionId: string,
): z.ZodType<InsurancePolicyReceipt> {
  return insurancePolicyReceiptSchema.refine(
    ({ id, receiptProof }) =>
      receiptProof === insurancePolicyReceiptProof(organizationId, assetId, submissionId, id),
  );
}
