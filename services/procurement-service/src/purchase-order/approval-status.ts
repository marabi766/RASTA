import { HttpStatus } from '@nestjs/common';
import { currentActor, getContext, RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { rfqEnabled } from '../config/env';
import { assertFreshMemberships } from '../rfq/opening-memberships.client';
import { openingId } from '../rfq/opening.dto';
import { approvalPreviewSchema } from './approval-preview';
import type { requestBuyerApproval } from './selection-command';

// Policy thresholds can leave gaps in the original ordinals (ADR-070 §6).
const MAX_STEPS = 20;
const stepOrder = z.int().positive().max(MAX_STEPS);
const terms = approvalPreviewSchema
  .omit({ steps: true })
  .refine(
    ({ unitPriceMinor, quantity, amountMinor }) =>
      /^[1-9]\d*$/.test(unitPriceMinor) &&
      (BigInt(unitPriceMinor) * BigInt(quantity)).toString() === amountMinor,
  )
  .nullable();
const steps = z
  .array(approvalPreviewSchema.shape.steps.element.extend({ stepOrder }))
  .min(1)
  .max(MAX_STEPS)
  .refine((chain) => chain.every((step, i) => step.stepOrder > (chain[i - 1]?.stepOrder ?? 0)));
const statusSchema = z.union([
  z
    .strictObject({ status: z.literal('PENDING'), currentStepOrder: stepOrder, steps, terms })
    .refine(({ currentStepOrder, steps: chain }) =>
      chain.some((item) => item.stepOrder === currentStepOrder),
    ),
  z.strictObject({
    status: z.enum(['APPROVED', 'REJECTED']),
    currentStepOrder: z.literal(null),
    steps,
    terms,
  }),
]);

export const approvalStatusesSchema = z.strictObject({ items: z.array(statusSchema) });
export type ApprovalStatuses = z.infer<typeof approvalStatusesSchema>;

export type ApprovalStatusDependencies = Pick<
  Parameters<typeof requestBuyerApproval>[0],
  'env' | 'access' | 'memberships' | 'clock' | 'prisma'
> & {
  /** Persist independently under the caller's tenant, even for an unknown RFQ. */
  auditStatusRefusal(event: {
    readonly organizationId?: string;
    readonly userId: string;
    readonly requestId: string;
    readonly correlationId: string;
    readonly rfqId: string;
    readonly code: RastaError['code'];
  }): Promise<void>;
};

function hidden(): RastaError {
  return RastaError.notFound('PurchaseOrderApproval');
}

async function readStatuses(
  { env, access, memberships, clock, prisma }: ApprovalStatusDependencies,
  rfqId: string,
  userId: string,
): Promise<ApprovalStatuses> {
  const { organizationId } = access.assertRfqBuyerReader();
  if (getContext().roles.includes('UNION_ADMIN')) throw hidden();
  const live = await memberships.read(userId).catch(() => {
    throw RastaError.upstreamUnavailable('identity-service');
  });
  const checkFresh = async (): Promise<void> =>
    assertFreshMemberships(live.asOf, await clock.now(prisma.client), env);
  await checkFresh();
  const roles = live.memberships.find((m) => m.organizationId === organizationId)?.roles ?? [];
  access.assertRfqBuyerRole({ organizationId, roles }, 'read');
  if (roles.includes('UNION_ADMIN')) throw hidden();
  // Reading progress alone does not grant access to opened quotation prices.
  const canReadTerms = [getContext().roles, roles].every((grants) =>
    env.PROCUREMENT_RFQ_OPEN_ROLES.some((role) => grants.includes(role)),
  );
  const organizations = [
    ...new Set([...getContext().organizationIds, ...live.memberships.map((m) => m.organizationId)]),
  ];

  // The RFQ anchors an empty list. Missing, foreign and conflicted RFQs yield no row.
  // Read the conflict and request in one snapshot, including withdrawn quotations.
  const rows = await prisma.client.$queryRaw<unknown[]>`
    SELECT CASE WHEN a.status = 'CONSUMED' THEN 'APPROVED' ELSE a.status END AS status, a.current_step_order AS "currentStepOrder",
      CASE WHEN ${canReadTerms}::boolean AND a.id IS NOT NULL AND r.status = 'EVALUATED'
        AND a.terms->'quantity' = to_jsonb(r.total_quantity)
      THEN jsonb_build_object(
        'rfqId', a.terms->'rfqId', 'rfqVersion', a.terms->'rfqVersion',
        'quotationId', a.terms->'quotationId', 'revision', a.terms->'revision',
        'supplierOrganizationId', a.terms->'supplierOrganizationId',
        'quantity', a.terms->'quantity', 'unitPriceMinor', a.terms->'unitPriceMinor',
        'amountMinor', a.terms->'amountMinor')
      END AS terms,
      (SELECT jsonb_agg(jsonb_build_object(
        'stepOrder', step->'stepOrder', 'authorityOrganizationId', step->'authorityOrganizationId',
        'role', step->'role', 'label', step->'label') ORDER BY s.ordinal)
       FROM jsonb_array_elements(a.steps) WITH ORDINALITY AS s(step, ordinal)) AS steps
    FROM rfq r
    LEFT JOIN purchase_order_approval_request a ON a.organization_id = r.organization_id AND a.rfq_id = r.id
    WHERE r.organization_id = ${organizationId} AND r.id = ${rfqId}
      AND NOT EXISTS (
        SELECT 1 FROM quotation q WHERE q.organization_id = r.organization_id AND q.rfq_id = r.id
          AND q.supplier_organization_id = ANY(${organizations}::text[])
      )
    ORDER BY a.requested_at DESC, a.id DESC`;
  await checkFresh();
  if (!rows.length) throw hidden();
  if (rows.length === 1 && emptyJoin.safeParse(rows[0]).success) return { items: [] };

  const result = approvalStatusesSchema.safeParse({ items: rows });
  if (!result.success) throw RastaError.internal('Invalid purchase order approval status');
  for (const item of result.data.items) {
    if (item.terms === null) continue;
    if (
      !canReadTerms ||
      item.terms.rfqId !== rfqId ||
      item.terms.supplierOrganizationId === organizationId ||
      organizations.includes(item.terms.supplierOrganizationId)
    )
      throw hidden();
  }
  return result.data;
}

const emptyJoin = z.strictObject({
  status: z.null(),
  currentStepOrder: z.null(),
  steps: z.null(),
  terms: z.null(),
});

export async function listBuyerApprovals(
  deps: ApprovalStatusDependencies,
  rfqId: string,
): Promise<ApprovalStatuses> {
  if (!rfqEnabled(deps.env.RASTA_PROVINCE_PROFILE)) throw RastaError.forbidden('RFQ is disabled');
  if (!openingId.safeParse(rfqId).success) throw RastaError.validation([]);
  const { userId } = currentActor({ requirePlatformUserId: true });
  const { organizationId, requestId, correlationId } = getContext();
  try {
    return await readStatuses(deps, rfqId, userId);
  } catch (error) {
    const failure =
      error instanceof RastaError
        ? error
        : RastaError.internal('Could not read purchase order approvals');
    try {
      await deps.auditStatusRefusal({
        organizationId,
        userId,
        requestId,
        correlationId,
        rfqId,
        code: failure.code,
      });
    } catch {
      throw RastaError.internal('Could not audit purchase order approval read');
    }
    throw failure.status === HttpStatus.FORBIDDEN ? hidden() : failure;
  }
}
