import type { AssetEnv } from '../config/env';
import { z } from 'zod';
import {
  INSURANCE_FIXTURE_DAYS,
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
    const end = new Date(start);
    end.setUTCDate(end.getUTCDate() + INSURANCE_FIXTURE_DAYS);
    const window = Object.freeze({
      coverage: 'THIRD_PARTY',
      validFrom: start.toISOString(),
      validTo: end.toISOString(),
    });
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
