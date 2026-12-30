import Link from 'next/link';
import type { ReactElement } from 'react';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import {
  supplierRecordHref,
  supplierRecordScope,
  type SupplierRecordScope,
} from '@/app/suppliers/supplier-record-link';
import { formatMoney, groupDigits, toPersianDigits } from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import { fetchDemoMode, type DemoMode } from '@/server/demo-mode';
import type { CatalogueChoice } from '@/server/marketplace';
import { fetchOfferSuppliers } from '@/server/offer-suppliers';
import { pageContext, pageHref, type PageParams } from '@/server/page-context';
import { hasSellerRole } from '@/server/portal-nav';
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
import { canActAsSupplier, canRegisterSupplier, supplierActor } from '@/server/supplier-commands';
import type { SupplierSummary } from '@/server/suppliers';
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
import { offerRowId } from '../offer-snapshot';
import { canPreviewAsSeller, PRODUCT_SEGMENT, SELLER_PREVIEW } from '../seller-preview';
import { OfferForm } from './OfferForm';
import { supplierOfferOrigin, type OfferSelection } from './offer-navigation';
import {
  mintReviewFocus,
  mintReviewResume,
  mintStockFocus,
  mintStockResume,
  readReviewFocus,
  readReviewResume,
  readStockFocus,
  readStockResume,
} from './stock-focus';

const CONTINUATION_PATH = '/marketplace/offers/continue';
const HTTP_UNAUTHORIZED = 401;
const SUPPLIER_SEGMENT = /^SUP[_-][A-Za-z0-9_-]{1,60}$/;
export const SUPPLIER_REVIEW = { supplierReview: 'own' } as const;

type SellerSupplier = { organizationId: string; scope: SupplierRecordScope };

export function sellerSupplier(session: WebSession): SellerSupplier | undefined {
  const actor = supplierActor(session);
  const scope = supplierRecordScope(session);
  if (
    !actor?.organizationId ||
    !scope ||
    !hasSellerRole(actor.roles) ||
    !canRegisterSupplier(actor) ||
    !canActAsSupplier(actor, actor.organizationId) ||
    !provincePageEnabled('/marketplace/offers') ||
    !provincePageEnabled('/suppliers')
  )
    return undefined;
  return { organizationId: actor.organizationId, scope };
}

export function ownSupplierPath(owner: SellerSupplier, supplier?: SupplierSummary): string | null {
  return supplier?.organizationId === owner.organizationId && SUPPLIER_SEGMENT.test(supplier.id)
    ? supplierRecordHref(owner.scope, supplier)
    : null;
}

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
  const owner = sellerSupplier(session);
  const supplierReviewHref =
    owner && (!offer || offer.supplierOrganizationId === owner.organizationId)
      ? pageHref(session, '/marketplace/offers', SUPPLIER_REVIEW)
      : undefined;
  // A conflicting edit may have left the worklist. Locate the exact offer afresh.
  const reloadHref = offer
    ? pageHref(session, '/marketplace/offers', {
        focus: mintReviewFocus(session, offer, filters ?? {}),
      })
    : undefined;
  return (
    <OfferForm
      key={form.submissionId}
      csrfToken={session.csrfToken}
      offer={offer}
      reloadHref={reloadHref}
      supplierReviewHref={supplierReviewHref}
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

function comparisonLink(
  context: string,
  { id, productId }: SellerOffer,
  focus: string,
): ReactElement | null {
  const rowId = offerRowId(id);
  if (!rowId) return null;
  // Keep the signed seller history and unsaved form state in the original tab.
  return (
    <a
      href={contextHref(context, `/marketplace/${encodeURIComponent(productId)}#${rowId}`, {
        ...SELLER_PREVIEW,
        focus,
      })}
      target="_blank"
      rel="noopener noreferrer"
      referrerPolicy="no-referrer"
      className="mt-1 inline-block font-medium text-accent-on-surface underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
    >
      مقایسهٔ پیشنهادهای منتشرشده
      <span className="sr-only">
        {' '}
        برای <Identifier>{productId}</Identifier>
      </span>{' '}
      <span className="text-xs">(زبانهٔ جدید)</span>
    </a>
  );
}

function stockCheckLink(
  session: WebSession,
  offer: SellerOffer,
  filters: SellerOfferFilters,
): ReactElement | null {
  const stockFocus = mintStockFocus(session, offer, filters);
  if (!stockFocus) return null;
  return (
    <Link
      href={pageHref(session, '/inventory', { productId: offer.productId, stockFocus })}
      prefetch={false}
      referrerPolicy="no-referrer"
      aria-label={`بررسی موجودی انبار برای ${offer.productId}`}
      className="mt-1 inline-block font-medium text-accent-on-surface underline"
    >
      بررسی موجودی انبار
    </Link>
  );
}

// All managed offers share one seller. The private supplier page checks ownership
// again before reading the measurement.
export async function sellerPerformance(
  session: WebSession,
  offers: readonly SellerOffer[],
  selection: OfferSelection,
): Promise<ReactElement | null> {
  const owner = sellerSupplier(session);
  if (
    !owner ||
    !offers.length ||
    offers.some((offer) => offer.supplierOrganizationId !== owner.organizationId)
  )
    return null;

  const { organizationId } = owner;
  const suppliers = await fetchOfferSuppliers(session, [organizationId]);
  const supplier = suppliers.get(organizationId);
  const path = ownSupplierPath(owner, supplier);
  return (
    <p dir="rtl" className="my-3 text-sm text-content-muted">
      {path && supplier ? (
        <ButtonLink
          href={contextHref(
            pageContext(session),
            `${path}#supplier-performance`,
            supplierOfferOrigin(session, supplier.id, selection),
            { bindPath: true },
          )}
          tone="secondary"
          target="_blank"
          rel="noopener noreferrer"
          referrerPolicy="no-referrer"
        >
          مشاهدهٔ عملکرد تأمین‌کننده <span className="text-xs">(زبانهٔ جدید)</span>
        </ButtonLink>
      ) : (
        'گزارش عملکرد تأمین‌کننده در دسترس نیست.'
      )}
    </p>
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
  // Sellers can read the catalogue. The comparison page checks ordering separately.
  const authority = sessionAuthority(session);
  const comparisonContext =
    authority?.organizationId && canPreviewAsSeller(authority.roles) ? pageContext(session) : null;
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
                {comparisonContext &&
                offer.supplierOrganizationId === authority?.organizationId &&
                offer.status === 'PUBLISHED' &&
                productsById.has(offer.productId) &&
                PRODUCT_SEGMENT.test(offer.productId)
                  ? comparisonLink(
                      comparisonContext,
                      offer,
                      mintReviewFocus(session, offer, filters),
                    )
                  : null}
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
                {stockCheckLink(session, offer, filters)}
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
  { focus, stockFocus, resume }: PageParams,
): Promise<ReactElement> {
  const fromStock = stockFocus !== undefined;
  const token = fromStock ? stockFocus : focus;
  if (typeof token !== 'string' || (fromStock && focus !== undefined) || Array.isArray(resume))
    return sellerShell(session, null, <NoAccessState />);
  const saved = fromStock ? null : readSavedOfferLink(session, token);
  const selected = fromStock
    ? readStockFocus(session, token)
    : (saved ?? readReviewFocus(session, token));
  if (!selected) return sellerShell(session, null, <NoAccessState />);
  const readResume = fromStock ? readStockResume : readReviewResume;
  const mintResume = fromStock ? mintStockResume : mintReviewResume;
  const cursor = saved || resume === undefined ? resume : readResume(session, resume);
  if (cursor === null) return sellerShell(session, null, <NoAccessState />);
  const position = fromStock ? { stockFocus: token } : { focus: token };
  const label = saved ? 'پیشنهاد ذخیره‌شده' : 'پیشنهاد انتخاب‌شده';
  const result = await findSavedOffer(session, selected, cursor);
  if (
    result.kind === 'FORBIDDEN' ||
    (result.kind === 'UNAVAILABLE' && result.status === HTTP_UNAUTHORIZED)
  ) {
    return sellerShell(session, null, <NoAccessState />);
  }
  const [mode, performance] =
    result.kind === 'OK'
      ? await Promise.all([
          fetchDemoMode(session),
          sellerPerformance(session, result.data.items, selected),
        ])
      : [null, null];
  return sellerShell(
    session,
    mode,
    <Section headingId="seller-offers" title={label}>
      <ButtonLink href={pageHref(session, '/marketplace/offers', selected.filters)} tone="quiet">
        بازگشت به فهرست پیشنهادها
      </ButtonLink>
      {performance}
      {result.kind === 'OK' ? (
        <OffersTable
          session={session}
          offers={result.data.items}
          products={result.data.products}
          filters={selected.filters}
        />
      ) : result.kind === 'MORE' ? (
        <Alert
          tone="info"
          title="هنوز همهٔ نتایج بررسی نشده‌اند"
          actions={
            <ButtonLink
              href={pageHref(session, CONTINUATION_PATH, {
                ...position,
                resume: saved ? result.resume : mintResume(session, result.resume),
              })}
              rel="next"
              tone="secondary"
            >
              ادامهٔ جست‌وجوی {label}
            </ButtonLink>
          }
        >
          جست‌وجو را در صفحه‌های بعد ادامه دهید.
          {saved && ' نیازی به ثبت دوبارهٔ پیشنهاد نیست.'}
        </Alert>
      ) : result.kind === 'INVALID_CURSOR' ? (
        <Alert tone="warning" title="ادامهٔ جست‌وجو ممکن نشد">
          <ButtonLink href={pageHref(session, '/marketplace/offers', position)} tone="quiet">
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
                  { ...position, resume },
                )}
                tone="secondary"
              >
                جست‌وجوی دوبارهٔ {label}
              </ButtonLink>
            ) : undefined
          }
          correlationId={result.correlationId}
          code={result.kind === 'MALFORMED' ? 'CONTRACT_MISMATCH' : `UPSTREAM_${result.status}`}
        />
      ) : (
        <Alert tone="warning" title={`نمایش ${label} ممکن نشد`}>
          {result.kind === 'NOT_FOUND'
            ? 'این پیشنهاد در نتایج فعلی پیدا نشد.'
            : 'به فهرست پیشنهادها برگردید و دوباره جست‌وجو کنید.'}
        </Alert>
      )}
    </Section>,
  );
}
