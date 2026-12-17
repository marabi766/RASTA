import { randomUUID } from 'node:crypto';
import { loadProvinceProfile } from '@rasta/config';
import { z } from 'zod';

import { formatMoney, toPersianDigits } from '../src/lib/format';
import { ORDER_STATUS_LABELS } from '../src/lib/order-fields';
import { test, expect, type Page } from './expect';
import { installLiveSession } from './live-session';

const UNIT_PRICE = 125_000n;
const QUANTITY = 3;
const TOTAL = (UNIT_PRICE * BigInt(QUANTITY)).toString();

// As in orders.spec.ts, the disposable stack must have Temporal disabled
// (ADR-039) and orgAdminB must already be qualified for GOODS_SUPPLY.
test.skip(process.env.WEB_LIVE_STACK_E2E !== 'true', 'Requires the disposable portal stack');
test.skip(
  process.env.RASTA_PROVINCE_PROFILE !== undefined &&
    !loadProvinceProfile().modules.includes('parts'),
  'The parts module is disabled',
);

async function publishFirstOffer(
  page: Page,
  sku: string,
  name: string,
): Promise<{ productId: string; offerId: string }> {
  await page.goto('/marketplace');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page
    .getByRole('navigation', { name: 'ناوبری اصلی' })
    .getByRole('link', { name: 'ثبت کالا یا خدمت جدید', exact: true })
    .click();
  const main = page.getByRole('main');
  await main.locator('input[name="sku"]').fill(sku);
  await main.locator('input[name="name"]').fill(name);
  await main.locator('input[name="category"]').fill('قطعات');
  await main.locator('input[name="unit"]').fill('عدد');
  await main.getByRole('button', { name: 'ثبت در فهرست' }).click();
  await expect(main.getByText('محصول در فهرست ثبت شد')).toBeVisible();
  await expect(main).toContainText(sku);
  const productId = new URL(page.url()).searchParams.get('id');
  if (!productId) throw new Error('Missing product ID on registration confirmation');

  await main.getByRole('link', { name: 'تنظیم پیشنهاد فروش' }).click();
  const product = main.getByRole('radio', { name: sku });
  await expect(product).toHaveValue(productId);
  await product.check();
  const create = main.locator('form').filter({ has: page.getByRole('radio', { name: sku }) });
  await create.locator('input[name="unitPriceMinor"]').fill(toPersianDigits(UNIT_PRICE.toString()));
  await create.locator('input[name="availableQuantity"]').fill('۱۲');
  await create.locator('input[name="minimumQuantity"]').fill('۲');
  await create.locator('input[name="leadTimeDays"]').fill('۷');
  await create.getByRole('button', { name: 'ثبت و انتشار پیشنهاد' }).click();
  await expect(main.getByText('درخواست شما ثبت شد')).toBeVisible();
  const published = main.getByRole('row').filter({ hasText: productId });
  await expect(published).toContainText('منتشرشده');
  const offerId = await published.getByRole('rowheader').innerText();
  return { productId, offerId };
}

async function shortenDelivery(page: Page, offerId: string): Promise<void> {
  // Start without the publication flash so only a new save can satisfy the confirmation.
  await page.goto('/marketplace/offers');
  const row = page.getByRole('row').filter({ hasText: offerId });
  await row.getByText('ویرایش پیشنهاد').click();
  const delivery = row.locator('input[name="leadTimeDays"]');
  await expect(delivery).toHaveValue('۷');
  await delivery.fill('۲');
  await row.getByRole('button', { name: 'ذخیره تغییرات' }).click();
  await expect(page.getByText('درخواست شما ثبت شد')).toBeVisible();
  await expect(row).toContainText('منتشرشده');
}

test('a buyer orders the seller’s first offer after refreshing its delivery terms', async ({
  browser,
  page: buyerPage,
  request,
}) => {
  test.setTimeout(90_000);
  const gateway = process.env.API_GATEWAY_URL?.replace(/\/+$/, '');
  if (!gateway) throw new Error('The disposable stack requires API_GATEWAY_URL');
  if (
    process.env.MARKETPLACE_TEMPORAL_ENABLED &&
    process.env.MARKETPLACE_TEMPORAL_ENABLED !== 'false'
  ) {
    throw new Error('Order placement requires Temporal to be disabled');
  }

  const sellerContext = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
  try {
    const seller = await installLiveSession(sellerContext, 'orgAdminB');
    const buyer = await installLiveSession(buyerPage.context(), 'orgAdmin');
    expect(buyer.organizationId).not.toBe(seller.organizationId);
    const sellerPage = await sellerContext.newPage();
    const sku = `E2E-${randomUUID().toUpperCase()}`;
    const name = `فیلتر آزمایشی ${sku}`;
    const { productId, offerId } = await publishFirstOffer(sellerPage, sku, name);

    await buyerPage.goto('/marketplace');
    const main = buyerPage.getByRole('main');
    const search = main.getByRole('form', { name: 'جست‌وجوی کالا و خدمت' });
    await search.getByRole('searchbox', { name: 'جست‌وجو', exact: true }).fill(sku);
    await search.getByRole('button', { name: 'جست‌وجو' }).click();
    await main.getByRole('link', { name, exact: true }).click();
    await expect(buyerPage).toHaveURL((url) => url.pathname === `/marketplace/${productId}`);
    const form = main.getByRole('form', { name: 'ثبت سفارش' });
    const offer = form
      .locator('select[name="offerId"] option')
      .filter({ hasText: seller.organizationId });
    await expect(offer).toHaveAttribute('value', offerId);
    await expect(offer).toContainText('تحویل ۷ روز');

    await shortenDelivery(sellerPage, offerId);
    await buyerPage.reload();
    await expect(offer).toHaveAttribute('value', offerId);
    await expect(offer).toContainText('تحویل ۲ روز — کمینه ۲ — موجودی ۱۲');
    // Capture the buyer-visible version before checkout, independently of the order response.
    const headers = { authorization: `Bearer ${buyer.accessToken}` };
    const refreshed = await request.get(
      `${gateway}/v1/products/${encodeURIComponent(productId)}/offers`,
      { headers },
    );
    expect(refreshed.status()).toBe(200);
    const {
      items: [current],
    } = z
      .object({
        items: z.tuple([
          z.object({
            id: z.literal(offerId),
            productId: z.literal(productId),
            supplierOrganizationId: z.literal(seller.organizationId),
            leadTimeDays: z.literal(2),
            version: z.number().int().positive(),
          }),
        ]),
      })
      .parse(await refreshed.json());
    await main.getByRole('button', { name: 'انتخاب پیشنهاد با تحویل ۲ روزه' }).click();
    await expect(form.locator('select[name="offerId"]')).toHaveValue(offerId);
    const quantity = toPersianDigits(String(QUANTITY));
    await form.locator('input[name="quantity"]').fill(quantity);
    await expect(form).toContainText('زمان تحویل: ۲ روز');
    await expect(form).toContainText('به بانک واقعی وصل نیست');
    await expect(form).not.toContainText(/پرداخت امن|درگاه/);
    await expect(form).toContainText(`جمع برآوردی: ${formatMoney(TOTAL)}`);
    await form.getByRole('button', { name: 'ثبت سفارش', exact: true }).click();

    await expect(buyerPage).toHaveURL(
      (url) =>
        /^\/orders\/[^/]+$/.test(url.pathname) && url.searchParams.get('ctx') === buyer.context,
    );
    await expect(main.getByText(/سفارش ثبت شد/)).toBeVisible();
    const orderId = decodeURIComponent(new URL(buyerPage.url()).pathname.slice('/orders/'.length));
    await buyerPage.reload();
    await expect(main).toContainText(orderId);
    await expect(main).toContainText(ORDER_STATUS_LABELS.PENDING!);
    await expect(main).toContainText(formatMoney(TOTAL));
    const items = main.getByRole('table', { name: 'اقلام سفارش' });
    await expect(items.getByRole('rowheader', { name, exact: true })).toBeVisible();
    await expect(items.getByRole('cell', { name: quantity, exact: true })).toBeVisible();

    const read = await request.get(`${gateway}/v1/orders/${encodeURIComponent(orderId)}`, {
      headers,
    });
    expect(read.status()).toBe(200);
    expect(await read.json()).toMatchObject({
      id: orderId,
      status: 'PENDING',
      economicTransactionId: null,
      economicSettlementId: null,
      confirmedAt: null,
      buyerOrganizationId: buyer.organizationId,
      supplierOrganizationId: seller.organizationId,
      totalAmountMinor: TOTAL,
      lines: [
        {
          offerId,
          offerVersion: current.version,
          productId,
          productName: name,
          quantity: QUANTITY,
          unitPriceMinor: UNIT_PRICE.toString(),
          lineTotalMinor: TOTAL,
        },
      ],
    });
  } finally {
    await sellerContext.close();
  }
});
