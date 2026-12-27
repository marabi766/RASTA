import { ButtonLink, Section } from '@/ui';
import { formatJalaliDateLong, toPersianDigits } from '@/lib/format';
import type { ReadResult, SupplierDetail, SupplierPerformance } from '@/server/suppliers';

const HTTP_SERVER_ERROR_MIN = 500;
const labels = {
  QUALITY: 'کیفیت',
  ON_TIME: 'تحویل به‌موقع',
  CUSTOMER_SATISFACTION: 'رضایت مشتری',
  DISPUTE_ABSENCE: 'نبود اختلاف',
  CANCELLATION_ABSENCE: 'نبود لغو سفارش',
};
const missing = {
  NO_ACTIVE_FORMULA: 'هنوز فرمول امتیازدهی فعال نشده است.',
  INCOMPATIBLE_FORMULA: 'فرمول امتیازدهی نیاز به بررسی دارد.',
  INCOMPATIBLE_EVIDENCE: 'سوابق سفارش‌ها برای محاسبهٔ امتیاز سازگار نیستند.',
  INSUFFICIENT_DATA: 'تعداد سفارش‌های واجد شرایط برای محاسبهٔ امتیاز کافی نیست.',
  INSUFFICIENT_COVERAGE: 'اطلاعات موجود برای ارزیابی شاخص‌های لازم کافی نیست.',
};

function amount(value: string | number) {
  return toPersianDigits(String(value).replace('.', '٫'));
}
function percent(value: number) {
  return amount(String(value / 100)) + '٪';
}

function hasShortfall(
  record: SupplierPerformance | undefined,
): record is Extract<SupplierPerformance, { minSampleCount: number }> {
  return (
    record?.status === 'UNAVAILABLE' &&
    'minSampleCount' in record &&
    (record.reason === 'INSUFFICIENT_DATA' || record.reason === 'INSUFFICIENT_COVERAGE') &&
    Number.isInteger(record.eligibleSampleCount) &&
    Number.isInteger(record.minSampleCount) &&
    Number.isInteger(record.coverageBp) &&
    Number.isInteger(record.minCoverageBp)
  );
}

export function PerformancePanel({
  supplier,
  result,
  retryHref,
}: {
  supplier: SupplierDetail;
  result: ReadResult<SupplierPerformance> | undefined;
  retryHref?: string | undefined;
}): React.ReactElement {
  const record =
    result?.kind === 'OK' &&
    result.data.supplierId === supplier.id &&
    result.data.organizationId === supplier.organizationId
      ? result.data
      : undefined;
  const title = 'عملکرد تأمین‌کننده';
  if (record?.status !== 'MEASURED') {
    const retry =
      result?.kind === 'UNAVAILABLE' && result.status >= HTTP_SERVER_ERROR_MIN && retryHref;
    const message = record
      ? missing[record.reason]
      : retry
        ? 'دریافت امتیاز ممکن نشد. کمی بعد دوباره تلاش کنید.'
        : 'نتیجهٔ اندازه‌گیری‌شدهٔ عملکرد برای نمایش در دسترس نیست.';
    return (
      <Section
        headingId="supplier-performance"
        title={title}
        actions={
          retry ? (
            <ButtonLink href={retry} tone="secondary" referrerPolicy="no-referrer">
              تلاش دوباره برای دریافت عملکرد
            </ButtonLink>
          ) : null
        }
      >
        <p className="text-sm text-content-muted">{message}</p>
        {hasShortfall(record) ? (
          <dl className="mt-3 grid gap-3 rounded-xl bg-surface-sunken p-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-content-muted">سفارش‌های واجد شرایط</dt>
              <dd className="mt-1 tabular-nums">
                {amount(record.eligibleSampleCount)} سفارش · حداقل لازم{' '}
                {amount(record.minSampleCount)} سفارش
              </dd>
            </div>
            <div>
              <dt className="text-content-muted">پوشش شاخص‌ها</dt>
              <dd className="mt-1 tabular-nums">
                <bdi dir="ltr">{percent(record.coverageBp)}</bdi> · حداقل لازم{' '}
                <bdi dir="ltr">{percent(record.minCoverageBp)}</bdi>
              </dd>
            </div>
          </dl>
        ) : null}
      </Section>
    );
  }
  return (
    <Section
      headingId="supplier-performance"
      title={title}
      description="گزارش خصوصی سازمان شما بر پایهٔ سفارش‌های ثبت‌شده در دورهٔ ارزیابی"
    >
      <div className="grid gap-5 md:grid-cols-performance">
        <div className="rounded-xl border border-border bg-surface-sunken p-4">
          <p className="text-sm text-content-muted">امتیاز کل از ۱۰۰</p>
          <strong className="block py-2 text-4xl tabular-nums">
            <bdi dir="ltr">{amount(record.score)}</bdi>
          </strong>
          <p className="text-sm leading-7">{amount(record.eligibleSampleCount)} سفارش واجد شرایط</p>
          <p className="text-sm leading-7">پوشش شاخص‌ها {percent(record.coverageBp)}</p>
          <p className="mt-3 text-sm text-content-muted">
            از {formatJalaliDateLong(record.windowStart)} تا{' '}
            {formatJalaliDateLong(record.windowEnd)}
          </p>
        </div>
        <ul className="min-w-0 space-y-4">
          {record.components.map((part) => (
            <li key={part.component} className="space-y-1">
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                <span className="font-medium">{labels[part.component]}</span>
                {part.componentScoreCentis === null ? (
                  <span className="text-content-muted">بدون داده</span>
                ) : (
                  <bdi dir="ltr" className="font-semibold tabular-nums">
                    {amount((part.componentScoreCentis / 100).toFixed(2))}
                  </bdi>
                )}
              </div>
              {part.componentScoreCentis !== null && part.effectiveWeightBp !== null ? (
                <>
                  <progress
                    className="block h-2 w-full overflow-hidden rounded-full accent-emerald-600"
                    aria-label={labels[part.component]}
                    max={100}
                    value={part.componentScoreCentis / 100}
                  />
                  <p className="text-xs text-content-muted">
                    {amount(part.sampleCount)} نمونه · وزن مؤثر {percent(part.effectiveWeightBp)}
                  </p>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
      <p className="mt-4 text-xs text-content-muted">
        نسخهٔ فرمول {amount(record.formulaVersion)} · محاسبه در{' '}
        {formatJalaliDateLong(record.calculatedAt)}
      </p>
    </Section>
  );
}
