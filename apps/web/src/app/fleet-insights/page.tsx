import { redirect } from 'next/navigation';

import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { currentSession } from '@/server/current-session';
import {
  canReadFleetInsights,
  fetchFleetInsights,
  fleetInsightsRange,
} from '@/server/fleet-insights';
import { pageContext, pageParams } from '@/server/page-context';
import { actingScope } from '@/server/session-organization';
import { AppShell, NoAccessState, PageHeader, TopBar } from '@/ui';

import { FleetInsightsScreen } from './FleetInsightsScreen';

export const dynamic = 'force-dynamic';

export default async function FleetInsightsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/fleet-insights');

  const allowed = canReadFleetInsights(session);
  const range = allowed ? fleetInsightsRange(await pageParams(session, searchParams)) : null;
  const result = range?.kind === 'OK' ? await fetchFleetInsights(session, range.window) : null;

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/fleet-insights" />}
    >
      {range ? (
        <FleetInsightsScreen context={pageContext(session)} range={range} result={result} />
      ) : (
        <>
          <PageHeader title="تحلیل ناوگان" />
          <NoAccessState description="برای دریافت گزارش ناوگان، این حساب باید در سازمان فعال نقش مجاز داشته باشد." />
        </>
      )}
    </AppShell>
  );
}
