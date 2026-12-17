import { notFound, redirect } from 'next/navigation';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { shortfallPolicyLabel } from '@/lib/labels';
import { fetchAggregationSettings } from '@/server/aggregation-settings';
import { currentSession } from '@/server/current-session';
import { procurementEnabled } from '@/server/rfq-capability';
import { actingScope, sessionOrganization } from '@/server/session-organization';
import { AppShell, ButtonLink, NoAccessState, PageHeader, Section, TopBar } from '@/ui';
import { Fact, formatCount, ProcurementTime } from '../ProcurementFacts';
import { ProcurementReadError } from '../ProcurementReadError';
import { SettingsForm } from './SettingsForm';

export const dynamic = 'force-dynamic';

export default async function AggregationSettingsPage(): Promise<React.JSX.Element> {
  if (!procurementEnabled()) notFound();
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/procurement/aggregation-settings');
  if (sessionOrganization(session) === undefined)
    return <NoAccessState description="مشاهده تنظیمات تجمیع برای شما در دسترس نیست." />;
  const result = await fetchAggregationSettings(session);
  const scope = actingScope(session);
  return (
    <AppShell
      key={scope}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/procurement/demands" />}
    >
      <div dir="rtl" className="flex flex-col gap-5">
        <PageHeader
          title="تنظیمات تجمیع نیازها"
          description="این تنظیمات برای پنجره‌های جدید همه کالاهای این سازمان است. پنجره‌های باز تنظیمات زمان آغاز خود را نگه می‌دارند."
        />
        {result.kind === 'OK' ? (
          <>
            <Section headingId="effective-setting" title="تنظیمات هنگام بارگذاری صفحه">
              <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <Fact label="نسخه تنظیمات">
                  {result.data.setting.settingVersion === null
                    ? 'پیش‌فرض سامانه'
                    : formatCount(result.data.setting.settingVersion)}
                </Fact>
                {result.data.setting.recordedAt && (
                  <Fact label="زمان ثبت">
                    <ProcurementTime value={result.data.setting.recordedAt} />
                  </Fact>
                )}
                <Fact label="طول پنجره (ساعت)">{formatCount(result.data.setting.windowHours)}</Fact>
                <Fact label="حداقل مقدار">
                  {result.data.setting.minQuantity === 0
                    ? 'بدون آستانه'
                    : formatCount(result.data.setting.minQuantity)}
                </Fact>
                <Fact label="تصمیم هنگام کمبود">
                  {shortfallPolicyLabel(result.data.setting.shortfallPolicy)}
                </Fact>
              </dl>
            </Section>
            {result.data.baseline && (
              <Section headingId="record-setting" title="ثبت نسخه جدید">
                <SettingsForm
                  key={result.data.baseline}
                  baseline={result.data.baseline}
                  csrfToken={session.csrfToken}
                  setting={result.data.setting}
                />
              </Section>
            )}
          </>
        ) : result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED' ? (
          <ProcurementReadError
            description="خواندن تنظیمات تجمیع ممکن نشد."
            correlationId={result.correlationId}
          />
        ) : (
          <NoAccessState description="مشاهده تنظیمات تجمیع برای شما در دسترس نیست." />
        )}
        <div>
          <ButtonLink href="/procurement/demands" tone="quiet">
            نیازهای تدارکات
          </ButtonLink>
        </div>
      </div>
    </AppShell>
  );
}
