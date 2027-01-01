import { spawnSync } from 'node:child_process';
import { createHash, webcrypto } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  loadProvinceProfile,
  parseProvinceProfile,
  provinceServices,
  type ProvinceModule,
  type ProvinceProfile,
} from '@rasta/config';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { provinceApiAvailable } from '@/lib/province-api';
import type { ClaimFollowUp } from '@/server/asset-records';
import { currentSession } from '@/server/current-session';
import { paymentRecheckForm, paymentTransactionLinks } from '@/server/payment-intents';
import { moduleEnabled, provinceProfile } from '@/server/province';
import { mayReadRefundQueue } from '@/server/refund-reconciliation';
import {
  lookupIssuance,
  lookupPurchaseDetails,
  lookupPurchaseEvaluations,
  lookupPurchaseReversal,
  lookupPurchaseReversalDetails,
  lookupPurchaseReversals,
  orderPurchaseLookupEnabled,
  purchaseReversalLookupEnabled,
  purchaseStatementsEnabled,
  readPendingRefund,
  readPostedRefund,
  readPurchaseHistory,
  readPurchaseReceipts,
  readPurchaseReversalReceipts,
  readUnpostedRefund,
  refreshHistoryStatements,
} from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import activation from '../../../../../packages/config/province-activation.fixture.json';
import { MAX_LIST_BYTES } from './province-backup';
import { ProvinceConfiguration } from './ProvinceConfiguration';
import { ProvincePlanner, type ModuleOption } from './ProvincePlanner';
import { ReviewedPlanDownload } from './ReviewedPlanDownload';

jest.mock('./ReviewedPlanDownload', () => {
  const actual =
    jest.requireActual<typeof import('./ReviewedPlanDownload')>('./ReviewedPlanDownload');
  return { ReviewedPlanDownload: jest.fn(actual.ReviewedPlanDownload) };
});

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/province', () => ({ provinceProfile: jest.fn(), moduleEnabled: jest.fn() }));
// Record the paths passed to the actual gate even when several operations share a service.
jest.mock('@/lib/province-api', () => {
  const actual = jest.requireActual<typeof import('@/lib/province-api')>('@/lib/province-api');
  return { ...actual, provinceApiAvailable: jest.fn(actual.provinceApiAvailable) };
});
afterEach(() => {
  jest.restoreAllMocks();
});
const provinceId = 'test-only-organization-setting';
// The synthetic graphs vary prerequisites and deliberately share display labels.
function catalogWithServices(items: readonly Omit<ModuleOption, 'services'>[]): ModuleOption[] {
  const shared = provinceServices({ provinceId, modules: [] });
  return items.map((item) => ({
    ...item,
    services: [...provinceServices({ provinceId, modules: [item.id] })].map((service) => ({
      service,
      label: shared.has(service) ? service : 'مشترک',
    })),
  }));
}

function boot(modules: ProvinceModule[]) {
  jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile({ provinceId, modules }));
  const view = render(<ProvinceConfiguration />);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  return view;
}
function toggle(name: string) {
  fireEvent.click(screen.getByRole('checkbox', { name }));
}
const getPlan = () => screen.queryByRole('button', { name: 'دریافت فایل طرح' });
const download = () =>
  getPlan() ? (jest.mocked(ReviewedPlanDownload).mock.lastCall?.[0].contents ?? '') : '';
const webRoot = resolve(__dirname, '../../..');
const repositoryRoot = resolve(webRoot, '../..');
const changePlan = 'scripts/province-change-plan.mjs';
const bundlePlan = 'scripts/province-bundle-plan.mjs';
const cliTimeoutMs = 15_000;

function runPlannerCli(
  args: string[],
  input: Buffer,
  env: Record<string, string>,
  refusal?: string,
): string {
  // Only synthetic settings reach the child. No inherited deployment or backup configuration.
  const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=.', ...args], {
    cwd: repositoryRoot,
    env: { ...env, NODE_ENV: 'test' },
    input,
    encoding: 'utf8',
    timeout: cliTimeoutMs,
  });
  expect(result.error).toBeUndefined();
  expect(result.stderr).toBe(refusal ? refusal + '\n' : '');
  expect(result.status).toBe(refusal ? 1 : 0);
  if (refusal) expect(result.stdout).toBe('');
  return result.stdout;
}

function syntheticBackup(
  root: string,
  services: string[],
  env: Record<string, string>,
): Record<string, string> {
  const trusted = join(root, 'trusted');
  const dumps = join(root, 'dumps');
  mkdirSync(trusted, { mode: 0o700 });
  mkdirSync(dumps, { mode: 0o700 });
  const databases = services.map((name) => 'rasta_' + name);
  for (const name of databases) writeFileSync(join(dumps, name + '.dump'), 'synthetic-' + name);
  const names = Buffer.from(JSON.stringify(databases));
  const restore = runPlannerCli([bundlePlan, '--create-restore-manifest'], names, env);
  const dump = runPlannerCli([bundlePlan, '--create-dump-manifest', dumps], names, env);
  writeFileSync(join(trusted, 'restore-manifest.json'), restore, { mode: 0o600 });
  writeFileSync(join(trusted, 'dump-manifest.json'), dump, { mode: 0o600 });
  return { RASTA_PROVINCE_TRUSTED_MANIFESTS: trusted, RASTA_PROVINCE_DUMPS: dumps };
}

const file = (contents: BlobPart): File =>
  new File([contents], 'private-file-name.json', { type: 'application/json' });
const picker = () => screen.getByLabelText('انتخاب فایل طرح');
const preview = () => screen.queryByRole('button', { name: 'پیش‌نمایش طرح فایل' });
const reviewDependencies = 'پیش‌نمایش طرح با پیش‌نیازها';
const completionTitle = 'پیش‌نمایش تکمیل پیش‌نیازها';
const completion = (): HTMLElement => screen.getByRole('region', { name: completionTitle });
const completionFor = (label: string): HTMLElement =>
  screen.getByRole('button', { name: 'تکمیل پیش‌نیازهای ' + label });
const additionName = (label: string): string => 'پیش‌نمایش افزودن ' + label + ' با پیش‌نیازها';
const confirmAddition = 'افزودن ماژول و پیش‌نیازها به پیش‌نویس';
const undoAddition = 'لغو افزودن ماژول و پیش‌نیازها';
function previewModule(label: string): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: additionName(label) }));
  return screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' });
}
function expectNoModuleCompletion(): void {
  expect(screen.queryByRole('button', { name: /^تکمیل پیش‌نیازهای / })).toBeNull();
}
const undoCompletionName = 'لغو تکمیل پیش‌نیازها';
function completeDraft(): void {
  fireEvent.click(within(completion()).getByRole('button', { name: 'افزودن پیش‌نیازها' }));
}
function checkedModules(): (string | null)[] {
  return screen
    .getAllByRole('checkbox', { checked: true })
    .map((item) => item.getAttribute('aria-label'));
}
const applyCorrection = 'اعمال طرح اصلاح‌شده در پیش‌نویس';
const replaceName = 'جایگزینی پیش‌نویس';
const previewAdditionsName = 'پیش‌نمایش افزودن ماژول‌های فایل';
const applyAdditionsName = 'افزودن ماژول‌ها به پیش‌نویس';
function expectNoAdditions(): void {
  expect(fileReview().queryByRole('button', { name: previewAdditionsName })).toBeNull();
  expect(fileReview().queryByRole('button', { name: applyAdditionsName })).toBeNull();
}
async function previewAdditions(): Promise<HTMLElement> {
  fireEvent.click(await fileReview().findByRole('button', { name: previewAdditionsName }));
  return fileReview().getByRole('region', { name: 'پیش‌نمایش افزودن به پیش‌نویس' });
}
function confirmAdditions(): void {
  fireEvent.click(fileReview().getByRole('button', { name: applyAdditionsName }));
}
async function selectAdditions(): Promise<HTMLElement> {
  const region = await previewAdditions();
  fireEvent.click(within(region).getByRole('radio', { name: 'انتخاب جداگانه' }));
  return region;
}
const comparison = (): HTMLElement => screen.getByRole('region', { name: 'مقایسه با پیش‌نویس' });
function confirmReplacement(): void {
  fireEvent.click(within(comparison()).getByRole('button', { name: replaceName }));
}
function expectNoCorrection(): void {
  expect(screen.queryByRole('button', { name: reviewDependencies })).toBeNull();
  expect(screen.queryByRole('button', { name: applyCorrection })).toBeNull();
}
const undoName = 'بازگرداندن پیش‌نویس قبلی';
const undo = (): HTMLElement | null => screen.queryByRole('button', { name: undoName });
const undoRemovalName = 'بازگرداندن ماژول‌های حذف‌شده';
const undoRemoval = (): HTMLElement | null =>
  screen.queryByRole('button', { name: undoRemovalName });
function restoreRemoval(): void {
  fireEvent.click(screen.getByRole('button', { name: undoRemovalName }));
}
const undoResetName = 'لغو بازنشانی';
const undoReset = (): HTMLElement | null => screen.queryByRole('button', { name: undoResetName });
function restoreReset(): void {
  fireEvent.click(screen.getByRole('button', { name: undoResetName }));
}
const reset = () => fireEvent.click(screen.getByRole('button', { name: 'بازنشانی انتخاب‌ها' }));
const confirmRemoval = (): HTMLElement =>
  screen.getByRole('button', { name: 'تأیید حذف از پیش‌نویس' });
const repairRemovalName = 'افزودن این پیش‌نیازها به پیش‌نویس';
function pick(...files: File[]): void {
  fireEvent.change(picker(), { target: { files } });
}

async function applyFile(contents: string, action: 'direct' | 'replace' = 'direct'): Promise<void> {
  pick(file(contents));
  fireEvent.click(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' }));
  if (action === 'replace') confirmReplacement();
  else expect(screen.queryByRole('button', { name: replaceName })).toBeNull();
}

it('completes dependencies explicitly, previews actual service deltas and exports only the selection', async () => {
  const { container } = boot(['insurance']);
  expect(getPlan()).toBeNull();
  toggle('حمل مرجوعی قطعات');
  toggle('استعلام محرمانهٔ قیمت');
  expect(screen.getByRole('status')).toHaveTextContent('پیش‌نیاز');
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'افزودن پیش‌نیازها' }));
  expect(screen.getByRole('status')).toHaveTextContent('۶ ماژول و ۱۱ سرویس');
  const preview = within(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' }));
  expect(preview.getByText('سرویس‌های موردنیاز جدید').parentElement).toHaveTextContent(
    'تأمین‌کنندگان',
  );
  expect(getPlan()).not.toHaveAttribute('href');
  const file = download();
  expect(JSON.parse(file)).toEqual({
    format: 'province-change-v1',
    source: createHash('sha256')
      .update(JSON.stringify([provinceId, ['insurance']]))
      .digest('hex'),
    modules: ['insurance', 'inventory', 'parts', 'procurement', 'return-shipments', 'rfq'],
  });
  expect(file).not.toContain(provinceId);
  for (const value of [provinceId, 'DATABASE_URL', 'RASTA_', 'http://gateway', 'https://gateway']) {
    expect(container.innerHTML).not.toContain(value);
  }
  expect(await axe(container)).toHaveNoViolations();
});

it('binds the unchanged planner download to its source before exporting a dependency-closed bundle', () => {
  const active = { provinceId, modules: ['inventory'] } satisfies ProvinceProfile;
  boot(active.modules);
  toggle('حمل مرجوعی قطعات');
  toggle('استعلام محرمانهٔ قیمت');
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'افزودن پیش‌نیازها' }));
  expect(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' })).toBeChecked();
  expect(getPlan()).not.toHaveAttribute('href');
  // Pass the exact proposed bytes through without parsing or re-serializing.
  const input = Buffer.from(download(), 'utf8');
  const env = { RASTA_PROVINCE_PROFILE: JSON.stringify(active) };
  const retained = [
    'asset',
    'audit',
    'document',
    'identity',
    'inventory',
    'notification',
    'organization',
  ];
  const start = ['economic', 'marketplace', 'procurement', 'supplier'];
  const modules = ['inventory', 'parts', 'procurement', 'return-shipments', 'rfq'];
  const target = { modules, services: [...retained, ...start].sort() };
  expect(JSON.parse(runPlannerCli([changePlan], input, env))).toMatchObject({
    kind: 'change-preview',
    enable: ['parts', 'procurement', 'return-shipments', 'rfq'],
    disable: [],
    start,
    retireCandidates: [],
    rollbackBackup: 'unchecked',
    target,
  });

  const root = mkdtempSync(join(webRoot, '.synthetic-planner-'));
  try {
    const backup = syntheticBackup(root, retained, env);
    const forward = { ...env, ...backup, RASTA_PROVINCE_CHANGE_OUTPUT: 'forward' };
    const profile = runPlannerCli([changePlan], input, forward);
    expect(JSON.parse(profile)).toEqual({ provinceId, modules });
    const bundle = runPlannerCli([bundlePlan], Buffer.alloc(0), {
      RASTA_PROVINCE_PROFILE: profile,
    });
    expect(JSON.parse(bundle)).toMatchObject(target);

    for (const source of [
      { ...active, provinceId: 'other-test-province' },
      // Insurance uses a shared service. A service-only comparison would miss this change.
      { ...active, modules: ['inventory', 'insurance'] },
    ]) {
      const current = { RASTA_PROVINCE_PROFILE: JSON.stringify(source) };
      const mismatch = 'The proposal does not match this deployment selection.';
      runPlannerCli([changePlan], input, current, mismatch);
      runPlannerCli([changePlan], input, { ...forward, ...current }, mismatch);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const assetPoliciesPath = '/v1/assets/sample/insurance-policies';
const policyList = [assetPoliciesPath, 'بیمه‌نامه‌های دارایی', 'GET'] as const;
const policyRegistration = [assetPoliciesPath, 'ثبت بیمه‌نامهٔ موجود برای دارایی', 'POST'] as const;
const claimReads = [
  ['/v1/assets/sample/insurance-claims', 'پیگیری خسارت بیمه', 'GET'],
  ['/v1/assets/sample/insurance-claims/sample', 'مشاهدهٔ جزئیات پروندهٔ خسارت بیمه', 'GET'],
] as const;
const claimFiling = [
  '/v1/assets/sample/insurance-claims',
  'ثبت درخواست خسارت بیمه',
  'POST',
] as const;
const claimDecision = [
  '/v1/assets/sample/insurance-claims/sample/decision',
  'تأیید یا رد خسارت بیمه',
  'POST',
] as const;
const insuranceActions = [
  policyList,
  policyRegistration,
  ...claimReads,
  claimFiling,
  claimDecision,
] as const;

const insuranceOperations = [
  ...insuranceActions,
  ['/v1/assets/sample/insurance-quotes', 'مقایسهٔ پیشنهادهای بیمه'],
  ['/v1/assets/sample/insurance-simulations', 'شبیه‌سازی خرید و تمدید بیمه‌نامه'],
  ['/v1/assets/sample/insurance-policies/issuance', 'بررسی وضعیت صدور بیمه‌نامه'],
] as const;

it('reviews insurance operations even when removing insurance retires no service', async () => {
  const modules: ProvinceModule[] = ['parts', 'procurement', 'rfq', 'insurance'];
  jest.mocked(provinceApiAvailable).mockClear();
  boot(modules);
  const running = provinceProfile();
  const group = { name: 'اثر طرح بر عملیات استان' };
  await expectLocalOnly(async () => {
    toggle('بیمه');
    expect(screen.getByText('سرویس‌های موردنیاز تغییری نمی‌کنند.')).toBeInTheDocument();
    const review = within(screen.getByRole('group', group));
    const blocked = review.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling;
    expect(blocked).toHaveTextContent('فهرست بیمه‌نامه‌ها، بیمه‌نامه‌های دارایی');
    expect(blocked).toHaveTextContent('پیگیری خسارت بیمه');
    expect(review.getByText(/مجوز تصمیم‌گیری برای هر پرونده/)).toBeVisible();
    const retained = review.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
    for (const [path, label] of insuranceOperations) {
      expect(provinceApiAvailable).toHaveBeenCalledWith(
        path,
        expect.any(Function),
        expect.any(Function),
      );
      expect(blocked).toHaveTextContent(label);
      expect(retained).not.toHaveTextContent(label);
    }
    expect(retained).toHaveTextContent('مشاهدهٔ مشخصات دارایی');
    expect(retained).toHaveTextContent('ثبت سفارش مستقیم قطعات');
    expect(retained).toHaveTextContent('تجمیع نیازهای خرید گروهی');
    expect(retained).toHaveTextContent('بررسی استعلام محرمانهٔ قیمت');
    expect(JSON.parse(download())).toEqual({
      format: 'province-change-v1',
      source: createHash('sha256')
        .update(JSON.stringify([provinceId, [...modules].sort()]))
        .digest('hex'),
      modules: ['parts', 'procurement', 'rfq'],
    });

    toggle('تجمیع تقاضاها');
    expect(screen.queryByRole('group', group)).toBeNull();
    expect(getPlan()).toBeNull();
    fireEvent.click(confirmRemoval());
    const revised = within(screen.getByRole('group', group));
    expect(revised.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling).toHaveTextContent(
      'تجمیع نیازهای خرید گروهی، بررسی استعلام محرمانهٔ قیمت',
    );
    expect(JSON.parse(download()).modules).toEqual(['parts']);
    reset();
    expect(screen.queryByRole('group', group)).toBeNull();
    expect(getPlan()).toBeNull();
    expect(provinceProfile()).toBe(running);
    expect(running.modules).toEqual(modules);
  });
});

const requiredOperations = () => within(screen.getByRole('group', { name: 'عملیات ضروری استان' }));
const requiredRfq = 'بررسی استعلام محرمانهٔ قیمت';
const requiredDemands = 'تجمیع نیازهای خرید گروهی';
const fileConflict = 'با اعمال این فایل، عملیات ضروری مسدود می‌شوند.';
const procurementOrders = 'سوابق سفارش‌های استعلام محرمانهٔ قیمت';
const procurementLine = 'سوابق حوزهٔ تدارکات';
const historyImpact = () => within(screen.getByRole('group', { name: 'اثر طرح بر سوابق کیف پول' }));
const restoreRfqHistory = 'بازگرداندن «استعلام محرمانهٔ قیمت» برای حفظ سوابق کیف پول';

function withDeploymentGates(
  profile: string,
  verify: (gates: typeof import('@/server/province')) => void,
): void {
  // The server caches the deployment profile on first use. Check each projection in isolation.
  const settings = jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test',
    RASTA_PROVINCE_PROFILE: profile,
  });
  try {
    jest.isolateModules(() => {
      verify(jest.requireActual<typeof import('@/server/province')>('@/server/province'));
    });
  } finally {
    settings.restore();
  }
}

it.each([
  { required: policyList[1], others: [policyRegistration] },
  { required: policyRegistration[1], others: [policyList] },
  { required: claimFiling[1], others: claimReads },
])('can require $required alone across insurance changes', async ({ required, others }) => {
  const modules: ProvinceModule[] = ['insurance', 'inventory', ...targetModules];
  boot(modules);
  await expectLocalOnly(async () => {
    // Keep the comparison visible after restoring insurance.
    toggle('مدیریت موجودی انبار');
    toggle('بیمه');
    const review = operationsReview();
    const blocked = review.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling;
    expect(blocked).toHaveTextContent(required);
    for (const [, label] of others) expect(blocked).toHaveTextContent(label);
    expect(review.getByText('عملیاتی که فعال می‌مانند').nextElementSibling).toHaveTextContent(
      'مشاهدهٔ مشخصات دارایی',
    );

    toggle(required);
    const warning = screen.getByRole('alert');
    expect(warning).toHaveTextContent(required);
    for (const [, label] of others) expect(warning).not.toHaveTextContent(label);
    expect(getPlan()).toBeNull();

    toggle('بیمه');
    const retained = operationsReview().getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
    expect(retained).toHaveTextContent('مشاهدهٔ مشخصات دارایی');
    expect(retained).toHaveTextContent(required);
    expect(requiredOperations().getByRole('checkbox', { name: required })).toBeChecked();
    for (const [, label] of others) {
      expect(retained).toHaveTextContent(label);
      expect(requiredOperations().getByRole('checkbox', { name: label })).not.toBeChecked();
    }
    expect(JSON.parse(download()).modules).toEqual(['insurance', ...targetModules]);
    expect(provinceProfile().modules).toEqual(modules);
  });
});

it('restores required insurance routes only when the plan retains insurance', async () => {
  const modules: ProvinceModule[] = ['insurance', 'inventory', ...targetModules];
  boot(modules);
  const running = provinceProfile();
  await expectLocalOnly(async () => {
    toggle('مدیریت موجودی انبار');
    toggle('بیمه');
    const exported = download();
    const removed = JSON.parse(exported).modules;
    expect(removed).toEqual(targetModules);
    const removedProfile = JSON.stringify({ provinceId, modules: removed });
    expectProjectedVisibility(removedProfile, false);
    await expectInsuranceAuthority(removedProfile, false);

    for (const [path, label, method] of insuranceActions) {
      expect(requiredOperations().getByRole('checkbox', { name: label })).toHaveAttribute(
        'value',
        `${method} ${path}`,
      );
    }
    for (const [, label] of insuranceOperations) toggle(label);
    expect(getPlan()).toBeNull();
    const missing = within(screen.getByRole('alert')).getAllByRole('listitem');
    expect(missing).toHaveLength(insuranceOperations.length);
    for (const item of missing) {
      expect(within(item).getAllByRole('link')).toHaveLength(1);
      expect(within(item).getByRole('link', { name: 'بیمه' })).toBeInTheDocument();
    }

    reset();
    pick(file(exported));
    await fileReview().findByText(fileConflict);
    for (const [, label] of insuranceOperations) {
      expect(fileReview().getByRole('alert')).toHaveTextContent(label);
    }
    fireEvent.click(fileReview().getByRole('button', { name: keepCurrentName }));
    toggle('حفظ بیمه');
    expect(fileReview().queryByText(fileConflict)).toBeNull();
    confirmReplacement();
    const retained = screen.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
    for (const [, label] of insuranceOperations) {
      expect(retained).toHaveTextContent(label);
      expect(requiredOperations().getByRole('checkbox', { name: label })).toBeChecked();
    }
    const restored = JSON.parse(download()).modules;
    expect(restored).toEqual(['insurance', ...targetModules]);
    expectProjectedVisibility(JSON.stringify({ provinceId, modules: restored }), true);
    expect(provinceProfile()).toBe(running);
    expect(running.modules).toEqual(modules);
  });
});

it('previews insurance without granting registration, claim filing or decision authority', async () => {
  boot(targetModules);
  await expectLocalOnly(async () => {
    toggle('بیمه');
    const review = operationsReview();
    const added = review.getByText('عملیاتی که فعال می‌شوند').nextElementSibling;
    expect(review.getByText(/مجوز هر کاربر/)).toHaveTextContent('نقش و سازمان او');
    for (const [, label] of insuranceActions) {
      expect(added).toHaveTextContent(label);
      expect(requiredOperations().queryByRole('checkbox', { name: label })).toBeNull();
    }
    expect(review.getByText('عملیاتی که فعال می‌مانند').nextElementSibling).toHaveTextContent(
      'مشاهدهٔ مشخصات دارایی',
    );
    const profile = JSON.stringify({ provinceId, modules: JSON.parse(download()).modules });
    expectProjectedVisibility(profile, true);
    await expectInsuranceAuthority(profile, true);
    expect(provinceProfile().modules).toEqual(targetModules);
  });
});

async function expectInsuranceAuthority(profile: string, enabled: boolean): Promise<void> {
  // Run the real web adapter against the projected gates. Only the transport and test
  // session configuration are substituted. No write receives a success receipt.
  withDeploymentGates(profile, (gates) => {
    // Initialize the cached deployment while the projected settings are still in scope.
    expect(gates.moduleEnabled('insurance')).toBe(enabled);
    jest.mocked(moduleEnabled).mockImplementation(gates.moduleEnabled);
  });
  jest.doMock('@/server/env', () => ({
    webServerEnv: () => ({
      API_GATEWAY_URL: 'http://gateway.test:3000',
      WEB_SESSION_SECRET: 'test-only'.repeat(5),
      WEB_SESSION_MAX_AGE_SECONDS: 3600,
    }),
  }));
  jest.doMock('@/server/gateway', () => ({
    ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
    callGateway: jest.fn(),
    callGatewayWrite: jest.fn(),
  }));
  try {
    await jest.isolateModulesAsync(() => checkInsuranceAccess(enabled));
    expect(moduleEnabled).toHaveBeenCalledWith('insurance');
  } finally {
    jest.dontMock('@/server/gateway');
    jest.dontMock('@/server/env');
    jest.mocked(moduleEnabled).mockReset();
  }
}

async function checkInsuranceAccess(enabled: boolean): Promise<void> {
  const { callGateway, callGatewayWrite, GatewayRequestError } =
    jest.requireMock<typeof import('@/server/gateway')>('@/server/gateway');
  const {
    canRecordAssetCompliance,
    fetchInsurancePolicies,
    recordInsurancePolicy,
    fetchInsuranceClaims,
    claimHistoryAnchor,
    policyHistoryAnchor,
    sealClaimBaseline,
    recordInsuranceClaim,
    reviewInsuranceClaim,
  } = jest.requireActual<typeof import('@/server/asset-records')>('@/server/asset-records');
  const { mintSubmissionId } =
    jest.requireActual<typeof import('@/server/submission')>('@/server/submission');
  const { sessionWriteRoles } = jest.requireActual<typeof import('@/server/session-organization')>(
    '@/server/session-organization',
  );
  const organizationId = 'ORG-A';
  const assetId = 'AST-1';
  const manager: WebSession = {
    subject: 'USR-1',
    username: 'manager',
    organizationId,
    accessToken: actingAccessToken(organizationId, ['FLEET_MANAGER']),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'fixture',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  };
  const reader = {
    ...manager,
    subject: 'USR-2',
    accessToken: actingAccessToken(organizationId, ['OPERATOR']),
  };
  const foreign = {
    ...manager,
    organizationId: 'ORG-B',
    accessToken: actingAccessToken('ORG-B', ['FLEET_MANAGER']),
  };
  const coveragePeriod = {
    validFrom: '2026-01-01T00:00:00.000Z',
    validTo: '2027-01-01T00:00:00.000Z',
  };
  const policy = {
    ...coveragePeriod,
    assetId,
    organizationId,
    id: 'INS-1',
    policyNumber: 'POL-1',
    insurerName: 'بیمه نمونه',
    coverage: 'COMPREHENSIVE',
    status: 'ACTIVE',
    premiumMinor: '120000000',
    insuredValueMinor: '10000000000000000',
    daysUntilExpiry: 10,
  };
  const claim = {
    id: 'CLM-1',
    assetId,
    organizationId,
    policyId: policy.id,
    incidentAt: '2026-06-01T00:00:00.000Z',
    status: 'UNDER_REVIEW',
  };
  const detail = {
    ...claim,
    coveragePeriod,
    documents: [],
    documentSetVersion: 'b'.repeat(43),
    description: 'شرح محرمانهٔ حادثه',
    claimNumber: null,
    claimedAmountMinor: '9007199254740993',
    submittedBy: manager.subject,
    approvedAmountMinor: null,
    decidedAt: null,
    decidedBy: null,
    decisionNotes: null,
    settledAt: null,
    settlementReference: null,
    createdAt: claim.incidentAt,
    updatedAt: claim.incidentAt,
  };
  const root = `/v1/assets/${assetId}`;
  const policiesPath = `${root}/insurance-policies`;
  const collection = `${root}/insurance-claims`;
  const resource = `${collection}/${claim.id}`;
  const responses = new Map<string, unknown>([
    [
      `${root}/dossier`,
      { asset: { id: assetId, organizationId, status: 'ACTIVE' }, documents: [] },
    ],
    [policiesPath, [policy]],
    [collection, [claim]],
    [resource, detail],
  ]);
  const read = jest.mocked(callGateway);
  const write = jest.mocked(callGatewayWrite);
  read.mockImplementation(async ({ path }) => {
    if (!responses.has(path)) throw new Error('Unexpected insurance read');
    return { data: responses.get(path), correlationId: 'read' };
  });
  write.mockRejectedValue(
    new GatewayRequestError(403, 'denied', { code: 'INSUFFICIENT_ROLE', message: 'Denied' }),
  );
  function insuranceRoute([path, , method]: (typeof insuranceActions)[number]): {
    method: 'GET' | 'POST';
    path: string;
  } {
    return { method, path: path.replace('sample', assetId).replace('sample', claim.id) };
  }
  const registration = {
    ...coveragePeriod,
    policyNumber: policy.policyNumber,
    insurerName: policy.insurerName,
    coverage: 'THIRD_PARTY' as const,
  };
  const registrationId = mintSubmissionId(manager);
  expect(canRecordAssetCompliance(sessionWriteRoles(reader) ?? [])).toBe(false);
  expect(canRecordAssetCompliance(sessionWriteRoles(manager) ?? [])).toBe(true);
  // The gateway can still deny a role that can see the registration form.
  await expect(
    recordInsurancePolicy(manager, assetId, registration, registrationId),
  ).resolves.toMatchObject({ kind: 'FORBIDDEN' });
  if (!enabled) {
    await expect(fetchInsurancePolicies(manager, assetId)).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    return;
  }
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]?.[0]).toMatchObject({
    ...insuranceRoute(policyRegistration),
    idempotencyKey: registrationId,
    body: registration,
  });
  write.mockClear();

  async function focusedClaim(session: WebSession): Promise<ClaimFollowUp> {
    const policies = await fetchInsurancePolicies(session, assetId);
    if (policies?.kind !== 'OK') throw new Error('Expected policy history');
    const claims = await fetchInsuranceClaims(
      session,
      assetId,
      policies.data,
      claimHistoryAnchor(session, assetId, claim.id),
      undefined,
      mintSubmissionId(session),
    );
    if (claims?.kind !== 'OK' || !claims.data[0]) throw new Error('Expected claim detail');
    return claims.data[0];
  }
  const visible = await focusedClaim(reader);
  expect(visible.evidence?.kind).toBe('OK');
  expect(visible.reviewForm).toBeUndefined();
  expect(JSON.stringify(visible)).not.toContain(detail.description);
  expect(JSON.stringify(visible)).not.toContain(detail.claimedAmountMinor);
  expect(
    read.mock.calls
      .filter(([{ path }]) => path === policiesPath || path.startsWith(collection))
      .map(([{ method = 'GET', path }]) => ({ method, path })),
  ).toEqual([policyList, ...claimReads].map(insuranceRoute));

  const submissionId = mintSubmissionId(manager);
  const filing = {
    claimAnchor: null,
    baseline: sealClaimBaseline(manager, { assetId, claimAnchor: null, submissionId }),
    selection: policyHistoryAnchor(manager, assetId, policy.id),
    incidentAt: claim.incidentAt,
    description: detail.description,
    claimedAmountMinor: detail.claimedAmountMinor,
  };
  const fileClaim = (session: WebSession, key = submissionId) =>
    recordInsuranceClaim(session, assetId, filing, key);
  read.mockClear();
  await expect(fileClaim(reader)).resolves.toMatchObject({ kind: 'FORBIDDEN' });
  await expect(fileClaim(foreign)).resolves.toMatchObject({ kind: 'NOT_FOUND' });
  await expect(fileClaim(manager, mintSubmissionId(manager))).resolves.toMatchObject({
    kind: 'NOT_FOUND',
  });
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  await expect(fileClaim(manager)).resolves.toMatchObject({ kind: 'FORBIDDEN' });
  expect(write).toHaveBeenCalledTimes(1);
  expect(write.mock.calls[0]?.[0]).toMatchObject({
    ...insuranceRoute(claimFiling),
    idempotencyKey: submissionId,
    body: { policyId: policy.id, claimedAmountMinor: detail.claimedAmountMinor },
  });

  for (const decision of ['APPROVED', 'REJECTED']) {
    write.mockClear();
    responses.set(resource, { ...detail, canDecide: true });
    const form = (await focusedClaim(manager)).reviewForm;
    if (!form) throw new Error('Expected the delegated decision form');
    const data = new FormData();
    data.set(BASELINE_FIELD, form.baseline);
    data.set(CSRF_FIELD, form.csrfToken);
    data.set(SUBMISSION_FIELD, form.submissionId);
    data.set('decision', decision);
    data.set('notes', 'مستندات بررسی شد');
    data.set('approvedAmountMinor', decision === 'APPROVED' ? detail.claimedAmountMinor : '');
    read.mockClear();
    await expect(reviewInsuranceClaim(reader, data)).resolves.toMatchObject({ kind: 'REFUSED' });
    await expect(reviewInsuranceClaim(foreign, data)).resolves.toMatchObject({ kind: 'REFUSED' });
    data.set(CSRF_FIELD, 'invalid');
    await expect(reviewInsuranceClaim(manager, data)).resolves.toMatchObject({ kind: 'REFUSED' });
    data.set(CSRF_FIELD, form.csrfToken);
    expect(read).not.toHaveBeenCalled();
    // Reopening a previously delegated form cannot override a withdrawal by the owner.
    responses.set(resource, { ...detail, canDecide: false });
    await expect(reviewInsuranceClaim(manager, data)).resolves.toMatchObject({ kind: 'REFUSED' });
    expect(write).not.toHaveBeenCalled();
    responses.set(resource, { ...detail, canDecide: true });
    await expect(reviewInsuranceClaim(manager, data)).resolves.toMatchObject({ kind: 'REFUSED' });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[0]).toMatchObject(insuranceRoute(claimDecision));
    expect(write.mock.calls[0]?.[0].body).toStrictEqual({
      decision,
      documentSetVersion: detail.documentSetVersion,
      notes: 'مستندات بررسی شد',
      ...(decision === 'APPROVED' ? { approvedAmountMinor: detail.claimedAmountMinor } : {}),
    });
  }
}

it('revalidates required wallet history after restoring RFQ without changing live access', async () => {
  const modules: ProvinceModule[] = ['parts', 'procurement', 'rfq'];
  const { container } = boot(modules);
  const running = provinceProfile();
  await expectLocalOnly(async () => {
    withDeploymentGates(JSON.stringify({ provinceId, modules }), (gates) => {
      function expectLiveAccess(): void {
        expect(provinceProfile()).toBe(running);
        expect(running.modules).toEqual(modules);
        expect(gates.provinceApiEnabled('/v1/aggregations')).toBe(true);
        expect(gates.provinceApiEnabled('/v1/rfqs')).toBe(true);
        expect(gates.transactionScope()).toEqual({
          types: ['WALLET_TOP_UP', 'MARKETPLACE_ORDER', 'PROCUREMENT_ORDER'],
          lines: ['PARTS', 'PROCUREMENT'],
        });
      }
      expectLiveAccess();
      toggle(procurementOrders);
      toggle('استعلام محرمانهٔ قیمت');
      const retained = screen.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
      expect(retained).toHaveTextContent(requiredDemands);
      expect(retained).toHaveTextContent('مشاهدهٔ کیف پول');
      const lost = historyImpact().getByText('سوابقی که از دسترس خارج می‌شوند').nextElementSibling;
      expect(lost?.textContent).toBe([procurementOrders, procurementLine].join('، '));
      const kept = historyImpact().getByText('سوابقی که در دسترس می‌مانند').nextElementSibling;
      expect(kept).toHaveTextContent('سوابق شارژ کیف پول');
      expect(kept).toHaveTextContent('سوابق سفارش مستقیم قطعات');
      expect(kept).toHaveTextContent('سوابق حوزهٔ قطعات');
      expect(getPlan()).toBeNull();
      expect(screen.queryByLabelText('انتخاب طرح و پیش‌نمایش تغییر')).toBeNull();
      const warning = within(screen.getByRole('alert'));
      expect(warning.getByRole('link')).toHaveAccessibleName('استعلام محرمانهٔ قیمت');
      fireEvent.click(warning.getByRole('link'));
      expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).toHaveFocus();
      expectLiveAccess();

      toggle('بیمه');
      expect(getPlan()).toBeNull();
      fireEvent.click(historyImpact().getByRole('button', { name: restoreRfqHistory }));
      expect(screen.queryByRole('alert')).toBeNull();
      expect(historyImpact().queryByText('سوابقی که از دسترس خارج می‌شوند')).toBeNull();
      expect(
        historyImpact().getByText('سوابقی که در دسترس می‌مانند').nextElementSibling,
      ).toHaveTextContent(procurementLine);
      expect(
        historyImpact().getByText('سوابقی که در دسترس قرار می‌گیرند').nextElementSibling,
      ).toHaveTextContent(/^سوابق حوزهٔ بیمه$/);
      expect(requiredOperations().getByRole('checkbox', { name: procurementOrders })).toBeChecked();
      expect(JSON.parse(download())).toEqual({
        format: 'province-change-v1',
        source: createHash('sha256')
          .update(JSON.stringify([provinceId, modules]))
          .digest('hex'),
        modules: ['insurance', ...modules],
      });
      expectLiveAccess();
      fireEvent.click(screen.getByRole('button', { name: undoSingleAddition }));
      expect(getPlan()).toBeNull();
      toggle('استعلام محرمانهٔ قیمت');
      expect(JSON.parse(download()).modules).toEqual(['insurance', ...modules]);
      expectLiveAccess();
    });
    expect(await axe(container)).toHaveNoViolations();
  });
});

it('rechecks a required business line when importing a plan and restoring RFQ prerequisites', async () => {
  boot(['parts', 'procurement', 'rfq', 'insurance']);
  await expectLocalOnly(async () => {
    toggle('تجمیع تقاضاها');
    fireEvent.click(confirmRemoval());
    toggle('بیمه');
    const exported = download();
    expect(JSON.parse(exported).modules).toEqual(['parts']);
    reset();
    toggle(procurementLine);
    pick(file(exported));
    await fileReview().findByText(fileConflict);
    expect(fileReview().getByRole('alert')).toHaveTextContent(procurementLine);
    fireEvent.click(fileReview().getByRole('button', { name: keepCurrentName }));
    toggle('حفظ تجمیع تقاضاها');
    expect(fileReview().getByText(fileConflict).parentElement).toHaveTextContent(procurementLine);
    toggle('حفظ استعلام محرمانهٔ قیمت');
    expect(fileReview().queryByText(fileConflict)).toBeNull();
    toggle('حفظ استعلام محرمانهٔ قیمت');
    toggle('حفظ تجمیع تقاضاها');
    confirmReplacement();
    expect(getPlan()).toBeNull();
    fireEvent.click(
      historyImpact().getByRole('button', { name: 'پیش‌نمایش ' + restoreRfqHistory }),
    );
    expect(getPlan()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: confirmAddition }));
    expect(JSON.parse(download()).modules).toEqual(['parts', 'procurement', 'rfq']);
    fireEvent.click(screen.getByRole('button', { name: undoAddition }));
    expect(getPlan()).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(procurementLine);
  });
});

const ownerIssuanceOperations = [
  ['/v1/rewards/me/issuance', 'سوابق امتیازهای من از صدور بیمه‌نامه'],
  ['/v1/rewards/me/issuance/outcomes', 'فهرست نتایج صدور بیمه‌نامه‌های من'],
  ['/v1/rewards/me/issuance/outcome', 'پیگیری نتیجهٔ صدور یک بیمه‌نامه'],
  ['/v1/rewards/me/issuance/revoked-outcomes', 'همهٔ ابطال‌های صدور بیمه‌نامه‌های من'],
  ['/v1/rewards/me/issuance/revocations', 'فهرست ابطال‌های پیش از ثبت امتیاز صدور'],
  ['/v1/rewards/me/issuance/revocation', 'پیگیری یک ابطال پیش از ثبت امتیاز صدور'],
] as const;
const operationsReview = () =>
  within(screen.getByRole('group', { name: 'اثر طرح بر عملیات استان' }));
const restoreRewards = 'بازگرداندن «پاداش‌ها» برای حفظ سوابق صدور بیمه‌نامه';
const restoreInsurance = 'بازگرداندن «بیمه» برای حفظ سوابق صدور بیمه‌نامه';

function rewardOwnerSessions(): {
  session: WebSession;
  denied: WebSession[];
  subjectOnly: WebSession;
} {
  const claims = { rasta_uid: 'USR-1' };
  const session = {
    subject: 'USR-1',
    username: 'owner',
    organizationId: 'ORG-A',
    accessToken: actingAccessToken('ORG-A', ['OPERATOR'], claims),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'fixture',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  };
  return {
    session,
    denied: [
      { ...session, organizationId: 'ORG-B' },
      { ...session, accessToken: actingAccessToken('ORG-A', [], claims) },
      { ...session, accessToken: actingAccessToken('ORG-A', ['OPERATOR', 'AUDITOR'], claims) },
    ],
    subjectOnly: {
      ...session,
      accessToken: actingAccessToken('ORG-A', ['OPERATOR'], { sub: session.subject }),
    },
  };
}

async function expectIssuanceGates(
  modules: ProvinceModule[],
  rewards: boolean,
  insurance: boolean,
): Promise<void> {
  withDeploymentGates(JSON.stringify({ provinceId, modules }), (gates) => {
    expect(gates.provinceApiEnabled('/v1/rewards/me')).toBe(rewards);
    for (const [path] of ownerIssuanceOperations)
      expect(gates.provinceApiEnabled(path)).toBe(rewards);
    expect(gates.moduleEnabled('insurance')).toBe(insurance);
    jest.mocked(moduleEnabled).mockImplementation(gates.moduleEnabled);
  });
  // An invalid reference stops an eligible owner at validation, before any gateway request.
  const { session, denied, subjectOnly } = rewardOwnerSessions();
  const request = { reference: '' };
  try {
    expect(await lookupIssuance(session, request)).toEqual({
      kind: rewards && insurance ? 'invalid' : 'forbidden',
    });
    for (const other of [...denied, subjectOnly]) {
      expect(await lookupIssuance(other, request)).toEqual({
        kind: 'forbidden',
      });
    }
  } finally {
    jest.mocked(moduleEnabled).mockReset();
  }
}

it('restores required owner issuance history and revocations while insurance and wallet access remain', async () => {
  const modules: ProvinceModule[] = ['insurance', 'inventory', 'rewards', ...targetModules];
  jest.mocked(provinceApiAvailable).mockClear();
  const { container } = boot(modules);
  const running = provinceProfile();
  await expectLocalOnly(async () => {
    toggle('مدیریت موجودی انبار');
    toggle('پاداش‌ها');
    const removed = JSON.parse(download()).modules;
    expect(removed).toEqual(['insurance', ...targetModules]);
    expectProjectedVisibility(JSON.stringify({ provinceId, modules: removed }), true);
    const review = operationsReview();
    const blocked = review.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling;
    expect(review.getByText(/فقط صاحب حساب/)).toHaveTextContent('در سازمان فعال');
    expect(review.getByText(/مجوز هر کاربر/)).toHaveTextContent('نقش و سازمان او');
    expect(
      historyImpact().getByText('سوابقی که در دسترس می‌مانند').nextElementSibling,
    ).toHaveTextContent('سوابق حوزهٔ بیمه');
    for (const [path, label] of ownerIssuanceOperations) {
      expect(provinceApiAvailable).toHaveBeenCalledWith(
        path,
        expect.any(Function),
        expect.any(Function),
      );
      expect(blocked).toHaveTextContent(label);
      toggle(label);
    }
    await expectIssuanceGates(removed, false, true);
    expect(
      requiredOperations().getByRole('checkbox', { name: 'مشاهدهٔ پاداش‌ها' }),
    ).not.toBeChecked();
    expect(getPlan()).toBeNull();
    const links = within(screen.getByRole('alert')).getAllByRole('link');
    expect(links).toHaveLength(ownerIssuanceOperations.length);
    for (const link of links) expect(link).toHaveAccessibleName('پاداش‌ها');
    expect(review.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(review.getByRole('button', { name: restoreRewards }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(review.queryByRole('button', { name: restoreRewards })).toBeNull();
    const retained = review.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
    for (const [, label] of ownerIssuanceOperations) {
      expect(retained).toHaveTextContent(label);
      expect(requiredOperations().getByRole('checkbox', { name: label })).toBeChecked();
    }
    const restored = JSON.parse(download());
    expect(restored).toEqual({
      format: 'province-change-v1',
      source: createHash('sha256')
        .update(JSON.stringify([provinceId, [...modules].sort()]))
        .digest('hex'),
      modules: ['insurance', 'parts', 'procurement', 'rewards', 'rfq'],
    });
    await expectIssuanceGates(restored.modules, true, true);
    expect(provinceProfile()).toBe(running);
    expect(running.modules).toEqual(modules);
    fireEvent.click(screen.getByRole('button', { name: undoSingleAddition }));
    expect(getPlan()).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });
});

it('keeps owner issuance blocked until both modules return even when generic rewards are available', async () => {
  boot(['insurance', 'rewards', ...targetModules]);
  await expectLocalOnly(async () => {
    toggle('مدیریت موجودی انبار');
    toggle('بیمه');
    await expectIssuanceGates(JSON.parse(download()).modules, true, false);
    const review = operationsReview();
    expect(review.getByText('عملیاتی که فعال می‌مانند').nextElementSibling).toHaveTextContent(
      'مشاهدهٔ پاداش‌ها',
    );
    const revocation = 'پیگیری یک ابطال پیش از ثبت امتیاز صدور';
    toggle(revocation);
    expect(getPlan()).toBeNull();
    expect(within(screen.getByRole('alert')).getByRole('link')).toHaveAccessibleName('بیمه');
    toggle('پاداش‌ها');
    const warning = screen.getByRole('alert');
    expect(warning).toHaveTextContent(revocation);
    expect(within(warning).getAllByRole('link')).toHaveLength(2);
    expect(warning).not.toHaveTextContent(' یا ');
    fireEvent.click(review.getByRole('button', { name: restoreRewards }));
    expect(getPlan()).toBeNull();
    expect(within(screen.getByRole('alert')).getByRole('link')).toHaveAccessibleName('بیمه');
    fireEvent.click(review.getByRole('button', { name: restoreInsurance }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(JSON.parse(download()).modules).toEqual([
      'insurance',
      'inventory',
      'parts',
      'procurement',
      'rewards',
      'rfq',
    ]);
  });
});

const purchaseFixtureOperations = [
  ['/v1/rewards/me/purchase/history', 'سابقهٔ آزمایشی خریدهای من'],
  ['/v1/rewards/me/purchase/statements', 'صورت‌حساب‌های آزمایشی خریدهای من'],
  [
    '/v1/rewards/me/purchase/compensation-receipts',
    'رسیدهای آزمایشی کسر امتیاز بابت برگشت خریدهای من',
  ],
] as const;
const purchaseFixtureNotice = 'تغییر ماژول‌ها حالت آزمایشی خرید را فعال نمی‌کند';
const ownerPurchaseOperations = [
  ['/v1/rewards/me/purchase/lookup', 'پیگیری امتیاز خرید من از صفحهٔ سفارش'],
  ['/v1/rewards/me/purchase/lookups', 'بررسی گروهی ارزیابی‌های خرید من'],
  ['/v1/rewards/me/purchase/details', 'جزئیات امتیاز خریدهای من'],
  ...purchaseFixtureOperations,
  ['/v1/rewards/me/purchase/reversals/lookup', 'پیگیری یک برگشت خرید من'],
  ['/v1/rewards/me/purchase/reversals/lookups', 'بررسی گروهی برگشت‌های خرید من'],
  ['/v1/rewards/me/purchase/reversals/details', 'جزئیات برگشت‌های خرید من'],
  ['/v1/rewards/me/purchase/reversals/pending', 'درخواست‌های برگشت خرید من در دست بررسی'],
  ['/v1/rewards/me/purchase/reversals/posted', 'برگشت‌های خرید من با امتیاز ثبت‌شده'],
  ['/v1/rewards/me/purchase/reversals/unposted', 'برگشت‌های خرید من پیش از ثبت امتیاز'],
] as const;
const restorePurchaseParts = 'بازگرداندن «سفارش مستقیم قطعات» برای حفظ سوابق خرید و برگشت';
const restorePurchaseRewards = 'بازگرداندن «پاداش‌ها» برای حفظ سوابق خرید و برگشت';

function purchaseCheckbox(choices: readonly HTMLElement[], label: string): HTMLElement {
  const matches = choices.filter((choice) => choice.getAttribute('aria-label') === label);
  expect(matches).toHaveLength(1);
  expect(matches[0]).toHaveAccessibleName(label);
  return matches[0];
}

async function expectPersonalReads(session: WebSession, enabled: boolean): Promise<void> {
  // Empty references stop the real readers before any request or signed link is needed.
  const lookup = { kind: enabled ? 'invalid' : 'forbidden' };
  const page = { kind: enabled ? 'stale' : 'forbidden' };
  expect(purchaseReversalLookupEnabled(session)).toBe(enabled);
  expect(await lookupPurchaseEvaluations(session, [])).toEqual(lookup);
  expect(await lookupPurchaseDetails(session, [])).toEqual(lookup);
  expect(await lookupPurchaseReversal(session, '')).toEqual(lookup);
  expect(await lookupPurchaseReversals(session, { references: [] })).toEqual(lookup);
  expect(await lookupPurchaseReversalDetails(session, [])).toEqual(lookup);
  expect(await readPendingRefund(session, '')).toEqual(page);
  expect(await readPostedRefund(session, '')).toEqual(page);
  expect(await readUnpostedRefund(session, '')).toEqual(page);
}

async function expectPurchaseFixtureReads(session: WebSession, enabled: boolean): Promise<void> {
  expect(purchaseStatementsEnabled(session)).toBe(enabled);
  const receipt = { kind: enabled ? 'invalid' : 'forbidden' };
  expect(await readPurchaseReceipts(session, '', [])).toEqual(receipt);
  expect(await readPurchaseReversalReceipts(session, '')).toEqual(receipt);
  // Even a fixture owner cannot submit history or statement forms without CSRF and binding.
  jest.mocked(currentSession).mockResolvedValueOnce(session);
  expect(await readPurchaseHistory(new FormData())).toEqual({ kind: 'forbidden' });
  expect(await refreshHistoryStatements(session, new FormData())).toEqual({ kind: 'forbidden' });
}

async function expectPurchaseGates(modules: ProvinceModule[]): Promise<void> {
  const rewards = modules.includes('rewards');
  const enabled = rewards && modules.includes('parts');
  withDeploymentGates(JSON.stringify({ provinceId, modules }), (gates) => {
    expect(gates.provinceApiEnabled('/v1/rewards/me')).toBe(rewards);
    for (const [path] of ownerPurchaseOperations)
      expect(gates.provinceApiEnabled(path)).toBe(rewards);
    jest.mocked(moduleEnabled).mockImplementation(gates.moduleEnabled);
  });
  const { session, denied, subjectOnly } = rewardOwnerSessions();
  const orderId = 'ORD_' + '1'.repeat(26);
  const settings = jest.replaceProperty(process, 'env', { NODE_ENV: 'test' });
  try {
    expect(orderPurchaseLookupEnabled(session, orderId)).toBe(enabled);
    await expectPersonalReads(session, enabled);
    await expectPersonalReads(subjectOnly, false);
    for (const other of denied) {
      expect(orderPurchaseLookupEnabled(other, orderId)).toBe(false);
      await expectPersonalReads(other, false);
    }
    await expectPurchaseFixtureReads(session, false);
    settings.replaceValue({ NODE_ENV: 'test', WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE: 'false' });
    await expectPurchaseFixtureReads(session, false);
    settings.replaceValue({ NODE_ENV: 'test', WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE: 'true' });
    await expectPurchaseFixtureReads(session, enabled);
    await expectPurchaseFixtureReads(subjectOnly, false);
    for (const other of denied) await expectPurchaseFixtureReads(other, false);
  } finally {
    settings.restore();
    jest.mocked(currentSession).mockReset();
    jest.mocked(moduleEnabled).mockReset();
  }
}

it('revalidates personal purchase lookups and reversals when parts returns to a rewards draft', async () => {
  const modules: ProvinceModule[] = ['inventory', 'rewards', ...targetModules];
  jest.mocked(provinceApiAvailable).mockClear();
  const { container } = boot(modules);
  const running = provinceProfile();
  await expectLocalOnly(async () => {
    toggle('مدیریت موجودی انبار');
    toggle('سفارش مستقیم قطعات');
    const removed = JSON.parse(download()).modules;
    expect(removed).toEqual(['procurement', 'rewards', 'rfq']);
    await expectPurchaseGates(removed);
    const review = operationsReview();
    const blocked = review.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling;
    const retained = review.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
    expect(blocked).toHaveTextContent('ثبت سفارش مستقیم قطعات');
    expect(retained).toHaveTextContent('مشاهدهٔ پاداش‌ها');
    expect(retained).toHaveTextContent(requiredDemands);
    expect(retained).toHaveTextContent(requiredRfq);
    expect(review.getByText(/صاحب حساب/)).toHaveTextContent('در سازمان فعال');
    expect(review.getByText(/مجوز هر کاربر/)).toHaveTextContent('هیچ پرداخت یا بازپرداختی');
    expect(review.getByText(/دارندهٔ مجاز حساب در سازمان فعال/)).toHaveTextContent(
      purchaseFixtureNotice,
    );
    const choices = requiredOperations().getAllByRole('checkbox');
    for (const [path, label] of ownerPurchaseOperations) {
      expect(provinceApiAvailable).toHaveBeenCalledWith(
        path,
        expect.any(Function),
        expect.any(Function),
      );
      expect(blocked).toHaveTextContent(label);
      expect(retained).not.toHaveTextContent(label);
      const checkbox = purchaseCheckbox(choices, label);
      expect(checkbox).toHaveAttribute('value', path);
      fireEvent.click(checkbox);
    }
    expect(getPlan()).toBeNull();
    const links = within(screen.getByRole('alert')).getAllByRole('link');
    expect(links).toHaveLength(ownerPurchaseOperations.length);
    for (const link of links) expect(link).toHaveAccessibleName('سفارش مستقیم قطعات');
    expect(review.getAllByRole('button')).toHaveLength(1);
    fireEvent.click(review.getByRole('button', { name: restorePurchaseParts }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(review.queryByRole('button')).toBeNull();
    const restored = review.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
    expect(review.getByText(/دارندهٔ مجاز حساب در سازمان فعال/)).toHaveTextContent(
      purchaseFixtureNotice,
    );
    const restoredChoices = requiredOperations().getAllByRole('checkbox');
    for (const [, label] of ownerPurchaseOperations) {
      expect(restored).toHaveTextContent(label);
      expect(purchaseCheckbox(restoredChoices, label)).toBeChecked();
    }
    const plan = JSON.parse(download());
    expect(plan).toEqual({
      format: 'province-change-v1',
      source: createHash('sha256')
        .update(JSON.stringify([provinceId, [...modules].sort()]))
        .digest('hex'),
      modules: ['parts', 'procurement', 'rewards', 'rfq'],
    });
    await expectPurchaseGates(plan.modules);
    expect(provinceProfile()).toBe(running);
    expect(running.modules).toEqual(modules);
    fireEvent.click(screen.getByRole('button', { name: undoSingleAddition }));
    expect(getPlan()).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });
});

it.each(purchaseFixtureOperations)(
  'restores only validated parts dependencies for %s when rewards remains enabled',
  async (path, label) => {
    const options = catalogWithServices([
      { id: 'parts', selected: true, requires: ['procurement'], label: 'سفارش مستقیم قطعات' },
      { id: 'procurement', selected: true, requires: [], label: 'تجمیع تقاضاها' },
      { id: 'rewards', selected: true, requires: [], label: 'پاداش‌ها' },
      { id: 'inventory', selected: true, requires: [], label: 'مدیریت موجودی انبار' },
    ]);
    const source = createHash('sha256')
      .update(JSON.stringify([provinceId, options.map(({ id }) => id).sort()]))
      .digest('hex');
    render(
      <ProvincePlanner source={source} options={options}>
        وضعیت فعلی
      </ProvincePlanner>,
    );
    await expectLocalOnly(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
      toggle('مدیریت موجودی انبار');
      toggle('سفارش مستقیم قطعات');
      toggle('تجمیع تقاضاها');
      expect(JSON.parse(download()).modules).toEqual(['rewards']);
      toggle(label);
      expect(getPlan()).toBeNull();
      expect(within(screen.getByRole('alert')).getByRole('link')).toHaveAccessibleName(
        'سفارش مستقیم قطعات',
      );
      const before = checkedModules();
      const restore = operationsReview().getByRole('button');
      expect(restore).toHaveAccessibleName('پیش‌نمایش ' + restorePurchaseParts);
      fireEvent.click(restore);
      expect(checkedModules()).toEqual(before);
      expect(getPlan()).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: confirmAddition }));
      expect(JSON.parse(download()).modules).toEqual(['parts', 'procurement', 'rewards']);
      expect(requiredOperations().getByRole('checkbox', { checked: true })).toHaveAttribute(
        'value',
        path,
      );
      fireEvent.click(screen.getByRole('button', { name: undoAddition }));
      expect(checkedModules()).toEqual(before);
      expect(getPlan()).toBeNull();
    });
  },
);

it('requires both parts and rewards for purchase reversals even with another economic provider', async () => {
  boot(['insurance', 'rewards', ...targetModules]);
  await expectLocalOnly(async () => {
    toggle('مدیریت موجودی انبار');
    toggle('پاداش‌ها');
    const partsOnly = JSON.parse(download()).modules;
    expect(partsOnly).toEqual(['insurance', 'inventory', ...targetModules]);
    await expectPurchaseGates(partsOnly);
    const review = operationsReview();
    expect(review.getByRole('button')).toHaveAccessibleName(
      'بازگرداندن «پاداش‌ها» برای حفظ سوابق خرید، برگشت و صدور بیمه‌نامه',
    );
    toggle('پیگیری یک برگشت خرید من');
    expect(getPlan()).toBeNull();
    expect(within(screen.getByRole('alert')).getByRole('link')).toHaveAccessibleName('پاداش‌ها');
    toggle('سفارش مستقیم قطعات');
    const warning = screen.getByRole('alert');
    expect(within(warning).getAllByRole('link')).toHaveLength(2);
    expect(warning).not.toHaveTextContent(' یا ');
    expect(review.getAllByRole('button')).toHaveLength(2);
    fireEvent.click(review.getByRole('button', { name: restorePurchaseRewards }));
    expect(getPlan()).toBeNull();
    expect(within(screen.getByRole('alert')).getByRole('link')).toHaveAccessibleName(
      'سفارش مستقیم قطعات',
    );
    fireEvent.click(review.getByRole('button', { name: restorePurchaseParts }));
    expect(screen.queryByRole('alert')).toBeNull();
    const restored = JSON.parse(download()).modules;
    expect(restored).toEqual(['insurance', 'inventory', 'parts', 'procurement', 'rewards', 'rfq']);
    await expectPurchaseGates(restored);
  });
});

it('shows newly available purchase reads only in the projection when parts is added to rewards', async () => {
  boot(['procurement', 'rewards', 'rfq']);
  await expectLocalOnly(async () => {
    toggle('سفارش مستقیم قطعات');
    const review = operationsReview();
    const added = review.getByText('عملیاتی که فعال می‌شوند').nextElementSibling;
    expect(review.getByText(/دارندهٔ مجاز حساب در سازمان فعال/)).toHaveTextContent(
      purchaseFixtureNotice,
    );
    for (const [, label] of ownerPurchaseOperations) {
      expect(added).toHaveTextContent(label);
      expect(requiredOperations().queryByRole('checkbox', { name: label })).toBeNull();
    }
    expect(review.queryByRole('button')).toBeNull();
    expect(provinceProfile().modules).toEqual(['procurement', 'rewards', 'rfq']);
  });
});

it('needs a wallet provider for retained insurance history and accepts another provider', async () => {
  boot(['insurance', 'procurement', 'rewards']);
  const insuranceLine = 'سوابق حوزهٔ بیمه';
  await expectLocalOnly(async () => {
    toggle(insuranceLine);
    toggle('پاداش‌ها');
    expect(getPlan()).toBeNull();
    expect(
      historyImpact().getByText('سوابقی که از دسترس خارج می‌شوند').nextElementSibling,
    ).toHaveTextContent(insuranceLine);
    expect(within(screen.getByRole('alert')).getByRole('link')).toHaveAccessibleName('پاداش‌ها');
    toggle('سفارش مستقیم قطعات');
    expect(
      historyImpact().getByText('سوابقی که در دسترس می‌مانند').nextElementSibling,
    ).toHaveTextContent(insuranceLine);
    expect(screen.getByRole('group', { name: 'اثر طرح بر سوابق کیف پول' })).not.toHaveTextContent(
      procurementLine,
    );
    expect(JSON.parse(download()).modules).toEqual(['insurance', 'parts', 'procurement']);
  });
});

it('blocks export for a required RFQ despite unchanged services and restores only that module', async () => {
  const modules: ProvinceModule[] = ['parts', 'procurement', 'rfq', 'insurance'];
  const { container } = boot(modules);
  await expectLocalOnly(async () => {
    expect(requiredOperations().queryByRole('checkbox', { name: 'مشاهدهٔ پاداش‌ها' })).toBeNull();
    toggle('ثبت سفارش مستقیم قطعات');
    toggle(requiredDemands);
    toggle(requiredRfq);
    toggle('استعلام محرمانهٔ قیمت');
    expect(screen.getByText('سرویس‌های موردنیاز تغییری نمی‌کنند.')).toBeInTheDocument();
    const impact = within(screen.getByRole('group', { name: 'اثر طرح بر عملیات استان' }));
    expect(impact.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling).toHaveTextContent(
      requiredRfq,
    );
    const warning = screen.getByRole('alert');
    expect(warning).toHaveTextContent(requiredRfq);
    expect(warning).not.toHaveTextContent(requiredDemands);
    expect(getPlan()).toBeNull();
    expect(screen.queryByLabelText('انتخاب طرح و پیش‌نمایش تغییر')).toBeNull();
    expect(await axe(container)).toHaveNoViolations();

    toggle('بیمه');
    expect(getPlan()).toBeNull();
    fireEvent.click(within(warning).getByRole('link', { name: 'استعلام محرمانهٔ قیمت' }));
    expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).toHaveFocus();
    expect(getPlan()).toBeNull();
    toggle('استعلام محرمانهٔ قیمت');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(requiredOperations().getByRole('checkbox', { name: requiredRfq })).toBeChecked();
    expect(JSON.parse(download())).toEqual({
      format: 'province-change-v1',
      source: createHash('sha256')
        .update(JSON.stringify([provinceId, [...modules].sort()]))
        .digest('hex'),
      modules: ['parts', 'procurement', 'rfq'],
    });
    expect(provinceProfile().modules).toEqual(modules);
  });
});

it('rechecks required operations for file choices, replacement, prerequisite repair and undo', async () => {
  boot(['parts', 'procurement', 'rfq', 'insurance']);
  await expectLocalOnly(async () => {
    toggle('تجمیع تقاضاها');
    fireEvent.click(confirmRemoval());
    toggle('بیمه');
    const exported = download();
    reset();
    toggle(requiredDemands);
    toggle(requiredRfq);
    pick(file(exported));
    await fileReview().findByText(fileConflict);
    expect(fileReview().getByRole('alert')).toHaveTextContent(requiredDemands);
    fireEvent.click(fileReview().getByRole('button', { name: keepCurrentName }));
    toggle('حفظ تجمیع تقاضاها');
    expect(fileReview().getByText(fileConflict).parentElement).toHaveTextContent(requiredRfq);
    expect(fileReview().getByText(fileConflict).parentElement).not.toHaveTextContent(
      requiredDemands,
    );
    toggle('حفظ استعلام محرمانهٔ قیمت');
    expect(fileReview().queryByText(fileConflict)).toBeNull();
    toggle('حفظ استعلام محرمانهٔ قیمت');
    toggle('حفظ تجمیع تقاضاها');
    confirmReplacement();
    expect(getPlan()).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(requiredRfq);
    const preview = previewModule('استعلام محرمانهٔ قیمت');
    expect(getPlan()).toBeNull();
    fireEvent.click(within(preview).getByRole('button', { name: confirmAddition }));
    expect(JSON.parse(download()).modules).toEqual(['parts', 'procurement', 'rfq']);
    fireEvent.click(screen.getByRole('button', { name: undoAddition }));
    expect(getPlan()).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(requiredDemands);
  });
});

const supplierDirectory = ['/v1/suppliers', 'مشاهدهٔ فهرست تأمین‌کنندگان'] as const;
const supplierRegistration = [supplierDirectory[0], 'ثبت تأمین‌کننده'] as const;
const qualifiedSupplierDirectory = [
  '/v1/suppliers/qualified',
  'مشاهدهٔ تأمین‌کنندگان واجد صلاحیت در یک دستهٔ فعالیت',
] as const;
const supplierDetail = ['/v1/suppliers/sample', 'مشاهدهٔ جزئیات تأمین‌کننده'] as const;
const supplierPerformance = [
  '/v1/suppliers/sample/performance',
  'مشاهدهٔ عملکرد تأمین‌کنندهٔ سازمان خود',
] as const;

const supplierReceipts = [
  ['/v1/suppliers/registrations/lookup', 'پیگیری رسید ثبت تأمین‌کننده'],
  ['/v1/suppliers/sample/suspensions/lookup', 'پیگیری رسید تعلیق یا رفع تعلیق تأمین‌کننده'],
] as const;

const supplierQualificationRequests = [
  ['/v1/suppliers/qualifications', 'مشاهدهٔ صف بررسی صلاحیت تأمین‌کنندگان'],
  ['/v1/suppliers/sample/qualifications', 'ثبت یا اصلاح درخواست صلاحیت تأمین‌کننده'],
] as const;

const supplierOversight = [
  [
    '/v1/suppliers/sample/qualifications/sample/decision/lookup',
    'پیگیری تصمیم دربارهٔ صلاحیت تأمین‌کننده',
  ],
  ['/v1/suppliers/sample/suspend', 'تعلیق تأمین‌کننده'],
  ['/v1/suppliers/sample/reinstate', 'رفع تعلیق تأمین‌کننده'],
] as const;

const supplierOperations = [
  supplierDirectory,
  supplierRegistration,
  qualifiedSupplierDirectory,
  supplierDetail,
  supplierPerformance,
  ...supplierQualificationRequests,
  ['/v1/suppliers/sample/qualifications/lookup', 'پیگیری درخواست صلاحیت تأمین‌کننده'],
  ['/v1/suppliers/sample/qualifications/sample/approve', 'تأیید صلاحیت تأمین‌کننده'],
  ['/v1/suppliers/sample/qualifications/sample/reject', 'رد صلاحیت تأمین‌کننده'],
  ...supplierOversight,
  ...supplierReceipts,
] as const;

const credentialPicker = 'مسیر انتخاب سند برای درخواست صلاحیت تأمین‌کننده';

function expectMissingSupplierOperations(
  required: readonly (typeof supplierOperations)[number][],
): void {
  const missing = within(screen.getByRole('alert'))
    .getAllByRole('listitem')
    .map((item) => item.textContent?.split(' — ')[0]);
  expect(missing).toHaveLength(required.length);
  expect(missing).toEqual(expect.arrayContaining(required.map(([, label]) => label)));
}

function expectCredentialRoutes(modules: ProvinceModule[], suppliers: boolean): void {
  withDeploymentGates(JSON.stringify({ provinceId, modules }), (gates) => {
    expect(gates.provinceApiEnabled('/v1/documents')).toBe(true);
    expect(gates.provinceApiEnabled('/v1/suppliers')).toBe(suppliers);
    expect(gates.provinceApiEnabled(supplierDetail[0])).toBe(suppliers);
  });
}

it('checks all three credential picker routes in proposed and retained plans', async () => {
  const modules: ProvinceModule[] = ['insurance', 'parts', 'procurement'];
  boot(modules);
  const running = provinceProfile();
  await expectLocalOnly(async () => {
    toggle('سفارش مستقیم قطعات');
    toggle('تجمیع تقاضاها');
    const exported = download();
    const removed = JSON.parse(exported).modules;
    expect(removed).toEqual(['insurance']);
    expectCredentialRoutes(removed, false);
    expect(screen.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling).toHaveTextContent(
      credentialPicker,
    );
    toggle(credentialPicker);
    expect(getPlan()).toBeNull();
    const missing = within(screen.getByRole('alert')).getByRole('listitem');
    expect(missing).toHaveTextContent(credentialPicker);
    expect(
      within(missing)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual(['سفارش مستقیم قطعات', 'تجمیع تقاضاها']);

    toggle('سفارش مستقیم قطعات');
    const proposed = JSON.parse(download()).modules;
    expect(proposed).toEqual(['insurance', 'parts']);
    expectCredentialRoutes(proposed, true);
    expect(screen.getByText('عملیاتی که فعال می‌مانند').nextElementSibling).toHaveTextContent(
      credentialPicker,
    );

    reset();
    pick(file(exported));
    await fileReview().findByText(fileConflict);
    expect(fileReview().getByRole('alert')).toHaveTextContent(credentialPicker);
    fireEvent.click(fileReview().getByRole('button', { name: keepCurrentName }));
    toggle('حفظ تجمیع تقاضاها');
    expect(fileReview().queryByText(fileConflict)).toBeNull();
    confirmReplacement();
    const retained = JSON.parse(download()).modules;
    expect(retained).toEqual(['insurance', 'procurement']);
    expectCredentialRoutes(retained, true);
    expect(screen.getByText('عملیاتی که فعال می‌مانند').nextElementSibling).toHaveTextContent(
      credentialPicker,
    );
    expect(requiredOperations().getByRole('checkbox', { name: credentialPicker })).toBeChecked();
    expect(provinceProfile()).toBe(running);
    expect(running.modules).toEqual(modules);
  });
});

// Both providers normally expose these routes. Narrow one gate to isolate its effect.
async function withRestrictedSupplierRoute(
  closedPath: string,
  check: () => Promise<void>,
): Promise<void> {
  const gate = jest.mocked(provinceApiAvailable);
  const { provinceApiAvailable: available } =
    jest.requireActual<typeof import('@/lib/province-api')>('@/lib/province-api');
  gate.mockImplementation(
    (path, hasModule, hasService) =>
      available(path, hasModule, hasService) && (path !== closedPath || hasModule('parts')),
  );
  try {
    boot(['parts', 'procurement']);
    await expectLocalOnly(check);
  } finally {
    gate.mockImplementation(available);
  }
}

it('blocks a required qualified directory independently of ordinary supplier listing', async () => {
  const [path, label] = qualifiedSupplierDirectory;
  await withRestrictedSupplierRoute(path, async () => {
    toggle(supplierDirectory[1]);
    toggle('سفارش مستقیم قطعات');
    const retained = operationsReview().getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
    const blocked = operationsReview().getByText('عملیاتی که مسدود می‌شوند').nextElementSibling;
    expect(retained?.textContent?.split('، ')).toEqual(
      expect.arrayContaining([supplierDirectory[1], credentialPicker]),
    );
    expect(retained?.textContent?.split('، ')).not.toContain(label);
    expect(blocked?.textContent?.split('، ')).toContain(label);
    expect(JSON.parse(download()).modules).toEqual(['procurement']);

    const qualified = requiredOperations().getByRole('checkbox', { name: label });
    expect(qualified).toHaveAttribute('value', `GET ${path}`);
    expect(qualified).not.toBeChecked();
    fireEvent.click(qualified);
    expectMissingSupplierOperations([qualifiedSupplierDirectory]);
    expect(getPlan()).toBeNull();
  });
});

it.each(['/v1/documents', supplierDirectory[0], supplierDetail[0]])(
  'blocks the credential picker when only %s closes despite an available qualification route',
  async (closedPath) => {
    await withRestrictedSupplierRoute(closedPath, async () => {
      toggle(credentialPicker);
      toggle('سفارش مستقیم قطعات');
      const retained = screen.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
      expect(retained).toHaveTextContent('ثبت یا اصلاح درخواست صلاحیت تأمین‌کننده');
      expect(retained).not.toHaveTextContent(credentialPicker);
      if (closedPath === supplierDirectory[0]) {
        const blocked = screen.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling;
        expect(blocked?.textContent?.split('، ')).toEqual(
          expect.arrayContaining([supplierDirectory[1], supplierRegistration[1]]),
        );
        expect(retained?.textContent?.split('، ')).toContain(supplierReceipts[0][1]);
        expect(retained?.textContent?.split('، ')).toContain(qualifiedSupplierDirectory[1]);
      }
      if (closedPath === supplierDetail[0]) {
        expect(retained).toHaveTextContent('مشاهدهٔ فهرست تأمین‌کنندگان');
        expect(screen.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling).toHaveTextContent(
          supplierDetail[1],
        );
      }
      expect(screen.getByRole('alert')).toHaveTextContent(credentialPicker);
      expect(getPlan()).toBeNull();
    });
  },
);

it.each([
  supplierDirectory,
  supplierRegistration,
  qualifiedSupplierDirectory,
  supplierDetail,
  supplierPerformance,
  ...supplierQualificationRequests,
  ...supplierOversight,
  ...supplierReceipts,
])(
  'requires explicit restoration of %s (%s) only after the last supplier provider is removed',
  async (path, label) => {
    const modules: ProvinceModule[] = ['insurance', 'parts', 'procurement'];
    boot(modules);
    const running = provinceProfile();
    const parts = 'سفارش مستقیم قطعات';
    const procurement = 'تجمیع تقاضاها';
    await expectLocalOnly(async () => {
      toggle(label);
      toggle(parts);
      const retained = screen.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
      expect(retained?.textContent?.split('، ')).toContain(label);
      const retainedModules = JSON.parse(download()).modules;
      expect(retainedModules).toEqual(['insurance', 'procurement']);
      withDeploymentGates(JSON.stringify({ provinceId, modules: retainedModules }), (gates) => {
        expect(gates.provinceApiEnabled(path)).toBe(true);
        expect(gates.provinceApiEnabled('/v1/orders')).toBe(false);
        expect(gates.provinceApiEnabled('/v1/rfqs')).toBe(false);
      });

      toggle(procurement);
      expect(getPlan()).toBeNull();
      const warning = within(screen.getByRole('alert'));
      const missing = warning.getByRole('listitem');
      expect(missing.textContent?.split(' — ')[0]).toBe(label);
      expect(within(missing).getAllByRole('link')).toHaveLength(2);
      expect(within(missing).getByRole('link', { name: procurement })).toBeInTheDocument();
      fireEvent.click(within(missing).getByRole('link', { name: parts }));
      expect(screen.getByRole('checkbox', { name: parts })).toHaveFocus();
      expect(getPlan()).toBeNull();

      toggle(parts);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(requiredOperations().getByRole('checkbox', { name: label })).toBeChecked();
      const restored = JSON.parse(download()).modules;
      expect(restored).toEqual(['insurance', 'parts']);
      withDeploymentGates(JSON.stringify({ provinceId, modules: restored }), (gates) => {
        expect(gates.provinceApiEnabled(path)).toBe(true);
        expect(gates.provinceApiEnabled('/v1/aggregations')).toBe(false);
        expect(gates.provinceApiEnabled('/v1/rfqs')).toBe(false);
      });
      expect(provinceProfile()).toBe(running);
      expect(running.modules).toEqual(modules);
    });
  },
);

it('revalidates required supplier routes when either provider is retained', async () => {
  const modules: ProvinceModule[] = ['insurance', 'parts', 'procurement'];
  // Registration must not implicitly mark the directory as required on the same path.
  const required = supplierOperations.filter((operation) => operation !== supplierDirectory);
  boot(modules);
  const running = provinceProfile();
  await expectLocalOnly(async () => {
    toggle('سفارش مستقیم قطعات');
    toggle('تجمیع تقاضاها');
    const blocked = screen.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling;
    for (const [path, label] of supplierOperations) {
      expect(provinceApiAvailable).toHaveBeenCalledWith(
        path,
        expect.any(Function),
        expect.any(Function),
      );
      expect(blocked?.textContent?.split('، ')).toContain(label);
    }
    const exported = download();
    const removed = JSON.parse(exported).modules;
    expect(removed).toEqual(['insurance']);
    withDeploymentGates(JSON.stringify({ provinceId, modules: removed }), (gates) => {
      for (const [path] of supplierOperations) expect(gates.provinceApiEnabled(path)).toBe(false);
    });
    for (const [, label] of required) toggle(label);
    expect(getPlan()).toBeNull();
    expect(screen.queryByLabelText('انتخاب طرح و پیش‌نمایش تغییر')).toBeNull();
    expectMissingSupplierOperations(required);

    toggle('سفارش مستقیم قطعات');
    const retained = screen.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
    for (const [, label] of supplierOperations)
      expect(retained?.textContent?.split('، ')).toContain(label);
    expect(JSON.parse(download()).modules).toEqual(['insurance', 'parts']);

    reset();
    pick(file(exported));
    await fileReview().findByText(fileConflict);
    const fileMissing = within(fileReview().getByRole('alert'))
      .getByText((text) => text.split('، ').includes(supplierRegistration[1]))
      .textContent?.split('، ');
    expect(fileMissing).toHaveLength(required.length);
    expect(fileMissing).toEqual(expect.arrayContaining(required.map(([, label]) => label)));
    fireEvent.click(fileReview().getByRole('button', { name: keepCurrentName }));
    toggle('حفظ تجمیع تقاضاها');
    expect(fileReview().queryByText(fileConflict)).toBeNull();
    confirmReplacement();
    const restored = download();
    expect(JSON.parse(restored)).toEqual({
      format: 'province-change-v1',
      source: createHash('sha256')
        .update(JSON.stringify([provinceId, modules]))
        .digest('hex'),
      modules: ['insurance', 'procurement'],
    });
    const result = JSON.parse(
      runPlannerCli([changePlan], Buffer.from(restored), {
        RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId, modules }),
      }),
    );
    expect(result).toMatchObject({
      kind: 'change-preview',
      target: {
        modules: ['insurance', 'procurement'],
        services: expect.arrayContaining(['supplier']),
      },
    });
    withDeploymentGates(JSON.stringify({ provinceId, modules: result.target.modules }), (gates) => {
      for (const [path] of supplierOperations) expect(gates.provinceApiEnabled(path)).toBe(true);
      expect(gates.provinceApiEnabled('/v1/orders')).toBe(false);
      expect(gates.provinceApiEnabled('/v1/rfqs')).toBe(false);
    });
    for (const [, label] of required) {
      expect(requiredOperations().getByRole('checkbox', { name: label })).toBeChecked();
    }
    expect(
      requiredOperations().getByRole('checkbox', { name: supplierDirectory[1] }),
    ).not.toBeChecked();
    expect(provinceProfile()).toBe(running);
    expect(running.modules).toEqual(modules);
  });
});

it.each([
  { provinceId, modules: ['insurance', 'procurement'], provider: 'تجمیع تقاضاها' },
  { provinceId: 'other', modules: ['insurance', 'parts'], provider: 'سفارش مستقیم قطعات' },
])(
  'rejects stale or foreign supplier selections after switching to $provinceId with $modules',
  async ({ provinceId: nextId, modules, provider }) => {
    const { rerender } = boot(['insurance', 'parts']);
    const required = [
      supplierDirectory,
      supplierRegistration,
      qualifiedSupplierDirectory,
      supplierDetail,
      supplierPerformance,
      ...supplierQualificationRequests,
      ...supplierReceipts,
    ];
    await expectLocalOnly(async () => {
      for (const [, label] of required) toggle(label);
      toggle('تجمیع تقاضاها');
      const previous = download();
      toggle('تجمیع تقاضاها');
      toggle('سفارش مستقیم قطعات');
      expect(getPlan()).toBeNull();
      expectMissingSupplierOperations(required);

      const next = parseProvinceProfile({ provinceId: nextId, modules });
      jest.mocked(provinceProfile).mockReturnValue(next);
      rerender(<ProvinceConfiguration />);
      fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
      for (const [, label] of required) {
        expect(requiredOperations().getByRole('checkbox', { name: label })).not.toBeChecked();
      }
      toggle(provider);
      const draft = download();
      expect(JSON.parse(draft).modules).toEqual(['insurance']);

      pick(file(previous));
      expect(await fileReview().findByRole('alert')).toHaveTextContent('نمایهٔ فعلی این استان');
      expectReadOnlyFile();
      expect(preview()).toBeNull();
      expect(download()).toBe(draft);
      expect(provinceProfile()).toBe(next);
      expect(next.modules).toEqual(modules);
    });
  },
);

it('previews supplier access through RFQ prerequisites without granting it', async () => {
  const modules: ProvinceModule[] = ['insurance'];
  boot(modules);
  const running = provinceProfile();
  await expectLocalOnly(async () => {
    const preview = previewModule('استعلام محرمانهٔ قیمت');
    fireEvent.click(within(preview).getByRole('button', { name: confirmAddition }));
    const review = screen.getByRole('group', { name: 'اثر طرح بر عملیات استان' });
    const added = within(review).getByText('عملیاتی که فعال می‌شوند').nextElementSibling;
    expect(added).toHaveTextContent(credentialPicker);
    expect(requiredOperations().queryByRole('checkbox', { name: credentialPicker })).toBeNull();
    expect(review).toHaveTextContent('فهرست تأمین‌کنندگان، جزئیات تأمین‌کننده و فهرست اسناد');
    expect(review).toHaveTextContent('مجوز دسترسی متقاضی به اسناد جداگانه بررسی می‌شود.');
    expect(review).toHaveTextContent('مجوز هر کاربر همچنان به نقش و سازمان او بستگی دارد.');
    expect(within(review).queryByRole('link')).toBeNull();
    withDeploymentGates(JSON.stringify({ provinceId, modules }), (gates) => {
      for (const [path, label] of supplierOperations) {
        expect(added?.textContent?.split('، ')).toContain(label);
        expect(requiredOperations().queryByRole('checkbox', { name: label })).toBeNull();
        expect(gates.provinceApiEnabled(path)).toBe(false);
      }
    });
    expect(JSON.parse(download()).modules).toEqual(['insurance', 'procurement', 'rfq']);
    expect(provinceProfile()).toBe(running);
    expect(running.modules).toEqual(modules);
  });
});

const paymentStatus = ['/v1/payment-intents/sample', 'مشاهدهٔ وضعیت درخواست پرداخت'] as const;
const paymentRecheck = [
  '/v1/payment-intents/sample/recheck',
  'استعلام دوبارهٔ نتیجهٔ شارژ کیف پول',
] as const;
const requeueReceipt = [
  '/v1/payment-intents/sample/reconciliation/requeue/receipt',
  'پیگیری رسید بازگشت پروندهٔ پرداخت به صف',
] as const;
const paymentOperations = [
  paymentStatus,
  paymentRecheck,
  ['/v1/payment-intents/reconciliation/escalated', 'مشاهدهٔ صف رسیدگی به بازپرداخت‌ها'],
  ['/v1/payment-intents/sample/reconciliation', 'مشاهدهٔ پروندهٔ تطبیق پرداخت'],
  ['/v1/payment-intents/sample/reconciliation/requeue', 'بازگرداندن پروندهٔ پرداخت به صف بررسی'],
  requeueReceipt,
  ['/v1/payment-intents/sample/reconciliation/resolutions', 'ثبت پیشنهاد تعیین تکلیف بازپرداخت'],
  [
    '/v1/payment-intents/sample/reconciliation/resolutions/receipt',
    'پیگیری رسید ثبت پیشنهاد بازپرداخت',
  ],
  [
    '/v1/payment-intents/sample/reconciliation/resolutions/sample/approve',
    'تأیید پیشنهاد تعیین تکلیف بازپرداخت',
  ],
  [
    '/v1/payment-intents/sample/reconciliation/resolutions/sample/approve/receipt',
    'پیگیری رسید تأیید پیشنهاد بازپرداخت',
  ],
  [
    '/v1/payment-intents/sample/reconciliation/resolutions/sample/reject',
    'رد پیشنهاد تعیین تکلیف بازپرداخت',
  ],
  [
    '/v1/payment-intents/sample/reconciliation/resolutions/sample/reject/receipt',
    'پیگیری رسید رد پیشنهاد بازپرداخت',
  ],
] as const;

it('round-trips payment status, recheck and reconciliation through a validated change of provider', async () => {
  const modules: ProvinceModule[] = ['parts', 'procurement', 'rewards', 'rfq'];
  boot(modules);
  const running = provinceProfile();
  await expectLocalOnly(async () => {
    toggle('سفارش مستقیم قطعات');
    toggle('پاداش‌ها');
    const throughRfq = screen.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
    expect(throughRfq).toHaveTextContent(requiredRfq);
    for (const [, label] of paymentOperations) expect(throughRfq).toHaveTextContent(label);

    jest.mocked(provinceApiAvailable).mockClear();
    toggle('استعلام محرمانهٔ قیمت');
    const blocked = screen.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling;
    expect(blocked).toHaveTextContent(requiredRfq);
    expect(screen.getByText('عملیاتی که فعال می‌مانند').nextElementSibling).toHaveTextContent(
      requiredDemands,
    );
    for (const [path, label] of paymentOperations) {
      expect(provinceApiAvailable).toHaveBeenCalledWith(
        path,
        expect.any(Function),
        expect.any(Function),
      );
      expect(blocked).toHaveTextContent(label);
    }
    const stripped = download();
    const removed = JSON.parse(stripped).modules;
    expect(removed).toEqual(['procurement']);
    withDeploymentGates(JSON.stringify({ provinceId, modules: removed }), (gates) => {
      for (const [path] of paymentOperations) expect(gates.provinceApiEnabled(path)).toBe(false);
    });
    for (const [, label] of paymentOperations) toggle(label);
    expect(getPlan()).toBeNull();
    for (const [, label] of paymentOperations)
      expect(screen.getByRole('alert')).toHaveTextContent(label);

    toggle('سفارش مستقیم قطعات');
    expect(JSON.parse(download()).modules).toEqual(['parts', 'procurement']);
    reset();
    pick(file(stripped));
    await fileReview().findByText(fileConflict);
    for (const [, label] of paymentOperations)
      expect(fileReview().getByRole('alert')).toHaveTextContent(label);
    fireEvent.click(fileReview().getByRole('button', { name: keepCurrentName }));
    toggle('حفظ پاداش‌ها');
    expect(fileReview().queryByText(fileConflict)).toBeNull();
    confirmReplacement();
    const exported = download();
    const retained = ['procurement', 'rewards'];
    expect(JSON.parse(exported)).toEqual({
      format: 'province-change-v1',
      source: createHash('sha256')
        .update(JSON.stringify([provinceId, modules]))
        .digest('hex'),
      modules: retained,
    });
    const result = JSON.parse(
      runPlannerCli([changePlan], Buffer.from(exported), {
        RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId, modules }),
      }),
    );
    expect(result).toMatchObject({
      kind: 'change-preview',
      target: { modules: retained, services: expect.arrayContaining(['economic']) },
    });
    withDeploymentGates(JSON.stringify({ provinceId, modules: result.target.modules }), (gates) => {
      for (const [path] of paymentOperations) expect(gates.provinceApiEnabled(path)).toBe(true);
    });
    reset();
    await applyFile(exported);
    expect(download()).toBe(exported);
    const required = requiredOperations();
    for (const [, label] of paymentOperations)
      expect(required.getByRole('checkbox', { name: label })).toBeChecked();
    expect(provinceProfile()).toBe(running);
    expect(running.modules).toEqual(modules);
  });
});

it.each([
  { required: paymentStatus[1], other: paymentRecheck[1] },
  { required: paymentRecheck[1], other: paymentStatus[1] },
])(
  'can require $required independently when the last economic module is restored',
  async ({ required, other }) => {
    const modules: ProvinceModule[] = ['inventory', 'parts', 'procurement'];
    boot(modules);
    await expectLocalOnly(async () => {
      toggle('مدیریت موجودی انبار');
      toggle('سفارش مستقیم قطعات');
      const blocked = operationsReview().getByText('عملیاتی که مسدود می‌شوند').nextElementSibling;
      expect(blocked).toHaveTextContent(required);
      expect(blocked).toHaveTextContent(other);
      toggle(required);
      const warning = screen.getByRole('alert');
      expect(warning).toHaveTextContent(required);
      expect(warning).not.toHaveTextContent(other);
      expect(getPlan()).toBeNull();

      toggle('سفارش مستقیم قطعات');
      const retained = operationsReview().getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
      expect(retained).toHaveTextContent(required);
      expect(retained).toHaveTextContent(other);
      expect(requiredOperations().getByRole('checkbox', { name: required })).toBeChecked();
      expect(requiredOperations().getByRole('checkbox', { name: other })).not.toBeChecked();
      expect(JSON.parse(download()).modules).toEqual(['parts', 'procurement']);
      expect(provinceProfile().modules).toEqual(modules);
    });
  },
);

it('blocks a lost payment reconciliation receipt even when the wallet and requeue remain available', async () => {
  // Today's economic gate is shared. Simulate a narrower gate for just this receipt.
  const gate = jest.mocked(provinceApiAvailable);
  const { provinceApiAvailable: available } =
    jest.requireActual<typeof import('@/lib/province-api')>('@/lib/province-api');
  const [receiptPath, receipt] = requeueReceipt;
  gate.mockImplementation(
    (path, hasModule, hasService) =>
      available(path, hasModule, hasService) && (path !== receiptPath || hasModule('parts')),
  );
  try {
    boot(['parts', 'procurement', 'rewards']);
    await expectLocalOnly(async () => {
      toggle(receipt);
      toggle('سفارش مستقیم قطعات');
      const retained = screen.getByText('عملیاتی که فعال می‌مانند').nextElementSibling;
      expect(retained).toHaveTextContent('مشاهدهٔ کیف پول');
      expect(retained).toHaveTextContent('بازگرداندن پروندهٔ پرداخت به صف بررسی');
      expect(retained).not.toHaveTextContent(receipt);
      expect(screen.getByText('عملیاتی که مسدود می‌شوند').nextElementSibling).toHaveTextContent(
        receipt,
      );
      expect(screen.getByRole('alert')).toHaveTextContent(receipt);
      expect(getPlan()).toBeNull();
      const parts = 'سفارش مستقیم قطعات';
      fireEvent.click(within(screen.getByRole('alert')).getByRole('link', { name: parts }));
      expect(screen.getByRole('checkbox', { name: parts })).toHaveFocus();
      expect(getPlan()).toBeNull();
      toggle('سفارش مستقیم قطعات');
      toggle('پاداش‌ها');
      expect(JSON.parse(download()).modules).toEqual(['parts', 'procurement']);
      expect(requiredOperations().getByRole('checkbox', { name: receipt })).toBeChecked();
    });
  } finally {
    gate.mockImplementation(available);
  }
});

it('keeps payment route availability separate from roles, ownership and posted credit', async () => {
  const modules: ProvinceModule[] = ['procurement'];
  boot(modules);
  const running = provinceProfile();
  const session = {
    subject: 'USR-1',
    username: 'resolver',
    organizationId: 'ORG-A',
    accessToken: actingAccessToken('ORG-A', ['UNION_ADMIN']),
    accessTokenExpiresAt: 2_000_000_000,
    refreshToken: 'fixture',
    csrfToken: 'csrf',
    issuedAt: 1_900_000_000,
  };
  function checkPaymentAuthority(): void {
    expect(mayReadRefundQueue(session)).toBe(true);
    const admin = actingAccessToken('ORG-A', ['OPERATOR'], {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    });
    expect(mayReadRefundQueue({ ...session, accessToken: admin })).toBe(true);
    expect(
      mayReadRefundQueue({ ...session, accessToken: actingAccessToken('ORG-A', ['SYSTEM_ADMIN']) }),
    ).toBe(false);
    expect(
      mayReadRefundQueue({ ...session, accessToken: actingAccessToken('ORG-A', ['OPERATOR']) }),
    ).toBe(false);
    expect(
      mayReadRefundQueue({
        ...session,
        accessToken: actingAccessToken('ORG-A', ['AUDITOR', 'UNION_ADMIN']),
      }),
    ).toBe(false);
    expect(mayReadRefundQueue({ ...session, organizationId: 'ORG-B' })).toBe(false);

    const wallet = {
      id: 'WLT-A',
      organizationId: session.organizationId,
      currency: 'IRR',
    } as const;
    const payment = {
      id: 'PAY-A',
      createdAt: '2026-03-01T10:00:00Z',
      amountMinor: '125000',
      progress: 'AUTHORIZED',
      capturedAt: null,
      refundedAt: null,
      originalCredit: null,
      refundJournal: null,
    } as const;
    // A queue reader still needs the owner's permission for this specific payment.
    expect(paymentRecheckForm(session, wallet, payment, {})).toBeUndefined();
    const eligible = { ...payment, canRecheck: true } as const;
    expect(
      paymentRecheckForm(session, { ...wallet, organizationId: 'ORG-B' }, eligible, {}),
    ).toBeUndefined();
    const claim = {
      paymentId: payment.id,
      transactionId: 'TXN-A',
      organizationId: wallet.organizationId,
      amountMinor: payment.amountMinor,
      capturedAt: '2026-03-01T10:01:00Z',
    };
    expect(
      paymentTransactionLinks(new Map([[claim.transactionId, claim]]), {
        id: payment.id,
        result: { kind: 'OK', data: eligible },
      }),
    ).toEqual([]);
  }
  await expectLocalOnly(async () => {
    checkPaymentAuthority();
    toggle('استعلام محرمانهٔ قیمت');
    const review = screen.getByRole('group', { name: 'اثر طرح بر عملیات استان' });
    expect(review).toHaveTextContent('مجوز هر کاربر همچنان به نقش و سازمان او بستگی دارد.');
    expect(review).toHaveTextContent(
      'این بررسی هیچ پرداخت یا بازپرداختی را اجرا یا تأیید نمی‌کند.',
    );
    const added = within(review).getByText('عملیاتی که فعال می‌شوند').nextElementSibling;
    expect(review).toHaveTextContent(
      'فقط ایجادکنندهٔ مجاز درخواست در سازمان فعال می‌تواند نتیجهٔ شارژ شبیه‌سازی‌شده را دوباره استعلام کند.',
    );
    expect(review).toHaveTextContent(
      'پاسخ استعلام به‌تنهایی ثبت اعتبار در دفتر کل را تأیید نمی‌کند.',
    );
    for (const [, label] of paymentOperations) {
      expect(added).toHaveTextContent(label);
      expect(requiredOperations().queryByRole('checkbox', { name: label })).toBeNull();
    }
    expect(JSON.parse(download()).modules).toEqual(['procurement', 'rfq']);
    expect(provinceProfile()).toBe(running);
    checkPaymentAuthority();
  });
});

it('retains a required shared operation through another provider and isolates choices by province', async () => {
  const modules: ProvinceModule[] = ['parts', 'procurement', 'rewards'];
  const { rerender } = boot(modules);
  const wallet = 'مشاهدهٔ کیف پول';
  toggle(wallet);
  toggle('سفارش مستقیم قطعات');
  expect(JSON.parse(download()).modules).toEqual(['procurement', 'rewards']);
  toggle('پاداش‌ها');
  expect(getPlan()).toBeNull();
  toggle(wallet);
  expect(JSON.parse(download()).modules).toEqual(['procurement']);
  toggle(wallet);
  reset();
  expect(requiredOperations().getByRole('checkbox', { name: wallet })).toBeChecked();
  jest
    .mocked(provinceProfile)
    .mockReturnValue(parseProvinceProfile({ provinceId: 'other', modules }));
  rerender(<ProvinceConfiguration />);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expect(requiredOperations().getByRole('checkbox', { name: wallet })).not.toBeChecked();
});

it('distinguishes services with the same display label when adding parts to grouped demands', () => {
  const options = catalogWithServices([
    { id: 'procurement', selected: true, requires: [], label: 'تقاضا' },
    { id: 'parts', selected: false, requires: [], label: 'قطعات' },
  ]);
  const source = createHash('sha256')
    .update(JSON.stringify([provinceId, ['procurement']]))
    .digest('hex');
  render(
    <ProvincePlanner source={source} options={options}>
      وضعیت فعلی
    </ProvincePlanner>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  toggle('قطعات');
  expect(screen.getByText('سرویس‌های موردنیاز جدید').nextElementSibling).toHaveTextContent(
    /^مشترک$/,
  );
  const review = within(screen.getByRole('group', { name: 'اثر طرح بر عملیات استان' }));
  const added = review.getByText('عملیاتی که فعال می‌شوند').nextElementSibling;
  expect(added).toHaveTextContent('ثبت سفارش مستقیم قطعات');
  expect(added).toHaveTextContent('مشاهدهٔ کیف پول');
  expect(added).not.toHaveTextContent('پاداش');
  expect(review.getByText('عملیاتی که فعال می‌مانند').nextElementSibling).toHaveTextContent(
    'مشاهدهٔ فهرست تأمین‌کنندگان',
  );
  expect(JSON.parse(download()).modules).toEqual(['parts', 'procurement']);
});

it.each(['missing', 'substituted', 'duplicate'] as const)(
  'blocks export with a %s supplier dependency even when procurement provides it',
  (defect) => {
    const options = catalogWithServices([
      { id: 'insurance', selected: true, requires: [], label: 'بیمه' },
      { id: 'parts', selected: false, requires: [], label: 'قطعات' },
      { id: 'procurement', selected: false, requires: [], label: 'تقاضا' },
    ]);
    const inconsistent = options.map((item): ModuleOption => {
      if (item.id !== 'parts') return item;
      const services = item.services.filter(({ service }) => service !== 'supplier');
      if (defect !== 'missing') {
        services.push({
          service: defect === 'substituted' ? 'procurement' : 'economic',
          label: 'مشترک',
        });
      }
      return { ...item, services };
    });
    render(
      <ProvincePlanner source={plan.source} options={inconsistent}>
        وضعیت فعلی
      </ProvincePlanner>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    toggle('تقاضا');
    expect(getPlan()).toBeInTheDocument();
    toggle('قطعات');
    expect(screen.getByText('وابستگی سرویس‌ها با دسترسی عملیات سازگار نیست.')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'اثر طرح بر عملیات استان' })).toBeNull();
    expect(getPlan()).toBeNull();
    expect(screen.queryByRole('link', { name: 'دریافت فایل طرح بازگشت' })).toBeNull();
    toggle('قطعات');
    expect(JSON.parse(download()).modules).toEqual(['insurance', 'procurement']);
  },
);

it('keeps the original selection, prevents an empty plan and makes removal impact explicit', () => {
  boot(['parts', 'inventory']);
  toggle('سفارش مستقیم قطعات');
  const scope = screen.getByText('سرویس‌هایی که دیگر لازم نیستند').parentElement;
  expect(scope).toHaveTextContent('بازارگاه');
  expect(scope).not.toHaveTextContent('انبار');
  toggle('مدیریت موجودی انبار');
  expect(screen.getByRole('status')).toHaveTextContent('دست‌کم یک ماژول');
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'بازنشانی انتخاب‌ها' }));
  expect(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' })).toBeChecked();
  expect(getPlan()).toBeNull();
  expect(undoReset()).toBeEnabled();
  toggle('پاداش‌ها');
  expect(undoReset()).toBeNull();
  expect(getPlan()).toBeInTheDocument();
  expect(screen.queryByText('سرویس‌های موردنیاز جدید')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
  expect(screen.getByText('پاداش‌ها').closest('li')).toHaveTextContent('غیرفعال');
  expect(getPlan()).toBeNull();
});

it('undoes a draft reset locally and invalidates replacement review and late file reads', async () => {
  const { container } = boot(['insurance']);
  await expectLocalOnly(async () => {
    toggle('بیمه');
    toggle('سفارش مستقیم قطعات');
    toggle('تجمیع تقاضاها');
    toggle('استعلام محرمانهٔ قیمت');
    const before = download();
    expect(JSON.parse(before)).toEqual({ ...plan, modules: targetModules });
    pick(file(raw));
    fireEvent.click(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' }));
    expect(comparison()).toHaveFocus();

    reset();
    expect(undoReset()).toBeEnabled();
    expect(screen.getByRole('button', { name: /بازنشانی انتخاب‌ها/ })).toBeDisabled();
    expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
    expect(screen.getByRole('checkbox', { name: 'بیمه' })).toBeChecked();
    expect(screen.queryByRole('button', { name: replaceName })).toBeNull();
    expect(preview()).toBeNull();
    expect(getPlan()).toBeNull();
    expect(await axe(container)).toHaveNoViolations();

    const finish = pickPendingFile(incomplete);
    restoreReset();
    await act(finish);
    expectNoCorrection();
    expect(preview()).toBeNull();
    expect(undoReset()).toBeNull();
    expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
    expect(download()).toBe(before);
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    expect(screen.getByText('استعلام محرمانهٔ قیمت').closest('li')).toHaveTextContent('غیرفعال');
    expect(screen.getByText('بیمه').closest('li')).not.toHaveTextContent('غیرفعال');
  });
});

it('restores dependency warnings on reset undo until the draft is explicitly repaired', () => {
  boot(['insurance']);
  toggle('استعلام محرمانهٔ قیمت');
  toggle('حمل مرجوعی قطعات');
  const warning = screen.getByRole('status').textContent;
  expect(warning).toContain('تجمیع تقاضاها');
  expect(warning).toContain('مدیریت موجودی انبار');
  reset();
  expect(screen.queryByText('نیازمند تجمیع تقاضاها')).toBeNull();
  restoreReset();
  expect(screen.getByRole('status').textContent).toBe(warning);
  expect(screen.getByText('نیازمند تجمیع تقاضاها')).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' })).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' })).not.toBeChecked();
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'افزودن پیش‌نیازها' }));
  expect(undoReset()).toBeNull();
  expect(JSON.parse(download())).toEqual({
    ...plan,
    modules: ['insurance', 'inventory', 'parts', 'procurement', 'return-shipments', 'rfq'],
  });
});

it('remembers only checked edits on reset, never an unconfirmed removal preview', () => {
  boot(['insurance']);
  toggle('تجمیع تقاضاها');
  toggle('استعلام محرمانهٔ قیمت');
  const before = download();
  expect(JSON.parse(before)).toEqual({ ...plan, modules: ['insurance', 'procurement', 'rfq'] });
  toggle('تجمیع تقاضاها');
  expect(confirmRemoval()).toBeInTheDocument();
  reset();
  expect(screen.queryByRole('alert')).toBeNull();
  restoreReset();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(download()).toBe(before);
  expect(undoRemoval()).toBeNull();
});

it('dismisses a removal preview without creating or replacing reset history', () => {
  boot(['parts', 'procurement', 'rfq']);
  toggle('تجمیع تقاضاها');
  reset();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(undoReset()).toBeNull();

  toggle('بیمه');
  const before = download();
  reset();
  toggle('تجمیع تقاضاها');
  reset();
  restoreReset();
  expect(download()).toBe(before);
  expect(undoReset()).toBeNull();
});

it('can restore an empty draft but never chains reset undo through another import', async () => {
  boot(['insurance']);
  toggle('بیمه');
  const finish = pickPendingFile();
  reset();
  await act(finish);
  expect(preview()).toBeNull();
  restoreReset();
  expect(screen.getByRole('checkbox', { name: 'بیمه' })).not.toBeChecked();
  expect(screen.getByRole('status')).toHaveTextContent('دست‌کم یک ماژول');
  expect(getPlan()).toBeNull();
  reset();
  await applyFile(raw);
  expect(undoReset()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: undoName }));
  expect(screen.getByRole('checkbox', { name: 'بیمه' })).toBeChecked();
  expect(undoReset()).toBeNull();
  expect(getPlan()).toBeNull();
});

it('previews RFQ removal, restores the exact draft on cancel and exports only after confirmation', async () => {
  const { container } = boot(['parts', 'procurement', 'rfq']);
  toggle('بیمه');
  const before = download();
  const demands = screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' });
  const rfq = screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' });
  fireEvent.click(demands);

  const warning = within(screen.getByRole('alert'));
  expect(warning.getByText('حذف «تجمیع تقاضاها» از پیش‌نویس؟')).toBeInTheDocument();
  expect(warning.getByRole('listitem')).toHaveTextContent('استعلام محرمانهٔ قیمت');
  expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
  expect(screen.getByText('سرویس‌هایی که دیگر لازم نیستند').parentElement).toHaveTextContent(
    'تدارکات',
  );
  expect(demands).toBeChecked();
  expect(rfq).toBeChecked();
  expect(getPlan()).toBeNull();
  expect(await axe(container)).toHaveNoViolations();

  fireEvent.click(warning.getByRole('button', { name: 'انصراف' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(demands).toHaveFocus();
  expect(demands).toBeChecked();
  expect(rfq).toBeChecked();
  expect(download()).toBe(before);

  fireEvent.click(demands);
  fireEvent.click(confirmRemoval());
  expect(demands).not.toBeChecked();
  expect(rfq).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'بیمه' })).toBeChecked();
  const exported = download();
  expect(JSON.parse(exported)).toMatchObject({ modules: ['insurance', 'parts'] });
  reset();
  expect(undoRemoval()).toBeNull();
  expect(undoReset()).toBeEnabled();
  pick(file(exported));
  expect(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
  expect(screen.getByText('استعلام محرمانهٔ قیمت').closest('li')).not.toHaveTextContent('غیرفعال');
});

it('undoes a confirmed removal locally with unrelated edits and the exact export intact', async () => {
  const { container } = boot(['parts', 'inventory', 'procurement', 'rfq']);
  await expectLocalOnly(async () => {
    toggle('بیمه');
    toggle('مدیریت موجودی انبار');
    const before = download();
    expect(JSON.parse(before)).toMatchObject({
      modules: ['insurance', 'parts', 'procurement', 'rfq'],
    });
    toggle('تجمیع تقاضاها');
    expect(undoRemoval()).toBeNull();
    fireEvent.click(confirmRemoval());
    expect(JSON.parse(download())).toMatchObject({ modules: ['insurance', 'parts'] });
    expect(undoRemoval()).toBeEnabled();
    expect(await axe(container)).toHaveNoViolations();

    const finish = pickPendingFile(before);
    restoreRemoval();
    await act(finish);
    expect(preview()).toBeNull();
    expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
    expect(undoRemoval()).toBeNull();
    expect(download()).toBe(before);
    expect(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'بیمه' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'مدیریت موجودی انبار' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    expect(screen.getByText('بیمه').closest('li')).toHaveTextContent('غیرفعال');
    expect(screen.getByText('مدیریت موجودی انبار').closest('li')).not.toHaveTextContent('غیرفعال');
  });
});

it.each([
  ['سفارش مستقیم قطعات', 'inventory'],
  ['مدیریت موجودی انبار', 'parts'],
])(
  'removes draft-only returns when disabling %s and keeps the other prerequisite',
  (label, kept) => {
    boot(['parts', 'inventory', 'procurement', 'rfq']);
    toggle('حمل مرجوعی قطعات');
    toggle(label);
    expect(within(screen.getByRole('alert')).getByRole('listitem')).toHaveTextContent(
      'حمل مرجوعی قطعات',
    );
    fireEvent.click(confirmRemoval());
    expect(screen.getByRole('checkbox', { name: 'حمل مرجوعی قطعات' })).not.toBeChecked();
    expect(JSON.parse(download())).toMatchObject({ modules: [kept, 'procurement', 'rfq'] });
  },
);

it('lists only selected transitive dependents once, regardless of registry order', () => {
  render(
    <ProvincePlanner
      source={plan.source}
      options={catalogWithServices([
        { id: 'rfq', label: 'پایانی', selected: true, requires: ['procurement'] },
        {
          id: 'inventory',
          label: 'انتخاب‌نشده',
          selected: false,
          requires: ['parts'],
        },
        { id: 'procurement', label: 'میانی', selected: true, requires: ['parts'] },
        { id: 'parts', label: 'پایه', selected: true, requires: [] },
        { id: 'insurance', label: 'مستقل', selected: true, requires: [] },
      ])}
    >
      وضعیت فعلی
    </ProvincePlanner>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  toggle('پایه');
  const items = within(screen.getByRole('alert')).getAllByRole('listitem');
  expect(items.map((item) => item.textContent)).toEqual(['پایانی', 'میانی']);
  expect(screen.getByRole('checkbox', { name: 'پایانی' })).toBeChecked();
  fireEvent.click(confirmRemoval());
  expect(screen.getByRole('checkbox', { name: 'پایانی' })).not.toBeChecked();
  expect(JSON.parse(download())).toMatchObject({ modules: ['insurance'] });
  restoreRemoval();
  for (const name of ['پایه', 'میانی', 'پایانی', 'مستقل']) {
    expect(screen.getByRole('checkbox', { name })).toBeChecked();
  }
  expect(screen.getByRole('checkbox', { name: 'انتخاب‌نشده' })).not.toBeChecked();
  expect(getPlan()).toBeNull();
});

it('restores an incomplete draft without silently adding a missing prerequisite', () => {
  boot(['insurance', 'parts']);
  toggle('حمل مرجوعی قطعات');
  toggle('سفارش مستقیم قطعات');
  fireEvent.click(confirmRemoval());
  expect(JSON.parse(download())).toMatchObject({ modules: ['insurance'] });
  restoreRemoval();
  expect(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'حمل مرجوعی قطعات' })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'مدیریت موجودی انبار' })).not.toBeChecked();
  expect(screen.getByRole('status')).toHaveTextContent('مدیریت موجودی انبار');
  expect(getPlan()).toBeNull();
});

it('blocks empty and incomplete removals and drops the pending choice on edit or reset', () => {
  boot(['procurement', 'rfq']);
  toggle('تجمیع تقاضاها');
  expect(screen.getByRole('status')).toHaveTextContent('دست‌کم یک ماژول');
  expect(screen.queryByRole('button', { name: repairRemovalName })).toBeNull();
  expect(confirmRemoval()).toBeDisabled();
  fireEvent.click(confirmRemoval());
  expect(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' })).toBeChecked();
  expect(getPlan()).toBeNull();
  toggle('حمل مرجوعی قطعات');
  expect(screen.queryByRole('alert')).toBeNull();
  toggle('تجمیع تقاضاها');
  expect(screen.getByRole('status')).toHaveTextContent('پیش‌نیازها');
  expect(screen.queryByRole('button', { name: 'افزودن پیش‌نیازها' })).toBeNull();
  expectNoModuleCompletion();
  expect(confirmRemoval()).toBeDisabled();
  expect(getPlan()).toBeNull();
  reset();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'حمل مرجوعی قطعات' })).not.toBeChecked();
  expect(getPlan()).toBeNull();
});

it('links the remaining returns conflicts and lets the user cancel or undo a draft-only repair', async () => {
  const { container } = boot(['procurement', 'rfq']);
  await expectLocalOnly(async () => {
    const demands = 'تجمیع تقاضاها';
    const rfq = 'استعلام محرمانهٔ قیمت';
    const returns = 'حمل مرجوعی قطعات';
    toggle(returns);
    fireEvent.click(within(completion()).getByRole('button', { name: 'انصراف' }));
    toggle(demands);
    const warning = within(screen.getByRole('alert'));
    expect(warning.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      rfq,
      'سفارش مستقیم قطعات برای حمل مرجوعی قطعات',
      'مدیریت موجودی انبار برای حمل مرجوعی قطعات',
    ]);
    expect(warning.getByText(/دوباره علامت/)).toHaveTextContent('«تجمیع تقاضاها»');
    expect(confirmRemoval()).toBeDisabled();
    for (const name of ['سفارش مستقیم قطعات', 'مدیریت موجودی انبار']) {
      fireEvent.click(warning.getByRole('link', { name }));
      expect(screen.getByRole('checkbox', { name })).toHaveFocus();
    }
    expect(checkedModules()).toEqual([demands, rfq, returns]);
    expect(getPlan()).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(warning.getByRole('button', { name: 'انصراف' }));
    expect(screen.getByRole('checkbox', { name: demands })).toHaveFocus();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(checkedModules()).toEqual([demands, rfq, returns]);
    expect(screen.queryByRole('button', { name: undoCompletionName })).toBeNull();
    expect(getPlan()).toBeNull();

    toggle(demands);
    fireEvent.click(screen.getByRole('button', { name: repairRemovalName }));
    expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(undoRemoval()).toBeNull();
    expect(JSON.parse(download())).toMatchObject({
      modules: ['inventory', 'parts', 'procurement', 'return-shipments', 'rfq'],
    });
    fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
    expect(checkedModules()).toEqual([demands, rfq, returns]);
    expect(getPlan()).toBeNull();
  });
});

it('repairs only surviving RFQ prerequisites and requires fresh confirmation before removing returns', () => {
  boot(['parts']);
  const parts = 'سفارش مستقیم قطعات';
  const rfq = 'استعلام محرمانهٔ قیمت';
  const returns = 'حمل مرجوعی قطعات';
  toggle(returns);
  toggle(rfq);
  toggle(parts);
  const warning = within(screen.getByRole('alert'));
  expect(warning.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    returns,
    rfqPrerequisite,
  ]);
  expect(confirmRemoval()).toBeDisabled();
  expect(getPlan()).toBeNull();
  fireEvent.click(warning.getByRole('button', { name: repairRemovalName }));
  const repaired = [parts, 'تجمیع تقاضاها', rfq, returns];
  expect(checkedModules()).toEqual(repaired);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('مدیریت موجودی انبار');
  expect(getPlan()).toBeNull();

  toggle(parts);
  expect(confirmRemoval()).toBeEnabled();
  expect(screen.queryByRole('button', { name: repairRemovalName })).toBeNull();
  expect(getPlan()).toBeNull();
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'انصراف' }));
  expect(checkedModules()).toEqual(repaired);
  expect(screen.getByRole('button', { name: undoCompletionName })).toBeEnabled();
  expect(getPlan()).toBeNull();
  toggle(parts);
  fireEvent.click(confirmRemoval());
  expect(JSON.parse(download())).toMatchObject({ modules: ['procurement', 'rfq'] });
  restoreRemoval();
  expect(checkedModules()).toEqual(repaired);
  expect(screen.queryByRole('button', { name: undoCompletionName })).toBeNull();
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
  expect(screen.getByText(parts).closest('li')).not.toHaveTextContent('غیرفعال');
  for (const name of ['تجمیع تقاضاها', rfq, returns]) {
    expect(screen.getByText(name).closest('li')).toHaveTextContent('غیرفعال');
  }
});

it('discards a pending removal and resets drafts across deployments', () => {
  const { rerender } = boot(['procurement', 'rfq']);
  toggle('بیمه');
  expect(getPlan()).toBeInTheDocument();
  toggle('تجمیع تقاضاها');
  expect(confirmRemoval()).toBeEnabled();
  expect(getPlan()).toBeNull();
  jest
    .mocked(provinceProfile)
    .mockReturnValue(
      parseProvinceProfile({ provinceId: 'another', modules: ['procurement', 'rfq'] }),
    );
  rerender(<ProvinceConfiguration />);
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'بیمه' })).not.toBeChecked();
  expect(getPlan()).toBeNull();
});

async function expectLocalOnly(action: () => Promise<void>): Promise<void> {
  const previousFetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  const fetch = jest.fn();
  Object.defineProperty(globalThis, 'fetch', { value: fetch, configurable: true });
  const send = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => undefined);
  const store = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => undefined);
  try {
    await action();
    expect(fetch).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
  } finally {
    if (previousFetch) Object.defineProperty(globalThis, 'fetch', previousFetch);
    else Reflect.deleteProperty(globalThis, 'fetch');
    send.mockRestore();
    store.mockRestore();
  }
}

it('reviews the actual download locally before replacing a draft, then resets to the live modules', async () => {
  const { container } = boot(['inventory']);
  toggle('مدیریت موجودی انبار');
  toggle('سفارش مستقیم قطعات');
  toggle('تجمیع تقاضاها');
  toggle('استعلام محرمانهٔ قیمت');
  const exported = download();
  reset();
  toggle('بیمه');
  const draft = download();
  await expectLocalOnly(async () => {
    pick(file(exported));
    const review = within(screen.getByRole('region', { name: 'بررسی فایل طرح' }));
    const apply = await review.findByRole('button', { name: 'پیش‌نمایش طرح فایل' });
    expect(review.getByText('فعال‌سازی').parentElement).toHaveTextContent(
      'سفارش مستقیم قطعات، تجمیع تقاضاها، استعلام محرمانهٔ قیمت',
    );
    expect(review.getByText('غیرفعال‌سازی').parentElement).toHaveTextContent('مدیریت موجودی انبار');
    const services = review.getByText('سرویس‌های موردنیاز جدید').parentElement;
    for (const label of ['بازارگاه', 'تأمین‌کنندگان', 'تدارکات', 'مالی']) {
      expect(services).toHaveTextContent(label);
    }
    expect(review.getByText('سرویس‌هایی که دیگر لازم نیستند').parentElement).toHaveTextContent(
      'انبار',
    );
    expect(review.queryByRole('link')).toBeNull();
    expect(download()).toBe(draft);
    expect(undo()).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'بیمه' })).toBeChecked();
    expect(container.innerHTML).not.toContain('private-file-name');
    expect(await axe(container)).toHaveNoViolations();

    fireEvent.click(apply);
    expect(comparison()).toHaveFocus();
    const diff = within(comparison());
    expect(diff.getByText('حذف از پیش‌نویس').nextElementSibling).toHaveTextContent(
      /^مدیریت موجودی انبار، بیمه$/,
    );
    expect(diff.getByText('افزودن به پیش‌نویس').nextElementSibling).toHaveTextContent(
      /^سفارش مستقیم قطعات، تجمیع تقاضاها، استعلام محرمانهٔ قیمت$/,
    );
    expect(download()).toBe(draft);
    expect(undo()).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
    confirmReplacement();
    expect(preview()).toBeNull();
    expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
    expect(download()).toBe(exported);
    expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'بیمه' })).not.toBeChecked();
    expect(undo()).toBeEnabled();
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(screen.getByRole('button', { name: undoName }));
    expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
    expect(download()).toBe(draft);
    expect(screen.getByRole('checkbox', { name: 'بیمه' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).not.toBeChecked();
    expect(undo()).toBeNull();

    await applyFile(exported, 'replace');
    reset();
    expect(undo()).toBeNull();
    expect(getPlan()).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'مدیریت موجودی انبار' })).toBeChecked();
    restoreReset();
    expect(download()).toBe(exported);
    expect(undo()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    expect(screen.getByText('استعلام محرمانهٔ قیمت').closest('li')).toHaveTextContent('غیرفعال');
  });
});

it.each([
  { provinceId: 'another-province', modules: ['insurance'] },
  { provinceId, modules: ['inventory'] },
])(
  'rejects a plan after a change to the source profile ($provinceId, $modules)',
  async (profile) => {
    const { rerender } = boot(['insurance']);
    toggle('سفارش مستقیم قطعات');
    const exported = download();
    toggle('تجمیع تقاضاها');
    await applyFile(exported, 'replace');
    expect(undo()).toBeEnabled();
    pick(file(JSON.stringify({ ...plan, modules: targetModules })));
    await previewAdditions();
    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(profile));
    rerender(<ProvinceConfiguration />);
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    expect(undo()).toBeNull();
    expectNoAdditions();
    pick(file(exported));
    expect(await screen.findByRole('alert')).toHaveTextContent('نمایهٔ فعلی این استان');
    expectNoAdditions();
    expect(preview()).toBeNull();
    pick(file(incomplete));
    expect(await screen.findByRole('alert')).toHaveTextContent('نمایهٔ فعلی این استان');
    expectNoCorrection();
    expectNoAdditions();
    expect(preview()).toBeNull();
    expect(getPlan()).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' })).not.toBeChecked();
  },
);

const plan = {
  format: 'province-change-v1',
  source: createHash('sha256')
    .update(JSON.stringify([provinceId, ['insurance']]))
    .digest('hex'),
  modules: ['parts'],
};
const raw = JSON.stringify(plan);
const incomplete = JSON.stringify({ ...plan, modules: ['rfq'] });
const limit = 4096;

describe('installed companion requirements', () => {
  const modules = ['parts', 'procurement', 'rfq', 'inventory'];
  const source = createHash('sha256')
    .update(JSON.stringify([provinceId, [...modules].sort()]))
    .digest('hex');
  const warning = 'پیش‌نیازهای سرویس‌های همراه کامل نیست.';
  const impact = { name: 'اثر طرح بر عملیات استان' };
  const databases = { name: 'بررسی پایگاه‌های داده پیش از فعال‌سازی' };
  const changes = [
    ['parts', 'سفارش مستقیم قطعات'],
    ['rfq', 'استعلام محرمانهٔ قیمت'],
    ['inventory', 'مدیریت موجودی انبار'],
  ];

  beforeEach(() => {
    jest.mocked(provinceProfile).mockReturnValue(
      loadProvinceProfile({
        RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId, modules }),
        RASTA_INSTALLED_OPERATIONS_FOR: provinceId,
      }),
    );
    render(<ProvinceConfiguration />);
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  });

  function without(id: string): File {
    return file(
      JSON.stringify({
        ...plan,
        source,
        modules: [...modules.filter((m) => m !== id), 'insurance'].sort(),
      }),
    );
  }

  function expectBlockedUntilRestored(label: string): void {
    expect(screen.getByText(warning)).toBeInTheDocument();
    expect(
      screen.getByText('برای بررسی و دریافت طرح، ' + label + ' را به انتخاب‌ها بازگردانید.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('group', impact)).toBeNull();
    expect(screen.queryByRole('region', databases)).toBeNull();
    expect(getPlan()).toBeNull();
    toggle(label);
    expect(screen.queryByText(warning)).toBeNull();
    expect(screen.getByRole('group', impact)).toBeInTheDocument();
    expect(screen.getByRole('region', databases)).toBeInTheDocument();
    expect(JSON.parse(download())).toEqual({
      ...plan,
      source,
      modules: [...modules, 'insurance'].sort(),
    });
  }

  it.each(changes)('withdraws review and export after deselecting %s', (_, label) => {
    toggle('بیمه');
    const compatible = download();
    toggle(label);
    expectBlockedUntilRestored(label);
    expect(download()).toBe(compatible);
  });

  it.each(changes)(
    'checks a file missing %s both before and after applying it',
    async (id, label) => {
      pick(without(id));
      expect(await fileReview().findByText(warning)).toBeInTheDocument();
      fireEvent.click(fileReview().getByRole('button', { name: 'پیش‌نمایش طرح فایل' }));
      expectBlockedUntilRestored(label);
    },
  );

  it('reviews the combined selection when local modules supply the missing requirements', async () => {
    pick(without('rfq'));
    expect(await fileReview().findByText(warning)).toBeInTheDocument();
    const combined = await previewAdditions();
    expect(within(combined).queryByText(warning)).toBeNull();
    confirmAdditions();
    expect(screen.getByRole('group', impact)).toBeInTheDocument();
    expect(JSON.parse(download())).toEqual({
      ...plan,
      source,
      modules: [...modules, 'insurance'].sort(),
    });
  });
});

// Hold only the first read, then let the browser finish it after a newer action.
function holdFileRead(start: () => void): () => Promise<void> {
  let resume!: () => Promise<void>;
  jest.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(function (
    this: FileReader,
    part: Blob,
  ) {
    resume = () =>
      new Promise<void>((done) => {
        this.addEventListener('loadend', () => done(), { once: true });
        this.readAsArrayBuffer(part);
      });
  });
  start();
  return resume;
}

function pickPendingFile(contents = raw): () => Promise<void> {
  return holdFileRead(() => pick(file(contents)));
}

describe('local database preparation for the staged province change', () => {
  const active: ProvinceModule[] = ['inventory', 'parts'];
  const env = { RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId, modules: active }) };
  const label = 'انتخاب طرح و پیش‌نمایش تغییر';
  const clear = 'پاک کردن بررسی پیش‌نمایش تغییر';
  const region = (): HTMLElement =>
    screen.getByRole('region', { name: 'بررسی پایگاه‌های داده پیش از فعال‌سازی' });
  const hold = /توقف این سرویس‌ها تا تأیید پشتیبان جاری ممنوع است/;
  const prepare = /بدون بازنویسی داده‌های موجود آماده کنید/;
  const retained = /پایگاه‌های این سرویس‌ها را در جای خود حفظ کنید/;
  const incompatible = /پیش‌نمایش با تغییرات این طرح سازگار نیست/;

  function choose(...files: File[]): void {
    fireEvent.change(screen.getByLabelText(label), { target: { files } });
  }

  function selectMixedModules(): void {
    toggle('تجمیع تقاضاها');
    toggle('استعلام محرمانهٔ قیمت');
    toggle('مدیریت موجودی انبار');
  }

  function mixedDraft(): ReturnType<typeof boot> & { proposal: string; output: string } {
    const view = boot(active);
    selectMixedModules();
    const proposal = download();
    const output = runPlannerCli([changePlan], Buffer.from(proposal), env);
    return { ...view, proposal, output };
  }

  it('checks a real mixed replacement, protects shared services and holds retirement locally', async () => {
    const { container, proposal, output } = mixedDraft();
    expect(JSON.parse(proposal).modules).toEqual(['parts', 'procurement', 'rfq']);
    await expectLocalOnly(async () => {
      const panel = region();
      expect(panel).toHaveAttribute('dir', 'rtl');
      expect(panel).toHaveTextContent('پیش‌نمایش شناسهٔ استان ندارد');
      expect(panel).not.toHaveTextContent(prepare);
      choose(file(output), file(proposal));
      const review = within(panel);
      expect((await review.findByText(hold)).nextElementSibling).toHaveTextContent(/^انبار$/);
      expect(review.getByText(prepare).nextElementSibling).toHaveTextContent(/^تدارکات$/);
      const shared = review.getByText(retained).nextElementSibling;
      for (const service of ['تأمین‌کنندگان', 'مالی', 'بازارگاه']) {
        expect(shared).toHaveTextContent(service);
      }
      expect(shared).not.toHaveTextContent(/انبار|تدارکات/);
      expect(panel).toHaveTextContent('پشتیبان مستقل مقصد');
      expect(panel).toHaveTextContent('طرح بازگشت را نگه دارید');
      expect(panel).toHaveTextContent('مجوز فعال‌سازی، توقف سرویس یا حذف داده نیست');
      expect(review.queryByRole('link')).toBeNull();
      expect(review.getByRole('button')).toHaveAccessibleName(clear);
      for (const value of [
        provinceId,
        'private-file-name',
        'rasta_',
        'DATABASE_URL_',
        'POSTGRES_PASSWORD_',
      ]) {
        expect(panel.innerHTML).not.toContain(value);
      }
      expect(download()).toBe(proposal);
      expect(await axe(container)).toHaveNoViolations();
    });
  });

  it('shows only retained databases when the target changes a setting without adding services', async () => {
    boot(active);
    toggle('بیمه');
    const proposal = download();
    const output = runPlannerCli([changePlan], Buffer.from(proposal), env);
    expect(output).toContain('ASSET_SERVICE_URL');
    choose(file(proposal), file(output));
    const review = within(region());
    expect((await review.findByText(retained)).nextElementSibling).toHaveTextContent('دارایی‌ها');
    expect(review.queryByText(prepare)).toBeNull();
    expect(review.queryByText(hold)).toBeNull();
    expect(region()).not.toHaveTextContent(/ASSET_SERVICE_URL|کنارگذاشته‌شده/);
    expect(download()).toBe(proposal);
  });

  it('withholds database guidance when a companion installation adds services outside the CLI profile', async () => {
    const installed = {
      RASTA_PROVINCE_PROFILE: JSON.stringify({
        provinceId,
        modules: [...active, 'procurement', 'rfq'],
      }),
      RASTA_INSTALLED_OPERATIONS_FOR: provinceId,
    };
    jest.mocked(provinceProfile).mockReturnValue(loadProvinceProfile(installed));
    render(<ProvinceConfiguration />);
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    toggle('بیمه');
    const proposal = download();
    const output = runPlannerCli([changePlan], Buffer.from(proposal), installed);
    choose(file(proposal), file(output));
    expect(await within(region()).findByText(/پوشش پیش‌نمایش یکسان نیست/)).toBeInTheDocument();
    expect(region()).not.toHaveTextContent(retained);
    expect(download()).toBe(proposal);
  });

  it('treats a CLI backup report as advisory and never unlocks activation or a reverse download', async () => {
    const { proposal } = mixedDraft();
    const current: { services: string[] } = JSON.parse(
      runPlannerCli([bundlePlan], Buffer.alloc(0), env),
    );
    const root = mkdtempSync(join(webRoot, '.synthetic-planner-'));
    try {
      const verified = runPlannerCli([changePlan], Buffer.from(proposal), {
        ...env,
        ...syntheticBackup(root, current.services, env),
      });
      choose(file(proposal), file(verified));
      const review = within(region());
      const retirement = await review.findByText(
        /پس از تأیید مستقل پشتیبان، انتقال و آزمون عملکرد مقصد/,
      );
      expect(retirement.nextElementSibling).toHaveTextContent(/^انبار$/);
      expect(region()).toHaveTextContent('این صفحه پشتیبان را بررسی نکرده است');
      expect(review.queryByText(hold)).toBeNull();
      expect(review.getByRole('button')).toHaveAccessibleName(clear);
      expect(screen.queryByRole('link', { name: 'دریافت فایل طرح بازگشت' })).toBeNull();
      expect(download()).toBe(proposal);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes earlier guidance if a replacement preview starts from a different active selection', async () => {
    const { proposal, output } = mixedDraft();
    choose(file(proposal), file(output));
    expect(await within(region()).findByText(hold)).toBeInTheDocument();
    const modules = ['insurance', ...active];
    const source = createHash('sha256')
      .update(JSON.stringify([provinceId, modules]))
      .digest('hex');
    const priorPlan = JSON.stringify({ ...JSON.parse(proposal), source });
    const priorOutput = runPlannerCli([changePlan], Buffer.from(priorPlan), {
      RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId, modules }),
    });
    expect(JSON.parse(priorOutput).target).toEqual(JSON.parse(output).target);
    choose(file(proposal), file(priorOutput));
    expect(region()).not.toHaveTextContent(hold);
    expect(await within(region()).findByText(incompatible)).toBeInTheDocument();
    expect(region()).not.toHaveTextContent(retained);
    expect(download()).toBe(proposal);
  });

  it('rejects another province’s pair even with identical changes, and a different target with identical services', async () => {
    const { proposal, output } = mixedDraft();
    const foreign = 'synthetic-other-province';
    const source = createHash('sha256')
      .update(JSON.stringify([foreign, active]))
      .digest('hex');
    const otherPlan = JSON.stringify({ ...JSON.parse(proposal), source });
    const otherOutput = runPlannerCli([changePlan], Buffer.from(otherPlan), {
      RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: foreign, modules: active }),
    });
    // The preview has no source field. Its companion proposal must match even when the bytes coincide.
    expect(otherOutput).toBe(output);
    choose(file(otherPlan), file(otherOutput));
    expect(await within(region()).findByText(/طرح انتخابی با استان/)).toBeInTheDocument();
    expect(region()).not.toHaveTextContent(prepare);
    expect(region().innerHTML).not.toContain(source);
    toggle('بیمه');
    const insured = download();
    choose(file(insured), file(output));
    expect(await within(region()).findByText(incompatible)).toBeInTheDocument();
    expect(region()).not.toHaveTextContent(hold);
    const matching = runPlannerCli([changePlan], Buffer.from(insured), env);
    choose(file(insured), file(matching));
    expect(await within(region()).findByText(hold)).toBeInTheDocument();
    expect(region().innerHTML).not.toContain('ASSET_SERVICE_URL');
  });

  it('rejects edited actions, backup claims, settings, rollback rules, duplicate fields and unrelated data', async () => {
    const { proposal, output } = mixedDraft();
    const altered = [
      output.replace('prepare-without-overwrite', 'protect-in-place'),
      output.replace('unchecked', 'verified'),
      output.replace('rasta_inventory', 'rasta_economic'),
      output.replace('DATABASE_URL_', 'private-setting-'),
      output.replace('save-reverse-proposal', 'private-action'),
      output.replace('{', '{"kind":"private-field",'),
      output.replace('{', '{"private-field":"private-value",'),
    ];
    for (const candidate of altered) {
      expect(candidate).not.toBe(output);
      choose(file(proposal), file(candidate));
      expect(await within(region()).findByText(incompatible)).toBeInTheDocument();
      expect(region()).not.toHaveTextContent(retained);
      expect(region().innerHTML).not.toContain('private-');
    }
    expect(download()).toBe(proposal);
  });

  describe('retrying a local change preview', () => {
    const retryName = 'تلاش دوباره برای خواندن طرح و پیش‌نمایش تغییر';
    const retryButton = (): HTMLElement | null =>
      within(region()).queryByRole('button', { name: retryName });

    function failNextRead(selected: File): void {
      jest.spyOn(selected, 'slice').mockImplementationOnce(() => {
        throw new Error('private-error');
      });
    }

    async function failRead(first: File, second: File): Promise<HTMLElement> {
      failNextRead(second);
      choose(first, second);
      const panel = region();
      expect(await within(panel).findByRole('alert')).toHaveTextContent('خواندن فایل‌ها ممکن نشد');
      expect(second.slice).toHaveBeenCalledTimes(1);
      expect(panel).not.toHaveTextContent(retained);
      expect(panel).not.toHaveTextContent(prepare);
      expect(panel).not.toHaveTextContent(hold);
      expect(panel.innerHTML).not.toContain('private-');
      return within(panel).getByRole('button', { name: retryName });
    }

    it('re-reads both files only on request and restores guidance only after local validation', async () => {
      const { container, proposal, output } = mixedDraft();
      await expectLocalOnly(async () => {
        choose(file(proposal), file(output));
        expect(await within(region()).findByText(hold)).toBeInTheDocument();
        const preview = file(output);
        const plan = file(proposal);
        const readPreview = jest.spyOn(preview, 'slice');
        const retry = await failRead(preview, plan);
        expect(readPreview).toHaveBeenCalledTimes(1);
        expect(await axe(container)).toHaveNoViolations();

        const finish = holdFileRead(() => fireEvent.click(retry));
        expect(readPreview).toHaveBeenCalledTimes(2);
        expect(plan.slice).toHaveBeenCalledTimes(2);
        expect(screen.getByLabelText(label)).toHaveFocus();
        expect(retryButton()).toBeNull();
        expect(region()).toHaveTextContent('در حال بررسی طرح و پیش‌نمایش تغییر');
        expect(region()).not.toHaveTextContent(retained);
        await act(finish);
        expect(await within(region()).findByText(hold)).toBeInTheDocument();
        expect(region()).toHaveTextContent(prepare);
        expect(retryButton()).toBeNull();
        expect(download()).toBe(proposal);
      });
    });

    it('rejects a stale proposal and an incompatible preview after retry against the current draft', async () => {
      const { proposal, output } = mixedDraft();
      toggle('بیمه');
      const insured = download();
      fireEvent.click(await failRead(file(output), file(proposal)));
      expect(await within(region()).findByText(/طرح انتخابی با استان/)).toBeInTheDocument();
      expect(retryButton()).toBeNull();
      fireEvent.click(await failRead(file(insured), file(output)));
      expect(await within(region()).findByText(incompatible)).toBeInTheDocument();
      expect(retryButton()).toBeNull();
      expect(region()).not.toHaveTextContent(retained);
      expect(download()).toBe(insured);
    });

    it('requires a new selection when the readable companion already fails a hard check', async () => {
      const { proposal } = mixedDraft();
      const plan = file(proposal);
      failNextRead(plan);
      choose(plan, file('private-invalid'));
      expect(
        await within(region()).findByText(/ساختار فایل طرح یا پیش‌نمایش معتبر نیست/),
      ).toBeInTheDocument();
      expect(retryButton()).toBeNull();
      failNextRead(plan);
      choose(file(proposal.padEnd(limit + 1)), plan);
      expect(await within(region()).findByText(/هر دو فایل باید غیرخالی/)).toBeInTheDocument();
      expect(retryButton()).toBeNull();
    });

    it('discards the failed pair across provinces with identical module changes', async () => {
      const { rerender, proposal, output } = mixedDraft();
      const retry = await failRead(file(proposal), file(output));
      const other = { provinceId: 'synthetic-other-province', modules: active };
      jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(other));
      rerender(<ProvinceConfiguration />);
      expect(retry).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
      selectMixedModules();
      expect(download()).not.toBe(proposal);
      expect(retryButton()).toBeNull();
      choose(file(proposal), file(output));
      expect(await within(region()).findByText(/طرح انتخابی با استان/)).toBeInTheDocument();
      expect(region()).not.toHaveTextContent(retained);
    });

    it('keeps only the newer pair when a successful retry finishes after replacement', async () => {
      const { proposal, output } = mixedDraft();
      const retry = await failRead(file(proposal), file(output));
      const finish = holdFileRead(() => fireEvent.click(retry));
      const replacement = await failRead(
        file(proposal),
        file(output.replace('unchecked', 'verified')),
      );
      await act(finish);
      expect(retryButton()).toBe(replacement);
      expect(region()).not.toHaveTextContent(retained);
      fireEvent.click(replacement);
      expect(await within(region()).findByText(incompatible)).toBeInTheDocument();
      expect(retryButton()).toBeNull();
    });

    it.each(['clear', 'edit and undo'])('ignores a delayed retry after %s', async (action) => {
      const { proposal, output } = mixedDraft();
      const retry = await failRead(file(proposal), file(output));
      const finish = holdFileRead(() => fireEvent.click(retry));
      if (action === 'clear') {
        fireEvent.click(within(region()).getByRole('button', { name: clear }));
        expect(screen.getByLabelText(label)).toHaveFocus();
      } else {
        toggle('بیمه');
        toggle('بیمه');
      }
      await act(finish);
      expect(download()).toBe(proposal);
      expect(retryButton()).toBeNull();
      expect(within(region()).queryByRole('button', { name: clear })).toBeNull();
      expect(region()).not.toHaveTextContent(retained);
    });
  });

  it('drops accepted and delayed evidence on a draft edit, even after undoing the edit', async () => {
    const { proposal, output } = mixedDraft();
    choose(file(proposal), file(output));
    expect(await within(region()).findByText(hold)).toBeInTheDocument();
    toggle('پاداش‌ها');
    expect(region()).not.toHaveTextContent(hold);
    toggle('پاداش‌ها');
    expect(download()).toBe(proposal);
    expect(region()).not.toHaveTextContent(retained);
    const resume = holdFileRead(() => choose(file(proposal), file(output)));
    toggle('بیمه');
    toggle('بیمه');
    await act(resume);
    expect(region()).not.toHaveTextContent(retained);
    expect(screen.queryByRole('button', { name: clear })).toBeNull();
    reset();
    expect(screen.queryByLabelText(label)).toBeNull();
  });

  it('bounds both files and ignores reads superseded by a new selection or clear', async () => {
    const { proposal, output } = mixedDraft();
    const resume = holdFileRead(() => choose(file(proposal), file(output)));
    choose(file(proposal));
    expect(
      await within(region()).findByText(/فایل طرح و فایل پیش‌نمایش تغییر را با هم/),
    ).toBeInTheDocument();
    await act(resume);
    expect(region()).not.toHaveTextContent(retained);
    choose(file(proposal), file(output.padEnd(limit + 1)));
    expect(await within(region()).findByText(/هر دو فایل باید غیرخالی/)).toBeInTheDocument();
    choose(file('private-invalid'), file(output));
    expect(
      await within(region()).findByText(/ساختار فایل طرح یا پیش‌نمایش معتبر نیست/),
    ).toBeInTheDocument();
    expect(region()).not.toHaveTextContent('private-invalid');
    const finish = holdFileRead(() => choose(file(output), file(proposal)));
    fireEvent.click(screen.getByRole('button', { name: clear }));
    await act(finish);
    expect(screen.getByLabelText(label)).toHaveFocus();
    expect(region()).not.toHaveTextContent(retained);
    expect(screen.queryByRole('button', { name: clear })).toBeNull();
  });
});

const targetModules: ProvinceModule[] = ['parts', 'procurement', 'rfq'];
const evidence = {
  format: 'province-change-evidence-v1',
  targetDigest: createHash('sha256')
    .update(JSON.stringify([provinceId, targetModules]))
    .digest('hex'),
  modules: targetModules,
};
const exportedEvidence = JSON.stringify(evidence) + '\n';
const targetLabel = 'انتخاب نمایهٔ مقصد طرح';
const previewAll = 'پیش‌نمایش افزودن همهٔ موارد جاافتاده';
const matchTitle = 'نمایهٔ فعال وب با مقصد طرح یکسان است.';
const fileReview = () => within(screen.getByRole('region', { name: 'بررسی فایل طرح' }));
const draftEvidenceTitle = 'مقایسهٔ پیش‌نویس با مقصد طرح';
const draftEvidence = (): HTMLElement =>
  fileReview().getByRole('region', { name: draftEvidenceTitle });
const draftMatch = 'فهرست ماژول‌های پیش‌نویس با مقصد طرح یکسان است.';
const missingFromDraft = 'ماژول‌های مقصد که در پیش‌نویس نیستند';
const outsideTarget = 'ماژول‌های پیش‌نویس خارج از طرح';
const backToEvidence = 'بازگشت به مقایسهٔ پیش‌نویس با مقصد طرح';

function visitDifference(name: string, region = draftEvidence()): HTMLElement {
  const control = screen.getByRole('checkbox', { name });
  const link = within(region).getByRole('link', { name });
  expect(link).toHaveAttribute('href', '#' + control.id);
  fireEvent.click(link);
  expect(control).toHaveFocus();
  return control;
}

function returnToEvidence(): void {
  const back = screen.getByRole('link', { name: backToEvidence });
  expect(back).toHaveAttribute('href', '#' + draftEvidence().id);
  fireEvent.click(back);
  expect(draftEvidence()).toHaveFocus();
}

const inactiveInFile = 'ماژول‌های فایل که فعال نیستند';
const activeOutsideFile = 'ماژول‌های فعال که در فایل نیستند';
const staleDraftTitle = 'مقایسهٔ پیش‌نویس با فایل ناسازگار';
const staleDraft = (): HTMLElement => screen.getByRole('region', { name: staleDraftTitle });
const backToStaleDraft = 'بازگشت به مقایسهٔ پیش‌نویس با فایل ناسازگار';
const missingFromStaleDraft = 'ماژول‌های فایل که در پیش‌نویس نیستند';
const outsideStaleFile = 'ماژول‌های پیش‌نویس خارج از فایل و پیش‌نیازهای آن';
const staleDraftMatch = 'پیش‌نویس با ماژول‌های فایل و پیش‌نیازهای فعلی آن‌ها یکسان است.';
const rfqPrerequisite = 'تجمیع تقاضاها برای استعلام محرمانهٔ قیمت';
const previewStaleRfq = 'پیش‌نمایش افزودن «استعلام محرمانهٔ قیمت» به پیش‌نویس';
const undoSingleAddition = 'لغو افزودن ماژول';

function returnToStaleDraft(): void {
  const back = screen.getByRole('link', { name: backToStaleDraft });
  expect(back).toHaveAttribute('href', '#' + staleDraft().id);
  fireEvent.click(back);
  expect(staleDraft()).toHaveFocus();
  expect(screen.queryByRole('link', { name: backToStaleDraft })).toBeNull();
}

function expectNoStaleNavigation(): void {
  expect(screen.queryByRole('region', { name: staleDraftTitle })).toBeNull();
  expect(screen.queryByRole('link', { name: backToStaleDraft })).toBeNull();
}

function expectReadOnlyFile(): void {
  expect(fileReview().queryByRole('status')).toBeNull();
  expect(fileReview().queryByRole('link')).toBeNull();
  expect(fileReview().getAllByRole('button')).toHaveLength(1);
  expect(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' })).toBeEnabled();
}

it('compares a stale file with active modules while preserving a different draft and its undo', async () => {
  const { container } = boot(['parts', 'inventory']);
  toggle('سفارش مستقیم قطعات');
  toggle('تجمیع تقاضاها');
  const draft = download();
  reset();
  await applyFile(draft);
  const before = window.location.href;
  await expectLocalOnly(async () => {
    pick(file(JSON.stringify({ ...plan, modules: targetModules })));
    const alert = await fileReview().findByRole('alert');
    expect(alert).toHaveTextContent('نمایهٔ فعلی این استان');
    expect(alert).toHaveTextContent('قابل اعمال نیست');
    const warning = within(alert);
    expect(warning.getByText(inactiveInFile).nextElementSibling?.textContent).toBe(
      'تجمیع تقاضاها، استعلام محرمانهٔ قیمت',
    );
    expect(warning.getByText(activeOutsideFile).nextElementSibling?.textContent).toBe(
      'مدیریت موجودی انبار',
    );
    expect(
      within(staleDraft()).getByText(missingFromStaleDraft).nextElementSibling?.textContent,
    ).toBe('سفارش مستقیم قطعات، استعلام محرمانهٔ قیمت');
    expectReadOnlyFile();
    expect(within(staleDraft()).getAllByRole('link')).toHaveLength(3);
    expect(visitDifference('سفارش مستقیم قطعات', staleDraft())).not.toBeChecked();
    expect(container.innerHTML).not.toContain(plan.source);
    expect(container.innerHTML).not.toContain('private-file-name');
    expect(checkedModules()).toEqual(['تجمیع تقاضاها', 'مدیریت موجودی انبار']);
    expect(download()).toBe(draft);
    expect(await axe(container)).toHaveNoViolations();
    returnToStaleDraft();
    expect(window.location.href).toBe(before);
    fireEvent.click(screen.getByRole('button', { name: undoName }));
    expect(checkedModules()).toEqual(['سفارش مستقیم قطعات', 'مدیریت موجودی انبار']);
    expect(
      within(staleDraft()).getByText(missingFromStaleDraft).nextElementSibling?.textContent,
    ).toBe('تجمیع تقاضاها، استعلام محرمانهٔ قیمت');
    expect(within(staleDraft()).queryByRole('link', { name: 'سفارش مستقیم قطعات' })).toBeNull();
    expectReadOnlyFile();
    expect(getPlan()).toBeNull();
  });
});

it('keeps a stale file read-only even when its modules match the active selection', async () => {
  boot(['parts']);
  pick(file(raw));
  const warning = await fileReview().findByRole('alert');
  expect(warning).toHaveTextContent('نمایهٔ فعلی این استان');
  expect(warning).toHaveTextContent('ماژول‌های این طرح با وضعیت فعلی یکسان است');
  expect(within(warning).queryByRole('term')).toBeNull();
  expect(staleDraft()).toHaveTextContent(staleDraftMatch);
  expect(within(staleDraft()).queryByRole('link')).toBeNull();
  expectReadOnlyFile();
  expect(getPlan()).toBeNull();
});

it('allows manual RFQ selection with its active prerequisite without applying a stale file', async () => {
  boot(['procurement']);
  pick(file(incomplete));
  const warning = within(await fileReview().findByRole('alert'));
  expect(warning.getByText(inactiveInFile).nextElementSibling?.textContent).toBe(
    'استعلام محرمانهٔ قیمت',
  );
  expect(warning.getByText(activeOutsideFile).nextElementSibling?.textContent).toBe(
    'تجمیع تقاضاها',
  );
  expect(warning.getByRole('listitem')).toHaveTextContent(
    'تجمیع تقاضاها برای استعلام محرمانهٔ قیمت',
  );
  expectReadOnlyFile();
  expect(getPlan()).toBeNull();
  expect(staleDraft()).not.toHaveTextContent('تجمیع تقاضاها');
  const rfq = visitDifference('استعلام محرمانهٔ قیمت', staleDraft());
  expect(rfq).not.toBeChecked();
  expect(getPlan()).toBeNull();
  fireEvent.click(rfq);
  returnToStaleDraft();
  expect(staleDraft()).toHaveTextContent(staleDraftMatch);
  expect(within(staleDraft()).queryByRole('link')).toBeNull();
  expect(JSON.parse(download())).toEqual({
    ...plan,
    source: createHash('sha256')
      .update(JSON.stringify([provinceId, ['procurement']]))
      .digest('hex'),
    modules: ['procurement', 'rfq'],
  });
  expectReadOnlyFile();
});

it('previews only the chosen stale difference, cancels and exports against the current profile', async () => {
  const { container } = boot(['inventory']);
  await expectLocalOnly(async () => {
    pick(file(JSON.stringify({ ...plan, modules: ['insurance', 'parts', 'rfq'] })));
    const live = within(await screen.findByRole('region', { name: staleDraftTitle }));
    expect(live.getAllByRole('button')).toHaveLength(3);
    fireEvent.click(live.getByRole('button', { name: 'افزودن «سفارش مستقیم قطعات» به پیش‌نویس' }));
    const before = download();
    const source = createHash('sha256')
      .update(JSON.stringify([provinceId, ['inventory']]))
      .digest('hex');
    expect(JSON.parse(before)).toEqual({ ...plan, source, modules: ['inventory', 'parts'] });
    expect(live.getAllByRole('button')).toHaveLength(2);
    expectReadOnlyFile();

    fireEvent.click(live.getByRole('button', { name: previewStaleRfq }));
    const impact = screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' });
    expect(impact).toHaveFocus();
    expect(within(impact).getByRole('listitem')).toHaveTextContent(rfqPrerequisite);
    expect(live.queryByRole('button')).toBeNull();
    expect(checkedModules()).toEqual(['سفارش مستقیم قطعات', 'مدیریت موجودی انبار']);
    expect(getPlan()).toBeNull();
    expectReadOnlyFile();
    fireEvent.click(within(impact).getByRole('button', { name: 'انصراف' }));
    expect(staleDraft()).toHaveFocus();
    expect(download()).toBe(before);
    expect(screen.getByRole('button', { name: undoSingleAddition })).toBeEnabled();

    fireEvent.click(live.getByRole('button', { name: previewStaleRfq }));
    fireEvent.click(within(impact).getByRole('button', { name: confirmAddition }));
    expect(JSON.parse(download())).toEqual({
      ...plan,
      source,
      modules: ['inventory', 'parts', 'procurement', 'rfq'],
    });
    expect(live.getByRole('button')).toHaveAccessibleName('افزودن «بیمه» به پیش‌نویس');
    expect(live.queryByRole('listitem')).toBeNull();
    expectReadOnlyFile();
    expectNoCorrection();
    expect(container.innerHTML).not.toContain(plan.source);
    expect(container.innerHTML).not.toContain('private-file-name');
    fireEvent.click(within(impact).getByRole('button', { name: undoAddition }));
    expect(download()).toBe(before);
    expect(live.getByRole('button', { name: previewStaleRfq })).toBeEnabled();
    expect(screen.queryByRole('button', { name: undoSingleAddition })).toBeNull();
  });
});

it('adds an RFQ directly when the draft already satisfies it and undoes only that choice', async () => {
  boot(['procurement']);
  pick(file(incomplete));
  const live = within(await screen.findByRole('region', { name: staleDraftTitle }));
  const addRfq = 'افزودن «استعلام محرمانهٔ قیمت» به پیش‌نویس';
  fireEvent.click(live.getByRole('button', { name: addRfq }));
  expect(checkedModules()).toEqual(['تجمیع تقاضاها', 'استعلام محرمانهٔ قیمت']);
  expect(staleDraft()).toHaveTextContent(staleDraftMatch);
  expect(live.queryByRole('button')).toBeNull();
  expectReadOnlyFile();
  fireEvent.click(screen.getByRole('button', { name: undoSingleAddition }));
  expect(checkedModules()).toEqual(['تجمیع تقاضاها']);
  expect(getPlan()).toBeNull();
  expect(live.getByRole('button', { name: addRfq })).toBeEnabled();
});

describe('staging changes from a verified comparison', () => {
  const originLabel = 'انتخاب نمایهٔ مبدأ طرح';
  const previewRemoval = /^پیش‌نمایش حذف «/;
  const previewExtraRemovals = 'پیش‌نمایش حذف یکجای ماژول‌های اضافی';
  const previewCombined = 'پیش‌نمایش افزودن و حذف هم‌زمان';
  const confirmCombined = 'تأیید افزودن و حذف در پیش‌نویس';
  const undoCombined = 'لغو افزودن و حذف هم‌زمان';
  const partsAndRfq = JSON.stringify({ ...plan, modules: ['parts', 'rfq'] });
  const removeDemands = 'پیش‌نمایش حذف «تجمیع تقاضاها» از پیش‌نویس';
  const removeParts = 'پیش‌نمایش حذف «سفارش مستقیم قطعات» از پیش‌نویس';
  const confirmAll = 'افزودن همهٔ موارد جاافتاده به پیش‌نویس';
  const undoAll = 'لغو افزودن یکجای ماژول‌ها';
  const original = JSON.stringify({ provinceId, modules: ['insurance'] });
  const transitive = JSON.stringify({
    ...plan,
    source: evidence.targetDigest,
    modules: ['inventory', 'rfq'],
  });

  beforeEach(() => {
    // Exercise the browser digest path against independent server-generated fingerprints.
    jest.spyOn(globalThis, 'crypto', 'get').mockReturnValue(webcrypto as unknown as Crypto);
  });

  function chooseOrigin(contents: string): void {
    fireEvent.change(screen.getByLabelText(originLabel), { target: { files: [file(contents)] } });
  }

  function chooseTarget(id = provinceId, modules = [...targetModules].reverse()): void {
    const profile = file(JSON.stringify({ provinceId: id, modules }));
    fireEvent.change(screen.getByLabelText(targetLabel), { target: { files: [profile] } });
  }

  const reverseLabel = 'دریافت فایل طرح بازگشت';
  const reverseLink = (): HTMLElement | null => screen.queryByRole('link', { name: reverseLabel });
  const originalModules: ProvinceModule[] = ['parts', 'inventory'];

  function draftTarget(): void {
    toggle('مدیریت موجودی انبار');
    toggle('تجمیع تقاضاها');
    toggle('استعلام محرمانهٔ قیمت');
  }

  async function reviewReverse(): Promise<HTMLElement> {
    draftTarget();
    pick(file(exportedEvidence));
    (await screen.findByLabelText(targetLabel)).focus();
    expect(reverseLink()).toBeNull();
    chooseTarget();
    return within(draftEvidence()).findByRole('link', { name: reverseLabel });
  }

  describe('companion profile retry', () => {
    const retryName = 'تلاش دوباره برای خواندن فایل نمایه';
    const target = JSON.stringify({ provinceId, modules: targetModules });

    async function failRead(label: string, selected: File): Promise<HTMLElement> {
      const input = await screen.findByLabelText(label);
      const slice = jest.spyOn(selected, 'slice').mockImplementationOnce(() => {
        throw new Error('private-error');
      });
      fireEvent.change(input, { target: { files: [selected] } });
      const review = within(label === originLabel ? staleDraft() : draftEvidence());
      expect(await review.findByText(/خواندن فایل نمایه ممکن نشد/)).toHaveAttribute(
        'role',
        'alert',
      );
      expect(slice).toHaveBeenCalledTimes(1);
      expect(document.body.innerHTML).not.toContain(selected.name);
      expect(document.body.innerHTML).not.toContain('private-error');
      expect(reverseLink()).toBeNull();
      return review.getByRole('button', { name: retryName });
    }

    function startReverse(): void {
      boot(originalModules);
      draftTarget();
      pick(file(exportedEvidence));
    }

    it('re-reads the same destination only on request and verifies it locally before export', async () => {
      startReverse();
      await expectLocalOnly(async () => {
        const selected = file(target);
        const retry = await failRead(targetLabel, selected);
        const input = screen.getByLabelText(targetLabel);
        const finish = holdFileRead(() => fireEvent.click(retry));
        expect(selected.slice).toHaveBeenCalledTimes(2);
        expect(input).toHaveFocus();
        expect(retry).not.toBeInTheDocument();
        expect(reverseLink()).toBeNull();
        await act(finish);
        expect(
          await within(draftEvidence()).findByRole('link', { name: reverseLabel }),
        ).toBeVisible();
        expect(document.body.innerHTML).not.toContain(provinceId);
      });
    });

    it('rechecks the source before offering previews and leaves the draft unchanged', async () => {
      boot(['inventory']);
      pick(file(JSON.stringify({ ...plan, modules: ['parts'] })));
      const retry = await failRead(originLabel, file(original));
      expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
      fireEvent.click(retry);
      expect(await screen.findByRole('button', { name: previewAll })).toHaveFocus();
      expect(checkedModules()).toEqual(['مدیریت موجودی انبار']);
      expect(getPlan()).toBeNull();
    });

    it.each([
      ['malformed JSON', '{'],
      ['another province', JSON.stringify({ provinceId: 'private-other', modules: targetModules })],
    ])('blocks %s after the destination becomes readable', async (_, contents) => {
      startReverse();
      fireEvent.click(await failRead(targetLabel, file(contents)));
      expect(await within(draftEvidence()).findByRole('alert')).toHaveTextContent(
        'نمایهٔ مقصد معتبر نیست',
      );
      expect(screen.queryByRole('button', { name: retryName })).toBeNull();
      expect(reverseLink()).toBeNull();
      expect(document.body.innerHTML).not.toContain('private-other');
    });

    it.each(['profile', 'evidence'])(
      'ignores a valid late retry after replacing the %s',
      async (replacement) => {
        startReverse();
        const retry = await failRead(targetLabel, file(target));
        const finish = holdFileRead(() => fireEvent.click(retry));
        if (replacement === 'evidence') {
          pick(file(exportedEvidence));
          await screen.findByLabelText(targetLabel);
        }
        chooseTarget('private-other');
        const alert = await within(draftEvidence()).findByRole('alert');
        expect(alert).toHaveTextContent('نمایهٔ مقصد معتبر نیست');
        const digest = jest.spyOn(webcrypto.subtle, 'digest');
        await act(finish);
        // Wait for both fingerprints from the delayed read before asserting its result was ignored.
        expect(digest).toHaveBeenCalledTimes(2);
        await act(async () => {
          await Promise.all(digest.mock.results.map(({ value }) => value));
        });
        expect(alert).toBeInTheDocument();
        expect(reverseLink()).toBeNull();
      },
    );
  });

  it('withdraws both downloads when a verified destination loses a required operation', async () => {
    boot(originalModules);
    await reviewReverse();
    expect(getPlan()).toBeInTheDocument();
    toggle('مشاهدهٔ انبارها');
    expect(getPlan()).toBeNull();
    expect(reverseLink()).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'مدیریت موجودی انبار' })).not.toBeChecked();
  });

  it('keeps both downloads blocked when only the active module has a missing service', async () => {
    const source = createHash('sha256')
      .update(JSON.stringify([provinceId, [...originalModules].sort()]))
      .digest('hex');
    const options = catalogWithServices([
      { id: 'parts', selected: true, requires: [], label: 'قطعات' },
      { id: 'inventory', selected: true, requires: [], label: 'مدیریت موجودی انبار' },
      { id: 'procurement', selected: false, requires: [], label: 'تجمیع تقاضاها' },
      { id: 'rfq', selected: false, requires: ['procurement'], label: 'استعلام محرمانهٔ قیمت' },
    ]).map((item) => ({
      ...item,
      services: item.services.filter(({ service }) => service !== 'inventory'),
    }));
    render(
      <ProvincePlanner
        source={source}
        options={options}
        navigation={[{ label: 'انبارها', providers: ['inventory'] }]}
      >
        وضعیت فعلی
      </ProvincePlanner>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    draftTarget();
    expect(getPlan()).toBeNull();
    pick(file(exportedEvidence));
    await screen.findByLabelText(targetLabel);
    chooseTarget();
    await within(draftEvidence()).findByText(/مقصد طرح با استان فعلی مطابقت دارد/);
    expect(screen.getByText('وابستگی سرویس‌ها با دسترسی عملیات سازگار نیست.')).toBeInTheDocument();
    expect(getPlan()).toBeNull();
    expect(reverseLink()).toBeNull();
  });

  it('offers an accessible, private reverse selection with the active modules', async () => {
    const { container } = boot(originalModules);
    await expectLocalOnly(async () => {
      const link = await reviewReverse();
      expect(link).toHaveFocus();
      expect(link).toHaveAttribute('download', 'rasta-province-reverse.json');
      expect(draftEvidence()).toHaveTextContent('هیچ تغییری اعمال نمی‌شود');
      const reverse = decodeURIComponent(link.getAttribute('href')?.split(',')[1] ?? '');
      expect(reverse).toBe(
        JSON.stringify({
          format: 'province-change-v1',
          source: evidence.targetDigest,
          modules: ['inventory', 'parts'],
        }),
      );
      expect(container).not.toHaveTextContent(evidence.targetDigest);
      for (const value of [provinceId, 'private-file-name']) {
        expect(container.innerHTML).not.toContain(value);
      }
      expect(await axe(container)).toHaveNoViolations();
    });
  });

  it('exports the exact CLI reverse selection from the verified target back to the active modules', async () => {
    boot(originalModules);
    await expectLocalOnly(async () => {
      const link = await reviewReverse();
      const reverse = decodeURIComponent(link.getAttribute('href')?.split(',')[1] ?? '');
      const env = {
        RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId, modules: originalModules }),
      };
      const current: { services: string[] } = JSON.parse(
        runPlannerCli([bundlePlan], Buffer.alloc(0), env),
      );
      const root = mkdtempSync(join(webRoot, '.synthetic-planner-'));
      try {
        const backup = syntheticBackup(root, current.services, env);
        const cli = runPlannerCli([changePlan], Buffer.from(download()), {
          ...env,
          ...backup,
          RASTA_PROVINCE_CHANGE_OUTPUT: 'reverse',
        });
        // The local evidence binds the exact UTF-8 bytes including any trailing newline.
        expect(Buffer.from(cli, 'utf8')).toEqual(Buffer.from(reverse, 'utf8'));
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
      const target = {
        RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId, modules: targetModules }),
      };
      expect(JSON.parse(runPlannerCli([changePlan], Buffer.from(reverse), target))).toMatchObject({
        kind: 'change-preview',
        enable: ['inventory'],
        disable: ['procurement', 'rfq'],
        target: current,
        rollbackBackup: 'unchecked',
      });
    });
  });

  describe('independent destination backup evidence', () => {
    const label = 'انتخاب فهرست‌های پشتیبان و بازیابی مقصد';
    const clear = 'پاک کردن بررسی پشتیبان مقصد';
    const unchecked = 'فهرست‌های پشتیبان مقصد بررسی نشده‌اند';
    const matched = 'اثر انگشت هر دو فهرست و پوشش پایگاه‌های داده با نمایهٔ مقصد مطابقت دارند';
    const mismatch = 'با نمایهٔ مقصد مطابقت ندارد';

    function bundle(id: string, modules = targetModules): [File, File] {
      const env = { RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: id, modules }) };
      const { services }: { services: string[] } = JSON.parse(
        runPlannerCli([bundlePlan], Buffer.alloc(0), env),
      );
      const root = mkdtempSync(join(webRoot, '.synthetic-planner-'));
      try {
        syntheticBackup(root, services, env);
        const manifest = (name: string): File =>
          file(readFileSync(join(root, 'trusted', name), 'utf8'));
        return [manifest('restore-manifest.json'), manifest('dump-manifest.json')];
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    let target: [File, File];
    let foreign: [File, File];
    beforeAll(() => {
      target = bundle(provinceId);
      foreign = bundle('private-other-province');
    });

    function select(...files: File[]): void {
      fireEvent.change(within(draftEvidence()).getByLabelText(label), { target: { files } });
    }

    it('checks both CLI manifests locally in either order without changing the reverse file', async () => {
      const { container } = boot(originalModules);
      await expectLocalOnly(async () => {
        expect(screen.queryByLabelText(label)).toBeNull();
        const download = await reviewReverse();
        const href = download.getAttribute('href');
        expect(download).toHaveAccessibleDescription(new RegExp(unchecked));
        select(target[1], target[0]);
        expect(reverseLink()).toBeNull();
        await within(draftEvidence()).findByText(matched, { exact: false });
        expect(reverseLink()).toHaveAttribute('href', href);
        expect(reverseLink()).toHaveAccessibleDescription(new RegExp(matched));
        expect(draftEvidence()).toHaveTextContent('هیچ تغییری اعمال نمی‌شود');
        expect(draftEvidence()).toHaveTextContent(
          'مجوز بازگشت یا فعال‌سازی ماژول‌ها را تأیید نمی‌کند',
        );
        for (const value of [provinceId, 'private-file-name', 'rasta_procurement', 'sha256']) {
          expect(container.innerHTML).not.toContain(value);
        }
        expect(await axe(container)).toHaveNoViolations();
      });
    });

    it('rejects a swapped bundle, either foreign partner and a different selection with identical services', async () => {
      boot(originalModules);
      await reviewReverse();
      const changed = bundle(provinceId, [...targetModules, 'insurance']);
      for (const files of [foreign, [foreign[0], target[1]], [target[0], foreign[1]], changed]) {
        select(...files);
        await within(draftEvidence()).findByText(mismatch, { exact: false });
        expect(reverseLink()).toBeNull();
        expect(draftEvidence()).not.toHaveTextContent(matched);
      }
      select(...target);
      await within(draftEvidence()).findByText(matched, { exact: false });
      expect(reverseLink()).toBeInTheDocument();
    });

    it('requires both roles and exact coverage, rejecting oversized lists before reading', async () => {
      boot(originalModules);
      await reviewReverse();
      const invalid = 'دو فهرست معتبر و متفاوت';
      const view = within(draftEvidence());
      const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
      select(target[0], file(new Uint8Array(MAX_LIST_BYTES + 1)));
      await view.findByText(invalid, { exact: false });
      expect(read).not.toHaveBeenCalled();
      for (const files of [[target[1]], [target[0], target[0]], [target[1], target[1]]]) {
        select(...files);
        await view.findByText(invalid, { exact: false });
        expect(reverseLink()).toBeNull();
      }
      select(
        file(JSON.stringify({ profileDigest: evidence.targetDigest, targets: [] })),
        target[1],
      );
      await view.findByText('همهٔ پایگاه‌های دادهٔ مقصد را پوشش نمی‌دهند', { exact: false });
      expect(reverseLink()).toBeNull();
      select(target[0], file(new Uint8Array([0xff])));
      await view.findByText('خواندن فهرست‌های مقصد ممکن نشد', { exact: false });
      expect(reverseLink()).toBeNull();
    });

    it('clears on draft edits and evidence replacement even when the original selection returns', async () => {
      boot(originalModules);
      await reviewReverse();
      select(...target);
      await within(draftEvidence()).findByText(matched, { exact: false });
      toggle('بیمه');
      expect(screen.queryByLabelText(label)).toBeNull();
      expect(reverseLink()).toBeNull();
      toggle('بیمه');
      expect(draftEvidence()).toHaveTextContent(unchecked);
      const late = holdFileRead(() => select(...target));
      toggle('بیمه');
      toggle('بیمه');
      await act(late);
      expect(draftEvidence()).toHaveTextContent(unchecked);
      select(...target);
      await within(draftEvidence()).findByText(matched, { exact: false });
      pick(file(exportedEvidence));
      expect(screen.queryByLabelText(label)).toBeNull();
      await screen.findByLabelText(targetLabel);
      chooseTarget();
      await screen.findByLabelText(label);
      expect(draftEvidence()).toHaveTextContent(unchecked);
    });

    it('discards late results after a new pick or a reset and restores focus', async () => {
      boot(originalModules);
      await reviewReverse();
      select(...target);
      const view = within(draftEvidence());
      await view.findByText(matched, { exact: false });
      const finish = holdFileRead(() => select(...target));
      expect(reverseLink()).toBeNull();
      expect(draftEvidence()).not.toHaveTextContent(matched);
      select(...foreign);
      await view.findByText(mismatch, { exact: false });
      await act(finish);
      expect(reverseLink()).toBeNull();
      expect(draftEvidence()).toHaveTextContent(mismatch);
      const late = holdFileRead(() => select(...target));
      fireEvent.click(view.getByRole('button', { name: clear }));
      await act(late);
      expect(view.getByLabelText(label)).toHaveFocus();
      expect(draftEvidence()).toHaveTextContent(unchecked);
      expect(reverseLink()).toBeInTheDocument();
    });
  });

  it('withdraws the reverse file for pending changes, extra modules and missing modules', async () => {
    const { container } = boot(originalModules);
    const link = await reviewReverse();
    toggle('تجمیع تقاضاها');
    expect(link).not.toBeInTheDocument();
    expect(reverseLink()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'انصراف' }));
    expect(reverseLink()).toBeInTheDocument();
    toggle('مدیریت موجودی انبار');
    expect(reverseLink()).toBeNull();
    expect(getPlan()).toBeInTheDocument();
    toggle('مدیریت موجودی انبار');
    expect(reverseLink()).toBeInTheDocument();
    toggle('استعلام محرمانهٔ قیمت');
    expect(reverseLink()).toBeNull();
    expect(container.innerHTML).not.toContain(evidence.targetDigest);
  });

  it('drops the reverse file across provinces even when both selections are identical', async () => {
    const { rerender } = boot(originalModules);
    const link = await reviewReverse();
    const other = { provinceId: 'private-other-province', modules: originalModules };
    jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(other));
    rerender(<ProvinceConfiguration />);
    expect(link).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    draftTarget();
    expect(reverseLink()).toBeNull();
    pick(file(exportedEvidence));
    await screen.findByLabelText(targetLabel);
    for (const id of [provinceId, other.provinceId]) {
      chooseTarget(id);
      expect(await within(draftEvidence()).findByRole('alert')).toHaveTextContent(
        'نمایهٔ مقصد معتبر نیست',
      );
      expect(reverseLink()).toBeNull();
    }
  });

  it('revokes export immediately on replacement and ignores late verification for stale evidence', async () => {
    boot(originalModules);
    const link = await reviewReverse();
    pick(file(exportedEvidence));
    expect(link).not.toBeInTheDocument();
    await screen.findByLabelText(targetLabel);
    const finish = holdFileRead(() => chooseTarget());
    const targetDigest = createHash('sha256')
      .update(JSON.stringify([provinceId, ['parts']]))
      .digest('hex');
    pick(file(JSON.stringify({ ...evidence, targetDigest })));
    await screen.findByLabelText(targetLabel);
    await act(finish);
    expect(reverseLink()).toBeNull();
    chooseTarget();
    expect(await within(draftEvidence()).findByRole('alert')).toHaveTextContent(
      'نمایهٔ مقصد معتبر نیست',
    );
    expect(reverseLink()).toBeNull();
  });

  it('previews verified evidence locally and stages only missing modules after confirmation', async () => {
    const { container } = boot(['insurance']);
    toggle('مدیریت موجودی انبار');
    const before = download();
    const checked = checkedModules();
    await expectLocalOnly(async () => {
      pick(file(exportedEvidence));
      (await screen.findByLabelText(targetLabel)).focus();
      const diff = within(draftEvidence());
      expect(diff.queryByRole('button', { name: previewAll })).toBeNull();
      chooseTarget();
      const action = await diff.findByRole('button', { name: previewAll });
      expect(action).toHaveFocus();
      expect(diff.queryByRole('button', { name: previewRemoval })).toBeNull();
      expect(diff.queryByRole('button', { name: previewCombined })).toBeNull();
      expect(download()).toBe(before);
      fireEvent.click(action);
      const impact = screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' });
      const review = within(impact);
      expect(impact).toHaveFocus();
      expect(impact).toHaveTextContent('هیچ ماژولی فعال نمی‌شود');
      expect(review.getByText('ماژول‌های جاافتاده').nextElementSibling?.textContent).toBe(
        'سفارش مستقیم قطعات، تجمیع تقاضاها، استعلام محرمانهٔ قیمت',
      );
      const kept = review.getByText('انتخاب‌های خارج از طرح که حفظ می‌شوند').parentElement;
      expect(kept).toHaveTextContent('بیمه');
      expect(kept).toHaveTextContent('مدیریت موجودی انبار');
      expect(checkedModules()).toEqual(checked);
      expect(getPlan()).toBeNull();
      expect(await axe(container)).toHaveNoViolations();
      fireEvent.click(review.getByRole('button', { name: 'انصراف' }));
      expect(draftEvidence()).toHaveFocus();
      expect(download()).toBe(before);
      expect(checkedModules()).toEqual(checked);
      expect(review.queryByRole('button', { name: undoAll })).toBeNull();

      toggle('سفارش مستقیم قطعات');
      const edited = download();
      fireEvent.click(diff.getByRole('button', { name: previewAll }));
      expect(review.getByText('ماژول‌های جاافتاده').nextElementSibling?.textContent).toBe(
        'تجمیع تقاضاها، استعلام محرمانهٔ قیمت',
      );
      fireEvent.click(review.getByRole('button', { name: confirmAll }));
      expect(JSON.parse(download())).toEqual({
        ...plan,
        modules: ['insurance', 'inventory', ...targetModules],
      });
      expect(diff.queryByText(missingFromDraft)).toBeNull();
      expect(diff.getByText(outsideTarget)).toBeInTheDocument();
      expect(diff.queryByRole('button')).toBeNull();
      expect(fileReview().getByRole('alert')).toHaveTextContent('ماژول‌های مقصد که فعال نیستند');
      expect(screen.queryByText(matchTitle)).toBeNull();
      for (const value of [provinceId, evidence.targetDigest, 'private-file-name']) {
        expect(container.innerHTML).not.toContain(value);
      }
      fireEvent.click(review.getByRole('button', { name: undoAll }));
      expect(download()).toBe(edited);
    });
  });

  it('stages the full shared dependency closure of an evidenced target once', async () => {
    openTransitivePlanner();
    const modules: ProvinceModule[] = ['inventory', ...targetModules];
    const targetDigest = createHash('sha256')
      .update(JSON.stringify([provinceId, modules]))
      .digest('hex');
    pick(file(JSON.stringify({ ...evidence, modules, targetDigest })));
    await screen.findByLabelText(targetLabel);
    chooseTarget(provinceId, modules);
    fireEvent.click(await screen.findByRole('button', { name: previewAll }));
    expect(checkedModules()).toEqual(['مستقل']);
    fireEvent.click(screen.getByRole('button', { name: confirmAll }));
    expect(checkedModules()).toEqual(['پایه', 'میانی', 'اول', 'دوم', 'مستقل']);
    expect(JSON.parse(download())).toEqual({ ...plan, modules: ['insurance', ...modules] });
  });

  it('can restore omitted active modules when both the evidence digest and the active set match', async () => {
    boot(targetModules);
    toggle('استعلام محرمانهٔ قیمت');
    toggle('تجمیع تقاضاها');
    const before = download();
    pick(file(exportedEvidence));
    await screen.findByText(matchTitle);
    expect(screen.queryByLabelText(targetLabel)).toBeNull();
    fireEvent.click(within(draftEvidence()).getByRole('button', { name: previewAll }));
    fireEvent.click(screen.getByRole('button', { name: confirmAll }));
    expect(draftEvidence()).toHaveTextContent(draftMatch);
    expect(getPlan()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: undoAll }));
    expect(download()).toBe(before);
  });

  it('rejects a matching target profile and evidence pair from a different province', async () => {
    const { container } = boot(['insurance']);
    toggle('مدیریت موجودی انبار');
    const before = download();
    const other = 'private-other-province';
    const targetDigest = createHash('sha256')
      .update(JSON.stringify([other, targetModules]))
      .digest('hex');
    pick(file(JSON.stringify({ ...evidence, targetDigest })));
    await screen.findByLabelText(targetLabel);
    for (const id of [other, provinceId]) {
      chooseTarget(id);
      expect(await within(draftEvidence()).findByRole('alert')).toHaveTextContent(
        'نمایهٔ مقصد معتبر نیست',
      );
      expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
      expect(screen.queryByRole('button', { name: confirmAll })).toBeNull();
      expect(download()).toBe(before);
    }
    for (const value of [other, provinceId, targetDigest, 'private-file-name']) {
      expect(container.innerHTML).not.toContain(value);
    }
  });

  it('checks evidence modules against the target profile even when both fingerprints match', async () => {
    boot(['insurance']);
    pick(file(JSON.stringify({ ...evidence, modules: ['parts'] })));
    await screen.findByLabelText(targetLabel);
    chooseTarget();
    expect(await within(draftEvidence()).findByRole('alert')).toHaveTextContent(
      'نمایهٔ مقصد معتبر نیست',
    );
    expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
    expect(checkedModules()).toEqual(['بیمه']);
    expect(getPlan()).toBeNull();
  });

  it('discards late target checks and cancels an open preview when evidence is replaced', async () => {
    boot(['insurance']);
    pick(file(exportedEvidence));
    await screen.findByLabelText(targetLabel);
    const finish = holdFileRead(() => chooseTarget());
    pick(file(exportedEvidence));
    await screen.findByLabelText(targetLabel);
    await act(finish);
    expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
    chooseTarget();
    fireEvent.click(await screen.findByRole('button', { name: previewAll }));
    expect(screen.getByRole('button', { name: confirmAll })).toBeEnabled();
    pick(file(JSON.stringify({ ...evidence, modules: ['rfq'] })));
    expect(await fileReview().findByRole('alert')).toHaveTextContent('فایل طرح معتبر نیست');
    expect(screen.queryByRole('button', { name: confirmAll })).toBeNull();
    expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
    expect(checkedModules()).toEqual(['بیمه']);
    expect(getPlan()).toBeNull();
  });

  async function reviewAll(contents: string, profile = original): Promise<HTMLElement> {
    pick(file(contents));
    await screen.findByLabelText(originLabel);
    expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
    chooseOrigin(profile);
    fireEvent.click(await screen.findByRole('button', { name: previewAll }));
    return screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' });
  }

  async function reviewRemovals(contents = raw): Promise<HTMLElement> {
    pick(file(contents));
    await screen.findByLabelText(originLabel);
    const live = within(staleDraft());
    expect(live.queryByRole('button', { name: previewExtraRemovals })).toBeNull();
    chooseOrigin(original);
    fireEvent.click(await live.findByRole('button', { name: previewExtraRemovals }));
    return screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' });
  }

  const removalChoices = { name: 'انتخاب ماژول‌های اضافی برای حذف' };
  const previewSelected = { name: 'پیش‌نمایش حذف موارد انتخاب‌شده' };
  const chooseDemands = { name: 'حذف «تجمیع تقاضاها»' };
  const chooseRfq = { name: 'حذف «استعلام محرمانهٔ قیمت»' };

  async function selectExtras(contents = raw): Promise<HTMLElement> {
    pick(file(contents));
    await screen.findByLabelText(originLabel);
    chooseOrigin(original);
    return within(staleDraft()).findByRole('group', removalChoices);
  }

  const previewMix = { name: 'پیش‌نمایش افزودن و حذف موارد انتخاب‌شده' };
  const chooseInsurance = 'افزودن «بیمه»';
  const missingMix = /برای تأیید این تغییر، به انتخاب‌ها برگردید/;

  async function previewInsuranceForDemands(): Promise<HTMLElement> {
    await selectExtras(JSON.stringify({ ...plan, modules: ['insurance', 'inventory'] }));
    toggle(chooseInsurance);
    toggle(chooseDemands.name);
    fireEvent.click(screen.getByRole('button', previewMix));
    return screen.getByRole('button', { name: confirmCombined });
  }

  it('refuses a mixed draft that would silently remove or break an unchecked confidential RFQ', async () => {
    await expectLocalOnly(async () => {
      boot(['parts', 'procurement', 'rfq']);
      const before = checkedModules();
      const confirm = await previewInsuranceForDemands();
      expect(screen.getByText(missingMix)).toBeInTheDocument();
      expect(confirm).toBeDisabled();
      fireEvent.click(confirm);
      expect(checkedModules()).toEqual(before);
      expect(getPlan()).toBeNull();
      expect(screen.queryByRole('group', { name: 'اثر طرح بر عملیات استان' })).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'انصراف' }));
      expect(screen.getByRole('checkbox', { name: chooseInsurance })).toBeChecked();
      expect(screen.getByRole('checkbox', chooseDemands)).toBeChecked();
      expect(screen.getByRole('checkbox', chooseRfq)).not.toBeChecked();
      fireEvent.click(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' }));
      expect(checkedModules()).toEqual(before);
      expect(screen.queryByRole('button', { name: undoCombined })).toBeNull();
    });
  });

  it('requires explicit prerequisites for selected RFQ additions when replacing the only module', async () => {
    await expectLocalOnly(async () => {
      boot(['parts']);
      const before = checkedModules();
      await selectExtras(JSON.stringify({ ...plan, modules: ['insurance', 'rfq'] }));
      toggle('افزودن «استعلام محرمانهٔ قیمت»');
      toggle('حذف «سفارش مستقیم قطعات»');
      fireEvent.click(screen.getByRole('button', previewMix));
      expect(screen.getByText(missingMix)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: confirmCombined })).toBeDisabled();
      expect(checkedModules()).toEqual(before);
      expect(getPlan()).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'انصراف' }));
      toggle('افزودن «تجمیع تقاضاها»');
      fireEvent.click(screen.getByRole('button', previewMix));
      expect(screen.queryByText(missingMix)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: confirmCombined }));
      expect(JSON.parse(download()).modules).toEqual(['procurement', 'rfq']);
      expect(provinceProfile().modules).toEqual(['parts']);
      fireEvent.click(screen.getByRole('button', { name: undoCombined }));
      expect(checkedModules()).toEqual(before);
      expect(getPlan()).toBeNull();
    });
  });

  it('keeps direct orders while swapping grouped demands for insurance and honours required operations', async () => {
    await expectLocalOnly(async () => {
      boot(['parts', 'procurement']);
      const before = checkedModules();
      toggle(requiredDemands);
      const confirm = await previewInsuranceForDemands();
      const review = within(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' }));
      expect(review.getByText('عملیات ضروری در پیش‌نویس مسدود می‌شوند.')).toBeInTheDocument();
      expect(review.getByRole('link', { name: 'تجمیع تقاضاها' })).toBeInTheDocument();
      expect(confirm).toBeEnabled();
      expect(getPlan()).toBeNull();
      fireEvent.click(confirm);
      expect(getPlan()).toBeNull();
      toggle(requiredDemands);
      expect(JSON.parse(download()).modules).toEqual(['insurance', 'parts']);
      expect(provinceProfile().modules).toEqual(['parts', 'procurement']);
      fireEvent.click(screen.getByRole('button', { name: undoCombined }));
      expect(checkedModules()).toEqual(before);
      expect(getPlan()).toBeNull();
    });
  });

  it('refuses a mixed selection when the added module disagrees with the gateway service catalog', async () => {
    const source = createHash('sha256')
      .update(JSON.stringify([provinceId, ['parts', 'procurement']]))
      .digest('hex');
    const options = catalogWithServices([
      { id: 'parts', selected: true, requires: [], label: 'سفارش مستقیم قطعات' },
      { id: 'procurement', selected: true, requires: [], label: 'تجمیع تقاضاها' },
      { id: 'insurance', selected: false, requires: [], label: 'بیمه' },
      { id: 'inventory', selected: false, requires: [], label: 'مدیریت موجودی انبار' },
    ]).map((item) => (item.id === 'insurance' ? { ...item, services: [] } : item));
    render(
      <ProvincePlanner source={source} options={options}>
        وضعیت فعلی
      </ProvincePlanner>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    const before = checkedModules();
    const confirm = await previewInsuranceForDemands();
    expect(screen.getByText('وابستگی سرویس‌ها با دسترسی عملیات سازگار نیست.')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'اثر طرح بر عملیات استان' })).toBeNull();
    expect(confirm).toBeDisabled();
    fireEvent.click(confirm);
    expect(checkedModules()).toEqual(before);
    expect(getPlan()).toBeNull();
  });

  it('discards both sides of a pending selection when the province changes with identical modules', async () => {
    const modules: ProvinceModule[] = ['parts', 'procurement'];
    const { rerender } = boot(modules);
    const before = checkedModules();
    const confirm = await previewInsuranceForDemands();
    expect(confirm).toBeEnabled();
    jest
      .mocked(provinceProfile)
      .mockReturnValue(parseProvinceProfile({ provinceId: 'other-test-province', modules }));
    rerender(<ProvinceConfiguration />);
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    expect(confirm).not.toBeInTheDocument();
    expectNoStaleNavigation();
    expect(screen.queryByRole('checkbox', { name: chooseInsurance })).toBeNull();
    expect(screen.queryByRole('group', removalChoices)).toBeNull();
    expect(screen.queryByRole('button', { name: confirmCombined })).toBeNull();
    expect(screen.queryByRole('button', { name: undoCombined })).toBeNull();
    expect(checkedModules()).toEqual(before);
    expect(getPlan()).toBeNull();
  });

  it('rejects selected removals that would leave RFQ without grouped demands', async () => {
    await expectLocalOnly(async () => {
      boot(['parts', 'procurement', 'rfq', 'inventory']);
      const before = checkedModules();
      const choices = within(await selectExtras());
      expect(choices.queryByRole('checkbox', { name: 'حذف «سفارش مستقیم قطعات»' })).toBeNull();
      fireEvent.click(choices.getByRole('checkbox', chooseDemands));
      fireEvent.click(choices.getByRole('button', previewSelected));
      expect(
        screen.getByText('این پیش‌نیازها برای ماژول‌های باقی‌مانده انتخاب نشده‌اند.'),
      ).toBeInTheDocument();
      expect(confirmRemoval()).toBeDisabled();
      fireEvent.click(confirmRemoval());
      expect(checkedModules()).toEqual(before);
      expect(getPlan()).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'انصراف' }));
      const revised = within(screen.getByRole('group', removalChoices));
      expect(revised.getByRole('checkbox', chooseDemands)).toBeChecked();
      fireEvent.click(revised.getByRole('checkbox', chooseRfq));
      fireEvent.click(revised.getByRole('button', previewSelected));
      fireEvent.click(confirmRemoval());
      expect(JSON.parse(download()).modules).toEqual(['inventory', 'parts']);
      restoreRemoval();
      expect(checkedModules()).toEqual(before);
      expect(screen.getByRole('button', previewSelected)).toBeDisabled();
      expect(getPlan()).toBeNull();
    });
  });

  it('protects draft-only dependents and forgets the selection when a comparison is discarded', async () => {
    const { container } = boot(['parts', 'procurement', 'inventory']);
    toggle('استعلام محرمانهٔ قیمت');
    const before = download();
    const choices = within(await selectExtras());
    expect(choices.queryByRole('checkbox', chooseRfq)).toBeNull();
    const demands = choices.getByRole('checkbox', chooseDemands);
    fireEvent.click(demands);
    fireEvent.click(demands);
    expect(choices.getByRole('button', previewSelected)).toBeDisabled();
    fireEvent.click(demands);
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(choices.getByRole('button', previewSelected));
    expect(confirmRemoval()).toBeDisabled();
    fireEvent.click(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' }));
    expect(download()).toBe(before);
    const fresh = within(await selectExtras());
    expect(fresh.getByRole('checkbox', chooseDemands)).not.toBeChecked();
    expect(fresh.getByRole('button', previewSelected)).toBeDisabled();
  });

  it.each([false, true])(
    'discards the selected extras on a province switch (preview %s)',
    async (previewing) => {
      const modules: ProvinceModule[] = ['parts', 'procurement', 'rfq', 'inventory'];
      const { rerender } = boot(modules);
      const choices = within(await selectExtras());
      fireEvent.click(choices.getByRole('checkbox', chooseRfq));
      if (previewing) {
        fireEvent.click(choices.getByRole('button', previewSelected));
        expect(confirmRemoval()).toBeEnabled();
      }
      jest
        .mocked(provinceProfile)
        .mockReturnValue(parseProvinceProfile({ provinceId: 'other-test-province', modules }));
      rerender(<ProvinceConfiguration />);
      fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
      expectNoStaleNavigation();
      expect(screen.queryByRole('group', removalChoices)).toBeNull();
      expect(screen.queryByRole('button', { name: 'تأیید حذف از پیش‌نویس' })).toBeNull();
      expect(getPlan()).toBeNull();
    },
  );

  async function reviewCombined(contents = partsAndRfq, profile = original): Promise<HTMLElement> {
    pick(file(contents));
    await screen.findByLabelText(originLabel);
    const live = within(staleDraft());
    expect(live.queryByRole('button', { name: previewCombined })).toBeNull();
    chooseOrigin(profile);
    fireEvent.click(await live.findByRole('button', { name: previewCombined }));
    return screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' });
  }

  it('replaces the sole enabled module with parts, grouped demands and RFQ in one reversible local edit', async () => {
    const { container } = boot(['inventory']);
    await expectLocalOnly(async () => {
      const impact = await reviewCombined();
      const review = within(impact);
      expect(impact).toHaveFocus();
      expect(impact).toHaveTextContent('فعال‌سازی ماژول‌ها مرحله‌ای جداگانه است');
      expect(impact).not.toHaveTextContent('پیش‌نویس خالی می‌شود');
      expect(review.getByText('ماژول‌های جاافتاده').nextElementSibling).toHaveTextContent(
        'سفارش مستقیم قطعات، استعلام محرمانهٔ قیمت',
      );
      expect(review.getByRole('listitem')).toHaveTextContent(rfqPrerequisite);
      expect(
        review.getByText('ماژول‌های اضافی برای حذف از پیش‌نویس').nextElementSibling,
      ).toHaveTextContent('مدیریت موجودی انبار');
      expect(
        review.getByText('ماژول‌های پیش‌نویس پس از تغییر').nextElementSibling,
      ).toHaveTextContent('سفارش مستقیم قطعات، تجمیع تقاضاها، استعلام محرمانهٔ قیمت');
      expect(review.getByText('سرویس‌های موردنیاز جدید').nextElementSibling).toHaveTextContent(
        'تدارکات',
      );
      expect(
        review.getByText('سرویس‌هایی که دیگر لازم نیستند').nextElementSibling,
      ).toHaveTextContent('انبار');
      expect(checkedModules()).toEqual(['مدیریت موجودی انبار']);
      expect(getPlan()).toBeNull();
      expectReadOnlyFile();
      expect(await axe(container)).toHaveNoViolations();
      fireEvent.click(review.getByRole('button', { name: 'انصراف' }));
      expect(staleDraft()).toHaveFocus();
      expect(checkedModules()).toEqual(['مدیریت موجودی انبار']);
      expect(screen.queryByRole('button', { name: undoCombined })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: previewCombined }));
      fireEvent.click(review.getByRole('button', { name: confirmCombined }));
      expect(JSON.parse(download())).toEqual({
        ...plan,
        source: createHash('sha256')
          .update(JSON.stringify([provinceId, ['inventory']]))
          .digest('hex'),
        modules: targetModules,
      });
      expect(staleDraft()).toHaveTextContent(staleDraftMatch);
      expect(screen.queryByRole('button', { name: previewCombined })).toBeNull();
      expect(container.innerHTML).not.toContain(provinceId);
      expect(container.innerHTML).not.toContain(plan.source);
      fireEvent.click(screen.getByRole('button', { name: undoCombined }));
      expect(checkedModules()).toEqual(['مدیریت موجودی انبار']);
      expect(getPlan()).toBeNull();
      expect(screen.getByRole('button', { name: previewCombined })).toBeEnabled();
    });
  });

  it('keeps current prerequisites and independent choices, removes draft dependents and restores the exact draft', async () => {
    boot(['parts', 'procurement', 'inventory']);
    toggle('حمل مرجوعی قطعات');
    toggle('بیمه');
    const before = download();
    const checked = checkedModules();
    const review = within(await reviewCombined());
    expect(review.getByRole('listitem')).toHaveTextContent('حمل مرجوعی قطعات');
    expect(
      review.getByText('ماژول‌های اضافی برای حذف از پیش‌نویس').nextElementSibling?.textContent,
    ).toBe('مدیریت موجودی انبار');
    expect(checkedModules()).toEqual(checked);
    fireEvent.click(review.getByRole('button', { name: confirmCombined }));
    expect(JSON.parse(download())).toEqual({
      ...JSON.parse(before),
      modules: ['insurance', ...targetModules],
    });
    fireEvent.click(screen.getByRole('button', { name: undoCombined }));
    expect(checkedModules()).toEqual(checked);
    expect(download()).toBe(before);
  });

  it('keeps the existing base and adds a shared prerequisite once when both file modules are already checked', async () => {
    openTransitivePlanner();
    toggle('پایه');
    toggle('اول');
    toggle('دوم');
    const before = checkedModules();
    const profile = JSON.stringify({ provinceId, modules: targetModules });
    const review = within(await reviewCombined(transitive, profile));
    expect(review.queryByText('ماژول‌های جاافتاده')).toBeNull();
    expect(review.getByRole('listitem')).toHaveTextContent('میانی برای اول و دوم');
    fireEvent.click(review.getByRole('button', { name: confirmCombined }));
    expect(JSON.parse(download())).toEqual({
      ...plan,
      modules: ['inventory', 'parts', 'procurement', 'rfq'],
    });
    fireEvent.click(review.getByRole('button', { name: undoCombined }));
    expect(checkedModules()).toEqual(before);
    expect(getPlan()).toBeNull();
  });

  it('blocks a combined edit with an independent incomplete chain and discards it on a draft change', async () => {
    boot(['inventory']);
    toggle('استعلام محرمانهٔ قیمت');
    const review = within(await reviewCombined(raw));
    expect(review.getByRole('button', { name: confirmCombined })).toBeDisabled();
    expect(review.getByRole('listitem')).toHaveTextContent(rfqPrerequisite);
    expect(getPlan()).toBeNull();
    toggle('تجمیع تقاضاها');
    expect(review.queryByRole('button', { name: confirmCombined })).toBeNull();
    expect(JSON.parse(download()).modules).toEqual(['inventory', 'procurement', 'rfq']);
  });

  it('discards combined confirmation when the acting organization changes with an identical province profile', async () => {
    jest
      .mocked(provinceProfile)
      .mockReturnValue(parseProvinceProfile({ provinceId, modules: ['inventory'] }));
    const { rerender } = render(<ProvinceConfiguration key="organization:ORG-TEST-A" />);
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    const confirm = within(await reviewCombined()).getByRole('button', { name: confirmCombined });
    expect(confirm).toBeEnabled();
    rerender(<ProvinceConfiguration key="organization:ORG-TEST-B" />);
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    expect(confirm).not.toBeInTheDocument();
    expectNoStaleNavigation();
    expect(screen.queryByRole('button', { name: previewCombined })).toBeNull();
    expect(screen.queryByRole('button', { name: confirmCombined })).toBeNull();
    expect(checkedModules()).toEqual(['مدیریت موجودی انبار']);
    expect(getPlan()).toBeNull();
  });

  it('previews grouped demands and inventory together, then cancels or confirms the dependent RFQ removal locally', async () => {
    const { container } = boot(['parts', 'procurement', 'inventory']);
    toggle('بیمه');
    toggle('استعلام محرمانهٔ قیمت');
    const before = download();
    const checked = checkedModules();
    await expectLocalOnly(async () => {
      const impact = await reviewRemovals();
      const review = within(impact);
      expect(impact).toHaveFocus();
      expect(impact).toHaveTextContent('تنظیمات فعال استان تغییر نمی‌کند');
      expect(
        review.getByText('ماژول‌های اضافی برای حذف از پیش‌نویس').nextElementSibling,
      ).toHaveTextContent('تجمیع تقاضاها، مدیریت موجودی انبار');
      expect(review.getByRole('listitem')).toHaveTextContent('استعلام محرمانهٔ قیمت');
      expect(
        review.getByText('ماژول‌هایی که در پیش‌نویس می‌مانند').nextElementSibling,
      ).toHaveTextContent('سفارش مستقیم قطعات، بیمه');
      expect(
        review.getByText('سرویس‌هایی که دیگر لازم نیستند').nextElementSibling,
      ).toHaveTextContent('تدارکات، انبار');
      expect(checkedModules()).toEqual(checked);
      expect(getPlan()).toBeNull();
      expectReadOnlyFile();
      expect(await axe(container)).toHaveNoViolations();
      fireEvent.click(review.getByRole('button', { name: 'انصراف' }));
      expect(staleDraft()).toHaveFocus();
      expect(download()).toBe(before);
      expect(undoRemoval()).toBeNull();
      const live = within(staleDraft());
      expect(live.getAllByRole('button', { name: previewRemoval })).toHaveLength(2);
      fireEvent.click(live.getByRole('button', { name: previewExtraRemovals }));
      fireEvent.click(confirmRemoval());
      expect(JSON.parse(download())).toEqual({
        ...JSON.parse(before),
        modules: ['insurance', 'parts'],
      });
      expect(live.queryByRole('button', { name: previewExtraRemovals })).toBeNull();
      expect(container.innerHTML).not.toContain(plan.source);
      expect(container.innerHTML).not.toContain(provinceId);
      restoreRemoval();
      expect(download()).toBe(before);
      expect(checkedModules()).toEqual(checked);
      expect(undoRemoval()).toBeNull();
    });
  });

  it('protects the current RFQ prerequisite and counts a draft dependent of both extras only once', async () => {
    boot(['parts', 'procurement', 'rfq', 'inventory']);
    toggle('حمل مرجوعی قطعات');
    const before = download();
    const impact = within(await reviewRemovals(incomplete));
    expect(
      impact.getByText('ماژول‌های اضافی برای حذف از پیش‌نویس').nextElementSibling,
    ).toHaveTextContent('سفارش مستقیم قطعات، مدیریت موجودی انبار');
    expect(impact.getByRole('listitem')).toHaveTextContent('حمل مرجوعی قطعات');
    fireEvent.click(confirmRemoval());
    expect(JSON.parse(download()).modules).toEqual(['procurement', 'rfq']);
    restoreRemoval();
    expect(download()).toBe(before);
  });

  it('blocks an empty result, cancels on draft edits and keeps missing parts separate from removal', async () => {
    boot(['procurement', 'inventory']);
    const impact = await reviewRemovals();
    expect(impact).toHaveTextContent('با این حذف، پیش‌نویس خالی می‌شود');
    expect(confirmRemoval()).toBeDisabled();
    fireEvent.click(confirmRemoval());
    expect(getPlan()).toBeNull();
    toggle('بیمه');
    expect(screen.queryByRole('button', { name: 'تأیید حذف از پیش‌نویس' })).toBeNull();
    expect(screen.getByRole('button', { name: previewAll })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: previewExtraRemovals }));
    fireEvent.click(confirmRemoval());
    expect(JSON.parse(download()).modules).toEqual(['insurance']);
    expect(screen.getByRole('button', { name: previewAll })).toBeEnabled();
  });

  it('requires a matching origin for bulk removal and drops confirmation when the file is discarded', async () => {
    boot(['parts', 'procurement', 'inventory']);
    toggle('بیمه');
    const before = download();
    pick(file(raw));
    await screen.findByLabelText(originLabel);
    const live = within(staleDraft());
    chooseOrigin(JSON.stringify({ provinceId: 'other-test-province', modules: ['insurance'] }));
    expect(await live.findByRole('alert')).toHaveTextContent('مطابقت ندارد');
    expect(live.queryByRole('button', { name: previewExtraRemovals })).toBeNull();
    expect(download()).toBe(before);
    chooseOrigin(original);
    fireEvent.click(await live.findByRole('button', { name: previewExtraRemovals }));
    expect(confirmRemoval()).toBeEnabled();
    fireEvent.click(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' }));
    expect(screen.queryByRole('button', { name: 'تأیید حذف از پیش‌نویس' })).toBeNull();
    expectNoStaleNavigation();
    expect(download()).toBe(before);
  });

  it.each(['organization', 'province', 'modules'])(
    'invalidates a combined removal when the %s changes',
    async (boundary) => {
      const scope = 'organization:ORG-TEST-A';
      const modules: ProvinceModule[] = ['parts', 'procurement', 'inventory'];
      jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile({ provinceId, modules }));
      const { rerender } = render(<ProvinceConfiguration key={scope} />);
      fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
      toggle('استعلام محرمانهٔ قیمت');
      await reviewRemovals();
      const confirm = confirmRemoval();
      expect(confirm).toBeEnabled();
      jest.mocked(provinceProfile).mockReturnValue(
        parseProvinceProfile({
          provinceId: boundary === 'province' ? 'other-test-province' : provinceId,
          modules: boundary === 'modules' ? [...modules, 'insurance'] : modules,
        }),
      );
      rerender(
        <ProvinceConfiguration
          key={boundary === 'organization' ? 'organization:ORG-TEST-B' : scope}
        />,
      );
      fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
      expect(confirm).not.toBeInTheDocument();
      expectNoStaleNavigation();
      expect(screen.queryByRole('button', { name: 'تأیید حذف از پیش‌نویس' })).toBeNull();
      expect(screen.queryByRole('button', { name: previewExtraRemovals })).toBeNull();
      expect(checkedModules()).toEqual([
        'سفارش مستقیم قطعات',
        'تجمیع تقاضاها',
        'مدیریت موجودی انبار',
        ...(boundary === 'modules' ? ['بیمه'] : []),
      ]);
      expect(undoRemoval()).toBeNull();
      expect(getPlan()).toBeNull();
    },
  );

  function planner(requires: ProvinceModule[]): React.ReactElement {
    const source = createHash('sha256')
      .update(JSON.stringify([provinceId, ['inventory', 'parts', 'procurement']]))
      .digest('hex');
    return (
      <ProvincePlanner
        source={source}
        options={catalogWithServices([
          { id: 'parts', label: 'قطعات', selected: true, requires: [] },
          { id: 'procurement', label: 'تقاضا', selected: true, requires: [] },
          { id: 'inventory', label: 'انبار', selected: true, requires: [] },
          { id: 'rfq', label: 'میانی', selected: false, requires },
          {
            id: 'return-shipments',
            label: 'وابسته',
            selected: false,
            requires: ['rfq'],
          },
          { id: 'insurance', label: 'بیمه', selected: false, requires: [] },
        ])}
      >
        وضعیت فعلی
      </ProvincePlanner>
    );
  }

  it('requires fresh verification to combine edits against a changed catalog with the same active IDs', async () => {
    const { rerender } = render(planner(['procurement']));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    const review = within(await reviewCombined(incomplete));
    expect(review.getByRole('button', { name: confirmCombined })).toBeEnabled();
    expect(
      review.getByText('ماژول‌های اضافی برای حذف از پیش‌نویس').nextElementSibling?.textContent,
    ).toBe('قطعات، انبار');
    rerender(planner(['parts']));
    expect(screen.queryByRole('button', { name: confirmCombined })).toBeNull();
    expect(screen.queryByRole('button', { name: previewCombined })).toBeNull();
    expect(within(staleDraft()).getByRole('alert')).toHaveTextContent(
      'نمایه را دوباره انتخاب کنید',
    );
    expect(screen.getByLabelText(originLabel)).toBeEnabled();
    expect(getPlan()).toBeNull();
    rerender(planner(['procurement']));
    expect(screen.queryByRole('button', { name: confirmCombined })).toBeNull();
    rerender(planner(['parts']));
    chooseOrigin(original);
    fireEvent.click(await screen.findByRole('button', { name: previewCombined }));
    expect(
      review.getByText('ماژول‌های اضافی برای حذف از پیش‌نویس').nextElementSibling?.textContent,
    ).toBe('تقاضا، انبار');
    fireEvent.click(review.getByRole('button', { name: confirmCombined }));
    expect(JSON.parse(download()).modules).toEqual(['parts', 'rfq']);
  });

  it('also discards an additions-only confirmation when the verified catalog changes and returns', async () => {
    const { rerender } = render(planner(['procurement']));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    const review = within(await reviewAll(incomplete));
    expect(review.getByRole('button', { name: confirmAll })).toBeEnabled();
    rerender(planner(['parts']));
    expect(review.queryByRole('button', { name: confirmAll })).toBeNull();
    expect(screen.getByLabelText(originLabel)).toBeEnabled();
    rerender(planner(['procurement']));
    expect(review.queryByRole('button', { name: confirmAll })).toBeNull();
    expect(screen.getByRole('button', { name: previewAll })).toBeEnabled();
    expect(getPlan()).toBeNull();
  });

  it('discards a transitive removal preview on a catalog change even if the active IDs stay identical', async () => {
    const { rerender } = render(planner(['procurement']));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    toggle('میانی');
    toggle('وابسته');
    const before = download();
    const impact = within(await reviewRemovals());
    expect(impact.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'میانی',
      'وابسته',
    ]);
    expect(confirmRemoval()).toBeEnabled();
    rerender(planner(['parts']));
    expect(screen.queryByRole('button', { name: 'تأیید حذف از پیش‌نویس' })).toBeNull();
    expect(download()).toBe(before);
    rerender(planner(['procurement']));
    expect(screen.queryByRole('button', { name: 'تأیید حذف از پیش‌نویس' })).toBeNull();
    expect(screen.getByRole('button', { name: previewExtraRemovals })).toBeEnabled();
    expect(undoRemoval()).toBeNull();
  });

  it('cancels a removal-only comparison, refreshes the RFQ impact and re-exports a valid local draft', async () => {
    const { container } = boot(['parts', 'procurement']);
    toggle('مدیریت موجودی انبار');
    const before = download();
    await expectLocalOnly(async () => {
      pick(file(raw));
      const live = within(await screen.findByRole('region', { name: staleDraftTitle }));
      expect(live.queryByRole('button', { name: previewRemoval })).toBeNull();
      live.getByLabelText(originLabel).focus();
      chooseOrigin(original);
      const action = await live.findByRole('button', { name: removeDemands });
      expect(action).toHaveFocus();
      expect(live.getAllByRole('button', { name: previewRemoval })).toEqual([action]);
      expect(live.queryByRole('button', { name: previewExtraRemovals })).toBeNull();
      expect(live.queryByRole('button', { name: previewAll })).toBeNull();
      fireEvent.click(action);
      const impact = screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' });
      expect(impact).toHaveFocus();
      expect(impact).toHaveTextContent('ماژول دیگری در پیش‌نویس به این ماژول وابسته نیست');
      expect(confirmRemoval()).toBeEnabled();
      expect(getPlan()).toBeNull();
      fireEvent.click(within(impact).getByRole('button', { name: 'انصراف' }));
      expect(staleDraft()).toHaveFocus();
      expect(download()).toBe(before);
      expect(undoRemoval()).toBeNull();

      toggle('استعلام محرمانهٔ قیمت');
      const edited = download();
      const checked = checkedModules();
      fireEvent.click(live.getByRole('button', { name: removeDemands }));
      expect(within(impact).getByRole('listitem')).toHaveTextContent('استعلام محرمانهٔ قیمت');
      expect(checkedModules()).toEqual(checked);
      expect(getPlan()).toBeNull();
      expectReadOnlyFile();
      expect(await axe(container)).toHaveNoViolations();
      fireEvent.click(confirmRemoval());
      const exported = download();
      expect(JSON.parse(exported)).toEqual({
        ...JSON.parse(before),
        modules: ['inventory', 'parts'],
      });
      expect(live.queryByRole('button', { name: previewRemoval })).toBeNull();
      restoreRemoval();
      expect(download()).toBe(edited);
      expect(live.getByRole('button', { name: removeDemands })).toBeEnabled();
      reset();
      await applyFile(exported);
      expect(download()).toBe(exported);
    });
  });

  it('stages only the chosen current module and refreshes the other choices after confirmation', async () => {
    boot(['parts', 'procurement', 'rfq', 'inventory']);
    toggle('بیمه');
    pick(file(raw));
    await screen.findByLabelText(originLabel);
    chooseOrigin(original);
    const live = within(staleDraft());
    const removeRfq = 'پیش‌نمایش حذف «استعلام محرمانهٔ قیمت» از پیش‌نویس';
    const action = await live.findByRole('button', { name: removeRfq });
    expect(live.getAllByRole('button', { name: previewRemoval })).toHaveLength(3);
    fireEvent.click(action);
    fireEvent.click(confirmRemoval());
    const first = download();
    expect(JSON.parse(first).modules).toEqual(['insurance', 'inventory', 'parts', 'procurement']);
    expect(live.queryByRole('button', { name: removeRfq })).toBeNull();
    expect(live.getAllByRole('button', { name: previewRemoval })).toHaveLength(2);
    fireEvent.click(live.getByRole('button', { name: removeDemands }));
    expect(screen.getByText(/ماژول دیگری در پیش‌نویس به این ماژول وابسته نیست/)).toBeVisible();
    fireEvent.click(confirmRemoval());
    expect(JSON.parse(download()).modules).toEqual(['insurance', 'inventory', 'parts']);
    restoreRemoval();
    expect(download()).toBe(first);
  });

  it('protects prerequisites omitted by the old file and cancels its preview on discard', async () => {
    boot(['parts', 'procurement', 'rfq']);
    toggle('بیمه');
    const before = download();
    pick(file(incomplete));
    await screen.findByLabelText(originLabel);
    chooseOrigin(original);
    const action = await screen.findByRole('button', { name: removeParts });
    expect(within(staleDraft()).getAllByRole('button', { name: previewRemoval })).toEqual([action]);
    fireEvent.click(action);
    expect(confirmRemoval()).toBeEnabled();
    fireEvent.click(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' }));
    expect(screen.queryByRole('button', { name: 'تأیید حذف از پیش‌نویس' })).toBeNull();
    expect(download()).toBe(before);
    expectNoStaleNavigation();
  });

  it('blocks an empty draft and invalidates removal on a draft edit or a new file', async () => {
    boot(['inventory']);
    pick(file(raw));
    await screen.findByLabelText(originLabel);
    const finish = holdFileRead(() => chooseOrigin(original));
    expect(screen.queryByRole('button', { name: previewRemoval })).toBeNull();
    await act(finish);
    fireEvent.click(await screen.findByRole('button', { name: previewRemoval }));
    expect(confirmRemoval()).toBeDisabled();
    expect(getPlan()).toBeNull();
    toggle('بیمه');
    expect(screen.queryByRole('button', { name: 'تأیید حذف از پیش‌نویس' })).toBeNull();
    const before = download();
    fireEvent.click(screen.getByRole('button', { name: previewRemoval }));
    expect(confirmRemoval()).toBeEnabled();
    pick(file(incomplete));
    await screen.findByLabelText(originLabel);
    expect(screen.queryByRole('button', { name: previewRemoval })).toBeNull();
    expect(screen.queryByRole('button', { name: 'تأیید حذف از پیش‌نویس' })).toBeNull();
    expect(download()).toBe(before);
  });

  it('previews direct parts and confidential RFQ, adds grouped demands once and undoes the entire edit', async () => {
    const { container } = boot(['inventory']);
    toggle('بیمه');
    const before = download();
    const checked = checkedModules();
    await expectLocalOnly(async () => {
      const impact = await reviewAll(JSON.stringify({ ...plan, modules: ['parts', 'rfq'] }));
      const review = within(impact);
      expect(impact).toHaveFocus();
      expect(review.getByText('ماژول‌های جاافتاده').parentElement).toHaveTextContent(
        'سفارش مستقیم قطعات، استعلام محرمانهٔ قیمت',
      );
      expect(review.getByRole('listitem')).toHaveTextContent(rfqPrerequisite);
      const kept = review.getByText('انتخاب‌های خارج از طرح که حفظ می‌شوند').parentElement;
      expect(kept).toHaveTextContent('بیمه');
      expect(kept).toHaveTextContent('مدیریت موجودی انبار');
      expect(checkedModules()).toEqual(checked);
      expect(getPlan()).toBeNull();
      expectReadOnlyFile();
      expect(await axe(container)).toHaveNoViolations();
      fireEvent.click(review.getByRole('button', { name: confirmAll }));
      expect(JSON.parse(download())).toEqual({
        ...JSON.parse(before),
        modules: ['insurance', 'inventory', 'parts', 'procurement', 'rfq'],
      });
      expect(screen.queryByLabelText(originLabel)).toBeNull();
      expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
      expect(container.innerHTML).not.toContain(plan.source);
      expect(container.innerHTML).not.toContain(provinceId);
      expect(container.innerHTML).not.toContain('private-file-name');
      fireEvent.click(review.getByRole('button', { name: undoAll }));
      expect(download()).toBe(before);
      expect(checkedModules()).toEqual(checked);
      expect(screen.getByRole('button', { name: previewAll })).toBeEnabled();
      expect(screen.queryByRole('button', { name: undoAll })).toBeNull();
    });
  });

  it('deduplicates shared transitive prerequisites and cancels without staging anything', async () => {
    openTransitivePlanner();
    const profile = JSON.stringify({ provinceId, modules: [...targetModules].reverse() }, null, 2);
    const impact = within(await reviewAll(transitive, profile));
    expect(impact.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'پایه برای میانی',
      'میانی برای اول و دوم',
    ]);
    fireEvent.click(impact.getByRole('button', { name: 'انصراف' }));
    expect(staleDraft()).toHaveFocus();
    expect(checkedModules()).toEqual(['مستقل']);
    expect(impact.queryByRole('button', { name: undoAll })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: previewAll }));
    fireEvent.click(impact.getByRole('button', { name: confirmAll }));
    expect(JSON.parse(download())).toEqual({
      ...plan,
      modules: ['insurance', 'inventory', 'parts', 'procurement', 'rfq'],
    });
    fireEvent.click(impact.getByRole('button', { name: undoAll }));
    expect(checkedModules()).toEqual(['مستقل']);
    expect(getPlan()).toBeNull();
  });

  it('can stage just the missing prerequisites of already checked file modules', async () => {
    openTransitivePlanner();
    toggle('اول');
    toggle('دوم');
    const before = checkedModules();
    const impact = within(
      await reviewAll(transitive, JSON.stringify({ provinceId, modules: targetModules })),
    );
    expect(impact.queryByText('ماژول‌های جاافتاده')).toBeNull();
    expect(impact.getAllByRole('listitem')).toHaveLength(2);
    fireEvent.click(impact.getByRole('button', { name: confirmAll }));
    expect(getPlan()).not.toBeNull();
    fireEvent.click(impact.getByRole('button', { name: undoAll }));
    expect(checkedModules()).toEqual(before);
    expect(getPlan()).toBeNull();
  });

  it('rejects a foreign plan with either its own original or the local province profile', async () => {
    const { container } = boot(['inventory']);
    toggle('بیمه');
    const before = download();
    const foreign = { provinceId: 'other-test-province', modules: ['insurance'] };
    const source = createHash('sha256')
      .update(JSON.stringify([foreign.provinceId, foreign.modules]))
      .digest('hex');
    await expectLocalOnly(async () => {
      pick(file(JSON.stringify({ ...plan, source })));
      const live = within(await screen.findByRole('region', { name: staleDraftTitle }));
      for (const profile of [JSON.stringify(foreign), original]) {
        chooseOrigin(profile);
        expect(await live.findByRole('alert')).toHaveTextContent('مطابقت ندارد');
        expect(live.queryByRole('button', { name: previewAll })).toBeNull();
        expect(live.queryByRole('button', { name: previewRemoval })).toBeNull();
        expect(live.queryByRole('button', { name: previewCombined })).toBeNull();
        expect(screen.queryByRole('button', { name: confirmCombined })).toBeNull();
        expect(screen.queryByRole('button', { name: 'تأیید حذف از پیش‌نویس' })).toBeNull();
        expect(screen.queryByRole('button', { name: confirmAll })).toBeNull();
        expect(download()).toBe(before);
        expectReadOnlyFile();
      }
      expect(container.innerHTML).not.toContain(foreign.provinceId);
      expect(container.innerHTML).not.toContain(source);
    });
  });

  it('rejects an oversized, ambiguous or mismatched original without exposing its contents', async () => {
    const { container } = boot(['inventory']);
    toggle('بیمه');
    const before = download();
    pick(file(raw));
    const live = within(await screen.findByRole('region', { name: staleDraftTitle }));
    for (const profile of [
      original.padStart(limit + 1),
      '{"provinceId":"private-value",' + original.slice(1),
      JSON.stringify({ provinceId, modules: ['insurance', 'insurance'] }),
      JSON.stringify({ provinceId, modules: ['insurance'], extra: 'private-value' }),
      JSON.stringify({ provinceId, modules: ['parts'] }),
    ]) {
      chooseOrigin(profile);
      expect(await live.findByRole('alert')).toHaveTextContent('مطابقت ندارد');
      expect(live.queryByRole('button', { name: previewAll })).toBeNull();
      expect(live.queryByRole('button', { name: previewRemoval })).toBeNull();
      expect(download()).toBe(before);
      expect(container.innerHTML).not.toContain('private-value');
      expect(container.innerHTML).not.toContain(provinceId);
    }
  });

  it('fails closed on a digest error and allows a verified retry with no extra prerequisites', async () => {
    boot(['inventory']);
    pick(file(JSON.stringify({ ...plan, modules: ['parts'] })));
    const live = within(await screen.findByRole('region', { name: staleDraftTitle }));
    jest.spyOn(webcrypto.subtle, 'digest').mockRejectedValueOnce(new Error('private-error'));
    chooseOrigin(original);
    expect(await live.findByRole('alert')).toHaveTextContent('تطبیق امن نمایه');
    expect(screen.queryByText(/private-error/)).toBeNull();
    expect(live.queryByRole('button', { name: previewAll })).toBeNull();
    expect(live.queryByRole('button', { name: previewRemoval })).toBeNull();
    expect(getPlan()).toBeNull();
    live.getByLabelText(originLabel).focus();
    chooseOrigin(original);
    const action = await live.findByRole('button', { name: previewAll });
    expect(action).toHaveFocus();
    fireEvent.click(action);
    expect(checkedModules()).toEqual(['مدیریت موجودی انبار']);
    fireEvent.click(screen.getByRole('button', { name: confirmAll }));
    expect(JSON.parse(download()).modules).toEqual(['inventory', 'parts']);
    fireEvent.click(screen.getByRole('button', { name: undoAll }));
    expect(getPlan()).toBeNull();
  });

  it('withholds the whole action when a transitive prerequisite is missing from the catalog', async () => {
    openIncompleteCatalog();
    const source = createHash('sha256')
      .update(JSON.stringify([provinceId, ['parts']]))
      .digest('hex');
    pick(file(JSON.stringify({ ...plan, source, modules: ['inventory', 'parts'] })));
    const live = within(await screen.findByRole('region', { name: staleDraftTitle }));
    expect(live.queryByLabelText(originLabel)).toBeNull();
    expect(live.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: confirmAll })).toBeNull();
    expect(checkedModules()).toEqual(['بیمه']);
    expectReadOnlyFile();
  });

  it('binds local verification and confirmation to one file and the exact reviewed draft', async () => {
    boot(['inventory']);
    pick(file(incomplete));
    await screen.findByLabelText(originLabel);
    const finish = holdFileRead(() => chooseOrigin(original));
    pick(file(raw));
    await screen.findByLabelText(originLabel);
    await act(finish);
    expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
    expect(screen.queryByRole('button', { name: previewRemoval })).toBeNull();
    chooseOrigin(original);
    fireEvent.click(await screen.findByRole('button', { name: previewAll }));
    expect(screen.getByRole('button', { name: confirmAll })).toBeEnabled();
    toggle('بیمه');
    expect(screen.queryByRole('button', { name: confirmAll })).toBeNull();
    const before = download();
    fireEvent.click(screen.getByRole('button', { name: previewAll }));
    fireEvent.click(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' }));
    expect(screen.queryByRole('button', { name: confirmAll })).toBeNull();
    expect(download()).toBe(before);
    expectNoStaleNavigation();
  });
});

it('drops a pending transitive addition when the operator discards the stale comparison', async () => {
  openTransitivePlanner();
  pick(file(JSON.stringify({ ...plan, source: evidence.targetDigest, modules: ['rfq'] })));
  const live = within(await screen.findByRole('region', { name: staleDraftTitle }));
  fireEvent.click(live.getByRole('button', { name: 'پیش‌نمایش افزودن «اول» به پیش‌نویس' }));
  const impact = within(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' }));
  expect(impact.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    'پایه برای میانی',
    'میانی برای اول',
  ]);
  fireEvent.click(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' }));
  expect(picker()).toHaveFocus();
  expectNoStaleNavigation();
  expect(impact.queryByRole('button', { name: confirmAddition })).toBeNull();
  expect(checkedModules()).toEqual(['مستقل']);
  expect(getPlan()).toBeNull();
});

it('tracks manual edits against a late stale file and exports only a complete current draft', async () => {
  boot(['inventory']);
  await expectLocalOnly(async () => {
    const finish = pickPendingFile(JSON.stringify({ ...plan, modules: ['parts', 'rfq'] }));
    toggle('سفارش مستقیم قطعات');
    await act(finish);
    const live = within(staleDraft());
    expect(live.getByText(missingFromStaleDraft).nextElementSibling?.textContent).toBe(
      'استعلام محرمانهٔ قیمت',
    );
    expect(live.getByText(outsideStaleFile).nextElementSibling?.textContent).toBe(
      'مدیریت موجودی انبار',
    );
    expect(live.getByRole('listitem')).toHaveTextContent(rfqPrerequisite);

    const inventory = visitDifference('مدیریت موجودی انبار', staleDraft());
    expect(inventory).toBeChecked();
    fireEvent.click(inventory);
    returnToStaleDraft();
    expect(live.queryByRole('link', { name: 'مدیریت موجودی انبار' })).toBeNull();
    toggle('سفارش مستقیم قطعات');
    expect(getPlan()).toBeNull();
    expect(live.queryByText(outsideStaleFile)).toBeNull();
    expect(live.getByText(missingFromStaleDraft).nextElementSibling?.textContent).toBe(
      'سفارش مستقیم قطعات، استعلام محرمانهٔ قیمت',
    );
    fireEvent.click(visitDifference('استعلام محرمانهٔ قیمت', staleDraft()));
    returnToStaleDraft();
    fireEvent.click(visitDifference('سفارش مستقیم قطعات', staleDraft()));
    returnToStaleDraft();
    expect(live.queryByRole('term')).toBeNull();
    expect(live.getByRole('listitem')).toHaveTextContent(rfqPrerequisite);
    expect(live.getByRole('link')).toHaveAccessibleName('تجمیع تقاضاها');
    expect(visitDifference('تجمیع تقاضاها', staleDraft())).not.toBeChecked();
    expect(checkedModules()).toEqual(['سفارش مستقیم قطعات', 'استعلام محرمانهٔ قیمت']);
    expect(completion()).toHaveTextContent('تجمیع تقاضاها');
    expect(staleDraft()).not.toHaveTextContent(staleDraftMatch);
    expectReadOnlyFile();
    expectNoCorrection();
    expect(getPlan()).toBeNull();

    completeDraft();
    returnToStaleDraft();
    expect(staleDraft()).toHaveTextContent(staleDraftMatch);
    expect(staleDraft()).toHaveTextContent('فایل همچنان قابل اعمال نیست');
    expect(live.queryByRole('listitem')).toBeNull();
    expect(live.queryByRole('link')).toBeNull();
    expect(fileReview().getByRole('alert')).toHaveTextContent(rfqPrerequisite);
    expectReadOnlyFile();
    expect(JSON.parse(download())).toEqual({
      ...plan,
      source: createHash('sha256')
        .update(JSON.stringify([provinceId, ['inventory']]))
        .digest('hex'),
      modules: targetModules,
    });

    fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
    expect(within(staleDraft()).getByRole('listitem')).toHaveTextContent(rfqPrerequisite);
    expect(visitDifference('تجمیع تقاضاها', staleDraft())).not.toBeChecked();
    expect(getPlan()).toBeNull();
    fireEvent.click(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' }));
    expect(picker()).toHaveFocus();
    expectNoStaleNavigation();
    expect(checkedModules()).toEqual(['سفارش مستقیم قطعات', 'استعلام محرمانهٔ قیمت']);
    expect(getPlan()).toBeNull();
    completeDraft();
    expect(fileReview().queryByRole('alert')).toBeNull();
    expectNoStaleNavigation();
  });
});

it('compares checked modules until removal is confirmed and keeps the file through undo only until reset', async () => {
  boot(['procurement', 'rfq']);
  pick(file(JSON.stringify({ ...plan, modules: ['parts', 'rfq'] })));
  await fileReview().findByRole('alert');
  toggle('سفارش مستقیم قطعات');
  const draft = download();
  expect(JSON.parse(draft).modules).toEqual(targetModules);
  toggle('تجمیع تقاضاها');
  expect(staleDraft()).toHaveTextContent(staleDraftMatch);
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'انصراف' }));
  expect(download()).toBe(draft);
  expect(staleDraft()).toHaveTextContent(staleDraftMatch);

  toggle('تجمیع تقاضاها');
  fireEvent.click(confirmRemoval());
  expect(
    within(staleDraft()).getByText(missingFromStaleDraft).nextElementSibling?.textContent,
  ).toBe('استعلام محرمانهٔ قیمت');
  expect(within(staleDraft()).getByRole('listitem')).toHaveTextContent(rfqPrerequisite);
  expect(JSON.parse(download()).modules).toEqual(['parts']);
  expect(visitDifference('استعلام محرمانهٔ قیمت', staleDraft())).not.toBeChecked();
  restoreRemoval();
  expect(staleDraft()).toHaveTextContent(staleDraftMatch);
  expect(within(staleDraft()).queryByRole('link')).toBeNull();
  expectReadOnlyFile();
  expect(download()).toBe(draft);
  reset();
  expectNoStaleNavigation();
  restoreReset();
  expect(download()).toBe(draft);
  expectNoStaleNavigation();
});

it('waits for dependent removal before updating the stale links and restores them on undo', async () => {
  boot(['procurement', 'rfq']);
  pick(file(raw));
  await fileReview().findByRole('alert');
  fireEvent.click(visitDifference('سفارش مستقیم قطعات', staleDraft()));
  returnToStaleDraft();
  const draft = download();
  const grouped = visitDifference('تجمیع تقاضاها', staleDraft());
  fireEvent.click(grouped);
  expect(grouped).toBeChecked();
  expect(staleDraft()).toHaveTextContent(outsideStaleFile);
  expect(within(staleDraft()).queryByRole('link')).toBeNull();
  expect(getPlan()).toBeNull();
  fireEvent.click(confirmRemoval());
  returnToStaleDraft();
  expect(staleDraft()).toHaveTextContent(staleDraftMatch);
  expect(within(staleDraft()).queryByRole('link')).toBeNull();
  expect(checkedModules()).toEqual(['سفارش مستقیم قطعات']);
  restoreRemoval();
  expect(download()).toBe(draft);
  expect(within(staleDraft()).getAllByRole('link')).toHaveLength(2);
  expect(visitDifference('استعلام محرمانهٔ قیمت', staleDraft())).toBeChecked();
});

it('keeps new transitive prerequisites separate from the modules in a stale file', async () => {
  openTransitivePlanner();
  pick(
    file(JSON.stringify({ ...plan, source: evidence.targetDigest, modules: ['inventory', 'rfq'] })),
  );
  const warning = within(await fileReview().findByRole('alert'));
  expect(warning.getByText(inactiveInFile).nextElementSibling?.textContent).toBe('اول، دوم');
  expect(warning.getByText(activeOutsideFile).nextElementSibling?.textContent).toBe('مستقل');
  expect(warning.getByText('پیش‌نیازهای فعلی که در فایل نیستند')).toBeInTheDocument();
  expect(warning.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    'پایه برای میانی',
    'میانی برای اول و دوم',
  ]);
  expectReadOnlyFile();
  expectNoCorrection();
  expect(checkedModules()).toEqual(['مستقل']);
  expect(getPlan()).toBeNull();
  expect(within(staleDraft()).getAllByRole('link')).toHaveLength(5);
  fireEvent.click(visitDifference('پایه', staleDraft()));
  returnToStaleDraft();
  expect(within(staleDraft()).getByRole('listitem')).toHaveTextContent('میانی برای اول و دوم');
  expect(staleDraft()).not.toHaveTextContent('پایه');
  fireEvent.click(visitDifference('میانی', staleDraft()));
  returnToStaleDraft();
  expect(within(staleDraft()).queryByRole('listitem')).toBeNull();
  expect(within(staleDraft()).getAllByRole('link')).toHaveLength(3);
  expect(warning.getAllByRole('listitem')).toHaveLength(2);
  expectReadOnlyFile();
});

it('drops stale navigation on a new read, ignores an older result and clears links on close', async () => {
  boot(['inventory']);
  toggle('پاداش‌ها');
  const draft = download();
  pick(file(raw));
  await fileReview().findByRole('alert');
  visitDifference('سفارش مستقیم قطعات', staleDraft());
  const finish = pickPendingFile(raw);
  expectNoStaleNavigation();
  pick(file(incomplete));
  await fileReview().findByRole('alert');
  expect(screen.queryByRole('link', { name: backToStaleDraft })).toBeNull();
  visitDifference('تجمیع تقاضاها', staleDraft());
  await act(finish);
  returnToStaleDraft();
  expect(within(staleDraft()).queryByRole('link', { name: 'سفارش مستقیم قطعات' })).toBeNull();
  visitDifference('استعلام محرمانهٔ قیمت', staleDraft());
  fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expectNoStaleNavigation();
  expect(download()).toBe(draft);
});

it.each([
  ['unknown module', JSON.stringify({ ...plan, modules: ['parts', 'private-value'] })],
  ['duplicate field', raw.replace('"modules":', '"modules":["private-value"],"modules":')],
  ['unsorted modules', JSON.stringify({ ...plan, modules: ['rfq', 'procurement'] })],
  ['mixed formats', JSON.stringify({ ...plan, targetDigest: evidence.targetDigest })],
])('clears a stale comparison on malformed import with %s', async (_, contents) => {
  const { container } = boot(['inventory']);
  toggle('پاداش‌ها');
  const draft = download();
  pick(file(raw));
  expect(await fileReview().findByText(inactiveInFile)).toBeInTheDocument();
  visitDifference('سفارش مستقیم قطعات', staleDraft());
  pick(file(contents));
  expect(await fileReview().findByRole('alert')).toHaveTextContent('فایل طرح معتبر نیست');
  expectNoStaleNavigation();
  expect(fileReview().queryByRole('term')).toBeNull();
  expect(container.innerHTML).not.toContain('private');
  expect(container.innerHTML).not.toContain(plan.source);
  expectReadOnlyFile();
  expect(download()).toBe(draft);
});

it.each([
  ['visible', 'province'],
  ['pending', 'province'],
  ['visible', 'modules'],
  ['pending', 'modules'],
  ['visible', 'organization'],
  ['pending', 'organization'],
])('drops a %s stale comparison when the %s changes', async (state, boundary) => {
  // The platform shell is keyed by actingScope, as verified in page.spec.tsx.
  const scope = 'organization:ORG-TEST-A';
  jest
    .mocked(provinceProfile)
    .mockReturnValue(parseProvinceProfile({ provinceId, modules: ['inventory'] }));
  const { rerender } = render(<ProvinceConfiguration key={scope} />);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  toggle('پاداش‌ها');
  const finish = pickPendingFile(raw);
  if (state === 'visible') {
    await act(finish);
    expect(fileReview().getByText(inactiveInFile)).toBeInTheDocument();
    fireEvent.click(visitDifference('سفارش مستقیم قطعات', staleDraft()));
    expect(staleDraft()).toHaveTextContent(outsideStaleFile);
    expect(staleDraft()).not.toHaveTextContent(missingFromStaleDraft);
    expect(screen.getByRole('link', { name: backToStaleDraft })).toBeInTheDocument();
  }
  if (boundary === 'province') {
    jest
      .mocked(provinceProfile)
      .mockReturnValue(
        parseProvinceProfile({ provinceId: 'other-province', modules: ['inventory'] }),
      );
  } else if (boundary === 'modules') {
    jest
      .mocked(provinceProfile)
      .mockReturnValue(parseProvinceProfile({ provinceId, modules: ['parts'] }));
  }
  rerender(
    <ProvinceConfiguration key={boundary === 'organization' ? 'organization:ORG-TEST-B' : scope} />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  if (state === 'pending') await act(finish);
  expect(fileReview().queryByRole('alert')).toBeNull();
  expectNoStaleNavigation();
  expect(fileReview().queryByRole('term')).toBeNull();
  expect(fileReview().queryByRole('button')).toBeNull();
  if (boundary === 'modules') expect(checkedModules()).toEqual(['سفارش مستقیم قطعات']);
  else expect(checkedModules()).toEqual(['مدیریت موجودی انبار']);
  expect(getPlan()).toBeNull();
});

function expectProjectedVisibility(profile: string, insurance: boolean): void {
  withDeploymentGates(profile, (gates) => {
    expect(gates.provincePageEnabled('/insurance')).toBe(insurance);
    expect(gates.provincePageEnabled('/assets/asset-1/insurance-policies')).toBe(insurance);
    expect(gates.provinceApiEnabled('/v1/assets/asset-1/insurance-policies')).toBe(insurance);
    for (const [path] of insuranceOperations) {
      expect(gates.provinceApiEnabled(path)).toBe(insurance);
    }
    expect(gates.provinceApiEnabled('/v1/assets/asset-1')).toBe(true);
    expect(gates.provinceApiEnabled('/v1/orders')).toBe(true);
    expect(gates.provinceApiEnabled('/v1/aggregations')).toBe(true);
    expect(gates.provinceApiEnabled('/v1/rfqs')).toBe(true);
    expect(gates.provinceApiEnabled('/v1/warehouses')).toBe(false);
    expect(gates.provincePageEnabled('/orders')).toBe(true);
    expect(gates.provincePageEnabled('/procurement/discovery')).toBe(true);
    expect(gates.provincePageEnabled('/procurement/discovery?view=buyer')).toBe(true);
    expect(gates.provincePageEnabled('/inventory')).toBe(false);
    expect(gates.transactionScope()).toEqual({
      types: ['WALLET_TOP_UP', 'MARKETPLACE_ORDER', 'PROCUREMENT_ORDER'],
      lines: ['PARTS', 'PROCUREMENT', ...(insurance ? ['INSURANCE'] : [])],
    });
  });
}

// Provision each CLI case in its own hook. Spawning the three manifest
// processes must not consume the time budget for interactions and readback.
function provisionPlannerBackup(env: { RASTA_PROVINCE_PROFILE: string }) {
  let root: string | undefined;
  let current: { services: string[]; databaseSettings: unknown };
  let source: Record<string, string>;
  beforeAll(async () => {
    await expectLocalOnly(async () => {
      current = JSON.parse(runPlannerCli([bundlePlan], Buffer.alloc(0), env));
      root = mkdtempSync(join(webRoot, '.synthetic-planner-'));
      source = { ...env, ...syntheticBackup(root, current.services, env) };
    });
  });
  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });
  return () => ({ env, current, source });
}

describe.each([
  { insurance: true, warning: 'ماژول‌های مقصد که فعال نیستند' },
  { insurance: false, warning: 'ماژول‌های فعال خارج از طرح' },
])(
  'projects the planner download through the CLI with insurance=$insurance',
  ({ insurance, warning }) => {
    const insured: ProvinceModule[] = ['insurance', ...targetModules];
    const modules = insurance ? targetModules : insured;
    const prepared = provisionPlannerBackup({
      RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId, modules }),
    });
    it('confirms only the projected profile and refuses a foreign source', async () => {
      const { current, source } = prepared();
      const { rerender, container } = boot(modules);
      await expectLocalOnly(async () => {
        toggle('بیمه');
        expect(getPlan()).not.toHaveAttribute('href');
        const input = Buffer.from(download(), 'utf8');
        const forward = { ...source, RASTA_PROVINCE_CHANGE_OUTPUT: 'forward' };
        const foreign = { provinceId: 'other-test-province', modules };
        runPlannerCli(
          [changePlan],
          input,
          { ...forward, RASTA_PROVINCE_PROFILE: JSON.stringify(foreign) },
          'The proposal does not match this deployment selection.',
        );
        const profile = runPlannerCli([changePlan], input, forward);
        const proof = runPlannerCli([changePlan], input, {
          ...source,
          RASTA_PROVINCE_CHANGE_OUTPUT: 'evidence',
        });
        const active = { RASTA_PROVINCE_PROFILE: profile };
        const projected = loadProvinceProfile(active);
        expect(projected).toEqual({ provinceId, modules: insurance ? insured : targetModules });
        expect(JSON.parse(runPlannerCli([bundlePlan], Buffer.alloc(0), active))).toEqual({
          modules: projected.modules,
          services: current.services,
          databaseSettings: current.databaseSettings,
          ...(insurance ? { notificationAssetSetting: 'ASSET_SERVICE_URL' } : {}),
        });
        expectProjectedVisibility(profile, insurance);

        // Matching the draft alone must never confirm activation.
        pick(file(proof));
        const alert = within(await fileReview().findByRole('alert'));
        expect(alert.getByText(warning).parentElement).toHaveTextContent('بیمه');
        expect(fileReview().queryByRole('status')).toBeNull();
        expect(draftEvidence()).toHaveTextContent(draftMatch);
        expect(download()).toBe(input.toString('utf8'));

        jest.mocked(provinceProfile).mockReturnValue(projected);
        rerender(<ProvinceConfiguration />);
        fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
        expect(checkedModules()).toEqual([
          'سفارش مستقیم قطعات',
          'تجمیع تقاضاها',
          'استعلام محرمانهٔ قیمت',
          ...(insurance ? ['بیمه'] : []),
        ]);
        pick(file(proof));
        expect(await fileReview().findByText(matchTitle)).toBeInTheDocument();
        expect(fileReview().getByRole('status')).toHaveTextContent('سلامت سرویس‌ها بررسی نشده است');
        expect(getPlan()).toBeNull();
        expect(container.innerHTML).not.toContain(provinceId);
        expect(container.innerHTML).not.toContain(JSON.parse(proof).targetDigest);
      });
    });
  },
);

// Portal and gateway restart tests consume these same CLI outputs independently.
describe.each([
  { target: 'withoutRfq', disable: ['rfq'], retireCandidates: [] },
  { target: 'withoutParts', disable: ['parts'], retireCandidates: ['marketplace'] },
  { target: 'partsOnly', disable: ['procurement', 'rfq'], retireCandidates: ['procurement'] },
] as const)(
  'exports $target and confirms removal only after a selective restart',
  ({ target, disable, retireCandidates }) => {
    const labels = {
      parts: 'سفارش مستقیم قطعات',
      procurement: 'تجمیع تقاضاها',
      rfq: 'استعلام محرمانهٔ قیمت',
    };
    const prepared = provisionPlannerBackup({
      RASTA_PROVINCE_PROFILE: JSON.stringify(activation.source),
    });
    it('checks the affected services and the restarted selection', async () => {
      const { env, source } = prepared();
      const { rerender, container } = boot(targetModules);
      await expectLocalOnly(async () => {
        // Remove dependent RFQ before grouped demands.
        for (const module of [...disable].reverse()) toggle(labels[module]);
        const input = Buffer.from(download(), 'utf8');
        expect(JSON.parse(runPlannerCli([changePlan], input, env))).toMatchObject({
          kind: 'change-preview',
          enable: [],
          disable,
          start: [],
          retireCandidates,
          rollbackBackup: 'unchecked',
          target: { modules: activation[target].modules },
        });
        const profile = runPlannerCli([changePlan], input, {
          ...source,
          RASTA_PROVINCE_CHANGE_OUTPUT: 'forward',
        });
        expect(profile).toBe(JSON.stringify(activation[target]) + '\n');
        const proof = runPlannerCli([changePlan], input, {
          ...source,
          RASTA_PROVINCE_CHANGE_OUTPUT: 'evidence',
        });
        pick(file(proof));
        const alert = within(await fileReview().findByRole('alert'));
        const mismatch = alert.getByText('ماژول‌های فعال خارج از طرح').parentElement;
        for (const module of disable) expect(mismatch).toHaveTextContent(labels[module]);
        expect(fileReview().queryByRole('status')).toBeNull();
        expect(draftEvidence()).toHaveTextContent(draftMatch);
        expect(download()).toBe(input.toString('utf8'));

        const active = { RASTA_PROVINCE_PROFILE: profile };
        runPlannerCli(
          [changePlan],
          input,
          active,
          'The proposal does not match this deployment selection.',
        );
        const projected = loadProvinceProfile(active);
        jest.mocked(provinceProfile).mockReturnValue(projected);
        rerender(<ProvinceConfiguration />);
        fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
        expect(checkedModules()).toEqual(
          Object.entries(labels).flatMap(([module, label]) =>
            activation[target].modules.includes(module) ? [label] : [],
          ),
        );
        pick(file(proof));
        expect(await fileReview().findByText(matchTitle)).toBeInTheDocument();
        expect(fileReview().getByRole('status')).toHaveTextContent('سلامت سرویس‌ها بررسی نشده است');
        expect(getPlan()).toBeNull();
        expect(container.innerHTML).not.toContain(provinceId);
        expect(container.innerHTML).not.toContain(JSON.parse(proof).targetDigest);
      });
    });
  },
);

it('verifies selective activation against the active web profile without replacing a different draft', async () => {
  const { container } = boot(['rfq', 'parts', 'procurement']);
  toggle('مدیریت موجودی انبار');
  const draft = download();
  expect(JSON.parse(draft).modules).toEqual(['inventory', ...targetModules]);
  pick(file(exportedEvidence));
  expect(await fileReview().findByText(matchTitle)).toBeInTheDocument();
  expect(fileReview().getByRole('status')).toHaveTextContent('سلامت سرویس‌ها بررسی نشده است');
  expect(draftEvidence()).toHaveTextContent(outsideTarget);
  expect(draftEvidence()).toHaveTextContent('مدیریت موجودی انبار');
  expect(draftEvidence()).not.toHaveTextContent(missingFromDraft);
  expect(fileReview().getAllByRole('button')).toHaveLength(1);
  expect(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' })).toBeEnabled();
  expect(fileReview().queryByText(/private-file-name|[0-9a-f]{64}/)).toBeNull();
  expect(download()).toBe(draft);
  expect(undo()).toBeNull();
  expect(await axe(container)).toHaveNoViolations();
});

it('clears a successful check when the province changes and rejects the same modules elsewhere', async () => {
  const { rerender, container } = boot(targetModules);
  pick(file(exportedEvidence));
  expect(await screen.findByText(matchTitle)).toBeInTheDocument();
  toggle('مدیریت موجودی انبار');
  visitDifference('مدیریت موجودی انبار');
  expect(screen.getByRole('link', { name: backToEvidence })).toBeInTheDocument();
  const other = { provinceId: 'private-other-province', modules: targetModules };
  jest.mocked(provinceProfile).mockReturnValue(parseProvinceProfile(other));
  rerender(<ProvinceConfiguration />);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expect(screen.queryByText(matchTitle)).toBeNull();
  expect(fileReview().queryByRole('region', { name: draftEvidenceTitle })).toBeNull();
  expect(screen.queryByRole('link', { name: backToEvidence })).toBeNull();
  pick(file(exportedEvidence));
  expect(await fileReview().findByRole('alert')).toHaveTextContent('اثر انگشت مقصد متفاوت است');
  expect(fileReview().queryByRole('status')).toBeNull();
  expect(draftEvidence()).toHaveTextContent(draftMatch);
  expect(draftEvidence()).toHaveTextContent('اثر انگشت مقصد یا فعال شدن ماژول‌ها را تأیید نمی‌کند');
  for (const value of [other.provinceId, provinceId, evidence.targetDigest, 'private-file-name']) {
    expect(container.innerHTML).not.toContain(value);
  }
  expect(preview()).toBeNull();
  expect(getPlan()).toBeNull();
  toggle('مدیریت موجودی انبار');
  expect(draftEvidence()).toHaveTextContent(outsideTarget);
  expect(fileReview().queryByRole('link')).toBeNull();
  toggle('استعلام محرمانهٔ قیمت');
  expect(draftEvidence()).toHaveTextContent(missingFromDraft);
  expect(screen.queryByLabelText(targetLabel)).toBeNull();
  expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
});

it('flags a missing RFQ and an extra active module even when the draft matches the target', async () => {
  boot(['parts', 'procurement', 'inventory']);
  toggle('مدیریت موجودی انبار');
  toggle('استعلام محرمانهٔ قیمت');
  const draft = download();
  expect(JSON.parse(draft).modules).toEqual(targetModules);
  pick(file(exportedEvidence));
  const warning = within(await fileReview().findByRole('alert'));
  expect(warning.getByText('ماژول‌های مقصد که فعال نیستند').parentElement).toHaveTextContent(
    'استعلام محرمانهٔ قیمت',
  );
  expect(warning.getByText('ماژول‌های فعال خارج از طرح').parentElement).toHaveTextContent(
    'مدیریت موجودی انبار',
  );
  expect(draftEvidence()).toHaveTextContent(draftMatch);
  expect(draftEvidence()).not.toHaveTextContent(missingFromDraft);
  expect(draftEvidence()).not.toHaveTextContent(outsideTarget);
  expect(fileReview().queryByRole('link')).toBeNull();
  expect(screen.queryByText(matchTitle)).toBeNull();
  expect(preview()).toBeNull();
  expectNoCorrection();
  expect(download()).toBe(draft);
});

it('compares both directions against the live draft without applying target evidence', async () => {
  boot(['parts']);
  toggle('تجمیع تقاضاها');
  toggle('مدیریت موجودی انبار');
  const draft = download();
  const before = checkedModules();
  pick(file(exportedEvidence));
  const warning = await fileReview().findByRole('alert');
  expect(warning).toHaveTextContent('تجمیع تقاضاها، استعلام محرمانهٔ قیمت');
  const diff = within(draftEvidence());
  expect(diff.getByText(missingFromDraft).nextElementSibling?.textContent).toBe(
    'استعلام محرمانهٔ قیمت',
  );
  expect(diff.getByText(outsideTarget).nextElementSibling?.textContent).toBe('مدیریت موجودی انبار');
  expect(checkedModules()).toEqual(before);
  expect(download()).toBe(draft);
  expect(fileReview().getAllByRole('button')).toHaveLength(1);
  expect(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' })).toBeEnabled();
  expect(undo()).toBeNull();

  toggle('استعلام محرمانهٔ قیمت');
  toggle('مدیریت موجودی انبار');
  expect(draftEvidence()).toHaveTextContent(draftMatch);
  expect(draftEvidence()).not.toHaveTextContent(outsideTarget);
  toggle('سفارش مستقیم قطعات');
  expect(draftEvidence()).not.toHaveTextContent(draftMatch);
  expect(within(draftEvidence()).getByText(missingFromDraft).nextElementSibling?.textContent).toBe(
    'سفارش مستقیم قطعات',
  );
  expect(fileReview().getByRole('alert')).toBe(warning);
  expect(screen.queryByText(matchTitle)).toBeNull();
});

it('visits each missing and extra draft control locally without changing an import or its undo', async () => {
  boot(['insurance']);
  const draft = JSON.stringify({ ...plan, modules: ['inventory'] });
  await applyFile(draft);
  const before = window.location.href;
  await expectLocalOnly(async () => {
    pick(file(exportedEvidence));
    const warning = await fileReview().findByRole('alert');
    expect(within(warning).queryByRole('link')).toBeNull();
    const names = [
      'سفارش مستقیم قطعات',
      'تجمیع تقاضاها',
      'استعلام محرمانهٔ قیمت',
      'مدیریت موجودی انبار',
    ];
    expect(within(draftEvidence()).getAllByRole('link')).toHaveLength(names.length);
    for (const name of names) {
      visitDifference(name);
      expect(checkedModules()).toEqual(['مدیریت موجودی انبار']);
      expect(download()).toBe(draft);
      expect(undo()).toBeEnabled();
      returnToEvidence();
      expect(window.location.href).toBe(before);
    }
    fireEvent.click(screen.getByRole('button', { name: undoName }));
    expect(checkedModules()).toEqual(['بیمه']);
    expect(getPlan()).toBeNull();
    expect(undo()).toBeNull();
    expect(within(draftEvidence()).queryByRole('link', { name: 'مدیریت موجودی انبار' })).toBeNull();
    expect(visitDifference('بیمه')).toBeChecked();
  });
});

it('recomputes evidence links after manual RFQ correction, prerequisite completion and undo', async () => {
  boot(targetModules);
  toggle('استعلام محرمانهٔ قیمت');
  toggle('تجمیع تقاضاها');
  toggle('مدیریت موجودی انبار');
  pick(file(exportedEvidence));
  await fileReview().findByText(matchTitle);
  const rfq = visitDifference('استعلام محرمانهٔ قیمت');
  expect(rfq).not.toBeChecked();
  fireEvent.click(rfq);
  expect(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' })).not.toBeChecked();
  expect(within(draftEvidence()).queryByRole('link')).toBeNull();
  expect(getPlan()).toBeNull();
  completeDraft();
  returnToEvidence();
  expect(draftEvidence()).not.toHaveTextContent(missingFromDraft);
  expect(visitDifference('مدیریت موجودی انبار')).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
  expect(within(draftEvidence()).queryByRole('link')).toBeNull();
  expect(getPlan()).toBeNull();
  toggle('تجمیع تقاضاها');
  fireEvent.click(visitDifference('مدیریت موجودی انبار'));
  returnToEvidence();
  expect(draftEvidence()).toHaveTextContent(draftMatch);
  expect(within(draftEvidence()).queryByRole('link')).toBeNull();
  expect(getPlan()).toBeNull();
});

it('keeps imported evidence read-only when completing a manually selected module', async () => {
  boot(['insurance']);
  await expectLocalOnly(async () => {
    pick(file(exportedEvidence));
    const mismatch = await fileReview().findByRole('alert');
    expect(checkedModules()).toEqual(['بیمه']);
    expectNoModuleCompletion();
    expect(getPlan()).toBeNull();
    toggle('استعلام محرمانهٔ قیمت');
    fireEvent.click(completionFor('استعلام محرمانهٔ قیمت'));
    expect(JSON.parse(download())).toEqual({
      ...plan,
      modules: ['insurance', 'procurement', 'rfq'],
    });
    expect(checkedModules()).toEqual(['تجمیع تقاضاها', 'استعلام محرمانهٔ قیمت', 'بیمه']);
    expect(
      within(draftEvidence()).getByText(missingFromDraft).nextElementSibling,
    ).toHaveTextContent(/^سفارش مستقیم قطعات$/);
    expect(mismatch).toBeInTheDocument();
    expect(fileReview().getAllByRole('button')).toEqual([
      fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
    expect(checkedModules()).toEqual(['استعلام محرمانهٔ قیمت', 'بیمه']);
    expect(getPlan()).toBeNull();
  });
});

it('keeps the return path through removal confirmation and restores only current differences on undo', async () => {
  const { container } = boot(targetModules);
  toggle('مدیریت موجودی انبار');
  toggle('حمل مرجوعی قطعات');
  const draft = download();
  pick(file(exportedEvidence));
  await fileReview().findByText(matchTitle);
  const inventory = visitDifference('مدیریت موجودی انبار');
  expect(download()).toBe(draft);
  expect(await axe(container)).toHaveNoViolations();
  fireEvent.click(inventory);
  expect(inventory).toBeChecked();
  returnToEvidence();
  expect(draftEvidence()).toHaveTextContent('حذف از پیش‌نویس را تأیید یا لغو کنید');
  expect(within(draftEvidence()).queryByRole('link')).toBeNull();
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'انصراف' }));
  expect(inventory).toHaveFocus();
  expect(download()).toBe(draft);
  fireEvent.click(inventory);
  fireEvent.click(confirmRemoval());
  returnToEvidence();
  expect(draftEvidence()).toHaveTextContent(draftMatch);
  expect(inventory).not.toBeChecked();
  restoreRemoval();
  expect(download()).toBe(draft);
  expect(visitDifference('حمل مرجوعی قطعات')).toBeChecked();
  reset();
  restoreReset();
  expect(download()).toBe(draft);
  expect(screen.queryByRole('link', { name: backToEvidence })).toBeNull();
  expect(fileReview().queryByRole('region', { name: draftEvidenceTitle })).toBeNull();
});

it('drops navigation immediately on a new read and cannot restore it from an obsolete result', async () => {
  boot(targetModules);
  toggle('بیمه');
  const draft = download();
  pick(file(exportedEvidence));
  await fileReview().findByText(matchTitle);
  visitDifference('بیمه');
  const finish = pickPendingFile(exportedEvidence);
  expect(screen.queryByRole('link', { name: backToEvidence })).toBeNull();
  expect(fileReview().queryByRole('link')).toBeNull();
  pick(file(JSON.stringify({ ...evidence, modules: ['rfq'] })));
  expect(await fileReview().findByRole('alert')).toHaveTextContent('فایل طرح معتبر نیست');
  await act(finish);
  expect(fileReview().queryByRole('link')).toBeNull();
  expect(screen.queryByRole('link', { name: backToEvidence })).toBeNull();
  expect(download()).toBe(draft);
});

it('withholds the draft comparison for empty or incomplete selections even across a pending read', async () => {
  boot(['parts']);
  const finish = pickPendingFile(exportedEvidence);
  toggle('سفارش مستقیم قطعات');
  await act(finish);
  expect(draftEvidence()).toHaveTextContent('برای مقایسه، دست‌کم یک ماژول');
  expect(draftEvidence()).not.toHaveTextContent(missingFromDraft);
  expect(getPlan()).toBeNull();

  toggle('سفارش مستقیم قطعات');
  toggle('استعلام محرمانهٔ قیمت');
  // Adding the missing prerequisite would match the target, but the operator has not selected it.
  expect(draftEvidence()).toHaveTextContent('برای مقایسه، دست‌کم یک ماژول');
  expect(draftEvidence()).not.toHaveTextContent(draftMatch);
  expect(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' })).not.toBeChecked();
  expect(getPlan()).toBeNull();
  toggle('تجمیع تقاضاها');
  expect(draftEvidence()).toHaveTextContent(draftMatch);
  expect(JSON.parse(download()).modules).toEqual(targetModules);
  expect(screen.queryByText(matchTitle)).toBeNull();
  pick(file(JSON.stringify({ ...evidence, targetDigest: 'invalid' })));
  expect(await fileReview().findByRole('alert')).toHaveTextContent('فایل طرح معتبر نیست');
  expect(fileReview().queryByRole('region', { name: draftEvidenceTitle })).toBeNull();
  expect(JSON.parse(download()).modules).toEqual(targetModules);
});

it('rejects a stale module list even with the active digest and ignores a late matching read', async () => {
  boot(targetModules);
  const finish = pickPendingFile(exportedEvidence);
  pick(file(JSON.stringify({ ...evidence, modules: ['parts', 'procurement'] })));
  const warning = await fileReview().findByRole('alert');
  expect(warning).toHaveTextContent('استعلام محرمانهٔ قیمت');
  await act(finish);
  expect(fileReview().getByRole('alert')).toBe(warning);
  expect(draftEvidence()).toHaveTextContent(outsideTarget);
  expect(fileReview().queryByRole('link')).toBeNull();
  expect(screen.queryByText(matchTitle)).toBeNull();
  expect(preview()).toBeNull();
  expect(getPlan()).toBeNull();
  toggle('استعلام محرمانهٔ قیمت');
  toggle('تجمیع تقاضاها');
  expect(draftEvidence()).toHaveTextContent(missingFromDraft);
  expect(screen.queryByLabelText(targetLabel)).toBeNull();
  expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
});

it.each([
  ['incomplete dependencies', JSON.stringify({ ...evidence, modules: ['rfq'] })],
  ['unknown module', JSON.stringify({ ...evidence, modules: ['private-value'] })],
  ['duplicate module', JSON.stringify({ ...evidence, modules: [...targetModules, 'rfq'] })],
  ['unordered modules', JSON.stringify({ ...evidence, modules: [...targetModules].reverse() })],
  ['duplicate field', exportedEvidence.replace('{', '{"modules":[],')],
  ['mixed proposal', JSON.stringify({ ...evidence, source: plan.source })],
  ['invalid digest', JSON.stringify({ ...evidence, targetDigest: 'private-value' })],
])('never imports, repairs or echoes invalid target evidence with %s', async (_, contents) => {
  const { container } = boot(targetModules);
  pick(file(contents));
  expect(await fileReview().findByRole('alert')).toHaveTextContent('فایل طرح معتبر نیست');
  expect(container.innerHTML).not.toContain('private-value');
  expect(fileReview().queryByRole('region', { name: draftEvidenceTitle })).toBeNull();
  expect(screen.queryByLabelText(targetLabel)).toBeNull();
  expect(screen.queryByRole('button', { name: previewAll })).toBeNull();
  expectNoCorrection();
  expect(preview()).toBeNull();
  expect(getPlan()).toBeNull();
});

it('previews disjoint file additions locally and restores the exact unsaved draft without activation', async () => {
  const { container } = boot(['insurance']);
  toggle('بیمه');
  toggle('سفارش مستقیم قطعات');
  const draft = download();
  expect(draft).toBe(raw);
  await expectLocalOnly(async () => {
    pick(file(JSON.stringify({ ...plan, modules: ['procurement', 'rfq'] })));
    const region = await previewAdditions();
    expect(region).toHaveFocus();
    const diff = within(region);
    expect(diff.getByText('افزودن به پیش‌نویس').nextElementSibling).toHaveTextContent(
      /^تجمیع تقاضاها، استعلام محرمانهٔ قیمت$/,
    );
    expect(
      diff.getByText('انتخاب‌های خارج از فایل که حفظ می‌شوند').nextElementSibling,
    ).toHaveTextContent(/^سفارش مستقیم قطعات$/);
    expect(diff.getByText('فعال‌سازی').nextElementSibling).toHaveTextContent(
      /^سفارش مستقیم قطعات، تجمیع تقاضاها، استعلام محرمانهٔ قیمت$/,
    );
    expect(diff.getByText('سرویس‌های موردنیاز جدید').nextElementSibling).toHaveTextContent(
      'بازارگاه',
    );
    expect(diff.queryByRole('button', { name: replaceName })).toBeNull();
    expect(checkedModules()).toEqual(['سفارش مستقیم قطعات']);
    expect(download()).toBe(draft);
    expect(undo()).toBeNull();
    expect(container.innerHTML).not.toContain('private-file-name');
    expect(await axe(container)).toHaveNoViolations();

    confirmAdditions();
    expectNoAdditions();
    expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
    expect(download()).toBe(JSON.stringify({ ...plan, modules: targetModules }));
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    expect(screen.getByText('فعال').closest('li')).toContainElement(screen.getByText('بیمه'));
    for (const label of ['سفارش مستقیم قطعات', 'تجمیع تقاضاها', 'استعلام محرمانهٔ قیمت']) {
      expect(screen.getByText(label).closest('li')).toHaveTextContent('غیرفعال');
    }
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    fireEvent.click(screen.getByRole('button', { name: undoName }));
    expect(download()).toBe(draft);
    expect(checkedModules()).toEqual(['سفارش مستقیم قطعات']);
    expect(undo()).toBeNull();
  });
});

it('adds only the chosen RFQ and its prerequisite, exports canonically and undoes without activation', async () => {
  const { container } = boot(['insurance']);
  toggle('مدیریت موجودی انبار');
  const before = download();
  await expectLocalOnly(async () => {
    pick(file(JSON.stringify({ ...plan, modules: ['inventory', ...targetModules] })));
    const region = await selectAdditions();
    const diff = within(region);
    const apply = diff.getByRole('button', { name: applyAdditionsName });
    expect(apply).toBeDisabled();
    fireEvent.click(apply);
    expect(diff.getAllByRole('checkbox')).toHaveLength(3);
    expect(diff.queryByRole('checkbox', { name: /مدیریت موجودی انبار/ })).toBeNull();
    const rfq = diff.getByRole('checkbox', { name: 'افزودن استعلام محرمانهٔ قیمت از فایل' });
    rfq.focus();
    fireEvent.click(rfq);
    expect(rfq).toHaveFocus();
    expect(rfq).toBeChecked();
    const dependency = diff.getByRole('checkbox', { name: 'افزودن تجمیع تقاضاها از فایل' });
    expect(dependency).toBeChecked();
    expect(dependency).toBeDisabled();
    expect(region).toHaveTextContent(rfqPrerequisite);
    expect(diff.getByText('افزودن به پیش‌نویس').nextElementSibling).toHaveTextContent(
      /^تجمیع تقاضاها، استعلام محرمانهٔ قیمت$/,
    );
    expect(diff.getByText('سرویس‌های موردنیاز جدید').nextElementSibling).not.toHaveTextContent(
      'بازارگاه',
    );
    expect(apply).toBeEnabled();
    expect(download()).toBe(before);
    expect(undo()).toBeNull();
    expect(await axe(container)).toHaveNoViolations();

    confirmAdditions();
    expect(download()).toBe(
      JSON.stringify({ ...plan, modules: ['insurance', 'inventory', 'procurement', 'rfq'] }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    expect(screen.getByText('فعال').closest('li')).toContainElement(screen.getByText('بیمه'));
    expect(screen.getByText('استعلام محرمانهٔ قیمت').closest('li')).toHaveTextContent('غیرفعال');
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    fireEvent.click(screen.getByRole('button', { name: undoName }));
    expect(download()).toBe(before);
    expect(checkedModules()).toEqual(['مدیریت موجودی انبار', 'بیمه']);
    expect(undo()).toBeNull();
  });
});

it('recomputes shared transitive prerequisites on a reviewed repair without changing the draft', async () => {
  openTransitivePlanner();
  pick(file(JSON.stringify({ ...plan, modules: ['inventory', 'rfq'] })));
  const repair = await fileReview().findByRole('button', { name: reviewDependencies });
  expectNoAdditions();
  fireEvent.click(repair);
  const diff = within(await selectAdditions());
  const first = diff.getByRole('checkbox', { name: /اول/ });
  const second = diff.getByRole('checkbox', { name: /دوم/ });
  const base = diff.getByRole('checkbox', { name: /پایه/ });
  fireEvent.click(first);
  fireEvent.click(second);
  expect(diff.getByText('پایه برای میانی')).toBeInTheDocument();
  expect(diff.getByText('میانی برای اول و دوم')).toBeInTheDocument();
  fireEvent.click(first);
  expect(diff.getByText('میانی برای دوم')).toBeInTheDocument();
  expect(base).toBeDisabled();
  fireEvent.click(second);
  expect(base).not.toBeChecked();
  expect(base).toBeEnabled();
  expect(diff.getByRole('button', { name: applyAdditionsName })).toBeDisabled();
  fireEvent.click(base);
  fireEvent.click(first);
  fireEvent.click(first);
  expect(base).toBeChecked();
  expect(diff.getByText('افزودن به پیش‌نویس').nextElementSibling).toHaveTextContent(/^پایه$/);
  fireEvent.click(diff.getByRole('radio', { name: 'افزودن همه' }));
  expect(diff.getByText('افزودن به پیش‌نویس').nextElementSibling).toHaveTextContent(
    /^پایه، میانی، اول، دوم$/,
  );
  expect(checkedModules()).toEqual(['مستقل']);
  expect(getPlan()).toBeNull();
  expect(undo()).toBeNull();
});

it.each([
  ['stale', provinceId, ['inventory']],
  ['foreign', 'another-province', ['insurance']],
] as const)(
  'rejects a %s plan in place of a pending selection and preserves undo',
  async (_, id, active) => {
    boot(['insurance']);
    await applyFile(raw);
    const source = createHash('sha256')
      .update(JSON.stringify([id, active]))
      .digest('hex');
    await expectLocalOnly(async () => {
      pick(file(JSON.stringify({ ...plan, modules: targetModules })));
      const region = await selectAdditions();
      fireEvent.click(within(region).getByRole('checkbox', { name: /استعلام محرمانه/ }));
      pick(file(JSON.stringify({ ...plan, source, modules: targetModules })));
      expect(region).not.toBeInTheDocument();
      expect(await fileReview().findByRole('alert')).toHaveTextContent('قابل اعمال نیست');
      expectReadOnlyFile();
      expectNoAdditions();
      expect(fileReview().queryByRole('radio')).toBeNull();
      expect(fileReview().queryByRole('checkbox')).toBeNull();
      expect(download()).toBe(raw);
      fireEvent.click(screen.getByRole('button', { name: undoName }));
      expect(checkedModules()).toEqual(['بیمه']);
      expect(getPlan()).toBeNull();
    });
  },
);

it('invalidates an additions preview on edits or a new file and cancels without losing undo', async () => {
  boot(['insurance']);
  await applyFile(raw);
  const contents = JSON.stringify({ ...plan, modules: targetModules });
  pick(file(contents));
  const diff = within(await previewAdditions());
  expect(diff.getByText('افزودن به پیش‌نویس').nextElementSibling).toHaveTextContent(
    /^تجمیع تقاضاها، استعلام محرمانهٔ قیمت$/,
  );
  fireEvent.click(diff.getByRole('button', { name: 'انصراف' }));
  expect(picker()).toHaveFocus();
  expect(download()).toBe(raw);
  expect(undo()).toBeEnabled();

  pick(file(contents));
  await previewAdditions();
  toggle('مدیریت موجودی انبار');
  toggle('مدیریت موجودی انبار');
  expect(fileReview().queryByRole('button', { name: applyAdditionsName })).toBeNull();
  await previewAdditions();
  pick(file(JSON.stringify({ ...plan, confirmation: { mode: 'add', draft: ['parts'] } })));
  expect(await fileReview().findByRole('alert')).toHaveTextContent('فایل طرح معتبر نیست');
  expectNoAdditions();
  expect(download()).toBe(raw);
  pick(file(raw));
  expect(await fileReview().findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
  expectNoAdditions();
});

it('preserves an incomplete draft on addition and requires explicit prerequisites before export', async () => {
  boot(['insurance']);
  toggle('بیمه');
  toggle('استعلام محرمانهٔ قیمت');
  pick(file(raw));
  const region = await previewAdditions();
  expect(region).toHaveTextContent(rfqPrerequisite);
  expectNoModuleCompletion();
  expect(getPlan()).toBeNull();
  confirmAdditions();
  expect(checkedModules()).toEqual(['سفارش مستقیم قطعات', 'استعلام محرمانهٔ قیمت']);
  expect(getPlan()).toBeNull();
  expect(completion()).toHaveTextContent(rfqPrerequisite);
  completeDraft();
  expect(download()).toBe(JSON.stringify({ ...plan, modules: targetModules }));
});

it('only adds a repaired file after explicit review and keeps active selections outside it', async () => {
  boot(['insurance']);
  toggle('سفارش مستقیم قطعات');
  const draft = download();
  pick(file(incomplete));
  const correct = await fileReview().findByRole('button', { name: reviewDependencies });
  expectNoAdditions();
  fireEvent.click(correct);
  const diff = within(await previewAdditions());
  expect(diff.queryByText('غیرفعال‌سازی')).toBeNull();
  expect(download()).toBe(draft);
  confirmAdditions();
  expect(download()).toBe(JSON.stringify({ ...plan, modules: ['insurance', ...targetModules] }));
  fireEvent.click(screen.getByRole('button', { name: undoName }));
  expect(download()).toBe(draft);
});

it.each([
  { kind: 'valid', contents: raw, removed: 'تجمیع تقاضاها، استعلام محرمانهٔ قیمت' },
  { kind: 'corrected', contents: incomplete, removed: 'سفارش مستقیم قطعات' },
])(
  'cancels a $kind replacement without losing draft selections or undo',
  async ({ contents, removed }) => {
    boot(['insurance']);
    const draft = JSON.stringify({ ...plan, modules: ['parts', 'procurement', 'rfq'] });
    await applyFile(draft);
    pick(file(contents));
    if (contents === incomplete) {
      fireEvent.click(await screen.findByRole('button', { name: reviewDependencies }));
      fireEvent.click(screen.getByRole('button', { name: applyCorrection }));
    } else {
      fireEvent.click(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' }));
    }
    const diff = within(comparison());
    expect(diff.getByText('حذف از پیش‌نویس').nextElementSibling?.textContent).toBe(removed);
    expect(diff.queryByText('افزودن به پیش‌نویس')).toBeNull();
    expect(download()).toBe(draft);
    fireEvent.click(diff.getByRole('button', { name: 'انصراف' }));
    expect(picker()).toHaveFocus();
    expect(screen.queryByRole('button', { name: replaceName })).toBeNull();
    expect(download()).toBe(draft);
    fireEvent.click(screen.getByRole('button', { name: undoName }));
    expect(getPlan()).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'بیمه' })).toBeChecked();
  },
);

const keepCurrentName = 'انتخاب ماژول‌های فعلی برای حفظ';

async function reviewReplacement(contents: string): Promise<HTMLElement> {
  pick(file(contents));
  fireEvent.click(await fileReview().findByRole('button', { name: 'پیش‌نمایش طرح فایل' }));
  return comparison();
}

it('retains grouped demands and confidential RFQ alongside imported parts only after a valid review', async () => {
  const { container } = boot(['insurance']);
  toggle('تجمیع تقاضاها');
  toggle('استعلام محرمانهٔ قیمت');
  toggle('مدیریت موجودی انبار');
  const before = download();
  await expectLocalOnly(async () => {
    const region = await reviewReplacement(raw);
    const diff = within(region);
    const apply = diff.getByRole('button', { name: replaceName });
    expect(diff.getAllByRole('checkbox', { checked: false })).toHaveLength(4);
    expect(diff.queryByRole('checkbox', { name: 'حفظ سفارش مستقیم قطعات' })).toBeNull();
    const rfq = diff.getByRole('checkbox', { name: 'حفظ استعلام محرمانهٔ قیمت' });
    rfq.focus();
    fireEvent.click(rfq);
    expect(rfq).toHaveFocus();
    expect(region).toHaveTextContent(rfqPrerequisite);
    expect(diff.queryByText('سرویس‌های موردنیاز جدید')).toBeNull();
    expect(apply).toBeDisabled();
    fireEvent.click(apply);
    expect(download()).toBe(before);
    expect(undo()).toBeNull();

    const demand = diff.getByRole('checkbox', { name: 'حفظ تجمیع تقاضاها' });
    fireEvent.click(demand);
    expect(region).not.toHaveTextContent(rfqPrerequisite);
    expect(
      diff.getByText('انتخاب‌های خارج از فایل که حفظ می‌شوند').nextElementSibling,
    ).toHaveTextContent(/^تجمیع تقاضاها، استعلام محرمانهٔ قیمت$/);
    expect(diff.getByText('حذف از پیش‌نویس').nextElementSibling).toHaveTextContent(
      /^مدیریت موجودی انبار، بیمه$/,
    );
    expect(diff.getByText('فعال‌سازی').nextElementSibling).toHaveTextContent(
      /^سفارش مستقیم قطعات، تجمیع تقاضاها، استعلام محرمانهٔ قیمت$/,
    );
    expect(diff.getByText('سرویس‌های موردنیاز جدید').nextElementSibling).toHaveTextContent(
      'تدارکات',
    );
    expect(apply).toBeEnabled();
    fireEvent.click(demand);
    expect(apply).toBeDisabled();
    fireEvent.click(demand);
    expect(download()).toBe(before);
    expect(await axe(container)).toHaveNoViolations();

    confirmReplacement();
    expect(download()).toBe(JSON.stringify({ ...plan, modules: targetModules }));
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    expect(screen.getByText('فعال').closest('li')).toContainElement(screen.getByText('بیمه'));
    for (const label of ['سفارش مستقیم قطعات', 'تجمیع تقاضاها', 'استعلام محرمانهٔ قیمت']) {
      expect(screen.getByText(label).closest('li')).toHaveTextContent('غیرفعال');
    }
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    fireEvent.click(screen.getByRole('button', { name: undoName }));
    expect(download()).toBe(before);
    expect(undo()).toBeNull();
  });
});

it('offers retention on a clean draft only after the file prerequisites are reviewed', async () => {
  boot(['inventory', 'insurance']);
  const source = createHash('sha256')
    .update(JSON.stringify([provinceId, ['insurance', 'inventory']]))
    .digest('hex');
  pick(file(JSON.stringify({ ...plan, source, modules: ['rfq'] })));
  const repair = await fileReview().findByRole('button', { name: reviewDependencies });
  expect(fileReview().queryByRole('button', { name: keepCurrentName })).toBeNull();
  fireEvent.click(repair);
  fireEvent.click(fileReview().getByRole('button', { name: keepCurrentName }));
  const diff = within(comparison());
  const retired = 'سرویس‌هایی که دیگر لازم نیستند';
  expect(diff.getByText(retired).nextElementSibling).toHaveTextContent('انبار');
  fireEvent.click(diff.getByRole('checkbox', { name: 'حفظ مدیریت موجودی انبار' }));
  expect(diff.queryByText(retired)).toBeNull();
  expect(diff.getByText('غیرفعال‌سازی').nextElementSibling).toHaveTextContent(/^بیمه$/);
  expect(getPlan()).toBeNull();
  confirmReplacement();
  expect(download()).toBe(
    JSON.stringify({ ...plan, source, modules: ['inventory', 'procurement', 'rfq'] }),
  );
  fireEvent.click(screen.getByRole('button', { name: undoName }));
  expect(checkedModules()).toEqual(['مدیریت موجودی انبار', 'بیمه']);
  expect(getPlan()).toBeNull();
});

it('explains a missing prerequisite even when retaining one module would recreate the invalid draft', async () => {
  boot(['insurance']);
  toggle('بیمه');
  toggle('سفارش مستقیم قطعات');
  toggle('استعلام محرمانهٔ قیمت');
  const region = await reviewReplacement(raw);
  const diff = within(region);
  expect(diff.queryByRole('checkbox', { name: 'حفظ تجمیع تقاضاها' })).toBeNull();
  const keep = diff.getByRole('checkbox', { name: 'حفظ استعلام محرمانهٔ قیمت' });
  fireEvent.click(keep);
  expect(region).toHaveTextContent('با این انتخاب‌ها پیش‌نویس تغییری نمی‌کند.');
  expect(region).toHaveTextContent(rfqPrerequisite);
  expect(diff.getByRole('button', { name: replaceName })).toBeDisabled();
  expect(getPlan()).toBeNull();
  fireEvent.click(keep);
  expect(region).not.toHaveTextContent(rfqPrerequisite);
  expect(diff.getByRole('button', { name: replaceName })).toBeEnabled();
  expect(checkedModules()).toEqual(['سفارش مستقیم قطعات', 'استعلام محرمانهٔ قیمت']);
});

it('keeps prior undo on a no-op and never transfers retention choices to another file or draft', async () => {
  boot(['insurance']);
  const before = JSON.stringify({ ...plan, modules: targetModules });
  await applyFile(before);
  const region = await reviewReplacement(raw);
  const diff = within(region);
  expect(diff.getAllByRole('checkbox')).toHaveLength(2);
  fireEvent.click(diff.getByRole('checkbox', { name: 'حفظ تجمیع تقاضاها' }));
  fireEvent.click(diff.getByRole('checkbox', { name: 'حفظ استعلام محرمانهٔ قیمت' }));
  expect(region).toHaveTextContent('با این انتخاب‌ها پیش‌نویس تغییری نمی‌کند.');
  expect(diff.getByRole('button', { name: replaceName })).toBeDisabled();
  expect(download()).toBe(before);
  expect(undo()).toBeEnabled();

  pick(file(JSON.stringify({ ...plan, source: evidence.targetDigest })));
  expect(await fileReview().findByRole('alert')).toBeInTheDocument();
  expectReadOnlyFile();
  expect(screen.queryByRole('checkbox', { name: /^حفظ / })).toBeNull();
  expect(download()).toBe(before);
  const fresh = within(await reviewReplacement(raw));
  expect(fresh.queryByRole('checkbox', { checked: true })).toBeNull();
  fireEvent.click(fresh.getByRole('checkbox', { name: 'حفظ تجمیع تقاضاها' }));
  toggle('مدیریت موجودی انبار');
  expect(screen.queryByRole('button', { name: replaceName })).toBeNull();
  fireEvent.click(fileReview().getByRole('button', { name: 'پیش‌نمایش طرح فایل' }));
  expect(within(comparison()).getAllByRole('checkbox', { checked: false })).toHaveLength(3);
});

it('invalidates a replacement on a draft edit or a new invalid file', async () => {
  boot(['insurance']);
  toggle('بیمه');
  pick(file(raw));
  fireEvent.click(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' }));
  expect(comparison()).toHaveTextContent('هیچ ماژولی از پیش‌نویس حذف نمی‌شود.');
  expect(getPlan()).toBeNull();
  toggle('تجمیع تقاضاها');
  expect(screen.queryByRole('button', { name: replaceName })).toBeNull();
  const draft = download();
  fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش طرح فایل' }));
  expect(comparison()).toHaveTextContent('تجمیع تقاضاها');
  // An uploaded file cannot supply its own replacement confirmation.
  const forged = { ...plan, modules: ['parts', 'procurement', 'rfq'], confirmFor: ['procurement'] };
  pick(file(JSON.stringify(forged)));
  expect(screen.queryByRole('button', { name: replaceName })).toBeNull();
  expect(await screen.findByRole('alert')).toHaveTextContent('فایل طرح معتبر نیست');
  expect(preview()).toBeNull();
  expect(screen.queryByRole('button', { name: replaceName })).toBeNull();
  expect(download()).toBe(draft);
  expect(screen.getByRole('checkbox', { name: 'سفارش مستقیم قطعات' })).not.toBeChecked();
  expect(undo()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
  for (const label of ['سفارش مستقیم قطعات', 'تجمیع تقاضاها', 'استعلام محرمانهٔ قیمت']) {
    expect(screen.getByText(label).closest('li')).toHaveTextContent('غیرفعال');
  }
  expect(screen.getByText('فعال').closest('li')).toContainElement(screen.getByText('بیمه'));
});

it('restores the draft at application time and requires its missing dependencies before export', async () => {
  boot(['insurance']);
  pick(file(raw));
  const apply = await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' });
  toggle('استعلام محرمانهٔ قیمت');
  expect(getPlan()).toBeNull();
  fireEvent.click(apply);
  expect(comparison()).toHaveTextContent('استعلام محرمانهٔ قیمت');
  expect(getPlan()).toBeNull();
  confirmReplacement();
  expect(download()).toBe(raw);
  expect(undo()).toBeEnabled();
  const finish = pickPendingFile();
  fireEvent.click(screen.getByRole('button', { name: undoName }));
  await act(finish);
  expect(preview()).toBeNull();
  expect(undo()).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' })).not.toBeChecked();
  expect(screen.getByRole('status')).toHaveTextContent('تجمیع تقاضاها');
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'افزودن پیش‌نیازها' }));
  expect(download()).toBe(
    JSON.stringify({ ...plan, modules: ['insurance', 'procurement', 'rfq'] }),
  );
});

it('preserves an empty draft through a rejected file and blocks its export after undo', async () => {
  boot(['insurance']);
  toggle('بیمه');
  await applyFile(raw, 'replace');
  pick(file(JSON.stringify({ ...plan, modules: ['rfq'] })));
  expect(await screen.findByRole('alert')).toHaveTextContent('پیش‌نیازهای ماژول');
  expect(download()).toBe(raw);
  fireEvent.click(screen.getByRole('button', { name: undoName }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('دست‌کم یک ماژول را انتخاب کنید');
  expect(getPlan()).toBeNull();
});

it('keeps only the last distinct import reversible until the next edit', async () => {
  boot(['insurance']);
  toggle('مدیریت موجودی انبار');
  await applyFile(download());
  expect(undo()).toBeNull();
  await applyFile(raw, 'replace');
  expect(undo()).toBeEnabled();
  const next = JSON.stringify({ ...plan, modules: ['procurement', 'rfq'] });
  await applyFile(next, 'replace');
  await applyFile(next);
  fireEvent.click(screen.getByRole('button', { name: undoName }));
  expect(download()).toBe(raw);
  expect(undo()).toBeNull();
  await applyFile(next, 'replace');
  toggle('بیمه');
  expect(undo()).toBeNull();
  toggle('بیمه');
  expect(download()).toBe(next);
  expect(undo()).toBeNull();
});

it('keeps import undo on cancellation and replaces it on confirmed removal', async () => {
  boot(['insurance']);
  toggle('مدیریت موجودی انبار');
  const imported = JSON.stringify({ ...plan, modules: ['parts', 'procurement', 'rfq'] });
  await applyFile(imported, 'replace');
  toggle('تجمیع تقاضاها');
  expect(undo()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'انصراف' }));
  expect(undo()).toBeEnabled();
  toggle('تجمیع تقاضاها');
  fireEvent.click(confirmRemoval());
  expect(download()).toBe(raw);
  expect(undo()).toBeNull();
  restoreRemoval();
  expect(download()).toBe(imported);
  expect(undo()).toBeNull();
  expect(undoRemoval()).toBeNull();
});

function removeDraftDemands(): void {
  toggle('تجمیع تقاضاها');
  toggle('استعلام محرمانهٔ قیمت');
  toggle('تجمیع تقاضاها');
  fireEvent.click(confirmRemoval());
  expect(undoRemoval()).toBeEnabled();
}

it('forgets a removal on edit even if the draft returns to the same selection', () => {
  boot(['insurance']);
  removeDraftDemands();
  toggle('سفارش مستقیم قطعات');
  expect(undoRemoval()).toBeNull();
  toggle('سفارش مستقیم قطعات');
  expect(undoRemoval()).toBeNull();
});

it('allows resetting removal undo even when the remaining modules match the live profile', () => {
  boot(['insurance']);
  removeDraftDemands();
  expect(getPlan()).toBeNull();
  reset();
  expect(undoRemoval()).toBeNull();
  expect(undoReset()).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' })).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).not.toBeChecked();
});

it('expires removal undo on import and only restores the post-removal draft', async () => {
  boot(['insurance']);
  toggle('سفارش مستقیم قطعات');
  removeDraftDemands();
  const remaining = download();
  await applyFile(raw, 'replace');
  expect(undoRemoval()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: undoName }));
  expect(download()).toBe(remaining);
  expect(undoRemoval()).toBeNull();
  removeDraftDemands();
  await applyFile(remaining);
  expect(undoRemoval()).toBeNull();
  expect(undo()).toBeNull();
});

it('keeps file review and removal confirmation mutually exclusive even for a late file read', async () => {
  boot(['insurance']);
  toggle('تجمیع تقاضاها');
  toggle('استعلام محرمانهٔ قیمت');
  const draft = download();
  const finish = pickPendingFile();
  toggle('تجمیع تقاضاها');
  await act(finish);
  expect(preview()).toBeNull();
  expect(confirmRemoval()).toBeEnabled();
  expect(getPlan()).toBeNull();
  pick(file(raw));
  expect(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(download()).toBe(draft);
});

it.each([
  ['malformed JSON', '{"private-value"'],
  ['UTF-8 BOM', '\uFEFF' + raw],
  ['malformed UTF-8', new Uint8Array([...new TextEncoder().encode(raw), 0xc3])],
  ['non-object', 'null'],
  ['extra field', JSON.stringify({ ...plan, token: 'private-value' })],
  ['duplicate field', raw.replace('"modules":', '"modules":["private-value"],"modules":')],
  ['escaped ID', raw.replace('parts', 'p\\u0061rts')],
  ['invalid version', JSON.stringify({ ...plan, format: 'province-change-v2' })],
  ['invalid source', JSON.stringify({ ...plan, source: 'private-value' })],
  ['missing source', JSON.stringify({ format: plan.format, modules: plan.modules })],
  ['wrong type', JSON.stringify({ ...plan, modules: 'parts' })],
  ['unknown ID', JSON.stringify({ ...plan, modules: ['private-value'] })],
  ['unknown ID alongside RFQ', JSON.stringify({ ...plan, modules: ['private-value', 'rfq'] })],
  ['noncanonical RFQ', JSON.stringify({ ...plan, modules: ['rfq', 'parts'] })],
  ['duplicate ID', JSON.stringify({ ...plan, modules: ['parts', 'parts'] })],
  ['unsorted IDs', JSON.stringify({ ...plan, modules: ['parts', 'inventory'] })],
  ['empty selection', JSON.stringify({ ...plan, modules: [] })],
])('rejects %s without echoing file data or replacing the draft', async (_, text) => {
  const { container } = boot(['insurance']);
  toggle('پاداش‌ها');
  const draft = download();
  pick(file(text));
  expect(await screen.findByRole('alert')).toHaveTextContent('فایل طرح معتبر نیست');
  expect(container.innerHTML).not.toContain('private');
  expect(preview()).toBeNull();
  expect(screen.queryByRole('button', { name: replaceName })).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).not.toBeChecked();
  expectNoCorrection();
  expect(download()).toBe(draft);
});

it.each([
  { modules: ['rfq'] },
  { modules: ['inventory', 'return-shipments'] },
  { modules: ['parts', 'return-shipments'] },
])(
  'rejects missing prerequisites for $modules without silently adding them',
  async ({ modules }) => {
    boot(['insurance']);
    pick(file(JSON.stringify({ ...plan, modules })));
    expect(await screen.findByRole('alert')).toHaveTextContent('پیش‌نیازهای ماژول');
    expect(preview()).toBeNull();
    expect(screen.getByRole('button', { name: reviewDependencies })).toBeEnabled();
    expect(screen.queryByRole('button', { name: applyCorrection })).toBeNull();
    expect(getPlan()).toBeNull();
  },
);

it('reviews the exact missing dependencies before applying and undoing a local correction', async () => {
  const { container } = boot(['insurance']);
  toggle('پاداش‌ها');
  const draft = download();
  await expectLocalOnly(async () => {
    pick(file(JSON.stringify({ ...plan, modules: ['return-shipments', 'rfq'] })));
    const review = within(screen.getByRole('region', { name: 'بررسی فایل طرح' }));
    const missing = await review.findByRole('alert');
    expect(within(missing).getAllByRole('listitem')).toHaveLength(3);
    expect(missing).toHaveTextContent('سفارش مستقیم قطعات برای حمل مرجوعی قطعات');
    expect(missing).toHaveTextContent('مدیریت موجودی انبار برای حمل مرجوعی قطعات');
    expect(missing).toHaveTextContent('تجمیع تقاضاها برای استعلام محرمانهٔ قیمت');
    expect(review.queryByText('فعال‌سازی')).toBeNull();
    expect(review.queryByRole('button', { name: applyCorrection })).toBeNull();
    expect(download()).toBe(draft);

    fireEvent.click(review.getByRole('button', { name: reviewDependencies }));
    expect(review.getByRole('status')).toHaveFocus();
    expect(review.getByText('فعال‌سازی').parentElement).toHaveTextContent(
      'سفارش مستقیم قطعات، تجمیع تقاضاها، استعلام محرمانهٔ قیمت، مدیریت موجودی انبار، حمل مرجوعی قطعات',
    );
    expect(review.getByText('غیرفعال‌سازی').parentElement).toHaveTextContent('بیمه');
    const services = review.getByText('سرویس‌های موردنیاز جدید').parentElement;
    for (const label of ['بازارگاه', 'تأمین‌کنندگان', 'تدارکات', 'مالی', 'انبار']) {
      expect(services).toHaveTextContent(label);
    }
    expect(review.queryByRole('link')).toBeNull();
    expect(preview()).toBeNull();
    expect(download()).toBe(draft);
    expect(undo()).toBeNull();
    expect(container.innerHTML).not.toContain('private-file-name');
    expect(await axe(container)).toHaveNoViolations();

    toggle('سفارش مستقیم قطعات');
    const atApply = download();
    fireEvent.click(review.getByRole('button', { name: applyCorrection }));
    const diff = within(comparison());
    expect(diff.getByText('حذف از پیش‌نویس').nextElementSibling).toHaveTextContent(
      /^پاداش‌ها، بیمه$/,
    );
    expect(diff.getByText('افزودن به پیش‌نویس').nextElementSibling).toHaveTextContent(
      /^تجمیع تقاضاها، استعلام محرمانهٔ قیمت، مدیریت موجودی انبار، حمل مرجوعی قطعات$/,
    );
    expect(download()).toBe(atApply);
    confirmReplacement();
    expectNoCorrection();
    expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
    expect(download()).toBe(
      JSON.stringify({
        ...plan,
        modules: ['inventory', 'parts', 'procurement', 'return-shipments', 'rfq'],
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: undoName }));
    expect(download()).toBe(atApply);
    expect(undo()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    expect(screen.getByText('استعلام محرمانهٔ قیمت').closest('li')).toHaveTextContent('غیرفعال');
    expect(screen.getByText('فعال').closest('li')).toContainElement(screen.getByText('بیمه'));
  });
});

function openTransitivePlanner(): void {
  render(
    <ProvincePlanner
      source={plan.source}
      options={catalogWithServices([
        { id: 'parts', label: 'پایه', selected: false, requires: [] },
        {
          id: 'procurement',
          label: 'میانی',
          selected: false,
          requires: ['parts'],
        },
        { id: 'rfq', label: 'اول', selected: false, requires: ['procurement'] },
        { id: 'inventory', label: 'دوم', selected: false, requires: ['procurement'] },
        { id: 'insurance', label: 'مستقل', selected: true, requires: [] },
      ])}
    >
      وضعیت فعلی
    </ProvincePlanner>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
}

it('keeps a shared chain until its last user leaves, then reviews and undoes a subset', () => {
  openTransitivePlanner();
  toggle('اول');
  toggle('دوم');
  completeDraft();
  toggle('اول');
  expect(screen.queryByRole('alert')).toBeNull();
  const before = download();
  expect(JSON.parse(before)).toEqual({
    ...plan,
    modules: ['insurance', 'inventory', 'parts', 'procurement'],
  });

  toggle('دوم');
  const choices = within(screen.getByRole('group', { name: 'پیش‌نیازهای قابل حذف' }));
  const base = choices.getByRole('checkbox', { name: 'حذف پایه' });
  const middle = choices.getByRole('checkbox', { name: 'حذف میانی' });
  expect(choices.queryAllByRole('checkbox', { checked: true })).toHaveLength(0);
  expect(base).toBeDisabled();
  expect(base).toHaveAccessibleDescription('پیش‌نیاز «میانی» است.');
  middle.focus();
  fireEvent.click(middle);
  expect(middle).toHaveFocus();
  expect(base).toBeEnabled();
  fireEvent.click(base);
  expect(getPlan()).toBeNull();
  fireEvent.click(middle);
  expect(base).not.toBeChecked();
  expect(base).toBeDisabled();
  fireEvent.click(middle);
  fireEvent.click(confirmRemoval());
  expect(JSON.parse(download())).toEqual({ ...plan, modules: ['insurance', 'parts'] });
  restoreRemoval();
  expect(download()).toBe(before);

  toggle('دوم');
  toggle('حذف میانی');
  toggle('حذف پایه');
  fireEvent.click(confirmRemoval());
  expect(checkedModules()).toEqual(['مستقل']);
  expect(getPlan()).toBeNull();
  restoreRemoval();
  expect(download()).toBe(before);
});

it('protects an independently checked intermediate and its automatic prerequisite', () => {
  openTransitivePlanner();
  toggle('میانی');
  previewModule('اول');
  fireEvent.click(screen.getByRole('button', { name: confirmAddition }));
  toggle('اول');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(JSON.parse(download())).toEqual({
    ...plan,
    modules: ['insurance', 'parts', 'procurement'],
  });
});

it('keeps manual parts orders, cancels cleanup locally and exports only a confirmed selection', async () => {
  const { container } = boot(['insurance']);
  await expectLocalOnly(async () => {
    const returns = 'حمل مرجوعی قطعات';
    const inventory = 'حذف مدیریت موجودی انبار';
    toggle('سفارش مستقیم قطعات');
    previewModule(returns);
    fireEvent.click(screen.getByRole('button', { name: confirmAddition }));
    const before = download();
    toggle(returns);
    const warning = within(screen.getByRole('alert'));
    expect(warning.getAllByRole('checkbox')).toHaveLength(1);
    toggle(inventory);
    expect(getPlan()).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(warning.getByRole('button', { name: 'انصراف' }));
    expect(screen.getByRole('checkbox', { name: returns })).toHaveFocus();
    expect(download()).toBe(before);
    expect(screen.getByRole('button', { name: undoAddition })).toBeEnabled();

    toggle(returns);
    expect(screen.getByRole('checkbox', { name: inventory })).not.toBeChecked();
    fireEvent.click(confirmRemoval());
    expect(JSON.parse(download())).toEqual({
      ...plan,
      modules: ['insurance', 'inventory', 'parts'],
    });
    restoreRemoval();
    toggle(returns);
    toggle(inventory);
    fireEvent.click(confirmRemoval());
    expect(JSON.parse(download())).toEqual({ ...plan, modules: ['insurance', 'parts'] });
    pick(file(download()));
    expect(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
  });
});

it('rejects empty cleanup during a cascade even when the remaining prerequisite is optional', () => {
  boot(['parts']);
  const returns = 'حمل مرجوعی قطعات';
  toggle(returns);
  fireEvent.click(completionFor(returns));
  toggle('سفارش مستقیم قطعات');
  expect(within(screen.getByRole('alert')).getByRole('listitem')).toHaveTextContent(returns);
  toggle('حذف مدیریت موجودی انبار');
  expect(confirmRemoval()).toBeDisabled();
  expect(getPlan()).toBeNull();
  toggle('حذف مدیریت موجودی انبار');
  fireEvent.click(confirmRemoval());
  expect(JSON.parse(download())).toMatchObject({ modules: ['inventory'] });
});

it('distinguishes an RFQ prerequisite added by file selection from explicit imported demands', async () => {
  boot(['insurance']);
  const rfq = 'استعلام محرمانهٔ قیمت';
  const contents = JSON.stringify({ ...plan, modules: ['procurement', 'rfq'] });
  pick(file(contents));
  await selectAdditions();
  toggle('افزودن استعلام محرمانهٔ قیمت از فایل');
  confirmAdditions();
  reset();
  restoreReset();
  toggle(rfq);
  toggle('حذف تجمیع تقاضاها');
  fireEvent.click(confirmRemoval());
  expect(checkedModules()).toEqual(['بیمه']);

  await applyFile(contents);
  toggle(rfq);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(JSON.parse(download())).toEqual({ ...plan, modules: ['procurement'] });
});

it('protects a corrected prerequisite once the identical plan explicitly includes it', async () => {
  boot(['insurance']);
  const rfq = 'استعلام محرمانهٔ قیمت';
  pick(file(incomplete));
  fireEvent.click(await screen.findByRole('button', { name: reviewDependencies }));
  fireEvent.click(screen.getByRole('button', { name: applyCorrection }));
  toggle(rfq);
  expect(screen.getByRole('checkbox', { name: 'حذف تجمیع تقاضاها' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'انصراف' }));

  await applyFile(download());
  expect(undo()).toBeEnabled();
  toggle(rfq);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(JSON.parse(download())).toEqual({ ...plan, modules: ['procurement'] });
});

it('previews an unchecked module and its whole chain, then cancels or undoes one local edit', async () => {
  openTransitivePlanner();
  await expectLocalOnly(async () => {
    const finish = pickPendingFile();
    const impact = previewModule('اول');
    await act(finish);
    expect(preview()).toBeNull();
    expect(impact).toHaveFocus();
    expect(
      within(impact)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['پایه برای میانی', 'میانی برای اول']);
    expect(
      within(impact).getByText('سرویس‌های موردنیاز جدید').nextElementSibling,
    ).toHaveTextContent(/^مشترک$/);
    expect(checkedModules()).toEqual(['مستقل']);
    expect(getPlan()).toBeNull();
    fireEvent.click(within(impact).getByRole('button', { name: 'انصراف' }));
    expect(screen.getByRole('checkbox', { name: 'اول' })).toHaveFocus();
    expect(checkedModules()).toEqual(['مستقل']);
    expect(screen.queryByRole('button', { name: undoAddition })).toBeNull();
    expect(screen.queryByRole('button', { name: confirmAddition })).toBeNull();

    previewModule('اول');
    fireEvent.click(screen.getByRole('button', { name: confirmAddition }));
    expect(checkedModules()).toEqual(['پایه', 'میانی', 'اول', 'مستقل']);
    expect(JSON.parse(download())).toEqual({
      ...plan,
      modules: ['insurance', 'parts', 'procurement', 'rfq'],
    });
    fireEvent.click(screen.getByRole('button', { name: undoAddition }));
    expect(checkedModules()).toEqual(['مستقل']);
    expect(screen.queryByRole('button', { name: undoAddition })).toBeNull();
    expect(getPlan()).toBeNull();
  });
});

it('traverses a checked intermediate without adding it twice or removing it on undo', () => {
  openTransitivePlanner();
  toggle('میانی');
  const impact = previewModule('دوم');
  expect(within(impact).getByRole('listitem')).toHaveTextContent('پایه برای میانی');
  fireEvent.click(screen.getByRole('button', { name: confirmAddition }));
  expect(checkedModules()).toEqual(['پایه', 'میانی', 'دوم', 'مستقل']);
  fireEvent.click(screen.getByRole('button', { name: undoAddition }));
  expect(checkedModules()).toEqual(['میانی', 'مستقل']);
  expect(completionFor('میانی')).toBeEnabled();
  expect(getPlan()).toBeNull();
});

it('adds only the RFQ chain and keeps export blocked by unrelated missing prerequisites', () => {
  boot(['insurance']);
  const rfq = 'استعلام محرمانهٔ قیمت';
  const returns = 'حمل مرجوعی قطعات';
  toggle(returns);
  const impact = previewModule(rfq);
  expect(within(impact).getByRole('listitem')).toHaveTextContent(rfqPrerequisite);
  fireEvent.click(screen.getByRole('button', { name: confirmAddition }));
  expect(checkedModules()).toEqual(['تجمیع تقاضاها', rfq, returns, 'بیمه']);
  expect(getPlan()).toBeNull();
  expect(completionFor(returns)).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: undoAddition }));
  expect(checkedModules()).toEqual([returns, 'بیمه']);
});

it('restores export and undo on cancel and invalidates a pending addition on manual edits', async () => {
  const { container } = boot(['insurance']);
  const rfq = 'استعلام محرمانهٔ قیمت';
  const returns = 'حمل مرجوعی قطعات';
  previewModule(rfq);
  fireEvent.click(screen.getByRole('button', { name: confirmAddition }));
  const draft = download();
  expect(JSON.parse(draft).modules).toEqual(['insurance', 'procurement', 'rfq']);
  pick(file(exportedEvidence));
  await fileReview().findByRole('region', { name: draftEvidenceTitle });
  const impact = previewModule(returns);
  expect(draftEvidence()).toHaveTextContent('افزودن به پیش‌نویس را تأیید یا لغو کنید');
  expect(getPlan()).toBeNull();
  expect(screen.queryByRole('button', { name: undoAddition })).toBeNull();
  expect(await axe(container)).toHaveNoViolations();
  fireEvent.click(within(impact).getByRole('button', { name: 'انصراف' }));
  expect(download()).toBe(draft);
  expect(screen.getByRole('button', { name: undoAddition })).toBeEnabled();
  previewModule(returns);
  toggle('سفارش مستقیم قطعات');
  expect(screen.queryByRole('button', { name: confirmAddition })).toBeNull();
  expect(screen.queryByRole('button', { name: undoAddition })).toBeNull();
  expect(checkedModules()).toEqual(['سفارش مستقیم قطعات', 'تجمیع تقاضاها', rfq, 'بیمه']);
});

it('completes independent chains in either order and exports only a fully valid draft', async () => {
  boot(['insurance']);
  const rfq = 'استعلام محرمانهٔ قیمت';
  const returns = 'حمل مرجوعی قطعات';
  toggle(returns);
  toggle(rfq);
  const before = checkedModules();
  expect(completionFor(rfq)).toHaveAccessibleDescription('نیازمند تجمیع تقاضاها');
  expect(completionFor(returns)).toHaveAccessibleDescription(
    'نیازمند سفارش مستقیم قطعات و مدیریت موجودی انبار',
  );
  const finish = pickPendingFile(raw);
  fireEvent.click(completionFor(rfq));
  await act(finish);
  expect(preview()).toBeNull();
  expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
  expect(checkedModules()).toEqual(['تجمیع تقاضاها', rfq, returns, 'بیمه']);
  expect(within(completion()).getAllByRole('listitem')).toHaveLength(2);
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
  expect(checkedModules()).toEqual(before);
  expect(getPlan()).toBeNull();

  fireEvent.click(completionFor(returns));
  const withReturns = ['سفارش مستقیم قطعات', rfq, 'مدیریت موجودی انبار', returns, 'بیمه'];
  expect(checkedModules()).toEqual(withReturns);
  expect(within(completion()).getByRole('listitem')).toHaveTextContent(rfqPrerequisite);
  expect(getPlan()).toBeNull();
  fireEvent.click(completionFor(rfq));
  expectNoModuleCompletion();
  expect(JSON.parse(download())).toEqual({
    ...plan,
    modules: ['insurance', 'inventory', 'parts', 'procurement', 'return-shipments', 'rfq'],
  });
  fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
  expect(checkedModules()).toEqual(withReturns);
  expect(screen.queryByRole('button', { name: undoCompletionName })).toBeNull();
  expect(getPlan()).toBeNull();
});

it('follows shared prerequisites through checked intermediates and undoes only new additions', () => {
  openTransitivePlanner();
  toggle('اول');
  toggle('دوم');
  expect(completionFor('اول')).toHaveAccessibleDescription('نیازمند پایه و میانی');
  fireEvent.click(completionFor('اول'));
  expectNoModuleCompletion();
  expect(JSON.parse(download()).modules).toEqual([
    'insurance',
    'inventory',
    'parts',
    'procurement',
    'rfq',
  ]);
  fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
  expect(checkedModules()).toEqual(['اول', 'دوم', 'مستقل']);
  toggle('میانی');
  expect(completionFor('دوم')).toHaveAccessibleDescription('نیازمند پایه');
  fireEvent.click(completionFor('دوم'));
  expect(checkedModules()).toEqual(['پایه', 'میانی', 'اول', 'دوم', 'مستقل']);
  fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
  expect(checkedModules()).toEqual(['میانی', 'اول', 'دوم', 'مستقل']);
  expect(getPlan()).toBeNull();
});

it('previews every shared and transitive draft addition once before allowing confirmation or cancellation', () => {
  openTransitivePlanner();
  toggle('اول');
  toggle('دوم');
  const additions = within(completion());
  expect(additions.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
    'پایه برای میانی',
    'میانی برای اول و دوم',
  ]);
  expect(additions.getByText('سرویس‌های موردنیاز جدید').nextElementSibling).toHaveTextContent(
    /^مشترک$/,
  );
  expect(screen.getByRole('checkbox', { name: 'پایه' })).not.toBeChecked();
  expect(screen.getByRole('checkbox', { name: 'میانی' })).not.toBeChecked();
  expect(getPlan()).toBeNull();
  fireEvent.click(additions.getByRole('button', { name: 'انصراف' }));
  expect(screen.queryByRole('region', { name: completionTitle })).toBeNull();
  expect(screen.queryByRole('button', { name: 'افزودن پیش‌نیازها' })).toBeNull();
  expectNoModuleCompletion();
  expect(screen.queryByRole('button', { name: undoCompletionName })).toBeNull();
  expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
  expect(screen.getByRole('status')).toHaveTextContent('پایه و میانی');
  expect(checkedModules()).toEqual(['اول', 'دوم', 'مستقل']);
  expect(getPlan()).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: completionTitle }));
  completeDraft();
  expect(JSON.parse(download())).toEqual({
    ...plan,
    modules: ['insurance', 'inventory', 'parts', 'procurement', 'rfq'],
  });
  fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
  expect(checkedModules()).toEqual(['اول', 'دوم', 'مستقل']);
  expect(within(completion()).getAllByRole('listitem')).toHaveLength(2);
  expect(getPlan()).toBeNull();
});

it('recomputes a dismissed preview after a manual selection and ignores a file read overtaken by confirmation', async () => {
  openTransitivePlanner();
  toggle('اول');
  fireEvent.click(within(completion()).getByRole('button', { name: 'انصراف' }));
  toggle('پایه');
  expect(within(completion()).getByRole('listitem')).toHaveTextContent(/^میانی برای اول$/);
  expect(getPlan()).toBeNull();

  const finish = pickPendingFile();
  completeDraft();
  await act(finish);
  expect(preview()).toBeNull();
  expect(JSON.parse(download()).modules).toEqual(['insurance', 'parts', 'procurement', 'rfq']);
  fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
  expect(checkedModules()).toEqual(['پایه', 'اول', 'مستقل']);
  expect(getPlan()).toBeNull();
});

it('undoes only bulk additions, preserving manual edits and the active profile without a late file review', async () => {
  const { container } = boot(['parts', 'insurance']);
  await expectLocalOnly(async () => {
    toggle('بیمه');
    toggle('حمل مرجوعی قطعات');
    toggle('استعلام محرمانهٔ قیمت');
    toggle('پاداش‌ها');
    const before = checkedModules();
    const warning = screen.getByRole('status').textContent;
    expect(within(completion()).getAllByRole('listitem')).toHaveLength(2);
    expect(completion()).toHaveTextContent('تجمیع تقاضاها برای استعلام محرمانهٔ قیمت');
    expect(completion()).toHaveTextContent('مدیریت موجودی انبار برای حمل مرجوعی قطعات');
    expect(await axe(container)).toHaveNoViolations();
    completeDraft();
    const repaired = download();
    expect(JSON.parse(repaired).modules).toEqual([
      'inventory',
      'parts',
      'procurement',
      'return-shipments',
      'rewards',
      'rfq',
    ]);
    const finish = pickPendingFile(repaired);
    fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
    await act(finish);
    expect(preview()).toBeNull();
    expect(screen.getByRole('region', { name: 'مقایسه با وضعیت فعلی' })).toHaveFocus();
    expect(checkedModules()).toEqual(before);
    expect(screen.getByRole('status').textContent).toBe(warning);
    expect(screen.queryByRole('button', { name: undoCompletionName })).toBeNull();
    expect(getPlan()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    expect(screen.getByText('سفارش مستقیم قطعات').parentElement).toHaveTextContent(
      /^سفارش مستقیم قطعات\s*فعال$/,
    );
    expect(screen.getByText('بیمه').parentElement).toHaveTextContent(/^بیمه\s*فعال$/);
    expect(screen.getByText('تجمیع تقاضاها').closest('li')).toHaveTextContent('غیرفعال');
  });
});

it('allows undo or reset when adding prerequisites would match the active profile', () => {
  boot(['procurement', 'rfq']);
  toggle('استعلام محرمانهٔ قیمت');
  toggle('تجمیع تقاضاها');
  toggle('استعلام محرمانهٔ قیمت');
  expect(completion()).toHaveTextContent('با وضعیت فعلی یکسان');
  completeDraft();
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
  expect(screen.getByRole('checkbox', { name: 'تجمیع تقاضاها' })).not.toBeChecked();
  expect(getPlan()).toBeNull();
  completeDraft();
  reset();
  expect(screen.queryByRole('button', { name: undoCompletionName })).toBeNull();
  expect(undoReset()).toBeNull();
  expect(getPlan()).toBeNull();
});

it('expires completion undo on an edit or explicit reapplication of the same draft', async () => {
  boot(['insurance']);
  toggle('استعلام محرمانهٔ قیمت');
  completeDraft();
  await applyFile(download());
  expect(screen.queryByRole('button', { name: undoCompletionName })).toBeNull();
  toggle('حمل مرجوعی قطعات');
  completeDraft();
  toggle('بیمه');
  expect(screen.queryByRole('button', { name: undoCompletionName })).toBeNull();
});

it('resolves shared and transitive prerequisites once, independent of catalog order', async () => {
  openTransitivePlanner();
  pick(file(JSON.stringify({ ...plan, modules: ['inventory', 'rfq'] })));
  const missing = within(await screen.findByRole('alert')).getAllByRole('listitem');
  expect(missing.map((item) => item.textContent)).toEqual([
    'پایه برای میانی',
    'میانی برای اول و دوم',
  ]);
  fireEvent.click(screen.getByRole('button', { name: reviewDependencies }));
  expect(screen.getByText('سرویس‌های موردنیاز جدید').nextElementSibling).toHaveTextContent(
    /^مشترک$/,
  );
  fireEvent.click(screen.getByRole('button', { name: applyCorrection }));
  expect(download()).toBe(
    JSON.stringify({ ...plan, modules: ['inventory', 'parts', 'procurement', 'rfq'] }),
  );
});

it('never replaces a draft when completing a file would reproduce the active profile', async () => {
  const modules: ProvinceModule[] = ['procurement', 'rfq'];
  boot(modules);
  toggle('سفارش مستقیم قطعات');
  const draft = download();
  const source = createHash('sha256')
    .update(JSON.stringify([provinceId, modules]))
    .digest('hex');
  pick(file(JSON.stringify({ ...plan, source, modules: ['rfq'] })));
  fireEvent.click(await screen.findByRole('button', { name: reviewDependencies }));
  expect(screen.getByText('ماژول‌های این طرح با وضعیت فعلی یکسان است.')).toBeInTheDocument();
  expectNoCorrection();
  expect(preview()).toBeNull();
  expect(download()).toBe(draft);
});

it('discards or invalidates correction previews without losing the previous undo', async () => {
  boot(['insurance']);
  await applyFile(raw);
  pick(file(incomplete));
  fireEvent.click(await screen.findByRole('button', { name: reviewDependencies }));
  fireEvent.click(screen.getByRole('button', { name: 'کنار گذاشتن فایل' }));
  expect(picker()).toHaveFocus();
  expectNoCorrection();
  pick(file(incomplete));
  fireEvent.click(await screen.findByRole('button', { name: reviewDependencies }));
  const finish = pickPendingFile(incomplete);
  expectNoCorrection();
  pick(file('null'));
  expect(await screen.findByRole('alert')).toHaveTextContent('فایل طرح معتبر نیست');
  await act(finish);
  expectNoCorrection();
  expect(download()).toBe(raw);
  fireEvent.click(screen.getByRole('button', { name: undoName }));
  expect(getPlan()).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'بیمه' })).toBeChecked();
});

const retryReadName = 'تلاش دوباره برای خواندن فایل طرح';

async function pickWithReadFailure(contents: string): Promise<HTMLElement> {
  const selected = file(contents);
  jest.spyOn(selected, 'slice').mockImplementationOnce(() => {
    throw new Error('private-error');
  });
  pick(selected);
  expect(await fileReview().findByRole('alert')).toHaveTextContent('خواندن فایل ممکن نشد');
  expect(preview()).toBeNull();
  return fileReview().getByRole('button', { name: retryReadName });
}

it('validates the same local file on retry and keeps the draft until confirmed replacement', async () => {
  const { container } = boot(['insurance']);
  await expectLocalOnly(async () => {
    const draft = JSON.stringify({ ...plan, modules: ['inventory'] });
    const incoming = JSON.stringify({ ...plan, modules: targetModules });
    await applyFile(draft);
    const retry = await pickWithReadFailure(incoming);
    expect(container.innerHTML).not.toContain('private');
    expect(download()).toBe(draft);
    expect(undo()).toBeEnabled();
    expect(await axe(container)).toHaveNoViolations();

    fireEvent.click(retry);
    expect(picker()).toHaveFocus();
    expect(fileReview().queryByRole('button', { name: retryReadName })).toBeNull();
    const apply = await fileReview().findByRole('button', { name: 'پیش‌نمایش طرح فایل' });
    expect(fileReview().queryByRole('alert')).toBeNull();
    expect(download()).toBe(draft);
    expect(undo()).toBeEnabled();
    fireEvent.click(apply);
    expect(download()).toBe(draft);
    confirmReplacement();
    expect(download()).toBe(incoming);
    fireEvent.click(screen.getByRole('button', { name: undoName }));
    expect(download()).toBe(draft);
  });
});

it('keeps a foreign province plan read-only after retry even with the same active modules', async () => {
  const { container } = boot(['insurance']);
  toggle('مدیریت موجودی انبار');
  const draft = download();
  const source = createHash('sha256')
    .update(JSON.stringify(['another-province', ['insurance']]))
    .digest('hex');
  const retry = await pickWithReadFailure(
    JSON.stringify({ ...plan, source, modules: targetModules }),
  );
  fireEvent.click(retry);
  const warning = await fileReview().findByRole('alert');
  expect(warning).toHaveTextContent('نمایهٔ فعلی این استان');
  expect(warning).toHaveTextContent('قابل اعمال نیست');
  expectReadOnlyFile();
  expectNoCorrection();
  expect(preview()).toBeNull();
  expect(download()).toBe(draft);
  expect(container.innerHTML).not.toContain(source);
});

it.each(['reset', 'discard', 'close', 'replace'])(
  'ignores a late retry after %s',
  async (action) => {
    boot(['insurance']);
    toggle('مدیریت موجودی انبار');
    const draft = download();
    const retry = await pickWithReadFailure(raw);
    const finish = holdFileRead(() => fireEvent.click(retry));
    expect(fileReview().getByRole('status')).toHaveTextContent('در حال بررسی فایل طرح…');
    if (action === 'reset') reset();
    if (action === 'discard')
      fireEvent.click(fileReview().getByRole('button', { name: 'کنار گذاشتن فایل' }));
    if (action === 'close') {
      fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
      fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
    }
    if (action === 'replace') {
      pick(file('null'));
      expect(await fileReview().findByRole('alert')).toHaveTextContent('معتبر نیست');
    }
    await act(finish);
    if (action === 'replace') {
      expect(fileReview().getByRole('alert')).toHaveTextContent('معتبر نیست');
      expectReadOnlyFile();
    } else {
      expect(fileReview().queryByRole('alert')).toBeNull();
      expect(fileReview().queryByRole('button')).toBeNull();
    }
    expect(preview()).toBeNull();
    expect(download()).toBe(action === 'reset' ? '' : draft);
  },
);

it('rejects unchanged plans and clears an earlier review even when the new file cannot be read', async () => {
  const { container } = boot(['insurance']);
  pick(file(JSON.stringify({ ...plan, modules: ['insurance'] })));
  expect(await screen.findByRole('alert')).toHaveTextContent('با وضعیت فعلی یکسان');
  pick(file(raw));
  expect(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
  const unreadable = file(raw);
  jest.spyOn(unreadable, 'slice').mockImplementation(() => {
    throw new Error('private-error');
  });
  pick(unreadable);
  expect(await screen.findByRole('alert')).toHaveTextContent('خواندن فایل ممکن نشد');
  expect(container.innerHTML).not.toContain('private');
  expect(preview()).toBeNull();
  reset();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(undoReset()).toBeNull();
  expect(getPlan()).toBeNull();
});

function openIncompleteCatalog(): void {
  render(
    <ProvincePlanner
      source={plan.source}
      options={catalogWithServices([
        { id: 'insurance', label: 'بیمه', selected: true, requires: [] },
        { id: 'parts', label: 'سفارش مستقیم قطعات', selected: false, requires: [] },
        { id: 'inventory', label: 'وابسته', selected: false, requires: ['rfq'] },
        {
          id: 'return-shipments',
          label: 'مجزا',
          selected: false,
          requires: ['parts'],
        },
        {
          id: 'rfq',
          label: 'استعلام محرمانهٔ قیمت',
          selected: false,
          requires: ['procurement'],
        },
      ])}
    >
      وضعیت فعلی
    </ProvincePlanner>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
}

it('blocks unavailable transitive dependencies only while retaining the dependent local module', async () => {
  openIncompleteCatalog();
  toggle('وابسته');
  toggle('مجزا');
  const region = await reviewReplacement(raw);
  const diff = within(region);
  const keepDependent = diff.getByRole('checkbox', { name: 'حفظ وابسته' });
  fireEvent.click(keepDependent);
  fireEvent.click(diff.getByRole('checkbox', { name: 'حفظ مجزا' }));
  expect(region).toHaveTextContent('در فهرست ماژول‌ها موجود نیست');
  expect(diff.getByRole('button', { name: replaceName })).toBeDisabled();
  expect(getPlan()).toBeNull();
  fireEvent.click(keepDependent);
  expect(region).not.toHaveTextContent('در فهرست ماژول‌ها موجود نیست');
  expect(diff.getByRole('button', { name: replaceName })).toBeEnabled();
  confirmReplacement();
  expect(download()).toBe(JSON.stringify({ ...plan, modules: ['parts', 'return-shipments'] }));
  fireEvent.click(screen.getByRole('button', { name: undoName }));
  expect(checkedModules()).toEqual(['بیمه', 'وابسته', 'مجزا']);
  expect(getPlan()).toBeNull();
});

it('blocks even independent stale choices when a different file chain is incomplete', async () => {
  openIncompleteCatalog();
  pick(
    file(
      JSON.stringify({ ...plan, source: evidence.targetDigest, modules: ['inventory', 'parts'] }),
    ),
  );
  const warning = await fileReview().findByRole('alert');
  expect(warning).toHaveTextContent('در فهرست ماژول‌ها موجود نیست');
  expect(staleDraft()).toHaveTextContent('سفارش مستقیم قطعات');
  expect(within(staleDraft()).queryByRole('button')).toBeNull();
  expectReadOnlyFile();
  expect(checkedModules()).toEqual(['بیمه']);
  expect(getPlan()).toBeNull();
});

it('fails closed if a required module is missing from the available options', async () => {
  openIncompleteCatalog();
  for (const label of ['وابسته', 'استعلام محرمانهٔ قیمت']) {
    expect(screen.getByRole('checkbox', { name: label })).toHaveAccessibleDescription(
      'فهرست پیش‌نیازهای این ماژول ناقص است.',
    );
    expect(screen.queryByRole('button', { name: additionName(label) })).toBeNull();
  }
  expect(screen.getByRole('button', { name: additionName('مجزا') })).toBeEnabled();
  pick(file(JSON.stringify({ ...plan, source: evidence.targetDigest, modules: ['inventory'] })));
  const stale = await fileReview().findByRole('alert');
  expect(stale).toHaveTextContent('در فهرست ماژول‌ها موجود نیست');
  expect(within(stale).getByText(inactiveInFile).nextElementSibling?.textContent).toBe('وابسته');
  expectReadOnlyFile();
  expect(within(staleDraft()).queryByRole('link')).toBeNull();
  toggle('بیمه');
  toggle('وابسته');
  toggle('استعلام محرمانهٔ قیمت');
  expect(staleDraft()).toHaveTextContent('مقایسه کامل نیست');
  expect(staleDraft()).not.toHaveTextContent(staleDraftMatch);
  expect(getPlan()).toBeNull();
  reset();
  pick(file(JSON.stringify({ ...plan, modules: ['rfq'] })));
  expect(await screen.findByRole('alert')).toHaveTextContent('پیش‌نیازهای ماژول');
  expect(preview()).toBeNull();
  expectNoCorrection();
  pick(file(JSON.stringify({ ...plan, modules: ['inventory'] })));
  expect(await screen.findByRole('alert')).toHaveTextContent('در فهرست ماژول‌ها موجود نیست');
  expectNoCorrection();
  expect(preview()).toBeNull();
  expectNoAdditions();
  toggle('استعلام محرمانهٔ قیمت');
  expect(screen.getByRole('status')).toHaveTextContent('در فهرست ماژول‌ها موجود نیست');
  expectNoModuleCompletion();
  expect(getPlan()).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'کنار گذاشتن فایل' }));
  toggle('استعلام محرمانهٔ قیمت');
  toggle('وابسته');
  expect(screen.getByRole('status')).toHaveTextContent('در فهرست ماژول‌ها موجود نیست');
  expect(screen.queryByRole('region', { name: completionTitle })).toBeNull();
  expect(screen.queryByRole('button', { name: 'افزودن پیش‌نیازها' })).toBeNull();
  expect(screen.getByRole('checkbox', { name: 'استعلام محرمانهٔ قیمت' })).not.toBeChecked();
  expectNoModuleCompletion();
  expect(screen.getByRole('checkbox', { name: 'وابسته' })).toHaveAccessibleDescription(
    'فهرست پیش‌نیازهای این ماژول ناقص است.',
  );
  expect(getPlan()).toBeNull();

  toggle('مجزا');
  fireEvent.click(completionFor('مجزا'));
  expect(checkedModules()).toEqual(['بیمه', 'سفارش مستقیم قطعات', 'وابسته', 'مجزا']);
  expectNoModuleCompletion();
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: undoCompletionName }));
  toggle('مجزا');

  pick(file(raw));
  expect(await previewAdditions()).toHaveTextContent('در فهرست ماژول‌ها موجود نیست');
  confirmAdditions();
  expect(checkedModules()).toEqual(['بیمه', 'سفارش مستقیم قطعات', 'وابسته']);
  expect(screen.queryByRole('region', { name: completionTitle })).toBeNull();
  expect(getPlan()).toBeNull();

  toggle('مجزا');
  toggle('سفارش مستقیم قطعات');
  expect(screen.getByRole('alert')).toHaveTextContent('فهرست پیش‌نیازهای «وابسته» ناقص است.');
  expect(screen.queryByRole('button', { name: repairRemovalName })).toBeNull();
  expect(confirmRemoval()).toBeDisabled();
  expect(getPlan()).toBeNull();
});

it('shows shared services unchanged for an RFQ and drops the open review on a province change', async () => {
  const modules: ProvinceModule[] = ['parts', 'procurement'];
  const { rerender } = boot(modules);
  toggle('استعلام محرمانهٔ قیمت');
  const exported = download();
  reset();
  expect(undoReset()).toBeEnabled();
  pick(file(exported));
  const review = within(screen.getByRole('region', { name: 'بررسی فایل طرح' }));
  expect(await review.findByText('سرویس‌های موردنیاز تغییری نمی‌کنند.')).toBeInTheDocument();
  expect(review.getByText('فعال‌سازی').parentElement).toHaveTextContent('استعلام محرمانهٔ قیمت');
  expect(getPlan()).toBeNull();
  jest
    .mocked(provinceProfile)
    .mockReturnValue(parseProvinceProfile({ provinceId: 'another', modules }));
  rerender(<ProvinceConfiguration />);
  fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  expect(preview()).toBeNull();
  expect(undoReset()).toBeNull();
  expect(getPlan()).toBeNull();
});

it('rejects empty, multiple, oversized or inconsistent files before reading any bytes', async () => {
  boot(['insurance']);
  const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
  const oversized = file(raw.padEnd(limit - 1) + 'آ');
  const longer = file(raw.padEnd(limit) + 'x');
  const shorter = file(raw);
  jest.spyOn(longer, 'size', 'get').mockReturnValue(limit);
  jest.spyOn(shorter, 'size', 'get').mockReturnValue(limit);
  for (const files of [[oversized], [file('')], [file(raw), oversized], [longer], [shorter]]) {
    pick(...files);
    expect(await screen.findByRole('alert')).toHaveTextContent('۴۰۹۶ بایت');
    expect(preview()).toBeNull();
  }
  expect(read).not.toHaveBeenCalled();
});

it.each([
  ['aborted', 'خواندن فایل ممکن نشد'],
  ['short', '۴۰۹۶ بایت'],
])('fails closed when the read is %s even with a valid plan prefix', async (outcome, message) => {
  boot(['insurance']);
  const read = FileReader.prototype.readAsArrayBuffer;
  jest.spyOn(FileReader.prototype, 'readAsArrayBuffer').mockImplementationOnce(function (
    this: FileReader,
  ) {
    read.call(this, file(raw));
    if (outcome === 'aborted') this.abort();
  });
  pick(file(raw + ' '));
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(preview()).toBeNull();
  expect(getPlan()).toBeNull();
  if (outcome === 'aborted') {
    fireEvent.click(fileReview().getByRole('button', { name: retryReadName }));
    expect(await fileReview().findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
    expect(getPlan()).toBeNull();
  } else expectReadOnlyFile();
});

it('reads a bounded slice at exactly 4096 bytes and lets the operator discard a review', async () => {
  boot(['insurance']);
  const atLimit = file(raw.padEnd(limit));
  const read = jest.spyOn(FileReader.prototype, 'readAsArrayBuffer');
  pick(atLimit);
  expect(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0]?.[0]).not.toBe(atLimit);
  expect(read.mock.calls[0]?.[0].size).toBe(limit);
  expect(getPlan()).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'کنار گذاشتن فایل' }));
  expect(picker()).toHaveFocus();
  expect(preview()).toBeNull();
  pick(atLimit);
  expect(await screen.findByRole('button', { name: 'پیش‌نمایش طرح فایل' })).toBeEnabled();
  reset();
  expect(preview()).toBeNull();
  expect(getPlan()).toBeNull();
});

it.each(['reset', 'close', 'replace'])('ignores a late file read after %s', async (action) => {
  boot(['insurance']);
  const finish = pickPendingFile();
  expect(screen.getByText('در حال بررسی فایل طرح…')).toBeInTheDocument();
  if (action === 'reset') reset();
  if (action === 'close') {
    fireEvent.click(screen.getByRole('button', { name: 'نمایش وضعیت فعلی' }));
    fireEvent.click(screen.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }));
  }
  if (action === 'replace') {
    pick(file('null'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  }
  await act(finish);
  if (action === 'replace') expect(screen.getByRole('alert')).toHaveTextContent('معتبر نیست');
  else expect(screen.queryByRole('alert')).toBeNull();
  expect(preview()).toBeNull();
  expect(getPlan()).toBeNull();
});
