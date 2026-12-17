import type { AssetEnv } from '../config/env';
import { z } from 'zod';
import { ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import {
  INSURANCE_FIXTURE_DAYS,
  insuranceComparisonSchema,
  insuranceOfferSchema,
  insuranceWindowSchema,
  type InsuranceComparison,
  type InsuranceWindow,
} from '@rasta/contracts/dist/common/insurance-quotes';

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
export const insuranceQuoteResponseSchema = insuranceComparisonSchema.extend({
  ownershipBinding: ownershipBindingSchema.optional(),
  coverageOverlap: z.literal(true).optional(),
});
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

// Only a common coverage window reaches the fixtures. No asset, owner or policy data.
interface InsuranceProvider {
  quote(window: Readonly<InsuranceWindow>): unknown;
}

const responseSchema = z.strictObject({
  window: insuranceWindowSchema,
  offer: insuranceOfferSchema,
});

function fixture(premiumMinor: bigint, deductibleMinor: bigint): InsuranceProvider {
  return {
    quote: (window) => ({
      window,
      offer: {
        status: 'AVAILABLE',
        currency: 'IRR',
        premiumMinor: premiumMinor.toString(),
        deductibleMinor: deductibleMinor.toString(),
      },
    }),
  };
}

function readOffer(
  provider: InsuranceProvider,
  window: InsuranceWindow,
): InsuranceComparison['offers']['sampleA'] {
  try {
    const { data } = responseSchema.safeParse(provider.quote(window));
    if (
      data &&
      data.window.validFrom === window.validFrom &&
      data.window.validTo === window.validTo
    ) {
      return data.offer;
    }
  } catch {
    // A provider exception can contain confidential material. Never forward it.
  }
  return { status: 'UNAVAILABLE' };
}

export class FixtureInsuranceComparison {
  constructor(
    private readonly sampleA: InsuranceProvider = fixture(12_000_000n, 2_000_000n),
    private readonly sampleB: InsuranceProvider = fixture(14_000_000n, 1_000_000n),
  ) {}

  static forProfile(
    profile: AssetEnv['RASTA_PROVINCE_PROFILE'],
  ): FixtureInsuranceComparison | undefined {
    return profile?.modules.includes('insurance') ? new FixtureInsuranceComparison() : undefined;
  }

  compare(now: Date): InsuranceComparison {
    const start = new Date(now);
    start.setUTCHours(24, 0, 0, 0);
    return this.compareWindow(fixtureWindow(start));
  }

  compareWindow(window: InsuranceWindow): InsuranceComparison {
    return {
      source: 'FIXTURE',
      window,
      offers: {
        sampleA: readOffer(this.sampleA, window),
        sampleB: readOffer(this.sampleB, window),
      },
    };
  }
}
