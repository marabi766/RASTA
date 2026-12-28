import { verifyPolicy } from './policy-verification';

describe('fixture coverage periods', () => {
  const scope = {
    organizationId: 'ORG-TEST-A',
    assetId: 'AST-TEST-1',
    id: 'INS-TEST-1',
    ownershipGeneration: 2,
  };
  const terms = {
    ...scope,
    policyNumber: 'TEST-POLICY',
    insurerName: 'بیمه نمونه',
    coverage: 'THIRD_PARTY',
  };
  const sale = {
    ...terms,
    validFrom: new Date('2026-03-01T00:00:00.000Z'),
    validTo: new Date('2027-03-01T00:00:00.000Z'),
  };
  const evidence = {
    ...terms,
    validFrom: '2026-03-01T00:00:00Z',
    validTo: '2027-03-01T00:00:00.000Z',
  };
  const fixture = { source: 'FIXTURE', live: 'UNCONFIRMED' };
  const dated = { ...fixture, scope: 'IDENTITY_AND_PERIOD' };

  it('matches exact sale instants and sends only the ownership scope', async () => {
    const lookup = jest.fn().mockResolvedValue(evidence);
    await expect(verifyPolicy({ lookup }, sale)).resolves.toStrictEqual({
      ...dated,
      result: 'MATCH',
    });
    expect(lookup.mock.calls).toStrictEqual([[scope]]);
  });

  it('discards valid evidence arriving after the deadline and can match on retry', async () => {
    let deliver!: (reply: typeof evidence) => void;
    const reply = new Promise<typeof evidence>((resolve) => {
      deliver = resolve;
    });
    const pending = verifyPolicy({ lookup: () => reply }, sale);

    // Let the one-second deadline elapse while its timer callback is still queued.
    const afterDeadlineMs = 1_050;
    const waiter = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    Atomics.wait(waiter, 0, 0, afterDeadlineMs);
    deliver(evidence);

    await expect(pending).resolves.toStrictEqual({ ...fixture, result: 'UNAVAILABLE' });
    await expect(verifyPolicy({ lookup: () => evidence }, sale)).resolves.toStrictEqual({
      ...dated,
      result: 'MATCH',
    });
  });

  it('preserves comparisons for seed references without a period', async () => {
    await expect(verifyPolicy({ lookup: () => terms }, sale)).resolves.toStrictEqual({
      ...fixture,
      scope: 'IDENTITY_ONLY',
      result: 'MATCH',
    });
  });

  it('limits undated differences to identity without disclosing the reference', async () => {
    const lookup = () => ({ ...terms, policyNumber: 'private-test-marker' });
    await expect(verifyPolicy({ lookup }, sale)).resolves.toStrictEqual({
      ...fixture,
      scope: 'IDENTITY_ONLY',
      result: 'MISMATCH',
      mismatchedFields: ['policyNumber'],
    });
  });

  it.each([
    ['validFrom', '2027-03-02T00:00:00Z'],
    ['validTo', '2028-02-29T00:00:00.001Z'],
  ])('names only the shifted renewal boundary %s', async (field, shifted) => {
    const renewal = {
      ...terms,
      id: 'INS-TEST-2',
      validFrom: sale.validTo,
      validTo: new Date('2028-02-29T00:00:00Z'),
    };
    const lookup = () => ({
      ...terms,
      id: 'INS-TEST-2',
      validFrom: '2027-03-01T00:00:00Z',
      validTo: '2028-02-29T00:00:00Z',
      [field]: shifted,
    });
    await expect(verifyPolicy({ lookup }, renewal)).resolves.toStrictEqual({
      ...dated,
      result: 'MISMATCH',
      mismatchedFields: [field],
    });
  });

  it('combines differing terms and boundaries without returning reference values', async () => {
    const lookup = () => ({
      ...evidence,
      policyNumber: 'private-test-marker',
      validFrom: '2026-03-02T00:00:00Z',
      validTo: '2027-03-02T00:00:00Z',
    });
    await expect(verifyPolicy({ lookup }, sale)).resolves.toStrictEqual({
      ...dated,
      result: 'MISMATCH',
      mismatchedFields: ['policyNumber', 'validFrom', 'validTo'],
    });
  });

  it('withholds comparison when the recorded period is invalid', async () => {
    const invalid = { ...sale, validFrom: new Date(Number.NaN) };
    await expect(verifyPolicy({ lookup: () => evidence }, invalid)).resolves.toStrictEqual({
      ...fixture,
      result: 'UNAVAILABLE',
    });
  });

  it.each([
    { ...terms, validFrom: evidence.validFrom },
    { ...terms, validTo: evidence.validTo },
    { ...terms, scope: 'IDENTITY_AND_PERIOD' },
    { ...evidence, premiumMinor: '9007199254740993' },
    { ...evidence, validFrom: '2026-02-29T00:00:00Z' },
    { ...evidence, validTo: 'private-test-marker' },
    { ...evidence, validTo: '2027-03-01T00:00:00' },
    { ...evidence, validTo: '2027-03-01T00:00:00.000001Z' },
    { ...evidence, validTo: null },
    { ...evidence, validTo: evidence.validFrom },
    { ...evidence, validFrom: '2028-03-01T00:00:00Z' },
    { ...evidence, ownershipGeneration: 1 },
    { ...evidence, organizationId: 'ORG-TEST-B' },
  ])('withholds comparison for malformed or out-of-scope periods %#', async (reply) => {
    await expect(verifyPolicy({ lookup: () => reply }, sale)).resolves.toStrictEqual({
      ...fixture,
      result: 'UNAVAILABLE',
    });
  });
});
