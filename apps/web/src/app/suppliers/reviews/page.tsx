import { redirect } from 'next/navigation';
import type { ReactElement, ReactNode } from 'react';

import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { currentSession } from '@/server/current-session';
import { pageContext, pageParamsWithContext } from '@/server/page-context';
import { actingScope } from '@/server/session-organization';
import { fetchSupplierReviewQueue } from '@/server/supplier-review-queue';
import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';

import { supplierRecordScope } from '../supplier-record-link';
import { REVIEW_PATH, reviewQuery } from './review-navigation';
import { SupplierReviewsScreen } from './SupplierReviewsScreen';

export const dynamic = 'force-dynamic';

export default async function SupplierReviewsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement<{ children: ReactNode }>> {
  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${REVIEW_PATH}`);

  const { kind, params } = await pageParamsWithContext(session, searchParams);
  const query = kind === 'rejected' ? undefined : reviewQuery.safeParse(params).data;
  const result =
    supplierRecordScope(session)?.kind !== 'PLATFORM'
      ? ({ kind: 'FORBIDDEN' } as const)
      : query
        ? await fetchSupplierReviewQueue({
            state: query.state,
            capability: query.capability,
            cursor: query.cursor,
            limit: query.limit ? Number(query.limit) : undefined,
          })
        : ({ kind: 'INVALID_QUERY' } as const);

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref={REVIEW_PATH} />}
    >
      <PageHeader
        title="صف بررسی صلاحیت‌ها"
        description="برای دیدن مدارک و ثبت تصمیم، درخواست را در پرونده‌ی تأمین‌کننده باز کنید."
      />
      <div className="mt-2">
        <ButtonLink href="/suppliers" tone="quiet" referrerPolicy="no-referrer">
          بازگشت به فهرست تأمین‌کنندگان
        </ButtonLink>
      </div>
      <SupplierReviewsScreen context={pageContext(session)} query={query} result={result} />
    </AppShell>
  );
}
