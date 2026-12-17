import { createHmac } from 'node:crypto';
import {
  orderReviewReceiptMessage,
  orderReviewReceiptProof,
  orderReviewReceiptSchema,
  type OrderReviewReceipt,
} from '@rasta/contracts';
import { getContext, RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { hashRequestBody } from '../shared/idempotency';
import type { SubmitReviewDto } from './dto';

const reviewSchema = orderReviewReceiptSchema.omit({ receiptProof: true });
const storedReviewSchema = reviewSchema.extend({ binding: z.string() });
type Review = Omit<OrderReviewReceipt, 'receiptProof'>;
export type StoredReview = Review & { binding: string };

/** Bind the completion inside the write transaction, independent of token refresh. */
export class ReviewReceipt {
  private readonly subject: string;

  constructor(
    private readonly buyerOrganizationId: string,
    private readonly orderId: string,
    private readonly key: string,
    private readonly submission: SubmitReviewDto,
  ) {
    const { authType, subject } = getContext();
    if (authType !== 'USER' || !subject) throw RastaError.unauthenticated();
    this.subject = subject;
  }

  private message(review: Review): string {
    const message = orderReviewReceiptMessage(
      this.subject,
      this.buyerOrganizationId,
      this.orderId,
      this.key,
      this.submission,
      review,
    );
    if (!message) throw RastaError.internal('Invalid order review result');
    return message;
  }

  bind(review: Review): StoredReview {
    if (!reviewSchema.safeParse(review).success) {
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
    if (binding !== hashRequestBody(message)) {
      throw RastaError.internal('Order review completion mismatch');
    }
    const receiptProof = orderReviewReceiptProof(createHmac, token, message);
    return { id, rating, receiptProof };
  }
}
