import { fork, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { z } from 'zod';

import type { ShipmentSummary, ShipmentTracking } from '../src/server/inventory';
import { BUYER, COMPLETED_ORDER, ORDER_ID, STRANGER, SUPPLIER } from '../src/test/return-fixtures';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type BrowserContext, type Locator, type Page } from './expect';
import { signInMember } from './fixtures/settlement-session';

const orderPath = '/orders/' + ORDER_ID;
const shipmentPath = '/inventory/shipments/';
const members = {
  [SUPPLIER]: { subject: 'USR_SELLER', roles: ['SUPPLIER', 'OPERATOR'] },
  [BUYER]: { subject: 'USR_BUYER', roles: ['ORGANIZATION_ADMIN'] },
  [STRANGER]: { subject: 'USR_OTHER', roles: ['ORGANIZATION_ADMIN'] },
};

function member(organizationId: keyof typeof members): Parameters<typeof signInMember>[3] {
  const { subject, roles } = members[organizationId];
  return {
    organizationId,
    subject,
    accessToken: actingAccessToken(organizationId, roles, { sub: subject }),
  };
}

const warehouse = {
  id: 'WHS_01J0000000000000000000000A',
  organizationId: SUPPLIER,
  createdAt: COMPLETED_ORDER.createdAt,
  name: 'انبار قطعات نمونه',
};
const carrier = 'باربری نمونه قطعات';
const waybill = 'WB-PRIVATE-47829';
const parts = COMPLETED_ORDER.lines.map((line, i) => ({
  ...line,
  productId: 'PRD_01J0000000000000000000000' + (i ? 'B' : 'A'),
  productName: i ? 'فیلتر روغن' : 'فیلتر هوا',
}));
// The warehouse already reserved one line for this order. A shipment (Q-115)
// must not place the order again or write another stock movement.
const [reservedPart] = parts;
if (!reservedPart) throw new Error('Missing order line');
const stock = {
  id: 'STK_01J0000000000000000000000A',
  warehouseId: warehouse.id,
  organizationId: SUPPLIER,
  productId: reservedPart.productId,
  onHandQuantity: 3 * reservedPart.quantity,
  reservedQuantity: reservedPart.quantity,
  availableQuantity: 2 * reservedPart.quantity,
  updatedAt: COMPLETED_ORDER.createdAt,
};
const reservation = {
  id: 'MOV_01J0000000000000000000000A',
  warehouseId: warehouse.id,
  stockItemId: stock.id,
  type: 'RESERVE',
  onHandDelta: 0,
  reservedDelta: stock.reservedQuantity,
  onHandAfter: stock.onHandQuantity,
  reservedAfter: stock.reservedQuantity,
  itemVersion: 2,
  reservationId: 'RSV_01J0000000000000000000000A',
  sourceReference: ORDER_ID,
  createdAt: stock.updatedAt,
  createdBy: members[SUPPLIER].subject,
};
const transitions = [
  {
    from: 'FUNDS_HELD',
    to: 'CONFIRMED',
    org: SUPPLIER,
    action: 'CONFIRM',
    path: 'confirm',
    body: z.strictObject({}),
    terms: [],
  },
  {
    from: 'CONFIRMED',
    to: 'AWAITING_RECEIPT_CONFIRMATION',
    org: SUPPLIER,
    action: 'FULFILL',
    path: 'fulfill',
    body: z.strictObject({ trackingReference: z.literal(waybill) }),
    terms: [waybill, null],
  },
  {
    from: 'AWAITING_RECEIPT_CONFIRMATION',
    to: 'RECEIPT_CONFIRMED',
    org: BUYER,
    action: 'CONFIRM_RECEIPT',
    path: 'confirm-receipt',
    body: z.strictObject({}),
    terms: [null],
  },
] as const;
type OrderStage = (typeof transitions)[number]['from' | 'to'];
const createShipment = z.strictObject({
  originWarehouseId: z.literal(warehouse.id),
  consigneeOrganizationId: z.literal(BUYER),
  orderReference: z.literal(ORDER_ID),
  legs: z.tuple([
    z.strictObject({ carrierName: z.literal(carrier), carrierReference: z.literal(waybill) }),
  ]),
});
const dispatchShipment = z.strictObject({ expectedVersion: z.literal(1) });

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

// Private REST fixtures only. Start at the supplier's queue and stop at
// RECEIPT_CONFIRMED. There is no payment or settlement endpoint.
function purchasingGateway() {
  const shipments = new Map<string, ShipmentSummary>();
  const dispatches = new Map<string, { key: string; shipment: ShipmentSummary }>();
  const writes: string[] = [];
  const replays: string[] = [];
  const reservationReads = new Set<OrderStage>();
  const trackingReads: string[] = [];
  const strangerReads: string[] = [];
  const faults = { misrouteDetail: false, disclosureUnavailable: false };
  const failures: string[] = [];
  let stage: OrderStage = 'FUNDS_HELD';
  const order = (org: string) => {
    const next = transitions.find((step) => step.from === stage && step.org === org);
    const fulfilled = stage === 'AWAITING_RECEIPT_CONFIRMATION' || stage === 'RECEIPT_CONFIRMED';
    return {
      ...COMPLETED_ORDER,
      lines: parts,
      status: stage,
      confirmedAt: stage === 'FUNDS_HELD' ? null : COMPLETED_ORDER.confirmedAt,
      fulfilledAt: fulfilled ? COMPLETED_ORDER.fulfilledAt : null,
      ...(fulfilled ? { trackingReference: waybill } : {}),
      receiptConfirmedAt: stage === 'RECEIPT_CONFIRMED' ? COMPLETED_ORDER.receiptConfirmedAt : null,
      completedAt: null,
      availableActions: next ? [next.action] : [],
    };
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
    const org = req.headers['x-organization-id'];
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const supplier = org === SUPPLIER;
    const missing = (): void => reply(res, 404, { code: 'NOT_FOUND' });
    if (req.method !== 'GET') writes.push(pathname);
    if (
      (org !== SUPPLIER && org !== BUYER && org !== STRANGER) ||
      bearer !== member(org).accessToken
    ) {
      return reply(res, 401, { code: 'UNAUTHORIZED' });
    }

    if (req.method !== 'GET') {
      const key = req.headers['idempotency-key'];
      if (req.method !== 'POST' || org === STRANGER || typeof key !== 'string' || !key.trim())
        return missing();
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body: unknown = JSON.parse(raw);
      const step = transitions.find(
        (candidate) =>
          pathname === '/v1' + orderPath + '/' + candidate.path &&
          candidate.org === org &&
          candidate.from === stage,
      );
      if (step) {
        if (!step.body.safeParse(body).success)
          return reply(res, 400, { code: 'VALIDATION_FAILED' });
        stage = step.to;
        const commandProof = createHmac('sha256', key)
          .update(
            JSON.stringify([
              'POST /v1/orders/:id/' + step.path,
              org,
              'USER',
              members[org].subject,
              null,
              ORDER_ID,
              BUYER,
              SUPPLIER,
              stage,
              ...step.terms,
            ]),
          )
          .digest('hex');
        return reply(res, 200, { ...order(org), commandProof });
      }
      if (!supplier || stage !== 'CONFIRMED') return missing();
      const target = [...shipments.values()].find(
        (row) => pathname === '/v1/shipments/' + row.id + '/dispatch',
      );
      if (target) {
        if (!dispatchShipment.safeParse(body).success || shipments.has(key))
          return reply(res, 400, { code: 'VALIDATION_FAILED' });
        const replay = dispatches.get(target.id);
        if (replay) {
          if (replay.key !== key) return reply(res, 409, { code: 'OPTIMISTIC_LOCK_FAILED' });
          replays.push(pathname);
          return reply(res, 200, replay.shipment);
        }
        const shipment = {
          ...target,
          status: 'DISPATCHED',
          version: target.version + 1,
          dispatchedAt: '2026-10-01T11:00:00.000Z',
        };
        dispatches.set(target.id, { key, shipment });
        // Only a retry with the same key, target and version can recover this dispatch.
        res.destroy();
        return;
      }
      if (pathname !== '/v1/shipments') return missing();
      const receipt = createShipment.extend({ replayOnly: z.literal(true) }).safeParse(body);
      if (receipt.success) {
        const previous = shipments.get(key);
        const deadline = Number(req.headers['idempotency-replay-deadline']);
        if (!previous || !Number.isSafeInteger(deadline) || deadline <= Date.now())
          return missing();
        replays.push(pathname);
        return reply(res, 201, previous);
      }
      const parsed = createShipment.safeParse(body);
      if (!parsed.success) return reply(res, 400, { code: 'VALIDATION_FAILED' });
      const previous = shipments.get(key);
      // Once the list shows the committed shipment, another create is a bug
      // even under the same key. Only a read-only reconciliation can pass.
      if (previous) {
        failures.push('Replayed a create against a changed shipment list');
        return missing();
      }
      const shipment: ShipmentSummary = {
        ...parsed.data,
        id: 'SHP_01J0000000000000000000000' + (shipments.size + 1),
        organizationId: org,
        legs: [{ sequence: 1, ...parsed.data.legs[0] }],
        status: 'CREATED',
        version: 1,
        createdAt: '2026-10-01T10:00:00.000Z',
        dispatchedAt: null,
        deliveredAt: null,
      };
      shipments.set(key, shipment);
      // The service recorded the first request but the caller lost the response.
      if (shipments.size === 1) {
        res.destroy();
        return;
      }
      return reply(res, 201, shipment);
    }

    if (org !== STRANGER) {
      if (pathname === '/v1' + orderPath) return reply(res, 200, order(org));
      if (pathname === '/v1/wallets/provider/disclosure')
        return faults.disclosureUnavailable
          ? reply(res, 503, { code: 'UPSTREAM_UNAVAILABLE' })
          : reply(res, 200, { simulated: true });
      if (pathname === '/v1/returns') return reply(res, 200, { items: [], nextCursor: null });
    }
    if (supplier) {
      if (pathname === '/v1/warehouses') return reply(res, 200, { items: [warehouse] });
      if (pathname === '/v1/warehouses/' + warehouse.id) return reply(res, 200, warehouse);
      if (searchParams.get('warehouseId') === warehouse.id) {
        if (pathname === '/v1/stock/movements') {
          reservationReads.add(stage);
          return reply(res, 200, { items: [reservation], hasMore: false, nextCursor: null });
        }
        if (pathname === '/v1/stock') {
          const product = searchParams.get('productId');
          const items = !product || product === stock.productId ? [stock] : [];
          return reply(res, 200, { items, hasMore: false, nextCursor: null });
        }
      }
    }
    const rows = [...shipments.values()].map((row) => dispatches.get(row.id)?.shipment ?? row);
    if (pathname === '/v1/shipments') {
      const side = searchParams.get('side');
      const items = rows.filter(
        (row) =>
          (side === 'origin' && row.organizationId === org) ||
          (side === 'consignee' && row.consigneeOrganizationId === org),
      );
      return reply(res, 200, { items, hasMore: false, nextCursor: null });
    }
    const shipment = rows.find(
      (row) =>
        pathname === '/v1/shipments/' + row.id ||
        pathname === '/v1/shipments/' + row.id + '/tracking',
    );
    if (!shipment) return missing();
    if (org !== shipment.organizationId && org !== shipment.consigneeOrganizationId) {
      strangerReads.push(pathname);
      if (faults.misrouteDetail && !pathname.endsWith('/tracking'))
        return reply(res, 200, shipment);
      return missing();
    }
    if (!pathname.endsWith('/tracking')) return reply(res, 200, shipment);
    trackingReads.push(org);
    const { id, status, createdAt, originWarehouseId, consigneeOrganizationId } = shipment;
    const tracking: ShipmentTracking = {
      shipmentId: id,
      status,
      events: [
        { id: 'event-created', type: 'CREATED', occurredAt: createdAt, recordedAt: createdAt },
      ],
    };
    if (shipment.dispatchedAt) {
      tracking.events.push({
        id: 'event-dispatched',
        type: 'DISPATCHED',
        occurredAt: shipment.dispatchedAt,
        recordedAt: shipment.dispatchedAt,
      });
    }
    return reply(res, 200, { ...tracking, originWarehouseId, consigneeOrganizationId });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      failures.push('Unexpected fixture request failure');
      res.destroy();
    });
  });
  return {
    server,
    shipments,
    dispatches,
    writes,
    replays,
    reservationReads,
    trackingReads,
    strangerReads,
    faults,
    failures,
  };
}

async function startPortal(api: string, secret: string, children: ChildProcess[]): Promise<string> {
  const child = fork(resolve(__dirname, 'fixtures/settlement-portal.mjs'), [], {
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
      OIDC_ISSUER_URL: api,
      API_GATEWAY_URL: api,
      WEB_INVENTORY_ROLES: 'OPERATOR',
      RASTA_PROVINCE_PROFILE: JSON.stringify({
        provinceId: 'test',
        modules: ['parts', 'procurement', 'rfq', 'inventory'],
      }),
    },
  });
  children.push(child);
  const output = child.stdio[3];
  if (!(output instanceof Readable)) throw new Error('Missing fixture channel');
  const channel = createInterface({ input: output });
  const [origin] = await Promise.race([
    once(channel, 'line'),
    once(child, 'exit').then(() => {
      throw new Error('Portal stopped during startup');
    }),
  ]);
  channel.close();
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
    throw new Error('Invalid portal origin');
  return origin;
}

// A click can finish while the order form still shows «در حال ارسال…».
// Wait for the actual server action, including when disclosure blocks the write.
async function submitOrderAction(button: Locator): Promise<void> {
  const [response] = await Promise.all([
    button
      .page()
      .waitForResponse(
        (candidate) =>
          candidate.request().method() === 'POST' &&
          new URL(candidate.url()).pathname === orderPath,
        { timeout: 45_000 },
      ),
    button.click(),
  ]);
  expect(response.status()).toBeGreaterThanOrEqual(200);
  expect(response.status()).toBeLessThan(400);
}

async function checkOrderFlash(message: Locator): Promise<void> {
  await message
    .page()
    .waitForURL((url) => url.pathname === orderPath && url.searchParams.has('flash'), {
      timeout: 30_000,
      waitUntil: 'commit',
    });
  await expect(message).toBeVisible({ timeout: 15_000 });
}

async function checkReservation(page: Page): Promise<void> {
  const movement = page
    .getByRole('table', { name: 'حرکت‌های موجودی انبار' })
    .getByRole('row')
    .filter({ hasText: ORDER_ID });
  await expect(movement).toHaveCount(1);
  await expect(movement.getByRole('cell', { name: 'رزرو', exact: true })).toBeVisible();
  await expect(movement).toContainText(stock.id);
  const balance = page
    .getByRole('table', { name: 'موجودی کالاها در انبار' })
    .getByRole('row')
    .filter({ hasText: stock.productId });
  await expect(balance).toHaveCount(1);
  await expect(balance.getByRole('cell').nth(2)).toHaveText(
    stock.reservedQuantity.toLocaleString('fa-IR'),
  );
}

async function checkTracking(page: Page, id: string, dispatched = false): Promise<void> {
  await expect(page).toHaveURL(new RegExp(shipmentPath + id + '(?:\\?|$)'));
  const history = page.getByRole('region', { name: 'پیگیری محموله' });
  await expect(history.getByRole('listitem')).toHaveCount(dispatched ? 2 : 1);
  await expect(history).toContainText('ایجادشده');
  if (dispatched) {
    await expect(
      history.getByRole('listitem').filter({ hasText: 'ارسال‌شده، در راه' }),
    ).toHaveCount(1);
  }
  await expect(page.getByRole('table', { name: 'مرحله‌های حمل محموله' })).toContainText(waybill);
  await expect(page.getByRole('link', { name: 'مشاهدهٔ سفارش' })).toHaveAttribute(
    'href',
    new RegExp('^' + orderPath + '\\?'),
  );
}

test('از پذیرش تا تأیید دریافت سفارش، با یک رزرو و یک محموله پس از تکرار ایجاد و ارسال', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const secret = randomBytes(32).toString('hex');
  const {
    server,
    shipments,
    dispatches,
    writes,
    replays,
    reservationReads,
    trackingReads,
    strangerReads,
    faults,
    failures,
  } = purchasingGateway();
  const children: ChildProcess[] = [];
  const contexts: BrowserContext[] = [];
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const origin = await startPortal('http://127.0.0.1:' + address.port, secret, children);
    async function visit(org: typeof SUPPLIER | typeof BUYER | typeof STRANGER): Promise<Page> {
      const context = await browser.newContext({ baseURL: origin, locale: 'fa-IR' });
      contexts.push(context);
      await signInMember(context, origin, secret, member(org));
      return context.newPage();
    }

    const seller = await visit(SUPPLIER);
    // Keep the portal's session-bound selection for a fresh read of the same ledger after receipt.
    await seller.goto('/inventory');
    // Restoring pending commands on hydration inserts this form above the warehouse links.
    await expect(seller.getByRole('form', { name: 'ایجاد انبار' })).toBeVisible();
    await seller.getByRole('link', { name: warehouse.name, exact: true }).click();
    await seller.waitForURL(
      (url) =>
        url.pathname === '/inventory' &&
        url.searchParams.get('warehouse') === warehouse.id &&
        url.searchParams.has('ctx'),
      { timeout: 15_000, waitUntil: 'commit' },
    );
    const warehouseUrl = seller.url();
    await checkReservation(seller);
    expect(reservationReads.has('FUNDS_HELD')).toBe(true);
    await seller.goto(orderPath);
    await expect(seller.locator('html')).toHaveAttribute('dir', 'rtl');
    const prepare = { name: /انتخاب انبار برای ایجاد محموله/ };
    await expect(seller.getByRole('link', prepare)).toHaveCount(0);
    // The server-rendered button may be visible before the action handler is attached.
    const accept = seller.getByRole('button', { name: 'پذیرش سفارش' });
    await expect(seller.locator('form').filter({ has: accept })).toHaveAttribute(
      'data-ready',
      'true',
      { timeout: 15_000 },
    );
    await submitOrderAction(accept);
    expect(writes).toEqual(['/v1' + orderPath + '/confirm']);
    await checkOrderFlash(seller.getByText('سفارش پذیرفته شد.', { exact: true }));
    await seller.getByRole('link', prepare).click();
    await seller.getByRole('link', { name: new RegExp(warehouse.name) }).click();
    const form = seller.getByRole('form', { name: 'ایجاد محموله' });
    for (const [label, value] of [
      ['سازمان گیرنده', BUYER],
      ['مرجع سفارش', ORDER_ID],
    ]) {
      await expect(form.getByLabel(label)).toHaveValue(value);
      await expect(form.getByLabel(label)).toHaveJSProperty('readOnly', true);
    }
    await form.getByLabel('حمل‌کننده مرحله ۱').fill(carrier);
    await form.getByLabel('شماره پیگیری مرحله ۱').fill(waybill);
    await form.getByRole('button', { name: 'ایجاد محموله' }).click();
    const retry = seller.getByRole('button', { name: 'ارسال دوباره همین درخواست' });
    await expect(retry).toBeVisible();
    await expect(seller.getByText('محموله ایجاد شد.')).toHaveCount(0);
    expect(writes).toEqual(['/v1' + orderPath + '/confirm', '/v1/shipments']);
    expect(shipments.size).toBe(1);
    const [first] = shipments.values();
    await retry.click();
    await expect(seller.getByText('محموله ایجاد شد.')).toBeVisible();
    await checkTracking(seller, first.id);
    trackingReads.length = 0;
    await seller.reload();
    await checkTracking(seller, first.id);
    expect(trackingReads).toContain(SUPPLIER);

    const linked = { name: /رهگیری محموله/ };
    await seller.getByRole('link', { name: 'مشاهدهٔ سفارش' }).click();
    await expect(seller).toHaveURL(new RegExp(orderPath + '\\?role=SUPPLIER&'));
    await expect(seller.getByRole('link', linked)).toHaveCount(1);
    await expect(seller.getByRole('link', linked)).toContainText(first.id);

    const fulfill = { name: 'ثبت تحویل', exact: true };
    const receipt = { name: 'تأیید دریافت', exact: true };
    const buyer = await visit(BUYER);
    await buyer.goto(orderPath);
    await expect(buyer.getByRole('link', linked)).toHaveCount(1);
    await expect(buyer.getByRole('link', linked)).toContainText(first.id);
    await expect(buyer.getByRole('link', prepare)).toHaveCount(0);
    await expect(buyer.getByRole('form', fulfill)).toHaveCount(0);
    await expect(buyer.getByRole('form', receipt)).toHaveCount(0);
    await buyer.getByRole('link', linked).click();
    await checkTracking(buyer, first.id);
    expect(trackingReads).toContain(BUYER);
    await expect(buyer.locator('main form')).toHaveCount(0);

    await seller.getByRole('link', linked).click();
    await checkTracking(seller, first.id);
    const dispatch = { name: 'ثبت ارسال محموله', exact: true };
    const dispatchForm = seller.getByRole('form', dispatch);
    await dispatchForm.getByRole('button', dispatch).click();
    await expect(retry).toBeVisible();
    await expect(seller.getByText('ارسال محموله ثبت شد.')).toHaveCount(0);
    expect(dispatches.size).toBe(1);
    await retry.click();
    await expect(seller.getByText('ارسال محموله ثبت شد.')).toBeVisible();
    await expect(dispatchForm).toHaveCount(0);
    await checkTracking(seller, first.id, true);
    await buyer.reload();
    await checkTracking(buyer, first.id, true);
    await expect(buyer.locator('main form')).toHaveCount(0);

    // Shipping does not itself open receipt. The seller must record fulfillment
    // for this order, with the same reference the buyer saw on the shipment.
    await seller.getByRole('link', { name: 'مشاهدهٔ سفارش' }).click();
    const delivery = seller.getByRole('form', fulfill);
    await expect(delivery).toHaveAttribute('data-ready', 'true', { timeout: 15_000 });
    await delivery.getByRole('textbox', { name: /کد رهگیری ارسال/ }).fill(waybill);
    await submitOrderAction(delivery.getByRole('button', fulfill));
    await checkOrderFlash(seller.getByText('تحویل ثبت شد.', { exact: true }));
    await expect(seller.getByRole('form', receipt)).toHaveCount(0);

    const dispatchPath = '/v1/shipments/' + first.id + '/dispatch';
    expect(replays).toEqual(['/v1/shipments', dispatchPath]);
    const beforeReceipt = [
      '/v1' + orderPath + '/confirm',
      '/v1/shipments',
      '/v1/shipments',
      dispatchPath,
      dispatchPath,
      '/v1' + orderPath + '/fulfill',
    ];
    await buyer.goto(orderPath);
    const receive = buyer.getByRole('form', receipt);
    const received = buyer.getByText('دریافت تأیید شد.', { exact: true });
    async function acknowledgeReceipt(): Promise<void> {
      await expect(receive).toHaveAttribute('data-ready', 'true', { timeout: 15_000 });
      await expect(buyer.getByRole('form', fulfill)).toHaveCount(0);
      await expect(buyer.getByText(waybill, { exact: true })).toBeVisible();
      await expect(buyer.getByText('حالت نمایشی', { exact: true })).toBeVisible();
      await expect(receive).toContainText('اجازهٔ تسویه با فروشنده');
      await receive.getByRole('checkbox', { name: 'می‌دانم این اقدام بازگشت‌پذیر نیست.' }).check();
    }

    // A disclosure read when rendering the form cannot authorize a later write.
    await acknowledgeReceipt();
    faults.disclosureUnavailable = true;
    await submitOrderAction(receive.getByRole('button', receipt));
    await expect(
      buyer.getByText('حالت نمایشی تأیید نشد. این فرم فرستاده نشد و چیزی تغییر نکرد.'),
    ).toBeVisible();
    await expect(received).toHaveCount(0);
    expect(new URL(buyer.url()).searchParams.has('flash')).toBe(false);
    expect(writes).toEqual(beforeReceipt);
    faults.disclosureUnavailable = false;
    await buyer.reload();
    await acknowledgeReceipt();
    await submitOrderAction(receive.getByRole('button', receipt));
    await checkOrderFlash(received);
    await buyer.goto(orderPath);
    await expect(buyer.getByText(/تأیید دریافت به‌معنای تسویه نیست/)).toBeVisible();
    await expect(receive).toHaveCount(0);
    await expect(buyer.getByRole('link', linked)).toHaveCount(1);
    await expect(buyer.getByRole('link', linked)).toContainText(first.id);
    await seller.goto(warehouseUrl);
    await checkReservation(seller);
    expect(reservationReads.has('RECEIPT_CONFIRMED')).toBe(true);

    const outsider = await visit(STRANGER);
    // Check both the gateway's normal 404 and the portal's independent party check.
    for (const misroute of [false, true]) {
      faults.misrouteDetail = misroute;
      strangerReads.length = 0;
      const response = await outsider.goto(shipmentPath + first.id);
      const message = misroute
        ? 'این محموله خوانده نشد. کمی بعد دوباره تلاش کنید.'
        : 'این محموله پیدا نشد';
      await expect(outsider.getByText(message)).toBeVisible();
      expect(strangerReads).toEqual(['/v1/shipments/' + first.id]);
      if (!response) throw new Error('Missing shipment document');
      const html = await response.text();
      for (const marker of [
        carrier,
        waybill,
        ORDER_ID,
        warehouse.id,
        stock.id,
        reservation.reservationId,
        SUPPLIER,
        BUYER,
      ]) {
        expect(html).not.toContain(marker);
      }
    }
    expect(failures).toEqual([]);
    expect(writes).toEqual([...beforeReceipt, '/v1' + orderPath + '/confirm-receipt']);
    expect(shipments.size).toBe(1);
    expect(dispatches.size).toBe(1);
    expect(dispatches.get(first.id)?.shipment).toMatchObject({
      id: first.id,
      orderReference: ORDER_ID,
      status: 'DISPATCHED',
      version: 2,
    });
  } finally {
    try {
      await Promise.all(contexts.map((context) => context.close()));
    } finally {
      for (const child of children) if (child.connected) child.disconnect();
      server.close();
      server.closeAllConnections();
    }
  }
});
