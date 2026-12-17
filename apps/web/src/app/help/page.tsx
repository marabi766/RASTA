import { redirect } from 'next/navigation';
import { PortalTenantName } from '@/app/PortalTenantName';

import { PortalSidebar, visiblePortalNavigation } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import {
  actingScope,
  sessionAuthority,
} from '@/server/session-organization';
import { AppShell, TopBar } from '@/ui';

import { HelpScreen, type HelpScope } from './HelpScreen';

export const dynamic = 'force-dynamic';

export default async function HelpPage(): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/help');

  const authority = sessionAuthority(session);
  const scope: HelpScope = authority?.organizationId
    ? 'organization'
    : authority?.roles.includes('SYSTEM_ADMIN')
      ? 'platform'
      : 'personal';

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/help" />}
    >
      <HelpScreen scope={scope} navigation={visiblePortalNavigation(session)} />
    </AppShell>
  );
}
