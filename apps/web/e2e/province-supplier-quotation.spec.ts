import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { expectNotDisclosed } from '@rasta/testing';
import type { CurrentUser } from '../src/server/identity';
import type { QuotationReceipt } from '../src/server/rfq-quotation';
import { rfqProfile } from '../src/test/procurement/profiles';
import { taggedReceipt } from '../src/test/procurement/quotation-receipt';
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
const supplier = {
  id: randomUUID(),
  organizationId: randomUUID(),
  organizationName: 'شرکت تأمین‌کننده آزمایشی',
  roles: ['SUPPLIER'],
  status: 'ACTIVE',
};
const operator = {
  id: randomUUID(),
  organizationId: randomUUID(),
  organizationName: 'شرکت بهره‌بردار آزمایشی',
  roles: ['OPERATOR'],
  status: 'ACTIVE',
};
const memberships = [supplier, operator];
type Membership = (typeof memberships)[number];

const now = Date.now();
const hour = 60 * 60 * 1000;
const criterion = {
  code: 'Q',
  label: 'کیفیت قطعه نمونه',
  weightBp: 10000,
  scoringMethod: 'PASS_FAIL',
  maxScore: 1,
};
const rfq = {
  id: 'RFQ-71357',
  organizationId: 'ORG-ISSUER-71357',
  aggregationId: 'AGG-83726',
  productId: 'part-invitation-38275',
  version: 1,
  procurementNature: 'INQUIRY',
  status: 'PUBLISHED',
  totalQuantity: 3,
  issuedAt: new Date(now - hour).toISOString(),
  quotationClosingAt: new Date(now + hour).toISOString(),
  closedAt: null,
  cancelledAt: null,
  criteria: [criterion],
};
const receipt: QuotationReceipt = {
  quotationId: 'QOT-42749',
  rfqId: rfq.id,
  status: 'SUBMITTED',
  revision: 1,
  receivedAt: new Date(now).toISOString(),
  contentCommitment: randomBytes(32).toString('hex'),
  receipt: randomBytes(32).toString('hex'),
  withdrawnAt: null,
};
const listPath = '/v1/rfqs';
const detailPath = listPath + '/' + rfq.id;
const quotationPath = detailPath + '/quotations/mine';
// Three units total 9,007,199,254,740,993 rials, just above the safe integer range.
const submitted = {
  unit: '3002399751580331',
  answer: 'پاسخ محرمانه قطعه نخست',
  note: 'یادداشت ویژه پیشنهاد نخست',
};
const draft = {
  unit: '3002399751580477',
  answer: 'پاسخ محرمانه نسخه دوم',
  note: 'یادداشت ارسال نشده نسخه دوم',
};

function prices(terms: typeof submitted): bigint[] {
  const unit = BigInt(terms.unit);
  return [unit, unit * BigInt(rfq.totalQuantity)];
}

const sealedTerms = [submitted, draft].flatMap((terms) => [
  terms.answer,
  terms.note,
  ...prices(terms).flatMap((price) => [
    price.toString(),
    price.toLocaleString('fa-IR'),
    price.toLocaleString('fa-IR', { useGrouping: false }),
  ]),
]);
const neverReturned = [rfq.aggregationId, ...sealedTerms];
const quotationOnly = [
  receipt.quotationId,
  receipt.contentCommitment,
  receipt.receipt,
  ...neverReturned,
];
const supplierOnly = [rfq.productId, criterion.label, ...quotationOnly];

function respond(res: ServerResponse, status: number, body?: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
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

interface QuotationFixture {
  gateway: ReturnType<typeof listenOnLoopback>;
  select(membership: Membership): Parameters<typeof signInMember>[3];
  writes: string[];
  reads: string[];
  unexpected: string[];
}

function quotationFixture(): QuotationFixture {
  let active: Membership | undefined;
  let token: string | undefined;
  let received = false;
  const reads: string[] = [];
  const writes: string[] = [];
  const unexpected: string[] = [];

  // Both sessions carry all grants. Only the active organization's roles apply.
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
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
    // Count even rejected commands. A gateway refusal must never mask a stale write.
    if (req.method !== 'GET') writes.push(req.method + ' ' + pathname);
    const authorization = req.headers.authorization;
    if (
      !active ||
      !token ||
      authorization !== 'Bearer ' + token ||
      req.headers['x-organization-id'] !== active.organizationId
    ) {
      unexpected.push('credential/organization mismatch');
      return respond(res, 401, { code: 'UNAUTHORIZED' });
    }
    const organizationId = active.organizationId;
    if (req.method === 'GET' && pathname === '/v1/users/me') {
      return respond(res, 200, {
        ...person,
        memberships,
        activeOrganizationId: organizationId,
        effectiveRoles: active.roles,
        grantableRoles: [],
      } satisfies CurrentUser);
    }
    if (req.method === 'GET' && pathname === '/v1/organizations/' + organizationId) {
      return respond(res, 200, {
        id: organizationId,
        name: active.organizationName,
        type: 'COMPANY',
        status: 'ACTIVE',
        createdAt: rfq.issuedAt,
        updatedAt: rfq.issuedAt,
      });
    }
    if (req.method === 'GET' && pathname === '/v1/assets') {
      return respond(res, 200, { items: [], nextCursor: null, hasMore: false });
    }
    if (
      req.method === 'GET' &&
      active === operator &&
      pathname === '/v1/purchase-order-approvals' &&
      !searchParams.size
    ) {
      return respond(res, 200, { items: [], nextCursor: null });
    }
    if (active !== supplier) {
      unexpected.push('out-of-scope request ' + pathname);
      return respond(res, 403, { code: 'FORBIDDEN' });
    }
    const headers = { authorization, 'x-organization-id': organizationId };
    if (req.method === 'GET') {
      reads.push(pathname);
      if (
        pathname === listPath &&
        searchParams.size === 2 &&
        searchParams.get('side') === 'SUPPLIER' &&
        searchParams.get('limit') === '20'
      ) {
        return respond(res, 200, { items: [rfq], nextCursor: null });
      }
      if (pathname === detailPath && !searchParams.size) return respond(res, 200, rfq);
      if (pathname === quotationPath && !searchParams.size) {
        if (!received) return respond(res, 204);
        return respond(
          res,
          200,
          taggedReceipt(receipt, { method: 'GET', headers }, rfq.organizationId),
        );
      }
    }
    const key = req.headers['idempotency-key'];
    if (
      req.method === 'PUT' &&
      pathname === quotationPath &&
      !searchParams.size &&
      !received &&
      typeof key === 'string' &&
      /^sub_[A-Za-z0-9_-]{38}$/.test(key)
    ) {
      const body = await commandPayload(req);
      if (
        isDeepStrictEqual(body, {
          content: {
            unitPriceMinor: submitted.unit,
            answers: [{ criterionCode: criterion.code, answer: submitted.answer }],
            note: submitted.note,
          },
        })
      ) {
        const signed = taggedReceipt(
          receipt,
          {
            method: 'PUT',
            headers: { ...headers, 'idempotency-key': key },
            body: JSON.stringify(body),
          },
          rfq.organizationId,
        );
        received = true;
        return respond(res, 200, signed);
      }
    }
    unexpected.push(req.method + ' ' + pathname);
    respond(res, 400, { code: 'VALIDATION_ERROR' });
  }

  const gateway = listenOnLoopback((req, res) => {
    void handle(req, res).catch(() => {
      unexpected.push('invalid gateway request');
      respond(res, 400, { code: 'VALIDATION_ERROR' });
    });
  });
  return { gateway, select, reads, writes, unexpected };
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
        RASTA_PROVINCE_PROFILE: rfqProfile,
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

function fact(page: Page, label: string): Locator {
  return page.getByText(label, { exact: true }).locator('..').locator('dd');
}

async function home(page: Page, origin: string, membership: Membership): Promise<Locator> {
  await page.goto(origin);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fa');
  await expect(page.getByRole('banner')).toContainText(membership.organizationName);
  await expect(page.locator('[aria-labelledby="roles"] li')).toHaveText([
    membership === supplier ? 'تأمین‌کننده' : 'اپراتور',
  ]);
  const actions = page.locator('[aria-labelledby="organization-actions"]');
  const invitation = { name: 'دعوت‌نامه‌های استعلام قیمت', exact: true };
  for (const section of [page.getByRole('navigation', { name: 'ناوبری اصلی' }), actions]) {
    const link = section.getByRole('link', invitation);
    if (membership === supplier) await expect(link).toBeVisible();
    else await expect(link).toHaveCount(0);
  }
  return actions.getByRole('link', invitation);
}

async function openInvitation(page: Page, origin: string, reads: string[]): Promise<string> {
  const before = reads.length;
  const link = await home(page, origin, supplier);
  await link.click();
  const invitation = page.getByRole('link', { name: new RegExp(rfq.id) });
  await expect(invitation).toBeVisible();
  const listUrl = page.url();
  expect(new URL(listUrl).searchParams.get('view')).toBe('supplier');
  expectNotDisclosed(await page.content(), quotationOnly);
  await invitation.click();
  await expect(fact(page, 'شناسه استعلام')).toHaveText(rfq.id);
  await expect(fact(page, 'کالا')).toHaveText(rfq.productId);
  await expect(fact(page, 'مقدار هنگام انتشار')).toHaveText('۳');
  await expect(page.getByLabel(criterion.label)).toHaveValue('');
  await expect(page.getByLabel(/قیمت واحد/)).toHaveValue('');
  await expect(page.getByLabel(/یادداشت اختیاری/)).toHaveValue('');
  expectNotDisclosed(await page.content(), neverReturned);
  expect(reads.slice(before)).toEqual([listPath, detailPath, quotationPath]);
  return listUrl;
}

async function review(page: Page, terms: typeof submitted): Promise<Locator> {
  await page
    .getByLabel(/قیمت واحد/)
    .fill(BigInt(terms.unit).toLocaleString('fa-IR', { useGrouping: false }));
  await page.getByLabel(criterion.label).fill(terms.answer);
  await page.getByLabel(/یادداشت اختیاری/).fill(terms.note);
  await page.getByRole('button', { name: 'بازبینی پیشنهاد' }).click();
  const panel = page.getByRole('region', { name: 'بازبینی نهایی پیشنهاد' });
  for (const price of prices(terms))
    await expect(panel).toContainText(price.toLocaleString('fa-IR') + ' ریال');
  await expect(panel).toContainText(terms.answer);
  await expect(panel).toContainText(terms.note);
  return panel;
}

async function confirmQuotation(page: Page, button: Locator, hidden: string[]): Promise<void> {
  const detailUrl = page.url();
  const [attempt] = await Promise.all([
    page.waitForRequest((request) => request.method() === 'POST' && request.url() === detailUrl),
    button.click(),
  ]);
  const response = await attempt.response();
  if (!response) throw new Error('Missing quotation action response');
  expect(response.status()).toBe(200);
  expectNotDisclosed(await response.text(), hidden);
}

async function expectReceipt(page: Page): Promise<void> {
  await expect(fact(page, 'رسید')).toHaveText(receipt.receipt);
  await expect(fact(page, 'اثر انگشت محتوا')).toHaveText(receipt.contentCommitment);
  await expect(fact(page, 'شناسه پیشنهاد')).toHaveText(receipt.quotationId);
  await expect(fact(page, 'نسخه')).toHaveText('۱');
  await expect(page.getByLabel(/نوع درخواست/)).toHaveValue('REVISE');
  await expect(page.getByLabel(/شماره نسخه آخرین رسید/)).toHaveValue('1');
  expectNotDisclosed(await page.content(), neverReturned);
}

async function denied(page: Page, url: string): Promise<void> {
  const response = await page.goto(url);
  if (!response) throw new Error('Missing discovery response');
  await expect(page.getByRole('heading', { name: '404', level: 1 })).toBeVisible();
  await expect(page.getByLabel(/قیمت واحد/)).toHaveCount(0);
  expectNotDisclosed(await response.text(), supplierOnly);
  expectNotDisclosed(await page.content(), supplierOnly);
}

test('provincial supplier quotation stays sealed across a same-subject membership switch', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const fixture = quotationFixture();
  const { reads, writes, unexpected } = fixture;
  await withPortal(fixture.gateway, async (origin, secret) => {
    await signInMember(context, origin, secret, fixture.select(supplier));
    const listUrl = await openInvitation(page, origin, reads);
    const detailUrl = page.url();
    const first = await review(page, submitted);
    expect(writes).toEqual([]);
    const beforeSubmit = reads.length;
    await confirmQuotation(
      page,
      first.getByRole('button', { name: 'تأیید و ارسال پیشنهاد محرمانه' }),
      neverReturned,
    );
    await expectReceipt(page);
    expect(reads.slice(beforeSubmit)).toEqual([detailPath]);
    const permitted = ['PUT ' + quotationPath];
    expect(writes).toEqual(permitted);

    const replacement = await review(page, draft);
    await expect(replacement).toContainText('نسخه پیشنهادی ۲');
    const before = reads.length;
    const otherTab = await context.newPage();
    await signInMember(context, origin, secret, fixture.select(operator));
    await home(otherTab, origin, operator);
    expectNotDisclosed(await otherTab.content(), supplierOnly);
    await confirmQuotation(
      page,
      replacement.getByRole('button', { name: 'تأیید و ثبت نسخه جدید' }),
      supplierOnly,
    );
    await expect(
      page.getByText('نشست، سازمان یا دسترسی شما تغییر کرده یا اعتبار فرم پایان یافته است.', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByText(receipt.receipt)).toHaveCount(0);
    await expect(page.getByLabel(/قیمت واحد/)).toHaveCount(0);
    expectNotDisclosed(await page.content(), quotationOnly);
    await denied(otherTab, listUrl);
    await denied(page, detailUrl);
    await denied(otherTab, origin + '/procurement/discovery/' + rfq.id);
    expect(reads).toHaveLength(before);
    expect(writes).toEqual(permitted);
    expect(unexpected).toEqual([]);

    await signInMember(context, origin, secret, fixture.select(supplier));
    await openInvitation(otherTab, origin, reads);
    await expectReceipt(otherTab);
    expect(writes).toEqual(permitted);
    expect(unexpected).toEqual([]);
  });
});
