import { z } from 'zod';

import type { ShipmentSide } from '@/server/inventory';

// Keep single-cursor list links compatible. Only full shipment IDs can be
// carried across screens or combined into a side-specific history.
const listCursor = z.string().regex(/^SHP_[0-9A-HJKMNP-TV-Z]{1,26}$/);
const SHIPMENT_ID_LENGTH = 'SHP_'.length + 26;
export const shipmentIdSchema = listCursor.length(SHIPMENT_ID_LENGTH);
const MAX_CURSORS = 16;
const MAX_POSITION_LENGTH = 'consignee'.length + MAX_CURSORS * (1 + SHIPMENT_ID_LENGTH);
const historySchema = z
  .array(shipmentIdSchema)
  .min(2)
  .max(MAX_CURSORS)
  .refine((ids) => new Set(ids).size === ids.length);

// Oldest first, current last. Reject the entire chain on a broken link.
function readCursors(side: ShipmentSide | undefined, value: unknown): string[] {
  if (typeof value !== 'string' || value.length > MAX_POSITION_LENGTH) return [];
  if (listCursor.safeParse(value).success) return [value];
  const [direction, ...ids] = value.split('.', MAX_CURSORS + 2);
  return direction === (side ?? 'all') && historySchema.safeParse(ids).success ? ids : [];
}

function encode(side: ShipmentSide | undefined, ids: readonly string[]): string | undefined {
  return ids.length < 2 ? ids[0] : [side ?? 'all', ...ids].join('.');
}

/** Only `cursor` goes to inventory-service. The other fields are local link state. */
export function shipmentNavigation(
  side: ShipmentSide | undefined | null,
  value: unknown,
  nextCursor?: string | null,
): { cursor?: string; scursor?: string; previous?: string; next?: string } {
  if (side === null) return {};
  const ids = readCursors(side, value);
  const cursor = ids.at(-1);
  let next: string | undefined;
  if (nextCursor && listCursor.safeParse(nextCursor).success && !ids.includes(nextCursor)) {
    const canAppend =
      shipmentIdSchema.safeParse(cursor).success && shipmentIdSchema.safeParse(nextCursor).success;
    next = canAppend ? encode(side, [...ids, nextCursor].slice(-MAX_CURSORS)) : nextCursor;
  }
  return {
    cursor,
    scursor: encode(side, ids),
    previous: encode(side, ids.slice(0, -1)),
    next,
  };
}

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
  if (side === null) return undefined;
  const ids = readCursors(side, cursor);
  if (cursor !== undefined && !shipmentIdSchema.safeParse(ids.at(-1)).success) return undefined;
  return { from: 'inventory', side, scursor: encode(side, ids) };
}
