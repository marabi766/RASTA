import {
  discoveryLogin,
  discoveryView,
  discoveryCursor,
  defaultView,
  requireAggregationView,
} from '@/server/rfq-navigation';
import { rfqEnabled } from '@/server/rfq-capability';
import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import { canUseDemands } from '@/server/demand-commands';
import { webServerEnv } from '@/server/env';
import { fetchAggregations } from '@/server/aggregations';
import { fetchRfqs } from '@/server/rfqs';
import { pageContext, pageParams } from '@/server/page-context';
import { actingScope, sessionRoles } from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { DiscoveryScreen } from './DiscoveryScreen';

export const dynamic = 'force-dynamic';
export default async function DiscoveryPage(props: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const allowRfq = rfqEnabled();
  if (!allowRfq) await requireAggregationView(props);
  const session = await currentSession();
  if (!session) return discoveryLogin(props);
  const { searchParams } = props;
  const params = await pageParams(session, searchParams);
  const view = allowRfq ? (discoveryView(params.view) ?? defaultView(session)) : 'aggregations';
  const cursor = discoveryCursor(params.cursor);
  const result =
    view === 'aggregations'
      ? await fetchAggregations(session, cursor)
      : await fetchRfqs(session, view === 'buyer' ? 'BUYER' : 'SUPPLIER', cursor);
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
        title={allowRfq ? 'خریدهای تجمیعی و استعلام‌ها' : 'خریدهای تجمیعی'}
        description={
          allowRfq
            ? 'پنجره‌های تجمیع سازمان و استعلام‌های قابل دسترس را ببینید.'
            : 'پنجره‌های تجمیع سازمان فعال را ببینید.'
        }
      />
      {canUseDemands(sessionRoles(session), webServerEnv()) ? (
        <div className="mt-2">
          <ButtonLink href="/procurement/demands" tone="quiet">
            بازگشت به نیازها
          </ButtonLink>
        </div>
      ) : null}
      <div className="mt-4">
        <DiscoveryScreen
          allowRfq={allowRfq}
          view={view}
          context={pageContext(session)}
          cursor={cursor}
          result={result}
        />
      </div>
    </AppShell>
  );
}
