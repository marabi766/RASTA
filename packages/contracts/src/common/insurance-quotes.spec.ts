import {
  insuranceComparisonSchema,
  insuranceOfferSchema,
  insuranceWindowSchema,
} from './insurance-quotes';
import { MAX_AMOUNT_MINOR } from './money';

const window = {
  coverage: 'THIRD_PARTY',
  validFrom: '2028-02-29T00:00:00.000Z',
  validTo: '2029-02-28T00:00:00.000Z',
};
const offer = {
  status: 'AVAILABLE',
  currency: 'IRR',
  premiumMinor: MAX_AMOUNT_MINOR.toString(),
  deductibleMinor: '0',
};

describe('insurance comparison wire contract', () => {
  it('preserves the largest premium and a zero deductible exactly', () => {
    const payload = {
      source: 'FIXTURE',
      window,
      offers: { sampleA: offer, sampleB: { status: 'UNAVAILABLE' } },
    };
    expect(insuranceComparisonSchema.parse(payload)).toEqual(payload);
    expect(insuranceComparisonSchema.safeParse({ ...payload, source: 'LIVE' }).success).toBe(false);
  });

  it.each([
    '0',
    '-1',
    '+1',
    '01',
    '1.0',
    '1e2',
    '۱',
    1,
    (MAX_AMOUNT_MINOR + 1n).toString(),
    '1'.repeat(1000),
  ])('rejects noncanonical, zero or out-of-range premium %#', (premiumMinor) => {
    expect(insuranceOfferSchema.safeParse({ ...offer, premiumMinor }).success).toBe(false);
  });

  it.each([
    { currency: 'USD' },
    { deductibleMinor: '-1' },
    { deductibleMinor: (MAX_AMOUNT_MINOR + 1n).toString() },
    { policyNumber: 'private' },
  ])('refuses a different currency, invalid deductible or extra data %#', (invalid) => {
    expect(insuranceOfferSchema.safeParse({ ...offer, ...invalid }).success).toBe(false);
  });

  it.each([window.validFrom, '2027-01-01T00:00:00.000Z', '2029-02-29T00:00:00Z', '2029-01-01'])(
    'rejects empty, inverted and invalid UTC windows %#',
    (validTo) => {
      expect(insuranceWindowSchema.safeParse({ ...window, validTo }).success).toBe(false);
    },
  );

  it.each([
    ['one hour', window.validFrom, '2028-02-29T01:00:00Z'],
    ['364 days', window.validFrom, '2029-02-27T00:00:00Z'],
    ['366 days', window.validFrom, '2029-03-01T00:00:00Z'],
    ['shifted', '2028-02-29T01:00:00Z', '2029-02-28T01:00:00Z'],
    ['fractional start', '2028-02-29T00:00:00.0001Z', window.validTo],
    ['fractional end', window.validFrom, '2029-02-28T00:00:00.0001Z'],
  ])('rejects a non-fixture term (%s)', (_, validFrom, validTo) => {
    expect(insuranceWindowSchema.safeParse({ ...window, validFrom, validTo }).success).toBe(false);
  });
});
