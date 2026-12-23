import { fork, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { z } from 'zod';

import type { ShipmentSummary, ShipmentTracking } from '../src/server/inventory';
import { SESSION_COOKIE, newCsrfToken, sealSession } from '../src/server/session';
import { BUYER, COMPLETED_ORDER, ORDER_ID, STRANGER, SUPPLIER } from '../src/test/return-fixtures';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type BrowserContext, type Page } from './expect';
import { isFixtureSession, signIn } from './fixtures/settlement-session';

const orderPath = '/orders/' + ORDER_ID;
const shipmentPath = '/inventory/shipments/';
const actor = 'USR_SELLER';
const supplierToken = actingAccessToken(SUPPLIER, ['SUPPLIER', 'OPERATOR'], { sub: actor });
const warehouse = {
  id: 'WHS_01J0000000000000000000000A',
  organizationId: SUPPLIER,
  createdAt: COMPLETED_ORDER.createdAt,
  name: 'انبار قطعات نمونه',
};
const carrier = 'باربری نمونه قطعات';
const waybill = 'WB-PRIVATE-47829';
const createShipment = z.strictObject({
  originWarehouseId: z.literal(warehouse.id),
  consigneeOrganizationId: z.literal(BUYER),
  orderReference: z.literal(ORDER_ID),
  legs: z.tuple([
    z.strictObject({ carrierName: z.literal(carrier), carrierReference: z.literal(waybill) }),
  ]),
});

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

// Private REST fixtures only. Start at the supplier's queue, with no payment,
// fulfillment, receipt or settlement endpoint. A new shipment key creates a new row.
function purchasingGateway() {
  const shipments = new Map<string, ShipmentSummary>();
  const writes: string[] = [];
  const trackingReads: string[] = [];
  const strangerReads: string[] = [];
  const faults = { misrouteDetail: false };
  const failures: string[] = [];
  let confirmed = false;
  const order = () => ({
    ...COMPLETED_ORDER,
    lines: COMPLETED_ORDER.lines.map((line, i) => ({
      ...line,
      productId: 'PRD_01J0000000000000000000000' + (i ? 'B' : 'A'),
      productName: i ? 'فیلتر روغن' : 'فیلتر هوا',
    })),
    status: confirmed ? 'CONFIRMED' : 'FUNDS_HELD',
    confirmedAt: confirmed ? COMPLETED_ORDER.confirmedAt : null,
    fulfilledAt: null,
    receiptConfirmedAt: null,
    completedAt: null,
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
    const org = req.headers['x-organization-id'];
    const bearer = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];
    const supplier = org === SUPPLIER && bearer === supplierToken;
    const missing = (): void => reply(res, 404, { code: 'NOT_FOUND' });
    if (req.method !== 'GET') writes.push(pathname);
    if (
      typeof org !== 'string' ||
      (!supplier && !isFixtureSession(org, req.headers.authorization))
    ) {
      return reply(res, 401, { code: 'UNAUTHORIZED' });
    }

    if (req.method !== 'GET') {
      const key = req.headers['idempotency-key'];
      if (req.method !== 'POST' || !supplier || typeof key !== 'string' || !key.trim())
        return missing();
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body: unknown = JSON.parse(raw);
      if (
        pathname === '/v1' + orderPath + '/confirm' &&
        !confirmed &&
        z.strictObject({}).safeParse(body).success
      ) {
        confirmed = true;
        const commandProof = createHmac('sha256', key)
          .update(
            JSON.stringify([
              'POST /v1/orders/:id/confirm',
              SUPPLIER,
              'USER',
              actor,
              null,
              ORDER_ID,
              BUYER,
              SUPPLIER,
              'CONFIRMED',
            ]),
          )
          .digest('hex');
        return reply(res, 200, { ...order(), commandProof, availableActions: ['FULFILL'] });
      }
      if (pathname !== '/v1/shipments' || !confirmed) return missing();
      const parsed = createShipment.safeParse(body);
      if (!parsed.success) return reply(res, 400, { code: 'VALIDATION_FAILED' });
      const previous = shipments.get(key);
      if (previous) return reply(res, 201, previous);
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
      if (pathname === '/v1' + orderPath)
        return reply(res, 200, {
          ...order(),
          availableActions: supplier ? [confirmed ? 'FULFILL' : 'CONFIRM'] : [],
        });
      if (pathname === '/v1/returns') return reply(res, 200, { items: [], nextCursor: null });
    }
    if (supplier) {
      if (pathname === '/v1/warehouses') return reply(res, 200, { items: [warehouse] });
      if (pathname === '/v1/warehouses/' + warehouse.id) return reply(res, 200, warehouse);
      if (pathname === '/v1/stock' && searchParams.get('warehouseId') === warehouse.id)
        return reply(res, 200, { items: [] });
    }
    const rows = [...shipments.values()];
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
      events: [{ id: 'event-created', type: status, occurredAt: createdAt, recordedAt: createdAt }],
    };
    return reply(res, 200, { ...tracking, originWarehouseId, consigneeOrganizationId });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      failures.push('Unexpected fixture request failure');
      res.destroy();
    });
  });
  return { server, shipments, writes, trackingReads, strangerReads, faults, failures };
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

async function signInSupplier(
  context: BrowserContext,
  origin: string,
  secret: string,
): Promise<void> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const value = sealSession(
    {
      subject: actor,
      username: 'supplier',
      organizationId: SUPPLIER,
      accessToken: supplierToken,
      issuedAt,
      accessTokenExpiresAt: issuedAt + 3600,
      refreshToken: 'fixture',
      csrfToken: newCsrfToken(),
    },
    secret,
  );
  await context.addCookies([
    { name: SESSION_COOKIE, value, url: origin, httpOnly: true, sameSite: 'Strict' },
  ]);
}

async function checkTracking(page: Page, id: string): Promise<void> {
  await expect(page).toHaveURL(new RegExp(shipmentPath + id + '(?:\\?|$)'));
  const history = page.getByRole('region', { name: 'پیگیری محموله' });
  await expect(history.getByRole('listitem')).toHaveCount(1);
  await expect(history).toContainText('ایجادشده');
  await expect(page.getByRole('table', { name: 'مرحله‌های حمل محموله' })).toContainText(waybill);
  await expect(page.getByRole('link', { name: 'مشاهدهٔ سفارش' })).toHaveAttribute(
    'href',
    new RegExp('^' + orderPath + '\\?'),
  );
}

test('پذیرش سفارش و بازیابی ایجاد محموله با رهگیری محدود به دو طرف سفارش', async ({ browser }) => {
  test.setTimeout(90_000);
  const secret = randomBytes(32).toString('hex');
  const { server, shipments, writes, trackingReads, strangerReads, faults, failures } =
    purchasingGateway();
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
      if (org === SUPPLIER) await signInSupplier(context, origin, secret);
      else await signIn(context, origin, secret, org);
      return context.newPage();
    }

    const seller = await visit(SUPPLIER);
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
    // A gateway write is only the first hop. Next redirects the browser to the
    // order with a signed flash, then the refreshed order exposes the dispatch link.
    const [confirmation] = await Promise.all([
      seller.waitForResponse(
        (response) =>
          response.request().method() === 'POST' && new URL(response.url()).pathname === orderPath,
        { timeout: 45_000 },
      ),
      accept.click(),
    ]);
    expect(confirmation.status()).toBeGreaterThanOrEqual(200);
    expect(confirmation.status()).toBeLessThan(400);
    expect(writes).toEqual(['/v1' + orderPath + '/confirm']);
    await seller.waitForURL((url) => url.pathname === orderPath && url.searchParams.has('flash'), {
      timeout: 30_000,
      waitUntil: 'commit',
    });
    await expect(seller.getByText('سفارش پذیرفته شد.', { exact: true })).toBeVisible({
      timeout: 15_000,
    });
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

    const buyer = await visit(BUYER);
    await buyer.goto(orderPath);
    await expect(buyer.getByRole('link', linked)).toHaveCount(1);
    await expect(buyer.getByRole('link', prepare)).toHaveCount(0);
    await buyer.getByRole('link', linked).click();
    await checkTracking(buyer, first.id);
    expect(trackingReads).toContain(BUYER);
    await expect(buyer.locator('main form')).toHaveCount(0);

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
      for (const marker of [carrier, waybill, ORDER_ID, warehouse.id, SUPPLIER, BUYER]) {
        expect(html).not.toContain(marker);
      }
    }
    expect(failures).toEqual([]);
    expect(writes).toEqual(['/v1' + orderPath + '/confirm', '/v1/shipments', '/v1/shipments']);
    expect(shipments.size).toBe(1);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    for (const child of children) if (child.connected) child.disconnect();
    server.close();
    server.closeAllConnections();
  }
});
