import { provincePageEnabled } from '@/server/province';
import { notFound, redirect } from 'next/navigation';
import { Bell, CalendarDays, ChartNoAxesCombined } from 'lucide-react';
import { AppShell, Alert, TopBar, ButtonLink } from '@/ui';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { Presentation } from '@/app/Presentation';
import { actingScope } from '@/server/session-organization';
import { pageParams } from '@/server/page-context';
import { currentSession } from '@/server/current-session';
import { canPresent, presentationView } from '@/server/presentation-view';
import { buyer } from '@/server/work-insights';
import { formatJalaliDateTime } from '@/lib/format';
import { ProvinceBoard } from './ProvinceBoard';
import s from '../activity-center/workspace.module.css';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'نقشه و گزارش استان | رستا' };
export default async function Overview({
  searchParams,
}: {
  searchParams: Promise<{ county?: string; pending?: string }>;
}): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login');
  if (
    !canPresent(session) ||
    !provincePageEnabled('/fleet-insights') ||
    !provincePageEnabled('/procurement/demands')
  )
    notFound();
  const [params, view] = await Promise.all([
    pageParams(session, searchParams),
    presentationView(session),
  ]);
  const county = view?.offices.find((o) => o.county === params.county)?.county ?? '';
  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/presentation" />}
    >
      <div className={s.heading}>
        <h1>نقشه و گزارش استان</h1>
        <div>
          <Presentation />
          <ButtonLink tone="quiet" href="/activity-center">
            <Bell size={17} /> مرکز اعلان‌ها
          </ButtonLink>
          <ButtonLink tone="quiet" href="/calendar">
            <CalendarDays size={17} /> تقویم
          </ButtonLink>
          {buyer(session) && (
            <ButtonLink tone="secondary" href="/procurement/insights">
              <ChartNoAxesCombined size={17} /> تحلیل خرید
            </ButtonLink>
          )}
        </div>
      </div>
      {view ? (
        <>
          <ProvinceBoard
            key={county + String(params.pending)}
            readOnly
            initialMap
            initialCounty={county}
            initialPending={params.pending === '1'}
            data={{
              offices: view.offices,
              total: view.offices.length,
              pending: view.agenda.reduce((sum, g) => sum + g.count, 0),
            }}
          />
          <p className="text-sm text-content-muted">
            آخرین به‌روزرسانی گزارش استان · {formatJalaliDateTime(view.asOf)}
          </p>
        </>
      ) : (
        <Alert tone="warning">گزارش استان در دسترس نیست.</Alert>
      )}
    </AppShell>
  );
}
