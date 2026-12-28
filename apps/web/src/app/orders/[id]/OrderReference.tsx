'use client';

import { useRef, useState, type ReactElement } from 'react';
import { Button, Field, controlClassName } from '@/ui';

export function OrderReference({ orderId }: { readonly orderId: string }): ReactElement {
  const input = useRef<HTMLInputElement>(null);
  const [copy, setCopy] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle');

  async function copyReference(): Promise<void> {
    setCopy('copying');
    try {
      await navigator.clipboard.writeText(orderId);
      setCopy('copied');
    } catch {
      input.current?.focus();
      input.current?.select();
      setCopy('manual');
    }
  }

  return (
    <div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <Field label="شناسهٔ سفارش" className="min-w-0 sm:w-96">
          {(control) => (
            <input
              {...control}
              ref={input}
              dir="ltr"
              readOnly
              value={orderId}
              autoComplete="off"
              spellCheck={false}
              className={`${controlClassName} select-all tabular-nums`}
            />
          )}
        </Field>
        <Button type="button" tone="quiet" disabled={copy === 'copying'} onClick={copyReference}>
          کپی شناسهٔ سفارش
        </Button>
      </div>
      <p role="status" className="text-sm text-content-muted">
        {copy === 'copied' && 'شناسهٔ سفارش کپی شد.'}
        {copy === 'manual' && 'کپی خودکار انجام نشد. شناسهٔ انتخاب‌شده را دستی کپی کنید.'}
      </p>
    </div>
  );
}
