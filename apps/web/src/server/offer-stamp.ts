import { createHash } from 'node:crypto';
import { z } from 'zod';

import { webServerEnv } from './env';
import type { Offer } from './marketplace';
import { signPayload, verifyPayload } from './signed-payload';
import type { WebSession } from './session';

/**
 * The page signs the version used to place the order (D-156) and a digest
 * of the terms the receipt must match. The login-bound stamp can be kept
 * for retries without copying seller and price fields into browser storage.
 * Only marketplace-service prices the order, using the offer and version.
 */

const PURPOSE = 'place-order-offer-version';

type OfferTerms = Pick<
  Offer,
  'productId' | 'supplierOrganizationId' | 'unitPriceMinor' | 'currency'
>;

export function offerTermsDigest(terms: OfferTerms): string {
  const { productId, supplierOrganizationId, unitPriceMinor, currency } = terms;
  return createHash('sha256')
    .update(JSON.stringify([productId, supplierOrganizationId, unitPriceMinor, currency]))
    .digest('base64url');
}

const stampSchema = z.object({
  offerId: z.string().min(1).max(64),
  // `offer.version` is an INT column (marketplace-service `createOrderSchema`).
  version: z.number().int().min(1).max(2_147_483_647),
  termsDigest: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export type DrawnOffer = z.infer<typeof stampSchema>;

export function stampOffer(
  session: WebSession,
  offer: Pick<Offer, 'id' | 'version'> & OfferTerms,
  now: number = Date.now(),
): string {
  return signPayload(
    session,
    PURPOSE,
    { offerId: offer.id, version: offer.version, termsDigest: offerTermsDigest(offer) },
    webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
    now,
  );
}

/** A version-only stamp cannot verify a receipt and must be redrawn. */
export function drawnOffer(
  session: WebSession,
  token: unknown,
  offerId: string,
  now: number = Date.now(),
): DrawnOffer | null {
  const stamp = verifyPayload(session, PURPOSE, token, stampSchema, now);
  return stamp !== null && stamp.offerId === offerId ? stamp : null;
}
