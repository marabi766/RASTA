import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { expectNotDisclosed } from '@rasta/testing';
import { SUBMISSION_FIELD } from '../src/lib/form-fields';
import { formatMoney, toPersianDigits } from '../src/lib/format';
import type { GatewayProblem } from '../src/server/gateway';
import type { CurrentUser } from '../src/server/identity';
import { actingAccessToken } from '../src/test/session-token';
import { expect, test, type Locator, type Page } from './expect';
import { localActionReply } from './fixtures/province-action';
import { listenOnLoopback } from './fixtures/loopback-http';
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
const manager = {
  id: 'MBR_' + '1'.repeat(26),
  organizationId: 'ORG_' + '1'.repeat(26),
  organizationName: 'شرکت ناوگان آزمایشی',
  roles: ['ORGANIZATION_ADMIN'],
  status: 'ACTIVE',
};
const restricted = {
  id: 'MBR_' + '2'.repeat(26),
  organizationId: 'ORG_' + '2'.repeat(26),
  organizationName: 'شرکت بهره‌بردار آزمایشی',
  roles: ['OPERATOR'],
  status: 'ACTIVE',
};
const memberships = [manager, restricted];
type Membership = (typeof memberships)[number];

const timestamp = '2026-09-20T08:00:00.000Z';
const asset = {
  id: 'AST-TEST-1',
  organizationId: manager.organizationId,
  name: 'لودر ویژهٔ ناوگان',
  type: 'LOADER',
  status: 'ACTIVE',
  version: 1,
};
const otherAsset = {
  ...asset,
  id: 'AST-TEST-2',
  organizationId: restricted.organizationId,
  name: 'لودر بهره‌بردار',
};
const scope = { organizationId: manager.organizationId, assetId: asset.id };
const coveragePeriod = {
  validFrom: '2026-01-01T00:00:00.000Z',
  validTo: '2027-01-01T00:00:00.000Z',
};
const policy = {
  ...scope,
  ...coveragePeriod,
  id: 'INS-TEST-1',
  policyNumber: 'POL-TEST-552',
  insurerName: 'بیمهٔ نمونه',
  coverage: 'THIRD_PARTY',
  premiumMinor: '420000',
  insuredValueMinor: null,
  status: 'ACTIVE',
  daysUntilExpiry: 2,
  renewalEligible: false,
};
const report = {
  ...scope,
  id: 'ADR-ONE',
  documentId: 'DOC-ONE',
  kind: 'OTHER',
  title: 'گزارش محرمانهٔ حادثه',
  issuedAt: null,
  expiresAt: null,
};
const filing = {
  policyId: policy.id,
  incidentAt: '2026-06-01T00:00:00.000Z',
  description: 'شرح محرمانهٔ حادثه برای ثبت پرونده',
  claimNumber: 'PRIV-CLAIM-TEST',
  claimedAmountMinor: '9007199254740993',
};
const submitted = {
  ...scope,
  ...filing,
  id: 'CLM-TEST-1',
  status: 'SUBMITTED',
  submittedBy: person.id,
  approvedAmountMinor: null,
  decidedAt: null,
  decidedBy: null,
  decisionNotes: null,
  settledAt: null,
  settlementReference: null,
  createdAt: timestamp,
  updatedAt: timestamp,
};
const attachment = {
  id: 'CLD-ONE',
  documentId: report.documentId,
  attachedBy: person.id,
  attachedAt: timestamp,
  state: 'ATTACHED',
  documentRemovedAt: null,
};
const reviewed = { ...submitted, status: 'UNDER_REVIEW' };
const approved = {
  ...reviewed,
  status: 'APPROVED',
  approvedAmountMinor: '9007199254740992',
  decidedBy: person.id,
  decidedAt: timestamp,
};
const assetsPath = '/v1/assets';
const assetPath = assetsPath + '/' + asset.id;
const claimsPath = assetPath + '/insurance-claims';
const claimPath = claimsPath + '/' + submitted.id;

// The detail endpoint issues a fresh opaque version for each evidence set and claim stage.
function version(status: string, documents: (typeof attachment)[]): string {
  return createHash('sha256')
    .update(JSON.stringify([status, documents]))
    .digest('base64url');
}

const transitions = [
  {
    path: claimsPath,
    body: filing,
    receipt: submitted,
    claim: submitted,
    documents: [],
    keyed: true,
  },
  {
    path: claimPath + '/documents',
    body: { documentId: report.documentId },
    receipt: attachment,
    claim: submitted,
    documents: [attachment],
    keyed: true,
  },
  {
    path: claimPath + '/review',
    body: { documentSetVersion: version(submitted.status, [attachment]) },
    receipt: reviewed,
    claim: reviewed,
    documents: [attachment],
    keyed: false,
  },
  {
    path: claimPath + '/decision',
    body: {
      decision: approved.status,
      approvedAmountMinor: approved.approvedAmountMinor,
      documentSetVersion: version(reviewed.status, [attachment]),
    },
    receipt: approved,
    claim: approved,
    documents: [attachment],
    keyed: false,
  },
];

function respond(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

const privateMessage = 'gateway-only claim detail';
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

// Both grants remain in the token. Every read and command must use the active membership.
function claimGateway() {
  let active: Membership | undefined;
  let token: string | undefined;
  const submissions: string[] = [];
  let completed = 0;
  const unexpected: string[] = [];
  const membershipReads: string[] = [];
  const commands: string[] = [];
  const denied: string[] = [];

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
    const list = (items: unknown[]): void =>
      respond(res, 200, { items, nextCursor: null, hasMore: false });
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
      const own = active === manager ? asset : otherAsset;
      const root = assetsPath + '/' + own.id;
      if (path === assetsPath) return list([own]);
      if (path === '/v1/wallets/provider/disclosure') return respond(res, 200, { simulated: true });
      const availability =
        path === '/v1/fleet/availability' || path === '/v1/fleet/availability/windows';
      if (
        active === restricted &&
        (path.startsWith(assetPath + '/') ||
          (availability && searchParams.get('assetId') === asset.id))
      ) {
        denied.push(path);
        return refuse(res, 404, 'NOT_FOUND');
      }
      if (availability && searchParams.get('assetId') === own.id) return list([]);
      if (path === root + '/dossier') {
        return respond(res, 200, {
          asset: own,
          compliance: {
            operable: false,
            blockers: ['The most recent technical inspection failed'],
            activeInsurance: active === manager ? policy : null,
          },
          costs: {
            maintenanceMinor: '0',
            partsAndOrdersMinor: '0',
            totalMinor: '0',
            entryCount: 0,
          },
          documents: active === manager ? [report] : [],
          recentActivity: [],
        });
      }
      if (path === root + '/inspections') return respond(res, 200, []);
      if (path === root + '/insurance-policies')
        return respond(res, 200, active === manager ? [policy] : []);
      if (path === root + '/insurance-quotes') return refuse(res, 404, 'NOT_FOUND');
      const current = transitions[completed - 1];
      if (path === root + '/insurance-claims') {
        return respond(res, 200, active === manager && current ? [current.claim] : []);
      }
      if (active === manager && path === claimPath && current) {
        const { claim, documents } = current;
        return respond(res, 200, {
          ...claim,
          coveragePeriod,
          documents,
          documentSetVersion: version(claim.status, documents),
          ...(claim.status === reviewed.status && { canDecide: true }),
        });
      }
    }

    const next = transitions[completed];
    if (
      active === manager &&
      req.method === 'POST' &&
      next &&
      path === next.path &&
      !searchParams.size &&
      (!next.keyed || submissions[completed]) &&
      req.headers['idempotency-key'] === (next.keyed ? submissions[completed] : undefined) &&
      isDeepStrictEqual(await commandPayload(req), next.body)
    ) {
      completed++;
      return respond(res, next.keyed ? 201 : 200, next.receipt);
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
    select,
    unexpected,
    commands,
    membershipReads,
    denied,
    async expectSubmission(form: Locator): Promise<void> {
      const key = await form.locator('input[name="' + SUBMISSION_FIELD + '"]').inputValue();
      expect(key).not.toBe('');
      expect(submissions.includes(key)).toBe(false);
      submissions.push(key);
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
  gateway: ReturnType<typeof claimGateway>['gateway'],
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
          provinceId: 'claim-membership-fixture',
          modules: ['insurance'],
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
    page.getByText(active === manager ? restricted.organizationName : manager.organizationName),
  ).toHaveCount(0);
  await expect(page.locator('[aria-labelledby="roles"] li')).toHaveText([
    active === manager ? 'مدیر سازمان' : 'اپراتور',
  ]);
}

const fileTitle = 'ثبت درخواست خسارت';
const attachTitle = 'افزودن مدرک به پروندهٔ خسارت';
const reviewTitle = 'آغاز بررسی خسارت';
const decisionTitle = 'ثبت تصمیم دربارهٔ خسارت';
const privateClaim = [
  submitted.id,
  filing.claimNumber,
  filing.description,
  attachment.id,
  ...[filing.claimedAmountMinor, approved.approvedAmountMinor].flatMap((amount) => [
    amount,
    toPersianDigits(amount),
    formatMoney(amount, undefined, { withLabel: false }),
  ]),
];
const privateDossier = [
  ...privateClaim,
  asset.name,
  report.documentId,
  report.title,
  policy.id,
  policy.policyNumber,
  policy.insurerName,
  policy.premiumMinor,
  formatMoney(policy.premiumMinor, undefined, { withLabel: false }),
  privateMessage,
];

async function openAsset(page: Page, active: Membership): Promise<void> {
  const own = active === manager ? asset : otherAsset;
  const foreign = active === manager ? otherAsset : asset;
  await page
    .getByRole('navigation', { name: 'ناوبری اصلی' })
    .getByRole('link', { name: 'ماشین‌آلات', exact: true })
    .click();
  await expect(page.getByRole('link', { name: foreign.name })).toHaveCount(0);
  await page.getByRole('link', { name: own.name, exact: true }).click();
  await expect(page.getByRole('heading', { name: own.name, exact: true })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe('/assets/' + own.id);
}

async function checkEvidence(page: Page): Promise<void> {
  await expect(page.getByText(/پیوست‌های ثبت‌شده: ۱/)).toBeVisible();
  const timeline = page.getByRole('list', { name: 'زمان ثبت و حذف مدارک' });
  await expect(timeline.getByRole('listitem')).toHaveCount(1);
  await expect(timeline).toContainText(report.title);
  expectNotDisclosed(page.url(), privateDossier);
}

// A confirmed write redirects to fresh evidence. A refused form stays in place.
async function submitAction(button: Locator, outcome: 'redirect' | 'refused'): Promise<void> {
  const page = button.page();
  const previous = new URL(page.url());
  if (outcome === 'refused') {
    expectNotDisclosed(await localActionReply(button), privateDossier);
    return;
  }
  const [request] = await Promise.all([
    page.waitForRequest(
      (pending) =>
        pending.method() === 'POST' && new URL(pending.url()).pathname === '/assets/' + asset.id,
    ),
    button.click(),
  ]);
  const response = await request.response();
  if (!response) throw new Error('Claim form returned no response');
  expect(response.status()).toBe(303);
  await page.waitForURL(
    (url) =>
      url.searchParams.has('claimFocus') &&
      url.searchParams.get('claimRetry') !== previous.searchParams.get('claimRetry'),
    { timeout: 15_000 },
  );
}

async function prepareDecision(page: Page): Promise<Locator> {
  await expect(page.getByRole('heading', { name: 'خسارت ۱ · در حال بررسی' })).toBeVisible();
  await checkEvidence(page);
  const form = page.getByRole('form', { name: decisionTitle });
  await expect(form).toContainText(filing.description);
  await expect(form).toContainText('ثبت تصمیم به معنی تأیید بیمه‌گر یا پرداخت نیست.');
  const choice = form.getByRole('combobox');
  const notes = form.getByLabel(/یادداشت تصمیم/);
  await choice.selectOption('REJECTED');
  await expect(notes).toHaveAttribute('aria-required', 'true');
  await choice.selectOption('APPROVED');
  await expect(notes).not.toHaveAttribute('aria-required', 'true');
  await form.getByLabel(/مبلغ تأییدشده/).fill(toPersianDigits(approved.approvedAmountMinor));
  await expect(choice).toHaveValue('APPROVED');
  return form.getByRole('button', { name: decisionTitle });
}

async function checkRestricted(page: Page): Promise<void> {
  for (const name of [fileTitle, attachTitle, reviewTitle, decisionTitle]) {
    await expect(page.getByRole('form', { name, includeHidden: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name, includeHidden: true })).toHaveCount(0);
  }
  expectNotDisclosed(page.url(), privateDossier);
  expectNotDisclosed(await page.content(), privateDossier);
}

async function selectPolicy(page: Page): Promise<Locator> {
  await page
    .getByRole('link', { name: 'ثبت خسارت برای بیمه‌نامهٔ ' + policy.policyNumber })
    .click();
  const form = page.getByRole('form', { name: fileTitle });
  const selectedPolicy = form.getByRole('combobox', { name: /بیمه‌نامهٔ زمان حادثه/ });
  await expect(selectedPolicy.locator('option:checked')).toContainText(policy.policyNumber);
  await expect(form.getByRole('button', { name: fileTitle })).toBeEnabled();
  return form;
}

type ReviewScenario = {
  fixture: ReturnType<typeof claimGateway>;
  origin: string;
  signInAndOpen: (tab: Page, active: Membership) => Promise<void>;
};

async function withMemberships(
  page: Page,
  run: (scenario: ReviewScenario) => Promise<void>,
): Promise<void> {
  const context = page.context();
  test.setTimeout(90_000);
  const fixture = claimGateway();
  await withPortal(fixture.gateway, async (origin, secret) => {
    async function signInAndOpen(tab: Page, active: Membership): Promise<void> {
      const before = fixture.membershipReads.length;
      await signInMember(context, origin, secret, fixture.select(active));
      await checkHome(tab, origin, active);
      expect(fixture.membershipReads.slice(before)).toContain(active.id);
      await openAsset(tab, active);
    }

    await signInAndOpen(page, manager);
    await run({ fixture, origin, signInAndOpen });
  });
}

async function fileAndReview(page: Page, fixture: ReviewScenario['fixture']): Promise<void> {
  await test.step('File against the selected existing policy and attach its asset report', async () => {
    const form = await selectPolicy(page);
    await expect(form).toContainText('ثبت این مبلغ به معنی تأیید خسارت یا پرداخت نیست.');
    // The no-JavaScript control accepts ISO only. Exercise the hydrated Persian field.
    const incident = form.getByLabel(/تاریخ و ساعت حادثه/);
    await expect(incident).toHaveAttribute('type', 'text');
    await incident.fill('۱۴۰۵/۰۳/۱۱ ۰۳:۳۰');
    await expect(form.locator('input[type="hidden"][name="incidentAt"]')).toHaveValue(
      /^2026-06-01T03:30(?::00)?$/,
    );
    await form.getByLabel(/شرح حادثه/).fill(filing.description);
    await form.getByLabel(/شمارهٔ پرونده/).fill(filing.claimNumber);
    await form.getByLabel(/مبلغ درخواستی/).fill(toPersianDigits(filing.claimedAmountMinor));
    await fixture.expectSubmission(form);
    await submitAction(form.getByRole('button', { name: fileTitle }), 'redirect');
    expect(fixture.unexpected).toEqual([]);
    await expect(page.getByRole('heading', { name: 'خسارت ۱ · ثبت شده' })).toBeVisible();
    await expect(page.getByText(/در سازمان فعلی مدرکی برای این پرونده دیده نمی‌شود/)).toBeVisible();
    await page.getByText(attachTitle + '…', { exact: true }).click();
    const attach = page.getByRole('form', { name: attachTitle });
    await attach.getByRole('combobox').selectOption({ index: 1 });
    await expect(attach.locator('option:checked')).toContainText(report.title);
    await fixture.expectSubmission(attach);
    await submitAction(attach.getByRole('button', { name: attachTitle }), 'redirect');
    expect(fixture.unexpected).toEqual([]);
    await checkEvidence(page);
    await submitAction(page.getByRole('button', { name: reviewTitle }), 'redirect');
    expect(fixture.unexpected).toEqual([]);
    await expect(page.getByRole('form', { name: decisionTitle })).toBeVisible();
  });
}

test('a returning reviewer can file and decide a fresh claim without settlement', async ({
  page,
}) => {
  await withMemberships(page, async ({ fixture, signInAndOpen }) => {
    await test.step('Switch away from the selected policy and return with the same grants', async () => {
      await selectPolicy(page);
      await signInAndOpen(page, restricted);
      await checkRestricted(page);
      await signInAndOpen(page, manager);
      expect(fixture.commands).toEqual([]);
      expect(fixture.unexpected).toEqual([]);
    });
    await fileAndReview(page, fixture);
    const decide = await prepareDecision(page);
    await submitAction(decide, 'redirect');
    expect(fixture.unexpected).toEqual([]);
    const status = page.getByRole('heading', { name: 'خسارت ۱ · تأیید ثبت شده' });
    await expect(status).toBeVisible();
    await page.reload();
    await expect(status).toBeVisible();
    // Closed review exposes an attachment count only. Its actionable timeline is private.
    await expect(page.getByText('پیوست‌های ثبت‌شده: ۱. کامل بودن مدارک مشخص نیست.')).toBeVisible();
    await expect(page.getByRole('list', { name: 'زمان ثبت و حذف مدارک' })).toHaveCount(0);
    expectNotDisclosed(page.url(), privateDossier);
    await expect(page.getByText('ثبت تسویه را از مسئول مجاز پیگیری کنید.')).toBeVisible();
    await expect(page.getByRole('form', { name: decisionTitle })).toHaveCount(0);
    // The authorized asset document list names the report. The closed claim must not.
    await expect(page.getByTestId('document-list')).toContainText(report.documentId);
    const closedClaim = page.getByRole('listitem').filter({ has: status });
    expectNotDisclosed(await closedClaim.innerHTML(), [report.documentId, report.title]);
    expectNotDisclosed(await page.content(), privateClaim);
    expect(fixture.commands).toEqual(transitions.map(({ path }) => 'POST ' + path));
    expect(fixture.unexpected).toEqual([]);
  });
});

test('existing-policy claim evidence and review follow the active provincial membership', async ({
  page,
  context,
}) => {
  await withMemberships(page, async ({ fixture, origin, signInAndOpen }) => {
    await fileAndReview(page, fixture);
    await page.reload();
    const staleDecision = await prepareDecision(page);
    const beforeDecision = transitions.slice(0, -1).map(({ path }) => 'POST ' + path);
    expect(fixture.commands).toEqual(beforeDecision);
    expect(fixture.unexpected).toEqual([]);

    await test.step('Reject the old decision, organization-bound link and direct dossier URL', async () => {
      // The session changes in a second tab while the manager's filled form stays open.
      const other = await context.newPage();
      await signInAndOpen(other, restricted);
      await checkRestricted(other);
      await submitAction(staleDecision, 'refused');
      await expect(
        page.getByText(/وضعیت پرونده، مدارک یا دسترسی شما قابل تأیید نیست/),
      ).toBeVisible();
      await expect(page.getByRole('form', { name: decisionTitle })).toHaveCount(0);
      expect(fixture.commands).toEqual(beforeDecision);

      const stale = await page.reload();
      expect(stale).not.toBeNull();
      await expect(page.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
      expect(fixture.denied).toEqual([]);
      expectNotDisclosed(await stale?.text(), privateDossier);
      await checkRestricted(page);

      const direct = await page.goto(origin + '/assets/' + asset.id);
      expect(direct).not.toBeNull();
      await expect(page.getByText('این دارایی پیدا نشد', { exact: true })).toBeVisible();
      expect(fixture.denied).toEqual(
        expect.arrayContaining([assetPath + '/dossier', assetPath + '/insurance-policies']),
      );
      expectNotDisclosed(await direct?.text(), privateDossier);
      await checkRestricted(page);
      expect(fixture.commands).toEqual(beforeDecision);
      expect(fixture.unexpected).toEqual([]);
      await other.close();
    });

    await test.step('Restore the original evidence and permitted controls with the same grants', async () => {
      await signInAndOpen(page, manager);
      await page.getByRole('link', { name: 'بررسی مدارک پرونده' }).click();
      const decide = await prepareDecision(page);
      await expect(decide).toBeEnabled();
      const form = await selectPolicy(page);
      await fixture.expectSubmission(form);
      expect(fixture.commands).toEqual(beforeDecision);
      expect(fixture.unexpected).toEqual([]);
    });
  });
});
