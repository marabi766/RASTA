import { insurancePolicyCompletionSchema } from '@rasta/contracts/dist/common/insurance-policy-receipt';
import { z } from 'zod';
import { POLICY_COMPARISON_FIELDS } from './policy-verification';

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
    renewalEligible: z.boolean(),
    renewalOpensAt: z.iso.datetime().optional(),
    renewalUnavailableReason: z
      .enum(['NOT_STARTED', 'TOO_EARLY', 'EXPIRED', 'INACTIVE', 'UNSUPPORTED_COVERAGE', 'OVERLAP'])
      .optional(),
    renewalBlockingPolicyIds: z.array(z.string()).min(1).optional(),
  }),
);
