import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { expectNotDisclosed } from '@rasta/testing';
import { SUBMISSION_FIELD } from '../src/lib/form-fields';
import { formatMoney, toPersianDigits } from '../src/lib/format';
import type { GatewayProblem } from '../src/server/gateway';
import type { CurrentUser } from '../src/server/identity';
import type { SellerOffer, SellerProduct } from '../src/server/seller-offers';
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
const seller = {
  id: 'MBR_' + '2'.repeat(26),
  organizationId: 'ORG_' + '2'.repeat(26),
  organizationName: 'شرکت فروشنده آزمایشی',
  roles: ['SUPPLIER'],
  status: 'ACTIVE',
};
const memberships = [buyer, seller];
type Membership = (typeof memberships)[number];

const timestamp = '2026-09-20T08:00:00.000Z';
const product: SellerProduct = {
  id: 'PRD_' + suffix,
  sku: 'TEST-PRIVATE-27',
  name: 'فیلتر آزمایشی پیش‌نویس',
  status: 'ACTIVE',
};
const original: SellerOffer = {
  id: 'OFR_' + suffix,
  productId: product.id,
  supplierOrganizationId: seller.organizationId,
  status: 'DRAFT',
  revision: timestamp,
  version: 4,
  unitPriceMinor: '1250730',
  currency: 'IRR',
  availableQuantity: 9,
  minimumQuantity: 2,
  leadTimeDays: 3,
};
const editedPrice = '1379450';
const stalePrice = '1913280';
const offersPath = '/v1/offers';
const updatePath = offersPath + '/' + original.id;
const editCommand = 'PATCH ' + updatePath;
const offersHref = '/marketplace/offers';
const newProductHref = '/marketplace/products/new';
const savedMessage = 'درخواست شما ثبت شد';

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

interface SellerFixture {
  gateway: ReturnType<typeof listenOnLoopback>;
  select(membership: Membership): Parameters<typeof signInMember>[3];
  expectSubmission(id: string): void;
  commands: string[];
  membershipReads: string[];
  offerReads: string[];
  unexpected: string[];
}

// Both grants remain in the token. Every read and command must use the active membership.
function sellerGateway(): SellerFixture {
  let active: Membership | undefined;
  let token: string | undefined;
  let expectedSubmission: string | undefined;
  let current = original;
  const offerReads: string[] = [];
  const unexpected: string[] = [];
  const membershipReads: string[] = [];
  const commands: string[] = [];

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
    const { pathname: path } = new URL(req.url ?? '/', 'http://127.0.0.1');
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
      if (path === '/v1/wallets/provider/disclosure') return respond(res, 200, { simulated: true });
      if (path === '/v1/suppliers' || path === '/v1/assets' || path === '/v1/returns')
        return list([]);
      if (path === offersPath) {
        offerReads.push(active.id);
        if (active === seller) {
          return respond(res, 200, { items: [current], products: [product], nextCursor: null });
        }
      }
    } else if (
      active === seller &&
      req.method === 'PATCH' &&
      path === updatePath &&
      current === original
    ) {
      const key = req.headers['idempotency-key'];
      if (
        typeof key === 'string' &&
        key.length > 0 &&
        key === expectedSubmission &&
        isDeepStrictEqual(await commandPayload(req), {
          unitPriceMinor: editedPrice,
          expectedRevision: original.revision,
          expectedVersion: original.version,
        })
      ) {
        current = {
          ...original,
          unitPriceMinor: editedPrice,
          revision: '2026-09-20T08:00:01.000Z',
          version: original.version + 1,
        };
        return respond(res, 200, current);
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
    offerReads,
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
  gateway: ReturnType<typeof listenOnLoopback>,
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
    page.getByText(active === buyer ? seller.organizationName : buyer.organizationName),
  ).toHaveCount(0);
  await expect(page.locator('[aria-labelledby="roles"] li')).toHaveText([
    active === buyer ? 'کاربر تدارکات' : 'تأمین‌کننده',
  ]);
  const navigation = page.getByRole('navigation', { name: 'ناوبری اصلی' });
  const shortcuts = page.locator('[aria-labelledby="home-shortcuts"]');
  if (active === seller) {
    for (const links of [navigation, shortcuts]) {
      await expect(links.locator('a[href="' + offersHref + '"]')).toContainText(
        'پیشنهادهای فروش سازمان',
      );
    }
    await expect(navigation.locator('a[href="' + newProductHref + '"]')).toContainText(
      'ثبت کالا یا خدمت جدید',
    );
  } else {
    await expect(navigation.locator('a[href="/marketplace"]')).toContainText('بازار');
    await expect(shortcuts.getByRole('link', { name: 'بازارگاه قطعات' })).toHaveAttribute(
      'href',
      '/marketplace',
    );
    await expect(navigation.locator('a[href="/orders"]')).toContainText('سفارش‌ها');
    await checkBuyerPage(page);
  }
}

function checkNoOffer(content: string): void {
  expectNotDisclosed(content, [
    seller.id,
    seller.organizationId,
    seller.organizationName,
    original.id,
    product.id,
    product.name,
    product.sku,
    ...[original.unitPriceMinor, editedPrice, stalePrice].flatMap((amount) => [
      new RegExp('\\b' + amount + '\\b'),
      toPersianDigits(amount),
      formatMoney(amount),
    ]),
    privateMessage,
    savedMessage,
  ]);
}

async function checkBuyerPage(page: Page): Promise<void> {
  await expect(page.getByRole('banner')).toContainText(buyer.organizationName);
  await expect(
    page.locator('a[href^="' + offersHref + '"], a[href^="' + newProductHref + '"]'),
  ).toHaveCount(0);
  await expect(page.locator('input[name="unitPriceMinor"]')).toHaveCount(0);
  await expect(page.getByText('ویرایش پیشنهاد')).toHaveCount(0);
  checkNoOffer(await page.content());
}

async function checkDenied(page: Page, response: Awaited<ReturnType<Page['goto']>>): Promise<void> {
  if (!response) throw new Error('Missing seller page response');
  checkNoOffer(await response.text());
  await expect(page.getByRole('main')).toContainText('دسترسی ندارید');
  await checkBuyerPage(page);
}

async function openDraft(page: Page, expectedPrice: string): Promise<Locator> {
  const row = page.getByRole('row').filter({ hasText: original.id });
  await expect(row).toContainText(product.name);
  await expect(row).toContainText('پیش‌نویس');
  await expect(row).toContainText(formatMoney(expectedPrice));
  await row.getByText('ویرایش پیشنهاد').click();
  const form = row.locator('form');
  const price = form.locator('input[name="unitPriceMinor"]');
  await expect(price).toBeEditable();
  await expect(price).toHaveValue(toPersianDigits(expectedPrice));
  await expect(form.locator('input[name="availableQuantity"]')).toHaveValue(
    toPersianDigits(String(original.availableQuantity)),
  );
  await expect(form.locator('input[name="leadTimeDays"]')).toHaveValue(
    toPersianDigits(String(original.leadTimeDays)),
  );
  return form;
}

async function prepareEdit(form: Locator, price: string): Promise<string> {
  await form.locator('input[name="unitPriceMinor"]').fill(toPersianDigits(price));
  await expect(saveButton(form)).toBeEnabled();
  const id = await form.locator('input[name="' + SUBMISSION_FIELD + '"]').inputValue();
  expect(id.length).toBeGreaterThan(0);
  return id;
}

function saveButton(form: Locator): Locator {
  return form.getByRole('button', { name: 'ذخیره تغییرات' });
}

async function rejectStale(page: Page, form: Locator): Promise<void> {
  await page.bringToFront();
  const url = page.url();
  await expect(form.getByRole('alert')).toHaveCount(0);
  // The old tab already displayed the seller's offer. Inspect the new response separately.
  await Promise.all([
    page
      .waitForRequest((request) => request.method() === 'POST' && request.url() === url)
      .then(async (submission) => {
        const response = await submission.response();
        if (!response) throw new Error('Missing response to the stale edit');
        expect(response.status()).toBe(200);
        const body = await response.text();
        expect(body.length).toBeGreaterThan(0);
        checkNoOffer(body);
      }),
    saveButton(form).click(),
  ]);
  await expect(
    form.getByRole('alert').getByText('صفحه را تازه کنید و دوباره تلاش کنید.', { exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(url);
  await expect(page.getByRole('main')).not.toContainText(savedMessage);
}

test('provincial offer edits follow the active membership across tabs for the same subject', async ({
  page,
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
    const openFromHome = async (): Promise<void> => {
      await page
        .locator('[aria-labelledby="home-shortcuts"]')
        .getByRole('link', { name: 'پیشنهادهای فروش سازمان' })
        .click();
    };

    await switchTo(page, seller);
    await openFromHome();
    const form = await openDraft(page, original.unitPriceMinor);
    const submission = await prepareEdit(form, editedPrice);
    fixture.expectSubmission(submission);
    await saveButton(form).click();
    await expect(page.getByRole('main')).toContainText(savedMessage);
    const savedUrl = page.url();
    expect(new URL(savedUrl).searchParams.has('saved')).toBe(true);
    expect(fixture.commands).toEqual([editCommand]);
    expect(fixture.unexpected).toEqual([]);

    // A fresh submission prevents an idempotency replay from masking a stale write.
    await page.goto(origin + offersHref);
    const stale = await openDraft(page, editedPrice);
    expect((await prepareEdit(stale, stalePrice)) === submission).toBe(false);
    const reads = fixture.offerReads.length;
    expect(reads).toBeGreaterThan(0);
    const otherTab = await context.newPage();
    await switchTo(otherTab, buyer);
    for (const url of [origin + offersHref, savedUrl]) {
      await checkDenied(otherTab, await otherTab.goto(url));
    }
    await rejectStale(page, stale);
    await checkDenied(page, await page.reload());
    expect(fixture.offerReads).toHaveLength(reads);
    expect(fixture.commands).toEqual([editCommand]);
    expect(fixture.unexpected).toEqual([]);

    await switchTo(page, seller);
    await openFromHome();
    const restored = await openDraft(page, editedPrice);
    await expect(saveButton(restored)).toBeVisible();
    expect(fixture.offerReads.length).toBeGreaterThan(reads);
    expect(fixture.commands).toEqual([editCommand]);
    expect(fixture.unexpected).toEqual([]);
  });
});
