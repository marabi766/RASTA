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
import { pageHref, pageParams } from '@/server/page-context';
import { rewardsEnabled } from '@/server/rewards';
import { fetchParticipationRules, fetchRewardRules } from '@/server/rewards-rules';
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
const orderTrigger = 'ORDER_COMPLETED';
const rulesPath = '/rewards/rules';
const validityLabels = {
  INACTIVE: 'غیرفعال',
  SCHEDULED: 'زمان‌بندی‌شده',
  EXPIRED: 'منقضی',
  EFFECTIVE: 'معتبر',
};

function ruleValidity(
  rule: { status: 'ACTIVE' | 'INACTIVE'; validFrom: string; validTo: string | null },
  asOf: number,
): keyof typeof validityLabels {
  if (rule.status === 'INACTIVE') return 'INACTIVE';
  if (asOf < Date.parse(rule.validFrom)) return 'SCHEDULED';
  if (rule.validTo !== null && asOf >= Date.parse(rule.validTo)) return 'EXPIRED';
  return 'EFFECTIVE';
}

function digits(value: number): string {
  return toPersianDigits(groupDigits(String(value)));
}

function points(value: number): string {
  return `${digits(value)} امتیاز`;
}

function instant(value: string): React.JSX.Element {
  return (
    <time dir="ltr" dateTime={value} title={formatGregorianUtc(value)}>
      {formatJalaliDateTime(value)}
    </time>
  );
}

function RulesError({
  title,
  correlationId,
  retryHref,
}: {
  title: string;
  correlationId: string;
  retryHref: string;
}): React.JSX.Element {
  return (
    <div className="space-y-3">
      <ErrorState title={title} correlationId={correlationId} />
      <ButtonLink href={retryHref} tone="quiet">
        تلاش دوباره
      </ButtonLink>
    </div>
  );
}

export default async function RewardRulesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  if (!rewardsEnabled()) notFound();
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/rewards/rules');
  const [result, participation] = await Promise.all([
    fetchRewardRules(session),
    fetchParticipationRules(session),
  ]);
  if (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND') notFound();
  if (participation.kind === 'FORBIDDEN' || participation.kind === 'NOT_FOUND') notFound();

  const params = await pageParams(session, searchParams);
  const ordersOnly = params.trigger === orderTrigger;
  const effectiveOnly = ordersOnly && params.validity === 'EFFECTIVE';
  const ordersHref = pageHref(session, rulesPath, { trigger: orderTrigger });
  const effectiveHref = pageHref(session, rulesPath, {
    trigger: orderTrigger,
    validity: 'EFFECTIVE',
  });
  const { title, emptyTitle, retryHref } = effectiveOnly
    ? {
        title: 'قواعد معتبر پاداش تکمیل سفارش',
        emptyTitle: 'در این فهرست اکنون هیچ قاعده‌ای برای تکمیل سفارش معتبر نیست',
        retryHref: effectiveHref,
      }
    : ordersOnly
      ? {
          title: 'قواعد پاداش تکمیل سفارش',
          emptyTitle: 'در این فهرست قاعده‌ای برای تکمیل سفارش وجود ندارد',
          retryHref: ordersHref,
        }
      : {
          title: 'قواعد اعطای امتیاز پاداش',
          emptyTitle: 'قاعده‌ای برای نمایش در بخش پاداش وجود ندارد',
          retryHref: rulesPath,
        };
  const asOf = new Date();
  const rules =
    result.kind === 'OK'
      ? result.data.items
          .filter((rule) => !ordersOnly || rule.triggerEvent === orderTrigger)
          .map((rule) => ({ rule, validity: ruleValidity(rule, asOf.getTime()) }))
          .filter(({ validity }) => !effectiveOnly || validity === 'EFFECTIVE')
      : [];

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
          title="قواعد پاداش و مشارکت"
          description="قواعد سراسری و قواعد سازمان فعال را اینجا می‌بینید. اعتبار قاعده به‌تنهایی دریافت امتیاز را تضمین نمی‌کند."
          actions={
            <ButtonLink href="/rewards" tone="quiet">
              امتیازهای من
            </ButtonLink>
          }
        />
        <Section
          headingId="rules"
          title={title}
          description={
            <>
              وضعیت اعتبار در {instant(asOf.toISOString())} به وقت تهران. سقف هر قاعده برای هر فرد
              بر اساس زمان جهانی (UTC) محاسبه می‌شود.
            </>
          }
          actions={
            (result.kind === 'OK' || ordersOnly) && (
              <div className="flex flex-wrap gap-2">
                {ordersOnly && (
                  <ButtonLink href={effectiveOnly ? ordersHref : effectiveHref} tone="secondary">
                    {effectiveOnly ? 'نمایش همهٔ قواعد تکمیل سفارش' : 'فقط قواعد معتبر در این لحظه'}
                  </ButtonLink>
                )}
                <ButtonLink href={ordersOnly ? rulesPath : ordersHref} tone="secondary">
                  {ordersOnly ? 'نمایش همهٔ قواعد پاداش' : 'فقط تکمیل سفارش'}
                </ButtonLink>
              </div>
            )
          }
        >
          {result.kind !== 'OK' ? (
            <RulesError
              title="دریافت قواعد پاداش ممکن نشد"
              correlationId={result.correlationId}
              retryHref={retryHref}
            />
          ) : rules.length === 0 ? (
            <EmptyState title={emptyTitle} />
          ) : (
            <ul className="divide-y divide-border">
              {rules.map(({ rule, validity }, index) => (
                <li key={index} className="space-y-3 py-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <h3 className="font-bold">{triggers[rule.triggerEvent]}</h3>
                    <span>{rule.platform ? 'سراسری' : 'ویژهٔ این سازمان'}</span>
                    <StatusBadge status={validity} label={validityLabels[validity]} />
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
          )}
        </Section>
        <Section
          headingId="participation-rules"
          title="قواعد محاسبهٔ شاخص مشارکت"
          description="این قواعد سراسری‌اند. شاخص مشارکت بر اساس رویدادهای تأییدشده در یک بازهٔ زمانی متحرک محاسبه می‌شود و برخلاف امتیاز پاداش، قابل خرج کردن نیست. زمان ثبت به وقت تهران است."
        >
          {participation.kind !== 'OK' ? (
            <RulesError
              title="دریافت قواعد مشارکت ممکن نشد"
              correlationId={participation.correlationId}
              retryHref={retryHref}
            />
          ) : participation.data.items.length === 0 ? (
            <EmptyState title="هنوز قاعده‌ای برای محاسبهٔ شاخص مشارکت تعریف نشده است" />
          ) : (
            <ol className="divide-y divide-border">
              {participation.data.items.map((rule, index) => (
                <li key={rule.version} className="space-y-3 py-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <h3 className="font-bold">نسخهٔ {digits(rule.version)}</h3>
                    <StatusBadge
                      status={index === 0 ? 'ACTIVE' : 'INACTIVE'}
                      label={index === 0 ? 'جاری' : 'پیشین'}
                    />
                    <span>بازهٔ {digits(rule.windowDays)} روزه</span>
                    <span className="text-sm text-content-muted">
                      زمان ثبت {instant(rule.createdAt)}
                    </span>
                  </div>
                  <ul className="space-y-2 tabular-nums">
                    {rule.contributions.map(({ triggerEvent, weight, maxPerWindow }) => (
                      <li key={triggerEvent} className="grid gap-1 sm:grid-cols-3">
                        <span className="font-medium">{triggers[triggerEvent]}</span>
                        <span>وزن هر رویداد {digits(weight)}</span>
                        <span>
                          {maxPerWindow === null
                            ? 'بدون سقف تعداد'
                            : `حداکثر ${digits(maxPerWindow)} رویداد در هر بازه`}
                        </span>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ol>
          )}
        </Section>
      </div>
    </AppShell>
  );
}
