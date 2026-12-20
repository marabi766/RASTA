import { randomUUID } from 'node:crypto';
import { loadProvinceProfile } from '@rasta/config';
import { z } from 'zod';

import { formatMoney, toPersianDigits } from '../src/lib/format';
import { SUBMISSION_FIELD } from '../src/lib/form-fields';
import { COMMAND_LABELS, ORDER_STATUS_LABELS } from '../src/lib/order-fields';
import { OFFER_CHANGED_MESSAGE } from '../src/lib/place-order-fields';
import {
  test,
  expect,
  type APIRequestContext,
  type Browser,
  type Locator,
  type Page,
} from './expect';
import { installLiveSession, type LiveSession } from './live-session';

const FIRST_PRICE = 100_000n;
const SECOND_PRICE = 125_000n;
const STOCK = 12;
const INITIAL_QUANTITY = 2;
const QUANTITY = 3;
const REVISED_PRICE = 150_000n;

// As in orders.spec.ts, the disposable stack must have Temporal disabled
// (ADR-039) and orgAdminB must already be qualified for GOODS_SUPPLY.
test.skip(process.env.WEB_LIVE_STACK_E2E !== 'true', 'Requires the disposable portal stack');
test.skip(
  process.env.RASTA_PROVINCE_PROFILE !== undefined &&
    !loadProvinceProfile().modules.includes('parts'),
  'The parts module is disabled',
);

async function registerProduct(page: Page, sku: string, name: string): Promise<string> {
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
  return productId;
}

async function publishOffer(
  page: Page,
  sku: string,
  productId: string,
  price: bigint,
  delivery: string,
): Promise<string> {
  const main = page.getByRole('main');
  const product = main.getByRole('radio', { name: sku });
  await expect(product).toHaveValue(productId);
  await product.check();
  const create = main.locator('form').filter({ has: page.getByRole('radio', { name: sku }) });
  await create.locator('input[name="unitPriceMinor"]').fill(toPersianDigits(price.toString()));
  await create.locator('input[name="availableQuantity"]').fill(toPersianDigits(String(STOCK)));
  await create
    .locator('input[name="minimumQuantity"]')
    .fill(toPersianDigits(String(INITIAL_QUANTITY)));
  await create.locator('input[name="leadTimeDays"]').fill(delivery);
  await create.getByRole('button', { name: 'ثبت و انتشار پیشنهاد' }).click();
  await expect(main.getByText('درخواست شما ثبت شد')).toBeVisible();
  const published = main
    .getByRole('row')
    .filter({ hasText: productId })
    .filter({ has: page.getByRole('cell', { name: formatMoney(price), exact: true }) });
  await expect(published).toContainText('منتشرشده');
  return published.getByRole('rowheader').innerText();
}

type Change = 'shorten-delivery' | 'reprice-after-selection';

async function reviseOffer(page: Page, offerId: string, change: Change): Promise<void> {
  // Start without the publication flash so only a new save can satisfy the confirmation.
  await page.goto('/marketplace/offers');
  const row = page.getByRole('row').filter({ hasText: offerId });
  await row.getByText('ویرایش پیشنهاد').click();
  if (change === 'shorten-delivery') {
    const delivery = row.locator('input[name="leadTimeDays"]');
    await expect(delivery).toHaveValue('۷');
    await delivery.fill('۲');
  } else {
    const price = row.locator('input[name="unitPriceMinor"]');
    await expect(price).toHaveValue(toPersianDigits(SECOND_PRICE.toString()));
    await price.fill(toPersianDigits(REVISED_PRICE.toString()));
  }
  await row.getByRole('button', { name: 'ذخیره تغییرات' }).click();
  await expect(page.getByText('درخواست شما ثبت شد')).toBeVisible();
  await expect(row).toContainText('منتشرشده');
}

async function expectEstimate(scope: Locator, price: bigint, quantity: number): Promise<void> {
  const estimate = scope.getByText(/^جمع برآوردی:/);
  await expect(estimate).toBeVisible();
  await expect(estimate).toHaveText(`جمع برآوردی: ${formatMoney(price * BigInt(quantity))}`);
}

// Other journeys can share the buyer. Count only orders for this run's unique product,
// including any duplicate with the wrong offer, across all buyer pages.
async function buyerOrderIds(
  request: APIRequestContext,
  gateway: string,
  buyer: LiveSession,
  productId: string,
): Promise<string[]> {
  const schema = z.object({
    items: z.array(
      z.object({
        id: z.string().min(1),
        buyerOrganizationId: z.literal(buyer.organizationId),
        lines: z.array(z.object({ productId: z.string().min(1) })).min(1),
      }),
    ),
    nextCursor: z.string().min(1).nullable(),
  });
  const ids: string[] = [];
  const seen = new Set<string>();
  const query = new URLSearchParams({ role: 'BUYER', limit: '100' });
  for (;;) {
    const response = await request.get(`${gateway}/v1/orders?${query}`, {
      headers: { authorization: `Bearer ${buyer.accessToken}` },
    });
    expect(response.status()).toBe(200);
    const { items, nextCursor } = schema.parse(await response.json());
    for (const order of items) {
      for (const line of order.lines) {
        if (line.productId !== productId) continue;
        ids.push(order.id);
        break;
      }
    }
    if (!nextCursor) return ids;
    if (seen.has(nextCursor)) throw new Error('Repeated buyer order cursor');
    seen.add(nextCursor);
    query.set('cursor', nextCursor);
  }
}

test('a buyer changes quantity and orders the second published offer at its refreshed terms', async ({
  browser,
  page: buyerPage,
  request,
}) => {
  await orderSecondOffer(browser, buyerPage, request, 'shorten-delivery');
});

test('a stale price creates no order and replay preserves one explicitly accepted revised order', async ({
  browser,
  page,
  request,
}) => {
  await orderSecondOffer(browser, page, request, 'reprice-after-selection');
});

async function orderSecondOffer(
  browser: Browser,
  buyerPage: Page,
  request: APIRequestContext,
  change: Change,
): Promise<void> {
  test.setTimeout(90_000);
  const gateway = process.env.API_GATEWAY_URL?.replace(/\/+$/, '');
  if (!gateway) throw new Error('The disposable stack requires API_GATEWAY_URL');
  // CI supplies this flag to marketplace-service directly.
  if (!process.env.CI || process.env.MARKETPLACE_TEMPORAL_ENABLED !== undefined) {
    expect(process.env.MARKETPLACE_TEMPORAL_ENABLED).toBe('false');
  }

  const sellerContext = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
  try {
    const seller = await installLiveSession(sellerContext, 'orgAdminB');
    const buyer = await installLiveSession(buyerPage.context(), 'orgAdmin');
    expect(buyer.organizationId).not.toBe(seller.organizationId);
    const headers = { authorization: `Bearer ${buyer.accessToken}` };
    const disclosure = await request.get(`${gateway}/v1/wallets/provider/disclosure`, { headers });
    expect(disclosure.status()).toBe(200);
    z.object({ simulated: z.literal(true) }).parse(await disclosure.json());
    const sellerPage = await sellerContext.newPage();
    const sku = `E2E-${randomUUID().toUpperCase()}`;
    const name = `فیلتر آزمایشی ${sku}`;
    const productId = await registerProduct(sellerPage, sku, name);
    const firstId = await publishOffer(sellerPage, sku, productId, FIRST_PRICE, '۵');
    const catalogue = sellerPage.getByRole('form', { name: 'جست‌وجوی کالا و خدمت' });
    await catalogue.getByRole('searchbox').fill(productId);
    await catalogue.getByRole('button', { name: 'جست‌وجو در فهرست' }).click();
    const offerId = await publishOffer(sellerPage, sku, productId, SECOND_PRICE, '۷');
    expect(offerId).not.toBe(firstId);

    await buyerPage.goto('/marketplace');
    const main = buyerPage.getByRole('main');
    const search = main.getByRole('form', { name: 'جست‌وجوی کالا و خدمت' });
    await search.getByRole('searchbox', { name: 'جست‌وجو', exact: true }).fill(sku);
    await search.getByRole('button', { name: 'جست‌وجو' }).click();
    await main.getByRole('link', { name, exact: true }).click();
    await expect(buyerPage).toHaveURL((url) => url.pathname === `/marketplace/${productId}`);
    const form = main.getByRole('form', { name: 'ثبت سفارش' });
    const select = form.locator('select[name="offerId"]');
    const options = select.locator('option').filter({ hasText: seller.organizationId });
    await expect(options).toHaveCount(2);
    await expect(options.first()).toHaveAttribute('value', firstId);
    const offer = options.nth(1);
    await expect(offer).toHaveAttribute('value', offerId);
    await expect(offer).toContainText('تحویل ۷ روز');

    // Read the buyer-visible terms independently of the eventual order response.
    const eligible = z.object({
      productId: z.literal(productId),
      supplierOrganizationId: z.literal(seller.organizationId),
      supplierQualification: z.literal('QUALIFIED'),
      status: z.literal('PUBLISHED'),
      currency: z.literal('IRR'),
      minimumQuantity: z.literal(INITIAL_QUANTITY),
      availableQuantity: z.literal(STOCK),
      version: z.number().int().positive(),
    });
    const readSecondVersion = async (deliveryDays: number, price: bigint): Promise<number> => {
      const response = await request.get(
        `${gateway}/v1/products/${encodeURIComponent(productId)}/offers`,
        { headers },
      );
      expect(response.status()).toBe(200);
      const comparison = z.object({
        items: z.tuple([
          eligible.extend({
            id: z.literal(firstId),
            unitPriceMinor: z.literal(FIRST_PRICE.toString()),
            leadTimeDays: z.literal(5),
          }),
          eligible.extend({
            id: z.literal(offerId),
            unitPriceMinor: z.literal(price.toString()),
            leadTimeDays: z.literal(deliveryDays),
          }),
        ]),
      });
      return comparison.parse(await response.json()).items[1].version;
    };
    const originalVersion = await readSecondVersion(7, SECOND_PRICE);
    const deliveryDays = change === 'shorten-delivery' ? 2 : 7;
    const days = toPersianDigits(String(deliveryDays));
    if (change === 'shorten-delivery') {
      await reviseOffer(sellerPage, offerId, change);
      await buyerPage.reload();
      await expect(offer).toHaveAttribute('value', offerId);
      await expect(offer).toContainText('تحویل ۲ روز — کمینه ۲ — موجودی ۱۲');
    }

    const table = main.getByRole('table', { name: 'فهرست پیشنهادهای تأمین‌کنندگان' });
    const rows = table.locator('tbody').getByRole('row');
    await expect(rows).toHaveCount(2);
    const firstRow = rows.first();
    const secondRow = rows.nth(1);
    const comparison = main.getByRole('textbox', { name: /تعداد برای مقایسه/ });
    const checkoutQuantity = form.locator('input[name="quantity"]');
    const initial = toPersianDigits(String(INITIAL_QUANTITY));
    await comparison.fill(initial);
    await expect(checkoutQuantity).toHaveValue(initial);
    await expectEstimate(firstRow, FIRST_PRICE, INITIAL_QUANTITY);
    await expectEstimate(secondRow, SECOND_PRICE, INITIAL_QUANTITY);
    await firstRow.getByRole('button', { name: 'انتخاب پیشنهاد با تحویل ۵ روزه' }).click();
    await expect(select).toHaveValue(firstId);
    await expectEstimate(form, FIRST_PRICE, INITIAL_QUANTITY);

    const quantity = toPersianDigits(String(QUANTITY));
    await checkoutQuantity.fill(quantity);
    await expect(comparison).toHaveValue(quantity);
    await expectEstimate(firstRow, FIRST_PRICE, QUANTITY);
    await expectEstimate(secondRow, SECOND_PRICE, QUANTITY);
    await expectEstimate(form, FIRST_PRICE, QUANTITY);
    const chooseSecond = secondRow.getByRole('button', {
      name: `انتخاب پیشنهاد با تحویل ${days} روزه`,
    });
    await chooseSecond.click();
    await expect(select).toHaveValue(offerId);
    await expect(checkoutQuantity).toHaveValue(quantity);
    await expectEstimate(form, SECOND_PRICE, QUANTITY);
    const unitPrice = form.getByText(/^قیمت واحد پیشنهاد:/);
    await expect(unitPrice).toBeVisible();
    await expect(unitPrice).toHaveText(`قیمت واحد پیشنهاد: ${formatMoney(SECOND_PRICE)}`);
    const submit = form.getByRole('button', { name: 'ثبت سفارش', exact: true });
    const orders = (): Promise<string[]> => buyerOrderIds(request, gateway, buyer, productId);
    const price = change === 'reprice-after-selection' ? REVISED_PRICE : SECOND_PRICE;
    const totalMinor = (price * BigInt(QUANTITY)).toString();

    if (change === 'reprice-after-selection') {
      // Keep the buyer's original document and signed offer intact during the seller edit.
      await expect(submit).toBeEnabled();
      expect(await orders()).toEqual([]);
      await reviseOffer(sellerPage, offerId, change);
    }

    const revisedVersion = await readSecondVersion(deliveryDays, price);
    expect(revisedVersion).toBeGreaterThan(originalVersion);
    const submission = form.locator(`input[name="${SUBMISSION_FIELD}"]`);
    if (change === 'reprice-after-selection') {
      const originalSubmission = await submission.inputValue();
      expect(originalSubmission.length).toBeGreaterThan(0);
      await expect(select).toHaveValue(offerId);
      await expectEstimate(form, SECOND_PRICE, QUANTITY);
      await expect(form).toContainText('به بانک واقعی وصل نیست');
      await submit.click();

      await expect(main.getByText(OFFER_CHANGED_MESSAGE, { exact: false })).toBeVisible();
      await expect(form).toHaveCount(0);
      expect(await orders()).toEqual([]);

      await main.getByRole('link', { name: 'دیدن دوبارهٔ پیشنهادها' }).click();
      await expect(select).toHaveValue('');
      await expect(submit).toBeDisabled();
      const refreshedSubmission = await submission.inputValue();
      expect(refreshedSubmission.length).toBeGreaterThan(0);
      expect(refreshedSubmission !== originalSubmission).toBe(true);
      await expect(offer).toHaveAttribute('value', offerId);
      await expect(offer).toContainText(formatMoney(price));
      await comparison.fill(quantity);
      await expectEstimate(firstRow, FIRST_PRICE, QUANTITY);
      await expectEstimate(secondRow, price, QUANTITY);
      await expect(submit).toBeDisabled();
      expect(await orders()).toEqual([]);

      await chooseSecond.click();
      await expect(select).toHaveValue(offerId);
      await expect(checkoutQuantity).toHaveValue(quantity);
      await expect(unitPrice).toHaveText(`قیمت واحد پیشنهاد: ${formatMoney(price)}`);
      await expectEstimate(form, price, QUANTITY);
    }

    await expect(form).toContainText(`زمان تحویل: ${days} روز`);
    await expect(form).toContainText('به بانک واقعی وصل نیست');
    await expect(form).not.toContainText(/پرداخت امن|درگاه/);
    await expect(submit).toBeEnabled();
    expect(await orders()).toEqual([]);
    const acceptedKey = await submission.inputValue();
    expect(acceptedKey.length).toBeGreaterThan(0);
    await submit.click();

    await expect(buyerPage).toHaveURL(
      (url) =>
        /^\/orders\/[^/]+$/.test(url.pathname) && url.searchParams.get('ctx') === buyer.context,
    );
    await expect(main.getByText(/سفارش ثبت شد/)).toBeVisible();
    const orderId = decodeURIComponent(new URL(buyerPage.url()).pathname.slice('/orders/'.length));
    const apiPath = `${gateway}/v1/orders/${encodeURIComponent(orderId)}`;
    // Compare the durable purchase only. Never include proofs, keys or actor data in a diff.
    const pending = z.object({
      id: z.literal(orderId),
      status: z.literal('PENDING'),
      economicTransactionId: z.null(),
      economicSettlementId: z.null(),
      confirmedAt: z.null(),
      fulfilledAt: z.null(),
      receiptConfirmedAt: z.null(),
      completedAt: z.null(),
      createdAt: z.iso.datetime(),
      buyerOrganizationId: z.literal(buyer.organizationId),
      supplierOrganizationId: z.literal(seller.organizationId),
      currency: z.literal('IRR'),
      totalAmountMinor: z.literal(totalMinor),
      lines: z.tuple([
        z.object({
          id: z.string().min(1),
          offerId: z.literal(offerId),
          offerVersion: z.literal(revisedVersion),
          productId: z.literal(productId),
          productName: z.literal(name),
          quantity: z.literal(QUANTITY),
          unitPriceMinor: z.literal(price.toString()),
          currency: z.literal('IRR'),
          lineTotalMinor: z.literal(totalMinor),
        }),
      ]),
    });
    const readOrder = async (): Promise<z.infer<typeof pending>> => {
      const read = await request.get(apiPath, { headers });
      expect(read.status()).toBe(200);
      return pending.parse(await read.json());
    };
    const accepted = await readOrder();
    expect(await orders()).toEqual([orderId]);

    if (change === 'reprice-after-selection') {
      // Replay the actual checkout key and version. Prices come only from the service.
      const resubmit = (offerVersion: number) =>
        request.post(`${gateway}/v1/orders`, {
          headers: { ...headers, 'idempotency-key': acceptedKey },
          data: { lines: [{ offerId, offerVersion, quantity: QUANTITY }] },
        });
      const replay = await resubmit(revisedVersion);
      expect(replay.status()).toBe(201);
      expect(pending.parse(await replay.json())).toEqual(accepted);
      const conflict = await resubmit(originalVersion);
      expect(conflict.status()).toBe(409);
      z.object({ code: z.literal('IDEMPOTENCY_KEY_REUSED') }).parse(await conflict.json());
      expect(await readOrder()).toEqual(accepted);
    }

    async function checkPending(page: Page): Promise<void> {
      const main = page.getByRole('main');
      await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
      await expect(main.getByText(/پلتفرم به هیچ بانک یا درگاه واقعی متصل نیست/)).toBeVisible();
      await expect(main).toContainText(orderId);
      await expect(main).toContainText(ORDER_STATUS_LABELS.PENDING!);
      const items = main.getByRole('table', { name: 'اقلام سفارش' });
      const line = items.locator('tbody').getByRole('row');
      await expect(line).toHaveCount(1);
      await expect(
        line.getByRole('rowheader').getByText(name, { exact: true }).first(),
      ).toBeVisible();
      await expect(
        line.getByRole('rowheader').getByText(offerId, { exact: true }).first(),
      ).toBeVisible();
      await expect(line.getByRole('cell')).toHaveText([
        quantity,
        formatMoney(price),
        formatMoney(totalMinor),
      ]);
      const total = items.locator('tfoot').getByRole('cell');
      await expect(total).toBeVisible();
      await expect(total).toHaveText(formatMoney(totalMinor));

      for (const command of ['CONFIRM', 'FULFILL', 'CONFIRM_RECEIPT'] as const) {
        const label = { name: COMMAND_LABELS[command], exact: true };
        await expect(main.getByRole('form', label)).toHaveCount(0);
        await expect(main.getByRole('button', label)).toHaveCount(0);
      }
    }

    await buyerPage.reload();
    await checkPending(buyerPage);
    if (change !== 'reprice-after-selection') return;

    await sellerPage.goto(
      `/orders/${encodeURIComponent(orderId)}?role=SUPPLIER&ctx=${seller.context}`,
    );
    await checkPending(sellerPage);

    // Without a hold, even the correct party must be refused. orders.spec.ts exercises
    // successful dispatch and receipt replay on its own single-use FUNDS_HELD fixture.
    for (const { path, actor, data } of [
      { path: 'confirm', actor: seller, data: {} },
      { path: 'fulfill', actor: seller, data: { trackingReference: 'E2E-PENDING' } },
      { path: 'confirm-receipt', actor: buyer, data: {} },
    ]) {
      const denied = await request.post(`${apiPath}/${path}`, {
        headers: {
          authorization: `Bearer ${actor.accessToken}`,
          'idempotency-key': `e2e-${randomUUID()}`,
        },
        data,
      });
      expect(denied.status()).toBe(422);
      z.object({ code: z.literal('BUSINESS_RULE_VIOLATION') }).parse(await denied.json());
      expect(await readOrder()).toEqual(accepted);
    }
    expect(await orders()).toEqual([orderId]);
  } finally {
    await sellerContext.close();
  }
}
