import { redirect } from 'next/navigation';

import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { FLASH_PARAM } from '@/lib/form-fields';
import { RETURN_COMMANDS } from '@/lib/return-fields';
import { currentSession } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import { readFlash } from '@/server/flash';
import { fetchReturnOrder } from '@/server/orders';
import { pageContext, pageHref, pageParamsWithContext } from '@/server/page-context';
import { moduleEnabled } from '@/server/province';
import { returnQueueOrigin } from '@/server/return-queue';
import { readReturnRefundEvidence } from '@/server/return-refund';
import { walletRefundOrigin } from '@/server/wallet-return';
import { mintReturnSubmission } from '@/server/return-replay';
import {
  RETURN_ORDER_ID_PATTERN,
  assessShipments,
  cancelNotInPortal,
  canReadReturns,
  fetchReturn,
  fetchReturnShipments,
  returnCallerOf,
  returnCommandsFor,
  sideOf,
} from '@/server/returns';
import { PURCHASE_HISTORY, purchaseReversalLookupEnabled } from '@/server/rewards';
import { actingScope } from '@/server/session-organization';
import { signPayload } from '@/server/signed-payload';
import { submissionBinding } from '@/server/submission';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import type { OfferedReturnCommand } from '../ReturnCommands';
import { ReturnDetailScreen } from './ReturnDetailScreen';

/**
 * The `/returns/[id]` route — one return request (EXP-003, RUN-005).
 *
 * **No role check on the read.** marketplace-service lets the order's two
 * parties read it, and answers `404` to everyone else, exactly as for an id
 * that does not exist; the screen says the same for both. The order is read
 * after, for its product names and settlement references, and the
 * goods' side from inventory-service, which opens it to configured roles of
 * the shipment's two organizations — a refusal there hides nothing about the
 * request.
 *
 * Which forms are drawn is `returnCommandsFor`: a copy of the service's own
 * checks, from the roles **the access token** carries — and the withdrawal only
 * of a request not yet authorized (`PORTAL_CANCEL_FROM`); the buyer of an
 * authorized one is told, in fixed words, that the portal does not withdraw it.
 * Each form's stamp binds the request and the command
 * (`server/return-replay.ts`). UX only; the service decides again.
 */
export const dynamic = 'force-dynamic';

export default async function ReturnPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await params;
  const href = `/returns/${encodeURIComponent(id)}`;
  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${encodeURIComponent(href)}`);

  const query = await pageParamsWithContext(session, searchParams);
  if (query.kind === 'rejected') redirect('/returns');

  const flash = query.params[FLASH_PARAM];
  const notice = readFlash(
    session,
    typeof flash === 'string' ? flash : undefined,
    id,
    RETURN_COMMANDS,
  );

  const result = await fetchReturn(session, id);
  const orderId =
    result.kind === 'OK' && RETURN_ORDER_ID_PATTERN.test(result.data.orderId)
      ? result.data.orderId
      : null;
  const [order, listed] =
    result.kind === 'OK'
      ? await Promise.all([
          orderId ? fetchReturnOrder(session, orderId) : null,
          fetchReturnShipments(session, id),
        ])
      : [null, null];
  // What inventory lists is a claim; only shipments borne out by this request
  // are its goods (`isShipmentOfRequest`, PR 336 review 1, finding 1).
  const shipments = result.kind === 'OK' && listed ? assessShipments(result.data, listed) : null;
  const caller = returnCallerOf(session);
  // Both reads check membership independently. Only join an order to its return
  // when the two parties agree, and start a fresh list on the caller's side.
  const verifiedOrder =
    result.kind === 'OK' &&
    order?.kind === 'OK' &&
    order.data.buyerOrganizationId !== order.data.supplierOrganizationId &&
    order.data.buyerOrganizationId === result.data.buyerOrganizationId &&
    order.data.supplierOrganizationId === result.data.supplierOrganizationId
      ? order.data
      : null;
  const role = verifiedOrder ? sideOf(caller, verifiedOrder) : null;
  const canNavigate = moduleEnabled('parts') && canReadReturns(caller.roles);
  const queue =
    canNavigate && result.kind === 'OK'
      ? returnQueueOrigin(session, caller, result.data, query.params)
      : undefined;
  const orderLinks =
    orderId && role && canNavigate
      ? {
          order: pageHref(session, `/orders/${encodeURIComponent(orderId)}`, { role }),
          returns: pageHref(session, '/returns', { role, orderId }),
        }
      : null;
  const evidence =
    result.kind === 'OK'
      ? await readReturnRefundEvidence(session, id, result.data, verifiedOrder, shipments, {
          includeTransaction: true,
        })
      : null;

  const refund = evidence?.refund ?? null;
  // The payer enters the verified reference in the rewards form. Keep it out of URLs.
  const reversalLookupHref =
    refund?.status === 'APPLIED' && refund.reversalId && purchaseReversalLookupEnabled(session)
      ? pageHref(session, '/rewards#reversalId', { history: PURCHASE_HISTORY })
      : null;
  const walletRefund =
    query.params.walletRefund !== undefined
      ? await walletRefundOrigin(session, query.params, id, verifiedOrder, evidence)
      : undefined;

  // readReturnRefundEvidence verifies the payer, settlement and return together. Mirror
  // the settlement lookup form so its page rechecks the evidence on every visit.
  const sessionMaxAgeSeconds = webServerEnv().WEB_SESSION_MAX_AGE_SECONDS;
  const settlementId = verifiedOrder?.economicSettlementId;
  const settlementHref =
    refund && refund.status !== 'UNVERIFIED' && settlementId && orderId && canNavigate
      ? pageHref(session, `/settlements/${encodeURIComponent(settlementId)}`, {
          lookup: signPayload(
            session,
            `settlement-return/${settlementId}`,
            {},
            sessionMaxAgeSeconds,
          ),
          returnId: id,
        })
      : null;

  const productNames = verifiedOrder
    ? new Map(
        verifiedOrder.lines.flatMap((line) =>
          line.id === null ? [] : [[line.id, line.productName] as const],
        ),
      )
    : null;

  const offered: OfferedReturnCommand[] =
    result.kind === 'OK'
      ? returnCommandsFor(caller, result.data).map((command) => ({
          command,
          submission: mintReturnSubmission(session, { command, returnId: id }),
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
      sidebar={<PortalSidebar session={session} currentHref="/returns" />}
    >
      <PageHeader
        title="جزئیات درخواست بازگشت"
        description="این درخواست کجاست، چه کالایی را بازمی‌گرداند و در این مرحله چه اقدامی از سوی شما لازم است."
      />
      <div className="mt-2">
        <ButtonLink href={queue?.href ?? '/returns'} tone="quiet" referrerPolicy="no-referrer">
          بازگشت به فهرست درخواست‌های بازگشت
        </ButtonLink>
      </div>
      <div className="mt-4">
        <ReturnDetailScreen
          result={result}
          orderLinks={orderLinks}
          productNames={productNames}
          refund={refund}
          reversalLookupHref={reversalLookupHref}
          walletRefund={walletRefund}
          returnQueue={queue?.token}
          context={pageContext(session)}
          settlementHref={settlementHref}
          shipments={shipments}
          cancelNotInPortal={result.kind === 'OK' && cancelNotInPortal(caller, result.data)}
          offered={offered}
          csrfToken={session.csrfToken}
          binding={submissionBinding(session)}
          sessionMaxAgeSeconds={sessionMaxAgeSeconds}
          notice={notice}
          pageHref={href}
        />
      </div>
    </AppShell>
  );
}
