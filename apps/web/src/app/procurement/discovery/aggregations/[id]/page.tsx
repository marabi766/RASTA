import { mintRfqIssue } from '@/server/rfq-issue';
import { MAX_CRITERIA, rfqDetailSchema } from '@/server/rfqs';
import { mintAggregationCancel } from '@/server/aggregation-cancel';
import { AggregationActions } from './AggregationActions';
import { Contributions } from './Contributions';
import { procurementEnabled } from '@/server/rfq-capability';
import { discoveryViews } from '@/server/rfq-navigation';
import { discoveryPosition } from '@/server/rfq-discovery-history';
import { z } from 'zod';
import { notFound, redirect } from 'next/navigation';
import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { contextHref } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { fetchAggregation, fetchDemands, type DemandPage, type ReadResult } from '@/server/demands';
import { pageContext, pageParamsWithContext, type PageParams } from '@/server/page-context';
import { aggregationIdSchema, discoveryCursorSchema } from '@/server/rfq-links';
import { actingScope } from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { AggregationSection } from '../../../AggregationSection';
import { aggregationHref, type AggregationOrigin } from '../../../ProcurementLinks';
import { aggregationProduct } from '../../../demands/aggregation-product';
import { discoveryHref } from '../../DiscoveryScreen';

export const dynamic = 'force-dynamic';

const windowQuery = z.object({
  status: z.literal('OPEN').optional(),
  listCursor: discoveryCursorSchema.optional(),
  contributions: z.literal('1').optional(),
  cursor: discoveryCursorSchema.optional(),
});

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
  const parsed = windowQuery.safeParse(query.params);
  if (!parsed.success || (parsed.data.cursor && !parsed.data.contributions)) notFound();
  const { status, cursor } = parsed.data;
  const { cursor: listCursor, history } = discoveryPosition(
    session,
    'aggregations',
    status,
    parsed.data.listCursor,
    query.params.history,
  );
  // An RFQ read grants no demand access. Always ask the aggregation endpoint.
  const result = await fetchAggregation(session, id);
  const contributions =
    result.kind === 'OK' && parsed.data.contributions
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
        <ButtonLink
          tone="quiet"
          href={discoveryHref(context, 'aggregations', listCursor, status, history)}
        >
          بازگشت به خریدهای تجمیعی
        </ButtonLink>
      </div>
      <AggregationSection
        allowBuyerRfq={views.includes('buyer')}
        result={result}
        context={context}
        listOrigin={status || listCursor ? { status, listCursor, history } : undefined}
      />
      {result.kind === 'OK' && (
        <WindowContributions
          aggregationId={result.data.id}
          origin={{ context, status, listCursor, history }}
          result={contributions}
          hasCursor={!!cursor}
        />
      )}
      {result.kind === 'OK' && aggregationProduct(result.data) && (
        <div className="mt-4">
          <ButtonLink
            href={contextHref(context, '/procurement/demands#demand-create', {
              fromAggregation: result.data.id,
              fromStatus: status,
              fromListCursor: listCursor,
              fromContributions: parsed.data.contributions,
              fromCursor: cursor,
            })}
          >
            ثبت نیاز برای همین کالا
          </ButtonLink>
        </div>
      )}
      {result.kind === 'OK' && (issue || cancel) && (
        <AggregationActions
          key={cancel?.baseline ?? issue?.baseline}
          cancel={cancel}
          issue={
            issue && {
              fields: issue,
              aggregation: {
                id: result.data.id,
                productId: result.data.productId,
                demandCount: result.data.demandCount,
                totalQuantity: result.data.totalQuantity,
              },
              maxCriteria: MAX_CRITERIA,
              natures: rfqDetailSchema.shape.procurementNature.options,
            }
          }
        />
      )}
    </AppShell>
  );
}

function WindowContributions({
  aggregationId,
  origin,
  result,
  hasCursor,
}: {
  aggregationId: string;
  origin: AggregationOrigin;
  result: ReadResult<DemandPage> | null;
  hasCursor: boolean;
}): React.JSX.Element {
  const { context, status, listCursor } = origin;
  const href = (cursor?: string): string => aggregationHref(aggregationId, origin, { cursor });
  if ((!status && !listCursor) || (result && result.kind !== 'OK')) {
    return (
      <Contributions
        aggregationId={aggregationId}
        context={context}
        result={result}
        hasCursor={hasCursor}
      />
    );
  }
  if (!result) {
    return (
      <div className="mt-4">
        <ButtonLink tone="secondary" href={href()}>
          مشاهده نیازهای این تجمیع
        </ButtonLink>
      </div>
    );
  }
  // The standalone pager knows only the demand cursor. Keep the rows and
  // render the list-aware controls here so every link retains the window page.
  const { items, nextCursor } = result.data;
  return (
    <>
      {!items.length && nextCursor ? (
        <p id="contributions">در این صفحه نیازی نمایش داده نمی‌شود. صفحه بعد را بررسی کنید.</p>
      ) : (
        <Contributions
          aggregationId={aggregationId}
          context={context}
          result={{ kind: 'OK', data: { items, nextCursor: null } }}
          hasCursor={false}
        />
      )}
      {(hasCursor || nextCursor) && (
        <nav className="mt-4 flex flex-wrap gap-3" aria-label="صفحه‌بندی نیازهای این تجمیع">
          {hasCursor && (
            <ButtonLink tone="quiet" href={href()}>
              صفحه اول نیازها
            </ButtonLink>
          )}
          {nextCursor && (
            <ButtonLink tone="secondary" href={href(nextCursor)}>
              صفحه بعد نیازها
            </ButtonLink>
          )}
        </nav>
      )}
    </>
  );
}
