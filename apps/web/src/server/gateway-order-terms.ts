import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';
import { webServerEnv } from './env';
import type { Offer } from './marketplace';
import type { PlaceOrderLine, PlaceOrderRequest } from './place-order';
import type { WebSession } from './session';
import { sessionOrganization } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';

const PURPOSE = 'rasta:placement:offer-terms:v1';
const stamp = z.object({
  offerId: z
    .string()
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/),
  version: z.number().int().positive().max(2_147_483_647),
  terms: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
type Terms = Pick<
  Offer,
  'id' | 'version' | 'supplierOrganizationId' | 'productId' | 'currency' | 'unitPriceMinor'
>;

// The stamp is readable. A keyed digest prevents guessing low-entropy prices offline.
function digest(buyer: string, offer: Terms): string {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        PURPOSE,
        buyer,
        offer.id,
        offer.version,
        offer.supplierOrganizationId,
        offer.productId,
        offer.currency,
        offer.unitPriceMinor,
      ]),
    )
    .digest('base64url');
}

export function stampPlacementTerms(session: WebSession, offer: Terms, now = Date.now()): string {
  const buyer = sessionOrganization(session);
  if (!buyer) throw new Error('A buyer organization is required');
  return signPayload(
    session,
    PURPOSE,
    { offerId: offer.id, version: offer.version, terms: digest(buyer, offer) },
    webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
    now,
  );
}

// Only lines cross the wire. Keep the verified expectation on this particular
// request across await points, including simultaneous submissions for one offer.
export class DrawnPlacement implements PlaceOrderRequest {
  readonly lines: PlaceOrderRequest['lines'];
  readonly #terms: string;

  private constructor(line: PlaceOrderLine, signed: z.infer<typeof stamp>) {
    this.lines = Object.freeze([
      Object.freeze({
        offerId: signed.offerId,
        offerVersion: signed.version,
        quantity: line.quantity,
      }),
    ]);
    this.#terms = signed.terms;
    Object.freeze(this);
  }

  static verify(
    session: WebSession,
    token: unknown,
    line: PlaceOrderLine,
    now = Date.now(),
  ): DrawnPlacement | null {
    const signed = verifyPayload(session, PURPOSE, token, stamp, now);
    if (
      !signed ||
      signed.offerId !== line.offerId ||
      !Number.isSafeInteger(line.quantity) ||
      line.quantity < 1 ||
      line.quantity > PLACE_ORDER_LIMITS.quantity.max
    )
      return null;
    return new DrawnPlacement(line, signed);
  }

  matches(buyer: string, offer: Terms): boolean {
    return timingSafeEqual(Buffer.from(this.#terms), Buffer.from(digest(buyer, offer)));
  }
}
