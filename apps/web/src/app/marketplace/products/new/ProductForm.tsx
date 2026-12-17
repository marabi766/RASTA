'use client';

import { useActionState, useState, type ReactElement } from 'react';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { mintProductForm } from '@/server/seller-products';
import { Alert, Button, Field, Identifier, controlClassName } from '@/ui';
import { submitSellerProduct, type ProductState } from './actions';

function feedback(state: ProductState): string | null {
  switch (state.kind) {
    case 'IDLE':
      return null;
    case 'REFUSED':
      return state.reason === 'CSRF'
        ? 'صفحه را تازه کنید و دوباره تلاش کنید.'
        : SESSION_REFUSAL_MESSAGES[state.reason];
    case 'STALE':
      return 'فرم معتبر نیست. سازمان فعال را بررسی و صفحه را تازه کنید.';
    case 'FORBIDDEN':
      return 'اجازهٔ ثبت در فهرست را ندارید.';
    case 'DUPLICATE':
      return 'این کد قبلاً ثبت شده است. برای ارائهٔ پیشنهاد از شناسهٔ محصول موجود استفاده کنید.';
    case 'INVALID':
      return 'کد، نام، دسته و واحد را کامل کنید. از نویسه‌های کنترلی استفاده نکنید.';
    case 'UNAVAILABLE':
      return 'ارسال ممکن نشد. کمی بعد دوباره تلاش کنید.';
    case 'UNCONFIRMED':
      return 'نتیجهٔ ثبت مشخص نیست. فقط همین درخواست را دوباره بفرستید. اگر پاسخی نگرفتید، کد پیگیری را نگه دارید.';
  }
}

type Props = ReturnType<typeof mintProductForm> & { csrfToken: string };

export function ProductForm({ csrfToken, submissionId, stamp, limits }: Props): ReactElement {
  const [state, action, pending] = useActionState(submitSellerProduct, { kind: 'IDLE' });
  const [values, setValues] = useState({
    sku: '',
    name: '',
    category: '',
    unit: '',
    description: '',
    kind: 'GOOD',
  });
  const retry = state.kind === 'UNCONFIRMED';
  const locked = pending || retry;
  const message = feedback(state);
  function field(name: keyof typeof limits, label: string, hint?: string): ReactElement {
    const required = name !== 'description';
    const props = {
      name,
      required,
      maxLength: limits[name],
      dir: 'auto',
      readOnly: locked,
      className: controlClassName,
      value: values[name],
      onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
        setValues({ ...values, [name]: event.target.value }),
    };
    return (
      <Field label={label} required={required} hint={hint}>
        {(control) =>
          required ? (
            <input {...control} {...props} />
          ) : (
            <textarea {...control} {...props} rows={4} />
          )
        }
      </Field>
    );
  }
  return (
    <form action={action} aria-busy={pending} className="grid gap-4 py-3 sm:grid-cols-2">
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submissionId} />
      <input type="hidden" name={BASELINE_FIELD} value={stamp} />
      {field('sku', 'کد کالا یا خدمت (SKU)', 'کد یکتای محصول را وارد کنید.')}
      <Field label="نوع محصول" required>
        {(control) => (
          <select
            {...control}
            className={controlClassName}
            name="kind"
            required
            disabled={locked}
            value={values.kind}
            onChange={(event) => setValues({ ...values, kind: event.target.value })}
          >
            <option value="GOOD">کالا</option>
            <option value="SERVICE">خدمت</option>
          </select>
        )}
      </Field>
      {locked && <input type="hidden" name="kind" value={values.kind} />}
      <div className="sm:col-span-2">{field('name', 'نام کالا یا خدمت')}</div>
      {field('category', 'دسته‌بندی', 'مثلاً قطعات ترمز')}
      {field('unit', 'واحد شمارش', 'مثلاً عدد، جفت یا ساعت')}
      <div className="grid gap-4 sm:col-span-2">
        {field('description', 'توضیحات (اختیاری)')}
        {message && (
          <Alert tone="warning" title={retry ? 'در انتظار تأیید' : 'بررسی ثبت محصول'}>
            {message}
            {retry && (
              <p>
                کد پیگیری <Identifier>{state.correlationId}</Identifier>
              </p>
            )}
          </Alert>
        )}
        <Button type="submit" className="justify-self-start" disabled={pending}>
          {pending ? 'در حال ارسال…' : retry ? 'تلاش دوباره با همین مقادیر' : 'ثبت در فهرست'}
        </Button>
      </div>
    </form>
  );
}
