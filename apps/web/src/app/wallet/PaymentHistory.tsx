import type { JSX } from 'react';
import { ContextField } from '@/app/ContextField';
import { formatJalaliDateTime, formatMoney } from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import type { PaymentPage } from '@/server/payment-intents';
import type { ReadResult } from '@/server/wallet';
import {
  Alert,
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  Section,
  TableScroll,
} from '@/ui';

const HISTORY = '/wallet#payment-history';
const labels: Record<PaymentPage['items'][number]['progress'], string> = {
  CREATED: 'درخواست افزایش موجودی ثبت شد',
  AUTHORIZED: 'در انتظار تعیین نتیجهٔ پرداخت',
  CAPTURED: 'موجودی افزایش یافت',
  FAILED: 'افزایش موجودی ناموفق بود',
  REFUND_REQUESTED: 'درخواست بازپرداخت در حال بررسی است',
  REFUND_UNKNOWN: 'نتیجهٔ بازپرداخت هنوز مشخص نیست',
  REFUNDED_NOT_REVERSED: 'بازپرداخت تأیید شد، در انتظار ثبت سند برگشت در دفتر کل',
  REFUND_DECLINED_RELEASE_PENDING: 'بازپرداخت رد شد و مبلغ هنوز آزاد نشده است',
  REFUNDED: 'بازپرداخت تکمیل شد',
};

function Rows({ result }: { result: ReadResult<PaymentPage> }): JSX.Element {
  switch (result.kind) {
    case 'FORBIDDEN':
      return <NoAccessState />;
    case 'NOT_FOUND':
      return <EmptyState title="این صفحه از سوابق در دسترس نیست" />;
    case 'UNAVAILABLE':
    case 'MALFORMED':
      return (
        <ErrorState
          title="دریافت سوابق افزایش موجودی ممکن نشد"
          correlationId={result.correlationId}
          code={result.kind === 'MALFORMED' ? 'CONTRACT_MISMATCH' : `UPSTREAM_${result.status}`}
        />
      );
    case 'OK':
      if (!result.data.items.length) return <EmptyState title="درخواستی برای نمایش وجود ندارد" />;
      return (
        <TableScroll label="سوابق افزایش موجودی کیف پول">
          <table dir="rtl" className="w-full text-start text-sm">
            <thead>
              <tr>
                {['شناسهٔ پرداخت', 'زمان درخواست', 'مبلغ', 'آخرین وضعیت'].map((title) => (
                  <th scope="col" className="p-3 text-start" key={title}>
                    {title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.data.items.map((row) => (
                <tr key={row.id} className="border-t border-border">
                  <td className="p-3">
                    <Identifier>{row.id}</Identifier>
                  </td>
                  <td className="p-3">{formatJalaliDateTime(row.createdAt)}</td>
                  <td className="p-3">{formatMoney(row.amountMinor)}</td>
                  <td className="p-3">{labels[row.progress]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      );
  }
}

export function PaymentHistory({
  result,
  context,
  unresolved,
  restarted,
}: {
  result: ReadResult<PaymentPage>;
  context: string;
  unresolved: boolean;
  restarted: boolean;
}): JSX.Element {
  const page = result.kind === 'OK' ? result.data : undefined;
  const filter = { unresolved: unresolved ? 'true' : undefined };
  return (
    <Section
      headingId="payment-history"
      title={
        unresolved
          ? 'پرداخت‌ها و بازپرداخت‌های تعیین‌تکلیف‌نشده'
          : 'سوابق افزایش موجودی و بازپرداخت'
      }
      description="همهٔ پرداخت‌ها و بازپرداخت‌های این فهرست شبیه‌سازی شده‌اند و پول واقعی جابه‌جا نمی‌شود."
      actions={
        <div className="flex flex-wrap gap-2">
          <ButtonLink
            tone="secondary"
            href={unresolved ? HISTORY : contextHref(context, HISTORY, { unresolved: 'true' })}
          >
            {unresolved ? 'نمایش همهٔ سوابق' : 'فقط موارد تعیین‌تکلیف‌نشده'}
          </ButtonLink>
          <form method="get" action={HISTORY}>
            <ContextField context={context} />
            {unresolved && <input type="hidden" name="unresolved" value="true" />}
            {page?.cursor && <input type="hidden" name="paymentCursor" value={page.cursor} />}
            <Button type="submit" tone="secondary">
              به‌روزرسانی وضعیت
            </Button>
          </form>
        </div>
      }
    >
      {restarted && <Alert>فهرست تغییر کرده است. صفحهٔ اول دوباره بارگذاری شد.</Alert>}
      <Rows result={result} />
      {page?.cursor || page?.nextCursor ? (
        <nav className="flex flex-wrap gap-2" aria-label="صفحه‌های سوابق افزایش موجودی">
          {page.cursor && (
            <ButtonLink tone="secondary" href={contextHref(context, HISTORY, filter)}>
              جدیدترین پرداخت‌ها
            </ButtonLink>
          )}
          {page.nextCursor && (
            <ButtonLink
              tone="secondary"
              href={contextHref(context, HISTORY, { ...filter, paymentCursor: page.nextCursor })}
            >
              پرداخت‌های قدیمی‌تر
            </ButtonLink>
          )}
        </nav>
      ) : null}
    </Section>
  );
}
