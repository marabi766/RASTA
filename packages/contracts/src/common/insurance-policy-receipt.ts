import type { createHmac } from 'node:crypto';
import { z } from 'zod';

export const insurancePolicyReceiptProofSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

interface InsurancePolicyReceiptScope {
  readonly organizationId: string;
  readonly assetId: string;
  readonly idempotencyKey: string;
}

export interface InsurancePolicyReceipt {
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
  receipt: InsurancePolicyReceipt,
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

/** Inject Node's HMAC so the contracts barrel remains safe for browser imports.
 * The current request credential is only the MAC key, never a message field. */
export function insurancePolicyReceiptProof(
  hmac: typeof createHmac,
  bearer: string,
  { organizationId, assetId, idempotencyKey }: InsurancePolicyReceiptScope,
  receipt: InsurancePolicyReceipt,
): string {
  return hmac('sha256', bearer)
    .update(insurancePolicyReceiptMessage(organizationId, assetId, idempotencyKey, receipt))
    .digest('base64url');
}
