import { z } from 'zod';
import {
  ID_PREFIXES,
  organizationIdSchema,
  prefixedIdSchema,
  ULID_REGEX,
} from '../common/identifiers';
import { isoDateTime } from '../common/iso-datetime';

/**
 * ADR-070 § 9. On rasta.procurement.v1 the request is identified by approvalId
 * and sequenced with its RFQ. No order has been placed or approved at this point.
 */
export const PURCHASE_ORDER_APPROVAL_AGGREGATE = 'PurchaseOrderApprovalRequest';
export const PROCUREMENT_APPROVAL_EVENTS = {
  PURCHASE_ORDER_APPROVAL_ACTION: 'PURCHASE_ORDER_APPROVAL_ACTION',
} as const;

// Match the audit writer's isWellFormedCorrelationId, including the web client's UUIDs.
const requestIdentifier = z.union([z.string().regex(ULID_REGEX), z.guid()]);

/** Frozen quotation terms, supplier, policy and requester claims stay with procurement. */
export const purchaseOrderApprovalActionPayloadSchema = z.strictObject({
  action: z.literal('REQUESTED'),
  organizationId: organizationIdSchema,
  rfqId: prefixedIdSchema(ID_PREFIXES.rfq),
  approvalId: z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  actorId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  requestedAt: z.string().check(isoDateTime({ offset: false })),
  requestId: requestIdentifier,
  correlationId: requestIdentifier,
});

export type PurchaseOrderApprovalActionPayload = z.infer<
  typeof purchaseOrderApprovalActionPayloadSchema
>;

export const PROCUREMENT_APPROVAL_EVENT_SCHEMAS = {
  PURCHASE_ORDER_APPROVAL_ACTION: purchaseOrderApprovalActionPayloadSchema,
} as const satisfies Record<keyof typeof PROCUREMENT_APPROVAL_EVENTS, z.ZodType>;
