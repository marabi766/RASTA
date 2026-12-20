import Link from 'next/link';
import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';
import { ContextField } from '@/app/ContextField';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { formatMoney, groupDigits, toPersianDigits } from '@/lib/format';
import { PRODUCT_ID_PATTERN } from '@/lib/inventory-commands';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode, type DemoMode } from '@/server/demo-mode';
import { webServerEnv } from '@/server/env';
import { inventoryReadAccess } from '@/server/inventory-access';
import {
  catalogueQuery,
  MAX_CATALOGUE_QUERY,
  PRODUCT_SEARCH_LIMITS,
  searchCatalogueChoices,
  type CatalogueChoice,
} from '@/server/marketplace';
import { pageContext, pageHref, pageParams, type PageParams } from '@/server/page-context';
import { FLASH_PARAM } from '@/lib/form-fields';
import { readFlash } from '@/server/flash';
import { provincePageEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { OfferForm } from './OfferForm';
import {
  findSavedOffer,
  readSavedOfferLink,
  isLowStock,
  listSellerOffers,
  mintSellerForm,
  OFFER_SAVED,
  sellerOfferFilter,
  sellerProductFilter,
  parseSellerOfferQuery,
  type SellerOffer,
  type SellerOfferFilters,
  type SellerProduct,
} from '@/server/seller-offers';
import { actingScope, sessionAuthority } from '@/server/session-organization';
import {
  Alert,
  AppShell,
  Button,
  ButtonLink,
  controlClassName,
  EmptyState,
  ErrorState,
  Field,
  Identifier,
  IsolatedText,
  NoAccessState,
  PageHeader,
  Section,
  StatusBadge,
  TableScroll,
  TopBar,
} from '@/ui';

export const dynamic = 'force-dynamic';

const STATUS_LABELS: Record<NonNullable<SellerOfferFilters['status']>, string> = {
  LOW_STOCK: 'کمبود موجودی',
  DRAFT: 'پیش‌نویس',
  PUBLISHED: 'منتشرشده',
  SUSPENDED: 'تعلیق‌شده',
  WITHDRAWN: 'پس‌گرفته‌شده',
};

function OfferStatusSummary({
  session,
  offers,
  filters,
}: {
  session: WebSession;
  offers: readonly SellerOffer[];
  filters: SellerOfferFilters;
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

function sellerForm(
  session: WebSession,
  offer: SellerOffer | null,
  products?: readonly CatalogueChoice[],
  filters?: SellerOfferFilters,
): ReactElement {
  const form = mintSellerForm(session, offer, filters);
  return (
    <OfferForm
      key={form.submissionId}
      csrfToken={session.csrfToken}
      offer={offer}
      products={products}
      {...form}
    />
  );
}

async function newOffer(
  session: WebSession,
  { q, limit: rawLimit }: PageParams,
  status?: string,
  offerQ?: string,
  productId?: string,
): Promise<ReactElement> {
  const query = catalogueQuery.safeParse(q);
  const limit = PRODUCT_SEARCH_LIMITS.find((value) => String(value) === rawLimit);
  const invalidLimit = rawLimit !== undefined && limit === undefined;
  const selectedLimit = limit ?? PRODUCT_SEARCH_LIMITS[0];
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
        className="my-3 grid gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-end"
      >
        <ContextField context={pageContext(session)} />
        {status && <input type="hidden" name="status" value={status} />}
        {offerQ && <input type="hidden" name="offerQ" value={offerQ} />}
        {productId && <input type="hidden" name="productId" value={productId} />}
        <Field label="نام یا کد کالا یا خدمت" required>
          {(control) => (
            <input
              {...control}
              key={query.data}
              type="search"
              dir="auto"
              name="q"
              required
              maxLength={MAX_CATALOGUE_QUERY}
              defaultValue={query.data ?? ''}
              className={controlClassName}
            />
          )}
        </Field>
        <Field label="تعداد نتایج">
          {(control) => (
            <select
              {...control}
              key={selectedLimit}
              name="limit"
              defaultValue={selectedLimit}
              className={controlClassName}
            >
              {PRODUCT_SEARCH_LIMITS.map((value) => (
                <option key={value} value={value}>
                  {toPersianDigits(String(value))}
                </option>
              ))}
            </select>
          )}
        </Field>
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
        <Alert tone="warning" title="دریافت فهرست کالا و خدمت ممکن نشد">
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
                      href={
                        pageHref(session, '/marketplace/offers', { productId: product.id }) +
                        '#seller-offers'
                      }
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

function ProductLabel({
  id,
  product,
}: {
  id: string;
  product: Pick<SellerProduct, 'name' | 'sku'> | undefined;
}): ReactElement {
  return (
    <div className="grid gap-1 wrap-anywhere">
      {product ? (
        <>
          <IsolatedText>{product.name}</IsolatedText>
          <span>
            کد (SKU) <Identifier>{product.sku}</Identifier>
          </span>
        </>
      ) : (
        <span>اطلاعات کالا یا خدمت در دسترس نیست</span>
      )}
      <span className="text-sm text-content-muted">
        شناسه <Identifier>{id}</Identifier>
      </span>
    </div>
  );
}

function OffersTable({
  session,
  offers,
  products,
  filters,
}: {
  session: WebSession;
  offers: readonly SellerOffer[];
  products: readonly SellerProduct[] | undefined;
  filters: SellerOfferFilters;
}): ReactElement {
  const productsById = new Map(products?.map((product) => [product.id, product]));
  const authority = offers.some(isLowStock) ? sessionAuthority(session) : null;
  const canCheckStock =
    authority?.organizationId &&
    provincePageEnabled('/inventory') &&
    inventoryReadAccess(authority.roles, webServerEnv()).origin;
  return (
    <TableScroll label="پیشنهادهای فروش سازمان">
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">وضعیت، قیمت و موجودی پیشنهادهای فروش سازمان</caption>
        <thead>
          <tr className="border-b border-border text-content-muted">
            {[
              'شناسه پیشنهاد',
              'کالا یا خدمت',
              'وضعیت',
              'قیمت واحد',
              'موجودی اعلام‌شده',
              'ویرایش',
            ].map((title) => (
              <th key={title} scope="col" className="p-3 text-start font-medium">
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {offers.map((offer) => (
            <tr key={offer.id} className="border-b border-border">
              <th scope="row" className="p-3 text-start font-medium">
                <Identifier>{offer.id}</Identifier>
              </th>
              <td className="p-3">
                <ProductLabel id={offer.productId} product={productsById.get(offer.productId)} />
              </td>
              <td className="p-3">
                <StatusBadge status={offer.status} label={STATUS_LABELS[offer.status]} />
              </td>
              <td className="whitespace-nowrap p-3">{formatMoney(offer.unitPriceMinor)}</td>
              <td className="p-3">
                {toPersianDigits(groupDigits(String(offer.availableQuantity)))}
                <span className="block text-xs text-content-muted">
                  {isLowStock(offer) ? 'کمتر از حداقل سفارش' : 'حداقل سفارش'} (
                  {toPersianDigits(groupDigits(String(offer.minimumQuantity)))})
                </span>
                {isLowStock(offer) && (
                  <span className="block text-xs text-content-muted">
                    کسری تا حداقل سفارش:{' '}
                    {toPersianDigits(
                      groupDigits(String(offer.minimumQuantity - offer.availableQuantity)),
                    )}{' '}
                    واحد
                  </span>
                )}
                {isLowStock(offer) && canCheckStock && PRODUCT_ID_PATTERN.test(offer.productId) && (
                  <Link
                    href={pageHref(session, '/inventory', { productId: offer.productId })}
                    prefetch={false}
                    aria-label={`بررسی موجودی انبار برای ${offer.productId}`}
                    className="mt-1 inline-block font-medium text-accent-on-surface underline"
                  >
                    بررسی موجودی انبار
                  </Link>
                )}
              </td>
              <td className="p-3 align-top">
                {offer.status === 'SUSPENDED' && (
                  <span className="text-sm text-content-muted">فقط برای مشاهده</span>
                )}
                {(offer.status === 'DRAFT' || offer.status === 'PUBLISHED') && (
                  <details>
                    <summary className="cursor-pointer text-accent-on-surface">
                      ویرایش پیشنهاد
                    </summary>
                    <div className="min-w-60">{sellerForm(session, offer, undefined, filters)}</div>
                  </details>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

function sellerShell(
  session: WebSession,
  mode: DemoMode | null,
  children: ReactElement,
): ReactElement {
  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/marketplace" />}
    >
      <PageHeader
        title="پیشنهادهای فروش سازمان"
        description="پیشنهادهای سازمان فعال را اینجا بررسی کنید. پیش‌نویس‌ها برای خریداران نمایش داده نمی‌شوند."
      />
      {mode && <DemoModeNotice mode={mode} />}
      {mode === 'UNKNOWN' && (
        <Alert tone="warning" title="وضعیت پرداخت مشخص نیست">
          مشخص نیست پرداخت‌ها شبیه‌سازی‌شده‌اند یا واقعی.
        </Alert>
      )}
      {children}
    </AppShell>
  );
}

async function focusedOffer(
  session: WebSession,
  { focus, resume }: PageParams,
): Promise<ReactElement> {
  const saved = readSavedOfferLink(session, focus);
  if (!saved || typeof focus !== 'string' || Array.isArray(resume))
    return sellerShell(session, null, <NoAccessState />);
  const result = await findSavedOffer(session, saved, resume);
  if (result.kind === 'FORBIDDEN') return sellerShell(session, null, <NoAccessState />);
  const mode = result.kind === 'OK' ? await fetchDemoMode(session) : null;
  return sellerShell(
    session,
    mode,
    <Section headingId="seller-offers" title="پیشنهاد ذخیره‌شده">
      <ButtonLink href={pageHref(session, '/marketplace/offers', saved.filters)} tone="quiet">
        بازگشت به فهرست پیشنهادها
      </ButtonLink>
      {result.kind === 'OK' ? (
        <OffersTable
          session={session}
          offers={result.data.items}
          products={result.data.products}
          filters={saved.filters}
        />
      ) : result.kind === 'MORE' ? (
        <Alert
          tone="info"
          title="هنوز همهٔ نتایج بررسی نشده‌اند"
          actions={
            <ButtonLink
              href={pageHref(session, '/marketplace/offers', { focus, resume: result.resume })}
              rel="next"
              tone="secondary"
            >
              ادامهٔ جست‌وجوی پیشنهاد ذخیره‌شده
            </ButtonLink>
          }
        >
          جست‌وجو را در صفحه‌های بعد ادامه دهید. نیازی به ثبت دوبارهٔ پیشنهاد نیست.
        </Alert>
      ) : result.kind === 'INVALID_CURSOR' ? (
        <Alert tone="warning" title="ادامهٔ جست‌وجو ممکن نشد">
          <ButtonLink href={pageHref(session, '/marketplace/offers', { focus })} tone="quiet">
            جست‌وجو از ابتدا
          </ButtonLink>
        </Alert>
      ) : result.kind === 'MALFORMED' || result.kind === 'UNAVAILABLE' ? (
        <ErrorState
          title="دریافت پیشنهاد ممکن نشد"
          description={
            result.kind === 'UNAVAILABLE' ? (
              <ButtonLink
                href={pageHref(session, '/marketplace/offers', { focus, resume })}
                tone="secondary"
              >
                جست‌وجوی دوبارهٔ پیشنهاد ذخیره‌شده
              </ButtonLink>
            ) : undefined
          }
          correlationId={result.correlationId}
          code={result.kind === 'MALFORMED' ? 'CONTRACT_MISMATCH' : `UPSTREAM_${result.status}`}
        />
      ) : (
        <Alert tone="warning" title="نمایش پیشنهاد ذخیره‌شده ممکن نشد">
          {result.kind === 'NOT_FOUND'
            ? 'این پیشنهاد در نتایج فعلی پیدا نشد.'
            : 'به فهرست پیشنهادها برگردید و دوباره جست‌وجو کنید.'}
        </Alert>
      )}
    </Section>,
  );
}

export default async function SellerOffersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/marketplace/offers');

  const query = await searchParams;
  const params = await pageParams(session, query);
  // A rejected continuation must not fall through to the unfiltered seller list.
  if (params.focus !== undefined || query.resume !== undefined)
    return focusedOffer(session, params);
  const { cursor } = params;
  const result = await listSellerOffers(
    session,
    cursor,
    params.status,
    params.offerQ,
    params.productId,
  );
  const offerQ = parseSellerOfferQuery(params.offerQ).data;
  const productId = sellerProductFilter.safeParse(params.productId).data;
  const status = sellerOfferFilter.options.find((value) => value === params.status);
  const filters = { status, offerQ, productId };
  const nextCursor = result.kind === 'OK' ? result.data.nextCursor : null;
  const showFirst =
    cursor !== undefined &&
    result.kind !== 'FORBIDDEN' &&
    result.kind !== 'INVALID_STATUS' &&
    result.kind !== 'INVALID_PRODUCT' &&
    result.kind !== 'INVALID_SEARCH';
  const mode = result.kind === 'OK' ? await fetchDemoMode(session) : null;

  const saved = readSavedOfferLink(session, params.saved);
  return sellerShell(
    session,
    mode,
    <>
      {saved &&
        typeof params.saved === 'string' &&
        result.kind === 'OK' &&
        readFlash(session, params[FLASH_PARAM], saved.offerId, [OFFER_SAVED]) && (
          <Alert tone="success" title="درخواست شما ثبت شد">
            {result.data.items.some(({ id }) => id === saved.offerId) ? (
              'وضعیت فعلی پیشنهاد را در فهرست بررسی کنید.'
            ) : (
              <ButtonLink
                href={pageHref(session, '/marketplace/offers', { focus: params.saved })}
                tone="quiet"
              >
                مشاهدهٔ پیشنهاد ذخیره‌شده
              </ButtonLink>
            )}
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
          {await newOffer(session, params, status, offerQ, productId)}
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
            <ButtonLink
              href={pageHref(session, '/marketplace/offers', { status, offerQ })}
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
            <div className="min-w-0 grow">
              <Field label="نام یا کد کالا یا خدمت، یا شناسهٔ کامل پیشنهاد">
                {(control) => (
                  <input
                    {...control}
                    key={offerQ ?? ''}
                    type="search"
                    dir="auto"
                    name="offerQ"
                    maxLength={MAX_CATALOGUE_QUERY}
                    defaultValue={offerQ ?? ''}
                    className={controlClassName}
                  />
                )}
              </Field>
            </div>
            <Button type="submit">جست‌وجو در پیشنهادها</Button>
            {offerQ && (
              <ButtonLink
                href={pageHref(session, '/marketplace/offers', { status, productId })}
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
                  href={pageHref(session, '/marketplace/offers', { ...filters, status: value })}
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
              <OfferStatusSummary session={session} offers={result.data.items} filters={filters} />
              <OffersTable
                session={session}
                offers={result.data.items}
                products={result.data.products}
                filters={filters}
              />
            </>
          ))}
        {(showFirst || nextCursor) && (
          <nav aria-label="صفحه‌بندی پیشنهادها" className="mt-4 flex flex-wrap gap-3">
            {showFirst && (
              <ButtonLink href={pageHref(session, '/marketplace/offers', filters)} tone="quiet">
                صفحهٔ نخست
              </ButtonLink>
            )}
            {nextCursor && (
              <ButtonLink
                href={pageHref(session, '/marketplace/offers', {
                  ...filters,
                  cursor: nextCursor,
                })}
                tone="secondary"
                rel="next"
              >
                صفحهٔ بعد
              </ButtonLink>
            )}
          </nav>
        )}
      </Section>
    </>,
  );
}
