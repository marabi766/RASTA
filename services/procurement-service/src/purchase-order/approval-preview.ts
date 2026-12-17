import { amountMinorSchema, quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { z } from 'zod';
import { policyDraft } from '../policy/dto';
import { rfqViewSchema } from '../rfq/dto';
import { qualificationResultSchema } from '../rfq/qualification.dto';
import type { ApprovalRequestPreview } from './approval-request';
import { selectionSchema } from './selection';

export type PreviewSelection = z.infer<typeof selectionSchema>;

const { authorityOrganizationId, role, label } = policyDraft.shape.steps.element.shape;
const requiredStep = z.strictObject({
  stepOrder: z.int().positive(),
  authorityOrganizationId,
  role,
  label,
});

export const approvalPreviewSchema = z.strictObject({
  rfqId: quotationSubmittedPayloadSchema.shape.rfqId,
  rfqVersion: selectionSchema.shape.expectedVersion,
  quotationId: selectionSchema.shape.quotationId,
  revision: qualificationResultSchema.shape.revision,
  supplierOrganizationId: quotationSubmittedPayloadSchema.shape.supplierOrganizationId,
  quantity: rfqViewSchema.shape.totalQuantity,
  unitPriceMinor: amountMinorSchema,
  amountMinor: amountMinorSchema,
  steps: z.array(requiredStep).min(1),
});

type PreviewFields = z.infer<typeof approvalPreviewSchema>;
export type ApprovalPreview = Readonly<
  Omit<PreviewFields, 'steps'> & {
    steps: readonly Readonly<PreviewFields['steps'][number]>[];
  }
>;

/** Only the reviewed bid and required authorities leave the transaction. Policy
 * thresholds, selection rationale and evidence stay internal (ADR-070 §6). */
export function approvalPreview({ terms, steps }: ApprovalRequestPreview): ApprovalPreview {
  const {
    rfqId,
    rfqVersion,
    quotationId,
    revision,
    supplierOrganizationId,
    quantity,
    unitPriceMinor,
    amountMinor,
  } = terms;
  return Object.freeze({
    rfqId,
    rfqVersion,
    quotationId,
    revision,
    supplierOrganizationId,
    quantity,
    unitPriceMinor,
    amountMinor,
    steps: Object.freeze(
      steps.map(({ stepOrder, authorityOrganizationId, role, label }) =>
        Object.freeze({ stepOrder, authorityOrganizationId, role, label }),
      ),
    ),
  });
}
