import { createHmac } from 'node:crypto';
import {
  insurancePolicyCompletionSchema,
  scopedPolicyReceiptSchema,
  insurancePolicyReceiptMessage,
  insurancePolicyReceiptProof,
  insurancePolicyReceiptProofSchema,
  type InsurancePolicyReceiptFields,
} from './insurance-policy-receipt';

const scope = { organizationId: 'ORG_A', assetId: 'AST_A', idempotencyKey: 'sub_a' };
const credential = 'synthetic-current-bearer';
const receipt: InsurancePolicyReceiptFields = {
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

it('loads the public receipt exports without loading Node crypto', async () => {
  const loadCrypto = jest.fn(() => {
    throw new Error('Node crypto unavailable');
  });
  jest.doMock('node:crypto', loadCrypto);
  try {
    await jest.isolateModulesAsync(async () => {
      const contracts = await import('../index');
      expect(contracts.insurancePolicyReceiptProofSchema.parse(proof)).toBe(proof);
      expect(contracts.insurancePolicyReceiptProof(createHmac, credential, scope, receipt)).toBe(
        proof,
      );
      expect(loadCrypto).not.toHaveBeenCalled();
    });
  } finally {
    jest.dontMock('node:crypto');
  }
});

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

  const wire = { ...receipt, receiptProof: proof };
  const schema = scopedPolicyReceiptSchema('ORG_A', 'AST_A', 'sub_a', credential);

  it('accepts a signed v1 wire receipt only with the original credential', () => {
    expect(schema.parse(wire)).toEqual(wire);
    for (const token of ['synthetic-refreshed', '  ']) {
      expect(
        scopedPolicyReceiptSchema('ORG_A', 'AST_A', 'sub_a', token).safeParse(wire).success,
      ).toBe(false);
    }
  });

  it.each(Object.keys(scope))('binds %s even with the same credential', (field) => {
    const changed = { ...scope, [field]: 'other' };
    expect(insurancePolicyReceiptProof(createHmac, credential, changed, receipt)).not.toBe(proof);
    const { organizationId, assetId, idempotencyKey } = changed;
    expect(
      scopedPolicyReceiptSchema(organizationId, assetId, idempotencyKey, credential).safeParse(wire)
        .success,
    ).toBe(false);
  });

  const changes: InsurancePolicyReceiptFields = {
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
    expect(schema.safeParse({ ...wire, [field]: value }).success).toBe(false);
  });
});

describe('insurance policy receipt v2', () => {
  const view = {
    id: 'INS_1',
    status: 'ACTIVE' as const,
    policyNumber: 'P-1',
    insurerName: 'بیمه',
    coverage: 'LIABILITY',
    validFrom: '2099-01-01T00:00:00.000Z',
    validTo: '2099-12-31T00:00:00.000Z',
    premiumMinor: '9007199254740993',
    insuredValueMinor: null,
    daysUntilExpiry: 300,
  };
  const scope = ['ORG_1', 'AST_1', 'submission-1'] as const;
  const token = 'synthetic-current';
  const schema = scopedPolicyReceiptSchema(...scope, token);
  const receipt = { ...view, receiptProof: insurancePolicyReceiptProof(...scope, view, token) };

  it('pins the v2 UTF-8 field order and unpadded HMAC encoding', () => {
    expect(insurancePolicyReceiptProof(scope[0], scope[1], ' submission-1 ', view, token)).toBe(
      '9ARQiVn7uwi_iUrara30Z2ATFafz0asWfdQLo1Z0lcw',
    );
  });

  it('separates the stored view from the credential-bound wire response', () => {
    expect(insurancePolicyCompletionSchema.parse(view)).toEqual(view);
    expect(insurancePolicyCompletionSchema.safeParse(receipt).success).toBe(false);
    expect(schema.safeParse(view).success).toBe(false);
    expect(schema.parse(receipt)).toEqual(receipt);
    expect(receipt.receiptProof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const credential of ['synthetic-refreshed', '']) {
      expect(scopedPolicyReceiptSchema(...scope, credential).safeParse(receipt).success).toBe(
        false,
      );
    }
  });

  it.each([
    { id: 'INS_2' },
    { status: 'EXPIRED' },
    { policyNumber: 'P-2' },
    { insurerName: 'دیگر' },
    { coverage: 'OTHER' },
    { validFrom: '2099-01-02T00:00:00.000Z' },
    { validTo: '2099-12-30T00:00:00.000Z' },
    { premiumMinor: '9007199254740992' },
    { insuredValueMinor: '0' },
    { daysUntilExpiry: 301 },
    { receiptProof: '0'.repeat(43) },
    { documentId: 'DOC_PRIVATE' },
    { receiptProof: '0'.repeat(64) },
  ])('refuses a change to %j', (change) => {
    expect(schema.safeParse({ ...receipt, ...change }).success).toBe(false);
  });

  it('separates every scope component and preserves identifier boundaries', () => {
    for (const other of [
      ['ORG_2', scope[1], scope[2]],
      [scope[0], 'AST_2', scope[2]],
      [scope[0], scope[1], 'submission-2'],
    ] as const) {
      expect(
        scopedPolicyReceiptSchema(other[0], other[1], other[2], token).safeParse(receipt).success,
      ).toBe(false);
    }
    expect(insurancePolicyReceiptProof('org', 'a:b', 'c:submission', view, token)).not.toBe(
      insurancePolicyReceiptProof('org', 'a', 'b:c:submission', view, token),
    );
  });
});
