import {
  insurancePolicyCompletionSchema,
  insurancePolicyReceiptProof,
  scopedPolicyReceiptSchema,
} from './insurance-policy-receipt';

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
