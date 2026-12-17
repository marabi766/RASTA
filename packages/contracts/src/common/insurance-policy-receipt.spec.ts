import { insurancePolicyReceiptProof } from './insurance-policy-receipt';

describe('insurance policy receipt v1', () => {
  it('keeps the original wire proof stable across deployments and retries', () => {
    expect(insurancePolicyReceiptProof('ORG_1', 'AST_1', 'submission-1', 'INS_1')).toBe(
      'd90dd4fa09e2a91f4773a5a66f8c132268e2d76d133d684fa97bac493c5f0e68',
    );
  });

  it('keeps boundaries between identifiers even when they contain delimiters', () => {
    expect(insurancePolicyReceiptProof('org', 'a:b', 'c:submission', 'policy')).not.toBe(
      insurancePolicyReceiptProof('org', 'a', 'b:c:submission', 'policy'),
    );
  });
});
