import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';

import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { ORDER_LIST_ROLES, type OrderListRole } from '@/lib/order-fields';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
import { readOrderShipmentBatch } from '@/server/inventory';
import { fetchOrders, type OrderListQuery } from '@/server/orders';
import { pageContext, pageParamsWithContext } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { actingScope } from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import { OrdersScreen, orderQueuePosition, receiptQueueOrders } from './OrdersScreen';

/**
 * The `/orders` route — سفارش‌ها (docs/16 § ۱۶٫۶, `PROCUREMENT_USER`,
 * `SUPPLIER`).
 *
 * The order lifecycle only. Browsing a catalogue and placing an order —
 * `/marketplace` — is its own screen and not in this one, the way `/drivers`
 * did not also build `/assets`.
 *
 * **No role check here**, for the reason every portal route has none:
 * marketplace-service decides who may read which order, against the record
 * (`access.ts`), and a refusal is rendered as an outcome (`docs/16` § ۱۶٫۱۱).
 */
export const dynamic = 'force-dynamic';

function one(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function side(value: string | undefined): OrderListRole {
  // Anything the service would not accept falls back to its own default,
  // rather than being forwarded to earn a 400 the person cannot act on.
  return (ORDER_LIST_ROLES as readonly string[]).includes(value ?? '')
    ? (value as OrderListRole)
    : 'BUYER';
}

export default async function OrdersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const active = await currentSession();
  if (!active) redirect('/login?returnTo=/orders');
  const session = { ...active };

  const { kind, params } = await pageParamsWithContext(session, searchParams);
  // A dispute without an order ID links here with only the buyer's or supplier's context.
  if (kind === 'rejected') return renderOrdersPage(session, null);

  const role = side(one(params.role));
  const position = orderQueuePosition(params, role);
  const query: OrderListQuery = position?.query ?? { role, status: one(params.status) };
  // The queue and its detail links keep the history. Marketplace accepts one order ID.
  const result = await fetchOrders(session, { ...query, cursor: position?.cursors.at(-1) });
  const demoMode = await fetchDemoMode(session);
  const shipments =
    query.role === 'BUYER' && result.kind === 'OK'
      ? await readOrderShipmentBatch(
          session,
          receiptQueueOrders(result.data, demoMode),
          'consignee',
        )
      : null;

  return renderOrdersPage(
    session,
    <OrdersScreen
      result={result}
      query={{ ...query, context: pageContext(session) }}
      demoMode={demoMode}
      shipments={shipments}
    />,
  );
}

function renderOrdersPage(session: WebSession, list: ReactElement | null): ReactElement {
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
        title="سفارش‌ها"
        description={
          list
            ? 'سفارش‌هایی که این سازمان ثبت کرده یا به آن داده شده، و مرحله‌ای که هر کدام در آن است.'
            : 'این پیوند برای سازمان فعلی معتبر نیست. فهرست سفارش‌های سازمان فعلی را دوباره باز کنید.'
        }
      />
      <div className="mt-4">
        {list ?? (
          <ButtonLink href="/orders" tone="quiet">
            بازگشت به فهرست سفارش‌ها
          </ButtonLink>
        )}
      </div>
    </AppShell>
  );
}
