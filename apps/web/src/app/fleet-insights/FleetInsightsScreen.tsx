import { Root as FormLabel } from '@radix-ui/react-label';
import { Activity, CalendarDays, ClipboardCheck, Clock3 } from 'lucide-react';

import { ContextField } from '@/app/ContextField';
import { formatJalaliDateLong, formatMoney, groupDigits, toPersianDigits } from '@/lib/format';
import { maintenanceTypeLabel } from '@/lib/labels';
import { contextHref } from '@/lib/page-context';
import type { ReadResult } from '@/server/assets';
import type { FleetInsights, FleetInsightsRange } from '@/server/fleet-insights';
import {
  Alert,
  Button,
  ButtonLink,
  controlClassName,
  EmptyState,
  ErrorState,
  Identifier,
  JalaliDateInput,
  NoAccessState,
  PageHeader,
  Section,
} from '@/ui';

import styles from './fleet-insights.module.css';

const FLEET_INSIGHTS_HREF = '/fleet-insights';
const MAINTENANCE_HREF = '/maintenance';

type CompletedRow = FleetInsights['maintenance']['completed'][number];

export function FleetInsightsScreen({
  context,
  range,
  result,
}: {
  readonly context: string;
  readonly range: FleetInsightsRange;
  readonly result: ReadResult<FleetInsights> | null;
}): React.JSX.Element {
  const { start, end } = range.calendar;
  return (
    <div className={styles.page}>
      <div className={styles.intro}>
        <Activity className={styles.introIcon} size={24} aria-hidden="true" />
        <PageHeader
          title="تحلیل ناوگان"
          description="نگهداری و تعمیرات تکمیل‌شدهٔ سازمان فعال، بر پایهٔ گزارش‌های دریافت‌شده."
        />
      </div>

      <Section
        headingId="fleet-range"
        title={
          <span className={styles.heading}>
            <CalendarDays size={20} aria-hidden="true" />
            بازهٔ گزارش
          </span>
        }
        description="روز ابتدا و انتها در گزارش لحاظ می‌شوند. تاریخ‌ها به وقت تهران خوانده می‌شوند."
      >
        <form method="get" action={FLEET_INSIGHTS_HREF} className={styles.filter}>
          <ContextField context={context} />
          <div className="grid gap-1.5">
            <FormLabel htmlFor="fleet-start" className="text-sm font-medium text-content">
              از تاریخ
            </FormLabel>
            <JalaliDateInput
              id="fleet-start"
              type="date"
              name="start"
              required
              defaultValue={start}
              className={controlClassName}
            />
          </div>
          <div className="grid gap-1.5">
            <FormLabel htmlFor="fleet-end" className="text-sm font-medium text-content">
              تا تاریخ
            </FormLabel>
            <JalaliDateInput
              id="fleet-end"
              type="date"
              name="end"
              required
              defaultValue={end}
              className={controlClassName}
            />
          </div>
          <div className={styles.actions}>
            <Button type="submit" className="min-h-11">
              نمایش گزارش
            </Button>
            <ButtonLink href={FLEET_INSIGHTS_HREF} tone="quiet" className="min-h-11">
              ۳۰ روز اخیر
            </ButtonLink>
          </div>
        </form>
      </Section>

      {range.kind === 'INVALID' ? (
        <Alert tone="warning" title="بازه را بررسی کنید">
          {range.reason === 'ORDER'
            ? 'تاریخ انتها باید برابر با تاریخ ابتدا یا پس از آن باشد.'
            : 'برای ابتدا و انتهای بازه، تاریخ معتبر وارد کنید.'}
        </Alert>
      ) : null}
      {range.kind === 'OK' && result ? (
        <Report
          result={result}
          retryHref={contextHref(context, FLEET_INSIGHTS_HREF, { start, end })}
          firstDay={formatJalaliDateLong(range.window.from)}
          lastDay={formatJalaliDateLong(Date.parse(range.window.to) - 1)}
        />
      ) : null}
    </div>
  );
}

function Report({
  result,
  retryHref,
  firstDay,
  lastDay,
}: {
  readonly result: ReadResult<FleetInsights>;
  readonly retryHref: string;
  readonly firstDay: string;
  readonly lastDay: string;
}): React.JSX.Element {
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="حساب شما به گزارش ناوگان سازمان فعال دسترسی ندارد." />;
  }
  if (result.kind === 'NOT_FOUND') {
    return <Alert tone="warning">گزارش ناوگان در دسترس نیست.</Alert>;
  }
  if (result.kind === 'MALFORMED' || result.kind === 'UNAVAILABLE') {
    return (
      <div className={styles.page}>
        <ErrorState
          title="گزارش ناوگان بارگیری نشد"
          description="برای دریافت گزارش دوباره تلاش کنید."
          correlationId={result.correlationId}
        />
        <ButtonLink href={retryHref} className={styles.retry} tone="secondary">
          تلاش دوباره
        </ButtonLink>
      </div>
    );
  }

  const { earliestCompletionAt, from, to, maintenance } = result.data;
  const oldestOutside = earliestCompletionAt
    ? Date.parse(earliestCompletionAt) >= Date.parse(to)
    : false;
  const partialBeginning = earliestCompletionAt
    ? Date.parse(earliestCompletionAt) > Date.parse(from)
    : false;
  const rows = maintenance.completed;
  const firstReceived = earliestCompletionAt ? formatJalaliDateLong(earliestCompletionAt) : null;

  return (
    <Section
      headingId="fleet-results"
      title="نگهداری و تعمیرات تکمیل‌شده"
      description={`بازهٔ گزارش از ${firstDay} تا ${lastDay}`}
    >
      {firstReceived ? (
        <Alert tone="info" title="پوشش داده‌های گزارش">
          نخستین رکورد دریافت‌شده مربوط به {firstReceived} است. اعداد از رکوردهای دریافت‌شده به دست
          می‌آیند.
          {partialBeginning && !oldestOutside ? ' بخش آغازین بازه پیش از این تاریخ است.' : null}
        </Alert>
      ) : null}

      {rows.length > 0 ? (
        <CompletedMaintenance rows={rows} />
      ) : (
        <EmptyState
          title={
            !firstReceived
              ? 'هنوز داده‌ای برای تحلیل دریافت نشده است'
              : oldestOutside
                ? 'این بازه پیش از نخستین رکورد دریافت‌شده است'
                : 'در داده‌های دریافت‌شده رکوردی برای این بازه پیدا نشد'
          }
          description="برای دیدن وضعیت درخواست‌ها یا گزارش‌های ثبت‌شده به بخش نگهداری و تعمیرات بروید."
          action={
            <ButtonLink href={MAINTENANCE_HREF} tone="secondary">
              نگهداری و تعمیرات
            </ButtonLink>
          }
        />
      )}
    </Section>
  );
}

function numberText(value: bigint | number | string): string {
  return toPersianDigits(groupDigits(String(value)));
}

function CompletedMaintenance({
  rows,
}: {
  readonly rows: readonly CompletedRow[];
}): React.JSX.Element {
  const totals = rows.reduce(
    (sum, row) => ({
      completed: sum.completed + BigInt(row.count),
      knownDowntime: sum.knownDowntime + BigInt(row.downtime.knownCount),
      minutes: sum.minutes + BigInt(row.downtime.totalMinutes),
    }),
    { completed: 0n, knownDowntime: 0n, minutes: 0n },
  );

  return (
    <>
      <dl className={styles.metrics}>
        <div>
          <dt>
            <ClipboardCheck aria-hidden="true" size={18} /> کار تکمیل‌شده
          </dt>
          <dd>{numberText(totals.completed)}</dd>
        </div>
        <div>
          <dt>
            <Clock3 aria-hidden="true" size={18} /> موارد دارای مدت توقف
          </dt>
          <dd>
            {numberText(totals.knownDowntime)} از {numberText(totals.completed)}
          </dd>
        </div>
        <div>
          <dt>
            <Activity aria-hidden="true" size={18} /> مجموع توقف ثبت‌شده
          </dt>
          <dd>{totals.knownDowntime > 0n ? `${numberText(totals.minutes)} دقیقه` : 'نامشخص'}</dd>
        </div>
      </dl>

      <ul className={styles.breakdown} aria-label="جزئیات به تفکیک نوع کار">
        {rows.map(({ type, count, downtime, cost }) => (
          <li className={styles.row} key={type}>
            <h3>{maintenanceTypeLabel(type)}</h3>
            <dl>
              <div>
                <dt>تعداد کارهای تکمیل‌شده</dt>
                <dd>{numberText(count)}</dd>
              </div>
              <div>
                <dt>مدت توقف ثبت‌شده</dt>
                <dd>
                  {downtime.knownCount > 0
                    ? `${numberText(downtime.totalMinutes)} دقیقه برای ${numberText(downtime.knownCount)} مورد`
                    : 'نامشخص'}
                </dd>
              </div>
              <div>
                <dt>هزینه به تفکیک ارز</dt>
                <dd>
                  {cost.length > 0 ? (
                    <ul>
                      {cost.map(({ currency, amountMinor }) => (
                        <li key={currency}>
                          {currency === 'IRR' ? (
                            formatMoney(amountMinor)
                          ) : (
                            <>
                              {numberText(amountMinor)} واحد خرد <Identifier>{currency}</Identifier>
                            </>
                          )}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    'ثبت نشده'
                  )}
                </dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
}
