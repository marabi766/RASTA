import { cursorPaginationSchema, ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';

// A next link must round-trip through discovery and login without resetting the list.
export const discoveryCursorSchema = cursorPaginationSchema.shape.cursor
  .unwrap()
  .refine((value) => value.trim().length > 0);

// Validate the resource type before building gateway, return or discovery URLs.
// encodeURIComponent alone preserves "." and ".." as path segments.
export const rfqIdSchema = seedIdSchema(ID_PREFIXES.rfq);
// Procurement's AGG prefix is local to the service. Accept its generated and fixture IDs.
export const aggregationIdSchema = z.string().regex(/^AGG[_-][A-Za-z0-9][A-Za-z0-9_-]*$/u);

// An issued window retains its status when the deployment withholds the link.
export function hasConsistentRfqLink(
  window: { status: string; rfqId: string | null },
  canReadRfq: boolean,
): boolean {
  if (window.status !== 'RFQ_ISSUED') return window.rfqId === null;
  return window.rfqId !== null || !canReadRfq;
}
