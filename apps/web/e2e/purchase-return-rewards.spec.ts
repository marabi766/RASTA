import { fork, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';

import {
  ERROR_CODES,
  ID_PREFIXES,
  amountMinorSchema,
  apiErrorSchema,
  prefixedIdSchema,
  seedIdSchema,
} from '@rasta/contracts';
import { guardedFetch } from '@rasta/testing';
import { z } from 'zod';

import { formatMoney, groupDigits, IRR, MINUS_SIGN, toPersianDigits } from '../src/lib/format';
import { withContext } from '../src/lib/page-context';
import { contextTagFor } from '../src/server/context-tag';
import { tokenPerson } from '../src/server/realm-roles';
import type { Transaction } from '../src/server/transactions';
import {
  AUTHORIZED,
  BUYER,
  COMPLETED_ORDER,
  INSPECTED_SHIPMENT,
  LINE_A,
  RETURN_ID,
  STRANGER as fixtureSupplier,
} from '../src/test/return-fixtures';
import { expect, test, type APIRequestContext, type Browser, type Page } from './expect';
import {
  purchaseMinor,
  purchasePoints,
  refundMinor,
  verifySingleRefund,
  seedPartialReversal,
  seedPurchase,
  type Purchase,
} from './fixtures/credited-return';
import { listenOnLoopback } from './fixtures/loopback-http';
import { settlement, settlementPath, transactionPath } from './fixtures/settlement-return';
import { isFixtureSession, signIn, signInMember } from './fixtures/settlement-session';
import { installLiveSession, type LiveSession } from './live-session';

const recentOrder = 'ORD_01JE2ERETVRNS0000000000001';
const returnId = prefixedIdSchema(ID_PREFIXES.returnRequest);
const rewardId = prefixedIdSchema(ID_PREFIXES.reward);
const purchase = '/v1/rewards/me/purchase';
const gateway = process.env.API_GATEWAY_URL?.replace(/\/+$/, '');

test.use({ trace: 'off' });

function requireIsolatedStack(): void {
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
}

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

test.describe('provincial returns', () => {
  test.skip(process.env.RASTA_PROVINCIAL_E2E !== 'true', 'Provincial returns suite only.');
  test.beforeEach(requireIsolatedStack);

  test('a completed marketplace-only order is returnable without a purchase credit', async ({
    page,
  }) => {
    const buyer = await installLiveSession(page.context(), 'orgAdmin');
    await page.goto(`/orders/${recentOrder}`);
    await expect(page.getByRole('form', { name: 'درخواست بازگشت کالا' })).toBeVisible();
    await expectNoCredit(page, buyer, recentOrder);
  });
  test(
    'a second receipt delivery preserves the credited purchase and stays private across organizations',
    exerciseReturn,
  );
});

function points(value: number): string {
  return toPersianDigits(groupDigits(String(value)));
}

// The isolated purchase has exactly one grant. Bind both reads to the seeded ID,
// even if a different purchase by the same buyer has the same gross points.
const purchaseDetail = (
  identity: ReturnType<typeof owner>,
  paid: Pick<Purchase, 'grantId' | 'completedAt'>,
) =>
  z
    .strictObject({
      ...identity,
      // The fixture increments a nonnegative existing balance by this grant.
      totalPoints: z.int32().min(purchasePoints),
      grossPoints: z.literal(purchasePoints),
      outstandingRuleCount: z.number().int().nonnegative().optional(),
      grants: z.tuple([
        z.strictObject({
          ...identity,
          id: rewardId.refine((id) => id === paid.grantId),
          triggerEvent: z.literal('ORDER_COMPLETED'),
          points: z.literal(purchasePoints),
          grantedAt: z.iso.datetime().refine((at) => at === paid.completedAt),
          matchesEvaluation: z.boolean().optional(),
          matchesReservationPoints: z.boolean().optional(),
        }),
      ]),
    })
    .refine(({ outstandingRuleCount, grants: [grant] }) => {
      if (grant.matchesReservationPoints !== undefined && grant.matchesEvaluation !== true)
        return false;
      // A legacy count alone says nothing about this grant's evaluation.
      if (grant.matchesEvaluation === undefined) return true;
      return (
        outstandingRuleCount !== undefined && (grant.matchesEvaluation || outstandingRuleCount > 0)
      );
    });

type PurchaseDetail = z.infer<ReturnType<typeof purchaseDetail>>;

async function history(session: LiveSession, paid: Purchase): Promise<PurchaseDetail> {
  const identity = owner(session);
  const { grantId } = await fixtureApi(
    session,
    `${purchase}/lookup`,
    z.strictObject({ ...identity, grantId: rewardId.refine((id) => id === paid.grantId) }),
    { body: { orderId: paid.orderId } },
  );
  return fixtureApi(session, `${purchase}?grantId=${grantId}`, purchaseDetail(identity, paid));
}

// Read the stored personal balance independently of both purchase detail
// and the opt-in simulation. A fixture compensation must never spend points.
async function persistedBalance(session: LiveSession): Promise<number> {
  const { balance } = await fixtureApi(
    session,
    '/v1/rewards/me',
    z.object({
      balance: z.object({ ...owner(session), totalPoints: z.number().int().nonnegative() }),
    }),
  );
  return balance.totalPoints;
}

test.describe('purchase detail contract', () => {
  const buyer = { organizationId: 'ORG-TEST-A', userId: 'USR-TEST-A' };
  const paid = {
    grantId: 'RWD_00000000000000000000000001',
    completedAt: '2026-01-01T00:00:00.000Z',
  };
  const schema = purchaseDetail(
    {
      organizationId: z.literal(buyer.organizationId),
      userId: z.literal(buyer.userId),
    },
    paid,
  );
  const grant = {
    ...buyer,
    id: paid.grantId,
    triggerEvent: 'ORDER_COMPLETED',
    points: purchasePoints,
    grantedAt: paid.completedAt,
  };
  const detail = {
    ...buyer,
    grossPoints: purchasePoints,
    totalPoints: purchasePoints * 2,
    grants: [grant],
  };

  test('preserves unknown, matched and mismatched evaluation and reservation states', () => {
    for (const response of [
      detail,
      { ...detail, outstandingRuleCount: 0 },
      { ...detail, outstandingRuleCount: 1, grants: [{ ...grant, matchesEvaluation: false }] },
      ...[{}, { matchesReservationPoints: true }, { matchesReservationPoints: false }].map(
        (flags) => ({
          ...detail,
          outstandingRuleCount: 0,
          grants: [{ ...grant, matchesEvaluation: true, ...flags }],
        }),
      ),
    ])
      expect(schema.parse(response)).toStrictEqual(response);
  });

  test('rejects inconsistent frozen evaluation flags and private reservation data', () => {
    for (const [count, flags] of [
      [undefined, { matchesEvaluation: true }],
      [0, { matchesEvaluation: false }],
      [1, { matchesReservationPoints: false }],
      [1, { matchesEvaluation: false, matchesReservationPoints: true }],
      [1, { matchesEvaluation: false, matchesReservationPoints: false }],
      [0, { matchesEvaluation: 'true' }],
      [0, { matchesEvaluation: true, matchesReservationPoints: null }],
      [0, { matchesEvaluation: true, reservedPoints: purchasePoints }],
    ] as const) {
      expect(
        schema.safeParse({
          ...detail,
          outstandingRuleCount: count,
          grants: [{ ...grant, ...flags }],
        }).success,
      ).toBe(false);
    }
  });

  test('rejects foreign, duplicate or altered grants and incorrect gross points', () => {
    for (const change of [
      { organizationId: 'ORG-TEST-B' },
      { userId: 'USR-TEST-B' },
      { id: 'RWD_00000000000000000000000002' },
      { grantedAt: '2026-01-02T00:00:00.000Z' },
      { points: purchasePoints + 1 },
    ]) {
      expect(schema.safeParse({ ...detail, grants: [{ ...grant, ...change }] }).success).toBe(
        false,
      );
    }
    expect(schema.safeParse({ ...detail, grants: [grant, grant] }).success).toBe(false);
    expect(schema.safeParse({ ...detail, grossPoints: detail.totalPoints }).success).toBe(false);
    expect(schema.safeParse({ ...detail, totalPoints: purchasePoints - 1 }).success).toBe(false);
  });
});

const detailTitle = 'جزئیات امتیازهای خرید';
const balanceLabel = 'موجودی فعلی امتیازهای من';
const grossLabel = 'جمع ناخالص امتیازهای این خرید';

async function expectPurchaseDetail(
  page: Page,
  paid: Purchase,
  baseline: PurchaseDetail,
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
  const purchaseRow = page.getByRole('listitem').filter({ has: gross });
  const outstanding = purchaseRow
    .locator('p')
    .filter({ hasText: 'تعداد قواعدی که هنوز امتیازشان ثبت نشده است' });
  if (baseline.outstandingRuleCount === undefined) await expect(outstanding).toHaveCount(0);
  else
    await expect(outstanding.locator('strong')).toHaveText(points(baseline.outstandingRuleCount));
  const grant = purchaseRow.locator('ul > li');
  await expect(grant).toHaveCount(1);
  await expect(grant.locator('time')).toHaveAttribute('datetime', paid.completedAt);
  await expect(grant.getByText(`${points(purchasePoints)} امتیاز`, { exact: true })).toBeVisible();
  const { matchesEvaluation, matchesReservationPoints } = baseline.grants[0];
  const labels = [
    matchesEvaluation === undefined
      ? 'تطبیق با ارزیابی اولیه نامشخص است'
      : matchesEvaluation
        ? 'مطابق با قواعد ارزیابی اولیه'
        : 'خارج از قواعد ارزیابی اولیه',
  ];
  if (matchesEvaluation) {
    labels.push(
      matchesReservationPoints === undefined
        ? 'تطبیق امتیاز با مقدار رزروشده نامشخص است'
        : matchesReservationPoints
          ? 'امتیاز ثبت‌شده با مقدار رزروشده برابر است'
          : 'امتیاز ثبت‌شده با مقدار رزروشده مغایرت دارد',
    );
  }
  await expect(grant.locator('p')).toHaveText(labels);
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

const returnScope = (
  buyer: LiveSession,
  supplier: LiveSession,
  { orderId, orderLineId, productId }: Purchase,
) =>
  z.object({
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

async function waitForReturnStatus(
  buyer: LiveSession,
  supplier: LiveSession,
  paid: Purchase,
  id: string,
  shipmentId: string,
  status: 'RECEIVED' | 'RESOLVED',
): Promise<void> {
  const request = returnScope(buyer, supplier, paid).extend({
    id: z.literal(id),
    status: z.string(),
    returnShipmentId: z.string().nullish(),
  });
  await expect
    .poll(
      async () => {
        const detail = await fixtureApi(buyer, `/v1/returns/${id}`, request);
        return detail.status === status && detail.returnShipmentId === shipmentId;
      },
      { timeout: 30_000, message: `Marketplace must confirm ${status} for this shipment` },
    )
    .toBe(true);
}

async function resolveFirst(
  buyer: LiveSession,
  supplier: LiveSession,
  paid: Purchase,
  posted: PurchaseDetail,
): Promise<{ id: string; replayApplication: () => Promise<void> }> {
  const { orderId, orderLineId } = paid;
  const scope = returnScope(buyer, supplier, paid);
  const application = {
    body: { reason: 'آسیب به یک واحد کالا در حمل', lines: [{ orderLineId, quantity: 1 }] },
    key: randomUUID(),
    status: 201,
  };
  const apply = () =>
    fixtureApi(
      buyer,
      `/v1/orders/${orderId}/returns`,
      scope.extend({ id: returnId, status: z.literal('REQUESTED') }),
      application,
    );
  const first = await apply();
  expect(await history(buyer, paid)).toStrictEqual(posted);
  const { id } = first;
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
  await waitForReturnStatus(buyer, supplier, paid, id, shipment.id, 'RESOLVED');
  return {
    id,
    replayApplication: async () => {
      // An idempotent retry returns the original receipt even after resolution.
      expect(await apply()).toStrictEqual(first);
      await fixtureApi(
        buyer,
        `/v1/returns/${id}`,
        request.extend({
          status: z.literal('RESOLVED'),
          returnShipmentId: z.literal(shipment.id),
        }),
      );
    },
  };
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

const coverageLabel = 'پوشش مبلغ تراکنش با اعتبار بازگشت کالا';

async function reopenCreditedOrder(
  buyerPage: Page,
  supplierPage: Page,
  paid: Pick<Purchase, 'orderId' | 'settlementId'>,
  creditedId: string,
  {
    pendingId,
    origin = '',
    gross = purchaseMinor,
    credit = refundMinor,
  }: {
    pendingId?: string;
    origin?: string;
    gross?: string;
    credit?: string;
  } = {},
): Promise<void> {
  const summaryLabel = 'خلاصهٔ اعتبار بازگشت‌های سفارش';
  const outside = (BigInt(gross) - BigInt(credit)).toString();
  for (const page of [buyerPage, supplierPage]) {
    await page.goto(`${origin}/orders/${paid.orderId}`);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
    const panel = page.getByRole('region', { name: 'بازگشت کالا', exact: true });
    const list = panel.getByRole('list', { name: 'درخواست‌های بازگشت این سفارش' });
    const rows = list.getByRole('listitem');
    const row = (id: string) => rows.filter({ has: page.locator(`a[href^="/returns/${id}?"]`) });
    await expect(list).toBeVisible();
    await expect(rows).toHaveCount(pendingId ? 2 : 1);
    const credited = row(creditedId);
    await expect(credited).toContainText('تکلیف کالا تعیین شد');
    if (pendingId) {
      const pending = row(pendingId);
      await expect(pending).toContainText('کالا دریافت شد، در انتظار بازرسی');
      await expect(pending).not.toContainText(/ریال|مبلغ اعتبار|کیف پول خریدار/);
    }

    const summary = page.getByLabel(summaryLabel, { exact: true });
    const coverage = page.getByLabel(coverageLabel, { exact: true });
    const finance = page.getByRole('region', { name: 'وضعیت تراکنش' });
    await expect(page.locator('body')).not.toContainText(/برگشت[\s‌-]*نخورده/);
    if (page === supplierPage) {
      await expect(summary).toHaveCount(0);
      await expect(coverage).toHaveCount(0);
      await expect(finance).toHaveCount(0);
      await expect(page.locator(`a[href^="/settlements/${paid.settlementId}?"]`)).toHaveCount(0);
      await expect(panel.locator('a[href^="/settlements/"]')).toHaveCount(0);
      await expect(panel).not.toContainText(/ریال|بازپرداخت|اعتبار|کیف پول خریدار|ماندهٔ سفارش/);
      continue;
    }

    await expect(coverage).toBeVisible();
    await expect(coverage.locator('dt')).toHaveText([
      'مجموع اعتبار بازگشت ثبت‌شده در کیف پول خریدار',
      'مبلغ ناخالص سفارش خارج از پوشش اعتبارهای بازگشت کالا',
    ]);
    await expect(coverage.locator('dd')).toHaveText(
      [credit, outside].map((value) => formatMoney(value, IRR)),
    );
    await expect(finance).toContainText('سایر اصلاحات تراکنش در این محاسبه لحاظ نشده‌اند.');
    await expect(finance).toContainText('هیچ انتقال بانکی واقعی انجام نشده است.');
    await expect(summary).toBeVisible();
    await expect(summary.locator('dt')).toHaveText([
      'مبلغ اولیهٔ سفارش',
      'مجموع اعتبار بازگشت در کیف پول خریدار',
      'ماندهٔ سفارش پس از کسر اعتبار بازگشت',
    ]);
    await expect(summary.locator('dd')).toHaveText(
      [gross, credit, outside].map((value) => formatMoney(value, IRR)),
    );
    await expect(panel.locator('a[href^="/settlements/"]')).toHaveCount(1);
    const creditLink = credited.getByRole('link', { name: 'مشاهدهٔ اعتبار در تسویه' });
    await expect(creditLink).toBeVisible();
    const destination = await creditLink.evaluate((link: HTMLAnchorElement) => {
      const url = new URL(link.href);
      return { path: url.pathname, returnIds: url.searchParams.getAll('returnId') };
    });
    expect(destination).toEqual({
      path: `/settlements/${paid.settlementId}`,
      returnIds: [creditedId],
    });
    await expect(credited.getByText(/مبلغ اعتبار/).locator('bdi')).toHaveText(
      formatMoney(credit, IRR),
    );
    if (pendingId) {
      await expect(panel).toContainText('درخواست‌های در انتظار تصمیم در این محاسبه نمی‌آیند.');
    }
  }
}

const walletBalances = z
  .object({
    id: seedIdSchema(ID_PREFIXES.wallet),
    organizationId: z.string(),
    currency: z.literal(IRR.code),
    ledgerBalanceMinor: amountMinorSchema,
    pendingBalanceMinor: amountMinorSchema,
    availableBalanceMinor: amountMinorSchema,
  })
  .refine(
    (wallet) =>
      BigInt(wallet.ledgerBalanceMinor) ===
      BigInt(wallet.pendingBalanceMinor) + BigInt(wallet.availableBalanceMinor),
    { when: ({ issues }) => issues.length === 0 },
  );

function walletSnapshot(session: LiveSession): Promise<z.infer<typeof walletBalances>> {
  return fixtureApi(
    session,
    '/v1/wallets/me?currency=IRR',
    walletBalances.refine((wallet) => wallet.organizationId === session.organizationId),
  );
}

async function exerciseReturn({
  page,
  browser,
  request,
}: {
  page: Page;
  browser: Browser;
  request: APIRequestContext;
}): Promise<void> {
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
    const posted = await history(buyer, paid);
    expect(posted.grants[0].id).toBe(paid.grantId);
    expect(posted.grossPoints).toBe(purchasePoints);
    const storedPoints = await persistedBalance(buyer);
    expect(storedPoints).toBe(posted.totalPoints);
    const { id, replayApplication } = await resolveFirst(buyer, supplier, paid, posted);
    expect(await history(buyer, paid)).toStrictEqual(posted);
    await noRefund(buyer, supplier, paid, id);
    const before = await walletSnapshot(buyer);
    seedPartialReversal(paid, id);
    const applied = verifySingleRefund(paid, id);
    const wallets = () => Promise.all([walletSnapshot(buyer), walletSnapshot(supplier)]);
    const credited = await wallets();
    expect(
      credited[0].id === before.id &&
        BigInt(credited[0].ledgerBalanceMinor) - BigInt(before.ledgerBalanceMinor) ===
          BigInt(refundMinor),
    ).toBe(true);
    expect(await history(buyer, paid)).toStrictEqual(posted);
    expect(await persistedBalance(buyer)).toBe(storedPoints);
    await replayApplication();
    expect(isDeepStrictEqual(await wallets(), credited)).toBe(true);
    expect(verifySingleRefund(paid, id)).toEqual(applied);
    expect(await history(buyer, paid)).toStrictEqual(posted);
    expect(await persistedBalance(buyer)).toBe(storedPoints);
    const fixture = await creditedFixture(page, buyer, supplier, paid, id);
    await lookup(page, buyer, orderId);
    await expectPurchaseDetail(page, paid, posted);
    await expectPrivateDetail(page, supplierPage, supplier, paid, id);

    const run = randomUUID().slice(0, 8);
    const reason = `آسیب به یک واحد کالا در حمل — آزمون ${run}`;
    await reopenCreditedOrder(page, supplierPage, paid, id);
    expect(await history(buyer, paid)).toStrictEqual(posted);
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
    expect(await history(buyer, paid)).toStrictEqual(posted);
    const replay = await fixtureApi(supplier, endpoint, receipt, command);
    expect(replay).toStrictEqual(first);
    expect(await history(buyer, paid)).toStrictEqual(posted);
    await noRefund(buyer, supplier, paid, returnRequestId);
    expect(await persistedBalance(buyer)).toBe(storedPoints);
    const stored = await fixtureApi(supplier, `/v1/return-shipments/${shipment.id}`, receipt);
    expect(stored).toEqual(first);
    await waitForReturnStatus(buyer, supplier, paid, returnRequestId, shipment.id, 'RECEIVED');
    await page.goto(path);
    await expect(page.getByRole('region', { name: 'جابه‌جایی و بازرسی کالا' })).toContainText(
      'دریافت‌شده، در انتظار بازرسی',
    );
    await expect(page.getByText(/برای این بازگشت به کیف پول خریدار برگشت/)).toHaveCount(0);
    expect(await creditedFixture(page, buyer, supplier, paid, id)).toEqual(fixture);
    await reopenCreditedOrder(page, supplierPage, paid, id, { pendingId: returnRequestId });
    expect(isDeepStrictEqual(await wallets(), credited)).toBe(true);
    expect(await history(buyer, paid)).toStrictEqual(posted);
    await lookup(page, buyer, orderId);
    await expectPurchaseDetail(page, paid, posted);
    await page.reload();
    await expectPurchaseDetail(page, paid, posted);
    await expectPrivateDetail(page, supplierPage, supplier, paid, id);
    expect(verifySingleRefund(paid, id)).toEqual(applied);
  } finally {
    await other.close();
  }
}

// A read-only historical snapshot. The transaction knows both corrections,
// while the return endpoint can attest only to this request's own credit.
const gross = '1000';
const corrections = { RETURN_REQUEST: '200', MANUAL: '300' } as const;
const mixedOrder = { orderId: COMPLETED_ORDER.id, settlementId: settlement.id };
const evidencePath = `${settlementPath}/returns/${RETURN_ID}`;

function mixedRead(path: string, buyer: boolean, linked: boolean): unknown {
  const resolved = { status: 'RESOLVED', resolvedAt: '2026-10-12T08:00:00.000Z' };
  const quantity = 2;
  const order = {
    ...COMPLETED_ORDER,
    supplierOrganizationId: fixtureSupplier,
    totalAmountMinor: gross,
    lines: [{ ...COMPLETED_ORDER.lines[0], unitPriceMinor: '100', lineTotalMinor: gross }],
    economicTransactionId: settlement.transactionId,
    economicSettlementId: settlement.id,
  };
  if (path === `/v1/orders/${order.id}`) return order;
  if (path === `/v1/returns?role=${buyer ? 'BUYER' : 'SUPPLIER'}&limit=100&orderId=${order.id}`) {
    const request = {
      ...AUTHORIZED,
      ...resolved,
      supplierOrganizationId: fixtureSupplier,
      reason: 'دو کیسه آسیب دیده است.',
      returnShipmentId: INSPECTED_SHIPMENT.id,
      lines: [{ ...AUTHORIZED.lines[0], quantity }],
    };
    return { items: [request], nextCursor: null };
  }
  if (!buyer) return undefined;
  if (path === `/v1/return-shipments?returnRequestId=${RETURN_ID}&limit=50`) {
    const shipment = {
      ...INSPECTED_SHIPMENT,
      ...resolved,
      organizationId: fixtureSupplier,
      inspectionNote: 'آسیب دو کیسه تأیید شد.',
      lines: [
        { ...INSPECTED_SHIPMENT.lines[0], expectedQuantity: quantity, receivedQuantity: quantity },
      ],
      dispositions: [{ orderLineId: LINE_A, disposition: 'RESTOCK', quantity }],
    };
    return { items: [shipment], nextCursor: null };
  }
  if (path === transactionPath) {
    const reversed = BigInt(corrections.RETURN_REQUEST) + BigInt(corrections.MANUAL);
    return {
      id: settlement.transactionId,
      organizationId: BUYER,
      counterpartyOrganizationId: fixtureSupplier,
      transactionType: 'MARKETPLACE_ORDER',
      businessLine: 'PARTS',
      status: reversed === BigInt(gross) ? 'REVERSED' : 'PARTIALLY_REVERSED',
      currency: IRR.code,
      grossAmountMinor: gross,
      commissionAmountMinor: '0',
      netAmountMinor: gross,
      sourceType: 'ORDER',
      sourceReference: order.id,
      occurredAt: order.createdAt,
      createdAt: order.createdAt,
      disputedAt: null,
      disputeId: null,
      disputeReason: null,
      resolvedDisputeId: null,
      disputeResolvedAt: null,
      disputeResolution: null,
      failureReason: null,
      settledAt: settlement.settledAt,
      settlement: { id: settlement.id, settledAt: settlement.settledAt },
    } satisfies Transaction;
  }
  if (path === settlementPath) {
    // The buyer must reconcile the original posting before reading any return.
    return {
      ...settlement,
      payerOrganizationId: BUYER,
      payeeOrganizationId: fixtureSupplier,
      grossAmountMinor: gross,
      netAmountMinor: gross,
    };
  }
  if (path === evidencePath) {
    return {
      ...mixedOrder,
      orderId: linked ? order.id : recentOrder,
      transactionId: settlement.transactionId,
      payerOrganizationId: BUYER,
      payeeOrganizationId: fixtureSupplier,
      currency: IRR.code,
      grossAmountMinor: gross,
      returnRequestId: RETURN_ID,
      simulated: true,
      outcome: { status: 'APPLIED', grossMinor: corrections.RETURN_REQUEST },
    };
  }
  return undefined;
}

function startPortal(url: string, secret: string, statements = false): ChildProcess {
  return fork(resolve(__dirname, 'fixtures/settlement-portal.mjs'), [], {
    cwd: resolve(__dirname, '..'),
    execArgv: [],
    stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'ipc'],
    env: {
      PATH: process.env.PATH,
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      WEB_COOKIE_SECURE: 'false',
      WEB_REDIS_URL: 'redis://127.0.0.1:1',
      WEB_SESSION_SECRET: secret,
      OIDC_CLIENT_ID: 'rasta-web',
      OIDC_ISSUER_URL: url,
      API_GATEWAY_URL: url,
      ...(statements && { WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE: 'true' }),
      RASTA_PROVINCE_PROFILE: JSON.stringify({
        provinceId: 'settlement-fixture',
        modules: [
          'procurement',
          'rfq',
          'inventory',
          'parts',
          'return-shipments',
          ...(statements ? ['rewards'] : []),
        ],
      }),
    },
  });
}

async function portalOrigin(portal: ChildProcess): Promise<string> {
  const output = portal.stdio[3];
  if (!(output instanceof Readable)) throw new Error('Missing fixture channel');
  const channel = createInterface({ input: output });
  const [origin] = await Promise.race([
    once(channel, 'line'),
    once(portal, 'exit').then(() => {
      throw new Error('Fixture stopped during startup');
    }),
  ]);
  channel.close();
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
    throw new Error('Invalid portal origin');
  return origin;
}

test('mixed reversals keep verified return coverage private on reopen and evidence replay', async ({
  page,
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Chromium fixture journey');
  const secret = randomBytes(32).toString('hex');
  const other = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
  let linked = true;
  let evidenceReads = 0;
  let settlementReads = 0;
  let supplierFinanceReads = 0;
  let rejected = 0;
  const api = listenOnLoopback((req, res) => {
    const org = req.headers['x-organization-id'];
    const path = req.url ?? '';
    let data: unknown;
    if (req.method !== 'GET' || !isFixtureSession(org, req.headers.authorization)) {
      rejected++;
    } else {
      if (org === fixtureSupplier && /^\/v1\/(transactions|settlements|rewards)\b/.test(path))
        supplierFinanceReads++;
      if (org === BUYER && path === settlementPath) settlementReads++;
      if (org === BUYER && path === evidencePath) evidenceReads++;
      data = mixedRead(path, org === BUYER, linked);
    }
    res
      .writeHead(data ? 200 : 404, { 'content-type': 'application/json' })
      .end(JSON.stringify(data ?? { code: 'NOT_FOUND' }));
  });
  let portal: ChildProcess | undefined;
  try {
    await once(api, 'listening');
    const address = api.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const url = `http://127.0.0.1:${address.port}`;
    portal = startPortal(url, secret);
    const origin = await portalOrigin(portal);
    await signIn(page.context(), origin, secret, BUYER);
    await signIn(other, origin, secret, fixtureSupplier);
    const supplier = await other.newPage();
    const reopen = async (): Promise<void> => {
      const previous = evidenceReads;
      const priorSettlements = settlementReads;
      await reopenCreditedOrder(page, supplier, mixedOrder, RETURN_ID, {
        origin,
        gross,
        credit: corrections.RETURN_REQUEST,
      });
      expect(settlementReads).toBeGreaterThan(priorSettlements);
      expect(evidenceReads).toBeGreaterThan(previous);
      await expect(page.locator('body')).not.toContainText(/۳۰۰ ریال|۵۰۰ ریال/);
      await expect(supplier.locator('body')).not.toContainText(
        /۲۰۰ ریال|۳۰۰ ریال|۵۰۰ ریال|۸۰۰ ریال/,
      );
    };
    await reopen();
    // A cross-order response must invalidate the previous credit before replay.
    const beforeMismatch = evidenceReads;
    linked = false;
    await page.reload();
    await expect(page.getByText(/اطلاعات کافی برای تطبیق وضعیت تراکنش/)).toBeVisible();
    expect(evidenceReads).toBeGreaterThan(beforeMismatch);
    await expect(page.getByLabel(coverageLabel)).toHaveCount(0);
    await expect(page.getByLabel('خلاصهٔ اعتبار بازگشت‌های سفارش')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'مشاهدهٔ اعتبار در تسویه' })).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText(/۲۰۰ ریال|۸۰۰ ریال/);
    linked = true;
    await reopen();
    expect(supplierFinanceReads).toBe(0);
    expect(rejected).toBe(0);
  } finally {
    if (portal?.connected) portal.disconnect();
    api.close();
    api.closeAllConnections();
    await other.close();
  }
});

const memberSchema = z.object({
  organizationId: z.string().min(1),
  accessToken: z.string().min(1),
});
const statementFrame = z.object({
  phase: z.string(),
  url: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/),
  members: z.tuple([memberSchema, memberSchema]),
  userId: z.string().min(1),
  orderId: prefixedIdSchema(ID_PREFIXES.order),
});

test('authenticated purchase statement isolates partial and full reversal replay', async ({
  page,
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Single isolated app fixture');
  test.setTimeout(110_000);
  const secret = randomBytes(32).toString('hex');
  const other = await browser.newContext({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });
  const stranger = await other.newPage();
  // Reuse the economic app's test-only adapters and verifier. Neither the
  // portal nor the browser gets an endpoint for applying reversal events.
  const app = spawn(
    process.execPath,
    [
      'node_modules/jest/bin/jest.js',
      '--runInBand',
      '--runTestsByPath',
      'test/province-purchase-flow.int-spec.ts',
      '--testNamePattern',
      'isolates purchase statements across partial and full reversal replay',
    ],
    {
      cwd: resolve(__dirname, '../../../services/economic-service'),
      env: { PATH: process.env.PATH, NODE_ENV: 'test', RASTA_STATEMENT_PORTAL_TEST: 'true' },
      stdio: ['pipe', 'ignore', 'inherit', 'pipe'],
    },
  );
  const exit = once(app, 'exit');
  let portal: ChildProcess | undefined;
  try {
    const stream = app.stdio[3];
    if (!(stream instanceof Readable) || !app.stdin) throw new Error('Missing app fixture channel');
    const frames = createInterface({ input: stream })[Symbol.asyncIterator]();
    let origin = '';
    for (const phase of ['posted', 'partial', 'partial-replay', 'full', 'full-replay']) {
      const frame = await frames.next();
      if (frame.done) throw new Error('App fixture stopped before ' + phase);
      const parsed = statementFrame.safeParse(JSON.parse(frame.value));
      if (!parsed.success || parsed.data.phase !== phase)
        throw new Error('Unexpected app fixture frame');
      const { url, members, userId, orderId } = parsed.data;
      if (!portal) {
        expect(members[0].organizationId).not.toBe(members[1].organizationId);
        portal = startPortal(url, secret, true);
        origin = await portalOrigin(portal);
        await signInMember(page.context(), origin, secret, { ...members[0], subject: userId });
        await signInMember(other, origin, secret, { ...members[1], subject: userId });
      }
      for (const [target, member] of [
        [page, members[0]],
        [stranger, members[1]],
      ] as const) {
        const tag = contextTagFor(secret, member.organizationId);
        await target.goto(origin + withContext(tag, '/rewards?history=purchases'));
        await expect(target.locator('html')).toHaveAttribute('dir', 'rtl');
        await target.locator('#orderId').fill(orderId);
        await target.getByRole('button', { name: 'صورت‌حساب امتیاز آزمایشی', exact: true }).click();
        const statement = target
          .getByRole('status')
          .filter({ hasText: 'صورت‌حساب امتیاز آزمایشی این سفارش' });
        if (target === page) {
          await expect(statement.locator('dd')).toHaveText(
            phase.startsWith('full') ? ['۵', MINUS_SIGN + '۵', '۰'] : ['۵', '۰', '۵'],
          );
        } else {
          await expect(
            target.getByText('برای این شناسه در خریدهای شما صورت‌حساب آزمایشی پیدا نشد.'),
          ).toBeVisible();
          await expect(statement).toHaveCount(0);
        }
      }
      app.stdin.write(phase + '\n');
    }
    app.stdin.end();
    expect((await exit)[0]).toBe(0);
  } finally {
    if (portal?.connected) portal.disconnect();
    if (app.exitCode === null) app.kill();
    await other.close();
  }
});
