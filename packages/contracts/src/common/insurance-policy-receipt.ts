interface InsurancePolicyReceipt {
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
