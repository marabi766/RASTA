import { z } from 'zod';
import { amountMinorSchema, currencySchema, plainText, numberInput } from '@rasta/contracts';
import { MAX_ORDER_LINE_QUANTITY } from '../order/dto';

/**
 * Catalogue request and response shapes.
 *
 * `sort` deliberately has no `RATING`. Supplier performance scoring belongs to
 * supplier-service, which does not exist; accepting the value and ordering by
 * something else would tell a client its ordering had been applied when it had
 * not (ADR-042 § 2, ADR-041).
 */

export const createProductSchema = z
  .object({
    sku: plainText().min(1).max(64),
    name: plainText().min(1).max(200),
    description: plainText().max(2000).optional(),
    category: plainText().min(1).max(100),
    kind: z.enum(['GOOD', 'SERVICE']).prefault('GOOD'),
    /** Free text from the defining organization: "عدد", "لیتر", "ساعت". */
    unit: plainText().min(1).max(32),
  })
  .strict();

export type CreateProductDto = z.infer<typeof createProductSchema>;

const offerPriceSchema = amountMinorSchema
  .regex(/[1-9]/, 'Offer price must be positive')
  .describe('Positive integer price in minor units. Leading zeros are allowed.');

// Releasing reservations can raise the stored Int above the seller declaration limit.
const MAX_DECLARED_QUANTITY = 10_000_000;
const MAX_STORED_QUANTITY = 2_147_483_647;
const quantity = z.number().int().min(0);
const persistedQuantity = quantity.max(MAX_STORED_QUANTITY);
const declaredQuantity = quantity.max(MAX_DECLARED_QUANTITY);

export const createOfferSchema = z
  .object({
    productId: z.string().trim().min(1).max(64),
    /** Minor units as a string, never a JSON number (ADR-022). */
    unitPriceMinor: offerPriceSchema,
    currency: currencySchema.prefault('IRR'),
    /**
     * What the supplier says it can supply.
     *
     * **Not** warehouse stock. inventory-service owns that and does not exist;
     * this number is the supplier's own declaration and the API says so
     * (ADR-041 § 2).
     */
    availableQuantity: declaredQuantity,
    leadTimeDays: z.number().int().min(0).max(365),
    minimumQuantity: z.number().int().min(1).max(MAX_DECLARED_QUANTITY).prefault(1),
    /** Publish immediately, or leave as a draft the supplier can review. */
    publish: z.boolean().prefault(false),
  })
  .strict();

export type CreateOfferDto = z.infer<typeof createOfferSchema>;

// Offer.updatedAt is stored in UTC with millisecond precision.
const offerRevision = z.iso.datetime({ precision: 3 });

export const updateOfferSchema = z
  .object({
    unitPriceMinor: offerPriceSchema.optional(),
    expectedRevision: offerRevision.optional(),
    expectedVersion: z.number().int().min(1).optional(),
    availableQuantity: declaredQuantity.optional(),
    leadTimeDays: z.number().int().min(0).max(365).optional(),
    status: z.enum(['DRAFT', 'PUBLISHED', 'SUSPENDED', 'WITHDRAWN']).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.expectedRevision !== undefined ||
      (value.unitPriceMinor === undefined &&
        value.leadTimeDays === undefined &&
        value.availableQuantity === undefined &&
        value.status !== 'PUBLISHED' &&
        value.status !== 'DRAFT'),
    {
      path: ['expectedRevision'],
      message:
        'Stock, price, delivery and changes to DRAFT or PUBLISHED require the current offer revision',
    },
  )
  .refine(
    (value) =>
      value.expectedVersion !== undefined ||
      (value.unitPriceMinor === undefined && value.leadTimeDays === undefined),
    {
      path: ['expectedVersion'],
      message: 'Price and delivery edits require the offer version you read',
    },
  )
  .refine(
    ({ unitPriceMinor, availableQuantity, leadTimeDays, status }) =>
      [unitPriceMinor, availableQuantity, leadTimeDays, status].some(
        (value) => value !== undefined,
      ),
    { message: 'At least one field must change' },
  );

export type UpdateOfferPriceDto = z.infer<typeof updateOfferSchema>;

const MAX_OWN_OFFERS = 100;
const MAX_CATALOGUE_QUERY = 200;
const catalogueId = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
export const listOwnOffersQuerySchema = z
  .object({
    status: z.enum(['DRAFT', 'PUBLISHED', 'SUSPENDED', 'WITHDRAWN', 'LOW_STOCK']).optional(),
    q: plainText()
      .min(1)
      .max(MAX_CATALOGUE_QUERY)
      .refine((value) => !/\p{Cc}/u.test(value))
      .optional(),
    productId: catalogueId.optional(),
    cursor: catalogueId.optional(),
    limit: numberInput(z.number().int().min(1).max(MAX_OWN_OFFERS)).prefault(MAX_OWN_OFFERS),
  })
  .strict();
export type ListOwnOffersQuery = z.infer<typeof listOwnOffersQuerySchema>;

const MAX_SEARCH_PRODUCTS = 100;
const searchCursor = z.string().regex(/^[A-Za-z0-9_-]{1,64}\.[a-f0-9]{64}$/);

export const comparisonOffersQuerySchema = z
  .object({
    /** Free text, matched against the trigram index (ADR-042). */
    q: z.string().trim().min(1).max(MAX_CATALOGUE_QUERY).optional(),
    category: z.string().trim().min(1).max(100).optional(),
    sort: z.enum(['PRICE_ASC', 'PRICE_DESC', 'LEAD_TIME_ASC']).prefault('PRICE_ASC'),
    quantity: numberInput(z.number().int().min(1).max(MAX_ORDER_LINE_QUANTITY)).optional(),
    limit: numberInput(z.number().int().min(1).max(MAX_SEARCH_PRODUCTS)).prefault(25),
  })
  .strict();

export type ComparisonOffersQuery = z.infer<typeof comparisonOffersQuerySchema>;
export const searchProductsQuerySchema = comparisonOffersQuerySchema.extend({
  cursor: searchCursor.optional(),
});
export type SearchProductsQuery = z.infer<typeof searchProductsQuerySchema>;

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

const offerViewSchema = z.object({
  id: catalogueId,
  productId: z.string(),
  supplierOrganizationId: z.string(),
  unitPriceMinor: amountMinorSchema,
  currency: z.string(),
  availableQuantity: persistedQuantity,
  leadTimeDays: z.number().int(),
  minimumQuantity: z.number().int(),
  status: z.string(),
  version: z.number().int(),
  // Seller reads and immutable write receipts never carry live standing.
  supplierQualification: z.literal('UNAVAILABLE'),
});
// Buyer comparisons disclose only a positive current GOODS_SUPPLY check.
const comparisonOfferSchema = offerViewSchema.extend({
  supplierQualification: z.enum(['QUALIFIED', 'UNAVAILABLE']),
});
export type OfferView = z.infer<typeof comparisonOfferSchema>;
export const comparisonPageSchema = z.object({ items: z.array(comparisonOfferSchema) });

export const sellerOfferSchema = offerViewSchema.extend({ revision: offerRevision });
export type SellerOfferView = z.infer<typeof sellerOfferSchema>;

// Completed keys contain the canonical write result. Never apply request defaults
// to missing receipt fields or return undeclared columns from the stored JSON.
export const sellerOfferReceiptSchema = sellerOfferSchema.extend({
  leadTimeDays: createOfferSchema.shape.leadTimeDays,
  minimumQuantity: createOfferSchema.shape.minimumQuantity.unwrap(),
  status: updateOfferSchema.shape.status.unwrap(),
  version: z.number().int().positive(),
});

const sellerProductSchema = z.object({
  id: catalogueId,
  name: createProductSchema.shape.name,
  sku: createProductSchema.shape.sku,
  status: z.literal('ACTIVE'),
});
export type SellerProduct = z.infer<typeof sellerProductSchema>;

export const ownOffersPageSchema = z.object({
  items: z.array(sellerOfferSchema).max(MAX_OWN_OFFERS),
  products: z.array(sellerProductSchema).max(MAX_OWN_OFFERS).optional(),
  nextCursor: catalogueId.nullable(),
});
export type OwnOffersPage = z.infer<typeof ownOffersPageSchema>;

export const productReceiptSchema = z.object({
  id: z.string().min(1),
  sku: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  category: z.string(),
  kind: z.string(),
  unit: z.string(),
  status: z.string(),
});

export const cataloguePageSchema = z.object({
  items: z
    .array(productReceiptSchema.extend({ offers: z.array(comparisonOfferSchema) }))
    .max(MAX_SEARCH_PRODUCTS),
  nextCursor: searchCursor.nullable(),
});
export type CataloguePage = z.infer<typeof cataloguePageSchema>;

export interface ProductView {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  category: string;
  kind: string;
  unit: string;
  status: string;
  offers?: OfferView[];
}
