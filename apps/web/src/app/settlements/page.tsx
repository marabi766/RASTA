import { redirect } from 'next/navigation';

import { AppShell, PageHeader, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import {
  fetchSettlements,
  settlementListQuerySchema,
  type SettlementListQuery,
} from '@/server/settlements';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import { SettlementsScreen } from './SettlementsScreen';
import { actingScope } from '@/server/session-organization';
import { pageContext, pageParams } from '@/server/page-context';

/**
 * The `/settlements` route — تسویه‌ها (docs/16 § ۱۶٫۶), read-only.
 *
 * **No role check here**, like every portal route: economic-service decides
 * who may read settlements, and a refusal is rendered as an outcome. The
 * navigation entry is gated by role for convenience only (`portal-nav.ts`).
 */
export const dynamic = 'force-dynamic';

export default async function SettlementsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/settlements');

  const params = await pageParams(session, searchParams);
  const query: SettlementListQuery = settlementListQuerySchema.safeParse(params).data ?? {
    view: 'PAID',
  };
  const result = await fetchSettlements(session, query);

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/settlements" />}
    >
      <PageHeader
        title="تسویه‌ها"
        description="تسویه‌هایی که این سازمان پرداخت کرده یا دریافت کرده است؛ فقط خواندنی."
      />
      <div className="mt-4">
        <SettlementsScreen result={result} query={{ ...query, context: pageContext(session) }} />
      </div>
    </AppShell>
  );
}
