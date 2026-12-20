import { z } from 'zod';
import { organizationIdSchema, userIdSchema } from './identifiers';
import { isoDateTime } from './iso-datetime';

// ADR-046, ADR-061. Lookup signals are deliberately smaller than owner
// records. No beneficiary, price, award, payment or policy data may be sent.
const key = z.strictObject({
  organizationId: organizationIdSchema,
  issuanceId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
});
export const insuranceIssuanceSignalSchema = key.extend({
  status: z.enum(['ISSUED', 'REVOKED']),
});

// A string finer than milliseconds would be truncated by Date.parse in the
// consumer when comparing the actual order of issuance and revocation.
const timestamp = z
  .string()
  .check(isoDateTime())
  .regex(/^[^.]+(?:\.\d{1,3})?Z$/);
export const insuranceIssuanceScopeSchema = key.extend({ beneficiaryUserId: userIdSchema });
const confirmed = insuranceIssuanceScopeSchema.extend({
  kind: z.enum(['NEW_SALE', 'RENEWAL']),
  issuedAt: timestamp,
  verified: z.literal(true),
  simulated: z.literal(false),
});

// This is a response shape only. It never authenticates the issuer or proves
// eligibility. Consumers must read the owner over an authenticated channel
// and check tenant, record, beneficiary, chronology and cutoff themselves.
export const insuranceIssuedEvidenceSchema = confirmed.extend({
  status: z.literal('ISSUED'),
  revokedAt: z.null(),
});
export const insuranceIssuanceEvidenceSchema = z.discriminatedUnion('status', [
  confirmed.extend({ status: z.literal('REVOKED'), revokedAt: timestamp }),
  insuranceIssuedEvidenceSchema,
]);
export type InsuranceIssuanceSignal = z.infer<typeof insuranceIssuanceSignalSchema>;
export type InsuranceIssuanceEvidence = z.infer<typeof insuranceIssuanceEvidenceSchema>;
