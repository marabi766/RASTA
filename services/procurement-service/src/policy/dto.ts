import { amountMinorSchema, cursorPaginationSchema, organizationIdSchema } from '@rasta/contracts';
import { PLATFORM_ROLES, RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { policyStatuses } from './policy.state-machine';

export const policyId = z.string().regex(/^POP_[0-9A-HJKMNP-TV-Z]{26}$/);

// The planned PolicyPage contract caps limit below the common pagination maximum.
const MAX_POLICY_PAGE_SIZE = 100;
export const pendingQuery = cursorPaginationSchema
  .extend({
    limit: cursorPaginationSchema.shape.limit.pipe(z.int().max(MAX_POLICY_PAGE_SIZE)),
    cursor: cursorPaginationSchema.shape.cursor
      .unwrap()
      .transform((value) => value.split('.'))
      .pipe(z.tuple([policyId, organizationIdSchema]))
      .optional(),
  })
  .strict();
export const listQuery = pendingQuery.extend({ status: z.enum(policyStatuses).optional() });
export type PolicyQuery = z.infer<typeof listQuery>;

const MAX_STEPS = 20;
const MAX_VERSION = 2_147_483_647;
const amount = amountMinorSchema.regex(/^[1-9][0-9]*$/);
const step = z
  .strictObject({
    authorityOrganizationId: organizationIdSchema,
    role: z.enum(PLATFORM_ROLES).exclude(['AUDITOR', 'SYSTEM_ADMIN']),
    label: z.string().trim().min(1).max(200),
    minAmountMinor: amount.optional(),
    maxAmountMinor: amount.optional(),
  })
  .superRefine(({ minAmountMinor: min, maxAmountMinor: max }, ctx) => {
    // A failed string refinement does not stop Zod from running this comparison.
    if (min === undefined || max === undefined) return;
    if (!amount.safeParse(min).success || !amount.safeParse(max).success) return;
    if (BigInt(min) >= BigInt(max))
      ctx.addIssue({ code: 'custom', path: ['maxAmountMinor'], message: 'Empty amount range' });
  });

export const policyDraft = z.strictObject({
  organizationId: organizationIdSchema,
  steps: z.array(step).min(1).max(MAX_STEPS),
});
export const policyCommand = z.strictObject({
  expectedVersion: z.int().positive().max(MAX_VERSION),
});
export const policyRejection = policyCommand.extend({ reason: z.string().trim().min(8).max(500) });

export type PolicyStep = Readonly<z.infer<typeof step> & { stepOrder: number }>;

export function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw RastaError.validation([], 'Invalid purchase order policy input');
  return result.data;
}
