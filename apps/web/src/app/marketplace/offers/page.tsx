import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';
import { ContextField } from '@/app/ContextField';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { formatMoney, groupDigits, toPersianDigits } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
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
import type { WebSession } from '@/server/session';
import { OfferForm } from './OfferForm';
import {
  isLowStock,
  listSellerOffers,
  mintSellerForm,
  OFFER_SAVED,
  sellerOfferFilter,
  parseSellerOfferQuery,
  type SellerOffer,
  type SellerProduct,
  type StockWorklist,
} from '@/server/seller-offers';
import { actingScope } from '@/server/session-organization';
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

const STATUS_LABELS: Record<SellerOffer['status'] | StockWorklist['status'], string> = {
  LOW_STOCK: 'کمبود موجودی',
  DRAFT: 'پیش‌نویس',
  PUBLISHED: 'منتشرشده',
  SUSPENDED: 'تعلیق‌شده',
  WITHDRAWN: 'پس‌گرفته‌شده',
};

function sellerForm(
  session: WebSession,
  offer: SellerOffer | null,
  products?: readonly CatalogueChoice[],
  worklist?: StockWorklist,
): ReactElement {
  const form = mintSellerForm(session, offer, worklist);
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
          sellerForm(session, null, result.data.items)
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
  product: SellerProduct | undefined;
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
  worklist,
}: {
  session: WebSession;
  offers: readonly SellerOffer[];
  products: readonly SellerProduct[] | undefined;
  worklist: StockWorklist | undefined;
}): ReactElement {
  const productsById = new Map(products?.map((product) => [product.id, product]));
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
                {isLowStock(offer) && (
                  <span className="block text-xs text-content-muted">
                    کمتر از حداقل سفارش (
                    {toPersianDigits(groupDigits(String(offer.minimumQuantity)))})
                  </span>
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
                    <div className="min-w-60">
                      {sellerForm(session, offer, undefined, worklist)}
                    </div>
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

export default async function SellerOffersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/marketplace/offers');

  const params = await pageParams(session, searchParams);
  const { cursor } = params;
  const result = await listSellerOffers(session, cursor, params.status, params.offerQ);
  const offerQ = parseSellerOfferQuery(params.offerQ).data;
  const status = sellerOfferFilter.options.find((value) => value === params.status);
  const nextCursor = result.kind === 'OK' ? result.data.nextCursor : null;
  const showFirst =
    cursor !== undefined &&
    result.kind !== 'FORBIDDEN' &&
    result.kind !== 'INVALID_STATUS' &&
    result.kind !== 'INVALID_SEARCH';
  const mode = result.kind === 'OK' ? await fetchDemoMode(session) : null;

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
      {readFlash(session, params[FLASH_PARAM], 'offers', [OFFER_SAVED]) && (
        <Alert tone="success" title="درخواست شما ثبت شد">
          وضعیت فعلی پیشنهاد را در فهرست بررسی کنید.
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
          {await newOffer(session, params, status, offerQ)}
        </Section>
      )}
      <Section headingId="seller-offers" title="فهرست پیشنهادها">
        {result.kind === 'FORBIDDEN' && <NoAccessState />}
        {result.kind !== 'FORBIDDEN' && (
          <form
            method="get"
            action="/marketplace/offers"
            aria-label="جست‌وجوی پیشنهادهای فروش"
            className="my-3 flex flex-wrap items-end gap-3"
          >
            <ContextField context={pageContext(session)} />
            {status && <input type="hidden" name="status" value={status} />}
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
              <ButtonLink href={pageHref(session, '/marketplace/offers', { status })} tone="quiet">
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
                  href={pageHref(session, '/marketplace/offers', { status: value, offerQ })}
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
                        : 'هنوز پیشنهادی ثبت نشده است'
              }
              description={
                showFirst
                  ? 'پیشنهاد دیگری برای نمایش وجود ندارد.'
                  : offerQ
                    ? 'شناسهٔ کامل پیشنهاد را از ردیف سفارش کپی کنید، نام یا کد دیگری وارد کنید یا جست‌وجو را پاک کنید.'
                    : status
                      ? 'برای دیدن همهٔ پیشنهادهای سازمان، «همهٔ وضعیت‌ها» را انتخاب کنید.'
                      : 'این سازمان فعلاً پیشنهاد فروشی ندارد.'
              }
            />
          ) : (
            <>
              <p className="mb-3 text-sm text-content-muted">
                پیشنهادها به ترتیب نزولی شناسه نمایش داده می‌شوند. موجودی را فروشنده اعلام کرده است
                و ممکن است با موجودی انبار متفاوت باشد.
              </p>
              <OffersTable
                session={session}
                offers={result.data.items}
                products={result.data.products}
                worklist={status === 'LOW_STOCK' ? { status, offerQ } : undefined}
              />
            </>
          ))}
        {(showFirst || nextCursor) && (
          <nav aria-label="صفحه‌بندی پیشنهادها" className="mt-4 flex flex-wrap gap-3">
            {showFirst && (
              <ButtonLink
                href={pageHref(session, '/marketplace/offers', { status, offerQ })}
                tone="quiet"
              >
                صفحهٔ نخست
              </ButtonLink>
            )}
            {nextCursor && (
              <ButtonLink
                href={pageHref(session, '/marketplace/offers', {
                  status,
                  offerQ,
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
    </AppShell>
  );
}
