import { OrganizationReference } from '@/app/OrganizationReference';
import { SELLER_OFFERS } from '@/app/nav';
import {
  reviewedOfferTarget,
  supplierComparison,
  supplierRecordHref,
  type SupplierComparison,
  type SupplierRecordScope,
} from '@/app/suppliers/supplier-record-link';
import {
  Alert,
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  IsolatedText,
  NoAccessState,
  PageHeader,
  Section,
  StatusBadge,
  TableScroll,
} from '@/ui';
import { DemoModeNotice, MoneyActionWithheld } from '@/app/DemoModeNotice';
import type { DemoMode } from '@/lib/demo-mode';
import { productKindLabel } from '@/lib/labels';
import {
  OFFER_SUPPLIER_NAME_UNKNOWN,
  offerSupplierStanding,
  offerSupplierStateLabel,
  type OfferSupplierState,
} from '@/lib/offer-supplier-standing';
import { formatMoney, toPersianDigits } from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import type { Offer, OffersPage, Product, ReadResult } from '@/server/marketplace';
import type { SupplierSummary } from '@/server/suppliers';
import type { SELLER_PREVIEW } from '../seller-preview';

import {
  ChooseOffer,
  ComparisonQuantity,
  OfferEstimate,
  OfferSelection,
  PlaceOrderForm,
  type PlaceOrderFormProps,
  SortQuantity,
  SupplierComparisonLink,
} from './PlaceOrderForm';
import {
  hasPermittedQuantity,
  minimumAmountIssue,
  offerRowId,
  validOfferSnapshot,
} from '../offer-snapshot';
import { catalogueParams, type CataloguePage } from '../MarketplaceScreen';
import type { Binding } from '@/lib/unresolved-tenancy';
import { ContextField } from '@/app/ContextField';

/**
 * `/marketplace/[productId]` — مقایسه پیشنهادها (docs/16 § ۱۶٫۶, role
 * `PROCUREMENT_USER`).
 *
 * The product read and the offers read are independent — a product with no
 * current offer is still a product worth naming, so this screen can say "no
 * supplier offers this right now" instead of a bare 404 for a link that used
 * to work.
 *
 * The supplier column names the supplier and the qualification column says
 * whether it is qualified, both from the supplier directory (task 305,
 * `lib/offer-supplier-standing.ts`). Catalogue ranking does not replace this
 * independent lookup. A supplier the directory did not answer for is «نامشخص»,
 * never qualified by default (`docs/16 § ۱۶٫۱۱`, ADR-041).
 */

/** The badge keys `StatusBadge` already gives a tone to: green, red, amber, grey. */
const STANDING_BADGE: Readonly<Record<OfferSupplierState, string>> = {
  QUALIFIED: 'APPROVED',
  NOT_QUALIFIED: 'REJECTED',
  SUSPENDED: 'SUSPENDED',
  UNKNOWN: 'PENDING',
};

export interface OffersScreenProps {
  /** The organization tag this page's URLs carry (`server/page-context.ts`). */
  readonly context: string;
  readonly product: ReadResult<Product>;
  readonly offers: ReadResult<OffersPage>;
  /** The directory entries by organization id; absent or missing means unknown. */
  readonly suppliers?: ReadonlyMap<string, SupplierSummary>;
  readonly supplierScope?: SupplierRecordScope;
  readonly productId: string;
  readonly sellerPreview?: typeof SELLER_PREVIEW & { readonly focus?: string };
  readonly sort?: CataloguePage['sort'];
  readonly catalogue?: CataloguePage;
  /** The pilot only offers order placement on a confirmed simulated provider. */
  readonly demoMode: DemoMode;
  /**
   * What placing an order needs from the page: the signed-in session's CSRF
   * token, a minter for the form's submission id (bound to that session, which
   * only the page has), and the caller's own organization, whose offers are
   * left out of the choice. Absent, the screen only compares.
   */
  readonly ordering?: {
    readonly initialQuantity?: string;
    readonly csrfToken: string;
    readonly mintSubmissionId: () => string;
    /** Signs the version of an offer as this page draws it (`server/offer-stamp.ts`, D-156). */
    readonly stampOffer: (offer: Offer) => string;
    readonly organizationId: string | null;
    /** One-way tags of this login, so a form can recognise its own remembered order (`submissionBinding`). */
    readonly binding: Binding;
    /** The session's lifetime: a remembered unresolved order is not kept longer than that. */
    readonly sessionMaxAgeSeconds: number;
  };
}

const CONTROL =
  'rounded-md border border-border-strong bg-surface-base px-3 py-2 text-sm text-content ' +
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ' +
  'focus-visible:outline-focus';

function SortControl({
  action,
  sort,
  sortName,
  context,
  filters,
  preservedQuantity,
}: {
  action: string;
  sort?: string;
  sortName: 'sort' | 'offerSort';
  context: string;
  filters: React.JSX.Element;
  preservedQuantity?: string;
}): React.JSX.Element {
  return (
    <form
      method="get"
      action={action}
      rel="noreferrer"
      className="flex flex-wrap items-end gap-4"
      aria-label="ترتیب پیشنهادها"
    >
      <ContextField context={context} />
      {filters}
      {preservedQuantity ? (
        <input type="hidden" name="quantity" value={preservedQuantity} />
      ) : (
        <SortQuantity />
      )}
      <label htmlFor="filter-sort" className="flex flex-col gap-1 text-sm text-content-muted">
        ترتیب
        <select id="filter-sort" name={sortName} defaultValue={sort ?? ''} className={CONTROL}>
          <option value="PRICE_ASC">ارزان‌ترین ابتدا</option>
          <option value="PRICE_DESC">گران‌ترین ابتدا</option>
          <option value="LEAD_TIME_ASC">کوتاه‌ترین زمان تحویل</option>
        </select>
      </label>

      <Button type="submit">اعمال</Button>
    </form>
  );
}

function confirmedForOrder(offer: Offer, standing: OfferSupplierState): boolean {
  return (
    offer.supplierQualification === 'QUALIFIED' &&
    standing === 'QUALIFIED' &&
    hasPermittedQuantity(offer)
  );
}

function OfferRows({
  context,
  comparison,
  offers,
  orderable,
  productKind,
  suppliers,
  supplierScope,
}: {
  context: string;
  comparison?: SupplierComparison;
  offers: OffersPage;
  orderable: ReadonlySet<Offer>;
  productKind: Product['kind'];
  suppliers: ReadonlyMap<string, SupplierSummary>;
  supplierScope?: SupplierRecordScope;
}) {
  if (offers.items.length === 0) {
    return (
      <EmptyState
        title="هیچ پیشنهادی منتشر نشده"
        description="اکنون هیچ تأمین‌کننده‌ای این کالا یا خدمت را عرضه نمی‌کند."
      />
    );
  }

  return (
    <TableScroll label="فهرست پیشنهادهای تأمین‌کنندگان">
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">فهرست پیشنهادهای تأمین‌کنندگان</caption>
        <thead>
          <tr className="border-b border-border text-start text-content-muted">
            <th scope="col" className="p-3 text-start font-medium">
              تأمین‌کننده
            </th>
            <th scope="col" className="p-3 text-start font-medium">
              قیمت واحد
            </th>
            <th scope="col" className="p-3 text-start font-medium">
              موجودی
            </th>
            <th scope="col" className="p-3 text-start font-medium">
              حداقل سفارش
            </th>
            <th scope="col" className="p-3 text-start font-medium">
              زمان تحویل
            </th>
            <th scope="col" className="p-3 text-start font-medium">
              احراز صلاحیت
            </th>
          </tr>
        </thead>
        <tbody>
          {offers.items.map((offer) => {
            const supplier = suppliers.get(offer.supplierOrganizationId);
            const standing = offerSupplierStanding(offer.supplierOrganizationId, supplier);
            // Standing withholds the name for a mismatched organization. A plain anchor
            // requests the private detail only on navigation, under the current session.
            const supplierHref =
              standing.name && supplier ? supplierRecordHref(supplierScope, supplier) : null;
            const rowId = offerRowId(offer.id);
            const reviewTarget =
              supplierHref && supplier && comparison && rowId
                ? reviewedOfferTarget(context, supplier, comparison.fromProduct, offer.id)
                : undefined;
            // Suspension is supplier-wide. GOODS_SUPPLY says nothing about service eligibility.
            const state =
              productKind === 'GOOD' || standing.state === 'SUSPENDED' ? standing.state : 'UNKNOWN';
            return (
              <tr
                key={offer.id}
                id={rowId}
                tabIndex={-1}
                className="group/offer scroll-mt-24 border-b border-border -outline-offset-2 outline-focus target:outline-2 has-target:outline-2"
              >
                <td
                  id={reviewTarget}
                  tabIndex={reviewTarget ? -1 : undefined}
                  className="scroll-mt-24 p-3"
                >
                  <span className="hidden text-xs font-medium text-accent-on-surface group-target/offer:block group-has-target/offer:block">
                    پیشنهاد مورد نظر
                  </span>
                  <IsolatedText className="wrap-anywhere">
                    {supplierHref ? (
                      <SupplierComparisonLink
                        href={supplierHref}
                        context={context}
                        comparison={
                          comparison && reviewTarget
                            ? { ...comparison, fromOffer: offer.id }
                            : comparison
                        }
                      >
                        {standing.name}
                      </SupplierComparisonLink>
                    ) : (
                      (standing.name ?? OFFER_SUPPLIER_NAME_UNKNOWN)
                    )}
                  </IsolatedText>
                  <div className="text-xs text-content-muted">
                    <OrganizationReference id={offer.supplierOrganizationId} />
                  </div>
                </td>
                <td className="p-3">
                  {formatMoney(offer.unitPriceMinor)}
                  {orderable.has(offer) && (
                    <OfferEstimate offerId={offer.id} version={offer.version} />
                  )}
                </td>
                <td className="p-3 text-content-muted">
                  {toPersianDigits(String(offer.availableQuantity))}
                  {!hasPermittedQuantity(offer) && (
                    <div className="text-xs font-medium">
                      {offer.availableQuantity === 0
                        ? 'ناموجود'
                        : offer.availableQuantity < offer.minimumQuantity
                          ? 'موجودی کمتر از حداقل سفارش'
                          : (minimumAmountIssue(offer) ?? 'حداقل سفارش بیش از سقف مجاز')}
                    </div>
                  )}
                </td>
                <td className="p-3 text-content-muted">
                  {toPersianDigits(String(offer.minimumQuantity))}
                </td>
                <td className="p-3 text-content-muted">
                  {toPersianDigits(String(offer.leadTimeDays))} روز
                </td>
                <td className="p-3">
                  <StatusBadge
                    status={STANDING_BADGE[state]}
                    label={offerSupplierStateLabel(state)}
                  />
                  {productKind === 'GOOD' && !confirmedForOrder(offer, state) && (
                    <div className="text-xs text-content-muted">فقط برای مقایسه</div>
                  )}
                  {orderable.has(offer) && (
                    <ChooseOffer
                      offerId={offer.id}
                      version={offer.version}
                      leadTimeDays={offer.leadTimeDays}
                    />
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableScroll>
  );
}

function OrderSection({
  context,
  reviewParams,
  orderable,
  ordering,
  productId,
  demoMode,
  product,
  suppliers,
}: {
  context: string;
  reviewParams: PlaceOrderFormProps['reviewParams'];
  product: Product;
  suppliers: ReadonlyMap<string, SupplierSummary>;
  orderable: readonly Offer[];
  ordering: NonNullable<OffersScreenProps['ordering']>;
  productId: string;
  demoMode: DemoMode;
}) {
  // A plain link back to this page: a full navigation, so a new submission id is minted.
  const newOrderHref = `/marketplace/${encodeURIComponent(productId)}`;

  return (
    <Section headingId="place-order" title="سفارش از یکی از پیشنهادها">
      {demoMode === 'REAL' ? (
        <EmptyState
          title="ثبت سفارش اکنون در دسترس نیست"
          description="در دورهٔ آزمایشی، ثبت سفارش فقط با پرداخت شبیه‌سازی‌شده امکان‌پذیر است."
        />
      ) : demoMode !== 'SIMULATED' ? (
        <MoneyActionWithheld title="ثبت سفارش اکنون در دسترس نیست" />
      ) : product.kind !== 'GOOD' ? (
        <EmptyState
          title="سفارش قطعات فقط برای کالاهاست"
          description="می‌توانید این پیشنهادها را مقایسه کنید. برای ثبت سفارش، یک کالا انتخاب کنید."
        />
      ) : (
        <PlaceOrderForm
          initialQuantity={ordering.initialQuantity}
          offers={orderable}
          product={{ name: product.name, sku: product.sku, unit: product.unit }}
          supplierNames={Object.fromEntries(
            orderable.flatMap((offer) => {
              const name = offerSupplierStanding(
                offer.supplierOrganizationId,
                suppliers.get(offer.supplierOrganizationId),
              ).name;
              return name ? [[offer.supplierOrganizationId, name]] : [];
            }),
          )}
          offerStamps={Object.fromEntries(
            orderable.map((offer) => [offer.id, ordering.stampOffer(offer)]),
          )}
          csrfToken={ordering.csrfToken}
          submissionId={ordering.mintSubmissionId()}
          context={context}
          reviewParams={reviewParams}
          newOrderHref={newOrderHref}
          productId={productId}
          binding={ordering.binding}
          sessionMaxAgeSeconds={ordering.sessionMaxAgeSeconds}
        />
      )}
    </Section>
  );
}

const NO_SUPPLIERS: ReadonlyMap<string, SupplierSummary> = new Map();

// contextHref leaves a bare path unbound. Even an unfiltered retry belongs to this organization.
const OFFERS_NAVIGATION = { from: 'offers' } as const;
const RETRY_STANDING = 'تلاش دوباره برای بررسی وضعیت تأمین‌کنندگان';

export function OffersScreen({
  context,
  product,
  offers,
  suppliers = NO_SUPPLIERS,
  supplierScope,
  productId,
  sellerPreview,
  sort,
  catalogue = {},
  ordering,
  demoMode,
}: OffersScreenProps): React.JSX.Element {
  const { q, category, limit, cursor, quantity = ordering?.initialQuantity } = catalogue;
  // A continuation keeps its catalogue sort, including the absence of one.
  const sortName = cursor ? 'offerSort' : 'sort';
  const selection = {
    ...catalogueParams({ q, category, limit, sort: cursor ? catalogue.sort : sort, quantity }),
    cursor,
  };
  const comparison =
    cursor && sort !== catalogue.sort ? { ...selection, offerSort: sort } : selection;
  const filters = (
    <>
      {sellerPreview && <input type="hidden" name="from" value={sellerPreview.from} />}
      {sellerPreview?.focus && <input type="hidden" name="focus" value={sellerPreview.focus} />}
      {q && <input type="hidden" name="q" value={q} />}
      {category && <input type="hidden" name="category" value={category} />}
      {limit && <input type="hidden" name="limit" value={limit} />}
      {cursor && <input type="hidden" name="cursor" value={cursor} />}
      {cursor && catalogue.sort && <input type="hidden" name="sort" value={catalogue.sort} />}
    </>
  );
  const backToResults = (
    <ButtonLink
      href={contextHref(context, '/marketplace', selection)}
      tone="quiet"
      referrerPolicy="no-referrer"
    >
      بازگشت به نتایج جست‌وجو
    </ButtonLink>
  );
  const comparisonPath = `/marketplace/${encodeURIComponent(productId)}`;
  const reviewParams = sellerPreview ? { ...comparison, ...sellerPreview } : comparison;
  const retryParams =
    sellerPreview || q || category || limit || sort || quantity || cursor
      ? reviewParams
      : OFFERS_NAVIGATION;
  const retryLink = (label: string): React.JSX.Element => (
    <ButtonLink
      href={contextHref(context, comparisonPath, retryParams)}
      tone="secondary"
      referrerPolicy="no-referrer"
    >
      {label}
    </ButtonLink>
  );
  const retry = retryLink('تلاش دوباره برای مشاهدهٔ پیشنهادها');

  if (
    product.kind === 'OK' &&
    (product.data.id !== productId ||
      (offers.kind === 'OK' && !validOfferSnapshot(productId, offers.data.items)))
  ) {
    return (
      <>
        <PageHeader title="مقایسهٔ پیشنهادها" />
        {backToResults}
        <DemoModeNotice mode={demoMode} />
        <Alert tone="warning">اطلاعات پیشنهادها معتبر نیست. صفحه را تازه کنید.</Alert>
        {retry}
      </>
    );
  }
  // Service eligibility cannot be inferred by reloading a GOODS_SUPPLY approval.
  const unknownStanding =
    product.kind === 'OK' &&
    product.data.kind === 'GOOD' &&
    offers.kind === 'OK' &&
    offers.data.items.some(
      ({ supplierOrganizationId: id }) =>
        offerSupplierStanding(id, suppliers.get(id)).state === 'UNKNOWN',
    );
  // Only expose row controls for the same offers the server will sign for checkout.
  const orderable =
    ordering &&
    product.kind === 'OK' &&
    product.data.kind === 'GOOD' &&
    demoMode === 'SIMULATED' &&
    offers.kind === 'OK'
      ? offers.data.items.filter((offer) => {
          const id = offer.supplierOrganizationId;
          if (id === ordering.organizationId) return false;
          return confirmedForOrder(offer, offerSupplierStanding(id, suppliers.get(id)).state);
        })
      : [];
  const title =
    product.kind === 'OK'
      ? product.data.name
      : product.kind === 'NOT_FOUND'
        ? 'کالا یا خدمت یافت نشد'
        : 'مقایسهٔ پیشنهادها';

  return (
    <OfferSelection>
      <PageHeader
        className="wrap-anywhere"
        title={<IsolatedText>{title}</IsolatedText>}
        description={
          product.kind === 'OK' ? (
            <>
              {productKindLabel(product.data.kind)} —{' '}
              <IsolatedText>{product.data.category}</IsolatedText> — واحد:{' '}
              <IsolatedText>{product.data.unit}</IsolatedText>
            </>
          ) : undefined
        }
      />

      {sellerPreview &&
      product.kind === 'OK' &&
      (offers.kind === 'OK' || offers.kind === 'NOT_FOUND') ? (
        <ButtonLink
          href={contextHref(
            context,
            `${SELLER_OFFERS}#seller-offers`,
            sellerPreview.focus ? { focus: sellerPreview.focus } : { productId },
          )}
          tone="quiet"
          referrerPolicy="no-referrer"
        >
          {sellerPreview.focus
            ? 'بازگشت به مدیریت پیشنهاد فروش انتخاب‌شده'
            : 'بازگشت به مدیریت پیشنهادهای فروش این کالا یا خدمت'}
        </ButtonLink>
      ) : (
        backToResults
      )}
      <DemoModeNotice mode={demoMode} />

      {product.kind === 'NOT_FOUND' ? (
        <EmptyState
          title="این کالا یا خدمت پیدا نشد"
          description="شناسه اشتباه است یا از کاتالوگ برداشته شده."
        />
      ) : null}

      {product.kind === 'FORBIDDEN' ? <NoAccessState /> : null}

      {product.kind === 'UNAVAILABLE' || product.kind === 'MALFORMED' ? (
        <div className="space-y-3">
          <ErrorState
            title="اطلاعات کالا یا خدمت دریافت نشد"
            correlationId={product.correlationId}
            code={
              product.kind === 'UNAVAILABLE' ? `UPSTREAM_${product.status}` : 'CONTRACT_MISMATCH'
            }
          />
          {retry}
        </div>
      ) : null}

      {product.kind === 'OK' ? (
        <Section headingId="offers" title="پیشنهادهای تأمین‌کنندگان">
          <SortControl
            action={comparisonPath}
            sort={sort}
            sortName={sortName}
            context={context}
            filters={filters}
            preservedQuantity={orderable.length === 0 ? quantity : undefined}
          />
          {orderable.length > 0 && <ComparisonQuantity />}

          {unknownStanding && (
            <Alert
              tone="info"
              actions={
                orderable.length > 0 ? (
                  // Mixed results have a live quantity. Read it without submitting the order form.
                  <form
                    method="get"
                    action={comparisonPath}
                    rel="noreferrer"
                    aria-label={RETRY_STANDING}
                  >
                    <ContextField context={context} />
                    {filters}
                    {sort && <input type="hidden" name={sortName} value={sort} />}
                    <SortQuantity />
                    <Button type="submit" tone="secondary">
                      {RETRY_STANDING}
                    </Button>
                  </form>
                ) : (
                  retryLink(RETRY_STANDING)
                )
              }
            >
              وضعیت صلاحیت برخی تأمین‌کنندگان مشخص نیست. پیشنهادهای آن‌ها فقط برای مقایسه نمایش داده
              می‌شوند.
            </Alert>
          )}

          {offers.kind === 'FORBIDDEN' ? <NoAccessState /> : null}
          {offers.kind === 'UNAVAILABLE' || offers.kind === 'MALFORMED' ? (
            <div className="space-y-3">
              <ErrorState
                title="پیشنهادهای تأمین‌کنندگان دریافت نشد"
                correlationId={offers.correlationId}
                code={
                  offers.kind === 'UNAVAILABLE' ? `UPSTREAM_${offers.status}` : 'CONTRACT_MISMATCH'
                }
              />
              {retry}
            </div>
          ) : null}
          {offers.kind === 'NOT_FOUND' ? (
            <EmptyState title="پیشنهادی یافت نشد" description="این مسیر در بازار پاسخی نداشت." />
          ) : null}
          {offers.kind === 'OK' ? (
            <OfferRows
              context={context}
              comparison={supplierComparison({ fromProduct: productId, ...comparison })}
              offers={offers.data}
              orderable={new Set(orderable)}
              productKind={product.data.kind}
              suppliers={suppliers}
              supplierScope={supplierScope}
            />
          ) : null}
        </Section>
      ) : null}

      {product.kind === 'OK' && offers.kind === 'OK' && ordering ? (
        <OrderSection
          context={context}
          reviewParams={reviewParams}
          orderable={orderable}
          product={product.data}
          suppliers={suppliers}
          ordering={ordering}
          productId={productId}
          demoMode={demoMode}
        />
      ) : null}
    </OfferSelection>
  );
}
