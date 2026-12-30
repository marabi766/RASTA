import { Label } from '@radix-ui/react-label';
import { notFound, redirect } from 'next/navigation';
import { ContextField } from '@/app/ContextField';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { groupDigits, toPersianDigits } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { pageContext, pageHref, pageParams } from '@/server/page-context';
import { rewardsEnabled } from '@/server/rewards';
import {
  canReadRewardRules,
  fetchParticipationRules,
  fetchRecognitionRules,
  fetchRewardRules,
  rewardRuleTime,
  newOrderRuleEdit,
  newRewardRuleSubmission,
  newParticipationSubmission,
  newRecognitionSubmission,
  rewardRuleFormScope,
} from '@/server/rewards-rules';
import { actingScope } from '@/server/session-organization';
import { submissionBinding } from '@/server/submission';
import { OrderRuleEditForm } from './OrderRuleEditForm';
import { ParticipationRuleForm } from './ParticipationRuleForm';
import { RecognitionRuleForm } from './RecognitionRuleForm';
import { RewardRuleForm } from './RewardRuleForm';
import { instant } from './ruleInstant';
import {
  Alert,
  AppShell,
  Button,
  ButtonLink,
  controlClassName,
  EmptyState,
  ErrorState,
  JalaliDateInput,
  PageHeader,
  Section,
  StatusBadge,
  TopBar,
} from '@/ui';
import { purchasePointsStatus } from '../PurchasePointsOverview';

export const dynamic = 'force-dynamic';

const triggers = {
  USAGE_RECORDED: 'ثبت کارکرد',
  MAINTENANCE_COMPLETED: 'تکمیل تعمیر و نگهداری',
  ORDER_COMPLETED: 'تکمیل سفارش',
};
const periods = { DAY: 'روزانه', WEEK: 'هفتگی', MONTH: 'ماهانه' };
const orderTrigger = 'ORDER_COMPLETED';
const rulesPath = '/rewards/rules';
const noCoverage = 'در زمان انتخابی هیچ قاعده‌ای برای تکمیل سفارش معتبر نیست';
const validityLabels = {
  INACTIVE: 'غیرفعال',
  SCHEDULED: 'زمان‌بندی‌شده',
  EXPIRED: 'منقضی',
  EFFECTIVE: 'معتبر',
};
const comparisonLabels = {
  ENTERING: 'فقط در زمان دوم معتبر است',
  LEAVING: 'فقط در زمان اول معتبر است',
  REMAINING: 'در هر دو زمان معتبر است',
  NEITHER: 'در هیچ‌یک از دو زمان معتبر نیست',
};

type RuleWindow = {
  status: 'ACTIVE' | 'INACTIVE';
  validFrom: string;
  validTo: string | null;
  platform: boolean;
};

function ruleValidity(rule: RuleWindow, asOf: number): keyof typeof validityLabels {
  if (rule.status === 'INACTIVE') return 'INACTIVE';
  if (asOf < Date.parse(rule.validFrom)) return 'SCHEDULED';
  if (rule.validTo !== null && asOf >= Date.parse(rule.validTo)) return 'EXPIRED';
  return 'EFFECTIVE';
}

function compareValidity(first: boolean, second: boolean): keyof typeof comparisonLabels {
  if (first) return second ? 'REMAINING' : 'LEAVING';
  return second ? 'ENTERING' : 'NEITHER';
}

function digits(value: number): string {
  return toPersianDigits(groupDigits(String(value)));
}

function points(value: number): string {
  return `${digits(value)} امتیاز`;
}

function PurchasePointsNotice({
  grantsAvailable,
  purchasePostingAvailable,
  purchaseTriggerAvailable,
}: {
  grantsAvailable: boolean | undefined;
  purchasePostingAvailable: boolean | undefined;
  purchaseTriggerAvailable: boolean | undefined;
}): React.JSX.Element {
  return (
    <Alert title={purchasePointsStatus(purchasePostingAvailable)}>
      <p>
        {grantsAvailable === undefined
          ? 'وضعیت اعطای پاداش به روش قدیمی مشخص نیست.'
          : grantsAvailable
            ? 'اعطای پاداش به روش قدیمی فعال است.'
            : 'اعطای پاداش به روش قدیمی غیرفعال است.'}
      </p>
      <p>
        {purchaseTriggerAvailable === undefined
          ? 'پشتیبانی از رویداد تکمیل سفارش در قواعد پاداش مشخص نیست.'
          : purchaseTriggerAvailable
            ? 'قواعد پاداش از رویداد تکمیل سفارش پشتیبانی می‌کنند.'
            : 'قواعد پاداش از رویداد تکمیل سفارش پشتیبانی نمی‌کنند.'}
      </p>
    </Alert>
  );
}

type PreviewTime = ReturnType<typeof rewardRuleTime> | undefined;

function PreviewField({
  name,
  label,
  time,
}: {
  name: 'asOf' | 'compareAt';
  label: string;
  time: PreviewTime;
}): React.JSX.Element {
  const errorId = `${name}-error`;
  return (
    <div className="space-y-1">
      <Label htmlFor={name}>{label}</Label>
      <JalaliDateInput
        id={name}
        name={name}
        type="datetime-local"
        step={1}
        required={name === 'asOf'}
        dir="ltr"
        defaultValue={time?.local}
        aria-invalid={time === null}
        aria-describedby={time === null ? errorId : undefined}
        className={controlClassName}
      />
      {time === null && (
        <p id={errorId} role="alert" className="text-sm text-danger">
          تاریخ و ساعت معتبر وارد کنید.
        </p>
      )}
    </div>
  );
}

function OrderPreviewForm({
  context,
  preview,
  compareAt,
  resetHref,
}: {
  context: string;
  preview: PreviewTime;
  compareAt: PreviewTime;
  resetHref: string;
}): React.JSX.Element {
  return (
    <form method="get" action={rulesPath} className="mb-4 space-y-3">
      <ContextField context={context} />
      <input type="hidden" name="trigger" value={orderTrigger} />
      <input type="hidden" name="validity" value="EFFECTIVE" />
      <div className="grid max-w-3xl gap-4 sm:grid-cols-2">
        <PreviewField name="asOf" label="زمان اول تکمیل سفارش به وقت تهران" time={preview} />
        <PreviewField
          name="compareAt"
          label="زمان دوم برای مقایسه به وقت تهران (اختیاری)"
          time={compareAt}
        />
      </div>
      <p className="text-sm text-content-muted">
        پیش‌نمایش بر اساس وضعیت فعلی قواعد است. لحظهٔ آغاز در بازه حساب می‌شود و لحظهٔ پایان خارج از
        بازه است. شرایط سفارش و سقف امتیاز هر فرد بررسی نمی‌شود. مقایسه فقط دو زمان انتخابی را بررسی
        می‌کند و امتیازی ثبت نمی‌کند.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit">پیش‌نمایش قواعد معتبر</Button>
        {preview !== undefined && (
          <ButtonLink href={resetHref} tone="quiet">
            بازگشت به زمان فعلی
          </ButtonLink>
        )}
      </div>
    </form>
  );
}

function NextOrderChange({
  rules,
}: {
  rules: { rule: RuleWindow; validity: keyof typeof validityLabels }[];
}): React.JSX.Element {
  let next = Infinity;
  for (const { rule, validity } of rules) {
    if (validity === 'SCHEDULED') next = Math.min(next, Date.parse(rule.validFrom));
    if (validity === 'EFFECTIVE' && rule.validTo !== null)
      next = Math.min(next, Date.parse(rule.validTo));
  }
  if (next === Infinity) {
    return (
      <p className="text-sm text-content-muted">
        طبق این فهرست، تغییر دیگری در اعتبار قواعد تکمیل سفارش پیش‌بینی نمی‌شود.
      </p>
    );
  }

  // Evaluate the whole set at the boundary so adjacent windows never create a transient gap.
  let starts = 0;
  let ends = 0;
  let platform = 0;
  let organization = 0;
  for (const { rule, validity } of rules) {
    if (ruleValidity(rule, next) === 'EFFECTIVE') {
      if (validity === 'SCHEDULED') starts++;
      if (rule.platform) platform++;
      else organization++;
    } else if (validity === 'EFFECTIVE') {
      ends++;
    }
  }
  const changes = [
    starts && `اعتبار ${digits(starts)} قاعده آغاز می‌شود`,
    ends && `اعتبار ${digits(ends)} قاعده پایان می‌یابد`,
  ].filter(Boolean);
  return (
    <p className="text-sm text-content-muted">
      تغییر بعدی در {instant(new Date(next).toISOString(), true)} به وقت تهران.{' '}
      {changes.join(' و ')}.{' '}
      {platform + organization === 0
        ? 'در آن لحظه هیچ‌یک از قواعد قابل مشاهدهٔ تکمیل سفارش معتبر نیست.'
        : `در آن لحظه ${digits(platform)} قاعدهٔ سراسری و ${digits(organization)} قاعدهٔ ویژهٔ این سازمان معتبر است.`}
    </p>
  );
}

function Thresholds({
  title,
  items,
}: {
  title: string;
  items: { rank?: number; name: string; threshold: number }[];
}): React.JSX.Element | null {
  if (!items.length) return null;
  return (
    <div className="min-w-0">
      <h4 className="font-bold">{title}</h4>
      <dl className="divide-y divide-border">
        {items.map(({ rank, name, threshold }, index) => (
          <div key={index} className="flex flex-wrap justify-between gap-2 py-2">
            <dt className="min-w-0 break-words">
              {rank !== undefined && `سطح ${digits(rank)}، `}
              <bdi>{name}</bdi>
            </dt>
            <dd className="tabular-nums">حد نصاب {digits(threshold)}</dd>
          </div>
        ))}
      </dl>
    </div>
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
  if (!canReadRewardRules(session)) notFound();

  // Validate personal receipt ownership before requesting any rule configuration.
  const params = await pageParams(session, searchParams);
  const [result, participation, recognition] = await Promise.all([
    fetchRewardRules(session),
    fetchParticipationRules(session),
    fetchRecognitionRules(session),
  ]);
  if (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND') notFound();
  if (participation.kind === 'FORBIDDEN' || participation.kind === 'NOT_FOUND') notFound();
  if (recognition.kind === 'FORBIDDEN' || recognition.kind === 'NOT_FOUND') notFound();

  const creation = newRewardRuleSubmission(session, result);
  const recognitionSubmission = newRecognitionSubmission(session, result, recognition);
  const participationSubmission = newParticipationSubmission(session, result, participation);
  const currentParticipation =
    participation.kind === 'OK' ? participation.data.items[0] : undefined;
  // Keep the same administrator's draft mounted through a failed refresh, without a write stamp.
  const participationUnavailable =
    creation !== null &&
    (result.kind !== 'OK' || (result.data.grantsAvailable === true && participation.kind !== 'OK'));
  const ordersOnly = params.trigger === orderTrigger;
  const effectiveOnly = ordersOnly && params.validity === 'EFFECTIVE';
  // An empty optional control is submitted by the GET form even for a single instant.
  const compareAt =
    ordersOnly && params.compareAt !== undefined && params.compareAt !== ''
      ? rewardRuleTime(params.compareAt)
      : undefined;
  const preview =
    ordersOnly && (params.asOf !== undefined || compareAt !== undefined)
      ? rewardRuleTime(params.asOf ?? '')
      : undefined;
  const validSelection = preview !== null && compareAt !== null;
  const times = validSelection ? { asOf: preview?.local, compareAt: compareAt?.local } : {};
  const ordersHref = pageHref(session, rulesPath, { trigger: orderTrigger, ...times });
  const allOrdersHref = pageHref(session, rulesPath, { trigger: orderTrigger });
  const effectiveHref = pageHref(session, rulesPath, {
    trigger: orderTrigger,
    validity: 'EFFECTIVE',
    ...times,
  });
  const { title, emptyTitle, retryHref } = effectiveOnly
    ? {
        title: 'قواعد معتبر پاداش تکمیل سفارش',
        emptyTitle: preview
          ? noCoverage
          : 'در این فهرست اکنون هیچ قاعده‌ای برای تکمیل سفارش معتبر نیست',
        retryHref: effectiveHref,
      }
    : ordersOnly
      ? {
          title: 'قواعد پاداش تکمیل سفارش',
          emptyTitle: preview ? noCoverage : 'در این فهرست قاعده‌ای برای تکمیل سفارش وجود ندارد',
          retryHref: ordersHref,
        }
      : {
          title: 'قواعد اعطای امتیاز پاداش',
          emptyTitle: 'قاعده‌ای برای نمایش در بخش پاداش وجود ندارد',
          retryHref: rulesPath,
        };
  const asOf = preview?.utc ?? new Date().toISOString();
  const timestamp = Date.parse(asOf);
  const second = compareAt && preview ? Date.parse(compareAt.utc) : undefined;
  const rules =
    result.kind === 'OK' && validSelection
      ? result.data.items
          .filter((rule) => !ordersOnly || rule.triggerEvent === orderTrigger)
          .map((rule) => {
            const validity = ruleValidity(rule, timestamp);
            const change =
              second === undefined
                ? undefined
                : compareValidity(
                    validity === 'EFFECTIVE',
                    ruleValidity(rule, second) === 'EFFECTIVE',
                  );
            return { rule, validity, change };
          })
      : [];
  const effective = rules.filter(
    ({ validity, change }) => validity === 'EFFECTIVE' || change === 'ENTERING',
  );
  const visible = effectiveOnly ? effective : rules;
  const counts = { ENTERING: 0, LEAVING: 0, REMAINING: 0 };
  for (const { change } of effective) {
    if (change && change !== 'NEITHER') counts[change]++;
  }
  const platformCount = effective.filter(({ rule }) => rule.platform).length;
  const organizationCount = effective.length - platformCount;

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
              {preview && compareAt ? (
                <>
                  زمان اول {instant(preview.utc, true)} و زمان دوم {instant(compareAt.utc, true)} به
                  وقت تهران.{' '}
                </>
              ) : (
                validSelection && (
                  <>
                    {preview ? 'پیش‌نمایش اعتبار' : 'وضعیت اعتبار'} در {instant(asOf, !!preview)} به
                    وقت تهران.{' '}
                  </>
                )
              )}
              سقف هر قاعده برای هر فرد بر اساس زمان جهانی (UTC) محاسبه می‌شود.
            </>
          }
          actions={
            (result.kind === 'OK' || ordersOnly) && (
              <div className="flex flex-wrap gap-2">
                {ordersOnly && validSelection && (
                  <ButtonLink href={effectiveOnly ? ordersHref : effectiveHref} tone="secondary">
                    {effectiveOnly
                      ? 'نمایش همهٔ قواعد تکمیل سفارش'
                      : compareAt
                        ? 'فقط قواعد معتبر در یکی از دو زمان یا هر دو'
                        : preview
                          ? 'فقط قواعد معتبر در زمان انتخابی'
                          : 'فقط قواعد معتبر در این لحظه'}
                  </ButtonLink>
                )}
                <ButtonLink href={ordersOnly ? rulesPath : ordersHref} tone="secondary">
                  {ordersOnly ? 'نمایش همهٔ قواعد پاداش' : 'فقط تکمیل سفارش'}
                </ButtonLink>
              </div>
            )
          }
        >
          {result.kind === 'OK' && (
            <PurchasePointsNotice
              grantsAvailable={result.data.grantsAvailable}
              purchasePostingAvailable={result.data.purchasePostingAvailable}
              purchaseTriggerAvailable={result.data.purchaseTriggerAvailable}
            />
          )}
          {result.kind === 'OK' && result.data.orderRuleCreationAvailable === false && (
            <p className="text-sm text-content-muted">
              ثبت قاعده برای تکمیل سفارش حتی به‌صورت غیرفعال در دسترس نیست.
            </p>
          )}
          {result.kind === 'OK' && creation === null && (
            <p className="text-sm text-content-muted">
              با نقش فعلی فقط می‌توانید قواعد را مشاهده کنید.
            </p>
          )}
          {ordersOnly && (
            <OrderPreviewForm
              context={pageContext(session)}
              preview={preview}
              compareAt={compareAt}
              resetHref={allOrdersHref}
            />
          )}
          {second !== undefined && visible.length > 0 && (
            <p className="font-medium">
              از زمان اول به زمان دوم، {digits(counts.ENTERING)} قاعده وارد فهرست قواعد معتبر شده،{' '}
              {digits(counts.LEAVING)} قاعده از آن خارج شده و {digits(counts.REMAINING)} قاعده در هر
              دو زمان معتبر است.
            </p>
          )}
          {preview && !compareAt && visible.length > 0 && (
            <p className="font-medium">
              {effective.length === 0
                ? noCoverage
                : `قواعد معتبر در زمان انتخابی شامل ${digits(platformCount)} قاعدهٔ سراسری و ${digits(organizationCount)} قاعدهٔ ویژهٔ این سازمان است.`}
              {platformCount > 0 &&
                organizationCount > 0 &&
                ' قواعد سراسری و سازمانی هم‌پوشانی دارند.'}
            </p>
          )}
          {ordersOnly && validSelection && !compareAt && result.kind === 'OK' && (
            <NextOrderChange rules={rules} />
          )}
          {result.kind !== 'OK' ? (
            <RulesError
              title="دریافت قواعد پاداش ممکن نشد"
              correlationId={result.correlationId}
              retryHref={retryHref}
            />
          ) : !validSelection ? null : visible.length === 0 ? (
            <EmptyState
              title={
                compareAt
                  ? 'در هیچ‌یک از دو زمان قاعدهٔ معتبری برای تکمیل سفارش وجود ندارد'
                  : emptyTitle
              }
            />
          ) : (
            <ul className="divide-y divide-border">
              {visible.map(({ rule, validity, change }, index) => (
                <li key={rule.draft?.binding ?? index} className="space-y-3 py-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <h3 className="font-bold">{triggers[rule.triggerEvent]}</h3>
                    <span>{rule.platform ? 'سراسری' : 'ویژهٔ این سازمان'}</span>
                    {change ? (
                      <StatusBadge status={change} label={comparisonLabels[change]} />
                    ) : (
                      <StatusBadge status={validity} label={validityLabels[validity]} />
                    )}
                  </div>
                  <dl className="grid gap-3 tabular-nums sm:grid-cols-2 lg:grid-cols-4">
                    <div>
                      <dt className="text-sm text-content-muted">امتیاز تعیین‌شده در قاعده</dt>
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
                      <dd>{instant(rule.validFrom, !!preview)}</dd>
                    </div>
                    <div>
                      <dt className="text-sm text-content-muted">پایان اعتبار</dt>
                      <dd>
                        {rule.validTo
                          ? instant(rule.validTo, !!preview || !!rule.draft)
                          : 'بدون تاریخ پایان'}
                      </dd>
                    </div>
                  </dl>
                  {rule.draft && !preview && (
                    <OrderRuleEditForm
                      csrf={session.csrfToken}
                      draft={newOrderRuleEdit(session, rule.draft)}
                      ended={rule.validTo !== null && Date.parse(rule.validTo) <= timestamp}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>
        {creation?.kind === 'AVAILABLE' && (
          <Section
            headingId="create-order-rule"
            title="ثبت قاعدهٔ غیرفعال برای تکمیل سفارش"
            description="این قاعده فقط برای سازمان فعال ثبت می‌شود. ثبت آن امتیاز یا اعتبار مالی ایجاد نمی‌کند."
          >
            <RewardRuleForm
              key={submissionBinding(session).session}
              ordersHref={allOrdersHref}
              csrf={session.csrfToken}
              submission={creation.submission}
            />
          </Section>
        )}
        {creation?.kind === 'UNAVAILABLE' && (
          <div className="flex flex-wrap items-center gap-3">
            <p role="status" className="text-sm text-content-muted">
              امکان ثبت قاعده تأیید نشد.
            </p>
            <ButtonLink href={retryHref} tone="quiet">
              بررسی دوبارهٔ امکان ثبت قاعدهٔ تکمیل سفارش
            </ButtonLink>
          </div>
        )}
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
          {(participationSubmission || participationUnavailable) && (
            <ParticipationRuleForm
              key={rewardRuleFormScope(session)}
              binding={submissionBinding(session).session}
              csrf={session.csrfToken}
              submission={participationSubmission}
              current={
                currentParticipation && {
                  version: currentParticipation.version,
                  windowDays: currentParticipation.windowDays,
                  contributions: currentParticipation.contributions,
                }
              }
            />
          )}
        </Section>
        <Section
          headingId="recognition-rules"
          title="قواعد سطح و نشان‌ها"
          description="این قواعد سراسری‌اند. هر نسخه مبنای ارزیابی و حد نصاب سطح‌ها و نشان‌ها را مشخص می‌کند. زمان ثبت به وقت تهران است."
        >
          {recognition.kind !== 'OK' ? (
            <RulesError
              title="دریافت قواعد سطح و نشان‌ها ممکن نشد"
              correlationId={recognition.correlationId}
              retryHref={retryHref}
            />
          ) : recognition.data.items.length === 0 ? (
            <EmptyState title="برای سطح و نشان‌ها قاعده‌ای تعریف نشده است" />
          ) : (
            <ol className="divide-y divide-border">
              {recognition.data.items.map((rule, index) => (
                <li key={rule.version} className="space-y-3 py-4">
                  <div className="flex flex-wrap items-center gap-3">
                    <h3 className="font-bold">نسخهٔ {digits(rule.version)}</h3>
                    <StatusBadge
                      status={index === 0 ? 'ACTIVE' : 'INACTIVE'}
                      label={index === 0 ? 'جاری' : 'پیشین'}
                    />
                    <span>
                      مبنای ارزیابی،{' '}
                      {rule.basis === 'PARTICIPATION_SCORE'
                        ? 'شاخص مشارکت'
                        : 'مجموع امتیازهای پاداش'}
                    </span>
                    <span className="text-sm text-content-muted">
                      زمان ثبت {instant(rule.createdAt)}
                    </span>
                  </div>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Thresholds title="سطح‌ها" items={rule.levels} />
                    <Thresholds title="نشان‌ها" items={rule.badges} />
                  </div>
                </li>
              ))}
            </ol>
          )}
          {recognitionSubmission && (
            <RecognitionRuleForm
              key={rewardRuleFormScope(session)}
              csrf={session.csrfToken}
              submission={recognitionSubmission}
            />
          )}
        </Section>
      </div>
    </AppShell>
  );
}
