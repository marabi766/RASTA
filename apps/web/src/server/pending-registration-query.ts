import { z } from 'zod';

export const REGISTRATION_REQUESTS = '/v1/registration-requests';
// Each distinct organization requires its own authorized detail read.
export const PENDING_PAGE_SIZE = 5;
const MAX_CURSOR_LENGTH = 512;
export const pendingCursor = z
  .string()
  .max(MAX_CURSOR_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/);

export function pendingSearch(cursor?: string): string {
  const params = new URLSearchParams({ status: 'PENDING', limit: String(PENDING_PAGE_SIZE) });
  if (cursor !== undefined) params.set('cursor', cursor);
  return '?' + params.toString();
}

/** Only the exact query built above, including a single bounded limit and status. */
export function isPendingSearch(search: string): boolean {
  const cursor = pendingCursor
    .optional()
    .safeParse(new URLSearchParams(search).get('cursor') ?? undefined);
  return cursor.success && search === pendingSearch(cursor.data);
}
