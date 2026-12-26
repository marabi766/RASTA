import { notFound, redirect } from 'next/navigation';

import { Alert, AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { DEMAND_NOTICES, isDemandStatus } from '@/lib/demand-commands';
import { FLASH_PARAM } from '@/lib/form-fields';
import { currentSession } from '@/server/current-session';
import { discoveryViews, procurementEnabled } from '@/server/rfq-capability';
import { fetchAggregation, fetchDemand, fetchDemandAggregation } from '@/server/demands';
import { mintWithdrawal } from '@/server/demand-withdrawal';
import { readFlash } from '@/server/flash';
import { pageContext, pageParamsWithContext } from '@/server/page-context';
import { actingScope } from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import { demandsHref } from '../DemandsScreen';
import { contributionHref, contributionOrigin } from '../contribution-origin';
import { DemandDetailScreen } from './DemandDetailScreen';

/**
 * The `/procurement/demands/[id]` route — one demand and the window it joined.
 *
 * The pinned aggregation grant admits the reader. Ownership of the demand
 * and its window is checked separately in `server/demands.ts`.
 */
export const dynamic = 'force-dynamic';

export default async function DemandPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  if (!procurementEnabled()) notFound();
  const { id } = await params;
  const session = await currentSession();
  if (!session) {
    redirect(`/login?returnTo=${encodeURIComponent(`/procurement/demands/${id}`)}`);
  }
  const views = discoveryViews(session);
  if (!views.includes('aggregations')) notFound();
  const { kind, params: query } = await pageParamsWithContext(session, searchParams);
  const context = pageContext(session);
  const status = typeof query.status === 'string' ? query.status.trim() : undefined;
  const cursor = typeof query.cursor === 'string' ? query.cursor.trim() || undefined : undefined;
  const backHref = demandsHref({
    context,
    status: isDemandStatus(status) ? status : undefined,
    cursor,
  });

  const result =
    kind === 'rejected' ? ({ kind: 'NOT_FOUND' } as const) : await fetchDemand(session, id);
  const aggregation =
    result.kind === 'OK' ? await fetchDemandAggregation(session, result.data) : null;
  // The service chooses the window on write. The original window is only a way back.
  const origin = contributionOrigin.safeParse(query).data;
  const different =
    origin && result.kind === 'OK' && origin.fromAggregation !== result.data.aggregationId;
  const source = different ? await fetchAggregation(session, origin.fromAggregation) : aggregation;
  const returnHref =
    origin &&
    result.kind === 'OK' &&
    source?.kind === 'OK' &&
    source.data.productId === result.data.productId
      ? contributionHref(context, origin)
      : null;
  const flash = query[FLASH_PARAM];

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
        title="نیاز تدارکات"
        description="وضعیت نیاز و پنجره تجمیعی که به آن پیوسته است."
      />
      <div className="mt-2 flex flex-wrap gap-2">
        {returnHref && (
          <ButtonLink href={returnHref} tone="secondary">
            بازگشت به خرید تجمیعی
          </ButtonLink>
        )}
        <ButtonLink href={backHref} tone="quiet">
          بازگشت به فهرست نیازها
        </ButtonLink>
      </div>
      <div className="mt-4">
        {returnHref && different && (
          <Alert tone="warning">این نیاز به پنجرهٔ دیگری پیوسته است.</Alert>
        )}
        <DemandDetailScreen
          context={context}
          result={result}
          aggregation={aggregation}
          withdrawal={
            result.kind === 'OK' && aggregation?.kind === 'OK'
              ? mintWithdrawal(session, result.data, aggregation.data)
              : null
          }
          allowBuyerRfq={views.includes('buyer')}
          notice={readFlash(
            session,
            typeof flash === 'string' ? flash : undefined,
            id,
            DEMAND_NOTICES,
          )}
        />
      </div>
    </AppShell>
  );
}
