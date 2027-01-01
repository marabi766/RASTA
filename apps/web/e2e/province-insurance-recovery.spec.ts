import { expectNotDisclosed } from '@rasta/testing';
import { expect, test, type Locator, type Page } from './expect';
import {
  buildId,
  evidencePolicyNumber,
  type PolicyHistoryFixture,
  insurerName,
  ownerName,
  policyNumber,
  strangerName,
  VerifiedIssuanceFixture,
  withInsurancePortal,
} from './fixtures/province-insurance';

const sale = {
  period: 'sale',
  sample: 'بیمه‌گر نمونهٔ ب',
  premium: '۵۱۰٬۰۰۰',
  revised: '۵۱۰٬۰۰۱',
  deductible: '۲۵٬۰۰۰',
} as const;
const renewal = {
  period: 'renewal',
  sample: 'بیمه‌گر نمونهٔ الف',
  premium: '۵۰۰٬۰۰۰',
  revised: '۵۰۰٬۰۰۱',
  deductible: '۳۵٬۰۰۰',
} as const;

const reopenLabel = 'نمایش آخرین رسید شبیه‌سازی در این زبانه';
const lookupLabel = 'بررسی سوابق و مدرک صدور';

async function reviewQuote(
  page: Page,
  choice: typeof sale | typeof renewal,
): Promise<{
  confirm: Locator;
  receipt: Locator;
  checkReceipt: () => Promise<void>;
}> {
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const renew = choice.period === 'renewal';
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
  if (renew) {
    const radio = page.getByRole('radio', { name: choice.sample });
    await radio.check();
    await expect(radio).toBeChecked();
  } else {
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

  return {
    confirm: button(renew ? 'تأیید شبیه‌سازی تمدید' : 'تأیید شبیه‌سازی پیشنهاد'),
    receipt,
    async checkReceipt(): Promise<void> {
      await expect(receipt).toBeVisible();
      await expect(premium).toBeVisible();
      await expect(deductible).toBeVisible();
      await expect(
        page.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
      ).toBeVisible();
      if (renew) await expect(page.getByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
    },
  };
}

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

for (const width of [360, 1366]) {
  test(`provincial insurance | lone offer at ${width}px requires consent and recovers one pending receipt`, async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await page.setViewportSize({ width, height: 850 });
    await withInsurancePortal(
      page.context(),
      async ({ url, evidence }) => {
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        const choice = page.getByRole('radio', { name: sale.sample });
        const review = button('بررسی پیشنهاد ' + sale.sample);
        const confirm = button('تأیید شبیه‌سازی پیشنهاد');
        const status = button('بررسی وضعیت شبیه‌سازی');
        await page.goto(url);
        await expect(page.getByText(/پیشنهاد موجود را برای بررسی جداگانه/)).toBeVisible();
        await expect(choice).not.toBeChecked();
        await expect(review).toHaveCount(0);
        await expect(confirm).toHaveCount(0);
        await choice.check();
        await expect(review).toBeVisible();
        await page.reload();
        await expect(choice).not.toBeChecked();
        await expect(review).toHaveCount(0);
        expect(evidence.calls).toEqual([]);
        await choice.check();
        await review.click();
        await expect(
          page.getByText('حق بیمهٔ نمونه ' + sale.premium + ' ریال', { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText('فرانشیز نمونه ' + sale.deductible + ' ریال', { exact: true }),
        ).toBeVisible();
        expect(evidence.calls).toEqual([]);
        await confirm.click();
        await expect(status).toBeVisible();
        expect(evidence.issued).toEqual(['NEW_SALE']);
        await page.reload();
        await status.click();
        await expect(
          page.getByRole('heading', { name: 'رسید شبیه‌سازی ' + sale.sample, exact: true }),
        ).toBeVisible();
        expect(evidence.refusalLookups).toBe(1);
        expect(evidence.calls).toEqual(['NEW_SALE', 'NEW_SALE_STATUS']);
        expect(evidence.resolved).toEqual(evidence.originals);
        expect(evidence.issued).toEqual(['NEW_SALE']);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        ).toBe(true);
      },
      { unavailableSaleSibling: true, confirmation: 'LOST' },
    );
  });
}

test('provincial insurance | contract fixture | blocked storage requires fresh consent before one local sale', async ({
  page,
}, info) => {
  test.setTimeout(60_000);
  const pinned = buildId();
  info.annotations.push({ type: 'fixture web build', description: pinned });
  await withInsurancePortal(
    page.context(),
    async ({ url, evidence, raisePremiumByOneRial }) => {
      await page.goto(url);
      const { confirm, receipt } = await reviewQuote(page, sale);
      const button = (name: string) => page.getByRole('button', { name, exact: true });
      const retry = button('بررسی دوبارهٔ پیشنهاد ' + sale.sample);
      const before = evidence.quoteReads;
      const restore = await page.evaluateHandle(() => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (this: Storage, key: string, value: string): void {
          if (this === window.sessionStorage && key.startsWith('rasta:insurance:'))
            throw new DOMException('Storage unavailable', 'QuotaExceededError');
          write.call(this, key, value);
        };
        return () => {
          Storage.prototype.setItem = write;
        };
      });
      await confirm.click();
      await expect(page.getByText(/درخواستی برای شبیه‌سازی ارسال نشد/)).toBeVisible();
      await retry.click();
      await expect(retry).toBeEnabled();
      await expect(confirm).toHaveCount(0);
      expect(evidence.quoteReads).toBe(before);
      expect(evidence.calls).toEqual([]);

      await restore.evaluate((recover) => recover());
      raisePremiumByOneRial('sale');
      await retry.click();
      const changes = page.getByRole('table', {
        name: 'تغییر مبالغ پیشنهادی ' + sale.sample + ' در همان دورهٔ پوشش',
      });
      await expect(changes).toContainText(sale.revised);
      await expect(confirm).toHaveCount(0);
      expect(evidence.quoteReads).toBeGreaterThan(before);
      expect(evidence.calls).toEqual([]);

      await button('بررسی دوبارهٔ پیشنهاد ' + sale.sample + ' با مبالغ تازه').click();
      await expect(confirm).toBeEnabled();
      await expect(
        page.getByText('حق بیمهٔ نمونه ' + sale.revised + ' ریال', { exact: true }),
      ).toBeVisible();
      expect(evidence.calls).toEqual([]);
      await confirm.click();
      await expect(receipt).toBeVisible();
      expect(evidence.calls).toEqual(['NEW_SALE']);
      await page.reload();
      await button(reopenLabel).click();
      await expect(receipt).toBeVisible();
      expect(evidence.calls).toEqual(['NEW_SALE', 'NEW_SALE_STATUS']);
      expect(evidence.issued).toEqual(['NEW_SALE']);
      expect(evidence.originals).toHaveLength(1);
      expect(evidence.resolved).toEqual(evidence.originals);
      expectNotDisclosed(await page.content(), evidence.originals);
      expect(buildId()).toBe(pinned);
    },
    { confirmation: 'DELIVER' },
  );
});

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
      const renew = choice.period === 'renewal';
      const { confirm, receipt, checkReceipt } = await reviewQuote(page, choice);
      expect(evidence.calls).toEqual(calls);
      await confirm.click();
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
        await checkReceipt();
        const beforeLookup = evidence.historyReads;
        await page.getByRole('button', { name: lookupLabel, exact: true }).click();
        await expect(
          page.getByText(
            /در سوابق قابل بررسی برای مالک فعلی، بیمه‌نامه‌ای با نوع پوشش و تاریخ‌های روی رسید پیدا نشد/,
          ),
        ).toBeVisible();
        await expect(
          page.getByText(/از این جست‌وجو نمی‌توان نتیجه گرفت که دارایی بیمه ندارد/),
        ).toBeVisible();
        expect(evidence.historyReads).toBe(beforeLookup + 1);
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

for (const choice of [sale, renewal]) {
  const { period } = choice;
  test(`provincial insurance | ${period} | confirmation survives return and evidence needs fresh authorization`, async ({
    page,
  }, info) => {
    test.setTimeout(60_000);
    const pinned = buildId();
    info.annotations.push({ type: 'fixture web build', description: pinned });
    const history: PolicyHistoryFixture = {
      period,
      comparison: 'UNAVAILABLE',
      issuance: 'ABSENT',
    };
    const renew = period === 'renewal';
    const operation = renew ? 'RENEWAL_SIMULATION' : 'NEW_SALE';
    const status = renew ? 'RENEWAL_STATUS' : 'NEW_SALE_STATUS';
    const issued = 'مدرک آفلاین، صدور این بیمه‌نامه را تأیید می‌کند.';
    const revoked = 'طبق مدرک آفلاین، صدور این بیمه‌نامه لغو شده است.';
    await withInsurancePortal(
      page.context(),
      async ({ url, evidence, switchTenant }) => {
        await page.goto(url);
        await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
        await expect(page.getByText(ownerName, { exact: true })).toBeVisible();
        await checkHistory(page);
        const { confirm, receipt, checkReceipt } = await reviewQuote(page, choice);
        const lookup = page.getByRole('button', { name: lookupLabel, exact: true });
        const panel = page.locator('[aria-live="polite"]').filter({ has: lookup }).last();
        const match = panel.getByRole('listitem');
        const link = match.getByRole('link', { name: new RegExp(evidencePolicyNumber) });
        await expect(lookup).toHaveCount(0);
        expect(evidence.calls).toEqual([]);
        await confirm.click();
        await checkReceipt();
        await expect(page.getByRole('button', { name: 'بررسی وضعیت شبیه‌سازی' })).toHaveCount(0);
        await expect(lookup).toBeVisible();
        await expect(match).toHaveCount(0);
        await expect(page.getByText(issued, { exact: true })).toHaveCount(0);
        expect(evidence.calls).toEqual([operation]);
        expect(evidence.issued).toEqual([operation]);
        expect(evidence.originals).toHaveLength(1);
        expect(evidence.resolved).toEqual([]);
        expectNotDisclosed(await page.content(), evidence.originals);

        const current = page.getByRole('group', { name: 'بررسی بیمه‌نامهٔ فعلی' });
        if (renew) {
          await expect(current.getByRole('status')).toHaveText('اطلاعات نمونه در دسترس نیست.');
          history.comparison = 'MATCH';
          const before = evidence.historyReads;
          await current
            .getByRole('button', { name: 'بررسی دوبارهٔ نمونهٔ بیمه‌نامهٔ فعلی' })
            .click();
          // The comparison and the independent issuance check complete together.
          // A matching sample must not stand in for proof of issuance.
          await expect(current.getByRole('status')).toHaveText([
            'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند.',
            'مدرک معتبری برای بررسی صدور در دسترس نیست.',
          ]);
          await expect(current).toContainText(
            'این مقایسه پوشش فعلی را تغییر نمی‌دهد و به معنی تأیید صدور یا تمدید بیمه‌نامه نیست.',
          );
          expect(evidence.historyReads).toBe(before + 1);
        } else {
          await expect(current).toHaveCount(0);
        }

        // Only one of the two same-period records has verification for the current owner.
        history.issuance = 'ISSUED';
        const beforeLookup = evidence.historyReads;
        await lookup.click();
        await expect(match).toHaveCount(1);
        await expect(link).toBeVisible();
        await expect(match).toContainText('زمان شروع و پایان با رسید یکسان است.');
        await expect(match).toContainText(issued);
        await expect(panel).toContainText(
          'مدرک صدور هر بیمه‌نامه مستقل است و ارتباط آن با شبیه‌سازی، پرداخت یا اعتبار فعلی پوشش را ثابت نمی‌کند.',
        );
        expect(evidence.historyReads).toBe(beforeLookup + 1);
        expectNotDisclosed(await link.getAttribute('href'), [
          ...evidence.originals,
          evidencePolicyNumber,
          policyNumber,
        ]);
        const reviewUrl = page.url();
        await link.click();
        const row = page
          .getByTestId('policy-list')
          .locator('[data-policy-number="' + evidencePolicyNumber + '"]');
        await expect(row.getByText(issued, { exact: true })).toBeVisible();
        await expect(row).toContainText(
          'رسید شبیه‌سازی، مدرک صدور نیست. این بررسی پرداخت یا اعتبار فعلی پوشش را تأیید نمی‌کند.',
        );
        const destination = new URL(page.url());
        expect(destination.hash).toMatch(/^#policy-/);
        expect(destination.searchParams.get('policyFocus')).toBe(destination.hash.slice(1));
        await expect(row).toHaveAttribute('id', destination.hash.slice(1));
        expect(evidence.historyReads).toBeGreaterThan(beforeLookup + 1);
        history.issuance = 'REVOKED';
        const beforeRefresh = evidence.historyReads;
        await row.getByRole('button', { name: 'بررسی دوبارهٔ صدور و نمونه' }).click();
        await expect(row.getByText(revoked, { exact: true })).toBeVisible();
        await expect(row.getByText(issued, { exact: true })).toHaveCount(0);
        expect(evidence.historyReads).toBe(beforeRefresh + 1);

        // Returning and reloading must never submit a second confirmation.
        const reopen = page.getByRole('button', { name: reopenLabel, exact: true });
        for (const navigate of [() => page.goBack(), () => page.reload()]) {
          await navigate();
          await expect(page).toHaveURL(reviewUrl);
          await expect(reopen).toBeVisible();
          await expect(receipt).toHaveCount(0);
          expect(evidence.calls).toEqual([operation]);
          expect(evidence.issued).toEqual([operation]);
        }
        await reopen.click();
        await checkReceipt();
        await expect(match).toHaveCount(0);
        await lookup.click();
        await expect(link).toBeVisible();
        await expect(match).toContainText(revoked);
        await expect(match.getByText(issued, { exact: true })).toHaveCount(0);
        expect(evidence.calls).toEqual([operation, status]);
        expect(evidence.resolved).toEqual(evidence.originals);

        // A denied recheck must remove the old evidence and its links, even with a valid receipt.
        history.issuance = 'FORBIDDEN';
        const beforeDenied = evidence.historyReads;
        await lookup.click();
        await expect(panel.getByText(/بررسی سوابق ممکن نشد/)).toBeVisible();
        await expect(panel.getByRole('link')).toHaveCount(0);
        await expect(match).toHaveCount(0);
        await expect(panel).not.toContainText(revoked);
        await expect(panel).not.toContainText(evidencePolicyNumber);
        await expect(panel.getByText(/در سوابق قابل بررسی برای مالک فعلی/)).toHaveCount(0);
        expect(evidence.historyReads).toBe(beforeDenied + 1);
        await checkReceipt();

        history.issuance = 'REVOKED';
        await lookup.click();
        await expect(link).toBeVisible();
        const beforeSwitch = evidence.historyReads;
        await switchTenant();
        await lookup.click();
        await expect(panel.getByText('فرم معتبر نیست. صفحه را تازه کنید.')).toBeVisible();
        await expect(panel.getByRole('link')).toHaveCount(0);
        await expect(match).toHaveCount(0);
        await expect(panel).not.toContainText(revoked);
        await expect(panel).not.toContainText(evidencePolicyNumber);
        const stale = await page.goto(destination.href);
        await expect(page.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
        await expect(page.getByText(strangerName, { exact: true })).toBeVisible();
        await expect(page.getByTestId('policy-list')).toHaveCount(0);
        await expect(lookup).toHaveCount(0);
        await expect(reopen).toHaveCount(0);
        const privateFields = [
          ...evidence.originals,
          ownerName,
          policyNumber,
          evidencePolicyNumber,
          insurerName,
          choice.premium,
          choice.deductible,
          '۶۳۰٬۰۰۰',
        ];
        expectNotDisclosed(await stale?.text(), privateFields);
        expectNotDisclosed(await page.content(), privateFields);
        expect(evidence.historyReads).toBe(beforeSwitch);
        expect(evidence.denied).toEqual([]);
        expect(evidence.calls).toEqual([operation, status]);
        expect(evidence.issued).toEqual([operation]);
        expect(evidence.resolved).toEqual(evidence.originals);
        expect(buildId()).toBe(pinned);
      },
      { confirmation: 'DELIVER', history },
    );
  });

  test(`provincial insurance | ${period} | a changed premium requires fresh review before dispatch`, async ({
    page,
  }, info) => {
    test.setTimeout(60_000);
    const pinned = buildId();
    info.annotations.push({ type: 'fixture web build', description: pinned });
    await withInsurancePortal(page.context(), async ({ url, evidence, raisePremiumByOneRial }) => {
      await page.goto(url);
      await checkHistory(page);
      const { confirm, receipt } = await reviewQuote(page, choice);
      raisePremiumByOneRial(period);
      await confirm.click();

      await expect(page.getByText(/در این مرحله درخواستی برای شبیه‌سازی ارسال نشد/)).toBeVisible();
      const changes = page.getByRole('table', {
        name: 'تغییر مبالغ پیشنهادی ' + choice.sample + ' در همان دورهٔ پوشش',
      });
      await expect(changes.getByRole('cell')).toHaveText([
        choice.premium + ' ریال',
        choice.revised + ' ریال',
        '۱ ریال افزایش',
        choice.deductible + ' ریال',
        choice.deductible + ' ریال',
        'بدون تغییر',
      ]);
      await expect(confirm).toHaveCount(0);
      await expect(receipt).toHaveCount(0);
      await expect(page.getByRole('button', { name: reopenLabel })).toHaveCount(0);
      await expect(page.getByRole('button', { name: lookupLabel })).toHaveCount(0);
      expect(evidence.calls).toEqual([]);

      const before = evidence.quoteReads;
      await page
        .getByRole('button', {
          name: 'بررسی دوبارهٔ پیشنهاد ' + choice.sample + ' با مبالغ تازه',
          exact: true,
        })
        .click();
      await expect(confirm).toBeEnabled();
      await expect(
        page.getByText('حق بیمهٔ نمونه ' + choice.revised + ' ریال', { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText('فرانشیز نمونه ' + choice.deductible + ' ریال', { exact: true }),
      ).toBeVisible();
      await expect(receipt).toHaveCount(0);
      expect(evidence.quoteReads).toBeGreaterThan(before);
      expect(evidence.calls).toEqual([]);
      expect(evidence.issued).toEqual([]);
      expect(evidence.originals).toEqual([]);
      expect(buildId()).toBe(pinned);
    });
  });
}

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
        // The separate revocation panels have their own non-spendable notices.
        // Verify the issuance notice, including its separation from purchase points.
        const issuanceNotice = history.getByText(
          'این امتیازها آزمایشی‌اند و جدا از امتیاز خرید نمایش داده می‌شوند. قابل خرج یا تبدیل به اعتبار نیستند.',
          { exact: true },
        );
        await expect(issuanceNotice).toBeVisible();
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
        await expect(issuanceNotice).toBeVisible();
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
    { verified: award },
  );
});
