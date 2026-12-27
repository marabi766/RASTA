import { groupDigits, toPersianDigits } from '@/lib/format';

type Posted = { grossPoints: number; orderCount: number };
type Reserved = { outstandingPoints: number | null; orderCount: number };

export function points(value: number): string {
  return toPersianDigits(groupDigits(String(value)));
}

export function purchasePointsStatus(purchasePostingAvailable: boolean | undefined): string {
  if (purchasePostingAvailable === false)
    return 'در حال حاضر برای تکمیل سفارش خرید حتی با وجود قاعدهٔ معتبر امتیازی ثبت نمی‌شود.';
  if (purchasePostingAvailable === true)
    return 'پس از تأیید تکمیل سفارش خرید، اگر شرایط قاعدهٔ معتبر برقرار باشد، امکان ثبت امتیاز غیرنقدی وجود دارد.';
  return 'امکان دریافت امتیاز از تکمیل سفارش خرید مشخص نیست.';
}

export function PurchaseTotals({
  label,
  summary,
}: {
  label: string;
  summary: Posted;
}): React.JSX.Element {
  return (
    <dl className="grid gap-3 wrap-anywhere sm:grid-cols-2">
      <div>
        <dt className="text-sm text-content-muted">{label}</dt>
        <dd className="mt-1 text-xl font-bold tabular-nums">{points(summary.grossPoints)}</dd>
      </div>
      <div>
        <dt className="text-sm text-content-muted">تعداد سفارش‌های امتیازدار</dt>
        <dd className="mt-1 text-xl font-bold tabular-nums">{points(summary.orderCount)}</dd>
      </div>
    </dl>
  );
}

function Reservations({ summary }: { summary: Reserved | undefined }): React.JSX.Element {
  return (
    <div className="space-y-2 rounded-md bg-surface-sunken p-3">
      <h4 className="font-medium">در انتظار ثبت</h4>
      {summary ? (
        <dl className="grid gap-3 wrap-anywhere sm:grid-cols-2">
          <div>
            <dt className="text-sm text-content-muted">امتیاز رزروشدهٔ ثبت‌نشده</dt>
            <dd className="mt-1 text-xl font-bold tabular-nums">
              {summary.outstandingPoints === null ? 'نامشخص' : points(summary.outstandingPoints)}
            </dd>
          </div>
          <div>
            <dt className="text-sm text-content-muted">تعداد خریدهای با امتیاز ثبت‌نشده</dt>
            <dd className="mt-1 text-xl font-bold tabular-nums">{points(summary.orderCount)}</dd>
          </div>
        </dl>
      ) : (
        <p>اطلاعات رزرو در دسترس نیست.</p>
      )}
      <p className="text-sm text-content-muted">
        {summary?.outstandingPoints === null &&
          'اطلاعات رزرو برای محاسبهٔ مجموع امتیازها کامل نیست. '}
        رزروها مربوط به همهٔ خریدهای شما، بدون اعمال فیلترها هستند و در موجودی محاسبه نمی‌شوند.
      </p>
    </div>
  );
}

export function PurchasePointsOverview({
  purchasePostingAvailable,
  posted,
  reserved,
  label,
  comparing,
}: {
  purchasePostingAvailable: boolean | undefined;
  posted: Posted | undefined;
  reserved: Reserved | undefined;
  label: string;
  comparing: boolean;
}): React.JSX.Element {
  return (
    <section
      aria-labelledby="purchase-points"
      className="mb-4 space-y-3 rounded-lg border border-border bg-surface-base p-4"
    >
      <h3 id="purchase-points" className="font-semibold">
        وضعیت امتیاز خرید
      </h3>
      <p className="text-sm">{purchasePointsStatus(purchasePostingAvailable)}</p>
      {posted && (
        <div className="grid gap-3 lg:grid-cols-2">
          <div className="space-y-2 rounded-md bg-surface-sunken p-3">
            <h4 className="font-medium">ثبت‌شده (ناخالص)</h4>
            {comparing ? (
              <a className="underline" href="#purchase-periods">
                مشاهدهٔ آمار ثبت‌شده در دو بازه
              </a>
            ) : (
              <PurchaseTotals label={label} summary={posted} />
            )}
            <p className="text-sm text-content-muted">
              آمار ثبت‌شده با فیلترهای فعلی در همهٔ صفحه‌ها محاسبه می‌شود. هر سفارش با چند پاداش هم
              فقط یک بار شمرده می‌شود.
            </p>
          </div>
          <Reservations summary={reserved} />
        </div>
      )}
      <p className="text-sm">
        <strong>در این خلاصه، مقدار کسر امتیاز بابت برگشت در دسترس نیست.</strong> برگشت تسویه
        به‌تنهایی کسر امتیاز را تأیید نمی‌کند.
      </p>
    </section>
  );
}
