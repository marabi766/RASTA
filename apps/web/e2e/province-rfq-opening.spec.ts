import { fork, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { SignJWT } from 'jose';
import { expectNotDisclosed } from '@rasta/testing';
import { SESSION_COOKIE, newCsrfToken, sealSession } from '../src/server/session';
import { rfqProfile } from '../src/test/procurement/profiles';
import { expect, test, type BrowserContext, type Locator, type Page, type Request } from './expect';
import { localActionReply } from './fixtures/province-action';
import { issuerServer } from './sealed-quotation.issuer';

const rfqId = 'RFQ_01H00000000000000000000000';
const detail = '/procurement/discovery/' + rfqId;
const transitionTimeout = { timeout: 15_000 };
const sessionLifetimeSeconds = 5 * 60;
const terms = {
  unit: '3002399751580331',
  total: '9007199254740993',
  answer: 'کیفیت ویژه نمونه محرمانه',
  note: 'یادداشت نخستین پیشنهاد',
};
const identities = {
  supplier: ['ORG-B', 'SUPPLIER', 'USR-APITEST-12345678'],
  buyer: ['ORG-A', 'ORGANIZATION_ADMIN', 'USR-APITEST-12345680'],
  confirmer: ['ORG-A', 'ORGANIZATION_ADMIN', 'USR-APITEST-12345683'],
  // Neither buyer membership may belong to a bidder, even while inactive.
  switched: ['ORG-C', 'ORGANIZATION_ADMIN', 'USR-APITEST-12345683'],
} as const;
type Identity = keyof typeof identities;
type Permission = (typeof identities)[Identity][1];

function fact(page: Page, label: string): Locator {
  return page.getByText(label, { exact: true }).locator('..').locator('dd');
}

function privateTerms({ unit, total, answer, note }: typeof terms): string[] {
  return [
    ...[unit, total].flatMap((value) => [
      value,
      BigInt(value).toLocaleString('fa-IR'),
      BigInt(value).toLocaleString('fa-IR', { useGrouping: false }),
    ]),
    answer,
    note,
  ];
}

async function submitQuotation(page: Page): Promise<{ quote: string; receipt: string }> {
  await page.goto(detail + '?side=SUPPLIER');
  await page
    .getByLabel(/قیمت واحد/)
    .fill(BigInt(terms.unit).toLocaleString('fa-IR', { useGrouping: false }));
  await page.getByLabel(/کیفیت/).fill(terms.answer);
  await page.getByLabel(/یادداشت اختیاری/).fill(terms.note);
  await page.getByRole('button', { name: 'بازبینی پیشنهاد' }).click();
  const review = page.getByRole('region', { name: 'بازبینی نهایی پیشنهاد' });
  for (const value of [terms.unit, terms.total])
    await expect(review).toContainText(BigInt(value).toLocaleString('fa-IR') + ' ریال');
  await expect(review).toContainText(terms.answer);
  await expect(review).toContainText(terms.note);
  await review.getByRole('button', { name: 'تأیید و ارسال پیشنهاد محرمانه' }).click();
  await expect(fact(page, 'رسید')).toHaveText(/^[0-9a-f]{64}$/);
  await expect(fact(page, 'نسخه')).toHaveText('۱');
  return {
    quote: await fact(page, 'شناسه پیشنهاد').innerText(),
    receipt: await fact(page, 'رسید').innerText(),
  };
}

async function buyerShortcut(page: Page): Promise<{ shortcut: Locator; ctx: string }> {
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fa');
  const buyerLink = { name: 'استعلام‌های خرید', exact: true };
  const shortcut = page.getByRole('region', { name: 'دسترسی سریع' }).getByRole('link', buyerLink);
  await expect(shortcut).toBeVisible();
  const href = await shortcut.getAttribute('href');
  if (!href) throw new Error('Missing buyer discovery link');
  const link = new URL(href, page.url());
  expect(link.origin).toBe(new URL(page.url()).origin);
  expect(link.pathname).toBe('/procurement/discovery');
  expect(link.searchParams.get('view')).toBe('buyer');
  const ctx = link.searchParams.get('ctx');
  if (!ctx) throw new Error('Missing active organization context');
  return { shortcut, ctx };
}

async function buyerNavigation(page: Page): Promise<string> {
  const { shortcut, ctx } = await buyerShortcut(page);
  await shortcut.click();
  const link = page.getByRole('link', { name: 'استعلام ' + rfqId, exact: true });
  await expect(link).toBeVisible(transitionTimeout);
  expect(new URL(page.url()).searchParams.get('ctx')).toBe(ctx);
  await link.click();
  await expect(page).toHaveURL(
    ({ pathname, searchParams }) =>
      pathname === detail &&
      searchParams.get('side') === 'BUYER' &&
      searchParams.get('ctx') === ctx,
    transitionTimeout,
  );
  return ctx;
}

async function openSealedReview(page: Page): Promise<void> {
  const ctx = new URL(page.url()).searchParams.get('ctx');
  expect(ctx).toBeTruthy();
  const review = page.getByRole('link', { name: 'مشاهده پیشنهادها', exact: true });
  await expect(review).toBeVisible();
  await review.click();
  await expect(page).toHaveURL(
    ({ pathname, searchParams }) =>
      pathname === detail &&
      searchParams.get('side') === 'BUYER' &&
      searchParams.get('ctx') === ctx &&
      searchParams.get('review') === '1' &&
      !searchParams.has('assess'),
    transitionTimeout,
  );
  await expect(page.getByText('تعداد پیشنهادهای فعال: ۱')).toBeVisible();
}

async function prepareConfirmation(page: Page, code: string): Promise<Locator> {
  await page.getByLabel(/مرحله بازگشایی/).selectOption({ label: 'تأیید درخواست شخص دیگر' });
  await page.getByLabel(/کد محرمانه دریافتی/).fill(code);
  const submit = page.getByRole('button', { name: 'تأیید بازگشایی و ورود به ارزیابی' });
  await expect(submit).toBeEnabled();
  return submit;
}

test.use({
  actionTimeout: transitionTimeout.timeout,
  trace: 'off',
  screenshot: 'off',
  video: 'off',
});

test('provincial RFQ opening rejects a stale buyer membership before a second officer confirms once', async ({
  browser,
  request,
}) => {
  test.setTimeout(90_000);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const secret = randomBytes(32).toString('hex');
  const kid = 'quotation-test';
  const members = new Map<string, readonly [string, Permission, string]>();
  const keys = issuerServer(publicKey, kid, members);
  const contexts: BrowserContext[] = [];
  const children: ChildProcess[] = [];
  try {
    keys.listen(0, '127.0.0.1');
    await once(keys, 'listening');
    const address = keys.address();
    if (!address || typeof address === 'string') throw new Error('Missing local issuer');
    const issuer = 'http://127.0.0.1:' + address.port;
    async function start(
      mode: 'services' | 'web',
      environment: NodeJS.ProcessEnv,
    ): Promise<{ url: string; child: ChildProcess; message: () => Promise<unknown> }> {
      const child = fork(resolve(__dirname, 'sealed-quotation.fixture.mjs'), [mode], {
        cwd: resolve(__dirname, '..'),
        stdio: ['ignore', 'inherit', 'inherit', 'pipe', 'ipc'],
        execArgv: [],
        env: {
          PATH: process.env.PATH,
          // Resolve Nest and sealing from procurement's installed direct dependencies.
          NODE_PATH:
            mode === 'services'
              ? resolve(__dirname, '../../../services/procurement-service/node_modules')
              : undefined,
          OIDC_ISSUER_URL: issuer,
          RASTA_PROVINCE_PROFILE: rfqProfile,
          ...environment,
        },
      });
      children.push(child);
      const output = child.stdio[3];
      if (!(output instanceof Readable)) throw new Error('Missing fixture channel');
      const channel = createInterface({ input: output });
      const exited = once(child, 'exit').then(() => {
        throw new Error('Quotation fixture exited');
      });
      function message(): Promise<unknown> {
        return Promise.race([
          once(channel, 'line').then(([value]) => JSON.parse(value) as unknown),
          exited,
        ]);
      }
      const url = await message();
      if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
        throw new Error('Missing local fixture');
      return { url, child, message };
    }
    const gateway = await start('services', { NODE_ENV: 'test' });
    async function inspect(command: 'deadline' | 'opening' | 'evidence'): Promise<unknown> {
      const result = gateway.message();
      gateway.child.send(command);
      return result;
    }
    const { url } = await start('web', {
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      WEB_COOKIE_SECURE: 'false',
      WEB_REDIS_URL: 'redis://127.0.0.1:1',
      WEB_SESSION_SECRET: secret,
      OIDC_CLIENT_ID: 'rasta-web',
      API_GATEWAY_URL: gateway.url,
    });
    async function setSession(
      context: BrowserContext,
      role: Identity,
      csrfToken: string,
    ): Promise<Record<string, string>> {
      const [organizationId, permission, subject] = identities[role];
      const memberships = Object.values(identities).filter(([, , id]) => id === subject);
      const now = Math.floor(Date.now() / 1000);
      const accessToken = await new SignJWT({
        org_id: organizationId,
        org_ids: memberships.map(([id]) => id),
        org_roles: memberships.map(([id, grant]) => id + ':' + grant),
        rasta_uid: subject,
      })
        .setProtectedHeader({ alg: 'RS256', kid })
        .setIssuer(issuer)
        .setAudience('rasta-api')
        .setSubject(subject)
        .setJti(randomUUID())
        .setIssuedAt()
        .setExpirationTime(now + sessionLifetimeSeconds)
        .sign(privateKey);
      for (const [bearer, member] of members) {
        if (member[2] === subject) members.delete(bearer);
      }
      members.set('Bearer ' + accessToken, [organizationId, permission, subject]);
      const value = sealSession(
        {
          subject,
          organizationId,
          username: subject,
          accessToken,
          issuedAt: now,
          accessTokenExpiresAt: now + sessionLifetimeSeconds,
          refreshToken: 'fixture',
          csrfToken,
        },
        secret,
      );
      await context.addCookies([
        { name: SESSION_COOKIE, value, url, httpOnly: true, sameSite: 'Strict' },
      ]);
      return { Authorization: 'Bearer ' + accessToken, 'X-Organization-Id': organizationId };
    }
    async function visit(
      role: Identity,
      csrfToken = newCsrfToken(),
    ): Promise<{ page: Page; headers: Record<string, string> }> {
      const context = await browser.newContext({
        baseURL: url,
        reducedMotion: 'reduce',
        locale: 'fa-IR',
        timezoneId: 'Asia/Tehran',
      });
      contexts.push(context);
      const headers = await setSession(context, role, csrfToken);
      return { page: await context.newPage(), headers };
    }
    const { page: supplier } = await visit('supplier');
    const { quote, receipt } = await submitQuotation(supplier);
    await supplier.close();
    const sealed = [
      ...privateTerms(terms),
      quote,
      receipt,
      'ciphertext',
      'receiptTag',
      'contentCommitment',
      'unitPriceMinor',
      'totalPriceMinor',
    ];

    const { page: buyer, headers: proposer } = await visit('buyer');
    await buyerNavigation(buyer);
    // Only the submission deadline advances. The proposal and confirmation use
    // the same service clock, within both the opening and signed replay windows.
    expect(await inspect('deadline')).toBe('deadline');
    await buyer.getByRole('button', { name: 'بستن استعلام' }).click();
    await expect(fact(buyer, 'وضعیت')).toHaveText('بسته‌شده', transitionTimeout);
    await openSealedReview(buyer);
    expectNotDisclosed(await buyer.content(), sealed);
    await buyer
      .getByLabel(/مرحله بازگشایی/)
      .selectOption({ label: 'درخواست بازگشایی و دریافت کد' });
    await buyer.getByRole('button', { name: 'درخواست بازگشایی', exact: true }).click();
    const openingCode = buyer.getByLabel(/کد محرمانه بازگشایی/);
    await expect(openingCode).toBeVisible();
    const code = await openingCode.inputValue();
    expect(code.length).toBeGreaterThan(0);
    expectNotDisclosed(await buyer.content(), sealed);
    expectNotDisclosed(buyer.url(), [code, ...sealed]);
    expect(await inspect('opening')).toStrictEqual({ opened: [], evaluation: [] });

    const csrf = newCsrfToken();
    const { page: confirmer } = await visit('confirmer', csrf);
    const originalContext = await buyerNavigation(confirmer);
    await openSealedReview(confirmer);
    const review = confirmer.url();
    expectNotDisclosed(await confirmer.content(), [...sealed, code]);
    const confirm = await prepareConfirmation(confirmer, code);

    // Keep the subject, organization-admin grants and CSRF binding unchanged.
    // A second tab takes the same user to the other active organization.
    const other = await confirmer.context().newPage();
    const restricted = await setSession(other.context(), 'switched', csrf);
    const { shortcut, ctx: otherContext } = await buyerShortcut(other);
    expect(otherContext).not.toBe(originalContext);

    const isConfirmation = (req: Request): boolean => {
      const target = new URL(req.url());
      return req.method() === 'POST' && target.origin === url && target.pathname === detail;
    };
    await confirmer.bringToFront();
    await expect(confirm).toBeEnabled();
    // Observe the same POST and keep its original bytes across the rendered refusal.
    const [, staleBody] = await Promise.all([
      confirmer.waitForRequest(isConfirmation, transitionTimeout),
      localActionReply(confirm),
    ]);
    await expect(confirmer.getByText(/بازگشایی تأیید نشد/)).toBeVisible();
    await expect(confirm).toHaveCount(0);
    const deniedFields = [...sealed, code, identities.supplier[0], 'product-marker', 'کیفیت کالا'];
    expectNotDisclosed(staleBody, deniedFields);
    expectNotDisclosed(await confirmer.content(), [...sealed, code]);
    expectNotDisclosed(confirmer.url(), [...sealed, code]);
    expect(await inspect('opening')).toStrictEqual({ opened: [], evaluation: [] });

    async function expectDenied(target: string): Promise<void> {
      const response = await other.goto(target);
      expect(response?.status()).toBe(200);
      await expect(other.getByText('استعلام یافت نشد', { exact: true })).toBeVisible();
      await expect(other.getByLabel(/مرحله بازگشایی|کد محرمانه دریافتی|تصمیم ارزیاب/)).toHaveCount(
        0,
      );
      for (const body of [await response?.text(), await other.content()])
        expectNotDisclosed(body, [...deniedFields, 'تعداد پیشنهادهای فعال', 'receivedAt']);
    }
    const api = gateway.url + '/v1/rfqs/' + rfqId + '/quotations';
    const stillSealed = await request.get(api, { headers: proposer, maxRedirects: 0 });
    expect(stillSealed.status()).toBe(200);
    const pending: unknown = await stillSealed.json();
    expectNotDisclosed(pending, [...sealed, code, identities.supplier[0]]);
    expect(pending).toStrictEqual({
      rfqId,
      opened: false,
      count: 1,
      items: [{ receivedAt: expect.any(String) }],
    });
    async function expectDirectDenials(
      saved: string,
      headers: Record<string, string>,
    ): Promise<void> {
      // Check the old context, untagged detail and resume links, and a fresh
      // evaluation link bound to the other membership.
      await expectDenied(saved);
      await expectDenied(detail);
      await expectDenied(detail + '?side=BUYER&opening=1');
      const direct = new URL(detail + '?side=BUYER&review=1&assess=1', url);
      direct.searchParams.set('ctx', otherContext);
      await expectDenied(direct.href);
      const denied = await request.get(api, { headers, maxRedirects: 0 });
      expect(denied.status()).toBe(404);
      expectNotDisclosed(await denied.text(), [...deniedFields, 'receivedAt', 'quotationId']);
    }
    await shortcut.click();
    await expect(
      other.getByText('این فهرست برای نقش شما در دسترس نیست.', { exact: true }),
    ).toBeVisible();
    expectNotDisclosed(await other.content(), [...deniedFields, rfqId]);
    await expectDirectDenials(review, restricted);
    expect(await inspect('opening')).toStrictEqual({ opened: [], evaluation: [] });

    const reviewer = await setSession(confirmer.context(), 'confirmer', csrf);
    const buyerContext = await buyerNavigation(confirmer);
    expect(buyerContext).toBe(originalContext);
    await openSealedReview(confirmer);
    expectNotDisclosed(await confirmer.content(), [...sealed, code]);
    const authorized = await prepareConfirmation(confirmer, code);
    const evaluation = ({ origin, pathname, searchParams }: URL): boolean =>
      origin === url &&
      pathname === detail &&
      searchParams.get('ctx') === buyerContext &&
      searchParams.get('side') === 'BUYER' &&
      searchParams.get('review') === '1' &&
      searchParams.get('assess') === '1';
    let confirmations = 0;
    confirmer.on('request', (req) => {
      if (isConfirmation(req)) confirmations++;
    });
    const [documentRequest] = await Promise.all([
      confirmer.waitForEvent('requestfinished', {
        ...transitionTimeout,
        predicate: (req) =>
          req.isNavigationRequest() && req.method() === 'GET' && evaluation(new URL(req.url())),
      }),
      authorized.click(),
    ]);
    const opened = await documentRequest.response();
    expect(opened?.status()).toBe(200);
    await expect(confirmer).toHaveURL(evaluation, transitionTimeout);
    await expect(fact(confirmer, 'شناسه پیشنهاد')).toHaveText(quote);
    await expect(fact(confirmer, 'شناسه تأمین‌کننده')).toHaveText(identities.supplier[0]);
    await expect(fact(confirmer, 'قیمت واحد')).toHaveText(
      BigInt(terms.unit).toLocaleString('fa-IR') + ' ریال',
    );
    await expect(confirmer.getByText(terms.answer, { exact: true })).toBeVisible();
    await expect(confirmer.getByText(terms.note, { exact: true })).toBeVisible();
    const decision = confirmer.getByRole('combobox', { name: /تصمیم ارزیاب/ });
    await expect(decision).toHaveCount(1);
    const confidential = [receipt, code, 'ciphertext', 'receiptTag', 'contentCommitment'];
    for (const body of [await opened?.text(), await confirmer.content()])
      expectNotDisclosed(body, confidential);
    expectNotDisclosed(confirmer.url(), [...sealed, code]);
    await confirmer.reload();
    await expect(decision).toHaveCount(1);
    expect(confirmations).toBe(1);
    const authorizedRead = await request.get(api, { headers: reviewer, maxRedirects: 0 });
    expect(authorizedRead.status()).toBe(200);
    const result: unknown = await authorizedRead.json();
    expectNotDisclosed(result, confidential);
    expect(result).toMatchObject({
      rfqId,
      opened: true,
      count: 1,
      items: [
        {
          quotationId: quote,
          supplierOrganizationId: identities.supplier[0],
          content: {
            unitPriceMinor: terms.unit,
            answers: [{ criterionCode: 'QUALITY', answer: terms.answer }],
            note: terms.note,
          },
        },
      ],
    });

    // Even opened terms must not cross the organization boundary.
    const switched = await setSession(other.context(), 'switched', csrf);
    await expectDirectDenials(confirmer.url(), switched);
    expect(await inspect('evidence')).toMatchObject({
      quotations: 1,
      receipts: 1,
      submitted: 1,
      completed: 1,
      buyerRead: true,
    });
    expect(await inspect('opening')).toStrictEqual({
      opened: [
        { proposedBy: identities.buyer[2], actorId: identities.confirmer[2], quotationCount: 1 },
      ],
      evaluation: [quote],
    });
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const closed = once(child, 'exit');
        child.kill('SIGKILL');
        await closed;
      }),
    );
    keys.close();
    keys.closeAllConnections();
    await Promise.all(contexts.map((context) => context.close()));
  }
});
