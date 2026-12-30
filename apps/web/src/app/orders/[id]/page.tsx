import { organizationIdSchema } from '@rasta/contracts';
import { redirect, unstable_rethrow } from 'next/navigation';
import type { ReactElement } from 'react';

import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import {
  isOrderCommand,
  ORDER_COMMANDS,
  ORDER_LIST_ROLES,
  ORDER_PLACED,
  type OrderListRole,
} from '@/lib/order-fields';
import { FLASH_PARAM } from '@/lib/form-fields';
import { contextHref } from '@/lib/page-context';
import { readFlash } from '@/server/flash';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
import { webServerEnv } from '@/server/env';
import { readOrderShipments } from '@/server/inventory';
import { DIRECTORY_BATCH_SIZE, MAX_PAGES_PER_BATCH } from '@/server/offer-suppliers';
import { readOrderFinance } from '@/server/order-finance';
import { fetchOrder, type OrderDetail } from '@/server/orders';
import { pageContext, pageHref, pageParamsWithContext } from '@/server/page-context';
import { portalNavForSession } from '@/server/portal-nav';
import { provincePageEnabled } from '@/server/province';
import { mintReturnSubmission } from '@/server/return-replay';
import { orderPurchaseLookupEnabled } from '@/server/rewards';
import { sellerOfferLinks } from '@/server/seller-offers';
import {
  RETURNABLE_ORDER_STATUS,
  RETURN_ORDER_ID_PATTERN,
  canRequestReturn,
  fetchReturnsOfOrder,
  returnCallerOf,
  returnableLines,
  sideOf,
} from '@/server/returns';
import type { WebSession } from '@/server/session';
import { actingScope } from '@/server/session-organization';
import { signPayload } from '@/server/signed-payload';
import { mintSubmissionId, submissionBinding } from '@/server/submission';
import { canActAsSupplier, supplierActor } from '@/server/supplier-commands';
import { fetchSuppliers, type SupplierSummary } from '@/server/suppliers';
import { verifiedShipmentHref } from '@/app/inventory/shipment-order-link';
import { PURCHASE_REWARDS } from '@/app/nav';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { OrderPurchaseLookup } from '@/app/rewards/OrderPurchaseLookup';
import { canRetrySupplierRead } from '@/app/suppliers/[id]/supplier-read-retry';
import { supplierOrderOrigin } from '@/app/suppliers/supplier-order-link';
import { supplierRecordHref, supplierRecordScope } from '@/app/suppliers/supplier-record-link';

import { orderQueueParams } from '../OrdersScreen';
import {
  OrderDetailScreen,
  type OrderDetailScreenProps,
  shipmentOperatorOrganization,
} from './OrderDetailScreen';

/**
 * The `/orders/[id]` route — جزئیات سفارش + Stepper (docs/16 § ۱۶٫۶).
 *
 * Whether this caller may see the order, and which
 * commands they may issue on it, are both marketplace-service's answers,
 * against the record: a non-party gets `404` (rendered as absent), and the
 * commands arrive as `availableActions`, computed for this caller.
 */
export const dynamic = 'force-dynamic';

export default async function OrderPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const { id } = await params;
  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${encodeURIComponent(`/orders/${id}`)}`);

  const { kind, params: query } = await pageParamsWithContext(session, searchParams);
  // Both parties may see the same order, but a tagged link belongs to only one organization.
  if (kind === 'rejected') return renderOrderPage(session, null);

  // The confirmation this session's own write earned for this order, signed for it and for
  // this organization (`server/flash.ts`) — never a flag somebody could type (PR 405 review 2, F2).
  const confirmed = readFlash(session, query[FLASH_PARAM], id, [...ORDER_COMMANDS, ORDER_PLACED]);
  const done = isOrderCommand(confirmed) ? confirmed : undefined;
  const placed = confirmed === ORDER_PLACED;

  const result = await fetchOrder(session, id);

  let retry: OrderDetailScreenProps['retry'];
  if (result.kind === 'UNAVAILABLE') {
    // The requested role is only a navigation hint. A fresh read must establish the party below.
    const role = ORDER_LIST_ROLES.find((candidate) => candidate === query.role);
    retry = {
      id,
      context: pageContext(session),
      queue: role ? orderQueueParams(query, role) : null,
    };
  }

  // Returns (EXP-003): this order's requests on the viewer's side, and the
  // request form where `canRequestReturn` — a copy of marketplace-service's
  // checks, from the token's roles — says the service would take one.
  let returns: OrderDetailScreenProps['returns'] = null;
  let side: OrderListRole | null = null;
  let purchaseRewards: OrderDetailScreenProps['purchaseRewards'];
  let readHref: string | undefined;
  let queueHref = '/orders';
  let queueToken: string | undefined;
  if (result.kind === 'OK') {
    const order = result.data;
    const caller = returnCallerOf(session);
    side = sideOf(caller, order);
    if (
      side === 'BUYER' &&
      order.status === 'COMPLETED' &&
      order.supplierOrganizationId &&
      order.buyerOrganizationId !== order.supplierOrganizationId &&
      orderPurchaseLookupEnabled(session, order.id)
    ) {
      // The reference belongs in the protected form, never in the history URL.
      const historyHref = portalNavForSession(session).find(
        (item) => item.destination === PURCHASE_REWARDS,
      )?.href;
      if (historyHref) {
        purchaseRewards = {
          lookup: <OrderPurchaseLookup session={session} order={order} />,
          historyHref,
        };
      }
    }
    if (side !== null) {
      const queue = orderQueueParams(query, side);
      if (queue) {
        queueHref = pageHref(session, '/orders', { ...queue });
        // Carry only this party's validated list filters through the command POST.
        queueToken = signPayload(
          session,
          'order-queue',
          { orderId: order.id, ...queue },
          webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
        );
      }

      const requests = await fetchReturnsOfOrder(session, order.id, side);
      const mayRequest = side === 'BUYER' && canRequestReturn(caller, order);
      const available = returnableLines(order, requests.kind === 'OK' ? requests.data : null);
      // What each line allows must be known — every request of the order read —
      // before the form is offered (PR 336 review 1, finding 3).
      const remainingKnown = available.every((line) => line.available !== null);
      const offerable = mayRequest && remainingKnown;
      const orderPath = `/orders/${encodeURIComponent(order.id)}`;
      // A fresh GET carries only this party's queue, never a confirmation or submission.
      readHref = pageHref(session, orderPath, { role: side, ...queue });
      returns = {
        requests,
        remainingUnknown: mayRequest && !remainingKnown,
        offered: offerable
          ? [
              {
                command: 'REQUEST',
                submission: mintReturnSubmission(session, {
                  command: 'REQUEST',
                  orderId: order.id,
                }),
              },
            ]
          : [],
        lines: order.lines.flatMap((line) => {
          const known = available.find((entry) => entry.orderLineId === line.id);
          return known
            ? [
                {
                  orderLineId: known.orderLineId,
                  productName: line.productName,
                  identifiers: { productId: line.productId, offerId: line.offerId },
                  sold: line.quantity,
                  available: known.available,
                },
              ]
            : [];
        }),
        notCompleted: side === 'BUYER' && order.status !== RETURNABLE_ORDER_STATUS,
        binding: submissionBinding(session),
        sessionMaxAgeSeconds: webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
        pageHref: orderPath,
        readHref,
      };
    }
  }

  const isBuyer = side === 'BUYER';
  const [demoMode, finance, shipments, supplierPerformance] = await Promise.all([
    fetchDemoMode(session),
    isBuyer && result.kind === 'OK'
      ? readOrderFinance(session, result.data).catch((error: unknown) => {
          unstable_rethrow(error);
          return { kind: 'UNVERIFIED' } as const;
        })
      : null,
    // Inventory checks the acting party and its own read permissions independently.
    result.kind === 'OK'
      ? readOrderShipments(session, result.data).catch(() => ({ complete: false, items: [] }))
      : null,
    result.kind === 'OK' && side && readHref
      ? resolveSupplierPerformance(session, result.data, side, readHref)
      : undefined,
  ]);

  const shipmentHref =
    result.kind === 'OK' && result.data.id === id && side && shipments
      ? await verifiedShipmentHref(session, query, result.data, side, shipments)
      : undefined;

  return renderOrderPage(
    session,
    <OrderDetailScreen
      result={result}
      retry={retry}
      isBuyer={isBuyer}
      supplierPerformance={supplierPerformance}
      purchaseRewards={purchaseRewards}
      finance={finance}
      shipments={shipments}
      canPrepareShipment={
        !isBuyer &&
        shipments !== null &&
        result.kind === 'OK' &&
        shipmentOperatorOrganization(session) === result.data.supplierOrganizationId
      }
      offerLinks={result.kind === 'OK' ? sellerOfferLinks(session, result.data) : undefined}
      csrfToken={session.csrfToken}
      queueToken={queueToken}
      mintSubmissionId={() => mintSubmissionId(session)}
      done={done}
      placed={placed}
      returns={returns}
      demoMode={demoMode}
    />,
    queueHref,
    shipmentHref,
  );
}

// The directory returns strings. Never turn an organization ID into a record path.
const SUPPLIER_SEGMENT = /^SUP[_-][A-Za-z0-9_-]{1,60}$/;

async function resolveSupplierPerformance(
  session: WebSession,
  { id, buyerOrganizationId, supplierOrganizationId }: OrderDetail,
  side: OrderListRole,
  readHref: string,
): Promise<OrderDetailScreenProps['supplierPerformance']> {
  if (buyerOrganizationId === supplierOrganizationId) return undefined;
  const scope = supplierRecordScope(session);
  if (
    !scope ||
    (scope.kind === 'ORGANIZATION' && scope.organizationId !== supplierOrganizationId) ||
    !provincePageEnabled('/suppliers')
  ) {
    return undefined;
  }
  if (side === 'SUPPLIER') {
    const actor = supplierActor(session);
    if (!actor || !canActAsSupplier(actor, supplierOrganizationId)) return undefined;
  }

  if (!organizationIdSchema.safeParse(supplierOrganizationId).success) return { kind: 'UNMATCHED' };

  // The offers map intentionally drops failed batches. Here only a complete directory
  // read can establish a match, and only the verified order supplies the filter.
  let supplier: SupplierSummary | undefined;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES_PER_BATCH; page += 1) {
    const result = await fetchSuppliers(session, {
      limit: DIRECTORY_BATCH_SIZE,
      organizationIds: [supplierOrganizationId],
      cursor,
    }).catch(() => undefined);
    if (result?.kind !== 'OK') {
      return {
        kind: 'UNAVAILABLE',
        retryHref:
          side === 'BUYER' && canRetrySupplierRead(result) && RETURN_ORDER_ID_PATTERN.test(id)
            ? readHref
            : undefined,
      };
    }
    for (const entry of result.data.items) {
      if (entry.organizationId !== supplierOrganizationId) continue;
      if (supplier) return { kind: 'UNAVAILABLE' };
      supplier = entry;
    }
    if (!result.data.hasMore) break;
    if (!result.data.nextCursor || page + 1 === MAX_PAGES_PER_BATCH) return { kind: 'UNAVAILABLE' };
    cursor = result.data.nextCursor;
  }

  if (!supplier?.displayName.trim() || !SUPPLIER_SEGMENT.test(supplier.id)) {
    return { kind: 'UNMATCHED' };
  }
  const path = supplierRecordHref(scope, supplier);
  if (!path) return { kind: 'UNMATCHED' };
  return {
    kind: 'MATCHED',
    name: supplier.displayName,
    href: contextHref(
      pageContext(session),
      `${path}#supplier-performance`,
      // Only buyers need the signed purchase-order return link.
      side === 'BUYER' ? { fromOrder: supplierOrderOrigin(session, id, supplier) } : {},
      { bindPath: true },
    ),
  };
}

function renderOrderPage(
  session: WebSession,
  detail: ReactElement | null,
  queueHref = '/orders',
  shipmentHref?: string,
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
      sidebar={<PortalSidebar session={session} currentHref="/orders" />}
    >
      <PageHeader
        title="جزئیات سفارش"
        description={
          detail
            ? 'این سفارش کجاست، و در این مرحله چه اقدامی از سوی شما لازم است.'
            : 'این پیوند برای سازمان فعلی معتبر نیست. سفارش را از فهرست سفارش‌ها باز کنید.'
        }
      />
      <div className="mt-2 flex flex-wrap gap-2">
        {shipmentHref ? (
          <ButtonLink href={shipmentHref} tone="quiet" referrerPolicy="no-referrer">
            بازگشت به محموله
          </ButtonLink>
        ) : null}
        <ButtonLink href={queueHref} tone="quiet">
          بازگشت به فهرست سفارش‌ها
        </ButtonLink>
      </div>
      {detail ? <div className="mt-4">{detail}</div> : null}
    </AppShell>
  );
}
