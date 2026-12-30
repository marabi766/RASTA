import type { AssetEnv } from '../config/env';
import { z } from 'zod';
import { ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import {
  INSURANCE_FIXTURE_DAYS,
  insuranceComparisonSchema,
  insuranceOfferSchema,
  insuranceWindowSchema,
  type InsuranceComparison,
  type InsuranceWindow,
} from '@rasta/contracts/dist/common/insurance-quotes';
import {
  COMPARISON_ONLY,
  SIMULATION,
  InsuranceQuoteComparison,
  type InsuranceProvider,
  type LocalInsuranceQuoteAdapters,
  type LocalQuoteAdapter,
} from './insurance-quote-comparison';

export const INSURANCE_QUOTE_ROLES = [
  'ORGANIZATION_ADMIN',
  'FLEET_MANAGER',
  'UNION_ADMIN',
] as const;

export const insuranceQuoteQuerySchema = z
  .strictObject({
    renewalPolicyId: seedIdSchema(ID_PREFIXES.insurancePolicy).optional(),
    bindOwnership: z.literal('true').optional(),
    includeOverlap: z.literal('true').optional(),
  })
  .refine(({ renewalPolicyId, includeOverlap, bindOwnership }) =>
    renewalPolicyId ? !includeOverlap : !bindOwnership,
  );
export type InsuranceQuoteQuery = z.infer<typeof insuranceQuoteQuerySchema>;

export const ownershipBindingSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const newSaleSelectionSchema = z.strictObject({
  kind: z.literal('REVIEWED'),
  sample: z.enum(['sampleA', 'sampleB']),
  window: insuranceWindowSchema,
  offer: insuranceOfferSchema,
  coverageOverlap: z.literal(true).optional(),
  adapterBinding: ownershipBindingSchema.optional(),
});
export type NewSaleSelection = z.infer<typeof newSaleSelectionSchema>;

const capability = z.enum([COMPARISON_ONLY, SIMULATION]);
const saleCapabilitiesSchema = z.strictObject({ sampleA: capability, sampleB: capability });
const saleBinding = z.union([ownershipBindingSchema, z.literal(COMPARISON_ONLY)]);
const saleBindingsSchema = z
  .strictObject({ sampleA: saleBinding, sampleB: saleBinding })
  .refine(({ sampleA, sampleB }) => sampleA === COMPARISON_ONLY || sampleA !== sampleB);

function matchesCapabilities(
  bindings: z.infer<typeof saleBindingsSchema>,
  capabilities?: z.infer<typeof saleCapabilitiesSchema>,
): boolean {
  return (['sampleA', 'sampleB'] as const).every(
    (sample) =>
      (bindings[sample] === COMPARISON_ONLY) === (capabilities?.[sample] === COMPARISON_ONLY),
  );
}

export function readSaleBindings(
  value: unknown,
  capabilities: z.infer<typeof saleCapabilitiesSchema> | undefined,
): z.infer<typeof saleBindingsSchema> | undefined {
  const bindings = saleBindingsSchema.safeParse(value).data;
  return bindings && matchesCapabilities(bindings, capabilities) ? bindings : undefined;
}

export const insuranceQuoteResponseSchema = insuranceComparisonSchema
  .extend({
    ownershipBinding: ownershipBindingSchema.optional(),
    saleBindings: saleBindingsSchema.optional(),
    saleCapabilities: saleCapabilitiesSchema.optional(),
    coverageOverlap: newSaleSelectionSchema.shape.coverageOverlap,
  })
  .refine(
    ({ saleBindings, saleCapabilities }) =>
      !saleBindings || matchesCapabilities(saleBindings, saleCapabilities),
  );
export type InsuranceQuoteResponse = z.infer<typeof insuranceQuoteResponseSchema>;

// Fixtures accept only UTC midnight. Never round back into existing coverage.
export function fixtureWindow(from: Date): InsuranceWindow {
  const start = new Date(from);
  if (start.setUTCHours(0, 0, 0, 0) < from.getTime()) start.setUTCDate(start.getUTCDate() + 1);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + INSURANCE_FIXTURE_DAYS);
  return Object.freeze({
    coverage: 'THIRD_PARTY',
    validFrom: start.toISOString(),
    validTo: end.toISOString(),
  });
}

export function fixtureSaleWindow(now: Date): InsuranceWindow {
  const start = new Date(now);
  start.setUTCHours(24, 0, 0, 0);
  return fixtureWindow(start);
}

const FIXTURE_QUOTE_TIMEOUT_MS = 1_000;

function fixtureOffer(
  premiumMinor: bigint,
  deductibleMinor: bigint,
): z.infer<typeof insuranceOfferSchema> {
  return Object.freeze({
    status: 'AVAILABLE',
    currency: 'IRR',
    premiumMinor: premiumMinor.toString(),
    deductibleMinor: deductibleMinor.toString(),
  });
}

export const fixtureOffers = Object.freeze({
  sampleA: fixtureOffer(12_000_000n, 2_000_000n),
  sampleB: fixtureOffer(14_000_000n, 1_000_000n),
});

function fixture(offer: z.infer<typeof insuranceOfferSchema>): InsuranceProvider {
  return { quote: (window) => ({ window, offer }) };
}

const fixedSampleA = fixture(fixtureOffers.sampleA);
const fixedSampleB = fixture(fixtureOffers.sampleB);

export class FixtureInsuranceComparison extends InsuranceQuoteComparison {
  readonly fixedOffers: Partial<typeof fixtureOffers>;

  constructor(
    sampleA: LocalQuoteAdapter = fixedSampleA,
    sampleB: LocalQuoteAdapter = fixedSampleB,
    timeoutMs: number = FIXTURE_QUOTE_TIMEOUT_MS,
  ) {
    super('FIXTURE', { sampleA, sampleB }, timeoutMs);
    this.fixedOffers = Object.freeze({
      ...(sampleA === fixedSampleA && { sampleA: fixtureOffers.sampleA }),
      ...(sampleB === fixedSampleB && { sampleB: fixtureOffers.sampleB }),
    });
  }

  static forProfile(
    profile: AssetEnv['RASTA_PROVINCE_PROFILE'],
    adapters?: LocalInsuranceQuoteAdapters,
  ): FixtureInsuranceComparison | undefined {
    if (!profile?.modules.includes('insurance')) return undefined;
    if (adapters === undefined) return new FixtureInsuranceComparison();
    // Validate both slots before constructor defaults can fill an incomplete binding.
    const sampleA = adapters?.sampleA;
    const sampleB = adapters?.sampleB;
    if (!sampleA || !sampleB) {
      throw RastaError.validation([], 'Invalid local quote adapter');
    }
    return new FixtureInsuranceComparison(sampleA, sampleB, adapters.timeoutMs);
  }

  compare(now: Date): Promise<InsuranceComparison> {
    return this.compareWindow(fixtureSaleWindow(now));
  }
}
