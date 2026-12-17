import { createHmac } from 'node:crypto';
import {
  orderReviewReceiptMessage,
  orderReviewReceiptSchema,
  type OrderReviewReceipt,
} from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { hashRequestBody } from '../shared/idempotency';
import type { SubmitReviewDto } from './dto';

const reviewSchema = orderReviewReceiptSchema.omit({ receiptProof: true });
const storedReviewSchema = reviewSchema.extend({ binding: z.string() });
type Review = Omit<OrderReviewReceipt, 'receiptProof'>;
export type StoredReview = Review & { binding: string };

/** Bind the completion inside the write transaction, independent of token refresh. */
export class ReviewReceipt {
  constructor(
    private readonly buyerOrganizationId: string,
    private readonly orderId: string,
    private readonly key: string,
    private readonly submission: SubmitReviewDto,
  ) {}

  private message(review: Review): string {
    return orderReviewReceiptMessage(
      this.buyerOrganizationId,
      this.orderId,
      this.key,
      this.submission,
      review,
    );
  }

  bind(review: Review): StoredReview {
    if (!reviewSchema.safeParse(review).success || review.rating !== this.submission.rating) {
      throw RastaError.internal('Invalid order review result');
    }
    return { ...review, binding: hashRequestBody(this.message(review)) };
  }

  /** Called only after current buyer authorization, including on replay. */
  confirm(stored: StoredReview, token: string): OrderReviewReceipt {
    const parsed = storedReviewSchema.safeParse(stored);
    if (!parsed.success) throw RastaError.internal('Invalid order review completion');
    const { id, rating, binding } = parsed.data;
    const message = this.message({ id, rating });
    if (rating !== this.submission.rating || binding !== hashRequestBody(message)) {
      throw RastaError.internal('Order review completion mismatch');
    }
    const receiptProof = createHmac('sha256', token).update(message).digest('base64url');
    return { id, rating, receiptProof };
  }
}
