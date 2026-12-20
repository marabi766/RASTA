'use client';

import { CheckCircle2, Files, RotateCcw, ShieldCheck } from 'lucide-react';
import { useId, useRef, useState, type ChangeEvent, type ReactElement } from 'react';
import { Button } from '@/ui';
import { inspectBackup, MAX_LIST_BYTES, type BackupTarget } from './province-backup';

const fa = new Intl.NumberFormat('fa-IR');
type Result = ReturnType<typeof inspectBackup> | { kind: 'reading' | 'unreadable' } | null;

function Findings({ result }: { result: Result }): ReactElement | null {
  if (!result) return null;
  switch (result.kind) {
    case 'reading':
      return <p>در حال بررسی دو فهرست…</p>;
    case 'unreadable':
      return <p>خواندن فایل‌ها ممکن نشد. دو فهرست را دوباره انتخاب کنید.</p>;
    case 'invalid':
      return (
        <p>
          دو فهرست معتبر از نوع JSON انتخاب کنید. حجم هر فایل باید حداکثر ۶۴ کیلوبایت باشد. موارد
          تکراری یا خارج از پیکربندی پذیرفته نمی‌شوند.
        </p>
      );
    case 'mismatch':
      return (
        <p>
          دست‌کم یکی از فهرست‌ها با پیکربندی فعلی این استان هم‌خوانی ندارد. فایل‌های متناسب با همین
          نسخه را انتخاب کنید.
        </p>
      );
    case 'incomplete':
      return (
        <div className="space-y-1">
          <p className="font-semibold">پوشش فهرست‌ها ناقص است.</p>
          {result.restore.length > 0 && (
            <p>{result.restore.join('، ')} در فهرست بازیابی ثبت نشده است.</p>
          )}
          {result.dumps.length > 0 && (
            <p>{result.dumps.join('، ')} در فهرست پشتیبان ثبت نشده است.</p>
          )}
        </div>
      );
    case 'listed':
      return (
        <div className="space-y-1">
          <div className="flex items-start gap-2 font-semibold">
            <CheckCircle2 size={18} className="mt-1 shrink-0" aria-hidden />
            <p>هر دو فهرست، {fa.format(result.count)} سرویس موردنیاز را پوشش می‌دهند.</p>
          </div>
          <p>حجم ثبت‌شده در فهرست پشتیبان {fa.format(result.bytes)} بایت است.</p>
          <p>
            برای تأیید سلامت نسخهٔ پشتیبان، فایل‌های اصلی را روی سرور بررسی و بازیابی را در محیط
            جداگانه آزمایش کنید.
          </p>
        </div>
      );
  }
}

export function ProvinceBackup({
  services,
  source,
}: {
  services: readonly BackupTarget[];
  source: string;
}): ReactElement {
  const hint = useId();
  const picker = useId();
  const label = useId();
  const ticket = useRef(0);
  const control = useRef<HTMLInputElement>(null);
  const [result, setResult] = useState<Result>(null);
  function reset() {
    ticket.current++;
    setResult(null);
  }
  async function select(event: ChangeEvent<HTMLInputElement>) {
    const current = ++ticket.current;
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    if (files.length !== 2 || files.some((f) => !f.size || f.size > MAX_LIST_BYTES)) {
      setResult({ kind: 'invalid' });
      return;
    }
    setResult({ kind: 'reading' });
    try {
      const both = await Promise.all(files.map((file) => file.text()));
      if (current === ticket.current) setResult(inspectBackup(both, source, services));
    } catch {
      if (current === ticket.current) setResult({ kind: 'unreadable' });
    }
  }

  return (
    <details
      className="min-w-0 border-t border-border pt-3"
      onToggle={(event) => {
        if (!event.currentTarget.open) reset();
      }}
    >
      <summary className="cursor-pointer rounded-md py-1 text-sm font-semibold text-content focus-visible:outline focus-visible:outline-2">
        <span className="inline-flex items-center gap-2 align-middle">
          <ShieldCheck size={18} aria-hidden /> بررسی پوشش پشتیبان
        </span>
      </summary>
      <div className="mt-3 space-y-3 text-sm leading-7 text-content">
        <p id={hint} className="text-content-muted">
          دو فهرست بازیابی و پشتیبان را هم‌زمان انتخاب کنید. مرورگر فقط فهرست‌های JSON را با
          پیکربندی فعلی مقایسه می‌کند. هیچ فایلی به سرور فرستاده نمی‌شود.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <label
            htmlFor={picker}
            className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-border px-4 font-medium focus-within:outline focus-within:outline-2 focus-within:outline-offset-2"
          >
            <Files size={17} aria-hidden />
            <span id={label}>انتخاب دو فهرست</span>
            <input
              id={picker}
              aria-labelledby={label}
              ref={control}
              type="file"
              multiple
              accept=".json,application/json"
              aria-describedby={hint}
              className="sr-only"
              onChange={select}
            />
          </label>
          {result && (
            <Button
              tone="secondary"
              type="button"
              onClick={() => {
                reset();
                control.current?.focus();
              }}
            >
              <RotateCcw size={16} aria-hidden /> پاک کردن نتیجه
            </Button>
          )}
        </div>
        <div role="status" aria-atomic="true" className="break-words">
          <Findings result={result} />
        </div>
      </div>
    </details>
  );
}
