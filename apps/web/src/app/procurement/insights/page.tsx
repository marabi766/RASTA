import { canPresent, presentationView } from '@/server/presentation-view';
import { formatJalaliDateTime } from '@/lib/format';
import { aggregationStatusLabel } from '@/lib/labels';
import { fa } from '../../activity-center/dates';
import { Presentation } from '@/app/Presentation';
import { notFound, redirect } from 'next/navigation';
import { CalendarDays, ClipboardList } from 'lucide-react';
import { Alert, AppShell, ButtonLink, TopBar } from '@/ui';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { pageHref, pageParamsWithContext } from '@/server/page-context';
import { currentSession } from '@/server/current-session';
import { actingScope } from '@/server/session-organization';
import { buyer, purchasing } from '@/server/work-insights';
import { BuyingBoard } from './BuyingBoard';
import s from '../../activity-center/workspace.module.css';
export const dynamic = 'force-dynamic';
export const metadata = { title: 'تحلیل خرید تجمیعی | رستا' };
export default async function Insights({
  searchParams,
}: {
  searchParams: Promise<{ source?: string; group?: string }>;
}): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login');
  if (!buyer(session)) notFound();
  const { kind, params } = await pageParamsWithContext(session, searchParams);
  // A retry from another organization must not open the current buyer's default report.
  if (kind === 'rejected') notFound();
  const shared = canPresent(session);
  const sample = shared && params.source !== 'company';
  const companyHref = pageHref(session, '/procurement/insights', { source: 'company' });
  const view = sample ? await presentationView(session) : null;
  const company = sample ? null : await purchasing(session);
  const data = view
    ? {
        groups: view.groups,
        demandCount: view.groups.reduce((total, group) => total + group.needs, 0),
      }
    : company && { groups: company.groups, demandCount: company.entries.length };
  const picked = view?.groups.find((g) => g.id === params.group);
  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/procurement/insights" />}
    >
      <div className={s.heading}>
        <h1>تحلیل خرید تجمیعی</h1>
        <div>
          <Presentation />
          {shared && (
            <ButtonLink tone="quiet" href="/presentation">
              نقشه استان
            </ButtonLink>
          )}
          <ButtonLink tone="quiet" href="/calendar">
            <CalendarDays size={18} /> تقویم
          </ButtonLink>
          <ButtonLink tone="secondary" href="/procurement/demands">
            <ClipboardList size={17} /> نیازهای خرید
          </ButtonLink>
        </div>
      </div>
      {shared && (
        <div className="flex flex-wrap items-center gap-3">
          <ButtonLink href="/procurement/insights" tone={sample ? 'primary' : 'secondary'}>
            خریدهای نمونه
          </ButtonLink>
          <ButtonLink href={companyHref} tone={sample ? 'secondary' : 'primary'}>
            خریدهای سازمان
          </ButtonLink>
          {sample && view && (
            <span className="text-sm text-content-muted">
              گزارش نمایشی · {formatJalaliDateTime(view.asOf)}
            </span>
          )}
        </div>
      )}
      {picked && (
        <section id="selected-group" className={s.content} aria-label="جزئیات گروه نمونه">
          <div className={s.head}>
            <h2>{picked.title}</h2>
            <ButtonLink href="/procurement/insights" tone="quiet">
              بستن جزئیات
            </ButtonLink>
          </div>
          <div className={s.item}>
            <div className={s.info}>
              <h3>
                {aggregationStatusLabel(picked.status)} · مقدار تجمیع‌شده {fa(picked.amount)}
              </h3>
              <p>ثبت نیاز · {formatJalaliDateTime(picked.submitted)}</p>
              <p>آغاز تجمیع · {formatJalaliDateTime(picked.opened)}</p>
              <p>پایان مهلت · {formatJalaliDateTime(picked.closes)}</p>
            </div>
          </div>
        </section>
      )}
      {!data || !Number.isSafeInteger(data.demandCount) ? (
        <Alert
          tone="warning"
          actions={
            !sample ? (
              <ButtonLink href={companyHref} tone="secondary">
                تلاش دوباره
              </ButtonLink>
            ) : undefined
          }
        >
          اطلاعات خرید در دسترس نیست.
        </Alert>
      ) : (
        <>
          {company?.partial && (
            <Alert tone="warning">
              این گزارش محدود به گروه‌های قابل دریافت از حداکثر ۱۰۰ نیاز اخیر و ۴۰ گروه است. بخشی از
              اطلاعات در گزارش نیست.
            </Alert>
          )}
          <BuyingBoard
            key={sample ? 'report' : 'company'}
            groups={data.groups}
            now={Date.now()}
            entries={data.demandCount}
          />
        </>
      )}
    </AppShell>
  );
}
