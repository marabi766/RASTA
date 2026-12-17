'use client';

import { plainText } from '@rasta/contracts';
import { useState } from 'react';
import { Button, Field, controlClassName } from '@/ui';

// Match procurement selection's canonical text and visible-content test (ADR-070 §6).
const MAX_JUSTIFICATION_LENGTH = 2000;
const justification = plainText()
  .overwrite((text) => text.replace(/\r\n?/g, '\n').normalize('NFC'))
  .refine((text) => Array.from(text).length <= MAX_JUSTIFICATION_LENGTH)
  .transform((text) =>
    /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{C}\p{M}]/u.test(text) ? text : '',
  );

interface DraftProps {
  context: string;
  quotationTag: string;
  version: number;
  required: boolean;
}

export function RfqSelectionDraft({
  context,
  quotationTag,
  version,
  required,
}: DraftProps): React.JSX.Element {
  // Remount before rendering a different tenant, ranked bid or frozen revision.
  return <Editor key={`${context}:${quotationTag}:${version}`} required={required} />;
}

function Editor({ required }: { required: boolean }): React.JSX.Element {
  const [text, setText] = useState('');
  const [review, setReview] = useState(false);
  const parsed = justification.safeParse(text);
  const error = !parsed.success
    ? 'دلیل باید حداکثر ۲٬۰۰۰ نویسه باشد و نویسه‌های کنترل جهت متن نداشته باشد.'
    : required && !parsed.data
      ? 'برای این پیشنهاد دلیل انتخاب را بنویسید.'
      : undefined;

  function edit(value: string): void {
    setText(value);
    setReview(false);
  }

  return (
    <div dir="rtl" className="my-3 flex flex-col gap-3">
      <Field
        label="پیش‌نویس دلیل انتخاب"
        required={required}
        hint="این پیش‌نویس فقط در همین صفحه می‌ماند. انتخابی ثبت و سفارش خریدی صادر نمی‌شود."
        error={review ? error : undefined}
      >
        {(props) => (
          <textarea
            {...props}
            className={controlClassName}
            rows={4}
            autoComplete="off"
            spellCheck={false}
            value={text}
            onChange={(event) => edit(event.currentTarget.value)}
          />
        )}
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={() => setReview(true)}>
          پیش‌نمایش دلیل
        </Button>
        <Button type="button" tone="quiet" onClick={() => edit('')}>
          پاک کردن پیش‌نویس
        </Button>
      </div>
      <div role="status" className="whitespace-pre-wrap break-words">
        {review && !error && <bdi>{parsed.data || 'بدون دلیل انتخاب'}</bdi>}
      </div>
    </div>
  );
}
