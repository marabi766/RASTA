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
  gateway.mockReset();
  return html;
}

it('keeps ordinary admin lookup usable without a fixture and refuses forged statement requests', async () => {
  delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  expect(await purchasesPage()).not.toContain(statementLabel);
  const forged = submission(admin);
  forged.set('fixture', 'true');
  await expect(findPurchasePoints(forged, 'statement')).resolves.toEqual({ kind: 'forbidden' });
  expect(gateway).not.toHaveBeenCalled();

  gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: null }));
  await expect(findPurchasePoints(submission(admin))).rejects.toThrow('lookup=missing');
  expect(gateway).toHaveBeenCalledTimes(1);
  expect(String(gateway.mock.calls[0]?.[0])).toBe(
    'http://gateway.test:3000/v1/rewards/me/purchase/lookup?includeReservedPoints=true',
  );
});

it('offers the fixture to an authorized admin and rechecks availability on submission', async () => {
  expect(await purchasesPage()).toContain(statementLabel);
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
  expect(gateway).not.toHaveBeenCalled();
});

it('retries the same private read with only the order in the body and the session tenant', async () => {
  const session = member();
  jest.mocked(currentSession).mockResolvedValue(session);
  const form = submission(session);
  const submissionProof = form.get(SUBMISSION_FIELD);
  expect(submissionProof).toEqual(expect.any(String));
  gateway
    .mockResolvedValueOnce(Response.json({ orderId }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(fixture));
  expect(await findPurchasePoints(form, 'statement')).toEqual({ kind: 'unavailable' });
  expect(await findPurchasePoints(form, 'statement')).toEqual({ kind: 'found', totals });
  expect(gateway).toHaveBeenCalledTimes(2);
  for (const [url, init] of gateway.mock.calls) {
    expect(String(url)).not.toContain(orderId);
    expect(String(url)).toBe('http://gateway.test:3000/v1/rewards/me/purchase/statement');
    expect(init?.method).toBe('POST');
    const body = String(init?.body);
    expect(body).not.toContain(session.csrfToken);
    expect(body).not.toContain(submissionProof);
    expect(JSON.parse(body)).toEqual({ orderId });
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  }
});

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

it('treats unknown and unowned orders alike and never echoes a denial', async () => {
  gateway
    .mockResolvedValueOnce(Response.json({ ...fixture, statement: null }))
    .mockResolvedValueOnce(Response.json({ code: 'FORBIDDEN', message: orderId }, { status: 403 }));
  expect(await findPurchasePoints(submission(), 'statement')).toEqual({ kind: 'missing' });
  expect(await findPurchasePoints(submission(), 'statement')).toEqual({ kind: 'forbidden' });
});

it('rejects invalid input and auditor access before dispatch', async () => {
  const form = submission();
  form.set('orderId', 'bad');
  expect(await findPurchasePoints(form, 'statement')).toEqual({ kind: 'invalid' });
  const auditor = member('ORG-A', ['AUDITOR', 'DRIVER']);
  jest.mocked(currentSession).mockResolvedValue(auditor);
  expect(await findPurchasePoints(submission(auditor), 'statement')).toEqual({ kind: 'forbidden' });
  expect(gateway).not.toHaveBeenCalled();
});

it('blocks CSRF, duplicate orders, rechecks and cross-tenant forms without URL disclosure', async () => {
  const csrf = submission();
  csrf.delete(CSRF_FIELD);
  const duplicate = submission();
  duplicate.append('orderId', orderId);
  const recheck = submission();
  recheck.delete('orderId');
  recheck.set('recheck', orderId);
  for (const form of [csrf, duplicate, recheck, submission(member('ORG-B'))]) {
    const attempt = findPurchasePoints(form, 'statement');
    await expect(attempt).rejects.toThrow('lookup=stale');
    await expect(attempt).rejects.not.toThrow(orderId);
  }
  expect(gateway).not.toHaveBeenCalled();
});
