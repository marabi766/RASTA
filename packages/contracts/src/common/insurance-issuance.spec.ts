import {
  insuranceIssuanceSignalSchema,
  insuranceIssuedEvidenceSchema,
  insuranceIssuanceEvidenceSchema,
  type InsuranceIssuanceEvidence,
} from './insurance-issuance';

const key = { organizationId: 'ORG-ALPHA', issuanceId: 'issue-17' };
const signal = { ...key, status: 'ISSUED' } as const;
const issued = {
  ...signal,
  kind: 'NEW_SALE',
  issuedAt: '2026-03-31T23:59:59.999Z',
  beneficiaryUserId: 'USR-BUYER',
  verified: true,
  simulated: false,
  revokedAt: null,
} as const satisfies InsuranceIssuanceEvidence;
const revoked = {
  ...issued,
  status: 'REVOKED',
  revokedAt: '2026-04-01T00:00:00Z',
} as const satisfies InsuranceIssuanceEvidence;

describe('insurance owner projection and routing signal', () => {
  it.each(['NEW_SALE', 'RENEWAL'])(
    'supports both lifecycle states for %s but only an active issuance in previews',
    (kind) => {
      for (const entry of [issued, revoked]) {
        const row = { ...entry, kind };
        expect(insuranceIssuanceEvidenceSchema.parse(row)).toStrictEqual(row);
        expect(insuranceIssuedEvidenceSchema.safeParse(row).success).toBe(
          entry.status === 'ISSUED',
        );
        const route = { ...key, status: entry.status };
        expect(insuranceIssuanceSignalSchema.parse(route)).toStrictEqual(route);
        expect(insuranceIssuanceSignalSchema.safeParse(row).success).toBe(false);
        expect(insuranceIssuanceEvidenceSchema.safeParse(route).success).toBe(false);
      }
    },
  );

  it.each([
    { status: 'SIMULATED', reference: 'SIM-EXAMPLE' },
    { status: 'UNVERIFIED' },
    { status: 'RECORDED' },
    { ...issued, verified: false },
    { ...issued, simulated: true },
    { ...issued, kind: 'CLAIM' },
    { ...issued, revokedAt: revoked.revokedAt },
    { ...revoked, revokedAt: null },
    { ...issued, beneficiaryUserId: null },
    { ...issued, issuedAt: '2026-03-31T23:59:59.0001Z' },
    { ...revoked, revokedAt: '2026-04-01T00:00:00.0001Z' },
    { ...issued, issuedAt: '2026-03-31T23:59:59+01:00' },
    { ...issued, issuedAt: '2026-02-29T23:59:59Z' },
    { ...issued, source: 'FIXTURE' },
    { ...issued, policyNumber: 'unnecessary' },
    { ...issued, amountMinor: '250' },
    { ...issued, points: 10 },
  ])('refuses incomplete, contradictory or enriched evidence %#', (raw) => {
    expect(insuranceIssuanceEvidenceSchema.safeParse(raw).success).toBe(false);
    expect(insuranceIssuedEvidenceSchema.safeParse(raw).success).toBe(false);
  });

  it.each([
    { issuanceId: '' },
    { issuanceId: '../lookup' },
    { issuanceId: 'one/two' },
    { issuanceId: 'i'.repeat(129) },
    { organizationId: null },
    { organizationId: 'wrong office' },
  ])('requires the same unambiguous owner key in both directions %#', (bad) => {
    expect(insuranceIssuanceSignalSchema.safeParse({ ...signal, ...bad }).success).toBe(false);
    expect(insuranceIssuanceEvidenceSchema.safeParse({ ...issued, ...bad }).success).toBe(false);
  });

  it.each([
    { beneficiaryUserId: issued.beneficiaryUserId },
    { points: 10 },
    { verified: true },
    { simulated: false },
    { status: 'RECORDED' },
    { issuedAt: issued.issuedAt },
  ])('cannot smuggle evidence in the route %#', (extra) => {
    expect(insuranceIssuanceSignalSchema.safeParse({ ...signal, ...extra }).success).toBe(false);
  });
});
