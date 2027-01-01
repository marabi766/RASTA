import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { expectNotDisclosed } from '@rasta/testing';
import { CSRF_FIELD, FLASH_PARAM, REPLAY_FIELD, SUBMISSION_FIELD } from '../src/lib/form-fields';
import { formatMoney, toPersianDigits } from '../src/lib/format';
import { contextTagFor } from '../src/server/context-tag';
import type { GatewayProblem } from '../src/server/gateway';
import type { CurrentUser } from '../src/server/identity';
import type { ShipmentSummary, ShipmentTracking } from '../src/server/inventory';
import type { OrderDetail } from '../src/server/orders';
import { tokenAuthority } from '../src/server/realm-roles';
import { COMPLETED_ORDER, ORDER_ID } from '../src/test/return-fixtures';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type Locator, type Page } from './expect';
import { listenOnLoopback } from './fixtures/loopback-http';
import { isHomeReceiptQueue } from './fixtures/province-receipt-queue';
import { signInMember } from './fixtures/settlement-session';

type GatewayListener = Parameters<typeof listenOnLoopback>[0];
type IncomingMessage = Parameters<GatewayListener>[0];
type ServerResponse = Parameters<GatewayListener>[1];

const suffix = '0'.repeat(26);
const person = {
  id: 'USR_' + suffix,
  username: 'operator',
  firstName: 'کاربر',
  lastName: 'آزمایشی',
  status: 'ACTIVE',
};
const seller = {
  id: 'MBR_' + '1'.repeat(26),
  organizationId: 'ORG_' + '1'.repeat(26),
  organizationName: 'شرکت فروشنده آزمایشی',
  roles: ['SUPPLIER', 'ORGANIZATION_ADMIN'],
  status: 'ACTIVE',
};
const restricted = {
  id: 'MBR_' + '2'.repeat(26),
  organizationId: 'ORG_' + '2'.repeat(26),
  organizationName: 'شرکت ناوگان آزمایشی',
  roles: ['FLEET_MANAGER'],
  status: 'ACTIVE',
};
const memberships = [seller, restricted];
type Membership = (typeof memberships)[number];

const timestamp = '2026-09-20T08:00:00.000Z';
const ordersPath = '/v1/orders';
const detailPath = '/orders/' + ORDER_ID;
const orderPath = '/v1' + detailPath;

const warehouse = {
  id: 'WHS_' + suffix,
  organizationId: seller.organizationId,
  name: 'انبار مرکزی آزمایشی',
  createdAt: timestamp,
};
// The external buyer has no membership in this session. The second membership is unrelated.
const order: OrderDetail = {
  ...COMPLETED_ORDER,
  buyerOrganizationId: 'ORG_' + suffix,
  supplierOrganizationId: seller.organizationId,
  lines: COMPLETED_ORDER.lines.map((line, index) => ({
    ...line,
    offerId: 'OFR_' + String(index + 1).repeat(26),
    productId: 'PRD_' + String(index + 1).repeat(26),
    productName: index === 0 ? 'فیلتر روغن نمونه' : 'فیلتر هوای نمونه',
  })),
  status: 'CONFIRMED',
  fulfilledAt: null,
  receiptConfirmedAt: null,
  completedAt: null,
  availableActions: ['FULFILL'],
};

const carrier = 'باربری نمونه';
const waybill = 'WB-SAMPLE-01';
const created: ShipmentSummary = {
  id: 'SHP_' + suffix,
  organizationId: seller.organizationId,
  originWarehouseId: warehouse.id,
  consigneeOrganizationId: order.buyerOrganizationId,
  orderReference: ORDER_ID,
  legs: [{ sequence: 1, carrierName: carrier, carrierReference: waybill }],
  status: 'CREATED',
  version: 1,
  createdAt: '2026-10-01T10:00:00.000Z',
  dispatchedAt: null,
  deliveredAt: null,
};
const shipmentPath = '/inventory/shipments/' + created.id;
const shipmentApi = '/v1/shipments/' + created.id;
const dispatchPath = shipmentApi + '/dispatch';
const dispatch = { name: 'ثبت ارسال محموله', exact: true };
const success = 'ارسال محموله ثبت شد.';

function trackingFor(shipment: ShipmentSummary): ShipmentTracking {
  const { id, status, createdAt, dispatchedAt } = shipment;
  const tracking: ShipmentTracking = {
    shipmentId: id,
    status,
    events: [
      { id: 'event-created', type: 'CREATED', occurredAt: createdAt, recordedAt: createdAt },
    ],
  };
  if (dispatchedAt) {
    tracking.events.push({
      id: 'event-dispatched',
      type: 'DISPATCHED',
      occurredAt: dispatchedAt,
      recordedAt: dispatchedAt,
    });
  }
  return tracking;
}

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const privateMessage = 'gateway-only seller detail';
function refuse(res: ServerResponse, status: number, code: string): void {
  respond(res, status, { code, message: privateMessage } satisfies GatewayProblem);
}

const maxCommandBytes = 4096;
async function commandPayload(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk) || (size += chunk.length) > maxCommandBytes) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

// Both grants remain in the token. Every read and command must use the active membership.
function sellerGateway() {
  let active: Membership | undefined;
  let token: string | undefined;
  let expectedSubmission: string | undefined;
  let shipment = structuredClone(created);
  const unexpected: string[] = [];
  const membershipReads: Array<{
    user: CurrentUser;
    grants: ReturnType<typeof tokenAuthority>[];
  }> = [];
  const commands: string[] = [];
  const denied: string[] = [];
  const detailReads: string[] = [];
  const trackingReads: string[] = [];

  function select(membership: Membership): Parameters<typeof signInMember>[3] {
    active = membership;
    token = actingAccessToken(active.organizationId, active.roles, {
      sub: person.id,
      rasta_uid: person.id,
      org_ids: memberships.map((m) => m.organizationId),
      org_roles: memberships.flatMap((m) => m.roles.map((role) => m.organizationId + ':' + role)),
    });
    return { subject: person.id, organizationId: active.organizationId, accessToken: token };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
    const authorization = req.headers.authorization ?? '';
    if (req.method !== 'GET') commands.push(req.method + ' ' + path);
    if (
      !active ||
      !token ||
      authorization !== 'Bearer ' + token ||
      req.headers['x-organization-id'] !== active.organizationId
    ) {
      unexpected.push('credential/organization mismatch');
      return refuse(res, 401, 'UNAUTHORIZED');
    }
    const { organizationId } = active;
    const list = (items: unknown[]): void =>
      respond(res, 200, { items, nextCursor: null, hasMore: false });
    if (req.method === 'GET') {
      if (path === '/v1/users/me') {
        const user: CurrentUser = {
          ...person,
          memberships,
          activeOrganizationId: organizationId,
          effectiveRoles: active.roles,
          grantableRoles: [],
        };
        const bearer = authorization.slice('Bearer '.length);
        membershipReads.push({
          user: structuredClone(user),
          grants: memberships.map((member) => tokenAuthority(bearer, member.organizationId)),
        });
        return respond(res, 200, user);
      }
      if (path === '/v1/organizations/' + organizationId) {
        return respond(res, 200, {
          id: organizationId,
          name: active.organizationName,
          type: 'COMPANY',
          status: 'ACTIVE',
          createdAt: timestamp,
          updatedAt: timestamp,
        });
      }
      if (path === '/v1/assets') return list([]);
      if (path === '/v1/wallets/provider/disclosure') {
        return respond(res, 200, { simulated: true });
      }
      if (active === restricted && path === shipmentApi) {
        denied.push(path);
        return refuse(res, 404, 'NOT_FOUND');
      }
      if (active === restricted && path === orderPath) {
        denied.push(path);
        return refuse(res, 403, 'FORBIDDEN');
      }
      if (active === seller) {
        // This seller is also the administrator for its own organization's purchases.
        if (isHomeReceiptQueue(path, searchParams)) return list([]);
        if (path === ordersPath && searchParams.get('role') === 'SUPPLIER') {
          if (searchParams.get('status') === 'CONFIRMED') return list([order]);
          if (searchParams.get('status') === 'FUNDS_HELD') return list([]);
        }
        if (path === orderPath) return respond(res, 200, order);
        if (path === '/v1/warehouses') return list([warehouse]);
        if (path === '/v1/warehouses/' + warehouse.id) return respond(res, 200, warehouse);
        if (['/v1/returns', '/v1/stock', '/v1/suppliers'].includes(path)) return list([]);
        if (path === '/v1/shipments' && searchParams.get('side') === 'origin')
          return list([shipment]);
        if (path === shipmentApi) {
          detailReads.push(shipment.status);
          return respond(res, 200, shipment);
        }
        if (path === shipmentApi + '/tracking') {
          trackingReads.push(shipment.status);
          return respond(res, 200, {
            ...trackingFor(shipment),
            originWarehouseId: shipment.originWarehouseId,
            consigneeOrganizationId: shipment.consigneeOrganizationId,
          });
        }
      }
    } else if (
      active === seller &&
      req.method === 'POST' &&
      path === dispatchPath &&
      !searchParams.size &&
      expectedSubmission &&
      req.headers['idempotency-key'] === expectedSubmission &&
      isDeepStrictEqual(await commandPayload(req), { expectedVersion: created.version })
    ) {
      if (shipment.status === 'CREATED') {
        shipment = {
          ...created,
          status: 'DISPATCHED',
          version: created.version + 1,
          dispatchedAt: '2026-10-01T11:00:00.000Z',
        };
      }
      return respond(res, 200, shipment);
    }
    unexpected.push(req.method + ' ' + path);
    return refuse(res, 403, 'FORBIDDEN');
  }

  const gateway = listenOnLoopback((req, res) => {
    void handle(req, res).catch(() => {
      unexpected.push('invalid gateway request');
      refuse(res, 400, 'VALIDATION_ERROR');
    });
  });
  return {
    gateway,
    select,
    unexpected,
    commands,
    membershipReads,
    detailReads,
    trackingReads,
    currentShipment: () => shipment,
    denied,
    expectSubmission(id: string): void {
      expectedSubmission = id;
    },
  };
}

async function launch(child: ChildProcess): Promise<string> {
  const output = child.stdio[3];
  if (!(output instanceof Readable)) throw new Error('Missing fixture channel');
  const channel = createInterface({ input: output });
  const [url] = await Promise.race([
    once(channel, 'line'),
    once(child, 'exit').then(() => {
      throw new Error('Membership portal exited during startup');
    }),
  ]);
  channel.close();
  if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
    throw new Error('Invalid portal origin');
  return url;
}

async function withPortal(
  gateway: ReturnType<typeof sellerGateway>['gateway'],
  run: (url: string, secret: string) => Promise<void>,
): Promise<void> {
  const secret = randomBytes(32).toString('hex');
  let child: ChildProcess | undefined;
  try {
    await once(gateway, 'listening');
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const origin = 'http://127.0.0.1:' + address.port;
    child = fork(resolve(__dirname, 'fixtures/settlement-portal.mjs'), [], {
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
        OIDC_ISSUER_URL: origin,
        API_GATEWAY_URL: origin,
        RASTA_PROVINCE_PROFILE: JSON.stringify({
          provinceId: 'membership-fixture',
          modules: ['parts', 'inventory'],
        }),
      },
    });
    await run(await launch(child), secret);
  } finally {
    if (child?.connected) child.disconnect();
    gateway.close();
    gateway.closeAllConnections();
  }
}

test.use({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });

async function checkHome(page: Page, origin: string, active: Membership): Promise<void> {
  await page.goto(origin);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fa');
  const banner = page.getByRole('banner');
  await expect(banner).toContainText(active.organizationName);
  await expect(banner.getByRole('link', { name: 'تغییر حساب' })).toHaveAttribute(
    'href',
    '/auth/login?prompt=login',
  );
  await expect(
    page.getByText(active === seller ? restricted.organizationName : seller.organizationName),
  ).toHaveCount(0);
  await expect(page.locator('[aria-labelledby="roles"] li')).toHaveText(
    active === seller ? ['تأمین‌کننده', 'مدیر سازمان'] : ['مدیر ناوگان'],
  );
  if (active === seller) {
    await expect(
      page.getByRole('navigation', { name: 'ناوبری اصلی' }).locator('a[href="/inventory"]'),
    ).toBeVisible();
    for (const actions of [
      page.getByRole('navigation', { name: 'ناوبری اصلی' }),
      page.locator('[aria-labelledby="organization-actions"]'),
    ]) {
      await expect(actions.getByRole('link', { name: 'سفارش‌ها', exact: true })).toHaveAttribute(
        'href',
        '/orders',
      );
    }
  } else {
    await expect(page.locator('a[href^="/orders"], a[href^="/inventory"]')).toHaveCount(0);
  }
}

const privateDetails = [
  seller.id,
  seller.organizationId,
  seller.organizationName,
  order.buyerOrganizationId,
  ...order.lines
    .flatMap((line) => [line.id, line.offerId, line.productId, line.productName])
    .filter((value) => value !== null),
  ...[
    order.totalAmountMinor,
    ...order.lines.flatMap((line) => [line.unitPriceMinor, line.lineTotalMinor]),
  ].flatMap((amount) => [
    new RegExp('\\b' + amount + '\\b'),
    toPersianDigits(amount),
    formatMoney(amount),
  ]),
  warehouse.name,
  warehouse.id,
  waybill,
  carrier,
  success,
  privateMessage,
];

function dispatchForm(page: Page): Locator {
  return page.getByRole('form', dispatch);
}

async function followOrder(page: Page, tag: string): Promise<void> {
  const main = page.getByRole('main');
  const shortcut = main.getByRole('link', { name: 'سفارش‌های آمادهٔ ارسال', exact: true });
  const queue = '?role=SUPPLIER&status=CONFIRMED&ctx=' + tag;
  await expect(shortcut).toHaveAttribute('href', '/orders' + queue);
  await shortcut.click();
  const row = main.locator('a[id="order-' + ORDER_ID + '"]');
  await expect(row).toContainText(ORDER_ID);
  await expect(row).toHaveAttribute('href', detailPath + queue);
  await row.click();
  for (const line of order.lines) await expect(main).toContainText(line.productName);
  await expect(main).toContainText(formatMoney(order.totalAmountMinor));
  await expect(page.getByText('حالت نمایشی', { exact: true })).toBeVisible();
  const existing = main.getByRole('link', { name: /رهگیری محموله/ });
  await expect(existing).toContainText(created.id);
  const href = shipmentPath + '?from=order&ctx=' + tag;
  await expect(existing).toHaveAttribute('href', href);
  await existing.click();
  await expect(page).toHaveURL(new URL(href, page.url()).href);
}

async function checkShipment(page: Page, status: 'CREATED' | 'DISPATCHED'): Promise<void> {
  const dispatched = status === 'DISPATCHED';
  const summary = page.getByRole('region', { name: 'وضعیت محموله' });
  await expect(summary).toContainText(created.id);
  await expect(summary).toContainText(ORDER_ID);
  await expect(summary).toContainText(warehouse.id);
  await expect(summary).toContainText(order.buyerOrganizationId);
  await expect(summary).toContainText(dispatched ? 'ارسال‌شده، در راه' : 'ایجادشده');
  const legs = page.getByRole('table', { name: 'مرحله‌های حمل محموله' });
  await expect(legs).toContainText(carrier);
  await expect(legs).toContainText(waybill);
  const history = page.getByRole('region', { name: 'پیگیری محموله' });
  const events = history.getByRole('listitem');
  await expect(events).toHaveCount(dispatched ? 2 : 1);
  await expect(events.first()).toContainText('ایجادشده');
  await expect(events.filter({ hasText: 'ارسال‌شده، در راه' })).toHaveCount(dispatched ? 1 : 0);
  await expect(page.getByRole('link', { name: 'مشاهدهٔ سفارش' })).toHaveAttribute(
    'href',
    new RegExp('^' + detailPath + '\\?'),
  );
  await expect(dispatchForm(page)).toHaveCount(dispatched ? 0 : 1);
}

async function readyDispatch(page: Page): Promise<string> {
  await checkShipment(page, 'CREATED');
  await expect(page.getByText(success, { exact: true })).toHaveCount(0);
  const form = dispatchForm(page);
  await expect(form.getByRole('button', dispatch)).toBeEnabled();
  for (const name of [CSRF_FIELD, REPLAY_FIELD, SUBMISSION_FIELD]) {
    const value = await form.locator('input[name="' + name + '"]').inputValue();
    expect(value.length > 0).toBe(true);
  }
  return form.locator('input[name="' + SUBMISSION_FIELD + '"]').inputValue();
}

async function checkPrivate(page: Page): Promise<void> {
  await expect(page.getByRole('banner')).toContainText(restricted.organizationName);
  await expect(dispatchForm(page)).toHaveCount(0);
  await expect(page.getByRole('button', dispatch)).toHaveCount(0);
  await expect(page.getByRole('link', { name: /رهگیری محموله|مشاهدهٔ سفارش/ })).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'پیگیری محموله' })).toHaveCount(0);
  await expect(
    page
      .getByRole('navigation', { name: 'ناوبری اصلی' })
      .locator('a[href^="/orders"], a[href^="/inventory"]'),
  ).toHaveCount(0);
  // Route IDs can occur in the URL. No seller details may survive in hidden fields or RSC.
  expectNotDisclosed(await page.locator('body').innerText(), [
    ORDER_ID,
    created.id,
    ...privateDetails,
  ]);
  const path = new URL(page.url()).pathname;
  expectNotDisclosed(await page.content(), [
    ...privateDetails,
    ...[ORDER_ID, created.id].filter((id) => !path.endsWith('/' + id)),
  ]);
}

async function rejectStale(page: Page): Promise<void> {
  await page.bringToFront();
  const form = dispatchForm(page);
  const url = page.url();
  await expect(form.getByRole('alert')).toHaveCount(0);
  // The tab already contains seller data. Inspect the new response before Chromium
  // discards the streamed action body, then let the browser render it unchanged.
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Fetch.enable', {
      patterns: [{ urlPattern: url.replaceAll('?', '\\?'), requestStage: 'Response' }],
    });
    const paused = new Promise<{
      requestId: string;
      request: { method: string; url: string };
      responseStatusCode?: number;
    }>((resolve) => session.once('Fetch.requestPaused', resolve));
    await Promise.all([
      paused.then(async ({ requestId, request, responseStatusCode }) => {
        expect(request.method).toBe('POST');
        expect(request.url).toBe(url);
        expect(responseStatusCode).toBe(200);
        const { body, base64Encoded } = await session.send('Fetch.getResponseBody', { requestId });
        await session.send('Fetch.continueRequest', { requestId });
        expect(body.length).toBeGreaterThan(0);
        expectNotDisclosed(base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body, [
          ORDER_ID,
          ...privateDetails,
        ]);
      }),
      form.getByRole('button', dispatch).click(),
    ]);
  } finally {
    await session.detach();
  }
  await expect(form.getByRole('alert')).toHaveText(
    'این درخواست معتبر شناخته نشد. صفحه را تازه کنید و دوباره تلاش کنید.',
  );
  expect(new URL(page.url()).searchParams.has(FLASH_PARAM)).toBe(false);
  await expect(page.getByRole('main')).not.toContainText(success);
  await page.reload();
  await expect(page.getByRole('main')).toContainText('این محموله پیدا نشد');
  await checkPrivate(page);
}

test('the provincial seller dispatches an existing shipment once and cannot dispatch across memberships', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const fixture = sellerGateway();
  const originalMemberships = structuredClone(memberships);
  await withPortal(fixture.gateway, async (origin, secret) => {
    const switchTo = async (target: Page, active: Membership): Promise<void> => {
      const before = fixture.membershipReads.length;
      await signInMember(context, origin, secret, fixture.select(active));
      await checkHome(target, origin, active);
      const reads = fixture.membershipReads.slice(before);
      expect(reads.length).toBeGreaterThan(0);
      for (const { user, grants } of reads) {
        expect(grants).toEqual(
          originalMemberships.map(({ organizationId, roles }) => ({ organizationId, roles })),
        );
        expect(user).toMatchObject({
          id: person.id,
          memberships: originalMemberships,
          activeOrganizationId: active.organizationId,
          effectiveRoles: active.roles,
        });
      }
      expect(fixture.unexpected).toEqual([]);
    };

    await switchTo(page, seller);
    const sellerTag = contextTagFor(secret, seller.organizationId);
    await followOrder(page, sellerTag);
    const originalUrl = page.url();
    const submission = await readyDispatch(page);

    // Keep an independently issued, unused form open across the membership switch.
    const stale = await context.newPage();
    await stale.goto(originalUrl);
    const staleSubmission = await readyDispatch(stale);
    expect(submission !== staleSubmission).toBe(true);
    await page.bringToFront();
    fixture.expectSubmission(submission);
    expect(fixture.commands).toEqual([]);
    await dispatchForm(page).getByRole('button', dispatch).click();
    await expect(page.getByText(success, { exact: true })).toBeVisible();
    await checkShipment(page, 'DISPATCHED');
    const receiptUrl = page.url();
    expect(new URL(receiptUrl).pathname).toBe(shipmentPath);
    expect(new URL(receiptUrl).searchParams.get('ctx')).toBe(sellerTag);
    expect(new URL(receiptUrl).searchParams.has(FLASH_PARAM)).toBe(true);
    const details = fixture.detailReads.length;
    const history = fixture.trackingReads.length;
    await page.reload();
    await checkShipment(page, 'DISPATCHED');
    expect(fixture.detailReads.slice(details)).toEqual(['DISPATCHED']);
    expect(fixture.trackingReads.slice(history)).toEqual(['DISPATCHED']);
    expect(fixture.commands).toEqual(['POST ' + dispatchPath]);
    const persisted = structuredClone(fixture.currentShipment());
    expect(persisted).toMatchObject({
      id: created.id,
      status: 'DISPATCHED',
      version: created.version + 1,
    });

    await switchTo(page, restricted);
    await checkPrivate(page);
    await rejectStale(stale);
    expect(fixture.commands).toEqual(['POST ' + dispatchPath]);
    expect(fixture.unexpected).toEqual([]);
    await page.bringToFront();
    await page.goto(origin + '/inventory');
    await expect(page.getByRole('main')).toContainText('انبارهای این سازمان در اختیار شما نیست.');
    await checkPrivate(page);
    for (const url of [originalUrl, receiptUrl]) {
      await page.goto(url);
      await expect(page.getByRole('main')).toContainText('این محموله پیدا نشد');
      await checkPrivate(page);
    }
    expect(fixture.denied).toEqual([]);
    // A valid tag for the second organization cannot authorize the first one's receipt.
    const retagged = new URL(receiptUrl);
    retagged.searchParams.set('ctx', contextTagFor(secret, restricted.organizationId));
    for (const url of [origin + shipmentPath, retagged.href]) {
      await page.goto(url);
      await expect(page.getByRole('main')).toContainText('این محموله پیدا نشد');
      await checkPrivate(page);
    }
    await page.goto(origin + detailPath);
    await expect(page.getByRole('main')).toContainText('دسترسی ندارید');
    await checkPrivate(page);
    expect(fixture.denied).toEqual([shipmentApi, shipmentApi, orderPath]);
    expect(fixture.commands).toEqual(['POST ' + dispatchPath]);
    expect(fixture.currentShipment()).toEqual(persisted);

    await switchTo(page, seller);
    await followOrder(page, sellerTag);
    await checkShipment(page, 'DISPATCHED');
    expect(fixture.currentShipment()).toEqual(persisted);
    expect(fixture.commands).toEqual(['POST ' + dispatchPath]);
    expect(fixture.unexpected).toEqual([]);
  });
});
