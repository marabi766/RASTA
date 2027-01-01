import type { ReactElement, ReactNode } from 'react';
import type { BackupTarget } from './province-backup';
import type { BoundDrill, RollbackDifference, StandaloneRollback } from './province-drill';

const differenceLabels: Record<RollbackDifference, string> = {
  scenario: 'سناریوی بازگشت',
  revision: 'نسخهٔ کد',
  previousPin: 'شناسهٔ ساخت قبلی',
  candidatePin: 'شناسهٔ ساخت پیشنهادی',
  source: 'نمایهٔ مبدأ',
  target: 'نمایهٔ مقصد',
};
const fa = new Intl.NumberFormat('fa-IR');

type Props = {
  rollback: StandaloneRollback;
  drill: BoundDrill | null;
  services: readonly BackupTarget[];
  blocked: boolean;
  sourceVerified: boolean;
  buildFiles: ReactNode;
  restoreFiles: ReactNode;
  children: ReactNode;
};

export function ProvinceDrillComparison({
  rollback,
  drill,
  services,
  blocked,
  sourceVerified,
  buildFiles,
  restoreFiles,
  children,
}: Props): ReactElement {
  const comparison = drill?.compareRollback(rollback);
  const labels = new Map(services.map(({ service, label }) => [service, label]));
  const names = (ids: string[]): string => ids.map((id) => labels.get(id) ?? id).join('، ');
  const incomplete = drill?.kind === 'incomplete';
  const matches =
    comparison &&
    !blocked &&
    !incomplete &&
    !comparison.differences.length &&
    !comparison.missing.length &&
    !comparison.extra.length;
  const status = (
    <div
      dir="rtl"
      role="status"
      aria-label="تطبیق دو گزارش تمرین"
      aria-atomic="true"
      className="space-y-1 break-words rounded-md border border-border p-3"
    >
      <p className="font-semibold">تطبیق گزارش مستقل با تمرین محلی</p>
      {!comparison ? (
        <p>
          در بخش «بررسی پوشش پشتیبان»، فهرست پشتیبان و گزارش نهایی نسخهٔ ۵ مربوط به همان فهرست را
          انتخاب کنید.
        </p>
      ) : (
        <>
          {comparison.differences.length > 0 && (
            <p>
              دو گزارش در {comparison.differences.map((key) => differenceLabels[key]).join('، ')}{' '}
              تفاوت دارند. گزارش‌های مربوط به همان سناریو، نمایه‌ها و دو ساخت را از سوابق همان نسخهٔ
              کد انتخاب کنید.
            </p>
          )}
          {comparison.missing.length > 0 && (
            <p>
              در پیشنهاد راه‌اندازی دوبارهٔ تمرین محلی، بازیابی{' '}
              <bdi>{names(comparison.missing)}</bdi> ثبت نشده است.
            </p>
          )}
          {comparison.extra.length > 0 && (
            <p>
              گزارش مستقل بازیابی <bdi>{names(comparison.extra)}</bdi> را پوشش نمی‌دهد.
            </p>
          )}
          {(incomplete || comparison.missing.length > 0 || comparison.extra.length > 0) && (
            <p>
              پوشش سرویس‌ها را در «بررسی پوشش پشتیبان» بازبینی کنید و گزارش کامل همان مجموعهٔ
              سرویس‌ها را انتخاب کنید.
            </p>
          )}
          {blocked && <p>ابتدا بررسی شناسه‌ها و فایل‌های انتخابی را در هر دو بخش تکمیل کنید.</p>}
          {matches && (
            <p>
              نسخهٔ کد، شناسه‌های هر دو ساخت، نمایه‌ها، سناریو و نیازهای بازیابی هر{' '}
              {fa.format(rollback.requiredRestores.length)} سرویس در دو گزارش یکسان است.
            </p>
          )}
        </>
      )}
      <p className="text-content-muted">
        این تطبیق فقط محتوای دو گزارش را بررسی می‌کند. اصالت فایل‌ها یا آمادگی بازیابی را تأیید
        نمی‌کند و هیچ بازیابی‌ای اجرا نمی‌شود.
      </p>
      {matches && sourceVerified && (
        <p>
          فایل نمایهٔ مبدأ با فهرست پشتیبان تمرین محلی تطبیق داده شد. برای بازبینی دوبارهٔ گزارش
          ذخیره‌شده، همین دو فایل را بدون تغییر انتخاب کنید.
        </p>
      )}
    </div>
  );
  return (
    <>
      {status}
      {buildFiles && (
        <fieldset dir="rtl" className="min-w-0 space-y-2 rounded-md border border-border p-3">
          <legend className="px-1 font-semibold">بررسی فایل‌های چکیده برای هر دو گزارش</legend>
          <p className="text-content-muted">
            فایل چکیدهٔ هر ساخت را یک‌بار از سوابق محافظت‌شدهٔ همان ساخت انتخاب کنید. فایل فقط در
            همین مرورگر با هر گزارش جداگانه سنجیده می‌شود و جایگزین ورودی قبلی همان ساخت در هر دو
            بخش می‌شود.
          </p>
          <div className="grid gap-3 md:grid-cols-2">{buildFiles}</div>
        </fieldset>
      )}
      {matches && restoreFiles && (
        <fieldset dir="rtl" className="min-w-0 space-y-2 rounded-md border border-border p-3">
          <legend className="px-1 font-semibold">بررسی پشتیبان‌های لازم برای بازیابی</legend>
          <p className="text-content-muted">
            فقط فایل‌های لازم برای بازیابی در این دو گزارش با فهرست پشتیبان تمرین محلی سنجیده
            می‌شوند. این تطبیق جایگزین بررسی کل مجموعهٔ پشتیبان نیست و مجوز بازیابی یا استقرار
            نمی‌دهد.
          </p>
          {restoreFiles}
        </fieldset>
      )}
      {matches && children}
    </>
  );
}
