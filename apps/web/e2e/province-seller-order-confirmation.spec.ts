import { fork, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { expectNotDisclosed } from '@rasta/testing';
import { CSRF_FIELD, FLASH_PARAM, SUBMISSION_FIELD } from '../src/lib/form-fields';
import { formatMoney, toPersianDigits } from '../src/lib/format';
import { contextTagFor } from '../src/server/context-tag';
import type { GatewayProblem } from '../src/server/gateway';
import type { CurrentUser } from '../src/server/identity';
import type { OrderDetail } from '../src/server/orders';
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
const confirmPath = orderPath + '/confirm';
const pending = 'FUNDS_HELD';
const warehouse = {
  id: 'WHS_' + suffix,
  organizationId: seller.organizationId,
  name: 'انبار مرکزی آزمایشی',
  createdAt: timestamp,
};
// The external buyer has no membership in this session. The second membership is unrelated.
const held: OrderDetail = {
  ...COMPLETED_ORDER,
  buyerOrganizationId: 'ORG_' + suffix,
  supplierOrganizationId: seller.organizationId,
  lines: COMPLETED_ORDER.lines.map((line, index) => ({
    ...line,
    productId: 'PRD_' + String(index + 1).repeat(26),
    productName: index === 0 ? 'فیلتر روغن نمونه' : 'فیلتر هوای نمونه',
  })),
  status: pending,
  confirmedAt: null,
  fulfilledAt: null,
  receiptConfirmedAt: null,
  completedAt: null,
  availableActions: ['CONFIRM'],
};
const stock = held.lines.map(({ productId, quantity }, index) => ({
  id: 'SKI_' + String(index + 1).repeat(26),
  organizationId: seller.organizationId,
  warehouseId: warehouse.id,
  productId,
  onHandQuantity: quantity,
  reservedQuantity: 0,
  availableQuantity: quantity,
  version: 1,
  createdAt: timestamp,
  updatedAt: timestamp,
}));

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
  let order = structuredClone(held);
  const unexpected: string[] = [];
  const membershipReads: string[] = [];
  const commands: string[] = [];
  const denied: string[] = [];
  const detailReads: string[] = [];
  const warehouseProducts: string[] = [];
  const reservationLookups: string[] = [];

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
    if (req.method !== 'GET') commands.push(req.method + ' ' + path);
    if (
      !active ||
      !token ||
      req.headers.authorization !== 'Bearer ' + token ||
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
        membershipReads.push(active.id);
        return respond(res, 200, {
          ...person,
          memberships,
          activeOrganizationId: organizationId,
          effectiveRoles: active.roles,
          grantableRoles: [],
        } satisfies CurrentUser);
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
      if (
        active === restricted &&
        [ordersPath, orderPath, '/v1/warehouses', '/v1/shipments'].includes(path)
      ) {
        denied.push(path);
        return refuse(res, 403, 'FORBIDDEN');
      }
      if (active === seller) {
        // This seller is also the administrator for its own organization's purchases.
        if (isHomeReceiptQueue(path, searchParams)) return list([]);
        if (['/v1/returns', '/v1/shipments', '/v1/suppliers'].includes(path)) return list([]);
        if (path === '/v1/warehouses') return list([warehouse]);
        if (path === '/v1/warehouses/' + warehouse.id) return respond(res, 200, warehouse);
        // Preparation must check every selected warehouse item for a hold on this exact order.
        // A broader lookup is unexpected, not proof that the order is unreserved.
        if (path === '/v1/stock/reservations' && order.status === 'CONFIRMED') {
          const item = stock.find(({ id }) => id === searchParams.get('stockItemId'));
          if (
            item &&
            warehouseProducts.includes(item.productId) &&
            searchParams.size === 4 &&
            searchParams.get('status') === 'ACTIVE' &&
            searchParams.get('orderReference') === ORDER_ID &&
            searchParams.get('limit') === '20'
          ) {
            reservationLookups.push(item.id);
            return list([]);
          }
        }
        if (path === '/v1/stock' && order.status === 'CONFIRMED') {
          // The dispatch queue totals by product. Preparation narrows to the chosen warehouse.
          const item = stock.find(({ productId }) => productId === searchParams.get('productId'));
          if (item && searchParams.get('warehouseId') === warehouse.id) {
            warehouseProducts.push(item.productId);
            return list([item]);
          }
          if (item && !searchParams.has('warehouseId')) return list([item]);
        }
        if (path === ordersPath && searchParams.get('role') === 'SUPPLIER') {
          const status = searchParams.get('status');
          if (status === pending || status === 'CONFIRMED') {
            return list(order.status === status ? [order] : []);
          }
        }
        if (path === orderPath) {
          detailReads.push(order.status);
          return respond(res, 200, order);
        }
      }
    } else if (
      active === seller &&
      req.method === 'POST' &&
      path === confirmPath &&
      !searchParams.size &&
      order.status === pending
    ) {
      const key = req.headers['idempotency-key'];
      if (
        typeof key === 'string' &&
        key.length > 0 &&
        key === expectedSubmission &&
        isDeepStrictEqual(await commandPayload(req), {})
      ) {
        // Bind the response to the submitted key and both parties, as the order adapter requires.
        order = {
          ...order,
          status: 'CONFIRMED',
          confirmedAt: COMPLETED_ORDER.confirmedAt,
          availableActions: ['FULFILL'],
        };
        const commandProof = createHmac('sha256', key)
          .update(
            JSON.stringify([
              'POST /v1/orders/:id/confirm',
              organizationId,
              'USER',
              person.id,
              null,
              ORDER_ID,
              order.buyerOrganizationId,
              order.supplierOrganizationId,
              order.status,
            ]),
          )
          .digest('hex');
        return respond(res, 200, { ...order, commandProof });
      }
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
    warehouseProducts,
    reservationLookups,
    currentOrder: () => order,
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

const accept = { name: 'پذیرش سفارش', exact: true };
const prepare = { name: 'انتخاب انبار برای ایجاد محموله', exact: true };
const createShipment = { name: 'ایجاد محموله', exact: true };
const fulfill = { name: 'ثبت تحویل', exact: true };
const success = 'سفارش پذیرفته شد.';
const privateDetails = [
  seller.id,
  seller.organizationId,
  seller.organizationName,
  held.buyerOrganizationId,
  ...held.lines.flatMap((line) => [line.productId, line.productName]),
  ...[
    held.totalAmountMinor,
    ...held.lines.flatMap((line) => [line.unitPriceMinor, line.lineTotalMinor]),
  ].flatMap((amount) => [
    new RegExp('\\b' + amount + '\\b'),
    toPersianDigits(amount),
    formatMoney(amount),
  ]),
  warehouse.name,
  success,
  privateMessage,
];

function confirmationForm(page: Page): Locator {
  return page.getByRole('form', accept);
}

async function openPendingOrder(page: Page, queue: string): Promise<void> {
  const main = page.getByRole('main');
  const shortcut = main.getByRole('link', {
    name: 'سفارش‌های در انتظار تأیید فروشنده',
    exact: true,
  });
  await expect(shortcut).toHaveAttribute('href', queue);
  await shortcut.click();
  await expect(
    main
      .getByRole('navigation', { name: 'سمت سفارش' })
      .getByRole('link', { name: 'سفارش‌هایی که به ما داده شده', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await expect(
    main.getByRole('link', { name: 'در انتظار تأیید فروشنده', exact: true }),
  ).toHaveAttribute('aria-current', 'true');
  const row = main.locator('a[id="order-' + ORDER_ID + '"]');
  await expect(row).toContainText(ORDER_ID);
  const detail = detailPath + new URL(page.url()).search;
  await expect(row).toHaveAttribute('href', detail);
  await row.click();
  await expect(page).toHaveURL(new URL(detail, page.url()).href);
  await expect(confirmationForm(page)).toBeVisible();
  for (const line of held.lines) await expect(main).toContainText(line.productName);
  await expect(main).toContainText(formatMoney(held.totalAmountMinor));
  await expect(page.getByText('حالت نمایشی', { exact: true })).toBeVisible();
  await expect(main.getByRole('form', fulfill)).toHaveCount(0);
  await expect(main.getByRole('link', prepare)).toHaveCount(0);
}

async function readyConfirmation(page: Page): Promise<string> {
  const form = confirmationForm(page);
  await expect(form).toHaveAttribute('data-ready', 'true', { timeout: 15_000 });
  await expect(form).toContainText('سفارش را می‌پذیرید و متعهد به تحویل آن می‌شوید.');
  const csrf = await form.locator('input[name="' + CSRF_FIELD + '"]').inputValue();
  expect(csrf.length > 0).toBe(true);
  return form.locator('input[name="' + SUBMISSION_FIELD + '"]').inputValue();
}

async function prepareShipment(page: Page, tag: string, secret: string): Promise<[string, string]> {
  const main = page.getByRole('main');
  const link = main.getByRole('link', prepare);
  await expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
  await link.click();
  await expect(main.getByRole('heading', { name: 'آماده‌سازی محموله' })).toBeVisible();
  await expect(main).toContainText(ORDER_ID);
  await expect(main).toContainText(held.buyerOrganizationId);
  const selection = new URL(page.url());
  expect(selection.pathname).toBe('/inventory');
  const expectedParams = {
    shipmentOrder: ORDER_ID,
    shipmentContext: contextTagFor(
      secret,
      JSON.stringify([
        'shipment-order',
        ORDER_ID,
        seller.organizationId,
        held.buyerOrganizationId,
        COMPLETED_ORDER.confirmedAt,
      ]),
    ),
    ctx: tag,
  };
  expect(Object.fromEntries(selection.searchParams)).toEqual(expectedParams);
  const origin = main.getByRole('link', { name: new RegExp(warehouse.name) });
  await expect(origin).toHaveAttribute('referrerpolicy', 'no-referrer');
  await origin.click();
  const form = main.getByRole('form', createShipment);
  await expect(form).toBeVisible();
  await expect(main).toContainText(
    'این پیش‌نمایش کالا را رزرو نمی‌کند و به معنی ارسال یا تحویل سفارش نیست.',
  );
  for (const line of held.lines) {
    const row = main.getByRole('row').filter({ hasText: line.productId });
    await expect(row).toContainText(line.productName);
    await expect(row).toContainText('موجودی کافی است');
  }
  for (const [name, value] of [
    ['مرجع سفارش', ORDER_ID],
    ['سازمان گیرنده', held.buyerOrganizationId],
  ] as const) {
    const field = form.getByRole('textbox', { name });
    await expect(field).toBeVisible();
    await expect(field).toHaveValue(value);
    await expect(field).toHaveJSProperty('readOnly', true);
  }
  expect(Object.fromEntries(new URL(page.url()).searchParams)).toEqual({
    ...expectedParams,
    warehouse: warehouse.id,
  });
  return [selection.href, page.url()];
}

async function checkPrivate(page: Page): Promise<void> {
  await expect(page.getByRole('banner')).toContainText(restricted.organizationName);
  await expect(confirmationForm(page)).toHaveCount(0);
  await expect(page.getByRole('form', fulfill)).toHaveCount(0);
  await expect(page.getByRole('link', prepare)).toHaveCount(0);
  await expect(page.getByRole('form', createShipment)).toHaveCount(0);
  // An incoming URL can contain IDs. Order details must also stay out of hidden fields and RSC.
  expectNotDisclosed(await page.locator('body').innerText(), [
    ORDER_ID,
    warehouse.id,
    ...privateDetails,
  ]);
  expectNotDisclosed(await page.content(), privateDetails);
}

async function rejectStale(page: Page): Promise<void> {
  await page.bringToFront();
  const form = confirmationForm(page);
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
        expectNotDisclosed(
          base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body,
          privateDetails,
        );
      }),
      form.getByRole('button', accept).click(),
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
  await expect(page.getByRole('main')).toContainText('این پیوند برای سازمان فعلی معتبر نیست.');
  await checkPrivate(page);
}

test('the active provincial seller can confirm and prepare shipment without carrying order access across memberships', async ({
  page: stale,
  context,
}) => {
  test.setTimeout(90_000);
  const fixture = sellerGateway();
  await withPortal(fixture.gateway, async (origin, secret) => {
    const switchTo = async (target: Page, active: Membership): Promise<void> => {
      const before = fixture.membershipReads.length;
      await signInMember(context, origin, secret, fixture.select(active));
      await checkHome(target, origin, active);
      expect(fixture.membershipReads.slice(before)).toContain(active.id);
      expect(fixture.unexpected).toEqual([]);
    };

    await switchTo(stale, seller);
    const tag = contextTagFor(secret, seller.organizationId);
    const queue = '/orders?role=SUPPLIER&status=' + pending + '&ctx=' + tag;
    const dispatches = '/orders?role=SUPPLIER&status=CONFIRMED&ctx=' + tag;
    await expect(
      stale.getByRole('link', { name: 'سفارش‌های آمادهٔ ارسال', exact: true }),
    ).toHaveAttribute('href', dispatches);
    await openPendingOrder(stale, queue);
    const other = await readyConfirmation(stale);
    const detail = stale.url();
    // Keep the original form intact and submit from the foreground tab in the same session.
    const page = await context.newPage();
    await page.goto(detail);
    const fresh = await readyConfirmation(page);
    expect(fresh.length > 0 && other.length > 0 && fresh !== other).toBe(true);
    expect(fixture.commands).toEqual([]);
    expect(fixture.currentOrder()).toEqual(held);

    fixture.expectSubmission(fresh);
    await confirmationForm(page).getByRole('button', accept).click();
    await expect.poll(() => fixture.commands, { timeout: 15_000 }).toEqual(['POST ' + confirmPath]);
    expect(fixture.unexpected).toEqual([]);
    await page.waitForURL(
      (url) => url.pathname === detailPath && url.searchParams.has(FLASH_PARAM),
      { waitUntil: 'commit', timeout: 15_000 },
    );
    await expect(page.getByText(success, { exact: true })).toBeVisible();
    await expect(confirmationForm(page)).toHaveCount(0);
    await expect(page.getByRole('form', fulfill)).toBeVisible();
    const confirmed = page.url();
    const expectedOrder = {
      ...held,
      status: 'CONFIRMED',
      confirmedAt: COMPLETED_ORDER.confirmedAt,
      availableActions: ['FULFILL'],
    };
    expect(fixture.commands).toEqual(['POST ' + confirmPath]);
    expect(fixture.currentOrder()).toEqual(expectedOrder);

    expect(fixture.reservationLookups).toEqual([]);
    const beforePreparation = fixture.detailReads.length;
    const inventory = await prepareShipment(page, tag, secret);
    expect(fixture.detailReads.slice(beforePreparation)).toContain('CONFIRMED');
    expect(new Set(fixture.reservationLookups)).toEqual(new Set(stock.map(({ id }) => id)));
    await expect(
      page.getByRole('button', { name: 'رزرو همهٔ اقلام سفارش', exact: true }),
    ).toBeEnabled();
    expect(new Set(fixture.warehouseProducts)).toEqual(
      new Set(held.lines.map((line) => line.productId)),
    );
    await page.goto(origin + queue);
    await expect(page.getByText('سفارشی با این وضعیت پیدا نشد', { exact: true })).toBeVisible();
    const row = page.locator('a[id="order-' + ORDER_ID + '"]');
    await expect(row).toHaveCount(0);
    await page.goto(origin + dispatches);
    await expect(row).toContainText(ORDER_ID);
    expect(fixture.commands).toEqual(['POST ' + confirmPath]);
    expect(fixture.unexpected).toEqual([]);

    const beforeRestricted = fixture.detailReads.length;
    await switchTo(page, restricted);
    await checkPrivate(page);
    await rejectStale(stale);
    expect(fixture.denied).toEqual([]);
    expect(fixture.commands).toEqual(['POST ' + confirmPath]);
    expect(fixture.currentOrder()).toEqual(expectedOrder);
    expect(fixture.unexpected).toEqual([]);
    for (const url of [origin + queue, origin + dispatches, detail, confirmed, ...inventory]) {
      await page.goto(url);
      await expect(page.getByRole('main')).toContainText('این پیوند برای سازمان فعلی معتبر نیست.');
      await checkPrivate(page);
    }
    expect(fixture.denied).toEqual([]);
    // Replacing the tenant tag must not make the seller's shipment link usable.
    const retag = (url: string): URL => {
      const target = new URL(url, origin);
      target.searchParams.set('ctx', contextTagFor(secret, restricted.organizationId));
      return target;
    };
    const directPreparation = retag(inventory[1]);
    await page.goto(directPreparation.href);
    await expect(page.getByRole('main')).toContainText('آماده‌سازی محموله ممکن نیست.');
    await checkPrivate(page);
    expect(fixture.denied).toEqual([]);
    // Without a tenant tag the portal discards the parameters and opens the overview.
    directPreparation.searchParams.delete('ctx');
    await page.goto(directPreparation.href);
    await expect(page.getByRole('main')).toContainText('انبارهای این سازمان در اختیار شما نیست.');
    await checkPrivate(page);
    // Inventory checks roles locally. Direct order reads must still honor gateway authorization.
    expect(fixture.denied).toEqual([]);
    // Neither a supplier role hint nor the previous seller's signed success grants access.
    for (const url of [
      origin + '/orders',
      origin + detailPath,
      retag(queue).href,
      retag(confirmed).href,
    ]) {
      await page.goto(url);
      await expect(
        page.getByRole('main').getByText('دسترسی ندارید', { exact: true }),
      ).toBeVisible();
      await checkPrivate(page);
    }
    expect(fixture.denied).toEqual([ordersPath, orderPath, ordersPath, orderPath]);
    expect(fixture.detailReads).toHaveLength(beforeRestricted);
    expect(fixture.commands).toEqual(['POST ' + confirmPath]);
    expect(fixture.currentOrder()).toEqual(expectedOrder);
    expect(fixture.unexpected).toEqual([]);
  });
});
