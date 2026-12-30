import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';

import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { FLASH_PARAM } from '@/lib/form-fields';
import { INVENTORY_COMMANDS } from '@/lib/inventory-commands';
import type { OrderListRole } from '@/lib/order-fields';
import { contextHref } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import { readFlash } from '@/server/flash';
import {
  fetchShipment,
  fetchShipmentTracking,
  matchesShipmentRequest,
  shipmentFilter,
  type ReadResult,
  type ShipmentSummary,
} from '@/server/inventory';
import {
  inventoryCallerOf,
  isConsigneeOnly,
  mayOperateInventory,
  shipmentMovesFor,
  type InventoryCaller,
} from '@/server/inventory-commands';
import { mintInventorySubmission } from '@/server/inventory-replay';
import { fetchOrder } from '@/server/orders';
import { pageContext, pageParamsWithContext, type PageParams } from '@/server/page-context';
import { provincePageEnabled } from '@/server/province';
import { RETURN_ORDER_ID_PATTERN, sideOf } from '@/server/returns';
import type { WebSession } from '@/server/session';
import { actingScope } from '@/server/session-organization';
import { submissionBinding } from '@/server/submission';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import type { OfferedInventoryCommand } from '../../InventoryCommands';
import { shipmentPosition, type ShipmentPosition } from '../../shipment-navigation';
import { shipmentOrderOrigin } from '../../shipment-order-link';
import { readShipmentHolds, type ShipmentHold } from './shipment-holds';
import { ShipmentScreen } from './ShipmentScreen';

/**
 * The `/inventory/shipments/[id]` route — one shipment and its tracking
 * (ADR-056 § 2, § 5), with the dispatch and the delivery.
 *
 * The service authorizes the origin and consignee through their own roles.
 * Recheck the request and acting role before using the detail. A mismatch
 * gets the same screen as a missing shipment.
 *
 * Which moves are drawn is `shipmentMovesFor`: a copy of the service's own
 * checks — an operator of the origin warehouse's owner, from the status the
 * move needs — from the roles **the access token** carries. The consignee is
 * told, in fixed words, that it only reads (Q-114). Each form's stamp binds the
 * shipment, the command and the `version` this page showed
 * (`server/inventory-replay.ts`). UX only; the service decides again.
 */
export const dynamic = 'force-dynamic';

// A shipment reference is supplied by the origin. Only marketplace can establish
// the order's parties, and only the order page decides whether receipt is available.
async function verifiedOrder(
  session: WebSession,
  caller: InventoryCaller,
  shipment: ShipmentSummary,
): Promise<{ role: OrderListRole | null; holds: ShipmentHold[] | null } | null> {
  const { orderReference, organizationId, consigneeOrganizationId } = shipment;
  if (
    organizationId === consigneeOrganizationId ||
    !orderReference ||
    !RETURN_ORDER_ID_PATTERN.test(orderReference) ||
    !provincePageEnabled('/orders')
  ) {
    return null;
  }
  const order = await fetchOrder(session, orderReference);
  if (
    order.kind !== 'OK' ||
    order.data.id !== orderReference ||
    order.data.buyerOrganizationId !== consigneeOrganizationId ||
    order.data.supplierOrganizationId !== organizationId
  ) {
    return null;
  }
  return {
    role: sideOf(caller, order.data),
    holds: await readShipmentHolds(session, shipment, order.data),
  };
}

function returnPosition(
  session: WebSession,
  query: PageParams,
  shipment: ReadResult<ShipmentSummary>,
  caller: InventoryCaller,
): ShipmentPosition | undefined {
  if (query.from !== 'inventory' || (shipment.kind !== 'OK' && shipment.kind !== 'UNAVAILABLE')) {
    return undefined;
  }
  // The context binds the organization, not the filter. Recheck both the role
  // and, once the detail is available, this organization's side of the shipment.
  const { side } = shipmentFilter(session, query.side);
  if (shipment.kind === 'OK') {
    if (side === 'origin' && caller.organizationId !== shipment.data.organizationId)
      return undefined;
    if (side === 'consignee' && caller.organizationId !== shipment.data.consigneeOrganizationId)
      return undefined;
  }
  return shipmentPosition(side, query.scursor);
}

export default async function ShipmentPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const { id } = await params;
  const href = `/inventory/shipments/${encodeURIComponent(id)}`;
  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${encodeURIComponent(href)}`);

  const { kind, params: query } = await pageParamsWithContext(session, searchParams);
  const flash = query[FLASH_PARAM];
  const notice = readFlash(
    session,
    typeof flash === 'string' ? flash : undefined,
    id,
    INVENTORY_COMMANDS,
  );

  const detail =
    kind === 'rejected' ? ({ kind: 'NOT_FOUND' } as const) : await fetchShipment(session, id);
  const shipment =
    detail.kind === 'OK' && !matchesShipmentRequest(session, id, detail.data)
      ? ({ kind: 'NOT_FOUND' } as const)
      : detail;
  const caller = inventoryCallerOf(session);
  const context = pageContext(session);
  const position = returnPosition(session, query, shipment, caller);
  const backHref = position
    ? contextHref(
        context,
        '/inventory#shipments',
        { side: position.side, scursor: position.scursor },
        { bindPath: true },
      )
    : '/inventory';
  const consigneeOnly = shipment.kind === 'OK' && isConsigneeOnly(caller, shipment.data);
  const [tracking, order] = await Promise.all([
    shipment.kind === 'OK' ? fetchShipmentTracking(session, id, shipment.data) : shipment,
    shipment.kind === 'OK' ? verifiedOrder(session, caller, shipment.data) : null,
  ]);
  const orderRole = order?.role;
  const offered: OfferedInventoryCommand[] =
    shipment.kind === 'OK'
      ? shipmentMovesFor(caller, shipment.data).map((command) => ({
          command,
          submission: mintInventorySubmission(session, {
            command,
            scope: { kind: 'SHIPMENT', shipmentId: id },
            expectedVersion: shipment.data.version,
          }),
        }))
      : [];

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/inventory" />}
    >
      <PageHeader
        title="اطلاعات محموله"
        description="این محموله کجاست، چه مرحله‌هایی از حمل دارد و در این مرحله چه اقدامی از سوی شما ممکن است."
      />
      <div className="mt-2">
        <ButtonLink href={backHref} tone="quiet" referrerPolicy="no-referrer">
          {position ? 'بازگشت به فهرست محموله‌ها' : 'بازگشت به انبار'}
        </ButtonLink>
      </div>
      <div className="mt-4">
        <ShipmentScreen
          shipment={shipment}
          tracking={tracking}
          offered={offered}
          canOperate={mayOperateInventory(caller)}
          consigneeOnly={consigneeOnly}
          orderRole={orderRole}
          holds={order?.holds}
          orderOrigin={
            shipment.kind === 'OK' && orderRole && position
              ? shipmentOrderOrigin(session, shipment.data, position)
              : undefined
          }
          csrfToken={session.csrfToken}
          binding={submissionBinding(session)}
          context={context}
          position={position}
          sessionMaxAgeSeconds={webServerEnv().WEB_SESSION_MAX_AGE_SECONDS}
          notice={notice}
          pageHref={href}
        />
      </div>
    </AppShell>
  );
}
