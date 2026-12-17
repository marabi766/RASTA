import { z } from 'zod';

export const orderReviewReceiptSchema = z.strictObject({
  id: z.string().regex(/^REV_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  rating: z.number().int().min(1).max(5),
  receiptProof: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export type OrderReviewReceipt = z.infer<typeof orderReviewReceiptSchema>;

/** Both endpoints check the response rating against the submitted rating. */
export function orderReviewReceiptMessage(
  buyerOrganizationId: string,
  orderId: string,
  idempotencyKey: string,
  submission: Readonly<Record<string, unknown>>,
  review: Pick<OrderReviewReceipt, 'id' | 'rating'>,
): string {
  return JSON.stringify([
    'rasta:order-review:v1',
    buyerOrganizationId,
    orderId,
    idempotencyKey,
    review.id,
    review.rating,
    submission.qualityRating ?? null,
    submission.comment ?? null,
  ]);
}
