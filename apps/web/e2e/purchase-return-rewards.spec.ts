import { randomUUID } from 'node:crypto';

import { ERROR_CODES, ID_PREFIXES, apiErrorSchema, prefixedIdSchema } from '@rasta/contracts';
import { guardedFetch } from '@rasta/testing';
import { z } from 'zod';

import { formatMoney, groupDigits, IRR, toPersianDigits } from '../src/lib/format';
import { withContext } from '../src/lib/page-context';
import { tokenPerson } from '../src/server/realm-roles';
import { expect, test, type Page } from './expect';
import {
  purchaseMinor,
  purchasePoints,
  refundMinor,
  verifySingleRefund,
  seedPartialReversal,
  seedPurchase,
  type Purchase,
} from './fixtures/credited-return';
import { installLiveSession, type LiveSession } from './live-session';

const recentOrder = 'ORD_01JE2ERETVRNS0000000000001';
const returnId = prefixedIdSchema(ID_PREFIXES.returnRequest);
const rewardId = prefixedIdSchema(ID_PREFIXES.reward);
const purchase = '/v1/rewards/me/purchase';
const gateway = process.env.API_GATEWAY_URL?.replace(/\/+$/, '');

test.skip(process.env.RASTA_PROVINCIAL_E2E !== 'true', 'Provincial returns suite only.');

test.use({ trace: 'off' });

test.beforeEach(() => {
  if (
    process.env.WEB_LIVE_STACK_E2E !== 'true' ||
    process.env.WEB_LIVE_STACK_E2E_RETURNS !== 'true'
  ) {
    throw new Error('Requires the isolated provincial returns stack.');
  }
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
  const rewards = page
    .getByRole('navigation', { name: 'ناوبری اصلی' })
    .getByRole('link', { name: 'پاداش خریدهای تکمیل‌شده', exact: true });
  await expect(rewards).toHaveAttribute(
    'href',
    withContext(session.context, '/rewards?history=purchases#recent-grants'),
  );
  await rewards.click();
  await expect(page.getByRole('heading', { name: 'امتیاز خریدهای تکمیل‌شده' })).toBeVisible();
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

const detailTitle = 'جزئیات امتیازهای خرید';
const balanceLabel = 'موجودی فعلی امتیازهای من';
const grossLabel = 'جمع ناخالص امتیازهای این خرید';

async function expectPurchaseDetail(
  page: Page,
  paid: Purchase,
  baseline: Awaited<ReturnType<typeof history>>,
): Promise<void> {
  await expect(page.getByRole('heading', { name: detailTitle })).toBeVisible();
  const url = new URL(page.url());
  expect(url.pathname).toBe('/rewards');
  expect(url.searchParams.get('history')).toBe('purchases');
  expect(Boolean(url.searchParams.get('detail'))).toBe(true);
  expect([paid.orderId, paid.grantId].some((id) => url.href.includes(id))).toBe(false);
  await expect(page.locator('dl').filter({ hasText: balanceLabel }).locator('dd')).toHaveText(
    points(baseline.totalPoints),
  );
  const gross = page.getByRole('heading', { name: grossLabel });
  await expect(gross.locator('strong')).toHaveText(`${points(baseline.grossPoints)} امتیاز`);
  const grant = page.getByRole('listitem').filter({ has: gross }).locator('ul > li');
  await expect(grant).toHaveCount(1);
  await expect(grant.locator('time')).toHaveAttribute('datetime', paid.completedAt);
  await expect(grant.getByText(`${points(purchasePoints)} امتیاز`, { exact: true })).toBeVisible();
}

async function expectPrivateDetail(
  buyerPage: Page,
  supplierPage: Page,
  supplier: LiveSession,
  paid: Purchase,
  id: string,
): Promise<void> {
  await supplierPage.goto(`/returns/${id}`);
  const summary = supplierPage.getByRole('region', { name: 'وضعیت درخواست بازگشت' });
  await expect(summary.locator(`a[href="/orders/${paid.orderId}"]`)).toBeVisible();
  await expect(summary.getByText(/در تسویهٔ نمایشی این سفارش/)).toHaveCount(0);
  await expectNoCredit(supplierPage, supplier, paid.orderId);
  const denied = await guardedFetch(`${gateway}${purchase}?grantId=${paid.grantId}`, {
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

  // Use the supplier's own context so a discarded foreign query cannot mask a valid detail.
  const { pathname, search } = new URL(buyerPage.url());
  await supplierPage.goto(withContext(supplier.context, pathname + search));
  await expect(supplierPage.getByRole('alert')).toHaveText('پیوند سابقه امتیازها معتبر نیست');
  await expect(supplierPage.getByRole('heading', { name: detailTitle })).toHaveCount(0);
  await expect(supplierPage.getByText(grossLabel)).toHaveCount(0);
  await expect(supplierPage.getByText(balanceLabel)).toHaveCount(0);
  await expect(supplierPage.locator(`time[datetime="${paid.completedAt}"]`)).toHaveCount(0);
}

async function prepareReceipt(
  buyer: LiveSession,
  supplier: LiveSession,
  { orderId, orderLineId, productId }: Purchase,
  returnRequestId: string,
  run: string,
): Promise<{
  endpoint: string;
  receipt: z.ZodType<{ version: number }>;
  command: Command;
  shipment: { id: string };
}> {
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
  const command = {
    key: randomUUID(),
    body: { expectedVersion: shipment.version, lines: [{ orderLineId, receivedQuantity: 1 }] },
  };
  const endpoint = `/v1/return-shipments/${shipment.id}/receive`;

  return { endpoint, receipt, command, shipment };
}

async function resolveFirst(
  buyer: LiveSession,
  supplier: LiveSession,
  paid: Purchase,
): Promise<string> {
  const { orderId, orderLineId, productId } = paid;
  const scope = z.object({
    orderId: z.literal(orderId),
    buyerOrganizationId: z.literal(buyer.organizationId),
    supplierOrganizationId: z.literal(supplier.organizationId),
    lines: z.tuple([
      z.object({
        orderLineId: z.literal(orderLineId),
        productId: z.literal(productId),
        quantity: z.literal(1),
      }),
    ]),
  });
  const { id } = await fixtureApi(
    buyer,
    `/v1/orders/${orderId}/returns`,
    scope.extend({ id: returnId, status: z.literal('REQUESTED') }),
    {
      body: { reason: 'آسیب به یک واحد کالا در حمل', lines: [{ orderLineId, quantity: 1 }] },
      key: randomUUID(),
      status: 201,
    },
  );
  const request = scope.extend({ id: z.literal(id) });
  await fixtureApi(
    supplier,
    `/v1/returns/${id}/decisions`,
    request.extend({ status: z.literal('AUTHORIZED') }),
    { body: { decision: 'AUTHORIZE' }, key: randomUUID() },
  );
  const { endpoint, receipt, command, shipment } = await prepareReceipt(
    buyer,
    supplier,
    paid,
    id,
    randomUUID().slice(0, 8),
  );
  const received = await fixtureApi(supplier, endpoint, receipt, command);
  const shipmentPath = `/v1/return-shipments/${shipment.id}`;
  const goods = z.object({
    id: z.literal(shipment.id),
    returnRequestId: z.literal(id),
    orderId: z.literal(orderId),
    organizationId: z.literal(supplier.organizationId),
  });
  const inspected = await fixtureApi(
    supplier,
    shipmentPath + '/inspection',
    goods.extend({ status: z.literal('INSPECTED'), version: z.literal(received.version + 1) }),
    { body: { expectedVersion: received.version }, key: randomUUID() },
  );
  await fixtureApi(
    supplier,
    shipmentPath + '/resolution',
    goods.extend({ status: z.literal('RESOLVED'), version: z.literal(inspected.version + 1) }),
    {
      body: {
        expectedVersion: inspected.version,
        dispositions: [{ orderLineId, quantity: 1, disposition: 'SCRAP' }],
      },
      key: randomUUID(),
    },
  );
  await expect
    .poll(
      async () => {
        const detail = await fixtureApi(
          buyer,
          `/v1/returns/${id}`,
          request.extend({ status: z.string(), returnShipmentId: z.string().nullish() }),
        );
        return detail.status === 'RESOLVED' && detail.returnShipmentId === shipment.id;
      },
      { timeout: 30_000, message: 'Marketplace must confirm resolution of this shipment' },
    )
    .toBe(true);
  return id;
}

function refundPath(paid: Purchase, id: string): string {
  return `/v1/settlements/${paid.settlementId}/returns/${id}`;
}

const refundScope = (paid: Purchase, buyer: LiveSession, supplier: LiveSession, id: string) =>
  z.strictObject({
    settlementId: z.literal(paid.settlementId),
    transactionId: z.literal(paid.transactionId),
    orderId: z.literal(paid.orderId),
    returnRequestId: z.literal(id),
    payerOrganizationId: z.literal(buyer.organizationId),
    payeeOrganizationId: z.literal(supplier.organizationId),
    grossAmountMinor: z.literal(purchaseMinor),
    currency: z.literal('IRR'),
    simulated: z.literal(true),
  });

async function noRefund(
  buyer: LiveSession,
  supplier: LiveSession,
  paid: Purchase,
  id: string,
): Promise<void> {
  await fixtureApi(
    buyer,
    refundPath(paid, id),
    refundScope(paid, buyer, supplier, id).extend({
      outcome: z.strictObject({ status: z.literal('UNLINKED') }),
    }),
  );
}

async function creditedFixture(
  page: Page,
  buyer: LiveSession,
  supplier: LiveSession,
  paid: Purchase,
  id: string,
): Promise<string> {
  const { outcome } = await fixtureApi(
    buyer,
    refundPath(paid, id),
    refundScope(paid, buyer, supplier, id).extend({
      outcome: z.strictObject({ status: z.literal('APPLIED'), grossMinor: z.literal(refundMinor) }),
    }),
  );
  await page.goto(`/returns/${id}`);
  const notice = page.getByText(/در تسویهٔ نمایشی این سفارش، مبلغ/);
  await expect(notice).toContainText('هیچ انتقال بانکی واقعی انجام نشده است.');
  await expect(notice.locator('bdi')).toHaveText(formatMoney(outcome.grossMinor, IRR));
  return outcome.grossMinor;
}

test('a second receipt delivery preserves the credited purchase and stays private across organizations', async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(180_000);
  const buyer = await installLiveSession(page.context(), 'orgAdmin');
  const other = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
  try {
    const supplier = await installLiveSession(other, 'orgAdminB');
    expect(supplier.organizationId).not.toBe(buyer.organizationId);
    const supplierPage = await other.newPage();
    const paid = await seedPurchase(
      request,
      buyer,
      supplier.organizationId,
      owner(buyer).userId.value,
    );
    const { orderId, orderLineId } = paid;
    expect(orderId).not.toBe(recentOrder);
    await fixtureApi(
      buyer,
      `/v1/orders/${orderId}`,
      z.object({
        buyerOrganizationId: z.literal(buyer.organizationId),
        supplierOrganizationId: z.literal(supplier.organizationId),
        id: z.literal(orderId),
        status: z.literal('COMPLETED'),
        economicSettlementId: z.literal(paid.settlementId),
        economicTransactionId: z.literal(paid.transactionId),
        currency: z.literal('IRR'),
        totalAmountMinor: z.literal(purchaseMinor),
      }),
    );
    const posted = await history(buyer, orderId);
    expect(posted.grantId).toBe(paid.grantId);
    expect(posted.grossPoints).toBe(purchasePoints);
    expect(posted.grants).toMatchObject([
      { id: paid.grantId, points: purchasePoints, grantedAt: paid.completedAt },
    ]);
    const id = await resolveFirst(buyer, supplier, paid);
    await noRefund(buyer, supplier, paid, id);
    seedPartialReversal(paid, id);
    const applied = verifySingleRefund(paid, id);
    const fixture = await creditedFixture(page, buyer, supplier, paid, id);
    const before = await history(buyer, orderId);
    expect(before).toEqual(posted);
    await lookup(page, buyer, orderId);
    await expectPurchaseDetail(page, paid, before);
    await expectPrivateDetail(page, supplierPage, supplier, paid, id);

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

    const { endpoint, receipt, command, shipment } = await prepareReceipt(
      buyer,
      supplier,
      paid,
      returnRequestId,
      run,
    );
    await noRefund(buyer, supplier, paid, returnRequestId);
    const first = await fixtureApi(supplier, endpoint, receipt, command);
    await noRefund(buyer, supplier, paid, returnRequestId);
    const after = await history(buyer, orderId);
    expect(after).toEqual(before);
    const replay = await fixtureApi(supplier, endpoint, receipt, command);
    expect(replay).toEqual(first);
    await noRefund(buyer, supplier, paid, returnRequestId);
    const stored = await fixtureApi(supplier, `/v1/return-shipments/${shipment.id}`, receipt);
    expect(stored).toEqual(first);
    await page.goto(path);
    await expect(page.getByRole('region', { name: 'جابه‌جایی و بازرسی کالا' })).toContainText(
      'دریافت‌شده، در انتظار بازرسی',
    );
    await expect(page.getByText(/برای این بازگشت به کیف پول خریدار برگشت/)).toHaveCount(0);
    expect(await creditedFixture(page, buyer, supplier, paid, id)).toEqual(fixture);
    expect(await history(buyer, orderId)).toEqual(after);
    await lookup(page, buyer, orderId);
    await expectPurchaseDetail(page, paid, before);
    await page.reload();
    await expectPurchaseDetail(page, paid, before);
    await expectPrivateDetail(page, supplierPage, supplier, paid, id);
    expect(verifySingleRefund(paid, id)).toEqual(applied);
  } finally {
    await other.close();
  }
});
