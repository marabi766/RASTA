import { insurancePolicyCompletionSchema } from '@rasta/contracts/dist/common/insurance-policy-receipt';
import { z } from 'zod';
import { policyIssuanceSchema } from './issuance-evidence';
import { POLICY_COMPARISON_FIELDS } from './policy-verification';

export const policyListQuerySchema = z
  .strictObject({
    checkId: z.uuid().optional(),
    documentCheck: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .optional(),
  })
  .refine(
    ({ checkId, documentCheck }) => (checkId === undefined) === (documentCheck === undefined),
  );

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

const verification = z.union([
  fixture.extend({ result: z.enum(['MATCH', 'UNAVAILABLE']) }),
  fixture.extend({
    result: z.literal('MISMATCH'),
    mismatchedFields: z
      .array(z.enum(POLICY_COMPARISON_FIELDS))
      .min(1)
      .max(POLICY_COMPARISON_FIELDS.length)
      .refine((fields) => new Set(fields).size === fields.length)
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
