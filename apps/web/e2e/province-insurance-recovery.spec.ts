import { expectNotDisclosed } from '@rasta/testing';
import { expect, test, type Page } from './expect';
import {
  buildId,
  insurerName,
  policyNumber,
  withInsurancePortal,
} from './fixtures/province-insurance';

const sale = { sample: 'بیمه‌گر نمونهٔ ب', premium: '۵۱۰٬۰۰۰', deductible: '۲۵٬۰۰۰' };
const renewal = { sample: 'بیمه‌گر نمونهٔ الف', premium: '۵۰۰٬۰۰۰', deductible: '۳۵٬۰۰۰' };

async function checkHistory(page: Page): Promise<void> {
  const row = page.getByTestId('policy-list').locator(':scope > li');
  await expect(row).toHaveCount(1);
  await expect(row).toHaveAttribute('data-policy-number', policyNumber);
  await expect(row).toHaveAttribute('data-window', 'CURRENT');
  await expect(row).toHaveAttribute('data-renewal-ready', 'true');
  await expect(row.getByText(insurerName, { exact: true })).toBeVisible();
  await expect(row.getByText('معتبر', { exact: true })).toBeVisible();
}

test('provincial insurance | contract fixture | lost sale and renewal responses recover once on one build', async ({
  page,
}, info) => {
  test.setTimeout(60_000);
  const pinned = buildId();
  info.annotations.push({ type: 'fixture web build', description: pinned });
  await withInsurancePortal(page.context(), async ({ url, evidence, switchTenant }) => {
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const status = button('بررسی وضعیت شبیه‌سازی');
    const reopen = button('نمایش آخرین رسید شبیه‌سازی در این زبانه');
    const calls: string[] = [];
    const issued: string[] = [];
    await page.goto(url);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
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

      // Both the pending lookup and the saved receipt must survive a full document reload.
      for (const recover of [status, reopen]) {
        const before = evidence.historyReads;
        await page.reload();
        await checkHistory(page);
        expect(evidence.historyReads).toBeGreaterThan(before);
        await expect(receipt).toHaveCount(0);
        await recover.click();
        await expect(receipt).toBeVisible();
        await expect(premium).toBeVisible();
        await expect(deductible).toBeVisible();
        await expect(
          page.getByText(/هیچ پرداختی انجام نشد، بیمه‌نامه‌ای صادر نشد و پوششی ایجاد نشد/),
        ).toBeVisible();
        if (renew) await expect(page.getByText(/بیمه‌نامهٔ فعلی تمدید نشد/)).toBeVisible();
        calls.push(lookup);
        expect(evidence.calls).toEqual(calls);
        expect(evidence.issued).toEqual(issued);
      }
    }

    // Preserve this tab's sessionStorage while switching the sealed tenant session.
    await switchTenant();
    const denied = await page.reload();
    await expect(page.getByText('این دارایی پیدا نشد', { exact: true })).toBeVisible();
    expect(evidence.denied).toEqual(expect.arrayContaining(['dossier', 'insurance-policies']));
    const privateFields = [
      policyNumber,
      insurerName,
      'لودر نمونه',
      sale.premium,
      renewal.premium,
      '۴۲۰٬۰۰۰',
    ];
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
