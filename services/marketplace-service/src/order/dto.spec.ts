import {
  cancelOrderSchema,
  confirmReceiptSchema,
  createOrderSchema,
  listOrdersQuerySchema,
  RECEIPT_NOTE_NOT_STORED,
  raiseDisputeSchema,
  resolveDisputeSchema,
  submitReviewSchema,
  ORDER_NOTE_NOT_STORED,
} from './dto';
import { createOfferSchema, searchProductsQuerySchema, updateOfferSchema } from '../offer/dto';

/**
 * The request schemas, tested as the security boundary they are.
 *
 * `createOrderSchema` is the one that matters most: it is `.strict()` and has
 * no price field, so a client that sends one is **refused** rather than having
 * it silently ignored (ADR-037 § 5). That is a structural property — there is
 * no code path that could use a client price, because the parsed object has
 * nowhere to put one — and these tests are what keep it structural.
 */

describe('an order request cannot supply catalogue fields', () => {
  const valid = { lines: [{ offerId: 'OFR_1', offerVersion: 1, quantity: 2 }] };

  it('accepts an offer id, the offer version the buyer read, and a quantity', () => {
    const parsed = createOrderSchema.parse(valid);
    expect(parsed.lines[0]).toEqual({ offerId: 'OFR_1', offerVersion: 1, quantity: 2 });
  });

  it.each([
    ['unitPriceMinor', { unitPriceMinor: '1' }],
    ['lineTotalMinor', { lineTotalMinor: '1' }],
    ['price', { price: 1 }],
    ['productKind', { productKind: 'GOOD' }],
  ])('refuses a line carrying %s', (_name, extra) => {
    // Refused, not stripped. Stripping is quiet, and a client that believes it
    // sets the price would go on believing it.
    const result = createOrderSchema.safeParse({
      lines: [{ offerId: 'OFR_1', offerVersion: 1, quantity: 1, ...extra }],
    });
    expect(result.success).toBe(false);
  });

  it('refuses a total at the top level too', () => {
    expect(createOrderSchema.safeParse({ ...valid, totalAmountMinor: '1' }).success).toBe(false);
  });

  it('refuses a supplier chosen by the client', () => {
    // Which supplier an order belongs to is derived from the offers, not
    // asserted by the buyer.
    expect(createOrderSchema.safeParse({ ...valid, supplierOrganizationId: 'ORG-X' }).success).toBe(
      false,
    );
  });

  it('refuses a status the client would like the order to be in', () => {
    expect(createOrderSchema.safeParse({ ...valid, status: 'COMPLETED' }).success).toBe(false);
  });
});

describe('an order note (Q-110, temporary decision)', () => {
  const valid = { lines: [{ offerId: 'OFR_1', offerVersion: 1, quantity: 2 }] };

  it('refuses a non-empty note with a message that names the gap, never the text', () => {
    // An order has nowhere to keep a note. Accepted, the buyer's text was
    // dropped without a word; refused, the buyer learns it was not sent.
    const result = createOrderSchema.safeParse({ ...valid, note: 'please deliver before noon' });

    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ['note'], message: ORDER_NOTE_NOT_STORED }),
    ]);
    expect(JSON.stringify(result.error?.issues)).not.toContain('noon');
  });

  it.each([
    ['absent', {}],
    ['empty', { note: '' }],
    ['whitespace only, which trims to empty', { note: '   ' }],
  ])('accepts a note that is %s: there is nothing to drop', (_name, extra) => {
    expect(createOrderSchema.safeParse({ ...valid, ...extra }).success).toBe(true);
  });
});

describe('the offer version a line agreed to (D-156)', () => {
  it('refuses a line that names no version: there is no default to "current"', () => {
    const result = createOrderSchema.safeParse({ lines: [{ offerId: 'OFR_1', quantity: 1 }] });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ['lines', 0, 'offerVersion'] }),
    ]);
  });

  it.each([
    ['zero', 0],
    ['negative', -1],
    ['fractional', 1.5],
    ['past the INT column', 2_147_483_648],
    ['a string', '1'],
    ['null', null],
  ])('refuses a %s version', (_name, offerVersion) => {
    expect(
      createOrderSchema.safeParse({ lines: [{ offerId: 'OFR_1', offerVersion, quantity: 1 }] })
        .success,
    ).toBe(false);
  });

  it('accepts the largest version the column holds', () => {
    expect(
      createOrderSchema.safeParse({
        lines: [{ offerId: 'OFR_1', offerVersion: 2_147_483_647, quantity: 1 }],
      }).success,
    ).toBe(true);
  });
});

describe('order quantities', () => {
  it('refuses zero, a negative, and a fraction', () => {
    for (const quantity of [0, -1, 1.5]) {
      expect(
        createOrderSchema.safeParse({ lines: [{ offerId: 'OFR_1', offerVersion: 1, quantity }] })
          .success,
      ).toBe(false);
    }
  });

  it('refuses an order with no lines', () => {
    expect(createOrderSchema.safeParse({ lines: [] }).success).toBe(false);
  });

  it('caps the number of lines, so one request cannot lock a thousand offers', () => {
    const lines = Array.from({ length: 51 }, (_, i) => ({
      offerId: `OFR_${i}`,
      offerVersion: 1,
      quantity: 1,
    }));
    expect(createOrderSchema.safeParse({ lines }).success).toBe(false);
  });
});

describe('a receipt confirmation note (Q-110, temporary decision)', () => {
  it('refuses a non-empty note with a message that names the gap, never the text', () => {
    // Confirming receipt has nowhere to keep a note. Accepted, the buyer's
    // text was dropped without a word; refused, the buyer learns it was not sent.
    const result = confirmReceiptSchema.safeParse({ note: 'arrived with a dented casing' });

    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ path: ['note'], message: RECEIPT_NOTE_NOT_STORED }),
    ]);
    expect(JSON.stringify(result.error?.issues)).not.toContain('dented');
  });

  it.each([
    ['absent', {}],
    ['empty', { note: '' }],
    ['whitespace only, which trims to empty', { note: '   ' }],
  ])('accepts a note that is %s: there is nothing to drop', (_name, body) => {
    expect(confirmReceiptSchema.safeParse(body).success).toBe(true);
  });

  it('still refuses a field it does not know', () => {
    expect(confirmReceiptSchema.safeParse({ comment: 'x' }).success).toBe(false);
  });
});

describe('a dispute needs a reason somebody can act on', () => {
  it('refuses a one-word complaint', () => {
    // A dispute stops settlement indefinitely. Whoever resolves it needs to
    // know what it is about, and a one-word reason is how a dispute becomes
    // permanent by neglect.
    expect(raiseDisputeSchema.safeParse({ reason: 'bad' }).success).toBe(false);
  });

  it('accepts a sentence', () => {
    expect(
      raiseDisputeSchema.safeParse({ reason: 'the delivered part does not match the offer' })
        .success,
    ).toBe(true);
  });
});

describe('a cancellation names no cause — the service fixes it (ADR-052 § 1-c)', () => {
  it('refuses a cause the client tries to set', () => {
    // Only `BUYER` is ever correct for this endpoint (a self-service
    // cancellation is never the supplier's fault), so it is not a request
    // field at all — the schema is `.strict()` and has nowhere to put one.
    expect(
      cancelOrderSchema.safeParse({ reason: 'no longer needed', cancellationCause: 'SUPPLIER' })
        .success,
    ).toBe(false);
  });
});

describe('resolving a dispute requires a structured attribution (ADR-052 §§ 1-b, 4)', () => {
  const valid = {
    disputeId: 'DSP_01JAAAAAAAAAAAAAAAAAAAAAAA',
    outcome: 'SETTLE' as const,
    resolution: 'the evidence favours the supplier',
  };

  it.each(['SUPPLIER', 'BUYER', 'PLATFORM', 'UNDETERMINED'])('accepts %s', (responsibility) => {
    expect(resolveDisputeSchema.safeParse({ ...valid, responsibility }).success).toBe(true);
  });

  it('refuses a value outside the closed enum, rather than defaulting it', () => {
    // Rule 14: an invalid value is a validation error, never silently
    // coerced into UNDETERMINED or any other member.
    expect(
      resolveDisputeSchema.safeParse({ ...valid, responsibility: 'NOBODY_KNOWS' }).success,
    ).toBe(false);
  });

  it('refuses a resolution with no responsibility at all', () => {
    // The whole point of this sub-step: an operator resolving a dispute must
    // state responsibility explicitly, every time — it is not inferred from
    // `resolution`'s free text and not defaulted from `outcome`.
    expect(resolveDisputeSchema.safeParse(valid).success).toBe(false);
  });
});

describe('a dispute decision names the dispute it decides (D-083)', () => {
  const valid = {
    disputeId: 'DSP_01JAAAAAAAAAAAAAAAAAAAAAAA',
    outcome: 'REFUND' as const,
    resolution: 'the evidence favours the buyer',
    responsibility: 'SUPPLIER' as const,
  };

  it('accepts a dispute identifier', () => {
    expect(resolveDisputeSchema.safeParse(valid).success).toBe(true);
  });

  it.each([
    ['absent', undefined],
    ['blank', ''],
    ['another kind of identifier', 'ORD_01JAAAAAAAAAAAAAAAAAAAAAAA'],
    ['not a ULID', 'DSP_1'],
  ])('refuses one that is %s', (_name, disputeId) => {
    expect(resolveDisputeSchema.safeParse({ ...valid, disputeId }).success).toBe(false);
  });
});

describe('a review is a score out of five', () => {
  it.each([0, 6, 2.5, -1])('refuses %s', (rating) => {
    expect(submitReviewSchema.safeParse({ rating }).success).toBe(false);
  });

  it('accepts one through five', () => {
    for (const rating of [1, 2, 3, 4, 5]) {
      expect(submitReviewSchema.safeParse({ rating }).success).toBe(true);
    }
  });
});

describe('listing orders names which side the caller is asking about', () => {
  it('defaults to the buyer’s own orders', () => {
    expect(listOrdersQuerySchema.parse({}).role).toBe('BUYER');
  });

  it('accepts the supplier side explicitly', () => {
    // Explicit rather than inferred from the role: an organization can be both,
    // and guessing would silently return the wrong list.
    expect(listOrdersQuerySchema.parse({ role: 'SUPPLIER' }).role).toBe('SUPPLIER');
  });

  it('refuses a third side', () => {
    expect(listOrdersQuerySchema.safeParse({ role: 'PLATFORM' }).success).toBe(false);
  });

  it('caps the page size', () => {
    expect(listOrdersQuerySchema.safeParse({ limit: 500 }).success).toBe(false);
    expect(listOrdersQuerySchema.parse({ limit: 100 }).limit).toBe(100);
  });
});

describe('search refuses a sort it cannot honestly perform', () => {
  it('accepts price and lead time', () => {
    for (const sort of ['PRICE_ASC', 'PRICE_DESC', 'LEAD_TIME_ASC']) {
      expect(searchProductsQuerySchema.safeParse({ sort }).success).toBe(true);
    }
  });

  it('refuses RATING, because supplier-service does not exist', () => {
    // Accepting it and ordering by price instead would tell the client its
    // ordering had been applied (ADR-042 § 2).
    expect(searchProductsQuerySchema.safeParse({ sort: 'RATING' }).success).toBe(false);
  });

  it('defaults to cheapest first', () => {
    expect(searchProductsQuerySchema.parse({}).sort).toBe('PRICE_ASC');
  });
});

describe('an offer price is a minor-unit string', () => {
  const valid = {
    productId: 'PRD_1',
    unitPriceMinor: '250000',
    availableQuantity: 10,
    leadTimeDays: 3,
  };

  it('accepts a string', () => {
    expect(createOfferSchema.safeParse(valid).success).toBe(true);
  });

  it('refuses a JSON number', () => {
    // A rial figure past Number.MAX_SAFE_INTEGER does not survive the round
    // trip, and the truncation happens in the client's parser (ADR-022).
    expect(createOfferSchema.safeParse({ ...valid, unitPriceMinor: 250000 }).success).toBe(false);
  });

  it('refuses a decimal', () => {
    expect(createOfferSchema.safeParse({ ...valid, unitPriceMinor: '2500.5' }).success).toBe(false);
  });

  it('defaults to a draft, so publishing is a decision', () => {
    expect(createOfferSchema.parse(valid).publish).toBe(false);
  });
});

describe('an offer update must change something', () => {
  it('refuses an empty patch', () => {
    expect(updateOfferSchema.safeParse({}).success).toBe(false);
  });

  it.each([{ unitPriceMinor: '9000' }, { leadTimeDays: 0 }])(
    'requires both a positive quote version and the reviewed revision for %j',
    (patch) => {
      const reviewed = {
        ...patch,
        expectedVersion: 1,
        expectedRevision: '2026-10-20T12:00:00.000Z',
      };
      for (const expectedVersion of [undefined, 0, -1, 1.5, '1', null]) {
        expect(updateOfferSchema.safeParse({ ...reviewed, expectedVersion }).success).toBe(false);
      }
      for (const expectedRevision of [undefined, 'not-a-date', null]) {
        expect(updateOfferSchema.safeParse({ ...reviewed, expectedRevision }).success).toBe(false);
      }
      expect(updateOfferSchema.parse(reviewed)).toEqual(reviewed);
    },
  );

  it('rejects preconditions without a change', () => {
    expect(updateOfferSchema.safeParse({ expectedVersion: 1 }).success).toBe(false);
    expect(
      updateOfferSchema.safeParse({
        expectedVersion: 1,
        expectedRevision: '2026-10-20T12:00:00.000Z',
      }).success,
    ).toBe(false);
  });

  it('refuses a version the client picked', () => {
    // The version is incremented by the service on a repricing; letting a
    // client set it would break the link an OrderLine records.
    expect(
      updateOfferSchema.safeParse({
        unitPriceMinor: '1',
        expectedVersion: 1,
        expectedRevision: '2026-10-20T12:00:00.000Z',
        version: 9,
      }).success,
    ).toBe(false);
  });
});

describe('the separate optional quality answer (Q-56)', () => {
  it.each([0, 6, 2.5, '3', null])('refuses qualityRating %s without coercion', (qualityRating) => {
    expect(submitReviewSchema.safeParse({ rating: 4, qualityRating }).success).toBe(false);
  });
  it.each([1, 2, 3, 4, 5])('accepts qualityRating %s independently of rating', (qualityRating) => {
    expect(submitReviewSchema.parse({ rating: 4, qualityRating })).toEqual({
      rating: 4,
      qualityRating,
    });
  });
  it('keeps old review requests valid without inventing a quality answer', () => {
    expect(submitReviewSchema.parse({ rating: 4 })).toEqual({ rating: 4 });
  });
});
