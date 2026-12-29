import type { ReactElement } from 'react';
import {
  Button,
  ButtonLink,
  EmptyState,
  Identifier,
  ErrorState,
  NoAccessState,
  PageHeader,
  Section,
  TableScroll,
} from '@/ui';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import type { DemoMode } from '@/lib/demo-mode';
import { productKindLabel } from '@/lib/labels';
import { formatMoney, toPersianDigits } from '@/lib/format';
import { PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';
import {
  MAX_CATALOGUE_QUERY,
  PRODUCT_SEARCH_LIMITS,
  type Product,
  type ProductPage,
  type ProductSearchQuery,
  type ProductSearchRequest,
  type ReadResult,
} from '@/server/marketplace';
import { contextHref, type InContext } from '@/lib/page-context';
import type { Binding } from '@/lib/unresolved-tenancy';
import { ContextField } from '@/app/ContextField';
import { offerLeaders, validOfferSnapshot, type OfferLeaders } from './offer-snapshot';
import { catalogueChoice } from './[productId]/offer-sort-choice';
import { CatalogueOfferButton } from './CatalogueOfferButton';

export type CatalogueSelection = ProductSearchQuery & { readonly quantity?: string };
export type CataloguePage = CatalogueSelection & Pick<ProductSearchRequest, 'cursor'>;
type CatalogueQuery = InContext<CataloguePage>;

const INVALID_PAGE_MESSAGE = 'پیوند این صفحه معتبر نیست. جست‌وجو را از صفحهٔ اول ادامه دهید.';

/** Matches searchProductsQuerySchema in the marketplace service. */
export const MAX_CATALOGUE_CATEGORY = 100;

/**
 * `/marketplace` — جست‌وجوی کالا و خدمت (docs/16 § ۱۶٫۶, role
 * `PROCUREMENT_USER`).
 *
 * A pure function of the search result, mirroring every other list screen in
 * this portal: filtering lives in the URL, so a filtered search is a link
 * somebody can send to a colleague, and every state the service can answer
 * with — a page of products, an empty catalogue, a filter that matched
 * nothing, a refusal, an outage — is renderable in a test.
 *
 * The starting price and shortest lead time may come from different
 * offers the acting organization can order directly in the same published snapshot.
 */

export interface MarketplaceScreenProps {
  readonly buyerOrganizationId: string | null;
  readonly choiceBinding?: Binding;
  readonly result:
    | ReadResult<ProductPage>
    | { readonly kind: 'INVALID_QUANTITY' | 'INVALID_FILTERS' | 'INVALID_CURSOR' };
  readonly query: CatalogueQuery;
  /** Issued by the route only for a transient catalogue read failure. */
  readonly retryContext?: string;
  /** What the provider says (`fetchDemoMode`, Q-14): «حالت نمایشی», nothing, or that it is unknown. */
  readonly demoMode: DemoMode;
}

const CONTROL =
  'rounded-md border border-border-strong bg-surface-base px-3 py-2 text-sm text-content ' +
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ' +
  'focus-visible:outline-focus';

function Filters({
  query,
  invalidQuantity,
}: {
  query: CatalogueQuery;
  invalidQuantity: boolean;
}): ReactElement {
  return (
    <form
      method="get"
      action="/marketplace"
      rel="noreferrer"
      className="flex flex-wrap items-end gap-4"
      aria-label="جست‌وجوی کالا و خدمت"
    >
      <ContextField context={query.context} />
      <label htmlFor="filter-q" className="flex flex-col gap-1 text-sm text-content-muted">
        <span id="filter-q-label">جست‌وجو</span>
        <input
          id="filter-q"
          name="q"
          type="search"
          // The wrapping label already names it; `aria-labelledby` says so in a
          // way a static analyser can see, which is what the accessibility lint
          // rule asks of a control it can read in full (`AssetsScreen` sets
          // the same precedent).
          aria-labelledby="filter-q-label"
          maxLength={MAX_CATALOGUE_QUERY}
          defaultValue={query.q ?? ''}
          className={CONTROL}
        />
      </label>

      <label htmlFor="filter-category" className="flex flex-col gap-1 text-sm text-content-muted">
        <span id="filter-category-label">دسته</span>
        <input
          id="filter-category"
          name="category"
          type="search"
          aria-labelledby="filter-category-label"
          maxLength={MAX_CATALOGUE_CATEGORY}
          defaultValue={query.category ?? ''}
          className={CONTROL}
        />
      </label>

      <label htmlFor="filter-quantity" className="flex flex-col gap-1 text-sm text-content-muted">
        <span id="filter-quantity-label">تعداد درخواستی (اختیاری)</span>
        <input
          key={query.quantity ?? ''}
          id="filter-quantity"
          name="quantity"
          inputMode="numeric"
          dir="ltr"
          aria-labelledby="filter-quantity-label"
          aria-invalid={invalidQuantity}
          aria-describedby={invalidQuantity ? 'quantity-error' : undefined}
          defaultValue={query.quantity ?? ''}
          className={CONTROL}
        />
      </label>

      <label htmlFor="filter-sort" className="flex flex-col gap-1 text-sm text-content-muted">
        ترتیب
        <select id="filter-sort" name="sort" defaultValue={query.sort ?? ''} className={CONTROL}>
          <option value="PRICE_ASC">ارزان‌ترین ابتدا</option>
          <option value="PRICE_DESC">گران‌ترین ابتدا</option>
          <option value="LEAD_TIME_ASC">کوتاه‌ترین زمان تحویل</option>
        </select>
      </label>

      <label htmlFor="filter-limit" className="flex flex-col gap-1 text-sm text-content-muted">
        تعداد نتایج
        <select
          id="filter-limit"
          name="limit"
          defaultValue={query.limit ?? PRODUCT_SEARCH_LIMITS[0]}
          className={CONTROL}
        >
          {PRODUCT_SEARCH_LIMITS.map((limit) => (
            <option key={limit} value={limit}>
              {toPersianDigits(String(limit))}
            </option>
          ))}
        </select>
      </label>

      <Button type="submit">جست‌وجو</Button>
    </form>
  );
}

type Buyer = Pick<MarketplaceScreenProps, 'buyerOrganizationId' | 'choiceBinding'>;

// A missing or invalid snapshot (undefined) is distinct from a known lack of eligible offers (null).
type Terms =
  { minimum: bigint; shortest: number; splitTerms: OfferLeaders | null } | null | undefined;

function offerTerms(
  { id, kind, offers }: Product,
  buyerOrganizationId: string | null,
  quantity: number | undefined,
): Terms {
  if (!offers.length || !validOfferSnapshot(id, offers)) return undefined;

  const leaders = kind === 'GOOD' ? offerLeaders(offers, buyerOrganizationId, quantity) : null;
  if (!leaders) return null;
  return {
    minimum: BigInt(leaders.cheapest.unitPriceMinor),
    shortest: leaders.fastest.leadTimeDays,
    splitTerms: leaders.cheapest.id === leaders.fastest.id ? null : leaders,
  };
}

function OfferSummary({ terms }: { terms: Terms }): ReactElement {
  if (!terms) {
    return (
      <td colSpan={2} className="p-3 text-content-muted">
        {terms === undefined ? '—' : 'ناموجود برای سفارش'}
      </td>
    );
  }
  return (
    <>
      <td className="p-3">{formatMoney(terms.minimum)}</td>
      <td className="p-3">{toPersianDigits(String(terms.shortest))} روز</td>
    </>
  );
}

/** Only the applied search belongs on both legs of a comparison. */
export function catalogueParams({
  q,
  category,
  sort,
  quantity,
  limit,
}: CatalogueSelection): Record<keyof CatalogueSelection, string | undefined> {
  return { q, category, sort, quantity, limit: limit?.toString() };
}

function comparisonHref(productId: string, query: CatalogueQuery): string {
  const path = `/marketplace/${encodeURIComponent(productId)}`;
  return contextHref(query.context, path, {
    ...catalogueParams(query),
    cursor: query.cursor,
  });
}

function OfferChoices({
  product,
  query,
  leaders,
  binding,
}: {
  product: Product;
  query: CatalogueQuery;
  leaders: OfferLeaders;
  binding: Binding;
}): ReactElement {
  return (
    <form
      method="get"
      action={`/marketplace/${encodeURIComponent(product.id)}`}
      rel="noreferrer"
      aria-label={`انتخاب پیشنهاد برای ${product.name}`}
      dir="rtl"
      className="mt-2 flex flex-wrap gap-2"
    >
      <ContextField context={query.context} />
      {Object.entries({ ...catalogueParams(query), cursor: query.cursor }).map(([name, value]) =>
        value === undefined ? null : <input key={name} type="hidden" name={name} value={value} />,
      )}
      {(['cheapest', 'fastest'] as const).map((pick) => {
        const offer = leaders[pick];
        return (
          <CatalogueOfferButton
            key={pick}
            pick={pick}
            choice={catalogueChoice(binding, query, product.unit, pick, offer)}
          >
            <span>
              {pick === 'cheapest' ? 'انتخاب ارزان‌ترین پیشنهاد' : 'انتخاب سریع‌ترین پیشنهاد'}
              <span className="block font-normal">
                هر واحد {formatMoney(BigInt(offer.unitPriceMinor))}، تحویل در{' '}
                {toPersianDigits(String(offer.leadTimeDays))} روز
              </span>
            </span>
          </CatalogueOfferButton>
        );
      })}
    </form>
  );
}

function ProductRows({
  page,
  query,
  buyerOrganizationId,
  choiceBinding,
}: Buyer & { page: ProductPage; query: CatalogueQuery }): ReactElement {
  const quantity = query.quantity === undefined ? undefined : Number(query.quantity);
  const rows = page.items.map((product) => ({
    product,
    terms: offerTerms(product, buyerOrganizationId, quantity),
  }));
  let matchingProducts = 0;
  let unmatchedProducts = 0;
  let unknownProducts = 0;
  if (quantity !== undefined) {
    for (const { terms } of rows) {
      if (terms === undefined) unknownProducts++;
      else if (terms === null) unmatchedProducts++;
      else matchingProducts++;
    }

    // The service has already limited the page. Rank only this window by the displayed terms.
    rows.sort(({ terms: a }, { terms: b }) => {
      if (!a) return b ? 1 : 0;
      if (!b) return -1;
      if (query.sort === 'LEAD_TIME_ASC') return a.shortest - b.shortest;
      if (a.minimum === b.minimum) return 0;
      const direction = query.sort === 'PRICE_DESC' ? -1 : 1;
      return a.minimum < b.minimum ? -direction : direction;
    });
  }
  return (
    <>
      {quantity !== undefined ? (
        <p dir="rtl" className="mb-2 text-start text-sm text-content-muted">
          برای تعداد درخواستی در همین صفحه، {toPersianDigits(String(matchingProducts))} محصول با
          پیشنهاد منطبق و {toPersianDigits(String(unmatchedProducts))} محصول بدون پیشنهاد منطبق
          نمایش داده می‌شود.
          {unknownProducts > 0
            ? ` وضعیت پیشنهاد برای ${toPersianDigits(String(unknownProducts))} محصول نامشخص است.`
            : null}
        </p>
      ) : null}
      <TableScroll label="فهرست کالا و خدمت">
        <table className="w-full border-collapse text-sm">
          <caption className="sr-only">فهرست کالا و خدمت</caption>
          <thead>
            <tr className="border-b border-border text-start text-content-muted">
              <th scope="col" className="p-3 text-start font-medium">
                نام
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                دسته
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                نوع
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                {query.quantity ? 'کمترین قیمت واحد' : 'شروع قیمت'}
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                کوتاه‌ترین زمان تحویل
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                تعداد پیشنهاد
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ product, terms }) => (
              <tr key={product.id} className="border-b border-border">
                <td className="p-3">
                  <a
                    href={comparisonHref(product.id, query)}
                    referrerPolicy="no-referrer"
                    className="text-accent-on-surface underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                  >
                    {product.name}
                  </a>
                  <div className="text-content-muted">
                    <Identifier>{product.id}</Identifier>
                  </div>
                  {terms?.splitTerms ? (
                    <>
                      <p dir="rtl" className="mt-1 text-start text-sm text-content-muted">
                        کمترین قیمت و سریع‌ترین تحویل در دو پیشنهاد جداگانه‌اند.
                      </p>
                      {choiceBinding && (
                        <OfferChoices
                          product={product}
                          query={query}
                          leaders={terms.splitTerms}
                          binding={choiceBinding}
                        />
                      )}
                    </>
                  ) : null}
                </td>
                <td className="p-3 text-content-muted">{product.category}</td>
                <td className="p-3 text-content-muted">{productKindLabel(product.kind)}</td>
                <OfferSummary terms={terms} />
                <td className="p-3 text-content-muted">
                  {toPersianDigits(String(product.offers.length))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
    </>
  );
}

export function MarketplaceScreen({
  result,
  query,
  retryContext,
  demoMode,
  buyerOrganizationId,
  choiceBinding,
}: MarketplaceScreenProps): ReactElement {
  const filtered = Boolean(query.q || query.category);
  const limit = query.limit ?? PRODUCT_SEARCH_LIMITS[0];
  const maximum = PRODUCT_SEARCH_LIMITS.at(-1);
  const criteria = catalogueParams(query);
  const continued = query.cursor !== undefined;
  const rejectedCursor = result.kind === 'UNAVAILABLE' && result.status === 400 && continued;
  const showFirstPage =
    result.kind === 'INVALID_CURSOR' || rejectedCursor || (result.kind === 'OK' && continued);
  const nextCursor = result.kind === 'OK' ? result.data.nextCursor : undefined;
  const retryHref = retryContext
    ? contextHref(query.context, '/marketplace', {
        ...criteria,
        cursor: query.cursor,
        retryContext,
      })
    : undefined;

  return (
    <>
      <PageHeader
        title="جست‌وجوی کالا و خدمت"
        description="همهٔ پیشنهادهای منتشرشده را مقایسه کنید. قیمت و زمان تحویل فقط از پیشنهادهای قابل سفارشِ تأمین‌کنندگان دارای صلاحیت محاسبه می‌شوند."
      />

      <DemoModeNotice mode={demoMode} />

      <Section headingId="filters" title="جست‌وجو">
        <Filters query={query} invalidQuantity={result.kind === 'INVALID_QUANTITY'} />
        {result.kind === 'INVALID_FILTERS' ? (
          <p role="alert" className="mt-2 text-sm">
            عبارت جست‌وجو یا دسته معتبر نیست. برای جست‌وجو حداکثر{' '}
            {toPersianDigits(String(MAX_CATALOGUE_QUERY))} نویسه و برای دسته حداکثر{' '}
            {toPersianDigits(String(MAX_CATALOGUE_CATEGORY))} نویسه وارد کنید.
          </p>
        ) : null}
        {result.kind === 'INVALID_QUANTITY' ? (
          <p id="quantity-error" role="alert" className="mt-2 text-sm">
            تعداد درخواستی باید عددی صحیح از ۱ تا{' '}
            {toPersianDigits(String(PLACE_ORDER_LIMITS.quantity.max))} باشد.
          </p>
        ) : null}
        <p className="mt-2 text-sm text-content-muted">
          در هر صفحه حداکثر {toPersianDigits(String(maximum))} نتیجه به ترتیب انتخابی نمایش داده
          می‌شود.
        </p>
      </Section>

      <Section headingId="products" title="فهرست">
        {result.kind === 'FORBIDDEN' ? <NoAccessState /> : null}

        {result.kind === 'INVALID_CURSOR' ? (
          <p role="alert" className="text-sm">
            {INVALID_PAGE_MESSAGE}
          </p>
        ) : null}

        {result.kind === 'UNAVAILABLE' ? (
          <div dir="rtl" className="flex flex-col items-center gap-3">
            <ErrorState
              className="w-full"
              description={
                rejectedCursor
                  ? INVALID_PAGE_MESSAGE
                  : retryHref
                    ? 'فهرست کالا و خدمت در دسترس نیست. کمی بعد همین جست‌وجو را تکرار کنید.'
                    : 'درخواست دریافت فهرست کالا و خدمت پذیرفته نشد.'
              }
              correlationId={result.correlationId}
              code={`UPSTREAM_${result.status}`}
            />
            {retryHref ? (
              <ButtonLink href={retryHref} tone="secondary" referrerPolicy="no-referrer">
                تلاش دوباره برای جست‌وجوی کالا و خدمت
              </ButtonLink>
            ) : null}
          </div>
        ) : null}

        {result.kind === 'MALFORMED' ? (
          <ErrorState
            description="پاسخ فهرست کالا و خدمت معتبر نیست و نمایش داده نمی‌شود."
            correlationId={result.correlationId}
            code="CONTRACT_MISMATCH"
          />
        ) : null}

        {result.kind === 'NOT_FOUND' ? (
          <EmptyState title="فهرستی یافت نشد" description="این مسیر در بازار پاسخی نداشت." />
        ) : null}

        {result.kind === 'OK' && result.data.items.length === 0 ? (
          continued ? (
            <EmptyState
              title="در این صفحه نتیجه‌ای نیست"
              description="برای دیدن نتایج به صفحهٔ اول برگردید."
            />
          ) : filtered ? (
            <EmptyState
              title="چیزی با این جست‌وجو پیدا نشد"
              description="واژه یا دسته را تغییر دهید."
              action={
                <a
                  href={
                    query.quantity
                      ? contextHref(query.context, '/marketplace', { quantity: query.quantity })
                      : '/marketplace'
                  }
                  className="text-accent-on-surface underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                >
                  نمایش همه
                </a>
              }
            />
          ) : (
            <EmptyState
              title="هنوز کالا یا خدمتی عرضه نشده"
              description="با انتشار نخستین پیشنهاد یک تأمین‌کننده، همین‌جا دیده می‌شود."
            />
          )
        ) : null}

        {result.kind === 'OK' && result.data.items.length > 0 ? (
          <>
            {query.quantity ? (
              <p className="mb-2 text-sm text-content-muted">
                قیمت و زمان تحویل برای تعداد {toPersianDigits(query.quantity)} محاسبه شده‌اند و ممکن
                است از دو پیشنهاد متفاوت باشند. ترتیب بر اساس این تعداد فقط در همین فهرست اعمال
                می‌شود.
              </p>
            ) : null}
            {nextCursor === undefined && result.data.items.length === limit ? (
              <p className="mb-2 text-sm text-content-muted">
                {limit === maximum
                  ? 'برای یافتن نتایج دیگر، واژهٔ جست‌وجو یا دسته را دقیق‌تر کنید.'
                  : 'برای دیدن نتایج بیشتر، تعداد نتایج را افزایش دهید و دوباره جست‌وجو کنید.'}
              </p>
            ) : null}
            <ProductRows
              page={result.data}
              query={query}
              buyerOrganizationId={buyerOrganizationId}
              choiceBinding={demoMode === 'SIMULATED' ? choiceBinding : undefined}
            />
          </>
        ) : null}
        {showFirstPage || nextCursor ? (
          <nav dir="rtl" aria-label="صفحه‌بندی نتایج جست‌وجو" className="mt-4 flex flex-wrap gap-2">
            {showFirstPage ? (
              <ButtonLink
                href={contextHref(query.context, '/marketplace', criteria)}
                tone="secondary"
                referrerPolicy="no-referrer"
              >
                بازگشت به صفحهٔ اول
              </ButtonLink>
            ) : null}
            {nextCursor ? (
              <ButtonLink
                href={contextHref(query.context, '/marketplace', {
                  ...criteria,
                  cursor: nextCursor,
                })}
                tone="secondary"
                referrerPolicy="no-referrer"
              >
                صفحهٔ بعد
              </ButtonLink>
            ) : null}
          </nav>
        ) : null}
      </Section>
    </>
  );
}
