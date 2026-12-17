import * as vector from '../../testing/order-review.json';
import { orderReviewReceiptMessage } from './order-review-receipt';

const { body, claims, order, key, id } = vector;
const review = { id, rating: body.rating };

function message(submission: Record<string, unknown>): string | undefined {
  return orderReviewReceiptMessage(claims.sub, claims.org_id, order, key, submission, review);
}

describe('order review receipt message', () => {
  it('binds the verified subject and the complete submission in fixed order', () => {
    const { rating, qualityRating, comment } = body;
    expect(message({ comment, rating, qualityRating })).toBe(
      JSON.stringify([
        'rasta:order-review:v2',
        claims.sub,
        claims.org_id,
        order,
        key,
        id,
        rating,
        qualityRating,
        comment,
      ]),
    );
  });

  it('distinguishes absent optional fields from an explicitly empty comment', () => {
    const minimal = { rating: body.rating };
    const absent = message(minimal);
    expect(absent).toBeDefined();
    expect(message({ ...minimal, comment: undefined, qualityRating: undefined })).toBe(absent);
    const empty = message({ ...minimal, comment: '' });
    expect(empty).toBeDefined();
    expect(empty).not.toBe(absent);
  });

  it.each([
    {},
    { ...body, rating: body.rating + 1 },
    { ...body, comment: null },
    { ...body, comment: body.comment + ' ' },
    { ...body, comment: '\u202E' },
    { ...body, qualityRating: null },
    { ...body, qualityRating: 0 },
    { ...body, newRating: 3 },
  ])('refuses incomplete, noncanonical or ambiguous submissions (#%#)', (submission) => {
    expect(message(submission)).toBeUndefined();
  });
});
