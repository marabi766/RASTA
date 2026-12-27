/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type * as Transport from '@/server/credential-fetch';
import { credentialFetch } from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import { purchaseStatementsEnabled } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { mintSubmissionId } from '@/server/submission';
import { actingAccessToken } from '@/test/session-token';
import { findPurchasePoints } from './actions';
import RewardsPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only-statement-context',
  }),
}));
jest.mock('@/server/credential-fetch', () => ({
  ...jest.requireActual<typeof Transport>('@/server/credential-fetch'),
  credentialFetch: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  redirect: (url: string) => {
    throw new Error(url);
  },
}));

const gateway = jest.mocked(credentialFetch);
const orderId = 'ORD_' + '1'.repeat(26);
const totals = { originalPoints: '5', compensationPoints: '-5', netPoints: '0' };
const fixture = { source: 'FIXTURE', statement: totals };
const partial = { originalPoints: '11', compensationPoints: '-2', netPoints: '9' };
const breakdownTotals = { originalPoints: '16', compensationPoints: '-7', netPoints: '9' };
const breakdown = { ...breakdownTotals, lines: [totals, partial] };
const breakdownFixture = { source: 'FIXTURE', statement: breakdown };
const originalProfile = process.env.RASTA_PROVINCE_PROFILE;
const originalFixture = process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;

function member(organizationId = 'ORG-A', roles = ['DRIVER']): WebSession {
  return {
    subject: 'subject',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, { sub: 'subject', rasta_uid: 'USR-A' }),
    accessTokenExpiresAt: 1900000600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}

function submission(session = member()): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, session.csrfToken);
  form.set(SUBMISSION_FIELD, mintSubmissionId(session));
  form.set('orderId', orderId);
  return form;
}

beforeEach(() => {
  process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
    provinceId: 'test',
    modules: ['rewards', 'parts'],
  });
  gateway.mockReset();
  jest.mocked(currentSession).mockReset().mockResolvedValue(member());
});
afterEach(() => {
  if (originalFixture === undefined) delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  else process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = originalFixture;
  if (originalProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = originalProfile;
});

const admin = member('ORG-A', ['ORGANIZATION_ADMIN']);
const owner = { organizationId: admin.organizationId, userId: 'USR-A' };
const statementLabel = 'صورت‌حساب امتیاز آزمایشی';
const breakdownLabel = 'ریز پاداش‌های آزمایشی';

async function purchasesPage(): Promise<string> {
  jest.mocked(currentSession).mockResolvedValue(admin);
  gateway.mockImplementation(async (url) => {
    if (!String(url).includes('?triggerEvent=ORDER_COMPLETED')) {
      return Response.json({}, { status: 403 });
    }
    return Response.json({
      balance: null,
      rewards: [],
      purchaseSummary: {
        ...owner,
        triggerEvent: 'ORDER_COMPLETED',
        grossPoints: 0,
        orderCount: 0,
        byRule: [],
      },
    });
  });
  const searchParams = Promise.resolve({ ctx: pageContext(admin), history: 'purchases' });
  const html = renderToStaticMarkup(await RewardsPage({ searchParams }));
  expect(html).toContain('جست‌وجوی امتیاز خرید');
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/purchase/statement'))).toBe(
    false,
  );
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/purchase/breakdown'))).toBe(
    false,
  );
  gateway.mockReset();
  return html;
}

it('keeps ordinary admin lookup usable without a fixture and refuses forged statement requests', async () => {
  delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  const html = await purchasesPage();
  expect(html).not.toContain(statementLabel);
  expect(html).not.toContain(breakdownLabel);
  const forged = submission(admin);
  forged.set('fixture', 'true');
  await expect(findPurchasePoints(forged, 'statement')).resolves.toEqual({ kind: 'forbidden' });
  await expect(findPurchasePoints(forged, 'breakdown')).resolves.toEqual({ kind: 'forbidden' });
  expect(gateway).not.toHaveBeenCalled();

  gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: null }));
  await expect(findPurchasePoints(submission(admin))).rejects.toThrow('lookup=missing');
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(String(gateway.mock.calls[0]?.[0])).toBe(
    'http://gateway.test:3000/v1/rewards/me/purchase/lookup?includeReservedPoints=true',
  );
});

it('offers the fixture to an authorized admin and rechecks availability on submission', async () => {
  const html = await purchasesPage();
  expect(html).toContain(statementLabel);
  expect(html).toContain(breakdownLabel);
  gateway.mockResolvedValueOnce(Response.json(fixture));
  await expect(findPurchasePoints(submission(admin), 'statement')).resolves.toEqual({
    kind: 'found',
    totals,
  });
  for (const setting of ['false', '1', 'true ']) {
    process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = setting;
    await expect(findPurchasePoints(submission(admin), 'statement')).resolves.toEqual({
      kind: 'forbidden',
    });
    await expect(findPurchasePoints(submission(admin), 'breakdown')).resolves.toEqual({
      kind: 'forbidden',
    });
  }
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('cannot enable statements without parts even with the fixture', async () => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: ['rewards'] });
  await jest.isolateModulesAsync(async () => {
    const rewards = await import('@/server/rewards');
    expect(rewards.purchaseStatementsEnabled(admin)).toBe(false);
  });
});

it.each([
  member('ORG-A', ['SUPPLIER']),
  member('ORG-A', ['AUDITOR', 'ORGANIZATION_ADMIN']),
  { ...admin, accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { sub: 'subject' }) },
])('withholds fixture access from an ineligible caller %#', async (session) => {
  jest.mocked(currentSession).mockResolvedValue(session);
  expect(purchaseStatementsEnabled(session)).toBe(false);
  await expect(findPurchasePoints(submission(session), 'statement')).resolves.toEqual({
    kind: 'forbidden',
  });
  await expect(findPurchasePoints(submission(session), 'breakdown')).resolves.toEqual({
    kind: 'forbidden',
  });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  { intent: 'statement', payload: fixture, expected: { kind: 'found', totals } },
  {
    intent: 'breakdown',
    payload: breakdownFixture,
    expected: { kind: 'found', totals: breakdownTotals, lines: [totals, partial] },
  },
] as const)(
  'retries the private $intent with only the order in the body and the session tenant',
  async ({ intent, payload, expected }) => {
    const session = member();
    jest.mocked(currentSession).mockResolvedValue(session);
    const form = submission(session);
    form.set('organizationId', 'ORG-B');
    form.set('userId', 'USR-B');
    const submissionProof = form.get(SUBMISSION_FIELD);
    expect(submissionProof).toEqual(expect.any(String));
    gateway
      .mockResolvedValueOnce(Response.json({ orderId }, { status: 503 }))
      .mockResolvedValueOnce(Response.json(payload));
    expect(await findPurchasePoints(form, intent)).toEqual({ kind: 'unavailable' });
    expect(await findPurchasePoints(form, intent)).toEqual(expected);
    expect(gateway).toHaveBeenCalledTimes(2);
    for (const [url, init] of gateway.mock.calls) {
      expect(String(url)).not.toContain(orderId);
      expect(String(url)).toBe('http://gateway.test:3000/v1/rewards/me/purchase/' + intent);
      expect(init?.method).toBe('POST');
      expect(init?.cache).toBe('no-store');
      const body = String(init?.body);
      expect(body).not.toContain(session.csrfToken);
      expect(body).not.toContain(submissionProof);
      expect(JSON.parse(body)).toEqual({ orderId });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
  },
);

it('preserves exact integer strings beyond safe JS numbers', async () => {
  const statement = {
    originalPoints: '9007199254740997',
    compensationPoints: '-4',
    netPoints: '9007199254740993',
  };
  gateway.mockResolvedValueOnce(Response.json({ ...fixture, statement }));
  expect(await findPurchasePoints(submission(), 'statement')).toEqual({
    kind: 'found',
    totals: statement,
  });
  const lines = [
    { originalPoints: '9007199254740993', compensationPoints: '0', netPoints: '9007199254740993' },
    { originalPoints: '4', compensationPoints: '-4', netPoints: '0' },
  ];
  gateway.mockResolvedValueOnce(Response.json({ ...fixture, statement: { ...statement, lines } }));
  expect(await findPurchasePoints(submission(), 'breakdown')).toEqual({
    kind: 'found',
    totals: statement,
    lines,
  });
});

it.each([
  { source: 'LIVE', statement: totals },
  { ...fixture, orderId },
  ...[
    { originalPoints: 5 },
    { originalPoints: '05' },
    { originalPoints: '0', compensationPoints: '0' },
    { compensationPoints: '-0' },
    { compensationPoints: '5', netPoints: '10' },
    { netPoints: 'bad' },
    { netPoints: '1' },
    { netPoints: '-1', compensationPoints: '-6' },
    { originalPoints: '9007199254740993', compensationPoints: '0', netPoints: '9007199254740992' },
    { creditAmountMinor: '123' },
  ].map((fields) => ({ ...fixture, statement: { ...totals, ...fields } })),
])('rejects malformed or disclosing statement %#', async (reply) => {
  gateway.mockResolvedValueOnce(Response.json(reply));
  expect(await findPurchasePoints(submission(), 'statement')).toEqual({ kind: 'unavailable' });
});

it.each([
  fixture,
  { ...breakdownFixture, source: 'LIVE' },
  { ...breakdownFixture, orderId },
  ...[
    { lines: [] },
    { lines: [partial] }, // Same net, different original and compensated totals.
    { lines: [totals, { ...partial, compensationPoints: 'bad' }] },
    { lines: [totals, { ...partial, originalPoints: 11 }] },
    { lines: [totals, { ...partial, grantId: 'private' }] },
    { lines: [totals, { ...partial, creditAmountMinor: '123' }] },
    {
      lines: [
        { ...totals, netPoints: '1' },
        { ...partial, netPoints: '8' },
      ],
    },
    {
      lines: [
        { ...totals, compensationPoints: '-6', netPoints: '-1' },
        { ...partial, compensationPoints: '-1', netPoints: '10' },
      ],
    },
    { originalPoints: '17', netPoints: '10' },
    { compensationPoints: '-8', netPoints: '8' },
    {
      originalPoints: '9007199254740992',
      compensationPoints: '0',
      netPoints: '9007199254740992',
      lines: [
        {
          originalPoints: '9007199254740993',
          compensationPoints: '0',
          netPoints: '9007199254740993',
        },
      ],
    },
  ].map((fields) => ({ ...fixture, statement: { ...breakdown, ...fields } })),
])('withholds the entire breakdown on inconsistent or disclosing data %#', async (reply) => {
  gateway.mockResolvedValueOnce(Response.json(reply));
  expect(await findPurchasePoints(submission(), 'breakdown')).toEqual({ kind: 'unavailable' });
});

it.each(['statement', 'breakdown'] as const)(
  'treats unknown and unowned orders alike and never echoes a denial for %s',
  async (intent) => {
    gateway
      .mockResolvedValueOnce(Response.json({ ...fixture, statement: null }))
      .mockResolvedValueOnce(
        Response.json({ code: 'FORBIDDEN', message: orderId }, { status: 403 }),
      );
    expect(await findPurchasePoints(submission(), intent)).toEqual({ kind: 'missing' });
    expect(await findPurchasePoints(submission(), intent)).toEqual({ kind: 'forbidden' });
  },
);

it('rejects invalid input and auditor access before dispatch', async () => {
  const form = submission();
  form.set('orderId', 'bad');
  expect(await findPurchasePoints(form, 'statement')).toEqual({ kind: 'invalid' });
  expect(await findPurchasePoints(form, 'breakdown')).toEqual({ kind: 'invalid' });
  const auditor = member('ORG-A', ['AUDITOR', 'DRIVER']);
  jest.mocked(currentSession).mockResolvedValue(auditor);
  expect(await findPurchasePoints(submission(auditor), 'statement')).toEqual({ kind: 'forbidden' });
  expect(await findPurchasePoints(submission(auditor), 'breakdown')).toEqual({ kind: 'forbidden' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each(['statement', 'breakdown'] as const)(
  'blocks CSRF, duplicate orders, rechecks and cross-tenant forms for %s without URL disclosure',
  async (intent) => {
    const csrf = submission();
    csrf.delete(CSRF_FIELD);
    const duplicateCsrf = submission();
    duplicateCsrf.append(CSRF_FIELD, 'forged');
    const duplicateProof = submission();
    duplicateProof.append(SUBMISSION_FIELD, 'forged');
    const duplicate = submission();
    duplicate.append('orderId', orderId);
    const recheck = submission();
    recheck.delete('orderId');
    recheck.set('recheck', orderId);
    for (const form of [
      csrf,
      duplicateCsrf,
      duplicateProof,
      duplicate,
      recheck,
      submission(member('ORG-B')),
    ]) {
      const attempt = findPurchasePoints(form, intent);
      await expect(attempt).rejects.toThrow('lookup=stale');
      await expect(attempt).rejects.not.toThrow(orderId);
    }
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('cannot replay a successful breakdown after switching tenant, user, or login', async () => {
  const form = submission();
  gateway.mockResolvedValueOnce(Response.json(breakdownFixture));
  expect(await findPurchasePoints(form, 'breakdown')).toEqual({
    kind: 'found',
    totals: breakdownTotals,
    lines: [totals, partial],
  });
  const nextUser = {
    ...member(),
    subject: 'other',
    accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'other', rasta_uid: 'USR-B' }),
  };
  for (const session of [member('ORG-B'), nextUser, { ...member(), csrfToken: 'new-login' }]) {
    jest.mocked(currentSession).mockResolvedValue(session);
    form.set(CSRF_FIELD, session.csrfToken);
    const attempt = findPurchasePoints(form, 'breakdown');
    await expect(attempt).rejects.toThrow('lookup=stale');
    await expect(attempt).rejects.not.toThrow(orderId);
  }
  jest.mocked(currentSession).mockResolvedValue(null);
  await expect(findPurchasePoints(form, 'breakdown')).rejects.toThrow('/login?returnTo=/rewards');
  expect(gateway).toHaveBeenCalledTimes(1);
});
