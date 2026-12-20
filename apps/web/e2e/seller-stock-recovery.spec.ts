import { randomUUID } from 'node:crypto';
import { loadProvinceProfile } from '@rasta/config';

import { formatMoney, toPersianDigits } from '../src/lib/format';
import { INVENTORY_COMMAND_LABELS, INVENTORY_DONE_MESSAGES } from '../src/lib/inventory-commands';
import { test, expect, type Locator, type Page, type Request } from './expect';
import { installLiveSession } from './live-session';

const PRICE = 100_000n;
const MINIMUM = 3;
const minimum = toPersianDigits(String(MINIMUM));
const belowMinimum = toPersianDigits(String(MINIMUM - 1));
const warehouseQuantity = '۵۰';

test.skip(process.env.WEB_LIVE_STACK_E2E !== 'true', 'Requires the disposable portal stack');
test.skip(
  process.env.RASTA_PROVINCE_PROFILE !== undefined &&
    !loadProvinceProfile().modules.includes('parts'),
  'The parts module is disabled',
);

// A distinct product isolates both the seller's filtered list and the buyer's comparison.
async function publishLowStockOffer(
  page: Page,
  sku: string,
): Promise<{ productId: string; offerId: string }> {
  await page.goto('/marketplace');
  await page
    .getByRole('navigation', { name: 'ناوبری اصلی' })
    .getByRole('link', { name: 'ثبت کالا یا خدمت جدید', exact: true })
    .click();
  const main = page.getByRole('main');
  await main.locator('input[name="sku"]').fill(sku);
  await main.locator('input[name="name"]').fill(`فیلتر آزمایشی ${sku}`);
  await main.locator('input[name="category"]').fill('قطعات');
  await main.locator('input[name="unit"]').fill('عدد');
  await main.getByRole('button', { name: 'ثبت در فهرست' }).click();
  await expect(main.getByText('محصول در فهرست ثبت شد')).toBeVisible();
  const productId = new URL(page.url()).searchParams.get('id');
  if (!productId) throw new Error('Missing product ID on registration confirmation');

  await main.getByRole('link', { name: 'تنظیم پیشنهاد فروش' }).click();
  const product = page.getByRole('radio', { name: sku });
  await expect(product).toHaveValue(productId);
  await product.check();
  const create = main.locator('form').filter({ has: product });
  await create.locator('input[name="unitPriceMinor"]').fill(toPersianDigits(PRICE.toString()));
  await create.locator('input[name="availableQuantity"]').fill(belowMinimum);
  await create.locator('input[name="minimumQuantity"]').fill(minimum);
  await create.locator('input[name="leadTimeDays"]').fill('۵');
  await create.getByRole('button', { name: 'ثبت و انتشار پیشنهاد' }).click();
  await expect(main.getByText('درخواست شما ثبت شد')).toBeVisible();
  const published = main.getByRole('row').filter({ hasText: productId });
  await expect(published).toContainText('منتشرشده');
  const offerId = await published.getByRole('rowheader').innerText();
  return { productId, offerId };
}

async function findLowStockFromHome(
  page: Page,
  sku: string,
): Promise<{ filters: Locator; lowStock: Locator; search: Locator }> {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page
    .getByRole('region', { name: 'دسترسی سریع' })
    .getByRole('link', { name: 'کمبود موجودی قطعات', exact: true })
    .click();
  const main = page.getByRole('main');
  const filters = main.getByRole('navigation', { name: 'فیلتر وضعیت پیشنهادها' });
  const lowStock = filters.getByRole('link', { name: 'کمبود موجودی', exact: true });
  await expect(lowStock).toHaveAttribute('aria-current', 'page');
  const search = main.getByRole('form', { name: 'جست‌وجوی پیشنهادهای فروش' });
  await search.getByRole('searchbox').fill(sku);
  await search.getByRole('button', { name: 'جست‌وجو در پیشنهادها' }).click();
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get('status') === 'LOW_STOCK' && url.searchParams.get('offerQ') === sku,
  );
  return { filters, lowStock, search };
}

async function declareMinimum(row: Locator): Promise<void> {
  await expect(row).toContainText('منتشرشده');
  await expect(row.getByText(`کمتر از حداقل سفارش (${minimum})`)).toBeVisible();
  const edit = row.getByText('ویرایش پیشنهاد');
  const stock = row.locator('input[name="availableQuantity"]');
  await edit.click();
  await expect(stock).toHaveValue(belowMinimum);
  await stock.fill(minimum);
  await expect(row).toContainText(`تعداد مجاز در هر سفارش فقط ${minimum} عدد است`);
  await row.getByRole('button', { name: 'ذخیره تغییرات' }).click();
  await expect(row.page().getByRole('main').getByText('درخواست شما ثبت شد')).toBeVisible();
}

async function replenishFromHome(page: Page, sku: string, offerId: string): Promise<void> {
  const { filters, lowStock, search } = await findLowStockFromHome(page, sku);
  const main = page.getByRole('main');
  const row = main.getByRole('row').filter({ hasText: offerId });
  await declareMinimum(row);

  await page.reload();
  await expect(lowStock).toHaveAttribute('aria-current', 'page');
  await expect(search.getByRole('searchbox')).toHaveValue(sku);
  await expect(main.getByText('پیشنهادی با این عبارت پیدا نشد')).toBeVisible();
  await expect(row).toHaveCount(0);

  await filters.getByRole('link', { name: 'منتشرشده', exact: true }).click();
  await expect(row).toBeVisible();
  await page.reload();
  await expect(row).toContainText('منتشرشده');
  await expect(row.getByRole('cell', { name: minimum, exact: true })).toBeVisible();
  await row.getByText('ویرایش پیشنهاد').click();
  await expect(row.locator('input[name="availableQuantity"]')).toHaveValue(minimum);
}

function stockRows(page: Page): Locator {
  return page
    .getByRole('table', { name: 'موجودی کالاها در انبار' })
    .locator('tbody')
    .getByRole('row');
}

async function stockWarehouse(
  page: Page,
  name: string,
  productIds: readonly string[],
): Promise<string> {
  await page.goto('/inventory');
  const create = page.getByRole('form', { name: INVENTORY_COMMAND_LABELS.CREATE_WAREHOUSE });
  await create.getByLabel('نام انبار').fill(name);
  await create.getByRole('button', { name: INVENTORY_COMMAND_LABELS.CREATE_WAREHOUSE }).click();
  await expect(page.getByText(INVENTORY_DONE_MESSAGES.CREATE_WAREHOUSE)).toBeVisible();
  const id = new URL(page.url()).searchParams.get('warehouse');
  if (!id) throw new Error('Missing warehouse ID on creation confirmation');

  const receipt = page.getByRole('form', { name: INVENTORY_COMMAND_LABELS.RECEIVE_STOCK });
  for (const productId of productIds) {
    await receipt.getByLabel('شناسه کالا').fill(productId);
    await receipt.getByLabel('تعداد دریافتی').fill(warehouseQuantity);
    await receipt.getByRole('button', { name: INVENTORY_COMMAND_LABELS.RECEIVE_STOCK }).click();
    await expect(page.getByText(INVENTORY_DONE_MESSAGES.RECEIVE_STOCK)).toBeVisible();
    const received = stockRows(page).filter({ hasText: productId });
    await expect(received.getByRole('cell', { name: warehouseQuantity, exact: true })).toHaveCount(
      2,
    );
  }
  return id;
}

test('checking warehouse stock preserves the seller’s declared availability until edited', async ({
  page,
}) => {
  test.skip(process.env.WEB_LIVE_STACK_E2E_EXP004 !== 'true', 'Requires the inventory stack');
  test.skip(
    process.env.RASTA_PROVINCE_PROFILE !== undefined &&
      !loadProvinceProfile().modules.includes('inventory'),
    'The inventory module is disabled',
  );
  test.setTimeout(120_000);
  const seller = await installLiveSession(page.context(), 'orgAdminB');
  const sku = `E2E-${randomUUID().toUpperCase()}`;
  const target = await publishLowStockOffer(page, `${sku}-A`);
  const other = await publishLowStockOffer(page, `${sku}-B`);
  const firstName = `انبار اول ${sku}`;
  const secondName = `انبار دوم ${sku}`;
  const firstId = await stockWarehouse(page, firstName, [other.productId]);
  const secondId = await stockWarehouse(page, secondName, [other.productId, target.productId]);

  await findLowStockFromHome(page, sku);
  const main = page.getByRole('main');
  const offers = main
    .getByRole('table', { name: 'وضعیت، قیمت و موجودی پیشنهادهای فروش سازمان' })
    .locator('tbody')
    .getByRole('row');
  const row = offers.filter({ hasText: target.offerId });
  const unrelated = offers.filter({ hasText: other.offerId });
  await expect(page).toHaveURL((url) => url.searchParams.get('ctx') === seller.context);
  await expect(unrelated).toBeVisible();
  await expect(row.locator('input[name="availableQuantity"]')).toHaveValue(belowMinimum);
  const inspect = row.getByRole('link', { name: `بررسی موجودی انبار برای ${target.productId}` });

  async function expectSelection(path: string, warehouse: string | null = null): Promise<void> {
    await expect(page).toHaveURL(
      (url) =>
        url.pathname === path &&
        url.searchParams.get('ctx') === seller.context &&
        url.searchParams.get('productId') === target.productId &&
        url.searchParams.get('warehouse') === warehouse,
    );
  }

  let writes = 0;
  const countWrites = (request: Request): void => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method())) writes++;
  };
  page.on('request', countWrites);
  await inspect.click();
  await expectSelection('/inventory');
  await expect(main.getByRole('link', { name: 'حذف فیلتر محصول' })).toBeVisible();
  await main.getByRole('link', { name: firstName, exact: true }).click();
  await expectSelection('/inventory', firstId);
  await expect(main.getByText('موجودی این محصول ثبت نشده است')).toBeVisible();
  await expect(stockRows(page)).toHaveCount(0);

  await main.getByRole('link', { name: secondName, exact: true }).click();
  await expectSelection('/inventory', secondId);
  const stock = stockRows(page);
  await expect(stock).toHaveCount(1);
  await expect(stock).toContainText(target.productId);
  // Both on-hand and available stock exceed the seller's declaration.
  await expect(stock.getByRole('cell', { name: warehouseQuantity, exact: true })).toHaveCount(2);
  await expect(stock.filter({ hasText: other.productId })).toHaveCount(0);
  await stock
    .getByRole('link', { name: `مدیریت پیشنهادهای فروش برای ${target.productId}` })
    .click();
  await expectSelection('/marketplace/offers');
  await expect(inspect).toBeVisible();
  await expect(unrelated).toHaveCount(0);
  await page.reload();
  await expectSelection('/marketplace/offers');
  await expect(main.getByRole('link', { name: 'پاک کردن فیلتر کالا یا خدمت' })).toBeVisible();
  await expect(offers).toHaveCount(1);
  await expect(unrelated).toHaveCount(0);
  await expect(inspect).toBeVisible();
  page.off('request', countWrites);
  expect(writes).toBe(0);

  await declareMinimum(row);
  await page.reload();
  await expectSelection('/marketplace/offers');
  await expect(row.getByRole('cell', { name: minimum, exact: true })).toBeVisible();
  await expect(inspect).toHaveCount(0);
  await expect(unrelated).toHaveCount(0);
});

test('replenishing a published offer from home unlocks the buyer minimum without ordering', async ({
  browser,
  page: buyerPage,
}) => {
  test.setTimeout(90_000);
  const sellerContext = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
  try {
    const seller = await installLiveSession(sellerContext, 'orgAdminB');
    const buyer = await installLiveSession(buyerPage.context(), 'orgAdmin');
    expect(buyer.organizationId).not.toBe(seller.organizationId);
    const sellerPage = await sellerContext.newPage();
    const sku = `E2E-${randomUUID().toUpperCase()}`;
    const { productId, offerId } = await publishLowStockOffer(sellerPage, sku);

    let submissions = 0;
    await buyerPage.route('**/*', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      submissions++;
      await route.abort();
    });
    await buyerPage.goto(`/marketplace/${encodeURIComponent(productId)}`);
    await expect(buyerPage.locator('html')).toHaveAttribute('dir', 'rtl');
    const main = buyerPage.getByRole('main');
    const table = main.getByRole('table', { name: 'فهرست پیشنهادهای تأمین‌کنندگان' });
    const row = table.locator('tbody').getByRole('row');
    const form = main.getByRole('form', { name: 'ثبت سفارش' });
    await expect(row).toContainText('موجودی کمتر از حداقل سفارش');
    await expect(main.getByText('پیشنهادی برای سفارش نیست')).toBeVisible();
    await expect(form).toHaveCount(0);

    await replenishFromHome(sellerPage, sku, offerId);
    await buyerPage.reload();
    const select = form.locator('select[name="offerId"]');
    const option = select.locator('option').filter({ hasText: seller.organizationId });
    await expect(option).toHaveAttribute('value', offerId);
    await expect(option).toContainText(`کمینه ${minimum} — موجودی ${minimum}`);
    const comparison = main.getByRole('textbox', { name: /تعداد برای مقایسه/ });
    const choose = row.getByRole('button', { name: /انتخاب پیشنهاد/ });
    await comparison.fill(belowMinimum);
    await expect(row).toContainText('تعداد کمتر از حداقل سفارش است');
    await expect(choose).toBeDisabled();
    await comparison.fill(minimum);
    await choose.click();
    await expect(select).toHaveValue(offerId);
    await expect(form.locator('input[name="quantity"]')).toHaveValue(minimum);
    await expect(form.getByText(/^جمع برآوردی:/)).toHaveText(
      `جمع برآوردی: ${formatMoney(PRICE * BigInt(MINIMUM))}`,
    );
    await expect(form.getByRole('button', { name: 'ثبت سفارش', exact: true })).toBeEnabled();
    expect(submissions).toBe(0);
  } finally {
    await sellerContext.close();
  }
});
