'use client';

import { useActionState, useId, useState, type ReactElement } from 'react';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { groupDigits, toPersianDigits } from '@/lib/format';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { CatalogueChoice } from '@/server/marketplace';
import type { SellerOffer } from '@/server/seller-offers';
import { Alert, Button, Field, Identifier, IsolatedText, controlClassName } from '@/ui';
import { submitSellerOffer, type OfferState } from './actions';

function feedback(state: OfferState): string | null {
  switch (state.kind) {
    case 'IDLE':
      return null;
    case 'UNCHANGED':
      return 'قیمت، موجودی یا زمان تأمین را تغییر دهید یا انتشار پیش‌نویس را انتخاب کنید.';
    case 'INVALID':
      return 'کالا یا خدمت و مقادیر را بررسی کنید. قیمت، تعداد و زمان تأمین باید عدد صحیح و بدون جداکننده باشند.';
    case 'FORBIDDEN':
      return 'این پیشنهاد در دسترس نیست یا اجازهٔ تغییر آن را ندارید.';
    case 'STALE':
      return 'پیشنهاد تغییر کرده یا فرم دیگر معتبر نیست. صفحه را تازه کنید و پیش از ثبت دوباره، موجودی، قیمت و زمان تأمین را بررسی کنید.';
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
  products?: readonly CatalogueChoice[];
}

export function OfferForm({
  csrfToken,
  submissionId,
  stamp,
  offer,
  products = [],
}: Props): ReactElement {
  const [state, action, pending] = useActionState(submitSellerOffer, { kind: 'IDLE' });
  const choiceId = useId();
  const [productId, setProductId] = useState('');
  const [values, setValues] = useState({
    unitPriceMinor: toPersianDigits(offer?.unitPriceMinor ?? ''),
    availableQuantity: toPersianDigits(offer ? String(offer.availableQuantity) : ''),
    minimumQuantity: '۱',
    leadTimeDays: toPersianDigits(offer ? String(offer.leadTimeDays) : ''),
  });
  const publishId = useId();
  const [publish, setPublish] = useState(false);
  const retry = state.kind === 'UNCONFIRMED';
  const retryPublish = retry && typeof state.publish === 'boolean' ? state.publish : undefined;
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
            inputMode="numeric"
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
      {!offer && (
        <fieldset disabled={locked} className="grid min-w-0 gap-2">
          <legend className="mb-2 font-medium">کالا یا خدمت را با بررسی کد آن انتخاب کنید</legend>
          {products.map((product) => (
            <label
              key={product.id}
              htmlFor={`${choiceId}-option-${product.id}`}
              className="flex items-center gap-3 rounded-lg border border-border p-3 has-checked:bg-surface-sunken"
            >
              <input
                id={`${choiceId}-option-${product.id}`}
                type="radio"
                aria-labelledby={`${choiceId}-text-${product.id}`}
                name="productId"
                value={product.id}
                required
                checked={productId === product.id}
                onChange={() => setProductId(product.id)}
              />
              <span
                id={`${choiceId}-text-${product.id}`}
                className="grid min-w-0 gap-1 wrap-anywhere"
              >
                <span>
                  نام <IsolatedText>{product.name}</IsolatedText>
                </span>
                <span className="text-sm text-content-muted">
                  کد <Identifier>{product.sku}</Identifier> ·{' '}
                  <IsolatedText>{product.category}</IsolatedText> · واحد{' '}
                  <IsolatedText>{product.unit}</IsolatedText> · شناسه{' '}
                  <Identifier>{product.id}</Identifier>
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {!offer && locked && <input type="hidden" name="productId" value={productId} />}
      <div className={offer ? 'grid gap-3' : 'grid gap-3 sm:grid-cols-2 lg:grid-cols-3'}>
        {field('unitPriceMinor', 'قیمت واحد (ریال)', 'عدد صحیح بدون جداکننده')}
        {field(
          'availableQuantity',
          'موجودی اعلام‌شده',
          'برای اعلام موجودی جدید، عددی از صفر تا ۱۰٬۰۰۰٬۰۰۰ وارد کنید.',
        )}
        {!offer && field('minimumQuantity', 'حداقل تعداد سفارش', 'از ۱ تا ۱۰٬۰۰۰٬۰۰۰')}
        {field('leadTimeDays', 'زمان تأمین (روز)', 'از صفر تا ۳۶۵')}
      </div>
      {offer && (
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 text-sm">
          <dt>حداقل تعداد سفارش</dt>
          <dd>{toPersianDigits(groupDigits(String(offer.minimumQuantity)))}</dd>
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
      {!offer && retryPublish !== undefined && (
        <>
          <input type="hidden" name="publish" value={retryPublish ? 'yes' : 'no'} />
          <p>{retryPublish ? 'درخواست انتشار پیشنهاد' : 'درخواست ذخیرهٔ پیش‌نویس'}</p>
        </>
      )}
      {message && (
        <Alert tone="warning" title={retry ? 'در انتظار تأیید' : 'بررسی پیشنهاد'}>
          {message}
        </Alert>
      )}
      {!offer && !retry ? (
        <div className="flex flex-wrap gap-2">
          {/* Implicit submission with Enter must never publish an offer. */}
          <Button
            type="submit"
            tone="secondary"
            name="publish"
            value="no"
            disabled={pending || !productId}
          >
            ذخیره پیش‌نویس
          </Button>
          <Button type="submit" name="publish" value="yes" disabled={pending || !productId}>
            ثبت و انتشار پیشنهاد
          </Button>
        </div>
      ) : (
        <Button
          className="justify-self-start"
          type="submit"
          disabled={pending || (!offer && (!productId || retryPublish === undefined))}
        >
          {pending
            ? 'در حال ارسال…'
            : retry
              ? 'تلاش دوباره با همین مقادیر'
              : publish
                ? 'ذخیره و انتشار'
                : 'ذخیره تغییرات'}
        </Button>
      )}
    </form>
  );
}
