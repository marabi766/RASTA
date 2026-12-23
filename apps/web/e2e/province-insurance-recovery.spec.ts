import { expectNotDisclosed } from '@rasta/testing';
import { expect, test, type Page } from './expect';
import {
  buildId,
  insurerName,
  ownerName,
  policyNumber,
  strangerName,
  VerifiedIssuanceFixture,
  withInsurancePortal,
} from './fixtures/province-insurance';

const sale = { sample: 'بیمه‌گر نمونهٔ ب', premium: '۵۱۰٬۰۰۰', deductible: '۲۵٬۰۰۰' };
const renewal = { sample: 'بیمه‌گر نمونهٔ الف', premium: '۵۰۰٬۰۰۰', deductible: '۳۵٬۰۰۰' };

async function checkNoPurchaseRewards(page: Page): Promise<void> {
  await expect(page.getByText('در این فهرست امتیازی برای نمایش وجود ندارد')).toBeVisible();
  const balance = page.locator('dl').filter({ hasText: 'موجودی فعلی امتیازهای من' });
  await expect(balance.locator('dd')).toHaveText('۰');
}

async function checkHistory(page: Page): Promise<void> {
  const row = page.getByTestId('policy-list').locator(':scope > li');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-policy-number', policyNumber);
  await expect(row).toHaveAttribute('data-window', 'CURRENT');
  await expect(row).toHaveAttribute('data-renewal-ready', 'true');
  await expect(row.getByText(insurerName, { exact: true })).toBeVisible();
  await expect(row.getByText('معتبر', { exact: true })).toBeVisible();
}

test('provincial insurance | contract fixture | sale and renewal recover once without rewards or cross-tenant access', async ({
  page,
}, info) => {
  test.setTimeout(60_000);
  const pinned = buildId();
  info.annotations.push({ type: 'fixture web build', description: pinned });
  await withInsurancePortal(page.context(), async (portal) => {
    const { url, evidence, switchTenant, foreignLookup } = portal;
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const status = button('بررسی وضعیت شبیه‌سازی');
    const reopenLabel = 'نمایش آخرین رسید شبیه‌سازی در این زبانه';
    const reopen = button(reopenLabel);
    const savedTabs: Page[] = [];
    const calls: string[] = [];
    const issued: string[] = [];
    const resolved: string[] = [];
    const rewards = await page.context().newPage();
    async function checkNoRewards(): Promise<void> {
      const { rewardReads, issuanceReads } = evidence;
      await rewards.goto(new URL('/rewards', url).href);
      await checkNoPurchaseRewards(rewards);
      await expect(
        rewards.getByText('هنوز امتیازی برای صدور بیمه‌نامه ثبت نشده است'),
      ).toBeVisible();
      expect(evidence.rewardReads).toBeGreaterThan(rewardReads);
      expect(evidence.issuanceReads).toBeGreaterThan(issuanceReads);
      expect(evidence.calls).toEqual(calls);
    }
    await checkNoRewards();
    await page.goto(url);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    await expect(page.getByText(ownerName, { exact: true })).toBeVisible();
    await checkHistory(page);
    for (const choice of [sale, renewal]) {
      const renew = choice === renewal;
      if (renew)
        await page
          .getByTestId('policy-list')
          .getByRole('link', { name: /^بررسی پیشنهادهای تمدید آزمایشی/ })
          .click();
      await expect(
        page.getByRole('heading', {
          name: renew ? 'مقایسهٔ آزمایشی تمدید' : 'مقایسهٔ آزمایشی بیمه',
          exact: true,
        }),
      ).toBeVisible();
      if (renew) await page.getByRole('radio', { name: choice.sample }).check();
      else {
        for (const offer of [sale, renewal]) {
          await expect(button('بررسی پیشنهاد ' + offer.sample)).toHaveAccessibleDescription(
            new RegExp(offer.premium + '.*' + offer.deductible),
          );
        }
      }
      const receipt = page.getByRole('heading', {
        name: 'رسید شبیه‌سازی ' + choice.sample,
        exact: true,
      });
      await button('بررسی پیشنهاد ' + choice.sample).click();
      const premium = page.getByText('حق بیمهٔ نمونه ' + choice.premium + ' ریال', { exact: true });
      const deductible = page.getByText('فرانشیز نمونه ' + choice.deductible + ' ریال', {
        exact: true,
      });
      await expect(premium).toBeVisible();
      await expect(deductible).toBeVisible();
      expect(evidence.calls).toEqual(calls);
      await button(renew ? 'تأیید شبیه‌سازی تمدید' : 'تأیید شبیه‌سازی پیشنهاد').click();
      await expect(status).toBeVisible();
      await expect(receipt).toHaveCount(0);
      const operation = renew ? 'RENEWAL_SIMULATION' : 'NEW_SALE';
      const lookup = renew ? 'RENEWAL_STATUS' : 'NEW_SALE_STATUS';
      calls.push(operation);
      issued.push(operation);
      expect(evidence.calls).toEqual(calls);
      expect(evidence.issued).toEqual(issued);
      expect(new Set(evidence.originals).size).toBe(issued.length);
      const original = evidence.originals[issued.length - 1];
      if (!original) throw new Error('Missing original simulated receipt');

      // Both the pending lookup and the saved receipt must survive a full document reload.
      for (const recover of [status, reopen]) {
        const before = evidence.historyReads;
        await page.reload();
        await checkHistory(page);
        expect(evidence.historyReads).toBeGreaterThan(before);
        await expect(receipt).toHaveCount(0);
        if (recover === reopen) {
          // A new tab inherits this tab's saved reference, before the session rotates.
          const opened = page.waitForEvent('popup');
          await page.evaluate(() => {
            window.open(location.href, '_blank');
          });
          const tab = await opened;
          await expect(tab.getByRole('button', { name: reopenLabel, exact: true })).toBeVisible();
          savedTabs.push(tab);
        }
        await recover.click();
        await expect(receipt).toBeVisible();
        await expect(premium).toBeVisible();
        await expect(deductible).toBeVisible();
        await expect(
          page.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
        ).toBeVisible();
        if (renew) await expect(page.getByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
        calls.push(lookup);
        resolved.push(original);
        expect(evidence.resolved).toEqual(resolved);
        expectNotDisclosed(await page.content(), evidence.originals);
        expect(evidence.calls).toEqual(calls);
        expect(evidence.issued).toEqual(issued);
      }
      await checkNoRewards();
    }

    // Preserve this tab's sessionStorage while switching the sealed tenant session.
    await switchTenant();
    for (const tab of savedTabs) {
      await tab.getByRole('button', { name: reopenLabel, exact: true }).click();
      await expect(tab.getByText('فرم معتبر نیست. صفحه را تازه کنید.')).toBeVisible();
      await expect(tab.getByRole('heading', { name: /^رسید شبیه‌سازی/ })).toHaveCount(0);
    }
    // Exercise the gateway contract independently of the stale tabs' CSRF rejection.
    for (const operation of ['NEW_SALE_STATUS', 'RENEWAL_STATUS'] as const) {
      const response = await foreignLookup(operation);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ code: 'NOT_FOUND' });
    }
    expect(evidence.denied.filter((item) => item === 'insurance-simulations')).toHaveLength(2);
    expect(evidence.resolved).toEqual(resolved);
    const privateFields = [
      ...evidence.originals,
      ownerName,
      policyNumber,
      insurerName,
      'لودر نمونه',
      sale.premium,
      renewal.premium,
      '۴۲۰٬۰۰۰',
    ];
    // The renewal link is pinned to the former organization. Reject it before reading the asset.
    const before = [...evidence.denied];
    const stale = await page.reload();
    await expect(page.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
    await expect(page.getByText(strangerName, { exact: true })).toBeVisible();
    expect(evidence.denied).toEqual(before);
    expectNotDisclosed(await stale?.text(), privateFields);
    expectNotDisclosed(await page.content(), privateFields);

    // A direct link reaches the tenant-scoped reads and must look like an unknown asset.
    const denied = await page.goto(url);
    await expect(page.getByText('این دارایی پیدا نشد', { exact: true })).toBeVisible();
    expect(evidence.denied).toEqual(expect.arrayContaining(['dossier', 'insurance-policies']));
    expectNotDisclosed(await denied?.text(), privateFields);
    expectNotDisclosed(await page.content(), privateFields);
    await expect(page.getByTestId('policy-list')).toHaveCount(0);
    await expect(status).toHaveCount(0);
    await expect(reopen).toHaveCount(0);
    expect(evidence.calls).toEqual(calls);
    expect(evidence.issued).toEqual(['NEW_SALE', 'RENEWAL_SIMULATION']);
    expect(buildId()).toBe(pinned);
  });
});

test('provincial insurance | verified issuance contract | only the owner sees the award and its reversal on refresh', async ({
  page,
  browser,
}, info) => {
  test.setTimeout(60_000);
  const pinned = buildId();
  info.annotations.push({ type: 'fixture web build', description: pinned });
  const award = new VerifiedIssuanceFixture();
  const points = '۱۲٬۳۴۵';
  const privateFields = [award.issuanceId, 'issuanceId', policyNumber, insurerName];
  await withInsurancePortal(
    page.context(),
    async ({ url, evidence, switchTenant }) => {
      const rewards = new URL('/rewards', url).href;
      const history = page.locator('section[aria-labelledby="issuance"]');
      const summary = history.locator('h3 + dl dd');
      const row = history.locator('details li');
      const other = await browser.newPage();

      async function checkOtherTenant(): Promise<void> {
        const { rewardReads, issuanceReads } = evidence.stranger;
        const response = await other.goto(rewards);
        expect(response?.status()).toBe(200);
        await expect(other.getByText(strangerName, { exact: true })).toBeVisible();
        await checkNoPurchaseRewards(other);
        await expect(
          other.getByText('هنوز امتیازی برای صدور بیمه‌نامه ثبت نشده است'),
        ).toBeVisible();
        expect(evidence.stranger.rewardReads).toBeGreaterThan(rewardReads);
        expect(evidence.stranger.issuanceReads).toBeGreaterThan(issuanceReads);
        const hidden = [
          ...privateFields,
          ownerName,
          points,
          String(award.originalPoints),
          'صدور ۱',
          'باطل‌شده',
          'جمع امتیازهای صدور در کل سابقه',
        ];
        expectNotDisclosed(await response?.text(), hidden);
        expectNotDisclosed(await other.content(), hidden);
      }

      try {
        await switchTenant(other.context());
        const initial = await page.goto(rewards);
        expect(initial?.status()).toBe(200);
        await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
        await expect(page.getByText(ownerName, { exact: true })).toBeVisible();
        await checkNoPurchaseRewards(page);
        await expect(history.getByText(/قابل خرج یا تبدیل به اعتبار نیستند/)).toBeVisible();
        await expect(summary).toHaveText([points, '۰', points]);
        await history.getByText('جزئیات ۱ مورد صدور', { exact: true }).click();
        await expect(row.getByRole('heading', { name: 'صدور ۱', exact: true })).toBeVisible();
        await expect(row.locator('dd')).toHaveText([points, '۰', points]);
        expectNotDisclosed(await initial?.text(), privateFields);
        expectNotDisclosed(await page.content(), privateFields);
        await checkOtherTenant();

        const { rewardReads, issuanceReads } = evidence;
        award.revoke();
        const reloaded = await page.reload();
        expect(reloaded?.status()).toBe(200);
        await expect(page.getByText(ownerName, { exact: true })).toBeVisible();
        const corrected = [points, '−' + points, '۰'];
        await expect(summary).toHaveText(corrected);
        await history.getByText('جزئیات ۱ مورد صدور', { exact: true }).click();
        await expect(row.getByRole('heading', { name: 'صدور ۱ (باطل‌شده)' })).toBeVisible();
        await expect(row.locator('dd')).toHaveText(corrected);
        expect(evidence.rewardReads).toBeGreaterThan(rewardReads);
        expect(evidence.issuanceReads).toBeGreaterThan(issuanceReads);
        await checkNoPurchaseRewards(page);
        expectNotDisclosed(await page.content(), privateFields);
        expectNotDisclosed(await reloaded?.text(), privateFields);
        await checkOtherTenant();
        expect(evidence.calls).toEqual([]);
        expect(evidence.issued).toEqual([]);
        expect(buildId()).toBe(pinned);
      } finally {
        await other.close();
      }
    },
    award,
  );
});
