import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  loadProvinceProfile,
  PROVINCE_MODULE_REGISTRY,
  provinceServices,
  type ProvinceModule,
} from '@rasta/config';

import { LAYOUT_ORIGIN } from './layout/constants';
import { test, expect, type Locator, type Page } from './expect';
import { installLayoutSession } from './layout/harness';

/**
 * The portal on a phone, with its pages **populated** (demo run 2026-10-24,
 * defect 5: a 16-item menu filling the first screen, wallet and product pages
 * 559 px and 481 px wide at a 390 px screen, the offers table's last column cut
 * off).
 *
 * It runs against a second copy of the portal wired to a fixture gateway
 * (`layout/mock-gateway.mjs`, started by `playwright.config.ts`) so that each
 * page has rows as long as real ones, and needs no live stack. A layout check
 * against an empty page proves nothing, so every page first asserts it is
 * populated, and the viewport is checked to be the width asked for (a page
 * with no viewport tag would be laid out at 980 px and pass any width check).
 *
 * Explicit widths, not a device: 360 px is the narrowest phone in use, 390 px
 * the one of the demo, and the config's `mobile` project (Pixel 5, 393 px) is a
 * different thing. 1280 px proves the desktop menu is untouched.
 */

const PRODUCT = 'PRD_01J9ZK4W8Q2M6R1T5V7X3C0001';
const ORDER = 'ORD_01J9ZK4W8Q2M6R1T5V7X3C0001';

// Match the all-module default in web-servers.ts. Never infer availability from
// the response under test: a failed enabled page must still fail its row checks.
const allModules = Object.keys(PROVINCE_MODULE_REGISTRY) as ProvinceModule[];
const profile =
  process.env.RASTA_PROVINCE_PROFILE === undefined
    ? { provinceId: 'playwright-fixture', modules: allModules }
    : loadProvinceProfile();
const services = provinceServices(profile);
const fullProfile = profile.modules.length === allModules.length;
const parts = profile.modules.includes('parts');
const procurement = profile.modules.includes('procurement');
const rfq = profile.modules.includes('rfq');
const wallet = services.has('economic');
const demands = '/procurement/demands';
const discovery = '/procurement/discovery';
const supplierPath = discovery + '?view=supplier';

interface PageCase {
  readonly enabled: boolean;
  readonly itemLink?: string;
  readonly name: string;
  readonly path: string;
  /** Minimum populated table rows, or linked discovery records. */
  readonly rows: number;
  /** A table on this page is wider than a 360 px screen, so it must scroll in its box. */
  readonly wide: boolean;
}

const PAGES: readonly PageCase[] = [
  { name: 'wallet', enabled: wallet, path: '/wallet', rows: 9, wide: true },
  { name: 'product offers', enabled: parts, path: `/marketplace/${PRODUCT}`, rows: 3, wide: true },
  { name: 'catalogue', enabled: parts, path: '/marketplace', rows: 6, wide: true },
  {
    name: 'maintenance list',
    enabled: services.has('maintenance'),
    path: '/maintenance',
    rows: 8,
    wide: true,
  },
  { name: 'drivers', enabled: services.has('fleet'), path: '/drivers', rows: 5, wide: true },
  { name: 'order', enabled: parts, path: `/orders/${ORDER}`, rows: 3, wide: false },
  {
    name: 'grouped demands',
    enabled: procurement,
    path: discovery + '?view=aggregations',
    itemLink: discovery + '/aggregations/AGG_',
    rows: 3,
    wide: false,
  },
  {
    name: 'confidential RFQ invitations',
    enabled: rfq,
    path: supplierPath,
    itemLink: discovery + '/RFQ_',
    rows: 3,
    wide: false,
  },
];

const economicNav = wallet && process.env.WEB_ECONOMIC_NAV_AVAILABLE !== 'false';
// Use a server-rendered page for the menu, including without JavaScript.
// Discovery streams its sidebar inside a loading boundary.
const menuPath = economicNav ? '/wallet' : parts ? '/marketplace' : procurement ? demands : '/';

async function expectMenu(nav: Locator): Promise<void> {
  const links = nav.getByRole('link');
  if (fullProfile) expect(await links.count()).toBeGreaterThanOrEqual(14);
  for (const [href, enabled] of [
    ['/', true],
    ['/assets', true],
    ['/wallet', economicNav],
    ['/orders', parts],
    ['/marketplace', parts],
    [demands, procurement],
    [discovery, procurement],
    ['/maintenance', services.has('maintenance')],
    ['/drivers', services.has('fleet')],
  ] as const) {
    const link = nav.locator(`a[href="${href}"]`);
    if (enabled) await expect(link).toBeVisible();
    else await expect(link).toHaveCount(0);
  }
  const invitations = nav.getByRole('link', { name: 'دعوت‌نامه‌های استعلام قیمت' });
  if (rfq) await expect(invitations).toBeVisible();
  else {
    await expect(invitations).toHaveCount(0);
    await expect(nav.getByRole('link', { name: 'استعلام‌های خرید' })).toHaveCount(0);
  }
  if (economicNav) await expect(nav.getByRole('link', { name: 'کیف پول' })).toBeVisible();
  await expect(nav.locator(`a[href="${menuPath}"]`)).toHaveAttribute('aria-current', 'page');
}

const PHONES = [360, 390] as const;

const browserErrors = new WeakMap<Page, string[]>();

function trackBrowserErrors(page: Page): void {
  const errors: string[] = [];
  browserErrors.set(page, errors);
  page.on('pageerror', (error) => errors.push(error.message));
}

async function pageOverflow(page: Page) {
  return page.evaluate(() => ({
    innerWidth: window.innerWidth,
    html: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
}

async function expectRtlLayout(page: Page, width: number): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const size = await pageOverflow(page);
  expect(size.innerWidth).toBe(width);
  expect(Math.max(size.body, size.html)).toBeLessThanOrEqual(width);
}

function changeWithoutInventory(): { format: string; source: string; modules: ProvinceModule[] } {
  return {
    format: 'province-change-v1',
    source: createHash('sha256')
      .update(JSON.stringify([profile.provinceId, [...allModules].sort()]))
      .digest('hex'),
    modules: allModules.filter((key) => key !== 'inventory' && key !== 'return-shipments').sort(),
  };
}

async function openProvincePlanner(page: Page): Promise<{
  inventory: Locator;
  returns: Locator;
  insurance: Locator;
  comparison: Locator;
  link: Locator;
}> {
  await installLayoutSession(page.context(), 'platform');
  trackBrowserErrors(page);
  expect((await page.goto('/platform'))?.status()).toBe(200);
  await page.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' }).click();
  return {
    inventory: page.getByRole('checkbox', { name: 'مدیریت موجودی انبار', exact: true }),
    returns: page.getByRole('checkbox', { name: 'حمل مرجوعی قطعات', exact: true }),
    insurance: page.getByRole('checkbox', { name: 'بیمه', exact: true }),
    comparison: page.getByRole('region', { name: 'مقایسه با وضعیت فعلی' }),
    link: page.getByRole('button', { name: 'دریافت فایل طرح', exact: true }),
  };
}

// A fixture pin must match the configured province. The server verifies the
// review scope on download. The draft itself stays in the browser.
if (fullProfile) {
  for (const width of [360, 1280]) {
    test.describe('province module planner ' + width, () => {
      test.use({
        viewport: { width, height: 800 },
        isMobile: width === 360,
        hasTouch: width === 360,
      });
      test('compares both offline CLI manifests without uploading them', async ({
        context,
        page,
      }, info) => {
        await installLayoutSession(context, 'platform');
        trackBrowserErrors(page);
        const dir = info.outputPath('manifests');
        await mkdir(dir, { recursive: true });
        const destinations = [...services].map((id) => 'rasta_' + id.replaceAll('-', '_'));
        await Promise.all(
          destinations.map((name) =>
            writeFile(join(dir, name + '.dump'), 'isolated fixture for ' + name),
          ),
        );
        function cli(...args: string[]): Buffer {
          return execFileSync(
            process.execPath,
            [join(__dirname, '../../../scripts/province-bundle-plan.mjs'), ...args],
            {
              input: JSON.stringify(destinations),
              env: { NODE_ENV: 'test', RASTA_PROVINCE_PROFILE: JSON.stringify(profile) },
              timeout: 15_000,
            },
          );
        }
        const restore = cli('--create-restore-manifest');
        const backup = cli('--create-dump-manifest', dir);
        const files = [backup, restore].map((buffer, i) => ({
          name: 'operator-only-' + i + '.json',
          mimeType: 'application/json',
          buffer,
        }));
        await page.goto('/platform');
        const summary = page.getByText('بررسی پوشش پشتیبان');
        await summary.click();
        const picker = page.getByLabel('انتخاب دو فهرست');
        const requests: string[] = [];
        page.on('request', (request) => {
          if (request.method() !== 'GET' || request.url().includes('operator-only-'))
            requests.push(request.method());
        });
        await picker.setInputFiles(files);
        await expect(page.getByText(/سرویس موردنیاز را پوشش/)).toBeVisible();
        await expect(page.getByText(/بررسی و بازیابی را در محیط جداگانه/)).toBeVisible();
        expect(await picker.inputValue()).toBe('');
        const size = await pageOverflow(page);
        expect(Math.max(size.body, size.html)).toBeLessThanOrEqual(size.innerWidth);
        await picker.setInputFiles([files[0], { ...files[1], buffer: Buffer.from('{}') }]);
        await expect(page.getByText(/دو فهرست معتبر/)).toBeVisible();
        await expect(page.getByText(/سرویس موردنیاز را پوشش/)).toHaveCount(0);
        await summary.click();
        await expect(page.getByText(/دو فهرست معتبر/)).toHaveCount(0);
        await summary.click();
        await expect(page.getByRole('button', { name: 'پاک کردن نتیجه' })).toHaveCount(0);
        expect(requests).toEqual([]);
        expect(browserErrors.get(page)).toEqual([]);
      });
      test('checks dependencies and exports the selected change', async ({ page }) => {
        const { inventory, returns, insurance, comparison, link } = await openProvincePlanner(page);
        const warning = comparison.getByRole('alert');
        const reset = page.getByRole('button', { name: 'بازنشانی انتخاب‌ها' });
        const expectOriginal = async (): Promise<void> => {
          await expect(warning).toHaveCount(0);
          await expect(inventory).toBeChecked();
          await expect(returns).toBeChecked();
          await expect(insurance).toBeChecked();
          await expect(link).toHaveCount(0);
          await expect(reset).toBeDisabled();
        };

        // Start with an exportable draft so the warning must suppress an existing download.
        await insurance.uncheck();
        await expect(link).toBeVisible();
        await inventory.click();
        await expect(comparison).toBeFocused();
        await expect(warning).toContainText('حذف «مدیریت موجودی انبار» از پیش‌نویس؟');
        await expect(warning.getByRole('listitem')).toHaveText(['حمل مرجوعی قطعات']);
        await expect(inventory).toBeChecked();
        await expect(returns).toBeChecked();
        await expect(link).toHaveCount(0);
        await expectRtlLayout(page, width);
        await warning.getByRole('button', { name: 'انصراف' }).click();
        await expect(inventory).toBeFocused();
        await expect(warning).toHaveCount(0);
        await expect(insurance).not.toBeChecked();
        await expect(link).toBeVisible();

        await insurance.check();
        await expectOriginal();

        await inventory.click();
        await warning.getByRole('button', { name: 'تأیید حذف از پیش‌نویس' }).click();
        await expect(warning).toHaveCount(0);
        await expect(inventory).not.toBeChecked();
        await expect(returns).not.toBeChecked();
        await expect(link).toBeVisible();
        await expectRtlLayout(page, width);
        const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
        expect(download.suggestedFilename()).toBe('rasta-province-change.json');
        const raw = await readFile(await download.path(), 'utf8');
        expect(raw).toBe(JSON.stringify(changeWithoutInventory()));
        await reset.click();
        await expectOriginal();
        expect(browserErrors.get(page)).toEqual([]);
      });

      test('adds missing prerequisites without discarding other changes', async ({ page }) => {
        const { inventory, returns, insurance, comparison, link } = await openProvincePlanner(page);
        const add = comparison.getByRole('button', { name: 'افزودن پیش‌نیازها' });
        await insurance.uncheck();
        await returns.uncheck();
        await inventory.uncheck();
        await expect(link).toBeVisible();

        await returns.check();
        await expect(inventory).not.toBeChecked();
        await expect(comparison.getByRole('status')).toContainText('مدیریت موجودی انبار');
        await expect(link).toHaveCount(0);
        await expect(add).toBeVisible();
        await expectRtlLayout(page, width);
        await add.click();
        await expect(inventory).toBeChecked();
        await expect(returns).toBeChecked();
        await expect(insurance).not.toBeChecked();
        await expect(add).toHaveCount(0);
        await expect(link).toBeVisible();
        expect(browserErrors.get(page)).toEqual([]);
      });
    });
  }

  test('province planner is absent even for an administrator with audit authority', async ({
    context,
    page,
  }) => {
    await installLayoutSession(context, 'platform-auditor');
    const response = await page.goto('/platform');
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('heading', { name: 'مدیریت سامانه', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'پیکربندی استان' })).toHaveCount(0);
    await expect(page.getByText('بررسی پوشش پشتیبان')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'بررسی تغییر ماژول‌ها' })).toHaveCount(0);
  });
}

const catalogueCases = ['unreadable JSON', 'invalid price', 'HTTP 503'] as const;

async function checkBuyerCatalogue(
  page: Page,
  width: number,
  outcome: (typeof catalogueCases)[number],
): Promise<void> {
  const context = page.context();
  await installLayoutSession(context, 'buyer');
  trackBrowserErrors(page);
  const blocked: string[] = [];
  const sentReferrer: boolean[] = [];
  await context.route('**/*', (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === LAYOUT_ORIGIN && request.method() === 'GET') {
      if (url.pathname.startsWith('/_next/static/')) return route.continue();
      // The portal shell prefetches the global search link without any search terms.
      if (
        url.pathname === '/search' &&
        request.resourceType() === 'fetch' &&
        request.headers().rsc === '1' &&
        [...url.searchParams.keys()].every((key) => key === '_rsc')
      ) {
        return route.continue();
      }
      if (url.pathname === '/marketplace' && request.isNavigationRequest()) {
        sentReferrer.push('referer' in request.headers());
        return route.continue();
      }
    }
    blocked.push([request.method(), request.resourceType()].join(' '));
    return route.abort();
  });

  expect((await page.goto('/marketplace'))?.status()).toBe(200);
  const table = page.getByRole('table');
  await expect(table.locator('tbody tr')).toHaveCount(6);
  const form = page.getByRole('form', { name: 'جست‌وجوی کالا و خدمت' });
  await expect(form).toHaveAttribute('method', 'get');
  const ctx = await form.locator('input[name="ctx"]').inputValue();
  expect(ctx).toBeTruthy();
  const terms = {
    'unreadable JSON': 'شیلنگ + بدنه',
    'invalid price': 'شیلنگ & واشر',
    'HTTP 503': `شیلنگ + مهره & واشر ${randomUUID()}`,
  };
  const search = { q: terms[outcome], category: 'قطعات یدکی', sort: 'LEAD_TIME_ASC', limit: '50' };
  const q = form.getByRole('searchbox', { name: 'جست‌وجو' });
  const category = form.getByRole('searchbox', { name: 'دسته' });
  const quantity = form.getByLabel('تعداد درخواستی (اختیاری)');
  const sort = form.getByRole('combobox', { name: 'ترتیب' });
  const limit = form.getByRole('combobox', { name: 'تعداد نتایج' });
  await q.fill(`  ${search.q}  `);
  await category.fill(search.category);
  await quantity.fill('۱۵');
  await sort.selectOption(search.sort);
  await limit.selectOption(search.limit);
  await form.getByRole('button', { name: 'جست‌وجو' }).click();

  const error = page.getByRole('main').getByRole('alert');
  const retry = page.getByRole('link', { name: 'تلاش دوباره برای جست‌وجوی کالا و خدمت' });
  await expect(error).toBeVisible();
  await expect(table).toHaveCount(0);
  await expect(page.getByText(PRODUCT)).toHaveCount(0);
  await expectRtlLayout(page, width);
  expect(sentReferrer).toHaveLength(2);
  if (outcome !== 'HTTP 503') {
    await expect(error).toHaveAttribute('data-error-code', 'CONTRACT_MISMATCH');
    await expect(error).toContainText('پاسخ فهرست کالا و خدمت معتبر نیست و نمایش داده نمی‌شود.');
    await expect(page.getByRole('main').getByRole('link', { name: /تلاش دوباره/ })).toHaveCount(0);
    await expect(page.locator('a[href*="retryContext"]')).toHaveCount(0);
  } else {
    await expect(error).toHaveAttribute('data-error-code', 'UPSTREAM_503');
    await expect(error).toContainText('فهرست کالا و خدمت در دسترس نیست.');
    await expect(retry).toHaveAttribute('referrerpolicy', 'no-referrer');
    const url = new URL((await retry.getAttribute('href')) ?? '', LAYOUT_ORIGIN);
    expect(url.origin + url.pathname).toBe(LAYOUT_ORIGIN + '/marketplace');
    expect(url.username + url.password + url.hash).toBe('');
    const expected = { ...search, quantity: '15', ctx, retryContext: expect.any(String) };
    expect(url.searchParams.size).toBe(Object.keys(expected).length);
    expect(Object.fromEntries(url.searchParams)).toEqual(expected);
    expect(url.searchParams.get('retryContext')).toBeTruthy();

    await retry.click();
    await expect(table.locator('tbody tr')).toHaveCount(1);
    const matched = new URL(
      (await table.getByRole('link').getAttribute('href')) ?? '',
      LAYOUT_ORIGIN,
    );
    expect(matched.origin + matched.pathname).toBe(LAYOUT_ORIGIN + '/marketplace/' + PRODUCT);
    expect(matched.username + matched.password + matched.hash).toBe('');
    const filters = { ...search, quantity: '15', ctx };
    expect(matched.searchParams.size).toBe(Object.keys(filters).length);
    expect(Object.fromEntries(matched.searchParams)).toEqual(filters);
    await expect(table.getByRole('link')).toHaveAttribute('referrerpolicy', 'no-referrer');
    await expect(table.getByText('ناموجود برای سفارش')).toBeVisible();
    await expect(error).toHaveCount(0);
    await expect(retry).toHaveCount(0);
    await expect(q).toHaveValue(search.q);
    await expect(category).toHaveValue(search.category);
    await expect(quantity).toHaveValue('15');
    await expect(sort).toHaveValue(search.sort);
    await expect(limit).toHaveValue(search.limit);
    await expectRtlLayout(page, width);
    expect(sentReferrer).toHaveLength(3);
    expect(sentReferrer[2]).toBe(false);
  }
  expect(blocked).toEqual([]);
  expect(browserErrors.get(page)).toEqual([]);
}

for (const width of [390, 1280]) {
  test.describe(`read-only review at ${width} px`, () => {
    test.use({
      viewport: { width, height: 800 },
      isMobile: width === 390,
      hasTouch: width === 390,
      serviceWorkers: 'block',
    });

    if (parts) {
      for (const outcome of catalogueCases) {
        test(`buyer catalogue handles ${outcome}`, async ({ page }) => {
          await checkBuyerCatalogue(page, width, outcome);
        });
      }
    }

    if (fullProfile) {
      test('province-change-v1 stays local and requires a valid, explicit preview', async ({
        context,
        page,
      }) => {
        const { inventory, returns, insurance, comparison, link } = await openProvincePlanner(page);
        const review = page.getByRole('region', { name: 'بررسی فایل طرح' });
        const picker = review.getByLabel('انتخاب فایل طرح');
        const preview = review.getByRole('button', { name: 'پیش‌نمایش طرح فایل' });
        await expect(review).toBeVisible();

        // Only a download may check the opaque review key. Block unexpected traffic
        // across the context and never put request bodies or tokens in test output.
        const plan = changeWithoutInventory();
        const requests: string[] = [];
        let checking = false;
        await context.route('**/*', (route) => {
          const request = route.request();
          if (
            checking &&
            request.method() === 'POST' &&
            request.url() === page.url() &&
            request.headers()['next-action'] &&
            /^\[\{"reviewKey":"[0-9a-f]{64}","csrfToken":"[^"]+"\}\]$/.test(
              request.postData() ?? '',
            )
          ) {
            checking = false;
            return route.continue();
          }
          requests.push(request.method());
          return route.abort();
        });
        const choose = (value: unknown): Promise<void> =>
          picker.setInputFiles({
            name: 'rasta-province-change.json',
            mimeType: 'application/json',
            buffer: Buffer.from(JSON.stringify(value)),
          });
        const expectOriginal = async (): Promise<void> => {
          await expect(inventory).toBeChecked();
          await expect(returns).toBeChecked();
          await expect(insurance).toBeChecked();
          await expect(link).toHaveCount(0);
          await expect(picker).toHaveValue('');
        };

        // An invalid replacement must also revoke an already reviewed candidate.
        await choose(plan);
        await expect(preview).toBeEnabled();
        for (const [invalid, message] of [
          [{ ...plan, source: '0'.repeat(64) }, 'طرح با نمایهٔ فعلی این استان هم‌خوان نیست'],
          [{ ...plan, modules: [...plan.modules, 'unknown-module'].sort() }, 'فایل طرح معتبر نیست'],
        ] as const) {
          await choose(invalid);
          await expect(review.getByRole('alert')).toContainText(message);
          await expect(preview).toHaveCount(0);
          await expectOriginal();
        }

        // The return module needs inventory. A suggested correction must stay local,
        // revoke the old preview and leave the draft alone, even after review.
        await choose(plan);
        await expect(preview).toBeEnabled();
        await choose({ ...plan, modules: [...plan.modules, 'return-shipments'].sort() });
        const warning = review.getByRole('alert');
        await expect(warning).toContainText('پیش‌نیازهای ماژول‌ها در فایل کامل نیست.');
        await expect(warning.getByRole('listitem')).toHaveText([
          'مدیریت موجودی انبار برای حمل مرجوعی قطعات',
        ]);
        const correct = review.getByRole('button', { name: 'پیش‌نمایش طرح با پیش‌نیازها' });
        const apply = review.getByRole('button', { name: 'اعمال طرح اصلاح‌شده در پیش‌نویس' });
        await expect(correct).toBeEnabled();
        await expect(apply).toHaveCount(0);
        await expect(preview).toHaveCount(0);
        await expectOriginal();
        await expectRtlLayout(page, width);
        await correct.click();
        await expect(review.getByRole('status')).toHaveText(
          'تغییرهای طرح اصلاح‌شده نسبت به وضعیت فعلی',
        );
        await expect(review).toContainText('ماژول‌های این طرح با وضعیت فعلی یکسان است.');
        await expect(correct).toHaveCount(0);
        await expect(apply).toHaveCount(0);
        await expect(preview).toHaveCount(0);
        await expectOriginal();
        await expectRtlLayout(page, width);

        await choose(plan);
        await expect(review.getByRole('status')).toHaveText('تغییرهای فایل نسبت به وضعیت فعلی');
        await expect(review).toContainText('مدیریت موجودی انبار');
        await expect(review).toContainText('حمل مرجوعی قطعات');
        await expectOriginal();
        await expectRtlLayout(page, width);
        await preview.click();
        await expect(comparison).toBeFocused();
        await expect(preview).toHaveCount(0);
        await expect(inventory).not.toBeChecked();
        await expect(returns).not.toBeChecked();
        await expectRtlLayout(page, width);
        const expectDownload = async (expected: typeof plan): Promise<void> => {
          checking = true;
          const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
          expect(checking).toBe(false);
          expect(download.suggestedFilename()).toBe('rasta-province-change.json');
          expect(await readFile(await download.path(), 'utf8')).toBe(JSON.stringify(expected));
        };
        await expectDownload(plan);

        // Restoring inventory still leaves insurance off, so this repair differs from
        // both the active profile and the draft we just downloaded.
        const repaired = {
          ...plan,
          modules: allModules.filter((key) => key !== 'insurance').sort(),
        };
        const replacement = review.getByRole('region', { name: 'مقایسه با پیش‌نویس' });
        const confirm = replacement.getByRole('button', { name: 'جایگزینی پیش‌نویس' });
        const expectDraft = async (): Promise<void> => {
          await expect(inventory).not.toBeChecked();
          await expect(returns).not.toBeChecked();
          await expect(insurance).toBeChecked();
          await expect(link).toBeEnabled();
          await expect(link).not.toHaveAttribute('href', /.*/);
          await expect(picker).toHaveValue('');
          await expectRtlLayout(page, width);
        };
        const previewRepair = async (): Promise<void> => {
          await choose({ ...plan, modules: repaired.modules.filter((key) => key !== 'inventory') });
          await expect(warning.getByRole('listitem')).toHaveText([
            'مدیریت موجودی انبار برای حمل مرجوعی قطعات',
          ]);
          await expect(preview).toHaveCount(0);
          await expect(apply).toHaveCount(0);
          await expect(replacement).toHaveCount(0);
          await expectDraft();
          await correct.click();
          await expect(review.getByRole('status')).toBeFocused();
          await expect(review.getByText('بیمه', { exact: true })).toBeVisible();
          await expect(apply).toBeEnabled();
          await expect(replacement).toHaveCount(0);
          await expectDraft();
        };
        const keepInsurance = replacement.getByRole('checkbox', { name: 'حفظ بیمه', exact: true });
        const requestReplacement = async (): Promise<void> => {
          await previewRepair();
          await apply.click();
          await expect(replacement).toBeFocused();
          await expect(keepInsurance).not.toBeChecked();
          // Replacement restores inventory and return shipments to the draft.
          // Only insurance is removed compared with the active profile.
          await expect(
            replacement.getByText('تفاوت پیش‌نویس جایگزین با وضعیت فعلی', { exact: true }),
          ).toBeVisible();
          await expect(replacement.locator('dt')).toHaveText([
            'حذف از پیش‌نویس',
            'افزودن به پیش‌نویس',
            'غیرفعال‌سازی',
            'گزینه‌هایی که با اجرای طرح حذف می‌شوند',
          ]);
          await expect(replacement.locator('dd')).toHaveText([
            'بیمه',
            'مدیریت موجودی انبار، حمل مرجوعی قطعات',
            'بیمه',
            'بیمهٔ ماشین‌آلات (انتخاب ماشین)',
          ]);
          await expect(apply).toHaveCount(0);
          await expect(confirm).toBeEnabled();
          await expectDraft();
        };
        const expectCancelled = async (): Promise<void> => {
          await expect(picker).toBeFocused();
          await expect(review.getByRole('status')).toHaveCount(0);
          await expect(warning).toHaveCount(0);
          await expect(apply).toHaveCount(0);
          await expect(replacement).toHaveCount(0);
          await expectDraft();
        };

        await previewRepair();
        await review.getByRole('button', { name: 'کنار گذاشتن فایل' }).click();
        await expectCancelled();
        await requestReplacement();
        // Keeping insurance changes the preview but must not edit the draft.
        await keepInsurance.check();
        await expect(keepInsurance).toBeChecked();
        await expect(replacement.getByText('غیرفعال‌سازی', { exact: true })).toHaveCount(0);
        await expectDraft();
        await replacement.getByRole('button', { name: 'انصراف' }).click();
        await expectCancelled();
        await expectDownload(plan);

        await requestReplacement();
        await confirm.click();
        await expect(comparison).toBeFocused();
        await expect(replacement).toHaveCount(0);
        await expect(review.getByRole('status')).toHaveCount(0);
        await expect(picker).toHaveValue('');
        await expect(inventory).toBeChecked();
        await expect(returns).toBeChecked();
        await expect(insurance).not.toBeChecked();
        await expectRtlLayout(page, width);
        await expectDownload(repaired);
        await page.getByRole('button', { name: 'بازنشانی انتخاب‌ها' }).click();
        await expectOriginal();
        expect(requests).toEqual([]);
        expect(browserErrors.get(page)).toEqual([]);
      });
    }
  });
}

for (const width of PHONES) {
  test.describe(`a ${width} px phone`, () => {
    test.use({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true });

    test.beforeEach(async ({ context, page }) => {
      await installLayoutSession(context);
      trackBrowserErrors(page);
    });

    test.afterEach(({ page }) => {
      // A page that throws in the browser is not a page that was laid out.
      expect(browserErrors.get(page)).toEqual([]);
    });

    if (services.has('supplier')) {
      test('owner can read the private supplier performance on a phone', async ({ page }) => {
        const response = await page.goto('/suppliers/SUP_01J9ZK4W8Q2M6R1T5V7X3C0004');
        expect(response?.status()).toBe(200);
        const panel = page.getByRole('region', { name: 'عملکرد تأمین‌کننده' });
        await expect(panel.getByText('۹۲٫۴۰', { exact: true })).toHaveCount(2);
        await expect(panel.getByText('بدون داده')).toBeVisible();
        await expect(panel.getByRole('progressbar')).toHaveAttribute('value', '92.4');
        const size = await pageOverflow(page);
        expect(Math.max(size.body, size.html)).toBeLessThanOrEqual(size.innerWidth);
      });
    }

    for (const { name, path, rows, wide, enabled, itemLink } of PAGES) {
      if (!enabled) {
        test(`${name}: disabled route returns a private 404`, async ({ page }) => {
          const response = await page.goto(path);
          expect(response?.status()).toBe(404);
          expect(response?.url()).toBe(new URL(path, LAYOUT_ORIGIN).href);
          expect(response?.request().redirectedFrom()).toBeNull();
          expect(response?.headers()['cache-control']).toBe('private, no-store');
          await expect(page.locator('body')).toHaveText('صفحه پیدا نشد.');
          await expect(page.locator('main')).toHaveCount(0);
        });
        continue;
      }
      test(`${name}: nothing makes the page scroll sideways`, async ({ page }) => {
        // The layout session includes SUPPLIER, which excludes the buyer view.
        // Follow the portal's scoped link so pageParams can verify the active tenant.
        let target = path;
        if (path === supplierPath) {
          await page.goto(discovery);
          const tab = page
            .getByRole('navigation', { name: 'بخش تدارکات' })
            .getByRole('link', { name: 'دعوت‌های تأمین‌کننده' });
          const href = await tab.getAttribute('href');
          if (!href) throw new Error('Missing supplier discovery link');
          const url = new URL(href, LAYOUT_ORIGIN);
          expect(url.origin + url.pathname).toBe(LAYOUT_ORIGIN + discovery);
          expect(url.searchParams.get('view')).toBe('supplier');
          expect(url.searchParams.get('ctx')).toBeTruthy();
          target = href;
        }
        const response = await page.goto(target);
        expect(response?.status()).toBe(200);
        expect(response?.url()).toBe(new URL(target, LAYOUT_ORIGIN).href);
        await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

        // Not vacuous: the page is populated and the screen is the width asked for.
        const records = itemLink
          ? page.locator(`main li a[href^="${itemLink}"]`)
          : page.locator('main table tbody tr');
        await expect(records.nth(rows - 1)).toBeVisible();
        expect(await records.count()).toBeGreaterThanOrEqual(rows);
        if (path === supplierPath) {
          await expect(page.locator('main a[href*="/aggregations/"]')).toHaveCount(0);
          await expect(records.first()).toHaveAttribute('href', /[?&]side=SUPPLIER(?:&|$)/);
        }
        const sizes = await pageOverflow(page);
        expect(sizes.innerWidth).toBe(width);

        expect(sizes.html).toBeLessThanOrEqual(sizes.innerWidth);
        expect(sizes.body).toBeLessThanOrEqual(sizes.innerWidth);

        // Every table scrolls inside a named, focusable box.
        const unboxed = await page.evaluate(() =>
          Array.from(document.querySelectorAll('main table'))
            .filter((table) => {
              const box = table.closest('[role="group"]');
              return (
                !box ||
                box.getAttribute('tabindex') !== '0' ||
                !(box.getAttribute('aria-label') ?? '').trim() ||
                getComputedStyle(box).overflowX !== 'auto'
              );
            })
            .map(
              (table) =>
                table.getAttribute('aria-label') ?? table.querySelector('caption')?.textContent,
            ),
        );
        expect(unboxed).toEqual([]);

        if (wide) {
          // The box is doing the work: some table really is wider than its box.
          const scrolling = await page.evaluate(
            () =>
              Array.from(document.querySelectorAll('main [role="group"][tabindex="0"]')).filter(
                (box) => box.scrollWidth > box.clientWidth + 1,
              ).length,
          );
          expect(scrolling).toBeGreaterThan(0);
        }
      });
    }

    if (parts) {
      test('the offers table is reachable and scrollable from the keyboard', async ({ page }) => {
        await page.goto(`/marketplace/${PRODUCT}`);
        const box = page.getByRole('group', { name: 'فهرست پیشنهادهای تأمین‌کنندگان' });
        await box.focus();
        await expect(box).toBeFocused();
        const before = await box.evaluate((element) => element.scrollLeft);
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        // Scrolling by keys is animated by the browser: wait for it, do not sample once.
        await expect.poll(() => box.evaluate((element) => element.scrollLeft)).not.toBe(before);
        // The last column, the one that used to be cut off, can be brought into view
        // by the arrow keys alone (a key scrolls a few dozen pixels at a time).
        const last = box.getByRole('columnheader', { name: 'احراز صلاحیت' });
        const screen = page.viewportSize()!;
        const inView = async () => {
          const rect = await last.boundingBox();
          return rect !== null && rect.x >= 0 && rect.x + rect.width <= screen.width;
        };
        for (let presses = 0; presses < 60 && !(await inView()); presses += 1) {
          await page.keyboard.press('ArrowLeft');
          await page.waitForTimeout(60);
        }
        expect(await inView()).toBe(true);
      });
    }

    test('the menu is collapsed behind a button, and the page starts on screen', async ({
      page,
    }) => {
      await page.goto(menuPath);
      const nav = page.getByRole('navigation', { name: 'ناوبری اصلی' });
      const toggle = nav.getByRole('button', { name: 'منوی ناوبری' });
      await expect(toggle).toBeVisible();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(nav.getByRole('link')).toHaveCount(0);

      const tenant = page.locator('[data-workspace-tenant]');
      await expect(tenant).toHaveText('شرکت پشتیبانی ماشین‌آلات راهسازی و خدمات عمرانی');
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const bounds = await tenant.evaluate((el) => ({
        width: el.clientWidth,
        height: el.clientHeight,
        lineHeight: parseFloat(getComputedStyle(el).lineHeight),
        overflow: el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight,
      }));
      expect(bounds.width).toBeGreaterThan(width * 0.8);
      expect(bounds.height).toBeLessThanOrEqual(bounds.lineHeight * 2 + 10);
      expect(bounds.overflow).toBe(false);

      // The page's own heading is on the first screen, not pushed below sixteen links.
      const heading = await page.getByRole('heading', { level: 1 }).boundingBox();
      expect(heading).not.toBeNull();
      expect(heading!.y + heading!.height).toBeLessThan(300);

      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expectMenu(nav);
    });

    test('Escape closes the menu and returns focus to its button', async ({ page }) => {
      await page.goto(menuPath);
      const nav = page.getByRole('navigation', { name: 'ناوبری اصلی' });
      const toggle = nav.getByRole('button', { name: 'منوی ناوبری' });
      await toggle.click();
      const link = nav.locator(`a[href="${menuPath}"]`);
      await link.focus();
      await expect(link).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(nav.getByRole('link')).toHaveCount(0);
      await expect(toggle).toBeFocused();
    });
  });
}

test.describe('the menu without JavaScript', () => {
  test.use({
    viewport: { width: 390, height: 800 },
    isMobile: true,
    hasTouch: true,
    javaScriptEnabled: false,
  });

  test('is a plain visible list of links, with no button that cannot work', async ({
    context,
    page,
  }) => {
    await installLayoutSession(context);
    await page.goto(menuPath);
    if (menuPath === demands) {
      await expect(page.locator(`main li a[href^="${demands}/DMD_"]`)).toHaveCount(3);
    }
    const nav = page.getByRole('navigation', { name: 'ناوبری اصلی' });
    await expectMenu(nav);
    await expect(nav.getByRole('button')).toHaveCount(0);
  });
});

test.describe('a desktop screen', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('shows the whole menu and no button', async ({ context, page }) => {
    await installLayoutSession(context);
    await page.goto(menuPath);
    const nav = page.getByRole('navigation', { name: 'ناوبری اصلی' });
    await expect(nav.getByRole('button', { name: 'منوی ناوبری' })).toBeHidden();
    await expectMenu(nav);
    const sizes = await pageOverflow(page);
    expect(sizes.html).toBeLessThanOrEqual(sizes.innerWidth);
  });
});
