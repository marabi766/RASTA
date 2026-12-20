'use client';

import { Check, Download, Layers3, RotateCcw, Settings2 } from 'lucide-react';
import { useId, useState, type ReactElement, type ReactNode } from 'react';
import type { ProvinceModule } from '@rasta/config';

import { toPersianDigits } from '@/lib/format';
import { Button, Section } from '@/ui';

export interface ModuleOption {
  readonly id: ProvinceModule;
  readonly label: string;
  readonly selected: boolean;
  readonly requires: readonly ProvinceModule[];
  readonly services: readonly string[];
}

function count(value: number): string {
  return toPersianDigits(String(value));
}

function dependencies(
  options: readonly ModuleOption[],
  selected: ReadonlySet<ProvinceModule>,
): ModuleOption[] {
  const closure = new Set(selected);
  let previous = 0;
  while (previous !== closure.size) {
    previous = closure.size;
    for (const item of options) {
      if (closure.has(item.id)) for (const dep of item.requires) closure.add(dep);
    }
  }
  return options.filter((x) => closure.has(x.id) && !selected.has(x.id));
}

function serviceNames(items: readonly ModuleOption[]): Set<string> {
  return new Set(items.flatMap((item) => item.services));
}

function changes(title: string, items: readonly string[]): ReactElement | null {
  if (!items.length) return null;
  return (
    <div className="grid gap-1 border-t border-border py-3">
      <dt className="text-xs font-medium text-content-muted">{title}</dt>
      <dd className="text-sm font-medium leading-7 text-content">{items.join('، ')}</dd>
    </div>
  );
}

/** A local draft; neither this view nor its export changes runtime configuration. */
export function ProvincePlanner({
  options,
  source,
  children,
}: {
  options: readonly ModuleOption[];
  source: string;
  children: ReactNode;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const current = options.filter((item) => item.selected);
  const currentServices = serviceNames(current);
  const [selected, setSelected] = useState(() => new Set(current.map((item) => item.id)));
  const panelId = useId();
  const helpId = useId();
  const missing = dependencies(options, selected);
  const proposed = options.filter((item) => selected.has(item.id));
  const added = proposed.filter((x) => !x.selected).map((x) => x.label);
  const removed = current.filter((x) => !selected.has(x.id)).map((x) => x.label);
  const nextServices = serviceNames(proposed);
  const changed = added.length + removed.length > 0;
  const valid = missing.length === 0 && selected.size > 0;
  const proposal =
    valid && changed
      ? JSON.stringify({
          format: 'province-change-v1',
          source,
          modules: [...selected].sort(),
        })
      : null;
  const summary = !selected.size
    ? 'دست‌کم یک ماژول را انتخاب کنید.'
    : missing.length
      ? 'برای تکمیل پیش‌نیازها، ' + missing.map((x) => x.label).join(' و ') + ' را هم انتخاب کنید.'
      : !changed
        ? 'انتخاب شما با وضعیت فعلی یکسان است.'
        : count(selected.size) + ' ماژول و ' + count(nextServices.size) + ' سرویس در طرح پیشنهادی';
  return (
    <Section
      headingId="province-configuration"
      title="پیکربندی استان"
      className="min-w-0"
      description={count(current.length) + ' از ' + count(options.length) + ' ماژول فعال است.'}
      actions={
        <Button
          type="button"
          tone="secondary"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen(!open)}
        >
          <Settings2 size={17} aria-hidden />
          {open ? 'نمایش وضعیت فعلی' : 'بررسی تغییر ماژول‌ها'}
        </Button>
      }
    >
      <div id={panelId} className="min-w-0">
        {!open ? (
          <div className="space-y-5">{children}</div>
        ) : (
          <div
            className="grid min-w-0 items-start gap-5 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]"
            dir="rtl"
          >
            <fieldset className="min-w-0" aria-describedby={helpId}>
              <legend className="font-semibold text-content">ماژول‌های پیشنهادی</legend>
              <p className="mb-3 mt-1 text-sm leading-6 text-content-muted" id={helpId}>
                تغییرها فقط در همین پیش‌نمایش هستند. تنظیمات فعال استان تغییر نمی‌کند.
              </p>
              {options.map((item) => {
                const checked = selected.has(item.id);
                const changedRow = checked !== item.selected;
                const missingForRow = options.filter(
                  (dep) => item.requires.includes(dep.id) && !selected.has(dep.id),
                );
                return (
                  <label
                    htmlFor={panelId + '-' + item.id}
                    key={item.id}
                    className="flex min-h-12 cursor-pointer items-center gap-3 border-t border-border py-3 text-sm text-content transition-colors hover:bg-surface-sunken focus-within:outline focus-within:outline-2 focus-within:outline-focus"
                  >
                    <input
                      id={panelId + '-' + item.id}
                      type="checkbox"
                      className="size-5 shrink-0 accent-accent"
                      checked={checked}
                      aria-label={item.label}
                      onChange={() =>
                        setSelected((before) => {
                          const next = new Set(before);
                          if (next.has(item.id)) next.delete(item.id);
                          else next.add(item.id);
                          return next;
                        })
                      }
                    />
                    <span className="min-w-0 flex-1 font-medium">
                      {item.label}
                      {checked && missingForRow.length > 0 && (
                        <span className="mt-1 block text-xs leading-6 text-content-muted">
                          نیازمند {missingForRow.map((dep) => dep.label).join(' و ')}
                        </span>
                      )}
                    </span>
                    <span
                      className={
                        changedRow
                          ? 'font-semibold text-accent-on-surface'
                          : 'text-xs text-content-muted'
                      }
                    >
                      {changedRow
                        ? checked
                          ? 'افزوده می‌شود'
                          : 'غیرفعال می‌شود'
                        : checked
                          ? 'فعال'
                          : 'غیرفعال'}
                    </span>
                  </label>
                );
              })}
              <Button
                className="mt-2"
                type="button"
                tone="quiet"
                disabled={!changed}
                onClick={() => setSelected(new Set(current.map((item) => item.id)))}
              >
                <RotateCcw size={16} aria-hidden />
                بازنشانی انتخاب‌ها
              </Button>
            </fieldset>
            <section
              aria-label="مقایسه با وضعیت فعلی"
              className="min-w-0 rounded-lg bg-surface-sunken p-4 sm:p-5"
            >
              <div className="mb-3 flex items-center gap-2 font-semibold text-content">
                <Layers3 size={20} className="text-accent-on-surface" aria-hidden />
                مقایسه با وضعیت فعلی
              </div>
              <p role="status" className="mb-3 text-sm leading-7 text-content">
                {summary}
              </p>
              {missing.length > 0 && (
                <Button
                  type="button"
                  tone="secondary"
                  onClick={() =>
                    setSelected(new Set([...selected, ...missing.map((dep) => dep.id)]))
                  }
                >
                  افزودن پیش‌نیازها
                </Button>
              )}
              <dl>
                {changes('فعال‌سازی', added)}
                {changes('غیرفعال‌سازی', removed)}
                {valid &&
                  changes(
                    'سرویس‌های موردنیاز جدید',
                    [...nextServices].filter((label) => !currentServices.has(label)),
                  )}
                {valid &&
                  changes(
                    'سرویس‌هایی که دیگر لازم نیستند',
                    [...currentServices].filter((label) => !nextServices.has(label)),
                  )}
              </dl>
              {valid && (
                <details className="border-t border-border py-3 text-sm">
                  <summary className="cursor-pointer py-1 font-medium text-content focus-visible:outline-focus">
                    سرویس‌های موردنیاز ({count(nextServices.size)})
                  </summary>
                  <p className="mt-2 leading-7 text-content-muted">
                    {[...nextServices].join('، ')}
                  </p>
                </details>
              )}
              {proposal && (
                <div className="space-y-3 border-t border-border pt-3">
                  <p className="flex items-center gap-2 text-sm text-accent-on-surface">
                    <Check size={17} aria-hidden />
                    پیش‌نیازهای ماژول‌ها کامل است.
                  </p>
                  <p className="text-sm leading-6 text-content-muted">
                    برای بررسی بسته، فایل طرح را به مسئول استقرار بدهید. این فایل مجوز اجرا نیست.
                  </p>
                  <a
                    className="inline-flex min-h-11 items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-bold text-accent-text transition-colors hover:bg-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
                    href={'data:application/json;charset=utf-8,' + encodeURIComponent(proposal)}
                    download="rasta-province-change.json"
                  >
                    <Download size={17} aria-hidden />
                    دریافت فایل طرح
                  </a>
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </Section>
  );
}
