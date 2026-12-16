import { Activity, Building2, LifeBuoy, ShieldCheck } from 'lucide-react';
import { notFound, redirect } from 'next/navigation';

import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { toPersianDigits } from '@/lib/format';
import { roleLabel } from '@/lib/organization-fields';
import { currentSession } from '@/server/current-session';
import { fetchCurrentUser } from '@/server/identity';
import { fetchOrganizationDirectory } from '@/server/organizations';
import { globalRealmRoles } from '@/server/realm-roles';
import { actingScope } from '@/server/session-organization';
import { AppShell, ButtonLink, PageHeader, Section, TopBar } from '@/ui';

export const metadata = { title: 'مدیریت سامانه | رستا' };

export default async function PlatformPage() {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/platform');
  if (!globalRealmRoles(session.accessToken).includes('SYSTEM_ADMIN')) notFound();

  const [directory, identity] = await Promise.all([
    fetchOrganizationDirectory(session),
    fetchCurrentUser(session),
  ]);

  return (
    <AppShell
      key={actingScope(session)}
      topBar={<TopBar organizationName={<PortalTenantName session={session} />} logoutCsrfToken={session.csrfToken} />}
      sidebar={<PortalSidebar session={session} currentHref="/platform" />}
    >
      <PageHeader title="مدیریت سامانه" description="سازمان‌ها، حدود دسترسی و رویدادهای ثبت‌شدهٔ رستا." />
      <div className="grid gap-4 lg:grid-cols-3">
        <Section headingId="platform-directory" title="فهرست سازمان‌ها">
          <Building2 className="text-accent-on-surface" aria-hidden />
          <p className="text-sm text-content-muted">
            {directory.kind === 'OK'
              ? toPersianDigits(String(directory.data.length)) + ' سازمان در فهرست قابل مشاهده است.'
              : 'فهرست سازمان‌ها در حال حاضر در دسترس نیست.'}
          </p>
          <ButtonLink href="/platform/organizations" tone="secondary" className="mt-auto self-start">مدیریت سازمان‌ها</ButtonLink>
        </Section>
        <Section headingId="platform-reports" title="گزارش کار">
          <Activity className="text-accent-on-surface" aria-hidden />
          <p className="text-sm text-content-muted">رویدادهای واقعی سامانه را با فیلتر بازه و نتیجه پیگیری کنید.</p>
          <ButtonLink href="/work-report" tone="secondary" className="mt-auto self-start">بازکردن گزارش</ButtonLink>
        </Section>
        <Section headingId="platform-help" title="راهنمای پنل">
          <LifeBuoy className="text-accent-on-surface" aria-hidden />
          <p className="text-sm text-content-muted">مسیر کار با منوها و نحوهٔ فعال شدن دسترسی سازمانی را ببینید.</p>
          <ButtonLink href="/help" tone="secondary" className="mt-auto self-start">بازکردن راهنما</ButtonLink>
        </Section>
      </div>
      <Section headingId="platform-rights" title="دسترسی و نقش‌ها">
        <p className="flex items-center gap-2 text-sm text-content">
          <ShieldCheck size={19} className="text-accent-on-surface" aria-hidden /> نقش سراسری شما «مدیر سامانه» است.
        </p>
        <p className="text-sm text-content-muted">اعضا و دسترسی‌های عملیاتی در چارچوب یک سازمان و طبق نقش هر عضو اداره می‌شوند.</p>
        {identity.kind === 'USER' && identity.user.grantableRoles.length > 0 ? (
          <ul aria-label="نقش‌های قابل واگذاری" className="flex flex-wrap gap-2">
            {identity.user.grantableRoles.map(role => (
              <li key={role} className="rounded-full bg-surface-sunken px-3 py-2 text-sm text-content">{roleLabel(role)}</li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-content-muted">نقش‌های قابل واگذاری از سرویس هویت دریافت نشد.</p>
        )}
      </Section>
    </AppShell>
  );
}

