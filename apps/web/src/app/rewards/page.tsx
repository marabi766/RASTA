import { notFound, redirect } from 'next/navigation';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { formatJalaliDateTime, groupDigits, toPersianDigits } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { fetchMyRewards, rewardsEnabled } from '@/server/rewards';
import { actingScope } from '@/server/session-organization';
import { AppShell, ButtonLink, EmptyState, ErrorState, PageHeader, Section, TopBar } from '@/ui';

export const dynamic = 'force-dynamic';

const activity = {
  USAGE_RECORDED: 'ثبت کارکرد',
  MAINTENANCE_COMPLETED: 'تکمیل تعمیر و نگهداری',
};

function points(value: number): string {
  return toPersianDigits(groupDigits(String(value)));
}

export default async function RewardsPage(): Promise<React.JSX.Element> {
  if (!rewardsEnabled()) notFound();
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/rewards');
  const result = await fetchMyRewards(session);
  if (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND') notFound();

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/rewards" />}
    >
      <div dir="rtl" className="space-y-6">
        <PageHeader
          title="امتیازهای من"
          description="اینجا امتیازهای خود را در سازمان فعال می‌بینید. این امتیازها موجودی کیف پول نیستند."
        />
        {result.kind === 'OK' ? (
          <>
            {result.data.balance !== null && (
              <dl className="rounded-lg border border-border bg-surface-base p-5">
                <dt className="text-sm text-content-muted">مجموع امتیازهای من</dt>
                <dd className="mt-2 text-3xl font-bold tabular-nums">
                  {points(result.data.balance)}
                </dd>
              </dl>
            )}
            <Section headingId="recent-grants" title="امتیازهای اخیر">
              {result.data.rewards.length === 0 ? (
                <EmptyState title="در این فهرست امتیازی برای نمایش وجود ندارد" />
              ) : (
                <ol className="divide-y divide-border">
                  {result.data.rewards.map(({ points: value, grantedAt, triggerEvent }, index) => (
                    <li
                      key={index}
                      className="flex flex-wrap items-center justify-between gap-3 py-3"
                    >
                      <div>
                        <p className="font-medium">{activity[triggerEvent]}</p>
                        <time className="text-sm text-content-muted" dateTime={grantedAt}>
                          {formatJalaliDateTime(grantedAt)}
                        </time>
                      </div>
                      <strong className="tabular-nums">{points(value)} امتیاز</strong>
                    </li>
                  ))}
                </ol>
              )}
            </Section>
          </>
        ) : (
          <div className="space-y-3">
            <ErrorState title="دریافت امتیازها ممکن نشد" correlationId={result.correlationId} />
            <ButtonLink href="/rewards" tone="quiet">
              تلاش دوباره
            </ButtonLink>
          </div>
        )}
      </div>
    </AppShell>
  );
}
