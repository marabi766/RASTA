import { notFound, redirect } from 'next/navigation';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import {
  formatGregorianUtc,
  formatJalaliDateTime,
  groupDigits,
  toPersianDigits,
} from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { rewardsEnabled } from '@/server/rewards';
import { fetchRewardRules } from '@/server/rewards-rules';
import { actingScope } from '@/server/session-organization';
import {
  AppShell,
  ButtonLink,
  EmptyState,
  ErrorState,
  PageHeader,
  Section,
  StatusBadge,
  TopBar,
} from '@/ui';

export const dynamic = 'force-dynamic';

const triggers = {
  USAGE_RECORDED: 'ثبت کارکرد',
  MAINTENANCE_COMPLETED: 'تکمیل تعمیر و نگهداری',
  ORDER_COMPLETED: 'تکمیل سفارش',
};
const periods = { DAY: 'روزانه', WEEK: 'هفتگی', MONTH: 'ماهانه' };

function points(value: number): string {
  return `${toPersianDigits(groupDigits(String(value)))} امتیاز`;
}

function instant(value: string): React.JSX.Element {
  return (
    <time dir="ltr" dateTime={value} title={formatGregorianUtc(value)}>
      {formatJalaliDateTime(value)}
    </time>
  );
}

export default async function RewardRulesPage(): Promise<React.JSX.Element> {
  if (!rewardsEnabled()) notFound();
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/rewards/rules');
  const result = await fetchRewardRules(session);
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
          title="قواعد پاداش"
          description="قواعد سراسری و قواعد سازمان فعال را اینجا می‌بینید. دریافت امتیاز به احراز شرایط هر قاعده بستگی دارد."
          actions={
            <ButtonLink href="/rewards" tone="quiet">
              امتیازهای من
            </ButtonLink>
          }
        />
        {result.kind !== 'OK' ? (
          <div className="space-y-3">
            <ErrorState title="دریافت قواعد پاداش ممکن نشد" correlationId={result.correlationId} />
            <ButtonLink href="/rewards/rules" tone="quiet">
              تلاش دوباره
            </ButtonLink>
          </div>
        ) : result.data.items.length === 0 ? (
          <EmptyState title="قاعده‌ای برای نمایش در این سازمان وجود ندارد" />
        ) : (
          <Section
            headingId="rules"
            title="رویدادها و امتیازها"
            description="زمان اعتبار به وقت تهران است. سقف هر قاعده برای هر فرد بر اساس زمان جهانی (UTC) محاسبه می‌شود."
          >
            <ul className="divide-y divide-border">
              {result.data.items.map((rule, index) => (
                <li key={index} className="space-y-3 py-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <h3 className="font-bold">{triggers[rule.triggerEvent]}</h3>
                    <span>{rule.platform ? 'سراسری' : 'ویژهٔ این سازمان'}</span>
                    <StatusBadge
                      status={rule.status}
                      label={rule.status === 'ACTIVE' ? 'فعال' : 'غیرفعال'}
                    />
                  </div>
                  <dl className="grid gap-3 tabular-nums sm:grid-cols-2 lg:grid-cols-4">
                    <div>
                      <dt className="text-sm text-content-muted">پاداش هر رویداد</dt>
                      <dd>{points(rule.points)}</dd>
                    </div>
                    <div>
                      <dt className="text-sm text-content-muted">سقف هر فرد</dt>
                      <dd>
                        {rule.periodCap !== null && rule.periodType !== null
                          ? `${periods[rule.periodType]} ${points(rule.periodCap)}`
                          : 'بدون سقف دوره‌ای'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-sm text-content-muted">آغاز اعتبار</dt>
                      <dd>{instant(rule.validFrom)}</dd>
                    </div>
                    <div>
                      <dt className="text-sm text-content-muted">پایان اعتبار</dt>
                      <dd>{rule.validTo ? instant(rule.validTo) : 'بدون تاریخ پایان'}</dd>
                    </div>
                  </dl>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </div>
    </AppShell>
  );
}
