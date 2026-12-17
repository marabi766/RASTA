import type { createHmac } from 'node:crypto';
import { z } from 'zod';

import { amountMinorSchema } from './money';

export const insurancePolicyReceiptProofSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

interface InsurancePolicyReceiptScope {
  readonly organizationId: string;
  readonly assetId: string;
  readonly idempotencyKey: string;
}

export interface InsurancePolicyReceiptFields {
  readonly id: string;
  readonly policyNumber: string;
  readonly insurerName: string;
  readonly coverage: string;
  readonly premiumMinor: string | null;
  readonly insuredValueMinor: string | null;
  readonly validFrom: string;
  readonly validTo: string;
  readonly status: string;
  readonly daysUntilExpiry: number;
}

/** Fixed order for the public 201 fields, independent of JSON property order. */
export function insurancePolicyReceiptMessage(
  organizationId: string,
  assetId: string,
  idempotencyKey: string,
  receipt: InsurancePolicyReceiptFields,
): string {
  return JSON.stringify([
    'rasta:insurance-policy:v1',
    organizationId,
    assetId,
    idempotencyKey,
    receipt.id,
    receipt.policyNumber,
    receipt.insurerName,
    receipt.coverage,
    receipt.premiumMinor,
    receipt.insuredValueMinor,
    receipt.validFrom,
    receipt.validTo,
    receipt.status,
    receipt.daysUntilExpiry,
  ]);
}

const RECEIPT_DOMAIN = 'rasta:insurance-policy-receipt:v2';
const rial = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .pipe(amountMinorSchema)
  .nullable();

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
  receiptProof: insurancePolicyReceiptProofSchema,
});

export type InsurancePolicyCompletion = z.infer<typeof insurancePolicyCompletionSchema>;
export type InsurancePolicyReceipt = z.infer<typeof insurancePolicyReceiptSchema>;

/** Resolve Node crypto only when signing or verifying on the server. The
 * contracts barrel is also imported by the browser. Preserve the v1 injected
 * signer for the published tuple while new policy writes use the v2 tuple. */
type LegacyProofArgs = [
  hmac: typeof createHmac,
  bearer: string,
  scope: InsurancePolicyReceiptScope,
  receipt: InsurancePolicyReceiptFields,
];
type ProofArgs = [
  organizationId: string,
  assetId: string,
  submissionId: string,
  policy: InsurancePolicyCompletion,
  accessToken: string,
];

export function insurancePolicyReceiptProof(...args: LegacyProofArgs | ProofArgs): string {
  if (args.length === 4) {
    const [hmac, bearer, { organizationId, assetId, idempotencyKey }, receipt] = args;
    if (!bearer.trim()) throw new Error('Missing receipt credential');
    return hmac('sha256', bearer)
      .update(insurancePolicyReceiptMessage(organizationId, assetId, idempotencyKey, receipt))
      .digest('base64url');
  }
  const [organizationId, assetId, submissionId, policy, accessToken] = args;
  const { createHmac } = process.getBuiltinModule('crypto');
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
    const { createHmac, timingSafeEqual } = process.getBuiltinModule('crypto');
    const expected = Buffer.from(
      insurancePolicyReceiptProof(organizationId, assetId, submissionId, receipt, accessToken),
    );
    const actual = Buffer.from(receipt.receiptProof);
    if (actual.length !== expected.length) return false;
    if (timingSafeEqual(actual, expected)) return true;
    // During rollout both versions authenticate every field and the same scope.
    const legacy = insurancePolicyReceiptProof(
      createHmac,
      accessToken,
      { organizationId, assetId, idempotencyKey: submissionId.trim() },
      receipt,
    );
    return timingSafeEqual(actual, Buffer.from(legacy));
  });
}
