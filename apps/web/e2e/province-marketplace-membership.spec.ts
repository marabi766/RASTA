import { fork, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { orderPlacementMessage } from '@rasta/contracts';
import { SUBMISSION_FIELD } from '../src/lib/form-fields';
import { formatMoney, toPersianDigits } from '../src/lib/format';
import { contextTagFor } from '../src/server/context-tag';
import type { GatewayProblem } from '../src/server/gateway';
import type { CurrentUser } from '../src/server/identity';
import type { Offer, Product } from '../src/server/marketplace';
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
const productId = 'PRD_' + suffix;
const offer: Offer = {
  id: 'OFR_' + suffix,
  productId,
  supplierOrganizationId: 'ORG_' + suffix,
  unitPriceMinor: '125000',
  currency: 'IRR',
  availableQuantity: 9,
  leadTimeDays: 2,
  minimumQuantity: 2,
  version: 4,
  supplierQualification: 'QUALIFIED',
};
const product: Product = {
  id: productId,
  sku: 'SKU-FILTER-00001',
  name: 'فیلتر روغن موتور آزمایشی',
  description: null,
  category: 'لوازم یدکی',
  kind: 'GOOD',
  unit: 'عدد',
  offers: [offer],
};
const quantity = 3;
const totalAmountMinor = (BigInt(offer.unitPriceMinor) * BigInt(quantity)).toString();
const order = {
  id: 'ORD_' + suffix,
  status: 'PENDING',
  buyerOrganizationId: buyer.organizationId,
  supplierOrganizationId: offer.supplierOrganizationId,
  currency: offer.currency,
  totalAmountMinor,
  createdAt: timestamp,
  lines: [
    {
      id: 'OLN_' + suffix,
      offerId: offer.id,
      offerVersion: offer.version,
      productId,
      productName: product.name,
      unitPriceMinor: offer.unitPriceMinor,
      quantity,
      lineTotalMinor: totalAmountMinor,
      currency: offer.currency,
    },
  ],
};
const productsPath = '/v1/products';
const productPath = productsPath + '/' + product.id;
const offersPath = productPath + '/offers';
const ordersPath = '/v1/orders';
const orderPath = ordersPath + '/' + order.id;
const placeOrder = 'POST ' + ordersPath;

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const privateMessage = 'gateway-only marketplace detail';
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
function marketplaceGateway() {
  let active: Membership | undefined;
  let token: string | undefined;
  let expectedSubmission: string | undefined;
  let placed = false;
  const unexpected: string[] = [];
  const membershipReads: string[] = [];
  const commands: string[] = [];
  const searches: string[] = [];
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
      // Both memberships may read the supplier directory.
      if (path === '/v1/suppliers') {
        return list([
          {
            id: 'SUP_' + suffix,
            organizationId: offer.supplierOrganizationId,
            displayName: 'تأمین‌کنندهٔ آزمایشی',
            status: 'ACTIVE',
            capabilities: ['GOODS_SUPPLY'],
            qualifiedFor: ['GOODS_SUPPLY'],
            registeredAt: timestamp,
          },
        ]);
      }
      if (path === '/v1/assets') return list([]);
      if (path === '/v1/wallets/provider/disclosure') return respond(res, 200, { simulated: true });
      if (
        active === restricted &&
        [productsPath, productPath, offersPath, ordersPath, orderPath].includes(path)
      ) {
        denied.push(path);
        return refuse(res, 403, 'FORBIDDEN');
      }
      if (active === buyer) {
        if (path === productsPath) {
          const query = searchParams.get('q');
          if (query) searches.push(query);
          return list(!query || query === product.sku ? [product] : []);
        }
        if (path === productPath) return respond(res, 200, product);
        if (path === offersPath) return list([offer]);
        if (path === ordersPath && searchParams.get('role') === 'BUYER')
          return list(placed ? [order] : []);
        if (path === orderPath && placed) return respond(res, 200, order);
        if (path === '/v1/returns') return list([]);
      }
    } else if (active === buyer && req.method === 'POST' && path === ordersPath && !placed) {
      const key = req.headers['idempotency-key'];
      const body = await commandPayload(req);
      if (
        typeof key === 'string' &&
        key.length > 0 &&
        key === expectedSubmission &&
        isDeepStrictEqual(body, {
          lines: [{ offerId: offer.id, offerVersion: offer.version, quantity }],
        })
      ) {
        // A receipt for this exact submission only. No funding or supplier acceptance.
        const message = orderPlacementMessage(organizationId, key, body, 201, order);
        if (!message) throw new Error('Invalid placement fixture');
        const receiptProof = createHmac('sha256', token)
          .update(createHash('sha256').update(message).digest('hex'))
          .digest('base64url');
        const placementProof = createHmac('sha256', key)
          .update(JSON.stringify([placeOrder, organizationId, order.id]))
          .digest('hex');
        placed = true;
        return respond(res, 201, { ...order, placementProof, receiptProof });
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
    searches,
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
  gateway: ReturnType<typeof marketplaceGateway>['gateway'],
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
      await expect(actions.getByRole('link', { name: 'بازار', exact: true })).toHaveAttribute(
        'href',
        '/marketplace',
      );
      await expect(actions.getByRole('link', { name: 'سفارش‌ها', exact: true })).toHaveAttribute(
        'href',
        '/orders',
      );
    }
  } else {
    await expect(page.locator('a[href^="/marketplace"], a[href^="/orders"]')).toHaveCount(0);
  }
}

async function search(page: Page, origin: string): Promise<void> {
  await page.goto(origin + '/search');
  await page.getByRole('main').getByRole('searchbox').fill(product.sku);
}

async function findOffer(page: Page, buyerContext: string): Promise<void> {
  await page
    .getByRole('navigation', { name: 'ناوبری اصلی' })
    .getByRole('link', { name: 'بازار', exact: true })
    .click();
  const filters = page.getByRole('form', { name: 'جست‌وجوی کالا و خدمت' });
  await filters.getByRole('searchbox', { name: 'جست‌وجو', exact: true }).fill(product.sku);
  await filters.getByLabel('تعداد درخواستی (اختیاری)').fill(toPersianDigits(String(quantity)));
  await filters.getByRole('button', { name: 'جست‌وجو' }).click();
  await page.waitForURL((url) => url.searchParams.get('q') === product.sku);
  await page.getByRole('link', { name: product.name }).click();
  await expect(page.getByRole('heading', { name: product.name })).toBeVisible();
  const selected = new URL(page.url());
  expect(selected.pathname).toBe('/marketplace/' + product.id);
  expect(selected.searchParams.get('ctx')).toBe(buyerContext);
  expect(selected.searchParams.get('quantity')).toBe(String(quantity));
}

function orderForm(page: Page): Locator {
  return page.getByRole('form', { name: 'ثبت سفارش' });
}

async function prepareOrder(page: Page): Promise<string> {
  const form = orderForm(page);
  await expect(form).toBeVisible();
  await form.locator('select[name="offerId"]').selectOption(offer.id);
  await form.locator('input[name="quantity"]').fill(toPersianDigits(String(quantity)));
  await expect(form).toContainText(
    'موجودی اعلام‌شده: ' + toPersianDigits(String(offer.availableQuantity)),
  );
  await expect(form).toContainText('جمع برآوردی: ' + formatMoney(totalAmountMinor));
  await expect(form).toContainText('به بانک واقعی وصل نیست');
  await expect(form.getByRole('button', { name: 'ثبت سفارش' })).toBeEnabled();
  return form.locator('input[name="' + SUBMISSION_FIELD + '"]').inputValue();
}

async function checkPendingOrder(page: Page): Promise<void> {
  const main = page.getByRole('main');
  await expect(main).toContainText(order.id);
  await expect(main).toContainText(product.name);
  await expect(main).toContainText(formatMoney(totalAmountMinor));
  await expect(main).toContainText('در انتظار نگه‌داشت وجه');
}

async function checkPrivate(page: Page): Promise<void> {
  await expect(orderForm(page)).toHaveCount(0);
  for (const value of [
    buyer.organizationName,
    product.name,
    offer.id,
    order.id,
    formatMoney(offer.unitPriceMinor),
    formatMoney(totalAmountMinor),
    'سفارش ثبت شد.',
    privateMessage,
  ]) {
    await expect(page.locator('body')).not.toContainText(value);
  }
}

async function rejectStale(page: Page): Promise<void> {
  const form = orderForm(page);
  const url = page.url();
  await expect(form.getByRole('alert')).toHaveCount(0);
  const [submission] = await Promise.all([
    page.waitForRequest((request) => request.method() === 'POST' && request.url() === url),
    form.getByRole('button', { name: 'ثبت سفارش' }).click(),
  ]);
  expect((await submission.response())?.status()).toBe(200);
  await expect(form.getByRole('alert')).toHaveText(
    'این درخواست معتبر شناخته نشد. صفحه را تازه کنید و دوباره تلاش کنید.',
  );
  await expect(page.getByRole('main')).not.toContainText('سفارش ثبت شد');
}

test('a provincial buyer can search and order stocked parts only in the purchasing membership', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const fixture = marketplaceGateway();
  await withPortal(fixture.gateway, async (origin, secret) => {
    const switchTo = async (target: Page, active: Membership): Promise<void> => {
      const before = fixture.membershipReads.length;
      await signInMember(context, origin, secret, fixture.select(active));
      await checkHome(target, origin, active);
      expect(fixture.membershipReads.slice(before)).toContain(active.id);
      expect(fixture.unexpected).toEqual([]);
    };

    const buyerContext = contextTagFor(secret, buyer.organizationId);
    await switchTo(page, buyer);
    await search(page, origin);
    await expect(
      page.getByRole('main').locator('a[href="/marketplace/' + product.id + '"]'),
    ).toContainText(product.name);
    await findOffer(page, buyerContext);
    expect(fixture.searches).toContain(product.sku);
    expect(fixture.unexpected).toEqual([]);
    const comparison = page.url();
    const submission = await prepareOrder(page);
    fixture.expectSubmission(submission);
    expect(fixture.commands).toEqual([]);
    await orderForm(page).getByRole('button', { name: 'ثبت سفارش' }).click();
    await expect(page).toHaveURL((url) => url.pathname === '/orders/' + order.id);
    await expect(page.getByRole('main')).toContainText('سفارش ثبت شد.');
    const receipt = new URL(page.url());
    expect(receipt.searchParams.get('ctx')).toBe(buyerContext);
    await checkPendingOrder(page);
    expect(fixture.commands).toEqual([placeOrder]);
    expect(fixture.unexpected).toEqual([]);

    // A distinct, unsubmitted form rules out replay protection as the reason for refusal.
    await page.goto(comparison);
    const stale = await prepareOrder(page);
    expect(stale.length > 0 && stale !== submission).toBe(true);
    const switched = await context.newPage();
    await switchTo(switched, restricted);
    await search(switched, origin);
    await expect(switched.getByText('نتیجه‌ای پیدا نشد')).toBeVisible();
    await expect(switched.locator('a[href^="/marketplace"], a[href^="/orders"]')).toHaveCount(0);
    await checkPrivate(switched);
    for (const tagged of [comparison, receipt.href]) {
      await switched.goto(tagged);
      await expect(switched.getByRole('main')).toContainText(
        'این پیوند برای سازمان فعلی معتبر نیست.',
      );
      await checkPrivate(switched);
    }
    expect(fixture.denied).toEqual([]);

    for (const path of [
      '/marketplace',
      '/marketplace/' + product.id,
      '/orders',
      '/orders/' + order.id,
    ]) {
      await switched.goto(origin + path);
      await expect(
        switched.getByRole('main').getByText('دسترسی ندارید', { exact: true }),
      ).toBeVisible();
      await checkPrivate(switched);
    }
    expect(fixture.denied).toEqual(
      expect.arrayContaining([productsPath, productPath, offersPath, ordersPath, orderPath]),
    );
    await rejectStale(page);
    expect(fixture.commands).toEqual([placeOrder]);
    expect(fixture.unexpected).toEqual([]);

    await switchTo(switched, buyer);
    await switched.goto(origin + '/orders/' + order.id);
    await checkPendingOrder(switched);
    await switched.goto(comparison);
    await prepareOrder(switched);
    expect(fixture.commands).toEqual([placeOrder]);
    expect(fixture.unexpected).toEqual([]);
  });
});
