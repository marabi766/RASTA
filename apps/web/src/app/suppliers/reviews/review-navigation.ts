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
const qualificationId = z
  .string()
  .startsWith(QUALIFICATION_PREFIX)
  .refine((value) => ULID_REGEX.test(value.slice(QUALIFICATION_PREFIX.length)));

// Keep repeated URL parameters, foreign cursors and unrelated origins out of
// both the read and its return links. The reader validates the typed query.
export const reviewQuery = z.strictObject({
  state: z.enum(QUALIFICATION_STATES).prefault('SUBMITTED'),
  capability: z.enum(SUPPLIER_CAPABILITIES).optional(),
  cursor: qualificationId.optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d*$/)
    .refine((value) => Number(value) <= MAX_PAGE_SIZE)
    .optional(),
});
export type ReviewQuery = z.output<typeof reviewQuery>;
export const reviewOrigin = reviewQuery.extend({ fromReview: qualificationId });
export type ReviewOrigin = z.output<typeof reviewOrigin>;

export function reviewsHref(
  context: string,
  { state, capability, cursor, limit }: z.input<typeof reviewQuery> = {},
): string {
  return contextHref(
    context,
    REVIEW_PATH,
    { state, capability, cursor, limit },
    { bindPath: true },
  );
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
