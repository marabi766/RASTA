import { CatalogueLimitField, CatalogueSearchField } from '@/app/CatalogueSearchFields';
import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';
import { z } from 'zod';
import { ContextField } from '@/app/ContextField';
import { toPersianDigits } from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
import {
  catalogueQuery,
  MAX_CATALOGUE_QUERY,
  PRODUCT_SEARCH_LIMITS,
  searchCatalogueChoices,
} from '@/server/marketplace';
import { pageContext, pageHref, pageParams, type PageParams } from '@/server/page-context';
import { FLASH_PARAM } from '@/lib/form-fields';
import { readFlash } from '@/server/flash';
import type { WebSession } from '@/server/session';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import {
  STATUS_LABELS,
  sellerForm,
  ProductLabel,
  OffersTable,
  sellerPerformance,
  sellerShell,
  focusedOffer,
} from './SellerOffersView';
import {
  readSavedOfferLink,
  isLowStock,
  listSellerOffers,
  OFFER_SAVED,
  sellerOfferFilter,
  sellerProductFilter,
  parseSellerOfferQuery,
  type SellerOffer,
  type SellerOfferFilters,
} from '@/server/seller-offers';
import {
  Alert,
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  Section,
} from '@/ui';

export const dynamic = 'force-dynamic';

const HTTP_UNAUTHORIZED = 401;
const HTTP_SERVER_ERROR_MIN = 500;
const MAX_OFFER_CURSORS = 16;
const OFFER_HISTORY_SECONDS = 55 * 60;

type CatalogueOrigin = { returnQ: string; returnLimit: string | undefined };
type OfferListParams = SellerOfferFilters & Partial<CatalogueOrigin>;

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

function offerPosition(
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

function offerPageHref(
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
  return pageHref(session, '/marketplace/offers', { ...filters, cursor: cursors.at(-1), history });
}

function catalogueLimit(
  raw: PageParams[string],
): (typeof PRODUCT_SEARCH_LIMITS)[number] | undefined {
  return PRODUCT_SEARCH_LIMITS.find((value) => String(value) === raw);
}

function catalogueOrigin(params: PageParams): CatalogueOrigin | undefined {
  if (params.q !== undefined || params.limit !== undefined) return undefined;
  const query = catalogueQuery.safeParse(params.returnQ);
  const limit = catalogueLimit(params.returnLimit);
  if (!query.success || (params.returnLimit !== undefined && limit === undefined)) return undefined;
  return { returnQ: query.data, returnLimit: limit?.toString() };
}

function OfferStatusSummary({
  session,
  offers,
  filters,
}: {
  session: WebSession;
  offers: readonly SellerOffer[];
  filters: OfferListParams;
}): ReactElement {
  const counts = new Map<SellerOffer['status'], number>();
  for (const { status } of offers) {
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }

  return (
    <section aria-labelledby="offer-status-summary" dir="rtl" className="mb-4">
      <h3 id="offer-status-summary" className="mb-2 text-sm font-semibold">
        وضعیت پیشنهادهای همین صفحه
      </h3>
      <p className="mb-2 text-sm text-content-muted">
        {`پیشنهادهای فعال با موجودی کمتر از حداقل سفارش: ${toPersianDigits(String(offers.filter(isLowStock).length))}`}
      </p>
      <ul className="flex flex-wrap gap-2">
        {[...counts].map(([status, count]) => (
          <li key={status}>
            <ButtonLink
              href={pageHref(session, '/marketplace/offers', { ...filters, status })}
              tone="secondary"
            >
              {`${STATUS_LABELS[status]}، ${toPersianDigits(String(count))} پیشنهاد`}
            </ButtonLink>
          </li>
        ))}
      </ul>
    </section>
  );
}

async function newOffer(
  session: WebSession,
  { q, limit: rawLimit }: PageParams,
  filters: OfferListParams,
): Promise<ReactElement> {
  const { status, offerQ, productId, returnQ, returnLimit } = filters;
  const query = catalogueQuery.safeParse(q);
  const limit = catalogueLimit(rawLimit);
  const invalidLimit = rawLimit !== undefined && limit === undefined;
  const selectedLimit = limit ?? catalogueLimit(returnLimit) ?? PRODUCT_SEARCH_LIMITS[0];
  const searchText = query.data ?? returnQ ?? '';
  const result =
    query.success && !invalidLimit
      ? await searchCatalogueChoices(session, query.data, limit)
      : null;
  return (
    <>
      <p className="mt-2 text-sm text-content-muted">
        جست‌وجو با نام یا کد، کالاها و خدمات دارای پیشنهاد منتشرشده را نشان می‌دهد. برای ثبت نخستین
        پیشنهاد، می‌توانید شناسهٔ کامل کالا یا خدمت را جست‌وجو کنید.
      </p>
      <form
        method="get"
        action="/marketplace/offers"
        aria-label="جست‌وجوی کالا و خدمت"
        className="my-3 grid gap-3 sm:grid-cols-field-actions sm:items-end"
      >
        <ContextField context={pageContext(session)} />
        {status && <input type="hidden" name="status" value={status} />}
        {offerQ && <input type="hidden" name="offerQ" value={offerQ} />}
        {productId && <input type="hidden" name="productId" value={productId} />}
        <CatalogueSearchField
          name="q"
          label="نام یا کد کالا یا خدمت"
          value={searchText}
          maxLength={MAX_CATALOGUE_QUERY}
          required
        />
        <CatalogueLimitField options={PRODUCT_SEARCH_LIMITS} selected={selectedLimit} />
        <Button type="submit">جست‌وجو در فهرست</Button>
      </form>
      {invalidLimit && (
        <Alert tone="warning" title="تعداد نتایج معتبر نیست">
          تعداد نتایج را از فهرست انتخاب کنید و دوباره جست‌وجو کنید.
        </Alert>
      )}
      {q !== undefined && !query.success && (
        <Alert tone="warning" title="جست‌وجوی نامعتبر">
          یک عبارت جست‌وجو تا {toPersianDigits(String(MAX_CATALOGUE_QUERY))} نویسه وارد کنید.
        </Alert>
      )}
      {result?.kind === 'FORBIDDEN' && <NoAccessState />}
      {result && result.kind !== 'OK' && result.kind !== 'FORBIDDEN' && (
        <Alert
          tone="warning"
          title="دریافت فهرست کالا و خدمت ممکن نشد"
          actions={
            result.kind === 'UNAVAILABLE' && result.status >= HTTP_SERVER_ERROR_MIN ? (
              <ButtonLink
                href={pageHref(session, '/marketplace/offers', {
                  ...filters,
                  q: query.data,
                  limit: limit?.toString(),
                })}
                tone="secondary"
              >
                جست‌وجوی دوبارهٔ کالا و خدمت
              </ButtonLink>
            ) : undefined
          }
        >
          کمی بعد دوباره جست‌وجو کنید.
        </Alert>
      )}
      {result?.kind === 'OK' && result.data.items.length >= selectedLimit && (
        <p className="text-sm text-content-muted">
          {selectedLimit === PRODUCT_SEARCH_LIMITS.at(-1)
            ? 'اگر کالای موردنظر را نمی‌بینید، نام دقیق‌تر یا کد آن را جست‌وجو کنید.'
            : 'برای دیدن موارد بیشتر، تعداد نتایج را افزایش دهید و دوباره جست‌وجو کنید.'}
        </p>
      )}
      {result?.kind === 'OK' &&
        (result.data.items.length ? (
          <>
            <details className="my-4">
              <summary className="cursor-pointer font-medium">
                بررسی پیشنهادهای سازمان پیش از ثبت پیشنهاد جدید
              </summary>
              <ul className="mt-2 grid gap-2 sm:grid-cols-2">
                {result.data.items.map((product) => (
                  <li key={product.id} className="min-w-0">
                    <ButtonLink
                      tone="quiet"
                      className="h-auto max-w-full flex-col items-start text-start whitespace-normal"
                      href={pageHref(session, '/marketplace/offers#seller-offers', {
                        productId: product.id,
                        returnQ: query.data,
                        returnLimit: limit?.toString(),
                      })}
                    >
                      مشاهدهٔ پیشنهادهای سازمان برای
                      <ProductLabel id={product.id} product={product} />
                    </ButtonLink>
                  </li>
                ))}
              </ul>
            </details>
            {sellerForm(session, null, result.data.items)}
          </>
        ) : (
          <EmptyState
            title="کالا یا خدمتی پیدا نشد"
            description="نام دیگری بنویسید یا با کد دقیق جست‌وجو کنید."
          />
        ))}
    </>
  );
}

function savedOfferAction(
  session: WebSession,
  params: PageParams,
): { offerId: string; link: ReactElement } | null {
  const { saved } = params;
  if (typeof saved !== 'string') return null;
  const offer = readSavedOfferLink(session, saved);
  if (!offer || !readFlash(session, params[FLASH_PARAM], offer.offerId, [OFFER_SAVED])) return null;
  return {
    offerId: offer.offerId,
    link: (
      <ButtonLink href={pageHref(session, '/marketplace/offers', { focus: saved })} tone="quiet">
        مشاهدهٔ پیشنهاد ذخیره‌شده
      </ButtonLink>
    ),
  };
}

export default async function SellerOffersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/marketplace/offers');

  const params = await pageParams(session, searchParams);
  if (params.focus !== undefined || params.stockFocus !== undefined || params.resume !== undefined)
    return focusedOffer(session, params);
  const offerQ = parseSellerOfferQuery(params.offerQ).data;
  const productId = sellerProductFilter.safeParse(params.productId).data;
  const status = sellerOfferFilter.options.find((value) => value === params.status);
  const filters = { status, offerQ, productId };
  // Catalogue navigation belongs to GET links only, never the signed offer worklist.
  const origin = productId ? catalogueOrigin(params) : undefined;
  const listParams = { ...filters, ...origin };
  const position = offerPosition(session, listParams, params);
  // A non-scalar cursor follows the adapter's local rejection path after its
  // seller and filter checks, without fetching or reflecting a bad history.
  const cursor = position ? params.cursor : [];
  const result = await listSellerOffers(
    session,
    cursor,
    params.status,
    params.offerQ,
    params.productId,
  );
  if (result.kind === 'UNAVAILABLE' && result.status === HTTP_UNAUTHORIZED) {
    return sellerShell(session, null, <NoAccessState />);
  }
  const { cursors, truncated } = position ?? { cursors: [], truncated: false };
  const previous =
    result.kind === 'OK' && cursors.length > (truncated ? 1 : 0)
      ? offerPageHref(session, listParams, cursors.slice(0, -1), truncated)
      : undefined;
  const nextCursor = result.kind === 'OK' ? result.data.nextCursor : null;
  const next =
    nextCursor && !cursors.includes(nextCursor)
      ? offerPageHref(session, listParams, [...cursors, nextCursor], truncated)
      : undefined;
  const showFirst =
    cursor !== undefined &&
    result.kind !== 'FORBIDDEN' &&
    result.kind !== 'INVALID_STATUS' &&
    result.kind !== 'INVALID_PRODUCT' &&
    result.kind !== 'INVALID_SEARCH';
  const [mode, performance] =
    result.kind === 'OK'
      ? await Promise.all([fetchDemoMode(session), sellerPerformance(session, result.data.items)])
      : [null, null];

  const saved = savedOfferAction(session, params);
  const listRetry =
    result.kind === 'UNAVAILABLE' && result.status >= HTTP_SERVER_ERROR_MIN ? (
      <ButtonLink
        href={pageHref(session, '/marketplace/offers', {
          ...listParams,
          cursor: typeof cursor === 'string' ? cursor : undefined,
          history: typeof params.history === 'string' ? params.history : undefined,
        })}
        tone="secondary"
      >
        دریافت دوبارهٔ فهرست پیشنهادها
      </ButtonLink>
    ) : undefined;

  return sellerShell(
    session,
    mode,
    <>
      {result.kind === 'OK' && saved && (
        <Alert tone="success" title="درخواست شما ثبت شد">
          {result.data.items.some(({ id }) => id === saved.offerId)
            ? 'وضعیت فعلی پیشنهاد را در فهرست بررسی کنید.'
            : saved.link}
        </Alert>
      )}
      {result.kind === 'OK' && status !== 'SUSPENDED' && (
        <Section headingId="seller-offer-create" title="پیشنهاد جدید">
          <p className="text-sm">
            پیش‌نویس برای خریداران نمایش داده نمی‌شود. می‌توانید بعداً آن را از فهرست پیشنهادها
            منتشر کنید.
          </p>
          <p className="text-sm text-content-muted">
            موجودی اعلام‌شده، توان تأمین شماست و موجودی انبار را تغییر نمی‌دهد. قیمت سفارش‌های
            ثبت‌شده با ویرایش پیشنهاد تغییر نمی‌کند.
          </p>
          {await newOffer(session, params, listParams)}
        </Section>
      )}
      <Section headingId="seller-offers" title="فهرست پیشنهادها">
        {result.kind === 'FORBIDDEN' && <NoAccessState />}
        {result.kind === 'INVALID_PRODUCT' && (
          <Alert tone="warning" title="شناسهٔ کالا یا خدمت معتبر نیست">
            فیلتر کالا یا خدمت را پاک کنید و دوباره جست‌وجو کنید.
          </Alert>
        )}
        {result.kind !== 'FORBIDDEN' && (productId || result.kind === 'INVALID_PRODUCT') && (
          <div className="my-3 flex flex-wrap items-center gap-3 wrap-anywhere">
            {productId && (
              <span>
                شناسهٔ کالا یا خدمت <Identifier>{productId}</Identifier>
              </span>
            )}
            {origin && (
              <ButtonLink
                href={pageHref(session, '/marketplace/offers#seller-offer-create', {
                  q: origin.returnQ,
                  limit: origin.returnLimit,
                })}
                tone="secondary"
              >
                بازگشت به نتایج جست‌وجوی کالا و خدمت
              </ButtonLink>
            )}
            <ButtonLink
              href={contextHref(
                pageContext(session),
                '/marketplace/offers',
                { status, offerQ },
                { bindPath: true },
              )}
              tone="quiet"
            >
              پاک کردن فیلتر کالا یا خدمت
            </ButtonLink>
          </div>
        )}
        {result.kind !== 'FORBIDDEN' && (
          <form
            method="get"
            action="/marketplace/offers"
            aria-label="جست‌وجوی پیشنهادهای فروش"
            className="my-3 flex flex-wrap items-end gap-3"
          >
            <ContextField context={pageContext(session)} />
            {status && <input type="hidden" name="status" value={status} />}
            {productId && <input type="hidden" name="productId" value={productId} />}
            {origin && <input type="hidden" name="returnQ" value={origin.returnQ} />}
            {origin?.returnLimit && (
              <input type="hidden" name="returnLimit" value={origin.returnLimit} />
            )}
            <div className="min-w-0 grow">
              <CatalogueSearchField
                name="offerQ"
                label="نام یا کد کالا یا خدمت، یا شناسهٔ کامل پیشنهاد"
                value={offerQ ?? ''}
                maxLength={MAX_CATALOGUE_QUERY}
              />
            </div>
            <Button type="submit">جست‌وجو در پیشنهادها</Button>
            {offerQ && (
              <ButtonLink
                href={pageHref(session, '/marketplace/offers', { status, productId, ...origin })}
                tone="quiet"
              >
                پاک کردن جست‌وجو
              </ButtonLink>
            )}
          </form>
        )}
        {result.kind === 'INVALID_SEARCH' && (
          <Alert tone="warning" title="عبارت جست‌وجوی پیشنهادها معتبر نیست">
            نام، کد یا شناسه را تا {toPersianDigits(String(MAX_CATALOGUE_QUERY))} نویسه وارد کنید.
          </Alert>
        )}
        {result.kind !== 'FORBIDDEN' && (
          <nav aria-label="فیلتر وضعیت پیشنهادها" className="mb-4 flex flex-wrap gap-2">
            {[undefined, ...sellerOfferFilter.options].map((value) => {
              const active = result.kind !== 'INVALID_STATUS' && status === value;
              return (
                <ButtonLink
                  key={value ?? 'all'}
                  href={pageHref(session, '/marketplace/offers', { ...listParams, status: value })}
                  aria-current={active ? 'page' : undefined}
                  tone={active ? 'primary' : 'secondary'}
                >
                  {value ? STATUS_LABELS[value] : 'همهٔ وضعیت‌ها'}
                </ButtonLink>
              );
            })}
          </nav>
        )}
        {result.kind === 'INVALID_STATUS' && (
          <Alert tone="warning" title="وضعیت انتخاب‌شده معتبر نیست">
            یکی از وضعیت‌های بالا را انتخاب کنید.
          </Alert>
        )}
        {result.kind === 'INVALID_CURSOR' && (
          <Alert tone="warning" title="پیوند این صفحه معتبر نیست">
            فهرست پیشنهادها را از صفحهٔ نخست باز کنید.
          </Alert>
        )}
        {(result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') && (
          <ErrorState
            title="دریافت پیشنهادها ممکن نشد"
            description={
              saved ? (
                <span className="flex flex-wrap justify-center gap-2">
                  {saved.link}
                  {listRetry}
                </span>
              ) : (
                listRetry
              )
            }
            correlationId={result.correlationId}
            code={result.kind === 'MALFORMED' ? 'CONTRACT_MISMATCH' : `UPSTREAM_${result.status}`}
          />
        )}
        {result.kind === 'OK' &&
          (result.data.items.length === 0 ? (
            <EmptyState
              title={
                showFirst
                  ? 'به پایان فهرست رسیدید'
                  : offerQ
                    ? 'پیشنهادی با این عبارت پیدا نشد'
                    : status === 'LOW_STOCK'
                      ? 'هیچ پیشنهاد منتشرشده‌ای کمبود موجودی ندارد'
                      : status
                        ? 'پیشنهادی با این وضعیت پیدا نشد'
                        : productId
                          ? 'برای این کالا یا خدمت پیشنهادی پیدا نشد'
                          : 'هنوز پیشنهادی ثبت نشده است'
              }
              description={
                showFirst
                  ? 'پیشنهاد دیگری برای نمایش وجود ندارد.'
                  : offerQ
                    ? 'شناسهٔ کامل پیشنهاد را از ردیف سفارش کپی کنید، نام یا کد دیگری وارد کنید یا جست‌وجو را پاک کنید.'
                    : status
                      ? 'برای دیدن پیشنهادها در همهٔ وضعیت‌ها، «همهٔ وضعیت‌ها» را انتخاب کنید.'
                      : productId
                        ? 'برای ثبت پیشنهاد جدید، شناسهٔ کالا یا خدمت را در بخش بالا جست‌وجو کنید.'
                        : 'این سازمان فعلاً پیشنهاد فروشی ندارد.'
              }
            />
          ) : (
            <>
              <p className="mb-3 text-sm text-content-muted">
                پیشنهادها به ترتیب نزولی شناسه نمایش داده می‌شوند. موجودی را فروشنده اعلام کرده است
                و ممکن است با موجودی انبار متفاوت باشد.
              </p>
              <OfferStatusSummary
                session={session}
                offers={result.data.items}
                filters={listParams}
              />
              {performance}
              <OffersTable
                session={session}
                offers={result.data.items}
                products={result.data.products}
                filters={filters}
              />
            </>
          ))}
        {(showFirst || next) && (
          <nav aria-label="صفحه‌بندی پیشنهادها" dir="rtl" className="mt-4 flex flex-wrap gap-3">
            {showFirst && (
              <ButtonLink href={pageHref(session, '/marketplace/offers', listParams)} tone="quiet">
                صفحهٔ نخست
              </ButtonLink>
            )}
            {previous && (
              <ButtonLink href={previous} tone="secondary" rel="prev">
                صفحهٔ قبل
              </ButtonLink>
            )}
            {next && (
              <ButtonLink href={next} tone="secondary" rel="next">
                صفحهٔ بعد
              </ButtonLink>
            )}
          </nav>
        )}
      </Section>
    </>,
  );
}
