'use client';

import { useState } from 'react';
import { ContextField } from '@/app/ContextField';
import { Button } from '@/ui';

export function ReviewedPurchases({
  heading,
  context,
  refreshFields,
  pageSummary,
  options,
  navigation,
  children,
}: {
  heading: React.ReactNode;
  context: string;
  refreshFields: React.ReactNode;
  pageSummary: string;
  options: { label: string; indices: number[]; summary: string }[];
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
        {refreshFields && (
          <form
            method="get"
            action="/rewards#recent-grants"
            className="flex flex-wrap items-center gap-2"
          >
            <ContextField context={context} />
            {refreshFields}
            <Button type="submit" tone="secondary" className="min-h-11">
              بررسی دوبارهٔ همین خریدها
            </Button>
            <span className="text-content-muted">
              وضعیت برگشت همهٔ خریدهای این نوبت با بررسی قبلی مقایسه می‌شود.
            </span>
          </form>
        )}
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
        <p role="status" aria-atomic="true">
          <strong className="block tabular-nums">{active?.summary ?? pageSummary}</strong>
          {active && !visible.length && (
            <span>در این نوبت بررسی، خریدی با این وضعیت پیدا نشد.</span>
          )}
        </p>
        <p className="text-content-muted">
          این جمع فقط شامل امتیازهای ثبت‌شدهٔ همین فهرست است و موجودی حساب یا میزان کسر امتیاز را
          نشان نمی‌دهد. یک خرید ممکن است هم برگشت ثبت‌شده و هم درخواست در دست بررسی داشته باشد. این
          وضعیت به معنی کسر امتیاز نیست.
        </p>
        {navigation}
      </section>
      {visible.length > 0 && <ol className="space-y-3">{visible}</ol>}
    </>
  );
}
