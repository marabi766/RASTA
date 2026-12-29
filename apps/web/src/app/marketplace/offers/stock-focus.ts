import { z } from 'zod';
import { SELLER_OFFERS } from '@/app/nav';
import { PRODUCT_ID_PATTERN } from '@/lib/inventory-commands';
import { webServerEnv } from '@/server/env';
import { inventoryReadAccess } from '@/server/inventory-access';
import { hasSellerRole } from '@/server/portal-nav';
import { provincePageEnabled } from '@/server/province';
import {
  isLowStock,
  parseSellerOfferQuery,
  sellerOfferFilter,
  sellerProductFilter,
  type SellerOffer,
  type SellerOfferFilters,
} from '@/server/seller-offers';
import { open, seal, type WebSession } from '@/server/session';
import { sessionAuthority } from '@/server/session-organization';
import { signPayload, verifyPayload } from '@/server/signed-payload';

// Neither reviewing a conflict nor returning from inventory confirms a save.
// Keep both selections opaque, with separate purposes for each route and cursor.
const FOCUS_PURPOSE = 'seller-offer-stock';
const RESUME_PURPOSE = 'seller-offer-stock-resume';
const REVIEW_PURPOSE = 'seller-offer-review';
const REVIEW_RESUME_PURPOSE = 'seller-offer-review-resume';
const FOCUS_SECONDS = 55 * 60;
export const offerFocus = z
  .strictObject({
    offerId: sellerProductFilter.unwrap(),
    productId: sellerProductFilter.unwrap(),
    filters: z.strictObject({
      status: sellerOfferFilter.optional(),
      offerQ: z
        .string()
        .refine((value) => parseSellerOfferQuery(value).data === value)
        .optional(),
      productId: sellerProductFilter,
    }),
  })
  .refine(({ filters, productId }) => !filters.productId || filters.productId === productId);
const stockFocus = offerFocus.refine(({ productId }) => PRODUCT_ID_PATTERN.test(productId));

function stockSeller(session: WebSession): string | null {
  const authority = sessionAuthority(session);
  return authority?.organizationId &&
    hasSellerRole(authority.roles) &&
    provincePageEnabled(SELLER_OFFERS) &&
    provincePageEnabled('/inventory') &&
    inventoryReadAccess(authority.roles, webServerEnv()).origin
    ? authority.organizationId
    : null;
}

export function focusToken(session: WebSession, purpose: string, value: unknown): string {
  const sealed = seal(value, webServerEnv().WEB_SESSION_SECRET);
  return signPayload(session, purpose, { sealed }, FOCUS_SECONDS);
}

export function readFocusToken<T>(
  session: WebSession,
  purpose: string,
  token: unknown,
  schema: z.ZodType<T>,
): T | null {
  const payload = verifyPayload(session, purpose, token, z.object({ sealed: z.string() }));
  return payload ? open(payload.sealed, webServerEnv().WEB_SESSION_SECRET, schema) : null;
}

export function mintStockFocus(
  session: WebSession,
  offer: SellerOffer,
  filters: SellerOfferFilters,
): string | null {
  if (!isLowStock(offer) || stockSeller(session) !== offer.supplierOrganizationId) return null;
  const value = stockFocus.safeParse({ offerId: offer.id, productId: offer.productId, filters });
  return value.success ? focusToken(session, FOCUS_PURPOSE, value.data) : null;
}

export function readStockFocus(
  session: WebSession,
  token: unknown,
): z.infer<typeof stockFocus> | null {
  if (!stockSeller(session)) return null;
  return readFocusToken(session, FOCUS_PURPOSE, token, stockFocus);
}

// The signed continuation also contains the offer ID. Keep it opaque in the URL.
// findSavedOffer still checks the original cursor against the selected offer.
export function mintStockResume(session: WebSession, resume: string): string {
  return focusToken(session, RESUME_PURPOSE, resume);
}

export function readStockResume(session: WebSession, token: string): string | null {
  if (!stockSeller(session)) return null;
  return readFocusToken(session, RESUME_PURPOSE, token, z.string());
}

// The seller form has already checked the offer's owner. Only carry the lookup
// keys and applied filters. findSavedOffer rechecks seller access on every read.
export function mintReviewFocus(
  session: WebSession,
  offer: SellerOffer,
  filters: SellerOfferFilters,
): string {
  return mintReviewSelection(session, { offerId: offer.id, productId: offer.productId, filters });
}

export function mintReviewSelection(
  session: WebSession,
  selection: z.infer<typeof offerFocus>,
): string {
  return focusToken(session, REVIEW_PURPOSE, offerFocus.parse(selection));
}

export function readReviewFocus(
  session: WebSession,
  token: string,
): z.infer<typeof offerFocus> | null {
  return readFocusToken(session, REVIEW_PURPOSE, token, offerFocus);
}

export function mintReviewResume(session: WebSession, resume: string): string {
  return focusToken(session, REVIEW_RESUME_PURPOSE, resume);
}

export function readReviewResume(session: WebSession, token: string): string | null {
  return readFocusToken(session, REVIEW_RESUME_PURPOSE, token, z.string());
}
