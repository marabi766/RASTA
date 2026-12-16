import { redirect } from 'next/navigation';
import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import { fetchAggregations } from '@/server/aggregations';
import { fetchRfqs } from '@/server/rfqs';
import { pageContext, pageParams } from '@/server/page-context';
import { actingScope } from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { DiscoveryScreen, type View } from './DiscoveryScreen';

export const dynamic = 'force-dynamic';
export default async function DiscoveryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/procurement/discovery');
  const params = await pageParams(session, searchParams);
  const view: View =
    params.view === 'buyer' || params.view === 'supplier' ? params.view : 'aggregations';
  const cursor =
    typeof params.cursor === 'string' && params.cursor.trim() ? params.cursor : undefined;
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
      <div className="mt-2">
        <ButtonLink href="/procurement/demands" tone="quiet">
          بازگشت به نیازها
        </ButtonLink>
      </div>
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
