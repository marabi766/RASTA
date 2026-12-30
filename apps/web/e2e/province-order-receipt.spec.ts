import { fork, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { SUBMISSION_FIELD } from '../src/lib/form-fields';
import { formatMoney } from '../src/lib/format';
import { contextTagFor } from '../src/server/context-tag';
import type { GatewayProblem } from '../src/server/gateway';
import type { CurrentUser } from '../src/server/identity';
import type { OrderDetail } from '../src/server/orders';
import { COMPLETED_ORDER, ORDER_ID } from '../src/test/return-fixtures';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type Locator, type Page } from './expect';
import { listenOnLoopback } from './fixtures/loopback-http';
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
const buyer = {
  id: 'MBR_' + '1'.repeat(26),
  organizationId: 'ORG_' + '1'.repeat(26),
  organizationName: 'شرکت خریدار آزمایشی',
  roles: ['PROCUREMENT_USER'],
  status: 'ACTIVE',
};
const restricted = {
  id: 'MBR_' + '2'.repeat(26),
  organizationId: 'ORG_' + '2'.repeat(26),
  organizationName: 'شرکت ناوگان آزمایشی',
  roles: ['FLEET_MANAGER'],
  status: 'ACTIVE',
};
const memberships = [buyer, restricted];
type Membership = (typeof memberships)[number];

const timestamp = '2026-09-20T08:00:00.000Z';
const ordersPath = '/v1/orders';
const detailPath = '/orders/' + ORDER_ID;
const orderPath = '/v1' + detailPath;
const confirmPath = orderPath + '/confirm-receipt';
const pending = 'AWAITING_RECEIPT_CONFIRMATION';
const waybill = 'WB-PRIVATE-47829';
const delivered: OrderDetail = {
  ...COMPLETED_ORDER,
  buyerOrganizationId: buyer.organizationId,
  supplierOrganizationId: 'ORG_' + suffix,
  lines: COMPLETED_ORDER.lines.map((line, index) => ({
    ...line,
    productName: index === 0 ? 'فیلتر روغن نمونه' : 'فیلتر هوای نمونه',
  })),
  status: pending,
  trackingReference: waybill,
  receiptConfirmedAt: null,
  completedAt: null,
  availableActions: ['CONFIRM_RECEIPT'],
};

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const privateMessage = 'gateway-only receipt detail';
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
function receiptGateway() {
  let active: Membership | undefined;
  let token: string | undefined;
  let expectedSubmission: string | undefined;
  let order = structuredClone(delivered);
  const unexpected: string[] = [];
  const membershipReads: string[] = [];
  const commands: string[] = [];
  let disclosures = 0;
  const denied: string[] = [];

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
        if (active === buyer) disclosures++;
        return respond(res, 200, { simulated: true });
      }
      if (active === restricted && [ordersPath, orderPath].includes(path)) {
        denied.push(path);
        return refuse(res, 403, 'FORBIDDEN');
      }
      if (active === buyer) {
        if (path === '/v1/returns') return list([]);
        if (
          path === ordersPath &&
          searchParams.get('role') === 'BUYER' &&
          searchParams.get('status') === pending
        )
          return list(order.status === pending ? [order] : []);
        if (path === orderPath) return respond(res, 200, order);
      }
    } else if (
      active === buyer &&
      req.method === 'POST' &&
      path === confirmPath &&
      !searchParams.size &&
      order.status === pending &&
      disclosures > 0
    ) {
      const key = req.headers['idempotency-key'];
      if (
        typeof key === 'string' &&
        key.length > 0 &&
        key === expectedSubmission &&
        isDeepStrictEqual(await commandPayload(req), {})
      ) {
        // A receipt proof binds organization, user, order, action and submission. No settlement.
        order = {
          ...order,
          status: 'RECEIPT_CONFIRMED',
          receiptConfirmedAt: COMPLETED_ORDER.receiptConfirmedAt,
          availableActions: [],
        };
        const commandProof = createHmac('sha256', key)
          .update(
            JSON.stringify([
              'POST /v1/orders/:id/confirm-receipt',
              organizationId,
              'USER',
              person.id,
              null,
              ORDER_ID,
              order.buyerOrganizationId,
              order.supplierOrganizationId,
              order.status,
              null,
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
    currentOrder: () => order,
    denied,
    expectSubmission(id: string): void {
      expectedSubmission = id;
      disclosures = 0;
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
  gateway: ReturnType<typeof receiptGateway>['gateway'],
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
          modules: ['parts'],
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
    page.getByText(active === buyer ? restricted.organizationName : buyer.organizationName),
  ).toHaveCount(0);
  await expect(page.locator('[aria-labelledby="roles"] li')).toHaveText([
    active === buyer ? 'کاربر تدارکات' : 'مدیر ناوگان',
  ]);
  if (active === buyer) {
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
    await expect(page.locator('a[href^="/orders"]')).toHaveCount(0);
  }
}

const receipt = { name: 'تأیید دریافت', exact: true };
const success = 'دریافت تأیید شد.';
function receiptForm(page: Page): Locator {
  return page.getByRole('form', receipt);
}

async function prepareReceipt(page: Page, queue: string): Promise<string> {
  const main = page.getByRole('main');
  const shortcut = main.getByRole('link', {
    name: 'سفارش‌های در انتظار تأیید دریافت',
    exact: true,
  });
  await expect(shortcut).toHaveAttribute('href', queue);
  await shortcut.click();
  await expect(
    main
      .getByRole('navigation', { name: 'سمت سفارش' })
      .getByRole('link', { name: 'سفارش‌هایی که ثبت کرده‌ایم', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await expect(
    main.getByRole('link', { name: 'در انتظار تأیید دریافت از سوی خریدار', exact: true }),
  ).toHaveAttribute('aria-current', 'true');
  const row = main.locator('a[id="order-' + ORDER_ID + '"]');
  await expect(row).toContainText(ORDER_ID);
  await expect(row).toHaveAttribute('href', detailPath + new URL(page.url()).search);
  await row.click();
  await expect(main).toContainText(
    'فروشنده تحویل را ثبت کرده است. فقط پس از دریافت و بررسی اقلام، دریافت را تأیید کنید.',
  );
  await expect(main).toContainText(waybill);
  for (const line of delivered.lines) await expect(main).toContainText(line.productName);
  await expect(main).toContainText(formatMoney(delivered.totalAmountMinor));
  await expect(page.getByText('حالت نمایشی', { exact: true })).toBeVisible();
  await expect(main.getByRole('form', { name: 'ثبت تحویل' })).toHaveCount(0);
  const form = receiptForm(page);
  await expect(form).toHaveAttribute('data-ready', 'true', { timeout: 15_000 });
  await expect(form).toContainText('اجازهٔ تسویه با فروشنده');
  const acknowledge = form.getByRole('checkbox', { name: 'می‌دانم این اقدام بازگشت‌پذیر نیست.' });
  await expect(acknowledge).not.toBeChecked();
  await expect(acknowledge).toHaveJSProperty('required', true);
  await acknowledge.check();
  return form.locator('input[name="' + SUBMISSION_FIELD + '"]').inputValue();
}

async function checkPrivate(page: Page): Promise<void> {
  await expect(receiptForm(page)).toHaveCount(0);
  const privateDetails = [
    waybill,
    ...delivered.lines.map((line) => line.productName),
    delivered.totalAmountMinor,
    privateMessage,
  ];
  for (const value of [
    buyer.organizationName,
    ORDER_ID,
    ...privateDetails,
    formatMoney(delivered.totalAmountMinor),
    success,
  ]) {
    await expect(page.locator('body')).not.toContainText(value);
  }
  // Also catch order data serialized into hidden inputs or the Next.js response payload.
  const leaked = await page.evaluate((markers) => {
    const html = document.documentElement.outerHTML;
    return markers.some((marker) => html.includes(marker));
  }, privateDetails);
  expect(leaked).toBe(false);
}

async function rejectStale(page: Page): Promise<void> {
  const form = receiptForm(page);
  const url = page.url();
  await expect(form.getByRole('alert')).toHaveCount(0);
  const [submission] = await Promise.all([
    page.waitForRequest((request) => request.method() === 'POST' && request.url() === url),
    form.getByRole('button', receipt).click(),
  ]);
  expect((await submission.response())?.status()).toBe(200);
  await expect(form.getByRole('alert')).toHaveText(
    'این درخواست معتبر شناخته نشد. صفحه را تازه کنید و دوباره تلاش کنید.',
  );
  await expect(page.getByRole('main')).not.toContainText(success);
  expect(new URL(page.url()).searchParams.has('flash')).toBe(false);
}

test('only the active provincial buyer can confirm a delivered order after switching memberships', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const originalMemberships = structuredClone(memberships);
  const fixture = receiptGateway();
  await withPortal(fixture.gateway, async (origin, secret) => {
    const switchTo = async (target: Page, active: Membership): Promise<void> => {
      const before = fixture.membershipReads.length;
      await signInMember(context, origin, secret, fixture.select(active));
      await checkHome(target, origin, active);
      expect(fixture.membershipReads.slice(before)).toContain(active.id);
      expect(fixture.unexpected).toEqual([]);
    };

    const queue =
      '/orders?role=BUYER&status=' +
      pending +
      '&ctx=' +
      contextTagFor(secret, buyer.organizationId);
    await switchTo(page, buyer);
    const stale = await prepareReceipt(page, queue);
    const detail = page.url();

    // Keep the checked buyer form in its original tab while the shared session changes.
    const switched = await context.newPage();
    await switchTo(switched, restricted);
    for (const tagged of [origin + queue, detail]) {
      await switched.goto(tagged);
      await expect(switched.getByRole('main')).toContainText(
        'این پیوند برای سازمان فعلی معتبر نیست.',
      );
      await checkPrivate(switched);
    }
    expect(fixture.denied).toEqual([]);

    for (const path of ['/orders', detailPath]) {
      await switched.goto(origin + path);
      await expect(
        switched.getByRole('main').getByText('دسترسی ندارید', { exact: true }),
      ).toBeVisible();
      await checkPrivate(switched);
    }
    expect(fixture.denied).toEqual([ordersPath, orderPath]);
    await rejectStale(page);
    expect(fixture.commands).toEqual([]);
    expect(fixture.currentOrder()).toEqual(delivered);
    expect(fixture.unexpected).toEqual([]);

    await switchTo(switched, buyer);
    const fresh = await prepareReceipt(switched, queue);
    expect(stale.length > 0 && fresh.length > 0 && stale !== fresh).toBe(true);
    fixture.expectSubmission(fresh);
    await receiptForm(switched).getByRole('button', receipt).click();
    await switched.waitForURL(
      (url) => url.pathname === detailPath && url.searchParams.has('flash'),
      { waitUntil: 'commit' },
    );
    await expect(switched.getByText(success, { exact: true })).toBeVisible();
    await switched.reload();
    await expect(switched.getByRole('main')).toContainText('تأیید دریافت به‌معنای تسویه نیست');
    await expect(receiptForm(switched)).toHaveCount(0);
    await switched.goto(origin + queue);
    await expect(switched.getByText('سفارشی با این وضعیت پیدا نشد', { exact: true })).toBeVisible();
    await expect(switched.locator('a[id="order-' + ORDER_ID + '"]')).toHaveCount(0);

    await switchTo(switched, restricted);
    await switchTo(switched, buyer);
    expect(memberships).toEqual(originalMemberships);
    expect(fixture.commands).toEqual(['POST ' + confirmPath]);
    expect(fixture.currentOrder()).toEqual({
      ...delivered,
      status: 'RECEIPT_CONFIRMED',
      receiptConfirmedAt: COMPLETED_ORDER.receiptConfirmedAt,
      completedAt: null,
      availableActions: [],
    });
    expect(fixture.unexpected).toEqual([]);
  });
});
