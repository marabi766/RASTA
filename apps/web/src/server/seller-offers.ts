import { ownValue } from '@/lib/own-key';
import { amountMinorSchema, currencySchema, money, plainText } from '@rasta/contracts';
import { z } from 'zod';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { toLatinDigits } from '@/lib/format';
import { signPayload, verifyPayload } from './signed-payload';
import { mintSubmissionId, isBoundSubmissionId } from './submission';
import { writeThroughGateway } from './write';
import type { ReadResult } from './assets';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { catalogueQuery } from './marketplace';
import type { Order } from './orders';
import { pageHref } from './page-context';
import type { WebSession } from './session';
import { sessionAuthority, tenantCredential } from './session-organization';

// Mirror the catalogue's read/write permission and auditor veto. The service authorizes every read.
const SELLER_ROLES = new Set(['SUPPLIER', 'ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN']);
const EDITABLE_STATUSES = new Set<SellerOffer['status']>(['DRAFT', 'PUBLISHED']);
const INITIAL_OFFER_VERSION = 1;
const MAX_DECLARED_QUANTITY = 10_000_000;
const MAX_LEAD_DAYS = 365;
const MAX_ID_LENGTH = 64;
const catalogueId = z
  .string()
  .max(MAX_ID_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/);

// A cancellation can restore units on top of the latest seller declaration.
const persistedQuantity = z.int32().nonnegative();
const sellerOffer = z.object({
  version: z.number().int().positive(),
  revision: z.iso.datetime({ precision: 3 }),
  id: catalogueId,
  productId: catalogueId,
  supplierOrganizationId: z.string(),
  status: z.enum(['DRAFT', 'PUBLISHED', 'SUSPENDED', 'WITHDRAWN']),
  unitPriceMinor: amountMinorSchema,
  currency: currencySchema,
  availableQuantity: persistedQuantity,
  minimumQuantity: z.number().int().min(1).max(MAX_DECLARED_QUANTITY),
  leadTimeDays: z.number().int().min(0).max(MAX_LEAD_DAYS),
});

export const sellerOfferFilter = z.enum([...sellerOffer.shape.status.options, 'LOW_STOCK']);
export const sellerProductFilter = catalogueId.optional();
const sellerOfferQuery = catalogueQuery.refine((value) => !/\p{Cc}/u.test(value)).optional();

export function parseSellerOfferQuery(value: unknown): z.ZodSafeParseResult<string | undefined> {
  const blank = typeof value === 'string' && !value.trim();
  return sellerOfferQuery.safeParse(blank ? undefined : value);
}

const MAX_PAGE_SIZE = 100;
// plainText trims display text. A SKU must agree exactly before that transform.
const exactSku = z
  .string()
  .max(MAX_ID_LENGTH)
  .refine((value) => value === value.trim() && !/\p{Cc}/u.test(value))
  .pipe(plainText().min(1));
const sellerProduct = z.object({
  id: catalogueId,
  name: catalogueQuery,
  sku: exactSku,
  status: z.literal('ACTIVE'),
});
const sellerPage = z
  .object({
    items: z.array(sellerOffer).max(MAX_PAGE_SIZE),
    products: z.array(sellerProduct).max(MAX_PAGE_SIZE).optional(),
    nextCursor: catalogueId.nullable(),
  })
  .refine(({ items, nextCursor }) => nextCursor === null || nextCursor === items.at(-1)?.id)
  .refine(({ items, products }) => {
    // Each product must belong to this page and have exactly one unambiguous label.
    const remaining = new Set(items.map(({ productId }) => productId));
    return !products || products.every(({ id }) => remaining.delete(id));
  });
export type SellerOffer = z.infer<typeof sellerOffer>;
export function isLowStock(offer: SellerOffer): boolean {
  return offer.status === 'PUBLISHED' && offer.availableQuantity < offer.minimumQuantity;
}

export type SellerProduct = z.infer<typeof sellerProduct>;
type SellerOffersResult =
  | Exclude<ReadResult<z.infer<typeof sellerPage>>, { kind: 'NOT_FOUND' }>
  | { kind: 'INVALID_CURSOR' }
  | { kind: 'INVALID_PRODUCT' }
  | { kind: 'INVALID_SEARCH' }
  | { kind: 'INVALID_STATUS' };

function sellerOrganization(session: WebSession): string | null {
  const authority = sessionAuthority(session);
  if (
    !authority?.organizationId ||
    authority.roles.includes('AUDITOR') ||
    !authority.roles.some((role) => SELLER_ROLES.has(role))
  ) {
    return null;
  }
  return authority.organizationId;
}

export function sellerOfferLinks(
  session: WebSession,
  order: Pick<Order, 'supplierOrganizationId' | 'buyerOrganizationId' | 'lines'>,
): ReadonlyMap<string, string> {
  const links = new Map<string, string>();
  const organizationId = sellerOrganization(session);
  if (
    !organizationId ||
    organizationId !== order.supplierOrganizationId ||
    organizationId === order.buyerOrganizationId
  )
    return links;

  // Keep historical identifiers readable without sending arbitrary text to search.
  for (const { offerId } of order.lines) {
    if (catalogueId.safeParse(offerId).success) {
      links.set(offerId, pageHref(session, '/marketplace/offers', { offerQ: offerId }));
    }
  }
  return links;
}

export async function listSellerOffers(
  session: WebSession,
  cursor?: string | string[],
  status?: string | string[],
  offerQ?: string | string[],
  productId?: string | string[],
): Promise<SellerOffersResult> {
  const organizationId = sellerOrganization(session);
  if (!organizationId) return { kind: 'FORBIDDEN' };

  const filter = sellerOfferFilter.optional().safeParse(status);
  if (!filter.success) return { kind: 'INVALID_STATUS' };
  const search = parseSellerOfferQuery(offerQ);
  if (!search.success) return { kind: 'INVALID_SEARCH' };
  const product = sellerProductFilter.safeParse(productId);
  if (!product.success) return { kind: 'INVALID_PRODUCT' };
  const anchor = catalogueId.optional().safeParse(cursor);
  if (!anchor.success) return { kind: 'INVALID_CURSOR' };
  const query = new URLSearchParams();
  if (filter.data) query.set('status', filter.data);
  if (search.data) query.set('q', search.data);
  if (product.data) query.set('productId', product.data);
  if (anchor.data) query.set('cursor', anchor.data);
  const searchParams = query.toString();
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/offers${searchParams ? `?${searchParams}` : ''}`,
      credential: tenantCredential(session),
    });

    // A mixed response must never become a partial list or an apparent empty catalogue.
    const parsed = sellerPage.safeParse(response.data);
    if (
      !parsed.success ||
      parsed.data.items.some(
        (offer) =>
          offer.supplierOrganizationId !== organizationId ||
          (product.data !== undefined && offer.productId !== product.data) ||
          (filter.data === 'LOW_STOCK'
            ? !isLowStock(offer)
            : filter.data !== undefined && offer.status !== filter.data) ||
          offer.id === anchor.data,
      ) ||
      new Set(parsed.data.items.map((offer) => offer.id)).size !== parsed.data.items.length
    ) {
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    }
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 400 && anchor.data) return { kind: 'INVALID_CURSOR' };
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}

export const OFFER_SAVED = 'SELLER_OFFER_SAVED';
const PURPOSE = 'seller-offer';
// Stay inside even the shortest marketplace retention (one hour), including transit.
const FORM_SECONDS = 55 * 60;
// An edit can move a row out of the results. Only list filters survive, never the cursor.
const sellerOfferFilters = z.strictObject({
  status: sellerOfferFilter.optional(),
  offerQ: sellerOfferQuery,
  productId: sellerProductFilter,
});
export type SellerOfferFilters = z.infer<typeof sellerOfferFilters>;

const SAVED_OFFER_PURPOSE = 'seller-offer-link';
const savedOfferLink = z.object({
  offerId: catalogueId,
  productId: catalogueId,
  filters: sellerOfferFilters,
});
type SavedOfferLink = z.infer<typeof savedOfferLink>;

export function readSavedOfferLink(session: WebSession, token: unknown): SavedOfferLink | null {
  if (!sellerOrganization(session)) return null;
  return verifyPayload(session, SAVED_OFFER_PURPOSE, token, savedOfferLink);
}

// The original focus link remains mandatory, so resuming never extends its lifetime.
const SAVED_OFFER_CURSOR_PURPOSE = 'seller-offer-link-cursor';
const savedOfferCursor = savedOfferLink.pick({ offerId: true, productId: true }).extend({
  cursor: catalogueId,
});

// Product names and SKUs can match every row. Bound each request, not the search.
const MAX_SELLER_OFFER_PAGES = 3;
export async function findSavedOffer(
  session: WebSession,
  { offerId, productId }: SavedOfferLink,
  resume?: unknown,
): Promise<SellerOffersResult | { kind: 'NOT_FOUND' } | { kind: 'MORE'; resume: string }> {
  let cursor: string | undefined;
  if (resume !== undefined) {
    const anchor = verifyPayload(session, SAVED_OFFER_CURSOR_PURPOSE, resume, savedOfferCursor);
    if (!anchor || anchor.offerId !== offerId || anchor.productId !== productId) {
      return { kind: 'FORBIDDEN' };
    }
    cursor = anchor.cursor;
  }
  const seen = new Set<string>();
  for (let page = 0; page < MAX_SELLER_OFFER_PAGES; page++) {
    if (cursor) seen.add(cursor);
    const result = await listSellerOffers(session, cursor, undefined, offerId, productId);
    if (result.kind !== 'OK') return result;
    if (result.data.items.some(({ id }) => seen.has(id))) return { kind: 'INVALID_CURSOR' };
    const offer = result.data.items.find((item) => item.id === offerId);
    if (offer) return { kind: 'OK', data: { ...result.data, items: [offer], nextCursor: null } };
    if (!result.data.nextCursor) return { kind: 'NOT_FOUND' };
    cursor = result.data.nextCursor;
  }
  return {
    kind: 'MORE',
    resume: signPayload(
      session,
      SAVED_OFFER_CURSOR_PURPOSE,
      { offerId, productId, cursor },
      FORM_SECONDS,
    ),
  };
}

const reviewedTerms = sellerOffer.pick({ unitPriceMinor: true, availableQuantity: true });
const baseline = z.object({
  submissionId: z.string(),
  offer: sellerOffer.nullable(),
  reviewed: reviewedTerms.optional(),
  // Keep the signed field name for outstanding low-stock forms and retries.
  worklist: sellerOfferFilters.optional(),
});

export function mintSellerForm(
  session: WebSession,
  offer: SellerOffer | null = null,
  filters?: SellerOfferFilters,
  reviewed?: z.infer<typeof reviewedTerms>,
): {
  submissionId: string;
  stamp: string;
} {
  const organizationId = sellerOrganization(session);
  if (!organizationId || (offer && offer.supplierOrganizationId !== organizationId)) {
    throw new Error('Invalid seller scope');
  }
  const submissionId = mintSubmissionId(session);
  return {
    submissionId,
    stamp: signPayload(
      session,
      PURPOSE,
      { submissionId, offer, worklist: filters, reviewed },
      FORM_SECONDS,
    ),
  };
}

const digits = z.string().trim().transform(toLatinDigits);
const count = digits.pipe(z.string().regex(/^\d{1,8}$/)).transform(Number);
const deliveryDays = count.pipe(sellerOffer.shape.leadTimeDays);
const fields = {
  unitPriceMinor: digits.pipe(amountMinorSchema.regex(/[1-9]/)),
  availableQuantity: count.pipe(persistedQuantity.max(MAX_DECLARED_QUANTITY)),
};
const creation = z.strictObject({
  ...fields,
  productId: z.string().trim().pipe(catalogueId),
  leadTimeDays: deliveryDays,
  minimumQuantity: count.pipe(sellerOffer.shape.minimumQuantity),
  publish: z.enum(['yes', 'no']),
});
const withdrawal = z.strictObject({ withdraw: z.literal('yes') });
const edit = (offer: SellerOffer) =>
  z.strictObject({
    ...fields,
    // Older signed edit forms omitted delivery. Keep their sparse retry body unchanged.
    leadTimeDays: deliveryDays.prefault(String(offer.leadTimeDays)),
    // Only the unchanged, signed quantity may exceed the cap. The PATCH omits it.
    availableQuantity: fields.availableQuantity.or(
      digits
        .pipe(z.literal(String(offer.availableQuantity)))
        .transform(() => offer.availableQuantity),
    ),
    publish: z.literal('yes').optional(),
  });
const metadata = new Set([CSRF_FIELD, SUBMISSION_FIELD, BASELINE_FIELD]);

export const MAX_SELLER_OFFER_EDITS = MAX_PAGE_SIZE;
const MAX_REVIEW_CELL = 30; // Decimal digits accepted by amountMinorSchema.
const reviewCell = z.string().max(MAX_REVIEW_CELL);
const reviewRow = z
  .strictObject({
    sku: exactSku,
    offerId: catalogueId,
    unitPriceMinor: reviewCell.pipe(fields.unitPriceMinor).optional(),
    availableQuantity: reviewCell.pipe(fields.availableQuantity).optional(),
  })
  .refine((row) => row.unitPriceMinor !== undefined || row.availableQuantity !== undefined);
const reviewKeys = z.object({
  sku: reviewRow.shape.sku.optional().catch(undefined),
  offerId: catalogueId.optional().catch(undefined),
});
export type SellerOfferEditRow = z.input<typeof reviewRow>;

type SellerOfferEdit =
  | { kind: 'READY'; form: FormData }
  | {
      kind:
        | 'INVALID'
        | 'DUPLICATE_SKU'
        | 'DUPLICATE_OFFER'
        | 'AMBIGUOUS_SKU'
        | 'NOT_FOUND'
        | 'NOT_EDITABLE'
        | 'UNCHANGED';
    };
type ReviewFailure = Exclude<SellerOffersResult, { kind: 'OK' }> | { kind: 'INCOMPLETE' };

// Even a malformed row can repeat a SKU or ID. Never pick a winner by row order.
function checkReviewRows(rows: readonly unknown[]) {
  const skus = new Map<string, number>();
  const ids = new Map<string, number>();
  const parsed = Array.from(rows, (row) => {
    const result = reviewRow.safeParse(row);
    const keys = result.data ?? reviewKeys.safeParse(row).data;
    if (keys?.sku) skus.set(keys.sku, (skus.get(keys.sku) ?? 0) + 1);
    if (keys?.offerId) ids.set(keys.offerId, (ids.get(keys.offerId) ?? 0) + 1);
    return result;
  });
  return parsed.map((row) => {
    if (!row.success) return { kind: 'INVALID' } as const;
    if (skus.get(row.data.sku) !== 1) return { kind: 'DUPLICATE_SKU' } as const;
    if (ids.get(row.data.offerId) !== 1) return { kind: 'DUPLICATE_OFFER' } as const;
    return { kind: 'MATCH', data: row.data } as const;
  });
}

// Search also matches names and partial SKUs. Only a complete seller list can rule
// out a second offer with the same SKU, including one on a later page.
async function reviewCatalogue(
  session: WebSession,
): Promise<ReviewFailure | { kind: 'OK'; offers: Map<string, SellerOffer | null> }> {
  const offers = new Map<string, SellerOffer | null>();
  const ids = new Set<string>();
  const labels = new Map<string, string | undefined>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_SELLER_OFFER_PAGES; page++) {
    const result = await listSellerOffers(session, cursor);
    if (result.kind !== 'OK') return result;
    const skus = new Map(result.data.products?.map(({ id, sku }) => [id, sku]));
    for (const offer of result.data.items) {
      const sku = skus.get(offer.productId);
      if (
        ids.has(offer.id) ||
        (labels.has(offer.productId) && labels.get(offer.productId) !== sku)
      ) {
        return { kind: 'INCOMPLETE' };
      }
      ids.add(offer.id);
      labels.set(offer.productId, sku);
      if (sku) offers.set(sku, offers.has(sku) ? null : offer);
    }
    if (!result.data.nextCursor) return { kind: 'OK', offers };
    cursor = result.data.nextCursor;
  }
  return { kind: 'INCOMPLETE' };
}

/** One result per input row, in order. Only the existing CSRF-checked action may submit a form. */
export async function prepareSellerOfferEdits(
  session: WebSession,
  rows: unknown,
): Promise<ReviewFailure | { kind: 'INVALID_BATCH' } | { kind: 'OK'; rows: SellerOfferEdit[] }> {
  if (!sellerOrganization(session)) return { kind: 'FORBIDDEN' };
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_SELLER_OFFER_EDITS)
    return { kind: 'INVALID_BATCH' };

  const checked = checkReviewRows(rows);
  if (checked.every((row) => row.kind !== 'MATCH')) return { kind: 'OK', rows: checked };
  const catalogue = await reviewCatalogue(session);
  if (catalogue.kind !== 'OK') return catalogue;
  const edits = checked.map((row): SellerOfferEdit => {
    if (row.kind !== 'MATCH') return row;
    const { sku, offerId, unitPriceMinor, availableQuantity } = row.data;
    const match = catalogue.offers.get(sku);
    if (match === null) return { kind: 'AMBIGUOUS_SKU' };
    if (!match || match.id !== offerId) return { kind: 'NOT_FOUND' };
    // Match the save command's canonical rials even for a quantity-only change.
    const offer = { ...match, unitPriceMinor: money(match.unitPriceMinor).amountMinor };
    if (!EDITABLE_STATUSES.has(offer.status) || offer.unitPriceMinor === '0')
      return { kind: 'NOT_EDITABLE' };
    const reviewed = {
      unitPriceMinor:
        unitPriceMinor === undefined ? offer.unitPriceMinor : money(unitPriceMinor).amountMinor,
      availableQuantity: availableQuantity ?? offer.availableQuantity,
    };
    if (
      reviewed.unitPriceMinor === offer.unitPriceMinor &&
      reviewed.availableQuantity === offer.availableQuantity
    )
      return { kind: 'UNCHANGED' };
    const { submissionId, stamp } = mintSellerForm(session, offer, undefined, reviewed);
    const form = new FormData();
    form.set(CSRF_FIELD, session.csrfToken);
    form.set(SUBMISSION_FIELD, submissionId);
    form.set(BASELINE_FIELD, stamp);
    form.set('unitPriceMinor', reviewed.unitPriceMinor);
    form.set('availableQuantity', String(reviewed.availableQuantity));
    return { kind: 'READY', form };
  });
  return { kind: 'OK', rows: edits };
}

type SaveResult =
  | { kind: 'SAVED'; offerId: string; filters: SellerOfferFilters; linkToken: string }
  | { kind: 'INVALID' | 'STALE' | 'UNCHANGED' | 'FORBIDDEN' | 'UNAVAILABLE' }
  | { kind: 'UNCONFIRMED'; correlationId: string; values: string; publish?: boolean };

export async function saveSellerOffer(
  session: WebSession,
  form: FormData,
  retryValues?: string,
): Promise<SaveResult> {
  const organizationId = sellerOrganization(session);
  if (!organizationId) return { kind: 'FORBIDDEN' };
  const submissionId = form.get(SUBMISSION_FIELD);
  const drawn = verifyPayload(session, PURPOSE, form.get(BASELINE_FIELD), baseline);
  if (!drawn || !isBoundSubmissionId(submissionId, session) || drawn.submissionId !== submissionId)
    return { kind: 'STALE' };
  const { offer } = drawn;
  if (
    offer &&
    (offer.supplierOrganizationId !== organizationId || !EDITABLE_STATUSES.has(offer.status))
  )
    return { kind: 'FORBIDDEN' };

  const entries = new Map<string, FormDataEntryValue>();
  for (const [name, value] of form) {
    if (name.startsWith('$ACTION_')) continue;
    if (entries.has(name)) return { kind: 'INVALID' };
    entries.set(name, value);
  }
  for (const name of metadata) entries.delete(name);
  // Reviewed forms authorize exactly their two signed terms, never visibility or delivery changes.
  if (drawn.reviewed) {
    const terms = Object.entries(drawn.reviewed);
    if (
      !offer ||
      entries.size !== terms.length ||
      terms.some(([key, value]) => entries.get(key) !== String(value))
    )
      return { kind: 'INVALID' };
  }
  const input = Object.fromEntries(entries);
  let body: Record<string, string | number | boolean>;
  if (offer && entries.has('withdraw')) {
    // Withdrawal changes visibility only. Never combine it with edits or a client revision.
    if (offer.status !== 'PUBLISHED' || !withdrawal.safeParse(input).success)
      return { kind: 'INVALID' };
    body = { status: 'DRAFT', expectedRevision: offer.revision };
  } else if (offer) {
    const parsed = edit(offer).safeParse(input);
    if (!parsed.success) return { kind: 'INVALID' };
    const { availableQuantity, leadTimeDays, publish } = parsed.data;
    const unitPriceMinor = money(parsed.data.unitPriceMinor).amountMinor;
    if (publish && offer.status !== 'DRAFT') return { kind: 'INVALID' };
    // Diff against the signed snapshot so a quantity-only edit cannot reset a newer price.
    body = {
      ...(unitPriceMinor !== offer.unitPriceMinor ? { unitPriceMinor } : {}),
      ...(availableQuantity !== offer.availableQuantity ? { availableQuantity } : {}),
      ...(leadTimeDays !== offer.leadTimeDays ? { leadTimeDays } : {}),
      ...(publish ? { status: 'PUBLISHED' } : {}),
    };
    if (!Object.keys(body).length) return { kind: 'UNCHANGED' };
    // Only the signed baseline can supply the revision, including on retries.
    body.expectedRevision = offer.revision;
    if (body.unitPriceMinor !== undefined || body.leadTimeDays !== undefined) {
      body.expectedVersion = offer.version;
    }
  } else {
    const parsed = creation.safeParse(input);
    if (!parsed.success) return { kind: 'INVALID' };
    const { publish, ...terms } = parsed.data;
    const price = money(terms.unitPriceMinor);
    body = {
      ...terms,
      unitPriceMinor: price.amountMinor,
      currency: price.currency,
      publish: publish === 'yes',
    };
  }

  const values = JSON.stringify(body);
  if (retryValues !== undefined && retryValues !== values) return { kind: 'STALE' };
  // A sparse PATCH still needs confirmation of the terms the seller reviewed.
  const expected = offer
    ? {
        unitPriceMinor: offer.unitPriceMinor,
        currency: offer.currency,
        availableQuantity: offer.availableQuantity,
        minimumQuantity: offer.minimumQuantity,
        leadTimeDays: offer.leadTimeDays,
        status: offer.status,
        ...body,
      }
    : body;
  const result = await writeThroughGateway(session, {
    path: offer ? `/v1/offers/${offer.id}` : '/v1/offers',
    method: offer ? 'PATCH' : 'POST',
    submissionId,
    body,
    mapping: {
      paths: { expectedRevision: 'snapshot', expectedVersion: 'snapshot' },
      byDetailCode: {
        OFFER_REVISION_STALE: 'پیشنهاد تغییر کرده است.',
        OFFER_VERSION_STALE: 'شرایط پیشنهاد تغییر کرده است.',
      },
    },
    schema: sellerOffer.refine(
      (saved) =>
        saved.supplierOrganizationId === organizationId &&
        (offer
          ? saved.id === offer.id &&
            saved.productId === offer.productId &&
            saved.version === offer.version + (body.expectedVersion === undefined ? 0 : 1) &&
            saved.revision > offer.revision
          : saved.status === (body.publish ? 'PUBLISHED' : 'DRAFT') &&
            saved.version === INITIAL_OFFER_VERSION) &&
        Object.entries(expected).every(
          ([key, value]) =>
            key === 'publish' ||
            key === 'expectedRevision' ||
            key === 'expectedVersion' ||
            ownValue<unknown>(saved, key) === value,
        ),
    ),
  });
  switch (result.kind) {
    case 'CREATED': {
      const { id: offerId, productId } = result.data;
      const filters = drawn.worklist ?? {};
      const linkToken = signPayload(
        session,
        SAVED_OFFER_PURPOSE,
        { offerId, productId, filters },
        FORM_SECONDS,
      );
      return { kind: 'SAVED', offerId, filters, linkToken };
    }
    case 'UNKNOWN_OUTCOME':
    case 'IN_PROGRESS':
      return {
        kind: 'UNCONFIRMED',
        correlationId: result.correlationId,
        values,
        ...(offer ? {} : { publish: body.publish === true }),
      };
    case 'NOT_FOUND':
    case 'FORBIDDEN':
      return { kind: 'FORBIDDEN' };
    case 'INVALID':
      return result.fieldErrors.snapshot ? { kind: 'STALE' } : { kind: 'INVALID' };
    case 'UNAVAILABLE':
      return { kind: 'UNAVAILABLE' };
  }
}
