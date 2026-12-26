'use client';

import type { JSX } from 'react';
import { ID_PREFIXES, ULID_REGEX } from '@rasta/contracts';
import { Field, controlClassName } from '@/ui';

// Keep unrelated input out of the GET URL. The server validates with seedIdSchema.
const prefix = ID_PREFIXES.payment;
const seedSuffixLength = 48;
const pattern = `${prefix}(?:_${ULID_REGEX.source.slice(1, -1)}|-(?:[A-Z0-9]|-){1,${seedSuffixLength}})`;

export function PaymentIdField(): JSX.Element {
  return (
    <Field
      className="min-w-0 flex-1"
      label="شناسهٔ پرداخت رستا"
      required
      hint="اگر پرداخت در این صفحه نیست، فقط شناسه‌ای را که با PAY آغاز می‌شود وارد کنید. اطلاعات بانکی یا کد پیگیری درگاه را وارد نکنید. این بررسی درخواست تازه‌ای ثبت نمی‌کند."
    >
      {(control) => (
        <input
          {...control}
          name="paymentId"
          dir="ltr"
          autoComplete="off"
          spellCheck={false}
          required
          pattern={pattern}
          maxLength={prefix.length + 1 + seedSuffixLength}
          className={controlClassName}
        />
      )}
    </Field>
  );
}
