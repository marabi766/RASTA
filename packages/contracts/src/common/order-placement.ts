import { z } from 'zod';
import { organizationIdSchema } from './identifiers';
import { amountMinorSchema, currencySchema } from './money';

export const ORDER_PLACEMENT = 'POST /v1/orders';
const id = z.string().min(1).max(64);
const price = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .pipe(amountMinorSchema);
const requested = z.strictObject({
  offerId: id,
  offerVersion: z.number().int().positive().max(2_147_483_647),
  quantity: z.number().int().positive().max(1_000_000),
});
const placement = z.strictObject({
  lines: z.array(requested).min(1).max(50),
  note: z.literal('').optional(),
});
const placed = z.object({
  id,
  status: z.literal('PENDING'),
  buyerOrganizationId: organizationIdSchema,
  supplierOrganizationId: organizationIdSchema,
  currency: currencySchema,
  totalAmountMinor: price,
  lines: z
    .array(
      z.object({
        ...requested.shape,
        id,
        productId: id,
        unitPriceMinor: price,
        lineTotalMinor: price,
        currency: currencySchema,
      }),
    )
    .min(1)
    .max(50),
});
export const orderPlacementReceiptSchema = placed.extend({
  receiptProof: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

/** A stable projection across JSONB round-trips. The service may read lines in
 * a different order from the request. Each requested offer occurs exactly once. */
export function orderPlacementMessage(
  organizationId: string,
  key: string,
  body: unknown,
  status: number,
  value: unknown,
): string | undefined {
  const request = placement.safeParse(body);
  const result = placed.safeParse(value);
  if (!request.success || !result.success || status !== 201 || !key) return undefined;
  const order = result.data;
  if (
    order.buyerOrganizationId !== organizationId ||
    order.supplierOrganizationId === organizationId
  )
    return undefined;
  const lines = new Map(order.lines.map((line) => [line.offerId, line]));
  if (lines.size !== order.lines.length || lines.size !== request.data.lines.length)
    return undefined;
  for (const item of request.data.lines) {
    const line = lines.get(item.offerId);
    if (!line || line.quantity !== item.quantity || line.offerVersion !== item.offerVersion)
      return undefined;
    lines.delete(item.offerId);
  }
  return JSON.stringify([
    'rasta:placement:v1',
    ORDER_PLACEMENT,
    organizationId,
    key,
    status,
    request.data,
    order,
  ]);
}
