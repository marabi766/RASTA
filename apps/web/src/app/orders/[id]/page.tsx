import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';

import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { isOrderCommand, ORDER_COMMANDS, ORDER_PLACED } from '@/lib/order-fields';
import { FLASH_PARAM } from '@/lib/form-fields';
import { readFlash } from '@/server/flash';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
import { webServerEnv } from '@/server/env';
import { fetchOrder } from '@/server/orders';
import { handOver, pageHref, pageParamsWithContext, type PageParams } from '@/server/page-context';
import { mintReturnSubmission } from '@/server/return-replay';
import {
  RETURNABLE_ORDER_STATUS,
  canRequestReturn,
  fetchReturnsOfOrder,
  returnCallerOf,
  returnableLines,
  sideOf,
} from '@/server/returns';
import type { WebSession } from '@/server/session';
import { actingScope } from '@/server/session-organization';
import { mintSubmissionId, submissionBinding } from '@/server/submission';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import { orderQueueParams } from '../OrdersScreen';
import { OrderDetailScreen, type OrderDetailScreenProps } from './OrderDetailScreen';

// The command redirect carries only the signed confirmation and organization.
// Recover navigation hints from the submitting detail page only. The referrer
// is optional, untrusted, and never used as a destination or proof of a write.
async function submittingQueue(session: WebSession, id: string): Promise<PageParams> {
  const referrer = (await headers()).get('referer');
  if (!referrer) return {};
  let source: URL;
  try {
    source = new URL(referrer);
  } catch {
    return {};
  }
  if (
    source.origin !== new URL(webServerEnv().WEB_PUBLIC_ORIGIN).origin ||
    source.username ||
    source.password ||
    source.pathname !== `/orders/${encodeURIComponent(id)}`
  )
    return {};

  const fields = [...new URLSearchParams(source.search)];
  const params = Object.fromEntries(fields);
  if (Object.keys(params).length !== fields.length) return {};
  return handOver(session, params);
}

/**
 * The `/orders/[id]` route — جزئیات سفارش + Stepper (docs/16 § ۱۶٫۶).
 *
 * **No role check here.** Whether this caller may see the order, and which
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

  // Returns (EXP-003): this order's requests on the viewer's side, and the
  // request form where `canRequestReturn` — a copy of marketplace-service's
  // checks, from the token's roles — says the service would take one.
  let returns: OrderDetailScreenProps['returns'] = null;
  let isBuyer = false;
  let queueHref = '/orders';
  if (result.kind === 'OK') {
    const order = result.data;
    const caller = returnCallerOf(session);
    const side = sideOf(caller, order);
    isBuyer = side === 'BUYER';
    if (side !== null) {
      const source =
        done && query.role === undefined && query.status === undefined && query.cursor === undefined
          ? await submittingQueue(session, id)
          : query;
      const queue = orderQueueParams(source, side);
      if (queue) queueHref = pageHref(session, '/orders', { ...queue });

      const requests = await fetchReturnsOfOrder(session, order.id, side);
      const mayRequest = side === 'BUYER' && canRequestReturn(caller, order);
      const available = returnableLines(order, requests.kind === 'OK' ? requests.data : null);
      // What each line allows must be known — every request of the order read —
      // before the form is offered (PR 336 review 1, finding 3).
      const remainingKnown = available.every((line) => line.available !== null);
      const offerable = mayRequest && remainingKnown;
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
                  sold: line.quantity,
                  available: known.available,
                },
              ]
            : [];
        }),
        notCompleted: side === 'BUYER' && order.status !== RETURNABLE_ORDER_STATUS,
        binding: submissionBinding(session),
        sessionMaxAgeSeconds: webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
        pageHref: `/orders/${encodeURIComponent(order.id)}`,
      };
    }
  }

  const demoMode = await fetchDemoMode(session);

  return renderOrderPage(
    session,
    <OrderDetailScreen
      result={result}
      isBuyer={isBuyer}
      csrfToken={session.csrfToken}
      mintSubmissionId={() => mintSubmissionId(session)}
      done={done}
      placed={placed}
      returns={returns}
      demoMode={demoMode}
    />,
    queueHref,
  );
}

function renderOrderPage(
  session: WebSession,
  detail: ReactElement | null,
  queueHref = '/orders',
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
      <div className="mt-2">
        <ButtonLink href={queueHref} tone="quiet">
          بازگشت به فهرست سفارش‌ها
        </ButtonLink>
      </div>
      {detail ? <div className="mt-4">{detail}</div> : null}
    </AppShell>
  );
}
