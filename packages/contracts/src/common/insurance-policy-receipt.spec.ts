import { createHmac } from 'node:crypto';
import {
  insurancePolicyReceiptMessage,
  insurancePolicyReceiptProof,
  insurancePolicyReceiptProofSchema,
  type InsurancePolicyReceipt,
} from './insurance-policy-receipt';

const scope = { organizationId: 'ORG_A', assetId: 'AST_A', idempotencyKey: 'sub_a' };
const credential = 'synthetic-current-bearer';
const receipt: InsurancePolicyReceipt = {
  id: 'INS_A',
  policyNumber: 'POL-1',
  insurerName: 'بیمه نمونه',
  coverage: 'THIRD_PARTY',
  premiumMinor: '9007199254740993',
  insuredValueMinor: '0',
  validFrom: '2026-03-20T20:30:00.000Z',
  validTo: '2027-03-20T20:30:00.000Z',
  status: 'ACTIVE',
  daysUntilExpiry: 32,
};
const proof = insurancePolicyReceiptProof(createHmac, credential, scope, receipt);

describe('insurance policy receipt', () => {
  it('authenticates only the public projection with the current credential', () => {
    const extended = { ...receipt, documentId: 'DOC_PRIVATE', receiptProof: 'old-proof' };
    const message = insurancePolicyReceiptMessage('ORG_A', 'AST_A', 'sub_a', extended);
    expect(message).not.toContain(credential);
    expect(message).not.toContain(extended.documentId);
    expect(message).not.toContain(extended.receiptProof);
    expect(proof).toBe(createHmac('sha256', credential).update(message).digest('base64url'));
    expect(insurancePolicyReceiptProofSchema.parse(proof)).toHaveLength(43);
    expect(insurancePolicyReceiptProof(createHmac, 'refreshed-bearer', scope, receipt)).not.toBe(
      proof,
    );
  });

  it.each(Object.keys(scope))('binds %s even with the same credential', (field) => {
    const changed = { ...scope, [field]: 'other' };
    expect(insurancePolicyReceiptProof(createHmac, credential, changed, receipt)).not.toBe(proof);
  });

  const changes: InsurancePolicyReceipt = {
    id: 'INS_B',
    policyNumber: 'POL-2',
    insurerName: 'بیمه دیگر',
    coverage: 'COMPREHENSIVE',
    premiumMinor: '9007199254740992',
    insuredValueMinor: null,
    validFrom: '2026-03-21T20:30:00.000Z',
    validTo: '2027-03-21T20:30:00.000Z',
    status: 'CANCELLED',
    daysUntilExpiry: 31,
  };
  it.each(Object.entries(changes))('binds the original %s', (field, value) => {
    const changed = { ...receipt, [field]: value };
    expect(insurancePolicyReceiptProof(createHmac, credential, scope, changed)).not.toBe(proof);
  });
});
