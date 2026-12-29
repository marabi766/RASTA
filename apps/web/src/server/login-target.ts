import { setOwn } from '@/lib/own-key';
import { cursorPaginationSchema } from '@rasta/contracts';
import { z } from 'zod';
import { CONTEXT_PARAM, contextHref } from '@/lib/page-context';
import { RETURN_LIST_SIDES, RETURN_STATUSES } from '@/lib/return-fields';
import { RETURN_ID_PATTERN, RETURN_ORDER_ID_PATTERN } from './returns';

export const RETURNS_PATH = '/returns';
export const CONTEXT_TAG = /^[A-Za-z0-9_-]{16}$/u;
export const LIST_CURSOR = cursorPaginationSchema.shape.cursor.unwrap().regex(/^[A-Za-z0-9_-]+$/u);

const returnsSearch = z.object({
  [CONTEXT_PARAM]: z.string().regex(CONTEXT_TAG),
  role: z.enum(RETURN_LIST_SIDES).optional(),
  status: z.enum(RETURN_STATUSES).optional(),
  orderId: z.string().trim().regex(RETURN_ORDER_ID_PATTERN).optional(),
  // Match the returns page. Generic order cursors cannot resume this queue.
  cursor: z.string().trim().regex(RETURN_ID_PATTERN).optional(),
});

/** Only the page can verify the tag against the organization selected at login. */
export function returnsLoginTarget(query: URLSearchParams): string {
  const fields: Record<string, string> = {};
  for (const name of Object.keys(returnsSearch.shape)) {
    const values = query.getAll(name);
    // Dropping just one ambiguous filter could replay a cursor against a different list.
    if (values.length > 1) return RETURNS_PATH;
    if (values[0] !== undefined) setOwn(fields, name, values[0]);
  }
  const parsed = returnsSearch.safeParse(fields);
  if (!parsed.success) return RETURNS_PATH;
  const { ctx, ...filters } = parsed.data;
  return contextHref(ctx, RETURNS_PATH, filters);
}
