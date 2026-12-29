import { z } from 'zod';
import { isoDateTime } from '@rasta/contracts';
import { INSURANCE_COVERAGES } from './ownership';

const scopeSchema = z.strictObject({
  organizationId: z.string().min(1),
  assetId: z.string().min(1),
  id: z.string().min(1),
  ownershipGeneration: z.int().nonnegative(),
});
type Scope = Readonly<z.infer<typeof scopeSchema>>;

const undatedEvidence = scopeSchema.extend({
  policyNumber: z.string().min(3).max(64),
  insurerName: z.string().min(2).max(200),
  coverage: z.enum(INSURANCE_COVERAGES),
});

// Recorded instants have millisecond precision. Never truncate a finer boundary into a match.
const boundary = z
  .string()
  .check(isoDateTime())
  .refine((value) => !/\.\d{3}0*[1-9]/.test(value));

// Legacy seed references omit the entire period. A partial period cannot fall back to them.
const evidenceSchema = z.union([
  undatedEvidence,
  undatedEvidence.extend({ validFrom: boundary, validTo: boundary }),
]);

/** Local, read-only lookup, synchronous or promised. Never send terms, financials or documents. */
export interface PolicyVerificationAdapter {
  lookup(scope: Scope): unknown;
}

const FIXTURE_VERIFICATION_TIMEOUT_MS = 1_000;
export const POLICY_IDENTITY_FIELDS = ['policyNumber', 'insurerName', 'coverage'] as const;
export const POLICY_COMPARISON_FIELDS = [
  ...POLICY_IDENTITY_FIELDS,
  'validFrom',
  'validTo',
] as const;
export const POLICY_COMPARISON_SCOPES = ['IDENTITY_ONLY', 'IDENTITY_AND_PERIOD'] as const;
type ComparedField = (typeof POLICY_COMPARISON_FIELDS)[number];

type Comparison = {
  readonly scope: (typeof POLICY_COMPARISON_SCOPES)[number];
} & (
  | { readonly result: 'MATCH' }
  | { readonly result: 'MISMATCH'; readonly mismatchedFields: readonly ComparedField[] }
);

export type PolicyVerification = {
  readonly source: 'FIXTURE';
  readonly live: 'UNCONFIRMED';
} & ({ readonly result: 'UNAVAILABLE' } | Comparison);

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

type Recorded = Scope &
  Readonly<{
    policyNumber: string;
    insurerName: string;
    coverage: string;
    validFrom: Date;
    validTo: Date;
  }>;

export async function verifyPolicy(
  adapter: PolicyVerificationAdapter | undefined,
  row: Recorded,
): Promise<PolicyVerification> {
  const fixture = { source: 'FIXTURE', live: 'UNCONFIRMED' } as const;
  const unavailable = { ...fixture, result: 'UNAVAILABLE' } as const;
  // Keep the dossier contract and document-link checks independent of local evidence.
  if (!adapter) return unavailable;
  const { organizationId, assetId, id, ownershipGeneration } = row;
  const scope = Object.freeze({ organizationId, assetId, id, ownershipGeneration });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expiresAt = performance.now() + FIXTURE_VERIFICATION_TIMEOUT_MS;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), FIXTURE_VERIFICATION_TIMEOUT_MS);
    });
    const reply = await Promise.race([adapter.lookup(scope), deadline]);
    // A delayed timer must not turn a late reply into a match.
    if (performance.now() >= expiresAt) return unavailable;
    const { data } = evidenceSchema.safeParse(reply);
    if (!data || !sameScope(scope, data)) return unavailable;
    const mismatchedFields: ComparedField[] = POLICY_IDENTITY_FIELDS.filter(
      (field) => data[field] !== row[field],
    );
    const hasPeriod = 'validFrom' in data;
    if (hasPeriod) {
      const start = row.validFrom.getTime();
      const end = row.validTo.getTime();
      const referenceStart = Date.parse(data.validFrom);
      const referenceEnd = Date.parse(data.validTo);
      if (!(start < end && referenceStart < referenceEnd)) return unavailable;
      if (referenceStart !== start) mismatchedFields.push('validFrom');
      if (referenceEnd !== end) mismatchedFields.push('validTo');
    }
    // Synchronous parsing and comparison can exhaust the deadline before the timer runs.
    if (performance.now() >= expiresAt) return unavailable;
    const compared = {
      ...fixture,
      scope: hasPeriod ? 'IDENTITY_AND_PERIOD' : 'IDENTITY_ONLY',
    } as const;
    return mismatchedFields.length
      ? { ...compared, result: 'MISMATCH', mismatchedFields }
      : { ...compared, result: 'MATCH' };
  } catch {
    // Neither provider failures nor raw evidence belong in the dossier or logs.
    return unavailable;
  } finally {
    clearTimeout(timer);
  }
}
