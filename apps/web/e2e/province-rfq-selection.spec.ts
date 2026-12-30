import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { expectNotDisclosed, guardedFetch } from '@rasta/testing';
import { SESSION_COOKIE, newCsrfToken, sealSession } from '../src/server/session';
import { rfqProfile } from '../src/test/procurement/profiles';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type Page, type Request } from './expect';
import { listenOnLoopback } from './fixtures/loopback-http';
import { ProcurementHandoffs } from './fixtures/procurement-handoffs';

const roles = ['ORGANIZATION_ADMIN'];
const sessionSeconds = 300;
const maxCommandBytes = 16 * 1024;
const replayTimeoutMs = 15_000;
const buyerList = '/v1/rfqs?side=BUYER&limit=20';
type Buyer = 'requester' | 'foreignBuyer';
type Headers = Record<string, string>;
type Portal = {
  origin: string;
  api: string;
  signIn: (actor: Buyer) => Promise<Headers>;
  calls: string[];
};

test.use({
  locale: 'fa-IR',
  timezoneId: 'Asia/Tehran',
  actionTimeout: 15_000,
  trace: 'off',
  video: 'off',
  screenshot: 'off',
});

async function startPortal(api: string, secret: string, children: ChildProcess[]): Promise<string> {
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
      RASTA_PROVINCE_PROFILE: rfqProfile,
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

async function withPortal(
  page: Page,
  fixture: ProcurementHandoffs,
  run: (portal: Portal) => Promise<void>,
): Promise<void> {
  test.setTimeout(90_000);
  const children: ChildProcess[] = [];
  const secret = randomBytes(32).toString('hex');
  const csrfToken = newCsrfToken();
  const members = {
    requester: fixture.member('requester'),
    foreignBuyer: fixture.member('foreignBuyer'),
  };
  const ids = Object.values(members).map(({ organizationId }) => organizationId);
  const { subject } = members.requester;
  expect(members.foreignBuyer.subject).toBe(subject);
  expect(new Set(ids).size).toBe(2);

  const validFrom = '2026-01-01T00:00:00.000Z';
  const user = {
    id: subject,
    username: 'operator',
    email: 'operator@example.invalid',
    firstName: 'کاربر',
    lastName: 'آزمایشی',
    phone: null,
    status: 'ACTIVE',
    createdAt: validFrom,
    updatedAt: validFrom,
    memberships: ids.map((organizationId) => ({
      id: 'membership-' + organizationId,
      organizationId,
      organizationName: 'سازمان آزمایشی ' + organizationId,
      roles,
      status: 'ACTIVE',
      validFrom,
      validUntil: null,
    })),
    effectiveRoles: roles,
    grantableRoles: [],
  };
  const calls: string[] = [];
  let active: { actor: Buyer; authorization: string } | undefined;

  const gateway = listenOnLoopback((req, res) => {
    res.setHeader('cache-control', 'private, no-store');
    const { method, url, headers } = req;
    const org = headers['x-organization-id'];
    const current = active;
    if (
      !current ||
      headers.authorization !== current.authorization ||
      org !== members[current.actor].organizationId
    ) {
      calls.push('invalid session');
      res.writeHead(401).end();
      return;
    }
    const { actor } = current;
    calls.push(actor + ' ' + method + ' ' + url);
    // Translate the authenticated two-membership session to the handoff fixture's actor.
    const scoped = { ...headers, authorization: 'Bearer ' + members[actor].accessToken };
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxCommandBytes) chunks.push(chunk);
    });
    req.on('end', () => {
      if (size > maxCommandBytes) {
        res.writeHead(413).end();
        return;
      }
      const body = Buffer.concat(chunks);
      function route(): ReturnType<ProcurementHandoffs['reply']> {
        if (method === 'GET' && url === '/v1/users/me')
          return { status: 200, data: { ...user, activeOrganizationId: org } };
        if (method === 'GET' && url === buyerList) {
          const detail = fixture.reply('GET', '/v1/rfqs/' + fixture.terms.rfqId, scoped, body);
          if (detail === 'disconnect' || (detail.status !== 200 && detail.status !== 404))
            return detail;
          return {
            status: 200,
            data: { items: detail.status === 200 ? [detail.data] : [], nextCursor: null },
          };
        }
        return fixture.reply(method, url, scoped, body);
      }
      const reply = route();
      if (reply === 'disconnect') return res.destroy();
      res
        .writeHead(reply.status, { 'content-type': 'application/json' })
        .end(JSON.stringify(reply.data));
    });
  });
  try {
    await once(gateway, 'listening');
    const address = gateway.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const api = 'http://127.0.0.1:' + address.port;
    const origin = await startPortal(api, secret, children);
    async function signIn(actor: Buyer): Promise<Headers> {
      // As in the portal, switching the pinned organization requires a new sign-in.
      // Keep the subject, roles and CSRF token constant to isolate the organization check.
      const { organizationId } = members[actor];
      const accessToken = actingAccessToken(organizationId, roles, {
        sub: subject,
        rasta_uid: subject,
        org_ids: ids,
        org_roles: ids.map((id) => id + ':' + roles[0]),
        jti: randomUUID(),
      });
      const now = Math.floor(Date.now() / 1000);
      const value = sealSession(
        {
          subject,
          organizationId,
          username: user.username,
          accessToken,
          issuedAt: now,
          accessTokenExpiresAt: now + sessionSeconds,
          refreshToken: 'fixture',
          csrfToken,
        },
        secret,
      );
      active = { actor, authorization: 'Bearer ' + accessToken };
      await page
        .context()
        .addCookies([
          { name: SESSION_COOKIE, value, url: origin, httpOnly: true, sameSite: 'Strict' },
        ]);
      return { authorization: active.authorization, 'x-organization-id': organizationId };
    }
    await run({ api, origin, signIn, calls });
    expect(calls.filter((call) => call === 'invalid session')).toEqual([]);
  } finally {
    for (const child of children) if (child.connected) child.disconnect();
    gateway.close();
    gateway.closeAllConnections();
  }
}

async function discovery(page: Page, origin: string): Promise<string> {
  await page.goto(origin);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fa');
  const link = page
    .getByRole('region', { name: 'دسترسی سریع' })
    .getByRole('link', { name: 'استعلام‌های خرید', exact: true });
  await link.click();
  await expect(page).toHaveURL(/\/procurement\/discovery\?/);
  const url = new URL(page.url());
  expect(url.origin).toBe(origin);
  expect(url.searchParams.get('view')).toBe('buyer');
  const ctx = url.searchParams.get('ctx');
  if (!ctx) throw new Error('Missing active organization context');
  return ctx;
}

async function capture(page: Page, button: string): Promise<Request> {
  const target = new URL(page.url());
  const [sent] = await Promise.all([
    page.waitForRequest(
      (req) =>
        req.method() === 'POST' &&
        !!req.headers()['next-action'] &&
        new URL(req.url()).origin === target.origin &&
        new URL(req.url()).pathname === target.pathname,
    ),
    page.getByRole('button', { name: button, exact: true }).click(),
  ]);
  return sent;
}

async function replay(
  page: Page,
  portal: Portal,
  sent: Request,
  kind: 'RELOAD' | 'UNAVAILABLE',
  hidden: string[],
): Promise<void> {
  const { origin, calls } = portal;
  const action = sent.headers()['next-action'];
  const type = sent.headers()['content-type'];
  const body = sent.postDataBuffer();
  const url = new URL(sent.url());
  if (
    url.origin !== origin ||
    url.hostname !== '127.0.0.1' ||
    sent.method() !== 'POST' ||
    !action ||
    !type ||
    !body
  )
    throw new Error('Missing local submission');
  const session = (await page.context().cookies(origin)).find(
    ({ name }) => name === SESSION_COOKIE,
  );
  if (!session) throw new Error('Missing active session');
  const before = calls.length;
  // Replay the original form under the switched membership, never the captured cookie.
  const denied = await guardedFetch(url.href, {
    method: 'POST',
    headers: {
      origin,
      cookie: SESSION_COOKIE + '=' + session.value,
      'content-type': type,
      'next-action': action,
      accept: 'text/x-component',
    },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(replayTimeoutMs),
  });
  expect(denied.status).toBe(200);
  const payload = await denied.text();
  expect(payload.includes('"kind":"' + kind + '"')).toBe(true);
  expectNotDisclosed(payload, hidden);
  expect(calls.slice(before)).toEqual([]);
}

function amounts(minor: string): string[] {
  return [
    minor,
    BigInt(minor).toLocaleString('en-US'),
    BigInt(minor).toLocaleString('fa-IR'),
    BigInt(minor).toLocaleString('fa-IR', { useGrouping: false }),
  ];
}

function withdrawn(fixture: ProcurementHandoffs): string[] {
  const bid = fixture.withdrawingBid;
  return [
    bid.quotationId,
    bid.supplierOrganizationId,
    bid.content.answers[0].answer,
    ...amounts(bid.content.unitPriceMinor),
    ...amounts((BigInt(bid.content.unitPriceMinor) * BigInt(fixture.terms.quantity)).toString()),
    fixture.withdrawingReceipt.contentCommitment,
    fixture.withdrawingReceipt.receipt,
  ];
}

function confidential(fixture: ProcurementHandoffs): string[] {
  const { terms, alternative } = fixture;
  return [
    ...withdrawn(fixture),
    fixture.answer,
    fixture.reason,
    fixture.receipt,
    fixture.approvalId,
    fixture.purchaseOrderId,
    fixture.aggregationId,
    fixture.steps[0].authorityOrganizationId,
    fixture.steps[0].label,
    terms.quotationId,
    terms.supplierOrganizationId,
    ...amounts(terms.unitPriceMinor),
    ...amounts(terms.amountMinor),
    alternative.quotationId,
    alternative.supplierOrganizationId,
    alternative.content.answers[0].answer,
    ...amounts(alternative.content.unitPriceMinor),
    ...amounts((BigInt(alternative.content.unitPriceMinor) * BigInt(terms.quantity)).toString()),
  ];
}

async function openGroup(
  page: Page,
  origin: string,
  fixture: ProcurementHandoffs,
): Promise<{ ctx: string; quotations: string; evaluation: string }> {
  const ctx = await discovery(page, origin);
  const { rfqId } = fixture.terms;
  await page.getByRole('link', { name: 'استعلام ' + rfqId, exact: true }).click();
  await expect(page).toHaveURL(
    ({ pathname, searchParams }) =>
      pathname === '/procurement/discovery/' + rfqId &&
      searchParams.get('side') === 'BUYER' &&
      searchParams.get('ctx') === ctx,
  );
  const main = page.getByRole('main');
  await expect(main).toContainText(fixture.aggregationId);
  await main.getByRole('link', { name: 'مشاهده پیشنهادها' }).click();
  await expect(main).toContainText(fixture.answer);
  await expect(main).toContainText(fixture.alternative.content.answers[0].answer);
  expectNotDisclosed(await page.content(), withdrawn(fixture));
  const quotations = page.url();
  await main.getByRole('link', { name: 'مشاهده ارزیابی' }).click();
  const rank = fixture.snapshot.status === 'EVALUATED' ? 'رتبه نهایی' : 'رتبه موقت';
  await expect(main.getByText(rank, { exact: true })).toHaveCount(2);
  for (const [id, position] of [
    [fixture.terms.quotationId, '۱'],
    [fixture.alternative.quotationId, '۲'],
  ]) {
    const row = main.getByRole('listitem').filter({ has: page.getByText(id, { exact: true }) });
    await expect(row.getByText(rank, { exact: true }).locator('..').locator('dd')).toHaveText(
      position,
    );
  }
  expect(fixture.reads).toContain('requester /v1/rfqs/' + rfqId + '/quotations');
  expect(fixture.reads).toContain('requester /v1/rfqs/' + rfqId + '/evaluation');
  expectNotDisclosed(await page.content(), [
    ...withdrawn(fixture),
    fixture.answer,
    fixture.alternative.content.answers[0].answer,
    ...amounts(fixture.terms.unitPriceMinor),
    ...amounts(fixture.alternative.content.unitPriceMinor),
  ]);
  return { ctx, quotations, evaluation: page.url() };
}

async function checkSwitch(
  page: Page,
  portal: Portal,
  fixture: ProcurementHandoffs,
  ctx: string,
  sent: Request,
  kind: 'RELOAD' | 'UNAVAILABLE',
  targets: string[],
): Promise<Headers> {
  const { calls, origin } = portal;
  const other = await page.context().newPage();
  const headers = await portal.signIn('foreignBuyer');
  const start = calls.length;
  const next = await discovery(other, origin);
  expect(next === ctx).toBe(false);
  await expect(other.getByRole('main')).toContainText('برای سازمان فعال استعلامی یافت نشد.');
  expect(calls.slice(start)).toContain('foreignBuyer GET ' + buyerList);
  const hidden = confidential(fixture);
  expectNotDisclosed(await other.content(), [...hidden, fixture.terms.rfqId]);
  await replay(other, portal, sent, kind, hidden);

  for (const target of targets) {
    const direct = new URL(target);
    expect(direct.origin).toBe(origin);
    expect(direct.searchParams.get('ctx')).toBe(ctx);
    for (const tag of [ctx, null, next]) {
      if (tag) direct.searchParams.set('ctx', tag);
      else direct.searchParams.delete('ctx');
      const response = await other.goto(direct.href);
      if (!response) throw new Error('Missing direct navigation response');
      await expect(other.getByRole('main')).toContainText('استعلام یافت نشد');
      await expect(
        other.getByRole('button', {
          name: /نهایی کردن ارزیابی|پیش‌نمایش مراحل تأیید|ارسال درخواست تأیید خرید/,
        }),
      ).toHaveCount(0);
      expectNotDisclosed(await response.text(), hidden);
      expectNotDisclosed(await other.content(), hidden);
      expectNotDisclosed(decodeURIComponent(other.url()), hidden);
    }
  }
  const switched = calls.slice(start);
  const detail = 'foreignBuyer GET /v1/rfqs/' + fixture.terms.rfqId;
  expect(switched).toContain(detail);
  expect(switched.filter((call) => call.startsWith(detail + '/'))).toEqual([]);
  expect(switched.every((call) => call.startsWith('foreignBuyer GET '))).toBe(true);
  return headers;
}

test('provincial grouped RFQ binds the opened bids and evaluation submission to the active buyer', async ({
  page,
}) => {
  const fixture = new ProcurementHandoffs();
  Object.assign(fixture.snapshot, { status: 'EVALUATING', submitted: true, withdrawn: true });
  await withPortal(page, fixture, async (portal) => {
    await portal.signIn('requester');
    const { ctx, quotations, evaluation } = await openGroup(page, portal.origin, fixture);
    const main = page.getByRole('main');
    await main.getByRole('checkbox', { name: 'تأیید نهایی شدن ارزیابی' }).check();
    // The handoff fixture refuses a stale version. A refused command cannot finalize this RFQ.
    const sent = await capture(page, 'نهایی کردن ارزیابی');
    await expect(main).toContainText('نهایی شدن ارزیابی تأیید نشد.');
    expect(fixture.writes).toEqual([fixture.finalize]);
    expect(fixture.keys).toHaveLength(1);
    await checkSwitch(page, portal, fixture, ctx, sent, 'RELOAD', [quotations, evaluation]);
    expect(fixture.writes).toEqual([fixture.finalize]);
    expect(fixture.keys).toHaveLength(1);
    expect(fixture.snapshot.status).toBe('EVALUATING');
    expect(fixture.snapshot.history).toBe('none');
    expect(fixture.issuanceCount).toBe(0);
  });
});

test('provincial final selection stays pending for the original grouped RFQ after a membership switch', async ({
  page,
  request,
}) => {
  // Start independently with an already finalized evaluation, never promote a refused submission.
  const fixture = ProcurementHandoffs.evaluatedGroup();
  const { terms, alternative } = fixture;
  await withPortal(page, fixture, async (portal) => {
    const buyer = await portal.signIn('requester');
    const { ctx, quotations, evaluation } = await openGroup(page, portal.origin, fixture);
    const main = page.getByRole('main');
    await expect(main.getByRole('button', { name: 'نهایی کردن ارزیابی' })).toHaveCount(0);
    await expect(
      main.getByRole('link', { name: new RegExp('مشاهده .*' + alternative.quotationId) }),
    ).toBeVisible();
    await main.getByRole('link', { name: new RegExp('مشاهده .*' + terms.quotationId) }).click();
    const amount = BigInt(terms.unitPriceMinor) * BigInt(terms.quantity);
    expect(amount.toString()).toBe(terms.amountMinor);
    await expect(main).toContainText(amount.toLocaleString('fa-IR'));
    const ranked = page.url();
    expect(new URL(ranked).searchParams.has('ranked')).toBe(true);
    await main.getByRole('textbox', { name: 'پیش‌نویس دلیل انتخاب' }).fill(fixture.reason);
    await main.getByRole('button', { name: 'پیش‌نمایش دلیل' }).click();
    await expect(main).toContainText(fixture.reason);
    const sent = await capture(page, 'پیش‌نمایش مراحل تأیید');
    const preview = main.getByRole('region', { name: 'پیش‌نمایش تأیید خرید' });
    await expect(preview).toContainText('تأیید مستقل خرید');
    for (const [label, value] of [
      ['شناسه استعلام', terms.rfqId],
      ['نسخه استعلام', terms.rfqVersion.toLocaleString('fa-IR')],
      ['شناسه پیشنهاد', terms.quotationId],
      ['نسخه پیشنهاد', terms.revision.toLocaleString('fa-IR')],
      ['شناسه تأمین‌کننده', terms.supplierOrganizationId],
      ['مقدار', terms.quantity.toLocaleString('fa-IR')],
      ['قیمت واحد', BigInt(terms.unitPriceMinor).toLocaleString('fa-IR')],
      ['مبلغ کل', amount.toLocaleString('fa-IR')],
    ]) {
      await expect(
        preview.getByText(label, { exact: true }).locator('..').locator('dd'),
      ).toContainText(value);
    }
    await expect(main.getByRole('button', { name: 'ارسال درخواست تأیید خرید' })).toBeDisabled();
    expectNotDisclosed(await page.content(), withdrawn(fixture));
    expectNotDisclosed(decodeURIComponent(ranked), confidential(fixture));
    expect(fixture.writes).toEqual([]);

    // ADR-070 §6 keeps the browser at preview. Submit and replay only through the
    // isolated authenticated API, with the exact selected terms and a single key.
    const rfq = '/v1/rfqs/' + terms.rfqId;
    const selection = rfq + '/purchase-order';
    expect(fixture.reads).toContain('requester ' + selection + '/approval-preview');
    const history = portal.api + rfq + '/purchase-order-approvals';
    const key = randomUUID();
    const data = {
      expectedVersion: terms.rfqVersion,
      expectedRevision: terms.revision,
      quotationId: terms.quotationId,
      justification: fixture.reason,
    };
    const submit = (headers: Headers, suffix = '') =>
      request.post(portal.api + selection + suffix, {
        headers: { ...headers, 'idempotency-key': key },
        data,
        maxRedirects: 0,
      });
    for (let attempt = 0; attempt < 2; attempt++) {
      const accepted = await submit(buyer);
      expect(accepted.status()).toBe(202);
      expect(await accepted.json()).toEqual({ approvalId: fixture.approvalId });
    }
    async function checkPending(headers: Headers): Promise<void> {
      const receipt = await submit(headers, '/receipt');
      expect(receipt.status()).toBe(200);
      expect(await receipt.json()).toEqual({ approvalId: fixture.approvalId });
      const response = await request.get(history, { headers, maxRedirects: 0 });
      expect(response.status()).toBe(200);
      expect(await response.json()).toEqual({
        items: [{ status: 'PENDING', currentStepOrder: 1, steps: fixture.steps, terms }],
      });
      expect(fixture.writes).toEqual(['requester POST ' + selection]);
      expect(fixture.keys).toEqual([key]);
      expect(fixture.snapshot.status).toBe('EVALUATED');
      expect(fixture.issuanceCount).toBe(0);
    }
    await checkPending(buyer);
    await main.getByRole('link', { name: 'مشاهده مراحل تأیید' }).click();
    await expect(main).toContainText('در انتظار بررسی');
    const other = await checkSwitch(page, portal, fixture, ctx, sent, 'UNAVAILABLE', [
      quotations,
      evaluation,
      ranked,
      page.url(),
    ]);
    for (const denied of [
      await submit(other),
      await submit(other, '/receipt'),
      await request.get(portal.api + rfq + '/quotations', { headers: other, maxRedirects: 0 }),
      await request.get(portal.api + rfq + '/evaluation', { headers: other, maxRedirects: 0 }),
      await request.get(history, { headers: other, maxRedirects: 0 }),
    ]) {
      expect(denied.status()).toBe(404);
      expectNotDisclosed(await denied.text(), confidential(fixture));
    }
    await checkPending(await portal.signIn('requester'));
  });
});
