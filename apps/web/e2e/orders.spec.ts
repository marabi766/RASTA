import { randomUUID } from 'node:crypto';
import { loadProvinceProfile } from '@rasta/config';

import { test, expect, type APIRequestContext, type BrowserContext } from './expect';

import { formatMoney } from '../src/lib/format';
import { ORDER_STATUS_LABELS } from '../src/lib/order-fields';
import { newCsrfToken, sealSession, SESSION_COOKIE } from '../src/server/session';
import { actingAccessToken } from '../src/test/session-token';
import { LAYOUT_ORIGIN, layoutSessionSecret } from './layout/constants';
import { LAYOUT_ORGANIZATION } from './layout/harness';
import { installLiveSession } from './live-session';

// Restrict the fixture session to one role so admin or seller access cannot mask a buyer regression.
async function installSearchSession(context: BrowserContext, role: string): Promise<void> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const subject = 'search-fixture';
  const value = sealSession({
    subject,
    username: subject,
    organizationId: LAYOUT_ORGANIZATION,
    accessToken: actingAccessToken(LAYOUT_ORGANIZATION, [role], { sub: subject }),
    accessTokenExpiresAt: issuedAt + 3600,
    refreshToken: 'layout-refresh',
    csrfToken: newCsrfToken(),
    issuedAt,
  }, layoutSessionSecret());
  await context.addCookies([
    { name: SESSION_COOKIE, value, url: LAYOUT_ORIGIN, httpOnly: true, sameSite: 'Strict' },
  ]);
}

test.describe('portal product search', () => {
  const partsEnabled = process.env.RASTA_PROVINCE_PROFILE === undefined ||
    loadProvinceProfile().modules.includes('parts');
  const name = 'شیلنگ هیدرولیک صنعتی فشار قوی نوع 1 با اتصال دوسر فلزی';
  const path = '/marketplace/PRD_01J9ZK4W8Q2M6R1T5V7X3C0001';

  test('a buyer finds a part by name and SKU and opens its comparison', async ({ context, page }) => {
    test.skip(!partsEnabled, 'The parts module is disabled');
    await installSearchSession(context, 'PROCUREMENT_USER');
    await page.goto(LAYOUT_ORIGIN + '/search');
    const main = page.getByRole('main');
    const input = main.getByRole('searchbox');
    const result = main.locator(`a[href="${path}"]`);
    await input.fill('قطعه ناموجود');
    await expect(result).toHaveCount(0);
    await input.fill(name);
    await expect(result).toContainText('SKU-HYD-00001');
    await input.fill('SKU-HYD-۰۰۰۰۱');
    await expect(main.locator('a[href^="/marketplace/"]')).toHaveCount(1);
    await expect(result).toContainText(name);
    await result.click();
    await expect(page).toHaveURL(LAYOUT_ORIGIN + path);
    await expect(page.getByRole('heading', { name })).toBeVisible();
    await expect(page.getByRole('table', { name: 'فهرست پیشنهادهای تأمین‌کنندگان' })).toBeVisible();
  });

  test('ineligible sessions see no products or comparisons', async ({ context, page }) => {
    await installSearchSession(context, partsEnabled ? 'FLEET_MANAGER' : 'PROCUREMENT_USER');
    await page.goto(LAYOUT_ORIGIN + '/search');
    const main = page.getByRole('main');
    await expect(main.getByRole('searchbox')).toBeVisible();
    await expect(main.locator('a[href^="/marketplace"]')).toHaveCount(0);
    await main.getByRole('searchbox').fill('SKU-HYD-00001');
    await expect(main.getByText('نتیجه‌ای پیدا نشد')).toBeVisible();
    await expect(main.getByText(name)).toHaveCount(0);
  });
});

/**
 * Placing an order through the live stack (EXP-003), and who can see it.
 *
 * ## No money moves
 *
 * CI starts marketplace-service with `MARKETPLACE_TEMPORAL_ENABLED=false`
 * (ADR-039's explicit no-Temporal mode), so no saga runs: an order stays
 * `PENDING`, nothing is held, and economic-service is not in this stack. The
 * suite never confirms receipt, never settles — `e2e/README.md`: no browser test
 * may start money moving.
 *
 * ## The data
 *
 * marketplace-service's demo seed gives each tenant offers on the same product:
 * `PRD_SEED_AGGREGATE` is offered by ORG-DEH-0001 (`OFR_SEED_AGGREGATE_D1`) and by
 * ORG-DEH-0002 (`OFR_SEED_AGGREGATE_D2`, 8 900 000 per unit, minimum 10, 220
 * available), and ORG-DEH-0002 also holds a **draft** offer
 * (`OFR_SEED_HOSE_D2_DRAFT`) nobody else may see.
 *
 * ## What "another tenant's resource" is here
 *
 * An order has exactly two parties, and the realm has two non-platform
 * organizations. A third, unrelated organization to read an order as does not
 * exist in the realm, so the order-read leg shows the boundary from both sides
 * (each side's list holds only what it is a party to under that role) rather
 * than a stranger's 404 — that needs a third persona, which is realm and
 * identity-seed work outside `apps/web`. The **write** leg has a real stranger:
 * ORG-DEH-0002's draft offer is, to ORG-DEH-0001, an offer that does not exist,
 * and an order against it must be answered exactly as one against an id that was
 * never there.
 *
 * Specs here share what the first one places, so they run in order.
 */

test.describe('placing an order through the live stack', () => {
  test.skip(
    process.env.WEB_LIVE_STACK_E2E !== 'true',
    'needs the live stack the Portal in a browser job starts',
  );
  test.describe.configure({ mode: 'serial' });

  const PRODUCT = 'PRD_SEED_AGGREGATE';
  const OWN_OFFER = 'OFR_SEED_AGGREGATE_D1';
  const OTHER_OFFER = 'OFR_SEED_AGGREGATE_D2';
  const OTHER_TENANT_DRAFT = 'OFR_SEED_HOSE_D2_DRAFT';
  const MISSING_OFFER = 'OFR_SEED_9999';
  const MINIMUM = 10;
  const UNIT_PRICE = 8_900_000n;
  const BUYER = 'ORG-DEH-0001';
  const SUPPLIER = 'ORG-DEH-0002';

  const gatewayUrl = (path: string): string => {
    const base = process.env.API_GATEWAY_URL;
    if (!base) throw new Error('The live portal browser test requires API_GATEWAY_URL');
    return `${base.replace(/\/+$/, '')}${path}`;
  };

  const headers = (token: string, key?: string) => ({
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    ...(key ? { 'idempotency-key': key } : {}),
  });

  interface OrderBody {
    id: string;
    status: string;
    buyerOrganizationId: string;
    supplierOrganizationId: string;
    totalAmountMinor: string;
    lines: { offerId: string; quantity: number; unitPriceMinor: string }[];
  }

  async function orderIds(
    request: APIRequestContext,
    token: string,
    role: 'BUYER' | 'SUPPLIER',
  ): Promise<string[]> {
    const response = await request.get(gatewayUrl(`/v1/orders?role=${role}&limit=100`), {
      headers: headers(token),
    });
    expect(response.status()).toBe(200);
    return ((await response.json()) as { items: { id: string }[] }).items.map((o) => o.id);
  }

  /**
   * The version of `offerId` this buyer reads now (D-156: an order names it) —
   * or 1 for an offer it cannot read, which is answered 404 before any version
   * is looked at.
   */
  async function versionOf(request: APIRequestContext, token: string, offerId: string) {
    const response = await request.get(gatewayUrl(`/v1/products/${PRODUCT}/offers`), {
      headers: headers(token),
    });
    expect(response.status()).toBe(200);
    const items = ((await response.json()) as { items: { id: string; version: number }[] }).items;
    return items.find((offer) => offer.id === offerId)?.version ?? 1;
  }

  /** What the service says to an order for these offers, reduced to what must not differ. */
  async function answerTo(
    request: APIRequestContext,
    token: string,
    offerId: string,
    quantity = MINIMUM,
  ) {
    const offerVersion = await versionOf(request, token, offerId);
    const response = await request.post(gatewayUrl('/v1/orders'), {
      headers: headers(token, `e2e-${randomUUID()}`),
      data: { lines: [{ offerId, offerVersion, quantity }] },
    });
    const body = (await response.json()) as { code?: string; message?: string };
    return { status: response.status(), code: body.code, message: body.message };
  }

  let placedId = '';

  test('the form excludes the buyer’s own offer and sends only the order at the minimum', async ({
    browser,
    request,
  }) => {
    test.setTimeout(90_000);
    const context = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
    const session = await installLiveSession(context, 'orgAdmin');
    expect(session.organizationId).toBe(BUYER);
    const page = await context.newPage();

    const before = await orderIds(request, session.accessToken, 'BUYER');

    await page.goto(`/marketplace/${PRODUCT}`);
    const form = page.getByRole('form', { name: 'ثبت سفارش' });
    await expect(form).toBeVisible();

    // Its own offer is on the page (the table lists every supplier) but not a
    // choice in the form: a form built only to be refused is not offered.
    const choices = await form
      .locator('select[name="offerId"] option')
      .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
    expect(choices).toContain(OTHER_OFFER);
    expect(choices).not.toContain(OWN_OFFER);

    // The copy that must not claim a bank.
    await expect(form).toContainText('به بانک واقعی وصل نیست');
    await expect(form).not.toContainText(/پرداخت امن|درگاه/);

    // Count the portal POST through the successful redirect as a positive control.
    let submissions = 0;
    page.on('request', (sent) => {
      if (sent.method() === 'POST' && new URL(sent.url()).pathname === `/marketplace/${PRODUCT}`) {
        submissions++;
      }
    });
    const quantity = form.locator('input[name="quantity"]');
    const submit = form.getByRole('button', { name: 'ثبت سفارش' });
    await form.locator('select[name="offerId"]').selectOption(OTHER_OFFER);
    await quantity.fill('1');
    await expect(submit).toBeDisabled();
    await expect(form).toContainText('عدد صحیح از ۱۰ تا');
    await expect(form.getByText(/جمع برآوردی:/)).toHaveCount(0);
    await quantity.press('Enter');
    await expect(page.getByText(/minimum quantity/i)).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/marketplace/${PRODUCT}$`));
    await expect(form.locator('select[name="offerId"]')).toHaveValue(OTHER_OFFER);
    // And nothing was placed.
    expect(await orderIds(request, session.accessToken, 'BUYER')).toEqual(before);
    expect(submissions).toBe(0);

    // At the minimum, in Persian digits as a person on a Persian keyboard types it.
    await quantity.fill('۱۰');
    await expect(submit).toBeEnabled();
    const total = formatMoney((UNIT_PRICE * BigInt(MINIMUM)).toString());
    await expect(form).toContainText(`جمع برآوردی: ${total}`);
    await submit.click();

    // The order's page, with the flash its own write earned, bound to this organization (PR 405 r2 F2).
    await expect(page).toHaveURL(
      new RegExp(`/orders/[^/?]+\\?flash=[^&]+&ctx=${session.context}$`),
    );
    placedId = decodeURIComponent(new URL(page.url()).pathname.split('/').pop() ?? '');
    expect(placedId).not.toBe('');
    expect(submissions).toBe(1);
    const after = await orderIds(request, session.accessToken, 'BUYER');
    expect(after.filter((id) => !before.includes(id))).toEqual([placedId]);

    await expect(page.getByText(/سفارش ثبت شد/)).toBeVisible();
    const main = page.locator('main');
    await expect(main).toContainText(placedId);
    await expect(main).toContainText(ORDER_STATUS_LABELS.PENDING!);
    // Priced by the service, not by the page: the total the portal shows is the
    // one the service holds, read back below.
    await expect(main).toContainText(total);
    await expect(main).not.toContainText(/پرداخت شد|پذیرفته شد/);

    const read = await request.get(gatewayUrl(`/v1/orders/${placedId}`), {
      headers: headers(session.accessToken),
    });
    expect(read.status()).toBe(200);
    const order = (await read.json()) as OrderBody;
    expect(order).toMatchObject({
      status: 'PENDING',
      buyerOrganizationId: BUYER,
      supplierOrganizationId: SUPPLIER,
      totalAmountMinor: (UNIT_PRICE * BigInt(MINIMUM)).toString(),
    });
    expect(order.lines).toMatchObject([
      { offerId: OTHER_OFFER, quantity: MINIMUM, unitPriceMinor: UNIT_PRICE.toString() },
    ]);

    await context.close();
  });

  test('the API independently refuses a quantity below the supplier minimum', async ({
    request,
    browser,
  }) => {
    const context = await browser.newContext();
    const buyer = await installLiveSession(context, 'orgAdmin');
    const before = await orderIds(request, buyer.accessToken, 'BUYER');
    const answer = await answerTo(request, buyer.accessToken, OTHER_OFFER, 1);
    expect(answer).toMatchObject({
      status: 422,
      code: 'BUSINESS_RULE_VIOLATION',
      message: expect.stringMatching(/minimum quantity/i),
    });
    expect(await orderIds(request, buyer.accessToken, 'BUYER')).toEqual(before);
    await context.close();
  });

  test('the service replays an order placed twice under one key, which is what a repeated submit relies on', async ({
    request,
    browser,
  }) => {
    const context = await browser.newContext();
    const session = await installLiveSession(context, 'orgAdmin');
    const key = `e2e-${randomUUID()}`;
    const before = await orderIds(request, session.accessToken, 'BUYER');
    const offerVersion = await versionOf(request, session.accessToken, OTHER_OFFER);
    const send = () =>
      request.post(gatewayUrl('/v1/orders'), {
        headers: headers(session.accessToken, key),
        data: { lines: [{ offerId: OTHER_OFFER, offerVersion, quantity: MINIMUM }] },
      });

    const first = await send();
    const second = await send();
    expect(first.status()).toBe(201);
    expect(second.status()).toBe(201);
    const firstId = ((await first.json()) as OrderBody).id;
    expect(((await second.json()) as OrderBody).id).toBe(firstId);

    // One order for the key, not two: the buyer's list holds it once.
    const ids = await orderIds(request, session.accessToken, 'BUYER');
    expect(ids.filter((id) => !before.includes(id))).toEqual([firstId]);
    await context.close();
  });

  test('both parties are parties, and each list holds an order only under the role it has in it', async ({
    browser,
    request,
  }) => {
    test.skip(placedId === '', 'the order was not placed by the previous test');
    const buyerContext = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
    const buyer = await installLiveSession(buyerContext, 'orgAdmin');
    const supplierContext = await browser.newContext({
      locale: 'fa-IR',
      timezoneId: 'Asia/Tehran',
    });
    const supplier = await installLiveSession(supplierContext, 'orgAdminB');
    expect(supplier.organizationId).toBe(SUPPLIER);

    // The supplier is a party: it reads the order, in the API and in the portal.
    const read = await request.get(gatewayUrl(`/v1/orders/${placedId}`), {
      headers: headers(supplier.accessToken),
    });
    expect(read.status()).toBe(200);
    const page = await supplierContext.newPage();
    await page.goto(`/orders/${placedId}`);
    await expect(page.locator('main')).toContainText(placedId);

    // Roles do not bleed: the supplier did not place it, the buyer is not selling.
    expect(await orderIds(request, supplier.accessToken, 'SUPPLIER')).toContain(placedId);
    expect(await orderIds(request, supplier.accessToken, 'BUYER')).not.toContain(placedId);
    expect(await orderIds(request, buyer.accessToken, 'BUYER')).toContain(placedId);
    expect(await orderIds(request, buyer.accessToken, 'SUPPLIER')).not.toContain(placedId);

    await buyerContext.close();
    await supplierContext.close();
  });

  test('another tenant’s draft offer is answered exactly as an offer that does not exist', async ({
    browser,
    request,
  }) => {
    const context = await browser.newContext();
    const buyer = await installLiveSession(context, 'orgAdmin');
    const before = await orderIds(request, buyer.accessToken, 'BUYER');

    const foreign = await answerTo(request, buyer.accessToken, OTHER_TENANT_DRAFT);
    const missing = await answerTo(request, buyer.accessToken, MISSING_OFFER);

    expect(foreign).toEqual({ status: 404, code: 'NOT_FOUND', message: expect.any(String) });
    // Byte for byte: status, code and message. An id must not tell the draft
    // from the nothing.
    expect(foreign).toEqual(missing);

    // Control, so the 404 above is the boundary and not a broken request: the
    // same call against a published offer of the same tenant is accepted.
    const control = await answerTo(request, buyer.accessToken, OTHER_OFFER);
    expect(control.status).toBe(201);

    // And nothing was placed by the two refusals.
    const after = await orderIds(request, buyer.accessToken, 'BUYER');
    expect(after.filter((id) => !before.includes(id))).toHaveLength(1);
    await context.close();
  });

  test('an organization is refused an order from its own offer, in words, not found', async ({
    browser,
    request,
  }) => {
    const context = await browser.newContext();
    const supplier = await installLiveSession(context, 'orgAdminB');
    const answer = await answerTo(request, supplier.accessToken, OTHER_OFFER);
    expect(answer).toMatchObject({ status: 422, code: 'BUSINESS_RULE_VIOLATION' });
    expect(answer.message).toBe('An organization cannot order from itself');
    await context.close();
  });
});
