import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { MAX_AMOUNT_MINOR, quotationContentSchema } from '../quotation/dto';
import { IDEMPOTENCY_KEY_MAX_LENGTH, IDEMPOTENCY_KEY_MIN_LENGTH } from '../shared/idempotency';
import type { ResolveApprovalDecisionTarget } from './approval-decision.controller';
import { approvalPreviewSchema } from './approval-preview';
import { approvalDetailSchema } from './approver-inbox';

const { approvalId, terms } = approvalDetailSchema.shape;
const previewStep = approvalPreviewSchema.shape.steps.element;
const stepSchema = previewStep.omit({ label: true }).extend({
  role: previewStep.shape.role.exclude(['SUPPLIER']),
});
const identity = z.string().min(1);
const scopeSchema = z
  .strictObject({
    id: approvalId,
    authorityOrganizationId: stepSchema.shape.authorityOrganizationId,
    actor: z.strictObject({ userId: identity, issuer: identity, subject: identity }).readonly(),
    roles: z.array(stepSchema.shape.role).min(1).readonly(),
    key: z.string().min(IDEMPOTENCY_KEY_MIN_LENGTH).max(IDEMPOTENCY_KEY_MAX_LENGTH),
  })
  .readonly();

type Scope = z.output<typeof scopeSchema>;

function canonicalScope({ roles, ...binding }: Scope): Scope {
  return Object.freeze({ ...binding, roles: Object.freeze([...new Set(roles)].sort()) });
}

const observationSchema = z.strictObject({
  scope: scopeSchema,
  detail: approvalDetailSchema,
  request: z.strictObject({
    id: approvalId,
    organizationId: terms.shape.organizationId,
    rfqId: terms.shape.rfqId,
    terms,
    step: stepSchema,
  }),
});

/** Read the original server-authorized detail under the entire signed scope and key.
 * Include the immutable buyer/RFQ request and its applicable step at the observed
 * ordinal. Return up to two matches to expose ambiguity, even after advancement.
 * Never derive an observation from the current inbox or the decision body. */
export type ReadApprovalDecisionObservations = (
  scope: Parameters<ResolveApprovalDecisionTarget>[0],
) => Promise<readonly z.input<typeof observationSchema>[]>;

export function createResolveApprovalDecisionTarget(
  read: ReadApprovalDecisionObservations,
): ResolveApprovalDecisionTarget {
  return async (scope) => {
    const signed = scopeSchema.safeParse(scope);
    if (!signed.success) return null;

    const expected = canonicalScope(signed.data);
    const rows = await read(expected);
    if (!Array.isArray(rows) || rows.length !== 1) return null;
    const parsed = observationSchema.safeParse(rows[0]);
    if (!parsed.success) return null;

    const { scope: observed, detail, request } = parsed.data;
    const { id, organizationId, rfqId, step } = request;
    const { currentStepOrder, terms } = detail;
    if (
      !isDeepStrictEqual(canonicalScope(observed), expected) ||
      detail.approvalId !== expected.id ||
      id !== detail.approvalId ||
      organizationId !== terms.organizationId ||
      rfqId !== terms.rfqId ||
      !isDeepStrictEqual(terms, request.terms) ||
      step.stepOrder !== currentStepOrder ||
      step.authorityOrganizationId !== expected.authorityOrganizationId ||
      !expected.roles.includes(step.role)
    )
      return null;

    if (!quotationContentSchema.shape.unitPriceMinor.safeParse(terms.unitPriceMinor).success)
      return null;
    const amount = BigInt(terms.unitPriceMinor) * BigInt(terms.quantity);
    if (amount > MAX_AMOUNT_MINOR || amount.toString() !== terms.amountMinor) return null;

    // Live standing, conflicts and current selection are rechecked by ApprovalCommand.
    return { id, organizationId, rfqId, currentStepOrder };
  };
}
