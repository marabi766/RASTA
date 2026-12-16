import { z } from 'zod';
import { amountMinorSchema } from './money';

const rial = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .pipe(amountMinorSchema);

export const insuranceWindowSchema = z
  .strictObject({
    coverage: z.literal('THIRD_PARTY'),
    validFrom: z.iso.datetime(),
    validTo: z.iso.datetime(),
  })
  .refine(({ validFrom, validTo }) => Date.parse(validFrom) < Date.parse(validTo));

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
