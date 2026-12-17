'use client';

import { useActionState, useId, useState, type ReactElement } from 'react';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { groupDigits, toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { SellerOffer } from '@/server/seller-offers';
import { Alert, Button, Field, controlClassName } from '@/ui';
import { submitSellerOffer, type OfferState } from './actions';

function feedback(state: OfferState): string | null {
  switch (state.kind) {
    case 'IDLE':
      return null;
    case 'UNCHANGED':
      return 'قیمت یا موجودی را تغییر دهید یا انتشار پیش‌نویس را انتخاب کنید.';
    case 'INVALID':
      return 'شناسه کالا و مقادیر را بررسی کنید. قیمت و تعداد باید عدد صحیح و بدون جداکننده باشند.';
    case 'FORBIDDEN':
      return 'این پیشنهاد در دسترس نیست یا اجازهٔ تغییر آن را ندارید.';
    case 'STALE':
      return 'پیشنهاد تغییر کرده یا فرم دیگر معتبر نیست. صفحه را تازه کنید و پیش از ثبت دوباره، موجودی و قیمت را بررسی کنید.';
    case 'REFUSED':
      return state.reason === 'CSRF'
        ? 'صفحه را تازه کنید و دوباره تلاش کنید.'
        : SESSION_REFUSAL_MESSAGES[state.reason];
    case 'UNAVAILABLE':
      return 'ارسال ممکن نشد. کمی بعد دوباره تلاش کنید.';
    case 'UNCONFIRMED':
      return 'نتیجهٔ ثبت مشخص نیست. فقط همین درخواست را دوباره بفرستید. پیش از ساخت پیشنهاد تازه، فهرست را بررسی کنید.';
  }
}

interface Props {
  csrfToken: string;
  submissionId: string;
  stamp: string;
  offer: SellerOffer | null;
}

export function OfferForm({ csrfToken, submissionId, stamp, offer }: Props): ReactElement {
  const [state, action, pending] = useActionState(submitSellerOffer, { kind: 'IDLE' });
  const [values, setValues] = useState({
    productId: '',
    unitPriceMinor: toPersianDigits(offer?.unitPriceMinor ?? ''),
    availableQuantity: toPersianDigits(offer ? String(offer.availableQuantity) : ''),
    minimumQuantity: '۱',
    leadTimeDays: '',
  });
  const publishId = useId();
  const [publish, setPublish] = useState(false);
  const retry = state.kind === 'UNCONFIRMED';
  const locked = pending || retry;
  const message = feedback(state);
  function field(name: keyof typeof values, label: string, hint?: string): ReactElement {
    return (
      <Field label={label} hint={hint} required>
        {(control) => (
          <input
            {...control}
            name={name}
            dir="ltr"
            required
            readOnly={locked}
            inputMode={name === 'productId' ? 'text' : 'numeric'}
            className={controlClassName}
            value={values[name]}
            onChange={(event) => setValues({ ...values, [name]: event.target.value })}
          />
        )}
      </Field>
    );
  }
  return (
    <form action={action} aria-busy={pending} className="grid gap-3 py-3">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submissionId} />
      <input type="hidden" name={BASELINE_FIELD} value={stamp} />
      <div className={offer ? 'grid gap-3' : 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3'}>
        {!offer && field('productId', 'شناسه کالا یا خدمت', 'شناسه را از فهرست بازارگاه کپی کنید.')}
        {field('unitPriceMinor', 'قیمت واحد (ریال)', 'عدد صحیح بدون جداکننده')}
        {field(
          'availableQuantity',
          'موجودی اعلام‌شده',
          'برای اعلام موجودی جدید، عددی از صفر تا ۱۰٬۰۰۰٬۰۰۰ وارد کنید.',
        )}
        {!offer && field('minimumQuantity', 'حداقل تعداد سفارش', 'از ۱ تا ۱۰٬۰۰۰٬۰۰۰')}
        {!offer && field('leadTimeDays', 'زمان تأمین (روز)', 'از صفر تا ۳۶۵')}
      </div>
      {offer && (
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-sm">
          <dt>حداقل تعداد سفارش</dt>
          <dd>{toPersianDigits(groupDigits(String(offer.minimumQuantity)))}</dd>
          <dt>زمان تأمین (روز)</dt>
          <dd>{toPersianDigits(String(offer.leadTimeDays))}</dd>
        </dl>
      )}
      {offer?.status === 'DRAFT' && (
        <label htmlFor={publishId} className="flex items-center gap-2">
          <input
            id={publishId}
            aria-label="انتشار پیش‌نویس برای خریداران"
            type="checkbox"
            checked={publish}
            disabled={locked}
            onChange={(event) => setPublish(event.target.checked)}
          />
          انتشار پیش‌نویس برای خریداران
          {publish && <input type="hidden" name="publish" value="yes" />}
        </label>
      )}
      {message && (
        <Alert tone="warning" title={retry ? 'در انتظار تأیید' : 'بررسی پیشنهاد'}>
          {message}
        </Alert>
      )}
      <Button className="justify-self-start" type="submit" disabled={pending}>
        {pending
          ? 'در حال ارسال…'
          : retry
            ? 'تلاش دوباره با همین مقادیر'
            : !offer
              ? 'ثبت و انتشار پیشنهاد'
              : publish
                ? 'ذخیره و انتشار'
                : 'ذخیره تغییرات'}
      </Button>
    </form>
  );
}
