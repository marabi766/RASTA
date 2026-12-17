import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { amountMinorSchema } from './money';

const RECEIPT_DOMAIN = 'rasta:insurance-policy-receipt:v2';
const rial = amountMinorSchema.regex(/^(0|[1-9]\d*)$/).nullable();

export const insurancePolicyCompletionSchema = z.strictObject({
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
});

export const insurancePolicyReceiptSchema = insurancePolicyCompletionSchema.extend({
  receiptProof: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export type InsurancePolicyCompletion = z.infer<typeof insurancePolicyCompletionSchema>;
export type InsurancePolicyReceipt = z.infer<typeof insurancePolicyReceiptSchema>;

/** Bind the response to the current bearer. Never persist it or the MAC. */
export function insurancePolicyReceiptProof(
  organizationId: string,
  assetId: string,
  submissionId: string,
  policy: InsurancePolicyCompletion,
  accessToken: string,
): string {
  if (!accessToken.trim()) throw new Error('Missing receipt credential');
  const tuple = [
    RECEIPT_DOMAIN,
    organizationId,
    assetId,
    submissionId.trim(),
    policy.id,
    policy.status,
    policy.policyNumber,
    policy.insurerName,
    policy.coverage,
    policy.validFrom,
    policy.validTo,
    policy.premiumMinor,
    policy.insuredValueMinor,
    policy.daysUntilExpiry,
  ];
  return createHmac('sha256', accessToken).update(JSON.stringify(tuple)).digest('base64url');
}

export function scopedPolicyReceiptSchema(
  organizationId: string,
  assetId: string,
  submissionId: string,
  accessToken: string,
): z.ZodType<InsurancePolicyReceipt> {
  return insurancePolicyReceiptSchema.refine((receipt) => {
    if (!accessToken.trim()) return false;
    const expected = Buffer.from(
      insurancePolicyReceiptProof(organizationId, assetId, submissionId, receipt, accessToken),
    );
    const actual = Buffer.from(receipt.receiptProof);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
}
