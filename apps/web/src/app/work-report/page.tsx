import { Activity, CalendarDays } from 'lucide-react';
import { notFound, redirect } from 'next/navigation';

import { ContextField } from '@/app/ContextField';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { formatJalaliDateTime } from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { pageContext, pageParams } from '@/server/page-context';
import { globalRealmRoles } from '@/server/realm-roles';
import { actingScope, sessionRoles } from '@/server/session-organization';
import { fetchWorkReport, workReportFilters } from '@/server/work-report';
import {
  Alert,
  AppShell,
  Button,
  ButtonLink,
  EmptyState,
  Identifier,
  PageHeader,
  Section,
  TableScroll,
  TopBar,
} from '@/ui';

export const metadata = { title: 'گزارش کار | رستا' };

const outcomeLabels = { SUCCESS: 'موفق', FAILURE: 'ناموفق', REFUSED: 'ردشده' };
const actorLabels = { USER: 'کاربر', SERVICE: 'سرویس', SYSTEM: 'سامانه', ANONYMOUS: 'ناشناس' };

type Search = Record<string, string | string[] | undefined>;

export default async function WorkReportPage({
  searchParams,
}: {
  searchParams: Promise<Search>;
}): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/work-report');
  const platform = globalRealmRoles(session.accessToken).includes('SYSTEM_ADMIN');
  const roles = sessionRoles(session) ?? [];
  if (roles.includes('AUDITOR') || (!platform && !roles.includes('UNION_ADMIN'))) notFound();

  const filters = workReportFilters(await pageParams(session, searchParams));
  const context = pageContext(session);
  const report = await fetchWorkReport(session, filters);
  const filterQuery = {
    days: filters.days,
    end: new Date(filters.end).toISOString(),
    ...(filters.actorType ? { actorType: filters.actorType } : {}),
    ...(filters.outcome ? { outcome: filters.outcome } : {}),
  };
  const control = 'min-h-11 rounded-lg border border-border bg-surface-base px-3 text-content';

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/work-report" />}
    >
      <PageHeader
        title="گزارش کار"
        description="پیگیری رویدادهای ثبت‌شده و نتیجهٔ اقدام‌ها از سرویس ممیزی رستا."
      />
      <Section
        headingId="work-filters"
        title={
          <span className="flex items-center gap-2">
            <CalendarDays size={19} aria-hidden /> فیلتر گزارش
          </span>
        }
        description={
          platform
            ? 'دامنهٔ گزارش مطابق دسترسی مدیر سامانه است.'
            : 'گزارش رویدادهای سازمان فعال شما را نشان می‌دهد.'
        }
      >
        <form
          action="/work-report"
          method="get"
          className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-4"
        >
          <ContextField context={context} />
          <label htmlFor="work-report-days" className="grid gap-1 text-sm">
            بازه
            <select
              id="work-report-days"
              name="days"
              className={control}
              defaultValue={filters.days}
            >
              <option value="7">۷ روز گذشته</option>
              <option value="30">۳۰ روز گذشته</option>
            </select>
          </label>
          <label htmlFor="work-report-actor" className="grid gap-1 text-sm">
            نوع اقدام‌کننده
            <select
              id="work-report-actor"
              name="actorType"
              className={control}
              defaultValue={filters.actorType ?? ''}
            >
              <option value="">همه</option>
              {Object.entries(actorLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label htmlFor="work-report-outcome" className="grid gap-1 text-sm">
            نتیجه
            <select
              id="work-report-outcome"
              name="outcome"
              className={control}
              defaultValue={filters.outcome ?? ''}
            >
              <option value="">همه</option>
              {Object.entries(outcomeLabels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Button type="submit" className="min-h-11">
            نمایش گزارش
          </Button>
        </form>
      </Section>
      <Section
        headingId="work-events"
        title={
          <span className="flex items-center gap-2">
            <Activity size={19} aria-hidden /> رویدادها
          </span>
        }
        actions={
          platform && report.kind === 'OK' && report.data.items.length > 0 ? (
            <ButtonLink
              tone="secondary"
              href={contextHref(context, '/work-report/export', {
                ...filterQuery,
                ...(filters.cursor ? { cursor: filters.cursor } : {}),
              })}
            >
              دریافت CSV این صفحه
            </ButtonLink>
          ) : null
        }
      >
        {report.kind === 'UNAVAILABLE' ? (
          <Alert tone="warning">
            گزارش از سرویس ممیزی دریافت نشد. دوباره تلاش کنید. کد پیگیری{' '}
            <Identifier>{report.correlationId}</Identifier>
          </Alert>
        ) : report.kind === 'FORBIDDEN' ? (
          <Alert tone="warning">حساب شما اجازهٔ مشاهدهٔ رویدادهای این محدوده را ندارد.</Alert>
        ) : report.data.items.length === 0 ? (
          <EmptyState
            title="رویدادی پیدا نشد"
            description="بازه را تغییر دهید یا فیلتر نتیجه را بردارید."
          />
        ) : (
          <>
            <TableScroll label="جدول رویدادهای ثبت‌شده">
              <table className="w-full text-start text-sm">
                <thead className="bg-surface-sunken">
                  <tr className="text-start">
                    {['زمان', 'اقدام‌کننده', 'اقدام', 'سرویس', 'نتیجه'].map((label) => (
                      <th
                        key={label}
                        scope="col"
                        className="whitespace-nowrap px-3 py-3 text-start"
                      >
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {report.data.items.map((event) => (
                    <tr key={event.id}>
                      <td className="whitespace-nowrap px-3 py-3">
                        {formatJalaliDateTime(event.occurredAt)}
                      </td>
                      <td className="px-3 py-3">
                        {actorLabels[event.actorType]}
                        {event.actorId && (
                          <div className="mt-1 text-xs text-content-muted">
                            <Identifier>{event.actorId}</Identifier>
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        <Identifier>{event.action}</Identifier>
                      </td>
                      <td className="px-3 py-3">
                        <Identifier>{event.sourceService}</Identifier>
                      </td>
                      <td className="whitespace-nowrap px-3 py-3">
                        {outcomeLabels[event.outcome]}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
            {report.data.nextCursor && (
              <ButtonLink
                href={contextHref(context, '/work-report', {
                  ...filterQuery,
                  cursor: report.data.nextCursor,
                })}
                tone="secondary"
                className="self-start"
              >
                صفحهٔ بعد
              </ButtonLink>
            )}
          </>
        )}
      </Section>
    </AppShell>
  );
}
