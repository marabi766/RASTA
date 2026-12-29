import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalQuantity, PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';
import {
  catalogueCursor,
  catalogueQuery,
  OFFER_SORTS,
  PRODUCT_SEARCH_LIMITS,
} from '@/server/marketplace';
import type { PageParams } from '@/server/page-context';
import { canReadSuppliers } from '@/server/portal-nav';
import { sessionAuthority, type SessionTokens } from '@/server/session-organization';
import { PLATFORM_ROLES } from '@/server/supplier-commands';
import type { SupplierSummary } from '@/server/suppliers';
import { MAX_CATALOGUE_CATEGORY } from '../marketplace/MarketplaceScreen';
import { offerRowId } from '../marketplace/offer-snapshot';

export type SupplierRecordScope =
  | { readonly kind: 'PLATFORM' }
  | { readonly kind: 'ORGANIZATION'; readonly organizationId: string };

// Mirror assertSupplierReadable for navigation only. The detail route needs a
// tenant credential even for platform readers. Membership alone grants no link.
export function supplierRecordScope(session: SessionTokens): SupplierRecordScope | undefined {
  const viewer = sessionAuthority(session);
  if (!viewer?.organizationId || !canReadSuppliers(viewer.roles)) return undefined;
  return viewer.roles.some((role) => PLATFORM_ROLES.includes(role))
    ? { kind: 'PLATFORM' }
    : { kind: 'ORGANIZATION', organizationId: viewer.organizationId };
}

export function supplierRecordHref(
  scope: SupplierRecordScope | undefined,
  supplier: SupplierSummary,
): string | null {
  if (!scope || !supplier.organizationId) return null;
  if (scope.kind === 'ORGANIZATION' && scope.organizationId !== supplier.organizationId)
    return null;
  const id = supplier.id;
  if (!id?.trim() || id === '.' || id === '..') return null;
  return `/suppliers/${encodeURIComponent(id)}`;
}

// Match the product segments used for comparison links on order lines.
const PRODUCT_SEGMENT = /^PRD[_-][A-Za-z0-9_-]{1,60}$/;
const searchText = catalogueQuery.regex(/^\P{Cc}*$/u);
const sort = z.enum(OFFER_SORTS).optional();
const comparisonSchema = z
  .strictObject({
    fromProduct: z.string().regex(PRODUCT_SEGMENT),
    q: searchText.optional(),
    category: searchText.max(MAX_CATALOGUE_CATEGORY).optional(),
    sort,
    quantity: z
      .string()
      .refine(
        (value) =>
          value.length <= String(PLACE_ORDER_LIMITS.quantity.max).length &&
          canonicalQuantity(value) === value,
      )
      .optional(),
    limit: z
      .string()
      .refine((value) => PRODUCT_SEARCH_LIMITS.some((n) => String(n) === value))
      .optional(),
    cursor: catalogueCursor.optional(),
    offerSort: sort,
    fromOffer: z
      .string()
      .refine((id) => offerRowId(id) !== undefined)
      .optional(),
  })
  .refine(({ cursor, offerSort }) => offerSort === undefined || cursor !== undefined);

export type SupplierComparison = Readonly<z.infer<typeof comparisonSchema>>;

/** Project the same bounded selection on both legs. Never carry a destination URL. */
export function supplierComparison(params: PageParams): SupplierComparison | undefined {
  const selection = comparisonSchema.safeParse(params).data;
  // Never reuse a continuation after normalizing one of its search terms.
  if (!selection || selection.q !== params.q || selection.category !== params.category) {
    return undefined;
  }
  return selection;
}

/**
 * A fragment, never an order selection. Only a fresh row linked to the same
 * readable record has this target. Keep the supplier identifiers out of the
 * return URL and allow prices, versions and row positions to change.
 */
export function reviewedOfferTarget(
  context: string,
  supplier: Pick<SupplierSummary, 'id' | 'organizationId'>,
  productId: string,
  offerId: string,
): string {
  const identity = [context, productId, offerId, supplier.id, supplier.organizationId];
  return `reviewed-offer-${createHash('sha256').update(JSON.stringify(identity)).digest('base64url')}`;
}
