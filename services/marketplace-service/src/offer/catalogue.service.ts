import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { RastaError, getContext, getOrganizationId, runUnscoped } from '@rasta/nest-common';
import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { Prisma } from '../generated/prisma';
import { type ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { EventPublisher, ID_PREFIX, newId } from '../events/publisher';
import { MARKETPLACE_EVENTS } from '../events/events';
import { assertNotAuditor, assertOfferOwner, hasPlatformScope } from '../access/access';
import { SERVICE_NAME } from '../config/env';
import { productSearchesTotal } from '../observability/metrics';
import { OrderSupplierStanding } from '../order/order-supplier-standing';
import { MAX_ORDER_LINE_QUANTITY } from '../order/dto';
import type {
  CataloguePage,
  CreateOfferDto,
  CreateProductDto,
  ListOwnOffersQuery,
  OfferView,
  OwnOffersPage,
  ProductView,
  SearchProductsQuery,
  SellerOfferView,
  SellerProduct,
  UpdateOfferPriceDto,
} from './dto';
import { isUniqueViolation } from '../shared/prisma-errors';
import { hashCallerRequest, invalidReplay, type RecordResponse } from '../shared/idempotency';

const MAX_CONCURRENT_STANDING_CHECKS = 6;

// Scope check only. No price, standing or search text travels in the cursor.
// The ranked query must still establish that the anchor is visible to this buyer.
function searchCursor(
  buyerOrganizationId: string,
  { q, category, sort, quantity }: SearchProductsQuery,
  productId: string,
): string {
  const scope = hashCallerRequest({
    purpose: 'catalogue-search-v1',
    buyerOrganizationId,
    q,
    category,
    sort,
    ...(quantity === undefined ? {} : { quantity }),
    productId,
  });
  return `${productId}.${scope}`;
}

function invalidSearchCursor(): RastaError {
  return RastaError.validation([{ path: 'cursor', message: 'cursor is not a row of this list' }]);
}

// Price history omits stock and status. Pin the entire seller view, including
// the assigned ID and revision, to the caller and validated request. The store
// binds this digest to the tenant, endpoint and key in the write transaction.
function offerReceiptId(
  dto: CreateOfferDto | UpdateOfferPriceDto,
  receipt: SellerOfferView,
): string {
  return hashCallerRequest({ dto, receipt });
}

function assertTargetOffer(
  row: { id: string; organizationId: string } | null,
  offerId: string,
): asserts row {
  if (!row) throw RastaError.notFound('Offer', offerId);
  if (row.id !== offerId || !row.organizationId) {
    throw RastaError.internal('Invalid offer identity');
  }
  assertOfferOwner(row);
}

async function insertPriceHistory(
  tx: ExtendedPrismaClient,
  offer: OfferRow,
  actor: string,
): Promise<void> {
  // Keep the verified quote independent of the object passed to the writer.
  // Only changedAt is assigned by the database.
  const expected = {
    id: newId(ID_PREFIX.priceHistory),
    organizationId: offer.organizationId,
    offerId: offer.id,
    version: offer.version,
    unitPriceMinor: offer.unitPriceMinor,
    currency: offer.currency,
    changedBy: actor,
  };
  const row = await tx.offerPriceHistory.create({ data: { ...expected } });
  if (
    !(row?.changedAt instanceof Date) ||
    !Number.isFinite(row.changedAt.getTime()) ||
    !isDeepStrictEqual({ ...row }, { ...expected, changedAt: row.changedAt })
  ) {
    throw RastaError.internal('Invalid offer price history');
  }
}

/**
 * Products and the offers made against them.
 *
 * The catalogue is the one place in this service where a tenant deliberately
 * reads another's rows: a marketplace where you can only see your own listings
 * is not a marketplace. Every such read is narrowed the same way — published
 * offers, catalogue columns only, never an order — and states its reason
 * (ADR-042 § 3).
 */
@Injectable()
export class CatalogueService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventPublisher,
    @Inject(OrderSupplierStanding)
    private readonly standing: Pick<OrderSupplierStanding, 'isEligible'>,
  ) {}

  // =========================================================================
  // Products
  // =========================================================================

  async createProduct(
    dto: CreateProductDto,
    record?: RecordResponse<ProductView>,
  ): Promise<ProductView> {
    assertNotAuditor();
    const organizationId = getOrganizationId();
    const actor = getContext().userId ?? SERVICE_NAME;

    const productId = newId(ID_PREFIX.product);

    try {
      // The product, its audit record and its idempotent response commit
      // together (AGENTS.md S-06, A-08; global audit L7-14; docs/06 § 6.8).
      return await this.prisma.transaction(async (tx) => {
        const data = {
          id: productId,
          organizationId,
          sku: dto.sku,
          name: dto.name,
          description: dto.description ?? null,
          category: dto.category,
          kind: dto.kind,
          unit: dto.unit,
          searchText: searchTextFor(dto),
          createdBy: actor,
        } satisfies Prisma.ProductUncheckedCreateInput;
        // Pin the request and initial defaults independently of the writer.
        const expected = { ...data, status: 'ACTIVE', updatedBy: null };
        const created = await tx.product.create({ data });
        const { createdAt, updatedAt, ...saved } = { ...created };
        if (
          !isDeepStrictEqual(saved, expected) ||
          !(createdAt instanceof Date) ||
          !Number.isFinite(createdAt.getTime()) ||
          !(updatedAt instanceof Date) ||
          !Number.isFinite(updatedAt.getTime())
        ) {
          throw RastaError.internal('Invalid created product');
        }

        const view = toProductView(expected);
        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.PRODUCT_CREATED,
          aggregateId: productId,
          organizationId,
          payload: {
            productId,
            organizationId,
            sku: view.sku,
            category: view.category,
            kind: view.kind,
            unit: view.unit,
            createdBy: actor,
            createdAt: createdAt.toISOString(),
          },
        });

        await record?.(tx, view, hashCallerRequest({ dto, receipt: view }));
        return view;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        // The SKU is client text: the refusal names the field, never its value (S-09).
        throw new RastaError('ALREADY_EXISTS', 'A product with this sku already exists', {
          internalContext: { resourceType: 'Product', field: 'sku' },
        });
      }
      throw error;
    }
  }

  /**
   * Catalogue search (ADR-042).
   *
   * Rank by the lowest unit price (even for PRICE_DESC) or shortest lead time
   * among verified GOODS_SUPPLY suppliers other than the buyer, using only
   * goods orderable at the requested quantity or, by default, each offer's minimum.
   */
  async searchProducts(query: SearchProductsQuery): Promise<CataloguePage> {
    assertNotAuditor();
    const buyerOrganizationId = getOrganizationId();
    const anchorId = query.cursor?.split('.')[0];
    if (
      query.cursor !== undefined &&
      (!anchorId || query.cursor !== searchCursor(buyerOrganizationId, query, anchorId))
    ) {
      throw invalidSearchCursor();
    }

    productSearchesTotal.inc({
      service: SERVICE_NAME,
      mode: query.q ? 'TEXT' : 'FILTER',
    });

    const orderBy = orderingFor(query.sort);
    const matching = Prisma.sql`FROM offer o JOIN product p ON p.id = o.product_id
      WHERE o.status = 'PUBLISHED' AND p.status = 'ACTIVE'
        ${query.category ? Prisma.sql`AND p.category = ${query.category}` : Prisma.empty}
        ${query.q ? Prisma.sql`AND p.search_text ILIKE ${`%${escapeLike(query.q)}%`}` : Prisma.empty}`;
    // Keep supplier discovery and the aggregate in sync with fitsDirectOrder.
    const orderQuantity =
      query.quantity === undefined ? Prisma.sql`o.minimum_quantity` : Prisma.sql`${query.quantity}`;
    const attainable = Prisma.sql`p.kind = 'GOOD' AND o.organization_id <> ${buyerOrganizationId}
      AND o.minimum_quantity BETWEEN 1 AND ${query.quantity ?? MAX_ORDER_LINE_QUANTITY}
      AND o.available_quantity >= ${orderQuantity}
      AND o.unit_price_minor <= CAST(${MAX_AMOUNT_MINOR} AS BIGINT) / NULLIF(${orderQuantity}, 0)`;
    // Discover every possible contributor before LIMIT. Keep network I/O out
    // of both the unscoped read and the ranking transaction. A newly published
    // seller absent from this check is comparison-only until the next search.
    const candidates = await runUnscoped(
      'identify suppliers of published goods matching this buyer search',
      () =>
        this.prisma.client.$queryRaw<{ organizationId: string }[]>(Prisma.sql`
        SELECT DISTINCT o.organization_id AS "organizationId"
        ${matching} AND ${attainable}
      `),
    );
    const eligible = await this.eligibleSuppliers(candidates);

    const { rows, nextCursor } = await runUnscoped(
      'buyers rank active catalogue products and compare only published offers across suppliers',
      () =>
        this.prisma.client.$transaction(
          async (tx) => {
            // Prisma groupBy cannot compare price with a per-row amount ceiling.
            // Filter the aggregate, not the rows: a product with no attainable
            // offer still fills a spare slot by ID. Divide before comparing
            // so even MAX_AMOUNT_MINOR at quantity two cannot overflow BIGINT.
            const key =
              query.sort === 'LEAD_TIME_ASC'
                ? Prisma.sql`o.lead_time_days`
                : Prisma.sql`o.unit_price_minor`;
            const descending = query.sort === 'PRICE_DESC';
            const direction = descending ? Prisma.sql`DESC` : Prisma.sql`ASC`;
            const after = descending ? Prisma.sql`<` : Prisma.sql`>`;
            // Include the anchor to distinguish a missing row from a valid last row.
            // Unavailable products sort last in both directions and tie by ascending ID.
            const seek = anchorId
              ? Prisma.sql`JOIN ranked a ON a."productId" = ${anchorId}
                  WHERE r."rankKey" ${after} a."rankKey"
                     OR (r."rankKey" IS NULL AND a."rankKey" IS NOT NULL)
                     OR (r."rankKey" IS NOT DISTINCT FROM a."rankKey"
                         AND r."productId" >= a."productId")`
              : Prisma.empty;
            const start = anchorId ? 1 : 0;
            const end = start + query.limit;
            const ranked = await tx.$queryRaw<{ productId: string }[]>(Prisma.sql`
              WITH ranked AS (
                SELECT o.product_id AS "productId", MIN(${key}) FILTER (
                  WHERE ${attainable} AND o.organization_id = ANY(${[...eligible]}::text[])
                ) AS "rankKey"
                ${matching}
                GROUP BY o.product_id
              )
              SELECT r."productId" FROM ranked r
              ${seek}
              ORDER BY r."rankKey" ${direction} NULLS LAST, r."productId" ASC
              LIMIT ${end + 1}
            `);
            if (anchorId && ranked[0]?.productId !== anchorId) throw invalidSearchCursor();
            const ids = ranked.slice(start, end).map(({ productId }) => productId);
            if (!ids.length) return { rows: [], nextCursor: null };
            const lastId = ids[ids.length - 1];
            const products = await tx.product.findMany({
              where: { id: { in: ids }, status: 'ACTIVE' },
              include: { offers: { where: { status: 'PUBLISHED' }, orderBy } },
            });
            // IN does not preserve the aggregate order.
            const byId = new Map(products.map((product) => [product.id, product]));
            const rows = ids.map((id) => {
              const product = byId.get(id);
              if (!product) throw RastaError.internal('Ranked catalogue product missing');
              assertComparisonProduct(product, id);
              for (const offer of product.offers) assertPublishedOffer(offer, id);
              return product;
            });
            return {
              rows,
              nextCursor:
                ranked.length > end ? searchCursor(buyerOrganizationId, query, lastId) : null,
            };
          },
          // A concurrent reprice must not change the snapshot between ranking and display.
          { isolationLevel: 'RepeatableRead' },
        ),
    );

    return {
      nextCursor,
      items: rows.map((row) => ({
        ...toProductView(row),
        offers: comparisonOffers(
          row.offers,
          row.kind,
          buyerOrganizationId,
          eligible,
          query.quantity,
        ),
      })),
    };
  }

  /**
   * One product, by id — regardless of which organization catalogued it.
   *
   * The same open read as `searchProducts`: a marketplace where a buyer
   * cannot see a listing's own name and category, only search results that
   * happened to contain it, is not a marketplace. Unlike search this does not
   * require a published offer — a compare page reached from an older link
   * should still say what the product is, even if nobody is currently
   * offering it. It does still require `ACTIVE`, the same rule `createOffer`
   * applies to the same column: an archived product is gone from the
   * catalogue, and this endpoint answers exactly as it would for an id that
   * never existed, matching that precedent rather than adding a second one.
   */
  async getProduct(productId: string): Promise<ProductView> {
    assertNotAuditor();

    const row = await runUnscoped(
      'a compare page needs the product it names, regardless of which organization catalogued it',
      () => this.prisma.client.product.findUnique({ where: { id: productId } }),
    );
    assertActiveProduct(row, productId);
    if (row.id !== productId) throw RastaError.notFound('Product', productId);

    return toProductView(row);
  }

  /** Directly orderable offers first, with the selected sort within each group. */
  async offersFor(
    productId: string,
    sort: SearchProductsQuery['sort'],
    quantity?: number,
  ): Promise<OfferView[]> {
    assertNotAuditor();
    const buyerOrganizationId = getOrganizationId();

    const rows = await runUnscoped('a buyer compares offers across suppliers', () =>
      this.prisma.client.offer.findMany({
        where: { productId, status: 'PUBLISHED', product: { status: 'ACTIVE' } },
        include: { product: { select: { id: true, status: true, kind: true } } },
        orderBy: orderingFor(sort),
      }),
    );

    if (!rows.length) return [];
    // Validate the entire comparison before contacting any supplier service,
    // including rows that will only be displayed as unavailable.
    const kind = rows[0].product?.kind;
    for (const row of rows) {
      assertComparisonProduct(row.product, productId, kind);
      assertPublishedOffer(row, productId);
    }
    const eligible = await this.eligibleSuppliers(
      rows.filter((row) => fitsDirectOrder(row, kind, buyerOrganizationId, quantity)),
    );
    return comparisonOffers(rows, kind, buyerOrganizationId, eligible, quantity);
  }

  private async eligibleSuppliers(
    candidates: readonly { organizationId: string }[],
  ): Promise<ReadonlySet<string>> {
    const sellers = new Set(candidates.map(({ organizationId }) => organizationId));
    const pending = sellers.values();
    const eligible = new Set<string>();
    const check = async (): Promise<void> => {
      for (const id of pending) {
        // Only a fresh positive decision may contribute terms. A failed
        // lookup leaves this seller visible without disclosing the reason.
        if (await this.standing.isEligible(id).catch(() => false)) eligible.add(id);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(sellers.size, MAX_CONCURRENT_STANDING_CHECKS) }, check),
    );
    return eligible;
  }

  // =========================================================================
  // Offers
  // =========================================================================

  async createOffer(
    dto: CreateOfferDto,
    record?: RecordResponse<SellerOfferView>,
  ): Promise<SellerOfferView> {
    assertNotAuditor();
    const organizationId = getOrganizationId();
    const actor = getContext().userId ?? SERVICE_NAME;

    const { productId } = dto;

    return this.prisma.transaction(async (tx) => {
      // Other suppliers may share this lock, but archival must wait until commit.
      const products = await runUnscoped('a supplier offers against a shared catalogue entry', () =>
        tx.$queryRaw<Pick<ProductRow, 'id' | 'status'>[]>(Prisma.sql`
          SELECT id, status::text AS status FROM "product"
          WHERE id = ${productId} AND status = 'ACTIVE' FOR SHARE
        `),
      );
      if (!Array.isArray(products) || products.length > 1) {
        throw RastaError.internal('Invalid product lock result');
      }
      const [product] = products;
      // The id is the client's text and may name nothing: not logged (S-09).
      if (product?.status !== 'ACTIVE') throw RastaError.notFound('Product');
      if (product.id !== productId) throw RastaError.internal('Invalid offer product');

      const offerId = newId(ID_PREFIX.offer);
      const publishedAt = dto.publish ? new Date() : null;
      const data = {
        id: offerId,
        organizationId,
        productId,
        unitPriceMinor: BigInt(dto.unitPriceMinor),
        currency: dto.currency,
        availableQuantity: dto.availableQuantity,
        leadTimeDays: dto.leadTimeDays,
        minimumQuantity: dto.minimumQuantity,
        status: dto.publish ? 'PUBLISHED' : 'DRAFT',
        publishedAt,
        createdBy: actor,
      } satisfies Prisma.OfferUncheckedCreateInput;
      // Only the generated timestamps are unknown before insertion.
      const expected = { ...data, version: 1, updatedBy: null };
      const created = await tx.offer.create({ data });
      const { createdAt, updatedAt, ...saved } = created;
      if (
        !isDeepStrictEqual(saved, expected) ||
        !(createdAt instanceof Date) ||
        !Number.isFinite(createdAt.getTime()) ||
        !(updatedAt instanceof Date) ||
        !Number.isFinite(updatedAt.getTime())
      ) {
        throw RastaError.internal('Invalid created offer');
      }

      await insertPriceHistory(tx, created, actor);

      if (!dto.publish) {
        // A draft is a state change too (L7-14); a published offer is
        // announced by OFFER_PUBLISHED below, as before.
        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.OFFER_DRAFTED,
          aggregateId: offerId,
          organizationId,
          payload: {
            offerId,
            productId,
            supplierOrganizationId: organizationId,
            unitPriceMinor: dto.unitPriceMinor,
            currency: dto.currency,
            availableQuantity: dto.availableQuantity,
            leadTimeDays: dto.leadTimeDays,
            minimumQuantity: created.minimumQuantity,
            version: 1,
            createdBy: actor,
            createdAt: created.createdAt.toISOString(),
          },
        });
      }

      if (dto.publish) {
        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.OFFER_PUBLISHED,
          aggregateId: offerId,
          organizationId,
          payload: {
            offerId,
            productId,
            supplierOrganizationId: organizationId,
            unitPriceMinor: dto.unitPriceMinor,
            currency: dto.currency,
            availableQuantity: dto.availableQuantity,
            leadTimeDays: dto.leadTimeDays,
            version: 1,
            publishedAt: (publishedAt as Date).toISOString(),
          },
        });
      }

      // The last statement: the offer and its completed key commit together.
      const view = toSellerOfferView(created);
      await record?.(tx, view, offerReceiptId(dto, view));
      return view;
    });
  }

  /**
   * Price and lead time together define the buyer's quote. Each new version
   * needs its own price snapshot for the OrderLine foreign key, even when
   * only delivery changes. Placed orders retain their original price and
   * promised delivery date (ADR-037 § 5, ADR-052 § 1-a).
   */
  async updateOffer(
    offerId: string,
    dto: UpdateOfferPriceDto,
    record?: RecordResponse<SellerOfferView>,
  ): Promise<SellerOfferView> {
    const actor = getContext().userId ?? SERVICE_NAME;

    return this.prisma.transaction(async (tx) => {
      // Locked before it is read (Codex #115 R1-1). Every field compared
      // below — and the `previousStatus` an audit record names — comes from
      // this snapshot, which no concurrent update can change until this
      // transaction ends. Suppliers only lock rows within their tenant.
      const owner = hasPlatformScope() ? undefined : getOrganizationId();
      const scope = owner === undefined ? Prisma.empty : Prisma.sql`AND organization_id = ${owner}`;
      const locks = await tx.$queryRaw<Pick<OfferRow, 'id' | 'organizationId'>[]>(Prisma.sql`
        SELECT id, organization_id AS "organizationId" FROM "offer"
        WHERE id = ${offerId} ${scope} FOR UPDATE
      `);
      if (!Array.isArray(locks) || locks.length > 1) {
        throw RastaError.internal('Invalid offer lock result');
      }
      if (locks.length === 0) throw RastaError.notFound('Offer', offerId);
      const [locked] = locks;
      if (typeof locked?.organizationId !== 'string' || !locked.organizationId.trim()) {
        throw RastaError.internal('Invalid offer lock owner');
      }
      assertTargetOffer(locked, offerId);

      // Platform scope permits choosing a seller, never switching sellers after the lock.
      const existing = await runUnscoped(
        'platform operators may manage offers across tenants',
        () =>
          tx.offer.findUnique({
            where: { id: locked.id, organizationId: locked.organizationId },
          }),
      );
      assertTargetOffer(existing, offerId);
      if (existing.organizationId !== locked.organizationId) {
        throw RastaError.internal('Offer owner differs from lock');
      }

      // Price and delivery share the buyer's quote version. Even a price that
      // has returned to its original value belongs to a different quote.
      const editsTerms = dto.unitPriceMinor !== undefined || dto.leadTimeDays !== undefined;
      if (
        (editsTerms || dto.expectedVersion !== undefined) &&
        dto.expectedVersion !== existing.version
      ) {
        const message = 'The offer terms changed. Review the current offer before editing.';
        throw new RastaError('CONFLICT', message, {
          details: [{ path: 'expectedVersion', code: 'OFFER_VERSION_STALE', message }],
        });
      }

      // Compare under the same row lock as reservations and restorations, before
      // even a no-op. A previously observed quantity can recur after cancellation.
      // Publication and return to draft advance only the revision. A stale
      // request must never hide an offer that has since been republished.
      const publishing = dto.status === 'PUBLISHED';
      const checkRevision =
        publishing ||
        dto.status === 'DRAFT' ||
        editsTerms ||
        dto.availableQuantity !== undefined ||
        dto.expectedRevision !== undefined;
      if (
        (publishing && existing.status !== 'DRAFT') ||
        (checkRevision && dto.expectedRevision !== existing.updatedAt.toISOString())
      ) {
        const message = 'The offer changed. Review the current offer before editing.';
        throw new RastaError('CONFLICT', message, {
          details: [{ path: 'expectedRevision', code: 'OFFER_REVISION_STALE', message }],
        });
      }

      const nextPrice =
        dto.unitPriceMinor !== undefined ? BigInt(dto.unitPriceMinor) : existing.unitPriceMinor;
      const nextStatus = dto.status ?? existing.status;
      const changedFields = [
        ...(nextPrice !== existing.unitPriceMinor ? ['unitPriceMinor' as const] : []),
        ...(dto.availableQuantity !== undefined &&
        dto.availableQuantity !== existing.availableQuantity
          ? ['availableQuantity' as const]
          : []),
        ...(dto.leadTimeDays !== undefined && dto.leadTimeDays !== existing.leadTimeDays
          ? ['leadTimeDays' as const]
          : []),
        ...(nextStatus !== existing.status ? ['status' as const] : []),
      ];

      // An update that changes nothing writes nothing and announces nothing
      // (Codex #115 R1-2) — not even `updatedBy`/`updatedAt`, and not a
      // re-publication of terms nobody changed.
      if (changedFields.length === 0) {
        const unchanged = toSellerOfferView(existing);
        await record?.(tx, unchanged, offerReceiptId(dto, unchanged));
        return unchanged;
      }

      const termsChanged =
        changedFields.includes('unitPriceMinor') || changedFields.includes('leadTimeDays');
      const willPublish = nextStatus === 'PUBLISHED';
      const publishedAt =
        willPublish && !existing.publishedAt
          ? new Date()
          : !willPublish
            ? null
            : existing.publishedAt;

      const data = {
        ...(changedFields.includes('unitPriceMinor') ? { unitPriceMinor: nextPrice } : {}),
        ...(termsChanged ? { version: existing.version + 1 } : {}),
        ...(changedFields.includes('availableQuantity')
          ? { availableQuantity: dto.availableQuantity }
          : {}),
        ...(changedFields.includes('leadTimeDays') ? { leadTimeDays: dto.leadTimeDays } : {}),
        ...(changedFields.includes('status') ? { status: nextStatus } : {}),
        publishedAt,
        // Like OrderRepository, advance at least one TIMESTAMP(3) tick
        // even on same-millisecond writes or clock skew.
        updatedAt: new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1)),
        updatedBy: actor,
      } satisfies Prisma.OfferUncheckedUpdateInput;
      // Include unchanged terms from the locked row, even on a stock-only edit.
      const expected = { ...existing, ...data };
      // An authorized operator can edit another seller's offer. Scope the write
      // to the verified owner in both cases, even across the tenant guard.
      const updated = await runUnscoped('the offer owner was checked before this write', () =>
        tx.offer.update({
          where: { id: offerId, organizationId: existing.organizationId },
          data,
        }),
      );
      if (!isDeepStrictEqual({ ...updated }, expected)) {
        throw RastaError.internal('Invalid updated offer');
      }

      if (termsChanged) {
        // Owned by the supplier whose offer it records, never by whoever
        // changed it — the history is the offer's, and an operator correction
        // must not file a row under the operator's organization.
        await runUnscoped('the price history belongs to the offer, not to the editor', () =>
          insertPriceHistory(tx, updated, actor),
        );
      }

      // Anything else that changed is recorded too (L7-14): an edit to a
      // draft, and every move out of PUBLISHED — which is exactly what a
      // search index built from this stream must not miss. `changedFields`
      // comes from the locked snapshot above, so it names this caller's
      // change and nobody else's.
      if (updated.status !== 'PUBLISHED') {
        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.OFFER_UPDATED,
          aggregateId: offerId,
          organizationId: existing.organizationId,
          payload: {
            offerId,
            productId: updated.productId,
            supplierOrganizationId: existing.organizationId,
            unitPriceMinor: updated.unitPriceMinor.toString(),
            currency: updated.currency,
            availableQuantity: updated.availableQuantity,
            leadTimeDays: updated.leadTimeDays,
            minimumQuantity: updated.minimumQuantity,
            version: updated.version,
            previousStatus: existing.status,
            status: updated.status,
            changedFields,
            updatedBy: actor,
            updatedAt: updated.updatedAt.toISOString(),
          },
        });
      }

      // Republished on any change that makes it visible or changes what a
      // buyer would see, so a search index built from this stream stays right.
      if (updated.status === 'PUBLISHED') {
        await this.events.enqueue(tx, {
          eventName: MARKETPLACE_EVENTS.OFFER_PUBLISHED,
          aggregateId: offerId,
          organizationId: existing.organizationId,
          payload: {
            offerId,
            productId: updated.productId,
            supplierOrganizationId: existing.organizationId,
            unitPriceMinor: updated.unitPriceMinor.toString(),
            currency: updated.currency,
            availableQuantity: updated.availableQuantity,
            leadTimeDays: updated.leadTimeDays,
            version: updated.version,
            publishedAt: (updated.publishedAt ?? new Date()).toISOString(),
          },
        });
      }

      const view = toSellerOfferView(updated);
      await record?.(tx, view, offerReceiptId(dto, view));
      return view;
    });
  }

  async assertProductReplayVisible(
    dto: CreateProductDto,
    receipt: ProductView,
    resultId: string | undefined,
  ): Promise<void> {
    assertNotAuditor();
    // Reject unbound or substituted receipts before using their ID in a query.
    if (resultId !== hashCallerRequest({ dto, receipt })) throw invalidReplay();
    const expected = {
      ...dto,
      id: receipt.id,
      description: dto.description ?? null,
      status: 'ACTIVE',
    };
    if (!isDeepStrictEqual(receipt, expected)) throw invalidReplay();

    // Catalogue reads are public across tenants. Creation always belongs to
    // the original actor in the active organization, including for operators.
    const organizationId = getOrganizationId();
    const row = await this.prisma.client.product.findUnique({
      where: { id: receipt.id, organizationId },
    });
    assertActiveProduct(row, receipt.id);
    if (
      row.organizationId !== organizationId ||
      row.createdBy !== (getContext().userId ?? SERVICE_NAME) ||
      !isDeepStrictEqual(toProductView(row), receipt)
    )
      throw invalidReplay();
  }

  /**
   * The replay guard of `POST /v1/offers` and `PATCH /v1/offers/{id}` (#253):
   * the object check `updateOffer` runs before it writes — the offer exists
   * (404) and `assertOfferOwner` passes by the caller's roles and organization
   * as they are now (403 for the role, 404 for a stranger's offer). A replay
   * verifies the original outcome without repeating a transition or write.
   */
  async assertOfferReplayVisible(
    offerId: string,
    retry?: {
      dto: CreateOfferDto | UpdateOfferPriceDto;
      receipt: SellerOfferView;
      resultId: string | undefined;
    },
  ): Promise<void> {
    // Never use an unverified create receipt to select an offer, even for
    // older completed keys that lack a result binding.
    if (retry && retry.resultId !== offerReceiptId(retry.dto, retry.receipt)) throw invalidReplay();

    // Operators can edit across tenants, but always create in their own organization.
    const verify = retry !== undefined;
    const creating = retry && 'productId' in retry.dto;
    const where =
      !creating && hasPlatformScope()
        ? { id: offerId }
        : { id: offerId, organizationId: getOrganizationId() };
    const existing = await runUnscoped(
      'platform operators may also manage offers across tenants',
      () =>
        this.prisma.client.offer.findUnique({
          where,
          select: {
            id: true,
            organizationId: true,
            createdBy: verify,
            productId: verify,
            minimumQuantity: verify,
            unitPriceMinor: verify,
            currency: verify,
            availableQuantity: verify,
            leadTimeDays: verify,
            status: verify,
            version: verify,
            updatedAt: verify,
          },
        }),
    );
    assertTargetOffer(existing, offerId);
    if (!retry) return;
    const { dto, receipt } = retry;
    const actor = getContext().userId ?? SERVICE_NAME;
    const current = toSellerOfferView(existing);
    if (
      receipt.id !== current.id ||
      receipt.supplierOrganizationId !== current.supplierOrganizationId ||
      receipt.productId !== current.productId ||
      receipt.currency !== current.currency ||
      receipt.minimumQuantity !== current.minimumQuantity ||
      receipt.version > current.version ||
      receipt.revision > current.revision ||
      (receipt.revision === current.revision && !isDeepStrictEqual(receipt, current)) ||
      (receipt.version === current.version &&
        (receipt.unitPriceMinor !== current.unitPriceMinor ||
          receipt.leadTimeDays !== current.leadTimeDays)) ||
      (creating &&
        (existing.createdBy !== actor || existing.organizationId !== getOrganizationId()))
    )
      throw invalidReplay();
    assertRequestedTerms(dto, receipt);

    // A later quote can have a different price. Verify the original amount
    // against its immutable seller-scoped snapshot (ADR-052), never a float.
    const previous = 'expectedVersion' in dto ? dto.expectedVersion : undefined;
    const bumped = previous !== undefined && receipt.version !== previous;
    const history = await runUnscoped('price history of the authorized offer and supplier', () =>
      this.prisma.client.offerPriceHistory.findMany({
        where: {
          organizationId: existing.organizationId,
          offerId,
          version: { in: bumped ? [previous, receipt.version] : [receipt.version] },
        },
        select: { version: true, unitPriceMinor: true, currency: true, changedBy: true },
      }),
    );
    const quote = history.find((row) => row.version === receipt.version);
    if (
      !quote ||
      quote.unitPriceMinor.toString() !== receipt.unitPriceMinor ||
      quote.currency !== receipt.currency ||
      (bumped && quote.changedBy !== actor)
    )
      throw invalidReplay();
    if (bumped) {
      const before = history.find((row) => row.version === previous);
      if (!before || before.currency !== receipt.currency) throw invalidReplay();
      const priceChanged = before.unitPriceMinor !== quote.unitPriceMinor;
      if (priceChanged ? dto.unitPriceMinor === undefined : dto.leadTimeDays === undefined)
        throw invalidReplay();
    }
  }

  /** Filter a supplier's offers against the shared catalogue before pagination. */
  async listOwnOffers({
    status: filter,
    productId,
    q,
    cursor,
    limit,
  }: ListOwnOffersQuery): Promise<OwnOffersPage> {
    assertNotAuditor();
    const organizationId = getOrganizationId();
    const lowStock = filter === 'LOW_STOCK';
    const status = lowStock ? 'PUBLISHED' : filter;
    // Read the anchor and one extra row in the same tenant-scoped snapshot.
    // A missing or foreign ID must never act as a range boundary.
    const start = cursor ? 1 : 0;
    const end = start + limit;
    const take = end + 1;
    const match = q && { contains: escapeLike(q), mode: 'insensitive' as const };
    const rows = await this.prisma.client.offer.findMany({
      where: {
        organizationId,
        ...(productId !== undefined && { productId }),
        ...(status && { status }),
        ...(lowStock && {
          availableQuantity: { lt: this.prisma.client.offer.fields.minimumQuantity },
        }),
        ...(q &&
          match && {
            product: { status: 'ACTIVE' },
            OR: [{ id: q }, { product: { OR: [{ name: match }, { sku: match }] } }],
          }),
        ...(cursor && { id: { lte: cursor } }),
      },
      include: { product: { select: { id: true, status: true, name: true, sku: true } } },
      orderBy: { id: 'desc' },
      take,
    });
    const matches = (row: (typeof rows)[number]): boolean =>
      row.organizationId === organizationId &&
      (productId === undefined || row.productId === productId) &&
      (status === undefined || row.status === status) &&
      (!lowStock || row.availableQuantity < row.minimumQuantity) &&
      row.product.id === row.productId &&
      (!match || row.product.status === 'ACTIVE');
    if (cursor && (rows[0]?.id !== cursor || !matches(rows[0]))) {
      throw new RastaError('VALIDATION_FAILED', 'Invalid offer cursor');
    }
    // Validate the full sequence before projection, including the anchor and lookahead.
    if (
      rows.length > take ||
      rows.some((row, index) => {
        const previous = rows[index - 1];
        return !matches(row) || (previous !== undefined && row.id >= previous.id);
      })
    ) {
      throw RastaError.internal('Invalid seller offer page');
    }
    const visible = rows.slice(start, end);
    const items = visible.map(toSellerOfferView);
    // Keep live catalogue data separate from versioned offers and immutable receipts.
    const products = new Map<string, SellerProduct>();
    for (const { product } of visible) {
      const { id, status, name, sku } = product;
      if (status === 'ACTIVE') products.set(id, { id, status, name, sku });
    }
    return {
      items,
      ...(products.size > 0 && { products: [...products.values()] }),
      nextCursor: rows.length > end ? (items.at(-1)?.id ?? null) : null,
    };
  }
}

/** PostgreSQL ILIKE treats %, _ and backslash specially, even in a bound parameter. */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, '\\$&');
}

function orderingFor(sort: SearchProductsQuery['sort']) {
  switch (sort) {
    case 'PRICE_DESC':
      return [{ unitPriceMinor: 'desc' as const }, { id: 'asc' as const }];
    case 'LEAD_TIME_ASC':
      return [{ leadTimeDays: 'asc' as const }, { id: 'asc' as const }];
    case 'PRICE_ASC':
    default:
      return [{ unitPriceMinor: 'asc' as const }, { id: 'asc' as const }];
  }
}

/** Name, category and SKU, which is what a buyer actually searches by. */
export function searchTextFor(input: {
  name: string;
  category: string;
  sku: string;
  description?: string | undefined;
}): string {
  return [input.name, input.category, input.sku, input.description ?? ''].join(' ').trim();
}

type ProductRow = {
  id: string;
  organizationId: string;
  sku: string;
  name: string;
  description: string | null;
  category: string;
  kind: string;
  unit: string;
  status: string;
};

function assertActiveProduct(row: ProductRow | null, id: string): asserts row is ProductRow {
  if (!row || row.status !== 'ACTIVE') throw RastaError.notFound('Product', id);
}

function assertComparisonProduct(
  product: Pick<ProductRow, 'id' | 'status' | 'kind'>,
  productId: string,
  expectedKind?: string,
): void {
  if (
    product?.id !== productId ||
    product.status !== 'ACTIVE' ||
    (product.kind !== 'GOOD' && product.kind !== 'SERVICE') ||
    (expectedKind !== undefined && product.kind !== expectedKind)
  ) {
    throw RastaError.internal('Invalid comparison product');
  }
}

function assertPublishedOffer(row: OfferRow, productId: string): void {
  if (row.productId !== productId || row.status !== 'PUBLISHED') {
    throw RastaError.internal('Invalid comparison offer');
  }
}

function assertRequestedTerms(
  dto: CreateOfferDto | UpdateOfferPriceDto,
  receipt: SellerOfferView,
): void {
  if (
    (dto.unitPriceMinor !== undefined &&
      BigInt(dto.unitPriceMinor).toString() !== receipt.unitPriceMinor) ||
    (dto.availableQuantity !== undefined && dto.availableQuantity !== receipt.availableQuantity) ||
    (dto.leadTimeDays !== undefined && dto.leadTimeDays !== receipt.leadTimeDays)
  )
    throw invalidReplay();
  if ('productId' in dto) {
    if (
      receipt.version !== 1 ||
      receipt.productId !== dto.productId ||
      receipt.currency !== dto.currency ||
      receipt.minimumQuantity !== dto.minimumQuantity ||
      receipt.status !== (dto.publish ? 'PUBLISHED' : 'DRAFT')
    )
      throw invalidReplay();
    return;
  }

  if (dto.status !== undefined && receipt.status !== dto.status) throw invalidReplay();
  const editsTerms = dto.unitPriceMinor !== undefined || dto.leadTimeDays !== undefined;
  const expected = dto.expectedVersion;
  const bumped = expected !== undefined && receipt.version !== expected;
  if (bumped && (!editsTerms || receipt.version !== expected + 1)) throw invalidReplay();
  if (dto.expectedRevision === undefined) return;
  // Publication and a new quote always advance the revision. Resubmitting
  // unchanged terms alone is a no-op, while stock/status may change independently.
  const advanced = receipt.revision > dto.expectedRevision;
  if (
    receipt.revision < dto.expectedRevision ||
    (!advanced && (bumped || dto.status === 'PUBLISHED')) ||
    (advanced && !bumped && dto.availableQuantity === undefined && dto.status === undefined)
  )
    throw invalidReplay();
}

type OfferRow = {
  id: string;
  organizationId: string;
  productId: string;
  unitPriceMinor: bigint;
  currency: string;
  availableQuantity: number;
  leadTimeDays: number;
  minimumQuantity: number;
  status: string;
  version: number;
};

function fitsDirectOrder(
  row: OfferRow,
  kind: ProductRow['kind'],
  buyerOrganizationId: string,
  quantity = row.minimumQuantity,
): boolean {
  return (
    kind === 'GOOD' &&
    row.organizationId !== buyerOrganizationId &&
    row.minimumQuantity >= 1 &&
    row.minimumQuantity <= quantity &&
    quantity <= MAX_ORDER_LINE_QUANTITY &&
    row.availableQuantity >= quantity &&
    row.unitPriceMinor * BigInt(quantity) <= MAX_AMOUNT_MINOR
  );
}

function comparisonOffers(
  rows: readonly OfferRow[],
  kind: ProductRow['kind'],
  buyerOrganizationId: string,
  eligible: ReadonlySet<string>,
  quantity?: number,
): OfferView[] {
  const available: OfferView[] = [];
  const unavailable: OfferView[] = [];
  for (const row of rows) {
    const qualified =
      eligible.has(row.organizationId) && fitsDirectOrder(row, kind, buyerOrganizationId, quantity);
    const view = toOfferView(row);
    if (qualified) available.push({ ...view, supplierQualification: 'QUALIFIED' });
    else unavailable.push(view);
  }
  return available.concat(unavailable);
}

export function toProductView(row: ProductRow): ProductView {
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    description: row.description,
    category: row.category,
    kind: row.kind,
    unit: row.unit,
    status: row.status,
  };
}

function toSellerOfferView(row: OfferRow & { updatedAt: Date }): SellerOfferView {
  return { ...toOfferView(row), revision: row.updatedAt.toISOString() };
}

export function toOfferView(row: OfferRow): Omit<SellerOfferView, 'revision'> {
  return {
    id: row.id,
    productId: row.productId,
    supplierOrganizationId: row.organizationId,
    unitPriceMinor: row.unitPriceMinor.toString(),
    currency: row.currency,
    availableQuantity: row.availableQuantity,
    leadTimeDays: row.leadTimeDays,
    minimumQuantity: row.minimumQuantity,
    status: row.status,
    version: row.version,
    // ADR-041: the check did not run, so this is not `false`.
    supplierQualification: 'UNAVAILABLE',
  };
}
