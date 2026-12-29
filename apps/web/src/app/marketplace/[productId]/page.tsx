import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';
import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { ownValue } from '@/lib/own-key';
import { canonicalQuantity, PLACE_ORDER_LIMITS } from '@/lib/place-order-fields';
import type { WebSession } from '@/server/session';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
import { canPlaceOrder } from '@/server/place-order';
import { webServerEnv } from '@/server/env';
import { mintSubmissionId, submissionBinding } from '@/server/submission';
import { stampOffer } from '@/server/offer-stamp';
import { fetchOfferSuppliers } from '@/server/offer-suppliers';
import {
  catalogueCursor,
  catalogueQuery,
  fetchOffers,
  fetchProduct,
  OFFER_SORTS,
  PRODUCT_SEARCH_LIMITS,
} from '@/server/marketplace';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { supplierRecordScope } from '@/app/suppliers/supplier-record-link';
import { MAX_CATALOGUE_CATEGORY } from '../MarketplaceScreen';
import { readReviewFocus } from '../offers/stock-focus';
import { canPreviewAsSeller, PRODUCT_SEGMENT, SELLER_PREVIEW } from '../seller-preview';
import { OffersScreen, type OffersScreenProps } from './OffersScreen';
import {
  actingOrganizationId,
  actingScope,
  sessionWriteRoles,
} from '@/server/session-organization';
import { pageContext, pageParamsWithContext, type PageParams } from '@/server/page-context';

/**
 * The `/marketplace/[productId]` route — مقایسه پیشنهادها (docs/16 §
 * ۱۶٫۶, role `PROCUREMENT_USER`).
 *
 * The route id is untrusted. Encode it for gateway reads and check its shape
 * before using it as a seller filter. Only the session supplies roles.
 */
export const dynamic = 'force-dynamic';

// Match the catalogue's bounds and reject embedded control characters on re-entry.
const searchText = catalogueQuery.regex(/^\P{Cc}*$/u);
const categoryText = searchText.max(MAX_CATALOGUE_CATEGORY);

function singleTerm(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined;
}

// Only accept a single count in the exact format emitted by the order link.
function quantityOf(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string' || value.length > String(PLACE_ORDER_LIMITS.quantity.max).length) {
    return undefined;
  }
  return canonicalQuantity(value) === value ? value : undefined;
}

function sellerPreviewFor(
  session: WebSession,
  productId: string,
  { from, focus }: PageParams,
  roles: readonly string[] | null,
): OffersScreenProps['sellerPreview'] {
  if (
    from !== SELLER_PREVIEW.from ||
    !PRODUCT_SEGMENT.test(productId) ||
    !canPreviewAsSeller(roles)
  ) {
    return undefined;
  }
  // Older previews only identified the product. Never echo an unverified selection.
  if (focus === undefined) return SELLER_PREVIEW;
  if (typeof focus !== 'string' || readReviewFocus(session, focus)?.productId !== productId) {
    return undefined;
  }
  return { ...SELLER_PREVIEW, focus };
}

export default async function ProductOffersPage({
  params,
  searchParams,
}: {
  params: Promise<{ productId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const { productId } = await params;

  const session = await currentSession();
  if (!session) {
    redirect(`/login?returnTo=${encodeURIComponent(`/marketplace/${productId}`)}`);
  }

  const { kind, params: search } = await pageParamsWithContext(session, searchParams);
  if (kind === 'rejected') {
    return renderOffersPage(
      session,
      <>
        <PageHeader
          title="مقایسهٔ پیشنهادها"
          description="این پیوند برای سازمان فعلی معتبر نیست. کالا را دوباره از بازار انتخاب کنید."
        />
        <ButtonLink href="/marketplace" tone="quiet">
          بازگشت به بازار
        </ButtonLink>
      </>,
    );
  }
  const criteria = {
    q: searchText.safeParse(singleTerm(search.q)).data,
    category: categoryText.safeParse(singleTerm(search.category)).data,
    sort: OFFER_SORTS.find((option) => option === singleTerm(search.sort)),
    limit: PRODUCT_SEARCH_LIMITS.find((limit) => String(limit) === search.limit),
    quantity: quantityOf(search.quantity),
  };
  // Never attach a cursor to a search that lost a malformed criterion. Only the
  // catalogue service can verify the cursor against the original ranking.
  const intact = Object.entries(criteria).every(
    ([name, value]) => ownValue(search, name) === undefined || value !== undefined,
  );
  const cursor = intact ? catalogueCursor.safeParse(search.cursor).data : undefined;
  const catalogue = { ...criteria, cursor };
  // A preference is only a request to check this tab's exact catalogue choice.
  // A malformed request must not fall through to restoring a sort selection.
  const pick =
    search.pick === undefined
      ? undefined
      : intact &&
          (search.cursor === undefined || cursor !== undefined) &&
          search.offerSort === undefined &&
          search.from === undefined &&
          search.focus === undefined &&
          (search.pick === 'cheapest' || search.pick === 'fastest')
        ? search.pick
        : null;
  const offerSort = cursor ? OFFER_SORTS.find((option) => option === search.offerSort) : undefined;
  const sort = offerSort ?? criteria.sort;

  const [product, offers] = await Promise.all([
    fetchProduct(session, productId),
    fetchOffers(session, productId, sort),
  ]);

  // A Route Guard as UX, not as security: offered on the access token's own
  // roles (`sessionWriteRoles`), the set marketplace-service decides on — not
  // `/v1/users/me`, which runs ahead of the token until it is refreshed. A token
  // whose roles cannot be read shows no form, and the service decides again.
  const roles = sessionWriteRoles(session);
  const canOrder = roles !== null && canPlaceOrder(roles);

  const demoMode = await fetchDemoMode(session);

  // Names and qualification for the table (task 305); a failed read leaves them unknown.
  const suppliers = await fetchOfferSuppliers(
    session,
    offers.kind === 'OK' ? offers.data.items.map((offer) => offer.supplierOrganizationId) : [],
  );

  return renderOffersPage(
    session,
    <OffersScreen
      context={pageContext(session)}
      product={product}
      offers={offers}
      suppliers={suppliers}
      supplierScope={supplierRecordScope(session)}
      productId={productId}
      sellerPreview={sellerPreviewFor(session, productId, search, roles)}
      sort={sort}
      catalogue={catalogue}
      pick={pick}
      demoMode={demoMode}
      ordering={
        canOrder
          ? {
              initialQuantity: catalogue.quantity,
              csrfToken: session.csrfToken,
              mintSubmissionId: () => mintSubmissionId(session),
              stampOffer: (offer) => stampOffer(session, offer),
              organizationId: actingOrganizationId(session),
              binding: submissionBinding(session),
              sessionMaxAgeSeconds: webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
            }
          : undefined
      }
    />,
  );
}

function renderOffersPage(session: WebSession, content: ReactElement): ReactElement {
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
      {content}
    </AppShell>
  );
}
