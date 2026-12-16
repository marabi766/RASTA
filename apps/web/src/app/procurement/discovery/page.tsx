import {
  discoveryLogin,
  discoveryView,
  discoveryCursor,
  defaultView,
} from '@/server/rfq-navigation';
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
  const session = await currentSession();
  if (!session) return discoveryLogin(props);
  const { searchParams } = props;
  const params = await pageParams(session, searchParams);
  const view = discoveryView(params.view) ?? defaultView(session);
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
        title="خریدهای تجمیعی و استعلام‌ها"
        description="پنجره‌های تجمیع سازمان و استعلام‌های قابل دسترس را ببینید."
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
          view={view}
          context={pageContext(session)}
          cursor={cursor}
          result={result}
        />
      </div>
    </AppShell>
  );
}
