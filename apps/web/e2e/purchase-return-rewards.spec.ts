import { randomUUID } from 'node:crypto';

import { ERROR_CODES, ID_PREFIXES, apiErrorSchema, prefixedIdSchema } from '@rasta/contracts';
import { guardedFetch } from '@rasta/testing';
import { z } from 'zod';

import { formatMoney, groupDigits, IRR, toPersianDigits } from '../src/lib/format';
import { withContext } from '../src/lib/page-context';
import { positiveMinor } from '../src/server/finance-amounts';
import { tokenPerson } from '../src/server/realm-roles';
import { expect, test, type Page } from './expect';
import { installLiveSession, type LiveSession } from './live-session';

const recentOrder = 'ORD_01JE2ERETVRNS0000000000001';
const returnId = prefixedIdSchema(ID_PREFIXES.returnRequest);
const rewardId = prefixedIdSchema(ID_PREFIXES.reward);
const purchase = '/v1/rewards/me/purchase';
const gateway = process.env.API_GATEWAY_URL?.replace(/\/+$/, '');

// marketplace-returns.sql has no economic rows. A separate local fixture must
// already have a posted buyer grant and an applied partial return on the same
// purchase, with another unit of its line available. Never post either here.
// A physical receipt is not a settlement reversal or a points debit (Q-76).
const appliedReturn = process.env.WEB_E2E_CREDITED_RETURN_ID;

test.skip(
  process.env.RASTA_PROVINCIAL_E2E !== 'true' ||
    process.env.WEB_LIVE_STACK_E2E !== 'true' ||
    process.env.WEB_LIVE_STACK_E2E_RETURNS !== 'true',
  'Requires the isolated provincial returns stack.',
);

test.use({ trace: 'off' });

test.beforeEach(() => {
  for (const base of [gateway, process.env.OIDC_ISSUER_URL]) {
    if (!base || !/^http:\/\/(localhost|127\.0\.0\.1):\d+(?:\/realms\/rasta)?\/?$/.test(base)) {
      throw new Error('Only local fixture services may be used.');
    }
  }
});

type Command = { body: unknown; key?: string; status?: number };

async function fixtureApi<T>(
  session: LiveSession,
  path: string,
  schema: z.ZodType<T>,
  command?: Command,
): Promise<T> {
  const response = await guardedFetch(`${gateway}${path}`, {
    method: command ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      ...(command && { 'content-type': 'application/json' }),
      ...(command?.key && { 'idempotency-key': command.key }),
    },
    body: command && JSON.stringify(command.body),
  });
  expect(response.status).toBe(command?.status ?? 200);
  const result = schema.safeParse(await response.json());
  if (!result.success) throw new Error('Unexpected fixture response or ownership.');
  return result.data;
}

function owner(session: LiveSession): {
  organizationId: z.ZodLiteral<string>;
  userId: z.ZodLiteral<string>;
} {
  const actor = tokenPerson(session.accessToken)?.actorId;
  if (!actor) throw new Error('Missing fixture actor.');
  return { organizationId: z.literal(session.organizationId), userId: z.literal(actor) };
}

async function lookup(page: Page, session: LiveSession, orderId: string): Promise<void> {
  await page.goto(withContext(session.context, '/rewards?history=purchases'));
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.locator('#orderId').fill(orderId);
  await page.getByRole('button', { name: 'جست‌وجوی امتیاز خرید' }).click();
}

async function expectNoCredit(page: Page, session: LiveSession, orderId: string): Promise<void> {
  await fixtureApi(
    session,
    `${purchase}/lookup`,
    z.strictObject({ ...owner(session), grantId: z.null() }),
    {
      body: { orderId },
    },
  );
  await lookup(page, session, orderId);
  await expect(
    page.getByText('برای این شناسه در سابقهٔ خریدهای شما امتیازی پیدا نشد.'),
  ).toBeVisible();
}

test('a completed marketplace-only order is returnable without a purchase credit', async ({
  page,
}) => {
  const buyer = await installLiveSession(page.context(), 'orgAdmin');
  await page.goto(`/orders/${recentOrder}`);
  await expect(page.getByRole('form', { name: 'درخواست بازگشت کالا' })).toBeVisible();
  await expectNoCredit(page, buyer, recentOrder);
});

function points(value: number): string {
  return toPersianDigits(groupDigits(String(value)));
}

async function history(
  session: LiveSession,
  orderId: string,
): Promise<{
  grantId: string;
  totalPoints: number;
  grossPoints: number;
  grants: { id: string; points: number; grantedAt: string }[];
}> {
  const identity = owner(session);
  const { grantId } = await fixtureApi(
    session,
    `${purchase}/lookup`,
    z.strictObject({ ...identity, grantId: rewardId }),
    { body: { orderId } },
  );
  const result = await fixtureApi(
    session,
    `${purchase}?grantId=${grantId}`,
    z.strictObject({
      ...identity,
      totalPoints: z.number().int().nonnegative(),
      grossPoints: z.number().int().positive(),
      outstandingRuleCount: z.number().int().nonnegative().optional(),
      grants: z
        .array(
          z.strictObject({
            ...identity,
            id: rewardId,
            triggerEvent: z.literal('ORDER_COMPLETED'),
            points: z.number().int().positive(),
            grantedAt: z.iso.datetime(),
          }),
        )
        .min(1),
    }),
  );
  const ids = new Set(result.grants.map((grant) => grant.id));
  expect(ids.has(grantId)).toBe(true);
  expect(ids.size).toBe(result.grants.length);
  expect(result.grants.reduce((sum, grant) => sum + grant.points, 0)).toBe(result.grossPoints);
  return { grantId, ...result };
}

async function creditedFixture(
  page: Page,
  buyer: LiveSession,
  supplier: LiveSession,
  id: string,
): Promise<{
  orderId: string;
  orderLineId: string;
  productId: string;
  grossMinor: string;
}> {
  const parties = {
    buyerOrganizationId: z.literal(buyer.organizationId),
    supplierOrganizationId: z.literal(supplier.organizationId),
  };
  const { orderId, lines } = await fixtureApi(
    buyer,
    `/v1/returns/${id}`,
    z.object({
      ...parties,
      id: z.literal(id),
      status: z.literal('RESOLVED'),
      orderId: prefixedIdSchema(ID_PREFIXES.order),
      lines: z.tuple([
        z.object({
          orderLineId: z.string().regex(/^OLN_[0-9A-HJKMNP-TV-Z]{26}$/),
          productId: prefixedIdSchema(ID_PREFIXES.product),
        }),
      ]),
    }),
  );
  // The shared no-credit order is also mutated by returns.spec.ts.
  expect(orderId).not.toBe(recentOrder);
  const order = await fixtureApi(
    buyer,
    `/v1/orders/${orderId}`,
    z.object({
      ...parties,
      id: z.literal(orderId),
      status: z.literal('COMPLETED'),
      economicSettlementId: z.string().regex(/^STL_[0-9A-HJKMNP-TV-Z]{26}$/),
      economicTransactionId: z.string().min(1),
      currency: z.literal('IRR'),
      totalAmountMinor: positiveMinor,
    }),
  );
  const { outcome } = await fixtureApi(
    buyer,
    `/v1/settlements/${order.economicSettlementId}/returns/${id}`,
    z.strictObject({
      settlementId: z.literal(order.economicSettlementId),
      transactionId: z.literal(order.economicTransactionId),
      orderId: z.literal(orderId),
      returnRequestId: z.literal(id),
      payerOrganizationId: parties.buyerOrganizationId,
      payeeOrganizationId: parties.supplierOrganizationId,
      grossAmountMinor: z.literal(order.totalAmountMinor),
      currency: z.literal('IRR'),
      simulated: z.literal(true),
      outcome: z.strictObject({ status: z.literal('APPLIED'), grossMinor: positiveMinor }),
    }),
  );
  expect(BigInt(outcome.grossMinor) < BigInt(order.totalAmountMinor)).toBe(true);
  await page.goto(`/returns/${id}`);
  const notice = page.getByText(/در تسویهٔ نمایشی این سفارش، مبلغ/);
  await expect(notice).toContainText('هیچ انتقال بانکی واقعی انجام نشده است.');
  await expect(notice.locator('bdi')).toHaveText(formatMoney(outcome.grossMinor, IRR));
  return { orderId, ...lines[0], grossMinor: outcome.grossMinor };
}

test('a second receipt delivery preserves the credited purchase and stays private across organizations', async ({
  page,
  browser,
}) => {
  test.skip(
    appliedReturn === undefined,
    'Requires WEB_E2E_CREDITED_RETURN_ID for a precredited local fixture.',
  );
  test.setTimeout(90_000);
  const id = returnId.parse(appliedReturn);
  const buyer = await installLiveSession(page.context(), 'orgAdmin');
  const other = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
  try {
    const supplier = await installLiveSession(other, 'orgAdminB');
    expect(supplier.organizationId).not.toBe(buyer.organizationId);
    const supplierPage = await other.newPage();
    const fixture = await creditedFixture(page, buyer, supplier, id);
    const { orderId, orderLineId, productId } = fixture;
    const before = await history(buyer, orderId);
    await supplierPage.goto(`/returns/${id}`);
    const summary = supplierPage.getByRole('region', { name: 'وضعیت درخواست بازگشت' });
    await expect(summary.locator(`a[href="/orders/${orderId}"]`)).toBeVisible();
    await expect(summary.getByText(/در تسویهٔ نمایشی این سفارش/)).toHaveCount(0);
    await expectNoCredit(supplierPage, supplier, orderId);
    const denied = await guardedFetch(`${gateway}${purchase}?grantId=${before.grantId}`, {
      headers: { authorization: `Bearer ${supplier.accessToken}` },
    });
    expect(denied.status).toBe(400);
    const error = apiErrorSchema
      .strict()
      .extend({
        details: z.tuple([
          z.strictObject({
            path: z.literal('grantId'),
            message: z.literal('Invalid purchase grant'),
          }),
        ]),
      })
      .safeParse(await denied.json());
    expect(error.success && error.data.code === ERROR_CODES.VALIDATION_FAILED).toBe(true);

    const run = randomUUID().slice(0, 8);
    const reason = `آسیب به یک واحد کالا در حمل — آزمون ${run}`;
    await page.goto(`/orders/${orderId}`);
    const form = page.getByRole('form', { name: 'درخواست بازگشت کالا' });
    await form.getByLabel('دلیل بازگشت').fill(reason);
    await form.locator(`[name="quantity.${orderLineId}"]`).fill('۱');
    await form.getByRole('button', { name: 'درخواست بازگشت کالا' }).click();
    await expect(page).toHaveURL(/\/returns\/RET_[^?]+\?flash=/);
    const path = new URL(page.url()).pathname;
    const returnRequestId = returnId.parse(path.split('/').pop());
    expect(returnRequestId).not.toBe(id);
    await supplierPage.goto(path);
    await expect(supplierPage.getByText(reason)).toBeVisible();
    await supplierPage
      .getByRole('form', { name: 'پذیرفتن بازگشت' })
      .getByRole('button', { name: 'پذیرفتن بازگشت' })
      .click();
    await expect(
      supplierPage.getByText('بازگشت پذیرفته شد. کالا هنوز باید فرستاده، دریافت و بازرسی شود.'),
    ).toBeVisible();

    const organizationId = z.literal(supplier.organizationId);
    const warehouse = await fixtureApi(
      supplier,
      '/v1/warehouses',
      z.object({ id: prefixedIdSchema(ID_PREFIXES.warehouse), organizationId }),
      { body: { name: `انبار بازگشت ${run}` }, key: randomUUID(), status: 201 },
    );
    const dispatch = {
      returnRequestId,
      orderId,
      buyerOrganizationId: buyer.organizationId,
      destinationWarehouseId: warehouse.id,
      lines: [{ orderLineId, productId, quantity: 1 }],
      carrierName: 'باربری آزمون',
    };
    const shipment = await fixtureApi(
      supplier,
      '/v1/return-shipments',
      z.object({
        id: prefixedIdSchema(ID_PREFIXES.returnShipment),
        organizationId,
        status: z.literal('IN_TRANSIT'),
        version: z.number().int().positive(),
      }),
      { body: dispatch, key: randomUUID(), status: 201 },
    );
    const receipt = z.object({
      id: z.literal(shipment.id),
      organizationId,
      destinationWarehouseId: z.literal(warehouse.id),
      status: z.literal('RECEIVED'),
      version: z.literal(shipment.version + 1),
      returnRequestId: z.literal(returnRequestId),
      orderId: z.literal(orderId),
      buyerOrganizationId: z.literal(buyer.organizationId),
      lines: z.tuple([
        z.object({
          orderLineId: z.literal(orderLineId),
          productId: z.literal(productId),
          receivedQuantity: z.literal(1),
          expectedQuantity: z.literal(1),
        }),
      ]),
      receivedAt: z.iso.datetime(),
    });
    const command = { key: randomUUID(), body: { lines: [{ orderLineId, receivedQuantity: 1 }] } };
    const endpoint = `/v1/return-shipments/${shipment.id}/receive`;
    const first = await fixtureApi(supplier, endpoint, receipt, command);
    const after = await history(buyer, orderId);
    expect(after).toEqual(before);
    const replay = await fixtureApi(supplier, endpoint, receipt, command);
    expect(replay).toEqual(first);
    const stored = await fixtureApi(supplier, `/v1/return-shipments/${shipment.id}`, receipt);
    expect(stored).toEqual(first);
    await page.goto(path);
    await expect(page.getByRole('region', { name: 'جابه‌جایی و بازرسی کالا' })).toContainText(
      'دریافت‌شده، در انتظار بازرسی',
    );
    await expect(page.getByText(/برای این بازگشت به کیف پول خریدار برگشت/)).toHaveCount(0);
    expect(await creditedFixture(page, buyer, supplier, id)).toEqual(fixture);
    expect(await history(buyer, orderId)).toEqual(after);

    await lookup(page, buyer, orderId);
    await expect(page.getByRole('heading', { name: 'جزئیات امتیازهای خرید' })).toBeVisible();
    await expect(
      page.locator('dl').filter({ hasText: 'موجودی فعلی امتیازهای من' }).locator('dd'),
    ).toHaveText(points(before.totalPoints));
    await expect(
      page.getByRole('heading', { name: /جمع ناخالص امتیازهای این خرید/ }).locator('strong'),
    ).toHaveText(`${points(before.grossPoints)} امتیاز`);
  } finally {
    await other.close();
  }
});
