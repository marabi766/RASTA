import { MAX_PAGE_SIZE, ULID_REGEX } from '@rasta/contracts';
import { z } from 'zod';

import { contextHref } from '@/lib/page-context';
import { QUALIFICATION_STATES, SUPPLIER_CAPABILITIES } from '@/lib/supplier-fields';
import { currentReviewProfile, provinceApiEnabled } from '@/server/province';
import type { SupplierReviewQueueItem } from '@/server/supplier-review-queue';

export const REVIEW_PATH = '/suppliers/reviews';

// Discovery only. The reader and supplier-service check access on every GET.
export function supplierReviewsAvailable(): boolean {
  try {
    const profile = currentReviewProfile();
    return Boolean(
      profile &&
      (profile.modules.includes('parts') || profile.modules.includes('procurement')) &&
      provinceApiEnabled('/v1/suppliers/qualifications'),
    );
  } catch {
    return false;
  }
}

const QUALIFICATION_PREFIX = 'QLF_';
const MAX_HISTORY_CURSORS = 16;
const MAX_HISTORY_LENGTH = 1024;
const qualificationId = z
  .string()
  .startsWith(QUALIFICATION_PREFIX)
  .refine((value) => ULID_REGEX.test(value.slice(QUALIFICATION_PREFIX.length)));

// Keep repeated URL parameters, foreign cursors and unrelated origins out of
// both the read and its return links. The reader validates the typed query.
const reviewParams = z.strictObject({
  state: z.enum(QUALIFICATION_STATES).prefault('SUBMITTED'),
  capability: z.enum(SUPPLIER_CAPABILITIES).optional(),
  cursor: qualificationId.optional(),
  history: z.string().optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d*$/)
    .refine((value) => Number(value) <= MAX_PAGE_SIZE)
    .optional(),
});
export type ReviewQuery = z.output<typeof reviewParams>;

// Scope the trail to the exact queue selection. None of these fields contain dots.
function historyPrefix({ state, capability, limit }: ReviewQuery): string {
  return `${state}.${capability ?? 'all'}.${limit ?? 'default'}.`;
}

function queueCursors(query: ReviewQuery): string[] {
  if (query.history === undefined) return query.cursor ? [query.cursor] : [];
  return query.history.slice(historyPrefix(query).length).split('.');
}

export const reviewQuery = reviewParams.refine((query) => {
  const { history, cursor } = query;
  if (history === undefined) return true;
  if (!cursor || history.length > MAX_HISTORY_LENGTH || !history.startsWith(historyPrefix(query)))
    return false;
  const cursors = queueCursors(query);
  return (
    cursors.length >= 2 &&
    cursors.length <= MAX_HISTORY_CURSORS &&
    cursors.at(-1) === cursor &&
    cursors.every(
      (id, index) =>
        qualificationId.safeParse(id).success && (index === 0 || id > cursors[index - 1]!),
    )
  );
});
export const reviewOrigin = reviewQuery.safeExtend({ fromReview: qualificationId });
export type ReviewOrigin = z.output<typeof reviewOrigin>;

export function reviewsHref(
  context: string,
  { state, capability, cursor, limit, history }: z.input<typeof reviewQuery> = {},
): string {
  return contextHref(
    context,
    REVIEW_PATH,
    { state, capability, cursor, limit, history },
    { bindPath: true },
  );
}

export function reviewNavigation(
  context: string,
  query: ReviewQuery,
  nextCursor: string | null,
): { firstHref?: string; previousHref?: string; nextHref?: string } {
  const cursors = queueCursors(query);
  function pageHref(ids: readonly string[]): string {
    const history = ids.length > 1 ? historyPrefix(query) + ids.join('.') : undefined;
    return reviewsHref(context, { ...query, cursor: ids.at(-1), history });
  }

  // A lone cursor (including older bookmarks) has no known predecessor.
  // Always offer the first page, even after the oldest cursor has fallen off.
  return {
    firstHref: query.cursor ? pageHref([]) : undefined,
    previousHref: cursors.length > 1 ? pageHref(cursors.slice(0, -1)) : undefined,
    nextHref: nextCursor
      ? pageHref([...cursors, nextCursor].slice(-MAX_HISTORY_CURSORS))
      : undefined,
  };
}

export function qualificationTarget(id: string): string {
  return `qualification-${id}`;
}

export function reviewProfileHref(
  context: string,
  supplierId: SupplierReviewQueueItem['supplierId'],
  origin: ReviewOrigin,
): string {
  return contextHref(
    context,
    `/suppliers/${encodeURIComponent(supplierId)}#${qualificationTarget(origin.fromReview)}`,
    origin,
    { bindPath: true },
  );
}
