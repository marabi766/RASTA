import { mintRfqIssue } from '@/server/rfq-issue';
import { MAX_CRITERIA, rfqDetailSchema } from '@/server/rfqs';
import { mintAggregationCancel } from '@/server/aggregation-cancel';
import { AggregationActions } from './AggregationActions';
import { Contributions } from './Contributions';
import { procurementEnabled } from '@/server/rfq-capability';
import { discoveryCursor, discoveryViews } from '@/server/rfq-navigation';
import { notFound, redirect } from 'next/navigation';
import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { contextHref } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { fetchAggregation, fetchDemands } from '@/server/demands';
import { pageContext, pageParamsWithContext, type PageParams } from '@/server/page-context';
import { aggregationIdSchema } from '@/server/rfq-links';
import { actingScope } from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { AggregationSection } from '../../../AggregationSection';
import { aggregationProduct } from '../../../demands/aggregation-product';
import { discoveryHref } from '../../DiscoveryScreen';

export const dynamic = 'force-dynamic';

export default async function AggregationPage({
  params,
  searchParams = Promise.resolve({}),
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<PageParams>;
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
  const query = await pageParamsWithContext(session, searchParams);
  if (query.kind === 'rejected') notFound();
  const cursor = discoveryCursor(query.params.cursor);
  if (query.params.cursor !== undefined && !cursor) notFound();
  // An RFQ read grants no demand access. Always ask the aggregation endpoint.
  const result = await fetchAggregation(session, id);
  const contributions =
    result.kind === 'OK' && query.params.contributions === '1'
      ? await fetchDemands(session, { aggregation: result.data, ...(cursor ? { cursor } : {}) })
      : null;
  const context = pageContext(session);
  const cancel = result.kind === 'OK' ? mintAggregationCancel(session, result.data) : null;
  const issue = result.kind === 'OK' ? mintRfqIssue(session, result.data) : null;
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
      {result.kind === 'OK' && (
        <Contributions
          aggregationId={result.data.id}
          context={context}
          result={contributions}
          hasCursor={!!cursor}
        />
      )}
      {result.kind === 'OK' && aggregationProduct(result.data) && (
        <div className="mt-4">
          <ButtonLink
            href={contextHref(context, '/procurement/demands#demand-create', {
              fromAggregation: result.data.id,
            })}
          >
            ثبت نیاز برای همین کالا
          </ButtonLink>
        </div>
      )}
      {(issue || cancel) && (
        <AggregationActions
          key={cancel?.baseline ?? issue?.baseline}
          cancel={cancel}
          issue={
            issue && {
              fields: issue,
              maxCriteria: MAX_CRITERIA,
              natures: rfqDetailSchema.shape.procurementNature.options,
            }
          }
        />
      )}
    </AppShell>
  );
}
