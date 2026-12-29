import { z } from 'zod';
import { SELLER_OFFERS } from '@/app/nav';
import { contextHref } from '@/lib/page-context';
import { catalogueQuery, PRODUCT_SEARCH_LIMITS } from '@/server/marketplace';
import { pageContext, pageHref, type PageParams } from '@/server/page-context';
import { hasSellerRole } from '@/server/portal-nav';
import { provincePageEnabled } from '@/server/province';
import { sellerProductFilter, type SellerOfferFilters } from '@/server/seller-offers';
import type { WebSession } from '@/server/session';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { canActAsSupplier, supplierActor } from '@/server/supplier-commands';
import { focusToken, mintReviewSelection, offerFocus, readFocusToken } from './stock-focus';

const MAX_OFFER_CURSORS = 16;
const OFFER_HISTORY_SECONDS = 55 * 60;

type CatalogueOrigin = { returnQ: string; returnLimit: string | undefined };
export type OfferListParams = SellerOfferFilters & Partial<CatalogueOrigin>;

// Keep the API cursor separate. Only deeper links need a trail, scoped to this
// seller's exact list without copying search text into the signed payload.
const offerHistory = z.strictObject({
  cursors: z
    .array(sellerProductFilter.unwrap())
    .min(1)
    .max(MAX_OFFER_CURSORS)
    .refine((ids) => new Set(ids).size === ids.length),
  truncated: z.boolean(),
});

function historyPurpose(filters: OfferListParams): string {
  return `seller-offer-history:${JSON.stringify(filters)}`;
}

export function offerPosition(
  session: WebSession,
  filters: OfferListParams,
  { history, cursor }: PageParams,
): z.infer<typeof offerHistory> | null {
  if (history === undefined) {
    return { cursors: typeof cursor === 'string' ? [cursor] : [], truncated: false };
  }
  const position = verifyPayload(session, historyPurpose(filters), history, offerHistory);
  return position?.cursors.at(-1) === cursor ? position : null;
}

export function offerPageHref(
  session: WebSession,
  filters: OfferListParams,
  cursors: readonly string[],
  truncated: boolean,
): string {
  const history =
    cursors.length > 1 || truncated
      ? signPayload(
          session,
          historyPurpose(filters),
          {
            cursors: cursors.slice(-MAX_OFFER_CURSORS),
            truncated: truncated || cursors.length > MAX_OFFER_CURSORS,
          },
          OFFER_HISTORY_SECONDS,
        )
      : undefined;
  return pageHref(session, SELLER_OFFERS, { ...filters, cursor: cursors.at(-1), history });
}

export function catalogueLimit(
  raw: PageParams[string],
): (typeof PRODUCT_SEARCH_LIMITS)[number] | undefined {
  return PRODUCT_SEARCH_LIMITS.find((value) => String(value) === raw);
}

export function catalogueOrigin(params: PageParams): CatalogueOrigin | undefined {
  if (params.q !== undefined || params.limit !== undefined) return undefined;
  const query = catalogueQuery.safeParse(params.returnQ);
  const limit = catalogueLimit(params.returnLimit);
  if (!query.success || (params.returnLimit !== undefined && limit === undefined)) return undefined;
  return { returnQ: query.data, returnLimit: limit?.toString() };
}

// Only the applied worklist or one verified offer may cross the standing review.
// Neither a return URL nor a save acknowledgement belongs in that selection.
const listSelection = z.strictObject({
  filters: offerFocus.shape.filters
    .extend({
      returnQ: catalogueQuery.optional(),
      returnLimit: z
        .string()
        .refine((value) => catalogueLimit(value) !== undefined)
        .optional(),
    })
    .refine(({ productId, returnQ, returnLimit }) =>
      returnQ === undefined ? returnLimit === undefined : productId !== undefined,
    ),
  position: offerHistory.optional(),
});
const offerSelection = z.union([listSelection, offerFocus]);
export type OfferSelection = z.infer<typeof offerSelection>;
const offerOrigin = z.strictObject({ fromOffers: z.string() });
type OfferOrigin = z.infer<typeof offerOrigin>;

function standingPurpose(supplierId: string): string {
  return `supplier-offers-review:${supplierId}`;
}

// signed-payload.ts rejects longer tokens. With two long searches and a full
// trail of cursors, retain the current page and mark the older trail truncated.
const MAX_SIGNED_TOKEN_LENGTH = 4096;

export function supplierOfferOrigin(
  session: WebSession,
  supplierId: string,
  selection: OfferSelection,
): OfferOrigin | undefined {
  const value = offerSelection.safeParse(selection).data;
  if (!value) return undefined;
  if (!('offerId' in value) && !value.position && !Object.values(value.filters).some(Boolean))
    return undefined;
  const purpose = standingPurpose(supplierId);
  let fromOffers = focusToken(session, purpose, value);
  if (fromOffers.length > MAX_SIGNED_TOKEN_LENGTH && 'position' in value && value.position) {
    fromOffers = focusToken(session, purpose, {
      filters: value.filters,
      position: { cursors: value.position.cursors.slice(-1), truncated: true },
    });
  }
  return fromOffers.length <= MAX_SIGNED_TOKEN_LENGTH ? { fromOffers } : undefined;
}

export function supplierOffersReturn(
  session: WebSession,
  query: PageParams,
  supplierId: string,
): { href: string; origin?: OfferOrigin } | undefined {
  const actor = supplierActor(session);
  if (
    !actor?.organizationId ||
    !hasSellerRole(actor.roles) ||
    !canActAsSupplier(actor, actor.organizationId) ||
    !provincePageEnabled(SELLER_OFFERS) ||
    !provincePageEnabled('/suppliers')
  )
    return undefined;

  // The unfiltered owner link carries just the organization tag.
  if (!Object.keys(query).length) {
    return {
      href: contextHref(
        pageContext(session),
        `${SELLER_OFFERS}#seller-offers`,
        {},
        { bindPath: true },
      ),
    };
  }
  const origin = offerOrigin.safeParse(query).data;
  if (!origin) return undefined;
  const value = readFocusToken(
    session,
    standingPurpose(supplierId),
    origin.fromOffers,
    offerSelection,
  );
  if (!value) return undefined;
  if ('offerId' in value) {
    // Re-read the selected offer even if the original visit followed a save.
    const focus = mintReviewSelection(session, value);
    return { href: pageHref(session, `${SELLER_OFFERS}#seller-offers`, { focus }), origin };
  }
  const { cursors, truncated } = value.position ?? { cursors: [], truncated: false };
  return {
    href: `${offerPageHref(session, value.filters, cursors, truncated)}#seller-offers`,
    origin,
  };
}
