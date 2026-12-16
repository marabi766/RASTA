import { redirect } from 'next/navigation';

import { PortalSidebar } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { actingOrganizationId, actingOrganizationLabel, actingScope } from '@/server/session-organization';
import { AppShell, PageHeader, TopBar } from '@/ui';

import { loadSearchCatalog } from './catalog';
import { SearchPanel } from './SearchPanel';

export const dynamic = 'force-dynamic';

export default async function SearchPage(): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/search');

  const { entries, organizationsAvailable, recordCoverage } = await loadSearchCatalog(session);
  const organizationName = actingOrganizationId(session)
    ? entries.find(({ group }) => group === 'organization')?.title ?? 'سازمان فعال'
    : actingOrganizationLabel(session);
  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={organizationName}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/search" />}
    >
      <PageHeader
        title="جست‌وجوی سراسری"
        description="بخش‌ها، سازمان‌ها و رکوردهای عملیاتیِ در دسترس حسابتان را جست‌وجو کنید."
      />
      <SearchPanel
        entries={entries}
        organizationsAvailable={organizationsAvailable}
        recordCoverage={recordCoverage}
      />
    </AppShell>
  );
}
