import { redirect } from 'next/navigation';
import { PortalTenantName } from '@/app/PortalTenantName';
import { PortalSidebar } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { actingScope } from '@/server/session-organization';
import { AppShell, TopBar } from '@/ui';
import { MyForms } from './MyForms';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'فرم‌های من | رستا' };
export default async function MyFormsPage(): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/my-forms');
  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/my-forms" />}
    >
      <MyForms />
    </AppShell>
  );
}
