import { notFound } from 'next/navigation';
import {
  discoveryLogin,
  discoveryFilter,
  discoveryView,
  discoveryCursor,
  discoveryViews,
  requirePermittedTarget,
  requireAggregationView,
} from '@/server/rfq-navigation';
import { canAccessQuotation, procurementEnabled, rfqEnabled } from '@/server/rfq-capability';
import { discoveryPosition } from '@/server/rfq-discovery-history';
import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import { fetchAggregations } from '@/server/aggregations';
import { fetchRfqs } from '@/server/rfqs';
import { pageContext, pageParams } from '@/server/page-context';
import { actingScope } from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { DiscoveryScreen } from './DiscoveryScreen';

export const dynamic = 'force-dynamic';
export default async function DiscoveryPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  if (!procurementEnabled()) notFound();
  if (!rfqEnabled()) await requireAggregationView(props);
  const session = await currentSession();
  if (!session) return discoveryLogin(props);
  const views = discoveryViews(session);
  const first = views[0];
  if (!first) notFound();
  const { searchParams } = props;
  const params = await pageParams(session, searchParams);
  await requirePermittedTarget(props, params, views, 'view');
  const view = discoveryView(params.view) ?? first;
  const filter = discoveryFilter(view, params.status);
  const windows = views.includes('aggregations');
  const allowRfq = views.includes('buyer') || views.includes('supplier');
  const { cursor, history, pagination } = discoveryPosition(
    session,
    view,
    filter.status,
    discoveryCursor(params.cursor),
    params.history,
  );
  const result =
    filter.view === 'aggregations'
      ? await fetchAggregations(session, cursor, filter.status)
      : await fetchRfqs(session, view === 'buyer' ? 'BUYER' : 'SUPPLIER', cursor, filter.status);
  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/procurement/demands" />}
    >
      <PageHeader
        title={
          !windows
            ? 'استعلام‌های خرید'
            : allowRfq
              ? 'خریدهای تجمیعی و استعلام‌ها'
              : 'خریدهای تجمیعی'
        }
        description={
          !windows
            ? 'استعلام‌های قابل دسترس سازمان فعال را ببینید.'
            : allowRfq
              ? 'پنجره‌های تجمیع سازمان و استعلام‌های قابل دسترس را ببینید.'
              : 'پنجره‌های تجمیع سازمان فعال را ببینید.'
        }
      />
      {windows ? (
        <div className="mt-2">
          <ButtonLink href="/procurement/demands" tone="quiet">
            بازگشت به نیازها
          </ButtonLink>
        </div>
      ) : null}
      <div className="mt-4">
        <DiscoveryScreen
          views={views}
          view={view}
          context={pageContext(session)}
          quotationCsrf={
            view === 'supplier' && canAccessQuotation(session) ? session.csrfToken : undefined
          }
          cursor={cursor}
          history={history}
          pagination={result.kind === 'OK' ? pagination(result.data.nextCursor) : undefined}
          status={filter.status}
          result={result}
        />
      </div>
    </AppShell>
  );
}
