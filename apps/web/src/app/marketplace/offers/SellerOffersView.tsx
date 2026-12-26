import Link from 'next/link';
import type { ReactElement } from 'react';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { formatMoney, groupDigits, toPersianDigits } from '@/lib/format';
import { PRODUCT_ID_PATTERN } from '@/lib/inventory-commands';
import { fetchDemoMode, type DemoMode } from '@/server/demo-mode';
import { webServerEnv } from '@/server/env';
import { inventoryReadAccess } from '@/server/inventory-access';
import type { CatalogueChoice } from '@/server/marketplace';
import { pageHref, type PageParams } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import {
  findSavedOffer,
  readSavedOfferLink,
  isLowStock,
  mintSellerForm,
  type SellerOffer,
  type SellerOfferFilters,
  type SellerProduct,
} from '@/server/seller-offers';
import type { WebSession } from '@/server/session';
import { actingScope, sessionAuthority } from '@/server/session-organization';
import {
  Alert,
  AppShell,
  ButtonLink,
  ErrorState,
  Identifier,
  IsolatedText,
  NoAccessState,
  PageHeader,
  Section,
  StatusBadge,
  TableScroll,
  TopBar,
} from '@/ui';
import { OfferForm } from './OfferForm';

const CONTINUATION_PATH = '/marketplace/offers/continue';

export const STATUS_LABELS: Record<NonNullable<SellerOfferFilters['status']>, string> = {
  LOW_STOCK: 'کمبود موجودی',
  DRAFT: 'پیش‌نویس',
  PUBLISHED: 'منتشرشده',
  SUSPENDED: 'تعلیق‌شده',
  WITHDRAWN: 'پس‌گرفته‌شده',
};

export function sellerForm(
  session: WebSession,
  offer: SellerOffer | null,
  products?: readonly CatalogueChoice[],
  filters?: SellerOfferFilters,
): ReactElement {
  const form = mintSellerForm(session, offer, filters);
  // A fragment could scroll within an already filtered page without fetching fresh terms.
  const reloadHref = offer
    ? pageHref(session, '/marketplace/offers', { productId: offer.productId })
    : undefined;
  return (
    <OfferForm
      key={form.submissionId}
      csrfToken={session.csrfToken}
      offer={offer}
      reloadHref={reloadHref}
      products={products}
      {...form}
    />
  );
}

export function ProductLabel({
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

export function OffersTable({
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

export function sellerShell(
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

export async function focusedOffer(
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
              href={pageHref(session, CONTINUATION_PATH, { focus, resume: result.resume })}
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
                href={pageHref(
                  session,
                  resume === undefined ? '/marketplace/offers' : CONTINUATION_PATH,
                  { focus, resume },
                )}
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
