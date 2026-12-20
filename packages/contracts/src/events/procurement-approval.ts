import { z } from 'zod';
import {
  ID_PREFIXES,
  organizationIdSchema,
  prefixedIdSchema,
  ULID_REGEX,
} from '../common/identifiers';
import { isoDateTime } from '../common/iso-datetime';

/**
 * ADR-070 §§ 6, 9. Requests and step decisions share the approvalId and RFQ
 * stream on rasta.procurement.v1. A step decision does not issue an order.
 */
export const PURCHASE_ORDER_APPROVAL_AGGREGATE = 'PurchaseOrderApprovalRequest';
export const PROCUREMENT_APPROVAL_EVENTS = {
  PURCHASE_ORDER_APPROVAL_ACTION: 'PURCHASE_ORDER_APPROVAL_ACTION',
} as const;

// Match the audit writer's isWellFormedCorrelationId, including the web client's UUIDs.
const requestIdentifier = z.union([z.string().regex(ULID_REGEX), z.guid()]);
const approvalTimestamp = z.string().check(isoDateTime({ offset: false }));
const MAX_POLICY_STEPS = 20;

/** Frozen quotation terms, supplier, policy and requester claims stay with procurement. */
const approvalEvidence = {
  organizationId: organizationIdSchema,
  rfqId: prefixedIdSchema(ID_PREFIXES.rfq),
  approvalId: z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  actorId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  requestId: requestIdentifier,
  correlationId: requestIdentifier,
};

/** Keep the request writer's original object schema and request-only type. */
export const purchaseOrderApprovalActionPayloadSchema = z.strictObject({
  action: z.literal('REQUESTED'),
  ...approvalEvidence,
  requestedAt: approvalTimestamp,
});

export type PurchaseOrderApprovalActionPayload = z.infer<
  typeof purchaseOrderApprovalActionPayloadSchema
>;

/** organizationId remains the buyer even when another organization decides the step. */
export const purchaseOrderApprovalDecisionPayloadSchema = z.strictObject({
  action: z.literal('DECIDED'),
  ...approvalEvidence,
  authorityOrganizationId: organizationIdSchema,
  stepOrder: z.int().positive().max(MAX_POLICY_STEPS),
  decision: z.enum(['APPROVED', 'REJECTED']),
  decidedAt: approvalTimestamp,
});

export type PurchaseOrderApprovalDecisionPayload = z.infer<
  typeof purchaseOrderApprovalDecisionPayloadSchema
>;

export const purchaseOrderApprovalEventPayloadSchema = z.discriminatedUnion('action', [
  purchaseOrderApprovalActionPayloadSchema,
  purchaseOrderApprovalDecisionPayloadSchema,
]);

export type PurchaseOrderApprovalEventPayload = z.infer<
  typeof purchaseOrderApprovalEventPayloadSchema
>;

export const PROCUREMENT_APPROVAL_EVENT_SCHEMAS = {
  PURCHASE_ORDER_APPROVAL_ACTION: purchaseOrderApprovalEventPayloadSchema,
} as const satisfies Record<keyof typeof PROCUREMENT_APPROVAL_EVENTS, z.ZodType>;
