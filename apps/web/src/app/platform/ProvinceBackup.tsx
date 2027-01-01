'use client';

import { CheckCircle2, Download, Files, RotateCcw, ShieldCheck } from 'lucide-react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from 'react';
import type { ProvinceService } from '@rasta/config';
import { Alert, Button, ButtonLink, controlClassName, Field } from '@/ui';
import {
  compareReview,
  databaseName,
  DESTINATION_LIST_COUNT,
  inspectDestinationLists,
  inspectFiles,
  MAX_DUMP_BYTES,
  MAX_LIST_BYTES,
  readExactBytes,
  recoveryReference,
  restoreDumpEntries,
  standaloneReference,
  verifyDestinationSet,
  verifyDump,
  verifyDumpSet,
  verifyRestoreSet,
  type BackupTarget,
  type DestinationCheck,
  type DestinationInspection,
  type DestinationPartner,
  type DumpCheck,
  type DumpEntry,
  type DumpRepair,
  type DumpSetCheck,
  type Inventory,
  type InventoryPair,
  type RestoreRepair,
  type RestoreSetCheck,
} from './province-backup';
import {
  compareTargetFile,
  inspectDrillDetails,
  inspectStandaloneRollback,
  missingTransactionOwners,
  type BoundDrill,
  type DigestCheck,
  type DrillRecheck,
  type DrillInspection,
  type EvidenceSection,
  type MatchedDrill,
  type PinComparison,
  type StandaloneRollback,
  type TargetFileKind,
  type TransactionOwner,
} from './province-drill';
import { ProvinceDrillComparison } from './ProvinceDrillComparison';

const fa = new Intl.NumberFormat('fa-IR');
type Result = Awaited<ReturnType<typeof inspectFiles>>['result'] | { kind: 'reading' } | null;
type InventoryRead = () => ReturnType<typeof inspectFiles>;
type SourceProfileCheck =
  | { status: Exclude<PinComparison, 'match'> | 'reading' | 'choose-one' }
  | { status: 'unreadable'; file: File }
  | { status: 'match'; reference: string };
const sourceProfileMessages: Record<SourceProfileCheck['status'], string> = {
  reading: 'در حال بررسی نمایهٔ مبدأ…',
  'choose-one': 'فقط یک فایل نمایهٔ مبدأ انتخاب کنید.',
  unreadable:
    'خواندن فایل نمایهٔ مبدأ ممکن نشد. برای خواندن همین فایل دوباره تلاش کنید یا فایل دیگری انتخاب کنید.',
  invalid:
    'خواندن یا بررسی نمایهٔ مبدأ ممکن نشد. اندازه و ساختار فایل JSON را بررسی کنید و فایل اصلی را دوباره انتخاب کنید.',
  mismatch: 'نمایهٔ مبدأ با محدودهٔ مجاز و فهرست پشتیبان هم‌خوان نیست. فایل مبدأ را بررسی کنید.',
  match: 'نمایهٔ مبدأ با محدودهٔ مجاز و فهرست پشتیبان هم‌خوان است.',
};
const replacements = [
  { keep: 'dumps', choose: 'انتخاب فهرست بازیابی', replace: 'جایگزینی فهرست بازیابی' },
  { keep: 'targets', choose: 'انتخاب فهرست پشتیبان', replace: 'جایگزینی فهرست پشتیبان' },
] as const;
type BuildKey = 'comparePreviousPin' | 'compareCandidatePin';
type ComparisonKey = BuildKey | 'compareCandidateProfileDigest';
type DigestComparison = PinComparison | 'matches-other-build';
type BuildReadFailure = { unreadableFile: File };
type BuildRead = { digest: string } | 'invalid' | BuildReadFailure;
type SharedBuildFile = { key: BuildKey; file: File | null; read: Promise<BuildRead> };
type CompareShared = (selection: SharedBuildFile) => void;
type BuildFileComparison =
  Exclude<DigestComparison, 'match'> | 'build-file-match' | BuildReadFailure;
type Comparison =
  | DigestComparison
  | BuildFileComparison
  | 'reading'
  | 'reading-profile'
  | 'invalid-file'
  | 'invalid-profile'
  | null;
type ComparisonField = {
  key: ComparisonKey;
  check: MatchedDrill['comparePreviousPin'];
  checkOtherBuild?: MatchedDrill['comparePreviousPin'];
  label: string;
  hint: string;
  subject: string;
  fileSubject: string;
  match: string;
  mismatch: string;
};
type Selection = {
  selection: number;
  reference: string | null;
  profileBinding?: { rollbackSelection: number; reference: string };
  comparisons: Partial<Record<ComparisonKey, Comparison>>;
  retainedFiles: Partial<Record<ComparisonKey, File>>;
  sharedAttempts?: Partial<Record<ComparisonKey, number>>;
};
type ReportResult<T> =
  | { kind: 'reading' | 'unverified' }
  | { kind: 'unreadable'; file: File; attempt: number }
  | (T & Selection);
type ReviewProps = {
  build: ((MatchedDrill | StandaloneRollback) & Selection) | null;
  compare: (
    field: ComparisonField,
    input: File | string | null,
    kind?: TargetFileKind,
  ) => Promise<void>;
  retry: (() => void) | null;
};
const reviewSuffix = {
  active: '',
  destination: ' در تمرین مقصد',
  standalone: ' در تمرین مستقل',
};
type ReviewScope = keyof typeof reviewSuffix;
const pickerStyle =
  'inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-border px-4 font-medium focus-within:outline focus-within:outline-2 focus-within:outline-offset-2';
const candidateProfileFile = 'فایل نمایهٔ پیشنهادی';

function matchingEvidence(outcome: string): string {
  return `شواهد تمرین با فهرست پشتیبان و نمایهٔ فعال هم‌خوان است. طبق گزارش تمرین، ${outcome}. نسخهٔ کد را با نسخهٔ مورد تأیید بسنجید و بازیابی فایل‌های اصلی را در محیط جداگانه بیازمایید.`;
}

function rejectionOutcome(reason: string): string {
  return `ساخت پیشنهادی به‌دلیل ${reason} رد شد و ساخت قبلی بازگردانده شد`;
}

const outcomes: Record<MatchedDrill['kind'], string> = {
  planned:
    'ساخت پیشنهادی بررسی سلامت را گذراند و در بازگشت برنامه‌ریزی‌شده، ساخت قبلی بازگردانده شد',
  misrouted: rejectionOutcome('خطای مسیر پاداش'),
  exposed: rejectionOutcome('باز بودن غیرمجاز مسیر انبارها'),
  '503': rejectionOutcome('پاسخ ۵۰۳ در بررسی سلامت'),
};

const messages: Record<ReportResult<DrillInspection>['kind'], string> = {
  reading: 'در حال بررسی گزارش تمرین…',
  unreadable:
    'شواهد تأیید نشد. خواندن گزارش تمرین ممکن نشد. فایل انتخاب‌شده فقط در حافظهٔ این صفحه نگه داشته می‌شود.',
  unverified:
    'شواهد تأیید نشد. گزارش نهایی تمرین نسخه‌دار را پس از پایان موفق تمرین و پاک‌سازی انتخاب کنید.',
  unfinished: 'تمرین بازیابی ناتمام مانده یا ناموفق بوده است. این گزارش بازیابی را تأیید نمی‌کند.',
  mismatch:
    'شواهد با فهرست، نمایه یا مشخصات ساخت‌ها هم‌خوانی ندارد. گزارش مربوط به همین فهرست و نمایه را پیدا کنید و شناسه‌های ساخت را با مرجع معتبر بسنجید.',
  incomplete:
    'پوشش سرویس‌ها در گزارش ناقص است. شواهد چند گزارش با هم ترکیب نمی‌شوند. تمرین را برای همهٔ پایگاه‌های داده در محیطی جداگانه و خالی تکرار کنید و یک گزارش نهایی کامل انتخاب کنید.',
  planned: matchingEvidence(outcomes.planned),
  misrouted: matchingEvidence(outcomes.misrouted),
  exposed: matchingEvidence(outcomes.exposed),
  '503': matchingEvidence(outcomes['503']),
};

function candidateBuildLabel(kind: MatchedDrill['kind'] | StandaloneRollback['kind']): string {
  return kind === 'planned' || kind === 'offline-rollback' ? 'ساخت جایگزین‌شده' : 'ساخت ردشده';
}

function buildPinField(build: MatchedDrill | StandaloneRollback, key: BuildKey): ComparisonField {
  const label = key === 'comparePreviousPin' ? 'ساخت قبلی' : candidateBuildLabel(build.kind);
  return {
    key,
    check: build[key],
    checkOtherBuild:
      key === 'comparePreviousPin' ? build.compareCandidatePin : build.comparePreviousPin,
    label: `شناسهٔ مورد انتظار ${label}`,
    hint: `اثر انگشت ۶۴ کاراکتری ${label} را از گزارش معتبر همان ساخت وارد کنید یا فایل چکیدهٔ آن را انتخاب کنید. از گزارش تمرین به‌عنوان منبع استفاده نکنید.`,
    subject: `شناسهٔ ${label}`,
    fileSubject: `فایل چکیدهٔ ${label}`,
    match: `شناسهٔ ${label} با شناسهٔ مورد انتظار هم‌خوان است.`,
    mismatch: `شناسهٔ مورد انتظار با شناسهٔ ${label} در گزارش هم‌خوان نیست. سوابق ساخت و گزارش تمرین را بررسی کنید.`,
  };
}

function compareDigest(field: ComparisonField, value: string): DigestComparison {
  const result = field.check(value);
  return result === 'mismatch' && field.checkOtherBuild?.(value) === 'match'
    ? 'matches-other-build'
    : result;
}

function isBuildReadFailure(value: Comparison | undefined): value is BuildReadFailure {
  return value != null && typeof value === 'object' && 'unreadableFile' in value;
}

function comparisonError(field: ComparisonField, comparison: Comparison): string | undefined {
  if (comparison === 'invalid-profile')
    return 'بررسی فایل نمایهٔ پیشنهادی ممکن نشد. فایل JSON اصلی نمایه را با شناسهٔ استان و فهرست ماژول‌ها انتخاب کنید.';
  if (isBuildReadFailure(comparison))
    return `خواندن ${field.fileSubject} ممکن نشد. فایل انتخاب‌شده فقط در حافظهٔ این صفحه نگه داشته می‌شود.`;
  if (comparison === 'invalid-file')
    return field.key === 'compareCandidateProfileDigest'
      ? 'فایل تطبیق مقصد معتبر نیست. فایل اصلی طرح تأییدشده را انتخاب کنید.'
      : `${field.fileSubject} معتبر نیست. خروجی اصلی ابزار محاسبهٔ چکیدهٔ همان ساخت را انتخاب کنید.`;
  if (comparison === 'invalid')
    return `${field.subject} باید دقیقاً ۶۴ نویسه از ارقام انگلیسی 0 تا 9 و حروف کوچک a تا f باشد.`;
  if (comparison === 'mismatch' || comparison === 'matches-other-build') return field.mismatch;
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
    case 'waiting':
      return <p>برای مقایسه، فهرست دیگر را هم انتخاب کنید.</p>;
    case 'unreadable':
      return <p>خواندن فایل‌ها ممکن نشد. می‌توانید فایل‌ها را دوباره انتخاب کنید.</p>;
    case 'invalid':
      return (
        <p>
          دو فهرست معتبر را با هم یا جداگانه از نوع JSON انتخاب کنید. حجم هر فایل باید حداکثر ۶۴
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

const dumpReadFailure = 'خواندن فایل یا محاسبهٔ اثر انگشت ممکن نشد.';
const dumpMessages: Record<DumpCheck | 'reading' | 'choose-one' | 'name-mismatch', string> = {
  reading: 'در حال بررسی فایل پشتیبان…',
  'choose-one': 'فقط یک فایل پشتیبان انتخاب کنید.',
  'name-mismatch': 'نام فایل با سرویس مشخص‌شده هم‌خوان نیست. فایل اصلی همان سرویس را انتخاب کنید.',
  match: 'اندازه و اثر انگشت فایل با فهرست پشتیبان این سرویس هم‌خوان است.',
  'size-mismatch': 'اندازهٔ فایل با اندازهٔ ثبت‌شده برای این سرویس هم‌خوان نیست.',
  'hash-mismatch': 'اندازهٔ فایل یکسان است، اما اثر انگشت آن با فهرست پشتیبان هم‌خوان نیست.',
  unsupported:
    'اندازهٔ فایل برای بررسی در مرورگر پشتیبانی نمی‌شود. فایل را در محیط جداگانه بررسی کنید.',
  unreadable: `${dumpReadFailure} فایل را دوباره انتخاب کنید.`,
};

const reviewOnly =
  'این چک‌لیست فقط برای بازبینی شواهد تمرین آفلاین است و مجوز بازیابی، راه‌اندازی یا استقرار نیست.';
const sourceReferenceLabel = 'شناسهٔ تطبیق فایل نمایهٔ مبدأ با فهرست پشتیبان (SHA-256)';

const reviewCopy = {
  rollback: {
    label: 'انتخاب گزارش قبلی تطبیق بازگشت',
    retryLabel: 'تلاش دوباره برای خواندن گزارش تطبیق بازگشت',
    hint: 'پس از تطبیق نمایهٔ مبدأ با فهرست پشتیبان و تطبیق نمایهٔ پیشنهادی و چکیده‌های هر دو ساخت با هر دو گزارش، فایل متنی تطبیق بازگشت را بدون ویرایش انتخاب کنید. اگر گزارش قبلی شامل تطبیق پشتیبان‌هاست، ابتدا همان فایل‌های لازم برای بازیابی را دوباره بررسی کنید.',
    messages: {
      reading: 'در حال تطبیق گزارش قبلی بازگشت…',
      'choose-one': 'فقط یک فایل گزارش تطبیق بازگشت انتخاب کنید.',
      unreadable: 'خواندن گزارش تطبیق بازگشت ممکن نشد.',
      mismatch:
        'گزارش قبلی تطبیق بازگشت با شواهد فعلی یکسان نیست. هر دو فهرست، گزارش‌های اصلی، فایل‌های نمایهٔ مبدأ و پیشنهادی و فایل‌های چکیدهٔ همان دو ساخت را بررسی کنید. وضعیت تطبیق فایل‌های لازم برای بازیابی هم باید یکسان باشد.',
      match:
        'تمام محتوای گزارش قبلی تطبیق بازگشت با نتیجهٔ فعلی یکسان است. این تطبیق اصالت یا تازگی شواهد و آمادگی بازیابی را ثابت نمی‌کند.',
    },
  },
  checklist: {
    label: 'انتخاب چک‌لیست قبلی',
    retryLabel: 'تلاش دوباره برای خواندن چک‌لیست قبلی',
    hint: 'پس از بررسی دوبارهٔ شواهد، فایل متنی چک‌لیست قبلی را بدون ویرایش انتخاب کنید.',
    messages: {
      reading: 'در حال تطبیق چک‌لیست قبلی…',
      'choose-one': 'فقط یک فایل چک‌لیست انتخاب کنید.',
      unreadable: 'خواندن چک‌لیست ممکن نشد.',
      mismatch:
        'چک‌لیست قبلی با چک‌لیست این بررسی یکسان نیست. ادامه ندهید و فایل اصلی و شواهد همان تمرین را بررسی کنید.',
      match:
        'تمام محتوای چک‌لیست قبلی با چک‌لیست این بررسی یکسان است. این تطبیق اصالت یا تازگی شواهد و آمادگی برای بازیابی را ثابت نمی‌کند.',
    },
  },
  destination: {
    label: 'انتخاب گزارش قبلی تطبیق پشتیبان مقصد',
    retryLabel: 'تلاش دوباره برای خواندن گزارش تطبیق پشتیبان مقصد',
    hint: 'برای مقایسه با طرح بازگشت، فهرست و فایل‌های پشتیبان بررسی‌شدهٔ مقصد، گزارش متنی قبلی را بدون ویرایش انتخاب کنید.',
    messages: {
      reading: 'در حال تطبیق گزارش قبلی پشتیبان مقصد…',
      'choose-one': 'فقط یک فایل گزارش تطبیق پشتیبان مقصد انتخاب کنید.',
      unreadable: 'خواندن گزارش تطبیق پشتیبان مقصد ممکن نشد.',
      mismatch:
        'گزارش قبلی با گزارش تطبیق فعلی پشتیبان مقصد یکسان نیست. طرح بازگشت، فهرست و فایل‌های پشتیبان مقصد را دوباره بررسی کنید.',
      match:
        'تمام محتوای گزارش قبلی با گزارش تطبیق فعلی پشتیبان مقصد یکسان است. این تطبیق اصالت یا تازگی شواهد و آمادگی برای بازیابی را ثابت نمی‌کند.',
    },
  },
  reversePlan: {
    label: 'انتخاب فایل دریافتی طرح بازگشت',
    retryLabel: 'تلاش دوباره برای خواندن فایل طرح بازگشت',
    hint: 'برای ادامهٔ تمرین مقصد، فایل JSON طرح بازگشت را که دریافت کرده‌اید بدون ویرایش انتخاب کنید.',
    messages: {
      reading: 'در حال تطبیق فایل طرح بازگشت…',
      'choose-one': 'فقط یک فایل طرح بازگشت انتخاب کنید.',
      unreadable: 'خواندن فایل طرح بازگشت ممکن نشد.',
      mismatch:
        'فایل انتخابی با طرح بازگشت این بررسی یکسان نیست. مبدأ و مقصد را بررسی کنید و فایل اصلی همین طرح را انتخاب کنید.',
      match:
        'فایل انتخابی بایت‌به‌بایت با طرح بازگشت این بررسی یکسان است. این تطبیق مجوز بازیابی نیست.',
    },
  },
  destinationDrill: {
    label: 'انتخاب سابقهٔ قبلی تمرین بازیابی مقصد',
    retryLabel: 'تلاش دوباره برای خواندن سابقهٔ تمرین مقصد',
    hint: 'برای مقایسه با بررسی فعلی، فایل متنی سابقهٔ تمرین مقصد را بدون ویرایش انتخاب کنید.',
    messages: {
      reading: 'در حال تطبیق سابقهٔ تمرین مقصد…',
      'choose-one': 'فقط یک فایل سابقهٔ تمرین مقصد انتخاب کنید.',
      unreadable: 'خواندن سابقهٔ تمرین مقصد ممکن نشد.',
      mismatch:
        'سابقهٔ قبلی تمرین مقصد با بررسی فعلی یکسان نیست. طرح، فهرست‌ها، پشتیبان‌ها، گزارش تمرین و شناسه‌های هر دو ساخت را دوباره بررسی کنید.',
      match:
        'تمام محتوای سابقهٔ قبلی تمرین مقصد با بررسی محلی فعلی یکسان است. این تطبیق اصالت یا تازگی شواهد را ثابت نمی‌کند.',
    },
  },
};

type ReviewRead =
  | { kind: 'reading' | 'choose-one' | 'match' | 'mismatch' }
  | { kind: 'unreadable'; file: File; attempt: number };

function ReviewImport({
  contents,
  scope,
  children,
}: {
  contents: string;
  scope: keyof typeof reviewCopy;
  children?: ReactNode;
}): ReactElement {
  const { label, hint, messages, retryLabel } = reviewCopy[scope];
  const picker = useId();
  const control = useRef<HTMLInputElement>(null);
  const ticket = useRef(0);
  const [review, setReview] = useState<ReviewRead | null>(null);
  const status = review?.kind;

  useEffect(
    () => () => {
      ticket.current++;
    },
    [],
  );

  async function readReview(file: File | undefined): Promise<void> {
    const current = ++ticket.current;
    if (!file) return setReview({ kind: 'choose-one' });
    setReview({ kind: 'reading' });
    const kind = await compareReview(file, contents);
    if (current !== ticket.current) return;
    setReview(kind === 'unreadable' ? { kind, file, attempt: current } : { kind });
  }

  function retryReview(): void {
    if (review?.kind !== 'unreadable' || review.attempt !== ticket.current) return;
    control.current?.focus();
    void readReview(review.file);
  }

  return (
    <div className="w-full space-y-2">
      <p id={picker + '-hint'}>
        {hint} تمام محتوای فایل در همین مرورگر مقایسه می‌شود و به سرور فرستاده نمی‌شود.
      </p>
      <label htmlFor={picker} className={pickerStyle}>
        <Files size={17} aria-hidden />
        <span id={picker + '-label'}>{label}</span>
        <input
          ref={control}
          id={picker}
          type="file"
          accept={scope === 'reversePlan' ? '.json,application/json' : '.txt,text/plain'}
          aria-labelledby={picker + '-label'}
          aria-describedby={`${picker}-hint ${picker}-status`}
          aria-invalid={status === 'mismatch' || status === 'unreadable' || status === 'choose-one'}
          className="sr-only"
          onChange={(event) => void readReview(takeFiles(event.currentTarget, 1)[0])}
        />
      </label>
      <p role="status" id={picker + '-status'} aria-atomic="true">
        {status && messages[status]}
        {status === 'unreadable' &&
          ' برای خواندن همین فایل دوباره تلاش کنید یا فایل دیگری انتخاب کنید.'}
      </p>
      {status === 'unreadable' && (
        <Button
          type="button"
          tone="secondary"
          onClick={retryReview}
          aria-describedby={picker + '-status'}
        >
          <RotateCcw size={16} aria-hidden /> {retryLabel}
        </Button>
      )}
      {status === 'match' && children}
    </div>
  );
}

function RecoveryChecklist({
  drill: { kind, reference, comparisons },
  count,
  sourceReference,
  complete,
}: {
  drill: MatchedDrill & Selection;
  count: number | null;
  sourceReference: string | null;
  complete: boolean;
}): ReactElement {
  const hint = useId();
  const pending: string[] = [];
  if (count === null) pending.push('فهرست بازیابی همین بسته را هم انتخاب کنید.');
  else if (!reference)
    pending.push(
      'شناسهٔ بسته محاسبه نشد. هر دو فهرست و گزارش اصلی را با کدگذاری UTF-8 دوباره انتخاب کنید.',
    );
  if (!sourceReference) pending.push('فایل نمایهٔ مبدأ را با فهرست پشتیبان تطبیق دهید.');
  if (!complete) pending.push('یکپارچگی مجموعهٔ کامل فایل‌های پشتیبان را بررسی کنید.');
  if (comparisons.comparePreviousPin !== 'build-file-match')
    pending.push('با انتخاب فایل چکیده، شناسهٔ ساخت قبلی را تطبیق دهید.');
  if (comparisons.compareCandidatePin !== 'build-file-match')
    pending.push(`با انتخاب فایل چکیده، شناسهٔ ${candidateBuildLabel(kind)} را تطبیق دهید.`);
  if (comparisons.compareCandidateProfileDigest !== 'match')
    pending.push('اثر انگشت نمایهٔ مقصد را تطبیق دهید.');
  if (pending.length || count === null || !reference || !sourceReference)
    return (
      <div role="status" className="space-y-1">
        <p className="font-semibold">موارد باقی‌مانده برای دریافت یا تطبیق چک‌لیست بازبینی</p>
        <ul className="list-inside list-disc">
          {pending.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    );

  // Only closed outcome text, a verified count and opaque references leave the page.
  const contents = [
    'چک‌لیست بازبینی بازیابی رستا — نسخهٔ ۳',
    reviewOnly,
    'شناسهٔ بسته برای مقایسه پس از بررسی دوبارهٔ همین فایل‌ها (SHA-256)',
    reference,
    sourceReferenceLabel,
    sourceReference,
    '',
    'تطبیق‌های محلی',
    `هر دو فهرست با نمایهٔ فعال و هر ${fa.format(count)} پایگاه داده هم‌خوان‌اند. اندازه و اثر انگشت SHA-256 همهٔ فایل‌های پشتیبان با فهرست مطابقت دارد.`,
    `فایل‌های چکیدهٔ ساخت قبلی و ${candidateBuildLabel(kind)} با شناسه‌های متناظر در گزارش تمرین مطابقت دارند.`,
    'اثر انگشت نمایهٔ مقصد با مقدار گزارش تمرین مطابقت دارد.',
    '',
    'طبق گزارش تمرین با داده‌های ساختگی',
    'پوشش پایگاه‌های داده در تمرین، بازگشت و فهرست بازیابی پیش از راه‌اندازی کامل است. پاک‌سازی پایان یافته است.',
    'مسیرهای سفارش مستقیم قطعه، تقاضای گروهی و استعلام محرمانه در ساخت قبلی بررسی شده‌اند.',
    outcomes[kind] + '.',
    '',
    'موارد باز پیش از ادامه',
    '□ هنگام ادامه، هر دو فهرست، گزارش، فایل‌های پشتیبان، هر دو فایل چکیدهٔ ساخت و نمایهٔ مقصد را دوباره بررسی کنید. اگر شناسهٔ بسته متفاوت است، ادامه ندهید.',
    '□ همان فایل نمایهٔ مبدأ را بدون تغییر انتخاب کنید. اگر شناسهٔ تطبیق آن با فهرست پشتیبان متفاوت است، ادامه ندهید.',
    ...(kind === 'planned'
      ? []
      : ['□ ساخت ردشده را به کار نبرید. پس از رفع علت رد، تمرین را تکرار کنید.']),
    '□ اصالت و تازگی فایل‌ها، نسخهٔ کد و مجوزها را با سوابق مستقل بررسی کنید.',
    '□ سازگاری ساخت قبلی با داده‌های جاری را بررسی کنید. پشتیبان قدیمی را روی داده‌های جاری ننویسید.',
    '□ بازیابی همهٔ فایل‌های اصلی را در محیط جداگانه و خالی بیازمایید. پیشنهاد راه‌اندازی فقط برای ساخت قبلی در همان محیط تمرین است.',
    '□ نتیجه را برای تصمیم‌گیری به مسئول مجاز تحویل دهید. بازیابی واقعی در این بررسی انجام نشده است.',
  ].join('\n');
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <p id={hint}>{reviewOnly}</p>
      <p className="break-all text-content-muted">
        شناسهٔ بسته <bdi dir="ltr">{reference}</bdi>
      </p>
      <a
        className="inline-flex min-h-11 items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-bold text-accent-text transition-colors hover:bg-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        href={'data:text/plain;charset=utf-8,' + encodeURIComponent(contents)}
        download="rasta-province-recovery-review.txt"
        aria-describedby={hint}
      >
        <Download size={17} aria-hidden />
        دریافت چک‌لیست بازبینی بازیابی
      </a>
      <ReviewImport key={reference + sourceReference} scope="checklist" contents={contents} />
    </div>
  );
}

type DumpSetStatus = DumpSetCheck | { kind: 'reading'; current?: number };

function dumpSetMessage(status: DumpSetStatus, count: number): string {
  if ('label' in status) return `${status.label} — ${dumpMessages[status.kind]}`;
  switch (status.kind) {
    case 'reading':
      if (status.current === undefined) return 'در حال بررسی مشخصات فایل‌های پشتیبان…';
      return `در حال بررسی فایل ${fa.format(status.current)} از ${fa.format(count)}…`;
    case 'repair': {
      const { index, issue } = status.failed;
      return `ردیف ${fa.format(index + 1)}، ${status.entries[index].label} — ${dumpMessages[issue]}`;
    }
    case 'unbound':
      return 'فهرست پشتیبان تغییر کرده است. مجموعهٔ پشتیبان را دوباره انتخاب کنید.';
    case 'count-mismatch':
      return `دقیقاً ${fa.format(count)} فایل پشتیبان را با هم انتخاب کنید.`;
    case 'duplicate':
      return 'نام فایل تکراری است. برای هر سرویس فقط یک فایل انتخاب کنید.';
    case 'name-mismatch':
      return 'نام فایل‌ها با فهرست پشتیبان هم‌خوان نیست. فایل‌ها را با نام اصلی انتخاب کنید.';
    case 'match':
      return `یکپارچگی مجموعه نسبت به فهرست پشتیبان تأیید شد. اندازه و اثر انگشت هر ${fa.format(count)} فایل هم‌خوان است.`;
  }
}

function takeFiles(input: HTMLInputElement, count: number): File[] {
  const files = input.files?.length === count ? Array.from(input.files) : [];
  input.value = '';
  return files;
}

function SourceProfilePicker({
  check,
  onSelect,
}: {
  check: SourceProfileCheck | undefined;
  onSelect: (file: File | undefined) => Promise<void>;
}): ReactElement {
  const picker = useId();
  const control = useRef<HTMLInputElement>(null);
  const status = check?.status;
  return (
    <div className="space-y-2">
      <p id={picker + '-hint'}>
        پیش از تمرین، فایل نمایهٔ مبدأ را انتخاب کنید. شناسهٔ استان و فهرست ماژول‌ها فقط در همین
        مرورگر با محدودهٔ مجاز و اثر انگشت نمایه در فهرست پشتیبان سنجیده می‌شوند. فایل JSON تا ۴
        کیلوبایت پذیرفته می‌شود. ترتیب ماژول‌ها و فاصله‌گذاری JSON در این سنجش اثری ندارند، اما
        شناسهٔ تطبیق در فایل بازبینی با هر تغییر در فایل نمایه یا فهرست پشتیبان عوض می‌شود.
      </p>
      <label htmlFor={picker} className={pickerStyle}>
        <Files size={17} aria-hidden />
        <span id={picker + '-label'}>انتخاب فایل نمایهٔ مبدأ</span>
        <input
          ref={control}
          id={picker}
          type="file"
          accept=".json,application/json"
          aria-labelledby={picker + '-label'}
          aria-describedby={`${picker}-hint ${picker}-status`}
          aria-invalid={
            status === 'invalid' ||
            status === 'mismatch' ||
            status === 'choose-one' ||
            status === 'unreadable'
          }
          className="sr-only"
          onChange={(event) => void onSelect(takeFiles(event.currentTarget, 1)[0])}
        />
      </label>
      <p role="status" id={picker + '-status'} aria-atomic="true">
        {status && sourceProfileMessages[status]}
      </p>
      {check?.status === 'unreadable' && (
        <Button
          type="button"
          tone="secondary"
          aria-describedby={picker + '-status'}
          onClick={() => {
            control.current?.focus();
            void onSelect(check.file);
          }}
        >
          <RotateCcw size={16} aria-hidden /> تلاش دوباره برای خواندن فایل نمایهٔ مبدأ
        </Button>
      )}
    </div>
  );
}

function DumpPicker({
  label,
  count,
  replacementRow,
  replacementService,
  disabled,
  onSelect,
}: {
  label: string;
  count: number;
  replacementRow?: number;
  replacementService?: string;
  disabled: boolean;
  onSelect: (files: readonly File[]) => Promise<void>;
}): ReactElement {
  const picker = useId();
  const multiple = replacementRow === undefined && replacementService === undefined;
  return (
    <>
      <p id={picker + '-hint'} className="text-content-muted">
        {replacementService !== undefined ? (
          <>
            فقط فایل سرویس <bdi>{replacementService}</bdi> را با نام اصلی از همین بسته انتخاب کنید.
            از فایل‌های منطبق فقط نتیجهٔ بررسی نگه داشته می‌شود و نیازی به انتخاب دوبارهٔ آن‌ها
            نیست.
          </>
        ) : replacementRow === undefined ? (
          <>
            هر {fa.format(count)} فایل <bdi dir="ltr">.dump</bdi> را با نام اصلی و به هر ترتیبی
            انتخاب کنید. اندازه و اثر انگشت <bdi dir="ltr">SHA-256</bdi> فایل‌ها یکی‌یکی در همین
            مرورگر بررسی می‌شود. سقف هر فایل {fa.format(MAX_DUMP_BYTES)} بایت است. این بررسی اصالت
            فهرست را ثابت نمی‌کند و جایگزین آزمایش بازیابی نیست.
          </>
        ) : (
          <>
            فقط فایل ردیف {fa.format(replacementRow)} در <bdi dir="ltr">dump-manifest.json</bdi> را
            با نام اصلی از همین بسته انتخاب کنید. نیازی به انتخاب دوبارهٔ فایل‌های منطبق نیست. پس از
            آخرین جایگزینی، همهٔ فایل‌ها دوباره بررسی می‌شوند.
          </>
        )}
      </p>
      <label htmlFor={picker} className={pickerStyle}>
        <Files size={17} aria-hidden />
        <span id={picker + '-label'}>{label}</span>
        <input
          id={picker}
          type="file"
          multiple={multiple}
          accept=".dump"
          aria-labelledby={picker + '-label'}
          aria-describedby={picker + '-hint'}
          disabled={disabled}
          className="sr-only"
          onChange={(event) => onSelect(takeFiles(event.currentTarget, multiple ? count : 1))}
        />
      </label>
    </>
  );
}

function restoreDumpMatch(count: number): string {
  return `اندازه و اثر انگشت هر ${fa.format(count)} فایل لازم برای بازیابی با فهرست پشتیبان تمرین محلی هم‌خوان است.`;
}

function restoreDumpError(
  result: Exclude<RestoreSetCheck, { kind: 'linked' }>,
  count: number,
): string {
  if (result.kind === 'unbound')
    return 'محاسبهٔ شناسهٔ تطبیق پشتیبان‌ها ممکن نشد. فایل‌ها را دوباره انتخاب کنید.';
  if (result.kind === 'repair') {
    const { index, issue } = result.failed;
    return `${result.entries[index].label} — ${dumpMessages[issue]}`;
  }
  return dumpSetMessage(result, count);
}

type RollbackReviewProps = {
  drill: MatchedDrill & Selection;
  rollback: StandaloneRollback & Selection;
  sourceReference: string | null;
};

export function RollbackReview({
  entries,
  ...review
}: RollbackReviewProps & { enabled: boolean; entries: readonly DumpEntry[] }): ReactElement {
  const { drill, rollback } = review;
  const targets = useMemo(
    () => restoreDumpEntries(entries, drill.requiredRestores),
    [entries, drill.requiredRestores],
  );

  // Reset pending reads and verified rows together on either report selection
  // or a changed manifest. Build and profile checks can temporarily hide the UI.
  return (
    <RollbackDumpReview
      key={JSON.stringify([
        drill.selection,
        drill.reference,
        rollback.selection,
        rollback.reference,
        targets,
      ])}
      {...review}
      targets={targets}
    />
  );
}

function RollbackDumpReview({
  enabled,
  targets,
  ...review
}: RollbackReviewProps & {
  enabled: boolean;
  targets: readonly DumpEntry[] | null;
}): ReactElement | null {
  const { drill, rollback } = review;
  const ticket = useRef(0);
  const [status, setStatus] = useState<
    | { kind: 'reading'; current?: number }
    | RestoreRepair
    | { kind: 'match'; reference: string | null }
    | { kind: 'failed'; message: string }
    | null
  >(null);
  useEffect(
    () => () => {
      ticket.current++;
    },
    [],
  );

  if (!enabled) return null;
  if (!targets)
    return <p role="status">نیازهای بازیابی با فهرست پشتیبان تمرین محلی هم‌خوان نیست.</p>;

  const check = async (files: readonly File[], repair?: RestoreRepair): Promise<void> => {
    if (status?.kind === 'reading') return;
    const run = ++ticket.current;
    const isCurrent = (): boolean => run === ticket.current;
    setStatus({ kind: 'reading' });
    const result = await verifyRestoreSet(
      files,
      targets,
      { drillReference: drill.reference, rollbackReference: rollback.reference },
      isCurrent,
      (current) => setStatus({ kind: 'reading', current }),
      repair,
    );
    if (!result || !isCurrent()) return;
    if (result.kind === 'linked' || result.kind === 'match')
      setStatus({ kind: 'match', reference: result.kind === 'linked' ? result.reference : null });
    else if (result.kind === 'repair') setStatus(result);
    else setStatus({ kind: 'failed', message: restoreDumpError(result, targets.length) });
  };

  return (
    <>
      <fieldset dir="rtl" className="min-w-0 space-y-2 rounded-md border border-border p-3">
        <legend className="px-1 font-semibold">بررسی پشتیبان‌های لازم برای بازیابی</legend>
        <p className="text-content-muted">
          فقط فایل‌های لازم برای بازیابی در این دو گزارش با فهرست پشتیبان تمرین محلی سنجیده می‌شوند.
          این تطبیق جایگزین بررسی کل مجموعهٔ پشتیبان نیست و مجوز بازیابی یا استقرار نمی‌دهد.
        </p>
        <p className="break-words">
          فایل‌های سرویس‌های <bdi>{targets.map(({ label }) => label).join('، ')}</bdi> را انتخاب
          کنید.
        </p>
        <DumpPicker
          label="انتخاب فایل‌های لازم برای بازیابی"
          count={targets.length}
          disabled={status?.kind === 'reading'}
          onSelect={check}
        />
        <p role="status" aria-label="نتیجهٔ بررسی پشتیبان‌های لازم برای بازیابی" aria-atomic="true">
          {status?.kind === 'reading' && dumpSetMessage(status, targets.length)}
          {status?.kind === 'repair' && restoreDumpError(status, targets.length)}
          {status?.kind === 'match' && restoreDumpMatch(targets.length)}
          {status?.kind === 'failed' && status.message}
        </p>
        {status?.kind === 'repair' && (
          <DumpPicker
            label="جایگزینی فایل پشتیبان لازم برای بازیابی"
            count={1}
            replacementService={status.entries[status.failed.index].label}
            disabled={false}
            onSelect={(files) => check(files, status)}
          />
        )}
        {status && status.kind !== 'reading' && (
          <Button type="button" tone="secondary" onClick={() => setStatus(null)}>
            بازگشت به گزارش بدون تطبیق فایل‌های پشتیبان
          </Button>
        )}
      </fieldset>
      {(!status || status.kind === 'match') && (
        <RollbackReviewFile {...review} dumpReference={status?.reference ?? null} />
      )}
    </>
  );
}

type SingleDumpRead =
  | { kind: Exclude<keyof typeof dumpMessages, 'unreadable'> }
  | { kind: 'unreadable'; file: File; entry: DumpEntry; attempt: number };

function DumpVerification({
  entries,
  batch,
  setBatch,
  target,
  locked,
}: {
  entries: readonly DumpEntry[];
  batch: DumpSetStatus | null;
  setBatch: (next: DumpSetStatus | null, matched?: boolean) => void;
  target?: DrillRecheck['target'];
  locked: boolean;
}): ReactElement {
  const picker = useId();
  const hint = useId();
  const feedback = useRef<HTMLParagraphElement>(null);
  const ticket = useRef(0);
  const [choice, setSelected] = useState('');
  const selected = target
    ? String(entries.findIndex(({ database }) => database === databaseName(target)))
    : choice;
  const [single, setSingle] = useState<SingleDumpRead | null>(null);
  const entry = selected ? entries[Number(selected)] : undefined;
  const oversized = entry && entry.bytes > MAX_DUMP_BYTES;
  const status = oversized ? 'unsupported' : single?.kind;
  const retry = single?.kind === 'unreadable' && single.entry === entry ? single : null;
  const reading = locked || status === 'reading' || batch?.kind === 'reading';

  // Replacing either inventory unmounts this verifier, even for an identical manifest.
  useEffect(
    () => () => {
      ticket.current++;
    },
    [],
  );

  async function checkSet(files: readonly File[], repair?: DumpRepair): Promise<void> {
    if (reading) return;
    setSelected('');
    setSingle(null);
    setBatch({ kind: 'reading' });
    const run = ++ticket.current;
    const isCurrent = (): boolean => run === ticket.current;
    const result = await verifyDumpSet(
      files,
      entries,
      isCurrent,
      (current) => setBatch({ kind: 'reading', current }),
      repair,
    );
    if (isCurrent()) setBatch(result);
  }

  async function check(file: File | undefined): Promise<void> {
    if (!entry || reading) return;
    const run = ++ticket.current;
    setBatch(null);
    if (!file) return setSingle({ kind: 'choose-one' });
    if (target && file.name !== entry.database + '.dump')
      return setSingle({ kind: 'name-mismatch' });
    setSingle({ kind: 'reading' });
    const isCurrent = (): boolean => run === ticket.current;
    const result = await verifyDump(file, entry, isCurrent);
    if (!isCurrent()) return;
    setSingle(
      result === 'unreadable' ? { kind: result, file, entry, attempt: run } : { kind: result },
    );
    if (target) setBatch(null, result === 'match');
  }

  function retryCheck(): void {
    if (!retry || reading || retry.attempt !== ticket.current) return;
    feedback.current?.focus();
    void check(retry.file);
  }

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <p className="font-semibold">بررسی یکپارچگی مجموعهٔ پشتیبان</p>
      <DumpPicker
        label="انتخاب مجموعهٔ پشتیبان"
        count={entries.length}
        disabled={reading}
        onSelect={checkSet}
      />
      <p role="status" aria-atomic="true">
        {batch && dumpSetMessage(batch, entries.length)}
      </p>
      {batch?.kind === 'repair' && (
        <DumpPicker
          label="جایگزینی فایل پشتیبان مبدأ"
          count={entries.length}
          replacementRow={batch.failed.index + 1}
          disabled={reading}
          onSelect={(files) => checkSet(files, batch)}
        />
      )}
      {target !== null && (
        <>
          <p className="font-semibold">
            {target
              ? `بررسی دوبارهٔ پشتیبان سرویس ${target.label}`
              : 'تطبیق یک فایل پشتیبان با فهرست'}
          </p>
          <p id={hint} className="text-content-muted">
            {target
              ? 'فایل اصلی همین سرویس را با نام ثبت‌شده و پسوند'
              : 'سرویس و سپس فایل پشتیبان آن با پسوند'}{' '}
            <bdi dir="ltr">.dump</bdi> را انتخاب کنید. اندازه و اثر انگشت{' '}
            <bdi dir="ltr">SHA-256</bdi> فایل تا {fa.format(MAX_DUMP_BYTES)} بایت فقط در همین مرورگر
            بررسی می‌شود. فایل و نام آن ارسال نمی‌شوند. این تطبیق اصالت فهرست یا موفقیت بازیابی را
            تأیید نمی‌کند.
          </p>
          <Field label="سرویس فایل پشتیبان">
            {(control) => (
              <select
                {...control}
                className={controlClassName}
                value={selected}
                disabled={reading || !!target}
                onChange={(event) => {
                  if (reading || target) return;
                  ticket.current++;
                  setSelected(event.currentTarget.value);
                  setSingle(null);
                  setBatch(null);
                }}
              >
                <option value="">سرویس را انتخاب کنید</option>
                {entries.map(({ label }, index) => (
                  <option key={index} value={index}>
                    {label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {entry && !oversized && (
            <label htmlFor={picker} className={pickerStyle}>
              <Files size={17} aria-hidden />
              <span id={`${picker}-label`}>انتخاب فایل پشتیبان</span>
              <input
                id={picker}
                type="file"
                accept=".dump"
                aria-labelledby={`${picker}-label`}
                aria-describedby={`${hint} ${picker}-status`}
                disabled={reading}
                className="sr-only"
                onChange={(event) => void check(takeFiles(event.currentTarget, 1)[0])}
              />
            </label>
          )}
          <p ref={feedback} tabIndex={-1} role="status" id={`${picker}-status`} aria-atomic="true">
            {retry
              ? `${dumpReadFailure} برای خواندن همین فایل دوباره تلاش کنید یا فایل دیگری انتخاب کنید.`
              : status && dumpMessages[status]}
          </p>
          {retry && (
            <Button
              type="button"
              tone="secondary"
              disabled={reading}
              onClick={retryCheck}
              aria-describedby={`${picker}-status`}
            >
              <RotateCcw size={16} aria-hidden /> تلاش دوباره برای خواندن فایل پشتیبان
            </Button>
          )}
        </>
      )}
    </div>
  );
}

interface Props {
  services: readonly BackupTarget[];
  source: string;
}

const destinationMessages = {
  unchecked: 'فهرست‌های پشتیبان مقصد بررسی نشده‌اند. می‌توانید طرح را برای بررسی بعدی دریافت کنید.',
  reading: 'در حال بررسی فهرست‌های مقصد…',
  invalid: 'برای بررسی مقصد به دو فهرست معتبر و متفاوت پشتیبان و بازیابی نیاز است.',
  unreadable: 'خواندن فهرست‌های مقصد ممکن نشد.',
  mismatch: 'اثر انگشت یکی از فهرست‌ها با نمایهٔ مقصد مطابقت ندارد.',
  incomplete: 'فهرست‌ها همهٔ پایگاه‌های دادهٔ مقصد را پوشش نمی‌دهند.',
  listed: 'اثر انگشت هر دو فهرست و پوشش پایگاه‌های داده با نمایهٔ مقصد مطابقت دارند.',
};

type DestinationProps = {
  source: string;
  services: readonly ProvinceService[];
  statusId: string;
  /** The same bytes must identify the review, report and downloadable selection. */
  plan: string | null;
};

type DestinationBatch = DestinationCheck | { kind: 'reading'; current?: number };
type DestinationReview =
  | { kind: 'unchecked' | 'reading' }
  | (DestinationInspection & { batch?: DestinationBatch })
  | { kind: 'unreadable'; partner: DestinationPartner; retryFile: File; attempt: number };
const destinationLimit =
  'این بررسی محلی موفقیت بازیابی، مجوز بازگشت یا فعال‌سازی ماژول‌ها را تأیید نمی‌کند.';
const destinationMatch =
  'اندازه و اثر انگشت همهٔ فایل‌های انتخابی با فهرست پشتیبان مقصد هم‌خوان است.';

function destinationDumpMessage(batch: DestinationBatch | undefined, count: number): string {
  if (!batch) return 'فایل‌های پشتیبان مقصد هنوز بررسی نشده‌اند.';
  if (batch.kind === 'repair')
    return `ردیف ${fa.format(batch.failed.index + 1)} — ${dumpMessages[batch.failed.issue]} در این بررسی ${fa.format(batch.retained.length)} فایل از ${fa.format(count)} فایل با فهرست هم‌خوان است.`;
  if (batch.kind === 'unbound')
    return 'ساخت گزارش تطبیق برای این طرح ممکن نشد. مجموعهٔ پشتیبان مقصد را دوباره انتخاب کنید.';
  if (batch.kind === 'match' || batch.kind === 'linked') return destinationMatch;
  return dumpSetMessage(batch, count);
}

function DestinationReport({
  check,
  summary,
  statusId,
}: {
  check: Extract<DestinationCheck, { kind: 'linked' }>;
  summary: string;
  statusId: string;
}): ReactElement {
  const contents = [
    'گزارش تطبیق پشتیبان مقصد با طرح بازگشت رستا — نسخهٔ ۱',
    destinationMatch,
    summary,
    'اثر انگشت فایل طرح بازگشت (SHA-256)',
    check.planDigest,
    'شناسهٔ تطبیق طرح و مجموعهٔ پشتیبان مقصد (SHA-256)',
    check.reference,
    'برای مقایسه، طرح و همهٔ فایل‌ها را دوباره بررسی کنید. این گزارش اصالت یا تازگی فایل‌ها را ثابت نمی‌کند.',
    destinationLimit,
  ].join('\n');
  return (
    <>
      <ButtonLink
        tone="secondary"
        href={'data:text/plain;charset=utf-8,' + encodeURIComponent(contents)}
        download="rasta-province-reverse-review.txt"
        aria-describedby={statusId}
      >
        <Download size={17} aria-hidden />
        دریافت گزارش تطبیق پشتیبان مقصد
      </ButtonLink>
      <ReviewImport key={check.reference} scope="destination" contents={contents} />
    </>
  );
}

function ReversePlanDownload({
  contents,
  describedBy,
}: {
  contents: string;
  describedBy: string;
}): ReactElement {
  return (
    <a
      className="inline-flex min-h-11 items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-bold text-accent-text transition-colors hover:bg-accent-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      href={'data:application/json;charset=utf-8,' + encodeURIComponent(contents)}
      download="rasta-province-reverse.json"
      aria-describedby={describedBy}
    >
      <Download size={17} aria-hidden />
      دریافت فایل طرح بازگشت
    </a>
  );
}

// Destination evidence belongs only to this staged profile and selection.
export function DestinationBackup(props: DestinationProps): ReactElement {
  const key = JSON.stringify([props.source, props.services, props.plan]);
  return <DestinationReviewView key={key} {...props} />;
}

type ReportSelection = (file: File | null) => void;

function DestinationDrillRecord({
  drill,
  linked,
}: {
  drill: MatchedDrill & Selection;
  linked: boolean;
}): ReactElement {
  const hint = useId();
  const { reference, comparisons, kind } = drill;
  if (!reference)
    return (
      <p role="status">
        شناسهٔ سابقهٔ تمرین مقصد محاسبه نشد. فهرست‌ها و گزارش اصلی را با کدگذاری UTF-8 دوباره انتخاب
        کنید.
      </p>
    );
  if (!checkedBuilds(drill) || comparisons.compareCandidateProfileDigest !== 'match')
    return (
      <p role="status">
        برای دریافت یا تطبیق سابقهٔ تمرین مقصد، فایل چکیدهٔ هر دو ساخت و اثر انگشت نمایهٔ پیشنهادی
        را بررسی کنید. ورود دستی شناسه‌های ساخت کافی نیست.
      </p>
    );

  const limit =
    'این سابقه فقط برای بازبینی محلی است. بازیابی واقعی انجام نشده و آمادگی یا مجوز بازگشت تأیید نمی‌شود.';
  const contents = [
    'سابقهٔ تمرین بازیابی مقصد رستا — نسخهٔ ۱',
    limit,
    linked ? 'طرح بازگشت در این بررسی لحاظ شده است.' : 'این بررسی به طرح بازگشت پیوند ندارد.',
    'اندازه و اثر انگشت همهٔ فایل‌های پشتیبان مقصد با فهرست پشتیبان یکسان است.',
    `فایل‌های چکیدهٔ ساخت قبلی و ${candidateBuildLabel(kind)} با گزارش تمرین هم‌خوان هستند.`,
    'اثر انگشت نمایهٔ پیشنهادی با گزارش تمرین هم‌خوان است.',
    `طبق گزارش تمرین با داده‌های ساختگی، ${outcomes[kind]}.`,
    'شناسهٔ بررسی تمرین مقصد (SHA-256)',
    reference,
    'برای تطبیق، هر دو فهرست، پشتیبان‌ها، گزارش تمرین، فایل‌های چکیده و نمایهٔ پیشنهادی را دوباره بررسی کنید. اصالت و تازگی شواهد را جداگانه بسنجید.',
  ].join('\n');
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <p id={hint}>{limit}</p>
      <ButtonLink
        tone="secondary"
        href={'data:text/plain;charset=utf-8,' + encodeURIComponent(contents)}
        download="rasta-province-destination-drill.txt"
        aria-describedby={hint}
      >
        <Download size={17} aria-hidden />
        دریافت سابقهٔ تمرین بازیابی مقصد
      </ButtonLink>
      <ReviewImport key={reference} scope="destinationDrill" contents={contents} />
    </div>
  );
}

// Only the selected file survives a dump correction. Unmounting this review
// invalidates in-flight reads and every comparison from the previous set.
function DestinationDrill({
  source,
  services,
  lists,
  reverseReference,
  retained,
  onFileChange,
}: Props & {
  lists: Extract<DestinationInspection, { kind: 'listed' }>;
  reverseReference: string | null;
  retained: File | null;
  onFileChange: ReportSelection;
}): ReactElement {
  const picker = useId();
  const { evidence, reportControl, selectReport, readReport, resetReport, review } =
    useReport<DrillInspection>(
      async (raw) => inspectDrillDetails(raw, await lists.hashManifest(), source, services),
      (report) => lists.drillReference(report, reverseReference),
    );
  const toRecheck = evidence ? null : retained;
  function status(): string {
    if (!evidence) return 'گزارش تمرین بازیابی مقصد هنوز بررسی نشده است.';
    if ('comparePreviousPin' in evidence)
      return `شواهد تمرین با فهرست پشتیبان، نمایه و سرویس‌های مقصد هم‌خوان است. طبق گزارش تمرین، ${outcomes[evidence.kind]}.`;
    if (evidence.kind === 'incomplete' && evidence.missingOwners.length > 0)
      return 'پوشش سرویس‌ها در گزارش ناقص است. تا زمانی که نمایهٔ مقصد سرویس‌های لازم را نداشته باشد، انتخاب گزارش دیگری کافی نیست.';
    return messages[evidence.kind];
  }

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <p id={picker + '-hint'} className="text-content-muted">
        گزارش نهایی تمرین بازیابی مقصد با داده‌های ساختگی را در قالب <bdi dir="ltr">JSON</bdi> تا{' '}
        {fa.format(MAX_LIST_BYTES)} بایت انتخاب کنید. فایل فقط در همین مرورگر بررسی می‌شود. این
        بررسی اصالت گزارش را تأیید نمی‌کند، بازیابی انجام نمی‌دهد و چک‌لیست نمایهٔ فعال را تغییر
        نمی‌دهد.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor={picker} className={pickerStyle}>
          <Files size={17} aria-hidden />
          <span id={picker + '-label'}>انتخاب گزارش تمرین بازیابی مقصد</span>
          <input
            ref={reportControl}
            id={picker}
            type="file"
            accept=".json,application/json"
            aria-labelledby={picker + '-label'}
            aria-describedby={picker + '-hint'}
            className="sr-only"
            onChange={(event) => selectReport(event, onFileChange)}
          />
        </label>
        {toRecheck && (
          <Button
            type="button"
            tone="secondary"
            aria-describedby={picker + '-recheck'}
            onClick={() => {
              reportControl.current?.focus();
              void readReport(toRecheck);
            }}
          >
            <RotateCcw size={16} aria-hidden /> بررسی دوبارهٔ گزارش تمرین مقصد
          </Button>
        )}
        {(evidence || retained) && (
          <Button
            type="button"
            tone="secondary"
            onClick={() => {
              onFileChange(null);
              resetReport();
              reportControl.current?.focus();
            }}
          >
            <RotateCcw size={16} aria-hidden /> پاک کردن گزارش تمرین مقصد
          </Button>
        )}
      </div>
      <ReportReview
        {...review}
        scope="destination"
        retryLabel="تلاش دوباره برای خواندن گزارش تمرین مقصد"
      >
        <p>{status()}</p>
        {toRecheck && (
          <p id={picker + '-recheck'}>
            فایل گزارش تمرین مقصد فقط در حافظهٔ این صفحه نگه داشته شده است. می‌توانید آن را با فهرست
            پشتیبان، نمایه و سرویس‌های فعلی مقصد دوباره بسنجید. شناسه‌های هر دو ساخت و اثر انگشت
            نمایهٔ پیشنهادی باید از نو بررسی شوند.
          </p>
        )}
      </ReportReview>
      {evidence && 'compareCandidateProfileDigest' in evidence && (
        <DestinationDrillRecord drill={evidence} linked={reverseReference !== null} />
      )}
    </div>
  );
}

function DestinationReviewView({
  source,
  services,
  statusId,
  plan,
}: DestinationProps): ReactElement {
  const picker = useId();
  const control = useRef<HTMLInputElement>(null);
  const ticket = useRef(0);
  const [review, setReview] = useState<DestinationReview>({ kind: 'unchecked' });
  const [drillFile, setDrillFile] = useState<File | null>(null);
  const targets = services.map((service) => ({ service, label: 'پشتیبان مقصد' }));
  const partner = 'partner' in review ? review.partner : undefined;
  const retry = 'retryFile' in review ? review : undefined;
  const missingLabel = partner?.role === 'dumps' ? 'فهرست بازیابی مقصد' : 'فهرست پشتیبان مقصد';
  const retryPicker = picker + '-retry';
  const batch = review.kind === 'listed' ? review.batch : undefined;
  const verified = batch?.kind === 'match' || batch?.kind === 'linked';
  const planning = review.kind === 'unchecked' || (review.kind === 'listed' && !batch);
  const summary =
    review.kind === 'listed' && batch?.kind === 'linked'
      ? `حجم کل ${fa.format(review.entries.length)} فایل بررسی‌شده ${fa.format(review.bytes)} بایت است.`
      : null;

  useEffect(
    () => () => {
      ticket.current++;
    },
    [],
  );

  function select(event: ChangeEvent<HTMLInputElement>, retained?: DestinationPartner): void {
    const files = takeFiles(event.currentTarget, retained ? 1 : DESTINATION_LIST_COUNT);
    void readLists(files, retained);
  }

  async function readLists(files: readonly File[], retained?: DestinationPartner): Promise<void> {
    const attempt = ++ticket.current;
    setReview({ kind: 'reading' });
    const result = await inspectDestinationLists(files, source, targets, retained);
    if (attempt !== ticket.current) return;
    if (result.kind === 'unreadable' && result.partner) {
      // Either file can fail on reread, including the previously valid partner.
      const { partner } = result;
      const pair = retained ? [retained.file, ...files] : files;
      const retryFile = pair.find((file) => file !== partner.file);
      if (retryFile) {
        setReview({ kind: result.kind, partner, retryFile, attempt });
        return;
      }
    }
    setReview(result);
  }

  function retryList(): void {
    if (!retry || retry.attempt !== ticket.current) return;
    control.current?.focus();
    void readLists([retry.retryFile], retry.partner);
  }

  async function checkSet(files: readonly File[], repair?: DumpRepair): Promise<void> {
    if (review.kind !== 'listed' || batch?.kind === 'reading') return;
    const attempt = ++ticket.current;
    const isCurrent = (): boolean => attempt === ticket.current;
    setReview({ ...review, batch: { kind: 'reading' } });
    const result = await verifyDestinationSet(
      files,
      review.entries,
      plan === null ? null : { source, contents: plan },
      isCurrent,
      (current) => setReview({ ...review, batch: { kind: 'reading', current } }),
      repair,
    );
    if (isCurrent() && result) setReview({ ...review, batch: result });
  }

  const drill = review.kind === 'listed' && verified && (
    <DestinationDrill
      source={source}
      services={targets}
      lists={review}
      reverseReference={batch.kind === 'linked' ? batch.reference : null}
      retained={drillFile}
      onFileChange={setDrillFile}
    />
  );

  return (
    <div dir="rtl" className="min-w-0 space-y-2">
      <p id={picker + '-hint'}>
        برای بررسی پیش از دریافت طرح بازگشت، دو فایل <bdi dir="ltr">dump-manifest.json</bdi> و{' '}
        <bdi dir="ltr">restore-manifest.json</bdi> را از بستهٔ پشتیبان مقصد با هم انتخاب کنید. هر
        فایل حداکثر {fa.format(MAX_LIST_BYTES)} بایت است و در همین مرورگر می‌ماند.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor={picker} className={pickerStyle}>
          <Files size={17} aria-hidden />
          <span id={picker + '-label'}>انتخاب فهرست‌های پشتیبان و بازیابی مقصد</span>
          <input
            id={picker}
            ref={control}
            type="file"
            multiple
            accept=".json,application/json"
            aria-labelledby={picker + '-label'}
            aria-describedby={picker + '-hint'}
            className="sr-only"
            onChange={select}
          />
        </label>
        {partner && (
          <label htmlFor={retryPicker} className={pickerStyle}>
            <Files size={17} aria-hidden />
            <span id={retryPicker + '-label'}>جایگزینی {missingLabel}</span>
            <input
              id={retryPicker}
              type="file"
              accept=".json,application/json"
              aria-labelledby={retryPicker + '-label'}
              aria-describedby={retryPicker + '-hint'}
              className="sr-only"
              onChange={(event) => select(event, partner)}
            />
          </label>
        )}
        {retry && (
          <Button
            type="button"
            tone="secondary"
            onClick={retryList}
            aria-describedby={retryPicker + '-hint'}
          >
            <RotateCcw size={16} aria-hidden /> تلاش دوباره برای خواندن {missingLabel}
          </Button>
        )}
        {review.kind !== 'unchecked' && (
          <Button
            type="button"
            tone="secondary"
            onClick={() => {
              ticket.current++;
              setDrillFile(null);
              setReview({ kind: 'unchecked' });
              control.current?.focus();
            }}
          >
            <RotateCcw size={16} aria-hidden /> پاک کردن بررسی پشتیبان مقصد
          </Button>
        )}
      </div>
      {review.kind === 'listed' && (
        <DumpPicker
          label="انتخاب مجموعهٔ پشتیبان مقصد"
          count={review.entries.length}
          disabled={batch?.kind === 'reading'}
          onSelect={checkSet}
        />
      )}
      <div id={statusId} role="status" aria-atomic="true">
        <p>{destinationMessages[review.kind]}</p>
        {partner && (
          <p id={retryPicker + '-hint'}>
            {partner.role === 'dumps' ? 'فهرست پشتیبان مقصد' : 'فهرست بازیابی مقصد'} در این صفحه نگه
            داشته شد.{' '}
            {retry
              ? 'خواندن فهرست دیگر را دوباره امتحان کنید یا آن را با فایلی از همان بسته جایگزین کنید.'
              : 'فقط فهرست دیگر را از همان بسته جایگزین کنید.'}{' '}
            هر دو فهرست دوباره بررسی می‌شوند. سپس مجموعهٔ کامل فایل‌های پشتیبان را برای تطبیق دوباره
            انتخاب کنید.
          </p>
        )}
        {review.kind === 'listed' && <p>{destinationDumpMessage(batch, review.entries.length)}</p>}
        {drillFile && !verified && (
          <p>
            فایل گزارش تمرین مقصد در حافظهٔ این صفحه نگه داشته شده است. پس از تطبیق همهٔ فایل‌های
            پشتیبان مقصد{plan !== null && ' و فایل طرح بازگشت'} می‌توانید گزارش را دوباره بررسی
            کنید.
          </p>
        )}
        {planning && plan !== null && (
          <p>این طرح فقط برای برنامه‌ریزی است و گواه تطبیق فایل‌های پشتیبان نیست.</p>
        )}
        {summary && (
          <p>
            {summary} گزارش تطبیق را جداگانه کنار فایل طرح نگه دارید. نتیجهٔ بررسی در فایل طرح ذخیره
            نمی‌شود.
          </p>
        )}
        <p className="text-content-muted">{destinationLimit}</p>
      </div>
      {batch?.kind === 'repair' && (
        <DumpPicker
          label="جایگزینی فایل پشتیبان مقصد"
          count={batch.entries.length}
          replacementRow={batch.failed.index + 1}
          disabled={false}
          onSelect={(files) => checkSet(files, batch)}
        />
      )}
      {(planning || batch?.kind === 'linked') && (
        <div className="flex flex-wrap gap-2">
          {plan !== null && <ReversePlanDownload contents={plan} describedBy={statusId} />}
          {batch?.kind === 'linked' && summary && (
            <DestinationReport check={batch} summary={summary} statusId={statusId} />
          )}
        </div>
      )}
      {plan === null
        ? drill
        : batch?.kind === 'linked' && (
            <ReviewImport key={batch.reference} scope="reversePlan" contents={plan}>
              {drill}
            </ReviewImport>
          )}
    </div>
  );
}

export function ProvinceBackup(props: Props): ReactElement {
  const key = JSON.stringify([props.source, props.services.map(databaseName)]);
  return <BackupView key={key} {...props} />;
}

function BackupView({ services, source }: Props): ReactElement {
  const hint = useId();
  const ownerHint = useId();
  const picker = useId();
  const singlePicker = useId();
  const label = useId();
  const replacementHint = useId();
  const retainedHint = useId();
  const reportHint = useId();
  const reportPicker = useId();
  const reportLabel = useId();
  const ticket = useRef(0);
  const control = useRef<HTMLInputElement>(null);
  const [retained, setRetained] = useState<{ file: File; compareManifest: DigestCheck } | null>(
    null,
  );
  const [
    { result, pair, entries, sourceProfile, batch, recheck, rechecked, generation, retry },
    setSelection,
  ] = useState<{
    result: Result;
    pair: InventoryPair;
    retry?: { read: InventoryRead; attempt: number };
    entries?: readonly DumpEntry[];
    sourceProfile?: SourceProfileCheck;
    batch?: DumpSetStatus | null;
    recheck?: DrillRecheck;
    rechecked?: boolean;
    generation?: number;
  }>({
    result: null,
    pair: {},
  });
  const reportSource = result?.kind === 'listed' || result?.kind === 'dump' ? result : null;
  const manifestSource = result?.kind === 'waiting' && pair.dumps ? result : reportSource;
  const sourceReference = sourceProfile?.status === 'match' ? sourceProfile.reference : null;
  const choosingPartner = result?.kind === 'waiting' || result?.kind === 'dump';
  const missingOwners = missingTransactionOwners(services);
  const needsOwners = missingOwners.length > 0;
  const blocked = !!recheck && batch?.kind !== 'match' && (!recheck.target || !rechecked);
  const standalone = useReport(inspectStandaloneRollback);
  const report = useReport<DrillInspection>(
    (raw) =>
      reportSource?.manifestHash
        ? inspectDrillDetails(raw, reportSource.manifestHash, source, services, recheck)
        : { kind: 'unverified' },
    reportSource?.kind === 'listed' ? (report) => recoveryReference(pair, report) : undefined,
    {
      blocked,
      rollback:
        standalone.evidence && 'matchesRevision' in standalone.evidence
          ? standalone.evidence
          : undefined,
      onRead: () => setRetained(null),
      onInspected(inspection, selection, file) {
        if (inspection.kind === 'mismatch' && inspection.compareManifest) {
          setRetained({ file, compareManifest: inspection.compareManifest });
        }
        const next = 'recheck' in inspection ? inspection.recheck : undefined;
        // A stopped or incomplete run voids any earlier dump match. Invalid replacements cannot lift the gate.
        if (!next && !(recheck && 'compareCandidateProfileDigest' in inspection)) return;
        setSelection((current) =>
          current.entries === entries && current.recheck === recheck
            ? {
                ...current,
                generation: selection,
                recheck: next,
                rechecked: false,
                batch: next ? null : current.batch,
              }
            : current,
        );
      },
    },
  );
  const { evidence, reportControl, selectReport, resetReport, review } = report;
  const reportToRecheck =
    retained &&
    !recheck &&
    reportSource?.kind === 'listed' &&
    reportSource.manifestHash &&
    retained.compareManifest(reportSource.manifestHash) === 'match'
      ? retained.file
      : null;

  function recheckReport(): void {
    if (!reportToRecheck) return;
    reportControl.current?.focus();
    // Discard both single-file and batch checks, including reads still in flight.
    setSelection((current) => ({
      ...current,
      batch: null,
      rechecked: false,
      generation: (current.generation ?? 0) + 1,
    }));
    void report.readReport(reportToRecheck);
  }

  function reset(): void {
    ticket.current++;
    setSelection({ result: null, pair: {} });
    setRetained(null);
    resetReport();
  }
  function select(event: ChangeEvent<HTMLInputElement>, keep?: keyof InventoryPair): void {
    const files = Array.from(event.currentTarget.files ?? []);
    const mode = event.currentTarget.multiple ? 'combined' : 'individual';
    event.currentTarget.value = '';
    let pending: InventoryPair = {};
    if (keep) pending = { [keep]: pair[keep] };
    else if (files.length === 1 && (!pair.dumps || !pair.targets)) pending = pair;
    void inspectLists(pending, () =>
      inspectFiles(files, source, services, pending.dumps ?? pending.targets, mode),
    );
  }
  async function inspectLists(pending: InventoryPair, read: InventoryRead): Promise<void> {
    const current = ++ticket.current;
    resetReport();
    setSelection({ result: { kind: 'reading' }, pair: pending });
    try {
      const next = await read();
      if (current === ticket.current)
        setSelection({
          ...next,
          retry: next.retry ? { read: next.retry, attempt: current } : undefined,
        });
    } catch {
      if (current === ticket.current)
        setSelection({ result: { kind: 'unreadable' }, pair: pending });
    }
  }
  async function checkSourceProfile(file: File | undefined): Promise<void> {
    // inspectFiles supplies entries only after the manifest's profileDigest matches this scope.
    const manifestHash = manifestSource?.manifestHash;
    if (!manifestHash || !entries) return;
    // Replacing a file or either list revokes the reference and any in-flight check.
    const request: SourceProfileCheck = { status: file ? 'reading' : 'choose-one' };
    setSelection((current) =>
      current.entries === entries ? { ...current, sourceProfile: request } : current,
    );
    if (!file) return;
    const { status, profileReference } = await compareTargetFile(
      file,
      (digest) => (digest === source ? 'match' : 'mismatch'),
      'profile',
      { manifestHash },
    );
    let checked: SourceProfileCheck;
    if (status === 'unreadable') checked = { status, file };
    else if (status === 'match' && profileReference)
      checked = { status, reference: profileReference };
    else checked = { status: status === 'mismatch' ? 'mismatch' : 'invalid' };
    setSelection((current) =>
      current.entries === entries && current.sourceProfile === request
        ? { ...current, sourceProfile: checked }
        : current,
    );
  }
  function retryLists(): void {
    if (!retry || retry.attempt !== ticket.current) return;
    control.current?.focus();
    void inspectLists(pair, retry.read);
  }

  const backup = (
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
          برای مقایسه، فهرست‌های پشتیبان و بازیابی را جداگانه یا با هم انتخاب کنید. ترتیب انتخاب مهم
          نیست. برای تطبیق یک فایل یا کل مجموعه، ابتدا فهرست پشتیبان را انتخاب کنید. برای بررسی
          مستقل گزارش تمرین، از گزینهٔ «انتخاب دو فهرست» فقط فهرست پشتیبان را انتخاب کنید. بررسی
          فایل‌های JSON در همین مرورگر انجام می‌شود. فایل‌ها و نام آن‌ها به سرور فرستاده نمی‌شوند.
          این بررسی داده‌ای را بازیابی نمی‌کند.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          {!pair.dumps && !pair.targets && (
            <label htmlFor={singlePicker} className={pickerStyle}>
              <Files size={17} aria-hidden />
              <span id={`${singlePicker}-label`}>انتخاب یک فهرست</span>
              <input
                id={singlePicker}
                type="file"
                accept=".json,application/json"
                aria-labelledby={`${singlePicker}-label`}
                aria-describedby={needsOwners ? `${ownerHint} ${hint}` : hint}
                className="sr-only"
                onChange={select}
              />
            </label>
          )}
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
          {retry && (
            <Button
              tone="secondary"
              type="button"
              onClick={retryLists}
              aria-describedby={`${picker}-retry`}
            >
              <RotateCcw size={16} aria-hidden /> تلاش دوباره برای خواندن فهرست‌ها
            </Button>
          )}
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
              {choosingPartner
                ? 'پس از انتخاب فهرست دوم، هر دو با نمایهٔ فعال سنجیده می‌شوند.'
                : 'با جایگزینی یک فایل JSON، فهرست دیگر حفظ می‌شود و هر دو دوباره بررسی می‌شوند.'}
              {!choosingPartner &&
                !retained &&
                ' برای بررسی شواهد، گزارش تمرین را دوباره انتخاب کنید و شناسه‌های هر دو ساخت و اثر انگشت نمایهٔ مقصد را دوباره بسنجید.'}
            </p>
            <div className="flex flex-wrap items-center gap-3">
              {replacements.map(({ keep, choose, replace }) => {
                if (!pair[keep]) return null;
                const id = `${picker}-${keep}`;
                return (
                  <label key={keep} htmlFor={id} className={pickerStyle}>
                    <Files size={17} aria-hidden />
                    <span id={`${id}-label`}>{choosingPartner ? choose : replace}</span>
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
          {retry && (
            <p id={`${picker}-retry`}>
              با تلاش دوباره، همهٔ فهرست‌های انتخاب‌شده از روی فایل‌ها خوانده و با نمایهٔ فعال
              سنجیده می‌شوند.
            </p>
          )}
          {retained && (
            <p id={retainedHint}>
              گزارش تمرین فقط در حافظهٔ این صفحه نگه داشته شده است.{' '}
              {reportToRecheck
                ? 'اکنون می‌توانید همان گزارش را با این دو فهرست بسنجید. نمایهٔ مبدأ، فایل‌های پشتیبان، شناسه‌های هر دو ساخت و اثر انگشت نمایهٔ مقصد باید از نو بررسی شوند.'
                : 'برای بررسی دوبارهٔ گزارش، هر دو فهرست پشتیبان و بازیابی مربوط به همان تمرین را انتخاب کنید.'}
            </p>
          )}
          {manifestSource && !manifestSource.manifestHash && (
            <p>
              محاسبهٔ اثر انگشت فهرست ممکن نشد. برای تطبیق فایل یا بررسی گزارش، فایل اصلی را در
              مرورگری با پشتیبانی از محاسبهٔ هش و روی اتصال امن انتخاب کنید.
            </p>
          )}
        </div>
        {manifestSource?.manifestHash && entries && (
          <SourceProfilePicker check={sourceProfile} onSelect={checkSourceProfile} />
        )}
        {manifestSource?.manifestHash && entries && (
          <DumpVerification
            key={manifestSource.manifestHash + (generation ?? 0)}
            entries={entries}
            batch={batch ?? null}
            target={recheck?.target}
            locked={!!recheck && evidence?.kind === 'reading'}
            setBatch={(next, matched = false) =>
              // Even identical manifests get fresh entries on inventory replacement.
              setSelection((current) =>
                current.entries === entries &&
                current.recheck === recheck &&
                current.generation === generation
                  ? { ...current, batch: next, rechecked: matched }
                  : current,
              )
            }
          />
        )}
        {reportSource?.manifestHash && (
          <div className="space-y-2 border-t border-border pt-3">
            <p className="font-semibold">
              {reportSource.kind === 'dump'
                ? 'بررسی مستقل گزارش تمرین با فهرست پشتیبان'
                : 'شواهد تمرین بازیابی و بازگشت'}
            </p>
            <div id={reportHint} className="space-y-2 text-content-muted">
              {recheck && (
                <p role="status" aria-atomic="true">
                  {evidence?.kind === 'unfinished' &&
                    evidence.unreportedDatabases !== undefined && (
                      <>
                        برای {fa.format(evidence.unreportedDatabases)} پایگاه دادهٔ بعدی نتیجه‌ای
                        ثبت نشده است. تمرین کامل را با شناسه‌های تازهٔ پروژه و بازیابی تکرار
                        کنید.{' '}
                      </>
                    )}
                  {evidence?.kind === 'unfinished' &&
                    (evidence.interruptedDuringCleanup || evidence.stoppedAtRecovery) && (
                      <>
                        {evidence.interruptedDuringCleanup
                          ? 'تمرین هنگام پاک‌سازی قطع شد. ثبت پاک‌سازی کامل در این گزارش برای تأیید بازیابی کافی نیست.'
                          : 'تمرین در مرحلهٔ بررسی بازیابی متوقف شد.'}{' '}
                        برای تکرار تمرین، هم شناسهٔ پروژه و هم شناسهٔ بازیابی باید تازه باشند.{' '}
                      </>
                    )}
                  {blocked
                    ? recheck.target
                      ? `برای انتخاب گزارش جایگزین، ابتدا فایل پشتیبان سرویس ${recheck.target.label} یا مجموعهٔ کامل فایل‌ها را در همین صفحه دوباره بررسی کنید.`
                      : 'برای انتخاب گزارش جایگزین، ابتدا همهٔ فایل‌های پشتیبان را در همین صفحه دوباره بررسی کنید.'
                    : `${recheck.target ? 'فایل با فهرست هم‌خوان است.' : 'همهٔ فایل‌ها با فهرست هم‌خوان هستند.'} تمرین را با همین ساخت‌ها و سناریو برای همهٔ پایگاه‌های داده در محیطی جداگانه و خالی از ابتدا تکرار کنید. فقط گزارش جدید تمرین موفق با پاک‌سازی کامل را انتخاب کنید.`}
                </p>
              )}
              <p>
                گزارش نهایی تمرین با داده‌های ساختگی را در قالب JSON تا ۶۴ کیلوبایت انتخاب کنید. این
                مقایسه اصالت یا تازگی گزارش، سلامت پشتیبان یا بازیابی واقعی پایگاه داده را تأیید
                نمی‌کند.
              </p>
            </div>
            <label
              htmlFor={reportPicker}
              className={`${pickerStyle} ${blocked ? 'cursor-not-allowed opacity-60' : ''}`}
            >
              <Files size={17} aria-hidden />
              <span id={reportLabel}>
                {recheck ? 'انتخاب گزارش تمرین جایگزین' : 'انتخاب گزارش تمرین'}
              </span>
              <input
                ref={reportControl}
                disabled={blocked}
                id={reportPicker}
                type="file"
                accept=".json,application/json"
                aria-labelledby={reportLabel}
                aria-describedby={needsOwners ? `${ownerHint} ${reportHint}` : reportHint}
                className="sr-only"
                onChange={selectReport}
              />
            </label>
            {reportToRecheck && (
              <Button
                type="button"
                tone="secondary"
                aria-describedby={retainedHint}
                onClick={recheckReport}
              >
                <RotateCcw size={16} aria-hidden /> بررسی دوبارهٔ گزارش تمرین
              </Button>
            )}
            <ReportReview
              {...review}
              scope="active"
              retryLabel="تلاش دوباره برای خواندن گزارش تمرین"
            >
              {evidence && (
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
            {evidence && 'compareCandidateProfileDigest' in evidence && (
              <RecoveryChecklist
                drill={evidence}
                count={reportSource.kind === 'listed' ? reportSource.count : null}
                sourceReference={sourceReference}
                complete={batch?.kind === 'match'}
              />
            )}
          </div>
        )}
      </div>
    </details>
  );
  return (
    <>
      {backup}
      <StandaloneReview
        report={standalone}
        services={services}
        sourceReference={sourceReference}
        entries={reportSource?.manifestHash ? entries : undefined}
        drill={evidence && 'requiredRestores' in evidence ? evidence : null}
        compareDrill={report.compareShared}
      />
    </>
  );
}

function selectedBuild(
  evidence: ReportResult<DrillInspection | StandaloneRollback> | null,
): ReviewProps['build'] {
  return evidence && 'comparePreviousPin' in evidence ? evidence : null;
}

type ReportController<T> = {
  evidence: ReportResult<T> | null;
  reportControl: RefObject<HTMLInputElement | null>;
  review: ReviewProps;
  compareShared: CompareShared;
  selectReport: (event: ChangeEvent<HTMLInputElement>, retain?: ReportSelection) => Promise<void>;
  readReport: (file: File) => Promise<void>;
  resetReport: () => void;
};

function useReport<T extends DrillInspection | StandaloneRollback>(
  inspect: (raw: string) => T | Promise<T>,
  referenceForDrill?: (report: Inventory) => Promise<string | null>,
  options?: {
    blocked: boolean;
    rollback?: StandaloneRollback & Selection;
    onRead: () => void;
    onInspected: (result: T, selection: number, file: File) => void;
  },
): ReportController<T> {
  const ticket = useRef(0);
  const reportControl = useRef<HTMLInputElement>(null);
  const [evidence, setEvidence] = useState<ReportResult<T> | null>(null);
  const build = selectedBuild(evidence);

  useEffect(
    () => () => {
      ticket.current++;
    },
    [],
  );

  const attempts = useRef<Partial<Record<ComparisonKey, number>>>({});

  function compareShared({ key, file, read }: SharedBuildFile): void {
    if (build) void compare(buildPinField(build, key), file, 'evidence', read);
  }

  async function compare(
    field: ComparisonField,
    input: File | string | null,
    kind: TargetFileKind = 'evidence',
    sharedRead?: Promise<BuildRead>,
  ): Promise<void> {
    if (!build || build.selection !== ticket.current) return;
    const { selection } = build;
    const { key } = field;
    const attempt = (attempts.current[key] ?? 0) + 1;
    attempts.current[key] = attempt;

    function record(
      comparison: Comparison,
      retainedFile?: File,
      profileBinding?: Selection['profileBinding'],
    ): void {
      if (selection !== ticket.current || attempt !== attempts.current[key]) return;
      setEvidence((current) =>
        current && 'selection' in current && current.selection === selection
          ? {
              ...current,
              comparisons: { ...current.comparisons, [key]: comparison },
              ...(key === 'compareCandidateProfileDigest' && { profileBinding }),
              retainedFiles: { ...current.retainedFiles, [key]: retainedFile },
              ...(sharedRead && {
                sharedAttempts: { ...current.sharedAttempts, [key]: attempt },
              }),
            }
          : current,
      );
    }

    if (typeof input === 'string') return record(input ? compareDigest(field, input) : null);
    if (key === 'compareCandidateProfileDigest') {
      const invalid = kind === 'profile' ? 'invalid-profile' : 'invalid-file';
      if (!input) return record(invalid);
      record(kind === 'profile' ? 'reading-profile' : 'reading');
      const rollback = options?.rollback;
      const { status, profileReference } = await compareTargetFile(
        input,
        field.check,
        kind,
        build.reference && rollback?.reference
          ? {
              drillReference: build.reference,
              rollbackReference: rollback.reference,
              compareRollbackProfileDigest: rollback.compareRollbackProfileDigest,
            }
          : undefined,
      );
      return record(
        status === 'invalid' || status === 'unreadable' ? invalid : status,
        undefined,
        rollback && profileReference
          ? { rollbackSelection: rollback.selection, reference: profileReference }
          : undefined,
      );
    }
    if (!input || kind === 'profile') return record('invalid-file');
    record('reading');
    const result = compareBuildFile(await (sharedRead ?? readBuildFile(input)), field);
    if (isBuildReadFailure(result)) {
      // A drill can retry its retained shared file independently without retaining new local files.
      const previous = build.comparisons[key];
      const retry = isBuildReadFailure(previous) && previous.unreadableFile === input;
      return record(sharedRead || retry || 'matchesRevision' in build ? result : 'invalid-file');
    }
    record(
      result === 'invalid' ? 'invalid-file' : result,
      result === 'matches-other-build' ? input : undefined,
    );
  }

  function resetReport(): void {
    ticket.current++;
    setEvidence(null);
  }

  function selectReport(
    event: ChangeEvent<HTMLInputElement>,
    retain?: ReportSelection,
  ): Promise<void> {
    const files = event.currentTarget.files;
    const file = files?.length === 1 ? files[0] : null;
    event.currentTarget.value = '';
    return readReport(file, retain);
  }

  function retryReport(): void {
    if (evidence?.kind !== 'unreadable' || evidence.attempt !== ticket.current) return;
    reportControl.current?.focus();
    void readReport(evidence.file);
  }

  async function readReport(file: File | null, retain?: ReportSelection): Promise<void> {
    if (options?.blocked) return;
    options?.onRead();
    const current = ++ticket.current;
    if (!file || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > MAX_LIST_BYTES) {
      retain?.(null);
      setEvidence({ kind: 'unverified' });
      return;
    }
    retain?.(file);
    setEvidence({ kind: 'reading' });
    let raw: string;
    try {
      raw = await file.text();
    } catch {
      if (current === ticket.current) setEvidence({ kind: 'unreadable', file, attempt: current });
      return;
    }
    if (current !== ticket.current) return;
    try {
      const result = await inspect(raw);
      if (current !== ticket.current) return;
      const report = { raw, size: file.size };
      let reference: string | null = null;
      if (referenceForDrill && 'compareCandidateProfileDigest' in result)
        reference = await referenceForDrill(report);
      else if ('matchesRevision' in result) reference = await standaloneReference(report);
      if (current === ticket.current) {
        options?.onInspected(result, current, file);
        setEvidence({
          ...result,
          selection: current,
          reference,
          comparisons: {},
          retainedFiles: {},
        });
      }
    } catch {
      if (current === ticket.current) setEvidence({ kind: 'unverified' });
    }
  }

  return {
    evidence,
    reportControl,
    selectReport,
    compareShared,
    readReport,
    resetReport,
    review: {
      build,
      compare,
      retry: !options?.blocked && evidence?.kind === 'unreadable' ? retryReport : null,
    },
  };
}

const standaloneMessages: Record<ReportResult<StandaloneRollback>['kind'], string> = {
  reading: 'در حال خواندن گزارش مستقل…',
  unreadable:
    'گزارش مستقل قابل بررسی نیست. خواندن فایل ممکن نشد. فایل انتخاب‌شده فقط در حافظهٔ این صفحه نگه داشته می‌شود.',
  unverified:
    'گزارش مستقل قابل بررسی نیست. یک خروجی کامل و بدون تغییر از تمرین بازگشت یا رد ساخت را انتخاب کنید.',
  'offline-rollback':
    'طبق گزارش مستقل، بازگشت برنامه‌ریزی‌شده به ساخت قبلی انجام شد و دو مستأجر آزمایشی دوباره بررسی شدند.',
  'offline-recovery':
    'طبق گزارش مستقل، ساخت پیشنهادی به‌دلیل خطای مسیر پاداش رد شد. پس از بازگشت به ساخت قبلی، دو مستأجر آزمایشی دوباره بررسی شدند.',
};

function comparisonBlocked({ comparisons }: Selection): boolean {
  return Object.values(comparisons).some(
    (value) => value != null && value !== 'match' && value !== 'build-file-match',
  );
}

function checkedBuilds({ comparisons }: Selection): boolean {
  return (
    comparisons.comparePreviousPin === 'build-file-match' &&
    comparisons.compareCandidatePin === 'build-file-match'
  );
}

function RollbackReviewFile({
  drill,
  rollback,
  sourceReference,
  dumpReference,
}: RollbackReviewProps & { dumpReference: string | null }): ReactElement {
  const hint = useId();
  const candidate = candidateBuildLabel(rollback.kind);
  // A read started against a previous rollback cannot verify its replacement,
  // even when the operator reselects an identical report.
  const profileReference =
    drill.profileBinding?.rollbackSelection === rollback.selection
      ? drill.profileBinding.reference
      : null;
  const pending: string[] = [];
  if (!drill.reference)
    pending.push(
      'هر دو فهرست پشتیبان و بازیابی و گزارش اصلی تمرین محلی را با کدگذاری UTF-8 انتخاب کنید.',
    );
  if (!rollback.reference)
    pending.push(
      'شناسهٔ گزارش مستقل محاسبه نشد. فایل اصلی را با کدگذاری UTF-8 دوباره انتخاب کنید.',
    );
  if (!checkedBuilds(drill))
    pending.push('تطبیق فایل‌های چکیدهٔ هر دو ساخت با گزارش تمرین محلی هنوز کامل نیست.');
  if (!checkedBuilds(rollback))
    pending.push('تطبیق فایل‌های چکیدهٔ هر دو ساخت با گزارش مستقل بازگشت هنوز کامل نیست.');
  if (!sourceReference)
    pending.push('در بخش «بررسی پوشش پشتیبان»، فایل نمایهٔ مبدأ را با فهرست پشتیبان تطبیق دهید.');
  if (!profileReference)
    pending.push(
      'پس از انتخاب هر دو گزارش، فایل نمایهٔ پیشنهادی را در بخش «بررسی پوشش پشتیبان» انتخاب کنید. ورود دستی اثر انگشت یا فایل تطبیق مقصد برای این گزارش کافی نیست.',
    );
  if (
    pending.length ||
    !drill.reference ||
    !rollback.reference ||
    !sourceReference ||
    !profileReference
  )
    return (
      <div role="status" className="space-y-1">
        <p className="font-semibold">برای دریافت یا بازبینی گزارش تطبیق بازگشت</p>
        <ul className="list-inside list-disc">
          {pending.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    );

  const limit =
    'این گزارش فقط برای بازبینی تمرین با داده‌های ساختگی است. در این بررسی هیچ بازیابی‌ای انجام نمی‌شود و نتیجه مجوز راه‌اندازی یا استقرار نیست.';
  const dumpStatus = dumpReference
    ? 'نتیجهٔ تطبیق فایل‌های لازم برای بازیابی در این گزارش ثبت شده است. این بررسی آمادگی بازیابی را ثابت نمی‌کند.'
    : 'تطبیق فایل‌های پشتیبان لازم برای بازیابی در این گزارش ثبت نشده است.';
  const contents = [
    `گزارش تطبیق بازگشت مستقل با تمرین محلی رستا — نسخهٔ ${dumpReference ? '۴' : '۳'}`,
    limit,
    rollback.kind === 'offline-rollback'
      ? 'طبق هر دو گزارش، بازگشت به ساخت قبلی برنامه‌ریزی‌شده بود.'
      : 'طبق هر دو گزارش، ساخت پیشنهادی به‌دلیل خطای مسیر پاداش رد شد. ساخت ردشده را به کار نبرید.',
    'نسخهٔ کد و نمایه‌های مبدأ و مقصد در دو گزارش یکسان است.',
    'اثر انگشت محاسبه‌شده از فایل نمایهٔ پیشنهادی با اثر انگشت مقصد در هر دو گزارش مطابقت دارد.',
    `فایل‌های چکیدهٔ ساخت قبلی و ${candidate} با شناسه‌های متناظر در هر دو گزارش مطابقت دارند.`,
    `برای بازیابی پیش از راه‌اندازی ساخت قبلی، نام هر ${fa.format(rollback.requiredRestores.length)} سرویس و پایگاه دادهٔ متناظر در هر دو گزارش یکسان است.`,
    'شناسهٔ بستهٔ تمرین محلی شامل هر دو فهرست و گزارش نسخهٔ ۵ (SHA-256)',
    drill.reference,
    'شناسهٔ گزارش مستقل بازگشت (SHA-256)',
    rollback.reference,
    sourceReferenceLabel,
    sourceReference,
    'شناسهٔ تطبیق فایل نمایهٔ پیشنهادی با هر دو گزارش (SHA-256)',
    profileReference,
    dumpStatus,
    ...(dumpReference
      ? [
          restoreDumpMatch(rollback.requiredRestores.length),
          'شناسهٔ تطبیق فایل‌های لازم برای بازیابی با فهرست پشتیبان و هر دو گزارش (SHA-256)',
          dumpReference,
          'پیش از تطبیق این گزارش، همان فایل‌های لازم برای بازیابی را دوباره بررسی کنید. این تطبیق جایگزین بررسی کل مجموعهٔ پشتیبان نیست.',
        ]
      : []),
    'برای بازبینی، هر دو فهرست و هر دو گزارش اصلی را انتخاب کنید. همان فایل‌های نمایهٔ مبدأ و پیشنهادی را بدون تغییر در بخش «بررسی پوشش پشتیبان» انتخاب کنید. فایل‌های چکیدهٔ هر دو ساخت را با هر دو گزارش بسنجید و سپس این فایل را بدون ویرایش انتخاب کنید.',
    'فایل‌های پشتیبان، اصالت و تازگی شواهد و مجوزها را جداگانه بررسی کنید.',
  ].join('\n');
  return (
    <div className="space-y-2 border-t border-border pt-3">
      <p>
        فایل نمایهٔ مبدأ با فهرست پشتیبان و فایل نمایهٔ پیشنهادی با اثر انگشت مقصد در هر دو گزارش
        مطابقت دارند.
      </p>
      <p id={hint}>
        {dumpStatus} {limit}
      </p>
      <ButtonLink
        tone="secondary"
        href={'data:text/plain;charset=utf-8,' + encodeURIComponent(contents)}
        download="rasta-province-rollback-comparison.txt"
        aria-describedby={hint}
      >
        <Download size={17} aria-hidden />
        دریافت گزارش تطبیق بازگشت
      </ButtonLink>
      <ReviewImport
        key={sourceReference + profileReference + (dumpReference ?? '')}
        scope="rollback"
        contents={contents}
      />
    </div>
  );
}

function buildFileStatus(result: Comparison | undefined): string {
  if (result == null) return 'بررسی نشده';
  if (result === 'reading') return 'در حال بررسی…';
  if (result === 'build-file-match') return 'فایل هم‌خوان است';
  if (result === 'match') return 'فقط شناسهٔ دستی هم‌خوان است';
  if (result === 'mismatch') return 'شناسه هم‌خوان نیست';
  if (result === 'matches-other-build') return 'مربوط به ساخت دیگر است';
  if (isBuildReadFailure(result)) return 'فایل خوانده نشد';
  return 'ورودی نامعتبر است';
}

function SharedBuildFiles({
  drill,
  rollback,
  onSelect,
}: {
  drill: Selection;
  rollback: Selection;
  onSelect: CompareShared;
}): ReactElement {
  const shared = useId();
  const controls = useRef<Partial<Record<BuildKey, HTMLInputElement | null>>>({});

  function compareBoth(key: BuildKey, file: File | null): void {
    // Share only the read. Each report checks its own pins, selection and latest attempt.
    onSelect({ key, file, read: readBuildFile(file) });
  }

  function selectBuild(key: BuildKey, event: ChangeEvent<HTMLInputElement>): void {
    const files = event.currentTarget.files;
    const file = files?.length === 1 ? files[0] : null;
    event.currentTarget.value = '';
    compareBoth(key, file);
  }

  return (
    <>
      {(['comparePreviousPin', 'compareCandidatePin'] as const).map((key) => {
        const id = shared + key;
        const name = key === 'comparePreviousPin' ? 'ساخت قبلی' : 'ساخت پیشنهادی';
        const failure = drill.comparisons[key];
        // A later independent read can fail on the same File. Only retry the same failed attempt.
        const retryFile =
          isBuildReadFailure(failure) && failure === rollback.comparisons[key]
            ? failure.unreadableFile
            : null;
        return (
          <div key={key} className="min-w-0 space-y-1">
            <label htmlFor={id} className={pickerStyle}>
              <Files size={17} aria-hidden />
              <span id={id + '-label'}>انتخاب فایل چکیدهٔ {name} برای هر دو گزارش</span>
              <input
                id={id}
                ref={(control) => {
                  controls.current[key] = control;
                }}
                type="file"
                aria-labelledby={id + '-label'}
                aria-describedby={id + '-status'}
                className="sr-only"
                onChange={(event) => selectBuild(key, event)}
              />
            </label>
            <div id={id + '-status'} role="status" aria-atomic="true" aria-label={name}>
              <p>تمرین محلی — {buildFileStatus(drill.comparisons[key])}</p>
              <p>بازگشت مستقل — {buildFileStatus(rollback.comparisons[key])}</p>
            </div>
            {retryFile && (
              <Button
                type="button"
                tone="secondary"
                aria-describedby={id + '-status'}
                onClick={() => {
                  controls.current[key]?.focus();
                  compareBoth(key, retryFile);
                }}
              >
                <RotateCcw size={16} aria-hidden />
                تلاش دوباره برای خواندن فایل چکیدهٔ {name} برای هر دو گزارش
              </Button>
            )}
          </div>
        );
      })}
    </>
  );
}

function StandaloneReview({
  report,
  drill,
  compareDrill,
  services,
  entries,
  sourceReference,
}: {
  report: ReportController<ReturnType<typeof inspectStandaloneRollback>>;
  drill: (BoundDrill & Selection) | null;
  compareDrill: CompareShared;
  services: readonly BackupTarget[];
  entries: readonly DumpEntry[] | undefined;
  sourceReference: string | null;
}): ReactElement {
  const hint = useId();
  const picker = useId();
  const label = useId();
  const { evidence, reportControl, selectReport, resetReport, review, compareShared } = report;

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
              ref={reportControl}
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
                reportControl.current?.focus();
              }}
            >
              <RotateCcw size={16} aria-hidden /> پاک کردن گزارش مستقل
            </Button>
          )}
        </div>
        <ReportReview
          {...review}
          scope="standalone"
          retryLabel="تلاش دوباره برای خواندن گزارش مستقل بازگشت"
        >
          {evidence && <p>{standaloneMessages[evidence.kind]}</p>}
        </ReportReview>
        {evidence && 'requiredRestores' in evidence && (
          <ProvinceDrillComparison
            rollback={evidence}
            drill={drill}
            services={services}
            blocked={comparisonBlocked(evidence) || (!!drill && comparisonBlocked(drill))}
            sourceVerified={sourceReference !== null}
            buildFiles={
              drill &&
              drill.kind !== 'incomplete' && (
                <SharedBuildFiles
                  drill={drill}
                  rollback={evidence}
                  onSelect={(selection) => {
                    compareDrill(selection);
                    compareShared(selection);
                  }}
                />
              )
            }
          >
            {(enabled) =>
              drill &&
              drill.kind !== 'incomplete' &&
              entries && (
                <RollbackReview
                  enabled={enabled}
                  entries={entries}
                  drill={drill}
                  rollback={evidence}
                  sourceReference={sourceReference}
                />
              )
            }
          </ProvinceDrillComparison>
        )}
      </div>
    </details>
  );
}

function comparisonFields(
  build: MatchedDrill | StandaloneRollback,
  scope: ReviewScope,
): ComparisonField[] {
  const candidateLabel = candidateBuildLabel(build.kind);
  const fields: ComparisonField[] = [
    buildPinField(build, 'comparePreviousPin'),
    buildPinField(build, 'compareCandidatePin'),
  ];
  if ('compareCandidateProfileDigest' in build) {
    const profile = scope === 'destination' ? 'نمایهٔ پیشنهادی' : 'نمایهٔ مقصد';
    fields.push({
      key: 'compareCandidateProfileDigest',
      check: build.compareCandidateProfileDigest,
      label: `اثر انگشت مورد انتظار ${profile}`,
      hint: 'برای محاسبهٔ اثر انگشت، فایل نمایهٔ پیشنهادی را انتخاب کنید. می‌توانید فایل تطبیق مقصدِ طرح تأییدشده را هم به‌جای آن انتخاب کنید. هر فایل فقط در همین مرورگر بررسی می‌شود (JSON تا ۴ کیلوبایت) و جایگزین مقدار قبلی می‌شود. برای ورود دستی، مقدار ۶۴ نویسه‌ای targetDigest را از فایل تطبیق مقصد، مستقل از گزارش تمرین، وارد کنید.',
      subject: `اثر انگشت ${profile}`,
      fileSubject: 'فایل تطبیق مقصد',
      match: `اثر انگشت نمایهٔ ${candidateLabel} با اثر انگشت ${profile} هم‌خوان است.`,
      mismatch: `اثر انگشت ${profile} با اثر انگشت نمایهٔ ${candidateLabel} در گزارش هم‌خوان نیست. طرح تغییر و گزارش تمرین را بررسی کنید.`,
    });
  }
  return fields;
}

// province-build-digest.mjs writes one SHA-256 hex digest and a final LF.
const BUILD_DIGEST_FILE_BYTES = 64 + 1;

async function readBuildFile(file: File | null): Promise<BuildRead> {
  if (!file) return 'invalid';
  let bytes: ArrayBuffer | null;
  try {
    bytes = await readExactBytes(file, BUILD_DIGEST_FILE_BYTES);
  } catch {
    return { unreadableFile: file };
  }
  if (!bytes) return 'invalid';
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (!raw.endsWith('\n')) return 'invalid';
    return { digest: raw.slice(0, -1) };
  } catch {
    return 'invalid';
  }
}

function compareBuildFile(read: BuildRead, field: ComparisonField): BuildFileComparison {
  if (typeof read === 'string' || 'unreadableFile' in read) return read;
  try {
    const result = compareDigest(field, read.digest);
    return result === 'match' ? 'build-file-match' : result;
  } catch {
    return 'invalid';
  }
}

function ComparisonInput({
  field,
  suffix,
  buildHint,
  error,
  retryFile,
  compare,
}: {
  field: ComparisonField;
  suffix: string;
  buildHint: string;
  error: string | undefined;
  retryFile: File | undefined;
  compare: ReviewProps['compare'];
}): ReactElement {
  const manual = useRef<HTMLInputElement>(null);
  const fileControl = useRef<HTMLInputElement>(null);
  const target = field.key === 'compareCandidateProfileDigest';
  const pickers: TargetFileKind[] = target ? ['profile', 'evidence'] : ['evidence'];

  function selectFile(event: ChangeEvent<HTMLInputElement>, kind: TargetFileKind): void {
    const files = event.currentTarget.files;
    const file = files?.length === 1 ? files[0] : null;
    event.currentTarget.value = '';
    if (manual.current) manual.current.value = '';
    void compare(field, file, kind);
  }

  return (
    <Field label={field.label + suffix} hint={field.hint} error={error}>
      {(control) => (
        <>
          <input
            {...control}
            className={`${controlClassName} [-webkit-text-security:disc]`}
            dir="ltr"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            ref={manual}
            onChange={(event) => void compare(field, event.currentTarget.value)}
          />
          {pickers.map((kind) => {
            const id = control.id + '-' + kind;
            const subject = kind === 'profile' ? candidateProfileFile : field.fileSubject;
            return (
              <label key={kind} htmlFor={id} className={`${pickerStyle} self-start`}>
                <Files size={17} aria-hidden />
                <span id={id + '-label'}>
                  انتخاب {subject}
                  {suffix}
                </span>
                <input
                  id={id}
                  ref={kind === 'evidence' ? fileControl : undefined}
                  aria-labelledby={id + '-label'}
                  aria-describedby={[!target && buildHint, control['aria-describedby']]
                    .filter(Boolean)
                    .join(' ')}
                  aria-invalid={control['aria-invalid']}
                  className="sr-only"
                  type="file"
                  accept={target ? '.json,application/json' : undefined}
                  onChange={(event) => selectFile(event, kind)}
                />
              </label>
            );
          })}
          {retryFile && (
            <Button
              type="button"
              tone="secondary"
              className="self-start"
              onClick={() => {
                fileControl.current?.focus();
                void compare(field, retryFile);
              }}
            >
              <RotateCcw size={16} aria-hidden />
              تلاش دوباره برای خواندن {field.fileSubject}
              {suffix}
            </Button>
          )}
        </>
      )}
    </Field>
  );
}

function ReportReview({
  build,
  compare,
  retry,
  scope,
  retryLabel,
  children,
}: ReviewProps & { scope: ReviewScope; retryLabel: string; children: ReactNode }): ReactElement {
  const buildHint = useId();
  const checks = build
    ? comparisonFields(build, scope).map((field) => {
        const comparison = build.comparisons[field.key] ?? null;
        return { ...field, comparison, error: comparisonError(field, comparison) };
      })
    : [];
  const matches = checks.filter(
    ({ comparison }) => comparison === 'match' || comparison === 'build-file-match',
  );
  const reversed =
    build?.comparisons.comparePreviousPin === 'matches-other-build' &&
    build.comparisons.compareCandidatePin === 'matches-other-build';
  const previous = checks.find(({ key }) => key === 'comparePreviousPin');
  const candidate = checks.find(({ key }) => key === 'compareCandidatePin');
  const previousFile = build?.retainedFiles.compareCandidatePin;
  const candidateFile = build?.retainedFiles.comparePreviousPin;
  return (
    <>
      {build && (
        <div key={build.selection} className="space-y-3">
          <p id={buildHint} className="text-content-muted">
            از یک نسخهٔ کد می‌توان چند خروجی متفاوت ساخت. برای هر ساخت، خروجی اصلی{' '}
            <bdi dir="ltr">province-build-digest.mjs</bdi> را از سوابق محافظت‌شدهٔ همان ساخت، مستقل
            از گزارش تمرین، انتخاب کنید. فایل چکیده باید یک سطر با ۶۴ نویسه از{' '}
            <bdi dir="ltr">0–9</bdi> و <bdi dir="ltr">a–f</bdi> و پایان سطر <bdi dir="ltr">LF</bdi>{' '}
            داشته باشد. فایل فقط در همین مرورگر بررسی می‌شود و جایگزین مقدار دستی همان ساخت می‌شود.
            {scope === 'active' &&
              ' ورود دستی فقط برای مقایسه است. برای دریافت یا تطبیق چک‌لیست، هر دو فایل چکیده را انتخاب کنید.'}
          </p>
          {/* Remount only the manual input replaced by a shared file selection. */}
          {checks.map((check) => (
            <ComparisonInput
              key={check.key + (build.sharedAttempts?.[check.key] ?? 0)}
              field={check}
              suffix={reviewSuffix[scope]}
              buildHint={buildHint}
              error={check.error}
              retryFile={
                isBuildReadFailure(check.comparison) ? check.comparison.unreadableFile : undefined
              }
              compare={compare}
            />
          ))}
        </div>
      )}
      <div role="status" aria-atomic="true" className="space-y-1 break-words">
        {(!build || !comparisonBlocked(build)) && children}
        {reversed && (
          <p className="font-semibold">
            به نظر می‌رسد چکیده‌های دو ساخت جابه‌جا شده‌اند. برای هر ساخت، فایل چکیدهٔ همان ساخت را
            از سوابق محافظت‌شده دوباره انتخاب کنید یا شناسهٔ درست را دستی وارد کنید.
          </p>
        )}
        {checks.map(({ key, fileSubject, comparison }) =>
          comparison === 'reading' || comparison === 'reading-profile' ? (
            <p key={key}>
              در حال بررسی {comparison === 'reading-profile' ? candidateProfileFile : fileSubject}…
            </p>
          ) : null,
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
      {reversed && previous && candidate && previousFile && candidateFile && (
        <Button
          type="button"
          tone="secondary"
          onClick={() => {
            void compare(previous, previousFile);
            void compare(candidate, candidateFile);
          }}
        >
          تأیید جابه‌جایی دو فایل چکیده و بررسی دوبارهٔ هر دو
        </Button>
      )}
      {retry && (
        <Button type="button" tone="secondary" onClick={retry}>
          <RotateCcw size={16} aria-hidden /> {retryLabel}
        </Button>
      )}
    </>
  );
}
