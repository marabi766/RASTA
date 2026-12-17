import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { orderPlacementMessage, orderPlacementReceiptSchema } from '@rasta/contracts';
import { DrawnPlacement } from './gateway-order-terms';
import type { GatewayCredential } from './session-organization';
import { z } from 'zod';

import { PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';

export const ORDER_PLACEMENT_PATH = '/v1/orders';

const identifier = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const requestedLine = z.strictObject({
  offerId: identifier,
  offerVersion: z.number().int().positive().max(2_147_483_647),
  quantity: z.number().int().positive().max(PLACE_ORDER_LIMITS.quantity.max),
});
const placement = z.strictObject({ lines: z.tuple([requestedLine]) });
/**
 * Check the single-line portal POST against the bytes actually sent before the
 * redirect schema drops all but the id. OrderView alone cannot distinguish
 * identical submissions or attest to the seller and price drawn by the page.
 */
export function matchesOrderPlacement(
  credential: GatewayCredential,
  key: string | undefined,
  request: unknown,
  body: string | undefined,
  data: unknown,
): boolean {
  const buyer = credential.organizationId;
  if (!buyer || !key || !body) return false;
  const sent = placement.safeParse(JSON.parse(body));
  const result = orderPlacementReceiptSchema.safeParse(data);
  if (!sent.success || !result.success) return false;

  const [expected] = sent.data.lines;
  const order = result.data;
  const message = orderPlacementMessage(buyer, key, sent.data, 201, order);
  if (!message) return false;
  const binding = createHash('sha256').update(message).digest('hex');
  const proof = createHmac('sha256', credential.accessToken).update(binding).digest('base64url');
  const [line] = order.lines;
  return (
    timingSafeEqual(Buffer.from(proof), Buffer.from(order.receiptProof)) &&
    identifier.safeParse(order.id).success &&
    !!line &&
    identifier.safeParse(line.id).success &&
    identifier.safeParse(line.productId).success &&
    (!(request instanceof DrawnPlacement) ||
      request.matches(buyer, {
        id: line.offerId,
        version: line.offerVersion,
        supplierOrganizationId: order.supplierOrganizationId,
        productId: line.productId,
        currency: line.currency,
        unitPriceMinor: line.unitPriceMinor,
      })) &&
    line.currency === order.currency &&
    line.lineTotalMinor === order.totalAmountMinor &&
    BigInt(line.unitPriceMinor) * BigInt(expected.quantity) === BigInt(order.totalAmountMinor)
  );
}
