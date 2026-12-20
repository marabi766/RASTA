'use client';

import { useState } from 'react';
import { Button } from '@/ui';

export function ReviewedPurchases({
  heading,
  options,
  navigation,
  children,
}: {
  heading: React.ReactNode;
  options: { label: string; indices: number[] }[];
  navigation: React.ReactNode;
  children: React.ReactElement[];
}): React.JSX.Element {
  const [selected, setSelected] = useState<number | null>(null);
  const active = selected === null ? undefined : options[selected];
  const visible = active ? children.filter((_, index) => active.indices.includes(index)) : children;

  return (
    <>
      <section className="mb-3 space-y-3 rounded-lg bg-surface-sunken p-4 text-sm">
        {heading}
        <div
          role="group"
          aria-label="نمایش خریدها بر اساس وضعیت برگشت"
          className="flex flex-wrap gap-2"
        >
          <Button
            type="button"
            tone={active ? 'secondary' : 'primary'}
            className="min-h-11"
            aria-pressed={!active}
            onClick={() => setSelected(null)}
          >
            همهٔ خریدهای این صفحه
          </Button>
          {options.map(({ label }, index) => (
            <Button
              key={label}
              type="button"
              tone={selected === index ? 'primary' : 'secondary'}
              className="min-h-11 tabular-nums"
              aria-pressed={selected === index}
              onClick={() => setSelected(index)}
            >
              {label}
            </Button>
          ))}
        </div>
        <p className="text-content-muted">
          یک خرید ممکن است هم برگشت ثبت‌شده و هم درخواست در دست بررسی داشته باشد. این وضعیت به معنی
          کسر امتیاز نیست.
        </p>
        {navigation}
        <p role="status">
          {active &&
            (visible.length
              ? 'فقط خریدهای مطابق با وضعیت انتخابی نمایش داده می‌شوند. جمع امتیازها تغییر نکرده است.'
              : 'در این نوبت بررسی، خریدی با این وضعیت پیدا نشد.')}
        </p>
      </section>
      {visible.length > 0 && <ol className="space-y-3">{visible}</ol>}
    </>
  );
}
