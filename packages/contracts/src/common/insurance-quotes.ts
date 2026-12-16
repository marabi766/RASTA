import { z } from 'zod';
import { amountMinorSchema } from './money';

const rial = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .pipe(amountMinorSchema);

export const INSURANCE_FIXTURE_DAYS = 365;

// Date.parse truncates sub-millisecond fractions. Verify exact UTC midnight on the wire.
const utcMidnight = z.iso.datetime().refine((value) => /T00:00(?::00(?:\.0+)?)?Z$/.test(value));

export const insuranceWindowSchema = z
  .strictObject({
    coverage: z.literal('THIRD_PARTY'),
    validFrom: utcMidnight,
    validTo: utcMidnight,
  })
  .refine(({ validFrom, validTo }) => {
    const end = new Date(validFrom);
    return end.setUTCDate(end.getUTCDate() + INSURANCE_FIXTURE_DAYS) === Date.parse(validTo);
  });

export const insuranceOfferSchema = z.strictObject({
  status: z.literal('AVAILABLE'),
  currency: z.literal('IRR'),
  premiumMinor: rial.refine((amount) => amount !== '0'),
  deductibleMinor: rial,
});

const result = z.discriminatedUnion('status', [
  insuranceOfferSchema,
  z.strictObject({ status: z.literal('UNAVAILABLE') }),
]);

export const insuranceComparisonSchema = z.strictObject({
  source: z.literal('FIXTURE'),
  window: insuranceWindowSchema,
  offers: z.strictObject({ sampleA: result, sampleB: result }),
});

export type InsuranceWindow = z.infer<typeof insuranceWindowSchema>;
export type InsuranceComparison = z.infer<typeof insuranceComparisonSchema>;
