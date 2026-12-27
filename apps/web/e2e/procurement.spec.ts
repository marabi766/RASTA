import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { expectNotDisclosed, guardedFetch } from '@rasta/testing';

import { toJalaliInput } from '../src/lib/format/jalali-input';
import { procurementProfile, rfqProfile } from '../src/test/procurement/profiles';
import { BUYER } from '../src/test/return-fixtures';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from './expect';
import { listenOnLoopback } from './fixtures/loopback-http';
import { ProcurementHandoffs, replayFinalization } from './fixtures/procurement-handoffs';
import { ProcurementIssuance } from './fixtures/procurement-issuance';
import { buyer, currentMember, supplier } from './fixtures/procurement-session';
import { isFixtureSession, signInMember } from './fixtures/settlement-session';
import { installLiveSession } from './live-session';

function fact(region: Locator, label: string): Locator {
  return region.getByText(label, { exact: true }).locator('..').locator('dd');
}

async function followQualifyingDemand(
  page: Page,
  productId: string,
  windowUrl: URL,
): Promise<void> {
  const main = page.getByRole('main');
  const demand = main.getByRole('region', { name: 'نیاز', exact: true });
  const aggregation = main.getByRole('region', { name: 'پنجره تجمیع', exact: true });
  const link = aggregation.getByRole('link', { name: /پنجره تجمیع/ });
  const issue = main.getByRole('region', { name: 'صدور استعلام محرمانه', exact: true });
  const receipt = main.getByRole('link', { name: /مشاهده استعلام/ });
  const windowId = windowUrl.pathname.slice(windowUrl.pathname.lastIndexOf('/') + 1);
  await expect(fact(demand, 'کالا')).toHaveText(productId);
  await expect(fact(demand, 'مقدار درخواستی شما')).toHaveText('۳ واحد پایه کالا');
  await expect(link).toHaveAttribute('href', windowUrl.pathname);
  await expect(receipt).toHaveCount(0);
  await expect(issue).toHaveCount(0);
  await link.click();
  await expect(page).toHaveURL(windowUrl.href);
  await expect(fact(aggregation, 'وضعیت')).toHaveText('پنجره باز');
  await expect(receipt).toHaveCount(0);
  await expect(issue).toHaveCount(0);
  await page.reload();
  await expect(page).toHaveURL(windowUrl.href);
  await expect(fact(aggregation, 'شناسه')).toHaveText(windowId);
  await expect(fact(aggregation, 'کالا')).toHaveText(productId);
  await expect(fact(aggregation, 'شمار نیازهای زنده')).toHaveText('۲');
  await expect(fact(aggregation, 'جمع مقدار نیازهای زنده')).toHaveText('۵');
  await expect(fact(aggregation, 'مقدار باقی‌مانده تا آستانه')).toHaveText('۰');
  await expect(fact(aggregation, 'وضعیت')).toHaveText('پنجره باز');
  await expect(receipt).toHaveCount(0);
  await expect(issue).toHaveCount(0);
}

test('تکمیل آستانه تجمیع با ثبت صریح نیاز دوم و بدون صدور خودکار استعلام', async ({
  context,
  page,
}) => {
  test.skip(process.env.WEB_LIVE_STACK_E2E !== 'true', 'Requires live identity and procurement');
  const productId = 'PRD_' + randomUUID().replaceAll('-', '').slice(0, 26).toUpperCase();
  const note = 'نیاز آزمایشی به قطعه یدکی';
  await installLiveSession(context, 'orgAdmin');
  await page.goto('/procurement/demands');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const main = page.getByRole('main');
  const form = main.getByRole('region', { name: 'ثبت نیاز تازه', exact: true });
  const product = form.locator('input[name="productId"]');
  const quantity = form.locator('input[name="quantity"]');
  const submit = form.getByRole('button', { name: 'ثبت نیاز', exact: true });
  const demand = main.getByRole('region', { name: 'نیاز', exact: true });
  const aggregation = main.getByRole('region', { name: 'پنجره تجمیع', exact: true });
  const link = aggregation.getByRole('link', { name: /پنجره تجمیع/ });
  const demandUrl = /\/procurement\/demands\/DMD_/;

  // Count browser writes even if the server deduplicates a repeated submission.
  const writes: string[] = [];
  page.on('request', (request) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) writes.push(request.method());
  });
  await product.fill(productId);
  await quantity.fill('2');
  await form.locator('[name="note"]').fill(note);
  await submit.click();

  await expect(page).toHaveURL(demandUrl);
  const firstDemand = new URL(page.url()).pathname;
  await expect(fact(demand, 'کالا')).toHaveText(productId);
  await expect(fact(demand, 'مقدار درخواستی شما')).toHaveText('۲ واحد پایه کالا');
  await expect(fact(demand, 'یادداشت')).toHaveText(note);
  await link.click();
  await expect(page).toHaveURL(/\/procurement\/discovery\/aggregations\/AGG_/);
  const windowUrl = new URL(page.url());
  const windowId = windowUrl.pathname.slice(windowUrl.pathname.lastIndexOf('/') + 1);
  await expect(fact(aggregation, 'شناسه')).toHaveText(windowId);
  await expect(fact(aggregation, 'کالا')).toHaveText(productId);
  await expect(fact(aggregation, 'شمار نیازهای زنده')).toHaveText('۱');
  await expect(fact(aggregation, 'جمع مقدار نیازهای زنده')).toHaveText('۲');
  await expect(fact(aggregation, 'آستانه')).toHaveText('۵');
  await expect(fact(aggregation, 'مقدار باقی‌مانده تا آستانه')).toHaveText('۳');
  await expect(main.getByRole('region', { name: 'صدور استعلام محرمانه', exact: true })).toHaveCount(
    0,
  );

  await main.getByRole('link', { name: 'ثبت نیاز برای همین کالا', exact: true }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get('fromAggregation') === windowId);
  await expect(product).toHaveValue(productId);
  await expect(product).toHaveJSProperty('readOnly', true);
  await expect(quantity).toHaveValue('');
  const preview = form.getByRole('region', { name: 'برآورد تجمیع' });
  expect(writes).toEqual(['POST']);
  await preview.getByRole('button', { name: 'درج مقدار باقی‌مانده تا آستانه (۳)' }).click();
  await expect(quantity).toHaveValue('3');
  await expect(fact(preview, 'جمع هنگام بارگذاری')).toHaveText('۲');
  await expect(fact(preview, 'جمع برآوردی با نیاز شما')).toHaveText('۵');
  await expect(fact(preview, 'مقدار باقی‌مانده تا آستانه')).toHaveText('۰');
  expect(writes).toEqual(['POST']);

  await submit.click();
  await expect(page).toHaveURL(demandUrl);
  expect(new URL(page.url()).pathname).not.toBe(firstDemand);
  expect(writes).toEqual(['POST', 'POST']);
  await followQualifyingDemand(page, productId, windowUrl);
  expect(writes).toEqual(['POST', 'POST']);
});

// Run the built portal against a loopback gateway. Profiles are cached
// for the life of each Next process, so the disabled profile needs its own server.
async function startPortal(
  profile: string,
  api: string,
  secret: string,
  children: ChildProcess[],
): Promise<string> {
  const child = fork(resolve(__dirname, 'fixtures/settlement-portal.mjs'), [], {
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
      OIDC_ISSUER_URL: api,
      API_GATEWAY_URL: api,
      RASTA_PROVINCE_PROFILE: profile,
    },
  });
  children.push(child);
  const output = child.stdio[3];
  if (!(output instanceof Readable)) throw new Error('Missing fixture channel');
  const channel = createInterface({ input: output });
  const [origin] = await Promise.race([
    once(channel, 'line'),
    once(child, 'exit').then(() => {
      throw new Error('Portal stopped during startup');
    }),
  ]);
  channel.close();
  if (typeof origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin))
    throw new Error('Invalid portal origin');
  return origin;
}

test('evaluated buyer RFQs open read-only and reject supplier and disabled-profile reuse', async ({
  context,
  page,
}) => {
  test.setTimeout(60_000);
  const organizationId = BUYER;
  const secret = randomBytes(32).toString('hex');
  const quotationClosingAt = '2026-12-20T08:00:00.000Z';
  const records = ['RFQ-3', 'RFQ-2', 'RFQ-1'].map((id) => {
    const published = id === 'RFQ-2';
    return {
      id,
      organizationId,
      aggregationId: 'AGG-' + id.slice(-1),
      productId: 'product-' + id,
      procurementNature: 'INQUIRY',
      status: published ? 'PUBLISHED' : 'EVALUATED',
      version: published ? 1 : 4,
      issuedAt: '2026-12-16T08:00:00.000Z',
      quotationClosingAt,
      closedAt: published ? null : quotationClosingAt,
      cancelledAt: null,
      totalQuantity: 3,
      criteria: [
        {
          code: 'QUALITY',
          label: 'کیفیت کالا',
          weightBp: 10000,
          scoringMethod: 'MANUAL_SCORE',
          maxScore: 10,
        },
      ],
    };
  });

  const writes: string[] = [];
  const reads: string[] = [];
  page.on('request', (request) => {
    if (!['GET', 'HEAD'].includes(request.method())) writes.push(request.method());
  });
  const gateway = listenOnLoopback((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method !== 'GET') writes.push(request.method ?? 'unknown');
    let body: unknown;
    if (request.method === 'GET' && request.url === '/v1/users/me') {
      body = currentMember(request.headers['x-organization-id'], request.headers.authorization);
    } else if (url.pathname.startsWith('/v1/rfqs')) {
      reads.push(url.pathname + url.search);
      if (
        request.method === 'GET' &&
        isFixtureSession(request.headers['x-organization-id'], request.headers.authorization) &&
        request.headers['x-organization-id'] === organizationId
      ) {
        if (url.pathname === '/v1/rfqs' && url.searchParams.get('side') === 'BUYER') {
          const status = url.searchParams.get('status');
          body = {
            items: records.filter((row) => !status || row.status === status),
            nextCursor: null,
          };
        } else {
          body = records.find((row) => url.pathname === '/v1/rfqs/' + row.id);
        }
      }
    }
    response.writeHead(body ? 200 : 404, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body ?? { code: 'NOT_FOUND' }));
  });

  async function visitHome(origin: string, accessToken: string): Promise<void> {
    await signInMember(context, origin, secret, {
      subject: 'fixture',
      organizationId,
      accessToken,
    });
    await page.goto(origin);
    await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  }

  const children: ChildProcess[] = [];
  try {
    await once(gateway, 'listening');
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const api = 'http://127.0.0.1:' + address.port;
    const origin = await startPortal(rfqProfile, api, secret, children);
    const shortcuts = page.locator('[aria-labelledby="home-shortcuts"]');
    const full = shortcuts.getByRole('link', { name: 'استعلام‌های خرید', exact: true });
    const filtered = shortcuts.getByRole('link', { name: 'استعلام‌های ارزیابی‌شده', exact: true });
    await visitHome(origin, buyer);
    await expect(full).toBeVisible();
    await expect(full).toHaveAttribute('href', /^\/procurement\/discovery\?view=buyer&ctx=[\w-]+$/);
    await expect(filtered).toBeVisible();
    await expect(filtered).toHaveAttribute(
      'href',
      /^\/procurement\/discovery\?view=buyer&status=EVALUATED&ctx=[\w-]+$/,
    );
    const fullHref = await full.getAttribute('href');
    const href = await filtered.getAttribute('href');
    if (!fullHref || !href) throw new Error('Missing buyer RFQ destination');
    const main = page.getByRole('main');
    const details = main.locator('a[href^="/procurement/discovery/RFQ-"]');
    expect(reads).toEqual([]);
    await full.click();
    await expect(main.locator('#rfq-status')).toHaveValue('');
    await expect(details).toHaveText([/RFQ-3/, /RFQ-2/, /RFQ-1/]);
    expect(new Set(reads)).toEqual(new Set(['/v1/rfqs?side=BUYER&limit=20']));

    reads.length = 0;
    await page.goto(origin);
    await filtered.click();
    await expect(main.locator('#rfq-status')).toHaveValue('EVALUATED');
    await expect(details).toHaveText([/RFQ-3/, /RFQ-1/]);
    await expect(main.getByText(/RFQ-2/)).toHaveCount(0);
    const list = '/v1/rfqs?side=BUYER&limit=20&status=EVALUATED';
    expect(reads).toContain(list);
    await details.last().click();
    const detail = main.getByRole('region', { name: 'مشخصات استعلام' });
    await expect(fact(detail, 'شناسه استعلام')).toHaveText('RFQ-1');
    await expect(fact(detail, 'وضعیت')).toHaveText('ارزیابی‌شده');
    expect(new Set(reads)).toEqual(new Set([list, '/v1/rfqs/RFQ-1']));
    await expect(main.getByRole('link', { name: 'بازگشت به استعلام‌های سازمان' })).toHaveAttribute(
      'href',
      href,
    );

    const disabled = await startPortal(procurementProfile, api, secret, children);
    for (const [site, token, allowed] of [
      [origin, supplier, 'دعوت‌نامه‌های استعلام قیمت'],
      [disabled, buyer, 'تجمیع نیازهای خرید'],
    ] as const) {
      reads.length = 0;
      await visitHome(site, token);
      await expect(shortcuts.getByRole('link', { name: allowed, exact: true })).toBeVisible();
      await expect(full).toHaveCount(0);
      await expect(filtered).toHaveCount(0);
      for (const destination of [fullHref, href]) {
        const denied = await page.goto(site + destination);
        if (site === disabled) {
          expect(denied?.status()).toBe(404);
          expect(denied?.headers()['cache-control']).toContain('no-store');
          await expect(page).toHaveTitle('صفحه پیدا نشد');
        } else {
          // Next can stream the shell before the role check calls notFound().
          await expect(page.getByRole('heading', { name: '404', exact: true })).toBeVisible();
        }
        await expect(details).toHaveCount(0);
        expect(reads).toEqual([]);
      }
    }
    expect(writes).toEqual([]);
  } finally {
    for (const child of children) if (child.connected) child.disconnect();
    gateway.close();
    gateway.closeAllConnections();
  }
});

async function withRfqPortal<Actor extends string>(
  browser: Browser,
  fixture: Pick<ProcurementHandoffs, 'reply'> & {
    member(actor: Actor): ReturnType<ProcurementHandoffs['member']>;
  },
  run: (
    visit: (actor: Actor) => Promise<Page>,
    origin: string,
    port: number,
    secret: string,
  ) => Promise<void>,
): Promise<void> {
  const gateway = listenOnLoopback((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const reply = fixture.reply(
        request.method,
        request.url,
        request.headers,
        Buffer.concat(chunks),
      );
      if (reply === 'disconnect') {
        response.destroy();
        return;
      }
      response.writeHead(reply.status, {
        'content-type': 'application/json',
        'cache-control': 'private, no-store',
      });
      response.end(JSON.stringify(reply.data));
    });
  });
  const secret = randomBytes(32).toString('hex');
  const children: ChildProcess[] = [];
  const contexts: BrowserContext[] = [];
  try {
    await once(gateway, 'listening');
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const api = 'http://127.0.0.1:' + address.port;
    const origin = await startPortal(rfqProfile, api, secret, children);
    async function visit(actor: Actor): Promise<Page> {
      const context = await browser.newContext({
        baseURL: origin,
        locale: 'fa-IR',
        timezoneId: 'Asia/Tehran',
        reducedMotion: 'reduce',
      });
      context.setDefaultTimeout(6500);
      contexts.push(context);
      await signInMember(context, origin, secret, fixture.member(actor));
      return context.newPage();
    }

    await run(visit, origin, address.port, secret);
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    for (const child of children) if (child.connected) child.disconnect();
    gateway.close();
    gateway.closeAllConnections();
  }
}

test('grouped RFQ issuance requires explicit review, replays a lost receipt and excludes another buyer', async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const fixture = new ProcurementIssuance();
  const { demands, productId, aggregationId, rfqId, writes } = fixture;
  const windowPath = '/procurement/discovery/aggregations/' + aggregationId;
  const confidential = [productId, ...demands.map(({ id }) => id), 'کیفیت کالا', 'ORG-B'];

  await withRfqPortal(browser, fixture, async (visit, origin) => {
    const requester = await visit('requester');
    const outsider = await visit('foreignBuyer');
    const main = requester.getByRole('main');
    const issue = main.getByRole('region', { name: 'صدور استعلام محرمانه', exact: true });
    const posts: string[] = [];
    requester.on('request', (request) => {
      if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
    });

    async function denied(
      path: string,
      title: string,
      apiPath: string,
      hidden: string,
    ): Promise<void> {
      const start = fixture.foreignReads.length;
      const response = await outsider.goto(path);
      if (!response) throw new Error('Missing buyer denial response');
      const content = outsider.getByRole('main');
      await expect(content).toContainText(title);
      expect(response.headers()['cache-control']).toContain('no-store');
      // A refused parent must not trigger a contributions or quotations request.
      const ownOrganization = '/v1/organizations/' + fixture.member('foreignBuyer').organizationId;
      expect(fixture.foreignReads.slice(start).filter((read) => read !== ownOrganization)).toEqual([
        apiPath,
      ]);
      await expect(
        content.getByRole('region', { name: 'صدور استعلام محرمانه', exact: true }),
      ).toHaveCount(0);
      expectNotDisclosed(await response.text(), [...confidential, hidden]);
      expectNotDisclosed(await outsider.content(), [...confidential, hidden]);
    }

    await test.step('the second receipt reaches the threshold without issuing', async () => {
      await requester.goto('/procurement/demands/' + demands[1].id);
      await expect(requester.locator('html')).toHaveAttribute('dir', 'rtl');
      await followQualifyingDemand(requester, productId, new URL(windowPath, origin));
      expect(posts).toEqual([]);
      expect(writes).toEqual([]);
    });

    await test.step('only the owner can review the closed group and its two contributions', async () => {
      fixture.closeWindow();
      await requester.reload();
      await expect(issue).toBeVisible();
      await denied(
        windowPath + '?contributions=1',
        'پنجره تجمیع یافت نشد',
        fixture.aggregationPath,
        rfqId,
      );
      await main.getByRole('link', { name: 'مشاهده نیازهای این تجمیع' }).click();
      const contributions = main.getByRole('region', { name: 'نیازهای این تجمیع', exact: true });
      await expect(contributions.getByRole('listitem')).toHaveCount(2);
      for (const { id } of demands)
        await expect(contributions.getByText(id, { exact: true })).toBeVisible();
      await issue.getByLabel(/ماهیت خرید/).selectOption('INQUIRY');
      const deadline = toJalaliInput(fixture.day + 'T15:30');
      await issue.getByLabel(/مهلت دریافت پیشنهادها/).fill(deadline);
      await issue.getByLabel(/شناسه سازمان‌های دعوت/).fill('ORG-B');
      await issue.getByLabel(/کد معیار/).fill('QUALITY');
      await issue.getByLabel(/عنوان معیار/).fill('کیفیت کالا');
      await issue.getByLabel(/روش امتیازدهی/).selectOption('MANUAL_SCORE');
      await issue.getByLabel(/حداکثر امتیاز/).fill('۱۰');
      await issue.getByLabel(/وزن به واحد پایه/).fill('۱۰۰۰۰');
      await issue.getByRole('button', { name: 'بازبینی استعلام محرمانه' }).click();
      const review = issue.getByRole('region', { name: 'بازبینی استعلام محرمانه' });
      await expect(fact(review, 'شناسه تجمیع')).toHaveText(aggregationId);
      await expect(fact(review, 'کالا')).toHaveText(productId);
      await expect(fact(review, 'شمار نیازهای زنده')).toHaveText('۲');
      await expect(fact(review, 'جمع مقدار نیازهای زنده')).toHaveText('۵');
      await expect(review).toContainText(deadline);
      await expect(review).toContainText('ORG-B');
      await expect(review).toContainText('کیفیت کالا');
      await expect(main.getByRole('link', { name: /مشاهده استعلام/ })).toHaveCount(0);
      expect(posts).toEqual([]);
      expect(writes).toEqual([]);
    });

    await test.step('an explicit retry recovers the original issuance after the response is lost', async () => {
      await issue.getByRole('button', { name: 'تأیید و صدور استعلام محرمانه' }).click();
      await expect(issue).toContainText('نتیجه صدور هنوز تأیید نشده است');
      await expect(issue.getByRole('link', { name: /مشاهده استعلام/ })).toHaveCount(0);
      expect(posts).toEqual([windowPath]);
      expect(writes).toEqual([
        {
          actor: 'requester',
          method: 'POST',
          path: fixture.aggregationPath + '/rfq',
          key: expect.stringMatching(/^\S+$/),
          deadline: expect.stringMatching(/^\d+$/),
          body: fixture.command,
        },
      ]);
      await issue.getByRole('button', { name: 'ارسال دوباره همین درخواست' }).click();
      await expect(issue).toContainText('صدور استعلام تأیید شد.');
      expect(writes).toHaveLength(2);
      expect(writes[1]).toEqual(writes[0]);
      await issue.getByRole('link', { name: 'مشاهده استعلام' }).click();
      await expect(fact(main, 'شناسه استعلام')).toHaveText(rfqId);
      await expect(fact(main, 'کالا')).toHaveText(productId);
      await expect(fact(main, 'مقدار هنگام انتشار')).toHaveText('۵');
      await requester.reload();
      await expect(fact(main, 'شناسه استعلام')).toHaveText(rfqId);
      await denied(requester.url(), 'استعلام یافت نشد', fixture.rfqPath, aggregationId);
    });

    await test.step('both demands and the group resolve to one RFQ without another write', async () => {
      for (const path of [windowPath, ...demands.map(({ id }) => '/procurement/demands/' + id)]) {
        await requester.goto(path);
        const link = main.getByRole('link', { name: /مشاهده استعلام/ });
        await expect(link).toHaveCount(1);
        await expect(link).toContainText(rfqId);
        await expect(issue).toHaveCount(0);
        await link.click();
        await expect(fact(main, 'شناسه استعلام')).toHaveText(rfqId);
      }
      expect(posts).toEqual([windowPath, windowPath]);
      expect(writes).toHaveLength(2);
    });
  });
});

// ADR-070 keeps approval commands disconnected in the portal. Exercise the
// final-step protocol on loopback and follow both read models in the real UI.
// Fixed strings keep the total above Number.MAX_SAFE_INTEGER exact in both outcomes.
const unitPrice = '۳٬۰۰۲٬۳۹۹٬۷۵۱٬۵۸۰٬۳۳۱';
const amount = '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳';

async function assertAmounts(region: Locator): Promise<void> {
  await expect(fact(region, 'مقدار')).toHaveText('۳');
  await expect(fact(region, 'قیمت واحد')).toContainText(unitPrice);
  await expect(fact(region, 'مبلغ کل')).toContainText(amount);
}

async function assertSelectedTerms(
  region: Locator,
  terms: ProcurementHandoffs['terms'],
): Promise<void> {
  await expect(fact(region, 'نسخه استعلام')).toHaveText('۴');
  await expect(fact(region, 'شناسه تأمین‌کننده')).toHaveText(terms.supplierOrganizationId);
  await expect(fact(region, 'شناسه پیشنهاد')).toHaveText(terms.quotationId);
  await expect(fact(region, 'نسخه پیشنهاد')).toHaveText('۱');
  await assertAmounts(region);
}

async function assertRedactedDenial(
  confidential: readonly string[],
  response: Response,
  status = 404,
): Promise<void> {
  expect(response.status).toBe(status);
  expectNotDisclosed(await response.text(), confidential);
}

type HandoffActor = Parameters<ProcurementHandoffs['member']>[0];
type HandoffReply = ReturnType<ProcurementHandoffs['reply']>;
const selectionTimeoutMs = 6500;

// Two distinct buyer sessions share one grouped RFQ. As with the independent
// grant below, only the loopback test API accepts the approval command.
class CompetingSelections extends ProcurementHandoffs {
  private readonly buyer = super.member('requester');
  private readonly subject = 'USR-APITEST-12345683';
  private readonly evaluator = {
    subject: this.subject,
    organizationId: this.buyer.organizationId,
    accessToken: actingAccessToken(this.buyer.organizationId, ['ORGANIZATION_ADMIN'], {
      sub: this.subject,
      rasta_uid: this.subject,
    }),
  };
  private readonly rfq = '/v1/rfqs/' + this.terms.rfqId;
  readonly selectionPath = this.rfq + '/purchase-order';
  readonly secondReason = 'قیمت پیشنهادی برای تمام مقدار نیاز کمتر است';
  readonly secondProposal = {
    expectedVersion: this.terms.rfqVersion,
    quotationId: this.alternative.quotationId,
    justification: this.secondReason,
  };
  readonly evaluatorReads: string[] = [];
  private readonly reviewed = new Map<string, unknown>();
  private accepted?: { actor: string; key: string };

  override member(actor: HandoffActor | 'evaluator'): ReturnType<ProcurementHandoffs['member']> {
    return actor === 'evaluator' ? this.evaluator : super.member(actor);
  }

  override reply(...args: Parameters<ProcurementHandoffs['reply']>): HandoffReply {
    const [method, path, headers, body] = args;
    const { authorization } = headers;
    const second = authorization === 'Bearer ' + this.evaluator.accessToken;
    const buyer = authorization === 'Bearer ' + this.buyer.accessToken;
    const denied = { status: 404, data: { code: 'NOT_FOUND' } };
    if ((!second && !buyer) || headers['x-organization-id'] !== this.buyer.organizationId)
      return path === this.selectionPath ? denied : super.reply(...args);
    if (method === 'GET' && second) {
      // Reuse only the fixture's organization-wide read models. Never share
      // another member's commands, receipts, inbox or private supplier views.
      if (
        !path ||
        !['', '/evaluation', '/quotations', '/purchase-order-approvals'].some(
          (suffix) => path === this.rfq + suffix,
        )
      )
        return denied;
      this.evaluatorReads.push(path);
      return super.reply(
        method,
        path,
        { ...headers, authorization: 'Bearer ' + this.buyer.accessToken },
        body,
      );
    }
    if (
      method !== 'POST' ||
      (path !== this.selectionPath && path !== this.selectionPath + '/approval-preview')
    )
      return super.reply(...args);

    let payload: unknown;
    try {
      payload = JSON.parse(body.toString());
    } catch {
      return denied;
    }
    if (typeof payload !== 'object' || !payload || Array.isArray(payload)) return denied;
    const actor = second ? this.evaluator.subject : this.buyer.subject;
    const key = headers['idempotency-key'];
    if (path !== this.selectionPath) {
      if (this.snapshot.status !== 'EVALUATED' || key !== undefined) return denied;
      if (second && !isDeepStrictEqual(payload, this.secondProposal)) return denied;
      const {
        quotationId,
        supplierOrganizationId,
        content: { unitPriceMinor },
      } = this.alternative;
      const reply = second
        ? {
            status: 200,
            data: {
              ...this.terms,
              quotationId,
              supplierOrganizationId,
              unitPriceMinor,
              amountMinor: (BigInt(unitPriceMinor) * BigInt(this.terms.quantity)).toString(),
              steps: this.steps,
            },
          }
        : super.reply(...args);
      if (reply !== 'disconnect' && reply.status === 200)
        this.reviewed.set(actor, { ...payload, expectedRevision: this.terms.revision });
      return reply;
    }
    if (typeof key !== 'string' || !key || !this.reviewed.has(actor)) return denied;
    const replay = this.accepted?.actor === actor && this.accepted.key === key;
    if (!isDeepStrictEqual(payload, this.reviewed.get(actor)))
      return replay ? { status: 409, data: { code: 'IDEMPOTENCY_KEY_REUSED' } } : denied;
    if (!replay) {
      if (this.snapshot.history !== 'none' || this.snapshot.status !== 'EVALUATED')
        return {
          status: 409,
          data: { code: 'CONFLICT', details: [{ path: 'purchaseOrder', code: 'APPROVAL_STALE' }] },
        };
      // The pending round and the eventual PO in this scenario are bound to
      // the first ranked bid. Never serve them for a different selection.
      if (!('quotationId' in payload) || payload.quotationId !== this.terms.quotationId)
        throw new Error('Selection differs from the frozen approval terms');
      this.accepted = { actor, key };
      this.snapshot.history = 'pending';
    }
    return { status: 202, data: { approvalId: this.approvalId } };
  }

  override fetchAs(
    port: number,
    actor: HandoffActor | 'evaluator',
    path: string,
    command?: { key: string; body: unknown },
  ): Promise<Response> {
    if (actor !== 'evaluator') return super.fetchAs(port, actor, path, command);
    if (!path.startsWith('/v1/')) throw new Error('Expected a local API path');
    return guardedFetch('http://127.0.0.1:' + port + path, {
      method: command ? 'POST' : 'GET',
      signal: AbortSignal.timeout(selectionTimeoutMs),
      headers: {
        authorization: 'Bearer ' + this.evaluator.accessToken,
        'x-organization-id': this.evaluator.organizationId,
        ...(command && { 'content-type': 'application/json', 'idempotency-key': command.key }),
      },
      ...(command && { body: JSON.stringify(command.body) }),
    });
  }
}

test('grouped RFQ handoffs protect sealed and awarded terms across roles', async ({ browser }) => {
  test.setTimeout(60_000);
  const fixture = new CompetingSelections();
  const { snapshot, terms, approvalId, purchaseOrderId, alternative, repriced } = fixture;
  const { rfqId, quotationId, supplierOrganizationId } = terms;
  const rfq = '/v1/rfqs/' + rfqId;
  const { quotation, withdrawal, revision, openingRequest, finalize, writes, keys } = fixture;
  const { withdrawingBid, withdrawingReceipt } = fixture;
  async function assertStaleQuotation(region: Locator): Promise<void> {
    await expect(region.getByRole('alert')).toContainText(
      'نسخه یا وضعیت پیشنهاد تغییر کرده است. این فرم دیگر معتبر نیست.',
    );
    await expect(region.getByRole('combobox', { name: /نوع درخواست/ })).toHaveCount(0);
    await expect(region.getByLabel(/قیمت واحد/)).toHaveCount(0);
  }

  const beforeOpening = [quotation, withdrawal, revision];
  const throughOpening = [...beforeOpening, openingRequest];
  const detail = '/procurement/discovery/' + rfqId;
  const prices = [terms.unitPriceMinor, terms.amountMinor, unitPrice, amount];
  const otherBid = [
    alternative.quotationId,
    alternative.supplierOrganizationId,
    alternative.content.unitPriceMinor,
    '۲٬۵۰۰٬۰۰۰',
    '7500000',
    '۷٬۵۰۰٬۰۰۰',
    alternative.content.answers[0].answer,
  ];
  const otherSuppliers = [
    ...prices,
    ...otherBid,
    fixture.answer,
    supplierOrganizationId,
    quotationId,
    fixture.receipt,
  ];
  const withdrawnTerms = [
    withdrawingBid.content.unitPriceMinor,
    '۱٬۳۴۵٬۶۷۸',
    '4037034',
    '۴٬۰۳۷٬۰۳۴',
    withdrawingBid.content.answers[0].answer,
  ];
  const withdrawn = [
    ...withdrawnTerms,
    withdrawingBid.quotationId,
    withdrawingBid.supplierOrganizationId,
    withdrawingReceipt.contentCommitment,
    withdrawingReceipt.receipt,
  ];
  const sealed = [...otherSuppliers, ...withdrawn];

  await withRfqPortal(browser, fixture, async (visit, origin, port, secret) => {
    const requester = await visit('requester');
    const main = requester.getByRole('main');
    const invited = await visit('invited');
    const approver = await visit('approver');
    const foreignApprover = await visit('foreignApprover');
    const foreignBuyer = await visit('foreignBuyer');
    const restrictedBuyer = await visit('restrictedBuyer');
    const fetchAs = fixture.fetchAs.bind(fixture, port);
    const step = '/v1/purchase-order-approvals/' + approvalId;
    const decisionPath = step + '/decision';
    const recoveryPath = decisionPath + '/receipt';
    const historyPath = rfq + '/purchase-order-approvals';
    const grant = { key: randomUUID(), body: { decision: 'GRANT' } };
    const awardedTerms = { ...terms };
    const deniedActors = ['foreignApprover', 'foreignBuyer', 'restrictedBuyer', 'invited'] as const;
    const confidential = [
      ...sealed,
      approvalId,
      purchaseOrderId,
      fixture.reason,
      fixture.secondReason,
      grant.key,
    ];
    const assertDenied = assertRedactedDenial.bind(null, confidential);
    await test.step('follow the two grouped demands into their issued RFQ', async () => {
      await requester.goto('/procurement/discovery/aggregations/' + fixture.aggregationId);
      await expect(requester.locator('html')).toHaveAttribute('dir', 'rtl');
      await main.getByRole('link', { name: 'مشاهده نیازهای این تجمیع' }).click();
      for (const id of ['DMD-1', 'DMD-2'])
        await expect(main.getByText(id, { exact: true })).toBeVisible();
      await main.getByRole('link', { name: /مشاهده استعلام/ }).click();
      await expect(fact(main, 'شناسه استعلام')).toHaveText(rfqId);
      expectNotDisclosed(await requester.content(), sealed);
    });

    await test.step('supplier reviews exact amounts and a refused submission produces no receipt', async () => {
      await invited.goto(detail + '?side=SUPPLIER');
      await invited.getByLabel(/قیمت واحد/).fill('۳۰۰۲۳۹۹۷۵۱۵۸۰۳۳۱');
      await invited.getByLabel(/کیفیت/).fill(fixture.answer);
      await invited.getByRole('button', { name: 'بازبینی پیشنهاد' }).click();
      const review = invited.getByRole('region', { name: 'بازبینی نهایی پیشنهاد' });
      await expect(review).toContainText(unitPrice);
      await expect(review).toContainText(amount);
      await expect(review).toContainText(fixture.answer);
      await review.getByRole('button', { name: 'تأیید و ارسال پیشنهاد محرمانه' }).click();
      await assertStaleQuotation(invited.getByRole('main'));
      expect(writes).toEqual([quotation]);
      expectNotDisclosed(await invited.content(), [fixture.receipt, quotationId]);
      expectNotDisclosed(decodeURIComponent(invited.url()), [...prices, fixture.answer]);
    });

    await test.step('the submitted snapshot shows the invited supplier its receipt only', async () => {
      snapshot.submitted = true;
      const page = invited.getByRole('main');
      await invited.goto(detail + '?side=SUPPLIER');
      await expect(fact(page, 'رسید')).toHaveText(fixture.receipt);
      await expect(fact(page, 'شناسه پیشنهاد')).toHaveText(quotationId);
      await expect(fact(page, 'نسخه')).toHaveText('۱');
      expectNotDisclosed(await (await invited.reload())?.text(), [
        ...prices,
        fixture.answer,
        ...otherBid,
        ...withdrawn,
      ]);
    });

    // Preserve the buyer's page context, as a saved link from the closing form would.
    const opening = new URL(requester.url());
    opening.searchParams.set('side', 'BUYER');
    opening.searchParams.set('opening', '1');
    opening.searchParams.delete('from');
    expect(opening.searchParams.has('ctx')).toBe(true);
    await test.step('a premature opening deep link cannot expose any sealed terms', async () => {
      const early = await requester.goto(opening.href);
      await expect(main).toContainText('وضعیت استعلام تغییر کرده است. بازگشایی در دسترس نیست.');
      await expect(main.getByRole('button', { name: 'درخواست بازگشایی' })).toHaveCount(0);
      expectNotDisclosed(await early?.text(), sealed);
      expect(fixture.reads).not.toContain('requester ' + rfq + '/quotations');
      await requester.goto(detail + '?side=BUYER');
      await main.getByRole('link', { name: 'مشاهده پیشنهادها' }).click();
      await expect(main).toContainText('تعداد پیشنهادهای فعال: ۳');
      expectNotDisclosed(await requester.content(), sealed);
      expectNotDisclosed(await (await requester.reload())?.text(), sealed);
      expect(writes).toEqual([quotation]);
    });

    await test.step('withdrawal preserves the receipt and a stale revision cannot restore the bid', async () => {
      const withdrawing = await visit('withdrawing');
      const own = withdrawing.getByRole('main');
      const supplierDetail = detail + '?side=SUPPLIER';
      const initial = await withdrawing.goto(supplierDetail);
      await expect(fact(own, 'شناسه پیشنهاد')).toHaveText(withdrawingBid.quotationId);
      await expect(fact(own, 'رسید')).toHaveText(withdrawingReceipt.receipt);
      await expect(fact(own, 'نسخه')).toHaveText('۲');
      expectNotDisclosed(await initial?.text(), [...withdrawnTerms, ...otherSuppliers]);

      // Keep a valid revision form open in the same session until after withdrawal.
      const stale = await withdrawing.context().newPage();
      await stale.goto(supplierDetail);
      await expect(stale.getByLabel(/شماره نسخه آخرین رسید/)).toHaveValue('2');
      await stale.getByLabel(/قیمت واحد/).fill(withdrawingBid.content.unitPriceMinor);
      await stale.getByLabel(/کیفیت/).fill(withdrawingBid.content.answers[0].answer);
      await stale.getByRole('button', { name: 'بازبینی پیشنهاد' }).click();
      const review = stale.getByRole('region', { name: 'بازبینی نهایی پیشنهاد' });
      await expect(review).toContainText('۱٬۳۴۵٬۶۷۸');
      await expect(review).toContainText('۴٬۰۳۷٬۰۳۴');

      await own
        .getByRole('combobox', { name: /نوع درخواست/ })
        .selectOption({ label: 'انصراف از پیشنهاد' });
      await own.getByRole('checkbox', { name: /می‌پذیرم که پس از انصراف/ }).check();
      await own.getByRole('button', { name: 'انصراف قطعی' }).click();
      await assertStaleQuotation(own);
      await expect(own).not.toContainText('انصراف قطعی ثبت شد.');
      expect(writes).toEqual([quotation, withdrawal]);

      // Only an independent read of the withdrawn snapshot confirms the new status.
      snapshot.withdrawn = true;
      const receipt = await withdrawing.reload();
      await expect(own).toContainText('انصراف قطعی ثبت شد.');
      await expect(fact(own, 'شناسه پیشنهاد')).toHaveText(withdrawingBid.quotationId);
      await expect(fact(own, 'رسید')).toHaveText(withdrawingReceipt.receipt);
      await expect(fact(own, 'اثر انگشت محتوا')).toHaveText(withdrawingReceipt.contentCommitment);
      await expect(fact(own, 'نسخه')).toHaveText('۲');
      await expect(fact(own, 'زمان انصراف')).toBeVisible();
      await expect(own.getByRole('combobox', { name: /نوع درخواست/ })).toHaveCount(0);
      await expect(own.getByLabel(/قیمت واحد/)).toHaveCount(0);
      expectNotDisclosed(await receipt?.text(), [...withdrawnTerms, ...otherSuppliers]);

      await review.getByRole('button', { name: 'تأیید و ثبت نسخه جدید' }).click();
      await assertStaleQuotation(stale.getByRole('main'));
      expect(writes).toEqual(beforeOpening);
      expect(new Set(keys).size).toBe(beforeOpening.length);
      expectNotDisclosed(decodeURIComponent(stale.url()), withdrawn);
      expectNotDisclosed(await (await stale.reload())?.text(), [
        ...withdrawnTerms,
        ...otherSuppliers,
      ]);
      await expect(stale.getByRole('main')).toContainText('انصراف قطعی ثبت شد.');
      await expect(fact(stale.getByRole('main'), 'رسید')).toHaveText(withdrawingReceipt.receipt);

      const independent = await invited.goto(withdrawing.url());
      await expect(fact(invited.getByRole('main'), 'رسید')).toHaveText(fixture.receipt);
      await expect(fact(invited.getByRole('main'), 'شناسه پیشنهاد')).toHaveText(quotationId);
      expectNotDisclosed(await independent?.text(), withdrawn);
      expectNotDisclosed(await invited.content(), withdrawn);
      expectNotDisclosed(await (await requester.reload())?.text(), sealed);
      await expect(main).toContainText('تعداد پیشنهادهای فعال: ۲');
      expectNotDisclosed(await requester.content(), sealed);
    });

    await test.step('only the two remaining bids reach opening and evaluation', async () => {
      snapshot.status = 'CLOSED';
      await requester.goto(opening.href);
      await main
        .getByRole('combobox', { name: /مرحله بازگشایی/ })
        .selectOption({ label: 'درخواست بازگشایی و دریافت کد' });
      await main.getByRole('button', { name: 'درخواست بازگشایی' }).click();
      await expect(main).toContainText('بازگشایی تأیید نشد.');
      expect(writes).toEqual(throughOpening);
      expectNotDisclosed(await requester.content(), sealed);
      snapshot.status = 'EVALUATING';
      await requester.goto(detail + '?side=BUYER');
      await main.getByRole('link', { name: 'مشاهده پیشنهادها' }).click();
      await expect(main).toContainText('تعداد پیشنهادهای فعال: ۲');
      await expect(main).toContainText(quotationId);
      await expect(main).toContainText(fixture.answer);
      await expect(main).toContainText(unitPrice);
      await expect(main).toContainText(alternative.quotationId);
      await expect(main).toContainText(alternative.content.answers[0].answer);
      await expect(main).toContainText('۲٬۵۰۰٬۰۰۰');
      expectNotDisclosed(await requester.content(), withdrawn);
      expectNotDisclosed(await (await requester.reload())?.text(), withdrawn);
      await main.getByRole('link', { name: 'مشاهده ارزیابی' }).click();
      await expect(main.getByRole('checkbox', { name: 'تأیید نهایی شدن ارزیابی' })).toBeVisible();
      await expect(main.getByText('رتبه موقت', { exact: true })).toHaveCount(2);
      await expect(main).toContainText(quotationId);
      await expect(main).toContainText(alternative.quotationId);
      expectNotDisclosed(await requester.content(), withdrawn);
      expectNotDisclosed(await (await requester.reload())?.text(), withdrawn);
    });

    const submission =
      await test.step('a refused finalization retries with its original key', async () => {
        await main.getByRole('checkbox', { name: 'تأیید نهایی شدن ارزیابی' }).check();
        const evaluation = new URL(requester.url());
        const [sent] = await Promise.all([
          requester.waitForRequest((request) => {
            const target = new URL(request.url());
            return (
              request.method() === 'POST' &&
              target.origin === origin &&
              target.pathname === evaluation.pathname
            );
          }),
          main.getByRole('button', { name: 'نهایی کردن ارزیابی' }).click(),
        ]);
        await expect(main).toContainText('نهایی شدن ارزیابی تأیید نشد.');
        expect(writes).toEqual([...throughOpening, finalize]);
        const retry = await replayFinalization(sent, origin);
        expect(retry.status).toBe(200);
        expect(writes).toEqual([...throughOpening, finalize, finalize]);
        expect(new Set(keys).size).toBe(throughOpening.length + 1);
        expect(keys[throughOpening.length] === keys.at(-1)).toBe(true);
        expectNotDisclosed(await retry.text(), [purchaseOrderId, approvalId, ...prices]);
        return sent;
      });

    await test.step('a withdrawn quotation cannot be selected even with a valid direct selector', async () => {
      snapshot.status = 'EVALUATED';
      const ranked = await requester.reload();
      await expect(main.getByRole('button', { name: 'نهایی کردن ارزیابی' })).toHaveCount(0);
      await expect(main.getByText('رتبه نهایی', { exact: true })).toHaveCount(2);
      await expect(
        main.getByRole('link', { name: new RegExp('مشاهده .*' + alternative.quotationId) }),
      ).toBeVisible();
      expectNotDisclosed(await ranked?.text(), withdrawn);
      const href = await main
        .getByRole('link', { name: new RegExp('مشاهده .*' + quotationId) })
        .getAttribute('href');
      if (!href) throw new Error('Missing ranked quotation link');
      const direct = new URL(href, origin);
      expect(direct.origin).toBe(origin);
      expect(direct.searchParams.get('ranked')).toBe(fixture.rankedTag(secret, quotationId));

      // Reusing a real buyer link must not trigger either audited read for a supplier.
      const readCount = fixture.reads.length;
      const supplierView = await invited.goto(direct.href);
      await expect(
        invited.getByRole('link', { name: 'بازگشت به دعوت‌های تأمین‌کننده' }),
      ).toBeVisible();
      await expect(invited.getByRole('textbox', { name: 'پیش‌نویس دلیل انتخاب' })).toHaveCount(0);
      const confidential = [...withdrawn, ...otherBid, ...prices, fixture.answer];
      expectNotDisclosed(await supplierView?.text(), confidential);
      expectNotDisclosed(await invited.content(), confidential);
      expect(
        fixture.reads
          .slice(readCount)
          .filter(
            (read) =>
              read.endsWith(' ' + rfq + '/quotations') || read.endsWith(' ' + rfq + '/evaluation'),
          ),
      ).toEqual([]);

      direct.searchParams.set('ranked', fixture.rankedTag(secret, withdrawingBid.quotationId));
      const quotationReads = (): string[] =>
        fixture.reads.filter((read) => read.endsWith(' ' + rfq + '/quotations'));
      const before = quotationReads();
      const denied = await requester.goto(direct.href);
      await expect(main).toContainText('جزئیات این پیشنهاد در دسترس نیست.');
      await expect(main.getByRole('textbox', { name: 'پیش‌نویس دلیل انتخاب' })).toHaveCount(0);
      expectNotDisclosed(await denied?.text(), withdrawn);
      expectNotDisclosed(await requester.content(), withdrawn);
      expect(quotationReads()).toEqual(before);
      await main.getByRole('link', { name: 'بازگشت به رتبه‌بندی' }).click();
    });

    await test.step('finalized evaluation links to the ranked quotation with the full price', async () => {
      await main.getByRole('link', { name: new RegExp('مشاهده .*' + quotationId) }).click();
      await expect(fact(main, 'قیمت واحد')).toContainText(unitPrice);
      await expect(fact(main, 'مبلغ کل برای مقدار درخواستی')).toContainText(amount);
      const { reason } = fixture;
      await main.getByRole('textbox', { name: 'پیش‌نویس دلیل انتخاب' }).fill(reason);
      await main.getByRole('button', { name: 'پیش‌نمایش دلیل' }).click();
      await expect(main).toContainText(reason);
      await main.getByRole('button', { name: 'پیش‌نمایش مراحل تأیید' }).click();
      const preview = main.getByRole('region', { name: 'پیش‌نمایش تأیید خرید' });
      await expect(preview).toContainText('تأیید مستقل خرید');
      await expect(fact(preview, 'شناسه استعلام')).toHaveText(rfqId);
      await assertSelectedTerms(preview, terms);
      expectNotDisclosed(await requester.content(), withdrawn);
      await expect(main.getByRole('button', { name: 'ارسال درخواست تأیید خرید' })).toBeDisabled();
      expectNotDisclosed(decodeURIComponent(requester.url()), [reason, ...prices, quotationId]);
    });

    const evaluator = await visit('evaluator');
    const second = evaluator.getByRole('main');
    const competing = {
      key: randomUUID(),
      body: { ...fixture.secondProposal, expectedRevision: terms.revision },
    };
    const selection = {
      key: randomUUID(),
      body: {
        expectedVersion: terms.rfqVersion,
        expectedRevision: terms.revision,
        quotationId,
        justification: fixture.reason,
      },
    };
    await test.step('a second buyer recovers from a stale winner at the same RFQ version', async () => {
      expect(evaluator.context()).not.toBe(requester.context());
      expect(fixture.member('evaluator').subject).not.toBe(fixture.member('requester').subject);
      await evaluator.goto(detail + '?side=BUYER');
      await second.getByRole('link', { name: 'مشاهده ارزیابی' }).click();
      await second
        .getByRole('link', { name: new RegExp('مشاهده .*' + alternative.quotationId) })
        .click();
      const reason = second.getByRole('textbox', { name: 'پیش‌نویس دلیل انتخاب' });
      await reason.fill(fixture.secondReason);
      await second.getByRole('button', { name: 'پیش‌نمایش دلیل' }).click();
      const check = second.getByRole('button', { name: 'پیش‌نمایش مراحل تأیید' });
      await check.click();
      const preview = second.getByRole('region', { name: 'پیش‌نمایش تأیید خرید' });
      await expect(fact(preview, 'شناسه پیشنهاد')).toHaveText(alternative.quotationId);
      await expect(fact(preview, 'شناسه تأمین‌کننده')).toHaveText(
        alternative.supplierOrganizationId,
      );
      await expect(fact(preview, 'مبلغ کل')).toContainText('۷٬۵۰۰٬۰۰۰');
      await expect(second.getByRole('button', { name: 'ارسال درخواست تأیید خرید' })).toBeDisabled();
      expect(fixture.evaluatorReads).toContain(historyPath);
      const { selectionPath } = fixture;
      for (const actor of ['approver', ...deniedActors] as const)
        await assertDenied(await fetchAs(actor, selectionPath, selection));
      expect(snapshot.history).toBe('none');
      for (const change of [
        { supplierOrganizationId: alternative.supplierOrganizationId },
        { quantity: terms.quantity + 1 },
        { unitPriceMinor: alternative.content.unitPriceMinor },
        { amountMinor: repriced.amountMinor },
        { expectedRevision: terms.revision + 1 },
      ])
        await assertDenied(
          await fetchAs('requester', selectionPath, {
            key: randomUUID(),
            body: { ...selection.body, ...change },
          }),
        );
      const submit = (): Promise<Response> => fetchAs('requester', selectionPath, selection);
      for (const result of [await submit(), await submit()]) {
        expect(result.status).toBe(202);
        expect(isDeepStrictEqual(await result.json(), { approvalId })).toBe(true);
      }
      await assertDenied(await fetchAs('evaluator', selectionPath, selection));
      await assertDenied(
        await fetchAs('requester', selectionPath, {
          ...selection,
          body: { ...selection.body, quotationId: alternative.quotationId },
        }),
        409,
      );
      const conflict = await fetchAs('evaluator', selectionPath, competing);
      expect(conflict.status).toBe(409);
      const refusal = await conflict.text();
      expectNotDisclosed(refusal, confidential);
      expect(JSON.parse(refusal)).toMatchObject({
        code: 'CONFLICT',
        details: [{ code: 'APPROVAL_STALE' }],
      });
      expect(fixture.issuanceCount).toBe(0);

      // Rechecking the original browser draft must resolve the race against
      // persisted history, even though its frozen RFQ version is still current.
      await check.click();
      await expect(second).toContainText('پیش‌نویس شما جایگزین آن نشد.');
      await expect(reason).toHaveCount(0);
      await expect(preview).toHaveCount(0);
      await expect(check).toHaveCount(0);
      await expect(second.getByRole('button', { name: 'ارسال درخواست تأیید خرید' })).toHaveCount(0);
      const reads = fixture.evaluatorReads.length;
      await second.getByRole('link', { name: 'تازه‌سازی و مشاهده وضعیت ثبت‌شده' }).click();
      await expect(second).toContainText('در انتظار بررسی');
      expect(fixture.evaluatorReads.slice(reads)).toContain(historyPath);
      await assertSelectedTerms(second, terms);
      await expect(reason).toHaveCount(0);
      expectNotDisclosed(decodeURIComponent(evaluator.url()), confidential);
      expectNotDisclosed(await evaluator.content(), [
        ...otherBid,
        ...withdrawn,
        fixture.secondReason,
        purchaseOrderId,
      ]);
    });

    await test.step('independent approver sees the request, buyer and supplier cannot approve', async () => {
      const inbox = '/procurement/discovery/approvals';
      await approver.goto(inbox);
      const review = approver.getByRole('main');
      const link = review.getByRole('link', { name: 'مشاهدهٔ کارتابل' });
      const href = await link.getAttribute('href');
      if (!href || !new URL(href, origin).searchParams.has('ctx'))
        throw new Error('Missing inbox context');
      await link.click();
      await expect(approver).toHaveURL(new URL(href, origin).href);
      await expect(review).toContainText(approvalId);
      await expect(fact(review, 'سازمان خریدار')).toHaveText('ORG-A');
      await expect(fact(review, 'سازمان تأمین‌کننده')).toHaveText(supplierOrganizationId);
      await expect(fact(review, 'استعلام')).toContainText(rfqId + ' · نسخه ۴');
      await expect(fact(review, 'پیشنهاد قیمت')).toContainText(quotationId + ' · ویرایش ۱');
      await expect(fact(review, 'دلیل انتخاب')).toHaveText(fixture.reason);
      await assertAmounts(review);
      await expect(review.getByRole('button', { name: 'ثبت تصمیم این گام' })).toHaveCount(0);
      expectNotDisclosed(await approver.content(), [...otherBid, ...withdrawn]);
      await review.getByRole('link', { name: 'به‌روزرسانی این گام' }).click();
      await expect(review.getByRole('link', { name: 'بازگشت به کارتابل' })).toBeVisible();
      await expect(review).toContainText(approvalId);
      await assertAmounts(review);
      await expect(review.getByRole('button', { name: 'ثبت بررسی این گام' })).toHaveCount(0);
      expectNotDisclosed(decodeURIComponent(approver.url()), confidential);
      for (const [actor, denial] of [
        [requester, 'پیوند صفحه معتبر نیست'],
        [foreignApprover, 'پیوند صفحه معتبر نیست'],
        [restrictedBuyer, 'پیوند صفحه معتبر نیست'],
        [invited, 'کارتابل برای سازمان یا نقش فعلی در دسترس نیست.'],
      ] as const) {
        // The supplier's own organization is visible in the session header.
        const hidden =
          actor === invited
            ? confidential.filter((value) => value !== supplierOrganizationId)
            : confidential;
        for (const stolen of [href, approver.url()]) {
          const denied = await actor.goto(stolen);
          await expect(actor.getByRole('main')).toContainText(denial);
          expectNotDisclosed(await denied?.text(), hidden);
          await expect(actor.getByRole('button', { name: 'ثبت تصمیم این گام' })).toHaveCount(0);
        }
      }
      expect(
        fixture.reads.filter((entry) => entry.endsWith(' /v1/purchase-order-approvals')),
      ).toEqual(['approver /v1/purchase-order-approvals']);
      expect(fixture.reads.filter((entry) => entry.endsWith(' ' + step))).toEqual([
        'approver ' + step,
      ]);

      await requester.goto(detail + '?side=BUYER');
      await main.getByRole('link', { name: 'مشاهده مراحل تأیید' }).click();
      await expect(main).toContainText('در انتظار بررسی');
      expectNotDisclosed(await requester.content(), [purchaseOrderId]);
    });

    await test.step('only the assigned authority can record the final step and its response is lost', async () => {
      const current = await fetchAs('approver', step);
      expect(current.status).toBe(200);
      const observation = { key: grant.key, body: await current.json() };
      await assertDenied(await fetchAs('approver', decisionPath, grant));
      const stale = { key: grant.key, body: { ...observation.body, currentStepOrder: 2 } };
      await assertDenied(await fetchAs('approver', step + '/observation', stale));
      for (const actor of ['requester', 'evaluator', ...deniedActors] as const) {
        await assertDenied(await fetchAs(actor, step));
        await assertDenied(await fetchAs(actor, step + '/observation', observation));
      }
      const recorded = await fetchAs('approver', step + '/observation', observation);
      expect(recorded.status).toBe(204);
      await assertDenied(await fetchAs('approver', decisionPath, { ...grant, key: randomUUID() }));
      for (const actor of ['requester', 'evaluator', ...deniedActors] as const)
        await assertDenied(await fetchAs(actor, decisionPath, grant));
      await assertDenied(await fetchAs('approver', recoveryPath, grant));
      expect(fixture.issuanceCount).toBe(0);
      await expect(fetchAs('approver', decisionPath, grant)).rejects.toThrow(TypeError);
      expect(fixture.issuanceCount).toBe(1);
      await assertDenied(await fetchAs('approver', step));
      await assertDenied(await fetchAs('approver', step + '/observation', observation));

      const expired = await approver.reload();
      await expect(approver.getByRole('main')).toContainText('گام انتخاب‌شده دیگر در دسترس نیست');
      expectNotDisclosed(await expired?.text(), confidential);
      await approver.getByRole('link', { name: 'بازگشت به کارتابل' }).click();
      await expect(approver.getByRole('main')).toContainText('درخواستی در انتظار تأیید شما نیست');
    });

    await test.step('buyer reread and exact decision replay preserve one PO and the awarded rial terms', async () => {
      async function readHistory(): Promise<unknown> {
        const response = await fetchAs('requester', historyPath);
        expect(response.status).toBe(200);
        return response.json();
      }
      const first = await readHistory();
      const expectedOrder = {
        status: 'APPROVED',
        currentStepOrder: null,
        steps: fixture.steps,
        terms: awardedTerms,
        receipt: { purchaseOrderId, approvalRequestId: approvalId, issuedAt: fixture.issuedAt },
      };
      expect(isDeepStrictEqual(first, { items: [expectedOrder] })).toBe(true);
      await evaluator.reload();
      await expect(fact(second, 'شناسه سفارش خرید')).toHaveText(purchaseOrderId);
      await expect(fact(second, 'شناسه درخواست تأیید')).toHaveText(approvalId);
      await assertSelectedTerms(second, terms);
      expectNotDisclosed(await evaluator.content(), [
        ...otherBid,
        ...withdrawn,
        fixture.secondReason,
      ]);
      await assertDenied(await fetchAs('evaluator', fixture.selectionPath, competing), 409);
      for (const actor of ['approver', ...deniedActors] as const)
        await assertDenied(await fetchAs(actor, fixture.selectionPath, selection));
      expect(fixture.issuanceCount).toBe(1);
      await requester.goto(detail + '?side=BUYER');
      await main.getByRole('link', { name: 'مشاهده مراحل تأیید و بررسی رسید صدور' }).click();
      const receipt = main.getByRole('link', { name: 'مشاهدهٔ شرایط ثبت‌شدهٔ این سفارش' });
      await expect(receipt).toHaveCount(1);
      await receipt.click();
      async function assertReceipt(): Promise<void> {
        await expect(fact(main, 'شناسه سفارش خرید')).toHaveText(purchaseOrderId);
        await expect(fact(main, 'شناسه درخواست تأیید')).toHaveText(approvalId);
        await assertSelectedTerms(main, terms);
        expectNotDisclosed(await requester.content(), [...otherBid, ...withdrawn]);
      }
      await assertReceipt();
      const changed = { key: grant.key, body: { decision: 'REJECT', reason: 'رد درخواست' } };
      await assertDenied(await fetchAs('approver', decisionPath, { ...grant, key: randomUUID() }));
      await assertDenied(await fetchAs('approver', recoveryPath, { ...grant, key: randomUUID() }));
      await assertDenied(await fetchAs('approver', recoveryPath, changed));
      await assertDenied(await fetchAs('approver', decisionPath, changed), 409);
      for (const actor of ['requester', 'evaluator', ...deniedActors] as const) {
        await assertDenied(await fetchAs(actor, recoveryPath, grant));
        await assertDenied(await fetchAs(actor, decisionPath, grant));
      }
      for (const path of [recoveryPath, decisionPath]) {
        const result = await fetchAs('approver', path, grant);
        expect(result.status).toBe(200);
        const expected = { approvalId, stepOrder: 1, decision: 'APPROVED' };
        expect(isDeepStrictEqual(await result.json(), expected)).toBe(true);
        expect(fixture.issuanceCount).toBe(1);
        expect(isDeepStrictEqual(await readHistory(), first)).toBe(true);
      }
      await requester.reload();
      await assertReceipt();
      const retry = await replayFinalization(submission, origin);
      expect(retry.status).toBe(200);
      expectNotDisclosed(await retry.text(), [purchaseOrderId, approvalId, ...prices]);
      expect(writes).toEqual([...throughOpening, finalize, finalize, finalize]);
      expect(keys[throughOpening.length] === keys.at(-1)).toBe(true);
      await requester.reload();
      await assertReceipt();
      expectNotDisclosed(decodeURIComponent(requester.url()), [
        ...prices,
        approvalId,
        purchaseOrderId,
        quotationId,
        supplierOrganizationId,
      ]);
      const historyReads = (): string[] =>
        fixture.reads.filter((entry) => entry.endsWith(' ' + rfq + '/purchase-order-approvals'));
      const before = historyReads();
      expect(before.length).toBeGreaterThan(0);
      expect(before.every((read) => read.startsWith('requester '))).toBe(true);
      const denied = await invited.goto(requester.url());
      await expect(
        invited.getByRole('link', { name: 'بازگشت به دعوت‌های تأمین‌کننده' }),
      ).toBeVisible();
      await expect(invited.getByText('شناسه سفارش خرید', { exact: true })).toHaveCount(0);
      expectNotDisclosed(await denied?.text(), [
        ...prices,
        ...otherBid,
        approvalId,
        purchaseOrderId,
      ]);
      for (const actor of [foreignBuyer, restrictedBuyer]) {
        const rejected = await actor.goto(requester.url());
        if (actor === foreignBuyer)
          await expect(actor.getByRole('main')).toContainText('استعلام یافت نشد');
        else {
          await expect(fact(actor.getByRole('main'), 'شناسه استعلام')).toHaveText(rfqId);
          await expect(actor.getByText('پیگیری تأیید سفارش خرید', { exact: true })).toHaveCount(0);
        }
        await expect(actor.getByText('شناسه سفارش خرید', { exact: true })).toHaveCount(0);
        expectNotDisclosed(await rejected?.text(), confidential);
        expectNotDisclosed(await actor.content(), confidential);
      }
      expect(historyReads()).toEqual(before);
      for (const actor of ['approver', ...deniedActors] as const)
        await assertDenied(await fetchAs(actor, historyPath));
      for (const history of ['substituted', 'repriced', 'duplicate'] as const) {
        snapshot.history = history;
        const invalid = await requester.reload();
        await expect(main).toContainText(
          history === 'duplicate'
            ? 'مراحل تأیید خوانده نشد.'
            : 'شرایط ثبت‌شده برای این رسید در دسترس نیست.',
        );
        expectNotDisclosed(await invalid?.text(), [
          ...prices,
          repriced.unitPriceMinor,
          repriced.amountMinor,
          '۳٬۰۰۲٬۳۹۹٬۷۵۱٬۵۸۰٬۳۳۲',
          '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۶',
          purchaseOrderId,
        ]);
      }
    });
    expect(writes).toEqual([...throughOpening, finalize, finalize, finalize]);
  });
});

test('grouped RFQ refusal survives interrupted receipt reads and contradictory replay', async ({
  browser,
}) => {
  test.setTimeout(60_000);
  const fixture = new ProcurementHandoffs();
  const { snapshot, terms, approvalId, purchaseOrderId, refusalReason } = fixture;
  snapshot.status = 'EVALUATED';
  snapshot.submitted = true;
  snapshot.withdrawn = true;
  snapshot.history = 'pending';
  const step = '/v1/purchase-order-approvals/' + approvalId;
  const decision = step + '/decision';
  const receipt = decision + '/receipt';
  const history = '/v1/rfqs/' + terms.rfqId + '/purchase-order-approvals';
  const key = randomUUID();
  const refusal = { key, body: { decision: 'REJECT', reason: refusalReason } };
  const grant = { key, body: { decision: 'GRANT' } };
  const changed = { key, body: { ...refusal.body, reason: 'علت متفاوت برای رد درخواست' } };
  const privateFields = [key, refusalReason, changed.body.reason, purchaseOrderId, fixture.answer];
  const selected = [
    terms.quotationId,
    terms.supplierOrganizationId,
    terms.unitPriceMinor,
    terms.amountMinor,
    unitPrice,
    amount,
  ];
  const confidential = [...privateFields, ...selected, terms.rfqId, approvalId, fixture.reason];
  const assertDenied = assertRedactedDenial.bind(null, confidential);

  await withRfqPortal(browser, fixture, async (visit, _origin, port) => {
    const fetchAs = fixture.fetchAs.bind(fixture, port);
    const requester = await visit('requester');
    const approver = await visit('approver');
    const foreign = await visit('foreignApprover');
    const main = requester.getByRole('main');
    const review = approver.getByRole('main');

    async function assertForeignDenial(): Promise<void> {
      const before = fixture.reads.length;
      const copied = await foreign.goto(approver.url());
      await expect(foreign.getByRole('main')).toContainText('پیوند صفحه معتبر نیست');
      expectNotDisclosed(await copied?.text(), confidential);
      expectNotDisclosed(await foreign.content(), confidential);
      // The portal header may look up the active organization on a denied page.
      expect(
        fixture.reads
          .slice(before)
          .some((read) => /^foreignApprover \/v1\/(purchase-order-approvals|rfqs)/.test(read)),
      ).toBe(false);
    }

    await test.step('the assigned authority can read the pending terms only in its own organization', async () => {
      await requester.goto('/procurement/discovery/' + terms.rfqId + '?side=BUYER');
      await main.getByRole('link', { name: 'مشاهده مراحل تأیید' }).click();
      await expect(main).toContainText('در انتظار بررسی');
      await assertSelectedTerms(main, terms);
      await approver.goto('/procurement/discovery/approvals');
      await review.getByRole('link', { name: 'مشاهدهٔ کارتابل' }).click();
      await review.getByRole('link', { name: 'به‌روزرسانی این گام' }).click();
      await expect(review).toContainText(approvalId);
      await assertAmounts(review);
      await expect(review.getByRole('button', { name: /ثبت (تصمیم|بررسی) این گام/ })).toHaveCount(
        0,
      );
      expectNotDisclosed(decodeURIComponent(approver.url()), confidential);
      await assertForeignDenial();
    });

    await test.step('lose the authorized refusal response and interrupt its first matching receipt read', async () => {
      // Exercise the isolated HTTP contract only. The portal exposes no decision transport.
      const current = await fetchAs('approver', step);
      expect(current.status).toBe(200);
      const observation = { key, body: await current.json() };
      await assertDenied(await fetchAs('foreignApprover', step));
      await assertDenied(await fetchAs('foreignApprover', step + '/observation', observation));
      await assertDenied(await fetchAs('approver', decision, refusal));
      expect((await fetchAs('approver', step + '/observation', observation)).status).toBe(204);
      await assertDenied(await fetchAs('foreignApprover', decision, refusal));
      await assertDenied(await fetchAs('approver', receipt, refusal));
      await expect(fetchAs('approver', decision, refusal)).rejects.toThrow(TypeError);
      fixture.interruptNextReceipt = true;
      await assertDenied(await fetchAs('foreignApprover', receipt, refusal));
      await assertDenied(await fetchAs('approver', receipt, { ...refusal, key: randomUUID() }));
      await expect(fetchAs('approver', receipt, refusal)).rejects.toThrow(TypeError);
      expect(fixture.interruptNextReceipt).toBe(false);
      expect(fixture.issuanceCount).toBe(0);
      const closed = await approver.reload();
      await expect(review).toContainText('گام انتخاب‌شده دیگر در دسترس نیست');
      expectNotDisclosed(await closed?.text(), confidential);
      await assertForeignDenial();
      await assertDenied(await fetchAs('approver', step));
      await assertDenied(await fetchAs('approver', step + '/observation', observation));
    });

    async function assertRefusal(): Promise<void> {
      await expect(main.getByRole('heading', { name: 'درخواست ۱', exact: true })).toBeVisible();
      await expect(main.getByText('درخواست رد شد.', { exact: true })).toBeVisible();
      await assertSelectedTerms(main, terms);
      await expect(main).not.toContainText(/درخواست تأیید شد|در انتظار بررسی|رسید صدور سفارش خرید/);
      expectNotDisclosed(await requester.content(), [...privateFields, approvalId]);
      expectNotDisclosed(decodeURIComponent(requester.url()), [...privateFields, ...selected]);
    }

    async function assertOriginalReceipt(path: string): Promise<void> {
      const result = await fetchAs('approver', path, refusal);
      expect(result.status).toBe(200);
      const expected = { approvalId, stepOrder: 1, decision: 'REJECTED' };
      expect(isDeepStrictEqual(await result.json(), expected)).toBe(true);
    }

    await test.step('recover by reading before any decision replay and reopen the same buyer round', async () => {
      await assertOriginalReceipt(receipt);
      fixture.interruptNextHistory = true;
      const unavailable = await requester.reload();
      await expect(main).toContainText('مراحل تأیید خوانده نشد.');
      expectNotDisclosed(await unavailable?.text(), [...privateFields, ...selected]);
      await main.getByRole('link', { name: 'بررسی دوباره مراحل تأیید' }).click();
      await assertRefusal();
    });

    await test.step('a changed reason or grant cannot replace the refusal or issue a PO', async () => {
      for (const command of [grant, changed]) {
        await assertDenied(await fetchAs('approver', receipt, command));
        await assertDenied(await fetchAs('approver', decision, command), 409);
      }
      await assertDenied(await fetchAs('approver', decision, { ...grant, key: randomUUID() }));
      await assertDenied(await fetchAs('foreignApprover', decision, refusal));
      await assertDenied(await fetchAs('foreignApprover', decision, grant));
      await assertDenied(await fetchAs('foreignApprover', history));
      await assertOriginalReceipt(decision);
      await assertOriginalReceipt(receipt);
      const result = await fetchAs('requester', history);
      expect(result.status).toBe(200);
      const round = { status: 'REJECTED', currentStepOrder: null, steps: fixture.steps, terms };
      expect(isDeepStrictEqual(await result.json(), { items: [round] })).toBe(true);
      await requester.reload();
      await assertRefusal();
      expect(snapshot.status).toBe('EVALUATED');
      expect(fixture.issuanceCount).toBe(0);
      expect(fixture.writes).toEqual([]);
    });
  });
});
