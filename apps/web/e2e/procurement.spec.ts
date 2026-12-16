import { randomUUID } from 'node:crypto';

import { expect, test } from './expect';
import { installLiveSession } from './live-session';

test('ثبت نیاز و خواندن پنجره تجمیع سازمان', async ({ context, page }) => {
  test.skip(process.env.WEB_LIVE_STACK_E2E !== 'true', 'Requires live identity and procurement');
  const productId = 'PRD_' + randomUUID().replaceAll('-', '').slice(0, 26).toUpperCase();
  const note = 'نیاز آزمایشی به قطعه یدکی';
  await installLiveSession(context, 'orgAdmin');
  await page.goto('/procurement/demands');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.locator('input[name="productId"]').fill(productId);
  await page.locator('input[name="quantity"]').fill('2');
  await page.locator('[name="note"]').fill(note);
  await page.getByRole('button', { name: 'ثبت نیاز', exact: true }).click();

  await expect(page).toHaveURL(/\/procurement\/demands\/DMD_/);
  const main = page.getByRole('main');
  await expect(main).toContainText(productId);
  await expect(main).toContainText(note);
  await expect(main.getByText('جمع مقدار نیازهای زنده')).toBeVisible();
});
