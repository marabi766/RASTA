'use client';

import { CheckCircle2, Files, RotateCcw, ShieldCheck } from 'lucide-react';
import {
  Fragment,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Alert, Button, ButtonLink, controlClassName, Field } from '@/ui';
import {
  databaseName,
  inspectFiles,
  MAX_LIST_BYTES,
  type BackupTarget,
  type InventoryPair,
} from './province-backup';
import {
  compareTargetFile,
  inspectDrillDetails,
  inspectStandaloneRollback,
  missingTransactionOwners,
  type DrillInspection,
  type Evidence,
  type EvidenceSection,
  type MatchedDrill,
  type PinComparison,
  type StandaloneRollback,
  type TransactionOwner,
} from './province-drill';

const fa = new Intl.NumberFormat('fa-IR');
type Result = Awaited<ReturnType<typeof inspectFiles>>['result'] | { kind: 'reading' } | null;
const replacements = [
  { keep: 'dumps', label: 'جایگزینی فهرست بازیابی' },
  { keep: 'targets', label: 'جایگزینی فهرست پشتیبان' },
] as const;
type ComparisonKey = Exclude<keyof MatchedDrill, 'kind'>;
type ComparisonField = {
  key: ComparisonKey;
  check: MatchedDrill['comparePreviousPin'];
  label: string;
  hint: string;
  subject: string;
  match: string;
  mismatch: string;
};
type Selection = {
  selection: number;
  comparisons: Partial<Record<ComparisonKey, PinComparison | null>>;
};
type TargetReview = { selection: number; result: PinComparison | 'reading' };
type ReportResult<T> = { kind: 'reading' | 'unverified' } | (T & Selection);
type ReviewProps = {
  build: ((MatchedDrill | StandaloneRollback) & Selection) | null;
  compare: (field: ComparisonField, value: string) => void;
};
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

function buildPinField(
  build: MatchedDrill | StandaloneRollback,
  key: 'comparePreviousPin' | 'compareCandidatePin',
  label: string,
): ComparisonField {
  return {
    key,
    check: build[key],
    label: `شناسهٔ مورد انتظار ${label}`,
    hint: `اثر انگشت ۶۴ کاراکتری ${label} را از گزارش معتبر همان ساخت وارد کنید.`,
    subject: `شناسهٔ ${label}`,
    match: `شناسهٔ ${label} با شناسهٔ مورد انتظار هم‌خوان است.`,
    mismatch: `شناسهٔ مورد انتظار با شناسهٔ ${label} در گزارش هم‌خوان نیست. سوابق ساخت و گزارش تمرین را بررسی کنید.`,
  };
}

function comparisonError(
  field: ComparisonField,
  comparison: PinComparison | null,
): string | undefined {
  if (comparison === 'invalid')
    return `${field.subject} باید دقیقاً ۶۴ نویسه از ارقام انگلیسی 0 تا 9 و حروف کوچک a تا f باشد.`;
  if (comparison === 'mismatch') return field.mismatch;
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
  return (
    <Fragment key={key}>
      <BackupView {...props} />
      <StandaloneReview />
    </Fragment>
  );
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
  const coverage = result?.kind === 'listed' || result?.kind === 'dump' ? result : null;
  const missingOwners = missingTransactionOwners(services);
  const needsOwners = missingOwners.length > 0;
  const { evidence, selectReport, resetReport, review } = useReport<DrillInspection>((raw) =>
    coverage?.manifestHash
      ? inspectDrillDetails(raw, coverage.manifestHash, source, services)
      : { kind: 'unverified' },
  );

  function reset(): void {
    ticket.current++;
    setSelection({ result: null, pair: {} });
    resetReport();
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
    resetReport();
    setSelection({ result: { kind: 'reading' }, pair: pending });
    try {
      const next = await inspectFiles(files, source, services, retained);
      if (current === ticket.current) setSelection(next);
    } catch {
      if (current === ticket.current)
        setSelection({ result: { kind: 'unreadable' }, pair: pending });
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
              بررسی شواهد، گزارش تمرین را دوباره انتخاب کنید و شناسه‌های هر دو ساخت و اثر انگشت
              نمایهٔ مقصد را دوباره بسنجید.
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
            <ReportReview {...review}>
              {evidence && !('comparePreviousPin' in evidence) && (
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
            </ReportReview>
          </div>
        )}
      </div>
    </details>
  );
}

function selectedBuild(
  evidence: ReportResult<DrillInspection | StandaloneRollback> | null,
): ReviewProps['build'] {
  return evidence && 'comparePreviousPin' in evidence ? evidence : null;
}

function useReport<T extends DrillInspection | StandaloneRollback>(
  inspect: (raw: string) => T,
): {
  evidence: ReportResult<T> | null;
  review: ReviewProps;
  selectReport: (event: ChangeEvent<HTMLInputElement>) => Promise<void>;
  resetReport: () => void;
} {
  const ticket = useRef(0);
  const [evidence, setEvidence] = useState<ReportResult<T> | null>(null);
  const build = selectedBuild(evidence);

  function compare({ key, check }: ComparisonField, value: string): void {
    if (!build || build.selection !== ticket.current) return;
    const comparison = value ? check(value) : null;
    setEvidence((current) =>
      current && 'selection' in current && current.selection === build.selection
        ? { ...current, comparisons: { ...current.comparisons, [key]: comparison } }
        : current,
    );
  }

  function resetReport(): void {
    ticket.current++;
    setEvidence(null);
  }

  async function selectReport(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    const current = ++ticket.current;
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    const [file] = files;
    if (files.length !== 1 || !file.size || file.size > MAX_LIST_BYTES) {
      setEvidence({ kind: 'unverified' });
      return;
    }
    setEvidence({ kind: 'reading' });
    try {
      const raw = await file.text();
      if (current !== ticket.current) return;
      setEvidence({ ...inspect(raw), selection: current, comparisons: {} });
    } catch {
      if (current === ticket.current) setEvidence({ kind: 'unverified' });
    }
  }

  return { evidence, selectReport, resetReport, review: { build, compare } };
}

const standaloneMessages: Record<StandaloneRollback['kind'] | 'reading' | 'unverified', string> = {
  reading: 'در حال خواندن گزارش مستقل…',
  unverified:
    'گزارش مستقل قابل بررسی نیست. یک خروجی کامل و بدون تغییر از تمرین بازگشت یا رد ساخت را انتخاب کنید.',
  'offline-rollback':
    'طبق گزارش مستقل، بازگشت برنامه‌ریزی‌شده به ساخت قبلی انجام شد و دو مستأجر آزمایشی دوباره بررسی شدند.',
  'offline-recovery':
    'طبق گزارش مستقل، ساخت پیشنهادی به‌دلیل خطای مسیر پاداش رد شد. پس از بازگشت به ساخت قبلی، دو مستأجر آزمایشی دوباره بررسی شدند.',
};

function StandaloneReview(): ReactElement {
  const hint = useId();
  const picker = useId();
  const label = useId();
  const control = useRef<HTMLInputElement>(null);
  const { evidence, selectReport, resetReport, review } = useReport(inspectStandaloneRollback);
  return (
    <details
      dir="rtl"
      className="min-w-0 border-t border-border pt-3"
      onToggle={(event) => {
        if (!event.currentTarget.open) resetReport();
      }}
    >
      <summary className="cursor-pointer rounded-md py-1 text-sm font-semibold text-content focus-visible:outline focus-visible:outline-2">
        <span className="inline-flex items-center gap-2 align-middle">
          <RotateCcw size={18} aria-hidden /> بررسی گزارش مستقل بازگشت
        </span>
      </summary>
      <div className="mt-3 space-y-3 text-sm leading-7 text-content">
        <p id={hint} className="text-content-muted">
          برای مرور تمرین با داده‌های ساختگی، خروجی <bdi dir="ltr">offline-rollback</bdi> یا{' '}
          <bdi dir="ltr">offline-recovery</bdi> را در قالب JSON تا ۶۴ کیلوبایت انتخاب کنید. فایل و
          شناسه‌ها فقط در همین مرورگر بررسی می‌شوند و به سرور فرستاده نمی‌شوند.
        </p>
        <p className="font-semibold">
          این بررسی اصالت گزارش یا بازیابی پشتیبان استان را تأیید نمی‌کند و مجوز انتشار نیست.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <label htmlFor={picker} className={pickerStyle}>
            <Files size={17} aria-hidden />
            <span id={label}>انتخاب گزارش مستقل بازگشت</span>
            <input
              ref={control}
              id={picker}
              type="file"
              accept=".json,application/json"
              aria-labelledby={label}
              aria-describedby={hint}
              className="sr-only"
              onChange={selectReport}
            />
          </label>
          {evidence && (
            <Button
              tone="secondary"
              type="button"
              onClick={() => {
                resetReport();
                control.current?.focus();
              }}
            >
              <RotateCcw size={16} aria-hidden /> پاک کردن گزارش مستقل
            </Button>
          )}
        </div>
        <ReportReview {...review}>
          {evidence && !('comparePreviousPin' in evidence) && standaloneMessages[evidence.kind]}
        </ReportReview>
      </div>
    </details>
  );
}

function comparisonFields(build: MatchedDrill | StandaloneRollback): ComparisonField[] {
  const candidateLabel =
    build.kind === 'planned' || build.kind === 'offline-rollback'
      ? 'ساخت جایگزین‌شده'
      : 'ساخت ردشده';
  const fields: ComparisonField[] = [
    buildPinField(build, 'comparePreviousPin', 'ساخت قبلی'),
    buildPinField(build, 'compareCandidatePin', candidateLabel),
  ];
  if ('compareCandidateProfileDigest' in build) {
    fields.push({
      key: 'compareCandidateProfileDigest',
      check: build.compareCandidateProfileDigest,
      label: 'اثر انگشت مورد انتظار نمایهٔ مقصد',
      hint: 'فایل تطبیق مقصد را انتخاب کنید یا مقدار ۶۴ نویسه‌ای targetDigest را از فایل تطبیق مقصدِ طرح تأییدشده، مستقل از گزارش تمرین، وارد کنید.',
      subject: 'اثر انگشت نمایهٔ مقصد',
      match: `اثر انگشت نمایهٔ ${candidateLabel} با اثر انگشت نمایهٔ مقصد هم‌خوان است.`,
      mismatch: `اثر انگشت نمایهٔ مقصد با اثر انگشت نمایهٔ ${candidateLabel} در گزارش هم‌خوان نیست. طرح تغییر و گزارش تمرین را بررسی کنید.`,
    });
  }
  return fields;
}

function ReportReview({
  build,
  compare,
  children,
}: ReviewProps & { children: ReactNode }): ReactElement {
  const targetPicker = useId();
  const targetLabel = useId();
  const targetHint = useId();
  const manualTarget = useRef<HTMLInputElement>(null);
  const [targetFile, setTargetFile] = useState<TargetReview | null>(null);
  // Keep the live region mounted, but never reuse a comparison across report selections.
  const fileResult =
    targetFile && targetFile.selection === build?.selection ? targetFile.result : null;

  async function selectTarget(event: ChangeEvent<HTMLInputElement>): Promise<void> {
    if (!build || !('compareCandidateProfileDigest' in build)) return;
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = '';
    if (manualTarget.current) manualTarget.current.value = '';
    const pending: TargetReview = { selection: build.selection, result: 'reading' };
    setTargetFile(pending);
    const result =
      files.length === 1
        ? await compareTargetFile(files[0], build.compareCandidateProfileDigest)
        : 'invalid';
    setTargetFile((current) => (current === pending ? { ...pending, result } : current));
  }
  const standalone = build && !('compareCandidateProfileDigest' in build);
  const checks = build
    ? comparisonFields(build).map((field) => {
        if (field.key === 'compareCandidateProfileDigest' && fileResult) {
          const error =
            fileResult === 'invalid'
              ? 'فایل تطبیق مقصد معتبر نیست. فایل اصلی طرح تأییدشده را انتخاب کنید.'
              : comparisonError(field, fileResult === 'reading' ? null : fileResult);
          return { ...field, comparison: fileResult, error };
        }
        const comparison = build.comparisons[field.key] ?? null;
        return { ...field, comparison, error: comparisonError(field, comparison) };
      })
    : [];
  const matches = checks.filter(({ comparison }) => comparison === 'match');
  return (
    <>
      {build && (
        <div key={build.selection} className="space-y-3">
          <p id={targetHint} className="text-content-muted">
            {standalone
              ? 'شناسه‌های ساخت را از مرجعی مستقل از این گزارش وارد کنید.'
              : 'شناسهٔ هر ساخت و اثر انگشت نمایهٔ مقصد جداگانه و فقط در همین مرورگر بررسی می‌شوند. فایل تطبیق مقصدِ طرح تأییدشده (JSON تا ۴ کیلوبایت) جایگزین اثر انگشت دستی می‌شود.'}{' '}
            از یک نسخهٔ کد می‌توان چند خروجی متفاوت ساخت.
          </p>
          {!standalone && (
            <label htmlFor={targetPicker} className={pickerStyle}>
              <Files size={17} aria-hidden />
              <span id={targetLabel}>انتخاب فایل تطبیق مقصد</span>
              <input
                id={targetPicker}
                aria-labelledby={targetLabel}
                aria-describedby={targetHint}
                className="sr-only"
                type="file"
                accept=".json,application/json"
                onChange={selectTarget}
              />
            </label>
          )}
          {checks.map((check) => (
            <Field
              key={check.key}
              label={standalone ? check.label + ' در تمرین مستقل' : check.label}
              hint={check.hint}
              error={check.error}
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
                  ref={check.key === 'compareCandidateProfileDigest' ? manualTarget : undefined}
                  onChange={(event) => {
                    if (check.key === 'compareCandidateProfileDigest') setTargetFile(null);
                    compare(check, event.currentTarget.value);
                  }}
                />
              )}
            </Field>
          ))}
        </div>
      )}
      <div role="status" aria-atomic="true" className="space-y-1 break-words">
        {children}
        {fileResult === 'reading' && <p>در حال بررسی فایل تطبیق مقصد…</p>}
        {build && fileResult !== 'reading' && !checks.some(({ error }) => error) && (
          <p>{standalone ? standaloneMessages[build.kind] : messages[build.kind]}</p>
        )}
        {checks.map(({ key, subject, comparison }) =>
          comparison === null ? <p key={key}>{subject} هنوز بررسی نشده است.</p> : null,
        )}
        {matches.length > 0 && (
          <p>
            {matches.map(({ match }) => match).join(' ')} این تطبیق فقط به تمرین آفلاین مربوط است و
            بازیابی در محیط عملیاتی را تأیید نمی‌کند.
          </p>
        )}
      </div>
    </>
  );
}
