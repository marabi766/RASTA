import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiForbiddenResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles, zodPipe } from '@rasta/nest-common';
import type { MarketplaceEnv } from '../config/env';
import { assertPartsEnabled } from '../config/province-profile';
import { ENV } from '../tokens';
import {
  IdempotencyStore,
  projectReplay,
  requireIdempotencyKey,
  targeted,
} from '../shared/idempotency';
import { CatalogueService } from './catalogue.service';
import {
  productReceiptSchema,
  sellerOfferReceiptSchema,
  comparisonOffersQuerySchema,
  createOfferSchema,
  createProductSchema,
  listOwnOffersQuerySchema,
  searchProductsQuerySchema,
  updateOfferSchema,
  type CataloguePage,
  type ComparisonOffersQuery,
  type CreateOfferDto,
  type CreateProductDto,
  type ListOwnOffersQuery,
  type SellerOfferView,
  type OwnOffersPage,
  type ProductView,
  type SearchProductsQuery,
  type UpdateOfferPriceDto,
} from './dto';

const catalogueForbidden = {
  description: 'Requires the parts module and an authorized role in the active organization.',
};

/**
 * Products and search (`docs/06` § Marketplace).
 *
 * The reads here are the one place a tenant deliberately sees another's rows:
 * a marketplace in which you can only see your own listings is not a
 * marketplace. Each such read is narrowed to published offers and catalogue
 * columns, and never touches an order (ADR-042 § 3).
 *
 * Every write here requires an `Idempotency-Key` (docs/06 § 6.8 lists
 * publishing an offer — ثبت پیشنهاد — among the operations that must be
 * idempotent): a double submit without one created two products or two
 * offers. The gateway requires it on the `products` and `offers` prefixes
 * for unsafe methods, and the service again, because the gateway is not the
 * only way to reach this port. The response is stored in the write's own
 * transaction, as for orders. A replay is bound to the caller who sent the
 * original request and re-runs the current read/owner check of the product or
 * offer it names before the stored body is returned (#253).
 */
@ApiTags('products')
@ApiForbiddenResponse(catalogueForbidden)
@Controller({ path: 'products', version: '1' })
export class ProductController {
  constructor(
    private readonly catalogue: CatalogueService,
    private readonly idempotency: IdempotencyStore,
    @Inject(ENV) private readonly env: Pick<MarketplaceEnv, 'RASTA_PROVINCE_PROFILE'>,
  ) {}

  @Get()
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'SUPPLIER')
  @ApiOperation({
    summary: 'Search the catalogue',
    description:
      'Rank products before limiting by lowest unit price (PRICE_ASC by default or PRICE_DESC) ' +
      'or shortest lead time (LEAD_TIME_ASC) among published goods from other organizations ' +
      'with verified current GOODS_SUPPLY eligibility. The requested quantity (each offer’s ' +
      'minimum if omitted) must meet the minimum and fit stock and direct order limits. ' +
      'Products and offers unavailable for direct ordering remain visible and come last. ' +
      'Product ties use ascending ID. Offers follow the selected sort within each availability group. ' +
      'Pass nextCursor as cursor with the same caller, organization, q, category, sort and quantity. ' +
      'Each page uses current listings and supplier standing. A missing or mismatched anchor ' +
      'returns 400 VALIDATION_FAILED. A null nextCursor marks the last page.',
  })
  async search(
    @Query(zodPipe(searchProductsQuerySchema)) query: SearchProductsQuery,
  ): Promise<CataloguePage> {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return this.catalogue.searchProducts(query);
  }

  @Get(':id')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'SUPPLIER')
  @ApiOperation({
    summary: 'One product from the catalogue',
    description:
      'Visible regardless of which organization catalogued it — the same open read as search.',
  })
  async get(@Param('id') id: string) {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return this.catalogue.getProduct(id);
  }

  @Get(':id/offers')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'SUPPLIER')
  @ApiOperation({
    summary: 'Offers for one product',
    description:
      'Published offers from every supplier, with directly orderable goods from other organizations first. ' +
      'Only verified GOODS_SUPPLY sellers qualify at the requested quantity (each offer’s ' +
      'minimum if omitted). Each group defaults to cheapest first.',
  })
  async offers(
    @Param('id') productId: string,
    @Query(zodPipe(comparisonOffersQuerySchema)) query: ComparisonOffersQuery,
  ) {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return { items: await this.catalogue.offersFor(productId, query.sort, query.quantity) };
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'SUPPLIER')
  @ApiOperation({
    summary: 'Define a product',
    description:
      'A catalogue entry other organizations may then offer against. Requires an ' +
      '`Idempotency-Key`; the same key with the same body returns the original product ' +
      'without creating a second one.',
  })
  async create(
    @Body(zodPipe(createProductSchema)) dto: CreateProductDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const key = requireIdempotencyKey(idempotencyKey);
    return this.idempotency.run<ProductView>(
      'POST /v1/products',
      key,
      dto,
      201,
      (record) => this.catalogue.createProduct(dto, record),
      projectReplay(productReceiptSchema, (receipt, resultId) =>
        this.catalogue.assertProductReplayVisible(dto, receipt, resultId),
      ),
    );
  }
}

/**
 * Offers — the supplier's side of the catalogue.
 *
 * A supplier sees and edits only its own; the object-level check is in
 * `access.ts`, and a stranger editing another supplier's offer gets 404 rather
 * than 403 so the attempt cannot confirm the offer exists.
 */
@ApiTags('offers')
@ApiForbiddenResponse(catalogueForbidden)
@Controller({ path: 'offers', version: '1' })
export class OfferController {
  constructor(
    private readonly catalogue: CatalogueService,
    private readonly idempotency: IdempotencyStore,
    @Inject(ENV) private readonly env: Pick<MarketplaceEnv, 'RASTA_PROVINCE_PROFILE'>,
  ) {}

  @Get()
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'SUPPLIER', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'List the caller’s own offers',
    description:
      'Offers in the calling organization, descending by ID. Omit status for all states. ' +
      'SUSPENDED lists suspended offers without changing their publication status. ' +
      'LOW_STOCK selects published offers with available quantity below their minimum, including zero, before pagination. ' +
      'Optional products lists active catalogue entries referenced on this page, keyed by productId. ' +
      'Optional q (1–200 trimmed characters) searches offers for active products by exact, case-sensitive offer ID ' +
      'or a case-insensitive literal substring of the product name or SKU. ' +
      'Optional productId (1–64 ASCII letters, digits, hyphens or underscores) matches the exact product ID ' +
      'and combines with status and q before pagination. ' +
      'Pass nextCursor as cursor with the same status, q and productId. Restart when any filter changes. ' +
      'A null nextCursor ends the list.',
  })
  async listOwn(
    @Query(zodPipe(listOwnOffersQuerySchema)) query: ListOwnOffersQuery,
  ): Promise<OwnOffersPage> {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    return this.catalogue.listOwnOffers(query);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'SUPPLIER', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Publish an offer',
    description:
      'Price is in minor units as a string (ADR-022). `availableQuantity` is what the ' +
      'supplier declares it can supply — **not** warehouse stock, which belongs to ' +
      'inventory-service and does not exist. Requires an `Idempotency-Key`; the same key ' +
      'with the same body returns the original offer without publishing a second one.',
  })
  async create(
    @Body(zodPipe(createOfferSchema)) dto: CreateOfferDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<SellerOfferView> {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const key = requireIdempotencyKey(idempotencyKey);
    return this.idempotency.run<SellerOfferView>(
      'POST /v1/offers',
      key,
      dto,
      201,
      (record) => this.catalogue.createOffer(dto, record),
      projectReplay(sellerOfferReceiptSchema, (stored, resultId) =>
        this.catalogue.assertOfferReplayVisible(stored.id, { dto, receipt: stored, resultId }),
      ),
    );
  }

  @Patch(':id')
  @Roles('SYSTEM_ADMIN', 'UNION_ADMIN', 'SUPPLIER', 'ORGANIZATION_ADMIN')
  @ApiOperation({
    summary: 'Edit an offer or publish a reviewed draft',
    description:
      'When setting unitPriceMinor, leadTimeDays or availableQuantity, or requesting ' +
      'PUBLISHED, send expectedRevision from ' +
      'your latest seller read. Only a DRAFT can transition to PUBLISHED. Omit status to ' +
      'edit a published offer. A stale revision or invalid publication transition returns ' +
      '409 CONFLICT (OFFER_REVISION_STALE). ' +
      'When setting unitPriceMinor or leadTimeDays, also send expectedVersion from the ' +
      'seller read. A version mismatch returns 409 CONFLICT (OFFER_VERSION_STALE). ' +
      'Changing price or delivery increments the version and writes a history row. Orders already ' +
      'placed keep the price they agreed to — a supplier cannot reprice work already sold. ' +
      'Requires an `Idempotency-Key`; the offer id is part of the request, so the same key ' +
      'on another offer you may edit is refused with 409 IDEMPOTENCY_KEY_REUSED.',
  })
  async update(
    @Param('id') id: string,
    @Body(zodPipe(updateOfferSchema)) dto: UpdateOfferPriceDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<SellerOfferView> {
    assertPartsEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const key = requireIdempotencyKey(idempotencyKey);
    const authorize = (): Promise<void> => this.catalogue.assertOfferReplayVisible(id);
    await authorize();
    return this.idempotency.run<SellerOfferView>(
      'PATCH /v1/offers/:id',
      key,
      targeted(id, dto),
      200,
      (record) => this.catalogue.updateOffer(id, dto, record),
      projectReplay(
        sellerOfferReceiptSchema,
        (stored, resultId) =>
          this.catalogue.assertOfferReplayVisible(id, { dto, receipt: stored, resultId }),
        id,
      ),
    );
  }
}
