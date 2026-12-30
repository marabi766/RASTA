import { redirect } from 'next/navigation';
import type { ReactElement, ReactNode } from 'react';
import { z } from 'zod';

import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import { FLASH_PARAM } from '@/lib/form-fields';
import { OFFER_SUPPLIER_CAPABILITY } from '@/lib/offer-supplier-standing';
import { ownValue } from '@/lib/own-key';
import { contextHref } from '@/lib/page-context';
import { SUPPLIER_NOTICES } from '@/lib/supplier-commands';
import { readFlash } from '@/server/flash';
import { provincePageEnabled } from '@/server/province';
import { RETURN_ORDER_ID_PATTERN } from '@/server/returns';
import { fetchOwnPerformance, fetchSupplier } from '@/server/suppliers';
import { supplierActor } from '@/server/supplier-commands';
import { supplierWriteScope } from '@/server/supplier-unresolved';
import { readUnresolved } from '@/server/unresolved-request';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { supplierStockReturn } from '@/app/inventory/InventoryScreen';
import { supplierOffersReturn } from '@/app/marketplace/offers/offer-navigation';

import { SupplierPendingNotices } from '../UnresolvedSupplierNotice';
import { supplierDirectoryHref, supplierDirectoryParams } from '../supplier-directory';
import { verifiedBuyerOrderHref } from '../supplier-order-link';
import {
  reviewedOfferTarget,
  supplierComparison,
  supplierRecordScope,
} from '../supplier-record-link';
import { SupplierDetailScreen } from './SupplierDetailScreen';
import { canRetrySupplierRead } from './supplier-read-retry';
import { actingOrganizationId, actingScope } from '@/server/session-organization';
import { NO_COMMANDS, supplierCommandsFor } from './SupplierCommands';
import { pageContext, pageParamsWithContext, type PageParams } from '@/server/page-context';

/**
 * The `/suppliers/[id]` route — پرونده‌ی تأمین‌کننده (docs/16 § ۱۶٫۶).
 *
 * **No role check on the read.** Whether this caller may see this supplier's
 * private record is supplier-service's answer, against the record: another
 * organization's supplier is `404` and is rendered as absent, exactly like an
 * id that does not exist (`access.ts`: a `403` would confirm the profile
 * exists and that somebody else owns it). The commands are drawn only for a
 * person the service would admit on the record as read
 * (`supplierCommandsFor`); it decides again on every send.
 */
export const dynamic = 'force-dynamic';
const HTTP_UNAUTHORIZED = 401;
const MS_PER_SECOND = 1000;
const orderRetryQuery = z.strictObject({
  // Bounded base64url envelope and the 32-byte signature from signed-payload.
  fromOrder: z.string().regex(/^[A-Za-z0-9_-]{1,128}\.[A-Za-z0-9_-]{43}$/),
});
const orderRetryEnvelope = z.strictObject({
  orderId: z.string().regex(RETURN_ORDER_ID_PATTERN),
  exp: z.number().int().positive(),
});

// The seller organization needed to verify the signature is missing during
// an outage. Only round-trip a canonical reference to this same record.
// Never use its contents for a read or a destination: verifiedBuyerOrderHref
// authenticates it against the freshly loaded seller and checks both parties.
function pendingOrderOrigin(query: PageParams): { fromOrder: string } | undefined {
  const origin = orderRetryQuery.safeParse(query).data;
  if (!origin || !provincePageEnabled('/orders')) return;
  const [body, signature] = origin.fromOrder.split('.');
  if (
    !body ||
    !signature ||
    Buffer.from(signature, 'base64url').toString('base64url') !== signature
  )
    return;

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return;
  }
  const envelope = orderRetryEnvelope.safeParse(payload).data;
  if (!envelope || envelope.exp * MS_PER_SECOND < Date.now()) return;
  if (Buffer.from(JSON.stringify(envelope)).toString('base64url') !== body) return;
  return origin;
}

// Only discard canonical directory filters and pagination when opening the
// seller's workspace. Signed origins and mixed queries must pass unchanged.
function isDirectorySelection(query: PageParams): boolean {
  const selection: PageParams = supplierDirectoryParams(query);
  return Object.entries(query).every(
    ([key, value]) => typeof value === 'string' && ownValue(selection, key) === value,
  );
}

export default async function SupplierPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement<{ children: ReactNode }>> {
  const { id } = await params;
  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${encodeURIComponent(`/suppliers/${id}`)}`);
  const { kind, params: query } = await pageParamsWithContext(session, searchParams);

  // An old link must not select a record or a pending write in a new organization.
  const [record, unresolved] =
    kind === 'rejected'
      ? ([{ kind: 'NOT_FOUND' }, null] as const)
      : await Promise.all([
          fetchSupplier(session, id),
          readUnresolved(session, supplierWriteScope(id)),
        ]);

  // Before drawing private fields or commands, match the response to the
  // selection and the same organization or platform scope as the directory.
  const scope = supplierRecordScope(session);
  const result =
    record.kind === 'OK' &&
    (record.data.id !== id ||
      !scope ||
      (scope.kind === 'ORGANIZATION' && record.data.organizationId !== scope.organizationId))
      ? ({ kind: 'NOT_FOUND' } as const)
      : record;
  const showPending =
    result.kind !== 'FORBIDDEN' &&
    result.kind !== 'NOT_FOUND' &&
    !(result.kind === 'UNAVAILABLE' && result.status === HTTP_UNAUTHORIZED);
  const context = pageContext(session);
  const canReturn = kind === 'valid' && result.kind === 'OK';
  const [performance, orderHref] = await Promise.all([
    fetchOwnPerformance(session, id, result),
    canReturn ? verifiedBuyerOrderHref(session, query, result.data) : undefined,
  ]);
  const ownerReview =
    canReturn && (performance?.kind === 'OK' || canRetrySupplierRead(performance));
  const stock =
    ownerReview && query.fromStock !== undefined
      ? supplierStockReturn(session, query, result.data)
      : undefined;
  const retryRecord = kind === 'valid' && scope !== undefined && canRetrySupplierRead(result);
  // The pinned organization and route can validate the signed origin during an outage.
  // Only a fresh owner read above may expose the inventory destination.
  const retryOrganizationId =
    retryRecord && query.fromStock !== undefined ? actingOrganizationId(session) : null;
  const retryStockOrigin = retryOrganizationId
    ? supplierStockReturn(session, query, { id, organizationId: retryOrganizationId })?.origin
    : undefined;
  // An unfiltered offers return and a plain directory link share the same
  // organization tag. Use the current private record to choose the action.
  const activeOwner = ownerReview && result.data.status === 'ACTIVE';
  const manageOffers =
    activeOwner &&
    result.data.qualifiedFor.includes(OFFER_SUPPLIER_CAPABILITY) &&
    isDirectorySelection(query);
  const offers =
    activeOwner || ((ownerReview || retryRecord) && query.fromOffers !== undefined)
      ? supplierOffersReturn(session, manageOffers ? {} : query, id)
      : undefined;
  const comparison =
    (canReturn || retryRecord) &&
    query.fromProduct !== undefined &&
    provincePageEnabled('/marketplace')
      ? supplierComparison(query)
      : undefined;
  // Only a platform reader can open a different organization's seller record.
  // Performance retries are owner-only, so they cannot originate from a buyer order.
  const retryOrder =
    retryRecord && scope.kind === 'PLATFORM' && query.fromOrder !== undefined
      ? pendingOrderOrigin(query)
      : undefined;
  // A validated comparison survives an outage. Only a verified record can target an offer.
  const { fromProduct, fromOffer, ...selection } = comparison ?? {};
  const target =
    canReturn && fromProduct && fromOffer
      ? reviewedOfferTarget(context, result.data, fromProduct, fromOffer)
      : undefined;
  const comparisonHref = fromProduct
    ? contextHref(
        context,
        `/marketplace/${encodeURIComponent(fromProduct)}${target ? `#${target}` : ''}`,
        selection,
        { bindPath: true },
      )
    : undefined;
  // Never reuse another screen's selection as a supplier directory cursor.
  const directoryLink =
    query.fromStock === undefined &&
    query.fromOffers === undefined &&
    query.fromOrder === undefined &&
    (query.fromProduct === undefined ||
      query.status !== undefined ||
      query.capability !== undefined ||
      query.history !== undefined);
  const directoryHref =
    canReturn && directoryLink ? supplierDirectoryHref(context, query) : '/suppliers';

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/suppliers" />}
    >
      <PageHeader title="پرونده‌ی تأمین‌کننده" description="صلاحیت‌ها، وضعیت و تاریخچه‌ی تعلیق." />
      <div className="mt-2 flex flex-wrap gap-2">
        {stock ? (
          <ButtonLink href={stock.href} tone="quiet" referrerPolicy="no-referrer">
            بازگشت به موجودی محصول
          </ButtonLink>
        ) : null}
        {orderHref ? (
          <ButtonLink href={orderHref} tone="quiet" referrerPolicy="no-referrer">
            بازگشت به سفارش خرید
          </ButtonLink>
        ) : null}
        <ButtonLink
          href={comparisonHref ?? directoryHref}
          tone="quiet"
          referrerPolicy="no-referrer"
        >
          {comparisonHref ? 'بازگشت به مقایسهٔ پیشنهادها' : 'بازگشت به فهرست تأمین‌کنندگان'}
        </ButtonLink>
      </div>
      {showPending && unresolved ? (
        <div className="mt-4 flex flex-col gap-4">
          <SupplierPendingNotices
            session={session}
            pending={unresolved}
            supplierId={id}
            query={query}
          />
        </div>
      ) : null}
      <div className="mt-4">
        <SupplierDetailScreen
          result={result}
          retry={{
            id,
            context,
            origin: stock?.origin ?? retryStockOrigin ?? offers?.origin ?? comparison ?? retryOrder,
          }}
          performance={performance}
          offersLink={
            ownerReview && offers
              ? { href: offers.href, intent: manageOffers ? 'manage' : 'return' }
              : undefined
          }
          notice={readFlash(
            session,
            typeof query[FLASH_PARAM] === 'string' ? query[FLASH_PARAM] : undefined,
            id,
            SUPPLIER_NOTICES,
          )}
          commands={
            result.kind === 'OK'
              ? supplierCommandsFor(
                  session,
                  result.data,
                  unresolved?.kind !== 'NONE',
                  supplierActor(session),
                )
              : NO_COMMANDS
          }
        />
      </div>
    </AppShell>
  );
}
