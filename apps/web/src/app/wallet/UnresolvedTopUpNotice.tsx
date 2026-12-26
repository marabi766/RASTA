import type { JSX } from 'react';
import { RELEASE_FIELD } from '@/lib/release-messages';
import { Alert, Button, ButtonLink } from '@/ui';
import { CSRF_FIELD } from '@/lib/form-fields';
import { releaseUnresolvedTopUp } from './actions';
import { CONFIRM_DUPLICATE_FIELD, CONFIRM_DUPLICATE_VALUE } from './form-state';

export function UnresolvedPaymentsLink({ href }: { readonly href: string }): JSX.Element {
  return (
    <ButtonLink tone="secondary" href={href}>
      بررسی دوبارهٔ پرداخت‌های تعیین‌تکلیف‌نشده
    </ButtonLink>
  );
}

/** Rechecking is read-only. Only the separate, signed release form can clear a hold. */
type Props = {
  walletId: string;
  csrfToken: string;
  releaseToken: string;
  unresolvedPaymentsHref?: string;
};
export function UnresolvedTopUpNotice({
  walletId,
  csrfToken,
  releaseToken,
  unresolvedPaymentsHref,
}: Props): JSX.Element {
  const id = 'confirm-duplicate-top-up';
  return (
    <Alert tone="warning">
      <p>
        نتیجهٔ درخواست پیشین مشخص نیست. ممکن است موجودی افزایش یافته باشد. پیش از رها کردن درخواست،
        تراکنش‌ها و موجودی را بررسی کنید. فهرست خالی یا فیلترشده ثابت نمی‌کند که درخواست انجام نشده
        است. درخواست در حال اجرا رها نمی‌شود. پس از پایان آن دوباره بررسی کنید.
      </p>
      {unresolvedPaymentsHref && <UnresolvedPaymentsLink href={unresolvedPaymentsHref} />}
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
