import { amountMinorSchema, currencySchema, organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';

export const ORDER_PLACEMENT_PATH = '/v1/orders';

const identifier = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const requestedLine = z.object({
  offerId: identifier,
  offerVersion: z.number().int().positive().max(2_147_483_647),
  quantity: z.number().int().positive().max(PLACE_ORDER_LIMITS.quantity.max),
});
const placement = z.object({ lines: z.tuple([requestedLine]) });
const positiveMinor = z
  .string()
  .regex(/^[1-9][0-9]{0,18}$/)
  .pipe(amountMinorSchema);
const receipt = z.object({
  id: identifier,
  status: z.literal('PENDING'),
  buyerOrganizationId: organizationIdSchema,
  supplierOrganizationId: organizationIdSchema,
  currency: currencySchema,
  totalAmountMinor: positiveMinor,
  lines: z.tuple([
    requestedLine.extend({
      productId: identifier,
      currency: currencySchema,
      unitPriceMinor: positiveMinor,
      lineTotalMinor: positiveMinor,
    }),
  ]),
});

/**
 * Check the single-line portal POST against the bytes actually sent before the
 * redirect schema drops all but the id. OrderView alone cannot distinguish
 * identical submissions or attest to the seller and price drawn by the page.
 */
export function matchesOrderPlacement(
  buyer: string | undefined,
  body: string | undefined,
  data: unknown,
): boolean {
  if (!buyer || !body) return false;
  const sent = placement.safeParse(JSON.parse(body));
  const result = receipt.safeParse(data);
  if (!sent.success || !result.success) return false;

  const [expected] = sent.data.lines;
  const order = result.data;
  const [line] = order.lines;
  return (
    order.buyerOrganizationId === buyer &&
    order.supplierOrganizationId !== buyer &&
    line.offerId === expected.offerId &&
    line.offerVersion === expected.offerVersion &&
    line.quantity === expected.quantity &&
    line.currency === order.currency &&
    line.lineTotalMinor === order.totalAmountMinor &&
    BigInt(line.unitPriceMinor) * BigInt(expected.quantity) === BigInt(order.totalAmountMinor)
  );
}
