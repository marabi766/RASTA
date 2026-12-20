import type { createHmac } from 'node:crypto';
import { z } from 'zod';
import { plainText } from './text';

export const orderReviewReceiptSchema = z.strictObject({
  id: z.string().regex(/^REV_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  rating: z.number().int().min(1).max(5),
  receiptProof: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export type OrderReviewReceipt = z.infer<typeof orderReviewReceiptSchema>;

const submissionSchema = z.strictObject({
  rating: orderReviewReceiptSchema.shape.rating,
  qualityRating: orderReviewReceiptSchema.shape.rating.optional(),
  comment: plainText().max(2000).optional(),
});

/** Fixed wire order. Never silently omit an unrecognized review field from the proof. */
export function orderReviewReceiptMessage(
  subject: string,
  buyerOrganizationId: string,
  orderId: string,
  idempotencyKey: string,
  submission: Readonly<Record<string, unknown>>,
  review: Pick<OrderReviewReceipt, 'id' | 'rating'>,
): string | undefined {
  const parsed = submissionSchema.safeParse(submission);
  if (
    !subject ||
    !buyerOrganizationId ||
    !orderId ||
    !idempotencyKey ||
    !parsed.success ||
    parsed.data.rating !== review.rating ||
    parsed.data.comment !== submission.comment
  ) {
    return undefined;
  }
  return JSON.stringify([
    'rasta:order-review:v2',
    subject,
    buyerOrganizationId,
    orderId,
    idempotencyKey,
    review.id,
    parsed.data.rating,
    parsed.data.qualityRating ?? null,
    parsed.data.comment ?? null,
  ]);
}

/** Only the per-request proof changes on credential refresh. */
export function orderReviewReceiptProof(
  hmac: typeof createHmac,
  bearer: string,
  message: string,
): string {
  return hmac('sha256', bearer).update(message).digest('base64url');
}
