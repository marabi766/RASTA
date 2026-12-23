import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';

import { procurementProfile, rfqProfile } from '../src/test/procurement/profiles';
import { BUYER } from '../src/test/return-fixtures';
import { expect, test, type Locator } from './expect';
import { buyer, currentMember, supplier } from './fixtures/procurement-session';
import { isFixtureSession, signInMember } from './fixtures/settlement-session';
import { installLiveSession } from './live-session';

function fact(region: Locator, label: string): Locator {
  return region.getByText(label, { exact: true }).locator('..').locator('dd');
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
  await expect(fact(demand, 'مقدار')).toHaveText('۲');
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
  await expect(fact(demand, 'کالا')).toHaveText(productId);
  await expect(fact(demand, 'مقدار')).toHaveText('۳');
  await expect(link).toHaveAttribute('href', windowUrl.pathname);
  expect(writes).toEqual(['POST', 'POST']);
  await link.click();
  await expect(page).toHaveURL(windowUrl.href);
  await page.reload();
  await expect(page).toHaveURL(windowUrl.href);
  await expect(fact(aggregation, 'شناسه')).toHaveText(windowId);
  await expect(fact(aggregation, 'کالا')).toHaveText(productId);
  await expect(fact(aggregation, 'شمار نیازهای زنده')).toHaveText('۲');
  await expect(fact(aggregation, 'جمع مقدار نیازهای زنده')).toHaveText('۵');
  await expect(fact(aggregation, 'مقدار باقی‌مانده تا آستانه')).toHaveText('۰');
  await expect(fact(aggregation, 'وضعیت')).toHaveText('پنجره باز');
  await expect(aggregation.getByRole('link', { name: /مشاهده استعلام/ })).toHaveCount(0);
  expect(writes).toEqual(['POST', 'POST']);
});

// Run the built portal against a read-only loopback gateway. Profiles are cached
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
  const gateway = createServer((request, response) => {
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
    gateway.listen(0, '127.0.0.1');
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
