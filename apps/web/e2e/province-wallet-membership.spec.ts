import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { contextTagFor } from '../src/server/context-tag';
import type { CurrentUser } from '../src/server/identity';
import type { Transaction } from '../src/server/transactions';
import type { Wallet } from '../src/server/wallet';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type Page } from './expect';
import { listenOnLoopback } from './fixtures/loopback-http';
import { isHomeReceiptQueue } from './fixtures/province-receipt-queue';
import { signInMember } from './fixtures/settlement-session';

const person = {
  id: 'USR_' + '0'.repeat(26),
  username: 'operator',
  firstName: 'کاربر',
  lastName: 'آزمایشی',
  status: 'ACTIVE',
};
const member = {
  id: 'MBR_' + '1'.repeat(26),
  organizationId: 'ORG_' + '1'.repeat(26),
  organizationName: 'شرکت خریدار آزمایشی',
  roles: ['ORGANIZATION_ADMIN'],
  status: 'ACTIVE',
};
const audited = {
  id: 'MBR_' + '2'.repeat(26),
  organizationId: 'ORG_' + '2'.repeat(26),
  organizationName: 'شرکت ناوگان آزمایشی',
  roles: ['ORGANIZATION_ADMIN', 'AUDITOR'],
  status: 'ACTIVE',
};
const memberships = [member, audited];
type Membership = (typeof memberships)[number];

// One already posted simulated credit. No top-up, refund or membership command is permitted.
const createdAt = '2026-10-10T07:00:00.000Z';
// An accidental conversion through Number would lose the final rial.
const amountMinor = '9007199254740993';
const displayedAmount = '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال';
const wallet: Wallet = {
  id: 'WLT_' + '1'.repeat(26),
  organizationId: member.organizationId,
  currency: 'IRR',
  status: 'ACTIVE',
  ledgerBalanceMinor: amountMinor,
  pendingBalanceMinor: '0',
  availableBalanceMinor: amountMinor,
  createdAt,
  updatedAt: createdAt,
};
const payment = {
  id: 'PAY-A-1',
  walletId: wallet.id,
  organizationId: wallet.organizationId,
  amountMinor,
  currency: wallet.currency,
  createdAt,
  capturedAt: createdAt,
  transactionId: 'TXN-A',
  simulated: true,
  provider: 'mock',
  providerReference: 'private-reference',
  status: 'CAPTURED',
  failureReason: null,
  refundedAt: null,
};
const credit: Transaction = {
  id: payment.transactionId,
  organizationId: wallet.organizationId,
  counterpartyOrganizationId: null,
  transactionType: 'WALLET_TOP_UP',
  businessLine: null,
  status: 'SETTLED',
  grossAmountMinor: amountMinor,
  commissionAmountMinor: '0',
  netAmountMinor: amountMinor,
  currency: wallet.currency,
  occurredAt: createdAt,
  sourceType: 'PAYMENT_INTENT',
  sourceReference: payment.id,
  disputedAt: null,
  disputeReason: null,
  disputeResolvedAt: null,
  disputeResolution: null,
  disputeId: null,
  resolvedDisputeId: null,
  settledAt: createdAt,
  failureReason: null,
  createdAt,
  settlement: null,
};

const walletPath = '/v1/wallets/me';
const paymentPath = '/v1/payment-intents/' + payment.id;
const creditPath = '/v1/transactions/' + credit.id;
const privateValues = [
  payment.id,
  payment.providerReference,
  wallet.id,
  amountMinor,
  displayedAmount,
];

function walletGateway() {
  let active: Membership | undefined;
  let token: string | undefined;
  const membershipReads: string[] = [];
  const financialReads: string[] = [];
  const unexpected: string[] = [];
  const empty = { items: [], hasMore: false, nextCursor: null };
  const financial = new Map<string, unknown>([
    [walletPath, wallet],
    ['/v1/wallets/' + wallet.id + '/holds', empty],
    ['/v1/wallets/provider', { provider: 'mock', simulated: true }],
    ['/v1/payment-intents', { ...empty, items: [payment] }],
    [paymentPath, { ...payment, creditJournal: 'POSTED' }],
    ['/v1/transactions', { ...empty, items: [credit] }],
    [creditPath, credit],
  ]);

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

  const gateway = listenOnLoopback((req, res) => {
    const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
    const reply = (data: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (
      !active ||
      !token ||
      req.headers.authorization !== 'Bearer ' + token ||
      req.headers['x-organization-id'] !== active.organizationId
    ) {
      unexpected.push('credential/organization mismatch');
      return reply({}, 401);
    }
    if (req.method !== 'GET') {
      unexpected.push(req.method + ' ' + path);
      return reply({}, 405);
    }
    const { organizationId } = active;
    if (path === '/v1/users/me') {
      membershipReads.push(active.id);
      return reply({
        ...person,
        memberships,
        activeOrganizationId: organizationId,
        effectiveRoles: active.roles,
        grantableRoles: [],
      } satisfies CurrentUser);
    }
    if (path === '/v1/organizations/' + organizationId) {
      return reply({
        id: organizationId,
        name: active.organizationName,
        type: 'COMPANY',
        status: 'ACTIVE',
        createdAt,
        updatedAt: createdAt,
      });
    }
    if (path === '/v1/wallets/provider/disclosure') return reply({ simulated: true });
    if (path === '/v1/assets') return reply(empty);
    if (path === '/v1/purchase-order-approvals' && !searchParams.size) {
      return reply({ items: [], nextCursor: null });
    }
    if (active === member && isHomeReceiptQueue(path, searchParams)) {
      return reply({ items: [], nextCursor: null });
    }
    if (path === '/v1/returns' && active === member) {
      const role = searchParams.get('role');
      const status = searchParams.get('status');
      if (
        (role === 'SUPPLIER' && status === 'REQUESTED') ||
        (role === 'BUYER' && status === 'RESOLVED')
      ) {
        return reply({ items: [], nextCursor: null });
      }
    }
    if (financial.has(path)) {
      financialReads.push(path);
      if (active === member) return reply(financial.get(path));
      unexpected.push('cross-organization read ' + path);
      return reply({}, 403);
    }
    unexpected.push(path);
    return reply({}, 404);
  });
  return { gateway, select, membershipReads, financialReads, unexpected };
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
  gateway: ReturnType<typeof walletGateway>['gateway'],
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

const economicLinks = 'a[href^="/wallet"], a[href^="/settlements"], a[href^="/transactions"]';
const settled = 'تسویه‌شده';
const posted = 'افزایش موجودی کیف پول بابت این پرداخت ثبت شد.';

async function expectHome(page: Page, active: Membership): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fa');
  const banner = page.getByRole('banner');
  await expect(banner).toContainText(active.organizationName);
  await expect(banner.getByRole('link', { name: 'تغییر حساب' })).toHaveAttribute(
    'href',
    '/auth/login?prompt=login',
  );
  await expect(page.locator('[aria-labelledby="roles"] li')).toHaveText(
    active === member ? ['مدیر سازمان'] : ['مدیر سازمان', 'حسابرس'],
  );
  const navigation = page.getByRole('navigation', { name: 'ناوبری اصلی' });
  await expect(navigation).toBeVisible();
  if (active === audited) {
    await expect(page.locator(economicLinks)).toHaveCount(0);
    return expectNoEvidence(page);
  }
  for (const actions of [navigation, page.locator('[aria-labelledby="organization-actions"]')]) {
    await expect(actions).toBeVisible();
    await expect(actions.getByRole('link', { name: 'کیف پول', exact: true })).toHaveAttribute(
      'href',
      '/wallet',
    );
    await expect(actions.getByRole('link', { name: 'تسویه‌ها', exact: true })).toHaveAttribute(
      'href',
      '/settlements',
    );
  }
}

async function expectPostedPayment(page: Page): Promise<void> {
  await expect(page.getByText('حالت نمایشی', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'آخرین وضعیت پرداخت شبیه‌سازی‌شده' }),
  ).toBeVisible();
  await expect(page.getByText(posted, { exact: true })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'مشاهدهٔ تراکنش اصلی افزایش موجودی' }),
  ).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect((await page.content()).includes(payment.providerReference)).toBe(false);
}

async function expectPostedTransaction(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { name: 'جزئیات تراکنش', exact: true })).toBeVisible();
  await expect(page.getByText(/پلتفرم به هیچ بانک/)).toBeVisible();
  for (const [label, value] of [
    ['شناسهٔ تراکنش', credit.id],
    ['نوع', 'افزایش موجودی'],
    ['وضعیت', settled],
    ['مبلغ کل', displayedAmount],
    ['کارمزد', '۰ ریال'],
    ['مبلغ خالص', displayedAmount],
  ] as const) {
    await expect(page.getByText(label, { exact: true }).locator('+ dd')).toHaveText(value);
  }
  await expect(page.getByText('مرجع', { exact: true }).locator('+ dd')).toContainText(payment.id);
  expect((await page.content()).includes(payment.providerReference)).toBe(false);
}

async function expectNoEvidence(page: Page): Promise<void> {
  const html = await page.content();
  for (const value of privateValues) {
    expect(html.includes(value)).toBe(false);
  }
  // The rejected request URL can still contain the credit id. It must not be rendered.
  await expect(page.getByRole('main')).not.toContainText(credit.id);
  await expect(page.getByText(posted, { exact: true })).toHaveCount(0);
  const navigation = page.getByRole('navigation', { name: 'ناوبری اصلی' });
  await expect(navigation).toBeVisible();
  await expect(navigation.locator(economicLinks)).toHaveCount(0);
  // A denied transaction can offer a generic wallet return, never a scoped destination.
  for (const link of await page.locator(economicLinks).all()) {
    await expect(link).toHaveAttribute('href', '/wallet');
    await expect(link).toHaveAccessibleName('بازگشت به کیف پول و تراکنش‌ها');
  }
}

test('provincial wallet evidence follows the active membership across an auditor switch and back', async ({
  context,
  page,
}) => {
  test.setTimeout(90_000);
  const records = { memberships, wallet, payment, credit };
  const before = structuredClone(records);
  const fixture = walletGateway();
  await withPortal(fixture.gateway, async (origin, secret) => {
    // Cover both tabs, including client-side transitions. Keep URLs out of error reports.
    const violations = new Set<string>();
    const checkUrl = (url: string): void => {
      const decoded = decodeURIComponent(url);
      if (privateValues.some((value) => decoded.includes(value)))
        violations.add('private URL data');
    };
    context.on('request', (request) => {
      if (new URL(request.url()).origin !== origin) violations.add('external request');
      if (!['GET', 'HEAD'].includes(request.method())) violations.add('unsafe request');
      checkUrl(request.url());
    });
    const switchTo = async (target: Page, active: Membership): Promise<void> => {
      const start = fixture.membershipReads.length;
      await signInMember(context, origin, secret, fixture.select(active));
      await target.goto(origin);
      await expectHome(target, active);
      expect(fixture.membershipReads.slice(start)).toContain(active.id);
      expect(fixture.unexpected).toEqual([]);
    };

    page.on('framenavigated', (frame) => checkUrl(frame.url()));
    await switchTo(page, member);
    const tag = contextTagFor(secret, member.organizationId);
    await page
      .getByRole('navigation', { name: 'ناوبری اصلی' })
      .getByRole('link', { name: 'کیف پول', exact: true })
      .click();
    await expect(page).toHaveURL(origin + '/wallet');
    const row = page
      .getByRole('table', { name: 'فهرست تراکنش‌ها' })
      .getByRole('row')
      .filter({ hasText: 'افزایش موجودی' });
    await expect(row).toContainText(displayedAmount);
    await expect(row).toContainText(settled);
    const transaction = '/transactions/' + credit.id;
    await expect(row.getByRole('link', { name: 'افزایش موجودی', exact: true })).toHaveAttribute(
      'href',
      transaction + '?from=wallet&ctx=' + tag,
    );
    const posting = row.getByRole('link', { name: 'بررسی پرداخت و بازپرداخت' });
    const walletEvidence =
      '/wallet?paymentTransactionId=' + credit.id + '&ctx=' + tag + '#payment-history';
    await expect(posting).toHaveAttribute('href', walletEvidence);
    await posting.scrollIntoViewIfNeeded();
    await expect(posting).toBeInViewport();
    await posting.click();
    await expect(page).toHaveURL(origin + walletEvidence, { timeout: 15_000 });
    await expectPostedPayment(page);
    expect(fixture.unexpected).toEqual([]);
    await page.getByRole('link', { name: 'مشاهدهٔ تراکنش اصلی افزایش موجودی' }).click();
    await expect(page).toHaveURL((url) => url.pathname === transaction);
    await expectPostedTransaction(page);
    const saved = new URL(page.url());
    expect(saved.origin).toBe(origin);
    expect(saved.searchParams.get('from')).toBe('wallet');
    expect(saved.searchParams.get('paymentReturn')).toBeTruthy();
    expect(saved.searchParams.get('ctx')).toBe(tag);
    checkUrl(saved.href);
    expect(fixture.financialReads).toEqual(
      expect.arrayContaining([walletPath, paymentPath, creditPath]),
    );
    expect(fixture.unexpected).toEqual([]);

    // Switch the shared session in another tab while the first retains its scoped URL.
    const checkpoint = fixture.financialReads.length;
    const account = await context.newPage();
    account.on('framenavigated', (frame) => checkUrl(frame.url()));
    await switchTo(account, audited);
    await page.reload();
    await expect(
      page.getByText(
        'این پیوند برای سازمان فعلی معتبر نیست. تراکنش را از فهرست تراکنش‌های کیف پول باز کنید.',
      ),
    ).toBeVisible();
    await expectNoEvidence(page);
    await page.goto(origin + transaction);
    await expect(page.getByText('این تراکنش در اختیار شما نیست.')).toBeVisible();
    await expectNoEvidence(page);
    for (const path of [walletEvidence, '/wallet']) {
      await page.goto(origin + path);
      await expect(page.getByText('دسترسی ندارید', { exact: true }).first()).toBeVisible();
      await expectNoEvidence(page);
    }
    expect(fixture.financialReads.slice(checkpoint)).toEqual([]);
    expect(fixture.unexpected).toEqual([]);
    expect(records).toEqual(before);

    await switchTo(account, member);
    const restored = fixture.financialReads.length;
    await page.goto(origin + walletEvidence);
    await expectPostedPayment(page);
    expect(fixture.financialReads.slice(restored)).toEqual(
      expect.arrayContaining([walletPath, paymentPath]),
    );
    const reopened = fixture.financialReads.length;
    await page.goto(saved.href);
    await expectPostedTransaction(page);
    expect(fixture.financialReads.slice(reopened)).toContain(creditPath);
    expect(fixture.unexpected).toEqual([]);
    expect([...violations]).toEqual([]);
    expect(records).toEqual(before);
  });
});
