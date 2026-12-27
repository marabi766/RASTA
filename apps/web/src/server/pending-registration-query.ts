import { z } from 'zod';

export const REGISTRATION_REQUESTS = '/v1/registration-requests';
// Each distinct organization requires its own authorized detail read.
export const PENDING_PAGE_SIZE = 5;
// Aggregate reads discard personal fields at the boundary and never fan out to
// organization details. Keep the individual review queue on its five-row cap.
export const PENDING_SUMMARY_SIZE = 100;
const MAX_CURSOR_LENGTH = 512;
export const pendingCursor = z.string().max(MAX_CURSOR_LENGTH).regex(/^[A-Za-z0-9_-]+$/);

function requestSearch(limit: number, cursor?: string): string {
  const params = new URLSearchParams({ status: 'PENDING', limit: String(limit) });
  if (cursor !== undefined) params.set('cursor', cursor);
  return '?' + params.toString();
}

export function pendingSearch(cursor?: string): string {
  return requestSearch(PENDING_PAGE_SIZE, cursor);
}

export function pendingSummarySearch(cursor?: string): string {
  return requestSearch(PENDING_SUMMARY_SIZE, cursor);
}

/** Accept only these two exact, bounded platform GET queries. */
export function isPendingSearch(search: string): boolean {
  const cursor = pendingCursor.optional().safeParse(new URLSearchParams(search).get('cursor') ?? undefined);
  return cursor.success &&
    (search === pendingSearch(cursor.data) || search === pendingSummarySearch(cursor.data));
}
