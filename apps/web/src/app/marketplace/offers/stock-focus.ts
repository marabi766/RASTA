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

// Separate from the signed link confirming a save. Inventory needs only the public
// product ID, so keep the selected offer and the seller's search opaque in transit.
const FOCUS_PURPOSE = 'seller-offer-stock';
const RESUME_PURPOSE = 'seller-offer-stock-resume';
const FOCUS_SECONDS = 55 * 60;
const stockFocus = z
  .strictObject({
    offerId: sellerProductFilter.unwrap(),
    productId: z.string().regex(PRODUCT_ID_PATTERN),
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

function stockToken(session: WebSession, purpose: string, value: unknown): string {
  const sealed = seal(value, webServerEnv().WEB_SESSION_SECRET);
  return signPayload(session, purpose, { sealed }, FOCUS_SECONDS);
}

function readStockToken<T>(
  session: WebSession,
  purpose: string,
  token: unknown,
  schema: z.ZodType<T>,
): T | null {
  if (!stockSeller(session)) return null;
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
  return value.success ? stockToken(session, FOCUS_PURPOSE, value.data) : null;
}

export function readStockFocus(
  session: WebSession,
  token: unknown,
): z.infer<typeof stockFocus> | null {
  return readStockToken(session, FOCUS_PURPOSE, token, stockFocus);
}

// The signed continuation also contains the offer ID. Keep it opaque in the URL.
// findSavedOffer still checks the original cursor against the selected offer.
export function mintStockResume(session: WebSession, resume: string): string {
  return stockToken(session, RESUME_PURPOSE, resume);
}

export function readStockResume(session: WebSession, token: string): string | null {
  return readStockToken(session, RESUME_PURPOSE, token, z.string());
}
