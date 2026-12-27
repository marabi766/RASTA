import { z } from 'zod';

import type { ShipmentSide } from '@/server/inventory';

// Inventory pages use the last shipment ID as their cursor. Only carry that
// token across screens, never a return URL or the rest of the inventory query.
const shipmentCursor = z
  .string()
  .regex(/^SHP_[0-9A-HJKMNP-TV-Z]{26}$/)
  .optional();

export type ShipmentPosition = {
  readonly from: 'inventory';
  readonly side: ShipmentSide | undefined;
  readonly scursor: string | undefined;
};

/** The side comes from shipmentFilter. A rejected filter must not become "all". */
export function shipmentPosition(
  side: ShipmentSide | undefined | null,
  cursor: unknown,
): ShipmentPosition | undefined {
  const parsed = shipmentCursor.safeParse(cursor);
  if (side === null || !parsed.success) return undefined;
  return { from: 'inventory', side, scursor: parsed.data };
}
