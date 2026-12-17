import { z } from 'zod';
import { ID_PREFIXES, organizationIdSchema, prefixedIdSchema } from './identifiers';
import { plainText } from './text';

export const RETURN_WRITE = {
  request: 'POST /v1/orders/:id/returns',
  decision: 'POST /v1/returns/:id/decisions',
  cancel: 'POST /v1/returns/:id/cancellation',
} as const;

const line = z.strictObject({
  orderLineId: z.string().trim().min(1).max(64),
  quantity: z.number().int().positive().max(1_000_000),
});
const reason = plainText().min(10).max(1000);
const cancellable = z.enum(['REQUESTED', 'AUTHORIZED']);
const request = z.strictObject({ reason, lines: z.array(line).min(1).max(50) });
const decision = z.strictObject({ decision: z.enum(['AUTHORIZE', 'REJECT']) });
const cancel = z.strictObject({ expectedStatus: cancellable });
const target = z.strictObject({ id: z.string(), body: z.unknown() });

// Project just the receipt fields from the full return view. Read-only shipment details
// and timestamps are never used as evidence of a write.
const result = z.object({
  id: prefixedIdSchema(ID_PREFIXES.returnRequest),
  orderId: prefixedIdSchema(ID_PREFIXES.order),
  buyerOrganizationId: organizationIdSchema,
  supplierOrganizationId: organizationIdSchema,
  status: z.enum(['REQUESTED', 'AUTHORIZED', 'REJECTED', 'CANCELLED']),
  cancelledFrom: cancellable.nullable(),
  reason,
  lines: z
    .array(line.extend({ productId: z.string().min(1) }))
    .min(1)
    .max(50),
});
export const returnReceiptSchema = result.extend({
  receiptProof: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

/** Canonical wire representation shared by the issuer and the gateway. */
export function returnReceiptMessage(
  endpoint: string,
  organizationId: string,
  key: string,
  submission: unknown,
  httpStatus: number,
  response: unknown,
): string | undefined {
  const input = target.safeParse(submission);
  const output = result.safeParse(response);
  if (!input.success || !output.success || !key) return undefined;
  const { id, body } = input.data;
  const view = output.data;
  const quantities = new Map(view.lines.map((item) => [item.orderLineId, item.quantity]));
  if (
    view.buyerOrganizationId === view.supplierOrganizationId ||
    quantities.size !== view.lines.length
  )
    return undefined;
  const envelope = ['rasta:return:v1', endpoint, organizationId, key, id, httpStatus, view];
  switch (endpoint) {
    case RETURN_WRITE.request: {
      const sent = request.safeParse(body);
      if (
        !sent.success ||
        httpStatus !== 201 ||
        view.orderId !== id ||
        view.buyerOrganizationId !== organizationId ||
        view.status !== 'REQUESTED' ||
        view.cancelledFrom !== null ||
        view.reason !== sent.data.reason ||
        quantities.size !== sent.data.lines.length
      )
        return undefined;
      for (const item of sent.data.lines) {
        if (quantities.get(item.orderLineId) !== item.quantity) return undefined;
        quantities.delete(item.orderLineId);
      }
      return JSON.stringify([...envelope, sent.data]);
    }
    case RETURN_WRITE.decision: {
      const sent = decision.safeParse(body);
      if (
        !sent.success ||
        httpStatus !== 200 ||
        view.id !== id ||
        view.supplierOrganizationId !== organizationId ||
        view.cancelledFrom !== null ||
        view.status !== (sent.data.decision === 'AUTHORIZE' ? 'AUTHORIZED' : 'REJECTED')
      )
        return undefined;
      return JSON.stringify([...envelope, sent.data]);
    }
    case RETURN_WRITE.cancel: {
      const sent = cancel.safeParse(body);
      if (
        !sent.success ||
        httpStatus !== 200 ||
        view.id !== id ||
        view.buyerOrganizationId !== organizationId ||
        view.status !== 'CANCELLED' ||
        view.cancelledFrom !== sent.data.expectedStatus
      )
        return undefined;
      return JSON.stringify([...envelope, sent.data]);
    }
    default:
      return undefined;
  }
}
