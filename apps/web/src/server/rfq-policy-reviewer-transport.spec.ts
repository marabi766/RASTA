/** @jest-environment node */
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { pageContext } from './page-context';
import { policyReviewer } from './rfq-policy-reviewer-transport';
import type { WebSession } from './session';
import { isBoundSubmissionId } from './submission';

const origin = 'http://gateway.test:3000';
const policies = origin + '/v1/purchase-order-policies';
const queue = policies + '/pending-platform-approval';
const id = 'POP_01J5VYX48SHT98YGRH9D9NMNXJ';
const otherId = 'POP_01J5VYX48SHT98YGRH9D9NMNXK';
const detail = policies + '/' + id;
const organizationId = 'ORG-REVIEW';
const buyer = 'ORG-BUYER';
const step = {
  stepOrder: 1,
  authorityOrganizationId: buyer,
  role: 'ORGANIZATION_ADMIN',
  label: 'بررسی محرمانه خرید',
  minAmountMinor: '9007199254740993',
  maxAmountMinor: '9007199254740994',
};
const pending = {
  id,
  organizationId: buyer,
  authorOrganizationId: 'ORG-UNION',
  workflowKey: 'procurement.purchase_order',
  status: 'PENDING_PLATFORM_APPROVAL',
  version: 4,
  steps: [step],
  createdAt: '2026-01-01T10:00:00.000Z',
  submittedAt: '2026-01-01T11:00:00.000Z',
  decidedAt: null,
  rejectionReason: null,
};
const reason = 'محدوده مبلغ نیاز به بازبینی دارد';
const receipt = { id, version: pending.version + 1 };
const approved = {
  ...pending,
  ...receipt,
  status: 'ACTIVE',
  decidedAt: '2026-01-01T12:00:00.000Z',
};
const rejected = { ...approved, status: 'REJECTED', rejectionReason: reason };
const unavailable = { kind: 'UNAVAILABLE' };
const unknownOutcome = { kind: 'UNKNOWN_OUTCOME' };

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: origin,
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'synthetic-test-session-key-for-preview-only',
    RASTA_PROVINCE_PROFILE: rfqProfile,
    WEB_PROCUREMENT_DEMAND_ROLES: 'ORGANIZATION_ADMIN,PROCUREMENT_USER',
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'ORGANIZATION_ADMIN',
  });
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

function reviewer(
  org: string | null = organizationId,
  roles = ['OPERATOR'],
  extra: Record<string, unknown> = {},
): WebSession {
  const now = Math.floor(Date.now() / 1000);
  return {
    subject: 'subject',
    username: 'test',
    organizationId: org,
    accessToken: actingAccessToken(org, roles, {
      sub: 'subject',
      rasta_uid: 'USR-REVIEWER',
      realm_access: { roles: ['SYSTEM_ADMIN'] },
      ...extra,
    }),
    accessTokenExpiresAt: now + 3600,
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    issuedAt: now,
  };
}

function form(session: WebSession, confirmation: string, action = 'approve'): FormData {
  const data = new FormData();
  data.set('csrf', session.csrfToken);
  data.set('context', pageContext(session));
  data.set('confirmation', confirmation);
  data.set('confirmed', 'yes');
  data.set('action', action);
  if (action === 'reject') data.set('reason', '  ' + reason + '  ');
  return data;
}

function scenario() {
  const session = reviewer();
  const send = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
  const client = policyReviewer(send);
  const respond = (body: unknown, status = 200) =>
    send.mockResolvedValueOnce(Response.json(body, { status }));
  const calls = () => send.mock.calls.map(([url, init]) => [init?.method, String(url)]);
  const headers = (index: number) => new Headers(send.mock.calls[index]?.[1]?.headers);
  async function load(): Promise<string> {
    respond({ items: [pending], nextCursor: null });
    const result = await client.pending(session);
    expect(result).toEqual({
      kind: 'PENDING',
      items: [{ ...pending, confirmation: expect.any(String) }],
      nextCursor: null,
    });
    if (result.kind !== 'PENDING' || !result.items[0])
      throw new Error('Pending review unavailable');
    return result.items[0].confirmation;
  }
  return { session, client, send, respond, load, calls, headers };
}

it.each([
  { action: 'approve', body: { expectedVersion: 4 }, decided: approved },
  { action: 'reject', body: { expectedVersion: 4, reason }, decided: rejected },
])(
  'confirms one authenticated $action with the reviewed version and private receipt',
  async ({ action, body, decided }) => {
    const { session, client, send, respond, load, calls, headers } = scenario();
    const confirmation = await load();
    const submission = form(session, confirmation, action);
    respond(pending);
    respond(receipt);
    respond(decided);
    await expect(client.decide(session, submission)).resolves.toEqual({
      kind: decided.status,
      ...receipt,
    });

    respond(decided);
    await expect(client.decide(session, submission)).resolves.toEqual(unavailable);
    expect(calls()).toEqual([
      ['GET', queue],
      ['GET', detail],
      ['POST', detail + '/' + action],
      ['GET', detail],
      ['GET', detail],
    ]);
    expect(JSON.parse(String(send.mock.calls[2]?.[1]?.body))).toEqual(body);
    for (const [i, [, init]] of send.mock.calls.entries()) {
      expect(init).toMatchObject({ redirect: 'manual', cache: 'no-store' });
      expect(headers(i).get('authorization') === 'Bearer ' + session.accessToken).toBe(true);
      expect(headers(i).get('x-organization-id')).toBe(organizationId);
      expect(headers(i).get('x-correlation-id')).toBeTruthy();
      expect(headers(i).has('idempotency-key')).toBe(init?.method === 'POST');
    }
    const submissionId = headers(2).get('idempotency-key');
    expect(isBoundSubmissionId(submissionId ?? '', session)).toBe(true);
    expect(JSON.parse(Buffer.from(confirmation.split('.')[0]!, 'base64url').toString())).toEqual({
      id,
      version: 4,
      terms: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      submissionId,
      exp: expect.any(Number),
    });
  },
);

it('preserves the buyer tie-breaker in the platform cursor and never accepts a tenant override', async () => {
  const { session, client, respond, calls } = scenario();
  const nextCursor = id + '.' + buyer;
  respond({ items: [{ ...pending, organizationId: 'ORG-OTHER' }, pending], nextCursor });
  const result = await client.pending(session);
  if (result.kind !== 'PENDING' || !result.nextCursor) throw new Error('Expected another page');
  expect(result.items).toHaveLength(2);
  respond({ items: [], nextCursor: null });
  await expect(client.pending(session, result.nextCursor)).resolves.toEqual({
    kind: 'PENDING',
    items: [],
    nextCursor: null,
  });
  for (const value of ['', id, nextCursor + '&organizationId=ORG-OTHER', nextCursor + '.extra']) {
    await expect(client.pending(session, value)).resolves.toEqual(unavailable);
  }
  expect(calls()).toEqual([
    ['GET', queue],
    ['GET', queue + '?cursor=' + nextCursor],
  ]);
});

it('withholds the whole queue on malformed, private, unrelated or non-pending data', async () => {
  const { session, client, respond } = scenario();
  for (const change of [
    { author: 'USR-PRIVATE' },
    { submittedBy: 'USR-PRIVATE' },
    { status: 'DRAFT' },
    { workflowKey: 'other' },
    { id: '../approve' },
    { version: 1 },
    { version: 2.5 },
    { submittedAt: null },
    { decidedAt: approved.decidedAt },
    { rejectionReason: reason },
    { steps: [] },
    ...[
      { role: 'SYSTEM_ADMIN' },
      { role: 'AUDITOR' },
      { stepOrder: 2 },
      { label: ' ' },
      { minAmountMinor: 5 },
      { minAmountMinor: '0' },
      { minAmountMinor: '1.2' },
      { maxAmountMinor: step.minAmountMinor },
      { maxAmountMinor: '9223372036854775808' },
    ].map((invalid) => ({ steps: [{ ...step, ...invalid }] })),
  ]) {
    respond({
      items: [
        { ...pending, id: otherId },
        { ...pending, ...change },
      ],
      nextCursor: null,
    });
    await expect(client.pending(session)).resolves.toEqual(unavailable);
  }
  for (const page of [
    { items: [pending, pending], nextCursor: null },
    { items: [pending], nextCursor: id + '.ORG-OTHER' },
    { items: [pending], nextCursor: null, private: reason },
    { items: [pending] },
  ]) {
    respond(page);
    await expect(client.pending(session)).resolves.toEqual(unavailable);
  }
  for (const status of [206, 302, 401, 403, 503]) {
    respond({ items: [pending], nextCursor: null }, status);
    await expect(client.pending(session)).resolves.toEqual(unavailable);
  }
});

it('requires a linked realm administrator with an active, unambiguous organization and no auditor role', async () => {
  const { session, client, send, load } = scenario();
  const confirmation = await load();
  for (const invalid of [
    reviewer(null),
    reviewer(organizationId, ['AUDITOR']),
    reviewer(organizationId, ['OPERATOR', 'SYSTEM_ADMIN'], { realm_access: { roles: [] } }),
    reviewer(organizationId, ['UNION_ADMIN'], { realm_access: null }),
    reviewer(organizationId, ['OPERATOR'], { rasta_uid: '' }),
    { ...session, organizationId: buyer },
    { ...session, accessTokenExpiresAt: session.issuedAt },
    { ...session, accessToken: 'invalid' },
  ]) {
    await expect(client.pending(invalid)).resolves.toEqual(unavailable);
    await expect(client.decide(invalid, form(session, confirmation))).resolves.toEqual(unavailable);
  }
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps the transport unbound by default and closed outside isolated RFQ tests', async () => {
  const { session, client, send, load } = scenario();
  const fallback = jest
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected request'));
  const submission = form(session, await load());
  await expect(policyReviewer().pending(session)).resolves.toEqual(unavailable);
  await expect(policyReviewer().decide(session, submission)).resolves.toEqual(unavailable);
  jest.replaceProperty(process.env, 'RASTA_PROVINCE_PROFILE', procurementProfile);
  await expect(client.pending(session)).resolves.toEqual(unavailable);
  await expect(client.decide(session, submission)).resolves.toEqual(unavailable);
  jest.replaceProperty(process.env, 'RASTA_PROVINCE_PROFILE', rfqProfile);
  const env = jest.replaceProperty(process.env, 'NODE_ENV', 'production');
  const disabled = policyReviewer(send);
  await expect(client.pending(session)).resolves.toEqual(unavailable);
  await expect(client.decide(session, submission)).resolves.toEqual(unavailable);
  env.restore();
  await expect(disabled.pending(session)).resolves.toEqual(unavailable);
  await expect(disabled.decide(session, submission)).resolves.toEqual(unavailable);
  expect(fallback).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
});

it('binds confirmation to reviewer, login, subject and acting organization', async () => {
  const { session, client, send, load } = scenario();
  const confirmation = await load();
  for (const other of [
    reviewer(organizationId, ['OPERATOR'], { rasta_uid: 'USR-OTHER' }),
    { ...session, csrfToken: 'other-csrf' },
    { ...session, subject: 'other' },
    reviewer(buyer),
  ]) {
    await expect(client.decide(other, form(other, confirmation))).resolves.toEqual(unavailable);
  }
  expect(send).toHaveBeenCalledTimes(1);
});

it('rejects forged fields, ambiguous intent and invalid rejection reasons before any detail read', async () => {
  const { session, client, send, load } = scenario();
  const confirmation = await load();
  for (const key of [
    'csrf',
    'context',
    'confirmation',
    'confirmed',
    'action',
    'id',
    'expectedVersion',
    'organizationId',
    'submission',
    'reason',
    'decidedBy',
  ]) {
    const data = form(session, confirmation);
    data.set(key, key === 'confirmation' ? confirmation + 'x' : '5');
    await expect(client.decide(session, data)).resolves.toEqual(unavailable);
  }
  for (const value of [null, '', '       ', '   1234567 ', 'x'.repeat(501)]) {
    const data = form(session, confirmation, 'reject');
    if (value === null) data.delete('reason');
    else data.set('reason', value);
    await expect(client.decide(session, data)).resolves.toEqual(unavailable);
  }
  const duplicate = form(session, confirmation);
  duplicate.append('action', 'reject');
  await expect(client.decide(session, duplicate)).resolves.toEqual(unavailable);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(['approve', 'reject'])(
  'withholds %s for a stale, ambiguous, replaced or changed policy',
  async (action) => {
    const { session, client, respond, load, calls } = scenario();
    const submission = form(session, await load(), action);
    for (const change of [
      { version: 5 },
      { id: otherId },
      { organizationId: 'ORG-OTHER' },
      { authorOrganizationId: buyer },
      { createdAt: pending.submittedAt },
      { submittedAt: approved.decidedAt },
      { steps: [{ ...step, label: 'بررسی دیگر' }] },
      { steps: [{ ...step, authorityOrganizationId: organizationId }] },
      { steps: [{ ...step, minAmountMinor: '9007199254740992' }] },
      { status: 'SUSPENDED' },
    ]) {
      respond({ ...pending, ...change });
      await expect(client.decide(session, submission)).resolves.toEqual(unavailable);
    }
    respond({ code: 'NOT_FOUND' }, 404);
    await expect(client.decide(session, submission)).resolves.toEqual(unavailable);
    expect(
      calls()
        .slice(1)
        .every(([method, url]) => method === 'GET' && url === detail),
    ).toBe(true);
  },
);

it.each([
  ['confirmation', 3600, 360],
  ['access token', 30, 60],
] as const)('checks the %s again after awaiting detail', async (_, lifetime, elapsed) => {
  jest.useFakeTimers();
  const { session, client, send, load } = scenario();
  const expiring = { ...session, accessTokenExpiresAt: session.issuedAt + lifetime };
  const submission = form(expiring, await load());
  send.mockImplementationOnce(async () => {
    jest.advanceTimersByTime(elapsed * 1000);
    return Response.json(pending);
  });
  await expect(client.decide(expiring, submission)).resolves.toEqual(unavailable);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(['approve', 'reject'])(
  'honours owner denial or version conflict on %s without rebasing',
  async (action) => {
    const { session, client, respond, load, calls } = scenario();
    const submission = form(session, await load(), action);
    for (const [code, status] of [
      ['FORBIDDEN', 403],
      ['OPTIMISTIC_LOCK_FAILED', 409],
    ] as const) {
      respond(pending);
      respond({ code, message: reason }, status);
      await expect(client.decide(session, submission)).resolves.toEqual(unavailable);
    }
    expect(calls()).toEqual([
      ['GET', queue],
      ['GET', detail],
      ['POST', detail + '/' + action],
      ['GET', detail],
      ['POST', detail + '/' + action],
    ]);
  },
);

it('preserves the key for an explicit retry after a lost response and never retries on its own', async () => {
  const { session, client, send, respond, load, headers } = scenario();
  const submission = form(session, await load());
  respond(pending);
  send.mockRejectedValueOnce(new Error(reason));
  await expect(client.decide(session, submission)).resolves.toEqual(unknownOutcome);
  expect(send).toHaveBeenCalledTimes(3);
  respond(pending);
  respond(receipt);
  respond(approved);
  await expect(client.decide(session, submission)).resolves.toEqual({ kind: 'ACTIVE', ...receipt });
  expect(headers(2).get('idempotency-key')).toBe(headers(4).get('idempotency-key'));
  expect(send.mock.calls[2]?.[1]?.body).toBe(send.mock.calls[4]?.[1]?.body);
});

it('reports uncertainty for unproven refusals or incompatible receipts', async () => {
  const { session, client, respond, load, calls } = scenario();
  const submission = form(session, await load());
  for (const [body, status] of [
    [{ message: reason }, 403],
    [{ code: 'FORBIDDEN' }, 403],
    [{ code: 'FORBIDDEN' }, 503],
    [receipt, 201],
    [{ ...receipt, id: otherId }, 200],
    [{ ...receipt, version: 6 }, 200],
    [{ ...receipt, decidedBy: 'USR-PRIVATE' }, 200],
  ] as const) {
    respond(pending);
    respond(body, status);
    await expect(client.decide(session, submission)).resolves.toEqual(unknownOutcome);
    expect(calls().at(-1)).toEqual(['POST', detail + '/approve']);
  }
});

it.each([
  { action: 'approve', decided: approved },
  { action: 'reject', decided: rejected },
])(
  'never confirms $action from a receipt alone or inconsistent read-back',
  async ({ action, decided }) => {
    const { session, client, respond, load } = scenario();
    const submission = form(session, await load(), action);
    for (const change of [
      { id: otherId },
      { version: 6 },
      { organizationId: 'ORG-OTHER' },
      { steps: [{ ...step, maxAmountMinor: '9007199254740995' }] },
      { status: action === 'approve' ? 'REJECTED' : 'ACTIVE' },
      { rejectionReason: 'علت دیگری برای رد' },
      { decidedAt: null },
      { decidedBy: 'USR-PRIVATE' },
      null,
    ]) {
      respond(pending);
      respond(receipt);
      if (change) respond({ ...decided, ...change });
      else respond({ code: 'NOT_FOUND' }, 404);
      await expect(client.decide(session, submission)).resolves.toEqual(unknownOutcome);
    }
  },
);
