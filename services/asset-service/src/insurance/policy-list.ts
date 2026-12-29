import { insurancePolicyCompletionSchema } from '@rasta/contracts/dist/common/insurance-policy-receipt';
import { z } from 'zod';
import { policyIssuanceSchema } from './issuance-evidence';
import {
  POLICY_COMPARISON_FIELDS,
  POLICY_COMPARISON_SCOPES,
  POLICY_IDENTITY_FIELDS,
} from './policy-verification';

const MAX_VERIFICATION_SELECTIONS = 50;
const CHECK_LENGTH = 43;
const checkDigest = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const verificationChecks = z
  .string()
  .max(MAX_VERIFICATION_SELECTIONS * (CHECK_LENGTH + 1) - 1)
  .refine((value) => {
    const checks = value.split('.');
    return (
      checks.length <= MAX_VERIFICATION_SELECTIONS &&
      distinctFields(checks) &&
      checks.every((check) => checkDigest.safeParse(check).success)
    );
  });

export const policyListQuerySchema = z
  .strictObject({
    checkId: z.uuid().optional(),
    documentCheck: checkDigest.optional(),
    verificationChecks: verificationChecks.optional(),
  })
  .refine(({ checkId, documentCheck, verificationChecks }) =>
    checkId === undefined
      ? documentCheck === undefined && verificationChecks === undefined
      : (documentCheck === undefined) !== (verificationChecks === undefined),
  );
export type PolicyListQuery = z.infer<typeof policyListQuerySchema>;

const documentLink = z.strictObject({
  checkId: z.uuid(),
  policyId: z.string().min(1),
  result: z.enum(['LINKED', 'ABSENT', 'DIFFERENT']),
});
export type DocumentLink = z.infer<typeof documentLink>;

const fixture = z.strictObject({
  source: z.literal('FIXTURE'),
  live: z.literal('UNCONFIRMED'),
});

function distinctFields(fields: string[]): boolean {
  return new Set(fields).size === fields.length;
}

// Older responses omit scope. Only a dated comparison can explicitly claim a period.
const verification = z.union([
  fixture.extend({ result: z.literal('UNAVAILABLE') }),
  fixture.extend({
    result: z.literal('MATCH'),
    scope: z.enum(POLICY_COMPARISON_SCOPES).optional(),
  }),
  fixture.extend({
    result: z.literal('MISMATCH'),
    scope: z.literal('IDENTITY_ONLY'),
    mismatchedFields: z
      .array(z.enum(POLICY_IDENTITY_FIELDS))
      .min(1)
      .max(POLICY_IDENTITY_FIELDS.length)
      .refine(distinctFields)
      .meta({ uniqueItems: true }),
  }),
  fixture.extend({
    result: z.literal('MISMATCH'),
    scope: z.literal('IDENTITY_AND_PERIOD').optional(),
    mismatchedFields: z
      .array(z.enum(POLICY_COMPARISON_FIELDS))
      .min(1)
      .max(POLICY_COMPARISON_FIELDS.length)
      .refine(distinctFields)
      .meta({ uniqueItems: true }),
  }),
]);

export const insurancePolicyListSchema = z.array(
  insurancePolicyCompletionSchema.extend({
    status: z.enum(['ACTIVE', 'EXPIRED', 'CANCELLED']),
    verification: verification.optional(),
    issuance: policyIssuanceSchema.optional(),
    documentLink: documentLink.optional(),
    renewalEligible: z.boolean(),
    renewalOpensAt: z.iso.datetime().optional(),
    renewalUnavailableReason: z
      .enum(['NOT_STARTED', 'TOO_EARLY', 'EXPIRED', 'INACTIVE', 'UNSUPPORTED_COVERAGE', 'OVERLAP'])
      .optional(),
    renewalBlockingPolicyIds: z.array(z.string()).min(1).optional(),
  }),
);
