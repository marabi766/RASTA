import type { JSX } from 'react';
import { RELEASE_FIELD } from '@/lib/release-messages';
import { Alert, Button, ButtonLink } from '@/ui';
import { CSRF_FIELD } from '@/lib/form-fields';
import { contextHref } from '@/lib/page-context';
import { releaseUnresolvedTopUp } from './actions';
import { CONFIRM_DUPLICATE_FIELD, CONFIRM_DUPLICATE_VALUE } from './form-state';

export type TopUpRecheck = {
  readonly context: string;
  readonly paymentRefresh?: string;
  readonly retryReference?: boolean;
};

export function UnresolvedPaymentsLink({
  recheck,
  paymentIntentId,
}: {
  readonly recheck: TopUpRecheck;
  readonly paymentIntentId?: string;
}): JSX.Element {
  // Never carry a callback's selection, amount, submission key, or list cursor.
  const href = contextHref(recheck.context, '/wallet#payment-history', {
    ...(paymentIntentId ? { paymentId: paymentIntentId } : { unresolved: 'true' }),
    paymentRefresh: recheck.paymentRefresh,
  });
  return (
    <ButtonLink tone="secondary" href={href}>
      {paymentIntentId
        ? 'بررسی دوبارهٔ وضعیت همین پرداخت'
        : 'بررسی دوبارهٔ پرداخت‌های تعیین‌تکلیف‌نشده'}
    </ButtonLink>
  );
}

/** Rechecking is read-only. Only the separate, signed release form can clear a hold. */
type Props = {
  walletId: string;
  csrfToken: string;
  releaseToken: string;
  recheck?: TopUpRecheck;
  paymentIntentId?: string;
};
export function UnresolvedTopUpNotice({
  walletId,
  csrfToken,
  releaseToken,
  recheck,
  paymentIntentId,
}: Props): JSX.Element {
  const id = 'confirm-duplicate-top-up';
  return (
    <Alert tone="warning">
      <p>
        نتیجهٔ درخواست پیشین مشخص نیست. ممکن است موجودی افزایش یافته باشد. پیش از رها کردن درخواست،
        تراکنش‌ها و موجودی را بررسی کنید. فهرست خالی یا فیلترشده ثابت نمی‌کند که درخواست انجام نشده
        است. درخواست در حال اجرا رها نمی‌شود. پس از پایان آن دوباره بررسی کنید.
      </p>
      {recheck?.retryReference && !paymentIntentId && (
        <div dir="rtl" className="my-2 flex flex-col items-start gap-2">
          <p>
            دریافت شناسهٔ پرداخت درخواست پیشین ممکن نشد. بررسی دوباره درخواست تازه‌ای برای افزایش
            موجودی ثبت نمی‌کند.
          </p>
          <ButtonLink
            tone="secondary"
            href={contextHref(
              recheck.context,
              '/wallet#top-up',
              { paymentRefresh: recheck.paymentRefresh },
              { bindPath: true },
            )}
          >
            تلاش دوباره برای دریافت شناسهٔ پرداخت
          </ButtonLink>
        </div>
      )}
      {recheck && <UnresolvedPaymentsLink recheck={recheck} paymentIntentId={paymentIntentId} />}
      <form action={releaseUnresolvedTopUp.bind(null, walletId)} className="flex flex-col gap-2">
        <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
        <input type="hidden" name={RELEASE_FIELD} value={releaseToken} />
        <label htmlFor={id} id={`${id}-label`}>
          <input
            id={id}
            aria-labelledby={`${id}-label`}
            type="checkbox"
            name={CONFIRM_DUPLICATE_FIELD}
            value={CONFIRM_DUPLICATE_VALUE}
            required
          />{' '}
          تراکنش‌ها و موجودی را بررسی کردم و می‌پذیرم که درخواست تازه ممکن است موجودی را دوباره
          افزایش دهد.
        </label>
        <Button type="submit" tone="secondary">
          رها کردن و ثبت درخواست تازه
        </Button>
      </form>
    </Alert>
  );
}
