import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';

import { PortalSidebar } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { pageHref, pageParams } from '@/server/page-context';
import {
  canReadPlatformOrganizations,
  fetchPendingMemberships,
  PENDING_MEMBERSHIPS_PATH,
  PLATFORM_ORGANIZATIONS_PATH,
} from '@/server/platform-organizations';
import { actingScope } from '@/server/session-organization';
import {
  Alert,
  AppShell,
  ButtonLink,
  EmptyState,
  NoAccessState,
  PageHeader,
  Section,
  StatusBadge,
  TopBar,
} from '@/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'درخواست‌های عضویت در انتظار بررسی | رستا' };

type PageProps = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function PendingMembershipsPage({
  searchParams,
}: PageProps): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/platform/organizations/pending');
  if (!canReadPlatformOrganizations(session)) notFound();

  const params = await pageParams(session, searchParams);
  const report = await fetchPendingMemberships(session, params);
  const showFirst =
    report.kind === 'UNAVAILABLE' || (report.kind === 'OK' && params.cursor !== undefined);
  const nextCursor = report.kind === 'OK' ? report.nextCursor : null;
  return (
    <AppShell
      key={actingScope(session)}
      topBar={<TopBar organizationName="مدیریت سامانه" logoutCsrfToken={session.csrfToken} />}
      sidebar={<PortalSidebar session={session} currentHref="/platform" />}
    >
      <PageHeader
        title="درخواست‌های عضویت در انتظار بررسی"
        description="این فهرست فقط برای مشاهده است. ثبت درخواست به معنی عضویت فعال یا اجازهٔ ورود به سامانه نیست."
        breadcrumb={
          <Link
            href={PLATFORM_ORGANIZATIONS_PATH}
            className="w-fit rounded text-sm text-accent-on-surface underline underline-offset-4"
          >
            مدیریت سازمان‌ها
          </Link>
        }
      />
      <Section headingId="pending-memberships" title="متقاضیان عضویت">
        {report.kind === 'FORBIDDEN' ? (
          <NoAccessState />
        ) : report.kind !== 'OK' ? (
          <Alert tone="warning">فهرست درخواست‌های عضویت خوانده نشد.</Alert>
        ) : report.items.length === 0 ? (
          <EmptyState
            title="درخواستی در این صفحه نیست"
            description="درخواست‌های در انتظار بررسی در این بخش نمایش داده می‌شوند."
          />
        ) : (
          <ul dir="rtl" className="grid gap-3 lg:grid-cols-2">
            {report.items.map(({ fullName, organizationName }, index) => (
              <li key={index} className="min-w-0 space-y-2 rounded-xl border border-border p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <bdi className="min-w-0 break-words font-bold">{fullName}</bdi>
                  <StatusBadge status="PENDING" label="در انتظار تأیید هویت" />
                </div>
                <p className="break-words text-sm">
                  سازمان درخواستی <bdi className="font-medium">{organizationName}</bdi>
                </p>
              </li>
            ))}
          </ul>
        )}
        {showFirst || nextCursor ? (
          <nav aria-label="صفحه‌های درخواست عضویت" className="flex flex-wrap gap-3">
            {showFirst ? (
              <ButtonLink href={PENDING_MEMBERSHIPS_PATH} tone="secondary">
                ابتدای فهرست
              </ButtonLink>
            ) : null}
            {nextCursor ? (
              <ButtonLink
                href={pageHref(session, PENDING_MEMBERSHIPS_PATH, { cursor: nextCursor })}
              >
                صفحهٔ بعد
              </ButtonLink>
            ) : null}
          </nav>
        ) : null}
      </Section>
    </AppShell>
  );
}
