import { HttpStatus } from '@nestjs/common';
import { isoDateTime } from '@rasta/contracts';
import { currentActor, getContext, RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import type { ProcurementAccess } from '../access/access';
import { rfqEnabled, type ProcurementEnv } from '../config/env';
import type { PrismaService } from '../prisma/prisma.service';
import { assertFreshMemberships, type OpeningMemberships } from '../rfq/opening-memberships.client';
import { openingId } from '../rfq/opening.dto';
import type { DatabaseClock } from '../shared/clock';
import { approvalPreviewSchema } from './approval-preview';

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
const receipt = z.strictObject({
  purchaseOrderId: z.string().regex(/^PO_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  approvalRequestId: z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  issuedAt: z.string().check(isoDateTime()),
});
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

const issued = z.strictObject({
  status: z.literal('APPROVED'),
  currentStepOrder: z.literal(null),
  steps,
  terms: terms.unwrap(),
  receipt,
});
export const approvalStatusesSchema = z.strictObject({
  items: z.array(z.union([statusSchema, issued])),
});
export type ApprovalStatuses = z.infer<typeof approvalStatusesSchema>;

export type ApprovalStatusDependencies = {
  readonly env: ProcurementEnv;
  readonly access: Pick<ProcurementAccess, 'assertRfqBuyerReader' | 'assertRfqBuyerRole'>;
  readonly prisma: Pick<PrismaService, 'client'>;
  readonly memberships: Pick<OpeningMemberships, 'read'>;
  readonly clock: Pick<DatabaseClock, 'now'>;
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
      CASE WHEN r.status = 'AWARDED' AND a.status = 'CONSUMED' THEN a.id END AS "consumedId",
      CASE WHEN ${canReadTerms}::boolean AND a.id IS NOT NULL AND
        ((r.status = 'EVALUATED' AND a.status <> 'CONSUMED') OR (r.status = 'AWARDED' AND a.status = 'CONSUMED'
          AND a.terms->'rfqVersion' = to_jsonb(r.version - 1)
          AND a.terms->'organizationId' = to_jsonb(r.organization_id)))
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

  const items: ApprovalStatuses['items'] = [];
  let candidate:
    | {
        index: number;
        approvalId: string;
        snapshot: NonNullable<z.infer<typeof terms>>;
        steps: z.infer<typeof steps>;
      }
    | undefined;
  for (const row of rows) {
    const { consumedId, ...fields } = storedRound.parse(row);
    const round = statusSchema.parse(fields);
    if (
      round.terms &&
      (!canReadTerms ||
        round.terms.rfqId !== rfqId ||
        round.terms.supplierOrganizationId === organizationId ||
        organizations.includes(round.terms.supplierOrganizationId))
    )
      throw hidden();

    // Never return awarded prices until the issued order independently matches.
    if (consumedId && round.terms) {
      if (candidate || round.status !== 'APPROVED') throw hidden();
      candidate = {
        index: items.length,
        approvalId: consumedId,
        snapshot: round.terms,
        steps: round.steps,
      };
      items.push({ ...round, terms: null });
    } else {
      items.push(round);
    }
  }

  // Request-only installations have no issuance tables. Only read them for a
  // consumed award with both opening grants. Never infer issuance from approval.
  if (!candidate) return { items };
  const { index, approvalId, snapshot } = candidate;
  const orders = await prisma.client.$queryRaw<unknown[]>`
    SELECT p.id AS "purchaseOrderId", p.approval_request_id AS "approvalRequestId",
      p.issued_at AS "issuedAt", p.quotation_id AS "quotationId",
      p.supplier_organization_id AS "supplierOrganizationId", p.amount_minor::text AS "amountMinor",
      l.quantity, l.unit_price_minor::text AS "unitPriceMinor"
    FROM purchase_order p
    JOIN purchase_order_line l ON l.organization_id = p.organization_id AND l.purchase_order_id = p.id
    JOIN purchase_order_quotation_result outcome ON outcome.organization_id = p.organization_id
      AND outcome.purchase_order_id = p.id AND outcome.quotation_id = p.quotation_id AND outcome.status = 'SELECTED'
    JOIN rfq r ON r.organization_id = p.organization_id AND r.id = p.rfq_id
    JOIN purchase_order_approval_request a ON a.organization_id = p.organization_id
      AND a.rfq_id = p.rfq_id AND a.id = p.approval_request_id AND a.quotation_id = p.quotation_id
    WHERE p.organization_id = ${organizationId} AND p.rfq_id = ${rfqId}
      AND p.status = 'ISSUED' AND p.approval_request_id = ${approvalId} AND a.status = 'CONSUMED'
      AND a.current_step_order IS NULL AND a.terms @> ${JSON.stringify(snapshot)}::jsonb
      AND r.status = 'AWARDED' AND r.updated_at = p.issued_at
      AND r.version = ${snapshot.rfqVersion + 1} AND r.total_quantity = l.quantity
      AND NOT EXISTS (
        SELECT 1 FROM quotation q WHERE q.organization_id = r.organization_id AND q.rfq_id = r.id
          AND q.supplier_organization_id = ANY(${organizations}::text[])
      )`;
  await checkFresh();
  const [po] = storedOrder.parse(orders);
  if (
    po &&
    po.approvalRequestId === approvalId &&
    po.quotationId === snapshot.quotationId &&
    po.supplierOrganizationId === snapshot.supplierOrganizationId &&
    po.quantity === snapshot.quantity &&
    po.unitPriceMinor === snapshot.unitPriceMinor &&
    po.amountMinor === snapshot.amountMinor
  ) {
    items[index] = {
      status: 'APPROVED',
      currentStepOrder: null,
      steps: candidate.steps,
      terms: snapshot,
      receipt: {
        purchaseOrderId: po.purchaseOrderId,
        approvalRequestId: approvalId,
        issuedAt: po.issuedAt.toISOString(),
      },
    };
  }
  return { items };
}

// Strip the internal lookup key before validating the strict public round.
const storedRound = z
  .object({ consumedId: receipt.shape.approvalRequestId.nullish() })
  .passthrough();
const storedOrder = z
  .array(
    receipt.extend({
      issuedAt: z.date(),
      ...approvalPreviewSchema.pick({
        quotationId: true,
        supplierOrganizationId: true,
        quantity: true,
        unitPriceMinor: true,
        amountMinor: true,
      }).shape,
    }),
  )
  .max(1);

const emptyJoin = z.strictObject({
  consumedId: z.null().optional(),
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
