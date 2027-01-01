'use client';

import {
  Check,
  ExternalLink,
  FileSearch,
  Layers3,
  RotateCcw,
  Settings2,
  Undo2,
} from 'lucide-react';
import { useRouter } from 'next/navigation';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useTransition,
  type ChangeEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { z } from 'zod';
import {
  missingInstalledOperationModules,
  provinceApiModule,
  provinceNotificationAssetSetting,
  provinceServices,
  type ProvinceModule,
  type ProvinceService,
} from '@rasta/config';

import { toPersianDigits } from '@/lib/format';
import {
  provinceApiAvailable,
  provinceTransactionRules,
  provinceTransactionScope,
} from '@/lib/province-api';
import { Alert, Button, Field, Section, controlClassName } from '@/ui';
import type { DestinationReview, RequiredDestination } from './actions';
import { ReviewedPlanDownload } from './ReviewedPlanDownload';
import { DestinationBackup } from './ProvinceBackup';
import { databaseName } from './province-backup';

export interface ModuleOption {
  readonly id: ProvinceModule;
  readonly label: string;
  readonly selected: boolean;
  readonly requires: readonly ProvinceModule[];
  readonly services: readonly { service: ProvinceService; label: string }[];
}

export interface NavigationFunction {
  readonly label: string;
  readonly providers: readonly ProvinceModule[];
  readonly service?: string;
  readonly openAction?: (
    purpose?: 'retain',
    destinationKeys?: readonly string[],
  ) => Promise<string | RequiredDestination | null>;
}

const undoMessages = {
  import: {
    description: 'پیش‌نویس قبلی تا ویرایش یا بازنشانی انتخاب‌ها در همین صفحه می‌ماند.',
    label: 'بازگرداندن پیش‌نویس قبلی',
  },
  prerequisites: {
    description:
      'پیش‌نیازها فقط به پیش‌نویس افزوده شدند. تا ویرایش، اعمال طرح فایل یا بازنشانی می‌توانید به انتخاب‌های قبلی برگردید.',
    label: 'لغو تکمیل پیش‌نیازها',
  },
  addition: {
    description:
      'ماژول و پیش‌نیازهایش فقط به پیش‌نویس افزوده شدند. تا ویرایش، اعمال طرح فایل یا بازنشانی می‌توانید به انتخاب‌های قبلی برگردید.',
    label: 'لغو افزودن ماژول و پیش‌نیازها',
  },
  bulkAddition: {
    description:
      'موارد جاافتاده و پیش‌نیازهایشان فقط به پیش‌نویس افزوده شدند. تا ویرایش یا بازنشانی می‌توانید به انتخاب‌های قبلی برگردید.',
    label: 'لغو افزودن یکجای ماژول‌ها',
  },
  combined: {
    description:
      'افزودن و حذف فقط در پیش‌نویس انجام شد. تا ویرایش یا بازنشانی می‌توانید هر دو تغییر را یک‌جا لغو کنید.',
    label: 'لغو افزودن و حذف هم‌زمان',
  },
  singleAddition: {
    description:
      'فقط ماژول انتخاب‌شده به پیش‌نویس افزوده شد. تا ویرایش، اعمال طرح فایل یا بازنشانی می‌توانید به انتخاب‌های قبلی برگردید.',
    label: 'لغو افزودن ماژول',
  },
  removal: {
    description:
      'حذف فقط در پیش‌نویس انجام شد. تا ویرایش، اعمال طرح فایل یا بازنشانی می‌توانید همهٔ ماژول‌های حذف‌شده را بازگردانید.',
    label: 'بازگرداندن ماژول‌های حذف‌شده',
  },
  reset: {
    description: 'انتخاب‌ها بازنشانی شدند. تا ویرایش بعدی می‌توانید پیش‌نویس خود را بازگردانید.',
    label: 'لغو بازنشانی',
  },
};

type DraftChange = keyof typeof undoMessages;

interface DraftSelection {
  readonly selected: ReadonlySet<ProvinceModule>;
  readonly automatic: ReadonlySet<ProvinceModule>;
}

interface Draft extends DraftSelection {
  readonly prerequisitesDismissed?: boolean;
  readonly previous?: DraftSelection & { readonly change: DraftChange };
}

interface RemovalPreview {
  readonly kind: 'removal';
  readonly targets: readonly ModuleOption[];
  readonly dependents: readonly ModuleOption[];
  readonly optional: readonly ModuleOption[];
  readonly remaining: ReadonlySet<ProvinceModule>;
}

type ComparisonRemovalMode = 'cascade' | 'selectedOnly' | 'combined';

type ModulePreview =
  | { readonly kind: 'addition'; readonly id: ProvinceModule; readonly fromComparison?: boolean }
  | { readonly kind: 'bulkAddition' }
  | {
      readonly kind: 'comparisonRemoval';
      readonly mode: ComparisonRemovalMode;
      readonly ids: readonly ProvinceModule[];
      readonly additions: readonly ProvinceModule[];
    }
  | RemovalPreview;

function count(value: number): string {
  return toPersianDigits(String(value));
}

// Match the exact download accepted by scripts/province-change-plan.mjs.
const PLAN_FORMAT = 'province-change-v1';
const EVIDENCE_FORMAT = 'province-change-evidence-v1';
const MAX_PLAN_BYTES = 4096;
const PREVIEW_FILE_COUNT = 2;
const fileLabelClass =
  'inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-border px-4 font-medium focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus';

function encodePlan(source: string, selected: ReadonlySet<ProvinceModule>): string {
  return JSON.stringify({ format: PLAN_FORMAT, source, modules: [...selected].sort() });
}

const reviewMessages = {
  reading: 'در حال بررسی فایل طرح…',
  size: 'یک فایل غیرخالی با حجم حداکثر ' + count(MAX_PLAN_BYTES) + ' بایت انتخاب کنید.',
  invalid: 'فایل طرح معتبر نیست. فایل اصلی طرح یا تطبیق مقصد را بدون ویرایش انتخاب کنید.',
  unreadable: 'خواندن فایل ممکن نشد. پیش‌نویس شما تغییر نکرد.',
  incomplete: 'یکی از پیش‌نیازهای ماژول‌های این طرح در فهرست ماژول‌ها موجود نیست.',
  unchanged: 'ماژول‌های این طرح با وضعیت فعلی یکسان است.',
};
type ImportMode = 'replace' | 'add';
interface FileConfirmation {
  // Every edit creates a new set, so confirmation is scoped to the exact draft reviewed.
  readonly draft: ReadonlySet<ProvinceModule>;
  readonly mode: ImportMode;
  // Null adds the entire file. Replacement keeps only explicitly chosen local modules.
  readonly choices: ReadonlySet<ProvinceModule> | null;
}
interface FileCandidate {
  readonly stage: 'original' | 'missing' | 'corrected';
  readonly selected: ReadonlySet<ProvinceModule>;
  readonly missing: readonly ModuleOption[];
  readonly confirmation?: FileConfirmation;
}
interface UnreadableFile {
  readonly stage: 'unreadable';
  readonly file: File;
  readonly attempt: number;
}
type ProfileCheck =
  | 'invalid'
  | 'unavailable'
  | {
      readonly stage: 'verified';
      readonly verifiedFor: string;
      readonly services: readonly ProvinceService[];
    };
interface ComparisonFile {
  readonly stage: 'stale' | 'evidence';
  // A plan fingerprints its source. Evidence fingerprints the exact target module set.
  readonly fingerprint: string;
  readonly fileModules: ReadonlySet<ProvinceModule>;
  readonly visiting?: ProvinceModule | undefined;
  readonly profile?: 'checking' | UnreadableFile | ProfileCheck;
}
type Inspection = keyof typeof reviewMessages | FileCandidate | ComparisonFile;
type Review = Exclude<Inspection, 'unreadable'> | UnreadableFile;

async function readLocalJson(
  file: File,
): Promise<'size' | 'unreadable' | 'invalid' | { raw: string; value: unknown }> {
  const { size } = file;
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_PLAN_BYTES) return 'size';
  let bytes: ArrayBuffer | null;
  try {
    // Probe one extra byte in the Blob view so a longer file cannot pass as a valid prefix.
    const part = file.slice(0, size + 1);
    if (part.size !== size) return 'size';
    bytes = await new Promise<ArrayBuffer | null>((resolve) => {
      const reader = new FileReader();
      // loadend also fires on error or abort, with no result.
      reader.onloadend = () => resolve(reader.result instanceof ArrayBuffer ? reader.result : null);
      reader.readAsArrayBuffer(part);
    });
  } catch {
    return 'unreadable';
  }
  if (!bytes) return 'unreadable';
  if (bytes.byteLength !== size) return 'size';
  try {
    // Preserve a BOM so JSON.parse rejects it just as the change-plan CLI does.
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(raw);
    return { raw, value };
  } catch {
    return 'invalid';
  }
}

function moduleList(options: readonly ModuleOption[]) {
  return z
    .array(z.enum(options.map((item) => item.id)))
    .min(1)
    .max(options.length);
}

async function profileDigest(
  provinceId: string,
  modules: readonly ProvinceModule[],
): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify([provinceId, [...modules].sort()]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

// The source fingerprint covers the province and active IDs, but not the dependency catalog.
function comparisonConfiguration(source: string, options: readonly ModuleOption[]): string {
  return JSON.stringify([source, options]);
}

const previewMessages = {
  idle: '',
  reading: 'در حال بررسی طرح و پیش‌نمایش تغییر…',
  pair: 'فایل طرح و فایل پیش‌نمایش تغییر را با هم انتخاب کنید.',
  size: 'هر دو فایل باید غیرخالی و حداکثر ' + count(MAX_PLAN_BYTES) + ' بایت باشند.',
  unreadable:
    'خواندن فایل‌ها ممکن نشد. همین دو فایل را دوباره بررسی کنید یا دو فایل دیگر انتخاب کنید.',
  invalid: 'ساختار فایل طرح یا پیش‌نمایش معتبر نیست.',
  proposal: 'طرح انتخابی با استان، وضعیت جاری یا پیش‌نویس این صفحه سازگار نیست.',
  mismatch: 'پیش‌نمایش با تغییرات این طرح سازگار نیست. خروجی تازهٔ همین طرح را بررسی کنید.',
  coverage: 'فهرست سرویس‌های این استقرار با پوشش پیش‌نمایش یکسان نیست. بررسی جداگانه لازم است.',
  unchecked: 'پیش‌نمایش با طرح سازگار است. پشتیبان جاری در پیش‌نمایش بررسی نشده است.',
  verified:
    'پیش‌نمایش با طرح سازگار است و از تأیید پشتیبان جاری خبر می‌دهد. این صفحه پشتیبان را بررسی نکرده است.',
} as const;
type PreviewStatus = keyof typeof previewMessages;
type PreviewReview =
  | Exclude<PreviewStatus, 'unreadable'>
  | { readonly stage: 'unreadable'; readonly files: readonly File[]; readonly attempt: number };

// The CLI projects modules onto service and setting names. No deployment ID or
// setting value is needed here. Keep this projection in sync with changePreview.
function expectedChangePreview(
  source: string,
  active: ReadonlySet<ProvinceModule>,
  selected: ReadonlySet<ProvinceModule>,
  rollbackBackup: 'unchecked' | 'verified',
) {
  const previous = [...active].sort();
  const modules = [...selected].sort();
  const target = { provinceId: source, modules };
  const prior = provinceServices({ provinceId: source, modules: previous });
  const next = provinceServices(target);
  const services = [...next].sort();
  const start = services.filter((service) => !prior.has(service));
  const retireCandidates = [...prior].filter((service) => !next.has(service)).sort();
  const database = (service: ProvinceService): string => databaseName({ service, label: service });
  const stems = services.map((service) => service.replaceAll('-', '_').toUpperCase());
  const databases = {
    retained: services.filter((service) => prior.has(service)).map(database),
    newlyRequired: start.map(database),
    retiring: retireCandidates.map(database),
  };
  return {
    kind: 'change-preview',
    enable: modules.filter((id) => !active.has(id)),
    disable: previous.filter((id) => !selected.has(id)),
    start,
    retireCandidates,
    databases,
    operatorActions: [
      {
        action: 'protect-in-place',
        databases: databases.retained,
        onRollback: 'reuse-compatible-live-data',
      },
      {
        action: 'prepare-without-overwrite',
        databases: databases.newlyRequired,
        onRollback: 'preserve-target-data',
      },
      {
        action:
          rollbackBackup === 'verified'
            ? 'review-retirement-after-cutover'
            : 'hold-for-verified-backup',
        databases: databases.retiring,
        onRollback: 'validate-preserved-data-before-reuse',
      },
    ].filter((step) => step.databases.length > 0),
    rollbackBackup,
    rollbackPrerequisites: {
      beforeChange: ['verify-current-backup', 'retain-current-bundle', 'save-reverse-proposal'],
      beforeRollback: ['verify-independent-target-backup', 'recheck-original-backup'],
    },
    target: {
      modules,
      services,
      notificationAssetSetting: provinceNotificationAssetSetting(target),
      databaseSettings: {
        runtime: stems.map((stem) => 'DATABASE_URL_' + stem).sort(),
        migrator: stems
          .flatMap((stem) => [
            'DATABASE_URL_' + stem + '_MIGRATOR',
            'POSTGRES_PASSWORD_' + stem + '_MIGRATOR',
          ])
          .sort(),
      },
    },
  };
}

interface ChangePreviewProps {
  source: string;
  proposal: string;
  active: ReadonlySet<ProvinceModule>;
  selected: ReadonlySet<ProvinceModule>;
  plan: ReturnType<typeof compare>;
}

async function checkChangePreview(
  files: readonly File[],
  { source, proposal, active, selected, plan }: ChangePreviewProps,
): Promise<PreviewStatus> {
  const [first, second] = files;
  if (!first || !second) return 'pair';
  const [a, b] = await Promise.all([readLocalJson(first), readLocalJson(second)]);
  // A known bad companion requires a new pair even if the other read failed.
  if (a === 'size' || b === 'size') return 'size';
  if (a === 'invalid' || b === 'invalid') return 'invalid';
  if (a === 'unreadable' || b === 'unreadable') return 'unreadable';
  // Only the canonical proposal carries the province and active-module fingerprint.
  const preview = a.raw.trim() === proposal ? b : b.raw.trim() === proposal ? a : null;
  if (!preview) return 'proposal';
  const report = z
    .object({ rollbackBackup: z.enum(['unchecked', 'verified']) })
    .safeParse(preview.value);
  if (!report.success) return 'invalid';
  const { rollbackBackup } = report.data;
  const expected = expectedChangePreview(source, active, selected, rollbackBackup);
  // Compare the entire CLI output, including action order and rollback conditions.
  // Checking the raw input also rejects duplicate fields silently lost in JSON.parse.
  const raw = preview.raw.trim().replaceAll('\r\n', '\n');
  if (raw !== JSON.stringify(expected, null, 2) && raw !== JSON.stringify(expected))
    return 'mismatch';
  // The CLI sees only the explicit profile. The web catalog can additionally
  // contain installed companion services, whose databases this file omits.
  const covers = (actual: ServiceMap, ids: readonly ProvinceService[]): boolean =>
    actual.size === ids.length && ids.every((id) => actual.has(id));
  if (
    !covers(plan.nextServices, expected.target.services) ||
    !covers(plan.newServices, expected.start) ||
    !covers(plan.retiredServices, expected.retireCandidates)
  )
    return 'coverage';
  return rollbackBackup;
}

// A different fingerprint alone cannot distinguish another province from a module change.
// Check both fingerprints locally. Never keep parsed contents or the province ID in planner state.
async function checkProfile(
  file: File,
  comparison: ComparisonFile,
  source: string,
  options: readonly ModuleOption[],
): Promise<ProfileCheck | 'unreadable'> {
  const input = await readLocalJson(file);
  if (input === 'unreadable') return input;
  if (typeof input === 'string') return 'invalid';
  const profile = z
    .strictObject({
      provinceId: z.string().regex(/^[^\s\p{Cc}\p{Cf}\p{Cs}]+$/u),
      modules: moduleList(options),
    })
    .safeParse(input.value);
  if (!profile.success) return 'invalid';
  const { provinceId, modules } = profile.data;
  const unique = new Set(modules);
  // Neither field permits whitespace in its values. Reject duplicate keys as well as IDs.
  if (
    input.raw.replace(/[ \r\n\t]/g, '') !== JSON.stringify(input.value) ||
    unique.size !== modules.length ||
    (comparison.stage === 'evidence' &&
      selectionChanges(options, unique, comparison.fileModules).changed) ||
    !compare(options, unique).valid
  )
    return 'invalid';
  const active = options.filter((item) => item.selected).map((item) => item.id);
  try {
    const [claimed, current] = await Promise.all([
      profileDigest(provinceId, modules),
      profileDigest(provinceId, active),
    ]);
    return claimed === comparison.fingerprint && current === source
      ? {
          stage: 'verified',
          verifiedFor: comparisonConfiguration(source, options),
          services: [...provinceServices(profile.data)],
        }
      : 'invalid';
  } catch {
    return 'unavailable';
  }
}

async function inspectPlan(
  file: File,
  source: string,
  options: readonly ModuleOption[],
): Promise<Inspection> {
  const input = await readLocalJson(file);
  if (typeof input === 'string') return input;
  const { raw, value } = input;
  const digest = z.string().regex(/^[a-f0-9]{64}$/);
  const modules = moduleList(options);
  const schema = z.discriminatedUnion('format', [
    z.strictObject({ format: z.literal(PLAN_FORMAT), source: digest, modules }),
    z.strictObject({ format: z.literal(EVIDENCE_FORMAT), targetDigest: digest, modules }),
  ]);
  const parsed = schema.safeParse(value);
  if (!parsed.success) return 'invalid';
  const selected = new Set(parsed.data.modules);
  // Re-encoding the set also rejects duplicate fields, repeated IDs and noncanonical order.
  if (parsed.data.format === EVIDENCE_FORMAT) {
    const { format, targetDigest } = parsed.data;
    const canonical = JSON.stringify({ format, targetDigest, modules: [...selected].sort() });
    if (raw.trim() !== canonical) return 'invalid';
    // Evidence must already include its entire dependency closure. Never repair or import it.
    if (!compare(options, selected).valid) return 'invalid';
    return { stage: 'evidence', fingerprint: targetDigest, fileModules: selected };
  }
  if (raw.trim() !== encodePlan(parsed.data.source, selected)) return 'invalid';
  // Preserve the original choices for comparison only, before any prerequisite repair.
  if (parsed.data.source !== source) {
    return { stage: 'stale', fingerprint: parsed.data.source, fileModules: selected };
  }
  const plan = compare(options, selected);
  if (plan.valid && !plan.changed) return 'unchanged';
  // Validate the entire closure before offering even a subset of this file.
  if (!plan.valid && !compare(options, plan.closure).valid) return 'incomplete';
  return {
    stage: plan.valid ? 'original' : 'missing',
    selected: plan.closure,
    missing: plan.missing,
  };
}

function dependencyClosure(
  options: readonly ModuleOption[],
  selected: ReadonlySet<ProvinceModule>,
): ReadonlySet<ProvinceModule> {
  const closure = new Set(selected);
  let previous = 0;
  while (previous !== closure.size) {
    previous = closure.size;
    for (const item of options) {
      if (closure.has(item.id)) for (const dep of item.requires) closure.add(dep);
    }
  }
  return closure;
}

function missingPrerequisitesFor(
  options: readonly ModuleOption[],
  selected: ReadonlySet<ProvinceModule>,
  item: ModuleOption,
): readonly ModuleOption[] | null {
  if (!item.requires.length) return [];
  // Follow even the prerequisites already selected, but never offer an incomplete chain.
  const chain = dependencyClosure(options, new Set([item.id]));
  const known = options.filter((option) => chain.has(option.id));
  if (known.length !== chain.size) return null;
  return known.filter((option) => option.id !== item.id && !selected.has(option.id));
}

type ServiceMap = ReadonlyMap<ProvinceService, string>;

function servicesById(items: readonly ModuleOption[]): ServiceMap {
  return new Map(
    items.flatMap((item) => item.services.map(({ service, label }) => [service, label] as const)),
  );
}

function serviceNames(services: ServiceMap): string[] {
  return [...new Set(services.values())];
}

// Representative API paths only. No user identifiers, requests or role decisions.
const paymentIntentPath = '/v1/payment-intents/sample';
const paymentRecheckPath = `${paymentIntentPath}/recheck` as const;
const paymentRecheckMethod = 'POST';
const paymentRecheckId = `${paymentRecheckMethod} ${paymentRecheckPath}` as const;
const paymentReconciliation = `${paymentIntentPath}/reconciliation` as const;
const paymentResolution = `${paymentReconciliation}/resolutions/sample` as const;
const suppliersPath = '/v1/suppliers';
const supplierDirectoryMethod = 'GET';
const supplierDirectoryId = `${supplierDirectoryMethod} ${suppliersPath}` as const;
const supplierDetailPath = `${suppliersPath}/sample` as const;
const ownerIssuancePath = '/v1/rewards/me/issuance';
const ownerPurchasePath = '/v1/rewards/me/purchase';
// The profile can preserve the module prerequisites. The server checks the fixture and owner.
const purchaseFixtureRoutes = [
  [`${ownerPurchasePath}/history`, 'economic', 'سابقهٔ آزمایشی خریدهای من'],
  [`${ownerPurchasePath}/statements`, 'economic', 'صورت‌حساب‌های آزمایشی خریدهای من'],
  [
    `${ownerPurchasePath}/compensation-receipts`,
    'economic',
    'رسیدهای آزمایشی کسر امتیاز بابت برگشت خریدهای من',
  ],
] as const;
const purchaseReversalsPath = `${ownerPurchasePath}/reversals` as const;
const assetPoliciesPath = '/v1/assets/sample/insurance-policies';
const claimsPath = '/v1/assets/sample/insurance-claims';
const claimDetailPath = `${claimsPath}/sample` as const;
const claimDecisionPath = `${claimDetailPath}/decision` as const;
const claimDecisionMethod = 'POST';
const claimDecisionId = `${claimDecisionMethod} ${claimDecisionPath}` as const;

// These owner reads in server/rewards.ts require a second module beyond the rewards gateway.
// The single purchase lookup here represents the shortcut from an order, not manual search.
function ownerReadModule(id: string): 'insurance' | 'parts' | undefined {
  if (id === ownerIssuancePath || id.startsWith(`${ownerIssuancePath}/`)) return 'insurance';
  if (id.startsWith(`${ownerPurchasePath}/`)) return 'parts';
  return undefined;
}

type ApiRoute = readonly [
  path: string,
  owner: ProvinceService,
  label: string,
  method?: 'GET' | 'POST',
];

const apiRoutes = [
  ['/v1/orders', 'marketplace', 'ثبت سفارش مستقیم قطعات'],
  ['/v1/aggregations', 'procurement', 'تجمیع نیازهای خرید گروهی'],
  ['/v1/rfqs', 'procurement', 'بررسی استعلام محرمانهٔ قیمت'],
  ['/v1/warehouses', 'inventory', 'مشاهدهٔ انبارها'],
  ['/v1/return-shipments', 'inventory', 'پیگیری حمل مرجوعی قطعات'],
  ['/v1/rewards/me', 'economic', 'مشاهدهٔ پاداش‌ها'],
  [`${ownerPurchasePath}/lookup`, 'economic', 'پیگیری امتیاز خرید من از صفحهٔ سفارش'],
  [`${ownerPurchasePath}/lookups`, 'economic', 'بررسی گروهی ارزیابی‌های خرید من'],
  [`${ownerPurchasePath}/details`, 'economic', 'جزئیات امتیاز خریدهای من'],
  ...purchaseFixtureRoutes,
  [`${purchaseReversalsPath}/lookup`, 'economic', 'پیگیری یک برگشت خرید من'],
  [`${purchaseReversalsPath}/lookups`, 'economic', 'بررسی گروهی برگشت‌های خرید من'],
  [`${purchaseReversalsPath}/details`, 'economic', 'جزئیات برگشت‌های خرید من'],
  [`${purchaseReversalsPath}/pending`, 'economic', 'درخواست‌های برگشت خرید من در دست بررسی'],
  [`${purchaseReversalsPath}/posted`, 'economic', 'برگشت‌های خرید من با امتیاز ثبت‌شده'],
  [`${purchaseReversalsPath}/unposted`, 'economic', 'برگشت‌های خرید من پیش از ثبت امتیاز'],
  [ownerIssuancePath, 'economic', 'سوابق امتیازهای من از صدور بیمه‌نامه'],
  [`${ownerIssuancePath}/outcomes`, 'economic', 'فهرست نتایج صدور بیمه‌نامه‌های من'],
  [`${ownerIssuancePath}/outcome`, 'economic', 'پیگیری نتیجهٔ صدور یک بیمه‌نامه'],
  [`${ownerIssuancePath}/revoked-outcomes`, 'economic', 'همهٔ ابطال‌های صدور بیمه‌نامه‌های من'],
  [`${ownerIssuancePath}/revocations`, 'economic', 'فهرست ابطال‌های پیش از ثبت امتیاز صدور'],
  [`${ownerIssuancePath}/revocation`, 'economic', 'پیگیری یک ابطال پیش از ثبت امتیاز صدور'],
  [suppliersPath, 'supplier', 'مشاهدهٔ فهرست تأمین‌کنندگان', supplierDirectoryMethod],
  [suppliersPath, 'supplier', 'ثبت تأمین‌کننده', 'POST'],
  [
    `${suppliersPath}/qualified`,
    'supplier',
    'مشاهدهٔ تأمین‌کنندگان واجد صلاحیت در یک دستهٔ فعالیت',
    supplierDirectoryMethod,
  ],
  [supplierDetailPath, 'supplier', 'مشاهدهٔ جزئیات تأمین‌کننده'],
  ['/v1/suppliers/sample/performance', 'supplier', 'مشاهدهٔ عملکرد تأمین‌کنندهٔ سازمان خود'],
  [`${suppliersPath}/registrations/lookup`, 'supplier', 'پیگیری رسید ثبت تأمین‌کننده', 'POST'],
  ['/v1/suppliers/qualifications', 'supplier', 'مشاهدهٔ صف بررسی صلاحیت تأمین‌کنندگان'],
  ['/v1/suppliers/sample/qualifications', 'supplier', 'ثبت یا اصلاح درخواست صلاحیت تأمین‌کننده'],
  ['/v1/suppliers/sample/qualifications/lookup', 'supplier', 'پیگیری درخواست صلاحیت تأمین‌کننده'],
  ['/v1/suppliers/sample/qualifications/sample/approve', 'supplier', 'تأیید صلاحیت تأمین‌کننده'],
  ['/v1/suppliers/sample/qualifications/sample/reject', 'supplier', 'رد صلاحیت تأمین‌کننده'],
  [
    '/v1/suppliers/sample/qualifications/sample/decision/lookup',
    'supplier',
    'پیگیری تصمیم دربارهٔ صلاحیت تأمین‌کننده',
  ],
  ['/v1/suppliers/sample/suspend', 'supplier', 'تعلیق تأمین‌کننده'],
  ['/v1/suppliers/sample/reinstate', 'supplier', 'رفع تعلیق تأمین‌کننده'],
  [
    '/v1/suppliers/sample/suspensions/lookup',
    'supplier',
    'پیگیری رسید تعلیق یا رفع تعلیق تأمین‌کننده',
  ],
  ['/v1/wallets/me', 'economic', 'مشاهدهٔ کیف پول'],
  [paymentIntentPath, 'economic', 'مشاهدهٔ وضعیت درخواست پرداخت', 'GET'],
  [paymentRecheckPath, 'economic', 'استعلام دوبارهٔ نتیجهٔ شارژ کیف پول', paymentRecheckMethod],
  ['/v1/payment-intents/reconciliation/escalated', 'economic', 'مشاهدهٔ صف رسیدگی به بازپرداخت‌ها'],
  [paymentReconciliation, 'economic', 'مشاهدهٔ پروندهٔ تطبیق پرداخت'],
  [`${paymentReconciliation}/requeue`, 'economic', 'بازگرداندن پروندهٔ پرداخت به صف بررسی'],
  [
    `${paymentReconciliation}/requeue/receipt`,
    'economic',
    'پیگیری رسید بازگشت پروندهٔ پرداخت به صف',
  ],
  [`${paymentReconciliation}/resolutions`, 'economic', 'ثبت پیشنهاد تعیین تکلیف بازپرداخت'],
  [`${paymentReconciliation}/resolutions/receipt`, 'economic', 'پیگیری رسید ثبت پیشنهاد بازپرداخت'],
  [`${paymentResolution}/approve`, 'economic', 'تأیید پیشنهاد تعیین تکلیف بازپرداخت'],
  [`${paymentResolution}/approve/receipt`, 'economic', 'پیگیری رسید تأیید پیشنهاد بازپرداخت'],
  [`${paymentResolution}/reject`, 'economic', 'رد پیشنهاد تعیین تکلیف بازپرداخت'],
  [`${paymentResolution}/reject/receipt`, 'economic', 'پیگیری رسید رد پیشنهاد بازپرداخت'],
  ['/v1/insurance-policies', 'asset', 'فهرست بیمه‌نامه‌ها'],
  [assetPoliciesPath, 'asset', 'بیمه‌نامه‌های دارایی', 'GET'],
  [assetPoliciesPath, 'asset', 'ثبت بیمه‌نامهٔ موجود برای دارایی', 'POST'],
  [claimsPath, 'asset', 'پیگیری خسارت بیمه', 'GET'],
  [claimsPath, 'asset', 'ثبت درخواست خسارت بیمه', 'POST'],
  [claimDetailPath, 'asset', 'مشاهدهٔ جزئیات پروندهٔ خسارت بیمه', 'GET'],
  // Approval and rejection are two bodies on the same gateway operation.
  [claimDecisionPath, 'asset', 'تأیید یا رد خسارت بیمه', claimDecisionMethod],
  ['/v1/assets/sample/insurance-quotes', 'asset', 'مقایسهٔ پیشنهادهای بیمه'],
  ['/v1/assets/sample/insurance-simulations', 'asset', 'شبیه‌سازی خرید و تمدید بیمه‌نامه'],
  [`${assetPoliciesPath}/issuance`, 'asset', 'بررسی وضعیت صدور بیمه‌نامه'],
  ['/v1/assets/sample', 'asset', 'مشاهدهٔ مشخصات دارایی'],
] as const satisfies readonly ApiRoute[];

// Compare method-specific operations while the province gate receives only the pathname.
const apiOperations = apiRoutes.map(([path, owner, label, method]) => ({
  id: method ? (`${method} ${path}` as const) : path,
  path,
  owner,
  label,
  required: provinceApiModule(path),
  history: false,
}));

// Documents are shared. Restoring the picker requires a supplier provider.
const credentialPicker = {
  id: 'supplier-credential-picker',
  owner: 'supplier',
  label: 'مسیر انتخاب سند برای درخواست صلاحیت تأمین‌کننده',
  required: undefined,
  history: false,
} as const;

const historyLabels = {
  WALLET_TOP_UP: 'سوابق شارژ کیف پول',
  MARKETPLACE_ORDER: 'سوابق سفارش مستقیم قطعات',
  PROCUREMENT_ORDER: 'سوابق سفارش‌های استعلام محرمانهٔ قیمت',
  PARTS: 'سوابق حوزهٔ قطعات',
  PROCUREMENT: 'سوابق حوزهٔ تدارکات',
  INSURANCE: 'سوابق حوزهٔ بیمه',
};

const operations = [
  ...apiOperations,
  credentialPicker,
  ...provinceTransactionRules.map(({ id, required }) => ({
    id,
    owner: 'economic' as const,
    label: historyLabels[id],
    required,
    history: true,
  })),
];

type Operation = (typeof operations)[number];
type OperationId = Operation['id'];

interface AccessChanges {
  readonly blocked: Operation[];
  readonly retained: string[];
  readonly added: string[];
}

interface ApiImpact {
  readonly operations: AccessChanges;
  readonly history: AccessChanges;
  readonly missing: Operation[];
  readonly includesCredentialPicker: boolean;
  readonly includesClaimDecision: boolean;
  readonly includesPaymentRecheck: boolean;
  readonly includesPurchaseFixture: boolean;
}

function missingCompanionModules(
  modules: ReadonlySet<ProvinceModule>,
  companions: readonly ProvinceService[],
): readonly ProvinceModule[] {
  return companions.length ? missingInstalledOperationModules([...modules]) : [];
}

function effectiveApiAccess(
  source: string,
  options: readonly ModuleOption[],
  companions: readonly ProvinceService[],
  modules: ReadonlySet<ProvinceModule>,
): ReadonlySet<OperationId> | null {
  if (missingCompanionModules(modules, companions).length) return null;
  // Check each module separately. A shared service supplied by another module
  // could otherwise hide a stale dependency, even with identical totals.
  for (const { id, services } of options) {
    if (!modules.has(id)) continue;
    const expected = new Set([
      ...provinceServices({ provinceId: source, modules: [id] }),
      ...companions,
    ]);
    if (
      services.length !== expected.size ||
      !services.every(({ service }) => expected.delete(service))
    )
      return null;
  }
  const services = provinceServices({ provinceId: source, modules: [...modules] });
  const hasModule = (id: ProvinceModule | undefined): boolean =>
    id === undefined || modules.has(id);
  const hasService = (id: ProvinceService): boolean => services.has(id) || companions.includes(id);
  const enabled = new Set<OperationId>();
  for (const { id, path, owner } of apiOperations) {
    if (!provinceApiAvailable(path, hasModule, hasService)) continue;
    if (!hasModule(ownerReadModule(path))) continue;
    if (!hasService(owner)) return null;
    enabled.add(id);
  }
  if (
    enabled.has(supplierDirectoryId) &&
    enabled.has(supplierDetailPath) &&
    provinceApiAvailable('/v1/documents', hasModule, hasService)
  ) {
    enabled.add(credentialPicker.id);
  }
  if (provinceApiAvailable('/v1/transactions', hasModule, hasService)) {
    const { types, lines } = provinceTransactionScope(hasModule);
    for (const id of [...types, ...lines]) enabled.add(id);
  }
  return enabled;
}

function reviewApiAccess(
  before: ReadonlySet<OperationId> | null,
  after: ReadonlySet<OperationId> | null,
  required: ReadonlySet<OperationId>,
): ApiImpact | null {
  if (!before || !after) return null;
  const impact: ApiImpact = {
    operations: { blocked: [], retained: [], added: [] },
    history: { blocked: [], retained: [], added: [] },
    missing: operations.filter(({ id }) => required.has(id) && !after.has(id)),
    includesCredentialPicker: before.has(credentialPicker.id) || after.has(credentialPicker.id),
    includesClaimDecision: before.has(claimDecisionId) || after.has(claimDecisionId),
    includesPaymentRecheck: before.has(paymentRecheckId) || after.has(paymentRecheckId),
    includesPurchaseFixture: purchaseFixtureRoutes.some(
      ([path]) => before.has(path) || after.has(path),
    ),
  };
  for (const operation of operations) {
    const { id, label, history } = operation;
    const group = history ? impact.history : impact.operations;
    if (before.has(id) && after.has(id)) group.retained.push(label);
    else if (before.has(id)) group.blocked.push(operation);
    else if (after.has(id)) group.added.push(label);
  }
  return impact;
}

type ModuleRenderer = (item: ModuleOption) => ReactElement;

function changes(
  title: string,
  items: readonly string[] | readonly ModuleOption[],
  renderModule?: ModuleRenderer,
): ReactElement | null {
  if (!items.length) return null;
  return (
    <div className="grid gap-1 border-t border-border py-3">
      <dt className="text-xs font-medium text-content-muted">{title}</dt>
      <dd className="text-sm font-medium leading-7 text-content">
        {items.map((item, index) => (
          <Fragment key={typeof item === 'string' ? item : item.id}>
            {index > 0 && '، '}
            {typeof item === 'string' ? item : (renderModule?.(item) ?? item.label)}
          </Fragment>
        ))}
      </dd>
    </div>
  );
}

function WalletHistoryImpact({
  history,
  children,
}: {
  history: AccessChanges;
  children: ReactNode;
}): ReactElement | null {
  const { blocked, retained, added } = history;
  if (!blocked.length && !retained.length && !added.length) return null;
  return (
    <div dir="rtl" role="group" aria-label="اثر طرح بر سوابق کیف پول">
      <h3 className="font-semibold text-content">اثر طرح بر سوابق کیف پول</h3>
      <p className="text-sm leading-6 text-content-muted">
        برای نمایش هر تراکنش، نوع آن و در صورت ثبت، حوزهٔ فعالیت آن هم باید در دسترس باشند. پیش‌نویس
        دسترسی فعلی را تغییر نمی‌دهد.
      </p>
      <dl>
        {changes(
          'سوابقی که از دسترس خارج می‌شوند',
          blocked.map(({ label }) => label),
        )}
        {changes('سوابقی که در دسترس می‌مانند', retained)}
        {changes('سوابقی که در دسترس قرار می‌گیرند', added)}
      </dl>
      {blocked.length > 0 && <div className="flex flex-wrap gap-2">{children}</div>}
    </div>
  );
}

function PrerequisiteList({
  options,
  selected,
  missing,
  renderModule,
}: {
  options: readonly ModuleOption[];
  selected: ReadonlySet<ProvinceModule>;
  missing: readonly ModuleOption[];
  renderModule?: ModuleRenderer | undefined;
}): ReactElement {
  return (
    <ul className="mt-1 list-inside list-disc">
      {missing.map((dep) => (
        <li key={dep.id}>
          {renderModule?.(dep) ?? dep.label} برای{' '}
          {options
            .filter((item) => selected.has(item.id) && item.requires.includes(dep.id))
            .map((item) => item.label)
            .join(' و ')}
        </li>
      ))}
    </ul>
  );
}

function compareFileModules(
  options: readonly ModuleOption[],
  file: ComparisonFile,
  source: string,
  draft: ReadonlySet<ProvinceModule>,
  companions: readonly ProvinceService[],
) {
  const { fileModules, profile } = file;
  const evidence = file.stage === 'evidence';
  const plan = compareDeployment(options, fileModules, companions);
  const digestMatches = file.fingerprint === source;
  // Evidence matching just the fingerprint or just the active modules is contradictory.
  const canNavigate = !evidence || digestMatches === !plan.changed;
  const verifiedProfile =
    typeof profile === 'object' &&
    profile.stage === 'verified' &&
    profile.verifiedFor === comparisonConfiguration(source, options)
      ? profile
      : null;
  const verified = canNavigate && ((evidence && digestMatches) || verifiedProfile !== null);
  const ids = new Set(options.map((item) => item.id));
  const completeCatalog = plan.valid || compare(options, plan.closure).valid;
  const remaining = modulesOnlyIn(options, fileModules, draft);
  const outstanding = plan.missing.filter((item) => !draft.has(item.id));
  const consistentCatalog =
    completeCatalog &&
    ids.size === options.length &&
    options.every((item) => item.requires.every((id) => ids.has(id)));
  const canAddAll =
    consistentCatalog &&
    remaining.length + outstanding.length > 0 &&
    (!evidence || (plan.valid && compare(options, draft).valid));
  // Protect current prerequisites omitted by the old file and independent draft additions.
  const extra = modulesOnlyIn(options, draft, plan.closure);
  const removable = !evidence && consistentCatalog ? extra.filter((item) => item.selected) : [];
  return {
    ...plan,
    digestMatches,
    canNavigate,
    verified,
    verifiedProfile,
    completeCatalog,
    consistentCatalog,
    canAddAll,
    hasActions: canAddAll || removable.length > 0,
    addable: canAddAll && removable.length ? [...remaining, ...outstanding] : [],
    removable,
    remaining,
    extra,
    outstanding,
  };
}

function StalePlanWarning({
  options,
  comparison,
}: {
  options: readonly ModuleOption[];
  comparison: ReturnType<typeof compareFileModules>;
}): ReactElement {
  const { added, removed, changed, closure, missing, completeCatalog } = comparison;
  return (
    <Alert tone="warning" className="mt-3" title="طرح با نمایهٔ فعلی این استان هم‌خوان نیست.">
      <p>
        این فایل قابل اعمال نیست و پیش‌نویس شما را تغییر نمی‌دهد. برای ساخت طرح تازه، ماژول‌های
        دلخواه را همراه با پیش‌نیازهای فعلی انتخاب کنید.
      </p>
      {changed ? (
        <dl>
          {changes('ماژول‌های فایل که فعال نیستند', added)}
          {changes('ماژول‌های فعال که در فایل نیستند', removed)}
        </dl>
      ) : (
        <p>{reviewMessages.unchanged}</p>
      )}
      {missing.length > 0 && (
        <>
          <p className="font-medium">پیش‌نیازهای فعلی که در فایل نیستند</p>
          <PrerequisiteList options={options} selected={closure} missing={missing} />
        </>
      )}
      {!completeCatalog && <p>{reviewMessages.incomplete}</p>}
    </Alert>
  );
}

function ProfilePicker({
  purpose,
  status,
  onSelect,
}: {
  purpose: 'source' | 'target' | 'reverse';
  status: ComparisonFile['profile'];
  onSelect: (file: File | undefined, retryAttempt?: number) => void;
}): ReactElement {
  const id = useId();
  const picker = useRef<HTMLInputElement>(null);
  const target = purpose !== 'source';
  return (
    <div className="mt-3 space-y-2 border-t border-border pt-3">
      <p className="text-sm leading-6 text-content-muted" id={id + '-help'}>
        {purpose === 'reverse'
          ? 'برای دریافت طرح بازگشت، فایل JSON نمایهٔ مقصد همین طرح را انتخاب کنید'
          : target
            ? 'برای بررسی اثر طرح و ماژول‌های جاافتاده، فایل JSON نمایهٔ مقصد همین طرح را انتخاب کنید'
            : 'برای پیش‌نمایش افزودن یا حذف ماژول‌ها، جداگانه یا هم‌زمان، فایل JSON نمایهٔ استان در زمان ساخت طرح را انتخاب کنید'}{' '}
        (حداکثر {count(MAX_PLAN_BYTES)} بایت). تطبیق استان فقط در همین مرورگر انجام می‌شود. فایل
        ارسال یا ذخیره نمی‌شود.
      </p>
      <label className={fileLabelClass} htmlFor={id}>
        <FileSearch size={17} aria-hidden />
        <span id={id + '-label'}>
          {target ? 'انتخاب نمایهٔ مقصد طرح' : 'انتخاب نمایهٔ مبدأ طرح'}
        </span>
        <input
          ref={picker}
          id={id}
          className="sr-only"
          type="file"
          accept=".json,application/json"
          aria-labelledby={id + '-label'}
          aria-describedby={id + '-help'}
          onChange={(event) => {
            const { files } = event.currentTarget;
            const file = files?.length === 1 ? files[0] : undefined;
            event.currentTarget.value = '';
            onSelect(file);
          }}
        />
      </label>
      {status === 'checking' && (
        <p role="status">{target ? 'در حال تطبیق نمایهٔ مقصد…' : 'در حال تطبیق نمایهٔ مبدأ…'}</p>
      )}
      {typeof status === 'object' && status.stage === 'unreadable' && (
        <>
          <p role="alert">خواندن فایل نمایه ممکن نشد. پیش‌نویس شما تغییر نکرد.</p>
          <Button
            type="button"
            tone="secondary"
            onClick={() => {
              picker.current?.focus();
              onSelect(status.file, status.attempt);
            }}
          >
            <RotateCcw size={16} aria-hidden />
            تلاش دوباره برای خواندن فایل نمایه
          </Button>
        </>
      )}
      {typeof status === 'object' && status.stage === 'verified' && (
        <p role="alert">پیکربندی استان تغییر کرده است. نمایه را دوباره انتخاب کنید.</p>
      )}
      {status === 'invalid' && (
        <p role="alert">
          {target
            ? 'نمایهٔ مقصد معتبر نیست یا با فایل تطبیق و استان فعلی مطابقت ندارد.'
            : 'نمایهٔ مبدأ معتبر نیست یا با طرح و استان فعلی مطابقت ندارد.'}
        </p>
      )}
      {status === 'unavailable' && (
        <p role="alert">تطبیق امن نمایه در این مرورگر ممکن نیست. پیش‌نویس تغییر نکرد.</p>
      )}
    </div>
  );
}

function StaleDraftResult({
  panelId,
  options,
  comparison,
  controls,
  children,
}: {
  panelId: string;
  options: readonly ModuleOption[];
  comparison: ReturnType<typeof compareFileModules>;
  children: ReactNode;
  controls:
    | {
        link: ModuleRenderer;
        renderAddition: (item: ModuleOption) => ReactElement | null;
      }
    | undefined;
}): ReactElement {
  const { remaining, extra, outstanding, closure, completeCatalog } = comparison;
  const link = controls?.link;
  const hasDifferences = remaining.length + extra.length + outstanding.length > 0;
  return (
    <DraftComparison id={panelId + '-stale'} title="مقایسهٔ پیش‌نویس با فایل ناسازگار">
      {link && hasDifferences && <DraftNavigationHint />}
      {remaining.length + extra.length > 0 && (
        <dl>
          {changes('ماژول‌های فایل که در پیش‌نویس نیستند', remaining, link)}
          {changes('ماژول‌های پیش‌نویس خارج از فایل و پیش‌نیازهای آن', extra, link)}
        </dl>
      )}
      {controls && remaining.length > 0 && (
        <div className="my-2 flex flex-wrap gap-2">{remaining.map(controls.renderAddition)}</div>
      )}
      {outstanding.length > 0 && (
        <>
          <p className="font-medium">پیش‌نیازهای باقی‌مانده برای ماژول‌های فایل</p>
          <PrerequisiteList
            options={options}
            selected={closure}
            missing={outstanding}
            renderModule={link}
          />
        </>
      )}
      {children}
      {!hasDifferences && (
        <p>
          {completeCatalog
            ? 'پیش‌نویس با ماژول‌های فایل و پیش‌نیازهای فعلی آن‌ها یکسان است. فایل همچنان قابل اعمال نیست.'
            : 'به‌دلیل نبود برخی پیش‌نیازها در فهرست، مقایسه کامل نیست.'}
        </p>
      )}
    </DraftComparison>
  );
}

function EvidenceResult({
  comparison,
}: {
  comparison: ReturnType<typeof compareFileModules>;
}): ReactElement {
  const { digestMatches, added: inactive, removed: unexpected } = comparison;
  const sameModules = !comparison.changed;
  if (digestMatches && sameModules) {
    return (
      <Alert tone="success" className="mt-3" title="نمایهٔ فعال وب با مقصد طرح یکسان است.">
        اثر انگشت و فهرست ماژول‌ها مطابقت دارند. سلامت سرویس‌ها بررسی نشده است.
      </Alert>
    );
  }
  return (
    <Alert tone="warning" className="mt-3" title="نمایهٔ فعال وب با مقصد طرح هم‌خوان نیست.">
      {sameModules
        ? 'ماژول‌ها یکسان‌اند، اما اثر انگشت مقصد متفاوت است. استان و نسخهٔ فایل را بررسی کنید.'
        : 'فهرست ماژول‌های فعال با مقصد طرح تفاوت دارد. پیش از ویرایش، استان و نسخهٔ فایل را بررسی کنید.'}
      {!sameModules && (
        <dl>
          {changes('ماژول‌های مقصد که فعال نیستند', inactive)}
          {changes('ماژول‌های فعال خارج از طرح', unexpected)}
        </dl>
      )}
    </Alert>
  );
}

function modulesOnlyIn(
  options: readonly ModuleOption[],
  included: ReadonlySet<ProvinceModule>,
  excluded: ReadonlySet<ProvinceModule>,
): ModuleOption[] {
  return options.filter((x) => included.has(x.id) && !excluded.has(x.id));
}

function previewRemoval(
  options: readonly ModuleOption[],
  { selected, automatic }: DraftSelection,
  targets: readonly ModuleOption[],
  mode: ComparisonRemovalMode = 'cascade',
): RemovalPreview {
  const ids = new Set(targets.map((item) => item.id));
  // Keep unchecked dependents in the proposal so validation reports any broken prerequisites.
  if (mode === 'selectedOnly') {
    const remaining = new Set([...selected].filter((id) => !ids.has(id)));
    return { kind: 'removal', targets, remaining, dependents: [], optional: [] };
  }
  const dependents = options.filter(
    (item) =>
      !ids.has(item.id) &&
      selected.has(item.id) &&
      [...dependencyClosure(options, new Set([item.id]))].some((id) => ids.has(id)),
  );
  const removed = new Set([...ids, ...dependents.map((item) => item.id)]);
  const remaining = new Set([...selected].filter((key) => !removed.has(key)));

  // Only reconsider automatic additions in the removed chains. Every other
  // retained module protects its entire chain, even through a shared intermediate.
  const related = dependencyClosure(options, removed);
  const candidates = new Set(
    [...remaining].filter((key) => automatic.has(key) && related.has(key)),
  );
  const retained = new Set([...remaining].filter((key) => !candidates.has(key)));
  const optional = modulesOnlyIn(options, candidates, dependencyClosure(options, retained));
  return { kind: 'removal', targets, dependents, optional, remaining };
}

function selectionChanges(
  options: readonly ModuleOption[],
  before: ReadonlySet<ProvinceModule>,
  after: ReadonlySet<ProvinceModule>,
) {
  const added = modulesOnlyIn(options, after, before);
  const removed = modulesOnlyIn(options, before, after);
  return { added, removed, changed: added.length + removed.length > 0 };
}

function DraftComparison({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}): ReactElement {
  const titleId = useId();
  return (
    <section
      id={id}
      tabIndex={-1}
      aria-labelledby={titleId}
      className="mt-3 min-w-0 rounded-lg bg-surface-sunken p-4 text-sm leading-7 text-content focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus lg:col-span-2"
    >
      <h3 id={titleId} className="font-semibold">
        {title}
      </h3>
      <div aria-live="polite" aria-atomic="true">
        {children}
      </div>
    </section>
  );
}

function PlannerLink({
  targetId,
  children,
  onFollow,
}: {
  targetId: string;
  children: string;
  onFollow?: () => void;
}): ReactElement {
  return (
    <a
      href={'#' + targetId}
      className="inline-flex min-h-11 items-center text-sm font-medium text-accent-on-surface underline underline-offset-4 focus-visible:outline focus-visible:outline-2 focus-visible:outline-focus"
      onClick={(event) => {
        event.preventDefault();
        const target = event.currentTarget.ownerDocument.getElementById(targetId);
        if (!target) return;
        target.focus();
        onFollow?.();
      }}
    >
      {children}
    </a>
  );
}

function DraftNavigationHint(): ReactElement {
  return (
    <p className="text-content-muted">
      برای رفتن به گزینهٔ هر ماژول در پیش‌نویس، نام آن را انتخاب کنید. این کار انتخاب‌ها را تغییر
      نمی‌دهد.
    </p>
  );
}

function DraftEvidenceResult({
  panelId,
  link,
  difference,
  pendingChange,
  children,
}: {
  panelId: string;
  link: ModuleRenderer | undefined;
  difference: ReturnType<typeof selectionChanges> | null;
  pendingChange: ModulePreview['kind'] | undefined;
  children: ReactNode;
}): ReactElement {
  return (
    <DraftComparison id={panelId + '-evidence'} title="مقایسهٔ پیش‌نویس با مقصد طرح">
      {!difference ? (
        <p>
          {pendingChange === 'removal'
            ? 'برای ادامهٔ مقایسه، حذف از پیش‌نویس را تأیید یا لغو کنید.'
            : pendingChange === 'addition' || pendingChange === 'bulkAddition'
              ? 'برای ادامهٔ مقایسه، افزودن به پیش‌نویس را تأیید یا لغو کنید.'
              : 'برای مقایسه، دست‌کم یک ماژول را همراه با همهٔ پیش‌نیازهایش انتخاب کنید.'}
        </p>
      ) : difference.changed ? (
        <>
          {link && <DraftNavigationHint />}
          <dl>
            {changes('ماژول‌های مقصد که در پیش‌نویس نیستند', difference.added, link)}
            {changes('ماژول‌های پیش‌نویس خارج از طرح', difference.removed, link)}
          </dl>
          {children}
        </>
      ) : (
        <>
          <p>فهرست ماژول‌های پیش‌نویس با مقصد طرح یکسان است.</p>
          <p className="text-content-muted">
            یکسان بودن فهرست‌ها، اثر انگشت مقصد یا فعال شدن ماژول‌ها را تأیید نمی‌کند.
          </p>
          {children}
        </>
      )}
    </DraftComparison>
  );
}

function compare(options: readonly ModuleOption[], selected: ReadonlySet<ProvinceModule>) {
  const current = options.filter((item) => item.selected);
  const proposed = options.filter((item) => selected.has(item.id));
  const currentServices = servicesById(current);
  const nextServices = servicesById(proposed);
  const closure = dependencyClosure(options, selected);
  return {
    ...selectionChanges(options, new Set(current.map((item) => item.id)), selected),
    current,
    proposed,
    closure,
    missing: options.filter((x) => closure.has(x.id) && !selected.has(x.id)),
    valid: proposed.length === selected.size && closure.size === selected.size && selected.size > 0,
    nextServices,
    retainedServices: new Map([...nextServices].filter(([id]) => currentServices.has(id))),
    newServices: new Map([...nextServices].filter(([id]) => !currentServices.has(id))),
    retiredServices: new Map([...currentServices].filter(([id]) => !nextServices.has(id))),
  };
}

// A structurally valid selection can be edited locally even when it cannot be
// deployed with the services installed for this province.
function compareDeployment(
  options: readonly ModuleOption[],
  selected: ReadonlySet<ProvinceModule>,
  companions: readonly ProvinceService[],
) {
  const plan = compare(options, selected);
  const missingForOperations = missingCompanionModules(selected, companions);
  return {
    ...plan,
    canReview: plan.valid && !missingForOperations.length,
    missingForOperations: missingForOperations.map(
      (id) => options.find((item) => item.id === id)?.label ?? 'ماژول خارج از فهرست',
    ),
  };
}

function ChangePreview(props: ChangePreviewProps): ReactElement {
  const { plan } = props;
  const picker = useId();
  const control = useRef<HTMLInputElement>(null);
  const ticket = useRef(0);
  const [review, setReview] = useState<PreviewReview>('idle');
  const status = typeof review === 'string' ? review : review.stage;
  const matched = status === 'verified' || status === 'unchecked';

  useEffect(
    () => () => {
      ticket.current++;
    },
    [],
  );

  async function inspect(files: readonly File[]): Promise<void> {
    const attempt = ++ticket.current;
    setReview('reading');
    const result = await checkChangePreview(files, props);
    if (attempt !== ticket.current) return;
    setReview(result === 'unreadable' ? { stage: result, files, attempt } : result);
  }

  function select(event: ChangeEvent<HTMLInputElement>): void {
    const chosen = event.currentTarget.files;
    const files = chosen?.length === PREVIEW_FILE_COUNT ? Array.from(chosen) : [];
    event.currentTarget.value = '';
    void inspect(files);
  }

  function retry(): void {
    if (typeof review === 'string' || review.attempt !== ticket.current) return;
    control.current?.focus();
    void inspect(review.files);
  }

  return (
    <section
      dir="rtl"
      aria-labelledby={picker + '-title'}
      className="min-w-0 space-y-3 border-t border-border pt-3 text-sm leading-7"
    >
      <h3 id={picker + '-title'} className="font-semibold">
        بررسی پایگاه‌های داده پیش از فعال‌سازی
      </h3>
      <p id={picker + '-hint'} className="text-content-muted">
        فایل همین طرح و خروجی پیش‌فرض <bdi dir="ltr">province-change-plan.mjs</bdi> را با هم انتخاب
        کنید. هر فایل حداکثر {count(MAX_PLAN_BYTES)} بایت است و در همین مرورگر می‌ماند.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <label htmlFor={picker} className={fileLabelClass}>
          <FileSearch size={17} aria-hidden />
          <span id={picker + '-label'}>انتخاب طرح و پیش‌نمایش تغییر</span>
          <input
            ref={control}
            id={picker}
            type="file"
            multiple
            accept=".json,application/json"
            aria-labelledby={picker + '-label'}
            aria-describedby={picker + '-hint'}
            className="sr-only"
            onChange={select}
          />
        </label>
        {status === 'unreadable' && (
          <Button type="button" tone="secondary" onClick={retry}>
            <RotateCcw size={16} aria-hidden />
            تلاش دوباره برای خواندن طرح و پیش‌نمایش تغییر
          </Button>
        )}
        {status !== 'idle' && (
          <Button
            type="button"
            tone="secondary"
            onClick={() => {
              ticket.current++;
              setReview('idle');
              control.current?.focus();
            }}
          >
            <RotateCcw size={16} aria-hidden /> پاک کردن بررسی پیش‌نمایش تغییر
          </Button>
        )}
      </div>
      <p
        role={status === 'unreadable' ? 'alert' : undefined}
        aria-live={status === 'unreadable' ? undefined : 'polite'}
        aria-atomic="true"
      >
        {previewMessages[status]}
      </p>
      {matched && (
        <div className="space-y-2">
          <p>پیش از تغییر، پشتیبان جاری را بررسی کنید و بستهٔ جاری و طرح بازگشت را نگه دارید.</p>
          <dl>
            {changes(
              'پایگاه‌های این سرویس‌ها را در جای خود حفظ کنید',
              serviceNames(plan.retainedServices),
            )}
            {changes(
              'ابتدا وجود این پایگاه‌ها را بررسی کنید و آن‌ها را بدون بازنویسی داده‌های موجود آماده کنید',
              serviceNames(plan.newServices),
            )}
            {changes(
              status === 'verified'
                ? 'فقط پس از تأیید مستقل پشتیبان، انتقال و آزمون عملکرد مقصد، توقف این سرویس‌ها را بررسی کنید'
                : 'توقف این سرویس‌ها تا تأیید پشتیبان جاری ممنوع است',
              serviceNames(plan.retiredServices),
            )}
          </dl>
          {plan.retiredServices.size > 0 && (
            <p>
              پایگاه‌های سرویس‌های کنارگذاشته‌شده را نگه دارید و پیش از استفادهٔ دوباره اعتبارسنجی
              کنید.
            </p>
          )}
          <p>
            پیش از بازگشت، پشتیبان مستقل مقصد را تأیید و پشتیبان اولیه را دوباره بررسی کنید.
            داده‌های مقصد را حفظ کنید و سازگاری بستهٔ قبلی با داده‌های جاری را بسنجید. پشتیبان قدیمی
            را روی داده‌های جاری ننویسید.
          </p>
        </div>
      )}
      <p className="text-content-muted">
        پیش‌نمایش شناسهٔ استان ندارد. تطبیق محتوا منشأ فایل را اثبات نمی‌کند و مجوز فعال‌سازی، توقف
        سرویس یا حذف داده نیست.
      </p>
    </section>
  );
}

function previewImport(
  options: readonly ModuleOption[],
  file: ReadonlySet<ProvinceModule>,
  { draft, mode, choices }: FileConfirmation,
  companions: readonly ProvinceService[],
) {
  // Only additions bring their prerequisites automatically. Replacement keeps exactly
  // the local modules chosen for this file, so a dropped prerequisite must block it.
  const closure = mode === 'add' && choices ? dependencyClosure(options, choices) : null;
  const retained = mode === 'add' ? draft : [...draft].filter((id) => choices?.has(id));
  const next = new Set([...retained, ...(closure ?? file)]);
  const plan = compareDeployment(options, next, companions);
  const diff = selectionChanges(options, draft, next);
  return {
    next,
    plan,
    diff,
    kept: modulesOnlyIn(options, next, file),
    closure,
    required: closure && choices ? diff.added.filter((item) => !choices.has(item.id)) : [],
    blocked: !diff.changed || (mode === 'replace' && !plan.valid),
  };
}

interface PlanImpactProps {
  readonly plan: ReturnType<typeof compareDeployment>;
  readonly navigation: readonly NavigationFunction[];
  readonly showUnchanged?: boolean;
  readonly renderRetention?: ((item: ModuleOption) => ReactElement | null) | undefined;
}

function navigationChange(plan: PlanImpactProps['plan'], item: NavigationFunction) {
  const provides = ({ id }: ModuleOption): boolean => item.providers.includes(id);
  const remaining = plan.proposed.filter(provides);
  return {
    added: remaining.length > 0 && !plan.current.some(provides),
    lost: plan.removed.filter(provides),
    remaining,
  };
}

function RetainedDestinations({
  plan,
  navigation,
  destinationKeys,
  onRefusal,
}: Pick<PlanImpactProps, 'plan' | 'navigation'> & {
  destinationKeys: readonly string[];
  onRefusal: () => void;
}): ReactElement | null {
  const [pending, setPending] = useState(false);
  const retained = navigation.filter((item) => {
    const { added, remaining } = navigationChange(plan, item);
    return item.openAction && !added && remaining.length > 0;
  });
  if (!retained.length) return null;

  async function open(item: NavigationFunction, button: HTMLButtonElement): Promise<void> {
    if (pending || !item.openAction) return;
    setPending(true);
    let href: string | null = null;
    try {
      const result = await item.openAction(
        undefined,
        destinationKeys.length ? destinationKeys : undefined,
      );
      if (typeof result === 'string') href = result;
    } catch {
      // An expired action or an unavailable server also requires a fresh review.
    }
    // Editing the proposal, closing the planner or changing operator invalidates this click.
    if (!button.isConnected) return;
    setPending(false);
    if (!href?.startsWith('/')) return onRefusal();
    const link = document.createElement('a');
    link.href = href;
    if (link.origin !== window.location.origin) return onRefusal();
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.click();
  }

  const title = 'گزینه‌های فعلی که در طرح می‌مانند';
  return (
    <div role="group" aria-label={title} aria-busy={pending} dir="rtl">
      <p className="font-semibold">{title}</p>
      <p className="text-sm leading-7 text-content-muted">
        هر صفحه با دسترسی فعلی شما در زبانهٔ جدید باز می‌شود. پیش‌نویس اینجا می‌ماند و تنظیمات استان
        تغییر نمی‌کند.
      </p>
      <div className="flex flex-wrap gap-2">
        {retained.map((item) => (
          <Button
            key={item.label}
            type="button"
            tone="secondary"
            className="min-h-11"
            disabled={pending}
            onClick={(event) => void open(item, event.currentTarget)}
          >
            <ExternalLink size={17} aria-hidden />
            باز کردن {item.label}
            <span className="sr-only"> در زبانهٔ جدید</span>
          </Button>
        ))}
      </div>
      {pending && <p role="status">در حال بررسی دسترسی و تنظیمات…</p>}
    </div>
  );
}

function NavigationImpact({
  plan,
  navigation,
  renderRetention,
  showUnchanged,
  fileComparison = false,
}: PlanImpactProps & { fileComparison?: boolean }): ReactElement {
  const title = fileComparison ? 'اثر فایل بر فهرست فعلی شما' : 'اثر بر فهرست فعلی شما';
  const added: string[] = [];
  const removed: string[] = [];
  const retained: string[] = [];
  const unchanged: string[] = [];
  const affected = new Map<ModuleOption, string[]>();
  for (const item of navigation) {
    const change = navigationChange(plan, item);
    if (change.added) added.push(item.label);
    const { lost, remaining } = change;
    if (!lost.length) {
      if (showUnchanged && !change.added && remaining.length) unchanged.push(item.label);
      continue;
    }
    if (!remaining.length) {
      removed.push(item.label);
      for (const provider of lost) {
        affected.set(provider, [...(affected.get(provider) ?? []), item.label]);
      }
    } else if (item.service) {
      const modules = remaining.map(({ label }) => label).join(' و ');
      retained.push(`${item.label} (سرویس ${item.service} با ${modules})`);
    }
  }
  return (
    <div role="group" aria-label={title} dir="rtl">
      <p className="font-semibold">{title}</p>
      {fileComparison && (
        <p>این مقایسه بر اساس ماژول‌های فایل است. اثر ویرایش‌های پیش‌نویس را جداگانه بررسی کنید.</p>
      )}
      <p className="text-sm leading-7 text-content-muted">
        فقط گزینه‌های مجاز برای نقش و سازمان فعلی شما بررسی می‌شوند. این طرح دسترسی تازه‌ای نمی‌دهد.
      </p>
      {!removed.length && <p>با اجرای طرح، هیچ گزینه‌ای از فهرست فعلی شما حذف نمی‌شود.</p>}
      <dl>
        {changes('گزینه‌هایی که با اجرای طرح اضافه می‌شوند', added)}
        {changes('گزینه‌هایی که با اجرای طرح حذف می‌شوند', removed)}
        {changes('گزینه‌هایی که با سرویس مشترک می‌مانند', retained)}
        {changes('گزینه‌هایی که در دسترس می‌مانند', unchanged)}
      </dl>
      {renderRetention &&
        [...affected].map(([provider, labels]) => {
          const action = renderRetention(provider);
          return (
            action && (
              <div key={provider.id} className="mt-3 space-y-2">
                <p>برای حفظ دسترسی به {labels.join('، ')}</p>
                {action}
              </div>
            )
          );
        })}
    </div>
  );
}

function PlanImpact({
  plan,
  navigation,
  renderRetention,
  showUnchanged = false,
}: PlanImpactProps): ReactElement {
  const { added, removed, canReview, changed, nextServices, newServices, retiredServices } = plan;
  return (
    <>
      <dl>
        {changes('فعال‌سازی', added)}
        {changes('غیرفعال‌سازی', removed)}
        {canReview && changes('سرویس‌های موردنیاز جدید', serviceNames(newServices))}
        {canReview && changes('سرویس‌هایی که دیگر لازم نیستند', serviceNames(retiredServices))}
      </dl>
      {plan.missingForOperations.length > 0 && (
        <Alert tone="warning" title="پیش‌نیازهای سرویس‌های همراه کامل نیست.">
          برای بررسی و دریافت طرح، {plan.missingForOperations.join(' و ')} را به انتخاب‌ها
          بازگردانید.
        </Alert>
      )}
      {canReview && changed && !newServices.size && !retiredServices.size && (
        <p className="pb-3 text-sm text-content-muted">سرویس‌های موردنیاز تغییری نمی‌کنند.</p>
      )}
      {canReview && changed && (
        <NavigationImpact
          plan={plan}
          navigation={navigation}
          renderRetention={renderRetention}
          showUnchanged={showUnchanged}
        />
      )}
      {canReview && (
        <details className="border-t border-border py-3 text-sm">
          <summary className="cursor-pointer py-1 font-medium text-content focus-visible:outline-focus">
            سرویس‌های موردنیاز ({count(nextServices.size)})
          </summary>
          <p className="mt-2 leading-7 text-content-muted">
            {serviceNames(nextServices).join('، ')}
          </p>
        </details>
      )}
    </>
  );
}

function FileImpact({
  plan,
  navigation,
  renderRetention,
  options,
  replacing = false,
}: PlanImpactProps & {
  options: readonly ModuleOption[];
  replacing?: boolean;
}): ReactElement {
  return (
    <>
      <PlanImpact plan={plan} navigation={navigation} renderRetention={renderRetention} />
      {!plan.changed && <p>{reviewMessages.unchanged}</p>}
      {!plan.valid &&
        (compare(options, plan.closure).valid ? (
          <>
            <p>
              {replacing
                ? 'برای جایگزینی، پیش‌نیازها را هم حفظ کنید یا انتخاب ماژول وابسته را بردارید. اگر پیش‌نیازی در فهرست نیست، ابتدا آن را به پیش‌نویس بیفزایید.'
                : 'برای دریافت فایل طرح، پیش‌نیازهای پیش‌نویس را تکمیل کنید.'}
            </p>
            <PrerequisiteList options={options} selected={plan.closure} missing={plan.missing} />
          </>
        ) : (
          <p>{reviewMessages.incomplete}</p>
        ))}
      <p className="text-sm leading-7 text-content-muted">
        هم‌خوانی با نمایهٔ استان، اصالت فایل را تأیید نمی‌کند. تنظیمات فعال استان تغییر نمی‌کند.
        {replacing && ' با جایگزینی، فقط انتخاب‌های پیش‌نویس شما عوض می‌شوند.'}
      </p>
    </>
  );
}

function FileChoices({
  mode,
  available,
  choices,
  required,
  onChange,
}: {
  mode: ImportMode;
  available: readonly ModuleOption[];
  choices: ReadonlySet<ProvinceModule> | null;
  required: readonly ModuleOption[];
  onChange: (choices: ReadonlySet<ProvinceModule> | null) => void;
}): ReactElement {
  const group = useId();
  const adding = mode === 'add';
  return (
    <fieldset className="mb-3 min-w-0">
      <legend className="font-semibold text-content">
        {adding ? 'ماژول‌های جدید فایل' : 'حفظ ماژول‌های پیش‌نویس'}
      </legend>
      {adding && (
        <div className="flex flex-wrap gap-x-5 text-sm text-content">
          <label
            htmlFor={group + '-all'}
            className="flex min-h-11 cursor-pointer items-center gap-2"
          >
            <input
              id={group + '-all'}
              aria-labelledby={group + '-all-label'}
              type="radio"
              name={group}
              className="size-5 accent-accent"
              checked={choices === null}
              onChange={() => onChange(null)}
            />
            <span id={group + '-all-label'}>افزودن همه</span>
          </label>
          <label
            htmlFor={group + '-some'}
            className="flex min-h-11 cursor-pointer items-center gap-2"
          >
            <input
              id={group + '-some'}
              aria-labelledby={group + '-some-label'}
              type="radio"
              name={group}
              className="size-5 accent-accent"
              checked={choices !== null}
              onChange={() => onChange(new Set())}
            />
            <span id={group + '-some-label'}>انتخاب جداگانه</span>
          </label>
        </div>
      )}
      {choices && (
        <>
          <p className="text-sm leading-6 text-content-muted">
            {adding
              ? 'پیش‌نیازهای ماژول‌های انتخابی به‌طور خودکار افزوده می‌شوند.'
              : 'این ماژول‌ها در طرح فایل نیستند. هر کدام را که می‌خواهید در پیش‌نویس بماند، انتخاب کنید.'}
          </p>
          {available.map((item) => {
            const automatic = required.some((dep) => dep.id === item.id);
            return (
              <label
                key={item.id}
                htmlFor={group + '-' + item.id}
                className="flex min-h-11 items-center gap-2 border-t border-border text-sm text-content"
              >
                <input
                  id={group + '-' + item.id}
                  type="checkbox"
                  className="size-5 shrink-0 accent-accent"
                  aria-label={adding ? 'افزودن ' + item.label + ' از فایل' : 'حفظ ' + item.label}
                  checked={automatic || choices.has(item.id)}
                  disabled={automatic}
                  onChange={(event) => {
                    const next = new Set(choices);
                    if (event.currentTarget.checked) next.add(item.id);
                    else next.delete(item.id);
                    onChange(next);
                  }}
                />
                {item.label}
                {automatic && <span className="text-xs text-content-muted">پیش‌نیاز</span>}
              </label>
            );
          })}
        </>
      )}
    </fieldset>
  );
}

function ComparisonChoices({
  addable,
  removable,
  choices,
  onChange,
  onPreview,
}: {
  addable: readonly ModuleOption[];
  removable: readonly ModuleOption[];
  choices: ReadonlySet<ProvinceModule>;
  onChange: (next: ReadonlySet<ProvinceModule>) => void;
  onPreview: (targets: readonly ModuleOption[], additions: readonly ModuleOption[]) => void;
}): ReactElement {
  const group = useId();
  const targets = removable.filter(({ id }) => choices.has(id));
  const additions = addable.filter(({ id }) => choices.has(id));
  function choice(item: ModuleOption, action: 'افزودن' | 'حذف'): ReactElement {
    const id = group + '-' + item.id;
    const label = action + ' «' + item.label + '»';
    return (
      <label key={item.id} htmlFor={id} className="flex min-h-11 items-center gap-2">
        <input
          id={id}
          type="checkbox"
          className="size-5 shrink-0 accent-accent"
          aria-label={label}
          checked={choices.has(item.id)}
          onChange={(event) => {
            const next = new Set(choices);
            if (event.currentTarget.checked) next.add(item.id);
            else next.delete(item.id);
            onChange(next);
          }}
        />
        {label}
      </label>
    );
  }
  return (
    <>
      {addable.length > 0 && (
        <fieldset className="min-w-0" dir="rtl">
          <legend className="font-semibold">انتخاب ماژول‌ها برای افزودن هم‌زمان با حذف</legend>
          <p>
            برای تغییر هم‌زمان، موارد افزودنی و پیش‌نیازهای آن‌ها را اینجا انتخاب کنید و در بخش بعد
            دست‌کم یک مورد را برای حذف علامت بزنید.
          </p>
          {addable.map((item) => choice(item, 'افزودن'))}
        </fieldset>
      )}
      <fieldset className="min-w-0" dir="rtl">
        <legend className="font-semibold">انتخاب ماژول‌های اضافی برای حذف</legend>
        <p>
          فقط موارد انتخاب‌شده از پیش‌نویس حذف می‌شوند. اگر ماژولی که باقی می‌ماند به یکی از این
          موارد نیاز داشته باشد، تأیید حذف ممکن نیست.
        </p>
        {removable.map((item) => choice(item, 'حذف'))}
        <Button
          type="button"
          tone="secondary"
          className="min-h-11 max-w-full"
          disabled={!targets.length}
          onClick={() => onPreview(targets, additions)}
        >
          {additions.length
            ? 'پیش‌نمایش افزودن و حذف موارد انتخاب‌شده'
            : 'پیش‌نمایش حذف موارد انتخاب‌شده'}
        </Button>
      </fieldset>
    </>
  );
}

function CleanupChoices({
  removal,
  onChange,
}: {
  removal: RemovalPreview;
  onChange: (preview: RemovalPreview) => void;
}): ReactElement {
  const { optional, remaining } = removal;
  const group = useId();
  return (
    <fieldset className="mt-3 min-w-0">
      <legend className="font-semibold">پیش‌نیازهای قابل حذف</legend>
      <p className="mb-2">
        این پیش‌نیازها خودکار افزوده شده‌اند و با این تغییر دیگر لازم نیستند. فقط مواردی را که
        می‌خواهید از پیش‌نویس حذف شوند علامت بزنید.
      </p>
      {optional.map((item) => {
        const requiredBy = optional.find(
          (other) => remaining.has(other.id) && other.requires.includes(item.id),
        );
        const id = group + '-' + item.id;
        return (
          <label key={item.id} htmlFor={id} className="flex min-h-11 items-center gap-2">
            <input
              id={id}
              type="checkbox"
              className="size-5 shrink-0 accent-accent"
              checked={!remaining.has(item.id)}
              disabled={Boolean(requiredBy)}
              aria-label={'حذف ' + item.label}
              aria-describedby={requiredBy ? id + '-reason' : undefined}
              onChange={(event) => {
                const next = new Set(remaining);
                if (event.currentTarget.checked) next.delete(item.id);
                else {
                  // Keeping an intermediate also keeps its previously checked prerequisites.
                  const chain = dependencyClosure(optional, new Set([item.id]));
                  for (const dep of optional) if (chain.has(dep.id)) next.add(dep.id);
                }
                onChange({ ...removal, remaining: next });
              }}
            />
            <span>
              حذف {item.label}
              {requiredBy && (
                <span id={id + '-reason'} className="block text-xs leading-6">
                  پیش‌نیاز «{requiredBy.label}» است.
                </span>
              )}
            </span>
          </label>
        );
      })}
    </fieldset>
  );
}

interface PlannerProps {
  options: readonly ModuleOption[];
  companions?: readonly ProvinceService[];
  navigation?: readonly NavigationFunction[];
  checkDownloadAction?: (
    destinationKeys?: readonly string[],
  ) => Promise<boolean | DestinationReview>;
  source: string;
  editorKey?: string;
  children: ReactNode;
}

// Only an explicit fresh review can drop a destination that is no longer authorized.
async function checkReview(
  action: PlannerProps['checkDownloadAction'],
  keys: readonly string[],
): Promise<RequiredDestination[] | null> {
  if (!action) return null;
  if (!keys.length) return (await action()) === true ? [] : null;
  const result = await action(keys);
  if (
    !result ||
    typeof result !== 'object' ||
    !Array.isArray(result.destinations) ||
    result.destinations.length !== keys.length
  )
    return null;
  const confirmed: RequiredDestination[] = [];
  for (const [index, key] of keys.entries()) {
    const destination = result.destinations[index];
    if (destination === null) continue;
    if (destination?.key !== key) return null;
    confirmed.push(destination);
  }
  return confirmed;
}

function supportsDestination(
  destination: RequiredDestination,
  options: readonly ModuleOption[],
  modules: ReadonlySet<ProvinceModule>,
): boolean {
  return options.some(
    (item) =>
      destination.providers.includes(item.id) &&
      modules.has(item.id) &&
      missingPrerequisitesFor(options, modules, item)?.length === 0,
  );
}

interface RetainedEdits {
  readonly added: readonly ModuleOption[];
  readonly removed: readonly ModuleOption[];
  readonly automatic: ReadonlySet<ProvinceModule>;
  readonly requiredOperations: ReadonlySet<OperationId>;
  readonly destinationKeys: readonly string[];
}

function RefreshButton({ onRefresh }: { onRefresh: (refresh: () => void) => void }): ReactElement {
  const router = useRouter();
  return (
    <Button type="button" onClick={() => onRefresh(() => router.refresh())}>
      بازبینی با تنظیمات تازه
    </Button>
  );
}

function FreshModuleReview({
  edits,
  source,
  options,
  companions,
  checkDownloadAction,
  onRetry,
  onResolve,
}: {
  edits: RetainedEdits;
  source: string;
  options: readonly ModuleOption[];
  companions: readonly ProvinceService[];
  checkDownloadAction: PlannerProps['checkDownloadAction'];
  onRetry: (refresh: () => void) => void;
  onResolve: (draft: DraftSelection | null, destinations?: readonly RequiredDestination[]) => void;
}): ReactElement {
  const [result, setResult] = useState<{
    action: PlannerProps['checkDownloadAction'];
    review: RequiredDestination[] | null;
  } | null>(null);
  useEffect(() => {
    let active = true;
    async function validate(): Promise<void> {
      let review: RequiredDestination[] | null = null;
      try {
        review = await checkReview(checkDownloadAction, edits.destinationKeys);
      } catch {
        // A failed check cannot authorize a comparison or expose retained selections.
      }
      if (active) setResult({ action: checkDownloadAction, review });
    }
    void validate();
    return () => {
      active = false;
    };
  }, [checkDownloadAction, edits.destinationKeys]);

  if (!result || result.action !== checkDownloadAction)
    return <p role="status">در حال بررسی دسترسی و تنظیمات استان…</p>;
  if (!result.review)
    return (
      <Alert tone="warning" title="تأیید دسترسی و تنظیمات تازه ممکن نشد.">
        <RefreshButton onRefresh={onRetry} />
      </Alert>
    );

  // Replay only the operator's changes. Untouched modules follow the fresh source.
  const destinations = result.review;
  const invalidDestination = destinations.length < edits.destinationKeys.length;
  const multiple = edits.destinationKeys.length > 1;
  const selected = new Set(options.filter((item) => item.selected).map((item) => item.id));
  for (const { id } of edits.added) selected.add(id);
  for (const { id } of edits.removed) selected.delete(id);
  const unavailable = [...edits.added, ...edits.removed].filter(
    ({ id }) => !options.some((item) => item.id === id),
  );
  const plan = compareDeployment(options, selected, companions);
  const available = plan.canReview
    ? effectiveApiAccess(source, options, companions, selected)
    : null;
  const automatic = new Set(
    plan.added.filter(({ id }) => edits.automatic.has(id)).map(({ id }) => id),
  );
  return (
    <Section headingId="province-configuration" title="بازبینی تغییرات با تنظیمات تازه">
      <div dir="rtl" className="space-y-3">
        <p>ماژول‌هایی که ویرایش نکرده‌اید از تنظیمات تازه پیروی می‌کنند.</p>
        <dl>
          {changes('افزودن در پیش‌نویس قبلی', edits.added)}
          {changes('حذف در پیش‌نویس قبلی', edits.removed)}
          {changes('ماژول‌های فعال در تنظیمات تازه', plan.current)}
          {changes('افزودن به تنظیمات تازه', plan.added)}
          {changes('حذف از تنظیمات تازه', plan.removed)}
          {changes('ماژول‌های پیشنهادی پس از بازبینی', plan.proposed)}
          {changes(
            'عملیات ضروری انتخاب‌شده',
            operations
              .filter(({ id }) => edits.requiredOperations.has(id))
              .map(({ id, label }) =>
                available && !available.has(id) ? label + ' (در پیشنهاد در دسترس نیست)' : label,
              ),
          )}
          {changes('ماژول‌های خارج از فهرست تازه', unavailable)}
        </dl>
        {invalidDestination && (
          <Alert
            tone="warning"
            title={
              multiple
                ? 'تأیید همهٔ مقصدهای قبلی با دسترسی فعلی ممکن نیست.'
                : 'مقصد قبلی با دسترسی فعلی قابل تأیید نیست.'
            }
          >
            {multiple
              ? destinations.length
                ? 'در صورت ادامه، فقط مقصدهای تأییدشدهٔ زیر حفظ می‌شوند.'
                : 'در صورت ادامه، مقصدهای ضروری را دوباره انتخاب کنید.'
              : 'در صورت ادامه، مقصد ضروری را دوباره انتخاب کنید.'}
          </Alert>
        )}
        {destinations.map((destination) => (
          <p key={destination.key}>
            مقصد ضروری شما «{destination.label}» است.
            {!supportsDestination(destination, options, selected) &&
              ' برای دریافت طرح، یکی از ماژول‌های پشتیبان این مقصد را به پیش‌نویس بازگردانید.'}
          </p>
        ))}
        {unavailable.length ? (
          <Alert tone="warning" title="انتقال این تغییرات به فهرست تازه ممکن نیست.">
            برای شروع از تنظیمات تازه، تغییرات قبلی را کنار بگذارید.
          </Alert>
        ) : !plan.canReview ? (
          <Alert tone="warning" title="پیش‌نویس با تنظیمات تازه به اصلاح نیاز دارد.">
            <PrerequisiteList options={options} selected={selected} missing={plan.missing} />
            {plan.missingForOperations.length > 0 && (
              <p>برای حفظ عملیات نصب‌شده، {plan.missingForOperations.join(' و ')} را اضافه کنید.</p>
            )}
            {!selected.size && <p>حداقل یک ماژول انتخاب کنید.</p>}
            {selected.size > 0 && !plan.valid && !plan.missing.length && (
              <p>برخی پیش‌نیازها در فهرست تازه موجود نیستند.</p>
            )}
          </Alert>
        ) : !available ? (
          <Alert tone="warning" title="بررسی عملیات پیشنهادی ممکن نیست.">
            تا زمان تطبیق فهرست سرویس‌ها، دریافت فایل طرح ممکن نیست.
          </Alert>
        ) : !plan.changed ? (
          <p>تنظیمات تازه با انتخاب‌های پیشنهادی یکسان است.</p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          {!unavailable.length && (
            <Button type="button" onClick={() => onResolve({ selected, automatic }, destinations)}>
              {invalidDestination
                ? multiple
                  ? 'ادامهٔ ویرایش بدون مقصدهای تأییدنشده'
                  : 'ادامهٔ ویرایش بدون مقصد قبلی'
                : 'ادامهٔ ویرایش با این انتخاب‌ها'}
            </Button>
          )}
          <Button type="button" tone="secondary" onClick={() => onResolve(null)}>
            کنار گذاشتن تغییرات قبلی
          </Button>
        </div>
      </div>
    </Section>
  );
}

/** Only this in-memory handoff survives an explicit refresh within the same operator scope. */
export function ProvincePlanner({ editorKey, ...props }: PlannerProps): ReactElement {
  const [attempt, setAttempt] = useState<{ id: number; edits: RetainedEdits | null }>({
    id: 0,
    edits: null,
  });
  const [refreshing, startRefresh] = useTransition();
  function requestReview(edits: RetainedEdits, refresh: () => void): void {
    setAttempt((previous) => ({ id: previous.id + 1, edits }));
    startRefresh(refresh);
  }
  if (refreshing) return <p role="status">در حال دریافت تنظیمات تازهٔ استان…</p>;
  return (
    <PlannerEditor
      key={`${editorKey ?? props.source}-${attempt.id}`}
      {...props}
      retained={attempt.edits}
      requestReview={requestReview}
      finishReview={() => setAttempt({ ...attempt, edits: null })}
    />
  );
}

/** A local draft; neither this view nor its export changes runtime configuration. */
function PlannerEditor({
  options,
  companions = [],
  navigation = [],
  checkDownloadAction,
  source,
  children,
  retained,
  requestReview,
  finishReview,
}: PlannerProps & {
  retained: RetainedEdits | null;
  requestReview: (edits: RetainedEdits, refresh: () => void) => void;
  finishReview: () => void;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const [reviewRequired, setReviewRequired] = useState(false);
  const [requiredDestinations, setRequiredDestinations] = useState<readonly RequiredDestination[]>(
    [],
  );
  const destinationKeys = useMemo(
    () => requiredDestinations.map(({ key }) => key),
    [requiredDestinations],
  );
  const [choosing, setChoosing] = useState(false);
  const destinations = navigation.filter(
    (entry) => entry.openAction && !requiredDestinations.some(({ label }) => label === entry.label),
  );
  const checkExport = useCallback(async (): Promise<boolean> => {
    const checked = await checkReview(checkDownloadAction, destinationKeys);
    return checked?.length === destinationKeys.length;
  }, [checkDownloadAction, destinationKeys]);
  const reviewNotice = useRef<HTMLDivElement>(null);
  const active = new Set(options.filter((item) => item.selected).map((item) => item.id));
  const [requiredOperations, setRequiredOperations] = useState<ReadonlySet<OperationId>>(
    () => new Set(),
  );
  const [draft, setDraft] = useState<Draft>(() => ({ selected: active, automatic: new Set() }));
  const { selected, automatic, previous } = draft;
  const [request, setPending] = useState<ModulePreview | null>(null);
  const [comparisonChoices, setComparisonChoices] = useState<ReadonlySet<ProvinceModule>>(
    () => new Set(),
  );
  const trigger = useRef<HTMLInputElement>(null);
  const [review, setReview] = useState<Review | null>(null);
  const checkedFile = typeof review === 'string' ? null : review;
  const unreadable = checkedFile?.stage === 'unreadable' ? checkedFile : null;
  const message = typeof review === 'string' ? review : unreadable?.stage;
  const comparisonFile =
    checkedFile?.stage === 'stale' || checkedFile?.stage === 'evidence' ? checkedFile : null;
  const comparison = comparisonFile
    ? compareFileModules(options, comparisonFile, source, selected, companions)
    : null;
  const stale = comparisonFile?.stage === 'stale' ? comparisonFile : null;
  const staleComparison = stale ? comparison : null;
  const evidence = comparisonFile?.stage === 'evidence' ? comparisonFile : null;
  const candidate =
    checkedFile?.stage === 'original' ||
    checkedFile?.stage === 'missing' ||
    checkedFile?.stage === 'corrected'
      ? checkedFile
      : null;
  const filePlan =
    candidate && candidate.stage !== 'missing'
      ? compareDeployment(options, candidate.selected, companions)
      : null;
  const incoming = filePlan?.valid && filePlan.changed ? candidate : null;
  const draftDiff = incoming ? selectionChanges(options, selected, incoming.selected) : null;
  const confirmation = incoming?.confirmation?.draft === selected ? incoming.confirmation : null;
  const mode = confirmation?.mode;
  const adding = mode === 'add';
  const reviewed =
    incoming && confirmation
      ? previewImport(options, incoming.selected, confirmation, companions)
      : null;
  const available = adding ? draftDiff?.added : draftDiff?.removed;
  const readId = useRef(0);
  const picker = useRef<HTMLInputElement>(null);
  const fileSummary = useRef<HTMLParagraphElement>(null);
  const verifiedActions = useRef<HTMLDivElement>(null);
  const confirmationSummary = useRef<HTMLElement>(null);
  const preview = useRef<HTMLElement>(null);
  const panelId = useId();
  const backupStatusId = useId();
  const helpId = useId();
  const navigable = comparison?.canNavigate ? comparisonFile : null;
  const linkToControl = navigable
    ? (item: ModuleOption): ReactElement => (
        <PlannerLink
          targetId={panelId + '-' + item.id}
          onFollow={() => setReview({ ...navigable, visiting: item.id })}
        >
          {item.label}
        </PlannerLink>
      )
    : undefined;
  const rows = open
    ? options.map((item) => ({
        item,
        missingForRow: missingPrerequisitesFor(options, selected, item),
      }))
    : [];
  const verified = comparison?.verified;
  if (comparisonChoices.size && !staleComparison?.verified) setComparisonChoices(new Set());

  function requestRemoval(
    targets: readonly ModuleOption[],
    mode: ComparisonRemovalMode = 'cascade',
    additions: readonly ModuleOption[] = [],
  ): void {
    setPending({
      kind: 'comparisonRemoval',
      mode,
      ids: targets.map((item) => item.id),
      additions: additions.map((item) => item.id),
    });
  }

  const comparisonRemoval = request?.kind === 'comparisonRemoval';
  const selectedRemoval = comparisonRemoval && request.mode === 'selectedOnly';
  const mixedSelection = selectedRemoval && request.additions.length > 0;
  const combineAll = comparisonRemoval && request.mode === 'combined';
  const combined = combineAll || mixedSelection;
  const bulkPending = request?.kind === 'bulkAddition';
  const bulk = (bulkPending || combineAll) && verified && comparison?.canAddAll ? comparison : null;
  // Resolve both sides from the same verified comparison. Never fall back to a partial edit.
  const additions =
    mixedSelection && staleComparison?.verified
      ? staleComparison.addable.filter((item) => request.additions.includes(item.id))
      : [];
  const targets =
    comparisonRemoval && staleComparison?.verified && (!combineAll || bulk)
      ? staleComparison.removable.filter((item) => request.ids.includes(item.id))
      : [];
  const pending = comparisonRemoval
    ? targets.length > 0 &&
      targets.length === request.ids.length &&
      additions.length === request.additions.length
      ? previewRemoval(options, draft, targets, request.mode)
      : null
    : bulkPending && !bulk
      ? null
      : request;
  // A discarded confirmation must not reappear if the previous catalog returns.
  if (request && !pending) setPending(null);
  const removal = pending?.kind === 'removal' ? pending : null;
  const bulkRemoval = combined || selectedRemoval || targets.length > 1;
  const pendingId =
    pending?.kind === 'addition' ? pending.id : bulkRemoval ? undefined : removal?.targets[0]?.id;
  const fromComparison =
    comparisonRemoval || bulkPending || (pending?.kind === 'addition' && pending.fromComparison);
  const pendingRow =
    pendingId && (!fromComparison || staleComparison?.completeCatalog)
      ? rows.find(({ item }) => item.id === pendingId)
      : undefined;
  const prerequisites = bulk
    ? bulk.outstanding
    : pending?.kind === 'addition'
      ? pendingRow?.missingForRow
      : null;
  // Validate and commit the final selection once, even when removing the only active module.
  const proposed = bulk
    ? new Set([...(removal?.remaining ?? selected), ...bulk.closure])
    : removal
      ? new Set([...removal.remaining, ...additions.map(({ id }) => id)])
      : pendingRow && prerequisites?.length
        ? new Set([...selected, pendingRow.item.id, ...prerequisites.map((dep) => dep.id)])
        : selected;
  const plan = compareDeployment(options, proposed, companions);
  const { missing, nextServices, changed, valid } = plan;
  // A known prerequisite can itself require a module absent from the catalog.
  const completion =
    missing.length > 0 ? compareDeployment(options, plan.closure, companions) : null;
  const canEditPrerequisites = !pending && !confirmation;
  const canComplete = completion?.valid && canEditPrerequisites;
  const canRepairRemoval = removal && pendingRow && !confirmation && completion?.valid;
  const unavailableChains =
    removal && !valid && !completion?.valid
      ? rows.filter(({ item, missingForRow }) => proposed.has(item.id) && missingForRow === null)
      : [];
  // Reset must save the checked draft, never an unconfirmed preview.
  const draftChanged = pending ? selectionChanges(options, active, selected).changed : changed;
  const moduleUndo =
    previous?.change === 'removal' ||
    previous?.change === 'addition' ||
    previous?.change === 'bulkAddition' ||
    previous?.change === 'combined' ||
    previous?.change === 'singleAddition' ||
    previous?.change === 'prerequisites';
  const canResetDraft = draftChanged || moduleUndo;
  const validatedDraft = !pending && plan.canReview ? selected : null;
  const activeAccess = open ? effectiveApiAccess(source, options, companions, active) : null;
  function reviewTarget(target: ReadonlySet<ProvinceModule>): ApiImpact | null {
    return reviewApiAccess(
      activeAccess,
      effectiveApiAccess(source, options, companions, target),
      requiredOperations,
    );
  }
  const reviewAccess = plan.canReview && changed && (!pending || mixedSelection);
  const access = reviewAccess ? reviewTarget(proposed) : null;
  const blockedOwnerReads =
    access?.operations.blocked.filter(({ id }) => ownerReadModule(id) !== undefined) ?? [];
  const canRestoreModule = validatedDraft && access && !confirmation && (!review || verified);
  // A selected mix must be valid as a whole, with a consistent gateway projection.
  const canConfirm = removal
    ? (bulkRemoval || Boolean(pendingRow)) && valid && (!mixedSelection || access !== null)
    : Boolean(bulk || prerequisites?.length);
  function restoresOperation(item: ModuleOption, { id, required, owner }: Operation): boolean {
    // Suggest inactive providers only for requirements lost from the refreshed source.
    if (proposed.has(item.id) || (!item.selected && activeAccess?.has(id))) return false;
    const companion = ownerReadModule(id);
    if (companion) return item.id === required || item.id === companion;
    // A retained line (e.g. insurance) may still lose its last economic provider.
    return required && !proposed.has(required)
      ? item.id === required
      : item.services.some(({ service }) => service === owner);
  }
  // Review the actual replacement or additions, including any modules retained by the operator.
  const fileTarget = reviewed
    ? reviewed.plan.canReview && reviewed.next
    : filePlan?.canReview && incoming?.selected;
  const fileAccess = fileTarget && requiredOperations.size ? reviewTarget(fileTarget) : null;
  const missingDestinations = requiredDestinations.filter(
    (destination) => !supportsDestination(destination, options, proposed),
  );
  const fileMissingDestinations = fileTarget
    ? requiredDestinations.filter(
        (destination) => !supportsDestination(destination, options, fileTarget),
      )
    : [];
  const proposal =
    validatedDraft && access && !access.missing.length && !choosing && !missingDestinations.length
      ? encodePlan(source, validatedDraft)
      : null;
  const evidenceDiff =
    evidence && validatedDraft
      ? selectionChanges(options, validatedDraft, evidence.fileModules)
      : null;
  // The reverse plan starts at the reviewed target and must restore a valid active selection.
  const reverseTarget =
    evidence &&
    proposal &&
    evidenceDiff &&
    !evidenceDiff.changed &&
    comparison?.consistentCatalog &&
    comparison.canReview &&
    !comparison.digestMatches &&
    compare(options, active).valid
      ? evidence.fingerprint
      : null;
  // Only a verified target can show its navigation changes independently of the draft.
  const compareNavigation =
    validatedDraft &&
    comparison?.canReview &&
    comparison.consistentCatalog &&
    navigation.some((item) => {
      const { added, lost } = navigationChange(comparison, item);
      return added || lost.length > 0;
    });
  const hasComparisonActions =
    !pending &&
    comparison &&
    (comparison.hasActions || reverseTarget !== null || compareNavigation);

  useEffect(() => {
    if (pendingId || bulkPending || bulkRemoval) preview.current?.focus();
  }, [pendingId, bulkPending, bulkRemoval]);

  useEffect(() => {
    // The verified action replaces the file picker. Respect focus moved during the read.
    if (verified && document.activeElement === document.body) {
      const actions = verifiedActions.current;
      (actions?.querySelector<HTMLElement>('button, a[download]') ?? actions)?.focus();
    }
  }, [verified]);

  useEffect(() => {
    if (candidate?.stage === 'corrected') fileSummary.current?.focus();
  }, [candidate?.stage]);

  useEffect(() => {
    if (mode) confirmationSummary.current?.focus();
  }, [mode]);

  useEffect(() => {
    if (reviewRequired) reviewNotice.current?.focus();
  }, [reviewRequired]);

  if (retained) {
    return (
      <FreshModuleReview
        edits={retained}
        source={source}
        options={options}
        companions={companions}
        checkDownloadAction={checkDownloadAction}
        onRetry={(refresh) => requestReview(retained, refresh)}
        onResolve={(selection, retainedDestinations) => {
          if (selection) {
            setDraft(selection);
            setRequiredOperations(retained.requiredOperations);
            setRequiredDestinations(retainedDestinations ?? []);
            setOpen(true);
          }
          finishReview();
        }}
      />
    );
  }

  function refreshDraft(refresh: () => void): void {
    requestReview(
      {
        ...selectionChanges(options, active, selected),
        automatic,
        requiredOperations,
        destinationKeys,
      },
      refresh,
    );
  }

  async function retainDestination(control: HTMLSelectElement): Promise<void> {
    if (!control.value) return;
    const entry = destinations[Number(control.value)];
    if (choosing || !entry?.openAction) return;
    setChoosing(true);
    try {
      const result = await entry.openAction(
        'retain',
        destinationKeys.length ? destinationKeys : undefined,
      );
      if (!control.isConnected) return;
      if (
        !result ||
        typeof result !== 'object' ||
        result.label !== entry.label ||
        requiredDestinations.some(({ key }) => key === result.key)
      ) {
        setReviewRequired(true);
        return;
      }
      setRequiredDestinations((previous) => [...previous, result]);
    } catch {
      if (control.isConnected) setReviewRequired(true);
    } finally {
      setChoosing(false);
    }
  }

  function clearReview(): void {
    readId.current++;
    setReview(null);
  }

  function clearReviewForDraftChange(): void {
    if (!stale && !evidence) clearReview();
  }

  function discardFile(): void {
    if (fromComparison) setPending(null);
    clearReview();
    picker.current?.focus();
  }

  function updateDraft(
    next: ReadonlySet<ProvinceModule>,
    change?: DraftChange,
    {
      added = [],
      retained = automatic,
    }: { added?: readonly ModuleOption[]; retained?: ReadonlySet<ProvinceModule> } = {},
  ): void {
    setPending(null);
    setComparisonChoices(new Set());
    const nextAutomatic = new Set([...retained].filter((id) => next.has(id)));
    for (const item of added) {
      if (!item.selected && !selected.has(item.id)) nextAutomatic.add(item.id);
    }
    const revised = { selected: next, automatic: nextAutomatic };
    // Keep only the selection before this action, never an older undo chain.
    setDraft(change ? { ...revised, previous: { change, selected, automatic } } : revised);
  }

  function togglePrerequisitePreview(): void {
    setDraft({ ...draft, prerequisitesDismissed: !draft.prerequisitesDismissed });
    preview.current?.focus();
  }

  function completePrerequisites(additions: readonly ModuleOption[]): void {
    clearReviewForDraftChange();
    updateDraft(new Set([...selected, ...additions.map((item) => item.id)]), 'prerequisites', {
      added: additions,
    });
    preview.current?.focus();
  }

  function renderDraftAddition(
    item: ModuleOption,
    intent: 'retain' | 'add' | 'history' | 'issuance' | 'purchase' | 'owner' | 'destination',
  ): ReactElement | null {
    // Only the current row supplies prerequisites, even when comparing a file.
    const needed = rows.find((row) => row.item.id === item.id)?.missingForRow;
    if (!needed) return null;
    const actions = {
      retain: 'حفظ «' + item.label + '» در پیش‌نویس',
      add: 'افزودن «' + item.label + '» به پیش‌نویس',
      history: 'بازگرداندن «' + item.label + '» برای حفظ سوابق کیف پول',
      issuance: 'بازگرداندن «' + item.label + '» برای حفظ سوابق صدور بیمه‌نامه',
      purchase: 'بازگرداندن «' + item.label + '» برای حفظ سوابق خرید و برگشت',
      owner: 'بازگرداندن «' + item.label + '» برای حفظ سوابق خرید، برگشت و صدور بیمه‌نامه',
      destination: 'بازگرداندن «' + item.label + '» برای مقصد ضروری',
    };
    return (
      <Button
        key={item.id}
        type="button"
        tone="secondary"
        className="min-h-11 max-w-full"
        onClick={() => {
          if (needed.length) {
            setPending({ kind: 'addition', id: item.id, fromComparison: intent === 'add' });
            return;
          }
          updateDraft(new Set([...selected, item.id]), 'singleAddition');
          preview.current?.focus();
        }}
      >
        {(needed.length ? 'پیش‌نمایش ' : '') + actions[intent]}
      </Button>
    );
  }

  function renderOwnerRestoration(item: ModuleOption): ReactElement | null {
    // A single rewards action can serve both groups. Name it for the selected requirements.
    const matches = blockedOwnerReads.filter((op) => restoresOperation(item, op));
    if (!matches.length) return null;
    const required = matches.filter(({ id }) => requiredOperations.has(id));
    const groups = new Set(
      (required.length ? required : matches).map(({ id }) => ownerReadModule(id)),
    );
    if (groups.size > 1) return renderDraftAddition(item, 'owner');
    return renderDraftAddition(item, groups.has('parts') ? 'purchase' : 'issuance');
  }

  function resetDraft(): void {
    clearReview();
    if (canResetDraft) updateDraft(active, draftChanged ? 'reset' : undefined);
    else setPending(null);
    preview.current?.focus();
  }

  function reviewFile(mode: ImportMode, keep?: ProvinceModule): void {
    if (!incoming || !draftDiff || (mode === 'add' && !draftDiff.added.length)) return;
    const choices = new Set(confirmation?.choices);
    if (keep) choices.add(keep);
    if (keep && confirmation) confirmationSummary.current?.focus();
    setReview({
      ...incoming,
      confirmation: { mode, draft: selected, choices: mode === 'add' ? null : choices },
    });
  }

  function renderFileRetention(item: ModuleOption): ReactElement | null {
    if (!incoming || !selected.has(item.id) || adding || pending) return null;
    return (
      <Button
        type="button"
        tone="secondary"
        className="min-h-11 max-w-full"
        onClick={() => reviewFile('replace', item.id)}
      >
        حفظ «{item.label}» در پیش‌نمایش جایگزینی
      </Button>
    );
  }

  function applyFile(): void {
    if (!incoming || !draftDiff || reviewed?.blocked) return;
    if (!reviewed && draftChanged && draftDiff.changed) {
      reviewFile('replace');
      return;
    }
    const next = reviewed?.next ?? incoming.selected;
    const changed = (reviewed?.diff ?? draftDiff).changed;
    // Replacement makes listed and explicitly kept modules independent. Only
    // prerequisites supplied by file correction can stay automatic.
    const retained = adding
      ? automatic
      : new Set(incoming.missing.filter((item) => automatic.has(item.id)).map((item) => item.id));
    if (changed || moduleUndo) {
      updateDraft(next, changed ? 'import' : undefined, {
        added: reviewed?.closure ? reviewed.required : incoming.missing,
        retained,
      });
    } else {
      // A matching file can change intent without replacing the last distinct undo.
      setDraft({ ...draft, automatic: retained });
    }
    clearReview();
    preview.current?.focus();
  }

  function toggleModule(item: ModuleOption): void {
    if (!selected.has(item.id)) {
      updateDraft(new Set([...selected, item.id]));
      return;
    }

    const removal = previewRemoval(options, draft, [item]);
    if (!removal.dependents.length && !removal.optional.length) {
      updateDraft(removal.remaining);
      return;
    }
    clearReviewForDraftChange();
    setPending(removal);
  }

  async function readFile(file: File | undefined): Promise<void> {
    const id = ++readId.current;
    if (!file) {
      setReview('size');
      return;
    }
    setReview('reading');
    const result = await inspectPlan(file, source, options);
    if (readId.current !== id) return;
    setReview(result === 'unreadable' ? { stage: result, file, attempt: id } : result);
  }

  function selectFile(event: ChangeEvent<HTMLInputElement>): void {
    setPending(null);
    const { files } = event.currentTarget;
    const file = files?.length === 1 ? files[0] : undefined;
    event.currentTarget.value = '';
    void readFile(file);
  }

  async function readProfile(file: File | undefined, retryAttempt?: number): Promise<void> {
    if (!navigable || !hasComparisonActions || verified) return;
    if (retryAttempt !== undefined && retryAttempt !== readId.current) return;
    const id = ++readId.current;
    if (!file) {
      setReview({ ...navigable, profile: 'invalid' });
      return;
    }
    setReview({ ...navigable, profile: 'checking' });
    const result = await checkProfile(file, navigable, source, options);
    if (readId.current !== id) return;
    const profile: ComparisonFile['profile'] =
      result === 'unreadable' ? { stage: result, file, attempt: id } : result;
    setReview((current) =>
      typeof current === 'object' &&
      current?.stage === navigable.stage &&
      current.fileModules === navigable.fileModules
        ? { ...current, profile }
        : current,
    );
  }

  function retryFile(): void {
    if (!unreadable || unreadable.attempt !== readId.current) return;
    picker.current?.focus();
    void readFile(unreadable.file);
  }

  const comparisonActions =
    navigable &&
    hasComparisonActions &&
    (verified ? (
      <div
        ref={verifiedActions}
        tabIndex={-1}
        className="mt-3 space-y-2 border-t border-border pt-3"
      >
        <p>
          {reverseTarget
            ? 'نمایهٔ مقصد با فایل تطبیق، پیش‌نویس و استان فعلی مطابقت دارد. طرح بازگشت فقط انتخاب فعلی ماژول‌ها را ثبت می‌کند. هیچ تغییری اعمال نمی‌شود.'
            : evidence
              ? 'مقصد طرح با استان فعلی مطابقت دارد. فعال‌سازی ماژول‌ها مرحله‌ای جداگانه است.'
              : 'نمایهٔ مبدأ با طرح و استان فعلی مطابقت دارد.'}
        </p>
        {compareNavigation && (
          <NavigationImpact plan={comparison} navigation={navigation} fileComparison />
        )}
        <div className="flex flex-wrap gap-2">
          {reverseTarget && comparison.verifiedProfile && (
            <DestinationBackup
              key={reverseTarget}
              source={reverseTarget}
              services={comparison.verifiedProfile.services}
              statusId={backupStatusId}
              plan={encodePlan(reverseTarget, active)}
            />
          )}
          {comparison.canAddAll && (
            <Button
              id={panelId + '-preview-all'}
              type="button"
              tone="secondary"
              className="min-h-11 max-w-full"
              onClick={() => setPending({ kind: 'bulkAddition' })}
            >
              پیش‌نمایش افزودن همهٔ موارد جاافتاده
            </Button>
          )}
          {comparison.canAddAll && comparison.removable.length > 0 && (
            <Button
              type="button"
              tone="secondary"
              className="min-h-11 max-w-full"
              onClick={() => requestRemoval(comparison.removable, 'combined')}
            >
              پیش‌نمایش افزودن و حذف هم‌زمان
            </Button>
          )}
          {comparison.removable.length > 1 && (
            <Button
              type="button"
              tone="secondary"
              className="min-h-11 max-w-full"
              onClick={() => requestRemoval(comparison.removable)}
            >
              پیش‌نمایش حذف یکجای ماژول‌های اضافی
            </Button>
          )}
          {comparison.removable.map((item) => (
            <Button
              key={item.id}
              type="button"
              tone="secondary"
              className="min-h-11 max-w-full"
              onClick={() => requestRemoval([item])}
            >
              پیش‌نمایش حذف «{item.label}» از پیش‌نویس
            </Button>
          ))}
        </div>
        {(comparison.removable.length > 1 || comparison.addable.length > 0) && (
          <ComparisonChoices
            addable={comparison.addable}
            removable={comparison.removable}
            choices={comparisonChoices}
            onChange={setComparisonChoices}
            onPreview={(items, additions) => requestRemoval(items, 'selectedOnly', additions)}
          />
        )}
      </div>
    ) : (
      <ProfilePicker
        purpose={reverseTarget ? 'reverse' : evidence ? 'target' : 'source'}
        status={navigable.profile}
        onSelect={(file, attempt) => void readProfile(file, attempt)}
      />
    ));

  const summary = !proposed.size
    ? 'دست‌کم یک ماژول را انتخاب کنید.'
    : completion?.valid
      ? 'برای تکمیل پیش‌نیازها، ' + missing.map((x) => x.label).join(' و ') + ' را هم انتخاب کنید.'
      : !valid
        ? 'یکی از پیش‌نیازها در فهرست ماژول‌ها موجود نیست.'
        : !plan.canReview
          ? 'طرح با سرویس‌های همراه نصب‌شده در این استان سازگار نیست.'
          : !changed
            ? 'انتخاب شما با وضعیت فعلی یکسان است.'
            : count(proposed.size) +
              ' ماژول و ' +
              count(nextServices.size) +
              ' سرویس در طرح پیشنهادی';
  return (
    <Section
      headingId="province-configuration"
      title="پیکربندی استان"
      className="min-w-0"
      description={count(active.size) + ' از ' + count(options.length) + ' ماژول فعال است.'}
      actions={
        <Button
          type="button"
          tone="secondary"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => {
            clearReview();
            setPending(null);
            setOpen(!open);
          }}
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
          <div className="grid min-w-0 items-start gap-5 lg:grid-cols-summary-detail" dir="rtl">
            {reviewRequired && (
              <div ref={reviewNotice} tabIndex={-1} className="lg:col-span-2">
                <Alert tone="warning" title="طرح به بازبینی دوباره نیاز دارد.">
                  <p>
                    تأیید تنظیمات استان و دسترسی شما ممکن نشد. تغییرات ماژول‌ها و انتخاب عملیات
                    ضروری در همین صفحه می‌مانند. دسترسی به مقصد انتخابی دوباره بررسی می‌شود.
                  </p>
                  <RefreshButton onRefresh={refreshDraft} />
                </Alert>
              </div>
            )}
            {!reviewRequired &&
              checkDownloadAction &&
              (requiredDestinations.length > 0 || destinations.length > 0) && (
                <div className="min-w-0 space-y-3 rounded-lg border border-border p-4 lg:col-span-2">
                  {requiredDestinations.map((destination) => (
                    <div key={destination.key} role="group" aria-label={destination.label}>
                      <p role="status" className="font-semibold text-content">
                        مقصد ضروری شما «{destination.label}» است.
                      </p>
                      <p className="text-sm leading-6 text-content-muted">
                        برای حفظ این مقصد، «
                        {options
                          .filter(({ id }) => destination.providers.includes(id))
                          .map(({ label }) => label)
                          .join('» یا «')}
                        » را با پیش‌نیازهایش در پیش‌نویس نگه دارید.
                      </p>
                      <Button
                        type="button"
                        tone="secondary"
                        disabled={choosing}
                        onClick={() =>
                          setRequiredDestinations((previous) =>
                            previous.filter(({ key }) => key !== destination.key),
                          )
                        }
                      >
                        برداشتن الزام حفظ مقصد
                        {requiredDestinations.length > 1 && ' «' + destination.label + '»'}
                      </Button>
                    </div>
                  ))}
                  {missingDestinations.length > 0 && (
                    <Alert tone="warning" title="مقصد ضروری در پیشنهاد شما در دسترس نیست.">
                      <p>{missingDestinations.map(({ label }) => label).join('، ')}</p>
                      <p>برای دریافت طرح، ماژول پشتیبان هر مقصد را به پیش‌نویس بازگردانید.</p>
                      {canEditPrerequisites && (!review || verified) && (
                        <div className="mt-2 flex flex-wrap gap-2">
                          {options
                            .filter(({ id }) =>
                              missingDestinations.some(({ providers }) => providers.includes(id)),
                            )
                            .map((item) => renderDraftAddition(item, 'destination'))}
                        </div>
                      )}
                    </Alert>
                  )}
                  {destinations.length > 0 && (
                    <Field
                      label="مقصد ضروری استان"
                      hint="مقصدهای ضروری را یکی‌یکی انتخاب کنید. برای دریافت طرح باید همهٔ آن‌ها در دسترس بمانند. این انتخاب‌ها فقط در همین صفحه می‌مانند و دسترسی شما را تغییر نمی‌دهند."
                    >
                      {(props) => (
                        <select
                          {...props}
                          className={controlClassName}
                          value=""
                          disabled={choosing}
                          onChange={(event) => void retainDestination(event.currentTarget)}
                        >
                          <option value="">
                            {choosing ? 'در حال بررسی دسترسی…' : 'انتخاب مقصد'}
                          </option>
                          {destinations.map(({ label }, index) => (
                            <option key={index} value={index}>
                              {label}
                            </option>
                          ))}
                        </select>
                      )}
                    </Field>
                  )}
                  {requiredDestinations.length > 0 &&
                    canEditPrerequisites &&
                    !review &&
                    !choosing && <RefreshButton onRefresh={refreshDraft} />}
                </div>
              )}
            {activeAccess && (activeAccess.size > 0 || requiredOperations.size > 0) && (
              <fieldset
                className="min-w-0 rounded-lg border border-border p-4 lg:col-span-2"
                aria-describedby={panelId + '-operations-help'}
              >
                <legend className="font-semibold text-content">عملیات ضروری استان</legend>
                <p
                  id={panelId + '-operations-help'}
                  className="text-sm leading-6 text-content-muted"
                >
                  عملیات فعالی را که باید پس از تغییر ماژول‌ها یا ورود فایل در دسترس بمانند، انتخاب
                  کنید. برای حفظ سوابق کیف پول، نوع تراکنش و حوزهٔ فعالیت مورد نیاز را هم انتخاب
                  کنید. تا بازگشت این عملیات نمی‌توانید طرح را دریافت کنید. این انتخاب‌ها فقط در
                  همین صفحه می‌مانند و مجوز کاربر را تغییر نمی‌دهند.
                </p>
                <div className="mt-2 grid gap-x-4 sm:grid-cols-2 lg:grid-cols-3">
                  {operations.map(({ id, label }, index) =>
                    activeAccess.has(id) || requiredOperations.has(id) ? (
                      <label
                        key={id}
                        htmlFor={panelId + '-operation-' + index}
                        className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-content"
                      >
                        <input
                          id={panelId + '-operation-' + index}
                          aria-label={label}
                          type="checkbox"
                          value={id}
                          className="size-5 shrink-0 accent-accent"
                          checked={requiredOperations.has(id)}
                          onChange={(event) => {
                            const next = new Set(requiredOperations);
                            if (event.currentTarget.checked) next.add(id);
                            else next.delete(id);
                            setRequiredOperations(next);
                          }}
                        />
                        {label}
                      </label>
                    ) : null,
                  )}
                </div>
              </fieldset>
            )}
            <section
              aria-label="بررسی فایل طرح"
              className="min-w-0 rounded-lg border border-border p-4 lg:col-span-2"
            >
              <div className="flex flex-wrap items-center gap-3">
                <label htmlFor={panelId + '-file'} className={fileLabelClass}>
                  <FileSearch size={17} aria-hidden />
                  <span id={panelId + '-file-label'}>انتخاب فایل طرح</span>
                  <input
                    ref={picker}
                    id={panelId + '-file'}
                    className="sr-only"
                    type="file"
                    accept=".json,application/json"
                    aria-labelledby={panelId + '-file-label'}
                    aria-describedby={panelId + '-file-help'}
                    onChange={selectFile}
                  />
                </label>
                <p id={panelId + '-file-help'} className="text-sm leading-6 text-content-muted">
                  فایل JSON طرح یا تطبیق مقصد (حداکثر {count(MAX_PLAN_BYTES)} بایت) فقط در این
                  مرورگر بررسی می‌شود و به سرور فرستاده نمی‌شود. فایل تطبیق مقصد را برای مقایسه با
                  نمایهٔ فعال وب و ماژول‌های پیش‌نویس انتخاب کنید. با انتخاب فایل، پیش‌نویس تغییر
                  نمی‌کند.
                </p>
              </div>
              {message && (
                <p
                  role={message === 'reading' ? 'status' : 'alert'}
                  className="mt-3 text-sm leading-7 text-content"
                >
                  {reviewMessages[message]}
                </p>
              )}
              {staleComparison && (
                <StalePlanWarning options={options} comparison={staleComparison} />
              )}
              {evidence && comparison && (
                <>
                  <EvidenceResult comparison={comparison} />
                  <DraftEvidenceResult
                    panelId={panelId}
                    pendingChange={pending?.kind}
                    link={linkToControl}
                    difference={evidenceDiff}
                  >
                    {comparisonActions}
                  </DraftEvidenceResult>
                </>
              )}
              {candidate && candidate.missing.length > 0 && !confirmation && (
                <Alert
                  tone="warning"
                  className="mt-3"
                  title="پیش‌نیازهای ماژول‌ها در فایل کامل نیست."
                >
                  در طرح اصلاح‌شده این ماژول‌ها به انتخاب‌های فایل افزوده می‌شوند.
                  <PrerequisiteList
                    options={options}
                    selected={candidate.selected}
                    missing={candidate.missing}
                  />
                </Alert>
              )}
              {filePlan && !confirmation && (
                <div className="mt-4">
                  <p
                    ref={fileSummary}
                    tabIndex={-1}
                    role="status"
                    className="mb-3 font-semibold text-content"
                  >
                    {candidate?.stage === 'corrected'
                      ? 'تغییرهای طرح اصلاح‌شده نسبت به وضعیت فعلی'
                      : 'تغییرهای فایل نسبت به وضعیت فعلی'}
                  </p>
                  <FileImpact
                    plan={filePlan}
                    navigation={navigation}
                    renderRetention={renderFileRetention}
                    options={options}
                    replacing={draftDiff?.changed === true}
                  />
                </div>
              )}
              {confirmation && incoming && reviewed && available && (
                <section
                  aria-label={adding ? 'پیش‌نمایش افزودن به پیش‌نویس' : 'مقایسه با پیش‌نویس'}
                  ref={confirmationSummary}
                  tabIndex={-1}
                  className="mt-3"
                >
                  {available.length > (adding ? 1 : 0) && (
                    <FileChoices
                      mode={confirmation.mode}
                      available={available}
                      choices={confirmation.choices}
                      required={reviewed.required}
                      onChange={(next) =>
                        setReview({ ...incoming, confirmation: { ...confirmation, choices: next } })
                      }
                    />
                  )}
                  <Alert
                    tone={adding && reviewed.plan.canReview ? 'info' : 'warning'}
                    title={
                      adding
                        ? 'ماژول‌های جدید به پیش‌نویس افزوده شوند؟'
                        : 'پیش‌نویس فعلی جایگزین شود؟'
                    }
                    actions={
                      <>
                        <Button type="button" tone="secondary" onClick={discardFile}>
                          انصراف
                        </Button>
                        <Button type="button" disabled={reviewed.blocked} onClick={applyFile}>
                          {adding ? 'افزودن ماژول‌ها به پیش‌نویس' : 'جایگزینی پیش‌نویس'}
                        </Button>
                      </>
                    }
                  >
                    {reviewed.diff.removed.length === 0 && (
                      <p>هیچ ماژولی از پیش‌نویس حذف نمی‌شود.</p>
                    )}
                    <dl>
                      {changes('انتخاب‌های خارج از فایل که حفظ می‌شوند', reviewed.kept)}
                      {changes('حذف از پیش‌نویس', reviewed.diff.removed)}
                      {changes('افزودن به پیش‌نویس', reviewed.diff.added)}
                    </dl>
                    {!reviewed.diff.changed && (
                      <p>
                        {adding
                          ? 'برای افزودن، دست‌کم یک ماژول را انتخاب کنید.'
                          : 'با این انتخاب‌ها پیش‌نویس تغییری نمی‌کند.'}
                      </p>
                    )}
                    {reviewed.closure && reviewed.required.length > 0 && (
                      <>
                        <p className="font-semibold">پیش‌نیازهایی که خودکار افزوده می‌شوند</p>
                        <PrerequisiteList
                          options={options}
                          selected={reviewed.closure}
                          missing={reviewed.required}
                        />
                      </>
                    )}
                    {(reviewed.diff.changed || (!adding && !reviewed.plan.valid)) && (
                      <>
                        <p className="font-semibold">
                          {adding
                            ? 'تفاوت پیش‌نویس ترکیبی با وضعیت فعلی'
                            : 'تفاوت پیش‌نویس جایگزین با وضعیت فعلی'}
                        </p>
                        <FileImpact
                          plan={reviewed.plan}
                          navigation={navigation}
                          renderRetention={renderFileRetention}
                          options={options}
                          replacing={!adding}
                        />
                      </>
                    )}
                  </Alert>
                </section>
              )}
              {!reviewRequired && fileMissingDestinations.length > 0 && (
                <Alert
                  tone="warning"
                  title="با اعمال این فایل، مقصد ضروری از دسترس خارج می‌شود."
                  className="mt-3"
                >
                  برای حفظ «{fileMissingDestinations.map(({ label }) => label).join('» و «')}»،
                  ماژول پشتیبان هر مقصد را حفظ کنید یا به پیش‌نویس بازگردانید.
                </Alert>
              )}
              {fileAccess && fileAccess.missing.length > 0 && (
                <Alert
                  tone="warning"
                  title="با اعمال این فایل، عملیات ضروری مسدود می‌شوند."
                  className="mt-3"
                >
                  <p>{fileAccess.missing.map(({ label }) => label).join('، ')}</p>
                  ماژول‌های لازم را حفظ کنید یا پیش از دریافت طرح به پیش‌نویس بازگردانید.
                </Alert>
              )}
              {review !== null && !confirmation && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {unreadable && (
                    <Button type="button" tone="secondary" onClick={retryFile}>
                      <RotateCcw size={16} aria-hidden />
                      تلاش دوباره برای خواندن فایل طرح
                    </Button>
                  )}
                  {candidate?.stage === 'missing' && (
                    <Button
                      type="button"
                      onClick={() => setReview({ ...candidate, stage: 'corrected' })}
                    >
                      پیش‌نمایش طرح با پیش‌نیازها
                    </Button>
                  )}
                  {draftDiff && draftDiff.added.length > 0 && (
                    <Button type="button" onClick={() => reviewFile('add')}>
                      پیش‌نمایش افزودن ماژول‌های فایل
                    </Button>
                  )}
                  {!draftChanged && draftDiff && draftDiff.removed.length > 0 && (
                    <Button type="button" tone="secondary" onClick={() => reviewFile('replace')}>
                      انتخاب ماژول‌های فعلی برای حفظ
                    </Button>
                  )}
                  {incoming && draftDiff && (
                    <Button type="button" tone="secondary" onClick={applyFile}>
                      {incoming.stage === 'corrected'
                        ? 'اعمال طرح اصلاح‌شده در پیش‌نویس'
                        : 'پیش‌نمایش طرح فایل'}
                    </Button>
                  )}
                  <Button type="button" tone="quiet" onClick={discardFile}>
                    کنار گذاشتن فایل
                  </Button>
                </div>
              )}
            </section>
            {stale && staleComparison && (
              <StaleDraftResult
                panelId={panelId}
                options={options}
                comparison={staleComparison}
                controls={
                  staleComparison.completeCatalog && !pending && linkToControl
                    ? {
                        link: linkToControl,
                        renderAddition: (item) => renderDraftAddition(item, 'add'),
                      }
                    : undefined
                }
              >
                {comparisonActions}
              </StaleDraftResult>
            )}
            <fieldset className="min-w-0" aria-describedby={helpId}>
              <legend className="font-semibold text-content">ماژول‌های پیشنهادی</legend>
              <p className="mb-3 mt-1 text-sm leading-6 text-content-muted" id={helpId}>
                تغییرها فقط در همین پیش‌نمایش هستند. تنظیمات فعال استان تغییر نمی‌کند.
              </p>
              {rows.map(({ item, missingForRow }) => {
                const checked = selected.has(item.id);
                const changedRow = checked !== item.selected;
                const needsId = panelId + '-needs-' + item.id;
                const needs =
                  missingForRow === null
                    ? 'فهرست پیش‌نیازهای این ماژول ناقص است.'
                    : checked && missingForRow.length > 0
                      ? 'نیازمند ' + missingForRow.map((dep) => dep.label).join(' و ')
                      : null;
                const control = (
                  <label
                    htmlFor={panelId + '-' + item.id}
                    className="flex min-h-12 cursor-pointer items-center gap-3 border-t border-border py-3 text-sm text-content transition-colors hover:bg-surface-sunken focus-within:outline focus-within:outline-2 focus-within:outline-focus"
                  >
                    <input
                      ref={pendingId === item.id ? trigger : undefined}
                      id={panelId + '-' + item.id}
                      type="checkbox"
                      className="size-5 shrink-0 accent-accent"
                      checked={checked}
                      aria-label={item.label}
                      aria-describedby={needs ? needsId : undefined}
                      onChange={() => toggleModule(item)}
                    />
                    <span className="min-w-0 flex-1 font-medium">
                      {item.label}
                      {needs && (
                        <span
                          id={needsId}
                          className="mt-1 block text-xs leading-6 text-content-muted"
                        >
                          {needs}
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
                return (
                  <Fragment key={item.id}>
                    {control}
                    {canEditPrerequisites &&
                      (!checked || !draft.prerequisitesDismissed) &&
                      missingForRow &&
                      missingForRow.length > 0 && (
                        <Button
                          type="button"
                          tone="secondary"
                          className="mb-3 min-h-11 max-w-full"
                          aria-describedby={needs ? needsId : undefined}
                          onClick={() => {
                            if (checked) {
                              completePrerequisites(missingForRow);
                              return;
                            }
                            clearReviewForDraftChange();
                            setPending({ kind: 'addition', id: item.id });
                          }}
                        >
                          {checked
                            ? 'تکمیل پیش‌نیازهای ' + item.label
                            : 'پیش‌نمایش افزودن ' + item.label + ' با پیش‌نیازها'}
                        </Button>
                      )}
                    {stale?.visiting === item.id && (
                      <PlannerLink
                        targetId={panelId + '-stale'}
                        onFollow={() => setReview({ ...stale, visiting: undefined })}
                      >
                        بازگشت به مقایسهٔ پیش‌نویس با فایل ناسازگار
                      </PlannerLink>
                    )}
                    {evidence?.visiting === item.id && (
                      <PlannerLink targetId={panelId + '-evidence'}>
                        بازگشت به مقایسهٔ پیش‌نویس با مقصد طرح
                      </PlannerLink>
                    )}
                  </Fragment>
                );
              })}
              <Button
                className="mt-2"
                type="button"
                tone="quiet"
                disabled={!pending && !canResetDraft && review === null}
                onClick={resetDraft}
              >
                <RotateCcw size={16} aria-hidden />
                بازنشانی انتخاب‌ها
              </Button>
            </fieldset>
            <section
              ref={preview}
              tabIndex={-1}
              aria-label="مقایسه با وضعیت فعلی"
              className="min-w-0 rounded-lg bg-surface-sunken p-4 sm:p-5"
            >
              <div className="mb-3 flex items-center gap-2 font-semibold text-content">
                <Layers3 size={20} className="text-accent-on-surface" aria-hidden />
                مقایسه با وضعیت فعلی
              </div>
              {previous && !pending && (
                <div className="mb-3 space-y-2">
                  <p className="text-sm leading-7 text-content">
                    {undoMessages[previous.change].description}
                  </p>
                  <Button
                    type="button"
                    tone="secondary"
                    onClick={() => {
                      clearReviewForDraftChange();
                      updateDraft(previous.selected, undefined, { retained: previous.automatic });
                      preview.current?.focus();
                    }}
                  >
                    <Undo2 size={16} className="-scale-x-100" aria-hidden />
                    {undoMessages[previous.change].label}
                  </Button>
                </div>
              )}
              {pending && (
                <Alert
                  className="mb-3"
                  tone={removal ? 'warning' : 'info'}
                  title={
                    combined
                      ? 'افزودن و حذف هم‌زمان در پیش‌نویس؟'
                      : bulk
                        ? 'افزودن یکجای موارد جاافتاده به پیش‌نویس؟'
                        : selectedRemoval
                          ? 'حذف ماژول‌های انتخاب‌شده از پیش‌نویس؟'
                          : bulkRemoval
                            ? 'حذف یکجای ماژول‌های اضافی از پیش‌نویس؟'
                            : pendingRow &&
                              (removal
                                ? 'حذف «' + pendingRow.item.label + '» از پیش‌نویس؟'
                                : 'افزودن «' +
                                  pendingRow.item.label +
                                  '» با پیش‌نیازها به پیش‌نویس؟')
                  }
                  actions={
                    <>
                      <Button
                        type="button"
                        tone="secondary"
                        onClick={(event) => {
                          setPending(null);
                          if (fromComparison) {
                            event.currentTarget.ownerDocument
                              .getElementById(panelId + (evidence ? '-evidence' : '-stale'))
                              ?.focus();
                          } else {
                            trigger.current?.focus();
                          }
                        }}
                      >
                        انصراف
                      </Button>
                      {canRepairRemoval && (
                        <Button
                          type="button"
                          tone="secondary"
                          onClick={() => completePrerequisites(missing)}
                        >
                          افزودن این پیش‌نیازها به پیش‌نویس
                        </Button>
                      )}
                      <Button
                        type="button"
                        disabled={!canConfirm}
                        onClick={() => {
                          if (canConfirm) {
                            updateDraft(proposed, combined ? 'combined' : pending.kind, {
                              added: prerequisites ?? [],
                            });
                          }
                          preview.current?.focus();
                        }}
                      >
                        {combined
                          ? 'تأیید افزودن و حذف در پیش‌نویس'
                          : bulk
                            ? 'افزودن همهٔ موارد جاافتاده به پیش‌نویس'
                            : removal
                              ? 'تأیید حذف از پیش‌نویس'
                              : 'افزودن ماژول و پیش‌نیازها به پیش‌نویس'}
                      </Button>
                    </>
                  }
                >
                  {bulk && (
                    <>
                      {!combined && (
                        <p>
                          انتخاب‌های شما حفظ می‌شوند. تأیید فقط پیش‌نویس را تغییر می‌دهد و هیچ
                          ماژولی فعال نمی‌شود.
                        </p>
                      )}
                      <dl>
                        {changes('ماژول‌های جاافتاده', bulk.remaining)}
                        {!combined && changes('انتخاب‌های خارج از طرح که حفظ می‌شوند', bulk.extra)}
                      </dl>
                      {bulk.outstanding.length > 0 && (
                        <>
                          <p className="font-medium">پیش‌نیازهایی که همراه طرح افزوده می‌شوند</p>
                          <PrerequisiteList
                            options={options}
                            selected={bulk.closure}
                            missing={bulk.outstanding}
                          />
                        </>
                      )}
                    </>
                  )}
                  {removal && (
                    <>
                      {comparisonRemoval && (
                        <p>
                          تأیید فقط پیش‌نویس را تغییر می‌دهد. تنظیمات فعال استان تغییر نمی‌کند.
                          {combined
                            ? ' فعال‌سازی ماژول‌ها مرحله‌ای جداگانه است.'
                            : bulkRemoval
                              ? ' ماژول‌های جاافتاده خودکار افزوده نمی‌شوند.'
                              : !removal.dependents.length &&
                                ' ماژول دیگری در پیش‌نویس به این ماژول وابسته نیست.'}
                        </p>
                      )}
                      {bulkRemoval && (
                        <dl>
                          {changes('ماژول‌های انتخاب‌شده برای افزودن به پیش‌نویس', additions)}
                          {changes('ماژول‌های اضافی برای حذف از پیش‌نویس', removal.targets)}
                          {changes(
                            combined
                              ? 'ماژول‌های پیش‌نویس پس از تغییر'
                              : 'ماژول‌هایی که در پیش‌نویس می‌مانند',
                            options.filter((item) => proposed.has(item.id)),
                          )}
                        </dl>
                      )}
                      {removal.dependents.length > 0 && (
                        <>
                          {bulkRemoval
                            ? 'ماژول‌های زیر هم به دلیل وابستگی از پیش‌نویس حذف می‌شوند.'
                            : 'با حذف این پیش‌نیاز، ماژول‌های وابستهٔ زیر هم از پیش‌نویس حذف می‌شوند.'}
                          <ul className="mt-1 list-inside list-disc">
                            {removal.dependents.map((item) => (
                              <li key={item.id}>{item.label}</li>
                            ))}
                          </ul>
                        </>
                      )}
                      {!comparisonRemoval && removal.optional.length > 0 && (
                        <CleanupChoices removal={removal} onChange={setPending} />
                      )}
                      {missing.length > 0 && (
                        <>
                          <p className="mt-2 font-medium">
                            {mixedSelection
                              ? 'برای تأیید این تغییر، به انتخاب‌ها برگردید و پیش‌نیازهای زیر را اضافه کنید یا نگه دارید.'
                              : 'این پیش‌نیازها برای ماژول‌های باقی‌مانده انتخاب نشده‌اند.'}
                          </p>
                          <PrerequisiteList
                            options={options}
                            selected={plan.closure}
                            missing={missing}
                            renderModule={(item) => (
                              <PlannerLink targetId={panelId + '-' + item.id}>
                                {item.label}
                              </PlannerLink>
                            )}
                          />
                        </>
                      )}
                      {unavailableChains.map(({ item }) => (
                        <p key={item.id}>فهرست پیش‌نیازهای «{item.label}» ناقص است.</p>
                      ))}
                      {!proposed.size && <p>با این حذف، پیش‌نویس خالی می‌شود.</p>}
                      {canRepairRemoval && (
                        <p>
                          با افزودن پیش‌نیازها چیزی حذف نمی‌شود. برای ادامهٔ حذف، دوباره علامت «
                          {pendingRow.item.label}» را بردارید.
                        </p>
                      )}
                    </>
                  )}
                  {pending.kind === 'addition' &&
                    (prerequisites?.length ? (
                      <>
                        با تأیید شما، این ماژول و پیش‌نیازهای زیر فقط به پیش‌نویس افزوده می‌شوند.
                        <PrerequisiteList
                          options={options}
                          selected={proposed}
                          missing={prerequisites}
                        />
                      </>
                    ) : (
                      'ماژول یا پیش‌نیازهای آن در فهرست موجود نیست.'
                    ))}
                </Alert>
              )}
              <p role="status" className="mb-3 text-sm leading-7 text-content">
                {summary}
              </p>
              {canComplete && !draft.prerequisitesDismissed ? (
                <section
                  aria-labelledby={panelId + '-prerequisites'}
                  className="border-t border-border pt-3 text-sm leading-7 text-content"
                >
                  <h3 id={panelId + '-prerequisites'} className="font-semibold">
                    پیش‌نمایش تکمیل پیش‌نیازها
                  </h3>
                  <p>با تأیید شما، موارد زیر فقط به پیش‌نویس افزوده می‌شوند.</p>
                  <PrerequisiteList options={options} selected={plan.closure} missing={missing} />
                  <p className="my-2 font-medium">
                    {completion.changed
                      ? 'تغییرهای طرح تکمیل‌شده نسبت به وضعیت فعلی'
                      : 'طرح تکمیل‌شده با وضعیت فعلی یکسان می‌شود.'}
                  </p>
                  {/* Until prerequisites are confirmed, only assess currently visible entries. */}
                  <PlanImpact
                    plan={completion}
                    navigation={navigation.filter((item) =>
                      item.providers.some((id) => active.has(id)),
                    )}
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" tone="secondary" onClick={togglePrerequisitePreview}>
                      انصراف
                    </Button>
                    <Button type="button" onClick={() => completePrerequisites(missing)}>
                      افزودن پیش‌نیازها
                    </Button>
                  </div>
                </section>
              ) : (
                <>
                  {canComplete && (
                    <Button type="button" tone="secondary" onClick={togglePrerequisitePreview}>
                      پیش‌نمایش تکمیل پیش‌نیازها
                    </Button>
                  )}
                  <PlanImpact
                    plan={plan}
                    navigation={navigation}
                    showUnchanged={mixedSelection}
                    renderRetention={
                      canRestoreModule ? (item) => renderDraftAddition(item, 'retain') : undefined
                    }
                  />
                </>
              )}
              {reviewAccess && !access && (
                <Alert tone="warning" title="وابستگی سرویس‌ها با دسترسی عملیات سازگار نیست.">
                  دریافت طرح متوقف شد. از مسئول استقرار بخواهید پیکربندی سرویس‌ها را بررسی کند.
                </Alert>
              )}
              {access && (
                <div className="space-y-3 border-t border-border pt-3">
                  <div dir="rtl" role="group" aria-label="اثر طرح بر عملیات استان">
                    <h3 className="font-semibold text-content">اثر طرح بر عملیات استان</h3>
                    <p className="text-sm leading-6 text-content-muted">
                      این نمونه‌ها فقط بر اساس تنظیمات استان بررسی شده‌اند. مجوز هر کاربر همچنان به
                      نقش و سازمان او بستگی دارد. این بررسی هیچ پرداخت یا بازپرداختی را اجرا یا
                      تأیید نمی‌کند.
                    </p>
                    {access.includesPaymentRecheck && (
                      <p className="text-sm leading-6 text-content-muted">
                        فقط ایجادکنندهٔ مجاز درخواست در سازمان فعال می‌تواند نتیجهٔ شارژ
                        شبیه‌سازی‌شده را دوباره استعلام کند. پاسخ استعلام به‌تنهایی ثبت اعتبار در
                        دفتر کل را تأیید نمی‌کند.
                      </p>
                    )}
                    {access.includesPurchaseFixture && (
                      <p className="text-sm leading-6 text-content-muted">
                        مشاهدهٔ سابقه، صورت‌حساب‌ها و رسیدهای کسر امتیاز خرید فقط برای دارندهٔ مجاز
                        حساب در سازمان فعال و با فعال بودن حالت آزمایشی خرید در سرور ممکن است. تغییر
                        ماژول‌ها حالت آزمایشی خرید را فعال نمی‌کند.
                      </p>
                    )}
                    {access.includesClaimDecision && (
                      <p className="text-sm leading-6 text-content-muted">
                        تأیید و رد خسارت یک مسیر مشترک دارند. مجوز تصمیم‌گیری برای هر پرونده جداگانه
                        بررسی می‌شود.
                      </p>
                    )}
                    {access.includesCredentialPicker && (
                      <p className="text-sm leading-6 text-content-muted">
                        برای انتخاب سند، دسترسی به فهرست تأمین‌کنندگان، جزئیات تأمین‌کننده و فهرست
                        اسناد لازم است. نمایش دلیل رد درخواست برای اصلاح آن نیز به جزئیات
                        تأمین‌کننده نیاز دارد. مجوز دسترسی متقاضی به اسناد جداگانه بررسی می‌شود.
                      </p>
                    )}
                    <dl>
                      {changes(
                        'عملیاتی که مسدود می‌شوند',
                        access.operations.blocked.map(({ label }) => label),
                      )}
                      {changes('عملیاتی که فعال می‌مانند', access.operations.retained)}
                      {changes('عملیاتی که فعال می‌شوند', access.operations.added)}
                    </dl>
                    {blockedOwnerReads.length > 0 && (
                      <div className="mt-3 space-y-2">
                        {blockedOwnerReads.some(
                          ({ id }) => ownerReadModule(id) === 'insurance',
                        ) && (
                          <p>
                            مشاهدهٔ سوابق امتیاز و ابطال صدور بیمه‌نامه به هر دو ماژول «بیمه» و
                            «پاداش‌ها» نیاز دارد. فقط صاحب حساب با مجوز لازم در سازمان فعال می‌تواند
                            سوابق شبیه‌سازی‌شدهٔ خود را ببیند.
                          </p>
                        )}
                        {blockedOwnerReads.some(({ id }) => ownerReadModule(id) === 'parts') && (
                          <p>
                            پیگیری امتیاز خرید از صفحهٔ سفارش و بررسی سوابق خرید و برگشت به هر دو
                            ماژول «سفارش مستقیم قطعات» و «پاداش‌ها» نیاز دارد. این سوابق فقط برای
                            صاحب حساب دارای مجوز در سازمان فعال در دسترس‌اند.
                          </p>
                        )}
                        {canRestoreModule && options.map(renderOwnerRestoration)}
                      </div>
                    )}
                  </div>
                  <WalletHistoryImpact history={access.history}>
                    {canRestoreModule &&
                      options
                        .filter((item) =>
                          access.history.blocked.some((op) => restoresOperation(item, op)),
                        )
                        .map((item) => renderDraftAddition(item, 'history'))}
                  </WalletHistoryImpact>
                  {proposal ? (
                    <>
                      <p className="flex items-center gap-2 text-sm text-accent-on-surface">
                        <Check size={17} aria-hidden />
                        پیش‌نیازهای ماژول‌ها کامل است.
                      </p>
                      <p className="text-sm leading-6 text-content-muted">
                        برای بررسی بسته، فایل طرح را به مسئول استقرار بدهید. این فایل مجوز اجرا
                        نیست.
                      </p>
                      {!reviewRequired && (
                        <Fragment key={JSON.stringify([proposal, destinationKeys])}>
                          <ReviewedPlanDownload
                            contents={proposal}
                            checkDownloadAction={checkDownloadAction ? checkExport : undefined}
                            onRefusal={() => setReviewRequired(true)}
                          />
                          <RetainedDestinations
                            plan={plan}
                            navigation={navigation}
                            destinationKeys={destinationKeys}
                            onRefusal={() => setReviewRequired(true)}
                          />
                        </Fragment>
                      )}
                      <ChangePreview
                        key={JSON.stringify([comparisonConfiguration(source, options), proposal])}
                        source={source}
                        proposal={proposal}
                        active={active}
                        selected={selected}
                        plan={plan}
                      />
                    </>
                  ) : access.missing.length > 0 ? (
                    <Alert tone="warning" title="عملیات ضروری در پیش‌نویس مسدود می‌شوند.">
                      برای دریافت طرح، ماژول‌های لازم را به پیش‌نویس بازگردانید.
                      <ul>
                        {access.missing.map((operation) => {
                          const providers = options.filter((item) =>
                            restoresOperation(item, operation),
                          );
                          return (
                            <li key={operation.id}>
                              {operation.label} —{' '}
                              {providers.map((item, index) => (
                                <Fragment key={item.id}>
                                  {index > 0 && (ownerReadModule(operation.id) ? ' و ' : ' یا ')}
                                  <PlannerLink targetId={panelId + '-' + item.id}>
                                    {item.label}
                                  </PlannerLink>
                                </Fragment>
                              ))}
                            </li>
                          );
                        })}
                      </ul>
                    </Alert>
                  ) : null}
                </div>
              )}
            </section>
          </div>
        )}
      </div>
    </Section>
  );
}
