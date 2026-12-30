import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { contextTagFor } from '../src/server/context-tag';
import type { GatewayProblem } from '../src/server/gateway';
import type { CurrentUser } from '../src/server/identity';
import type { StockReservation } from '../src/server/inventory-reservations';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type Locator, type Page } from './expect';
import { listenOnLoopback } from './fixtures/loopback-http';
import { localActionReply } from './fixtures/province-action';
import { signInMember } from './fixtures/settlement-session';

type GatewayListener = Parameters<typeof listenOnLoopback>[0];
type IncomingMessage = Parameters<GatewayListener>[0];
type ServerResponse = Parameters<GatewayListener>[1];

const person = {
  id: randomUUID(),
  username: 'operator',
  firstName: 'کاربر',
  lastName: 'آزمایشی',
  status: 'ACTIVE',
};
const owner = {
  id: randomUUID(),
  organizationId: randomUUID(),
  organizationName: 'شرکت مالک انبار آزمایشی',
  roles: ['ORGANIZATION_ADMIN'],
  status: 'ACTIVE',
};
const supplier = {
  id: randomUUID(),
  organizationId: randomUUID(),
  organizationName: 'شرکت تأمین‌کنندهٔ آزمایشی',
  roles: ['SUPPLIER'],
  status: 'ACTIVE',
};
const memberships = [owner, supplier];
type Membership = (typeof memberships)[number];

const timestamp = '2026-09-20T08:00:00.000Z';
const suffix = '0'.repeat(26);
const warehouse = {
  id: 'WHS_' + suffix,
  organizationId: owner.organizationId,
  name: 'انبار مرکزی آزمایشی',
  createdAt: timestamp,
};
const productId = 'PRD_' + suffix;
const onHandQuantity = 9;
const hold: StockReservation = {
  id: 'SRV_' + suffix,
  warehouseId: warehouse.id,
  organizationId: owner.organizationId,
  holderOrganizationId: owner.organizationId,
  stockItemId: 'SKI_' + suffix,
  quantity: 3,
  status: 'ACTIVE',
  orderReference: null,
  expiresAt: null,
  createdAt: timestamp,
  endedAt: null,
  version: 1,
};
const reservations = '/v1/stock/reservations';

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const privateMessage = 'gateway-only inventory detail';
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

// Same member and both organizations' grants on every sign-in, as in province-membership.
// Only the active membership may authorize an inventory request.
function inventoryGateway() {
  let active: Membership | undefined;
  let authorization: string | undefined;
  let current: StockReservation | undefined;
  const unexpected: string[] = [];
  const membershipReads: string[] = [];
  const commands: string[] = [];
  const stockReads: number[] = [];
  const holdReads: string[] = [];

  function select(membership: Membership): Parameters<typeof signInMember>[3] {
    active = membership;
    const accessToken = actingAccessToken(active.organizationId, active.roles, {
      sub: person.id,
      rasta_uid: person.id,
      org_ids: memberships.map((m) => m.organizationId),
      org_roles: memberships.flatMap((m) => m.roles.map((role) => m.organizationId + ':' + role)),
    });
    authorization = 'Bearer ' + accessToken;
    return { subject: person.id, organizationId: active.organizationId, accessToken };
  }

  function stock() {
    const reservedQuantity = current?.quantity ?? 0;
    return {
      id: hold.stockItemId,
      warehouseId: warehouse.id,
      organizationId: owner.organizationId,
      productId,
      onHandQuantity,
      reservedQuantity,
      availableQuantity: onHandQuantity - reservedQuantity,
      updatedAt: timestamp,
    };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method !== 'GET') commands.push(req.method + ' ' + path);
    if (
      !active ||
      req.headers.authorization !== authorization ||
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
      if (active === owner) {
        if (path === '/v1/warehouses') return list([warehouse]);
        if (path === '/v1/warehouses/' + warehouse.id) return respond(res, 200, warehouse);
        if (path === '/v1/shipments') return list([]);
        if (searchParams.get('warehouseId') === warehouse.id) {
          if (path === '/v1/stock/movements') return list([]);
          if (path === '/v1/stock') {
            const item = stock();
            stockReads.push(item.reservedQuantity);
            return list([item]);
          }
        }
        if (current && path === reservations + '/' + current.id) {
          holdReads.push(current.id);
          return respond(res, 200, current);
        }
      }
    }
    if (active === owner && req.method === 'POST' && path === reservations && !current) {
      const expected = {
        holderOrganizationId: owner.organizationId,
        lines: [{ stockItemId: hold.stockItemId, quantity: hold.quantity }],
      };
      const key = req.headers['idempotency-key'];
      const deadline = Number(req.headers['idempotency-replay-deadline']);
      if (
        typeof key === 'string' &&
        key.trim() &&
        Number.isSafeInteger(deadline) &&
        deadline > Date.now() &&
        isDeepStrictEqual(await commandPayload(req), expected)
      ) {
        current = hold;
        return respond(res, 201, { reservations: [current] });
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
  return { gateway, select, unexpected, commands, membershipReads, stockReads, holdReads, stock };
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
  gateway: ReturnType<typeof inventoryGateway>['gateway'],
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
          modules: ['inventory'],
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

function inventoryLink(page: Page): Locator {
  return page.getByRole('navigation', { name: 'ناوبری اصلی' }).locator('a[href="/inventory"]');
}

function panel(page: Page): Locator {
  return page.getByRole('group', { name: 'رزرو موجودی انبار' });
}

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
    page.getByText(active === owner ? supplier.organizationName : owner.organizationName),
  ).toHaveCount(0);
  await expect(page.locator('[aria-labelledby="roles"] li')).toHaveText([
    active === owner ? 'مدیر سازمان' : 'تأمین‌کننده',
  ]);
  if (active === owner) {
    await expect(inventoryLink(page)).toBeVisible();
    await expect(
      page.locator('[aria-labelledby="organization-actions"] a[href="/inventory"]'),
    ).toBeVisible();
    await expect(page.locator('ul[aria-label="خلاصهٔ سازمان"] a[href="/inventory"]')).toBeVisible();
  } else {
    await expect(page.locator('a[href^="/inventory"]')).toHaveCount(0);
  }
}

async function openWarehouse(page: Page, ownerContext: string): Promise<void> {
  const inventory = new URL('/inventory', page.url());
  await inventoryLink(page).click();
  await expect(page).toHaveURL(inventory.href, { timeout: 20_000 });
  const link = page.getByRole('link', { name: warehouse.name, exact: true });
  await expect(link).toBeVisible();
  const selected = new URL(await link.evaluate((a: HTMLAnchorElement) => a.href));
  expect(selected.origin).toBe(inventory.origin);
  expect(selected.pathname).toBe(inventory.pathname);
  expect(selected.searchParams.get('warehouse')).toBe(warehouse.id);
  expect(selected.searchParams.get('ctx')).toBe(ownerContext);
  // Load the displayed link from the server with the current membership, even on return.
  await page.goto(selected.href);
  await expect(page).toHaveURL(selected.href);
  await expect(panel(page)).toBeVisible();
}

async function checkBalance(page: Page, reserved: string, available: string): Promise<void> {
  const cells = page
    .getByRole('table', { name: 'موجودی کالاها در انبار' })
    .getByRole('row')
    .filter({ hasText: productId })
    .getByRole('cell');
  await expect(cells.nth(1)).toHaveText('۹');
  await expect(cells.nth(2)).toHaveText(reserved);
  await expect(cells.nth(3)).toHaveText(available);
}

const reserve = 'رزرو کالا';
const release = 'آزادسازی رزرو';
const issue = 'ثبت خروج کالای رزروشده';
const lookup = 'بررسی رزرو';
const lookupField = 'شناسهٔ رزرو این انبار';
const invalidContext = 'این پیوند برای سازمان فعلی معتبر نیست.';
const accessDenied = 'انبارهای این سازمان در اختیار شما نیست.';

async function prepareReservation(page: Page, available: string): Promise<void> {
  const form = panel(page);
  await form
    .getByRole('combobox', { name: 'کالا و موجودی آزاد' })
    .selectOption({ label: productId + ' — آزاد ' + available });
  await form.getByLabel('تعداد رزرو').fill('۳');
}

async function submit(page: Page, action: string): Promise<void> {
  const url = page.url();
  // Use the original response of one local POST. Chromium can abandon a
  // streamed action after headers, even when the gateway already committed.
  const [submission, body] = await Promise.all([
    page.waitForRequest((request) => request.method() === 'POST' && request.url() === url),
    localActionReply(panel(page).getByRole('button', { name: action, exact: true })),
  ]);
  expect(submission.url()).toBe(url);
  expect(body).not.toContain(privateMessage);
}

async function checkActive(page: Page): Promise<void> {
  const form = panel(page);
  await expect(form).toHaveAttribute('aria-busy', 'false');
  await expect(form).toContainText('رزرو فعال است.');
  await expect(form).toContainText(hold.id);
  await expect(form).toContainText(hold.stockItemId);
  await expect(form).toContainText('تعداد ۳');
  for (const name of [issue, release])
    await expect(form.getByRole('button', { name })).toBeEnabled();
}

async function checkDenied(page: Page, url: string, reason: string): Promise<void> {
  await page.goto(url);
  await expect(page.getByRole('banner')).toContainText(supplier.organizationName);
  await expect(page.getByText(reason)).toBeVisible();
  await expect(inventoryLink(page)).toHaveCount(0);
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByRole('table', { name: 'موجودی کالاها در انبار' })).toHaveCount(0);
  for (const value of [
    warehouse.name,
    warehouse.id,
    productId,
    hold.stockItemId,
    hold.id,
    privateMessage,
  ]) {
    await expect(page.getByText(value)).toHaveCount(0);
  }
}

async function rejectStale(page: Page, action: string): Promise<void> {
  const form = panel(page);
  await expect(form.getByRole('alert')).toHaveCount(0);
  await submit(page, action);
  await expect(form.getByRole('alert')).toHaveText(
    'دسترسی یا فرم رزرو معتبر نیست. صفحه را تازه کنید.',
  );
  await expect(form.getByText(hold.id)).toHaveCount(0);
  for (const name of [issue, release])
    await expect(form.getByRole('button', { name })).toHaveCount(0);
}

test('a provincial member can access an active stock hold only in the owning organization', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const fixture = inventoryGateway();
  await withPortal(fixture.gateway, async (origin, secret) => {
    const switchTo = async (target: Page, active: Membership): Promise<void> => {
      const before = fixture.membershipReads.length;
      await signInMember(context, origin, secret, fixture.select(active));
      await checkHome(target, origin, active);
      expect(fixture.membershipReads.slice(before)).toContain(active.id);
      expect(fixture.unexpected).toEqual([]);
    };

    const ownerContext = contextTagFor(secret, owner.organizationId);
    await switchTo(page, owner);
    await openWarehouse(page, ownerContext);
    await checkBalance(page, '۰', '۹');
    const warehouseUrl = page.url();
    await prepareReservation(page, '۹');
    await submit(page, reserve);
    expect(fixture.unexpected).toEqual([]);
    expect(fixture.commands).toEqual(['POST ' + reservations]);
    expect(fixture.holdReads).toEqual([hold.id]);
    await checkActive(page);
    await checkBalance(page, '۳', '۶');
    expect(fixture.stockReads.at(-1)).toBe(hold.quantity);

    // Keep independently signed lookup, reserve and release forms in the same browser session.
    const pendingLookup = await context.newPage();
    await pendingLookup.goto(warehouseUrl);
    await panel(pendingLookup).getByLabel(lookupField).fill(hold.id);
    const pendingReserve = await context.newPage();
    await pendingReserve.goto(warehouseUrl);
    await prepareReservation(pendingReserve, '۶');
    const before = fixture.stock();
    expect(before).toMatchObject({ onHandQuantity: 9, reservedQuantity: 3, availableQuantity: 6 });
    const reads = fixture.stockReads.length;
    const switched = await context.newPage();
    await switchTo(switched, supplier);
    await checkDenied(switched, warehouseUrl, invalidContext);
    await checkDenied(switched, origin + '/inventory', accessDenied);
    // A valid context for the second organization still cannot open the owner's warehouse.
    const direct = new URL(warehouseUrl);
    direct.searchParams.set('ctx', contextTagFor(secret, supplier.organizationId));
    await checkDenied(switched, direct.href, accessDenied);
    await expect(switched.getByText(invalidContext)).toHaveCount(0);
    await rejectStale(pendingLookup, lookup);
    await rejectStale(pendingReserve, reserve);
    await rejectStale(page, release);
    expect(fixture.unexpected).toEqual([]);
    expect(fixture.commands).toEqual(['POST ' + reservations]);
    expect(fixture.holdReads).toEqual([hold.id]);
    expect(fixture.stockReads).toHaveLength(reads);
    expect(fixture.stock()).toEqual(before);

    // Re-enter via fresh navigation, then read the original hold through a new signed form.
    await switchTo(switched, owner);
    await openWarehouse(switched, ownerContext);
    await checkBalance(switched, '۳', '۶');
    expect(fixture.stockReads.slice(reads)).toContain(hold.quantity);
    await panel(switched).getByLabel(lookupField).fill(hold.id);
    await submit(switched, lookup);
    await checkActive(switched);
    await checkBalance(switched, '۳', '۶');
    expect(fixture.holdReads).toEqual([hold.id, hold.id]);
    expect(fixture.commands).toEqual(['POST ' + reservations]);
    expect(fixture.unexpected).toEqual([]);
  });
});
