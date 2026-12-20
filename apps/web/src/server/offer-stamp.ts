import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

import { webServerEnv } from './env';
import type { Offer } from './marketplace';
import { signPayload, verifyPayload } from './signed-payload';
import type { WebSession } from './session';
import { actingOrganizationId } from './session-organization';

/**
 * The page signs the version used to place the order (D-156). The signed
 * payload is readable, so the receipt terms need their own keyed tag to
 * prevent offline guesses of the price from a saved retry.
 * Only marketplace-service prices the order, using the offer and version.
 */

const PURPOSE = 'place-order-offer-version/v2';
const TERMS_KEY_LABEL = 'rasta-web/placement-terms/v1';

type OfferTerms = Pick<
  Offer,
  'id' | 'version' | 'productId' | 'supplierOrganizationId' | 'unitPriceMinor' | 'currency'
>;

function placementTermsTag(session: WebSession, offer: OfferTerms): Buffer {
  const key = createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(TERMS_KEY_LABEL)
    .digest();
  return createHmac('sha256', key)
    .update(
      JSON.stringify([
        actingOrganizationId(session),
        session.subject,
        session.csrfToken,
        offer.id,
        offer.version,
        offer.productId,
        offer.supplierOrganizationId,
        offer.unitPriceMinor,
        offer.currency,
      ]),
    )
    .digest();
}

const stampSchema = z.object({
  offerId: z.string().min(1).max(64),
  // `offer.version` is an INT column (marketplace-service `createOrderSchema`).
  version: z.number().int().min(1).max(2_147_483_647),
  termsTag: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export type DrawnOffer = z.infer<typeof stampSchema>;

export function matchesPlacementTerms(
  session: WebSession,
  drawn: DrawnOffer,
  receipt: OfferTerms,
): boolean {
  const expected = placementTermsTag(session, receipt);
  const received = Buffer.from(drawn.termsTag, 'base64url');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export function stampOffer(
  session: WebSession,
  offer: OfferTerms,
  now: number = Date.now(),
): string {
  return signPayload(
    session,
    PURPOSE,
    {
      offerId: offer.id,
      version: offer.version,
      termsTag: placementTermsTag(session, offer).toString('base64url'),
    },
    webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
    now,
  );
}

/** Only stamps carrying the keyed terms tag may authorize a send. */
export function drawnOffer(
  session: WebSession,
  token: unknown,
  offerId: string,
  now: number = Date.now(),
): DrawnOffer | null {
  const stamp = verifyPayload(session, PURPOSE, token, stampSchema, now);
  return stamp !== null && stamp.offerId === offerId ? stamp : null;
}
