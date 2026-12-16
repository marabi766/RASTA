import { procurementEnabled } from '@/server/rfq-capability';
import { discoveryViews } from '@/server/rfq-navigation';
import { notFound, redirect } from 'next/navigation';
import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import { fetchAggregation } from '@/server/demands';
import { pageContext } from '@/server/page-context';
import { aggregationIdSchema } from '@/server/rfq-links';
import { actingScope } from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { AggregationSection } from '../../../AggregationSection';
import { discoveryHref } from '../../DiscoveryScreen';

export const dynamic = 'force-dynamic';

export default async function AggregationPage({
  params,
}: {
  params: Promise<{ id: string }>;
}): Promise<React.JSX.Element> {
  if (!procurementEnabled()) notFound();
  const { id } = await params;
  const session = await currentSession();
  if (!session) {
    const path = aggregationIdSchema.safeParse(id).success
      ? `/procurement/discovery/aggregations/${encodeURIComponent(id)}`
      : '/procurement/discovery';
    redirect(`/login?returnTo=${encodeURIComponent(path)}`);
  }
  const views = discoveryViews(session);
  if (!views.includes('aggregations')) notFound();
  // An RFQ read grants no demand access. Always ask the aggregation endpoint.
  const result = await fetchAggregation(session, id);
  const context = pageContext(session);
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
        title="جزئیات خرید تجمیعی"
        description="نیازهای یک کالا در سازمان فعال و تنظیمات زمان آغاز تجمیع"
      />
      <div>
        <ButtonLink tone="quiet" href={discoveryHref(context, 'aggregations')}>
          بازگشت به خریدهای تجمیعی
        </ButtonLink>
      </div>
      <AggregationSection
        allowBuyerRfq={views.includes('buyer')}
        result={result}
        context={context}
      />
    </AppShell>
  );
}
