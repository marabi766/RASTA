import { fork, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { issuerServer } from './sealed-quotation.issuer';
import { resolve } from 'node:path';
import { SignJWT } from 'jose';
import { expectNotDisclosed } from '@rasta/testing';
import { SESSION_COOKIE, newCsrfToken, sealSession } from '../src/server/session';
import { rfqProfile } from '../src/test/procurement/profiles';
import {
  expect,
  test,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
  type Route,
} from './expect';

const rfqId = 'RFQ_01H00000000000000000000000';
const detail = '/procurement/discovery/' + rfqId;
const transitionTimeout = { timeout: 15_000 };
const original = {
  unit: '3002399751580331',
  total: '9007199254740993',
  answer: 'کیفیت ویژه نمونه محرمانه',
  note: 'یادداشت نخستین پیشنهاد',
};
const amended = {
  unit: '3002399751580333',
  total: '9007199254740999',
  answer: 'کیفیت اصلاح شده محرمانه',
  note: 'بسته بندی اصلاح شده',
};
const peer = {
  unit: '1400030000713',
  total: '4200090002139',
  answer: 'کیفیت نمونه مستقل',
  note: 'بسته بندی مستقل',
};
const removed = {
  unit: '2500040000473',
  total: '7500120001419',
  answer: 'کیفیت نمونه انصرافی',
  note: 'یادداشت پیشنهاد انصرافی',
};
const stale = {
  unit: '2100060000694',
  total: '6300180002082',
  answer: 'کیفیت نمونه منسوخ',
  note: 'یادداشت درخواست منسوخ',
};
const refused = {
  unit: '1800020000531',
  total: '5400060001593',
  answer: 'کیفیت نمونه بدون مجوز',
  note: 'یادداشت اصلاح بدون مجوز',
};
const identities = {
  supplier: ['ORG-B', 'SUPPLIER', 'USR-APITEST-12345678'],
  stranger: ['ORG-C', 'SUPPLIER', 'USR-APITEST-12345679'],
  buyer: ['ORG-A', 'ORGANIZATION_ADMIN', 'USR-APITEST-12345680'],
  peer: ['ORG-D', 'SUPPLIER', 'USR-APITEST-12345681'],
  withdrawer: ['ORG-E', 'SUPPLIER', 'USR-APITEST-12345682'],
  confirmer: ['ORG-A', 'ORGANIZATION_ADMIN', 'USR-APITEST-12345683'],
} as const;
type Permission = (typeof identities)[keyof typeof identities][1] | 'DRIVER';

function fact(page: Page, label: string): Locator {
  return page.getByText(label, { exact: true }).locator('..').locator('dd');
}

function privateTerms({ unit, total, answer, note }: typeof original): string[] {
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

async function reviewTerms(page: Page, terms: typeof original): Promise<Locator> {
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
  return review;
}

async function submitFirst(page: Page, terms: typeof original): Promise<string> {
  const review = await reviewTerms(page, terms);
  await review.getByRole('button', { name: 'تأیید و ارسال پیشنهاد محرمانه' }).click();
  await expect(fact(page, 'رسید')).toHaveText(/^[0-9a-f]{64}$/);
  await expect(fact(page, 'نسخه')).toHaveText('۱');
  return fact(page, 'شناسه پیشنهاد').innerText();
}

async function reviewReplacement(page: Page, terms: typeof original): Promise<Locator> {
  await expect(page.getByLabel(/نوع درخواست/)).toHaveValue('REVISE');
  await expect(page.getByLabel(/شماره نسخه آخرین رسید/)).toHaveValue('1');
  const review = await reviewTerms(page, terms);
  await expect(review).toContainText('نسخه پیشنهادی ۲');
  return review.getByRole('button', { name: 'تأیید و ثبت نسخه جدید' });
}

// Keep the signed baseline from the first receipt in a real, independent tab.
async function pendingReplacement(page: Page): Promise<Locator> {
  const tab = await page.context().newPage();
  await tab.goto(page.url());
  return reviewReplacement(tab, stale);
}

async function expectRejected(button: Locator): Promise<void> {
  await button.click();
  await expect(button.page().getByText(/نسخه یا وضعیت پیشنهاد تغییر کرده است/)).toBeVisible();
  await expect(button).toHaveCount(0);
  await expect(button.page().getByLabel(/نوع درخواست/)).toHaveCount(0);
  await expect(button.page().getByLabel(/قیمت واحد/)).toHaveCount(0);
  expectNotDisclosed(await button.page().content(), privateTerms(stale));
  await button.page().close();
}

async function openSealedReview(page: Page): Promise<void> {
  const review = page.getByRole('link', { name: 'مشاهده پیشنهادها', exact: true });
  await expect(review).toBeVisible();
  await review.click();
  await expect(page).toHaveURL(
    ({ pathname, searchParams }) =>
      pathname === detail &&
      searchParams.get('side') === 'BUYER' &&
      searchParams.get('review') === '1' &&
      !searchParams.has('assess'),
    transitionTimeout,
  );
  await expect(page.getByText('تعداد پیشنهادهای فعال: ۲')).toBeVisible();
}

async function confirmOpening(page: Page, code: string): Promise<void> {
  await page.getByLabel(/مرحله بازگشایی/).selectOption({ label: 'تأیید درخواست شخص دیگر' });
  await page.getByLabel(/کد محرمانه دریافتی/).fill(code);
  await page.getByRole('button', { name: 'تأیید بازگشایی و ورود به ارزیابی' }).click();
}

test('permission loss blocks revision and only the latest authorized terms reach opening', async ({
  browser,
  newApiContext,
  request,
}) => {
  test.setTimeout(60_000);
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
    async function inspect(
      command:
        | 'rememberOriginal'
        | 'amendmentEvidence'
        | 'withdrawApproval'
        | 'restoreApproval'
        | 'deadline'
        | 'evidence'
        | 'opening',
    ): Promise<unknown> {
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
      role: keyof typeof identities,
      csrfToken: string,
      permission: Permission = identities[role][1],
    ): Promise<Record<string, string>> {
      const [organizationId, , subject] = identities[role];
      const now = Math.floor(Date.now() / 1000);
      const accessToken = await new SignJWT({
        org_id: organizationId,
        org_ids: [organizationId],
        org_roles: [organizationId + ':' + permission],
        rasta_uid: subject,
      })
        .setProtectedHeader({ alg: 'RS256', kid })
        .setIssuer(issuer)
        .setAudience('rasta-api')
        .setSubject(subject)
        .setJti(randomUUID())
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
      for (const [bearer, member] of members) {
        if (member[2] === subject) members.delete(bearer);
      }
      members.set('Bearer ' + accessToken, [organizationId, permission, subject]);
      const value = sealSession(
        {
          subject,
          organizationId,
          username: role,
          accessToken,
          issuedAt: now,
          accessTokenExpiresAt: now + 300,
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
      role: keyof typeof identities,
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
    const supplierCsrf = newCsrfToken();
    const { page: supplier } = await visit('supplier', supplierCsrf);
    const published = { name: 'دعوت‌نامه‌های استعلام منتشرشده', exact: true };
    await supplier.goto('/');
    await expect(supplier.locator('html')).toHaveAttribute('dir', 'rtl');
    const shortcuts = supplier.getByRole('region', { name: 'دسترسی سریع' });
    await expect(
      shortcuts.getByRole('link', { name: 'دعوت‌نامه‌های استعلام قیمت', exact: true }),
    ).toHaveAttribute('href', /^\/procurement\/discovery\?view=supplier&ctx=[\w-]+$/);
    await shortcuts.getByRole('link', published).click();
    await expect(supplier.getByRole('combobox', { name: 'وضعیت استعلام' })).toHaveValue(
      'PUBLISHED',
    );
    await supplier.locator('main a[href*="' + detail + '"]').click(transitionTimeout);

    const quote = await submitFirst(supplier, original);
    const receipt = fact(supplier, 'رسید');
    const digest = await receipt.innerText();
    const confidential = [original, refused, amended, stale, peer, removed].flatMap(privateTerms);
    async function reopenOriginal(): Promise<void> {
      const response = await supplier.reload();
      expect(response?.status()).toBe(200);
      await expect(receipt).toHaveText(digest);
      await expect(fact(supplier, 'شناسه پیشنهاد')).toHaveText(quote);
      await expect(fact(supplier, 'نسخه')).toHaveText('۱');
      await expect(supplier.getByLabel(/قیمت واحد/)).toHaveValue('');
      await expect(supplier.getByLabel(/کیفیت/)).toHaveValue('');
      await expect(supplier.getByLabel(/یادداشت اختیاری/)).toHaveValue('');
      for (const body of [await response?.text(), await supplier.content()])
        expectNotDisclosed(body, confidential);
    }
    await reopenOriginal();

    const api = gateway.url + '/v1/rfqs/' + rfqId;
    const { page: buyer, headers: owner } = await visit('buyer');
    async function expectSealed(count: number): Promise<void> {
      const sealed = await request.get(api + '/quotations', { headers: owner, maxRedirects: 0 });
      expect(sealed.status()).toBe(200);
      expect(await sealed.json()).toStrictEqual({
        rfqId,
        opened: false,
        count,
        items: Array.from({ length: count }, () => ({ receivedAt: expect.any(String) })),
      });
    }
    await expectSealed(1);
    expect(await inspect('rememberOriginal')).toStrictEqual({
      quotations: 1,
      receipts: 1,
      writes: 1,
      events: 1,
    });

    const protectedFields = [
      ...confidential,
      quote,
      digest,
      'ciphertext',
      'contentCommitment',
      'receiptTag',
      'previousReceipt',
      'unitPriceMinor',
      'totalPriceMinor',
      'product-marker',
      'کیفیت کالا',
    ];
    async function submitDenied(button: Locator, notice: RegExp): Promise<void> {
      // Inspect the real upstream response before giving it to Chromium. A navigation
      // can otherwise discard the response body even before Playwright resolves it.
      const target = (value: URL) => value.origin === url && value.pathname === detail;
      let body = '';
      let status = 0;
      let attempts = 0;
      const inspectAction = async (route: Route, action: Request): Promise<void> => {
        if (action.method() !== 'POST') return route.fallback();
        attempts += 1;
        const destination = action.url();
        if (!target(new URL(destination))) throw new Error('Unexpected quotation action target');
        const data = action.postDataBuffer();
        if (!data?.length) throw new Error('Missing quotation action body');
        // Forward the original form and session once, without sharing cookies with API probes.
        const upstream = await newApiContext();
        try {
          const response = await upstream.post(destination, {
            headers: await action.allHeaders(),
            data,
            maxRedirects: 0,
            maxRetries: 0,
            ...transitionTimeout,
          });
          status = response.status();
          body = await response.text();
          await route.fulfill({ response });
        } finally {
          await upstream.dispose();
        }
      };
      await supplier.route(target, inspectAction);
      try {
        await button.click();
        await expect(supplier.getByText(notice)).toBeVisible();
      } finally {
        await supplier.unroute(target, inspectAction);
      }
      expect(attempts).toBe(1);
      expect(status).toBe(200);
      expect(body.trim().length).toBeGreaterThan(0);
      expectNotDisclosed(body, protectedFields);
      await expect(button).toHaveCount(0);
    }

    // Keep the person, tenant and CSRF binding of the already reviewed form.
    const pending = await reviewReplacement(supplier, refused);
    const restricted = await setSession(supplier.context(), 'supplier', supplierCsrf, 'DRIVER');
    await submitDenied(pending, /نشست، سازمان یا دسترسی شما تغییر کرده/);
    await expect(receipt).toHaveCount(0);
    const editor = supplier.getByLabel(/نوع درخواست|قیمت واحد|کیفیت|یادداشت اختیاری/);
    await expect(editor).toHaveCount(0);
    expectNotDisclosed(await supplier.content(), confidential);

    const reopened = await supplier.reload();
    // Next can stream the layout before notFound() resolves the session.
    expect([200, 404]).toContain(reopened?.status());
    expect(new URL(supplier.url()).pathname).toBe(detail);
    await expect(supplier.getByRole('heading', { name: '404', exact: true })).toBeVisible();
    await expect(editor).toHaveCount(0);
    for (const body of [await reopened?.text(), await supplier.content()])
      expectNotDisclosed(body, protectedFields);
    const mine = api + '/quotations/mine';
    const deniedReceipt = await request.get(mine, { headers: restricted, maxRedirects: 0 });
    expect(deniedReceipt.status()).toBe(404);
    expectNotDisclosed(await deniedReceipt.text(), protectedFields);
    const deniedRevision = await request.put(mine, {
      headers: {
        ...restricted,
        'Idempotency-Key': randomUUID(),
        'Idempotency-Replay-Deadline': String(Date.now() + 60_000),
      },
      maxRedirects: 0,
      data: {
        expectedRevision: 1,
        content: {
          unitPriceMinor: refused.unit,
          answers: [{ criterionCode: 'QUALITY', answer: refused.answer }],
          note: refused.note,
        },
      },
    });
    expect(deniedRevision.status()).toBe(403);
    expectNotDisclosed(await deniedRevision.text(), protectedFields);
    expect(await inspect('amendmentEvidence')).toStrictEqual({
      originalIntact: true,
      receiptDenied: true,
      approvalChecks: [true],
      putStatuses: [200, 403],
    });

    const activeSupplier = await setSession(supplier.context(), 'supplier', supplierCsrf);
    await reopenOriginal();
    // An authorized member can also lose goods-supply approval before the PUT.
    const unapproved = await reviewReplacement(supplier, refused);
    expect(await inspect('withdrawApproval')).toBe(false);
    await submitDenied(unapproved, /درخواست پذیرفته نشد/);
    // The supplier can still see their local draft, but no sealed terms or new receipt.
    await expect(receipt).toHaveText(digest);
    await expect(fact(supplier, 'نسخه')).toHaveText('۱');
    expectNotDisclosed(await supplier.content(), privateTerms(original));
    await reopenOriginal();
    expect(await inspect('amendmentEvidence')).toStrictEqual({
      originalIntact: true,
      receiptDenied: true,
      approvalChecks: [true, false],
      putStatuses: [200, 403, 422],
    });
    await expectSealed(1);
    expect(await inspect('restoreApproval')).toBe(true);

    const outdated = await pendingReplacement(supplier);
    await (await reviewReplacement(supplier, amended)).click();
    await expect(fact(supplier, 'نسخه')).toHaveText('۲');
    await expect(receipt).toHaveText(/^[0-9a-f]{64}$/);
    const revisedDigest = await receipt.innerText();
    expect(revisedDigest).not.toBe(digest);
    expect(await inspect('amendmentEvidence')).toStrictEqual({
      originalIntact: false,
      receiptDenied: true,
      approvalChecks: [true, false, true],
      putStatuses: [200, 403, 422, 200],
    });
    await expectSealed(1);
    await expect(supplier.getByLabel(/شماره نسخه آخرین رسید/)).toHaveValue('2');
    await expect(supplier.getByLabel(/قیمت واحد/)).toHaveValue('');
    await expect(supplier.getByLabel(/کیفیت/)).toHaveValue('');
    await expect(supplier.getByLabel(/یادداشت اختیاری/)).toHaveValue('');
    await expectRejected(outdated);
    const reloaded = await supplier.reload();
    await expect(receipt).toHaveText(revisedDigest);
    await expect(fact(supplier, 'شناسه پیشنهاد')).toHaveText(quote);
    await expect(fact(supplier, 'نسخه')).toHaveText('۲');
    await expect(supplier.getByLabel(/شماره نسخه آخرین رسید/)).toHaveValue('2');
    for (const body of [await reloaded?.text(), await supplier.content()])
      expectNotDisclosed(body, confidential);
    const own = await request.get(api + '/quotations/mine', {
      headers: activeSupplier,
      maxRedirects: 0,
    });
    expect(own.status()).toBe(200);
    const snapshot: Record<string, unknown> = await own.json();
    expectNotDisclosed(snapshot, [
      ...confidential,
      digest,
      'ciphertext',
      'unitPriceMinor',
      'totalPriceMinor',
    ]);
    expect(snapshot.quotationId).toBe(quote);
    expect(snapshot.revision).toBe(2);
    expect(snapshot.receipt).toBe(revisedDigest);
    expect(snapshot.status).toBe('SUBMITTED');
    await expectSealed(1);

    const { page: other } = await visit('peer');
    await other.goto(detail);
    const otherQuote = await submitFirst(other, peer);
    const { page: withdrawer, headers: withdrawnSupplier } = await visit('withdrawer');
    await withdrawer.goto(detail);
    const withdrawnQuote = await submitFirst(withdrawer, removed);
    const afterWithdrawal = await pendingReplacement(withdrawer);
    await withdrawer.getByLabel(/نوع درخواست/).selectOption('WITHDRAW');
    await withdrawer.getByRole('checkbox', { name: /می‌پذیرم/ }).check();
    await withdrawer.getByRole('button', { name: 'انصراف قطعی' }).click();
    const withdrawn = withdrawer.getByText('انصراف ثبت شده', { exact: true });
    await expect(withdrawn).toBeVisible();
    await expectRejected(afterWithdrawal);
    await withdrawer.reload();
    await expect(withdrawn).toBeVisible();
    await expect(fact(withdrawer, 'شناسه پیشنهاد')).toHaveText(withdrawnQuote);
    await expect(withdrawer.getByLabel(/نوع درخواست/)).toHaveCount(0);

    const { page: stranger, headers: outsider } = await visit('stranger');
    const denied = await stranger.goto(detail);
    await expect(stranger.getByText('استعلام یافت نشد')).toBeVisible();
    await expect(stranger.locator('[name=unitPriceMinor]')).toHaveCount(0);
    const privateReceipts = [
      digest,
      revisedDigest,
      await fact(other, 'رسید').innerText(),
      await fact(withdrawer, 'رسید').innerText(),
      'ciphertext',
    ];
    const sealedFields = [
      ...confidential,
      ...privateReceipts,
      quote,
      otherQuote,
      withdrawnQuote,
      'unitPriceMinor',
      'totalPriceMinor',
    ];
    const privateFields = [...sealedFields, 'product-marker', 'کیفیت کالا'];
    expectNotDisclosed(await denied?.text(), privateFields);

    async function expectReviewDenied(headers: Record<string, string>): Promise<void> {
      const deniedReview = await request.get(api + '/quotations', { headers, maxRedirects: 0 });
      expect(deniedReview.status()).toBe(404);
      expectNotDisclosed(await deniedReview.text(), privateFields);
    }
    await expectReviewDenied(activeSupplier);
    for (const resource of [api, api + '/quotations/mine']) {
      const deniedRead = await request.get(resource, { headers: outsider, maxRedirects: 0 });
      expect(deniedRead.status()).toBe(404);
      expectNotDisclosed(await deniedRead.text(), privateFields);
    }
    const deniedWrite = await request.put(api + '/quotations/mine', {
      headers: {
        ...outsider,
        'Idempotency-Key': randomUUID(),
        'Idempotency-Replay-Deadline': String(Date.now() + 60_000),
      },
      maxRedirects: 0,
      data: {
        content: {
          unitPriceMinor: '123456789',
          answers: [{ criterionCode: 'QUALITY', answer: 'آزمایشی' }],
        },
      },
    });
    expect(deniedWrite.status()).toBe(404);
    expectNotDisclosed(await deniedWrite.text(), privateFields);
    await Promise.all([supplier, other, withdrawer, stranger].map((page) => page.close()));
    await buyer.goto('/');
    const buyerShortcuts = buyer.getByRole('region', { name: 'دسترسی سریع' });
    await expect(buyerShortcuts.getByRole('link', { name: 'استعلام‌های خرید' })).toBeVisible();
    await expect(buyerShortcuts.getByRole('link', published)).toHaveCount(0);
    const buyerDetail = await buyer.goto(detail);
    expectNotDisclosed(await buyerDetail?.text(), sealedFields);
    await openSealedReview(buyer);
    expectNotDisclosed(await buyer.content(), sealedFields);
    const response = await buyer.reload();
    await expect(buyer.getByText(/زمان دریافت پیشنهاد ۱/)).toBeVisible();
    for (const content of [await response?.text(), await buyer.content()])
      expectNotDisclosed(content, sealedFields);
    await expectSealed(2);
    expect(await inspect('evidence')).toStrictEqual({
      putStatuses: [200, 403, 422, 200, 409, 200, 200, 422, 404],
      completed: 2,
      supplierRead: true,
      buyerRead: true,
      submitted: 3,
      revised: 1,
      withdrawn: 1,
      quotations: 3,
      receipts: 4,
      history: [
        { quotationId: quote, revision: 1, receipt: digest, previousReceipt: expect.any(String) },
        { quotationId: quote, revision: 2, receipt: revisedDigest, previousReceipt: digest },
      ],
      revision: 2,
    });

    expect(await inspect('deadline')).toBe('deadline');
    const closeContext = new URL(buyer.url()).searchParams.get('ctx');
    expect(closeContext).toBeTruthy();
    const closedView = ({ origin, pathname, searchParams }: URL): boolean =>
      origin === url &&
      pathname === detail &&
      searchParams.get('side') === 'BUYER' &&
      searchParams.get('ctx') === closeContext &&
      !searchParams.has('review');
    let closeWrites = 0;
    const countClose = (req: Request): void => {
      const target = new URL(req.url());
      if (req.method() === 'POST' && target.origin === url && target.pathname === detail)
        closeWrites++;
    };
    buyer.on('request', countClose);
    const [closeAction, closeDocument] = await Promise.all([
      buyer.waitForRequest((action) => {
        const target = new URL(action.url());
        return action.method() === 'POST' && target.origin === url && target.pathname === detail;
      }, transitionTimeout),
      buyer.waitForEvent('requestfinished', {
        ...transitionTimeout,
        predicate: (req) =>
          req.isNavigationRequest() && req.method() === 'GET' && closedView(new URL(req.url())),
      }),
      buyer.getByRole('button', { name: 'بستن استعلام' }).click(),
    ]);
    const close = await closeAction.response();
    const closedResponse = await closeDocument.response();
    if (!close || !closedResponse) throw new Error('Missing quotation close or document response');
    expect(close.status()).toBe(200);
    expect(closedResponse.status()).toBe(200);
    await expect(buyer).toHaveURL(closedView, transitionTimeout);
    buyer.off('request', countClose);
    expect(closeWrites).toBe(1);
    await expect(fact(buyer, 'وضعیت')).toHaveText('بسته‌شده');
    await openSealedReview(buyer);
    expectNotDisclosed(await buyer.content(), sealedFields);
    await buyer
      .getByLabel(/مرحله بازگشایی/)
      .selectOption({ label: 'درخواست بازگشایی و دریافت کد' });
    await buyer.getByRole('button', { name: 'درخواست بازگشایی', exact: true }).click();
    const openingCode = buyer.getByLabel(/کد محرمانه بازگشایی/);
    await expect(openingCode).toBeVisible();
    const code = await openingCode.inputValue();
    expectNotDisclosed(await buyer.content(), sealedFields);
    await expectSealed(2);

    await buyer.reload();
    await confirmOpening(buyer, code);
    await expect(buyer.getByText(/بازگشایی تأیید نشد/)).toBeVisible();
    expectNotDisclosed(await buyer.content(), [...sealedFields, code]);
    await expectSealed(2);
    expect(await inspect('opening')).toStrictEqual({ opened: [], evaluation: [] });

    const { page: confirmer, headers: reviewer } = await visit('confirmer');
    await confirmer.goto(detail);
    await openSealedReview(confirmer);
    expectNotDisclosed(await confirmer.content(), [...sealedFields, code]);
    const buyerContext = new URL(confirmer.url()).searchParams.get('ctx');
    expect(buyerContext).toBeTruthy();
    const evaluation = ({ origin, pathname, searchParams }: URL): boolean =>
      origin === url &&
      pathname === detail &&
      searchParams.get('ctx') === buyerContext &&
      searchParams.get('side') === 'BUYER' &&
      searchParams.get('review') === '1' &&
      searchParams.get('assess') === '1';
    // Register both observations before the click. A successful write should
    // cause exactly one separate evaluation document request, never a replay.
    let confirmations = 0;
    const countConfirmation = (req: Request): void => {
      const target = new URL(req.url());
      if (req.method() === 'POST' && target.origin === url && target.pathname === detail)
        confirmations++;
    };
    confirmer.on('request', countConfirmation);
    const [documentRequest] = await Promise.all([
      confirmer.waitForEvent('requestfinished', {
        ...transitionTimeout,
        predicate: (req) =>
          req.isNavigationRequest() && req.method() === 'GET' && evaluation(new URL(req.url())),
      }),
      confirmOpening(confirmer, code),
    ]);
    const openedDocument = await documentRequest.response();
    if (!openedDocument) throw new Error('Missing evaluation document response');
    expect(openedDocument.status()).toBe(200);
    await expect(confirmer).toHaveURL(evaluation, transitionTimeout);
    const table = confirmer.getByRole('table', { name: 'مقایسه پیشنهادهای گشوده‌شده' });
    await expect(table).toBeVisible();
    // A comparison alone can render when the evaluator's matrix failed.
    const decisions = confirmer.getByRole('combobox', { name: /تصمیم ارزیاب/ });
    await expect(decisions).toHaveCount(2);
    const discarded = [
      ...privateReceipts,
      code,
      withdrawnQuote,
      ...[original, refused, removed, stale].flatMap(privateTerms),
    ];
    expectNotDisclosed(await confirmer.content(), discarded);
    const opened = await confirmer.reload();
    await expect(table).toBeVisible();
    await expect(decisions).toHaveCount(2);
    confirmer.off('request', countConfirmation);
    expect(confirmations).toBe(1);
    for (const body of [await opened?.text(), await confirmer.content()])
      expectNotDisclosed(body, discarded);
    expect(await inspect('opening')).toStrictEqual({
      opened: [
        { proposedBy: identities.buyer[2], actorId: identities.confirmer[2], quotationCount: 2 },
      ],
      evaluation: [quote, otherQuote].sort(),
    });

    for (const headers of [activeSupplier, withdrawnSupplier, outsider])
      await expectReviewDenied(headers);

    const active = [
      { quotationId: quote, supplierOrganizationId: identities.supplier[0], terms: amended },
      { quotationId: otherQuote, supplierOrganizationId: identities.peer[0], terms: peer },
    ];
    const columns = await table.getByRole('columnheader').allInnerTexts();
    expect(columns).toHaveLength(3);
    for (const { quotationId, terms } of active) {
      const column = columns.indexOf(quotationId);
      expect(column).toBeGreaterThan(0);
      await expect(table.locator(`tbody td:nth-child(${column + 1})`)).toHaveText([
        BigInt(terms.unit).toLocaleString('fa-IR') + ' ریال',
        BigInt(terms.total).toLocaleString('fa-IR') + ' ریال',
        terms.answer,
      ]);
      await expect(confirmer.getByText(terms.note, { exact: true })).toBeVisible();
    }
    const comparison = await request.get(api + '/quotations', {
      headers: reviewer,
      maxRedirects: 0,
    });
    expect(comparison.status()).toBe(200);
    const result: unknown = await comparison.json();
    expectNotDisclosed(result, discarded);
    expect(result).toHaveProperty('items', [expect.anything(), expect.anything()]);
    expect(result).toStrictEqual({
      rfqId,
      opened: true,
      count: 2,
      items: expect.arrayContaining(
        active.map(({ quotationId, supplierOrganizationId, terms }) => ({
          quotationId,
          supplierOrganizationId,
          status: 'SUBMITTED',
          receivedAt: expect.any(String),
          content: {
            unitPriceMinor: terms.unit,
            answers: [{ criterionCode: 'QUALITY', answer: terms.answer }],
            note: terms.note,
          },
        })),
      ),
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
