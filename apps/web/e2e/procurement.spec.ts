import { randomUUID } from 'node:crypto';

import { expect, test, type Locator } from './expect';
import { installLiveSession } from './live-session';

function fact(region: Locator, label: string): Locator {
  return region.getByText(label, { exact: true }).locator('..').locator('dd');
}

test('تکمیل آستانه تجمیع با ثبت صریح نیاز دوم و بدون صدور خودکار استعلام', async ({
  context,
  page,
}) => {
  test.skip(process.env.WEB_LIVE_STACK_E2E !== 'true', 'Requires live identity and procurement');
  const productId = 'PRD_' + randomUUID().replaceAll('-', '').slice(0, 26).toUpperCase();
  const note = 'نیاز آزمایشی به قطعه یدکی';
  await installLiveSession(context, 'orgAdmin');
  await page.goto('/procurement/demands');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const main = page.getByRole('main');
  const form = main.getByRole('region', { name: 'ثبت نیاز تازه', exact: true });
  const product = form.locator('input[name="productId"]');
  const quantity = form.locator('input[name="quantity"]');
  const submit = form.getByRole('button', { name: 'ثبت نیاز', exact: true });
  const demand = main.getByRole('region', { name: 'نیاز', exact: true });
  const aggregation = main.getByRole('region', { name: 'پنجره تجمیع', exact: true });
  const link = aggregation.getByRole('link', { name: /پنجره تجمیع/ });
  const demandUrl = /\/procurement\/demands\/DMD_/;

  // Count browser writes even if the server deduplicates a repeated submission.
  const writes: string[] = [];
  page.on('request', (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(request.method());
  });
  await product.fill(productId);
  await quantity.fill('2');
  await form.locator('[name="note"]').fill(note);
  await submit.click();

  await expect(page).toHaveURL(demandUrl);
  const firstDemand = new URL(page.url()).pathname;
  await expect(fact(demand, 'کالا')).toHaveText(productId);
  await expect(fact(demand, 'مقدار')).toHaveText('۲');
  await expect(fact(demand, 'یادداشت')).toHaveText(note);
  await link.click();
  await expect(page).toHaveURL(/\/procurement\/discovery\/aggregations\/AGG_/);
  const windowUrl = new URL(page.url());
  const windowId = windowUrl.pathname.slice(windowUrl.pathname.lastIndexOf('/') + 1);
  await expect(fact(aggregation, 'شناسه')).toHaveText(windowId);
  await expect(fact(aggregation, 'کالا')).toHaveText(productId);
  await expect(fact(aggregation, 'شمار نیازهای زنده')).toHaveText('۱');
  await expect(fact(aggregation, 'جمع مقدار نیازهای زنده')).toHaveText('۲');
  await expect(fact(aggregation, 'آستانه')).toHaveText('۵');
  await expect(fact(aggregation, 'مقدار باقی‌مانده تا آستانه')).toHaveText('۳');

  await main.getByRole('link', { name: 'ثبت نیاز برای همین کالا', exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('fromAggregation') === windowId);
  await expect(product).toHaveValue(productId);
  await expect(product).toHaveJSProperty('readOnly', true);
  await expect(quantity).toHaveValue('');
  const preview = form.getByRole('region', { name: 'برآورد تجمیع' });
  expect(writes).toEqual(['POST']);
  await preview.getByRole('button', { name: 'درج مقدار باقی‌مانده تا آستانه (۳)' }).click();
  await expect(quantity).toHaveValue('3');
  await expect(fact(preview, 'جمع هنگام بارگذاری')).toHaveText('۲');
  await expect(fact(preview, 'جمع برآوردی با نیاز شما')).toHaveText('۵');
  await expect(fact(preview, 'مقدار باقی‌مانده تا آستانه')).toHaveText('۰');
  expect(writes).toEqual(['POST']);

  await submit.click();
  await expect(page).toHaveURL(demandUrl);
  expect(new URL(page.url()).pathname).not.toBe(firstDemand);
  await expect(fact(demand, 'کالا')).toHaveText(productId);
  await expect(fact(demand, 'مقدار')).toHaveText('۳');
  await expect(link).toHaveAttribute('href', windowUrl.pathname);
  expect(writes).toEqual(['POST', 'POST']);
  await link.click();
  await expect(page).toHaveURL(windowUrl.href);
  await page.reload();
  await expect(page).toHaveURL(windowUrl.href);
  await expect(fact(aggregation, 'شناسه')).toHaveText(windowId);
  await expect(fact(aggregation, 'کالا')).toHaveText(productId);
  await expect(fact(aggregation, 'شمار نیازهای زنده')).toHaveText('۲');
  await expect(fact(aggregation, 'جمع مقدار نیازهای زنده')).toHaveText('۵');
  await expect(fact(aggregation, 'مقدار باقی‌مانده تا آستانه')).toHaveText('۰');
  await expect(fact(aggregation, 'وضعیت')).toHaveText('پنجره باز');
  await expect(aggregation.getByRole('link', { name: /مشاهده استعلام/ })).toHaveCount(0);
  expect(writes).toEqual(['POST', 'POST']);
});
