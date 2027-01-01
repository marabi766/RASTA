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
import { isHomeReceiptQueue } from './fixtures/province-receipt-queue';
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
type Account = { person: typeof person; memberships: Membership[] };
type DiscoveryRead = { organizationId: string; membershipId: string; view: string | null };
const reason = 'آزمون محدودیت تغییر نقش';
const elevatedRole = 'SYSTEM_ADMIN';
const ordinaryRoles = ['OPERATOR', 'PROCUREMENT_USER'];
const timestamp = '2026-01-01T00:00:00.000Z';

// Each sign-in carries both organizations' grants for exactly one subject.
// A union of the two role sets must fail.
function actor(
  active: Membership,
  { person, memberships }: Account,
): Parameters<typeof signInMember>[3] {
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
function membershipGateway(member?: Account) {
  const accounts: Account[] = [{ person, memberships }];
  if (member) accounts.push(member);
  const operator = member?.memberships.find((m) => m.organizationId === buyer.organizationId);
  const unexpected: string[] = [];
  const directories: string[] = [];
  const discoveryReads: DiscoveryRead[] = [];
  const attempts: string[] = [];
  const keys = new Set<string>();
  const sessions = new Map<
    string,
    {
      authorization: string;
      account: Account;
      active: Membership;
      roles: string[];
    }
  >();

  function select(active: Membership): Parameters<typeof signInMember>[3] {
    const account = accounts.find((entry) => entry.memberships.includes(active));
    if (!account) throw new Error('Unknown fixture membership');
    const session = actor(active, account);
    // The directory changes immediately. Existing tokens keep their old grants
    // until the affected person signs in again.
    sessions.set(session.subject, {
      authorization: 'Bearer ' + session.accessToken,
      account,
      active,
      roles: [...active.roles],
    });
    return session;
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const session = [...sessions.values()].find(
      (s) => s.authorization === req.headers.authorization,
    );
    if (!session || req.headers['x-organization-id'] !== session.active.organizationId) {
      unexpected.push('credential/organization mismatch');
      return refuse(res, 401, 'UNAUTHORIZED');
    }
    const { active, account, roles } = session;
    const { organizationId } = active;
    const canBuy = roles.includes('PROCUREMENT_USER');
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    if (req.method === 'GET') {
      if (path === '/v1/users/me') {
        return respond(res, 200, {
          ...account.person,
          memberships: account.memberships,
          activeOrganizationId: organizationId,
          effectiveRoles: active.roles,
          grantableRoles: active === buyer ? (operator ? ordinaryRoles : ['OPERATOR']) : [],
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
          items: accounts.flatMap((entry) =>
            entry.memberships
              .filter((m) => m.organizationId === organizationId)
              .map((m) => ({ ...entry.person, membershipId: m.id, roles: m.roles })),
          ),
          hasMore: false,
          nextCursor: null,
        });
      }
      // The home page also reads the fleet and role-specific inboxes.
      if (path === '/v1/assets') {
        return respond(res, 200, { items: [], nextCursor: null, hasMore: false });
      }
      if (canBuy && isHomeReceiptQueue(path, url.searchParams)) {
        return respond(res, 200, { items: [], nextCursor: null });
      }
      if (path === '/v1/returns') {
        const role = url.searchParams.get('role');
        const status = url.searchParams.get('status');
        if (
          ((active === buyer || roles.includes('SUPPLIER')) &&
            role === 'SUPPLIER' &&
            status === 'REQUESTED') ||
          (canBuy && role === 'BUYER' && status === 'RESOLVED')
        ) {
          return respond(res, 200, { items: [], nextCursor: null });
        }
      }
      // The home page checks the personal approval inbox even before a
      // procurement grant. Neither supplier membership has this inbox.
      if (
        path === '/v1/purchase-order-approvals' &&
        !url.search &&
        (active === buyer || active === operator)
      ) {
        return respond(res, 200, { items: [], nextCursor: null });
      }
      if (path === '/v1/aggregations' && canBuy) {
        discoveryReads.push({ organizationId, membershipId: active.id, view: 'aggregations' });
        return respond(res, 200, { items: [], nextCursor: null });
      }
      if (path === '/v1/rfqs') {
        const side = url.searchParams.get('side');
        discoveryReads.push({ organizationId, membershipId: active.id, view: side });
        if ((side === 'BUYER' && canBuy) || (side === 'SUPPLIER' && roles.includes('SUPPLIER'))) {
          return respond(res, 200, { items: [], nextCursor: null });
        }
      }
    }
    if (req.method === 'POST' && active === buyer) {
      const target = accounts
        .flatMap((entry) => entry.memberships)
        .find((m) => path === '/v1/memberships/' + m.id + '/roles');
      const key = req.headers['idempotency-key'];
      const body = await rolePayload(req);
      if (target && typeof key === 'string' && key && !keys.has(key)) {
        keys.add(key);
        attempts.push(target.id);
        if (target === operator && isDeepStrictEqual(body, { roles: ordinaryRoles, reason })) {
          target.roles = [...ordinaryRoles];
          return respond(res, 200, {
            ...target,
            organizationName: null,
            validFrom: timestamp,
            validUntil: null,
          });
        }
        if (
          target === seller &&
          isDeepStrictEqual(body, { roles: [...seller.roles, 'OPERATOR'], reason })
        ) {
          return refuse(res, 404, 'NOT_FOUND');
        }
        const forged =
          target === buyer
            ? [...buyer.roles, 'OPERATOR', elevatedRole]
            : ['OPERATOR', elevatedRole];
        if (
          (target === buyer || target === operator) &&
          isDeepStrictEqual(body, { roles: forged, reason })
        ) {
          return refuse(res, 403, 'INSUFFICIENT_ROLE');
        }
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
const operatorLabel = 'اپراتور';
const procurementLabel = 'کاربر تدارکات';
const saveRoles = 'ذخیرهٔ نقش‌ها';
const roleLabels = {
  admin: ['مدیر سازمان', procurementLabel],
  supplier: ['تأمین‌کننده'],
  operator: [operatorLabel],
  procurement: [operatorLabel, procurementLabel],
};

async function home(
  page: Page,
  origin: string,
  active: Membership,
  access: keyof typeof roleLabels = active === buyer ? 'admin' : 'supplier',
): Promise<void> {
  await page.goto(origin);
  const canBuy = access === 'admin' || access === 'procurement';
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fa');
  const banner = page.getByRole('banner');
  await expect(banner).toContainText(active.organizationName);
  await expect(banner.getByRole('link', { name: 'تغییر حساب' })).toHaveAttribute(
    'href',
    '/auth/login?prompt=login',
  );
  await expect(
    page.getByText(access === 'supplier' ? buyer.organizationName : seller.organizationName),
  ).toHaveCount(0);
  await expect(page.locator('[aria-labelledby="roles"] li')).toHaveText(roleLabels[access]);
  for (const actions of [
    page.getByRole('navigation', { name: 'ناوبری اصلی' }),
    page.locator('[aria-labelledby="organization-actions"]'),
  ]) {
    const link = (name: string): Locator => actions.getByRole('link', { name, exact: true });
    await expect(link('سازمان و اعضا')).toHaveAttribute('href', '/organizations');
    if (access === 'operator') {
      await expect(link('سفارش‌ها')).toHaveCount(0);
      await expect(link('بازار')).toHaveCount(0);
    } else {
      await expect(link('سفارش‌ها')).toHaveAttribute('href', '/orders');
      await expect(link('بازار')).toHaveAttribute('href', '/marketplace');
    }
    if (canBuy) {
      await expect(link('نیازهای تدارکات')).toHaveAttribute('href', '/procurement/demands');
      await expect(link('تجمیع نیازهای خرید')).toHaveAttribute('href', '/procurement/discovery');
    } else {
      await expect(link('نیازهای تدارکات')).toHaveCount(0);
      await expect(link('تجمیع نیازهای خرید')).toHaveCount(0);
    }
    await expect(link(canBuy ? supplierLink : buyerLink)).toHaveCount(0);
    if (access === 'operator') {
      await expect(link(supplierLink)).toHaveCount(0);
    } else {
      await expect(link(canBuy ? buyerLink : supplierLink)).toBeVisible();
    }
  }
}

async function exerciseDiscovery(
  page: Page,
  active: Membership,
  discoveryReads: DiscoveryRead[],
): Promise<string> {
  const buying = active.organizationId === buyer.organizationId;
  const before = discoveryReads.length;
  const actions = page.locator('[aria-labelledby="organization-actions"]');
  await actions.getByRole('link', { name: buying ? buyerLink : supplierLink, exact: true }).click();
  await expect(
    page.getByText(
      buying ? 'برای سازمان فعال استعلامی یافت نشد.' : 'دعوت‌نامه‌ای برای سازمان فعال یافت نشد.',
      { exact: true },
    ),
  ).toBeVisible();
  const identity = { organizationId: active.organizationId, membershipId: active.id };
  const permitted = [{ ...identity, view: buying ? 'BUYER' : 'SUPPLIER' }];
  expect(discoveryReads.slice(before)).toEqual(permitted);

  const denied = new URL(page.url());
  const ctx = denied.searchParams.get('ctx');
  if (!ctx) throw new Error('Missing organization context');
  expect(denied.searchParams.get('view')).toBe(buying ? 'buyer' : 'supplier');
  if (buying) {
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
    permitted.push({ ...identity, view: 'aggregations' });
    expect(discoveryReads.slice(before)).toEqual(permitted);
  }
  // Keep the valid organization context. Change only the requested view.
  for (const view of buying ? ['supplier'] : ['buyer', 'aggregations']) {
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
  await expect(members).toContainText('نقش‌های کنونی: ' + roleLabels.admin.join('، '));
  const form = members.locator('form').filter({ has: page.locator('input[name="roles"]') });
  await expect(form.locator('input[name="membershipId"]')).toHaveValue(buyer.id);
  await expect(form.getByRole('checkbox')).toHaveCount(1);
  await expect(form.getByRole('checkbox', { name: operatorLabel })).not.toBeChecked();
  await expect(form.locator('input[value="' + elevatedRole + '"]')).toHaveCount(0);
  await expect(form.getByRole('button', { name: saveRoles })).toBeDisabled();
  return form;
}

async function memberForm(
  page: Page,
  origin: string,
  membershipId: string,
  access: 'operator' | 'procurement',
): Promise<Locator> {
  await page.goto(origin + '/organizations');
  await checkProfile(page, buyer);
  const row = page.locator('[aria-labelledby="members"] li').filter({
    has: page.getByRole('heading', { name: 'عضو آزمایشی', exact: true }),
  });
  await expect(
    row.getByText('نقش‌های کنونی: ' + roleLabels[access].join('، '), { exact: true }),
  ).toBeVisible();
  const form = row.locator('form').filter({ has: page.locator('input[name="roles"]') });
  await expect(form.locator('input[name="membershipId"]')).toHaveValue(membershipId);
  await expect(form.getByRole('checkbox')).toHaveCount(2);
  await expect(form.getByRole('checkbox', { name: operatorLabel })).toBeChecked();
  await expect(form.getByRole('checkbox', { name: procurementLabel })).toBeChecked({
    checked: access === 'procurement',
  });
  await expect(form.locator('input[value="' + elevatedRole + '"]')).toHaveCount(0);
  // The unchanged form disables submit only once its change handlers are ready.
  await expect(form.getByRole('button', { name: saveRoles })).toBeDisabled();
  return form;
}

async function submitRoles(form: Locator, tamper?: 'escalate' | 'foreign'): Promise<void> {
  await form.getByLabel('دلیل تغییر').fill(reason);
  if (tamper) await form.getByRole('checkbox', { name: operatorLabel }).check();
  if (tamper === 'escalate') {
    await form.evaluate((node, role) => {
      const extra = document.createElement('input');
      extra.type = 'hidden';
      extra.name = 'roles';
      extra.value = role;
      node.append(extra);
    }, elevatedRole);
  } else if (tamper === 'foreign') {
    // A grantable role, but on a membership the active organization does not own.
    await form.evaluate((node, foreign) => {
      const input = node.querySelector<HTMLInputElement>('input[name="membershipId"]');
      const locked = node.querySelectorAll<HTMLInputElement>('input[type="hidden"][name="roles"]');
      if (!input || !locked[0] || !foreign.roles[0]) throw new Error('Missing membership fields');
      input.value = foreign.id;
      locked[0].value = foreign.roles[0];
      locked[1]?.remove();
    }, seller);
  }
  await form.getByRole('button', { name: saveRoles }).click();
}

async function withPortal(
  gateway: ReturnType<typeof membershipGateway>['gateway'],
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
          modules: ['parts', 'procurement', 'rfq'],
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

test('one provincial member keeps separate management and RFQ rights across organizations', async ({
  context,
  page,
}) => {
  test.setTimeout(90_000);
  const { gateway, select, unexpected, directories, discoveryReads, attempts } =
    membershipGateway();
  await withPortal(gateway, async (url, secret) => {
    const signIn = (active: Membership): Promise<void> =>
      signInMember(context, url, secret, select(active));
    await signIn(buyer);
    await home(page, url, buyer);
    const buyerContext = await exerciseDiscovery(page, buyer, discoveryReads);

    const adminForm = await management(page, url);
    await submitRoles(adminForm, 'escalate');
    await expect(adminForm).toContainText('این تغییر نقش در اختیار شما نیست.');
    await expect(page.getByText(privateMessage)).toHaveCount(0);
    expect(attempts).toEqual([buyer.id]);

    const foreignForm = await management(page, url);
    await submitRoles(foreignForm, 'foreign');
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
    await submitRoles(stale, 'escalate');
    await expect(stale).toContainText('این درخواست معتبر شناخته نشد.');
    expect(directories).toHaveLength(before);

    await home(second, url, seller);
    await signIn(buyer);
    await home(page, url, buyer);
    await management(page, url);
    expect(directories.slice(before)).toEqual([buyer.organizationId]);
    expect(attempts).toEqual([buyer.id, seller.id]);
    expect(unexpected).toEqual([]);
  });
});

test('ordinary role assignment refreshes only the affected membership and survives refused escalation', async ({
  browser,
  context,
  page,
}) => {
  test.setTimeout(90_000);
  const operator = { ...buyer, id: randomUUID(), roles: ['OPERATOR'] };
  const supplier = { ...seller, id: randomUUID(), roles: ['SUPPLIER'] };
  const { gateway, select, unexpected, discoveryReads, attempts } = membershipGateway({
    person: { ...person, id: randomUUID(), username: 'member', firstName: 'عضو' },
    memberships: [operator, supplier],
  });
  await withPortal(gateway, async (url, secret) => {
    const memberContext = await browser.newContext();
    try {
      const affected = await memberContext.newPage();
      const signIn = (active: Membership): Promise<void> =>
        signInMember(memberContext, url, secret, select(active));
      await signInMember(context, url, secret, select(buyer));
      await home(page, url, buyer);
      const buyerContext = await exerciseDiscovery(page, buyer, discoveryReads);

      const supplierAccess = async (): Promise<string> => {
        await signIn(supplier);
        await home(affected, url, supplier);
        return exerciseDiscovery(affected, supplier, discoveryReads);
      };
      const supplierContext = await supplierAccess();
      expect(supplierContext).not.toBe(buyerContext);

      const operatorAccess = async (): Promise<void> => {
        await home(affected, url, operator, 'operator');
        const before = discoveryReads.length;
        // The same organization context is valid for this URL after the grant.
        await affected.goto(url + '/procurement/discovery?view=buyer&ctx=' + buyerContext);
        await expect(affected.getByRole('heading', { name: '404', level: 1 })).toBeVisible();
        expect(discoveryReads).toHaveLength(before);
      };
      await signIn(operator);
      await operatorAccess();

      const form = await memberForm(page, url, operator.id, 'operator');
      await form.getByRole('checkbox', { name: procurementLabel }).check();
      await expect(form.getByRole('status')).toContainText('افزودن «' + procurementLabel + '»');
      await submitRoles(form);
      const saved = page.getByText('نقش‌های عضو ذخیره شد.', { exact: true });
      await expect(saved).toBeVisible();
      expect(attempts).toEqual([operator.id]);
      const updated = await memberForm(page, url, operator.id, 'procurement');

      // A fresh directory row alone must not elevate the old session.
      await operatorAccess();
      const procurementAccess = async (): Promise<void> => {
        await signIn(operator);
        await home(affected, url, operator, 'procurement');
        expect(await exerciseDiscovery(affected, operator, discoveryReads)).toBe(buyerContext);
        await affected.goto(url + '/organizations');
        await checkProfile(affected, operator);
        await expect(affected.locator('#members, input[name="membershipId"]')).toHaveCount(0);
      };
      await procurementAccess();

      // Attempt to replace the valid grant. A refusal must not partially
      // remove it, revoke membership, or expose the gateway's private detail.
      await updated.getByRole('checkbox', { name: procurementLabel }).uncheck();
      await expect(updated.getByRole('status')).toContainText('حذف «' + procurementLabel + '»');
      await submitRoles(updated, 'escalate');
      await expect(updated).toContainText('این تغییر نقش در اختیار شما نیست.');
      await expect(saved).toHaveCount(0);
      await expect(page.getByText(privateMessage)).toHaveCount(0);
      expect(attempts).toEqual([operator.id, operator.id]);
      await memberForm(page, url, operator.id, 'procurement');
      await procurementAccess();
      expect(await supplierAccess()).toBe(supplierContext);
      expect(unexpected).toEqual([]);
    } finally {
      await memberContext.close();
    }
  });
});
