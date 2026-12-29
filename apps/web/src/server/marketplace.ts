import { randomUUID } from 'node:crypto';
import { ID_PREFIXES, numberInput, plainText, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { PLACE_ORDER_LIMITS } from '../lib/place-order-fields';
import { callGateway, GatewayOutcomeUnknownError, GatewayRequestError } from './gateway';
import { tenantCredential } from './session-organization';
import { webServerEnv } from './env';
import type { WebSession } from './session';
import type { ReadResult } from './assets';

/**
 * Reading the marketplace catalogue through the gateway (ADR-058 § 3, ADR-059
 * § 3).
 *
 * Read-only, matching `docs/16`'s page map for `PROCUREMENT_USER`: search and
 * compare, never list-your-own-offers or publish — those are `SUPPLIER`
 * actions this portal does not reach from here.
 *
 * Only QUALIFIED confirms current GOODS_SUPPLY eligibility for a buyer.
 * Keep other values visible for comparison without advertising their terms.
 */

export const OFFER_SORTS = ['PRICE_ASC', 'PRICE_DESC', 'LEAD_TIME_ASC'] as const;
export const PRODUCT_SEARCH_LIMITS = [25, 50, 100] as const;
const DEFAULT_SEARCH_LIMIT = PRODUCT_SEARCH_LIMITS[0];
const catalogueQuantity = numberInput(
  z.number().int().min(1).max(PLACE_ORDER_LIMITS.quantity.max),
).optional();

const offerSchema = z.object({
  id: z.string(),
  productId: z.string(),
  supplierOrganizationId: z.string(),
  unitPriceMinor: z.string(),
  currency: z.string(),
  availableQuantity: z.number().int(),
  leadTimeDays: z.number().int(),
  minimumQuantity: z.number().int(),
  /** Which repricing this is (D-156): an order names it and is placed only at it. */
  version: z.number().int().min(1),
  supplierQualification: z.string(),
});

export type Offer = z.infer<typeof offerSchema>;

const productSchema = z.object({
  id: z.string(),
  sku: z.string(),
  name: z.string(),
  description: z.string().nullable().prefault(null),
  category: z.string(),
  kind: z.string(),
  unit: z.string(),
  // Includes unavailable comparisons. Only qualified, orderable offers set the starting price.
  offers: z.array(offerSchema).prefault([]),
});

export type Product = z.infer<typeof productSchema>;

// Only the marketplace service can check membership in the caller's current search.
export const catalogueCursor = z.string().regex(/^[A-Za-z0-9_-]{1,64}\.[a-f0-9]{64}$/);

function productPageSchema(limit: number, cursor?: string) {
  const anchor = cursor?.split('.')[0];
  return z
    .object({
      items: z.array(productSchema).max(limit),
      // Older gateways can still answer the initial, cursorless search.
      nextCursor: catalogueCursor.nullable().optional(),
    })
    .refine(({ items, nextCursor }) => {
      const ids = new Set(items.map(({ id }) => id));
      if (ids.size !== items.length) return false;
      if (anchor !== undefined && (ids.has(anchor) || nextCursor === undefined)) return false;
      return (
        nextCursor == null ||
        (items.length === limit && nextCursor.split('.')[0] === items.at(-1)?.id)
      );
    });
}

export type ProductPage = z.infer<ReturnType<typeof productPageSchema>>;

export const MAX_CATALOGUE_QUERY = 200;
export const catalogueQuery = plainText().min(1).max(MAX_CATALOGUE_QUERY);

const productIdentifier = seedIdSchema(ID_PREFIXES.product);
// Only send selection fields to the seller's client form, never the comparison offers.
const catalogueChoice = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  sku: plainText().min(1).max(64),
  name: plainText().min(1).max(200),
  category: plainText().min(1).max(100),
  unit: plainText().min(1).max(32),
});
export type CatalogueChoice = z.infer<typeof catalogueChoice>;
function catalogueChoices(limit: number) {
  return z.object({
    items: z
      .array(catalogueChoice)
      .max(limit)
      .refine((items) => new Set(items.map(({ id }) => id)).size === items.length),
  });
}

const offersPageSchema = z.object({
  items: z.array(offerSchema),
});

export type OffersPage = z.infer<typeof offersPageSchema>;

// Re-exported so a screen needs one import for both this module's results and
// `assets.ts`'s — the shape is identical, and only one module should define it.
export type { ReadResult };

async function read<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  schema: S,
  options?: { readonly unreadableBodyIsMalformed: boolean },
): Promise<ReadResult<z.infer<S>>> {
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: tenantCredential(session),
    });

    const parsed = schema.safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    // Buyer search offers retry on a real 502. The gateway also uses 502
    // for an unreadable 2xx, which is an invalid catalogue page.
    if (
      options?.unreadableBodyIsMalformed &&
      error instanceof GatewayOutcomeUnknownError &&
      error.reason === 'UNREADABLE_BODY'
    ) {
      return { kind: 'MALFORMED', correlationId: error.correlationId };
    }
    if (error instanceof GatewayRequestError) {
      if (error.status === 403) return { kind: 'FORBIDDEN' };
      if (error.status === 404) return { kind: 'NOT_FOUND' };
      return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
    }
    throw error;
  }
}

export interface ProductSearchQuery {
  readonly q?: string;
  readonly category?: string;
  readonly sort?: (typeof OFFER_SORTS)[number];
  /** Order links carry decimal text. Forward only a validated count to the API. */
  readonly quantity?: string | number;
  readonly limit?: (typeof PRODUCT_SEARCH_LIMITS)[number];
}

/** A continuation belongs to one search and must be cleared when filters change. */
export interface ProductSearchRequest extends ProductSearchQuery {
  readonly cursor?: string;
}

function productSearchPath(query: ProductSearchRequest): string {
  const params = new URLSearchParams();
  if (query.q) params.set('q', query.q);
  if (query.category) params.set('category', query.category);
  if (query.sort) params.set('sort', query.sort);
  if (query.quantity !== undefined) params.set('quantity', String(query.quantity));
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor !== undefined) params.set('cursor', query.cursor);
  const search = params.toString();

  return `/v1/products${search ? `?${search}` : ''}`;
}

export function searchProducts(
  session: WebSession,
  query: ProductSearchRequest = {},
): Promise<ReadResult<ProductPage>> {
  const quantity = catalogueQuantity.safeParse(query.quantity);
  if (
    !quantity.success ||
    (query.cursor !== undefined && !catalogueCursor.safeParse(query.cursor).success)
  ) {
    return Promise.resolve({ kind: 'UNAVAILABLE', status: 400, correlationId: randomUUID() });
  }
  return read(
    session,
    productSearchPath({ ...query, quantity: quantity.data }),
    productPageSchema(query.limit ?? DEFAULT_SEARCH_LIMIT, query.cursor),
    { unreadableBodyIsMalformed: true },
  );
}

export async function searchCatalogueChoices(
  session: WebSession,
  q: string,
  limit?: ProductSearchQuery['limit'],
): Promise<ReadResult<{ items: CatalogueChoice[] }>> {
  const result = await read(
    session,
    productSearchPath({ q, limit }),
    catalogueChoices(limit ?? DEFAULT_SEARCH_LIMIT),
  );
  // A published SKU may match the ID of a product awaiting its first offer.
  if (
    result.kind !== 'OK' ||
    !productIdentifier.safeParse(q).success ||
    result.data.items.some(({ id }) => id === q)
  ) {
    return result;
  }
  const exact = await read(
    session,
    `/v1/products/${encodeURIComponent(q)}`,
    catalogueChoice.refine(({ id }) => id === q),
  );
  if (exact.kind === 'NOT_FOUND') return result;
  if (exact.kind !== 'OK') return exact;
  return { kind: 'OK', data: { items: [exact.data, ...result.data.items] } };
}

export function fetchProduct(session: WebSession, productId: string): Promise<ReadResult<Product>> {
  // The id goes in a path segment, so it is encoded rather than interpolated,
  // matching every other domain read in this portal.
  return read(session, `/v1/products/${encodeURIComponent(productId)}`, productSchema);
}

export function fetchOffers(
  session: WebSession,
  productId: string,
  sort?: (typeof OFFER_SORTS)[number],
  quantity?: ProductSearchQuery['quantity'],
): Promise<ReadResult<OffersPage>> {
  const count = catalogueQuantity.safeParse(quantity);
  if (!count.success) {
    return Promise.resolve({ kind: 'UNAVAILABLE', status: 400, correlationId: randomUUID() });
  }
  const params = new URLSearchParams();
  if (sort) params.set('sort', sort);
  if (count.data !== undefined) params.set('quantity', String(count.data));
  const search = params.toString();

  return read(
    session,
    `/v1/products/${encodeURIComponent(productId)}/offers${search ? `?${search}` : ''}`,
    offersPageSchema,
  );
}
