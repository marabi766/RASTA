import { organizationIdSchema } from '@rasta/contracts';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';

import { PortalSidebar } from '@/app/PortalSidebar';
import { roleLabel } from '@/lib/organization-fields';
import { currentSession } from '@/server/current-session';
import { directoryQuery } from '@/server/organization-directory-query';
import { pageContext, pageParams } from '@/server/page-context';
import {
  canReadPlatformOrganizations,
  fetchOrganizationDirectory,
  fetchPlatformOrganization,
  organizationDirectoryHref,
  platformOrganizationsHref,
  readPlatformOrganizationFilters,
} from '@/server/platform-organizations';
import { actingScope } from '@/server/session-organization';
import { Alert, AppShell, ButtonLink, EmptyState, PageHeader, Section, TopBar } from '@/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'اعضای سازمان | رستا', robots: { index: false, follow: false } };

type PageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

const lists = [
  { key: 'members', after: 'membersAfter', title: 'اعضای فعال', label: 'نقش‌ها' },
  {
    key: 'pending',
    after: 'pendingAfter',
    title: 'در انتظار تأیید هویت',
    label: 'نقش‌های درخواستی',
  },
] as const;

export default async function OrganizationMembersPage({
  params,
  searchParams,
}: PageProps): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/platform/organizations');
  if (!canReadPlatformOrganizations(session)) notFound();

  const id = organizationIdSchema.safeParse((await params).id);
  if (!id.success) notFound();
  const query = await pageParams(session, searchParams);
  const cursors = directoryQuery.safeParse({
    membersAfter: query.membersAfter,
    pendingAfter: query.pendingAfter,
  });
  if (!cursors.success) notFound();

  const context = pageContext(session);
  const filters = readPlatformOrganizationFilters(query);
  const organization = await fetchPlatformOrganization(session, id.data);
  if (organization.kind === 'FORBIDDEN' || organization.kind === 'NOT_FOUND') notFound();
  const report =
    organization.kind === 'OK'
      ? await fetchOrganizationDirectory(session, id.data, cursors.data)
      : null;
  if (report?.kind === 'FORBIDDEN' || report?.kind === 'NOT_FOUND') notFound();

  return (
    <AppShell
      key={actingScope(session)}
      topBar={<TopBar organizationName="مدیریت سامانه" logoutCsrfToken={session.csrfToken} />}
      sidebar={<PortalSidebar session={session} currentHref="/platform" />}
    >
      <PageHeader
        title={organization.kind === 'OK' ? 'اعضای ' + organization.data.name : 'اعضای سازمان'}
        description="این فهرست فقط برای مشاهده است. متقاضیان تا زمان تأیید، عضو فعال سازمان نیستند."
        breadcrumb={
          <Link
            href={platformOrganizationsHref(context, filters)}
            className="w-fit rounded text-sm text-accent-on-surface underline underline-offset-4"
          >
            بازگشت به مدیریت سازمان‌ها
          </Link>
        }
      />
      {report?.kind === 'OK' ? (
        lists.map(({ key, after, title, label }) => {
          const rows = report.data[key];
          const next = report.data[after];
          const href = (cursor?: string): string =>
            organizationDirectoryHref(context, id.data, filters, {
              ...cursors.data,
              [after]: cursor,
            }) +
            '#' +
            key;
          return (
            <Section key={key} headingId={key} title={title}>
              {rows.length === 0 ? (
                <EmptyState
                  title="این صفحه خالی است"
                  description="در این بخش نامی برای نمایش وجود ندارد."
                />
              ) : (
                <ul dir="rtl" className="grid gap-3 lg:grid-cols-2">
                  {rows.map(({ name, roles }, index) => (
                    <li
                      key={index}
                      className="min-w-0 space-y-2 rounded-xl border border-border p-4"
                    >
                      <bdi className="break-words font-bold">{name}</bdi>
                      <p className="break-words text-sm">
                        {label} <bdi>{roles.map(roleLabel).join('، ') || 'ثبت نشده'}</bdi>
                      </p>
                    </li>
                  ))}
                </ul>
              )}
              {cursors.data[after] || next ? (
                <nav aria-label={'صفحه‌های ' + title} className="flex flex-wrap gap-3">
                  {cursors.data[after] ? (
                    <ButtonLink href={href()} tone="secondary">
                      ابتدای فهرست {title}
                    </ButtonLink>
                  ) : null}
                  {next ? <ButtonLink href={href(next)}>صفحهٔ بعد {title}</ButtonLink> : null}
                </nav>
              ) : null}
            </Section>
          );
        })
      ) : (
        <Alert tone="warning">فهرست اعضا در دسترس نیست. دوباره تلاش کنید.</Alert>
      )}
    </AppShell>
  );
}
