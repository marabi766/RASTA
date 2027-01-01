import { fork, type ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { expectNotDisclosed } from '@rasta/testing';
import { FLASH_PARAM, SUBMISSION_FIELD } from '../src/lib/form-fields';
import { toPersianDigits } from '../src/lib/format';
import type { AggregationRecord, DemandRecord } from '../src/server/demands';
import type { GatewayProblem } from '../src/server/gateway';
import type { CurrentUser } from '../src/server/identity';
import {
  memoryUnresolvedStore,
  READ_SCRIPT,
  RESERVE_SCRIPT,
  SETTLE_SCRIPT,
  type FreshRecord,
} from '../src/server/unresolved-request-store';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type Locator, type Page } from './expect';
import { localActionReply } from './fixtures/province-action';
import { listenOnLoopback } from './fixtures/loopback-http';
import { isHomeReceiptQueue } from './fixtures/province-receipt-queue';
import { signInMember } from './fixtures/settlement-session';

type GatewayListener = Parameters<typeof listenOnLoopback>[0];
type IncomingMessage = Parameters<GatewayListener>[0];
type ServerResponse = Parameters<GatewayListener>[1];

const suffix = '0'.repeat(26);
const person = {
  id: 'USR_' + suffix,
  username: 'operator',
  firstName: 'کاربر',
  lastName: 'آزمایشی',
  status: 'ACTIVE',
};
const buyer = {
  id: 'MBR_' + '1'.repeat(26),
  organizationId: 'ORG_' + '1'.repeat(26),
  organizationName: 'شرکت خریدار آزمایشی',
  roles: ['PROCUREMENT_USER'],
  status: 'ACTIVE',
};
const restricted = {
  id: 'MBR_' + '2'.repeat(26),
  organizationId: 'ORG_' + '2'.repeat(26),
  organizationName: 'شرکت ناوگان آزمایشی',
  roles: ['FLEET_MANAGER'],
  status: 'ACTIVE',
};
const memberships = [buyer, restricted];
type Membership = (typeof memberships)[number];

const timestamp = '2026-09-20T08:00:00.000Z';

const demandPath = '/procurement/demands';
const demandApi = '/v1/demand-requests';
const success = 'درخواست نیاز ثبت شد و به پنجره تجمیع باز همین کالا پیوست.';
const first = { productId: 'PRD_' + '3'.repeat(26), quantity: 2, note: 'نیاز نخست خریدار' };
const stale = { productId: 'PRD_' + '4'.repeat(26), quantity: 3, note: 'نیاز ارسال‌نشده خریدار' };
const restored = { productId: 'PRD_' + '5'.repeat(26), quantity: 4, note: 'نیاز پس از بازگشت' };
type DemandInput = typeof first;

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const privateMessage = 'gateway-only demand detail';
function refuse(res: ServerResponse, status: number, code: string): void {
  respond(res, status, { code, message: privateMessage } satisfies GatewayProblem);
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

// Production Next requires Redis for unresolved commands. Accept only the client's
// handshake and this form's operations, using the portal's own test store for
// their semantics. Never contact an ambient Redis or acknowledge an unknown write.
const maxFrameBytes = 128 * 1024;
// The longest command is EVAL, a script, a key count, two keys, six scope and ten reserve arguments.
const maxCommandFields = 21;
function readFrame(data: Buffer): { fields: string[]; consumed: number } | null {
  let offset = 0;
  function size(prefix: string): number | null {
    const end = data.indexOf('\r\n', offset);
    if (end < 0) return null;
    const line = data.toString('utf8', offset, end);
    if (!line.startsWith(prefix) || !/^\d+$/.test(line.slice(1))) throw new Error('Bad frame');
    offset = end + 2;
    return Number(line.slice(1));
  }
  const count = size('*');
  if (count === null) return null;
  if (count < 1 || count > maxCommandFields) throw new Error('Bad frame length');
  const fields: string[] = [];
  while (fields.length < count) {
    const bytes = size('$');
    if (bytes === null || offset + bytes + 2 > data.length) return null;
    const end = offset + bytes;
    if (data.toString('utf8', end, end + 2) !== '\r\n') throw new Error('Bad bulk string');
    fields.push(data.toString('utf8', offset, end));
    offset = end + 2;
  }
  return { fields, consumed: offset };
}

function bulk(value: string): string {
  return '$' + Buffer.byteLength(value) + '\r\n' + value + '\r\n';
}

function arrayReply(...values: string[]): string {
  return '*' + values.length + '\r\n' + values.map(bulk).join('');
}

function demandReservations() {
  const store = memoryUnresolvedStore();
  const sockets = new Set<Socket>();
  const events: string[] = [];
  let inFlight: { key: string; deadline: number } | undefined;

  async function reply(fields: string[]): Promise<string> {
    const [command, script, count, recordKey, setKey, ...scope] = fields;
    if (command === 'client' && script === 'SETINFO') return '+OK\r\n';
    if (command === 'info') return bulk('loading:0\r\nredis_version:7.2.0\r\n');
    // The memory store already uses the portal's policies (the sixth scope field).
    const [org, login, purpose, target, bind, , ...args] = scope;
    if (
      command !== 'eval' ||
      count !== '2' ||
      org !== buyer.organizationId ||
      purpose !== 'procurement-demand' ||
      target !== 'submit'
    ) {
      throw new Error('Unexpected reservation scope');
    }
    const binding = { recordKey, setKey, org, login, purpose, target, bind };
    if (script === READ_SCRIPT) {
      const { record, now } = await store.read(binding);
      return arrayReply(record ? 'OK' : 'NONE', record ? JSON.stringify(record) : '', String(now));
    }
    if (script === RESERVE_SCRIPT) {
      const [cap, leaseMs, key, digest, attemptId, fresh, windowMs] = args;
      const result = await store.reserve({
        binding,
        cap: Number(cap),
        leaseMs: Number(leaseMs),
        key,
        digest,
        attemptId,
        fresh: JSON.parse(fresh) as FreshRecord,
        windowMs: Number(windowMs),
      });
      if (
        inFlight ||
        result.kind !== 'RESERVED' ||
        result.retry ||
        typeof result.record.deadline !== 'number'
      )
        throw new Error('Expected fresh reservation');
      inFlight = { key: result.record.key, deadline: result.record.deadline };
      events.push('reserved');
      return arrayReply('RESERVED', JSON.stringify(result.record), '0', String(result.now));
    }
    if (script === SETTLE_SCRIPT && args[2] === 'DONE' && inFlight) {
      const result = await store.settle(binding, args[0], args[1], args[2]);
      if (result !== 'DELETED') throw new Error('Demand reservation was not settled');
      inFlight = undefined;
      events.push('settled');
      return bulk(result);
    }
    throw new Error('Unexpected reservation operation');
  }

  async function serve(socket: Socket): Promise<void> {
    let pending = Buffer.alloc(0);
    for await (const chunk of socket) {
      if (!Buffer.isBuffer(chunk) || pending.length + chunk.length > maxFrameBytes) {
        throw new Error('Oversized reservation request');
      }
      pending = Buffer.concat([pending, chunk]);
      let frame = readFrame(pending);
      while (frame) {
        socket.write(await reply(frame.fields));
        pending = pending.subarray(frame.consumed);
        frame = readFrame(pending);
      }
    }
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    void serve(socket).catch(() => {
      events.push('rejected');
      socket.destroy();
    });
  });
  return {
    server,
    events,
    matches(key: string, deadline: unknown): boolean {
      return inFlight?.key === key && String(inFlight.deadline) === deadline;
    },
    close(): void {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

function aggregation(row: DemandRecord): AggregationRecord {
  const windowHours = 2;
  const hourMs = 3_600_000;
  return {
    id: row.aggregationId,
    organizationId: row.organizationId,
    productId: row.productId,
    status: 'OPEN',
    openedAt: row.submittedAt,
    closesAt: new Date(Date.parse(row.submittedAt) + windowHours * hourMs).toISOString(),
    totalQuantity: row.quantity,
    demandCount: 1,
    extensionCount: 0,
    setting: { windowHours, minQuantity: 5, shortfallPolicy: 'CLOSE', settingVersion: 1 },
    closedAt: null,
    cancelledAt: null,
    cancelReason: null,
    rfqId: null,
    version: 2,
  };
}

// A receipt binds the authenticated actor, organization, submission and stored snapshot.
function receiptTag(token: string, key: string, row: DemandRecord): string {
  const signingKey = createHmac('sha256', token).update('demand-submission-receipt:v1').digest();
  return createHmac('sha256', signingKey)
    .update(
      JSON.stringify([
        person.id,
        person.id,
        row.organizationId,
        key,
        row.id,
        row.productId,
        row.quantity,
        row.note,
        row.aggregationId,
        row.status,
        row.submittedAt,
        row.withdrawnAt,
        row.withdrawReason,
        row.version,
      ]),
    )
    .digest('hex');
}

// Both grants remain in the token. Every read and command must use the active membership.
// The buyer followed a specific product, not the first result with a matching SKU.
const selectedGood = {
  id: first.productId,
  name: 'فیلتر روغن موتور',
  kind: 'GOOD',
  category: 'قطعات خودرو',
  sku: 'FILTER-001',
  unit: 'عدد',
};
const conflictingGood = {
  ...selectedGood,
  id: stale.productId,
  name: 'فیلتر هوای خودرو',
  sku: first.productId,
  unit: 'بسته',
};

function demandGateway({ catalogue = false }: { catalogue?: boolean } = {}) {
  let active: Membership | undefined;
  let token: string | undefined;
  const reservations = demandReservations();
  let expected: { key: string; input: DemandInput } | undefined;
  const rows: DemandRecord[] = [];
  const keys = new Set<string>();
  const unexpected: string[] = [];
  const membershipReads: string[] = [];
  const commands: string[] = [];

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
    const { pathname: path, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
    // Record attempts before authorization or deduplication can hide a stale send.
    if (req.method !== 'GET') commands.push(req.method + ' ' + path);
    if (
      !active ||
      !token ||
      req.headers.authorization !== 'Bearer ' + token ||
      req.headers['x-organization-id'] !== active.organizationId
    ) {
      unexpected.push('credential/organization mismatch');
      return refuse(res, 401, 'UNAUTHORIZED');
    }
    const { organizationId } = active;
    const list = (items: unknown[]): void => respond(res, 200, { items, nextCursor: null });
    if (req.method === 'GET') {
      if (path === '/v1/users/me') {
        membershipReads.push(active.id);
        return respond(res, 200, {
          ...person,
          memberships,
          activeOrganizationId: organizationId,
          effectiveRoles: active.roles,
          grantableRoles: [],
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
      if (path === '/v1/assets')
        return respond(res, 200, { items: [], nextCursor: null, hasMore: false });
      // The personal approval inbox is checked for both memberships on the dashboard.
      if (path === '/v1/purchase-order-approvals' && !searchParams.size) return list([]);
      if (active === buyer) {
        if (
          (path === '/v1/returns' &&
            searchParams.get('role') === 'BUYER' &&
            searchParams.get('status') === 'RESOLVED') ||
          (path === '/v1/rfqs' && searchParams.get('side') === 'BUYER')
        )
          return list([]);
        if (isHomeReceiptQueue(path, searchParams)) return list([]);
        if (catalogue) {
          if (path === '/v1/aggregation-settings' && !searchParams.size) {
            return respond(res, 200, {
              windowHours: 2,
              minQuantity: 5,
              shortfallPolicy: 'CLOSE',
              settingVersion: 1,
              recordedAt: timestamp,
            });
          }
          if (path === '/v1/products') {
            const q = searchParams.get('q');
            return list(
              q === null ? [selectedGood] : q === selectedGood.id ? [conflictingGood] : [],
            );
          }
          if (path === '/v1/products/' + selectedGood.id) return respond(res, 200, selectedGood);
          if (path === '/v1/orders' && searchParams.get('role') === 'BUYER') return list([]);
          if (path === '/v1/suppliers') return list([]);
        }
        const own = rows.filter((row) => row.organizationId === organizationId);
        if (path === '/v1/aggregations') return list(own.map(aggregation));
        if (path === demandApi) return list(own.reverse());
        for (const row of own) {
          if (path === demandApi + '/' + row.id) return respond(res, 200, row);
          if (path === '/v1/aggregations/' + row.aggregationId)
            return respond(res, 200, aggregation(row));
        }
      }
    }
    if (req.method === 'POST' && path === demandApi && active === buyer && expected) {
      const { key, input } = expected;
      if (
        !searchParams.size &&
        req.headers['idempotency-key'] === key &&
        !keys.has(key) &&
        reservations.matches(key, req.headers['idempotency-replay-deadline']) &&
        isDeepStrictEqual(await commandPayload(req), input)
      ) {
        const serial = String(rows.length + 1).padStart(26, '0');
        const row: DemandRecord = {
          id: 'DMD_' + serial,
          organizationId,
          ...input,
          aggregationId: 'AGG_' + serial,
          status: 'SUBMITTED',
          submittedAt: new Date().toISOString(),
          withdrawnAt: null,
          withdrawReason: null,
          version: 1,
        };
        expected = undefined;
        keys.add(key);
        rows.push(row);
        return respond(res, 201, { ...row, receiptTag: receiptTag(token, key, row) });
      }
    }
    unexpected.push(req.method + ' ' + path);
    return refuse(res, 403, 'FORBIDDEN');
  }

  const gateway = listenOnLoopback((req, res) => {
    void handle(req, res).catch(() => {
      unexpected.push('invalid gateway request');
      refuse(res, 400, 'VALIDATION_ERROR');
    });
  });
  return {
    gateway,
    reservations,
    catalogue,
    select,
    unexpected,
    commands,
    membershipReads,
    expectSubmission(key: string, input: DemandInput): void {
      expected = { key, input };
    },
    products(organizationId: string): string[] {
      return rows
        .filter((row) => row.organizationId === organizationId)
        .map((row) => row.productId);
    },
  };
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
  { gateway, reservations, catalogue }: ReturnType<typeof demandGateway>,
  run: (url: string, secret: string) => Promise<void>,
): Promise<void> {
  const secret = randomBytes(32).toString('hex');
  let child: ChildProcess | undefined;
  try {
    await Promise.all([
      once(gateway, 'listening'),
      once(reservations.server.listen(0, '127.0.0.1'), 'listening'),
    ]);
    const storeAddress = reservations.server.address();
    if (!storeAddress || typeof storeAddress === 'string') throw new Error('Missing store address');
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
        ...(catalogue ? { WEB_PAYMENT_DISCLOSURE_DISABLED: 'true' } : {}),
        WEB_REDIS_URL: 'redis://127.0.0.1:' + storeAddress.port,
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
    reservations.close();
  }
}

test.use({ locale: 'fa-IR', timezoneId: 'Asia/Tehran' });

async function checkHome(page: Page, origin: string, active: Membership): Promise<void> {
  await page.goto(origin);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.locator('html')).toHaveAttribute('lang', 'fa');
  const banner = page.getByRole('banner');
  await expect(banner).toContainText(active.organizationName);
  await expect(banner.getByRole('link', { name: 'تغییر حساب' })).toHaveAttribute(
    'href',
    '/auth/login?prompt=login',
  );
  await expect(
    page.getByText(active === buyer ? restricted.organizationName : buyer.organizationName),
  ).toHaveCount(0);
  await expect(page.locator('[aria-labelledby="roles"] li')).toHaveText([
    active === buyer ? 'کاربر تدارکات' : 'مدیر ناوگان',
  ]);
  for (const actions of [
    page.getByRole('navigation', { name: 'ناوبری اصلی' }),
    page.locator('[aria-labelledby="organization-actions"]'),
  ]) {
    const link = (name: string): Locator => actions.getByRole('link', { name, exact: true });
    if (active === buyer) {
      await expect(link('نیازهای تدارکات')).toHaveAttribute('href', demandPath);
      await expect(link('تجمیع نیازهای خرید')).toHaveAttribute('href', '/procurement/discovery');
    } else {
      await expect(link('نیازهای تدارکات')).toHaveCount(0);
      await expect(link('تجمیع نیازهای خرید')).toHaveCount(0);
    }
  }
  if (active === restricted) {
    await expect(
      page.locator('a[href^="' + demandPath + '"], a[href^="/procurement/discovery"]'),
    ).toHaveCount(0);
    checkNoDemand(await page.content());
  }
}

function checkNoDemand(content: string): void {
  expectNotDisclosed(content, [
    buyer.id,
    buyer.organizationId,
    buyer.organizationName,
    first.productId,
    first.note,
    stale.productId,
    stale.note,
    /AGG_[0-9A-Z]{26}/,
    privateMessage,
    success,
  ]);
}

async function checkDenied(page: Page, response: Awaited<ReturnType<Page['goto']>>): Promise<void> {
  if (!response) throw new Error('Missing demand page response');
  checkNoDemand(await response.text());
  await expect(page.getByRole('heading', { name: '404', level: 1 })).toBeVisible();
  await expect(form(page)).toHaveCount(0);
  checkNoDemand(await page.content());
}

function form(page: Page): Locator {
  return page.getByRole('main').getByRole('region', { name: 'ثبت نیاز تازه', exact: true });
}

function submitButton(page: Page): Locator {
  return form(page).getByRole('button', { name: 'ثبت نیاز', exact: true });
}

function submissionField(page: Page): Locator {
  return form(page).locator('input[name="' + SUBMISSION_FIELD + '"]');
}

async function prepare(page: Page, input: DemandInput): Promise<string> {
  const section = form(page);
  await section.locator('input[name="productId"]').fill(input.productId);
  await section.locator('input[name="quantity"]').fill(String(input.quantity));
  await section.locator('[name="note"]').fill(input.note);
  await expect(submitButton(page)).toBeEnabled();
  const key = await submissionField(page).inputValue();
  expect(key.length).toBeGreaterThan(0);
  return key;
}

async function rejectStale(page: Page, originalKey: string): Promise<void> {
  await page.bringToFront();
  const url = page.url();
  const draft = form(page);
  await expect(draft.locator('input[name="productId"]')).toHaveValue(stale.productId);
  await expect(draft.locator('input[name="quantity"]')).toHaveValue(String(stale.quantity));
  await expect(draft.locator('[name="note"]')).toHaveValue(stale.note);
  expect((await submissionField(page).inputValue()) === originalKey).toBe(true);
  await expect(draft.getByRole('alert')).toHaveCount(0);
  checkNoDemand(await localActionReply(submitButton(page)));
  await expect(draft.getByRole('alert')).toHaveText(
    'این درخواست معتبر شناخته نشد. صفحه را تازه کنید و دوباره تلاش کنید.',
  );
  await expect(page).toHaveURL(url);
  await expect(page.getByRole('main')).not.toContainText(success);
}

async function submit(
  page: Page,
  fixture: ReturnType<typeof demandGateway>,
  input: DemandInput,
): Promise<string> {
  const key = await prepare(page, input);
  fixture.expectSubmission(key, input);
  await submitButton(page).click();
  await expect(page).toHaveURL(/\/procurement\/demands\/DMD_[0-9A-Z]{26}/);
  const main = page.getByRole('main');
  await expect(main).toContainText(success);
  const demand = main.getByRole('region', { name: 'نیاز', exact: true });
  await expect(demand).toContainText(input.productId);
  await expect(demand).toContainText(toPersianDigits(String(input.quantity)) + ' واحد پایه کالا');
  await expect(demand).toContainText(input.note);
  const aggregationPanel = main.getByRole('region', { name: 'پنجره تجمیع', exact: true });
  await expect(aggregationPanel.getByRole('link', { name: /پنجره تجمیع/ })).toHaveAttribute(
    'href',
    /^\/procurement\/discovery\/aggregations\/AGG_[0-9A-Z]{26}/,
  );
  expect(Boolean(new URL(page.url()).searchParams.get(FLASH_PARAM))).toBe(true);
  expectNotDisclosed(decodeURIComponent(page.url()), [input.note, input.productId, privateMessage]);
  return key;
}

test('provincial demand submission follows the active membership across an open form and back', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  const fixture = demandGateway();
  await withPortal(fixture, async (origin, secret) => {
    const switchTo = async (target: Page, active: Membership): Promise<void> => {
      const before = fixture.membershipReads.length;
      await signInMember(context, origin, secret, fixture.select(active));
      await checkHome(target, origin, active);
      expect(fixture.membershipReads.slice(before)).toContain(active.id);
      expect(fixture.unexpected).toEqual([]);
    };
    const checkWrites = (products: DemandInput[]): void => {
      expect(fixture.commands).toEqual(products.map(() => 'POST ' + demandApi));
      expect(fixture.reservations.events).toEqual(products.flatMap(() => ['reserved', 'settled']));
      expect(fixture.products(buyer.organizationId)).toEqual(
        products.map((input) => input.productId),
      );
      expect(fixture.products(restricted.organizationId)).toEqual([]);
      expect(fixture.unexpected).toEqual([]);
    };
    const link = (target: Page): Locator =>
      target
        .getByRole('navigation', { name: 'ناوبری اصلی' })
        .getByRole('link', { name: 'نیازهای تدارکات', exact: true });

    await switchTo(page, buyer);
    await link(page).click();
    await expect(page).toHaveURL(origin + demandPath);
    checkWrites([]);
    const firstKey = await submit(page, fixture, first);
    const detail = new URL(page.url());
    checkWrites([first]);

    // A new, never-sent submission rules out replay protection as the cause of refusal.
    await page.goto(origin + demandPath);
    await expect(page.getByRole('main')).toContainText(first.productId);
    const staleKey = await prepare(page, stale);
    expect(staleKey !== firstKey).toBe(true);
    const switched = await context.newPage();
    await switchTo(switched, restricted);
    for (const url of [origin + demandPath, detail.origin + detail.pathname, detail.href]) {
      await checkDenied(switched, await switched.goto(url));
    }
    checkWrites([first]);
    await rejectStale(page, staleKey);
    await checkDenied(page, await page.reload());
    checkWrites([first]);

    await switchTo(switched, buyer);
    await link(switched).click();
    await expect(switched.getByRole('main')).toContainText(first.productId);
    await expect(switched.getByRole('main')).not.toContainText(stale.productId);
    const restoredKey = await submit(switched, fixture, restored);
    expect(new Set([firstKey, staleKey, restoredKey]).size).toBe(3);
    await switched.goto(origin + demandPath);
    const list = switched.getByRole('main');
    await expect(list).toContainText(first.productId);
    await expect(list).toContainText(restored.productId);
    await expect(list).not.toContainText(stale.productId);
    checkWrites([first, restored]);
  });
});

test('a buyer reviews the exact search result on a phone before submitting one non-binding demand', async ({
  page,
  context,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = demandGateway({ catalogue: true });
  await withPortal(fixture, async (origin, secret) => {
    await signInMember(context, origin, secret, fixture.select(buyer));
    await page.goto(origin + '/search');
    const main = page.getByRole('main');
    await main.getByRole('searchbox').fill(selectedGood.sku);
    const request = main.getByRole('link', { name: /بررسی نیاز بدون تعهد خرید/ });
    await expect(request).toBeVisible();
    const target = new URL((await request.getAttribute('href')) ?? '', origin);
    expect(target.pathname).toBe(demandPath);
    expect(target.searchParams.get('q')).toBe(first.productId);
    await request.click();
    await expect(page).toHaveURL(target.href);

    const section = form(page);
    const exact = section.getByRole('radio', { name: new RegExp(selectedGood.name) });
    const other = section.getByRole('radio', { name: new RegExp(conflictingGood.name) });
    await expect(other).not.toBeChecked();
    await exact.check();
    await expect(exact).toBeChecked();
    const amount = section.locator('input[name="quantity"]');
    await amount.fill('۱');
    await section.locator('[name="note"]').fill(first.note);
    const preview = section.getByRole('button', { name: 'بازبینی نیاز', exact: true });
    const confirm = section.getByRole('button', { name: 'تأیید و ثبت نیاز', exact: true });
    await preview.click();
    await expect(confirm).toBeVisible();
    await amount.fill(toPersianDigits(String(first.quantity)));
    await expect(confirm).toHaveCount(0);
    await preview.click();
    const review = section.getByRole('region', { name: 'بازبینی نیاز', exact: true });
    await expect(review).toContainText(selectedGood.name);
    await expect(review).not.toContainText(conflictingGood.name);
    await expect(review).toContainText(
      toPersianDigits(String(first.quantity)) + ' ' + selectedGood.unit,
    );
    expect(fixture.commands).toEqual([]);
    expect(fixture.unexpected).toEqual([]);
    await expect(confirm).toBeEnabled();
    await confirm.scrollIntoViewIfNeeded();
    await expect(confirm).toBeInViewport({ ratio: 0.95 });

    const key = await submissionField(page).inputValue();
    fixture.expectSubmission(key, first);
    await confirm.click();
    await expect(page).toHaveURL(/\/procurement\/demands\/DMD_[0-9A-Z]{26}/);
    await expect(main).toContainText(success);
    await expect(main).toContainText(first.productId);
    await page.reload();
    await expect(main).toContainText(first.productId);
    expect(fixture.commands).toEqual(['POST ' + demandApi]);
    expect(fixture.products(buyer.organizationId)).toEqual([first.productId]);
    expect(fixture.products(restricted.organizationId)).toEqual([]);
    expect(fixture.unexpected).toEqual([]);
  });
});
