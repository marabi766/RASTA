import { z } from 'zod';
import { INSURANCE_COVERAGES } from './ownership';

const scopeSchema = z.strictObject({
  organizationId: z.string().min(1),
  assetId: z.string().min(1),
  id: z.string().min(1),
  ownershipGeneration: z.int().nonnegative(),
});
type Scope = Readonly<z.infer<typeof scopeSchema>>;

const evidenceSchema = scopeSchema.extend({
  policyNumber: z.string().min(3).max(64),
  insurerName: z.string().min(2).max(200),
  coverage: z.enum(INSURANCE_COVERAGES),
});

/** Local, read-only lookup. Never send the recorded terms, financials or documents. */
export interface PolicyVerificationAdapter {
  lookup(scope: Scope): unknown;
}

export interface PolicyVerification {
  readonly source: 'FIXTURE';
  readonly result: 'MATCH' | 'MISMATCH' | 'UNAVAILABLE';
  readonly live: 'UNCONFIRMED';
}

function sameScope(a: Scope, b: Scope): boolean {
  return (
    a.organizationId === b.organizationId &&
    a.assetId === b.assetId &&
    a.id === b.id &&
    a.ownershipGeneration === b.ownershipGeneration
  );
}

// Independent synthetic references for prisma/seed.ts. The seed's dates are
// relative to its run time. This comparison makes no assertion about validity.
const samples = [
  {
    organizationId: 'ORG-DEH-0001',
    assetId: 'AST-SEED-0001',
    id: 'INS-SEED-0001',
    policyNumber: 'SEED-POL-0001',
    coverage: 'THIRD_PARTY',
  },
  {
    organizationId: 'ORG-DEH-0001',
    assetId: 'AST-SEED-0002',
    id: 'INS-SEED-0002',
    policyNumber: 'SEED-POL-0002',
    coverage: 'COMPREHENSIVE',
  },
  {
    organizationId: 'ORG-DEH-0002',
    assetId: 'AST-SEED-0004',
    id: 'INS-SEED-0003',
    policyNumber: 'SEED-POL-0003',
    coverage: 'THIRD_PARTY',
  },
].map((row) => Object.freeze({ ...row, insurerName: 'بیمه نمونه', ownershipGeneration: 0 }));

export const fixtureVerification: PolicyVerificationAdapter = {
  lookup: (scope) => samples.find((sample) => sameScope(scope, sample)),
};

type Recorded = Scope & Readonly<{ policyNumber: string; insurerName: string; coverage: string }>;

export function verifyPolicy(
  adapter: PolicyVerificationAdapter,
  row: Recorded,
): PolicyVerification {
  const { organizationId, assetId, id, ownershipGeneration } = row;
  const scope = Object.freeze({ organizationId, assetId, id, ownershipGeneration });
  const unavailable = { source: 'FIXTURE', result: 'UNAVAILABLE', live: 'UNCONFIRMED' } as const;
  try {
    const { data } = evidenceSchema.safeParse(adapter.lookup(scope));
    if (!data || !sameScope(scope, data)) return unavailable;
    const matches =
      data.policyNumber === row.policyNumber &&
      data.insurerName === row.insurerName &&
      data.coverage === row.coverage;
    return { ...unavailable, result: matches ? 'MATCH' : 'MISMATCH' };
  } catch {
    // Neither provider failures nor raw evidence belong in the dossier or logs.
    return unavailable;
  }
}
