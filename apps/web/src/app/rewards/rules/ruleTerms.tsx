import { groupDigits, toPersianDigits } from '@/lib/format';
import type { OrderRuleTerms } from '@/server/rewards-rules';
import { StatusBadge, TableScroll } from '@/ui';
import { instant } from './ruleInstant';

export type ExistingOrderRule = OrderRuleTerms & {
  platform: boolean;
  status: 'ACTIVE' | 'INACTIVE';
};

const periods = { DAY: 'روزانه', WEEK: 'هفتگی', MONTH: 'ماهانه' };

export function digits(value: number): string {
  return toPersianDigits(groupDigits(String(value)));
}

export function points(value: number): string {
  return `${digits(value)} امتیاز`;
}

export function cap({ periodCap, periodType }: OrderRuleTerms): string {
  return periodCap !== null && periodType !== null
    ? `${periods[periodType]} ${points(periodCap)}`
    : 'بدون سقف دوره‌ای';
}

// An end is exclusive. Compare the configured windows independently of activation.
function relationship(draft: OrderRuleTerms, rule: OrderRuleTerms): string {
  const start = Math.max(Date.parse(draft.validFrom), Date.parse(rule.validFrom));
  const end = Math.min(
    draft.validTo === null ? Infinity : Date.parse(draft.validTo),
    rule.validTo === null ? Infinity : Date.parse(rule.validTo),
  );
  if (start < end) return 'هم‌پوشان';
  return start === end ? 'مجاور، بدون هم‌پوشانی' : 'جدا';
}

function Terms({ rule }: { rule: OrderRuleTerms }): React.JSX.Element {
  return (
    <>
      <td className="p-3">{cap(rule)}</td>
      <td className="p-3">{instant(rule.validFrom, true)}</td>
      <td className="p-3">{rule.validTo ? instant(rule.validTo, true) : 'بدون تاریخ پایان'}</td>
      <td className="p-3">{points(rule.points)}</td>
    </>
  );
}

export function OrderRuleComparison({
  draft,
  rules,
}: {
  draft: OrderRuleTerms;
  rules: readonly ExistingOrderRule[];
}): React.JSX.Element {
  return (
    <div className="space-y-3">
      <p className="text-sm text-content-muted">
        زمان‌ها به وقت تهران‌اند و لحظهٔ پایان جزو بازه نیست. این مقایسه همهٔ قواعد تکمیل سفارش را
        که هنگام بارگذاری صفحه اجازهٔ مشاهده داشتید، بدون اعمال فیلترهای فهرست نشان می‌دهد.
      </p>
      <TableScroll label="مقایسهٔ بازه و سقف قواعد تکمیل سفارش">
        <table className="w-full whitespace-nowrap text-start text-sm tabular-nums">
          <caption className="sr-only">مقایسهٔ پیش‌نویس با قواعد تکمیل سفارش</caption>
          <thead>
            <tr>
              <th className="p-3 text-start" scope="col">
                قاعده
              </th>
              <th className="p-3 text-start" scope="col">
                بازه نسبت به پیش‌نویس
              </th>
              <th className="p-3 text-start" scope="col">
                سقف هر فرد
              </th>
              <th className="p-3 text-start" scope="col">
                آغاز اعتبار
              </th>
              <th className="p-3 text-start" scope="col">
                پایان اعتبار
              </th>
              <th className="p-3 text-start" scope="col">
                امتیاز هر سفارش
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            <tr className="bg-surface-raised font-bold">
              <th className="p-3 text-start" scope="row">
                پیش‌نویس این سازمان
              </th>
              <td className="p-3">مبنای مقایسه</td>
              <Terms rule={draft} />
            </tr>
            {rules.map((rule, index) => (
              <tr key={index}>
                <th className="p-3 text-start" scope="row">
                  <span className="inline-flex items-center gap-2">
                    <span>
                      {rule.platform ? 'سراسری' : 'ویژهٔ این سازمان'} {digits(index + 1)}
                    </span>
                    <StatusBadge
                      status={rule.status}
                      label={rule.status === 'ACTIVE' ? 'فعال' : 'غیرفعال'}
                    />
                  </span>
                </th>
                <td className="p-3">{relationship(draft, rule)}</td>
                <Terms rule={rule} />
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      {rules.length === 0 && (
        <p className="text-sm">قاعده‌ای برای تکمیل سفارش در فهرست قابل مشاهده نیست.</p>
      )}
      <p className="text-sm">
        پیش‌نویس هنوز ثبت نشده است. قاعده غیرفعال ثبت می‌شود و فعال‌سازی آن به تأیید مستقل نیاز
        دارد. هم‌پوشانی فقط به بازهٔ زمانی مربوط است و به معنای تعلق امتیاز نیست.
      </p>
    </div>
  );
}
