import { redirect } from 'next/navigation';

import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { FLASH_PARAM } from '@/lib/form-fields';
import { INVENTORY_COMMANDS } from '@/lib/inventory-commands';
import { currentSession } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import { readFlash } from '@/server/flash';
import { fetchShipment, fetchShipmentTracking, matchesShipmentRequest } from '@/server/inventory';
import {
  inventoryCallerOf,
  isConsigneeOnly,
  mayOperateInventory,
  shipmentMovesFor,
} from '@/server/inventory-commands';
import { mintInventorySubmission } from '@/server/inventory-replay';
import { submissionBinding } from '@/server/submission';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import type { OfferedInventoryCommand } from '../../InventoryCommands';
import { ShipmentScreen } from './ShipmentScreen';
import { pageContext, pageParams } from '@/server/page-context';
import { actingScope } from '@/server/session-organization';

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

export default async function ShipmentPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const href = `/inventory/shipments/${encodeURIComponent(id)}`;
  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${encodeURIComponent(href)}`);

  const flash = (await pageParams(session, searchParams))[FLASH_PARAM];
  const notice = readFlash(
    session,
    typeof flash === 'string' ? flash : undefined,
    id,
    INVENTORY_COMMANDS,
  );

  const detail = await fetchShipment(session, id);
  const shipment =
    detail.kind === 'OK' && !matchesShipmentRequest(session, id, detail.data)
      ? ({ kind: 'NOT_FOUND' } as const)
      : detail;
  // A second lookup could authorize tracking for a different warehouse or consignee.
  const tracking =
    shipment.kind === 'OK' ? await fetchShipmentTracking(session, id, shipment.data) : shipment;

  const caller = inventoryCallerOf(session);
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
        <ButtonLink href="/inventory" tone="quiet">
          بازگشت به انبار
        </ButtonLink>
      </div>
      <div className="mt-4">
        <ShipmentScreen
          shipment={shipment}
          tracking={tracking}
          offered={offered}
          canOperate={mayOperateInventory(caller)}
          consigneeOnly={shipment.kind === 'OK' && isConsigneeOnly(caller, shipment.data)}
          csrfToken={session.csrfToken}
          binding={submissionBinding(session)}
          context={pageContext(session)}
          sessionMaxAgeSeconds={webServerEnv().WEB_SESSION_MAX_AGE_SECONDS}
          notice={notice}
          pageHref={href}
        />
      </div>
    </AppShell>
  );
}
