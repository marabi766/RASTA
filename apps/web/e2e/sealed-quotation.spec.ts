import { fork, type ChildProcess } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { Readable } from 'node:stream';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { issuerServer } from './sealed-quotation.issuer';
import { resolve } from 'node:path';
import { SignJWT } from 'jose';
import { expectNotDisclosed } from '@rasta/testing';
import { SESSION_COOKIE, newCsrfToken, sealSession } from '../src/server/session';
import { rfqProfile } from '../src/test/procurement/profiles';
import { expect, test, type BrowserContext, type Locator, type Page } from './expect';

const rfqId = 'RFQ_01H00000000000000000000000';
const detail = '/procurement/discovery/' + rfqId;
const answer = 'کیفیت ویژه نمونه محرمانه';
const prices = [
  '3002399751580331',
  '9007199254740993',
  '۳٬۰۰۲٬۳۹۹٬۷۵۱٬۵۸۰٬۳۳۱',
  '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳',
];
const identities = {
  supplier: ['ORG-B', 'SUPPLIER', 'USR-APITEST-12345678'],
  stranger: ['ORG-C', 'SUPPLIER', 'USR-APITEST-12345679'],
  buyer: ['ORG-A', 'ORGANIZATION_ADMIN', 'USR-APITEST-12345680'],
} as const;

async function message(child: ChildProcess, channel: Interface): Promise<unknown> {
  return Promise.race([
    once(channel, 'line').then(([value]) => JSON.parse(value) as unknown),
    once(child, 'exit').then(() => {
      throw new Error('Quotation fixture exited');
    }),
  ]);
}

function fact(page: Page, label: string): Locator {
  return page.getByText(label, { exact: true }).locator('..').locator('dd');
}

test('an invited supplier retains one sealed quotation across reload and buyer review', async ({
  browser,
  request,
}) => {
  test.setTimeout(60_000);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const secret = randomBytes(32).toString('hex');
  const kid = 'quotation-test';
  const members = new Map<string, (typeof identities)[keyof typeof identities]>();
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
    ): Promise<{ url: string; child: ChildProcess; channel: Interface }> {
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
      const url = await message(child, channel);
      if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))
        throw new Error('Missing local fixture');
      return { url, child, channel };
    }
    const gateway = await start('services', { NODE_ENV: 'test' });
    const { url } = await start('web', {
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      WEB_COOKIE_SECURE: 'false',
      WEB_REDIS_URL: 'redis://127.0.0.1:1',
      WEB_SESSION_SECRET: secret,
      OIDC_CLIENT_ID: 'rasta-web',
      API_GATEWAY_URL: gateway.url,
    });
    async function visit(
      role: keyof typeof identities,
    ): Promise<{ page: Page; headers: Record<string, string> }> {
      const [organizationId, permission, subject] = identities[role];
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
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
      members.set('Bearer ' + accessToken, identities[role]);
      const value = sealSession(
        {
          subject,
          organizationId,
          username: role,
          accessToken,
          issuedAt: now,
          accessTokenExpiresAt: now + 300,
          refreshToken: 'fixture',
          csrfToken: newCsrfToken(),
        },
        secret,
      );
      const context = await browser.newContext({
        baseURL: url,
        reducedMotion: 'reduce',
        locale: 'fa-IR',
        timezoneId: 'Asia/Tehran',
      });
      contexts.push(context);
      await context.addCookies([
        { name: SESSION_COOKIE, value, url, httpOnly: true, sameSite: 'Strict' },
      ]);
      return {
        page: await context.newPage(),
        headers: { Authorization: 'Bearer ' + accessToken, 'X-Organization-Id': organizationId },
      };
    }
    const { page: supplier } = await visit('supplier');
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
    await supplier.locator('main a[href*="' + detail + '"]').click({ timeout: 15000 });

    await supplier.getByLabel(/قیمت واحد/).fill('۳۰۰۲۳۹۹۷۵۱۵۸۰۳۳۱', { timeout: 5000 });
    await supplier.getByLabel(/کیفیت/).fill(answer);
    await supplier.getByRole('button', { name: 'بازبینی پیشنهاد' }).click();
    const review = supplier.getByRole('region', { name: 'بازبینی نهایی پیشنهاد' });
    await expect(review).toContainText('۳٬۰۰۲٬۳۹۹٬۷۵۱٬۵۸۰٬۳۳۱ ریال');
    await expect(review).toContainText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
    await expect(review).toContainText(answer);
    await review.getByRole('button', { name: 'تأیید و ارسال پیشنهاد محرمانه' }).click();
    const receipt = fact(supplier, 'رسید');
    await expect(receipt).toHaveText(/^[0-9a-f]{64}$/);
    const digest = await receipt.innerText();
    const quote = await fact(supplier, 'شناسه پیشنهاد').innerText();
    await supplier.reload();
    await expect(receipt).toHaveText(digest);
    await expect(fact(supplier, 'شناسه پیشنهاد')).toHaveText(quote);
    await expect(fact(supplier, 'نسخه')).toHaveText('۱');

    const api = gateway.url + '/v1/rfqs/' + rfqId;
    const { page: stranger, headers: outsider } = await visit('stranger');
    const denied = await stranger.goto(detail);
    await expect(stranger.getByText('استعلام یافت نشد')).toBeVisible();
    await expect(stranger.locator('[name=unitPriceMinor]')).toHaveCount(0);
    const sealedFields = [
      ...prices,
      answer,
      digest,
      quote,
      'unitPriceMinor',
      'totalPriceMinor',
      'ciphertext',
    ];
    const privateFields = [...sealedFields, 'product-marker', 'کیفیت کالا'];
    expectNotDisclosed(await denied?.text(), privateFields);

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
    const { page: buyer, headers: owner } = await visit('buyer');
    await buyer.goto('/');
    const buyerShortcuts = buyer.getByRole('region', { name: 'دسترسی سریع' });
    await expect(buyerShortcuts.getByRole('link', { name: 'استعلام‌های خرید' })).toBeVisible();
    await expect(buyerShortcuts.getByRole('link', published)).toHaveCount(0);
    const buyerDetail = await buyer.goto(detail);
    expectNotDisclosed(await buyerDetail?.text(), sealedFields);
    await buyer
      .getByRole('link', { name: 'مشاهده پیشنهادها', exact: true })
      .click({ timeout: 6000 });
    await expect(buyer.getByText('تعداد پیشنهادهای فعال: ۱')).toBeVisible();
    expectNotDisclosed(await buyer.content(), sealedFields);
    const response = await buyer.reload();
    await expect(buyer.getByText(/زمان دریافت پیشنهاد ۱/)).toBeVisible();
    for (const content of [await response?.text(), await buyer.content()])
      expectNotDisclosed(content, sealedFields);
    const sealed = await request.get(api + '/quotations', { headers: owner, maxRedirects: 0 });
    expect(sealed.status()).toBe(200);
    expect(await sealed.json()).toStrictEqual({
      rfqId,
      opened: false,
      count: 1,
      items: [{ receivedAt: expect.any(String) }],
    });
    const evidence = message(gateway.child, gateway.channel);
    gateway.child.send('evidence');
    expect(await evidence).toStrictEqual({
      successfulPuts: 1,
      completed: 1,
      supplierRead: true,
      buyerRead: true,
      submitted: 1,
      quotations: 1,
      receipts: 1,
      receipt: digest,
      revision: 1,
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
