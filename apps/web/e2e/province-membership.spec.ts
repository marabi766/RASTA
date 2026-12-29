import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import type { GatewayProblem } from '../src/server/gateway';
import type { CurrentUser } from '../src/server/identity';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type Locator, type Page } from './expect';
import { listenOnLoopback } from './fixtures/loopback-http';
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
const buyer = {
  id: randomUUID(),
  organizationId: randomUUID(),
  organizationName: 'شرکت خریدار آزمایشی',
  roles: ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER'],
  status: 'ACTIVE',
};
const seller = {
  id: randomUUID(),
  organizationId: randomUUID(),
  organizationName: 'شرکت فروشنده آزمایشی',
  roles: ['SUPPLIER'],
  status: 'ACTIVE',
};
const memberships = [buyer, seller];
type Membership = (typeof memberships)[number];
const reason = 'آزمون محدودیت تغییر نقش';
const elevatedRole = 'SYSTEM_ADMIN';
const timestamp = '2026-01-01T00:00:00.000Z';

// Both sign-ins carry the complete set of grants for the same subject. Only
// the active organization changes. A union of the two role sets must fail.
function actor(active: Membership): Parameters<typeof signInMember>[3] {
  return {
    subject: person.id,
    organizationId: active.organizationId,
    accessToken: actingAccessToken(active.organizationId, active.roles, {
      sub: person.id,
      rasta_uid: person.id,
      org_ids: memberships.map((m) => m.organizationId),
      org_roles: memberships.flatMap((m) => m.roles.map((role) => m.organizationId + ':' + role)),
    }),
  };
}

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const privateMessage = 'gateway-only membership detail';
function refuse(res: ServerResponse, status: number, code: string): void {
  respond(res, status, { code, message: privateMessage } satisfies GatewayProblem);
}

const maxRoleBytes = 4096;
async function rolePayload(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk) || (size += chunk.length) > maxRoleBytes) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

// The portal is real. Only its authenticated gateway boundary is simulated.
// Reject every unexpected read or write, even if the UI masks the error.
function membershipGateway() {
  const unexpected: string[] = [];
  const directories: string[] = [];
  const discoveryReads: string[] = [];
  const attempts: string[] = [];
  const keys = new Set<string>();
  let signedIn: Membership | undefined;

  function select(active: Membership): Parameters<typeof signInMember>[3] {
    signedIn = active;
    return actor(active);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const active = signedIn;
    if (
      !active ||
      req.headers['x-organization-id'] !== active.organizationId ||
      req.headers.authorization !== 'Bearer ' + actor(active).accessToken
    ) {
      unexpected.push('credential/organization mismatch');
      return refuse(res, 401, 'UNAUTHORIZED');
    }
    const { organizationId, roles } = active;
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    if (req.method === 'GET') {
      if (path === '/v1/users/me') {
        return respond(res, 200, {
          ...person,
          memberships,
          activeOrganizationId: organizationId,
          effectiveRoles: roles,
          grantableRoles: active === buyer ? ['OPERATOR'] : [],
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
      if (path === '/v1/users' && active === buyer) {
        directories.push(organizationId);
        return respond(res, 200, {
          items: [{ ...person, membershipId: active.id, roles }],
          hasMore: false,
          nextCursor: null,
        });
      }
      // The home page also reads the fleet and role-specific inboxes.
      if (path === '/v1/assets') {
        return respond(res, 200, { items: [], nextCursor: null, hasMore: false });
      }
      if (path === '/v1/returns') {
        const role = url.searchParams.get('role');
        const status = url.searchParams.get('status');
        if (
          (role === 'SUPPLIER' && status === 'REQUESTED') ||
          (active === buyer && role === 'BUYER' && status === 'RESOLVED')
        ) {
          return respond(res, 200, { items: [], nextCursor: null });
        }
      }
      if (path === '/v1/purchase-order-approvals' && active === buyer) {
        return respond(res, 200, { items: [], nextCursor: null });
      }
      if (path === '/v1/aggregations' && active === buyer) {
        discoveryReads.push(organizationId + ':aggregations');
        return respond(res, 200, { items: [], nextCursor: null });
      }
      if (path === '/v1/rfqs') {
        const side = url.searchParams.get('side');
        discoveryReads.push(organizationId + ':' + side);
        if (side === (active === buyer ? 'BUYER' : 'SUPPLIER')) {
          return respond(res, 200, { items: [], nextCursor: null });
        }
      }
    }
    if (req.method === 'POST' && active === buyer) {
      const target = memberships.find((m) => path === '/v1/memberships/' + m.id + '/roles');
      const key = req.headers['idempotency-key'];
      const body = await rolePayload(req);
      const requested =
        target === buyer
          ? [...buyer.roles, 'OPERATOR', elevatedRole]
          : [...seller.roles, 'OPERATOR'];
      if (
        target &&
        typeof key === 'string' &&
        key &&
        !keys.has(key) &&
        isDeepStrictEqual(body, { roles: requested, reason })
      ) {
        keys.add(key);
        attempts.push(target.id);
        return target === buyer
          ? refuse(res, 403, 'INSUFFICIENT_ROLE')
          : refuse(res, 404, 'NOT_FOUND');
      }
    }
    unexpected.push(req.method + ' ' + path);
    refuse(res, 403, 'FORBIDDEN');
  }

  const gateway = listenOnLoopback((req, res) => {
    void handle(req, res).catch(() => {
      unexpected.push('invalid request');
      refuse(res, 400, 'VALIDATION_ERROR');
    });
  });
  return { gateway, select, unexpected, directories, discoveryReads, attempts };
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

const buyerLink = 'استعلام‌های خرید';
const supplierLink = 'دعوت‌نامه‌های استعلام قیمت';
const adminRoles = ['مدیر سازمان', 'کاربر تدارکات'];

async function home(page: Page, origin: string, active: Membership): Promise<void> {
  await page.goto(origin);
  const admin = active === buyer;
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fa');
  const banner = page.getByRole('banner');
  await expect(banner).toContainText(active.organizationName);
  await expect(banner.getByRole('link', { name: 'تغییر حساب' })).toHaveAttribute(
    'href',
    '/auth/login?prompt=login',
  );
  await expect(
    page.getByText(admin ? seller.organizationName : buyer.organizationName),
  ).toHaveCount(0);
  await expect(page.locator('[aria-labelledby="roles"] li')).toHaveText(
    admin ? adminRoles : ['تأمین‌کننده'],
  );
  for (const actions of [
    page.getByRole('navigation', { name: 'ناوبری اصلی' }),
    page.locator('[aria-labelledby="organization-actions"]'),
  ]) {
    const link = (name: string): Locator => actions.getByRole('link', { name, exact: true });
    await expect(link('سازمان و اعضا')).toHaveAttribute('href', '/organizations');
    await expect(link('سفارش‌ها')).toHaveAttribute('href', '/orders');
    await expect(link('بازار')).toHaveAttribute('href', '/marketplace');
    if (admin) {
      await expect(link('نیازهای تدارکات')).toHaveAttribute('href', '/procurement/demands');
      await expect(link('تجمیع نیازهای خرید')).toHaveAttribute('href', '/procurement/discovery');
    } else {
      await expect(link('نیازهای تدارکات')).toHaveCount(0);
      await expect(link('تجمیع نیازهای خرید')).toHaveCount(0);
    }
    await expect(link(admin ? supplierLink : buyerLink)).toHaveCount(0);
    await expect(link(admin ? buyerLink : supplierLink)).toBeVisible();
  }
}

async function exerciseDiscovery(
  page: Page,
  active: Membership,
  discoveryReads: string[],
): Promise<string> {
  const admin = active === buyer;
  const before = discoveryReads.length;
  const actions = page.locator('[aria-labelledby="organization-actions"]');
  await actions.getByRole('link', { name: admin ? buyerLink : supplierLink, exact: true }).click();
  await expect(
    page.getByText(
      admin ? 'برای سازمان فعال استعلامی یافت نشد.' : 'دعوت‌نامه‌ای برای سازمان فعال یافت نشد.',
      { exact: true },
    ),
  ).toBeVisible();
  const permitted = [active.organizationId + (admin ? ':BUYER' : ':SUPPLIER')];
  expect(discoveryReads.slice(before)).toEqual(permitted);

  const denied = new URL(page.url());
  const ctx = denied.searchParams.get('ctx');
  if (!ctx) throw new Error('Missing organization context');
  expect(denied.searchParams.get('view')).toBe(admin ? 'buyer' : 'supplier');
  if (admin) {
    const groups = page
      .getByRole('navigation', { name: 'بخش تدارکات' })
      .getByRole('link', { name: 'خریدهای تجمیعی', exact: true });
    const href = '/procurement/discovery?view=aggregations&ctx=' + ctx;
    await expect(groups).toHaveAttribute('href', href);
    // Use the same direct navigation for the permitted and forbidden group view.
    await page.goto(new URL(href, denied).href);
    await expect(
      page.getByText('برای سازمان فعال پنجره تجمیعی یافت نشد.', { exact: true }),
    ).toBeVisible();
    permitted.push(active.organizationId + ':aggregations');
    expect(discoveryReads.slice(before)).toEqual(permitted);
  }
  // Keep the valid organization context. Change only the requested view.
  for (const view of admin ? ['supplier'] : ['buyer', 'aggregations']) {
    denied.searchParams.set('view', view);
    // Next can stream the shell with HTTP 200 before notFound() is rendered.
    await page.goto(denied.href);
    await expect(page.getByRole('heading', { name: '404', level: 1 })).toBeVisible();
    expect(discoveryReads.slice(before)).toEqual(permitted);
  }
  return ctx;
}

async function checkProfile(page: Page, active: Membership): Promise<void> {
  await expect(page.getByRole('banner')).toContainText(active.organizationName);
  await expect(page.locator('input[name="organizationId"]')).toHaveValue(active.organizationId);
  await expect(page.locator('input[name="name"]')).toHaveValue(active.organizationName);
}

async function management(page: Page, origin: string): Promise<Locator> {
  await page.goto(origin + '/organizations');
  await expect(page.getByRole('heading', { name: 'سازمان و اعضا', exact: true })).toBeVisible();
  await checkProfile(page, buyer);
  const members = page.locator('[aria-labelledby="members"]');
  await expect(members).toContainText('کاربر آزمایشی');
  await expect(members).toContainText('نقش‌های کنونی: ' + adminRoles.join('، '));
  const form = members.locator('form').filter({ has: page.locator('input[name="roles"]') });
  await expect(form.locator('input[name="membershipId"]')).toHaveValue(buyer.id);
  await expect(form.getByRole('checkbox')).toHaveCount(1);
  await expect(form.getByRole('checkbox', { name: 'اپراتور' })).not.toBeChecked();
  await expect(form.locator('input[value="' + elevatedRole + '"]')).toHaveCount(0);
  return form;
}

async function submitRoles(form: Locator, target: Membership): Promise<void> {
  await form.getByLabel('دلیل تغییر').fill(reason);
  await form.getByRole('checkbox', { name: 'اپراتور' }).check();
  if (target === buyer) {
    await form.evaluate((node, role) => {
      const extra = document.createElement('input');
      extra.type = 'hidden';
      extra.name = 'roles';
      extra.value = role;
      node.append(extra);
    }, elevatedRole);
  } else {
    // A grantable role, but on a membership the active organization does not own.
    await form.evaluate((node, foreign) => {
      const input = node.querySelector<HTMLInputElement>('input[name="membershipId"]');
      const locked = node.querySelectorAll<HTMLInputElement>('input[type="hidden"][name="roles"]');
      if (!input || !locked[0] || !foreign.roles[0]) throw new Error('Missing membership fields');
      input.value = foreign.id;
      locked[0].value = foreign.roles[0];
      locked[1]?.remove();
    }, target);
  }
  await form.getByRole('button', { name: 'ذخیرهٔ نقش‌ها' }).click();
}

test.use({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });

test('one provincial member keeps separate management and RFQ rights across organizations', async ({
  context,
  page,
}) => {
  test.setTimeout(90_000);
  const { gateway, select, unexpected, directories, discoveryReads, attempts } =
    membershipGateway();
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
          modules: ['parts', 'procurement', 'rfq'],
        }),
      },
    });
    const url = await launch(child);
    const signIn = (active: Membership): Promise<void> =>
      signInMember(context, url, secret, select(active));
    await signIn(buyer);
    await home(page, url, buyer);
    const buyerContext = await exerciseDiscovery(page, buyer, discoveryReads);

    const adminForm = await management(page, url);
    await submitRoles(adminForm, buyer);
    await expect(adminForm).toContainText('این تغییر نقش در اختیار شما نیست.');
    await expect(page.getByText(privateMessage)).toHaveCount(0);
    expect(attempts).toEqual([buyer.id]);

    const foreignForm = await management(page, url);
    await submitRoles(foreignForm, seller);
    await expect(foreignForm).toContainText('این عضویت دیگر وجود ندارد.');
    await expect(page.getByText(privateMessage)).toHaveCount(0);
    expect(attempts).toEqual([buyer.id, seller.id]);

    // A second tab signs in to the other organization. The first tab's form
    // must be refused by the portal before any request reaches the gateway.
    const stale = await management(page, url);
    const before = directories.length;
    const second = await context.newPage();
    await signIn(seller);
    await home(second, url, seller);
    const ctx = await exerciseDiscovery(second, seller, discoveryReads);
    expect(ctx).not.toBe(buyerContext);
    const query = new URLSearchParams({ ctx, role: 'ORGANIZATION_ADMIN' });
    await second.goto(url + '/organizations?' + query);
    await expect(second.getByRole('heading', { name: 'سازمان من', exact: true })).toBeVisible();
    await checkProfile(second, seller);
    await expect(second.locator('#members, input[name="membershipId"]')).toHaveCount(0);
    await submitRoles(stale, buyer);
    await expect(stale).toContainText('این درخواست معتبر شناخته نشد.');
    expect(directories).toHaveLength(before);

    await home(second, url, seller);
    await signIn(buyer);
    await home(page, url, buyer);
    await management(page, url);
    expect(directories.slice(before)).toEqual([buyer.organizationId]);
    expect(attempts).toEqual([buyer.id, seller.id]);
    expect(unexpected).toEqual([]);
  } finally {
    if (child?.connected) child.disconnect();
    gateway.close();
    gateway.closeAllConnections();
  }
});
