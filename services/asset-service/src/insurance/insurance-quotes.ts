import type { AssetEnv } from '../config/env';
import { RastaError } from '@rasta/nest-common';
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

export function fixtureSaleWindow(now: Date): InsuranceWindow {
  const start = new Date(now);
  start.setUTCHours(24, 0, 0, 0);
  return fixtureWindow(start);
}

const FIXTURE_QUOTE_TIMEOUT_MS = 1_000;

// Only a common coverage window reaches the fixtures. No asset, owner or policy data.
interface InsuranceProvider {
  quote(window: Readonly<InsuranceWindow>): unknown;
}

const responseSchema = z.strictObject({
  window: insuranceWindowSchema,
  offer: insuranceOfferSchema,
});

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

async function readOffer(
  provider: InsuranceProvider,
  window: InsuranceWindow,
  timeoutMs: number,
): Promise<InsuranceComparison['offers']['sampleA']> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expiresAt = performance.now() + timeoutMs;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    const reply = await Promise.race([provider.quote(window), deadline]);
    // Timer dispatch can lag behind a provider's promise on a busy event loop.
    if (performance.now() >= expiresAt) return { status: 'UNAVAILABLE' };
    const { data } = responseSchema.safeParse(reply);
    if (
      data &&
      data.window.validFrom === window.validFrom &&
      data.window.validTo === window.validTo
    ) {
      return data.offer;
    }
  } catch {
    // A provider exception can contain confidential material. Never forward it.
  } finally {
    clearTimeout(timer);
  }
  return { status: 'UNAVAILABLE' };
}

export class FixtureInsuranceComparison {
  constructor(
    private readonly sampleA: InsuranceProvider = fixture(fixtureOffers.sampleA),
    private readonly sampleB: InsuranceProvider = fixture(fixtureOffers.sampleB),
    private readonly timeoutMs: number = FIXTURE_QUOTE_TIMEOUT_MS,
  ) {
    if (!z.int32().positive().safeParse(timeoutMs).success) {
      throw RastaError.validation([], 'Invalid quote timeout');
    }
  }

  static forProfile(
    profile: AssetEnv['RASTA_PROVINCE_PROFILE'],
  ): FixtureInsuranceComparison | undefined {
    return profile?.modules.includes('insurance') ? new FixtureInsuranceComparison() : undefined;
  }

  compare(now: Date): Promise<InsuranceComparison> {
    return this.compareWindow(fixtureSaleWindow(now));
  }

  async compareWindow(requested: InsuranceWindow): Promise<InsuranceComparison> {
    const { coverage, validFrom, validTo } = requested;
    const window = Object.freeze({ coverage, validFrom, validTo });
    const [sampleA, sampleB] = await Promise.all([
      readOffer(this.sampleA, window, this.timeoutMs),
      readOffer(this.sampleB, window, this.timeoutMs),
    ]);
    return { source: 'FIXTURE', window, offers: { sampleA, sampleB } };
  }
}
