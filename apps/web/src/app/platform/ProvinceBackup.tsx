'use client';

import { CheckCircle2, Files, RotateCcw, ShieldCheck } from 'lucide-react';
import { useId, useRef, useState, type ChangeEvent, type ReactElement } from 'react';
import { Alert, Button, ButtonLink, controlClassName, Field } from '@/ui';
import {
  databaseName,
  inspectFiles,
  MAX_LIST_BYTES,
  type BackupTarget,
  type InventoryPair,
} from './province-backup';
import {
  inspectDrillDetails,
  missingTransactionOwners,
  type DrillInspection,
  type Evidence,
  type EvidenceSection,
  type MatchedDrill,
  type PinComparison,
  type TransactionOwner,
} from './province-drill';

const fa = new Intl.NumberFormat('fa-IR');
type Result = Awaited<ReturnType<typeof inspectFiles>>['result'] | { kind: 'reading' } | null;
const replacements = [
  { keep: 'dumps', label: 'جایگزینی فهرست بازیابی' },
  { keep: 'targets', label: 'جایگزینی فهرست پشتیبان' },
] as const;
const pinRoles = ['previous', 'candidate'] as const;
type PinRole = (typeof pinRoles)[number];
type ReportResult =
  | { kind: 'reading' }
  | Exclude<DrillInspection, MatchedDrill>
  | (MatchedDrill & { selection: number; comparisons: Record<PinRole, PinComparison | null> });
const pickerStyle =
  'inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-border px-4 font-medium focus-within:outline focus-within:outline-2 focus-within:outline-offset-2';

function matchingEvidence(outcome: string): string {
  return `شواهد تمرین با فهرست پشتیبان و نمایهٔ فعال هم‌خوان است. طبق گزارش تمرین، ${outcome}. نسخهٔ کد را با نسخهٔ مورد تأیید بسنجید و بازیابی فایل‌های اصلی را در محیط جداگانه بیازمایید.`;
}

function rejectionEvidence(reason: string): string {
  return matchingEvidence(`ساخت پیشنهادی به‌دلیل ${reason} رد شد و ساخت قبلی بازگردانده شد`);
}

const messages: Record<Evidence | 'reading', string> = {
  reading: 'در حال بررسی گزارش تمرین…',
  unverified:
    'شواهد تأیید نشد. خواندن یا اعتبارسنجی گزارش ممکن نشد. گزارش نهایی تمرین نسخه‌دار را پس از پایان موفق تمرین و پاک‌سازی انتخاب کنید.',
  unfinished: 'تمرین بازیابی ناتمام مانده یا ناموفق بوده است. این گزارش بازیابی را تأیید نمی‌کند.',
  mismatch:
    'شواهد با فهرست، نمایه یا مشخصات ساخت‌ها هم‌خوانی ندارد. گزارش مربوط به همین فهرست و نمایه را پیدا کنید و شناسه‌های ساخت را با مرجع معتبر بسنجید.',
  incomplete:
    'پوشش سرویس‌ها در گزارش ناقص است. تمرین را با مجموعهٔ کامل سرویس‌ها در محیط جداگانه تکرار کنید و گزارش نهایی را دوباره انتخاب کنید.',
  planned: matchingEvidence(
    'ساخت پیشنهادی بررسی سلامت را گذراند و در بازگشت برنامه‌ریزی‌شده، ساخت قبلی بازگردانده شد',
  ),
  misrouted: rejectionEvidence('خطای مسیر پاداش'),
  exposed: rejectionEvidence('باز بودن غیرمجاز مسیر انبارها'),
  '503': rejectionEvidence('پاسخ ۵۰۳ در بررسی سلامت'),
};

function pinError(label: string, comparison: PinComparison | null): string | undefined {
  if (comparison === 'invalid')
    return `شناسهٔ ${label} باید دقیقاً ۶۴ نویسه از ارقام انگلیسی 0 تا 9 و حروف کوچک a تا f باشد.`;
  if (comparison === 'mismatch')
    return `شناسهٔ مورد انتظار با شناسهٔ ${label} در گزارش هم‌خوان نیست. سوابق ساخت و گزارش تمرین را بررسی کنید.`;
  return undefined;
}

const sectionLabels: Record<EvidenceSection, string> = {
  drill: 'فهرست پایگاه‌های دادهٔ تمرین',
  recovery: 'بخش بازیابی',
  restart: 'پیشنهاد راه‌اندازی دوباره',
};

const ownerLabels: Record<TransactionOwner, string> = {
  marketplace: 'بازارگاه',
  procurement: 'تدارکات',
  economic: 'مالی',
};

function OwnerWarning({ owners }: { owners: readonly TransactionOwner[] }): ReactElement {
  return (
    <Alert
      tone="warning"
      title="نمایهٔ فعال برای تمرین بازیابی کامل نیست"
      actions={
        <ButtonLink tone="secondary" href="#province-configuration">
          بازگشت به پیکربندی استان
        </ButtonLink>
      }
    >
      <p>این سرویس‌ها برای بررسی تراکنش‌ها لازم‌اند و در نمایهٔ فعال نیستند.</p>
      <p className="font-semibold">{owners.map((owner) => ownerLabels[owner]).join('، ')}</p>
      <p className="mt-2">
        در «بررسی تغییر ماژول‌ها»، پیش‌نویس را برای سفارش مستقیم قطعات، تجمیع تقاضاها و استعلام
        محرمانهٔ قیمت بازبینی کنید.
      </p>
      <p>
        پس از فعال شدن نمایهٔ جدید، صفحه را دوباره بارگذاری کنید و فهرست پشتیبان و گزارش نهایی تمرین
        تازه را برای همان نمایه انتخاب کنید.
      </p>
    </Alert>
  );
}

function Findings({ result }: { result: Result }): ReactElement | null {
  if (!result) return null;
  switch (result.kind) {
    case 'reading':
      return <p>در حال بررسی فهرست‌ها…</p>;
    case 'unreadable':
      return <p>خواندن فایل‌ها ممکن نشد. دوباره انتخاب کنید.</p>;
    case 'invalid':
      return (
        <p>
          دو فهرست معتبر یا فقط فهرست پشتیبان را از نوع JSON انتخاب کنید. حجم هر فایل باید حداکثر ۶۴
          کیلوبایت باشد. موارد تکراری یا خارج از پیکربندی پذیرفته نمی‌شوند.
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
    case 'dump':
      return (
        <p>
          فهرست پشتیبان شامل {fa.format(result.count)} سرویس و {fa.format(result.bytes)} بایت است.
          فهرست بازیابی بررسی نشده است.
        </p>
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

interface Props {
  services: readonly BackupTarget[];
  source: string;
}

export function ProvinceBackup(props: Props): ReactElement {
  const key = JSON.stringify([props.source, props.services.map(databaseName)]);
  return <BackupView key={key} {...props} />;
}

function BackupView({ services, source }: Props): ReactElement {
  const hint = useId();
  const ownerHint = useId();
  const picker = useId();
  const label = useId();
  const replacementHint = useId();
  const reportHint = useId();
  const reportPicker = useId();
  const reportLabel = useId();
  const ticket = useRef(0);
  const control = useRef<HTMLInputElement>(null);
  const [{ result, pair }, setSelection] = useState<{ result: Result; pair: InventoryPair }>({
    result: null,
    pair: {},
  });
  const [evidence, setEvidence] = useState<ReportResult | null>(null);
  const coverage = result?.kind === 'listed' || result?.kind === 'dump' ? result : null;
  const missingOwners = missingTransactionOwners(services);
  const needsOwners = missingOwners.length > 0;
  const build = evidence && 'selection' in evidence ? evidence : null;
  const pinLabels = {
    previous: 'ساخت قبلی',
    candidate: build?.kind === 'planned' ? 'ساخت جایگزین‌شده' : 'ساخت ردشده',
  };
  const pins = build
    ? pinRoles.map((role) => {
        const label = pinLabels[role];
        const comparison = build.comparisons[role];
        return { role, label, comparison, error: pinError(label, comparison) };
      })
    : [];
  const matches = pins.filter(({ comparison }) => comparison === 'match');

  function comparePin(role: PinRole, value: string): void {
    if (!build || build.selection !== ticket.current) return;
    const compare = role === 'previous' ? build.comparePreviousPin : build.compareCandidatePin;
    const comparison = value ? compare(value) : null;
    setEvidence((current) =>
      current && 'selection' in current && current.selection === build.selection
        ? { ...current, comparisons: { ...current.comparisons, [role]: comparison } }
        : current,
    );
  }

  function reset(): void {
    ticket.current++;
    setSelection({ result: null, pair: {} });
    setEvidence(null);
  }
  async function select(
    event: ChangeEvent<HTMLInputElement>,
    keep?: keyof InventoryPair,
  ): Promise<void> {
    const current = ++ticket.current;
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    const retained = keep && pair[keep];
    const pending = keep ? { [keep]: retained } : {};
    setEvidence(null);
    setSelection({ result: { kind: 'reading' }, pair: pending });
    try {
      const next = await inspectFiles(files, source, services, retained);
      if (current === ticket.current) setSelection(next);
    } catch {
      if (current === ticket.current)
        setSelection({ result: { kind: 'unreadable' }, pair: pending });
    }
  }

  async function selectReport(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const current = ++ticket.current;
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    const [file] = files;
    if (!coverage?.manifestHash || files.length !== 1 || !file.size || file.size > MAX_LIST_BYTES) {
      setEvidence({ kind: 'unverified' });
      return;
    }
    setEvidence({ kind: 'reading' });
    try {
      const raw = await file.text();
      if (current !== ticket.current) return;
      const inspection = inspectDrillDetails(raw, coverage.manifestHash, source, services);
      setEvidence(
        'comparePreviousPin' in inspection
          ? { ...inspection, selection: current, comparisons: { previous: null, candidate: null } }
          : inspection,
      );
    } catch {
      if (current === ticket.current) setEvidence({ kind: 'unverified' });
    }
  }

  return (
    <details
      dir="rtl"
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
        {needsOwners && (
          <div id={ownerHint}>
            <OwnerWarning owners={missingOwners} />
          </div>
        )}
        <p id={hint} className="text-content-muted">
          دو فهرست بازیابی و پشتیبان را هم‌زمان انتخاب کنید. برای بررسی گزارش تمرین، فهرست پشتیبان
          به‌تنهایی کافی است. بررسی فایل‌های JSON در همین مرورگر انجام می‌شود. فایل‌ها و نام آن‌ها
          به سرور فرستاده نمی‌شوند.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor={picker} className={pickerStyle}>
            <Files size={17} aria-hidden />
            <span id={label}>انتخاب دو فهرست</span>
            <span>یا فقط فهرست پشتیبان</span>
            <input
              id={picker}
              aria-labelledby={label}
              ref={control}
              type="file"
              multiple
              accept=".json,application/json"
              aria-describedby={needsOwners ? `${ownerHint} ${hint}` : hint}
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
        {(pair.dumps || pair.targets) && (
          <div className="space-y-2">
            <p id={replacementHint} className="text-content-muted">
              {!pair.targets && 'فهرست پشتیبان در این صفحه نگه داشته شد. '}
              {!pair.dumps && 'فهرست بازیابی در این صفحه نگه داشته شد. '}
              با جایگزینی یک فایل JSON، فهرست دیگر حفظ می‌شود و هر دو دوباره بررسی می‌شوند. برای
              بررسی شواهد، گزارش تمرین را دوباره انتخاب کنید و شناسه‌های هر دو ساخت را دوباره
              بسنجید.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              {replacements.map(({ keep, label }) => {
                if (!pair[keep]) return null;
                const id = `${picker}-${keep}`;
                return (
                  <label key={keep} htmlFor={id} className={pickerStyle}>
                    <Files size={17} aria-hidden />
                    <span id={`${id}-label`}>{label}</span>
                    <input
                      id={id}
                      type="file"
                      accept=".json,application/json"
                      aria-labelledby={`${id}-label`}
                      aria-describedby={
                        needsOwners ? `${ownerHint} ${replacementHint}` : replacementHint
                      }
                      className="sr-only"
                      onChange={(event) => select(event, keep)}
                    />
                  </label>
                );
              })}
            </div>
          </div>
        )}
        <div role="status" aria-atomic="true" className="break-words">
          <Findings result={result} />
          {coverage && !coverage.manifestHash && (
            <p>
              محاسبهٔ اثر انگشت فهرست ممکن نشد. برای بررسی گزارش، فایل اصلی را در مرورگری با
              پشتیبانی از محاسبهٔ هش و روی اتصال امن انتخاب کنید.
            </p>
          )}
        </div>
        {coverage?.manifestHash && (
          <div className="space-y-2 border-t border-border pt-3">
            <p className="font-semibold">شواهد تمرین بازیابی و بازگشت</p>
            <p id={reportHint} className="text-content-muted">
              گزارش نهایی تمرین با داده‌های ساختگی را در قالب JSON تا ۶۴ کیلوبایت انتخاب کنید. این
              مقایسه اصالت یا تازگی گزارش، سلامت پشتیبان یا بازیابی واقعی پایگاه داده را تأیید
              نمی‌کند.
            </p>
            <label htmlFor={reportPicker} className={pickerStyle}>
              <Files size={17} aria-hidden />
              <span id={reportLabel}>انتخاب گزارش تمرین</span>
              <input
                id={reportPicker}
                type="file"
                accept=".json,application/json"
                aria-labelledby={reportLabel}
                aria-describedby={needsOwners ? `${ownerHint} ${reportHint}` : reportHint}
                className="sr-only"
                onChange={selectReport}
              />
            </label>
            {build && (
              <div key={build.selection} className="space-y-3">
                <p className="text-content-muted">
                  شناسهٔ هر ساخت جداگانه و فقط در همین مرورگر بررسی می‌شود. از یک نسخهٔ کد می‌توان
                  چند خروجی متفاوت ساخت.
                </p>
                {pins.map(({ role, label, error }) => (
                  <Field
                    key={role}
                    label={`شناسهٔ مورد انتظار ${label}`}
                    hint={`اثر انگشت ۶۴ کاراکتری ${label} را از گزارش معتبر همان ساخت وارد کنید.`}
                    error={error}
                  >
                    {(field) => (
                      <input
                        {...field}
                        className={`${controlClassName} [-webkit-text-security:disc]`}
                        dir="ltr"
                        autoComplete="off"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        onChange={(event) => comparePin(role, event.currentTarget.value)}
                      />
                    )}
                  </Field>
                ))}
              </div>
            )}
            <div role="status" aria-atomic="true" className="space-y-1 break-words">
              {evidence && !pins.some(({ error }) => error) && (
                <p>
                  {evidence.kind === 'incomplete' && evidence.missingOwners.length > 0
                    ? 'پوشش سرویس‌ها در گزارش ناقص است. تا زمانی که نمایهٔ فعال سرویس‌های لازم را نداشته باشد، انتخاب گزارش دیگری کافی نیست.'
                    : messages[evidence.kind]}
                </p>
              )}
              {evidence?.kind === 'unfinished' && (
                <ol
                  aria-label="مراحل تکرار تمرین بازیابی"
                  className="list-inside list-decimal space-y-1"
                >
                  <li>
                    محیط تمرین را آفلاین نگه دارید و از توقف تمرین و پاک‌سازی کامل آن مطمئن شوید.
                  </li>
                  <li>
                    {needsOwners
                      ? 'پس از تکمیل نمایهٔ فعال، با فهرست پشتیبان تازه'
                      : 'با فهرست پشتیبان انتخاب‌شده'}{' '}
                    و بایگانی‌های اصلی آن، تمرین را برای همهٔ پایگاه‌های داده از ابتدا در محیطی
                    جداگانه و خالی تکرار کنید.
                  </li>
                  <li>پس از موفقیت تمرین و پاک‌سازی، گزارش نهایی جدید را انتخاب کنید.</li>
                </ol>
              )}
              {pins.map(({ role, label, comparison }) =>
                comparison === null ? <p key={role}>شناسهٔ {label} هنوز بررسی نشده است.</p> : null,
              )}
              {matches.length > 0 && (
                <p>
                  {matches
                    .map(({ label }) => `شناسهٔ ${label} با شناسهٔ مورد انتظار هم‌خوان است.`)
                    .join(' ')}{' '}
                  این تطبیق فقط به تمرین آفلاین مربوط است و بازیابی در محیط عملیاتی را تأیید
                  نمی‌کند.
                </p>
              )}
              {evidence?.kind === 'incomplete' && evidence.missing.length > 0 && (
                <ul aria-label="سرویس‌های دارای شواهد ناقص" className="list-inside list-disc">
                  {evidence.missing.map(({ label, sections }) => (
                    <li key={label}>
                      {label} در {sections.map((section) => sectionLabels[section]).join(' و ')} ثبت
                      نشده است.
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>
    </details>
  );
}
