/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type * as Transport from '@/server/credential-fetch';
import { credentialFetch } from '@/server/credential-fetch';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import {
  fetchMyRewards,
  purchaseReversalLookupEnabled,
  purchaseStatementsEnabled,
  startPendingRefunds,
  startPostedRefunds,
  startUnpostedRefunds,
} from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { mintSubmissionId } from '@/server/submission';
import { actingAccessToken } from '@/test/session-token';
import {
  findPurchasePoints,
  submitPendingRefund,
  submitPostedRefund,
  submitPurchaseDetails,
  submitPurchaseEvaluations,
  submitPurchaseStatementRefresh,
  submitPurchaseReceipt,
  submitPurchaseReceipts,
  submitPurchaseReversalDetails,
  submitPurchaseReversalLookup,
  submitPurchaseReversalLookups,
  type PurchaseReversalStatementActionResult,
  submitUnpostedRefund,
} from './actions';
import RewardsPage from './page';

jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn(),
}));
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
const compensatedOutcome = {
  ...totals,
  eligible: true,
  status: 'COMPENSATED',
  grantCount: 1,
  receiptRef: 'c'.repeat(64),
};
const outcomeFixture = { source: 'FIXTURE', outcome: compensatedOutcome };
const partial = { originalPoints: '11', compensationPoints: '-2', netPoints: '9' };
const breakdownTotals = { originalPoints: '16', compensationPoints: '-7', netPoints: '9' };
const firstLine = { ...totals, lineRef: 'a'.repeat(64) };
const secondLine = { ...partial, lineRef: 'b'.repeat(64) };
const breakdown = { ...breakdownTotals, lines: [firstLine, secondLine] };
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

function formFor(handle: string, session = member()): FormData {
  const form = submission(session);
  form.delete('orderId');
  form.set('receiptHandle', handle);
  return form;
}

function respond(value: Record<string, unknown>): void {
  gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', ...value }));
}

function evaluationForm(handles: string[], session = member()): FormData {
  const form = submission(session);
  form.delete('orderId');
  for (const handle of handles) form.append('evaluationHandle', handle);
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
  jest.mocked(missingSessionReason).mockReset();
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
const outcomeLabel = 'نتیجهٔ آزمایشی خرید';
const breakdownLabel = 'ریز پاداش‌های آزمایشی';
const reversalReceiptLabel = 'بررسی رسید کسر امتیاز با شناسهٔ برگشت';
const reversalId = 'SRV_' + '2'.repeat(26);

function reversalForm(session = member(), reference = reversalId): FormData {
  const form = submission(session);
  form.delete('orderId');
  form.set('reversalId', reference);
  return form;
}

function reversalBatch(selection: string | string[], session = member()): FormData {
  const form = submission(session);
  form.delete('orderId');
  if (typeof selection === 'string') form.set('reversalIds', selection);
  else for (const reference of selection) form.append('reversalRef', reference);
  return form;
}

function reversalDetails(references: string[], session = member()): FormData {
  const form = reversalBatch([], session);
  for (const reference of references) form.append('reversalDetailRef', reference);
  return form;
}

function refundForm(reference: string, session = member()): FormData {
  const form = submission(session);
  form.delete('orderId');
  form.set('refundRef', reference);
  return form;
}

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
  expect(html).toContain('name="reversalId"');
  expect(html).toContain('نمایش درخواست‌های در دست بررسی');
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/reversals/pending'))).toBe(
    false,
  );
  expect(html).toContain('نمایش برگشت‌های خریدهای امتیازدار');
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/reversals/posted'))).toBe(false);
  expect(html).toContain('نمایش سابقهٔ برگشت‌ها');
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/reversals/unposted'))).toBe(
    false,
  );
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/reversals/lookup'))).toBe(false);
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/purchase/statement'))).toBe(
    false,
  );
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/purchase/breakdown'))).toBe(
    false,
  );
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/purchase/outcome'))).toBe(false);
  expect(gateway.mock.calls.some(([url]) => String(url).includes('/compensation-receipt'))).toBe(
    false,
  );
  gateway.mockReset();
  return html;
}

it('keeps ordinary admin lookup usable without a fixture and refuses forged statement requests', async () => {
  delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  const html = await purchasesPage();
  expect(html).not.toContain(statementLabel);
  expect(html).not.toContain(outcomeLabel);
  expect(html).not.toContain(breakdownLabel);
  expect(html).not.toContain(reversalReceiptLabel);
  const forged = submission(admin);
  forged.set('fixture', 'true');
  await expect(findPurchasePoints(forged, 'statement')).resolves.toEqual({ kind: 'forbidden' });
  await expect(findPurchasePoints(forged, 'breakdown')).resolves.toEqual({ kind: 'forbidden' });
  await expect(findPurchasePoints(forged, 'outcome')).resolves.toEqual({ kind: 'forbidden' });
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
  expect(html).toContain(outcomeLabel);
  expect(html).toContain(breakdownLabel);
  expect(html).toContain(reversalReceiptLabel);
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
    await expect(findPurchasePoints(submission(admin), 'outcome')).resolves.toEqual({
      kind: 'forbidden',
    });
  }
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each(['rewards', 'parts'])(
  'disables statements and reversal lookup with only %s even with the fixture',
  async (enabled) => {
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'test', modules: [enabled] });
    await jest.isolateModulesAsync(async () => {
      const rewards = await import('@/server/rewards');
      expect(rewards.purchaseStatementsEnabled(admin)).toBe(false);
      await expect(rewards.lookupPurchaseOutcome(admin, orderId)).resolves.toEqual({
        kind: 'forbidden',
      });
      await expect(rewards.readPurchaseReceipt(admin, 'forged')).resolves.toEqual({
        kind: 'forbidden',
      });
      expect(rewards.purchaseReversalLookupEnabled(admin)).toBe(false);
      expect(rewards.startPendingRefunds(admin)).toBeUndefined();
      await expect(rewards.readPendingRefund(admin, 'forged')).resolves.toEqual({
        kind: 'forbidden',
      });
      expect(rewards.startPostedRefunds(admin)).toBeUndefined();
      await expect(rewards.readPostedRefund(admin, 'forged')).resolves.toEqual({
        kind: 'forbidden',
      });
      expect(rewards.startUnpostedRefunds(admin)).toBeUndefined();
      await expect(rewards.readUnpostedRefund(admin, 'forged')).resolves.toEqual({
        kind: 'forbidden',
      });
      await expect(rewards.lookupPurchaseReversal(admin, reversalId)).resolves.toEqual({
        kind: 'forbidden',
      });
      await expect(rewards.lookupPurchaseEvaluations(admin, ['forged'])).resolves.toEqual({
        kind: 'forbidden',
      });
    });
  },
);

it.each([
  member('ORG-A', ['SUPPLIER']),
  member('ORG-A', ['SUPPLIER', 'SYSTEM_ADMIN']),
  member('ORG-A', ['AUDITOR', 'ORGANIZATION_ADMIN']),
  { ...admin, accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { sub: 'subject' }) },
])('withholds personal statements and reversals from an ineligible caller %#', async (session) => {
  jest.mocked(currentSession).mockResolvedValue(session);
  expect(purchaseStatementsEnabled(session)).toBe(false);
  expect(purchaseReversalLookupEnabled(session)).toBe(false);
  expect(startPendingRefunds(session)).toBeUndefined();
  await expect(submitPendingRefund(refundForm('forged', session))).resolves.toEqual({
    kind: 'forbidden',
  });
  expect(startPostedRefunds(session)).toBeUndefined();
  await expect(submitPostedRefund(refundForm('forged', session))).resolves.toEqual({
    kind: 'forbidden',
  });
  expect(startUnpostedRefunds(session)).toBeUndefined();
  await expect(submitUnpostedRefund(refundForm('forged', session))).resolves.toEqual({
    kind: 'forbidden',
  });
  await expect(submitPurchaseReversalLookup(reversalForm(session))).resolves.toEqual({
    kind: 'forbidden',
  });
  await expect(submitPurchaseReversalLookups(reversalBatch(reversalId, session))).resolves.toEqual({
    kind: 'forbidden',
  });
  await expect(
    submitPurchaseReversalDetails(reversalDetails(['forged'], session)),
  ).resolves.toEqual({
    kind: 'forbidden',
  });
  await expect(submitPurchaseEvaluations(evaluationForm(['forged'], session))).resolves.toEqual({
    kind: 'forbidden',
  });
  await expect(findPurchasePoints(submission(session), 'statement')).resolves.toEqual({
    kind: 'forbidden',
  });
  await expect(findPurchasePoints(submission(session), 'breakdown')).resolves.toEqual({
    kind: 'forbidden',
  });
  await expect(findPurchasePoints(submission(session), 'outcome')).resolves.toEqual({
    kind: 'forbidden',
  });
  expect(gateway).not.toHaveBeenCalled();
});

const privatePurchaseLookups = [
  { intent: 'statement', payload: fixture, expected: { kind: 'found', totals }, body: { orderId } },
  {
    intent: 'outcome',
    payload: outcomeFixture,
    expected: { kind: 'found', status: 'COMPENSATED', grantCount: 1, totals },
    body: { orderId },
  },
  {
    intent: 'breakdown',
    payload: breakdownFixture,
    expected: { kind: 'found', totals: breakdownTotals, lines: breakdown.lines },
    body: { orderId, includeLineRefs: true },
  },
] as const;

it.each(privatePurchaseLookups)(
  'keeps the private $intent local during a session outage and checks the session again on retry',
  async ({ intent, payload, expected }) => {
    const form = submission();
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce('SESSION_UNAVAILABLE');
    await expect(findPurchasePoints(form, intent)).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'SESSION_UNAVAILABLE',
    });
    expect(gateway).not.toHaveBeenCalled();

    gateway.mockResolvedValueOnce(Response.json(payload));
    await expect(findPurchasePoints(form, intent)).resolves.toEqual(expected);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(currentSession).toHaveBeenCalledTimes(2);
  },
);

it.each(privatePurchaseLookups)(
  'retries the private $intent with the session tenant and server-selected fields',
  async ({ intent, payload, expected, body: expectedBody }) => {
    const session = member();
    jest.mocked(currentSession).mockResolvedValue(session);
    const form = submission(session);
    form.set('organizationId', 'ORG-B');
    form.set('userId', 'USR-B');
    form.set('includeLineRefs', intent === 'statement' ? 'true' : 'false');
    form.set('lineRef', 'c'.repeat(64));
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
      expect(JSON.parse(body)).toEqual(expectedBody);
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
    {
      lineRef: firstLine.lineRef,
      originalPoints: '9007199254740993',
      compensationPoints: '0',
      netPoints: '9007199254740993',
    },
    { lineRef: secondLine.lineRef, originalPoints: '4', compensationPoints: '-4', netPoints: '0' },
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
    { lineRef: firstLine.lineRef },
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
    { lines: [secondLine] }, // Same net, different original and compensated totals.
    { lines: [totals, partial] },
    { lines: [firstLine, partial] },
    ...[
      null,
      1,
      '',
      'A'.repeat(64),
      'g'.repeat(64),
      'b'.repeat(63),
      'b'.repeat(65),
      firstLine.lineRef,
    ].map((lineRef) => ({ lines: [firstLine, { ...secondLine, lineRef }] })),
    { lines: [firstLine, { ...secondLine, compensationPoints: 'bad' }] },
    { lines: [firstLine, { ...secondLine, originalPoints: 11 }] },
    { lines: [firstLine, { ...secondLine, grantId: 'private' }] },
    { lines: [firstLine, { ...secondLine, creditAmountMinor: '123' }] },
    {
      lines: [
        { ...firstLine, netPoints: '1' },
        { ...secondLine, netPoints: '8' },
      ],
    },
    {
      lines: [
        { ...firstLine, compensationPoints: '-6', netPoints: '-1' },
        { ...secondLine, compensationPoints: '-1', netPoints: '10' },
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
          lineRef: firstLine.lineRef,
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

it.each(['statement', 'breakdown', 'outcome'] as const)(
  'treats unknown and unowned orders alike and never echoes a denial for %s',
  async (intent) => {
    gateway
      .mockResolvedValueOnce(
        Response.json(
          intent === 'outcome'
            ? { source: 'FIXTURE', outcome: null }
            : { ...fixture, statement: null },
        ),
      )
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
  expect(await findPurchasePoints(form, 'outcome')).toEqual({ kind: 'invalid' });
  const auditor = member('ORG-A', ['AUDITOR', 'DRIVER']);
  jest.mocked(currentSession).mockResolvedValue(auditor);
  expect(await findPurchasePoints(submission(auditor), 'statement')).toEqual({ kind: 'forbidden' });
  expect(await findPurchasePoints(submission(auditor), 'breakdown')).toEqual({ kind: 'forbidden' });
  expect(await findPurchasePoints(submission(auditor), 'outcome')).toEqual({ kind: 'forbidden' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each(['statement', 'breakdown', 'outcome'] as const)(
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
    lines: breakdown.lines,
  });
  jest.mocked(currentSession).mockResolvedValueOnce(null);
  jest.mocked(missingSessionReason).mockResolvedValueOnce('SESSION_UNAVAILABLE');
  await expect(findPurchasePoints(form, 'breakdown')).resolves.toEqual({
    kind: 'REFUSED',
    reason: 'SESSION_UNAVAILABLE',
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
  jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
  await expect(findPurchasePoints(form, 'breakdown')).rejects.toThrow(
    new Error('/login?returnTo=/rewards'),
  );
  expect(gateway).toHaveBeenCalledTimes(1);
});

describe('personal purchase outcome', () => {
  const posted = {
    originalPoints: '9007199254740993',
    compensationPoints: '0',
    netPoints: '9007199254740993',
  };
  const award = { ...posted, eligible: true, status: 'POSTED', grantCount: 2 };

  it('uses the owner outcome on each read and rejects replay across organizations', async () => {
    const form = submission();
    gateway
      .mockResolvedValueOnce(Response.json({ source: 'FIXTURE', outcome: award }))
      .mockResolvedValueOnce(
        Response.json({
          source: 'FIXTURE',
          outcome: {
            ...award,
            status: 'COMPENSATED',
            compensationPoints: '-1',
            netPoints: '9007199254740992',
          },
        }),
      );
    expect(await findPurchasePoints(form, 'outcome')).toEqual({
      kind: 'found',
      status: 'POSTED',
      grantCount: 2,
      totals: posted,
    });
    expect(await findPurchasePoints(form, 'outcome')).toEqual({
      kind: 'found',
      status: 'COMPENSATED',
      grantCount: 2,
      totals: { ...posted, compensationPoints: '-1', netPoints: '9007199254740992' },
    });
    jest.mocked(currentSession).mockResolvedValue(member('ORG-B'));
    await expect(findPurchasePoints(form, 'outcome')).rejects.toThrow('lookup=stale');
    expect(gateway).toHaveBeenCalledTimes(2);
  });

  it.each([
    { status: 'NO_ELIGIBLE_RULE', eligible: false },
    { status: 'REVERSED_BEFORE_AWARD', eligible: true },
  ])('distinguishes confirmed $status from missing evidence', async ({ status, eligible }) => {
    gateway.mockResolvedValueOnce(
      Response.json({
        source: 'FIXTURE',
        outcome: { status, eligible, addedPoints: '0' },
      }),
    );
    expect(await findPurchasePoints(submission(), 'outcome')).toEqual({ kind: 'unposted', status });
  });

  it.each([
    { ...outcomeFixture, source: 'LIVE' },
    { ...outcomeFixture, orderId },
    ...[
      { ...award, userId: 'USR-B' },
      { ...award, eligible: false },
      { ...award, grantCount: 0 },
      { ...award, netPoints: '9007199254740992' },
      { ...award, ...totals },
      { ...award, status: 'COMPENSATED' },
      { ...compensatedOutcome, receiptRef: 'invalid' },
      { status: 'NO_ELIGIBLE_RULE', eligible: true, addedPoints: '0' },
      { status: 'REVERSED_BEFORE_AWARD', eligible: true, addedPoints: '1' },
    ].map((outcome) => ({ source: 'FIXTURE', outcome })),
  ])('withholds inconsistent or disclosing evidence %#', async (payload) => {
    gateway.mockResolvedValueOnce(Response.json(payload));
    expect(await findPurchasePoints(submission(), 'outcome')).toEqual({ kind: 'unavailable' });
  });
});

describe('personal purchase compensation receipts', () => {
  const receiptRef = 'c'.repeat(64);
  const foreignRef = 'd'.repeat(64);
  const large = {
    lineRef: secondLine.lineRef,
    originalPoints: '9007199254740993',
    compensationPoints: '-9007199254740993',
    netPoints: '0',
  };
  const settled = {
    originalPoints: '9007199254740998',
    compensationPoints: '-9007199254740998',
    netPoints: '0',
  };
  const evidence = { ...settled, receiptRef, status: 'COMPENSATED' };
  const receipt = { ...evidence, lines: [large, firstLine] };
  const outcome = { ...evidence, eligible: true, grantCount: 2 };
  const history = { items: [{ orderId, outcome }] };
  const statement = { ...settled, lines: [firstLine, large] };
  const pageSize = 100;
  const windowSize = 10 * pageSize;
  const otherOrders = Array.from({ length: windowSize + 1 }, (_, index) => ({
    orderId: 'ORD_' + String(index).padStart(26, '0'),
    outcome: { status: 'NO_ELIGIBLE_RULE', eligible: false, addedPoints: '0' },
  }));

  async function openReceipt(): Promise<string> {
    gateway.mockResolvedValueOnce(Response.json({ source: 'FIXTURE', statement }));
    const result = await findPurchasePoints(submission(), 'breakdown');
    if (result.kind !== 'found' || !result.receiptHandle)
      throw new Error('Expected receipt handle');
    expect(result.lines).toEqual(statement.lines);
    for (const value of [
      orderId,
      firstLine.lineRef,
      large.lineRef,
      member().organizationId,
      'USR-A',
    ])
      expect(result.receiptHandle).not.toContain(value);
    return result.receiptHandle;
  }

  describe('receipts for the current purchase review', () => {
    const pending = 'ORD_' + '2'.repeat(26);
    const last = 'ORD_' + '3'.repeat(26);
    const orderIds = [orderId, pending, last];
    const confirmed = { ...totals, status: 'COMPENSATED', receiptRef, lines: [firstLine] };
    const missing = { orderId: pending, receipt: null };
    const items = [{ orderId, receipt: confirmed }, missing, { orderId: last, receipt: null }];
    const visible = orderIds.map(() => [5]);
    const check = (
      reference: string,
      grants = visible,
    ): ReturnType<typeof submitPurchaseReceipts> =>
      submitPurchaseReceipts(formFor(reference), grants);

    async function reviewHandle(ids = orderIds, range = {}): Promise<string> {
      const rewards = ids.map((sourceReference, index) => ({
        ...owner,
        triggerEvent: 'ORDER_COMPLETED',
        grantedAt: '2026-04-04T10:00:00.000Z',
        id: 'RWD_' + String(ids.length - index).repeat(26),
        points: 5,
        sourceReference,
        ruleId: 'private-rule-' + index,
      }));
      const page = {
        balance: { ...owner, totalPoints: 7, lifetimeCreditMinor: '990001' },
        rewards,
        purchaseSummary: {
          ...owner,
          triggerEvent: 'ORDER_COMPLETED',
          grossPoints: ids.length * 5,
          orderCount: new Set(ids).size,
          byRule: rewards.map(({ id, points }) => ({
            ruleGrantId: id,
            grossPoints: points,
            grantCount: 1,
          })),
        },
      };
      gateway.mockResolvedValueOnce(Response.json(page));
      const history = await fetchMyRewards(
        member(),
        undefined,
        undefined,
        'purchases',
        undefined,
        range,
      );
      if (history.kind !== 'OK' || !history.data.review) throw new Error('Missing review');
      expect(history.data.review.receiptsHandle).toBeUndefined();
      gateway.mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(
        Response.json({
          ...owner,
          items: rewards
            .filter(({ sourceReference }, index) => ids.indexOf(sourceReference) === index)
            .map(({ id }) => ({ grantId: id })),
        }),
      );
      const reviewed = await fetchMyRewards(
        member(),
        undefined,
        undefined,
        'purchases',
        undefined,
        range,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        history.data.review.token,
      );
      if (reviewed.kind !== 'OK' || !reviewed.data.review?.receiptsHandle)
        throw new Error('Missing receipt selection');
      gateway.mockClear();
      return reviewed.data.review.receiptsHandle;
    }

    it('matches confirmed and late offsets to their orders without exposing IDs or posting points', async () => {
      const handle = await reviewHandle();
      const other = { ...firstLine, lineRef: secondLine.lineRef };
      respond({ items });
      respond({ items: [{ orderId, statement: { ...totals, lines: [firstLine] } }] });
      respond({ items: [{ orderId, outcome: compensatedOutcome }] });
      const result = await check(handle);
      if (result.kind !== 'batch') throw new Error(result.kind);
      expect(result.receipts).toEqual([receiptRef, null, null]);
      for (const value of [...orderIds, firstLine.lineRef, receiptRef, 'ORG-A', 'USR-A']) {
        expect(handle).not.toContain(value);
        expect(result.recheckRef).not.toContain(value);
      }
      const later = { ...confirmed, receiptRef: foreignRef, lines: [other] };
      respond({ items: [items[0], missing, { orderId: last, receipt: later }] });
      respond({
        items: [
          { orderId, statement: { ...totals, lines: [firstLine] } },
          { orderId: last, statement: { ...totals, lines: [other] } },
        ],
      });
      respond({
        items: [
          { orderId, outcome: compensatedOutcome },
          { orderId: last, outcome: { ...compensatedOutcome, receiptRef: foreignRef } },
        ],
      });
      await expect(check(result.recheckRef)).resolves.toEqual({
        kind: 'batch',
        receipts: [receiptRef, null, foreignRef],
        recheckRef: expect.any(String),
      });
      expect(
        gateway.mock.calls.map(([url, init]) => {
          expect(init).toMatchObject({ method: 'POST', cache: 'no-store' });
          const headers = new Headers(init?.headers);
          expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
          expect(headers.get('x-organization-id')).toBe(owner.organizationId);
          expect(headers.has('idempotency-key')).toBe(false);
          return [
            String(url).replace('http://gateway.test:3000/v1/rewards/me/purchase/', ''),
            JSON.parse(String(init?.body)),
          ];
        }),
      ).toEqual(
        [[orderId], [orderId, last]].flatMap((ids) => [
          ['compensation-receipts', { orderIds }],
          ['breakdowns', { orderIds: ids, includeLineRefs: true }],
          ['outcomes/batch', { orderIds: ids }],
        ]),
      );
    });

    it('rejects duplicate, foreign, reordered, short or inconsistent evidence as a whole', async () => {
      const handle = await reviewHandle();
      const other = { ...firstLine, lineRef: secondLine.lineRef };
      const invalidBatches = [
        [items[0], missing, missing],
        [items[0], missing, { orderId: 'ORD_' + '9'.repeat(26), receipt: null }],
        [...items].reverse(),
        items.slice(0, 2),
        [items[0], { orderId: pending, receipt: confirmed }, items[2]],
        [items[0], { orderId: pending, receipt: { ...confirmed, lines: [other] } }, items[2]],
        [
          items[0],
          { orderId: pending, receipt: { ...confirmed, receiptRef: foreignRef } },
          items[2],
        ],
        [{ orderId, receipt }, missing, items[2]],
        [{ orderId, receipt: { ...confirmed, netPoints: '1' } }, missing, items[2]],
      ];
      for (const invalid of invalidBatches) {
        respond({ items: invalid });
        await expect(check(handle)).resolves.toEqual({ kind: 'unavailable' });
      }
      expect(gateway).toHaveBeenCalledTimes(invalidBatches.length);
      respond({ items });
      respond({
        items: [
          {
            orderId,
            statement: { ...totals, lines: [{ ...firstLine, lineRef: secondLine.lineRef }] },
          },
        ],
      });
      await expect(check(handle)).resolves.toEqual({ kind: 'unavailable' });
      respond({ items });
      respond({ items: [{ orderId, statement: { ...totals, lines: [firstLine] } }] });
      respond({ items: [{ orderId, outcome: { ...compensatedOutcome, receiptRef: foreignRef } }] });
      await expect(check(handle)).resolves.toEqual({ kind: 'unavailable' });
    });

    it('matches a date-filtered grant to the complete offset without rounding hidden points', async () => {
      const handle = await reviewHandle([orderId], { grantedFrom: '2026-04-04' });
      respond({ items: [{ orderId, receipt }] });
      respond({ items: [{ orderId, statement }] });
      respond({ items: [{ orderId, outcome }] });
      await expect(check(handle, [[5]])).resolves.toMatchObject({
        kind: 'batch',
        receipts: [receiptRef],
      });
    });

    it('requires a separate offset for each visible grant even when filters hide other awards', async () => {
      const handle = await reviewHandle([orderId, orderId], { grantedFrom: '2026-04-04' });
      const grants = [[5, 5]];
      const totals = { originalPoints: '15', compensationPoints: '-15', netPoints: '0' };
      const different = [
        firstLine,
        {
          ...firstLine,
          lineRef: secondLine.lineRef,
          originalPoints: '4',
          compensationPoints: '-4',
        },
        { ...firstLine, lineRef: 'e'.repeat(64), originalPoints: '6', compensationPoints: '-6' },
      ];
      respond({ items: [{ orderId, receipt: { ...confirmed, ...totals, lines: different } }] });
      await expect(check(handle, grants)).resolves.toEqual({ kind: 'unavailable' });
      expect(gateway).toHaveBeenCalledTimes(1);
      const lines = different.map(({ lineRef }) => ({ ...firstLine, lineRef }));
      respond({ items: [{ orderId, receipt: { ...confirmed, ...totals, lines } }] });
      respond({ items: [{ orderId, statement: { ...totals, lines } }] });
      respond({
        items: [{ orderId, outcome: { ...compensatedOutcome, ...totals, grantCount: 3 } }],
      });
      await expect(check(handle, grants)).resolves.toMatchObject({
        kind: 'batch',
        receipts: [receiptRef],
      });
    });

    it('can recheck every confirmation in a full five-order review', async () => {
      const ids = [...orderIds, 'ORD_' + '4'.repeat(26), 'ORD_' + '5'.repeat(26)];
      const handle = await reviewHandle(ids);
      const grants = ids.map(() => [5]);
      const all = ids.map((orderId, index) => ({
        orderId,
        receipt: {
          ...confirmed,
          receiptRef: String(index).repeat(64),
          lines: [{ ...firstLine, lineRef: String(index + 5).repeat(64) }],
        },
      }));
      respond({ items: all });
      respond({
        items: all.map(({ orderId, receipt }) => ({
          orderId,
          statement: { ...totals, lines: receipt.lines },
        })),
      });
      respond({
        items: all.map(({ orderId, receipt }) => ({
          orderId,
          outcome: { ...compensatedOutcome, receiptRef: receipt.receiptRef },
        })),
      });
      const result = await check(handle, grants);
      if (result.kind !== 'batch') throw new Error(result.kind);
      expect(result.receipts).toEqual(all.map(({ receipt }) => receipt.receiptRef));
      respond({ items: ids.map((orderId) => ({ orderId, receipt: null })) });
      await expect(check(result.recheckRef, grants)).resolves.toMatchObject({
        kind: 'batch',
        receipts: ids.map(() => null),
      });
    });

    it('retries an outage and retains a prior confirmation across a missing snapshot', async () => {
      const handle = await reviewHandle();
      respond({ items });
      respond({ items: [{ orderId, statement: { ...totals, lines: [firstLine] } }] });
      respond({ items: [{ orderId, outcome: compensatedOutcome }] });
      const first = await check(handle);
      if (first.kind !== 'batch') throw new Error(first.kind);
      gateway.mockResolvedValueOnce(Response.json({}, { status: 503 }));
      await expect(check(first.recheckRef)).resolves.toEqual({ kind: 'unavailable' });
      respond({ items: orderIds.map((orderId) => ({ orderId, receipt: null })) });
      const retry = await check(first.recheckRef);
      if (retry.kind !== 'batch') throw new Error(retry.kind);
      expect(retry.receipts).toEqual([null, null, null]);
      respond({
        items: [{ orderId, receipt: { ...confirmed, receiptRef: foreignRef } }, missing, items[2]],
      });
      await expect(check(retry.recheckRef)).resolves.toEqual({ kind: 'unavailable' });
      expect(gateway).toHaveBeenCalledTimes(6);
    });

    it('rechecks roles, tenant, login, CSRF, submission and selection before every read', async () => {
      const handle = await reviewHandle();
      for (const other of [member('ORG-B'), { ...member(), issuedAt: member().issuedAt + 1 }]) {
        jest.mocked(currentSession).mockResolvedValueOnce(other);
        await expect(submitPurchaseReceipts(formFor(handle, other), visible)).resolves.toEqual({
          kind: 'invalid',
        });
      }
      const auditor = member('ORG-A', ['AUDITOR']);
      jest.mocked(currentSession).mockResolvedValueOnce(auditor);
      await expect(submitPurchaseReceipts(formFor(handle, auditor), visible)).resolves.toEqual({
        kind: 'forbidden',
      });
      for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
        const form = formFor(handle);
        form.delete(field);
        await expect(submitPurchaseReceipts(form, visible)).resolves.toEqual({ kind: 'forbidden' });
      }
      for (const field of ['receiptHandle', 'orderId', 'reversalId']) {
        const form = formFor(handle);
        form.append(field, orderId);
        await expect(submitPurchaseReceipts(form, visible)).resolves.toEqual({ kind: 'invalid' });
      }
      for (const grants of [[], [[0], [5], [5]], [[6], [5], [5]], [[5], [5], [5, 5]]]) {
        await expect(check(handle, grants)).resolves.toEqual({ kind: 'invalid' });
      }
      await expect(check(handle + 'x')).resolves.toEqual({ kind: 'invalid' });
      expect(gateway).not.toHaveBeenCalled();
      gateway.mockResolvedValueOnce(Response.json({}, { status: 403 }));
      await expect(check(handle)).resolves.toEqual({ kind: 'unavailable' });
      gateway.mockResolvedValueOnce(
        Response.json({ code: 'FORBIDDEN', message: orderId }, { status: 403 }),
      );
      await expect(check(handle)).resolves.toEqual({ kind: 'forbidden' });
    });
  });

  it('recovers a late offset from a reversal alone, then privately rechecks that settlement without posting', async () => {
    const form = reversalForm();
    respond({ receipt: null });
    await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'missing' });
    const items = otherOrders.slice(0, pageSize);
    const cursor = items.at(-1)!.orderId;
    respond({ receipt });
    respond({ items, nextCursor: cursor });
    respond(history);
    respond({ statement });
    respond({ outcome });
    const result = await submitPurchaseReceipt(form);
    expect(result).toEqual({ kind: 'confirmed', receiptRef, recheckRef: expect.any(String) });
    if (result.kind !== 'confirmed') throw new Error('Missing receipt');
    for (const value of [
      orderId,
      reversalId,
      firstLine.lineRef,
      large.lineRef,
      receiptRef,
      'ORG-A',
      'USR-A',
    ])
      expect(result.recheckRef).not.toContain(value);

    const recheck = formFor(result.recheckRef);
    respond({ receipt: { ...receipt, receiptRef: foreignRef } });
    await expect(submitPurchaseReceipt(recheck)).resolves.toEqual({ kind: 'unavailable' });
    respond({ receipt });
    gateway.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(submitPurchaseReceipt(recheck)).resolves.toEqual({ kind: 'unavailable' });
    respond({ receipt });
    respond({ statement });
    respond({ outcome });
    await expect(submitPurchaseReceipt(recheck)).resolves.toMatchObject({
      kind: 'confirmed',
      receiptRef,
    });

    const read = ['compensation-receipt', { reversalId }];
    const lines = ['breakdown', { orderId, includeLineRefs: true }];
    const order = ['outcome', { orderId }];
    expect(
      gateway.mock.calls.map(([url, init]) => {
        expect(init).toMatchObject({ method: 'POST', cache: 'no-store' });
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
        expect(headers.get('x-organization-id')).toBe(member().organizationId);
        expect(headers.has('idempotency-key')).toBe(false);
        return [
          String(url).replace('http://gateway.test:3000/v1/rewards/me/purchase/', ''),
          JSON.parse(String(init?.body)),
        ];
      }),
    ).toEqual([
      read,
      read,
      ['outcomes', { limit: 100 }],
      ['outcomes', { limit: 100, cursor }],
      lines,
      order,
      read,
      read,
      lines,
      read,
      lines,
      order,
    ]);
  });

  async function continueSearch(earlyMatch: boolean): Promise<string> {
    respond({ receipt });
    const orders = earlyMatch ? [...history.items, ...otherOrders.slice(1)] : otherOrders;
    for (let start = 0; start < windowSize; start += pageSize) {
      const items = orders.slice(start, start + pageSize);
      respond({ items, nextCursor: items.at(-1)!.orderId });
    }
    const result = await submitPurchaseReceipt(reversalForm());
    expect(result).toEqual({ kind: 'more', recheckRef: expect.any(String) });
    if (result.kind !== 'more') throw new Error('Expected private continuation');
    expect(gateway).toHaveBeenCalledTimes(1 + windowSize / pageSize);
    for (const value of [receiptRef, orderId, reversalId, otherOrders[windowSize - 1]!.orderId])
      expect(result.recheckRef).not.toContain(value);
    return result.recheckRef;
  }

  it('resumes a long history at the sealed position for the same owner and settlement only', async () => {
    const handle = await continueSearch(false);
    const foreign = member('ORG-B');
    jest.mocked(currentSession).mockResolvedValueOnce(foreign);
    await expect(submitPurchaseReceipt(formFor(handle, foreign))).resolves.toEqual({
      kind: 'invalid',
    });
    await expect(submitPurchaseReceipt(formFor(handle + 'x'))).resolves.toEqual({
      kind: 'invalid',
    });
    expect(gateway).toHaveBeenCalledTimes(1 + windowSize / pageSize);
    respond({ receipt: { ...receipt, receiptRef: foreignRef } });
    await expect(submitPurchaseReceipt(formFor(handle))).resolves.toEqual({ kind: 'unavailable' });
    [{ receipt }, history, { statement }, { outcome }].forEach(respond);
    await expect(submitPurchaseReceipt(formFor(handle))).resolves.toMatchObject({
      kind: 'confirmed',
      receiptRef,
    });
    expect(gateway.mock.calls.slice(-4).map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { reversalId },
      { limit: pageSize, cursor: otherOrders[windowSize - 1]!.orderId },
      { orderId, includeLineRefs: true },
      { orderId },
    ]);
  });

  it('withholds an early candidate until a complete, unambiguous history and fresh checks', async () => {
    const form = formFor(await continueSearch(true));
    for (const items of [
      [],
      [otherOrders[windowSize - 1]],
      history.items,
      [{ orderId: otherOrders[windowSize]!.orderId, outcome }],
    ]) {
      respond({ receipt });
      respond({ items });
      await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'unavailable' });
    }
    [{ receipt }, { items: otherOrders.slice(windowSize) }, { statement }, { outcome }].forEach(
      respond,
    );
    await expect(submitPurchaseReceipt(form)).resolves.toMatchObject({
      kind: 'confirmed',
      receiptRef,
    });
  });

  it.each([
    [{ receipt: { ...receipt, organizationId: 'ORG-B' } }],
    [{ receipt }, { items: [] }],
    [{ receipt }, { items: [{ orderId, outcome: { ...outcome, receiptRef: foreignRef } }] }],
    [{ receipt }, { items: [{ orderId, outcome: { ...outcome, grantCount: 1 } }] }],
    [{ receipt }, { items: [...history.items, { orderId: 'ORD_' + '2'.repeat(26), outcome }] }],
    [{ receipt }, { ...history, nextCursor: orderId }, history],
    [{ receipt }, history, { statement: null }],
    [
      { receipt },
      history,
      {
        statement: {
          ...statement,
          lines: [
            { ...large, lineRef: firstLine.lineRef },
            { ...firstLine, lineRef: large.lineRef },
          ],
        },
      },
    ],
    [{ receipt }, history, { statement }, { outcome: null }],
    [{ receipt }, history, { statement }, { outcome: { ...outcome, receiptRef: foreignRef } }],
  ])(
    'withholds incomplete, duplicate, foreign or mismatched reversal evidence %#',
    async (...responses) => {
      responses.forEach(respond);
      await expect(submitPurchaseReceipt(reversalForm())).resolves.toEqual({ kind: 'unavailable' });
      expect(gateway).toHaveBeenCalledTimes(responses.length);
    },
  );

  it.each([0, 1, 2, 3])(
    'stops immediately on role loss at reversal evidence read %i',
    async (index) => {
      [{ receipt }, history, { statement }].slice(0, index).forEach(respond);
      gateway.mockResolvedValueOnce(
        Response.json({ code: 'FORBIDDEN', message: orderId }, { status: 403 }),
      );
      await expect(submitPurchaseReceipt(reversalForm())).resolves.toEqual({ kind: 'forbidden' });
      expect(gateway).toHaveBeenCalledTimes(index + 1);
    },
  );

  it('requires a single exact reference, both proofs and the current owner on a reversal or recheck', async () => {
    for (const field of [
      'reversalId',
      'receiptHandle',
      'orderId',
      'organizationId',
      'userId',
      'lineRef',
    ]) {
      const form = reversalForm();
      form.append(field, reversalId);
      await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'invalid' });
    }
    await expect(submitPurchaseReceipt(reversalForm(member(), orderId))).resolves.toEqual({
      kind: 'invalid',
    });
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
      const form = reversalForm();
      form.set(field, 'forged');
      await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'forbidden' });
    }
    const auditor = member('ORG-A', ['AUDITOR']);
    jest.mocked(currentSession).mockResolvedValueOnce(auditor);
    await expect(submitPurchaseReceipt(reversalForm(auditor))).resolves.toEqual({
      kind: 'forbidden',
    });
    expect(gateway).not.toHaveBeenCalled();
    [{ receipt }, history, { statement }, { outcome }].forEach(respond);
    const result = await submitPurchaseReceipt(reversalForm());
    if (result.kind !== 'confirmed') throw new Error('Missing receipt');
    for (const session of [member('ORG-B'), { ...member(), issuedAt: member().issuedAt + 1 }]) {
      jest.mocked(currentSession).mockResolvedValueOnce(session);
      await expect(submitPurchaseReceipt(formFor(result.recheckRef, session))).resolves.toEqual({
        kind: 'invalid',
      });
    }
    jest.mocked(currentSession).mockResolvedValueOnce(auditor);
    await expect(submitPurchaseReceipt(formFor(result.recheckRef, auditor))).resolves.toEqual({
      kind: 'forbidden',
    });
    process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'false';
    await expect(submitPurchaseReceipt(reversalForm())).resolves.toEqual({ kind: 'forbidden' });
    expect(gateway).toHaveBeenCalledTimes(4);
  });

  it('confirms reordered lines exactly and binds subsequent checks to the same reversal using only private reads', async () => {
    const handle = await openReceipt();
    respond({ receipt });
    respond({ outcome });
    const result = await submitPurchaseReceipt(formFor(handle));
    expect(result).toEqual({ kind: 'confirmed', receiptRef, recheckRef: expect.any(String) });
    if (result.kind !== 'confirmed') throw new Error('Missing receipt');
    expect(result.recheckRef).not.toContain(receiptRef);
    const recheck = formFor(result.recheckRef);
    respond({ receipt: { ...receipt, receiptRef: foreignRef } });
    await expect(submitPurchaseReceipt(recheck)).resolves.toEqual({ kind: 'unavailable' });
    respond({ receipt });
    respond({ outcome });
    await expect(submitPurchaseReceipt(recheck)).resolves.toMatchObject({
      kind: 'confirmed',
      receiptRef,
    });
    const reads = [
      'breakdown',
      'compensation-receipt',
      'outcome',
      'compensation-receipt',
      'compensation-receipt',
      'outcome',
    ];
    expect(gateway).toHaveBeenCalledTimes(reads.length);
    for (const [index, [url, init]] of gateway.mock.calls.entries()) {
      expect(String(url)).toBe('http://gateway.test:3000/v1/rewards/me/purchase/' + reads[index]);
      expect(init).toMatchObject({ method: 'POST', cache: 'no-store' });
      expect(JSON.parse(String(init?.body))).toEqual(
        index === 0 ? { orderId, includeLineRefs: true } : { orderId },
      );
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
      expect(headers.get('x-organization-id')).toBe(member().organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
  });

  it('does not confirm absent, late or unavailable evidence and can retry the same lookup', async () => {
    const form = formFor(await openReceipt());
    respond({ receipt: null });
    await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'missing' });
    gateway.mockResolvedValueOnce(Response.json({ orderId }, { status: 503 }));
    await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'unavailable' });
    respond({ receipt });
    respond({ outcome: null });
    await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'unavailable' });
    respond({ receipt });
    gateway.mockResolvedValueOnce(Response.json({ receipt }, { status: 403 }));
    await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'unavailable' });
    gateway.mockResolvedValueOnce(
      Response.json({ code: 'FORBIDDEN', message: orderId }, { status: 403 }),
    );
    await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'forbidden' });
    respond({ receipt });
    respond({ outcome });
    await expect(submitPurchaseReceipt(form)).resolves.toMatchObject({
      kind: 'confirmed',
      receiptRef,
    });
    expect(gateway).toHaveBeenCalledTimes(10);
  });

  it.each([
    { source: 'OTHER', receipt },
    { receipt: { ...receipt, orderId } },
    { receipt: { ...receipt, status: 'POSTED' } },
    { receipt: { ...receipt, receiptRef: 'bad' } },
    { receipt: { ...receipt, lines: [] } },
    { receipt: { ...receipt, lines: [large, { ...firstLine, lineRef: foreignRef }] } },
    { receipt: { ...receipt, lines: [large, { ...firstLine, lineRef: large.lineRef }] } },
    {
      receipt: {
        ...receipt,
        lines: [
          { ...large, lineRef: firstLine.lineRef },
          { ...firstLine, lineRef: large.lineRef },
        ],
      },
    },
    { receipt: { ...receipt, ...totals, lines: [firstLine] } },
    { receipt: { ...receipt, ...totals } },
    { receipt: { ...receipt, compensationPoints: '-9007199254740997', netPoints: '1' } },
    { receipt: { ...receipt, lines: [large, { ...firstLine, compensationPoints: '0' }] } },
    { receipt: { ...receipt, lines: [large, { ...firstLine, originalPoints: '5.0' }] } },
  ])(
    'withholds malformed, foreign, duplicate or redistributed grant evidence %#',
    async (value) => {
      const form = formFor(await openReceipt());
      respond(value);
      await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'unavailable' });
      expect(gateway).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    { ...outcome, receiptRef: foreignRef },
    { ...outcome, receiptRef: undefined },
    { ...outcome, grantCount: 1 },
    { ...outcome, ...totals },
    { ...outcome, status: 'POSTED' },
    { ...outcome, eligible: false },
  ])(
    'rejects a receipt not corroborated by the owner’s current purchase outcome %#',
    async (other) => {
      const form = formFor(await openReceipt());
      respond({ receipt });
      respond({ outcome: other });
      await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'unavailable' });
      expect(gateway).toHaveBeenCalledTimes(3);
    },
  );

  it('rejects foreign tenants, actors, logins, raw, altered, cross-purpose and expired handles before I/O', async () => {
    const handle = await openReceipt();
    for (const session of [
      member('ORG-B'),
      {
        ...member(),
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-B' }),
      },
      { ...member(), issuedAt: member().issuedAt + 1 },
      { ...member(), csrfToken: 'changed' },
    ]) {
      jest.mocked(currentSession).mockResolvedValueOnce(session);
      await expect(submitPurchaseReceipt(formFor(handle, session))).resolves.toEqual({
        kind: 'invalid',
      });
    }
    const other = startPostedRefunds(member());
    if (!other) throw new Error('Expected posted history');
    for (const invalid of [orderId, receiptRef, handle + 'x', other]) {
      await expect(submitPurchaseReceipt(formFor(invalid))).resolves.toEqual({ kind: 'invalid' });
    }
    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60 * 1000);
    try {
      await expect(submitPurchaseReceipt(formFor(handle))).resolves.toEqual({ kind: 'invalid' });
    } finally {
      later.mockRestore();
    }
    expect(gateway).toHaveBeenCalledTimes(1);
  });

  it('requires fresh authorization, the fixture, exact form fields and a bound submission', async () => {
    const handle = await openReceipt();
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
      const form = formFor(handle);
      form.set(field, 'forged');
      await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'forbidden' });
    }
    for (const field of ['receiptHandle', 'orderId', 'organizationId', 'userId', 'lineRef']) {
      const form = formFor(handle);
      form.append(field, handle);
      await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'invalid' });
    }
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
    await expect(submitPurchaseReceipt(formFor(handle))).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    const auditor = member('ORG-A', ['AUDITOR']);
    jest.mocked(currentSession).mockResolvedValueOnce(auditor);
    await expect(submitPurchaseReceipt(formFor(handle, auditor))).resolves.toEqual({
      kind: 'forbidden',
    });
    process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'false';
    await expect(submitPurchaseReceipt(formFor(handle))).resolves.toEqual({ kind: 'forbidden' });
    expect(gateway).toHaveBeenCalledTimes(1);
  });
});

describe('personal pending purchase refunds', () => {
  const endpoint = 'http://gateway.test:3000/v1/rewards/me/purchase';
  const path = endpoint + '/reversals/pending?limit=5';
  const nextCursor = 'X'.repeat(32) + 'a'.repeat(64);
  const reversal = { status: 'PENDING', hasPendingCase: true };
  const applied = { status: 'PARTIALLY_APPLIED', hasPendingCase: true };
  const evaluatedAt = '2026-04-04T10:00:00.000Z';
  const evaluated = {
    grantId: null,
    evaluation: 'EVALUATED',
    evaluatedAt,
    evaluationRef: 'b'.repeat(64),
    reversal,
  };
  const grants = Array.from('1234', (digit) => ({ grantId: 'RWD_' + digit.repeat(26), reversal }));
  const first = { ...owner, items: [evaluated, ...grants], nextCursor };
  const grantId = 'RWD_' + '5'.repeat(26);
  const last = {
    ...owner,
    items: [
      { grantId, reversal },
      { ...evaluated, evaluationRef: 'c'.repeat(64) },
    ],
  };
  const grant = {
    ...owner,
    id: grantId,
    triggerEvent: 'ORDER_COMPLETED',
    points: 15,
    grantedAt: evaluatedAt,
    matchesEvaluation: true,
  };
  const posted = {
    ...owner,
    totalPoints: 15,
    grossPoints: 15,
    outstandingRuleCount: 0,
    grants: [grant],
    reversal,
  };
  const unposted = { ...owner, grantId: null, evaluation: 'EVALUATED', outstandingRuleCount: 2 };

  beforeEach(() => {
    delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  });

  function start(): string {
    const token = startPendingRefunds(member());
    if (!token) throw new Error('Expected pending refund history');
    return token;
  }

  async function openPages(): Promise<{ next: string; postedRef: string; evaluatedRef: string }> {
    gateway.mockResolvedValueOnce(Response.json(first)).mockResolvedValueOnce(Response.json(last));
    const initial = await submitPendingRefund(refundForm(start()));
    if (initial.kind !== 'page' || !initial.nextPage) throw new Error('Expected pending page');
    const page = await submitPendingRefund(refundForm(initial.nextPage));
    if (page.kind !== 'page' || !page.items[0] || !page.items[1])
      throw new Error('Expected pending sources');
    return {
      next: initial.nextPage,
      postedRef: page.items[0].lookupRef,
      evaluatedRef: page.items[1].lookupRef,
    };
  }

  it('keeps pages private and retries only the signed page before opening either source', async () => {
    const token = start();
    gateway
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json(last))
      .mockResolvedValueOnce(Response.json(posted))
      .mockResolvedValueOnce(Response.json(last))
      .mockResolvedValueOnce(Response.json({ ...unposted, outstandingPoints: 12 }));
    const initial = await submitPendingRefund(refundForm(token));
    if (initial.kind !== 'page' || !initial.nextPage) throw new Error('Expected pending page');
    const next = initial.nextPage;
    await expect(submitPendingRefund(refundForm(next))).resolves.toEqual({ kind: 'unavailable' });
    const page = await submitPendingRefund(refundForm(next));
    expect(page).toStrictEqual({
      kind: 'page',
      items: [
        { reversal, lookupRef: expect.any(String) },
        { reversal, evaluatedAt, lookupRef: expect.any(String) },
      ],
    });
    if (page.kind !== 'page' || !page.items[0] || !page.items[1])
      throw new Error('Expected pending sources');
    for (const ref of [token, next, ...page.items.map((row) => row.lookupRef)]) {
      const body = Buffer.from(ref.split('.')[0] ?? '', 'base64url').toString('utf8');
      expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
      for (const id of [grantId, 'c'.repeat(64), nextCursor]) expect(body).not.toContain(id);
    }
    await expect(submitPendingRefund(refundForm(page.items[0].lookupRef))).resolves.toStrictEqual({
      kind: 'detail',
      reversal,
      grants: [{ points: 15, grantedAt: evaluatedAt }],
    });
    await expect(submitPendingRefund(refundForm(page.items[1].lookupRef))).resolves.toStrictEqual({
      kind: 'detail',
      reversal,
      evaluatedAt,
      outstandingRuleCount: 2,
      outstandingPoints: 12,
    });
    const older = path + '&cursor=' + nextCursor;
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      path,
      older,
      older,
      endpoint + '?grantId=' + grantId + '&includeReservedPoints=true',
      older,
      endpoint + '/lookup?includeReservedPoints=true',
    ]);
    for (const [, init] of gateway.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
      expect(headers.get('x-organization-id')).toBe(owner.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
      expect(init?.cache).toBe('no-store');
    }
    for (const [, init] of gateway.mock.calls.slice(0, -1)) {
      expect(init?.method ?? 'GET').toBe('GET');
      expect(init?.body).toBeUndefined();
    }
    const lookup = gateway.mock.calls.at(-1)?.[1];
    expect(lookup?.method).toBe('POST');
    expect(JSON.parse(String(lookup?.body))).toStrictEqual({
      evaluatedAt,
      evaluationRef: 'c'.repeat(64),
    });
  });

  it('drops stale sources on application, rejection, posting or disappearance without inventing deductions', async () => {
    const { next, postedRef, evaluatedRef } = await openPages();
    for (const current of [
      applied,
      { status: 'APPLIED', hasPendingCase: false },
      { status: 'REJECTED', hasPendingCase: false },
    ]) {
      gateway.mockResolvedValueOnce(Response.json({ ...posted, reversal: current }));
      await expect(submitPendingRefund(refundForm(postedRef))).resolves.toEqual({
        kind: 'changed',
      });
    }
    for (const current of [
      { ...unposted, reversal: applied },
      { ...owner, grantId },
      { ...owner, grantId: null },
    ]) {
      gateway
        .mockResolvedValueOnce(Response.json(last))
        .mockResolvedValueOnce(Response.json(current));
      await expect(submitPendingRefund(refundForm(evaluatedRef))).resolves.toEqual({
        kind: 'changed',
      });
    }
    gateway.mockResolvedValueOnce(
      Response.json({ ...owner, items: [{ ...evaluated, evaluationRef: 'd'.repeat(64) }] }),
    );
    await expect(submitPendingRefund(refundForm(evaluatedRef))).resolves.toEqual({
      kind: 'changed',
    });
    expect(String(gateway.mock.calls.at(-1)?.[0])).toBe(path + '&cursor=' + nextCursor);
    gateway.mockResolvedValueOnce(Response.json({ ...owner, items: [] }));
    await expect(submitPendingRefund(refundForm(next))).resolves.toStrictEqual({
      kind: 'page',
      items: [],
    });
  });

  it('rejects crossed owners, inconsistent statuses, amounts, duplicate sources and cursor drift', async () => {
    const { next, postedRef, evaluatedRef } = await openPages();
    for (const data of [
      { ...last, organizationId: 'ORG-B' },
      { ...last, userId: 'USR-B' },
      { ...last, nextCursor },
      { ...last, items: [...last.items, ...last.items] },
      { ...last, items: [grants[0]] },
      { ...last, items: [evaluated] },
      {
        ...last,
        items: [
          { ...evaluated, evaluationRef: 'd'.repeat(64), evaluatedAt: '2026-04-05T10:00:00.000Z' },
        ],
      },
      { ...last, items: [{ grantId, reversal: applied }] },
      { ...last, items: [{ grantId, reversal: { status: 'PENDING', hasPendingCase: false } }] },
      { ...last, items: [{ grantId, reversal, compensationPoints: -5 }] },
      { ...last, items: [{ ...evaluated, grantId }] },
    ]) {
      gateway.mockResolvedValueOnce(Response.json(data));
      await expect(submitPendingRefund(refundForm(next))).resolves.toEqual({ kind: 'malformed' });
    }
    for (const row of [
      { ...grant, userId: 'USR-B' },
      { ...grant, organizationId: 'ORG-B' },
      { ...grant, id: grants[0]?.grantId },
    ]) {
      gateway.mockResolvedValueOnce(Response.json({ ...posted, grants: [row] }));
      await expect(submitPendingRefund(refundForm(postedRef))).resolves.toEqual({
        kind: 'malformed',
      });
    }
    gateway
      .mockResolvedValueOnce(Response.json(last))
      .mockResolvedValueOnce(Response.json({ ...unposted, organizationId: 'ORG-B' }));
    await expect(submitPendingRefund(refundForm(evaluatedRef))).resolves.toEqual({
      kind: 'unavailable',
    });
    gateway.mockResolvedValueOnce(Response.json({}, { status: 400 }));
    await expect(submitPendingRefund(refundForm(next))).resolves.toEqual({ kind: 'stale' });
    gateway.mockResolvedValueOnce(Response.json({}, { status: 403 }));
    await expect(submitPendingRefund(refundForm(evaluatedRef))).resolves.toEqual({
      kind: 'forbidden',
    });
  });

  it('binds both sources and pagination to the original tenant, user, login, action and CSRF proof', async () => {
    const { next, postedRef, evaluatedRef } = await openPages();
    gateway.mockClear();
    for (const session of [
      member('ORG-B'),
      {
        ...member(),
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-B' }),
      },
      { ...member(), issuedAt: member().issuedAt + 1 },
      { ...member(), csrfToken: 'changed' },
    ]) {
      jest.mocked(currentSession).mockResolvedValue(session);
      for (const token of [start(), next, postedRef, evaluatedRef]) {
        await expect(submitPendingRefund(refundForm(token, session))).resolves.toEqual({
          kind: 'stale',
        });
      }
    }
    jest.mocked(currentSession).mockResolvedValue(member());
    const unpostedStart = startUnpostedRefunds(member());
    const postedStart = startPostedRefunds(member());
    if (!unpostedStart || !postedStart) throw new Error('Expected applied histories');
    for (const ref of [postedStart, unpostedStart, next + 'x', grantId, evaluated.evaluationRef]) {
      await expect(submitPendingRefund(refundForm(ref))).resolves.toEqual({ kind: 'stale' });
    }
    await expect(submitPostedRefund(refundForm(postedRef))).resolves.toEqual({ kind: 'stale' });
    await expect(submitUnpostedRefund(refundForm(evaluatedRef))).resolves.toEqual({
      kind: 'stale',
    });
    for (const key of [
      CSRF_FIELD,
      SUBMISSION_FIELD,
      'grantId',
      'evaluationRef',
      'cursor',
      'refundRef',
    ]) {
      const form = refundForm(postedRef);
      if (key === 'refundRef') form.append(key, evaluatedRef);
      else form.set(key, 'forged');
      await expect(submitPendingRefund(form)).resolves.toEqual({ kind: 'forbidden' });
    }
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
    await expect(submitPendingRefund(refundForm(next))).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe('personal posted purchase refunds', () => {
  const endpoint = 'http://gateway.test:3000/v1/rewards/me/purchase';
  const path = endpoint + '/reversals/posted?limit=5';
  const nextCursor = 'X'.repeat(32) + 'a'.repeat(64);
  const reversal = { status: 'PARTIALLY_APPLIED', hasPendingCase: true };
  const grantedAt = '2026-04-04T10:00:00.000Z';
  const noOffset = { originalPoints: '11', compensationPoints: null, netPoints: '11' };
  const items = Array.from('12345', (digit) => {
    const grantId = 'RWD_' + digit.repeat(26);
    return { grantId, reversal, grants: [{ grantId, points: 11, compensationPoints: null }] };
  });
  const first = { ...owner, items, nextCursor };
  const grantId = 'RWD_' + '6'.repeat(26);
  const grants = [
    { grantId, points: 5, compensationPoints: -5 },
    { grantId: 'RWD_' + '7'.repeat(26), points: 11, compensationPoints: -2 },
  ];
  const purchase = { grantId, reversal, grants };
  const last = { ...owner, items: [purchase] };
  const detail = {
    ...owner,
    reversal,
    totalPoints: 9,
    grossPoints: 16,
    outstandingRuleCount: 0,
    grants: grants.map(({ grantId: id, points }) => ({
      ...owner,
      id,
      points,
      grantedAt,
      triggerEvent: 'ORDER_COMPLETED',
      matchesEvaluation: true,
    })),
  };

  beforeEach(() => {
    delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  });

  function start(): string {
    const token = startPostedRefunds(member());
    if (!token) throw new Error('Expected posted refund history');
    return token;
  }

  async function openPage(
    data: typeof first | typeof last,
    token = start(),
  ): Promise<{ lookup: string; next?: string }> {
    gateway.mockResolvedValueOnce(Response.json(data));
    const page = await submitPostedRefund(refundForm(token));
    if (page.kind !== 'page' || !page.items[0]) throw new Error('Expected posted refund page');
    for (const reference of [token, page.nextPage, ...page.items.map((row) => row.lookupRef)]) {
      if (!reference) continue;
      const body = Buffer.from(reference.split('.')[0] ?? '', 'base64url').toString('utf8');
      expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
      expect(body).not.toContain(nextCursor);
      expect(body).not.toContain(grantId);
    }
    const expected =
      'nextCursor' in data
        ? items.map(() => ({
            reversal,
            totals: noOffset,
            lines: [noOffset],
            lookupRef: expect.any(String),
          }))
        : [
            {
              reversal,
              totals: breakdownTotals,
              lines: [totals, partial],
              lookupRef: expect.any(String),
            },
          ];
    expect(page.items).toStrictEqual(expected);
    return { lookup: page.items[0].lookupRef, next: page.nextPage };
  }

  it('pages and retries authenticated GETs, preserving absent offsets and counting sibling refunds once per grant', async () => {
    const { next } = await openPage(first);
    if (!next) throw new Error('Expected next page');
    gateway.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(submitPostedRefund(refundForm(next))).resolves.toEqual({ kind: 'unavailable' });
    const { lookup, next: end } = await openPage(last, next);
    expect(end).toBeUndefined();
    gateway.mockResolvedValueOnce(
      Response.json({
        ...detail,
        reservationShortfallPoints: 0,
        reservationExcessPoints: 0,
        grants: [...detail.grants].reverse().map((row) => ({
          ...row,
          matchesReservationPoints: true,
          reservedPoints: row.points,
        })),
      }),
    );
    await expect(submitPostedRefund(refundForm(lookup))).resolves.toStrictEqual({
      kind: 'detail',
      reversal,
      grants: [
        { points: 11, grantedAt },
        { points: 5, grantedAt },
      ],
    });
    const older = path + '&cursor=' + nextCursor;
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      path,
      older,
      older,
      endpoint + '?grantId=' + grantId + '&includeReservedPoints=true',
    ]);
    for (const [, init] of gateway.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
      expect(headers.get('x-organization-id')).toBe(owner.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
      expect(init?.cache).toBe('no-store');
      expect(init?.method ?? 'GET').toBe('GET');
      expect(init?.body).toBeUndefined();
    }
  });

  describe('purchase evidence from the verified posted grants', () => {
    const applied = { status: 'APPLIED', hasPendingCase: false };
    const rewards = detail.grants.map((row) => ({ ...row, sourceReference: orderId }));
    const history = {
      balance: { ...owner, totalPoints: 0 },
      purchaseSummary: { ...owner, triggerEvent: 'ORDER_COMPLETED' },
      rewards,
    };
    const historyPath =
      'http://gateway.test:3000/v1/rewards/me?limit=100&triggerEvent=ORDER_COMPLETED&grantedFrom=2026-04-04&grantedThrough=2026-04-04';
    const settled = { originalPoints: '16', compensationPoints: '-16', netPoints: '0' };
    const lines = [firstLine, { ...secondLine, compensationPoints: '-11', netPoints: '0' }];
    const statement = { ...settled, lines };
    const evidence = { ...settled, receiptRef: 'c'.repeat(64), status: 'COMPENSATED' };
    const receipt = { ...evidence, lines: [...lines].reverse() };
    const outcome = { ...evidence, eligible: true, grantCount: 2 };
    const otherRef = 'd'.repeat(64);

    beforeEach(() => {
      process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
    });

    async function openStatement(): Promise<{
      lookup: string;
      statementHandle: string;
      receiptHandle: string;
    }> {
      const { lookup } = await openPage(last);
      gateway.mockResolvedValueOnce(Response.json(detail));
      const result = await submitPostedRefund(refundForm(lookup));
      if (result.kind !== 'detail' || !result.statementHandle || !result.receiptHandle)
        throw new Error('Expected separate statement and receipt selections');
      expect(gateway).toHaveBeenCalledTimes(2);
      return {
        lookup,
        statementHandle: result.statementHandle,
        receiptHandle: result.receiptHandle,
      };
    }

    function statementForm(
      { lookup, statementHandle }: { lookup: string; statementHandle: string },
      session = member(),
    ): FormData {
      const form = refundForm(lookup, session);
      form.set('statementHandle', statementHandle);
      return form;
    }

    it('re-reads the exact purchase after partial compensation and retries without posting or confirming anything', async () => {
      const selection = await openStatement();
      const form = statementForm(selection);
      for (const [response, expected] of [
        [Response.json(breakdownFixture), { kind: 'found', totals: breakdownTotals }],
        [Response.json({}, { status: 503 }), { kind: 'unavailable' }],
        [Response.json({ source: 'FIXTURE', statement: null }), { kind: 'missing' }],
        [Response.json({ source: 'FIXTURE', statement }), { kind: 'found', totals: settled }],
        [
          Response.json({ code: 'FORBIDDEN', message: orderId }, { status: 403 }),
          { kind: 'forbidden' },
        ],
      ] as const) {
        gateway
          .mockResolvedValueOnce(Response.json(detail))
          .mockResolvedValueOnce(Response.json(history))
          .mockResolvedValueOnce(response);
        const before = gateway.mock.calls.length;
        await expect(submitPurchaseStatementRefresh(form, 'posted')).resolves.toStrictEqual(
          expected,
        );
        const calls = gateway.mock.calls.slice(before);
        expect(
          calls.map(([url, init]) => [
            String(url),
            init?.method ?? 'GET',
            init?.body && JSON.parse(String(init.body)),
          ]),
        ).toEqual([
          [endpoint + '?grantId=' + grantId + '&includeReservedPoints=true', 'GET', undefined],
          [historyPath, 'GET', undefined],
          [endpoint + '/breakdown', 'POST', { orderId, includeLineRefs: true }],
        ]);
        for (const [, init] of calls) {
          const headers = new Headers(init?.headers);
          expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
          expect(headers.get('x-organization-id')).toBe(owner.organizationId);
          expect(headers.has('idempotency-key')).toBe(false);
          expect(init?.cache).toBe('no-store');
        }
      }
    });

    it('stops at either owner read on denial or outage, even with a valid reference', async () => {
      const form = statementForm(await openStatement());
      for (const [status, kind] of [
        [403, 'forbidden'],
        [503, 'unavailable'],
      ] as const) {
        for (const step of [0, 1]) {
          const before = gateway.mock.calls.length;
          if (step) gateway.mockResolvedValueOnce(Response.json(detail));
          const error = status === 403 ? { code: 'FORBIDDEN', message: orderId } : {};
          gateway.mockResolvedValueOnce(Response.json(error, { status }));
          await expect(submitPurchaseStatementRefresh(form, 'posted')).resolves.toStrictEqual({
            kind,
          });
          expect(gateway).toHaveBeenCalledTimes(before + step + 1);
        }
      }
    });

    it('binds each posted statement to its selection, buyer, login, organization and form', async () => {
      const selection = await openStatement();
      const another = await openPage(last);
      for (const session of [
        member('ORG-B'),
        { ...member(), issuedAt: member().issuedAt + 1 },
        {
          ...member(),
          accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
            sub: 'subject',
            rasta_uid: 'USR-B',
          }),
        },
      ]) {
        jest.mocked(currentSession).mockResolvedValueOnce(session);
        await expect(
          submitPurchaseStatementRefresh(statementForm(selection, session), 'posted'),
        ).resolves.toEqual({ kind: 'invalid' });
      }
      for (const field of [
        CSRF_FIELD,
        SUBMISSION_FIELD,
        'statementHandle',
        'refundRef',
        'orderId',
        'grantHandle',
      ]) {
        const form = statementForm(selection);
        form.append(field, 'extra');
        const kind = field === CSRF_FIELD || field === SUBMISSION_FIELD ? 'forbidden' : 'invalid';
        await expect(submitPurchaseStatementRefresh(form, 'posted')).resolves.toEqual({ kind });
      }
      const wrongToken = statementForm(selection);
      wrongToken.set(CSRF_FIELD, 'wrong');
      await expect(submitPurchaseStatementRefresh(wrongToken, 'posted')).resolves.toEqual({
        kind: 'forbidden',
      });
      for (const changed of [
        { lookup: another.lookup },
        { statementHandle: selection.receiptHandle },
        { statementHandle: selection.statementHandle + 'x' },
      ])
        await expect(
          submitPurchaseStatementRefresh(statementForm({ ...selection, ...changed }), 'posted'),
        ).resolves.toEqual({ kind: 'invalid' });
      const auditor = member('ORG-A', ['AUDITOR']);
      jest.mocked(currentSession).mockResolvedValueOnce(auditor);
      await expect(
        submitPurchaseStatementRefresh(statementForm(selection, auditor), 'posted'),
      ).resolves.toEqual({ kind: 'forbidden' });
      delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
      await expect(
        submitPurchaseStatementRefresh(statementForm(selection), 'posted'),
      ).resolves.toEqual({ kind: 'forbidden' });
      expect(gateway).toHaveBeenCalledTimes(3);
    });

    it('stops at changed, foreign or duplicate evidence and refuses a different breakdown with equal totals', async () => {
      const form = statementForm(await openStatement());
      const refresh = () => submitPurchaseStatementRefresh(form, 'posted');
      gateway.mockResolvedValueOnce(Response.json({ ...detail, reversal: applied }));
      await expect(refresh()).resolves.toEqual({ kind: 'invalid' });
      for (const rows of [
        [],
        rewards.map((row) => ({ ...row, organizationId: 'ORG-B' })),
        rewards.map((row) => ({ ...row, userId: 'USR-B' })),
        [...rewards, ...rewards],
      ]) {
        gateway
          .mockResolvedValueOnce(Response.json(detail))
          .mockResolvedValueOnce(Response.json({ ...history, rewards: rows }));
        await expect(refresh()).resolves.toEqual({ kind: 'unavailable' });
      }
      expect(gateway).toHaveBeenCalledTimes(11);
      gateway
        .mockResolvedValueOnce(Response.json(detail))
        .mockResolvedValueOnce(Response.json(history));
      respond({
        statement: {
          ...breakdownTotals,
          lines: [{ ...breakdownTotals, lineRef: firstLine.lineRef }],
        },
      });
      await expect(refresh()).resolves.toEqual({ kind: 'unavailable' });
    });

    async function openReceipt(): Promise<string> {
      const posted = grants.map((row) => ({ ...row, compensationPoints: -row.points }));
      gateway.mockResolvedValueOnce(
        Response.json({
          ...owner,
          items: [{ grantId, reversal: applied, grants: posted }],
        }),
      );
      const page = await submitPostedRefund(refundForm(start()));
      if (page.kind !== 'page' || !page.items[0]) throw new Error('Expected posted purchase');
      gateway.mockResolvedValueOnce(
        Response.json({ ...detail, totalPoints: 0, reversal: applied }),
      );
      const result = await submitPostedRefund(refundForm(page.items[0].lookupRef));
      expect(result).toStrictEqual({
        kind: 'detail',
        reversal: applied,
        grants: grants.map(({ points }) => ({ points, grantedAt })),
        receiptHandle: expect.any(String),
        statementHandle: expect.any(String),
      });
      if (result.kind !== 'detail' || !result.receiptHandle) throw new Error('Expected selection');
      const payload = Buffer.from(result.receiptHandle.split('.')[0] ?? '', 'base64url');
      expect(JSON.parse(payload.toString('utf8'))).toEqual({
        sealed: expect.any(String),
        exp: expect.any(Number),
      });
      expect(gateway).toHaveBeenCalledTimes(2);
      return result.receiptHandle;
    }

    it('matches exact grants and lines, verifies the outcome and pins the same receipt for rechecking', async () => {
      const handle = await openReceipt();
      const unrelated = rewards.map((row, index) => ({
        ...row,
        id: 'RWD_' + String(index + 1).repeat(26),
        sourceReference: 'ORD_' + '2'.repeat(26),
      }));
      gateway.mockResolvedValueOnce(
        Response.json({ ...history, rewards: [...unrelated, ...rewards.slice().reverse()] }),
      );
      [{ statement }, { receipt }, { outcome }].forEach(respond);
      const result = await submitPurchaseReceipt(formFor(handle));
      expect(result).toStrictEqual({
        kind: 'confirmed',
        receiptRef: evidence.receiptRef,
        recheckRef: expect.any(String),
      });
      if (result.kind !== 'confirmed') throw new Error('Expected a verified receipt');
      expect(
        gateway.mock.calls
          .slice(2)
          .map(([url, init]) => [
            String(url),
            init?.method ?? 'GET',
            init?.body && JSON.parse(String(init.body)),
          ]),
      ).toEqual([
        [historyPath, 'GET', undefined],
        [endpoint + '/breakdown', 'POST', { orderId, includeLineRefs: true }],
        [endpoint + '/compensation-receipt', 'POST', { orderId }],
        [endpoint + '/outcome', 'POST', { orderId }],
      ]);
      for (const [, init] of gateway.mock.calls) {
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
        expect(headers.get('x-organization-id')).toBe(owner.organizationId);
        expect(headers.has('idempotency-key')).toBe(false);
        expect(init?.cache).toBe('no-store');
      }
      respond({ receipt: { ...receipt, receiptRef: otherRef } });
      await expect(submitPurchaseReceipt(formFor(result.recheckRef))).resolves.toEqual({
        kind: 'unavailable',
      });
      expect(gateway).toHaveBeenCalledTimes(7);
    });

    it('rejects foreign, missing, duplicated, split or changed grant evidence before requesting an order', async () => {
      const handle = await openReceipt();
      const [anchor, sibling] = rewards;
      const otherId = 'RWD_' + '3'.repeat(26);
      for (const data of [
        { ...history, balance: { ...history.balance, organizationId: 'ORG-B' } },
        { ...history, balance: { ...history.balance, totalPoints: 2_147_483_648 } },
        { ...history, balance: null },
        { ...history, purchaseSummary: { ...history.purchaseSummary, userId: 'USR-B' } },
        { ...history, purchaseSummary: undefined },
        { ...history, rewards: [{ ...anchor, sourceReference: 'wrong' }, sibling] },
        { ...history, rewards: [anchor, { ...sibling, userId: 'USR-B' }] },
        { ...history, rewards: [{ ...anchor, organizationId: 'ORG-B' }, sibling] },
        { ...history, rewards: [anchor, sibling, sibling] },
        { ...history, rewards: [{ ...anchor, id: otherId }, sibling] },
        { ...history, rewards: [anchor, { ...sibling, id: otherId }] },
        { ...history, rewards: [anchor, { ...sibling, sourceReference: 'ORD_' + '2'.repeat(26) }] },
        {
          ...history,
          rewards: [
            { ...anchor, points: 11 },
            { ...sibling, points: 5 },
          ],
        },
        { ...history, rewards: [{ ...anchor, grantedAt: '2026-04-01T10:00:00.000Z' }, sibling] },
        { ...history, nextCursor: grantId },
      ]) {
        gateway.mockResolvedValueOnce(Response.json(data));
        await expect(submitPurchaseReceipt(formFor(handle))).resolves.toEqual({
          kind: 'unavailable',
        });
      }
      for (const [url] of gateway.mock.calls.slice(2)) expect(String(url)).toBe(historyPath);
    });

    it('never infers compensation from applied status, zero totals or equal amounts alone', async () => {
      const handle = await openReceipt();
      const changed = { ...firstLine, lineRef: otherRef };
      for (const [responses, kind] of [
        [[{ statement: breakdown }], 'missing'],
        [[{ statement: { ...totals, lines: [firstLine] } }], 'unavailable'],
        [[{ statement }, { receipt: null }], 'missing'],
        [[{ statement }, { receipt: { ...receipt, lines: [changed, lines[1]] } }], 'unavailable'],
        [
          [
            { statement },
            {
              receipt: {
                ...receipt,
                lines: [firstLine, { ...lines[1], lineRef: firstLine.lineRef }],
              },
            },
          ],
          'unavailable',
        ],
        [
          [{ statement }, { receipt }, { outcome: { ...outcome, receiptRef: otherRef } }],
          'unavailable',
        ],
      ] as const) {
        gateway.mockResolvedValueOnce(Response.json(history));
        responses.forEach(respond);
        await expect(submitPurchaseReceipt(formFor(handle))).resolves.toEqual({ kind });
      }
    });

    it('rejects a foreign session, lost role, disabled fixture or unbound form before any receipt reads', async () => {
      const handle = await openReceipt();
      for (const session of [member('ORG-B'), { ...member(), issuedAt: member().issuedAt + 1 }]) {
        jest.mocked(currentSession).mockResolvedValueOnce(session);
        await expect(submitPurchaseReceipt(formFor(handle, session))).resolves.toEqual({
          kind: 'invalid',
        });
      }
      const auditor = member('ORG-A', ['AUDITOR']);
      jest.mocked(currentSession).mockResolvedValueOnce(auditor);
      await expect(submitPurchaseReceipt(formFor(handle, auditor))).resolves.toEqual({
        kind: 'forbidden',
      });
      for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
        const form = formFor(handle);
        form.set(field, 'forged');
        await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'forbidden' });
      }
      const duplicate = formFor(handle);
      duplicate.append('receiptHandle', handle);
      const injected = formFor(handle);
      injected.set('orderId', orderId);
      for (const form of [duplicate, injected, formFor(handle + 'x'), formFor(start())])
        await expect(submitPurchaseReceipt(form)).resolves.toEqual({ kind: 'invalid' });
      delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
      await expect(submitPurchaseReceipt(formFor(handle))).resolves.toEqual({ kind: 'forbidden' });
      expect(gateway).toHaveBeenCalledTimes(2);
    });

    it('distinguishes upstream denial from unavailable evidence and stops at the failed read', async () => {
      const handle = await openReceipt();
      for (const [status, kind] of [
        [403, 'forbidden'],
        [503, 'unavailable'],
      ] as const) {
        for (let step = 0; step < 4; step++) {
          const before = gateway.mock.calls.length;
          if (step > 0) gateway.mockResolvedValueOnce(Response.json(history));
          if (step > 1) respond({ statement });
          if (step > 2) respond({ receipt });
          const error = status === 403 ? { code: 'FORBIDDEN', message: orderId } : {};
          gateway.mockResolvedValueOnce(Response.json(error, { status }));
          await expect(submitPurchaseReceipt(formFor(handle))).resolves.toEqual({ kind });
          expect(gateway).toHaveBeenCalledTimes(before + step + 1);
        }
      }
    });

    function pageRows(page: number, firstOrder?: string): typeof rewards {
      const sample = rewards[0];
      if (!sample) throw new Error('Expected a grant');
      return Array.from({ length: 100 }, (_, index) => {
        const suffix = String(page * 100 + index).padStart(26, '0');
        const sourceReference = index === 0 && firstOrder ? firstOrder : 'ORD_' + suffix;
        return { ...sample, id: 'RWD_' + suffix, sourceReference };
      });
    }

    it('rejects split orders across pages even when the last page alone matches', async () => {
      const handle = await openReceipt();
      const rows = pageRows(0, orderId);
      gateway.mockResolvedValueOnce(
        Response.json({ ...history, rewards: rows, nextCursor: rows.at(-1)?.id }),
      );
      gateway.mockResolvedValueOnce(Response.json(history));
      await expect(submitPurchaseReceipt(formFor(handle))).resolves.toEqual({
        kind: 'unavailable',
      });
      expect(gateway).toHaveBeenCalledTimes(4);
    });

    function queueHistoryPages(): string | undefined {
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const rows = pageRows(page);
        cursor = rows.at(-1)?.id;
        gateway.mockResolvedValueOnce(
          Response.json({ ...history, rewards: rows, nextCursor: cursor }),
        );
      }
      return cursor;
    }

    it('resumes the statement only with its private cursor and a fresh check of the selected grants', async () => {
      const selection = await openStatement();
      gateway.mockResolvedValueOnce(Response.json(detail));
      const cursor = queueHistoryPages();
      const result = await submitPurchaseStatementRefresh(statementForm(selection), 'posted');
      expect(result).toEqual({ kind: 'more', recheckRef: expect.any(String) });
      if (result.kind !== 'more') throw new Error('Expected a statement continuation');
      expect(result.recheckRef).not.toContain(cursor);
      await expect(submitPurchaseReceipt(formFor(result.recheckRef))).resolves.toEqual({
        kind: 'invalid',
      });
      expect(gateway).toHaveBeenCalledTimes(13);
      const resumed = statementForm({ ...selection, statementHandle: result.recheckRef });
      gateway
        .mockResolvedValueOnce(Response.json(detail))
        .mockResolvedValueOnce(Response.json(history));
      respond({ statement: breakdown });
      await expect(submitPurchaseStatementRefresh(resumed, 'posted')).resolves.toStrictEqual({
        kind: 'found',
        totals: breakdownTotals,
      });
      expect(String(gateway.mock.calls.at(-2)?.[0])).toBe(historyPath + '&cursor=' + cursor);
    });

    it('bounds large histories and resumes from a private cursor for the original buyer only', async () => {
      const handle = await openReceipt();
      const cursor = queueHistoryPages();
      const result = await submitPurchaseReceipt(formFor(handle));
      expect(result).toEqual({ kind: 'more', recheckRef: expect.any(String) });
      if (result.kind !== 'more') throw new Error('Expected a scoped continuation');
      expect(result.recheckRef).not.toContain(cursor);
      const foreign = member('ORG-B');
      jest.mocked(currentSession).mockResolvedValueOnce(foreign);
      await expect(submitPurchaseReceipt(formFor(result.recheckRef, foreign))).resolves.toEqual({
        kind: 'invalid',
      });
      expect(gateway).toHaveBeenCalledTimes(12);
      gateway.mockResolvedValueOnce(Response.json(history));
      [{ statement }, { receipt }, { outcome }].forEach(respond);
      await expect(submitPurchaseReceipt(formFor(result.recheckRef))).resolves.toEqual({
        kind: 'confirmed',
        receiptRef: evidence.receiptRef,
        recheckRef: expect.any(String),
      });
      expect(String(gateway.mock.calls[12]?.[0])).toBe(historyPath + '&cursor=' + cursor);
    });
  });

  it('rejects foreign, duplicated, inflated or unposted rows and invalid continuation evidence', async () => {
    for (const data of [
      { ...last, organizationId: 'ORG-B' },
      { ...last, userId: 'USR-B' },
      { ...last, items: [purchase, purchase] },
      { ...last, items: [{ ...purchase, grants: [...grants, ...grants] }] },
      { ...last, items: [{ ...purchase, grantId: null }] },
      { ...last, items: [{ ...purchase, orderId }] },
      { ...last, items: [{ ...purchase, reversal: { ...reversal, status: 'PENDING' } }] },
      ...[-6, 0, 1, 0.1].map((compensationPoints) => ({
        ...last,
        items: [{ ...purchase, grants: [{ grantId, points: 5, compensationPoints }] }],
      })),
      { ...last, nextCursor },
      { ...first, nextCursor: 'invalid' },
    ]) {
      gateway.mockResolvedValueOnce(Response.json(data));
      await expect(submitPostedRefund(refundForm(start()))).resolves.toEqual({ kind: 'malformed' });
    }
    const { next } = await openPage(first);
    if (!next) throw new Error('Expected next page');
    for (const data of [first, { ...owner, items }]) {
      gateway.mockResolvedValueOnce(Response.json(data));
      await expect(submitPostedRefund(refundForm(next))).resolves.toEqual({ kind: 'malformed' });
    }
  });

  it('rechecks the owner, selected grant, amounts and reversal on detail without disclosing stale data', async () => {
    const { lookup } = await openPage(last);
    for (const data of [
      { ...detail, userId: 'USR-B' },
      { ...detail, grants: detail.grants.map((row) => ({ ...row, organizationId: 'ORG-B' })) },
      { ...detail, grants: detail.grants.map((row) => ({ ...row, matchesEvaluation: false })) },
    ]) {
      gateway.mockResolvedValueOnce(Response.json(data));
      await expect(submitPostedRefund(refundForm(lookup))).resolves.toEqual({ kind: 'malformed' });
    }
    for (const data of [
      { ...detail, reversal: undefined },
      { ...detail, reversal: { status: 'APPLIED', hasPendingCase: false } },
      {
        ...detail,
        grants: detail.grants.map((row) => ({ ...row, matchesEvaluation: row.id === grantId })),
      },
      {
        ...detail,
        grants: detail.grants.map((row) =>
          row.id === grantId
            ? row
            : { ...row, matchesReservationPoints: false, reservedPoints: 12 },
        ),
      },
      {
        ...detail,
        grossPoints: 18,
        grants: detail.grants.map((row) => ({ ...row, points: row.points + 1 })),
      },
    ]) {
      gateway.mockResolvedValueOnce(Response.json(data));
      await expect(submitPostedRefund(refundForm(lookup))).resolves.toEqual({ kind: 'changed' });
    }
  });

  it('hides denied pages and grants, distinguishing expired cursors from temporary failures', async () => {
    const { next, lookup } = await openPage(first);
    if (!next) throw new Error('Expected next page');
    for (const [status, code] of [
      [401, 'UNAUTHENTICATED'],
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
    ] as const) {
      for (const token of [next, lookup]) {
        gateway.mockResolvedValueOnce(Response.json({ code, message: orderId }, { status }));
        await expect(submitPostedRefund(refundForm(token))).resolves.toStrictEqual({
          kind: 'forbidden',
        });
      }
    }
    gateway.mockResolvedValueOnce(Response.json({}, { status: 400 }));
    await expect(submitPostedRefund(refundForm(next))).resolves.toEqual({ kind: 'stale' });
  });

  it('binds every posted reference to the current session, owner and purpose before reading', async () => {
    const { next, lookup } = await openPage(first);
    if (!next) throw new Error('Expected next page');
    gateway.mockClear();
    for (const session of [
      member('ORG-B'),
      {
        ...member(),
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-B' }),
      },
      { ...member(), issuedAt: member().issuedAt + 1 },
      { ...member(), csrfToken: 'changed' },
    ]) {
      jest.mocked(currentSession).mockResolvedValue(session);
      for (const token of [start(), next, lookup]) {
        await expect(submitPostedRefund(refundForm(token, session))).resolves.toEqual({
          kind: 'stale',
        });
      }
    }
    jest.mocked(currentSession).mockResolvedValue(member());
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
    await expect(submitPostedRefund(refundForm(lookup))).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    const unposted = startUnpostedRefunds(member());
    if (!unposted) throw new Error('Expected unposted history');
    await expect(submitUnpostedRefund(refundForm(lookup))).resolves.toEqual({ kind: 'stale' });
    for (const token of [unposted, next + 'x', grantId]) {
      await expect(submitPostedRefund(refundForm(token))).resolves.toEqual({ kind: 'stale' });
    }
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD, 'grantId', 'refundRef']) {
      const form = refundForm(lookup);
      if (field === 'refundRef') form.append(field, next);
      else form.set(field, 'forged');
      await expect(submitPostedRefund(form)).resolves.toEqual({ kind: 'forbidden' });
    }
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe('personal unposted purchase refunds', () => {
  const evaluatedAt = '2026-04-04T10:00:00.000Z';
  const reversal = { status: 'PARTIALLY_APPLIED', hasPendingCase: true };
  const selected = {
    grantId: null,
    evaluation: 'EVALUATED',
    evaluatedAt,
    evaluationRef: 'b'.repeat(64),
    reversal,
  };
  const items = Array.from('abcde', (digit, index) => ({
    ...selected,
    evaluationRef: digit.repeat(64),
    evaluatedAt: index < 2 ? evaluatedAt : '2026-04-03T10:00:00.000Z',
  }));
  const nextCursor = 'X'.repeat(32) + 'a'.repeat(64);
  const first = { ...owner, items, nextCursor };
  const evaluation = {
    ...owner,
    grantId: null,
    evaluation: 'EVALUATED',
    outstandingRuleCount: 2,
    reversal,
  };
  const endpoint = 'http://gateway.test:3000/v1/rewards/me/purchase/';

  function start(): string {
    const token = startUnpostedRefunds(member());
    if (!token) throw new Error('Expected personal refund history');
    return token;
  }

  async function openPage(): Promise<{ next: string; lookup: string }> {
    gateway.mockResolvedValueOnce(Response.json(first));
    const entry = start();
    const page = await submitUnpostedRefund(refundForm(entry));
    if (page.kind !== 'page' || !page.nextPage || !page.items[1])
      throw new Error('Expected refund page');
    expect(page).toStrictEqual({
      kind: 'page',
      nextPage: expect.any(String),
      items: items.map(({ evaluatedAt: time }) => ({
        evaluatedAt: time,
        reversal,
        lookupRef: expect.any(String),
      })),
    });
    // Signed payloads are readable by the browser. Only the sealed envelope may travel.
    for (const token of [entry, page.nextPage, ...page.items.map((row) => row.lookupRef)]) {
      const body = Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8');
      expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
      expect(body).not.toContain(nextCursor);
      for (const { evaluationRef } of items) expect(body).not.toContain(evaluationRef);
    }
    return { next: page.nextPage, lookup: page.items[1].lookupRef };
  }

  it('pages privately and submits only the selected evaluation pair even when timestamps tie', async () => {
    delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
    const { next, lookup } = await openPage();
    gateway
      .mockResolvedValueOnce(Response.json({ ...owner, items: [] }))
      .mockResolvedValueOnce(Response.json({ ...evaluation, outstandingPoints: 12 }))
      .mockResolvedValueOnce(Response.json(evaluation));
    await expect(submitUnpostedRefund(refundForm(next))).resolves.toEqual({
      kind: 'page',
      items: [],
    });
    const detail = { kind: 'detail', evaluatedAt, reversal, outstandingRuleCount: 2 };
    await expect(submitUnpostedRefund(refundForm(lookup))).resolves.toEqual({
      ...detail,
      outstandingPoints: 12,
    });
    await expect(submitUnpostedRefund(refundForm(lookup))).resolves.toEqual(detail);
    const path = endpoint + 'reversals/unposted?limit=5';
    const post = endpoint + 'lookup?includeReservedPoints=true';
    expect(gateway.mock.calls.map(([url]) => String(url))).toEqual([
      path,
      path + '&cursor=' + nextCursor,
      post,
      post,
    ]);
    for (const [index, [, init]] of gateway.mock.calls.entries()) {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
      expect(headers.get('x-organization-id')).toBe(owner.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
      expect(init?.cache).toBe('no-store');
      if (index < 2) {
        expect(init?.method ?? 'GET').toBe('GET');
        expect(init?.body).toBeUndefined();
      } else {
        expect(init?.method).toBe('POST');
        expect(JSON.parse(String(init?.body))).toEqual({
          evaluatedAt,
          evaluationRef: selected.evaluationRef,
        });
      }
    }
  });

  it('rejects crossed owners, inconsistent pages and mixed or incomplete evidence as a whole', async () => {
    const form = refundForm(start());
    for (const invalid of [
      { ...first, organizationId: 'ORG-B' },
      { ...first, userId: 'USR-B' },
      { ...first, nextCursor: 'raw' },
      { ...first, items: [selected] },
      { ...owner, items: [selected, selected] },
      { ...owner, items: [...items].reverse() },
      ...[
        { grantId: 'RWD_' + '3'.repeat(26) },
        { evaluation: 'NO_RULE' },
        { evaluationRef: undefined },
        { evaluationRef: 'x'.repeat(64) },
        { evaluatedAt: undefined },
        { evaluatedAt: '2026-05-04' },
        { reversal: { status: 'PENDING', hasPendingCase: true } },
        { reversal: undefined },
        { points: 12 },
        { orderId },
      ].map((fields) => ({ ...owner, items: [items[0], { ...selected, ...fields }] })),
    ]) {
      gateway.mockResolvedValueOnce(Response.json(invalid));
      await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'malformed' });
    }
  });

  it('rejects repeated or newer records across a cursor and allows recovery from expiry and outages', async () => {
    const { next } = await openPage();
    const form = refundForm(next);
    const older = {
      ...selected,
      evaluatedAt: '2026-04-02T10:00:00.000Z',
      evaluationRef: 'f'.repeat(64),
    };
    for (const invalid of [
      { ...owner, items: [{ ...older, evaluationRef: selected.evaluationRef }] },
      { ...owner, items: [{ ...older, evaluatedAt }] },
      {
        ...first,
        items: Array.from('12345', (digit) => ({ ...older, evaluationRef: digit.repeat(64) })),
      },
    ]) {
      gateway.mockResolvedValueOnce(Response.json(invalid));
      await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'malformed' });
    }
    gateway
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...owner, items: [older] }));
    await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'stale' });
    await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'unavailable' });
    const page = await submitUnpostedRefund(form);
    expect(page).toEqual({
      kind: 'page',
      items: [{ evaluatedAt: older.evaluatedAt, reversal, lookupRef: expect.any(String) }],
    });
    if (page.kind !== 'page' || !page.items[0]) throw new Error('Expected older refund');
    gateway.mockResolvedValueOnce(Response.json(evaluation));
    await expect(submitUnpostedRefund(refundForm(page.items[0].lookupRef))).resolves.toEqual({
      kind: 'detail',
      evaluatedAt: older.evaluatedAt,
      reversal,
      outstandingRuleCount: 2,
    });
    expect(JSON.parse(String(gateway.mock.calls.at(-1)?.[1]?.body))).toEqual({
      evaluatedAt: older.evaluatedAt,
      evaluationRef: older.evaluationRef,
    });
  });

  it('discards superseded, foreign and inconsistent lookup evidence without returning financial data', async () => {
    const { lookup } = await openPage();
    const form = refundForm(lookup);
    for (const changed of [
      { ...owner, grantId: 'RWD_' + '3'.repeat(26) },
      { ...owner, grantId: null },
      { ...evaluation, reversal: undefined },
      { ...evaluation, reversal: { ...reversal, status: 'APPLIED' } },
      { ...evaluation, reversal: { ...reversal, hasPendingCase: false } },
    ]) {
      gateway.mockResolvedValueOnce(Response.json(changed));
      await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'changed' });
    }
    for (const mismatch of [
      { organizationId: 'ORG-B' },
      { userId: 'USR-B' },
      { outstandingPoints: 1 },
      { evaluationRef: 'd'.repeat(64) },
      { outstandingRuleCount: undefined },
      { compensationPoints: -2 },
    ]) {
      gateway.mockResolvedValueOnce(Response.json({ ...evaluation, ...mismatch }));
      await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'unavailable' });
    }
    gateway.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'unavailable' });
    for (const [status, code] of [
      [401, 'UNAUTHENTICATED'],
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
    ] as const) {
      for (const request of [refundForm(start()), form]) {
        gateway.mockResolvedValueOnce(Response.json({ code, message: orderId }, { status }));
        await expect(submitUnpostedRefund(request)).resolves.toEqual({ kind: 'forbidden' });
      }
    }
  });

  it('binds every entry point to the original tenant, platform user and login even with fresh form proofs', async () => {
    const { next, lookup } = await openPage();
    gateway.mockClear();
    for (const session of [
      member('ORG-B'),
      {
        ...member(),
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-B' }),
      },
      { ...member(), issuedAt: member().issuedAt + 1 },
      { ...member(), csrfToken: 'changed' },
    ]) {
      jest.mocked(currentSession).mockResolvedValue(session);
      for (const token of [start(), next, lookup]) {
        await expect(submitUnpostedRefund(refundForm(token, session))).resolves.toEqual({
          kind: 'stale',
        });
      }
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('rejects missing session, invalid form proofs, extra fields, raw references and altered selections before I/O', async () => {
    const token = start();
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
    await expect(submitUnpostedRefund(refundForm(token))).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD, 'refundRef']) {
      const form = refundForm(token);
      form.append(field, String(form.get(field)));
      await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'forbidden' });
      form.delete(field);
      await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'forbidden' });
      if (field !== 'refundRef') {
        form.set(field, 'wrong-proof');
        await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'forbidden' });
      }
    }
    for (const field of ['evaluationRef', 'evaluatedAt', 'orderId', 'cursor', 'organizationId']) {
      const form = refundForm(token);
      form.set(field, 'forged');
      await expect(submitUnpostedRefund(form)).resolves.toEqual({ kind: 'forbidden' });
    }
    for (const forged of [nextCursor, selected.evaluationRef, token + 'x']) {
      await expect(submitUnpostedRefund(refundForm(forged))).resolves.toEqual({ kind: 'stale' });
    }
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe('selected unposted purchase evaluations', () => {
  const evaluations = Array.from('12345', (digit) => ({
    evaluatedAt: '2026-04-04T10:00:00.000Z',
    evaluationRef: digit.repeat(64),
  }));
  const missing = { grantId: null };
  const posted = { grantId: 'RWD_' + '3'.repeat(26) };
  const reversal = { status: 'PARTIALLY_APPLIED', hasPendingCase: true };
  const reserved = {
    grantId: null,
    evaluation: 'EVALUATED',
    outstandingRuleCount: 2,
    outstandingPoints: 17,
  };

  async function choices(): Promise<string[]> {
    gateway.mockResolvedValueOnce(
      Response.json({
        balance: null,
        rewards: [],
        purchaseSummary: {
          ...owner,
          triggerEvent: 'ORDER_COMPLETED',
          grossPoints: 0,
          orderCount: 0,
          byRule: [],
        },
        outstandingPurchases: evaluations.map((pair) => ({
          ...owner,
          ...pair,
          triggerEvent: 'ORDER_COMPLETED',
          outcome: 'EVALUATED',
          outstandingRuleCount: 2,
          matchedGrantId: null,
        })),
      }),
    );
    const history = await fetchMyRewards(member(), undefined, undefined, 'purchases');
    if (history.kind !== 'OK' || !history.data.outstandingPurchases)
      throw new Error('Missing evaluation history');
    gateway.mockClear();
    expect(history.data.outstandingPurchases).toHaveLength(evaluations.length);
    return history.data.outstandingPurchases.map((row) => {
      expect(row).not.toHaveProperty('evaluationRef');
      if (!row.lookupRef || row.lookupRef === row.recheckToken)
        throw new Error('Missing independent selection handle');
      const body = Buffer.from(row.lookupRef.split('.')[0] ?? '', 'base64url').toString('utf8');
      expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
      return row.lookupRef;
    });
  }

  describe('owner statements after recheck', () => {
    const reward = {
      ...owner,
      id: posted.grantId,
      sourceReference: orderId,
      points: 5,
      triggerEvent: 'ORDER_COMPLETED',
      grantedAt: '2026-04-04T10:00:00.000Z',
    };
    const history = {
      balance: { ...owner, totalPoints: 5 },
      purchaseSummary: { ...owner, triggerEvent: 'ORDER_COMPLETED' },
      rewards: [reward],
    };
    const initial = { originalPoints: '5', compensationPoints: '0', netPoints: '5' };
    const otherId = 'RWD_' + '4'.repeat(26);
    const otherOrder = 'ORD_' + '2'.repeat(26);

    function open(evaluation: string, statement: string, session = member()): FormData {
      const form = evaluationForm([evaluation], session);
      form.set('statementHandle', statement);
      return form;
    }

    function selected(items: unknown[]): void {
      gateway.mockResolvedValueOnce(Response.json({ ...owner, items }));
    }

    async function recheck(handle: string): Promise<string> {
      selected([posted]);
      gateway.mockResolvedValueOnce(Response.json(history));
      respond({ items: [{ orderId, statement: initial }] });
      const result = await submitPurchaseEvaluations(evaluationForm([handle]));
      const row = result.kind === 'batch' && result.items[0];
      if (!row || row.kind !== 'posted' || !row.statementHandle) throw new Error(result.kind);
      gateway.mockClear();
      return row.statementHandle;
    }

    it('matches tied rows by grant, sums sibling awards and opens only the selected private order', async () => {
      const refs = await choices();
      selected([{ ...posted, reversal }, missing, { grantId: otherId }, reserved]);
      gateway.mockResolvedValueOnce(
        Response.json({
          ...history,
          rewards: [
            { ...reward, id: otherId, sourceReference: otherOrder },
            reward,
            { ...reward, id: 'RWD_' + '5'.repeat(26), points: 11 },
          ],
        }),
      );
      respond({
        items: [
          { orderId: otherOrder, statement: initial },
          { orderId, statement: breakdownTotals },
        ],
      });
      const result = await submitPurchaseEvaluations(evaluationForm(refs.slice(0, 4)));
      expect(result).toStrictEqual({
        kind: 'batch',
        items: [
          { kind: 'posted', reversal, statementHandle: expect.any(String) },
          { kind: 'missing' },
          { kind: 'posted', statementHandle: expect.any(String) },
          {
            kind: 'evaluated',
            notice: {
              evaluation: 'EVALUATED',
              outstandingRuleCount: 2,
              outstandingPoints: 17,
              reversal: undefined,
            },
          },
        ],
      });
      expect(JSON.parse(String(gateway.mock.calls[2]?.[1]?.body))).toStrictEqual({
        orderIds: [otherOrder, orderId],
      });
      if (result.kind !== 'batch') throw new Error(result.kind);
      const [a, , b] = result.items;
      if (a?.kind !== 'posted' || !a.statementHandle || b?.kind !== 'posted' || !b.statementHandle)
        throw new Error('Missing statement reference');
      expect(a.statementHandle).toHaveLength(b.statementHandle.length);
      for (const handle of [a.statementHandle, b.statementHandle]) {
        const payload = Buffer.from(handle.split('.')[0]!, 'base64url').toString('utf8');
        expect(JSON.parse(payload)).toEqual({
          sealed: expect.any(String),
          exp: expect.any(Number),
        });
      }
      gateway.mockClear();
      await expect(
        submitPurchaseStatementRefresh(open(refs[0]!, b.statementHandle)),
      ).resolves.toStrictEqual({ kind: 'invalid' });
      expect(gateway).not.toHaveBeenCalled();
      gateway.mockResolvedValueOnce(Response.json({ ...owner, ...posted, reversal }));
      respond({ statement: breakdownTotals });
      await expect(
        submitPurchaseStatementRefresh(open(refs[0]!, a.statementHandle)),
      ).resolves.toStrictEqual({
        kind: 'found',
        totals: breakdownTotals,
      });
      gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: otherId }));
      respond({ statement: totals });
      await expect(
        submitPurchaseStatementRefresh(open(refs[2]!, b.statementHandle)),
      ).resolves.toStrictEqual({
        kind: 'found',
        totals,
      });
      expect(
        gateway.mock.calls.map(([url, init]) => [
          new URL(String(url)).pathname,
          init?.method,
          JSON.parse(String(init?.body)),
        ]),
      ).toStrictEqual([
        ['/v1/rewards/me/purchase/lookup', 'POST', evaluations[0]],
        ['/v1/rewards/me/purchase/statement', 'POST', { orderId }],
        ['/v1/rewards/me/purchase/lookup', 'POST', evaluations[2]],
        ['/v1/rewards/me/purchase/statement', 'POST', { orderId: otherOrder }],
      ]);
    });

    it('follows the owner cursor before requesting a statement for an older award', async () => {
      const refs = await choices();
      selected([posted]);
      const newer = Array.from({ length: 100 }, (_, index) => {
        const key = String(index + 1).padStart(26, '0');
        return { ...reward, id: 'RWD_' + key, sourceReference: 'ORD_' + key };
      });
      const nextCursor = newer.at(-1)!.id;
      gateway
        .mockResolvedValueOnce(Response.json({ ...history, rewards: newer, nextCursor }))
        .mockResolvedValueOnce(Response.json(history));
      respond({ items: [{ orderId, statement: initial }] });
      await expect(submitPurchaseEvaluations(evaluationForm([refs[0]!]))).resolves.toStrictEqual({
        kind: 'batch',
        items: [{ kind: 'posted', statementHandle: expect.any(String) }],
      });
      expect(new URL(String(gateway.mock.calls[2]?.[0])).searchParams.get('cursor')).toBe(
        nextCursor,
      );
      expect(JSON.parse(String(gateway.mock.calls[3]?.[1]?.body))).toStrictEqual({
        orderIds: [orderId],
      });
    });

    it('keeps the posted result but offers no statement for ineligible or unposted purchases', async () => {
      const refs = await choices();
      selected([missing, posted, { grantId: null, evaluation: 'NO_RULE' }]);
      gateway.mockResolvedValueOnce(Response.json(history));
      respond({ items: [{ orderId, statement: null }] });
      await expect(submitPurchaseEvaluations(evaluationForm(refs.slice(0, 3)))).resolves.toEqual({
        kind: 'batch',
        items: [
          { kind: 'missing' },
          { kind: 'posted' },
          { kind: 'evaluated', notice: { evaluation: 'NO_RULE' } },
        ],
      });
      expect(gateway).toHaveBeenCalledTimes(3);
    });

    it('withholds actions for duplicate, foreign, missing or inconsistent source evidence', async () => {
      const refs = await choices();
      selected([posted, posted]);
      await expect(submitPurchaseEvaluations(evaluationForm(refs.slice(0, 2)))).resolves.toEqual({
        kind: 'unavailable',
      });
      expect(gateway).toHaveBeenCalledTimes(1);
      const form = evaluationForm([refs[0]!]);
      const unavailable = {
        kind: 'batch',
        items: [{ kind: 'posted', statementUnavailable: true }],
      };
      for (const rewards of [
        [],
        [reward, reward],
        [{ ...reward, organizationId: 'ORG-B' }],
        [{ ...reward, userId: 'USR-B' }],
        [{ ...reward, id: otherId }],
      ]) {
        selected([posted]);
        gateway.mockResolvedValueOnce(Response.json({ ...history, rewards }));
        await expect(submitPurchaseEvaluations(form)).resolves.toStrictEqual(unavailable);
      }
      for (const item of [
        { orderId: otherOrder, statement: totals },
        { orderId, statement: partial },
        { orderId, statement: { ...totals, netPoints: '5' } },
      ]) {
        selected([posted]);
        gateway.mockResolvedValueOnce(Response.json(history));
        respond({ items: [item] });
        await expect(submitPurchaseEvaluations(form)).resolves.toStrictEqual(unavailable);
      }
      selected([posted]);
      gateway.mockResolvedValueOnce(Response.json({}, { status: 403 }));
      await expect(submitPurchaseEvaluations(form)).resolves.toStrictEqual({ kind: 'forbidden' });
    });

    it('rejects mixed pages, tampering, duplicate fields and changed logins locally', async () => {
      const refs = await choices();
      const handle = await recheck(refs[0]!);
      const again = await choices();
      for (const form of [
        open(again[0]!, handle),
        open(refs[1]!, handle),
        open(handle, refs[0]!),
        open(refs[0]!, handle + 'x'),
        open(refs[0]!, refs[0]!),
      ])
        await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({ kind: 'invalid' });
      for (const field of ['evaluationHandle', 'statementHandle', CSRF_FIELD, SUBMISSION_FIELD]) {
        for (const operation of ['delete', 'append'] as const) {
          const form = open(refs[0]!, handle);
          if (operation === 'delete') form.delete(field);
          else form.append(field, String(form.get(field)));
          await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({
            kind: field === CSRF_FIELD || field === SUBMISSION_FIELD ? 'forbidden' : 'invalid',
          });
        }
      }
      for (const field of ['orderId', 'grantId', 'userId', 'evaluationRef', 'refreshRef']) {
        const form = open(refs[0]!, handle);
        form.set(field, orderId);
        await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({ kind: 'invalid' });
      }
      for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
        const form = open(refs[0]!, handle);
        form.set(field, 'forged');
        await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({ kind: 'forbidden' });
      }
      for (const session of [
        member('ORG-B'),
        { ...member(), issuedAt: member().issuedAt + 1 },
        {
          ...member(),
          accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
            sub: 'subject',
            rasta_uid: 'USR-B',
          }),
        },
      ]) {
        jest.mocked(currentSession).mockResolvedValueOnce(session);
        await expect(
          submitPurchaseStatementRefresh(open(refs[0]!, handle, session)),
        ).resolves.toEqual({
          kind: 'invalid',
        });
      }
      const form = open(refs[0]!, handle);
      jest.mocked(currentSession).mockResolvedValueOnce(null);
      jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
      await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({
        kind: 'REFUSED',
        reason: 'NO_SESSION',
      });
      jest.mocked(currentSession).mockResolvedValueOnce(member('ORG-A', ['AUDITOR', 'DRIVER']));
      await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({ kind: 'forbidden' });
      delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
      await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({ kind: 'forbidden' });
      expect(gateway).not.toHaveBeenCalled();
    });

    it('never extends an expiring selection through a fresh statement reference', async () => {
      const [ref] = await choices();
      const start = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 59 * 60 * 1000);
      try {
        const handle = await recheck(ref!);
        for (const minutes of [61, 121]) {
          clock.mockReturnValue(start + minutes * 60 * 1000);
          await expect(submitPurchaseStatementRefresh(open(ref!, handle))).resolves.toEqual({
            kind: 'invalid',
          });
        }
        expect(gateway).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });

    it('rechecks the same grant on every read and never replays old totals after a failure', async () => {
      const [ref] = await choices();
      const form = open(ref!, await recheck(ref!));
      for (const evidence of [missing, reserved, { grantId: otherId }]) {
        gateway.mockResolvedValueOnce(Response.json({ ...owner, ...evidence }));
        await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({ kind: 'missing' });
      }
      for (const foreign of [{ organizationId: 'ORG-B' }, { userId: 'USR-B' }]) {
        gateway.mockResolvedValueOnce(Response.json({ ...owner, ...posted, ...foreign }));
        await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({
          kind: 'unavailable',
        });
      }
      expect(gateway).toHaveBeenCalledTimes(5);
      for (const statement of [initial, partial, null, totals]) {
        gateway.mockResolvedValueOnce(Response.json({ ...owner, ...posted }));
        respond({ statement });
        await expect(submitPurchaseStatementRefresh(form)).resolves.toStrictEqual(
          !statement
            ? { kind: 'missing' }
            : statement === partial
              ? { kind: 'unavailable' }
              : { kind: 'found', totals: statement },
        );
      }
      for (const [status, error, kind] of [
        [403, { code: 'FORBIDDEN', message: orderId }, 'forbidden'],
        [403, {}, 'unavailable'],
        [503, {}, 'unavailable'],
      ] as const) {
        gateway.mockResolvedValueOnce(Response.json({ ...owner, ...posted }));
        gateway.mockResolvedValueOnce(Response.json(error, { status }));
        await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({ kind });
      }
    });
  });

  it('keeps positions and discloses only verified results for a mixed snapshot', async () => {
    delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
    const handles = await choices();
    const pending = { status: 'PENDING', hasPendingCase: true };
    gateway.mockResolvedValueOnce(
      Response.json({
        ...owner,
        items: [
          posted,
          missing,
          reserved,
          { grantId: 'RWD_' + '4'.repeat(26), reversal: pending },
          { ...reserved, reversal },
        ],
      }),
    );
    const read = await submitPurchaseEvaluations(evaluationForm(handles));
    const notice = { evaluation: 'EVALUATED', outstandingRuleCount: 2, outstandingPoints: 17 };
    expect(read).toEqual({
      kind: 'batch',
      items: [
        { kind: 'posted' },
        { kind: 'missing' },
        { kind: 'evaluated', notice },
        { kind: 'posted', reversal: pending },
        { kind: 'evaluated', notice: { ...notice, reversal } },
      ],
    });
    expect(gateway).toHaveBeenCalledTimes(1);
    const request = gateway.mock.calls[0];
    expect(String(request?.[0])).toBe(
      'http://gateway.test:3000/v1/rewards/me/purchase/lookups?includeReservedPoints=true',
    );
    expect(request?.[1]).toMatchObject({ method: 'POST', cache: 'no-store' });
    expect(JSON.parse(String(request?.[1]?.body))).toStrictEqual({ evaluations });
    const headers = new Headers(request?.[1]?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
    expect(headers.get('x-organization-id')).toBe(owner.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  });

  it('retries only the selected pairs in request order and never infers a missing total', async () => {
    const refs = await choices();
    const form = evaluationForm([refs[3]!, refs[0]!]);
    gateway.mockResolvedValueOnce(Response.json({}, { status: 503 })).mockResolvedValueOnce(
      Response.json({
        ...owner,
        items: [
          { grantId: null, evaluation: 'NO_RULE' },
          { grantId: null, evaluation: 'EVALUATED' },
        ],
      }),
    );
    await expect(submitPurchaseEvaluations(form)).resolves.toEqual({ kind: 'unavailable' });
    await expect(submitPurchaseEvaluations(form)).resolves.toEqual({
      kind: 'batch',
      items: [
        { kind: 'evaluated', notice: { evaluation: 'NO_RULE' } },
        { kind: 'evaluated', notice: { evaluation: 'EVALUATED' } },
      ],
    });
    expect(gateway).toHaveBeenCalledTimes(2);
    for (const [, init] of gateway.mock.calls)
      expect(JSON.parse(String(init?.body))).toStrictEqual({
        evaluations: [evaluations[3], evaluations[0]],
      });
  });

  it('rejects foreign, truncated, contradictory or over-disclosing responses as one unit', async () => {
    const form = evaluationForm((await choices()).slice(0, 2));
    const valid = { ...owner, items: [posted, missing] };
    for (const response of [
      { ...valid, organizationId: 'ORG-B' },
      { ...valid, userId: 'USR-B' },
      { ...valid, items: [posted] },
      { ...valid, items: [posted, missing, missing] },
      ...[
        { ...missing, sourceReference: orderId },
        { ...posted, evaluation: 'EVALUATED' },
        { ...missing, reversal },
        { ...reserved, evaluation: 'NO_RULE' },
        { ...reserved, outstandingRuleCount: undefined },
        { ...reserved, outstandingPoints: -2 },
        { ...reserved, reversal: { status: 'PENDING', hasPendingCase: true } },
      ].map((item) => ({ ...owner, items: [posted, item] })),
    ]) {
      gateway.mockResolvedValueOnce(Response.json(response));
      await expect(submitPurchaseEvaluations(form)).resolves.toStrictEqual({ kind: 'unavailable' });
    }
    for (const [status, code] of [
      [401, 'UNAUTHENTICATED'],
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
    ] as const) {
      gateway.mockResolvedValueOnce(Response.json({ code, message: orderId }, { status }));
      await expect(submitPurchaseEvaluations(form)).resolves.toStrictEqual({ kind: 'forbidden' });
      gateway.mockResolvedValueOnce(Response.json({}, { status }));
      await expect(submitPurchaseEvaluations(form)).resolves.toStrictEqual({ kind: 'unavailable' });
    }
  });

  it('rejects empty, excessive, duplicate, tampered, raw or mixed-page selections before POST', async () => {
    const refs = await choices();
    const first = refs[0]!;
    const other = await choices();
    for (const input of [
      [],
      [...refs, first],
      [first, first],
      [first + 'x'],
      [evaluations[0]!.evaluationRef],
      [first, other[1]!],
    ]) {
      await expect(submitPurchaseEvaluations(evaluationForm(input))).resolves.toEqual({
        kind: 'invalid',
      });
    }
    for (const field of ['evaluationRef', 'evaluatedAt', 'orderId', 'organizationId']) {
      const form = evaluationForm(refs);
      form.append(field, 'extra');
      await expect(submitPurchaseEvaluations(form)).resolves.toEqual({ kind: 'invalid' });
    }
    const file = evaluationForm([first]);
    file.append('evaluationHandle', new Blob([other[0]!]));
    await expect(submitPurchaseEvaluations(file)).resolves.toEqual({ kind: 'invalid' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('requires both form proofs and rejects stale handles even with fresh session proofs', async () => {
    const refs = await choices();
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
      for (const operation of ['delete', 'set', 'append'] as const) {
        const form = evaluationForm(refs);
        if (operation === 'delete') form.delete(field);
        else form[operation](field, 'invalid');
        await expect(submitPurchaseEvaluations(form)).resolves.toEqual({ kind: 'forbidden' });
      }
    }
    for (const session of [
      member('ORG-B'),
      { ...member(), csrfToken: 'rotated' },
      { ...member(), issuedAt: member().issuedAt + 1 },
      {
        ...member(),
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
          sub: 'subject',
          rasta_uid: 'USR-B',
        }),
      },
    ]) {
      jest.mocked(currentSession).mockResolvedValueOnce(session);
      await expect(submitPurchaseEvaluations(evaluationForm(refs, session))).resolves.toEqual({
        kind: 'invalid',
      });
    }
    jest.mocked(currentSession).mockResolvedValueOnce(member('ORG-A', ['AUDITOR', 'DRIVER']));
    await expect(submitPurchaseEvaluations(evaluationForm(refs))).resolves.toEqual({
      kind: 'forbidden',
    });
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
    await expect(submitPurchaseEvaluations(evaluationForm(refs))).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60 * 1000);
    try {
      await expect(submitPurchaseEvaluations(evaluationForm(refs))).resolves.toEqual({
        kind: 'invalid',
      });
    } finally {
      later.mockRestore();
    }
    expect(gateway).not.toHaveBeenCalled();
  });
});

describe('personal purchase reversal lookup', () => {
  const grant = { grantId: 'RWD_' + '3'.repeat(26), points: 5, compensationPoints: -5 };
  const sibling = { grantId: 'RWD_' + '4'.repeat(26), points: 11, compensationPoints: -2 };
  const reversal = { status: 'PARTIALLY_APPLIED', hasPendingCase: true };
  const match = { ...owner, grantId: grant.grantId, reversal, grants: [grant, sibling] };
  const unposted = { ...owner, grantId: null, evaluation: 'EVALUATED', reversal };
  const pending = { status: 'PENDING', hasPendingCase: true };
  const pendingUnposted = { ...unposted, reversal: pending };
  const pendingPosted = { ...owner, grantId: grant.grantId, reversal: pending };

  describe('private ordered reversal batches', () => {
    const ids = ['5', '2', '3', '4', '1'].map((digit) => 'SRV_' + digit.repeat(26));
    const posted = { grantId: grant.grantId, reversal, grants: [grant, sibling] };
    const waiting = { grantId: grant.grantId, reversal: pending };
    const evaluated = { grantId: null, evaluation: 'EVALUATED', reversal };
    const missing = { grantId: null };
    const found = {
      kind: 'found',
      detailRef: expect.any(String),
      reversal,
      totals: breakdownTotals,
      lines: [totals, partial],
    };

    describe('compensation receipts from manual reversals', () => {
      const purchases = ids.map((_, index) => {
        const digit = String(index + 1);
        const grantId = 'RWD_' + digit.repeat(26);
        const orderId = 'ORD_' + digit.repeat(26);
        const receiptRef = digit.repeat(64);
        const lines = [{ ...firstLine, lineRef: 'abcde'.charAt(index).repeat(64) }];
        return {
          row: {
            grantId,
            reversal: { status: 'APPLIED', hasPendingCase: false },
            grants: [{ ...grant, grantId }],
          },
          reward: {
            ...owner,
            id: grantId,
            sourceReference: orderId,
            points: 5,
            triggerEvent: 'ORDER_COMPLETED',
            grantedAt: '2026-04-04T10:00:00.000Z',
          },
          receipt: { ...totals, status: 'COMPENSATED', lines, receiptRef },
          breakdown: { orderId, statement: { ...totals, lines } },
          outcome: { orderId, outcome: { ...compensatedOutcome, receiptRef } },
        };
      });
      const a = purchases[0]!;
      const b = purchases[1]!;
      const history = {
        balance: { ...owner, totalPoints: 0 },
        purchaseSummary: { ...owner, triggerEvent: 'ORDER_COMPLETED' },
        rewards: purchases.map(({ reward }) => reward),
      };

      async function open(items: unknown[]): Promise<string> {
        gateway.mockResolvedValueOnce(Response.json({ ...owner, items }));
        const result = await submitPurchaseReversalLookups(
          reversalBatch(ids.slice(0, items.length).join('\n')),
        );
        if (result.kind !== 'batch' || !result.receiptHandle) throw new Error(result.kind);
        gateway.mockClear();
        return result.receiptHandle;
      }

      const check = (handle: string): ReturnType<typeof submitPurchaseReceipts> =>
        submitPurchaseReceipts(formFor(handle), 'reversals');

      function corroborate(confirmed: typeof purchases): void {
        respond({ items: confirmed.map(({ breakdown }) => breakdown) });
        respond({ items: confirmed.map(({ outcome }) => outcome) });
      }

      it('offers no receipt selection for an open case, partial, pending, missing or unposted row', async () => {
        const items = [
          { ...a.row, reversal: { status: 'APPLIED', hasPendingCase: true } },
          { ...posted, reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: false } },
          waiting,
          missing,
          evaluated,
        ];
        gateway.mockResolvedValueOnce(Response.json({ ...owner, items }));
        const result = await submitPurchaseReversalLookups(reversalBatch(ids.join('\n')));
        expect(result.kind).toBe('batch');
        expect(result).not.toHaveProperty('receiptHandle');
        expect(gateway).toHaveBeenCalledTimes(1);
      });

      it('keeps settled slots in lookup order, including gaps and a late receipt on read-only retry', async () => {
        const handle = await open([waiting, b.row, missing, evaluated, a.row]);
        respond({ items: [{ receipt: null }, { receipt: a.receipt }] });
        gateway.mockResolvedValueOnce(Response.json(history));
        corroborate([a]);
        const first = await check(handle);
        if (first.kind !== 'batch') throw new Error(first.kind);
        expect(first.receipts).toEqual([null, a.receipt.receiptRef]);
        for (const value of [
          ...ids,
          a.row.grantId,
          a.reward.sourceReference,
          firstLine.lineRef,
          'ORG-A',
          'USR-A',
        ]) {
          expect(handle).not.toContain(value);
          expect(JSON.stringify(first)).not.toContain(value);
        }
        gateway.mockResolvedValueOnce(Response.json({}, { status: 503 }));
        await expect(check(first.recheckRef)).resolves.toEqual({ kind: 'unavailable' });
        respond({ items: [{ receipt: b.receipt }, { receipt: a.receipt }] });
        corroborate([b, a]);
        await expect(check(first.recheckRef)).resolves.toEqual({
          kind: 'batch',
          receipts: [b.receipt.receiptRef, a.receipt.receiptRef],
          recheckRef: expect.any(String),
        });
        const query = ['compensation-receipts', { reversalIds: [ids[1], ids[4]] }];
        expect(
          gateway.mock.calls.map(([url, init]) => {
            expect(init?.cache).toBe('no-store');
            const headers = new Headers(init?.headers);
            expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
            expect(headers.get('x-organization-id')).toBe(owner.organizationId);
            expect(headers.has('idempotency-key')).toBe(false);
            if (!init?.body) return String(url).split('/me?')[1];
            expect(init.method).toBe('POST');
            return [String(url).split('/purchase/')[1], JSON.parse(String(init.body))];
          }),
        ).toEqual([
          query,
          'limit=100&triggerEvent=ORDER_COMPLETED',
          ['breakdowns', { orderIds: [a.breakdown.orderId], includeLineRefs: true }],
          ['outcomes/batch', { orderIds: [a.outcome.orderId] }],
          query,
          query,
          [
            'breakdowns',
            { orderIds: [b.breakdown.orderId, a.breakdown.orderId], includeLineRefs: true },
          ],
          ['outcomes/batch', { orderIds: [b.outcome.orderId, a.outcome.orderId] }],
        ]);
      });

      it('rechecks all five signed receipts and refuses a changed identity even after a null read', async () => {
        const handle = await open(purchases.map(({ row }) => row));
        const items = purchases.map(({ receipt }) => ({ receipt }));
        respond({ items });
        gateway.mockResolvedValueOnce(Response.json(history));
        corroborate(purchases);
        const first = await check(handle);
        if (first.kind !== 'batch') throw new Error(first.kind);
        expect(first.receipts).toEqual(purchases.map(({ receipt }) => receipt.receiptRef));
        respond({ items: items.map(() => ({ receipt: null })) });
        const gap = await check(first.recheckRef);
        if (gap.kind !== 'batch') throw new Error(gap.kind);
        expect(gap.receipts).toEqual(items.map(() => null));
        respond({
          items: [{ receipt: { ...a.receipt, receiptRef: 'f'.repeat(64) } }, ...items.slice(1)],
        });
        await expect(check(gap.recheckRef)).resolves.toEqual({ kind: 'unavailable' });
        expect(gateway).toHaveBeenCalledTimes(6);
      });

      it('resumes a full selection beyond the history page budget without exposing unverified receipts', async () => {
        const handle = await open(purchases.map(({ row }) => row));
        const items = purchases.map(({ receipt }) => ({ receipt }));
        respond({ items });
        let cursor = '';
        for (let page = 0; page < 10; page++) {
          const rewards = Array.from({ length: 100 }, (_, index) => {
            const key = String(1000 + page * 100 + index).padStart(26, '0');
            return { ...a.reward, id: 'RWD_' + key, sourceReference: 'ORD_' + key };
          });
          cursor = rewards.at(-1)!.id;
          gateway.mockResolvedValueOnce(Response.json({ ...history, rewards, nextCursor: cursor }));
        }
        const next = await check(handle);
        if (next.kind !== 'more') throw new Error(next.kind);
        expect(next).toEqual({ kind: 'more', recheckRef: expect.any(String) });
        respond({ items });
        gateway.mockResolvedValueOnce(Response.json(history));
        corroborate(purchases);
        await expect(check(next.recheckRef)).resolves.toMatchObject({
          kind: 'batch',
          receipts: purchases.map(({ receipt }) => receipt.receiptRef),
        });
        expect(String(gateway.mock.calls[12]?.[0])).toContain('cursor=' + cursor);
      });

      it('corroborates sibling reversals once without filling a missing sibling slot', async () => {
        const handle = await open([a.row, a.row, a.row]);
        respond({ items: [{ receipt: a.receipt }, { receipt: null }, { receipt: a.receipt }] });
        gateway.mockResolvedValueOnce(Response.json(history));
        corroborate([a]);
        await expect(check(handle)).resolves.toEqual({
          kind: 'batch',
          receipts: [a.receipt.receiptRef, null, a.receipt.receiptRef],
          recheckRef: expect.any(String),
        });
        expect(gateway).toHaveBeenCalledTimes(4);
      });

      it('rejects short, mixed, pending, foreign, duplicate or reordered evidence', async () => {
        const handle = await open([a.row, b.row]);
        const first = { receipt: a.receipt };
        const last = { receipt: b.receipt };
        for (const items of [
          [first],
          [first, last, last],
          [{ ...first, orderId }, last],
          [first, { receipt: { ...b.receipt, status: 'PENDING' } }],
          [
            first,
            {
              receipt: {
                ...b.receipt,
                lines: [{ ...firstLine, originalPoints: '6', compensationPoints: '-6' }],
                originalPoints: '6',
                compensationPoints: '-6',
              },
            },
          ],
        ]) {
          respond({ items });
          await expect(check(handle)).resolves.toEqual({ kind: 'unavailable' });
        }
        for (const rewards of [
          [a.reward, { ...b.reward, organizationId: 'ORG-B' }],
          [a.reward, { ...b.reward, userId: 'USR-B' }],
          [a.reward, { ...b.reward, points: 6 }],
          [a.reward, a.reward],
          [b.reward],
        ]) {
          respond({ items: [first, last] });
          gateway.mockResolvedValueOnce(Response.json({ ...history, rewards }));
          await expect(check(handle)).resolves.toEqual({ kind: 'unavailable' });
        }
        for (const items of [
          [first, first],
          [last, first],
        ]) {
          respond({ items });
          gateway.mockResolvedValueOnce(Response.json(history));
          if (items[0] === last) respond({ items: [a.breakdown, b.breakdown] });
          await expect(check(handle)).resolves.toEqual({ kind: 'unavailable' });
        }
        respond({ items: [first, last] });
        gateway.mockResolvedValueOnce(Response.json(history));
        respond({ items: [a.breakdown, b.breakdown] });
        respond({ items: [b.outcome, a.outcome] });
        await expect(check(handle)).resolves.toEqual({ kind: 'unavailable' });
      });

      it('binds a single lookup to the original user, tenant, session, purpose and proof', async () => {
        gateway.mockResolvedValueOnce(Response.json({ ...owner, ...a.row }));
        const result = await submitPurchaseReversalLookup(reversalForm());
        if (result.kind !== 'found' || !result.receiptHandle) throw new Error(result.kind);
        const handle = result.receiptHandle;
        gateway.mockClear();
        for (const other of [
          member('ORG-B'),
          { ...member(), issuedAt: member().issuedAt + 1 },
          {
            ...member(),
            accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
              sub: 'subject',
              rasta_uid: 'USR-B',
            }),
          },
        ]) {
          jest.mocked(currentSession).mockResolvedValueOnce(other);
          await expect(
            submitPurchaseReceipts(formFor(handle, other), 'reversals'),
          ).resolves.toEqual({ kind: 'invalid' });
        }
        const auditor = member('ORG-A', ['AUDITOR']);
        jest.mocked(currentSession).mockResolvedValueOnce(auditor);
        await expect(
          submitPurchaseReceipts(formFor(handle, auditor), 'reversals'),
        ).resolves.toEqual({ kind: 'forbidden' });
        for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
          const form = formFor(handle);
          form.delete(field);
          await expect(submitPurchaseReceipts(form, 'reversals')).resolves.toEqual({
            kind: 'forbidden',
          });
        }
        for (const field of ['receiptHandle', 'orderId', 'orderIds', 'reversalId', 'reversalIds']) {
          const form = formFor(handle);
          form.append(field, handle);
          await expect(submitPurchaseReceipts(form, 'reversals')).resolves.toEqual({
            kind: 'invalid',
          });
        }
        await expect(check(result.detailRef)).resolves.toEqual({ kind: 'invalid' });
        await expect(check(handle + 'x')).resolves.toEqual({ kind: 'invalid' });
        await expect(submitPurchaseReceipts(formFor(handle), [[5]])).resolves.toEqual({
          kind: 'invalid',
        });
        expect(gateway).not.toHaveBeenCalled();
        respond({ items: [{ receipt: null }] });
        await expect(check(handle)).resolves.toEqual({
          kind: 'batch',
          receipts: [null],
          recheckRef: expect.any(String),
        });
        expect(gateway).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(gateway.mock.calls[0]?.[1]?.body))).toEqual({
          reversalIds: [reversalId],
        });
      });
    });

    async function openBatch(): Promise<string[]> {
      gateway.mockResolvedValueOnce(
        Response.json({
          ...owner,
          items: [waiting, missing, posted, evaluated, { ...evaluated, reversal: pending }],
        }),
      );
      const read = await submitPurchaseReversalLookups(reversalBatch(ids.join('\r\n') + '\r\n'));
      if (read.kind !== 'batch' || !read.references) throw new Error('Expected private batch');
      expect(read.items).toStrictEqual([
        { kind: 'pending', hasGrant: true },
        { kind: 'missing' },
        found,
        { kind: 'unposted', reversal },
        { kind: 'pending', hasGrant: false },
      ]);
      expect(new Set(read.references).size).toBe(ids.length);
      for (const ref of read.references) {
        const body = Buffer.from(ref.split('.')[0] ?? '', 'base64url').toString('utf8');
        expect(JSON.parse(body)).toEqual({ sealed: expect.any(String), exp: expect.any(Number) });
      }
      return read.references;
    }

    describe('purchase details from settled evidence', () => {
      const grantedAt = '2026-04-04T10:00:00.000Z';
      const detail = {
        ...owner,
        reversal,
        totalPoints: 23,
        grossPoints: 16,
        outstandingRuleCount: 1,
        outstandingPoints: 8,
        reservationShortfallPoints: 0,
        reservationExcessPoints: 0,
        grants: posted.grants.map(({ grantId: id, points, compensationPoints }) => ({
          ...owner,
          id,
          points,
          grantedAt,
          triggerEvent: 'ORDER_COMPLETED',
          matchesEvaluation: true,
          matchesReservationPoints: true,
          reservedPoints: points,
          compensationPoints,
        })),
      };
      const item = { grantId: grant.grantId, detail };
      const result = {
        kind: 'found',
        reversal,
        outstandingRuleCount: 1,
        outstandingPoints: 8,
        totals: breakdownTotals,
        grants: [totals, partial].map((line, index) => ({
          points: posted.grants[index]!.points,
          grantedAt,
          matchesEvaluation: true,
          matchesReservationPoints: true,
          reservedPoints: posted.grants[index]!.points,
          line,
        })),
      };
      const otherId = 'RWD_' + '6'.repeat(26);
      const other = { ...posted, grantId: otherId, grants: [{ ...grant, grantId: otherId }] };
      const another = {
        grantId: otherId,
        detail: { ...detail, grossPoints: 5, grants: [{ ...detail.grants[0]!, id: otherId }] },
      };

      async function fromSingle(): Promise<string> {
        gateway.mockResolvedValueOnce(Response.json(match));
        const read = await submitPurchaseReversalLookup(reversalForm());
        if (read.kind !== 'found') throw new Error('Expected settled reversal');
        return read.detailRef;
      }

      async function fromBatch(
        items: (typeof posted | typeof waiting | typeof missing)[],
      ): Promise<string[]> {
        gateway.mockResolvedValueOnce(Response.json({ ...owner, items }));
        const read = await submitPurchaseReversalLookups(
          reversalBatch(ids.slice(0, items.length).join('\n')),
        );
        if (read.kind !== 'batch') throw new Error('Expected reversal batch');
        return read.items.flatMap((row) => (row.kind === 'found' ? [row.detailRef] : []));
      }

      describe('statement for a matched posted refund', () => {
        function readStatement(form: FormData): Promise<PurchaseReversalStatementActionResult> {
          return submitPurchaseReversalDetails(form, 'statement');
        }

        const awards = detail.grants.map(({ id, points, triggerEvent, grantedAt }) => ({
          ...owner,
          id,
          points,
          triggerEvent,
          grantedAt,
          sourceReference: orderId,
        }));
        const history = {
          balance: { ...owner, totalPoints: 23 },
          purchaseSummary: { ...owner, triggerEvent: 'ORDER_COMPLETED' },
          rewards: awards,
        };
        const confirmed = { ...owner, items: [item] };

        function respond(...reads: unknown[]): void {
          for (const read of reads) gateway.mockResolvedValueOnce(Response.json(read));
        }

        it('reads only the selected purchase, rechecking late offsets without another reversal', async () => {
          const form = reversalDetails([await fromSingle()]);
          gateway.mockClear();
          respond(confirmed, history, {
            ...breakdownFixture,
            statement: { ...breakdown, lines: [secondLine, firstLine] },
          });
          await expect(readStatement(form)).resolves.toStrictEqual({
            kind: 'found',
            totals: breakdownTotals,
          });
          const settled = {
            ...detail,
            reversal: { status: 'APPLIED', hasPendingCase: false },
            totalPoints: 0,
            grants: [detail.grants[0], { ...detail.grants[1], compensationPoints: -11 }],
          };
          const offset = { ...breakdownTotals, compensationPoints: '-16', netPoints: '0' };
          respond(
            { ...owner, items: [{ ...item, detail: settled }] },
            { ...history, balance: { ...owner, totalPoints: 0 } },
            {
              ...breakdownFixture,
              statement: {
                ...offset,
                lines: [firstLine, { ...secondLine, compensationPoints: '-11', netPoints: '0' }],
              },
            },
          );
          await expect(readStatement(form)).resolves.toStrictEqual({
            kind: 'found',
            totals: offset,
          });
          const reads = [
            [
              'POST',
              '/purchase/reversals/details?includeReservedPoints=true',
              { reversalIds: [reversalId] },
            ],
            ['GET', '?limit=100&triggerEvent=ORDER_COMPLETED', undefined],
            ['POST', '/purchase/breakdown', { orderId, includeLineRefs: true }],
          ];
          expect(
            gateway.mock.calls.map(([url, init]) => {
              const headers = new Headers(init?.headers);
              expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
              expect(headers.get('x-organization-id')).toBe(owner.organizationId);
              expect(headers.has('idempotency-key')).toBe(false);
              expect(init?.cache).toBe('no-store');
              return [
                init?.method ?? 'GET',
                String(url).replace('http://gateway.test:3000/v1/rewards/me', ''),
                init?.body && JSON.parse(String(init.body)),
              ];
            }),
          ).toEqual([...reads, ...reads]);
        });

        it('does not infer a point deduction from an applied refund before an offset is recorded', async () => {
          respond({
            ...match,
            grants: match.grants.map((award) => ({ ...award, compensationPoints: null })),
          });
          const read = await submitPurchaseReversalLookup(reversalForm());
          if (read.kind !== 'found') throw new Error('Expected posted purchase');
          const withoutOffsets = {
            ...detail,
            grants: detail.grants.map((award) => ({ ...award, compensationPoints: null })),
          };
          const intact = { originalPoints: '16', compensationPoints: '0', netPoints: '16' };
          respond({ ...owner, items: [{ ...item, detail: withoutOffsets }] }, history, {
            ...breakdownFixture,
            statement: {
              ...intact,
              lines: breakdown.lines.map((line) => ({
                ...line,
                compensationPoints: '0',
                netPoints: line.originalPoints,
              })),
            },
          });
          await expect(readStatement(reversalDetails([read.detailRef]))).resolves.toStrictEqual({
            kind: 'found',
            totals: intact,
          });
        });

        it('stops before the statement on missing, unposted, foreign or mismatched grants', async () => {
          const form = reversalDetails([await fromSingle()]);
          gateway.mockClear();
          respond({ ...owner, items: [missing] });
          await expect(readStatement(form)).resolves.toEqual({ kind: 'missing' });
          for (const row of [
            waiting,
            evaluated,
            another,
            {
              ...item,
              detail: { ...detail, userId: 'USR-B' },
            },
            {
              ...item,
              detail: {
                ...detail,
                grants: [detail.grants[0], { ...detail.grants[1], matchesEvaluation: false }],
              },
            },
          ]) {
            respond({ ...owner, items: [row] });
            await expect(readStatement(form)).resolves.toEqual({
              kind: 'unavailable',
            });
          }
          expect(
            gateway.mock.calls.every(([url]) => String(url).includes('/reversals/details?')),
          ).toBe(true);
          for (const rewards of [
            [],
            [awards[0]],
            [...awards, awards[0]],
            [awards[0], { ...awards[1], sourceReference: 'ORD_' + '2'.repeat(26) }],
            [awards[0], { ...awards[1], id: otherId }],
            [awards[0], { ...awards[1], organizationId: 'ORG-B' }],
            [awards[0], { ...awards[1], userId: 'USR-B' }],
          ]) {
            respond(confirmed, { ...history, rewards });
            await expect(readStatement(form)).resolves.toEqual({
              kind: 'unavailable',
            });
          }
          expect(gateway.mock.calls.some(([url]) => String(url).includes('/breakdown'))).toBe(
            false,
          );
        });

        it('refuses inconsistent offsets even when the totals agree, missing statements and outages', async () => {
          const form = reversalDetails([await fromSingle()]);
          respond(confirmed, history, {
            ...breakdownFixture,
            statement: {
              ...breakdown,
              lines: [
                { ...firstLine, compensationPoints: '-4', netPoints: '1' },
                { ...secondLine, compensationPoints: '-3', netPoints: '8' },
              ],
            },
          });
          await expect(readStatement(form)).resolves.toEqual({
            kind: 'unavailable',
          });
          respond(confirmed, history, { ...breakdownFixture, statement: null });
          await expect(readStatement(form)).resolves.toEqual({ kind: 'missing' });
          for (const prefix of [[], [confirmed], [confirmed, history]]) {
            gateway.mockClear();
            respond(...prefix);
            gateway.mockResolvedValueOnce(Response.json({}, { status: 503 }));
            await expect(readStatement(form)).resolves.toEqual({
              kind: 'unavailable',
            });
            expect(gateway).toHaveBeenCalledTimes(prefix.length + 1);
          }
          respond(confirmed, history);
          gateway.mockResolvedValueOnce(Response.json({}, { status: 403 }));
          await expect(readStatement(form)).resolves.toEqual({
            kind: 'unavailable',
          });
          respond(confirmed, history);
          gateway.mockResolvedValueOnce(
            Response.json({ code: 'FORBIDDEN', message: orderId }, { status: 403 }),
          );
          await expect(readStatement(form)).resolves.toEqual({
            kind: 'forbidden',
          });
        });

        it('rejects forged fields, switched sessions and disabled reads before contacting the gateway', async () => {
          const ref = await fromSingle();
          gateway.mockClear();
          jest.mocked(currentSession).mockResolvedValueOnce(null);
          jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
          await expect(readStatement(reversalDetails([ref]))).resolves.toEqual({
            kind: 'REFUSED',
            reason: 'NO_SESSION',
          });
          const auditor = member('ORG-A', ['AUDITOR', 'DRIVER']);
          jest.mocked(currentSession).mockResolvedValueOnce(auditor);
          await expect(readStatement(reversalDetails([ref], auditor))).resolves.toEqual({
            kind: 'forbidden',
          });
          for (const session of [
            member('ORG-B'),
            { ...member(), csrfToken: 'changed-login' },
            {
              ...member(),
              accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
                sub: 'subject',
                rasta_uid: 'USR-B',
              }),
            },
          ]) {
            jest.mocked(currentSession).mockResolvedValueOnce(session);
            await expect(readStatement(reversalDetails([ref], session))).resolves.toEqual({
              kind: 'invalid',
            });
          }
          for (const key of [CSRF_FIELD, SUBMISSION_FIELD]) {
            const form = reversalDetails([ref]);
            form.set(key, 'invalid');
            await expect(readStatement(form)).resolves.toEqual({
              kind: 'forbidden',
            });
          }
          for (const [field, value] of [
            ['orderId', orderId],
            ['reversalDetailRef', ref],
            ['statementContinuation', ref],
          ] as const) {
            const form = reversalDetails([ref]);
            form.append(field, value);
            await expect(readStatement(form)).resolves.toEqual({
              kind: 'invalid',
            });
          }
          await expect(readStatement(reversalDetails([ref + 'x']))).resolves.toEqual({
            kind: 'invalid',
          });
          const paged = reversalDetails([ref]);
          paged.append('statementContinuation', ref);
          await expect(submitPurchaseReversalDetails(paged)).resolves.toEqual({ kind: 'invalid' });
          paged.append('statementContinuation', ref);
          await expect(readStatement(paged)).resolves.toEqual({ kind: 'invalid' });
          await expect(
            Reflect.apply(submitPurchaseReversalDetails, undefined, [
              reversalDetails([ref]),
              'unknown',
            ]),
          ).resolves.toEqual({ kind: 'invalid' });
          delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
          await expect(readStatement(reversalDetails([ref]))).resolves.toEqual({
            kind: 'forbidden',
          });
          expect(gateway).not.toHaveBeenCalled();
        });

        it('binds a private history continuation to one selected refund, even for shared awards', async () => {
          const refs = await fromBatch([posted, waiting, posted]);
          const form = reversalDetails([refs[1]!]);
          gateway.mockClear();
          respond(confirmed);
          let cursor = '';
          for (let page = 0; page < 10; page++) {
            const rewards = Array.from({ length: 100 }, (_, index) => {
              const key = String(1000 + page * 100 + index).padStart(26, '0');
              return { ...awards[0], id: 'RWD_' + key, sourceReference: 'ORD_' + key };
            });
            cursor = rewards.at(-1)!.id;
            respond({ ...history, rewards, nextCursor: cursor });
          }
          const next = await readStatement(form);
          if (next.kind !== 'more') throw new Error(next.kind);
          expect(next).toEqual({ kind: 'more', recheckRef: expect.any(String) });
          expect(JSON.parse(String(gateway.mock.calls[0]![1]?.body))).toEqual({
            reversalIds: [ids[2]],
          });
          gateway.mockClear();
          const switched = reversalDetails([refs[0]!]);
          switched.set('statementContinuation', next.recheckRef);
          await expect(readStatement(switched)).resolves.toEqual({
            kind: 'invalid',
          });
          expect(gateway).not.toHaveBeenCalled();
          form.set('statementContinuation', next.recheckRef);
          respond(confirmed, history, breakdownFixture);
          await expect(readStatement(form)).resolves.toStrictEqual({
            kind: 'found',
            totals: breakdownTotals,
          });
          expect(String(gateway.mock.calls[1]![0])).toContain('&cursor=' + cursor);
        });
      });

      it('retries the same private read, keeps unknown positions and counts shared awards once', async () => {
        delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
        const refs = await fromBatch([posted, waiting, other, missing, posted]);
        expect(new Set(refs).size).toBe(3);
        for (const ref of refs) {
          expect(
            JSON.parse(Buffer.from(ref.split('.')[0]!, 'base64url').toString('utf8')),
          ).toStrictEqual({ sealed: expect.any(String), exp: expect.any(Number) });
        }
        const form = reversalDetails(refs);
        gateway
          .mockClear()
          .mockResolvedValueOnce(Response.json({ reversalId }, { status: 503 }))
          .mockResolvedValueOnce(Response.json({ ...owner, items: [item, missing, item] }))
          .mockResolvedValueOnce(Response.json({ ...owner, items: [missing, missing, missing] }));
        await expect(submitPurchaseReversalDetails(form)).resolves.toStrictEqual({
          kind: 'unavailable',
        });
        await expect(submitPurchaseReversalDetails(form)).resolves.toStrictEqual({
          kind: 'batch',
          balance: 23,
          items: [result, { kind: 'missing' }, { kind: 'same', index: 0 }],
        });
        await expect(submitPurchaseReversalDetails(form)).resolves.toStrictEqual({
          kind: 'batch',
          items: Array(3).fill({ kind: 'missing' }),
        });
        expect(gateway).toHaveBeenCalledTimes(3);
        for (const [url, init] of gateway.mock.calls) {
          expect(String(url)).toBe(
            'http://gateway.test:3000/v1/rewards/me/purchase/reversals/details?includeReservedPoints=true',
          );
          expect(init).toMatchObject({ method: 'POST', cache: 'no-store' });
          expect(JSON.parse(String(init?.body))).toStrictEqual({
            reversalIds: [ids[0], ids[2], ids[4]],
          });
          const headers = new Headers(init?.headers);
          expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
          expect(headers.get('x-organization-id')).toBe(owner.organizationId);
          expect(headers.has('idempotency-key')).toBe(false);
        }
      });

      it('uses only fresh offsets and balances for the signed original grants', async () => {
        const form = reversalDetails([await fromSingle()]);
        const latest = { status: 'APPLIED', hasPendingCase: false };
        const fresh = {
          ...detail,
          reversal: latest,
          totalPoints: 0,
          grants: [detail.grants[0], { ...detail.grants[1], compensationPoints: -11 }],
        };
        gateway.mockResolvedValueOnce(
          Response.json({ ...owner, items: [{ ...item, detail: fresh }] }),
        );
        await expect(submitPurchaseReversalDetails(form)).resolves.toStrictEqual({
          kind: 'batch',
          balance: 0,
          items: [
            {
              ...result,
              reversal: latest,
              totals: { originalPoints: '16', compensationPoints: '-16', netPoints: '0' },
              grants: [
                result.grants[0],
                {
                  ...result.grants[1],
                  line: { originalPoints: '11', compensationPoints: '-11', netPoints: '0' },
                },
              ],
            },
          ],
        });
        expect(JSON.parse(String(gateway.mock.calls[1]![1]?.body))).toEqual({
          reversalIds: [reversalId],
        });
      });

      it('does not infer a deduction or a reserved quantity from an applied case', async () => {
        gateway.mockResolvedValueOnce(
          Response.json({ ...match, grants: [grant, { ...sibling, compensationPoints: null }] }),
        );
        const read = await submitPurchaseReversalLookup(reversalForm());
        if (read.kind !== 'found') throw new Error('Expected settled reversal');
        const withoutAmounts = {
          ...detail,
          outstandingPoints: undefined,
          reservationShortfallPoints: undefined,
          reservationExcessPoints: undefined,
          grants: [
            detail.grants[0],
            {
              ...detail.grants[1],
              reservedPoints: undefined,
              compensationPoints: null,
            },
          ],
        };
        gateway.mockResolvedValueOnce(
          Response.json({ ...owner, items: [{ ...item, detail: withoutAmounts }] }),
        );
        await expect(
          submitPurchaseReversalDetails(reversalDetails([read.detailRef])),
        ).resolves.toStrictEqual({
          kind: 'batch',
          balance: 23,
          items: [
            {
              ...result,
              outstandingPoints: undefined,
              totals: { originalPoints: '16', compensationPoints: '-5', netPoints: '11' },
              grants: [
                result.grants[0],
                {
                  ...result.grants[1],
                  reservedPoints: undefined,
                  line: { originalPoints: '11', compensationPoints: null, netPoints: '11' },
                },
              ],
            },
          ],
        });
      });

      it('rejects mismatched positions, anchors, balances and conflicting sibling detail atomically', async () => {
        const form = reversalDetails(await fromBatch([posted, other, posted]));
        for (const items of [
          [another, item, item],
          [item, another],
          [item, { ...another, detail }, item],
          [item, { ...another, detail: { ...another.detail, totalPoints: 24 } }, item],
          [item, another, { ...item, detail: { ...detail, outstandingPoints: 7 } }],
          [item, { ...missing, detail }, item],
        ]) {
          gateway.mockResolvedValueOnce(Response.json({ ...owner, items }));
          await expect(submitPurchaseReversalDetails(form)).resolves.toStrictEqual({
            kind: 'unavailable',
          });
        }
        gateway.mockResolvedValueOnce(Response.json({ ...owner, items: [item, another, item] }));
        await expect(submitPurchaseReversalDetails(form)).resolves.toMatchObject({
          kind: 'batch',
          balance: 23,
          items: [result, { kind: 'found', totals }, { kind: 'same', index: 0 }],
        });
      });

      it('discards foreign, malformed or unconfirmed evidence at every level', async () => {
        const form = reversalDetails([await fromSingle()]);
        for (const foreign of [{ organizationId: 'ORG-B' }, { userId: 'USR-B' }]) {
          for (const response of [
            { ...owner, ...foreign, items: [item] },
            { ...owner, items: [{ ...item, detail: { ...detail, ...foreign } }] },
            {
              ...owner,
              items: [
                {
                  ...item,
                  detail: {
                    ...detail,
                    grants: [detail.grants[0], { ...detail.grants[1], ...foreign }],
                  },
                },
              ],
            },
          ]) {
            gateway.mockResolvedValueOnce(Response.json(response));
            await expect(submitPurchaseReversalDetails(form)).resolves.toStrictEqual({
              kind: 'unavailable',
            });
          }
        }
        for (const change of [
          { reversal: pending },
          { reversal: undefined },
          { grossPoints: 17 },
          { outstandingRuleCount: undefined },
          { outstandingPoints: 0 },
          { reservationExcessPoints: 1 },
          { orderId },
          { grants: detail.grants.slice().reverse() },
          {
            grossPoints: 17,
            grants: [detail.grants[0], { ...detail.grants[1], points: 12, reservedPoints: 12 }],
          },
          ...[
            { id: otherId },
            { id: grant.grantId },
            { compensationPoints: -12 },
            { compensationPoints: 0 },
            { compensationPoints: undefined },
            { matchesReservationPoints: false },
            { reservedPoints: 8 },
            { matchesEvaluation: false },
            { triggerEvent: 'POLICY_ISSUED' },
          ].map((patch) => ({ grants: [detail.grants[0], { ...detail.grants[1], ...patch }] })),
        ]) {
          gateway.mockResolvedValueOnce(
            Response.json({ ...owner, items: [{ ...item, detail: { ...detail, ...change } }] }),
          );
          await expect(submitPurchaseReversalDetails(form)).resolves.toStrictEqual({
            kind: 'unavailable',
          });
        }
        for (const [status, code] of [
          [401, 'UNAUTHENTICATED'],
          [403, 'FORBIDDEN'],
          [404, 'NOT_FOUND'],
        ] as const) {
          gateway.mockResolvedValueOnce(Response.json({ code, message: reversalId }, { status }));
          await expect(submitPurchaseReversalDetails(form)).resolves.toStrictEqual({
            kind: 'forbidden',
          });
          gateway.mockResolvedValueOnce(Response.json({ message: reversalId }, { status }));
          await expect(submitPurchaseReversalDetails(form)).resolves.toStrictEqual({
            kind: 'unavailable',
          });
        }
      });

      it('requires current form proofs and unique, unexpired references from one owner and lookup', async () => {
        const refs = await fromBatch([posted, other]);
        const single = await fromSingle();
        const selection = await openBatch();
        gateway.mockClear();
        for (const values of [
          [],
          [reversalId],
          [grant.grantId],
          [selection[2]!],
          [single + 'x'],
          [single, single],
          [refs[0]!, single],
          [...refs, ...refs, ...refs],
        ]) {
          await expect(
            submitPurchaseReversalDetails(reversalDetails(values)),
          ).resolves.toStrictEqual({ kind: 'invalid' });
        }
        await expect(submitPurchaseReversalLookups(reversalBatch(refs))).resolves.toEqual({
          kind: 'invalid',
        });
        for (const key of [
          'organizationId',
          'userId',
          'grantId',
          'reversalIds',
          'reversalRef',
          'includeReservedPoints',
        ]) {
          const form = reversalDetails(refs);
          form.append(key, single);
          await expect(submitPurchaseReversalDetails(form)).resolves.toStrictEqual({
            kind: 'invalid',
          });
        }
        for (const session of [
          member('ORG-B'),
          { ...member(), csrfToken: 'new-login' },
          { ...member(), issuedAt: member().issuedAt + 1 },
          {
            ...member(),
            accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
              sub: 'subject',
              rasta_uid: 'USR-B',
            }),
          },
        ]) {
          jest.mocked(currentSession).mockResolvedValueOnce(session);
          await expect(
            submitPurchaseReversalDetails(reversalDetails(refs, session)),
          ).resolves.toEqual({ kind: 'invalid' });
        }
        for (const key of [CSRF_FIELD, SUBMISSION_FIELD]) {
          const form = reversalDetails(refs);
          form.append(key, String(form.get(key)));
          await expect(submitPurchaseReversalDetails(form)).resolves.toEqual({ kind: 'forbidden' });
          form.set(key, 'invalid');
          await expect(submitPurchaseReversalDetails(form)).resolves.toEqual({ kind: 'forbidden' });
          form.delete(key);
          await expect(submitPurchaseReversalDetails(form)).resolves.toEqual({ kind: 'forbidden' });
        }
        jest.mocked(currentSession).mockResolvedValueOnce(null);
        jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
        await expect(submitPurchaseReversalDetails(reversalDetails(refs))).resolves.toEqual({
          kind: 'REFUSED',
          reason: 'NO_SESSION',
        });
        const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60 * 1000);
        try {
          await expect(submitPurchaseReversalDetails(reversalDetails(refs))).resolves.toEqual({
            kind: 'invalid',
          });
        } finally {
          later.mockRestore();
        }
        expect(gateway).not.toHaveBeenCalled();
      });
    });

    it('rechecks only selected positions in request order without IDs or previous totals', async () => {
      delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
      const refs = await openBatch();
      const retry = reversalBatch([refs[2]!, refs[0]!]);
      gateway
        .mockResolvedValueOnce(Response.json({ reversalId }, { status: 503 }))
        .mockResolvedValueOnce(Response.json({ ...owner, items: [missing, posted] }));
      await expect(submitPurchaseReversalLookups(retry)).resolves.toStrictEqual({
        kind: 'unavailable',
      });
      await expect(submitPurchaseReversalLookups(retry)).resolves.toStrictEqual({
        kind: 'batch',
        items: [{ kind: 'missing' }, found],
      });
      expect(gateway).toHaveBeenCalledTimes(3);
      for (const [index, [url, init]] of gateway.mock.calls.entries()) {
        expect(String(url)).toBe(
          'http://gateway.test:3000/v1/rewards/me/purchase/reversals/lookups?includeUnposted=true&includePending=true',
        );
        expect(init).toMatchObject({ method: 'POST', cache: 'no-store' });
        expect(JSON.parse(String(init?.body))).toStrictEqual({
          reversalIds: index ? [ids[2], ids[0]] : ids,
        });
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
        expect(headers.get('x-organization-id')).toBe(owner.organizationId);
        expect(headers.has('idempotency-key')).toBe(false);
      }
    });

    it('withholds the entire selection on foreign, partial, excessive or unsafe snapshots', async () => {
      const form = reversalBatch((await openBatch()).slice(0, 2));
      const valid = { ...owner, items: [posted, waiting] };
      for (const response of [
        { ...valid, organizationId: 'ORG-B' },
        { ...valid, userId: 'USR-B' },
        { ...valid, reversalIds: ids },
        { ...owner, items: [posted] },
        { ...owner, items: [posted, waiting, missing] },
        ...[
          { ...waiting, grants: [grant] },
          { ...waiting, points: 5 },
          { ...missing, reversalId },
          { ...posted, grants: [grant, grant] },
          { ...posted, grants: [{ ...grant, compensationPoints: -6 }] },
        ].map((item) => ({ ...owner, items: [posted, item] })),
      ]) {
        gateway.mockResolvedValueOnce(Response.json(response));
        await expect(submitPurchaseReversalLookups(form)).resolves.toStrictEqual({
          kind: 'unavailable',
        });
      }
    });

    it('drops all handles when access is denied and retains only sealed handles on a first outage', async () => {
      gateway.mockResolvedValueOnce(Response.json({ reversalId }, { status: 503 }));
      const read = await submitPurchaseReversalLookups(reversalBatch(reversalId));
      expect(read).toStrictEqual({ kind: 'unavailable', references: [expect.any(String)] });
      if (read.kind !== 'unavailable' || !read.references)
        throw new Error('Expected private retry');
      expect(JSON.stringify(read)).not.toContain(reversalId);
      for (const [status, code] of [
        [401, 'UNAUTHENTICATED'],
        [403, 'FORBIDDEN'],
        [404, 'NOT_FOUND'],
      ] as const) {
        for (const input of [reversalId, read.references]) {
          gateway.mockResolvedValueOnce(Response.json({ code, message: reversalId }, { status }));
          await expect(submitPurchaseReversalLookups(reversalBatch(input))).resolves.toStrictEqual({
            kind: 'forbidden',
          });
        }
      }
    });

    it('rejects invalid IDs, mixed forms, duplicate, foreign, altered and expired selections before I/O', async () => {
      const refs = await openBatch();
      const other = await openBatch();
      gateway.mockClear();
      for (const input of [
        '',
        orderId,
        reversalId.toLowerCase(),
        ' ' + reversalId,
        ids.join('\n') + '\nSRV_' + '6'.repeat(26),
        reversalId + '\n' + reversalId,
        ids.join('\n\n'),
        [],
        [reversalId],
        [refs[0]! + 'x'],
        [refs[0]!, refs[0]!],
        [refs[0]!, other[1]!],
        [...refs, other[1]!],
        [startUnpostedRefunds(member())!],
      ]) {
        await expect(submitPurchaseReversalLookups(reversalBatch(input))).resolves.toEqual({
          kind: 'invalid',
        });
      }
      for (const field of [
        'reversalIds',
        'reversalRef',
        'organizationId',
        'userId',
        'includePending',
        'includeUnposted',
        'grants',
      ]) {
        const form = reversalBatch(reversalId);
        form.append(field, refs[0]!);
        await expect(submitPurchaseReversalLookups(form)).resolves.toEqual({ kind: 'invalid' });
      }
      for (const session of [
        member('ORG-B'),
        { ...member(), csrfToken: 'new-login' },
        { ...member(), issuedAt: member().issuedAt + 1 },
        {
          ...member(),
          accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
            sub: 'subject',
            rasta_uid: 'USR-B',
          }),
        },
      ]) {
        jest.mocked(currentSession).mockResolvedValueOnce(session);
        await expect(submitPurchaseReversalLookups(reversalBatch(refs, session))).resolves.toEqual({
          kind: 'invalid',
        });
      }
      const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60 * 1000);
      try {
        await expect(submitPurchaseReversalLookups(reversalBatch(refs))).resolves.toEqual({
          kind: 'invalid',
        });
      } finally {
        later.mockRestore();
      }
      expect(gateway).not.toHaveBeenCalled();
    });

    it('requires a current session and one valid CSRF and submission proof on every read', async () => {
      const refs = await openBatch();
      gateway.mockClear();
      for (const input of [reversalId, refs]) {
        jest.mocked(currentSession).mockResolvedValueOnce(null);
        jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
        await expect(submitPurchaseReversalLookups(reversalBatch(input))).resolves.toEqual({
          kind: 'REFUSED',
          reason: 'NO_SESSION',
        });
        for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
          const form = reversalBatch(input);
          form.append(field, String(form.get(field)));
          await expect(submitPurchaseReversalLookups(form)).resolves.toEqual({ kind: 'forbidden' });
          form.set(field, 'wrong');
          await expect(submitPurchaseReversalLookups(form)).resolves.toEqual({ kind: 'forbidden' });
          form.delete(field);
          await expect(submitPurchaseReversalLookups(form)).resolves.toEqual({ kind: 'forbidden' });
        }
      }
      expect(gateway).not.toHaveBeenCalled();
    });
  });

  it('requires a current session and one valid CSRF and submission proof from this tenant', async () => {
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
    await expect(submitPurchaseReversalLookup(reversalForm())).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'NO_SESSION',
    });
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
      const form = reversalForm();
      form.append(field, String(form.get(field)));
      await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({ kind: 'forbidden' });
      form.set(field, 'wrong');
      await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({ kind: 'forbidden' });
      form.delete(field);
      await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({ kind: 'forbidden' });
    }
    for (const other of [
      member('ORG-B'),
      { ...member(), subject: 'another-subject' },
      { ...member(), csrfToken: 'another-login' },
    ]) {
      const stale = reversalForm(other);
      stale.set(CSRF_FIELD, member().csrfToken);
      await expect(submitPurchaseReversalLookup(stale)).resolves.toEqual({ kind: 'forbidden' });
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    'SYSTEM_ADMIN',
    'UNION_ADMIN',
    'ORGANIZATION_ADMIN',
    'FLEET_MANAGER',
    'OPERATOR',
    'DRIVER',
  ])('allows %s to look up their own reversal', async (role) => {
    const session =
      role === 'SYSTEM_ADMIN'
        ? {
            ...member(),
            accessToken: actingAccessToken('ORG-A', ['SUPPLIER'], {
              sub: 'subject',
              rasta_uid: owner.userId,
              realm_access: { roles: [role] },
            }),
          }
        : member('ORG-A', [role]);
    expect(startUnpostedRefunds(session)).toEqual(expect.any(String));
    jest.mocked(currentSession).mockResolvedValueOnce(session);
    gateway.mockResolvedValueOnce(Response.json(match));
    expect(purchaseReversalLookupEnabled(session)).toBe(true);
    await expect(submitPurchaseReversalLookup(reversalForm(session))).resolves.toMatchObject({
      kind: 'found',
      detailRef: expect.any(String),
      totals: breakdownTotals,
    });
    jest.mocked(currentSession).mockResolvedValueOnce(session);
    gateway.mockResolvedValueOnce(Response.json({ ...owner, items: [{ grantId: null }] }));
    await expect(
      submitPurchaseReversalLookups(reversalBatch(reversalId, session)),
    ).resolves.toMatchObject({
      kind: 'batch',
      items: [{ kind: 'missing' }],
    });
  });

  it('rejects ambiguous forms, invalid IDs and attempts to supply ownership or compensation', async () => {
    for (const reference of [
      '',
      orderId,
      reversalId.toLowerCase(),
      reversalId + '0',
      ' ' + reversalId,
      'SRV_' + 'I'.repeat(26),
    ]) {
      await expect(
        submitPurchaseReversalLookup(reversalForm(member(), reference)),
      ).resolves.toEqual({
        kind: 'invalid',
      });
    }
    for (const field of [
      'reversalId',
      'userId',
      'organizationId',
      'compensationPoints',
      'includeUnposted',
      'includePending',
      'evaluation',
      'reversal',
      'grantId',
      'grants',
    ]) {
      const form = reversalForm();
      form.append(field, field.startsWith('include') ? 'true' : reversalId);
      await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({ kind: 'invalid' });
    }
    const form = reversalForm();
    form.delete('reversalId');
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({ kind: 'invalid' });
    form.set('reversalId', new Blob([reversalId]));
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({ kind: 'invalid' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('retries the authenticated private POST and returns one snapshot for either sibling case', async () => {
    delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
    const session = member();
    const form = reversalForm(session);
    const otherReference = 'SRV_' + '5'.repeat(26);
    gateway
      .mockResolvedValueOnce(Response.json({ reversalId }, { status: 503 }))
      .mockResolvedValueOnce(Response.json(match))
      .mockResolvedValueOnce(Response.json(match));
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({ kind: 'unavailable' });
    const expected = {
      kind: 'found',
      detailRef: expect.any(String),
      reversal,
      totals: breakdownTotals,
      lines: [totals, partial],
    };
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual(expected);
    await expect(
      submitPurchaseReversalLookup(reversalForm(session, otherReference)),
    ).resolves.toEqual(expected);
    expect(gateway).toHaveBeenCalledTimes(3);
    const references = [reversalId, reversalId, otherReference];
    for (const [index, [url, init]] of gateway.mock.calls.entries()) {
      expect(String(url)).toBe(
        'http://gateway.test:3000/v1/rewards/me/purchase/reversals/lookup?includeUnposted=true&includePending=true',
      );
      expect(init?.method).toBe('POST');
      expect(init?.cache).toBe('no-store');
      expect(JSON.parse(String(init?.body))).toEqual({ reversalId: references[index] });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
      expect(headers.get('x-organization-id')).toBe(session.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
  });

  it('keeps pending evidence separate from an applied sibling until this reference applies', async () => {
    const form = reversalForm();
    const other = reversalForm(member(), 'SRV_' + '5'.repeat(26));
    const applied = { status: 'APPLIED', hasPendingCase: false };
    gateway
      .mockResolvedValueOnce(Response.json(pendingUnposted))
      .mockResolvedValueOnce(Response.json(match))
      .mockResolvedValueOnce(Response.json(pendingPosted))
      .mockResolvedValueOnce(new Response('{"grantId":'))
      .mockResolvedValueOnce(Response.json({ ...match, reversal: applied }));

    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({
      kind: 'pending',
      hasGrant: false,
    });
    await expect(submitPurchaseReversalLookup(other)).resolves.toEqual({
      kind: 'found',
      detailRef: expect.any(String),
      reversal,
      totals: breakdownTotals,
      lines: [totals, partial],
    });
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({
      kind: 'pending',
      hasGrant: true,
    });
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({ kind: 'unavailable' });
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({
      kind: 'found',
      receiptHandle: expect.any(String),
      detailRef: expect.any(String),
      reversal: applied,
      totals: breakdownTotals,
      lines: [totals, partial],
    });
  });

  it.each([
    ...[pendingUnposted, pendingPosted].flatMap((response) => [
      { ...response, organizationId: 'ORG-B' },
      { ...response, userId: 'USR-B' },
      { ...response, reversal: { ...pending, hasPendingCase: false } },
      { ...response, reversal: { ...pending, compensationPoints: -2 } },
      { ...response, grants: [grant] },
      { ...response, points: 5 },
      { ...response, reversalId },
    ]),
    { ...pendingPosted, evaluation: 'EVALUATED' },
    { ...pendingPosted, grantId: 'wrong' },
    { ...pendingPosted, reversal },
  ])('withholds foreign, mixed or incomplete pending replies %#', async (response) => {
    gateway.mockResolvedValueOnce(Response.json(response));
    await expect(submitPurchaseReversalLookup(reversalForm())).resolves.toEqual({
      kind: 'unavailable',
    });
  });

  it('distinguishes unknown, evaluated and posted evidence on private rechecks of one reference', async () => {
    const form = reversalForm();
    const applied = { status: 'APPLIED', hasPendingCase: false };
    gateway
      .mockResolvedValueOnce(Response.json({ ...owner, grantId: null }))
      .mockResolvedValueOnce(Response.json(unposted))
      .mockResolvedValueOnce(Response.json({ reversalId }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...unposted, reversal: applied }))
      .mockResolvedValueOnce(Response.json({ ...match, reversal: applied }));

    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({ kind: 'missing' });
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({
      kind: 'unposted',
      reversal,
    });
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({ kind: 'unavailable' });
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({
      kind: 'unposted',
      reversal: applied,
    });
    await expect(submitPurchaseReversalLookup(form)).resolves.toEqual({
      kind: 'found',
      receiptHandle: expect.any(String),
      detailRef: expect.any(String),
      reversal: applied,
      totals: breakdownTotals,
      lines: [totals, partial],
    });
    expect(gateway).toHaveBeenCalledTimes(5);
  });

  it.each([
    { organizationId: 'ORG-B' },
    { userId: 'USR-B' },
    { evaluation: undefined },
    { evaluation: 'NO_RULE' },
    { reversal: undefined },
    { reversal: pending, evaluation: undefined },
    { reversal: { status: 'REJECTED', hasPendingCase: false } },
    { reversal: { ...reversal, hasPendingCase: null } },
    { reversal: { ...reversal, reversalId } },
    { grantId: grant.grantId },
    { grants: [] },
    { grants: [grant] },
    { compensationPoints: -1 },
    { outstandingPoints: 5 },
    { reversalId },
  ])('rejects foreign, incomplete or mixed unposted evidence %#', async (invalid) => {
    gateway.mockResolvedValueOnce(Response.json({ ...unposted, ...invalid }));
    await expect(submitPurchaseReversalLookup(reversalForm())).resolves.toEqual({
      kind: 'unavailable',
    });
  });

  it('counts equal deductions on distinct grants once per grant', async () => {
    const equal = { ...grant, grantId: sibling.grantId };
    gateway.mockResolvedValueOnce(Response.json({ ...match, grants: [grant, equal] }));
    await expect(submitPurchaseReversalLookup(reversalForm())).resolves.toEqual({
      kind: 'found',
      detailRef: expect.any(String),
      reversal,
      totals: { originalPoints: '10', compensationPoints: '-10', netPoints: '0' },
      lines: [totals, totals],
    });
  });

  it('never infers an offset from full settlement coverage, including alongside a recorded offset', async () => {
    const noOffset = { ...grant, compensationPoints: null };
    const unchanged = { originalPoints: '5', compensationPoints: null, netPoints: '5' };
    const applied = { status: 'APPLIED', hasPendingCase: false };
    gateway
      .mockResolvedValueOnce(Response.json({ ...match, reversal: applied, grants: [noOffset] }))
      .mockResolvedValueOnce(
        Response.json({ ...match, reversal: applied, grants: [noOffset, sibling] }),
      );
    await expect(submitPurchaseReversalLookup(reversalForm())).resolves.toEqual({
      kind: 'found',
      receiptHandle: expect.any(String),
      detailRef: expect.any(String),
      reversal: applied,
      totals: unchanged,
      lines: [unchanged],
    });
    await expect(submitPurchaseReversalLookup(reversalForm())).resolves.toEqual({
      kind: 'found',
      receiptHandle: expect.any(String),
      detailRef: expect.any(String),
      reversal: applied,
      totals: { originalPoints: '16', compensationPoints: '-2', netPoints: '14' },
      lines: [unchanged, partial],
    });
  });

  it('treats a foreign or unverified reference as absent and keeps denials private', async () => {
    gateway.mockResolvedValueOnce(Response.json({ ...owner, grantId: null }));
    await expect(submitPurchaseReversalLookup(reversalForm())).resolves.toEqual({
      kind: 'missing',
    });
    for (const [status, code] of [
      [401, 'UNAUTHENTICATED'],
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
    ] as const) {
      gateway.mockResolvedValueOnce(Response.json({ code, message: reversalId }, { status }));
      await expect(submitPurchaseReversalLookup(reversalForm())).resolves.toEqual({
        kind: 'forbidden',
      });
      gateway.mockResolvedValueOnce(Response.json({ ...match, reversalId }, { status }));
      await expect(submitPurchaseReversalLookup(reversalForm())).resolves.toEqual({
        kind: 'unavailable',
      });
    }
  });

  it.each([
    { organizationId: 'ORG-B' },
    { userId: 'USR-B' },
    { grantId: null },
    { grantId: sibling.grantId },
    { evaluation: 'EVALUATED' },
    { reversalId },
    { reversal: { ...reversal, status: 'PENDING' } },
    { reversal: { ...reversal, hasPendingCase: null } },
    { grants: [] },
    { grants: [grant, grant] },
    { grants: [grant, { ...sibling, grantId: 'wrong' }] },
    ...[
      { points: 0 },
      { points: 1_000_001 },
      { points: 1.5 },
      { compensationPoints: undefined },
      { compensationPoints: -6 },
      { compensationPoints: 0 },
      { compensationPoints: 1 },
      { compensationPoints: -0.5 },
      { compensationPoints: '-3' },
      { organizationId: 'ORG-B' },
    ].map((fields) => ({ grants: [{ ...grant, ...fields }, sibling] })),
  ])('withholds the entire result on inconsistent or foreign evidence %#', async (invalid) => {
    gateway.mockResolvedValueOnce(Response.json({ ...match, ...invalid }));
    await expect(submitPurchaseReversalLookup(reversalForm())).resolves.toEqual({
      kind: 'unavailable',
    });
  });
});

describe('personal purchase grant details', () => {
  const grantedAt = '2026-04-04T10:00:00.000Z';
  const base = { ...owner, triggerEvent: 'ORDER_COMPLETED', grantedAt };
  const evaluated = { ...base, matchesEvaluation: true, matchesReservationPoints: false };
  const first = { ...evaluated, id: 'RWD_' + '3'.repeat(26), points: 12, reservedPoints: 10 };
  const sibling = { ...evaluated, id: 'RWD_' + '1'.repeat(26), points: 5, reservedPoints: 7 };
  const other = { ...base, id: 'RWD_' + '2'.repeat(26), points: 9 };
  const shared = {
    ...owner,
    totalPoints: 7,
    grossPoints: 17,
    outstandingRuleCount: 1,
    outstandingPoints: 4,
    reservationShortfallPoints: 2,
    reservationExcessPoints: 2,
    grants: [first, sibling],
  };
  const separate = { ...owner, totalPoints: 7, grossPoints: 9, grants: [other] };
  const firstItem = { grantId: first.id, detail: shared };
  const siblingItem = {
    grantId: sibling.id,
    detail: { ...shared, reversal: { status: 'PENDING', hasPendingCase: true } },
  };
  const otherItem = { grantId: other.id, detail: separate };
  const batch = { ...owner, items: [siblingItem, otherItem, firstItem] };
  const history = {
    balance: { ...owner, totalPoints: 7, lifetimeCreditMinor: '990001' },
    rewards: [
      {
        ...base,
        id: first.id,
        points: 12,
        sourceReference: 'private-one',
        ruleId: 'private-rule-a',
      },
      { ...other, sourceReference: 'private-two', ruleId: 'private-rule-a' },
      {
        ...base,
        id: sibling.id,
        points: 5,
        sourceReference: 'private-one',
        ruleId: 'private-rule-b',
      },
    ],
    purchaseSummary: {
      ...owner,
      triggerEvent: 'ORDER_COMPLETED',
      grossPoints: 26,
      orderCount: 2,
      byRule: [
        { ruleGrantId: other.id, grossPoints: 21, grantCount: 2 },
        { ruleGrantId: sibling.id, grossPoints: 5, grantCount: 1 },
      ],
    },
  };

  beforeEach(() => {
    delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  });

  async function choices(source = history): Promise<[string, string, string]> {
    gateway.mockResolvedValueOnce(Response.json(source));
    const page = await fetchMyRewards(member(), undefined, undefined, 'purchases');
    if (page.kind !== 'OK') throw new Error(page.kind);
    const [a, b, c] =
      page.data.purchaseGroups?.flatMap((purchase) =>
        purchase.grants.map(({ inspectionRef }) => inspectionRef),
      ) ?? [];
    if (!a || !b || !c) throw new Error('Missing inspection reference');
    gateway.mockClear();
    return [b, c, a];
  }

  function detailForm(handles: string[], session = member()): FormData {
    const form = submission(session);
    form.delete('orderId');
    for (const handle of handles) form.append('grantHandle', handle);
    return form;
  }

  describe('owner statements from selected purchase grants', () => {
    const secondOrder = 'ORD_' + '2'.repeat(26);
    // Both purchases have the same gross points. Only the source distinguishes them.
    const equalGrant = { ...other, points: 17 };
    const equalItem = {
      grantId: other.id,
      detail: { ...separate, grossPoints: 17, grants: [equalGrant] },
    };
    const orders = {
      ...history,
      purchaseSummary: {
        ...history.purchaseSummary,
        grossPoints: 34,
        byRule: [
          { ruleGrantId: other.id, grossPoints: 29, grantCount: 2 },
          { ruleGrantId: sibling.id, grossPoints: 5, grantCount: 1 },
        ],
      },
      rewards: history.rewards.map((row) => ({
        ...row,
        points: row.id === other.id ? equalGrant.points : row.points,
        sourceReference: row.id === other.id ? secondOrder : orderId,
      })),
    };
    const applied = {
      grantId: sibling.id,
      detail: { ...shared, reversal: { status: 'APPLIED', hasPendingCase: false } },
    };
    const deducted = { originalPoints: '17', compensationPoints: '-5', netPoints: '12' };

    beforeEach(() => {
      process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
    });

    async function select(handles: string[]): Promise<string[]> {
      gateway.mockResolvedValueOnce(
        Response.json({ ...owner, items: [siblingItem, equalItem, firstItem] }),
      );
      const result = await submitPurchaseDetails(detailForm(handles));
      if (result.kind !== 'batch') throw new Error(result.kind);
      gateway.mockClear();
      const output = JSON.stringify(result);
      for (const id of [orderId, secondOrder, first.id, sibling.id, other.id])
        expect(output).not.toContain(id);
      return result.items.map(({ statementHandle }) => {
        if (!statementHandle) throw new Error('Missing selected grant statement handle');
        expect(
          JSON.parse(Buffer.from(statementHandle.split('.')[0]!, 'base64url').toString()),
        ).toEqual({
          sealed: expect.any(String),
          exp: expect.any(Number),
        });
        return statementHandle;
      });
    }

    function open(grant: string, statement: string, session = member()): FormData {
      const form = detailForm([grant], session);
      form.set('statementHandle', statement);
      return form;
    }

    it('rechecks the exact grant after a late posted reversal and repeats only owner reads', async () => {
      const refs = await choices(orders);
      const handles = await select(refs);
      expect(new Set(handles).size).toBe(3);
      const expected = [];
      for (const [index, order, anchor, item, statement] of [
        [
          1,
          secondOrder,
          other.id,
          equalItem,
          { originalPoints: '17', compensationPoints: '0', netPoints: '17' },
        ],
        [0, orderId, first.id, applied, deducted],
        [0, orderId, first.id, applied, deducted],
        [2, orderId, first.id, firstItem, deducted],
      ] as const) {
        gateway
          .mockResolvedValueOnce(Response.json({ ...owner, grantId: anchor }))
          .mockResolvedValueOnce(Response.json({ ...owner, items: [item] }));
        respond({ statement });
        await expect(
          submitPurchaseStatementRefresh(open(refs[index], handles[index]!)),
        ).resolves.toStrictEqual({
          kind: 'found',
          totals: statement,
        });
        expected.push(
          ['/v1/rewards/me/purchase/lookup?includeReservedPoints=true', { orderId: order }],
          [
            '/v1/rewards/me/purchase/details?includeReservedPoints=true',
            { grantIds: [item.grantId] },
          ],
          ['/v1/rewards/me/purchase/statement', { orderId: order }],
        );
      }
      expect(
        gateway.mock.calls.map(([url, init]) => {
          expect(init).toMatchObject({ method: 'POST', cache: 'no-store' });
          const headers = new Headers(init?.headers);
          expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
          expect(headers.get('x-organization-id')).toBe(owner.organizationId);
          expect(headers.has('idempotency-key')).toBe(false);
          const { pathname, search } = new URL(String(url));
          return [pathname + search, JSON.parse(String(init?.body))];
        }),
      ).toStrictEqual(expected);
    });

    it('rejects swapped siblings, mixed sources, replay from a foreign login and forged forms before I/O', async () => {
      const refs = await choices(orders);
      const handles = await select(refs);
      const handle = handles[0]!;
      for (const source of [refs[1], refs[2], (await choices(orders))[0], refs[0] + 'x'])
        await expect(submitPurchaseStatementRefresh(open(source, handle))).resolves.toEqual({
          kind: 'invalid',
        });
      await expect(submitPurchaseStatementRefresh(open(refs[0], handle + 'x'))).resolves.toEqual({
        kind: 'invalid',
      });
      for (const field of [
        'orderId',
        'grantId',
        'refreshRef',
        'evaluationHandle',
        'statementHandle',
        'grantHandle',
        CSRF_FIELD,
        SUBMISSION_FIELD,
      ]) {
        const form = open(refs[0], handle);
        form.append(field, String(form.get(field) ?? secondOrder));
        await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({
          kind: field === CSRF_FIELD || field === SUBMISSION_FIELD ? 'forbidden' : 'invalid',
        });
      }
      for (const session of [
        member('ORG-B'),
        { ...member(), issuedAt: member().issuedAt + 1 },
        {
          ...member(),
          accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
            sub: 'subject',
            rasta_uid: 'USR-B',
          }),
        },
      ]) {
        jest.mocked(currentSession).mockResolvedValueOnce(session);
        await expect(
          submitPurchaseStatementRefresh(open(refs[0], handle, session)),
        ).resolves.toEqual({ kind: 'invalid' });
      }
      const form = open(refs[0], handle);
      jest.mocked(currentSession).mockResolvedValueOnce(member('ORG-A', ['DRIVER', 'AUDITOR']));
      await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({ kind: 'forbidden' });
      delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
      await expect(submitPurchaseStatementRefresh(form)).resolves.toEqual({ kind: 'forbidden' });
      expect(gateway).not.toHaveBeenCalled();
    });

    it('does not renew the original grant selection when issuing a statement handle', async () => {
      const refs = await choices(orders);
      const start = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 59 * 60 * 1000);
      try {
        const handles = await select(refs);
        clock.mockReturnValue(start + 61 * 60 * 1000);
        await expect(submitPurchaseStatementRefresh(open(refs[0], handles[0]!))).resolves.toEqual({
          kind: 'invalid',
        });
        expect(gateway).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });

    it('withholds totals on missing, foreign, changed, or unavailable owner evidence', async () => {
      const refs = await choices(orders);
      const handles = await select(refs);
      const form = open(refs[0], handles[0]!);
      const anchor = { ...owner, grantId: first.id };
      const detail = { ...owner, items: [applied] };
      const changed = { ...first, id: other.id };
      const replaced = { ...applied, detail: { ...applied.detail, grants: [changed, sibling] } };
      const down = (): Response => new Response(null, { status: 503 });
      const denied = Response.json({ code: 'FORBIDDEN', message: orderId }, { status: 403 });
      for (const [kind, ...reads] of [
        ['missing', { ...owner, grantId: null }],
        ['unavailable', down()],
        ['unavailable', { ...anchor, organizationId: 'ORG-B' }],
        ['unavailable', anchor, down()],
        ['unavailable', anchor, new Response(null, { status: 403 })],
        ['forbidden', anchor, denied],
        ['unavailable', anchor, { ...detail, userId: 'USR-B' }],
        ['unavailable', anchor, { ...owner, items: [applied, applied] }],
        ['unavailable', anchor, { ...owner, items: [firstItem] }],
        ['unavailable', { ...owner, grantId: other.id }, detail],
        ['unavailable', { ...owner, grantId: sibling.id }, { ...owner, items: [replaced] }],
        ['unavailable', anchor, detail, down()],
        ['unavailable', anchor, detail, { source: 'FIXTURE', statement: breakdownTotals }],
      ] as const) {
        for (const reply of reads)
          gateway.mockResolvedValueOnce(reply instanceof Response ? reply : Response.json(reply));
        await expect(submitPurchaseStatementRefresh(form)).resolves.toStrictEqual({ kind });
        expect(gateway).toHaveBeenCalledTimes(reads.length);
        gateway.mockClear();
      }
    });

    it('omits statement access for non-order history references', async () => {
      const refs = await choices();
      gateway.mockResolvedValueOnce(Response.json(batch));
      const result = await submitPurchaseDetails(detailForm(refs));
      if (result.kind !== 'batch') throw new Error(result.kind);
      expect(result.items.every((item) => !item.statementHandle)).toBe(true);
    });
  });

  it('renders personal choices without exposing purchase and grant IDs or prefetching details', async () => {
    gateway.mockImplementation(async (url) =>
      String(url).includes('?triggerEvent=ORDER_COMPLETED')
        ? Response.json(history)
        : Response.json({}, { status: 403 }),
    );
    const html = renderToStaticMarkup(
      await RewardsPage({
        searchParams: Promise.resolve({ ctx: pageContext(member()), history: 'purchases' }),
      }),
    );
    expect(html).toContain('بررسی پاداش‌های انتخاب‌شده');
    expect(html.match(/aria-label="انتخاب پاداش /g)).toHaveLength(3);
    for (const id of [
      first.id,
      sibling.id,
      other.id,
      'private-one',
      'private-two',
      'private-rule-',
    ]) {
      expect(html).not.toContain(id);
    }
    expect(gateway.mock.calls.some(([url]) => String(url).includes('/purchase/details'))).toBe(
      false,
    );
  });

  it('issues no choices and refuses earlier selections with the parts module disabled', async () => {
    const selection = await choices();
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
      provinceId: 'test',
      modules: ['rewards'],
    });
    await jest.isolateModulesAsync(async () => {
      const rewards = await import('@/server/rewards');
      const read = jest.mocked((await import('@/server/credential-fetch')).credentialFetch);
      read.mockResolvedValueOnce(Response.json(history));
      const page = await rewards.fetchMyRewards(member(), undefined, undefined, 'purchases');
      if (page.kind !== 'OK') throw new Error(page.kind);
      expect(
        page.data.purchaseGroups?.flatMap((purchase) =>
          purchase.grants.map(({ inspectionRef }) => inspectionRef),
        ),
      ).toEqual([undefined, undefined, undefined]);
      read.mockClear();
      await expect(rewards.lookupPurchaseDetails(member(), selection)).resolves.toEqual({
        kind: 'forbidden',
      });
      expect(read).not.toHaveBeenCalled();
    });
  });

  it('reads in selection order, coalescing shared totals but keeping grant-specific reservations after retry', async () => {
    const form = detailForm(await choices());
    gateway
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(batch));
    await expect(submitPurchaseDetails(form)).resolves.toEqual({ kind: 'unavailable' });
    await expect(submitPurchaseDetails(form)).resolves.toEqual({
      kind: 'batch',
      balance: 7,
      purchases: [
        { purchaseNumber: 1, grossPoints: 17, outstandingPoints: 4 },
        { purchaseNumber: 2, grossPoints: 9 },
      ],
      items: [
        {
          purchaseNumber: 1,
          grantNumber: 2,
          points: 5,
          grantedAt,
          matchesEvaluation: true,
          matchesReservationPoints: false,
          reservedPoints: 7,
        },
        { purchaseNumber: 2, grantNumber: 1, points: 9, grantedAt },
        {
          purchaseNumber: 1,
          grantNumber: 1,
          points: 12,
          grantedAt,
          matchesEvaluation: true,
          matchesReservationPoints: false,
          reservedPoints: 10,
        },
      ],
    });
    expect(gateway).toHaveBeenCalledTimes(2);
    for (const [url, init] of gateway.mock.calls) {
      expect(String(url)).toBe(
        'http://gateway.test:3000/v1/rewards/me/purchase/details?includeReservedPoints=true',
      );
      expect(init).toMatchObject({ method: 'POST', cache: 'no-store' });
      expect(JSON.parse(String(init?.body))).toStrictEqual({
        grantIds: [sibling.id, other.id, first.id],
      });
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + member().accessToken);
      expect(headers.get('x-organization-id')).toBe(owner.organizationId);
      expect(headers.has('idempotency-key')).toBe(false);
    }
  });

  it('refuses unknown or inaccessible selections in full without exposing the offending grant', async () => {
    const form = detailForm(await choices());
    for (const [status, code] of [
      [400, 'VALIDATION_FAILED'],
      [401, 'UNAUTHENTICATED'],
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
    ] as const) {
      gateway.mockResolvedValueOnce(Response.json({ code, message: other.id }, { status }));
      await expect(submitPurchaseDetails(form)).resolves.toStrictEqual({
        kind: status === 400 ? 'invalid' : 'forbidden',
      });
      gateway.mockResolvedValueOnce(Response.json({ grantId: other.id }, { status }));
      await expect(submitPurchaseDetails(form)).resolves.toStrictEqual({ kind: 'unavailable' });
    }
  });

  it('shows only the selected grant while preserving the full purchase total', async () => {
    const [handle] = await choices();
    gateway.mockResolvedValueOnce(Response.json({ ...owner, items: [siblingItem] }));
    await expect(submitPurchaseDetails(detailForm([handle]))).resolves.toStrictEqual({
      kind: 'batch',
      balance: 7,
      purchases: [{ purchaseNumber: 1, grossPoints: 17, outstandingPoints: 4 }],
      items: [
        {
          purchaseNumber: 1,
          grantNumber: 2,
          points: 5,
          grantedAt,
          matchesEvaluation: true,
          matchesReservationPoints: false,
          reservedPoints: 7,
        },
      ],
    });
  });

  it('discards the entire response on a wrong owner, missing anchor, duplicate, inconsistent total, or extra money field', async () => {
    const form = detailForm(await choices());
    const changed = (detail: object): typeof batch => ({
      ...batch,
      items: [siblingItem, otherItem, { ...firstItem, detail: { ...shared, ...detail } }],
    });
    const changedOther = (detail: object): typeof batch => ({
      ...batch,
      items: [siblingItem, { ...otherItem, detail: { ...separate, ...detail } }, firstItem],
    });
    for (const reply of [
      { ...batch, organizationId: 'ORG-B' },
      { ...batch, userId: 'USR-B' },
      changed({ organizationId: 'ORG-B' }),
      changed({ grants: [first, { ...sibling, userId: 'USR-B' }] }),
      { ...owner, items: [firstItem, otherItem, siblingItem] },
      { ...owner, items: [siblingItem, otherItem] },
      { ...owner, items: [siblingItem, otherItem, siblingItem] },
      { ...owner, items: [siblingItem, otherItem, { grantId: first.id, detail: separate }] },
      changedOther({
        grants: [{ ...other, matchesEvaluation: true }, first],
        grossPoints: 21,
        outstandingRuleCount: 0,
      }),
      changedOther({ totalPoints: 8 }),
      changedOther({ grants: [{ ...other, grantedAt: '2026-04-04T10:01:00.000Z' }] }),
      changedOther({ grants: [{ ...other, points: 10 }], grossPoints: 10 }),
      changedOther({ grants: [{ ...other, id: 'RWD_' + '4'.repeat(26) }] }),
      changedOther({ grants: [other, other], grossPoints: 18 }),
      changedOther({ reversal: siblingItem.detail.reversal }),
      changed({ outstandingPoints: 6 }),
      changed({ reservationShortfallPoints: 0, reservationExcessPoints: 0 }),
      changed({ lifetimeCreditMinor: '990001' }),
    ]) {
      gateway.mockResolvedValueOnce(Response.json(reply));
      await expect(submitPurchaseDetails(form)).resolves.toStrictEqual({ kind: 'unavailable' });
    }
  });

  it('checks page, uniqueness, count, signed identity, allowed fields, CSRF and submission before any read', async () => {
    const [a, b, c] = await choices();
    const [another] = await choices();
    for (const handles of [[], [a, a], [a, b, c, a, b, c], [another, b], [other.id], [a + 'x']]) {
      await expect(submitPurchaseDetails(detailForm(handles))).resolves.toEqual({
        kind: 'invalid',
      });
    }
    const extra = detailForm([a]);
    extra.set('organizationId', 'ORG-B');
    await expect(submitPurchaseDetails(extra)).resolves.toEqual({ kind: 'invalid' });
    for (const field of [CSRF_FIELD, SUBMISSION_FIELD]) {
      const bad = detailForm([a]);
      bad.set(field, 'wrong');
      await expect(submitPurchaseDetails(bad)).resolves.toEqual({ kind: 'forbidden' });
      const duplicate = detailForm([a]);
      duplicate.append(field, String(duplicate.get(field)));
      await expect(submitPurchaseDetails(duplicate)).resolves.toEqual({ kind: 'forbidden' });
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it('never sends stale selections after organization, actor, login, permission or session changes', async () => {
    const selection = await choices();
    const switched = member('ORG-B');
    jest.mocked(currentSession).mockResolvedValue(switched);
    await expect(submitPurchaseDetails(detailForm(selection))).resolves.toEqual({
      kind: 'forbidden',
    });
    for (const session of [
      switched,
      { ...member(), issuedAt: member().issuedAt + 1 },
      {
        ...member(),
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-B' }),
      },
    ]) {
      jest.mocked(currentSession).mockResolvedValue(session);
      await expect(submitPurchaseDetails(detailForm(selection, session))).resolves.toEqual({
        kind: 'invalid',
      });
    }
    const auditor = member('ORG-A', ['AUDITOR', 'DRIVER']);
    jest.mocked(currentSession).mockResolvedValue(auditor);
    await expect(submitPurchaseDetails(detailForm(selection, auditor))).resolves.toEqual({
      kind: 'forbidden',
    });
    jest.mocked(currentSession).mockResolvedValue(null);
    jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_ORGANIZATION');
    await expect(submitPurchaseDetails(detailForm(selection))).resolves.toEqual({
      kind: 'REFUSED',
      reason: 'NO_ORGANIZATION',
    });
    expect(gateway).not.toHaveBeenCalled();
  });
});
